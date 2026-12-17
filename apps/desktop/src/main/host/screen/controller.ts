import { randomUUID } from "node:crypto";
import type {
  HostScreenAxListItem,
  VoiceScreenAuthorization,
  ScreenConfirmationEvent,
  HostScreenAxListRequest,
  HostScreenAxListResponse,
  HostScreenVoiceSessionRequest,
  HostScreenVoiceSessionResponse,
  HostScreenSyncFrameRequest,
  HostScreenSyncFrameResponse,
  HostScreenActionInput,
  HostScreenAxActionInput,
  HostScreenFocusAppActionInput,
  HostScreenInput,
  HostScreenResponse,
  HostScreenStreamEndReason,
} from "@outcomego/contracts/host-screen";
import type {
  ScreenAccessibilityAction,
  ScreenAccessibilityElementInfo,
  ScreenBackend,
  ScreenCapturedFrame,
  ScreenInputAction,
  ScreenUserInputEvent,
} from "./backend";
import type { StreamFrameReference } from "./frame-stream";
import type { ScreenActionConfirmer } from "./confirmation";
import {
  assessHighRiskAction,
  DEFAULT_HIGH_RISK_RULE_CONFIG,
  normalizeHighRiskRuleConfig,
  type HighRiskRuleConfig,
} from "./risk-guard";
import {
  DEFAULT_MAX_FRAME_WIDTH,
  displayTopologyKey,
  framePointToGlobal,
  selectDisplay,
  targetFrameSize,
  type BotFrameGeometry,
} from "./geometry";
import {
  createHostScreenLogger,
  extractHostScreenReasonCode,
  type HostScreenLogger,
  type HostScreenReasonCode,
} from "./log";
import {
  resolveStabilityConfig,
  waitForStableScreen,
  type ScreenStabilityConfig,
} from "./stability";

export type ScreenSessionState = "idle" | "active" | "stopped";

export interface ScreenControlOverlay {
  update(state: ScreenSessionState): void;
  dispose?(): void;
}

export interface ScreenFrameStreamController {
  confirmation?(event: ScreenConfirmationEvent): void;
  setVoiceActive?(active: boolean): void;
  latestReference?(): StreamFrameReference | null;
  start(displayIndex?: number): void;
  setDisplayIndex(displayIndex?: number): void;
  pause?(): void;
  resume?(): void;
  stop(reason?: HostScreenStreamEndReason): void;
  dispose?(): void;
}

