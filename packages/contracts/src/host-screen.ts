import { ParseResult, Schema } from "effect";
import { COMPUTER_USE_TOOL, ComputerUseActionInput } from "./index";
import {
  HOST_SCREEN_MACHINE_ID_DESCRIPTION,
  HOST_SCREEN_TOOL_NAME,
} from "./desktop-capability-names";

export { HOST_SCREEN_TOOL_NAME } from "./desktop-capability-names";

const HOST_SCREEN_DESCRIPTION =
  "See and operate the user's own Mac screen by screenshot, click, move, drag, type, key, scroll, wait, or Background Accessibility actions (ax_press, ax_focus, ax_insert_text). This is the user's real Mac, not your cloud computer: the pointer and keyboard are the user's, so act only on what the task needs. Coordinates (x, y, x2, y2, path) are pixels in the most recently returned image of this Mac (origin top-left), never in the cloud computer's display space; take a screenshot first when you have no image of this Mac yet. Background Accessibility actions operate a target app control without moving the user's pointer and never silently fall back to Drive input if a control does not support Accessibility. Every call returns an image of the resulting screen, so you do not need a separate screenshot after an action. Use key chords such as meta+c for Command-C. When you already know the next few steps without seeing the screen between them, put them in then so they run in one call.";

interface ObjectSchema {
  type: "object";
  properties: Record<string, Record<string, unknown>>;
  required?: string[];
  description?: string;
}

const AX_ACTION_NAMES = ["ax_press", "ax_focus", "ax_insert_text", "focus_app"] as const;

const computerSchema = COMPUTER_USE_TOOL.inputSchema as ObjectSchema;

const describe = (name: string, description: string) => ({
  ...structuredClone(computerSchema.properties[name]),
  description,
});

const axTargetPropertySchema: Record<string, unknown> = {
  type: "object",
  description:
    "Target Accessibility element locator for Background actions (ax_press, ax_focus, ax_insert_text). Provide an app/bundleId/pid plus identifier/title/role, or use frame coordinates (x, y).",
  properties: {
    app: { type: "string", minLength: 1, maxLength: 128, description: "Target application localized name (e.g. TextEdit)." },
    bundleId: { type: "string", minLength: 1, maxLength: 256, description: "Target application macOS bundle identifier (e.g. com.apple.TextEdit)." },
    pid: { type: "integer", minimum: 1, description: "Target application process ID." },
    identifier: { type: "string", minLength: 1, maxLength: 256, description: "AXIdentifier of the target control." },
    title: { type: "string", minLength: 1, maxLength: 256, description: "AXTitle or AXDescription of the target control." },
    role: { type: "string", minLength: 1, maxLength: 128, description: "AXRole of the target control (e.g. AXButton, AXTextField)." },
    index: { type: "integer", minimum: 0, description: "Zero-based match index when multiple elements match." },
  },
};

const replacePropertySchema: Record<string, unknown> = {
  type: "boolean",
  description:
    "For ax_insert_text only: when true, replaces the field value instead of inserting at the selection (defaults to false).",
};

const extendActionEnum = (rawProperty: Record<string, unknown>): Record<string, unknown> => {
  const cloned = structuredClone(rawProperty);
  if (Array.isArray(cloned.enum)) {
    const existing = cloned.enum.filter((entry): entry is string => typeof entry === "string");
    cloned.enum = [...existing, ...AX_ACTION_NAMES.filter((name) => !existing.includes(name))];
  }
  return cloned;
};

const extendThenSchema = (rawThen: Record<string, unknown>): Record<string, unknown> => {
  const cloned = structuredClone(rawThen);
  const items = cloned.items as ObjectSchema | undefined;
  if (items && typeof items === "object" && items.properties) {
    items.properties = {
      ...items.properties,
      action: extendActionEnum(items.properties.action ?? {}),
      target: structuredClone(axTargetPropertySchema),
      replace: structuredClone(replacePropertySchema),
    };
  }
  return cloned;
};

