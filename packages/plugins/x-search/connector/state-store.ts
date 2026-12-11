import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { normalizeHandleList, normalizeStringList } from "./filtering";
import {
  XSearchError,
  type KeywordMatchMode,
  type PluginState,
  type PopularityLevel,
  type WatchRule,
  type WatchRuleSummary,
} from "./types";

export const MAX_SEEN_POST_IDS = 500;
const RULE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface UpsertWatchRuleInput {
  id?: string;
  name: string;
  query: string;
  keywords?: string[];
  keywordMatchMode?: KeywordMatchMode;
  excludeKeywords?: string[];
  allowedHandles?: string[];
  excludedHandles?: string[];
  language?: string | null;
  minLikes?: number | null;
  minReposts?: number | null;
  minReplies?: number | null;
  minViews?: number | null;
  popularityLevel?: PopularityLevel;
  strictPopularityMetrics?: boolean;
  enableImageUnderstanding?: boolean;
  enableVideoUnderstanding?: boolean;
  lookbackDays?: number;
  maxResults?: number;
  enabled?: boolean;
  resetSeen?: boolean;
}

export function toRuleSummary(rule: WatchRule): WatchRuleSummary {
  const { seenPostIds, ...rest } = rule;
  return {
    ...rest,
    seenCount: seenPostIds.length,
  };
}

function slugifyRuleId(name: string, now: Date): string {
  const ascii = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  if (ascii && RULE_ID_PATTERN.test(ascii)) return ascii;
  return `rule-${now.getTime().toString(36)}`;
}

function normalizeThreshold(value: number | null | undefined, fieldName: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new XSearchError("INVALID_INPUT", `${fieldName} must be a non-negative integer.`);
  }
  return Math.floor(value);
}

function emptyState(): PluginState {
  return { version: 1, rules: [] };
}

export async function loadPluginState(stateFilePath: string | null): Promise<PluginState> {
  if (!stateFilePath) return emptyState();
  try {
    const raw = await readFile(stateFilePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<PluginState>;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.rules)) {
      return emptyState();
    }
    return {
      version: 1,
      rules: parsed.rules.filter((rule): rule is WatchRule => Boolean(rule && typeof rule.id === "string")),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return emptyState();
    }
    throw new XSearchError(
      "UPSTREAM_ERROR",
      `Failed to read watch rule state: ${error instanceof Error ? error.message : "unknown error"}`
    );
  }
}

