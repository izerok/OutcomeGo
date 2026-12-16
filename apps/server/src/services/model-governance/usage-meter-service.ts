import {
  classifyUsageTaskType,
  isUsageStatus,
  resolveBotAvatarMark,
  sanitizePersonalEnterpriseTokenUsageView,
  USAGE_TASK_TYPES,
  type ModelCapabilitySlot,
  type PersonalEnterpriseTokenUsageView,
  type PersonalTokenUsageDetailsView,
  type PersonalUsageBotItem,
  type PersonalUsageModelItem,
  type PersonalUsagePeriod,
  type PersonalUsagePeriodBucket,
  type PersonalUsageSummaryStatus,
  type PersonalUsageTaskTypeItem,
  type TokenUsageMetrics,
  type UsageMediaUnits,
  type UsageReportEvent,
  type UsageStatus,
  type UsageTaskType,
} from "@outcomego/contracts";
import { Prisma, type ModelUsageRecord, type PrismaClient } from "@outcomego/db";
import type { HubModelClient } from "./hub-model-client";

const nonNegativeIntOrNull = (value: unknown): number | null => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.trunc(value);
};

const normalizeTokenCounts = (
  usageStatus: UsageStatus,
  input: Pick<UsageReportEvent, "inputTokens" | "cachedInputTokens" | "outputTokens" | "reasoningTokens">
) => {
  // Never coerce unknown or not_applicable token metrics to 0.
  if (usageStatus !== "known") {
    return {
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
    };
  }
  return {
    inputTokens: nonNegativeIntOrNull(input.inputTokens),
    cachedInputTokens: nonNegativeIntOrNull(input.cachedInputTokens),
    outputTokens: nonNegativeIntOrNull(input.outputTokens),
    reasoningTokens: nonNegativeIntOrNull(input.reasoningTokens),
  };
};

export interface PersonalLocalTokenUsageView {
  spaceMode: "personal";
  spaceId: string;
  status: "ready" | "unknown" | "not_applicable";
  totalTokens: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  windowLabel: string;
  updatedAt: string | null;
}

export class UsageMeterService {
  constructor(
    private readonly prisma: Pick<PrismaClient, "modelUsageRecord">,
    private readonly getHubClient: () => HubModelClient | null = () => null
  ) {}

