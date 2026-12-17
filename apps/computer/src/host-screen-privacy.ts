import type { HostScreenActionInput } from "@outcomego/contracts/host-screen";

const HOST_SCREEN_ACTIONS: readonly HostScreenActionInput["action"][] = [
  "screenshot",
  "click",
  "move",
  "drag",
  "type",
  "key",
  "scroll",
  "wait",
  "ax_press",
  "ax_focus",
  "ax_insert_text",
  "focus_app",
];

const ALLOWED_HOST_SCREEN_ACTIONS: ReadonlySet<string> = new Set(HOST_SCREEN_ACTIONS);

const HOST_SCREEN_ACTION_ALIASES: Readonly<Record<string, string>> = {
  left_click: "click",
  right_click: "click",
  middle_click: "click",
  double_click: "click",
  doubleClick: "click",
  triple_click: "click",
  mouse_move: "move",
  left_click_drag: "drag",
};

/**
 * Allowlisted reason codes for HostScreen runtime logs and timing traces (Requirement 6.2, NFR 3.2).
 * Free-form error messages never enter structured logs or traces.
 */
export type HostScreenReasonCode =
  | "screen_off"
  | "screen_unsupported"
  | "permission_missing"
  | "screenshot_required"
  | "display_changed"
  | "display_unavailable"
  | "display_invalid"
  | "user_took_over"
  | "user_stopped"
  | "input_monitor_unavailable"
  | "screen_input_not_implemented"
  | "ax_unsupported"
  | "confirmation_cancelled"
  | "confirmation_timeout"
  | "invalid_arguments"
  | "system_suspend"
  | "aborted"
  | "screen_space_unsupported"
  | "screen_machine_unknown"
  | "screen_machine_disabled"
  | "screen_machine_offline"
  | "screen_machine_unsupported"
  | "screen_machine_off"
  | "screen_machine_ambiguous"
  | "machine_context_invalid"
  | "machine_disconnected"
  | "bridge_offline"
  | "invalid_response"
  | "directory_unavailable"
  | "execution_failed";

const KNOWN_REASON_CODES: ReadonlySet<string> = new Set<HostScreenReasonCode>([
  "screen_off",
  "screen_unsupported",
  "permission_missing",
  "screenshot_required",
  "display_changed",
  "display_unavailable",
  "display_invalid",
  "user_took_over",
  "user_stopped",
  "input_monitor_unavailable",
  "screen_input_not_implemented",
  "ax_unsupported",
  "confirmation_cancelled",
  "confirmation_timeout",
  "invalid_arguments",
  "system_suspend",
  "aborted",
  "screen_space_unsupported",
  "screen_machine_unknown",
  "screen_machine_disabled",
  "screen_machine_offline",
  "screen_machine_unsupported",
  "screen_machine_off",
  "screen_machine_ambiguous",
  "machine_context_invalid",
  "machine_disconnected",
  "bridge_offline",
  "invalid_response",
  "directory_unavailable",
  "execution_failed",
]);

export interface HostScreenRuntimeLogEntry {
  event: "host_screen.call";
  runId: string;
  botId: string;
  callId?: string;
  machineId?: string;
  actions: string[];
  durationMs: number;
  result: "ok" | "error";
  reasonCode?: HostScreenReasonCode;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const normalizeActionName = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const canonical = HOST_SCREEN_ACTION_ALIASES[value] ?? value;
  return ALLOWED_HOST_SCREEN_ACTIONS.has(canonical) ? canonical : undefined;
};

/** Keeps only allowlisted HostScreen action names, dropping any unexpected strings. */
export function sanitizeHostScreenActionList(actions: readonly unknown[]): string[] {
  const result: string[] = [];
  for (const action of actions) {
    const normalized = normalizeActionName(action);
    if (normalized) result.push(normalized);
  }
  return result;
}

/** Extracts only allowlisted action names from raw HostScreen arguments. */
export function extractHostScreenActions(args: unknown): string[] {
  if (!isRecord(args)) return [];
  const actions: string[] = [];
  const primary = normalizeActionName(args.action);
  if (primary) actions.push(primary);
  if (Array.isArray(args.then)) {
    for (const step of args.then) {
      if (!isRecord(step)) continue;
      const stepAction = normalizeActionName(step.action);
      if (stepAction) actions.push(stepAction);
    }
  }
  return actions;
}

/**
 * Strips all sensitive fields (typed text, key values, modifiers, descriptions, coordinates, etc.)
 * from HostScreen arguments before they enter runtime tool events.
 */
export function sanitizeHostScreenEventArgs(args: unknown): Record<string, unknown> {
  const record = isRecord(args) ? args : undefined;
  const actions = extractHostScreenActions(record);
  const sanitized: Record<string, unknown> = {};
  if (actions.length > 0) {
    sanitized.action = actions[0];
    if (actions.length > 1) sanitized.actions = actions;
  }
  if (
    typeof record?.machineId === "string" &&
    record.machineId.length >= 1 &&
    record.machineId.length <= 128
  ) {
    sanitized.machineId = record.machineId;
  }
  if (typeof record?.display === "number" && Number.isInteger(record.display) && record.display >= 0) {
    sanitized.display = record.display;
  }
  return sanitized;
}