export async function savePluginState(stateFilePath: string | null, state: PluginState): Promise<void> {
  if (!stateFilePath) {
    throw new XSearchError(
      "CONFIG_ERROR",
      "Persistent plugin state directory (OPENTEAM_PLUGIN_STATE_DIR) is not configured for this runtime."
    );
  }
  await mkdir(dirname(stateFilePath), { recursive: true });
  const tempPath = `${stateFilePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    await writeFile(tempPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await rename(tempPath, stateFilePath);
  } finally {
    await rm(tempPath, { force: true }).catch(() => {});
  }
}

export async function listWatchRules(
  stateFilePath: string | null,
  includeDisabled = true
): Promise<WatchRule[]> {
  const state = await loadPluginState(stateFilePath);
  return includeDisabled ? state.rules : state.rules.filter((rule) => rule.enabled);
}

export async function upsertWatchRule(
  stateFilePath: string | null,
  input: UpsertWatchRuleInput,
  now = new Date()
): Promise<{ created: boolean; rule: WatchRule }> {
  const name = input.name.trim();
  const query = input.query.trim();
  if (!name || !query) {
    throw new XSearchError("INVALID_INPUT", "name and query are required.");
  }

  const id = input.id?.trim() ? input.id.trim().toLowerCase() : slugifyRuleId(name, now);
  if (!RULE_ID_PATTERN.test(id)) {
    throw new XSearchError(
      "INVALID_INPUT",
      `Rule id "${id}" must match ^[a-z0-9][a-z0-9_-]{0,63}$.`
    );
  }

  const keywords = normalizeStringList(input.keywords);
  const excludeKeywords = normalizeStringList(input.excludeKeywords);
  const allowedHandles = normalizeHandleList(input.allowedHandles, "allowedHandles");
  const excludedHandles = normalizeHandleList(input.excludedHandles, "excludedHandles");

  const lookbackDays =
    input.lookbackDays === undefined ? 2 : Math.floor(input.lookbackDays);
  if (!Number.isFinite(lookbackDays) || lookbackDays < 1 || lookbackDays > 30) {
    throw new XSearchError("INVALID_INPUT", "lookbackDays must be an integer between 1 and 30.");
  }

  const maxResults =
    input.maxResults === undefined ? 10 : Math.floor(input.maxResults);
  if (!Number.isFinite(maxResults) || maxResults < 1 || maxResults > 30) {
    throw new XSearchError("INVALID_INPUT", "maxResults must be an integer between 1 and 30.");
  }

  const state = await loadPluginState(stateFilePath);
  const existingIndex = state.rules.findIndex((rule) => rule.id === id);
  const existing = existingIndex >= 0 ? state.rules[existingIndex]! : null;
  const nowIso = now.toISOString();

  const rule: WatchRule = {
    id,
    name,
    enabled: input.enabled ?? existing?.enabled ?? true,
    query,
    keywords,
    keywordMatchMode: input.keywordMatchMode ?? existing?.keywordMatchMode ?? "any",
    excludeKeywords,
    allowedHandles,
    excludedHandles,
    language:
      input.language === undefined
        ? (existing?.language ?? null)
        : (input.language?.trim() || null),
    minLikes:
      input.minLikes === undefined
        ? (existing?.minLikes ?? null)
        : normalizeThreshold(input.minLikes, "minLikes"),
    minReposts:
      input.minReposts === undefined
        ? (existing?.minReposts ?? null)
        : normalizeThreshold(input.minReposts, "minReposts"),
    minReplies:
      input.minReplies === undefined
        ? (existing?.minReplies ?? null)
        : normalizeThreshold(input.minReplies, "minReplies"),
    minViews:
      input.minViews === undefined
        ? (existing?.minViews ?? null)
        : normalizeThreshold(input.minViews, "minViews"),
    popularityLevel: input.popularityLevel ?? existing?.popularityLevel ?? "any",
    strictPopularityMetrics:
      input.strictPopularityMetrics ?? existing?.strictPopularityMetrics ?? false,
    enableImageUnderstanding:
      input.enableImageUnderstanding ?? existing?.enableImageUnderstanding ?? false,
    enableVideoUnderstanding:
      input.enableVideoUnderstanding ?? existing?.enableVideoUnderstanding ?? false,
    lookbackDays,
    maxResults,
    createdAt: existing?.createdAt ?? nowIso,
    updatedAt: nowIso,
    lastCheckedAt: input.resetSeen ? null : (existing?.lastCheckedAt ?? null),
    seenPostIds: input.resetSeen ? [] : (existing?.seenPostIds ?? []),
  };

  if (existingIndex >= 0) {
    state.rules[existingIndex] = rule;
  } else {
    state.rules.push(rule);
  }

  await savePluginState(stateFilePath, state);
  return { created: existing === null, rule };
}

export async function deleteWatchRule(
  stateFilePath: string | null,
  id: string
): Promise<{ deleted: boolean; id: string }> {
  const normalizedId = id.trim().toLowerCase();
  const state = await loadPluginState(stateFilePath);
  const nextRules = state.rules.filter((rule) => rule.id !== normalizedId);
  const deleted = nextRules.length !== state.rules.length;
  if (deleted) {
    await savePluginState(stateFilePath, { version: 1, rules: nextRules });
  }
  return { deleted, id: normalizedId };
}

export function mergeSeenPostIds(existing: string[], additions: string[]): string[] {
  const set = new Set<string>();
  const ordered: string[] = [];
  for (const id of [...existing, ...additions]) {
    const cleaned = id.trim();
    if (!cleaned) continue;
    if (set.has(cleaned)) {
      const idx = ordered.indexOf(cleaned);
      if (idx >= 0) ordered.splice(idx, 1);
    } else {
      set.add(cleaned);
    }
    ordered.push(cleaned);
  }
  if (ordered.length > MAX_SEEN_POST_IDS) {
    return ordered.slice(ordered.length - MAX_SEEN_POST_IDS);
  }
  return ordered;
}

export async function recordRuleCheck(
  stateFilePath: string | null,
  ruleId: string,
  newPostIds: string[],
  checkedAtIso: string
): Promise<WatchRule> {
  const state = await loadPluginState(stateFilePath);
  const index = state.rules.findIndex((rule) => rule.id === ruleId);
  if (index < 0) {
    throw new XSearchError("INVALID_INPUT", `Watch rule "${ruleId}" was not found.`);
  }
  const current = state.rules[index]!;
  const updated: WatchRule = {
    ...current,
    lastCheckedAt: checkedAtIso,
    updatedAt: checkedAtIso,
    seenPostIds: mergeSeenPostIds(current.seenPostIds, newPostIds),
  };
  state.rules[index] = updated;
  await savePluginState(stateFilePath, state);
  return updated;
}
