export const ENTERPRISE_COLLAB_ERROR_CODES = [
  "enterprise_collab_disabled",
  "delegation_scope_exceeded",
  "delegation_origin_mismatch",
  "delegation_already_accepted",
  "delegation_revoked",
  "guest_action_forbidden",
  "hub_unreachable_fail_closed",
  "delegation_not_found",
  "delegation_invalid_transition",
  "delegation_late_receipt_rejected",
  "delegation_acceptance_forbidden",
] as const;
export type EnterpriseCollabErrorCode = (typeof ENTERPRISE_COLLAB_ERROR_CODES)[number];

export const ENTERPRISE_CHANNEL_MEMBER_ROLES = [
  "member",
  "project_owner",
  "guest",
] as const;
export type EnterpriseChannelMemberRole = (typeof ENTERPRISE_CHANNEL_MEMBER_ROLES)[number];

export const ENTERPRISE_DELEGATION_DIRECTIONS = ["outbound", "inbound"] as const;
export type EnterpriseDelegationDirection = (typeof ENTERPRISE_DELEGATION_DIRECTIONS)[number];

export const ENTERPRISE_DELEGATION_STATUSES = [
  "pending_acceptance",
  "accepted",
  "in_progress",
  "paused_policy",
  "delivered",
  "rework_requested",
  "verified_accepted",
  "rejected",
  "cancelled",
  "revoked_aborted",
] as const;
export type EnterpriseDelegationStatus = (typeof ENTERPRISE_DELEGATION_STATUSES)[number];

export interface EnterpriseDirectoryEntry {
  userId: string;
  displayName: string;
  department?: string | null;
  title?: string | null;
  role: EnterpriseChannelMemberRole;
  projectIds?: string[];
  delegatable: boolean;
  /** Directory entries represent colleagues, never directly controllable remote bots. */
  controllableBot: false;
}

export interface DelegationScope {
  projectId?: string | null;
  allowedResources: string[];
  prohibitedActions?: string[];
  dataClassification?: string | null;
  allowForwarding?: boolean;
  maxForwardDepth?: number;
}

export interface OriginChain {
  originInitiatorUserId: string;
  originOutcomeRef: string;
  originScopeCeiling: DelegationScope;
  hopCount: number;
  parentDelegationId?: string | null;
  hopUserIds?: string[];
}

export interface DelegationCriterionInput {
  statement: string;
  required: boolean;
  verificationMethod?: "human_review" | "deterministic_check";
}

export interface CreateDelegationRequest {
  idempotencyKey: string;
  outcomeId?: string | null;
  workItemId?: string | null;
  contractRevisionId?: string | null;
  assigneeUserId: string;
  costCenterOrProject: string;
  purpose: string;
  scope: DelegationScope;
  expectedDeliverable: string;
  acceptanceCriteria: DelegationCriterionInput[];
  dueAt?: string | null;
}

export interface DelegationDecisionRequest {
  decision: "accept" | "accept_narrowed" | "reject";
  narrowedScope?: DelegationScope;
  executorBotId?: string;
  reason?: string;
  autoAcceptedRuleId?: string | null;
}

export interface ForwardDelegationRequest {
  idempotencyKey: string;
  parentDelegationId: string;
  originChain: OriginChain;
  assigneeUserId: string;
  costCenterOrProject: string;
  purpose: string;
  scope: DelegationScope;
  expectedDeliverable: string;
  acceptanceCriteria: DelegationCriterionInput[];
  dueAt?: string | null;
}

export interface DelegationAuthorizedEvidenceRef {
  evidenceId: string;
  title: string;
  summary: string;
  contentHash: string;
  sourceType: string;
}

/** Allow-listed outbound delivery payload; private chat, memory, and raw files are excluded. */
export interface DelegationDeliveryPayload {
  delegationId: string;
  deliveryVersion: number;
  summaryText: string;
  authorizedEvidenceRefs: DelegationAuthorizedEvidenceRef[];
  uncoveredGaps: string[];
  progressMilestone?: string | null;
  needsVerification?: boolean;
}

export interface DelegationAcceptanceRequest {
  decision: "accept" | "request_rework";
  expectedAcceptanceLockVersion: number;
  comment?: string;
  reworkInstructions?: string;
}

export interface MinimalHandoverManifestPayload {
  schemaVersion: 1;
  outcomeRef: string;
  enterpriseId: string;
  ownerUserId: string;
  title: string;
  goalSummary: string;
  acceptanceCriteriaSnapshot: Array<{
    ordinal: number;
    statement: string;
    required: boolean;
    verificationMethod: "human_review" | "deterministic_check";
  }>;
  openWorkItems: Array<{
    workItemId: string;
    title: string;
    status: string;
    executorType: string;
  }>;
  activeDelegations: Array<{
    hubDelegationId: string;
    originInitiatorUserId: string;
    senderUserId: string;
    assigneeUserId: string;
    status: EnterpriseDelegationStatus;
    needsVerification?: boolean;
  }>;
  authorizedEvidenceRefs: DelegationAuthorizedEvidenceRef[];
  materialGaps: string[];
  pendingVerificationItems: Array<{
    itemId: string;
    summary: string;
    occurredAt: string;
  }>;
  manifestRevision: number;
  updatedAt: string;
}

/**
 * Validates that a forwarded delegation preserves the immutable origin initiator/outcome
 * and monotonically narrows `allowedResources` within the parent's scope ceiling.
 */
export const validateForwardDelegationOriginChain = (
  parent: OriginChain,
  forward: ForwardDelegationRequest
): { valid: true } | { valid: false; code: EnterpriseCollabErrorCode; message: string } => {
  if (
    forward.originChain.originInitiatorUserId !== parent.originInitiatorUserId ||
    forward.originChain.originOutcomeRef !== parent.originOutcomeRef
  ) {
    return {
      valid: false,
      code: "delegation_origin_mismatch",
      message: "Forwarded delegation must preserve originInitiatorUserId and originOutcomeRef",
    };
  }
  const ceilingResources = new Set(parent.originScopeCeiling.allowedResources);
  const exceedsCeiling = forward.scope.allowedResources.some((res) => !ceilingResources.has(res));
  if (exceedsCeiling) {
    return {
      valid: false,
      code: "delegation_scope_exceeded",
      message: "Forwarded delegation scope exceeds original scope ceiling",
    };
  }
  if (
    parent.originScopeCeiling.projectId &&
    forward.scope.projectId &&
    forward.scope.projectId !== parent.originScopeCeiling.projectId
  ) {
    return {
      valid: false,
      code: "delegation_scope_exceeded",
      message: "Forwarded delegation cannot cross outside the origin project",
    };
  }
  return { valid: true };
};
