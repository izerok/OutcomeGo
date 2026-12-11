import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createToolValidator } from "@outcomego/plugin-sdk/json-schema";
import { formatDateInTimezone, loadXSearchConfig } from "./config";
import {
  filterAndRankPosts,
  normalizeDateString,
  shiftDateDays,
  validateDateRange,
} from "./filtering";
import { fetchPublicPostOEmbed } from "./oembed";
import {
  deleteWatchRule,
  listWatchRules,
  recordRuleCheck,
  toRuleSummary,
  upsertWatchRule,
  type UpsertWatchRuleInput,
} from "./state-store";
import {
  XSearchError,
  type Fetcher,
  type WatchRule,
  type XSearchConfig,
} from "./types";
import { runXaiPostContext, runXaiPostSearch, runXaiTrendsSearch } from "./xai-client";

type Schema = {
  type: "object";
  properties: Record<string, any>;
  required?: string[];
  additionalProperties?: boolean;
};

type ToolAnnotations = {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  openWorldHint: boolean;
};

export interface ToolRuntimeDeps {
  config?: XSearchConfig;
  fetcher?: Fetcher;
  now?: () => Date;
  signal?: AbortSignal;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Schema;
  annotations: ToolAnnotations;
  run: (args: any, deps: Required<Pick<ToolRuntimeDeps, "config" | "fetcher" | "now">> & { signal?: AbortSignal }) => Promise<unknown>;
}

const READ_WORLD: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };
const READ_LOCAL: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE_LOCAL: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const DELETE_LOCAL: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
const CHECK_STATEFUL: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };

const stringArray = (maxItems: number, description: string) => ({
  type: "array",
  maxItems,
  items: { type: "string", minLength: 1, maxLength: 100 },
  description,
});

const nonNegativeInt = (description: string) => ({
  type: "integer",
  minimum: 0,
  description,
});

const nullableNonNegativeInt = (description: string) => ({
  type: ["integer", "null"],
  minimum: 0,
  description,
});

const FILTER_PROPERTIES = {
  keywords: stringArray(30, "Keywords to match against post text and summary (case-insensitive)."),
  keywordMatchMode: {
    type: "string",
    enum: ["any", "all"],
    description: "Whether a post must match 'any' (default) or 'all' specified keywords.",
  },
  excludeKeywords: stringArray(30, "Exclude posts containing any of these keywords (case-insensitive)."),
  allowedHandles: stringArray(20, "Only include posts from these X handles (without @, max 20)."),
  excludedHandles: stringArray(20, "Exclude posts from these X handles (without @, max 20)."),
  language: {
    type: "string",
    minLength: 1,
    maxLength: 24,
    description: "Optional language hint such as 'zh', 'en', or 'ja'.",
  },
  minLikes: nonNegativeInt("Minimum like count threshold (applied to reported metrics)."),
  minReposts: nonNegativeInt("Minimum repost/retweet count threshold."),
  minReplies: nonNegativeInt("Minimum reply count threshold."),
  minViews: nonNegativeInt("Minimum view count threshold."),
  popularityLevel: {
    type: "string",
    enum: ["any", "notable", "viral"],
    description: "Qualitative popularity filter guiding x_search ranking and local filtering.",
  },
  strictPopularityMetrics: {
    type: "boolean",
    description:
      "When true and numeric thresholds are set, drop posts whose metrics were not reported by x_search. Defaults to false (keeps them labeled metricStatus='unverified').",
  },
  enableImageUnderstanding: {
    type: "boolean",
    description: "Enable xAI image understanding for attached post media (uses extra vision tokens).",
  },
  enableVideoUnderstanding: {
    type: "boolean",
    description: "Enable xAI video understanding for attached post videos (uses extra video tokens).",
  },
};

function computeRuleDateRange(
  rule: WatchRule,
  now: Date,
  timezone: string,
  overrideLookbackDays?: number
): { fromDate: string; toDate: string } {
  const today = formatDateInTimezone(now, timezone);
  // xAI to_date is inclusive/exclusive across timezones; adding +1 day keeps same-day posts safely in window.
  const toDate = shiftDateDays(today, 1);

  if (typeof overrideLookbackDays === "number" && overrideLookbackDays >= 1) {
    return {
      fromDate: shiftDateDays(today, -Math.floor(overrideLookbackDays)),
      toDate,
    };
  }

  if (rule.lastCheckedAt) {
    const lastDate = new Date(rule.lastCheckedAt);
    if (!Number.isNaN(lastDate.getTime())) {
      const lastDay = formatDateInTimezone(lastDate, timezone);
      // Overlap by 1 day because xAI from_date has day granularity; seenPostIds prevents duplicates.
      return {
        fromDate: shiftDateDays(lastDay, -1),
        toDate,
      };
    }
  }

  return {
    fromDate: shiftDateDays(today, -rule.lookbackDays),
    toDate,
  };
}