export interface ScreenControllerOptions {
  backend: ScreenBackend;
  machineId: string;
  getLabel: () => string | Promise<string>;
  isEnabled?: () => boolean | Promise<boolean>;
  onGrantMissing?: (missing: "screenRecording" | "accessibility") => void;
  overlay?: ScreenControlOverlay;
  /** Optional change-gated continuous frame stream bound to the active screen session (Task 3.1). */
  frameStream?: ScreenFrameStreamController;
  /** Countdown confirmation prompt for high-risk actions (send, delete, payment, credentials). */
  confirmer?: ScreenActionConfirmer;
  /** Supplies user-configurable high-risk rules (defaults to DEFAULT_HIGH_RISK_RULE_CONFIG). */
  getRiskRules?: () => HighRiskRuleConfig | Promise<HighRiskRuleConfig>;
  onStateChange?: (state: ScreenSessionState) => void;
  logger?: HostScreenLogger;
  /** Session ends after this many ms with no new HostScreen call (default 30_000). */
  sessionIdleMs?: number;
  /**
   * Legacy settle duration override (ms). Set to 0 to skip post-action stability waiting;
   * positive values act as the quiet duration unless `stability` is explicitly provided.
   */
  settleMs?: number;
  /** Pixel-comparison stability detection parameters (Task 3.2, replaces fixed 500 ms wait). */
  stability?: Partial<ScreenStabilityConfig>;
  /** Maximum interval between two real Escape presses to trigger emergency stop (default 1_000). */
  escapeWindowMs?: number;
  /** Cumulative real pointer movement in points required to trigger takeover (default 24). */
  takeoverMoveThreshold?: number;
  /** Target max width in pixels for captured frames (default 1280). */
  maxFrameWidth?: number;
  /** Clock function for deterministic timing in tests. */
  now?: () => number;
  /** Sleep function for deterministic timing in tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface ScreenExecuteRequest {
  botId: string;
  callId?: string;
  input: HostScreenInput;
}

type InterruptReason =
  | "user_stopped"
  | "user_took_over"
  | "screen_off"
  | "system_suspend"
  | "machine_disconnected";

interface ActiveRun {
  request: ScreenExecuteRequest;
  confirming?: boolean;
  abort: AbortController;
  driving: boolean;
  cumulativeMove: number;
  interruptReason?: InterruptReason;
}

interface QueuedExecution {
  execute: () => Promise<HostScreenResponse>;
  resolve: (value: HostScreenResponse) => void;
  reject: (error: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

const MAX_AX_ITEMS = 80;
const DEFAULT_SESSION_IDLE_MS = 30_000;
const DEFAULT_ESCAPE_WINDOW_MS = 1_000;
const DEFAULT_TAKEOVER_MOVE_THRESHOLD = 24;

const DRIVE_ACTIONS = new Set<HostScreenActionInput["action"]>([
  "click",
  "move",
  "drag",
  "type",
  "key",
  "scroll",
]);

const BACKGROUND_ACTIONS = new Set<
  HostScreenAxActionInput["action"] | HostScreenFocusAppActionInput["action"]
>([
  "ax_press",
  "ax_focus",
  "ax_insert_text",
  "focus_app",
]);

const isDriveAction = (action: HostScreenActionInput): boolean =>
  DRIVE_ACTIONS.has(action.action);

const isBackgroundAction = (
  action: HostScreenActionInput
): action is HostScreenAxActionInput | HostScreenFocusAppActionInput =>
  BACKGROUND_ACTIONS.has(
    action.action as HostScreenAxActionInput["action"] | HostScreenFocusAppActionInput["action"]
  );

const needsCoordinates = (action: HostScreenActionInput): boolean => {
  if (action.action === "drag") return true;
  return (
    (action.action === "click" ||
      action.action === "move" ||
      action.action === "scroll" ||
      action.action === "ax_press" ||
      action.action === "ax_focus" ||
      action.action === "ax_insert_text") &&
    action.x !== undefined &&
    action.y !== undefined
  );
};

const extractPrimaryAction = (input: HostScreenInput): HostScreenActionInput => {
  const { machineId: _machineId, display: _display, then: _then, description: _description, ...primary } =
    input;
  return primary as HostScreenActionInput;
};

const translateAction = (
  action: HostScreenActionInput,
  geometry: BotFrameGeometry | undefined
): ScreenInputAction => {
  const toGlobal = (x: number, y: number) => {
    if (!geometry) {
      throw new Error(
        "screenshot_required: No valid screenshot exists for this bot on this Mac. Take a screenshot first before using coordinates."
      );
    }
    return framePointToGlobal({ x, y }, geometry);
  };

  switch (action.action) {
    case "click": {
      const point =
        action.x !== undefined && action.y !== undefined ? toGlobal(action.x, action.y) : undefined;
      return {
        action: "click",
        ...(point ? { x: point.x, y: point.y } : {}),
        ...(action.button !== undefined ? { button: action.button } : {}),
        ...(action.count !== undefined ? { count: action.count } : {}),
        ...(action.modifiers !== undefined ? { modifiers: action.modifiers } : {}),
        ...(action.holdDurationMs !== undefined ? { holdDurationMs: action.holdDurationMs } : {}),
      };
    }
    case "move": {
      const point =
        action.x !== undefined && action.y !== undefined ? toGlobal(action.x, action.y) : undefined;
      return {
        action: "move",
        ...(point ? { x: point.x, y: point.y } : {}),
      };
    }
    case "drag": {
      const rawPoints = action.path?.length
        ? action.path
        : [
            { x: action.x!, y: action.y! },
            { x: action.x2!, y: action.y2! },
          ];
      return {
        action: "drag",
        path: rawPoints.map((point) => toGlobal(point.x, point.y)),
        ...(action.button !== undefined ? { button: action.button } : {}),
        ...(action.modifiers !== undefined ? { modifiers: action.modifiers } : {}),
      };
    }
    case "type":
      return { action: "type", text: action.text! };
    case "key":
      return {
        action: "key",
        key: action.key!,
        ...(action.modifiers !== undefined ? { modifiers: action.modifiers } : {}),
      };
    case "scroll": {
      const point =
        action.x !== undefined && action.y !== undefined ? toGlobal(action.x, action.y) : undefined;
      return {
        action: "scroll",
        ...(point ? { x: point.x, y: point.y } : {}),
        direction: action.direction!,
        ...(action.amount !== undefined ? { amount: action.amount } : {}),
        ...(action.modifiers !== undefined ? { modifiers: action.modifiers } : {}),
      };
    }
    default:
      throw new Error(`Unsupported Drive action: ${action.action}`);
  }
};

const translateAccessibilityAction = (
  action: HostScreenAxActionInput | HostScreenFocusAppActionInput,
  geometry: BotFrameGeometry | undefined
): ScreenAccessibilityAction => {
  if (action.action === "focus_app") {
    return {
      action: "focus_app",
      ...(action.app !== undefined ? { app: action.app } : {}),
      ...(action.bundleId !== undefined ? { bundleId: action.bundleId } : {}),
      ...(action.pid !== undefined ? { pid: action.pid } : {}),
    };
  }
  const point =
    action.x !== undefined && action.y !== undefined
      ? (() => {
          if (!geometry) {
            throw new Error(
              "screenshot_required: No valid screenshot exists for this bot on this Mac. Take a screenshot first before using coordinates."
            );
          }
          return framePointToGlobal({ x: action.x, y: action.y }, geometry);
        })()
      : undefined;

  const base = {
    ...(point ? { x: point.x, y: point.y } : {}),
    ...(action.target ? { target: { ...action.target } } : {}),
  };

  switch (action.action) {
    case "ax_press":
      return { action: "ax_press", ...base };
    case "ax_focus":
      return { action: "ax_focus", ...base };
    case "ax_insert_text":
      return {
        action: "ax_insert_text",
        text: action.text!,
        ...(action.replace !== undefined ? { replace: action.replace } : {}),
        ...base,
      };
  }
};

const createAbortError = (message = "The HostScreen request was aborted.") => {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
};

const sleepAbortable = (ms: number, signal?: AbortSignal): Promise<void> => {
  if (ms <= 0) {
    signal?.throwIfAborted();
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? createAbortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
};

const interruptError = (
  reason: InterruptReason,
  completed?: number,
  total?: number
): Error => {
  const progress =
    completed !== undefined && total !== undefined && completed > 0
      ? ` ${completed} of ${total} action(s) had already completed; do not replay them.`
      : "";
  switch (reason) {
    case "user_stopped":
      return new Error(
        `user_stopped: The user stopped screen control on this Mac.${progress} Do not retry until the user clicks Resume on the Mac.`
      );
    case "user_took_over":
      return new Error(
        `user_took_over: The user took over the mouse or keyboard on this Mac.${progress} Take a fresh screenshot to inspect the current screen before continuing.`
      );
    case "screen_off":
      return new Error(
        `screen_off: Screen control was turned off in this Mac's settings.${progress} Do not retry while it stays off.`
      );
    case "system_suspend":
      return new Error(
        `system_suspend: This Mac went to sleep while screen control was running.${progress} Inspect the current screen after the Mac wakes up before continuing.`
      );
    case "machine_disconnected":
      return new Error(
        `machine_disconnected: This Mac disconnected from the server while screen control was running.${progress} Inspect the current screen after reconnecting before continuing.`
      );
  }
};

/**
 * Single desktop entry point for HostScreen:
 * - Serializes concurrent calls across bots with AbortSignal-aware queueing.
 * - Tracks per-bot frame geometry and invalidates stale frames on display change or user takeover.
 * - Manages the 30-second screen session, overlay visibility, Esc×2 emergency stop, and metadata logs.
 */
export class ScreenController {
  private readonly voiceSessions = new Map<string, number>();
  private nextVoiceEpoch = 0;
  private voiceMove = 0;

