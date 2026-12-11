import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadXSearchConfig, normalizeXaiBaseUrl } from "../config";
import { callTool } from "../server";
import type { Fetcher } from "../types";

function parseToolPayload(result: { content: Array<{ text: string }>; isError?: boolean }) {
  return JSON.parse(result.content[0]!.text);
}

describe("config security boundaries", () => {
  test("accepts HTTPS and local/LAN/Tailscale HTTP, rejects public HTTP and embedded credentials", () => {
    expect(normalizeXaiBaseUrl("")).toBe("https://api.x.ai/v1");
    expect(normalizeXaiBaseUrl("https://proxy.example.com/v1/")).toBe("https://proxy.example.com/v1");
    expect(normalizeXaiBaseUrl("http://127.0.0.1:8080/v1")).toBe("http://127.0.0.1:8080/v1");
    expect(normalizeXaiBaseUrl("http://192.168.1.20:8080/v1")).toBe("http://192.168.1.20:8080/v1");
    expect(normalizeXaiBaseUrl("http://mybox.tailnet.ts.net:8080/v1")).toBe("http://mybox.tailnet.ts.net:8080/v1");
    expect(() => normalizeXaiBaseUrl("http://api.x.ai/v1")).toThrow();
    expect(() => normalizeXaiBaseUrl("https://user:pass@api.x.ai/v1")).toThrow();
  });
});

