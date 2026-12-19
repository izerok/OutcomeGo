import {
  type AddInferenceProviderResult,
  ApiError,
  CUSTOM_PROVIDER_APIS,
  type CustomProviderApi,
  customProviderIdFromName,
  findInferenceProviderPreset,
  INFERENCE_PROVIDER_PRESETS,
  type InferenceProviderAuthSessionView,
  type InferenceTestResult,
  presetProviderId,
  serverInferenceSettings,
  type ServerInferenceSettings,
  type ServerSettingsView,
} from "@outcomego/contracts";
import type { AgentDataStore } from "@outcomego/messaging";
import { COMPUTER_API_PATHS } from "@outcomego/contracts/service-protocol";
import { parseTaskConfiguration } from "@outcomego/contracts/task-configuration";
import {
  assertModelConfigWritable,
  assertTaskSettingsWritable,
  isEnterpriseModelManaged,
  sanitizeRootSettingsView,
  sanitizeServerSettingsView,
  sanitizeTaskConfigurationView,
} from "./model-governance";
import { serviceEffect } from "./service-utils";
const CONNECTION_CHECK_TIMEOUT_MS = 60_000;

const parseInferenceInput = (input: unknown): ServerInferenceSettings => {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ApiError(400, "invalid_inference_settings", "Inference settings are required");
  }
  const value = input as Record<string, unknown>;
  if (typeof value.providerId !== "string" || typeof value.modelId !== "string") {
    throw new ApiError(
      400,
      "invalid_inference_settings",
      "providerId, modelId, and reasoning are required"
    );
  }
  try {
    return serverInferenceSettings(value.providerId, value.modelId, value.reasoning, {
      contextWindowLimit: value.contextWindowLimit,
      compactionThresholdPercent: value.compactionThresholdPercent,
    });
  } catch (error) {
    throw new ApiError(
      400,
      "invalid_inference_settings",
      error instanceof Error ? error.message : String(error)
    );
  }
};

export class SettingsService {
  constructor(
    private readonly agentData: AgentDataStore,
    private readonly computerJson: <T = { ok: true }>(path: string, init: RequestInit) => Promise<T>
  ) {}
  rootSettings = () =>
    serviceEffect(async () => sanitizeRootSettingsView(await this.agentData.loadRootSettingsForClient()));

  taskSettings = () =>
    serviceEffect(async () => sanitizeTaskConfigurationView(await this.agentData.loadTaskConfiguration()));

  updateTaskSettings = (input: unknown) =>
    serviceEffect(async () => {
      assertTaskSettingsWritable(input);
      let configuration;
      try {
        configuration = parseTaskConfiguration(input);
      } catch (error) {
        throw new ApiError(400, "invalid_task_settings", (error as Error).message);
      }
      if (isEnterpriseModelManaged()) {
        const sanitized = sanitizeTaskConfigurationView(configuration);
        return sanitizeTaskConfigurationView(await this.agentData.writeTaskConfiguration(sanitized));
      }
      for (const profile of configuration.executorProfiles)
        await this.computerJson("/v1/inference/settings/verify", {
          method: "POST",
          body: JSON.stringify(profile),
        });
      return this.agentData.writeTaskConfiguration(configuration);
    });

  serverSettings = (providerId?: string) =>
    serviceEffect(async (): Promise<ServerSettingsView> => {
      if (isEnterpriseModelManaged()) {
        return sanitizeServerSettingsView();
      }
      const inference = await this.agentData.loadInferenceSettings({ allowUnconfigured: true });
      const selectedProvider = providerId ?? inference.providerId;
      const query = new URLSearchParams({ provider: selectedProvider });
      const catalog = await this.computerJson<
        Pick<ServerSettingsView, "providers" | "models" | "modelProviderId">
      >(`/v1/inference/providers?${query}`, { method: "GET" });
      return { inference, ...catalog };
    });

  updateInferenceSettings = (input: unknown) =>
    serviceEffect(async (): Promise<ServerInferenceSettings> => {
      assertModelConfigWritable("inference_settings");
      const settings = parseInferenceInput(input);
      await this.computerJson(COMPUTER_API_PATHS.inferenceSettingsVerify, {
        method: "POST",
        body: JSON.stringify(settings),
      });
      return this.agentData.writeInferenceSettings(settings);
    });

