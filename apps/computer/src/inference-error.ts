import type { ModelErrorCategory as ContractModelErrorCategory } from "@outcomego/contracts";

export const CANONICAL_MODEL_ERROR_CATEGORIES = [
  "rate_limited",
  "account_quota_exhausted",
  "budget_exhausted",
  "cost_bearer_unknown",
  "no_available_model",
  "capability_disabled",
  "auth_revoked",
  "ownership_stale",
  "hub_unreachable",
  "policy_unconfirmed",
  "paused_needs_verification",
  "auth_invalid",
  "transient_network",
  "unknown",
] as const;

export type ModelErrorCategory = (typeof CANONICAL_MODEL_ERROR_CATEGORIES)[number];

export interface ClassifiedModelError {
  category: ModelErrorCategory;
  contractCategory: ContractModelErrorCategory | null;
  status: number;
  retryableByAccountRelay: boolean;
  retryableByQueue: boolean;
  retryAfterMs: number | null;
  message: string;
}

export class ModelGatewayError extends Error {
  readonly code: string;
  readonly category: ModelErrorCategory;
  readonly status: number;
  readonly retryAfterMs: number | null;
  readonly details?: Record<string, unknown>;

  constructor(
    category: ModelErrorCategory,
    message: string,
    options: {
      code?: string;
      status?: number;
      retryAfterMs?: number | null;
      details?: Record<string, unknown>;
      cause?: unknown;
    } = {}
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ModelGatewayError";
    this.category = category;
    this.code = options.code ?? category;
    this.status = options.status ?? defaultHttpStatusForCategory(category);
    this.retryAfterMs = options.retryAfterMs ?? null;
    this.details = options.details;
  }
}

export const toContractModelErrorCategory = (
  category: ModelErrorCategory
): ContractModelErrorCategory | null => {
  switch (category) {
    case "rate_limited":
      return "rate_limited";
    case "account_quota_exhausted":
      return "quota_exhausted";
    case "budget_exhausted":
      return "budget_exhausted";
    case "no_available_model":
      return "no_available_model";
    case "capability_disabled":
      return "capability_disabled";
    case "auth_revoked":
    case "ownership_stale":
      return "owner_revoked";
    case "hub_unreachable":
      return "hub_unreachable";
    case "cost_bearer_unknown":
    case "policy_unconfirmed":
      return "policy_unconfirmed";
    case "paused_needs_verification":
      return "paused_needs_verification";
    case "auth_invalid":
      return "auth_invalid";
    case "transient_network":
      return "transient_stream_stall";
    case "unknown":
      return null;
  }
};

const defaultHttpStatusForCategory = (category: ModelErrorCategory): number => {
  switch (category) {
    case "rate_limited":
      return 429;
    case "account_quota_exhausted":
      return 402;
    case "budget_exhausted":
      return 402;
    case "cost_bearer_unknown":
    case "policy_unconfirmed":
      return 412;
    case "no_available_model":
    case "hub_unreachable":
      return 503;
    case "capability_disabled":
    case "auth_revoked":
    case "ownership_stale":
      return 403;
    case "paused_needs_verification":
      return 409;
    case "auth_invalid":
      return 401;
    case "transient_network":
      return 503;
    case "unknown":
      return 502;
  }
};

