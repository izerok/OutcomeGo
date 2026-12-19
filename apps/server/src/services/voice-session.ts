import type { ServerWebSocket, WebSocketHandler } from "bun";
import {
  decodeVoiceFrame,
  VOICE_INPUT_SAMPLE_RATE,
  VOICE_OUTPUT_SAMPLE_RATE,
  VOICE_FRAME_MS,
  VOICE_MAX_FRAME_BYTES,
  type VoiceControlMessage,
} from "@outcomego/contracts";
import { VoiceMediaQueue } from "./voice-media";

export interface VoiceConnectionData {
  sessionId: string;
  connection: VoiceSessionConnection;
}

export const VOICE_MAX_INPUT_QUEUE_FRAMES = 50;

export interface VoiceSessionConnectionOptions {
  sessionId: string;
  onHello: (echoCancellation: boolean, message: Extract<VoiceControlMessage, { type: "hello" }>) => Promise<void>;
  onControl: (message: VoiceControlMessage) => Promise<void>;
  onInputFrame: (bytes: Uint8Array) => Promise<void>;
  onClose: (reason: string) => Promise<void>;
  maxInputQueueFrames?: number;
}

const FAST_PATH_CONTROLS = new Set<string>(["ping", "playback.ack", "stop", "cancel_turn"]);

export class VoiceSessionConnection {
  private socket: ServerWebSocket<VoiceConnectionData> | null = null;
  private serverSequence = 0;
  private lastClientSequence = -1;
  private closed = false;
  private readonly outputWaiters = new Set<() => void>();
  private readonly inputQueue: Array<{ kind: "audio" | "control"; run: () => Promise<void>; settle: () => void }> = [];
  private queuedAudioFrames = 0;
  private drainingInput = false;
  private initializing = false;
  readonly media = new VoiceMediaQueue();

  constructor(private readonly options: VoiceSessionConnectionOptions) {}

  get isClosed() { return this.closed; }
  get pendingInputFrames() { return this.queuedAudioFrames; }

  attach(socket: ServerWebSocket<VoiceConnectionData>) { this.socket = socket; }

  send(message: Record<string, unknown>) {
    if (this.closed || !this.socket) return;
    const payload = JSON.stringify({ ...message, version: 1, sessionId: this.options.sessionId, sequence: this.serverSequence++ });
    if (payload.length > 64 * 1024) { this.close(1009, "Voice control message is too large"); return; }
    if (this.socket.send(payload) === 0) this.close(1013, "Voice client is too slow");
  }

  sendAudio(frame: Uint8Array) {
    if (this.closed || !this.socket) return;
    if (frame.byteLength > VOICE_MAX_FRAME_BYTES || this.socket.send(frame) === 0) this.close(1013, "Voice client is too slow");
  }

  async queueAudio(packet: Uint8Array, timestampMs: number) {
    const generation = this.media.currentGeneration;
    while (!this.closed && generation === this.media.currentGeneration && (this.media.isHeld || this.media.bufferedMs + 20 > 2_000)) {
      await new Promise<void>(resolve => this.outputWaiters.add(resolve));
    }
    if (this.closed || generation !== this.media.currentGeneration) return;
    this.media.push(packet, timestampMs);
    for (const frame of this.media.takeSendable(this.media.playbackPositionMs)) this.sendAudio(frame);
  }

  holdOutput() {
    this.media.hold();
  }

  resumeOutput() {
    this.media.resume();
    this.wakeOutputWaiters();
    for (const frame of this.media.takeSendable(this.media.playbackPositionMs)) this.sendAudio(frame);
  }

  acknowledgePlayback(generation: number, sequence: number) {
    this.media.acknowledge(generation, sequence);
    if (!this.media.isHeld) {
      this.wakeOutputWaiters();
      for (const frame of this.media.takeSendable(this.media.playbackPositionMs)) this.sendAudio(frame);
    }
  }

