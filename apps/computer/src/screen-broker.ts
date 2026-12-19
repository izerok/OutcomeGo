import { ComputerControlStore, type ComputerControl } from "./screen/control-store";
import { removeDesktopMemory } from "./desktop-memory";
import { type ChildProcess } from "node:child_process";
import { managedBrowserNetworkArguments } from "./browser-network";
import { randomBytes } from "node:crypto";
import { chmod, chown, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { BrowserProfileMode } from "@outcomego/contracts/execution-environment";
import type { ComputerUseActionInput, ScreenActionInput, ScreenClipboardInput, ScreenClipboardView } from "@outcomego/contracts";
import { performClipboardOperation } from "./screen/clipboard";
import { spawnAgentProcess as spawn, agentProcessIdentity, AGENT_SEARCH_PATHS, assignAgentOwnership } from "./agent-process";
import { clearStoppedBrowserCaches } from "./browser/cache-maintenance";
import { BrowserBroker } from "./browser/broker";
import { BrowserProfileAuthority } from "./browser/profile-authority";
import { prepareDownloadPreferences } from "./browser/download-preferences";
import { prepareOfficeProfile } from "./screen/office-profile";
import { performComputerUseAction, performComputerUseBatch } from "./screen/actions";
import {
  environment,
  exists,
  failSession,
  processHasExited,
  refreshSessionHealth,
  removeProcess,
  run,
  stopProcesses,
  tcpPortAccepts,
  viewerHttpResponds,
  waitForProcessExit,
} from "./screen/processes";
import type { ScreenSession, ScreenSessionOptions, ScreenStatus } from "./screen/types";
import { streamScreenFrames } from "./screen/frame-stream";
import { captureDesktop } from "./screen/capture";
import { startPhaseTimer, tracePhases } from "./graphical-timing";

const WIDTH = 1280;

const HEIGHT = 800;

const MAX_SCREENS = 100;

const DISPLAY_BASE = 100;

const RFB_PORT_BASE = 5900;

const VIEWER_PORT_BASE = 6200;

const BROWSER_DEBUG_PORT_BASE = 9300;

const TAKEOVER_TTL_MS = 45_000;
/** A held lease with no user operation for this long is released so the bot can work again. */
export const HUMAN_IDLE_RELEASE_MS = 5 * 60_000;

/**
 * The user holds the input lease while heartbeats keep it alive and they operated the computer
 * within HUMAN_IDLE_RELEASE_MS. Heartbeats alone never keep a forgotten viewer in control.
 */
const humanHoldsLease = (session: Pick<ScreenSession, "humanTakeoverUntil" | "humanActiveAt" | "controlSession" | "controlPending">): boolean => {
  const now = Date.now();
  return Boolean(session.controlPending || session.controlSession) || session.humanTakeoverUntil > now && now - session.humanActiveAt < HUMAN_IDLE_RELEASE_MS;
};
const COMPUTER_SETTLE_MS = 500;

const ENDPOINT_STARTUP_TIMEOUT_MS = 10_000;

const DESKTOP_CONFIG_ROOT = "/usr/share/outcomego-desktop/config";

// Classic VNC authentication uses only the first eight password characters.
// Six random bytes encode to eight base64url characters, preserving all 48 bits.
export const createViewerPassword = (): string => randomBytes(6).toString("base64url");

const safeBotProfileId = (botId: string): string => {
  if (!botId || botId === "." || botId === ".." || /[\\/\0]/.test(botId)) {
    throw new Error(`Invalid bot id for isolated browser profile: ${botId}`);
  }
  return botId;
};

export class ScreenBroker {
  private readonly sessions = new Map<string, ScreenSession>();
  // Persisted IDs select durable profile directories, not live display capacity.
  private readonly slotByBot = new Map<string, number>();
  private readonly liveSlotByBot = new Map<string, number>();
  private readonly browserProfileModeByBot = new Map<string, BrowserProfileMode>();
  private readonly destroyedBotIds = new Set<string>();
  private readonly stateRoot: string;
  private readonly isolatedProfilesRoot: string;
  private readonly mappingPath: string;
  private readonly browserBroker: BrowserBroker;
  private readonly profileAuthority: BrowserProfileAuthority;
  private readonly controls: ComputerControlStore;
  private loaded = false;
  private loading: Promise<void> | null = null;
  private allocation: Promise<void> = Promise.resolve();
  private mappingWrites: Promise<void> = Promise.resolve();
  private readonly inputQueues = new WeakMap<ScreenSession, Promise<void>>();
  private readonly inputRevisions = new WeakMap<ScreenSession, number>();
  private readonly activeAgentInput = new WeakMap<ScreenSession, AbortController>();
  private readonly readySessions = new Map<string, Promise<ScreenSession>>();
  private readonly exitedBrowsers = new WeakMap<ScreenSession, ChildProcess>();
  private readonly profilePublishes = new Set<Promise<void>>();
  /** Bots whose screen was driven since their profile was last requested for a snapshot. */
  private readonly browserUse = new Set<string>();

  constructor(
    private readonly home = process.env.HOME ?? "/home/box",
    private readonly displayDimensions: () => Promise<{
      width: number;
      height: number;
    }> = async () => ({ width: WIDTH, height: HEIGHT })
  ) {
    this.stateRoot = join(home, ".outcomego");
    this.isolatedProfilesRoot = join(this.stateRoot, "isolated-browser-profiles");
    this.controls = new ComputerControlStore(join(this.stateRoot, "computer-control.json"));
    this.mappingPath = join(home, ".sand-window-assignments.json");
    this.browserBroker = new BrowserBroker(home);
    this.profileAuthority = new BrowserProfileAuthority(home);
  }

  isolatedProfileDirectory(botId: string): string {
    return join(this.isolatedProfilesRoot, safeBotProfileId(botId));
  }

  activeSessionBotIds(): string[] {
    return [...this.sessions.keys()];
  }

  async ensure(
    botId: string,
    cwd: string,
    options: ScreenSessionOptions = {}
  ): Promise<ScreenStatus> {
    if (this.destroyedBotIds.has(botId)) throw new Error("Graphical screen was destroyed");
    await this.loadMappings();
    if (this.destroyedBotIds.has(botId)) throw new Error("Graphical screen was destroyed");
    const requestedMode: BrowserProfileMode =
      options.browserProfileMode ?? this.browserProfileModeByBot.get(botId) ?? "shared";
    const controlSession = await this.controls.get(botId);
    const dimensions = await this.displayDimensions();
    let session = this.sessions.get(botId);
    if (session) {
      const existingMode = session.browserProfileMode ?? "shared";
      if (options.browserProfileMode && options.browserProfileMode !== existingMode) {
        throw new Error(
          `Browser profile mode mismatch for bot ${botId}: active=${existingMode}, requested=${options.browserProfileMode}`
        );
      }
      session.cwd = cwd;
    } else {
      const isolated = requestedMode === "isolated";
      const slot = await this.allocateSlot(botId, { isolated });
      if (this.destroyedBotIds.has(botId)) {
        this.liveSlotByBot.delete(botId);
        if (!isolated && this.slotByBot.delete(botId)) await this.persistMappings();
        throw new Error("Graphical screen was destroyed");
      }
      // Another request may have created this session while slot allocation waited.
      session = this.sessions.get(botId);
      if (!session) {
        const profileSlot = isolated ? undefined : this.slotByBot.get(botId)!;
        const profileDirectory = isolated
          ? this.isolatedProfileDirectory(botId)
          : profileSlot === 0
            ? join(this.home, "chrome-profile")
            : join(this.home, `chrome-profile-${profileSlot! + 1}`);
        this.browserProfileModeByBot.set(botId, requestedMode);
        session = {
          botId,
          cwd,
          browserProfileMode: requestedMode,
          width: dimensions.width,
          height: dimensions.height,
          slot,
          display: DISPLAY_BASE + slot,
          rfbPort: RFB_PORT_BASE + slot,
          viewerPort: VIEWER_PORT_BASE + slot,
          viewerPassword: createViewerPassword(),
          browserDebugPort: BROWSER_DEBUG_PORT_BASE + slot,
          profileDirectory,
          runtimeDirectory: join("/tmp", `outcomego-screen-${slot}`),
          state: "starting",
          error: null,
          controlSession,
          humanTakeoverUntil: 0,
          humanActiveAt: 0,
          agentInputPaused: false,
          destroyed: false,
          stopping: false,
          processes: [],
          browserProcess: null,
          startPromise: null,
          lastHealthCheckAt: 0,
          healthCheckPromise: null,
        };
        this.sessions.set(botId, session);
      } else {
        const existingMode = session.browserProfileMode ?? "shared";
        if (options.browserProfileMode && options.browserProfileMode !== existingMode) {
          throw new Error(
            `Browser profile mode mismatch for bot ${botId}: active=${existingMode}, requested=${options.browserProfileMode}`
          );
        }
        session.cwd = cwd;
      }
    }
    if (session.state === "ready") await refreshSessionHealth(session);
    if (!session.startPromise && session.state !== "ready") {
      session.startPromise = this.startSession(session).finally(() => {
        session!.startPromise = null;
      });
    }
    await session.startPromise;
    return this.statusFor(session);
  }

  async status(
    botId: string,
    cwd: string,
    options?: ScreenSessionOptions
  ): Promise<ScreenStatus> {
    return this.ensure(botId, cwd, options);
  }

  async screenshot(
    botId: string,
    cwd: string,
    signal?: AbortSignal,
    options?: ScreenSessionOptions
  ): Promise<Buffer> {
    signal?.throwIfAborted();
    return tracePhases("screen.screenshot", { botId }, async (timer) => {
      const session = await timer.measure("ready", () => this.readySession(botId, cwd, options));
      const frame = await timer.measure("capture", () => captureDesktop(session.display, environment(this.home, session), signal));
      timer.note("pngBytes", frame.length);
      return frame;
    });
  }

  /** Bind a pending native review to the current human-control generation. */
  async guardAgentReview(
    botId: string,
    cwd: string,
    options?: ScreenSessionOptions
  ): Promise<() => void> {
    const session = await this.readySession(botId, cwd, options);
    this.assertAgentControl(session);
    const revision = this.inputRevisions.get(session) ?? 0;
    return () => {
      this.assertNotDestroyed(session);
      this.assertAgentControl(session);
      if (revision !== (this.inputRevisions.get(session) ?? 0)) {
        throw new Error("Graphical control changed during review; inspect the screen and request a new action");
      }
    };
  }

  async stream(
    botId: string,
    cwd: string,
    signal: AbortSignal,
    options?: ScreenSessionOptions
  ): Promise<ReadableStream<Uint8Array>> {
    return streamScreenFrames(this.home, await this.readySession(botId, cwd, options), signal);
  }

  async act(
    botId: string,
    cwd: string,
    input: ScreenActionInput,
    actor: "agent" | "human",
    control?: Partial<ComputerControl>,
    options?: ScreenSessionOptions
  ): Promise<ScreenStatus> {
    const session = await this.readySession(botId, cwd, options);
    this.noteBrowserUse(botId);
    return this.withInput(session, actor, async (signal) => {
      if (actor === "human") this.assertViewerControl(session, control);
      if (actor === "human" && humanHoldsLease(session)) session.humanActiveAt = Date.now();
      const env = environment(this.home, session);
      switch (input.action) {
        case "move":
        case "drag":
        case "type":
          await performComputerUseAction(input, env, signal);
          break;
        case "click":
          await performComputerUseAction({ ...input, count: input.double ? 2 : 1 }, env, signal);
          break;
        case "key":
          for (const key of input.keys) {
            signal?.throwIfAborted();
            await performComputerUseAction({ action: "key", key }, env, signal);
          }
          break;
        case "scroll":
          await performComputerUseAction(
            {
              action: "scroll",
              direction: input.deltaY >= 0 ? "down" : "up",
              amount: Math.max(1, Math.abs(input.deltaY)),
            },
            env,
            signal
          );
          break;
        case "open_app":
          this.openApp(session, input.app);
          if (input.app === "chromium" && session.browserProfileMode !== "isolated") {
            await this.browserBroker.attach(
              session.botId,
              session.browserDebugPort,
              session.profileDirectory,
              60
            );
          }
          await new Promise((resolve) =>
            setTimeout(resolve, input.app === "chromium" ? 1_500 : 700)
          );
          break;
        case "wait":
          await performComputerUseAction({ action: "wait", durationMs: input.ms }, env, signal);
          break;
      }
      return this.statusFor(session);
    });
  }

  async clipboard(
    botId: string,
    cwd: string,
    input: ScreenClipboardInput,
    externalSignal?: AbortSignal,
    control?: Partial<ComputerControl>,
    options?: ScreenSessionOptions
  ): Promise<ScreenClipboardView> {
    externalSignal?.throwIfAborted();
    const session = await this.readySession(botId, cwd, options);
    return this.withInput(session, "human", async () => {
      this.assertViewerControl(session, control);
      if (!humanHoldsLease(session)) throw new Error("Take control before using the computer clipboard");
      session.humanTakeoverUntil = Date.now() + TAKEOVER_TTL_MS;
      session.humanActiveAt = Date.now();
      const signal = AbortSignal.any([AbortSignal.timeout(8_000), ...(externalSignal ? [externalSignal] : [])]);
      return performClipboardOperation(input, environment(this.home, session), signal, child => {
        session.processes.push(child);
        child.once("exit", () => removeProcess(session, child));
      });
    });
  }

  async actComputerUse(
    botId: string,
    cwd: string,
    actions: readonly ComputerUseActionInput[],
    externalSignal?: AbortSignal,
    options?: ScreenSessionOptions
  ): Promise<Buffer> {
    externalSignal?.throwIfAborted();
    const timer = startPhaseTimer("screen.computer", { botId, actions: actions.map((action) => action.action) });
    const actionMs: number[] = [];
    try {
      const session = await timer.measure("ready", () => this.readySession(botId, cwd, options));
      this.noteBrowserUse(botId);
      const queuedAt = performance.now();
      return await this.withInput(session, "agent", async (controlSignal) => {
        timer.note("queueWaitMs", Math.round((performance.now() - queuedAt) * 10) / 10);
        const signal = externalSignal && controlSignal ? AbortSignal.any([externalSignal, controlSignal]) : externalSignal ?? controlSignal;
        signal?.throwIfAborted();
        const env = environment(this.home, session);
        await timer.measure("actions", () => performComputerUseBatch(actions, async action => {
          signal?.throwIfAborted();
          this.assertAgentControl(session);
          const startedAt = performance.now();
          try {
            await performComputerUseAction(action, env, signal);
          } finally {
            actionMs.push(Math.round((performance.now() - startedAt) * 10) / 10);
          }
        }, signal));
        const finalAction = actions.at(-1)?.action;
        // The batch shares one settle before its screenshot, the 500 ms the Computer tool advertises.
        if (finalAction && finalAction !== "wait" && finalAction !== "screenshot") {
          await timer.measure("settle", () => new Promise((resolve) => setTimeout(resolve, COMPUTER_SETTLE_MS)));
        }
        try {
          const frame = await timer.measure("capture", () => captureDesktop(session.display, env, signal));
          timer.note("pngBytes", frame.length);
          return frame;
        } catch (error) {
          if (signal?.aborted) throw error;
          throw new Error(
            `All ${actions.length} requested desktop action(s) completed, but the resulting screenshot could not be captured. ` +
            `Do not replay those actions. Request a fresh screenshot to inspect the current state before continuing. ` +
            (error instanceof Error ? error.message : String(error))
          );
        }
      });
    } finally {
      timer.finish({ actionMs });
    }
  }

  async commandEnvironment(
    botId: string,
    cwd: string,
    options?: ScreenSessionOptions
  ): Promise<NodeJS.ProcessEnv> {
    const session = await this.readySession(botId, cwd, options);
    return { ...environment(this.home, session), ...AGENT_SEARCH_PATHS };
  }

  async withAgentBrowserInput<T>(
    botId: string,
    cwd: string,
    operation: (signal?: AbortSignal) => Promise<T>,
    options?: ScreenSessionOptions
  ): Promise<T> {
    const session = await this.readySession(botId, cwd, options);
    this.noteBrowserUse(botId);
    return this.withInput(session, "agent", operation);
  }

  async browserEndpointForAgent(
    botId: string,
    cwd: string,
    options?: ScreenSessionOptions
  ): Promise<string> {
    const session = await this.readySession(botId, cwd, options);
    this.assertAgentControl(session);
    this.noteBrowserUse(botId);
    const endpoint = `http://127.0.0.1:${session.browserDebugPort}`;
    const browserReady = await this.browserIsReady(endpoint);
    this.assertAgentControl(session);
    if (!browserReady) this.openApp(session, "chromium");
    for (let attempt = 0; attempt < 60; attempt += 1) {
      this.assertAgentControl(session);
      if (await this.browserIsReady(endpoint)) {
        this.assertAgentControl(session);
        if (session.browserProfileMode !== "isolated") {
          await this.browserBroker.attach(
            session.botId,
            session.browserDebugPort,
            session.profileDirectory,
            60
          );
        }
        return endpoint;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("Chromium did not expose its page-control endpoint");
  }

  /** Records that a bot's browser or desktop was used, for the next turn-end snapshot. */
  noteBrowserUse(botId: string): void {
    this.browserUse.add(botId);
  }

  /**
   * The profile directory name of a bot whose browser or desktop was used since
   * the last call, so a turn end snapshots only browsers that turn could have changed.
   */
  takeBrowserUse(botId: string): string | null {
    const session = this.sessions.get(botId);
    if (!this.browserUse.delete(botId) || !session) return null;
    if (session.browserProfileMode === "isolated") return null;
    return basename(session.profileDirectory);
  }

  async takeover(
    botId: string,
    cwd: string,
    active: boolean,
    options: {
      renew?: boolean;
      activity?: boolean;
      controlId?: string;
      generation?: number;
      force?: boolean;
      browserProfileMode?: BrowserProfileMode;
    } = {}
  ): Promise<ScreenStatus> {
    const session = await this.readySession(
      botId,
      cwd,
      options.browserProfileMode ? { browserProfileMode: options.browserProfileMode } : undefined
    );
    if (options.controlId || options.force || session.controlSession) {
      await this.controls.change(botId, active, options.controlId, options.generation, options.force === true,
        async (control, committed) => {
          if (!committed) {
            session.controlPending = true;
            await this.interruptAgentInput(session);
            return;
          }
          session.controlSession = control;
          session.controlPending = false;
          session.humanTakeoverUntil = 0;
          this.inputRevisions.set(session, (this.inputRevisions.get(session) ?? 0) + 1);
        });
      return this.statusFor(session);
    }
    const now = Date.now();
    if (!active) {
      session.humanTakeoverUntil = 0;
    } else if (options.renew) {
      // A heartbeat only extends a lease the user still holds. It never acquires one, so it
      // cannot revive a lease that was released or expired from idleness.
      if (humanHoldsLease(session)) {
        session.humanTakeoverUntil = now + TAKEOVER_TTL_MS;
        if (options.activity) session.humanActiveAt = now;
      }
    } else {
      const acquiring = !humanHoldsLease(session);
      session.humanTakeoverUntil = now + TAKEOVER_TTL_MS;
      session.humanActiveAt = now;
      if (acquiring) await this.interruptAgentInput(session);
    }
    return this.statusFor(session);
  }

  viewerMayInput(botId: string, control?: { controlId?: string; generation?: number }): boolean {
    const session = this.sessions.get(botId);
    if (!session || session.destroyed || session.controlPending) return false;
    if (session.controlSession) {
      return session.controlSession.id === control?.controlId && session.controlSession.generation === control?.generation;
    }
    return !control?.controlId && humanHoldsLease(session);
  }

  async pauseAgent(
    botId: string,
    cwd: string,
    paused: boolean,
    options?: ScreenSessionOptions
  ): Promise<ScreenStatus> {
    const session = await this.readySession(botId, cwd, options);
    session.agentInputPaused = paused;
    if (paused) await this.interruptAgentInput(session);
    return this.statusFor(session);
  }

  /**
   * Closes every bot browser before the computer exits. Docker only signals
   * the gateway, and a Chromium killed with the container never publishes its
   * profile, so its next launch would restore an older copy.
   */
  async shutdown(): Promise<void> {
    const browsers = [...this.sessions.values()].flatMap(
      ({ botId, browserProcess, browserProfileMode }) =>
        browserProcess && !processHasExited(browserProcess)
          ? [{ botId, browserProcess, isolated: browserProfileMode === "isolated" }]
          : []
    );
    // Share the latest sign-in state only for shared-mode browsers while they can still answer.
    await Promise.all(
      browsers
        .filter(({ isolated }) => !isolated)
        .map(({ botId }) => this.browserBroker.detach(botId))
    );
    const processes = browsers.map(({ browserProcess }) => browserProcess);
    for (const browser of processes) browser.kill("SIGTERM");
    await waitForProcessExit(processes, 5_000);
    const survivors = processes.filter((browser) => !processHasExited(browser));
    for (const browser of survivors) browser.kill("SIGKILL");
    await waitForProcessExit(survivors, 1_000);
    await Promise.allSettled(this.profilePublishes);
  }

  async destroy(botId: string): Promise<void> {
    this.destroyedBotIds.add(botId);
    await this.loadMappings();
    const session = this.sessions.get(botId);
    if (session) {
      const isolated = session.browserProfileMode === "isolated";
      session.destroyed = true;
      session.state = "failed";
      await this.interruptAgentInput(session);
      await this.inputQueues.get(session);
      if (!isolated) await this.browserBroker.detach(botId);
      const browser = session.browserProcess ?? this.exitedBrowsers.get(session);
      await stopProcesses(session);
      clearStoppedBrowserCaches(session.profileDirectory, browser);
      await removeDesktopMemory(botId);
      if (!isolated) await this.profileAuthority.publish(session.profileDirectory);
      await session.startPromise?.catch(() => undefined);
      this.sessions.delete(botId);
      await rm(session.runtimeDirectory, { recursive: true, force: true });
    }
    await this.controls.change(botId, false, undefined, undefined, true, async () => {});
    this.liveSlotByBot.delete(botId);
    this.browserProfileModeByBot.delete(botId);
    this.browserUse.delete(botId);
    if (this.slotByBot.delete(botId)) await this.persistMappings();
  }

  /**
   * Releases active desktop/VNC sessions and browser processes during environment drain or wipe.
   * When `skipPublish` is true (e.g. during wipe), stopped profiles are never published back to
   * the shared `BrowserProfileAuthority`.
   */
  async releaseSessions(
    options: { botIds?: readonly string[]; skipPublish?: boolean } = {}
  ): Promise<{ releasedBotIds: string[]; releasedCount: number }> {
    const filter = options.botIds && options.botIds.length > 0 ? new Set(options.botIds) : null;
    const targetBotIds = filter
      ? [...this.sessions.keys()].filter((botId) => filter.has(botId))
      : [...this.sessions.keys()];

    const releasedBotIds: string[] = [];
    for (const botId of targetBotIds) {
      const session = this.sessions.get(botId);
      if (!session) continue;
      const isolated = session.browserProfileMode === "isolated";
      session.destroyed = true;
      session.state = "failed";
      session.humanTakeoverUntil = 0;
      session.controlSession = null;
      session.controlPending = false;
      await this.interruptAgentInput(session);
      await this.inputQueues.get(session);
      if (!isolated) await this.browserBroker.detach(botId).catch(() => undefined);
      const browser = session.browserProcess ?? this.exitedBrowsers.get(session);
      await stopProcesses(session);
      clearStoppedBrowserCaches(session.profileDirectory, browser);
      await removeDesktopMemory(botId).catch(() => undefined);
      if (!options.skipPublish && !isolated) {
        await this.profileAuthority.publish(session.profileDirectory).catch(() => undefined);
      }
      await session.startPromise?.catch(() => undefined);
      this.sessions.delete(botId);
      this.liveSlotByBot.delete(botId);
      this.browserUse.delete(botId);
      await rm(session.runtimeDirectory, { recursive: true, force: true }).catch(() => undefined);
      await this.controls
        .change(botId, false, undefined, undefined, true, async () => {})
        .catch(() => undefined);
      releasedBotIds.push(botId);
    }

    if (filter) {
      for (const botId of filter) {
        if (!releasedBotIds.includes(botId)) {
          await this.controls
            .change(botId, false, undefined, undefined, true, async () => {})
            .catch(() => undefined);
        }
      }
    }

    return { releasedBotIds, releasedCount: releasedBotIds.length };
  }

  /** Deletes only one bot's isolated Chromium profile directory. Never swallows I/O errors. */
  async wipeIsolatedProfile(botId: string): Promise<boolean> {
    const directory = this.isolatedProfileDirectory(botId);
    const present = await stat(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    this.browserProfileModeByBot.delete(botId);
    if (!present) return false;
    await rm(directory, { recursive: true, force: true });
    return true;
  }

  /**
   * Wipes all shared (`chrome-profile*`) and isolated browser profiles, window mappings,
   * and persisted human-control leases on this computer. Never swallows I/O errors.
   */
  async wipeAllBrowserProfiles(): Promise<void> {
    await Promise.allSettled(this.profilePublishes);
    const homeEntries = await readdir(this.home, { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      }
    );
    for (const entry of homeEntries) {
      if (/^chrome-profile(?:-\d+)?$/.test(entry.name)) {
        await rm(join(this.home, entry.name), { recursive: true, force: true });
      }
    }
    await rm(this.isolatedProfilesRoot, { recursive: true, force: true });
    await rm(this.mappingPath, { force: true });
    await rm(join(this.stateRoot, "computer-control.json"), { force: true });
    this.slotByBot.clear();
    this.liveSlotByBot.clear();
    this.destroyedBotIds.clear();
    this.browserProfileModeByBot.clear();
    this.browserUse.clear();
    this.loaded = false;
  }

  private readySession(
    botId: string,
    cwd: string,
    options?: ScreenSessionOptions
  ): Promise<ScreenSession> {
    // Concurrent inputs must cross the same readiness barrier in arrival order.
    // Separate health probes can finish out of order before withInput queues them.
    const existing = this.readySessions.get(botId);
    if (existing) {
      if (options?.browserProfileMode) {
        const current = this.sessions.get(botId);
        const currentMode = current?.browserProfileMode ?? this.browserProfileModeByBot.get(botId);
        if (currentMode && currentMode !== options.browserProfileMode) {
          return Promise.reject(
            new Error(
              `Browser profile mode mismatch for bot ${botId}: active=${currentMode}, requested=${options.browserProfileMode}`
            )
          );
        }
      }
      return existing;
    }
    const pending = this.ensure(botId, cwd, options).then(() => {
      const session = this.sessions.get(botId);
      if (!session || session.state !== "ready") {
        throw new Error(session?.error ?? "Graphical screen is unavailable");
      }
      return session;
    });
    this.readySessions.set(botId, pending);
    const clear = () => {
      if (this.readySessions.get(botId) === pending) this.readySessions.delete(botId);
    };
    void pending.then(clear, clear);
    return pending;
  }

  private assertViewerControl(session: ScreenSession, control?: Partial<ComputerControl>): void {
    if (session.controlPending) throw new Error("Computer control is changing; try again");
    if (session.controlSession && (control?.id !== session.controlSession.id || control?.generation !== session.controlSession.generation)) {
      throw new Error("Take control on this device before sending input");
    }
    if (control?.id && !session.controlSession) throw new Error("Computer control has changed; take control again");
  }

  private assertAgentControl(session: ScreenSession): void {
    if (session.agentInputPaused) throw new Error("Agent graphical input is paused");
    if (humanHoldsLease(session)) {
      throw new Error("The user currently holds the graphical input lease");
    }
  }

  private withInput<T>(
    session: ScreenSession,
    actor: "agent" | "human",
    operation: (signal?: AbortSignal) => Promise<T>
  ): Promise<T> {
    const revision = this.inputRevisions.get(session) ?? 0;
    const result = (this.inputQueues.get(session) ?? Promise.resolve()).then(async () => {
      this.assertNotDestroyed(session);
      if (actor === "human") {
        this.inputRevisions.set(session, (this.inputRevisions.get(session) ?? 0) + 1);
      }
      let controller: AbortController | undefined;
      if (actor === "agent") {
        this.assertAgentControl(session);
        if (revision !== (this.inputRevisions.get(session) ?? 0)) {
          throw new Error("Graphical control changed; inspect the screen before retrying input");
        }
        controller = new AbortController();
        this.activeAgentInput.set(session, controller);
      }
      try {
        return await operation(controller?.signal);
      } finally {
        if (controller) this.activeAgentInput.delete(session);
      }
    });
    this.inputQueues.set(
      session,
      result.then(
        () => undefined,
        () => undefined
      )
    );
    return result;
  }

  private async interruptAgentInput(session: ScreenSession): Promise<void> {
    this.inputRevisions.set(session, (this.inputRevisions.get(session) ?? 0) + 1);
    const controller = this.activeAgentInput.get(session);
    if (controller) {
      controller.abort(new Error("Agent graphical input interrupted by a control change"));
      await this.inputQueues.get(session);
    }
  }

  private async browserIsReady(endpoint: string): Promise<boolean> {
    try {
      const response = await fetch(`${endpoint}/json/version`, {
        signal: AbortSignal.timeout(250),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  private async startSession(session: ScreenSession): Promise<void> {
    this.assertNotDestroyed(session);
    session.state = "starting";
    session.error = null;
    this.assertNotDestroyed(session);
    const isolated = session.browserProfileMode === "isolated";
    const browser = session.browserProcess ?? this.exitedBrowsers.get(session);
    const stoppedOwnedBrowser = Boolean(
      session.browserProcess && session.browserProcess.exitCode === null
    );
    if (!isolated) await this.browserBroker.detach(session.botId);
    await stopProcesses(session);
    clearStoppedBrowserCaches(session.profileDirectory, browser);
    await removeDesktopMemory(session.botId);
    try {
      await this.prepareAgentDirectory(session.profileDirectory, 0o770);
      if (!isolated) {
        if (stoppedOwnedBrowser) await this.profileAuthority.publish(session.profileDirectory);
        else await this.profileAuthority.seedIfEmpty(session.profileDirectory);
        await this.profileAuthority.prepare(session.profileDirectory);
      }
      await prepareDownloadPreferences(session.profileDirectory, this.home);
      // The supervisor writes copied profile files, and the home volume's init
      // container re-owns everything, so hand the profile back to the runner.
      await assignAgentOwnership([session.profileDirectory], true);
      await prepareOfficeProfile(session.profileDirectory);
      // Chromium's profile survives container restarts, but its process-singleton
      // markers do not. Clear only those ephemeral locks before recreating the
      // bot's desktop; history, cookies, and the rest of the profile stay durable.
      await Promise.all(
        ["SingletonCookie", "SingletonLock", "SingletonSocket"].map((entry) =>
          rm(join(session.profileDirectory, entry), { force: true, recursive: true })
        )
      );
      this.assertNotDestroyed(session);
      await rm(session.runtimeDirectory, { recursive: true, force: true });
      await this.prepareAgentDirectory(session.runtimeDirectory, 0o700);
      session.viewerPassword = createViewerPassword();
      const viewerPasswordPath = join(session.runtimeDirectory, "viewer-password");
      await writeFile(viewerPasswordPath, `${session.viewerPassword}\n`, { mode: 0o600 });
      await cp(DESKTOP_CONFIG_ROOT, join(session.runtimeDirectory, "config"), {
        recursive: true,
      });
      await mkdir(join(session.runtimeDirectory, "cache"), { recursive: true });
      await mkdir(join(session.runtimeDirectory, "data"), { recursive: true });
      await assignAgentOwnership([session.runtimeDirectory], true);
      // Concurrent Xvfb processes race when creating their shared socket directory.
      await mkdir("/tmp/.X11-unix", { recursive: true, mode: 0o1777 });
      // mkdir applies the supervisor's restrictive umask; X servers run as runner.
      await chmod("/tmp/.X11-unix", 0o1777);
      this.assertNotDestroyed(session);
      const display = `:${session.display}`;
      const xvfb = this.spawnLongLived(
        "Xvfb",
        [
          display,
          "-screen",
          "0",
          `${session.width ?? WIDTH}x${session.height ?? HEIGHT}x24`,
          "-nolisten",
          "tcp",
          "-ac",
        ],
        session,
        environment(this.home, session),
        "/workspace",
        true
      );
      await this.waitForEndpoint(
        async () => {
          // A container restart can retain the previous X socket. Probe the
          // server itself before starting clients on the restored display.
          try {
            await run("xset", ["-display", display, "q"], {
              env: environment(this.home, session),
              signal: AbortSignal.timeout(1_000),
            });
            return true;
          } catch {
            return false;
          }
        },
        `Virtual display :${session.display}`,
        session,
        xvfb
      );
      this.assertNotDestroyed(session);
      const env = environment(this.home, session);
      const dbus = this.spawnLongLived(
        "dbus-daemon",
        [
          "--session",
          `--address=unix:path=${join(session.runtimeDirectory, "bus")}`,
          "--nofork",
          "--nopidfile",
        ],
        session,
        env,
        "/workspace",
        true
      );
      await this.waitForEndpoint(
        () => exists(join(session.runtimeDirectory, "bus")),
        "D-Bus session bus",
        session,
        dbus
      );
      this.assertNotDestroyed(session);
      await run("xsetroot", ["-solid", "#242629"], { env });
      // xfconf is D-Bus activated on Debian; xfconfd intentionally lives outside PATH.
      this.spawnLongLived("xfsettingsd", ["--replace"], session, env, "/workspace", true);
      this.spawnLongLived(
        "xfwm4",
        ["--replace", "--compositor=on"],
        session,
        env,
        "/workspace",
        true
      );
      await new Promise((resolve) => setTimeout(resolve, 350));
      this.assertNotDestroyed(session);
      this.spawnLongLived("xfdesktop", ["--disable-wm-check"], session, env, "/workspace", true);
      this.spawnLongLived("xfce4-panel", ["--disable-wm-check"], session, env, "/workspace", true);
      const vnc = this.spawnLongLived(
        "x11vnc",
        [
          "-display",
          display,
          "-rfbport",
          String(session.rfbPort),
          "-localhost",
          "-forever",
          "-shared",
          "-passwdfile",
          `rm:${viewerPasswordPath}`,
          "-noxdamage",
          "-nonap",
          "-wait",
          "10",
          "-defer",
          "10",
          "-repeat",
          "-quiet",
        ],
        session,
        env,
        "/workspace",
        true
      );
      const viewer = this.spawnLongLived(
        "/usr/share/novnc/utils/novnc_proxy",
        ["--listen", `0.0.0.0:${session.viewerPort}`, "--vnc", `127.0.0.1:${session.rfbPort}`],
        session,
        env,
        "/workspace",
        true
      );
      await Promise.all([
        this.waitForEndpoint(() => tcpPortAccepts(session.rfbPort), "VNC server", session, vnc),
        this.waitForEndpoint(
          () => viewerHttpResponds(session.viewerPort),
          "noVNC viewer",
          session,
          viewer
        ),
      ]);
      this.assertSessionStarting(session);
      // A listening VNC endpoint can precede XFCE's first painted frame. Do
      // not hand a native-only worker a black screen without its launchers.
      await this.waitForEndpoint(async () => {
        try {
          await run("xdotool", ["search", "--onlyvisible", "--class", "xfce4-panel"], { env, signal: AbortSignal.timeout(1_000) });
          const mean = Number((await run("import", ["-display", display, "-window", "root", "-format", "%[fx:mean]", "info:"], { env, captureStdout: true, signal: AbortSignal.timeout(2_000) })).toString().trim());
          return Number.isFinite(mean) && mean > 0;
        } catch { return false; }
      }, "Desktop renderer", session, vnc);
      session.lastHealthCheckAt = Date.now();
      session.state = "ready";
    } catch (error) {
      session.state = "failed";
      session.error = error instanceof Error ? error.message : String(error);
      await stopProcesses(session);
      throw error;
    }
  }

  private assertNotDestroyed(session: ScreenSession): void {
    if (session.destroyed || this.destroyedBotIds.has(session.botId)) {
      throw new Error("Graphical screen was destroyed");
    }
  }

  private assertSessionStarting(session: ScreenSession): void {
    this.assertNotDestroyed(session);
    if (session.state === "failed") {
      throw new Error(session.error ?? "Graphical screen failed while starting");
    }
  }

  private openApp(session: ScreenSession, app: "chromium" | "thunar" | "terminal"): ChildProcess {
    const env = environment(this.home, session);
    if (app === "chromium") {
      if (session.browserProcess && session.browserProcess.exitCode === null) {
        return session.browserProcess;
      }
      clearStoppedBrowserCaches(session.profileDirectory, this.exitedBrowsers.get(session));
      this.exitedBrowsers.delete(session);
      const child = this.spawnLongLived(
        "google-chrome",
        [
          "--no-sandbox",
          "--test-type",
          "--disable-dev-shm-usage",
          "--disk-cache-size=134217728",
          "--no-first-run",
          "--disable-default-apps",
          "--password-store=basic",
          "--hide-crash-restore-bubble",
          "--disable-features=Translate",
          ...managedBrowserNetworkArguments(),
          `--user-data-dir=${session.profileDirectory}`,
          "--remote-debugging-address=127.0.0.1",
          "--remote-allow-origins=*",
          `--remote-debugging-port=${session.browserDebugPort}`,
          "--new-window",
          "about:blank",
        ],
        session,
        env
      );
      session.browserProcess = child;
      const isolated = session.browserProfileMode === "isolated";
      child.once("exit", () => {
        if (session.browserProcess === child) {
          this.exitedBrowsers.set(session, child);
          session.browserProcess = null;
        }
        if (isolated) return;
        const published = this.browserBroker
          .detach(session.botId)
          .then(() => this.profileAuthority.publish(session.profileDirectory));
        this.profilePublishes.add(published);
        void published.finally(() => this.profilePublishes.delete(published));
      });
      if (!isolated) {
        void this.browserBroker.attach(
          session.botId,
          session.browserDebugPort,
          session.profileDirectory,
          60
        );
      }
      return child;
    }
    if (app === "thunar") {
      return this.spawnLongLived("thunar", [session.cwd], session, env);
    }
    return this.spawnLongLived("xfce4-terminal", ["--disable-server"], session, { ...env, ...AGENT_SEARCH_PATHS }, session.cwd);
  }

  private spawnLongLived(
    command: string,
    args: string[],
    session: ScreenSession,
    env = environment(this.home, session),
    cwd = "/workspace",
    critical = false
  ): ChildProcess {
    const child = spawn(command, args, {
      cwd,
      env,
      ...agentProcessIdentity(),
      stdio: "ignore",
    });
    session.processes.push(child);
    child.once("error", (error) => {
      const tracked = removeProcess(session, child);
      if (critical && tracked) {
        failSession(session, `${command} failed to start: ${error.message}`);
      }
    });
    child.once("exit", () => {
      const tracked = removeProcess(session, child);
      if (critical && tracked) failSession(session, `${command} exited unexpectedly`);
    });
    return child;
  }

  private async prepareAgentDirectory(path: string, mode: number): Promise<void> {
    await mkdir(path, { recursive: true, mode });
    const identity = agentProcessIdentity();
    if (identity.uid !== undefined && identity.gid !== undefined) {
      await chown(path, identity.uid, identity.gid);
    }
  }

  private async waitForEndpoint(
    probe: () => Promise<boolean>,
    label: string,
    session: ScreenSession,
    process: ChildProcess
  ): Promise<void> {
    const deadline = Date.now() + ENDPOINT_STARTUP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      this.assertNotDestroyed(session);
      if (session.state === "failed") throw new Error(session.error ?? `${label} failed to start`);
      if (processHasExited(process)) throw new Error(`${label} exited before becoming ready`);
      if (await probe()) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`${label} did not become ready`);
  }

  private statusFor(session: ScreenSession): ScreenStatus {
    const isolated = session.browserProfileMode === "isolated";
    return {
      botId: session.botId,
      state: session.state,
      width: session.width ?? WIDTH,
      height: session.height ?? HEIGHT,
      display: session.display,
      viewerPort: session.viewerPort,
      viewerPassword: session.viewerPassword,
      humanTakeover: humanHoldsLease(session),
      controlSession: session.controlSession ?? null,
      controlPending: session.controlPending ?? false,
      agentInputPaused: session.agentInputPaused,
      apps: ["chromium", "thunar", "terminal"],
      browserProfileMode: isolated ? "isolated" : "shared",
      browserProfileScope: isolated ? "bot" : "computer",
      browserSessionScope: isolated ? "bot" : "computer",
      browserSessionMechanism: isolated ? "isolated-profile" : "shared-profiles",
      browserStateCoverage: [
        "cookies",
        "local-storage",
        "indexed-db",
        "service-workers",
        "cache-storage",
        "extensions",
        "saved-passwords",
        "client-certificates",
        "settings",
        "bookmarks",
        "history",
      ],
      browserTargetRouting: "bot-owned-tabs",
      error: session.error,
    };
  }

  private async loadMappings(): Promise<void> {
    if (this.loaded) return;
    if (!this.loading) {
      this.loading = this.readMappings().finally(() => {
        this.loading = null;
      });
    }
    await this.loading;
  }

  private async readMappings(): Promise<void> {
    await mkdir(this.stateRoot, { recursive: true });
    try {
      const parsed = JSON.parse(await readFile(this.mappingPath, "utf8")) as Record<string, number>;
      for (const [botId, slot] of Object.entries(parsed)) {
        if (Number.isSafeInteger(slot) && slot >= 0 && slot < Number.MAX_SAFE_INTEGER) {
          this.slotByBot.set(botId, slot);
        }
      }
    } catch {
      // The first run has no mapping. Corrupt mappings are rebuilt as screens are requested.
    }
    this.loaded = true;
  }

  private async allocateSlot(
    botId: string,
    options: { isolated?: boolean } = {}
  ): Promise<number> {
    const existing = this.liveSlotByBot.get(botId);
    if (existing !== undefined) return existing;
    let allocated = -1;
    const allocation = this.allocation.then(async () => {
      const reserved = this.liveSlotByBot.get(botId);
      if (reserved !== undefined) {
        allocated = reserved;
        return;
      }
      const used = new Set(this.liveSlotByBot.values());
      const profileSlot = this.slotByBot.get(botId);
      // Live displays are independent of profile directories, so dormant
      // profiles never occupy ports and a bot keeps its profile across slots.
      for (let slot = 0; slot < MAX_SCREENS; slot += 1) {
        if (!used.has(slot)) { allocated = slot; break; }
      }
      if (allocated < 0) throw new Error(`OutcomeGo supports at most ${MAX_SCREENS} live screens`);
      this.liveSlotByBot.set(botId, allocated);
      if (!options.isolated && profileSlot === undefined) {
        const profiles = new Set(this.slotByBot.values());
        let nextProfile = 0;
        while (profiles.has(nextProfile)) nextProfile += 1;
        this.slotByBot.set(botId, nextProfile);
        try { await this.persistMappings(); }
        catch (error) {
          this.slotByBot.delete(botId);
          this.liveSlotByBot.delete(botId);
          throw error;
        }
      }
    });
    this.allocation = allocation.catch(() => undefined);
    await allocation;
    return allocated;
  }

  private async persistMappings(): Promise<void> {
    const persist = this.mappingWrites.then(async () => {
      const temporary = `${this.mappingPath}.${randomBytes(6).toString("hex")}.tmp`;
      try {
        await writeFile(
          temporary,
          `${JSON.stringify(Object.fromEntries(this.slotByBot), null, 2)}\n`,
          {
            mode: 0o600,
          }
        );
        await rename(temporary, this.mappingPath);
      } finally {
        await rm(temporary, { force: true });
      }
    });
    this.mappingWrites = persist.catch(() => undefined);
    await persist;
  }
}

export type { ScreenStatus } from "./screen/types";
