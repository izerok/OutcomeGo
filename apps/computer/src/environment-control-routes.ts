import { readdir, rm, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import type { BotAgentStore } from "./bot-agent-store";
import type { BoxStoreSync } from "./box-store-sync";
import type { BrowserBroker } from "./browser/broker";
import type { BrowserProfileAuthority } from "./browser/profile-authority";
import { EnvironmentLifecycleManager } from "./environment-lifecycle";
import { resolveDirectoryScopeRoot } from "./paths";
import type { ComputerRuntime } from "./runtime";
import type { ScreenBroker } from "./screen-broker";
import type { TranscriptMirror } from "./transcript-mirror";

const UUID_BOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const isSafeBotId = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value !== "." &&
  value !== ".." &&
  !/[\\/\0]/.test(value);

const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(value, {
    status,
    headers: { "cache-control": "no-store", ...headers },
  });

export interface WipeFailedStep {
  step: string;
  error: string;
}

export interface EnvironmentControlDeps {
  lifecycle: EnvironmentLifecycleManager;
  workspaceRoot: string;
  runtime: Pick<ComputerRuntime, "drainRuns" | "wipeRuntimeState">;
  screens: Pick<ScreenBroker, "releaseSessions" | "wipeIsolatedProfile" | "wipeAllBrowserProfiles">;
  agentStores: Pick<BotAgentStore, "deleteAgent" | "wipeAllAgents">;
  transcripts: Pick<TranscriptMirror, "delete" | "wipeAll">;
  browserAuthority: Pick<BrowserProfileAuthority, "clear">;
  browserBroker: Pick<BrowserBroker, "clearBotState">;
  boxStore: Pick<BoxStoreSync, "purgeAgentPrefix" | "purgeAllSnapshots">;
  stdioMcp?: { closeAll: () => Promise<void> };
  /** Optional test/override hook for wiping all children inside `workspaceRoot`. */
  wipeWorkspaceEntries?: (workspaceRoot: string) => Promise<void>;
  /** Optional test/override hook for wiping one bot's isolated workspace directory. */
  wipeBotWorkspaceDirectory?: (
    botId: string,
    workspaceRoot: string,
    explicitScope?: string
  ) => Promise<void>;
}

const defaultWipeWorkspaceEntries = async (workspaceRoot: string): Promise<void> => {
  const root = resolve(workspaceRoot);
  const entries = await readdir(root, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    }
  );
  for (const entry of entries) {
    await rm(join(root, entry.name), { recursive: true, force: true });
  }
};

const defaultWipeBotWorkspaceDirectory = async (
  botId: string,
  workspaceRoot: string,
  explicitScope?: string
): Promise<void> => {
  const root = resolve(workspaceRoot);
  const candidates = new Set<string>([
    join(root, "bots", botId),
    join(root, "isolated", botId),
  ]);
  if (explicitScope) {
    const scopeRoot = resolveDirectoryScopeRoot(explicitScope, root);
    if (scopeRoot === root) {
      throw new Error("Refusing to wipe the shared workspace root in bots_only mode");
    }
    candidates.add(scopeRoot);
  }
  for (const target of candidates) {
    const present = await stat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (present) {
      await rm(target, { recursive: true, force: true });
    }
  }
};

const parseBotIds = (raw: unknown): { ok: true; botIds?: string[] } | { ok: false; error: string } => {
  if (raw === undefined || raw === null) return { ok: true, botIds: undefined };
  if (!Array.isArray(raw) || raw.some((item) => !isSafeBotId(item))) {
    return { ok: false, error: "botIds must be an array of valid non-empty bot IDs" };
  }
  return { ok: true, botIds: [...new Set(raw as string[])] };
};

/**
 * Handles `POST /v1/runtime/drain`:
 * - Atomically validates/advances `controlTokenEpoch` (rejects stale epochs with HTTP 409)
 * - Switches lifecycle into `draining` so all new turns, screen/VNC leases, and browser launches are refused
 * - Cancels in-flight Pi/ACP runs, stops background shells, and releases matching/all screen sessions
 * - Safe and idempotent across repeated invocations
 */
