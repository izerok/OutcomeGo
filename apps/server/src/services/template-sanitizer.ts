import { createHash } from "node:crypto";
import {
  ApiError,
  DISALLOWED_ENTERPRISE_TEMPLATE_FIELDS,
  type EnterpriseBotTemplateV1,
  type OutcomeWorkflowTemplateV1,
  type TemplateSanitizationIssue,
  type TemplateSanitizationReport,
} from "@outcomego/contracts";
import type { PrismaClient } from "@outcomego/db";
import { pluginCatalog } from "@outcomego/plugins";
import { parseOutcomeGoMarketplace } from "../plugins/outcomego-marketplace";
import { getServerSpaceConfig } from "../space-mode";
import { ENTERPRISE_DEFAULT_BLOCKED_PLUGINS } from "./model-governance";
import {
  extractAcceptedOutcomeWorkflowBlueprint,
  findCycleKeys,
} from "./outcome-plan-service";
import { metadataRecord } from "./service-utils";

export interface TemplateSanitizationReportWithDigest extends TemplateSanitizationReport {
  digest: string;
}

export interface TemplateSanitizationResult<TDraft = Record<string, unknown>> {
  draft: TDraft;
  report: TemplateSanitizationReportWithDigest;
  canSubmit: boolean;
  digest: string;
}

export interface TemplateSanitizeOptions {
  /** Expected template kind for structural validation (DAG cycles, role slots, etc.). */
  templateKind?: "enterprise_bot" | "outcome_workflow";
  /** Additional enterprise sensitive keywords (e.g., customer names, internal codenames). */
  sensitiveTerms?: readonly string[];
  /** Known admitted plugin keys (marketplace / enterprise allowlist). */
  admittedPluginIds?: ReadonlySet<string>;
  /** Known unadmitted custom plugin keys (e.g., from `PluginDraft`). */
  customPluginIds?: ReadonlySet<string>;
  /** Additional fields already stripped before calling `sanitizeTemplatePayload`. */
  preStrippedFields?: readonly string[];
  /** Override environment lookup for deterministic tests. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Deterministic field names automatically stripped from enterprise templates.
 * Combines frozen `DISALLOWED_ENTERPRISE_TEMPLATE_FIELDS` with private chats,
 * private memories, custom model URLs, execution traces, and instance bindings.
 */
const AUTO_STRIP_FIELD_SET: ReadonlySet<string> = new Set([
  ...DISALLOWED_ENTERPRISE_TEMPLATE_FIELDS,
  // Private chats & conversation histories
  "messages",
  "chatHistory",
  "dmMessages",
  "privateChats",
  "transcript",
  "conversation",
  "channelMessages",
  // Private memory & user preferences
  "privateMemory",
  "personalMemory",
  "personalPreferences",
  "pendingMemoryExchanges",
  // Personal model URLs / provider endpoints
  "customModelUrl",
  "modelBaseUrl",
  "providerBaseUrl",
  "apiBaseUrl",
  "baseUrl",
  "endpointUrl",
  "providerAccount",
  "subscriptionId",
  // Historical approvals & execution traces
  "OutcomeOutput",
  "outputs",
  "OutcomeEvidence",
  "evidence",
  "OutcomeReview",
  "reviews",
  "humanReceipts",
  "executions",
  "runLedger",
  "rootRunId",
  "sourceRunId",
  "lastRunId",
  // Instance / user / device / secret bindings
  "executionBotId",
  "botId",
  "ownerId",
  "ownerUserId",
  "ProcessSecret",
  "BitwardenReadApproval",
  "bitwardenReadApprovals",
  "bitwardenApprovals",
  "targetComputerId",
  "runtimeSessionId",
  "runtimeSessionPath",
  "oauthToken",
  "accessToken",
  "refreshToken",
  "pluginConnections",
]);

interface PatternRule {
  code: string;
  regex: RegExp;
  message: string;
}

const SECRET_RULES: readonly PatternRule[] = [
  {
    code: "secret_openai_or_sk_key",
    regex: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,}\b/,
    message: "Detected a suspected API secret key (sk-...). Remove or replace with a placeholder.",
  },
  {
    code: "secret_github_token",
    regex: /\b(?:ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/,
    message: "Detected a suspected GitHub personal access token. Remove before exporting.",
  },
  {
    code: "secret_slack_token",
    regex: /\bxox[baprs][_-][A-Za-z0-9_-]{8,}\b/,
    message: "Detected a suspected Slack token (xox...). Remove before exporting.",
  },
  {
    code: "secret_aws_access_key",
    regex: /\bAKIA[0-9A-Z]{16}\b/,
    message: "Detected a suspected AWS access key ID (AKIA...). Remove before exporting.",
  },
  {
    code: "secret_jwt_token",
    regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
    message: "Detected a suspected JWT token. Remove before exporting.",
  },
  {
    code: "secret_pem_private_key",
    regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
    message: "Detected a PEM private key block. Remove before exporting.",
  },
  {
    code: "secret_bearer_token",
    regex: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/i,
    message: "Detected a Bearer authorization token. Remove before exporting.",
  },
  {
    code: "secret_connection_string_password",
    regex: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|mssql):\/\/[^:\s/@]+:[^@\s/]+@[^\s]+/i,
    message: "Detected a connection string containing embedded credentials. Remove before exporting.",
  },
];