  /**
   * Idempotently persists a `ModelUsageRecord` keyed by `invocationId`.
   * - Duplicate `invocationId` replays never double-count.
   * - A delayed report may upgrade an `"unknown"` record to `"known"` and re-queue Hub sync.
   * - `"unknown"` and `"not_applicable"` token counts are always stored as `null`, never `0`.
   */
  async recordUsage(event: UsageReportEvent): Promise<{ record: ModelUsageRecord; created: boolean; upgraded: boolean }> {
    const usageStatus: UsageStatus = isUsageStatus(event.usageStatus) ? event.usageStatus : "unknown";
    const tokens = normalizeTokenCounts(usageStatus, event);
    const occurredAt = event.occurredAt ? new Date(event.occurredAt) : new Date();
    const validOccurredAt = Number.isNaN(occurredAt.getTime()) ? new Date() : occurredAt;

    const existing = await this.prisma.modelUsageRecord.findUnique({
      where: { invocationId: event.invocationId },
    });

    const isPersonal = event.spaceMode === "personal";
    const providerId =
      isPersonal && typeof event.providerId === "string" && event.providerId.trim()
        ? event.providerId.trim()
        : null;
    const modelId =
      isPersonal && typeof event.modelId === "string" && event.modelId.trim()
        ? event.modelId.trim()
        : null;
    const taskType = isPersonal
      ? classifyUsageTaskType({
          explicitTaskType: event.taskType ?? null,
          capability: event.capability,
        })
      : null;

    if (existing) {
      if (existing.usageStatus === "unknown" && usageStatus === "known") {
        const updated = await this.prisma.modelUsageRecord.update({
          where: { invocationId: event.invocationId },
          data: {
            usageStatus: "known",
            inputTokens: tokens.inputTokens,
            cachedInputTokens: tokens.cachedInputTokens,
            outputTokens: tokens.outputTokens,
            reasoningTokens: tokens.reasoningTokens,
            ...(isPersonal && !existing.providerId && providerId ? { providerId } : {}),
            ...(isPersonal && !existing.modelId && modelId ? { modelId } : {}),
            ...(isPersonal && !existing.taskType && taskType ? { taskType } : {}),
            ...(event.mediaUnits !== undefined
              ? { mediaUnits: event.mediaUnits === null ? Prisma.DbNull : (event.mediaUnits as Prisma.InputJsonValue) }
              : {}),
            sideEffectPending: event.sideEffectPending,
            reportedToHubAt: null,
          },
        });
        return { record: updated, created: false, upgraded: true };
      }
      return { record: existing, created: false, upgraded: false };
    }

    try {
      const created = await this.prisma.modelUsageRecord.create({
        data: {
          invocationId: event.invocationId,
          spaceMode: event.spaceMode,
          spaceId: event.spaceId,
          ownerUserId: event.ownerUserId,
          botId: event.botId ?? null,
          ownershipEpoch: event.botId ? event.ownershipEpoch : Math.max(0, event.ownershipEpoch ?? 0),
          runId: event.runId ?? null,
          capability: event.capability,
          runtimeEngine: event.runtimeEngine ?? "pi",
          adapterId: event.adapterId ?? null,
          providerId,
          modelId,
          taskType,
          usageStatus,
          inputTokens: tokens.inputTokens,
          cachedInputTokens: tokens.cachedInputTokens,
          outputTokens: tokens.outputTokens,
          reasoningTokens: tokens.reasoningTokens,
          mediaUnits:
            event.mediaUnits === undefined || event.mediaUnits === null
              ? Prisma.DbNull
              : (event.mediaUnits as Prisma.InputJsonValue),
          costBearer:
            event.costBearer === undefined || event.costBearer === null
              ? Prisma.DbNull
              : (event.costBearer as unknown as Prisma.InputJsonValue),
          sideEffectPending: event.sideEffectPending === true,
          occurredAt: validOccurredAt,
        },
      });
      return { record: created, created: true, upgraded: false };
    } catch (error) {
      if ((error as { code?: string }).code === "P2002") {
        const raced = await this.prisma.modelUsageRecord.findUniqueOrThrow({
          where: { invocationId: event.invocationId },
        });
        if (raced.usageStatus === "unknown" && usageStatus === "known") {
          const updated = await this.prisma.modelUsageRecord.update({
            where: { invocationId: event.invocationId },
            data: {
              usageStatus: "known",
              inputTokens: tokens.inputTokens,
              cachedInputTokens: tokens.cachedInputTokens,
              outputTokens: tokens.outputTokens,
              reasoningTokens: tokens.reasoningTokens,
              sideEffectPending: event.sideEffectPending,
              reportedToHubAt: null,
            },
          });
          return { record: updated, created: false, upgraded: true };
        }
        return { record: raced, created: false, upgraded: false };
      }
      throw error;
    }
  }

  /** Flushes pending enterprise `ModelUsageRecord` rows to Hub 003 idempotently by `invocationId`. */
  async flushPendingReportsToHub(limit = 100): Promise<{ attempted: number; reported: number }> {
    const hubClient = this.getHubClient();
    if (!hubClient) return { attempted: 0, reported: 0 };

    const pending = await this.prisma.modelUsageRecord.findMany({
      where: {
        spaceMode: "enterprise",
        reportedToHubAt: null,
      },
      orderBy: { occurredAt: "asc" },
      take: limit,
    });
    if (pending.length === 0) return { attempted: 0, reported: 0 };

    const events: UsageReportEvent[] = pending.map((row) => ({
      invocationId: row.invocationId,
      spaceMode: "enterprise",
      spaceId: row.spaceId,
      ownerUserId: row.ownerUserId,
      botId: row.botId,
      ownershipEpoch: row.ownershipEpoch,
      runId: row.runId,
      capability: row.capability as ModelCapabilitySlot,
      runtimeEngine: row.runtimeEngine === "acp" ? "acp" : "pi",
      adapterId: row.adapterId,
      usageStatus: isUsageStatus(row.usageStatus) ? row.usageStatus : "unknown",
      inputTokens: row.usageStatus === "known" ? row.inputTokens : null,
      cachedInputTokens: row.usageStatus === "known" ? row.cachedInputTokens : null,
      outputTokens: row.usageStatus === "known" ? row.outputTokens : null,
      reasoningTokens: row.usageStatus === "known" ? row.reasoningTokens : null,
      mediaUnits: (row.mediaUnits as UsageMediaUnits | null) ?? null,
      costBearer: (row.costBearer as UsageReportEvent["costBearer"]) ?? null,
      sideEffectPending: row.sideEffectPending,
      occurredAt: row.occurredAt.toISOString(),
    }));

    await hubClient.reportUsageBatch(events);
    const reportedAt = new Date();
    const ids = pending.map((row) => row.invocationId);
    const result = await this.prisma.modelUsageRecord.updateMany({
      where: { invocationId: { in: ids } },
      data: { reportedToHubAt: reportedAt },
    });
    return { attempted: pending.length, reported: result.count };
  }

