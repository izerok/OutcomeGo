import {
  VOICE_CANDIDATE_HOLD_MAX_MS,
  VOICE_MAX_TURN_MS,
  type VoiceInputMode,
} from "@outcomego/contracts";
import type { StreamingStt } from "./voice-provider";
import { EnergyVadEngine, type VoiceVadEngine } from "./voice-silero-vad";
import { isMeaningfulTranscript } from "./voice-text";
import { PcmPreroll, type VoiceVadOptions } from "./voice-vad";

export interface VoiceTurnTiming {
  turnId: string;
  endedAt: number;
  sttDoneAt?: number;
  acceptedAt?: number;
  firstTextAt?: number;
  firstTtsSentAt?: number;
  openingAudioAt?: number;
  logged?: boolean;
}

interface CandidateBargeIn {
  turnId: string;
  generation: number;
  held: boolean;
  confirmed: boolean;
  resolved: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  confirmPromise: Promise<void> | null;
}

interface ActiveTurn {
  id: string;
  startedAt: number;
  isPtt: boolean;
  pressId?: string;
  audioMs: number;
  sttPromise: Promise<StreamingStt> | null;
  stt: StreamingStt | null;
  finalText: string;
  ended: boolean;
  aborted: boolean;
  committed: boolean;
  candidateUsed: boolean;
  candidate: CandidateBargeIn | null;
  timing: VoiceTurnTiming | null;
}

export interface VoiceTurnControllerHooks {
  sessionId: string;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  vadOptions?: Partial<VoiceVadOptions>;
  vadEngine?: VoiceVadEngine;
  prerollMs?: number;
  initialInputMode?: VoiceInputMode;
  allowInterrupt?: boolean;
  recoverNoise?: boolean;
  supportsPauseOutput?: () => boolean;
  candidateHoldMaxMs?: number;
  maxTurnMs?: number;
  openStt: () => Promise<StreamingStt>;
  isPlaybackActive: () => boolean;
  getOutputGeneration?: () => number;
  isEchoCancellationEnabled: () => boolean;
  onTurnStarted: (turnId: string) => void;
  onPartialTranscript: (turnId: string, text: string) => void;
  onFinalTranscript: (turnId: string, text: string) => void;
  onTurnDiscarded: (turnId: string, reason: "empty" | "not_meaningful", characters: number, durationMs: number) => void;
  onCandidateHold?: (generation: number, turnId: string) => void;
  onCandidateResume?: (generation: number, turnId: string) => void;
  onBargeIn: (turnId: string, expectedGeneration?: number) => Promise<void>;
  onAcceptTranscript: (input: {
    turnId: string;
    text: string;
    durationMs: number;
    timing: VoiceTurnTiming;
  }) => Promise<void>;
  onError: (code: string, message: string, retryable: boolean) => void;
}

/**
 * Owns per-connection speech turn detection, push-to-talk lifecycle, no-AEC playback gating,
 * candidate barge-in hold/resume/confirm, STT stream lifecycle, and ordered commit.
 */
