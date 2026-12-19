import type { LiveToolCall } from "../realtime-voice-brain";

export interface CascadedStreamCallbacks {
  onSpeak(text: string): void;
  onAction(call: LiveToolCall): void;
  onDone?(): void;
}

const DIRECTIVE_PREFIXES = ["SAY:", "SAY：", "ACT:", "ACT：", "DONE", "```", "~~~"];
const SENTENCE_BREAK_RE = /[。！？!?；;]/;
const FENCE_RE = /^(?:```|~~~)/;
const SAY_PREFIX_RE = /^SAY[:：]\s*/i;
const ACT_PREFIX_RE = /^ACT[:：]\s*/i;
const DONE_LINE_RE = /^DONE[\s.。!！]*$/i;

function couldBeDirectivePrefix(trimmedStart: string): boolean {
  if (!trimmedStart) return true;
  const upper = trimmedStart.toUpperCase();
  return DIRECTIVE_PREFIXES.some((prefix) => prefix.startsWith(upper) || upper.startsWith(prefix));
}

function parseActionPayload(
  rawJson: string,
  allowedTools?: ReadonlySet<string>
): LiveToolCall | null {
  const trimmed = rawJson.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  let name: string | undefined;
  let args: Record<string, unknown>;
  if (typeof record.tool === "string" && record.tool.trim()) {
    name = record.tool.trim();
    const { tool: _tool, args: nestedArgs, ...rest } = record;
    args =
      nestedArgs && typeof nestedArgs === "object" && !Array.isArray(nestedArgs)
        ? { ...(nestedArgs as Record<string, unknown>), ...rest }
        : rest;
  } else if (typeof record.name === "string" && record.name.trim()) {
    name = record.name.trim();
    const { name: _name, args: nestedArgs, ...rest } = record;
    args =
      nestedArgs && typeof nestedArgs === "object" && !Array.isArray(nestedArgs)
        ? { ...(nestedArgs as Record<string, unknown>), ...rest }
        : rest;
  } else if (typeof record.action === "string" && record.action.trim()) {
    name = "host_screen";
    args = { ...record };
  } else {
    return null;
  }
  if (allowedTools && !allowedTools.has(name)) return null;
  return {
    id: crypto.randomUUID(),
    name,
    args,
  };
}

/**
 * Freefall-style incremental line parser for cascaded realtime voice + screen control.
 *
 * - Streams `SAY:` (and fallback prose) sentence-by-sentence into TTS before a line or response finishes.
 * - Dispatches every complete `ACT: {...}` line immediately as a `LiveToolCall`.
 * - Ignores markdown code fences and malformed single lines without aborting the turn.
 */
export class CascadedStreamParser {
  private lineBuffer = "";
  private lineKind: "unknown" | "say" | "act" | "ignore" = "unknown";
  private pendingSpeak = "";
  private doneSeen = false;

  constructor(
    private readonly callbacks: CascadedStreamCallbacks,
    private readonly allowedTools?: ReadonlySet<string>
  ) {}

  get hasDoneMarker(): boolean {
    return this.doneSeen;
  }

  push(delta: string): void {
    if (!delta) return;
    let cursor = 0;
    while (cursor < delta.length) {
      const nl = delta.indexOf("\n", cursor);
      if (nl < 0) {
        this.appendSegment(delta.slice(cursor));
        break;
      }
      this.appendSegment(delta.slice(cursor, nl));
      this.completeLine();
      cursor = nl + 1;
    }
  }

  finish(): void {
    if (this.lineBuffer.length > 0 || this.pendingSpeak.length > 0) {
      this.completeLine();
    }
  }

  private appendSegment(segment: string): void {
    if (!segment) return;
    if (this.lineKind === "say") {
      this.pendingSpeak += segment;
      this.flushSpeakSentences(false);
      return;
    }
    if (this.lineKind === "act" || this.lineKind === "ignore") {
      this.lineBuffer += segment;
      return;
    }
    this.lineBuffer += segment;
    const trimmedStart = this.lineBuffer.trimStart();
    if (!trimmedStart) return;
    if (SAY_PREFIX_RE.test(trimmedStart)) {
      this.lineKind = "say";
      this.pendingSpeak = trimmedStart.replace(SAY_PREFIX_RE, "");
      this.lineBuffer = "";
      this.flushSpeakSentences(false);
      return;
    }
    if (ACT_PREFIX_RE.test(trimmedStart)) {
      this.lineKind = "act";
      this.lineBuffer = trimmedStart.replace(ACT_PREFIX_RE, "");
      return;
    }
    if (FENCE_RE.test(trimmedStart)) {
      this.lineKind = "ignore";
      return;
    }
    if (!couldBeDirectivePrefix(trimmedStart)) {
      // Plain conversational prose outside explicit directives streams as speech too.
      this.lineKind = "say";
      this.pendingSpeak = trimmedStart;
      this.lineBuffer = "";
      this.flushSpeakSentences(false);
    }
  }

  private completeLine(): void {
    if (this.lineKind === "say") {
      this.flushSpeakSentences(true);
    } else if (this.lineKind === "act") {
      const call = parseActionPayload(this.lineBuffer, this.allowedTools);
      if (call) this.callbacks.onAction(call);
    } else if (this.lineKind === "unknown") {
      const trimmed = this.lineBuffer.trim();
      if (trimmed) {
        if (DONE_LINE_RE.test(trimmed)) {
          this.doneSeen = true;
          this.callbacks.onDone?.();
        } else if (FENCE_RE.test(trimmed)) {
          // Ignore lone fence line.
        } else if (ACT_PREFIX_RE.test(trimmed)) {
          const call = parseActionPayload(trimmed.replace(ACT_PREFIX_RE, ""), this.allowedTools);
          if (call) this.callbacks.onAction(call);
        } else if (SAY_PREFIX_RE.test(trimmed)) {
          const text = trimmed.replace(SAY_PREFIX_RE, "").trim();
          if (text) this.callbacks.onSpeak(text);
        } else {
          this.callbacks.onSpeak(trimmed);
        }
      }
    }
    this.lineBuffer = "";
    this.pendingSpeak = "";
    this.lineKind = "unknown";
  }

  private flushSpeakSentences(forceAll: boolean): void {
    while (this.pendingSpeak.length > 0) {
      let splitAt = -1;
      for (let i = 0; i < this.pendingSpeak.length; i++) {
        const ch = this.pendingSpeak[i]!;
        if (SENTENCE_BREAK_RE.test(ch)) {
          splitAt = i + 1;
          break;
        }
        if (
          ch === "." &&
          i + 1 < this.pendingSpeak.length &&
          /\s/.test(this.pendingSpeak[i + 1]!) &&
          (i === 0 || !/\d/.test(this.pendingSpeak[i - 1]!))
        ) {
          splitAt = i + 1;
          break;
        }
      }
      if (splitAt > 0) {
        const chunk = this.pendingSpeak.slice(0, splitAt).trim();
        this.pendingSpeak = this.pendingSpeak.slice(splitAt).trimStart();
        if (chunk) this.callbacks.onSpeak(chunk);
        continue;
      }
      if (forceAll) {
        const rest = this.pendingSpeak.trim();
        this.pendingSpeak = "";
        if (rest) this.callbacks.onSpeak(rest);
      }
      break;
    }
  }
}
