import { createHash } from "node:crypto";
import {
  ApiError,
  type DelegationAuthorizedEvidenceRef,
  type EnterpriseDelegationStatus,
  type MinimalHandoverManifestPayload,
} from "@outcomego/contracts";
import type { Prisma, PrismaClient } from "@outcomego/db";
import { getServerSpaceConfig } from "../space-mode";
import type {
  EnterpriseHubCollabGateway,
  HubRevocationAbortAckPayload,
} from "./enterprise-hub-collab-client";
import type { EnterpriseCollabActor } from "./enterprise-channel-service";
import { sanitizeHandoverManifestPayload } from "./outbound-collab-sanitizer";
import { appendEvent, toJson } from "./service-utils";

export interface HandoverManifestBuildOptions {
  enterpriseId: string;
  outcomeId: string;
  ownerUserId: string;
  goalSummary?: string;
  materialGaps?: string[];
  authorizedEvidenceRefs?: DelegationAuthorizedEvidenceRef[];
  extraPendingVerificationItems?: Array<{ itemId: string; summary: string; occurredAt: string }>;
  /** When false, only updates if a manifest already exists or cross-employee delegation exists. */
  requireDelegationActivated?: boolean;
}

export interface HandoverManifestView {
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

export interface OutboxFlushResult {
  processed: number;
  delivered: number;
  failed: number;
}

export interface SuccessorContinuationResult {
  outcomeId: string;
  outcomeRef: string;
  enterpriseId: string;
  successorUserId: string;
  originalOwnerUserId: string | null;
  manifestRevision: number;
  rehydratedDelegationCount: number;
  pendingVerificationCount: number;
}

const MAX_OUTBOX_ATTEMPTS = 10;

const sha256Hex = (value: string): string => createHash("sha256").update(value).digest("hex");

const backoffMsForAttempt = (attempts: number): number =>
  Math.min(300_000, 1_000 * 2 ** Math.min(attempts, 9));

const toManifestView = (row: {
  id: string;
  outcomeId: string;
  enterpriseId: string;
  outcomeRef: string;
  ownerUserId: string;
  manifestRevision: number;
  payload: Prisma.JsonValue;
  contentHash: string;
  syncStatus: string;
  lastSyncedAt: Date | null;
  updatedAt: Date;
}): HandoverManifestView => ({
  id: row.id,
  outcomeId: row.outcomeId,
  enterpriseId: row.enterpriseId,
  outcomeRef: row.outcomeRef,
  ownerUserId: row.ownerUserId,
  manifestRevision: row.manifestRevision,
  payload: row.payload as unknown as MinimalHandoverManifestPayload,
  contentHash: row.contentHash,
  syncStatus: row.syncStatus,
  lastSyncedAt: row.lastSyncedAt ? row.lastSyncedAt.toISOString() : null,
  updatedAt: row.updatedAt.toISOString(),
});

/**
 * Manages minimal business handover manifests for enterprise Outcomes.
 * - Activated ONLY when an enterprise Outcome establishes its first cross-employee delegation.
 * - Personal drafts and undelegated Outcomes NEVER generate or upload manifests.
 * - Delivers updates asynchronously via durable `EnterpriseCollabOutbox` with exponential backoff.
 * - Supports offline/offboarding task successors pulling the manifest from Hub 005 to resume work.
 */
export class OutcomeHandoverManifestService {
  private readonly getEnv: () => NodeJS.ProcessEnv;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly hubClient: EnterpriseHubCollabGateway | null,
    options: { env?: () => NodeJS.ProcessEnv } = {}
  ) {
    this.getEnv = options.env ?? (() => process.env);
  }

