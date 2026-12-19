import type {
  CreateDelegationRequest,
  DelegationAcceptanceRequest,
  DelegationAuthorizedEvidenceRef,
  DelegationCriterionInput,
  DelegationScope,
  EnterpriseChannelMemberRole,
  EnterpriseDelegationDirection,
  EnterpriseDelegationStatus,
  EnterpriseDirectoryEntry,
  MinimalHandoverManifestPayload,
  OriginChain,
} from "@outcomego/contracts/enterprise-collaboration";
import { OutcomeGoClientError, type createJsonTransport } from "./http";

type Transport = ReturnType<typeof createJsonTransport>;

export interface EnterpriseDirectoryQuery {
  projectId?: string | null;
  query?: string | null;
}

export interface EnterpriseDirectoryResponse {
  entries: EnterpriseDirectoryEntry[];
  policyState?: string;
}

export interface EnterpriseChannelPermissions {
  canPost: boolean;
  canDelegate: boolean;
  canForward: boolean;
  revoked: boolean;
  revokedReason: string | null;
  [key: string]: unknown;
}

export interface EnterpriseChannelProjectionView {
  channelId: string;
  hubChannelId: string;
  enterpriseId: string;
  projectId: string | null;
  name: string;
  description: string;
  memberRole: EnterpriseChannelMemberRole;
  permissions: EnterpriseChannelPermissions;
  lastSyncedSequence: string;
  historyVisibleFromSeq: string;
  archivedAt: string | null;
  revoked: boolean;
}

export interface EnterpriseChannelListQuery {
  projectId?: string | null;
  refresh?: boolean;
}

export interface EnterpriseChannelSyncResult {
  channel: EnterpriseChannelProjectionView;
  syncedCount: number;
  skippedDuplicateCount: number;
  skippedHistoryFloorCount: number;
  lastSyncedSequence: string;
  revoked: boolean;
  revokedReason: string | null;
}

export interface PostEnterpriseChannelMessageInput {
  clientId: string;
  content: string;
  metadata?: Record<string, unknown>;
}

export interface PostEnterpriseChannelMessageResult {
  channelId: string;
  hubChannelId: string;
  messageId: string;
  hubMessageId: string;
  sequence?: string;
  duplicate?: boolean;
}

export interface HandoverManifestConfirmationInput {
  confirmed: boolean;
  goalSummary?: string;
  materialGaps?: string[];
  authorizedEvidenceRefs?: DelegationAuthorizedEvidenceRef[];
}

export interface CreateEnterpriseDelegationInput extends CreateDelegationRequest {
  dueAt: string;
  riskLevel?: "low" | "medium" | "high";
  handoverManifestConfirmed?: boolean;
  handoverManifestConfirmation?: HandoverManifestConfirmationInput;
}

export interface EnterpriseDelegationDecisionInput {
  decision: "accept" | "accept_narrowed" | "narrow_accept" | "reject";
  narrowedScope?: DelegationScope;
  executorBotId?: string;
  reason?: string;
  autoAcceptedRuleId?: string | null;
}

export interface EnterpriseForwardDelegationInput {
  idempotencyKey: string;
  parentDelegationId?: string;
  originChain?: Partial<OriginChain>;
  originInitiatorUserId?: string;
  originOutcomeRef?: string;
  originScopeCeiling?: DelegationScope;
  assigneeUserId: string;
  costCenterOrProject: string;
  purpose: string;
  scope: DelegationScope;
  expectedDeliverable: string;
  acceptanceCriteria: DelegationCriterionInput[];
  dueAt: string;
  riskLevel?: "low" | "medium" | "high";
}

export interface EnterpriseDelegationProgressInput {
  progressMilestone: string;
  percentComplete?: number | null;
  statusNote?: string | null;
  blockedReason?: string | null;
}

export interface EnterpriseDelegationProgressResult {
  accepted: boolean;
  status: EnterpriseDelegationStatus;
  lateRejected: boolean;
}

