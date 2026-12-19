import {
  assessOutcomeGoAuthSession,
  createAuthSnapshotStore,
  createOutcomeGoAuthClient,
  type OutcomeGoAuthMode,
  type OutcomeGoAuthSnapshot,
  type OutcomeGoAuthUser,
  parseAuthUser,
  validateServerForIntent,
} from "@outcomego/client-core/auth";
import { normalizeBaseUrl, OutcomeGoClientError } from "@outcomego/client-core/http";
import {
  normalizeEnterpriseErrorCode,
  type EnterpriseCompatibilityRequirement,
  type EnterpriseErrorCode,
  type ServerKind,
  type SpaceDescriptor,
  type SpaceKind,
} from "@outcomego/contracts/space-access";
import { authErrorMessage } from "@outcomego/product-core/auth-feedback";
import { translateCurrent } from "../lib/i18n-catalog";
import {
  CONFIGURED_API_BASE_KEY,
  isHostedWebMode,
  resolveRendererApiBase,
  saveConfiguredApiBase,
} from "./runtime-url";
import {
  buildActiveSpaceDescriptor,
  clearActiveSpace,
  findSavedSpaceCustomName,
  getDesktopClientCompatibilitySubject,
  getDesktopClientMetadata,
  getSpaceDisplayName,
  migrateLegacyPersonalStorage,
  readActiveSpace,
  readPartitionedStorageItem,
  readSavedSpaces,
  removePartitionedStorageItem,
  removeSavedSpaceRecord,
  renameSavedSpace,
  upsertSavedSpace,
  writeActiveSpace,
  writePartitionedStorageItem,
  type ActiveSpaceDescriptor,
  type SavedSpaceRecord,
} from "../lib/space-partition";
import { readNativeAuthWithDeadline } from "./native-auth-deadline";

export type {
  OutcomeGoAuthConnection,
  OutcomeGoAuthMode,
  OutcomeGoAuthSnapshot,
  OutcomeGoAuthStatus,
  OutcomeGoAuthUser,
} from "@outcomego/client-core/auth";
export { parseAuthUser } from "@outcomego/client-core/auth";
export { getSpaceDisplayName } from "../lib/space-partition";
export type { ActiveSpaceDescriptor, SavedSpaceRecord } from "../lib/space-partition";

const API_BASE = resolveRendererApiBase();
const LEGACY_USER_KEY = "outcomego:auth-user";
export const WEB_AUTH_TOKEN_KEY = "outcomego:web-auth-token";
export const AUTH_REQUIRED_EVENT = "outcomego:auth-required";
export const ACTIVE_SPACE_CHANGED_EVENT = "outcomego:active-space-changed";

const safeLocalStorage = (): Storage | undefined => {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
};

let activeSpace: ActiveSpaceDescriptor = (() => {
  const storage = safeLocalStorage();
  const resolved = readActiveSpace(storage, API_BASE);
  if (resolved.spaceKind === "personal") {
    migrateLegacyPersonalStorage(storage, API_BASE, resolved.partitionHash);
  }
  return resolved;
})();

const emitActiveSpaceChanged = (): void => {
  try {
    globalThis.window?.dispatchEvent(new Event(ACTIVE_SPACE_CHANGED_EVENT));
  } catch {
    // Ignore when running outside a browser window.
  }
};

const setActiveSpaceInMemory = (next: ActiveSpaceDescriptor, persist = true): void => {
  activeSpace = next;
  const storage = safeLocalStorage();
  if (next.spaceKind === "personal") {
    migrateLegacyPersonalStorage(storage, next.serverUrl, next.partitionHash);
  }
  if (persist) writeActiveSpace(storage, next);
  emitActiveSpaceChanged();
};

export const getActiveSpace = (): ActiveSpaceDescriptor => activeSpace;
export const getActiveSpaceKind = (): SpaceKind =>
  authStore.getSnapshot().spaceKind ??
  authStore.getSnapshot().spaceContext?.spaceKind ??
  activeSpace.spaceKind;
export const getActivePartitionHash = (): string => activeSpace.partitionHash;
export const isEnterpriseSpace = (): boolean => getActiveSpaceKind() === "enterprise";
export const getSavedSpaces = (): SavedSpaceRecord[] => readSavedSpaces(safeLocalStorage());

/**
 * Forgets a saved space that is not the active one: the record leaves the list and its
 * stored sign-in goes with it, so connecting again asks for the account. The active
 * space is never removed here (signing out is the way to leave it).
 */
export const removeSavedSpace = (space: SavedSpaceRecord): boolean => {
  if (space.partitionHash === activeSpace.partitionHash) return false;
  removeSavedSpaceRecord(safeLocalStorage(), space.partitionHash);
  const bridge = authBridge();
  if (bridge) void bridge.clearToken(space.partitionHash).catch(() => undefined);
  else writeWebAuthToken(null, space);
  emitActiveSpaceChanged();
  return true;
};

export const updateActiveSpaceName = (customName: string | null): ActiveSpaceDescriptor => {
  const normalized = customName?.trim() || null;
  const next: ActiveSpaceDescriptor = {
    ...activeSpace,
    customName: normalized,
  };
  const storage = safeLocalStorage();
  renameSavedSpace(storage, next, normalized);
  setActiveSpaceInMemory(next, true);
  return next;
};

