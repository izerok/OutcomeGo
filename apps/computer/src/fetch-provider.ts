/** Fetch provider APIs, verified against each provider's official documentation (2026-09). */
import {
  DEFAULT_FETCH_PROVIDER,
  FETCH_PROVIDERS,
  type FetchProvider,
} from "@outcomego/contracts/web-search";
import { boundedJson, ResponseTooLargeError, type SearchFetch } from "./search-provider";
import { publicWebUrl, validatePublicWebUrl } from "./public-web-url";
import { MAX_WEB_DOWNLOAD } from "./builtin-fetch";

export interface FetchConfiguration {
  mode?: "hub_proxy";
  proxyUrl?: string;
  controlToken?: string;
  /** Omitted: the built-in fetcher. null: fetch is turned off. */
  provider?: FetchProvider | null;
  apiKey?: string;
  cursor?: number;
  strategy?: "round_robin" | "failover";
  providers?: Array<{ provider: FetchProvider; apiKey?: string | null }>;
}
export interface FetchProvenance {
  source: "cached" | "crawled" | "unknown";
}

type FetchResult =
  | { configured: false; provider: FetchProvider | null; message: string }
  | { configured: true; provider: "builtin" }
  | { configured: true; provider: Exclude<FetchProvider, "builtin">; url: string; text: string; note?: string; provenance: FetchProvenance };

const record = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const text = (v: unknown) => (typeof v === "string" ? v : "");

/** A provider-reported failure whose message is safe to show (no request data). */
class ProviderPageError extends Error {}

interface Adapter {
  request(url: string, apiKey: string | undefined): { endpoint: string; init: RequestInit };
  parse(body: Record<string, unknown>): { url?: unknown; text: unknown; title?: unknown; note?: string; provenance?: FetchProvenance };
  /** An error response that means the provider declines this site, not a key or quota problem. */
  refusesSite?(status: number, detail: string): boolean;
}

const post = (endpoint: string, headers: Record<string, string>, body: unknown) => ({
  endpoint,
  init: { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) },
});
const bearer = (apiKey?: string): Record<string, string> => (apiKey ? { authorization: `Bearer ${apiKey}` } : {});
const targetFailed = (status: unknown) => {
  if (typeof status === "number" && status >= 400) throw new ProviderPageError(`The site returned HTTP ${status}.`);
};

const ADAPTERS: Record<Exclude<FetchProvider, "builtin">, Adapter> = {
  firecrawl: {
    request: (url, apiKey) =>
      post("https://api.firecrawl.dev/v2/scrape", bearer(apiKey), {
        url,
        formats: ["markdown"],
        onlyMainContent: true,
        maxAge: 0,
        timeout: 45_000,
        // Firecrawl skips certificate checks by default; verify them like the built-in fetcher.
        skipTlsVerification: false,
      }),
    parse: (body) => {
      if (body.success === false) throw new ProviderPageError(text(body.error) || "Firecrawl could not scrape the page.");
      const data = record(body.data);
      const metadata = record(data.metadata);
      targetFailed(metadata.statusCode);
      const read = Number(metadata.numPages);
      const total = Number(metadata.totalPages);
      return {
        url: metadata.url ?? metadata.sourceURL,
        text: data.markdown,
        title: metadata.title,
        note:
          total > read
            ? `Firecrawl read only the first ${read} of ${total} PDF pages. Download the PDF with Shell and use Read for the rest.`
            : undefined,
      };
    },
    // Sites Firecrawl declines by policy (NYT, Reddit, LinkedIn, Yelp, ...) return HTTP 403.
    refusesSite: (status, detail) => status === 403 && /do not support this site/i.test(detail),
  },
  exa: {
    // Crawls live unless Exa fetched the page within the hour, and serves Exa's cached copy when
    // the crawl fails. With 0 there is no cached copy to serve (benchmark: 66% vs 61% useful).
    request: (url, apiKey) =>
      post("https://api.exa.ai/contents", { "x-api-key": apiKey ?? "" }, { urls: [url], text: true, maxAgeHours: 1, livecrawlTimeout: 15_000 }),
    parse: (body) => {
      const statuses = (Array.isArray(body.statuses) ? body.statuses : []).map(record);
      const failed = statuses.find((status) => status.status !== "success");
      if (failed) {
        const error = record(failed.error);
        throw new ProviderPageError(`Exa could not read the page (${text(error.tag) || "error"}${error.httpStatusCode ? `, HTTP ${error.httpStatusCode}` : ""}).`);
      }
      const result = record(Array.isArray(body.results) && body.results.length === 1 ? body.results[0] : null);
      // Some news publishers (CNN, Reuters, NYT, AP, the Guardian, ...) limit Exa to exactly
      // 1,000 characters, live or cached, whatever the text options.
      const excerpt = text(result.text).length === 1_000;
      return {
        url: result.url,
        text: result.text,
        title: result.title,
        provenance: { source: statuses.length === 1 && ["cached", "crawled"].includes(String(statuses[0]!.source)) ? statuses[0]!.source as "cached" | "crawled" : "unknown" },
        note: excerpt
          ? "Exa returned only a 1,000-character excerpt of this page; the publisher limits Exa to excerpts. Open the page with the browser tool for the full text."
          : undefined,
      };
    },
  },
  parallel: {
    request: (url, apiKey) =>
      post("https://api.parallel.ai/v1/extract", { "x-api-key": apiKey ?? "" }, {
        urls: [url],
        advanced_settings: { full_content: true, fetch_policy: { max_age_seconds: 600, timeout_seconds: 30 } },
      }),
    parse: (body) => {
      const failed = (Array.isArray(body.errors) ? body.errors : []).map(record)[0];
      if (failed) throw new ProviderPageError(`Parallel could not read the page (${text(failed.error_type) || "error"}${failed.http_status_code ? `, HTTP ${failed.http_status_code}` : ""}).`);
      const result = record(Array.isArray(body.results) && body.results.length === 1 ? body.results[0] : null);
      const excerpts = Array.isArray(result.excerpts) ? result.excerpts.filter((part) => typeof part === "string").join("\n\n") : "";
      return { url: result.url, text: text(result.full_content) || excerpts, title: result.title };
    },
  },
  deepseek: {
    request: (url, apiKey) =>
      post("https://api.deepseek.com/v1/tools/fetch", bearer(apiKey), { url }),
    parse: (body) => ({ text: body.content, title: body.title }),
  },
};

