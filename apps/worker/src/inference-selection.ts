import { randomUUID } from "node:crypto";
import {
  DEFAULT_RUNTIME_ENGINE,
  formatPiModelRef,
  HUB_INTERNAL_HEADERS,
  mapHubGatewayErrorCategory,
  parseHubWorkspacePolicyResponse,
  type CostBearerRef,
  type EnterpriseModelInvocationEnvelope,
  type InferenceFallbackRecord,
  type ModelCapabilitySlot,
  normalizePiReasoningLevel,
  type PiReasoningLevel,
  type RetryBudget,
  type RuntimeEngine,
  type ServerInferenceSettings,
} from "@outcomego/contracts";
import type { ComputerEnterprisePolicyEnvelope } from "@outcomego/contracts/service-protocol";

export interface ModelAvailabilityCheck {
  available: boolean;
  reason?: string;
}

export type ModelAvailabilityChecker = (
  candidate: ServerInferenceSettings
) => Promise<ModelAvailabilityCheck>;

export interface ResolveRunInferenceInput {
  parentRun?: {
    inferenceProvider: string | null;
    inferenceModel: string | null;
    inferenceReasoning: string | null;
  } | null;
  routineModel?: {
    inferenceProvider: string | null;
    inferenceModel: string | null;
    inferenceReasoning: string | null;
  } | null;
  routineDefaultModel?: {
    providerId?: string | null;
    modelId?: string | null;
    reasoning?: string | null;
  } | null;
  turnModel?: {
    providerId?: string | null;
    modelId?: string | null;
    reasoning?: string | null;
  } | null;
  botModel?: {
    inferenceProvider: string | null;
    inferenceModel: string | null;
    inferenceReasoning: string | null;
  } | null;
  globalInference: ServerInferenceSettings;
  checkAvailability: ModelAvailabilityChecker;
}

export interface ResolvedRunInference {
  settings: ServerInferenceSettings;
  fallback: InferenceFallbackRecord | null;
  source: "parent" | "routine" | "routine_default" | "role" | "bot" | "global";
}

export interface EnterpriseResolutionContext {
  spaceId: string;
  enterpriseId?: string | null;
  ownerUserId?: string | null;
  botId?: string | null;
  ownershipEpoch?: number;
  runId?: string | null;
  capability?: ModelCapabilitySlot;
  runtimeEngine?: RuntimeEngine;
  adapterId?: string | null;
  costBearer?: CostBearerRef | null;
  hubUrl?: string | null;
  hubGatewayUrl?: string | null;
  hubRouteHandle?: string | null;
  subagentType?: string | null;
  origin?: string | null;
  invocationId?: string;
}

export interface WorkerEnterprisePolicyEnvelope extends ComputerEnterprisePolicyEnvelope {
  invocationHandle?: string | null;
  invocationToken?: string | null;
  invocationId?: string | null;
}

export interface HubInvocationAuthorizationResult {
  invocationId: string;
  gatewayUrl: string;
  invocationHandle: string;
  invocationToken: string;
  expiresAt?: string | null;
  retryBudget?: RetryBudget;
}

export type HubInvocationAuthorizer = (
  envelope: EnterpriseModelInvocationEnvelope,
  options?: { signal?: AbortSignal }
) => Promise<HubInvocationAuthorizationResult>;