  private assertVoice({ voiceSessionId, voiceAuthEpoch }: VoiceScreenAuthorization) {
    if (voiceSessionId === undefined && voiceAuthEpoch === undefined) return;
    if (!voiceSessionId || !voiceAuthEpoch || this.sessionState !== "active" ||
        this.voiceSessions.get(voiceSessionId) !== voiceAuthEpoch) {
      throw new Error("screen_voice_session_revoked");
    }
  }
  private interruptEpoch = 0;
  private sessionState: ScreenSessionState = "idle";
  private readonly frames = new Map<string, BotFrameGeometry & { voiceAuthEpoch?: number; frameSeq?: number }>();
  private readonly queue: QueuedExecution[] = [];
  private processing = false;
  private currentRun: ActiveRun | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private monitoringActive = false;
  private monitorUnavailableMessage: string | null = null;
  private escapeTimestamps: number[] = [];
  private disposed = false;

  private readonly logger: HostScreenLogger;
  private readonly sessionIdleMs: number;
  private readonly stabilityConfig: ScreenStabilityConfig;
  private readonly escapeWindowMs: number;
  private readonly takeoverMoveThreshold: number;
  private readonly maxFrameWidth: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly unsubscribes: Array<() => void> = [];

  constructor(private readonly options: ScreenControllerOptions) {
    this.logger = options.logger ?? createHostScreenLogger();
    this.sessionIdleMs = options.sessionIdleMs ?? DEFAULT_SESSION_IDLE_MS;
    this.stabilityConfig = resolveStabilityConfig(options.stability, options.settleMs);
    this.escapeWindowMs = options.escapeWindowMs ?? DEFAULT_ESCAPE_WINDOW_MS;
    this.takeoverMoveThreshold = options.takeoverMoveThreshold ?? DEFAULT_TAKEOVER_MOVE_THRESHOLD;
    this.maxFrameWidth = options.maxFrameWidth ?? DEFAULT_MAX_FRAME_WIDTH;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? sleepAbortable;

    this.unsubscribes.push(
      this.options.backend.onUserInput((event) => this.handleUserInput(event)),
      this.options.backend.onEscapeTwice(() => this.handleEscapeTwice())
    );
    if (this.options.backend.onMonitoringLost) {
      this.unsubscribes.push(
        this.options.backend.onMonitoringLost((reason) => this.handleMonitoringLost(reason))
      );
    }
  }

  state(): ScreenSessionState {
    return this.sessionState;
  }

  /** Returns the latest stored frame geometry for a bot (for diagnostics/tests). */
  frameFor(botId: string): BotFrameGeometry | undefined {
    const geometry = this.frames.get(botId);
    return geometry ? { ...geometry, bounds: { ...geometry.bounds } } : undefined;
  }

  private async checkScreenAccess(): Promise<void> {
    if (this.disposed || (this.options.isEnabled && !(await this.options.isEnabled()))) {
      throw interruptError("screen_off");
    }
    if (this.sessionState === "stopped") throw interruptError("user_stopped");
    const grants = await this.options.backend.permissions();
    if (!grants.screenRecording || !grants.accessibility) {
      this.options.onGrantMissing?.(!grants.screenRecording ? "screenRecording" : "accessibility");
      throw new Error("permission_missing");
    }
  }

  async voiceSession(
    { action, voiceSessionId, voiceAuthEpoch }: HostScreenVoiceSessionRequest, signal?: AbortSignal
  ): Promise<HostScreenVoiceSessionResponse> {
    if (typeof voiceSessionId !== "string" || !voiceSessionId.trim()) throw new Error("invalid_arguments");
    if (action === "stop" && voiceAuthEpoch !== undefined && this.voiceSessions.get(voiceSessionId) !== voiceAuthEpoch)
      return { ok: true, state: this.state() };
    if (action === "emergency_stop") {
      this.stop("user_stopped");
    } else if (action === "stop") {
      if (this.voiceSessions.has(voiceSessionId) && this.voiceSessions.size === 1) {
        this.endVoiceSessions();
      } else {
        this.voiceSessions.delete(voiceSessionId);
        const run = this.currentRun;
        if (run?.request.input.voiceSessionId === voiceSessionId) {
          run.abort.abort(new Error("screen_voice_session_revoked"));
          void this.options.backend.releaseAll().catch(() => {});
        }
      }
    } else if (action === "start") {
      if (!this.options.frameStream) throw new Error("screen_off");
      const token = ++this.nextVoiceEpoch;
      if (!this.voiceSessions.size) this.voiceMove = 0;
      this.voiceSessions.set(voiceSessionId, token);
      const checkPending = () => {
        signal?.throwIfAborted();
        if (this.voiceSessions.get(voiceSessionId) !== token) throw interruptError("user_stopped");
      };
      try {
        await this.checkScreenAccess();
        checkPending();
        if (!this.monitoringActive && !(await this.ensureMonitoring())) throw new Error("input_monitor_unavailable");
        checkPending();
        this.clearIdleTimer();
        this.options.frameStream.setVoiceActive?.(true);
        this.setSessionState("active");
        return { ok: true, state: this.state(), authEpoch: token };
      } catch (error) {
        if (this.voiceSessions.get(voiceSessionId) === token) {
          this.voiceSessions.delete(voiceSessionId);
          if (!this.voiceSessions.size && this.sessionState === "active") this.scheduleIdleTimer();
        }
        if (!this.voiceSessions.size && this.state() !== "active") void this.stopMonitoring();
        throw error;
      }
    } else {
      throw new Error("invalid_arguments");
    }
    return { ok: true, state: this.state() };
  }