  /**
   * Returns the current employee's strictly allow-listed read-only enterprise Token usage.
   * - Queries Hub 003 when configured; returns `status: "unknown", totalTokens: null` when Hub is unreachable.
   * - Falls back to strictly owner-filtered local aggregation only when Hub URL is unconfigured (e.g. local DB tests).
   * - Never coerces missing/unknown statistics to `0` and never exposes provider/model/account/cost/budget/other-user data.
   */
  async getEnterpriseTokenUsage(input: {
    spaceId: string;
    ownerUserId: string;
    windowLabel?: string;
    bearerToken?: string | null;
    useHub?: boolean;
  }): Promise<PersonalEnterpriseTokenUsageView> {
    const windowLabel = input.windowLabel?.trim() || "current_period";
    const hubClient = input.useHub === false ? null : this.getHubClient();

    if (hubClient) {
      try {
        const view = await hubClient.getPersonalTokenUsage({
          ownerUserId: input.ownerUserId,
          windowLabel,
          bearerToken: input.bearerToken,
        });
        return sanitizePersonalEnterpriseTokenUsageView(view as unknown as Record<string, unknown>);
      } catch {
        return sanitizePersonalEnterpriseTokenUsageView({
          spaceId: input.spaceId,
          status: "unknown",
          totalTokens: null,
          inputTokens: null,
          outputTokens: null,
          windowLabel,
          updatedAt: null,
        });
      }
    }

    const aggregated = await this.aggregateLocalRecords({
      spaceMode: "enterprise",
      spaceId: input.spaceId,
      ownerUserId: input.ownerUserId,
      windowLabel,
    });

    return sanitizePersonalEnterpriseTokenUsageView({
      spaceId: input.spaceId,
      status: aggregated.status,
      totalTokens: aggregated.totalTokens,
      inputTokens: aggregated.inputTokens,
      outputTokens: aggregated.outputTokens,
      windowLabel,
      updatedAt: aggregated.updatedAt,
    });
  }

  /** Returns local token usage summary for personal workspaces. */
  async getPersonalTokenUsage(input: {
    spaceId?: string;
    ownerUserId?: string;
    windowLabel?: string;
  } = {}): Promise<PersonalLocalTokenUsageView> {
    const spaceId = input.spaceId?.trim() || "personal";
    const windowLabel = input.windowLabel?.trim() || "current_period";
    const aggregated = await this.aggregateLocalRecords({
      spaceMode: "personal",
      spaceId,
      ownerUserId: input.ownerUserId,
      windowLabel,
    });
    return {
      spaceMode: "personal",
      spaceId,
      ...aggregated,
      windowLabel,
    };
  }

