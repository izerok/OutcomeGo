import { ApiError } from "@outcomego/contracts";
import { BOT_IDENTITY_MAX_LENGTH, type BotIdentityRevisionDetail, type BotIdentityRevisionSummary } from "@outcomego/contracts/identity-revisions";
import { BOT_IDENTITY_REVISION_LIMIT } from "@outcomego/contracts/memory-curation";
import type { Prisma, PrismaClient } from "@outcomego/db";
import { lockAgentLifecycle } from "@outcomego/messaging";
import { appendEvent } from "./service-utils";

const latestFirst = [{ createdAt: "desc" }, { id: "desc" }] satisfies Prisma.BotIdentityRevisionOrderByWithRelationInput[];

type IdentityWrite = {
  source: "owner" | "bot" | "handover_baseline";
  runId?: string;
  restoredFromId?: string;
  settingsChanged?: boolean;
  actorUserId?: string | null;
};

async function requireIdentityBot(tx: Prisma.TransactionClient, botId: string) {
  const bot = await tx.bot.findUnique({
    where: { id: botId },
    select: {
      instructions: true,
      spaceType: true,
      ownershipEpoch: true,
      ownerUserId: true,
      subagentIdentity: { select: { id: true } },
    },
  });
  if (!bot || bot.subagentIdentity) throw new ApiError(404, "bot_not_found", "Bot not found");
  return bot;
}

function revisionSummary(revision: { id: string; source: string; createdAt: Date; content: string; restoredFromId: string | null }): BotIdentityRevisionSummary {
  return {
    id: revision.id,
    source: revision.source as BotIdentityRevisionSummary["source"],
    createdAt: revision.createdAt.getTime(),
    length: revision.content.length,
    ...(revision.restoredFromId ? { restoredFromId: revision.restoredFromId } : {}),
  };
}

export class BotIdentityService {
  constructor(private readonly prisma: PrismaClient) {}

  async setIdentity(tx: Prisma.TransactionClient, botId: string, content: string, options: IdentityWrite) {
    if (content.length > BOT_IDENTITY_MAX_LENGTH) {
      throw new ApiError(400, "invalid_identity_length", `Identity must be at most ${BOT_IDENTITY_MAX_LENGTH} characters`);
    }
    await lockAgentLifecycle(tx, botId);
    const bot = await requireIdentityBot(tx, botId);
    const previousLength = bot.instructions.length;
    if (bot.instructions === content && options.source !== "handover_baseline") {
      return { updated: false as const, previousLength, length: previousLength };
    }

    const epochWhere = bot.spaceType === "enterprise" ? { ownershipEpoch: bot.ownershipEpoch } : {};
    const actorUserId = options.actorUserId ?? bot.ownerUserId ?? null;
    const latest = await tx.botIdentityRevision.findFirst({
      where: { botId, ...epochWhere }, orderBy: latestFirst, select: { id: true, createdAt: true },
    });
    const createdAt = new Date(Math.max(Date.now(), (latest?.createdAt.getTime() ?? 0) + 1));
    const previous = latest ?? (bot.instructions && options.source !== "handover_baseline" ? await tx.botIdentityRevision.create({ data: {
      botId,
      content: bot.instructions,
      source: "baseline",
      ownershipEpoch: bot.ownershipEpoch,
      actorUserId,
      createdAt: new Date(createdAt.getTime() - 1),
    } }) : null);
    await tx.bot.update({ where: { id: botId }, data: { instructions: content } });
    const revision = await tx.botIdentityRevision.create({ data: {
      botId,
      content,
      source: options.source,
      runId: options.runId,
      restoredFromId: options.restoredFromId,
      ownershipEpoch: bot.ownershipEpoch,
      actorUserId,
      createdAt,
    } });
    const oldest = await tx.botIdentityRevision.findFirst({
      where: { botId, ...epochWhere }, orderBy: latestFirst, skip: BOT_IDENTITY_REVISION_LIMIT - 1, select: { createdAt: true },
    });
    if (oldest) {
      await tx.botIdentityRevision.deleteMany({
        where: { botId, ...epochWhere, createdAt: { lt: oldest.createdAt } },
      });
    }
    await appendEvent(
      tx,
      "bot.updated",
      botId,
      {
        botId,
        profileChanged: true,
        identityChanged: true,
        revisionId: revision.id,
        source: options.source,
        length: content.length,
        settingsChanged: options.settingsChanged ?? false,
      },
      bot.spaceType === "enterprise"
        ? { actorUserId, ownershipEpoch: bot.ownershipEpoch }
        : undefined
    );
    return { updated: true as const, revisionId: revision.id, previousRevisionId: previous?.id ?? null, previousLength, length: content.length };
  }

  async listRevisions(botId: string): Promise<BotIdentityRevisionSummary[]> {
    const bot = await requireIdentityBot(this.prisma, botId);
    const revisions = await this.prisma.botIdentityRevision.findMany({
      where: {
        botId,
        ...(bot.spaceType === "enterprise" ? { ownershipEpoch: bot.ownershipEpoch } : {}),
      },
      orderBy: latestFirst,
      take: BOT_IDENTITY_REVISION_LIMIT,
    });
    return revisions.map(revisionSummary);
  }

  async getRevision(botId: string, revisionId: string, tx: Prisma.TransactionClient = this.prisma): Promise<BotIdentityRevisionDetail> {
    const bot = await requireIdentityBot(tx, botId);
    const revision = await tx.botIdentityRevision.findFirst({ where: { botId, id: revisionId } });
    if (!revision) throw new ApiError(404, "identity_revision_not_found", "Identity revision not found");
    if (bot.spaceType === "enterprise" && revision.ownershipEpoch !== bot.ownershipEpoch) {
      throw new ApiError(
        403,
        "ownership_epoch_stale",
        "Identity revisions from a previous ownership epoch cannot be accessed or restored"
      );
    }
    return { ...revisionSummary(revision), content: revision.content };
  }

  async restoreRevision(
    tx: Prisma.TransactionClient,
    botId: string,
    revisionId: string,
    actorUserId?: string | null
  ) {
    await lockAgentLifecycle(tx, botId);
    const revision = await this.getRevision(botId, revisionId, tx);
    return this.setIdentity(tx, botId, revision.content, {
      source: "owner",
      restoredFromId: revision.id,
      actorUserId,
    });
  }
}
