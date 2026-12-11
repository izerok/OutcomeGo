import { describe, expect, test } from "bun:test";
import { filterAndRankPosts, normalizeHandleList } from "../filtering";
import { MAX_SEEN_POST_IDS, mergeSeenPostIds } from "../state-store";
import { XSearchError, type XPostItem } from "../types";

function makePost(overrides: Partial<XPostItem> & { id: string }): XPostItem {
  return {
    id: overrides.id,
    url: overrides.url ?? `https://x.com/user_${overrides.id}/status/${overrides.id}`,
    authorHandle: overrides.authorHandle ?? `user_${overrides.id}`,
    authorName: overrides.authorName ?? `User ${overrides.id}`,
    publishedAt: overrides.publishedAt ?? "2026-12-10T08:00:00Z",
    text: overrides.text ?? "Default post text",
    summary: overrides.summary ?? null,
    metrics: overrides.metrics ?? { likes: null, reposts: null, replies: null, views: null },
    metricStatus: overrides.metricStatus ?? "unverified",
    popularitySignal: overrides.popularitySignal ?? "unknown",
    matchedKeywords: [],
    grounded: overrides.grounded ?? true,
  };
}

describe("filterAndRankPosts", () => {
  test("enforces keyword any/all modes and excludeKeywords deterministically", () => {
    const posts = [
      makePost({ id: "1", text: "Building an AI Agent with MCP tools today" }),
      makePost({ id: "2", text: "AI Agent giveaway spam click here" }),
      makePost({ id: "3", text: "MCP server benchmarks only" }),
      makePost({ id: "4", text: "Unrelated cooking recipe" }),
    ];

    const anyResult = filterAndRankPosts(posts, {
      keywords: ["AI Agent", "MCP"],
      keywordMatchMode: "any",
      excludeKeywords: ["giveaway"],
    });
    expect(anyResult.posts.map((p) => p.id)).toEqual(["1", "3"]);
    expect(anyResult.stats.filteredByExcludeKeywordCount).toBe(1);
    expect(anyResult.stats.filteredByKeywordCount).toBe(1);

    const allResult = filterAndRankPosts(posts, {
      keywords: ["AI Agent", "MCP"],
      keywordMatchMode: "all",
      excludeKeywords: ["giveaway"],
    });
    expect(allResult.posts.map((p) => p.id)).toEqual(["1"]);
    expect(allResult.posts[0]?.matchedKeywords).toEqual(["AI Agent", "MCP"]);
  });

  test("filters by popularity thresholds and handles unverified metrics transparently", () => {
    const posts = [
      makePost({
        id: "10",
        text: "Viral MCP release",
        metrics: { likes: 420, reposts: 90, replies: 25, views: 50000 },
        metricStatus: "verified",
        popularitySignal: "high",
      }),
      makePost({
        id: "11",
        text: "Low engagement MCP post",
        metrics: { likes: 12, reposts: 1, replies: 0, views: 300 },
        metricStatus: "verified",
        popularitySignal: "low",
      }),
      makePost({
        id: "12",
        text: "MCP release without exact counts",
        metrics: { likes: null, reposts: null, replies: null, views: null },
        metricStatus: "unverified",
        popularitySignal: "medium",
      }),
    ];

    const lenient = filterAndRankPosts(posts, {
      keywords: ["MCP"],
      minLikes: 100,
      strictPopularityMetrics: false,
    });
    expect(lenient.posts.map((p) => p.id)).toEqual(["10", "12"]);
    expect(lenient.stats.filteredByPopularityCount).toBe(1);
    expect(lenient.stats.unverifiedMetricKeptCount).toBe(1);
    expect(lenient.warnings.length).toBeGreaterThan(0);

    const strict = filterAndRankPosts(posts, {
      keywords: ["MCP"],
      minLikes: 100,
      strictPopularityMetrics: true,
    });
    expect(strict.posts.map((p) => p.id)).toEqual(["10"]);
    expect(strict.stats.filteredByPopularityCount).toBe(2);
  });

  test("deduplicates within batch and against seenPostIds, and ranks by engagement", () => {
    const posts = [
      makePost({
        id: "100",
        text: "Already seen post",
        metrics: { likes: 999, reposts: 100, replies: 10, views: 10000 },
        metricStatus: "verified",
      }),
      makePost({
        id: "101",
        text: "Smaller new post",
        metrics: { likes: 50, reposts: 5, replies: 2, views: 1000 },
        metricStatus: "verified",
      }),
      makePost({
        id: "102",
        text: "Bigger new post",
        metrics: { likes: 300, reposts: 40, replies: 10, views: 12000 },
        metricStatus: "verified",
      }),
      makePost({
        id: "102",
        text: "Duplicate in same batch",
        metrics: { likes: 300, reposts: 40, replies: 10, views: 12000 },
        metricStatus: "verified",
      }),
    ];

    const result = filterAndRankPosts(posts, {}, new Set(["100"]));
    expect(result.posts.map((p) => p.id)).toEqual(["102", "101"]);
    expect(result.stats.skippedDuplicateCount).toBe(2);
  });

  test("validates handle normalization and 20-handle limit", () => {
    expect(normalizeHandleList(["@OpenAI", "xai", "openai"], "allowedHandles")).toEqual(["OpenAI", "xai"]);
    const twentyOne = Array.from({ length: 21 }, (_, idx) => `handle_${idx}`);
    expect(() => normalizeHandleList(twentyOne, "allowedHandles")).toThrow(XSearchError);
  });

  test("caps seenPostIds ring buffer at MAX_SEEN_POST_IDS keeping newest IDs", () => {
    const existing = Array.from({ length: MAX_SEEN_POST_IDS }, (_, idx) => String(idx + 1));
    const merged = mergeSeenPostIds(existing, ["9001", "9002"]);
    expect(merged).toHaveLength(MAX_SEEN_POST_IDS);
    expect(merged[0]).toBe("3");
    expect(merged.slice(-2)).toEqual(["9001", "9002"]);
  });
});
