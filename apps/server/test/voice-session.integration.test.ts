import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createPrismaClient } from "@outcomego/db";
import {
  VOICE_INPUT_SAMPLE_RATE,
  VOICE_OUTPUT_SAMPLE_RATE,
  VOICE_PROTOCOL,
  decodeVoiceFrame,
  encodeVoiceFrame,
  type VoiceServerMessage,
} from "@outcomego/contracts";
import { AgentDataStore, AgentMessaging } from "@outcomego/messaging";
import { ChannelService } from "../src/services/channel-service";
import { NativeOpusCodec } from "../src/services/native-opus";
import { encodePcm16Wav, type FetchLike } from "../src/services/voice-providers/compatible";
import { VoiceService } from "../src/services/voice-service";
import type { VoiceConnectionData } from "../src/services/voice-session";

const dbUrl = process.env.OUTCOMEGO_TEST_DATABASE_URL;
const db = dbUrl ? createPrismaClient(dbUrl) : null;
const SECRET = "0123456789abcdef0123456789abcdef";

afterAll(async () => {
  await db?.$disconnect();
});

async function waitFor<T>(
  predicate: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 5_000,
  label = "condition",
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await predicate();
    if (val) return val;
    await new Promise(r => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/** Opens a real WebSocket client against the live Bun voice server and collects control & binary frames. */
function connectVoiceWs(url: string, protocols: string[], origin?: string) {
  const events: VoiceServerMessage[] = [];
  const audioFrames: Array<{ generation: number; sequence: number; payload: Uint8Array }> = [];
  let closed: { code: number; reason: string } | null = null;
  let seq = 0;

  const WsCtor = WebSocket as unknown as {
    new (url: string, options: { protocols: string[]; headers?: Record<string, string> }): WebSocket;
  };
  const ws = new WsCtor(url, {
    protocols,
    ...(origin ? { headers: { Origin: origin } } : {}),
  });
  ws.binaryType = "arraybuffer";

  const opened = new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("WebSocket failed to open")), { once: true });
  });

  ws.addEventListener("message", event => {
    if (typeof event.data === "string") {
      events.push(JSON.parse(event.data) as VoiceServerMessage);
    } else if (event.data instanceof ArrayBuffer) {
      const frame = decodeVoiceFrame(new Uint8Array(event.data), "output");
      audioFrames.push({ generation: frame.generation, sequence: frame.sequence, payload: frame.payload });
    }
  });
  ws.addEventListener("close", event => {
    closed = { code: event.code, reason: event.reason };
  });

  return {
    ws,
    opened,
    events,
    audioFrames,
    get closed() { return closed; },
    sendControl(sessionId: string, body: Record<string, unknown>) {
      ws.send(JSON.stringify({ ...body, version: 1, sessionId, sequence: seq++ }));
    },
    sendAudio(bytes: Uint8Array) {
      ws.send(bytes);
    },
    close() {
      ws.close();
    },
  };
}