const LOCAL_AND_INTRANET_PATH_RULES: readonly PatternRule[] = [
  {
    code: "local_path_macos",
    regex: /(?:^|[\s"'`(])\/Users\/[^\s"'`,;)]+/,
    message: "Detected a local macOS user path (/Users/...). Replace with a workspace-relative placeholder.",
  },
  {
    code: "local_path_linux",
    regex: /(?:^|[\s"'`(])\/home\/[^\s"'`,;)]+/,
    message: "Detected a local Linux user path (/home/...). Replace with a workspace-relative placeholder.",
  },
  {
    code: "local_path_windows",
    regex: /\b[A-Za-z]:\\Users\\[^\s"'`,;)]+/,
    message: "Detected a local Windows user path (C:\\Users\\...). Replace with a workspace-relative placeholder.",
  },
  {
    code: "intranet_ip_10",
    regex: /(?<![\d.])10\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\d.])/,
    message: "Detected an internal 10.x.x.x IP address. Replace with a non-sensitive host placeholder.",
  },
  {
    code: "intranet_ip_192_168",
    regex: /(?<![\d.])192\.168\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\d.])/,
    message: "Detected an internal 192.168.x.x IP address. Replace with a non-sensitive host placeholder.",
  },
  {
    code: "intranet_ip_172",
    regex: /(?<![\d.])172\.(?:1[6-9]|2\d|3[01])\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\d.])/,
    message: "Detected an internal 172.16-31.x.x IP address. Replace with a non-sensitive host placeholder.",
  },
];

const CUSTOMER_SENSITIVE_RULES: readonly PatternRule[] = [
  {
    code: "pii_mobile_phone",
    regex: /(?<!\d)1[3-9]\d{9}(?!\d)/,
    message: "Detected a suspected mobile phone number. Anonymize before exporting.",
  },
  {
    code: "pii_id_card",
    regex: /(?<!\d)[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/,
    message: "Detected a suspected national ID number. Anonymize before exporting.",
  },
  {
    code: "pii_email_address",
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/,
    message: "Detected a personal or customer email address. Replace with a generic placeholder.",
  },
  {
    code: "pii_bank_account",
    regex: /(?<!\d)(?:62\d{14,17}|\d{4}[-\s]\d{4}[-\s]\d{4}[-\s]\d{4,7})(?!\d)/,
    message: "Detected a suspected bank card or account number. Remove before exporting.",
  },
];

const PRIVATE_MEMORY_PREFIX = /^\[(?:note|episode)\]/i;

const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entryValue]) => entryValue !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`).join(",")}}`;
  }
  return JSON.stringify(value);
};

export const computeTemplateDigest = (value: unknown): string =>
  createHash("sha256").update(canonicalJson(value)).digest("hex");

const resolveSensitiveTerms = (
  options: TemplateSanitizeOptions
): string[] => {
  const env = options.env ?? process.env;
  const fromEnv = (env.OUTCOMEGO_ENTERPRISE_SENSITIVE_TERMS ?? "")
    .split(",")
    .map((term) => term.trim())
    .filter((term) => term.length >= 2);
  const fromOpt = (options.sensitiveTerms ?? [])
    .map((term) => term.trim())
    .filter((term) => term.length >= 2);
  return [...new Set([...fromEnv, ...fromOpt])];
};

