import { ApiError } from "@outcomego/contracts";
import type { Prisma, PrismaClient } from "@outcomego/db";
import type { RouteContext } from "../routes/context";
import { getServerSpaceConfig } from "../space-mode";
import { appendSegmentedAuditEvent } from "./service-utils";

type DbClient = PrismaClient | Prisma.TransactionClient;

const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export interface BotOwnershipActor {
  userId?: string | null;
  requestedEpoch?: number | null;
  enterpriseId?: string | null;
  role?: string | null;
}

export interface VerifiedBotOwnership {
  botId: string;
  spaceType: "personal" | "enterprise";
  enterpriseId: string | null;
  ownerUserId: string | null;
  ownershipEpoch: number;
  enterpriseLifecycleStatus: "active" | "frozen" | "handover_pending" | "transferred";
}

export interface BotOwnershipCheckOptions {
  /** Allow read-only inspection while frozen if explicitly requested; defaults to false (strict deny). */
  allowFrozenRead?: boolean;
  /** Optional operation label for security audit events. */
  operation?: string;
}

export const isEnterpriseBotActive = (bot: {
  spaceType?: string | null;
  enterpriseLifecycleStatus?: string | null;
  status?: string | null;
}): boolean => {
  if (bot.status !== undefined && bot.status !== null && bot.status !== "active") {
    return false;
  }
  return bot.spaceType !== "enterprise" || bot.enterpriseLifecycleStatus === "active";
};

const parseEpochHeader = (raw: string | null): number | null => {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new ApiError(403, "ownership_epoch_stale", "Invalid ownership epoch header", {
      requestedEpoch: raw,
    });
  }
  return parsed;
};

/**
 * Extracts actor userId, requested ownershipEpoch, enterpriseId, and role from a route context.
 * In enterprise mode with auth disabled (e.g., local test harnesses) and no explicit actor header,
 * falls back to `OUTCOMEGO_ENTERPRISE_OWNER_USER_ID` so existing single-owner fixtures remain compatible.
 */
export const ownershipActorFromRouteContext = (
  context: Pick<RouteContext, "request" | "authMode" | "authenticatedUserId">,
  env: NodeJS.ProcessEnv = process.env
): BotOwnershipActor => {
  const space = getServerSpaceConfig(env);
  const headerUserId =
    context.request.headers.get("x-outcomego-actor-user-id")?.trim() ||
    context.request.headers.get("x-enterprise-user-id")?.trim() ||
    null;
  const headerEnterpriseId = context.request.headers.get("x-outcomego-enterprise-id")?.trim() || null;
  const headerRole = context.request.headers.get("x-outcomego-actor-role")?.trim() || null;
  const epochHeader =
    context.request.headers.get("x-outcomego-ownership-epoch") ??
    context.request.headers.get("x-bot-ownership-epoch");
  const requestedEpoch = parseEpochHeader(epochHeader);

  if (
    space.spaceKind === "enterprise" &&
    headerEnterpriseId &&
    space.enterpriseId &&
    headerEnterpriseId !== space.enterpriseId
  ) {
    throw new ApiError(
      403,
      "bot_ownership_forbidden",
      "Request enterprise header does not match this enterprise instance",
      {
        expectedEnterpriseId: space.enterpriseId,
        requestedEnterpriseId: headerEnterpriseId,
      }
    );
  }

  const explicitUserId = context.authenticatedUserId?.trim() || headerUserId;
  const userId =
    explicitUserId ??
    (context.authMode === "disabled" && space.spaceKind === "enterprise"
      ? space.enterpriseOwnerUserId
      : null);

  return {
    userId,
    requestedEpoch,
    enterpriseId: space.spaceKind === "enterprise" ? space.enterpriseId : headerEnterpriseId,
    role: headerRole,
  };
};

const recordDeniedAudit = async (
  db: DbClient,
  botId: string,
  code: string,
  actor: BotOwnershipActor,
  currentEpoch: number,
  operation?: string
): Promise<void> => {
  if (!("event" in db) || !db.event) return;
  try {
    await appendSegmentedAuditEvent(
      db as Prisma.TransactionClient,
      "bot.ownership.denied",
      botId,
      {
        botId,
        code,
        operation: operation ?? "bot_access",
        actorRole: actor.role ?? null,
        requestedEpoch: actor.requestedEpoch ?? null,
      },
      {
        actorUserId: actor.userId ?? null,
        ownershipEpoch: currentEpoch,
      }
    );
  } catch {
    // Audit logging failure must never turn a 403 security rejection into a 500 or bypass.
  }
};

