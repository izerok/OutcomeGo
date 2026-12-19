import type {
  VoiceCapabilitiesView,
  VoiceFeature,
  VoiceScreenControlSet,
  VoiceInputMode,
  VoiceServerMessage,
  VoiceSessionTicketView,
  VoiceVadMode,
} from "@outcomego/contracts/voice";
import { API_BASE } from "../client/http";
import { resolveVoiceSocketUrl } from "../client/runtime-url";
import { translateCurrent } from "./i18n-catalog";

export const CLIENT_VOICE_FEATURES: readonly VoiceFeature[] = [
  "splitSpeech",
  "pauseOutput",
  "pushToTalk",
  "managedModels",
];

export const canOfferVoiceScreen = (platform: string | undefined, enterprise: boolean, machineId: string | null) =>
  platform === "darwin" && !enterprise && Boolean(machineId);

export const VOICE_INPUT_MODE_STORAGE_KEY = "outcomego:voice-input-mode";
export const VOICE_INPUT_MODE_CHANGE_EVENT = "outcomego:voice-input-mode-change";

export const readVoiceInputModePreference = (): VoiceInputMode => {
  try {
    return localStorage.getItem(VOICE_INPUT_MODE_STORAGE_KEY) === "hold" ? "hold" : "open";
  } catch {
    return "open";
  }
};

export const writeVoiceInputModePreference = (mode: VoiceInputMode): void => {
  try {
    localStorage.setItem(VOICE_INPUT_MODE_STORAGE_KEY, mode);
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event(VOICE_INPUT_MODE_CHANGE_EVENT));
    }
  } catch {
    /* Storage may be unavailable in restricted contexts. */
  }
};

export const subscribeVoiceInputModePreference = (listener: () => void): (() => void) => {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === VOICE_INPUT_MODE_STORAGE_KEY || event.key === null) listener();
  };
  window.addEventListener(VOICE_INPUT_MODE_CHANGE_EVENT, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(VOICE_INPUT_MODE_CHANGE_EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
};

export interface VoiceHelloOptions {
  /** Server capabilities advertised by GET /api/server-settings/voice; omitted for legacy servers. */
  capabilities?: VoiceCapabilitiesView;
  /** Explicit feature override; defaults to CLIENT_VOICE_FEATURES when capabilities is present. */
  features?: readonly VoiceFeature[];
  screenControl?: boolean;
  inputMode?: VoiceInputMode;
}

export interface VoiceNegotiationState {
  features: VoiceFeature[];
  inputMode: VoiceInputMode;
  vadMode: VoiceVadMode | null;
  vadFallbackReason: string | null;
}

export function buildHelloPayload(
  echoCancellation: boolean,
  options?: VoiceHelloOptions
): {
  type: "hello";
  echoCancellation: boolean;
  features?: VoiceFeature[];
  inputMode?: VoiceInputMode;
} {
  const features = options?.features
    ? [...options.features]
    : options?.capabilities
      ? [...CLIENT_VOICE_FEATURES]
      : undefined;
  if (features && options?.screenControl && !features.includes("screenControl")) features.push("screenControl");
  if (!features || features.length === 0) {
    return { type: "hello", echoCancellation };
  }
  return {
    type: "hello",
    echoCancellation,
    features,
    ...(options?.inputMode ? { inputMode: options.inputMode } : {}),
  };
}

export function parseReadyNegotiation(
  message: Extract<VoiceServerMessage, { type: "ready" }>
): VoiceNegotiationState {
  const known = new Set<string>([...CLIENT_VOICE_FEATURES, "screenControl"]);
  const features = (message.features ?? []).filter((item): item is VoiceFeature => known.has(item));
  const supportsPtt = features.includes("pushToTalk");
  const inputMode: VoiceInputMode =
    supportsPtt && message.inputMode === "hold" ? "hold" : "open";
  return {
    features,
    inputMode,
    vadMode: message.vadMode ?? null,
    vadFallbackReason: message.vadFallbackReason ?? null,
  };
}

export interface PttSnapshot {
  negotiated: boolean;
  inputMode: VoiceInputMode;
  activePressId: string | null;
  pressing: boolean;
}

/**
 * Pure push-to-talk lifecycle guard ensuring unique pressIds, deduplicating
 * repeated press/release/cancel events, and preventing stuck recordings on blur.
 */
export class PttController {
  private negotiated = false;
  private inputMode: VoiceInputMode = "open";
  private activePressId: string | null = null;
  private pressCounter = 0;

  constructor(private readonly createId: () => string = defaultPressId) {}

  configure(options: { negotiated: boolean; inputMode: VoiceInputMode }): void {
    this.negotiated = options.negotiated;
    this.inputMode = options.negotiated ? options.inputMode : "open";
    if (this.inputMode !== "hold") {
      this.activePressId = null;
    }
  }

  setInputMode(mode: VoiceInputMode): void {
    this.inputMode = this.negotiated ? mode : "open";
    if (this.inputMode !== "hold") {
      this.activePressId = null;
    }
  }

  startPress(): string | null {
    if (!this.negotiated || this.inputMode !== "hold" || this.activePressId !== null) {
      return null;
    }
    this.pressCounter += 1;
    const pressId = `ptt-${this.pressCounter}-${this.createId()}`;
    this.activePressId = pressId;
    return pressId;
  }

  endPress(expectedPressId?: string): string | null {
    if (this.activePressId === null) return null;
    if (expectedPressId !== undefined && expectedPressId !== this.activePressId) return null;
    const pressId = this.activePressId;
    this.activePressId = null;
    return pressId;
  }

  cancelPress(expectedPressId?: string): string | null {
    if (this.activePressId === null) return null;
    if (expectedPressId !== undefined && expectedPressId !== this.activePressId) return null;
    const pressId = this.activePressId;
    this.activePressId = null;
    return pressId;
  }

  handleWindowBlur(): string | null {
    return this.cancelPress();
  }

  handleVisibilityChange(hidden: boolean): string | null {
    return hidden ? this.cancelPress() : null;
  }

  shouldSendUplinkFrame(microphoneMuted: boolean): boolean {
    if (microphoneMuted) return false;
    if (this.inputMode === "hold") {
      return this.negotiated && this.activePressId !== null;
    }
    return true;
  }

  reset(): void {
    this.negotiated = false;
    this.inputMode = "open";
    this.activePressId = null;
  }

  getSnapshot(): PttSnapshot {
    return {
      negotiated: this.negotiated,
      inputMode: this.inputMode,
      activePressId: this.activePressId,
      pressing: this.activePressId !== null,
    };
  }
}

function defaultPressId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().slice(0, 8);
  }
  return Math.random().toString(36).slice(2, 10);
}