  /**
   * Returns personal workspace detailed token usage grouped by period, model, bot, and task type.
   * Never used in enterprise workspaces.
   */
  async getPersonalTokenUsageDetails(input: {
    spaceId?: string;
    period?: PersonalUsagePeriod;
    tzOffsetMinutes?: number;
    now?: Date;
  } = {}): Promise<PersonalTokenUsageDetailsView> {
    const spaceId = input.spaceId?.trim() || "personal";
    const period: PersonalUsagePeriod = input.period ?? "30d";
    const tzOffsetMinutes =
      typeof input.tzOffsetMinutes === "number" &&
      Number.isFinite(input.tzOffsetMinutes) &&
      input.tzOffsetMinutes >= -840 &&
      input.tzOffsetMinutes <= 840
        ? Math.trunc(input.tzOffsetMinutes)
        : 0;
    const now = input.now ?? new Date();
    const { rangeStart, rangeEnd, granularity, seedBuckets } = buildPeriodRangeAndBuckets(
      period,
      tzOffsetMinutes,
      now
    );

    type BotSummaryRow = {
      id: string;
      name: string;
      icon: string | null;
      color: string | null;
      avatarPath: string | null;
      updatedAt: Date;
    };

    type UsageRowWithRelations = ModelUsageRecord & {
      bot?: (BotSummaryRow & {
        subagentIdentity?: {
          subagentType: string;
          parentBot: BotSummaryRow | null;
        } | null;
      }) | null;
      run?: {
        id: string;
        origin: string;
        inferenceProvider: string | null;
        inferenceModel: string | null;
        desktopRequired: boolean;
        targetComputerId: string | null;
      } | null;
    };

    const rows = (await this.prisma.modelUsageRecord.findMany({
      where: {
        spaceMode: "personal",
        spaceId,
        ...(rangeStart ? { occurredAt: { gte: rangeStart, lte: rangeEnd } } : { occurredAt: { lte: rangeEnd } }),
      },
      include: {
        bot: {
          select: {
            id: true,
            name: true,
            icon: true,
            color: true,
            avatarPath: true,
            updatedAt: true,
            subagentIdentity: {
              select: {
                subagentType: true,
                parentBot: {
                  select: {
                    id: true,
                    name: true,
                    icon: true,
                    color: true,
                    avatarPath: true,
                    updatedAt: true,
                  },
                },
              },
            },
          },
        },
        run: {
          select: {
            id: true,
            origin: true,
            inferenceProvider: true,
            inferenceModel: true,
            desktopRequired: true,
            targetComputerId: true,
          },
        },
      },
      orderBy: { occurredAt: "asc" },
    })) as UsageRowWithRelations[];

    const summaryAcc = createMetricsAccumulator();
    const periodBuckets = new Map<string, { bucket: PersonalUsagePeriodBucket; acc: MetricsAccumulator }>();
    for (const seed of seedBuckets) {
      periodBuckets.set(seed.bucketKey, { bucket: seed, acc: createMetricsAccumulator() });
    }

    if (period === "all" && rows.length > 0) {
      const firstDate = rows[0]!.occurredAt;
      for (const seed of buildMonthBucketsBetween(firstDate, rangeEnd, tzOffsetMinutes)) {
        if (!periodBuckets.has(seed.bucketKey)) {
          periodBuckets.set(seed.bucketKey, { bucket: seed, acc: createMetricsAccumulator() });
        }
      }
    }

    const modelMap = new Map<
      string,
      {
        key: string;
        providerId: string | null;
        providerName: string | null;
        modelId: string | null;
        modelName: string | null;
        acc: MetricsAccumulator;
      }
    >();
    const botMap = new Map<
      string,
      {
        key: string;
        botId: string | null;
        botName: string | null;
        botIcon: string | null;
        botColor: string | null;
        hasAvatar: boolean;
        botUpdatedAt: string | null;
        deleted: boolean;
        system: boolean;
        acc: MetricsAccumulator;
      }
    >();
    const taskMap = new Map<UsageTaskType, MetricsAccumulator>();
    for (const taskType of USAGE_TASK_TYPES) {
      taskMap.set(taskType, createMetricsAccumulator());
    }

    let latestUpdatedAtMs = 0;

    for (const row of rows) {
      const updatedMs = row.updatedAt instanceof Date ? row.updatedAt.getTime() : 0;
      if (updatedMs > latestUpdatedAtMs) latestUpdatedAtMs = updatedMs;

      const contribution = extractRowTokenContribution(row);
      addContribution(summaryAcc, contribution);

      const bucketSpec = makeBucketForDate(row.occurredAt, granularity, tzOffsetMinutes);
      let periodEntry = periodBuckets.get(bucketSpec.bucketKey);
      if (!periodEntry) {
        periodEntry = { bucket: bucketSpec, acc: createMetricsAccumulator() };
        periodBuckets.set(bucketSpec.bucketKey, periodEntry);
      }
      addContribution(periodEntry.acc, contribution);

      const providerId = row.providerId?.trim() || row.run?.inferenceProvider?.trim() || null;
      const modelId = row.modelId?.trim() || row.run?.inferenceModel?.trim() || null;
      const modelKey = `${providerId ?? "unknown"}::${modelId ?? "unknown"}`;
      let modelEntry = modelMap.get(modelKey);
      if (!modelEntry) {
        modelEntry = {
          key: modelKey,
          providerId,
          providerName: providerId,
          modelId,
          modelName: modelId,
          acc: createMetricsAccumulator(),
        };
        modelMap.set(modelKey, modelEntry);
      }
      addContribution(modelEntry.acc, contribution);

      const subagentIdentity = row.bot?.subagentIdentity ?? null;
      const resolvedBot = subagentIdentity?.parentBot ?? row.bot ?? null;
      let botKey: string;
      let botId: string | null;
      let botName: string | null;
      let botIcon: string | null = null;
      let botColor: string | null = null;
      let hasAvatar = false;
      let botUpdatedAt: string | null = null;
      let deleted = false;
      let system = false;
      if (resolvedBot) {
        botKey = resolvedBot.id;
        botId = resolvedBot.id;
        botName = resolvedBot.name;
        const avatar = resolveBotAvatarMark({
          agentId: resolvedBot.id,
          avatarShape: resolvedBot.icon,
          avatarColor: resolvedBot.color,
        });
        botIcon = avatar.shape;
        botColor = avatar.color;
        hasAvatar = Boolean(resolvedBot.avatarPath);
        botUpdatedAt = resolvedBot.updatedAt instanceof Date ? resolvedBot.updatedAt.toISOString() : null;
      } else if (row.botId) {
        botKey = row.botId;
        botId = row.botId;
        botName = null;
        deleted = true;
      } else if (row.runId) {
        botKey = "__deleted_bot__";
        botId = null;
        botName = null;
        deleted = true;
      } else {
        botKey = "__system__";
        botId = null;
        botName = null;
        system = true;
      }
      let botEntry = botMap.get(botKey);
      if (!botEntry) {
        botEntry = {
          key: botKey,
          botId,
          botName,
          botIcon,
          botColor,
          hasAvatar,
          botUpdatedAt,
          deleted,
          system,
          acc: createMetricsAccumulator(),
        };
        botMap.set(botKey, botEntry);
      }
      addContribution(botEntry.acc, contribution);

      const isComputerUseSubagent = subagentIdentity?.subagentType === "computerUse";
      const taskType = classifyUsageTaskType({
        explicitTaskType:
          isComputerUseSubagent && row.taskType === "chat"
            ? "cloud_computer"
            : (row.taskType ?? null),
        runOrigin: row.run?.origin ?? null,
        capability: isComputerUseSubagent ? "computer_use" : row.capability,
        desktopRequired: row.run?.desktopRequired === true,
        hasDedicatedComputerTarget: Boolean(row.run?.targetComputerId),
      });
      addContribution(taskMap.get(taskType)!, contribution);
    }

    const summary = finalizeMetrics(summaryAcc);
    const status: PersonalUsageSummaryStatus =
      summary.invocationCount === 0
        ? "empty"
        : summary.knownInvocationCount === 0
          ? "unknown"
          : summary.unknownInvocationCount > 0
            ? "partial"
            : "ready";

    const denom = summary.totalTokens && summary.totalTokens > 0 ? summary.totalTokens : 0;
    const share = (tokens: number | null): number =>
      denom > 0 && tokens !== null && tokens > 0
        ? Math.round((tokens / denom) * 1000) / 10
        : 0;

    const byPeriod: PersonalUsagePeriodBucket[] = [...periodBuckets.values()]
      .sort((a, b) => a.bucket.startAt.localeCompare(b.bucket.startAt))
      .map(({ bucket, acc }) => {
        const metrics = finalizeMetrics(acc, { zeroWhenEmpty: true });
        return {
          ...bucket,
          ...metrics,
        };
      });

    const byModel: PersonalUsageModelItem[] = [...modelMap.values()]
      .map((entry) => {
        const metrics = finalizeMetrics(entry.acc);
        return {
          key: entry.key,
          providerId: entry.providerId,
          providerName: entry.providerName,
          modelId: entry.modelId,
          modelName: entry.modelName,
          ...metrics,
          sharePercent: share(metrics.totalTokens),
        };
      })
      .sort(
        (a, b) =>
          (b.totalTokens ?? -1) - (a.totalTokens ?? -1) ||
          b.invocationCount - a.invocationCount ||
          a.key.localeCompare(b.key)
      );

    const byBot: PersonalUsageBotItem[] = [...botMap.values()]
      .map((entry) => {
        const metrics = finalizeMetrics(entry.acc);
        return {
          key: entry.key,
          botId: entry.botId,
          botName: entry.botName,
          botIcon: entry.botIcon,
          botColor: entry.botColor,
          hasAvatar: entry.hasAvatar,
          botUpdatedAt: entry.botUpdatedAt,
          deleted: entry.deleted,
          system: entry.system,
          ...metrics,
          sharePercent: share(metrics.totalTokens),
        };
      })
      .sort(
        (a, b) =>
          (b.totalTokens ?? -1) - (a.totalTokens ?? -1) ||
          b.invocationCount - a.invocationCount ||
          a.key.localeCompare(b.key)
      );

    const byTaskType: PersonalUsageTaskTypeItem[] = USAGE_TASK_TYPES.map((taskType) => {
      const metrics = finalizeMetrics(taskMap.get(taskType)!, {
        zeroWhenEmpty: status !== "unknown",
      });
      return {
        taskType,
        ...metrics,
        sharePercent: share(metrics.totalTokens),
      };
    });

    return {
      spaceMode: "personal",
      period,
      bucketGranularity: granularity,
      rangeStartAt: rangeStart ? rangeStart.toISOString() : null,
      rangeEndAt: rangeEnd.toISOString(),
      status,
      summary,
      byPeriod,
      byModel,
      byBot,
      byTaskType,
      updatedAt: latestUpdatedAtMs > 0 ? new Date(latestUpdatedAtMs).toISOString() : null,
    };
  }

