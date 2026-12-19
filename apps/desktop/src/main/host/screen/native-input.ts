import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import type {
  ScreenAxList,
  ScreenAxListQuery,
  ScreenAccessibilityAction,
  ScreenAccessibilityElementInfo,
  ScreenInputAction,
  ScreenInspectTarget,
  ScreenUserInputEvent,
} from "./backend";

export interface ScreenInputDriver {
  inject(action: ScreenInputAction, signal?: AbortSignal): Promise<void>;
  releaseAll(): Promise<void>;
  setMonitoring(active: boolean): Promise<boolean>;
  performAccessibility(
    action: ScreenAccessibilityAction,
    signal?: AbortSignal
  ): Promise<ScreenAccessibilityElementInfo>;
  axList?(query: ScreenAxListQuery, signal?: AbortSignal): Promise<ScreenAxList>;
  inspectTarget(
    target: ScreenInspectTarget,
    signal?: AbortSignal
  ): Promise<ScreenAccessibilityElementInfo | null>;
  onUserInput(handler: (event: ScreenUserInputEvent) => void): () => void;
  onEscapeTwice(handler: () => void): () => void;
  onMonitoringLost?(handler: (reason: { code: string; message: string }) => void): () => void;
  dispose(): void;
}

export interface NativeScreenInputClientOptions {
  /** Absolute path to the compiled `screen-input` binary. */
  helperPath?: string;
  /** Explicit `[executable, ...args]` override (used by tests to run a fake helper process). */
  command?: readonly string[];
  /** Escape-twice detection window in milliseconds passed to the helper (default 1000). */
  escapeWindowMs?: number;
  /** Maximum time to wait for a command response before failing (default 30_000). */
  requestTimeoutMs?: number;
  /** Maximum time to wait for the helper's startup `ready` line (default 5_000). */
  readyTimeoutMs?: number;
  /** Optional hook notified when the helper emits an asynchronous protocol error or exits unexpectedly. */
  onProtocolError?: (error: { code: string; message: string }) => void;
}

interface PendingCommand {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

const DEFAULT_ESCAPE_WINDOW_MS = 1_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_READY_TIMEOUT_MS = 5_000;
const RELEASE_ALL_TIMEOUT_MS = 2_000;
const DISPOSE_KILL_GRACE_MS = 500;

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

/**
 * Copies only allowlisted Accessibility metadata fields, guaranteeing that text field
 * values or password contents can never cross the protocol boundary (Requirement 6.1).
 */
export function sanitizeAccessibilityElementInfo(raw: unknown): ScreenAccessibilityElementInfo {
  const record =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const role = nonEmptyString(record.role);
  const subrole = nonEmptyString(record.subrole);
  const title = nonEmptyString(record.title);
  const description = nonEmptyString(record.description);
  const identifier = nonEmptyString(record.identifier);
  const appName = nonEmptyString(record.appName);
  const bundleId = nonEmptyString(record.bundleId);
  const secure =
    record.secure === true ||
    role === "AXSecureTextField" ||
    subrole === "AXSecureTextField";

  return {
    ...(role ? { role } : {}),
    ...(subrole ? { subrole } : {}),
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(identifier ? { identifier } : {}),
    ...(appName ? { appName } : {}),
    ...(bundleId ? { bundleId } : {}),
    secure,
  };
}

const createAbortError = (message = "The native screen input command was aborted.") => {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
};

const formatHelperError = (code: string | undefined, message: string | undefined): Error => {
  const text = message?.trim() || "Native screen input helper failed.";
  if (code && !text.startsWith(`${code}:`)) {
    return new Error(`${code}: ${text}`);
  }
  return new Error(text);
};

/**
 * Manages the `screen-input` macOS helper subprocess and speaks its newline-delimited
 * JSON protocol for Drive injection, listen-only emergency-stop monitoring, and
 * Background-mode Accessibility operations.
 */
export class NativeScreenInputClient implements ScreenInputDriver {
  private child: ChildProcessWithoutNullStreams | null = null;
  private starting: Promise<ChildProcessWithoutNullStreams> | null = null;
  private stdoutBuffer = "";
  private nextCommandId = 1;
  private disposed = false;
  private monitoringActive = false;

