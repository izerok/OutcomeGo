import type { OutcomeGoClientMetadata, OutcomeGoSpaceIntent } from "@outcomego/client-core/http";
import { normalizeBaseUrl } from "@outcomego/client-core/http";
import {
  MANDATORY_ENTERPRISE_EXIT_CLIENT_CAPABILITIES,
  canonicalizeSpacePartitionKey,
  hashSpacePartitionKey,
  isSpaceKind,
  normalizeSpaceServerOrigin,
  sha256HexSync,
  type EnterpriseCapability,
  type EnterpriseClientCompatibilitySubject,
  type SpaceKind,
} from "@outcomego/contracts/space-access";
import { OUTCOMEGO_API_PROTOCOL_VERSION } from "@outcomego/contracts/version-compatibility";
import { isHostedWebMode } from "../client/runtime-url";

export const ACTIVE_SPACE_STORAGE_KEY = "outcomego:active-space:v1";
export const SAVED_SPACES_STORAGE_KEY = "outcomego:saved-spaces:v1";
export const SPACE_PARTITION_PREFIX = "outcomego:sp:";

/**
 * Full mandatory enterprise client capabilities declared by Desktop and Web
 * once multi-space isolation, fail-closed disconnect, bot ownership guard,
 * and full model-settings hiding are implemented.
 */
export const DESKTOP_ENTERPRISE_CLIENT_CAPABILITIES: readonly EnterpriseCapability[] =
  MANDATORY_ENTERPRISE_EXIT_CLIENT_CAPABILITIES;

const FALLBACK_WEB_CLIENT_VERSION = "0.2.0";

export interface ActiveSpaceDescriptor {
  spaceKind: SpaceKind;
  serverUrl: string;
  enterpriseId: string | null;
  enterpriseName: string | null;
  userId: string | null;
  partitionKey: string;
  partitionHash: string;
}

export interface SavedSpaceRecord extends ActiveSpaceDescriptor {
  userDisplayName: string | null;
  lastUsedAt: string;
}

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export const getDesktopClientVersion = (): string => {
  const nativeVersion = globalThis.window?.outcomego?.versions?.app?.trim();
  if (nativeVersion && nativeVersion !== "0.0.0") return nativeVersion;
  return FALLBACK_WEB_CLIENT_VERSION;
};

export const getDesktopClientMetadata = (
  spaceIntent?: OutcomeGoSpaceIntent
): OutcomeGoClientMetadata => ({
  clientType: isHostedWebMode()
    ? "hosted-web"
    : globalThis.window?.outcomego
      ? "desktop"
      : "web",
  clientVersion: getDesktopClientVersion(),
  clientProtocol: OUTCOMEGO_API_PROTOCOL_VERSION,
  clientCapabilities: DESKTOP_ENTERPRISE_CLIENT_CAPABILITIES,
  ...(spaceIntent ? { spaceIntent } : {}),
});

export const getDesktopClientCompatibilitySubject = (): EnterpriseClientCompatibilitySubject => ({
  version: getDesktopClientVersion(),
  apiProtocolVersion: OUTCOMEGO_API_PROTOCOL_VERSION,
  capabilities: DESKTOP_ENTERPRISE_CLIENT_CAPABILITIES,
});

export const buildActiveSpaceDescriptor = (input: {
  spaceKind: SpaceKind;
  serverUrl: string;
  enterpriseId?: string | null;
  enterpriseName?: string | null;
  userId?: string | null;
}): ActiveSpaceDescriptor => {
  const serverUrl = normalizeBaseUrl(input.serverUrl);
  const enterpriseId = input.enterpriseId?.trim() || null;
  const enterpriseName = input.enterpriseName?.trim() || null;
  const userId = input.userId?.trim() || null;

  let partitionKey: string;
  let partitionHash: string;
  if (input.spaceKind === "enterprise" && (!enterpriseId || !userId)) {
    const origin = normalizeSpaceServerOrigin(serverUrl);
    partitionKey = `enterprise-pending|${origin}|${enterpriseId ?? "__unknown__"}|${userId ?? "__pending__"}`;
    partitionHash = sha256HexSync(partitionKey);
  } else {
    partitionKey = canonicalizeSpacePartitionKey({
      spaceKind: input.spaceKind,
      serverUrl,
      enterpriseId,
      userId,
    });
    partitionHash = hashSpacePartitionKey(partitionKey);
  }

  return {
    spaceKind: input.spaceKind,
    serverUrl,
    enterpriseId: input.spaceKind === "enterprise" ? enterpriseId : null,
    enterpriseName: input.spaceKind === "enterprise" ? enterpriseName : null,
    userId,
    partitionKey,
    partitionHash,
  };
};

