import { randomUUID } from "node:crypto";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR,
  HUB_INTERNAL_HEADERS,
  mapHubGatewayErrorCategory,
  type ModelCapabilitySlot,
  type RetryBudget,
  type UsageStatus,
} from "@outcomego/contracts";
import type { ComputerEnterprisePolicyEnvelope } from "@outcomego/contracts/service-protocol";
import {
  AccountPool,
  DEFAULT_QUOTA_EXHAUSTED_COOLDOWN_MS,
  DEFAULT_RATE_LIMIT_COOLDOWN_MS,
  type AccountSlot,
} from "./account-pool";
import { classifyModelError, ModelGatewayError } from "./inference-error";
import type { ImageMimeType, ImageResult } from "./image-generation/response";

export type SpaceMode = "personal" | "enterprise";

export type GatewayFetch = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>;

export interface ModelExecutionGatewayOptions {
  accountPool?: AccountPool;
  fetchImpl?: GatewayFetch;
  env?: NodeJS.ProcessEnv;
}

export interface EnterpriseHubRoute {
  gatewayUrl: string;
  routeHandle: string;
  invocationToken: string;
  invocationId?: string | null;
  spaceId: string;
  ownerUserId: string | null;
  ownershipEpoch: number;
}

export type AcpMeteringMode = "exact" | "delayed" | "seat_based";

export interface AcpAdmissionPolicyEnvelope {
  adapterId: string;
  displayName?: string;
  allowedVersions?: readonly string[];
  modelSourceMode: "hub_managed" | "personal" | string;
  hubGatewayUrl?: string | null;
  hubRouteHandle?: string | null;
  invocationToken?: string | null;
  expiresAt?: string | null;
  policyConfirmed?: boolean;
  revoked?: boolean;
  meteringMode?: AcpMeteringMode;
  supportsUsageReporting?: boolean;
  seatBasedBilling?: boolean;
  hardBudgetEnforced?: boolean;
  requiresHardBudgetGuard?: boolean;
  allowUnderHardBudget?: boolean;
  requiresPersonalLogin?: boolean;
  usesPersonalApiKey?: boolean;
  directThirdPartyModel?: boolean;
  usesLocalModel?: boolean;
}

/**
 * Extended per-request enterprise policy envelope supporting dynamic Hub 003 invocation handles
 * and Spec 017.6 ACP admission metadata without altering shared package contracts.
 */
export interface ExtendedEnterprisePolicyEnvelope extends ComputerEnterprisePolicyEnvelope {
  invocationToken?: string | null;
  invocationId?: string | null;
  acpAdmission?: AcpAdmissionPolicyEnvelope | null;
}

export const HUB_MODELS_GATEWAY_PREFIX = "/api/v1/models/gateway" as const;

export const normalizeHubModelsGatewayUrl = (rawUrl: string): string => {
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (trimmed.endsWith(HUB_MODELS_GATEWAY_PREFIX)) return trimmed;
  return `${trimmed}${HUB_MODELS_GATEWAY_PREFIX}`;
};

export interface GatewayTextUsage {
  usageStatus: UsageStatus;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
}

export interface GatewayTextResult {
  invocationId: string;
  text: string;
  slot?: AccountSlot | null;
  usage: GatewayTextUsage;
}

export interface ExecuteTextRequest {
  invocationId?: string;
  kind?: string;
  capability: ModelCapabilitySlot;
  providerId?: string;
  modelId?: string;
  instructions: string;
  prompt: string;
  images?: ReadonlyArray<{ type: "image"; data: string; mimeType: string }>;
  maxTokens?: number;
  timeoutMs?: number;
  enterprisePolicy?: ExtendedEnterprisePolicyEnvelope | null;
  retryBudget?: RetryBudget | null;
  signal?: AbortSignal;
  requiresImageInput?: boolean;
  personalExecute: (slot: AccountSlot | null) => Promise<{
    text: string;
    usage?: Partial<GatewayTextUsage>;
  }>;
}

export interface ExecuteImageRequest {
  invocationId?: string;
  mode: "generate" | "edit";
  providerId?: string;
  modelId?: string;
  prompt: string;
  size?: string;
  images?: ReadonlyArray<{ bytes: Uint8Array; mimeType: ImageMimeType }>;
  enterprisePolicy?: ExtendedEnterprisePolicyEnvelope | null;
  retryBudget?: RetryBudget | null;
  signal?: AbortSignal;
  personalExecute: (slot: AccountSlot | null) => Promise<ImageResult>;
}

const optionalCount = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;

