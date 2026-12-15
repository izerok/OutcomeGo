import type { RuntimeEngine } from "./inference";

export const ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR = "enterprise_model_managed_by_hub" as const;

export const MODEL_CAPABILITY_SLOTS = [
  "chat",
  "planning",
  "utility",
  "compaction",
  "computer_use",
  "image_generate",
  "image_edit",
  "stt",
  "tts",
  "transcription",
] as const;
export type ModelCapabilitySlot = (typeof MODEL_CAPABILITY_SLOTS)[number];

export const isModelCapabilitySlot = (value: unknown): value is ModelCapabilitySlot =>
  typeof value === "string" && (MODEL_CAPABILITY_SLOTS as readonly string[]).includes(value);

export interface CostBearerRef {
  enterpriseId: string;
  departmentId?: string | null;
  projectId?: string | null;
  costCenter?: string | null;
  delegationId?: string | null;
}

export const MODEL_ERROR_CATEGORIES = [
  "rate_limited",
  "quota_exhausted",
  "auth_invalid",
  "budget_exhausted",
  "no_available_model",
  "capability_disabled",
  "hub_unreachable",
  "policy_unconfirmed",
  "transient_stream_stall",
  "cancelled",
  "owner_revoked",
  "acp_admission_denied",
  "paused_needs_verification",
] as const;
export type ModelErrorCategory = (typeof MODEL_ERROR_CATEGORIES)[number];

export const isModelErrorCategory = (value: unknown): value is ModelErrorCategory =>
  typeof value === "string" && (MODEL_ERROR_CATEGORIES as readonly string[]).includes(value);

export const MODEL_RUN_STATES = [
  "routing",
  "executing",
  "waiting_backoff",
  "relaying",
  "paused_safe",
  "paused_budget",
  "paused_needs_verification",
  "rejected_policy",
  "completed",
  "failed",
  "cancelled",
] as const;
export type ModelRunState = (typeof MODEL_RUN_STATES)[number];

export type RetryOwner = "hub" | "main_coordinator";

export interface RetryBudget {
  retryOwner: RetryOwner;
  attemptNo: number;
  maxAttempts: number;
  maxTransientRetries?: number;
  maxRelayHops?: number;
  retryAfterCapMs?: number;
  allowPiInternalRetries: boolean;
  allowQueueReplay: boolean;
}

export const USAGE_STATUSES = ["known", "unknown", "not_applicable"] as const;
export type UsageStatus = (typeof USAGE_STATUSES)[number];

export const isUsageStatus = (value: unknown): value is UsageStatus =>
  typeof value === "string" && (USAGE_STATUSES as readonly string[]).includes(value);

export const USAGE_COMPLETENESS_VALUES = ["complete", "partial", "unknown"] as const;
export type UsageCompleteness = (typeof USAGE_COMPLETENESS_VALUES)[number];

/** Maps raw runtime adapter reporting states into the canonical `UsageStatus` vocabulary. */
export const normalizeUsageStatusFromAdapter = (
  raw: "exact" | "delayed" | UsageStatus
): UsageStatus => {
  if (raw === "exact" || raw === "known") return "known";
  if (raw === "not_applicable") return "not_applicable";
  return "unknown";
};

export interface UsageMediaUnits {
  images?: number;
  audioSeconds?: number;
  characters?: number;
  [key: string]: number | undefined;
}

export interface EnterpriseModelInvocationEnvelope {
  invocationId: string;
  spaceMode: "personal" | "enterprise";
  spaceId: string;
  ownerUserId: string;
  botId: string | null;
  ownershipEpoch: number;
  runId: string | null;
  capability: ModelCapabilitySlot;
  runtimeEngine: RuntimeEngine;
  adapterId?: string | null;
  costBearer: CostBearerRef | null;
  sideEffectPending: boolean;
  retryBudget?: RetryBudget;
  modelSourceMode?: "personal" | "hub_managed";
}

export interface UsageReportEvent {
  invocationId: string;
  spaceMode: "personal" | "enterprise";
  spaceId: string;
  ownerUserId: string;
  botId: string | null;
  ownershipEpoch: number;
  runId: string | null;
  capability: ModelCapabilitySlot;
  runtimeEngine: RuntimeEngine;
  adapterId?: string | null;
  usageStatus: UsageStatus;
  usageCompleteness?: UsageCompleteness;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  mediaUnits?: UsageMediaUnits | null;
  costBearer: CostBearerRef | null;
  sideEffectPending: boolean;
  occurredAt: string;
  reportedAt?: string;
}

/**
 * Strict allow-list keys for the employee-facing read-only enterprise Token usage view.
 * Provider, model, account, cost, budget, quota, and other users' fields are structurally forbidden.
 */
