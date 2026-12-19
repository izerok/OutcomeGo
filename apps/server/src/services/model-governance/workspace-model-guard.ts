import {
  ApiError,
  ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR,
  stripDisallowedTemplateFields,
  type BotView,
  type FeatureSettingsView,
  type ServerSettingsView,
  type UpdateFeatureSettingsInput,
  type VoiceSessionRouteSummary,
  type VoiceSettingsView,
} from "@outcomego/contracts";
import type { TaskConfiguration } from "@outcomego/contracts/task-configuration";
import { getServerSpaceConfig } from "../../space-mode";

/** External agent bridges and bring-your-own-model-key plugins blocked by default in enterprise spaces. */
export const ENTERPRISE_DEFAULT_BLOCKED_PLUGINS: ReadonlySet<string> = new Set([
  "codex-host",
  "dsh-web",
  "t3-code",
  "x-search",
]);

export const isEnterpriseModelManaged = (
  env: NodeJS.ProcessEnv = process.env
): boolean => getServerSpaceConfig(env).spaceKind === "enterprise";

export const enterpriseModelManagedError = (
  message = "Models, providers, and credentials are centrally managed by your enterprise Hub.",
  details?: Record<string, unknown>
): ApiError =>
  new ApiError(403, ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR, message, {
    spaceMode: "enterprise",
    ...(details ?? {}),
  });

/** Rejects model/provider/credential mutations in enterprise workspaces with 403 `enterprise_model_managed_by_hub`. */
export const assertModelConfigWritable = (
  surface?: string,
  env: NodeJS.ProcessEnv = process.env
): void => {
  if (!isEnterpriseModelManaged(env)) return;
  throw enterpriseModelManagedError(
    undefined,
    surface ? { surface } : undefined
  );
};

/**
 * In enterprise mode, allows non-model feature flags (`outcomesEnabled`, `streamBotReplies`,
 * `environmentNote`, `taskPolicy`, role bot IDs) while rejecting any model override field.
 */
export const assertFeatureSettingsWritable = (
  input: UpdateFeatureSettingsInput,
  env: NodeJS.ProcessEnv = process.env
): void => {
  if (!isEnterpriseModelManaged(env)) return;
  const attemptedFields: string[] = [];
  if (input.plannerModel !== undefined) attemptedFields.push("plannerModel");
  if (input.reviewerModel !== undefined) attemptedFields.push("reviewerModel");
  if (input.utilityModel !== undefined) attemptedFields.push("utilityModel");
  if (input.routineModel !== undefined) attemptedFields.push("routineModel");
  if (attemptedFields.length > 0) {
    throw enterpriseModelManagedError(
      "Model overrides in feature settings are managed by your enterprise Hub.",
      { surface: "feature_settings", fields: attemptedFields }
    );
  }
};

/** Strips model override fields from `FeatureSettingsView` in enterprise mode. */
export const sanitizeFeatureSettingsView = (
  view: FeatureSettingsView,
  env: NodeJS.ProcessEnv = process.env
): FeatureSettingsView => {
  if (!isEnterpriseModelManaged(env)) return view;
  const {
    plannerModel: _planner,
    reviewerModel: _reviewer,
    utilityModel: _utility,
    routineModel: _routine,
    ...rest
  } = view;
  return rest;
};

/** Returns a zero-provider, zero-model, zero-credential `ServerSettingsView` in enterprise mode. */
export const sanitizeServerSettingsView = (
  view?: ServerSettingsView | null,
  env: NodeJS.ProcessEnv = process.env
): ServerSettingsView => {
  if (!isEnterpriseModelManaged(env) && view) return view;
  return {
    inference: {
      providerId: "hub-managed",
      modelId: "",
      reasoning: "medium",
    },
    providers: [],
    models: [],
    modelProviderId: "",
  };
};