  /** Sends one tiny request to the model, so a sign-in is proven rather than assumed. */
  testInference = (input: unknown) =>
    serviceEffect(async (): Promise<InferenceTestResult> => {
      assertModelConfigWritable("inference_test");
      // No body, or an empty one, tests the saved model.
      const empty =
        input === null ||
        input === undefined ||
        (typeof input === "object" && Object.keys(input).length === 0);
      const settings = empty
        ? await this.agentData.loadInferenceSettings({ allowUnconfigured: true })
        : parseInferenceInput(input);
      if (!settings.modelId) {
        throw new ApiError(409, "inference_not_configured", "Choose a model before testing it.");
      }
      const { providerId, modelId } = settings;
      const startedAt = performance.now();
      try {
        await this.computerJson(COMPUTER_API_PATHS.inferenceSettingsVerify, {
          method: "POST",
          body: JSON.stringify(settings),
        });
        await this.computerJson(COMPUTER_API_PATHS.inference, {
          method: "POST",
          body: JSON.stringify({
            kind: "connection-check",
            instructions:
              "You are checking that a model connection works. Follow the request exactly.",
            prompt: "Reply with the single word OK.",
            timeoutMs: CONNECTION_CHECK_TIMEOUT_MS,
            model: `${providerId}/${modelId}`,
            reasoning: settings.reasoning,
          }),
          signal: AbortSignal.timeout(CONNECTION_CHECK_TIMEOUT_MS + 15_000),
        });
        return {
          ok: true,
          providerId,
          modelId,
          latencyMs: Math.round(performance.now() - startedAt),
        };
      } catch (error) {
        return {
          ok: false,
          providerId,
          modelId,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    });

  startInferenceProviderAuth = (providerId: string, authType: "api_key" | "oauth") =>
    serviceEffect(() => {
      assertModelConfigWritable("inference_provider_auth");
      return this.computerJson<InferenceProviderAuthSessionView>(
        `/v1/inference/providers/${encodeURIComponent(providerId)}/auth-sessions`,
        { method: "POST", body: JSON.stringify({ authType }) }
      );
    });

  inferenceProviderAuthSession = (sessionId: string) =>
    serviceEffect(() => {
      assertModelConfigWritable("inference_provider_auth");
      return this.computerJson<InferenceProviderAuthSessionView>(
        `/v1/inference/auth-sessions/${encodeURIComponent(sessionId)}`,
        { method: "GET" }
      );
    });

  respondToInferenceProviderAuth = (sessionId: string, promptId: string, value: string) =>
    serviceEffect(() => {
      assertModelConfigWritable("inference_provider_auth");
      return this.computerJson<InferenceProviderAuthSessionView>(
        `/v1/inference/auth-sessions/${encodeURIComponent(sessionId)}/respond`,
        { method: "POST", body: JSON.stringify({ promptId, value }) }
      );
    });

  cancelInferenceProviderAuth = (sessionId: string) =>
    serviceEffect(() => {
      assertModelConfigWritable("inference_provider_auth");
      return this.computerJson(`/v1/inference/auth-sessions/${encodeURIComponent(sessionId)}`, {
        method: "DELETE",
      });
    });

  inferenceProviderPresets = () =>
    serviceEffect(async () => (isEnterpriseModelManaged() ? [] : INFERENCE_PROVIDER_PRESETS));

  addInferenceProvider = (input: unknown) =>
    serviceEffect(async (): Promise<AddInferenceProviderResult> => {
      assertModelConfigWritable("inference_custom_provider");
      const value = (typeof input === "object" && input !== null ? input : {}) as Record<
        string,
        unknown
      >;
      const api = value.api;
      if (!(CUSTOM_PROVIDER_APIS as readonly unknown[]).includes(api))
        throw new ApiError(400, "invalid_provider_api", "Choose OpenAI Chat, OpenAI Responses or Anthropic Messages");
      const preset = findInferenceProviderPreset(
        typeof value.presetId === "string" ? value.presetId : undefined
      );
      if (typeof value.presetId === "string" && !preset)
        throw new ApiError(400, "unknown_provider_preset", "That provider preset does not exist");
      const name = typeof value.name === "string" ? value.name.trim() : "";
      let id: string;
      try {
        id = preset
          ? presetProviderId(preset, api as CustomProviderApi)
          : customProviderIdFromName(name);
      } catch (cause) {
        throw new ApiError(400, "invalid_provider_name", cause instanceof Error ? cause.message : String(cause));
      }
      try {
        return await this.computerJson<AddInferenceProviderResult>(
          COMPUTER_API_PATHS.inferenceCustomProviders,
          {
            method: "POST",
            body: JSON.stringify({
              id,
              name,
              baseUrl: value.baseUrl,
              api,
              noAuth: value.noAuth === true,
              ...(preset?.catalog ? { catalog: preset.catalog } : {}),
              ...(preset ? { icon: preset.icon } : {}),
              createOnly: true,
            }),
          }
        );
      } catch (cause) {
        throw new ApiError(400, "invalid_provider", cause instanceof Error ? cause.message : String(cause));
      }
    });

  removeInferenceProvider = (providerId: string) =>
    serviceEffect(() => {
      assertModelConfigWritable("inference_custom_provider");
      return this.computerJson(COMPUTER_API_PATHS.inferenceCustomProvider(providerId), {
        method: "DELETE",
      });
    });

  disconnectInferenceProvider = (providerId: string) =>
    serviceEffect(() => {
      assertModelConfigWritable("inference_provider_disconnect");
      return this.computerJson(`/v1/inference/providers/${encodeURIComponent(providerId)}`, {
        method: "DELETE",
      });
    });

  updateSidebarPreferences = (input: unknown) =>
    serviceEffect(async () => sanitizeRootSettingsView(await this.agentData.writeSidebarPreferences(input)));

  activeAgent = () => serviceEffect(() => this.agentData.loadActiveAgentId());

  setActiveAgent = (activeAgentId: string) =>
    serviceEffect(async () => {
      await this.agentData.writeActiveAgentId(activeAgentId);
      return { activeAgentId };
    });
}
