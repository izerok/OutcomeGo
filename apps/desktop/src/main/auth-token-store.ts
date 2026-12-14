import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const MAX_TOKEN_BYTES = 16 * 1024;
const MAX_SERVERS = 32;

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

interface StoreState {
  version: 2;
  activeServerId: string | null;
  servers: SavedServer[];
  /** Token written without server metadata (pre-multi-server sign-in). */
  legacyToken: string | null;
}

const emptyState = (): StoreState => ({
  version: 2,
  activeServerId: null,
  servers: [],
  legacyToken: null,
});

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

export const defaultServerName = (baseUrl: string): string => {
  try {
    return new URL(baseUrl).host || baseUrl;
  } catch {
    return baseUrl;
  }
};

const parseServer = (value: unknown): SavedServer | null => {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const baseUrl = text(raw.baseUrl, 8192);
  if (!baseUrl) return null;
  const userId = text(raw.userId);
  return {
    id: savedServerId(baseUrl, userId),
    name: text(raw.name, 120) || defaultServerName(baseUrl),
    baseUrl,
    username: text(raw.username),
    userId,
    mode: raw.mode === "disabled" ? "disabled" : "required",
    token: normalizedToken(raw.token),
    lastUsedAt: typeof raw.lastUsedAt === "number" ? raw.lastUsedAt : 0,
  };
};

const parseState = (bytes: Buffer): StoreState => {
  if (bytes.byteLength > MAX_TOKEN_BYTES * (MAX_SERVERS + 1)) return emptyState();
  try {
    const saved = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    if (saved?.version === 1) {
      // Pre-multi-server file: one token, server unknown until the renderer
      // tells us which base URL it belongs to (see listServers migration).
      return { ...emptyState(), legacyToken: normalizedToken(saved.token) };
    }
    if (saved?.version !== 2 || !Array.isArray(saved.servers)) return emptyState();
    const servers = saved.servers
      .map(parseServer)
      .filter((server): server is SavedServer => server !== null)
      .slice(0, MAX_SERVERS);
    const activeServerId =
      typeof saved.activeServerId === "string" &&
      servers.some((server) => server.id === saved.activeServerId)
        ? saved.activeServerId
        : null;
    return {
      version: 2,
      activeServerId,
      servers,
      legacyToken: normalizedToken(saved.legacyToken),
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
    return active?.token ?? state.legacyToken;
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
    return this.state;
  }

  private async persist(state: StoreState): Promise<void> {
    if (state.servers.length === 0 && !state.legacyToken) {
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

  read(): Promise<AuthTokenReadResult> {
    const generation = this.generation;
    return this.run(async () => {
      this.checkGeneration(generation);
      const state = await this.load();
      this.checkGeneration(generation);
      return this.result(this.activeToken(state));
    });
  }

  write(value: string, meta?: SavedServerMeta): Promise<AuthTokenReadResult> {
    const token = normalizedToken(value);
    if (!token) return Promise.reject(new Error("Authentication token is invalid"));
    const generation = this.generation;
    return this.run(async () => {
      this.checkGeneration(generation);
      const state = structuredClone(await this.load());
      if (meta?.baseUrl) {
        const entry = this.upsert(state, meta, token);
        state.activeServerId = entry.id;
        state.legacyToken = null;
      } else {
        state.legacyToken = token;
        state.activeServerId = null;
      }
      await this.persist(state);
      this.checkGeneration(generation);
      return this.result(token);
    });
  }

  /** Records a server without a token (auth-disabled mode) and activates it. */
  rememberServer(meta: SavedServerMeta): Promise<SavedServerView[]> {
    const generation = this.generation;
    return this.run(async () => {
      this.checkGeneration(generation);
      const state = structuredClone(await this.load());
      const entry = this.upsert(state, meta, undefined);
      state.activeServerId = entry.id;
      await this.persist(state);
      return this.views(state);
    });
  }

  private upsert(state: StoreState, meta: SavedServerMeta, token: string | null | undefined): SavedServer {
    const baseUrl = text(meta.baseUrl, 8192);
    const userId = text(meta.userId);
    const id = savedServerId(baseUrl, userId);
    const existing = state.servers.find((server) => server.id === id);
    const entry: SavedServer = {
      id,
      // A name the user edited survives re-login.
      name: existing && existing.name !== defaultServerName(baseUrl)
        ? existing.name
        : defaultServerName(baseUrl),
      baseUrl,
      username: text(meta.username) || existing?.username || "",
      userId,
      mode: meta.mode === "disabled" ? "disabled" : "required",
      token: token === undefined ? (existing?.token ?? null) : token,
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
      if (state.legacyToken && current?.baseUrl) {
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
      await this.persist(state);
      return this.views(state);
    });
  }

  /**
   * Sign-out / expiry: drop the active token but keep the saved entry so the
   * server stays listed for prefilled re-login. Other servers are untouched.
   */
  clear(): Promise<AuthTokenReadResult> {
    this.generation += 1;
    return this.run(async () => {
      const state = structuredClone(await this.load());
      state.legacyToken = null;
      const active = state.servers.find((server) => server.id === state.activeServerId);
      if (active) active.token = null;
      state.activeServerId = null;
      // Surface deletion failures rather than claiming a session was removed.
      await this.persist(state);
      return this.result(null);
    });
  }
}
