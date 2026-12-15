import { Prisma } from "@outcomego/db";
import type { ModelErrorCategory } from "@outcomego/contracts/model-governance";
import { finalizeInterruptedItems } from "./interrupted-progress";
import { isMemoryCurationInboxType } from "./memory-curation";
import { requestIsStopped } from "./request-state";
import { requestWakeAllowed } from "./request-progress";
import { SideEffectGuard } from "./side-effect-guard";

/** Three retries after the first attempt, only before any observable action. */
export const AUTOMATION_RETRY_DELAYS_MS = [30_000, 120_000, 300_000] as const;
export const AUTOMATION_ATTEMPT_LIMIT = AUTOMATION_RETRY_DELAYS_MS.length + 1;
const retryableWakes = new Set([
  "routine.scheduled",
  "routine.manual",
  "routine.event",
  "memory_curation.scheduled",
  "memory_curation.manual",
  "automation.wake_parent",
  "request.check",
]);

/**
 * Error categories/codes that must NEVER be delayed-requeued by the automation retry loop.
 * Covers Hub 003 / 017.2 fail-closed model governance errors, authorization revocations,
 * ownership drift, and side-effect verification pauses.
 */
export const NON_QUEUE_RETRYABLE_MODEL_ERROR_CODES: ReadonlySet<
  | ModelErrorCategory
  | "account_quota_exhausted"
  | "cost_bearer_unknown"
  | "auth_revoked"
  | "ownership_stale"
  | "priority_peer_interrupt"