export const tools: ToolDefinition[] = [
  {
    name: "get_plugin_status",
    description:
      "Inspect the X Public Search plugin status, operating mode ('full' with xAI x_search vs free 'oembed_only'), configured model/timezone, and saved watch rule counts. Free and read-only.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    annotations: READ_LOCAL,
    run: async (_args, { config }) => {
      const rules = await listWatchRules(config.stateFilePath, true);
      const capabilities =
        config.mode === "full"
          ? [
              "read_public_post (free oEmbed + optional x_search context)",
              "search_x_posts (live xAI x_search + keyword/popularity filtering)",
              "get_x_trends (live X trending topic digests)",
              "watch_rules + check_watch_rules (persistent incremental digests)",
            ]
          : [
              "read_public_post (free official X oEmbed)",
              "watch_rules management (configure XAI_API_KEY to execute live searches and checks)",
            ];
      return {
        mode: config.mode,
        hasXaiApiKey: Boolean(config.apiKey),
        baseUrl: config.baseUrl,
        model: config.model,
        timezone: config.timezone,
        persistentStateEnabled: Boolean(config.stateFilePath),
        watchRuleCount: rules.length,
        enabledRuleCount: rules.filter((rule) => rule.enabled).length,
        capabilities,
      };
    },
  },
  {
    name: "read_public_post",
    description:
      "Read a single public X (Twitter) post by URL or numeric status ID using X's official free oEmbed endpoint (works without XAI_API_KEY). Optionally enrich with xAI x_search discussion context when includeContext=true.",
    inputSchema: {
      type: "object",
      properties: {
        urlOrId: {
          type: "string",
          minLength: 1,
          maxLength: 500,
          description: "Public X/Twitter post URL (e.g. https://x.com/user/status/123) or numeric status ID.",
        },
        includeContext: {
          type: "boolean",
          description: "Optional. When true and XAI_API_KEY is configured, also fetches thread/discussion context via xAI x_search.",
        },
      },
      required: ["urlOrId"],
      additionalProperties: false,
    },
    annotations: READ_WORLD,
    run: async (args, { config, fetcher, signal }) => {
      const post = await fetchPublicPostOEmbed(args.urlOrId, fetcher, config.oembedTimeoutMs, signal);
      if (!args.includeContext) {
        return {
          ...post,
          source: "oembed",
        };
      }
      if (!config.apiKey) {
        return {
          ...post,
          source: "oembed",
          warning: "includeContext requested, but XAI_API_KEY is not configured; returned free oEmbed post only.",
        };
      }
      const context = await runXaiPostContext(config, post.url, post.authorHandle, fetcher, signal);
      return {
        ...post,
        source: "oembed+x_search",
        contextSummary: context.contextSummary,
        relatedCitations: context.citations,
        usage: context.usage,
      };
    },
  },
  {
    name: "search_x_posts",
    description:
      "Search public X posts via xAI's official x_search tool with deterministic local keyword, exclude-keyword, handle, and popularity filtering. Requires XAI_API_KEY.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          minLength: 1,
          maxLength: 300,
          description: "Topic, question, or search query for public X posts.",
        },
        ...FILTER_PROPERTIES,
        fromDate: {
          type: "string",
          description: "Optional start date in YYYY-MM-DD format.",
        },
        toDate: {
          type: "string",
          description: "Optional end date in YYYY-MM-DD format.",
        },
        maxResults: {
          type: "integer",
          minimum: 1,
          maximum: 30,
          description: "Maximum posts to return after filtering (default 10, max 30).",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: READ_WORLD,
    run: async (args, { config, fetcher, signal }) => {
      const fromDate = normalizeDateString(args.fromDate, "fromDate");
      const toDate = normalizeDateString(args.toDate, "toDate");
      validateDateRange(fromDate, toDate);

      const raw = await runXaiPostSearch(
        config,
        {
          query: args.query,
          keywords: args.keywords,
          keywordMatchMode: args.keywordMatchMode,
          excludeKeywords: args.excludeKeywords,
          allowedHandles: args.allowedHandles,
          excludedHandles: args.excludedHandles,
          fromDate,
          toDate,
          language: args.language,
          minLikes: args.minLikes,
          minReposts: args.minReposts,
          minReplies: args.minReplies,
          minViews: args.minViews,
          popularityLevel: args.popularityLevel,
          enableImageUnderstanding: args.enableImageUnderstanding,
          enableVideoUnderstanding: args.enableVideoUnderstanding,
          maxResults: args.maxResults,
        },
        fetcher,
        signal
      );

      const filtered = filterAndRankPosts(raw.posts, {
        keywords: args.keywords,
        keywordMatchMode: args.keywordMatchMode,
        excludeKeywords: args.excludeKeywords,
        allowedHandles: args.allowedHandles,
        excludedHandles: args.excludedHandles,
        minLikes: args.minLikes,
        minReposts: args.minReposts,
        minReplies: args.minReplies,
        minViews: args.minViews,
        popularityLevel: args.popularityLevel,
        strictPopularityMetrics: args.strictPopularityMetrics,
        maxResults: args.maxResults,
      });

      return {
        query: args.query,
        dateRange: { fromDate: fromDate ?? null, toDate: toDate ?? null },
        summary: raw.summary,
        posts: filtered.posts,
        filterStats: filtered.stats,
        citations: raw.citations,
        usage: raw.usage,
        warnings: filtered.warnings,
      };
    },
  },
  {
    name: "get_x_trends",
    description:
      "Summarize current hot topics and trending discussions on X by optional topic, region, and time window (24h, 3d, 7d), each with clickable representative post links. Requires XAI_API_KEY.",
    inputSchema: {
      type: "object",
      properties: {
        topic: {
          type: "string",
          minLength: 1,
          maxLength: 120,
          description: "Optional topic or domain focus (e.g. 'AI agents', 'crypto', 'open source').",
        },
        region: {
          type: "string",
          minLength: 1,
          maxLength: 60,
          description: "Optional region or language community (e.g. 'global', 'US', 'Japan', 'Chinese tech').",
        },
        timeWindow: {
          type: "string",
          enum: ["24h", "3d", "7d"],
          description: "Time window to inspect (default '24h').",
        },
        keywords: stringArray(20, "Optional keywords that trending discussions should relate to."),
        minLikes: nonNegativeInt("Optional minimum likes guidance for representative posts."),
        maxTopics: {
          type: "integer",
          minimum: 1,
          maximum: 15,
          description: "Maximum trending topics to return (default 5, max 15).",
        },
      },
      additionalProperties: false,
    },
    annotations: READ_WORLD,
    run: async (args, { config, fetcher, now, signal }) => {
      const timeWindow: "24h" | "3d" | "7d" = args.timeWindow ?? "24h";
      const lookbackDays = timeWindow === "7d" ? 7 : timeWindow === "3d" ? 3 : 1;
      const today = formatDateInTimezone(now(), config.timezone);
      const fromDate = shiftDateDays(today, -lookbackDays);
      const toDate = shiftDateDays(today, 1);
      const maxTopics = args.maxTopics ?? 5;

      const raw = await runXaiTrendsSearch(
        config,
        {
          topic: args.topic,
          region: args.region,
          timeWindow,
          fromDate,
          toDate,
          keywords: args.keywords,
          minLikes: args.minLikes,
          maxTopics,
        },
        fetcher,
        signal
      );

      const warnings: string[] = [];
      const trends = raw.trends.map((trend) => {
        const filtered = filterAndRankPosts(trend.representativePosts, {
          minLikes: args.minLikes,
          maxResults: 5,
        });
        for (const warning of filtered.warnings) {
          if (!warnings.includes(warning)) warnings.push(warning);
        }
        return {
          ...trend,
          representativePosts: filtered.posts,
        };
      });

      return {
        topic: args.topic ?? null,
        region: args.region ?? "global",
        timeWindow,
        dateRange: { fromDate, toDate },
        summary: raw.summary,
        trends,
        citations: raw.citations,
        usage: raw.usage,
        warnings,
      };
    },
  },
  {
    name: "list_watch_rules",
    description:
      "List persisted X search watch rules with their keyword filters, popularity thresholds, enabled state, lastCheckedAt, and seenCount. Free and local.",
    inputSchema: {
      type: "object",
      properties: {
        includeDisabled: {
          type: "boolean",
          description: "Include disabled rules (default true).",
        },
      },
      additionalProperties: false,
    },
    annotations: READ_LOCAL,
    run: async (args, { config }) => {
      const rules = await listWatchRules(config.stateFilePath, args.includeDisabled ?? true);
      return {
        persistentStateEnabled: Boolean(config.stateFilePath),
        rules: rules.map(toRuleSummary),
      };
    },
  },
  {
    name: "upsert_watch_rule",
    description:
      "Create or update a persistent X watch/filter rule (keywords, exclude keywords, handles, popularity thresholds, lookback window) for periodic deduplicated digest checks. Free and local.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          description: "Optional stable slug ID (^[a-z0-9][a-z0-9_-]{0,63}$). Auto-generated from name when omitted.",
        },
        name: {
          type: "string",
          minLength: 1,
          maxLength: 80,
          description: "Human-readable name for this watch rule.",
        },
        query: {
          type: "string",
          minLength: 1,
          maxLength: 300,
          description: "Base search topic/query executed during incremental checks.",
        },
        ...FILTER_PROPERTIES,
        minLikes: nullableNonNegativeInt("Minimum like threshold, or null to clear."),
        minReposts: nullableNonNegativeInt("Minimum repost threshold, or null to clear."),
        minReplies: nullableNonNegativeInt("Minimum reply threshold, or null to clear."),
        minViews: nullableNonNegativeInt("Minimum view threshold, or null to clear."),
        lookbackDays: {
          type: "integer",
          minimum: 1,
          maximum: 30,
          description: "Initial lookback window in days before first check (default 2, max 30).",
        },
        maxResults: {
          type: "integer",
          minimum: 1,
          maximum: 30,
          description: "Maximum new posts returned per check (default 10, max 30).",
        },
        enabled: {
          type: "boolean",
          description: "Whether this rule runs during batch check_watch_rules calls (default true).",
        },
        resetSeen: {
          type: "boolean",
          description: "When true, clears lastCheckedAt and seenPostIds so the next check starts fresh.",
        },
      },
      required: ["name", "query"],
      additionalProperties: false,
    },
    annotations: WRITE_LOCAL,
    run: async (args, { config, now }) => {
      const result = await upsertWatchRule(config.stateFilePath, args as UpsertWatchRuleInput, now());
      return {
        created: result.created,
        rule: toRuleSummary(result.rule),
      };
    },
  },
  {
    name: "delete_watch_rule",
    description: "Delete a saved X watch rule and its deduplication history by rule id. Free and local.",
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          description: "Rule ID to delete.",
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    annotations: DELETE_LOCAL,
    run: async (args, { config }) => deleteWatchRule(config.stateFilePath, args.id),
  },
  {
    name: "check_watch_rules",
    description:
      "Run an incremental X search for one saved watch rule (ruleId) or all enabled watch rules. Applies keyword and popularity filters, removes already-seen post IDs, and advances the saved deduplication cursor unless dryRun=true. Ideal for scheduled OutcomeGo Routines.",
    inputSchema: {
      type: "object",
      properties: {
        ruleId: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          description: "Optional specific rule ID to check. When omitted, checks all enabled rules.",
        },
        dryRun: {
          type: "boolean",
          description: "When true, returns matching new posts without updating lastCheckedAt or seenPostIds.",
        },
        overrideLookbackDays: {
          type: "integer",
          minimum: 1,
          maximum: 30,
          description: "Optional temporary override for the date lookback window in days.",
        },
      },
      additionalProperties: false,
    },
    annotations: CHECK_STATEFUL,
    run: async (args, { config, fetcher, now, signal }) => {
      if (!config.apiKey) {
        throw new XSearchError(
          "CONFIG_ERROR",
          "XAI_API_KEY is required to run check_watch_rules. Add it in plugin account settings."
        );
      }

      const allRules = await listWatchRules(config.stateFilePath, true);
      let targets: WatchRule[];
      if (args.ruleId) {
        const target = allRules.find((rule) => rule.id === args.ruleId.trim().toLowerCase());
        if (!target) {
          throw new XSearchError("INVALID_INPUT", `Watch rule "${args.ruleId}" does not exist.`);
        }
        targets = [target];
      } else {
        targets = allRules.filter((rule) => rule.enabled);
      }

      const currentNow = now();
      const checkedAt = currentNow.toISOString();
      const dryRun = args.dryRun === true;
      const results: Array<Record<string, unknown>> = [];
      let totalNewPosts = 0;

      for (const rule of targets) {
        const dateRange = computeRuleDateRange(rule, currentNow, config.timezone, args.overrideLookbackDays);
        try {
          const raw = await runXaiPostSearch(
            config,
            {
              query: rule.query,
              keywords: rule.keywords,
              keywordMatchMode: rule.keywordMatchMode,
              excludeKeywords: rule.excludeKeywords,
              allowedHandles: rule.allowedHandles,
              excludedHandles: rule.excludedHandles,
              fromDate: dateRange.fromDate,
              toDate: dateRange.toDate,
              language: rule.language,
              minLikes: rule.minLikes,
              minReposts: rule.minReposts,
              minReplies: rule.minReplies,
              minViews: rule.minViews,
              popularityLevel: rule.popularityLevel,
              enableImageUnderstanding: rule.enableImageUnderstanding,
              enableVideoUnderstanding: rule.enableVideoUnderstanding,
              maxResults: rule.maxResults,
            },
            fetcher,
            signal
          );

          const seenSet = new Set(rule.seenPostIds);
          const filtered = filterAndRankPosts(
            raw.posts,
            {
              keywords: rule.keywords,
              keywordMatchMode: rule.keywordMatchMode,
              excludeKeywords: rule.excludeKeywords,
              allowedHandles: rule.allowedHandles,
              excludedHandles: rule.excludedHandles,
              minLikes: rule.minLikes,
              minReposts: rule.minReposts,
              minReplies: rule.minReplies,
              minViews: rule.minViews,
              popularityLevel: rule.popularityLevel,
              strictPopularityMetrics: rule.strictPopularityMetrics,
              maxResults: rule.maxResults,
            },
            seenSet
          );

          if (!dryRun && config.stateFilePath) {
            await recordRuleCheck(
              config.stateFilePath,
              rule.id,
              filtered.posts.map((post) => post.id),
              checkedAt
            );
          }

          totalNewPosts += filtered.posts.length;
          results.push({
            ruleId: rule.id,
            ruleName: rule.name,
            status: "ok",
            dateRange,
            summary: raw.summary,
            newPosts: filtered.posts,
            skippedDuplicateCount: filtered.stats.skippedDuplicateCount,
            filterStats: filtered.stats,
            citations: raw.citations,
            usage: raw.usage,
            warnings: filtered.warnings,
          });
        } catch (error) {
          const code = error instanceof XSearchError ? error.code : "UPSTREAM_ERROR";
          const message = error instanceof Error ? error.message : "Failed to check watch rule.";
          results.push({
            ruleId: rule.id,
            ruleName: rule.name,
            status: "error",
            dateRange,
            newPosts: [],
            skippedDuplicateCount: 0,
            error: {
              code,
              message,
              retryable: error instanceof XSearchError ? error.retryable : true,
            },
          });
        }
      }

      return {
        checkedAt,
        dryRun,
        checkedRuleCount: targets.length,
        totalNewPosts,
        results,
      };
    },
  },
];