export interface EnterpriseHubResolutionOptions {
  authorizeInvocation?: HubInvocationAuthorizer;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface EnterpriseResolvedModelPlan {
  mode: "enterprise";
  capability: ModelCapabilitySlot;
  settings: ServerInferenceSettings;
  fallback: null;
  source: "enterprise_hub";
  invocationEnvelope: EnterpriseModelInvocationEnvelope;
  retryBudget: RetryBudget;
  enterprisePolicy: WorkerEnterprisePolicyEnvelope;
}

export interface PersonalResolvedModelPlan extends ResolvedRunInference {
  mode: "personal";
  retryBudget: RetryBudget;
}

export type ResolvedModelPlan = PersonalResolvedModelPlan | EnterpriseResolvedModelPlan;

export const HUB_MANAGED_PROVIDER_SENTINEL = "hub-managed" as const;

export const createEnterpriseRetryBudget = (attemptNo = 1): RetryBudget => ({
  retryOwner: "hub",
  attemptNo: Math.max(1, Math.trunc(attemptNo)),
  maxAttempts: 1,
  maxTransientRetries: 0,
  maxRelayHops: 0,
  allowPiInternalRetries: false,
  allowQueueReplay: false,
});

export const createPersonalRetryBudget = (attemptNo = 1): RetryBudget => ({
  retryOwner: "main_coordinator",
  attemptNo: Math.max(1, Math.trunc(attemptNo)),
  maxAttempts: 4,
  maxTransientRetries: 2,
  maxRelayHops: 3,
  allowPiInternalRetries: true,
  allowQueueReplay: false,
});

export const isEnterpriseWorkerSpace = (
  input?: {
    spaceMode?: string | null;
    spaceType?: string | null;
    enterpriseId?: string | null;
  } | null,
  env: NodeJS.ProcessEnv = process.env
): boolean => {
  if (input?.spaceMode === "enterprise" || input?.spaceType === "enterprise") return true;
  if (env.OUTCOMEGO_SERVER_KIND?.trim().toLowerCase() === "enterprise_employee_instance") {
    return true;
  }
  if (env.OUTCOMEGO_SPACE_MODE?.trim().toLowerCase() === "enterprise") {
    return true;
  }
  return false;
};

export const inferEnterpriseCapabilitySlot = (context: {
  capability?: ModelCapabilitySlot;
  subagentType?: string | null;
  origin?: string | null;
}): ModelCapabilitySlot => {
  if (context.capability) return context.capability;
  if (context.subagentType === "computerUse") return "automation";
  if (context.origin === "outcome_thread") return "planning";
  return "chat";
};

const safeReasoning = (raw: string | null | undefined, fallback: PiReasoningLevel): PiReasoningLevel => {
  if (!raw) return fallback;
  try {
    return normalizePiReasoningLevel(raw);
  } catch {
    return fallback;
  }
};

export interface ModelResolutionStrategy {
  readonly mode: "personal" | "enterprise";
  resolveRun(
    input: ResolveRunInferenceInput,
    context?: EnterpriseResolutionContext
  ): Promise<ResolvedModelPlan>;
  resolveUtility(
    input: {
      utilityModel?: {
        providerId?: string | null;
        modelId?: string | null;
        reasoning?: string | null;
      } | null;
      fallback: ServerInferenceSettings;
      checkAvailability: ModelAvailabilityChecker;
    },
    context?: EnterpriseResolutionContext
  ): Promise<
    | { mode: "personal"; settings: ServerInferenceSettings; retryBudget: RetryBudget }
    | EnterpriseResolvedModelPlan
  >;
  resolveVoiceNarration(
    input: {
      narrationModel?: string | null;
      utilityModel?: {
        providerId?: string | null;
        modelId?: string | null;
        reasoning?: string | null;
      } | null;
      fallback: ServerInferenceSettings;
      checkAvailability: ModelAvailabilityChecker;
    },
    context?: EnterpriseResolutionContext
  ): Promise<{
    modelRef: string;
    reasoning: PiReasoningLevel;
    enterprisePlan?: EnterpriseResolvedModelPlan;
  }>;
}

/**
 * Personal-space model resolution strategy preserving the exact legacy priority chain:
 * parent > routine > routine_default > role > bot > global.
 */
export class PersonalModelResolutionStrategy implements ModelResolutionStrategy {
  readonly mode = "personal" as const;

  async resolveRun(input: ResolveRunInferenceInput): Promise<PersonalResolvedModelPlan> {
    const resolved = await resolveRunInference(input);
    return {
      mode: "personal",
      ...resolved,
      retryBudget: createPersonalRetryBudget(),
    };
  }

  async resolveUtility(input: {
    utilityModel?: {
      providerId?: string | null;
      modelId?: string | null;
      reasoning?: string | null;
    } | null;
    fallback: ServerInferenceSettings;
    checkAvailability: ModelAvailabilityChecker;
  }): Promise<{ mode: "personal"; settings: ServerInferenceSettings; retryBudget: RetryBudget }> {
    const settings = await resolveUtilityInference(input);
    return {
      mode: "personal",
      settings,
      retryBudget: createPersonalRetryBudget(),
    };
  }

  async resolveVoiceNarration(input: {
    narrationModel?: string | null;
    utilityModel?: {
      providerId?: string | null;
      modelId?: string | null;
      reasoning?: string | null;
    } | null;
    fallback: ServerInferenceSettings;
    checkAvailability: ModelAvailabilityChecker;
  }): Promise<{ modelRef: string; reasoning: PiReasoningLevel }> {
    const explicit = input.narrationModel?.trim();
    if (explicit) {
      return { modelRef: explicit, reasoning: "off" };
    }
    const utility = await resolveUtilityInference({
      utilityModel: input.utilityModel,
      fallback: input.fallback,
      checkAvailability: input.checkAvailability,
    });
    return {
      modelRef: formatPiModelRef(utility),
      reasoning: "off",
    };
  }
}

export class EnterpriseHubAuthorizationError extends Error {
  readonly code: EnterpriseWorkerErrorCode;
  readonly status: number;

