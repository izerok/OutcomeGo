import {
  agentNotificationPresentation,
  classifyUsageTaskType,
  DEFAULT_RUNTIME_ENGINE,
  HUB_INTERNAL_HEADERS,
  isModelCapabilitySlot,
  isUsageStatus,
  type ComputerEvent,
  type InferenceFallbackRecord,
  type ModelCapabilitySlot,
  type UsageMediaUnits,
  type UsageReportEvent,
} from "@outcomego/contracts";
import { Prisma, type PrismaClient, type RunItemKind, type RunItemStatus } from "@outcomego/db";
import {
  type AgentDataStore,
  saveSilentAutomationResult,
  publishChannelNotification,
  publishMessageNotification,
  markSettlementMessage,
  runHasOpenWork,
} from "@outcomego/messaging";
import { HUB_MANAGED_PROVIDER_SENTINEL, isEnterpriseWorkerSpace } from "./inference-selection";
import { postgresJson } from "./postgres-json";
import { lockWakeAttempt, ownsWakeAttempt, type WakeAttempt } from "./wake-attempt";

const json = (value: unknown): Prisma.InputJsonValue =>
  postgresJson(value) as Prisma.InputJsonValue;

const optionalNonNegativeCount = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;

/**
 * Redacts underlying provider, model, and account details from `bot.session.attached` payloads
 * in enterprise spaces so clients never observe Hub-managed upstream model identities.
 */
export function sanitizeEnterpriseSessionAttachedEvent(
  event: Extract<ComputerEvent, { type: "session.attached" }>
): Record<string, unknown> {
  return {
    type: event.type,
    runtimeEngine: event.runtimeEngine,
    inferenceProvider: HUB_MANAGED_PROVIDER_SENTINEL,
    contextSessionId: event.contextSessionId,
    sessionId: event.sessionId,
    sessionPath: event.sessionPath,
    model: HUB_MANAGED_PROVIDER_SENTINEL,
  };
}

/**
 * Redacts underlying provider/model/account identifiers from `run.inference_fallback` payloads
 * when operating in an enterprise space.
 */
export function sanitizeEnterpriseInferenceFallbackPayload(payload: {
  runId: string;
  botId: string;
  fallback?: InferenceFallbackRecord | null;
}): Record<string, unknown> {
  return {
    runId: payload.runId,
    botId: payload.botId,
    fromLevel: payload.fallback?.fromLevel ?? "bot",
    toLevel: "global",
    requestedProviderId: HUB_MANAGED_PROVIDER_SENTINEL,
    requestedModelId: HUB_MANAGED_PROVIDER_SENTINEL,
    reason: "Managed by OutcomeGo Hub",
  };
}

/**
 * Idempotently persists a `usage.reported` event into `ModelUsageRecord` keyed by `invocationId`.
 * Missing token metrics remain `null` and are never coerced to `0`.
 */
