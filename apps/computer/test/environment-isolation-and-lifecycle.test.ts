import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPUTER_API_PATHS } from "@outcomego/contracts/service-protocol";
import { BotAgentStore } from "../src/bot-agent-store";
import { BoxStoreSync } from "../src/box-store-sync";
import { BrowserBroker } from "../src/browser/broker";
import { BrowserProfileAuthority } from "../src/browser/profile-authority";
import { formatComputerNetworkPolicyStatus, startComputerNetworkPolicy } from "../src/computer-network-policy";
import {
  enforceEnvironmentRequestGate,
  handleRuntimeDrain,
  handleRuntimeWipeUserState,
  type EnvironmentControlDeps,
} from "../src/environment-control-routes";
import {
  BROWSER_PROFILE_MODE_HEADER,
  CONTROL_EPOCH_HEADER,
  DESKTOP_REQUIRED_HEADER,
  DIRECTORY_SCOPE_HEADER,
  EnvironmentLifecycleManager,
  extractRequestIsolationContext,
} from "../src/environment-lifecycle";
import { NativeToolExecutor } from "../src/native-tool-executor";
import { PathContainmentError, resolveDirectoryScopeRoot, resolveScopedWorkspacePath } from "../src/paths";
import { RuntimeTools } from "../src/runtime/tools";
import type { ActiveTurn } from "../src/runtime/types";
import { ScreenBroker } from "../src/screen-broker";
import type { ScreenSession } from "../src/screen/types";
import { TranscriptMirror } from "../src/transcript-mirror";

const tempRoots: string[] = [];
const activeServers: Array<{ stop: (closeActiveConnections?: boolean) => void }> = [];

const createTempRoot = async (prefix: string): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
};

const pathExists = async (target: string): Promise<boolean> =>
  stat(target)
    .then(() => true)
    .catch(() => false);