  private readonly pending = new Map<string, PendingCommand>();
  private readonly userInputHandlers = new Set<(event: ScreenUserInputEvent) => void>();
  private readonly escapeTwiceHandlers = new Set<() => void>();
  private readonly monitoringLostHandlers = new Set<
    (reason: { code: string; message: string }) => void
  >();

  private readonly escapeWindowMs: number;
  private readonly requestTimeoutMs: number;
  private readonly readyTimeoutMs: number;

  constructor(private readonly options: NativeScreenInputClientOptions) {
    this.escapeWindowMs = options.escapeWindowMs ?? DEFAULT_ESCAPE_WINDOW_MS;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  }

  /** Returns whether the helper subprocess is currently alive (for diagnostics/tests). */
  isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && !this.child.killed;
  }

  async setMonitoring(active: boolean): Promise<boolean> {
    if (this.disposed) return false;
    if (!active) {
      this.monitoringActive = false;
      if (!this.isRunning()) return false;
      await this.sendCommand("watch", { active: false }, undefined, RELEASE_ALL_TIMEOUT_MS).catch(
        () => undefined
      );
      return false;
    }

    try {
      await this.sendCommand("watch", {
        active: true,
        escapeWindowMs: this.escapeWindowMs,
      });
      this.monitoringActive = true;
      return true;
    } catch (error) {
      this.monitoringActive = false;
      const raw = error instanceof Error ? error.message : String(error);
      if (raw.startsWith("input_monitor_unavailable:")) throw error;
      throw new Error(`input_monitor_unavailable: ${raw}`);
    }
  }

  async inject(action: ScreenInputAction, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (!this.monitoringActive || !this.isRunning()) {
      throw new Error(
        "input_monitor_unavailable: Input monitoring is not active on this Mac, so Drive actions are refused (screenshots still work)."
      );
    }
    const { action: command, ...payload } = action;
    try {
      await this.sendCommand(command, payload, signal);
    } catch (error) {
      if (signal?.aborted) {
        void this.releaseAll().catch(() => undefined);
      }
      throw error;
    }
  }

  async releaseAll(): Promise<void> {
    if (!this.isRunning()) return;
    await this.sendCommand("releaseAll", {}, undefined, RELEASE_ALL_TIMEOUT_MS).catch(
      () => undefined
    );
  }

  async performAccessibility(
    action: ScreenAccessibilityAction,
    signal?: AbortSignal
  ): Promise<ScreenAccessibilityElementInfo> {
    signal?.throwIfAborted();
    const command =
      action.action === "focus_app"
        ? "focusApp"
        : action.action === "ax_press"
          ? "axPress"
          : action.action === "ax_focus"
            ? "axFocus"
            : "axInsertText";
    const { action: _action, ...payload } = action;
    const raw = await this.sendCommand(command, payload, signal);
    return sanitizeAccessibilityElementInfo(raw);
  }

  async axList(query: ScreenAxListQuery, signal?: AbortSignal): Promise<ScreenAxList> {
    const { app, bundleId, pid, maxItems, bounds } = query;
    const result = await this.sendCommand("axList", { app, bundleId, pid, maxItems, bounds }, signal, 3000);
    if (!result || !Array.isArray((result as ScreenAxList).items)) throw new Error("ax_unsupported");
    const { appName, bundleId: bundle, pid: processId, items, runningApps } = result as ScreenAxList;
    const sanitizedApps = Array.isArray(runningApps)
      ? runningApps
          .filter(
            (entry): entry is NonNullable<ScreenAxList["runningApps"]>[number] =>
              Boolean(entry) &&
              typeof entry.appName === "string" &&
              entry.appName.trim().length > 0 &&
              Number.isInteger(entry.pid)
          )
          .slice(0, 30)
          .map((entry) => ({
            appName: entry.appName.trim().slice(0, 80),
            ...(nonEmptyString(entry.bundleId) ? { bundleId: nonEmptyString(entry.bundleId) } : {}),
            pid: entry.pid,
            active: entry.active === true,
          }))
      : undefined;
    return {
      appName: nonEmptyString(appName),
      bundleId: nonEmptyString(bundle),
      pid: Number.isInteger(processId) ? processId : undefined,
      ...(sanitizedApps ? { runningApps: sanitizedApps } : {}),
      items: items.map((item, idx) => {
        const { role, secure, title, identifier } = sanitizeAccessibilityElementInfo(item);
        const { x, y, width, height } = item;
        if (!role || ![x, y, width, height].every(Number.isFinite)) throw new Error("ax_unsupported");
        return { idx, role, secure, x, y, width, height, ...(secure ? {} : { title, identifier }) };
      }),
    };
  }

