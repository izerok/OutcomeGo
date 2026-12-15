import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type {
  ModelAccountHealthState,
  ModelAccountProfile,
  ModelCapabilitySlot,
} from "@outcomego/contracts";
import { ModelGatewayError } from "./inference-error";

export const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000;
export const DEFAULT_QUOTA_EXHAUSTED_COOLDOWN_MS = 30 * 60_000;

export interface ResolvedAccountSlotCredential {
  apiKey?: string;
  headers?: Record<string, string>;
  baseUrl?: string;
  authType: "api_key" | "oauth";
  source: "legacy_default" | "auth_file" | "env" | "file" | "inline";
}

export interface ResolveAccountCredentialOptions {
  agentDir?: string;
  authPath?: string;
  credentialsPath?: string;
  env?: NodeJS.ProcessEnv;
}

export interface AccountSlot extends ModelAccountProfile {
  /** Optional capability filter; empty or omitted means all capabilities supported by the provider. */
  capabilities?: readonly ModelCapabilitySlot[];
  /** Optional image-input capability hint for graphical/computerUse tasks. */
  supportsImageInput?: boolean;
  /** Optional credential reference or inline credential handle (personal space only). */
  credentialRef?: string;
}

export interface UpsertAccountSlotInput {
  profileId?: string;
  providerId: string;
  label?: string;
  authType: "api_key" | "oauth";
  priority?: number;
  enabled?: boolean;
  healthState?: ModelAccountHealthState;
  cooldownUntil?: string | null;
  capabilities?: readonly ModelCapabilitySlot[];
  supportsImageInput?: boolean;
  credentialRef?: string;
}

export interface SelectAccountSlotOptions {
  now?: number;
  capability?: ModelCapabilitySlot;
  requiresImageInput?: boolean;
  excludeProfileIds?: ReadonlySet<string> | readonly string[];
  predicate?: (slot: AccountSlot) => boolean;
}

export interface PersistedAccountPoolDocument {
  version: 1;
  providers: Record<string, AccountSlot[]>;
}

const normalizeProviderId = (providerId: string | undefined | null): string =>
  typeof providerId === "string" ? providerId.trim().toLowerCase() : "";

export const defaultLegacyProfileId = (providerId: string): string =>
  `default:${normalizeProviderId(providerId)}`;

const compareSlots = (left: AccountSlot, right: AccountSlot): number => {
  if (left.priority !== right.priority) return left.priority - right.priority;
  return left.profileId.localeCompare(right.profileId);
};

const isExpiredCooldown = (cooldownUntil: string | null, now: number): boolean => {
  if (!cooldownUntil) return false;
  const parsed = Date.parse(cooldownUntil);
  return Number.isFinite(parsed) && parsed <= now;
};

const isActiveCooldown = (cooldownUntil: string | null, now: number): boolean => {
  if (!cooldownUntil) return false;
  const parsed = Date.parse(cooldownUntil);
  return Number.isFinite(parsed) && parsed > now;
};

/**
 * Personal-space multi-account slot pool with priority ordering, capability matching,
 * health state tracking, and cooldown-based recovery probing.
 *
 * Legacy single-account provider entries map transparently to a `priority = 0` default slot.
 */
export class AccountPool {
  private readonly slotsByProvider = new Map<string, Map<string, AccountSlot>>();

  constructor(initialSlots: readonly AccountSlot[] = []) {
    for (const slot of initialSlots) {
      this.upsertSlot(slot);
    }
  }

  /** Creates an AccountPool from legacy single-account auth.json credentials (`priority = 0`). */
  static fromLegacyAuthDocument(authDocument: Record<string, unknown>): AccountPool {
    const pool = new AccountPool();
    for (const [rawProviderId, value] of Object.entries(authDocument)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      const record = value as Record<string, unknown>;
      const authType: "api_key" | "oauth" =
        record.type === "oauth" || typeof record.refresh === "string" ? "oauth" : "api_key";
      pool.ensureDefaultSlot(rawProviderId, authType);
    }
    return pool;
  }

