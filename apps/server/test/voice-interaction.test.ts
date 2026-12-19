import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VoiceMediaQueue } from "../src/services/voice-media";
import type { SttEvent, SttResult, StreamingStt } from "../src/services/voice-provider";
import { VoiceSessionConnection } from "../src/services/voice-session";
import { VoiceSettingsService } from "../src/services/voice-settings";
import { createVoiceVadEngine, type SileroWindowEvaluator } from "../src/services/voice-silero-vad";
import { VoiceTurnController } from "../src/services/voice-turn-controller";

const pcmFrame = (level: number) => new Int16Array(320).fill(level); // 20 ms at 16 kHz

class FakeStt implements StreamingStt {
  readonly frames: Int16Array[] = [];
  finishCalls = 0;
  cancelCalls = 0;
  private listener: ((e: SttEvent) => void) | null = null;
  private resolveFinishFn: ((r: SttResult | null) => void) | null = null;

  constructor(private readonly opts: { result?: SttResult | null; deferred?: boolean } = {}) {}

  emit(event: SttEvent) { this.listener?.(event); }
  resolveFinish(result: SttResult | null) { this.resolveFinishFn?.(result); }
  onResult(listener: (event: SttEvent) => void): void { this.listener = listener; }
  async pushPcm(pcm: Int16Array): Promise<void> { this.frames.push(pcm); }
  async finish(): Promise<SttResult | null> {
    this.finishCalls += 1;
    if (this.opts.deferred) {
      return new Promise(resolve => { this.resolveFinishFn = resolve; });
    }
    return this.opts.result ?? null;
  }
  async cancel(): Promise<void> { this.cancelCalls += 1; }
}

class VirtualClock {
  nowMs = 10_000;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();

  now = () => this.nowMs;

  setTimer = (fn: () => void, ms: number) => {
    const id = this.nextId++;
    this.timers.set(id, { at: this.nowMs + ms, fn });
    return id as unknown as ReturnType<typeof setTimeout>;
  };

  clearTimer = (handle: ReturnType<typeof setTimeout>) => {
    this.timers.delete(handle as unknown as number);
  };

  advance(ms: number) {
    this.nowMs += ms;
    for (const [id, entry] of [...this.timers.entries()].sort((a, b) => a[1].at - b[1].at)) {
      if (entry.at <= this.nowMs) {
        this.timers.delete(id);
        entry.fn();
      }
    }
  }
}