  private requireEnterprise(): { enterpriseId: string; hubClient: EnterpriseHubCollabGateway } {
    const config = getServerSpaceConfig(this.getEnv());
    if (config.spaceKind !== "enterprise") {
      throw new ApiError(
        403,
        "enterprise_collab_disabled",
        "Handover manifest sync is disabled in personal space"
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

  /**
   * Builds (or updates) an `OutcomeHandoverManifest` inside an active DB transaction and
   * enqueues a durable `EnterpriseCollabOutbox` record.
   * Refuses personal Outcomes and skips undelegated drafts when `requireDelegationActivated` is true.
   */
  async syncManifestInTransaction(
    tx: Prisma.TransactionClient,
    options: HandoverManifestBuildOptions
  ): Promise<HandoverManifestView | null> {
    const outcome = await tx.outcome.findUnique({
      where: { id: options.outcomeId },
      include: {
        currentRevision: {
          include: { criteria: { orderBy: { ordinal: "asc" } } },
        },
        workItems: {
          orderBy: { ordinal: "asc" },
          select: {
            id: true,
            title: true,
            status: true,
            executorType: true,
            externalSideEffectState: true,
            statusReason: true,
          },
        },
        enterpriseDelegations: {
          orderBy: { createdAt: "asc" },
        },
        evidence: {
          where: { sourceType: "enterprise_delegation" },
          orderBy: { capturedAt: "asc" },
        },
        handoverManifest: true,
      },
    });
    if (!outcome) return null;

    // Personal Outcomes or drafts never generate an enterprise handover manifest.
    if (!outcome.enterpriseId || outcome.enterpriseId !== options.enterpriseId) {
      return null;
    }

    const requireDelegation = options.requireDelegationActivated ?? true;
    if (
      requireDelegation &&
      outcome.enterpriseDelegations.length === 0 &&
      !outcome.handoverManifest
    ) {
      return null;
    }

    const outcomeRef =
      outcome.handoverManifest?.outcomeRef ??
      outcome.handoverAuditRef ??
      `ent:${options.enterpriseId}:outcome:${outcome.id}`;

    if (!outcome.handoverAuditRef) {
      await tx.outcome.update({
        where: { id: outcome.id },
        data: { handoverAuditRef: outcomeRef },
      });
    }

    // Aggregate unsettled external side effects from runs & delegations on this Outcome.
    const runs = await tx.run.findMany({
      where: { outcomeId: outcome.id },
      select: { id: true, externalSideEffectState: true, updatedAt: true },
    });
    const runIds = runs.map((r) => r.id);
    const sideEffects = runIds.length
      ? await tx.runSideEffectRecord.findMany({
          where: {
            runId: { in: runIds },
            status: { in: ["pending", "pending_verify", "unknown", "uncertain"] },
          },
          orderBy: { createdAt: "asc" },
        })
      : [];

    const pendingVerificationMap = new Map<
      string,
      { itemId: string; summary: string; occurredAt: string }
    >();
    for (const se of sideEffects) {
      pendingVerificationMap.set(se.actionId || se.id, {
        itemId: se.actionId || se.id,
        summary: `External side effect (${se.actionType}) requires manual verification before retry`,
        occurredAt: se.createdAt.toISOString(),
      });
    }
    for (const delegation of outcome.enterpriseDelegations) {
      if (delegation.needsVerification) {
        const key = `delegation:${delegation.hubDelegationId}:verify`;
        pendingVerificationMap.set(key, {
          itemId: key,
          summary: `Delegation ${delegation.hubDelegationId} was interrupted with unknown external side effects (${delegation.revocationReason ?? "external_result_unknown"})`,
          occurredAt: delegation.updatedAt.toISOString(),
        });
      }
    }
    for (const extra of options.extraPendingVerificationItems ?? []) {
      pendingVerificationMap.set(extra.itemId, extra);
    }

    const existingPayload = outcome.handoverManifest?.payload as
      | Partial<MinimalHandoverManifestPayload>
      | undefined;

    const evidenceMap = new Map<string, DelegationAuthorizedEvidenceRef>();
    for (const ref of existingPayload?.authorizedEvidenceRefs ?? []) {
      evidenceMap.set(ref.evidenceId, ref);
    }
    for (const ev of outcome.evidence) {
      evidenceMap.set(ev.id, {
        evidenceId: ev.id,
        title: ev.sourceRef.slice(0, 120),
        summary: ev.contentSummary.slice(0, 500),
        contentHash: ev.contentHash ?? sha256Hex(`${ev.id}:${ev.sourceRef}:${ev.contentSummary}`),
        sourceType: ev.sourceType,
      });
    }
    for (const ref of options.authorizedEvidenceRefs ?? []) {
      evidenceMap.set(ref.evidenceId, ref);
    }

    const nextRevision = (outcome.handoverManifest?.manifestRevision ?? 0) + 1;
    const now = new Date();
    const rawPayload: MinimalHandoverManifestPayload = {
      schemaVersion: 1,
      outcomeRef,
      enterpriseId: options.enterpriseId,
      ownerUserId: options.ownerUserId || outcome.ownerUserId || outcome.ownerId,
      title: outcome.title,
      goalSummary:
        options.goalSummary?.trim() ||
        existingPayload?.goalSummary ||
        outcome.description.trim() ||
        outcome.title,
      acceptanceCriteriaSnapshot: (outcome.currentRevision?.criteria ?? []).map((c) => ({
        ordinal: c.ordinal,
        statement: c.statement,
        required: c.required,
        verificationMethod: c.verificationMethod,
      })),
      openWorkItems: outcome.workItems
        .filter((w) => !["completed", "accepted", "cancelled"].includes(w.status))
        .map((w) => ({
          workItemId: w.id,
          title: w.title,
          status: w.status,
          executorType: w.executorType,
        })),
      activeDelegations: outcome.enterpriseDelegations.map((d) => ({
        hubDelegationId: d.hubDelegationId,
        originInitiatorUserId: d.originInitiatorUserId,
        senderUserId: d.senderUserId,
        assigneeUserId: d.assigneeUserId,
        status: d.status as EnterpriseDelegationStatus,
        needsVerification: d.needsVerification,
      })),
      authorizedEvidenceRefs: [...evidenceMap.values()],
      materialGaps: options.materialGaps ?? existingPayload?.materialGaps ?? [],
      pendingVerificationItems: [...pendingVerificationMap.values()],
      manifestRevision: nextRevision,
      updatedAt: now.toISOString(),
    };

    // Strict allow-list & privacy scan before persisting or queueing for Hub upload.
    const sanitized = sanitizeHandoverManifestPayload(rawPayload);
    const contentHash = sha256Hex(JSON.stringify(sanitized));

    const manifest = await tx.outcomeHandoverManifest.upsert({
      where: { outcomeId: outcome.id },
      create: {
        outcomeId: outcome.id,
        enterpriseId: options.enterpriseId,
        outcomeRef,
        ownerUserId: sanitized.ownerUserId,
        manifestRevision: nextRevision,
        payload: toJson(sanitized),
        contentHash,
        syncStatus: "pending",
      },
      update: {
        ownerUserId: sanitized.ownerUserId,
        manifestRevision: nextRevision,
        payload: toJson(sanitized),
        contentHash,
        syncStatus: "pending",
      },
    });

    const deliveryKey = `handover_manifest:${outcomeRef}:rev:${nextRevision}`;
    await tx.enterpriseCollabOutbox.upsert({
      where: { deliveryKey },
      create: {
        deliveryKey,
        enterpriseId: options.enterpriseId,
        topic: "handover_manifest.sync",
        entityId: outcome.id,
        payload: toJson(sanitized),
        status: "pending",
        attempts: 0,
        availableAt: now,
      },
      update: {
        payload: toJson(sanitized),
        status: "pending",
        availableAt: now,
      },
    });

    await appendEvent(tx, "enterprise.handover_manifest.updated", outcome.id, {
      outcomeId: outcome.id,
      outcomeRef,
      manifestRevision: nextRevision,
      pendingVerificationCount: sanitized.pendingVerificationItems.length,
    });

    return toManifestView(manifest);
  }

  /** Enqueues a durable revocation abort-ack into `EnterpriseCollabOutbox`. */
  async enqueueAbortAckInTransaction(
    tx: Prisma.TransactionClient,
    deliveryKey: string,
    payload: HubRevocationAbortAckPayload
  ): Promise<void> {
    await tx.enterpriseCollabOutbox.upsert({
      where: { deliveryKey },
      create: {
        deliveryKey,
        enterpriseId: payload.enterpriseId,
        topic: "revocation.abort_ack",
        entityId: payload.hubEventId ?? payload.targetUserId ?? null,
        payload: toJson(payload),
        status: "pending",
        attempts: 0,
        availableAt: new Date(),
      },
      update: {},
    });
  }

  /** Retrieves the local minimal handover manifest for an Outcome (404 for personal/undelegated drafts). */
  async getManifest(
    outcomeId: string,
    actor?: EnterpriseCollabActor
  ): Promise<HandoverManifestView> {
    const { enterpriseId } = this.requireEnterprise();
    if (actor) {
      if (!actor.userId?.trim()) {
        throw new ApiError(401, "unauthorized", "Enterprise user identity is required");
      }
      if (actor.role === "guest") {
        throw new ApiError(
          403,
          "guest_action_forbidden",
          "External guests are not permitted to inspect handover manifests"
        );
      }
    }
    const row = await this.prisma.outcomeHandoverManifest.findUnique({
      where: { outcomeId },
    });
    if (!row || row.enterpriseId !== enterpriseId) {
      throw new ApiError(
        404,
        "handover_manifest_not_found",
        "No handover manifest exists for this Outcome (personal or undelegated drafts never create manifests)"
      );
    }
    if (actor) {
      const actorUserId = actor.userId!.trim();
      let authorized = row.ownerUserId === actorUserId;
      if (!authorized) {
        const outcome = await this.prisma.outcome.findUnique({
          where: { id: outcomeId },
          select: { ownerUserId: true, ownerId: true },
        });
        if (outcome && (outcome.ownerUserId === actorUserId || outcome.ownerId === actorUserId)) {
          authorized = true;
        }
      }
      if (!authorized) {
        const payload = row.payload as unknown as Partial<MinimalHandoverManifestPayload> | null;
        if (
          payload?.activeDelegations?.some(
            (d) => d.assigneeUserId === actorUserId
          )
        ) {
          authorized = true;
        }
      }
      if (!authorized) {
        const participantDelegation = await this.prisma.enterpriseDelegation.findFirst({
          where: {
            enterpriseId,
            outcomeId,
            OR: [
              { senderUserId: actorUserId },
              { assigneeUserId: actorUserId },
              { originInitiatorUserId: actorUserId },
            ],
          },
          select: { id: true },
        });
        if (participantDelegation) {
          authorized = true;
        }
      }
      if (!authorized) {
        throw new ApiError(
          403,
          "handover_manifest_forbidden",
          "Only the Outcome owner or an authorized collaboration participant may inspect this handover manifest"
        );
      }
    }
    return toManifestView(row);
  }

  /**
   * Flushes due `EnterpriseCollabOutbox` entries to Hub 005 with exponential backoff on failure.
   */
  async flushOutbox(options: { limit?: number } = {}): Promise<OutboxFlushResult> {
    const config = getServerSpaceConfig(this.getEnv());
    if (config.spaceKind !== "enterprise" || !config.enterpriseId || !this.hubClient) {
      return { processed: 0, delivered: 0, failed: 0 };
    }

    const now = new Date();
    const pending = await this.prisma.enterpriseCollabOutbox.findMany({
      where: {
        enterpriseId: config.enterpriseId,
        status: { in: ["pending", "failed"] },
        availableAt: { lte: now },
        attempts: { lt: MAX_OUTBOX_ATTEMPTS },
      },
      orderBy: [{ availableAt: "asc" }, { createdAt: "asc" }],
      take: options.limit ?? 20,
    });

    let delivered = 0;
    let failed = 0;

    for (const item of pending) {
      const nextAttempts = item.attempts + 1;
      try {
        if (item.topic === "handover_manifest.sync") {
          const payload = sanitizeHandoverManifestPayload(
            item.payload as unknown as MinimalHandoverManifestPayload
          );
          const result = await this.hubClient.syncHandoverManifest({
            payload,
            deliveryKey: item.deliveryKey,
          });
          const syncedAt = result.syncedAt ? new Date(result.syncedAt) : new Date();
          await this.prisma.$transaction(async (tx) => {
            await tx.enterpriseCollabOutbox.update({
              where: { id: item.id },
              data: {
                status: "delivered",
                attempts: nextAttempts,
                deliveredAt: syncedAt,
                error: undefined,
              },
            });
            await tx.outcomeHandoverManifest.updateMany({
              where: {
                outcomeRef: payload.outcomeRef,
                manifestRevision: { lte: payload.manifestRevision },
              },
              data: {
                syncStatus: "synced",
                lastSyncedAt: syncedAt,
              },
            });
          });
          delivered += 1;
        } else if (item.topic === "revocation.abort_ack") {
          const ackPayload = item.payload as unknown as HubRevocationAbortAckPayload;
          await this.hubClient.ackRevocationAbort(ackPayload);
          await this.prisma.enterpriseCollabOutbox.update({
            where: { id: item.id },
            data: {
              status: "delivered",
              attempts: nextAttempts,
              deliveredAt: new Date(),
              error: undefined,
            },
          });
          delivered += 1;
        } else {
          await this.prisma.enterpriseCollabOutbox.update({
            where: { id: item.id },
            data: {
              status: "delivered",
              attempts: nextAttempts,
              deliveredAt: new Date(),
            },
          });
          delivered += 1;
        }
      } catch (error) {
        failed += 1;
        const nextAvailableAt = new Date(Date.now() + backoffMsForAttempt(nextAttempts));
        const code = error instanceof ApiError ? error.code : "hub_unreachable_fail_closed";
        const message = error instanceof Error ? error.message : String(error);
        await this.prisma.enterpriseCollabOutbox.update({
          where: { id: item.id },
          data: {
            status: "failed",
            attempts: nextAttempts,
            availableAt: nextAvailableAt,
            error: toJson({ code, message: message.slice(0, 500) }),
          },
        });
      }
    }

    return { processed: pending.length, delivered, failed };
  }

  /**
   * Allows a Hub-designated task successor to pull the minimal handover manifest from Hub 005
   * while the original initiator's instance is offline, creating a local continuation Outcome
   * and rehydrating active delegations without accessing any former private chat or memory.
   */
  async pullAndResumeForSuccessor(
    outcomeRef: string,
    actor: EnterpriseCollabActor
  ): Promise<SuccessorContinuationResult> {
    const { enterpriseId, hubClient } = this.requireEnterprise();
    if (!actor.userId?.trim()) {
      throw new ApiError(401, "unauthorized", "Enterprise user identity is required");
    }
    if (actor.role === "guest") {
      throw new ApiError(
        403,
        "guest_action_forbidden",
        "External guests cannot assume business handover continuation"
      );
    }

    const fetched = await hubClient.fetchHandoverManifest(
      { outcomeRef },
      {
        actorUserId: actor.userId,
        actorRole: actor.role ?? null,
        bearerToken: actor.bearerToken,
      }
    );

    if (
      !fetched.authorized ||
      (fetched.successorUserId && fetched.successorUserId !== actor.userId)
    ) {
      throw new ApiError(
        403,
        "delegation_acceptance_forbidden",
        "Only the Hub-authorized task successor may pull and resume this handover manifest"
      );
    }

    const sanitized = sanitizeHandoverManifestPayload(fetched.manifest);
    if (sanitized.enterpriseId !== enterpriseId) {
      throw new ApiError(
        403,
        "delegation_acceptance_forbidden",
        "Handover manifest belongs to a different enterprise"
      );
    }

    const contentHash = sha256Hex(JSON.stringify(sanitized));
    const dedupeKey = `handover_resume:${sanitized.outcomeRef}`;

    return this.prisma.$transaction(async (tx) => {
      let outcome = await tx.outcome.findUnique({
        where: { ownerId_dedupeKey: { ownerId: actor.userId, dedupeKey } },
      });

      if (!outcome) {
        outcome = await tx.outcome.create({
          data: {
            ownerId: actor.userId,
            ownerUserId: actor.userId,
            enterpriseId,
            handoverAuditRef: sanitized.outcomeRef,
            title: sanitized.title,
            description: sanitized.goalSummary,
            status: "running",
            dedupeKey,
            createdBy: `user:${actor.userId}`,
            sourceRef: toJson({
              kind: "enterprise_handover_continuation",
              outcomeRef: sanitized.outcomeRef,
              originalOwnerUserId: fetched.originalOwnerUserId ?? sanitized.ownerUserId,
              manifestRevision: sanitized.manifestRevision,
            }),
          },
        });
      } else {
        outcome = await tx.outcome.update({
          where: { id: outcome.id },
          data: {
            ownerUserId: actor.userId,
            title: sanitized.title,
            description: sanitized.goalSummary,
            handoverAuditRef: sanitized.outcomeRef,
          },
        });
      }

      const now = new Date();
      const existingByRef = await tx.outcomeHandoverManifest.findUnique({
        where: { outcomeRef: sanitized.outcomeRef },
      });
      if (existingByRef) {
        await tx.outcomeHandoverManifest.update({
          where: { id: existingByRef.id },
          data: {
            outcomeId: outcome.id,
            ownerUserId: actor.userId,
            manifestRevision: sanitized.manifestRevision,
            payload: toJson(sanitized),
            contentHash,
            syncStatus: "synced",
            lastSyncedAt: now,
          },
        });
      } else {
        await tx.outcomeHandoverManifest.upsert({
          where: { outcomeId: outcome.id },
          create: {
            outcomeId: outcome.id,
            enterpriseId,
            outcomeRef: sanitized.outcomeRef,
            ownerUserId: actor.userId,
            manifestRevision: sanitized.manifestRevision,
            payload: toJson(sanitized),
            contentHash,
            syncStatus: "synced",
            lastSyncedAt: now,
          },
          update: {
            ownerUserId: actor.userId,
            manifestRevision: sanitized.manifestRevision,
            payload: toJson(sanitized),
            contentHash,
            syncStatus: "synced",
            lastSyncedAt: now,
          },
        });
      }

      let rehydratedDelegationCount = 0;
      for (const active of sanitized.activeDelegations) {
        const existingDelegation = await tx.enterpriseDelegation.findUnique({
          where: {
            direction_hubDelegationId: {
              direction: "outbound",
              hubDelegationId: active.hubDelegationId,
            },
          },
        });
        if (!existingDelegation) {
          await tx.enterpriseDelegation.create({
            data: {
              hubDelegationId: active.hubDelegationId,
              direction: "outbound",
              enterpriseId,
              outcomeId: outcome.id,
              originInitiatorUserId: active.originInitiatorUserId,
              originOutcomeRef: sanitized.outcomeRef,
              originScopeCeiling: toJson({ allowedResources: [] }),
              senderUserId: active.senderUserId,
              assigneeUserId: active.assigneeUserId,
              costCenterOrProject: sanitized.outcomeRef,
              purpose: sanitized.title,
              scope: toJson({ allowedResources: [] }),
              expectedDeliverable: sanitized.goalSummary,
              acceptanceCriteria: toJson(sanitized.acceptanceCriteriaSnapshot),
              status: active.status,
              needsVerification: Boolean(active.needsVerification),
              idempotencyKey: `handover_rehydrate:${actor.userId}:${active.hubDelegationId}`,
            },
          });
          rehydratedDelegationCount += 1;
        } else if (!existingDelegation.outcomeId) {
          await tx.enterpriseDelegation.update({
            where: { id: existingDelegation.id },
            data: { outcomeId: outcome.id },
          });
        }
      }

      await appendEvent(tx, "enterprise.handover_manifest.resumed", outcome.id, {
        outcomeId: outcome.id,
        outcomeRef: sanitized.outcomeRef,
        successorUserId: actor.userId,
        originalOwnerUserId: fetched.originalOwnerUserId ?? sanitized.ownerUserId,
        manifestRevision: sanitized.manifestRevision,
        rehydratedDelegationCount,
      });

      return {
        outcomeId: outcome.id,
        outcomeRef: sanitized.outcomeRef,
        enterpriseId,
        successorUserId: actor.userId,
        originalOwnerUserId: fetched.originalOwnerUserId ?? sanitized.ownerUserId,
        manifestRevision: sanitized.manifestRevision,
        rehydratedDelegationCount,
        pendingVerificationCount: sanitized.pendingVerificationItems.length,
      };
    });
  }
}