  /** Registers a backward-compatible default slot (`priority = 0`) if the provider has none. */
  ensureDefaultSlot(
    providerId: string,
    authType: "api_key" | "oauth",
    options: {
      label?: string;
      capabilities?: readonly ModelCapabilitySlot[];
      supportsImageInput?: boolean;
      credentialRef?: string;
    } = {}
  ): AccountSlot {
    const normalized = normalizeProviderId(providerId);
    const existing = this.listSlots(normalized);
    if (existing.length > 0) return existing[0]!;
    return this.upsertSlot({
      profileId: defaultLegacyProfileId(normalized),
      providerId: normalized,
      label: options.label ?? "Default",
      authType,
      priority: 0,
      enabled: true,
      healthState: "healthy",
      cooldownUntil: null,
      ...(options.capabilities ? { capabilities: [...options.capabilities] } : {}),
      ...(options.supportsImageInput !== undefined
        ? { supportsImageInput: options.supportsImageInput }
        : {}),
      ...(options.credentialRef ? { credentialRef: options.credentialRef } : {}),
    });
  }

  upsertSlot(input: UpsertAccountSlotInput): AccountSlot {
    const providerId = normalizeProviderId(input.providerId);
    if (!providerId) throw new Error("AccountPool slot requires a non-empty providerId");
    const slots = this.slotsByProvider.get(providerId) ?? new Map<string, AccountSlot>();
    const profileId = input.profileId?.trim() || defaultLegacyProfileId(providerId);
    const existing = slots.get(profileId);
    const priority =
      typeof input.priority === "number" && Number.isFinite(input.priority)
        ? Math.trunc(input.priority)
        : existing?.priority ?? 0;

    const slot: AccountSlot = {
      profileId,
      providerId,
      label: input.label?.trim() || existing?.label || "Default",
      authType: input.authType,
      priority,
      enabled: input.enabled ?? existing?.enabled ?? true,
      healthState: input.healthState ?? existing?.healthState ?? "healthy",
      cooldownUntil:
        input.cooldownUntil !== undefined ? input.cooldownUntil : existing?.cooldownUntil ?? null,
      ...(input.capabilities !== undefined
        ? { capabilities: [...input.capabilities] }
        : existing?.capabilities
          ? { capabilities: [...existing.capabilities] }
          : {}),
      ...(input.supportsImageInput !== undefined
        ? { supportsImageInput: input.supportsImageInput }
        : existing?.supportsImageInput !== undefined
          ? { supportsImageInput: existing.supportsImageInput }
          : {}),
      ...(input.credentialRef !== undefined
        ? { credentialRef: input.credentialRef }
        : existing?.credentialRef !== undefined
          ? { credentialRef: existing.credentialRef }
          : {}),
    };
    slots.set(profileId, slot);
    this.slotsByProvider.set(providerId, slots);
    return { ...slot };
  }

  removeSlot(providerId: string, profileId: string): boolean {
    const normalized = normalizeProviderId(providerId);
    const slots = this.slotsByProvider.get(normalized);
    if (!slots) return false;
    const deleted = slots.delete(profileId);
    if (slots.size === 0) this.slotsByProvider.delete(normalized);
    return deleted;
  }

  /** Reorders slot priorities for a provider (ascending: 0, 1, 2, ...). */
  reorderSlots(providerId: string, orderedProfileIds: readonly string[]): AccountSlot[] {
    const normalized = normalizeProviderId(providerId);
    const slots = this.slotsByProvider.get(normalized);
    if (!slots) return [];
    let nextPriority = 0;
    const seen = new Set<string>();
    for (const profileId of orderedProfileIds) {
      const slot = slots.get(profileId);
      if (!slot || seen.has(profileId)) continue;
      slot.priority = nextPriority++;
      seen.add(profileId);
    }
    for (const slot of [...slots.values()].sort(compareSlots)) {
      if (seen.has(slot.profileId)) continue;
      slot.priority = nextPriority++;
    }
    return this.listSlots(normalized);
  }