export async function handleRuntimeDrain(
  request: Request,
  deps: EnvironmentControlDeps
): Promise<Response> {
  const rawBody = await request.json().catch(() => ({}));
  const body = isRecord(rawBody) ? rawBody : {};

  const mode = body.mode === undefined ? "drain" : body.mode;
  if (mode !== "drain" && mode !== "freeze") {
    return json({ error: "mode must be 'drain' or 'freeze'" }, 400);
  }

  const parsedBotIds = parseBotIds(body.botIds);
  if (!parsedBotIds.ok) {
    return json({ error: parsedBotIds.error }, 400);
  }

  const epochCheck = deps.lifecycle.validateRequestEpoch(request, body.controlTokenEpoch);
  if (!epochCheck.ok) {
    return json(
      {
        error: epochCheck.error,
        currentControlEpoch: epochCheck.currentControlEpoch,
      },
      epochCheck.status
    );
  }

  const reason = typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : mode;
  const lifecycleStatus = deps.lifecycle.enterDraining(reason);

  const botIds = parsedBotIds.botIds && parsedBotIds.botIds.length > 0 ? parsedBotIds.botIds : undefined;
  const runtimeResult = await deps.runtime.drainRuns({ botIds, reason });
  const screenResult = await deps.screens.releaseSessions({ botIds, skipPublish: false });

  return json({
    status: "drained",
    mode,
    lifecycleMode: lifecycleStatus.lifecycleMode,
    controlTokenEpoch: lifecycleStatus.currentControlEpoch,
    cancelledRunIds: runtimeResult.cancelledRunIds,
    pendingVerificationRunIds: runtimeResult.pendingVerificationRunIds,
    releasedScreenSessions: screenResult.releasedCount,
    releasedScreenBotIds: screenResult.releasedBotIds,
    stoppedBackgroundShells: runtimeResult.stoppedBackgroundShells,
    drainedAt: lifecycleStatus.drainedAt ?? new Date().toISOString(),
  });
}

/**
 * Handles `POST /v1/runtime/wipe-user-state`:
 * - Supports `mode: "wipe_all"` (full computer scrub for reclaim/reuse) and
 *   `mode: "bots_only"` / `"wipe_bot"` (targeted scrub for listed `botIds` without touching preserved/transferred bots)
 * - Drains active sessions and screens before wiping
 * - Never swallows errors: any failed step returns HTTP 500 `{ error: "env_wipe_failed", failedSteps }`
 */
