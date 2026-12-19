import type { HostScreenActionInput } from "@outcomego/contracts/host-screen";
import type { ScreenAccessibilityElementInfo } from "./backend";

export type HighRiskCategory = "send" | "delete" | "payment" | "credentials";

export const HIGH_RISK_CATEGORIES: readonly HighRiskCategory[] = [
  "send",
  "delete",
  "payment",
  "credentials",
] as const;

export const DEFAULT_CONFIRMATION_TIMEOUT_MS = 15_000;
export const MIN_CONFIRMATION_TIMEOUT_MS = 3_000;
export const MAX_CONFIRMATION_TIMEOUT_MS = 120_000;

export interface HighRiskRuleConfig {
  /** Master toggle for high-risk action confirmation (default true). */
  enabled: boolean;
  /** Countdown window before an unanswered prompt auto-cancels (default 15_000 ms). */
  timeoutMs: number;
  /** Per-category switches (all enabled by default). */
  categories: Record<HighRiskCategory, boolean>;
  /** Additional user-configured keywords per category. */
  extraKeywords: Partial<Record<HighRiskCategory, string[]>>;
  /** Additional user-configured AX roles treated as interactive commit triggers. */
  extraTriggerRoles: string[];
  /** Control titles or phrases explicitly excluded by the user to suppress false positives. */
  ignoredKeywords: string[];
}

export const DEFAULT_HIGH_RISK_RULE_CONFIG: HighRiskRuleConfig = {
  enabled: true,
  timeoutMs: DEFAULT_CONFIRMATION_TIMEOUT_MS,
  categories: {
    send: true,
    delete: true,
    payment: true,
    credentials: true,
  },
  extraKeywords: {},
  extraTriggerRoles: [],
  ignoredKeywords: [],
};

const sanitizeStringList = (value: unknown, maxItems = 64, maxLen = 80): string[] => {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim().slice(0, maxLen);
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
};

/** Normalizes persisted or user-supplied high-risk confirmation rules with safe defaults. */
export function normalizeHighRiskRuleConfig(value: unknown): HighRiskRuleConfig {
  const record =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};

  const rawTimeout =
    typeof record.timeoutMs === "number" && Number.isFinite(record.timeoutMs)
      ? Math.round(record.timeoutMs)
      : DEFAULT_CONFIRMATION_TIMEOUT_MS;
  const timeoutMs = Math.max(
    MIN_CONFIRMATION_TIMEOUT_MS,
    Math.min(MAX_CONFIRMATION_TIMEOUT_MS, rawTimeout)
  );

  const rawCategories =
    record.categories && typeof record.categories === "object" && !Array.isArray(record.categories)
      ? (record.categories as Record<string, unknown>)
      : {};

  const rawExtra =
    record.extraKeywords &&
    typeof record.extraKeywords === "object" &&
    !Array.isArray(record.extraKeywords)
      ? (record.extraKeywords as Record<string, unknown>)
      : {};

  const extraKeywords: Partial<Record<HighRiskCategory, string[]>> = {};
  for (const category of HIGH_RISK_CATEGORIES) {
    const list = sanitizeStringList(rawExtra[category]);
    if (list.length > 0) extraKeywords[category] = list;
  }

  return {
    enabled: record.enabled !== false,
    timeoutMs,
    categories: {
      send: rawCategories.send !== false,
      delete: rawCategories.delete !== false,
      payment: rawCategories.payment !== false,
      credentials: rawCategories.credentials !== false,
    },
    extraKeywords,
    extraTriggerRoles: sanitizeStringList(record.extraTriggerRoles, 32, 64),
    ignoredKeywords: sanitizeStringList(record.ignoredKeywords, 64, 80),
  };
}

export interface RiskAssessmentContext {
  action: HostScreenActionInput;
  element?: ScreenAccessibilityElementInfo | null;
}

export interface HighRiskMatch {
  category: HighRiskCategory;
  matchedRule: string;
  /** Privacy-safe display label for the confirmation dialog (never includes typed text or passwords). */
  targetSummary: string;
}

const INTERACTIVE_TRIGGER_ROLES = new Set([
  "AXButton",
  "AXMenuItem",
  "AXMenuButton",
  "AXLink",
  "AXPopUpButton",
  "AXRadioButton",
  "AXCheckBox",
  "AXToolbarButton",
  "AXIncrementor",
  "AXCell",
]);