/** Strips or replaces underlying inference provider/model fields in root settings views in enterprise mode. */
export const sanitizeRootSettingsView = <T>(
  view: T,
  env: NodeJS.ProcessEnv = process.env
): T => {
  if (!isEnterpriseModelManaged(env) || !view || typeof view !== "object") return view;
  const record = { ...(view as Record<string, unknown>) };
  if (record.settings && typeof record.settings === "object" && !Array.isArray(record.settings)) {
    const settings = { ...(record.settings as Record<string, unknown>) };
    settings.inference = {
      providerId: "hub-managed",
      modelId: "",
      reasoning: "medium",
    };
    delete settings.agentDefaultModel;
    delete settings.computerUseModel;
    if (
      settings.accountScopes &&
      typeof settings.accountScopes === "object" &&
      !Array.isArray(settings.accountScopes)
    ) {
      const sanitizedScopes: Record<string, unknown> = {};
      for (const [scopeKey, scopeValue] of Object.entries(
        settings.accountScopes as Record<string, unknown>
      )) {
        if (scopeValue && typeof scopeValue === "object" && !Array.isArray(scopeValue)) {
          const {
            agentDefaultModel: _agentDefaultModel,
            computerUseModel: _computerUseModel,
            ...scopeRest
          } = scopeValue as Record<string, unknown>;
          sanitizedScopes[scopeKey] = scopeRest;
        } else {
          sanitizedScopes[scopeKey] = scopeValue;
        }
      }
      settings.accountScopes = sanitizedScopes;
    }
    record.settings = settings;
  } else if ("inference" in record) {
    record.inference = {
      providerId: "hub-managed",
      modelId: "",
      reasoning: "medium",
    };
    delete record.agentDefaultModel;
    delete record.computerUseModel;
  }
  return record as T;
};

/**
 * Rejects `executorProfiles` writes in enterprise mode while still permitting non-model
 * task settings such as `graphicalAvailable` or `disabledToolIdentifiers`.
 */
export const assertTaskSettingsWritable = (
  input: unknown,
  env: NodeJS.ProcessEnv = process.env
): void => {
  if (!isEnterpriseModelManaged(env)) return;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw enterpriseModelManagedError("Task executor profiles are managed by your enterprise Hub.", {
      surface: "task_settings",
    });
  }
  const value = input as Record<string, unknown>;
  const hasExecutorProfiles =
    Array.isArray(value.executorProfiles) && value.executorProfiles.length > 0;
  const hasDefaultProfile = value.defaultExecutorProfile !== undefined;
  const hasNonModelField =
    value.graphicalAvailable !== undefined || value.disabledToolIdentifiers !== undefined;
  if (hasExecutorProfiles || hasDefaultProfile || (!hasNonModelField && "executorProfiles" in value)) {
    throw enterpriseModelManagedError("Task executor profiles are managed by your enterprise Hub.", {
      surface: "task_settings",
    });
  }
};

export const sanitizeTaskConfigurationView = (
  config: TaskConfiguration,
  env: NodeJS.ProcessEnv = process.env
): TaskConfiguration => {
  if (!isEnterpriseModelManaged(env)) return config;
  const { defaultExecutorProfile: _defaultProfile, ...rest } = config;
  return {
    ...rest,
    executorProfiles: [],
  };
};

/** Strips `model`, `effectiveModel`, and `inferenceFallback` from `BotView` in enterprise mode. */
export const sanitizeBotView = (
  view: BotView,
  env: NodeJS.ProcessEnv = process.env
): BotView => {
  if (!isEnterpriseModelManaged(env)) return view;
  const {
    model: _model,
    effectiveModel: _effectiveModel,
    inferenceFallback: _fallback,
    ...rest
  } = view;
  return rest;
};

/** Strips `model` and raw inference columns from a routine view or list of routine views in enterprise mode. */
export const sanitizeRoutineView = <T>(
  value: T,
  env: NodeJS.ProcessEnv = process.env
): T => {
  if (!isEnterpriseModelManaged(env) || !value || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeRoutineView(item, env)) as unknown as T;
  }
  const record = { ...(value as Record<string, unknown>) };
  delete record.model;
  delete record.inferenceProvider;
  delete record.inferenceModel;
  delete record.inferenceReasoning;
  return record as T;
};

/** Strips `model` from `OutcomeThreadTurnView` in enterprise mode. */
export const sanitizeOutcomeThreadTurnView = <T extends Record<string, unknown>>(
  view: T,
  env: NodeJS.ProcessEnv = process.env
): T => {
  if (!isEnterpriseModelManaged(env)) return view;
  if (!("model" in view)) return view;
  const { model: _model, ...rest } = view;
  return rest as T;
};

/** Strips provider/model fields from `VoiceSessionView.routeSummary` in enterprise mode. */
export const sanitizeVoiceSessionRouteSummary = (
  summary: VoiceSessionRouteSummary | Record<string, unknown> | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
  forceEnterprise = false
): Record<string, unknown> | undefined => {
  if (!summary || typeof summary !== "object") return undefined;
  if (!forceEnterprise && !isEnterpriseModelManaged(env)) return summary as Record<string, unknown>;
  const {
    sttKind: _sttKind,
    sttModel: _sttModel,
    ttsKind: _ttsKind,
    ttsModel: _ttsModel,
    ...rest
  } = summary as Record<string, unknown>;
  return {
    ...rest,
    localOnly: false,
  };
};