const isPrivateMemoryEntry = (entry: unknown): boolean => {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const record = entry as Record<string, unknown>;
  if (record.visibilityClass === "personal_private") return true;
  if (record.scope === "user") return true;
  const text =
    typeof record.content === "string"
      ? record.content
      : typeof record.fact === "string"
        ? record.fact
        : "";
  return PRIVATE_MEMORY_PREFIX.test(text.trim());
};

const stripTemplateNode = (
  value: unknown,
  path: string,
  strippedFields: string[]
): unknown => {
  if (Array.isArray(value)) {
    if (path === "memory" || path.endsWith(".memory")) {
      const kept: unknown[] = [];
      value.forEach((item, index) => {
        const itemPath = `${path}[${index}]`;
        if (isPrivateMemoryEntry(item)) {
          strippedFields.push(`${itemPath}(personal_private_or_note)`);
          return;
        }
        kept.push(stripTemplateNode(item, itemPath, strippedFields));
      });
      return kept;
    }
    return value.map((item, index) => stripTemplateNode(item, `${path}[${index}]`, strippedFields));
  }
  if (!value || typeof value !== "object") {
    return value;
  }

  const output: Record<string, unknown> = {};
  for (const [key, entryValue] of Object.entries(value as Record<string, unknown>)) {
    const entryPath = path ? `${path}.${key}` : key;
    if (AUTO_STRIP_FIELD_SET.has(key)) {
      strippedFields.push(entryPath);
      continue;
    }
    output[key] = stripTemplateNode(entryValue, entryPath, strippedFields);
  }
  return output;
};

const scanStringsForBlockers = (
  value: unknown,
  path: string,
  blockers: TemplateSanitizationIssue[],
  sensitiveTerms: readonly string[]
): void => {
  if (typeof value === "string") {
    for (const rule of SECRET_RULES) {
      if (rule.regex.test(value)) {
        blockers.push({
          code: rule.code,
          fieldPath: path || "$",
          message: rule.message,
          severity: "blocker",
        });
      }
    }
    for (const rule of LOCAL_AND_INTRANET_PATH_RULES) {
      if (rule.regex.test(value)) {
        blockers.push({
          code: rule.code,
          fieldPath: path || "$",
          message: rule.message,
          severity: "blocker",
        });
      }
    }
    for (const rule of CUSTOMER_SENSITIVE_RULES) {
      if (rule.regex.test(value)) {
        blockers.push({
          code: rule.code,
          fieldPath: path || "$",
          message: rule.message,
          severity: "blocker",
        });
      }
    }
    const lowerValue = value.toLowerCase();
    for (const term of sensitiveTerms) {
      if (lowerValue.includes(term.toLowerCase())) {
        blockers.push({
          code: "sensitive_term_detected",
          fieldPath: path || "$",
          message: `Detected enterprise sensitive term (${JSON.stringify(term)}). Anonymize before exporting.`,
          severity: "blocker",
        });
      }
    }
    return;
  }

  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      scanStringsForBlockers(item, `${path}[${index}]`, blockers, sensitiveTerms);
    });
    return;
  }

  if (value && typeof value === "object") {
    for (const [key, entryValue] of Object.entries(value as Record<string, unknown>)) {
      const nextPath = path ? `${path}.${key}` : key;
      scanStringsForBlockers(entryValue, nextPath, blockers, sensitiveTerms);
    }
  }
};