const NON_INTERACTIVE_ROLES = new Set([
  "AXStaticText",
  "AXHeading",
  "AXImage",
  "AXScrollArea",
  "AXGroup",
  "AXWindow",
  "AXToolbar",
  "AXWebArea",
  "AXList",
  "AXTable",
  "AXOutline",
  "AXSplitter",
  "AXScrollBar",
  "AXUnknown",
]);

const TEXT_INPUT_ROLES = new Set([
  "AXTextField",
  "AXTextArea",
  "AXSecureTextField",
  "AXComboBox",
]);

const MESSAGING_BUNDLE_IDS = new Set([
  "com.apple.mobilesms",
  "com.apple.mail",
  "com.tinyspeck.slackmacgap",
  "com.tencent.xinwechat",
  "com.tencent.qq",
  "com.alibaba.dingtalkmac",
  "com.electron.lark",
  "com.bytedance.feishu",
  "ru.keepcoder.telegram",
  "com.hnc.discord",
  "net.whatsapp.whatsapp",
  "com.microsoft.outlook",
  "com.readdle.smartemail-macos",
]);

const MESSAGING_APP_NAMES = new Set([
  "messages",
  "mail",
  "slack",
  "wechat",
  "微信",
  "feishu",
  "飞书",
  "lark",
  "dingtalk",
  "钉钉",
  "telegram",
  "discord",
  "whatsapp",
  "outlook",
  "信息",
  "邮件",
]);

const FINDER_BUNDLE_ID = "com.apple.finder";

interface KeywordRule {
  id: string;
  pattern: RegExp;
}

const SEND_RULES: readonly KeywordRule[] = [
  { id: "send_en_verb", pattern: /\b(?:send(?:\s+(?:now|message|email|mail|reply|sms|chat))?|submit(?:\s+(?:form|application|order|review|request))?|publish(?:\s+now)?|post(?:\s+(?:comment|reply|message|now))?|reply\s*&\s*send|broadcast)\b/i },
  { id: "send_zh_verb", pattern: /(?:确认发送|立即发送|发送消息|发送邮件|发送|提交表单|确认提交|提交|立即发布|发布|群发)/ },
];

const DELETE_RULES: readonly KeywordRule[] = [
  { id: "delete_en_verb", pattern: /\b(?:delete(?:\s+(?:all|forever|permanently|account|message|file|item|now))?|permanently\s+delete|remove(?:\s+(?:all|permanently|account|member|access))?|erase(?:\s+all)?|destroy|purge|wipe|empty\s+trash|move\s+to\s+trash|clear\s+all|unsubscribe|revoke(?:\s+(?:access|key|token))?)\b/i },
  { id: "delete_zh_verb", pattern: /(?:永久删除|彻底删除|确认删除|删除|移除|清空废纸篓|清空|移到废纸篓|移至废纸篓|销毁|注销账号|注销|撤销授权|撤销)/ },
];

const PAYMENT_RULES: readonly KeywordRule[] = [
  { id: "payment_en_verb", pattern: /\b(?:pay(?:\s+(?:now|bill|invoice|\$?\d))?|confirm\s+payment|authorize\s+payment|complete\s+(?:payment|order|purchase)|purchase(?:\s+now)?|buy\s+now|checkout|place\s+order|transfer(?:\s+(?:money|funds|now))?|send\s+money|wire\s+funds|subscribe\s*&\s*pay|top\s*up)\b/i },
  { id: "payment_zh_verb", pattern: /(?:立即支付|确认支付|确认付款|去付款|付款|支付|立即购买|下单|提交订单|结算|结账|转账|汇款|充值)/ },
];

const CREDENTIAL_FIELD_RULES: readonly KeywordRule[] = [
  { id: "cred_en_field", pattern: /\b(?:password|passphrase|passcode|pin\s*code|pin|otp|one[- ]time\s*(?:code|password)|verification\s*code|security\s*code|2fa|mfa|totp|api\s*key|secret\s*key|access\s*token|private\s*key|client\s*secret|seed\s*phrase|recovery\s*(?:key|phrase)|credit\s*card|card\s*number|cvv|cvc)\b/i },
  { id: "cred_zh_field", pattern: /(?:密码|口令|验证码|动态码|安全码|密钥|私钥|令牌|银行卡号|信用卡号|支付密码)/ },
];

const CREDENTIAL_TRIGGER_RULES: readonly KeywordRule[] = [
  { id: "cred_en_trigger", pattern: /\b(?:autofill\s+password|use\s+password|sign\s+in\s+with\s+passkey|fill\s+password|reveal\s+(?:password|secret|key))\b/i },
  { id: "cred_zh_trigger", pattern: /(?:自动填充密码|填入密码|使用通行密钥|显示密码|查看密钥)/ },
];

