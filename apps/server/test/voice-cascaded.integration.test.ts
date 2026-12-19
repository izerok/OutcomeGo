import { describe, expect, test } from "bun:test";
import {
  decodeVoiceFrame,
  encodeVoiceFrame,
  VOICE_INPUT_SAMPLE_RATE,
  VOICE_OUTPUT_SAMPLE_RATE,
} from "@outcomego/contracts";
import type {
  ComputerStreamInferenceEvent,
  ComputerStreamInferenceRequest,
} from "@outcomego/contracts/service-protocol";
import { VoiceService } from "../src/services/voice-service";
import type { VoiceSessionConnection } from "../src/services/voice-session";
import { NativeOpusCodec } from "../src/services/native-opus";
import type { LiveScreenBridge } from "../src/services/live-voice-screen";
import type { FetchLike } from "../src/services/voice-providers/compatible";

async function until(check: () => unknown, timeoutMs = 4_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(10);
  }
  throw new Error("Timed out waiting for cascaded voice event");
}

function createMemoryHarness(options?: {
  enterprise?: boolean;
  transcript?: string;
  onInfer?: (req: ComputerStreamInferenceRequest) => AsyncIterable<ComputerStreamInferenceEvent>;
}) {
  const bot = { id: "bot-1", name: "Ada", voice: "", conversation: { id: "dm-1" } };
  const channel = { kind: "bot_dm", members: [{ botId: bot.id, bot }] };
  let session: any;
  let savedSettings: any;
  const persistedTurns: Array<{ turn: any; engine?: string }> = [];
  const forwardedCalls: Array<{ path: string; body: any }> = [];
  let frameListener: ((frame: any) => void) | undefined;

  const db = {
    voiceSettings: {
      findUnique: async () => savedSettings,
      upsert: async (args: any) => (savedSettings = args.create),
    },
    channel: { findFirst: async () => channel },
    voiceSession: {
      create: async ({ data }: any) =>
        (session = { ...data, id: "sess-cascaded", channel, createdAt: new Date() }),
      findUnique: async () => session,
      update: async () => {},
      updateMany: async ({ data }: any) => Object.assign(session, data),
    },
    bot: { findUniqueOrThrow: async () => bot },
    channelMessage: { findMany: async () => [] },
    memoryFact: { findMany: async () => [] },
  };

  const fetchMock: FetchLike = async (url, init) => {
    const target = String(url);
    if (target.endsWith("/audio/transcriptions")) {
      return new Response(JSON.stringify({ text: options?.transcript ?? "帮我点击提交按钮" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (target.endsWith("/audio/speech")) {
      const pcm = new Int16Array(4_800).fill(700);
      return new Response(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), {
        status: 200,
        headers: { "content-type": "audio/pcm" },
      });
    }
    return new Response("not found", { status: 404 });
  };

  const screenBridge: LiveScreenBridge = {
    machines: {
      screenMachine: async () => ({ machineId: "mac-1", label: "My Mac" }),
      assertRoutable: async () => {},
      list: async () => [
        {
          machineId: "mac-1",
          label: "My Mac",
          connected: true,
          screen: "on",
          screenPermissions: { accessibility: true, screenRecording: true },
        } as any,
      ],
      relay: {
        forward: async (_machineId, path, request) => {
          const body = await request.json().catch(() => ({}));
          forwardedCalls.push({ path, body });
          if (path === "/v1/screen/voice-session") {
            return new Response(JSON.stringify({ ok: true, state: "active", authEpoch: 1 }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (path === "/v1/screen/ax-list") {
            return new Response(
              JSON.stringify({
                pid: 42,
                appName: "Safari",
                runningApps: ["Safari"],
                frame: { width: 1000, height: 1000 },
                items: [{ idx: 3, role: "AXButton", title: "Submit", x: 500, y: 400 }],
              }),
              { status: 200, headers: { "content-type": "application/json" } }
            );
          }
          if (path === "/v1/screen/sync-frame") {
            return new Response(JSON.stringify({ ok: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (path === "/v1/capabilities") {
            return new Response(JSON.stringify({ ok: true, stable: true }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      },
    },
    frames: {
      subscribe: (_machineId, listener) => {
        frameListener = listener as any;
        return () => {
          frameListener = undefined;
        };
      },
      latestFrame: () => ({
        machineId: "mac-1",
        seq: 1,
        capturedAt: Date.now(),
        receivedAt: Date.now(),
        display: 1,
        width: 1000,
        height: 1000,
        displays: 1,
        mimeType: "image/jpeg" as const,
        data: "bGF0ZXN0LWZyYW1l",
        byteLength: 12,
        changedTiles: 1,
        totalTiles: 16,
      }),
    },
  };

  let geminiConstructed = 0;
  const voice = new VoiceService(
    db as never,
    {
      liveVoiceBackend: (_s: any, _r: any, backendOpts?: { engine?: string }) => ({
        persist: async (turn: any) => {
          persistedTurns.push({ turn, engine: backendOpts?.engine });
        },
        digest: async () => {},
        dispatch: async () => "ok",
      }),
    } as never,
    {} as never,
    {
      fetchImpl: fetchMock,
      streamInfer: {
        stream: (req) =>
          options?.onInfer
            ? options.onInfer(req)
            : (async function* () {
                yield { type: "delta", text: "SAY: 收到。\nDONE\n" };
                yield { type: "done", text: "SAY: 收到。\nDONE\n" };
              })(),
      },
      createBrain: () => {
        geminiConstructed += 1;
        throw new Error("Gemini Live should not be constructed in cascaded test");
      },
      settingsOptions: {
        secret: () => "a".repeat(32),
        workspaceMode: () => (options?.enterprise ? "enterprise" : "personal"),
      },
      authorizeEnterpriseVoice: async () => ({
        sttGatewayUrl: "http://localhost",
        ttsGatewayUrl: "http://localhost",
        sttToken: "",
        ttsToken: "",
      }),
    }
  );
  voice.screenBridge = screenBridge;

  return {
    voice,
    persistedTurns,
    forwardedCalls,
    getGeminiConstructed: () => geminiConstructed,
    pushFrame: (data: string, seq: number) =>
      frameListener?.({ seq, display: 1, width: 1000, height: 1000, changedTiles: 1, data }),
  };
}

describe("VoiceService cascaded realtime voice + default LLM screen control", () => {
  test("auto mode without Gemini key enables screenControl and runs Opus STT -> default LLM stream -> HostScreen -> Opus TTS", async () => {
    const inferRequests: ComputerStreamInferenceRequest[] = [];
    let step = 0;
    const harness = createMemoryHarness({
      onInfer: (req) => {
        inferRequests.push(structuredClone(req));
        step += 1;
        return (async function* () {
          if (step === 1) {
            yield { type: "delta", text: "SAY: 好的，我来点提交按钮。\n" };
            yield { type: "delta", text: 'ACT: {"action":"click","controlIdx":3,"controlVersion":1}\n' };
            yield {
              type: "done",
              text: 'SAY: 好的，我来点提交按钮。\nACT: {"action":"click","controlIdx":3,"controlVersion":1}\n',
            };
          } else {
            yield { type: "delta", text: "SAY: 已经帮你点好了。\nDONE\n" };
            yield { type: "done", text: "SAY: 已经帮你点好了。\nDONE\n" };
          }
        })();
      },
    });

    const saved = await harness.voice.saveSettings({
      enabled: true,
      defaultProvider: "volcengine",
      realtimeMode: "auto",
      routing: {
        localOnly: false,
        retention: "balanced",
        stt: { kind: "compatible", baseUrl: "http://stt.local/v1", model: "whisper", language: "zh-CN", apiKey: "k1" },
        tts: { kind: "compatible", baseUrl: "http://tts.local/v1", model: "kokoro", voice: "zf_001", language: "zh-CN", format: "pcm", apiKey: "k2" },
      },
      interaction: { vad: "energy", endSilenceMs: 300, allowInterrupt: true, recoverNoise: false },
    });
    expect(saved.capabilities?.screenControl).toBe(true);
    expect(saved.realtimeMode).toBe("auto");

    const ticket = await harness.voice.create(
      { botId: "bot-1", channelId: "ch-1", clientInstanceId: "mac-inst-1", clientPlatform: "macos" },
      null,
      null
    );
    let connection!: VoiceSessionConnection;
    const control: any[] = [];
    const audio: Uint8Array[] = [];
    await harness.voice.upgrade(
      new Request("http://localhost", {
        headers: { "sec-websocket-protocol": ticket.protocols.join(",") },
      }),
      {
        upgrade: (_: unknown, opts: any) => {
          connection = opts.data.connection;
          return true;
        },
      } as never,
      ticket.id
    );
    connection.attach({
      send: (data: string | Uint8Array) =>
        typeof data === "string" ? control.push(JSON.parse(data)) : audio.push(data),
      close() {},
    } as never);

    const inputCodec = new NativeOpusCodec(VOICE_INPUT_SAMPLE_RATE);
    const outputCodec = new NativeOpusCodec(VOICE_OUTPUT_SAMPLE_RATE);
    try {
      await connection.message(
        JSON.stringify({
          version: 1,
          sessionId: ticket.id,
          sequence: 1,
          type: "hello",
          echoCancellation: true,
          features: ["pushToTalk", "screenControl"],
        })
      );
      const ready = control.find((msg) => msg.type === "ready");
      expect(ready).toBeDefined();
      expect(ready.features).toContain("screenControl");
      expect(ready.vadMode).toBe("energy");
      expect(harness.getGeminiConstructed()).toBe(0);

      // Enable screen control and verify state transitions to active.
      await connection.message(
        JSON.stringify({
          version: 1,
          sessionId: ticket.id,
          sequence: 2,
          type: "screen_control.set",
          enabled: true,
          machineId: "mac-1",
        })
      );
      await until(() => control.some((msg) => msg.type === "screen_control.state" && msg.state === "active"));

      // Send 500ms loud + 500ms silent 48kHz Opus frames.
      const loud48k = new Int16Array(960);
      for (let i = 0; i < 960; i++) loud48k[i] = Math.round(Math.sin(i * 0.2) * 14_000);
      const silent48k = new Int16Array(960);
      let seq = 0;
      for (let i = 0; i < 25; i++) {
        const payload = await inputCodec.encode(loud48k);
        await connection.message(
          encodeVoiceFrame({ kind: "input", version: 1, generation: 0, sequence: seq++, timestampMs: seq * 20, payload })
        );
      }
      for (let i = 0; i < 25; i++) {
        const payload = await inputCodec.encode(silent48k);
        await connection.message(
          encodeVoiceFrame({ kind: "input", version: 1, generation: 0, sequence: seq++, timestampMs: seq * 20, payload })
        );
      }

      await until(() => harness.persistedTurns.length === 1);
      expect(inferRequests).toHaveLength(2);
      expect(inferRequests[0]!.messages.at(-1)?.images).toEqual([
        { mimeType: "image/jpeg", data: "bGF0ZXN0LWZyYW1l" },
      ]);
      const capabilityCall = harness.forwardedCalls.find((c) => c.path === "/v1/capabilities");
      expect(capabilityCall?.body).toMatchObject({
        tool: "HostScreen",
        arguments: { action: "click", x: 500, y: 400 },
      });
      expect(audio.length).toBeGreaterThan(0);
      const decoded = await outputCodec.decode(decodeVoiceFrame(audio[0]!, "output").payload);
      expect(decoded.length).toBe(480);
      expect(harness.persistedTurns[0]!.engine).toBe("cascaded_llm");
    } finally {
      await inputCodec.close();
      await outputCodec.close();
      await connection.close();
    }
  });

  test("explicit cascaded mode bypasses Gemini Live even when Gemini key is saved, while classic disables screenControl", async () => {
    const harness = createMemoryHarness();

    const cascadedView = await harness.voice.saveSettings({
      enabled: true,
      defaultProvider: "volcengine",
      geminiApiKey: "unused-gemini-key",
      realtimeMode: "cascaded",
      routing: {
        localOnly: false,
        retention: "balanced",
        stt: { kind: "compatible", baseUrl: "http://stt.local/v1", model: "whisper", language: "zh-CN", apiKey: "k1" },
        tts: { kind: "compatible", baseUrl: "http://tts.local/v1", model: "kokoro", voice: "zf_001", language: "zh-CN", format: "pcm", apiKey: "k2" },
      },
    });
    expect(cascadedView.realtimeMode).toBe("cascaded");
    expect(cascadedView.capabilities?.screenControl).toBe(true);

    const ticket = await harness.voice.create(
      { botId: "bot-1", channelId: "ch-1", clientInstanceId: "mac-inst-2", clientPlatform: "macos" },
      null,
      null
    );
    let connection!: VoiceSessionConnection;
    const control: any[] = [];
    await harness.voice.upgrade(
      new Request("http://localhost", {
        headers: { "sec-websocket-protocol": ticket.protocols.join(",") },
      }),
      {
        upgrade: (_: unknown, opts: any) => {
          connection = opts.data.connection;
          return true;
        },
      } as never,
      ticket.id
    );
    connection.attach({
      send: (data: string | Uint8Array) => {
        if (typeof data === "string") control.push(JSON.parse(data));
      },
      close() {},
    } as never);
    await connection.message(
      JSON.stringify({
        version: 1,
        sessionId: ticket.id,
        sequence: 1,
        type: "hello",
        echoCancellation: true,
        features: ["screenControl"],
      })
    );
    const ready = control.find((msg) => msg.type === "ready");
    expect(ready?.features).toContain("screenControl");
    expect(harness.getGeminiConstructed()).toBe(0);
    await connection.close();

    // Switching to classic disables screenControl capability.
    const classicView = await harness.voice.saveSettings({
      enabled: true,
      defaultProvider: "volcengine",
      realtimeMode: "classic",
      routing: {
        localOnly: false,
        retention: "balanced",
        stt: { kind: "compatible", baseUrl: "http://stt.local/v1", model: "whisper", language: "zh-CN", apiKey: "k1" },
        tts: { kind: "compatible", baseUrl: "http://tts.local/v1", model: "kokoro", voice: "zf_001", language: "zh-CN", format: "pcm", apiKey: "k2" },
      },
    });
    expect(classicView.capabilities?.screenControl).toBe(false);
  });
});
