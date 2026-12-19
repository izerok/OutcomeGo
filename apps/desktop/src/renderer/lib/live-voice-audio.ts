import {
  Application,
  createDecoder,
  createEncoder,
  Signal,
  type OpusDecoderHandle,
  type OpusEncoderHandle,
} from "libopus-wasm";
import { translateCurrent } from "./i18n-catalog";
import { microphoneErrorMessage, openMicrophone } from "./microphone";
import {
  decodeVoiceFrame,
  encodeVoiceFrame,
  VOICE_INPUT_SAMPLE_RATE,
  VOICE_OUTPUT_SAMPLE_RATE,
} from "@outcomego/contracts/voice";

const resolveCaptureWorkletUrl = (): URL =>
  new URL(
    `${import.meta.env?.BASE_URL ?? "/"}worklets/live-voice-capture.js`,
    typeof document !== "undefined" ? document.baseURI : "http://localhost/"
  );

export type MicrophoneCapabilityStatus = "available" | "insecure_context" | "unsupported";

export interface MicrophoneCapabilityAssessment {
  status: MicrophoneCapabilityStatus;
  canCapture: boolean;
  isSecureContext: boolean;
  hasGetUserMedia: boolean;
}

/**
 * Determines microphone capture capability from browser runtime primitives
 * (secure context + mediaDevices.getUserMedia), never from platform strings.
 */
export function assessMicrophoneCapability(env?: {
  isSecureContext?: boolean;
  hasGetUserMedia?: boolean;
}): MicrophoneCapabilityAssessment {
  const isSecureContext =
    env?.isSecureContext !== undefined
      ? env.isSecureContext
      : typeof window !== "undefined"
        ? window.isSecureContext !== false
        : true;
  const hasGetUserMedia =
    env?.hasGetUserMedia !== undefined
      ? env.hasGetUserMedia
      : typeof navigator !== "undefined" &&
        typeof navigator.mediaDevices?.getUserMedia === "function";

  if (!isSecureContext) {
    return {
      status: "insecure_context",
      canCapture: false,
      isSecureContext: false,
      hasGetUserMedia,
    };
  }
  if (!hasGetUserMedia) {
    return {
      status: "unsupported",
      canCapture: false,
      isSecureContext: true,
      hasGetUserMedia: false,
    };
  }
  return {
    status: "available",
    canCapture: true,
    isSecureContext: true,
    hasGetUserMedia: true,
  };
}

export function formatVoiceMicrophoneError(
  error: unknown,
  capability: MicrophoneCapabilityAssessment = assessMicrophoneCapability()
): string {
  if (capability.status === "insecure_context") {
    return translateCurrent(
      "Microphone capture requires HTTPS or localhost. Open this workspace over HTTPS or localhost to use realtime voice; text chat continues to work."
    );
  }
  if (capability.status === "unsupported") {
    return translateCurrent(
      "This browser does not support microphone capture. Text chat continues to work normally."
    );
  }
  const name = error instanceof Error ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return translateCurrent(
      "Microphone access was blocked. Allow microphone permission in your browser site settings and system privacy settings, then try again. Text chat continues to work."
    );
  }
  return microphoneErrorMessage(error);
}

export interface LiveVoiceAudioEvents {
  onFrame?: (frame: Uint8Array) => void;
  onPlaybackAck?: (generation: number, sequence: number) => void;
  onPlaybackStopped?: () => void;
  /** All queued speech has played and nothing new arrived for a moment. */
  onPlaybackIdle?: () => void;
}

/** Gaps between frames of one message are shorter than this; a longer silence means the speaker finished. */
const PLAYBACK_IDLE_MS = 450;
const PLAYBACK_START_LEAD_S = 0.02;

export interface PlaybackSourceHandle {
  stop: (when: number) => void;
  clearOnEnded: () => void;
}

export interface PlaybackBackend {
  currentTime: () => number;
  schedule: (
    samples: Float32Array,
    startAt: number,
    onEnded: () => void
  ) => PlaybackSourceHandle;
}