export const spaceStorageKey = (partitionHash: string, subkey: string): string =>
  `${SPACE_PARTITION_PREFIX}${partitionHash}:${subkey}`;

const parseSpaceDescriptor = (value: unknown): ActiveSpaceDescriptor | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (!isSpaceKind(candidate.spaceKind) || typeof candidate.serverUrl !== "string") return null;
  try {
    return buildActiveSpaceDescriptor({
      spaceKind: candidate.spaceKind,
      serverUrl: candidate.serverUrl,
      enterpriseId: typeof candidate.enterpriseId === "string" ? candidate.enterpriseId : null,
      enterpriseName:
        typeof candidate.enterpriseName === "string" ? candidate.enterpriseName : null,
      userId: typeof candidate.userId === "string" ? candidate.userId : null,
    });
  } catch {
    return null;
  }
};

export const readActiveSpace = (
  storage: StorageLike | undefined,
  fallbackServerUrl: string
): ActiveSpaceDescriptor => {
  try {
    const raw = storage?.getItem(ACTIVE_SPACE_STORAGE_KEY);
    if (raw) {
      const parsed = parseSpaceDescriptor(JSON.parse(raw));
      if (parsed) {
        try {
          if (normalizeBaseUrl(parsed.serverUrl) === normalizeBaseUrl(fallbackServerUrl)) {
            return parsed;
          }
        } catch {
          return parsed;
        }
      }
    }
  } catch {
    // Corrupt or inaccessible storage falls back to the personal space descriptor.
  }
  return buildActiveSpaceDescriptor({
    spaceKind: "personal",
    serverUrl: fallbackServerUrl,
  });
};

export const writeActiveSpace = (
  storage: StorageLike | undefined,
  space: ActiveSpaceDescriptor
): void => {
  try {
    storage?.setItem(ACTIVE_SPACE_STORAGE_KEY, JSON.stringify(space));
  } catch {
    // Restricted storage must not break in-memory navigation.
  }
};

export const clearActiveSpace = (storage: StorageLike | undefined): void => {
  try {
    storage?.removeItem(ACTIVE_SPACE_STORAGE_KEY);
  } catch {
    // Ignore storage removal failure.
  }
};