  async inspectTarget(
    target: ScreenInspectTarget,
    signal?: AbortSignal
  ): Promise<ScreenAccessibilityElementInfo | null> {
    signal?.throwIfAborted();
    if (!this.isRunning() && !this.hasExecutable()) {
      return null;
    }
    try {
      const raw = await this.sendCommand(
        "axInspect",
        target as Record<string, unknown>,
        signal,
        3_000
      );
      if (!raw || typeof raw !== "object") return null;
      return sanitizeAccessibilityElementInfo(raw);
    } catch {
      return null;
    }
  }

  onUserInput(handler: (event: ScreenUserInputEvent) => void): () => void {
    this.userInputHandlers.add(handler);
    return () => {
      this.userInputHandlers.delete(handler);
    };
  }

  onEscapeTwice(handler: () => void): () => void {
    this.escapeTwiceHandlers.add(handler);
    return () => {
      this.escapeTwiceHandlers.delete(handler);
    };
  }

  onMonitoringLost(handler: (reason: { code: string; message: string }) => void): () => void {
    this.monitoringLostHandlers.add(handler);
    return () => {
      this.monitoringLostHandlers.delete(handler);
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.monitoringActive = false;

    const child = this.child;
    this.child = null;
    this.starting = null;
    this.failAllPending(new Error("input_helper_disposed: Native screen input helper was closed."));

    if (!child) return;

    // Closing stdin instructs the helper to release all held keys/buttons and exit cleanly.
    try {
      if (!child.stdin.destroyed && child.stdin.writable) {
        child.stdin.write(
          `${JSON.stringify({ id: `dispose-${this.nextCommandId++}`, command: "releaseAll" })}\n`
        );
        child.stdin.end();
      }
    } catch {
      // Ignore write failures when the helper has already exited.
    }

    if (child.exitCode === null && !child.killed) {
      const killer = setTimeout(() => {
        if (child.exitCode === null && !child.killed) {
          child.kill("SIGTERM");
        }
      }, DISPOSE_KILL_GRACE_MS);
      killer.unref?.();
      child.once("exit", () => clearTimeout(killer));
    }
  }

  private hasExecutable(): boolean {
    if (this.options.command && this.options.command.length > 0) return true;
    return Boolean(this.options.helperPath && existsSync(this.options.helperPath));
  }

  private resolveSpawnCommand(): [string, string[]] {
    if (this.options.command && this.options.command.length > 0) {
      return [this.options.command[0]!, this.options.command.slice(1)];
    }
    const helperPath = this.options.helperPath;
    if (!helperPath || !existsSync(helperPath)) {
      throw new Error(
        "input_monitor_unavailable: Native screen-input helper binary is missing. Run `bun run --cwd apps/desktop build:native` on macOS."
      );
    }
    return [helperPath, []];
  }

  private async ensureProcess(): Promise<ChildProcessWithoutNullStreams> {
    if (this.disposed) {
      throw new Error("input_helper_disposed: Native screen input client has been disposed.");
    }
    if (this.isRunning() && this.child) return this.child;
    if (this.starting) return this.starting;

    const startPromise = this.spawnHelper().finally(() => {
      if (this.starting === startPromise) {
        this.starting = null;
      }
    });
    this.starting = startPromise;
    return startPromise;
  }

  private spawnHelper(): Promise<ChildProcessWithoutNullStreams> {
    return new Promise<ChildProcessWithoutNullStreams>((resolve, reject) => {
      let executable: string;
      let args: string[];
      try {
        [executable, args] = this.resolveSpawnCommand();
      } catch (error) {
        reject(error);
        return;
      }

      const child = spawn(executable, args, {
        stdio: ["pipe", "pipe", "pipe"],
      });

      let settled = false;
      let startupBuffer = "";

      const finishReject = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        if (this.child === child) this.child = null;
        if (child.exitCode === null && !child.killed) {
          child.kill("SIGTERM");
        }
        reject(error);
      };

      const finishResolve = () => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        this.child = child;
        this.stdoutBuffer = startupBuffer;
        this.drainStdoutBuffer();
        resolve(child);
      };

      const readyTimer = setTimeout(() => {
        finishReject(
          new Error(
            "input_monitor_unavailable: Timed out waiting for native screen-input helper to become ready."
          )
        );
      }, this.readyTimeoutMs);

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (!settled) {
          startupBuffer += chunk;
          while (true) {
            const newline = startupBuffer.indexOf("\n");
            if (newline < 0) break;
            const line = startupBuffer.slice(0, newline).trim();
            startupBuffer = startupBuffer.slice(newline + 1);
            if (!line) continue;
            try {
              const parsed = JSON.parse(line) as Record<string, unknown>;
              if (parsed.type === "ready") {
                finishResolve();
                return;
              }
              this.handleMessage(parsed);
            } catch {
              // Ignore non-JSON noise on stdout during startup.
            }
          }
          return;
        }
        this.stdoutBuffer += chunk;
        this.drainStdoutBuffer();
      });

