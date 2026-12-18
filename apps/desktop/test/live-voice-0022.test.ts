import { describe, expect, test } from "bun:test";
import {
  encodeVoiceFrame,
  VOICE_OUTPUT_SAMPLE_RATE,
  type VoiceSessionTicketView,
  type VoiceSettingsView,
} from "@outcomego/contracts/voice";
import {
  assessMicrophoneCapability,
  formatVoiceMicrophoneError,
  PlaybackOutputScheduler,
  type PlaybackBackend,
  type PlaybackSourceHandle,
} from "../src/renderer/lib/live-voice-audio";
import {
  buildHelloPayload,
  canOfferVoiceScreen,
  CLIENT_VOICE_FEATURES,
  LiveVoiceTransport,
  parseReadyNegotiation,
  PttController,
} from "../src/renderer/lib/live-voice-transport";
import {
  buildVoiceSettingsPayload,
  draftFromVoiceSettingsView,
  getVoiceSettingsUiCapabilities,
  localVoiceTasks,
  selectVoiceProvider,
  voiceProviderChoice,
} from "../src/renderer/components/outcomego/settings/realtime-voice";
import {
  DEEPGRAM_VOICES,
  GEMINI_VOICES,
  MANAGED_KOKORO_VOICES,
  resolveBotVoicePickerState,
} from "../src/renderer/components/outcomego/settings/volcengine-voice-select";
import { defaultVoiceLabel, voiceName, voiceOptionLabel, volcengineVoiceLabel } from "../src/renderer/lib/voice-labels";
import { VOLCENGINE_VOICES } from "../src/renderer/lib/volcengine-voices";
import {
  classifyVoiceServerError,
  formatVoiceScreenErrorNotice,
  isStaleVoiceGeneration,
} from "../src/renderer/hooks/use-live-voice";

const sampleTicket = (): VoiceSessionTicketView => ({
  id: "sess-0022",
  botId: "bot-1",
  conversationId: "conv-1",
  channelId: "chan-1",
  clientPlatform: "macos",
  provider: "volcengine",
  status: "created",
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  createdAt: new Date().toISOString(),
  input: { codec: "opus", sampleRate: 48_000, channels: 1, frameMs: 20, maxFrameBytes: 1500 },
  output: { codec: "opus", sampleRate: 24_000, channels: 1, frameMs: 20, maxFrameBytes: 1500 },
  limits: { maxSessionMs: 1_800_000, maxTurnMs: 60_000 },
  path: "/api/v0/voice/sessions/sess-0022/stream",
  protocols: ["outcomego-voice.v1", "ticket-abc"],
});

const baseSettingsView = (overrides: Partial<VoiceSettingsView> = {}): VoiceSettingsView => ({
  enabled: true,
  defaultProvider: "volcengine",
  providers: {
    volcengine: {
      configured: true,
      stt: true,
      tts: true,
      baseUrl: "https://openspeech.bytedance.com",
      sttUrl: null,
      ttsUrl: null,
      sttResourceId: "volc.seedasr.sauc.duration",
      ttsResourceId: "seed-tts-2.0",
      apiKeySuffix: "1234",
    },
    deepgram: {
      configured: false,
      stt: false,
      tts: false,
      baseUrl: "https://api.deepgram.com",
      apiKeySuffix: null,
    },
  },
  sttModel: "",
  ttsModel: "",
  voice: "",
  language: "zh-CN",
  narrationModel: "",
  ...overrides,
});