const scanPluginsForBlockers = (
  draft: Record<string, unknown>,
  blockers: TemplateSanitizationIssue[],
  options: TemplateSanitizeOptions
): void => {
  const env = options.env ?? process.env;
  const envAllowed = new Set(
    (env.OUTCOMEGO_ENTERPRISE_ALLOWED_PLUGINS ?? "")
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean)
  );
  const pluginLists: Array<{ field: string; entries: unknown[] }> = [];
  if (Array.isArray(draft.requiredPlugins)) {
    pluginLists.push({ field: "requiredPlugins", entries: draft.requiredPlugins });
  }
  if (Array.isArray(draft.plugins)) {
    pluginLists.push({ field: "plugins", entries: draft.plugins });
  }

  for (const { field, entries } of pluginLists) {
    entries.forEach((entry, index) => {
      const record = entry && typeof entry === "object" && !Array.isArray(entry)
        ? (entry as Record<string, unknown>)
        : null;
      const pluginId =
        typeof entry === "string"
          ? entry.trim()
          : typeof record?.pluginId === "string"
            ? record.pluginId.trim()
            : "";
      if (!pluginId) return;
      const normalized = pluginId.toLowerCase();
      const fieldPath = `${field}[${index}].pluginId`;
      if (
        ENTERPRISE_DEFAULT_BLOCKED_PLUGINS.has(normalized) &&
        !envAllowed.has(normalized)
      ) {
        blockers.push({
          code: "unadmitted_custom_plugin",
          fieldPath,
          message: `Plugin '${pluginId}' is blocked by enterprise admission policy.`,
          severity: "blocker",
        });
        return;
      }
      if (options.customPluginIds?.has(pluginId) || options.customPluginIds?.has(normalized)) {
        blockers.push({
          code: "unadmitted_custom_plugin",
          fieldPath,
          message: `Custom draft plugin '${pluginId}' is not admitted for enterprise template distribution.`,
          severity: "blocker",
        });
        return;
      }
      if (
        options.admittedPluginIds &&
        options.admittedPluginIds.size > 0 &&
        !options.admittedPluginIds.has(pluginId) &&
        !options.admittedPluginIds.has(normalized) &&
        !envAllowed.has(normalized)
      ) {
        blockers.push({
          code: "unadmitted_custom_plugin",
          fieldPath,
          message: `Plugin '${pluginId}' is not in the admitted enterprise plugin catalog.`,
          severity: "blocker",
        });
      }
    });
  }
};

const scanWorkflowStructureForBlockers = (
  draft: Record<string, unknown>,
  blockers: TemplateSanitizationIssue[]
): void => {
  const roleSlots = Array.isArray(draft.roleSlots) ? draft.roleSlots : [];
  const slotKeys = new Set<string>();
  roleSlots.forEach((slot, index) => {
    const record = metadataRecord(slot);
    const slotKey = typeof record.slotKey === "string" ? record.slotKey.trim() : "";
    if (!slotKey) {
      blockers.push({
        code: "workflow_invalid_role_slot",
        fieldPath: `roleSlots[${index}].slotKey`,
        message: "Each roleSlot must have a non-empty slotKey.",
        severity: "blocker",
      });
      return;
    }
    slotKeys.add(slotKey);
  });

  const rawTasks = Array.isArray(draft.taskTemplates) ? draft.taskTemplates : [];
  const planTasksForCycleCheck: Array<{ key: string; dependsOn: string[] }> = [];
  const taskKeys = new Set<string>();

  rawTasks.forEach((task, index) => {
    const record = metadataRecord(task);
    const key = typeof record.planKey === "string" ? record.planKey.trim() : "";
    if (!key) {
      blockers.push({
        code: "workflow_invalid_task",
        fieldPath: `taskTemplates[${index}].planKey`,
        message: "Each taskTemplate must define a non-empty planKey.",
        severity: "blocker",
      });
      return;
    }
    taskKeys.add(key);
    const roleSlotKey = typeof record.roleSlotKey === "string" ? record.roleSlotKey.trim() : "";
    if (slotKeys.size > 0 && (!roleSlotKey || !slotKeys.has(roleSlotKey))) {
      blockers.push({
        code: "workflow_invalid_role_slot",
        fieldPath: `taskTemplates[${index}].roleSlotKey`,
        message: `Task '${key}' references unknown roleSlotKey '${roleSlotKey}'.`,
        severity: "blocker",
      });
    }
    const deps = Array.isArray(record.dependsOn)
      ? record.dependsOn.filter((dep): dep is string => typeof dep === "string").map((dep) => dep.trim()).filter(Boolean)
      : [];
    planTasksForCycleCheck.push({ key, dependsOn: deps });
  });

  rawTasks.forEach((task, index) => {
    const record = metadataRecord(task);
    const key = typeof record.planKey === "string" ? record.planKey.trim() : `index_${index}`;
    const deps = Array.isArray(record.dependsOn)
      ? record.dependsOn.filter((dep): dep is string => typeof dep === "string").map((dep) => dep.trim()).filter(Boolean)
      : [];
    for (const dep of deps) {
      if (!taskKeys.has(dep)) {
        blockers.push({
          code: "workflow_invalid_dependency",
          fieldPath: `taskTemplates[${index}].dependsOn`,
          message: `Task '${key}' depends on unknown planKey '${dep}'.`,
          severity: "blocker",
        });
      }
    }
  });

  if (planTasksForCycleCheck.length > 0) {
    const cycleKeys = findCycleKeys(planTasksForCycleCheck);
    if (cycleKeys.length > 0) {
      blockers.push({
        code: "workflow_dag_cycle",
        fieldPath: "taskTemplates",
        message: `Workflow task DAG contains a dependency cycle involving: ${cycleKeys.join(", ")}.`,
        severity: "blocker",
      });
    }
  }
};

