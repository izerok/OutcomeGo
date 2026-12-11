import { describe, expect, test } from "bun:test";
import {
  decodeHtmlEntities,
  extractTextFromOEmbedHtml,
  fetchPublicPostOEmbed,
  parsePostReference,
} from "../oembed";
import { XSearchError, type Fetcher } from "../types";

describe("parsePostReference", () => {
  test("parses standard x.com, twitter.com, mobile, fxtwitter URLs and raw status IDs", () => {
    expect(parsePostReference("https://x.com/OpenAI/status/1899999999999999999?s=20")).toEqual({
      id: "1899999999999999999",
      handle: "OpenAI",
      canonicalUrl: "https://x.com/OpenAI/status/1899999999999999999",
    });
    expect(parsePostReference("https://mobile.twitter.com/i/web/status/123456789")).toEqual({
      id: "123456789",
      handle: null,
      canonicalUrl: "https://x.com/i/status/123456789",
    });
    expect(parsePostReference("https://fxtwitter.com/raghav/status/987654321")).toEqual({
      id: "987654321",
      handle: "raghav",
      canonicalUrl: "https://x.com/raghav/status/987654321",
    });
    expect(parsePostReference("42424242")).toEqual({
      id: "42424242",
      handle: null,
      canonicalUrl: "https://x.com/i/status/42424242",
    });
  });

  test("rejects unsupported hosts and malformed URLs", () => {
    expect(() => parsePostReference("https://example.com/user/status/12345")).toThrow(XSearchError);
    expect(() => parsePostReference("https://x.com/openai")).toThrow(XSearchError);
    expect(() => parsePostReference("   ")).toThrow(XSearchError);
  });
});

describe("extractTextFromOEmbedHtml", () => {
  test("strips scripts and tags and decodes named and numeric HTML entities", () => {
    const html =
      '<blockquote class="twitter-tweet"><p lang="en">Hello &amp; welcome!<br>Check &quot;MCP&quot; &#x1F680; &mdash; <a href="https://t.co/abc">pic.twitter.com/abc</a></p>&mdash; Alice (@alice) <script async src="https://platform.twitter.com/widgets.js"></script></blockquote>';
    expect(extractTextFromOEmbedHtml(html)).toBe('Hello & welcome!\nCheck "MCP" 🚀 — pic.twitter.com/abc');
    expect(decodeHtmlEntities("&#39;test&#39;&nbsp;&lt;ok&gt;")).toBe("'test' <ok>");
  });
});

describe("fetchPublicPostOEmbed", () => {
  test("calls official publish.twitter.com/oembed and normalizes output", async () => {
    let seenUrl = "";
    const fetcher: Fetcher = async (input) => {
      seenUrl = String(input);
      return new Response(
        JSON.stringify({
          url: "https://twitter.com/alice_dev/status/10001",
          author_name: "Alice Dev",
          author_url: "https://twitter.com/alice_dev",
          provider_name: "Twitter",
          html: '<blockquote class="twitter-tweet"><p>Launching v2 &amp; MCP support today!</p></blockquote>',
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const result = await fetchPublicPostOEmbed("https://x.com/alice_dev/status/10001", fetcher);
    expect(seenUrl).toStartWith("https://publish.twitter.com/oembed?");
    expect(seenUrl).toContain("omit_script=true");
    expect(result).toMatchObject({
      id: "10001",
      url: "https://x.com/alice_dev/status/10001",
      authorName: "Alice Dev",
      authorHandle: "alice_dev",
      text: "Launching v2 & MCP support today!",
    });
  });

  test("maps 404 and 429 to structured XSearchError codes", async () => {
    const notFound: Fetcher = async () => new Response("Not Found", { status: 404 });
    await expect(fetchPublicPostOEmbed("10002", notFound)).rejects.toMatchObject({ code: "NOT_FOUND" });

    const rateLimited: Fetcher = async () => new Response("Too Many Requests", { status: 429 });
    await expect(fetchPublicPostOEmbed("10003", rateLimited)).rejects.toMatchObject({
      code: "RATE_LIMITED",
      retryable: true,
    });
  });
});
