import { test, expect } from "bun:test";
import type { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";

// Bun provides the ws server at runtime without a separate @types/ws dependency.
const { WebSocketServer } = require("ws") as {
  WebSocketServer: new (options: {
    host: string;
    port: number;
  }) => EventEmitter & {
    address(): { port: number } | null;
    close(): void;
  };
};
import { encodeVoiceFrame, decodeVoiceFrame } from "@outcomego/contracts";
import { GeminiLiveSession } from "../src/services/voice-providers/gemini-live-session";
import { backgroundTools } from "../src/services/live-voice-coordinator";
import { buildLiveVoiceSeedContext } from "../src/services/live-voice-context";
import { VoiceService } from "../src/services/voice-service";
import { LiveVoicePlayback } from "../src/services/live-voice-playback";
import { VoiceSessionConnection } from "../src/services/voice-session";
import { NativeOpusCodec } from "../src/services/native-opus";

async function until(check: () => unknown) {
  for (let i = 0; i < 300; i++) {
    if (check()) return;
    await Bun.sleep(5);
  }
  throw new Error("Timed out waiting for mock frame");
}

async function upstream(reject = false, delay = 0) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const packets: any[] = [];
  const clients: Array<{ send(data: string): void }> = [];
  const keys: string[] = [];
  let resume: (() => void) | undefined;
  await new Promise<void>((resolve) => server.once("listening", resolve));
  server.on(
    "connection",
    (client: EventEmitter & { send(data: string): void }, request: IncomingMessage) => {
      clients.push(client);
      keys.push(String(request.headers["x-goog-api-key"]));
      client.on("message", (data) => {
        const message = JSON.parse(String(data));
        packets.push(message);
        if (!message.setup) return;
        const ack = () =>
          client.send(JSON.stringify(reject ? { error: {} } : { setupComplete: {} }));
        if (message.setup.sessionResumption.handle) resume = ack;
        else if (delay > 0) setTimeout(ack, delay);
        else if (!delay) ack();
      });
    }
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No mock port");
  return {
    url: "ws://127.0.0.1:" + address.port,
    packets,
    keys,
    send: (frame: object) => clients.at(-1)!.send(JSON.stringify(frame)),
    firstOpen: () => (clients[0] as any).readyState === 1,
    resume: () => resume!(),
    close: () => server.close(),
  };
}

test("Gemini setup, history, streaming PCM, transcription, interruption, tools and resumption", async () => {
  const mock = await upstream();
  const brain = new GeminiLiveSession({ url: mock.url, apiKey: "mock", voice: "Kore" });
  const seen: unknown[] = [];
  try {
    const seed = buildLiveVoiceSeedContext({
      persona: "Ada",
      messages: [{ role: "model", text: "History" }],
    });
    await brain.connect(seed, backgroundTools, {
      input: (...args) => seen.push(args),
      output: (text) => seen.push(text),
      audio: (pcm) => seen.push([...pcm]),
      turnComplete: () => seen.push("done"),
      interrupted: () => seen.push("stop"),
      cancel: (ids) => seen.push(ids),
      tool: (call) => brain.sendToolResponse(call.id, call.name, { ok: true }, "WHEN_IDLE"),
      resumed: (count) => {
        seen.push(count);
        brain.pushInputPcm(new Int16Array([4]));
      },
      unavailable: () => seen.push("failed"),
    });
    brain.pushInputPcm(new Int16Array([1, 2]));
    brain.pushScreenFrame("jpeg");
    mock.send({
      serverContent: {
        interimInputTranscription: { text: "hey" },
        outputTranscription: { text: "<ctrl46>hi<ctrl46>" },
        modelTurn: {
          parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: "AQACAA==" } }],
        },
      },
    });
    await until(() => seen.includes("hi"));
    brain.injectSilentContext("AX-old", "controls");
    brain.injectSilentContext("AX-latest", "controls");
    // Controls must stay silent (never flushed as realtimeInput.text) and only ride on toolResponse.
    await Bun.sleep(20);
    expect(mock.packets.length).toBe(4);
    brain.sendToolResponse("controls", "host_screen", { ok: true }, "SILENT");
    await until(() => mock.packets.length === 5);
    expect(mock.packets[4].toolResponse.functionResponses[0]).toMatchObject({
      response: { controlsContext: "AX-latest" },
    });
    expect(mock.packets[4].toolResponse.functionResponses[0].scheduling).toBeUndefined();
    mock.packets.pop();
    brain.injectSilentContext("Screen control enabled.", "status");
    mock.send({
      serverContent: { inputTranscription: { text: "hello", finished: true }, turnComplete: true },
    });
    await until(() => mock.packets.length === 5);
    expect(mock.packets[4]).toEqual({
      clientContent: {
        turns: [{ role: "user", parts: [{ text: "Screen control enabled." }] }],
        turnComplete: false,
      },
    });
    mock.packets.pop();
    mock.send({ toolCall: { functionCalls: [{ id: "a", name: "dispatch_background_task" }] } });
    mock.send({ toolCallCancellation: { ids: ["b"] } });
    mock.send({ serverContent: { interrupted: true } });
    await until(() => mock.packets.length >= 5);
    expect(mock.packets[0].setup).toMatchObject({
      model: "models/gemini-4-live",
      systemInstruction: { parts: [{ text: seed.systemInstruction }] },
      generationConfig: {
        responseModalities: ["AUDIO"],
        thinkingConfig: { thinkingLevel: "MINIMAL" },
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } },
      },
      realtimeInputConfig: {
        automaticActivityDetection: {
          endOfSpeechSensitivity: "END_SENSITIVITY_HIGH",
          silenceDurationMs: 500,
        },
      },
      contextWindowCompression: { slidingWindow: {} },
      sessionResumption: {},
      inputAudioTranscription: {},
      outputAudioTranscription: {},
    });
    for (const tool of mock.packets[0].setup.tools[0].functionDeclarations) {
      if (tool.name === "dispatch_background_task") {
        expect(tool.behavior).toBe("NON_BLOCKING");
      } else {
        expect(tool.behavior).toBeUndefined();
      }
    }
    expect(mock.packets[1]).toEqual({ clientContent: { turns: seed.turns, turnComplete: false } });
    expect(mock.packets[2].realtimeInput.audio).toEqual({
      mimeType: "audio/pcm;rate=16000",
      data: "AQACAA==",
    });
    expect(mock.packets[3].realtimeInput.video.mimeType).toBe("image/jpeg");
    expect(mock.packets[4].toolResponse.functionResponses[0]).toMatchObject({
      id: "a",
      scheduling: "WHEN_IDLE",
    });
    mock.send({ sessionResumptionUpdate: { newHandle: "old" } });
    mock.send({ sessionResumptionUpdate: { newHandle: "new" } });
    mock.send({ sessionResumptionUpdate: { resumable: false }, goAway: {} });
    await until(() => mock.packets.length >= 6);
    expect(mock.firstOpen()).toBe(true);
    brain.pushScreenFrame("old");
    brain.pushScreenFrame("latest");
    brain.sendToolResponse("resume", "host_screen", { ok: true }, "SILENT");
    brain.pushInputPcm(new Int16Array(32000));
    brain.pushInputPcm(new Int16Array([3]));
    mock.resume();
    await until(() => mock.packets.length >= 10);
    await until(() => !mock.firstOpen());
    expect(mock.keys).toEqual(["mock", "mock"]);
    expect(mock.packets[5].setup.sessionResumption.handle).toBe("new");
    expect(mock.packets[6].realtimeInput.video.data).toBe("latest");
    expect(mock.packets[7].toolResponse.functionResponses[0].id).toBe("resume");
    expect(mock.packets[8].realtimeInput.audio.data).toBe("AwA=");
    expect(mock.packets[9].realtimeInput.audio.data).toBe("BAA=");
    expect(seen).toEqual([
      ["hey", true, false],
      [1, 2],
      "hi",
      ["hello", false, true],
      "done",
      ["b"],
      "stop",
      1,
    ]);
  } finally {
    brain.close();
    mock.close();
  }
});