  private async aggregateLocalRecords(input: {
    spaceMode: "personal" | "enterprise";
    spaceId: string;
    ownerUserId?: string;
    windowLabel: string;
  }): Promise<{
    status: "ready" | "unknown" | "not_applicable";
    totalTokens: number | null;
    inputTokens: number | null;
    outputTokens: number | null;
    updatedAt: string | null;
  }> {
    const rows = await this.prisma.modelUsageRecord.findMany({
      where: {
        spaceMode: input.spaceMode,
        spaceId: input.spaceId,
        ...(input.ownerUserId ? { ownerUserId: input.ownerUserId } : {}),
      },
      orderBy: { occurredAt: "desc" },
    });

    const updatedAt = rows[0]?.updatedAt.toISOString() ?? null;
    if (rows.length === 0) {
      return {
        status: "unknown",
        totalTokens: null,
        inputTokens: null,
        outputTokens: null,
        updatedAt: null,
      };
    }

    // Any unresolved unknown accounting prevents fabricating a misleading total or 0.
    if (rows.some((row) => row.usageStatus === "unknown")) {
      return {
        status: "unknown",
        totalTokens: null,
        inputTokens: null,
        outputTokens: null,
        updatedAt,
      };
    }

    const knownRows = rows.filter((row) => row.usageStatus === "known");
    if (knownRows.length === 0) {
      return {
        status: "not_applicable",
        totalTokens: null,
        inputTokens: null,
        outputTokens: null,
        updatedAt,
      };
    }

    let inputTokens = 0;
    let outputTokens = 0;
    let hasMissingTokenField = false;

    for (const row of knownRows) {
      if (row.inputTokens === null && row.outputTokens === null && row.cachedInputTokens === null && row.reasoningTokens === null) {
        hasMissingTokenField = true;
        break;
      }
      inputTokens += (row.inputTokens ?? 0) + (row.cachedInputTokens ?? 0);
      outputTokens += (row.outputTokens ?? 0) + (row.reasoningTokens ?? 0);
    }

    if (hasMissingTokenField) {
      return {
        status: "unknown",
        totalTokens: null,
        inputTokens: null,
        outputTokens: null,
        updatedAt,
      };
    }

    return {
      status: "ready",
      totalTokens: inputTokens + outputTokens,
      inputTokens,
      outputTokens,
      updatedAt,
    };
  }
}

