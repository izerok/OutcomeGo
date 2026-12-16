import {
  ApiError,
  type SanitizedBotHandoverUncertainSideEffect,
} from "@outcomego/contracts";
import { COMPUTER_API_PATHS } from "@outcomego/contracts/service-protocol";
import { Prisma, type PrismaClient } from "@outcomego/db";
import {
  type AgentDataStore,
  cleanupRetiredAgent,
  clearCurationRevisions,
  lockAgentLifecycle,
  releaseGroupTasksForBots,
  stopRequestProgress,
} from "@outcomego/messaging";
import {
  appendSegmentedAuditEvent,
  type ComputerFetch,
  metadataRecord,
} from "./service-utils";

export interface FreezeBotOptions {
  actorUserId?: string | null;
  enterpriseId?: string | null;
  abortRuntime?: boolean;
}

export interface FreezeBotResult {
  botId: string;
  ownerUserId: string | null;
  ownershipEpoch: number;
  lifecycleStatus: "frozen";
  frozenReason: string;
  cancelledRunIds: string[];
  stoppedSubagentIds: string[];
  pausedRoutineCount: number;
  disabledWebhookCount: number;
  disabledBindingCount: number;
  revokedBitwardenApprovalCount: number;
  revokedNetworkApprovalCount: number;
  uncertainSideEffects: SanitizedBotHandoverUncertainSideEffect[];
  runtimeWarnings: string[];
}

export interface UnfreezeBotResult {
  botId: string;
  ownerUserId: string | null;
  ownershipEpoch: number;
  lifecycleStatus: "active";
}

export interface FinalizeSourceTransferOptions {
  actorUserId?: string | null;
  triggerCleanup?: boolean;
}

export interface FinalizeSourceTransferResult {
  botId: string;
  handoverId: string;
  lifecycleStatus: "transferred";
  transferredEpoch: number;
  alreadyTransferred: boolean;
  cleanupPending: boolean;
  cleanupWarnings: string[];
}

const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/**
 * Collects sanitized summaries of uncertain external side effects for a bot without
 * including message bodies, private content, or credentials.
 */
export async function scanUncertainExternalSideEffects(
  db: PrismaClient | Prisma.TransactionClient,
  botId: string
): Promise<SanitizedBotHandoverUncertainSideEffect[]> {
  const results: SanitizedBotHandoverUncertainSideEffect[] = [];

  const [deliveries, invocations, sideEffects, draftMessages] = await Promise.all([
    db.externalOutboundDelivery.findMany({
      where: { botId, status: { in: ["uncertain", "sending"] } },
      select: { id: true, callId: true, status: true, errorCode: true, createdAt: true, updatedAt: true },
      orderBy: { createdAt: "asc" },
    }),
    db.pluginInvocation.findMany({
      where: {
        botId,
        OR: [
          { status: "running" },
          { status: "failed", error: { in: ["external_side_effect_uncertain", "plugin_restart_unknown_outcome"] } },
        ],
      },
      select: { id: true, callId: true, toolName: true, status: true, startedAt: true },
      orderBy: { startedAt: "asc" },
    }),
    db.runSideEffectRecord.findMany({
      where: { botId, status: { in: ["unknown", "pending_verify", "uncertain"] } },
      select: { id: true, actionId: true, actionType: true, externalRef: true, status: true, createdAt: true },
      orderBy: { createdAt: "asc" },
    }),
    db.channelMessage.findMany({
      where: { senderBotId: botId },
      select: { id: true, metadata: true, createdAt: true },
      orderBy: { createdAt: "desc" },
      take: 100,
    }),
  ]);

  for (const delivery of deliveries) {
    results.push({
      actionId: delivery.id,
      actionType: "external_outbound_delivery",
      occurredAt: (delivery.updatedAt ?? delivery.createdAt).toISOString(),
      externalRef: delivery.callId,
      status: "uncertain",
      summary: `Outbound delivery ${delivery.id} has uncertain confirmation (${delivery.errorCode ?? delivery.status}); manual verification required before any retry`,
    });
  }

  for (const invocation of invocations) {
    results.push({
      actionId: invocation.id,
      actionType: "plugin_invocation",
      occurredAt: invocation.startedAt.toISOString(),
      externalRef: invocation.callId,
      status: "pending_verify",
      summary: `Unsettled plugin invocation (${invocation.toolName}) requires manual verification before retrying`,
    });
  }

  for (const record of sideEffects) {
    results.push({
      actionId: record.actionId || record.id,
      actionType: record.actionType || "run_side_effect",
      occurredAt: record.createdAt.toISOString(),
      externalRef: record.externalRef ?? record.id,
      status: "pending_verify",
      summary: `Unverified external side effect (${record.actionType}) requires manual verification`,
    });
  }

  for (const message of draftMessages) {
    const metadata = metadataRecord(message.metadata);
    if (metadata.type !== "external-draft") continue;
    const cardState = typeof metadata.cardState === "string" ? metadata.cardState : null;
    if (cardState !== "sending" && cardState !== "unknown") continue;
    const draft = metadataRecord(metadata.draft);
    const platform = typeof draft.platform === "string" ? draft.platform : "external";
    results.push({
      actionId: message.id,
      actionType: `external_draft_${platform}`,
      occurredAt: message.createdAt.toISOString(),
      externalRef: message.id,
      status: "uncertain",
      summary: `External ${platform} send (${message.id}) did not confirm delivery; verify destination before resending`,
    });
  }

  return results;
}