export interface EnterpriseDelegationDeliveryInput {
  summaryText: string;
  authorizedEvidenceRefs?: DelegationAuthorizedEvidenceRef[];
  uncoveredGaps?: string[];
  progressMilestone?: string | null;
  needsVerification?: boolean;
  deliveryVersion?: number;
}

export interface EnterpriseDelegationAcceptanceInput extends DelegationAcceptanceRequest {
  reworkScope?: DelegationScope;
  scopeExpanded?: boolean;
  criterionId?: string;
}

export interface LateReceiptNotice {
  type: "late_progress" | "late_delivery";
  hubEventId: string;
  receivedAt: string;
  deliveryVersion?: number;
  expectedAcceptanceLockVersion?: number;
  currentAcceptanceLockVersion: number;
  summary: string;
}

export interface EnterpriseDelegationView {
  id: string;
  hubDelegationId: string;
  direction: EnterpriseDelegationDirection;
  enterpriseId: string;
  outcomeId: string | null;
  workItemId: string | null;
  contractRevisionId: string | null;
  originInitiatorUserId: string;
  originOutcomeRef: string;
  originScopeCeiling: DelegationScope;
  parentDelegationId: string | null;
  senderUserId: string;
  assigneeUserId: string;
  executorBotId: string | null;
  costCenterOrProject: string;
  purpose: string;
  scope: DelegationScope;
  expectedDeliverable: string;
  acceptanceCriteria: DelegationCriterionInput[];
  dueAt: string | null;
  status: EnterpriseDelegationStatus;
  acceptanceLockVersion: number;
  reworkRound: number;
  latestDeliveryVersion: number;
  needsVerification: boolean;
  lateReceiptNotices: LateReceiptNotice[];
  idempotencyKey: string;
  revocationReason: string | null;
  createdAt: string;
  updatedAt: string;
  deliverySummary?: string | null;
  authorizedEvidenceRefs?: DelegationAuthorizedEvidenceRef[];
  uncoveredGaps?: string[];
  evidenceRestricted?: boolean;
}

