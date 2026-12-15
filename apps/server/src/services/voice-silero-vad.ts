import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { VoiceVadMode } from "@outcomego/contracts";
import { VoiceVad, type VoiceVadEvent, type VoiceVadOptions } from "./voice-vad";

export interface VoiceVadEngine {
  readonly requestedMode: VoiceVadMode;
  readonly activeMode: VoiceVadMode;
  readonly fallbackReason?: string;
  readonly isSpeaking: boolean;
  reset(): void;
  observe(pcm: Int16Array, playbackActive: boolean, echoCancellation: boolean): Promise<VoiceVadEvent[]>;
  close(): Promise<void>;
}

export interface SileroWindowEvaluator {
  evaluate(window512: Float32Array): Promise<number>;
  reset(): void;
  close(): Promise<void>;
}

export class EnergyVadEngine implements VoiceVadEngine {
  readonly activeMode: VoiceVadMode = "energy";
  private readonly vad: VoiceVad;

  constructor(
    options: Partial<VoiceVadOptions> = {},
    readonly requestedMode: VoiceVadMode = "energy",
    readonly fallbackReason?: string,
  ) {
    this.vad = new VoiceVad({
      threshold: options.threshold ?? 1400,
      startMs: options.startMs ?? 300,
      endSilenceMs: options.endSilenceMs ?? 650,
      maxTurnMs: options.maxTurnMs ?? 60_000,
      startGapMs: options.startGapMs ?? 100,
    });
  }

  get isSpeaking(): boolean {
    return this.vad.isSpeaking;
  }

  reset(): void {
    this.vad.reset();
  }

  async observe(pcm: Int16Array, playbackActive: boolean, echoCancellation: boolean): Promise<VoiceVadEvent[]> {
    return this.vad.observe(pcm, playbackActive, echoCancellation);
  }

  async close(): Promise<void> {}
}

export interface SileroVadOptions {
  endSilenceMs: number;
  maxTurnMs: number;
  probabilityThreshold?: number;
  consecutiveWindowsToStart?: number;
}

const SILERO_WINDOW_SAMPLES = 512; // 32 ms at 16 kHz
const SILERO_WINDOW_MS = (SILERO_WINDOW_SAMPLES / 16_000) * 1_000; // 32 ms

/**
 * Silero VAD v5 state machine running 16 kHz 512-sample windows without RMS pre-filtering.
 * If the underlying evaluator fails, falls back cleanly between turns (and preserves current
 * turn end/maxTurnMs semantics) to energy VAD.
 */
export class SileroVadEngine implements VoiceVadEngine {
  readonly requestedMode: VoiceVadMode = "silero";
  private mode: VoiceVadMode = "silero";
  private reason: string | undefined;
  private readonly fallbackEnergy: VoiceVad;
  private readonly threshold: number;
  private readonly consecutiveToStart: number;
  private readonly endSilenceMs: number;
  private readonly maxTurnMs: number;

  private sampleBuffer = new Int16Array(0);
  private speaking = false;
  private consecutiveSpeechWindows = 0;
  private silenceMs = 0;
  private turnMs = 0;
  private bargeInEmitted = false;
  private faulted = false;

  constructor(
    private readonly evaluator: SileroWindowEvaluator,
    options: SileroVadOptions,
  ) {
    this.threshold = options.probabilityThreshold ?? 0.5;
    this.consecutiveToStart = options.consecutiveWindowsToStart ?? 3;
    this.endSilenceMs = options.endSilenceMs;
    this.maxTurnMs = options.maxTurnMs;
    this.fallbackEnergy = new VoiceVad({
      threshold: 1400,
      startMs: 300,
      endSilenceMs: options.endSilenceMs,
      maxTurnMs: options.maxTurnMs,
      startGapMs: 100,
    });
  }

  get activeMode(): VoiceVadMode {
    return this.mode;
  }

  get fallbackReason(): string | undefined {
    return this.reason;
  }

  get isSpeaking(): boolean {
    return this.mode === "energy" ? this.fallbackEnergy.isSpeaking : this.speaking;
  }

