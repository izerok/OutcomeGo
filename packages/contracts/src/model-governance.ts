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
  providerId?: string | null;
  modelId?: string | null;
  taskType?: UsageTaskType | null;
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

export const PERSONAL_USAGE_PERIODS = [
  "today",
  "7d",
  "30d",
  "current_month",
  "all",
] as const;
export type PersonalUsagePeriod = (typeof PERSONAL_USAGE_PERIODS)[number];

export const isPersonalUsagePeriod = (value: unknown): value is PersonalUsagePeriod =>
  typeof value === "string" && (PERSONAL_USAGE_PERIODS as readonly string[]).includes(value);

export const USAGE_TASK_TYPES = [
  "chat",
  "routine",
  "cloud_computer",
  "other",
] as const;
export type UsageTaskType = (typeof USAGE_TASK_TYPES)[number];

export const isUsageTaskType = (value: unknown): value is UsageTaskType =>
  typeof value === "string" && (USAGE_TASK_TYPES as readonly string[]).includes(value);

export const PERSONAL_USAGE_SUMMARY_STATUSES = [
  "ready",
  "partial",
  "empty",
  "unknown",
] as const;
export type PersonalUsageSummaryStatus = (typeof PERSONAL_USAGE_SUMMARY_STATUSES)[number];

const CLOUD_COMPUTER_TOOL_PREFIXES = [
  "screen_",
  "desktop_",
  "browser_",
  "computer_",
] as const;

const CLOUD_COMPUTER_TOOL_EXACT_NAMES = new Set([
  "screen",
  "desktop",
  "browser",
  "computer",
  "screenshot",
  "take_screenshot",
  "click",
  "mouse_click",
  "type_text",
  "key_press",
]);

/** Identifies whether a tool name represents cloud computer desktop/screen/browser operation. */
export const isCloudComputerToolName = (toolName: string | null | undefined): boolean => {
  const normalized = toolName?.trim().toLowerCase() ?? "";
  if (!normalized) return false;
  if (CLOUD_COMPUTER_TOOL_EXACT_NAMES.has(normalized)) return true;
  return CLOUD_COMPUTER_TOOL_PREFIXES.some((prefix) => normalized.startsWith(prefix));
};

const ROUTINE_RUN_ORIGINS = new Set(["routine", "event"]);
const CHAT_RUN_ORIGINS = new Set([
  "user",
  "group",
  "agent",
  "connector",
  "broadcast",
  "handoff_resume",
  "background_revival",
]);
const CHAT_CAPABILITIES = new Set([
  "chat",
  "image_generate",
  "image_edit",
  "image_generation",
  "stt",
  "tts",
  "realtime_voice",
  "transcription",
]);

export interface UsageTaskTypeClassificationInput {
  explicitTaskType?: string | null;
  runOrigin?: string | null;
  capability?: string | null;
  desktopRequired?: boolean | null;
  usedCloudComputerTool?: boolean | null;
  hasDedicatedComputerTarget?: boolean | null;
}

/**
 * Classifies a model invocation into a single mutually-exclusive personal analytics task type:
 * priority: routine > cloud_computer > chat > other.
 */
export const classifyUsageTaskType = (
  input: UsageTaskTypeClassificationInput
): UsageTaskType => {
  if (isUsageTaskType(input.explicitTaskType)) {
    return input.explicitTaskType;
  }
  const origin = input.runOrigin?.trim().toLowerCase() ?? "";
  const capability = input.capability?.trim().toLowerCase() ?? "";

  if (ROUTINE_RUN_ORIGINS.has(origin) || capability === "routine") {
    return "routine";
  }

  if (
    input.usedCloudComputerTool === true ||
    input.desktopRequired === true ||
    input.hasDedicatedComputerTarget === true ||
    capability === "computer_use"
  ) {
    return "cloud_computer";
  }

  if (CHAT_RUN_ORIGINS.has(origin) || (!origin && CHAT_CAPABILITIES.has(capability))) {
    return "chat";
  }

  return "other";
};

export interface TokenUsageMetrics {
  totalTokens: number | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  invocationCount: number;
  knownInvocationCount: number;
  unknownInvocationCount: number;
  notApplicableInvocationCount: number;
}

export interface PersonalUsagePeriodBucket extends TokenUsageMetrics {
  bucketKey: string;
  label: string;
  startAt: string;
  endAt: string;
}

export interface PersonalUsageModelItem extends TokenUsageMetrics {
  key: string;
  providerId: string | null;
  providerName: string | null;
  modelId: string | null;
  modelName: string | null;
  sharePercent: number;
}

export interface PersonalUsageBotItem extends TokenUsageMetrics {
  key: string;
  botId: string | null;
  botName: string | null;
  botIcon?: string | null;
  botColor?: string | null;
  hasAvatar?: boolean;
  botUpdatedAt?: string | null;
  deleted: boolean;
  system: boolean;
  sharePercent: number;
}

export interface PersonalUsageTaskTypeItem extends TokenUsageMetrics {
  taskType: UsageTaskType;
  sharePercent: number;
}

export interface PersonalTokenUsageDetailsView {
  spaceMode: "personal";
  period: PersonalUsagePeriod;
  bucketGranularity: "hour" | "day" | "month";
  rangeStartAt: string | null;
  rangeEndAt: string;
  status: PersonalUsageSummaryStatus;
  summary: TokenUsageMetrics;
  byPeriod: PersonalUsagePeriodBucket[];
  byModel: PersonalUsageModelItem[];
  byBot: PersonalUsageBotItem[];
  byTaskType: PersonalUsageTaskTypeItem[];
  updatedAt: string | null;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const nonNegativeInt = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0;

const nonNegativeIntOrNull = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;

const clampPercent = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
};

