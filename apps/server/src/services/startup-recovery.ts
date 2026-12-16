import type { PrismaClient } from "@outcomego/db";
import { type AgentMessaging, renderSubagentRevivalPrompt, subagentRevivalBlock, recoverTaskInterruption, TASK_RECOVERY_LOCK, automationRetryDelay, requeueAutomationWake, lockAgentLifecycle, continueRequest } from "@outcomego/messaging";
import { COMPUTER_API_PATHS } from "@outcomego/contracts/service-protocol";
import type {
  AssetRef,
  BotOwnershipReconcileRequest,
  BotOwnershipReconcileResponse,
} from "@outcomego/contracts";
import { subagentTitle } from "@outcomego/contracts/subagent-dispatch";
import type { PgBoss } from "pg-boss";
import { getServerSpaceConfig } from "../space-mode";
import { BotRevocationService } from "./bot-revocation-service";
import type { ComputerFetch } from "./service-utils";
import { appendEvent, appendSegmentedAuditEvent } from "./service-utils";
import { SUBAGENT_RECOVERY_RUN_STATUSES, subagentRestartError } from "./subagent/recovery";
import { recoverOutcomeWorkItems } from "@outcomego/messaging";
import { PLUGIN_RESTART_UNKNOWN_OUTCOME } from "./plugin/invocation-outcomes";

export const RESTART_INTERRUPTED_NOTICE =
  "This reply was interrupted by a restart. Send your message again to continue.";

/** Turns a person is waiting on. Background work (routines, Tasks, events) reports through its own paths. */
const NOTICE_ORIGINS = ["user", "handoff_resume"] as const;

export interface OwnershipReconcileHubClient {
  reconcileOwnership(request: BotOwnershipReconcileRequest): Promise<BotOwnershipReconcileResponse>;
}

export interface OwnershipReconcileResult {
  verified: boolean;
  checkedBotCount: number;
  transferredBotIds: string[];
  frozenBotIds: string[];
  unfrozenBotIds: string[];
  pausedUnverifiedBotIds: string[];
  errorCode?: "authority_unverified";
}