const extractStructuredFields = (
  error: unknown
): {
  code: string;
  category: string;
  status: number | null;
  retryAfterMs: number | null;
  message: string;
} => {
  if (error instanceof ModelGatewayError) {
    return {
      code: error.code,
      category: error.category,
      status: error.status,
      retryAfterMs: error.retryAfterMs,
      message: error.message,
    };
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (!error || typeof error !== "object") {
    return { code: "", category: "", status: null, retryAfterMs: null, message };
  }
  const record = error as Record<string, unknown>;
  const nestedError =
    record.error && typeof record.error === "object" && !Array.isArray(record.error)
      ? (record.error as Record<string, unknown>)
      : null;
  const details =
    record.details && typeof record.details === "object" && !Array.isArray(record.details)
      ? (record.details as Record<string, unknown>)
      : nestedError?.details &&
          typeof nestedError.details === "object" &&
          !Array.isArray(nestedError.details)
        ? (nestedError.details as Record<string, unknown>)
        : null;
  const code = String(
    details?.hubErrorCode ?? record.code ?? nestedError?.code ?? ""
  ).trim();
  const category = String(record.category ?? nestedError?.category ?? "").trim();
  const rawStatus = record.status ?? record.statusCode ?? nestedError?.status;
  const status = typeof rawStatus === "number" && Number.isFinite(rawStatus) ? rawStatus : null;
  const rawRetryAfter = record.retryAfterMs ?? details?.retryAfterMs;
  const retryAfterMs =
    typeof rawRetryAfter === "number" && Number.isFinite(rawRetryAfter) && rawRetryAfter >= 0
      ? rawRetryAfter
      : parseRetryAfterMs(message);
  return { code, category, status, retryAfterMs, message };
};

const parseRetryAfterMs = (message: string): number | null => {
  const match = message.match(/retry[-_\s]?after[:=\s]+(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds)?/i);
  if (!match?.[1]) return null;
  const numeric = Number(match[1]);
  if (!Number.isFinite(numeric) || numeric < 0) return null;
  const unit = (match[2] ?? "s").toLowerCase();
  return unit === "ms" ? Math.round(numeric) : Math.round(numeric * 1000);
};

const isCanonicalCategory = (value: string): value is ModelErrorCategory =>
  (CANONICAL_MODEL_ERROR_CATEGORIES as readonly string[]).includes(value);

const normalizeToken = (value: string): string => value.trim().toLowerCase().replace(/[\s-]+/g, "_");

/**
 * Classifies upstream provider and Hub gateway failures into canonical `ModelErrorCategory`.
 * Strictly separates HTTP 429 transient rate limits from HTTP 402 / `insufficient_quota` exhaustion.
 */
export function classifyModelError(error: unknown): ClassifiedModelError {
  const { code, category, status, retryAfterMs, message } = extractStructuredFields(error);
  const combined = `${code} ${category} ${message}`.trim();
  const normalizedCode = normalizeToken(code);
  const normalizedCategory = normalizeToken(category);

  const detected = detectCategory(normalizedCategory, normalizedCode, status, combined);
  const contractCategory = toContractModelErrorCategory(detected);
  const retryableByAccountRelay =
    detected === "account_quota_exhausted" ||
    detected === "rate_limited" ||
    detected === "auth_invalid";

  // Queue replay is reserved for infrastructure crashes; model/business/governance errors never amplify via queue retries.
  const retryableByQueue = false;

  return {
    category: detected,
    contractCategory,
    status: status ?? defaultHttpStatusForCategory(detected),
    retryableByAccountRelay,
    retryableByQueue,
    retryAfterMs,
    message,
  };
}

function detectCategory(
  normalizedCategory: string,
  normalizedCode: string,
  status: number | null,
  combined: string
): ModelErrorCategory {
  if (isCanonicalCategory(normalizedCategory)) return normalizedCategory;
  if (isCanonicalCategory(normalizedCode)) return normalizedCode;

  if (normalizedCode === "quota_exhausted" || normalizedCategory === "quota_exhausted") {
    return "account_quota_exhausted";
  }
  if (normalizedCode === "owner_revoked" || normalizedCategory === "owner_revoked") {
    return "auth_revoked";
  }
  if (normalizedCode === "transient_stream_stall" || normalizedCategory === "transient_stream_stall") {
    return "transient_network";
  }

  // Enterprise governance & Hub 003 canonical errors take precedence over generic HTTP status matches.
  if (/paused_needs_verification|external_side_effect_pending|side_effect_pending/i.test(combined)) {
    return "paused_needs_verification";
  }
  if (/budget_exhausted|enterprise_budget_exhausted|project_budget_exhausted|hard_budget_exceeded/i.test(combined)) {
    return "budget_exhausted";
  }
  if (/cost_bearer_unknown|unknown_cost_bearer|missing_cost_bearer/i.test(combined)) {
    return "cost_bearer_unknown";
  }
  if (/no_available_model|no_enterprise_model|no available model/i.test(combined)) {
    return "no_available_model";
  }
  if (/capability_disabled|capability_not_authorized|enterprise_model_managed_by_hub/i.test(combined)) {
    return "capability_disabled";
  }
  if (/ownership_stale|ownership_epoch_mismatch|bot_transferred|bot_handover/i.test(combined)) {
    return "ownership_stale";
  }
  if (/auth_revoked|owner_revoked|session_revoked|token_revoked|user_suspended/i.test(combined)) {
    return "auth_revoked";
  }
  if (/hub_unreachable|hub_unavailable|failed to reach hub|hub connection refused|hub gateway unavailable/i.test(combined)) {
    return "hub_unreachable";
  }
  if (/policy_unconfirmed|policy_expired|enterprise_policy_missing|unconfirmed_policy/i.test(combined)) {
    return "policy_unconfirmed";
  }

  // Distinguish single-account quota/billing exhaustion (402 / insufficient_quota) from transient 429 rate limits.
  const hasQuotaExhaustionSignal =
    status === 402 ||
    /account_quota_exhausted|insufficient[_\s-]?quota|quota[_\s-]?exhausted|exceeded your current quota|billing[_\s-]?(?:hard[_\s-]?)?limit|credit balance is too low|\b402\b/i.test(
      combined
    );
  if (hasQuotaExhaustionSignal) {
    return "account_quota_exhausted";
  }

  const hasRateLimitSignal =
    status === 429 ||
    /rate[_\s-]?limit(?:ed)?|too many requests|requests per minute|\b429\b/i.test(combined);
  if (hasRateLimitSignal) {
    return "rate_limited";
  }

  if (
    status === 401 ||
    status === 403 ||
    /auth_invalid|invalid[_\s-]?api[_\s-]?key|unauthorized|authentication|invalid credentials|forbidden|\b(?:401|403)\b/i.test(
      combined
    )
  ) {
    return "auth_invalid";
  }

  if (
    status === 502 ||
    status === 503 ||
    status === 504 ||
    /econnreset|etimedout|econnrefused|enotfound|socket hang up|fetch failed|network error|did not start responding|timed? out|timeout|\bat capacity\b|\boverloaded\b|\bservice unavailable\b|\b(?:502|503|504)\b/i.test(
      combined
    )
  ) {
    return "transient_network";
  }

  return "unknown";
}

/** Stable public diagnostics: never return provider payloads or private prompts. */
export function inferenceFailure(error: unknown): { status: number; error: { code: string; message: string } } {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof ModelGatewayError) {
    if (error.category === "hub_unreachable") {
      return {
        status: 503,
        error: { code: "hub_unreachable", message: "OutcomeGo Hub model gateway is unreachable" },
      };
    }
    if (error.category === "budget_exhausted") {
      return {
        status: 402,
        error: { code: "budget_exhausted", message: "Enterprise model budget has been exhausted" },
      };
    }
    if (error.category === "capability_disabled") {
      return {
        status: 403,
        error: { code: error.code, message: "This model capability is managed or disabled by enterprise policy" },
      };
    }
    if (
      error.category === "cost_bearer_unknown" ||
      error.category === "no_available_model" ||
      error.category === "auth_revoked" ||
      error.category === "ownership_stale" ||
      error.category === "policy_unconfirmed" ||
      error.category === "paused_needs_verification"
    ) {
      return {
        status: error.status,
        error: { code: error.category, message: error.message },
      };
    }
  }
  if (/timed? out|timeout/i.test(message)) return {
    status: 504, error: { code: "inference_timeout", message: "Inference exceeded its time limit" },
  };
  if (/cancell?ed|abort/i.test(message)) return {
    status: 499, error: { code: "inference_cancelled", message: "Inference was cancelled" },
  };
  if (/not configured|unauthorized|authentication|invalid|unsupported|\b(?:400|401|403|404|422)\b/i.test(message)) return {
    status: 422, error: { code: "inference_configuration", message: "Inference provider rejected the configuration or request" },
  };
  if (/rate.?limit|\b429\b/i.test(message)) return {
    status: 429, error: { code: "inference_rate_limit", message: "Inference provider is rate limited" },
  };
  // Preserve a useful availability diagnosis without returning provider payloads.
  // Billing/quota exhaustion is not evidence of temporary provider capacity.
  if (!/insufficient[_\s-]?quota|billing|\b402\b/i.test(message) &&
    /\bat capacity\b|\boverloaded\b|\bservice unavailable\b|\b503\b/i.test(message)) return {
    status: 503, error: { code: "inference_unavailable", message: "Inference provider is temporarily unavailable or at capacity" },
  };
  return { status: 502, error: { code: "inference_provider_failed", message: "Inference provider failed to return a usable response" } };
}