interface ScheduledPlaybackItem {
  generation: number;
  sequence: number;
  samples: Float32Array;
  startAt: number;
  duration: number;
  handle: PlaybackSourceHandle;
  acked: boolean;
}

interface HeldPlaybackItem {
  generation: number;
  sequence: number;
  samples: Float32Array;
}

export interface PlaybackSchedulerEvents {
  onPlaybackAck?: (generation: number, sequence: number) => void;
  onPlaybackStopped?: () => void;
  onPlaybackIdle?: () => void;
}

/**
 * Manages ordered output frame playback with lossless hold/resume cursor freezing
 * and generation invalidation, independent of the microphone capture graph.
 */
export class PlaybackOutputScheduler {
  private playbackCursor = 0;
  private scheduledItems = new Set<ScheduledPlaybackItem>();
  private heldItems: HeldPlaybackItem[] = [];
  private heldGen: number | null = null;
  private stoppedGen = -1;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(
    private readonly backend: PlaybackBackend,
    private readonly events: PlaybackSchedulerEvents = {},
    private readonly sampleRate: number = VOICE_OUTPUT_SAMPLE_RATE,
    private readonly idleMs: number = PLAYBACK_IDLE_MS
  ) {}

  get isHeld(): boolean {
    return this.heldGen !== null;
  }

  get heldGeneration(): number | null {
    return this.heldGen;
  }

  get stoppedGeneration(): number {
    return this.stoppedGen;
  }

  get scheduledCount(): number {
    return this.scheduledItems.size;
  }

  get heldCount(): number {
    return this.heldItems.length;
  }

  enqueueFrame(generation: number, sequence: number, samples: Float32Array): void {
    if (this.closed || generation <= this.stoppedGen || samples.length === 0) return;

    if (this.heldGen !== null) {
      if (generation === this.heldGen) {
        this.heldItems.push({ generation, sequence, samples });
        return;
      }
      if (generation < this.heldGen) {
        return;
      }
      // A strictly newer generation supersedes any older hold state.
      this.heldGen = null;
      this.heldItems = [];
    }

    this.scheduleItem(generation, sequence, samples);
  }

  /**
   * Freezes playback for `generation` at the current audio clock, preserving the
   * unplayed remainder of the active frame and all queued unplayed frames without
   * dropping them or triggering false playback acks.
   */
  hold(generation: number): boolean {
    if (this.closed || generation <= this.stoppedGen) return false;
    if (this.heldGen === generation) return true;

    this.cancelIdleTimer();
    const now = this.backend.currentTime();
    const ordered = [...this.scheduledItems].sort((a, b) => a.sequence - b.sequence);
    const preserved: HeldPlaybackItem[] = [];

    for (const item of ordered) {
      item.handle.clearOnEnded();
      try {
        item.handle.stop(now);
      } catch {
        /* Source may already have ended. */
      }
      this.scheduledItems.delete(item);

      if (item.generation !== generation) {
        continue;
      }

      const endAt = item.startAt + item.duration;
      if (now >= endAt) {
        if (!item.acked) {
          item.acked = true;
          this.events.onPlaybackAck?.(item.generation, item.sequence);
        }
        continue;
      }

      if (now > item.startAt) {
        const playedSamples = Math.min(
          item.samples.length,
          Math.floor((now - item.startAt) * this.sampleRate)
        );
        const remaining = item.samples.slice(playedSamples);
        if (remaining.length > 0) {
          preserved.push({
            generation: item.generation,
            sequence: item.sequence,
            samples: remaining,
          });
        } else if (!item.acked) {
          item.acked = true;
          this.events.onPlaybackAck?.(item.generation, item.sequence);
        }
        continue;
      }

      preserved.push({
        generation: item.generation,
        sequence: item.sequence,
        samples: item.samples,
      });
    }

    // Preserve any items already buffered for this generation after the paused ones.
    const existing = this.heldItems.filter((item) => item.generation === generation);
    this.heldItems = [...preserved, ...existing];
    this.heldGen = generation;
    this.playbackCursor = now;
    return true;
  }

