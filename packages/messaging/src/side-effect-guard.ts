import type { Prisma } from "@outcomego/db";
import type {
  ModelRunState,
  RunSideEffectSummary,
  SideEffectClassification,
} from "@outcomego/contracts/model-governance";

export interface SideEffectRecordEvidence {
  actionId: string;
  actionType: string;
  classification: SideEffectClassification | string;
  targetSummary?: string | null;
  status: "pending" | "confirmed" | "failed_no_effect" | string;
  initiatedAt?: Date | string | null;
  resolvedAt?: Date | string | null;
}

export interface ExternalOutboundDeliveryEvidence {
  id: string;
  callId?: string | null;
  status: "pending" | "sending" | "sent" | "failed" | "uncertain" | string;
  errorCode?: string | null;
  startedAt?: Date | string | null;
  completedAt?: Date | string | null;
  createdAt?: Date | string | null;
}

export interface PluginInvocationEvidence {
  id: string;
  toolName: string;
  status: "running" | "completed" | "failed" | string;
  startedAt?: Date | string | null;
  completedAt?: Date | string | null;
}

export interface SideEffectEvidence {
  runId: string;
  runExternalSideEffectState?: "none" | "pending_verify" | "confirmed" | string | null;
  sideEffectRecords?: readonly SideEffectRecordEvidence[];
  outboundDeliveries?: readonly ExternalOutboundDeliveryEvidence[];
  pluginInvocations?: readonly PluginInvocationEvidence[];
  actedRunItemCount?: number;
  agentMessageCount?: number;
}

export type SideEffectGuardBlockReason =
  | "pending_side_effect_record"
  | "confirmed_external_side_effect"
  | "uncertain_outbound_delivery"
  | "effective_outbound_delivery"
  | "plugin_invocation_present"
  | "run_external_side_effect_flagged"
  | "observable_run_action";

export interface SideEffectGuardCounts {
  pendingSideEffectRecords: number;
  confirmedExternalSideEffectRecords: number;
  uncertainOutboundDeliveries: number;
  effectiveOutboundDeliveries: number;
  failedOutboundDeliveries: number;
  pluginInvocations: number;
  actedRunItems: number;
  agentMessages: number;
}

export interface SideEffectGuardDecision {
  runId: string;
  /** True only when no blocking side effects or observable actions were detected. */
  allowAutoReplay: boolean;
  /** True when external side effects are pending, uncertain, or already effective and require owner verification. */
  requiresVerification: boolean;
  /** Recommended run state when verification is required before any continuation. */
  recommendedRunState: Extract<ModelRunState, "paused_needs_verification"> | null;
  /** Structured reasons blocking automatic replay or relay. */
  reasons: SideEffectGuardBlockReason[];
  /** Action summaries surfaced to the owner verification flow. */
  sideEffects: RunSideEffectSummary[];
  counts: SideEffectGuardCounts;
}

/** Minimal DB surface compatible with `Prisma.TransactionClient` and lightweight unit-test doubles. */
export interface SideEffectGuardDbClient {
  run: Pick<Prisma.TransactionClient["run"], "findUnique"> &
    Partial<Pick<Prisma.TransactionClient["run"], "update">>;
  runItem: Pick<Prisma.TransactionClient["runItem"], "count">;
  channelMessage: Pick<Prisma.TransactionClient["channelMessage"], "count">;
  pluginInvocation: Pick<Prisma.TransactionClient["pluginInvocation"], "findMany">;
  externalOutboundDelivery: Pick<Prisma.TransactionClient["externalOutboundDelivery"], "findMany">;
  runSideEffectRecord?: Pick<Prisma.TransactionClient["runSideEffectRecord"], "findMany">;
}

const toIsoString = (value: Date | string | null | undefined): string => {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value.trim()) return value.trim();
  return new Date(0).toISOString();
};

const toNullableIsoString = (value: Date | string | null | undefined): string | null => {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value.trim()) return value.trim();
  return null;
};

const normalizeClassification = (value: string): SideEffectClassification => {
  if (value === "read_only" || value === "local_write" || value === "external_side_effect") {
    return value;
  }
  // Fail-closed: unrecognized classifications are treated as external side effects.
  return "external_side_effect";
};

const UNCERTAIN_DELIVERY_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "sending",
  "uncertain",
]);

/**
 * Pure deterministic evaluator for `SideEffectGuard`.
 * Any pending/confirmed external side effect, uncertain/effective outbound delivery,
 * or plugin invocation forbids automatic replay/relay and requires `paused_needs_verification`.
 */