export async function persistUsageReportedEvent(
  tx: Prisma.TransactionClient,
  input: {
    runId: string;
    botId: string;
    event: Extract<ComputerEvent, { type: "usage.reported" }>;
  }
): Promise<{ created: boolean; updated: boolean }> {
  const { runId, botId, event } = input;
  const [bot, run, existing] = await Promise.all([
    tx.bot.findUnique({
      where: { id: botId },
      select: {
        spaceType: true,
        enterpriseId: true,
        ownerUserId: true,
        ownershipEpoch: true,
        runtimeEngine: true,
        runtimeAdapterId: true,
        environmentMode: true,
        subagentIdentity: {
          select: {
            subagentType: true,
            parentBotId: true,
            parentBot: {
              select: {
                spaceType: true,
                enterpriseId: true,
                ownerUserId: true,
                ownershipEpoch: true,
                runtimeEngine: true,
                runtimeAdapterId: true,
                environmentMode: true,
              },
            },
          },
        },
      },
    }),
    tx.run.findUnique({
      where: { id: runId },
      select: {
        origin: true,
        ownershipEpoch: true,
        runtimeEngine: true,
        runtimeAdapterId: true,
        externalSideEffectState: true,
        inferenceProvider: true,
        inferenceModel: true,
        desktopRequired: true,
        targetComputerId: true,
      },
    }),
    tx.modelUsageRecord.findUnique({
      where: { invocationId: event.invocationId },
      select: { id: true, usageStatus: true, providerId: true, modelId: true, taskType: true },
    }),
  ]);

  const subagentIdentity = bot?.subagentIdentity ?? null;
  const ownerBot = subagentIdentity?.parentBot ?? bot;
  const effectiveBotId = subagentIdentity?.parentBotId ?? botId;
  const isComputerUseSubagent = subagentIdentity?.subagentType === "computerUse";

  const isKnown = event.usageStatus === "known";
  const inputTokens = isKnown ? optionalNonNegativeCount(event.inputTokens) : null;
  const cachedInputTokens = isKnown ? optionalNonNegativeCount(event.cachedInputTokens) : null;
  const outputTokens = isKnown ? optionalNonNegativeCount(event.outputTokens) : null;
  const reasoningTokens = isKnown ? optionalNonNegativeCount(event.reasoningTokens) : null;
  const hasAnyToken =
    inputTokens !== null ||
    cachedInputTokens !== null ||
    outputTokens !== null ||
    reasoningTokens !== null;
  const effectiveStatus =
    event.usageStatus === "not_applicable"
      ? "not_applicable"
      : isKnown && hasAnyToken
        ? "known"
        : "unknown";

  const enterprise = isEnterpriseWorkerSpace({
    spaceType: ownerBot?.spaceType,
    enterpriseId: ownerBot?.enterpriseId,
  });
  const capability: ModelCapabilitySlot =
    run?.origin === "routine" || run?.origin === "event"
      ? "automation"
      : run?.origin === "outcome_thread"
        ? "planning"
        : isComputerUseSubagent
          ? "automation"
          : "chat";
  const providerId = enterprise
    ? null
    : event.providerId?.trim() || run?.inferenceProvider?.trim() || null;
  const modelId = enterprise
    ? null
    : event.modelId?.trim() || run?.inferenceModel?.trim() || null;
  const taskType = enterprise
    ? null
    : classifyUsageTaskType({
        runOrigin: run?.origin ?? null,
        capability,
        desktopRequired: run?.desktopRequired === true,
        usedCloudComputerTool: event.usedCloudComputerTool === true,
        hasDedicatedComputerTarget: Boolean(
          run?.targetComputerId && ownerBot?.environmentMode !== "headless_only"
        ),
      });

  if (existing) {
    // Idempotent deduplication: never duplicate or downgrade an already-known usage record.
    if (existing.usageStatus === "unknown" && effectiveStatus === "known") {
      await tx.modelUsageRecord.update({
        where: { invocationId: event.invocationId },
        data: {
          usageStatus: effectiveStatus,
          inputTokens,
          cachedInputTokens,
          outputTokens,
          reasoningTokens,
          ...(!enterprise && !existing.providerId && providerId ? { providerId } : {}),
          ...(!enterprise && !existing.modelId && modelId ? { modelId } : {}),
          ...(!enterprise && !existing.taskType && taskType ? { taskType } : {}),
          ...(event.mediaUnits !== undefined
            ? { mediaUnits: event.mediaUnits === null ? Prisma.DbNull : json(event.mediaUnits) }
            : {}),
        },
      });
      return { created: false, updated: true };
    }
    return { created: false, updated: false };
  }

  const spaceMode = enterprise ? "enterprise" : "personal";
  const spaceId = enterprise
    ? ownerBot?.enterpriseId?.trim() || process.env.OUTCOMEGO_ENTERPRISE_ID?.trim() || "enterprise"
    : "personal";
  const ownerUserId =
    ownerBot?.ownerUserId?.trim() || process.env.OUTCOMEGO_OWNER_USER_ID?.trim() || "local-owner";
  const ownershipEpoch = subagentIdentity
    ? (ownerBot?.ownershipEpoch ?? run?.ownershipEpoch ?? 1)
    : (run?.ownershipEpoch ?? ownerBot?.ownershipEpoch ?? 1);
  const occurredAt = Number.isNaN(Date.parse(event.occurredAt))
    ? new Date()
    : new Date(event.occurredAt);

  await tx.modelUsageRecord.create({
    data: {
      invocationId: event.invocationId,
      spaceMode,
      spaceId,
      ownerUserId,
      botId: effectiveBotId,
      ownershipEpoch,
      runId,
      capability,
      runtimeEngine: event.runtimeEngine ?? run?.runtimeEngine ?? ownerBot?.runtimeEngine ?? DEFAULT_RUNTIME_ENGINE,
      adapterId: event.adapterId ?? run?.runtimeAdapterId ?? ownerBot?.runtimeAdapterId ?? null,
      providerId,
      modelId,
      taskType,
      usageStatus: effectiveStatus,
      inputTokens: effectiveStatus === "known" ? inputTokens : null,
      cachedInputTokens: effectiveStatus === "known" ? cachedInputTokens : null,
      outputTokens: effectiveStatus === "known" ? outputTokens : null,
      reasoningTokens: effectiveStatus === "known" ? reasoningTokens : null,
      mediaUnits: event.mediaUnits ? json(event.mediaUnits) : Prisma.DbNull,
      costBearer: enterprise ? json({ enterpriseId: spaceId }) : Prisma.DbNull,
      sideEffectPending: run?.externalSideEffectState === "pending_verify",
      occurredAt,
    },
  });
  return { created: true, updated: false };
}