const readCachedUser = (space: ActiveSpaceDescriptor = activeSpace): OutcomeGoAuthUser | null => {
  try {
    const raw = readPartitionedStorageItem(
      safeLocalStorage(),
      space.partitionHash,
      "auth-user",
      LEGACY_USER_KEY,
      space.spaceKind === "personal"
    );
    return parseAuthUser(JSON.parse(raw ?? "null"));
  } catch {
    return null;
  }
};

const cacheUser = (
  user: OutcomeGoAuthUser | null,
  space: ActiveSpaceDescriptor = activeSpace
): void => {
  const storage = safeLocalStorage();
  if (user) {
    writePartitionedStorageItem(storage, space.partitionHash, "auth-user", JSON.stringify(user));
  } else {
    removePartitionedStorageItem(
      storage,
      space.partitionHash,
      "auth-user",
      space.spaceKind === "personal" ? LEGACY_USER_KEY : undefined
    );
  }
};

const readWebAuthToken = (space: ActiveSpaceDescriptor = activeSpace): string | null => {
  const raw = readPartitionedStorageItem(
    safeLocalStorage(),
    space.partitionHash,
    "web-auth-token",
    WEB_AUTH_TOKEN_KEY,
    space.spaceKind === "personal"
  );
  const value = raw?.trim();
  return value || null;
};

const writeWebAuthToken = (
  next: string | null,
  space: ActiveSpaceDescriptor = activeSpace
): void => {
  const storage = safeLocalStorage();
  if (next) {
    writePartitionedStorageItem(storage, space.partitionHash, "web-auth-token", next);
  } else {
    removePartitionedStorageItem(
      storage,
      space.partitionHash,
      "web-auth-token",
      space.spaceKind === "personal" ? WEB_AUTH_TOKEN_KEY : undefined
    );
  }
};

const authStore = createAuthSnapshotStore({
  status: "checking",
  mode: "required",
  connection: "unknown",
  error: null,
  user: readCachedUser(),
  ...(activeSpace.spaceKind === "enterprise" ? { spaceKind: "enterprise" } : {}),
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
  const identity = JSON.stringify([
    credentialGeneration,
    activeSpace.partitionHash,
    auth.mode,
    auth.user?.id,
  ]);
  if (identity === screenBotIdentity) return;
  invalidateScreenBotAccount();
  screenBotIdentity = identity;
  screenBotAccountScope = crypto.randomUUID();
});

let tokenReadRequest: Promise<string | null> | null = null;
let refreshRequest: Promise<OutcomeGoAuthSnapshot> | null = null;

const authClient = (baseUrl = API_BASE, spaceIntent?: "personal" | "enterprise" | "auto") =>
  createOutcomeGoAuthClient({
    baseUrl,
    clientMetadata: () => getDesktopClientMetadata(spaceIntent),
  });
const authBridge = () => window.outcomego?.auth;

const requestSignIn = (
  baseUrl: string,
  username: string,
  password: string,
  spaceKind?: SpaceKind
) => {
  const bridge = authBridge();
  const metadata = getDesktopClientMetadata(spaceKind);
  return bridge
    ? bridge.signIn(baseUrl, username, password, metadata)
    : authClient(baseUrl, spaceKind).signIn(username, password);
};