/**
 * Deterministic enterprise template sanitizer and blocker scanner.
 * Automatically strips private chats, private memories, personal model bindings,
 * historical approvals/execution traces, and instance bindings, then blocks on
 * unaccepted Outcomes, secrets, local/intranet paths, customer PII, DAG cycles,
 * and unadmitted custom plugins.
 */
export function sanitizeTemplatePayload<TDraft = Record<string, unknown>>(
  raw: Record<string, unknown>,
  options: TemplateSanitizeOptions = {}
): TemplateSanitizationResult<TDraft> {
  const strippedFields: string[] = [...(options.preStrippedFields ?? [])];
  const blockers: TemplateSanitizationIssue[] = [];
  const warnings: TemplateSanitizationIssue[] = [];

  // Hard blocker when an Outcome snapshot is passed directly without acceptedAt.
  if (
    ("acceptedAt" in raw && (raw.acceptedAt === null || raw.acceptedAt === undefined)) &&
    (options.templateKind === "outcome_workflow" || raw.templateKind === "outcome_workflow")
  ) {
    blockers.push({
      code: "outcome_not_accepted",
      fieldPath: "acceptedAt",
      message: "Only accepted Outcomes (acceptedAt != null) can be exported as enterprise workflow templates.",
      severity: "blocker",
    });
  }

  const sanitized = stripTemplateNode(raw, "", strippedFields) as Record<string, unknown>;
  if ("acceptedAt" in sanitized) {
    delete sanitized.acceptedAt;
    strippedFields.push("acceptedAt");
  }

  if (strippedFields.length > 0) {
    warnings.push({
      code: "fields_auto_stripped",
      fieldPath: "$",
      message: `Automatically stripped ${strippedFields.length} sensitive/environment-bound field(s) before export.`,
      severity: "warning",
    });
  }

  const sensitiveTerms = resolveSensitiveTerms(options);
  scanStringsForBlockers(sanitized, "", blockers, sensitiveTerms);
  scanPluginsForBlockers(sanitized, blockers, options);

  const effectiveKind =
    options.templateKind ??
    (sanitized.templateKind === "outcome_workflow"
      ? "outcome_workflow"
      : sanitized.templateKind === "enterprise_bot"
        ? "enterprise_bot"
        : undefined);
  if (effectiveKind === "outcome_workflow" || Array.isArray(sanitized.taskTemplates)) {
    scanWorkflowStructureForBlockers(sanitized, blockers);
  }

  const uniqueStripped = [...new Set(strippedFields)];
  const digest = computeTemplateDigest(sanitized);
  const canSubmit = blockers.length === 0;
  const report: TemplateSanitizationReportWithDigest = {
    strippedFields: uniqueStripped,
    warnings,
    blockers,
    canSubmit,
    digest,
  };

  return {
    draft: sanitized as TDraft,
    report,
    canSubmit,
    digest,
  };
}