> = new Set([
  "rate_limited",
  "quota_exhausted",
  "account_quota_exhausted",
  "budget_exhausted",
  "cost_bearer_unknown",
  "no_available_model",
  "capability_disabled",
  "auth_revoked",
  "auth_invalid",
  "owner_revoked",
  "ownership_stale",
  "hub_unreachable",
  "policy_unconfirmed",
  "paused_needs_verification",
  "cancelled",
  "acp_admission_denied",
  "priority_peer_interrupt",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const normalizeErrorToken = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return normalized || null;
};

const readErrorTokensFromObject = (source: unknown, depth = 0): string[] => {
  if (!source || depth > 2) return [];
  if (typeof source === "string") {
    const token = normalizeErrorToken(source);
    return token ? [token] : [];
  }
  if (!isRecord(source)) return [];
  const tokens: string[] = [];
  for (const key of ["category", "errorCategory", "code", "reasonCode", "pauseReasonCode"] as const) {
    const token = normalizeErrorToken(source[key]);
    if (token) tokens.push(token);
  }
  if (isRecord(source.details)) {
    tokens.push(...readErrorTokensFromObject(source.details, depth + 1));
  }
  if (isRecord(source.error)) {
    tokens.push(...readErrorTokensFromObject(source.error, depth + 1));
  }
  if (source.cause !== undefined && source.cause !== source) {
    tokens.push(...readErrorTokensFromObject(source.cause, depth + 1));
  }
  return tokens;
};

const hasExplicitNonRetryableFlag = (source: unknown, depth = 0): boolean => {
  if (!isRecord(source) || depth > 2) return false;
  if (source.nonRetryableByQueue === true) return true;
  if (isRecord(source.details) && source.details.nonRetryableByQueue === true) return true;
  if (source.cause !== undefined && source.cause !== source) {
    return hasExplicitNonRetryableFlag(source.cause, depth + 1);
  }
  return false;
};

export const extractModelErrorCode = (
  error: unknown,
  runError?: unknown,
  pauseReasonCode?: string | null
): string | null => {
  const candidates = [
    ...readErrorTokensFromObject(error),
    ...readErrorTokensFromObject(runError),
    ...(pauseReasonCode ? [normalizeErrorToken(pauseReasonCode)].filter((v): v is string => v !== null) : []),
  ];
  for (const candidate of candidates) {
    if ((NON_QUEUE_RETRYABLE_MODEL_ERROR_CODES as ReadonlySet<string>).has(candidate)) {
      return candidate;
    }
  }
  return candidates[0] ?? null;
};

export const isNonQueueRetryableModelError = (
  error: unknown,
  runError?: unknown,
  pauseReasonCode?: string | null
): boolean => {
  if (hasExplicitNonRetryableFlag(error) || hasExplicitNonRetryableFlag(runError)) {
    return true;
  }
  const candidates = [
    ...readErrorTokensFromObject(error),
    ...readErrorTokensFromObject(runError),
    ...(pauseReasonCode ? [normalizeErrorToken(pauseReasonCode)].filter((v): v is string => v !== null) : []),
  ];
  return candidates.some((candidate) =>
    (NON_QUEUE_RETRYABLE_MODEL_ERROR_CODES as ReadonlySet<string>).has(candidate)
  );
};

export const automationRetryDelay = (
  type: string,
  attempts: number,
  error?: unknown
): number | null => {
  if (error !== undefined && isNonQueueRetryableModelError(error)) {
    return null;
  }
  return retryableWakes.has(type) && Number.isInteger(attempts) && attempts >= 1
    ? AUTOMATION_RETRY_DELAYS_MS[attempts - 1] ?? null
    : null;
};

/** Caller holds the recovery/claim and run gates. Queue notification is a post-commit hint;
 * the durable pending row is also picked up by the periodic worker sweep. */
export async function requeueAutomationWake(
  tx: Prisma.TransactionClient,
  input: { botId: string; runId: string; inboxId: string; attempt: number },
  error: unknown
): Promise<number | null> {
  const [run, inbox, bot] = await Promise.all([
    tx.run.findUnique({ where: { id: input.runId } }),
    tx.inboxEvent.findUnique({ where: { id: input.inboxId } }),
    tx.bot.findUnique({
      where: { id: input.botId },
      select: { status: true, spaceType: true, enterpriseLifecycleStatus: true },
    }),
  ]);
  const delay = inbox && automationRetryDelay(inbox.type, inbox.attempts, error);
  if (
    delay === null || !inbox || inbox.attempts !== input.attempt || inbox.status !== "processing" ||
    inbox.runId !== input.runId || inbox.botId !== input.botId ||
    bot?.status !== "active" ||
    (bot.spaceType === "enterprise" && bot.enterpriseLifecycleStatus !== "active") ||
    !run || !["running", "failed"].includes(run.status) ||
    isNonQueueRetryableModelError(error, run.error, run.pauseReasonCode) ||
    requestIsStopped(run)
  ) return null;
  if (!(await requestWakeAllowed(tx, inbox))) return null;

  const sideEffectDecision = await SideEffectGuard.inspectRun(tx, input.runId);
  if (!sideEffectDecision.allowAutoReplay) {
    if (sideEffectDecision.requiresVerification) {
      await SideEffectGuard.markPausedNeedsVerification(tx, sideEffectDecision);
    }
    return null;
  }

  if (run.origin === "routine") {
    if (isMemoryCurationInboxType(inbox.type)) {
      if (inbox.type === "memory_curation.scheduled") {
        const curation = await tx.botMemoryCuration.findUnique({
          where: { botId: input.botId },
          select: { enabled: true },
        });
        if (!curation?.enabled) return null;
      }
    } else {
      const payload = inbox.payload as { automationContextRunId?: string } | null;
      const execution = await tx.routineExecution.findUnique({
        where: { runId: payload?.automationContextRunId ?? input.runId },
        select: { routine: { select: { deletedAt: true, pausedAt: true, enabled: true } } },
      });
      if (!execution || execution.routine.deletedAt || execution.routine.pausedAt || !execution.routine.enabled) return null;
    }
  }
  await finalizeInterruptedItems(tx, input.runId, false);
  await tx.botRunLease.deleteMany({ where: { runId: input.runId } });
  await tx.inboxEvent.update({
    where: { id: input.inboxId },
    data: { status: "pending", claimedAt: null, completedAt: null, error: Prisma.DbNull, availableAt: new Date(Date.now() + delay) },
  });
  await tx.run.update({
    where: { id: input.runId }, data: { status: "queued", error: Prisma.DbNull, completedAt: null },
  });
  await tx.event.create({
    data: {
      topic: "run.retry_queued", entityId: input.runId,
      payload: {
        botId: input.botId, inboxId: input.inboxId, attempt: input.attempt,
        attemptLimit: AUTOMATION_ATTEMPT_LIMIT, delayMs: delay,
        message: error instanceof Error ? error.message : String(error),
      },
    },
  });
  return delay;
}