const loadAuthToken = (space: ActiveSpaceDescriptor = activeSpace): Promise<string | null> => {
  if (token) return Promise.resolve(token);
  if (tokenReadRequest) return tokenReadRequest;
  const generation = credentialGeneration;
  tokenReadRequest = (async () => {
    let stored: string | null = null;
    const bridge = authBridge();
    if (bridge) {
      stored = (await readNativeAuthWithDeadline(bridge.readToken(space.partitionHash))).token;
      // One-time fallback for personal spaces upgraded from single-slot v1 token store.
      if (!stored && space.spaceKind === "personal") {
        // Saved-server sign-ins from before space partitions live under the
        // active saved server; reconcileConfiguredBase has already aligned
        // the active space with that server before assessment reads a token.
        const legacy =
          (await readNativeAuthWithDeadline(bridge.readToken())).token ??
          (await readNativeAuthWithDeadline(bridge.readToken("personal"))).token;
        if (legacy) {
          stored = legacy;
          await bridge
            .writeToken(legacy, space.partitionHash, {
              spaceKind: "personal",
              serverUrl: space.serverUrl,
              userId: space.userId,
            })
            .catch(() => undefined);
          await bridge.clearToken("personal").catch(() => undefined);
        }
      }
    } else {
      stored = readWebAuthToken(space);
    }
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

const persistAuthToken = async (
  next: string | null,
  space: ActiveSpaceDescriptor = activeSpace,
  meta?: SavedServerMeta
): Promise<void> => {
  if (next) serverSignOut = null;
  if (!next) desktopMachineId = undefined;
  const generation = ++credentialGeneration;
  invalidateScreenBotAccount();
  const bridge = authBridge();
  if (!next) token = null;
  if (bridge) {
    if (next) {
      await bridge.writeToken(next, space.partitionHash, {
        spaceKind: space.spaceKind,
        serverUrl: space.serverUrl,
        enterpriseId: space.enterpriseId,
        userId: space.userId ?? undefined,
        ...meta,
      });
    } else {
      await bridge.clearToken(space.partitionHash).catch(() => undefined);
    }
  } else {
    writeWebAuthToken(next, space);
  }
  if (generation !== credentialGeneration) {
    throw new Error(translateCurrent("Sign-in was cancelled. Please try again."));
  }
  if (space.partitionHash === activeSpace.partitionHash) {
    token = next;
  }
};

const removeAuthCredentials = async (space: ActiveSpaceDescriptor = activeSpace): Promise<void> => {
  await persistAuthToken(null, space);
  cacheUser(null, space);
};

export const getAuthToken = (): string | null => token;

export const clearAuthToken = (expectedToken?: string | null): void => {
  if (expectedToken !== undefined && expectedToken !== token) return;
  const targetSpace = activeSpace;
  credentialGeneration += 1;
  invalidateScreenBotAccount();
  token = null;
  desktopMachineId = undefined;
  cacheUser(null, targetSpace);
  const bridge = authBridge();
  if (bridge) {
    void bridge.clearToken(targetSpace.partitionHash).catch(() => undefined);
  } else {
    writeWebAuthToken(null, targetSpace);
  }
  authStore.publish({
    status: "signed-out",
    mode: "required",
    connection: "online",
    error: null,
    user: null,
    ...(targetSpace.spaceKind === "enterprise" ? { spaceKind: "enterprise" } : {}),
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

/**
 * Transitions the active enterprise session into `capability_blocked` or `revoked`
 * when a runtime API call returns an authoritative enterprise rejection.
 */
export const handleEnterpriseRuntimeRejection = (
  rawCode: string | null | undefined,
  message?: string | null,
  details?: unknown
): void => {
  const code = normalizeEnterpriseErrorCode(rawCode);
  if (!code) return;
  const current = authStore.getSnapshot();
  if (
    code === "enterprise_capability_missing" ||
    code === "enterprise_client_upgrade_required" ||
    code === "enterprise_instance_capability_missing" ||
    code === "enterprise_instance_upgrade_required"
  ) {
    void authBridge()?.disconnectMachine?.().catch(() => undefined);
    const missing =
      details &&
      typeof details === "object" &&
      !Array.isArray(details) &&
      Array.isArray((details as { missingCapabilities?: unknown }).missingCapabilities)
        ? ((details as { missingCapabilities: unknown[] }).missingCapabilities.filter(
            (item): item is string => typeof item === "string"
          ))
        : [];
    authStore.publish({
      ...current,
      status: "capability_blocked",
      spaceKind: "enterprise",
      errorCode: code,
      error: message ?? translateCurrent("This OutcomeGo client must be upgraded to continue."),
      missingCapabilities: missing,
    });
    return;
  }
  if (code === "enterprise_session_revoked" || code === "enterprise_member_blocked") {
    void authBridge()?.disconnectMachine?.().catch(() => undefined);
    const targetSpace = activeSpace;
    credentialGeneration += 1;
    invalidateScreenBotAccount();
    token = null;
    desktopMachineId = undefined;
    cacheUser(null, targetSpace);
    const bridge = authBridge();
    if (bridge) void bridge.clearToken(targetSpace.partitionHash).catch(() => undefined);
    else writeWebAuthToken(null, targetSpace);
    authStore.publish({
      status: "revoked",
      mode: "required",
      connection: "online",
      user: null,
      spaceKind: "enterprise",
      policyState: "revoked",
      errorCode: code,
      error:
        message ??
        translateCurrent("Your enterprise access was revoked. Sign in again or contact your administrator."),
    });
  }
};

export const authHeaders = (): HeadersInit => {
  const currentToken = getAuthToken();
  const headers: Record<string, string> = {};
  if (currentToken) {
    headers.authorization = `Bearer ${currentToken}`;
  }
  if (isEnterpriseSpace()) {
    const meta = getDesktopClientMetadata();
    if (meta.clientVersion) {
      headers["X-OutcomeGo-Client-Version"] = meta.clientVersion;
    }
    if (meta.clientProtocol !== undefined) {
      headers["X-OutcomeGo-Client-Protocol"] = String(meta.clientProtocol);
    }
    if (meta.clientCapabilities?.length) {
      headers["X-OutcomeGo-Client-Capabilities"] = meta.clientCapabilities.join(",");
    }
  }
  return headers;
};

/**
 * Startup reconciliation: the main process's active saved server is the
 * truth, the configured base in localStorage is only its mirror. If they
 * disagree (an interrupted switch, a base written before sign-in finished),
 * fix the mirror and reload before any request can carry the active
 * server's token to the wrong base. Returns true when assessment must not
 * run in this page load. A storage failure throws, so refresh fails closed
 * without sending the token anywhere.
 */
const reconcileConfiguredBase = async (generation: number): Promise<boolean> => {
  const bridge = authBridge();
  if (!bridge?.listServers) return false;
  const servers = await listSavedServers();
  if (generation !== credentialGeneration) return true;
  const active = servers.find((server) => server.active);
  if (!active) return false;
  const activeBase = normalizeBaseUrl(active.baseUrl);
  if (activeBase === normalizeBaseUrl(API_BASE)) {
    // Align the space descriptor with the active saved server so its
    // partition is the one the sign-in token was stored under.
    if (
      active.mode === "required" &&
      active.userId &&
      activeSpace.spaceKind === "personal" &&
      activeSpace.userId !== active.userId
    ) {
      setActiveSpaceInMemory(
        buildActiveSpaceDescriptor({
          spaceKind: "personal",
          serverUrl: activeBase,
          userId: active.userId,
        }),
        true
      );
    }
    return false;
  }
  saveConfiguredApiBase(localStorage, activeBase);
  cacheUser(
    active.userId
      ? {
          id: active.userId,
          username: active.username || null,
          name: active.username,
          email: "",
          image: null,
        }
      : null
  );
  window.location.reload();
  return true;
};

const localizeEnterpriseValidationError = (
  code: EnterpriseErrorCode | string,
  fallbackMessage: string,
  actionHint?: string
): string => {
  if (code === "space_kind_mismatch") {
    if (actionHint === "enable_enterprise_mode") {
      return translateCurrent(
        'This address is an enterprise Hub. Check "Connect to Enterprise" before continuing.'
      );
    }
    if (actionHint === "disable_enterprise_mode_or_check_url") {
      return translateCurrent(
        'This address is a personal server. Verify the enterprise Hub address or uncheck "Connect to Enterprise".'
      );
    }
    if (actionHint === "use_enterprise_hub") {
      return translateCurrent(
        "This address is an internal enterprise employee instance. Connect through your enterprise Hub address instead."
      );
    }
  }
  if (code === "hosted_space_unknown") {
    return translateCurrent(
      "Unable to confirm whether this hosted web endpoint is a personal or enterprise space. Check the address and service status."
    );
  }
  if (code === "enterprise_capability_missing" || code === "enterprise_client_upgrade_required") {
    return translateCurrent(
      "This OutcomeGo client does not meet the enterprise space version or capability requirements. Upgrade to continue."
    );
  }
  if (
    code === "enterprise_instance_capability_missing" ||
    code === "enterprise_instance_upgrade_required"
  ) {
    return translateCurrent(
      "Your enterprise employee instance must be upgraded before continuing. Contact your enterprise administrator."
    );
  }
  if (code === "employee_instance_unassigned" || code === "instance_unassigned") {
    return translateCurrent(
      "No enterprise employee instance is currently assigned to your account. Stay in the enterprise space and contact your administrator."
    );
  }
  if (code === "enterprise_member_blocked") {
    return translateCurrent(
      "Enterprise access has been blocked due to suspension, offboarding, expiration, or stale authorization version."
    );
  }
  if (code === "enterprise_session_revoked") {
    return translateCurrent(
      "Your enterprise access was revoked. Sign in again or contact your administrator."
    );
  }
  if (code === "enterprise_restricted_expired") {
    return translateCurrent(
      "This enterprise space is in a restricted state. Only approved operations are available. Contact your administrator to renew."
    );
  }
  if (code === "enterprise_exiting") {
    return translateCurrent(
      "This enterprise space is in an exit window. Contact your administrator about data export or bot handover."
    );
  }
  return fallbackMessage;
};

export const refreshAuthSession = (): Promise<OutcomeGoAuthSnapshot> => {
  if (refreshRequest) return refreshRequest;
  const generation = credentialGeneration;
  authStore.publish({ ...authStore.getSnapshot(), status: "checking", error: null });
  refreshRequest = (async () => {
    if (await reconcileConfiguredBase(generation)) return authStore.getSnapshot();
    const hostedWeb = isHostedWebMode();
    let effectiveSpace = activeSpace;
    const clientInfo = getDesktopClientCompatibilitySubject();

    // Hosted Web MUST probe same-origin /api/auth/config before guessing space kind.
    if (hostedWeb) {
      const hostedClient = authClient(API_BASE, "auto");
      try {
        const config = await hostedClient.discoverConfig({ intent: "auto" });
        if (generation !== credentialGeneration) return authStore.getSnapshot();
        const validated = validateServerForIntent(config, "auto", clientInfo);
        if (!validated.ok) {
          const isHostedUnknown = validated.code === "hosted_space_unknown";
          return authStore.publish({
            status: "capability_blocked",
            mode: "required",
            connection: isHostedUnknown ? "offline" : "online",
            error: localizeEnterpriseValidationError(
              validated.code,
              validated.message,
              validated.actionHint
            ),
            user: null,
            ...(validated.serverKind === "enterprise_hub" ? { spaceKind: "enterprise" } : {}),
            errorCode: validated.code,
            ...(validated.missingCapabilities?.length
              ? { missingCapabilities: validated.missingCapabilities }
              : {}),
          });
        }
        const nextSpaceBase = buildActiveSpaceDescriptor({
          spaceKind: validated.spaceKind,
          serverUrl: API_BASE,
          enterpriseId: validated.space?.enterpriseId ?? null,
          enterpriseName: validated.space?.enterpriseName ?? null,
          userId:
            activeSpace.spaceKind === validated.spaceKind &&
            activeSpace.enterpriseId === (validated.space?.enterpriseId ?? null)
              ? activeSpace.userId
              : null,
        });
        const preservedCustomName =
          activeSpace.spaceKind === nextSpaceBase.spaceKind &&
          activeSpace.serverUrl === nextSpaceBase.serverUrl &&
          activeSpace.enterpriseId === nextSpaceBase.enterpriseId
            ? activeSpace.customName ?? findSavedSpaceCustomName(safeLocalStorage(), nextSpaceBase)
            : findSavedSpaceCustomName(safeLocalStorage(), nextSpaceBase);
        const nextSpace: ActiveSpaceDescriptor = {
          ...nextSpaceBase,
          customName: preservedCustomName,
        };
        if (nextSpace.partitionHash !== activeSpace.partitionHash) {
          token = null;
        }
        setActiveSpaceInMemory(nextSpace, true);
        effectiveSpace = nextSpace;
      } catch (cause) {
        if (generation !== credentialGeneration) return authStore.getSnapshot();
        const errorCode: EnterpriseErrorCode =
          cause instanceof OutcomeGoClientError && cause.code === "hosted_space_unknown"
            ? "hosted_space_unknown"
            : "hosted_space_unknown";
        return authStore.publish({
          status: "capability_blocked",
          mode: "required",
          connection: "offline",
          error: localizeEnterpriseValidationError(
            errorCode,
            cause instanceof Error ? cause.message : ""
          ),
          user: null,
          errorCode,
        });
      }
    }

    const assessment = await assessOutcomeGoAuthSession({
      client: authClient(API_BASE, effectiveSpace.spaceKind),
      loadToken: () => loadAuthToken(effectiveSpace),
      spaceKind: effectiveSpace.spaceKind,
      clientInfo: effectiveSpace.spaceKind === "enterprise" ? clientInfo : undefined,
      isCurrent: () => generation === credentialGeneration,
    });
    // Verification begun under old credentials cannot reauthorize transient account work.
    if (generation !== credentialGeneration) return authStore.getSnapshot();
    if (assessment.clearCredentials) {
      // A saved sign-in the server no longer accepts, as opposed to auth being turned off.
      if (assessment.status === "signed-out" || assessment.status === "revoked") {
        rememberServerSignOut();
      }
      await removeAuthCredentials(effectiveSpace);
    }

    if (
      assessment.status === "enterprise_paused_offline" ||
      assessment.status === "revoked" ||
      assessment.status === "capability_blocked"
    ) {
      desktopMachineId = undefined;
      void authBridge()?.disconnectMachine?.().catch(() => undefined);
    }

    if (assessment.status === "authenticated") {
      const reconciledBase = buildActiveSpaceDescriptor({
        spaceKind: assessment.spaceKind ?? effectiveSpace.spaceKind,
        serverUrl: API_BASE,
        enterpriseId:
          assessment.spaceContext?.enterpriseId ?? effectiveSpace.enterpriseId ?? null,
        enterpriseName:
          assessment.spaceContext?.enterpriseName ?? effectiveSpace.enterpriseName ?? null,
        userId: assessment.user?.id ?? effectiveSpace.userId ?? null,
      });
      const preservedCustomName =
        effectiveSpace.customName ?? findSavedSpaceCustomName(safeLocalStorage(), reconciledBase);
      const reconciledSpace: ActiveSpaceDescriptor = {
        ...reconciledBase,
        customName: preservedCustomName,
      };
      if (reconciledSpace.partitionHash !== effectiveSpace.partitionHash && token) {
        // Promote pre-auth/pending token into the canonical user-bound partition.
        const currentToken = token;
        const bridge = authBridge();
        if (bridge) {
          if (typeof bridge.writeToken === "function") {
            const promoted = await bridge
              .writeToken(currentToken, reconciledSpace.partitionHash, {
                spaceKind: reconciledSpace.spaceKind,
                serverUrl: reconciledSpace.serverUrl,
                enterpriseId: reconciledSpace.enterpriseId,
                userId: reconciledSpace.userId,
              })
              .then(() => true)
              .catch(() => false);
            if (promoted && typeof bridge.clearToken === "function") {
              await bridge.clearToken(effectiveSpace.partitionHash).catch(() => undefined);
            }
          }
        } else {
          writeWebAuthToken(currentToken, reconciledSpace);
          writeWebAuthToken(null, effectiveSpace);
        }
      }
      setActiveSpaceInMemory(reconciledSpace, true);
      effectiveSpace = reconciledSpace;
      if (assessment.user) cacheUser(assessment.user, reconciledSpace);
      upsertSavedSpace(safeLocalStorage(), {
        ...reconciledSpace,
        userDisplayName:
          assessment.spaceContext?.userDisplayName ??
          assessment.user?.name ??
          assessment.user?.username ??
          null,
      });
      void authBridge()
        ?.setActivePartition?.(reconciledSpace.partitionHash)
        .catch(() => undefined);
      void authBridge()
        ?.connectMachine?.(API_BASE, reconciledSpace.partitionHash)
        .then((result) => {
          desktopMachineId = result.machineId;
        })
        .catch(() => undefined);
    } else if (assessment.user) {
      cacheUser(assessment.user, effectiveSpace);
    }

    return authStore.publish({
      status: assessment.status,
      mode: assessment.mode,
      connection: assessment.connection,
      error: assessment.error ?? null,
      user:
        assessment.user ??
        (assessment.status === "authenticated" && assessment.mode === "required"
          ? readCachedUser(effectiveSpace)
          : null),
      ...(assessment.spaceKind ? { spaceKind: assessment.spaceKind } : {}),
      ...(assessment.spaceContext !== undefined ? { spaceContext: assessment.spaceContext } : {}),
      ...(assessment.policyState !== undefined ? { policyState: assessment.policyState } : {}),
      ...(assessment.errorCode !== undefined ? { errorCode: assessment.errorCode } : {}),
      ...(assessment.missingCapabilities !== undefined
        ? { missingCapabilities: assessment.missingCapabilities }
        : {}),
    });
  })()
    .catch((cause) =>
      generation !== credentialGeneration
        ? authStore.getSnapshot()
        : authStore.publish({
            status: "signed-out",
            mode: "required",
            connection: "unknown",
            error: authErrorMessage(
              cause,
              translateCurrent("Could not restore your sign-in. Please sign in again.")
            ),
            user: null,
            ...(activeSpace.spaceKind === "enterprise" ? { spaceKind: "enterprise" } : {}),
          })
    )
    .finally(() => {
      refreshRequest = null;
    });
  return refreshRequest;
};

export const signIn = async (username: string, password: string): Promise<OutcomeGoAuthSnapshot> => {
  const result = await requestSignIn(API_BASE, username, password, activeSpace.spaceKind);
  const nextSpaceBase = buildActiveSpaceDescriptor({
    spaceKind: result.spaceContext?.spaceKind ?? activeSpace.spaceKind,
    serverUrl: API_BASE,
    enterpriseId: result.spaceContext?.enterpriseId ?? activeSpace.enterpriseId,
    enterpriseName: result.spaceContext?.enterpriseName ?? activeSpace.enterpriseName,
    userId: result.user?.id ?? activeSpace.userId,
  });
  const nextSpace: ActiveSpaceDescriptor = {
    ...nextSpaceBase,
    customName:
      activeSpace.customName ?? findSavedSpaceCustomName(safeLocalStorage(), nextSpaceBase),
  };
  await persistAuthToken(result.token, nextSpace, {
    baseUrl: API_BASE,
    username,
    userId: result.user?.id,
    mode: "required",
  });
  clearAddServerFlag();
  setActiveSpaceInMemory(nextSpace, true);
  token = result.token;
  cacheUser(result.user, nextSpace);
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
  mode: OutcomeGoAuthMode;
  /** The server has no owner yet and offers first-boot setup in its web UI. */
  setupRequired?: boolean;
  serverKind?: "personal" | "enterprise_hub";
  spaceKind?: SpaceKind;
  space?: SpaceDescriptor | null;
  compatibility?: EnterpriseCompatibilityRequirement | null;
  legacyServer?: boolean;
}

export interface TestServerConnectionOptions {
  expectedSpace?: SpaceKind;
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
  serverUrl: string,
  options?: TestServerConnectionOptions
): Promise<OutcomeGoServerConnection> => {
  const baseUrl = normalizeBaseUrl(serverUrl);
  const expectedSpace: SpaceKind = options?.expectedSpace === "enterprise" ? "enterprise" : "personal";
  const nativeTest = authBridge()?.testConnection;
  if (nativeTest) {
    const result = await nativeTest(baseUrl, {
      expectedSpace,
      clientMetadata: getDesktopClientMetadata(expectedSpace),
    });
    if (result.ok) {
      return {
        baseUrl: result.baseUrl,
        mode: result.mode,
        setupRequired: false,
        ...(result.serverKind ? { serverKind: result.serverKind } : {}),
        ...(result.spaceKind ? { spaceKind: result.spaceKind } : {}),
        ...(result.space !== undefined ? { space: result.space } : {}),
        ...(result.compatibility !== undefined ? { compatibility: result.compatibility } : {}),
        ...(result.legacyServer !== undefined ? { legacyServer: result.legacyServer } : {}),
      };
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
    const normalizedCode = normalizeEnterpriseErrorCode(result.code);
    if (normalizedCode) {
      throw new OutcomeGoClientError(
        localizeEnterpriseValidationError(normalizedCode, result.message, result.actionHint),
        normalizedCode,
        0,
        {
          ...(result.actionHint ? { actionHint: result.actionHint } : {}),
          ...(result.serverKind !== undefined ? { serverKind: result.serverKind } : {}),
          ...(result.missingCapabilities?.length
            ? { missingCapabilities: result.missingCapabilities }
            : {}),
        }
      );
    }
    throw new Error(result.message);
  }

  try {
    const client = authClient(baseUrl, expectedSpace);
    const config = await client.discoverConfig({ intent: expectedSpace });
    const validation = validateServerForIntent(
      config,
      expectedSpace,
      expectedSpace === "enterprise" ? getDesktopClientCompatibilitySubject() : undefined
    );
    if (!validation.ok) {
      throw new OutcomeGoClientError(
        localizeEnterpriseValidationError(
          validation.code,
          validation.message,
          validation.actionHint
        ),
        validation.code,
        0,
        {
          ...(validation.actionHint ? { actionHint: validation.actionHint } : {}),
          ...(validation.serverKind !== undefined ? { serverKind: validation.serverKind } : {}),
          ...(validation.missingCapabilities?.length
            ? { missingCapabilities: validation.missingCapabilities }
            : {}),
        }
      );
    }
    if (!options?.expectedSpace && validation.legacyServer && validation.spaceKind === "personal") {
      return { baseUrl, mode: validation.mode, setupRequired: config.setupRequired === true };
    }
    return {
      baseUrl,
      mode: validation.mode,
      setupRequired: config.setupRequired === true,
      serverKind: validation.serverKind,
      spaceKind: validation.spaceKind,
      space: validation.space,
      compatibility: validation.compatibility,
      legacyServer: validation.legacyServer,
    };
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
  await removeAuthCredentials(activeSpace);
  authStore.publish({
    status: "signed-out",
    mode: "required",
    connection: "online",
    error: null,
    user: null,
  });
};

const readSpaceToken = async (space: ActiveSpaceDescriptor): Promise<string | null> => {
  const bridge = authBridge();
  if (bridge) {
    return (await readNativeAuthWithDeadline(bridge.readToken(space.partitionHash))).token;
  }
  return readWebAuthToken(space);
};

/** Drops a target space's dead token while keeping its saved entry for prefilled re-login. */
const expireSpaceToken = async (space: ActiveSpaceDescriptor): Promise<void> => {
  const bridge = authBridge();
  if (bridge) await bridge.clearToken(space.partitionHash).catch(() => undefined);
  else writeWebAuthToken(null, space);
};

/**
 * Switches the active space pointer without deleting any saved partition credentials.
 * The target's saved sign-in is verified first (same assessment as session restore,
 * including personal offline tolerance and enterprise fail-closed): a definitively
 * dead sign-in expires the target entry's token but keeps the entry, and the current
 * session is left untouched unless `allowExpiredSignIn` is set by a signed-out screen
 * that wants to land on the target's prefilled re-login. On success it stops machine
 * enrollment, retires in-memory state / ScreenBot / durable-send controllers, updates
 * the active partition pointer, and reloads into the target space.
 */
export const switchToSpace = async (
  target: ActiveSpaceDescriptor,
  options?: { allowExpiredSignIn?: boolean }
): Promise<void> => {
  if (target.partitionHash !== activeSpace.partitionHash) {
    const generation = credentialGeneration;
    const targetToken = await readSpaceToken(target).catch(() => null);
    const assessment = await assessOutcomeGoAuthSession({
      client: authClient(target.serverUrl, target.spaceKind),
      loadToken: async () => targetToken,
      spaceKind: target.spaceKind,
      clientInfo:
        target.spaceKind === "enterprise" ? getDesktopClientCompatibilitySubject() : undefined,
      isCurrent: () => generation === credentialGeneration,
    }).catch((cause: unknown) => {
      // Superseded by a newer credential change while verifying: stay put.
      if (generation !== credentialGeneration) return null;
      throw cause;
    });
    if (!assessment || generation !== credentialGeneration) return;
    if (assessment.status !== "authenticated") {
      const expired =
        assessment.status === "signed-out" || assessment.status === "revoked";
      if (expired) await expireSpaceToken(target);
      if (!(expired && options?.allowExpiredSignIn)) {
        throw new Error(
          assessment.errorCode
            ? localizeEnterpriseValidationError(assessment.errorCode, assessment.error ?? "")
            : expired
              ? translateCurrent(
                  "Your saved sign-in for that space expired. Sign in again to continue."
                )
              : (assessment.error ??
                translateCurrent("Could not verify that space. Please try again."))
        );
      }
    }
  }
  credentialGeneration += 1;
  invalidateScreenBotAccount();
  token = null;
  desktopMachineId = undefined;
  const bridge = authBridge();
  await bridge?.disconnectMachine?.().catch(() => undefined);
  await bridge?.setActivePartition?.(target.partitionHash).catch(() => undefined);
  setActiveSpaceInMemory(target, true);
  const storage = safeLocalStorage();
  if (storage && !isHostedWebMode()) {
    try {
      saveConfiguredApiBase(storage, target.serverUrl);
    } catch {
      // Ignore storage write errors.
    }
  }
  window.location.reload();
};

/**
 * Prepares the renderer to sign in to a newly chosen personal or enterprise server
 * without erasing previously saved credentials belonging to other spaces.
 */
export const selectPendingSpace = async (input: {
  spaceKind: SpaceKind;
  serverUrl: string;
  enterpriseId?: string | null;
  enterpriseName?: string | null;
}): Promise<ActiveSpaceDescriptor> => {
  const nextBase = buildActiveSpaceDescriptor(input);
  const next: ActiveSpaceDescriptor = {
    ...nextBase,
    customName: findSavedSpaceCustomName(safeLocalStorage(), nextBase),
  };
  credentialGeneration += 1;
  invalidateScreenBotAccount();
  token = null;
  desktopMachineId = undefined;
  const bridge = authBridge();
  await bridge?.disconnectMachine?.().catch(() => undefined);
  await bridge?.setActivePartition?.(next.partitionHash).catch(() => undefined);
  setActiveSpaceInMemory(next, true);
  const storage = safeLocalStorage();
  if (storage && !isHostedWebMode()) {
    try {
      saveConfiguredApiBase(storage, next.serverUrl);
    } catch {
      // Ignore storage write errors.
    }
  }
  return next;
};

/**
 * Leaves the current active space selection to open the sign-in / space-selector screens
 * without wiping other saved spaces' credentials. Works offline.
 */
export const changeServer = async (): Promise<void> => {
  credentialGeneration += 1;
  invalidateScreenBotAccount();
  token = null;
  desktopMachineId = undefined;
  const bridge = authBridge();
  await bridge?.disconnectMachine?.().catch(() => undefined);
  await bridge?.setActivePartition?.(null).catch(() => undefined);
  clearActiveSpace(safeLocalStorage());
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
  password: string,
  targetSpace?: {
    spaceKind: SpaceKind;
    enterpriseId?: string | null;
    enterpriseName?: string | null;
  }
): Promise<ActiveSpaceDescriptor> => {
  const normalizedUrl = normalizeBaseUrl(serverUrl);
  const spaceKind = targetSpace?.spaceKind ?? "personal";
  const result = await requestSignIn(normalizedUrl, username, password, spaceKind);
  const nextSpaceBase = buildActiveSpaceDescriptor({
    spaceKind: result.spaceContext?.spaceKind ?? spaceKind,
    serverUrl: normalizedUrl,
    enterpriseId: result.spaceContext?.enterpriseId ?? targetSpace?.enterpriseId ?? null,
    enterpriseName: result.spaceContext?.enterpriseName ?? targetSpace?.enterpriseName ?? null,
    userId: result.user?.id ?? null,
  });
  const nextSpace: ActiveSpaceDescriptor = {
    ...nextSpaceBase,
    customName: findSavedSpaceCustomName(safeLocalStorage(), nextSpaceBase),
  };
  await persistAuthToken(result.token, nextSpace, {
    baseUrl: normalizedUrl,
    username,
    userId: result.user?.id,
    mode: "required",
  });
  clearAddServerFlag();
  setActiveSpaceInMemory(nextSpace, true);
  cacheUser(result.user, nextSpace);
  const storage = safeLocalStorage();
  if (storage && !isHostedWebMode()) {
    try {
      saveConfiguredApiBase(storage, normalizedUrl);
    } catch {
      // Ignore storage errors.
    }
  }
  upsertSavedSpace(storage, {
    ...nextSpace,
    userDisplayName:
      result.spaceContext?.userDisplayName ??
      result.user?.name ??
      result.user?.username ??
      null,
  });
  return nextSpace;
};

/** Saved servers for one-tap switching; empty in hosted-web mode. */
export const listSavedServers = async (): Promise<SavedServerView[]> => {
  const bridge = authBridge();
  if (!bridge?.listServers) return [];
  const user = readCachedUser();
  return bridge.listServers({
    baseUrl: API_BASE,
    username: user?.username ?? undefined,
    userId: user?.id,
    mode: "required",
  });
};

/**
 * Records the server just connected to (`baseUrl`, which may differ from this
 * page load's API_BASE) as active. Auth-disabled servers have no account, so
 * they must not inherit the previous server's cached user.
 */
export const rememberCurrentServer = async (
  mode: "required" | "disabled",
  baseUrl: string = API_BASE
): Promise<void> => {
  const bridge = authBridge();
  if (!bridge?.rememberServer) return;
  const user = mode === "required" && baseUrl === API_BASE ? readCachedUser() : null;
  await bridge.rememberServer({
    baseUrl,
    username: user?.username ?? undefined,
    userId: user?.id,
    mode,
  });
};

export const renameSavedServer = async (id: string, name: string) =>
  authBridge()?.renameServer(id, name) ?? [];

export const removeSavedServer = async (id: string) =>
  authBridge()?.removeServer(id) ?? [];

/**
 * Switches to a saved server. Main verifies the saved sign-in first; on
 * success the configured base mirrors the new active server and the app
 * reloads into it. Throws "saved-sign-in-expired" for a dead token.
 */
export const switchToSavedServer = async (server: SavedServerView): Promise<void> => {
  const bridge = authBridge();
  if (!bridge?.activateServer) throw new Error("Server switching is unavailable.");
  clearAddServerFlag();
  await bridge.activateServer(server.id);
  saveConfiguredApiBase(localStorage, server.baseUrl);
  setActiveSpaceInMemory(
    buildActiveSpaceDescriptor({
      spaceKind: "personal",
      serverUrl: server.baseUrl,
      userId: server.userId || null,
    }),
    true
  );
  cacheUser(
    server.userId
      ? {
          id: server.userId,
          username: server.username || null,
          name: server.username,
          email: "",
          image: null,
        }
      : null
  );
  window.location.reload();
};

const ADD_SERVER_KEY = "outcomego:add-server";

/** Reloads into the sign-in screens to add a server, keeping the live session. */
export const beginAddServer = (): void => {
  try {
    sessionStorage.setItem(ADD_SERVER_KEY, "1");
  } catch {
    // Without storage the reload still lands on the current session.
  }
  window.location.reload();
};

export const isAddingServer = (): boolean => {
  try {
    return sessionStorage.getItem(ADD_SERVER_KEY) === "1";
  } catch {
    return false;
  }
};

export const cancelAddServer = (): void => {
  try {
    sessionStorage.removeItem(ADD_SERVER_KEY);
  } catch {
    // Nothing to clear.
  }
  window.location.reload();
};

const clearAddServerFlag = (): void => {
  try {
    sessionStorage.removeItem(ADD_SERVER_KEY);
  } catch {
    // Nothing to clear.
  }
};

export const signOut = async (): Promise<void> => {
  const targetSpace = activeSpace;
  const currentToken = token ?? (await loadAuthToken(targetSpace));
  // Local ownership ends before waiting for remote revocation (which may be offline).
  clearAuthToken(currentToken);
  removeSavedSpaceRecord(safeLocalStorage(), targetSpace.partitionHash);
  try {
    if (currentToken) {
      const bridge = authBridge();
      if (bridge) await bridge.signOut(API_BASE, currentToken);
      else await authClient(API_BASE, targetSpace.spaceKind).signOut(currentToken);
    }
  } catch {
    // Local sign-out must still succeed if the server is unavailable.
  }
};

export const hasValidSession = async (): Promise<boolean> =>
  (await refreshAuthSession()).status === "authenticated";