export async function handleRuntimeWipeUserState(
  request: Request,
  deps: EnvironmentControlDeps
): Promise<Response> {
  const rawBody = await request.json().catch(() => ({}));
  const body = isRecord(rawBody) ? rawBody : {};

  const parsedBotIds = parseBotIds(body.botIds);
  if (!parsedBotIds.ok) {
    return json({ error: parsedBotIds.error }, 400);
  }

  const rawMode = body.mode;
  let normalizedMode: "bots_only" | "wipe_all";
  if (rawMode === undefined) {
    normalizedMode = parsedBotIds.botIds && parsedBotIds.botIds.length > 0 ? "bots_only" : "wipe_all";
  } else if (rawMode === "bots_only" || rawMode === "wipe_bot") {
    normalizedMode = "bots_only";
  } else if (rawMode === "wipe_all") {
    normalizedMode = "wipe_all";
  } else {
    return json({ error: "mode must be 'bots_only', 'wipe_bot', or 'wipe_all'" }, 400);
  }

  if (normalizedMode === "bots_only" && (!parsedBotIds.botIds || parsedBotIds.botIds.length === 0)) {
    return json({ error: "botIds must be a non-empty array when mode is 'bots_only'" }, 400);
  }

  const epochCheck = deps.lifecycle.validateRequestEpoch(request, body.controlTokenEpoch);
  if (!epochCheck.ok) {
    return json(
      {
        error: epochCheck.error,
        currentControlEpoch: epochCheck.currentControlEpoch,
      },
      epochCheck.status
    );
  }

  const reason =
    typeof body.reason === "string" && body.reason.trim() ? body.reason.trim() : normalizedMode;
  const failedSteps: WipeFailedStep[] = [];
  const runStep = async (step: string, operation: () => Promise<void>): Promise<void> => {
    try {
      await operation();
    } catch (error) {
      failedSteps.push({
        step,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  if (normalizedMode === "wipe_all") {
    const clearClientCertificates = body.clearClientCertificates !== false;
    deps.lifecycle.enterDraining(reason);

    await runStep("drain_runtime", async () => {
      await deps.runtime.drainRuns({ reason });
      await deps.screens.releaseSessions({ skipPublish: true });
    });

    // Suspend and wipe snapshot cache BEFORE wiping live files so no async timer
    // or in-flight snapshot can persist or re-introduce stale data.
    await runStep("box_store_sync", async () => {
      await deps.boxStore.purgeAllSnapshots({ suspendFutureSnapshots: true });
    });

    let clearedBotIds: string[] = [];
    await runStep("agent_stores", async () => {
      clearedBotIds = await deps.agentStores.wipeAllAgents();
    });

    await runStep("transcript_mirror", async () => {
      await deps.transcripts.wipeAll();
    });

    await runStep("browser_profile_authority", async () => {
      await deps.browserAuthority.clear({ clearClientCertificates });
    });

    await runStep("browser_broker_and_profiles", async () => {
      await deps.browserBroker.clearBotState(undefined, { wipeAuthority: true });
      await deps.screens.wipeAllBrowserProfiles();
    });

    await runStep("runtime_state", async () => {
      await deps.runtime.wipeRuntimeState();
      if (deps.stdioMcp) await deps.stdioMcp.closeAll();
    });

    await runStep("workspace", async () => {
      const wipeWorkspace = deps.wipeWorkspaceEntries ?? defaultWipeWorkspaceEntries;
      await wipeWorkspace(deps.workspaceRoot);
    });

    if (failedSteps.length > 0) {
      return json(
        {
          wiped: false,
          error: "env_wipe_failed",
          mode: "wipe_all",
          failedSteps,
          lifecycleMode: deps.lifecycle.lifecycleMode,
          controlTokenEpoch: deps.lifecycle.currentControlEpoch,
          clearedBotIds,
          clearedBrowserProfiles: !failedSteps.some((entry) => entry.step.includes("browser")),
        },
        500
      );
    }

    const lifecycleStatus = deps.lifecycle.markWiped(reason);
    return json({
      wiped: true,
      status: "wiped",
      mode: "wipe_all",
      lifecycleMode: lifecycleStatus.lifecycleMode,
      controlTokenEpoch: lifecycleStatus.currentControlEpoch,
      clearedBotIds,
      clearedBrowserProfiles: true,
      clearedClientCertificates: clearClientCertificates,
      wipedAt: lifecycleStatus.wipedAt ?? new Date().toISOString(),
    });
  }

  // Targeted `bots_only` wipe: strictly scoped to the listed `botIds`.
  // Unlisted bots (e.g., preserved handover or transferred bots) are never touched.
  const botIds = parsedBotIds.botIds!;
  const explicitDirectoryScope =
    typeof body.directoryScope === "string" && body.directoryScope.trim()
      ? body.directoryScope.trim()
      : undefined;
  const directoryScopesMap = isRecord(body.directoryScopes)
    ? (body.directoryScopes as Record<string, unknown>)
    : undefined;

  await runStep("drain_bots", async () => {
    await deps.runtime.drainRuns({ botIds, reason });
    await deps.screens.releaseSessions({ botIds, skipPublish: true });
  });

  const clearedBotIds: string[] = [];
  const root = resolve(deps.workspaceRoot);

  for (const botId of botIds) {
    const failedBefore = failedSteps.length;
    const rawBotScope =
      (directoryScopesMap && typeof directoryScopesMap[botId] === "string"
        ? (directoryScopesMap[botId] as string)
        : undefined) ?? (botIds.length === 1 ? explicitDirectoryScope : undefined);

    await runStep(`agent_store:${botId}`, async () => {
      await deps.agentStores.deleteAgent(botId);
    });

    await runStep(`transcript_mirror:${botId}`, async () => {
      if (UUID_BOT_ID.test(botId)) {
        await deps.transcripts.delete(botId);
      }
    });

    await runStep(`isolated_browser_profile:${botId}`, async () => {
      await deps.screens.wipeIsolatedProfile(botId);
    });

    await runStep(`browser_broker_state:${botId}`, async () => {
      await deps.browserBroker.clearBotState(botId, { wipeAuthority: false });
    });

    await runStep(`isolated_workspace:${botId}`, async () => {
      const wipeBotWorkspace = deps.wipeBotWorkspaceDirectory ?? defaultWipeBotWorkspaceDirectory;
      await wipeBotWorkspace(botId, root, rawBotScope);
    });

    await runStep(`box_store:${botId}`, async () => {
      const extraPrefixes = [`workspace/bots/${botId}`, `workspace/isolated/${botId}`];
      if (rawBotScope) {
        const scopeRoot = resolveDirectoryScopeRoot(rawBotScope, root);
        const rel = relative(root, scopeRoot);
        if (rel && rel !== "." && !rel.startsWith("..") && !rel.startsWith(sep)) {
          extraPrefixes.push(`workspace/${rel.split(sep).join("/")}`);
        }
      }
      await deps.boxStore.purgeAgentPrefix(botId, extraPrefixes);
    });

    await runStep(`runtime_state:${botId}`, async () => {
      await deps.runtime.wipeRuntimeState({ botIds: [botId] });
    });

    if (failedSteps.length === failedBefore) {
      clearedBotIds.push(botId);
    }
  }

  if (failedSteps.length > 0) {
    return json(
      {
        wiped: false,
        error: "env_wipe_failed",
        mode: "bots_only",
        failedSteps,
        lifecycleMode: deps.lifecycle.lifecycleMode,
        controlTokenEpoch: deps.lifecycle.currentControlEpoch,
        clearedBotIds,
        clearedBrowserProfiles: !failedSteps.some((entry) => entry.step.includes("browser")),
      },
      500
    );
  }

  return json({
    wiped: true,
    status: "wiped",
    mode: "bots_only",
    lifecycleMode: deps.lifecycle.lifecycleMode,
    controlTokenEpoch: deps.lifecycle.currentControlEpoch,
    clearedBotIds,
    clearedBrowserProfiles: true,
    clearedClientCertificates: false,
    wipedAt: new Date().toISOString(),
  });
}

/**
 * Reusable pre-dispatch middleware enforcing `X-OutcomeGo-Control-Epoch` monotonicity
 * and `draining`/`wiped` lifecycle rejection for authenticated HTTP requests.
 */
export function enforceEnvironmentRequestGate(
  request: Request,
  pathname: string,
  lifecycle: EnvironmentLifecycleManager
): Response | null {
  const isControlLifecycleMutation =
    request.method === "POST" &&
    (pathname === "/v1/runtime/drain" || pathname === "/v1/runtime/wipe-user-state");

  if (!isControlLifecycleMutation) {
    const epochCheck = lifecycle.validateRequestEpoch(request);
    if (!epochCheck.ok) {
      return json(
        {
          error: epochCheck.error,
          currentControlEpoch: epochCheck.currentControlEpoch,
        },
        epochCheck.status
      );
    }
  }

  const access = lifecycle.checkLifecycleAccess(request.method, pathname);
  if (!access.allowed) {
    return json(
      {
        error: access.error,
        lifecycleMode: access.lifecycleMode,
        currentControlEpoch: access.currentControlEpoch,
      },
      access.status
    );
  }

  return null;
}
