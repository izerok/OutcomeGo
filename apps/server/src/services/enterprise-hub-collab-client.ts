import {
  ApiError,
  ENTERPRISE_COLLAB_ERROR_CODES,
  type DelegationAcceptanceRequest,
  type DelegationAuthorizedEvidenceRef,
  type DelegationCriterionInput,
  type DelegationDecisionRequest,
  type DelegationDeliveryPayload,
  type DelegationScope,
  type EnterpriseChannelMemberRole,
  type EnterpriseCollabErrorCode,
  type EnterpriseDelegationStatus,
  type EnterpriseDirectoryEntry,
  type MinimalHandoverManifestPayload,
  type OriginChain,
} from "@outcomego/contracts";
import { getServerSpaceConfig, type ServerSpaceConfig } from "../space-mode";

export interface EnterpriseHubCollabClientOptions {
  env?: () => NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface HubCollabAuthContext {
  actorUserId?: string | null;
  actorRole?: string | null;
  bearerToken?: string | null;
}

export interface HubChannelPermissions {
  canPost?: boolean;
  canDelegate?: boolean;
  canForward?: boolean;
  revoked?: boolean;
  revokedReason?: string | null;
  [key: string]: unknown;
}

export interface HubEnterpriseChannelSummary {
  hubChannelId: string;
  name: string;
  description?: string;
  projectId?: string | null;
  memberRole: EnterpriseChannelMemberRole;
  permissions: HubChannelPermissions;
  historyVisibleFromSeq?: string | number | bigint;
  membershipActive?: boolean;
  revokedReason?: string | null;
}

export interface HubChannelMessageItem {
  hubMessageId: string;
  hubSequence: string | number | bigint;
  senderUserId: string;
  senderDisplayName: string;
  senderKind?: "user" | "system";
  content: string;
  metadata?: Record<string, unknown>;
  createdAt?: string;
}

export interface HubChannelSyncResponse {
  channel: HubEnterpriseChannelSummary;
  messages: HubChannelMessageItem[];
  nextSequence: string;
  membershipActive: boolean;
  revokedReason?: string | null;
}

export interface HubCreateDelegationPayload {
  idempotencyKey: string;
  originInitiatorUserId: string;
  originOutcomeRef: string;
  senderUserId: string;
  assigneeUserId: string;
  costCenterOrProject: string;
  purpose: string;
  scope: DelegationScope;
  expectedDeliverable: string;
  acceptanceCriteria: DelegationCriterionInput[];
  dueAt: string;
  riskLevel?: "low" | "medium" | "high";
  handoverManifestConfirmed?: boolean;
}

export interface HubCreateDelegationResponse {
  hubDelegationId: string;
  originInitiatorUserId: string;
  originOutcomeRef: string;
  originScopeCeiling: DelegationScope;
  effectiveScope: DelegationScope;
  status: EnterpriseDelegationStatus;
}

export interface HubDecideDelegationPayload {
  hubDelegationId: string;
  actorUserId: string;
  decision: DelegationDecisionRequest["decision"];
  narrowedScope?: DelegationScope;
  reason?: string;
  autoAcceptedRuleId?: string | null;
}

export interface HubDecideDelegationResponse {
  hubDelegationId: string;
  status: EnterpriseDelegationStatus;
  effectiveScope: DelegationScope;
}

export interface HubForwardDelegationPayload {
  idempotencyKey: string;
  parentDelegationId: string;
  originChain: OriginChain;
  senderUserId: string;
  assigneeUserId: string;
  costCenterOrProject: string;
  purpose: string;
  scope: DelegationScope;
  expectedDeliverable: string;
  acceptanceCriteria: DelegationCriterionInput[];
  dueAt: string;
  riskLevel?: "low" | "medium" | "high";
}

export interface HubForwardDelegationResponse {
  hubDelegationId: string;
  originChain: OriginChain;
  effectiveScope: DelegationScope;
  status: EnterpriseDelegationStatus;
}

export interface HubDelegationProgressPayload {
  hubDelegationId: string;
  actorUserId: string;
  progressMilestone: string;
  percentComplete?: number | null;
  statusNote?: string | null;
  blockedReason?: string | null;
  expectedAcceptanceLockVersion?: number;
}

export interface HubDelegationDeliveryPayload {
  hubDelegationId: string;
  actorUserId: string;
  delivery: DelegationDeliveryPayload & {
    evidenceRestricted: boolean;
    pendingVerificationItems: Array<{ itemId: string; summary: string; occurredAt: string }>;
  };
  expectedAcceptanceLockVersion?: number;
}

export interface HubDelegationAcceptancePayload {
  hubDelegationId: string;
  actorUserId: string;
  decision: DelegationAcceptanceRequest["decision"];
  expectedAcceptanceLockVersion: number;
  comment?: string;
  reworkInstructions?: string;
  reworkScope?: DelegationScope;
  scopeExpanded?: boolean;
}

export interface HubDelegationAcceptanceResponse {
  hubDelegationId: string;
  status: EnterpriseDelegationStatus;
  acceptanceLockVersion: number;
  reworkRound?: number;
}

export interface HubAutoAcceptPolicy {
  enterpriseAllowed: boolean;
  allowedMaxRiskLevel: "low" | "none";
  allowedProjectIds?: string[];
  policyRevision?: string;
}

export interface HubAutoAcceptRuleSyncPayload {
  ruleId: string;
  ownerUserId: string;
  name: string;
  allowedSenderUserIds: string[];
  allowedProjectIds: string[];
  maxRiskLevel: "low";
  enabled: boolean;
  expiresAt?: string | null;
}

export interface HubHandoverManifestFetchResponse {
  outcomeRef: string;
  authorized: boolean;
  successorUserId?: string | null;
  originalOwnerUserId?: string | null;
  manifest: MinimalHandoverManifestPayload;
}

export interface HubRevocationAbortAckPayload {
  hubEventId?: string | null;
  enterpriseId: string;
  targetUserId?: string | null;
  projectId?: string | null;
  abortedDelegationIds: string[];
  cancelledRunIds: string[];
  needsVerificationDelegationIds: string[];
  acknowledgedAt: string;
}

export interface HubCollabInboundEvent {
  hubEventId: string;
  enterpriseId: string;
  eventType:
    | "delegation.received"
    | "delegation.decided"
    | "delegation.progress"
    | "delegation.delivered"
    | "delegation.rework_requested"
    | "delegation.accepted"
    | "delegation.revoked"
    | "member.revoked"
    | "project.member_removed"
    | "member.offboarded"
    | "channel.membership_revoked";
  hubDelegationId?: string | null;
  hubChannelId?: string | null;
  payload: Record<string, unknown>;
}

/**
 * Public contract gateway to Hub 005 (`/api/v1/collab/*`).
 * Always absent (`null`) in personal mode so standalone personal servers make zero Hub calls.
 */
export interface EnterpriseHubCollabGateway {
  listDirectory(
    query: { projectId?: string | null; query?: string | null },
    auth: HubCollabAuthContext
  ): Promise<{ entries: EnterpriseDirectoryEntry[]; policyState?: string }>;
  listChannels(
    query: { projectId?: string | null },
    auth: HubCollabAuthContext
  ): Promise<{ channels: HubEnterpriseChannelSummary[] }>;
  syncChannelMessages(
    input: { hubChannelId: string; afterSequence: string; limit?: number },
    auth: HubCollabAuthContext
  ): Promise<HubChannelSyncResponse>;
  postChannelMessage(
    input: { hubChannelId: string; clientId: string; content: string; metadata?: Record<string, unknown> },
    auth: HubCollabAuthContext
  ): Promise<HubChannelMessageItem>;
  createDelegation(
    payload: HubCreateDelegationPayload,
    auth: HubCollabAuthContext
  ): Promise<HubCreateDelegationResponse>;
  decideDelegation(
    payload: HubDecideDelegationPayload,
    auth: HubCollabAuthContext
  ): Promise<HubDecideDelegationResponse>;
  forwardDelegation(
    payload: HubForwardDelegationPayload,
    auth: HubCollabAuthContext
  ): Promise<HubForwardDelegationResponse>;
  submitProgress(
    payload: HubDelegationProgressPayload,
    auth: HubCollabAuthContext
  ): Promise<{ accepted: boolean; lateRejected?: boolean }>;
  submitDelivery(
    payload: HubDelegationDeliveryPayload,
    auth: HubCollabAuthContext
  ): Promise<{ accepted: boolean; deliveryVersion: number; lateRejected?: boolean }>;
  acceptOrReworkDelegation(
    payload: HubDelegationAcceptancePayload,
    auth: HubCollabAuthContext
  ): Promise<HubDelegationAcceptanceResponse>;
  getAutoAcceptPolicy(auth: HubCollabAuthContext): Promise<HubAutoAcceptPolicy>;
  syncAutoAcceptRule(
    payload: HubAutoAcceptRuleSyncPayload,
    auth: HubCollabAuthContext
  ): Promise<{ hubRuleId: string; enterpriseAllowed: boolean }>;
  syncHandoverManifest(
    input: { payload: MinimalHandoverManifestPayload; deliveryKey: string },
    auth?: HubCollabAuthContext
  ): Promise<{ synced: boolean; manifestRevision: number; syncedAt: string }>;
  fetchHandoverManifest(
    input: { outcomeRef: string },
    auth: HubCollabAuthContext
  ): Promise<HubHandoverManifestFetchResponse>;
  ackRevocationAbort(
    payload: HubRevocationAbortAckPayload,
    auth?: HubCollabAuthContext
  ): Promise<{ acknowledged: boolean }>;
  pollCollabEvents(
    input: { afterEventId?: string | null },
    auth?: HubCollabAuthContext
  ): Promise<{ events: HubCollabInboundEvent[] }>;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const KNOWN_COLLAB_ERROR_SET = new Set<string>(ENTERPRISE_COLLAB_ERROR_CODES);

const normalizeCollabErrorCode = (raw: unknown, status: number): EnterpriseCollabErrorCode => {
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (KNOWN_COLLAB_ERROR_SET.has(normalized)) {
      return normalized as EnterpriseCollabErrorCode;
    }
    if (normalized === "policy_unconfirmed" || normalized === "hub_unreachable") {
      return "hub_unreachable_fail_closed";
    }
    if (normalized === "owner_revoked" || normalized === "member_revoked") {
      return "delegation_revoked";
    }
  }
  if (status === 403) return "delegation_acceptance_forbidden";
  if (status === 404) return "delegation_not_found";
  if (status === 409) return "delegation_invalid_transition";
  return "hub_unreachable_fail_closed";
};

const parseHubError = (body: unknown, status: number): ApiError => {
  const record =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;
  const nested =
    record?.error && typeof record.error === "object" && !Array.isArray(record.error)
      ? (record.error as Record<string, unknown>)
      : record;
  const nestedDetails =
    nested?.details && typeof nested.details === "object" && !Array.isArray(nested.details)
      ? (nested.details as Record<string, unknown>)
      : undefined;
  const rawCode = nested?.code ?? nestedDetails?.hubErrorCode;
  const code = normalizeCollabErrorCode(rawCode, status);
  const message =
    typeof nested?.message === "string" && nested.message.trim()
      ? nested.message.trim()
      : `Enterprise Hub collaboration request failed with HTTP ${status}`;
  return new ApiError(status >= 400 ? status : 503, code, message, {
    ...(nestedDetails ?? {}),
    ...(typeof rawCode === "string" ? { hubErrorCode: rawCode } : {}),
  });
};

/**
 * Strips any remote bot identifiers or direct-chat links from Hub directory responses
 * so colleagues are strictly represented as collaboration targets, never controllable bots.
 */
export const sanitizeDirectoryEntry = (raw: Record<string, unknown>): EnterpriseDirectoryEntry => {
  const role: EnterpriseChannelMemberRole =
    raw.role === "project_owner" || raw.role === "guest" ? raw.role : "member";
  return {
    userId: String(raw.userId ?? ""),
    displayName: String(raw.displayName ?? raw.name ?? raw.userId ?? ""),
    department: typeof raw.department === "string" ? raw.department : null,
    title: typeof raw.title === "string" ? raw.title : null,
    role,
    projectIds: Array.isArray(raw.projectIds)
      ? raw.projectIds.filter((item): item is string => typeof item === "string")
      : [],
    delegatable: role === "guest" ? false : Boolean(raw.delegatable ?? true),
    controllableBot: false,
  };
};

export class EnterpriseHubCollabClient implements EnterpriseHubCollabGateway {
  private readonly getEnv: () => NodeJS.ProcessEnv;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: EnterpriseHubCollabClientOptions = {}) {
    this.getEnv = options.env ?? (() => process.env);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const config = getServerSpaceConfig(this.getEnv());
    if (config.spaceKind !== "enterprise") {
      throw new ApiError(
        403,
        "enterprise_collab_disabled",
        "EnterpriseHubCollabClient cannot be instantiated in personal mode"
      );
    }
  }