  constructor(code: EnterpriseWorkerErrorCode, message: string, status = 503) {
    super(`${code}: ${message}`);
    this.name = "EnterpriseHubAuthorizationError";
    this.code = code;
    this.status = status;
  }
}

const KNOWN_HUB_ERROR_CODES = new Set<string>([
  "budget_exhausted",
  "cost_bearer_unknown",
  "no_available_model",
  "capability_disabled",
  "auth_revoked",
  "owner_revoked",
  "ownership_stale",
  "hub_unreachable",
  "policy_unconfirmed",
  "paused_needs_verification",
  "rate_limited",
  "quota_exhausted",
  "account_quota_exhausted",
  "auth_invalid",
  "acp_admission_denied",
]);

const httpStatusForWorkerError = (code: EnterpriseWorkerErrorCode, fallbackStatus: number): number => {
  if (fallbackStatus >= 400) return fallbackStatus;
  switch (code) {
    case "budget_exhausted":
      return 402;
    case "rate_limited":
      return 429;
    case "owner_revoked":
    case "auth_invalid":
    case "auth_revoked":
    case "acp_admission_denied":
      return 403;
    default:
      return 503;
  }
};

const inferWorkerHubRuntimeType = (
  envelope: Pick<EnterpriseModelInvocationEnvelope, "runtimeEngine" | "capability">
): "pi" | "acp" | "media" | "system" => {
  if (envelope.runtimeEngine === "acp") return "acp";
  if (
    envelope.capability === "image_gen" ||
    envelope.capability === "image_edit" ||
    envelope.capability === "transcription" ||
    envelope.capability === "realtime_stt" ||
    envelope.capability === "realtime_tts" ||
    envelope.capability === "voice_narration"
  ) {
    return "media";
  }
  return "pi";
};

const classifyHubAuthorizationHttpError = (
  body: unknown,
  status: number
): { code: EnterpriseWorkerErrorCode; message: string; status: number } => {
  const record =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  const nested =
    record?.error && typeof record.error === "object" && !Array.isArray(record.error)
      ? (record.error as Record<string, unknown>)
      : record;
  const rawCode = typeof nested?.code === "string" ? nested.code.trim() : "";
  const rawDecision = typeof record?.decision === "string" ? record.decision.trim() : "";
  const rawReasonCode = typeof record?.reasonCode === "string" ? record.reasonCode.trim() : "";
  const message =
    typeof nested?.message === "string" && nested.message.trim()
      ? nested.message.trim()
      : rawReasonCode
        ? `Enterprise Hub model authorization denied (${rawReasonCode})`
        : `Enterprise Hub model authorization failed with HTTP ${status}`;
  if (KNOWN_HUB_ERROR_CODES.has(rawCode.toLowerCase())) {
    const code = rawCode.toLowerCase() as EnterpriseWorkerErrorCode;
    return { code, message, status: httpStatusForWorkerError(code, status) };
  }
  if (rawDecision || rawReasonCode || rawCode) {
    const mapped = mapHubGatewayErrorCategory({
      decision: rawDecision || null,
      reasonCode: rawReasonCode || null,
      errorCode: rawCode || null,
      httpStatus: status,
    });
    const code = (
      KNOWN_HUB_ERROR_CODES.has(mapped) ? mapped : "policy_unconfirmed"
    ) as EnterpriseWorkerErrorCode;
    return { code, message, status: httpStatusForWorkerError(code, status) };
  }
  if (status >= 502 && status <= 504) {
    return { code: "hub_unreachable", message, status: 503 };
  }
  const mapped = mapHubGatewayErrorCategory({ httpStatus: status });
  const code = (
    KNOWN_HUB_ERROR_CODES.has(mapped) ? mapped : "policy_unconfirmed"
  ) as EnterpriseWorkerErrorCode;
  return { code, message, status: httpStatusForWorkerError(code, status) };
};

/**
 * Calls Hub 003 `POST /api/v1/models/authorize-invocation` to obtain a short-lived
 * controlled execution lease and budget reservation before dispatching an enterprise turn.
 * Strictly fail-closed on network/HTTP/schema errors.
 */
export async function authorizeEnterpriseInvocationWithHub(
  envelope: EnterpriseModelInvocationEnvelope,
  options: {
    env?: NodeJS.ProcessEnv;
    hubUrl?: string | null;
    hubInstanceToken?: string | null;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {}
): Promise<HubInvocationAuthorizationResult> {
  const env = options.env ?? process.env;
  const rawHubUrl = (options.hubUrl ?? env.OUTCOMEGO_HUB_URL ?? "").trim().replace(/\/+$/, "");
  if (!rawHubUrl) {
    throw new EnterpriseHubAuthorizationError(
      "hub_unreachable",
      "OUTCOMEGO_HUB_URL is not configured for enterprise turn authorization.",
      503
    );
  }
  const token = (options.hubInstanceToken ?? env.OUTCOMEGO_HUB_INSTANCE_TOKEN ?? "").trim();
  const instanceId = (env.OUTCOMEGO_INSTANCE_ID ?? "").trim();
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const enterpriseId = envelope.costBearer?.enterpriseId || envelope.spaceId;
  const ownershipEpoch = envelope.botId
    ? Math.max(1, Math.trunc(envelope.ownershipEpoch || 1))
    : null;

  let response: Response;
  try {
    response = await fetchImpl(`${rawHubUrl}/api/v1/models/authorize-invocation`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { [HUB_INTERNAL_HEADERS.internalToken]: token } : {}),
        ...(enterpriseId ? { [HUB_INTERNAL_HEADERS.enterpriseId]: enterpriseId } : {}),
        ...(instanceId ? { [HUB_INTERNAL_HEADERS.instanceId]: instanceId } : {}),
        ...(envelope.ownerUserId ? { [HUB_INTERNAL_HEADERS.memberId]: envelope.ownerUserId } : {}),
      },
      body: JSON.stringify({
        invocationId: envelope.invocationId,
        enterpriseId,
        spaceId: envelope.spaceId,
        memberId: envelope.ownerUserId,
        ownerUserId: envelope.ownerUserId,
        botId: envelope.botId,
        ownershipEpoch,
        taskId: envelope.runId,
        delegationId: envelope.costBearer?.delegationId ?? null,
        capabilitySlot: envelope.capability,
        runtimeType: inferWorkerHubRuntimeType(envelope),
        acpRuntimeId: envelope.adapterId ?? null,
        acpModelSourceMode: envelope.runtimeEngine === "acp" ? "hub_managed" : null,
        costBearer: {
          enterpriseId,
          departmentId: envelope.costBearer?.departmentId ?? null,
          projectId: envelope.costBearer?.projectId ?? null,
          memberId: envelope.ownerUserId,
          delegationId: envelope.costBearer?.delegationId ?? null,
          verified: true,
        },
        sideEffectPending: envelope.sideEffectPending,
        cancelled: false,
      }),
      signal: options.signal ?? AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new EnterpriseHubAuthorizationError(
      "hub_unreachable",
      error instanceof Error ? error.message : "Failed to reach Enterprise Hub authorization endpoint",
      503
    );
  }

  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const classified = classifyHubAuthorizationHttpError(body, response.status);
    throw new EnterpriseHubAuthorizationError(classified.code, classified.message, classified.status);
  }