/** The Computer tool's input schema, re-described for the user's Mac, plus machineId, display, and Background Accessibility fields. */
const hostScreenInputSchema: ObjectSchema = {
  ...structuredClone(computerSchema),
  properties: {
    ...structuredClone(computerSchema.properties),
    action: {
      ...extendActionEnum(computerSchema.properties.action ?? {}),
      description:
        "What to do on the user's Mac (Drive actions or Background Accessibility actions ax_press/ax_focus/ax_insert_text). Every call captures a fresh image of the resulting screen once all of its actions have run.",
    },
    x: describe(
      "x",
      "X pixel in the most recently returned image of this Mac (origin top-left) for click/move/scroll/ax_* hit-testing, or the start point for drag (omit to act at the cursor for click/move/scroll, or use target for ax_*)."
    ),
    y: describe(
      "y",
      "Y pixel in the most recently returned image of this Mac (origin top-left) for click/move/scroll/ax_* hit-testing, or the start point for drag (omit to act at the cursor for click/move/scroll, or use target for ax_*)."
    ),
    then: extendThenSchema(computerSchema.properties.then ?? {}),
    target: axTargetPropertySchema,
    replace: replacePropertySchema,
    app: {
      type: "string",
      minLength: 1,
      maxLength: 128,
      description: "For focus_app: target application name (e.g. Microsoft Edge, Safari, Finder).",
    },
    bundleId: {
      type: "string",
      minLength: 1,
      maxLength: 256,
      description: "For focus_app: target macOS bundle identifier (e.g. com.microsoft.edgemac).",
    },
    pid: {
      type: "integer",
      minimum: 1,
      description: "For focus_app: target application process ID.",
    },
    machineId: {
      type: "string",
      minLength: 1,
      maxLength: 128,
      description: HOST_SCREEN_MACHINE_ID_DESCRIPTION,
    },
    display: {
      type: "integer",
      minimum: 0,
      description:
        "Display index to capture for screenshot; defaults to the main display. Coordinate actions always use the display of this Mac's most recently returned image.",
    },
  },
  description:
    "A screen action on the user's Mac (Drive or Background Accessibility mode), optionally followed by more actions in the same call.",
};

export const HOST_SCREEN_TOOL: {
  name: typeof HOST_SCREEN_TOOL_NAME;
  description: string;
  inputSchema: ObjectSchema;
} = {
  name: HOST_SCREEN_TOOL_NAME,
  description: HOST_SCREEN_DESCRIPTION,
  inputSchema: hostScreenInputSchema,
};

/** Structured Accessibility locator for Background-mode actions (Task 2.1). */
export const HostScreenAxTarget = Schema.Struct({
  app: Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(128))),
  bundleId: Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(256))),
  pid: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.greaterThan(0))),
  identifier: Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(256))),
  title: Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(256))),
  role: Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(128))),
  index: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.greaterThanOrEqualTo(0))),
});
export type HostScreenAxTarget = typeof HostScreenAxTarget.Type;

const HostScreenAxActionName = Schema.Literal("ax_press", "ax_focus", "ax_insert_text");

const validHostScreenAxAction = (input: {
  action: typeof HostScreenAxActionName.Type;
  target?: HostScreenAxTarget;
  x?: number;
  y?: number;
  text?: string;
  replace?: boolean;
}): boolean => {
  const coordinatePair = (input.x === undefined) === (input.y === undefined);
  if (!coordinatePair) return false;

  const hasCoordinate = input.x !== undefined && input.y !== undefined;
  const hasTargetElement = Boolean(
    input.target &&
      (input.target.identifier !== undefined ||
        input.target.title !== undefined ||
        input.target.role !== undefined)
  );
  if (!hasCoordinate && !hasTargetElement) return false;

  if (input.action === "ax_insert_text") {
    return input.text !== undefined;
  }
  return input.replace === undefined;
};

/** Background-mode Accessibility action input (press, focus, insert text). */
export const HostScreenAxActionInput = Schema.Struct({
  action: HostScreenAxActionName,
  target: Schema.optional(HostScreenAxTarget),
  x: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.greaterThanOrEqualTo(0))),
  y: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.greaterThanOrEqualTo(0))),
  text: Schema.optional(Schema.String),
  replace: Schema.optional(Schema.Boolean),
}).pipe(
  Schema.filter(validHostScreenAxAction, {
    message: () => "Invalid fields for the selected HostScreen Accessibility action",
  })
);
export type HostScreenAxActionInput = typeof HostScreenAxActionInput.Type;

/** App/window activation action: brings a running or installed Mac app to the front without guessing coordinates. */
export const HostScreenFocusAppActionInput = Schema.Struct({
  action: Schema.Literal("focus_app"),
  app: Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(128))),
  bundleId: Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(256))),
  pid: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.greaterThan(0))),
}).pipe(
  Schema.filter(
    (input) =>
      input.app !== undefined || input.bundleId !== undefined || input.pid !== undefined,
    { message: () => "focus_app requires at least one of app, bundleId, or pid" }
  )
);
export type HostScreenFocusAppActionInput = typeof HostScreenFocusAppActionInput.Type;

