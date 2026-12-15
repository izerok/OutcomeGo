import {
  VoiceCheckInput,
  VoiceLocalModelActionInput,
  VoiceSessionCreateInput,
  VoiceSettingsInput,
} from "@outcomego/contracts";
import { json, parseBody } from "../http";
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
    const input = await parseBody(request, VoiceSessionCreateInput);
    const response = await app.voice.create(input, authenticatedSessionId, request.headers.get("origin"));
    return noStoreJson(response, 201);
  }
  const sessionMatch = path.match(/^\/api\/voice\/sessions\/([^/]+)$/);
  if (sessionMatch?.[1] && request.method === "GET") {
    return noStoreJson(await app.voice.get(decodeURIComponent(sessionMatch[1]), authenticatedSessionId));
  }
  if (sessionMatch?.[1] && request.method === "DELETE") {
    return noStoreJson(await app.voice.end(decodeURIComponent(sessionMatch[1]), authenticatedSessionId));
  }
  const ticketMatch = path.match(/^\/api\/voice\/sessions\/([^/]+)\/tickets$/);
  if (ticketMatch?.[1] && request.method === "POST") {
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