  const record =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  if (record?.allowed === false) {
    const classified = classifyHubAuthorizationHttpError(record, 200);
    throw new EnterpriseHubAuthorizationError(classified.code, classified.message, classified.status);
  }

  const invocationHandle =
    typeof record?.executionLeaseId === "string" && record.executionLeaseId.trim()
      ? record.executionLeaseId.trim()
      : null;
  const gatewayUrl =
    typeof record?.gatewayUrl === "string" && record.gatewayUrl.trim()
      ? record.gatewayUrl.trim().replace(/\/+$/, "")
      : `${rawHubUrl}/api/v1/models/gateway`;
  const invocationToken = invocationHandle ?? "";
  if (!invocationHandle || !invocationToken) {
    throw new EnterpriseHubAuthorizationError(
      "policy_unconfirmed",
      "Enterprise Hub returned an incomplete execution lease.",
      503
    );
  }

  return {
    invocationId:
      typeof record?.invocationId === "string" && record.invocationId.trim()
        ? record.invocationId.trim()
        : envelope.invocationId,
    gatewayUrl,
    invocationHandle,
    invocationToken,
    expiresAt: typeof record?.expiresAt === "string" ? record.expiresAt : null,
    retryBudget:
      record?.retryBudget && typeof record.retryBudget === "object" && !Array.isArray(record.retryBudget)
        ? (record.retryBudget as RetryBudget)
        : envelope.retryBudget,
  };
}

/**
 * Queries Hub 003 `GET /api/v1/models/workspace-policy` to confirm enterprise image generation
 * capabilities for `resolveTurnImageGeneration`. Strictly Fail-Closed on outage or missing config.
 */
export async function fetchEnterpriseWorkspaceImagePolicy(options: {
  enterpriseId?: string | null;
  ownerUserId?: string | null;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
} = {}): Promise<{
  policyConfirmed: boolean;
  enabledCapabilities: string[];
  maxCallsPerTurn?: number | null;
}> {
  const env = options.env ?? process.env;
  const rawHubUrl = (env.OUTCOMEGO_HUB_URL ?? "").trim().replace(/\/+$/, "");
  const enterpriseId = (options.enterpriseId ?? env.OUTCOMEGO_ENTERPRISE_ID ?? "").trim();
  if (!rawHubUrl || !enterpriseId) {
    return { policyConfirmed: false, enabledCapabilities: [] };
  }
  const token = (env.OUTCOMEGO_HUB_INSTANCE_TOKEN ?? "").trim();
  const instanceId = (env.OUTCOMEGO_INSTANCE_ID ?? "").trim();
  const ownerUserId =
    (options.ownerUserId ?? env.OUTCOMEGO_ENTERPRISE_OWNER_USER_ID ?? env.OUTCOMEGO_OWNER_USER_ID ?? "").trim();
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(`${rawHubUrl}/api/v1/models/workspace-policy`, {
      method: "GET",
      headers: {
        "content-type": "application/json",
        ...(token ? { [HUB_INTERNAL_HEADERS.internalToken]: token } : {}),
        [HUB_INTERNAL_HEADERS.enterpriseId]: enterpriseId,
        ...(instanceId ? { [HUB_INTERNAL_HEADERS.instanceId]: instanceId } : {}),
        ...(ownerUserId ? { [HUB_INTERNAL_HEADERS.memberId]: ownerUserId } : {}),
      },
      signal: options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 5_000),
    });
    if (!response.ok) {
      return { policyConfirmed: false, enabledCapabilities: [] };
    }
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || body.policyConfirmed === false) {
      return { policyConfirmed: false, enabledCapabilities: [] };
    }
    const parsed = parseHubWorkspacePolicyResponse(body);
    const maxCallsPerTurn =
      typeof body.maxCallsPerTurn === "number" && Number.isInteger(body.maxCallsPerTurn)
        ? body.maxCallsPerTurn
        : null;
    return {
      policyConfirmed: true,
      enabledCapabilities: parsed.enabledCapabilities,
      ...(maxCallsPerTurn !== null ? { maxCallsPerTurn } : {}),
    };
  } catch {
    return { policyConfirmed: false, enabledCapabilities: [] };
  }
}