  endVoiceSessions(): void {
    if (!this.voiceSessions.size) return;
    this.clearIdleTimer();
    this.frames.clear();
    this.options.frameStream?.stop("idle");
    this.interruptRunningAndQueued("user_stopped");
    void this.stopMonitoring();
    if (this.sessionState === "active") this.setSessionState("idle");
  }

  async syncFrame(input: HostScreenSyncFrameRequest): Promise<HostScreenSyncFrameResponse> {
    this.assertVoice(input);
    if (typeof input.botId !== "string" || !input.botId.trim()) throw new Error("invalid_arguments");
    if (this.options.isEnabled && !(await this.options.isEnabled())) throw new Error("screen_off");
    const displays = await this.options.backend.displays();
    this.assertVoice(input);
    const latest = this.options.frameStream?.latestReference?.();
    if (this.sessionState !== "active" || !this.voiceSessions.size || !latest || latest.seq !== input.frameSeq ||
        latest.display !== input.display || latest.width !== input.width || latest.height !== input.height ||
        latest.topologyKey !== displayTopologyKey(displays)) throw new Error("frame_stale");
    const display = selectDisplay(displays, latest.display);
    this.frames.set(input.botId, {
      ...(input.voiceAuthEpoch && { voiceAuthEpoch: input.voiceAuthEpoch, frameSeq: input.frameSeq }),
      displayIndex: display.index, displayId: display.id, bounds: { ...display.bounds },
      scaleFactor: display.scaleFactor, frameWidth: latest.width, frameHeight: latest.height,
      topologyKey: latest.topologyKey,
    });
    return { ok: true, frame: {
      display: latest.display, width: latest.width, height: latest.height, displays: displays.length,
    } };
  }

  async listAccessibilityControls(
    input: HostScreenAxListRequest, signal?: AbortSignal
  ): Promise<HostScreenAxListResponse> {
    this.assertVoice(input);
    const epoch = this.interruptEpoch;
    await this.checkScreenAccess();
    const backend = this.options.backend;
    if (!backend.axList) throw new Error("ax_unsupported");
    const { app, bundleId, pid, maxItems = MAX_AX_ITEMS } = input;
    if (!Number.isInteger(maxItems) || maxItems < 0 ||
        (pid !== undefined && (!Number.isInteger(pid) || pid <= 0 || pid > 2147483647)) ||
        (app !== undefined && typeof app !== "string") ||
        (bundleId !== undefined && typeof bundleId !== "string")) throw new Error("invalid_arguments");
    const limit = Math.min(maxItems, MAX_AX_ITEMS);
    const displays = await backend.displays();
    this.assertVoice(input);
    const latest = this.options.frameStream?.latestReference?.();
    const topology = displayTopologyKey(displays);
    if (latest && latest.topologyKey !== topology) throw new Error("frame_stale");
    const display = selectDisplay(displays, latest?.display);
    const { width, height } = latest ?? targetFrameSize(display, this.maxFrameWidth);
    const bounds = display.bounds;
    if (epoch !== this.interruptEpoch) throw new Error("frame_stale");
    const result = await backend.axList({ app, bundleId, pid, maxItems: limit, bounds }, signal);
    const after = await backend.displays();
    this.assertVoice(input);
    if (topology !== displayTopologyKey(after) || epoch !== this.interruptEpoch) {
      throw new Error("frame_stale");
    }
    const items: HostScreenAxListItem[] = [];
    for (const item of result.items) {
      if (items.length >= limit) break;
      const x = (item.x - bounds.x) * width / bounds.width;
      const y = (item.y - bounds.y) * height / bounds.height;
      if (!(x >= 0 && x < width && y >= 0 && y < height && item.width > 0 && item.height > 0)) continue;
      const secure = item.secure || item.role === "AXSecureTextField";
      items.push({
        idx: 0, role: item.role, secure,
        x: Math.min(width - 1, Math.round(x)), y: Math.min(height - 1, Math.round(y)),
        width: Math.max(1, Math.round(item.width * width / bounds.width)),
        height: Math.max(1, Math.round(item.height * height / bounds.height)),
        ...(!secure && item.title ? { title: Array.from(item.title).slice(0, 60).join("") } : {}),
        ...(!secure && item.identifier ? { identifier: item.identifier } : {}),
      });
    }
    items.sort((a, b) => a.y - b.y || a.x - b.x);
    items.forEach((item, idx) => { item.idx = idx; });
    return {
      appName: result.appName, bundleId: result.bundleId, pid: result.pid,
      frame: { display: display.index, width, height }, items,
      ...(result.runningApps ? { runningApps: result.runningApps } : {}),
    };
  }

  /** Emergency stop (from Esc×2 or overlay Stop button): halts active work and blocks until resumed. */
  stop(reason: "user_stopped" | "user_took_over" = "user_stopped"): void {
    this.clearIdleTimer();
    this.escapeTimestamps = [];
    this.frames.clear();
    this.options.frameStream?.stop(reason);
    this.setSessionState("stopped");
    this.interruptRunningAndQueued(reason);
    void this.stopMonitoring();
  }

  /** Resumes screen control after a user stop, returning to idle until the next call arrives. */
  resume(): void {
    if (this.sessionState !== "stopped") return;
    this.escapeTimestamps = [];
    this.setSessionState("idle");
  }

