import {
  VoiceCheckInput,
  VoiceLocalModelActionInput,
  VoiceSessionCreateInput,
  VoiceSettingsInput,
} from "@outcomego/contracts";
import { json, parseBody } from "../http";
import { assertEnterpriseClientCapabilities } from "../api-auth";
import {
  assertBotOwnership,
  assertChannelBotOwnership,
  assertVoiceSessionBotOwnership,
  ownershipActorFromRouteContext,
} from "../services/bot-ownership-guard";
import type { RouteContext } from "./context";

export const isVoiceStreamPath = (method: string, path: string): boolean =>
  method === "GET" && /^\/api\/voice\/sessions\/[^/]+\/stream$/.test(path);

const noStoreJson = (body: unknown, status = 200) => {
  const response = json(body, status);
  response.headers.set("cache-control", "no-store");
  return response;
};

export async function voiceRoutes(context: RouteContext): Promise<Response | undefined> {
  const { app, request, path, authenticatedSessionId } = context;
  if (path === "/api/voice/sessions" && request.method === "POST") {
    assertEnterpriseClientCapabilities(request);
    const input = await parseBody(request, VoiceSessionCreateInput);
    if (app?.prisma) {
      const actor = ownershipActorFromRouteContext(context);
      if (input.botId) {
        await assertBotOwnership(app.prisma, input.botId, actor, { operation: "voice.session.create" });
      }
      if (input.channelId) {
        await assertChannelBotOwnership(app.prisma, input.channelId, actor, "voice.session.create");
      }
    }
    const response = await app.voice.create(input, authenticatedSessionId, request.headers.get("origin"));
    return noStoreJson(response, 201);
  }
  const sessionMatch = path.match(/^\/api\/voice\/sessions\/([^/]+)$/);
  if (sessionMatch?.[1] && request.method === "GET") {
    if (app?.prisma) {
      await assertVoiceSessionBotOwnership(
        app.prisma,
        decodeURIComponent(sessionMatch[1]),
        ownershipActorFromRouteContext(context),
        "voice.session.get"
      );
    }
    return noStoreJson(await app.voice.get(decodeURIComponent(sessionMatch[1]), authenticatedSessionId));
  }
  if (sessionMatch?.[1] && request.method === "DELETE") {
    if (app?.prisma) {
      await assertVoiceSessionBotOwnership(
        app.prisma,
        decodeURIComponent(sessionMatch[1]),
        ownershipActorFromRouteContext(context),
        "voice.session.end"
      );
    }
    return noStoreJson(await app.voice.end(decodeURIComponent(sessionMatch[1]), authenticatedSessionId));
  }
  const ticketMatch = path.match(/^\/api\/voice\/sessions\/([^/]+)\/tickets$/);
  if (ticketMatch?.[1] && request.method === "POST") {
    if (app?.prisma) {
      await assertVoiceSessionBotOwnership(
        app.prisma,
        decodeURIComponent(ticketMatch[1]),
        ownershipActorFromRouteContext(context),
        "voice.session.ticket"
      );
    }
    return noStoreJson(
      await app.voice.issueReconnectTicket(
        decodeURIComponent(ticketMatch[1]),
        authenticatedSessionId,
        request.headers.get("origin"),
      ),
    );
  }
  const streamMatch = path.match(/^\/api\/voice\/sessions\/([^/]+)\/stream$/);
  if (streamMatch?.[1] && request.method === "GET" && context.server) {
    return app.voice.upgrade(request, context.server, decodeURIComponent(streamMatch[1]));
  }
  if (path === "/api/server-settings/voice" && request.method === "GET") {
    if (app.modelGovernance?.isEnterprise()) {
      await app.modelGovernance.getWorkspaceModelPolicy().catch(() => undefined);
    }
    return noStoreJson(await app.voice.settings.view());
  }
  if (path === "/api/server-settings/voice" && request.method === "PUT") {
    const input = await parseBody(request, VoiceSettingsInput);
    return noStoreJson(await app.voice.saveSettings(input));
  }
  if (path === "/api/server-settings/voice/check" && request.method === "POST") {
    const input = await parseBody(request, VoiceCheckInput);
    const result = await app.voice.check(input);
    if (result instanceof Response) return result;
    return noStoreJson(result);
  }
  if (path === "/api/server-settings/voice/models" && request.method === "GET") {
    return noStoreJson(await app.voice.listLocalModels());
  }
  if (path === "/api/server-settings/voice/models/actions" && request.method === "POST") {
    const input = await parseBody(request, VoiceLocalModelActionInput);
    const result = await app.voice.localModelAction(input);
    return noStoreJson(result.body, result.status);
  }
  return undefined;
}