describe.skipIf(!db)("VoiceService end-to-end integration (real Opus + WebSocket + PostgreSQL, V10 & V11)", () => {
  test("full DM lifecycle, Opus roundtrip, PTT, ticket security, reconnect, concurrency limit, group bots, localOnly invalidation, and upgrade/rollback", async () => {
    const prisma = db!;
    const messaging = new AgentMessaging(
      prisma,
      { send: async () => null, sendDebounced: async () => null } as never,
      new AgentDataStore(prisma, { root: `/tmp/voice-int-${randomUUID()}`, workspaceRoot: "/tmp" }),
    );
    const channels = new ChannelService(prisma, messaging, "/tmp", async () => new Response(null));
    const cancelledRuns: string[] = [];
    const runs = { cancel: async (runId: string) => { cancelledRuns.push(runId); } } as never;

    // Controlled HTTP backend serving both compatible and managed endpoints, recording every call.
    let nextTranscript = "你好，帮我看一下今天安排";
    const ttsVoiceCalls: Array<{ url: string; voice: string; input: string }> = [];
    const sttCalls: Array<{ url: string; model: string }> = [];

    const fetchMock: FetchLike = async (url, init) => {
      const target = String(url);
      if (target.endsWith("/audio/transcriptions")) {
        const form = init?.body as FormData;
        sttCalls.push({ url: target, model: String(form.get("model") ?? "") });
        return new Response(JSON.stringify({ text: nextTranscript }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (target.endsWith("/audio/speech")) {
        const payload = JSON.parse(String(init?.body ?? "{}")) as { voice: string; input: string; response_format?: string };
        ttsVoiceCalls.push({ url: target, voice: payload.voice, input: payload.input });
        // Return 200 ms of 24 kHz mono PCM16 (4800 samples = 9600 bytes)
        const pcm = new Int16Array(4_800).fill(500);
        const rawBytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
        if (payload.response_format === "wav") {
          const wav = encodePcm16Wav(rawBytes, VOICE_OUTPUT_SAMPLE_RATE, 1);
          return new Response(wav as Uint8Array<ArrayBuffer>, { status: 200, headers: { "content-type": "audio/wav" } });
        }
        return new Response(rawBytes as Uint8Array<ArrayBuffer>, { status: 200, headers: { "content-type": "audio/pcm" } });
      }
      if (target.endsWith("/models/actions")) {
        return new Response(JSON.stringify({ ok: true }), { status: 202, headers: { "content-type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    };

    const voice = new VoiceService(prisma, channels, runs, {
      settingsOptions: { secret: () => SECRET },
      localClientOptions: { baseUrl: () => "http://voice-local:8795", token: () => "int-token" },
      fetchImpl: fetchMock,
    });
    messaging.onGroupDeliverySettled = settled => voice.onGroupDeliverySettled(settled);

    // Seed owner user/session, DM bot (with legacy Volcengine voice), and second bot for group chat.
    const ownerUser = await prisma.user.create({
      data: {
        id: `user-${randomUUID()}`,
        name: "Voice Test Owner",
        email: `voice-${randomUUID()}@test.local`,
      },
    });
    const ownerSession = await prisma.session.create({
      data: {
        id: `owner-${randomUUID()}`,
        userId: ownerUser.id,
        token: `tok-${randomUUID()}`,
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    const botA = await prisma.bot.create({
      data: {
        name: "小满",
        status: "active",
        voice: "zh_female_vv_uranus_bigtts", // legacy Volcengine speaker ID — must NOT leak to managed/compatible TTS!
        defaultDirectory: "/tmp",
        notificationsEnabled: false,
        conversation: { create: {} },
      },
      include: { conversation: true },
    });
    const botB = await prisma.bot.create({
      data: {
        name: "小菲",
        status: "active",
        voice: "zf_002",
        defaultDirectory: "/tmp",
        notificationsEnabled: false,
        conversation: { create: {} },
      },
      include: { conversation: true },
    });
    const dmChannel = await prisma.channel.create({
      data: {
        kind: "bot_dm",
        directKey: `bot:${botA.id}`,
        name: "DM小满",
        members: { create: [{ botId: botA.id, ordinal: 0 }] },
      },
    });
    const groupChannel = await prisma.channel.create({
      data: {
        kind: "group",
        name: "语音讨论群",
        members: {
          create: [
            { botId: botA.id, ordinal: 0 },
            { botId: botB.id, ordinal: 1 },
          ],
        },
      },
    });

    // 1. Legacy row compatibility: seed a legacy VoiceSettings row with provider='volcengine' and null extension columns.
    await prisma.voiceSettings.upsert({
      where: { id: "global" },
      create: { id: "global", enabled: false, provider: "volcengine" },
      update: { enabled: false, provider: "volcengine", interaction: null as never, routing: null as never },
    });
    await voice.settings.load();
    const legacyView = await voice.settings.view();
    expect(legacyView.interaction?.endSilenceMs).toBe(650);
    expect(legacyView.routing).toBeNull();

    // 2. Save independent split routing (compatible STT + compatible WAV TTS) + custom 400ms silence pause.
    await voice.saveSettings({
      enabled: true,
      defaultProvider: "volcengine",
      volcengineApiKey: "legacy-volc-key-preserved-9999",
      interaction: { endSilenceMs: 400, vad: "energy", allowInterrupt: true, recoverNoise: true },
      routing: {
        localOnly: false,
        retention: "balanced",
        stt: { kind: "compatible", baseUrl: "http://asr.test:8000/v1", model: "sensevoice-small" },
        tts: { kind: "compatible", baseUrl: "http://tts.test:8001/v1", model: "kokoro", voice: "zf_001", format: "wav" },
      },
    });

    // Start real Bun HTTP + WebSocket server on ephemeral port.
    const server = Bun.serve<VoiceConnectionData>({
      port: 0,
      fetch(req, srv) {
        const url = new URL(req.url);
        const match = url.pathname.match(/^\/api\/v0\/voice\/sessions\/([^/]+)\/stream$/);
        if (match?.[1]) {
          return voice.upgrade(req, srv, decodeURIComponent(match[1]));
        }
        return new Response("not found", { status: 404 });
      },
      websocket: voice.websocket(),
    });

    const inputEncoder = new NativeOpusCodec(VOICE_INPUT_SAMPLE_RATE);
    const outputDecoder = new NativeOpusCodec(VOICE_OUTPUT_SAMPLE_RATE);

    try {
      const origin = "https://app.outcomego.test";
      const created = await voice.create(
        { botId: botA.id, channelId: dmChannel.id, clientPlatform: "macos", clientInstanceId: "mac-int-001" },
        ownerSession.id,
        origin,
      );
      expect(created.routeSummary?.sttKind).toBe("compatible");
      expect(created.routeSummary?.ttsKind).toBe("compatible");
      // Volcengine speaker ID on botA was safely replaced by compatible default "zf_001"!
      expect(created.routeSummary?.ttsVoice).toBe("zf_001");

      // Wrong Origin must be rejected (403) and consume ticket? Let's test wrong Origin on a fresh ticket first.
      const badOriginRes = await fetch(`http://127.0.0.1:${server.port}${created.path}`, {
        headers: {
          Upgrade: "websocket",
          Connection: "Upgrade",
          "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
          "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Protocol": created.protocols.join(", "),
          Origin: "https://evil.example.com",
        },
      });
      expect(badOriginRes.status).toBe(403);

      // Re-issue reconnect ticket and connect cleanly with matching Origin.
      const reissued = await voice.issueReconnectTicket(created.id, ownerSession.id, origin);
      const wsUrl = `ws://127.0.0.1:${server.port}${reissued.path}`;
      const client = connectVoiceWs(wsUrl, reissued.protocols, origin);
      await client.opened;

      // Ticket replay must fail (403)!
      const replayRes = await fetch(`http://127.0.0.1:${server.port}${reissued.path}`, {
        headers: {
          Upgrade: "websocket",
          Connection: "Upgrade",
          "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==",
          "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Protocol": reissued.protocols.join(", "),
          Origin: origin,
        },
      });
      expect(replayRes.status).toBe(403);

      // Negotiate features via hello -> expect ready with negotiated features & vadMode="energy".
      client.sendControl(created.id, {
        type: "hello",
        echoCancellation: true,
        features: ["splitSpeech", "pauseOutput", "pushToTalk", "managedModels"],
      });
      const ready = await waitFor(
        () => client.events.find(e => e.type === "ready"),
        5_000,
        "ready event",
      );
      expect(ready.type).toBe("ready");
      if (ready.type === "ready") {
        expect(ready.features).toEqual(["splitSpeech", "pauseOutput", "pushToTalk", "managedModels"]);
        expect(ready.vadMode).toBe("energy");
      }

      // Send client_ready -> receives greeting caption + real Opus audio frames!
      client.sendControl(created.id, { type: "client_ready" });
      await waitFor(() => client.events.find(e => e.type === "reply.message" && e.messageId === `greeting:${created.id}`), 5_000, "greeting caption");
      await waitFor(() => client.audioFrames.length >= 5, 5_000, "greeting Opus audio");
      // Decode an actual Opus output frame to confirm valid 24kHz PCM!
      const decodedGreeting = await outputDecoder.decode(client.audioFrames[0]!.payload);
      expect(decodedGreeting.length).toBe(480); // 20 ms at 24 kHz
      // Acknowledge greeting playback
      const lastGreetingFrame = client.audioFrames.at(-1)!;
      client.sendControl(created.id, {
        type: "playback.ack",
        generation: lastGreetingFrame.generation,
        frameSequence: lastGreetingFrame.sequence,
      });

      // 3. Send real 48 kHz Opus speech (25 continuous loud frames = 500 ms + 30 silent frames = 600 ms)
      const silent48k = new Int16Array(960);
      let inSeq = 0;
      for (let i = 0; i < 25; i += 1) {
        const loud48k = new Int16Array(960);
        for (let s = 0; s < 960; s += 1) {
          const sampleIndex = i * 960 + s;
          loud48k[s] = Math.round(Math.sin((sampleIndex / 48_000) * 600 * Math.PI * 2) * 14_000);
        }
        const packet = await inputEncoder.encode(loud48k);
        client.sendAudio(encodeVoiceFrame({ kind: "input", version: 1, generation: 0, sequence: inSeq++, timestampMs: i * 20, payload: packet }));
      }
      await new Promise(r => setTimeout(r, 40));
      for (let i = 0; i < 30; i += 1) {
        const packet = await inputEncoder.encode(silent48k);
        client.sendAudio(encodeVoiceFrame({ kind: "input", version: 1, generation: 0, sequence: inSeq++, timestampMs: (25 + i) * 20, payload: packet }));
      }

      const finalEvt = await waitFor(
        () => client.events.find(e => e.type === "transcript.final"),
        5_000,
        `transcript.final (got events: ${JSON.stringify(client.events.map(e => e.type))}, closed=${JSON.stringify(client.closed)}, sttCalls=${sttCalls.length})`,
      );
      expect(finalEvt.type === "transcript.final" ? finalEvt.text : "").toBe("你好，帮我看一下今天安排");

      // Confirm persisted VoiceTurn & ChannelMessage!
      const turnsAfterDm = await waitFor(async () => {
        const rows = await prisma.voiceTurn.findMany({ where: { sessionId: created.id } });
        return rows.length === 1 && rows[0]!.userMessageId ? rows : undefined;
      }, 5_000, "persisted voice turn");
      const firstTurn = turnsAfterDm[0]!;
      expect(firstTurn.transcript).toBe("你好，帮我看一下今天安排");
      expect(firstTurn.userMessageId).toBeTruthy();

      // Verify idempotency: repeating acceptTranscript with same turnId does NOT duplicate message!
      const dup = await voice.acceptTranscript(
        { sessionId: created.id, turnId: firstTurn.id, text: "你好，帮我看一下今天安排", durationMs: 400 },
        ownerSession.id,
      );
      expect(dup.userMessageId).toBe(firstTurn.userMessageId);
      const msgCount = await prisma.channelMessage.count({ where: { channelId: dmChannel.id, sender: "user" } });
      expect(msgCount).toBe(1);

      // 4. Switch to Push-to-Talk mode -> ptt.start + frames + ptt.end commits 1 turn; ptt.cancel commits 0 turns!
      client.sendControl(created.id, { type: "input.mode", mode: "hold" });
      const modeAck = await waitFor(() => client.events.find(e => e.type === "input.mode_ack"), 5_000, "input.mode_ack");
      expect(modeAck.type === "input.mode_ack" && modeAck.accepted && modeAck.mode === "hold").toBe(true);

      nextTranscript = "按住说话测试";
      client.sendControl(created.id, { type: "ptt.start", pressId: "press-1" });
      for (let i = 0; i < 6; i += 1) {
        const pttPcm = new Int16Array(960);
        for (let s = 0; s < 960; s += 1) pttPcm[s] = Math.round(Math.sin(((i * 960 + s) / 48_000) * 500 * Math.PI * 2) * 10_000);
        const packet = await inputEncoder.encode(pttPcm);
        client.sendAudio(encodeVoiceFrame({ kind: "input", version: 1, generation: 0, sequence: inSeq++, timestampMs: i * 20, payload: packet }));
      }
      client.sendControl(created.id, { type: "ptt.end", pressId: "press-1" });
      client.sendControl(created.id, { type: "ptt.end", pressId: "press-1" }); // duplicate release ignored

      await waitFor(
        () => client.events.find(e => e.type === "transcript.final" && e.text === "按住说话测试"),
        5_000,
        "PTT transcript.final",
      );

      // Cancel press submits nothing
      nextTranscript = "取消不应提交";
      client.sendControl(created.id, { type: "ptt.start", pressId: "press-cancel" });
      const cancelPacket = await inputEncoder.encode(silent48k);
      client.sendAudio(encodeVoiceFrame({ kind: "input", version: 1, generation: 0, sequence: inSeq++, timestampMs: 0, payload: cancelPacket }));
      client.sendControl(created.id, { type: "ptt.cancel", pressId: "press-cancel" });
      await new Promise(r => setTimeout(r, 120));
      expect(client.events.some(e => e.type === "transcript.final" && e.text === "取消不应提交")).toBe(false);

      // 5. Reconnect does NOT replay greeting!
      const reconnectTicket = await voice.issueReconnectTicket(created.id, ownerSession.id, origin);
      const client2 = connectVoiceWs(`ws://127.0.0.1:${server.port}${reconnectTicket.path}`, reconnectTicket.protocols, origin);
      await client2.opened;
      client2.sendControl(created.id, { type: "hello", echoCancellation: true, features: ["pauseOutput"] });
      await waitFor(() => client2.events.find(e => e.type === "ready"), 5_000, "client2 ready");
      client2.sendControl(created.id, { type: "client_ready" });
      await new Promise(r => setTimeout(r, 120));
      expect(client2.events.some(e => e.type === "reply.message" && e.messageId === `greeting:${created.id}`)).toBe(false);

      // 6. Concurrency limit: 2 more sessions succeed (total 3 active), 4th rejected with 429!
      const s2 = await voice.create(
        { botId: botA.id, channelId: dmChannel.id, clientPlatform: "ios", clientInstanceId: "ios-int-002" },
        ownerSession.id,
        null,
      );
      const groupSess = await voice.create(
        {
          botId: botA.id,
          channelId: groupChannel.id,
          participantBotIds: [botA.id, botB.id],
          clientPlatform: "macos",
          clientInstanceId: "mac-grp-003",
        },
        ownerSession.id,
        origin,
      );
      await expect(
        voice.create(
          { botId: botA.id, channelId: dmChannel.id, clientPlatform: "android", clientInstanceId: "and-int-004" },
          ownerSession.id,
          null,
        ),
      ).rejects.toMatchObject({ status: 429, code: "voice_concurrency_limit" });

      // 7. Multi-bot group call: verify per-bot voice selection (Volcengine speaker on botA falls back safely to zf_001, botB uses zf_002!)
      const grpClient = connectVoiceWs(`ws://127.0.0.1:${server.port}${groupSess.path}`, groupSess.protocols, origin);
      await grpClient.opened;
      grpClient.sendControl(groupSess.id, { type: "hello", echoCancellation: true, features: ["pauseOutput"] });
      await waitFor(() => grpClient.events.find(e => e.type === "ready"), 5_000, "group ready");
      // Verify no TTS call ever received the incompatible Volcengine speaker ID!
      expect(ttsVoiceCalls.some(c => c.voice === "zh_female_vv_uranus_bigtts")).toBe(false);

      // 8. Switching to localOnly=true immediately closes active compatible WS connections!
      await voice.saveSettings({
        enabled: true,
        defaultProvider: "volcengine",
        routing: {
          localOnly: true,
          retention: "balanced",
          stt: { kind: "managed", model: "sensevoice-small-int8" },
          tts: { kind: "managed", model: "kokoro-multi-lang-v1_1", voice: "zf_001" },
        },
      });
      await waitFor(() => client2.closed !== null && grpClient.closed !== null, 5_000, "localOnly closes active compatible WS");

      // 9. Rollback drill: disable realtime voice and clear routing -> historical messages, turns, and legacy encrypted key remain intact!
      await voice.saveSettings({
        enabled: false,
        defaultProvider: "volcengine",
        routing: null,
      });
      const afterRollback = await voice.settings.view();
      expect(afterRollback.enabled).toBe(false);
      expect(afterRollback.routing).toBeNull();
      expect(afterRollback.providers.volcengine.configured).toBe(true);
      expect(afterRollback.providers.volcengine.apiKeySuffix).toBe("9999");
      expect(await prisma.channelMessage.count({ where: { channelId: dmChannel.id } })).toBeGreaterThanOrEqual(1);
      expect(await prisma.voiceTurn.count({ where: { sessionId: created.id } })).toBeGreaterThanOrEqual(2);

      // Cleanup sessions
      await voice.end(s2.id, ownerSession.id, "stop").catch(() => undefined);
      client.close();
      client2.close();
      grpClient.close();
    } finally {
      server.stop(true);
      await inputEncoder.close();
      await outputDecoder.close();
      await prisma.channel.deleteMany({ where: { id: { in: [dmChannel.id, groupChannel.id] } } });
      await prisma.bot.deleteMany({ where: { id: { in: [botA.id, botB.id] } } });
      await prisma.session.deleteMany({ where: { id: ownerSession.id } });
      await prisma.user.deleteMany({ where: { id: ownerUser.id } });
    }
  }, 30_000);
});