  /**
   * Immediately aborts any running and queued calls (e.g. switch turned off, relay disconnected, or Mac suspending).
   * Releases held keys/buttons and hides the active session banner.
   */
  abortAll(reason: "screen_off" | "system_suspend" | "machine_disconnected"): void {
    this.clearIdleTimer();
    this.escapeTimestamps = [];
    this.frames.clear();
    this.options.frameStream?.stop(reason === "machine_disconnected" ? "revoked" : reason);
    this.interruptRunningAndQueued(reason);
    void this.stopMonitoring();
    if (
      this.sessionState === "active" ||
      ((reason === "screen_off" || reason === "machine_disconnected") &&
        this.sessionState === "stopped")
    ) {
      this.setSessionState("idle");
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearIdleTimer();
    if (this.options.frameStream?.dispose) {
      this.options.frameStream.dispose();
    } else {
      this.options.frameStream?.stop("disposed");
    }
    this.interruptRunningAndQueued("screen_off");
    void this.stopMonitoring();
    for (const unsubscribe of this.unsubscribes.splice(0)) unsubscribe();
    this.options.overlay?.dispose?.();
    this.options.confirmer?.dispose?.();
  }

  /** Records a metadata-only log entry for a request rejected before entering the controller. */
  logRejected(input: {
    botId: string;
    callId?: string;
    actions: readonly string[];
    reasonCode: HostScreenReasonCode;
  }): void {
    this.logger.record({
      machineId: this.options.machineId,
      botId: input.botId,
      callId: input.callId,
      actions: input.actions,
      durationMs: 0,
      result: "error",
      reasonCode: input.reasonCode,
    });
  }

  async execute(request: ScreenExecuteRequest, signal?: AbortSignal): Promise<HostScreenResponse> {
    const startedAt = this.now();
    const actions = [extractPrimaryAction(request.input), ...(request.input.then ?? [])];
    const actionNames = actions.map((action) => action.action);

    try {
      this.assertVoice(request.input);
      const response = await this.executeTracked(request, actions, signal);
      this.logger.record({
        machineId: this.options.machineId,
        botId: request.botId,
        callId: request.callId,
        actions: actionNames,
        durationMs: this.now() - startedAt,
        result: "ok",
      });
      return response;
    } catch (error) {
      this.assertVoice(request.input);
      this.logger.record({
        machineId: this.options.machineId,
        botId: request.botId,
        callId: request.callId,
        actions: actionNames,
        durationMs: this.now() - startedAt,
        result: "error",
        reasonCode: extractHostScreenReasonCode(error),
      });
      throw error;
    }
  }

  private async executeTracked(
    request: ScreenExecuteRequest,
    actions: readonly HostScreenActionInput[],
    signal?: AbortSignal
  ): Promise<HostScreenResponse> {
    if (signal?.aborted) throw signal.reason ?? createAbortError();
    if (this.options.isEnabled && !(await this.options.isEnabled())) {
      throw interruptError("screen_off");
    }
    if (this.sessionState === "stopped") {
      throw interruptError("user_stopped");
    }

    this.assertVoice(request.input);
    return this.enqueue(
      () => this.runSingle(request, actions, signal),
      signal
    );
  }

  private enqueue(
    execute: () => Promise<HostScreenResponse>,
    signal?: AbortSignal
  ): Promise<HostScreenResponse> {
    return new Promise<HostScreenResponse>((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason ?? createAbortError());
        return;
      }
      const entry: QueuedExecution = { execute, resolve, reject, signal };
      if (signal) {
        const onAbort = () => {
          const index = this.queue.indexOf(entry);
          if (index >= 0) {
            this.queue.splice(index, 1);
            reject(signal.reason ?? createAbortError());
          }
        };
        entry.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.queue.push(entry);
      void this.drainQueue();
    });
  }

  private async drainQueue(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      while (this.queue.length > 0) {
        const entry = this.queue.shift()!;
        if (entry.signal && entry.onAbort) {
          entry.signal.removeEventListener("abort", entry.onAbort);
        }
        if (entry.signal?.aborted) {
          entry.reject(entry.signal.reason ?? createAbortError());
          continue;
        }
        try {
          const result = await entry.execute();
          entry.resolve(result);
        } catch (error) {
          entry.reject(error);
        }
      }
    } finally {
      this.processing = false;
      if (this.queue.length === 0 && this.sessionState === "active" && !this.disposed) {
        this.scheduleIdleTimer();
      }
    }
  }