export const PERSONAL_ENTERPRISE_TOKEN_USAGE_ALLOWED_KEYS = [
  "spaceMode",
  "spaceId",
  "status",
  "totalTokens",
  "inputTokens",
  "outputTokens",
  "windowLabel",
  "updatedAt",
] as const;

export type PersonalEnterpriseTokenUsageStatus =
  | "ready"
  | "unknown"
  | "updating"
  | "not_applicable";

export interface PersonalEnterpriseTokenUsageView {
  spaceMode: "enterprise";
  spaceId: string;
  status: PersonalEnterpriseTokenUsageStatus;
  totalTokens: number | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  windowLabel: string;
  updatedAt: string | null;
}

const optionalNonNegativeTokenCount = (value: unknown): number | null => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.trunc(value);
};

/**
 * Produces a strictly allow-listed `PersonalEnterpriseTokenUsageView`, stripping any leaked
 * provider/model/account/cost/budget/other-user fields and guaranteeing unknown statuses never coerce to `0`.
 */
export const sanitizePersonalEnterpriseTokenUsageView = (
  raw: Record<string, unknown>
): PersonalEnterpriseTokenUsageView => {
  const spaceId = typeof raw.spaceId === "string" ? raw.spaceId.trim() : "";
  if (!spaceId) throw new Error("PersonalEnterpriseTokenUsageView requires spaceId");

  const statusCandidate = raw.status;
  const status: PersonalEnterpriseTokenUsageStatus =
    statusCandidate === "ready" ||
    statusCandidate === "unknown" ||
    statusCandidate === "updating" ||
    statusCandidate === "not_applicable"
      ? statusCandidate
      : "unknown";

  const windowLabel =
    typeof raw.windowLabel === "string" && raw.windowLabel.trim()
      ? raw.windowLabel.trim()
      : "current_period";
  const updatedAt =
    typeof raw.updatedAt === "string" && raw.updatedAt.trim() ? raw.updatedAt.trim() : null;

  const isReady = status === "ready";
  const totalTokens = isReady ? optionalNonNegativeTokenCount(raw.totalTokens) : null;
  const view: PersonalEnterpriseTokenUsageView = {
    spaceMode: "enterprise",
    spaceId,
    status: isReady && totalTokens === null ? "unknown" : status,
    totalTokens,
    windowLabel,
    updatedAt,
  };

  if ("inputTokens" in raw) {
    view.inputTokens = view.status === "ready" ? optionalNonNegativeTokenCount(raw.inputTokens) : null;
  }
  if ("outputTokens" in raw) {
    view.outputTokens =
      view.status === "ready" ? optionalNonNegativeTokenCount(raw.outputTokens) : null;
  }
  return view;
};

export interface AcpRuntimeAdmissionEntry {
  adapterId: string;
  displayName: string;
  allowedVersions?: string[];
  modelSourceMode: "hub_managed";
  supportsUsageReporting: boolean;
  seatBasedBilling?: boolean;
  requiresHardBudgetGuard?: boolean;
}

export interface WorkspaceModelPolicyView {
  spaceMode: "personal" | "enterprise";
  spaceId: string;
  allowModelConfiguration: boolean;
  hideModelSettings: boolean;
  modelSourceMode: "personal" | "hub_managed";
  enabledCapabilities: ModelCapabilitySlot[];
  acpEnabled: boolean;
  acpAllowedAdapters?: AcpRuntimeAdmissionEntry[];
  policyConfirmed: boolean;
  updatedAt: string | null;
}

export const MODEL_ACCOUNT_HEALTH_STATES = [
  "healthy",
  "rate_limited",
  "quota_exhausted",
  "auth_invalid",
] as const;
export type ModelAccountHealthState = (typeof MODEL_ACCOUNT_HEALTH_STATES)[number];

export interface ModelAccountProfile {
  profileId: string;
  providerId: string;
  label: string;
  authType: "api_key" | "oauth";
  priority: number;
  enabled: boolean;
  healthState: ModelAccountHealthState;
  cooldownUntil: string | null;
}

export const SIDE_EFFECT_CLASSIFICATIONS = [
  "read_only",
  "local_write",
  "external_side_effect",
] as const;
export type SideEffectClassification = (typeof SIDE_EFFECT_CLASSIFICATIONS)[number];

export const PAUSE_VERIFICATION_DECISIONS = [
  "verified_continue",
  "no_effect_retry",
  "terminate",
] as const;
export type PauseVerificationDecision = (typeof PAUSE_VERIFICATION_DECISIONS)[number];

export interface RunSideEffectSummary {
  actionId: string;
  actionType: string;
  classification: SideEffectClassification;
  targetSummary: string;
  status: "pending" | "confirmed" | "failed_no_effect";
  initiatedAt: string;
  resolvedAt?: string | null;
}