interface MetricsAccumulator {
  invocationCount: number;
  knownInvocationCount: number;
  unknownInvocationCount: number;
  notApplicableInvocationCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
}

const createMetricsAccumulator = (): MetricsAccumulator => ({
  invocationCount: 0,
  knownInvocationCount: 0,
  unknownInvocationCount: 0,
  notApplicableInvocationCount: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
});

interface RowTokenContribution {
  status: "known" | "unknown" | "not_applicable";
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
}

const extractRowTokenContribution = (
  row: Pick<
    ModelUsageRecord,
    "usageStatus" | "inputTokens" | "cachedInputTokens" | "outputTokens" | "reasoningTokens"
  >
): RowTokenContribution => {
  if (row.usageStatus === "not_applicable") {
    return {
      status: "not_applicable",
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    };
  }
  const hasAny =
    row.inputTokens !== null ||
    row.cachedInputTokens !== null ||
    row.outputTokens !== null ||
    row.reasoningTokens !== null;
  if (row.usageStatus !== "known" || !hasAny) {
    return {
      status: "unknown",
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    };
  }
  const cached = row.cachedInputTokens ?? 0;
  const reasoning = row.reasoningTokens ?? 0;
  return {
    status: "known",
    inputTokens: (row.inputTokens ?? 0) + cached,
    cachedInputTokens: cached,
    outputTokens: (row.outputTokens ?? 0) + reasoning,
    reasoningTokens: reasoning,
  };
};