/** Resolves admitted marketplace plugins and unadmitted custom draft plugins from the DB. */
export async function loadPluginAdmissionSets(
  prisma: PrismaClient
): Promise<{ admittedPluginIds: Set<string>; customPluginIds: Set<string> }> {
  const admittedPluginIds = new Set<string>(pluginCatalog.map((plugin) => plugin.key));
  const sources = await prisma.pluginSource.findMany({ select: { manifest: true } });
  for (const source of sources) {
    try {
      for (const plugin of parseOutcomeGoMarketplace(source.manifest).plugins) {
        admittedPluginIds.add(plugin.key);
      }
    } catch {
      /* Ignore invalid marketplace manifest snapshots. */
    }
  }
  const drafts = await prisma.pluginDraft.findMany({ select: { definition: true } });
  const customPluginIds = new Set<string>();
  for (const draft of drafts) {
    const key = metadataRecord(draft.definition).key;
    if (typeof key === "string" && key.trim()) {
      customPluginIds.add(key.trim());
    }
  }
  return { admittedPluginIds, customPluginIds };
}

/**
 * Extracts and deterministically sanitizes an enterprise `Bot` into an `EnterpriseBotTemplateV1`
 * draft, stripping private chats, personal memories, personal model bindings, and instance secrets.
 */
export async function sanitizeBotForEnterpriseTemplate(
  prisma: PrismaClient,
  botId: string,
  options: {
    actorUserId?: string | null;
    sensitiveTerms?: readonly string[];
    env?: NodeJS.ProcessEnv;
  } = {}
): Promise<TemplateSanitizationResult<EnterpriseBotTemplateV1>> {
  const space = getServerSpaceConfig(options.env);
  if (space.spaceKind !== "enterprise") {
    throw new ApiError(
      403,
      "personal_space_export_forbidden",
      "Personal space Bots cannot be exported to the enterprise template catalog"
    );
  }

  const bot = await prisma.bot.findUnique({
    where: { id: botId },
    include: {
      savedSkills: { orderBy: { createdAt: "asc" } },
      routines: { where: { deletedAt: null }, orderBy: { createdAt: "asc" } },
      connectorStates: { select: { platform: true } },
    },
  });
  if (!bot) {
    throw new ApiError(404, "bot_not_found", "Bot not found");
  }
  if (bot.spaceType !== "enterprise" || (space.enterpriseId && bot.enterpriseId !== space.enterpriseId)) {
    throw new ApiError(
      403,
      "personal_space_export_forbidden",
      "Only enterprise Bots belonging to the active enterprise workspace can be exported"
    );
  }
  if (options.actorUserId && bot.ownerUserId && bot.ownerUserId !== options.actorUserId) {
    throw new ApiError(
      403,
      "bot_ownership_forbidden",
      "Only the Bot owner can export this Bot as an enterprise template"
    );
  }

  const preStrippedFields: string[] = [];
  if (bot.inferenceProvider) preStrippedFields.push("bot.inferenceProvider");
  if (bot.inferenceModel) preStrippedFields.push("bot.inferenceModel");
  if (bot.inferenceReasoning) preStrippedFields.push("bot.inferenceReasoning");
  if (bot.defaultDirectory) preStrippedFields.push("bot.defaultDirectory");
  if (bot.assignedComputerId) preStrippedFields.push("bot.assignedComputerId");
  if (bot.ownerUserId) preStrippedFields.push("bot.ownerUserId");
  if (bot.draftAllowedRecipients.length > 0) preStrippedFields.push("bot.draftAllowedRecipients");

  const [memories, dmCount, secretCount, bitwardenCount, pluginAdmission] = await Promise.all([
    prisma.memoryFact.findMany({
      where: {
        writtenByBotId: bot.id,
        supersededAt: null,
      },
      orderBy: { sourceOrdinal: "asc" },
    }),
    prisma.message.count({ where: { botId: bot.id } }),
    prisma.processSecret.count(),
    prisma.bitwardenReadApproval.count({ where: { botId: bot.id } }),
    loadPluginAdmissionSets(prisma),
  ]);

  if (dmCount > 0) preStrippedFields.push("bot.privateChats");
  if (secretCount > 0) preStrippedFields.push("bot.processSecrets");
  if (bitwardenCount > 0) preStrippedFields.push("bot.bitwardenReadApprovals");

  const approvedMemory: Array<{ kind: "profile" | "log"; content: string }> = [];
  for (const [index, fact] of memories.entries()) {
    if (
      fact.visibilityClass === "personal_private" ||
      fact.scope === "user" ||
      PRIVATE_MEMORY_PREFIX.test(fact.fact.trim())
    ) {
      preStrippedFields.push(`memory[${index}](personal_private)`);
      continue;
    }
    approvedMemory.push({
      kind: fact.tier === "profile" ? "profile" : "log",
      content: fact.fact,
    });
  }

  const routines = bot.routines.map((routine, index) => {
    if (routine.inferenceProvider) preStrippedFields.push(`routines[${index}].inferenceProvider`);
    if (routine.inferenceModel) preStrippedFields.push(`routines[${index}].inferenceModel`);
    if (routine.inferenceReasoning) preStrippedFields.push(`routines[${index}].inferenceReasoning`);
    if (routine.targetComputerId) preStrippedFields.push(`routines[${index}].targetComputerId`);
    return {
      slug: routine.slug,
      name: routine.name,
      description: routine.name,
      content: routine.prompt,
      scheduleText: routine.scheduleText,
    };
  });

  const requiredPlugins = [...new Set(bot.connectorStates.map((c) => c.platform))]
    .filter(Boolean)
    .map((pluginId) => ({ pluginId }));

  const rawDraft: EnterpriseBotTemplateV1 = {
    schemaVersion: "1",
    templateKind: "enterprise_bot",
    profile: {
      name: bot.name,
      ...(bot.title ? { title: bot.title } : {}),
      description: bot.description || `${bot.name} enterprise role template`,
      avatarColor: bot.color,
      avatarShape: bot.icon,
    },
    instructions: bot.instructions,
    memory: approvedMemory,
    skills: bot.savedSkills.map((skill) => ({
      name: skill.name,
      description: skill.description,
      content: skill.body,
    })),
    routines,
    requiredPlugins,
    runtimeEngine: bot.runtimeEngine === "acp" ? "acp" : "pi",
  };

  return sanitizeTemplatePayload<EnterpriseBotTemplateV1>(
    rawDraft as unknown as Record<string, unknown>,
    {
      templateKind: "enterprise_bot",
      sensitiveTerms: options.sensitiveTerms,
      admittedPluginIds: pluginAdmission.admittedPluginIds,
      customPluginIds: pluginAdmission.customPluginIds,
      preStrippedFields,
      env: options.env,
    }
  );
}

