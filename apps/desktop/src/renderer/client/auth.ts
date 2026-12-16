import {
  assessOutcomeGoAuthSession,
  createAuthSnapshotStore,
  createOutcomeGoAuthClient,
  normalizeBaseUrl,
  type OutcomeGoAuthSnapshot,
  type OutcomeGoAuthUser,
  OutcomeGoClientError,
  parseAuthUser,
} from "@outcomego/client-core";
import { authErrorMessage } from "@outcomego/product-core/auth-feedback";
import { translateCurrent } from "../lib/i18n-catalog";
import { CONFIGURED_API_BASE_KEY, resolveRendererApiBase } from "./runtime-url";
import { readNativeAuthWithDeadline } from "./native-auth-deadline";

export type {
  OutcomeGoAuthConnection,
  OutcomeGoAuthMode,
  OutcomeGoAuthSnapshot,
  OutcomeGoAuthStatus,
  OutcomeGoAuthUser,
} from "@outcomego/client-core";
export { parseAuthUser } from "@outcomego/client-core";

const API_BASE = resolveRendererApiBase();
const USER_KEY = "outcomego:auth-user";
export const WEB_AUTH_TOKEN_KEY = "outcomego:web-auth-token";
export const AUTH_REQUIRED_EVENT = "outcomego:auth-required";

const readCachedUser = (): OutcomeGoAuthUser | null => {
  try {
    return parseAuthUser(JSON.parse(localStorage.getItem(USER_KEY) ?? "null"));
  } catch {
    return null;
  }
};

const cacheUser = (user: OutcomeGoAuthUser | null): void => {
  try {
    if (user) localStorage.setItem(USER_KEY, JSON.stringify(user));
    else localStorage.removeItem(USER_KEY);
  } catch {
    // Restricted browser storage must not break in-memory sign-in state.
  }
};

const readWebAuthToken = (): string | null => {
  try {
    const value = localStorage.getItem(WEB_AUTH_TOKEN_KEY)?.trim();
    return value || null;
  } catch {
    return null;
  }
};

const writeWebAuthToken = (next: string | null): void => {
  try {
    if (next) localStorage.setItem(WEB_AUTH_TOKEN_KEY, next);
    else localStorage.removeItem(WEB_AUTH_TOKEN_KEY);
  } catch {
    // Fall back to in-memory token when browser storage is restricted.
  }
};

const authStore = createAuthSnapshotStore({
  status: "checking",
  mode: "required",
  connection: "unknown",
  error: null,
  user: readCachedUser(),
});

export const getAuthSnapshot = authStore.getSnapshot;
export const subscribeAuthSnapshot = authStore.subscribe;

let token: string | null = null;
let desktopMachineId: string | undefined;
export const getDesktopMachineId = () => desktopMachineId;
let credentialGeneration = 0;
export const getAuthCredentialGeneration = () => credentialGeneration;
/** Nonsecret ownership for transient ScreenBot work, never an account id or credential. */
export const AUTH_CREDENTIALS_CHANGED_EVENT = "openteam:auth-credentials-changed";
let screenBotAccountScope: string | null = null;
let screenBotIdentity: string | null = null;
export const getScreenBotAccountScope = () => screenBotAccountScope;
const invalidateScreenBotAccount = () => {
  screenBotAccountScope = null;
  screenBotIdentity = null;
  // Invalidate main before any credential storage/network await or workspace effect cleanup.
  window.outcomego?.screenbot?.publishRoster({ accountScope: null, bots: [], dictation: false });
  window.dispatchEvent(new Event(AUTH_CREDENTIALS_CHANGED_EVENT));
};
authStore.subscribe(() => {
  const auth = authStore.getSnapshot();
  if (auth.status === "checking") return;
  if (auth.status !== "authenticated") {
    invalidateScreenBotAccount();
    return;
  }
  const identity = JSON.stringify([credentialGeneration, auth.mode, auth.user?.id]);
  if (identity === screenBotIdentity) return;
  invalidateScreenBotAccount();
  screenBotIdentity = identity;
  screenBotAccountScope = crypto.randomUUID();
});

let tokenReadRequest: Promise<string | null> | null = null;
let refreshRequest: Promise<OutcomeGoAuthSnapshot> | null = null;

const authClient = (baseUrl = API_BASE) => createOutcomeGoAuthClient({ baseUrl });
const authBridge = () => window.outcomego?.auth;

const requestSignIn = (baseUrl: string, username: string, password: string) => {
  const bridge = authBridge();
  return bridge
    ? bridge.signIn(baseUrl, username, password)
    : authClient(baseUrl).signIn(username, password);
};

