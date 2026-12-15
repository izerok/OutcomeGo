import type { Prisma, PrismaClient } from "@outcomego/db";
import { TASK_RECOVERY_LOCK } from "@outcomego/messaging";
import {
  resolveWorkerExecutionTarget,
  type WorkerExecutionTargetAllowed,
} from "./execution-environment";
import { lockWakeAttempt, ownsWakeAttempt, type WakeAttempt } from "./wake-attempt";

export interface EnterpriseExecutionGuardContext {
  tx: Prisma.TransactionClient;
  runId: string;
  botId: string;
  outcomeId: string | null;
  outcomeWorkItemId: string | null;
  externalSideEffectState: string;
  targetComputerId?: string | null;
  requiredIsolationRank?: number;
  desktopRequired?: boolean;
  defaultComputerUrl?: string;
}

export type EnterpriseExecutionGuardResult =
  | { allowed: true; envTarget?: WorkerExecutionTargetAllowed }
  | { allowed: false; code: string; message: string; needsVerification?: boolean };

/**
 * Pluggable fail-closed guard executed inside the `FOR NO KEY UPDATE` run lock transaction
 * immediately before dispatching a turn to the computer runtime.
 */
export type EnterpriseExecutionGuard = (
  context: EnterpriseExecutionGuardContext
) => Promise<EnterpriseExecutionGuardResult>;

export class EnterpriseExecutionBlockedError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly needsVerification = false
  ) {
    super(message);
    this.name = "EnterpriseExecutionBlockedError";
  }
}

const BLOCKED_DELEGATION_STATUSES = [
  "revoked_aborted",
  "cancelled",
  "rejected",
  "paused_policy",
  "verified_accepted",
] as const;

/**
 * Default fail-closed enterprise execution guard:
 * - Blocks replay when `externalSideEffectState === "pending_verify"`.
 * - Blocks enterprise bots whose lifecycle is not `active` (frozen / handover_pending / transferred).
 * - Blocks runs linked to revoked, paused, rejected, or verification-pending cross-employee delegations.
 * - Leaves personal-mode runs completely untouched.
 */
export const defaultEnterpriseExecutionGuard: EnterpriseExecutionGuard = async ({
  tx,
  runId,
  botId,
  outcomeId,
  outcomeWorkItemId,
  externalSideEffectState,
  targetComputerId,
  requiredIsolationRank,
  desktopRequired,
  defaultComputerUrl,
}) => {
  if (externalSideEffectState === "pending_verify") {
    return {
      allowed: false,
      code: "external_result_unknown",
      message: "Run has unverified external side effects and cannot be replayed automatically",
      needsVerification: true,
    };
  }

  let resolvedEnvTarget: WorkerExecutionTargetAllowed | undefined;
  const bot = await tx.bot.findUnique({
    where: { id: botId },
    select: {
      spaceType: true,
      enterpriseLifecycleStatus: true,
      status: true,
      assignedComputerId: true,
    },
  });
  if (bot?.spaceType === "enterprise") {
    if (bot.enterpriseLifecycleStatus !== "active") {
      return {
        allowed: false,
        code: bot.enterpriseLifecycleStatus === "transferred" ? "bot_transferred" : "bot_frozen",
        message: `Enterprise bot is ${bot.enterpriseLifecycleStatus} and cannot execute turns`,
      };
    }
    const envTarget = await resolveWorkerExecutionTarget(
      tx,
      {
        botId,
        runId,
        targetComputerId,
        requiredIsolationRank,
        desktopRequired,
        outcomeWorkItemId,
      },
      {
        defaultComputerUrl:
          defaultComputerUrl ?? process.env.OUTCOMEGO_COMPUTER_URL ?? "http://127.0.0.1:8790",
      }
    );
    if (!envTarget.allowed) {
      return {
        allowed: false,
        code: envTarget.code,
        message: envTarget.message,
      };
    }
    resolvedEnvTarget = envTarget;
  } else if (bot && (bot.assignedComputerId || targetComputerId)) {
    const envTarget = await resolveWorkerExecutionTarget(
      tx,
      {
        botId,
        runId,
        targetComputerId,
        requiredIsolationRank,
        desktopRequired,
        outcomeWorkItemId,
      },
      {
        defaultComputerUrl:
          defaultComputerUrl ?? process.env.OUTCOMEGO_COMPUTER_URL ?? "http://127.0.0.1:8790",
      }
    );
    if (!envTarget.allowed) {
      return {
        allowed: false,
        code: envTarget.code,
        message: envTarget.message,
      };
    }
    resolvedEnvTarget = envTarget;
  }

  if (outcomeWorkItemId) {
    const workItem = await tx.outcomeWorkItem.findUnique({
      where: { id: outcomeWorkItemId },
      select: { externalSideEffectState: true, status: true },
    });
    if (workItem?.externalSideEffectState === "pending_verify") {
      return {
        allowed: false,
        code: "external_result_unknown",
        message: "Outcome work item has unverified external side effects; automatic replay prohibited",
        needsVerification: true,
      };
    }
  }

  if (outcomeWorkItemId || outcomeId) {
    const delegationOr: Prisma.EnterpriseDelegationWhereInput[] = [];
    if (outcomeWorkItemId) delegationOr.push({ workItemId: outcomeWorkItemId });
    if (outcomeId) delegationOr.push({ outcomeId, direction: "inbound" });

    const blockingDelegation = await tx.enterpriseDelegation.findFirst({
      where: {
        OR: delegationOr,
        AND: [
          {
            OR: [
              { status: { in: [...BLOCKED_DELEGATION_STATUSES] } },
              { needsVerification: true },
            ],
          },
        ],
      },
      select: {
        id: true,
        hubDelegationId: true,
        status: true,
        needsVerification: true,
        revocationReason: true,
      },
    });

    if (blockingDelegation) {
      await tx.$executeRaw`SELECT id FROM "outcomego_enterprise_delegation" WHERE id = ${blockingDelegation.id}::uuid FOR NO KEY UPDATE`;
      if (blockingDelegation.needsVerification) {
        return {
          allowed: false,
          code: "external_result_unknown",
          message: `Delegation ${blockingDelegation.hubDelegationId} requires manual verification before execution`,
          needsVerification: true,
        };
      }
      return {
        allowed: false,
        code:
          blockingDelegation.status === "revoked_aborted"
            ? "delegation_revoked"
            : "delegation_invalid_transition",
        message: `Delegation ${blockingDelegation.hubDelegationId} is ${blockingDelegation.status}${
          blockingDelegation.revocationReason ? ` (${blockingDelegation.revocationReason})` : ""
        }`,
      };
    }
  }

  return resolvedEnvTarget ? { allowed: true, envTarget: resolvedEnvTarget } : { allowed: true };
};

