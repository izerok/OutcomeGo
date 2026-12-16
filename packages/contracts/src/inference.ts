export const PI_RUNTIME_ENGINE = "pi" as const;
export const ACP_RUNTIME_ENGINE = "acp" as const;
export const DEFAULT_RUNTIME_ENGINE = PI_RUNTIME_ENGINE;
export const RUNTIME_ENGINES = [PI_RUNTIME_ENGINE, ACP_RUNTIME_ENGINE] as const;
export type RuntimeEngine = (typeof RUNTIME_ENGINES)[number];

export const isRuntimeEngine = (value: unknown): value is RuntimeEngine =>
  typeof value === "string" && (RUNTIME_ENGINES as readonly string[]).includes(value);

export const DEFAULT_PI_INFERENCE_PROVIDER = "openai-codex";
export const DEFAULT_PI_REASONING_LEVEL = "medium" as const;

export const MIN_CONTEXT_WINDOW_LIMIT = 16_000;
export const DEFAULT_COMPACTION_THRESHOLD_PERCENT = 90;
export const MIN_COMPACTION_THRESHOLD_PERCENT = 50;
export const MAX_COMPACTION_THRESHOLD_PERCENT = 95;

export const PI_REASONING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type PiReasoningLevel = (typeof PI_REASONING_LEVELS)[number];

export interface PiModelRef {
  providerId: string;
  modelId: string;
}

export interface ServerInferenceSettings extends PiModelRef {
  /** Empty until a model is selected from a connected provider's catalog. */
  modelId: string;
  reasoning: PiReasoningLevel;
  /** Explicit context window cap in tokens; undefined uses the model's catalog context window. */
  contextWindowLimit?: number;
  /** Auto-compaction trigger percentage of the effective context window (50–95, default 90). */
  compactionThresholdPercent?: number;
}

export interface InferenceModelSelection {
  providerId: string;
  modelId: string;
  reasoning?: PiReasoningLevel;
}

export interface InferenceFallbackRecord {
  fromLevel: "routine" | "routine_default" | "role" | "bot";
  toLevel: "routine_default" | "role" | "bot" | "global";
  requestedProviderId: string;
  requestedModelId: string;
  reason: string;
}

export interface OutcomeThreadTurnModelView {
  providerId: string;
  modelId: string;
  reasoning: PiReasoningLevel;
  fallback?: InferenceFallbackRecord | null;
}

export interface InferenceProviderAuthMethodView {
  type: "api_key" | "oauth";
  label: string;
  subscription: boolean;
}

export interface InferenceProviderView {
  id: string;
  name: string;
  authMethods: InferenceProviderAuthMethodView[];
  connected: boolean;
  authType: "api_key" | "oauth" | null;
  authSource: string | null;
  custom: boolean;
  /** The mark to show, a file name in the provider icon set (docs/provider-icons.md). */
  icon?: string;
  /** External runtime supplying this provider (e.g. "pi" for built-in Pi Agent), not OutcomeGo itself. */
  poweredBy?: "pi";
  modelCount: number;
  modelStatus?: "ready" | "disconnected" | "unavailable";
  modelMessage?: string;
}

export interface InferenceModelView {
  providerId: string;
  modelId: string;
  name: string;
  reasoning: boolean;
  /** Empty for provider-managed reasoning with no effort selector. */
  reasoningLevels: PiReasoningLevel[];
  /** With no levels, off is a storage sentinel: inference omits effort, rather than disabling it. */
  defaultReasoningLevel: PiReasoningLevel;
  contextWindow: number;
  maxTokens: number;
  /** The provider's suggested default for when no model is saved. It is listed first. */
  recommended?: boolean;
}

export interface ServerSettingsView {
  inference: ServerInferenceSettings;
  providers: InferenceProviderView[];
  models: InferenceModelView[];
  modelProviderId: string;
}

export interface InferenceProviderAuthPromptView {
  id: string;
  type: "text" | "secret" | "select" | "manual_code";
  message: string;
  placeholder?: string;
  options?: Array<{ id: string; label: string; description?: string }>;
}

export interface InferenceProviderAuthLinkView {
  label: string;
  url: string;
}

export interface InferenceProviderAuthNoticeView {
  message: string;
  links?: InferenceProviderAuthLinkView[];
}

export interface InferenceProviderAuthSessionView {
  id: string;
  providerId: string;
  authType: "api_key" | "oauth";
  status: "running" | "waiting" | "connected" | "failed" | "cancelled";
  prompt: InferenceProviderAuthPromptView | null;
  authorizationUrl: string | null;
  deviceCode: {
    userCode: string;
    verificationUri: string;
    expiresInSeconds?: number;
  } | null;
  messages: string[];
  notices?: InferenceProviderAuthNoticeView[];
  error: string | null;
}