  getSlot(providerId: string, profileId: string, now = Date.now()): AccountSlot | null {
    const normalized = normalizeProviderId(providerId);
    const slot = this.slotsByProvider.get(normalized)?.get(profileId);
    if (!slot) return null;
    this.recoverIfCooldownElapsed(slot, now);
    return { ...slot };
  }

  listSlots(providerId?: string, now = Date.now()): AccountSlot[] {
    if (providerId !== undefined) {
      const normalized = normalizeProviderId(providerId);
      const slots = this.slotsByProvider.get(normalized);
      if (!slots) return [];
      const list = [...slots.values()];
      for (const slot of list) this.recoverIfCooldownElapsed(slot, now);
      return list.sort(compareSlots).map((slot) => ({ ...slot }));
    }
    const all: AccountSlot[] = [];
    for (const slots of this.slotsByProvider.values()) {
      for (const slot of slots.values()) {
        this.recoverIfCooldownElapsed(slot, now);
        all.push({ ...slot });
      }
    }
    return all.sort((left, right) => {
      const providerCmp = left.providerId.localeCompare(right.providerId);
      return providerCmp !== 0 ? providerCmp : compareSlots(left, right);
    });
  }

  /**
   * Selects the highest-priority enabled, healthy, capability-matching slot for `providerId`.
   * Slots whose cooldown window has elapsed automatically transition back to `healthy` for probing.
   */
  selectSlot(providerId: string, options: SelectAccountSlotOptions = {}): AccountSlot | null {
    const now = options.now ?? Date.now();
    const normalized = normalizeProviderId(providerId);
    const slots = this.slotsByProvider.get(normalized);
    if (!slots || slots.size === 0) return null;

    const excluded =
      options.excludeProfileIds instanceof Set
        ? options.excludeProfileIds
        : new Set(options.excludeProfileIds ?? []);

    const ordered = [...slots.values()].sort(compareSlots);
    for (const slot of ordered) {
      this.recoverIfCooldownElapsed(slot, now);
      if (!slot.enabled) continue;
      if (excluded.has(slot.profileId)) continue;
      if (slot.healthState === "auth_invalid") continue;
      if (slot.healthState !== "healthy") continue;
      if (isActiveCooldown(slot.cooldownUntil, now)) continue;
      if (
        options.capability &&
        slot.capabilities &&
        slot.capabilities.length > 0 &&
        !slot.capabilities.includes(options.capability)
      ) {
        continue;
      }
      if (options.requiresImageInput && slot.supportsImageInput === false) {
        continue;
      }
      if (options.predicate && !options.predicate(slot)) {
        continue;
      }
      return { ...slot };
    }
    return null;
  }

  /** Marks a slot as temporarily rate-limited (HTTP 429) without marking quota exhausted. */
  markRateLimited(
    providerId: string,
    profileId: string,
    cooldownMs = DEFAULT_RATE_LIMIT_COOLDOWN_MS,
    now = Date.now()
  ): AccountSlot | null {
    return this.updateHealth(providerId, profileId, "rate_limited", Math.max(1, cooldownMs), now);
  }

  /** Marks a slot as quota-exhausted (HTTP 402 / insufficient_quota) with a cooldown window. */
  markQuotaExhausted(
    providerId: string,
    profileId: string,
    cooldownMs = DEFAULT_QUOTA_EXHAUSTED_COOLDOWN_MS,
    now = Date.now()
  ): AccountSlot | null {
    return this.updateHealth(
      providerId,
      profileId,
      "quota_exhausted",
      Math.max(1, cooldownMs),
      now
    );
  }

  /** Marks a slot's credentials invalid (HTTP 401/403). Remains disabled until re-authenticated. */
  markAuthInvalid(providerId: string, profileId: string): AccountSlot | null {
    return this.updateHealth(providerId, profileId, "auth_invalid", null, Date.now());
  }