const parseTokenUsageMetrics = (raw: unknown): TokenUsageMetrics => {
  const rec = isPlainObject(raw) ? raw : {};
  return {
    totalTokens: nonNegativeIntOrNull(rec.totalTokens),
    inputTokens: nonNegativeIntOrNull(rec.inputTokens),
    cachedInputTokens: nonNegativeIntOrNull(rec.cachedInputTokens),
    outputTokens: nonNegativeIntOrNull(rec.outputTokens),
    reasoningTokens: nonNegativeIntOrNull(rec.reasoningTokens),
    invocationCount: nonNegativeInt(rec.invocationCount),
    knownInvocationCount: nonNegativeInt(rec.knownInvocationCount),
    unknownInvocationCount: nonNegativeInt(rec.unknownInvocationCount),
    notApplicableInvocationCount: nonNegativeInt(rec.notApplicableInvocationCount),
  };
};

const trimStringOrNull = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;

/** Validates and normalizes an API payload into `PersonalTokenUsageDetailsView`. */
export const parsePersonalTokenUsageDetailsView = (
  raw: unknown
): PersonalTokenUsageDetailsView => {
  if (!isPlainObject(raw)) {
    throw new Error("PersonalTokenUsageDetailsView must be an object");
  }
  if (raw.spaceMode !== undefined && raw.spaceMode !== "personal") {
    throw new Error("PersonalTokenUsageDetailsView requires personal spaceMode");
  }
  const period: PersonalUsagePeriod = isPersonalUsagePeriod(raw.period) ? raw.period : "30d";
  const bucketGranularity: "hour" | "day" | "month" =
    raw.bucketGranularity === "hour" ||
    raw.bucketGranularity === "day" ||
    raw.bucketGranularity === "month"
      ? raw.bucketGranularity
      : "day";
  const statusCandidate = raw.status;
  const status: PersonalUsageSummaryStatus =
    statusCandidate === "ready" ||
    statusCandidate === "partial" ||
    statusCandidate === "empty" ||
    statusCandidate === "unknown"
      ? statusCandidate
      : "unknown";
  const rangeStartAt = trimStringOrNull(raw.rangeStartAt);
  const rangeEndAt = trimStringOrNull(raw.rangeEndAt) ?? new Date().toISOString();
  const updatedAt = trimStringOrNull(raw.updatedAt);

  const byPeriod: PersonalUsagePeriodBucket[] = Array.isArray(raw.byPeriod)
    ? raw.byPeriod
        .filter(isPlainObject)
        .map((entry) => ({
          ...parseTokenUsageMetrics(entry),
          bucketKey: trimStringOrNull(entry.bucketKey) ?? "",
          label: trimStringOrNull(entry.label) ?? "",
          startAt: trimStringOrNull(entry.startAt) ?? rangeEndAt,
          endAt: trimStringOrNull(entry.endAt) ?? rangeEndAt,
        }))
        .filter((entry) => entry.bucketKey.length > 0)
    : [];

  const byModel: PersonalUsageModelItem[] = Array.isArray(raw.byModel)
    ? raw.byModel
        .filter(isPlainObject)
        .map((entry) => ({
          ...parseTokenUsageMetrics(entry),
          key: trimStringOrNull(entry.key) ?? "unknown::unknown",
          providerId: trimStringOrNull(entry.providerId),
          providerName: trimStringOrNull(entry.providerName),
          modelId: trimStringOrNull(entry.modelId),
          modelName: trimStringOrNull(entry.modelName),
          sharePercent: clampPercent(entry.sharePercent),
        }))
    : [];

  const byBot: PersonalUsageBotItem[] = Array.isArray(raw.byBot)
    ? raw.byBot
        .filter(isPlainObject)
        .map((entry) => ({
          ...parseTokenUsageMetrics(entry),
          key: trimStringOrNull(entry.key) ?? "__system__",
          botId: trimStringOrNull(entry.botId),
          botName: trimStringOrNull(entry.botName),
          botIcon: trimStringOrNull(entry.botIcon),
          botColor: trimStringOrNull(entry.botColor),
          hasAvatar: entry.hasAvatar === true,
          botUpdatedAt: trimStringOrNull(entry.botUpdatedAt),
          deleted: entry.deleted === true,
          system: entry.system === true,
          sharePercent: clampPercent(entry.sharePercent),
        }))
    : [];

  const byTaskType: PersonalUsageTaskTypeItem[] = Array.isArray(raw.byTaskType)
    ? raw.byTaskType
        .filter(isPlainObject)
        .filter((entry) => isUsageTaskType(entry.taskType))
        .map((entry) => ({
          ...parseTokenUsageMetrics(entry),
          taskType: entry.taskType as UsageTaskType,
          sharePercent: clampPercent(entry.sharePercent),
        }))
    : [];

  return {
    spaceMode: "personal",
    period,
    bucketGranularity,
    rangeStartAt,
    rangeEndAt,
    status,
    summary: parseTokenUsageMetrics(raw.summary),
    byPeriod,
    byModel,
    byBot,
    byTaskType,
    updatedAt,
  };
};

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