/** Extracts only an allowlisted reason code from an error; free-form text never enters logs or traces. */
export function extractHostScreenReasonCode(error: unknown): HostScreenReasonCode {
  if (error instanceof Error) {
    if (error.name === "AbortError") return "aborted";
    const code = (error as Error & { code?: unknown }).code;
    if (typeof code === "string" && KNOWN_REASON_CODES.has(code)) {
      return code as HostScreenReasonCode;
    }
    const prefix = error.message.split(":", 1)[0]?.trim();
    if (prefix && KNOWN_REASON_CODES.has(prefix)) {
      return prefix as HostScreenReasonCode;
    }
    if (
      error.message.startsWith("Invalid HostScreen arguments") ||
      error.message.startsWith("Invalid arguments:")
    ) {
      return "invalid_arguments";
    }
    if (error.message.startsWith("Invalid HostScreen response")) return "invalid_response";
    if (error.message.startsWith("The physical-host bridge is offline")) return "bridge_offline";
    if (
      error.message.startsWith("HostScreen needs the OutcomeGo server") ||
      error.message === "Machine inventory is unavailable"
    ) {
      return "directory_unavailable";
    }
  }
  return "execution_failed";
}

const DATA_IMAGE_URI_PATTERN = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi;
const LONG_BASE64_PATTERN = /[A-Za-z0-9+/]{120,}={0,2}/g;

const collectSensitiveInputStrings = (rawArgs: unknown): string[] => {
  if (!isRecord(rawArgs)) return [];
  const values = new Set<string>();
  const visit = (entry: unknown) => {
    if (!isRecord(entry)) return;
    for (const field of ["text", "key", "description"] as const) {
      const value = entry[field];
      if (typeof value === "string" && value.length > 0) values.add(value);
    }
    if (isRecord(entry.target)) {
      for (const targetField of ["title", "identifier"] as const) {
        const value = entry.target[targetField];
        if (typeof value === "string" && value.length > 0) values.add(value);
      }
    }
  };
  visit(rawArgs);
  if (Array.isArray(rawArgs.then)) {
    for (const step of rawArgs.then) visit(step);
  }
  return [...values].sort((a, b) => b.length - a.length);
};

export const INVALID_HOST_SCREEN_ARGUMENTS_MESSAGE =
  "invalid_arguments: Invalid HostScreen arguments. Check action, required fields, coordinates, display, machineId, and then steps.";

export function createInvalidHostScreenArgumentsError(): Error {
  return Object.assign(new Error(INVALID_HOST_SCREEN_ARGUMENTS_MESSAGE), {
    code: "invalid_arguments" as const,
  });
}

/** Redacts base64 image payloads and any echoed text/key/description values from a message string. */
export function sanitizeHostScreenMessage(message: string, rawArgs: unknown): string {
  if (
    message.startsWith("Invalid HostScreen arguments") ||
    message.startsWith("Invalid arguments:")
  ) {
    return INVALID_HOST_SCREEN_ARGUMENTS_MESSAGE;
  }
  const colonIndex = message.indexOf(":");
  const maybePrefix = colonIndex > 0 ? message.slice(0, colonIndex).trim() : "";
  const hasKnownPrefix = maybePrefix.length > 0 && KNOWN_REASON_CODES.has(maybePrefix);
  const prefix = hasKnownPrefix ? message.slice(0, colonIndex + 1) : "";
  let body = hasKnownPrefix ? message.slice(colonIndex + 1) : message;

  body = body.replace(DATA_IMAGE_URI_PATTERN, "[redacted-image]");
  body = body.replace(LONG_BASE64_PATTERN, "[redacted-image]");

  for (const secret of collectSensitiveInputStrings(rawArgs)) {
    const quoted = JSON.stringify(secret);
    if (body.includes(quoted)) body = body.split(quoted).join('"[redacted]"');
    if (secret.length >= 3 && body.includes(secret)) body = body.split(secret).join("[redacted]");
  }

  return `${prefix}${body}`;
}

/** Ensures errors raised along HostScreen paths never echo typed text, key values, or base64 image bytes. */
export function sanitizeHostScreenError(error: unknown, rawArgs: unknown): Error {
  const rawMessage = error instanceof Error ? error.message : String(error);
  const sanitizedMessage = sanitizeHostScreenMessage(rawMessage, rawArgs);
  if (error instanceof Error && sanitizedMessage === error.message) return error;
  const wrapped = new Error(sanitizedMessage);
  if (error instanceof Error && error.name === "AbortError") {
    wrapped.name = "AbortError";
  }
  const code = error instanceof Error ? (error as Error & { code?: unknown }).code : undefined;
  if (typeof code === "string" && KNOWN_REASON_CODES.has(code)) {
    (wrapped as Error & { code?: string }).code = code;
  } else if (sanitizedMessage === INVALID_HOST_SCREEN_ARGUMENTS_MESSAGE) {
    (wrapped as Error & { code?: string }).code = "invalid_arguments";
  }
  return wrapped;
}

/** Emits a metadata-only structured log line for a HostScreen call (Requirement 6.2, NFR 3.2). */
export function logHostScreenCall(input: {
  runId: string;
  botId: string;
  callId?: string;
  machineId?: string;
  actions: readonly string[];
  durationMs: number;
  result: "ok" | "error";
  reasonCode?: HostScreenReasonCode;
}): HostScreenRuntimeLogEntry {
  const entry: HostScreenRuntimeLogEntry = {
    event: "host_screen.call",
    runId: String(input.runId),
    botId: String(input.botId),
    ...(input.callId ? { callId: String(input.callId) } : {}),
    ...(input.machineId ? { machineId: String(input.machineId) } : {}),
    actions: sanitizeHostScreenActionList(input.actions),
    durationMs: Math.max(0, Math.round(input.durationMs * 10) / 10),
    result: input.result,
    ...(input.reasonCode && KNOWN_REASON_CODES.has(input.reasonCode)
      ? { reasonCode: input.reasonCode }
      : {}),
  };
  console.info(JSON.stringify(entry));
  return entry;
}
