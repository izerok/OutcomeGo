/**
 * Metadata-only structured log record for HostScreen calls (Requirement 6.2, NFR 3.2).
 * Never includes screenshot image bytes, typed text, key values, or UI control labels.
 */
export interface HostScreenLogEntry {
  event: "host_screen";
  timestamp: string;
  machineId: string;
  botId: string;
  callId?: string;
  actions: string[];
  durationMs: number;
  result: "ok" | "error";
  reasonCode?: HostScreenReasonCode;
}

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
  | "machine_disconnected"
  | "aborted"
  | "execution_failed";

const KNOWN_REASON_CODES = new Set<HostScreenReasonCode>([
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
  "machine_disconnected",
  "aborted",
  "execution_failed",
]);

/** Extracts only an allowlisted reason code from an error; free-form text never enters logs. */
export function extractHostScreenReasonCode(error: unknown): HostScreenReasonCode {
  if (error instanceof Error) {
    if (error.name === "AbortError") return "aborted";
    const prefix = error.message.split(":", 1)[0]?.trim() as HostScreenReasonCode | undefined;
    if (prefix && KNOWN_REASON_CODES.has(prefix)) return prefix;
    if (error.message.startsWith("Invalid HostScreen arguments")) return "invalid_arguments";
  }
  return "execution_failed";
}

export type HostScreenLogSink = (entry: HostScreenLogEntry) => void;

export interface HostScreenLogger {
  record(input: {
    machineId: string;
    botId: string;
    callId?: string;
    actions: readonly string[];
    durationMs: number;
    result: "ok" | "error";
    reasonCode?: HostScreenReasonCode;
  }): HostScreenLogEntry;
}

const defaultSink: HostScreenLogSink = (entry) => {
  console.info("[HostScreen]", JSON.stringify(entry));
};

/**
 * Builds a metadata-only logger that copies only fixed allowlisted fields,
 * making it structurally impossible for image payloads or typed text to leak into logs.
 */
export function createHostScreenLogger(
  sink: HostScreenLogSink = defaultSink,
  now: () => number = () => Date.now()
): HostScreenLogger {
  return {
    record(input) {
      const entry: HostScreenLogEntry = {
        event: "host_screen",
        timestamp: new Date(now()).toISOString(),
        machineId: String(input.machineId),
        botId: String(input.botId),
        ...(input.callId ? { callId: String(input.callId) } : {}),
        actions: input.actions.map((action) => String(action)),
        durationMs: Math.max(0, Math.round(input.durationMs * 10) / 10),
        result: input.result,
        ...(input.reasonCode ? { reasonCode: input.reasonCode } : {}),
      };
      sink(entry);
      return entry;
    },
  };
}
