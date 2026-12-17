import {
  ApiError,
  type BotTranscriptView,
  type BotRecipe,
  type BotView,
  type CreateBotInput,
  resolveBotAvatarMark,
  type UpdateBotInput,
} from "@outcomego/contracts";
import { COMPUTER_API_PATHS } from "@outcomego/contracts/service-protocol";
import { Prisma, type PrismaClient } from "@outcomego/db";
import {
  type AgentDataStore,
  type AgentMessaging,
  appendAgentTimelineEvent,
  stopRequestProgress,
  advanceGroupRoundsBestEffort,
  releaseGroupTasksForBots,
  lockAgentLifecycle,
  cleanupRetiredAgent,
  type BotFileTarget,
  buildSafeTranscript,
  clearCurationRevisions,
  ensureMemoryCurationConfig,
  trashLibraryEntriesForArchivedBots,
} from "@outcomego/messaging";
import { fromPrisma, type PgBoss } from "pg-boss";
import {
  appendEvent,
  type ComputerFetch,
  hashRequest,
  serviceEffect,
  toJson,
} from "./service-utils";
import { verifyInferenceModelSelection } from "./inference-validation";
import {
  assertModelConfigWritable,
  isEnterpriseModelManaged,
  sanitizeEnterpriseTemplatePayload,
} from "./model-governance";
import { getServerSpaceConfig } from "../space-mode";
import { type BotWithConversation, hasBotChat, toBotView } from "./view-mappers";
import { BotIdentityService } from "./bot-identity";
import { assertBotOwnership, type BotOwnershipActor } from "./bot-ownership-guard";
import {
  ComputerRegistry,
  ExecutionEnvironmentRouter,
  type BotEnvironmentMutationInput,
  type ComputerClientPool,
} from "./execution-environment";

export class BotService {
  private readonly reportedIncompleteBots = new Set<string>();

  constructor(
    private readonly prisma: PrismaClient,
    private readonly boss: PgBoss,
    private readonly workspaceRoot: string,
    private readonly computerFetch: ComputerFetch,
    private readonly agentData: AgentDataStore,
    private readonly messaging?: AgentMessaging,
    private readonly identity = new BotIdentityService(prisma),
    private readonly executionRouter?: ExecutionEnvironmentRouter,
    private readonly clientPool?: ComputerClientPool
  ) {}

  private fetchForBot(botId: string, path: string, init: RequestInit): Promise<Response> {
    if (this.clientPool) {
      return this.clientPool.fetchForBot(botId, path, init);
    }
    return this.computerFetch(path, init);
  }

  list = (_includeHidden = false, actor?: BotOwnershipActor) =>
    serviceEffect(async () => {
      const space = getServerSpaceConfig();
      const enterpriseOwnerFilter =
        space.spaceKind === "enterprise"
          ? actor?.userId ?? space.enterpriseOwnerUserId ?? undefined
          : undefined;
      const [bots, globalInference] = await Promise.all([
        this.prisma.bot.findMany({
          where: {
            status: { not: "archived" },
            subagentIdentity: { is: null },
            NOT: {
              spaceType: "enterprise",
              enterpriseLifecycleStatus: { in: ["handover_pending", "transferred"] },
            },
            ...(enterpriseOwnerFilter
              ? {
                  OR: [
                    { spaceType: "personal" },
                    { spaceType: "enterprise", ownerUserId: enterpriseOwnerFilter },
                  ],
                }
              : {}),
          },
          include: {
            conversation: true,
            channelMemberships: { include: { channel: true } },
          },
          orderBy: { createdAt: "asc" },
        }),
        this.agentData.loadInferenceSettings?.({ allowUnconfigured: true }).catch(() => null) ?? null,
      ]);
      return bots.flatMap((bot) => {
        if (hasBotChat(bot)) return [toBotView(bot, globalInference)];
        // Clients poll this list, so a damaged row is reported once rather than on every request.
        if (!this.reportedIncompleteBots.has(bot.id)) {
          this.reportedIncompleteBots.add(bot.id);
          console.warn(`bot list: skipped bot ${bot.id}, which has no conversation or direct chat`);
        }
        return [];
      });
    });