/**
 * Navigation / history / passive labels that contain risk stems as nouns or settings titles
 * and should NOT trigger confirmation false positives.
 */
const FALSE_POSITIVE_LABEL_PATTERNS: Record<HighRiskCategory, readonly RegExp[]> = {
  send: [
    /^\s*(?:sent|sent\s+mail|sent\s+items|sent\s+messages|outbox)\s*$/i,
    /^\s*(?:已发送|发件箱|发送记录)\s*$/,
    /\b(?:save\s+draft|drafts?|reply\s+later|schedule\s+settings|cancel)\b/i,
    /(?:存草稿|保存草稿|草稿箱|取消)/,
  ],
  delete: [
    /^\s*(?:deleted|deleted\s+items|recently\s+deleted|trash|bin|recycle\s+bin)\s*$/i,
    /^\s*(?:已删除|最近删除|回收站|废纸篓|删除记录)\s*$/,
    /\b(?:undelete|restore\s+deleted|recover|cancel)\b/i,
    /(?:恢复已删除|撤销删除|取消)/,
  ],
  payment: [
    /\b(?:payment\s+(?:history|methods?|settings|status|details|receipt)|billing\s+(?:history|settings|info|details)|order\s+history|add\s+to\s+cart|view\s+cart|shopping\s+cart|invoices?|transactions?)\b/i,
    /(?:支付记录|付款记录|账单记录|交易记录|支付方式|支付设置|加入购物车|查看购物车|订单历史|取消)/,
  ],
  credentials: [
    /\b(?:password\s+(?:settings|requirements|policy|rules|manager|tips)|forgot\s+password|change\s+password\s+settings)\b/i,
    /(?:密码设置|密码规则|密码要求|忘记密码)/,
  ],
};

const SAFE_EXACT_TITLES = new Set([
  "cancel",
  "close",
  "back",
  "next",
  "edit",
  "copy",
  "save",
  "save draft",
  "open",
  "download",
  "search",
  "reply",
  "new message",
  "compose",
  "add to cart",
  "取消",
  "关闭",
  "返回",
  "下一步",
  "编辑",
  "复制",
  "保存",
  "保存草稿",
  "打开",
  "下载",
  "搜索",
  "回复",
  "新建消息",
  "加入购物车",
]);

const escapeRegex = (literal: string): string =>
  literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const matchesCustomKeyword = (haystack: string, keyword: string): boolean => {
  const trimmed = keyword.trim();
  if (!trimmed) return false;
  const isAsciiWord = /^[A-Za-z0-9 _-]+$/.test(trimmed);
  if (isAsciiWord) {
    const regex = new RegExp(`\\b${escapeRegex(trimmed)}\\b`, "i");
    return regex.test(haystack);
  }
  return haystack.toLowerCase().includes(trimmed.toLowerCase());
};

const normalizedLabelText = (element: ScreenAccessibilityElementInfo | null | undefined): string => {
  if (!element) return "";
  return [element.title, element.description, element.identifier]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join(" ")
    .trim();
};

const isIgnoredByUser = (label: string, config: HighRiskRuleConfig): boolean => {
  if (!label || config.ignoredKeywords.length === 0) return false;
  return config.ignoredKeywords.some((ignored) => matchesCustomKeyword(label, ignored));
};

const isFalsePositiveLabel = (label: string, category: HighRiskCategory): boolean => {
  const trimmed = label.trim().toLowerCase();
  if (!trimmed) return false;
  if (SAFE_EXACT_TITLES.has(trimmed)) return true;
  return FALSE_POSITIVE_LABEL_PATTERNS[category].some((pattern) => pattern.test(label));
};

const isInteractiveTrigger = (
  action: HostScreenActionInput,
  element: ScreenAccessibilityElementInfo | null | undefined,
  config: HighRiskRuleConfig
): boolean => {
  if (action.action === "ax_press") {
    // Explicit AXPress is always an invocation unless the element is purely static text.
    if (element?.role && NON_INTERACTIVE_ROLES.has(element.role)) {
      return config.extraTriggerRoles.includes(element.role);
    }
    return true;
  }
  const role = element?.role;
  if (!role) return false;
  if (INTERACTIVE_TRIGGER_ROLES.has(role) || config.extraTriggerRoles.includes(role)) {
    return true;
  }
  return false;
};