/** Outcome of one minimal request to a model, proving the connection works end to end. */
export type InferenceTestResult =
  | { ok: true; providerId: string; modelId: string; latencyMs: number }
  | { ok: false; providerId: string; modelId: string; error: string };

const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;

export const normalizeInferenceProviderId = (value: string): string => {
  const providerId = value.trim().toLowerCase();
  if (!PROVIDER_ID.test(providerId)) throw new Error(`Invalid inference provider: ${value}`);
  return providerId;
};

export const normalizeInferenceModelId = (value: string): string => {
  const modelId = value.trim();
  if (!modelId || /[\r\n\0]/.test(modelId)) throw new Error(`Invalid inference model: ${value}`);
  return modelId;
};

export const normalizePiReasoningLevel = (value: unknown): PiReasoningLevel => {
  if (typeof value !== "string" || !(PI_REASONING_LEVELS as readonly string[]).includes(value)) {
    throw new Error(`Invalid inference reasoning level: ${String(value)}`);
  }
  return value as PiReasoningLevel;
};

export const normalizeContextWindowLimit = (value: unknown): number | undefined => {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = typeof value === "string" ? Number(value.trim()) : value;
  if (
    typeof parsed !== "number" ||
    !Number.isSafeInteger(parsed) ||
    parsed < MIN_CONTEXT_WINDOW_LIMIT
  ) {
    throw new Error(
      `Invalid context window limit: ${String(value)}. Must be an integer >= ${MIN_CONTEXT_WINDOW_LIMIT}.`
    );
  }
  return parsed;
};

export const normalizeCompactionThresholdPercent = (value: unknown): number | undefined => {
  if (value === undefined || value === null || value === "") return undefined;
  const parsed = typeof value === "string" ? Number(value.trim()) : value;
  if (
    typeof parsed !== "number" ||
    !Number.isSafeInteger(parsed) ||
    parsed < MIN_COMPACTION_THRESHOLD_PERCENT ||
    parsed > MAX_COMPACTION_THRESHOLD_PERCENT
  ) {
    throw new Error(
      `Invalid compaction threshold percent: ${String(value)}. Must be an integer between ${MIN_COMPACTION_THRESHOLD_PERCENT} and ${MAX_COMPACTION_THRESHOLD_PERCENT}.`
    );
  }
  return parsed;
};

export interface ServerInferenceContextOptions {
  contextWindowLimit?: unknown;
  compactionThresholdPercent?: unknown;
}

export const serverInferenceSettings = (
  providerId: string,
  modelId: string,
  reasoning: unknown,
  options?: ServerInferenceContextOptions
): ServerInferenceSettings => {
  const contextWindowLimit = normalizeContextWindowLimit(options?.contextWindowLimit);
  const compactionThresholdPercent = normalizeCompactionThresholdPercent(
    options?.compactionThresholdPercent
  );
  return {
    ...piModelRef(providerId, modelId),
    reasoning: normalizePiReasoningLevel(reasoning),
    ...(contextWindowLimit !== undefined ? { contextWindowLimit } : {}),
    ...(compactionThresholdPercent !== undefined ? { compactionThresholdPercent } : {}),
  };
};

export const defaultServerInferenceSettings = (
  providerId = DEFAULT_PI_INFERENCE_PROVIDER,
  reasoning: unknown = DEFAULT_PI_REASONING_LEVEL,
  options?: ServerInferenceContextOptions
): ServerInferenceSettings => {
  const contextWindowLimit = normalizeContextWindowLimit(options?.contextWindowLimit);
  const compactionThresholdPercent = normalizeCompactionThresholdPercent(
    options?.compactionThresholdPercent
  );
  return {
    providerId: normalizeInferenceProviderId(providerId),
    modelId: "",
    reasoning: normalizePiReasoningLevel(reasoning),
    ...(contextWindowLimit !== undefined ? { contextWindowLimit } : {}),
    ...(compactionThresholdPercent !== undefined ? { compactionThresholdPercent } : {}),
  };
};

export const piModelRef = (providerId: string, modelId: string): PiModelRef => ({
  providerId: normalizeInferenceProviderId(providerId),
  modelId: normalizeInferenceModelId(modelId),
});

export const formatPiModelRef = (model: PiModelRef): string =>
  `${model.providerId}/${model.modelId}`;

/** Parses a provider-qualified `provider/model` reference. */
export const parsePiModelRef = (value: string): PiModelRef => {
  const normalized = normalizeInferenceModelId(value);
  const separator = normalized.indexOf("/");
  if (separator <= 0) throw new Error(`A provider-qualified inference model is required: ${value}`);
  return piModelRef(normalized.slice(0, separator), normalized.slice(separator + 1));
};