      child.stdin.on("error", () => {
        // Handled per-write via sendCommand callback or process exit; prevent unhandled stream error.
      });

      child.stderr.setEncoding("utf8");
      child.stderr.on("data", () => {
        // Drain stderr so the subprocess never blocks on a full pipe; never log raw stderr text.
      });

      child.once("error", (error) => {
        if (!settled) {
          finishReject(
            new Error(
              `input_monitor_unavailable: Failed to launch native screen-input helper (${error.message}).`
            )
          );
          return;
        }
        this.handleChildExit(child, `error: ${error.message}`);
      });

      child.once("exit", (code, signal) => {
        const detail = signal ? `signal ${signal}` : `exit code ${code ?? "unknown"}`;
        if (!settled) {
          finishReject(
            new Error(
              `input_monitor_unavailable: Native screen-input helper exited before ready (${detail}).`
            )
          );
          return;
        }
        this.handleChildExit(child, detail);
      });
    });
  }

  private drainStdoutBuffer(): void {
    while (true) {
      const newline = this.stdoutBuffer.indexOf("\n");
      if (newline < 0) break;
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        this.handleMessage(parsed as Record<string, unknown>);
      }
    }
  }

  private handleMessage(message: Record<string, unknown>): void {
    const type = message.type;
    if (type === "response") {
      const id = typeof message.id === "string" ? message.id : "";
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener("abort", entry.onAbort);
      }
      if (message.ok === true) {
        entry.resolve(message.result);
      } else {
        entry.reject(
          formatHelperError(
            nonEmptyString(message.code),
            nonEmptyString(message.error)
          )
        );
      }
      return;
    }

    if (type === "userInput") {
      const event = this.parseUserInputEvent(message);
      if (!event) return;
      for (const handler of [...this.userInputHandlers]) handler(event);
      return;
    }

    if (type === "escapeTwice") {
      for (const handler of [...this.escapeTwiceHandlers]) handler();
      return;
    }

    if (type === "error") {
      const errorInfo = {
        code: nonEmptyString(message.code) ?? "helper_error",
        message: nonEmptyString(message.message) ?? "Native screen input helper reported an error.",
      };
      this.monitoringActive = false;
      this.options.onProtocolError?.(errorInfo);
      for (const handler of [...this.monitoringLostHandlers]) handler(errorInfo);
    }
  }

  private parseUserInputEvent(message: Record<string, unknown>): ScreenUserInputEvent | null {
    const injected = message.injected === true ? true : undefined;
    switch (message.kind) {
      case "mouseMove": {
        const dx = typeof message.dx === "number" && Number.isFinite(message.dx) ? message.dx : 0;
        const dy = typeof message.dy === "number" && Number.isFinite(message.dy) ? message.dy : 0;
        return { kind: "mouseMove", dx, dy, ...(injected ? { injected } : {}) };
      }
      case "mouseClick":
        return { kind: "mouseClick", ...(injected ? { injected } : {}) };
      case "keyDown": {
        const key = nonEmptyString(message.key);
        return {
          kind: "keyDown",
          ...(key ? { key } : {}),
          ...(injected ? { injected } : {}),
        };
      }
      default:
        return null;
    }
  }

  private handleChildExit(child: ChildProcessWithoutNullStreams, detail: string): void {
    if (this.child === child) {
      this.child = null;
      this.stdoutBuffer = "";
    }
    const wasMonitoring = this.monitoringActive;
    this.monitoringActive = false;
    this.failAllPending(
      new Error(`input_helper_exited: Native screen-input helper exited (${detail}).`)
    );
    if (!this.disposed && wasMonitoring) {
      const reason = {
        code: "input_helper_exited",
        message: `Native screen-input helper exited while monitoring (${detail}).`,
      };
      this.options.onProtocolError?.(reason);
      for (const handler of [...this.monitoringLostHandlers]) handler(reason);
    }
  }

  private failAllPending(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      if (entry.signal && entry.onAbort) {
        entry.signal.removeEventListener("abort", entry.onAbort);
      }
      entry.reject(error);
    }
  }

  private async sendCommand(
    command: string,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs = this.requestTimeoutMs
  ): Promise<unknown> {
    signal?.throwIfAborted();
    const child = await this.ensureProcess();
    signal?.throwIfAborted();

    const id = `cmd-${this.nextCommandId++}`;
    const serialized = `${JSON.stringify({ id, command, ...payload })}\n`;

    return new Promise<unknown>((resolve, reject) => {
      if (this.disposed || child.stdin.destroyed || child.stdin.writableEnded || !child.stdin.writable) {
        reject(new Error("input_helper_disposed: Native screen input helper stdin is closed."));
        return;
      }
      if (signal?.aborted) {
        reject(signal.reason ?? createAbortError());
        return;
      }

      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        if (entry.signal && entry.onAbort) {
          entry.signal.removeEventListener("abort", entry.onAbort);
        }
        reject(new Error(`input_timeout: Native screen-input command '${command}' timed out.`));
      }, timeoutMs);

      const entry: PendingCommand = { resolve, reject, timer, signal };
      if (signal) {
        const onAbort = () => {
          if (!this.pending.delete(id)) return;
          clearTimeout(timer);
          reject(signal.reason ?? createAbortError());
        };
        entry.onAbort = onAbort;
        signal.addEventListener("abort", onAbort, { once: true });
      }

      this.pending.set(id, entry);

      try {
        child.stdin.write(serialized, "utf8", (writeError) => {
          if (!writeError) return;
          if (!this.pending.delete(id)) return;
          clearTimeout(timer);
          if (entry.signal && entry.onAbort) {
            entry.signal.removeEventListener("abort", entry.onAbort);
          }
          reject(
            new Error(
              `input_write_failed: Failed to write '${command}' to native screen-input helper (${writeError.message}).`
            )
          );
        });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        if (entry.signal && entry.onAbort) {
          entry.signal.removeEventListener("abort", entry.onAbort);
        }
        reject(
          error instanceof Error
            ? error
            : new Error(`input_write_failed: Failed to send '${command}' to native helper.`)
        );
      }
    });
  }
}