export const createHttpOwnershipReconcileHubClient = (
  options: { hubUrl?: string | null; hubInstanceToken?: string | null; fetchImpl?: typeof fetch } = {}
): OwnershipReconcileHubClient | null => {
  const space = getServerSpaceConfig();
  const baseUrl = (options.hubUrl ?? space.hubUrl)?.replace(/\/+$/, "") ?? null;
  if (!baseUrl) return null;
  const token = options.hubInstanceToken ?? space.hubInstanceToken;
  const fetchFn = options.fetchImpl ?? fetch;
  return {
    async reconcileOwnership(request: BotOwnershipReconcileRequest): Promise<BotOwnershipReconcileResponse> {
      const hubPayload = {
        enterpriseId: request.enterpriseId,
        instanceId: request.instanceId,
        source: "STARTUP" as const,
        bots: request.bots.map((bot) => ({
          botId: bot.botId,
          claimedOwnerUserId: bot.localOwnerUserId ?? "",
          claimedOwnershipEpoch: bot.localEpoch,
          localOwnerUserId: bot.localOwnerUserId,
          localEpoch: bot.localEpoch,
          localLifecycleStatus: bot.localLifecycleStatus,
        })),
      };
      const response = await fetchFn(`${baseUrl}/api/v1/internal/handovers/reconcile-ownership`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          ...(token
            ? {
                authorization: `Bearer ${token}`,
                "x-hub-internal-token": token,
              }
            : {}),
          "x-outcomego-enterprise-id": request.enterpriseId,
          "x-outcomego-instance-id": request.instanceId,
        },
        body: JSON.stringify(hubPayload),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) {
        throw new Error(`Hub ownership reconcile failed with HTTP ${response.status}`);
      }
      const raw = (await response.json()) as Record<string, unknown>;
      if (Array.isArray(raw.authoritative)) {
        return raw as unknown as BotOwnershipReconcileResponse;
      }
      const results = Array.isArray(raw.results) ? (raw.results as Array<Record<string, unknown>>) : [];
      const authoritative: BotOwnershipReconcileResponse["authoritative"] = results.map((entry) => {
        const decision = typeof entry.decision === "string" ? entry.decision : "";
        const authoritativeState =
          typeof entry.authoritativeState === "string"
            ? entry.authoritativeState.toUpperCase()
            : typeof entry.lifecycleStatus === "string"
              ? entry.lifecycleStatus.toUpperCase()
              : "";
        let lifecycleStatus: "active" | "frozen" | "handover_pending" | "transferred" = "frozen";
        if (decision === "REJECT_AND_WIPE_LOCAL_CONTROL" || authoritativeState === "TRANSFERRED") {
          lifecycleStatus = "transferred";
        } else if (decision === "ALLOW" || authoritativeState === "ACTIVE") {
          lifecycleStatus = "active";
        } else if (authoritativeState === "HANDOVER_PENDING" || authoritativeState === "PENDING") {
          lifecycleStatus = "handover_pending";
        }
        return {
          botId: String(entry.botId ?? ""),
          ownerUserId:
            typeof entry.authoritativeOwnerUserId === "string"
              ? entry.authoritativeOwnerUserId
              : typeof entry.ownerUserId === "string"
                ? entry.ownerUserId
                : "",
          ownershipEpoch:
            typeof entry.authoritativeEpoch === "number"
              ? entry.authoritativeEpoch
              : typeof entry.authoritativeOwnershipEpoch === "number"
                ? entry.authoritativeOwnershipEpoch
                : typeof entry.ownershipEpoch === "number"
                  ? entry.ownershipEpoch
                  : 1,
          lifecycleStatus,
          revocationRequired:
            decision === "REJECT_AND_WIPE_LOCAL_CONTROL" ||
            decision === "PAUSE_BOT_UNVERIFIED" ||
            decision === "PAUSE_INSTANCE_INCOMPATIBLE" ||
            decision === "REJECT_CLIENT_INCOMPATIBLE",
          reasonCode: typeof entry.reason === "string" ? entry.reason : undefined,
        };
      });
      return {
        authoritative,
        serverTime: new Date().toISOString(),
      };
    },
  };
};

/**
 * Reconciles all local enterprise bots against Hub 008 authoritative ownership state before
 * startup recovery or on demand. Implements Fail-Closed offline protection and anti-resurrection
 * cleanup for restored source backups whose epoch or owner lags behind Hub authority.
 */