  reset(): void {
    this.sampleBuffer = new Int16Array(0);
    this.speaking = false;
    this.consecutiveSpeechWindows = 0;
    this.silenceMs = 0;
    this.turnMs = 0;
    this.bargeInEmitted = false;
    this.evaluator.reset();
    this.fallbackEnergy.reset();
    if (this.faulted) {
      this.mode = "energy";
    }
  }

  async observe(pcm: Int16Array, playbackActive: boolean, echoCancellation: boolean): Promise<VoiceVadEvent[]> {
    if (this.mode === "energy") {
      return this.fallbackEnergy.observe(pcm, playbackActive, echoCancellation);
    }

    const combined = new Int16Array(this.sampleBuffer.length + pcm.length);
    combined.set(this.sampleBuffer, 0);
    combined.set(pcm, this.sampleBuffer.length);

    let offset = 0;
    const events: VoiceVadEvent[] = [];
    while (offset + SILERO_WINDOW_SAMPLES <= combined.length) {
      const windowInt16 = combined.subarray(offset, offset + SILERO_WINDOW_SAMPLES);
      offset += SILERO_WINDOW_SAMPLES;

      const floatWindow = new Float32Array(SILERO_WINDOW_SAMPLES);
      for (let i = 0; i < SILERO_WINDOW_SAMPLES; i += 1) {
        floatWindow[i] = windowInt16[i]! / 32_768;
      }

      let probability: number;
      try {
        probability = await this.evaluator.evaluate(floatWindow);
      } catch (error) {
        this.faulted = true;
        this.reason = error instanceof Error && error.message ? error.message : "silero_inference_failed";
        // If mid-turn, continue tracking turn silence/maxTurnMs via energy fallback; switch permanently once turn ends.
        if (this.speaking) {
          const rms = Math.sqrt(
            windowInt16.reduce((sum, value) => sum + value * value, 0) / Math.max(1, windowInt16.length),
          );
          if (rms >= 1400) {
            this.silenceMs = 0;
          } else {
            this.silenceMs += SILERO_WINDOW_MS;
          }
          this.turnMs += SILERO_WINDOW_MS;
          if (this.silenceMs >= this.endSilenceMs || this.turnMs >= this.maxTurnMs) {
            this.speaking = false;
            this.mode = "energy";
            this.reset();
            events.push({ type: "ended" });
            break;
          }
          continue;
        }
        this.mode = "energy";
        this.sampleBuffer = new Int16Array(0);
        return this.fallbackEnergy.observe(pcm, playbackActive, echoCancellation);
      }

      const isSpeech = Number.isFinite(probability) && probability >= this.threshold;
      if (isSpeech) {
        this.consecutiveSpeechWindows += 1;
        this.silenceMs = 0;
        if (!this.speaking && this.consecutiveSpeechWindows >= this.consecutiveToStart) {
          this.speaking = true;
          this.turnMs = 0;
          this.bargeInEmitted = false;
          events.push({ type: "started" });
        }
        if (playbackActive && echoCancellation && this.speaking && !this.bargeInEmitted) {
          this.bargeInEmitted = true;
          events.push({ type: "barge_in" });
        }
      } else {
        if (!this.speaking) {
          this.consecutiveSpeechWindows = 0;
        } else {
          this.silenceMs += SILERO_WINDOW_MS;
          if (this.silenceMs >= this.endSilenceMs) {
            this.speaking = false;
            this.consecutiveSpeechWindows = 0;
            this.silenceMs = 0;
            this.turnMs = 0;
            this.bargeInEmitted = false;
            events.push({ type: "ended" });
          }
        }
      }

      if (this.speaking) {
        this.turnMs += SILERO_WINDOW_MS;
        if (this.turnMs >= this.maxTurnMs) {
          this.speaking = false;
          this.consecutiveSpeechWindows = 0;
          this.silenceMs = 0;
          this.turnMs = 0;
          this.bargeInEmitted = false;
          events.push({ type: "ended" });
        }
      }
    }

    this.sampleBuffer = combined.slice(offset);
    return events;
  }

  async close(): Promise<void> {
    await this.evaluator.close();
  }
}

