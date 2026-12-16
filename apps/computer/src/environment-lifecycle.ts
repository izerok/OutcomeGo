import type { BrowserProfileMode, TargetComputerContext } from "@outcomego/contracts/execution-environment";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export const CONTROL_EPOCH_HEADER = "x-outcomego-control-epoch";
export const BROWSER_PROFILE_MODE_HEADER = "x-outcomego-browser-profile-mode";
export const DIRECTORY_SCOPE_HEADER = "x-outcomego-directory-scope";
export const DESKTOP_REQUIRED_HEADER = "x-outcomego-desktop-required";

export type EnvironmentLifecycleMode = "active" | "draining" | "wiped";

const LIFECYCLE_ORDER: Record<EnvironmentLifecycleMode, number> = {
  active: 0,
  draining: 1,
  wiped: 2,
};

export interface EnvironmentLifecycleStatus {
  lifecycleMode: EnvironmentLifecycleMode;
  currentControlEpoch: number;
  drainedAt: string | null;
  wipedAt: string | null;
  reason: string | null;
}

export type ControlEpochValidationResult =
  | {
      ok: true;
      currentControlEpoch: number;
      suppliedEpoch: number | null;
      advanced: boolean;
    }
  | {
      ok: false;
      status: 400 | 409;
      error: "invalid_control_token_epoch" | "env_control_token_epoch_stale";
      currentControlEpoch: number;
    };

export type LifecycleAccessResult =
  | { allowed: true }
  | {
      allowed: false;
      status: 409;
      error: "env_frozen_by_lifecycle";
      lifecycleMode: EnvironmentLifecycleMode;
      currentControlEpoch: number;
    };

export interface RequestIsolationContext {
  browserProfileMode: BrowserProfileMode;
  directoryScope?: string;
  desktopRequired?: boolean;
  controlTokenEpoch?: number;
}

export interface EnvironmentLifecycleOptions {
  initialEpoch?: number;
  statePath?: string;
  env?: NodeJS.ProcessEnv;
}

interface PersistedLifecycleState {
  version: 1;
  currentControlEpoch: number;
  lifecycleMode: EnvironmentLifecycleMode;
  drainedAt: string | null;
  wipedAt: string | null;
  reason: string | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Parses a strictly positive safe integer control epoch (>= 1). */
export const parseControlTokenEpoch = (value: unknown): number | null => {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 1 ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : null;
  }
  return null;
};

export const parseBrowserProfileMode = (value: unknown): BrowserProfileMode | null => {
  if (value === "shared" || value === "isolated") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "shared" || normalized === "isolated") return normalized;
  }
  return null;
};

const parseOptionalBoolean = (value: unknown): boolean | undefined => {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true" || normalized === "1") return true;
    if (normalized === "false" || normalized === "0") return false;
  }
  return undefined;
};

/**
 * Extracts per-request isolation parameters from HTTP headers, query parameters,
 * and JSON body (`targetComputerContext` or top-level convenience fields).
 * Personal-space callers that omit all isolation headers/fields default to `"shared"`.
 */