export const normalizeGatewayUsage = (
  raw: Record<string, unknown> | null | undefined
): GatewayTextUsage => {
  if (!raw) {
    return {
      usageStatus: "unknown",
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
    };
  }
  const inputTokens = optionalCount(raw.inputTokens ?? raw.input_tokens ?? raw.input);
  const cachedInputTokens = optionalCount(
    raw.cachedInputTokens ?? raw.cached_input_tokens ?? raw.cacheRead
  );
  const outputTokens = optionalCount(raw.outputTokens ?? raw.output_tokens ?? raw.output);
  const reasoningTokens = optionalCount(
    raw.reasoningTokens ?? raw.reasoning_tokens ?? raw.reasoning
  );
  const hasAny =
    inputTokens !== null ||
    cachedInputTokens !== null ||
    outputTokens !== null ||
    reasoningTokens !== null;
  const rawStatus = raw.usageStatus ?? raw.usage_status;
  const usageStatus: UsageStatus =
    rawStatus === "not_applicable"
      ? "not_applicable"
      : rawStatus === "known" && hasAny
        ? "known"
        : rawStatus === "unknown"
          ? "unknown"
          : hasAny
            ? "known"
            : "unknown";
  return {
    usageStatus,
    inputTokens: usageStatus === "known" ? inputTokens : null,
    cachedInputTokens: usageStatus === "known" ? cachedInputTokens : null,
    outputTokens: usageStatus === "known" ? outputTokens : null,
    reasoningTokens: usageStatus === "known" ? reasoningTokens : null,
  };
};

/**
 * Determines whether the computer runtime is operating in enterprise space mode.
 * Controlled by environment (`OUTCOMEGO_SERVER_KIND=enterprise_employee_instance` or
 * `OUTCOMEGO_SPACE_MODE=enterprise`) or an explicit per-request `enterprisePolicy`.
 */
export const isEnterpriseComputerMode = (
  policy?: ComputerEnterprisePolicyEnvelope | null,
  env: NodeJS.ProcessEnv = process.env
): boolean => {
  if (env.OUTCOMEGO_SERVER_KIND?.trim().toLowerCase() === "enterprise_employee_instance") {
    return true;
  }
  if (env.OUTCOMEGO_SPACE_MODE?.trim().toLowerCase() === "enterprise") {
    return true;
  }
  if (policy?.spaceMode === "enterprise" || policy?.modelSourceMode === "hub_managed") {
    return true;
  }
  return false;
};

const parseAcpAdmissionEnvelope = (value: unknown): AcpAdmissionPolicyEnvelope | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const adapterId = typeof record.adapterId === "string" ? record.adapterId.trim() : "";
  const rawMetering = record.meteringMode;
  const meteringMode: AcpMeteringMode | undefined =
    rawMetering === "exact" || rawMetering === "delayed" || rawMetering === "seat_based"
      ? rawMetering
      : record.seatBasedBilling === true
        ? "seat_based"
        : undefined;
  return {
    adapterId,
    ...(typeof record.displayName === "string" ? { displayName: record.displayName } : {}),
    ...(Array.isArray(record.allowedVersions)
      ? {
          allowedVersions: record.allowedVersions.filter(
            (item): item is string => typeof item === "string" && item.trim().length > 0
          ),
        }
      : {}),
    modelSourceMode:
      typeof record.modelSourceMode === "string" ? record.modelSourceMode.trim() : "personal",
    hubGatewayUrl:
      typeof record.hubGatewayUrl === "string"
        ? record.hubGatewayUrl
        : typeof record.gatewayUrl === "string"
          ? record.gatewayUrl
          : null,
    hubRouteHandle:
      typeof record.hubRouteHandle === "string"
        ? record.hubRouteHandle
        : typeof record.handle === "string"
          ? record.handle
          : null,
    invocationToken:
      typeof record.invocationToken === "string"
        ? record.invocationToken
        : typeof record.hubInvocationToken === "string"
          ? record.hubInvocationToken
          : null,
    expiresAt: typeof record.expiresAt === "string" ? record.expiresAt : null,
    ...(typeof record.policyConfirmed === "boolean"
      ? { policyConfirmed: record.policyConfirmed }
      : {}),
    ...(typeof record.revoked === "boolean" ? { revoked: record.revoked } : {}),
    ...(meteringMode ? { meteringMode } : {}),
    ...(typeof record.supportsUsageReporting === "boolean"
      ? { supportsUsageReporting: record.supportsUsageReporting }
      : {}),
    ...(typeof record.seatBasedBilling === "boolean"
      ? { seatBasedBilling: record.seatBasedBilling }
      : {}),
    ...(typeof record.hardBudgetEnforced === "boolean"
      ? { hardBudgetEnforced: record.hardBudgetEnforced }
      : {}),
    ...(typeof record.requiresHardBudgetGuard === "boolean"
      ? { requiresHardBudgetGuard: record.requiresHardBudgetGuard }
      : {}),
    ...(typeof record.allowUnderHardBudget === "boolean"
      ? { allowUnderHardBudget: record.allowUnderHardBudget }
      : {}),
    ...(typeof record.requiresPersonalLogin === "boolean"
      ? { requiresPersonalLogin: record.requiresPersonalLogin }
      : {}),
    ...(typeof record.usesPersonalApiKey === "boolean"
      ? { usesPersonalApiKey: record.usesPersonalApiKey }
      : {}),
    ...(typeof record.directThirdPartyModel === "boolean"
      ? { directThirdPartyModel: record.directThirdPartyModel }
      : {}),
    ...(typeof record.usesLocalModel === "boolean" ? { usesLocalModel: record.usesLocalModel } : {}),
  };
};

