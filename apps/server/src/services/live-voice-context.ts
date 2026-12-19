export const LIVE_CONTEXT_BUDGET = {
  systemChars: 3_500,
  personaChars: 1_200,
  memoryChars: 1_500,
  rulesChars: 800,
  historyChars: 4_500,
  maxMessages: 20,
  messageChars: 600,
  headChars: 400,
  tailChars: 180,
  codeChars: 120,
} as const;

const DEFAULT_RULES = [
  "Direct 1-on-1 live voice call with the human user, never a supervisor bot. Speak briefly; wait for the user.",
  "Use dispatch_background_task for any task needing tools, files, code, web search, connectors, messages, docs, or multi-step work; never fabricate results or delegate screen control/local Mac shell.",
  "For Mac screen viewing/GUI control, use enable_screen_control or host_screen (focus_app, AX controlIdx or 0-1000 x/y, pressEnter=true, action='sequence' for multi-key/rhythm). Verify visually after completed. Never confirm high-risk prompts.",
].join(" ");

const MAX_CAPABILITIES_CHARS = 400;

export interface LiveVoiceSeedInput {
  persona: string;
  userName?: string;
  language?: string;
  memorySummary?: string;
  capabilitiesSummary?: string;
  behaviorRules?: string;
  /** Conversational messages in chronological order, oldest first. */
  messages: readonly { role: "user" | "model"; text: string }[];
}

export interface LiveSeedContext {
  systemInstruction: string;
  turns: Array<{ role: "user" | "model"; parts: Array<{ text: string }> }>;
  turnComplete: false;
  stats: {
    systemChars: number;
    historyChars: number;
    includedMessages: number;
    /** Messages clipped or dropped by the message and history budgets. */
    truncatedMessages: number;
  };
}

const budget = LIVE_CONTEXT_BUDGET;

// Count UTF-16 units like String.length, without splitting a surrogate pair.
const head = (value: string, limit: number) => value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");
const clip = (value: string, limit: number) => value.length <= limit ? value : head(value, limit - 1) + "…";

const isSimplifiedChinesePreference = (language: string | undefined, text: string): boolean => {
  const normalized = (language ?? "").trim().toLowerCase();
  if (normalized === "zh-tw" || normalized === "zh-hk" || normalized === "zh-hant") return false;
  if (normalized.startsWith("zh")) return true;
  return /[\u4e00-\u9fff]/.test(text);
};

const systemPrompt = ({
  persona,
  userName,
  language,
  memorySummary = "",
  capabilitiesSummary = "",
  behaviorRules,
}: LiveVoiceSeedInput) => {
  const identity = clip(persona.trim(), budget.personaChars);
  const caller = userName?.trim();
  const combinedRules =
    behaviorRules !== undefined
      ? behaviorRules.trim()
      : [
          caller
            ? `Current caller is the human user "${caller}". Address them as the user, never as a supervisor bot.`
            : "",
          isSimplifiedChinesePreference(language, identity + "\n" + memorySummary)
            ? "Always speak and write in Simplified Chinese (简体中文); never use Traditional Chinese."
            : "",
          DEFAULT_RULES,
        ]
          .filter(Boolean)
          .join(" ");
  const rules = clip(combinedRules, budget.rulesChars);
  const rawCapabilities = capabilitiesSummary.trim();
  const capabilities = rawCapabilities
    ? clip(
        rawCapabilities,
        Math.min(MAX_CAPABILITIES_CHARS, Math.max(0, budget.systemChars - identity.length - rules.length - 3))
      )
    : "";
  // Reserve section separators before clipping memory so the rules and capabilities stay intact.
  const reservedSeparators = capabilities ? 3 : 2;
  const remaining = Math.max(0, budget.systemChars - identity.length - capabilities.length - rules.length - reservedSeparators);
  const memory = clip(memorySummary.trim(), Math.min(budget.memoryChars, remaining));
  return [identity, capabilities, memory, rules].filter(Boolean).join("\n");
};

const toolMarker = /"(?:tool(?:_?(?:calls?|results?|use|name|call_id|callId|input|output))?|functionCall|functionResponse)"\s*:|"(?:type|role)"\s*:\s*"tool\w*"/i;
const isToolJson = (text: string) => {
  if (!toolMarker.test(text)) return false;
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};

const cleanMessage = (text: string) => {
  const source = text.trim();
  if (isToolJson(source)) return "";
  return source
    .replace(/(```|~~~)(?:[\w.+-]*[ \t]*\r?\n)?([\s\S]*?)\1/g, (block, _fence, body: string) => {
      if (isToolJson(body)) return "";
      return body.trim().length > budget.codeChars ? "[代码片段已省略]" : block;
    })
    .replace(/^[ \t]*[\[{].*?[\]}][ \t]*$/gm, block => isToolJson(block) ? "" : block)
    .replace(/\bdata:([\w.+/-]*(?:;[\w.+/=-]+)*),[\w.+/%=~-]+/gi, (_, media: string) => /^image\//i.test(media) ? "[图片]" : "[文件]")
    .replace(/(?:iVBORw0KGgo|\/9j\/|R0lGOD|UklGR)[A-Za-z0-9+/]{12,}={0,2}/g, "[图片]")
    .trim();
};

export const buildLiveVoiceSeedContext = (input: LiveVoiceSeedInput): LiveSeedContext => {
  const systemInstruction = systemPrompt(input);
  const selected: Array<{ role: "user" | "model"; text: string }> = [];
  let historyChars = 0;
  let truncatedMessages = 0;
  for (let i = input.messages.length - 1; i >= 0; i--) {
    if (selected.length === budget.maxMessages || historyChars === budget.historyChars) {
      truncatedMessages += i + 1;
      break;
    }
    const message = input.messages[i]!;
    const clean = cleanMessage(message.text);
    if (!clean) continue;
    const text = clean.length <= budget.messageChars ? clean
      : head(clean, budget.headChars) + "…" + clean.slice(-budget.tailChars).replace(/^[\uDC00-\uDFFF]/, "");
    if (historyChars + text.length > budget.historyChars) {
      truncatedMessages += i + 1;
      break;
    }
    if (text !== clean) truncatedMessages++;
    historyChars += text.length;
    selected.push({ role: message.role, text });
  }

  const turns: LiveSeedContext["turns"] = [];
  for (const { role, text } of selected.reverse()) {
    const last = turns.at(-1);
    if (last?.role === role) last.parts.push({ text });
    else turns.push({ role, parts: [{ text }] });
  }
  return {
    systemInstruction,
    turns,
    turnComplete: false,
    stats: { systemChars: systemInstruction.length, historyChars, includedMessages: selected.length, truncatedMessages },
  };
};
