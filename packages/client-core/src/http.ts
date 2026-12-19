import { normalizeEnterpriseErrorCode } from "@outcomego/contracts/space-access";

/** Minimal cross-platform fetch surface; avoids Bun/browser-specific static properties. */
export type OutcomeGoFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
export type OutcomeGoUpload = (
  url: string,
  init: RequestInit & { body: Blob },
  onProgress: (loadedBytes: number) => void
) => Promise<Response>;

export type OutcomeGoClientType =
  | "desktop"
  | "web"
  | "hosted-web"
  | "ios"
  | "android"
  | "cli"
  | (string & {});

export type OutcomeGoSpaceIntent = "personal" | "enterprise" | "auto";

export const OUTCOMEGO_CLIENT_HEADERS = {
  clientType: "X-OutcomeGo-Client-Type",
  clientVersion: "X-OutcomeGo-Client-Version",
  clientProtocol: "X-OutcomeGo-Client-Protocol",
  clientCapabilities: "X-OutcomeGo-Client-Capabilities",
  spaceIntent: "X-OutcomeGo-Space-Intent",
} as const;

export interface OutcomeGoClientMetadata {
  clientType?: OutcomeGoClientType;
  clientVersion?: string;
  clientProtocol?: number | string;
  clientCapabilities?: readonly string[];
  spaceIntent?: OutcomeGoSpaceIntent;
}

export const buildOutcomeGoClientHeaders = (
  metadata?: OutcomeGoClientMetadata | null
): Record<string, string> => {
  if (!metadata) return {};
  const headers: Record<string, string> = {};
  const clientType = metadata.clientType?.trim();
  if (clientType) headers[OUTCOMEGO_CLIENT_HEADERS.clientType] = clientType;
  const clientVersion = metadata.clientVersion?.trim();
  if (clientVersion) headers[OUTCOMEGO_CLIENT_HEADERS.clientVersion] = clientVersion;
  if (metadata.clientProtocol !== undefined && metadata.clientProtocol !== null) {
    const protocol = String(metadata.clientProtocol).trim();
    if (protocol) headers[OUTCOMEGO_CLIENT_HEADERS.clientProtocol] = protocol;
  }
  if (metadata.clientCapabilities && metadata.clientCapabilities.length > 0) {
    const normalized = [
      ...new Set(metadata.clientCapabilities.map((item) => item.trim()).filter(Boolean)),
    ];
    if (normalized.length > 0) {
      headers[OUTCOMEGO_CLIENT_HEADERS.clientCapabilities] = normalized.join(",");
    }
  }
  const spaceIntent = metadata.spaceIntent?.trim();
  if (spaceIntent) headers[OUTCOMEGO_CLIENT_HEADERS.spaceIntent] = spaceIntent;
  return headers;
};

export interface OutcomeGoTransportOptions {
  baseUrl: string;
  fetch?: OutcomeGoFetch;
  uploadWithProgress?: OutcomeGoUpload;
  getAuthToken?: () => string | null | Promise<string | null>;
  onUnauthorized?: (authToken: string | null) => void;
  clientMetadata?: OutcomeGoClientMetadata | (() => OutcomeGoClientMetadata | null | undefined);
}

export class OutcomeGoClientError extends Error {
  constructor(
    message: string,
    readonly code = "request_failed",
    readonly status = 0,
    readonly details?: unknown
  ) {
    super(message);
    this.name = "OutcomeGoClientError";
  }
}

export const normalizeBaseUrl = (value: string): string => {
  const trimmed = value.trim();
  if (!trimmed) throw new Error("OutcomeGo server URL is required");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Enter a valid OutcomeGo server URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("The OutcomeGo server URL must use HTTP or HTTPS.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Enter the server endpoint without a username or password.");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("Enter the server endpoint without a query or fragment.");
  }
  if (!parsed.hostname) {
    throw new Error("Enter a valid OutcomeGo server URL.");
  }
  // Canonical form: scheme/host lowercased and default ports dropped by the
  // URL parser, no trailing slash, so equal servers compare equal everywhere.
  return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`;
};

/**
 * Adds the scheme people leave off when copying a server address. Setup prints HTTPS
 * addresses without a port, and plain-HTTP addresses (home network, VPN, or a public
 * IP) with one, so an explicit port other than 443 means HTTP. Without a port, local
 * names (IPs, localhost, .local, single words) mean HTTP and domain names mean HTTPS.
 */
export const withDefaultScheme = (value: string): string => {
  const trimmed = value.trim();
  if (!trimmed || /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed;
  const authority = trimmed.split(/[/?#]/, 1)[0] ?? "";
  const bracket = authority.startsWith("[") ? authority.indexOf("]") : -1;
  const host = (
    bracket >= 0 ? authority.slice(0, bracket + 1) : (authority.split(":", 1)[0] ?? "")
  ).toLowerCase();
  const port = (bracket >= 0 ? authority.slice(bracket + 1) : authority.slice(host.length)).replace(
    /^:/,
    ""
  );
  const local =
    host.startsWith("[") ||
    host === "localhost" ||
    host.endsWith(".local") ||
    !host.includes(".") ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
  return `${local || (port && port !== "443") ? "http" : "https"}://${trimmed}`;
};