/** Strips `defaultProvider` and provider/model fields from `VoiceSettingsView` in enterprise mode. */
export const sanitizeEnterpriseVoiceSettingsView = (
  view: VoiceSettingsView
): VoiceSettingsView => {
  const {
    defaultProvider: _defaultProvider,
    effectiveRoute: _effectiveRoute,
    ...rest
  } = view;
  return {
    ...rest,
    providers: {
      volcengine: { configured: false, stt: false, tts: false, baseUrl: null },
      deepgram: { configured: false, stt: false, tts: false, baseUrl: null },
    },
    sttModel: "",
    ttsModel: "",
    voice: "",
    language: "",
    narrationModel: "",
    routing: null,
    workspaceScope: "enterprise",
  } as unknown as VoiceSettingsView;
};

/** Strips disallowed model/credential/budget fields from template payloads in enterprise mode. */
export const sanitizeEnterpriseTemplatePayload = <T extends Record<string, unknown>>(
  raw: T,
  env: NodeJS.ProcessEnv = process.env
): { sanitized: Record<string, unknown>; strippedFields: string[] } => {
  if (!isEnterpriseModelManaged(env)) {
    return { sanitized: raw, strippedFields: [] };
  }
  return stripDisallowedTemplateFields(raw);
};

const csvSet = (raw: string | undefined): Set<string> =>
  new Set(
    (raw ?? "")
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean)
  );

const csvList = (raw: string | undefined): string[] =>
  (raw ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

/** Blocks non-admitted external agent bridge plugins and BYO-model-key plugins in enterprise mode. */
export const assertEnterprisePluginAllowed = (
  pluginKey: string,
  env: NodeJS.ProcessEnv = process.env
): void => {
  if (!isEnterpriseModelManaged(env)) return;
  const normalized = pluginKey.trim().toLowerCase();
  if (!normalized) return;
  const allowed = csvSet(env.OUTCOMEGO_ENTERPRISE_ALLOWED_PLUGINS);
  if (ENTERPRISE_DEFAULT_BLOCKED_PLUGINS.has(normalized) && !allowed.has(normalized)) {
    throw enterpriseModelManagedError(
      `Plugin '${pluginKey}' is not admitted in this enterprise workspace.`,
      { surface: "plugin_admission", reason: "enterprise_plugin_blocked", pluginKey }
    );
  }
};

/** Blocks unadmitted custom MCP servers in enterprise mode. */
export const assertEnterpriseCustomMcpAllowed = (
  env: NodeJS.ProcessEnv = process.env
): void => {
  if (!isEnterpriseModelManaged(env)) return;
  if (env.OUTCOMEGO_ENTERPRISE_ALLOW_CUSTOM_MCP === "true") return;
  throw enterpriseModelManagedError(
    "Unadmitted custom MCP servers are blocked in enterprise workspaces.",
    { surface: "plugin_custom_mcp", reason: "enterprise_custom_mcp_blocked" }
  );
};

const isAllowedPluginSourceUrl = (candidate: string, prefix: string): boolean => {
  let candidateUrl: URL;
  let prefixUrl: URL;
  try {
    candidateUrl = new URL(candidate);
    prefixUrl = new URL(prefix);
  } catch {
    return false;
  }
  if (candidateUrl.origin !== prefixUrl.origin) {
    return false;
  }
  const prefixPath = prefixUrl.pathname.replace(/\/+$/, "");
  if (!prefixPath) {
    return true;
  }
  const candidatePath = candidateUrl.pathname.replace(/\/+$/, "");
  return candidatePath === prefixPath || candidateUrl.pathname.startsWith(`${prefixPath}/`);
};

/** Blocks unadmitted plugin sources / draft imports in enterprise mode unless allowlisted. */
export const assertEnterprisePluginSourceAllowed = (
  sourceUrl?: string | null,
  env: NodeJS.ProcessEnv = process.env
): void => {
  if (!isEnterpriseModelManaged(env)) return;
  const allowedPrefixes = csvList(env.OUTCOMEGO_ENTERPRISE_ALLOWED_PLUGIN_SOURCES);
  const candidate = sourceUrl?.trim() ?? "";
  if (candidate && allowedPrefixes.some((prefix) => isAllowedPluginSourceUrl(candidate, prefix))) {
    return;
  }
  throw enterpriseModelManagedError(
    "Unadmitted custom plugin sources and packages are blocked in enterprise workspaces.",
    {
      surface: "plugin_source",
      reason: "enterprise_plugin_source_blocked",
      ...(candidate ? { sourceUrl: candidate } : {}),
    }
  );
};
