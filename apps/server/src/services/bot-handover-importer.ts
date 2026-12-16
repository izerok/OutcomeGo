import { createHash } from "node:crypto";
import {
  ApiError,
  type BotHandoverAuthorityView,
  type BotHandoverTriggerType,
  type SanitizedBotHandoverBundle,
  validateSanitizedBotHandoverBundle,
} from "@outcomego/contracts";
import { COMPUTER_API_PATHS } from "@outcomego/contracts/service-protocol";
import { Prisma, type PrismaClient } from "@outcomego/db";
import { lockAgentLifecycle } from "@outcomego/messaging";
import { getServerSpaceConfig } from "../space-mode";
import { computeHandoverBundleSha256 } from "./bot-handover-exporter";
import { appendSegmentedAuditEvent, type ComputerFetch, toJson } from "./service-utils";

const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export interface StageHandoverImportInput {
  bundle: unknown;
  sourceOwnerUserId: string;
  targetOwnerUserId: string;
  triggerType?: BotHandoverTriggerType;
  idempotencyKey?: string;
}

export interface StageHandoverImportResult {
  ok: true;
  status: "staged" | "completed";
  alreadyCompleted?: boolean;
  handoverId: string;
  botId: string;
  enterpriseId: string;
  targetOwnerUserId: string;
  targetEpoch: number;
  bundleSha256: string;
  uncertainSideEffects: SanitizedBotHandoverBundle["uncertainSideEffects"];
}

export interface ActivateHandoverResult {
  ok: true;
  alreadyCompleted: boolean;
  handoverId: string;
  botId: string;
  ownerUserId: string;
  ownershipEpoch: number;
  lifecycleStatus: "active";
}

export interface HubHandoverAuthorityClient {
  getHandoverAuthority(handoverId: string): Promise<BotHandoverAuthorityView | null>;
}

export interface ReconcileHandoverTimeoutResult {
  outcome: "activated" | "cleaned_up" | "pending_retained";
  handoverId: string;
  botId?: string;
  ownershipEpoch?: number;
  errorCode?: string;
}