  private async runSingle(
    request: ScreenExecuteRequest,
    actions: readonly HostScreenActionInput[],
    callerSignal?: AbortSignal
  ): Promise<HostScreenResponse> {
    this.assertVoice(request.input);
    const epoch = this.interruptEpoch;
    if (callerSignal?.aborted) throw callerSignal.reason ?? createAbortError();
    if (this.options.isEnabled && !(await this.options.isEnabled())) {
      throw interruptError("screen_off");
    }
    if (this.sessionState === "stopped") {
      throw interruptError("user_stopped");
    }

    const hasDriveActions = actions.some(isDriveAction);
    const hasBackgroundActions = actions.some(isBackgroundAction);
    const hasCoordinateActions = actions.some(needsCoordinates);

    const permissions = await this.options.backend.permissions();
    if (!permissions.screenRecording) {
      this.options.onGrantMissing?.("screenRecording");
      throw new Error(
        "permission_missing: OutcomeGo does not have Screen Recording permission on this Mac. Ask the user to enable Screen Recording for OutcomeGo in System Settings → Privacy & Security, then try again."
      );
    }
    if ((hasDriveActions || hasBackgroundActions) && !permissions.accessibility) {
      this.options.onGrantMissing?.("accessibility");
      throw new Error(
        "permission_missing: OutcomeGo does not have Accessibility permission on this Mac, so mouse, keyboard, and Background Accessibility actions cannot run (screenshots still work). Ask the user to enable Accessibility for OutcomeGo in System Settings → Privacy & Security, then try again."
      );
    }

    const displaysBefore = await this.options.backend.displays();
    const topologyBefore = displayTopologyKey(displaysBefore);
    const savedFrame = this.frames.get(request.botId);

    if (hasCoordinateActions) {
      if (!savedFrame) {
        throw new Error(
          "screenshot_required: No valid screenshot exists for this bot on this Mac (or the user took over since the last screenshot). Take a screenshot first before using coordinates."
        );
      }
      if (savedFrame.topologyKey !== topologyBefore) {
        this.frames.delete(request.botId);
        throw new Error(
          "display_changed: The display configuration changed since this bot's last screenshot. Take a fresh screenshot before using coordinates."
        );
      }
    }

    if (!this.monitoringActive) {
      await this.ensureMonitoring();
    }

    if (hasDriveActions && !this.monitoringActive) {
      throw new Error(
        this.monitorUnavailableMessage ??
          "input_monitor_unavailable: Could not install input monitoring on this Mac, so Drive actions are refused (screenshots still work)."
      );
    }

    this.assertVoice(request.input);
    if (epoch !== this.interruptEpoch || this.state() === "stopped") {
      if (this.state() !== "active") void this.stopMonitoring();
      throw interruptError("user_stopped");
    }
    // Enter active screen session only after pre-flight checks (including input monitoring for Drive) pass.
    this.clearIdleTimer();
    if (this.sessionState === "idle") {
      this.setSessionState("active");
    }

    const run: ActiveRun = {
      request,
      abort: new AbortController(),
      driving: false,
      cumulativeMove: 0,
    };
    this.currentRun = run;

    const runSignal = callerSignal
      ? AbortSignal.any([callerSignal, run.abort.signal])
      : run.abort.signal;

    let completed = 0;
    try {
      for (let index = 0; index < actions.length; index++) {
        const action = actions[index]!;
        this.throwIfInterrupted(run, callerSignal, completed, actions.length);

        if (action.action === "screenshot") {
          completed += 1;
          continue;
        }

        if (action.action === "wait") {
          if (hasDriveActions) {
            run.driving = true;
            run.cumulativeMove = 0;
          }
          try {
            await this.sleep(action.durationMs ?? 0, runSignal);
            this.throwIfInterrupted(run, callerSignal, completed, actions.length);
          } catch (error) {
            this.throwIfInterrupted(run, callerSignal, completed, actions.length);
            throw error;
          } finally {
            run.driving = false;
          }
          completed += 1;
          continue;
        }

        await this.confirmIfHighRisk(
          action,
          savedFrame,
          run,
          callerSignal,
          runSignal,
          completed,
          actions.length
        );

        if (request.input.voiceAuthEpoch && needsCoordinates(action)) {
          const topology = displayTopologyKey(await this.options.backend.displays());
          if (savedFrame?.voiceAuthEpoch !== request.input.voiceAuthEpoch ||
              savedFrame.topologyKey !== topology ||
              savedFrame.frameSeq !== this.options.frameStream?.latestReference?.()?.seq ||
              savedFrame !== this.frames.get(request.botId)) throw new Error("frame_stale");
        }
        this.assertVoice(request.input);
        this.throwIfInterrupted(run, callerSignal, completed, actions.length);
        if (isBackgroundAction(action)) {
          const translated = translateAccessibilityAction(action, savedFrame);
          try {
            if (!this.options.backend.performAccessibility) {
              throw new Error(
                "ax_unsupported: Background Accessibility actions are not supported by this backend. Use Drive mode (click/type) instead."
              );
            }
            await this.options.backend.performAccessibility(translated, runSignal);
            this.throwIfInterrupted(run, callerSignal, completed, actions.length);
            completed += 1;
            continue;
          } catch (error) {
            if (run.interruptReason || callerSignal?.aborted) {
              this.throwIfInterrupted(run, callerSignal, completed, actions.length);
              throw callerSignal?.reason ?? error;
            }
            const rawMessage = error instanceof Error ? error.message : String(error);
            const reasonPrefix = rawMessage.startsWith("ax_unsupported:")
              ? "ax_unsupported: "
              : rawMessage.startsWith("permission_missing:")
                ? "permission_missing: "
                : "";
            const detail = reasonPrefix ? rawMessage.slice(reasonPrefix.length).trim() : rawMessage;
            throw new Error(
              `${reasonPrefix}HostScreen batch stopped at action ${index + 1} of ${actions.length} (${action.action}). ` +
                `${index} earlier action(s) completed; later actions were not executed. ` +
                `Background mode did not fall back to Drive mode. ` +
                detail
            );
          }
        }

        if (!this.monitoringActive) {
          throw new Error(
            this.monitorUnavailableMessage ??
              "input_monitor_unavailable: Input monitoring is not active on this Mac, so Drive actions are refused (screenshots still work)."
          );
        }
        const translated = translateAction(action, savedFrame);
        run.driving = true;
        run.cumulativeMove = 0;
        try {
          await this.options.backend.inject(translated, runSignal);
          this.throwIfInterrupted(run, callerSignal, completed, actions.length);
          completed += 1;
        } catch (error) {
          if (run.interruptReason || callerSignal?.aborted) {
            if (!run.interruptReason) {
              await this.options.backend.releaseAll().catch(() => {});
            }
            this.throwIfInterrupted(run, callerSignal, completed, actions.length);
            throw callerSignal?.reason ?? error;
          }
          throw new Error(
            `HostScreen batch stopped at action ${index + 1} of ${actions.length} (${action.action}). ` +
              `${index} earlier action(s) completed; later actions were not executed. ` +
              `The failed action may have partly applied. Inspect the current screen before continuing; do not replay the completed actions. ` +
              (error instanceof Error ? error.message : String(error))
          );
        } finally {
          run.driving = false;
        }
      }

      const finalAction = actions.at(-1)?.action;
      const isVoiceSession = Boolean(request.input.voiceSessionId);
      const isFastVoiceAction =
        isVoiceSession &&
        Boolean(
          finalAction === "key" ||
            finalAction === "type" ||
            finalAction === "scroll" ||
            finalAction === "move" ||
            finalAction === "wait"
        );
      const shouldWaitForStability =
        Boolean(finalAction && finalAction !== "wait" && finalAction !== "screenshot") &&
        !isFastVoiceAction &&
        this.stabilityConfig.stableDurationMs > 0;

      this.throwIfInterrupted(run, callerSignal, completed, actions.length);

      const displaysAfter = await this.options.backend.displays();
      this.throwIfInterrupted(run, callerSignal, completed, actions.length);
      const targetDisplay =
        request.input.action === "screenshot"
          ? selectDisplay(displaysAfter, request.input.display)
          : savedFrame
            ? displaysAfter.find((display) => display.id === savedFrame.displayId) ??
              selectDisplay(displaysAfter)
            : selectDisplay(displaysAfter);

      this.options.frameStream?.setDisplayIndex(targetDisplay.index);

      let frame: ScreenCapturedFrame;
      let stable = true;
      let stabilityNote: string | undefined;

      if (shouldWaitForStability) {
        const effectiveStability = isVoiceSession
          ? {
              ...this.stabilityConfig,
              pollIntervalMs: Math.min(this.stabilityConfig.pollIntervalMs, 60),
              stableDurationMs: Math.min(this.stabilityConfig.stableDurationMs, 120),
              timeoutMs: Math.min(this.stabilityConfig.timeoutMs, 400),
            }
          : this.stabilityConfig;
        this.options.frameStream?.pause?.();
        try {
          const settled = await waitForStableScreen({
            backend: this.options.backend,
            display: targetDisplay,
            maxWidth: this.maxFrameWidth,
            signal: runSignal,
            ...effectiveStability,
            now: this.now,
            sleep: this.sleep,
          });
          frame = settled.frame;
          stable = settled.stable;
          stabilityNote = settled.stabilityNote;
        } catch (error) {
          this.throwIfInterrupted(run, callerSignal, completed, actions.length);
          throw error;
        } finally {
          this.options.frameStream?.resume?.();
        }
      } else {
        try {
          frame = await this.options.backend.capture(
            targetDisplay,
            this.maxFrameWidth,
            runSignal
          );
        } catch (error) {
          this.throwIfInterrupted(run, callerSignal, completed, actions.length);
          throw error;
        }
      }

      this.throwIfInterrupted(run, callerSignal, completed, actions.length);

      this.assertVoice(request.input);
      this.frames.set(request.botId, {
        ...(request.input.voiceAuthEpoch && { voiceAuthEpoch: request.input.voiceAuthEpoch, frameSeq: this.options.frameStream?.latestReference?.()?.seq }),
        displayIndex: targetDisplay.index,
        displayId: targetDisplay.id,
        bounds: { ...targetDisplay.bounds },
        scaleFactor: targetDisplay.scaleFactor,
        frameWidth: frame.width,
        frameHeight: frame.height,
        topologyKey: displayTopologyKey(displaysAfter),
      });

      return {
        kind: "image",
        data: frame.data,
        mimeType: "image/jpeg",
        frame: {
          display: targetDisplay.index,
          width: frame.width,
          height: frame.height,
          displays: displaysAfter.length,
        },
        actions: actions.map((action) => action.action),
        machineId: this.options.machineId,
        label: await this.options.getLabel(),
        stable,
        ...(stabilityNote ? { stabilityNote } : {}),
      };
    } finally {
      run.driving = false;
      if (this.currentRun === run) {
        this.currentRun = null;
      }
    }
  }