export const extractRequestIsolationContext = (
  request: Request,
  body?: unknown,
  searchParams?: URLSearchParams
): RequestIsolationContext => {
  const rawBody = isRecord(body) ? body : undefined;
  const targetContext = isRecord(rawBody?.targetComputerContext)
    ? (rawBody.targetComputerContext as Record<string, unknown>)
    : undefined;

  const rawProfileMode =
    request.headers.get(BROWSER_PROFILE_MODE_HEADER) ??
    searchParams?.get("browserProfileMode") ??
    rawBody?.browserProfileMode ??
    targetContext?.browserProfileMode;

  let browserProfileMode: BrowserProfileMode = "shared";
  if (rawProfileMode !== undefined && rawProfileMode !== null && rawProfileMode !== "") {
    const parsed = parseBrowserProfileMode(rawProfileMode);
    if (!parsed) {
      throw new Error("browserProfileMode must be 'shared' or 'isolated'");
    }
    browserProfileMode = parsed;
  }

  const rawDirectoryScope =
    request.headers.get(DIRECTORY_SCOPE_HEADER) ??
    searchParams?.get("directoryScope") ??
    rawBody?.directoryScope ??
    targetContext?.directoryScope;

  let directoryScope: string | undefined;
  if (rawDirectoryScope !== undefined && rawDirectoryScope !== null && rawDirectoryScope !== "") {
    if (typeof rawDirectoryScope !== "string" || !rawDirectoryScope.trim()) {
      throw new Error("directoryScope must be a non-empty string");
    }
    directoryScope = rawDirectoryScope.trim();
  }

  const rawDesktopRequired =
    request.headers.get(DESKTOP_REQUIRED_HEADER) ??
    searchParams?.get("desktopRequired") ??
    rawBody?.desktopRequired ??
    targetContext?.desktopRequired;
  const desktopRequired = parseOptionalBoolean(rawDesktopRequired);

  const rawEpoch =
    request.headers.get(CONTROL_EPOCH_HEADER) ??
    rawBody?.controlTokenEpoch ??
    targetContext?.controlTokenEpoch;
  const controlTokenEpoch =
    rawEpoch !== undefined && rawEpoch !== null && rawEpoch !== ""
      ? parseControlTokenEpoch(rawEpoch) ?? undefined
      : undefined;

  return {
    browserProfileMode,
    ...(directoryScope ? { directoryScope } : {}),
    ...(desktopRequired !== undefined ? { desktopRequired } : {}),
    ...(controlTokenEpoch !== undefined ? { controlTokenEpoch } : {}),
  };
};

/**
 * Merges extracted isolation fields into `TargetComputerContext` while preserving
 * all existing metadata supplied by the server/worker.
 */
export const mergeTargetComputerContext = (
  existing: unknown,
  isolation: RequestIsolationContext
): TargetComputerContext | null => {
  const base = isRecord(existing) ? (existing as Partial<TargetComputerContext>) : null;
  if (
    !base &&
    isolation.browserProfileMode === "shared" &&
    !isolation.directoryScope &&
    isolation.controlTokenEpoch === undefined
  ) {
    return null;
  }
  return {
    computerId: typeof base?.computerId === "string" ? base.computerId : "local",
    role:
      base?.role === "default" || base?.role === "dedicated" || base?.role === "ephemeral"
        ? base.role
        : "default",
    isolationTier: typeof base?.isolationTier === "string" ? base.isolationTier : "standard",
    isolationRank: typeof base?.isolationRank === "number" ? base.isolationRank : 0,
    browserProfileMode: isolation.browserProfileMode,
    controlTokenEpoch: isolation.controlTokenEpoch ?? base?.controlTokenEpoch ?? 1,
    ...(isolation.directoryScope ?? base?.directoryScope
      ? { directoryScope: isolation.directoryScope ?? base?.directoryScope }
      : {}),
  };
};

/**
 * Tracks monotonic control-token epochs and lifecycle transitions (`active` -> `draining` -> `wiped`)
 * to prevent revoked or drained computer instances from accepting stale commands or reviving old state.
 */
export class EnvironmentLifecycleManager {
  private epoch: number;
  private mode: EnvironmentLifecycleMode = "active";
  private drainedAt: string | null = null;
  private wipedAt: string | null = null;
  private reason: string | null = null;
  private readonly statePath?: string;
  private persistChain: Promise<void> = Promise.resolve();

  constructor(options: EnvironmentLifecycleOptions = {}) {
    const env = options.env ?? process.env;
    const envEpoch = parseControlTokenEpoch(env.OUTCOMEGO_CONTROL_TOKEN_EPOCH);
    const configuredEpoch = parseControlTokenEpoch(options.initialEpoch);
    this.epoch = Math.max(1, envEpoch ?? 1, configuredEpoch ?? 1);
    this.statePath = options.statePath;
  }

