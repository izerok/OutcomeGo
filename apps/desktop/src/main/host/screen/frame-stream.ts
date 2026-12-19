import WsWebSocket from "ws";
import { HOST_SCREEN_STREAM_PROTOCOL } from "@outcomego/contracts/desktop-capability-names";
import {
  type HostScreenStreamEndReason,
  type ScreenConfirmationEvent,
  type HostScreenStreamFrameMessage,
  type HostScreenStreamSessionEndMessage,
} from "@outcomego/contracts/host-screen";
import type { DesktopEnrollmentConnection } from "../machine-enrollment";
import type { ScreenBackend, ScreenCapturedFrame, ScreenDisplay } from "./backend";
import { DEFAULT_MAX_FRAME_WIDTH, displayTopologyKey, selectDisplay } from "./geometry";
import {
  ChangeGatedFrameFilter,
  DEFAULT_DEBOUNCE_MS,
  DEFAULT_LUMA_DIFF_THRESHOLD,
  DEFAULT_MIN_CHANGED_TILES,
  DEFAULT_MIN_SEND_INTERVAL_MS,
  fallbackLumaSampleFromEncoded,
  type ChangeGatedFrameFilterOptions,
} from "./pixel-diff";

export interface StreamFrameReference {
  seq: number;
  capturedAt: number;
  display: number;
  width: number;
  height: number;
  topologyKey: string;
}

const VOICE_FRAME_INTERVAL_MS = 1000;

/** Default continuous capture cadence (100 ms = 10 fps sampling, matching experiment 0.5). */
export const DEFAULT_STREAM_CAPTURE_INTERVAL_MS = 100;

/** Transport sink for outbound change-gated HostScreen frames. */
export interface ScreenFrameStreamSink {
  confirmation?(event: ScreenConfirmationEvent): void;
  /** Opens or readies the underlying channel when a screen session starts. */
  start?(): void;
  /** Transmits one gated frame; returns true if accepted/sent. */
  sendFrame(message: HostScreenStreamFrameMessage): boolean | Promise<boolean>;
  /** Notifies the remote peer that streaming stopped and releases transport resources. */
  stop(reason?: HostScreenStreamEndReason): void;
}

export interface HostScreenFrameStreamOptions {
  backend: ScreenBackend;
  sink: ScreenFrameStreamSink;
  /** Optional gate checked before each capture tick (e.g. desktop setting switch). */
  isEnabled?: () => boolean | Promise<boolean>;
  onVoicePermissionLost?: () => void;
  /** Capture sampling interval in ms (default 100 ms = 10 fps). */
  captureIntervalMs?: number;
  /** Target max width for encoded JPEG frames (default 1280). */
  maxFrameWidth?: number;
  /** Change-gating parameters (default: luma > 6, >= 3 tiles, 150 ms debounce, <= 2 fps). */
  filter?: ChangeGatedFrameFilterOptions;
  /** Clock function for deterministic timing in tests. */
  now?: () => number;
}

export interface HostScreenFrameStreamStats {
  active: boolean;
  captures: number;
  sentFrames: number;
  sentBytes: number;
  droppedUnchanged: number;
  droppedBelowThreshold: number;
  droppedDebouncing: number;
  droppedRateLimited: number;
}

const buildFallbackLumaSample = (frame: ScreenCapturedFrame): Uint8Array =>
  fallbackLumaSampleFromEncoded(frame.width, frame.height, frame.data);

/**
 * Session-scoped, change-gated frame streamer (Task 3.1):
 * - Captures continuously while the screen session is active.
 * - Compares real 128x72 grayscale pixels via ChangeGatedFrameFilter (no OS dirty rects).
 * - Lazily encodes JPEG only for frames that pass the change gate (<= 2 fps).
 * - Stops immediately on session end, switch off, emergency stop, suspend, or revocation.
 */
export class HostScreenFrameStream {
  private voiceActive = false;
  private latest: StreamFrameReference | null = null;

  confirmation(event: ScreenConfirmationEvent) {
    this.options.sink.confirmation?.(event);
  }

