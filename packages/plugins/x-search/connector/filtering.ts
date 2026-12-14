import { parsePostReference } from "./oembed";
import {
  XSearchError,
  type FilterStats,
  type KeywordMatchMode,
  type PopularityLevel,
  type PopularitySignal,
  type SearchFilterOptions,
  type XPostItem,
  type XPostMetrics,
} from "./types";

export const MAX_XAI_HANDLES = 20;

export function normalizeHandle(raw: string): string {
  const cleaned = raw.trim().replace(/^@+/, "");
  if (!/^[a-zA-Z0-9_]{1,32}$/.test(cleaned)) {
    throw new XSearchError("INVALID_INPUT", `Invalid X handle "${raw}". Use letters, digits, and underscores only.`);
  }
  return cleaned;
}

export function normalizeHandleList(handles: string[] | undefined, fieldName: string): string[] {
  if (!handles || handles.length === 0) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of handles) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const handle = normalizeHandle(raw);
    const key = handle.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      normalized.push(handle);
    }
  }
  if (normalized.length > MAX_XAI_HANDLES) {
    throw new XSearchError(
      "INVALID_INPUT",
      `${fieldName} supports at most ${MAX_XAI_HANDLES} handles (received ${normalized.length}).`
    );
  }
  return normalized;
}

export function normalizeStringList(values: string[] | undefined, maxItems = 30): string[] {
  if (!values || values.length === 0) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    const cleaned = raw.trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(cleaned);
    }
  }
  if (result.length > maxItems) {
    throw new XSearchError("INVALID_INPUT", `List cannot exceed ${maxItems} items.`);
  }
  return result;
}