export async function reconcileEnterpriseBotOwnership(
  prisma: PrismaClient,
  revocation: BotRevocationService,
  options: {
    hubClient?: OwnershipReconcileHubClient | null;
    env?: NodeJS.ProcessEnv;
    triggerCleanup?: boolean;
  } = {}
): Promise<OwnershipReconcileResult> {
  const localBots = await prisma.bot.findMany({
    where: {
      spaceType: "enterprise",
      subagentIdentity: { is: null },
      enterpriseLifecycleStatus: { not: "transferred" },
    },
    select: {
      id: true,
      enterpriseId: true,
      ownerUserId: true,
      ownershipEpoch: true,
      enterpriseLifecycleStatus: true,
      frozenReason: true,
      activeHandoverId: true,
      status: true,
    },
  });

  if (localBots.length === 0) {
    return {
      verified: true,
      checkedBotCount: 0,
      transferredBotIds: [],
      frozenBotIds: [],
      unfrozenBotIds: [],
      pausedUnverifiedBotIds: [],
    };
  }

  const space = getServerSpaceConfig(options.env);
  const enterpriseId =
    space.enterpriseId ?? localBots.find((bot) => bot.enterpriseId)?.enterpriseId ?? "";
  const instanceId = space.instanceId ?? `instance-${process.pid}`;
  const hubClient =
    options.hubClient !== undefined
      ? options.hubClient
      : createHttpOwnershipReconcileHubClient({
          hubUrl: space.hubUrl,
          hubInstanceToken: space.hubInstanceToken,
        });

  const pauseAllUnverified = async (reason: string): Promise<OwnershipReconcileResult> => {
    const pausedUnverifiedBotIds: string[] = [];
    for (const bot of localBots) {
      if (bot.enterpriseLifecycleStatus === "active") {
        await revocation.freezeBot(bot.id, "authority_unverified", {
          actorUserId: "system:ownership-reconciler",
          abortRuntime: false,
        });
      }
      pausedUnverifiedBotIds.push(bot.id);
    }
    await prisma.$transaction((tx) =>
      appendSegmentedAuditEvent(
        tx,
        "ownership.reconcile.unverified",
        null,
        {
          enterpriseId,
          instanceId,
          reason,
          pausedBotCount: pausedUnverifiedBotIds.length,
        },
        { actorUserId: "system:ownership-reconciler" }
      )
    );
    return {
      verified: false,
      checkedBotCount: localBots.length,
      transferredBotIds: [],
      frozenBotIds: [],
      unfrozenBotIds: [],
      pausedUnverifiedBotIds,
      errorCode: "authority_unverified",
    };
  };

  if (!hubClient || !enterpriseId) {
    return pauseAllUnverified("hub_client_unconfigured");
  }

  let response: BotOwnershipReconcileResponse;
  try {
    response = await hubClient.reconcileOwnership({
      enterpriseId,
      instanceId,
      bots: localBots.map((bot) => ({
        botId: bot.id,
        localOwnerUserId: bot.ownerUserId,
        localEpoch: bot.ownershipEpoch,
        localLifecycleStatus: bot.enterpriseLifecycleStatus,
      })),
    });
  } catch (error) {
    return pauseAllUnverified(error instanceof Error ? error.message : "hub_unreachable");
  }

  const authoritativeByBotId = new Map(
    (response.authoritative ?? []).map((entry) => [entry.botId, entry] as const)
  );
  const transferredBotIds: string[] = [];
  const frozenBotIds: string[] = [];
  const unfrozenBotIds: string[] = [];

  for (const bot of localBots) {
    const auth = authoritativeByBotId.get(bot.id);
    if (!auth) {
      // Fail-closed: Hub did not confirm ownership for this local enterprise bot.
      if (bot.enterpriseLifecycleStatus === "active") {
        await revocation.freezeBot(bot.id, "authority_unverified", {
          actorUserId: "system:ownership-reconciler",
          abortRuntime: false,
        });
        frozenBotIds.push(bot.id);
      }
      continue;
    }

    const epochLagging = auth.ownershipEpoch > bot.ownershipEpoch;
    const ownerChanged = Boolean(auth.ownerUserId && bot.ownerUserId && auth.ownerUserId !== bot.ownerUserId);

    // Restored source backup or stale source instance: Hub confirms ownership moved to another
    // owner or newer epoch -> permanently transition local copy to `transferred` and clean up.
    if (epochLagging || ownerChanged || auth.lifecycleStatus === "transferred") {
      const handoverId = bot.activeHandoverId ?? crypto.randomUUID();
      await revocation.finalizeSourceTransfer(bot.id, handoverId, Math.max(auth.ownershipEpoch, bot.ownershipEpoch + 1), {
        actorUserId: "system:ownership-reconciler",
        triggerCleanup: options.triggerCleanup,
      });
      transferredBotIds.push(bot.id);
      continue;
    }

    // Current owner matches authoritative owner & epoch.
    if (auth.revocationRequired || auth.lifecycleStatus === "frozen") {
      if (bot.enterpriseLifecycleStatus !== "frozen") {
        await revocation.freezeBot(bot.id, auth.reasonCode ?? "hub_reconcile_frozen", {
          actorUserId: "system:ownership-reconciler",
          abortRuntime: false,
        });
        frozenBotIds.push(bot.id);
      }
      continue;
    }

    // If previously paused purely because Hub was offline at startup, unfreeze now that Hub verified it.
    if (
      auth.lifecycleStatus === "active" &&
      bot.enterpriseLifecycleStatus === "frozen" &&
      bot.frozenReason === "authority_unverified"
    ) {
      await revocation.unfreezeBot(bot.id, {
        actorUserId: "system:ownership-reconciler",
        reason: "authority_verified",
      });
      unfrozenBotIds.push(bot.id);
    }
  }

  return {
    verified: true,
    checkedBotCount: localBots.length,
    transferredBotIds,
    frozenBotIds,
    unfrozenBotIds,
    pausedUnverifiedBotIds: [],
  };
}