  setVoiceActive(active: boolean): void {
    this.voiceActive = active;
  }

  latestReference(): StreamFrameReference | null {
    return this.latest?.display === this.targetDisplayIndex || this.targetDisplayIndex === undefined
      ? this.latest : null;
  }

  private active = false;
  private paused = false;
  private loopAbort: AbortController | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<boolean> | null = null;
  private seq = 0;
  private targetDisplayIndex: number | undefined = undefined;
  private activeDisplayId: string | null = null;
  private generation = 0;

  private readonly filter: ChangeGatedFrameFilter;
  private readonly captureIntervalMs: number;
  private readonly maxFrameWidth: number;
  private readonly now: () => number;

  private statsData: Omit<HostScreenFrameStreamStats, "active"> = {
    captures: 0,
    sentFrames: 0,
    sentBytes: 0,
    droppedUnchanged: 0,
    droppedBelowThreshold: 0,
    droppedDebouncing: 0,
    droppedRateLimited: 0,
  };

  constructor(private readonly options: HostScreenFrameStreamOptions) {
    this.captureIntervalMs = Math.max(
      1,
      options.captureIntervalMs ?? DEFAULT_STREAM_CAPTURE_INTERVAL_MS
    );
    this.maxFrameWidth = options.maxFrameWidth ?? DEFAULT_MAX_FRAME_WIDTH;
    this.now = options.now ?? (() => Date.now());
    this.filter = new ChangeGatedFrameFilter({
      lumaThreshold: options.filter?.lumaThreshold ?? DEFAULT_LUMA_DIFF_THRESHOLD,
      minChangedTiles: options.filter?.minChangedTiles ?? DEFAULT_MIN_CHANGED_TILES,
      debounceMs: options.filter?.debounceMs ?? DEFAULT_DEBOUNCE_MS,
      minSendIntervalMs: options.filter?.minSendIntervalMs ?? DEFAULT_MIN_SEND_INTERVAL_MS,
      emitInitialFrame: options.filter?.emitInitialFrame ?? true,
    });
  }

  isActive(): boolean {
    return this.active;
  }

  stats(): HostScreenFrameStreamStats {
    return { active: this.active, ...this.statsData };
  }

  /** Selects which display index the continuous stream tracks (defaults to primary display). */
  setDisplayIndex(displayIndex?: number): void {
    this.targetDisplayIndex = displayIndex;
  }

  /** Starts continuous change-gated capture for an active screen session. */
  start(displayIndex?: number): void {
    if (displayIndex !== undefined) {
      this.targetDisplayIndex = displayIndex;
    }
    if (this.active) return;
    this.active = true;
    this.paused = false;
    this.generation += 1;
    this.latest = null;
    this.activeDisplayId = null;
    this.filter.reset();
    this.loopAbort = new AbortController();
    this.options.sink.start?.();
    this.scheduleNextTick(0, this.generation);
  }

  /** Temporarily pauses periodic capture ticks without disconnecting the stream (e.g. during stability polling). */
  pause(): void {
    if (!this.active || this.paused) return;
    this.paused = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** Resumes periodic capture ticks after a temporary pause. */
  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    if (this.active && !this.inFlight && !this.timer) {
      this.scheduleNextTick(this.captureIntervalMs, this.generation);
    }
  }

  /** Immediately stops capture, cancels any in-flight capture, and closes the transport sink. */
  stop(reason: HostScreenStreamEndReason = "idle"): void {
    if (!this.active && !this.loopAbort && !this.timer) return;
    this.active = false;
    this.paused = false;
    this.generation += 1;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.loopAbort?.abort();
    this.loopAbort = null;
    this.latest = null;
    this.activeDisplayId = null;
    this.filter.reset();
    this.voiceActive = false;
    this.options.sink.stop(reason);
  }

  dispose(): void {
    this.stop("disposed");
  }