for (const scenario of ["auto", "classic", "rejected", "enterprise", "slow", "timeout", "expiry"] as const) {
  test("VoiceService Opus route " + scenario, async () => {
    const delay = scenario === "slow" ? 2000 : scenario === "timeout" ? -1 : 0;
    const mock = await upstream(scenario === "rejected", delay);
    let timer: ReturnType<typeof setInterval> | undefined;
    const bot = { id: "b", name: "Ada", voice: "", conversation: { id: "dm" } };
    const channel = { kind: "bot_dm", members: [{ botId: bot.id, bot }] };
    let session: any;
    let saved: any;
    const db = {
      voiceSettings: {
        findUnique: async () => saved,
        upsert: async (args: any) => (saved = args.create),
      },
      channel: { findFirst: async () => channel },
      voiceSession: {
        create: async ({ data }: any) =>
          (session = { ...data, id: "session", channel, createdAt: new Date(),
            ...(scenario === "expiry" && { expiresAt: new Date(Date.now() + 400) }) }),
        findUnique: async () => session,
        update: async () => {},
        updateMany: async ({ data }: any) => Object.assign(session, data),
      },
      bot: { findUniqueOrThrow: async () => bot },
      channelMessage: { findMany: async () => [] },
      memoryFact: { findMany: async () => [] },
    };
    const voice = new VoiceService(
      db as never,
      { liveVoiceBackend: () => ({}) } as never,
      {} as never,
      {
        settingsOptions: {
          secret: () => "a".repeat(32),
          workspaceMode: () => (scenario === "enterprise" ? "enterprise" : "personal"),
        },
        authorizeEnterpriseVoice: async () => ({
          sttGatewayUrl: "http://localhost",
          ttsGatewayUrl: "http://localhost",
          sttToken: "",
          ttsToken: "",
        }),
        createBrain: (config) => new GeminiLiveSession({ ...config, url: mock.url }),
      }
    );
    let connection!: VoiceSessionConnection;
    const control: any[] = [];
    const audio: Uint8Array[] = [];
    try {
      if (scenario !== "enterprise") {
        await voice.saveSettings({
          enabled: true,
          defaultProvider: "deepgram",
          geminiApiKey: "mock",
          realtimeMode: scenario === "classic" ? "classic" : undefined,
          routing: scenario === "auto" ? undefined : { stt: { kind: "gemini" }, tts: { kind: "gemini" } },
          interaction: {
            vad: "energy",
            allowInterrupt: true,
            endSilenceMs: 600,
            recoverNoise: true,
          },
        });
        expect((await voice.settings.load()).realtimeMode).toBe(
          scenario === "classic" ? "classic" : "auto"
        );
      }
      const ticket = await voice.create(
        { botId: "b", channelId: "c", clientInstanceId: "instance", clientPlatform: "macos" },
        null,
        null
      );
      await voice.upgrade(
        new Request("http://localhost", {
          headers: { "sec-websocket-protocol": ticket.protocols.join(",") },
        }),
        {
          upgrade: (_: unknown, options: any) => {
            connection = options.data.connection;
            return true;
          },
        } as never,
        session.id
      );
      connection.attach({
        send: (data: string | Uint8Array) =>
          typeof data === "string" ? control.push(JSON.parse(data)) : audio.push(data),
        close() {},
      } as never);
      let sequence = 0;
      if (delay) {
        const codec = new NativeOpusCodec();
        const payload = await codec.encode(new Int16Array(960));
        await codec.close();
        timer = setInterval(() => {
          void connection.message(encodeVoiceFrame({
            kind: "input", version: 1, generation: 0, sequence: sequence++, timestampMs: Date.now(), payload,
          }));
        }, 20);
      }
      await connection.message(
        JSON.stringify({
          version: 1,
          sessionId: session.id,
          sequence: 1,
          type: "hello",
          features: ["screenControl"],
        })
      );
      clearInterval(timer);
      if (delay) {
        expect(sequence).toBeGreaterThan(50);
        expect(connection.pendingInputFrames).toBeLessThanOrEqual(50);
        expect(control.some(item => item.code === "voice_input_overflow")).toBe(false);
        expect(connection.isClosed).toBe(false);
      }
      const ready = control.find((item) => item.type === "ready");
      expect(ready).toBeDefined();
      if (scenario === "expiry") {
        (voice as any).sessionRuns.set(session.id, new Set(["expired-run"]));
        await until(() => session.status === "ended");
        expect(connection.isClosed).toBe(true);
        expect((voice as any).sessionRuns.size).toBe(0);
        expect(session.closeReason).toBe("Voice session expired");
      } else if (scenario === "slow") {
        await until(() => mock.packets.some(item => item.realtimeInput?.audio));
        expect(ready.vadMode).toBeUndefined();
      } else if (scenario === "auto") {
        const codec = new NativeOpusCodec();
        const packet = await codec.encode(new Int16Array(960));
        await codec.close();
        await connection.message(
          encodeVoiceFrame({
            kind: "input",
            version: 1,
            generation: 0,
            sequence: 0,
            timestampMs: 1,
            payload: packet,
          })
        );
        await until(() => mock.packets[1]);
        expect(Buffer.from(mock.packets[1].realtimeInput.audio.data, "base64").length).toBe(640);
        mock.send({
          serverContent: {
            modelTurn: {
              parts: [
                {
                  inlineData: {
                    mimeType: "audio/pcm;rate=24000",
                    data: Buffer.alloc(960).toString("base64"),
                  },
                },
              ],
            },
          },
        });
        await until(() => audio.length);
        expect(decodeVoiceFrame(audio[0]!, "output").generation).toBe(0);
        mock.send({ serverContent: { interrupted: true } });
        await until(() => control.some((item) => item.type === "audio.stopped"));
        expect(connection.media.currentGeneration).toBe(1);
      } else {
        expect(ready.vadMode).toBeDefined();
        expect(mock.keys.length).toBe(scenario === "rejected" || scenario === "timeout" ? 1 : 0);
        await connection.message(
          JSON.stringify({
            version: 1,
            sessionId: session.id,
            sequence: 2,
            type: "screen_control.set",
            enabled: true,
          })
        );
        expect(control.at(-1)).toMatchObject({
          state: "off",
          enabled: false,
          reasonCode: scenario === "enterprise" ? "screen_space_unsupported" : "screen_off",
        });
        expect(connection.isClosed).toBe(false);
      }
    } finally {
      clearInterval(timer);
      await connection?.close();
      mock.close();
      if (connection) {
        expect((voice as any).sessionSnapshots.size).toBe(0);
        expect(session.status).toBe("ended");
      }
    }
  }, 15000);
}