/** Single HostScreen action: Drive/Computer action, Background Accessibility action, or app activation. */
export const HostScreenActionInput = Schema.Union(
  ComputerUseActionInput,
  HostScreenAxActionInput,
  HostScreenFocusAppActionInput
);
export type HostScreenActionInput = typeof HostScreenActionInput.Type;

const HostScreenFollowUp = Schema.Array(HostScreenActionInput).pipe(
  Schema.minItems(1),
  Schema.maxItems(31),
  Schema.filter((actions) => actions.every((action) => action.action !== "screenshot"), {
    message: () => "Batched follow-up actions cannot take intermediate screenshots",
  })
);

const HostScreenEnvelope = Schema.Struct({
  voiceSessionId: Schema.optional(Schema.String.pipe(Schema.minLength(1))),
  voiceAuthEpoch: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.positive())),
  then: Schema.optional(HostScreenFollowUp),
  description: Schema.optional(Schema.String),
  machineId: Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(128))),
  display: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.greaterThanOrEqualTo(0))),
});

/** Backward-compatible HostScreen input: all Computer actions plus Background Accessibility actions and routing fields. */
export const HostScreenInput = Schema.Union(
  Schema.extend(ComputerUseActionInput, HostScreenEnvelope),
  Schema.extend(HostScreenAxActionInput, HostScreenEnvelope),
  Schema.extend(HostScreenFocusAppActionInput, HostScreenEnvelope)
).pipe(
  Schema.filter(
    (input) => !input.then || Boolean(input.voiceSessionId) || input.then.length <= 9,
    { message: () => "Non-voice HostScreen calls allow at most 9 follow-up actions" }
  )
);
export type HostScreenInput = typeof HostScreenInput.Type;

const decodeHostScreenInput = Schema.decodeUnknownEither(HostScreenInput);

export function parseHostScreenInput(raw: unknown): HostScreenInput {
  const result = decodeHostScreenInput(raw);
  if (result._tag === "Left") {
    throw new Error(`Invalid HostScreen arguments: ${ParseResult.TreeFormatter.formatErrorSync(result.left)}`);
  }
  return result.right;
}

/** Geometry of the returned image; width and height are its pixel size. */
export interface HostScreenFrame {
  display: number;
  width: number;
  height: number;
  displays: number;
}

export interface VoiceScreenAuthorization {
  voiceSessionId?: string;
  voiceAuthEpoch?: number;
}

export interface HostScreenVoiceSessionRequest {
  voiceAuthEpoch?: number;
  voiceSessionId: string;
  action: "start" | "stop" | "emergency_stop";
}

export interface HostScreenVoiceSessionResponse {
  authEpoch?: number;
  ok: true;
  state: "idle" | "active" | "stopped";
}

type ScreenFrameGeometry = Pick<HostScreenFrame, "display" | "width" | "height">;

export interface HostScreenSyncFrameRequest extends ScreenFrameGeometry, VoiceScreenAuthorization {
  botId: string;
  frameSeq: number;
}

export interface HostScreenSyncFrameResponse {
  ok: true;
  frame: HostScreenFrame;
}

export interface HostScreenAxListRequest extends VoiceScreenAuthorization {
  app?: string;
  bundleId?: string;
  pid?: number;
  /** Defaults to 40 and cannot exceed 40. */
  maxItems?: number;
}

export interface HostScreenAxListItem {
  idx: number;
  role: string;
  title?: string;
  identifier?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  secure: boolean;
}

export interface HostScreenRunningApp {
  appName: string;
  bundleId?: string;
  pid: number;
  active: boolean;
}

export interface HostScreenAxListResponse {
  appName?: string;
  bundleId?: string;
  pid?: number;
  frame: ScreenFrameGeometry;
  items: HostScreenAxListItem[];
  runningApps?: HostScreenRunningApp[];
}

/** Bridge response for a successful HostScreen call; failures use the bridge's `{ error }` body. */
export interface HostScreenResponse {
  kind: "image";
  data: string;
  mimeType: "image/jpeg";
  frame: HostScreenFrame;
  actions: string[];
  machineId: string;
  label: string;
  /**
   * Whether the screen reached visual stability after actions completed (Task 3.2).
   * Optional for backward compatibility with earlier runtimes.
   */
  stable?: boolean;
  /** Model-readable explanation when `stable === false` (e.g. stability wait timed out). */
  stabilityNote?: string;
}

/** WebSocket subprotocol for change-gated HostScreen frame streaming (Task 3.1). */
export { HOST_SCREEN_STREAM_PROTOCOL } from "./desktop-capability-names";
/** Hard upper bound on transmitted frames per second for change-gated streaming. */
export const HOST_SCREEN_STREAM_MAX_FPS = 2;
/** Maximum JPEG payload size accepted per streamed frame (250 KB, matching NFR 1.3). */
export const HOST_SCREEN_STREAM_MAX_FRAME_BYTES = 250 * 1024;