  /** Runs one deterministic capture + gate evaluation step (useful for both the loop and tests). */
  async captureOnce(signal: AbortSignal | undefined = this.loopAbort?.signal): Promise<boolean> {
    if (!this.active || this.paused || signal?.aborted) return false;
    if (this.options.isEnabled && !(await this.options.isEnabled())) {
      if (signal?.aborted) return false;
      this.stop("screen_off");
      return false;
    }
    if (!this.active || signal?.aborted) return false;

    const permissions = await this.options.backend.permissions();
    if (!this.active || signal?.aborted) return false;
    if (this.voiceActive && (!permissions.screenRecording || !permissions.accessibility)) {
      this.stop("screen_off");
      this.options.onVoicePermissionLost?.();
      return false;
    }
    if (!permissions.screenRecording) return false;

    const displays = await this.options.backend.displays();
    if (!displays.length || !this.active || signal?.aborted) return false;

    let display: ScreenDisplay;
    try {
      display = selectDisplay(displays, this.targetDisplayIndex);
    } catch {
      display = selectDisplay(displays);
      this.targetDisplayIndex = display.index;
    }

    const topologyKey = displayTopologyKey(displays);
    if (this.activeDisplayId !== null && (this.activeDisplayId !== display.id ||
        (this.latest && this.latest.topologyKey !== topologyKey))) {
      this.filter.reset();
    }
    this.activeDisplayId = display.id;

    let lumaSample: Uint8Array;
    let encodeFrame: () => ScreenCapturedFrame;
    if (this.options.backend.captureRaw) {
      const raw = await this.options.backend.captureRaw(display, this.maxFrameWidth, signal);
      lumaSample = raw.lumaSample;
      encodeFrame = raw.encode;
    } else {
      const captured = await this.options.backend.capture(display, this.maxFrameWidth, signal);
      lumaSample = captured.lumaSample ?? buildFallbackLumaSample(captured);
      encodeFrame = () => captured;
    }

    if (!this.active || signal?.aborted) return false;

    this.statsData.captures += 1;
    const timestamp = this.now();
    if (this.voiceActive && this.latest && timestamp - this.latest.capturedAt < VOICE_FRAME_INTERVAL_MS) {
      this.statsData.droppedRateLimited += 1;
      return false;
    }
    const decision = this.filter.evaluate(lumaSample, timestamp);

    if (!decision.shouldSend) {
      switch (decision.reason) {
        case "unchanged":
          this.statsData.droppedUnchanged += 1;
          break;
        case "below_area_threshold":
          this.statsData.droppedBelowThreshold += 1;
          break;
        case "debouncing":
          this.statsData.droppedDebouncing += 1;
          break;
        case "rate_limited":
          this.statsData.droppedRateLimited += 1;
          break;
        default:
          break;
      }
      return false;
    }

    const encoded = encodeFrame();
    if (!this.active || signal?.aborted) return false;

    const message: HostScreenStreamFrameMessage = {
      type: "frame",
      seq: ++this.seq,
      capturedAt: timestamp,
      display: display.index,
      width: encoded.width,
      height: encoded.height,
      displays: displays.length,
      mimeType: "image/jpeg",
      data: encoded.data,
      byteLength: encoded.byteLength,
      changedTiles: decision.diff.changedTiles,
      totalTiles: decision.diff.totalTiles,
    };

    // The sink may retain this frame until its socket opens. Keep only geometry here.
    this.latest = {
      seq: message.seq, capturedAt: timestamp, display: display.index,
      width: encoded.width, height: encoded.height, topologyKey,
    };
    const accepted = await this.options.sink.sendFrame(message);
    if (accepted) {
      this.statsData.sentFrames += 1;
      this.statsData.sentBytes += encoded.byteLength;
    }
    return accepted;
  }