  /** Resets a slot back to healthy (e.g. after successful probe or re-authentication). */
  markHealthy(providerId: string, profileId: string): AccountSlot | null {
    return this.updateHealth(providerId, profileId, "healthy", null, Date.now());
  }

  /**
   * Records a failure on the current slot and immediately returns the next healthy matching slot
   * for automatic failover, or `null` if no healthy slot remains.
   */
  failover(
    providerId: string,
    failedProfileId: string,
    reason: "rate_limited" | "quota_exhausted" | "auth_invalid",
    options: SelectAccountSlotOptions & { cooldownMs?: number } = {}
  ): AccountSlot | null {
    const now = options.now ?? Date.now();
    if (reason === "rate_limited") {
      this.markRateLimited(
        providerId,
        failedProfileId,
        options.cooldownMs ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS,
        now
      );
    } else if (reason === "quota_exhausted") {
      this.markQuotaExhausted(
        providerId,
        failedProfileId,
        options.cooldownMs ?? DEFAULT_QUOTA_EXHAUSTED_COOLDOWN_MS,
        now
      );
    } else {
      this.markAuthInvalid(providerId, failedProfileId);
    }

    const excluded = new Set(options.excludeProfileIds ?? []);
    excluded.add(failedProfileId);
    return this.selectSlot(providerId, { ...options, now, excludeProfileIds: excluded });
  }

  toJSON(): PersistedAccountPoolDocument {
    const providers: Record<string, AccountSlot[]> = {};
    for (const [providerId, slots] of this.slotsByProvider.entries()) {
      providers[providerId] = [...slots.values()].sort(compareSlots).map((slot) => ({ ...slot }));
    }
    return { version: 1, providers };
  }