class FakeWebSocket {
  static OPEN = 1;
  readyState = 1;
  binaryType = "arraybuffer";
  sent: Array<string | Uint8Array> = [];
  onopen: (() => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;

  send(data: string | Uint8Array): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  emitControl(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }

  emitBinary(bytes: Uint8Array): void {
    this.onmessage?.({
      data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    } as MessageEvent);
  }
}

describe("Spec 002.2 protocol negotiation and transport", () => {
  test("legacy hello omits features and inputMode when capabilities are absent", () => {
    const legacy = buildHelloPayload(true);
    expect(legacy).toEqual({ type: "hello", echoCancellation: true });
    expect("features" in legacy).toBe(false);
    expect("inputMode" in legacy).toBe(false);
  });

  test("002.2 hello sends client features and inputMode when server advertises capabilities", () => {
    const payload = buildHelloPayload(false, {
      capabilities: {
        splitSpeech: true,
        pauseOutput: true,
        pushToTalk: true,
        managedModels: true,
      },
      inputMode: "hold",
    });
    expect(payload).toEqual({
      type: "hello",
      echoCancellation: false,
      features: [...CLIENT_VOICE_FEATURES],
      inputMode: "hold",
    });
  });

  test("parseReadyNegotiation tracks negotiated features, VAD mode, fallback reason, and inputMode", () => {
    const negotiated = parseReadyNegotiation({
      type: "ready",
      version: 1,
      sessionId: "sess-0022",
      sequence: 0,
      input: sampleTicket().input,
      output: sampleTicket().output,
      echoCancellation: true,
      features: ["splitSpeech", "pauseOutput", "pushToTalk", "unknownFuture"],
      inputMode: "hold",
      vadMode: "energy",
      vadFallbackReason: "silero_model_missing",
    });
    expect(negotiated).toEqual({
      features: ["splitSpeech", "pauseOutput", "pushToTalk"],
      inputMode: "hold",
      vadMode: "energy",
      vadFallbackReason: "silero_model_missing",
    });

    const withoutPtt = parseReadyNegotiation({
      type: "ready",
      version: 1,
      sessionId: "sess-0022",
      sequence: 0,
      input: sampleTicket().input,
      output: sampleTicket().output,
      echoCancellation: true,
      features: ["splitSpeech"],
      inputMode: "hold",
    });
    expect(withoutPtt.inputMode).toBe("open");
  });

  test("transport sends PTT/mode controls and discards frames at or below stoppedGeneration", async () => {
    const socket = new FakeWebSocket();
    const receivedAudio: Uint8Array[] = [];
    const transport = new LiveVoiceTransport(sampleTicket(), {
      createSocket: () => {
        queueMicrotask(() => socket.onopen?.());
        return socket as unknown as WebSocket;
      },
      onAudio: (bytes) => receivedAudio.push(bytes),
    });

    await transport.connect();
    transport.hello(true, {
      capabilities: { splitSpeech: true, pauseOutput: true, pushToTalk: true, managedModels: true },
      inputMode: "hold",
    });
    transport.setInputMode("hold");
    transport.pttStart("ptt-1");
    transport.pttEnd("ptt-1");
    transport.pttCancel("ptt-2");

    const parsedSent = socket.sent.map((entry) => JSON.parse(entry as string));
    expect(parsedSent.map((m) => m.type)).toEqual([
      "hello",
      "input.mode",
      "ptt.start",
      "ptt.end",
      "ptt.cancel",
    ]);
    expect(parsedSent[0].features).toEqual([...CLIENT_VOICE_FEATURES]);
    expect(parsedSent[0].inputMode).toBe("hold");
    expect(parsedSent[2].pressId).toBe("ptt-1");

    socket.emitControl({
      type: "ready",
      version: 1,
      sessionId: "sess-0022",
      sequence: 1,
      input: sampleTicket().input,
      output: sampleTicket().output,
      echoCancellation: true,
      features: ["pauseOutput", "pushToTalk"],
      inputMode: "hold",
      vadMode: "silero",
    });
    expect(transport.negotiatedState?.inputMode).toBe("hold");
    expect(transport.negotiatedState?.vadMode).toBe("silero");

    socket.emitControl({
      type: "input.mode_ack",
      version: 1,
      sessionId: "sess-0022",
      sequence: 2,
      mode: "open",
      accepted: true,
    });
    expect(transport.negotiatedState?.inputMode).toBe("open");

    socket.emitControl({
      type: "barge_in",
      version: 1,
      sessionId: "sess-0022",
      sequence: 3,
      turnId: "t-1",
      generation: 2,
    });

    const oldFrame = encodeVoiceFrame({
      kind: "output",
      version: 1,
      generation: 2,
      sequence: 1,
      timestampMs: 20,
      payload: new Uint8Array([1, 2, 3]),
    });
    const nextFrame = encodeVoiceFrame({
      kind: "output",
      version: 1,
      generation: 3,
      sequence: 0,
      timestampMs: 0,
      payload: new Uint8Array([4, 5, 6]),
    });
    socket.emitBinary(oldFrame);
    socket.emitBinary(nextFrame);
    expect(receivedAudio).toHaveLength(1);
    expect(new DataView(receivedAudio[0]!.buffer).getUint32(4)).toBe(3);
  });
});

describe("Spec 002.2 PlaybackOutputScheduler hold/resume cursor preservation", () => {
  function createFakeBackend() {
    let clock = 0;
    const scheduled: Array<{
      samples: Float32Array;
      startAt: number;
      endAt: number;
      stoppedAt: number | null;
      onEnded: (() => void) | null;
    }> = [];

    const backend: PlaybackBackend = {
      currentTime: () => clock,
      schedule: (samples, startAt, onEnded): PlaybackSourceHandle => {
        const entry: (typeof scheduled)[number] = {
          samples,
          startAt,
          endAt: startAt + samples.length / VOICE_OUTPUT_SAMPLE_RATE,
          stoppedAt: null,
          onEnded,
        };
        scheduled.push(entry);
        return {
          stop: (when) => {
            entry.stoppedAt = when;
          },
          clearOnEnded: () => {
            entry.onEnded = null;
          },
        };
      },
    };

    const advanceTo = (nextTime: number) => {
      clock = nextTime;
      for (const entry of scheduled) {
        if (entry.stoppedAt === null && entry.onEnded && entry.endAt <= clock) {
          const cb = entry.onEnded;
          entry.onEnded = null;
          cb();
        }
      }
    };

    return { backend, scheduled, advanceTo, setClock: (t: number) => (clock = t) };
  }

  const taggedFrame = (tag: number, length = 480) => {
    const samples = new Float32Array(length);
    for (let i = 0; i < length; i += 1) samples[i] = tag + i / 1000;
    return samples;
  };

  test("hold preserves unplayed tail and queued frames, and resume continues without replaying", () => {
    const fake = createFakeBackend();
    const acks: Array<{ generation: number; sequence: number }> = [];
    const scheduler = new PlaybackOutputScheduler(fake.backend, {
      onPlaybackAck: (generation, sequence) => acks.push({ generation, sequence }),
    });

    // Each 480-sample frame at 24 kHz is 0.02 s.
    // F0: 0.02..0.04, F1: 0.04..0.06, F2: 0.06..0.08, F3: 0.08..0.10
    scheduler.enqueueFrame(1, 0, taggedFrame(10));
    scheduler.enqueueFrame(1, 1, taggedFrame(20));
    scheduler.enqueueFrame(1, 2, taggedFrame(30));
    scheduler.enqueueFrame(1, 3, taggedFrame(40));

    // Advance to 0.05s: F0 finished (acked), F1 is halfway played (240 samples played, 240 remaining).
    fake.advanceTo(0.05);
    expect(acks).toEqual([{ generation: 1, sequence: 0 }]);

    expect(scheduler.hold(1)).toBe(true);
    expect(scheduler.isHeld).toBe(true);
    expect(scheduler.scheduledCount).toBe(0);
    // Unplayed tail of F1 + F2 + F3 preserved; no false acks emitted on hold.
    expect(scheduler.heldCount).toBe(3);
    expect(acks).toEqual([{ generation: 1, sequence: 0 }]);

    // Frame F4 arrives while held — queued without playing.
    scheduler.enqueueFrame(1, 4, taggedFrame(50));
    expect(scheduler.heldCount).toBe(4);
    expect(scheduler.scheduledCount).toBe(0);

    // Advance clock while held (noise check takes 0.4s), then resume generation 1.
    fake.setClock(0.45);
    const beforeResumeCount = fake.scheduled.length;
    expect(scheduler.resume(1)).toBe(true);
    expect(scheduler.isHeld).toBe(false);
    expect(scheduler.heldCount).toBe(0);
    expect(scheduler.scheduledCount).toBe(4);

    const resumed = fake.scheduled.slice(beforeResumeCount);
    expect(resumed).toHaveLength(4);
    // First resumed chunk is the exact unplayed second half of F1 (240 samples starting at index 240).
    expect(resumed[0]!.samples.length).toBe(240);
    expect(resumed[0]!.samples[0]).toBeCloseTo(20 + 240 / 1000, 5);
    // Next chunks are F2, F3, F4 in full and in order.
    expect(resumed[1]!.samples.length).toBe(480);
    expect(resumed[1]!.samples[0]).toBeCloseTo(30, 5);
    expect(resumed[2]!.samples[0]).toBeCloseTo(40, 5);
    expect(resumed[3]!.samples[0]).toBeCloseTo(50, 5);
    // Starts cleanly at clock + 0.02 lead and chains without overlap.
    expect(resumed[0]!.startAt).toBeCloseTo(0.47, 5);
    expect(resumed[1]!.startAt).toBeCloseTo(0.48, 5);

    fake.advanceTo(1.0);
    expect(acks.map((a) => a.sequence)).toEqual([0, 1, 2, 3, 4]);
    scheduler.close();
  });

  test("stop after hold discards held frames, blocks late resume, and rejects <= stoppedGeneration", () => {
    const fake = createFakeBackend();
    const acks: Array<{ generation: number; sequence: number }> = [];
    const scheduler = new PlaybackOutputScheduler(fake.backend, {
      onPlaybackAck: (generation, sequence) => acks.push({ generation, sequence }),
    });

    scheduler.enqueueFrame(2, 0, taggedFrame(1));
    scheduler.enqueueFrame(2, 1, taggedFrame(2));
    expect(scheduler.hold(2)).toBe(true);
    expect(scheduler.heldCount).toBe(2);

    // Confirmed barge-in stops generation 2.
    scheduler.stop(2);
    expect(scheduler.isHeld).toBe(false);
    expect(scheduler.heldCount).toBe(0);
    expect(scheduler.stoppedGeneration).toBe(2);

    // Late output.resume(2) must be ignored.
    expect(scheduler.resume(2)).toBe(false);
    // Late frames for generation <= 2 must be discarded.
    scheduler.enqueueFrame(1, 9, taggedFrame(9));
    scheduler.enqueueFrame(2, 2, taggedFrame(3));
    expect(scheduler.scheduledCount).toBe(0);

    // Generation 3 plays normally.
    scheduler.enqueueFrame(3, 0, taggedFrame(7));
    expect(scheduler.scheduledCount).toBe(1);
    scheduler.close();
  });
});

describe("Spec 002.2 PttController deduplication and blur cancel", () => {
  test("guards duplicate press/release, generates unique pressIds, and gates uplink frames", () => {
    let seq = 0;
    const ptt = new PttController(() => `id${++seq}`);
    ptt.configure({ negotiated: true, inputMode: "hold" });

    // Idle in hold mode must never send uplink frames.
    expect(ptt.shouldSendUplinkFrame(false)).toBe(false);

    const first = ptt.startPress();
    expect(first).toBe("ptt-1-id1");
    expect(ptt.shouldSendUplinkFrame(false)).toBe(true);
    expect(ptt.shouldSendUplinkFrame(true)).toBe(false);

    // Duplicate press while active is ignored.
    expect(ptt.startPress()).toBeNull();

    // Release emits pressId once and immediately closes uplink gate.
    expect(ptt.endPress()).toBe("ptt-1-id1");
    expect(ptt.shouldSendUplinkFrame(false)).toBe(false);
    expect(ptt.endPress()).toBeNull();

    // Subsequent press gets a fresh unique pressId.
    const second = ptt.startPress();
    expect(second).toBe("ptt-2-id2");
    expect(second).not.toBe(first);

    // Cancel discards without allowing a duplicate end.
    expect(ptt.cancelPress()).toBe("ptt-2-id2");
    expect(ptt.endPress()).toBeNull();
    expect(ptt.cancelPress()).toBeNull();
  });

  test("auto-cancels active press on window blur and tab visibility hidden", () => {
    let seq = 0;
    const ptt = new PttController(() => `id${++seq}`);
    ptt.configure({ negotiated: true, inputMode: "hold" });

    const p1 = ptt.startPress();
    expect(p1).toBe("ptt-1-id1");
    expect(ptt.handleWindowBlur()).toBe("ptt-1-id1");
    expect(ptt.getSnapshot().pressing).toBe(false);
    expect(ptt.shouldSendUplinkFrame(false)).toBe(false);

    const p2 = ptt.startPress();
    expect(p2).toBe("ptt-2-id2");
    expect(ptt.handleVisibilityChange(false)).toBeNull();
    expect(ptt.getSnapshot().pressing).toBe(true);
    expect(ptt.handleVisibilityChange(true)).toBe("ptt-2-id2");
    expect(ptt.getSnapshot().pressing).toBe(false);
  });

  test("stays in open-mic mode when server did not negotiate pushToTalk", () => {
    const ptt = new PttController();
    ptt.configure({ negotiated: false, inputMode: "hold" });
    expect(ptt.getSnapshot().inputMode).toBe("open");
    expect(ptt.startPress()).toBeNull();
    expect(ptt.shouldSendUplinkFrame(false)).toBe(true);
  });
});

describe("Spec 002.2 Hosted Web secure context and microphone helpers", () => {
  test("detects insecure context, unsupported browser, and available microphone purely from browser capabilities", () => {
    const insecure = assessMicrophoneCapability({ isSecureContext: false, hasGetUserMedia: false });
    expect(insecure.status).toBe("insecure_context");
    expect(insecure.canCapture).toBe(false);
    expect(formatVoiceMicrophoneError(null, insecure)).toContain("HTTPS");

    const unsupported = assessMicrophoneCapability({ isSecureContext: true, hasGetUserMedia: false });
    expect(unsupported.status).toBe("unsupported");
    expect(unsupported.canCapture).toBe(false);

    const ok = assessMicrophoneCapability({ isSecureContext: true, hasGetUserMedia: true });
    expect(ok.status).toBe("available");
    expect(ok.canCapture).toBe(true);

    const deniedError = new Error("Permission denied");
    deniedError.name = "NotAllowedError";
    const guidance = formatVoiceMicrophoneError(deniedError, ok);
    expect(guidance).toContain("permission");
    expect(guidance).toContain("Text chat");
  });
});

describe("Spec 002.2 enterprise hiding and legacy server payload compatibility", () => {
  test("enterprise workspace hides all model, provider, endpoint, key, voice, preview, local model, and narration controls", () => {
    const enterpriseView = baseSettingsView({
      workspaceScope: "enterprise",
      capabilities: {
        splitSpeech: false,
        pauseOutput: true,
        pushToTalk: true,
        managedModels: false,
      },
    });
    const ui = getVoiceSettingsUiCapabilities(enterpriseView);
    expect(ui.isEnterprise).toBe(true);
    expect(ui.showEnterpriseNotice).toBe(true);
    expect(ui.showModelControls).toBe(false);
    expect(ui.showProviderAndCredentials).toBe(false);
    expect(ui.showNarrationModel).toBe(false);
    expect(ui.showRouting).toBe(false);
    expect(ui.showInteraction).toBe(false);
    expect(ui.showChecksAndPreview).toBe(false);
    expect(ui.showLocalModels).toBe(false);
  });

  test("legacy server without capabilities hides 002.2 sections and emits legacy-only PUT payload", () => {
    const legacyView = baseSettingsView({ capabilities: undefined });
    const ui = getVoiceSettingsUiCapabilities(legacyView);
    expect(ui.isLegacyServer).toBe(true);
    expect(ui.showRouting).toBe(false);
    expect(ui.showInteraction).toBe(false);
    expect(ui.showChecksAndPreview).toBe(false);
    expect(ui.showLocalModels).toBe(false);

    const draft = draftFromVoiceSettingsView(legacyView);
    draft.sttModel = "bigmodel";
    const payload = buildVoiceSettingsPayload(legacyView, draft, {
      removeVolcengineKey: false,
      removeDeepgramKey: false,
      removeSttCompatibleKey: false,
      removeTtsCompatibleKey: false,
    });
    expect("routing" in payload).toBe(false);
    expect("interaction" in payload).toBe(false);
    expect(payload.sttModel).toBe("bigmodel");
  });

  test("voice notes opt into shared STT without enabling calls or resending the saved key", () => {
    const capabilities = { splitSpeech: true, pauseOutput: true, pushToTalk: true, managedModels: true };
    const view = baseSettingsView({
      enabled: false,
      capabilities: { ...capabilities, voiceTranscription: true },
    });
    const removals = {
      removeVolcengineKey: false,
      removeDeepgramKey: false,
      removeSttCompatibleKey: false,
      removeTtsCompatibleKey: false,
    };
    const draft = draftFromVoiceSettingsView(view);
    expect(buildVoiceSettingsPayload(view, draft, removals).routing).not.toHaveProperty("transcribeNotes");
    draft.transcribeNotes = true;
    const payload = buildVoiceSettingsPayload(view, draft, removals);
    expect(payload.enabled).toBe(false);
    expect(payload.routing?.transcribeNotes).toBe(true);
    expect(payload.routing?.stt.kind).toBe("volcengine");
    expect(payload).not.toHaveProperty("volcengineApiKey");
    expect(buildVoiceSettingsPayload({ ...view, capabilities }, draft, removals).routing)
      .not.toHaveProperty("transcribeNotes");
    const saved = baseSettingsView({
      ...view,
      routing: {
        transcribeNotes: true, localOnly: false, retention: "balanced",
        stt: { kind: "volcengine", baseUrl: null, model: "bigmodel", language: "zh-CN" },
        tts: { kind: "volcengine", baseUrl: null, model: "", language: "zh-CN" },
      },
    });
    const reopened = draftFromVoiceSettingsView(saved);
    expect(reopened.transcribeNotes).toBe(true);
    reopened.transcribeNotes = false;
    expect(buildVoiceSettingsPayload(saved, reopened, removals).routing?.transcribeNotes).toBe(false);
  });

  test("Gemini Live Voice selects both models, shares one key and supports transcription without calls", () => {
    const view = baseSettingsView({
      enabled: false,
      capabilities: { splitSpeech: true, pauseOutput: true, pushToTalk: true, managedModels: true, voiceTranscription: true },
    });
    view.providers.gemini = { configured: false, stt: false, tts: false, baseUrl: null };
    const draft = selectVoiceProvider(draftFromVoiceSettingsView(view), "gemini");
    expect(voiceProviderChoice(draft)).toBe("gemini");
    const removals = {
      removeVolcengineKey: false, removeDeepgramKey: false,
      removeSttCompatibleKey: false, removeTtsCompatibleKey: false,
    };
    expect(buildVoiceSettingsPayload(view, draft, removals)).not.toHaveProperty("geminiApiKey");
    draft.realtimeMode = "live";
    draft.geminiApiKey = " example-key ";
    draft.transcribeNotes = true;
    const payload = buildVoiceSettingsPayload(view, draft, removals);
    expect(payload.enabled).toBe(false);
    expect(payload.realtimeMode).toBe("live");
    draft.realtimeMode = "cascaded";
    expect(buildVoiceSettingsPayload(view, draft, removals).realtimeMode).toBe("cascaded");
    draft.realtimeMode = "live";
    expect(payload.geminiApiKey).toBe("example-key");
    expect(payload.routing?.transcribeNotes).toBe(true);
    expect(payload.routing?.stt).toEqual({ kind: "gemini", model: "gemini-transcribe-live-1", language: "" });
    expect(payload.routing?.tts).toEqual({ kind: "gemini", model: "gemini-3.8-flash-tts", voice: "Kore", language: "" });
    expect(buildVoiceSettingsPayload(view, draft, { ...removals, removeGeminiKey: true }).geminiApiKey).toBeNull();
    expect(selectVoiceProvider(draft, "deepgram").ttsStageVoice).toBe("aura-2-thalia-en");
  });

  test("one online choice sets both routes and replaces incompatible cloud defaults", () => {
    const view = baseSettingsView({
      capabilities: { splitSpeech: true, pauseOutput: true, pushToTalk: true, managedModels: true },
    });
    const removals = {
      removeVolcengineKey: false,
      removeDeepgramKey: false,
      removeSttCompatibleKey: false,
      removeTtsCompatibleKey: false,
    };
    const draft = draftFromVoiceSettingsView(view);
    expect(voiceProviderChoice(draft)).toBe("volcengine");
    const deepgram = selectVoiceProvider(draft, "deepgram");
    expect(voiceProviderChoice(deepgram)).toBe("deepgram");
    deepgram.deepgramApiKey = "new-key";
    const payload = buildVoiceSettingsPayload(view, deepgram, removals);
    expect(payload.defaultProvider).toBe("deepgram");
    expect(payload.deepgramApiKey).toBe("new-key");
    expect(payload.routing?.stt).toEqual({ kind: "deepgram", model: "nova-3", language: "en-US" });
    expect(payload.routing?.tts).toEqual({
      kind: "deepgram",
      model: "aura-2-thalia-en",
      language: "en-US",
      voice: "aura-2-thalia-en",
    });

    const old = { ...view, defaultProvider: "deepgram" as const, ttsModel: "aura-2-thalia-en" };
    const volcengine = selectVoiceProvider(draftFromVoiceSettingsView(old), "volcengine");
    const switched = buildVoiceSettingsPayload(old, volcengine, removals);
    expect(switched.ttsModel).toBe("");
    expect(switched.routing?.tts.kind).toBe("volcengine");
    expect(switched.routing?.tts.language).toBe("zh-CN");
    expect(switched.routing?.stt.model).toBe("bigmodel");
  });

  test("local presets retain separate model controls and respect the local-only lock", () => {
    const draft = selectVoiceProvider(draftFromVoiceSettingsView(baseSettingsView()), "managed");
    expect(voiceProviderChoice(draft)).toBe("managed");
    expect(draft.sttStageModel).toBe("sensevoice-small-int8");
    expect(draft.ttsStageModel).toBe("kokoro-multi-lang-v1_1");
    expect(draft.ttsStageVoice).toBe("zf_001");
    const mixed = selectVoiceProvider(draft, "deepgram", "stt");
    expect(voiceProviderChoice(mixed)).toBe("custom");
    expect(mixed.ttsStageModel).toBe(draft.ttsStageModel);
    expect(voiceProviderChoice(selectVoiceProvider(draft, "compatible"))).toBe("custom");
    draft.localOnly = true;
    expect(selectVoiceProvider(draft, "volcengine")).toBe(draft);
  });

  test("local model controls follow the selected providers before saving", () => {
    const view = baseSettingsView({
      capabilities: { splitSpeech: true, pauseOutput: true, pushToTalk: true, managedModels: true },
    });
    const ui = getVoiceSettingsUiCapabilities(view);
    const draft = draftFromVoiceSettingsView(view);
    draft.vad = "energy";
    expect(localVoiceTasks(ui, draft)).toEqual([]);
    draft.sttKind = "managed";
    expect(localVoiceTasks(ui, draft)).toEqual(["stt"]);
    draft.ttsKind = "managed";
    expect(localVoiceTasks(ui, draft)).toEqual(["stt", "tts"]);
    expect(localVoiceTasks(getVoiceSettingsUiCapabilities(view, "enterprise"), draft)).toEqual([]);
    expect(localVoiceTasks(getVoiceSettingsUiCapabilities(baseSettingsView()), draft)).toEqual([]);
    draft.sttKind = "compatible";
    expect(localVoiceTasks(ui, draft)).toEqual(["tts"]);
    draft.vad = "silero";
    expect(localVoiceTasks(ui, draft)).toEqual(["tts", "vad"]);
    draft.ttsKind = "deepgram";
    expect(localVoiceTasks(ui, draft)).toEqual([]);
  });

  test("personal 002.2 server emits valid independent routing, localOnly lock, and interaction fields", () => {
    const personalView = baseSettingsView({
      workspaceScope: "personal",
      capabilities: {
        splitSpeech: true,
        pauseOutput: true,
        pushToTalk: true,
        managedModels: true,
      },
      interaction: {
        endSilenceMs: 900,
        vad: "silero",
        allowInterrupt: true,
        recoverNoise: true,
      },
      routing: {
        localOnly: false,
        retention: "balanced",
        stt: {
          kind: "compatible",
          baseUrl: "http://asr:8000/v1",
          model: "whisper-1",
          language: "zh",
          apiKeyConfigured: true,
          apiKeySuffix: "abcd",
        },
        tts: {
          kind: "volcengine",
          baseUrl: null,
          model: "",
          voice: "zh_female_vv_uranus_bigtts",
          language: "zh-CN",
          format: "pcm",
        },
      },
    });

    const ui = getVoiceSettingsUiCapabilities(personalView);
    expect(ui.showRouting).toBe(true);
    expect(ui.showLocalModels).toBe(true);
    expect(ui.showChecksAndPreview).toBe(true);

    // Independent compatible STT + cloud TTS payload
    const draft = draftFromVoiceSettingsView(personalView);
    expect(voiceProviderChoice(draft)).toBe("custom");
    draft.endSilenceMs = "1500";
    const mixed = buildVoiceSettingsPayload(personalView, draft, {
      removeVolcengineKey: false,
      removeDeepgramKey: false,
      removeSttCompatibleKey: true,
      removeTtsCompatibleKey: false,
    });
    expect(mixed.interaction).toEqual({
      endSilenceMs: 1500,
      vad: "silero",
      allowInterrupt: true,
      recoverNoise: true,
    });
    expect(mixed.routing?.stt).toEqual({
      kind: "compatible",
      baseUrl: "http://asr:8000/v1",
      model: "whisper-1",
      language: "zh",
      apiKey: null,
    });
    expect(mixed.routing?.tts).toEqual({
      kind: "volcengine",
      model: "",
      voice: "zh_female_vv_uranus_bigtts",
      language: "zh-CN",
    });
    expect("baseUrl" in (mixed.routing?.tts ?? {})).toBe(false);

    // Local-only mode locks both sides to managed with zero baseUrl/apiKey fields.
    draft.localOnly = true;
    draft.sttStageModel = "sensevoice-small-int8";
    draft.ttsStageModel = "kokoro-multi-lang-v1_1";
    draft.ttsStageVoice = "zf_001";
    const localOnlyPayload = buildVoiceSettingsPayload(personalView, draft, {
      removeVolcengineKey: false,
      removeDeepgramKey: false,
      removeSttCompatibleKey: false,
      removeTtsCompatibleKey: false,
    });
    expect(localOnlyPayload.routing?.localOnly).toBe(true);
    expect(localOnlyPayload.routing?.stt.kind).toBe("managed");
    expect(localOnlyPayload.routing?.tts.kind).toBe("managed");
    expect("baseUrl" in (localOnlyPayload.routing?.stt ?? {})).toBe(false);
    expect("apiKey" in (localOnlyPayload.routing?.stt ?? {})).toBe(false);
    expect("baseUrl" in (localOnlyPayload.routing?.tts ?? {})).toBe(false);
    expect("apiKey" in (localOnlyPayload.routing?.tts ?? {})).toBe(false);
  });
});

describe("Spec 002.2 review fixes: recoverable errors, stale generation filtering, Kokoro catalog & bot voice picker", () => {
  test("classifies retryable and recoverable server errors without tearing down the call, and resets PTT on turn-limit/busy/stop errors", () => {
    for (const code of ["voice_stop_required", "voice_turn_busy", "voice_turn_limit"]) {
      expect(classifyVoiceServerError({ code, retryable: true })).toEqual({
        recoverable: true,
        resetPtt: true,
      });
    }
    for (const code of ["voice_stt_failed", "voice_tts_failed", "voice_format_unsupported"]) {
      expect(classifyVoiceServerError({ code, retryable: false })).toEqual({
        recoverable: true,
        resetPtt: false,
      });
    }
    expect(classifyVoiceServerError({ code: "some_retryable_notice", retryable: true })).toEqual({
      recoverable: true,
      resetPtt: false,
    });
    expect(classifyVoiceServerError({ code: "voice_codec_unavailable", retryable: false })).toEqual({
      recoverable: false,
      resetPtt: false,
    });
  });

  test("filters stale reply.message / audio.started generations <= stoppedGeneration", () => {
    expect(isStaleVoiceGeneration(0, -1)).toBe(false);
    expect(isStaleVoiceGeneration(2, 2)).toBe(true);
    expect(isStaleVoiceGeneration(1, 2)).toBe(true);
    expect(isStaleVoiceGeneration(3, 2)).toBe(false);
  });

  test("Chinese preset names cover the global and bot selectors without changing provider IDs", () => {
    for (const catalog of [GEMINI_VOICES, DEEPGRAM_VOICES, MANAGED_KOKORO_VOICES]) {
      const labels = catalog.map((voice) => voiceOptionLabel(voice, "zh-CN"));
      expect(labels.every((label) => /\p{Script=Han}/u.test(label))).toBe(true);
      expect(labels.every((label) => /男声|女声/.test(label))).toBe(true);
      expect(new Set(labels).size).toBe(catalog.length);
    }
    const kore = GEMINI_VOICES.find((voice) => voice.id === "Kore")!;
    const puck = GEMINI_VOICES.find((voice) => voice.id === "Puck")!;
    expect(voiceOptionLabel(puck, "zh-CN")).toBe("帕克 · 男声 · 轻快");
    expect(voiceName(kore, "zh-CN")).toBe("科蕾 · 女声 · 坚定有力");
    expect(defaultVoiceLabel("自动", kore, "zh-CN")).toBe("自动（科蕾 · 女声 · 坚定有力）");
    expect(defaultVoiceLabel("服务器默认", puck, "zh-CN")).toBe("服务器默认（帕克 · 男声 · 轻快）");
    expect(defaultVoiceLabel("Server default", kore, "en-US")).toBe("Server default (Kore)");
    expect(defaultVoiceLabel("服务器默认", undefined, "zh-CN")).toBe("服务器默认");
    expect(voiceOptionLabel(kore, "en-US")).toBe("Kore");
    expect(kore.id).toBe("Kore");
    expect(voiceOptionLabel(DEEPGRAM_VOICES[0]!, "en-US")).toBe("Thalia (aura-2-thalia-en)");
    expect(voiceName({ id: "zf_001", name: "Chinese Female 001" }, "zh-CN")).toBe("中文女声 001");
    expect(voiceName({ id: "custom", name: "Custom voice" }, "zh-CN")).toBe("Custom voice");
  });

  test("Volcengine displays Chinese names and gender labels in Chinese only", () => {
    const vivi = VOLCENGINE_VOICES.find((voice) => voice.id === "zh_female_vv_uranus_bigtts")!;
    expect(volcengineVoiceLabel(vivi, "zh-CN")).toBe("薇薇 2.0 · 女声");
    expect(volcengineVoiceLabel(vivi, "en-US")).toBe("Vivi 2.0 · Female");
    for (const voice of VOLCENGINE_VOICES) {
      expect(voiceName(voice, "zh-CN")).toMatch(/\p{Script=Han}/u);
      expect(volcengineVoiceLabel(voice, "zh-CN")).not.toMatch(/Male|Female/);
    }
  });

  test("MANAGED_KOKORO_VOICES matches the complete managed voice catalog including af_maple, af_sol, and bf_vale", () => {
    const ids = MANAGED_KOKORO_VOICES.map((voice) => voice.id);
    expect(ids).toEqual([
      "zf_001",
      "zf_002",
      "zf_003",
      "zf_004",
      "zm_001",
      "zm_002",
      "zm_003",
      "zm_004",
      "af_maple",
      "af_sol",
      "bf_vale",
      "af_heart",
      "af_bella",
      "am_adam",
    ]);
  });

  test("resolveBotVoicePickerState follows effective TTS route and hides bot voice in enterprise workspaces", () => {
    const enterprise = resolveBotVoicePickerState(
      baseSettingsView({ workspaceScope: "enterprise" })
    );
    expect(enterprise.hidden).toBe(true);

    const managed = resolveBotVoicePickerState(
      baseSettingsView({
        defaultProvider: "volcengine",
        effectiveRoute: {
          localOnly: true,
          stt: {
            kind: "managed",
            model: "sensevoice-small-int8",
            language: "zh",
            available: true,
            dataLocation: "local_managed",
          },
          tts: {
            kind: "managed",
            model: "kokoro-multi-lang-v1_1",
            voice: "af_maple",
            language: "en-US",
            available: true,
            dataLocation: "local_managed",
          },
        },
      })
    );
    expect(managed).toEqual({
      hidden: false,
      ttsKind: "managed",
      defaultVoiceId: "af_maple",
    });

    const compatible = resolveBotVoicePickerState(
      baseSettingsView({
        defaultProvider: "volcengine",
        routing: {
          localOnly: false,
          retention: "balanced",
          stt: { kind: "volcengine", baseUrl: null, model: "", language: "zh-CN" },
          tts: {
            kind: "compatible",
            baseUrl: "http://tts:8000/v1",
            model: "kokoro",
            voice: "custom-v1",
            language: "zh-CN",
            format: "pcm",
          },
        },
      })
    );
    expect(compatible).toEqual({
      hidden: false,
      ttsKind: "compatible",
      defaultVoiceId: "custom-v1",
    });
  });
});

test("voice screen switch requires a personal Mac, local readiness and server negotiation", async () => {
  expect(canOfferVoiceScreen("darwin", true, "mac")).toBe(false);
  expect(canOfferVoiceScreen("win32", false, "mac")).toBe(false);
  expect(canOfferVoiceScreen("darwin", false, null)).toBe(false);
  const socket = new FakeWebSocket();
  const transport = new LiveVoiceTransport(sampleTicket(), {
    createSocket: () => {
      queueMicrotask(() => socket.onopen?.());
      return socket as unknown as WebSocket;
    },
  });
  await transport.connect();
  transport.hello(true, {
    capabilities: { splitSpeech: true, pauseOutput: true, pushToTalk: true, managedModels: true },
    screenControl: canOfferVoiceScreen("darwin", false, "mac"),
  });
  expect(JSON.parse(socket.sent[0] as string).features).toContain("screenControl");
  transport.setScreenControl(true, "mac");
  expect(socket.sent).toHaveLength(1);
  transport.sendFrame(new Uint8Array([1]));
  expect(socket.sent).toHaveLength(1);
  socket.emitControl({ type: "ready", features: ["screenControl"] });
  transport.setScreenControl(true, "mac");
  expect(JSON.parse(socket.sent[1] as string)).toMatchObject({
    type: "screen_control.set", enabled: true, machineId: "mac", sessionId: "sess-0022",
  });
  transport.sendFrame(new Uint8Array([2]));
  expect(socket.sent.at(-1)).toEqual(new Uint8Array([2]));
});

test("formatVoiceScreenErrorNotice surfaces actionable notices for failure reasonCodes only", () => {
  expect(formatVoiceScreenErrorNotice(undefined)).toBeNull();
  expect(formatVoiceScreenErrorNotice("user_stopped")).toBeNull();
  expect(formatVoiceScreenErrorNotice("user_took_over")).toBeNull();
  expect(formatVoiceScreenErrorNotice("screen_failed")).toContain("screen_failed");
  expect(formatVoiceScreenErrorNotice("input_monitor_unavailable")).toContain("input_monitor_unavailable");
  expect(formatVoiceScreenErrorNotice("permission_missing")).toBeTruthy();
  expect(formatVoiceScreenErrorNotice("screen_off")).toBeTruthy();
});