export interface WorkerUsageFlushOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  limit?: number;
}

/**
 * Lightweight Worker-side flush of pending enterprise `ModelUsageRecord` rows to Hub 003
 * (`POST /api/v1/models/usage-reports`), keyed idempotently by `invocationId`.
 */
export async function flushPendingReportsToHub(
  prisma: Pick<PrismaClient, "modelUsageRecord">,
  options: WorkerUsageFlushOptions = {}
): Promise<{ attempted: number; reported: number }> {
  const env = options.env ?? process.env;
  const hubUrl = (env.OUTCOMEGO_HUB_URL ?? "").trim().replace(/\/+$/, "");
  if (!hubUrl || typeof prisma.modelUsageRecord?.findMany !== "function") {
    return { attempted: 0, reported: 0 };
  }
  const limit = options.limit ?? 50;
  const pending = await prisma.modelUsageRecord.findMany({
    where: {
      spaceMode: "enterprise",
      reportedToHubAt: null,
    },
    orderBy: { occurredAt: "asc" },
    take: limit,
  });
  if (pending.length === 0) return { attempted: 0, reported: 0 };

  const enterpriseId =
    (env.OUTCOMEGO_ENTERPRISE_ID ?? "").trim() || pending[0]?.spaceId || "enterprise";
  const instanceId = (env.OUTCOMEGO_INSTANCE_ID ?? "").trim() || null;
  const token = (env.OUTCOMEGO_HUB_INSTANCE_TOKEN ?? "").trim();
  const fetchImpl = options.fetchImpl ?? fetch;

  const normalizeSlotForHub = (raw: string): ModelCapabilitySlot => {
    if (isModelCapabilitySlot(raw)) return raw;
    switch (raw) {
      case "utility":
        return "background";
      case "compaction":
        return "compression";
      case "computer_use":
      case "routine":
        return "automation";
      case "image_generate":
        return "image_gen";
      case "stt":
        return "realtime_stt";
      case "tts":
        return "realtime_tts";
      default:
        return "chat";
    }
  };

  const events = pending.map((row) => {
    const capabilitySlot = normalizeSlotForHub(row.capability);
    const usageStatus = isUsageStatus(row.usageStatus) ? row.usageStatus : "unknown";
    const inputTokens = usageStatus === "known" ? row.inputTokens : null;
    const outputTokens = usageStatus === "known" ? row.outputTokens : null;
    const rawBearer =
      row.costBearer && typeof row.costBearer === "object" && !Array.isArray(row.costBearer)
        ? (row.costBearer as unknown as UsageReportEvent["costBearer"])
        : null;
    const rowEnterpriseId = rawBearer?.enterpriseId || enterpriseId;
    const periodKey = row.occurredAt.toISOString().slice(0, 7);
    return {
      invocationId: row.invocationId,
      enterpriseId: rowEnterpriseId,
      spaceId: row.spaceId || rowEnterpriseId,
      memberId: row.ownerUserId,
      ownerUserId: row.ownerUserId,
      botId: row.botId,
      ownershipEpoch: row.botId ? Math.max(1, Math.trunc(row.ownershipEpoch || 1)) : null,
      taskId: row.runId,
      delegationId: rawBearer?.delegationId ?? null,
      capabilitySlot,
      runtimeType: row.runtimeEngine === "acp" ? "acp" : "pi",
      acpRuntimeId: row.adapterId,
      costBearer: {
        enterpriseId: rowEnterpriseId,
        departmentId: rawBearer?.departmentId ?? null,
        projectId: rawBearer?.projectId ?? null,
        memberId: row.ownerUserId,
        delegationId: rawBearer?.delegationId ?? null,
        verified: true,
      },
      usageStatus,
      estimated: false,
      inputTokens,
      outputTokens,
      totalTokens:
        typeof inputTokens === "number" && typeof outputTokens === "number"
          ? inputTokens + outputTokens
          : null,
      costMicros: null,
      periodKey,
      sideEffectPending: row.sideEffectPending,
    };
  });

  const response = await fetchImpl(`${hubUrl}/api/v1/models/usage-reports`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { [HUB_INTERNAL_HEADERS.internalToken]: token } : {}),
      ...(enterpriseId ? { [HUB_INTERNAL_HEADERS.enterpriseId]: enterpriseId } : {}),
      ...(instanceId ? { [HUB_INTERNAL_HEADERS.instanceId]: instanceId } : {}),
    },
    body: JSON.stringify({
      enterpriseId,
      events,
    }),
    signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
  });
  if (!response.ok) {
    return { attempted: pending.length, reported: 0 };
  }

  const reportedAt = new Date();
  const ids = pending.map((row) => row.invocationId);
  const result = await prisma.modelUsageRecord.updateMany({
    where: { invocationId: { in: ids } },
    data: { reportedToHubAt: reportedAt },
  });
  return { attempted: pending.length, reported: result.count };
}