  private requireEnterpriseConfig(): ServerSpaceConfig & { hubUrl: string; enterpriseId: string } {
    const config = getServerSpaceConfig(this.getEnv());
    if (config.spaceKind !== "enterprise") {
      throw new ApiError(
        403,
        "enterprise_collab_disabled",
        "Enterprise collaboration is disabled in personal mode"
      );
    }
    if (!config.hubUrl || !config.enterpriseId) {
      throw new ApiError(
        503,
        "hub_unreachable_fail_closed",
        "Enterprise Hub URL or enterprise identity is not configured"
      );
    }
    return config as ServerSpaceConfig & { hubUrl: string; enterpriseId: string };
  }

  private headers(config: ServerSpaceConfig, auth?: HubCollabAuthContext): HeadersInit {
    const userBearer = auth?.bearerToken?.trim() || null;
    const internalToken = config.hubInstanceToken?.trim() || null;
    const token = userBearer || internalToken;
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const rawUser = auth?.actorUserId?.trim() || null;
    const resolvedMemberId =
      rawUser && uuidPattern.test(rawUser)
        ? rawUser
        : config.enterpriseOwnerUserId ?? rawUser;
    return {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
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
      ...(auth?.actorRole ? { "x-enterprise-actor-role": auth.actorRole } : {}),
    };
  }