export const parseEnterprisePolicyEnvelope = (
  value: unknown
): ExtendedEnterprisePolicyEnvelope | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const spaceMode = record.spaceMode === "enterprise" ? "enterprise" : "personal";
  const modelSourceMode = record.modelSourceMode === "hub_managed" ? "hub_managed" : "personal";
  const spaceId = typeof record.spaceId === "string" ? record.spaceId.trim() : "";
  const acpAdmission = parseAcpAdmissionEnvelope(record.acpAdmission);
  return {
    spaceMode,
    spaceId,
    enterpriseId: typeof record.enterpriseId === "string" ? record.enterpriseId : null,
    ownerUserId: typeof record.ownerUserId === "string" ? record.ownerUserId : null,
    ownershipEpoch:
      typeof record.ownershipEpoch === "number" && Number.isFinite(record.ownershipEpoch)
        ? Math.trunc(record.ownershipEpoch)
        : undefined,
    modelSourceMode,
    hubGatewayUrl:
      typeof record.hubGatewayUrl === "string"
        ? record.hubGatewayUrl
        : typeof record.gatewayUrl === "string"
          ? record.gatewayUrl
          : null,
    hubRouteHandle:
      typeof record.hubRouteHandle === "string"
        ? record.hubRouteHandle
        : typeof record.handle === "string"
          ? record.handle
          : null,
    invocationToken:
      typeof record.invocationToken === "string"
        ? record.invocationToken
        : typeof record.hubInvocationToken === "string"
          ? record.hubInvocationToken
          : null,
    invocationId:
      typeof record.invocationId === "string"
        ? record.invocationId
        : typeof record.hubInvocationId === "string"
          ? record.hubInvocationId
          : null,
    runtimeEngine:
      record.runtimeEngine === "pi" || record.runtimeEngine === "acp"
        ? record.runtimeEngine
        : undefined,
    acpAdapterId: typeof record.acpAdapterId === "string" ? record.acpAdapterId : null,
    hardBudgetGuard: typeof record.hardBudgetGuard === "boolean" ? record.hardBudgetGuard : undefined,
    costBearer:
      record.costBearer && typeof record.costBearer === "object" && !Array.isArray(record.costBearer)
        ? (record.costBearer as ComputerEnterprisePolicyEnvelope["costBearer"])
        : null,
    ...(acpAdmission ? { acpAdmission } : {}),
  };
};

export const parseRetryBudget = (value: unknown): RetryBudget | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.retryOwner !== "hub" && record.retryOwner !== "main_coordinator") return null;
  return {
    retryOwner: record.retryOwner,
    attemptNo:
      typeof record.attemptNo === "number" && Number.isFinite(record.attemptNo)
        ? Math.max(1, Math.trunc(record.attemptNo))
        : 1,
    maxAttempts:
      typeof record.maxAttempts === "number" && Number.isFinite(record.maxAttempts)
        ? Math.max(1, Math.trunc(record.maxAttempts))
        : 1,
    ...(typeof record.maxTransientRetries === "number" && Number.isFinite(record.maxTransientRetries)
      ? { maxTransientRetries: Math.max(0, Math.trunc(record.maxTransientRetries)) }
      : {}),
    ...(typeof record.maxRelayHops === "number" && Number.isFinite(record.maxRelayHops)
      ? { maxRelayHops: Math.max(0, Math.trunc(record.maxRelayHops)) }
      : {}),
    ...(typeof record.retryAfterCapMs === "number" && Number.isFinite(record.retryAfterCapMs)
      ? { retryAfterCapMs: Math.max(0, Math.trunc(record.retryAfterCapMs)) }
      : {}),
    allowPiInternalRetries: record.allowPiInternalRetries === true,
    allowQueueReplay: record.allowQueueReplay === true,
  };
};