/**
 * Enterprise-space Hub 003 model resolution strategy.
 * Completely ignores all local/personal model fields (`Bot`, `Routine`, `FeatureSettings`,
 * `VoiceSettings.narrationModel`, `globalInference`), dynamically authorizes each invocation
 * against Hub 003 (Fail-Closed when unavailable), and emits only a logical capability slot,
 * `EnterpriseModelInvocationEnvelope`, and Hub-owned `RetryBudget`.
 */
export class EnterpriseHubModelResolutionStrategy implements ModelResolutionStrategy {
  readonly mode = "enterprise" as const;

  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly options: EnterpriseHubResolutionOptions = {}
  ) {}

  async resolveRun(
    _input: ResolveRunInferenceInput,
    context?: EnterpriseResolutionContext
  ): Promise<EnterpriseResolvedModelPlan> {
    const capability = inferEnterpriseCapabilitySlot({
      capability: context?.capability,
      subagentType: context?.subagentType,
      origin: context?.origin,
    });
    return this.buildPlan(capability, context, "medium");
  }

  async resolveUtility(
    _input: {
      utilityModel?: {
        providerId?: string | null;
        modelId?: string | null;
        reasoning?: string | null;
      } | null;
      fallback: ServerInferenceSettings;
      checkAvailability: ModelAvailabilityChecker;
    },
    context?: EnterpriseResolutionContext
  ): Promise<EnterpriseResolvedModelPlan> {
    const capability = context?.capability ?? "background";
    return this.buildPlan(capability, context, "off");
  }

  async resolveVoiceNarration(
    _input: {
      narrationModel?: string | null;
      utilityModel?: {
        providerId?: string | null;
        modelId?: string | null;
        reasoning?: string | null;
      } | null;
      fallback: ServerInferenceSettings;
      checkAvailability: ModelAvailabilityChecker;
    },
    context?: EnterpriseResolutionContext
  ): Promise<{
    modelRef: string;
    reasoning: PiReasoningLevel;
    enterprisePlan: EnterpriseResolvedModelPlan;
  }> {
    // Strictly ignore VoiceSettings.narrationModel and FeatureSettings.utilityModel in enterprise spaces.
    const enterprisePlan = await this.buildPlan("background", context, "off");
    return {
      modelRef: formatPiModelRef(enterprisePlan.settings),
      reasoning: "off",
      enterprisePlan,
    };
  }

  private async buildPlan(
    capability: ModelCapabilitySlot,
    context: EnterpriseResolutionContext | undefined,
    reasoning: PiReasoningLevel
  ): Promise<EnterpriseResolvedModelPlan> {
    const baseRetryBudget = createEnterpriseRetryBudget(1);
    const spaceId =
      context?.spaceId?.trim() ||
      context?.enterpriseId?.trim() ||
      this.env.OUTCOMEGO_ENTERPRISE_ID?.trim() ||
      "enterprise";
    const enterpriseId =
      context?.enterpriseId?.trim() || this.env.OUTCOMEGO_ENTERPRISE_ID?.trim() || spaceId;
    const ownerUserId =
      context?.ownerUserId?.trim() ||
      this.env.OUTCOMEGO_ENTERPRISE_OWNER_USER_ID?.trim() ||
      this.env.OUTCOMEGO_OWNER_USER_ID?.trim() ||
      "unknown";
    const ownershipEpoch =
      typeof context?.ownershipEpoch === "number" && Number.isFinite(context.ownershipEpoch)
        ? Math.max(0, Math.trunc(context.ownershipEpoch))
        : context?.botId
          ? 1
          : 0;
    const runtimeEngine: RuntimeEngine = context?.runtimeEngine ?? DEFAULT_RUNTIME_ENGINE;
    const costBearer: CostBearerRef = context?.costBearer ?? { enterpriseId };

    const baseEnvelope: EnterpriseModelInvocationEnvelope = {
      invocationId: context?.invocationId ?? randomUUID(),
      spaceMode: "enterprise",
      spaceId,
      ownerUserId,
      botId: context?.botId ?? null,
      ownershipEpoch,
      runId: context?.runId ?? null,
      capability,
      runtimeEngine,
      adapterId: context?.adapterId ?? null,
      costBearer,
      sideEffectPending: false,
      retryBudget: baseRetryBudget,
      modelSourceMode: "hub_managed",
    };

    const configuredHubUrl = (context?.hubUrl ?? this.env.OUTCOMEGO_HUB_URL ?? "").trim();
    const staticGatewayUrl = (context?.hubGatewayUrl ?? this.env.OUTCOMEGO_HUB_GATEWAY_URL ?? "").trim();
    const staticRouteHandle = (context?.hubRouteHandle ?? this.env.OUTCOMEGO_HUB_ROUTE_HANDLE ?? "").trim();

    let authorized: HubInvocationAuthorizationResult;
    if (this.options.authorizeInvocation) {
      authorized = await this.options.authorizeInvocation(baseEnvelope);
    } else if (configuredHubUrl && !context?.hubRouteHandle?.trim()) {
      authorized = await authorizeEnterpriseInvocationWithHub(baseEnvelope, {
        env: this.env,
        hubUrl: configuredHubUrl,
        fetchImpl: this.options.fetchImpl,
        timeoutMs: this.options.timeoutMs,
      });
    } else if (staticGatewayUrl && staticRouteHandle) {
      authorized = {
        invocationId: baseEnvelope.invocationId,
        gatewayUrl: staticGatewayUrl,
        invocationHandle: staticRouteHandle,
        invocationToken: staticRouteHandle,
        retryBudget: baseRetryBudget,
      };
    } else {
      throw new EnterpriseHubAuthorizationError(
        "hub_unreachable",
        "Enterprise Hub 003 authorization URL or route handle is not configured; refusing to execute turn.",
        503
      );
    }

    const retryBudget = authorized.retryBudget ?? baseRetryBudget;
    const invocationEnvelope: EnterpriseModelInvocationEnvelope = {
      ...baseEnvelope,
      invocationId: authorized.invocationId,
      retryBudget,
    };

    const enterprisePolicy: WorkerEnterprisePolicyEnvelope = {
      spaceMode: "enterprise",
      spaceId,
      enterpriseId,
      ownerUserId,
      ownershipEpoch,
      modelSourceMode: "hub_managed",
      hubGatewayUrl: authorized.gatewayUrl,
      hubRouteHandle: authorized.invocationHandle,
      invocationHandle: authorized.invocationHandle,
      invocationToken: authorized.invocationToken,
      invocationId: authorized.invocationId,
      runtimeEngine,
      acpAdapterId: context?.adapterId ?? null,
      hardBudgetGuard: true,
      costBearer,
    };

    return {
      mode: "enterprise",
      capability,
      settings: {
        providerId: HUB_MANAGED_PROVIDER_SENTINEL,
        modelId: capability,
        reasoning,
      },
      fallback: null,
      source: "enterprise_hub",
      invocationEnvelope,
      retryBudget,
      enterprisePolicy,
    };
  }
}