  /**
   * Resolves true once the client has played the output up to `positionMs`, false if the output
   * generation ended first (the user cut in or the call closed). Gives up after `timeoutMs` and
   * resolves true, since a silent client must not hide text forever. Time spent held does not
   * consume the playback timeout.
   */
  async waitForPlayback(generation: number, positionMs: number, timeoutMs: number): Promise<boolean> {
    let remaining = timeoutMs;
    while (!this.closed) {
      if (this.media.currentGeneration !== generation) return false;
      if (this.media.playbackPositionMs >= positionMs) return true;
      if (this.media.isHeld) {
        await new Promise<void>(resolve => this.outputWaiters.add(resolve));
        continue;
      }
      if (remaining <= 0) return true;
      const startedAt = Date.now();
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); this.outputWaiters.delete(done); resolve(); };
        const timer = setTimeout(done, remaining);
        this.outputWaiters.add(done);
      });
      if (!this.media.isHeld) {
        remaining -= Math.max(0, Date.now() - startedAt);
      }
    }
    return false;
  }

  /**
   * Ends the current output generation and returns the one that was stopped. Clients drop
   * every frame at or below the reported value, so reporting the new generation would
   * silence all audio that follows.
   */
  stopOutputGeneration() {
    const stopped = this.media.currentGeneration;
    this.media.stopGeneration();
    this.wakeOutputWaiters();
    return stopped;
  }

  private wakeOutputWaiters() {
    for (const resolve of this.outputWaiters) resolve();
    this.outputWaiters.clear();
  }

  private enqueueInput(kind: "audio" | "control", run: () => Promise<void>): Promise<void> {
    if (this.closed) return Promise.resolve();
    const limit = this.options.maxInputQueueFrames ?? VOICE_MAX_INPUT_QUEUE_FRAMES;
    if (kind === "audio") {
      if (this.initializing && this.queuedAudioFrames >= limit) {
        const oldest = this.inputQueue.findIndex(item => item.kind === "audio");
        if (oldest < 0) return Promise.resolve();
        this.inputQueue.splice(oldest, 1)[0]!.settle();
        this.queuedAudioFrames--;
      }
      if (this.queuedAudioFrames >= limit) {
        this.send({
          type: "error",
          code: "voice_input_overflow",
          message: "Voice input queue overflowed",
          retryable: true,
        });
        void this.close(1013, "Voice input queue overflowed");
        return Promise.resolve();
      }
      this.queuedAudioFrames += 1;
    }
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      this.inputQueue.push({
        kind,
        settle,
        run: async () => {
          try {
            if (!this.closed) await run();
            settle();
          } catch (error) {
            if (!settled) {
              settled = true;
              reject(error);
            }
          }
        },
      });
      if (!this.drainingInput) void this.drainInputQueue();
    });
  }

  private async drainInputQueue(): Promise<void> {
    if (this.drainingInput) return;
    this.drainingInput = true;
    try {
      while (!this.closed && this.inputQueue.length > 0) {
        const item = this.inputQueue.shift()!;
        if (item.kind === "audio") this.queuedAudioFrames = Math.max(0, this.queuedAudioFrames - 1);
        await item.run();
      }
    } finally {
      if (this.closed) {
        for (const item of this.inputQueue.splice(0)) item.settle();
        this.queuedAudioFrames = 0;
      }
      this.drainingInput = false;
    }
  }

  async message(message: string | Uint8Array) {
    if (this.closed) return;
    if (typeof message !== "string") {
      await this.enqueueInput("audio", () => this.options.onInputFrame(message));
      return;
    }
    let parsed: VoiceControlMessage;
    try { parsed = JSON.parse(message) as VoiceControlMessage; } catch { this.close(1003, "Invalid voice control message"); return; }
    if (!parsed || parsed.version !== 1 || parsed.sessionId !== this.options.sessionId || !Number.isSafeInteger(parsed.sequence) || parsed.sequence <= this.lastClientSequence) {
      this.close(1008, "Invalid voice control sequence"); return;
    }
    this.lastClientSequence = parsed.sequence;
    if (FAST_PATH_CONTROLS.has(parsed.type)) {
      await this.options.onControl(parsed);
      return;
    }
    if (parsed.type === "hello") {
      if (this.initializing) return;
      this.initializing = true;
      await this.enqueueInput("control", async () => {
        try { await this.options.onHello(parsed.echoCancellation !== false, parsed); }
        finally { this.initializing = false; }
      });
      return;
    }
    await this.enqueueInput("control", () => this.options.onControl(parsed));
  }

  async close(code = 1000, reason = "Voice session closed") {
    if (this.closed) return;
    this.closed = true;
    for (const item of this.inputQueue.splice(0)) item.settle();
    this.queuedAudioFrames = 0;
    this.wakeOutputWaiters();
    this.socket?.close(code, reason);
    this.socket = null;
    await this.options.onClose(reason);
  }

  static handler(): WebSocketHandler<VoiceConnectionData> {
    return {
      maxPayloadLength: VOICE_MAX_FRAME_BYTES,
      backpressureLimit: 2 * 1024 * 1024,
      closeOnBackpressureLimit: true,
      idleTimeout: 60,
      sendPings: true,
      open: socket => socket.data.connection.attach(socket),
      message: (socket, message) => void socket.data.connection.message(message as string | Uint8Array).catch(error => {
        socket.data.connection.send({
          type: "error",
          code: "voice_stream_failed",
          message: error instanceof Error ? error.message : "Voice input processing failed",
          retryable: true,
        });
        void socket.data.connection.close(1011, "Voice session failed");
      }),
      close: socket => void socket.data.connection.close(),
    };
  }
}

export const voiceAudioConfig = (sampleRate: number) => ({ codec: "opus" as const, sampleRate, channels: 1 as const, frameMs: VOICE_FRAME_MS as 20, maxFrameBytes: VOICE_MAX_FRAME_BYTES });
export const voiceInputConfig = () => voiceAudioConfig(VOICE_INPUT_SAMPLE_RATE);
export const voiceOutputConfig = () => voiceAudioConfig(VOICE_OUTPUT_SAMPLE_RATE);