/**
 * Checks whether a `/v1/inference/*` or `/v1/image-generation/*` HTTP request must be blocked
 * in enterprise mode with `403 enterprise_model_managed_by_hub`.
 */
export function checkEnterpriseModelRouteGuard(
  method: string,
  pathname: string,
  env: NodeJS.ProcessEnv = process.env
): { status: 403; body: { code: typeof ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR; error: { code: typeof ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR; message: string } } } | null {
  if (!isEnterpriseComputerMode(null, env)) return null;
  const upper = method.toUpperCase();
  const isInferenceRoute = pathname === "/v1/inference" || pathname.startsWith("/v1/inference/");
  const isImageGenRoute =
    pathname === "/v1/image-generation" || pathname.startsWith("/v1/image-generation/");
  if (!isInferenceRoute && !isImageGenRoute) return null;

  const isAuthOrWriteOrTestRoute =
    upper !== "GET" ||
    pathname.includes("/auth-sessions") ||
    pathname.endsWith("/verify") ||
    pathname.endsWith("/test");

  if (!isAuthOrWriteOrTestRoute) return null;
  return {
    status: 403,
    body: {
      code: ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR,
      error: {
        code: ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR,
        message: "Enterprise space models and credentials are managed by OutcomeGo Hub.",
      },
    },
  };
}

/**
 * Unified model execution gateway covering inference, compaction, voice narration, and image generation.
 *
 * - Personal space: resolves accounts through `AccountPool` and local provider configuration.
 * - Enterprise space: never reads local `auth.json` / `models.json` / personal image settings;
 *   routes exclusively through Hub 003 short-lived route handles and fails closed with `hub_unreachable`.
 */
export class ModelExecutionGateway {
  readonly accountPool: AccountPool;
  private readonly fetchImpl: GatewayFetch;
  private readonly env: NodeJS.ProcessEnv;

  constructor(options: ModelExecutionGatewayOptions = {}) {
    this.accountPool = options.accountPool ?? new AccountPool();
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.env = options.env ?? process.env;
  }

  resolveSpaceMode(policy?: ComputerEnterprisePolicyEnvelope | null): SpaceMode {
    return isEnterpriseComputerMode(policy, this.env) ? "enterprise" : "personal";
  }

  isEnterpriseMode(policy?: ComputerEnterprisePolicyEnvelope | null): boolean {
    return this.resolveSpaceMode(policy) === "enterprise";
  }

  assertPersonalLocalConfigAllowed(policy?: ComputerEnterprisePolicyEnvelope | null): void {
    if (this.isEnterpriseMode(policy)) {
      throw new ModelGatewayError(
        "capability_disabled",
        "Enterprise space models are managed by OutcomeGo Hub; local model configuration is disabled.",
        { code: ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR, status: 403 }
      );
    }
  }

  resolveEnterpriseHubRoute(
    policy?: ExtendedEnterprisePolicyEnvelope | null
  ): EnterpriseHubRoute {
    const rawGatewayUrl =
      policy?.hubGatewayUrl?.trim() ||
      policy?.acpAdmission?.hubGatewayUrl?.trim() ||
      this.env.OUTCOMEGO_HUB_GATEWAY_URL?.trim() ||
      this.env.OUTCOMEGO_HUB_URL?.trim() ||
      "";
    const gatewayUrl = normalizeHubModelsGatewayUrl(rawGatewayUrl);
    const routeHandle = (
      policy?.hubRouteHandle?.trim() ||
      policy?.acpAdmission?.hubRouteHandle?.trim() ||
      this.env.OUTCOMEGO_HUB_ROUTE_HANDLE?.trim() ||
      ""
    ).trim();
    const invocationToken = (
      policy?.invocationToken?.trim() ||
      policy?.acpAdmission?.invocationToken?.trim() ||
      this.env.OUTCOMEGO_HUB_INVOCATION_TOKEN?.trim() ||
      routeHandle
    ).trim();
    if (!gatewayUrl || !routeHandle || !invocationToken) {
      throw new ModelGatewayError(
        "hub_unreachable",
        "OutcomeGo Hub 003 route handle or gateway URL is unavailable (Fail-Closed)."
      );
    }
    return {
      gatewayUrl,
      routeHandle,
      invocationToken,
      invocationId: policy?.invocationId?.trim() || null,
      spaceId: policy?.spaceId?.trim() || policy?.enterpriseId?.trim() || "enterprise",
      ownerUserId: policy?.ownerUserId ?? null,
      ownershipEpoch: policy?.ownershipEpoch ?? 1,
    };
  }

