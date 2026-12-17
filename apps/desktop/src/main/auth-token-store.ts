import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const MAX_TOKEN_BYTES = 16 * 1024;
const MAX_STORE_BYTES = MAX_TOKEN_BYTES * 64;
const PARTITION_HASH_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const FORBIDDEN_PARTITION_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const DEFAULT_PERSONAL_PARTITION = "personal";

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

interface AuthTokenStoreStateV2 {
  version: 2;
  activePartitionKey: string | null;
  partitions: Record<string, AuthTokenPartitionEntry>;
}

export interface AuthTokenReadResult {
  token: string | null;
  persistence: "disk";
  backend: "file";
}

const normalizedToken = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const token = value.trim();
  if (!token || Buffer.byteLength(token) > MAX_TOKEN_BYTES) return null;
  return token;
};

export const normalizePartitionHash = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!PARTITION_HASH_PATTERN.test(trimmed) || FORBIDDEN_PARTITION_KEYS.has(trimmed)) return null;
  return trimmed;
};

const sanitizeMeta = (meta?: AuthTokenPartitionMeta): AuthTokenPartitionMeta => {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return {};
  const next: AuthTokenPartitionMeta = {};
  if (meta.spaceKind === "personal" || meta.spaceKind === "enterprise") {
    next.spaceKind = meta.spaceKind;
  }
  if (typeof meta.serverUrl === "string" && meta.serverUrl.trim()) {
    next.serverUrl = meta.serverUrl.trim().slice(0, 2_048);
  }
  if (meta.enterpriseId === null || (typeof meta.enterpriseId === "string" && meta.enterpriseId.trim())) {
    next.enterpriseId = meta.enterpriseId ? meta.enterpriseId.trim().slice(0, 256) : null;
  }
  if (meta.userId === null || (typeof meta.userId === "string" && meta.userId.trim())) {
    next.userId = meta.userId ? meta.userId.trim().slice(0, 256) : null;
  }
  return next;
};

const emptyState = (): AuthTokenStoreStateV2 => ({
  version: 2,
  activePartitionKey: null,
  partitions: Object.create(null) as Record<string, AuthTokenPartitionEntry>,
});

const parseStoredState = (
  raw: unknown
): { state: AuthTokenStoreStateV2; migratedFromV1: boolean } => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { state: emptyState(), migratedFromV1: false };
  }
  const candidate = raw as Record<string, unknown>;
  if (candidate.version === 1) {
    const token = normalizedToken(candidate.token);
    if (!token) return { state: emptyState(), migratedFromV1: false };
    const state = emptyState();
    state.activePartitionKey = DEFAULT_PERSONAL_PARTITION;
    state.partitions[DEFAULT_PERSONAL_PARTITION] = {
      token,
      spaceKind: "personal",
    };
    return { state, migratedFromV1: true };
  }
  if (
    candidate.version === 2 &&
    candidate.partitions &&
    typeof candidate.partitions === "object" &&
    !Array.isArray(candidate.partitions)
  ) {
    const state = emptyState();
    for (const [rawKey, rawEntry] of Object.entries(
      candidate.partitions as Record<string, unknown>
    )) {
      const key = normalizePartitionHash(rawKey);
      if (!key || !rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
      const entry = rawEntry as Record<string, unknown>;
      const token = normalizedToken(entry.token);
      if (!token) continue;
      state.partitions[key] = {
        token,
        ...sanitizeMeta(entry as AuthTokenPartitionMeta),
        ...(typeof entry.updatedAt === "string" && entry.updatedAt.trim()
          ? { updatedAt: entry.updatedAt.trim() }
          : {}),
      };
    }
    const active = normalizePartitionHash(candidate.activePartitionKey);
    state.activePartitionKey = active && state.partitions[active] ? active : active;
    return { state, migratedFromV1: false };
  }
  return { state: emptyState(), migratedFromV1: false };
};

/** Main-process multi-partition session storage with owner-only file permissions. */
export class DesktopAuthTokenStore {
  private loaded = false;
  private state: AuthTokenStoreStateV2 = emptyState();
  private operation: Promise<unknown> = Promise.resolve();
  private generation = 0;

  constructor(private readonly path: string) {}

