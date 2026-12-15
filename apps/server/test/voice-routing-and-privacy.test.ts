import { describe, expect, test } from "bun:test";
import { ApiError, type VoiceRouteKind } from "@outcomego/contracts";
import { VoiceProviderRegistry } from "../src/services/voice-provider-registry";
import {
  CompatibleVoiceSttFactory,
  CompatibleVoiceTtsFactory,
  StreamingTtsAudioNormalizer,
  encodePcm16Wav,
  splitTtsSentences,
  type FetchLike,
} from "../src/services/voice-providers/compatible";
import { VoiceService } from "../src/services/voice-service";
import { VoiceSettingsService, resolveVoiceForTtsRoute } from "../src/services/voice-settings";

const SECRET = "0123456789abcdef0123456789abcdef";

function createInMemoryPrisma(initialRow: Record<string, unknown> | null = null, failUpsert = false) {
  let stored = initialRow ? { ...initialRow } : null;
  let shouldFailUpsert = failUpsert;
  const sessions = new Map<string, Record<string, unknown>>();
  return {
    setFailUpsert(flag: boolean) { shouldFailUpsert = flag; },
    getStored() { return stored; },
    prisma: {
      voiceSettings: {
        findUnique: async () => stored,
        upsert: async ({ create }: { create: Record<string, unknown> }) => {
          if (shouldFailUpsert) throw new Error("Simulated DB write failure");
          stored = { ...create };
          return stored;
        },
      },
      channel: {
        findFirst: async () => ({
          id: "chan-1",
          kind: "bot_dm",
          members: [{ botId: "bot-1", ordinal: 0, bot: { id: "bot-1", status: "active", voice: "", conversation: { id: "conv-1" } } }],
        }),
      },
      voiceSession: {
        count: async () => 0,
        create: async ({ data }: { data: Record<string, unknown> }) => {
          const row = { id: crypto.randomUUID(), createdAt: new Date(), ...data };
          sessions.set(row.id as string, row);
          return row;
        },
        findUnique: async ({ where }: { where: { id: string } }) => {
          const row = sessions.get(where.id);
          return row ? { ...row, channel: { id: "chan-1", kind: "bot_dm" } } : null;
        },
        updateMany: async () => ({ count: 1 }),
      },
    } as never,
  };
}

function buildWavWithExtraChunks(sampleRate: number, channels: number, sampleFrames: number): Uint8Array {
  const dataBytes = sampleFrames * channels * 2;
  const listPayload = new TextEncoder().encode("INFOINAMtest"); // 12 bytes
  const junkPayload = new Uint8Array(5).fill(0x42); // odd size 5 -> needs 1 pad byte
  const totalSize = 4 + (8 + listPayload.byteLength) + (8 + 16) + (8 + junkPayload.byteLength + 1) + (8 + dataBytes);
  const out = new Uint8Array(8 + totalSize);
  const view = new DataView(out.buffer);
  let o = 0;
  const writeStr = (s: string) => { for (let i = 0; i < s.length; i += 1) out[o++] = s.charCodeAt(i); };
  writeStr("RIFF");
  view.setUint32(o, totalSize, true); o += 4;
  writeStr("WAVE");
  writeStr("LIST");
  view.setUint32(o, listPayload.byteLength, true); o += 4;
  out.set(listPayload, o); o += listPayload.byteLength;
  writeStr("fmt ");
  view.setUint32(o, 16, true); o += 4;
  view.setUint16(o, 1, true); o += 2;
  view.setUint16(o, channels, true); o += 2;
  view.setUint32(o, sampleRate, true); o += 4;
  view.setUint32(o, sampleRate * channels * 2, true); o += 4;
  view.setUint16(o, channels * 2, true); o += 2;
  view.setUint16(o, 16, true); o += 2;
  writeStr("JUNK");
  view.setUint32(o, junkPayload.byteLength, true); o += 4;
  out.set(junkPayload, o); o += junkPayload.byteLength + 1;
  writeStr("data");
  view.setUint32(o, dataBytes, true); o += 4;
  for (let i = 0; i < sampleFrames; i += 1) {
    const left = Math.round(Math.sin((i / sampleRate) * 440 * Math.PI * 2) * 10_000);
    const right = Math.round(Math.sin((i / sampleRate) * 440 * Math.PI * 2) * 6_000);
    view.setInt16(o, left, true); o += 2;
    if (channels === 2) {
      view.setInt16(o, right, true); o += 2;
    }
  }
  return out;
}