  /**
   * Resumes a previously held generation from the exact unplayed sample boundary
   * without replaying already-played frames.
   */
  resume(generation: number): boolean {
    if (this.closed || generation <= this.stoppedGen || this.heldGen !== generation) {
      return false;
    }

    const toResume = this.heldItems.filter((item) => item.generation === generation);
    this.heldItems = [];
    this.heldGen = null;
    this.playbackCursor = this.backend.currentTime();

    for (const item of toResume) {
      this.scheduleItem(item.generation, item.sequence, item.samples);
    }
    if (toResume.length === 0 && this.scheduledItems.size === 0) {
      this.scheduleIdle();
    }
    return true;
  }

  stop(stoppedGeneration?: number): void {
    if (stoppedGeneration !== undefined) {
      this.stoppedGen = Math.max(this.stoppedGen, stoppedGeneration);
    }
    this.cancelIdleTimer();
    const now = this.backend.currentTime();
    for (const item of this.scheduledItems) {
      item.handle.clearOnEnded();
      try {
        item.handle.stop(now);
      } catch {
        /* Source may already have ended. */
      }
    }
    this.scheduledItems.clear();
    this.heldItems = [];
    this.heldGen = null;
    this.playbackCursor = now;
    this.events.onPlaybackStopped?.();
  }

  close(): void {
    this.closed = true;
    this.stop();
  }

  private scheduleItem(generation: number, sequence: number, samples: Float32Array): void {
    const now = this.backend.currentTime();
    this.playbackCursor = Math.max(this.playbackCursor, now + PLAYBACK_START_LEAD_S);
    const startAt = this.playbackCursor;
    const duration = samples.length / this.sampleRate;
    this.playbackCursor += duration;
    this.cancelIdleTimer();

    const item: ScheduledPlaybackItem = {
      generation,
      sequence,
      samples,
      startAt,
      duration,
      handle: { stop: () => {}, clearOnEnded: () => {} },
      acked: false,
    };

    item.handle = this.backend.schedule(samples, startAt, () => {
      if (!this.scheduledItems.delete(item)) return;
      if (!item.acked && item.generation > this.stoppedGen) {
        item.acked = true;
        this.events.onPlaybackAck?.(item.generation, item.sequence);
      }
      if (this.scheduledItems.size === 0 && this.heldGen === null) {
        this.scheduleIdle();
      }
    });
    this.scheduledItems.add(item);
  }

  private cancelIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private scheduleIdle(): void {
    this.cancelIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (!this.closed && this.scheduledItems.size === 0 && this.heldGen === null) {
        this.events.onPlaybackIdle?.();
      }
    }, this.idleMs);
  }
}

/**
 * Owns the renderer microphone and speaker graph for a realtime voice session.
 * The codec produces and consumes raw 20 ms Opus packets; WebSocket framing is
 * kept in LiveVoiceTransport.
 */
export class LiveVoiceAudio {
  private stream: MediaStream | null = null;
  private context: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private processor: AudioWorkletNode | ScriptProcessorNode | null = null;
  private captureSink: GainNode | null = null;
  private output: GainNode | null = null;
  private encoder: OpusEncoderHandle | null = null;
  private decoder: OpusDecoderHandle | null = null;
  private scheduler: PlaybackOutputScheduler | null = null;
  private captureSamples: Float32Array<ArrayBufferLike> = new Float32Array(0);
  private inputSequence = 0;
  private microphoneMuted = false;
  private speakerMuted = false;
  private captureStreaming = true;
  private closed = false;

  constructor(private readonly events: LiveVoiceAudioEvents = {}) {}

  get stoppedGeneration(): number {
    return this.scheduler?.stoppedGeneration ?? -1;
  }

  static supportsNativeOpus(): boolean {
    return typeof AudioEncoder === "function" && typeof AudioDecoder === "function";
  }