const isSecureOrCredentialField = (
  element: ScreenAccessibilityElementInfo | null | undefined,
  config: HighRiskRuleConfig
): { matched: boolean; rule?: string } => {
  if (!element) return { matched: false };
  if (
    element.secure ||
    element.role === "AXSecureTextField" ||
    element.subrole === "AXSecureTextField"
  ) {
    return { matched: true, rule: "ax_secure_text_field" };
  }
  // Search fields are not credential inputs unless explicitly secure.
  if (element.subrole === "AXSearchField") {
    return { matched: false };
  }
  if (element.role && !TEXT_INPUT_ROLES.has(element.role) && !config.extraTriggerRoles.includes(element.role)) {
    return { matched: false };
  }
  const label = normalizedLabelText(element);
  if (!label || isIgnoredByUser(label, config) || isFalsePositiveLabel(label, "credentials")) {
    return { matched: false };
  }
  for (const rule of CREDENTIAL_FIELD_RULES) {
    if (rule.pattern.test(label)) return { matched: true, rule: rule.id };
  }
  for (const custom of config.extraKeywords.credentials ?? []) {
    if (matchesCustomKeyword(label, custom)) {
      return { matched: true, rule: `custom_credentials:${custom}` };
    }
  }
  return { matched: false };
};

const matchTriggerCategory = (
  label: string,
  config: HighRiskRuleConfig
): { category: HighRiskCategory; rule: string } | null => {
  if (!label || isIgnoredByUser(label, config)) return null;

  // Priority order: payment > delete > credentials > send (most irreversible first).
  const ordered: Array<{ category: HighRiskCategory; rules: readonly KeywordRule[] }> = [
    { category: "payment", rules: PAYMENT_RULES },
    { category: "delete", rules: DELETE_RULES },
    { category: "credentials", rules: CREDENTIAL_TRIGGER_RULES },
    { category: "send", rules: SEND_RULES },
  ];

  for (const { category, rules } of ordered) {
    if (!config.categories[category]) continue;
    if (isFalsePositiveLabel(label, category)) continue;
    for (const rule of rules) {
      if (rule.pattern.test(label)) {
        return { category, rule: rule.id };
      }
    }
    for (const custom of config.extraKeywords[category] ?? []) {
      if (matchesCustomKeyword(label, custom)) {
        return { category, rule: `custom_${category}:${custom}` };
      }
    }
  }
  return null;
};

const parseKeyChord = (
  key: string,
  modifiers?: string
): { mods: Set<string>; baseKey: string } => {
  const mods = new Set<string>();
  const addMod = (raw: string) => {
    const token = raw.trim().toLowerCase();
    if (token === "cmd" || token === "command" || token === "super" || token === "meta") {
      mods.add("meta");
    } else if (token === "ctrl" || token === "control") {
      mods.add("ctrl");
    } else if (token === "alt" || token === "option") {
      mods.add("alt");
    } else if (token === "shift") {
      mods.add("shift");
    }
  };

  if (modifiers) {
    for (const part of modifiers.split("+")) addMod(part);
  }
  const parts = key.split("+").map((part) => part.trim()).filter(Boolean);
  for (const prefix of parts.slice(0, -1)) addMod(prefix);
  const baseKey = (parts.at(-1) ?? "").toLowerCase();
  return { mods, baseKey };
};

const isMessagingApp = (element: ScreenAccessibilityElementInfo | null | undefined): boolean => {
  if (!element) return false;
  if (element.bundleId && MESSAGING_BUNDLE_IDS.has(element.bundleId.toLowerCase())) return true;
  if (element.appName && MESSAGING_APP_NAMES.has(element.appName.toLowerCase())) return true;
  return false;
};

const buildTargetSummary = (
  category: HighRiskCategory,
  element: ScreenAccessibilityElementInfo | null | undefined
): string => {
  const app = element?.appName?.trim();
  if (category === "credentials") {
    const fieldName = element?.title?.trim() || element?.description?.trim() || "Password / credential field";
    return app ? `${app} · ${fieldName}` : fieldName;
  }
  const label = element?.title?.trim() || element?.description?.trim() || element?.identifier?.trim();
  if (app && label) return `${app} · "${label}"`;
  if (label) return `"${label}"`;
  if (app) return app;
  return category;
};

/**
 * Classifies whether a Drive or Background HostScreen action poses high risk
 * (send, delete, payment, or credentials) using Accessibility control roles, labels,
 * key-shortcut context, and user-configurable rule overrides (Requirement 7.3).
 */