export interface DispatchComputerTurnOptions {
  enterpriseExecutionGuard?: EnterpriseExecutionGuard;
  defaultComputerUrl?: string;
}

/** Fence the gap between claiming a run and the computer accepting it. Startup
 * must either see and stop that turn, or invalidate it before it is dispatched.
 * The lock lasts only through response headers, never the model's long stream. */
export async function dispatchComputerTurn(
  prisma: PrismaClient,
  runId: string,
  send: (signal: AbortSignal, envTarget?: WorkerExecutionTargetAllowed) => Promise<Response>,
  timeoutMs = 60_000,
  attempt?: WakeAttempt,
  options?: DispatchComputerTurnOptions
): Promise<Response> {
  const abort = new AbortController();
  const timer = setTimeout(
    () => abort.abort(new Error("Computer turn dispatch timed out")),
    timeoutMs
  );
  const guard = options?.enterpriseExecutionGuard ?? defaultEnterpriseExecutionGuard;
  try {
    return await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(${TASK_RECOVERY_LOCK}))`;
        if (attempt) {
          await lockWakeAttempt(tx, attempt);
          if (!(await ownsWakeAttempt(tx, attempt))) throw new Error("Wake attempt was superseded before runtime dispatch");
        }
        // Deletion persists cancellation before contacting the computer. Hold the run row until
        // acceptance so it cannot commit a cancellation, observe "not active", and then let this
        // already-validated request start work afterwards. Ordinary status updates take this lock too.
        await tx.$executeRaw`SELECT id FROM "outcomego_run" WHERE id = ${runId}::uuid FOR NO KEY UPDATE`;
        const run = await tx.run.findUnique({
          where: { id: runId },
          select: {
            status: true,
            botId: true,
            outcomeId: true,
            outcomeWorkItemId: true,
            externalSideEffectState: true,
            targetComputerId: true,
            requiredIsolationRank: true,
            desktopRequired: true,
          },
        });
        if (run?.status !== "running")
          throw new Error("Run was invalidated before runtime dispatch");

        const guardResult = await guard({
          tx,
          runId,
          botId: run.botId,
          outcomeId: run.outcomeId,
          outcomeWorkItemId: run.outcomeWorkItemId,
          externalSideEffectState: run.externalSideEffectState,
          targetComputerId: run.targetComputerId,
          requiredIsolationRank: run.requiredIsolationRank,
          desktopRequired: run.desktopRequired,
          defaultComputerUrl: options?.defaultComputerUrl,
        });
        if (!guardResult.allowed) {
          throw new EnterpriseExecutionBlockedError(
            guardResult.code,
            guardResult.message,
            Boolean(guardResult.needsVerification)
          );
        }

        abort.signal.throwIfAborted();
        return send(abort.signal, guardResult.envTarget);
      },
      { maxWait: timeoutMs, timeout: timeoutMs + 5000 }
    );
  } finally {
    clearTimeout(timer);
  }
}
