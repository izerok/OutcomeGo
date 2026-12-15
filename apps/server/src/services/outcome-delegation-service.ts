import { createHash } from "node:crypto";
import {
  ApiError,
  validateForwardDelegationOriginChain,
  type CreateDelegationRequest,
  type DelegationAcceptanceRequest,
  type DelegationAuthorizedEvidenceRef,
  type DelegationCriterionInput,
  type DelegationDecisionRequest,
  type DelegationScope,
  type EnterpriseDelegationStatus,
  type OriginChain,
} from "@outcomego/contracts";
import { COMPUTER_API_PATHS } from "@outcomego/contracts/service-protocol";
import { Prisma, type PrismaClient } from "@outcomego/db";
import { getServerSpaceConfig } from "../space-mode";
import { assertBotOwnership } from "./bot-ownership-guard";
import type { EnterpriseChannelService, EnterpriseCollabActor } from "./enterprise-channel-service";
import type {
  EnterpriseHubCollabGateway,
  HubCollabInboundEvent,
  HubRevocationAbortAckPayload,
} from "./enterprise-hub-collab-client";
import type { OutcomeHandoverManifestService } from "./outcome-handover-manifest-service";
import {
  assertLocalEvidenceRefsSafe,
  assertSafeOutboundText,
  sanitizeDelegationDeliveryPayload,
  type PendingVerificationItem,
} from "./outbound-collab-sanitizer";
import { appendEvent, type ComputerFetch, metadataRecord, toJson } from "./service-utils";

const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

const CLASSIFICATION_RANK: Record<string, number> = {
  public: 0,
  internal: 1,
  confidential: 2,
  restricted: 3,
};

const TERMINAL_STATUSES = new Set<string>([
  "verified_accepted",
  "rejected",
  "cancelled",
  "revoked_aborted",
]);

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
  decision: "accept" | "narrow_accept" | "accept_narrowed" | "reject";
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

export interface EnterpriseDelegationAcceptanceInput extends DelegationAcceptanceRequest {
  reworkScope?: DelegationScope;
  scopeExpanded?: boolean;
  criterionId?: string;
}

export interface UpsertAutoAcceptRuleInput {
  id?: string;
  name: string;
  allowedSenderUserIds: string[];
  allowedProjectIds: string[];
  maxRiskLevel?: "low";
  executorBotId?: string | null;
  enabled: boolean;
  expiresAt?: string | null;
}

export interface RevocationCommandInput {
  hubEventId?: string;
  enterpriseId?: string;
  reason: string;
  targetUserId?: string | null;
  projectId?: string | null;
  hubDelegationId?: string | null;
  eventType?: "delegation.revoked" | "member.revoked" | "project.member_removed" | "member.offboarded";
}

export interface RevocationAbortResult {
  duplicate: boolean;
  abortedDelegationIds: string[];
  cancelledRunIds: string[];
  needsVerificationDelegationIds: string[];
  truncatedChannelIds: string[];
  turnCancelCalls: string[];
  abortAckDelivered: boolean;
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

export interface DelegationView {
  id: string;
  hubDelegationId: string;
  direction: "outbound" | "inbound";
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
}

const parseScope = (raw: unknown): DelegationScope => {
  const record = metadataRecord(raw);
  const allowedResources = Array.isArray(record.allowedResources)
    ? record.allowedResources.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim())
    : [];
  const prohibitedActions = Array.isArray(record.prohibitedActions)
    ? record.prohibitedActions.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim())
    : undefined;
  return {
    projectId: typeof record.projectId === "string" && record.projectId.trim() ? record.projectId.trim() : null,
    allowedResources,
    ...(prohibitedActions ? { prohibitedActions } : {}),
    ...(record.dataClassification !== undefined
      ? { dataClassification: typeof record.dataClassification === "string" ? record.dataClassification : null }
      : {}),
    ...(typeof record.allowForwarding === "boolean" ? { allowForwarding: record.allowForwarding } : {}),
    ...(typeof record.maxForwardDepth === "number" && Number.isInteger(record.maxForwardDepth)
      ? { maxForwardDepth: record.maxForwardDepth }
      : {}),
  };
};

const canonicalScopeJson = (scope: DelegationScope): string =>
  JSON.stringify({
    projectId: scope.projectId ?? null,
    allowedResources: [...new Set(scope.allowedResources)].sort(),
    prohibitedActions: [...new Set(scope.prohibitedActions ?? [])].sort(),
    dataClassification: scope.dataClassification ?? null,
    allowForwarding: scope.allowForwarding ?? true,
    maxForwardDepth: scope.maxForwardDepth ?? null,
  });

/**
 * Checks that `child` is a monotonic subset of `parent` (never widens resources, project,
 * data classification, forwarding permission, or drops prohibited actions).
 */
export const isScopeSubset = (
  child: DelegationScope,
  parent: DelegationScope,
  options: { strict?: boolean; isForward?: boolean } = {}
): boolean => {
  if (child.allowedResources.length === 0) return false;
  const parentSet = new Set(parent.allowedResources);
  if (child.allowedResources.some((res) => !parentSet.has(res))) {
    return false;
  }
  if (parent.projectId) {
    if (!child.projectId || child.projectId !== parent.projectId) {
      return false;
    }
  }
  if (parent.prohibitedActions?.length) {
    const childProhibited = new Set(child.prohibitedActions ?? []);
    if (parent.prohibitedActions.some((action) => !childProhibited.has(action))) {
      return false;
    }
  }
  if (parent.allowForwarding === false && child.allowForwarding !== false) {
    return false;
  }
  if (parent.dataClassification) {
    if (!child.dataClassification) {
      return false;
    }
    const parentLevel = parent.dataClassification.toLowerCase();
    const childLevel = child.dataClassification.toLowerCase();
    if (childLevel !== parentLevel) {
      const parentRank = CLASSIFICATION_RANK[parentLevel];
      const childRank = CLASSIFICATION_RANK[childLevel];
      if (parentRank === undefined || childRank === undefined || childRank > parentRank) {
        return false;
      }
    }
  }
  if (options.isForward && parent.maxForwardDepth !== undefined) {
    if (parent.maxForwardDepth <= 0) return false;
    if (child.maxForwardDepth !== undefined && child.maxForwardDepth >= parent.maxForwardDepth) {
      return false;
    }
  }
  if (options.strict) {
    const childUnique = new Set(child.allowedResources);
    const parentUnique = new Set(parent.allowedResources);
    const hasFewerResources = childUnique.size < parentUnique.size;
    const addedProhibition = (child.prohibitedActions ?? []).some(
      (action) => !(parent.prohibitedActions ?? []).includes(action)
    );
    const disabledForwarding = parent.allowForwarding !== false && child.allowForwarding === false;
    return hasFewerResources || addedProhibition || disabledForwarding;
  }
  return true;
};

const validateRequiredCriteria = (criteria: unknown): DelegationCriterionInput[] => {
  if (!Array.isArray(criteria) || criteria.length === 0) {
    throw new ApiError(400, "invalid_request", "At least one acceptance criterion is required");
  }
  return criteria.map((item, idx) => {
    const rec = metadataRecord(item);
    const statement = typeof rec.statement === "string" ? rec.statement.trim() : "";
    if (!statement) {
      throw new ApiError(400, "invalid_request", `acceptanceCriteria[${idx}].statement is required`);
    }
    return {
      statement: assertSafeOutboundText(statement, `acceptanceCriteria[${idx}].statement`).slice(0, 1000),
      required: rec.required !== false,
      verificationMethod:
        rec.verificationMethod === "deterministic_check" ? "deterministic_check" : "human_review",
    };
  });
};