export function selectModelResolutionStrategy(
  input?: {
    spaceMode?: string | null;
    spaceType?: string | null;
    enterpriseId?: string | null;
  } | null,
  env: NodeJS.ProcessEnv = process.env,
  options: EnterpriseHubResolutionOptions = {}
): ModelResolutionStrategy {
  return isEnterpriseWorkerSpace(input, env)
    ? new EnterpriseHubModelResolutionStrategy(env, options)
    : new PersonalModelResolutionStrategy();
}

export const NON_QUEUE_RETRYABLE_ENTERPRISE_ERRORS = [
  "budget_exhausted",
  "cost_bearer_unknown",
  "no_available_model",
  "capability_disabled",
  "auth_revoked",
  "owner_revoked",
  "ownership_stale",
  "hub_unreachable",
  "policy_unconfirmed",
  "paused_needs_verification",
  "rate_limited",
  "quota_exhausted",
  "account_quota_exhausted",
  "auth_invalid",
  "acp_admission_denied",
] as const;

export type EnterpriseWorkerErrorCode = (typeof NON_QUEUE_RETRYABLE_ENTERPRISE_ERRORS)[number];

export interface EnterpriseRunErrorDisposition {
  nonRetryableByQueue: boolean;
  code: EnterpriseWorkerErrorCode | null;
  runStatus: "cancelled" | "interrupted";
  pauseReasonCode: string | null;
  needsVerification: boolean;
  sanitizedMessage: string;
}