const addContribution = (acc: MetricsAccumulator, item: RowTokenContribution): void => {
  acc.invocationCount += 1;
  if (item.status === "known") {
    acc.knownInvocationCount += 1;
    acc.inputTokens += item.inputTokens;
    acc.cachedInputTokens += item.cachedInputTokens;
    acc.outputTokens += item.outputTokens;
    acc.reasoningTokens += item.reasoningTokens;
  } else if (item.status === "not_applicable") {
    acc.notApplicableInvocationCount += 1;
  } else {
    acc.unknownInvocationCount += 1;
  }
};

const finalizeMetrics = (
  acc: MetricsAccumulator,
  options: { zeroWhenEmpty?: boolean } = {}
): TokenUsageMetrics => {
  if (acc.invocationCount === 0) {
    const emptyVal = options.zeroWhenEmpty ? 0 : null;
    return {
      totalTokens: emptyVal,
      inputTokens: emptyVal,
      cachedInputTokens: emptyVal,
      outputTokens: emptyVal,
      reasoningTokens: emptyVal,
      invocationCount: 0,
      knownInvocationCount: 0,
      unknownInvocationCount: 0,
      notApplicableInvocationCount: 0,
    };
  }
  if (acc.knownInvocationCount === 0) {
    return {
      totalTokens: null,
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      invocationCount: acc.invocationCount,
      knownInvocationCount: 0,
      unknownInvocationCount: acc.unknownInvocationCount,
      notApplicableInvocationCount: acc.notApplicableInvocationCount,
    };
  }
  return {
    totalTokens: acc.inputTokens + acc.outputTokens,
    inputTokens: acc.inputTokens,
    cachedInputTokens: acc.cachedInputTokens,
    outputTokens: acc.outputTokens,
    reasoningTokens: acc.reasoningTokens,
    invocationCount: acc.invocationCount,
    knownInvocationCount: acc.knownInvocationCount,
    unknownInvocationCount: acc.unknownInvocationCount,
    notApplicableInvocationCount: acc.notApplicableInvocationCount,
  };
};

const pad2 = (n: number): string => String(n).padStart(2, "0");

// Shift UTC timestamp into client-local wall clock represented in UTC fields.
// Matches JS Date.prototype.getTimezoneOffset() (e.g., UTC+8 => -480 => shift +480 min).
const toShiftedDate = (date: Date, tzOffsetMinutes: number): Date =>
  new Date(date.getTime() - tzOffsetMinutes * 60_000);

const fromShiftedUtcMs = (shiftedMs: number, tzOffsetMinutes: number): Date =>
  new Date(shiftedMs + tzOffsetMinutes * 60_000);

const emptyBucketMetrics = (): TokenUsageMetrics => ({
  totalTokens: 0,
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  invocationCount: 0,
  knownInvocationCount: 0,
  unknownInvocationCount: 0,
  notApplicableInvocationCount: 0,
});

const makeBucketForDate = (
  date: Date,
  granularity: "hour" | "day" | "month",
  tzOffsetMinutes: number
): PersonalUsagePeriodBucket => {
  const shifted = toShiftedDate(date, tzOffsetMinutes);
  const y = shifted.getUTCFullYear();
  const m = shifted.getUTCMonth();
  const d = shifted.getUTCDate();
  const h = shifted.getUTCHours();

  if (granularity === "hour") {
    const startShifted = Date.UTC(y, m, d, h, 0, 0, 0);
    const endShifted = Date.UTC(y, m, d, h, 59, 59, 999);
    return {
      bucketKey: `${y}-${pad2(m + 1)}-${pad2(d)} ${pad2(h)}:00`,
      label: `${pad2(h)}:00`,
      startAt: fromShiftedUtcMs(startShifted, tzOffsetMinutes).toISOString(),
      endAt: fromShiftedUtcMs(endShifted, tzOffsetMinutes).toISOString(),
      ...emptyBucketMetrics(),
    };
  }
  if (granularity === "day") {
    const startShifted = Date.UTC(y, m, d, 0, 0, 0, 0);
    const endShifted = Date.UTC(y, m, d, 23, 59, 59, 999);
    return {
      bucketKey: `${y}-${pad2(m + 1)}-${pad2(d)}`,
      label: `${pad2(m + 1)}-${pad2(d)}`,
      startAt: fromShiftedUtcMs(startShifted, tzOffsetMinutes).toISOString(),
      endAt: fromShiftedUtcMs(endShifted, tzOffsetMinutes).toISOString(),
      ...emptyBucketMetrics(),
    };
  }
  const startShifted = Date.UTC(y, m, 1, 0, 0, 0, 0);
  const endShifted = Date.UTC(y, m + 1, 0, 23, 59, 59, 999);
  return {
    bucketKey: `${y}-${pad2(m + 1)}`,
    label: `${y}-${pad2(m + 1)}`,
    startAt: fromShiftedUtcMs(startShifted, tzOffsetMinutes).toISOString(),
    endAt: fromShiftedUtcMs(endShifted, tzOffsetMinutes).toISOString(),
    ...emptyBucketMetrics(),
  };
};