export interface EnterpriseAutoAcceptRuleView {
  id: string;
  enterpriseId: string;
  ownerUserId: string;
  name: string;
  allowedSenderUserIds: string[];
  allowedProjectIds: string[];
  maxRiskLevel: "low";
  executorBotId: string | null;
  enabled: boolean;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertEnterpriseAutoAcceptRuleInput {
  id?: string;
  name: string;
  allowedSenderUserIds: string[];
  allowedProjectIds: string[];
  maxRiskLevel?: "low";
  executorBotId?: string | null;
  enabled: boolean;
  expiresAt?: string | null;
}

export interface EnterpriseHandoverManifestView {
  id: string;
  outcomeId: string;
  enterpriseId: string;
  outcomeRef: string;
  ownerUserId: string;
  manifestRevision: number;
  payload: MinimalHandoverManifestPayload;
  contentHash: string;
  syncStatus: string;
  lastSyncedAt: string | null;
  updatedAt: string;
}

export interface EnterpriseSuccessorContinuationResult {
  outcomeId: string;
  outcomeRef: string;
  enterpriseId: string;
  successorUserId: string;
  originalOwnerUserId: string | null;
  manifestRevision: number;
  rehydratedDelegationCount: number;
  pendingVerificationCount: number;
}

export interface EnterpriseOutboxFlushResult {
  processed: number;
  delivered: number;
  failed: number;
}

export interface EnterpriseDelegationListFilter {
  direction?: EnterpriseDelegationDirection;
  status?: EnterpriseDelegationStatus | string;
  outcomeId?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const requireNonEmptyId = (value: string, label: string): string => {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new OutcomeGoClientError(`${label} is required`, "invalid_request");
  }
  return trimmed;
};

/**
 * Allow-list projection for enterprise directory entries.
 * Never exposes `botId`, direct-DM channel IDs, or remote bot control surfaces.
 */
export const sanitizeEnterpriseDirectoryEntry = (raw: unknown): EnterpriseDirectoryEntry => {
  const record = isRecord(raw) ? raw : {};
  const role: EnterpriseChannelMemberRole =
    record.role === "project_owner" || record.role === "guest" ? record.role : "member";
  const projectIds = Array.isArray(record.projectIds)
    ? record.projectIds.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : undefined;
  return {
    userId: typeof record.userId === "string" ? record.userId.trim() : "",
    displayName: typeof record.displayName === "string" ? record.displayName.trim() : "",
    department: typeof record.department === "string" ? record.department : null,
    title: typeof record.title === "string" ? record.title : null,
    role,
    ...(projectIds ? { projectIds } : {}),
    delegatable: role === "guest" ? false : Boolean(record.delegatable),
    controllableBot: false,
  };
};

/**
 * Client for Spec 017.3 cross-employee collaboration routes (`/api/enterprise/collab/*`).
 * Callers must only invoke this client when `spaceKind === "enterprise"`.
 */
export const createEnterpriseCollabClient = (transport: Transport) => ({
  listDirectory: async (
    query: EnterpriseDirectoryQuery = {},
    signal?: AbortSignal
  ): Promise<EnterpriseDirectoryResponse> => {
    const params = new URLSearchParams();
    if (query.projectId?.trim()) params.set("projectId", query.projectId.trim());
    if (query.query?.trim()) params.set("q", query.query.trim());
    const qs = params.toString();
    const raw = await transport.request<unknown>(
      `/api/enterprise/collab/directory${qs ? `?${qs}` : ""}`,
      { signal }
    );
    const record = isRecord(raw) ? raw : {};
    const entries = Array.isArray(record.entries)
      ? record.entries.map(sanitizeEnterpriseDirectoryEntry).filter((entry) => entry.userId.length > 0)
      : [];
    return {
      entries,
      ...(typeof record.policyState === "string" ? { policyState: record.policyState } : {}),
    };
  },

  listChannels: (
    query: EnterpriseChannelListQuery = {},
    signal?: AbortSignal
  ): Promise<{ channels: EnterpriseChannelProjectionView[] }> => {
    const params = new URLSearchParams();
    if (query.projectId?.trim()) params.set("projectId", query.projectId.trim());
    if (query.refresh) params.set("refresh", "1");
    const qs = params.toString();
    return transport.request<{ channels: EnterpriseChannelProjectionView[] }>(
      `/api/enterprise/collab/channels${qs ? `?${qs}` : ""}`,
      { signal }
    );
  },

  syncChannel: (
    hubChannelId: string,
    options: { limit?: number } = {},
    signal?: AbortSignal
  ): Promise<EnterpriseChannelSyncResult> => {
    const id = requireNonEmptyId(hubChannelId, "hubChannelId");
    return transport.request<EnterpriseChannelSyncResult>(
      `/api/enterprise/collab/channels/${encodeURIComponent(id)}/sync`,
      {
        method: "POST",
        signal,
        body: JSON.stringify(
          typeof options.limit === "number" ? { limit: options.limit } : {}
        ),
      }
    );
  },

  postChannelMessage: (
    channelIdOrHubId: string,
    input: PostEnterpriseChannelMessageInput,
    signal?: AbortSignal
  ): Promise<PostEnterpriseChannelMessageResult> => {
    const id = requireNonEmptyId(channelIdOrHubId, "channelId");
    const content = input.content.trim();
    if (!content) {
      throw new OutcomeGoClientError("Message content is required", "invalid_request");
    }
    return transport.request<PostEnterpriseChannelMessageResult>(
      `/api/enterprise/collab/channels/${encodeURIComponent(id)}/messages`,
      {
        method: "POST",
        signal,
        body: JSON.stringify({
          clientId: input.clientId,
          content,
          ...(input.metadata ? { metadata: input.metadata } : {}),
        }),
      }
    );
  },

  listDelegations: (
    filter: EnterpriseDelegationListFilter = {},
    signal?: AbortSignal
  ): Promise<{ delegations: EnterpriseDelegationView[] }> => {
    const params = new URLSearchParams();
    if (filter.direction) params.set("direction", filter.direction);
    if (filter.status?.trim()) params.set("status", filter.status.trim());
    if (filter.outcomeId?.trim()) params.set("outcomeId", filter.outcomeId.trim());
    const qs = params.toString();
    return transport.request<{ delegations: EnterpriseDelegationView[] }>(
      `/api/enterprise/collab/delegations${qs ? `?${qs}` : ""}`,
      { signal }
    );
  },

  getDelegation: (
    delegationId: string,
    options: { direction?: EnterpriseDelegationDirection } = {},
    signal?: AbortSignal
  ): Promise<EnterpriseDelegationView> => {
    const id = requireNonEmptyId(delegationId, "delegationId");
    const params = new URLSearchParams();
    if (options.direction) params.set("direction", options.direction);
    const qs = params.toString();
    return transport.request<EnterpriseDelegationView>(
      `/api/enterprise/collab/delegations/${encodeURIComponent(id)}${qs ? `?${qs}` : ""}`,
      { signal }
    );
  },

  createDelegation: (
    input: CreateEnterpriseDelegationInput,
    signal?: AbortSignal
  ): Promise<EnterpriseDelegationView> => {
    if (!input.assigneeUserId.trim()) {
      throw new OutcomeGoClientError("assigneeUserId is required", "invalid_request");
    }
    if (!input.purpose.trim() || !input.costCenterOrProject.trim() || !input.expectedDeliverable.trim()) {
      throw new OutcomeGoClientError(
        "purpose, costCenterOrProject, and expectedDeliverable are required",
        "invalid_request"
      );
    }
    if (!input.dueAt.trim()) {
      throw new OutcomeGoClientError("dueAt is required", "invalid_request");
    }
    if (!Array.isArray(input.acceptanceCriteria) || input.acceptanceCriteria.length === 0) {
      throw new OutcomeGoClientError("At least one acceptance criterion is required", "invalid_request");
    }
    return transport.request<EnterpriseDelegationView>("/api/enterprise/collab/delegations", {
      method: "POST",
      signal,
      body: JSON.stringify(input),
    });
  },

  decideDelegation: (
    delegationId: string,
    input: EnterpriseDelegationDecisionInput,
    signal?: AbortSignal
  ): Promise<EnterpriseDelegationView> => {
    const id = requireNonEmptyId(delegationId, "delegationId");
    if (
      (input.decision === "accept_narrowed" || input.decision === "narrow_accept") &&
      (!input.narrowedScope || input.narrowedScope.allowedResources.length === 0)
    ) {
      throw new OutcomeGoClientError(
        "narrowedScope with at least one allowed resource is required",
        "invalid_request"
      );
    }
    return transport.request<EnterpriseDelegationView>(
      `/api/enterprise/collab/delegations/${encodeURIComponent(id)}/decision`,
      {
        method: "POST",
        signal,
        body: JSON.stringify(input),
      }
    );
  },

  forwardDelegation: (
    parentDelegationId: string,
    input: EnterpriseForwardDelegationInput,
    signal?: AbortSignal
  ): Promise<EnterpriseDelegationView> => {
    const id = requireNonEmptyId(parentDelegationId, "parentDelegationId");
    return transport.request<EnterpriseDelegationView>(
      `/api/enterprise/collab/delegations/${encodeURIComponent(id)}/forward`,
      {
        method: "POST",
        signal,
        body: JSON.stringify({ ...input, parentDelegationId: id }),
      }
    );
  },

  reportProgress: (
    delegationId: string,
    input: EnterpriseDelegationProgressInput,
    signal?: AbortSignal
  ): Promise<EnterpriseDelegationProgressResult> => {
    const id = requireNonEmptyId(delegationId, "delegationId");
    return transport.request<EnterpriseDelegationProgressResult>(
      `/api/enterprise/collab/delegations/${encodeURIComponent(id)}/progress`,
      {
        method: "POST",
        signal,
        body: JSON.stringify(input),
      }
    );
  },

  submitDelivery: (
    delegationId: string,
    payload: EnterpriseDelegationDeliveryInput,
    signal?: AbortSignal
  ): Promise<EnterpriseDelegationView> => {
    const id = requireNonEmptyId(delegationId, "delegationId");
    return transport.request<EnterpriseDelegationView>(
      `/api/enterprise/collab/delegations/${encodeURIComponent(id)}/deliver`,
      {
        method: "POST",
        signal,
        body: JSON.stringify(payload),
      }
    );
  },

  decideAcceptance: (
    delegationId: string,
    input: EnterpriseDelegationAcceptanceInput,
    signal?: AbortSignal
  ): Promise<EnterpriseDelegationView> => {
    const id = requireNonEmptyId(delegationId, "delegationId");
    if (input.decision === "request_rework" && !input.reworkInstructions?.trim() && !input.comment?.trim()) {
      throw new OutcomeGoClientError(
        "Rework instructions or comment are required when requesting rework",
        "invalid_request"
      );
    }
    return transport.request<EnterpriseDelegationView>(
      `/api/enterprise/collab/delegations/${encodeURIComponent(id)}/acceptance`,
      {
        method: "POST",
        signal,
        body: JSON.stringify(input),
      }
    );
  },

  listAutoAcceptRules: (
    signal?: AbortSignal
  ): Promise<{ rules: EnterpriseAutoAcceptRuleView[] }> =>
    transport.request<{ rules: EnterpriseAutoAcceptRuleView[] }>(
      "/api/enterprise/collab/auto-accept-rules",
      { signal }
    ),

  upsertAutoAcceptRule: (
    input: UpsertEnterpriseAutoAcceptRuleInput,
    signal?: AbortSignal
  ): Promise<EnterpriseAutoAcceptRuleView> => {
    if (!input.name.trim()) {
      throw new OutcomeGoClientError("Rule name is required", "invalid_request");
    }
    return transport.request<EnterpriseAutoAcceptRuleView>(
      "/api/enterprise/collab/auto-accept-rules",
      {
        method: "POST",
        signal,
        body: JSON.stringify({ ...input, maxRiskLevel: "low" }),
      }
    );
  },

  deleteAutoAcceptRule: (
    ruleId: string,
    signal?: AbortSignal
  ): Promise<{ deleted: true }> => {
    const id = requireNonEmptyId(ruleId, "ruleId");
    return transport.request<{ deleted: true }>(
      `/api/enterprise/collab/auto-accept-rules/${encodeURIComponent(id)}`,
      { method: "DELETE", signal }
    );
  },

  getHandoverManifest: (
    outcomeId: string,
    signal?: AbortSignal
  ): Promise<EnterpriseHandoverManifestView> => {
    const id = requireNonEmptyId(outcomeId, "outcomeId");
    return transport.request<EnterpriseHandoverManifestView>(
      `/api/enterprise/collab/outcomes/${encodeURIComponent(id)}/handover-manifest`,
      { signal }
    );
  },

  resumeHandoverManifest: (
    outcomeRef: string,
    signal?: AbortSignal
  ): Promise<EnterpriseSuccessorContinuationResult> => {
    const ref = requireNonEmptyId(outcomeRef, "outcomeRef");
    return transport.request<EnterpriseSuccessorContinuationResult>(
      `/api/enterprise/collab/handover-manifests/${encodeURIComponent(ref)}/resume`,
      { method: "POST", signal }
    );
  },

  flushOutbox: (signal?: AbortSignal): Promise<EnterpriseOutboxFlushResult> =>
    transport.request<EnterpriseOutboxFlushResult>("/api/enterprise/collab/outbox/flush", {
      method: "POST",
      signal,
    }),
});

export type EnterpriseCollabClient = ReturnType<typeof createEnterpriseCollabClient>;