const loadAuthToken = (): Promise<string | null> => {
  if (token) return Promise.resolve(token);
  if (tokenReadRequest) return tokenReadRequest;
  const generation = credentialGeneration;
  tokenReadRequest = (async () => {
    let stored: string | null = null;
    const bridge = authBridge();
    if (bridge) stored = (await readNativeAuthWithDeadline(bridge.readToken())).token;
    else stored = readWebAuthToken();
    if (generation !== credentialGeneration) return token;
    token = stored;
    return token;
  })().finally(() => {
    tokenReadRequest = null;
  });
  return tokenReadRequest;
};

// Set when the server turned this device's sign-in down (it expired or was revoked), so the
// sign-in screens open on the account step for the same server and say why.
let serverSignOut: { username: string } | null = null;
/** Why the sign-in screens reopened after the server signed this device out. */
export const serverSignOutNote = (): string =>
  translateCurrent("You were signed out. Sign in again to continue.");
/** Whether the server signed this device out, and the account it was signed in as. */
export const getServerSignOut = () => serverSignOut;

const persistAuthToken = async (next: string | null): Promise<void> => {
  if (next) serverSignOut = null;
  if (!next) desktopMachineId = undefined;
  const generation = ++credentialGeneration;
  invalidateScreenBotAccount();
  const bridge = authBridge();
  if (!next) token = null;
  if (bridge) {
    if (next) await bridge.writeToken(next);
    else await bridge.clearToken().catch(() => undefined);
  } else {
    writeWebAuthToken(next);
  }
  if (generation !== credentialGeneration)
    throw new Error(translateCurrent("Sign-in was cancelled. Please try again."));
  token = next;
};

const removeAuthCredentials = async (): Promise<void> => {
  await persistAuthToken(null);
  cacheUser(null);
};

export const getAuthToken = (): string | null => token;

export const clearAuthToken = (expectedToken?: string | null): void => {
  if (expectedToken !== undefined && expectedToken !== token) return;
  credentialGeneration += 1;
  invalidateScreenBotAccount();
  token = null;
  cacheUser(null);
  const bridge = authBridge();
  if (bridge) {
    void bridge.clearToken().catch(() => undefined);
  } else {
    writeWebAuthToken(null);
  }
  authStore.publish({
    status: "signed-out",
    mode: "required",
    connection: "online",
    error: null,
    user: null,
  });
  window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT));
};

const rememberServerSignOut = () => {
  const user = readCachedUser();
  serverSignOut = { username: user?.username ?? "" };
};

/** A request was refused as signed out: sign in again, to the same server and account. */
export const expireAuthToken = (expectedToken: string | null): void => {
  if (expectedToken !== token) return;
  rememberServerSignOut();
  clearAuthToken(expectedToken);
};

export const authHeaders = (): HeadersInit => {
  const currentToken = getAuthToken();
  return currentToken ? { authorization: `Bearer ${currentToken}` } : {};
};

export const refreshAuthSession = (): Promise<OutcomeGoAuthSnapshot> => {
  if (refreshRequest) return refreshRequest;
  const generation = credentialGeneration;
  authStore.publish({ ...authStore.getSnapshot(), status: "checking", error: null });
  refreshRequest = (async () => {
    const assessment = await assessOutcomeGoAuthSession({
      client: authClient(),
      loadToken: loadAuthToken,
    });
    // Verification begun under old credentials cannot reauthorize transient account work.
    if (generation !== credentialGeneration) return authStore.getSnapshot();
    if (assessment.clearCredentials) {
      // A saved sign-in the server no longer accepts, as opposed to auth being turned off.
      if (assessment.status === "signed-out") rememberServerSignOut();
      await removeAuthCredentials();
    }
    if (assessment.user) cacheUser(assessment.user);
    if (assessment.status === "authenticated")
      void authBridge()
        ?.connectMachine?.(API_BASE)
        .then((result) => {
          desktopMachineId = result.machineId;
        })
        .catch(() => undefined);
    return authStore.publish({
      status: assessment.status,
      mode: assessment.mode,
      connection: assessment.connection,
      error: null,
      user:
        assessment.user ??
        (assessment.status === "authenticated" && assessment.mode === "required"
          ? readCachedUser()
          : null),
    });
  })()
    .catch((cause) =>
      generation !== credentialGeneration ? authStore.getSnapshot() : authStore.publish({
        status: "signed-out",
        mode: "required",
        connection: "unknown",
        error: authErrorMessage(
          cause,
          translateCurrent("Could not restore your sign-in. Please sign in again.")
        ),
        user: null,
      })
    )
    .finally(() => {
      refreshRequest = null;
    });
  return refreshRequest;
};

export const signIn = async (username: string, password: string): Promise<OutcomeGoAuthSnapshot> => {
  const result = await requestSignIn(API_BASE, username, password);
  await persistAuthToken(result.token);
  cacheUser(result.user);
  const session = await refreshAuthSession();
  if (session.status !== "authenticated") {
    throw new Error(
      session.error ??
        translateCurrent("The server could not verify your sign-in. Please try again.")
    );
  }
  return session;
};