const itemType = (item: Record<string, unknown>): RunItemKind => {
  switch (item.type) {
    case "agentMessage":
      return "agent_message";
    case "reasoning":
    case "plan":
      return "reasoning";
    case "commandExecution":
      return "command";
    case "fileChange":
      return "file_change";
    case "contextCompaction":
      return "compaction";
    default:
      return "tool";
  }
};

const itemStatus = (item: Record<string, unknown>, completed: boolean): RunItemStatus => {
  if (completed) {
    const status = String(item.status ?? "completed").toLowerCase();
    if (status.includes("fail")) return "failed";
    if (status.includes("cancel") || status.includes("declin")) return "cancelled";
    return "completed";
  }
  return "running";
};

export interface ProjectionOptions {
  flushPendingReportsToHub?: (limit?: number) => Promise<{ attempted: number; reported: number }>;
  hubFetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

export class Projection {
  private readonly flushUsage?: (limit?: number) => Promise<{ attempted: number; reported: number }>;
  private readonly hubFetch?: typeof fetch;
  private readonly env: NodeJS.ProcessEnv;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly agentData?: AgentDataStore,
    options: ProjectionOptions = {}
  ) {
    this.flushUsage = options.flushPendingReportsToHub;
    this.hubFetch = options.hubFetch;
    this.env = options.env ?? process.env;
  }

  private triggerUsageFlush(): void {
    const flush = this.flushUsage
      ? () => this.flushUsage!(50)
      : () =>
          flushPendingReportsToHub(this.prisma, {
            env: this.env,
            fetchImpl: this.hubFetch,
            limit: 50,
          });
    void flush().catch(() => undefined);
  }

  async apply(runId: string, conversationId: string, botId: string, event: ComputerEvent, attempt?: WakeAttempt): Promise<boolean> {
    event = postgresJson(event) as ComputerEvent;
    let applied: boolean;
    if (!attempt) {
      await this.project(this.prisma, (work) => this.prisma.$transaction(work), runId, conversationId, botId, event);
      applied = true;
    } else {
      applied = await this.prisma.$transaction(async (tx) => {
        await lockWakeAttempt(tx, attempt);
        if (!(await ownsWakeAttempt(tx, attempt))) return false;
        await this.project(tx, (work) => work(tx), runId, conversationId, botId, event);
        return true;
      });
    }
    if (
      applied &&
      (event.type === "usage.reported" || event.type === "turn.completed") &&
      (this.flushUsage || isEnterpriseWorkerSpace(undefined, this.env) || Boolean(this.env.OUTCOMEGO_HUB_URL?.trim()))
    ) {
      this.triggerUsageFlush();
    }
    return applied;
  }

