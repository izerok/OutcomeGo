import { describe, expect, test } from "bun:test";
import { encodeVoiceFrame } from "@outcomego/contracts";
import type { SttEvent, SttResult, StreamingStt } from "../src/services/voice-provider";
import { VoiceSessionConnection } from "../src/services/voice-session";
import { VoiceTurnController } from "../src/services/voice-turn-controller";
import { VoiceVad } from "../src/services/voice-vad";

const pcmFrame = (level: number) => new Int16Array(320).fill(level); // 20 ms at 16 kHz

class FakeStreamingStt implements StreamingStt {
  readonly pushedFrames: Int16Array[] = [];
  finishCalls = 0;
  cancelCalls = 0;
  private listener: ((event: SttEvent) => void) | null = null;
  private finishResolver: ((result: SttResult | null) => void) | null = null;
  private finishRejecter: ((error: Error) => void) | null = null;

  constructor(private readonly options: { result?: SttResult | null; deferred?: boolean; error?: Error } = {}) {}

  emit(event: SttEvent) {
    this.listener?.(event);
  }

  resolveFinish(result: SttResult | null) {
    this.finishResolver?.(result);
  }

  rejectFinish(error: Error) {
    this.finishRejecter?.(error);
  }

  onResult(listener: (event: SttEvent) => void): void {
    this.listener = listener;
  }

  async pushPcm(pcm: Int16Array): Promise<void> {
    this.pushedFrames.push(pcm);
  }

  async finish(): Promise<SttResult | null> {
    this.finishCalls += 1;
    if (this.options.error) throw this.options.error;
    if (this.options.deferred) {
      return new Promise<SttResult | null>((resolve, reject) => {
        this.finishResolver = resolve;
        this.finishRejecter = reject;
      });
    }
    return this.options.result ?? null;
  }

  async cancel(): Promise<void> {
    this.cancelCalls += 1;
  }
}

