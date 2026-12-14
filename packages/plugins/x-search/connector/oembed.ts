import { XSearchError, type Fetcher, type PublicPostOEmbed } from "./types";

const ALLOWED_POST_HOSTS = new Set([
  "x.com",
  "www.x.com",
  "mobile.x.com",
  "twitter.com",
  "www.twitter.com",
  "mobile.twitter.com",
  "fxtwitter.com",
  "www.fxtwitter.com",
  "vxtwitter.com",
  "www.vxtwitter.com",
  "fixupx.com",
  "www.fixupx.com",
]);

export interface ParsedPostReference {
  id: string;
  handle: string | null;
  canonicalUrl: string;
}

export function parsePostReference(input: string): ParsedPostReference {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new XSearchError("INVALID_INPUT", "urlOrId must not be empty.");
  }

  if (/^\d{1,30}$/.test(trimmed)) {
    return {
      id: trimmed,
      handle: null,
      canonicalUrl: `https://x.com/i/status/${trimmed}`,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed.startsWith("http://") || trimmed.startsWith("https://") ? trimmed : `https://${trimmed}`);
  } catch {
    throw new XSearchError(
      "INVALID_INPUT",
      "Expected a valid X/Twitter post URL (e.g. https://x.com/user/status/123456) or numeric status ID."
    );
  }

  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_POST_HOSTS.has(host)) {
    throw new XSearchError(
      "INVALID_INPUT",
      `Unsupported host "${host}". Provide an x.com or twitter.com post URL or numeric status ID.`
    );
  }

  const segments = parsed.pathname.split("/").filter(Boolean);
  const statusIndex = segments.findIndex((seg) => seg.toLowerCase() === "status" || seg.toLowerCase() === "statuses");
  if (statusIndex < 0 || statusIndex + 1 >= segments.length) {
    throw new XSearchError(
      "INVALID_INPUT",
      "URL does not contain a /status/{id} path segment."
    );
  }

  const id = segments[statusIndex + 1]!;
  if (!/^\d{1,30}$/.test(id)) {
    throw new XSearchError("INVALID_INPUT", `Invalid X status ID "${id}".`);
  }

  const possibleHandle = statusIndex >= 1 ? segments[statusIndex - 1]! : null;
  const handle =
    possibleHandle &&
    possibleHandle.toLowerCase() !== "i" &&
    possibleHandle.toLowerCase() !== "web" &&
    /^[a-zA-Z0-9_]{1,32}$/.test(possibleHandle)
      ? possibleHandle
      : null;

  const canonicalUrl = handle ? `https://x.com/${handle}/status/${id}` : `https://x.com/i/status/${id}`;
  return { id, handle, canonicalUrl };
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  rsquo: "’",
  lsquo: "‘",
  rdquo: "”",
  ldquo: "“",
};

export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : full;
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? full;
  });
}

export function extractTextFromOEmbedHtml(html: string): string {
  const withoutScripts = html.replace(/<script[\s\S]*?<\/script>/gi, "");
  const paragraphMatch = withoutScripts.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
  const target = paragraphMatch ? paragraphMatch[1]! : withoutScripts;
  const withNewlines = target.replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n");
  const stripped = withNewlines.replace(/<[^>]+>/g, "");
  return decodeHtmlEntities(stripped)
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractHandleFromAuthorUrl(authorUrl: string | null): string | null {
  if (!authorUrl) return null;
  try {
    const parsed = new URL(authorUrl);
    const segment = parsed.pathname.split("/").filter(Boolean)[0];
    if (segment && /^[a-zA-Z0-9_]{1,32}$/.test(segment)) return segment;
  } catch {
    return null;
  }
  return null;
}

export async function fetchPublicPostOEmbed(
  urlOrId: string,
  fetcher: Fetcher = fetch,
  timeoutMs = 10_000,
  signal?: AbortSignal
): Promise<PublicPostOEmbed> {
  const ref = parsePostReference(urlOrId);
  const endpoint = new URL("https://publish.twitter.com/oembed");
  endpoint.searchParams.set("url", ref.canonicalUrl);
  endpoint.searchParams.set("omit_script", "true");
  endpoint.searchParams.set("dnt", "true");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("oEmbed request timed out")), timeoutMs);
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const response = await fetcher(endpoint.toString(), {
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": "OutcomeGo-X-Public-Search/0.1",
      },
      signal: controller.signal,
    });

    if (response.status === 404 || response.status === 403) {
      throw new XSearchError(
        "NOT_FOUND",
        `X post ${ref.id} could not be read via oEmbed (HTTP ${response.status}). It may be deleted, suspended, or from a protected account.`
      );
    }
    if (response.status === 429) {
      throw new XSearchError(
        "RATE_LIMITED",
        "X oEmbed endpoint rate-limited the request (HTTP 429). Please retry shortly.",
        true
      );
    }
    if (!response.ok) {
      throw new XSearchError(
        "UPSTREAM_ERROR",
        `X oEmbed request failed with HTTP ${response.status}.`,
        response.status >= 500
      );
    }

    const payload = (await response.json()) as Record<string, unknown>;
    const html = typeof payload.html === "string" ? payload.html : "";
    const authorName = typeof payload.author_name === "string" && payload.author_name.trim()
      ? payload.author_name.trim()
      : null;
    const authorUrl = typeof payload.author_url === "string" && payload.author_url.trim()
      ? payload.author_url.trim()
      : null;
    const authorHandle = ref.handle ?? extractHandleFromAuthorUrl(authorUrl);
    const canonicalUrl =
      typeof payload.url === "string" && payload.url.trim()
        ? payload.url.trim().replace(/^https?:\/\/(?:www\.)?twitter\.com\//i, "https://x.com/")
        : authorHandle
          ? `https://x.com/${authorHandle}/status/${ref.id}`
          : ref.canonicalUrl;

    return {
      id: ref.id,
      url: canonicalUrl,
      authorName,
      authorHandle,
      authorUrl,
      text: extractTextFromOEmbedHtml(html),
      html,
      providerName: typeof payload.provider_name === "string" ? payload.provider_name : "X",
    };
  } catch (error) {
    if (error instanceof XSearchError) throw error;
    if (error instanceof Error && error.name === "AbortError") {
      throw new XSearchError("TIMEOUT", "X oEmbed request timed out.", true);
    }
    throw new XSearchError(
      "UPSTREAM_ERROR",
      error instanceof Error ? `X oEmbed request failed: ${error.message}` : "X oEmbed request failed.",
      true
    );
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}