export const normalizeOptionalBaseUrl = (value: string | null | undefined): string | null => {
  if (!value?.trim()) return null;
  return normalizeBaseUrl(value);
};

export const createJsonTransport = ({
  baseUrl,
  fetch: fetchOverride,
  uploadWithProgress,
  getAuthToken,
  onUnauthorized,
  clientMetadata,
}: OutcomeGoTransportOptions) => {
  const origin = normalizeBaseUrl(baseUrl);
  const fetchImpl = fetchOverride ?? globalThis.fetch;
  if (!fetchImpl) throw new Error("This platform does not provide fetch");

  const open = async (
    path: string,
    init?: RequestInit,
    onUploadProgress?: (loadedBytes: number) => void
  ): Promise<Response> => {
    let response: Response;
    let requestAuthToken: string | null = null;
    try {
      const headers = new Headers(init?.headers);
      const resolvedMetadata =
        typeof clientMetadata === "function" ? clientMetadata() : clientMetadata;
      for (const [headerName, headerValue] of Object.entries(
        buildOutcomeGoClientHeaders(resolvedMetadata)
      )) {
        if (!headers.has(headerName)) {
          headers.set(headerName, headerValue);
        }
      }
      const explicitAuthorization = headers.get("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1];
      const token = explicitAuthorization ? null : await getAuthToken?.();
      requestAuthToken = explicitAuthorization?.trim() || token?.trim() || null;
      if (requestAuthToken && !explicitAuthorization) {
        headers.set("authorization", `Bearer ${requestAuthToken}`);
      }
      if (
        init?.body != null &&
        !(typeof FormData !== "undefined" && init.body instanceof FormData) &&
        !headers.has("content-type")
      ) {
        headers.set("content-type", "application/json");
      }
      const url = `${origin}${path}`;
      const body = init?.body;
      response = onUploadProgress && uploadWithProgress && body instanceof Blob
        ? await uploadWithProgress(url, { ...init, headers, body }, onUploadProgress)
        : await fetchImpl(url, { ...init, headers });
    } catch (error) {
      if (init?.signal?.aborted) throw error;
      throw new OutcomeGoClientError(
        error instanceof Error ? error.message : "OutcomeGo server is unreachable",
        "offline"
      );
    }
    if (response.status === 401) onUnauthorized?.(requestAuthToken);
    return response;
  };

  const request = async <T>(
    path: string,
    init?: RequestInit,
    onUploadProgress?: (loadedBytes: number) => void
  ): Promise<T> => {
    const response = await open(path, init, onUploadProgress);
    const text = await response.text();
    let body: {
      error?: { code?: string; message?: string; details?: unknown };
    } & T;
    try {
      body = (text ? JSON.parse(text) : {}) as typeof body;
    } catch {
      if (!response.ok) {
        throw new OutcomeGoClientError(
          `Request failed (${response.status})`,
          undefined,
          response.status
        );
      }
      throw new OutcomeGoClientError("OutcomeGo returned an invalid response", "invalid_response");
    }
    if (!response.ok) {
      const rawCode = body.error?.code;
      const detailsRecord =
        body.error?.details && typeof body.error.details === "object" && !Array.isArray(body.error.details)
          ? (body.error.details as Record<string, unknown>)
          : null;
      const hubErrorCode =
        typeof detailsRecord?.hubErrorCode === "string" ? detailsRecord.hubErrorCode : undefined;
      const normalizedCode =
        normalizeEnterpriseErrorCode(rawCode) ?? normalizeEnterpriseErrorCode(hubErrorCode);
      const mergedDetails =
        normalizedCode && rawCode && rawCode !== normalizedCode && !hubErrorCode
          ? { ...(detailsRecord ?? {}), hubErrorCode: rawCode }
          : body.error?.details;
      throw new OutcomeGoClientError(
        body.error?.message ?? `Request failed (${response.status})`,
        normalizedCode ?? rawCode,
        response.status,
        mergedDetails
      );
    }
    return body;
  };

  return { baseUrl: origin, open, request };
};