afterEach(async () => {
  for (const server of activeServers.splice(0)) {
    server.stop(true);
  }
  for (const dir of tempRoots.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("017.5 control epoch monotonicity and lifecycle gating", () => {
  test("initializes from env, rejects stale epochs with 409, advances monotonically, and persists across restarts", async () => {
    const root = await createTempRoot("outcomego-epoch-");
    const statePath = join(root, "control-epoch.json");

    const manager = new EnvironmentLifecycleManager({
      statePath,
      env: { OUTCOMEGO_CONTROL_TOKEN_EPOCH: "3" },
    });
    await manager.load();
    expect(manager.currentControlEpoch).toBe(3);
    expect(manager.lifecycleMode).toBe("active");

    // Personal-space request without X-OutcomeGo-Control-Epoch header passes transparently.
    const personalReq = new Request("http://computer.local/v1/turns", { method: "POST" });
    expect(manager.validateRequestEpoch(personalReq)).toEqual({
      ok: true,
      currentControlEpoch: 3,
      suppliedEpoch: null,
      advanced: false,
    });

    // Malformed header fails with 400.
    const invalidReq = new Request("http://computer.local/v1/turns", {
      method: "POST",
      headers: { [CONTROL_EPOCH_HEADER]: "0" },
    });
    expect(manager.validateRequestEpoch(invalidReq)).toEqual({
      ok: false,
      status: 400,
      error: "invalid_control_token_epoch",
      currentControlEpoch: 3,
    });

    // Stale epoch (< current) rejected with 409.
    const staleReq = new Request("http://computer.local/v1/turns", {
      method: "POST",
      headers: { [CONTROL_EPOCH_HEADER]: "2" },
    });
    expect(manager.validateRequestEpoch(staleReq)).toEqual({
      ok: false,
      status: 409,
      error: "env_control_token_epoch_stale",
      currentControlEpoch: 3,
    });

    // Conflicting higher header + stale body rejects without advancing state.
    const conflictingReq = new Request("http://computer.local/v1/runtime/drain", {
      method: "POST",
      headers: { [CONTROL_EPOCH_HEADER]: "7" },
    });
    expect(manager.validateRequestEpoch(conflictingReq, 2)).toEqual({
      ok: false,
      status: 409,
      error: "env_control_token_epoch_stale",
      currentControlEpoch: 3,
    });
    expect(manager.currentControlEpoch).toBe(3);

    // Higher valid epoch advances and persists.
    const advanceReq = new Request("http://computer.local/v1/turns", {
      method: "POST",
      headers: { [CONTROL_EPOCH_HEADER]: "5" },
    });
    expect(manager.validateRequestEpoch(advanceReq)).toEqual({
      ok: true,
      currentControlEpoch: 5,
      suppliedEpoch: 5,
      advanced: true,
    });
    await manager.flushPersistence();

    // Previous epoch 3 is now stale.
    const nowStale = new Request("http://computer.local/v1/turns", {
      method: "POST",
      headers: { [CONTROL_EPOCH_HEADER]: "3" },
    });
    expect(manager.validateRequestEpoch(nowStale)).toEqual({
      ok: false,
      status: 409,
      error: "env_control_token_epoch_stale",
      currentControlEpoch: 5,
    });

    // Reloading after process restart preserves monotonic epoch 5.
    const restarted = new EnvironmentLifecycleManager({
      statePath,
      env: { OUTCOMEGO_CONTROL_TOKEN_EPOCH: "2" },
    });
    await restarted.load();
    expect(restarted.currentControlEpoch).toBe(5);
  });

  test("rejects new turns, screens, VNC takeover, and workspace mutations during draining/wiped while allowing health and drain/wipe retries", () => {
    const lifecycle = new EnvironmentLifecycleManager({ initialEpoch: 4 });
    lifecycle.enterDraining("host_switch");

    for (const [method, pathname] of [
      ["POST", "/v1/turns"],
      ["POST", "/v1/infer"],
      ["GET", "/v1/screens/bot-1"],
      ["GET", "/v1/screens/bot-1/stream"],
      ["GET", "/v1/screens/bot-1/frame"],
      ["POST", "/v1/screens/bot-1/takeover"],
      ["POST", "/v1/screens/bot-1/actions"],
      ["PUT", "/v1/workspaces/bot-1"],
      ["PUT", "/v1/directories"],
    ] as const) {
      const gate = enforceEnvironmentRequestGate(
        new Request(`http://computer.local${pathname}`, { method }),
        pathname,
        lifecycle
      );
      expect(gate).not.toBeNull();
      expect(gate!.status).toBe(409);
    }

    for (const [method, pathname] of [
      ["GET", "/health/live"],
      ["GET", "/health"],
      ["GET", "/health/authenticated"],
      ["GET", "/v1/computer-network-policy"],
      ["GET", "/v1/runtime/lifecycle"],
      ["POST", "/v1/runtime/drain"],
      ["POST", "/v1/runtime/wipe-user-state"],
      ["POST", "/v1/turns/run-1/cancel"],
      ["DELETE", "/v1/screens/bot-1"],
    ] as const) {
      const gate = enforceEnvironmentRequestGate(
        new Request(`http://computer.local${pathname}`, { method }),
        pathname,
        lifecycle
      );
      expect(gate).toBeNull();
    }
  });
});

describe("017.5 isolated directory scope, browser profile, and headless turns", () => {
  test("extracts isolation headers/fields and keeps personal default as shared", () => {
    const personal = extractRequestIsolationContext(
      new Request("http://computer.local/v1/turns", { method: "POST" }),
      {}
    );
    expect(personal).toEqual({ browserProfileMode: "shared" });

    const isolated = extractRequestIsolationContext(
      new Request("http://computer.local/v1/turns", {
        method: "POST",
        headers: {
          [BROWSER_PROFILE_MODE_HEADER]: "isolated",
          [DIRECTORY_SCOPE_HEADER]: "bots/finance-bot",
          [DESKTOP_REQUIRED_HEADER]: "false",
          [CONTROL_EPOCH_HEADER]: "9",
        },
      }),
      {}
    );
    expect(isolated).toEqual({
      browserProfileMode: "isolated",
      directoryScope: "bots/finance-bot",
      desktopRequired: false,
      controlTokenEpoch: 9,
    });
  });

  test("isolated browser profile never hydrates from nor pollutes BrowserProfileAuthority or BrowserBroker", async () => {
    const home = await createTempRoot("outcomego-isolated-browser-");
    const authority = new BrowserProfileAuthority(home);

    // Seed global shared BrowserProfileAuthority with sensitive shared login state.
    const seedProfile = join(home, "seed-shared-profile");
    await mkdir(join(seedProfile, "Default"), { recursive: true });
    await writeFile(join(seedProfile, "Default", "Bookmarks"), '{"shared":"global-login-cookie"}');
    await authority.publish(seedProfile);

    // Fake chromium binary that writes isolated extension settings on clean SIGTERM exit.
    const fakeBrowser = join(home, "google-chrome");
    await writeFile(
      fakeBrowser,
      `#!/bin/sh
for arg in "$@"; do case "$arg" in --user-data-dir=*) profile="\${arg#--user-data-dir=}" ;; esac; done
settings="$profile/Default/Local Extension Settings/isolated-ext"
trap 'mkdir -p "$settings" && echo isolated-secret > "$settings/000001.log"; exit 0' TERM
touch "$profile/started"
while :; do sleep 1 & wait $!; done
`,
      { mode: 0o755 }
    );

    let brokerAttachCalls = 0;
    let brokerDetachCalls = 0;
    let authorityPrepareCalls = 0;
    let authorityPublishCalls = 0;
    let authoritySeedCalls = 0;

    const broker = new ScreenBroker(home);
    const internals = broker as unknown as {
      sessions: Map<string, ScreenSession>;
      browserBroker: { attach: () => Promise<void>; detach: () => Promise<void> };
      profileAuthority: BrowserProfileAuthority;
      startSession: (session: ScreenSession) => Promise<void>;
      spawnLongLived: (command: string, args: string[], session: ScreenSession) => ReturnType<typeof spawn>;
    };

    const originalPrepare = internals.profileAuthority.prepare.bind(internals.profileAuthority);
    const originalPublish = internals.profileAuthority.publish.bind(internals.profileAuthority);
    const originalSeed = internals.profileAuthority.seedIfEmpty.bind(internals.profileAuthority);
    internals.profileAuthority.prepare = async (dir) => {
      authorityPrepareCalls += 1;
      return originalPrepare(dir);
    };
    internals.profileAuthority.publish = async (dir) => {
      authorityPublishCalls += 1;
      return originalPublish(dir);
    };
    internals.profileAuthority.seedIfEmpty = async (dir) => {
      authoritySeedCalls += 1;
      return originalSeed(dir);
    };
    internals.browserBroker = {
      attach: async () => {
        brokerAttachCalls += 1;
      },
      detach: async () => {
        brokerDetachCalls += 1;
      },
    };
    internals.startSession = async (session: ScreenSession) => {
      // Run the real profile-preparation guard logic without requiring Xvfb on macOS.
      await mkdir(session.profileDirectory, { recursive: true });
      if (session.browserProfileMode !== "isolated") {
        await internals.profileAuthority.seedIfEmpty(session.profileDirectory);
        await internals.profileAuthority.prepare(session.profileDirectory);
      }
      session.state = "ready";
      session.lastHealthCheckAt = Date.now();
    };
    internals.spawnLongLived = (_command: string, args: string[], session: ScreenSession) => {
      const child = spawn(fakeBrowser, args, { stdio: "ignore" });
      session.processes.push(child);
      return child;
    };

    const status = await broker.act(
      "finance-bot",
      "/workspace/bots/finance-bot",
      { action: "open_app", app: "chromium" },
      "human",
      undefined,
      { browserProfileMode: "isolated" }
    );

    expect(status.browserProfileMode).toBe("isolated");
    expect(status.browserProfileScope).toBe("bot");
    expect(status.browserSessionScope).toBe("bot");
    expect(status.browserSessionMechanism).toBe("isolated-profile");

    const isolatedProfileDir = broker.isolatedProfileDirectory("finance-bot");
    expect(isolatedProfileDir).toBe(join(home, ".outcomego", "isolated-browser-profiles", "finance-bot"));
    expect(internals.sessions.get("finance-bot")?.profileDirectory).toBe(isolatedProfileDir);

    // Wait for fake chromium to start.
    const startedMarker = join(isolatedProfileDir, "started");
    for (let i = 0; i < 40 && !(await pathExists(startedMarker)); i += 1) {
      await Bun.sleep(50);
    }
    expect(await pathExists(startedMarker)).toBe(true);

    // Must NOT hydrate global shared bookmarks into isolated profile.
    expect(await pathExists(join(isolatedProfileDir, "Default", "Bookmarks"))).toBe(false);
    // Must NOT pollute `.sand-window-assignments.json` or shared `chrome-profile`.
    expect(await pathExists(join(home, "chrome-profile"))).toBe(false);
    expect(await pathExists(join(home, ".sand-window-assignments.json"))).toBe(false);
    // Must NOT expose isolated profile to shared turn-end snapshot.
    expect(broker.takeBrowserUse("finance-bot")).toBeNull();
    // Mode mismatch on an active isolated session must fail closed.
    await expect(
      broker.status("finance-bot", "/workspace/bots/finance-bot", { browserProfileMode: "shared" })
    ).rejects.toThrow(/Browser profile mode mismatch/);

    // Shutdown & destroy must NOT publish isolated data back to BrowserProfileAuthority or BrowserBroker.
    await broker.shutdown();
    expect(
      await readFile(
        join(isolatedProfileDir, "Default", "Local Extension Settings", "isolated-ext", "000001.log"),
        "utf8"
      )
    ).toBe("isolated-secret\n");
    await broker.destroy("finance-bot");

    expect(authorityPrepareCalls).toBe(0);
    expect(authoritySeedCalls).toBe(0);
    expect(authorityPublishCalls).toBe(0);
    expect(brokerAttachCalls).toBe(0);
    expect(brokerDetachCalls).toBe(0);
    expect(
      await pathExists(
        join(
          home,
          ".outcomego",
          "browser-profile-authority",
          "current",
          "profile",
          "Default",
          "Local Extension Settings",
          "isolated-ext"
        )
      )
    ).toBe(false);
  });

  test("enforces directoryScope containment on path resolution, Read, symlinks, and Shell", async () => {
    const root = await createTempRoot("outcomego-scope-");
    const workspaceRoot = join(root, "workspace");
    const agentDir = join(root, "agent");
    const financeDir = join(workspaceRoot, "bots", "finance");
    const siblingDir = join(workspaceRoot, "bots", "other-bot");
    await mkdir(financeDir, { recursive: true });
    await mkdir(siblingDir, { recursive: true });
    await mkdir(agentDir, { recursive: true });

    const ownFile = join(financeDir, "ledger.txt");
    const siblingFile = join(siblingDir, "secret.txt");
    const escapeLink = join(financeDir, "escape-link.txt");
    await writeFile(ownFile, "Q4-OK\n");
    await writeFile(siblingFile, "OTHER-BOT-SECRET\n");
    await symlink(siblingFile, escapeLink);

    const scopeRoot = resolveDirectoryScopeRoot("bots/finance", workspaceRoot);
    expect(scopeRoot).toBe(financeDir);
    expect(
      resolveDirectoryScopeRoot("default:00000000-0000-0000-0000-000000000001", workspaceRoot)
    ).toBe(workspaceRoot);
    expect(
      resolveScopedWorkspacePath(
        workspaceRoot,
        workspaceRoot,
        "default:00000000-0000-0000-0000-000000000001"
      )
    ).toBe(workspaceRoot);
    expect(() =>
      resolveScopedWorkspacePath("/etc/passwd", workspaceRoot, "default:00000000-0000-0000-0000-000000000001")
    ).toThrow(PathContainmentError);
    expect(resolveScopedWorkspacePath("ledger.txt", workspaceRoot, "bots/finance")).toBe(ownFile);
    expect(() =>
      resolveScopedWorkspacePath("../other-bot/secret.txt", workspaceRoot, "bots/finance")
    ).toThrow(PathContainmentError);
    expect(() =>
      resolveScopedWorkspacePath(workspaceRoot, workspaceRoot, "bots/finance")
    ).toThrow(PathContainmentError);

    const executor = new NativeToolExecutor({ agentDir, controlToken: "test-token" });

    // Allowed read within scope succeeds.
    const okRead = await executor.read({ path: "ledger.txt" }, financeDir, scopeRoot);
    expect((okRead.content[0] as { text?: string }).text).toContain("Q4-OK");

    // Traversal to sibling bot is blocked.
    await expect(
      executor.read({ path: "../other-bot/secret.txt" }, financeDir, scopeRoot)
    ).rejects.toThrow(PathContainmentError);

    // Symlink pointing outside directoryScope is also blocked after realpath check.
    await expect(executor.read({ path: "escape-link.txt" }, financeDir, scopeRoot)).rejects.toThrow(
      /escapes/i
    );

    // Shell inside scope works; working_directory outside scope is blocked.
    const okShell = await executor.shell(
      { command: "pwd", working_directory: "." },
      financeDir,
      undefined,
      undefined,
      "finance-bot",
      { allowedRoot: scopeRoot }
    );
    expect((okShell.content[0] as { text?: string }).text).toContain("finance");

    await expect(
      executor.shell(
        { command: "pwd", working_directory: siblingDir },
        financeDir,
        undefined,
        undefined,
        "finance-bot",
        { allowedRoot: scopeRoot }
      )
    ).rejects.toThrow(PathContainmentError);
  });

  test("pure Q&A / headless turn (desktopRequired: false) never triggers screens.ensure or browser startup", async () => {
    const root = await createTempRoot("outcomego-headless-");
    let screenCalls = 0;
    const spyScreens = {
      ensure: async () => {
        screenCalls += 1;
        throw new Error("should not call ensure");
      },
      screenshot: async () => {
        screenCalls += 1;
        throw new Error("should not call screenshot");
      },
      actComputerUse: async () => {
        screenCalls += 1;
        throw new Error("should not call actComputerUse");
      },
      browserEndpointForAgent: async () => {
        screenCalls += 1;
        throw new Error("should not call browserEndpointForAgent");
      },
      withAgentBrowserInput: async () => {
        screenCalls += 1;
        throw new Error("should not call withAgentBrowserInput");
      },
      commandEnvironment: async () => {
        screenCalls += 1;
        throw new Error("should not call commandEnvironment");
      },
    } as unknown as ScreenBroker;

    const tools = new RuntimeTools(
      spyScreens,
      "http://127.0.0.1:8787",
      "test-token",
      join(root, "agent"),
      join(root, "workspace")
    );

    const headlessTurn = {
      runId: "run-qa-1",
      botId: "bot-qa-1",
      screenBotId: "bot-qa-1",
      contextSessionId: "ctx-qa-1",
      conversationId: "conv-1",
      channelId: "chan-1",
      deliveryId: null,
      runtimeProfile: "agent",
      subagentType: "computerUse",
      cwd: join(root, "workspace"),
      desktopRequired: false,
      browserProfileMode: "isolated",
      pluginNamespaces: [],
      attachmentTempDirectories: [],
      imageGenerationCalls: 0,
      startedItems: new Set(),
      toolArgs: new Map(),
      requestSource: "turn",
      outcomesEnabled: false,
      groupTasksEnabled: false,
      resetSelfSummaryCount: true,
    } as unknown as ActiveTurn;

    // prewarmBrowser must be a no-op when desktopRequired is false.
    tools.prewarmBrowser(headlessTurn);
    await Bun.sleep(20);
    expect(screenCalls).toBe(0);

    // Attempting Screenshot on a headless turn rejects immediately before touching ScreenBroker.
    await expect(
      (tools as unknown as {
        executeOutcomeGoTool: (
          active: ActiveTurn,
          callId: string,
          tool: string,
          args: unknown
        ) => Promise<unknown>;
      }).executeOutcomeGoTool(headlessTurn, "call-1", "Screenshot", {})
    ).rejects.toThrow(/desktopRequired=false/);
    expect(screenCalls).toBe(0);
  });
});

describe("017.5 HTTP drain, targeted bots_only wipe, full wipe_all, failure reporting, and policy revision", () => {
  const createTestHttpGateway = async (options?: {
    initialEpoch?: number;
    failWipeStep?: "agent_stores" | "browser_profile_authority";
    policyStatus?: unknown;
  }) => {
    const root = await createTempRoot("outcomego-gateway-");
    const home = join(root, "home");
    const workspaceRoot = join(root, "workspace");
    const agentDataRoot = join(home, "sand-data");
    const boxStoreRoot = join(root, "box-store");
    const token = "secret-control-token";

    await mkdir(home, { recursive: true });
    await mkdir(workspaceRoot, { recursive: true });
    await mkdir(agentDataRoot, { recursive: true });
    await mkdir(boxStoreRoot, { recursive: true });

    const lifecycle = new EnvironmentLifecycleManager({
      initialEpoch: options?.initialEpoch ?? 1,
      statePath: join(home, ".outcomego", "control-epoch.json"),
    });
    const agentStores = new BotAgentStore(agentDataRoot);
    const transcripts = new TranscriptMirror(home);
    const browserAuthority = new BrowserProfileAuthority(home);
    const browserBroker = new BrowserBroker(home);
    const screens = new ScreenBroker(home);
    const boxStore = new BoxStoreSync({
      storeRoot: boxStoreRoot,
      home,
      sandRoot: agentDataRoot,
      workspaceRoot,
      hasLiveAgentHandle: (agentId) => agentStores.hasLiveHandle(agentId),
    });
    await boxStore.start();

    const activeRuns = new Map<string, { runId: string; botId: string }>();
    const wipedRuntimeBots: string[] = [];
    let fullRuntimeWiped = false;

    const runtime = {
      drainRuns: async ({ botIds }: { botIds?: readonly string[] } = {}) => {
        const filter = botIds && botIds.length > 0 ? new Set(botIds) : null;
        const cancelledRunIds: string[] = [];
        for (const [runId, entry] of [...activeRuns.entries()]) {
          if (filter && !filter.has(entry.botId)) continue;
          activeRuns.delete(runId);
          cancelledRunIds.push(runId);
        }
        return {
          cancelledRunIds,
          pendingVerificationRunIds: [],
          stoppedBackgroundShells: cancelledRunIds.length,
        };
      },
      wipeRuntimeState: async ({ botIds }: { botIds?: readonly string[] } = {}) => {
        if (botIds && botIds.length > 0) wipedRuntimeBots.push(...botIds);
        else fullRuntimeWiped = true;
      },
    };

    const deps: EnvironmentControlDeps = {
      lifecycle,
      workspaceRoot,
      runtime,
      screens,
      agentStores:
        options?.failWipeStep === "agent_stores"
          ? {
              deleteAgent: async () => {
                throw new Error("EACCES: simulated agent store wipe failure");
              },
              wipeAllAgents: async () => {
                throw new Error("EACCES: simulated agent store wipe failure");
              },
            }
          : agentStores,
      transcripts,
      browserAuthority:
        options?.failWipeStep === "browser_profile_authority"
          ? {
              clear: async () => {
                throw new Error("EIO: simulated browser authority wipe failure");
              },
            }
          : browserAuthority,
      browserBroker,
      boxStore,
    };

    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/health/live") return Response.json({ status: "ready" });
        if (request.headers.get("authorization") !== `Bearer ${token}`) {
          return Response.json({ error: "unauthorized" }, { status: 401 });
        }
        const gate = enforceEnvironmentRequestGate(request, url.pathname, lifecycle);
        if (gate) return gate;

        if (request.method === "GET" && url.pathname === "/v1/runtime/lifecycle") {
          return Response.json(lifecycle.status());
        }
        if (request.method === "GET" && url.pathname === "/v1/computer-network-policy") {
          return Response.json(formatComputerNetworkPolicyStatus(options?.policyStatus));
        }
        if (request.method === "POST" && url.pathname === COMPUTER_API_PATHS.runtimeDrain) {
          return handleRuntimeDrain(request, deps);
        }
        if (request.method === "POST" && url.pathname === COMPUTER_API_PATHS.runtimeWipeUserState) {
          return handleRuntimeWipeUserState(request, deps);
        }
        if (request.method === "POST" && url.pathname === COMPUTER_API_PATHS.turns) {
          return Response.json({ accepted: true });
        }
        if (request.method === "GET" && /^\/v1\/screens\/[^/]+$/.test(url.pathname)) {
          return Response.json({ state: "ready" });
        }
        return Response.json({ error: "not_found" }, { status: 404 });
      },
    });
    activeServers.push(server);

    const requestJson = async (
      method: string,
      path: string,
      body?: unknown,
      extraHeaders: Record<string, string> = {}
    ) => {
      const response = await fetch(`${server.url.toString().replace(/\/$/, "")}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...extraHeaders,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };

    return {
      root,
      home,
      workspaceRoot,
      agentDataRoot,
      boxStoreRoot,
      lifecycle,
      agentStores,
      transcripts,
      browserAuthority,
      browserBroker,
      screens,
      boxStore,
      activeRuns,
      wipedRuntimeBots,
      isFullRuntimeWiped: () => fullRuntimeWiped,
      requestJson,
    };
  };

  test("POST /v1/runtime/drain cancels runs, releases screens, blocks new turns/screens, rejects stale epochs, and is idempotent", async () => {
    const env = await createTestHttpGateway({ initialEpoch: 2 });

    // Register an active run and a mock active screen session.
    env.activeRuns.set("run-101", { runId: "run-101", botId: "bot-a" });
    const fakeSession = {
      botId: "bot-a",
      cwd: env.workspaceRoot,
      browserProfileMode: "isolated",
      profileDirectory: env.screens.isolatedProfileDirectory("bot-a"),
      runtimeDirectory: join(env.root, "screen-runtime-a"),
      state: "ready",
      error: null,
      humanTakeoverUntil: Date.now() + 30_000,
      humanActiveAt: Date.now(),
      agentInputPaused: false,
      destroyed: false,
      stopping: false,
      processes: [],
      browserProcess: null,
      startPromise: null,
      lastHealthCheckAt: Date.now(),
      healthCheckPromise: null,
    } as unknown as ScreenSession;
    await mkdir(fakeSession.runtimeDirectory, { recursive: true });
    (env.screens as unknown as { sessions: Map<string, ScreenSession> }).sessions.set(
      "bot-a",
      fakeSession
    );

    // Before drain, new turn is accepted.
    expect((await env.requestJson("POST", "/v1/turns", {}, { [CONTROL_EPOCH_HEADER]: "2" })).status).toBe(200);

    // Stale drain epoch (1 < 2) rejected with 409.
    const staleDrain = await env.requestJson("POST", COMPUTER_API_PATHS.runtimeDrain, {
      controlTokenEpoch: 1,
      mode: "drain",
    });
    expect(staleDrain.status).toBe(409);
    expect(staleDrain.body).toMatchObject({
      error: "env_control_token_epoch_stale",
      currentControlEpoch: 2,
    });

    // Valid drain advances epoch to 5, cancels run, releases screen session.
    const drained = await env.requestJson("POST", COMPUTER_API_PATHS.runtimeDrain, {
      controlTokenEpoch: 5,
      mode: "drain",
      reason: "replace_computer",
    });
    expect(drained.status).toBe(200);
    expect(drained.body).toMatchObject({
      status: "drained",
      lifecycleMode: "draining",
      controlTokenEpoch: 5,
      cancelledRunIds: ["run-101"],
      releasedScreenSessions: 1,
    });
    expect(typeof drained.body.drainedAt).toBe("string");
    expect(env.screens.activeSessionBotIds()).toEqual([]);

    // New turn and screen ensure are now rejected with 409.
    const rejectedTurn = await env.requestJson("POST", "/v1/turns", {}, { [CONTROL_EPOCH_HEADER]: "5" });
    expect(rejectedTurn.status).toBe(409);
    expect(rejectedTurn.body.error).toBe("env_frozen_by_lifecycle");

    const rejectedScreen = await env.requestJson("GET", "/v1/screens/bot-a", undefined, {
      [CONTROL_EPOCH_HEADER]: "5",
    });
    expect(rejectedScreen.status).toBe(409);
    expect(rejectedScreen.body.error).toBe("env_frozen_by_lifecycle");

    // Old epoch 2 is permanently rejected even on status queries.
    const oldEpochStatus = await env.requestJson("GET", "/v1/runtime/lifecycle", undefined, {
      [CONTROL_EPOCH_HEADER]: "2",
    });
    expect(oldEpochStatus.status).toBe(409);
    expect(oldEpochStatus.body.error).toBe("env_control_token_epoch_stale");

    // Repeated drain call is idempotent.
    const drainedAgain = await env.requestJson("POST", COMPUTER_API_PATHS.runtimeDrain, {
      controlTokenEpoch: 5,
      mode: "drain",
    });
    expect(drainedAgain.status).toBe(200);
    expect(drainedAgain.body).toMatchObject({
      status: "drained",
      controlTokenEpoch: 5,
      cancelledRunIds: [],
      releasedScreenSessions: 0,
    });
  });

  test("POST /v1/runtime/wipe-user-state mode=bots_only erases only listed bots and preserves unlisted bots", async () => {
    const env = await createTestHttpGateway({ initialEpoch: 1 });
    const departingBot = "11111111-1111-4111-8111-111111111111";
    const preservedBot = "22222222-2222-4222-8222-222222222222";

    // Seed agent stores, transcript mirrors, isolated browser profiles, and isolated workspaces for both bots.
    for (const botId of [departingBot, preservedBot]) {
      await env.agentStores.initializeAgent(botId);
      await env.agentStores.writeKv(botId, "owner", botId);
      await env.transcripts.replace({
        botId,
        generatedAt: new Date().toISOString(),
        events: [],
      });
      const isolatedProfile = env.screens.isolatedProfileDirectory(botId);
      await mkdir(join(isolatedProfile, "Default"), { recursive: true });
      await writeFile(join(isolatedProfile, "Default", "Cookies"), `cookie-${botId}`);

      const botWorkspace = join(env.workspaceRoot, "bots", botId);
      await mkdir(botWorkspace, { recursive: true });
      await writeFile(join(botWorkspace, "notes.txt"), `data-${botId}`);
    }

    // Snapshot both bots into BoxStoreSync.
    await env.boxStore.snapshotOut({ all: true });

    const wipeRes = await env.requestJson("POST", COMPUTER_API_PATHS.runtimeWipeUserState, {
      controlTokenEpoch: 2,
      mode: "bots_only",
      botIds: [departingBot],
    });
    expect(wipeRes.status).toBe(200);
    expect(wipeRes.body).toMatchObject({
      wiped: true,
      mode: "bots_only",
      controlTokenEpoch: 2,
      clearedBotIds: [departingBot],
    });

    // Departing bot assets must be completely erased.
    expect(await pathExists(env.agentStores.agentDirectory(departingBot))).toBe(false);
    expect(await pathExists(join(env.transcripts.root, departingBot))).toBe(false);
    expect(await pathExists(env.screens.isolatedProfileDirectory(departingBot))).toBe(false);
    expect(await pathExists(join(env.workspaceRoot, "bots", departingBot))).toBe(false);

    // Preserved bot assets must remain completely untouched.
    expect(await pathExists(env.agentStores.agentDirectory(preservedBot))).toBe(true);
    expect(await env.agentStores.readKv(preservedBot, "owner")).toBe(preservedBot);
    expect(await pathExists(join(env.transcripts.root, preservedBot, `${preservedBot}.jsonl`))).toBe(true);
    expect(
      await readFile(join(env.screens.isolatedProfileDirectory(preservedBot), "Default", "Cookies"), "utf8")
    ).toBe(`cookie-${preservedBot}`);
    expect(
      await readFile(join(env.workspaceRoot, "bots", preservedBot, "notes.txt"), "utf8")
    ).toBe(`data-${preservedBot}`);

    // Close open handle (simulating container restart) and verify BoxStore copyIn does NOT resurrect departingBot.
    await env.agentStores.closeAgent(preservedBot);
    await env.boxStore.copyIn();
    expect(await pathExists(env.agentStores.agentDirectory(departingBot))).toBe(false);
    expect(await pathExists(join(env.workspaceRoot, "bots", departingBot))).toBe(false);
    expect(await pathExists(env.agentStores.agentDirectory(preservedBot))).toBe(true);
  });

  test("POST /v1/runtime/wipe-user-state mode=wipe_all leaves zero disk residue and blocks async box-store writeback", async () => {
    const env = await createTestHttpGateway({ initialEpoch: 1 });
    const botId = "33333333-3333-4333-8333-333333333333";

    await env.agentStores.initializeAgent(botId);
    await env.agentStores.writeKv(botId, "secret", "former-employee-memory");
    await env.transcripts.replace({
      botId,
      generatedAt: new Date().toISOString(),
      events: [],
    });

    // Seed shared BrowserProfileAuthority, NSS client certs, BrowserBroker encrypted state, shared & isolated profiles, workspace.
    const sharedProfile = join(env.home, "chrome-profile");
    await mkdir(join(sharedProfile, "Default"), { recursive: true });
    await writeFile(join(sharedProfile, "Default", "Bookmarks"), "private-bookmarks");
    await env.browserAuthority.publish(sharedProfile);
    await mkdir(env.browserAuthority.clientCertificateStore(), { recursive: true });
    await writeFile(join(env.browserAuthority.clientCertificateStore(), "cert9.db"), "client-cert");

    await mkdir(join(env.home, ".outcomego", "browser-authority.parts"), { recursive: true });
    await writeFile(join(env.home, ".outcomego", "browser-authority.key"), Buffer.alloc(32, 7));
    await writeFile(join(env.home, ".outcomego", "browser-authority.json.enc"), "encrypted-cookies");
    await writeFile(join(env.home, ".outcomego", "browser-authority.parts", "part1"), "encrypted-part");

    const isolatedProfile = env.screens.isolatedProfileDirectory(botId);
    await mkdir(isolatedProfile, { recursive: true });
    await writeFile(join(isolatedProfile, "Cookies"), "isolated-cookies");

    await mkdir(join(env.workspaceRoot, "private-docs"), { recursive: true });
    await writeFile(join(env.workspaceRoot, "private-docs", "payroll.csv"), "salary,100");

    // Populate BoxStoreSync AND arm a short-delay scheduled snapshot to verify no async writeback occurs.
    await env.boxStore.snapshotOut({ all: true });
    env.boxStore.scheduleSnapshot(40, { all: true });

    const wipeRes = await env.requestJson("POST", COMPUTER_API_PATHS.runtimeWipeUserState, {
      controlTokenEpoch: 4,
      mode: "wipe_all",
      clearClientCertificates: true,
    });
    expect(wipeRes.status).toBe(200);
    expect(wipeRes.body).toMatchObject({
      wiped: true,
      status: "wiped",
      mode: "wipe_all",
      lifecycleMode: "wiped",
      controlTokenEpoch: 4,
      clearedBrowserProfiles: true,
      clearedClientCertificates: true,
    });
    expect(env.isFullRuntimeWiped()).toBe(true);

    // Wait beyond the armed timer and attempt another scheduleSnapshot + copyIn.
    await Bun.sleep(100);
    env.boxStore.scheduleSnapshot(0, { all: true });
    await env.boxStore.flushScheduledSnapshots();
    await env.boxStore.copyIn();

    // Verify ZERO residue across every storage surface.
    expect(await pathExists(join(env.agentDataRoot, "agents"))).toBe(false);
    expect(await pathExists(env.transcripts.root)).toBe(false);
    expect(await pathExists(join(env.home, ".outcomego", "browser-profile-authority"))).toBe(false);
    expect(await pathExists(env.browserAuthority.clientCertificateStore())).toBe(false);
    expect(await pathExists(join(env.home, ".outcomego", "browser-authority.key"))).toBe(false);
    expect(await pathExists(join(env.home, ".outcomego", "browser-authority.json.enc"))).toBe(false);
    expect(await pathExists(join(env.home, ".outcomego", "browser-authority.parts"))).toBe(false);
    expect(await pathExists(sharedProfile)).toBe(false);
    expect(await pathExists(isolatedProfile)).toBe(false);
    expect(await readdir(env.workspaceRoot)).toEqual([]);
    expect(await pathExists(join(env.boxStoreRoot, "manifest.json"))).toBe(false);
    expect(await pathExists(join(env.boxStoreRoot, ".snapshot-signatures.json"))).toBe(false);
    expect(await readdir(join(env.boxStoreRoot, "blobs"))).toEqual([]);
  });

  test("POST /v1/runtime/wipe-user-state returns HTTP 500 env_wipe_failed and never swallows step errors", async () => {
    const env = await createTestHttpGateway({
      initialEpoch: 1,
      failWipeStep: "browser_profile_authority",
    });

    const wipeRes = await env.requestJson("POST", COMPUTER_API_PATHS.runtimeWipeUserState, {
      controlTokenEpoch: 3,
      mode: "wipe_all",
      clearClientCertificates: true,
    });
    expect(wipeRes.status).toBe(500);
    expect(wipeRes.body).toMatchObject({
      wiped: false,
      error: "env_wipe_failed",
      controlTokenEpoch: 3,
    });
    const failedSteps = wipeRes.body.failedSteps as Array<{ step: string; error: string }>;
    expect(Array.isArray(failedSteps)).toBe(true);
    expect(failedSteps.some((entry) => entry.step === "browser_profile_authority")).toBe(true);
    // Lifecycle must stay in draining (NOT marked wiped) so caller does not reclaim dirty hardware.
    expect(env.lifecycle.lifecycleMode).toBe("draining");
  });

  test("GET /v1/computer-network-policy exposes appliedRevision, policyRevision, and state consistently", async () => {
    const pending = formatComputerNetworkPolicyStatus(undefined);
    expect(pending).toEqual({
      state: "pending",
      appliedRevision: null,
      policyRevision: null,
      modelEndpointCount: 0,
      error: null,
    });

    const policyServer = Bun.serve({
      port: 0,
      fetch: () =>
        Response.json({
          mode: "allowlist",
          rules: [],
          revision: 17,
        }),
    });
    activeServers.push(policyServer);

    const policy = startComputerNetworkPolicy({
      serverUrl: `http://127.0.0.1:${policyServer.port}`,
      token: "test-token",
      intervalMs: 10,
      apply: async () => ({ modelEndpointCount: 2 }),
    });
    try {
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline && policy.status().state !== "applied") {
        await Bun.sleep(10);
      }
      expect(policy.status()).toEqual({
        state: "applied",
        appliedRevision: 17,
        policyRevision: 17,
        modelEndpointCount: 2,
        error: null,
      });

      const env = await createTestHttpGateway({ policyStatus: policy.status() });
      const res = await env.requestJson("GET", "/v1/computer-network-policy");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        state: "applied",
        appliedRevision: 17,
        policyRevision: 17,
        modelEndpointCount: 2,
        error: null,
      });
    } finally {
      policy.stop();
    }
  });
});