/** Auth mode plus whether this server still needs its first owner account. */
export const getAuthConfig = () => authClient().discoverConfig();

/**
 * First-boot owner creation (hosted web UI): creates the account with the
 * one-time console setup code, then signs in with the new credentials.
 */
export const setupOwnerAccount = async (
  username: string,
  password: string,
  setupToken: string
): Promise<OutcomeGoAuthSnapshot> => {
  await authClient().setupOwner(username, password, setupToken);
  return signIn(username, password);
};

export interface OutcomeGoServerConnection {
  baseUrl: string;
  mode: "required" | "disabled";
  /** The server has no owner yet and offers first-boot setup in its web UI. */
  setupRequired: boolean;
}

export const LOCAL_NETWORK_DENIED_CODE = "local_network_denied" as const;

export const isLocalNetworkDeniedError = (cause: unknown): boolean =>
  Boolean(
    cause &&
      typeof cause === "object" &&
      "code" in cause &&
      (cause as { code?: unknown }).code === LOCAL_NETWORK_DENIED_CODE
  );

export const canOpenLocalNetworkSettings = (): boolean =>
  typeof authBridge()?.openLocalNetworkSettings === "function";

export const openLocalNetworkSettings = async (): Promise<boolean> => {
  const opener = authBridge()?.openLocalNetworkSettings;
  if (!opener) return false;
  await opener();
  return true;
};

export const testServerConnection = async (
  serverUrl: string
): Promise<OutcomeGoServerConnection> => {
  const baseUrl = normalizeBaseUrl(serverUrl);
  const nativeTest = authBridge()?.testConnection;
  if (nativeTest) {
    const result = await nativeTest(baseUrl);
    if (result.ok) {
      // The native bridge predates first-boot setup; the hosted web UI is
      // where a fresh server offers owner creation.
      return { baseUrl: result.baseUrl, mode: result.mode, setupRequired: false };
    }
    if (result.code === "local-network-denied") {
      throw new OutcomeGoClientError(
        translateCurrent(
          "macOS may be blocking local network access. Turn on OutcomeGo in System Settings → Privacy & Security → Local Network, then try again."
        ),
        LOCAL_NETWORK_DENIED_CODE,
        0
      );
    }
    if (result.code === "offline") {
      throw new Error(
        translateCurrent(
          "Could not reach this OutcomeGo server. Check the endpoint and your connection."
        )
      );
    }
    if (result.code === "timeout") {
      throw new OutcomeGoClientError(
        translateCurrent("The server took too long to respond. Please try again."),
        "timeout",
        0
      );
    }
    throw new Error(result.message);
  }
  try {
    const config = await authClient(baseUrl).validateServerConfig();
    return { baseUrl, mode: config.mode, setupRequired: config.setupRequired };
  } catch (cause) {
    if (cause instanceof OutcomeGoClientError && cause.code === "offline" && cause.status === 0) {
      throw new Error(
        translateCurrent(
          "Could not reach this OutcomeGo server. Check the endpoint and your connection."
        )
      );
    }
    throw cause;
  }
};

export const clearAuthCredentialsForServerChange = async (): Promise<void> => {
  await removeAuthCredentials();
  authStore.publish({
    status: "signed-out",
    mode: "required",
    connection: "online",
    error: null,
    user: null,
  });
};

/**
 * Forgets the saved server and its sign-in, then reloads into the sign-in screens, so a
 * server that can't be reached doesn't trap the app. Works offline: nothing is sent.
 */
export const changeServer = async (): Promise<void> => {
  await clearAuthCredentialsForServerChange();
  try {
    localStorage.removeItem(CONFIGURED_API_BASE_KEY);
  } catch {
    // Without storage the reload still lands on the sign-in screens.
  }
  window.location.reload();
};

export const signInToServer = async (
  serverUrl: string,
  username: string,
  password: string
): Promise<void> => {
  const result = await requestSignIn(normalizeBaseUrl(serverUrl), username, password);
  await persistAuthToken(result.token);
  cacheUser(result.user);
};

export const signOut = async (): Promise<void> => {
  const currentToken = token ?? (await loadAuthToken());
  // Local ownership ends before waiting for remote revocation (which may be offline).
  clearAuthToken(currentToken);
  try {
    if (currentToken) {
      const bridge = authBridge();
      if (bridge) await bridge.signOut(API_BASE, currentToken);
      else await authClient().signOut(currentToken);
    }
  } catch {
    // Local sign-out must still succeed if the server is unavailable.
  }
};

export const hasValidSession = async (): Promise<boolean> =>
  (await refreshAuthSession()).status === "authenticated";