const toDelegationView = (row: {
  id: string;
  hubDelegationId: string;
  direction: string;
  enterpriseId: string;
  outcomeId: string | null;
  workItemId: string | null;
  contractRevisionId: string | null;
  originInitiatorUserId: string;
  originOutcomeRef: string;
  originScopeCeiling: Prisma.JsonValue;
  parentDelegationId: string | null;
  senderUserId: string;
  assigneeUserId: string;
  executorBotId: string | null;
  costCenterOrProject: string;
  purpose: string;
  scope: Prisma.JsonValue;
  expectedDeliverable: string;
  acceptanceCriteria: Prisma.JsonValue;
  dueAt: Date | null;
  status: string;
  acceptanceLockVersion: number;
  reworkRound: number;
  latestDeliveryVersion: number;
  needsVerification: boolean;
  lateReceiptNotices: Prisma.JsonValue;
  idempotencyKey: string;
  revocationReason: string | null;
  createdAt: Date;
  updatedAt: Date;
}): DelegationView => ({
  id: row.id,
  hubDelegationId: row.hubDelegationId,
  direction: row.direction === "inbound" ? "inbound" : "outbound",
  enterpriseId: row.enterpriseId,
  outcomeId: row.outcomeId,
  workItemId: row.workItemId,
  contractRevisionId: row.contractRevisionId,
  originInitiatorUserId: row.originInitiatorUserId,
  originOutcomeRef: row.originOutcomeRef,
  originScopeCeiling: parseScope(row.originScopeCeiling),
  parentDelegationId: row.parentDelegationId,
  senderUserId: row.senderUserId,
  assigneeUserId: row.assigneeUserId,
  executorBotId: row.executorBotId,
  costCenterOrProject: row.costCenterOrProject,
  purpose: row.purpose,
  scope: parseScope(row.scope),
  expectedDeliverable: row.expectedDeliverable,
  acceptanceCriteria: Array.isArray(row.acceptanceCriteria)
    ? (row.acceptanceCriteria as unknown as DelegationCriterionInput[])
    : [],
  dueAt: row.dueAt ? row.dueAt.toISOString() : null,
  status: row.status as EnterpriseDelegationStatus,
  acceptanceLockVersion: row.acceptanceLockVersion,
  reworkRound: row.reworkRound,
  latestDeliveryVersion: row.latestDeliveryVersion,
  needsVerification: row.needsVerification,
  lateReceiptNotices: Array.isArray(row.lateReceiptNotices)
    ? (row.lateReceiptNotices as unknown as LateReceiptNotice[])
    : [],
  idempotencyKey: row.idempotencyKey,
  revocationReason: row.revocationReason,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

const parseLateNotices = (raw: Prisma.JsonValue): LateReceiptNotice[] =>
  Array.isArray(raw) ? (raw as unknown as LateReceiptNotice[]) : [];

const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");

/**
 * Orchestrates Spec 017.3 cross-employee Outcome delegations:
 * outbound creation, receiver three-state decisions, two-layer low-risk auto-accept rules,
 * origin-preserving forwarding, sanitized delivery, single-tx idempotent inbound ingestion,
 * initiator acceptance locking with late receipt protection, and real-time revocation aborts.
 */
export class OutcomeDelegationService {
  private readonly getEnv: () => NodeJS.ProcessEnv;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly hubClient: EnterpriseHubCollabGateway | null,
    private readonly handoverManifests: OutcomeHandoverManifestService,
    private readonly options: {
      env?: () => NodeJS.ProcessEnv;
      computerFetch?: ComputerFetch;
      enterpriseChannels?: EnterpriseChannelService;
    } = {}
  ) {
    this.getEnv = options.env ?? (() => process.env);
  }

  private requireEnterprise(): { enterpriseId: string; hubClient: EnterpriseHubCollabGateway } {
    const config = getServerSpaceConfig(this.getEnv());
    if (config.spaceKind !== "enterprise") {
      throw new ApiError(
        403,
        "enterprise_collab_disabled",
        "Cross-employee delegation is disabled in personal space"
      );
    }
    if (!config.enterpriseId || !this.hubClient) {
      throw new ApiError(
        503,
        "hub_unreachable_fail_closed",
        "Enterprise Hub collaboration gateway is unavailable"
      );
    }
    return { enterpriseId: config.enterpriseId, hubClient: this.hubClient };
  }

  private assertNotGuest(actor: EnterpriseCollabActor, actionLabel: string): void {
    if (actor.role === "guest") {
      throw new ApiError(
        403,
        "guest_action_forbidden",
        `External guests are not permitted to ${actionLabel}`
      );
    }
  }

  /** Lists local enterprise delegations for the current enterprise space. */
  async listDelegations(
    actor: EnterpriseCollabActor,
    filter: { direction?: "outbound" | "inbound"; status?: string; outcomeId?: string } = {}
  ): Promise<DelegationView[]> {
    const { enterpriseId } = this.requireEnterprise();
    const rows = await this.prisma.enterpriseDelegation.findMany({
      where: {
        enterpriseId,
        ...(filter.direction ? { direction: filter.direction } : {}),
        ...(filter.status ? { status: filter.status } : {}),
        ...(filter.outcomeId ? { outcomeId: filter.outcomeId } : {}),
        ...(actor.role === "guest" ? { outcomeId: filter.outcomeId ?? "__none__" } : {}),
      },
      orderBy: { updatedAt: "desc" },
    });
    return rows.map(toDelegationView);
  }

  /** Fetches a single delegation by local UUID or `hubDelegationId`. */
  async getDelegation(
    idOrHubId: string,
    direction?: "outbound" | "inbound",
    actor?: EnterpriseCollabActor
  ): Promise<DelegationView> {
    const { enterpriseId } = this.requireEnterprise();
    if (actor) {
      if (!actor.userId?.trim()) {
        throw new ApiError(401, "unauthorized", "Enterprise user identity is required");
      }
      this.assertNotGuest(actor, "inspect cross-employee delegations");
    }
    const row = await this.findDelegationRow(this.prisma, enterpriseId, idOrHubId, direction);
    if (!row) {
      throw new ApiError(404, "delegation_not_found", "Enterprise delegation not found");
    }
    if (actor) {
      const actorUserId = actor.userId!.trim();
      let authorized =
        row.senderUserId === actorUserId ||
        row.assigneeUserId === actorUserId ||
        row.originInitiatorUserId === actorUserId;
      if (!authorized && row.outcomeId) {
        const outcome = await this.prisma.outcome.findUnique({
          where: { id: row.outcomeId },
          select: { ownerUserId: true, ownerId: true },
        });
        if (outcome && (outcome.ownerUserId === actorUserId || outcome.ownerId === actorUserId)) {
          authorized = true;
        }
      }
      if (!authorized) {
        throw new ApiError(
          403,
          "delegation_access_forbidden",
          "Only delegation participants or the Outcome owner may inspect this delegation"
        );
      }
    }
    return toDelegationView(row);
  }

  /**
   * Derives the authoritative upstream hopCount strictly from persisted DB records
   * (Hub inbox event metadata and local parentDelegationId chain), never from client input.
   */
  private async deriveAuthoritativeParentHopCount(
    enterpriseId: string,
    parent: { hubDelegationId: string; parentDelegationId: string | null }
  ): Promise<number> {
    let inboxHopCount = 0;
    const inboxEvent = await this.prisma.enterpriseCollabInboxEvent.findFirst({
      where: {
        enterpriseId,
        hubDelegationId: parent.hubDelegationId,
        eventType: "delegation.received",
      },
      orderBy: { createdAt: "desc" },
      select: { payload: true },
    });
    if (inboxEvent?.payload) {
      const payload = metadataRecord(inboxEvent.payload);
      const originChain = metadataRecord(payload.originChain);
      const rawHop =
        typeof originChain.hopCount === "number"
          ? originChain.hopCount
          : typeof payload.hopCount === "number"
            ? payload.hopCount
            : null;
      if (rawHop !== null && Number.isInteger(rawHop) && rawHop >= 1) {
        inboxHopCount = rawHop;
      }
    }

    let chainHopCount = 1;
    let cursor = parent.parentDelegationId;
    const visited = new Set<string>([parent.hubDelegationId]);
    while (cursor && !visited.has(cursor) && visited.size < 16) {
      visited.add(cursor);
      chainHopCount += 1;
      const ancestor = await this.prisma.enterpriseDelegation.findFirst({
        where: { enterpriseId, hubDelegationId: cursor },
        select: { parentDelegationId: true },
      });
      if (!ancestor) break;
      cursor = ancestor.parentDelegationId;
    }

    return Math.max(chainHopCount, inboxHopCount, parent.parentDelegationId ? 2 : 1);
  }

  /**
   * Creates an authorized outbound cross-employee delegation.
   * - Validates mandatory fields: purpose, scope, dueAt, costCenterOrProject, expectedDeliverable, acceptanceCriteria.
   * - On an Outcome's FIRST cross-employee delegation, enforces manager confirmation and syncs the
   *   minimal handover manifest via `OutcomeHandoverManifestService`.
   */
  async createDelegation(
    input: CreateEnterpriseDelegationInput,
    actor: EnterpriseCollabActor
  ): Promise<DelegationView> {
    const { enterpriseId, hubClient } = this.requireEnterprise();
    if (!actor.userId?.trim()) {
      throw new ApiError(401, "unauthorized", "Enterprise user identity is required");
    }
    this.assertNotGuest(actor, "create cross-employee delegations");

    const idempotencyKey = input.idempotencyKey?.trim() ?? "";
    const assigneeUserId = input.assigneeUserId?.trim() ?? "";
    const costCenterOrProject = input.costCenterOrProject?.trim() ?? "";
    const purpose = input.purpose?.trim() ?? "";
    const expectedDeliverable = input.expectedDeliverable?.trim() ?? "";
    const dueAtRaw = input.dueAt?.trim() ?? "";

    if (
      !idempotencyKey ||
      !assigneeUserId ||
      !costCenterOrProject ||
      !purpose ||
      !expectedDeliverable ||
      !dueAtRaw ||
      !Number.isFinite(Date.parse(dueAtRaw))
    ) {
      throw new ApiError(
        400,
        "invalid_request",
        "Delegation requires idempotencyKey, assigneeUserId, costCenterOrProject, purpose, expectedDeliverable, valid dueAt, scope, and acceptanceCriteria"
      );
    }

    assertSafeOutboundText(purpose, "purpose");
    assertSafeOutboundText(expectedDeliverable, "expectedDeliverable");
    assertSafeOutboundText(costCenterOrProject, "costCenterOrProject");

    const scope = parseScope(input.scope);
    if (scope.allowedResources.length === 0) {
      throw new ApiError(400, "invalid_request", "Delegation scope must include at least one allowed resource");
    }
    const acceptanceCriteria = validateRequiredCriteria(input.acceptanceCriteria);
    const dueAt = new Date(dueAtRaw);

    // Idempotent replay by idempotencyKey.
    const existingByKey = await this.prisma.enterpriseDelegation.findUnique({
      where: { idempotencyKey },
    });
    if (existingByKey) {
      return toDelegationView(existingByKey);
    }

    // Validate linked Outcome & enforce manager-confirmed minimal handover manifest on first delegation.
    let originOutcomeRef = `ent:${enterpriseId}:delegation-origin:${idempotencyKey}`;
    let resolvedOutcome: {
      id: string;
      ownerId: string;
      ownerUserId: string | null;
      enterpriseId: string | null;
      botId: string | null;
      currentRevisionId: string | null;
      status: string;
      handoverAuditRef: string | null;
      handoverManifest: { id: string } | null;
    } | null = null;

    if (input.outcomeId) {
      if (!UUID_PATTERN.test(input.outcomeId)) {
        throw new ApiError(400, "invalid_request", "outcomeId must be a valid UUID");
      }
      resolvedOutcome = await this.prisma.outcome.findUnique({
        where: { id: input.outcomeId },
        select: {
          id: true,
          ownerId: true,
          ownerUserId: true,
          enterpriseId: true,
          botId: true,
          currentRevisionId: true,
          status: true,
          handoverAuditRef: true,
          handoverManifest: { select: { id: true } },
        },
      });
      if (!resolvedOutcome) {
        throw new ApiError(404, "outcome_not_found", "Outcome not found");
      }
      if (!resolvedOutcome.enterpriseId || resolvedOutcome.enterpriseId !== enterpriseId) {
        throw new ApiError(
          403,
          "enterprise_collab_disabled",
          "Personal Outcomes cannot be delegated across enterprise employees"
        );
      }
      const effectiveOwner = resolvedOutcome.ownerUserId ?? resolvedOutcome.ownerId;
      if (effectiveOwner !== actor.userId && resolvedOutcome.ownerId !== actor.userId) {
        throw new ApiError(
          403,
          "delegation_acceptance_forbidden",
          "Only the Outcome owner or authorized task successor may initiate delegations for this Outcome"
        );
      }
      if (resolvedOutcome.status === "accepted" || resolvedOutcome.status === "cancelled") {
        throw new ApiError(
          409,
          "delegation_invalid_transition",
          `Cannot delegate work for a closed Outcome (${resolvedOutcome.status})`
        );
      }

      const manifestConfirmed =
        input.handoverManifestConfirmed === true ||
        input.handoverManifestConfirmation?.confirmed === true;
      if (!resolvedOutcome.handoverManifest && !manifestConfirmed) {
        throw new ApiError(
          400,
          "handover_manifest_confirmation_required",
          "The first cross-employee delegation for an Outcome requires explicit confirmation of the minimal handover manifest"
        );
      }
      originOutcomeRef =
        resolvedOutcome.handoverAuditRef ?? `ent:${enterpriseId}:outcome:${resolvedOutcome.id}`;
    }

    // Submit to Hub 005 for permission intersection & global delegation ID (Fail-Closed).
    const hubResponse = await hubClient.createDelegation(
      {
        idempotencyKey,
        originInitiatorUserId: actor.userId,
        originOutcomeRef,
        senderUserId: actor.userId,
        assigneeUserId,
        costCenterOrProject,
        purpose,
        scope,
        expectedDeliverable,
        acceptanceCriteria,
        dueAt: dueAt.toISOString(),
        riskLevel: input.riskLevel ?? "medium",
        handoverManifestConfirmed: Boolean(
          input.handoverManifestConfirmed || input.handoverManifestConfirmation?.confirmed
        ),
      },
      {
        actorUserId: actor.userId,
        actorRole: actor.role ?? null,
        bearerToken: actor.bearerToken,
      }
    );

    const created = await this.prisma.$transaction(async (tx) => {
      let workItemId = input.workItemId ?? null;
      const contractRevisionId = input.contractRevisionId ?? resolvedOutcome?.currentRevisionId ?? null;

      if (!workItemId && resolvedOutcome && contractRevisionId && resolvedOutcome.botId) {
        const last = await tx.outcomeWorkItem.aggregate({
          where: { outcomeId: resolvedOutcome.id },
          _max: { ordinal: true },
        });
        const item = await tx.outcomeWorkItem.create({
          data: {
            outcomeId: resolvedOutcome.id,
            contractRevisionId,
            botId: resolvedOutcome.botId,
            executorType: "remote_delegation",
            kind: "initial",
            title: purpose.slice(0, 200),
            instructions: expectedDeliverable.slice(0, 4000),
            status: "queued",
            ordinal: (last._max.ordinal ?? 0) + 1,
            dueAt,
          },
        });
        workItemId = item.id;
      }

      const delegation = await tx.enterpriseDelegation.create({
        data: {
          hubDelegationId: hubResponse.hubDelegationId,
          direction: "outbound",
          enterpriseId,
          outcomeId: resolvedOutcome?.id ?? null,
          workItemId,
          contractRevisionId,
          originInitiatorUserId: hubResponse.originInitiatorUserId || actor.userId,
          originOutcomeRef: hubResponse.originOutcomeRef || originOutcomeRef,
          originScopeCeiling: toJson(parseScope(hubResponse.originScopeCeiling ?? scope)),
          parentDelegationId: null,
          senderUserId: actor.userId,
          assigneeUserId,
          costCenterOrProject,
          purpose,
          scope: toJson(parseScope(hubResponse.effectiveScope ?? scope)),
          expectedDeliverable,
          acceptanceCriteria: toJson(acceptanceCriteria),
          dueAt,
          status: hubResponse.status ?? "pending_acceptance",
          acceptanceLockVersion: 0,
          idempotencyKey,
        },
      });

      if (resolvedOutcome) {
        await this.handoverManifests.syncManifestInTransaction(tx, {
          enterpriseId,
          outcomeId: resolvedOutcome.id,
          ownerUserId: actor.userId,
          goalSummary: input.handoverManifestConfirmation?.goalSummary,
          materialGaps: input.handoverManifestConfirmation?.materialGaps,
          authorizedEvidenceRefs: input.handoverManifestConfirmation?.authorizedEvidenceRefs,
          requireDelegationActivated: false,
        });
      }

      await appendEvent(tx, "enterprise.delegation.created", delegation.id, {
        delegationId: delegation.id,
        hubDelegationId: delegation.hubDelegationId,
        originInitiatorUserId: delegation.originInitiatorUserId,
        senderUserId: delegation.senderUserId,
        assigneeUserId: delegation.assigneeUserId,
        status: delegation.status,
      });

      return delegation;
    });

    // Best-effort flush of minimal handover manifest outbox; failures remain durable in Outbox.
    await this.handoverManifests.flushOutbox().catch(() => undefined);

    return toDelegationView(created);
  }

  /**
   * Receiver three-state decision (`accept` / `narrow_accept` | `accept_narrowed` / `reject`).
   * Strictly restricted to the assigned receiver (`assigneeUserId`).
   */
  async decideInboundDelegation(
    idOrHubId: string,
    input: EnterpriseDelegationDecisionInput,
    actor: EnterpriseCollabActor
  ): Promise<DelegationView> {
    const { enterpriseId, hubClient } = this.requireEnterprise();
    if (!actor.userId?.trim()) {
      throw new ApiError(401, "unauthorized", "Enterprise user identity is required");
    }
    this.assertNotGuest(actor, "decide on cross-employee delegations");

    const normalizedDecision: DelegationDecisionRequest["decision"] =
      input.decision === "narrow_accept" || input.decision === "accept_narrowed"
        ? "accept_narrowed"
        : input.decision === "accept"
          ? "accept"
          : input.decision === "reject"
            ? "reject"
            : (() => {
                throw new ApiError(400, "invalid_request", "decision must be accept, narrow_accept, or reject");
              })();

    const delegation = await this.findDelegationRow(this.prisma, enterpriseId, idOrHubId, "inbound");
    if (!delegation) {
      throw new ApiError(404, "delegation_not_found", "Inbound delegation not found");
    }
    if (delegation.assigneeUserId !== actor.userId) {
      throw new ApiError(
        403,
        "delegation_acceptance_forbidden",
        "Only the assigned receiver may accept, narrow, or reject this delegation"
      );
    }
    if (delegation.status === "revoked_aborted") {
      throw new ApiError(403, "delegation_revoked", "This delegation has been revoked");
    }
    if (delegation.status === "verified_accepted") {
      throw new ApiError(409, "delegation_already_accepted", "This delegation is already accepted and locked");
    }
    if (!["pending_acceptance", "rework_requested"].includes(delegation.status)) {
      throw new ApiError(
        409,
        "delegation_invalid_transition",
        `Cannot decide delegation in status "${delegation.status}"`
      );
    }

    const currentScope = parseScope(delegation.scope);
    const originCeiling = parseScope(delegation.originScopeCeiling);
    let effectiveScope = currentScope;

    if (normalizedDecision === "accept_narrowed") {
      if (!input.narrowedScope) {
        throw new ApiError(400, "invalid_request", "narrowedScope is required for narrow_accept");
      }
      const narrowed = parseScope(input.narrowedScope);
      if (
        !isScopeSubset(narrowed, currentScope, { strict: true }) ||
        !isScopeSubset(narrowed, originCeiling)
      ) {
        throw new ApiError(
          400,
          "delegation_scope_exceeded",
          "narrowedScope must be a strict subset of the incoming delegation scope and origin ceiling"
        );
      }
      effectiveScope = narrowed;
    }

    let executorBotId: string | null = delegation.executorBotId;
    if (normalizedDecision !== "reject" && input.executorBotId) {
      const verified = await assertBotOwnership(
        this.prisma,
        input.executorBotId,
        { userId: actor.userId, enterpriseId, role: actor.role ?? null },
        { operation: "delegation.accept" }
      );
      if (verified.spaceType !== "enterprise") {
        throw new ApiError(
          403,
          "enterprise_collab_disabled",
          "Personal bots cannot execute enterprise cross-employee delegations"
        );
      }
      executorBotId = verified.botId;
    }

    const hubResult = await hubClient.decideDelegation(
      {
        hubDelegationId: delegation.hubDelegationId,
        actorUserId: actor.userId,
        decision: normalizedDecision,
        ...(normalizedDecision === "accept_narrowed" ? { narrowedScope: effectiveScope } : {}),
        ...(input.reason ? { reason: assertSafeOutboundText(input.reason.trim(), "reason") } : {}),
        ...(input.autoAcceptedRuleId ? { autoAcceptedRuleId: input.autoAcceptedRuleId } : {}),
      },
      {
        actorUserId: actor.userId,
        actorRole: actor.role ?? null,
        bearerToken: actor.bearerToken,
      }
    );

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM "outcomego_enterprise_delegation" WHERE id = ${delegation.id}::uuid FOR UPDATE`;
      const fresh = await tx.enterpriseDelegation.findUnique({ where: { id: delegation.id } });
      if (!fresh) throw new ApiError(404, "delegation_not_found", "Inbound delegation not found");
      if (fresh.status === "revoked_aborted") {
        throw new ApiError(403, "delegation_revoked", "This delegation has been revoked");
      }

      const nextStatus: EnterpriseDelegationStatus =
        normalizedDecision === "reject" ? "rejected" : hubResult.status ?? "accepted";
      const hubScope = hubResult.effectiveScope ? parseScope(hubResult.effectiveScope) : null;
      const nextScope =
        normalizedDecision === "reject"
          ? currentScope
          : hubScope && hubScope.allowedResources.length > 0
            ? hubScope
            : effectiveScope;

      const saved = await tx.enterpriseDelegation.update({
        where: { id: delegation.id },
        data: {
          status: nextStatus,
          scope: toJson(nextScope),
          ...(executorBotId ? { executorBotId } : {}),
        },
      });

      await appendEvent(tx, "enterprise.delegation.decided", saved.id, {
        delegationId: saved.id,
        hubDelegationId: saved.hubDelegationId,
        decision: normalizedDecision,
        status: saved.status,
        actorUserId: actor.userId,
        autoAcceptedRuleId: input.autoAcceptedRuleId ?? null,
      });

      return saved;
    });

    return toDelegationView(updated);
  }

  /**
   * Origin-preserving delegation forwarding.
   * - Server locks `originInitiatorUserId`, `originOutcomeRef`, and `originScopeCeiling` from the
   *   upstream inbound delegation record.
   * - Rejects ANY client attempt to alter `origin*` fields with `400 delegation_origin_mismatch`.
   * - Validates monotonic scope subset locally and submits to Hub 005 for 5-party intersection.
   */
  async forwardDelegation(
    parentIdOrHubId: string,
    input: EnterpriseForwardDelegationInput,
    actor: EnterpriseCollabActor
  ): Promise<DelegationView> {
    const { enterpriseId, hubClient } = this.requireEnterprise();
    if (!actor.userId?.trim()) {
      throw new ApiError(401, "unauthorized", "Enterprise user identity is required");
    }
    this.assertNotGuest(actor, "forward cross-employee delegations");

    const parent = await this.findDelegationRow(this.prisma, enterpriseId, parentIdOrHubId, "inbound");
    if (!parent) {
      throw new ApiError(404, "delegation_not_found", "Upstream inbound delegation not found");
    }
    if (parent.assigneeUserId !== actor.userId) {
      throw new ApiError(
        403,
        "delegation_acceptance_forbidden",
        "Only the current delegation assignee may forward a sub-delegation"
      );
    }
    if (parent.status === "revoked_aborted") {
      throw new ApiError(403, "delegation_revoked", "Revoked delegations cannot be forwarded");
    }
    if (!["accepted", "in_progress"].includes(parent.status)) {
      throw new ApiError(
        409,
        "delegation_invalid_transition",
        `Delegation must be accepted or in_progress before forwarding (current: ${parent.status})`
      );
    }

    const parentScope = parseScope(parent.scope);
    const parentCeiling = parseScope(parent.originScopeCeiling);

    // Strictly detect and reject ANY client attempt to tamper with origin* fields.
    const suppliedOriginInitiator =
      input.originInitiatorUserId ?? input.originChain?.originInitiatorUserId;
    const suppliedOriginOutcomeRef =
      input.originOutcomeRef ?? input.originChain?.originOutcomeRef;
    const suppliedOriginCeiling =
      input.originScopeCeiling ?? input.originChain?.originScopeCeiling;

    if (
      (suppliedOriginInitiator !== undefined &&
        suppliedOriginInitiator !== parent.originInitiatorUserId) ||
      (suppliedOriginOutcomeRef !== undefined &&
        suppliedOriginOutcomeRef !== parent.originOutcomeRef) ||
      (suppliedOriginCeiling !== undefined &&
        canonicalScopeJson(parseScope(suppliedOriginCeiling)) !== canonicalScopeJson(parentCeiling))
    ) {
      throw new ApiError(
        400,
        "delegation_origin_mismatch",
        "Forwarded delegation cannot alter originInitiatorUserId, originOutcomeRef, or originScopeCeiling"
      );
    }

    const idempotencyKey = input.idempotencyKey?.trim() ?? "";
    const assigneeUserId = input.assigneeUserId?.trim() ?? "";
    const costCenterOrProject = input.costCenterOrProject?.trim() ?? "";
    const purpose = input.purpose?.trim() ?? "";
    const expectedDeliverable = input.expectedDeliverable?.trim() ?? "";
    const dueAtRaw = input.dueAt?.trim() ?? "";

    if (
      !idempotencyKey ||
      !assigneeUserId ||
      !costCenterOrProject ||
      !purpose ||
      !expectedDeliverable ||
      !dueAtRaw ||
      !Number.isFinite(Date.parse(dueAtRaw))
    ) {
      throw new ApiError(
        400,
        "invalid_request",
        "Forwarded delegation requires idempotencyKey, assigneeUserId, costCenterOrProject, purpose, expectedDeliverable, valid dueAt, scope, and acceptanceCriteria"
      );
    }

    const existingByKey = await this.prisma.enterpriseDelegation.findUnique({
      where: { idempotencyKey },
    });
    if (existingByKey) {
      return toDelegationView(existingByKey);
    }

    const requestedScope = parseScope(input.scope);
    if (parentScope.allowForwarding === false) {
      throw new ApiError(
        403,
        "delegation_scope_exceeded",
        "Upstream delegation prohibits further forwarding"
      );
    }

    // Build authoritative server-locked OriginChain strictly from persisted upstream DB records.
    // Never trust client-supplied `originChain.hopCount`.
    const parentHopCount = await this.deriveAuthoritativeParentHopCount(enterpriseId, parent);
    const parentOriginChain: OriginChain = {
      originInitiatorUserId: parent.originInitiatorUserId,
      originOutcomeRef: parent.originOutcomeRef,
      originScopeCeiling: parentCeiling,
      hopCount: parentHopCount,
      parentDelegationId: parent.hubDelegationId,
      hopUserIds: [
        ...new Set([
          parent.originInitiatorUserId,
          parent.senderUserId,
          actor.userId,
        ]),
      ],
    };

    const lockedOriginChain: OriginChain = {
      originInitiatorUserId: parent.originInitiatorUserId,
      originOutcomeRef: parent.originOutcomeRef,
      originScopeCeiling: parentCeiling,
      hopCount: parentHopCount + 1,
      parentDelegationId: parent.hubDelegationId,
      hopUserIds: [...(parentOriginChain.hopUserIds ?? []), assigneeUserId],
    };

    const acceptanceCriteria = validateRequiredCriteria(input.acceptanceCriteria);
    const dueAt = new Date(dueAtRaw);

    const originValidation = validateForwardDelegationOriginChain(parentOriginChain, {
      idempotencyKey,
      parentDelegationId: parent.hubDelegationId,
      originChain: lockedOriginChain,
      assigneeUserId,
      costCenterOrProject,
      purpose,
      scope: requestedScope,
      expectedDeliverable,
      acceptanceCriteria,
      dueAt: dueAt.toISOString(),
    });
    if (!originValidation.valid) {
      throw new ApiError(403, originValidation.code, originValidation.message);
    }
    if (
      !isScopeSubset(requestedScope, parentScope, { isForward: true }) ||
      !isScopeSubset(requestedScope, parentCeiling, { isForward: true })
    ) {
      throw new ApiError(
        403,
        "delegation_scope_exceeded",
        "Forwarded delegation scope exceeds parent or origin scope ceiling"
      );
    }

    // Submit to Hub 005 for 5-party permission intersection裁决.
    const hubResponse = await hubClient.forwardDelegation(
      {
        idempotencyKey,
        parentDelegationId: parent.hubDelegationId,
        originChain: lockedOriginChain,
        senderUserId: actor.userId,
        assigneeUserId,
        costCenterOrProject: assertSafeOutboundText(costCenterOrProject, "costCenterOrProject"),
        purpose: assertSafeOutboundText(purpose, "purpose"),
        scope: requestedScope,
        expectedDeliverable: assertSafeOutboundText(expectedDeliverable, "expectedDeliverable"),
        acceptanceCriteria,
        dueAt: dueAt.toISOString(),
        riskLevel: input.riskLevel ?? "medium",
      },
      {
        actorUserId: actor.userId,
        actorRole: actor.role ?? null,
        bearerToken: actor.bearerToken,
      }
    );

    const effectiveScope = parseScope(hubResponse.effectiveScope ?? requestedScope);
    if (!isScopeSubset(effectiveScope, parentCeiling)) {
      throw new ApiError(
        403,
        "delegation_scope_exceeded",
        "Effective forwarded scope exceeds origin scope ceiling"
      );
    }

    const created = await this.prisma.$transaction(async (tx) => {
      const forwarded = await tx.enterpriseDelegation.create({
        data: {
          hubDelegationId: hubResponse.hubDelegationId,
          direction: "outbound",
          enterpriseId,
          outcomeId: parent.outcomeId,
          workItemId: null,
          contractRevisionId: parent.contractRevisionId,
          originInitiatorUserId: parent.originInitiatorUserId,
          originOutcomeRef: parent.originOutcomeRef,
          originScopeCeiling: toJson(parentCeiling),
          parentDelegationId: parent.hubDelegationId,
          senderUserId: actor.userId,
          assigneeUserId,
          costCenterOrProject,
          purpose,
          scope: toJson(effectiveScope),
          expectedDeliverable,
          acceptanceCriteria: toJson(acceptanceCriteria),
          dueAt,
          status: hubResponse.status ?? "pending_acceptance",
          acceptanceLockVersion: 0,
          idempotencyKey,
        },
      });

      await appendEvent(tx, "enterprise.delegation.forwarded", forwarded.id, {
        delegationId: forwarded.id,
        hubDelegationId: forwarded.hubDelegationId,
        parentDelegationId: parent.hubDelegationId,
        originInitiatorUserId: forwarded.originInitiatorUserId,
        senderUserId: actor.userId,
        assigneeUserId,
      });

      return forwarded;
    });

    return toDelegationView(created);
  }

  /**
   * Receiver reports sanitized progress milestone back to Hub 005.
   */
  async reportProgress(
    idOrHubId: string,
    input: { progressMilestone: string; percentComplete?: number | null; statusNote?: string | null; blockedReason?: string | null },
    actor: EnterpriseCollabActor
  ): Promise<{ accepted: boolean; status: EnterpriseDelegationStatus; lateRejected: boolean }> {
    const { enterpriseId, hubClient } = this.requireEnterprise();
    const delegation = await this.findDelegationRow(this.prisma, enterpriseId, idOrHubId, "inbound");
    if (!delegation) {
      throw new ApiError(404, "delegation_not_found", "Inbound delegation not found");
    }
    if (delegation.assigneeUserId !== actor.userId) {
      throw new ApiError(403, "delegation_acceptance_forbidden", "Only the assigned receiver may report progress");
    }
    if (delegation.status === "revoked_aborted") {
      throw new ApiError(403, "delegation_revoked", "Cannot report progress on a revoked delegation");
    }
    if (delegation.status === "verified_accepted") {
      throw new ApiError(409, "delegation_late_receipt_rejected", "Delegation is already verified and locked");
    }

    const milestone = assertSafeOutboundText(input.progressMilestone?.trim() || "", "progressMilestone");
    if (!milestone) {
      throw new ApiError(400, "invalid_request", "progressMilestone is required");
    }
    if (input.statusNote) assertSafeOutboundText(input.statusNote, "statusNote");
    if (input.blockedReason) assertSafeOutboundText(input.blockedReason, "blockedReason");

    const result = await hubClient.submitProgress(
      {
        hubDelegationId: delegation.hubDelegationId,
        actorUserId: actor.userId,
        progressMilestone: milestone,
        percentComplete: input.percentComplete ?? null,
        statusNote: input.statusNote ?? null,
        blockedReason: input.blockedReason ?? null,
        expectedAcceptanceLockVersion: delegation.acceptanceLockVersion,
      },
      {
        actorUserId: actor.userId,
        actorRole: actor.role ?? null,
        bearerToken: actor.bearerToken,
      }
    );

    if (result.lateRejected) {
      return { accepted: false, status: delegation.status as EnterpriseDelegationStatus, lateRejected: true };
    }

    const nextStatus: EnterpriseDelegationStatus = input.blockedReason
      ? "paused_policy"
      : delegation.status === "accepted" || delegation.status === "rework_requested"
        ? "in_progress"
        : (delegation.status as EnterpriseDelegationStatus);

    await this.prisma.enterpriseDelegation.update({
      where: { id: delegation.id },
      data: { status: nextStatus },
    });

    return { accepted: result.accepted, status: nextStatus, lateRejected: false };
  }

  /**
   * Receiver submits a strictly allow-listed sanitized delivery payload to Hub 005.
   * Rejects any private chat, personal memory, credentials, raw files, local paths, or model CoT.
   */
  async submitDelivery(
    idOrHubId: string,
    rawPayload: unknown,
    actor: EnterpriseCollabActor
  ): Promise<DelegationView> {
    const { enterpriseId, hubClient } = this.requireEnterprise();
    const delegation = await this.findDelegationRow(this.prisma, enterpriseId, idOrHubId, "inbound");
    if (!delegation) {
      throw new ApiError(404, "delegation_not_found", "Inbound delegation not found");
    }
    if (delegation.assigneeUserId !== actor.userId) {
      throw new ApiError(403, "delegation_acceptance_forbidden", "Only the assigned receiver may submit deliveries");
    }
    if (delegation.status === "revoked_aborted") {
      throw new ApiError(403, "delegation_revoked", "Cannot submit delivery for a revoked delegation");
    }
    if (delegation.status === "verified_accepted") {
      throw new ApiError(409, "delegation_already_accepted", "Delegation is already accepted and locked");
    }
    if (!["accepted", "in_progress", "rework_requested", "delivered"].includes(delegation.status)) {
      throw new ApiError(
        409,
        "delegation_invalid_transition",
        `Cannot deliver delegation in status "${delegation.status}"`
      );
    }

    const nextDeliveryVersion = delegation.latestDeliveryVersion + 1;
    const sanitized = sanitizeDelegationDeliveryPayload(rawPayload, {
      delegationId: delegation.hubDelegationId,
      deliveryVersion: nextDeliveryVersion,
    });

    await assertLocalEvidenceRefsSafe(this.prisma, sanitized.authorizedEvidenceRefs);

    const hubResult = await hubClient.submitDelivery(
      {
        hubDelegationId: delegation.hubDelegationId,
        actorUserId: actor.userId,
        delivery: sanitized,
        expectedAcceptanceLockVersion: delegation.acceptanceLockVersion,
      },
      {
        actorUserId: actor.userId,
        actorRole: actor.role ?? null,
        bearerToken: actor.bearerToken,
      }
    );

    if (hubResult.lateRejected) {
      throw new ApiError(
        409,
        "delegation_late_receipt_rejected",
        "Delivery rejected because the delegation acceptance version is already locked"
      );
    }

    const updated = await this.prisma.enterpriseDelegation.update({
      where: { id: delegation.id },
      data: {
        status: "delivered",
        latestDeliveryVersion: hubResult.deliveryVersion || nextDeliveryVersion,
        needsVerification: Boolean(sanitized.needsVerification || delegation.needsVerification),
      },
    });

    return toDelegationView(updated);
  }

  /**
   * Initiator (or Hub 005/008 authorized task successor) acceptance or rework decision.
   * - On `accept`: increments `acceptanceLockVersion` and locks terminal `verified_accepted`.
   * - On `request_rework`: appends `OutcomeReview(FAIL)`, preserves historical deliveries/evidence,
   *   and if rework expands scope forces status back to `pending_acceptance` (invalidating auto-accept).
   */
  async decideAcceptance(
    idOrHubId: string,
    input: EnterpriseDelegationAcceptanceInput,
    actor: EnterpriseCollabActor
  ): Promise<DelegationView> {
    const { enterpriseId, hubClient } = this.requireEnterprise();
    if (!actor.userId?.trim()) {
      throw new ApiError(401, "unauthorized", "Enterprise user identity is required");
    }
    this.assertNotGuest(actor, "accept or request rework on delegations");

    const delegation = await this.findDelegationRow(this.prisma, enterpriseId, idOrHubId, "outbound");
    if (!delegation) {
      throw new ApiError(404, "delegation_not_found", "Outbound delegation not found");
    }

    const outcome = delegation.outcomeId
      ? await this.prisma.outcome.findUnique({
          where: { id: delegation.outcomeId },
          select: { id: true, ownerId: true, ownerUserId: true, currentRevisionId: true },
        })
      : null;

    // Only original initiator or Hub-authorized task successor owning the Outcome may accept/rework.
    const isOriginalInitiator = actor.userId === delegation.originInitiatorUserId;
    const isAuthorizedSuccessor = Boolean(
      outcome && (outcome.ownerUserId === actor.userId || outcome.ownerId === actor.userId)
    );
    if (
      (!isOriginalInitiator && !isAuthorizedSuccessor) ||
      actor.userId === delegation.assigneeUserId
    ) {
      throw new ApiError(
        403,
        "delegation_acceptance_forbidden",
        "Only the original initiator or a Hub-authorized task successor may accept or request rework"
      );
    }

    if (delegation.status === "revoked_aborted") {
      throw new ApiError(403, "delegation_revoked", "Revoked delegations cannot be accepted");
    }
    if (delegation.status === "verified_accepted") {
      throw new ApiError(409, "delegation_already_accepted", "Delegation is already verified and locked");
    }
    if (input.expectedAcceptanceLockVersion !== delegation.acceptanceLockVersion) {
      throw new ApiError(
        409,
        "delegation_late_receipt_rejected",
        "Acceptance lock version mismatch; reload latest delegation state",
        {
          expectedAcceptanceLockVersion: input.expectedAcceptanceLockVersion,
          currentAcceptanceLockVersion: delegation.acceptanceLockVersion,
        }
      );
    }
    if (delegation.status !== "delivered") {
      throw new ApiError(
        409,
        "delegation_invalid_transition",
        `Delegation must be in "delivered" state before acceptance or rework (current: ${delegation.status})`
      );
    }
    if (input.decision === "accept" && delegation.needsVerification) {
      throw new ApiError(
        409,
        "delegation_invalid_transition",
        "Delegation has unverified external side effects and cannot be accepted until verified"
      );
    }

    const currentScope = parseScope(delegation.scope);
    let scopeExpanded = input.scopeExpanded === true;
    if (input.decision === "request_rework") {
      const instructions = (input.reworkInstructions ?? input.comment ?? "").trim();
      if (!instructions) {
        throw new ApiError(400, "invalid_request", "reworkInstructions or comment is required for rework");
      }
      assertSafeOutboundText(instructions, "reworkInstructions");
      if (input.reworkScope) {
        const reworkScope = parseScope(input.reworkScope);
        if (!isScopeSubset(reworkScope, currentScope)) {
          scopeExpanded = true;
        }
      }
    }

    const hubResult = await hubClient.acceptOrReworkDelegation(
      {
        hubDelegationId: delegation.hubDelegationId,
        actorUserId: actor.userId,
        decision: input.decision,
        expectedAcceptanceLockVersion: input.expectedAcceptanceLockVersion,
        comment: input.comment?.trim(),
        reworkInstructions: input.reworkInstructions?.trim(),
        ...(input.reworkScope ? { reworkScope: parseScope(input.reworkScope) } : {}),
        ...(scopeExpanded ? { scopeExpanded: true } : {}),
      },
      {
        actorUserId: actor.userId,
        actorRole: actor.role ?? null,
        bearerToken: actor.bearerToken,
      }
    );

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM "outcomego_enterprise_delegation" WHERE id = ${delegation.id}::uuid FOR UPDATE`;
      const fresh = await tx.enterpriseDelegation.findUnique({ where: { id: delegation.id } });
      if (!fresh) throw new ApiError(404, "delegation_not_found", "Outbound delegation not found");
      if (fresh.status === "verified_accepted") {
        throw new ApiError(409, "delegation_already_accepted", "Delegation is already verified and locked");
      }
      if (fresh.acceptanceLockVersion !== input.expectedAcceptanceLockVersion) {
        throw new ApiError(409, "delegation_late_receipt_rejected", "Acceptance lock version changed concurrently");
      }

      if (input.decision === "accept") {
        const nextLockVersion = Math.max(
          fresh.acceptanceLockVersion + 1,
          hubResult.acceptanceLockVersion || fresh.acceptanceLockVersion + 1
        );
        const saved = await tx.enterpriseDelegation.update({
          where: { id: fresh.id },
          data: {
            status: "verified_accepted",
            acceptanceLockVersion: nextLockVersion,
          },
        });
        if (fresh.workItemId) {
          await tx.outcomeWorkItem.updateMany({
            where: { id: fresh.workItemId },
            data: { status: "accepted", completedAt: new Date() },
          });
        }
        if (fresh.outcomeId) {
          await this.recordDelegationReviewInTx(tx, {
            outcomeId: fresh.outcomeId,
            contractRevisionId: fresh.contractRevisionId ?? outcome?.currentRevisionId ?? null,
            criterionId: input.criterionId,
            result: "PASS",
            comment: input.comment?.trim() || "Accepted cross-employee delegation delivery",
            reviewedBy: `user:${actor.userId}`,
          });
          await this.handoverManifests.syncManifestInTransaction(tx, {
            enterpriseId,
            outcomeId: fresh.outcomeId,
            ownerUserId: actor.userId,
          });
        }
        await appendEvent(tx, "enterprise.delegation.accepted", saved.id, {
          delegationId: saved.id,
          hubDelegationId: saved.hubDelegationId,
          acceptanceLockVersion: saved.acceptanceLockVersion,
          acceptedByUserId: actor.userId,
        });
        return saved;
      }

      // Rework path: preserve all historical deliveries/evidence; force pending_acceptance if scope expanded.
      const nextStatus: EnterpriseDelegationStatus = scopeExpanded
        ? "pending_acceptance"
        : "rework_requested";
      const nextReworkRound = fresh.reworkRound + 1;
      const saved = await tx.enterpriseDelegation.update({
        where: { id: fresh.id },
        data: {
          status: nextStatus,
          reworkRound: nextReworkRound,
          ...(input.reworkScope ? { scope: toJson(parseScope(input.reworkScope)) } : {}),
        },
      });

      if (fresh.workItemId) {
        await tx.outcomeWorkItem.updateMany({
          where: { id: fresh.workItemId },
          data: {
            status: "in_progress",
            statusReason: scopeExpanded ? "rework_scope_expanded" : "rework_requested",
          },
        });
      }

      if (fresh.outcomeId) {
        await this.recordDelegationReviewInTx(tx, {
          outcomeId: fresh.outcomeId,
          contractRevisionId: fresh.contractRevisionId ?? outcome?.currentRevisionId ?? null,
          criterionId: input.criterionId,
          result: "FAIL",
          comment: (input.reworkInstructions ?? input.comment ?? "Rework requested").trim(),
          reviewedBy: `user:${actor.userId}`,
        });
        await this.handoverManifests.syncManifestInTransaction(tx, {
          enterpriseId,
          outcomeId: fresh.outcomeId,
          ownerUserId: actor.userId,
        });
      }

      await appendEvent(tx, "enterprise.delegation.rework_requested", saved.id, {
        delegationId: saved.id,
        hubDelegationId: saved.hubDelegationId,
        reworkRound: nextReworkRound,
        scopeExpanded,
        status: nextStatus,
        actorUserId: actor.userId,
      });

      return saved;
    });

    await this.handoverManifests.flushOutbox().catch(() => undefined);
    return toDelegationView(updated);
  }

  /** Lists the current receiver's low-risk auto-accept rules. */
  async listAutoAcceptRules(actor: EnterpriseCollabActor) {
    const { enterpriseId } = this.requireEnterprise();
    return this.prisma.enterpriseDelegationAutoAcceptRule.findMany({
      where: { enterpriseId, ownerUserId: actor.userId },
      orderBy: { createdAt: "desc" },
    });
  }

  /**
   * Creates or updates a receiver's low-risk auto-accept rule.
   * Requires enterprise policy to allow auto-accept AND explicit non-empty whitelists
   * (`allowedSenderUserIds` and `allowedProjectIds`). Never widens scope or privileges.
   */
  async upsertAutoAcceptRule(
    input: UpsertAutoAcceptRuleInput,
    actor: EnterpriseCollabActor
  ) {
    const { enterpriseId, hubClient } = this.requireEnterprise();
    if (!actor.userId?.trim()) {
      throw new ApiError(401, "unauthorized", "Enterprise user identity is required");
    }
    this.assertNotGuest(actor, "configure delegation auto-accept rules");

    const name = input.name?.trim() ?? "";
    if (!name) {
      throw new ApiError(400, "invalid_request", "Rule name is required");
    }
    const allowedSenderUserIds = [
      ...new Set(input.allowedSenderUserIds.map((id) => id.trim()).filter(Boolean)),
    ];
    const allowedProjectIds = [
      ...new Set(input.allowedProjectIds.map((id) => id.trim()).filter(Boolean)),
    ];
    if (input.enabled && (allowedSenderUserIds.length === 0 || allowedProjectIds.length === 0)) {
      throw new ApiError(
        400,
        "invalid_request",
        "Enabled low-risk auto-accept rules require explicit allowedSenderUserIds and allowedProjectIds whitelists"
      );
    }

    if (input.executorBotId) {
      await assertBotOwnership(
        this.prisma,
        input.executorBotId,
        { userId: actor.userId, enterpriseId, role: actor.role ?? null },
        { operation: "delegation.auto_accept_rule.upsert" }
      );
    }

    const policy = await hubClient.getAutoAcceptPolicy({
      actorUserId: actor.userId,
      actorRole: actor.role ?? null,
      bearerToken: actor.bearerToken,
    });
    if (input.enabled && (!policy.enterpriseAllowed || policy.allowedMaxRiskLevel !== "low")) {
      throw new ApiError(
        403,
        "delegation_acceptance_forbidden",
        "Enterprise policy does not allow low-risk delegation auto-accept rules"
      );
    }

    const expiresAt = input.expiresAt ? new Date(input.expiresAt) : null;
    if (expiresAt && !Number.isFinite(expiresAt.getTime())) {
      throw new ApiError(400, "invalid_request", "expiresAt must be a valid ISO date");
    }

    const saved = input.id && UUID_PATTERN.test(input.id)
      ? await this.prisma.enterpriseDelegationAutoAcceptRule.update({
          where: { id: input.id },
          data: {
            name,
            allowedSenderUserIds,
            allowedProjectIds,
            maxRiskLevel: "low",
            executorBotId: input.executorBotId ?? null,
            enabled: input.enabled,
            expiresAt,
          },
        })
      : await this.prisma.enterpriseDelegationAutoAcceptRule.create({
          data: {
            enterpriseId,
            ownerUserId: actor.userId,
            name,
            allowedSenderUserIds,
            allowedProjectIds,
            maxRiskLevel: "low",
            executorBotId: input.executorBotId ?? null,
            enabled: input.enabled,
            expiresAt,
          },
        });

    const synced = await hubClient.syncAutoAcceptRule(
      {
        ruleId: saved.id,
        ownerUserId: actor.userId,
        name: saved.name,
        allowedSenderUserIds: saved.allowedSenderUserIds,
        allowedProjectIds: saved.allowedProjectIds,
        maxRiskLevel: "low",
        enabled: saved.enabled,
        expiresAt: saved.expiresAt ? saved.expiresAt.toISOString() : null,
      },
      {
        actorUserId: actor.userId,
        actorRole: actor.role ?? null,
        bearerToken: actor.bearerToken,
      }
    );

    return this.prisma.enterpriseDelegationAutoAcceptRule.update({
      where: { id: saved.id },
      data: {
        hubRuleId: synced.hubRuleId,
        enabled: synced.enterpriseAllowed ? saved.enabled : false,
      },
    });
  }

  /** Deletes a receiver's low-risk auto-accept rule. */
  async deleteAutoAcceptRule(ruleId: string, actor: EnterpriseCollabActor): Promise<{ deleted: true }> {
    const { enterpriseId } = this.requireEnterprise();
    if (!UUID_PATTERN.test(ruleId)) {
      throw new ApiError(404, "not_found", "Auto-accept rule not found");
    }
    const existing = await this.prisma.enterpriseDelegationAutoAcceptRule.findUnique({
      where: { id: ruleId },
    });
    if (!existing || existing.enterpriseId !== enterpriseId || existing.ownerUserId !== actor.userId) {
      throw new ApiError(404, "not_found", "Auto-accept rule not found");
    }
    await this.prisma.enterpriseDelegationAutoAcceptRule.delete({ where: { id: ruleId } });
    return { deleted: true };
  }

  /**
   * Single-transaction idempotent ingestion of inbound Hub 005/002 collaboration events.
   * Uses `EnterpriseCollabInboxEvent(hubEventId @unique)` so repeated delivery NEVER produces
   * duplicate `EnterpriseDelegation`, `OutcomeWorkItem`, `OutcomeOutput`, `OutcomeEvidence`, or `OutcomeReview`.
   */
  async ingestInboundEvent(event: HubCollabInboundEvent): Promise<{
    duplicate: boolean;
    hubEventId: string;
    eventType: string;
    autoAcceptedRuleId?: string | null;
    lateReceiptRejected?: boolean;
    revocation?: RevocationAbortResult;
  }> {
    const { enterpriseId, hubClient } = this.requireEnterprise();
    if (!event.hubEventId?.trim()) {
      throw new ApiError(400, "invalid_request", "hubEventId is required");
    }
    if (event.enterpriseId && event.enterpriseId !== enterpriseId) {
      throw new ApiError(403, "delegation_acceptance_forbidden", "Enterprise mismatch on inbound event");
    }

    // Revocation events use dedicated abort pipeline with runtime cancellation & abort-ack.
    if (
      event.eventType === "delegation.revoked" ||
      event.eventType === "member.revoked" ||
      event.eventType === "project.member_removed" ||
      event.eventType === "member.offboarded"
    ) {
      const payload = metadataRecord(event.payload);
      const revocation = await this.handleRevocation({
        hubEventId: event.hubEventId,
        enterpriseId,
        reason: typeof payload.reason === "string" ? payload.reason : event.eventType,
        targetUserId: typeof payload.targetUserId === "string" ? payload.targetUserId : null,
        projectId: typeof payload.projectId === "string" ? payload.projectId : null,
        hubDelegationId:
          event.hubDelegationId ??
          (typeof payload.hubDelegationId === "string" ? payload.hubDelegationId : null),
        eventType: event.eventType,
      });
      return {
        duplicate: revocation.duplicate,
        hubEventId: event.hubEventId,
        eventType: event.eventType,
        revocation,
      };
    }

    if (event.eventType === "channel.membership_revoked") {
      const claimed = await this.prisma.$transaction(async (tx) => {
        const inserted = await this.claimInboxEventInTx(tx, event, enterpriseId);
        return inserted;
      });
      if (!claimed) {
        return { duplicate: true, hubEventId: event.hubEventId, eventType: event.eventType };
      }
      const payload = metadataRecord(event.payload);
      const hubChannelId =
        event.hubChannelId ??
        (typeof payload.hubChannelId === "string" ? payload.hubChannelId : "");
      if (hubChannelId && this.options.enterpriseChannels) {
        await this.options.enterpriseChannels.truncateBinding(
          hubChannelId,
          typeof payload.reason === "string" ? payload.reason : "membership_revoked",
          typeof payload.targetUserId === "string" ? payload.targetUserId : null
        );
      }
      return { duplicate: false, hubEventId: event.hubEventId, eventType: event.eventType };
    }

    // For delegation.received, check Hub auto-accept policy OUTSIDE transaction before deciding auto-accept.
    let hubAutoAcceptPolicyAllowed = false;
    if (event.eventType === "delegation.received") {
      const payload = metadataRecord(event.payload);
      const assigneeUserId = typeof payload.assigneeUserId === "string" ? payload.assigneeUserId : "";
      if (payload.enterpriseAutoAcceptAllowed === true && payload.riskLevel === "low" && assigneeUserId) {
        try {
          const policy = await hubClient.getAutoAcceptPolicy({ actorUserId: assigneeUserId });
          hubAutoAcceptPolicyAllowed = policy.enterpriseAllowed && policy.allowedMaxRiskLevel === "low";
        } catch {
          // Fail-closed: if policy cannot be confirmed, fall back to manual pending_acceptance.
          hubAutoAcceptPolicyAllowed = false;
        }
      }
    }

    const txOutcome = await this.prisma.$transaction(async (tx) => {
      const claimed = await this.claimInboxEventInTx(tx, event, enterpriseId);
      if (!claimed) {
        return { duplicate: true as const };
      }

      const payload = metadataRecord(event.payload);
      const hubDelegationId =
        event.hubDelegationId ??
        (typeof payload.hubDelegationId === "string" ? payload.hubDelegationId : "");

      if (event.eventType === "delegation.received") {
        const result = await this.applyDelegationReceivedInTx(
          tx,
          enterpriseId,
          hubDelegationId,
          payload,
          hubAutoAcceptPolicyAllowed
        );
        return {
          duplicate: false as const,
          autoAcceptedRuleId: result.autoAcceptedRuleId,
          autoAcceptNotify: result.autoAcceptNotify,
        };
      }

      if (event.eventType === "delegation.decided") {
        await this.applyDelegationDecidedInTx(tx, enterpriseId, hubDelegationId, payload);
        return { duplicate: false as const };
      }

      if (event.eventType === "delegation.progress") {
        const lateRejected = await this.applyDelegationProgressInTx(
          tx,
          enterpriseId,
          event.hubEventId,
          hubDelegationId,
          payload
        );
        return { duplicate: false as const, lateReceiptRejected: lateRejected };
      }

      if (event.eventType === "delegation.delivered") {
        const lateRejected = await this.applyDelegationDeliveredInTx(
          tx,
          enterpriseId,
          event.hubEventId,
          hubDelegationId,
          payload
        );
        return { duplicate: false as const, lateReceiptRejected: lateRejected };
      }

      if (event.eventType === "delegation.rework_requested") {
        await this.applyDelegationReworkInTx(tx, enterpriseId, hubDelegationId, payload);
        return { duplicate: false as const };
      }

      if (event.eventType === "delegation.accepted") {
        await this.applyDelegationAcceptedInTx(tx, enterpriseId, hubDelegationId, payload);
        return { duplicate: false as const };
      }

      return { duplicate: false as const };
    });

    if (txOutcome.duplicate) {
      return { duplicate: true, hubEventId: event.hubEventId, eventType: event.eventType };
    }

    if ("autoAcceptNotify" in txOutcome && txOutcome.autoAcceptNotify) {
      const notify = txOutcome.autoAcceptNotify;
      await hubClient
        .decideDelegation(
          {
            hubDelegationId: notify.hubDelegationId,
            actorUserId: notify.assigneeUserId,
            decision: "accept",
            autoAcceptedRuleId: notify.ruleId,
            reason: `Auto-accepted by low-risk rule "${notify.ruleName}"`,
          },
          { actorUserId: notify.assigneeUserId }
        )
        .catch(() => undefined);
    }

    await this.handoverManifests.flushOutbox().catch(() => undefined);

    return {
      duplicate: false,
      hubEventId: event.hubEventId,
      eventType: event.eventType,
      ...("autoAcceptedRuleId" in txOutcome ? { autoAcceptedRuleId: txOutcome.autoAcceptedRuleId } : {}),
      ...("lateReceiptRejected" in txOutcome ? { lateReceiptRejected: txOutcome.lateReceiptRejected } : {}),
    };
  }

  /**
   * Real-time revocation / member-removed / offboarding interrupt handler.
   * - Cancels queued & running delegation runs, calls `turnCancel` for in-flight runtime turns.
   * - Detects unsettled external writes, sets `needsVerification = true` and `external_result_unknown`
   *   (prohibiting automatic replay/relay), updates minimal handover manifest, and sends `abort-ack`.
   */
  async handleRevocation(input: RevocationCommandInput): Promise<RevocationAbortResult> {
    const config = getServerSpaceConfig(this.getEnv());
    if (config.spaceKind !== "enterprise" || !config.enterpriseId) {
      throw new ApiError(
        403,
        "enterprise_collab_disabled",
        "Revocation handling is disabled in personal space"
      );
    }
    const enterpriseId = input.enterpriseId ?? config.enterpriseId;
    const reason = input.reason?.trim() || input.eventType || "revoked";
    const now = new Date();

    const txResult = await this.prisma.$transaction(async (tx) => {
      if (input.hubEventId) {
        const claimed = await this.claimInboxEventInTx(
          tx,
          {
            hubEventId: input.hubEventId,
            enterpriseId,
            eventType: input.eventType ?? "delegation.revoked",
            hubDelegationId: input.hubDelegationId ?? null,
            payload: toJson(input) as Record<string, unknown>,
          },
          enterpriseId
        );
        if (!claimed) {
          return { duplicate: true as const };
        }
      }

      const candidates = await tx.enterpriseDelegation.findMany({
        where: {
          enterpriseId,
          status: { notIn: [...TERMINAL_STATUSES] },
          ...(input.hubDelegationId ? { hubDelegationId: input.hubDelegationId } : {}),
          ...(input.targetUserId
            ? {
                OR: [
                  { assigneeUserId: input.targetUserId },
                  { senderUserId: input.targetUserId },
                ],
              }
            : {}),
        },
      });

      const matched = candidates.filter((d) => {
        if (!input.projectId) return true;
        const scope = parseScope(d.scope);
        const ceiling = parseScope(d.originScopeCeiling);
        return (
          scope.projectId === input.projectId ||
          ceiling.projectId === input.projectId ||
          d.costCenterOrProject === input.projectId
        );
      });

      const abortedDelegationIds: string[] = [];
      const cancelledRunIds: string[] = [];
      const runningRunIds: string[] = [];
      const needsVerificationDelegationIds: string[] = [];
      const touchedOutcomeIds = new Set<string>();

      for (const delegation of matched) {
        await tx.$executeRaw`SELECT id FROM "outcomego_enterprise_delegation" WHERE id = ${delegation.id}::uuid FOR UPDATE`;

        const runWhere: Prisma.RunWhereInput[] = [];
        if (delegation.workItemId) {
          runWhere.push({ outcomeWorkItemId: delegation.workItemId });
        } else if (delegation.outcomeId && delegation.executorBotId) {
          runWhere.push({ outcomeId: delegation.outcomeId, botId: delegation.executorBotId });
        }

        const relatedRuns = runWhere.length
          ? await tx.run.findMany({
              where: { OR: runWhere },
              select: {
                id: true,
                botId: true,
                status: true,
                externalSideEffectState: true,
              },
            })
          : [];

        const relatedRunIds = relatedRuns.map((r) => r.id);
        const activeRuns = relatedRuns.filter((r) => r.status === "queued" || r.status === "running");

        // Detect unsettled external side effects across Runs, WorkItem, RunSideEffectRecord,
        // ExternalOutboundDelivery, and PluginInvocation.
        const [workItemRow, pendingSideEffects, unsettledDeliveries, runningPlugins] =
          await Promise.all([
            delegation.workItemId
              ? tx.outcomeWorkItem.findUnique({
                  where: { id: delegation.workItemId },
                  select: { id: true, externalSideEffectState: true },
                })
              : Promise.resolve(null),
            relatedRunIds.length
              ? tx.runSideEffectRecord.findMany({
                  where: {
                    runId: { in: relatedRunIds },
                    status: { in: ["pending", "pending_verify", "unknown", "uncertain"] },
                  },
                  select: { id: true, actionId: true, actionType: true },
                })
              : Promise.resolve([]),
            relatedRunIds.length
              ? tx.externalOutboundDelivery.findMany({
                  where: {
                    runId: { in: relatedRunIds },
                    status: { in: ["sending", "uncertain"] },
                  },
                  select: { id: true },
                })
              : Promise.resolve([]),
            relatedRunIds.length
              ? tx.pluginInvocation.findMany({
                  where: {
                    runId: { in: relatedRunIds },
                    OR: [
                      { status: "running" },
                      { error: "external_side_effect_uncertain" },
                    ],
                  },
                  select: { id: true },
                })
              : Promise.resolve([]),
          ]);

        const hasUnknownExternalSideEffect =
          delegation.needsVerification ||
          relatedRuns.some((r) => r.externalSideEffectState === "pending_verify") ||
          workItemRow?.externalSideEffectState === "pending_verify" ||
          pendingSideEffects.length > 0 ||
          unsettledDeliveries.length > 0 ||
          runningPlugins.length > 0;

        if (pendingSideEffects.length > 0) {
          await tx.runSideEffectRecord.updateMany({
            where: { id: { in: pendingSideEffects.map((s) => s.id) } },
            data: { status: "pending_verify" },
          });
        }
        if (unsettledDeliveries.length > 0) {
          await tx.externalOutboundDelivery.updateMany({
            where: { id: { in: unsettledDeliveries.map((d) => d.id) } },
            data: {
              status: "uncertain",
              errorCode: "external_result_unknown",
              errorMessage: "Delegation revoked mid-delivery; manual verification required",
            },
          });
        }
        if (runningPlugins.length > 0) {
          await tx.pluginInvocation.updateMany({
            where: { id: { in: runningPlugins.map((p) => p.id) } },
            data: {
              status: "failed",
              error: "external_side_effect_uncertain",
              completedAt: now,
            },
          });
        }

        if (activeRuns.length > 0) {
          const activeIds = activeRuns.map((r) => r.id);
          cancelledRunIds.push(...activeIds);
          runningRunIds.push(...activeRuns.filter((r) => r.status === "running").map((r) => r.id));

          await tx.run.updateMany({
            where: { id: { in: activeIds }, status: { in: ["queued", "running"] } },
            data: {
              status: "cancelled",
              completedAt: now,
              ...(hasUnknownExternalSideEffect
                ? {
                    externalSideEffectState: "pending_verify",
                    pauseReasonCode: "external_result_unknown",
                  }
                : { pauseReasonCode: "delegation_revoked" }),
              error: toJson({
                code: hasUnknownExternalSideEffect ? "external_result_unknown" : "delegation_revoked",
                message: hasUnknownExternalSideEffect
                  ? "Delegation revoked with unknown external side effects; automatic replay prohibited"
                  : `Delegation revoked (${reason})`,
                needsVerification: hasUnknownExternalSideEffect,
              }),
            },
          });

          await tx.inboxEvent.updateMany({
            where: { runId: { in: activeIds }, status: { in: ["pending", "processing"] } },
            data: {
              status: "completed",
              completedAt: now,
              error: toJson({ code: "delegation_revoked", reason }),
            },
          });

          await tx.botRunLease.deleteMany({
            where: { runId: { in: activeIds } },
          });
        }

        if (delegation.workItemId) {
          await tx.outcomeWorkItem.updateMany({
            where: { id: delegation.workItemId },
            data: {
              status: hasUnknownExternalSideEffect ? "paused" : "cancelled",
              statusReason: hasUnknownExternalSideEffect
                ? "external_result_unknown"
                : "delegation_revoked",
              ...(hasUnknownExternalSideEffect
                ? { externalSideEffectState: "pending_verify" }
                : {}),
              completedAt: hasUnknownExternalSideEffect ? null : now,
            },
          });
        }

        await tx.enterpriseDelegation.update({
          where: { id: delegation.id },
          data: {
            status: "revoked_aborted",
            revocationReason: reason,
            needsVerification: hasUnknownExternalSideEffect,
          },
        });

        abortedDelegationIds.push(delegation.hubDelegationId);
        if (hasUnknownExternalSideEffect) {
          needsVerificationDelegationIds.push(delegation.hubDelegationId);
        }
        if (delegation.outcomeId) {
          touchedOutcomeIds.add(delegation.outcomeId);
        }

        await appendEvent(tx, "enterprise.delegation.revoked_aborted", delegation.id, {
          delegationId: delegation.id,
          hubDelegationId: delegation.hubDelegationId,
          reason,
          needsVerification: hasUnknownExternalSideEffect,
          cancelledRunCount: activeRuns.length,
        });
      }

      // Disable auto-accept rules for suspended/offboarded users immediately.
      if (
        input.targetUserId &&
        (input.eventType === "member.revoked" || input.eventType === "member.offboarded")
      ) {
        await tx.enterpriseDelegationAutoAcceptRule.updateMany({
          where: { enterpriseId, ownerUserId: input.targetUserId, enabled: true },
          data: { enabled: false },
        });
      }

      // Refresh minimal handover manifests for affected Outcomes so pending verification items sync to Hub.
      for (const outcomeId of touchedOutcomeIds) {
        await this.handoverManifests.syncManifestInTransaction(tx, {
          enterpriseId,
          outcomeId,
          ownerUserId: input.targetUserId ?? config.enterpriseOwnerUserId ?? "system",
          requireDelegationActivated: true,
        });
      }

      const ackPayload: HubRevocationAbortAckPayload = {
        hubEventId: input.hubEventId ?? null,
        enterpriseId,
        targetUserId: input.targetUserId ?? null,
        projectId: input.projectId ?? null,
        abortedDelegationIds,
        cancelledRunIds,
        needsVerificationDelegationIds,
        acknowledgedAt: now.toISOString(),
      };
      const ackDeliveryKey = `revocation_abort_ack:${
        input.hubEventId ?? sha256Hex(JSON.stringify(ackPayload))
      }`;
      await this.handoverManifests.enqueueAbortAckInTransaction(tx, ackDeliveryKey, ackPayload);

      return {
        duplicate: false as const,
        abortedDelegationIds,
        cancelledRunIds,
        runningRunIds,
        needsVerificationDelegationIds,
        ackPayload,
        ackDeliveryKey,
      };
    });

    if (txResult.duplicate) {
      return {
        duplicate: true,
        abortedDelegationIds: [],
        cancelledRunIds: [],
        needsVerificationDelegationIds: [],
        truncatedChannelIds: [],
        turnCancelCalls: [],
        abortAckDelivered: false,
      };
    }

    // Truncate project channels if member was removed from project.
    let truncatedChannelIds: string[] = [];
    if (input.projectId && this.options.enterpriseChannels) {
      truncatedChannelIds = await this.options.enterpriseChannels.truncateProjectChannels(
        enterpriseId,
        input.projectId,
        reason,
        input.targetUserId
      );
    }

    // Abort in-flight runtime turns on Computer immediately.
    const turnCancelCalls: string[] = [];
    if (this.options.computerFetch && txResult.runningRunIds.length > 0) {
      await Promise.allSettled(
        txResult.runningRunIds.map(async (runId) => {
          turnCancelCalls.push(runId);
          await this.options.computerFetch!(COMPUTER_API_PATHS.turnCancel(runId), {
            method: "POST",
            body: JSON.stringify({
              reason: "delegation_revoked",
              recovery: false,
            }),
            signal: AbortSignal.timeout(5_000),
          });
        })
      );
    }

    // Flush Outbox (delivers both abort-ack and updated handover manifests).
    const flushResult = await this.handoverManifests.flushOutbox().catch(() => ({
      processed: 0,
      delivered: 0,
      failed: 1,
    }));

    return {
      duplicate: false,
      abortedDelegationIds: txResult.abortedDelegationIds,
      cancelledRunIds: txResult.cancelledRunIds,
      needsVerificationDelegationIds: txResult.needsVerificationDelegationIds,
      truncatedChannelIds,
      turnCancelCalls,
      abortAckDelivered: flushResult.delivered > 0 && flushResult.failed === 0,
    };
  }

  private async claimInboxEventInTx(
    tx: Prisma.TransactionClient,
    event: {
      hubEventId: string;
      enterpriseId: string;
      eventType: string;
      hubDelegationId?: string | null;
      hubChannelId?: string | null;
      payload: Record<string, unknown>;
    },
    enterpriseId: string
  ): Promise<boolean> {
    const payloadJson = JSON.stringify(event.payload ?? {});
    const inserted = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      INSERT INTO "outcomego_enterprise_collab_inbox_event"
        ("id", "hubEventId", "enterpriseId", "eventType", "hubDelegationId", "hubChannelId", "payload", "status", "processedAt", "createdAt")
      VALUES
        (gen_random_uuid(), ${event.hubEventId}, ${enterpriseId}, ${event.eventType}, ${event.hubDelegationId ?? null}, ${event.hubChannelId ?? null}, ${payloadJson}::jsonb, 'processed', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      ON CONFLICT ("hubEventId") DO NOTHING
      RETURNING "id"
    `);
    return inserted.length > 0;
  }

  private async applyDelegationReceivedInTx(
    tx: Prisma.TransactionClient,
    enterpriseId: string,
    hubDelegationId: string,
    payload: Record<string, unknown>,
    hubAutoAcceptPolicyAllowed: boolean
  ): Promise<{
    autoAcceptedRuleId: string | null;
    autoAcceptNotify: {
      hubDelegationId: string;
      assigneeUserId: string;
      ruleId: string;
      ruleName: string;
    } | null;
  }> {
    if (!hubDelegationId) {
      throw new ApiError(400, "invalid_request", "hubDelegationId is required for delegation.received");
    }

    const existing = await tx.enterpriseDelegation.findUnique({
      where: { direction_hubDelegationId: { direction: "inbound", hubDelegationId } },
    });
    if (existing) {
      return { autoAcceptedRuleId: null, autoAcceptNotify: null };
    }

    const senderUserId = String(payload.senderUserId ?? "");
    const assigneeUserId = String(payload.assigneeUserId ?? "");
    const originInitiatorUserId = String(payload.originInitiatorUserId ?? senderUserId);
    const originOutcomeRef = String(payload.originOutcomeRef ?? `hub:${hubDelegationId}`);
    const scope = parseScope(payload.scope);
    const originScopeCeiling = parseScope(payload.originScopeCeiling ?? payload.scope);
    const costCenterOrProject = String(payload.costCenterOrProject ?? scope.projectId ?? "");
    const purpose = String(payload.purpose ?? "");
    const expectedDeliverable = String(payload.expectedDeliverable ?? "");
    const acceptanceCriteria = Array.isArray(payload.acceptanceCriteria)
      ? payload.acceptanceCriteria
      : [];
    const dueAt =
      typeof payload.dueAt === "string" && Number.isFinite(Date.parse(payload.dueAt))
        ? new Date(payload.dueAt)
        : null;
    const idempotencyKey =
      typeof payload.idempotencyKey === "string" && payload.idempotencyKey.trim()
        ? `inbound:${payload.idempotencyKey.trim()}`
        : `inbound:${hubDelegationId}`;

    // Evaluate two-layer low-risk auto-accept rules:
    // Requires enterprise policy allowance + receiver explicit enabled rule + strict whitelist hit +
    // low risk + NO scope expansion or material change + active receiver bot (never widens scope).
    let matchedRule: { id: string; name: string; executorBotId: string | null } | null = null;
    const riskLevel = typeof payload.riskLevel === "string" ? payload.riskLevel : "medium";
    const scopeExpanded = payload.scopeExpanded === true || payload.changedMaterially === true;
    const receiverRevoked = payload.revokedBeforeExecution === true;

    if (
      !receiverRevoked &&
      hubAutoAcceptPolicyAllowed &&
      payload.enterpriseAutoAcceptAllowed === true &&
      riskLevel === "low" &&
      !scopeExpanded
    ) {
      const now = new Date();
      const rules = await tx.enterpriseDelegationAutoAcceptRule.findMany({
        where: {
          enterpriseId,
          ownerUserId: assigneeUserId,
          enabled: true,
          maxRiskLevel: "low",
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        },
        orderBy: { createdAt: "asc" },
      });

      const candidateProject = scope.projectId ?? costCenterOrProject;
      for (const rule of rules) {
        const senderWhitelisted =
          rule.allowedSenderUserIds.length > 0 && rule.allowedSenderUserIds.includes(senderUserId);
        const projectWhitelisted =
          rule.allowedProjectIds.length > 0 && rule.allowedProjectIds.includes(candidateProject);
        if (!senderWhitelisted || !projectWhitelisted) continue;

        if (rule.executorBotId) {
          const bot = await tx.bot.findUnique({
            where: { id: rule.executorBotId },
            select: {
              id: true,
              spaceType: true,
              ownerUserId: true,
              status: true,
              enterpriseLifecycleStatus: true,
            },
          });
          if (
            !bot ||
            bot.spaceType !== "enterprise" ||
            bot.ownerUserId !== assigneeUserId ||
            bot.status !== "active" ||
            bot.enterpriseLifecycleStatus !== "active"
          ) {
            continue;
          }
        }

        matchedRule = { id: rule.id, name: rule.name, executorBotId: rule.executorBotId };
        await tx.enterpriseDelegationAutoAcceptRule.update({
          where: { id: rule.id },
          data: {
            matchCount: { increment: 1 },
            lastMatchedAt: now,
          },
        });
        break;
      }
    }

    const initialStatus: EnterpriseDelegationStatus = receiverRevoked
      ? "revoked_aborted"
      : matchedRule
        ? "accepted"
        : "pending_acceptance";

    const created = await tx.enterpriseDelegation.create({
      data: {
        hubDelegationId,
        direction: "inbound",
        enterpriseId,
        originInitiatorUserId,
        originOutcomeRef,
        originScopeCeiling: toJson(originScopeCeiling),
        parentDelegationId:
          typeof payload.parentDelegationId === "string" ? payload.parentDelegationId : null,
        senderUserId,
        assigneeUserId,
        executorBotId: matchedRule?.executorBotId ?? null,
        costCenterOrProject,
        purpose,
        // Never widen scope on auto-accept: keep exact Hub intersection scope.
        scope: toJson(scope),
        expectedDeliverable,
        acceptanceCriteria: toJson(acceptanceCriteria),
        dueAt,
        status: initialStatus,
        revocationReason: receiverRevoked ? "revoked_before_execution" : null,
        idempotencyKey,
      },
    });

    await appendEvent(tx, "enterprise.delegation.received", created.id, {
      delegationId: created.id,
      hubDelegationId: created.hubDelegationId,
      originInitiatorUserId: created.originInitiatorUserId,
      senderUserId: created.senderUserId,
      assigneeUserId: created.assigneeUserId,
      status: created.status,
      autoAcceptedRuleId: matchedRule?.id ?? null,
    });

    return {
      autoAcceptedRuleId: matchedRule?.id ?? null,
      autoAcceptNotify: matchedRule
        ? {
            hubDelegationId: created.hubDelegationId,
            assigneeUserId: created.assigneeUserId,
            ruleId: matchedRule.id,
            ruleName: matchedRule.name,
          }
        : null,
    };
  }

  private async applyDelegationDecidedInTx(
    tx: Prisma.TransactionClient,
    enterpriseId: string,
    hubDelegationId: string,
    payload: Record<string, unknown>
  ): Promise<void> {
    const delegation = await tx.enterpriseDelegation.findUnique({
      where: { direction_hubDelegationId: { direction: "outbound", hubDelegationId } },
    });
    if (!delegation || delegation.enterpriseId !== enterpriseId) return;
    if (TERMINAL_STATUSES.has(delegation.status)) return;

    const decision = String(payload.decision ?? "");
    const nextStatus: EnterpriseDelegationStatus =
      decision === "reject" ? "rejected" : "accepted";
    const nextScope = payload.effectiveScope
      ? parseScope(payload.effectiveScope)
      : payload.narrowedScope
        ? parseScope(payload.narrowedScope)
        : parseScope(delegation.scope);

    await tx.enterpriseDelegation.update({
      where: { id: delegation.id },
      data: {
        status: nextStatus,
        scope: toJson(nextScope),
      },
    });

    if (delegation.workItemId) {
      await tx.outcomeWorkItem.updateMany({
        where: { id: delegation.workItemId },
        data: { status: nextStatus === "rejected" ? "rejected" : "in_progress" },
      });
    }

    if (delegation.outcomeId) {
      await this.handoverManifests.syncManifestInTransaction(tx, {
        enterpriseId,
        outcomeId: delegation.outcomeId,
        ownerUserId: delegation.originInitiatorUserId,
      });
    }
  }

  private async applyDelegationProgressInTx(
    tx: Prisma.TransactionClient,
    enterpriseId: string,
    hubEventId: string,
    hubDelegationId: string,
    payload: Record<string, unknown>
  ): Promise<boolean> {
    const delegation = await tx.enterpriseDelegation.findUnique({
      where: { direction_hubDelegationId: { direction: "outbound", hubDelegationId } },
    });
    if (!delegation || delegation.enterpriseId !== enterpriseId) return false;

    await tx.$executeRaw`SELECT id FROM "outcomego_enterprise_delegation" WHERE id = ${delegation.id}::uuid FOR UPDATE`;
    const fresh = await tx.enterpriseDelegation.findUnique({ where: { id: delegation.id } });
    if (!fresh) return false;

    const expectedLock =
      typeof payload.expectedAcceptanceLockVersion === "number"
        ? payload.expectedAcceptanceLockVersion
        : undefined;

    // Late receipt version guard: NEVER overwrite verified_accepted or newer lock versions.
    if (
      fresh.status === "verified_accepted" ||
      (expectedLock !== undefined && expectedLock < fresh.acceptanceLockVersion)
    ) {
      const notice: LateReceiptNotice = {
        type: "late_progress",
        hubEventId,
        receivedAt: new Date().toISOString(),
        expectedAcceptanceLockVersion: expectedLock,
        currentAcceptanceLockVersion: fresh.acceptanceLockVersion,
        summary: String(payload.progressMilestone ?? "Late progress update ignored"),
      };
      await tx.enterpriseDelegation.update({
        where: { id: fresh.id },
        data: { lateReceiptNotices: toJson([...parseLateNotices(fresh.lateReceiptNotices), notice]) },
      });
      await appendEvent(tx, "enterprise.delegation.late_receipt", fresh.id, {
        delegationId: fresh.id,
        hubDelegationId,
        notice,
      });
      return true;
    }

    if (TERMINAL_STATUSES.has(fresh.status)) return false;

    const blocked = typeof payload.blockedReason === "string" && payload.blockedReason.trim().length > 0;
    const nextStatus: EnterpriseDelegationStatus = blocked
      ? "paused_policy"
      : fresh.status === "accepted" || fresh.status === "rework_requested"
        ? "in_progress"
        : (fresh.status as EnterpriseDelegationStatus);

    await tx.enterpriseDelegation.update({
      where: { id: fresh.id },
      data: { status: nextStatus },
    });

    if (fresh.workItemId) {
      await tx.outcomeWorkItem.updateMany({
        where: { id: fresh.workItemId },
        data: {
          status: blocked ? "paused" : "in_progress",
          progress: toJson({
            milestone: payload.progressMilestone ?? null,
            percentComplete: payload.percentComplete ?? null,
            blockedReason: payload.blockedReason ?? null,
          }),
        },
      });
    }

    return false;
  }

  private async applyDelegationDeliveredInTx(
    tx: Prisma.TransactionClient,
    enterpriseId: string,
    hubEventId: string,
    hubDelegationId: string,
    payload: Record<string, unknown>
  ): Promise<boolean> {
    const delegation = await tx.enterpriseDelegation.findUnique({
      where: { direction_hubDelegationId: { direction: "outbound", hubDelegationId } },
    });
    if (!delegation || delegation.enterpriseId !== enterpriseId) return false;

    await tx.$executeRaw`SELECT id FROM "outcomego_enterprise_delegation" WHERE id = ${delegation.id}::uuid FOR UPDATE`;
    const fresh = await tx.enterpriseDelegation.findUnique({ where: { id: delegation.id } });
    if (!fresh) return false;

    const deliveryRaw = payload.delivery ?? payload;
    const expectedLock =
      typeof payload.expectedAcceptanceLockVersion === "number"
        ? payload.expectedAcceptanceLockVersion
        : undefined;
    const deliveryVersion =
      typeof (deliveryRaw as Record<string, unknown>)?.deliveryVersion === "number"
        ? ((deliveryRaw as Record<string, unknown>).deliveryVersion as number)
        : fresh.latestDeliveryVersion + 1;

    // Late receipt version guard: NEVER overwrite verified_accepted conclusion, outputs, or reviews.
    if (
      fresh.status === "verified_accepted" ||
      (expectedLock !== undefined && expectedLock < fresh.acceptanceLockVersion)
    ) {
      const notice: LateReceiptNotice = {
        type: "late_delivery",
        hubEventId,
        receivedAt: new Date().toISOString(),
        deliveryVersion,
        expectedAcceptanceLockVersion: expectedLock,
        currentAcceptanceLockVersion: fresh.acceptanceLockVersion,
        summary: `Late delivery v${deliveryVersion} rejected because acceptance is locked at version ${fresh.acceptanceLockVersion}`,
      };
      await tx.enterpriseDelegation.update({
        where: { id: fresh.id },
        data: { lateReceiptNotices: toJson([...parseLateNotices(fresh.lateReceiptNotices), notice]) },
      });
      await appendEvent(tx, "enterprise.delegation.late_receipt", fresh.id, {
        delegationId: fresh.id,
        hubDelegationId,
        notice,
      });
      return true;
    }

    if (fresh.status === "revoked_aborted" || fresh.status === "cancelled") {
      return true;
    }

    const sanitized = sanitizeDelegationDeliveryPayload(deliveryRaw, {
      delegationId: hubDelegationId,
      deliveryVersion,
    });

    await tx.enterpriseDelegation.update({
      where: { id: fresh.id },
      data: {
        status: "delivered",
        latestDeliveryVersion: Math.max(fresh.latestDeliveryVersion, sanitized.deliveryVersion),
        needsVerification: Boolean(sanitized.needsVerification || fresh.needsVerification),
      },
    });

    if (fresh.outcomeId && fresh.workItemId) {
      const dedupeKey = `delegation:${hubDelegationId}:v${sanitized.deliveryVersion}`;
      const output = await tx.outcomeOutput.upsert({
        where: { dedupeKey },
        create: {
          outcomeId: fresh.outcomeId,
          workItemId: fresh.workItemId,
          kind: "final_result",
          title: `Delegation delivery v${sanitized.deliveryVersion}`,
          content: sanitized.summaryText,
          contentRef: `delegation:${hubDelegationId}:v${sanitized.deliveryVersion}`,
          dedupeKey,
        },
        update: {},
      });

      const revisionId =
        fresh.contractRevisionId ??
        (
          await tx.outcome.findUnique({
            where: { id: fresh.outcomeId },
            select: { currentRevisionId: true },
          })
        )?.currentRevisionId ??
        null;

      if (revisionId) {
        for (const ref of sanitized.authorizedEvidenceRefs) {
          const sourceRef = `delegation:${hubDelegationId}:v${sanitized.deliveryVersion}:${ref.evidenceId}`;
          const existingEv = await tx.outcomeEvidence.findFirst({
            where: {
              outcomeId: fresh.outcomeId,
              sourceType: "enterprise_delegation",
              sourceRef,
            },
            select: { id: true },
          });
          if (!existingEv) {
            await tx.outcomeEvidence.create({
              data: {
                outcomeId: fresh.outcomeId,
                contractRevisionId: revisionId,
                workItemId: fresh.workItemId,
                outputId: output.id,
                sourceType: "enterprise_delegation",
                sourceRef,
                contentSummary: `${ref.title}: ${ref.summary}`.slice(0, 4000),
                contentHash: ref.contentHash,
                credibility: "external_record",
                capturedBy: `user:${fresh.assigneeUserId}`,
              },
            });
          }
        }
      }

      await tx.outcomeWorkItem.updateMany({
        where: { id: fresh.workItemId },
        data: { status: "review_pending" },
      });
    }

    if (fresh.outcomeId) {
      await this.handoverManifests.syncManifestInTransaction(tx, {
        enterpriseId,
        outcomeId: fresh.outcomeId,
        ownerUserId: fresh.originInitiatorUserId,
        authorizedEvidenceRefs: sanitized.authorizedEvidenceRefs,
        materialGaps: sanitized.uncoveredGaps,
        extraPendingVerificationItems: sanitized.pendingVerificationItems as PendingVerificationItem[],
      });
    }

    await appendEvent(tx, "enterprise.delegation.delivered", fresh.id, {
      delegationId: fresh.id,
      hubDelegationId,
      deliveryVersion: sanitized.deliveryVersion,
      needsVerification: sanitized.needsVerification ?? false,
    });

    return false;
  }

  private async applyDelegationReworkInTx(
    tx: Prisma.TransactionClient,
    enterpriseId: string,
    hubDelegationId: string,
    payload: Record<string, unknown>
  ): Promise<void> {
    const delegation = await tx.enterpriseDelegation.findUnique({
      where: { direction_hubDelegationId: { direction: "inbound", hubDelegationId } },
    });
    if (!delegation || delegation.enterpriseId !== enterpriseId) return;
    if (TERMINAL_STATUSES.has(delegation.status)) return;

    const currentScope = parseScope(delegation.scope);
    let scopeExpanded = payload.scopeExpanded === true || payload.changedMaterially === true;
    const reworkScope = payload.reworkScope ? parseScope(payload.reworkScope) : null;
    if (reworkScope && !isScopeSubset(reworkScope, currentScope)) {
      scopeExpanded = true;
    }

    // Rework expanding beyond previously accepted scope invalidates auto-accept and forces manual confirmation.
    const nextStatus: EnterpriseDelegationStatus = scopeExpanded
      ? "pending_acceptance"
      : "rework_requested";

    await tx.enterpriseDelegation.update({
      where: { id: delegation.id },
      data: {
        status: nextStatus,
        reworkRound: delegation.reworkRound + 1,
        ...(reworkScope ? { scope: toJson(reworkScope) } : {}),
      },
    });

    await appendEvent(tx, "enterprise.delegation.rework_received", delegation.id, {
      delegationId: delegation.id,
      hubDelegationId,
      scopeExpanded,
      status: nextStatus,
    });
  }

  private async applyDelegationAcceptedInTx(
    tx: Prisma.TransactionClient,
    enterpriseId: string,
    hubDelegationId: string,
    payload: Record<string, unknown>
  ): Promise<void> {
    const delegation = await tx.enterpriseDelegation.findUnique({
      where: { direction_hubDelegationId: { direction: "inbound", hubDelegationId } },
    });
    if (!delegation || delegation.enterpriseId !== enterpriseId) return;
    if (delegation.status === "revoked_aborted") return;

    const incomingLock =
      typeof payload.acceptanceLockVersion === "number"
        ? payload.acceptanceLockVersion
        : delegation.acceptanceLockVersion + 1;

    await tx.enterpriseDelegation.update({
      where: { id: delegation.id },
      data: {
        status: "verified_accepted",
        acceptanceLockVersion: Math.max(delegation.acceptanceLockVersion + 1, incomingLock),
      },
    });
  }

  private async recordDelegationReviewInTx(
    tx: Prisma.TransactionClient,
    input: {
      outcomeId: string;
      contractRevisionId: string | null;
      criterionId?: string;
      result: "PASS" | "FAIL";
      comment: string;
      reviewedBy: string;
    }
  ): Promise<void> {
    if (!input.contractRevisionId) return;
    const criterion = input.criterionId
      ? await tx.outcomeAcceptanceCriterion.findFirst({
          where: { id: input.criterionId, contractRevisionId: input.contractRevisionId },
        })
      : await tx.outcomeAcceptanceCriterion.findFirst({
          where: { contractRevisionId: input.contractRevisionId },
          orderBy: { ordinal: "asc" },
        });
    if (!criterion) return;

    const prev = await tx.outcomeReview.findFirst({
      where: { criterionId: criterion.id },
      orderBy: { sequence: "desc" },
      select: { sequence: true },
    });
    await tx.outcomeReview.create({
      data: {
        outcomeId: input.outcomeId,
        contractRevisionId: input.contractRevisionId,
        criterionId: criterion.id,
        sequence: (prev?.sequence ?? 0) + 1,
        result: input.result,
        evidenceIds: toJson([]),
        userConfirmed: input.result === "PASS",
        comment: input.comment.slice(0, 2000),
        reviewedBy: input.reviewedBy,
      },
    });
  }

  private async findDelegationRow(
    db: PrismaClient | Prisma.TransactionClient,
    enterpriseId: string,
    idOrHubId: string,
    direction?: "outbound" | "inbound"
  ) {
    if (UUID_PATTERN.test(idOrHubId)) {
      const byId = await db.enterpriseDelegation.findUnique({ where: { id: idOrHubId } });
      if (byId && byId.enterpriseId === enterpriseId && (!direction || byId.direction === direction)) {
        return byId;
      }
    }
    if (direction) {
      const byHub = await db.enterpriseDelegation.findUnique({
        where: { direction_hubDelegationId: { direction, hubDelegationId: idOrHubId } },
      });
      if (byHub && byHub.enterpriseId === enterpriseId) return byHub;
    } else {
      const byHub = await db.enterpriseDelegation.findFirst({
        where: { enterpriseId, hubDelegationId: idOrHubId },
        orderBy: { createdAt: "desc" },
      });
      if (byHub) return byHub;
    }
    return null;
  }
}