describe("Task 1.2 configurable pause & push-to-talk (V2)", () => {
  test("400ms speech + 700ms pause + 400ms speech splits into 2 turns at 650ms and merges into 1 turn at 1200ms", async () => {
    const run = async (endSilenceMs: number) => {
      const started: string[] = [];
      const accepted: string[] = [];
      let count = 0;
      const controller = new VoiceTurnController({
        sessionId: "sess-pause",
        vadOptions: { endSilenceMs },
        openStt: async () => new FakeStt({ result: { text: `第${++count}句` } }),
        isPlaybackActive: () => false,
        isEchoCancellationEnabled: () => true,
        onTurnStarted: id => started.push(id),
        onPartialTranscript: () => undefined,
        onFinalTranscript: () => undefined,
        onTurnDiscarded: () => undefined,
        onBargeIn: async () => undefined,
        onAcceptTranscript: async input => { accepted.push(input.text); },
        onError: () => undefined,
      });

      for (let i = 0; i < 20; i += 1) await controller.observePcm(pcmFrame(4_000)); // 400ms
      for (let i = 0; i < 35; i += 1) await controller.observePcm(pcmFrame(0));     // 700ms
      for (let i = 0; i < 20; i += 1) await controller.observePcm(pcmFrame(4_000)); // 400ms
      // Silence below 1200ms (1180ms = 59 frames) must NOT end 1200ms turn yet
      for (let i = 0; i < 59; i += 1) await controller.observePcm(pcmFrame(0));
      const stillOpenAt1180 = controller.hasActiveTurn;
      // One more frame reaches 1200ms -> ends within 1 frame!
      await controller.observePcm(pcmFrame(0));
      await controller.flush();
      return { started: started.length, accepted, stillOpenAt1180 };
    };

    const at650 = await run(650);
    expect(at650.started).toBe(2);
    expect(at650.accepted).toEqual(["第1句", "第2句"]);

    const at1200 = await run(1200);
    expect(at1200.started).toBe(1);
    expect(at1200.stillOpenAt1180).toBe(true);
    expect(at1200.accepted).toEqual(["第1句"]);
  });

  test("VoiceSettingsService validates endSilenceMs bounds (299/300/5000/5001), preserves omitted, resets null to 650", async () => {
    let stored: Record<string, unknown> | null = null;
    const prisma = {
      voiceSettings: {
        findUnique: async () => stored,
        upsert: async ({ create }: { create: Record<string, unknown> }) => {
          stored = { ...create };
          return stored;
        },
      },
    } as never;
    const service = new VoiceSettingsService(prisma, () => "0123456789abcdef0123456789abcdef");

    const base = { enabled: false, defaultProvider: "volcengine" as const };
    // Default is 650ms
    expect((await service.view()).interaction?.endSilenceMs).toBe(650);

    // Out of bounds rejected
    await expect(service.save({ ...base, interaction: { endSilenceMs: 299, vad: "energy", allowInterrupt: true, recoverNoise: true } })).rejects.toThrow();
    await expect(service.save({ ...base, interaction: { endSilenceMs: 5001, vad: "energy", allowInterrupt: true, recoverNoise: true } })).rejects.toThrow();
    await expect(service.save({ ...base, interaction: { endSilenceMs: 650.5, vad: "energy", allowInterrupt: true, recoverNoise: true } })).rejects.toThrow();

    // Valid boundary 300 and 5000 accepted
    expect((await service.save({ ...base, interaction: { endSilenceMs: 300, vad: "energy", allowInterrupt: true, recoverNoise: true } })).interaction?.endSilenceMs).toBe(300);
    expect((await service.save({ ...base, interaction: { endSilenceMs: 5000, vad: "silero", allowInterrupt: false, recoverNoise: false } })).interaction?.endSilenceMs).toBe(5000);

    // Legacy save omitting interaction preserves existing interaction settings
    const afterLegacy = await service.save(base);
    expect(afterLegacy.interaction).toEqual({ endSilenceMs: 5000, vad: "silero", allowInterrupt: false, recoverNoise: false });

    // Explicit null restores default 650ms
    const afterNull = await service.save({ ...base, interaction: null });
    expect(afterNull.interaction).toEqual({ endSilenceMs: 650, vad: "energy", allowInterrupt: true, recoverNoise: true });
  });

  test("push-to-talk submits once on release, skips preroll/silence auto-end, handles cancel/duplicates/60s cap", async () => {
    const stts: FakeStt[] = [];
    const accepted: string[] = [];
    const errors: string[] = [];
    const controller = new VoiceTurnController({
      sessionId: "sess-ptt",
      maxTurnMs: 200, // short cap to test limit cleanly
      openStt: async () => {
        const stt = new FakeStt({ result: { text: "按住说话内容" } });
        stts.push(stt);
        return stt;
      },
      isPlaybackActive: () => false,
      isEchoCancellationEnabled: () => true,
      onTurnStarted: () => undefined,
      onPartialTranscript: () => undefined,
      onFinalTranscript: () => undefined,
      onTurnDiscarded: () => undefined,
      onBargeIn: async () => undefined,
      onAcceptTranscript: async input => { accepted.push(input.text); },
      onError: code => errors.push(code),
    });

    // Feed audio before switching to hold mode to verify preroll is NOT sent on ptt.start
    for (let i = 0; i < 5; i += 1) await controller.observePcm(pcmFrame(500));
    expect(controller.setInputMode("hold")).toEqual({ accepted: true, mode: "hold" });

    // Audio while not pressed is ignored
    for (let i = 0; i < 5; i += 1) await controller.observePcm(pcmFrame(4_000));
    expect(stts).toHaveLength(0);

    // Press start + duplicate start ignored
    expect(await controller.pttStart("p-1")).toBe(true);
    expect(await controller.pttStart("p-1")).toBe(false);
    // Mode switch rejected while busy
    expect(controller.setInputMode("open")).toEqual({ accepted: false, mode: "hold", reason: "busy" });

    // Long silence inside PTT does NOT auto-end the turn
    for (let i = 0; i < 4; i += 1) await controller.observePcm(pcmFrame(0));
    expect(controller.hasActiveTurn).toBe(true);
    expect(stts[0]!.frames).toHaveLength(4); // zero preroll frames!

    // Release once; duplicate release or wrong pressId ignored
    expect(controller.pttEnd("wrong")).toBe(false);
    expect(controller.pttEnd("p-1")).toBe(true);
    expect(controller.pttEnd("p-1")).toBe(false);
    await controller.flush();
    expect(accepted).toEqual(["按住说话内容"]);

    // Cancel gesture discards without submitting
    expect(await controller.pttStart("p-2")).toBe(true);
    await controller.observePcm(pcmFrame(4_000));
    expect(await controller.pttCancel("p-2")).toBe(true);
    await controller.flush();
    expect(stts[1]!.cancelCalls).toBe(1);
    expect(accepted).toEqual(["按住说话内容"]);

    // 60s (here 200ms) cap auto-seals and emits voice_turn_limit
    expect(await controller.pttStart("p-3")).toBe(true);
    for (let i = 0; i < 10; i += 1) await controller.observePcm(pcmFrame(4_000));
    await controller.flush();
    expect(controller.hasActiveTurn).toBe(false);
    expect(errors).toEqual(["voice_turn_limit"]);
    expect(accepted).toEqual(["按住说话内容", "按住说话内容"]);
  });
});