describe("Task 2.1 independent STT/TTS routing & compatibility (V4)", () => {
  test("all 16 (4x4) STT x TTS combinations resolve to the right factories, capabilities, and defaults", async () => {
    const db = createInMemoryPrisma();
    const settings = new VoiceSettingsService(db.prisma, { secret: () => SECRET });
    const registry = new VoiceProviderRegistry(p => settings.runtime(p));

    const kinds: VoiceRouteKind[] = ["volcengine", "deepgram", "compatible", "managed"];
    for (const sttKind of kinds) {
      for (const ttsKind of kinds) {
        await settings.save({
          enabled: true,
          defaultProvider: "volcengine",
          volcengineApiKey: "volc-secret-1234",
          deepgramApiKey: "dg-secret-5678",
          routing: {
            localOnly: false,
            retention: "balanced",
            stt: {
              kind: sttKind,
              ...(sttKind === "compatible" ? { baseUrl: "http://asr.local:8000/v1", model: "whisper-1" } : {}),
              ...(sttKind === "managed" ? { model: "sensevoice-small-int8" } : {}),
            },
            tts: {
              kind: ttsKind,
              ...(ttsKind === "compatible" ? { baseUrl: "http://tts.local:8001/v1", model: "kokoro", voice: "zf_001", format: "wav" } : {}),
              ...(ttsKind === "managed" ? { model: "kokoro-multi-lang-v1_1", voice: "zf_001" } : {}),
            },
          },
        });

        const resolved = settings.resolveEffectiveRoute();
        const sttFactory = registry.sttFactory(resolved.stt);
        const ttsFactory = registry.ttsFactory(resolved.tts);
        expect(sttFactory.kind).toBe(sttKind);
        expect(ttsFactory.kind).toBe(ttsKind);
        expect(sttFactory.capabilities.partial).toBe(sttKind === "volcengine" || sttKind === "deepgram");
        expect(ttsFactory.capabilities.warmable).toBe(ttsKind === "volcengine" || ttsKind === "deepgram");
        expect(resolved.effectiveRoute.stt.available).toBe(true);
        expect(resolved.effectiveRoute.tts.available).toBe(true);
      }
    }
  });

  test("omitted routing preserves independent config, null clears compatible keys, unknown kinds & conflicts rejected", async () => {
    const db = createInMemoryPrisma();
    const settings = new VoiceSettingsService(db.prisma, { secret: () => SECRET });

    await settings.save({
      enabled: true,
      defaultProvider: "volcengine",
      routing: {
        localOnly: false,
        retention: "resident",
        stt: { kind: "compatible", baseUrl: "http://asr.internal:8000/v1", model: "whisper", apiKey: "stt-key-9999" },
        tts: { kind: "compatible", baseUrl: "http://tts.internal:8001/v1", model: "kokoro", voice: "zf_001", apiKey: "tts-key-8888" },
      },
    });
    expect(db.getStored()!.provider).toBe("volcengine"); // legacy CHECK column preserved!
    expect(db.getStored()!.encryptedSttKey).toBeTruthy();
    expect(db.getStored()!.encryptedTtsKey).toBeTruthy();

    // Legacy PUT without routing preserves independent routing and keys
    const afterLegacy = await settings.save({
      enabled: true,
      defaultProvider: "volcengine",
    });
    expect(afterLegacy.routing?.stt.kind).toBe("compatible");
    expect(afterLegacy.routing?.stt.apiKeySuffix).toBe("9999");
    expect(afterLegacy.routing?.tts.apiKeySuffix).toBe("8888");

    // Conflicting legacy session override throws 409 voice_route_conflict
    expect(() => settings.resolveEffectiveRoute(undefined, "deepgram")).toThrow(ApiError);
    try {
      settings.resolveEffectiveRoute(undefined, "deepgram");
    } catch (error) {
      expect((error as ApiError).status).toBe(409);
      expect((error as ApiError).code).toBe("voice_route_conflict");
    }

    // Unknown route kind rejected (never falls back to volcengine)
    await expect(
      settings.save({
        enabled: false,
        defaultProvider: "volcengine",
        routing: {
          stt: { kind: "unknown_provider" as never },
          tts: { kind: "volcengine" },
        },
      }),
    ).rejects.toThrow();

    // Explicit routing: null restores legacy pairing and deletes compatible keys
    const afterClear = await settings.save({
      enabled: false,
      defaultProvider: "volcengine",
      routing: null,
    });
    expect(afterClear.routing).toBeNull();
    expect(db.getStored()!.encryptedSttKey).toBeNull();
    expect(db.getStored()!.encryptedTtsKey).toBeNull();
  });

  test("cross-provider voice safety prevents Volcengine speaker IDs from leaking to incompatible TTS", () => {
    expect(resolveVoiceForTtsRoute("zh_female_vv_uranus_bigtts", { kind: "managed", voice: "zf_001" })).toBe("zf_001");
    expect(resolveVoiceForTtsRoute("zh_female_vv_uranus_bigtts", { kind: "deepgram", voice: "aura-2-thalia-en" })).toBe("aura-2-thalia-en");
    expect(resolveVoiceForTtsRoute("zh_female_vv_uranus_bigtts", { kind: "compatible", voice: "alloy" })).toBe("alloy");
    expect(resolveVoiceForTtsRoute("aura-2-thalia-en", { kind: "volcengine", voice: "zh_female_vv_uranus_bigtts" })).toBe("zh_female_vv_uranus_bigtts");
    expect(resolveVoiceForTtsRoute("zf_002", { kind: "managed", voice: "zf_001" })).toBe("zf_002");
    expect(resolveVoiceForTtsRoute("af_maple", { kind: "managed", voice: "zf_001" })).toBe("af_maple");
    expect(resolveVoiceForTtsRoute("af_sol", { kind: "managed", voice: "zf_001" })).toBe("af_sol");
    expect(resolveVoiceForTtsRoute("bf_vale", { kind: "managed", voice: "zf_001" })).toBe("bf_vale");
  });
});

