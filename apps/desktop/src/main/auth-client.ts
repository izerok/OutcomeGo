import {
  createOutcomeGoAuthClient,
  normalizeBaseUrl,
  OutcomeGoClientError,
  validateServerForIntent,
  type OutcomeGoAuthMode,
  type OutcomeGoClientMetadata,
  type OutcomeGoFetch,
} from "@outcomego/client-core";
import {
  MANDATORY_ENTERPRISE_EXIT_CLIENT_CAPABILITIES,
  type EnterpriseCompatibilityRequirement,
  type EnterpriseErrorCode,
  type ServerKind,
  type SpaceDescriptor,
  type SpaceKind,
} from "@outcomego/contracts/space-access";
import { OUTCOMEGO_API_PROTOCOL_VERSION } from "@outcomego/contracts/version-compatibility";
import {
  isLocalNetworkBlockedError,
  isLocalNetworkUrl,
  requestLocalNetworkAccess,
} from "./local-network-permission";

export const LOCAL_NETWORK_DENIED_MESSAGE =
  "macOS may be blocking local network access. Turn on OutcomeGo in System Settings → Privacy & Security → Local Network, then try again.";

export type DesktopServerConnectionResult =
  | {
      ok: true;
      baseUrl: string;
      mode: OutcomeGoAuthMode;
      serverKind: "personal" | "enterprise_hub";
      spaceKind: SpaceKind;
      space: SpaceDescriptor | null;
      compatibility: EnterpriseCompatibilityRequirement | null;
      legacyServer: boolean;
    }
  | {
      ok: false;
      baseUrl: string;
      code: "local-network-denied" | "offline" | "timeout" | "error" | EnterpriseErrorCode;
      message: string;
      actionHint?: string;
      serverKind?: ServerKind | null;
      missingCapabilities?: string[];
    };

export interface DesktopTestServerConnectionOptions {
  platform?: NodeJS.Platform;
  fetch?: OutcomeGoFetch;
  probeLocalNetwork?: () => Promise<boolean>;
  expectedSpace?: SpaceKind;
  clientVersion?: string;
  clientMetadata?: OutcomeGoClientMetadata;
}

const normalizeDesktopServerUrl = (serverUrl: unknown): string => {
  if (typeof serverUrl !== "string" || serverUrl.length > 8_192) {
    throw new Error("OutcomeGo server URL is invalid");
  }
  return normalizeBaseUrl(serverUrl);
};

const defaultDesktopClientMetadata = (
  clientVersion?: string,
  expectedSpace?: SpaceKind,
  override?: OutcomeGoClientMetadata
): OutcomeGoClientMetadata => ({
  clientType: override?.clientType ?? "desktop",
  ...(override?.clientVersion || clientVersion
    ? { clientVersion: override?.clientVersion ?? clientVersion }
    : {}),
  clientProtocol: override?.clientProtocol ?? OUTCOMEGO_API_PROTOCOL_VERSION,
  clientCapabilities:
    override?.clientCapabilities ?? MANDATORY_ENTERPRISE_EXIT_CLIENT_CAPABILITIES,
  ...(override?.spaceIntent ?? expectedSpace
    ? { spaceIntent: override?.spaceIntent ?? expectedSpace }
    : {}),
});

const authClient = (
  serverUrl: unknown,
  fetchImpl: OutcomeGoFetch = fetch,
  onFetchError?: (error: unknown) => void,
  clientMetadata?: OutcomeGoClientMetadata
) =>
  createOutcomeGoAuthClient({
    baseUrl: normalizeDesktopServerUrl(serverUrl),
    clientMetadata,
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
  const expectedSpace: SpaceKind = options.expectedSpace === "enterprise" ? "enterprise" : "personal";
  const isMacLocal = platform === "darwin" && isLocalNetworkUrl(baseUrl);
  if (isMacLocal) {
    await (options.probeLocalNetwork
      ? options.probeLocalNetwork()
      : requestLocalNetworkAccess({ platform }));
  }

  const clientMetadata = defaultDesktopClientMetadata(
    options.clientVersion,
    expectedSpace,
    options.clientMetadata
  );

  let lastFetchError: unknown = null;
  const client = authClient(
    baseUrl,
    options.fetch ?? fetch,
    (error) => {
      lastFetchError = error;
    },
    clientMetadata
  );

  try {
    const config = await client.discoverConfig({ intent: expectedSpace });
    const clientInfo =
      expectedSpace === "enterprise"
        ? {
            version: clientMetadata.clientVersion ?? "0.2.0",
            apiProtocolVersion: OUTCOMEGO_API_PROTOCOL_VERSION,
            capabilities:
              clientMetadata.clientCapabilities ?? MANDATORY_ENTERPRISE_EXIT_CLIENT_CAPABILITIES,
          }
        : undefined;
    const validation = validateServerForIntent(config, expectedSpace, clientInfo);
    if (!validation.ok) {
      return {
        ok: false,
        baseUrl,
        code: validation.code,
        message: validation.message,
        ...(validation.actionHint ? { actionHint: validation.actionHint } : {}),
        ...(validation.serverKind !== undefined ? { serverKind: validation.serverKind } : {}),
        ...(validation.missingCapabilities?.length
          ? { missingCapabilities: validation.missingCapabilities }
          : {}),
      };
    }
    return {
      ok: true,
      baseUrl,
      mode: validation.mode,
      serverKind: validation.serverKind,
      spaceKind: validation.spaceKind,
      space: validation.space,
      compatibility: validation.compatibility,
      legacyServer: validation.legacyServer,
    };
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

export const desktopSignIn = (
  serverUrl: unknown,
  username: unknown,
  password: unknown,
  clientMetadata?: OutcomeGoClientMetadata
) => {
  if (typeof username !== "string" || !username.trim() || username.length > 256) {
    throw new Error("Username is invalid");
  }
  if (typeof password !== "string" || !password || password.length > 128) {
    throw new Error("Password is invalid");
  }
  return authClient(
    serverUrl,
    fetch,
    undefined,
    defaultDesktopClientMetadata(undefined, undefined, clientMetadata)
  ).signIn(username, password);
};

export const desktopSignOut = (
  serverUrl: unknown,
  token: unknown,
  clientMetadata?: OutcomeGoClientMetadata
) => {
  if (typeof token !== "string" || !token.trim() || token.length > 16 * 1024) {
    throw new Error("Authentication token is invalid");
  }
  return authClient(
    serverUrl,
    fetch,
    undefined,
    defaultDesktopClientMetadata(undefined, undefined, clientMetadata)
  ).signOut(token);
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