  private async project(
    db: Prisma.TransactionClient,
    transaction: <T>(work: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>,
    runId: string, conversationId: string, botId: string, event: ComputerEvent
  ): Promise<void> {
    switch (event.type) {
      case "session.attached":
        await transaction(async (tx) => {
          const bot = await tx.bot.findUniqueOrThrow({
            where: { id: botId },
          });
          const contextSession = await tx.contextSession.findUniqueOrThrow({
            where: { id: event.contextSessionId },
          });
          if (contextSession.botId !== botId) {
            throw new Error("Runtime attempted to attach another bot's context session");
          }
          if (bot.runtimeEngine !== event.runtimeEngine) {
            throw new Error("Runtime attempted to replace the bot's immutable engine");
          }
          if (
            contextSession.runtimeSessionPath &&
            contextSession.runtimeSessionPath !== event.sessionPath
          ) {
            throw new Error("Runtime attempted to replace an immutable context session");
          }
          if (
            contextSession.runtimeSessionId &&
            contextSession.runtimeSessionId !== event.sessionId
          ) {
            throw new Error("Runtime attempted to replace an immutable context session ID");
          }
          const enterprise = isEnterpriseWorkerSpace({
            spaceType: bot.spaceType,
            enterpriseId: bot.enterpriseId,
          });
          await tx.contextSession.update({
            where: { id: contextSession.id },
            data: {
              runtimeSessionId: event.sessionId,
              runtimeSessionPath: event.sessionPath,
              inferenceProvider: enterprise ? null : event.inferenceProvider,
              inferenceModel: enterprise ? null : event.model,
            },
          });
          await tx.run.update({
            where: { id: runId },
            data: {
              inferenceProvider: enterprise ? null : event.inferenceProvider,
              inferenceModel: enterprise ? null : event.model,
            },
          });
          if (contextSession.scope === "home") {
            if (bot.runtimeSessionPath && bot.runtimeSessionPath !== event.sessionPath) {
              throw new Error("Runtime attempted to replace the bot's immutable home Pi session");
            }
            if (bot.runtimeSessionId && bot.runtimeSessionId !== event.sessionId) {
              throw new Error(
                "Runtime attempted to replace the bot's immutable home Pi session ID"
              );
            }
            await tx.bot.update({
              where: { id: botId },
              data: {
                runtimeEngine: event.runtimeEngine,
                ...(enterprise
                  ? {}
                  : {
                      inferenceProvider: event.inferenceProvider,
                      inferenceModel: event.model,
                    }),
                runtimeSessionId: event.sessionId,
                runtimeSessionPath: event.sessionPath,
              },
            });
          }
          await tx.conversation.update({
            where: { id: conversationId },
            data: { continuity: "attached" },
          });
          await this.event(
            tx,
            "bot.session.attached",
            botId,
            enterprise ? sanitizeEnterpriseSessionAttachedEvent(event) : event
          );
        });
        break;
      case "context.state":
        await transaction(async (tx) => {
          const contextSession = await tx.contextSession.findUniqueOrThrow({
            where: { id: event.contextSessionId },
          });
          if (contextSession.botId !== botId) {
            throw new Error("Runtime reported another bot's context state");
          }
          if (
            event.epoch !== event.archives.length ||
            event.archives.some((archive, index) => archive.sequence !== index + 1)
          ) {
            throw new Error("Runtime reported a non-contiguous compaction manifest");
          }
          for (const archive of event.archives) {
            const existing = await tx.contextCompaction.findUnique({
              where: { id: archive.id },
              select: { contextSessionId: true, sequence: true },
            });
            if (
              existing &&
              (existing.contextSessionId !== contextSession.id ||
                existing.sequence !== archive.sequence)
            ) {
              throw new Error("Runtime reused a compaction ID for another archive");
            }
            await tx.contextCompaction.upsert({
              where: { id: archive.id },
              create: {
                id: archive.id,
                contextSessionId: contextSession.id,
                sequence: archive.sequence,
                reason: archive.reason,
                prefixDigest: archive.prefixDigest,
                summaryDigest: archive.summaryDigest,
                tokensBefore: archive.tokensBefore,
                tokensAfter: archive.tokensAfter,
                imageCount: archive.imageCount,
                turnCount: archive.turnCount,
                startedAt: new Date(archive.startedAt),
                completedAt: new Date(archive.completedAt),
              },
              update: {
                status: "adopted",
                reason: archive.reason,
                prefixDigest: archive.prefixDigest,
                summaryDigest: archive.summaryDigest,
                tokensBefore: archive.tokensBefore,
                tokensAfter: archive.tokensAfter,
                imageCount: archive.imageCount,
                turnCount: archive.turnCount,
                completedAt: new Date(archive.completedAt),
              },
            });
          }
          await tx.contextCompaction.updateMany({
            where: {
              contextSessionId: contextSession.id,
              sequence: { gt: event.epoch },
            },
            data: { status: "stale" },
          });
          await tx.contextSession.update({
            where: { id: contextSession.id },
            data: {
              compactionEpoch: event.epoch,
              lastArchiveId: event.archives.at(-1)?.id ?? null,
            },
          });
          if (contextSession.scope === "home") {
            await tx.conversation.update({
              where: { id: contextSession.scopeId },
              data: { compactionEpoch: event.epoch },
            });
          }
        });
        break;
      case "turn.started":
        await transaction(async (tx) => {
          const started = await tx.run.updateMany({
            where: {
              id: runId,
              status: { in: ["queued", "running"] },
            },
            data: {
              runtimeTurnId: event.turnId,
              status: "running",
              startedAt: new Date(),
            },
          });
          if (started.count > 0) {
            await this.event(tx, "run.started", runId, {
              runId,
              turnId: event.turnId,
            });
          }
        });
        break;
      case "agent.delta":
        // item.started already created the RunItem. The delta itself remains one
        // atomic upsert inside the attempt gate, without re-upserting that item.
        await db.$executeRaw`
          INSERT INTO "outcomego_message" AS "message" (
            "id", "botId", "conversationId", "runId", "upstreamItemId",
            "role", "content", "status", "createdAt", "updatedAt"
          ) VALUES (
            ${crypto.randomUUID()}::uuid,
            ${botId}::uuid,
            ${conversationId}::uuid,
            ${runId}::uuid,
            ${event.itemId},
            'assistant'::"outcomego_message_role",
            ${event.delta},
            'streaming'::"outcomego_message_status",
            CURRENT_TIMESTAMP,
            CURRENT_TIMESTAMP
          )
          ON CONFLICT ("conversationId", "upstreamItemId") DO UPDATE SET
            "content" = "message"."content" || EXCLUDED."content",
            "status" = 'streaming'::"outcomego_message_status",
            "updatedAt" = CURRENT_TIMESTAMP
          WHERE "message"."status" <> 'completed'::"outcomego_message_status"
        `;
        // Product clients refresh on durable item/run boundaries. A global
        // Event row for every fragment would only create write amplification.
        break;
      case "item.started":
      case "item.completed": {
        const item = event.item as Record<string, unknown>;
        const upstreamItemId = String(item.id ?? crypto.randomUUID());
        const completed = event.type === "item.completed";
        await transaction(async (tx) => {
          await tx.runItem.upsert({
            where: { runId_upstreamItemId: { runId, upstreamItemId } },
            create: {
              runId,
              upstreamItemId,
              kind: itemType(item),
              status: itemStatus(item, completed),
              title:
                typeof item.command === "string"
                  ? item.command.slice(0, 160)
                  : typeof item.tool === "string"
                    ? item.tool
                    : String(item.type ?? "Activity"),
              content: json(item),
              startedAt: new Date(),
              completedAt: completed ? new Date() : null,
            },
            update: {
              kind: itemType(item),
              status: itemStatus(item, completed),
              content: json(item),
              completedAt: completed ? new Date() : undefined,
            },
          });
          if (item.type === "agentMessage" && typeof item.text === "string") {
            await tx.message.upsert({
              where: {
                conversationId_upstreamItemId: {
                  conversationId,
                  upstreamItemId,
                },
              },
              create: {
                botId,
                conversationId,
                runId,
                upstreamItemId,
                role: "assistant",
                content: item.text,
                status: completed ? "completed" : "streaming",
              },
              // Replayed starts must neither erase accumulated deltas nor reopen
              // a completed message. Only completion replaces its full text.
              update: completed ? { content: item.text, status: "completed" } : {},
            });
          }
          await this.event(tx, completed ? "run_item.completed" : "run_item.started", runId, {
            runId,
            upstreamItemId,
            item,
          });
        });
        if (completed && item.type === "commandExecution" && typeof item.command === "string") {
          await this.agentData?.appendAudit(botId, {
            eventId: upstreamItemId,
            turnId: event.turnId,
            type: "shell_command",
            command: item.command,
            shellKind: typeof item.shellKind === "string" ? item.shellKind : "unknown",
            target: "box",
          });
        }
        break;
      }
      case "compaction":
        await transaction(async (tx) => {
          const contextSession = await tx.contextSession.findUniqueOrThrow({
            where: { id: event.contextSessionId },
          });
          if (contextSession.botId !== botId) {
            throw new Error("Runtime reported another bot's compaction");
          }
          const existing = await tx.contextCompaction.findUnique({
            where: { id: event.compactionId },
          });
          if (
            existing &&
            (existing.contextSessionId !== contextSession.id || existing.sequence !== event.epoch)
          ) {
            throw new Error("Runtime reused a compaction ID for another archive");
          }
          await tx.contextCompaction.upsert({
            where: { id: event.compactionId },
            create: {
              id: event.compactionId,
              contextSessionId: contextSession.id,
              sequence: event.epoch,
              reason: event.reason,
              prefixDigest: event.prefixDigest,
              summaryDigest: event.summaryDigest,
              tokensBefore: event.tokensBefore,
              tokensAfter: event.tokensAfter,
              imageCount: event.imageCount,
              turnCount: event.turnCount,
              startedAt: new Date(event.startedAt),
              completedAt: new Date(event.completedAt),
            },
            update: { status: "adopted", completedAt: new Date(event.completedAt) },
          });
          if (contextSession.compactionEpoch < event.epoch) {
            await tx.contextSession.update({
              where: { id: contextSession.id },
              data: { compactionEpoch: event.epoch, lastArchiveId: event.compactionId },
            });
            if (contextSession.scope === "home") {
              await tx.conversation.update({
                where: { id: contextSession.scopeId },
                data: { compactionEpoch: event.epoch },
              });
            }
          }
          if (!existing) await this.event(tx, "conversation.compacted", conversationId, event);
        });
        break;
      case "runtime.error":
        await transaction(async (tx) => {
          await tx.runItem.create({
            data: {
              runId,
              kind: "error",
              status: event.retrying ? "running" : "failed",
              title: "Runtime error",
              content: json(event),
              completedAt: event.retrying ? null : new Date(),
            },
          });
          await this.event(tx, "runtime.error", runId, event);
        });
        break;
      case "usage.reported":
        await transaction(async (tx) => {
          await persistUsageReportedEvent(tx, { runId, botId, event });
        });
        break;
      case "side_effect.recorded":
        await transaction(async (tx) => {
          await tx.runSideEffectRecord.upsert({
            where: { actionId: event.actionId },
            create: {
              actionId: event.actionId,
              runId,
              botId,
              actionType: event.actionType,
              classification: event.classification,
              targetSummary: event.targetSummary ?? "",
              externalRef: event.externalRef ?? null,
              status: event.status,
              initiatedAt: Number.isNaN(Date.parse(event.initiatedAt))
                ? new Date()
                : new Date(event.initiatedAt),
              resolvedAt:
                event.resolvedAt && !Number.isNaN(Date.parse(event.resolvedAt))
                  ? new Date(event.resolvedAt)
                  : null,
            },
            update: {
              status: event.status,
              externalRef: event.externalRef ?? undefined,
              resolvedAt:
                event.resolvedAt && !Number.isNaN(Date.parse(event.resolvedAt))
                  ? new Date(event.resolvedAt)
                  : undefined,
            },
          });
          if (event.classification === "external_side_effect" && event.status === "pending") {
            await tx.run.update({
              where: { id: runId },
              data: { externalSideEffectState: "pending_verify" },
            });
          }
        });
        break;
      case "turn.completed": {
        const status =
          event.status === "completed"
            ? "completed"
            : event.status === "interrupted"
              ? "interrupted"
              : event.status === "cancelled"
                ? "cancelled"
              : event.status === "failed"
                ? "failed"
                : "interrupted";
        await transaction(async (tx) => {
          // A completion may have been buffered before deletion cancelled this turn. Serialize
          // the read and final write with cancellation so its stale snapshot cannot undo it.
          await tx.$executeRaw`SELECT id FROM "outcomego_run" WHERE id = ${runId}::uuid FOR NO KEY UPDATE`;
          const current = await tx.run.findUniqueOrThrow({
            where: { id: runId },
          });
          const finalStatus = current.status === "cancelled" ? "cancelled" : status;
          const finalItemStatus =
            finalStatus === "completed"
              ? "completed"
              : finalStatus === "cancelled"
                ? "cancelled"
                : "failed";
          const pauseReasonCode =
            event.pauseReason ??
            (event.needsVerification
              ? "paused_needs_verification"
              : event.budgetAction === "pause"
                ? "budget_exhausted"
                : undefined);
          await tx.run.update({
            where: { id: runId },
            data: {
              status: finalStatus,
              completedAt: new Date(),
              // Settlement of this turn's last message waits for the command results it still owes.
              backgroundWorkPending:
                (finalStatus === "completed" || finalStatus === "cancelled") &&
                event.backgroundWorkPending === true,
              error: current.status === "cancelled" ? undefined : event.error ? json(event.error) : undefined,
              ...(pauseReasonCode ? { pauseReasonCode } : {}),
              ...(event.needsVerification ? { externalSideEffectState: "pending_verify" } : {}),
              ...(pauseReasonCode || event.needsVerification || event.budgetAction === "pause"
                ? {
                    pauseSummary: json({
                      state: event.needsVerification ? "paused_needs_verification" : "paused_safe",
                      reasonCode: pauseReasonCode ?? "paused_safe",
                      needsVerification: event.needsVerification === true,
                      budgetAction: event.budgetAction ?? null,
                    }),
                  }
                : {}),
            },
          });
          await tx.runItem.updateMany({
            where: {
              runId,
              status: { in: ["pending", "running"] },
            },
            data: { status: finalItemStatus, completedAt: new Date() },
          });
          await tx.message.updateMany({
            where: { runId, status: "streaming" },
            data: {
              status: finalStatus === "completed" ? "completed" : "failed",
            },
          });
          if (current.origin === "routine" && finalStatus === "completed") {
            await saveSilentAutomationResult(tx, runId);
          }
          await this.event(tx, "run.completed", runId, {
            ...event,
            runId,
            status: finalStatus,
          });
          if (finalStatus === "completed") await this.markSettlement(tx, runId);
          const target = await this.notificationTarget(tx, runId);
          if (target) {
            const lastMessage = await tx.channelMessage.findFirst({
              where: {
                channelId: target.channel.id,
                sourceRunId: runId,
                sender: "agent",
                senderBotId: target.bot.id,
              },
              orderBy: { sequence: "desc" },
            });
            if (lastMessage) {
              await publishMessageNotification(tx, lastMessage);
            }
          }
        });
        break;
      }
    }
  }

  /**
   * A completed turn's last visible message in the Bot's own chat is its settlement, unless a worker
   * still owes the result. Narration is spoken aloud and never counts as the reply.
   */
  private async markSettlement(tx: Prisma.TransactionClient, runId: string) {
    // Filter in code: a JSON-path NOT drops rows that have no `type` at all.
    const recent = await tx.channelMessage.findMany({
      where: { sourceRunId: runId, sender: "agent", channel: { kind: "bot_dm" } },
      orderBy: { sequence: "desc" },
      take: 5,
      select: { id: true, metadata: true },
    });
    const last = recent.find(
      (message) => (message.metadata as { type?: unknown } | null)?.type !== "voice-narration"
    );
    if (!last || (await runHasOpenWork(tx, runId))) return;
    await markSettlementMessage(tx, last.id);
  }

  private async notificationTarget(tx: Prisma.TransactionClient, runId: string) {
    const run = await tx.run.findUnique({
      where: { id: runId },
      select: {
        bot: {
          select: {
            id: true,
            name: true,
            notificationsEnabled: true,
            hiddenFromSidebar: true,
          },
        },
      },
    });
    if (!run || !run.bot.notificationsEnabled || run.bot.hiddenFromSidebar) {
      return null;
    }
    const channel = await tx.channel.findFirst({
      where: {
        kind: "bot_dm",
        archivedAt: null,
        members: { some: { botId: run.bot.id } },
      },
      select: { id: true, kind: true, archivedAt: true },
    });
    return channel ? { bot: run.bot, channel } : null;
  }

  private event(tx: Prisma.TransactionClient, topic: string, entityId: string, payload: unknown) {
    return tx.event.create({
      data: { topic, entityId, payload: json(payload) },
    });
  }
}