  private scheduleNextTick(delayMs: number, generation: number): void {
    if (!this.active || this.paused || generation !== this.generation) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.active || this.paused || generation !== this.generation) return;
      const started = this.now();
      const signal = this.loopAbort?.signal;
      const run = this.captureOnce(signal)
        .catch(() => false)
        .finally(() => {
          if (this.inFlight === run) this.inFlight = null;
          if (!this.active || this.paused || generation !== this.generation) return;
          const elapsed = Math.max(0, this.now() - started);
          const nextDelay = Math.max(0, this.captureIntervalMs - elapsed);
          this.scheduleNextTick(nextDelay, generation);
        });
      this.inFlight = run;
    }, Math.max(0, delayMs));
    this.timer.unref?.();
  }
}

export interface ScreenStreamWebSocketLike {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "close", listener: (event: { code: number }) => void): void;
  addEventListener(type: "error", listener: () => void): void;
}

export interface DesktopScreenStreamClientOptions {
  machineId: string;
  /** Optional custom WebSocket factory (defaults to `ws` WebSocket with headers & subprotocol). */
  createWebSocket?: (
    url: string,
    options: { protocols: string[]; headers: Record<string, string> }
  ) => ScreenStreamWebSocketLike;
  /** Base reconnect delay while a screen session stays active (default 500 ms). */
  reconnectDelayMs?: number;
}

const defaultWebSocketFactory = (
  url: string,
  options: { protocols: string[]; headers: Record<string, string> }
): ScreenStreamWebSocketLike =>
  new WsWebSocket(url, options.protocols, {
    headers: options.headers,
    perMessageDeflate: false,
    handshakeTimeout: 5_000,
    followRedirects: false,
  }) as unknown as ScreenStreamWebSocketLike;

/**
 * Outbound desktop WebSocket client for `/api/v0/machines/channel/screen-stream`.
 * Mirrors DesktopBrowserNetwork's enrollment header auth and connects only while a screen session is active.
 */
export class DesktopScreenStreamClient implements ScreenFrameStreamSink {
  private connection: DesktopEnrollmentConnection | null = null;
  private socket: ScreenStreamWebSocketLike | null = null;
  private active = false;
  private pendingLatest: HostScreenStreamFrameMessage | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private generation = 0;

  private readonly createWebSocket: NonNullable<DesktopScreenStreamClientOptions["createWebSocket"]>;
  private readonly reconnectDelayMs: number;

  constructor(private readonly options: DesktopScreenStreamClientOptions) {
    this.createWebSocket = options.createWebSocket ?? defaultWebSocketFactory;
    this.reconnectDelayMs = options.reconnectDelayMs ?? 500;
  }

  /** Updates the server enrollment connection (called by DesktopMachineEnrollment.onConnection). */
  configure(connection: DesktopEnrollmentConnection | null): void {
    const same =
      this.connection?.serverUrl === connection?.serverUrl &&
      this.connection?.credential === connection?.credential &&
      this.connection?.connectionId === connection?.connectionId;
    if (same) return;

    this.connection = connection;
    this.closeSocket(false);
    if (!connection) {
      this.pendingLatest = null;
      return;
    }
    if (this.active) {
      this.connect();
    }
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    this.reconnectAttempt = 0;
    if (this.connection) {
      this.connect();
    }
  }

  private pendingConfirmation?: ScreenConfirmationEvent;
  confirmation(event: ScreenConfirmationEvent) {
    if (!this.active) return;
    this.pendingConfirmation = event;
    if (this.socket?.readyState === 1) {
      try {
        this.socket.send(JSON.stringify(event));
        if (event.status === "resolved") this.pendingConfirmation = undefined;
      } catch { /* Retry on reconnect. */ }
    }
  }

  sendFrame(message: HostScreenStreamFrameMessage): boolean {
    if (!this.active) return false;
    if (!this.socket || this.socket.readyState !== 1) {
      // Keep only the freshest frame while connecting so slow/reconnecting links never queue stale frames.
      this.pendingLatest = message;
      if (this.connection && !this.socket && !this.reconnectTimer) {
        this.connect();
      }
      return false;
    }
    if (this.socket.bufferedAmount > 1024 * 1024) {
      // Drop under backpressure and keep latest frame only.
      this.pendingLatest = message;
      return false;
    }
    try {
      this.socket.send(JSON.stringify(message));
      this.pendingLatest = null;
      return true;
    } catch {
      this.pendingLatest = message;
      return false;
    }
  }