  get currentControlEpoch(): number {
    return this.epoch;
  }

  get lifecycleMode(): EnvironmentLifecycleMode {
    return this.mode;
  }

  status(): EnvironmentLifecycleStatus {
    return {
      lifecycleMode: this.mode,
      currentControlEpoch: this.epoch,
      drainedAt: this.drainedAt,
      wipedAt: this.wipedAt,
      reason: this.reason,
    };
  }

  async load(): Promise<void> {
    if (!this.statePath) return;
    try {
      const raw = JSON.parse(await readFile(this.statePath, "utf8")) as Partial<PersistedLifecycleState>;
      if (raw.version !== 1) return;
      const persistedEpoch = parseControlTokenEpoch(raw.currentControlEpoch);
      if (persistedEpoch !== null && persistedEpoch > this.epoch) {
        this.epoch = persistedEpoch;
      }
      if (
        (raw.lifecycleMode === "active" ||
          raw.lifecycleMode === "draining" ||
          raw.lifecycleMode === "wiped") &&
        LIFECYCLE_ORDER[raw.lifecycleMode] > LIFECYCLE_ORDER[this.mode]
      ) {
        this.mode = raw.lifecycleMode;
      }
      if (typeof raw.drainedAt === "string") this.drainedAt ??= raw.drainedAt;
      if (typeof raw.wipedAt === "string") this.wipedAt ??= raw.wipedAt;
      if (typeof raw.reason === "string") this.reason ??= raw.reason;
    } catch {
      // Missing or unreadable state starts from configured/default epoch 1.
    }
  }

  /**
   * Validates optional epoch values supplied in headers and/or request body.
   * All supplied values are validated before advancing the monotonic epoch so
   * a request with one valid and one stale epoch is rejected without mutating state.
   */
  validateAndAdvanceEpochs(
    ...candidates: ReadonlyArray<unknown>
  ): ControlEpochValidationResult {
    const parsedValues: number[] = [];
    for (const candidate of candidates) {
      if (candidate === undefined || candidate === null || candidate === "") continue;
      const parsed = parseControlTokenEpoch(candidate);
      if (parsed === null) {
        return {
          ok: false,
          status: 400,
          error: "invalid_control_token_epoch",
          currentControlEpoch: this.epoch,
        };
      }
      if (parsed < this.epoch) {
        return {
          ok: false,
          status: 409,
          error: "env_control_token_epoch_stale",
          currentControlEpoch: this.epoch,
        };
      }
      parsedValues.push(parsed);
    }

    if (parsedValues.length === 0) {
      return {
        ok: true,
        currentControlEpoch: this.epoch,
        suppliedEpoch: null,
        advanced: false,
      };
    }

    const targetEpoch = Math.max(...parsedValues);
    const advanced = targetEpoch > this.epoch;
    if (advanced) {
      this.epoch = targetEpoch;
      this.schedulePersist();
    }
    return {
      ok: true,
      currentControlEpoch: this.epoch,
      suppliedEpoch: targetEpoch,
      advanced,
    };
  }

  /**
   * Validates the `X-OutcomeGo-Control-Epoch` header (and optional body epoch).
   * Personal-space requests that omit the header are allowed with zero friction.
   */
  validateRequestEpoch(request: Request, bodyEpoch?: unknown): ControlEpochValidationResult {
    const headerEpoch = request.headers.get(CONTROL_EPOCH_HEADER);
    return this.validateAndAdvanceEpochs(headerEpoch, bodyEpoch);
  }

  enterDraining(reason?: string): EnvironmentLifecycleStatus {
    if (LIFECYCLE_ORDER.draining > LIFECYCLE_ORDER[this.mode]) {
      this.mode = "draining";
    }
    this.drainedAt ??= new Date().toISOString();
    if (reason) this.reason = reason;
    this.schedulePersist();
    return this.status();
  }