export const readSavedSpaces = (storage: StorageLike | undefined): SavedSpaceRecord[] => {
  try {
    const raw = storage?.getItem(SAVED_SPACES_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const results: SavedSpaceRecord[] = [];
    const seen = new Set<string>();
    for (const item of parsed) {
      const base = parseSpaceDescriptor(item);
      if (!base || seen.has(base.partitionHash)) continue;
      seen.add(base.partitionHash);
      const record = item as Record<string, unknown>;
      results.push({
        ...base,
        userDisplayName:
          typeof record.userDisplayName === "string" && record.userDisplayName.trim()
            ? record.userDisplayName.trim()
            : null,
        lastUsedAt:
          typeof record.lastUsedAt === "string" && record.lastUsedAt.trim()
            ? record.lastUsedAt.trim()
            : new Date(0).toISOString(),
      });
    }
    return results.sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
  } catch {
    return [];
  }
};

export const upsertSavedSpace = (
  storage: StorageLike | undefined,
  input: ActiveSpaceDescriptor & { userDisplayName?: string | null }
): SavedSpaceRecord[] => {
  const existing = readSavedSpaces(storage);
  const nextEntry: SavedSpaceRecord = {
    ...input,
    userDisplayName: input.userDisplayName?.trim() || null,
    lastUsedAt: new Date().toISOString(),
  };
  const filtered = existing.filter((entry) => {
    if (entry.partitionHash === nextEntry.partitionHash) return false;
    // Upgrade a pending/local entry for the same server+space+enterprise once userId is known.
    if (
      entry.spaceKind === nextEntry.spaceKind &&
      entry.serverUrl === nextEntry.serverUrl &&
      entry.enterpriseId === nextEntry.enterpriseId &&
      (!entry.userId || entry.userId === nextEntry.userId)
    ) {
      return false;
    }
    return true;
  });
  const next = [nextEntry, ...filtered].slice(0, 20);
  try {
    storage?.setItem(SAVED_SPACES_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore restricted storage.
  }
  return next;
};

export const removeSavedSpaceRecord = (
  storage: StorageLike | undefined,
  partitionHash: string
): SavedSpaceRecord[] => {
  const next = readSavedSpaces(storage).filter((entry) => entry.partitionHash !== partitionHash);
  try {
    storage?.setItem(SAVED_SPACES_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // Ignore restricted storage.
  }
  return next;
};

const MIGRATED_SUBKEY = "legacy-personal-migrated-v1";

/**
 * One-time migration of legacy flat personal localStorage keys into the personal
 * space partition (`outcomego:sp:${partitionHash}:<subkey>`). Never touches global
 * device preferences (theme, locale, microphone, sidebar/inspector widths).
 */
export const migrateLegacyPersonalStorage = (
  storage: StorageLike | undefined,
  serverUrl: string,
  partitionHash: string
): void => {
  if (!storage) return;
  try {
    const markerKey = spaceStorageKey(partitionHash, MIGRATED_SUBKEY);
    if (storage.getItem(markerKey) === "1") return;
    const normalized = normalizeBaseUrl(serverUrl);
    const pairs: ReadonlyArray<readonly [legacyKey: string, subkey: string]> = [
      ["outcomego:auth-user", "auth-user"],
      ["outcomego:web-auth-token", "web-auth-token"],
      [`outcomego:selected-channel:${normalized}`, "selected-channel"],
      [`outcomego:sidebar-preferences:${normalized}`, "sidebar-preferences"],
      [`outcomego:onboarding-finished:${normalized}`, "onboarding-finished"],
    ];
    for (const [legacyKey, subkey] of pairs) {
      const targetKey = spaceStorageKey(partitionHash, subkey);
      if (storage.getItem(targetKey) === null) {
        const legacyValue = storage.getItem(legacyKey);
        if (legacyValue !== null) {
          storage.setItem(targetKey, legacyValue);
        }
      }
      if (legacyKey === "outcomego:auth-user" || legacyKey === "outcomego:web-auth-token") {
        storage.removeItem(legacyKey);
      }
    }
    storage.setItem(markerKey, "1");
  } catch {
    // Migration is best-effort when browser storage is restricted.
  }
};

export const readPartitionedStorageItem = (
  storage: StorageLike | undefined,
  partitionHash: string,
  subkey: string,
  legacyKey?: string,
  allowLegacyFallback = false
): string | null => {
  if (!storage) return null;
  try {
    const targetKey = spaceStorageKey(partitionHash, subkey);
    const value = storage.getItem(targetKey);
    if (value !== null) return value;
    if (allowLegacyFallback && legacyKey) {
      const legacy = storage.getItem(legacyKey);
      if (legacy !== null) {
        try {
          storage.setItem(targetKey, legacy);
        } catch {
          // Read succeeds even if migration write fails.
        }
        return legacy;
      }
    }
    return null;
  } catch {
    return null;
  }
};

export const writePartitionedStorageItem = (
  storage: StorageLike | undefined,
  partitionHash: string,
  subkey: string,
  value: string
): void => {
  if (!storage) return;
  try {
    storage.setItem(spaceStorageKey(partitionHash, subkey), value);
  } catch {
    // Ignore storage write failure.
  }
};

export const removePartitionedStorageItem = (
  storage: StorageLike | undefined,
  partitionHash: string,
  subkey: string,
  legacyKey?: string
): void => {
  if (!storage) return;
  try {
    storage.removeItem(spaceStorageKey(partitionHash, subkey));
    if (legacyKey) storage.removeItem(legacyKey);
  } catch {
    // Ignore storage removal failure.
  }
};