/**
 * Enforces strict single-owner, active lifecycle, and ownershipEpoch matching for enterprise bots.
 * Personal bots (`spaceType === "personal"`) bypass enterprise ownership guards with zero regression.
 */
export const assertBotOwnership = async (
  db: DbClient,
  botId: string,
  actor: BotOwnershipActor,
  options: BotOwnershipCheckOptions = {}
): Promise<VerifiedBotOwnership> => {
  if (!UUID_PATTERN.test(botId)) {
    throw new ApiError(404, "bot_not_found", "Bot not found");
  }
  const bot = await db.bot.findUnique({
    where: { id: botId },
    select: {
      id: true,
      spaceType: true,
      enterpriseId: true,
      ownerUserId: true,
      ownershipEpoch: true,
      enterpriseLifecycleStatus: true,
      frozenReason: true,
      status: true,
    },
  });
  if (!bot) {
    throw new ApiError(404, "bot_not_found", "Bot not found");
  }
  if (bot.spaceType === "personal") {
    return {
      botId: bot.id,
      spaceType: "personal",
      enterpriseId: bot.enterpriseId,
      ownerUserId: bot.ownerUserId,
      ownershipEpoch: bot.ownershipEpoch,
      enterpriseLifecycleStatus: bot.enterpriseLifecycleStatus,
    };
  }

  // Enterprise Bot: check epoch staleness first so stale tokens from previous owners
  // receive `ownership_epoch_stale` without ever affecting the current owner's bot.
  if (actor.requestedEpoch != null && actor.requestedEpoch !== bot.ownershipEpoch) {
    await recordDeniedAudit(db, bot.id, "ownership_epoch_stale", actor, bot.ownershipEpoch, options.operation);
    throw new ApiError(
      403,
      "ownership_epoch_stale",
      "Bot ownership epoch is stale; refresh session or reconnect",
      {
        botId: bot.id,
        requestedEpoch: actor.requestedEpoch,
        currentEpoch: bot.ownershipEpoch,
      }
    );
  }

  if (bot.enterpriseLifecycleStatus === "transferred") {
    await recordDeniedAudit(db, bot.id, "bot_transferred", actor, bot.ownershipEpoch, options.operation);
    throw new ApiError(403, "bot_transferred", "This enterprise bot has been transferred", {
      botId: bot.id,
      ownershipEpoch: bot.ownershipEpoch,
      lifecycleStatus: bot.enterpriseLifecycleStatus,
    });
  }

  // Single-owner check: admins, colleagues, collaborators, and guests are all strictly forbidden.
  if (
    !actor.userId ||
    !bot.ownerUserId ||
    actor.userId !== bot.ownerUserId ||
    (actor.enterpriseId && bot.enterpriseId && actor.enterpriseId !== bot.enterpriseId)
  ) {
    await recordDeniedAudit(db, bot.id, "bot_ownership_forbidden", actor, bot.ownershipEpoch, options.operation);
    throw new ApiError(
      403,
      "bot_ownership_forbidden",
      "Only the sole owner of this enterprise bot may access or control it",
      {
        botId: bot.id,
        ownershipEpoch: bot.ownershipEpoch,
      }
    );
  }

  if (bot.enterpriseLifecycleStatus === "frozen" && !options.allowFrozenRead) {
    await recordDeniedAudit(db, bot.id, "bot_frozen", actor, bot.ownershipEpoch, options.operation);
    throw new ApiError(403, "bot_frozen", "This enterprise bot is frozen and cannot be accessed", {
      botId: bot.id,
      frozenReason: bot.frozenReason,
      ownershipEpoch: bot.ownershipEpoch,
    });
  }

  if (bot.enterpriseLifecycleStatus === "handover_pending") {
    await recordDeniedAudit(db, bot.id, "bot_frozen", actor, bot.ownershipEpoch, options.operation);
    throw new ApiError(
      403,
      "bot_frozen",
      "This enterprise bot is pending handover and temporarily inaccessible",
      {
        botId: bot.id,
        lifecycleStatus: bot.enterpriseLifecycleStatus,
        ownershipEpoch: bot.ownershipEpoch,
      }
    );
  }

  return {
    botId: bot.id,
    spaceType: "enterprise",
    enterpriseId: bot.enterpriseId,
    ownerUserId: bot.ownerUserId,
    ownershipEpoch: bot.ownershipEpoch,
    enterpriseLifecycleStatus: bot.enterpriseLifecycleStatus,
  };
};