export function normalizeDateString(raw: string | undefined, fieldName: string): string | undefined {
  if (raw === undefined || raw === "") return undefined;
  const trimmed = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    throw new XSearchError("INVALID_INPUT", `${fieldName} must use YYYY-MM-DD format (received "${raw}").`);
  }
  const parsed = new Date(`${trimmed}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== trimmed) {
    throw new XSearchError("INVALID_INPUT", `${fieldName} is not a valid calendar date ("${raw}").`);
  }
  return trimmed;
}

export function shiftDateDays(dateStr: string, deltaDays: number): string {
  const parsed = new Date(`${dateStr}T00:00:00Z`);
  parsed.setUTCDate(parsed.getUTCDate() + deltaDays);
  return parsed.toISOString().slice(0, 10);
}

export function validateDateRange(fromDate?: string, toDate?: string): void {
  if (fromDate && toDate && fromDate > toDate) {
    throw new XSearchError(
      "INVALID_INPUT",
      `fromDate (${fromDate}) must not be later than toDate (${toDate}).`
    );
  }
}

export function extractPostIdFromUrl(url: string): string | null {
  try {
    return parsePostReference(url).id;
  } catch {
    return null;
  }
}

export function sanitizeMetric(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

export function hasAnyVerifiedMetric(metrics: XPostMetrics): boolean {
  return (
    metrics.likes !== null ||
    metrics.reposts !== null ||
    metrics.replies !== null ||
    metrics.views !== null
  );
}

function popularitySignalRank(signal: PopularitySignal): number {
  switch (signal) {
    case "high":
      return 3;
    case "medium":
      return 2;
    case "low":
      return 1;
    default:
      return 0;
  }
}

function engagementScore(metrics: XPostMetrics): number {
  const likes = metrics.likes ?? 0;
  const reposts = metrics.reposts ?? 0;
  const replies = metrics.replies ?? 0;
  const views = metrics.views ?? 0;
  return likes + reposts * 2 + replies * 1.5 + views / 1000;
}

function hasNumericThreshold(options: SearchFilterOptions): boolean {
  return (
    (typeof options.minLikes === "number" && options.minLikes > 0) ||
    (typeof options.minReposts === "number" && options.minReposts > 0) ||
    (typeof options.minReplies === "number" && options.minReplies > 0) ||
    (typeof options.minViews === "number" && options.minViews > 0)
  );
}

function checkPopularity(
  post: XPostItem,
  options: SearchFilterOptions
): { passed: boolean; unverifiedKept: boolean } {
  const strict = options.strictPopularityMetrics === true;
  const level: PopularityLevel = options.popularityLevel ?? "any";

  const thresholds: Array<[number | null | undefined, number | null]> = [
    [options.minLikes, post.metrics.likes],
    [options.minReposts, post.metrics.reposts],
    [options.minReplies, post.metrics.replies],
    [options.minViews, post.metrics.views],
  ];

  let missingRequiredMetric = false;
  for (const [minValue, actualValue] of thresholds) {
    if (typeof minValue !== "number" || minValue <= 0) continue;
    if (actualValue === null) {
      missingRequiredMetric = true;
      continue;
    }
    if (actualValue < minValue) {
      return { passed: false, unverifiedKept: false };
    }
  }

  if (missingRequiredMetric && strict) {
    return { passed: false, unverifiedKept: false };
  }

  if (level === "viral" && post.popularitySignal === "low") {
    return { passed: false, unverifiedKept: false };
  }
  if (level === "notable" && post.popularitySignal === "low" && !hasAnyVerifiedMetric(post.metrics)) {
    return { passed: false, unverifiedKept: false };
  }

  return {
    passed: true,
    unverifiedKept: missingRequiredMetric || (hasNumericThreshold(options) && post.metricStatus === "unverified"),
  };
}

export interface FilterResult {
  posts: XPostItem[];
  stats: FilterStats;
  warnings: string[];
}

export function filterAndRankPosts(
  rawPosts: XPostItem[],
  options: SearchFilterOptions,
  seenPostIds?: ReadonlySet<string>
): FilterResult {
  const keywords = normalizeStringList(options.keywords);
  const keywordMode: KeywordMatchMode = options.keywordMatchMode ?? "any";
  const excludeKeywords = normalizeStringList(options.excludeKeywords);
  const allowedHandles = new Set(
    normalizeHandleList(options.allowedHandles, "allowedHandles").map((h) => h.toLowerCase())
  );
  const excludedHandles = new Set(
    normalizeHandleList(options.excludedHandles, "excludedHandles").map((h) => h.toLowerCase())
  );

  const stats: FilterStats = {
    rawCount: rawPosts.length,
    keptCount: 0,
    skippedDuplicateCount: 0,
    filteredByKeywordCount: 0,
    filteredByExcludeKeywordCount: 0,
    filteredByHandleCount: 0,
    filteredByPopularityCount: 0,
    unverifiedMetricKeptCount: 0,
  };

  const batchSeen = new Set<string>();
  const kept: XPostItem[] = [];

  for (const post of rawPosts) {
    const dedupeKey = post.id || post.url;
    if (batchSeen.has(dedupeKey) || (seenPostIds && post.id && seenPostIds.has(post.id))) {
      stats.skippedDuplicateCount += 1;
      continue;
    }
    batchSeen.add(dedupeKey);

    const handleLower = post.authorHandle ? post.authorHandle.replace(/^@+/, "").toLowerCase() : null;
    if (allowedHandles.size > 0 && (!handleLower || !allowedHandles.has(handleLower))) {
      stats.filteredByHandleCount += 1;
      continue;
    }
    if (handleLower && excludedHandles.has(handleLower)) {
      stats.filteredByHandleCount += 1;
      continue;
    }

    const haystack = `${post.text}\n${post.summary ?? ""}\n${post.authorHandle ?? ""}`.toLowerCase();

    if (excludeKeywords.some((kw) => haystack.includes(kw.toLowerCase()))) {
      stats.filteredByExcludeKeywordCount += 1;
      continue;
    }

    let matchedKeywords: string[] = [];
    if (keywords.length > 0) {
      matchedKeywords = keywords.filter((kw) => haystack.includes(kw.toLowerCase()));
      const matched =
        keywordMode === "all" ? matchedKeywords.length === keywords.length : matchedKeywords.length > 0;
      if (!matched) {
        stats.filteredByKeywordCount += 1;
        continue;
      }
    }

    const popCheck = checkPopularity(post, options);
    if (!popCheck.passed) {
      stats.filteredByPopularityCount += 1;
      continue;
    }
    if (popCheck.unverifiedKept) {
      stats.unverifiedMetricKeptCount += 1;
    }

    kept.push({
      ...post,
      matchedKeywords,
    });
  }

  kept.sort((left, right) => {
    const leftScore = engagementScore(left.metrics);
    const rightScore = engagementScore(right.metrics);
    if (rightScore !== leftScore) return rightScore - leftScore;
    const signalDiff = popularitySignalRank(right.popularitySignal) - popularitySignalRank(left.popularitySignal);
    if (signalDiff !== 0) return signalDiff;
    if (left.grounded !== right.grounded) return left.grounded ? -1 : 1;
    return (right.publishedAt ?? "").localeCompare(left.publishedAt ?? "");
  });

  const limit =
    typeof options.maxResults === "number" && options.maxResults > 0
      ? Math.min(Math.floor(options.maxResults), 30)
      : 10;
  const sliced = kept.slice(0, limit);
  stats.keptCount = sliced.length;

  const warnings: string[] = [];
  if (stats.unverifiedMetricKeptCount > 0 && hasNumericThreshold(options)) {
    warnings.push(
      `xAI x_search did not report exact numeric engagement counts for ${stats.unverifiedMetricKeptCount} post(s); they are labeled metricStatus="unverified". Pass strictPopularityMetrics=true to exclude posts without confirmed counts.`
    );
  }
  if (allowedHandles.size > 0 && excludedHandles.size > 0) {
    warnings.push(
      "Both allowedHandles and excludedHandles were provided; allowedHandles was sent to xAI x_search and excludedHandles was enforced locally."
    );
  }

  return { posts: sliced, stats, warnings };
}
