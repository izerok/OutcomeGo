import {
  ApiError,
  HUB_INTERNAL_HEADERS,
  isModelErrorCategory,
  mapHubGatewayErrorCategory,
  parseHubWorkspacePolicyResponse,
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
  enterpriseId?: string;
  ownerUserId?: string;
  expiresAt?: string | null;
  retryBudget?: EnterpriseModelInvocationEnvelope["retryBudget"];
}

export interface HubUsageBatchResponse {
  accepted: number;
  duplicated: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;

const httpStatusForErrorCategory = (category: ModelErrorCategory, fallbackStatus: number): number => {
  if (fallbackStatus >= 400) return fallbackStatus;
  switch (category) {
    case "budget_exhausted":
      return 402;
    case "rate_limited":
      return 429;
    case "auth_invalid":
    case "owner_revoked":
    case "acp_admission_denied":
      return 403;
    default:
      return 503;
  }
};

const inferHubRuntimeType = (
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

const extractOpenAiMessageText = (body: Record<string, unknown> | null): string => {
  if (!body) return "";
  const choices = Array.isArray(body.choices) ? body.choices : [];
  const first = choices[0] as Record<string, unknown> | undefined;
  const message =
    first?.message && typeof first.message === "object" && !Array.isArray(first.message)
      ? (first.message as Record<string, unknown>)
      : null;
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
          return String((part as { text: string }).text);
        }
        return "";
      })
      .join("");
  }
  return "";
};