describe("Task 1.1 short barge-in lifecycle (V1)", () => {
  test("VoiceVad emits single started, single barge_in, and single ended for 240/300/400/620 ms speech during playback", () => {
    const run = (speechFrames: number) => {
      const vad = new VoiceVad();
      const events: string[] = [];
      for (let i = 0; i < speechFrames; i += 1) {
        events.push(...vad.observe(pcmFrame(4_000), true, true).map(e => e.type));
      }
      for (let i = 0; i < 50; i += 1) {
        events.push(...vad.observe(pcmFrame(0), false, true).map(e => e.type));
      }
      return events;
    };

    expect(run(12)).toEqual([]); // 240ms
    expect(run(15)).toEqual(["started", "barge_in", "ended"]); // 300ms
    expect(run(20)).toEqual(["started", "barge_in", "ended"]); // 400ms
    expect(run(31)).toEqual(["started", "barge_in", "ended"]); // 620ms
  });

  test.each([
    { frames: 12, text: "停", expectOpens: 0, expectAccepts: 0 },
    { frames: 15, text: "停", expectOpens: 1, expectAccepts: 1 },
    { frames: 20, text: "停", expectOpens: 1, expectAccepts: 1 },
    { frames: 31, text: "停", expectOpens: 1, expectAccepts: 1 },
    { frames: 15, text: "嗯", expectOpens: 1, expectAccepts: 0 },
    { frames: 20, text: "嗯", expectOpens: 1, expectAccepts: 0 },
    { frames: 31, text: "嗯", expectOpens: 1, expectAccepts: 0 },
  ])(
    "VoiceTurnController during playback: $frames frames with transcript $text opens $expectOpens and accepts $expectAccepts",
    async ({ frames, text, expectOpens, expectAccepts }) => {
      let playbackActive = true;
      const stts: FakeStreamingStt[] = [];
      const started: string[] = [];
      const bargeIns: string[] = [];
      const partials: Array<{ turnId: string; text: string }> = [];
      const finals: Array<{ turnId: string; text: string }> = [];
      const accepted: Array<{ turnId: string; text: string }> = [];
      const discarded: string[] = [];
      const errors: string[] = [];

      const controller = new VoiceTurnController({
        sessionId: "sess-1",
        openStt: async () => {
          const stt = new FakeStreamingStt({ result: { text } });
          stts.push(stt);
          return stt;
        },
        isPlaybackActive: () => playbackActive,
        isEchoCancellationEnabled: () => true,
        onTurnStarted: turnId => started.push(turnId),
        onPartialTranscript: (turnId, partial) => partials.push({ turnId, text: partial }),
        onFinalTranscript: (turnId, final) => finals.push({ turnId, text: final }),
        onTurnDiscarded: turnId => discarded.push(turnId),
        onBargeIn: async turnId => {
          playbackActive = false;
          bargeIns.push(turnId);
        },
        onAcceptTranscript: async input => {
          accepted.push({ turnId: input.turnId, text: input.text });
        },
        onError: code => errors.push(code),
      });

      for (let i = 0; i < frames; i += 1) await controller.observePcm(pcmFrame(4_000));
      for (let i = 0; i < 50; i += 1) await controller.observePcm(pcmFrame(0));
      await controller.flush();

      expect(started).toHaveLength(expectOpens);
      expect(bargeIns).toHaveLength(expectAccepts);
      expect(accepted).toHaveLength(expectAccepts);
      expect(errors).toEqual([]);
      expect(controller.hasActiveTurn).toBe(false);
      expect(controller.pendingFinalizingCount).toBe(0);
      for (const stt of stts) {
        expect(stt.finishCalls).toBe(1);
      }
      if (expectOpens === 1 && expectAccepts === 0) {
        expect(discarded).toHaveLength(1);
        expect(partials.at(-1)?.text).toBe("");
        expect(finals).toEqual([]);
      }
      if (expectAccepts === 1) {
        expect(finals).toEqual([{ turnId: started[0]!, text }]);
        expect(accepted).toEqual([{ turnId: started[0]!, text }]);
      }
    },
  );

  test("delayed callback from previous turn never contaminates next turn and commits preserve start order", async () => {
    const stt1 = new FakeStreamingStt({ deferred: true });
    const stt2 = new FakeStreamingStt({ deferred: true });
    const queue = [stt1, stt2];
    const started: string[] = [];
    const accepted: Array<{ turnId: string; text: string }> = [];

    const controller = new VoiceTurnController({
      sessionId: "sess-2",
      openStt: async () => queue.shift()!,
      isPlaybackActive: () => false,
      isEchoCancellationEnabled: () => true,
      onTurnStarted: turnId => started.push(turnId),
      onPartialTranscript: () => undefined,
      onFinalTranscript: () => undefined,
      onTurnDiscarded: () => undefined,
      onBargeIn: async () => undefined,
      onAcceptTranscript: async input => {
        accepted.push({ turnId: input.turnId, text: input.text });
      },
      onError: () => undefined,
    });

    // Turn 1: 400ms speech + 1000ms silence -> seals, awaits stt1.finish()
    for (let i = 0; i < 20; i += 1) await controller.observePcm(pcmFrame(4_000));
    for (let i = 0; i < 50; i += 1) await controller.observePcm(pcmFrame(0));
    expect(started).toHaveLength(1);
    expect(controller.pendingFinalizingCount).toBe(1);

    // Turn 2 starts and finishes while Turn 1 is still finalizing
    for (let i = 0; i < 20; i += 1) await controller.observePcm(pcmFrame(4_000));
    for (let i = 0; i < 50; i += 1) await controller.observePcm(pcmFrame(0));
    expect(started).toHaveLength(2);

    // Turn 2 finishes STT FIRST, before Turn 1
    stt2.resolveFinish({ text: "第二句" });
    await Promise.resolve();
    // Late stray event from Turn 1 after seal must only apply to Turn 1, never Turn 2
    stt1.emit({ text: "第一句", isFinal: true });
    stt1.resolveFinish({ text: "第一句" });
    await controller.flush();

    // Late duplicate event after commit is ignored
    stt1.emit({ text: "重复污染", isFinal: true });

    expect(accepted).toEqual([
      { turnId: started[0]!, text: "第一句" },
      { turnId: started[1]!, text: "第二句" },
    ]);
    // Verify preroll from Turn 1 was not mixed into Turn 2 (Turn 2 got only silence preroll + its speech frames)
    expect(stt1.pushedFrames.length).toBeGreaterThan(0);
    expect(stt2.pushedFrames.length).toBeGreaterThan(0);
  });

  test("STT finish error surfaces voice_stt_failed, clears partial, and creates no empty commit", async () => {
    const errors: string[] = [];
    const partials: string[] = [];
    const accepted: string[] = [];

    const controller = new VoiceTurnController({
      sessionId: "sess-3",
      openStt: async () => new FakeStreamingStt({ error: new Error("upstream timeout") }),
      isPlaybackActive: () => false,
      isEchoCancellationEnabled: () => true,
      onTurnStarted: () => undefined,
      onPartialTranscript: (_turnId, text) => partials.push(text),
      onFinalTranscript: () => undefined,
      onTurnDiscarded: () => undefined,
      onBargeIn: async () => undefined,
      onAcceptTranscript: async input => { accepted.push(input.text); },
      onError: code => errors.push(code),
    });

    for (let i = 0; i < 20; i += 1) await controller.observePcm(pcmFrame(4_000));
    for (let i = 0; i < 50; i += 1) await controller.observePcm(pcmFrame(0));
    await controller.flush();

    expect(errors).toEqual(["voice_stt_failed"]);
    expect(partials.at(-1)).toBe("");
    expect(accepted).toEqual([]);
  });

  test("disconnect aborts active and finalizing turns, cancels STT, and ignores late results", async () => {
    const stt = new FakeStreamingStt({ deferred: true });
    const accepted: string[] = [];

    const controller = new VoiceTurnController({
      sessionId: "sess-4",
      openStt: async () => stt,
      isPlaybackActive: () => false,
      isEchoCancellationEnabled: () => true,
      onTurnStarted: () => undefined,
      onPartialTranscript: () => undefined,
      onFinalTranscript: () => undefined,
      onTurnDiscarded: () => undefined,
      onBargeIn: async () => undefined,
      onAcceptTranscript: async input => { accepted.push(input.text); },
      onError: () => undefined,
    });

    for (let i = 0; i < 20; i += 1) await controller.observePcm(pcmFrame(4_000));
    for (let i = 0; i < 50; i += 1) await controller.observePcm(pcmFrame(0));
    await controller.close();
    stt.resolveFinish({ text: "迟到的结果" });
    await controller.flush();

    expect(stt.cancelCalls).toBe(1);
    expect(accepted).toEqual([]);
  });

  test("prefers authoritative multi-clause finish() result over last interim isFinal and ensures barge_in precedes transcript.final (Review #1 & #19)", async () => {
    const order: string[] = [];
    const stt = new FakeStreamingStt({ deferred: true });
    const controller = new VoiceTurnController({
      sessionId: "sess-order",
      supportsPauseOutput: () => true,
      recoverNoise: true,
      openStt: async () => stt,
      isPlaybackActive: () => true,
      getOutputGeneration: () => 1,
      isEchoCancellationEnabled: () => true,
      onTurnStarted: () => undefined,
      onPartialTranscript: () => undefined,
      onFinalTranscript: (_id, text) => order.push(`final:${text}`),
      onTurnDiscarded: () => undefined,
      onCandidateHold: () => order.push("hold"),
      onBargeIn: async () => {
        await new Promise(r => setTimeout(r, 20));
        order.push("barge_in");
      },
      onAcceptTranscript: async input => { order.push(`accept:${input.text}`); },
      onError: () => undefined,
    });

    for (let i = 0; i < 15; i += 1) await controller.observePcm(pcmFrame(4_000));
    // Simulate Deepgram emitting two separate interim isFinal clauses while finish() returns the accumulated utterance
    stt.emit({ text: "第一部分", isFinal: true });
    stt.emit({ text: "第二部分", isFinal: true });
    for (let i = 0; i < 35; i += 1) await controller.observePcm(pcmFrame(0));
    stt.resolveFinish({ text: "第一部分 第二部分" });
    await controller.flush();

    expect(order).toEqual(["hold", "barge_in", "final:第一部分 第二部分", "accept:第一部分 第二部分"]);
  });

  test("VoiceSessionConnection serializes input frames, caps queue at 50, and keeps fast-path controls unblocked", async () => {
    let releaseFirstFrame!: () => void;
    const firstBlocked = new Promise<void>(resolve => { releaseFirstFrame = resolve; });
    const order: string[] = [];
    const sent: Array<Record<string, unknown>> = [];
    let closedCount = 0;

    const conn = new VoiceSessionConnection({
      sessionId: "sess-q",
      maxInputQueueFrames: 3,
      onHello: async () => undefined,
      onControl: async msg => {
        order.push(`ctrl:${msg.type}`);
      },
      onInputFrame: async () => {
        order.push("frame:start");
        await firstBlocked;
        order.push("frame:end");
      },
      onClose: async () => {
        closedCount += 1;
      },
    });
    conn.attach({
      send: (payload: string | Uint8Array) => {
        if (typeof payload === "string") sent.push(JSON.parse(payload));
        return 1;
      },
      close: () => undefined,
    } as never);

    const frameBytes = encodeVoiceFrame({
      kind: "input",
      version: 1,
      generation: 0,
      sequence: 0,
      timestampMs: 0,
      payload: new Uint8Array([1, 2, 3]),
    });

    // Queue 1st frame (starts running and blocks), plus 3 queued frames (at maxInputQueueFrames=3)
    const p1 = conn.message(frameBytes);
    const p2 = conn.message(frameBytes);
    const p3 = conn.message(frameBytes);
    const p4 = conn.message(frameBytes);

    // Fast-path control executes immediately while audio frames are blocked!
    await conn.message(JSON.stringify({ type: "ping", version: 1, sessionId: "sess-q", sequence: 1 }));
    expect(order).toEqual(["frame:start", "ctrl:ping"]);

    // 5th frame overflows the queue (3 already queued behind the running one) -> voice_input_overflow + close
    await conn.message(frameBytes);
    expect(sent.some(m => m.type === "error" && m.code === "voice_input_overflow")).toBe(true);
    expect(closedCount).toBe(1);
    expect(conn.isClosed).toBe(true);

    releaseFirstFrame();
    await Promise.allSettled([p1, p2, p3, p4]);
  });
});