export class OwnershipReconciler {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly revocation: BotRevocationService,
    private readonly hubClient?: OwnershipReconcileHubClient | null
  ) {}

  reconcile(options: { env?: NodeJS.ProcessEnv; triggerCleanup?: boolean } = {}) {
    return reconcileEnterpriseBotOwnership(this.prisma, this.revocation, {
      hubClient: this.hubClient,
      ...options,
    });
  }
}

export async function recover(
  prisma: PrismaClient,
  boss: PgBoss,
  messaging: AgentMessaging,
  computerFetch: ComputerFetch,
  options: {
    revocation?: BotRevocationService;
    hubOwnershipClient?: OwnershipReconcileHubClient | null;
  } = {}
): Promise<void> {
  const revocation = options.revocation ?? new BotRevocationService(prisma, computerFetch);
  await reconcileEnterpriseBotOwnership(prisma, revocation, {
    hubClient: options.hubOwnershipClient,
  });
  const now = new Date();
  const archivedParentChildren = await prisma.subagent.findMany({
    where: { parentBot: { status: "archived" } },
    select: {
      id: true,
      parentBotId: true,
      childBotId: true,
      currentRunId: true,
      status: true,
    },
  });
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${TASK_RECOVERY_LOCK}))`;
    const activeRuns = await tx.run.findMany({
      where: { status: { in: [...SUBAGENT_RECOVERY_RUN_STATUSES] } },
      include: {
        bot: { select: { status: true, spaceType: true, enterpriseLifecycleStatus: true } },
        inboxEvents: { take: 1, select: { id: true, type: true, attempts: true, payload: true } },
      },
    });
    // On a server-only restart the computer may still be executing. Settle its
    // old turn before scheduling reconciliation; a database status alone does
    // not stop browser actions or release the Pi context.
    await Promise.all(activeRuns.filter(run => run.status === "running").map(async run => {
      const response = await computerFetch(COMPUTER_API_PATHS.turnCancel(run.id), { method: "POST", body: JSON.stringify({ recovery: true }), signal: AbortSignal.timeout(5_000) });
      if (response.ok) return;
      const message = await response.text();
      if (response.status === 400 && message.includes("Run is not actively executing")) return;
      throw new Error(`Could not reconcile the previous runtime turn (${response.status})`);
    }));
    const activeRunIds = activeRuns.map((run) => run.id);
    const interruptedSubagents = await tx.subagent.findMany({
      where: {
        currentRunId: { in: activeRunIds },
        status: { in: ["provisioning", "queued", "running"] },
        parentBot: { status: { not: "archived" } },
      },
    });
    const subagentRunIds = new Set(interruptedSubagents.map((subagent) => subagent.currentRunId));
    const cutOffTurns = await tx.run.findMany({
      where: {
        status: "running",
        origin: { in: [...NOTICE_ORIGINS] },
        channel: { archivedAt: null },
        bot: { status: { not: "archived" } },
      },
      select: { id: true, botId: true, channelId: true },
    });
    const retriedAutomationRuns = new Set<string>();
    for (const run of activeRuns) {
      const inbox = run.inboxEvents[0];
      if (run.status !== "running" || !inbox || automationRetryDelay(inbox.type, inbox.attempts) === null) continue;
      // The exclusive recovery gate has stopped the previous runtime. Keep the same
      // durable wake only if it has not acted; ordinary user recovery stays unchanged.
      await lockAgentLifecycle(tx, run.botId);
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`bot-run-claim:${run.botId}`}))`;
      await tx.$executeRaw`SELECT id FROM "outcomego_run" WHERE id = ${run.id}::uuid FOR NO KEY UPDATE`;
      const delay = await requeueAutomationWake(tx, {
        botId: run.botId, runId: run.id, inboxId: inbox.id, attempt: inbox.attempts,
      }, new Error("Runtime restarted before automation acted"));
      if (delay !== null) retriedAutomationRuns.add(run.id);
    }
    const interrupted = await tx.run.updateMany({
      where: { id: { in: activeRunIds.filter((id) => !retriedAutomationRuns.has(id)) }, status: "running" },
      data: {
        status: "interrupted",
        completedAt: now,
        error: {
          code: "runtime_restart",
          message: "Runtime restarted during this turn",
        },
      },
    });
    // A stopped host cannot know whether its in-flight provider call completed.
    // Keep completed receipts intact and never redrive an uncertain operation.
    await tx.pluginInvocation.updateMany({
      where: { status: "running", runId: { in: activeRunIds } },
      data: {
        status: "failed",
        error: PLUGIN_RESTART_UNKNOWN_OUTCOME,
        completedAt: now,
      },
    });
    const wokenParents = new Set<string>();
    for (const subagent of interruptedSubagents) {
      const attempt = subagent.currentRunId
        ? await tx.subagentAttempt.findUnique({
            where: { childRunId: subagent.currentRunId },
          })
        : null;
      const error = subagentRestartError;
      if (attempt && subagent.currentRunId && await recoverTaskInterruption(tx, messaging, subagent.id, subagent.currentRunId, attempt.id, error)) {
        await tx.run.updateMany({ where: { id: subagent.currentRunId, status: { in: ["queued", "running", "interrupted"] } }, data: { status: "interrupted", completedAt: now, error } });
        await tx.inboxEvent.updateMany({ where: { runId: subagent.currentRunId, status: { in: ["pending", "processing"] } }, data: { status: "completed", completedAt: now, error } });
        await tx.botRunLease.deleteMany({ where: { runId: subagent.currentRunId } });
        continue;
      }
      await tx.subagent.updateMany({
        where: {
          id: subagent.id,
          status: { in: ["provisioning", "queued", "running"] },
        },
        data: { status: "failed", error, completedAt: now },
      });
      if (attempt) {
        await tx.subagentAttempt.updateMany({
          where: {
            id: attempt.id,
            status: { in: ["provisioning", "queued", "running"] },
          },
          data: { status: "failed", error, completedAt: now },
        });
      }
      if (subagent.currentRunId) {
        await tx.run.updateMany({
          where: {
            id: subagent.currentRunId,
            status: { in: [...SUBAGENT_RECOVERY_RUN_STATUSES] },
          },
          data: { status: "interrupted", completedAt: now, error },
        });
        await tx.inboxEvent.updateMany({
          where: {
            runId: subagent.currentRunId,
            status: { in: ["pending", "processing"] },
          },
          data: { status: "completed", completedAt: now, error },
        });
        await tx.botRunLease.deleteMany({ where: { runId: subagent.currentRunId } });
      }
      await appendEvent(tx, "subagent.failed", subagent.id, {
        subagentId: subagent.id,
        parentBotId: subagent.parentBotId,
        childBotId: subagent.childBotId,
        runId: subagent.currentRunId,
        attemptId: attempt?.id,
        parentToolCallId: attempt?.parentToolCallId,
        ...error,
      });
      if (attempt) {
        const parent = await tx.bot.findUnique({
          where: { id: subagent.parentBotId },
          select: { status: true },
        });
        if (parent && ["active", "provisioning"].includes(parent.status)) {
          wokenParents.add(`${subagent.parentBotId}:${attempt.parentChannelId}`);
          const taskContextRunId = await continueRequest(tx, {
            botId: subagent.parentBotId, channelId: attempt.parentChannelId,
            sourceRunId: subagent.requestRunId ?? attempt.parentRunId,
          });
          await messaging.enqueueWake(tx, {
            botId: subagent.parentBotId,
            channelId: attempt.parentChannelId,
            taskContextRunId,
            origin: "background_revival",
            type: "subagent.failed",
            content: renderSubagentRevivalPrompt({
              title: subagentTitle(attempt.prompt),
              subagentType: subagent.subagentType,
              status: "failed",
              result: error.message,
            }),
            revival: {
              block: subagentRevivalBlock({ title: subagentTitle(attempt.prompt), subagentType: subagent.subagentType, status: "failed", result: error.message }),
              subagentType: subagent.subagentType,
            },
            clientId: `subagent:${subagent.id}:failed:${subagent.currentRunId}`,
            priority: 260,
          });
        }
      }
    }
    const orphanedActiveChildren = archivedParentChildren.filter((child) =>
      ["provisioning", "queued", "running", "waiting"].includes(child.status)
    );
    for (const child of orphanedActiveChildren) {
      const attempt = child.currentRunId
        ? await tx.subagentAttempt.findUnique({
            where: { childRunId: child.currentRunId },
          })
        : null;
      await tx.subagent.updateMany({
        where: {
          id: child.id,
          status: { in: ["provisioning", "queued", "running", "waiting"] },
        },
        data: { status: "stopped", stoppedAt: now, completedAt: now, nextCheckAt: null },
      });
      if (attempt) {
        await tx.subagentAttempt.updateMany({
          where: {
            id: attempt.id,
            status: { in: ["provisioning", "queued", "running", "waiting"] },
          },
          data: { status: "stopped", stoppedAt: now, completedAt: now },
        });
      }
      if (child.currentRunId) {
        await tx.run.updateMany({
          where: {
            id: child.currentRunId,
            status: { in: ["queued", "running", "interrupted"] },
          },
          data: {
            status: "cancelled",
            completedAt: now,
            error: {
              code: "parent_archived",
              message: "The parent agent was archived",
            },
          },
        });
        await tx.inboxEvent.updateMany({
          where: {
            runId: child.currentRunId,
            status: { in: ["pending", "processing"] },
          },
          data: {
            status: "completed",
            completedAt: now,
            error: { code: "parent_archived" },
          },
        });
        await tx.botRunLease.deleteMany({ where: { runId: child.currentRunId } });
      }
      await appendEvent(tx, "subagent.stopped", child.id, {
        subagentId: child.id,
        parentBotId: child.parentBotId,
        childBotId: child.childBotId,
        runId: child.currentRunId,
        attemptId: attempt?.id,
        parentToolCallId: attempt?.parentToolCallId,
        reason: "parent_archived_recovery",
      });
    }
    const orphanedChildBotIds = archivedParentChildren.map((child) => child.childBotId);
    await tx.bot.updateMany({
      where: { id: { in: orphanedChildBotIds } },
      data: { status: "archived" },
    });
    await tx.channel.updateMany({
      where: { directKey: { in: orphanedChildBotIds.map((id) => `bot:${id}`) } },
      data: { archivedAt: now },
    });
    await tx.botRunLease.deleteMany({ where: { expiresAt: { lt: now } } });
    await tx.inboxEvent.updateMany({
      where: {
        status: "processing",
        claimedAt: { lt: new Date(now.getTime() - 15 * 60_000) },
      },
      data: { status: "pending", claimedAt: null },
    });
    // Keep an interrupted foreground request owned too. Reuse the original
    // context and bounded host-redrive identity; never replay it as a new user
    // action or spin an unbounded restart loop.
    const reconciledRunIds = new Set<string>();
    for (const run of activeRuns.filter(run => run.status === "running" && ["user", "handoff_resume"].includes(run.origin) && run.bot.status === "active" && (run.bot.spaceType !== "enterprise" || run.bot.enterpriseLifecycleStatus === "active") && run.channelId)) {
      const current = await tx.run.findUnique({ where: { id: run.id }, select: { status: true } });
      if (current?.status !== "interrupted") continue;
      const payload = run.inboxEvents[0]?.payload as { content?: string; taskContextRunId?: string; attachments?: AssetRef[] } | undefined;
      if (!payload?.content) continue;
      const context = payload.taskContextRunId ?? run.id;
      const prefix = `runtime-recovery:${context}:`;
      const attempts = await tx.inboxEvent.count({ where: { idempotencyKey: { startsWith: prefix } } });
      await tx.inboxEvent.updateMany({ where: { runId: run.id, status: { in: ["pending", "processing"] } }, data: { status: "completed", completedAt: now } });
      await tx.botRunLease.deleteMany({ where: { runId: run.id } });
      if (attempts >= 3) continue;
      await messaging.enqueueWake(tx, { botId: run.botId, channelId: run.channelId!, origin: "handoff_resume", type: "runtime.reconcile", clientId: `${prefix}${attempts + 1}`, priority: 300, taskContextRunId: context, interruptedRunId: run.id, attachments: payload.attachments,
        content: `OutcomeGo restarted during this user's pending request (for example, for an update) and cut off your previous turn. If you mention the interruption, call it a restart. Continue from the current transcript and authoritative state. Check existing delegated tasks before launching work; do not duplicate sends, submissions or completed actions, and respect newer cancellations and scope.\nOriginal pending request:\n${payload.content}` });
      reconciledRunIds.add(run.id);
    }
    // Ask for a resend only when no saved continuation will recover this turn.
    // A failed Task's parent also speaks through its own wake instead.
    for (const run of cutOffTurns) {
      if (!run.channelId || retriedAutomationRuns.has(run.id) || subagentRunIds.has(run.id) || reconciledRunIds.has(run.id) || wokenParents.has(`${run.botId}:${run.channelId}`)) continue;
      await tx.channelMessage.createMany({
        data: [{
          channelId: run.channelId,
          clientId: `restart-interrupted:${run.id}`,
          sender: "system",
          content: RESTART_INTERRUPTED_NOTICE,
          metadata: { type: "event", event: { type: "turn-interrupted", reason: "restart", runId: run.id } },
          createdAt: now,
        }],
        skipDuplicates: true,
      });
    }
    if (interrupted.count > 0) {
      await appendEvent(tx, "runtime.recovered", null, {
        interruptedRuns: interrupted.count,
      });
    }
  }, { timeout: 30_000 });
  await Promise.all(
    archivedParentChildren.map((child) =>
      computerFetch(`/v1/screens/${child.childBotId}`, {
        method: "DELETE",
        signal: AbortSignal.timeout(5_000),
      }).catch(() => undefined)
    )
  );
  const provisioningBots = await prisma.bot.findMany({
    where: {
      status: "provisioning",
      OR: [{ spaceType: "personal" }, { enterpriseLifecycleStatus: "active" }],
    },
    select: { id: true },
  });
  for (const { id: botId } of provisioningBots) {
    await boss.send(
      "bot-provision",
      { botId },
      {
        retryLimit: 8,
        retryDelay: 2,
        retryBackoff: true,
        expireInSeconds: 3 * 60,
      }
    );
  }
  const pendingBootstraps = await prisma.bot.findMany({
    where: {
      status: "active",
      onboardingStatus: "pending",
      OR: [{ spaceType: "personal" }, { enterpriseLifecycleStatus: "active" }],
    },
    select: {
      id: true,
      channelMemberships: {
        where: { channel: { kind: "bot_dm", archivedAt: null } },
        select: { channelId: true },
        take: 1,
      },
    },
  });
  for (const bot of pendingBootstraps) {
    const channelId = bot.channelMemberships[0]?.channelId;
    if (!channelId) continue;
    await prisma.$transaction((tx) => messaging.enqueueBootstrap(tx, bot.id, channelId));
  }
  const pendingBots = await prisma.inboxEvent.findMany({
    where: {
      status: "pending",
      availableAt: { lte: now },
      bot: {
        status: "active",
        OR: [{ spaceType: "personal" }, { enterpriseLifecycleStatus: "active" }],
      },
    },
    distinct: ["botId"],
    select: { botId: true },
  });
  for (const { botId } of pendingBots) {
    await boss.send("bot-wake", { botId }, { retryLimit: 5, retryDelay: 2, retryBackoff: true });
  }
  await messaging.recoverRounds();
  // Ordinary chat/Task recovery finishes first. Outcome recovery only follows its own
  // WorkItems and reuses their isolated thread and lease identity.
  let outcomeCursor: string | null = null;
  do {
    const batch = await recoverOutcomeWorkItems(prisma, { messaging }, outcomeCursor);
    outcomeCursor = batch.nextCursor;
  } while (outcomeCursor);
}