export const evaluateSideEffectGuard = (evidence: SideEffectEvidence): SideEffectGuardDecision => {
  const reasons = new Set<SideEffectGuardBlockReason>();
  const sideEffects: RunSideEffectSummary[] = [];

  let pendingSideEffectRecords = 0;
  let confirmedExternalSideEffectRecords = 0;
  let uncertainOutboundDeliveries = 0;
  let effectiveOutboundDeliveries = 0;
  let failedOutboundDeliveries = 0;
  let requiresVerification = false;
  let hasBlockingAction = false;

  for (const record of evidence.sideEffectRecords ?? []) {
    const classification = normalizeClassification(record.classification);
    if (classification === "read_only" || record.status === "failed_no_effect") {
      continue;
    }
    if (record.status === "pending") {
      pendingSideEffectRecords += 1;
      hasBlockingAction = true;
      requiresVerification = true;
      reasons.add("pending_side_effect_record");
      sideEffects.push({
        actionId: record.actionId,
        actionType: record.actionType,
        classification,
        targetSummary: record.targetSummary?.trim() || record.actionType,
        status: "pending",
        initiatedAt: toIsoString(record.initiatedAt),
        resolvedAt: toNullableIsoString(record.resolvedAt),
      });
      continue;
    }
    if (record.status === "confirmed") {
      hasBlockingAction = true;
      if (classification === "external_side_effect") {
        confirmedExternalSideEffectRecords += 1;
        requiresVerification = true;
        reasons.add("confirmed_external_side_effect");
        sideEffects.push({
          actionId: record.actionId,
          actionType: record.actionType,
          classification,
          targetSummary: record.targetSummary?.trim() || record.actionType,
          status: "confirmed",
          initiatedAt: toIsoString(record.initiatedAt),
          resolvedAt: toNullableIsoString(record.resolvedAt),
        });
      } else {
        reasons.add("observable_run_action");
      }
      continue;
    }
    // Fail-closed: unknown record status cannot be assumed to have no effect.
    pendingSideEffectRecords += 1;
    hasBlockingAction = true;
    requiresVerification = true;
    reasons.add("pending_side_effect_record");
    sideEffects.push({
      actionId: record.actionId,
      actionType: record.actionType,
      classification,
      targetSummary: record.targetSummary?.trim() || record.actionType,
      status: "pending",
      initiatedAt: toIsoString(record.initiatedAt),
      resolvedAt: toNullableIsoString(record.resolvedAt),
    });
  }

  for (const delivery of evidence.outboundDeliveries ?? []) {
    hasBlockingAction = true;
    if (UNCERTAIN_DELIVERY_STATUSES.has(delivery.status)) {
      uncertainOutboundDeliveries += 1;
      requiresVerification = true;
      reasons.add("uncertain_outbound_delivery");
      sideEffects.push({
        actionId: delivery.callId?.trim() || `external-delivery:${delivery.id}`,
        actionType: "external_outbound_delivery",
        classification: "external_side_effect",
        targetSummary: `External outbound delivery (${delivery.status})`,
        status: "pending",
        initiatedAt: toIsoString(delivery.startedAt ?? delivery.createdAt),
        resolvedAt: toNullableIsoString(delivery.completedAt),
      });
    } else if (delivery.status === "sent") {
      effectiveOutboundDeliveries += 1;
      requiresVerification = true;
      reasons.add("effective_outbound_delivery");
      sideEffects.push({
        actionId: delivery.callId?.trim() || `external-delivery:${delivery.id}`,
        actionType: "external_outbound_delivery",
        classification: "external_side_effect",
        targetSummary: "External outbound delivery (sent)",
        status: "confirmed",
        initiatedAt: toIsoString(delivery.startedAt ?? delivery.createdAt),
        resolvedAt: toNullableIsoString(delivery.completedAt),
      });
    } else {
      // Failed deliveries still own durable connector receipts and must not be blindly replayed.
      failedOutboundDeliveries += 1;
      reasons.add("observable_run_action");
    }
  }

  const pluginInvocations = evidence.pluginInvocations ?? [];
  for (const invocation of pluginInvocations) {
    hasBlockingAction = true;
    requiresVerification = true;
    reasons.add("plugin_invocation_present");
    sideEffects.push({
      actionId: `plugin-invocation:${invocation.id}`,
      actionType: `plugin:${invocation.toolName}`,
      classification: "external_side_effect",
      targetSummary: `Plugin tool ${invocation.toolName} (${invocation.status})`,
      status: invocation.status === "completed" ? "confirmed" : "pending",
      initiatedAt: toIsoString(invocation.startedAt),
      resolvedAt: toNullableIsoString(invocation.completedAt),
    });
  }

  if (
    evidence.runExternalSideEffectState === "pending_verify" ||
    evidence.runExternalSideEffectState === "confirmed"
  ) {
    hasBlockingAction = true;
    requiresVerification = true;
    reasons.add("run_external_side_effect_flagged");
  }

  const actedRunItems = Math.max(0, evidence.actedRunItemCount ?? 0);
  const agentMessages = Math.max(0, evidence.agentMessageCount ?? 0);
  if (actedRunItems > 0 || agentMessages > 0) {
    hasBlockingAction = true;
    reasons.add("observable_run_action");
  }

  return {
    runId: evidence.runId,
    allowAutoReplay: !hasBlockingAction,
    requiresVerification,
    recommendedRunState: requiresVerification ? "paused_needs_verification" : null,
    reasons: [...reasons],
    sideEffects,
    counts: {
      pendingSideEffectRecords,
      confirmedExternalSideEffectRecords,
      uncertainOutboundDeliveries,
      effectiveOutboundDeliveries,
      failedOutboundDeliveries,
      pluginInvocations: pluginInvocations.length,
      actedRunItems,
      agentMessages,
    },
  };
};

