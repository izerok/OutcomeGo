import {
  isUsageStatus,
  sanitizePersonalEnterpriseTokenUsageView,
  type ModelCapabilitySlot,
  type PersonalEnterpriseTokenUsageView,
  type UsageMediaUnits,
  type UsageReportEvent,
  type UsageStatus,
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