const ENTERPRISE_ERROR_PATTERNS: Array<{
  code: EnterpriseWorkerErrorCode;
  pattern: RegExp;
  runStatus: "cancelled" | "interrupted";
  needsVerification?: boolean;
  sanitizedMessage: string;
}> = [
  {
    code: "paused_needs_verification",
    pattern: /paused_needs_verification|external_side_effect_pending|side_effect_pending/i,
    runStatus: "interrupted",
    needsVerification: true,
    sanitizedMessage: "Run paused pending owner verification of external side effects.",
  },
  {
    code: "budget_exhausted",
    pattern: /budget_exhausted|enterprise_budget_exhausted|project_budget_exhausted|hard_budget_exceeded/i,
    runStatus: "interrupted",
    sanitizedMessage: "Run paused because the enterprise model budget limit was reached.",
  },
  {
    code: "cost_bearer_unknown",
    pattern: /cost_bearer_unknown|unknown_cost_bearer|missing_cost_bearer/i,
    runStatus: "interrupted",
    sanitizedMessage: "Run paused because the enterprise cost bearer could not be verified.",
  },
  {
    code: "no_available_model",
    pattern: /no_available_model|no_enterprise_model|no available model/i,
    runStatus: "interrupted",
    sanitizedMessage: "Run paused because no authorized enterprise model is currently available.",
  },
  {
    code: "capability_disabled",
    pattern: /capability_disabled|capability_not_authorized|enterprise_model_managed_by_hub/i,
    runStatus: "interrupted",
    sanitizedMessage: "Run paused because the requested capability is disabled by enterprise policy.",
  },
  {
    code: "ownership_stale",
    pattern: /ownership_stale|ownership_epoch_mismatch|bot_transferred|bot_handover/i,
    runStatus: "cancelled",
    sanitizedMessage: "Run cancelled because bot ownership changed.",
  },
  {
    code: "auth_revoked",
    pattern: /auth_revoked|owner_revoked|session_revoked|token_revoked|user_suspended/i,
    runStatus: "cancelled",
    sanitizedMessage: "Run cancelled because enterprise authorization was revoked.",
  },
  {
    code: "hub_unreachable",
    pattern: /hub_unreachable|hub_unavailable|failed to reach hub|hub gateway/i,
    runStatus: "interrupted",
    sanitizedMessage: "Run paused safely because OutcomeGo Hub is currently unreachable.",
  },
  {
    code: "policy_unconfirmed",
    pattern: /policy_unconfirmed|policy_expired|enterprise_policy_missing/i,
    runStatus: "interrupted",
    sanitizedMessage: "Run paused safely because enterprise model policy could not be confirmed.",
  },
  {
    code: "account_quota_exhausted",
    pattern: /account_quota_exhausted|quota_exhausted|insufficient[_\s-]?quota|\b402\b/i,
    runStatus: "interrupted",
    sanitizedMessage: "Run paused because model quota is exhausted.",
  },
  {
    code: "rate_limited",
    pattern: /rate[_\s-]?limit(?:ed)?|too many requests|\b429\b/i,
    runStatus: "interrupted",
    sanitizedMessage: "Run paused due to model rate limiting.",
  },
  {
    code: "auth_invalid",
    pattern: /auth_invalid|invalid[_\s-]?api[_\s-]?key|\b401\b/i,
    runStatus: "interrupted",
    sanitizedMessage: "Run paused because model authorization is invalid.",
  },
];

/**
 * Determines whether a model/gateway failure must stop pg-boss queue replay and automation retry
 * storms, placing the run safely into paused/verification or cancelled state.
 */
export function classifyEnterpriseRunError(
  error: unknown,
  completion?: {
    pauseReason?: string;
    needsVerification?: boolean;
    budgetAction?: "allow" | "pause";
  } | null
): EnterpriseRunErrorDisposition {
  if (completion?.needsVerification) {
    return {
      nonRetryableByQueue: true,
      code: "paused_needs_verification",
      runStatus: "interrupted",
      pauseReasonCode: completion.pauseReason ?? "paused_needs_verification",
      needsVerification: true,
      sanitizedMessage: "Run paused pending owner verification of external side effects.",
    };
  }
  if (completion?.budgetAction === "pause") {
    return {
      nonRetryableByQueue: true,
      code: "budget_exhausted",
      runStatus: "interrupted",
      pauseReasonCode: completion.pauseReason ?? "budget_exhausted",
      needsVerification: false,
      sanitizedMessage: "Run paused because the enterprise model budget limit was reached.",
    };
  }

  const rawCode =
    error && typeof error === "object"
      ? String(
          (error as { code?: unknown; category?: unknown; details?: { hubErrorCode?: unknown } })
            .details?.hubErrorCode ??
            (error as { category?: unknown }).category ??
            (error as { code?: unknown }).code ??
            ""
        )
      : "";
  const rawMessage = error instanceof Error ? error.message : String(error ?? "");
  const combined = `${completion?.pauseReason ?? ""} ${rawCode} ${rawMessage}`.trim();

  for (const rule of ENTERPRISE_ERROR_PATTERNS) {
    if (rule.pattern.test(combined)) {
      return {
        nonRetryableByQueue: true,
        code: rule.code,
        runStatus: rule.runStatus,
        pauseReasonCode: completion?.pauseReason ?? rule.code,
        needsVerification: rule.needsVerification === true,
        sanitizedMessage: rule.sanitizedMessage,
      };
    }
  }

  return {
    nonRetryableByQueue: false,
    code: null,
    runStatus: "interrupted",
    pauseReasonCode: completion?.pauseReason ?? null,
    needsVerification: false,
    sanitizedMessage: rawMessage || "Run interrupted",
  };
}

/**
 * Resolves the effective model for a run in priority order (personal space):
 * subagent parent > per-routine override > global routine default > role turn override > bot model > global inference.
 * Falls back down the chain if a configured model is unavailable.
 */
