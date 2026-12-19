import {
  ApiError,
  type InferenceModelSelection,
  type ModelCapabilitySlot,
} from "@outcomego/contracts";
import type { ComputerInferenceRequest, ComputerInferenceResponse } from "@outcomego/contracts/service-protocol";
import { COMPUTER_API_PATHS } from "@outcomego/contracts/service-protocol";
import type { AgentDataStore } from "@outcomego/messaging";
import { getServerSpaceConfig } from "../space-mode";
import {
  createHubModelClientIfEnterprise,
  isEnterpriseModelManaged,
  type WorkspaceModelGovernanceService,
} from "./model-governance";

export type OutcomeInference = (input: Pick<ComputerInferenceRequest, "kind" | "instructions" | "prompt">,
  signal?: AbortSignal) => Promise<ComputerInferenceResponse>;

const capabilityForOutcomeKind = (kind: string): ModelCapabilitySlot => {
  const normalized = kind.toLowerCase();
  if (normalized.includes("review")) {
    return "review";
  }
  if (normalized.includes("plan")) {
    return "planning";
  }
  return "background";
};

export function outcomeInference(
  agentData: Pick<AgentDataStore, "loadInferenceSettings">,
  computerJson: <T>(path: string, init: RequestInit) => Promise<T>,
  loadUtilityModel?: () => Promise<InferenceModelSelection | null>,
  governance?: Pick<
    WorkspaceModelGovernanceService,
    "isEnterprise" | "authorizeEnterpriseCapability" | "hubClient" | "usageMeter" | "spaceConfig"
  >
): OutcomeInference {
  const invoke = (
    input: Pick<ComputerInferenceRequest, "kind" | "instructions" | "prompt">,
    model: string,
    reasoning: string,
    signal?: AbortSignal
  ) =>
    computerJson<ComputerInferenceResponse>(COMPUTER_API_PATHS.inference, {
      method: "POST",
      body: JSON.stringify({ ...input, timeoutMs: 60_000, model, reasoning }),
      signal: AbortSignal.any([AbortSignal.timeout(75_000), ...(signal ? [signal] : [])]),
    });

  return async (input, signal) => {
    if (governance?.isEnterprise() || isEnterpriseModelManaged()) {
      // Enterprise mode ignores personal plannerModel/reviewerModel/utilityModel and global models.json;
      // route strictly through Hub 003 capability routing and fail closed if Hub is unreachable.
      const config = governance?.spaceConfig() ?? getServerSpaceConfig();
      const hubClient = governance?.hubClient() ?? createHubModelClientIfEnterprise();
      if (!hubClient || !config.enterpriseId) {
        throw new ApiError(
          503,
          "policy_unconfirmed",
          "Enterprise Hub model routing is unconfigured; refusing to fall back to personal models."
        );
      }
      const capability = capabilityForOutcomeKind(input.kind);
      const invocationId = crypto.randomUUID();
      const ownerUserId = config.enterpriseOwnerUserId ?? "enterprise_owner";
      const auth = governance
        ? await governance.authorizeEnterpriseCapability({
            capability,
            invocationId,
            ownerUserId,
            signal,
          })
        : await hubClient.authorizeInvocation(
            {
              invocationId,
              spaceMode: "enterprise",
              spaceId: config.enterpriseId,
              ownerUserId,
              botId: null,
              ownershipEpoch: 0,
              runId: null,
              capability,
              runtimeEngine: "pi",
              costBearer: { enterpriseId: config.enterpriseId },
              sideEffectPending: false,
              retryBudget: {
                retryOwner: "hub",
                attemptNo: 1,
                maxAttempts: 1,
                allowPiInternalRetries: false,
                allowQueueReplay: false,
              },
              modelSourceMode: "hub_managed",
            },
            { signal }
          );
      const result = await hubClient.executeAuthorizedInference(
        auth,
        { ...input, timeoutMs: 60_000 },
        signal
      );
      if (governance?.usageMeter) {
        const usageStatus =
          result.usage?.status === "known"
            ? "known"
            : result.usage?.status === "not_applicable"
              ? "not_applicable"
              : "unknown";
        await governance.usageMeter.recordUsage({
          invocationId: auth.invocationId,
          spaceMode: "enterprise",
          spaceId: config.enterpriseId,
          ownerUserId,
          botId: null,
          ownershipEpoch: 0,
          runId: null,
          capability,
          runtimeEngine: "pi",
          usageStatus,
          inputTokens: usageStatus === "known" ? (result.usage?.inputTokens ?? null) : null,
          cachedInputTokens:
            usageStatus === "known" ? (result.usage?.cachedInputTokens ?? null) : null,
          outputTokens: usageStatus === "known" ? (result.usage?.outputTokens ?? null) : null,
          reasoningTokens: usageStatus === "known" ? (result.usage?.reasoningTokens ?? null) : null,
          costBearer: { enterpriseId: config.enterpriseId },
          sideEffectPending: false,
          occurredAt: new Date().toISOString(),
        }).catch(() => undefined);
        void governance.usageMeter.flushPendingReportsToHub(20).catch(() => undefined);
      }
      return { text: result.text };
    }

    const recordPersonalUsage = async (
      response: ComputerInferenceResponse,
      fallbackProviderId: string,
      fallbackModelId: string
    ) => {
      if (!governance?.usageMeter) return;
      const usageStatus =
        response.usage?.status === "known"
          ? "known"
          : response.usage?.status === "not_applicable"
            ? "not_applicable"
            : "unknown";
      const providerId = response.providerId?.trim() || fallbackProviderId || null;
      const modelId = response.modelId?.trim() || fallbackModelId || null;
      await governance.usageMeter
        .recordUsage({
          invocationId: crypto.randomUUID(),
          spaceMode: "personal",
          spaceId: "personal",
          ownerUserId: "local-owner",
          botId: null,
          ownershipEpoch: 0,
          runId: null,
          capability: capabilityForOutcomeKind(input.kind),
          runtimeEngine: "pi",
          providerId,
          modelId,
          taskType: "other",
          usageStatus,
          inputTokens: usageStatus === "known" ? (response.usage?.inputTokens ?? null) : null,
          cachedInputTokens:
            usageStatus === "known" ? (response.usage?.cachedInputTokens ?? null) : null,
          outputTokens: usageStatus === "known" ? (response.usage?.outputTokens ?? null) : null,
          reasoningTokens:
            usageStatus === "known" ? (response.usage?.reasoningTokens ?? null) : null,
          costBearer: null,
          sideEffectPending: false,
          occurredAt: new Date().toISOString(),
        })
        .catch(() => undefined);
    };

    const [globalSettings, utilityModel] = await Promise.all([
      agentData.loadInferenceSettings(),
      loadUtilityModel ? loadUtilityModel().catch(() => null) : Promise.resolve(null),
    ]);
    if (utilityModel?.providerId && utilityModel.modelId) {
      const utilityRef = `${utilityModel.providerId}/${utilityModel.modelId}`;
      const globalRef = `${globalSettings.providerId}/${globalSettings.modelId}`;
      const utilityReasoning = utilityModel.reasoning ?? globalSettings.reasoning;
      try {
        const response = await invoke(input, utilityRef, utilityReasoning, signal);
        await recordPersonalUsage(response, utilityModel.providerId, utilityModel.modelId);
        return response;
      } catch (error) {
        if (signal?.aborted || utilityRef === globalRef) throw error;
        // Utility model may have expired auth or become unavailable; fall back to global inference.
      }
    }
    const response = await invoke(
      input,
      `${globalSettings.providerId}/${globalSettings.modelId}`,
      globalSettings.reasoning,
      signal
    );
    await recordPersonalUsage(response, globalSettings.providerId, globalSettings.modelId);
    return response;
  };
}