  stop(reason: HostScreenStreamEndReason = "idle"): void {
    this.active = false;
    this.pendingConfirmation = undefined;
    this.pendingLatest = null;
    this.clearReconnectTimer();
    const socket = this.socket;
    if (socket && socket.readyState === 1) {
      const endMessage: HostScreenStreamSessionEndMessage = { type: "session_end", reason };
      try {
        socket.send(JSON.stringify(endMessage));
      } catch {
        // Ignore send errors while tearing down.
      }
    }
    this.closeSocket(true);
  }

  private connect(): void {
    const connection = this.connection;
    if (!this.active || !connection || this.socket) return;
    this.clearReconnectTimer();
    const generation = ++this.generation;
    const url = new URL(`${connection.serverUrl}/api/v0/machines/channel/screen-stream`);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const headers: Record<string, string> = {
      authorization: `Bearer ${connection.credential}`,
      "x-outcomego-machine-id": this.options.machineId,
      "x-outcomego-connection-id": connection.connectionId,
    };

    let socket: ScreenStreamWebSocketLike;
    try {
      socket = this.createWebSocket(url.href, {
        protocols: [HOST_SCREEN_STREAM_PROTOCOL],
        headers,
      });
    } catch {
      this.scheduleReconnect(generation);
      return;
    }
    this.socket = socket;

    socket.addEventListener("open", () => {
      if (this.socket !== socket || generation !== this.generation || !this.active) {
        try {
          socket.close(1000, "session ended");
        } catch {
          // Ignore close error.
        }
        return;
      }
      this.reconnectAttempt = 0;
      if (this.pendingConfirmation) this.confirmation(this.pendingConfirmation);
      if (this.pendingLatest) {
        const frame = this.pendingLatest;
        this.pendingLatest = null;
        this.sendFrame(frame);
      }
    });

    socket.addEventListener("close", (event) => {
      if (this.socket !== socket) return;
      this.socket = null;
      // Do not auto-reconnect if the server rejected authorization/policy (1008) or session stopped.
      if (!this.active || generation !== this.generation || event.code === 1008) return;
      this.scheduleReconnect(generation);
    });

    socket.addEventListener("error", () => {
      // Close event follows and handles reconnect/cleanup.
    });
  }

  private scheduleReconnect(generation: number): void {
    if (!this.active || !this.connection || generation !== this.generation) return;
    this.clearReconnectTimer();
    const delay = Math.min(5_000, this.reconnectDelayMs * 2 ** Math.min(this.reconnectAttempt++, 4));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.active || generation !== this.generation) return;
      this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private closeSocket(normal: boolean): void {
    this.generation += 1;
    this.clearReconnectTimer();
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    try {
      socket.close(normal ? 1000 : 1001, normal ? "screen session ended" : "reconfiguring");
    } catch {
      // Ignore already-closed sockets.
    }
  }
}

/**
 * Coordinates screen session and frame-stream teardown whenever desktop enrollment changes.
 * On disconnect/revocation (`connection === null`), immediately aborts in-flight actions,
 * releases held keys, hides the overlay banner, stops local frame capture, and closes the stream socket.
 */
export function handleScreenEnrollmentConnectionChange(
  connection: DesktopEnrollmentConnection | null,
  targets: {
    screenStreamClient?: Pick<DesktopScreenStreamClient, "configure"> | null;
    screenFrameStream?: Pick<HostScreenFrameStream, "stop"> | null;
    screenController?: {
      abortAll(reason: "screen_off" | "system_suspend" | "machine_disconnected"): void;
    } | null;
  }
): void {
  if (!connection) {
    targets.screenController?.abortAll("machine_disconnected");
    targets.screenFrameStream?.stop("revoked");
    targets.screenStreamClient?.configure(null);
    return;
  }
  targets.screenStreamClient?.configure(connection);
}