const extractOpenAiUsage = (
  body: Record<string, unknown> | null
):
  | {
      status?: string;
      inputTokens?: number | null;
      cachedInputTokens?: number | null;
      outputTokens?: number | null;
      reasoningTokens?: number | null;
    }
  | undefined => {
  const raw =
    body?.usage && typeof body.usage === "object" && !Array.isArray(body.usage)
      ? (body.usage as Record<string, unknown>)
      : null;
  if (!raw) return undefined;
  const num = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : null;
  const promptDetails =
    raw.prompt_tokens_details && typeof raw.prompt_tokens_details === "object"
      ? (raw.prompt_tokens_details as Record<string, unknown>)
      : null;
  const completionDetails =
    raw.completion_tokens_details && typeof raw.completion_tokens_details === "object"
      ? (raw.completion_tokens_details as Record<string, unknown>)
      : null;
  const inputTokens = num(raw.prompt_tokens) ?? num(raw.input_tokens) ?? num(raw.inputTokens);
  const outputTokens =
    num(raw.completion_tokens) ?? num(raw.output_tokens) ?? num(raw.outputTokens);
  const cachedInputTokens = num(promptDetails?.cached_tokens) ?? num(raw.cachedInputTokens);
  const reasoningTokens = num(completionDetails?.reasoning_tokens) ?? num(raw.reasoningTokens);
  return {
    status: inputTokens !== null || outputTokens !== null ? "known" : "unknown",
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningTokens,
  };
};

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
  const rawCode = typeof nested?.code === "string" ? nested.code.trim() : "";
  const rawDecision = typeof record?.decision === "string" ? record.decision.trim() : "";
  const rawReasonCode = typeof record?.reasonCode === "string" ? record.reasonCode.trim() : "";
  const message =
    typeof nested?.message === "string" && nested.message.trim()
      ? nested.message.trim()
      : rawReasonCode
        ? `Enterprise Hub model gateway denied request (${rawReasonCode})`
        : `Enterprise Hub model service returned HTTP ${status}`;

  if (isModelErrorCategory(rawCode.toLowerCase())) {
    const code = rawCode.toLowerCase() as ModelErrorCategory;
    return { code, message, status: httpStatusForErrorCategory(code, status) };
  }
  if (rawDecision || rawReasonCode || rawCode) {
    const mapped = mapHubGatewayErrorCategory({
      decision: rawDecision || null,
      reasonCode: rawReasonCode || null,
      errorCode: rawCode || null,
      httpStatus: status,
    });
    return { code: mapped, message, status: httpStatusForErrorCategory(mapped, status) };
  }
  if (status >= 502 && status <= 504) {
    return { code: "hub_unreachable", message, status: 503 };
  }
  const fallback = mapHubGatewayErrorCategory({ httpStatus: status });
  return { code: fallback, message, status: httpStatusForErrorCategory(fallback, status) };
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
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const rawUser = extra?.ownerUserId?.trim() || null;
    const resolvedMemberId =
      rawUser && uuidPattern.test(rawUser)
        ? rawUser
        : config.enterpriseOwnerUserId ?? rawUser;
    return {
      "content-type": "application/json",
      ...(userBearer ? { authorization: `Bearer ${userBearer}` } : {}),
      ...(internalToken ? { [HUB_INTERNAL_HEADERS.internalToken]: internalToken } : {}),
      ...(config.enterpriseId ? { [HUB_INTERNAL_HEADERS.enterpriseId]: config.enterpriseId } : {}),
      ...(config.instanceId ? { [HUB_INTERNAL_HEADERS.instanceId]: config.instanceId } : {}),
      ...(resolvedMemberId ? { [HUB_INTERNAL_HEADERS.memberId]: resolvedMemberId } : {}),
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
    const ownershipEpoch = envelope.botId
      ? Math.max(1, Math.trunc(envelope.ownershipEpoch || 1))
      : null;
    const raw = await this.requestJson<Record<string, unknown>>(
      "/api/v1/models/authorize-invocation",
      {
        method: "POST",
        body: JSON.stringify({
          invocationId: envelope.invocationId,
          enterpriseId: config.enterpriseId,
          spaceId: config.enterpriseId,
          memberId: envelope.ownerUserId,
          ownerUserId: envelope.ownerUserId,
          botId: envelope.botId,
          ownershipEpoch,
          taskId: envelope.runId,
          delegationId: envelope.costBearer?.delegationId ?? null,
          capabilitySlot: envelope.capability,
          runtimeType: inferHubRuntimeType(envelope),
          acpRuntimeId: envelope.adapterId ?? null,
          acpModelSourceMode: envelope.runtimeEngine === "acp" ? "hub_managed" : null,
          costBearer: {
            enterpriseId: config.enterpriseId,
            departmentId: envelope.costBearer?.departmentId ?? null,
            projectId: envelope.costBearer?.projectId ?? null,
            memberId: envelope.ownerUserId,
            delegationId: envelope.costBearer?.delegationId ?? null,
            verified: true,
          },
          sideEffectPending: envelope.sideEffectPending,
          cancelled: false,
        }),
        signal: options?.signal,
      },
      { ownerUserId: envelope.ownerUserId, bearerToken: options?.bearerToken }
    );

    if (raw?.allowed === false) {
      const classified = parseErrorCategory(raw, 200);
      throw new ApiError(classified.status, classified.code, classified.message, {
        spaceMode: "enterprise",
        failClosed: true,
        decision: raw.decision ?? null,
        reasonCode: raw.reasonCode ?? null,
      });
    }

    const handle =
      typeof raw?.executionLeaseId === "string" && raw.executionLeaseId.trim()
        ? raw.executionLeaseId.trim()
        : null;
    const gatewayUrl =
      typeof raw?.gatewayUrl === "string" && raw.gatewayUrl.trim()
        ? raw.gatewayUrl.trim().replace(/\/+$/, "")
        : `${config.hubUrl}/api/v1/models/gateway`;
    const invocationToken = handle ?? "";

    if (!handle || !invocationToken) {
      throw new ApiError(
        503,
        "policy_unconfirmed",
        "Enterprise Hub returned an incomplete model execution lease."
      );
    }

    return {
      authorized: true,
      invocationId: typeof raw.invocationId === "string" ? raw.invocationId : envelope.invocationId,
      handle,
      capability: envelope.capability,
      gatewayUrl,
      invocationToken,
      enterpriseId: config.enterpriseId,
      ownerUserId: envelope.ownerUserId,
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
    const normalizedEvents = events.map((ev) => {
      const ownershipEpoch = ev.botId ? Math.max(1, Math.trunc(ev.ownershipEpoch || 1)) : null;
      const periodKey = /^\d{4}-\d{2}/.test(ev.occurredAt)
        ? ev.occurredAt.slice(0, 7)
        : new Date().toISOString().slice(0, 7);
      return {
        invocationId: ev.invocationId,
        enterpriseId: config.enterpriseId,
        spaceId: ev.spaceId || config.enterpriseId,
        memberId: ev.ownerUserId,
        ownerUserId: ev.ownerUserId,
        botId: ev.botId,
        ownershipEpoch,
        taskId: ev.runId,
        delegationId: ev.costBearer?.delegationId ?? null,
        capabilitySlot: ev.capability,
        runtimeType: inferHubRuntimeType(ev),
        acpRuntimeId: ev.adapterId ?? null,
        costBearer: {
          enterpriseId: config.enterpriseId,
          departmentId: ev.costBearer?.departmentId ?? null,
          projectId: ev.costBearer?.projectId ?? null,
          memberId: ev.ownerUserId,
          delegationId: ev.costBearer?.delegationId ?? null,
          verified: true,
        },
        usageStatus: ev.usageStatus,
        estimated: false,
        inputTokens: ev.usageStatus === "known" ? (ev.inputTokens ?? null) : null,
        outputTokens: ev.usageStatus === "known" ? (ev.outputTokens ?? null) : null,
        totalTokens:
          ev.usageStatus === "known" &&
          typeof ev.inputTokens === "number" &&
          typeof ev.outputTokens === "number"
            ? ev.inputTokens + ev.outputTokens
            : null,
        costMicros: null,
        periodKey,
        sideEffectPending: ev.sideEffectPending,
      };
    });
    const raw = await this.requestJson<Record<string, unknown>>(
      "/api/v1/models/usage-reports",
      {
        method: "POST",
        body: JSON.stringify({
          enterpriseId: config.enterpriseId,
          events: normalizedEvents,
        }),
        signal: options?.signal,
      }
    );
    const accepted =
      typeof raw?.acceptedCount === "number" ? raw.acceptedCount : events.length;
    const duplicated = Array.isArray(raw?.results)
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
    const parsed = parseHubWorkspacePolicyResponse(raw);
    return {
      spaceMode: "enterprise",
      spaceId: config.enterpriseId,
      allowModelConfiguration: false,
      hideModelSettings: true,
      modelSourceMode: "hub_managed",
      enabledCapabilities: parsed.enabledCapabilities,
      acpEnabled: parsed.acpEnabled,
      ...(parsed.acpAllowedAdapters ? { acpAllowedAdapters: parsed.acpAllowedAdapters } : {}),
      policyConfirmed: raw?.policyConfirmed !== false,
      updatedAt: parsed.updatedAt,
    };
  }

  /** Executes a Hub-authorized text inference request via standard `/v1/chat/completions`. */
  async executeAuthorizedInference(
    auth: HubAuthorizeInvocationResult,
    payload: { kind: string; instructions: string; prompt: string; timeoutMs?: number },
    signal?: AbortSignal
  ): Promise<{ text: string; usage?: { status?: string; inputTokens?: number | null; cachedInputTokens?: number | null; outputTokens?: number | null; reasoningTokens?: number | null } }> {
    const messages: Array<{ role: "system" | "user"; content: string }> = [];
    if (payload.instructions.trim()) {
      messages.push({ role: "system", content: payload.instructions });
    }
    messages.push({ role: "user", content: payload.prompt });

    let response: Response;
    try {
      response = await this.fetchImpl(`${auth.gatewayUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${auth.invocationToken}`,
          [HUB_INTERNAL_HEADERS.executionLease]: auth.handle,
          [HUB_INTERNAL_HEADERS.capabilitySlot]: auth.capability,
          [HUB_INTERNAL_HEADERS.invocationId]: auth.invocationId,
          ...(auth.enterpriseId ? { [HUB_INTERNAL_HEADERS.enterpriseId]: auth.enterpriseId } : {}),
          ...(auth.ownerUserId ? { [HUB_INTERNAL_HEADERS.memberId]: auth.ownerUserId } : {}),
        },
        body: JSON.stringify({
          model: auth.capability,
          stream: false,
          messages,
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
    const text = extractOpenAiMessageText(record);
    if (!text) {
      throw new ApiError(502, "hub_unreachable", "Enterprise Hub inference gateway returned an invalid response.");
    }
    const usage = extractOpenAiUsage(record);
    return {
      text,
      ...(usage ? { usage } : {}),
    };
  }

  /** Executes a Hub-authorized transcription request via standard `/v1/audio/transcriptions`. */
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
    form.append("model", auth.capability);

    let response: Response;
    try {
      response = await this.fetchImpl(`${auth.gatewayUrl}/v1/audio/transcriptions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${auth.invocationToken}`,
          [HUB_INTERNAL_HEADERS.executionLease]: auth.handle,
          [HUB_INTERNAL_HEADERS.capabilitySlot]: auth.capability,
          [HUB_INTERNAL_HEADERS.invocationId]: auth.invocationId,
          ...(auth.enterpriseId ? { [HUB_INTERNAL_HEADERS.enterpriseId]: auth.enterpriseId } : {}),
          ...(auth.ownerUserId ? { [HUB_INTERNAL_HEADERS.memberId]: auth.ownerUserId } : {}),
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