describe("Task 1.3 candidate hold/resume, no-AEC gate, and Silero VAD v5 (V3)", () => {
  test("candidate hold resumes same generation on filler noise and stops once on meaningful partial", async () => {
    const clock = new VirtualClock();
    const queue = new VoiceMediaQueue();
    for (let i = 0; i < 60; i += 1) queue.push(new Uint8Array([i]), i * 20);
    queue.takeSendable(0); // sends 50 frames (0..49)

    const holds: Array<{ gen: number; turnId: string }> = [];
    const resumes: Array<{ gen: number; turnId: string }> = [];
    const stops: number[] = [];
    const stts: FakeStt[] = [];

    const controller = new VoiceTurnController({
      sessionId: "sess-cand",
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      supportsPauseOutput: () => true,
      recoverNoise: true,
      openStt: async () => {
        const stt = new FakeStt({ deferred: true });
        stts.push(stt);
        return stt;
      },
      isPlaybackActive: () => queue.bufferedMs > 0,
      getOutputGeneration: () => queue.currentGeneration,
      isEchoCancellationEnabled: () => true,
      onTurnStarted: () => undefined,
      onPartialTranscript: () => undefined,
      onFinalTranscript: () => undefined,
      onTurnDiscarded: () => undefined,
      onCandidateHold: (gen, turnId) => {
        queue.hold(clock.now());
        holds.push({ gen, turnId });
      },
      onCandidateResume: (gen, turnId) => {
        queue.resume(clock.now());
        resumes.push({ gen, turnId });
      },
      onBargeIn: async () => {
        const stopped = queue.currentGeneration;
        queue.stopGeneration();
        stops.push(stopped);
      },
      onAcceptTranscript: async () => undefined,
      onError: () => undefined,
    });

    // 1. Noise / cough triggers hold -> ack cannot exceed sent frames -> filler final triggers resume with zero replay
    for (let i = 0; i < 15; i += 1) await controller.observePcm(pcmFrame(4_000));
    expect(holds).toHaveLength(1);
    expect(queue.isHeld).toBe(true);
    // Out-of-bounds ack beyond sent frames (49) is clamped to 49
    queue.acknowledge(0, 999, clock.now());
    expect(queue.playbackPositionMs).toBe(50 * 20);
    expect(queue.takeSendable(queue.playbackPositionMs)).toEqual([]); // held -> nothing dispatched
    expect(queue.playbackAckStalled(clock.now() + 10_000)).toBe(false); // stall timer frozen while held

    // Silence ends noise turn -> filler "嗯" resumes same generation 0!
    for (let i = 0; i < 35; i += 1) await controller.observePcm(pcmFrame(0));
    stts[0]!.resolveFinish({ text: "嗯" });
    await controller.flush();
    expect(resumes).toHaveLength(1);
    expect(resumes[0]!.gen).toBe(0);
    expect(stops).toEqual([]);
    expect(queue.currentGeneration).toBe(0);
    expect(queue.isHeld).toBe(false);
    // Resuming sends remaining unsent frames (50..59) ONLY, never replaying 0..49
    expect(queue.takeSendable(queue.playbackPositionMs)).toHaveLength(10);

    // 2. Meaningful partial confirms barge-in ONCE with stopped old generation 0
    queue.push(new Uint8Array([99]), 2000); // keep playback active
    for (let i = 0; i < 15; i += 1) await controller.observePcm(pcmFrame(4_000));
    expect(holds).toHaveLength(2);
    stts[1]!.emit({ text: "等一下", isFinal: false });
    await Promise.resolve();
    expect(stops).toEqual([0]);
    expect(queue.currentGeneration).toBe(1);
    // Advancing past 2s must NOT trigger late resume on confirmed candidate!
    clock.advance(2_500);
    expect(resumes).toHaveLength(1);

    for (let i = 0; i < 35; i += 1) await controller.observePcm(pcmFrame(0));
    stts[1]!.resolveFinish({ text: "等一下" });
    await controller.flush();
    expect(stops).toEqual([0]); // generation stopped only once!
  });

  test("2-second hold timeout resumes playback for slow batch STT, then stops if final is meaningful on same generation", async () => {
    const clock = new VirtualClock();
    let generation = 3;
    const events: string[] = [];
    let stt!: FakeStt;

    const controller = new VoiceTurnController({
      sessionId: "sess-timeout",
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      supportsPauseOutput: () => true,
      recoverNoise: true,
      openStt: async () => {
        stt = new FakeStt({ deferred: true });
        return stt;
      },
      isPlaybackActive: () => true,
      getOutputGeneration: () => generation,
      isEchoCancellationEnabled: () => true,
      onTurnStarted: () => undefined,
      onPartialTranscript: () => undefined,
      onFinalTranscript: () => undefined,
      onTurnDiscarded: () => undefined,
      onCandidateHold: gen => events.push(`hold:${gen}`),
      onCandidateResume: gen => events.push(`resume:${gen}`),
      onBargeIn: async (_turnId, expectedGen) => {
        events.push(`stop:${expectedGen}`);
        generation += 1;
      },
      onAcceptTranscript: async () => undefined,
      onError: () => undefined,
    });

    for (let i = 0; i < 15; i += 1) await controller.observePcm(pcmFrame(4_000));
    expect(events).toEqual(["hold:3"]);

    // Before 2000ms -> still held
    clock.advance(1_999);
    expect(events).toEqual(["hold:3"]);

    // At 2000ms -> resumes generation 3, turn stays open
    clock.advance(1);
    expect(events).toEqual(["hold:3", "resume:3"]);
    expect(controller.hasActiveTurn).toBe(true);

    // Continued noise does NOT re-trigger hold on the same turn
    for (let i = 0; i < 15; i += 1) await controller.observePcm(pcmFrame(4_000));
    expect(events).toEqual(["hold:3", "resume:3"]);

    // Turn ends and batch STT returns meaningful final -> stops generation 3 once
    for (let i = 0; i < 35; i += 1) await controller.observePcm(pcmFrame(0));
    stt.resolveFinish({ text: "停一下" });
    await controller.flush();
    expect(events).toEqual(["hold:3", "resume:3", "stop:3"]);
  });

  test("legacy client without pauseOutput never receives output.hold/output.resume", async () => {
    const holds: number[] = [];
    const resumes: number[] = [];
    const stops: number[] = [];
    const controller = new VoiceTurnController({
      sessionId: "sess-legacy",
      supportsPauseOutput: () => false,
      recoverNoise: true,
      openStt: async () => new FakeStt({ result: { text: "嗯" } }),
      isPlaybackActive: () => true,
      getOutputGeneration: () => 0,
      isEchoCancellationEnabled: () => true,
      onTurnStarted: () => undefined,
      onPartialTranscript: () => undefined,
      onFinalTranscript: () => undefined,
      onTurnDiscarded: () => undefined,
      onCandidateHold: gen => holds.push(gen),
      onCandidateResume: gen => resumes.push(gen),
      onBargeIn: async () => { stops.push(0); },
      onAcceptTranscript: async () => undefined,
      onError: () => undefined,
    });

    for (let i = 0; i < 15; i += 1) await controller.observePcm(pcmFrame(4_000));
    for (let i = 0; i < 35; i += 1) await controller.observePcm(pcmFrame(0));
    await controller.flush();

    expect(holds).toEqual([]);
    expect(resumes).toEqual([]);
    expect(stops).toEqual([]);
  });

  test("hello.echoCancellation=false produces zero turn.started and zero preroll echo during playback", async () => {
    let playbackActive = true;
    const started: string[] = [];
    const stts: FakeStt[] = [];

    const controller = new VoiceTurnController({
      sessionId: "sess-no-aec",
      openStt: async () => {
        const stt = new FakeStt({ result: { text: "真实用户发言" } });
        stts.push(stt);
        return stt;
      },
      isPlaybackActive: () => playbackActive,
      isEchoCancellationEnabled: () => false,
      onTurnStarted: id => started.push(id),
      onPartialTranscript: () => undefined,
      onFinalTranscript: () => undefined,
      onTurnDiscarded: () => undefined,
      onBargeIn: async () => undefined,
      onAcceptTranscript: async () => undefined,
      onError: () => undefined,
    });

    // 1 second of loud speaker playback echo (level 9999) while AEC is false
    for (let i = 0; i < 50; i += 1) await controller.observePcm(pcmFrame(9_999));
    expect(started).toEqual([]);
    expect(stts).toEqual([]);

    // Playback stops; user speaks (level 4000). Preroll must NOT contain any 9999 echo frames!
    playbackActive = false;
    for (let i = 0; i < 15; i += 1) await controller.observePcm(pcmFrame(4_000));
    for (let i = 0; i < 35; i += 1) await controller.observePcm(pcmFrame(0));
    await controller.flush();

    expect(started).toHaveLength(1);
    expect(stts).toHaveLength(1);
    const hasEchoSample = stts[0]!.frames.some(frame => frame[0] === 9_999);
    expect(hasEchoSample).toBe(false);
  });

  test("Silero VAD v5 detects low-volume speech without RMS pre-filter and falls back cleanly on missing/corrupt model or runtime error", async () => {
    // 1. Missing model -> falls back to energy with reason
    const missing = await createVoiceVadEngine({
      mode: "silero",
      endSilenceMs: 650,
      sileroModelPath: "/nonexistent/silero_vad_v5.onnx",
    });
    expect(missing.activeMode).toBe("energy");
    expect(missing.fallbackReason).toBe("silero_model_missing");

    // 2. Corrupt checksum -> falls back to energy with reason
    const dir = mkdtempSync(join(tmpdir(), "silero-test-"));
    try {
      const fakeModel = join(dir, "silero.onnx");
      writeFileSync(fakeModel, "not-real-onnx");
      const corrupt = await createVoiceVadEngine({
        mode: "silero",
        endSilenceMs: 650,
        sileroModelPath: fakeModel,
        sileroExpectedSha256: "0".repeat(64),
      });
      expect(corrupt.activeMode).toBe("energy");
      expect(corrupt.fallbackReason).toBe("silero_model_corrupt");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // 3. Working Silero evaluator detects quiet speech (level 400 < RMS 1400) across 3 x 512-sample windows
    let callCount = 0;
    const evaluator: SileroWindowEvaluator = {
      evaluate: async window512 => {
        callCount += 1;
        const avgAbs = window512.reduce((sum, v) => sum + Math.abs(v), 0) / window512.length;
        return avgAbs > 0.005 ? 0.85 : 0.05; // level 400 / 32768 ~= 0.012 > 0.005
      },
      reset: () => undefined,
      close: async () => undefined,
    };
    const silero = await createVoiceVadEngine({
      mode: "silero",
      endSilenceMs: 128, // 4 x 32ms windows
      sileroEvaluator: evaluator,
    });
    expect(silero.activeMode).toBe("silero");
    const events: string[] = [];
    // 5 frames of 320 samples = 1600 samples = 3 x 512 windows (96ms) -> starts!
    for (let i = 0; i < 5; i += 1) {
      events.push(...(await silero.observe(pcmFrame(400), false, true)).map(e => e.type));
    }
    expect(events).toEqual(["started"]);
    // 8 frames of silence = 2560 samples = 5 x 512 windows -> ends!
    for (let i = 0; i < 8; i += 1) {
      events.push(...(await silero.observe(pcmFrame(0), false, true)).map(e => e.type));
    }
    expect(events).toEqual(["started", "ended"]);
    expect(callCount).toBeGreaterThanOrEqual(7);

    // 4. Mid-turn inference error finishes active turn and switches permanently to energy between turns
    let shouldFail = false;
    const flaky = await createVoiceVadEngine({
      mode: "silero",
      endSilenceMs: 64,
      sileroEvaluator: {
        evaluate: async () => {
          if (shouldFail) throw new Error("onnx_session_fault");
          return 0.9;
        },
        reset: () => undefined,
        close: async () => undefined,
      },
    });
    const flakyEvents: string[] = [];
    for (let i = 0; i < 5; i += 1) flakyEvents.push(...(await flaky.observe(pcmFrame(400), false, true)).map(e => e.type));
    expect(flakyEvents).toEqual(["started"]);
    shouldFail = true;
    for (let i = 0; i < 5; i += 1) flakyEvents.push(...(await flaky.observe(pcmFrame(0), false, true)).map(e => e.type));
    expect(flakyEvents).toEqual(["started", "ended"]);
    expect(flaky.activeMode).toBe("energy");
    expect(flaky.fallbackReason).toBe("onnx_session_fault");
  });

  test("VoiceSessionConnection.waitForPlayback freezes timeout while held", async () => {
    const conn = new VoiceSessionConnection({
      sessionId: "sess-hold-wait",
      onHello: async () => undefined,
      onControl: async () => undefined,
      onInputFrame: async () => undefined,
      onClose: async () => undefined,
    });
    conn.media.push(new Uint8Array([1]), 0);
    conn.media.push(new Uint8Array([2]), 20);
    conn.media.takeSendable(0);
    conn.holdOutput();

    let resolved = false;
    const waiting = conn.waitForPlayback(0, 40, 40).then(result => {
      resolved = true;
      return result;
    });
    await new Promise(r => setTimeout(r, 80));
    // Must still be waiting because output is held!
    expect(resolved).toBe(false);
    conn.resumeOutput();
    conn.acknowledgePlayback(0, 1);
    expect(await waiting).toBe(true);
  });
});