  private async confirmIfHighRisk(
    action: HostScreenActionInput,
    savedFrame: BotFrameGeometry | undefined,
    run: ActiveRun,
    callerSignal: AbortSignal | undefined,
    runSignal: AbortSignal,
    completed: number,
    total: number
  ): Promise<void> {
    const rules = this.options.getRiskRules
      ? normalizeHighRiskRuleConfig(await this.options.getRiskRules())
      : DEFAULT_HIGH_RISK_RULE_CONFIG;
    if (!rules.enabled) return;

    const element = await this.resolveRiskElement(action, savedFrame, runSignal);
    const match = assessHighRiskAction({ action, element }, rules);
    if (!match) return;

    const progress =
      completed > 0
        ? ` ${completed} of ${total} earlier action(s) already completed; do not replay them.`
        : "";

    if (!this.options.confirmer) {
      throw new Error(
        `confirmation_cancelled: High-risk action (${match.category}) requires user confirmation on this Mac, but no confirmation prompt is available.${progress} Do not retry automatically.`
      );
    }

    const { voiceSessionId } = run.request.input;
    const callId = run.request.callId ?? randomUUID();
    const notify = (status: ScreenConfirmationEvent["status"]) => {
      if (voiceSessionId) this.options.frameStream?.confirmation?.({
        type: "voice_confirmation", voiceSessionId, callId, category: match.category, status,
      });
    };
    this.assertVoice(run.request.input);
    run.confirming = true;
    let decision;
    try {
      notify("pending");
      decision = await this.options.confirmer.confirm(
        {
          requestId: randomUUID(),
          category: match.category,
          action: action.action,
          matchedRule: match.matchedRule,
          targetSummary: match.targetSummary,
          timeoutMs: rules.timeoutMs,
        },
        runSignal
      );
    } finally {
      run.confirming = false;
      notify("resolved");
    }

    this.throwIfInterrupted(run, callerSignal, completed, total);

    if (decision === "confirm") return;

    if (decision === "timeout") {
      throw new Error(
        `confirmation_timeout: High-risk action (${match.category}) timed out waiting for user confirmation on this Mac and was cancelled.${progress} Do not retry without the user's instruction.`
      );
    }

    throw new Error(
      `confirmation_cancelled: The user cancelled the high-risk action (${match.category}) on this Mac.${progress} Do not retry automatically; ask the user how to proceed.`
    );
  }