export class BotHandoverImporter {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly workspaceRoot: string,
    private readonly computerFetch?: ComputerFetch
  ) {}

  /**
   * Atomically stages a sanitized handover bundle onto the target employee instance,
   * preserving the original `Bot.id` under `status = "provisioning"` and
   * `enterpriseLifecycleStatus = "handover_pending"` (strictly invisible until Hub commits).
   */
  async stageImport(
    input: StageHandoverImportInput,
    env: NodeJS.ProcessEnv = process.env
  ): Promise<StageHandoverImportResult> {
    let bundle: SanitizedBotHandoverBundle;
    try {
      bundle = validateSanitizedBotHandoverBundle(input.bundle);
    } catch (error) {
      throw new ApiError(
        400,
        "handover_bundle_invalid",
        error instanceof Error ? error.message : "Invalid sanitized handover bundle"
      );
    }

    if (!UUID_PATTERN.test(bundle.handoverId) || !UUID_PATTERN.test(bundle.botId)) {
      throw new ApiError(400, "handover_bundle_invalid", "Bundle handoverId and botId must be valid UUIDs");
    }

    const { bundleSha256, ...bodyWithoutHash } = bundle;
    const computedSha = computeHandoverBundleSha256(bodyWithoutHash);
    if (computedSha.toLowerCase() !== bundleSha256.toLowerCase()) {
      throw new ApiError(
        400,
        "handover_bundle_invalid",
        "Handover bundle SHA-256 digest mismatch"
      );
    }

    const targetOwnerUserId = input.targetOwnerUserId?.trim();
    const sourceOwnerUserId = input.sourceOwnerUserId?.trim();
    if (!targetOwnerUserId || targetOwnerUserId === sourceOwnerUserId) {
      throw new ApiError(
        400,
        "handover_assignee_invalid",
        "Valid targetOwnerUserId distinct from sourceOwnerUserId is required"
      );
    }

    const space = getServerSpaceConfig(env);
    if (space.spaceKind === "enterprise") {
      if (space.enterpriseId && space.enterpriseId !== bundle.enterpriseId) {
        throw new ApiError(
          403,
          "handover_assignee_invalid",
          "Target employee instance belongs to a different enterprise"
        );
      }
      if (space.enterpriseOwnerUserId && space.enterpriseOwnerUserId !== targetOwnerUserId) {
        throw new ApiError(
          403,
          "handover_assignee_invalid",
          "Target employee instance does not belong to targetOwnerUserId"
        );
      }
    }

    const existingRecord = await this.prisma.botHandoverRecord.findUnique({
      where: { handoverId: bundle.handoverId },
    });
    if (existingRecord) {
      if (existingRecord.status === "cancelled") {
        throw new ApiError(
          409,
          "handover_cancelled",
          "This handover attempt was cancelled and cannot be staged again"
        );
      }
      if (existingRecord.status === "completed") {
        return {
          ok: true,
          status: "completed",
          alreadyCompleted: true,
          handoverId: bundle.handoverId,
          botId: bundle.botId,
          enterpriseId: bundle.enterpriseId,
          targetOwnerUserId: existingRecord.targetOwnerUserId,
          targetEpoch: existingRecord.targetEpoch,
          bundleSha256: existingRecord.bundleSha256 ?? bundleSha256,
          uncertainSideEffects: bundle.uncertainSideEffects,
        };
      }
      if (
        existingRecord.status === "staged" &&
        existingRecord.botId === bundle.botId &&
        existingRecord.targetOwnerUserId === targetOwnerUserId &&
        existingRecord.bundleSha256 === bundleSha256
      ) {
        return {
          ok: true,
          status: "staged",
          handoverId: bundle.handoverId,
          botId: bundle.botId,
          enterpriseId: bundle.enterpriseId,
          targetOwnerUserId,
          targetEpoch: bundle.targetEpoch,
          bundleSha256,
          uncertainSideEffects: bundle.uncertainSideEffects,
        };
      }
    }

    const now = new Date();
    const createdAt = await this.prisma.$transaction(async (tx) => {
      await lockAgentLifecycle(tx, bundle.botId);

      const existingBot = await tx.bot.findUnique({
        where: { id: bundle.botId },
        include: { conversation: true },
      });

      let reuseTransferredBot = false;
      if (existingBot) {
        if (
          existingBot.enterpriseLifecycleStatus === "active" &&
          existingBot.ownerUserId === targetOwnerUserId &&
          existingBot.ownershipEpoch >= bundle.targetEpoch
        ) {
          return existingBot.createdAt;
        }
        if (
          existingBot.enterpriseLifecycleStatus === "active" &&
          existingBot.ownershipEpoch >= bundle.targetEpoch
        ) {
          throw new ApiError(
            409,
            "ownership_epoch_stale",
            "Target instance already holds this bot at an equal or newer ownership epoch"
          );
        }
        if (existingBot.enterpriseLifecycleStatus === "transferred") {
          if (existingBot.ownershipEpoch >= bundle.targetEpoch) {
            throw new ApiError(
              409,
              "ownership_epoch_stale",
              "Target instance already transferred this bot at an equal or newer ownership epoch"
            );
          }
          // Returning bot at a higher epoch: preserve Bot row & historical Outcome FKs,
          // remove RetiredAgent tombstone, isolate old archived bot_dm directKey, and clear stale runtime state.
          reuseTransferredBot = true;
          await tx.retiredAgent.deleteMany({ where: { id: bundle.botId } });
          await tx.channel.updateMany({
            where: { directKey: `bot:${bundle.botId}` },
            data: {
              directKey: `bot:${bundle.botId}:archived:epoch:${existingBot.ownershipEpoch}:${now.getTime()}`,
              archivedAt: now,
            },
          });
          await tx.contextSession.deleteMany({ where: { botId: bundle.botId } });
          await tx.memoryFact.deleteMany({ where: { namespace: `agent:${bundle.botId}` } });
          await tx.botMemorySnapshot.deleteMany({ where: { botId: bundle.botId } });
          await tx.savedSkill.deleteMany({ where: { botId: bundle.botId } });
        } else if (
          existingBot.enterpriseLifecycleStatus === "handover_pending" &&
          existingBot.activeHandoverId &&
          existingBot.activeHandoverId !== bundle.handoverId
        ) {
          // Clean up stale unactivated staging completely (channels, memories, bot-owned skills) before re-staging.
          await tx.channel.deleteMany({ where: { directKey: `bot:${bundle.botId}` } });
          await tx.memoryFact.deleteMany({ where: { namespace: `agent:${bundle.botId}` } });
          await tx.savedSkill.deleteMany({ where: { botId: bundle.botId } });
          await tx.bot.delete({ where: { id: bundle.botId } });
        } else if (existingBot.enterpriseLifecycleStatus === "handover_pending") {
          return existingBot.createdAt;
        }
      }

      const conversationId =
        reuseTransferredBot && existingBot?.conversation
          ? existingBot.conversation.id
          : crypto.randomUUID();
      const dmChannelId = crypto.randomUUID();

      const botData = {
        name: bundle.profile.name,
        title: bundle.profile.title,
        description: bundle.profile.description,
        instructions: bundle.businessInstructions,
        voice: bundle.profile.voice,
        icon: bundle.profile.icon,
        color: bundle.profile.color,
        namedBy: bundle.profile.namedBy,
        notificationsEnabled: bundle.profile.notificationsEnabled,
        imageGenerationEnabled: bundle.profile.imageGenerationEnabled,
        runtimeEngine: bundle.profile.runtimeEngine,
        defaultDirectory: this.workspaceRoot,
        status: "provisioning" as const,
        libraryTrashedAt: null,
        onboardingStatus: "completed" as const,
        onboardingCompletedAt: now,
        spaceType: "enterprise" as const,
        enterpriseId: bundle.enterpriseId,
        ownerUserId: targetOwnerUserId,
        ownershipEpoch: bundle.targetEpoch,
        enterpriseLifecycleStatus: "handover_pending" as const,
        frozenReason: null,
        activeHandoverId: bundle.handoverId,
        transferredAt: null,
        // Strictly clear personal model overrides, auto-send allowlists, and pending exchanges.
        inferenceProvider: null,
        inferenceModel: null,
        inferenceReasoning: null,
        draftingDisabled: false,
        draftAllowedRecipients: [],
        pendingMemoryExchanges: [],
      };

      // Create/preserve original Bot.id in invisible `provisioning` + `handover_pending` state.
      const createdBot = reuseTransferredBot
        ? await tx.bot.update({
            where: { id: bundle.botId },
            data: {
              ...botData,
              ...(existingBot?.conversation
                ? {
                    conversation: {
                      update: {
                        continuity: "empty",
                        compactionEpoch: 0,
                      },
                    },
                  }
                : { conversation: { create: { id: conversationId } } }),
            },
          })
        : await tx.bot.create({
            data: {
              id: bundle.botId,
              ...botData,
              conversation: { create: { id: conversationId } },
            },
          });

      // Brand-new empty bot_dm channel and fresh ContextSession (zero inherited chat history).
      await tx.channel.create({
        data: {
          id: dmChannelId,
          kind: "bot_dm",
          name: bundle.profile.name,
          directKey: `bot:${bundle.botId}`,
          members: { create: { botId: bundle.botId, ordinal: 0 } },
        },
      });
      await tx.contextSession.create({
        data: {
          botId: bundle.botId,
          scope: "home",
          scopeId: conversationId,
        },
      });

      // First identity revision for the new epoch (`handover_baseline`), no predecessor revision history.
      await tx.botIdentityRevision.create({
        data: {
          botId: bundle.botId,
          content: bundle.businessInstructions,
          source: "handover_baseline",
          ownershipEpoch: bundle.targetEpoch,
          actorUserId: targetOwnerUserId,
          createdAt: now,
        },
      });

      // Import approved saved skills bound to this bot without ever overwriting another bot's slug.
      const botSlugSuffix = bundle.botId.slice(0, 8);
      for (const skill of bundle.savedSkills) {
        const existingSkill = await tx.savedSkill.findUnique({
          where: { slug: skill.slug },
          select: { id: true, botId: true },
        });
        if (!existingSkill) {
          await tx.savedSkill.create({
            data: {
              botId: bundle.botId,
              slug: skill.slug,
              name: skill.name,
              description: skill.description,
              body: skill.body,
              frontmatter: toJson(skill.frontmatter ?? {}),
            },
          });
        } else if (existingSkill.botId === bundle.botId) {
          await tx.savedSkill.update({
            where: { id: existingSkill.id },
            data: {
              name: skill.name,
              description: skill.description,
              body: skill.body,
              frontmatter: toJson(skill.frontmatter ?? {}),
            },
          });
        } else {
          // Derive a non-colliding isolated slug scoped to this handover bot so other bots' skills remain untouched.
          const baseSlug = `${skill.slug}-${botSlugSuffix}`;
          let candidateSlug = baseSlug;
          let counter = 2;
          while (true) {
            const clash = await tx.savedSkill.findUnique({
              where: { slug: candidateSlug },
              select: { id: true, botId: true },
            });
            if (!clash) {
              await tx.savedSkill.create({
                data: {
                  botId: bundle.botId,
                  slug: candidateSlug,
                  name: skill.name,
                  description: skill.description,
                  body: skill.body,
                  frontmatter: toJson(skill.frontmatter ?? {}),
                },
              });
              break;
            }
            if (clash.botId === bundle.botId) {
              await tx.savedSkill.update({
                where: { id: clash.id },
                data: {
                  name: skill.name,
                  description: skill.description,
                  body: skill.body,
                  frontmatter: toJson(skill.frontmatter ?? {}),
                },
              });
              break;
            }
            candidateSlug = `${baseSlug}-${counter}`;
            counter += 1;
          }
        }
      }

      // Import strictly `business_approved` memories stamped with the new ownershipEpoch & ownerUserId,
      // detached from predecessor turnId and sourceOutcomeId.
      const snapshotFacts: Array<{
        logicalId: string;
        tier: "profile" | "log" | "note";
        fact: string;
        origin: string;
        createdAt: number;
      }> = [];
      if (bundle.businessMemories.length > 0) {
        await tx.memoryFact.createMany({
          data: bundle.businessMemories.map((memory, index) => ({
            namespace: `agent:${bundle.botId}`,
            scope: "agent",
            tier: memory.tier,
            fact: memory.fact,
            factHash: createHash("sha256").update(memory.fact).digest("hex"),
            logicalId: memory.logicalId,
            sourceOrdinal: index,
            importance: memory.importance,
            origin: memory.origin,
            turnId: null,
            sourceOutcomeId: null,
            writtenByBotId: bundle.botId,
            visibilityClass: "business_approved",
            ownershipEpoch: bundle.targetEpoch,
            ownerUserId: targetOwnerUserId,
            createdAt: now,
          })),
        });
        for (const memory of bundle.businessMemories) {
          snapshotFacts.push({
            logicalId: memory.logicalId,
            tier: memory.tier,
            fact: memory.fact,
            origin: memory.origin,
            createdAt: now.getTime(),
          });
        }
      }

      // Create seq=1 new-epoch baseline memory snapshot so rollback cannot reach predecessor snapshots.
      await tx.botMemorySnapshot.create({
        data: {
          botId: bundle.botId,
          seq: 1,
          kind: "rolling",
          source: "baseline",
          ownershipEpoch: bundle.targetEpoch,
          actorUserId: targetOwnerUserId,
          factCount: snapshotFacts.length,
          facts: toJson(snapshotFacts),
          changes: toJson([]),
        },
      });

      // Import paused routines (enabled=false, pausedAt=now, model overrides stripped, no webhooks).
      for (const routine of bundle.pausedRoutines) {
        const createdRoutine = await tx.routine.create({
          data: {
            botId: bundle.botId,
            channelId: null,
            slug: routine.slug,
            name: routine.name,
            prompt: routine.prompt,
            scheduleText: routine.scheduleText,
            scheduleKind: routine.scheduleKind,
            cronExpression: routine.cronExpression ?? null,
            intervalSeconds: routine.intervalSeconds ?? null,
            timezoneMode: routine.timezoneMode,
            timezone: routine.timezone,
            enabled: false,
            pausedAt: now,
            nextRunAt: null,
            revision: 1,
            inferenceProvider: null,
            inferenceModel: null,
            inferenceReasoning: null,
          },
        });
        await tx.routineRevision.create({
          data: {
            routineId: createdRoutine.id,
            revision: 1,
            name: routine.name,
            prompt: routine.prompt,
            scheduleText: routine.scheduleText,
            scheduleKind: routine.scheduleKind,
            cronExpression: routine.cronExpression ?? null,
            intervalSeconds: routine.intervalSeconds ?? null,
            timezoneMode: routine.timezoneMode,
            timezone: routine.timezone,
            enabled: false,
            source: "handover_import",
          },
        });
      }

      await tx.botHandoverRecord.upsert({
        where: { handoverId: bundle.handoverId },
        create: {
          handoverId: bundle.handoverId,
          botId: bundle.botId,
          enterpriseId: bundle.enterpriseId,
          direction: "import",
          triggerType: input.triggerType ?? "scheduled_offboarding",
          sourceOwnerUserId,
          targetOwnerUserId,
          sourceEpoch: bundle.targetEpoch - 1,
          targetEpoch: bundle.targetEpoch,
          status: "staged",
          idempotencyKey: input.idempotencyKey ?? null,
          bundleSha256,
          uncertainSideEffects: toJson(bundle.uncertainSideEffects),
        },
        update: {
          status: "staged",
          bundleSha256,
          uncertainSideEffects: toJson(bundle.uncertainSideEffects),
          failureReason: null,
        },
      });

      await appendSegmentedAuditEvent(
        tx,
        "bot.handover.staged",
        bundle.botId,
        {
          botId: bundle.botId,
          handoverId: bundle.handoverId,
          sourceOwnerUserId,
          targetOwnerUserId,
          bundleSha256,
          businessMemoryCount: bundle.businessMemories.length,
          pausedRoutineCount: bundle.pausedRoutines.length,
          uncertainSideEffectCount: bundle.uncertainSideEffects.length,
        },
        {
          actorUserId: targetOwnerUserId,
          ownershipEpoch: bundle.targetEpoch,
        }
      );

      return createdBot.createdAt;
    });

    // Initialize empty BotAgentStore on target computer (best-effort if computerFetch injected).
    if (this.computerFetch) {
      const response = await this.computerFetch(COMPUTER_API_PATHS.agentStore(bundle.botId), {
        method: "PUT",
        body: JSON.stringify({ createdAt: createdAt.getTime() }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        throw new ApiError(
          503,
          "agent_store_unavailable",
          `Failed to initialize empty target agent store: ${await response.text()}`
        );
      }
    }

    return {
      ok: true,
      status: "staged",
      handoverId: bundle.handoverId,
      botId: bundle.botId,
      enterpriseId: bundle.enterpriseId,
      targetOwnerUserId,
      targetEpoch: bundle.targetEpoch,
      bundleSha256,
      uncertainSideEffects: bundle.uncertainSideEffects,
    };
  }

  /**
   * Activates a staged handover ONLY after verifying a matching committed Hub authority receipt.
   * Rejects cancelled/reassigned handovers and mismatched receipts; idempotent on replay.
   */
  async activateHandover(
    handoverId: string,
    authorityReceipt: BotHandoverAuthorityView
  ): Promise<ActivateHandoverResult> {
    if (!UUID_PATTERN.test(handoverId)) {
      throw new ApiError(400, "handover_bundle_invalid", "Valid UUID handoverId is required");
    }
    if (authorityReceipt.handoverId !== handoverId) {
      throw new ApiError(403, "authority_unverified", "Authority receipt handoverId mismatch");
    }
    if (authorityReceipt.status !== "committed") {
      throw new ApiError(
        409,
        "authority_unverified",
        `Handover cannot be activated while Hub authority status is ${authorityReceipt.status}`
      );
    }

    return this.prisma.$transaction(async (tx) => {
      const record = await tx.botHandoverRecord.findUnique({
        where: { handoverId },
      });
      if (!record || record.direction !== "import") {
        throw new ApiError(404, "handover_not_found", "Staged handover import record not found");
      }
      if (record.status === "cancelled" || record.status === "failed") {
        throw new ApiError(
          409,
          "handover_cancelled",
          "Cannot activate a cancelled or failed handover attempt"
        );
      }
      if (
        record.botId !== authorityReceipt.botId ||
        record.enterpriseId !== authorityReceipt.enterpriseId ||
        record.targetOwnerUserId !== authorityReceipt.authoritativeOwnerUserId ||
        record.targetEpoch !== authorityReceipt.authoritativeEpoch
      ) {
        throw new ApiError(
          403,
          "authority_unverified",
          "Hub authority receipt does not match staged handover target owner, botId, or epoch"
        );
      }

      await lockAgentLifecycle(tx, record.botId);

      // Idempotent replay: never reset conversations or increment epoch a second time.
      if (record.status === "completed") {
        return {
          ok: true as const,
          alreadyCompleted: true,
          handoverId,
          botId: record.botId,
          ownerUserId: record.targetOwnerUserId,
          ownershipEpoch: record.targetEpoch,
          lifecycleStatus: "active" as const,
        };
      }

      const bot = await tx.bot.findUnique({ where: { id: record.botId } });
      if (!bot) {
        throw new ApiError(404, "bot_not_found", "Staged bot not found on target instance");
      }
      if (
        bot.enterpriseLifecycleStatus === "active" &&
        bot.ownerUserId === record.targetOwnerUserId &&
        bot.ownershipEpoch === record.targetEpoch
      ) {
        await tx.botHandoverRecord.update({
          where: { handoverId },
          data: { status: "completed", completedAt: new Date() },
        });
        return {
          ok: true as const,
          alreadyCompleted: true,
          handoverId,
          botId: record.botId,
          ownerUserId: record.targetOwnerUserId,
          ownershipEpoch: record.targetEpoch,
          lifecycleStatus: "active" as const,
        };
      }

      const now = new Date();
      await tx.bot.update({
        where: { id: record.botId },
        data: {
          status: "active",
          enterpriseLifecycleStatus: "active",
          ownerUserId: authorityReceipt.authoritativeOwnerUserId,
          ownershipEpoch: authorityReceipt.authoritativeEpoch,
          activeHandoverId: null,
          frozenReason: null,
          transferredAt: null,
        },
      });
      await tx.botHandoverRecord.update({
        where: { handoverId },
        data: {
          status: "completed",
          completedAt: now,
        },
      });

      await appendSegmentedAuditEvent(
        tx,
        "bot.handover.activated",
        record.botId,
        {
          botId: record.botId,
          handoverId,
          ownerUserId: authorityReceipt.authoritativeOwnerUserId,
          committedAt: authorityReceipt.committedAt,
        },
        {
          actorUserId: authorityReceipt.authoritativeOwnerUserId,
          ownershipEpoch: authorityReceipt.authoritativeEpoch,
        }
      );

      return {
        ok: true as const,
        alreadyCompleted: false,
        handoverId,
        botId: record.botId,
        ownerUserId: authorityReceipt.authoritativeOwnerUserId,
        ownershipEpoch: authorityReceipt.authoritativeEpoch,
        lifecycleStatus: "active" as const,
      };
    });
  }

  /**
   * Cleans up an unactivated staged handover ONLY after confirmation that Hub cancelled/failed it.
   * Refuses to delete an already-completed handover.
   */
  async cleanupStagedHandover(
    handoverId: string,
    reason = "handover_cancelled"
  ): Promise<{ ok: true; handoverId: string; botId: string; cleaned: boolean }> {
    if (!UUID_PATTERN.test(handoverId)) {
      throw new ApiError(400, "handover_bundle_invalid", "Valid UUID handoverId is required");
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const record = await tx.botHandoverRecord.findUnique({ where: { handoverId } });
      if (!record || record.direction !== "import") {
        throw new ApiError(404, "handover_not_found", "Staged handover record not found");
      }
      if (record.status === "completed") {
        throw new ApiError(
          409,
          "handover_already_completed",
          "Cannot clean up a handover that has already been committed and activated"
        );
      }

      await lockAgentLifecycle(tx, record.botId);
      const bot = await tx.bot.findUnique({ where: { id: record.botId } });
      let cleaned = false;
      if (
        bot &&
        bot.enterpriseLifecycleStatus === "handover_pending" &&
        bot.activeHandoverId === handoverId
      ) {
        await tx.channel.deleteMany({ where: { directKey: `bot:${record.botId}` } });
        await tx.memoryFact.deleteMany({ where: { namespace: `agent:${record.botId}` } });
        await tx.savedSkill.deleteMany({ where: { botId: record.botId } });
        await tx.bot.delete({ where: { id: record.botId } });
        cleaned = true;
      }

      await tx.botHandoverRecord.update({
        where: { handoverId },
        data: {
          status: "cancelled",
          failureReason: reason,
        },
      });

      await appendSegmentedAuditEvent(
        tx,
        "bot.handover.staged_cleaned",
        record.botId,
        { botId: record.botId, handoverId, reason, cleaned },
        {
          actorUserId: record.targetOwnerUserId,
          ownershipEpoch: record.targetEpoch,
        }
      );

      return { botId: record.botId, cleaned };
    });

    if (result.cleaned && this.computerFetch) {
      await this.computerFetch(COMPUTER_API_PATHS.agentStore(result.botId), {
        method: "DELETE",
        signal: AbortSignal.timeout(10_000),
      }).catch(() => undefined);
    }

    return { ok: true, handoverId, botId: result.botId, cleaned: result.cleaned };
  }

  /**
   * Reconciles a timed-out handover by querying Hub's authoritative handover state FIRST.
   * Never blindly rolls back or deletes staged data when Hub's outcome is unknown or still pending.
   */
  async reconcileHandoverTimeout(
    handoverId: string,
    hubAuthorityClient: HubHandoverAuthorityClient
  ): Promise<ReconcileHandoverTimeoutResult> {
    let authority: BotHandoverAuthorityView | null = null;
    try {
      authority = await hubAuthorityClient.getHandoverAuthority(handoverId);
    } catch {
      return {
        outcome: "pending_retained",
        handoverId,
        errorCode: "handover_transfer_interrupted",
      };
    }

    if (!authority || authority.status === "pending") {
      return {
        outcome: "pending_retained",
        handoverId,
        errorCode: "handover_transfer_interrupted",
      };
    }

    if (authority.status === "committed") {
      const activated = await this.activateHandover(handoverId, authority);
      return {
        outcome: "activated",
        handoverId,
        botId: activated.botId,
        ownershipEpoch: activated.ownershipEpoch,
      };
    }

    const cleaned = await this.cleanupStagedHandover(
      handoverId,
      authority.reasonCode ?? `hub_${authority.status}`
    );
    return {
      outcome: "cleaned_up",
      handoverId,
      botId: cleaned.botId,
    };
  }
}