export async function resolveRunInference(
  input: ResolveRunInferenceInput
): Promise<ResolvedRunInference> {
  const {
    parentRun,
    routineModel,
    routineDefaultModel,
    turnModel,
    botModel,
    globalInference,
    checkAvailability,
  } = input;
  if (parentRun?.inferenceProvider && parentRun.inferenceModel) {
    return {
      settings: {
        providerId: parentRun.inferenceProvider,
        modelId: parentRun.inferenceModel,
        reasoning: safeReasoning(parentRun.inferenceReasoning, globalInference.reasoning),
      },
      fallback: null,
      source: "parent",
    };
  }

  const candidates: Array<{
    level: "routine" | "routine_default" | "role" | "bot";
    settings: ServerInferenceSettings;
  }> = [];

  if (routineModel?.inferenceProvider && routineModel.inferenceModel) {
    candidates.push({
      level: "routine",
      settings: {
        providerId: routineModel.inferenceProvider,
        modelId: routineModel.inferenceModel,
        reasoning: safeReasoning(routineModel.inferenceReasoning, globalInference.reasoning),
      },
    });
  }
  if (routineDefaultModel?.providerId && routineDefaultModel.modelId) {
    candidates.push({
      level: "routine_default",
      settings: {
        providerId: routineDefaultModel.providerId,
        modelId: routineDefaultModel.modelId,
        reasoning: safeReasoning(routineDefaultModel.reasoning, globalInference.reasoning),
      },
    });
  }
  if (turnModel?.providerId && turnModel.modelId) {
    candidates.push({
      level: "role",
      settings: {
        providerId: turnModel.providerId,
        modelId: turnModel.modelId,
        reasoning: safeReasoning(turnModel.reasoning, globalInference.reasoning),
      },
    });
  }
  if (botModel?.inferenceProvider && botModel.inferenceModel) {
    candidates.push({
      level: "bot",
      settings: {
        providerId: botModel.inferenceProvider,
        modelId: botModel.inferenceModel,
        reasoning: safeReasoning(botModel.inferenceReasoning, globalInference.reasoning),
      },
    });
  }

  let firstFailure: {
    level: "routine" | "routine_default" | "role" | "bot";
    providerId: string;
    modelId: string;
    reason: string;
  } | null = null;

  for (const candidate of candidates) {
    const check = await checkAvailability(candidate.settings);
    if (check.available) {
      return {
        settings: candidate.settings,
        fallback: firstFailure
          ? {
              fromLevel: firstFailure.level,
              toLevel: candidate.level === "routine" ? "routine_default" : candidate.level,
              requestedProviderId: firstFailure.providerId,
              requestedModelId: firstFailure.modelId,
              reason: firstFailure.reason,
            }
          : null,
        source: candidate.level,
      };
    }
    firstFailure ??= {
      level: candidate.level,
      providerId: candidate.settings.providerId,
      modelId: candidate.settings.modelId,
      reason: check.reason ?? `Model ${formatPiModelRef(candidate.settings)} is unavailable`,
    };
  }

  return {
    settings: globalInference,
    fallback: firstFailure
      ? {
          fromLevel: firstFailure.level,
          toLevel: "global",
          requestedProviderId: firstFailure.providerId,
          requestedModelId: firstFailure.modelId,
          reason: firstFailure.reason,
        }
      : null,
    source: "global",
  };
}

/**
 * Resolves the model for background utility inference (memory extraction, voice narration, digests).
 * Uses the configured `utilityModel` when available, otherwise falls back to `fallback`.
 */
export async function resolveUtilityInference(input: {
  utilityModel?: {
    providerId?: string | null;
    modelId?: string | null;
    reasoning?: string | null;
  } | null;
  fallback: ServerInferenceSettings;
  checkAvailability: ModelAvailabilityChecker;
}): Promise<ServerInferenceSettings> {
  const { utilityModel, fallback, checkAvailability } = input;
  if (!utilityModel?.providerId || !utilityModel.modelId) return fallback;
  const candidate: ServerInferenceSettings = {
    providerId: utilityModel.providerId,
    modelId: utilityModel.modelId,
    reasoning: safeReasoning(utilityModel.reasoning, fallback.reasoning),
  };
  const check = await checkAvailability(candidate);
  return check.available ? candidate : fallback;
}

/** Checks model availability against the computer's /health/authenticated?model=... endpoint. */
export async function checkComputerModelAvailable(
  computerUrl: string,
  controlToken: string,
  candidate: ServerInferenceSettings,
  fetchImpl: typeof fetch = fetch
): Promise<ModelAvailabilityCheck> {
  try {
    const url = `${computerUrl}/health/authenticated?model=${encodeURIComponent(formatPiModelRef(candidate))}`;
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { authorization: `Bearer ${controlToken}` },
      signal: AbortSignal.timeout(5_000),
    });
    const body = (await response.json().catch(() => null)) as {
      error?: unknown;
      inference?: { ready?: unknown; authenticated?: unknown; error?: unknown };
    } | null;
    if (response.status >= 400 && response.status < 500) {
      return {
        available: false,
        reason: typeof body?.error === "string" ? body.error : `Model check failed (${response.status})`,
      };
    }
    if (response.status >= 500 && typeof body?.error === "string") {
      return { available: false, reason: body.error };
    }
    if (body?.inference) {
      if (body.inference.ready === false || body.inference.authenticated === false) {
        const provider = candidate.providerId;
        const reason =
          typeof body.inference.error === "string"
            ? body.inference.error
            : `Provider ${provider} is not authenticated or model is unavailable`;
        return { available: false, reason };
      }
      return { available: true };
    }
    return { available: true };
  } catch {
    // Transient network error reaching computer; let turn dispatch handle connectivity normally.
    return { available: true };
  }
}