  /** Builds canonical Hub 003 / 003.1 gateway headers aligned with `HubModelClient`. */
  buildHubGatewayHeaders(
    route: EnterpriseHubRoute,
    options: {
      invocationId: string;
      capability: ModelCapabilitySlot;
      contentType?: string | null;
    }
  ): Record<string, string> {
    const internalToken = this.env.OUTCOMEGO_HUB_INSTANCE_TOKEN?.trim() || "";
    return {
      ...(options.contentType !== null
        ? { "content-type": options.contentType ?? "application/json" }
        : {}),
      authorization: `Bearer ${route.invocationToken}`,
      ...(internalToken ? { [HUB_INTERNAL_HEADERS.internalToken]: internalToken } : {}),
      [HUB_INTERNAL_HEADERS.executionLease]: route.routeHandle,
      [HUB_INTERNAL_HEADERS.capabilitySlot]: options.capability,
      [HUB_INTERNAL_HEADERS.invocationId]: options.invocationId,
      ...(route.spaceId ? { [HUB_INTERNAL_HEADERS.enterpriseId]: route.spaceId } : {}),
      ...(route.ownerUserId ? { [HUB_INTERNAL_HEADERS.memberId]: route.ownerUserId } : {}),
    };
  }

  /**
   * Builds a Hub-managed Pi model descriptor for enterprise Pi sessions without touching local
   * `models.json` or `auth.json`.
   */
  buildEnterprisePiModel(
    policy: ExtendedEnterprisePolicyEnvelope | null | undefined,
    capability: ModelCapabilitySlot = "chat"
  ): { model: Model<Api>; route: EnterpriseHubRoute } {
    const route = this.resolveEnterpriseHubRoute(policy);
    const invocationId = route.invocationId ?? randomUUID();
    const resolvedRoute: EnterpriseHubRoute = { ...route, invocationId };
    const model: Model<Api> = {
      id: capability,
      name: `Hub Managed (${capability})`,
      api: "openai-completions",
      provider: "hub-managed",
      baseUrl: `${resolvedRoute.gatewayUrl}/v1`,
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 16_384,
      headers: this.buildHubGatewayHeaders(resolvedRoute, {
        invocationId,
        capability,
        contentType: null,
      }),
    };
    return { model, route: resolvedRoute };
  }

  async executeText(request: ExecuteTextRequest): Promise<GatewayTextResult> {
    const invocationId =
      request.invocationId ?? request.enterprisePolicy?.invocationId?.trim() ?? randomUUID();
    if (this.isEnterpriseMode(request.enterprisePolicy)) {
      return this.invokeHubText(invocationId, request);
    }
    return this.invokePersonalText(invocationId, request);
  }

  async executeImageGeneration(request: ExecuteImageRequest): Promise<ImageResult & { invocationId: string }> {
    const invocationId =
      request.invocationId ?? request.enterprisePolicy?.invocationId?.trim() ?? randomUUID();
    if (this.isEnterpriseMode(request.enterprisePolicy)) {
      return this.invokeHubImage(invocationId, request);
    }
    return this.invokePersonalImage(invocationId, request);
  }

  private async invokeHubText(
    invocationId: string,
    request: ExecuteTextRequest
  ): Promise<GatewayTextResult> {
    const route = this.resolveEnterpriseHubRoute(request.enterprisePolicy);
    const signals: AbortSignal[] = [];
    if (request.signal) signals.push(request.signal);
    if (typeof request.timeoutMs === "number" && request.timeoutMs > 0) {
      signals.push(AbortSignal.timeout(request.timeoutMs));
    }
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];

    const messages: Array<Record<string, unknown>> = [];
    if (request.instructions.trim()) {
      messages.push({ role: "system", content: request.instructions });
    }
    if (request.images?.length) {
      messages.push({
        role: "user",
        content: [
          { type: "text", text: request.prompt },
          ...request.images.map((image) => ({
            type: "image_url",
            image_url: {
              url: `data:${image.mimeType};base64,${image.data}`,
            },
          })),
        ],
      });
    } else {
      messages.push({ role: "user", content: request.prompt });
    }

