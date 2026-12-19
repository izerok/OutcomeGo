import {
  createJsonTransport,
  OutcomeGoClientError,
  type OutcomeGoFetch,
  type OutcomeGoTransportOptions,
} from "@outcomego/client-core/http";
import { recordPerformance } from "../lib/performance";
import { getDesktopClientMetadata } from "../lib/space-partition";
import {
  expireAuthToken,
  getAuthSnapshot,
  getAuthToken,
  handleEnterpriseRuntimeRejection,
} from "./auth";
import { resolveRendererApiBase } from "./runtime-url";

export const API_BASE = resolveRendererApiBase();

const isWriteMethod = (method?: string): boolean => {
  const normalized = (method ?? "GET").toUpperCase();
  return normalized !== "GET" && normalized !== "HEAD" && normalized !== "OPTIONS";
};

const instrumentedFetch: OutcomeGoFetch = async (input, init) => {
  const auth = getAuthSnapshot();
  if (auth.status === "enterprise_paused_offline" && isWriteMethod(init?.method)) {
    throw new OutcomeGoClientError(
      "Enterprise space is paused while disconnected from Hub. Write operations are blocked.",
      "enterprise_policy_unverified",
      0
    );
  }
  const startedAt = performance.now();
  try {
    const response = await fetch(input, init);
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    recordPerformance("api.ttfb", performance.now() - startedAt, {
      path: new URL(url, API_BASE).pathname,
      status: response.status,
      bytes: Number(response.headers.get("content-length") ?? 0),
      serverTiming: response.headers.get("server-timing") ?? "",
      failed: !response.ok,
    });
    if (response.status === 426 || response.status === 403) {
      const cloned = response.clone();
      void cloned
        .json()
        .then((body: unknown) => {
          if (!body || typeof body !== "object" || Array.isArray(body)) return;
          const err = (body as { error?: { code?: string; message?: string; details?: unknown } }).error;
          const code = err?.code ?? (body as { code?: string }).code;
          if (code) {
            handleEnterpriseRuntimeRejection(code, err?.message, err?.details);
          }
        })
        .catch(() => undefined);
    }
    return response;
  } catch (error) {
    recordPerformance("api.ttfb", performance.now() - startedAt, {
      path:
        typeof input === "string"
          ? new URL(input, API_BASE).pathname
          : input instanceof URL
            ? input.pathname
            : new URL(input.url).pathname,
      status: 0,
      failed: true,
    });
    throw error;
  }
};

export const desktopTransportOptions: OutcomeGoTransportOptions = {
  baseUrl: API_BASE,
  fetch: instrumentedFetch,
  getAuthToken,
  onUnauthorized: expireAuthToken,
  clientMetadata: () => getDesktopClientMetadata(),
};

const transport = createJsonTransport(desktopTransportOptions);

export const request = transport.request;
export { OutcomeGoClientError as ClientError };