export function assessHighRiskAction(
  context: RiskAssessmentContext,
  rawConfig?: Partial<HighRiskRuleConfig>
): HighRiskMatch | null {
  const config = rawConfig ? normalizeHighRiskRuleConfig(rawConfig) : DEFAULT_HIGH_RISK_RULE_CONFIG;
  if (!config.enabled) return null;

  const { action, element } = context;

  // Read-only, passive, or focus-only actions never commit a high-risk operation.
  if (
    action.action === "screenshot" ||
    action.action === "wait" ||
    action.action === "move" ||
    action.action === "scroll" ||
    action.action === "drag" ||
    action.action === "ax_focus"
  ) {
    return null;
  }

  // Text entry (Drive `type` or Background `ax_insert_text`): high risk ONLY for credentials.
  // Typing words like "send" or "delete" into a regular note/draft must NOT trigger false positives.
  if (action.action === "type" || action.action === "ax_insert_text") {
    if (!config.categories.credentials) return null;
    const cred = isSecureOrCredentialField(element, config);
    if (!cred.matched) return null;
    return {
      category: "credentials",
      matchedRule: cred.rule ?? "credential_field",
      targetSummary: buildTargetSummary("credentials", element),
    };
  }

  // Click or Background AXPress: check interactive trigger role + title/description/identifier.
  if (action.action === "click" || action.action === "ax_press") {
    if (!isInteractiveTrigger(action, element, config)) return null;
    const label = normalizedLabelText(element);
    const matched = matchTriggerCategory(label, config);
    if (!matched) return null;
    return {
      category: matched.category,
      matchedRule: matched.rule,
      targetSummary: buildTargetSummary(matched.category, element),
    };
  }

  // Keyboard shortcuts (`key`): check paste into credentials, Cmd+Delete in Finder/lists,
  // Cmd+Enter in messaging apps, or Return/Space activating a focused high-risk button.
  if (action.action === "key") {
    const { mods, baseKey } = parseKeyChord(action.key ?? "", action.modifiers);

    // Pasting into a secure / credential field.
    if (config.categories.credentials && baseKey === "v" && (mods.has("meta") || mods.has("ctrl"))) {
      const cred = isSecureOrCredentialField(element, config);
      if (cred.matched) {
        return {
          category: "credentials",
          matchedRule: "paste_into_credential_field",
          targetSummary: buildTargetSummary("credentials", element),
        };
      }
    }

    // Cmd+Backspace / Cmd+Delete (macOS Move to Trash) when not inside an editable text box.
    if (
      config.categories.delete &&
      mods.has("meta") &&
      (baseKey === "backspace" || baseKey === "delete")
    ) {
      const inTextInput = Boolean(element?.role && TEXT_INPUT_ROLES.has(element.role));
      const inFinder =
        element?.bundleId?.toLowerCase() === FINDER_BUNDLE_ID ||
        element?.appName?.toLowerCase() === "finder" ||
        element?.appName === "访达";
      const onListItem =
        element?.role === "AXRow" ||
        element?.role === "AXOutline" ||
        element?.role === "AXCell" ||
        element?.role === "AXList";
      if (!inTextInput && (inFinder || onListItem)) {
        return {
          category: "delete",
          matchedRule: "shortcut_cmd_delete",
          targetSummary: buildTargetSummary("delete", element),
        };
      }
    }

    // Cmd+Return / Ctrl+Return in a messaging or email client.
    if (
      config.categories.send &&
      (mods.has("meta") || mods.has("ctrl")) &&
      (baseKey === "return" || baseKey === "enter") &&
      isMessagingApp(element)
    ) {
      return {
        category: "send",
        matchedRule: "shortcut_send_message",
        targetSummary: buildTargetSummary("send", element),
      };
    }

    // Return / Enter / Space while focus is directly on a high-risk button or menu item.
    if (
      mods.size === 0 &&
      (baseKey === "return" || baseKey === "enter" || baseKey === "space" || baseKey === " ") &&
      element?.role &&
      (INTERACTIVE_TRIGGER_ROLES.has(element.role) || config.extraTriggerRoles.includes(element.role))
    ) {
      const label = normalizedLabelText(element);
      const matched = matchTriggerCategory(label, config);
      if (matched) {
        return {
          category: matched.category,
          matchedRule: `keyboard_activate_${matched.rule}`,
          targetSummary: buildTargetSummary(matched.category, element),
        };
      }
    }
  }

  return null;
}
