export type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type XSearchErrorCode =
  | "CONFIG_ERROR"
  | "INVALID_INPUT"
  | "AUTH_ERROR"
  | "RATE_LIMITED"
  | "NOT_FOUND"
  | "UPSTREAM_ERROR"
  | "TIMEOUT";

export class XSearchError extends Error {
  readonly code: XSearchErrorCode;
  readonly retryable: boolean;

  constructor(code: XSearchErrorCode, message: string, retryable = false) {
    super(message);
    this.name = "XSearchError";
    this.code = code;
    this.retryable = retryable;
  }
}

export type KeywordMatchMode = "any" | "all";
export type PopularityLevel = "any" | "notable" | "viral";
export type PopularitySignal = "high" | "medium" | "low" | "unknown";
export type MetricStatus = "verified" | "unverified";

export interface XPostMetrics {
  likes: number | null;
  reposts: number | null;
  replies: number | null;
  views: number | null;
}

export interface XPostItem {
  id: string;
  url: string;
  authorHandle: string | null;
  authorName: string | null;
  publishedAt: string | null;
  text: string;
  summary: string | null;
  metrics: XPostMetrics;
  metricStatus: MetricStatus;
  popularitySignal: PopularitySignal;
  matchedKeywords: string[];
  grounded: boolean;
}

export interface SearchFilterOptions {
  keywords?: string[];
  keywordMatchMode?: KeywordMatchMode;
  excludeKeywords?: string[];
  allowedHandles?: string[];
  excludedHandles?: string[];
  minLikes?: number | null;
  minReposts?: number | null;
  minReplies?: number | null;
  minViews?: number | null;
  popularityLevel?: PopularityLevel;
  strictPopularityMetrics?: boolean;
  maxResults?: number;
}

export interface FilterStats {
  rawCount: number;
  keptCount: number;
  skippedDuplicateCount: number;
  filteredByKeywordCount: number;
  filteredByExcludeKeywordCount: number;
  filteredByHandleCount: number;
  filteredByPopularityCount: number;
  unverifiedMetricKeptCount: number;
}

export interface WatchRule {
  id: string;
  name: string;
  enabled: boolean;
  query: string;
  keywords: string[];
  keywordMatchMode: KeywordMatchMode;
  excludeKeywords: string[];
  allowedHandles: string[];
  excludedHandles: string[];
  language: string | null;
  minLikes: number | null;
  minReposts: number | null;
  minReplies: number | null;
  minViews: number | null;
  popularityLevel: PopularityLevel;
  strictPopularityMetrics: boolean;
  enableImageUnderstanding: boolean;
  enableVideoUnderstanding: boolean;
  lookbackDays: number;
  maxResults: number;
  createdAt: string;
  updatedAt: string;
  lastCheckedAt: string | null;
  seenPostIds: string[];
}

export interface WatchRuleSummary extends Omit<WatchRule, "seenPostIds"> {
  seenCount: number;
}

export interface PluginState {
  version: 1;
  rules: WatchRule[];
}

export interface XSearchConfig {
  mode: "full" | "oembed_only";
  apiKey: string | null;
  baseUrl: string;
  model: string;
  timezone: string;
  stateDir: string | null;
  stateFilePath: string | null;
  requestTimeoutMs: number;
  oembedTimeoutMs: number;
}

export interface PublicPostOEmbed {
  id: string;
  url: string;
  authorName: string | null;
  authorHandle: string | null;
  authorUrl: string | null;
  text: string;
  html: string;
  providerName: string;
}

export interface XTrendItem {
  title: string;
  whyTrending: string;
  sentiment: string;
  representativePosts: XPostItem[];
}