  async start(): Promise<{ echoCancellation: boolean; sampleRate: number }> {
    if (this.context) return { echoCancellation: true, sampleRate: this.context.sampleRate };
    this.closed = false;
    const capability = assessMicrophoneCapability();
    if (!capability.canCapture) {
      throw new Error(formatVoiceMicrophoneError(null, capability));
    }
    let opened: { stream: MediaStream; usedFallback: boolean };
    try {
      opened = await openMicrophone();
    } catch (error) {
      throw new Error(formatVoiceMicrophoneError(error, capability));
    }
    this.stream = opened.stream;
    try {
      const context = new AudioContext({
        latencyHint: "interactive",
        sampleRate: VOICE_INPUT_SAMPLE_RATE,
      });
      this.context = context;
      const output = context.createGain();
      output.gain.value = this.speakerMuted ? 0 : 1;
      output.connect(context.destination);
      this.output = output;
      this.scheduler = new PlaybackOutputScheduler(
        {
          currentTime: () => context.currentTime,
          schedule: (samples, startAt, onEnded) => {
            const buffer = context.createBuffer(1, samples.length, VOICE_OUTPUT_SAMPLE_RATE);
            buffer.copyToChannel(samples as Float32Array<ArrayBuffer>, 0);
            const node = context.createBufferSource();
            node.buffer = buffer;
            node.connect(output);
            node.onended = onEnded;
            node.start(startAt);
            return {
              stop: (when) => node.stop(when),
              clearOnEnded: () => {
                node.onended = null;
              },
            };
          },
        },
        {
          onPlaybackAck: (generation, sequence) =>
            this.events.onPlaybackAck?.(generation, sequence),
          onPlaybackStopped: () => this.events.onPlaybackStopped?.(),
          onPlaybackIdle: () => this.events.onPlaybackIdle?.(),
        }
      );
      this.captureSink = context.createGain();
      this.captureSink.gain.value = 0;
      this.captureSink.connect(context.destination);
      this.source = context.createMediaStreamSource(this.stream);
      this.encoder = await createEncoder({
        sampleRate: VOICE_INPUT_SAMPLE_RATE,
        channels: 1,
        frameSize: 960,
        application: Application.Voip,
        bitrate: 24_000,
        complexity: 5,
        signal: Signal.Voice,
      });
      this.decoder = await createDecoder({
        sampleRate: VOICE_OUTPUT_SAMPLE_RATE,
        channels: 1,
        maxFrameSize: 480,
      });
      await context.resume();
      if (audioWorkletFor(context) && typeof AudioWorkletNode === "function") {
        await this.startWorklet(context);
      } else {
        this.startScriptProcessor(context);
      }
      const echoCancellation = this.stream
        .getAudioTracks()
        .every((track) => track.getSettings().echoCancellation !== false);
      return { echoCancellation, sampleRate: context.sampleRate };
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  setMicrophoneMuted(muted: boolean): void {
    this.microphoneMuted = muted;
    for (const track of this.stream?.getAudioTracks() ?? []) track.enabled = !muted;
  }

  setSpeakerMuted(muted: boolean): void {
    this.speakerMuted = muted;
    if (this.output) this.output.gain.value = muted ? 0 : 1;
  }

  /**
   * Controls whether captured microphone frames are encoded and emitted upstream.
   * Used in Push-to-Talk mode so audio is only transmitted during an active press
   * with zero pre-press buffered audio leakage.
   */
  setCaptureStreaming(enabled: boolean): void {
    this.captureStreaming = enabled;
    if (!enabled) {
      this.captureSamples = new Float32Array(0);
    }
  }

  handleOutputFrame(bytes: Uint8Array): void {
    if (this.closed || !this.decoder || !this.scheduler) return;
    const frame = decodeVoiceFrame(bytes, "output");
    if (frame.generation <= this.scheduler.stoppedGeneration) return;
    const pcm = this.decoder.decode(frame.payload, { frameSize: 480 });
    const samples = new Float32Array(pcm.length);
    for (let index = 0; index < pcm.length; index += 1) samples[index] = pcm[index]! / 32768;
    this.scheduler.enqueueFrame(frame.generation, frame.sequence, samples);
  }

  holdPlayback(generation: number): boolean {
    return this.scheduler?.hold(generation) ?? false;
  }

  resumePlayback(generation: number): boolean {
    return this.scheduler?.resume(generation) ?? false;
  }

  stopPlayback(stoppedGeneration?: number): void {
    this.scheduler?.stop(stoppedGeneration);
  }

  async close(): Promise<void> {
    if (this.closed && !this.context && !this.stream) return;
    this.closed = true;
    this.scheduler?.close();
    this.scheduler = null;
    this.processor?.disconnect();
    this.source?.disconnect();
    this.captureSink?.disconnect();
    this.output?.disconnect();
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    this.encoder?.free();
    this.decoder?.free();
    await this.context?.close().catch(() => undefined);
    this.processor = null;
    this.source = null;
    this.captureSink = null;
    this.output = null;
    this.stream = null;
    this.context = null;
    this.encoder = null;
    this.decoder = null;
    this.captureSamples = new Float32Array(0);
    this.inputSequence = 0;
  }

  private async startWorklet(context: AudioContext): Promise<void> {
    const source = this.source;
    const sink = this.captureSink;
    const audioWorklet = audioWorkletFor(context);
    if (!source || !sink || !audioWorklet)
      throw new Error(translateCurrent("Voice capture graph is unavailable"));
    await audioWorklet.addModule(resolveCaptureWorkletUrl());
    const node = new AudioWorkletNode(context, "outcomego-voice-capture", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
    });
    node.port.onmessage = (event: MessageEvent<Float32Array>) =>
      this.pushSamples(event.data, context.sampleRate);
    source.connect(node);
    node.connect(sink);
    this.processor = node;
  }

  private startScriptProcessor(context: AudioContext): void {
    const source = this.source;
    const sink = this.captureSink;
    if (!source || !sink) throw new Error(translateCurrent("Voice capture graph is unavailable"));
    const processor = context.createScriptProcessor(960, 1, 1);
    processor.onaudioprocess = (event) =>
      this.pushSamples(event.inputBuffer.getChannelData(0), context.sampleRate);
    source.connect(processor);
    processor.connect(sink);
    this.processor = processor;
  }

  private pushSamples(samples: Float32Array<ArrayBufferLike>, inputRate: number): void {
    if (this.closed || !this.encoder) return;
    if (!this.captureStreaming) {
      if (this.captureSamples.length > 0) this.captureSamples = new Float32Array(0);
      return;
    }
    const normalized =
      inputRate === VOICE_INPUT_SAMPLE_RATE
        ? samples
        : resample(samples, inputRate, VOICE_INPUT_SAMPLE_RATE);
    this.captureSamples = appendSamples(
      this.captureSamples,
      this.microphoneMuted ? new Float32Array(normalized.length) : normalized
    );
    while (this.captureSamples.length >= 960) {
      const frameSamples = this.captureSamples.slice(0, 960);
      this.captureSamples = this.captureSamples.slice(960);
      const packet = this.encoder.encodeFloat(frameSamples);
      this.events.onFrame?.(
        encodeVoiceFrame({
          kind: "input",
          version: 1,
          generation: 0,
          sequence: this.inputSequence++,
          timestampMs: Math.round(performance.now()),
          payload: packet,
        })
      );
    }
  }
}

function appendSamples(
  left: Float32Array<ArrayBufferLike>,
  right: Float32Array<ArrayBufferLike>
): Float32Array<ArrayBufferLike> {
  const result = new Float32Array(left.length + right.length);
  result.set(left);
  result.set(right, left.length);
  return result;
}

function resample(
  samples: Float32Array<ArrayBufferLike>,
  inputRate: number,
  outputRate: number
): Float32Array<ArrayBufferLike> {
  if (samples.length === 0 || inputRate === outputRate) return samples;
  const length = Math.max(1, Math.round((samples.length * outputRate) / inputRate));
  const result = new Float32Array(length);
  for (let index = 0; index < length; index += 1) {
    const position = (index * inputRate) / outputRate;
    const left = Math.min(samples.length - 1, Math.floor(position));
    const right = Math.min(samples.length - 1, left + 1);
    const fraction = position - left;
    result[index] = samples[left]! * (1 - fraction) + samples[right]! * fraction;
  }
  return result;
}

function audioWorkletFor(context: AudioContext): AudioWorklet | undefined {
  return (context as AudioContext & { audioWorklet?: AudioWorklet }).audioWorklet;
}