  private async resolveRiskElement(
    action: HostScreenActionInput,
    savedFrame: BotFrameGeometry | undefined,
    signal: AbortSignal
  ): Promise<ScreenAccessibilityElementInfo | null> {
    const inspect = this.options.backend.inspectTarget?.bind(this.options.backend);

    if (action.action === "focus_app") {
      return null;
    }

    if (isBackgroundAction(action)) {
      const target = action.target;
      const point =
        action.x !== undefined && action.y !== undefined && savedFrame
          ? framePointToGlobal({ x: action.x, y: action.y }, savedFrame)
          : undefined;
      const fallback: ScreenAccessibilityElementInfo | null = target
        ? {
            ...(target.role ? { role: target.role } : {}),
            ...(target.title ? { title: target.title } : {}),
            ...(target.identifier ? { identifier: target.identifier } : {}),
            ...(target.app ? { appName: target.app } : {}),
            ...(target.bundleId ? { bundleId: target.bundleId } : {}),
            secure: target.role === "AXSecureTextField",
          }
        : null;
      const inspected = inspect
        ? await inspect(
            {
              ...(point ? { x: point.x, y: point.y } : {}),
              ...(target ? { target } : {}),
            },
            signal
          ).catch(() => null)
        : null;
      if (!inspected) return fallback;
      return {
        ...(fallback ?? {}),
        ...inspected,
        secure: inspected.secure || fallback?.secure === true,
      };
    }

    if (!inspect) return null;

    if (action.action === "click") {
      if (action.x !== undefined && action.y !== undefined && savedFrame) {
        const point = framePointToGlobal({ x: action.x, y: action.y }, savedFrame);
        return inspect({ x: point.x, y: point.y }, signal).catch(() => null);
      }
      return inspect({ focused: true }, signal).catch(() => null);
    }

    if (action.action === "type" || action.action === "key") {
      return inspect({ focused: true }, signal).catch(() => null);
    }

    return null;
  }

  private throwIfInterrupted(
    run: ActiveRun,
    callerSignal: AbortSignal | undefined,
    completed: number,
    total: number
  ): void {
    if (run.interruptReason) {
      throw interruptError(run.interruptReason, completed, total);
    }
    if (callerSignal?.aborted) {
      throw callerSignal.reason ?? createAbortError();
    }
  }

  private handleUserInput(event: ScreenUserInputEvent): void {
    // Monitoring only acts during an active screen session.
    if (this.sessionState !== "active") return;
    // Ignore events tagged as injected by our own helper.
    if (event.injected === true) return;

    if (event.kind === "keyDown" && event.key?.toLowerCase() === "escape") {
      const now = this.now();
      this.escapeTimestamps.push(now);
      this.escapeTimestamps = this.escapeTimestamps.filter(
        (timestamp) => now - timestamp <= this.escapeWindowMs
      );
      if (this.escapeTimestamps.length >= 2) {
        this.stop();
        return;
      }
    }

    const run = this.currentRun;
    if (this.voiceSessions.size && !run?.confirming) {
      if (event.kind === "mouseMove") this.voiceMove += Math.hypot(event.dx, event.dy);
      if (event.kind === "keyDown" || event.kind === "mouseClick" || this.voiceMove >= this.takeoverMoveThreshold)
        this.stop("user_took_over");
      return;
    }
    if (!run || !run.driving || run.interruptReason) return;

    if (event.kind === "mouseClick" || event.kind === "keyDown") {
      this.triggerTakeover(run);
      return;
    }

    if (event.kind === "mouseMove") {
      run.cumulativeMove += Math.hypot(event.dx, event.dy);
      if (run.cumulativeMove >= this.takeoverMoveThreshold) {
        this.triggerTakeover(run);
      }
    }
  }

  private handleEscapeTwice(): void {
    if (this.sessionState !== "active") return;
    this.stop();
  }

  private handleMonitoringLost(reason: { code: string; message: string }): void {
    this.monitoringActive = false;
    if (this.voiceSessions.size) this.stop();
    const message = reason.message?.trim() || "Input monitoring stopped unexpectedly.";
    this.monitorUnavailableMessage = message.startsWith("input_monitor_unavailable:")
      ? message
      : `input_monitor_unavailable: ${message}`;
  }

  private triggerTakeover(run: ActiveRun): void {
    if (run.interruptReason) return;
    if (this.voiceSessions.size) return this.stop("user_took_over");
    this.frames.clear();
    run.interruptReason = "user_took_over";
    run.abort.abort(interruptError("user_took_over"));
    void this.options.backend.releaseAll().catch(() => {});
  }

  private interruptRunningAndQueued(reason: InterruptReason): void {
    this.interruptEpoch++;
    this.voiceSessions.clear();
    this.options.frameStream?.setVoiceActive?.(false);
    const error = interruptError(reason);
    const run = this.currentRun;
    if (run && !run.interruptReason) {
      run.interruptReason = reason;
      run.abort.abort(error);
    }
    void this.options.backend.releaseAll().catch(() => {});
    while (this.queue.length > 0) {
      const entry = this.queue.shift()!;
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener("abort", entry.onAbort);
      }
      entry.reject(error);
    }
  }

  private async ensureMonitoring(): Promise<boolean> {
    const setMonitoring = this.options.backend.setMonitoring;
    if (!setMonitoring) {
      this.monitoringActive = true;
      this.monitorUnavailableMessage = null;
      return true;
    }
    try {
      const active = await setMonitoring.call(this.options.backend, true);
      if (active) {
        this.monitoringActive = true;
        this.monitorUnavailableMessage = null;
        return true;
      }
      this.monitoringActive = false;
      this.monitorUnavailableMessage =
        "input_monitor_unavailable: Could not install input monitoring on this Mac, so Drive actions are refused (screenshots still work).";
      return false;
    } catch (error) {
      this.monitoringActive = false;
      const raw = error instanceof Error ? error.message : String(error);
      this.monitorUnavailableMessage = raw.startsWith("input_monitor_unavailable:")
        ? raw
        : `input_monitor_unavailable: ${raw}`;
      return false;
    }
  }

  private async stopMonitoring(): Promise<void> {
    if (!this.monitoringActive) return;
    this.monitoringActive = false;
    await this.options.backend.setMonitoring?.(false).catch(() => {});
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleTimer(): void {
    this.clearIdleTimer();
    if (this.voiceSessions.size) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.disposed || this.processing || this.queue.length > 0) return;
      if (this.sessionState !== "active") return;
      this.escapeTimestamps = [];
      this.options.frameStream?.stop("idle");
      void this.stopMonitoring();
      this.setSessionState("idle");
    }, this.sessionIdleMs);
  }

  private setSessionState(next: ScreenSessionState): void {
    if (this.sessionState === next) return;
    this.sessionState = next;
    if (next === "active") {
      this.options.frameStream?.start();
    }
    this.options.overlay?.update(next);
    this.options.onStateChange?.(next);
  }
}