  private async requestJson<T>(
    path: string,
    init: RequestInit,
    auth?: HubCollabAuthContext
  ): Promise<T> {
    const config = this.requireEnterpriseConfig();
    let response: Response;
    try {
      response = await this.fetchImpl(`${config.hubUrl}${path}`, {
        ...init,
        headers: {
          ...this.headers(config, auth),
          ...(init.headers ?? {}),
        },
        signal: init.signal ?? AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new ApiError(
        503,
        "hub_unreachable_fail_closed",
        `Enterprise Hub collaboration service is unreachable: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }

    const body = await response.json().catch(() => null);
    if (!response.ok) {
      throw parseHubError(body, response.status);
    }
    return body as T;
  }

  async listDirectory(
    query: { projectId?: string | null; query?: string | null },
    auth: HubCollabAuthContext
  ): Promise<{ entries: EnterpriseDirectoryEntry[]; policyState?: string }> {
    const params = new URLSearchParams();
    if (query.projectId) params.set("projectId", query.projectId);
    if (query.query) params.set("q", query.query);
    const qs = params.toString();
    const result = await this.requestJson<{ entries?: unknown[]; items?: unknown[]; policyState?: string }>(
      `/api/v1/collab/directory${qs ? `?${qs}` : ""}`,
      { method: "GET" },
      auth
    );
    const rawEntries = Array.isArray(result?.entries)
      ? result.entries
      : Array.isArray(result?.items)
        ? result.items
        : [];
    const entries = rawEntries
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item))
      .map(sanitizeDirectoryEntry);
    return { entries, policyState: result?.policyState };
  }

  async listChannels(
    query: { projectId?: string | null },
    auth: HubCollabAuthContext
  ): Promise<{ channels: HubEnterpriseChannelSummary[] }> {
    const params = new URLSearchParams();
    if (query.projectId) params.set("projectId", query.projectId);
    const qs = params.toString();
    const result = await this.requestJson<{ channels?: HubEnterpriseChannelSummary[] }>(
      `/api/v1/collab/channels${qs ? `?${qs}` : ""}`,
      { method: "GET" },
      auth
    );
    return { channels: Array.isArray(result?.channels) ? result.channels : [] };
  }

  async syncChannelMessages(
    input: { hubChannelId: string; afterSequence: string; limit?: number },
    auth: HubCollabAuthContext
  ): Promise<HubChannelSyncResponse> {
    const params = new URLSearchParams({ afterSequence: input.afterSequence });
    if (input.limit) params.set("limit", String(input.limit));
    return this.requestJson<HubChannelSyncResponse>(
      `/api/v1/collab/channels/${encodeURIComponent(input.hubChannelId)}/messages?${params.toString()}`,
      { method: "GET" },
      auth
    );
  }

  async postChannelMessage(
    input: { hubChannelId: string; clientId: string; content: string; metadata?: Record<string, unknown> },
    auth: HubCollabAuthContext
  ): Promise<HubChannelMessageItem> {
    return this.requestJson<HubChannelMessageItem>(
      `/api/v1/collab/channels/${encodeURIComponent(input.hubChannelId)}/messages`,
      {
        method: "POST",
        body: JSON.stringify({
          clientId: input.clientId,
          content: input.content,
          ...(input.metadata ? { metadata: input.metadata } : {}),
        }),
      },
      auth
    );
  }

  async createDelegation(
    payload: HubCreateDelegationPayload,
    auth: HubCollabAuthContext
  ): Promise<HubCreateDelegationResponse> {
    return this.requestJson<HubCreateDelegationResponse>(
      "/api/v1/collab/delegations",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
      auth
    );
  }

  async decideDelegation(
    payload: HubDecideDelegationPayload,
    auth: HubCollabAuthContext
  ): Promise<HubDecideDelegationResponse> {
    return this.requestJson<HubDecideDelegationResponse>(
      `/api/v1/collab/delegations/${encodeURIComponent(payload.hubDelegationId)}/decision`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
      auth
    );
  }

  async forwardDelegation(
    payload: HubForwardDelegationPayload,
    auth: HubCollabAuthContext
  ): Promise<HubForwardDelegationResponse> {
    return this.requestJson<HubForwardDelegationResponse>(
      `/api/v1/collab/delegations/${encodeURIComponent(payload.parentDelegationId)}/forward`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
      auth
    );
  }

  async submitProgress(
    payload: HubDelegationProgressPayload,
    auth: HubCollabAuthContext
  ): Promise<{ accepted: boolean; lateRejected?: boolean }> {
    return this.requestJson<{ accepted: boolean; lateRejected?: boolean }>(
      `/api/v1/collab/delegations/${encodeURIComponent(payload.hubDelegationId)}/progress`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
      auth
    );
  }

  async submitDelivery(
    payload: HubDelegationDeliveryPayload,
    auth: HubCollabAuthContext
  ): Promise<{ accepted: boolean; deliveryVersion: number; lateRejected?: boolean }> {
    return this.requestJson<{ accepted: boolean; deliveryVersion: number; lateRejected?: boolean }>(
      `/api/v1/collab/delegations/${encodeURIComponent(payload.hubDelegationId)}/deliver`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
      auth
    );
  }

  async acceptOrReworkDelegation(
    payload: HubDelegationAcceptancePayload,
    auth: HubCollabAuthContext
  ): Promise<HubDelegationAcceptanceResponse> {
    return this.requestJson<HubDelegationAcceptanceResponse>(
      `/api/v1/collab/delegations/${encodeURIComponent(payload.hubDelegationId)}/acceptance`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
      auth
    );
  }

  async getAutoAcceptPolicy(auth: HubCollabAuthContext): Promise<HubAutoAcceptPolicy> {
    return this.requestJson<HubAutoAcceptPolicy>(
      "/api/v1/collab/auto-accept-policy",
      { method: "GET" },
      auth
    );
  }

  async syncAutoAcceptRule(
    payload: HubAutoAcceptRuleSyncPayload,
    auth: HubCollabAuthContext
  ): Promise<{ hubRuleId: string; enterpriseAllowed: boolean }> {
    return this.requestJson<{ hubRuleId: string; enterpriseAllowed: boolean }>(
      "/api/v1/collab/auto-accept-rules",
      {
        method: "PUT",
        body: JSON.stringify(payload),
      },
      auth
    );
  }

  async syncHandoverManifest(
    input: { payload: MinimalHandoverManifestPayload; deliveryKey: string },
    auth?: HubCollabAuthContext
  ): Promise<{ synced: boolean; manifestRevision: number; syncedAt: string }> {
    return this.requestJson<{ synced: boolean; manifestRevision: number; syncedAt: string }>(
      `/api/v1/collab/handover-manifests/${encodeURIComponent(input.payload.outcomeRef)}`,
      {
        method: "PUT",
        body: JSON.stringify({
          deliveryKey: input.deliveryKey,
          manifest: input.payload,
        }),
      },
      auth
    );
  }

  async fetchHandoverManifest(
    input: { outcomeRef: string },
    auth: HubCollabAuthContext
  ): Promise<HubHandoverManifestFetchResponse> {
    return this.requestJson<HubHandoverManifestFetchResponse>(
      `/api/v1/collab/handover-manifests/${encodeURIComponent(input.outcomeRef)}`,
      { method: "GET" },
      auth
    );
  }

  async ackRevocationAbort(
    payload: HubRevocationAbortAckPayload,
    auth?: HubCollabAuthContext
  ): Promise<{ acknowledged: boolean }> {
    return this.requestJson<{ acknowledged: boolean }>(
      "/api/v1/collab/revocations/abort-ack",
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
      auth
    );
  }

  async pollCollabEvents(
    input: { afterEventId?: string | null },
    auth?: HubCollabAuthContext
  ): Promise<{ events: HubCollabInboundEvent[] }> {
    const params = new URLSearchParams();
    if (input.afterEventId) params.set("afterEventId", input.afterEventId);
    const qs = params.toString();
    const result = await this.requestJson<{ events?: HubCollabInboundEvent[] }>(
      `/api/v1/collab/events${qs ? `?${qs}` : ""}`,
      { method: "GET" },
      auth
    );
    return { events: Array.isArray(result?.events) ? result.events : [] };
  }
}

/**
 * Instantiates the Hub collaboration client ONLY in enterprise mode.
 * Returns `null` in personal mode so personal servers never instantiate or call Hub.
 */
export const createEnterpriseHubCollabClient = (
  options: EnterpriseHubCollabClientOptions = {}
): EnterpriseHubCollabClient | null => {
  const getEnv = options.env ?? (() => process.env);
  const config = getServerSpaceConfig(getEnv());
  if (config.spaceKind !== "enterprise") {
    return null;
  }
  return new EnterpriseHubCollabClient(options);
};