const validators = new Map(tools.map((tool) => [tool.name, createToolValidator(tool.inputSchema)]));

export async function callTool(name: string, args: unknown, deps: ToolRuntimeDeps = {}) {
  try {
    const tool = tools.find((entry) => entry.name === name);
    if (!tool) {
      throw new XSearchError("INVALID_INPUT", `Unknown tool "${name}".`);
    }
    const validation = validators.get(name)!(args ?? {});
    if (!validation.valid) {
      throw new XSearchError("INVALID_INPUT", `Invalid tool arguments: ${validation.errorMessage}`);
    }
    const config = deps.config ?? loadXSearchConfig();
    const fetcher = deps.fetcher ?? fetch;
    const now = deps.now ?? (() => new Date());
    const value = await tool.run(args ?? {}, { config, fetcher, now, signal: deps.signal });
    return {
      content: [{ type: "text" as const, text: JSON.stringify(value) }],
    };
  } catch (error) {
    const payload =
      error instanceof XSearchError
        ? { error: { code: error.code, message: error.message, retryable: error.retryable } }
        : {
            error: {
              code: "UPSTREAM_ERROR",
              message: error instanceof Error ? error.message : "X Public Search tool failed.",
              retryable: false,
            },
          };
    return {
      isError: true,
      content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    };
  }
}

export async function serveXSearch() {
  const server = new Server(
    { name: "outcomego-x-search", version: "0.1.0" },
    { capabilities: { tools: {} } }
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map(({ name, description, inputSchema, annotations }) => ({
      name,
      description,
      inputSchema,
      annotations,
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) =>
    callTool(request.params.name, request.params.arguments, { signal: extra.signal })
  );
  await server.connect(new StdioServerTransport());
}

if (import.meta.main) await serveXSearch();