  private run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.operation.catch(() => undefined).then(task);
    this.operation = next;
    return next;
  }

  private checkGeneration(generation: number): void {
    if (generation !== this.generation) {
      throw new Error("Sign-in storage was cancelled. Please sign in again.");
    }
  }

  private result(token: string | null): AuthTokenReadResult {
    return { token, persistence: "disk", backend: "file" };
  }

  private async persistState(state: AuthTokenStoreStateV2, generation?: number): Promise<void> {
    const partitionKeys = Object.keys(state.partitions);
    if (partitionKeys.length === 0) {
      await rm(this.path, { force: true });
      return;
    }
    const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
    const serialized = JSON.stringify({
      version: 2,
      activePartitionKey: state.activePartitionKey,
      partitions: Object.fromEntries(partitionKeys.map((key) => [key, state.partitions[key]])),
    });
    try {
      await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
      await writeFile(temporary, serialized, { flag: "wx", mode: 0o600 });
      if (generation !== undefined) this.checkGeneration(generation);
      await rename(temporary, this.path);
      if (generation !== undefined) this.checkGeneration(generation);
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  private async ensureLoaded(generation?: number): Promise<void> {
    if (this.loaded) return;
    let bytes: Buffer;
    try {
      bytes = await readFile(this.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.state = emptyState();
        this.loaded = true;
        return;
      }
      throw new Error("Sign-in storage could not be read. Check file access and try again.");
    }
    if (generation !== undefined) this.checkGeneration(generation);
    // Malformed files and old encrypted bytes must never become bearer tokens.
    if (bytes.byteLength > MAX_STORE_BYTES) {
      this.state = emptyState();
      this.loaded = true;
      return;
    }
    try {
      const parsed = parseStoredState(JSON.parse(bytes.toString("utf8")));
      this.state = parsed.state;
      this.loaded = true;
      if (parsed.migratedFromV1) {
        await this.persistState(this.state, generation).catch(() => undefined);
      }
    } catch {
      this.state = emptyState();
      this.loaded = true;
    }
  }

  activeSpaceKind(): AuthTokenPartitionMeta["spaceKind"] {
    return this.state.partitions[this.getActivePartitionSync()]?.spaceKind;
  }

  getActivePartitionSync(): string {
    return this.state.activePartitionKey ?? DEFAULT_PERSONAL_PARTITION;
  }

  read(partitionHash?: string): Promise<AuthTokenReadResult> {
    const requestedPartition =
      partitionHash !== undefined ? normalizePartitionHash(partitionHash) : undefined;
    if (partitionHash !== undefined && !requestedPartition) {
      return Promise.reject(new Error("Authentication partition key is invalid"));
    }
    const generation = this.generation;
    return this.run(async () => {
      this.checkGeneration(generation);
      await this.ensureLoaded(generation);
      this.checkGeneration(generation);
      const target =
        requestedPartition ?? this.state.activePartitionKey ?? DEFAULT_PERSONAL_PARTITION;
      const entry = this.state.partitions[target];
      return this.result(entry?.token ?? null);
    });
  }

  write(
    value: string,
    partitionHash?: string,
    meta?: AuthTokenPartitionMeta
  ): Promise<AuthTokenReadResult> {
    const token = normalizedToken(value);
    if (!token) return Promise.reject(new Error("Authentication token is invalid"));
    const requestedPartition =
      partitionHash !== undefined ? normalizePartitionHash(partitionHash) : undefined;
    if (partitionHash !== undefined && !requestedPartition) {
      return Promise.reject(new Error("Authentication partition key is invalid"));
    }
    const generation = this.generation;
    return this.run(async () => {
      this.checkGeneration(generation);
      await this.ensureLoaded(generation);
      this.checkGeneration(generation);
      const target =
        requestedPartition ?? this.state.activePartitionKey ?? DEFAULT_PERSONAL_PARTITION;
      const nextState: AuthTokenStoreStateV2 = {
        version: 2,
        activePartitionKey: target,
        partitions: Object.assign(Object.create(null), this.state.partitions, {
          [target]: {
            token,
            ...sanitizeMeta(meta),
            updatedAt: new Date().toISOString(),
          },
        }),
      };
      await this.persistState(nextState, generation);
      this.state = nextState;
      this.loaded = true;
      return this.result(token);
    });
  }

  setActivePartition(partitionHash: string | null): Promise<string | null> {
    const normalized =
      partitionHash === null ? null : normalizePartitionHash(partitionHash);
    if (partitionHash !== null && !normalized) {
      return Promise.reject(new Error("Authentication partition key is invalid"));
    }
    const generation = this.generation;
    return this.run(async () => {
      this.checkGeneration(generation);
      await this.ensureLoaded(generation);
      this.checkGeneration(generation);
      const nextState: AuthTokenStoreStateV2 = {
        version: 2,
        activePartitionKey: normalized,
        partitions: Object.assign(Object.create(null), this.state.partitions),
      };
      if (Object.keys(nextState.partitions).length > 0) {
        await this.persistState(nextState, generation);
      }
      this.state = nextState;
      return this.state.activePartitionKey;
    });
  }

  clear(partitionHash?: string): Promise<AuthTokenReadResult> {
    const requestedPartition =
      partitionHash !== undefined ? normalizePartitionHash(partitionHash) : undefined;
    if (partitionHash !== undefined && !requestedPartition) {
      return Promise.reject(new Error("Authentication partition key is invalid"));
    }
    this.generation += 1;
    const clearGeneration = this.generation;
    return this.run(async () => {
      await this.ensureLoaded(clearGeneration).catch(() => undefined);
      const target =
        requestedPartition ?? this.state.activePartitionKey ?? DEFAULT_PERSONAL_PARTITION;
      const nextPartitions = Object.assign(
        Object.create(null) as Record<string, AuthTokenPartitionEntry>,
        this.state.partitions
      );
      delete nextPartitions[target];
      const nextActive =
        this.state.activePartitionKey === target ? null : this.state.activePartitionKey;
      const nextState: AuthTokenStoreStateV2 = {
        version: 2,
        activePartitionKey: nextActive,
        partitions: nextPartitions,
      };
      // Surface deletion/rewrite failures rather than claiming a persistent session was removed.
      await this.persistState(nextState);
      this.state = nextState;
      this.loaded = true;
      return this.result(null);
    });
  }

  listPartitions(): Promise<string[]> {
    return this.run(async () => {
      await this.ensureLoaded();
      return Object.keys(this.state.partitions);
    });
  }
}