describe("MCP tools end-to-end", () => {
  test("free oembed_only mode works without XAI_API_KEY and blocks paid search cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "x-search-free-"));
    try {
      const config = loadXSearchConfig({
        OPENTEAM_PLUGIN_STATE_DIR: dir,
      });
      let fetchCalls = 0;
      const fetcher: Fetcher = async (input) => {
        fetchCalls += 1;
        const url = String(input);
        if (url.startsWith("https://publish.twitter.com/oembed")) {
          return new Response(
            JSON.stringify({
              url: "https://twitter.com/alice/status/555",
              author_name: "Alice",
              author_url: "https://twitter.com/alice",
              html: "<p>Hello public X!</p>",
            }),
            { status: 200 }
          );
        }
        throw new Error(`Unexpected upstream call: ${url}`);
      };

      const status = parseToolPayload(await callTool("get_plugin_status", {}, { config, fetcher }));
      expect(status.mode).toBe("oembed_only");
      expect(status.hasXaiApiKey).toBe(false);
      expect(status.persistentStateEnabled).toBe(true);

      const post = parseToolPayload(
        await callTool("read_public_post", { urlOrId: "https://x.com/alice/status/555" }, { config, fetcher })
      );
      expect(post.text).toBe("Hello public X!");
      expect(post.source).toBe("oembed");
      expect(fetchCalls).toBe(1);

      const searchErr = await callTool("search_x_posts", { query: "AI agents" }, { config, fetcher });
      expect(searchErr.isError).toBe(true);
      expect(parseToolPayload(searchErr).error.code).toBe("CONFIG_ERROR");
      expect(fetchCalls).toBe(1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("full mode executes x_search with citations grounding, local filtering, and secret redaction", async () => {
    const dir = await mkdtemp(join(tmpdir(), "x-search-full-"));
    try {
      const secretKey = "xai-super-secret-test-key-987654";
      const config = loadXSearchConfig({
        XAI_API_KEY: secretKey,
        XAI_MODEL: "grok-4-1-fast",
        X_SEARCH_DEFAULT_TIMEZONE: "Asia/Shanghai",
        OPENTEAM_PLUGIN_STATE_DIR: dir,
      });

      const capturedBodies: Array<Record<string, any>> = [];
      const fetcher: Fetcher = async (_input, init) => {
        capturedBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return new Response(
          JSON.stringify({
            output_text: JSON.stringify({
              summary: "Two AI Agent posts found.",
              posts: [
                {
                  id: "2001",
                  url: "https://x.com/dev_one/status/2001",
                  author_handle: "dev_one",
                  author_name: "Dev One",
                  published_at: "2026-12-10T09:00:00Z",
                  text: "Open-source AI Agent with MCP just hit 10k stars!",
                  summary: "MCP agent release",
                  likes: 350,
                  reposts: 80,
                  replies: 15,
                  views: 42000,
                  popularity_signal: "high",
                },
                {
                  id: "2002",
                  url: "https://x.com/dev_two/status/2002",
                  author_handle: "dev_two",
                  author_name: "Dev Two",
                  published_at: "2026-12-10T10:00:00Z",
                  text: "Small AI Agent MCP demo",
                  summary: "Small demo",
                  likes: 15,
                  reposts: 2,
                  replies: 1,
                  views: 400,
                  popularity_signal: "low",
                },
              ],
            }),
            citations: ["https://x.com/dev_one/status/2001"],
            usage: { input_tokens: 120, output_tokens: 90, total_tokens: 210, server_side_tool_usage: { x_search: 2 } },
          }),
          { status: 200 }
        );
      };

      const searchResult = parseToolPayload(
        await callTool(
          "search_x_posts",
          {
            query: "AI Agent MCP",
            keywords: ["MCP"],
            allowedHandles: ["@dev_one", "dev_two"],
            fromDate: "2026-12-08",
            toDate: "2026-12-11",
            minLikes: 100,
          },
          { config, fetcher }
        )
      );

      expect(capturedBodies[0]?.tools?.[0]).toEqual({
        type: "x_search",
        allowed_x_handles: ["dev_one", "dev_two"],
        from_date: "2026-12-08",
        to_date: "2026-12-11",
      });
      expect(searchResult.posts).toHaveLength(1);
      expect(searchResult.posts[0]).toMatchObject({
        id: "2001",
        grounded: true,
        metricStatus: "verified",
        matchedKeywords: ["MCP"],
      });
      expect(searchResult.filterStats.filteredByPopularityCount).toBe(1);
      expect(searchResult.usage.xSearchCalls).toBe(2);

      // Verify secret redaction when upstream echoes key in an error body
      const leakingFetcher: Fetcher = async () =>
        new Response(`Upstream error involving ${secretKey}`, { status: 500 });
      const errorRes = await callTool("search_x_posts", { query: "test" }, { config, fetcher: leakingFetcher });
      expect(errorRes.isError).toBe(true);
      expect(errorRes.content[0]!.text).not.toContain(secretKey);
      expect(errorRes.content[0]!.text).toContain("[REDACTED]");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("watch rules support atomic persistence, dryRun, idempotent incremental dedupe, and error isolation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "x-search-rules-"));
    try {
      const config = loadXSearchConfig({
        XAI_API_KEY: "xai-test-key-12345",
        X_SEARCH_DEFAULT_TIMEZONE: "Asia/Shanghai",
        OPENTEAM_PLUGIN_STATE_DIR: dir,
      });

      const created = parseToolPayload(
        await callTool(
          "upsert_watch_rule",
          {
            id: "ai-digest",
            name: "AI Agent Digest",
            query: "AI Agent MCP updates",
            keywords: ["MCP", "Agent"],
            keywordMatchMode: "any",
            minLikes: 50,
            lookbackDays: 3,
          },
          { config, now: () => new Date("2026-12-10T01:00:00Z") }
        )
      );
      expect(created.created).toBe(true);
      expect(created.rule.id).toBe("ai-digest");
      expect(created.rule.seenCount).toBe(0);

      await callTool(
        "upsert_watch_rule",
        {
          id: "failing-rule",
          name: "Broken Query Rule",
          query: "trigger-error",
          keywords: ["error"],
        },
        { config, now: () => new Date("2026-12-10T01:00:00Z") }
      );

      const seenFromDates: string[] = [];
      const fetcher: Fetcher = async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        const userText = String(body.input?.[1]?.content ?? "");
        const fromDate = String(body.tools?.[0]?.from_date ?? "");
        seenFromDates.push(fromDate);
        if (userText.includes("trigger-error")) {
          return new Response("upstream failure", { status: 503 });
        }
        return new Response(
          JSON.stringify({
            output_text: JSON.stringify({
              summary: "Latest AI Agent posts",
              posts: [
                {
                  id: "5001",
                  url: "https://x.com/builder/status/5001",
                  author_handle: "builder",
                  author_name: "Builder",
                  published_at: "2026-12-10T02:00:00Z",
                  text: "New MCP protocol release for AI Agents",
                  summary: "MCP release",
                  likes: 180,
                  reposts: 40,
                  replies: 12,
                  views: 9000,
                  popularity_signal: "high",
                },
              ],
            }),
            citations: ["https://x.com/builder/status/5001"],
          }),
          { status: 200 }
        );
      };

      // 1) dryRun must not advance cursor or seenPostIds
      const dryRunRes = parseToolPayload(
        await callTool(
          "check_watch_rules",
          { ruleId: "ai-digest", dryRun: true },
          { config, fetcher, now: () => new Date("2026-12-10T02:30:00Z") }
        )
      );
      expect(dryRunRes.dryRun).toBe(true);
      expect(dryRunRes.totalNewPosts).toBe(1);
      const afterDryRun = parseToolPayload(await callTool("list_watch_rules", {}, { config }));
      expect(afterDryRun.rules.find((r: any) => r.id === "ai-digest").seenCount).toBe(0);
      expect(afterDryRun.rules.find((r: any) => r.id === "ai-digest").lastCheckedAt).toBeNull();

      // 2) Batch real run: ai-digest succeeds & advances cursor; failing-rule fails cleanly without breaking ai-digest
      const firstRun = parseToolPayload(
        await callTool(
          "check_watch_rules",
          {},
          { config, fetcher, now: () => new Date("2026-12-10T03:00:00Z") }
        )
      );
      expect(firstRun.checkedRuleCount).toBe(2);
      expect(firstRun.totalNewPosts).toBe(1);
      expect(firstRun.results.find((r: any) => r.ruleId === "ai-digest").status).toBe("ok");
      expect(firstRun.results.find((r: any) => r.ruleId === "failing-rule").status).toBe("error");

      const afterFirst = parseToolPayload(await callTool("list_watch_rules", {}, { config }));
      expect(afterFirst.rules.find((r: any) => r.id === "ai-digest").seenCount).toBe(1);
      expect(afterFirst.rules.find((r: any) => r.id === "failing-rule").lastCheckedAt).toBeNull();

      // 3) Second run with same upstream posts returns 0 new posts (idempotent dedupe) and uses 1-day overlap from_date
      const secondRun = parseToolPayload(
        await callTool(
          "check_watch_rules",
          { ruleId: "ai-digest" },
          { config, fetcher, now: () => new Date("2026-12-11T01:00:00Z") }
        )
      );
      expect(secondRun.totalNewPosts).toBe(0);
      expect(secondRun.results[0].skippedDuplicateCount).toBe(1);
      // Last check was 2026-12-10 in Asia/Shanghai -> overlap from_date should be 2026-12-09
      expect(seenFromDates[seenFromDates.length - 1]).toBe("2026-12-09");

      // 4) Delete rule cleans up state
      const delRes = parseToolPayload(await callTool("delete_watch_rule", { id: "failing-rule" }, { config }));
      expect(delRes.deleted).toBe(true);
      const remaining = parseToolPayload(await callTool("list_watch_rules", {}, { config }));
      expect(remaining.rules.map((r: any) => r.id)).toEqual(["ai-digest"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("get_x_trends returns structured trending topics with representative posts", async () => {
    const config = loadXSearchConfig({ XAI_API_KEY: "xai-trends-key" });
    const fetcher: Fetcher = async () =>
      new Response(
        JSON.stringify({
          output_text: JSON.stringify({
            summary: "Top AI topics on X today.",
            trends: [
              {
                title: "MCP Plugin Ecosystem",
                why_trending: "Multiple teams shipped self-hosted MCP connectors.",
                sentiment: "positive",
                representative_posts: [
                  {
                    id: "7001",
                    url: "https://x.com/mcp_news/status/7001",
                    author_handle: "mcp_news",
                    author_name: "MCP News",
                    published_at: "2026-12-10T05:00:00Z",
                    text: "MCP adoption is accelerating fast.",
                    summary: "MCP adoption",
                    likes: 240,
                    reposts: 65,
                    replies: 18,
                    views: 21000,
                    popularity_signal: "high",
                  },
                ],
              },
            ],
          }),
          citations: ["https://x.com/mcp_news/status/7001"],
        }),
        { status: 200 }
      );

    const trendsRes = parseToolPayload(
      await callTool(
        "get_x_trends",
        { topic: "AI", region: "global", timeWindow: "24h", minLikes: 100 },
        { config, fetcher, now: () => new Date("2026-12-10T10:00:00Z") }
      )
    );
    expect(trendsRes.trends).toHaveLength(1);
    expect(trendsRes.trends[0].title).toBe("MCP Plugin Ecosystem");
    expect(trendsRes.trends[0].representativePosts[0].grounded).toBe(true);
  });
});