/** Default HTTP Hub client for querying `GET /api/v1/internal/handovers/:handoverId/authority`. */
export const createHttpHubHandoverAuthorityClient = (
  options: { hubUrl?: string | null; hubInstanceToken?: string | null; fetchImpl?: typeof fetch } = {}
): HubHandoverAuthorityClient => {
  const space = getServerSpaceConfig();
  const baseUrl = (options.hubUrl ?? space.hubUrl)?.replace(/\/+$/, "") ?? null;
  const token = options.hubInstanceToken ?? space.hubInstanceToken;
  const fetchFn = options.fetchImpl ?? fetch;

  return {
    async getHandoverAuthority(handoverId: string): Promise<BotHandoverAuthorityView | null> {
      if (!baseUrl) return null;
      const response = await fetchFn(
        `${baseUrl}/api/v1/internal/handovers/${encodeURIComponent(handoverId)}/authority`,
        {
          method: "GET",
          headers: {
            accept: "application/json",
            ...(token
              ? {
                  authorization: `Bearer ${token}`,
                  "x-hub-internal-token": token,
                }
              : {}),
            ...(space.enterpriseId ? { "x-outcomego-enterprise-id": space.enterpriseId } : {}),
          },
          signal: AbortSignal.timeout(10_000),
        }
      );
      if (response.status === 404) return null;
      if (!response.ok) {
        throw new Error(`Hub handover authority lookup failed with HTTP ${response.status}`);
      }
      const raw = (await response.json()) as Record<string, unknown>;
      if (typeof raw.status === "string" && ["pending", "committed", "cancelled", "failed"].includes(raw.status)) {
        return raw as unknown as BotHandoverAuthorityView;
      }
      const state = typeof raw.state === "string" ? raw.state.toUpperCase() : "";
      const committed = raw.committed === true || state === "COMPLETED";
      const normalizedStatus: BotHandoverAuthorityView["status"] = committed
        ? "committed"
        : state === "CANCELLED"
          ? "cancelled"
          : state === "FAILED"
            ? "failed"
            : "pending";
      const transfer = (raw.transfer && typeof raw.transfer === "object" ? raw.transfer : raw) as Record<string, unknown>;
      return {
        handoverId: typeof raw.handoverId === "string" ? raw.handoverId : handoverId,
        enterpriseId:
          typeof raw.enterpriseId === "string"
            ? raw.enterpriseId
            : typeof transfer.enterprise_id === "string"
              ? transfer.enterprise_id
              : space.enterpriseId ?? "",
        botId: String(transfer.bot_id ?? transfer.botId ?? raw.botId ?? ""),
        status: normalizedStatus,
        authoritativeOwnerUserId:
          typeof raw.authoritativeOwnerUserId === "string"
            ? raw.authoritativeOwnerUserId
            : typeof transfer.to_user_id === "string"
              ? transfer.to_user_id
              : typeof transfer.newOwnerUserId === "string"
                ? transfer.newOwnerUserId
                : "",
        authoritativeEpoch:
          typeof raw.authoritativeEpoch === "number"
            ? raw.authoritativeEpoch
            : typeof raw.authoritativeOwnershipEpoch === "number"
              ? raw.authoritativeOwnershipEpoch
              : typeof transfer.target_ownership_epoch === "number"
                ? transfer.target_ownership_epoch
                : 1,
        authoritativeLifecycleStatus: committed
          ? "active"
          : normalizedStatus === "cancelled" || normalizedStatus === "failed"
            ? "frozen"
            : "handover_pending",
        committedAt:
          typeof raw.committedAt === "string"
            ? raw.committedAt
            : typeof transfer.committed_at === "string"
              ? transfer.committed_at
              : null,
        cancelledAt:
          typeof raw.cancelledAt === "string"
            ? raw.cancelledAt
            : typeof transfer.cancelled_at === "string"
              ? transfer.cancelled_at
              : null,
        reasonCode:
          typeof raw.reasonCode === "string"
            ? raw.reasonCode
            : typeof transfer.failure_reason === "string"
              ? transfer.failure_reason
              : null,
      };
    },
  };
};