/**
 * Extracts and deterministically sanitizes an enterprise Outcome into an
 * `OutcomeWorkflowTemplateV1` preview/submission result.
 * Unaccepted Outcomes (`acceptedAt == null`) produce `canSubmit = false` with an
 * `outcome_not_accepted` blocker (or throw when `throwOnUnaccepted` is true).
 */
export async function sanitizeOutcomeForEnterpriseTemplate(
  prisma: PrismaClient,
  outcomeId: string,
  options: {
    sensitiveTerms?: readonly string[];
    throwOnUnaccepted?: boolean;
    env?: NodeJS.ProcessEnv;
  } = {}
): Promise<TemplateSanitizationResult<OutcomeWorkflowTemplateV1 | null>> {
  const pluginAdmission = await loadPluginAdmissionSets(prisma);
  try {
    const extracted = await extractAcceptedOutcomeWorkflowBlueprint(prisma, outcomeId, {
      env: options.env,
    });
    return sanitizeTemplatePayload<OutcomeWorkflowTemplateV1>(
      extracted.blueprint as unknown as Record<string, unknown>,
      {
        templateKind: "outcome_workflow",
        sensitiveTerms: options.sensitiveTerms,
        admittedPluginIds: pluginAdmission.admittedPluginIds,
        customPluginIds: pluginAdmission.customPluginIds,
        preStrippedFields: extracted.strippedFields,
        env: options.env,
      }
    );
  } catch (error) {
    if (
      !options.throwOnUnaccepted &&
      error instanceof ApiError &&
      (error.code === "outcome_not_accepted" || error.code === "outcome_contract_not_approved")
    ) {
      const digest = computeTemplateDigest({ outcomeId, code: error.code });
      const report: TemplateSanitizationReportWithDigest = {
        strippedFields: [],
        warnings: [],
        blockers: [
          {
            code: error.code,
            fieldPath: error.code === "outcome_not_accepted" ? "outcome.acceptedAt" : "outcome.currentRevision.status",
            message: error.message,
            severity: "blocker",
          },
        ],
        canSubmit: false,
        digest,
      };
      return {
        draft: null,
        report,
        canSubmit: false,
        digest,
      };
    }
    throw error;
  }
}
