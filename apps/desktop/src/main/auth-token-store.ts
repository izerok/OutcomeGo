import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const MAX_TOKEN_BYTES = 16 * 1024;
const MAX_SERVERS = 32;
const MAX_STORE_BYTES = MAX_TOKEN_BYTES * 64;
const PARTITION_HASH_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const FORBIDDEN_PARTITION_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const DEFAULT_PERSONAL_PARTITION = "personal";

/** Space partition metadata recorded beside a partitioned token. */
export interface AuthTokenPartitionMeta {
  spaceKind?: "personal" | "enterprise";
  serverUrl?: string;
  enterpriseId?: string | null;
  userId?: string | null;
}

export interface AuthTokenPartitionEntry extends AuthTokenPartitionMeta {
  token: string;
  updatedAt?: string;
}

export const normalizePartitionHash = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!PARTITION_HASH_PATTERN.test(trimmed) || FORBIDDEN_PARTITION_KEYS.has(trimmed)) return null;
  return trimmed;
};

const sanitizePartitionMeta = (meta?: AuthTokenPartitionMeta): AuthTokenPartitionMeta => {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return {};
  const next: AuthTokenPartitionMeta = {};
  if (meta.spaceKind === "personal" || meta.spaceKind === "enterprise") next.spaceKind = meta.spaceKind;
  if (typeof meta.serverUrl === "string" && meta.serverUrl.trim())
    next.serverUrl = meta.serverUrl.trim().slice(0, 2_048);
  if (meta.enterpriseId === null || (typeof meta.enterpriseId === "string" && meta.enterpriseId.trim()))
    next.enterpriseId = meta.enterpriseId ? meta.enterpriseId.trim().slice(0, 256) : null;
  if (meta.userId === null || (typeof meta.userId === "string" && meta.userId.trim()))
    next.userId = meta.userId ? meta.userId.trim().slice(0, 256) : null;
  return next;
};

export interface AuthTokenReadResult {
  token: string | null;
  persistence: "disk";
  backend: "file";
}

/** A server this device has signed in to. Tokens never leave the main process. */
export interface SavedServer {
  id: string;
  name: string;
  baseUrl: string;
  username: string;
  userId: string;
  mode: "required" | "disabled";
  token: string | null;
  lastUsedAt: number;
}

export type SavedServerView = Omit<SavedServer, "token"> & {
  hasToken: boolean;
  active: boolean;
};

export interface SavedServerMeta {
  baseUrl: string;
  username?: string;
  userId?: string;
  mode?: "required" | "disabled";
}

/**
 * One file, two views of the same sign-ins: saved servers (server switching)
 * and space partitions (per-space identity isolation). Both are version 2;
 * files written by either view alone parse into the other view's empty side.
 */
interface StoreState {
  version: 2;
  activeServerId: string | null;
  servers: SavedServer[];
  /** Token written without server metadata (pre-multi-server sign-in). */
  legacyToken: string | null;
  activePartitionKey: string | null;
  partitions: Record<string, AuthTokenPartitionEntry>;
}

const emptyState = (): StoreState => ({
  version: 2,
  activeServerId: null,
  servers: [],
  legacyToken: null,
  activePartitionKey: null,
  partitions: Object.create(null) as Record<string, AuthTokenPartitionEntry>,
});

const parsePartitions = (value: unknown): Record<string, AuthTokenPartitionEntry> => {
  const partitions = Object.create(null) as Record<string, AuthTokenPartitionEntry>;
  if (!value || typeof value !== "object" || Array.isArray(value)) return partitions;
  for (const [rawKey, rawEntry] of Object.entries(value as Record<string, unknown>)) {
    const key = normalizePartitionHash(rawKey);
    if (!key || !rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
    const entry = rawEntry as Record<string, unknown>;
    const token = normalizedToken(entry.token);
    if (!token) continue;
    partitions[key] = {
      token,
      ...sanitizePartitionMeta(entry as AuthTokenPartitionMeta),
      ...(typeof entry.updatedAt === "string" && entry.updatedAt.trim()
        ? { updatedAt: entry.updatedAt.trim() }
        : {}),
    };
  }
  return partitions;
};

const normalizedToken = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const token = value.trim();
  if (!token || Buffer.byteLength(token) > MAX_TOKEN_BYTES) return null;
  return token;
};