describe("Task 2.2 OpenAI-compatible STT/TTS & audio normalization (V5)", () => {
  test("batch STT uploads a single 16kHz WAV on finish, emits no fake partials, handles empty & HTTP errors", async () => {
    let calls = 0;
    let uploadedBytes = 0;
    let uploadedModel = "";
    const fetchMock: FetchLike = async (_url, init) => {
      calls += 1;
      const form = init?.body as FormData;
      uploadedModel = String(form.get("model") ?? "");
      const file = form.get("file") as Blob;
      const bytes = new Uint8Array(await file.arrayBuffer());
      uploadedBytes = bytes.byteLength;
      expect(String.fromCharCode(...bytes.slice(0, 4))).toBe("RIFF");
      expect(String.fromCharCode(...bytes.slice(8, 12))).toBe("WAVE");
      return new Response(JSON.stringify({ text: "本地识别结果" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const factory = new CompatibleVoiceSttFactory({
      kind: "compatible",
      baseUrl: "http://asr.local:8000/v1/",
      model: "sensevoice",
      fetchImpl: fetchMock,
    });
    const stt = await factory.open({ language: "zh" });
    const partials: string[] = [];
    stt.onResult(e => { if (!e.isFinal) partials.push(e.text); });
    await stt.pushPcm(new Int16Array(320).fill(500));
    await stt.pushPcm(new Int16Array(320).fill(600));
    expect(calls).toBe(0); // never uploads before finish
    const result = await stt.finish();
    expect(calls).toBe(1);
    expect(uploadedModel).toBe("sensevoice");
    expect(uploadedBytes).toBe(44 + 640 * 2);
    expect(partials).toEqual([]);
    expect(result?.text).toBe("本地识别结果");

    // 401/429/500 map to classified ApiError without echoing secrets
    for (const status of [401, 429, 500]) {
      const errFactory = new CompatibleVoiceSttFactory({
        kind: "compatible",
        baseUrl: "http://asr.local:8000/v1",
        apiKey: "super-secret-token",
        model: "whisper",
        fetchImpl: async () => new Response("secret error body", { status }),
      });
      const errStt = await errFactory.open({ language: "zh" });
      await errStt.pushPcm(new Int16Array(320));
      try {
        await errStt.finish();
        throw new Error("expected failure");
      } catch (error) {
        expect(error).toBeInstanceOf(ApiError);
        expect((error as ApiError).message).not.toContain("super-secret-token");
        expect((error as ApiError).message).not.toContain("asr.local");
      }
    }
  });

  test("streaming WAV normalizer handles 16kHz stereo + LIST/JUNK + odd-byte chunk splits -> 24kHz mono PCM16", () => {
    const wav = buildWavWithExtraChunks(16_000, 2, 1_600); // 100 ms of 16 kHz stereo
    const normalizer = new StreamingTtsAudioNormalizer("wav");
    const chunks: Uint8Array[] = [];
    // Feed in odd-sized chunks (e.g. 7 bytes at a time)
    for (let i = 0; i < wav.byteLength; i += 7) {
      const out = normalizer.push(wav.subarray(i, Math.min(i + 7, wav.byteLength)));
      if (out.byteLength > 0) chunks.push(out);
    }
    const tail = normalizer.finish();
    if (tail.byteLength > 0) chunks.push(tail);
    const totalBytes = chunks.reduce((sum, c) => sum + c.byteLength, 0);
    // 100 ms at 24 kHz mono PCM16 = 2400 samples = 4800 bytes (within 1-sample tolerance)
    expect(Math.abs(totalBytes - 4_800)).toBeLessThanOrEqual(4);
  });

  test("normalizer rejects MP3/OGG compressed responses, truncated PCM, and truncated WAV", () => {
    const mp3 = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00]);
    expect(() => new StreamingTtsAudioNormalizer("pcm").push(mp3)).toThrow(ApiError);
    const ogg = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02]);
    expect(() => new StreamingTtsAudioNormalizer("wav").push(ogg)).toThrow(ApiError);

    // Truncated odd byte in raw PCM
    const pcmNorm = new StreamingTtsAudioNormalizer("pcm");
    pcmNorm.push(new Uint8Array([1, 2, 3]));
    expect(() => pcmNorm.finish()).toThrow(ApiError);

    // Truncated WAV payload
    const fullWav = encodePcm16Wav(new Uint8Array(100), 24_000, 1);
    const wavNorm = new StreamingTtsAudioNormalizer("wav");
    wavNorm.push(fullWav.subarray(0, fullWav.byteLength - 10));
    expect(() => wavNorm.finish()).toThrow(ApiError);

    // Small 2-byte chunks of MP3/RIFF cannot bypass magic check (Review #14)
    const smallMp3 = new StreamingTtsAudioNormalizer("pcm");
    expect(smallMp3.push(new Uint8Array([0x49, 0x44])).byteLength).toBe(0);
    expect(() => smallMp3.push(new Uint8Array([0x33, 0x03, 0x00, 0x00, 0x00, 0x00]))).toThrow(ApiError);
    const smallRiff = new StreamingTtsAudioNormalizer("pcm");
    expect(smallRiff.push(new Uint8Array([0x52, 0x49])).byteLength).toBe(0);
    expect(() => smallRiff.push(new Uint8Array([0x46, 0x46, 0x24, 0x00, 0x00, 0x00]))).toThrow(ApiError);
  });

  test("sentence splitter prefers punctuation and caps segments at 160 Unicode code points", () => {
    const longSpan = "你".repeat(350);
    const parts = splitTtsSentences(`第一句。第二句！${longSpan}`);
    expect(parts[0]).toBe("第一句。");
    expect(parts[1]).toBe("第二句！");
    expect(parts.slice(2).map(s => Array.from(s).length)).toEqual([160, 160, 30]);
  });

  test("chunked TTS aborts HTTP stream on cancel and supports raw PCM odd chunks", async () => {
    let aborted = false;
    const fetchMock: FetchLike = async (_url, init) => {
      init?.signal?.addEventListener("abort", () => { aborted = true; });
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3, 4, 5])); // odd 5 bytes
          controller.enqueue(new Uint8Array([6, 7, 8, 9, 10])); // completes 10 bytes = 5 samples
        },
      });
      return new Response(stream, { status: 200, headers: { "content-type": "application/octet-stream" } });
    };
    const factory = new CompatibleVoiceTtsFactory({
      kind: "compatible",
      baseUrl: "http://tts.local:8001/v1",
      model: "kokoro",
      voice: "zf_001",
      format: "pcm",
      fetchImpl: fetchMock,
    });
    const tts = await factory.open({ language: "zh-CN", voice: "zf_001" });
    await tts.writeText("你好。");
    await tts.end();
    const iter = tts.audio[Symbol.asyncIterator]();
    const first = await iter.next();
    expect(first.done).toBe(false);
    await tts.cancel();
    expect(aborted).toBe(true);
  });
});