const buildMonthBucketsBetween = (
  first: Date,
  last: Date,
  tzOffsetMinutes: number
): PersonalUsagePeriodBucket[] => {
  const sFirst = toShiftedDate(first, tzOffsetMinutes);
  const sLast = toShiftedDate(last, tzOffsetMinutes);
  let y = sFirst.getUTCFullYear();
  let m = sFirst.getUTCMonth();
  const endY = sLast.getUTCFullYear();
  const endM = sLast.getUTCMonth();
  const buckets: PersonalUsagePeriodBucket[] = [];
  let guard = 0;
  while ((y < endY || (y === endY && m <= endM)) && guard < 120) {
    guard += 1;
    const anchor = fromShiftedUtcMs(Date.UTC(y, m, 1, 12, 0, 0, 0), tzOffsetMinutes);
    buckets.push(makeBucketForDate(anchor, "month", tzOffsetMinutes));
    m += 1;
    if (m >= 12) {
      m = 0;
      y += 1;
    }
  }
  return buckets;
};

const buildPeriodRangeAndBuckets = (
  period: PersonalUsagePeriod,
  tzOffsetMinutes: number,
  now: Date
): {
  rangeStart: Date | null;
  rangeEnd: Date;
  granularity: "hour" | "day" | "month";
  seedBuckets: PersonalUsagePeriodBucket[];
} => {
  const shiftedNow = toShiftedDate(now, tzOffsetMinutes);
  const y = shiftedNow.getUTCFullYear();
  const m = shiftedNow.getUTCMonth();
  const d = shiftedNow.getUTCDate();
  const rangeEnd = now;

  if (period === "today") {
    const startShifted = Date.UTC(y, m, d, 0, 0, 0, 0);
    const rangeStart = fromShiftedUtcMs(startShifted, tzOffsetMinutes);
    const seedBuckets: PersonalUsagePeriodBucket[] = [];
    for (let h = 0; h < 24; h += 1) {
      const anchor = fromShiftedUtcMs(Date.UTC(y, m, d, h, 30, 0, 0), tzOffsetMinutes);
      seedBuckets.push(makeBucketForDate(anchor, "hour", tzOffsetMinutes));
    }
    return { rangeStart, rangeEnd, granularity: "hour", seedBuckets };
  }

  if (period === "7d" || period === "30d") {
    const days = period === "7d" ? 7 : 30;
    const startShifted = Date.UTC(y, m, d - (days - 1), 0, 0, 0, 0);
    const rangeStart = fromShiftedUtcMs(startShifted, tzOffsetMinutes);
    const seedBuckets: PersonalUsagePeriodBucket[] = [];
    for (let i = 0; i < days; i += 1) {
      const anchor = fromShiftedUtcMs(
        Date.UTC(y, m, d - (days - 1) + i, 12, 0, 0, 0),
        tzOffsetMinutes
      );
      seedBuckets.push(makeBucketForDate(anchor, "day", tzOffsetMinutes));
    }
    return { rangeStart, rangeEnd, granularity: "day", seedBuckets };
  }

  if (period === "current_month") {
    const startShifted = Date.UTC(y, m, 1, 0, 0, 0, 0);
    const rangeStart = fromShiftedUtcMs(startShifted, tzOffsetMinutes);
    const seedBuckets: PersonalUsagePeriodBucket[] = [];
    for (let day = 1; day <= d; day += 1) {
      const anchor = fromShiftedUtcMs(Date.UTC(y, m, day, 12, 0, 0, 0), tzOffsetMinutes);
      seedBuckets.push(makeBucketForDate(anchor, "day", tzOffsetMinutes));
    }
    return { rangeStart, rangeEnd, granularity: "day", seedBuckets };
  }

  return { rangeStart: null, rangeEnd, granularity: "month", seedBuckets: [] };
};