class WorkerSileroEvaluator implements SileroWindowEvaluator {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (p: number) => void; reject: (err: Error) => void }>();

  constructor(private readonly worker: Worker) {
    worker.onmessage = (event: MessageEvent<{ type: string; id?: number; probability?: number; reason?: string }>) => {
      const msg = event.data;
      if (msg.type === "result" && typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          entry.resolve(msg.probability ?? 0);
        }
      } else if (msg.type === "infer_error" && typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          entry.reject(new Error(msg.reason ?? "silero_inference_failed"));
        }
      }
    };
  }

  evaluate(window512: Float32Array): Promise<number> {
    const id = this.nextId++;
    return new Promise<number>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ type: "infer", id, samples: window512 });
    });
  }

  reset(): void {
    this.worker.postMessage({ type: "reset" });
  }

  async close(): Promise<void> {
    for (const entry of this.pending.values()) entry.reject(new Error("silero_closed"));
    this.pending.clear();
    this.worker.terminate();
  }
}

export interface CreateVadEngineInput {
  mode: VoiceVadMode;
  endSilenceMs: number;
  maxTurnMs?: number;
  sileroModelPath?: string;
  sileroExpectedSha256?: string;
  sileroEvaluator?: SileroWindowEvaluator;
}

/**
 * Creates the requested VAD engine. When Silero VAD v5 is requested but the verified local model
 * or ONNX runtime is unavailable, gracefully falls back to energy VAD with an explicit reason.
 */
export async function createVoiceVadEngine(input: CreateVadEngineInput): Promise<VoiceVadEngine> {
  const maxTurnMs = input.maxTurnMs ?? 60_000;
  if (input.mode !== "silero") {
    return new EnergyVadEngine({ endSilenceMs: input.endSilenceMs, maxTurnMs }, "energy");
  }

  if (input.sileroEvaluator) {
    return new SileroVadEngine(input.sileroEvaluator, { endSilenceMs: input.endSilenceMs, maxTurnMs });
  }

  const modelPath = (input.sileroModelPath ?? process.env.OUTCOMEGO_SILERO_VAD_MODEL_PATH ?? "").trim();
  if (!modelPath || !existsSync(modelPath)) {
    return new EnergyVadEngine(
      { endSilenceMs: input.endSilenceMs, maxTurnMs },
      "silero",
      "silero_model_missing",
    );
  }

  const expectedSha = (input.sileroExpectedSha256 ?? process.env.OUTCOMEGO_SILERO_VAD_SHA256 ?? "").trim().toLowerCase();
  if (expectedSha) {
    try {
      const actualSha = createHash("sha256").update(readFileSync(modelPath)).digest("hex").toLowerCase();
      if (actualSha !== expectedSha) {
        return new EnergyVadEngine(
          { endSilenceMs: input.endSilenceMs, maxTurnMs },
          "silero",
          "silero_model_corrupt",
        );
      }
    } catch {
      return new EnergyVadEngine(
        { endSilenceMs: input.endSilenceMs, maxTurnMs },
        "silero",
        "silero_model_unreadable",
      );
    }
  }

  try {
    const worker = new Worker(new URL("./voice-silero-worker.ts", import.meta.url).href);
    const initialized = await new Promise<{ ok: true } | { ok: false; reason: string }>(resolve => {
      const timer = setTimeout(() => resolve({ ok: false, reason: "silero_init_timeout" }), 3_000);
      worker.onmessage = (event: MessageEvent<{ type: string; reason?: string }>) => {
        clearTimeout(timer);
        if (event.data.type === "ready") resolve({ ok: true });
        else resolve({ ok: false, reason: event.data.reason ?? "silero_runtime_unavailable" });
      };
      worker.onerror = () => {
        clearTimeout(timer);
        resolve({ ok: false, reason: "silero_worker_error" });
      };
      worker.postMessage({ type: "init", modelPath });
    });
    if (!initialized.ok) {
      worker.terminate();
      return new EnergyVadEngine(
        { endSilenceMs: input.endSilenceMs, maxTurnMs },
        "silero",
        initialized.reason,
      );
    }
    return new SileroVadEngine(new WorkerSileroEvaluator(worker), {
      endSilenceMs: input.endSilenceMs,
      maxTurnMs,
    });
  } catch {
    return new EnergyVadEngine(
      { endSilenceMs: input.endSilenceMs, maxTurnMs },
      "silero",
      "silero_runtime_unavailable",
    );
  }
}