  markWiped(reason?: string): EnvironmentLifecycleStatus {
    this.mode = "wiped";
    const now = new Date().toISOString();
    this.wipedAt = now;
    this.drainedAt ??= now;
    if (reason) this.reason = reason;
    this.schedulePersist();
    return this.status();
  }

  /**
   * Checks whether a route may proceed under the current lifecycle mode.
   * When `draining` or `wiped`, all new turn executions, screen/VNC leases,
   * browser launches, inference calls, and workspace mutations are rejected (HTTP 409).
   */
  checkLifecycleAccess(method: string, pathname: string): LifecycleAccessResult {
    if (this.mode === "active") return { allowed: true };
    if (isRouteAllowedDuringDrainOrWipe(method, pathname)) return { allowed: true };
    return {
      allowed: false,
      status: 409,
      error: "env_frozen_by_lifecycle",
      lifecycleMode: this.mode,
      currentControlEpoch: this.epoch,
    };
  }

  async flushPersistence(): Promise<void> {
    await this.persistChain;
  }

  private schedulePersist(): void {
    if (!this.statePath) return;
    const statePath = this.statePath;
    const snapshot: PersistedLifecycleState = {
      version: 1,
      currentControlEpoch: this.epoch,
      lifecycleMode: this.mode,
      drainedAt: this.drainedAt,
      wipedAt: this.wipedAt,
      reason: this.reason,
    };
    this.persistChain = this.persistChain
      .then(async () => {
        await mkdir(dirname(statePath), { recursive: true, mode: 0o700 });
        const temporary = `${statePath}.${randomBytes(6).toString("hex")}.tmp`;
        try {
          await writeFile(temporary, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
          await rename(temporary, statePath);
        } finally {
          await rm(temporary, { force: true }).catch(() => undefined);
        }
      })
      .catch((error) => {
        console.warn("control-epoch persistence failed", error);
      });
  }
}

export const isRouteAllowedDuringDrainOrWipe = (method: string, pathname: string): boolean => {
  const upper = method.toUpperCase();
  if (upper === "GET") {
    if (
      pathname === "/health/live" ||
      pathname === "/health" ||
      pathname === "/health/authenticated" ||
      pathname === "/v1/browser-network" ||
      pathname === "/v1/computer-network-policy" ||
      pathname === "/v1/task-capabilities" ||
      pathname === "/v1/runtime/acp/health" ||
      pathname === "/v1/runtime/lifecycle" ||
      pathname === "/v1/system/telemetry" ||
      pathname === "/v1/agent-stores"
    ) {
      return true;
    }
    if (
      /^\/v1\/transcripts\/[^/]+$/.test(pathname) ||
      /^\/v1\/context-sessions\/[^/]+$/.test(pathname) ||
      /^\/v1\/mcp\/connections\/[^/]+$/.test(pathname)
    ) {
      return true;
    }
    return false;
  }
  if (upper === "POST") {
    if (
      pathname === "/v1/runtime/drain" ||
      pathname === "/v1/runtime/wipe-user-state" ||
      pathname === "/v1/browser/clear-state"
    ) {
      return true;
    }
    if (
      /^\/v1\/turns\/[^/]+\/cancel$/.test(pathname) ||
      /^\/v1\/bots\/[^/]+\/background-shells\/stop(?:-runs)?$/.test(pathname)
    ) {
      return true;
    }
    return false;
  }
  if (upper === "DELETE") {
    return (
      /^\/v1\/screens\/[^/]+$/.test(pathname) ||
      /^\/v1\/agent-stores\/[^/]+$/.test(pathname) ||
      /^\/v1\/transcripts\/[^/]+$/.test(pathname) ||
      /^\/v1\/box-store\/agents\/[^/]+$/.test(pathname) ||
      /^\/v1\/browser\/state\/[^/]+$/.test(pathname) ||
      /^\/v1\/context-sessions\/[^/]+$/.test(pathname) ||
      /^\/v1\/mcp\/connections\/[^/]+(?:\/state)?$/.test(pathname)
    );
  }
  return false;
};