/**
 * Resolves a Bot ID from a bot_dm Channel ID and enforces enterprise ownership guard.
 * Non-bot_dm channels (e.g., group channels) are left untouched unless a single enterprise bot owns them.
 */
export const assertChannelBotOwnership = async (
  db: DbClient,
  channelId: string,
  actor: BotOwnershipActor,
  operation = "channel_access"
): Promise<VerifiedBotOwnership | null> => {
  if (!UUID_PATTERN.test(channelId)) return null;
  const channel = await db.channel.findUnique({
    where: { id: channelId },
    select: { kind: true, directKey: true },
  });
  if (!channel || channel.kind !== "bot_dm" || !channel.directKey?.startsWith("bot:")) {
    return null;
  }
  const botId = channel.directKey.slice(4);
  if (!UUID_PATTERN.test(botId)) return null;
  return assertBotOwnership(db, botId, actor, { operation });
};

export const assertConversationBotOwnership = async (
  db: DbClient,
  conversationId: string,
  actor: BotOwnershipActor,
  operation = "conversation_access"
): Promise<VerifiedBotOwnership | null> => {
  if (!UUID_PATTERN.test(conversationId) || !db?.conversation?.findUnique) return null;
  const conversation = await db.conversation.findUnique({
    where: { id: conversationId },
    select: { botId: true },
  });
  if (!conversation?.botId) return null;
  return assertBotOwnership(db, conversation.botId, actor, { operation });
};

export const assertRoutineBotOwnership = async (
  db: DbClient,
  routineId: string,
  actor: BotOwnershipActor,
  operation = "routine_access"
): Promise<VerifiedBotOwnership | null> => {
  if (!UUID_PATTERN.test(routineId) || !db?.routine?.findUnique) return null;
  const routine = await db.routine.findUnique({
    where: { id: routineId },
    select: { botId: true },
  });
  if (!routine?.botId) return null;
  return assertBotOwnership(db, routine.botId, actor, { operation });
};

export const assertRunBotOwnership = async (
  db: DbClient,
  runId: string,
  actor: BotOwnershipActor,
  operation = "run_access"
): Promise<VerifiedBotOwnership | null> => {
  if (!UUID_PATTERN.test(runId) || !db?.run?.findUnique) return null;
  const run = await db.run.findUnique({
    where: { id: runId },
    select: { botId: true },
  });
  if (!run?.botId) return null;
  return assertBotOwnership(db, run.botId, actor, { operation });
};

export const assertChannelMessageBotOwnership = async (
  db: DbClient,
  messageId: string,
  actor: BotOwnershipActor,
  operation = "channel_message_access"
): Promise<VerifiedBotOwnership | null> => {
  if (!UUID_PATTERN.test(messageId) || !db?.channelMessage?.findUnique) return null;
  const message = await db.channelMessage.findUnique({
    where: { id: messageId },
    select: { channelId: true },
  });
  if (!message?.channelId) return null;
  return assertChannelBotOwnership(db, message.channelId, actor, operation);
};

export const assertVoiceSessionBotOwnership = async (
  db: DbClient,
  sessionId: string,
  actor: BotOwnershipActor,
  operation = "voice_session_access"
): Promise<VerifiedBotOwnership | null> => {
  if (!UUID_PATTERN.test(sessionId)) return null;
  const session = await db.voiceSession.findUnique({
    where: { id: sessionId },
    select: { botId: true },
  });
  if (!session?.botId) return null;
  return assertBotOwnership(db, session.botId, actor, { operation });
};