export interface LiveVoiceTransportEvents {
  onControl?: (message: VoiceServerMessage) => void;
  onAudio?: (frame: Uint8Array) => void;
  onClose?: (event: CloseEvent) => void;
  onError?: (error: unknown) => void;
  createSocket?: (url: string, protocols: string[]) => WebSocket;
}

export class LiveVoiceTransport {
  private socket: WebSocket | null = null;
  private stopped = false;
  private clientSequence = 0;
  private stoppedGeneration = -1;
  private negotiation: VoiceNegotiationState | null = null;

  constructor(
    private readonly ticket: VoiceSessionTicketView,
    private readonly events: LiveVoiceTransportEvents = {}
  ) {}

  get negotiatedState(): VoiceNegotiationState | null {
    return this.negotiation;
  }

  get lastStoppedGeneration(): number {
    return this.stoppedGeneration;
  }

  connect(): Promise<void> {
    this.stopped = false;
    this.negotiation = null;
    const url = resolveVoiceSocketUrl(API_BASE, this.ticket.path);
    return new Promise((resolve, reject) => {
      const socket = this.events.createSocket
        ? this.events.createSocket(url, [...this.ticket.protocols])
        : new WebSocket(url, this.ticket.protocols);
      socket.binaryType = "arraybuffer";
      socket.onopen = () => resolve();
      socket.onerror = (event) => {
        this.events.onError?.(event);
        reject(new Error(translateCurrent("Voice WebSocket failed")));
      };
      socket.onclose = (event) => this.events.onClose?.(event);
      socket.onmessage = (event) => {
        if (typeof event.data === "string") {
          try {
            const message = JSON.parse(event.data) as VoiceServerMessage;
            if (message.type === "ready") {
              this.negotiation = parseReadyNegotiation(message);
            } else if (message.type === "input.mode_ack" && this.negotiation && message.accepted) {
              this.negotiation = { ...this.negotiation, inputMode: message.mode };
            } else if (message.type === "audio.stopped" || message.type === "barge_in") {
              this.stoppedGeneration = Math.max(this.stoppedGeneration, message.generation);
            }
            this.events.onControl?.(message);
          } catch (error) {
            this.events.onError?.(error);
          }
          return;
        }
        const bytes = new Uint8Array(event.data as ArrayBuffer);
        if (bytes.byteLength >= 12) {
          const generation = new DataView(
            bytes.buffer,
            bytes.byteOffset,
            bytes.byteLength
          ).getUint32(4);
          if (generation <= this.stoppedGeneration) return;
        }
        this.events.onAudio?.(bytes);
      };
      this.socket = socket;
    });
  }

  hello(echoCancellation: boolean, options?: VoiceHelloOptions) {
    this.control(buildHelloPayload(echoCancellation, options));
  }

  ready() {
    this.control({ type: "client_ready" });
  }

  acknowledge(generation: number, frameSequence: number) {
    this.control({ type: "playback.ack", generation, frameSequence });
  }

  setScreenControl(enabled: boolean, machineId: string) {
    if (!this.negotiation?.features.includes("screenControl") || this.stopped) return;
    this.control({ type: "screen_control.set", enabled, machineId } satisfies VoiceScreenControlSet);
  }

  setInputMode(mode: VoiceInputMode) {
    this.control({ type: "input.mode", mode });
  }

  pttStart(pressId: string) {
    this.control({ type: "ptt.start", pressId });
  }

  pttEnd(pressId: string) {
    this.control({ type: "ptt.end", pressId });
  }

  pttCancel(pressId: string) {
    this.control({ type: "ptt.cancel", pressId });
  }

  cancelTurn(turnId?: string) {
    this.control({ type: "cancel_turn", ...(turnId ? { turnId } : {}) });
  }

  ping() {
    this.control({ type: "ping" });
  }

  stop() {
    this.stopped = true;
    this.control({ type: "stop" });
    this.socket?.close(1000, "Voice session stopped");
  }

  sendFrame(frame: Uint8Array) {
    if (this.negotiation && !this.stopped && this.socket?.readyState === WebSocket.OPEN) this.socket.send(frame);
  }

  private control(message: Record<string, unknown>) {
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    this.socket.send(
      JSON.stringify({
        ...message,
        version: 1,
        sessionId: this.ticket.id,
        sequence: this.clientSequence++,
      })
    );
  }
}
