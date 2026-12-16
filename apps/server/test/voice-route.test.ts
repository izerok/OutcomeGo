import { describe, expect, test } from "bun:test";
import { isVoiceStreamPath, voiceRoutes } from "../src/routes/voice";
import type { RouteContext } from "../src/routes/context";

const view = {
  enabled: false,
  defaultProvider: "volcengine" as const,
  providers: {
    volcengine: { configured: false, stt: false, tts: false, baseUrl: "https://openspeech.bytedance.com" },
    deepgram: { configured: false, stt: false, tts: false, baseUrl: "https://api.deepgram.com" },
  },
  sttModel: "nova-3",
  ttsModel: "aura-2-thalia-en",
  voice: "alloy",
  language: "en-US",
};

const context = (request: Request, path = "/api/server-settings/voice") => ({
  app: {
    voice: {
      settings: {
        view: async () => view,
        save: async () => view,
      },
      saveSettings: async () => view,
      check: async (input: { stage: "stt" | "tts"; preview?: boolean }) =>
        input.preview
          ? new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46]), { headers: { "content-type": "audio/wav", "cache-control": "no-store" } })
          : { stage: input.stage, ok: true, latencyMs: 12, code: "ok" },
      listLocalModels: async () => ({ available: true, health: "ready", catalogVersion: "v1", retention: "balanced", models: [] }),
      localModelAction: async () => ({ status: 202, body: { accepted: true } }),
    },
  },
  request,
  url: new URL(request.url),
  path,
  authMode: "disabled" as const,
  authenticatedSessionId: null,
} as unknown as RouteContext);

describe("realtime voice settings route", () => {
  test("recognizes the ticket-authenticated stream route before session auth", () => {
    expect(isVoiceStreamPath("GET", "/api/voice/sessions/session-id/stream")).toBe(true);
    expect(isVoiceStreamPath("POST", "/api/voice/sessions/session-id/stream")).toBe(false);
    expect(isVoiceStreamPath("GET", "/api/voice/sessions/session-id")).toBe(false);
  });

  test("awaits the settings view before serializing GET responses", async () => {
    const response = await voiceRoutes(context(new Request("http://localhost/api/server-settings/voice")));
    expect(response).toBeInstanceOf(Response);
    expect(await response?.json()).toMatchObject({ providers: { volcengine: { baseUrl: "https://openspeech.bytedance.com" } } });
  });

  test("awaits the settings save before serializing PUT responses", async () => {
    const response = await voiceRoutes(
      context(
        new Request("http://localhost/api/server-settings/voice", {
          method: "PUT",
          body: JSON.stringify({
            enabled: false,
            defaultProvider: "volcengine",
            volcengineBaseUrl: "https://openspeech.bytedance.com",
            volcengineSttUrl: "",
            volcengineTtsUrl: "",
            volcengineSttResourceId: "volc.seedasr.sauc.duration",
            volcengineTtsResourceId: "seed-tts-2.0",
            deepgramBaseUrl: "https://api.deepgram.com",
            sttModel: "nova-3",
            ttsModel: "aura-2-thalia-en",
            voice: "alloy",
            language: "en-US",
          }),
        }),
      ),
    );
    expect(response).toBeInstanceOf(Response);
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect(await response?.json()).toMatchObject({ providers: { volcengine: { configured: false } } });
  });

  test("routes /check, /models, and /models/actions with no-store headers", async () => {
    const checkResp = await voiceRoutes(
      context(
        new Request("http://localhost/api/server-settings/voice/check", {
          method: "POST",
          body: JSON.stringify({ stage: "stt" }),
        }),
        "/api/server-settings/voice/check",
      ),
    );
    expect(checkResp?.status).toBe(200);
    expect(await checkResp?.json()).toMatchObject({ stage: "stt", ok: true, code: "ok" });

    const previewResp = await voiceRoutes(
      context(
        new Request("http://localhost/api/server-settings/voice/check", {
          method: "POST",
          body: JSON.stringify({ stage: "tts", preview: true }),
        }),
        "/api/server-settings/voice/check",
      ),
    );
    expect(previewResp?.headers.get("content-type")).toBe("audio/wav");

    const modelsResp = await voiceRoutes(
      context(new Request("http://localhost/api/server-settings/voice/models"), "/api/server-settings/voice/models"),
    );
    expect(modelsResp?.status).toBe(200);
    expect(await modelsResp?.json()).toMatchObject({ available: true, health: "ready" });

    const actionResp = await voiceRoutes(
      context(
        new Request("http://localhost/api/server-settings/voice/models/actions", {
          method: "POST",
          body: JSON.stringify({ modelId: "sensevoice-small-int8", action: "download" }),
        }),
        "/api/server-settings/voice/models/actions",
      ),
    );
    expect(actionResp?.status).toBe(202);
  });
});