test("Live playback limits unencoded PCM and terminates a generation blocked on ACK", async () => {
  const connection = new VoiceSessionConnection({
    sessionId: "playback", onControl: async () => {}, onHello: async () => {},
    onInputFrame: async () => {}, onClose: async () => {},
  });
  const playback = new LiveVoicePlayback(connection, {
    encode: async () => new Uint8Array([1]), decode: async () => new Int16Array(), close: async () => {},
  }, 30);
  playback.push(new Int16Array(96001), false);
  expect(connection.media.currentGeneration).toBe(1);
  playback.push(new Int16Array(), true);
  playback.push(new Int16Array(480 * 101), false);
  await until(() => connection.media.currentGeneration === 2);
  expect(connection.media.bufferedMs).toBe(0);
  await connection.close();
});

test("GeminiLiveSession queues multiple silent statuses, flushes idle announcements, and replies cancelled to muted tool calls", async () => {
  const mock = await upstream();
  const brain = new GeminiLiveSession({ url: mock.url, apiKey: "mock", voice: "Kore" });
  const dispatchedTools: unknown[] = [];
  try {
    const seed = buildLiveVoiceSeedContext({ persona: "Ada", messages: [] });
    await brain.connect(seed, backgroundTools, {
      input() {},
      output() {},
      audio() {},
      turnComplete() {},
      interrupted() {},
      cancel() {},
      tool: (call) => dispatchedTools.push(call),
      resumed() {},
      unavailable() {},
    });

    // Enter generating state, then queue multiple statuses and an idle announcement.
    mock.send({ serverContent: { outputTranscription: { text: "speaking" } } });
    await Bun.sleep(20);
    brain.injectSilentContext('{"taskId":"t1","status":"running"}', "status");
    brain.injectSilentContext('{"taskId":"t2","status":"running"}', "status");
    brain.announceWhenIdle("Background task t1 completed.");

    // Local interrupt mutes residual turn; a toolCall arriving while muted must get a cancelled toolResponse rather than hang.
    brain.interrupt();
    mock.send({
      toolCall: {
        functionCalls: [{ id: "muted-call", name: "dispatch_background_task", args: { goal: "stale" } }],
      },
    });
    await until(() => mock.packets.some((p) => p.toolResponse?.functionResponses?.[0]?.id === "muted-call"));
    expect(dispatchedTools).toHaveLength(0);
    const mutedResp = mock.packets.find((p) => p.toolResponse?.functionResponses?.[0]?.id === "muted-call");
    expect(mutedResp.toolResponse.functionResponses[0]).toMatchObject({
      id: "muted-call",
      name: "dispatch_background_task",
      response: { status: "cancelled", reason: "interrupted" },
      scheduling: "SILENT",
    });

    // Once turnComplete arrives, queued statuses flush silently and announcement flushes with turnComplete: true.
    mock.send({ serverContent: { turnComplete: true } });
    await until(() => mock.packets.some((p) => p.clientContent?.turnComplete === true));
    const silentFlush = mock.packets.find(
      (p) => p.clientContent?.turnComplete === false && p.clientContent.turns?.[0]?.parts?.[0]?.text?.includes("t1")
    );
    expect(silentFlush.clientContent.turns[0].parts[0].text).toBe(
      '{"taskId":"t1","status":"running"}\n{"taskId":"t2","status":"running"}'
    );
    const announcement = mock.packets.find((p) => p.clientContent?.turnComplete === true);
    expect(announcement.clientContent.turns[0].parts[0].text).toBe("Background task t1 completed.");
  } finally {
    brain.close();
    mock.close();
  }
});
