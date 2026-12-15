import {
  createOutcomeGoAuthClient,
  normalizeBaseUrl,
  OutcomeGoClientError,
  type OutcomeGoAuthMode,
  type OutcomeGoFetch,
} from "@outcomego/client-core";
import {
  isLocalNetworkBlockedError,
  isLocalNetworkUrl,
  requestLocalNetworkAccess,
} from "./local-network-permission";

export const LOCAL_NETWORK_DENIED_MESSAGE =
  "macOS may be blocking local network access. Turn on OutcomeGo in System Settings → Privacy & Security → Local Network, then try again.";

export type DesktopServerConnectionResult =
  | { ok: true; baseUrl: string; mode: OutcomeGoAuthMode }
  | {
      ok: false;
      baseUrl: string;
      code: "local-network-denied" | "offline" | "timeout" | "error";
      message: string;
    };

export interface DesktopTestServerConnectionOptions {
  platform?: NodeJS.Platform;
  fetch?: OutcomeGoFetch;
  probeLocalNetwork?: () => Promise<boolean>;
}

const normalizeDesktopServerUrl = (serverUrl: unknown): string => {
  if (typeof serverUrl !== "string" || serverUrl.length > 8_192) {
    throw new Error("OutcomeGo server URL is invalid");
  }
  return normalizeBaseUrl(serverUrl);
};

const authClient = (
  serverUrl: unknown,
  fetchImpl: OutcomeGoFetch = fetch,
  onFetchError?: (error: unknown) => void
) =>
  createOutcomeGoAuthClient({
    baseUrl: normalizeDesktopServerUrl(serverUrl),
    // Node fetch has no renderer Origin or cookie jar. Never forward login
    // credentials or a bearer token through an HTTP redirect.
    fetch: async (input, init) => {
      try {
        return await fetchImpl(input, {
          ...init,
          credentials: "omit",
          redirect: "error",
          signal: init?.signal ?? AbortSignal.timeout(15_000),
        });
      } catch (error) {
        onFetchError?.(error);
        throw error;
      }
    },
  });

export const desktopTestServerConnection = async (
  serverUrl: unknown,
  options: DesktopTestServerConnectionOptions = {}
): Promise<DesktopServerConnectionResult> => {
  const baseUrl = normalizeDesktopServerUrl(serverUrl);
  const platform = options.platform ?? process.platform;
  const isMacLocal = platform === "darwin" && isLocalNetworkUrl(baseUrl);
  if (isMacLocal) {
    await (options.probeLocalNetwork
      ? options.probeLocalNetwork()
      : requestLocalNetworkAccess({ platform }));
  }

  let lastFetchError: unknown = null;
  const client = authClient(baseUrl, options.fetch ?? fetch, (error) => {
    lastFetchError = error;
  });

  try {
    const mode = await client.validateServer();
    return { ok: true, baseUrl, mode };
  } catch (cause) {
    if (
      isMacLocal &&
      (isLocalNetworkBlockedError(lastFetchError) || isLocalNetworkBlockedError(cause))
    ) {
      return {
        ok: false,
        baseUrl,
        code: "local-network-denied",
        message: LOCAL_NETWORK_DENIED_MESSAGE,
      };
    }
    if (cause instanceof OutcomeGoClientError && cause.code === "timeout") {
      return { ok: false, baseUrl, code: "timeout", message: cause.message };
    }
    if (cause instanceof OutcomeGoClientError && cause.code === "offline" && cause.status === 0) {
      return { ok: false, baseUrl, code: "offline", message: cause.message };
    }
    return {
      ok: false,
      baseUrl,
      code: "error",
      message:
        cause instanceof Error && cause.message
          ? cause.message
          : "Could not reach this OutcomeGo server.",
    };
  }
};

export const desktopSignIn = (serverUrl: unknown, username: unknown, password: unknown) => {
  if (typeof username !== "string" || !username.trim() || username.length > 256) {
    throw new Error("Username is invalid");
  }
  if (typeof password !== "string" || !password || password.length > 128) {
    throw new Error("Password is invalid");
  }
  return authClient(serverUrl).signIn(username, password);
};

export const desktopSignOut = (serverUrl: unknown, token: unknown) => {
  if (typeof token !== "string" || !token.trim() || token.length > 16 * 1024) {
    throw new Error("Authentication token is invalid");
  }
  return authClient(serverUrl).signOut(token);
};

export type DesktopBootstrapCheck =
  | { ok: true }
  | { ok: false; expired: boolean; message: string };

/** Verifies a saved sign-in before switching to it, so a dead token changes nothing. */
export const desktopVerifyBootstrap = async (
  serverUrl: unknown,
  token: string | null,
  fetchImpl: typeof fetch = fetch
): Promise<DesktopBootstrapCheck> => {
  const baseUrl = normalizeDesktopServerUrl(serverUrl);
  try {
    const response = await fetchImpl(`${baseUrl}/api/v0/client-bootstrap`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    if (response.ok) return { ok: true };
    // Only 401 proves the saved sign-in is dead. A 403 (proxy, WAF, origin
    // policy) says nothing about the token, so keep it and report unreachable.
    if (response.status === 401) {
      return { ok: false, expired: true, message: "Saved sign-in expired." };
    }
    return {
      ok: false,
      expired: false,
      message: `Server answered ${response.status}.`,
    };
  } catch {
    return {
      ok: false,
      expired: false,
      message: "Could not reach this OutcomeGo server.",
    };
  }
};