export type HostScreenStreamEndReason =
  | "idle"
  | "user_took_over"
  | "user_stopped"
  | "screen_off"
  | "system_suspend"
  | "revoked"
  | "disposed";

/** Frame packet pushed by the desktop app over the screen-stream WebSocket channel. */
export interface HostScreenStreamFrameMessage {
  type: "frame";
  seq: number;
  capturedAt: number;
  display: number;
  width: number;
  height: number;
  displays: number;
  mimeType: "image/jpeg";
  data: string;
  byteLength: number;
  changedTiles: number;
  totalTiles: number;
}

/** Session termination packet pushed by the desktop app when capture stops. */
export interface HostScreenStreamSessionEndMessage {
  type: "session_end";
  reason?: HostScreenStreamEndReason;
}

export interface ScreenConfirmationEvent {
  type: "voice_confirmation";
  voiceSessionId: string;
  callId: string;
  category: string;
  status: "pending" | "resolved";
}

export type HostScreenStreamDeviceMessage =
  | ScreenConfirmationEvent
  | HostScreenStreamFrameMessage
  | HostScreenStreamSessionEndMessage;

/** Latest frame retained in server memory for one connected Mac (never persisted to disk). */
export interface HostScreenLatestFrame {
  machineId: string;
  seq: number;
  capturedAt: number;
  receivedAt: number;
  display: number;
  width: number;
  height: number;
  displays: number;
  mimeType: "image/jpeg";
  data: string;
  byteLength: number;
  changedTiles: number;
  totalTiles: number;
}

const VALID_END_REASONS = new Set<HostScreenStreamEndReason>([
  "idle",
  "user_took_over",
  "user_stopped",
  "screen_off",
  "system_suspend",
  "revoked",
  "disposed",
]);

const isNonNegativeInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0;

const isPositiveInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value > 0;

/**
 * Validates and normalizes an incoming device message on the screen-stream WebSocket channel.
 * Returns null if the message is malformed or exceeds the frame byte budget.
 */
export function parseHostScreenStreamDeviceMessage(
  raw: unknown
): HostScreenStreamDeviceMessage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;

  if (record.type === "voice_confirmation") {
    const { voiceSessionId, callId, category, status } = record;
    if (typeof voiceSessionId !== "string" || typeof callId !== "string" || typeof category !== "string" ||
        [voiceSessionId, callId, category].some(v => !v || v.length > 256) ||
        (status !== "pending" && status !== "resolved")) return null;
    return { type: "voice_confirmation", voiceSessionId, callId, category, status };
  }
  if (record.type === "session_end") {
    if (record.reason !== undefined) {
      if (
        typeof record.reason !== "string" ||
        !VALID_END_REASONS.has(record.reason as HostScreenStreamEndReason)
      ) {
        return null;
      }
      return {
        type: "session_end",
        reason: record.reason as HostScreenStreamEndReason,
      };
    }
    return { type: "session_end" };
  }

  if (record.type !== "frame") return null;

  const {
    seq,
    capturedAt,
    display,
    width,
    height,
    displays,
    mimeType,
    data,
    byteLength,
    changedTiles,
    totalTiles,
  } = record;

  if (
    !isPositiveInt(seq) ||
    typeof capturedAt !== "number" ||
    !Number.isFinite(capturedAt) ||
    capturedAt < 0 ||
    !isNonNegativeInt(display) ||
    !isPositiveInt(width) ||
    width > 8192 ||
    !isPositiveInt(height) ||
    height > 8192 ||
    !isPositiveInt(displays) ||
    mimeType !== "image/jpeg" ||
    typeof data !== "string" ||
    data.length === 0 ||
    !isPositiveInt(byteLength) ||
    byteLength > HOST_SCREEN_STREAM_MAX_FRAME_BYTES ||
    !isNonNegativeInt(changedTiles) ||
    !isPositiveInt(totalTiles) ||
    changedTiles > totalTiles
  ) {
    return null;
  }

  // Guard against mismatched oversized base64 strings even when byteLength claims otherwise.
  const maxBase64Length = Math.ceil((HOST_SCREEN_STREAM_MAX_FRAME_BYTES * 4) / 3) + 4;
  if (data.length > maxBase64Length) return null;

  return {
    type: "frame",
    seq,
    capturedAt,
    display,
    width,
    height,
    displays,
    mimeType: "image/jpeg",
    data,
    byteLength,
    changedTiles,
    totalTiles,
  };
}