/**
 * Inspects durable run state (`Run`, `RunSideEffectRecord`, `ExternalOutboundDelivery`,
 * `PluginInvocation`, `RunItem`, `ChannelMessage`) to decide whether automatic replay/relay
 * is permitted or must transition into `paused_needs_verification`.
 */
export const inspectRunSideEffects = async (
  tx: SideEffectGuardDbClient,
  runId: string
): Promise<SideEffectGuardDecision> => {
  const [
    run,
    sideEffectRecords,
    outboundDeliveries,
    pluginInvocations,
    actedRunItemCount,
    agentMessageCount,
  ] = await Promise.all([
    tx.run.findUnique({
      where: { id: runId },
      select: { externalSideEffectState: true },
    }),
    tx.runSideEffectRecord
      ? tx.runSideEffectRecord.findMany({
          where: { runId },
          select: {
            actionId: true,
            actionType: true,
            classification: true,
            targetSummary: true,
            status: true,
            initiatedAt: true,
            resolvedAt: true,
          },
        })
      : Promise.resolve([]),
    tx.externalOutboundDelivery.findMany({
      where: { runId },
      select: {
        id: true,
        callId: true,
        status: true,
        errorCode: true,
        startedAt: true,
        completedAt: true,
        createdAt: true,
      },
    }),
    tx.pluginInvocation.findMany({
      where: { runId },
      select: {
        id: true,
        toolName: true,
        status: true,
        startedAt: true,
        completedAt: true,
      },
    }),
    tx.runItem.count({
      where: {
        runId,
        kind: { in: ["command", "file_change", "tool"] },
        OR: [{ upstreamItemId: null }, { NOT: { upstreamItemId: { startsWith: "prompt:" } } }],
      },
    }),
    tx.channelMessage.count({
      where: { sourceRunId: runId, sender: "agent" },
    }),
  ]);

  return evaluateSideEffectGuard({
    runId,
    runExternalSideEffectState: run?.externalSideEffectState ?? "none",
    sideEffectRecords,
    outboundDeliveries,
    pluginInvocations,
    actedRunItemCount,
    agentMessageCount,
  });
};

/**
 * Persists `pending_verify` + `paused_needs_verification` metadata on the `Run` row when
 * external side effects block automatic replay/relay.
 */
export const markRunPausedNeedsVerification = async (
  tx: Pick<SideEffectGuardDbClient, "run">,
  decision: SideEffectGuardDecision
): Promise<boolean> => {
  if (!decision.requiresVerification || !tx.run.update) return false;
  await tx.run.update({
    where: { id: decision.runId },
    data: {
      externalSideEffectState: "pending_verify",
      pauseReasonCode: "paused_needs_verification",
      pauseSummary: {
        reasons: decision.reasons,
        sideEffects: decision.sideEffects,
        counts: decision.counts,
      } as unknown as Prisma.InputJsonValue,
    },
  });
  return true;
};

/** Unified side-effect guard shared across automation retry, worker recovery, and model relay. */
export const SideEffectGuard = {
  evaluate: evaluateSideEffectGuard,
  inspectRun: inspectRunSideEffects,
  markPausedNeedsVerification: markRunPausedNeedsVerification,
  canAutoReplay: async (tx: SideEffectGuardDbClient, runId: string): Promise<boolean> =>
    (await inspectRunSideEffects(tx, runId)).allowAutoReplay,
} as const;