export class VoiceTurnController {
  private readonly vad: VoiceVadEngine;
  private readonly preroll: PcmPreroll;
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (timer: ReturnType<typeof setTimeout>) => void;
  private readonly allowInterrupt: boolean;
  private readonly recoverNoise: boolean;
  private readonly candidateHoldMaxMs: number;
  private readonly maxTurnMs: number;
  private inputMode: VoiceInputMode;
  private activeTurn: ActiveTurn | null = null;
  private finalizingCount = 0;
  private readonly inFlightTurns = new Set<ActiveTurn>();
  private readonly idleWaiters = new Set<() => void>();
  private commitChain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly hooks: VoiceTurnControllerHooks) {
    this.maxTurnMs = hooks.maxTurnMs ?? hooks.vadOptions?.maxTurnMs ?? VOICE_MAX_TURN_MS;
    this.vad = hooks.vadEngine ?? new EnergyVadEngine({ ...hooks.vadOptions, maxTurnMs: this.maxTurnMs });
    this.preroll = new PcmPreroll(hooks.prerollMs ?? 600);
    this.now = hooks.now ?? Date.now;
    this.setTimer = hooks.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = hooks.clearTimer ?? (timer => clearTimeout(timer));
    this.inputMode = hooks.initialInputMode ?? "open";
    this.allowInterrupt = hooks.allowInterrupt ?? true;
    this.recoverNoise = hooks.recoverNoise ?? true;
    this.candidateHoldMaxMs = hooks.candidateHoldMaxMs ?? VOICE_CANDIDATE_HOLD_MAX_MS;
  }

  get currentTurnId(): string | null {
    return this.activeTurn?.id ?? null;
  }

  get hasActiveTurn(): boolean {
    return this.activeTurn !== null;
  }

  get pendingFinalizingCount(): number {
    return this.finalizingCount;
  }

  get currentInputMode(): VoiceInputMode {
    return this.inputMode;
  }

  get vadEngine(): VoiceVadEngine {
    return this.vad;
  }

  /** Switches between open-mic and push-to-talk only while idle. */
  setInputMode(mode: VoiceInputMode): { accepted: boolean; mode: VoiceInputMode; reason?: string } {
    if (this.closed) return { accepted: false, mode: this.inputMode, reason: "closed" };
    if (mode === this.inputMode) return { accepted: true, mode: this.inputMode };
    if (this.activeTurn || this.finalizingCount > 0) {
      return { accepted: false, mode: this.inputMode, reason: "busy" };
    }
    this.vad.reset();
    this.preroll.clear();
    this.inputMode = mode;
    return { accepted: true, mode: this.inputMode };
  }

  /** Explicit push-to-talk press start. Does not pull pre-press preroll or auto-end on silence. */
  async pttStart(pressId: string): Promise<boolean> {
    if (this.closed || this.inputMode !== "hold") return false;
    const normalizedId = pressId.trim();
    if (!normalizedId) return false;
    if (this.activeTurn) {
      // Ignore duplicate press for the same or concurrent active turn.
      return false;
    }
    if (this.finalizingCount >= 2) {
      this.hooks.onError(
        "voice_turn_busy",
        "Previous speech turn is still finishing. Please wait a moment and try again.",
        true,
      );
      return false;
    }
    if (this.hooks.isPlaybackActive()) {
      if (!this.hooks.isEchoCancellationEnabled()) {
        this.hooks.onError(
          "voice_stop_required",
          "Stop playback before speaking when echo cancellation is unavailable.",
          true,
        );
        return false;
      }
      if (this.allowInterrupt) {
        const generation = this.hooks.getOutputGeneration?.();
        await this.hooks.onBargeIn("", generation);
      }
    }

    this.vad.reset();
    this.preroll.clear();
    const turn = this.createTurn(true, normalizedId);
    this.activeTurn = turn;
    this.inFlightTurns.add(turn);
    this.hooks.onTurnStarted(turn.id);
    try {
      await this.ensureStt(turn);
      return true;
    } catch (error) {
      if (!turn.aborted && !this.closed) {
        await this.abortTurn(turn, true);
        this.hooks.onError(
          "voice_stt_failed",
          error instanceof Error ? error.message : "Voice recognition failed to start",
          true,
        );
      }
      return false;
    }
  }

  /** Explicit push-to-talk release: seals only the matching pressId once. */
  pttEnd(pressId: string): boolean {
    const normalizedId = pressId.trim();
    if (!normalizedId || !this.activeTurn || !this.activeTurn.isPtt || this.activeTurn.pressId !== normalizedId) {
      return false;
    }
    this.sealActiveTurn();
    return true;
  }

  /** Explicit push-to-talk cancel (slide-away, window blur, OS interruption): discards without submitting. */
  async pttCancel(pressId: string): Promise<boolean> {
    const normalizedId = pressId.trim();
    if (!normalizedId || !this.activeTurn || !this.activeTurn.isPtt || this.activeTurn.pressId !== normalizedId) {
      return false;
    }
    await this.abortTurn(this.activeTurn, true);
    return true;
  }

  /** Clears any active candidate hold timer (for example on explicit stop or disconnect). */
  clearAllCandidates(): void {
    for (const turn of this.inFlightTurns) {
      this.clearCandidateTimer(turn);
      if (turn.candidate) {
        turn.candidate.held = false;
        turn.candidate.resolved = true;
      }
    }
  }

  /** Wait until all sealed turns have finished STT and commit. */
  async flush(): Promise<void> {
    await this.commitChain;
  }

  /** Resolves once no active recording turn is open (used for no-AEC/no-interrupt playback deferral). */
  async waitUntilNoActiveTurn(timeoutMs = 10_000): Promise<void> {
    if (!this.activeTurn || this.closed) return;
    await new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        this.idleWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.idleWaiters.add(done);
    });
  }

  private notifyIdleWaiters(): void {
    if (this.activeTurn && !this.closed) return;
    for (const done of this.idleWaiters) done();
    this.idleWaiters.clear();
  }

  private createTurn(isPtt: boolean, pressId?: string): ActiveTurn {
    return {
      id: crypto.randomUUID(),
      startedAt: this.now(),
      isPtt,
      pressId,
      audioMs: 0,
      sttPromise: null,
      stt: null,
      finalText: "",
      ended: false,
      aborted: false,
      committed: false,
      candidateUsed: false,
      candidate: null,
      timing: null,
    };
  }

  private clearCandidateTimer(turn: ActiveTurn): void {
    const candidate = turn.candidate;
    if (candidate?.timer !== null && candidate?.timer !== undefined) {
      this.clearTimer(candidate.timer);
      candidate.timer = null;
    }
  }

  private beginCandidate(turn: ActiveTurn): void {
    if (turn.candidateUsed || !this.allowInterrupt || !this.hooks.isEchoCancellationEnabled()) return;
    if (!this.hooks.isPlaybackActive()) return;
    turn.candidateUsed = true;
    const generation = this.hooks.getOutputGeneration?.() ?? 0;
    const candidate: CandidateBargeIn = {
      turnId: turn.id,
      generation,
      held: false,
      confirmed: false,
      resolved: false,
      timer: null,
      confirmPromise: null,
    };
    turn.candidate = candidate;

    const canPause = (this.hooks.supportsPauseOutput?.() ?? false) && this.recoverNoise;
    if (canPause && this.hooks.onCandidateHold) {
      candidate.held = true;
      this.hooks.onCandidateHold(generation, turn.id);
      candidate.timer = this.setTimer(() => {
        candidate.timer = null;
        if (this.closed || turn.aborted || candidate.confirmed || candidate.resolved) return;
        if (candidate.held) {
          candidate.held = false;
          this.hooks.onCandidateResume?.(candidate.generation, turn.id);
        }
      }, this.candidateHoldMaxMs);
    }
  }

  private confirmCandidate(turn: ActiveTurn): Promise<void> {
    const candidate = turn.candidate;
    if (!candidate || this.closed || turn.aborted) return Promise.resolve();
    if (candidate.confirmPromise) return candidate.confirmPromise;
    if (candidate.confirmed || candidate.resolved) return Promise.resolve();
    this.clearCandidateTimer(turn);
    candidate.held = false;
    candidate.confirmed = true;
    candidate.resolved = true;
    const currentGen = this.hooks.getOutputGeneration?.();
    if (currentGen !== undefined && currentGen !== candidate.generation) {
      // Output generation already changed: never stop a newer generation for an older candidate.
      return Promise.resolve();
    }
    candidate.confirmPromise = this.hooks.onBargeIn(turn.id, candidate.generation).catch(() => undefined);
    return candidate.confirmPromise;
  }

  private resumeCandidateIfHeld(turn: ActiveTurn): void {
    const candidate = turn.candidate;
    if (!candidate || candidate.confirmed || candidate.resolved) return;
    this.clearCandidateTimer(turn);
    candidate.resolved = true;
    if (!candidate.held || this.closed) return;
    candidate.held = false;
    const currentGen = this.hooks.getOutputGeneration?.();
    if (currentGen !== undefined && currentGen !== candidate.generation) return;
    this.hooks.onCandidateResume?.(candidate.generation, turn.id);
  }

  private ensureStt(turn: ActiveTurn): Promise<StreamingStt> {
    if (turn.sttPromise) return turn.sttPromise;
    const opened = this.hooks.openStt().then(stream => {
      if (this.closed || turn.aborted) {
        void stream.cancel().catch(() => undefined);
        throw new Error("Voice turn was cancelled");
      }
      turn.stt = stream;
      stream.onResult(event => {
        if (this.closed || turn.aborted || turn.committed) return;
        if (event.isFinal) {
          turn.finalText = event.text;
          if (isMeaningfulTranscript(event.text) && turn.candidate && !turn.candidate.confirmed) {
            void this.confirmCandidate(turn);
          }
          return;
        }
        if (!turn.ended) {
          this.hooks.onPartialTranscript(turn.id, event.text);
          if (isMeaningfulTranscript(event.text) && turn.candidate && !turn.candidate.confirmed) {
            void this.confirmCandidate(turn);
          }
        }
      });
      return stream;
    });
    turn.sttPromise = opened;
    return opened;
  }

  async observePcm(sttPcm: Int16Array): Promise<void> {
    if (this.closed) return;
    const frameMs = Math.max(1, Math.round(sttPcm.length / 16));

    // Push-to-talk mode: only forward audio while a press is active, never use VAD or preroll.
    if (this.inputMode === "hold") {
      const turn = this.activeTurn;
      if (!turn || !turn.isPtt || turn.ended || turn.aborted) return;
      try {
        const stream = await this.ensureStt(turn);
        if (turn.aborted || turn.ended || this.closed) return;
        await stream.pushPcm(sttPcm);
        turn.audioMs += frameMs;
        if (turn.audioMs >= this.maxTurnMs) {
          this.sealActiveTurn();
          this.hooks.onError(
            "voice_turn_limit",
            "Maximum turn length of 60 seconds reached. Press again to continue speaking.",
            true,
          );
        }
      } catch (error) {
        if (!turn.aborted && !this.closed) {
          await this.abortTurn(turn, true);
          this.hooks.onError(
            "voice_stt_failed",
            error instanceof Error ? error.message : "Voice recognition failed",
            true,
          );
        }
      }
      return;
    }

    const playbackActive = this.hooks.isPlaybackActive();
    const echoCancellation = this.hooks.isEchoCancellationEnabled();

    // Spec §4.3: Without AEC (or with auto-interrupt disabled), never open a turn or record
    // playback echo into preroll while idle during playback.
    if (playbackActive && (!echoCancellation || !this.allowInterrupt) && !this.activeTurn) {
      this.vad.reset();
      this.preroll.clear();
      return;
    }

    const effectiveEchoCancellation = echoCancellation && this.allowInterrupt;
    const events = await this.vad.observe(sttPcm, playbackActive, effectiveEchoCancellation);
    if (this.closed) return;

    let turnOpened = false;
    for (const event of events) {
      if (this.closed) return;

      if (event.type === "started") {
        if (this.activeTurn) continue;
        if (this.finalizingCount >= 2) {
          this.vad.reset();
          this.preroll.clear();
          this.hooks.onError(
            "voice_turn_busy",
            "Previous speech turn is still finishing. Please wait a moment and speak again.",
            true,
          );
          return;
        }
        const turn = this.createTurn(false);
        this.activeTurn = turn;
        this.inFlightTurns.add(turn);
        turnOpened = true;
        this.hooks.onTurnStarted(turn.id);
        try {
          await this.ensureStt(turn);
        } catch (error) {
          if (!turn.aborted && !this.closed) {
            await this.abortTurn(turn, true);
            this.vad.reset();
            this.hooks.onError(
              "voice_stt_failed",
              error instanceof Error ? error.message : "Voice recognition failed to start",
              true,
            );
          }
          return;
        }
      }

      if (event.type === "barge_in") {
        // Never reset VAD on barge-in: the active turn must continue recording until silence or limit.
        if (this.activeTurn) {
          this.beginCandidate(this.activeTurn);
        }
      }

      if (event.type === "ended") {
        this.sealActiveTurn();
      }
    }

    const turn = this.activeTurn;
    if (turn && !turn.ended && !turn.aborted) {
      try {
        const stream = await this.ensureStt(turn);
        if (turn.aborted || turn.ended || this.closed) return;
        if (turnOpened) {
          for (const buffered of this.preroll.drain()) {
            if (turn.aborted || turn.ended || this.closed) return;
            await stream.pushPcm(buffered);
            turn.audioMs += Math.max(1, Math.round(buffered.length / 16));
          }
        }
        if (turn.aborted || turn.ended || this.closed) return;
        await stream.pushPcm(sttPcm);
        turn.audioMs += frameMs;
      } catch (error) {
        if (!turn.aborted && !this.closed) {
          await this.abortTurn(turn, true);
          this.vad.reset();
          this.hooks.onError(
            "voice_stt_failed",
            error instanceof Error ? error.message : "Voice recognition failed",
            true,
          );
        }
      }
    } else if (!turn) {
      // Do not write playback echo into preroll when AEC is off or interrupt is disabled.
      if (!(playbackActive && (!echoCancellation || !this.allowInterrupt))) {
        this.preroll.push(sttPcm);
      }
    }
  }

  /** Seals the currently recording turn once, detaches input immediately, and finishes STT + commit in order. */
  sealActiveTurn(): void {
    const turn = this.activeTurn;
    if (!turn || turn.ended || turn.aborted) return;
    turn.ended = true;
    this.activeTurn = null;
    this.notifyIdleWaiters();
    this.vad.reset();
    this.preroll.clear();
    turn.timing = { turnId: turn.id, endedAt: this.now() };
    this.finalizingCount += 1;

    const finishPromise = this.finalizeStt(turn);
    this.commitChain = this.commitChain
      .catch(() => undefined)
      .then(async () => {
        try {
          await this.commitTurn(turn, finishPromise);
        } finally {
          this.finalizingCount = Math.max(0, this.finalizingCount - 1);
          this.inFlightTurns.delete(turn);
        }
      });
  }

  private async finalizeStt(
    turn: ActiveTurn,
  ): Promise<{ ok: true; text: string } | { ok: false; error: unknown }> {
    try {
      const stream = turn.stt ?? (turn.sttPromise ? await turn.sttPromise : null);
      if (turn.aborted || this.closed) {
        await stream?.cancel().catch(() => undefined);
        return { ok: true, text: "" };
      }
      const result = stream ? await stream.finish() : null;
      if (turn.timing) turn.timing.sttDoneAt = this.now();
      // Prefer authoritative finish() text (e.g. Deepgram accumulates multi-clause finalText across pauses).
      const text = (result?.text || turn.finalText || "").trim();
      return { ok: true, text };
    } catch (error) {
      if (turn.timing) turn.timing.sttDoneAt = this.now();
      return { ok: false, error };
    }
  }

  private async commitTurn(
    turn: ActiveTurn,
    finishPromise: Promise<{ ok: true; text: string } | { ok: false; error: unknown }>,
  ): Promise<void> {
    const outcome = await finishPromise;
    if (turn.aborted || this.closed || turn.committed) return;
    turn.committed = true;

    if (!outcome.ok) {
      this.resumeCandidateIfHeld(turn);
      this.hooks.onPartialTranscript(turn.id, "");
      this.hooks.onError(
        "voice_stt_failed",
        outcome.error instanceof Error ? outcome.error.message : "Voice recognition failed",
        true,
      );
      return;
    }

    const text = outcome.text;
    const durationMs = Math.max(0, this.now() - turn.startedAt);
    if (!text) {
      this.resumeCandidateIfHeld(turn);
      this.hooks.onTurnDiscarded(turn.id, "empty", 0, durationMs);
      this.hooks.onPartialTranscript(turn.id, "");
      return;
    }
    if (!isMeaningfulTranscript(text)) {
      this.resumeCandidateIfHeld(turn);
      this.hooks.onTurnDiscarded(turn.id, "not_meaningful", text.length, durationMs);
      this.hooks.onPartialTranscript(turn.id, "");
      return;
    }

    // Meaningful final transcript confirms any unconfirmed candidate barge-in (and awaits any in-flight confirm so barge_in/audio.stopped always precede transcript.final).
    if (turn.candidate) {
      await this.confirmCandidate(turn);
    }

    this.hooks.onFinalTranscript(turn.id, text);
    try {
      await this.hooks.onAcceptTranscript({
        turnId: turn.id,
        text,
        durationMs,
        timing: turn.timing ?? { turnId: turn.id, endedAt: this.now() },
      });
    } catch (error) {
      if (!turn.aborted && !this.closed) {
        this.hooks.onError(
          "voice_turn_failed",
          error instanceof Error ? error.message : "Voice turn submission failed",
          true,
        );
      }
    }
  }

  private async abortTurn(turn: ActiveTurn, clearPartial: boolean): Promise<void> {
    if (turn.aborted) return;
    turn.aborted = true;
    turn.ended = true;
    this.resumeCandidateIfHeld(turn);
    this.clearCandidateTimer(turn);
    if (this.activeTurn === turn) {
      this.activeTurn = null;
      this.notifyIdleWaiters();
    }
    this.inFlightTurns.delete(turn);
    if (clearPartial && !this.closed) this.hooks.onPartialTranscript(turn.id, "");
    const stream = turn.stt;
    turn.stt = null;
    if (stream) {
      await stream.cancel().catch(() => undefined);
    } else if (turn.sttPromise) {
      void turn.sttPromise.then(opened => opened.cancel()).catch(() => undefined);
    }
  }

  async cancelActive(): Promise<void> {
    this.vad.reset();
    this.preroll.clear();
    if (this.activeTurn) await this.abortTurn(this.activeTurn, true);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.clearAllCandidates();
    this.vad.reset();
    this.preroll.clear();
    const turns = Array.from(this.inFlightTurns);
    this.activeTurn = null;
    this.notifyIdleWaiters();
    this.inFlightTurns.clear();
    await Promise.all(turns.map(turn => this.abortTurn(turn, false)));
    await this.vad.close();
  }
}