  async saveToFile(filePath: string): Promise<void> {
    const resolved = resolve(filePath);
    await mkdir(dirname(resolved), { recursive: true, mode: 0o700 });
    const temporary = `${resolved}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(this.toJSON(), null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, resolved);
  }

  static async loadFromFile(
    filePath: string,
    legacyAuthPath?: string
  ): Promise<AccountPool> {
    const pool = new AccountPool();
    try {
      const raw = JSON.parse(await readFile(filePath, "utf8")) as Partial<PersistedAccountPoolDocument>;
      if (raw?.providers && typeof raw.providers === "object") {
        for (const slots of Object.values(raw.providers)) {
          if (!Array.isArray(slots)) continue;
          for (const slot of slots) {
            if (
              slot &&
              typeof slot === "object" &&
              typeof slot.providerId === "string" &&
              (slot.authType === "api_key" || slot.authType === "oauth")
            ) {
              pool.upsertSlot(slot);
            }
          }
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }

    if (legacyAuthPath) {
      try {
        const legacy = JSON.parse(await readFile(legacyAuthPath, "utf8")) as unknown;
        if (legacy && typeof legacy === "object" && !Array.isArray(legacy)) {
          for (const [providerId, credential] of Object.entries(legacy as Record<string, unknown>)) {
            if (!credential || typeof credential !== "object" || Array.isArray(credential)) continue;
            const record = credential as Record<string, unknown>;
            const authType: "api_key" | "oauth" =
              record.type === "oauth" || typeof record.refresh === "string" ? "oauth" : "api_key";
            pool.ensureDefaultSlot(providerId, authType);
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }
    }
    return pool;
  }

  /**
   * Loads persisted personal-space slots (and legacy single-account `auth.json` fallback slots)
   * into this pool instance while preserving any in-memory cooldown/health states on existing slots.
   */
  async mergeFromFile(filePath: string, legacyAuthPath?: string): Promise<void> {
    const loaded = await AccountPool.loadFromFile(filePath, legacyAuthPath);
    for (const slot of loaded.listSlots()) {
      const normalizedProvider = normalizeProviderId(slot.providerId);
      const existing = this.slotsByProvider.get(normalizedProvider)?.get(slot.profileId);
      if (existing) {
        this.upsertSlot({
          ...slot,
          healthState: existing.healthState,
          cooldownUntil: existing.cooldownUntil,
        });
      } else {
        this.upsertSlot(slot);
      }
    }
  }

  private updateHealth(
    providerId: string,
    profileId: string,
    healthState: ModelAccountHealthState,
    cooldownMs: number | null,
    now: number
  ): AccountSlot | null {
    const normalized = normalizeProviderId(providerId);
    const slot = this.slotsByProvider.get(normalized)?.get(profileId);
    if (!slot) return null;
    slot.healthState = healthState;
    slot.cooldownUntil = cooldownMs !== null ? new Date(now + cooldownMs).toISOString() : null;
    return { ...slot };
  }

  private recoverIfCooldownElapsed(slot: AccountSlot, now: number): void {
    if (
      (slot.healthState === "rate_limited" || slot.healthState === "quota_exhausted") &&
      isExpiredCooldown(slot.cooldownUntil, now)
    ) {
      slot.healthState = "healthy";
      slot.cooldownUntil = null;
    }
  }
}

const extractCredentialRecord = (
  value: unknown,
  fallbackAuthType: "api_key" | "oauth"
): Omit<ResolvedAccountSlotCredential, "source"> | null => {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? { apiKey: trimmed, authType: fallbackAuthType } : null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const rawKey =
    (typeof record.apiKey === "string" && record.apiKey.trim()) ||
    (typeof record.key === "string" && record.key.trim()) ||
    (typeof record.access === "string" && record.access.trim()) ||
    (typeof record.accessToken === "string" && record.accessToken.trim()) ||
    (typeof record.token === "string" && record.token.trim()) ||
    "";
  const headers: Record<string, string> = {};
  if (record.headers && typeof record.headers === "object" && !Array.isArray(record.headers)) {
    for (const [k, v] of Object.entries(record.headers as Record<string, unknown>)) {
      if (typeof v === "string") headers[k] = v;
    }
  }
  const baseUrl =
    typeof record.baseUrl === "string" && record.baseUrl.trim() ? record.baseUrl.trim() : undefined;
  const authType: "api_key" | "oauth" =
    record.type === "oauth" || typeof record.refresh === "string" || typeof record.access === "string"
      ? "oauth"
      : fallbackAuthType;
  if (!rawKey && Object.keys(headers).length === 0) return null;
  return {
    ...(rawKey ? { apiKey: rawKey } : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    authType,
  };
};

const readJsonRecordOptional = async (filePath: string): Promise<Record<string, unknown> | null> => {
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
};

const lookupInAuthFiles = async (
  key: string,
  options: ResolveAccountCredentialOptions
): Promise<unknown> => {
  const candidates: string[] = [];
  if (options.credentialsPath) candidates.push(options.credentialsPath);
  else if (options.agentDir) candidates.push(join(options.agentDir, "account-credentials.json"));
  if (options.authPath) candidates.push(options.authPath);
  else if (options.agentDir) candidates.push(join(options.agentDir, "auth.json"));

  for (const path of candidates) {
    const doc = await readJsonRecordOptional(path);
    if (doc && Object.prototype.hasOwnProperty.call(doc, key)) {
      return doc[key];
    }
  }
  return undefined;
};

/**
 * Resolves a personal-space `AccountSlot`'s `credentialRef` into concrete execution credentials.
 *
 * Supported `credentialRef` schemes:
 * - Omitted / `"default"` / `"legacy"` / `"auth:default"`: uses the legacy provider auth in `ModelRuntime`.
 * - `"env:<VAR>"`: reads personal environment variable `<VAR>`.
 * - `"auth:<key>"`: looks up `<key>` in `account-credentials.json` or `auth.json`.
 * - `"file:<path>"`: reads JSON credential or raw token from `<path>` (resolved under `agentDir` if relative).
 * - `"inline:<token>"` / `"api_key:<token>"` / `"oauth:<token>"`: uses the literal credential value.
 * - Bare string: looks up in `account-credentials.json` / `auth.json` first, else uses as literal key.
 */
export async function resolveAccountSlotCredential(
  slot: AccountSlot | null | undefined,
  options: ResolveAccountCredentialOptions = {}
): Promise<ResolvedAccountSlotCredential | null> {
  if (!slot) return null;
  const ref = slot.credentialRef?.trim() ?? "";
  if (!ref || ref === "default" || ref === "legacy" || ref === "auth:default") {
    return {
      authType: slot.authType,
      source: "legacy_default",
    };
  }

  if (ref.startsWith("env:")) {
    const envName = ref.slice("env:".length).trim();
    const envValue = envName ? (options.env ?? process.env)[envName]?.trim() : "";
    if (!envValue) {
      throw new ModelGatewayError(
        "auth_invalid",
        `Account slot "${slot.profileId}" environment credential "${envName || "(empty)"}" is missing.`,
        { status: 401 }
      );
    }
    return {
      apiKey: envValue,
      authType: slot.authType,
      source: "env",
    };
  }

  if (ref.startsWith("file:")) {
    const rawPath = ref.slice("file:".length).trim();
    if (!rawPath) {
      throw new ModelGatewayError(
        "auth_invalid",
        `Account slot "${slot.profileId}" file credential reference is empty.`,
        { status: 401 }
      );
    }
    const targetPath = isAbsolute(rawPath)
      ? rawPath
      : resolve(options.agentDir ?? process.cwd(), rawPath);
    let rawContent: string;
    try {
      rawContent = (await readFile(targetPath, "utf8")).trim();
    } catch {
      throw new ModelGatewayError(
        "auth_invalid",
        `Account slot "${slot.profileId}" credential file could not be read.`,
        { status: 401 }
      );
    }
    let parsed: unknown = rawContent;
    if (rawContent.startsWith("{")) {
      try {
        parsed = JSON.parse(rawContent);
      } catch {
        parsed = rawContent;
      }
    }
    const extracted = extractCredentialRecord(parsed, slot.authType);
    if (!extracted) {
      throw new ModelGatewayError(
        "auth_invalid",
        `Account slot "${slot.profileId}" credential file contains no valid credential.`,
        { status: 401 }
      );
    }
    return { ...extracted, source: "file" };
  }

  if (ref.startsWith("auth:")) {
    const key = ref.slice("auth:".length).trim();
    const entry = key ? await lookupInAuthFiles(key, options) : undefined;
    const extracted = extractCredentialRecord(entry, slot.authType);
    if (!extracted) {
      throw new ModelGatewayError(
        "auth_invalid",
        `Account slot "${slot.profileId}" auth reference "${key}" was not found.`,
        { status: 401 }
      );
    }
    return { ...extracted, source: "auth_file" };
  }

  for (const prefix of ["inline:", "api_key:", "oauth:"] as const) {
    if (ref.startsWith(prefix)) {
      const token = ref.slice(prefix.length).trim();
      if (!token) {
        throw new ModelGatewayError(
          "auth_invalid",
          `Account slot "${slot.profileId}" inline credential is empty.`,
          { status: 401 }
        );
      }
      return {
        apiKey: token,
        authType: prefix === "oauth:" ? "oauth" : slot.authType,
        source: "inline",
      };
    }
  }

  const storedEntry = await lookupInAuthFiles(ref, options);
  if (storedEntry !== undefined) {
    const extracted = extractCredentialRecord(storedEntry, slot.authType);
    if (!extracted) {
      throw new ModelGatewayError(
        "auth_invalid",
        `Account slot "${slot.profileId}" stored credential "${ref}" is invalid.`,
        { status: 401 }
      );
    }
    return { ...extracted, source: "auth_file" };
  }

  return {
    apiKey: ref,
    authType: slot.authType,
    source: "inline",
  };
}