    let response: Response;
    try {
      response = await this.fetchImpl(`${route.gatewayUrl}/v1/chat/completions`, {
        method: "POST",
        headers: this.buildHubGatewayHeaders(route, {
          invocationId,
          capability: request.capability,
        }),
        body: JSON.stringify({
          model: request.capability,
          stream: false,
          messages,
          ...(request.maxTokens ? { max_tokens: request.maxTokens } : {}),
        }),
        signal,
      });
    } catch (error) {
      if (request.signal?.aborted) throw error;
      throw new ModelGatewayError(
        "hub_unreachable",
        "OutcomeGo Hub 003 model gateway is unreachable.",
        { cause: error }
      );
    }

    const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!response.ok) {
      throw this.hubHttpFailure(response.status, payload);
    }
    const choices = Array.isArray(payload?.choices) ? payload.choices : [];
    const firstChoice = choices[0] as Record<string, unknown> | undefined;
    const message =
      firstChoice?.message && typeof firstChoice.message === "object"
        ? (firstChoice.message as Record<string, unknown>)
        : null;
    const rawContent = message?.content;
    const text =
      typeof rawContent === "string"
        ? rawContent
        : Array.isArray(rawContent)
          ? rawContent
              .map((part) =>
                typeof part === "string"
                  ? part
                  : part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
                    ? String((part as { text: string }).text)
                    : ""
              )
              .join("")
          : "";
    if (!text.trim()) {
      throw new ModelGatewayError("unknown", "Hub model gateway returned no text output.", {
        status: 502,
      });
    }
    const rawUsage =
      payload?.usage && typeof payload.usage === "object" && !Array.isArray(payload.usage)
        ? (payload.usage as Record<string, unknown>)
        : null;
    const promptDetails =
      rawUsage?.prompt_tokens_details && typeof rawUsage.prompt_tokens_details === "object"
        ? (rawUsage.prompt_tokens_details as Record<string, unknown>)
        : null;
    const completionDetails =
      rawUsage?.completion_tokens_details && typeof rawUsage.completion_tokens_details === "object"
        ? (rawUsage.completion_tokens_details as Record<string, unknown>)
        : null;
    const usage = normalizeGatewayUsage(
      rawUsage
        ? {
            inputTokens: rawUsage.prompt_tokens ?? rawUsage.input_tokens ?? rawUsage.inputTokens,
            outputTokens:
              rawUsage.completion_tokens ?? rawUsage.output_tokens ?? rawUsage.outputTokens,
            cachedInputTokens: promptDetails?.cached_tokens ?? rawUsage.cachedInputTokens,
            reasoningTokens: completionDetails?.reasoning_tokens ?? rawUsage.reasoningTokens,
          }
        : null
    );
    return { invocationId, text, slot: null, usage };
  }

  private async invokeHubImage(
    invocationId: string,
    request: ExecuteImageRequest
  ): Promise<ImageResult & { invocationId: string }> {
    const route = this.resolveEnterpriseHubRoute(request.enterprisePolicy);
    const capability: ModelCapabilitySlot =
      request.mode === "edit" ? "image_edit" : "image_gen";
    const useMultipartEdit = request.mode === "edit" && Boolean(request.images?.length);

    let response: Response;
    try {
      if (useMultipartEdit) {
        const form = new FormData();
        form.append("model", capability);
        form.append("prompt", request.prompt);
        form.append("response_format", "b64_json");
        if (request.size) form.append("size", request.size);
        const images = request.images ?? [];
        const fieldName = images.length > 1 ? "image[]" : "image";
        images.forEach((image, idx) => {
          const ext =
            image.mimeType === "image/jpeg"
              ? "jpg"
              : image.mimeType === "image/webp"
                ? "webp"
                : "png";
          form.append(
            fieldName,
            new Blob([image.bytes as BlobPart], { type: image.mimeType }),
            `input-${idx + 1}.${ext}`
          );
        });
        response = await this.fetchImpl(`${route.gatewayUrl}/v1/images/edits`, {
          method: "POST",
          headers: this.buildHubGatewayHeaders(route, {
            invocationId,
            capability,
            contentType: null,
          }),
          body: form,
          signal: request.signal,
        });
      } else {
        response = await this.fetchImpl(`${route.gatewayUrl}/v1/images/generations`, {
          method: "POST",
          headers: this.buildHubGatewayHeaders(route, {
            invocationId,
            capability,
          }),
          body: JSON.stringify({
            model: capability,
            prompt: request.prompt,
            response_format: "b64_json",
            ...(request.size ? { size: request.size } : {}),
          }),
          signal: request.signal,
        });
      }
    } catch (error) {
      if (request.signal?.aborted) throw error;
      throw new ModelGatewayError(
        "hub_unreachable",
        "OutcomeGo Hub 003 image gateway is unreachable.",
        { cause: error }
      );
    }

    const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (!response.ok) {
      throw this.hubHttpFailure(response.status, payload);
    }
    const firstItem = Array.isArray(payload?.data)
      ? (payload.data[0] as Record<string, unknown> | undefined)
      : undefined;
    const rawFormat =
      typeof payload?.output_format === "string"
        ? payload.output_format.toLowerCase()
        : typeof firstItem?.mime_type === "string"
          ? firstItem.mime_type.toLowerCase()
          : "";
    const defaultMimeType: ImageMimeType =
      rawFormat === "jpeg" || rawFormat === "jpg" || rawFormat === "image/jpeg"
        ? "image/jpeg"
        : rawFormat === "webp" || rawFormat === "image/webp"
          ? "image/webp"
          : "image/png";

    const dataBase64 = typeof firstItem?.b64_json === "string" ? firstItem.b64_json : "";
    if (dataBase64) {
      return {
        invocationId,
        bytes: Buffer.from(dataBase64, "base64"),
        mimeType: defaultMimeType,
      };
    }

    const imageUrl = typeof firstItem?.url === "string" ? firstItem.url.trim() : "";
    if (imageUrl) {
      const dataUrlMatch = /^data:(image\/(?:png|jpeg|webp));base64,(.+)$/i.exec(imageUrl);
      if (dataUrlMatch) {
        return {
          invocationId,
          bytes: Buffer.from(dataUrlMatch[2]!, "base64"),
          mimeType: dataUrlMatch[1]!.toLowerCase() as ImageMimeType,
        };
      }
      if (/^https?:\/\//i.test(imageUrl)) {
        let downloadRes: Response;
        try {
          downloadRes = await this.fetchImpl(imageUrl, { signal: request.signal });
        } catch (error) {
          if (request.signal?.aborted) throw error;
          throw new ModelGatewayError("hub_unreachable", "Failed to download generated image URL.", {
            cause: error,
          });
        }
        if (!downloadRes.ok) {
          throw new ModelGatewayError(
            "unknown",
            `Generated image URL returned HTTP ${downloadRes.status}.`,
            { status: 502 }
          );
        }
        const ct = (downloadRes.headers.get("content-type") ?? "").toLowerCase();
        const resolvedMime: ImageMimeType = ct.includes("image/jpeg")
          ? "image/jpeg"
          : ct.includes("image/webp")
            ? "image/webp"
            : ct.includes("image/png")
              ? "image/png"
              : defaultMimeType;
        return {
          invocationId,
          bytes: Buffer.from(await downloadRes.arrayBuffer()),
          mimeType: resolvedMime,
        };
      }
    }

    throw new ModelGatewayError("unknown", "Hub image gateway returned an invalid image payload.", {
      status: 502,
    });
  }

  private async invokePersonalText(
    invocationId: string,
    request: ExecuteTextRequest
  ): Promise<GatewayTextResult> {
    const providerId = request.providerId?.trim().toLowerCase();
    const hasPoolSlots = providerId ? this.accountPool.listSlots(providerId).length > 0 : false;
    if (!providerId || !hasPoolSlots) {
      const result = await request.personalExecute(null);
      return {
        invocationId,
        text: result.text,
        slot: null,
        usage: normalizeGatewayUsage(result.usage as Record<string, unknown> | undefined),
      };
    }

    const maxHops = Math.max(
      1,
      (request.retryBudget?.maxRelayHops ?? this.accountPool.listSlots(providerId).length) + 1
    );
    const tried = new Set<string>();
    let lastError: unknown;

    for (let attempt = 0; attempt < maxHops; attempt++) {
      const slot = this.accountPool.selectSlot(providerId, {
        capability: request.capability,
        requiresImageInput: request.requiresImageInput,
        excludeProfileIds: tried,
      });
      if (!slot) break;
      tried.add(slot.profileId);
      try {
        const result = await request.personalExecute(slot);
        this.accountPool.markHealthy(providerId, slot.profileId);
        return {
          invocationId,
          text: result.text,
          slot,
          usage: normalizeGatewayUsage(result.usage as Record<string, unknown> | undefined),
        };
      } catch (error) {
        lastError = error;
        const classified = classifyModelError(error);
        if (classified.category === "rate_limited") {
          this.accountPool.markRateLimited(
            providerId,
            slot.profileId,
            classified.retryAfterMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS
          );
          continue;
        }
        if (classified.category === "account_quota_exhausted") {
          this.accountPool.markQuotaExhausted(
            providerId,
            slot.profileId,
            classified.retryAfterMs ?? DEFAULT_QUOTA_EXHAUSTED_COOLDOWN_MS
          );
          continue;
        }
        if (classified.category === "auth_invalid") {
          this.accountPool.markAuthInvalid(providerId, slot.profileId);
          continue;
        }
        throw error;
      }
    }

    if (lastError !== undefined) throw lastError;
    throw new ModelGatewayError(
      "no_available_model",
      `No healthy personal account slot is available for provider ${providerId}.`
    );
  }

  private async invokePersonalImage(
    invocationId: string,
    request: ExecuteImageRequest
  ): Promise<ImageResult & { invocationId: string }> {
    const providerId = request.providerId?.trim().toLowerCase();
    const capability: ModelCapabilitySlot =
      request.mode === "edit" ? "image_edit" : "image_gen";
    const hasPoolSlots = providerId ? this.accountPool.listSlots(providerId).length > 0 : false;
    if (!providerId || !hasPoolSlots) {
      const result = await request.personalExecute(null);
      return { invocationId, ...result };
    }

    const tried = new Set<string>();
    let lastError: unknown;
    const maxHops = this.accountPool.listSlots(providerId).length + 1;
    for (let attempt = 0; attempt < maxHops; attempt++) {
      const slot = this.accountPool.selectSlot(providerId, {
        capability,
        excludeProfileIds: tried,
      });
      if (!slot) break;
      tried.add(slot.profileId);
      try {
        const result = await request.personalExecute(slot);
        this.accountPool.markHealthy(providerId, slot.profileId);
        return { invocationId, ...result };
      } catch (error) {
        lastError = error;
        const classified = classifyModelError(error);
        if (classified.category === "rate_limited") {
          this.accountPool.markRateLimited(
            providerId,
            slot.profileId,
            classified.retryAfterMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS
          );
          continue;
        }
        if (classified.category === "account_quota_exhausted") {
          this.accountPool.markQuotaExhausted(
            providerId,
            slot.profileId,
            classified.retryAfterMs ?? DEFAULT_QUOTA_EXHAUSTED_COOLDOWN_MS
          );
          continue;
        }
        if (classified.category === "auth_invalid") {
          this.accountPool.markAuthInvalid(providerId, slot.profileId);
          continue;
        }
        throw error;
      }
    }

    if (lastError !== undefined) throw lastError;
    throw new ModelGatewayError(
      "no_available_model",
      `No healthy personal image account slot is available for provider ${providerId}.`
    );
  }

  private hubHttpFailure(status: number, payload: Record<string, unknown> | null): ModelGatewayError {
    if (status >= 502 && status <= 504 && !payload?.error && !payload?.decision && !payload?.reasonCode) {
      return new ModelGatewayError(
        "hub_unreachable",
        `OutcomeGo Hub 003 gateway returned HTTP ${status}.`,
        { status }
      );
    }
    const nestedError =
      payload?.error && typeof payload.error === "object" && !Array.isArray(payload.error)
        ? (payload.error as Record<string, unknown>)
        : null;
    const decision = typeof payload?.decision === "string" ? payload.decision : null;
    const reasonCode = typeof payload?.reasonCode === "string" ? payload.reasonCode : null;
    const errorCode =
      typeof nestedError?.code === "string"
        ? nestedError.code
        : typeof payload?.code === "string"
          ? payload.code
          : null;
    const message =
      typeof nestedError?.message === "string"
        ? nestedError.message
        : typeof payload?.message === "string"
          ? payload.message
          : reasonCode
            ? `Hub model gateway denied request (${reasonCode})`
            : `Hub model gateway request failed (${status})`;

    if (decision || reasonCode || errorCode) {
      const mapped = mapHubGatewayErrorCategory({
        decision,
        reasonCode,
        errorCode,
        httpStatus: status,
      });
      const localCategory =
        mapped === "quota_exhausted"
          ? "account_quota_exhausted"
          : mapped === "owner_revoked"
            ? "auth_revoked"
            : mapped === "acp_admission_denied"
              ? "capability_disabled"
              : mapped === "transient_stream_stall"
                ? "transient_network"
                : mapped === "cancelled"
                  ? "unknown"
                  : mapped;
      return new ModelGatewayError(localCategory, message, { status });
    }

    const classified = classifyModelError({
      status,
      ...(payload ?? {}),
      message,
    });
    return new ModelGatewayError(classified.category, classified.message, {
      status: classified.status,
      retryAfterMs: classified.retryAfterMs,
    });
  }
}