export class BotRevocationService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly computerFetch?: ComputerFetch,
    private readonly agentData?: Pick<AgentDataStore, "deleteAgentFiles" | "repairActiveAgentAfterDeletion">,
    private readonly revokeBotVnc?: (botId: string) => void
  ) {}

  /**
   * Freezes an enterprise bot immediately: cancels active runs/subagents, pauses routines,
   * disables external bindings/webhooks, revokes Bitwarden & network approvals, records
   * uncertain side effects without retrying, and preserves `ownerUserId` & `ownershipEpoch`.
   * Strictly refuses to touch personal bots.
   */
  async freezeBot(
    botId: string,
    reason: string,
    options: FreezeBotOptions = {}
  ): Promise<FreezeBotResult> {
    if (!UUID_PATTERN.test(botId)) {
      throw new ApiError(404, "bot_not_found", "Bot not found");
    }
    const normalizedReason = reason.trim() || "suspended";
    const now = new Date();

    const txResult = await this.prisma.$transaction(async (tx) => {
      await lockAgentLifecycle(tx, botId);
      const bot = await tx.bot.findUnique({
        where: { id: botId },
        include: { subagentIdentity: { select: { id: true } } },
      });
      if (!bot || bot.subagentIdentity) {
        throw new ApiError(404, "bot_not_found", "Bot not found");
      }
      if (bot.spaceType === "personal") {
        throw new ApiError(
          403,
          "personal_bot_enterprise_action_forbidden",
          "Personal space bots cannot be frozen or controlled by enterprise policies"
        );
      }
      if (options.enterpriseId && bot.enterpriseId && bot.enterpriseId !== options.enterpriseId) {
        throw new ApiError(403, "bot_ownership_forbidden", "Enterprise mismatch for bot revocation");
      }
      if (bot.enterpriseLifecycleStatus === "transferred") {
        throw new ApiError(409, "bot_transferred", "Transferred enterprise bots cannot be frozen");
      }

      const children = await tx.subagent.findMany({
        where: { parentBotId: botId },
        select: { id: true, childBotId: true, currentRunId: true, status: true },
      });
      const ownerIds = [botId, ...children.map((child) => child.childBotId)];
      await stopRequestProgress(tx, botId);
      for (const childBotId of children.map((child) => child.childBotId).sort()) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`bot-run-claim:${childBotId}`}))`;
      }
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`routine-bot:${botId}`}))`;

      // Freeze WITHOUT altering ownerUserId or incrementing ownershipEpoch.
      await tx.bot.update({
        where: { id: botId },
        data: {
          enterpriseLifecycleStatus: "frozen",
          frozenReason: normalizedReason,
        },
      });

      const activeRuns = await tx.run.findMany({
        where: { botId: { in: ownerIds }, status: { in: ["queued", "running"] } },
        select: { id: true, botId: true, status: true },
      });
      const activeRunIds = activeRuns.map((run) => run.id);
      const runningRunIds = activeRuns.filter((run) => run.status === "running").map((run) => run.id);

      if (activeRunIds.length > 0) {
        await tx.run.updateMany({
          where: { id: { in: activeRunIds }, status: { in: ["queued", "running"] } },
          data: {
            status: "cancelled",
            completedAt: now,
            error: {
              code: "bot_frozen",
              message: `Bot frozen (${normalizedReason})`,
            },
          },
        });
        await tx.inboxEvent.updateMany({
          where: { runId: { in: activeRunIds }, status: { in: ["pending", "processing"] } },
          data: {
            status: "completed",
            completedAt: now,
            error: { code: "bot_frozen", reason: normalizedReason },
          },
        });
      }
      await tx.inboxEvent.updateMany({
        where: { botId: { in: ownerIds }, status: { in: ["pending", "processing"] } },
        data: {
          status: "completed",
          completedAt: now,
          error: { code: "bot_frozen", reason: normalizedReason },
        },
      });
      await tx.botRunLease.deleteMany({ where: { botId: { in: ownerIds } } });

      const activeChildren = children.filter((child) =>
        ["provisioning", "queued", "running", "waiting"].includes(child.status)
      );
      const stoppedSubagentIds = activeChildren.map((child) => child.id);
      if (stoppedSubagentIds.length > 0) {
        await tx.subagent.updateMany({
          where: {
            id: { in: stoppedSubagentIds },
            status: { in: ["provisioning", "queued", "running", "waiting"] },
          },
          data: { status: "stopped", stoppedAt: now, completedAt: now, nextCheckAt: null },
        });
        await tx.subagentAttempt.updateMany({
          where: {
            subagentId: { in: stoppedSubagentIds },
            status: { in: ["provisioning", "queued", "running", "waiting"] },
          },
          data: { status: "stopped", stoppedAt: now, completedAt: now },
        });
      }

      // Pause all routines for this bot.
      const routines = await tx.routine.findMany({
        where: { botId, deletedAt: null },
        select: { id: true },
      });
      const routineIds = routines.map((r) => r.id);
      const pausedRoutines = await tx.routine.updateMany({
        where: { botId, deletedAt: null },
        data: {
          enabled: false,
          pausedAt: now,
          nextRunAt: null,
        },
      });

      // Disable automation webhooks attached to the bot or its routines.
      const webhookWhere: Prisma.AutomationWebhookWhereInput = {
        OR: [
          { ownerKind: "bot", ownerId: botId },
          ...(routineIds.length > 0 ? [{ routineId: { in: routineIds } }] : []),
        ],
      };
      const disabledWebhooks = await tx.automationWebhook.updateMany({
        where: webhookWhere,
        data: {
          enabled: false,
          status: "revoked",
          statusMessage: `Frozen: ${normalizedReason}`,
        },
      });

      // Disable external messaging bindings and release leases.
      const disabledBindings = await tx.externalMessagingBinding.updateMany({
        where: { botId },
        data: {
          enabled: false,
          status: "needs_attention",
          lastErrorCode: "bot_frozen",
          lastErrorAt: now,
          leaseOwner: null,
          leaseExpiresAt: null,
        },
      });

      // Immediately revoke Bitwarden and computer network policy approvals.
      const revokedBitwarden = await tx.bitwardenReadApproval.updateMany({
        where: {
          botId: { in: ownerIds },
          OR: [
            { status: { in: ["pending", "approved"] } },
            { leaseTokenHash: { not: null } },
          ],
        },
        data: {
          status: "expired",
          expiresAt: now,
          leaseTokenHash: null,
          leaseExpiresAt: null,
        },
      });
      const revokedNetwork = await tx.computerNetworkPolicyApproval.updateMany({
        where: {
          botId: { in: ownerIds },
          status: { in: ["verification_pending", "approval_pending", "approved"] },
        },
        data: {
          status: "expired",
          expiresAt: now,
        },
      });

      // Pause active memory curation run tracking.
      await tx.botMemoryCuration.updateMany({
        where: { botId },
        data: {
          activeRunId: null,
          lastStatus: "cancelled",
          lastSkipReason: "bot_frozen",
        },
      });

      // Close active voice sessions for the frozen bot.
      await tx.voiceSession.updateMany({
        where: { botId, status: { in: ["created", "active"] } },
        data: { status: "ended", endedAt: now, closeReason: "bot_frozen" },
      });

      // Mark in-flight external deliveries / plugin invocations as uncertain without retrying.
      await tx.externalOutboundDelivery.updateMany({
        where: { botId, status: "sending" },
        data: {
          status: "uncertain",
          errorCode: "external_side_effect_uncertain",
          errorMessage: "Delivery interrupted by bot revocation; verify before retrying",
          deliveryLeaseOwner: null,
          deliveryLeaseExpiresAt: null,
        },
      });
      await tx.pluginInvocation.updateMany({
        where: { botId: { in: ownerIds }, status: "running" },
        data: {
          status: "failed",
          error: "external_side_effect_uncertain",
          completedAt: now,
        },
      });

      const uncertainSideEffects = await scanUncertainExternalSideEffects(tx, botId);

      await appendSegmentedAuditEvent(
        tx,
        "bot.frozen",
        botId,
        {
          botId,
          reason: normalizedReason,
          cancelledRunCount: activeRunIds.length,
          stoppedSubagentCount: stoppedSubagentIds.length,
          pausedRoutineCount: pausedRoutines.count,
          disabledWebhookCount: disabledWebhooks.count,
          disabledBindingCount: disabledBindings.count,
          revokedBitwardenApprovalCount: revokedBitwarden.count,
          revokedNetworkApprovalCount: revokedNetwork.count,
          uncertainSideEffectCount: uncertainSideEffects.length,
        },
        {
          actorUserId: options.actorUserId ?? bot.ownerUserId,
          ownershipEpoch: bot.ownershipEpoch,
        }
      );

      return {
        bot,
        ownerIds,
        activeRunIds,
        runningRunIds,
        stoppedSubagentIds,
        pausedRoutineCount: pausedRoutines.count,
        disabledWebhookCount: disabledWebhooks.count,
        disabledBindingCount: disabledBindings.count,
        revokedBitwardenApprovalCount: revokedBitwarden.count,
        revokedNetworkApprovalCount: revokedNetwork.count,
        uncertainSideEffects,
      };
    });

    for (const id of txResult.ownerIds) {
      this.revokeBotVnc?.(id);
    }

    const runtimeWarnings: string[] = [];
    if (this.computerFetch && options.abortRuntime !== false) {
      const safeCall = async (label: string, path: string, method: string, body?: unknown) => {
        try {
          const response = await this.computerFetch!(path, {
            method,
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
            signal: AbortSignal.timeout(5_000),
          });
          if (!response.ok) {
            const text = await response.text().catch(() => "");
            if (response.status === 400 && text.includes("Run is not actively executing")) return;
            runtimeWarnings.push(`${label}: HTTP ${response.status}`);
          }
        } catch (error) {
          runtimeWarnings.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
        }
      };

      await Promise.all([
        ...txResult.runningRunIds.map((runId) =>
          safeCall(`turn ${runId}`, COMPUTER_API_PATHS.turnCancel(runId), "POST", {
            reason: "bot_frozen",
            recovery: true,
          })
        ),
        ...txResult.ownerIds.map((id) =>
          safeCall(`shells ${id}`, COMPUTER_API_PATHS.backgroundShellsStop(id), "POST")
        ),
        ...txResult.ownerIds.map((id) =>
          safeCall(`screen ${id}`, `/v1/screens/${id}`, "DELETE")
        ),
      ]);
    }

    return {
      botId,
      ownerUserId: txResult.bot.ownerUserId,
      ownershipEpoch: txResult.bot.ownershipEpoch,
      lifecycleStatus: "frozen",
      frozenReason: normalizedReason,
      cancelledRunIds: txResult.activeRunIds,
      stoppedSubagentIds: txResult.stoppedSubagentIds,
      pausedRoutineCount: txResult.pausedRoutineCount,
      disabledWebhookCount: txResult.disabledWebhookCount,
      disabledBindingCount: txResult.disabledBindingCount,
      revokedBitwardenApprovalCount: txResult.revokedBitwardenApprovalCount,
      revokedNetworkApprovalCount: txResult.revokedNetworkApprovalCount,
      uncertainSideEffects: txResult.uncertainSideEffects,
      runtimeWarnings,
    };
  }

  /**
   * Unfreezes a frozen enterprise bot (e.g., after temporary suspension is lifted).
   * Preserves `ownerUserId` and `ownershipEpoch`. Never revives a `transferred` bot.
   */
  async unfreezeBot(
    botId: string,
    options: { actorUserId?: string | null; reason?: string } = {}
  ): Promise<UnfreezeBotResult> {
    if (!UUID_PATTERN.test(botId)) {
      throw new ApiError(404, "bot_not_found", "Bot not found");
    }
    return this.prisma.$transaction(async (tx) => {
      await lockAgentLifecycle(tx, botId);
      const bot = await tx.bot.findUnique({ where: { id: botId } });
      if (!bot) throw new ApiError(404, "bot_not_found", "Bot not found");
      if (bot.spaceType === "personal") {
        throw new ApiError(
          403,
          "personal_bot_enterprise_action_forbidden",
          "Personal space bots are not managed by enterprise lifecycle"
        );
      }
      if (bot.enterpriseLifecycleStatus === "transferred") {
        throw new ApiError(409, "bot_transferred", "Transferred enterprise bots cannot be reactivated");
      }
      if (bot.enterpriseLifecycleStatus === "handover_pending") {
        throw new ApiError(
          409,
          "bot_handover_pending",
          "Bot is currently pending handover and cannot be unfrozen directly"
        );
      }
      await tx.bot.update({
        where: { id: botId },
        data: {
          enterpriseLifecycleStatus: "active",
          frozenReason: null,
        },
      });
      await appendSegmentedAuditEvent(
        tx,
        "bot.unfrozen",
        botId,
        { botId, reason: options.reason ?? "suspension_lifted" },
        {
          actorUserId: options.actorUserId ?? bot.ownerUserId,
          ownershipEpoch: bot.ownershipEpoch,
        }
      );
      return {
        botId,
        ownerUserId: bot.ownerUserId,
        ownershipEpoch: bot.ownershipEpoch,
        lifecycleStatus: "active" as const,
      };
    });
  }

  /**
   * Transitions the source instance's bot to permanent terminal `transferred` state after Hub
   * commits ownership transfer, records durable `RetiredAgent` tombstone, strips source secrets,
   * external bindings, approvals, and search documents, preserves historical Outcomes & audit
   * events untouched, and triggers idempotent runtime cleanup.
   */
  async finalizeSourceTransfer(
    botId: string,
    handoverId: string,
    targetEpoch: number,
    options: FinalizeSourceTransferOptions = {}
  ): Promise<FinalizeSourceTransferResult> {
    if (!UUID_PATTERN.test(botId)) {
      throw new ApiError(404, "bot_not_found", "Bot not found");
    }
    const now = new Date();
    const txResult = await this.prisma.$transaction(async (tx) => {
      await lockAgentLifecycle(tx, botId);
      const bot = await tx.bot.findUnique({
        where: { id: botId },
        include: { subagentIdentity: { select: { id: true } } },
      });
      if (!bot || bot.subagentIdentity) {
        throw new ApiError(404, "bot_not_found", "Bot not found");
      }
      if (bot.spaceType === "personal") {
        throw new ApiError(
          403,
          "personal_bot_enterprise_action_forbidden",
          "Personal space bots cannot be transferred via enterprise handover"
        );
      }

      const alreadyTransferred = bot.enterpriseLifecycleStatus === "transferred";
      const children = await tx.subagent.findMany({
        where: { parentBotId: botId },
        select: { id: true, childBotId: true, status: true },
      });
      const ownerIds = [botId, ...children.map((child) => child.childBotId)];

      await stopRequestProgress(tx, botId);
      for (const childBotId of children.map((child) => child.childBotId).sort()) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`bot-run-claim:${childBotId}`}))`;
      }
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`routine-bot:${botId}`}))`;

      const activeRuns = await tx.run.findMany({
        where: { botId: { in: ownerIds }, status: { in: ["queued", "running"] } },
        select: { id: true, botId: true },
      });
      if (activeRuns.length > 0) {
        await tx.run.updateMany({
          where: { id: { in: activeRuns.map((r) => r.id) }, status: { in: ["queued", "running"] } },
          data: {
            status: "cancelled",
            completedAt: now,
            error: { code: "bot_transferred", message: "The bot has been transferred" },
          },
        });
      }
      await tx.inboxEvent.updateMany({
        where: { botId: { in: ownerIds }, status: { in: ["pending", "processing"] } },
        data: { status: "completed", completedAt: now, error: { code: "bot_transferred" } },
      });
      await tx.botRunLease.deleteMany({ where: { botId: { in: ownerIds } } });

      // Permanent terminal state on source instance. Never delete Bot row or cascade Outcomes!
      await tx.bot.update({
        where: { id: botId },
        data: {
          status: "archived",
          enterpriseLifecycleStatus: "transferred",
          transferredAt: bot.transferredAt ?? now,
          activeHandoverId: UUID_PATTERN.test(handoverId) ? handoverId : bot.activeHandoverId,
          frozenReason: "transferred",
          pendingMemoryExchanges: [],
          draftAllowedRecipients: [],
          draftingDisabled: false,
        },
      });
      if (children.length > 0) {
        await tx.bot.updateMany({
          where: { id: { in: children.map((c) => c.childBotId) } },
          data: { status: "archived", enterpriseLifecycleStatus: "transferred", transferredAt: now },
        });
      }

      await releaseGroupTasksForBots(tx, [botId]);
      await clearCurationRevisions(tx, botId);

      // Pause/retire routines and webhooks on source side.
      const routines = await tx.routine.findMany({
        where: { botId, deletedAt: null },
        select: { id: true },
      });
      const routineIds = routines.map((r) => r.id);
      await tx.routine.updateMany({
        where: { botId, deletedAt: null },
        data: { enabled: false, pausedAt: now, nextRunAt: null, deletedAt: now },
      });
      await tx.automationWebhook.updateMany({
        where: {
          OR: [
            { ownerKind: "bot", ownerId: botId },
            ...(routineIds.length > 0 ? [{ routineId: { in: routineIds } }] : []),
          ],
        },
        data: { enabled: false, status: "revoked", statusMessage: "Bot transferred" },
      });

      // Delete source secrets, external messaging bindings/mappings, and credential approvals.
      await tx.processSecret.deleteMany({
        where: {
          OR: [{ botId: { in: ownerIds } }, { ownerKey: { in: ownerIds.map((id) => `bot:${id}`) } }],
        },
      });
      await tx.externalMessagingBinding.deleteMany({ where: { botId: { in: ownerIds } } });
      await tx.externalChannelMapping.deleteMany({ where: { botId: { in: ownerIds } } });
      await tx.bitwardenReadApproval.deleteMany({ where: { botId: { in: ownerIds } } });
      await tx.computerNetworkPolicyApproval.deleteMany({ where: { botId: { in: ownerIds } } });

      // Archive bot_dm channel so private chat is no longer visible.
      const dmChannels = await tx.channel.findMany({
        where: { directKey: { in: ownerIds.map((id) => `bot:${id}`) } },
        select: { id: true },
      });
      await tx.channel.updateMany({
        where: { directKey: { in: ownerIds.map((id) => `bot:${id}`) } },
        data: { archivedAt: now },
      });

      // Purge SearchDocument rows for this bot and its bot_dm channels.
      await tx.$executeRaw`
        DELETE FROM "outcomego_search_document"
        WHERE "botId" = ${botId}::uuid
          OR "channelId" IN (
            SELECT "id" FROM "outcomego_channel" WHERE "directKey" = ${`bot:${botId}`}
          )
      `;
      if (dmChannels.length > 0) {
        const channelIds = dmChannels.map((c) => c.id);
        await tx.$executeRaw`
          DELETE FROM "outcomego_search_document"
          WHERE "channelId" = ANY(${channelIds}::uuid[])
        `;
      }

      // Write durable RetiredAgent tombstone for anti-resurrection & background runtime cleanup retries.
      for (const id of ownerIds) {
        const cleanupRunIds = activeRuns.filter((run) => run.botId === id).map((run) => run.id);
        await tx.retiredAgent.upsert({
          where: { id },
          create: {
            id,
            retiredAt: now,
            cleanupPending: true,
            cleanupRunIds,
            nextCleanupAt: now,
            reason: "transferred",
            transferredEpoch: targetEpoch,
          },
          update: {
            cleanupPending: true,
            nextCleanupAt: now,
            reason: "transferred",
            transferredEpoch: targetEpoch,
            ...(cleanupRunIds.length > 0 ? { cleanupRunIds: { push: cleanupRunIds } } : {}),
          },
        });
      }

      if (UUID_PATTERN.test(handoverId)) {
        await tx.botHandoverRecord.updateMany({
          where: { handoverId, botId },
          data: { status: "completed", completedAt: now },
        });
      }

      if (!alreadyTransferred) {
        await appendSegmentedAuditEvent(
          tx,
          "bot.transferred",
          botId,
          {
            botId,
            handoverId,
            transferredEpoch: targetEpoch,
          },
          {
            actorUserId: options.actorUserId ?? bot.ownerUserId,
            ownershipEpoch: bot.ownershipEpoch,
          }
        );
      }

      return { ownerIds, alreadyTransferred };
    });

    for (const id of txResult.ownerIds) {
      this.revokeBotVnc?.(id);
    }

    const cleanupWarnings: string[] = [];
    if (this.computerFetch && options.triggerCleanup !== false) {
      for (const id of txResult.ownerIds) {
        try {
          const warnings = await cleanupRetiredAgent(
            this.prisma,
            this.computerFetch,
            this.agentData,
            id
          );
          cleanupWarnings.push(...warnings);
        } catch (error) {
          cleanupWarnings.push(`${id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }

    const retired = await this.prisma.retiredAgent.findUnique({
      where: { id: botId },
      select: { cleanupPending: true },
    });

    return {
      botId,
      handoverId,
      lifecycleStatus: "transferred",
      transferredEpoch: targetEpoch,
      alreadyTransferred: txResult.alreadyTransferred,
      cleanupPending: retired?.cleanupPending ?? true,
      cleanupWarnings,
    };
  }
}