async function boundedText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 5 * 1024 * 1024) throw new Error("Response exceeds 5 MiB");
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** Provider error bodies, when they explain a request-level failure without echoing it. */
async function providerMessage(response: Response): Promise<string> {
  try {
    const body = record(JSON.parse((await boundedText(response)).slice(0, 20_000)));
    const error = body.error;
    const message = text(record(error).message) || text(error) || text(record(body.detail).error) || text(body.message) || text(record(Array.isArray(body.errors) ? body.errors[0] : null).message);
    return message.replace(/\s+/g, " ").slice(0, 200).replace(/[.\s]+$/, "");
  } catch {
    return "";
  }
}

export class FetchProviderClient {
  constructor(
    private readonly configuration: (
      signal?: AbortSignal
    ) => FetchConfiguration | Promise<FetchConfiguration> = () => ({}),
    private readonly request: SearchFetch = fetch,
    private readonly validate = validatePublicWebUrl
  ) {}
  async fetch(value: string, signal?: AbortSignal): Promise<FetchResult> {
    signal?.throwIfAborted();
    if (typeof value !== "string" || value.length > 8000)
      throw new Error("WebFetch requires a URL of at most 8000 characters");
    publicWebUrl(value);
    const configured = await this.configuration(signal);
    signal?.throwIfAborted();
    if (configured.mode === "hub_proxy" && configured.proxyUrl) {
      return this.fetchViaHubProxy(configured.proxyUrl, configured.controlToken ?? "", value, signal);
    }
    const provider = configured.provider === undefined ? DEFAULT_FETCH_PROVIDER : configured.provider;
    const entries = configured.providers?.length
      ? configured.providers
      : provider
        ? [{ provider, apiKey: configured.apiKey }]
        : [];
    if (!entries.length)
      return {
        configured: false,
        provider: null,
        message: "Web fetch is turned off: the user turned off page fetching in Settings → Providers. No page was fetched. Tell the user fetch is off and that they can turn it on there; you can still open pages with the browser tool.",
      };
    const errors: string[] = [];
    const attempts = configured.strategy === "round_robin" ? entries.slice(0, 1) : entries;
    for (const entry of attempts) {
      signal?.throwIfAborted();
      if (entry.provider === "builtin") return { configured: true, provider: "builtin" };
      if (!entry.apiKey) {
        errors.push(`${FETCH_PROVIDERS[entry.provider]} is selected but its API key is missing.`);
        continue;
      }
      try {
        return await this.fetchOne(entry.provider, entry.apiKey, value, signal);
      } catch (error) {
        signal?.throwIfAborted();
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    const first = errors[0] ?? "No provider was available.";
    if (attempts.length === 1 && first.includes("API key is missing"))
      return {
        configured: false,
        provider: attempts[0]!.provider,
        message: `Web fetch is not configured: ${FETCH_PROVIDERS[attempts[0]!.provider]} is selected but its API key is missing. No page was fetched. Tell the user they can finish setting it up or choose the built-in fetcher in Settings → Providers. Never ask for API keys in chat.`,
      };
    if (attempts.length === 1) throw new Error(first);
    throw new Error(`Web fetch failed after trying ${attempts.length} provider${attempts.length === 1 ? "" : "s"}: ${errors.join(" | ")}`);
  }

  private async fetchViaHubProxy(
    proxyUrl: string,
    controlToken: string,
    value: string,
    signal?: AbortSignal,
  ): Promise<FetchResult> {
    const validatedUrl = (await this.validate(value, signal)).href;
    const timeout = AbortSignal.timeout(65_000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await this.request(proxyUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${controlToken}`,
        },
        body: JSON.stringify({ url: validatedUrl }),
        redirect: "error",
        signal: requestSignal,
      });
    } catch {
      signal?.throwIfAborted();
      throw new Error("Enterprise Hub web fetch gateway could not be reached. Retry shortly or contact your administrator.");
    }
    if (!response.ok) {
      const detail = await providerMessage(response);
      if (response.status === 403) {
        return {
          configured: false,
          provider: null,
          message:
            detail ||
            "Web fetch is disabled for your account or department by your enterprise administrator. Never ask for API keys.",
        };
      }
      if (response.status === 503) {
        return {
          configured: false,
          provider: null,
          message:
            detail ||
            "Enterprise web fetch is turned off in OutcomeGo Hub. Contact your enterprise administrator.",
        };
      }
      throw new Error(detail || `Enterprise web fetch failed (HTTP ${response.status}).`);
    }
    const body = await boundedJson(response, MAX_WEB_DOWNLOAD);
    signal?.throwIfAborted();
    if (body.mode === "builtin") {
      return { configured: true, provider: "builtin" };
    }
    const providerRaw = text(body.provider);
    const provider = (
      providerRaw && providerRaw !== "builtin" && providerRaw in FETCH_PROVIDERS ? providerRaw : "exa"
    ) as Exclude<FetchProvider, "builtin">;
    const content = text(body.text);
    if (!content.trim()) {
      throw new Error("Enterprise Hub web fetch returned empty page content.");
    }
    const rawProv = record(body.provenance);
    const sourceRaw = text(rawProv.source);
    const provenance: FetchProvenance = {
      source: sourceRaw === "cached" || sourceRaw === "crawled" ? sourceRaw : "unknown",
    };
    const note = text(body.note) || undefined;
    return {
      configured: true,
      provider,
      url: text(body.url) || validatedUrl,
      text: content,
      provenance,
      ...(note ? { note } : {}),
    };
  }

  private async fetchOne(provider: Exclude<FetchProvider, "builtin">, apiKey: string, value: string, signal?: AbortSignal): Promise<FetchResult> {
    const name = FETCH_PROVIDERS[provider];
    const adapter = ADAPTERS[provider];
    const url = (await this.validate(value, signal)).href;
    const { endpoint, init } = adapter.request(url, apiKey);
    const timeout = AbortSignal.timeout(60_000);
    let response: Response;
    try {
      response = await this.request(endpoint, { ...init, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    } catch {
      signal?.throwIfAborted();
      throw new Error(`${name} ${timeout.aborted ? "timed out" : "could not be reached"}. Retry later, or open the page with the browser tool.`);
    }
    if (!response.ok) {
      const detail = await providerMessage(response);
      const status = response.status;
      if (adapter.refusesSite?.(status, detail))
        throw new Error(`${name} doesn't fetch this site. Open the page with the browser tool instead.`);
      const reason =
        status === 401 || status === 403
          ? "Check the API key and its access in Settings → Providers."
          : [402, 429, 432, 433].includes(status)
            ? "Check the provider's quota, balance or rate limit."
            : status === 400 || status === 408 || status === 422
              ? "The provider couldn't read this page; try the browser tool."
              : "Retry later, or open the page with the browser tool.";
      const safe = detail.split(apiKey).join("[redacted]");
      throw new Error(`${name} fetch failed (HTTP ${status})${safe ? `: ${safe}` : ""}. ${reason}`);
    }
    try {
      const body = await boundedJson(response, MAX_WEB_DOWNLOAD);
      signal?.throwIfAborted();
      const parsed = adapter.parse(body);
      let content = text(parsed.text);
      if (!content.trim()) throw new ProviderPageError(`${name} returned no page content.`);
      const title = (Array.isArray(parsed.title) ? text(parsed.title[0]) : text(parsed.title)).replace(/\s+/g, " ").trim().slice(0, 300);
      if (title && !content.slice(0, 500).includes(title)) content = `# ${title}\n\n${content}`;
      const redact = (s: string) => s.split(apiKey).join("[redacted]");
      let resultUrl = url;
      try {
        if (typeof parsed.url === "string" && parsed.url) resultUrl = publicWebUrl(parsed.url).href;
      } catch {
        throw new ProviderPageError(`${name} returned an unusable page URL.`);
      }
      return { configured: true, provider, url: redact(resultUrl), text: redact(content), provenance: parsed.provenance ?? { source: "unknown" }, ...(parsed.note ? { note: parsed.note } : {}) };
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof ProviderPageError) {
        const message = error.message.split(apiKey).join("[redacted]");
        throw new Error(`${message} Try another URL, or open the page with the browser tool.`);
      }
      if (error instanceof ResponseTooLargeError)
        throw new Error(`${name} returned more than ${MAX_WEB_DOWNLOAD / 1024 / 1024} MiB for this page, which is over the WebFetch limit.`);
      throw new Error(`${name} returned an invalid response. Try another URL, or open the page with the browser tool.`);
    }
  }
}