describe("Task 2.3 local-only privacy, credential hygiene, settings invalidation, and enterprise scope (V6)", () => {
  test("localOnly=true allows zero cloud voice requests across check, preview, and session creation", async () => {
    const db = createInMemoryPrisma();
    const outboundUrls: string[] = [];
    const fetchMock: FetchLike = async url => {
      const target = String(url);
      outboundUrls.push(target);
      if (target.endsWith("/audio/transcriptions")) {
        return new Response(JSON.stringify({ text: "" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (target.endsWith("/audio/speech")) {
        return new Response(new Uint8Array(1_920), { status: 200, headers: { "content-type": "audio/pcm" } });
      }
      return new Response("not found", { status: 404 });
    };

    const service = new VoiceService(db.prisma, {} as never, {} as never, {
      settingsOptions: { secret: () => SECRET },
      localClientOptions: { baseUrl: () => "http://voice-local:8795", token: () => "internal-token" },
      fetchImpl: fetchMock,
    });

    // Rejects localOnly with cloud/compatible stage
    await expect(
      service.saveSettings({
        enabled: true,
        defaultProvider: "volcengine",
        volcengineApiKey: "volc-key-1234",
        routing: {
          localOnly: true,
          stt: { kind: "managed", model: "sensevoice-small-int8" },
          tts: { kind: "volcengine" },
        },
      }),
    ).rejects.toThrow();

    // Valid localOnly save succeeds without any cloud key
    await service.saveSettings({
      enabled: true,
      defaultProvider: "volcengine",
      routing: {
        localOnly: true,
        retention: "balanced",
        stt: { kind: "managed", model: "sensevoice-small-int8" },
        tts: { kind: "managed", model: "kokoro-multi-lang-v1_1", voice: "zf_001" },
      },
    });

    // Legacy client attempting provider override is rejected with 409 voice_route_conflict
    await expect(
      service.create(
        { botId: "bot-1", channelId: "chan-1", clientPlatform: "macos", clientInstanceId: "client-12345678", provider: "volcengine" },
        null,
        null,
      ),
    ).rejects.toMatchObject({ status: 409, code: "voice_route_conflict" });

    // STT check, TTS check, and TTS preview ONLY hit http://voice-local:8795/v1/*
    const sttCheck = await service.check({ stage: "stt" });
    expect((sttCheck as { ok: boolean }).ok).toBe(true);
    const ttsPreview = await service.check({ stage: "tts", preview: true });
    expect(ttsPreview).toBeInstanceOf(Response);
    expect((ttsPreview as Response).headers.get("content-type")).toBe("audio/wav");

    expect(outboundUrls.length).toBeGreaterThanOrEqual(2);
    expect(outboundUrls.every(u => u.startsWith("http://voice-local:8795/"))).toBe(true);
    expect(outboundUrls).toContain("http://voice-local:8795/v1/audio/transcriptions");
    expect(outboundUrls).toContain("http://voice-local:8795/v1/audio/speech");
  });

  test("changing compatible baseUrl clears old API key and saveSettings revokes old tickets & preserves config on DB error", async () => {
    const db = createInMemoryPrisma();
    const service = new VoiceService(db.prisma, {} as never, {} as never, {
      settingsOptions: { secret: () => SECRET },
      localClientOptions: { baseUrl: () => "http://voice-local:8795" },
    });

    await service.saveSettings({
      enabled: true,
      defaultProvider: "volcengine",
      routing: {
        localOnly: false,
        stt: { kind: "compatible", baseUrl: "http://host-a:8000/v1", model: "whisper", apiKey: "secret-host-a" },
        tts: { kind: "compatible", baseUrl: "http://host-a:8000/v1", model: "kokoro", voice: "zf_001", apiKey: "secret-tts-a" },
      },
    });
    expect(service.settings.resolveEffectiveRoute().stt.apiKey).toBe("secret-host-a");

    // Create a session & obtain ticket on host-a
    const created = await service.create(
      { botId: "bot-1", channelId: "chan-1", clientPlatform: "macos", clientInstanceId: "client-12345678" },
      null,
      null,
    );

    // URL with embedded credentials or query params is rejected
    await expect(
      service.saveSettings({
        enabled: true,
        defaultProvider: "volcengine",
        routing: {
          stt: { kind: "compatible", baseUrl: "http://user:pass@host-b:8000/v1", model: "whisper" },
          tts: { kind: "compatible", baseUrl: "http://host-b:8000/v1", model: "kokoro", voice: "zf_001" },
        },
      }),
    ).rejects.toThrow();

    // Changing baseUrl without new key clears old key so secret-host-a is NEVER sent to host-b
    await service.saveSettings({
      enabled: true,
      defaultProvider: "volcengine",
      routing: {
        localOnly: false,
        stt: { kind: "compatible", baseUrl: "http://host-b:8000/v1", model: "whisper" },
        tts: { kind: "compatible", baseUrl: "http://host-b:8000/v1", model: "kokoro", voice: "zf_001" },
      },
    });
    expect(service.settings.resolveEffectiveRoute().stt.apiKey).toBe("");
    expect(service.settings.resolveEffectiveRoute().tts.apiKey).toBe("");

    // Switching to localOnly revokes old session ticket -> upgrade returns 403/409
    await service.saveSettings({
      enabled: true,
      defaultProvider: "volcengine",
      routing: {
        localOnly: true,
        stt: { kind: "managed", model: "sensevoice-small-int8" },
        tts: { kind: "managed", model: "kokoro-multi-lang-v1_1", voice: "zf_001" },
      },
    });
    const upgradeResp = await service.upgrade(
      new Request(`http://localhost/api/voice/sessions/${created.id}/stream`, {
        headers: { "sec-websocket-protocol": created.protocols.join(", ") },
      }),
      {} as never,
      created.id,
    );
    expect(upgradeResp?.status).toBe(403);

    // DB failure during save preserves previous localOnly config
    db.setFailUpsert(true);
    await expect(
      service.saveSettings({
        enabled: false,
        defaultProvider: "volcengine",
        routing: null,
      }),
    ).rejects.toThrow("Simulated DB write failure");
    expect(service.settings.resolveEffectiveRoute().localOnly).toBe(true);
  });

  test("enterprise workspace hides model settings, blocks custom saves/probes/models, and refuses unauthorized fallback", async () => {
    const db = createInMemoryPrisma();
    let authorized = true;
    const service = new VoiceService(db.prisma, {} as never, {} as never, {
      settingsOptions: {
        secret: () => SECRET,
        workspaceMode: () => "enterprise",
        enterpriseVoiceAuthorized: () => authorized,
      },
    });

    const view = await service.settings.view();
    expect(view.workspaceScope).toBe("enterprise");
    expect(view.capabilities?.managedModels).toBe(false);
    expect(view.capabilities?.splitSpeech).toBe(false);
    expect(view.routing).toBeNull();
    expect(view.narrationModel).toBe("");

    await expect(service.saveSettings({ enabled: true, defaultProvider: "volcengine" })).rejects.toMatchObject({ status: 403, code: "enterprise_model_managed_by_hub" });
    await expect(service.check({ stage: "stt" })).rejects.toMatchObject({ status: 403, code: "enterprise_model_managed_by_hub" });
    await expect(service.listLocalModels()).rejects.toMatchObject({ status: 403, code: "enterprise_model_managed_by_hub" });
    await expect(service.localModelAction({ modelId: "sensevoice-small-int8", action: "download" })).rejects.toMatchObject({ status: 403, code: "enterprise_model_managed_by_hub" });

    authorized = false;
    await expect(
      service.create({ botId: "bot-1", channelId: "chan-1", clientPlatform: "macos", clientInstanceId: "client-12345678" }, null, null),
    ).rejects.toMatchObject({ status: 403, code: "enterprise_voice_unauthorized" });
  });
});