const text = (value: unknown, max = 512): string =>
  typeof value === "string" ? value.trim().slice(0, max) : "";

export const savedServerId = (baseUrl: string, userId: string): string =>
  `${baseUrl}\n${userId}`;

/**
 * Canonical saved-server base URL (scheme/host lowercased, default port and
 * trailing slashes dropped), or null when the value is not a usable
 * http(s) endpoint. Every store entry point runs meta through this before
 * computing an id, so spellings of one server dedupe to one entry.
 */
export const normalizeSavedServerBaseUrl = (value: unknown): string | null => {
  if (typeof value !== "string" || value.length > 8192) return null;
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    return null;
  }
  // Same canonical form as client-core's normalizeBaseUrl; kept local so the
  // token store stays dependency-free.
  return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, "")}`;
};

export const defaultServerName = (baseUrl: string): string => {
  try {
    return new URL(baseUrl).host || baseUrl;
  } catch {
    return baseUrl;
  }
};

const parseServer = (value: unknown): { server: SavedServer; rawId: string } | null => {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const baseUrl = normalizeSavedServerBaseUrl(raw.baseUrl);
  if (!baseUrl) return null;
  const mode = raw.mode === "disabled" ? "disabled" : "required";
  // Auth-disabled entries carry no account identity.
  const userId = mode === "disabled" ? "" : text(raw.userId);
  return {
    rawId: typeof raw.id === "string" ? raw.id : "",
    server: {
      id: savedServerId(baseUrl, userId),
      name: text(raw.name, 120) || defaultServerName(baseUrl),
      baseUrl,
      username: mode === "disabled" ? "" : text(raw.username),
      userId,
      mode,
      token: mode === "disabled" ? null : normalizedToken(raw.token),
      lastUsedAt: typeof raw.lastUsedAt === "number" ? raw.lastUsedAt : 0,
    },
  };
};

const parseState = (bytes: Buffer): StoreState => {
  if (bytes.byteLength > MAX_STORE_BYTES) return emptyState();
  try {
    const saved = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    if (saved?.version === 1) {
      // Pre-multi-server file: one token, server unknown until the renderer
      // tells us which base URL it belongs to (see listServers migration).
      const token = normalizedToken(saved.token);
      const state = { ...emptyState(), legacyToken: token };
      if (token) {
        state.activePartitionKey = DEFAULT_PERSONAL_PARTITION;
        state.partitions[DEFAULT_PERSONAL_PARTITION] = { token, spaceKind: "personal" };
      }
      return state;
    }
    if (saved?.version !== 2) return emptyState();
    const partitions = parsePartitions(saved.partitions);
    const activePartition = normalizePartitionHash(saved.activePartitionKey);
    // Normalizing on load can merge spellings of one server written before
    // canonicalization; keep the most recently used (token-bearing first).
    const byId = new Map<string, SavedServer>();
    const remappedIds = new Map<string, string>();
    if (Array.isArray(saved.servers)) {
      for (const parsed of saved.servers.map(parseServer)) {
        if (!parsed) continue;
        const { server, rawId } = parsed;
        if (rawId) remappedIds.set(rawId, server.id);
        const existing = byId.get(server.id);
        const wins =
          !existing ||
          (server.token !== null && existing.token === null) ||
          (Boolean(server.token) === Boolean(existing.token) &&
            server.lastUsedAt > existing.lastUsedAt);
        if (wins) byId.set(server.id, server);
      }
    }
    const servers = [...byId.values()]
      .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
      .slice(0, MAX_SERVERS);
    const savedActiveId =
      typeof saved.activeServerId === "string"
        ? (remappedIds.get(saved.activeServerId) ?? saved.activeServerId)
        : null;
    const activeServerId =
      savedActiveId && servers.some((server) => server.id === savedActiveId)
        ? savedActiveId
        : null;
    return {
      version: 2,
      activeServerId,
      servers,
      legacyToken: normalizedToken(saved.legacyToken),
      activePartitionKey: activePartition,
      partitions,
    };
  } catch {
    return emptyState();
  }
};

/**
 * Main-process session storage: saved servers and their tokens, unencrypted
 * with owner-only file permissions. `read/write/clear` keep their original
 * meaning for the active server; the list methods power server switching.
 */
export class DesktopAuthTokenStore {
  private state: StoreState | null = null;
  private operation: Promise<unknown> = Promise.resolve();
  private generation = 0;

  constructor(private readonly path: string) {}

  private run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.operation.catch(() => undefined).then(task);
    this.operation = next;
    return next;
  }

  private checkGeneration(generation: number): void {
    if (generation !== this.generation) throw new Error("Sign-in storage was cancelled. Please sign in again.");
  }

  private result(token: string | null): AuthTokenReadResult {
    return { token, persistence: "disk", backend: "file" };
  }

  private activeToken(state: StoreState): string | null {
    const active = state.servers.find((server) => server.id === state.activeServerId);
    if (active) return active.token;
    // No saved server is active: an explicitly selected partition is the
    // current sign-in (e.g. switching back to an enterprise space whose
    // saved-server mirror was never the active entry).
    const selected = state.activePartitionKey
      ? state.partitions[state.activePartitionKey]
      : undefined;
    if (selected) return selected.token;
    // A legacy token only stands in before any server is saved; once entries
    // exist it must never be sent as some other server's sign-in. The active
    // partition token is the same unattributed sign-in in the other view.
    if (state.servers.length > 0) return null;
    if (state.legacyToken) return state.legacyToken;
    const partition =
      state.partitions[state.activePartitionKey ?? DEFAULT_PERSONAL_PARTITION];
    return partition?.token ?? null;
  }

  private async load(): Promise<StoreState> {
    if (this.state) return this.state;
    let bytes: Buffer;
    try {
      bytes = await readFile(this.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.state = emptyState();
        return this.state;
      }
      throw new Error("Sign-in storage could not be read. Check file access and try again.");
    }
    // Malformed files and old encrypted bytes must never become bearer tokens.
    this.state = parseState(bytes);
    // A v1 file migrates to the v2 dual-view shape on first load, on disk.
    try {
      if ((JSON.parse(bytes.toString("utf8")) as { version?: unknown })?.version === 1) {
        await this.persist(this.state);
      }
    } catch {
      // Unparseable bytes already yielded the empty state above.
    }
    return this.state;
  }

  private async persist(state: StoreState): Promise<void> {
    if (state.servers.length === 0 && !state.legacyToken && Object.keys(state.partitions).length === 0) {
      await rm(this.path, { force: true });
      this.state = state;
      return;
    }
    const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      await writeFile(temporary, JSON.stringify(state), { flag: "wx", mode: 0o600 });
      await rename(temporary, this.path);
      this.state = state;
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  activeSpaceKind(): AuthTokenPartitionMeta["spaceKind"] {
    return this.state?.partitions[this.getActivePartitionSync()]?.spaceKind;
  }

  getActivePartitionSync(): string {
    return this.state?.activePartitionKey ?? DEFAULT_PERSONAL_PARTITION;
  }

  read(partitionHash?: string): Promise<AuthTokenReadResult> {
    const requested =
      partitionHash !== undefined ? normalizePartitionHash(partitionHash) : undefined;
    if (partitionHash !== undefined && !requested)
      return Promise.reject(new Error("Authentication partition key is invalid"));
    const generation = this.generation;
    return this.run(async () => {
      this.checkGeneration(generation);
      const state = await this.load();
      this.checkGeneration(generation);
      if (requested) return this.result(state.partitions[requested]?.token ?? null);
      return this.result(this.activeToken(state));
    });
  }

  /**
   * Writes a token in either view: `write(token, savedServerMeta)` for server
   * switching, `write(token, partitionHash, partitionMeta)` for space
   * partitions, or bare `write(token)` for the unattributed legacy sign-in.
   * A write that names a server in either view is mirrored into the other
   * view so the two never disagree about the current sign-in.
   */
  write(
    value: string,
    partitionHashOrMeta?: string | (SavedServerMeta & AuthTokenPartitionMeta),
    meta?: SavedServerMeta & AuthTokenPartitionMeta
  ): Promise<AuthTokenReadResult> {
    const token = normalizedToken(value);
    if (!token) return Promise.reject(new Error("Authentication token is invalid"));
    const partitionHash =
      typeof partitionHashOrMeta === "string"
        ? normalizePartitionHash(partitionHashOrMeta)
        : undefined;
    if (typeof partitionHashOrMeta === "string" && !partitionHash)
      return Promise.reject(new Error("Authentication partition key is invalid"));
    const combined: (SavedServerMeta & AuthTokenPartitionMeta) | undefined =
      typeof partitionHashOrMeta === "object" ? partitionHashOrMeta : meta;
    const generation = this.generation;
    return this.run(async () => {
      this.checkGeneration(generation);
      const state = structuredClone(await this.load());
      // A present-but-empty baseUrl must still reject in upsert below, so
      // key presence (not truthiness) decides the saved-server view.
      const hasBaseUrl =
        combined !== undefined &&
        "baseUrl" in (combined as unknown as Record<string, unknown>);
      const savedMeta: SavedServerMeta | undefined = hasBaseUrl
        ? combined
        : combined?.serverUrl
          ? {
              baseUrl: combined.serverUrl,
              username: undefined,
              userId: combined.userId ?? undefined,
              mode: "required",
            }
          : undefined;
      if (savedMeta) {
        // Meta present but invalid rejects in upsert rather than degrading
        // into an unattributed legacy token.
        const entry = this.upsert(state, savedMeta, token);
        state.activeServerId = entry.id;
        state.legacyToken = null;
      }
      if (partitionHash) {
        state.partitions[partitionHash] = {
          token,
          ...sanitizePartitionMeta(combined),
          updatedAt: new Date().toISOString(),
        };
        state.activePartitionKey = partitionHash;
      } else if (!savedMeta) {
        state.legacyToken = token;
        state.activeServerId = null;
        state.partitions[DEFAULT_PERSONAL_PARTITION] = {
          token,
          spaceKind: "personal",
          updatedAt: new Date().toISOString(),
        };
        state.activePartitionKey = DEFAULT_PERSONAL_PARTITION;
      } else {
        // Saved-server sign-in without a partition: refresh the active
        // partition only when it already describes this same server, so a
        // token never lands in another space's partition.
        const activeKey = state.activePartitionKey;
        const active = activeKey ? state.partitions[activeKey] : undefined;
        if (activeKey && active && (!active.serverUrl || active.serverUrl === savedMeta.baseUrl)) {
          state.partitions[activeKey] = {
            ...active,
            token,
            serverUrl: savedMeta.baseUrl,
            userId: savedMeta.userId ?? active.userId,
            updatedAt: new Date().toISOString(),
          };
        }
      }
      await this.persist(state);
      this.checkGeneration(generation);
      return this.result(token);
    });
  }

  setActivePartition(partitionHash: string | null): Promise<string | null> {
    const normalized = partitionHash === null ? null : normalizePartitionHash(partitionHash);
    if (partitionHash !== null && !normalized)
      return Promise.reject(new Error("Authentication partition key is invalid"));
    const generation = this.generation;
    return this.run(async () => {
      this.checkGeneration(generation);
      const state = structuredClone(await this.load());
      state.activePartitionKey = normalized;
      // Keep the saved-server pointer on the same sign-in: a bare read must
      // never return the previously active server's token for this space.
      const partition = normalized ? state.partitions[normalized] : undefined;
      if (partition) {
        const match = partition.serverUrl
          ? state.servers.find(
              (server) =>
                server.baseUrl === normalizeSavedServerBaseUrl(partition.serverUrl) &&
                (!partition.userId || server.userId === partition.userId)
            )
          : undefined;
        state.activeServerId = match?.id ?? null;
      }
      if (
        state.servers.length > 0 ||
        state.legacyToken ||
        Object.keys(state.partitions).length > 0
      ) {
        await this.persist(state);
      } else {
        this.state = state;
      }
      return state.activePartitionKey;
    });
  }

  listPartitions(): Promise<string[]> {
    return this.run(async () => Object.keys((await this.load()).partitions));
  }

  /** Records a server without a token (auth-disabled mode) and activates it. */
  rememberServer(meta: SavedServerMeta): Promise<SavedServerView[]> {
    const generation = this.generation;
    return this.run(async () => {
      this.checkGeneration(generation);
      const state = structuredClone(await this.load());
      const entry = this.upsert(state, meta, undefined);
      state.activeServerId = entry.id;
      // The unattributed legacy token must not follow the user to this server.
      state.legacyToken = null;
      await this.persist(state);
      return this.views(state);
    });
  }

  private upsert(state: StoreState, meta: SavedServerMeta, token: string | null | undefined): SavedServer {
    const baseUrl = normalizeSavedServerBaseUrl(meta.baseUrl);
    if (!baseUrl) throw new Error("Saved server URL is invalid.");
    const mode = meta.mode === "disabled" ? "disabled" : "required";
    // Auth-disabled entries carry no account identity from any previous server.
    const userId = mode === "disabled" ? "" : text(meta.userId);
    const id = savedServerId(baseUrl, userId);
    const existing = state.servers.find((server) => server.id === id);
    const entry: SavedServer = {
      id,
      // A name the user edited survives re-login.
      name: existing && existing.name !== defaultServerName(baseUrl)
        ? existing.name
        : defaultServerName(baseUrl),
      baseUrl,
      username: mode === "disabled" ? "" : text(meta.username) || existing?.username || "",
      userId,
      mode,
      token:
        mode === "disabled" ? null : token === undefined ? (existing?.token ?? null) : token,
      lastUsedAt: Date.now(),
    };
    state.servers = [entry, ...state.servers.filter((server) => server.id !== id)]
      .sort((a, b) => b.lastUsedAt - a.lastUsedAt)
      .slice(0, MAX_SERVERS);
    return entry;
  }

  private views(state: StoreState): SavedServerView[] {
    return state.servers.map(({ token, ...server }) => ({
      ...server,
      hasToken: token !== null,
      active: server.id === state.activeServerId,
    }));
  }

  /**
   * Lists saved servers. `current` lets the renderer migrate a legacy
   * single-token file: the token becomes the entry for the configured base.
   */
  listServers(current?: SavedServerMeta): Promise<SavedServerView[]> {
    const generation = this.generation;
    return this.run(async () => {
      this.checkGeneration(generation);
      const state = structuredClone(await this.load());
      // Migrate only a pre-multi-server file; with entries already saved, a
      // stray legacy token cannot be attributed to the configured base.
      if (
        state.legacyToken &&
        state.servers.length === 0 &&
        current?.baseUrl &&
        normalizeSavedServerBaseUrl(current.baseUrl)
      ) {
        const entry = this.upsert(state, current, state.legacyToken);
        state.activeServerId = entry.id;
        state.legacyToken = null;
        await this.persist(state);
      }
      return this.views(state);
    });
  }

  /** Makes a saved server active; its token becomes the session token. */
  activateServer(id: string): Promise<SavedServerView> {
    const generation = this.generation;
    return this.run(async () => {
      this.checkGeneration(generation);
      const state = structuredClone(await this.load());
      const entry = state.servers.find((server) => server.id === id);
      if (!entry) throw new Error("Saved server was not found.");
      entry.lastUsedAt = Date.now();
      state.servers.sort((a, b) => b.lastUsedAt - a.lastUsedAt);
      state.activeServerId = entry.id;
      state.legacyToken = null;
      // Mirror the switch into the partition view when a partition clearly
      // describes this same sign-in (same server, compatible user, and the
      // same token when several spaces share one hub).
      const candidates = Object.entries(state.partitions).filter(
        ([, partition]) =>
          partition.serverUrl &&
          normalizeSavedServerBaseUrl(partition.serverUrl) === entry.baseUrl &&
          (!partition.userId || partition.userId === entry.userId)
      );
      const sameToken = candidates.filter(([, partition]) => partition.token === entry.token);
      const chosen = sameToken.length === 1 ? sameToken[0] : candidates.length === 1 ? candidates[0] : undefined;
      if (chosen) state.activePartitionKey = chosen[0];
      await this.persist(state);
      return this.views(state).find((server) => server.id === id)!;
    });
  }

  /** Internal: the full entry including token, for main-process verification. */
  peekServer(id: string): Promise<SavedServer | null> {
    return this.run(async () => {
      const state = await this.load();
      const entry = state.servers.find((server) => server.id === id);
      return entry ? structuredClone(entry) : null;
    });
  }

  /** Drops a dead token but keeps the entry for prefilled re-login. */
  expireServer(id: string): Promise<SavedServerView[]> {
    return this.run(async () => {
      const state = structuredClone(await this.load());
      const entry = state.servers.find((server) => server.id === id);
      if (entry) entry.token = null;
      await this.persist(state);
      return this.views(state);
    });
  }

  renameServer(id: string, name: string): Promise<SavedServerView[]> {
    const generation = this.generation;
    return this.run(async () => {
      this.checkGeneration(generation);
      const state = structuredClone(await this.load());
      const entry = state.servers.find((server) => server.id === id);
      const trimmed = text(name, 120);
      if (entry && trimmed) entry.name = trimmed;
      await this.persist(state);
      return this.views(state);
    });
  }

  removeServer(id: string): Promise<SavedServerView[]> {
    const generation = this.generation;
    return this.run(async () => {
      this.checkGeneration(generation);
      const state = structuredClone(await this.load());
      state.servers = state.servers.filter((server) => server.id !== id);
      if (state.activeServerId === id) state.activeServerId = null;
      if (state.servers.length === 0) state.legacyToken = null;
      await this.persist(state);
      return this.views(state);
    });
  }

  /**
   * Sign-out / expiry. With a partition hash, only that partition's token is
   * dropped. Without one, the active sign-in is dropped in both views but
   * the saved entry stays listed for prefilled re-login; other servers and
   * partitions are untouched.
   */
  clear(partitionHash?: string): Promise<AuthTokenReadResult> {
    const requested =
      partitionHash !== undefined ? normalizePartitionHash(partitionHash) : undefined;
    if (partitionHash !== undefined && !requested)
      return Promise.reject(new Error("Authentication partition key is invalid"));
    this.generation += 1;
    return this.run(async () => {
      const state = structuredClone(await this.load());
      if (requested) {
        const partition = state.partitions[requested];
        delete state.partitions[requested];
        // The same sign-in in the saved-server view must not keep a live
        // token after its partition signed out.
        if (partition?.serverUrl) {
          const entry = state.servers.find(
            (server) =>
              server.baseUrl === normalizeSavedServerBaseUrl(partition.serverUrl) &&
              (!partition.userId || server.userId === partition.userId)
          );
          if (entry) {
            entry.token = null;
            if (state.activeServerId === entry.id) state.activeServerId = null;
          }
        }
        if (state.activePartitionKey === requested) state.activePartitionKey = null;
        if (requested === DEFAULT_PERSONAL_PARTITION && state.servers.length === 0)
          state.legacyToken = null;
      } else {
        state.legacyToken = null;
        const active = state.servers.find((server) => server.id === state.activeServerId);
        if (active) active.token = null;
        state.activeServerId = null;
        const activeKey = state.activePartitionKey ?? DEFAULT_PERSONAL_PARTITION;
        delete state.partitions[activeKey];
        if (state.activePartitionKey === activeKey) state.activePartitionKey = null;
      }
      // Surface deletion failures rather than claiming a session was removed.
      await this.persist(state);
      return this.result(null);
    });
  }
}
