import {
  ApiError,
  BOT_ENVIRONMENT_MODES,
  SendMessageInput,
  UpdateBotInput,
  type BotEnvironmentMode,
} from "@outcomego/contracts";
import { Schema } from "effect";
import { json } from "../http";
import { assertEnterpriseClientCapabilities } from "../api-auth";
import {
  assertBotOwnership,
  assertConversationBotOwnership,
  assertRunBotOwnership,
  ownershipActorFromRouteContext,
} from "../services/bot-ownership-guard";
import type { BotEnvironmentMutationInput } from "../services/execution-environment";
import { assertModelConfigWritable } from "../services/model-governance";
import { type RouteContext, run } from "./context";
import { bodyRoute, dispatchRoutes, effectRoute } from "./dispatch";

const extractBotEnvironmentMutation = (
  raw: Record<string, unknown>
): BotEnvironmentMutationInput | undefined => {
  const mutation: BotEnvironmentMutationInput = {};
  let hasAny = false;
  if ("assignedComputerId" in raw) {
    if (raw.assignedComputerId !== null && typeof raw.assignedComputerId !== "string") {
      throw new ApiError(400, "invalid_request", "assignedComputerId must be a string or null");
    }
    mutation.assignedComputerId = raw.assignedComputerId;
    hasAny = true;
  }
  if ("requiredIsolationRank" in raw) {
    if (typeof raw.requiredIsolationRank !== "number" || !Number.isSafeInteger(raw.requiredIsolationRank)) {
      throw new ApiError(400, "invalid_request", "requiredIsolationRank must be an integer");
    }
    mutation.requiredIsolationRank = raw.requiredIsolationRank;
    hasAny = true;
  }
  if ("requiredIsolationTier" in raw) {
    if (raw.requiredIsolationTier !== null && typeof raw.requiredIsolationTier !== "string") {
      throw new ApiError(400, "invalid_request", "requiredIsolationTier must be a string or null");
    }
    mutation.requiredIsolationTier = raw.requiredIsolationTier;
    hasAny = true;
  }
  if ("environmentMode" in raw) {
    if (
      typeof raw.environmentMode !== "string" ||
      !(BOT_ENVIRONMENT_MODES as readonly string[]).includes(raw.environmentMode)
    ) {
      throw new ApiError(400, "invalid_request", "Invalid environmentMode");
    }
    mutation.environmentMode = raw.environmentMode as BotEnvironmentMode;
    hasAny = true;
  }
  if ("directoryScope" in raw) {
    if (raw.directoryScope !== null && typeof raw.directoryScope !== "string") {
      throw new ApiError(400, "invalid_request", "directoryScope must be a string or null");
    }
    mutation.directoryScope = raw.directoryScope;
    hasAny = true;
  }
  return hasAny ? mutation : undefined;
};

export async function conversationRoutes(context: RouteContext): Promise<Response | undefined> {
  const { app, request, path } = context;

  const botMatch = path.match(/^\/api\/bots\/([^/]+)(?:\/|$)/);
  if (botMatch?.[1]) {
    assertEnterpriseClientCapabilities(request);
    if (app?.prisma) {
      await assertBotOwnership(
        app.prisma,
        decodeURIComponent(botMatch[1]),
        ownershipActorFromRouteContext(context),
        { operation: `bot.${request.method.toLowerCase()}` }
      );
    }
  }
  const convPrefixMatch = path.match(/^\/api\/conversations\/([^/]+)(?:\/|$)/);
  if (convPrefixMatch?.[1]) {
    assertEnterpriseClientCapabilities(request);
    if (app?.prisma) {
      await assertConversationBotOwnership(
        app.prisma,
        decodeURIComponent(convPrefixMatch[1]),
        ownershipActorFromRouteContext(context),
        `conversation.${request.method.toLowerCase()}`
      );
    }
  }
  const runPrefixMatch = path.match(/^\/api\/runs\/([^/]+)\/cancel$/);
  if (runPrefixMatch?.[1] && app?.prisma) {
    assertEnterpriseClientCapabilities(request);
    await assertRunBotOwnership(
      app.prisma,
      decodeURIComponent(runPrefixMatch[1]),
      ownershipActorFromRouteContext(context),
      "run.cancel"
    );
  }

  const conversationMatch = path.match(/^\/api\/conversations\/([^/]+)$/);
  if (request.method === "GET" && conversationMatch?.[1]) {
    const snapshot = await run(app.clientSnapshot());
    const bot = snapshot.bots.find(
      (candidate) => candidate.conversationId === conversationMatch[1]
    );
    if (!bot) throw new ApiError(404, "conversation_not_found", "Conversation not found");
    const runs = snapshot.runs.filter((run) => run.conversationId === conversationMatch[1]);
    const runIds = new Set(runs.map((run) => run.id));
    const channel = snapshot.channels.find((candidate) => candidate.directKey === `bot:${bot.id}`);
    const subagents = snapshot.subagents.filter(
      (subagent) => subagent.parentChannelId === channel?.id
    );
    return json({
      bot,
      messages: channel
        ? snapshot.channelMessages.filter((message) => message.channelId === channel.id)
        : [],
      runs,
      runItems: snapshot.runItems.filter((item) => runIds.has(item.runId)),
      subagents,
    });
  }

  const patchBotMatch = path.match(/^\/api\/bots\/([^/]+)$/);
  if (request.method === "PATCH" && patchBotMatch?.[1]) {
    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      throw new ApiError(400, "invalid_json", "Request body must be valid JSON");
    }
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      throw new ApiError(400, "invalid_request", "Request body must be a JSON object");
    }
    const envMutation = extractBotEnvironmentMutation(rawBody as Record<string, unknown>);
    let input: UpdateBotInput;
    try {
      input = Schema.decodeUnknownSync(UpdateBotInput)(rawBody);
    } catch (error) {
      throw new ApiError(400, "invalid_request", "Request body failed validation", String(error));
    }
    if (input.model !== undefined) assertModelConfigWritable("bot_model_override");
    return json(
      await run(
        app.updateBot(
          decodeURIComponent(patchBotMatch[1]),
          input,
          ownershipActorFromRouteContext(context),
          envMutation
        )
      )
    );
  }

  return dispatchRoutes(context, routes);
}

const routes = [
  effectRoute("DELETE", /^\/api\/bots\/([^/]+)$/, (ctx, id) =>
    ctx.app.archiveBot(id, ownershipActorFromRouteContext(ctx))
  ),
  effectRoute("POST", /^\/api\/bots\/([^/]+)\/archive$/, (ctx, id) =>
    ctx.app.archiveBot(id, ownershipActorFromRouteContext(ctx))
  ),
  effectRoute("POST", /^\/api\/bots\/([^/]+)\/stop$/, ({ app }, id) => app.stopBot(id)),
  effectRoute("GET", /^\/api\/system\/busy-bots$/, ({ app }) => app.busyBots()),
  bodyRoute(
    "POST",
    /^\/api\/conversations\/([^/]+)\/messages$/,
    SendMessageInput,
    ({ app, authenticatedSessionId }, id, input) => app.sendMessage(id, input, authenticatedSessionId),
    202
  ),
  effectRoute("POST", /^\/api\/runs\/([^/]+)\/cancel$/, ({ app }, id) => app.cancelRun(id)),
];
