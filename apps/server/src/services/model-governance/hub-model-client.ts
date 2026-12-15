import {
  ApiError,
  isModelErrorCategory,
  sanitizePersonalEnterpriseTokenUsageView,
  type EnterpriseModelInvocationEnvelope,
  type ModelCapabilitySlot,
  type ModelErrorCategory,
  type PersonalEnterpriseTokenUsageView,
  type UsageReportEvent,
  type WorkspaceModelPolicyView,
} from "@outcomego/contracts";
import { getServerSpaceConfig, type ServerSpaceConfig } from "../../space-mode";

export interface HubModelClientOptions {
  env?: () => NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface HubAuthorizeInvocationResult {
  authorized: true;
  invocationId: string;
  handle: string;
  capability: ModelCapabilitySlot;
  gatewayUrl: string;
  invocationToken: string;
  expiresAt?: string | null;
  retryBudget?: EnterpriseModelInvocationEnvelope["retryBudget"];
}

export interface HubUsageBatchResponse {
  accepted: number;
  duplicated: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;

const parseErrorCategory = (
  body: unknown,
  status: number
): { code: ModelErrorCategory; message: string; status: number } => {
  const record =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  const nested =
    record?.error && typeof record.error === "object" && !Array.isArray(record.error)
      ? (record.error as Record<string, unknown>)
      : record;
  const rawCode = typeof nested?.code === "string" ? nested.code.trim().toLowerCase() : "";
  const message =
    typeof nested?.message === "string" && nested.message.trim()
      ? nested.message.trim()
      : `Enterprise Hub model service returned HTTP ${status}`;

  if (isModelErrorCategory(rawCode)) {
    return { code: rawCode, message, status: status >= 400 ? status : 503 };
  }
  if (status === 401 || status === 403) {
    return { code: "owner_revoked", message, status: 403 };
  }
  if (status === 402) {
    return { code: "budget_exhausted", message, status: 402 };
  }
  if (status === 429) {
    return { code: "rate_limited", message, status: 429 };
  }
  return { code: "hub_unreachable", message, status: 503 };
};

/**
 * Enterprise-only client for Hub 003 public model governance contracts.
 * Never instantiated in personal mode; strictly fail-closed when Hub is unreachable
 * or enterprise policy cannot be confirmed.
 */
export class HubModelClient {
  private readonly getEnv: () => NodeJS.ProcessEnv;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: HubModelClientOptions = {}) {
    this.getEnv = options.env ?? (() => process.env);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private requireEnterpriseConfig(): ServerSpaceConfig & { hubUrl: string; enterpriseId: string } {
    const config = getServerSpaceConfig(this.getEnv());
    if (config.spaceKind !== "enterprise") {
      throw new ApiError(500, "policy_unconfirmed", "HubModelClient cannot be used in personal mode.");
    }
    if (!config.enterpriseId || !config.hubUrl) {
      throw new ApiError(
        503,
        "policy_unconfirmed",
        "Enterprise Hub URL or enterprise identity is not configured; refusing to fall back to personal models."
      );
    }
    return config as ServerSpaceConfig & { hubUrl: string; enterpriseId: string };
  }

  private headers(
    config: ServerSpaceConfig,
    extra?: { ownerUserId?: string | null; bearerToken?: string | null }
  ): HeadersInit {
    const userBearer = extra?.bearerToken?.trim() || null;
    const internalToken = config.hubInstanceToken?.trim() || null;
    const authToken = userBearer || internalToken;
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const rawUser = extra?.ownerUserId?.trim() || null;
    const resolvedMemberId =
      rawUser && uuidPattern.test(rawUser)
        ? rawUser
        : config.enterpriseOwnerUserId ?? rawUser;
    return {
      "content-type": "application/json",
      ...(authToken ? { authorization: `Bearer ${authToken}` } : {}),
      ...(internalToken ? { "x-hub-internal-token": internalToken } : {}),
      ...(config.enterpriseId
        ? {
            "x-enterprise-id": config.enterpriseId,
            "x-outcomego-enterprise-id": config.enterpriseId,
          }
        : {}),
      ...(config.instanceId
        ? {
            "x-instance-id": config.instanceId,
            "x-outcomego-instance-id": config.instanceId,
          }
        : {}),
      ...(rawUser ? { "x-enterprise-user-id": rawUser } : {}),
      ...(resolvedMemberId ? { "x-outcomego-member-id": resolvedMemberId } : {}),
    };
  }

  private async requestJson<T>(
    path: string,
    init: RequestInit,
    extra?: { ownerUserId?: string | null; bearerToken?: string | null }
  ): Promise<T> {
    const config = this.requireEnterpriseConfig();
    let response: Response;
    try {
      response = await this.fetchImpl(`${config.hubUrl}${path}`, {
        ...init,
        headers: {
          ...this.headers(config, extra),
          ...(init.headers ?? {}),
        },
        signal: init.signal ?? AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new ApiError(
        503,
        "hub_unreachable",
        "Enterprise Hub model service is unreachable; refusing to fall back to personal models.",
        { cause: error instanceof Error ? error.message : String(error) }
      );
    }

    const body = await response.json().catch(() => null);
    if (!response.ok) {
      const classified = parseErrorCategory(body, response.status);
      throw new ApiError(classified.status, classified.code, classified.message, {
        spaceMode: "enterprise",
        failClosed: true,
      });
    }
    return body as T;
  }

  /** Requests a short-lived controlled invocation handle and capability route from Hub 003. */
  async authorizeInvocation(
    envelope: EnterpriseModelInvocationEnvelope,
    options?: { bearerToken?: string | null; signal?: AbortSignal }
  ): Promise<HubAuthorizeInvocationResult> {
    const config = this.requireEnterpriseConfig();
    const raw = await this.requestJson<Record<string, unknown>>(
      "/api/v1/models/authorize-invocation",
      {
        method: "POST",
        body: JSON.stringify({
          ...envelope,
          spaceMode: "enterprise",
          spaceId: config.enterpriseId,
          modelSourceMode: "hub_managed",
        }),
        signal: options?.signal,
      },
      { ownerUserId: envelope.ownerUserId, bearerToken: options?.bearerToken }
    );

    const handleCandidate =
      typeof raw?.handle === "string" && raw.handle.trim()
        ? raw.handle.trim()
        : typeof raw?.executionLeaseId === "string" && raw.executionLeaseId.trim()
          ? raw.executionLeaseId.trim()
          : null;
    const handle = handleCandidate;
    const gatewayUrl =
      typeof raw?.gatewayUrl === "string" && raw.gatewayUrl.trim()
        ? raw.gatewayUrl.trim().replace(/\/+$/, "")
        : `${config.hubUrl}/api/v1/models/gateway`;
    const invocationToken =
      typeof raw?.invocationToken === "string" && raw.invocationToken.trim()
        ? raw.invocationToken.trim()
        : handle ?? "";

    if (!handle || !invocationToken) {
      throw new ApiError(
        503,
        "policy_unconfirmed",
        "Enterprise Hub returned an incomplete model authorization handle."
      );
    }

    return {
      authorized: true,
      invocationId: typeof raw.invocationId === "string" ? raw.invocationId : envelope.invocationId,
      handle,
      capability: envelope.capability,
      gatewayUrl,
      invocationToken,
      expiresAt: typeof raw.expiresAt === "string" ? raw.expiresAt : null,
      retryBudget:
        raw.retryBudget && typeof raw.retryBudget === "object"
          ? (raw.retryBudget as EnterpriseModelInvocationEnvelope["retryBudget"])
          : envelope.retryBudget,
    };
  }

  /** Idempotently reports a batch of `UsageReportEvent` records keyed by `invocationId` to Hub 003. */
  async reportUsageBatch(
    events: UsageReportEvent[],
    options?: { signal?: AbortSignal }
  ): Promise<HubUsageBatchResponse> {
    if (events.length === 0) return { accepted: 0, duplicated: 0 };
    const config = this.requireEnterpriseConfig();
    const normalizedEvents = events.map((ev) => ({
      ...ev,
      enterpriseId: config.enterpriseId,
      memberId: ev.ownerUserId,
      capabilitySlot: ev.capability,
      costBearer: {
        enterpriseId: config.enterpriseId,
        memberId: ev.ownerUserId,
      },
      meteringStatus:
        ev.usageStatus === "known"
          ? "KNOWN"
          : ev.usageStatus === "not_applicable"
            ? "NOT_APPLICABLE"
            : "UNKNOWN",
      inputTokens: ev.inputTokens ?? null,
      outputTokens: ev.outputTokens ?? null,
      cachedInputTokens: ev.cachedInputTokens ?? null,
      reasoningTokens: ev.reasoningTokens ?? null,
      totalTokens:
        typeof ev.inputTokens === "number" && typeof ev.outputTokens === "number"
          ? ev.inputTokens + ev.outputTokens
          : null,
      actualCostMicros: 0,
    }));
    const raw = await this.requestJson<Record<string, unknown>>(
      "/api/v1/models/usage-reports",
      {
        method: "POST",
        body: JSON.stringify({
          enterpriseId: config.enterpriseId,
          instanceId: config.instanceId,
          events: normalizedEvents,
        }),
        signal: options?.signal,
      }
    );
    const accepted =
      typeof raw?.accepted === "number"
        ? raw.accepted
        : typeof raw?.acceptedCount === "number"
          ? raw.acceptedCount
          : events.length;
    const duplicated =
      typeof raw?.duplicated === "number"
        ? raw.duplicated
        : Array.isArray(raw?.results)
          ? raw.results.filter(
              (r) =>
                Boolean(r) &&
                typeof r === "object" &&
                (r as { idempotentReplay?: unknown }).idempotentReplay === true
            ).length
          : 0;
    return {
      accepted,
      duplicated,
    };
  }

  /** Fetches the current employee's read-only enterprise Token usage, strictly allow-list sanitized. */
  async getPersonalTokenUsage(input: {
    ownerUserId: string;
    windowLabel?: string;
    bearerToken?: string | null;
    signal?: AbortSignal;
  }): Promise<PersonalEnterpriseTokenUsageView> {
    const config = this.requireEnterpriseConfig();
    const query = new URLSearchParams();
    if (input.windowLabel) query.set("window", input.windowLabel);
    const suffix = query.size > 0 ? `?${query}` : "";
    const raw = await this.requestJson<Record<string, unknown>>(
      `/api/v1/me/token-usage${suffix}`,
      { method: "GET", signal: input.signal },
      { ownerUserId: input.ownerUserId, bearerToken: input.bearerToken }
    );
    return sanitizePersonalEnterpriseTokenUsageView({
      ...(raw && typeof raw === "object" ? raw : {}),
      spaceId: config.enterpriseId,
      ...(input.windowLabel && !raw?.windowLabel ? { windowLabel: input.windowLabel } : {}),
    });
  }

  /** Queries workspace capability switches from Hub 003; always enforces hub-managed lock flags. */
  async getWorkspacePolicy(input?: {
    ownerUserId?: string | null;
    bearerToken?: string | null;
    signal?: AbortSignal;
  }): Promise<WorkspaceModelPolicyView> {
    const config = this.requireEnterpriseConfig();
    const raw = await this.requestJson<Record<string, unknown>>(
      "/api/v1/models/workspace-policy",
      { method: "GET", signal: input?.signal },
      { ownerUserId: input?.ownerUserId, bearerToken: input?.bearerToken }
    );
    const enabledCapabilities = Array.isArray(raw?.enabledCapabilities)
      ? (raw.enabledCapabilities.filter((item): item is ModelCapabilitySlot => typeof item === "string") as ModelCapabilitySlot[])
      : [];
    return {
      spaceMode: "enterprise",
      spaceId: config.enterpriseId,
      allowModelConfiguration: false,
      hideModelSettings: true,
      modelSourceMode: "hub_managed",
      enabledCapabilities,
      acpEnabled: raw?.acpEnabled === true,
      ...(Array.isArray(raw?.acpAllowedAdapters)
        ? { acpAllowedAdapters: raw.acpAllowedAdapters as WorkspaceModelPolicyView["acpAllowedAdapters"] }
        : {}),
      policyConfirmed: raw?.policyConfirmed !== false,
      updatedAt: typeof raw?.updatedAt === "string" ? raw.updatedAt : null,
    };
  }

  /** Executes a Hub-authorized text inference request without ever consulting personal credentials. */
  async executeAuthorizedInference(
    auth: HubAuthorizeInvocationResult,
    payload: { kind: string; instructions: string; prompt: string; timeoutMs?: number },
    signal?: AbortSignal
  ): Promise<{ text: string; usage?: { status?: string; inputTokens?: number | null; cachedInputTokens?: number | null; outputTokens?: number | null; reasoningTokens?: number | null } }> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${auth.gatewayUrl}/inference`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${auth.invocationToken}`,
          "x-invocation-id": auth.invocationId,
          "x-invocation-handle": auth.handle,
        },
        body: JSON.stringify({
          invocationId: auth.invocationId,
          handle: auth.handle,
          capability: auth.capability,
          ...payload,
        }),
        signal: signal ?? AbortSignal.timeout(payload.timeoutMs ?? 60_000),
      });
    } catch (error) {
      throw new ApiError(
        503,
        "hub_unreachable",
        "Enterprise Hub model gateway is unreachable; refusing to fall back to personal models.",
        { cause: error instanceof Error ? error.message : String(error) }
      );
    }
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      const classified = parseErrorCategory(body, response.status);
      throw new ApiError(classified.status, classified.code, classified.message, {
        spaceMode: "enterprise",
        failClosed: true,
      });
    }
    const record = body as Record<string, unknown> | null;
    if (!record || typeof record.text !== "string") {
      throw new ApiError(502, "hub_unreachable", "Enterprise Hub inference gateway returned an invalid response.");
    }
    return {
      text: record.text,
      ...(record.usage && typeof record.usage === "object"
        ? { usage: record.usage as { status?: string; inputTokens?: number | null; cachedInputTokens?: number | null; outputTokens?: number | null; reasoningTokens?: number | null } }
        : {}),
    };
  }

  /** Executes a Hub-authorized transcription request and returns transcript + audio duration metadata. */
  async executeAuthorizedTranscription(
    auth: HubAuthorizeInvocationResult,
    input: { audioBytes: Uint8Array; mimeType: string; extension: string },
    signal?: AbortSignal
  ): Promise<{ text: string; audioSeconds: number | null }> {
    const form = new FormData();
    form.append(
      "file",
      new Blob([input.audioBytes as BlobPart], { type: input.mimeType }),
      `voice-note.${input.extension}`
    );
    form.append("invocationId", auth.invocationId);
    form.append("handle", auth.handle);

    let response: Response;
    try {
      response = await this.fetchImpl(`${auth.gatewayUrl}/audio/transcriptions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${auth.invocationToken}`,
          "x-invocation-id": auth.invocationId,
          "x-invocation-handle": auth.handle,
        },
        body: form,
        signal: signal ?? AbortSignal.timeout(120_000),
      });
    } catch (error) {
      throw new ApiError(
        503,
        "hub_unreachable",
        "Enterprise Hub transcription gateway is unreachable; refusing to fall back to personal transcription.",
        { cause: error instanceof Error ? error.message : String(error) }
      );
    }

    const body = await response.json().catch(() => null);
    if (!response.ok) {
      const classified = parseErrorCategory(body, response.status);
      throw new ApiError(classified.status, classified.code, classified.message, {
        spaceMode: "enterprise",
        failClosed: true,
      });
    }
    const record = body as Record<string, unknown> | null;
    const text = typeof record?.text === "string" ? record.text.trim() : "";
    if (!text) {
      throw new ApiError(422, "no_speech", "No speech was detected. Try recording again.");
    }
    const audioSeconds =
      typeof record?.audioSeconds === "number" && Number.isFinite(record.audioSeconds) && record.audioSeconds >= 0
        ? record.audioSeconds
        : typeof record?.duration === "number" && Number.isFinite(record.duration) && record.duration >= 0
          ? record.duration
          : null;
    return { text, audioSeconds };
  }
}

/** Instantiates `HubModelClient` only when running in enterprise mode; personal mode returns `null`. */
export const createHubModelClientIfEnterprise = (
  options: HubModelClientOptions = {}
): HubModelClient | null => {
  const env = options.env ? options.env() : process.env;
  return getServerSpaceConfig(env).spaceKind === "enterprise"
    ? new HubModelClient(options)
    : null;
};