  create = (input: CreateBotInput, recipe?: BotRecipe) =>
    serviceEffect(async () => {
      const scope = "bot:create";
      const requestHash = hashRequest(recipe ? { ...input, recipe } : input);
      const previous = await this.prisma.idempotencyRecord.findUnique({
        where: { scope_key: { scope, key: input.clientRequestId } },
      });
      if (previous) return this.replayCreation(previous, requestHash);

      const botId = crypto.randomUUID();
      const conversationId = crypto.randomUUID();
      const dmChannelId = crypto.randomUUID();
      const name = input.name?.trim() || "New Bot";
      const avatar = resolveBotAvatarMark({
        agentId: botId,
        avatarShape: input.icon,
        avatarColor: input.color,
      });
      const directory = this.workspaceRoot;
      const spaceConfig = getServerSpaceConfig();
      const sanitizedRecipe =
        recipe && spaceConfig.spaceKind === "enterprise"
          ? sanitizeEnterpriseTemplatePayload(recipe as unknown as Record<string, unknown>).sanitized
          : recipe;
      const requestedComputerId =
        spaceConfig.spaceKind === "personal" && typeof input.assignedComputerId === "string"
          ? input.assignedComputerId.trim() || null
          : null;
      if (requestedComputerId) {
        const targetComputer = await this.prisma.computer.findUnique({
          where: { id: requestedComputerId },
          select: { id: true, lifecycleState: true },
        });
        if (!targetComputer || ["revoked", "reclaimed"].includes(targetComputer.lifecycleState)) {
          throw new ApiError(
            422,
            "assigned_computer_unavailable",
            `Target cloud computer ${requestedComputerId} does not exist`
          );
        }
      }

      let bot: BotWithConversation;
      try {
        bot = await this.prisma.$transaction(async (tx) => {
          await tx.idempotencyRecord.create({
            data: {
              scope,
              key: input.clientRequestId,
              requestHash,
              expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1_000),
            },
          });
          await tx.bot.create({
            data: {
              id: botId,
              name,
              title: input.title?.trim() ?? "",
              description: input.description?.trim() ?? "",
              voice: input.voice?.trim() ?? "",
              templateRecipe: sanitizedRecipe ? toJson(sanitizedRecipe) : undefined,
              icon: avatar.shape,
              color: avatar.color,
              namedBy: input.name?.trim() ? "user" : "app",
              notificationsEnabled: input.notificationsEnabled ?? true,
              defaultDirectory: directory,
              ...(requestedComputerId ? { assignedComputerId: requestedComputerId } : {}),
              status: "provisioning",
              onboardingStatus: "pending",
              ...(spaceConfig.spaceKind === "enterprise"
                ? {
                    spaceType: "enterprise" as const,
                    enterpriseId: spaceConfig.enterpriseId,
                    ownerUserId: spaceConfig.enterpriseOwnerUserId,
                    inferenceProvider: null,
                    inferenceModel: null,
                    inferenceReasoning: null,
                  }
                : {}),
              conversation: { create: { id: conversationId } },
            },
          });
          await tx.channel.create({
            data: {
              id: dmChannelId,
              kind: "bot_dm",
              name,
              directKey: `bot:${botId}`,
              members: { create: { botId, ordinal: 0 } },
            },
          });
          await appendEvent(
            tx,
            "bot.created",
            botId,
            {
              botId,
              conversationId,
              dmChannelId,
            },
            spaceConfig.spaceKind === "enterprise"
              ? { actorUserId: spaceConfig.enterpriseOwnerUserId, ownershipEpoch: 1 }
              : undefined
          );
          await this.boss.send(
            "bot-provision",
            { botId },
            {
              db: fromPrisma(tx),
              retryLimit: 8,
              retryDelay: 2,
              retryBackoff: true,
              expireInSeconds: 3 * 60,
            }
          );
          await tx.idempotencyRecord.update({
            where: { scope_key: { scope, key: input.clientRequestId } },
            data: { status: "completed", response: toJson({ botId }) },
          });
          return tx.bot.findUniqueOrThrow({
            where: { id: botId },
            include: {
              conversation: true,
              channelMemberships: { include: { channel: true } },
            },
          });
        });
      } catch (error) {
        if ((error as { code?: string }).code !== "P2002") throw error;
        const winner = await this.prisma.idempotencyRecord.findUniqueOrThrow({
          where: { scope_key: { scope, key: input.clientRequestId } },
        });
        return this.replayCreation(winner, requestHash);
      }
      if (!bot.conversation)
        throw new ApiError(500, "bot_incomplete", "Bot conversation is missing");
      await this.agentData.projectBot(bot.id);
      await this.prisma.$transaction((tx) => ensureMemoryCurationConfig(tx, bot.id));
      const store = await this.fetchForBot(bot.id, COMPUTER_API_PATHS.agentStore(bot.id), {
        method: "PUT",
        body: JSON.stringify({ createdAt: bot.createdAt.getTime() }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!store.ok) {
        throw new ApiError(503, "agent_store_unavailable", await store.text());
      }
      if (
        spaceConfig.spaceKind === "enterprise" &&
        spaceConfig.hubUrl &&
        spaceConfig.enterpriseId &&
        spaceConfig.enterpriseOwnerUserId
      ) {
        try {
          const registerRes = await fetch(
            `${spaceConfig.hubUrl}/api/v1/internal/handovers/bots/register`,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                accept: "application/json",
                ...(spaceConfig.hubInstanceToken
                  ? {
                      authorization: `Bearer ${spaceConfig.hubInstanceToken}`,
                      "x-hub-internal-token": spaceConfig.hubInstanceToken,
                    }
                  : {}),
                "x-outcomego-enterprise-id": spaceConfig.enterpriseId,
                ...(spaceConfig.instanceId
                  ? { "x-outcomego-instance-id": spaceConfig.instanceId }
                  : {}),
              },
              body: JSON.stringify({
                enterpriseId: spaceConfig.enterpriseId,
                botId: bot.id,
                spaceType: "enterprise",
                botName: bot.name,
                botRoleSummary: bot.title || bot.description || "",
                ownerUserId: spaceConfig.enterpriseOwnerUserId,
                boundInstanceId: spaceConfig.instanceId ?? null,
                boundCloudComputerId: bot.assignedComputerId ?? null,
              }),
              signal: AbortSignal.timeout(5_000),
            }
          );
          if (!registerRes.ok) {
            console.warn(
              `[bot-service] Hub ownership registration returned HTTP ${registerRes.status} for bot ${bot.id}`
            );
          }
        } catch (err) {
          console.warn(
            `[bot-service] Failed to register enterprise bot ${bot.id} with Hub ownership ledger:`,
            err instanceof Error ? err.message : String(err)
          );
        }
      }
      return toBotView(bot);
    });

  update = (
    botId: string,
    input: UpdateBotInput,
    actor?: BotOwnershipActor,
    envMutation?: BotEnvironmentMutationInput
  ) =>
    serviceEffect(async () => {
      const name = input.name?.trim();
      if (name === "") throw new ApiError(400, "invalid_bot_name", "Bot name must not be blank");
      if (actor) {
        await assertBotOwnership(this.prisma, botId, actor, { operation: "bot.update" });
      }
      if (envMutation) {
        const router =
          this.executionRouter ??
          new ExecutionEnvironmentRouter(this.prisma, new ComputerRegistry(this.prisma));
        await router.validateBotEnvironmentMutation(botId, envMutation, actor?.userId);
      }
      if (input.model !== undefined && isEnterpriseModelManaged()) {
        assertModelConfigWritable("bot_model_override");
      }
      const modelUpdate =
        input.model === undefined
          ? undefined
          : input.model === null
            ? { inferenceProvider: null, inferenceModel: null, inferenceReasoning: null }
            : await verifyInferenceModelSelection(this.computerFetch, this.agentData, input.model).then(
                (verified) => ({
                  inferenceProvider: verified.providerId,
                  inferenceModel: verified.modelId,
                  inferenceReasoning: verified.reasoning,
                })
              );
      await this.agentData.reconcileBot(botId);
      const fileTargets: BotFileTarget[] = [];
      if (
        input.name !== undefined ||
        input.title !== undefined ||
        input.description !== undefined ||
        input.icon !== undefined ||
        input.color !== undefined
      ) {
        fileTargets.push("profile");
      }
      if (input.icon !== undefined || input.color !== undefined) fileTargets.push("avatar");
      if (input.notificationsEnabled !== undefined) {
        fileTargets.push("settings");
      }
      const settingsChanged = input.notificationsEnabled !== undefined || input.imageGenerationEnabled !== undefined ||
        input.draftingDisabled !== undefined || input.draftAllowedRecipients !== undefined || input.model !== undefined;
      const bot = await this.agentData.mutateBotFiles(botId, fileTargets, async (tx) => {
        const existing = await tx.bot.findUnique({
          where: { id: botId },
          include: { subagentIdentity: { select: { id: true } } },
        });
        if (!existing || existing.subagentIdentity) {
          throw new ApiError(404, "bot_not_found", "Bot not found");
        }
        const identity = input.identityRecognition === undefined ? null : await this.identity.setIdentity(
          tx, botId, input.identityRecognition, {
            source: "owner",
            settingsChanged,
            actorUserId: actor?.userId ?? existing.ownerUserId,
          }
        );
        const updated = await tx.bot.update({
          where: { id: botId },
          data: {
            name,
            title: input.title?.trim(),
            description: input.description?.trim(),
            voice: input.voice?.trim(),
            icon: input.icon,
            color: input.color,
            avatarPath: input.icon !== undefined || input.color !== undefined ? null : undefined,
            notificationsEnabled: input.notificationsEnabled,
            draftingDisabled: input.draftingDisabled,
            imageGenerationEnabled: input.imageGenerationEnabled,
            draftAllowedRecipients: input.draftAllowedRecipients
              ? [...new Set(input.draftAllowedRecipients.map((address) => address.trim().toLowerCase()))]
              : undefined,
            ...(modelUpdate ?? {}),
            ...(envMutation?.assignedComputerId !== undefined
              ? { assignedComputerId: envMutation.assignedComputerId }
              : {}),
            ...(envMutation?.requiredIsolationRank !== undefined
              ? { requiredIsolationRank: envMutation.requiredIsolationRank }
              : {}),
            ...(envMutation?.requiredIsolationTier !== undefined
              ? { requiredIsolationTier: envMutation.requiredIsolationTier }
              : {}),
            ...(envMutation?.environmentMode !== undefined
              ? { environmentMode: envMutation.environmentMode }
              : {}),
            ...(envMutation?.directoryScope !== undefined
              ? { directoryScope: envMutation.directoryScope }
              : {}),
          },
          include: {
            conversation: true,
            channelMemberships: { include: { channel: true } },
          },
        });
        if (name) {
          await tx.channel.updateMany({
            where: { directKey: `bot:${botId}` },
            data: { name },
          });
        }
        if (existing.name && name && name !== existing.name && this.messaging) {
          await appendAgentTimelineEvent(tx, this.messaging, {
            botId,
            clientId: `profile-name:${crypto.randomUUID()}`,
            event: { type: "name-changed", from: existing.name, to: name },
          });
        }
        if (!identity?.updated) await appendEvent(
          tx,
          "bot.updated",
          botId,
          {
            botId,
            profileChanged:
              input.name !== undefined ||
              input.title !== undefined ||
              input.description !== undefined ||
              input.voice !== undefined,
            settingsChanged,
          },
          existing.spaceType === "enterprise"
            ? { actorUserId: actor?.userId ?? existing.ownerUserId, ownershipEpoch: existing.ownershipEpoch }
            : undefined
        );
        return updated;
      });
      if (!bot.conversation)
        throw new ApiError(500, "bot_incomplete", "Bot conversation is missing");
      const globalInference =
        await this.agentData.loadInferenceSettings?.({ allowUnconfigured: true }).catch(() => null) ?? null;
      return toBotView(bot, globalInference);
    });

  identityRevisions = (botId: string, actor?: BotOwnershipActor) =>
    serviceEffect(async () => {
      if (actor) await assertBotOwnership(this.prisma, botId, actor, { operation: "bot.identity.list" });
      return this.identity.listRevisions(botId);
    });

  identityRevision = (botId: string, revisionId: string, actor?: BotOwnershipActor) =>
    serviceEffect(async () => {
      if (actor) await assertBotOwnership(this.prisma, botId, actor, { operation: "bot.identity.get" });
      return this.identity.getRevision(botId, revisionId);
    });

  restoreIdentityRevision = (botId: string, revisionId: string, actor?: BotOwnershipActor) => serviceEffect(async () => {
    if (actor) await assertBotOwnership(this.prisma, botId, actor, { operation: "bot.identity.restore" });
    const bot = await this.prisma.$transaction(async (tx) => {
      await this.identity.restoreRevision(tx, botId, revisionId, actor?.userId);
      return tx.bot.findUniqueOrThrow({
        where: { id: botId },
        include: { conversation: true, channelMemberships: { include: { channel: true } } },
      });
    });
    if (!hasBotChat(bot)) throw new ApiError(500, "bot_incomplete", "Bot conversation is missing");
    const globalInference = await this.agentData.loadInferenceSettings?.({ allowUnconfigured: true }).catch(() => null) ?? null;
    return toBotView(bot, globalInference);
  });

  retryProvisioning = (botId: string, actor?: BotOwnershipActor) =>
    serviceEffect(async () => {
      if (actor) await assertBotOwnership(this.prisma, botId, actor, { operation: "bot.retry_provisioning" });
      const bot = await this.prisma.$transaction(async (tx) => {
        const existing = await tx.bot.findUnique({
          where: { id: botId },
          include: { subagentIdentity: { select: { id: true } } },
        });
        if (!existing || existing.status === "archived" || existing.subagentIdentity) {
          throw new ApiError(404, "bot_not_found", "Bot not found");
        }
        if (existing.status !== "active") {
          await tx.bot.update({
            where: { id: botId },
            data: {
              status: "provisioning",
              provisioningError: Prisma.DbNull,
            },
          });
          await this.boss.send(
            "bot-provision",
            { botId },
            {
              db: fromPrisma(tx),
              retryLimit: 8,
              retryDelay: 2,
              retryBackoff: true,
              expireInSeconds: 3 * 60,
            }
          );
          await appendEvent(tx, "bot.provisioning_retried", botId, { botId });
        }
        return tx.bot.findUniqueOrThrow({
          where: { id: botId },
          include: {
            conversation: true,
            channelMemberships: { include: { channel: true } },
          },
        });
      });
      if (!bot.conversation)
        throw new ApiError(500, "bot_incomplete", "Bot conversation is missing");
      return toBotView(bot);
    });

  transcript = (botId: string, actor?: BotOwnershipActor) =>
    serviceEffect(async (): Promise<BotTranscriptView> => {
      if (actor) await assertBotOwnership(this.prisma, botId, actor, { operation: "bot.transcript" });
      const bot = await this.prisma.bot.findUnique({
        where: { id: botId },
        include: { subagentIdentity: { select: { id: true } } },
      });
      if (!bot || bot.status === "archived" || bot.subagentIdentity) {
        throw new ApiError(404, "bot_not_found", "Bot not found");
      }
      const projection = await buildSafeTranscript(this.prisma, botId);
      const projected = await this.fetchForBot(botId, `/v1/transcripts/${botId}`, {
        method: "PUT",
        body: JSON.stringify(projection),
        signal: AbortSignal.timeout(30_000),
      });
      if (!projected.ok) {
        throw new ApiError(
          503,
          "agent_store_unavailable",
          `Transcript projection failed: ${await projected.text()}`
        );
      }
      const response = await this.fetchForBot(botId, `/v1/transcripts/${botId}`, {
        method: "GET",
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) {
        throw new ApiError(
          503,
          "agent_store_unavailable",
          `Transcript store read failed: ${await response.text()}`
        );
      }
      const transcript = (await response.json()) as BotTranscriptView;
      if (
        transcript.botId !== botId ||
        typeof transcript.generatedAt !== "string" ||
        !Array.isArray(transcript.events)
      ) {
        throw new ApiError(503, "agent_store_invalid", "Transcript store returned invalid data");
      }
      return transcript;
    });

  archive = (botId: string, actor?: BotOwnershipActor) =>
    serviceEffect(async () => {
      if (actor) await assertBotOwnership(this.prisma, botId, actor, { operation: "bot.archive" });
      const { ownerIds, summaryRoundIds } = await this.prisma.$transaction(async (tx) => {
        await lockAgentLifecycle(tx, botId);
        const existing = await tx.bot.findUnique({
          where: { id: botId },
          include: { subagentIdentity: { select: { id: true } } },
        });
        if (!existing || existing.subagentIdentity) {
          throw new ApiError(404, "bot_not_found", "Bot not found");
        }
        const children = await tx.subagent.findMany({
          where: { parentBotId: botId },
          select: { id: true, childBotId: true, currentRunId: true, status: true },
        });
        const activeChildren = children.filter((child) =>
          ["provisioning", "queued", "running", "waiting"].includes(child.status)
        );
        const ownerIds = [botId, ...children.map((child) => child.childBotId)];
        await stopRequestProgress(tx, botId);
        // stopRequestProgress holds the parent's claim lock. Fence each child's snapshot too,
        // before changing its run/inbox rows, so a delayed claim cannot revive cancelled work
        // or recreate contexts after runtime cleanup has finished.
        for (const childBotId of children.map((child) => child.childBotId).sort()) {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`bot-run-claim:${childBotId}`}))`;
        }
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`routine-bot:${botId}`}))`;
        // specs/021: take every group channel lock (sorted, so concurrent archives
        // and membership changes cannot deadlock) before releasing group tasks.
        // Delegation and membership changes hold the same lock, so a delegation
        // cannot be created for this bot while it is being archived, and the
        // release below settles delegated subtasks and checks their fences with
        // no interleaving. (A group joined after this read is still covered by
        // the empty-delivery settlement in delegate.)
        const groupMemberships = await tx.channelMember.findMany({
          where: { botId, channel: { kind: "group", archivedAt: null } },
          select: { channelId: true },
        });
        for (const channelId of [...new Set(groupMemberships.map((m) => m.channelId))].sort()) {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`channel:${channelId}`}))`;
        }
        const deletedAt = new Date();
        // Persist cancellation before contacting the runtime. The worker heartbeat retries it if
        // the computer is temporarily unavailable, and archived bots cannot claim another wake.
        const activeRuns = await tx.run.findMany({
          where: { botId: { in: ownerIds }, status: { in: ["queued", "running"] } },
          select: { id: true, botId: true },
        });
        for (const child of activeChildren) {
          const attempt = child.currentRunId
            ? await tx.subagentAttempt.findUnique({
                where: { childRunId: child.currentRunId },
              })
            : null;
          // Worker settlement locks Run before Subagent/Attempt. Use that order too: holding
          // the child row while waiting for its run can deadlock with a failing worker.
          if (child.currentRunId) {
            await tx.run.updateMany({
              where: {
                id: child.currentRunId,
                status: { in: ["queued", "running"] },
              },
              data: {
                status: "cancelled",
                completedAt: deletedAt,
                error: {
                  code: "parent_archived",
                  message: "The parent agent was archived",
                },
              },
            });
            await tx.inboxEvent.updateMany({
              where: {
                runId: child.currentRunId,
                status: { in: ["pending", "processing"] },
              },
              data: {
                status: "completed",
                completedAt: deletedAt,
                error: { code: "parent_archived" },
              },
            });
          }
          await tx.subagent.updateMany({
            where: {
              id: child.id,
              status: { in: ["provisioning", "queued", "running", "waiting"] },
            },
            data: { status: "stopped", stoppedAt: deletedAt, completedAt: deletedAt, nextCheckAt: null },
          });
          if (attempt) {
            await tx.subagentAttempt.updateMany({
              where: {
                id: attempt.id,
                status: { in: ["provisioning", "queued", "running", "waiting"] },
              },
              data: { status: "stopped", stoppedAt: deletedAt, completedAt: deletedAt },
            });
          }
          await appendEvent(tx, "subagent.stopped", child.id, {
            subagentId: child.id,
            parentBotId: botId,
            runId: child.currentRunId,
            attemptId: attempt?.id,
            parentToolCallId: attempt?.parentToolCallId,
            reason: "parent_archived",
          });
        }
        await tx.run.updateMany({
          where: { botId: { in: ownerIds }, status: { in: ["queued", "running"] } },
          data: { status: "cancelled", completedAt: deletedAt,
            error: { code: "bot_archived", message: "The agent was archived" } },
        });
        await tx.inboxEvent.updateMany({
          where: { botId: { in: ownerIds }, status: { in: ["pending", "processing"] } },
          data: { status: "completed", completedAt: deletedAt, error: { code: "bot_archived" } },
        });
        const childBotIds = children.map((child) => child.childBotId);
        await tx.bot.updateMany({
          where: { id: { in: childBotIds } },
          data: { status: "archived" },
        });
        await tx.channel.updateMany({
          where: { directKey: { in: childBotIds.map((id) => `bot:${id}`) } },
          data: { archivedAt: deletedAt },
        });
        await tx.bot.update({
          where: { id: botId },
          data: { status: "archived", avatarPath: null },
        });
        // An archived Bot cannot finish its group tasks: ordinary tasks become
        // claimable again, delegated subtasks settle blocked and their fences
        // are checked. If this bot was the coordinator, the fence deliberately
        // does not claim — the summary stays owed until a new coordinator is
        // assigned and the resend scan delivers it.
        const { summaryRoundIds } = await releaseGroupTasksForBots(tx, [botId]);
        await clearCurationRevisions(tx, botId);
        await tx.routine.updateMany({
          where: { botId, deletedAt: null },
          data: {
            enabled: false,
            nextRunAt: null,
            pausedAt: deletedAt,
            deletedAt,
          },
        });
        await tx.channel.updateMany({
          where: { directKey: `bot:${botId}` },
          data: { archivedAt: deletedAt },
        });
        await trashLibraryEntriesForArchivedBots(tx, ownerIds, deletedAt);
        for (const id of ownerIds) {
          const cleanupRunIds = activeRuns.filter((run) => run.botId === id).map(({ id }) => id);
          await tx.retiredAgent.upsert({
            where: { id },
            create: { id, cleanupRunIds },
            // Repeated deletion must not erase a cancellation that still needs delivery.
            update: { cleanupPending: true, nextCleanupAt: deletedAt, cleanupRunIds: { push: cleanupRunIds } },
          });
        }
        await appendEvent(tx, "bot.archived", botId, { botId });
        return { ownerIds, summaryRoundIds };
      });
      if (this.messaging) await advanceGroupRoundsBestEffort(this.messaging, summaryRoundIds);
      await Promise.all(ownerIds.map(async (id) => {
        try {
          const warnings = await cleanupRetiredAgent(
            this.prisma,
            (path, init) => this.fetchForBot(id, path, init),
            this.agentData,
            id
          );
          for (const warning of warnings) console.warn(`bot archive cleanup: ${warning}`);
        } catch (error) {
          // The retirement transaction already queued the retry, including if this process exits.
          console.warn(`bot archive cleanup ${id}: ${String(error)}`);
        }
      }));
      return { ok: true };
    });

  private async replayCreation(
    record: { requestHash: string; response: Prisma.JsonValue | null },
    requestHash: string
  ): Promise<BotView> {
    if (record.requestHash !== requestHash) {
      throw new ApiError(
        409,
        "idempotency_conflict",
        "The creation request id was already used for a different bot"
      );
    }
    const botId =
      record.response &&
      typeof record.response === "object" &&
      !Array.isArray(record.response) &&
      typeof (record.response as Record<string, unknown>).botId === "string"
        ? ((record.response as Record<string, unknown>).botId as string)
        : null;
    if (!botId) throw new ApiError(409, "request_in_progress", "This bot is already being created");
    const bot = await this.prisma.bot.findUnique({
      where: { id: botId },
      include: {
        conversation: true,
        channelMemberships: { include: { channel: true } },
      },
    });
    if (!bot?.conversation) {
      throw new ApiError(500, "bot_incomplete", "Created bot conversation is missing");
    }
    await this.agentData.projectBot(bot.id);
    await this.prisma.$transaction((tx) => ensureMemoryCurationConfig(tx, bot.id));
    const store = await this.fetchForBot(bot.id, COMPUTER_API_PATHS.agentStore(bot.id), { method: "PUT", body: JSON.stringify({ createdAt: bot.createdAt.getTime() }), signal: AbortSignal.timeout(15_000) });
    if (!store.ok) throw new ApiError(503, "agent_store_unavailable", await store.text());
    return toBotView(bot);
  }
}
