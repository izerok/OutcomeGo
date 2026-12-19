import { FormPreparationError } from "./user-form-host";
import { startBrowserNetwork } from "./browser-network";
import { ComputerDisplaySettings } from "./display-settings";
import { FORM_PREPARATION_FAILURE_MESSAGES } from "@outcomego/contracts";
import { timingSafeEqual } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  type BotTranscriptView,
  ComputerTurnRequest,
  ScreenActionInput,
  ScreenClipboardInput,
  ScreenControlIdentity,
  ScreenPauseInput,
  ScreenTakeoverInput,
  normalizeInferenceProviderId,
  serverInferenceSettings,
  type TranscriptEventView,
} from "@outcomego/contracts";
import {
  COMPUTER_API_PATHS,
  parseComputerInferenceRequest,
  parseComputerStreamInferenceRequest,
} from "@outcomego/contracts/service-protocol";
import { parseImageGenerationTestInput } from "@outcomego/contracts/image-generation";
import { Schema } from "effect";
import { keepSources } from "./apt-packages";
import { createBoxClock } from "./box-clock";
import { BoxStoreSync } from "./box-store-sync";
import { computerEventResponse } from "./computer-event-stream";
import { BotAgentStore } from "./bot-agent-store";
import { StdioMcpManager } from "./mcp-manager";
import { EXCHANGE_MAX_BYTES, ExchangeError, McpExchange } from "./mcp-exchange";
import { McpRuntimeRouter } from "./mcp-runtime-router";
import { resolveScopedWorkspacePath } from "./paths";
import { ComputerRuntime } from "./runtime";
import { formatComputerNetworkPolicyStatus } from "./computer-network-policy";
import { createComputerTelemetryReader } from "./system-telemetry";
import {
  EnvironmentLifecycleManager,
  extractRequestIsolationContext,
  mergeTargetComputerContext,
} from "./environment-lifecycle";
import {
  enforceEnvironmentRequestGate,
  handleRuntimeDrain,
  handleRuntimeWipeUserState,
} from "./environment-control-routes";
import { ACP_ENTERPRISE_ADMISSION_CAPABILITIES } from "./runtime/acp-adapter";
import { checkWebProvider, parseWebProviderCheck } from "./web-provider-check";
import {
  BITWARDEN_REQUIRED_FIELDS,
  parseBitwardenEnvironment,
  runBitwardenWrapper,
} from "./runtime/bitwarden-wrapper";
import { inferenceFailure } from "./inference-error";
import { checkEnterpriseModelRouteGuard, isEnterpriseComputerMode } from "./model-execution-gateway";
import { boundToolImage } from "./runtime/image-input";
import { checkAgentWorkspace, checkDesktopAvailable, ComputerReadiness } from "./readiness";
import { ScreenBroker } from "./screen-broker";
import { TranscriptMirror } from "./transcript-mirror";
import { BrowserBroker } from "./browser/broker";
import { BrowserProfileAuthority } from "./browser/profile-authority";
import { DingTalkRuntime } from "./dingtalk";
import type { DingTalkActionInput } from "@outcomego/contracts";

const port = Number(process.env.OUTCOMEGO_COMPUTER_PORT ?? 8790);
const controlToken = process.env.OUTCOMEGO_CONTROL_TOKEN ?? "local-compose-only-change-me";
const workspaceRoot = resolve(process.env.OUTCOMEGO_WORKSPACE_ROOT ?? "/workspace");
const browserNetwork = await startBrowserNetwork(process.env.OUTCOMEGO_SERVER_URL ?? "http://127.0.0.1:8787", controlToken);
const readiness = new ComputerReadiness(() => checkAgentWorkspace(workspaceRoot));
const setBoxClock = createBoxClock();
const displaySettings = new ComputerDisplaySettings(async () => {
  const response = await fetch(
    `${process.env.OUTCOMEGO_SERVER_URL ?? "http://127.0.0.1:8787"}/api/v0/internal/computer-display`,
    { headers: { authorization: `Bearer ${controlToken}` }, signal: AbortSignal.timeout(5_000) }
  );
  if (!response.ok) throw new Error("Computer display settings are unavailable");
  return response.json();
});
const screens = new ScreenBroker(undefined, () => displaySettings.get());
const agentStores = new BotAgentStore();
const boxStore = new BoxStoreSync({
  hasLiveAgentHandle: (agentId) => agentStores.hasLiveHandle(agentId),
});
await boxStore.start();
const transcripts = new TranscriptMirror();
const browserAuthority = new BrowserProfileAuthority(process.env.HOME ?? "/home/box");
const browserStateCleaner = new BrowserBroker(process.env.HOME ?? "/home/box");
const lifecycle = new EnvironmentLifecycleManager({
  statePath: join(process.env.HOME ?? "/home/box", ".outcomego", "control-epoch.json"),
});
await lifecycle.load();
const dingtalk = new DingTalkRuntime();
const runtime = new ComputerRuntime(screens, agentStores, ({ botId, screenBotId }) => {
  // Only the browser this turn used; other running profiles keep the periodic interval.
  const profile = screens.takeBrowserUse(screenBotId);
  boxStore.scheduleSnapshot(5_000, {
    agentIds: [botId],
    workspace: true,
    pi: true,
    ...(profile ? { chromeProfiles: [profile] } : {}),
  });
});
const stdioMcpManager = new StdioMcpManager();
const stdioMcp = new McpRuntimeRouter(stdioMcpManager);
const mcpExchange = new McpExchange((connectionId) => stdioMcpManager.stateDirectoryPath(connectionId));

const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(value, {
    status,
    headers: { "cache-control": "no-store", ...headers },
  });

const authorized = (request: Request): boolean => {
  const supplied = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  const expectedBytes = Buffer.from(controlToken);
  const suppliedBytes = Buffer.from(supplied);
  return (
    expectedBytes.length === suppliedBytes.length && timingSafeEqual(expectedBytes, suppliedBytes)
  );
};

const safePath = (input: string, directoryScope?: string): string =>
  resolveScopedWorkspacePath(input, workspaceRoot, directoryScope);

const controlDeps = {
  lifecycle,
  workspaceRoot,
  runtime,
  screens,
  agentStores,
  transcripts,
  browserAuthority,
  browserBroker: browserStateCleaner,
  boxStore,
  stdioMcp,
};

const transcriptEventFromStore = (
  botId: string,
  row: { id: string; entry: Record<string, unknown> }
): TranscriptEventView | null => {
  const nested = row.entry.event;
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    const event = nested as TranscriptEventView;
    if (event.id === row.id && event.botId === botId && typeof event.at === "string") return event;
  }
  const at = typeof row.entry.at === "string" ? row.entry.at : new Date(0).toISOString();
  const metadata =
    row.entry.metadata &&
    typeof row.entry.metadata === "object" &&
    !Array.isArray(row.entry.metadata)
      ? (row.entry.metadata as Record<string, unknown>)
      : {};
  const channel =
    row.entry.channel && typeof row.entry.channel === "object" && !Array.isArray(row.entry.channel)
      ? (row.entry.channel as TranscriptEventView["channel"])
      : null;
  if (row.entry.kind === "message") {
    const role = row.entry.role;
    const fromAgent =
      metadata.fromAgent &&
      typeof metadata.fromAgent === "object" &&
      !Array.isArray(metadata.fromAgent)
        ? (metadata.fromAgent as Record<string, unknown>)
        : null;
    const senderKind = role === "assistant" ? "agent" : role === "user" ? "user" : "system";
    return {
      schemaVersion: 1,
      id: row.id,
      botId,
      at,
      type: "visible_message",
      channel,
      sender: {
        kind: senderKind,
        botId:
          senderKind === "agent" && typeof row.entry.senderBotId === "string"
            ? row.entry.senderBotId
            : null,
        name:
          typeof fromAgent?.name === "string"
            ? fromAgent.name
            : senderKind === "user"
              ? "User"
              : senderKind === "agent"
                ? "Agent"
                : "System",
      },
      content: typeof row.entry.content === "string" ? row.entry.content : "",
      metadata,
    };
  }
  if (row.entry.kind === "event" && typeof row.entry.type === "string") {
    return {
      schemaVersion: 1,
      id: row.id,
      botId,
      at,
      type: row.entry.type as TranscriptEventView["type"],
      channel,
      sender: null,
      content: typeof row.entry.content === "string" ? row.entry.content : null,
      metadata,
    };
  }
  return null;
};

const conversationEnvelopeFromEvent = (event: TranscriptEventView) => ({
  role:
    event.sender?.kind === "agent"
      ? "assistant"
      : event.sender?.kind === "user"
        ? "user"
        : "system",
  content: event.content ?? "",
  eventId: event.id,
  at: event.at,
  channel: event.channel,
});

const readSystemTelemetry = createComputerTelemetryReader(workspaceRoot);

const server = Bun.serve({
  hostname: "0.0.0.0",
  port,
  idleTimeout: 255,
  // Bun's default is 128 MiB, which would refuse the largest files the exchange is allowed to carry.
  // Keep it bounded: the exchange limit plus headroom for framing.
  maxRequestBodySize: EXCHANGE_MAX_BYTES + 1024 * 1024,
  async fetch(request, requestServer) {
    const url = new URL(request.url);
    if (url.pathname === "/health/live") {
      return json({ status: "ready" });
    }
    if (url.pathname === "/health" || url.pathname === "/health/authenticated") {
      if (url.pathname === "/health/authenticated" && !authorized(request))
        return json({ error: "unauthorized" }, 401);
      try {
        const [inference, agentReady] = await Promise.all([
          runtime.inferenceDiagnostics(url.searchParams.get("model") ?? undefined),
          readiness.check(),
        ]);
        return json(
          {
            status: agentReady ? "ready" : "degraded",
            inference,
            agentExecution: agentReady ? "ready" : "unavailable",
            lifecycleMode: lifecycle.lifecycleMode,
            controlTokenEpoch: lifecycle.currentControlEpoch,
          },
          agentReady ? 200 : 503
        );
      } catch (error) {
        return json(
          {
            status: "degraded",
            inference: runtime.diagnostics,
            error: error instanceof Error ? error.message : String(error),
          },
          503
        );
      }
    }
    if (!authorized(request)) return json({ error: "unauthorized" }, 401);
    const environmentGate = enforceEnvironmentRequestGate(request, url.pathname, lifecycle);
    if (environmentGate) return environmentGate;

    if (url.pathname === "/v1/runtime/lifecycle" && request.method === "GET") {
      return json(lifecycle.status());
    }
    if (url.pathname === "/v1/system/telemetry" && request.method === "GET") {
      return json(await readSystemTelemetry());
    }
    if (url.pathname === COMPUTER_API_PATHS.runtimeDrain && request.method === "POST") {
      return handleRuntimeDrain(request, controlDeps);
    }
    if (url.pathname === COMPUTER_API_PATHS.runtimeWipeUserState && request.method === "POST") {
      return handleRuntimeWipeUserState(request, controlDeps);
    }
    if (url.pathname === "/v1/browser-network" && request.method === "GET") return json(browserNetwork.status());
    if (url.pathname === "/v1/computer-network-policy" && request.method === "GET")
      return json(formatComputerNetworkPolicyStatus(browserNetwork.status().policy));

    try {
      if (request.method === "POST" && url.pathname === "/v1/dingtalk") {
        const body = await request.json() as { input?: DingTalkActionInput; packageFiles?: unknown };
        return json(body.input ? await dingtalk.action(body.input, body.packageFiles) : await dingtalk.status(body.packageFiles));
      }
      if (url.pathname === "/v1/browser-network/quality" && request.method === "POST") {
        try { return json(await browserNetwork.quality(), 200, { "cache-control": "no-store" }); }
        catch { return json({ error: "Could not test the active browser connection" }, 503); }
      }
      if (url.pathname === "/v1/browser-network/egress" && request.method === "POST") {
        try { return json(await browserNetwork.egress()); }
        catch { return json({ error: "Could not check browser exit connection" }, 503); }
      }
      if (request.method === "GET" && url.pathname === "/v1/task-capabilities") {
        return json({
          boxAvailable: await readiness.check(),
          desktopAvailable: checkDesktopAvailable(),
          defaultRuntimeEngine: runtime.runtimeRegistry.defaultEngine,
          registeredEngines: runtime.runtimeRegistry.registeredEngines(),
          capabilities: [...ACP_ENTERPRISE_ADMISSION_CAPABILITIES],
        });
      }
      if (request.method === "GET" && url.pathname === "/v1/runtime/acp/health") {
        return json(runtime.acpHealth());
      }
      if (request.method === "PUT" && url.pathname === "/v1/directories") {
        const body = (await request.json()) as { paths?: unknown };
        if (!Array.isArray(body.paths) || body.paths.some((path) => typeof path !== "string")) {
          return json({ error: "paths must be an array of strings" }, 400);
        }
        const isolation = extractRequestIsolationContext(request, body, url.searchParams);
        const directories = [];
        for (const requested of body.paths as string[]) {
          const path = safePath(requested, isolation.directoryScope);
          await mkdir(path, { recursive: true });
          const actual = await realpath(path);
          safePath(actual, isolation.directoryScope);
          directories.push(actual);
        }
        return json({ directories });
      }

      const enterpriseGuard = checkEnterpriseModelRouteGuard(request.method, url.pathname);
      if (enterpriseGuard) {
        return json(enterpriseGuard.body, enterpriseGuard.status);
      }

      if (request.method === "GET" && url.pathname === COMPUTER_API_PATHS.inferenceProviders) {
        if (isEnterpriseComputerMode()) {
          return json({ providers: [], models: [] });
        }
        return json(await runtime.providerCatalog(url.searchParams.get("provider") ?? undefined));
      }

      if (request.method === "GET" && url.pathname === COMPUTER_API_PATHS.imageGenerationProviders) {
        if (isEnterpriseComputerMode()) {
          return json({ providers: [] });
        }
        return json(await runtime.imageGenerationProviders(request.signal));
      }
      if (request.method === "POST" && url.pathname === COMPUTER_API_PATHS.imageGenerationVerify) {
        const body = await request.json().catch(() => null) as { providerId?: unknown } | null;
        if (typeof body?.providerId !== "string") return json({ error: "providerId is required" }, 400);
        await runtime.verifyImageProvider(normalizeInferenceProviderId(body.providerId), request.signal);
        return json({ ok: true });
      }
      if (request.method === "POST" && url.pathname === COMPUTER_API_PATHS.imageGenerationTest) {
        const input = parseImageGenerationTestInput(await request.json().catch(() => null));
        return json(await runtime.testImageGeneration(input, request.signal));
      }

      if (
        request.method === "POST" &&
        url.pathname === COMPUTER_API_PATHS.inferenceSettingsVerify
      ) {
        const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
        if (!body || typeof body.providerId !== "string" || typeof body.modelId !== "string") {
          return json({ error: "providerId, modelId, and reasoning are required" }, 400);
        }
        const settings = serverInferenceSettings(body.providerId, body.modelId, body.reasoning, {
          contextWindowLimit: body.contextWindowLimit,
          compactionThresholdPercent: body.compactionThresholdPercent,
        });
        await runtime.verifyInferenceSettings(settings);
        return json({ settings });
      }

      const providerAuthStartMatch = url.pathname.match(
        /^\/v1\/inference\/providers\/([^/]+)\/auth-sessions$/
      );
      if (request.method === "POST" && providerAuthStartMatch?.[1]) {
        const body = (await request.json().catch(() => null)) as { authType?: unknown } | null;
        if (body?.authType !== "api_key" && body?.authType !== "oauth") {
          return json({ error: "authType must be api_key or oauth" }, 400);
        }
        return json(
          await runtime.startInferenceProviderAuth(
            decodeURIComponent(providerAuthStartMatch[1]),
            body.authType
          ),
          201
        );
      }

      if (request.method === "POST" && url.pathname === COMPUTER_API_PATHS.inferenceCustomProviders) {
        return json(
          await runtime.addCustomInferenceProvider(await request.json().catch(() => null)),
          201
        );
      }

      const customProviderMatch = url.pathname.match(
        /^\/v1\/inference\/custom-providers\/([^/]+)$/
      );
      if (request.method === "DELETE" && customProviderMatch?.[1]) {
        await runtime.removeCustomInferenceProvider(decodeURIComponent(customProviderMatch[1]));
        return json({ ok: true });
      }

      const providerMatch = url.pathname.match(/^\/v1\/inference\/providers\/([^/]+)$/);
      if (request.method === "DELETE" && providerMatch?.[1]) {
        await runtime.disconnectInferenceProvider(decodeURIComponent(providerMatch[1]));
        return json({ ok: true });
      }

      const authResponseMatch = url.pathname.match(
        /^\/v1\/inference\/auth-sessions\/([^/]+)\/respond$/
      );
      if (request.method === "POST" && authResponseMatch?.[1]) {
        const body = (await request.json().catch(() => null)) as {
          promptId?: unknown;
          value?: unknown;
        } | null;
        if (
          typeof body?.promptId !== "string" ||
          typeof body.value !== "string" ||
          body.value.length === 0 ||
          body.value.length > 20_000
        ) {
          return json({ error: "promptId and value are required" }, 400);
        }
        return json(
          await runtime.respondToInferenceProviderAuth(
            decodeURIComponent(authResponseMatch[1]),
            body.promptId,
            body.value
          )
        );
      }

      const authSessionMatch = url.pathname.match(/^\/v1\/inference\/auth-sessions\/([^/]+)$/);
      if (request.method === "GET" && authSessionMatch?.[1]) {
        return json(
          await runtime.inferenceProviderAuthSession(decodeURIComponent(authSessionMatch[1]))
        );
      }
      if (request.method === "DELETE" && authSessionMatch?.[1]) {
        await runtime.cancelInferenceProviderAuth(decodeURIComponent(authSessionMatch[1]));
        return json({ ok: true });
      }

      if (request.method === "POST" && url.pathname === "/v1/web-providers/check") {
        let input;
        try {
          input = parseWebProviderCheck(await request.json());
        } catch {
          return json({ error: "Invalid web provider check" }, 400);
        }
        return json(await checkWebProvider(input, AbortSignal.timeout(60_000)));
      }

      if (request.method === "POST" && url.pathname === "/v1/bitwarden/check") {
        let environment: Record<string, string>;
        try {
          const body = (await request.json()) as { environment?: unknown };
          environment = parseBitwardenEnvironment(body?.environment);
          for (const field of BITWARDEN_REQUIRED_FIELDS) {
            if (!environment[field]) {
              return json(
                {
                  ok: false,
                  errorCode: "plugin_setup_invalid",
                  stage: "configure",
                  message: `Missing required Bitwarden field: ${field}`,
                  retryable: false,
                  detail: { field },
                },
                400
              );
            }
          }
        } catch (error) {
          return json(
            {
              ok: false,
              errorCode: "plugin_setup_invalid",
              stage: "configure",
              message:
                error instanceof Error
                  ? error.message
                  : "Invalid Bitwarden check environment",
              retryable: false,
            },
            400
          );
        }
        try {
          const signal = AbortSignal.any([request.signal, AbortSignal.timeout(180_000)]);
          const result = await runBitwardenWrapper(["status"], environment, signal, 180_000);
          return json(result);
        } catch (error) {
          return json(
            {
              ok: false,
              errorCode: "cli_unavailable",
              stage: "runtime",
              message:
                error instanceof Error
                  ? error.message
                  : "The Bitwarden check could not be completed.",
              retryable: true,
            },
            500
          );
        }
      }

      if (request.method === "PUT" && url.pathname.startsWith("/v1/workspaces/")) {
        const botId = url.pathname.slice("/v1/workspaces/".length);
        if (!botId) return json({ error: "bot id is required" }, 400);
        const body = (await request.json()) as { path?: string };
        if (!body.path) return json({ error: "path is required" }, 400);
        const isolation = extractRequestIsolationContext(request, body, url.searchParams);
        const path = safePath(body.path, isolation.directoryScope);
        await mkdir(path, { recursive: true });
        const actual = await realpath(path);
        safePath(actual, isolation.directoryScope);
        // Provision files only. The viewer and graphical tools ensure their actual
        // screen owner on first use; a graphical child's owner is its parent.
        boxStore.scheduleSnapshot(5_000, { workspace: true });
        return json({ path: actual });
      }

      if (request.method === "POST" && url.pathname === COMPUTER_API_PATHS.reconcileAgentStores) {
        const body = (await request.json()) as { ownerIds?: unknown };
        if (
          !Array.isArray(body.ownerIds) ||
          body.ownerIds.some((ownerId) => typeof ownerId !== "string")
        ) {
          return json({ error: "ownerIds must be an array of strings" }, 400);
        }
        await agentStores.quarantineUnknownAgents(body.ownerIds as string[]);
        return json({ agents: await agentStores.listAgentDirectories(), quarantined: [] });
      }

      if (request.method === "GET" && url.pathname === COMPUTER_API_PATHS.agentStores) {
        const snapshot = await agentStores.agentDirectorySnapshot();
        const etag = `"${snapshot.revision}"`;
        if (request.headers.get("if-none-match") === etag) {
          return new Response(null, {
            status: 304,
            headers: { "cache-control": "no-store", etag },
          });
        }
        return json({ agents: snapshot.agents }, 200, { etag });
      }

      const agentStoreMatch = url.pathname.match(/^\/v1\/agent-stores\/([^/]+)$/);
      if (request.method === "DELETE" && agentStoreMatch?.[1]) {
        const removed = await agentStores.deleteAgent(agentStoreMatch[1]);
        return json({ ok: true, removed });
      }
      if (request.method === "PUT" && agentStoreMatch?.[1]) {
        const body = (await request.json().catch(() => ({}))) as { createdAt?: unknown };
        const createdAt =
          typeof body.createdAt === "number" && Number.isFinite(body.createdAt)
            ? body.createdAt
            : Date.now();
        await agentStores.initializeAgent(agentStoreMatch[1], createdAt);
        boxStore.scheduleSnapshot(5_000, { agentIds: [agentStoreMatch[1]] });
        return json({ ok: true });
      }

      const transcriptMatch = url.pathname.match(/^\/v1\/transcripts\/([^/]+)$/);
      if (request.method === "DELETE" && transcriptMatch?.[1]) {
        const removed = await transcripts.delete(transcriptMatch[1]);
        return json({ ok: true, removed });
      }
      const boxStoreAgentMatch = url.pathname.match(/^\/v1\/box-store\/agents\/([^/]+)$/);
      if (request.method === "DELETE" && boxStoreAgentMatch?.[1]) {
        const result = await boxStore.purgeAgentPrefix(boxStoreAgentMatch[1]);
        return json({ ok: true, ...result });
      }
      const browserStateMatch = url.pathname.match(/^\/v1\/browser\/state\/([^/]+)$/);
      if (request.method === "DELETE" && browserStateMatch?.[1]) {
        const botId = browserStateMatch[1];
        await screens.destroy(botId).catch(() => undefined);
        await browserStateCleaner.clearBotState(botId, { wipeAuthority: true });
        await browserAuthority.clear({ clearClientCertificates: false });
        boxStore.scheduleSnapshot(5_000, { chrome: true, agentIds: [botId] });
        return json({ ok: true, botId });
      }
      if (request.method === "POST" && url.pathname === "/v1/browser/clear-state") {
        await browserStateCleaner.clearBotState(undefined, { wipeAuthority: true });
        await browserAuthority.clear({ clearClientCertificates: true });
        boxStore.scheduleSnapshot(5_000, { chrome: true });
        return json({ ok: true });
      }
      if (request.method === "GET" && transcriptMatch?.[1]) {
        const botId = transcriptMatch[1];
        const rows = await agentStores.readTranscriptEntries(botId, {
          afterSeq: Number(url.searchParams.get("afterSeq") ?? 0),
          limit: Number(url.searchParams.get("limit") ?? 10_000),
        });
        return json({
          botId,
          generatedAt: new Date().toISOString(),
          revision: Number((await agentStores.readKv(botId, "replicaRevision")) ?? 0),
          coverage: { kind: "complete-transcript" },
          events: rows.flatMap((row) => {
            const event = transcriptEventFromStore(botId, row);
            return event ? [event] : [];
          }),
        });
      }
      if (request.method === "PUT" && transcriptMatch?.[1]) {
        const body = (await request.json()) as {
          botId?: unknown;
          generatedAt?: unknown;
          events?: unknown;
        };
        if (
          body.botId !== transcriptMatch[1] ||
          typeof body.generatedAt !== "string" ||
          !Array.isArray(body.events)
        ) {
          return json({ error: "invalid transcript projection" }, 400);
        }
        const transcript = body as BotTranscriptView;
        const result = await transcripts.replace(transcript);
        await agentStores.withAgentLease(transcript.botId, async () => {
          const existingEntries = await agentStores.readTranscriptEntries(transcript.botId);
          const existingById = new Map(existingEntries.map((entry) => [entry.id, entry]));
          const conversationEnvelopes: unknown[] = [];
          for (const event of transcript.events) {
            const existing = existingById.get(event.id);
            if (!existing) {
              await agentStores.appendTranscriptEntry(
                transcript.botId,
                event.id,
                event.type === "visible_message"
                  ? {
                      kind: "message",
                      event,
                      role:
                        event.sender?.kind === "agent"
                          ? "assistant"
                          : (event.sender?.kind ?? "system"),
                      content: event.content ?? "",
                      at: event.at,
                      channel: event.channel,
                      metadata: event.metadata,
                    }
                  : {
                      kind: "event",
                      event,
                      type: event.type,
                      at: event.at,
                      channel: event.channel,
                      metadata: event.metadata,
                    }
              );
            }
            const durableEvent = existing
              ? transcriptEventFromStore(transcript.botId, existing)
              : event;
            if (durableEvent?.type === "visible_message") {
              conversationEnvelopes.push(conversationEnvelopeFromEvent(durableEvent));
            }
          }
          await agentStores.appendConversationEnvelopes(transcript.botId, conversationEnvelopes);
          await agentStores.refreshDerivedProjections(transcript.botId);
        });
        boxStore.scheduleSnapshot(5_000, {
          agentIds: [transcript.botId],
          sandPaths: ["search-index.db", `transcript-publish/${transcript.botId}.json`],
        });
        return json(result);
      }

      const formMatch = url.pathname.match(
        /^\/v1\/user-forms\/([^/]+)\/([^/]+)\/(prepare|submit|dismiss|prefill)$/
      );
      if (request.method === "POST" && formMatch) {
        const [, botId, formId, action] = formMatch;
        const input = (await request.json()) as {
          form?: unknown;
          values?: unknown;
          saveToVault?: boolean;
          mode?: string;
        };
        if (action === "prepare") {
          try { return json(await runtime.userForms.prepare(botId!, formId!, input.form)); }
          catch (error) {
            if (error instanceof FormPreparationError) return json(error.body, 400);
            const kind = (error as { kind?: unknown } | undefined)?.kind;
            return json({ error: "form_preflight_failed", failureKinds: typeof kind === "string" && Object.hasOwn(FORM_PREPARATION_FAILURE_MESSAGES, kind) ? [kind] : [] }, 400);
          }
        }
        if (action === "prefill") return json(await runtime.userForms.prefill(botId!, formId!));
        if (action === "dismiss")
          return json(
            await runtime.userForms.dismiss(
              botId!,
              formId!,
              input.mode === "escalated" ? "escalated" : "dismissed"
            )
          );
        return json(
          await runtime.userForms.submit(botId!, formId!, input.values, input.saveToVault === true)
        );
      }

      const screenMatch = url.pathname.match(/^\/v1\/screens\/([^/]+)$/);
      if (request.method === "GET" && screenMatch?.[1]) {
        const isolation = extractRequestIsolationContext(request, undefined, url.searchParams);
        const cwd = safePath(url.searchParams.get("cwd") ?? workspaceRoot, isolation.directoryScope);
        return json(
          await screens.status(screenMatch[1], cwd, {
            browserProfileMode: isolation.browserProfileMode,
          })
        );
      }
      if (request.method === "DELETE" && screenMatch?.[1]) {
        await screens.destroy(screenMatch[1]);
        await agentStores.closeAgent(screenMatch[1]);
        boxStore.scheduleSnapshot(5_000, { chrome: true, agentIds: [screenMatch[1]] });
        return json({ ok: true });
      }

      const streamMatch = url.pathname.match(/^\/v1\/screens\/([^/]+)\/stream$/);
      if (request.method === "GET" && streamMatch?.[1]) {
        const isolation = extractRequestIsolationContext(request, undefined, url.searchParams);
        const cwd = safePath(url.searchParams.get("cwd") ?? workspaceRoot, isolation.directoryScope);
        return new Response(
          await screens.stream(streamMatch[1], cwd, request.signal, {
            browserProfileMode: isolation.browserProfileMode,
          }),
          {
            headers: {
              "content-type": "multipart/x-mixed-replace; boundary=outcomego-frame",
              "cache-control": "no-store",
              "x-accel-buffering": "no",
            },
          }
        );
      }

      const frameMatch = url.pathname.match(/^\/v1\/screens\/([^/]+)\/frame$/);
      if (request.method === "GET" && frameMatch?.[1]) {
        const isolation = extractRequestIsolationContext(request, undefined, url.searchParams);
        const cwd = safePath(url.searchParams.get("cwd") ?? workspaceRoot, isolation.directoryScope);
        const frame = await screens.screenshot(frameMatch[1], cwd, request.signal, {
          browserProfileMode: isolation.browserProfileMode,
        });
        return new Response(new Uint8Array(frame), {
          headers: {
            "content-type": "image/png",
            "cache-control": "no-store, max-age=0",
          },
        });
      }

      const clipboardMatch = url.pathname.match(/^\/v1\/screens\/([^/]+)\/clipboard$/);
      if (request.method === "POST" && clipboardMatch?.[1]) {
        const body = await request.json() as { cwd?: string; input?: unknown; control?: { controlId?: string; generation?: number } };
        const isolation = extractRequestIsolationContext(request, body, url.searchParams);
        const cwd = safePath(body.cwd ?? workspaceRoot, isolation.directoryScope);
        const input = Schema.decodeUnknownSync(ScreenClipboardInput)(body.input);
        return json(
          await screens.clipboard(
            clipboardMatch[1],
            cwd,
            input,
            request.signal,
            { id: body.control?.controlId, generation: body.control?.generation },
            { browserProfileMode: isolation.browserProfileMode }
          )
        );
      }

      const actionMatch = url.pathname.match(/^\/v1\/screens\/([^/]+)\/actions$/);
      if (request.method === "POST" && actionMatch?.[1]) {
        const body = (await request.json()) as { cwd?: string; input?: unknown; control?: { controlId?: string; generation?: number } };
        if (!body.cwd) return json({ error: "cwd is required" }, 400);
        const isolation = extractRequestIsolationContext(request, body, url.searchParams);
        const cwd = safePath(body.cwd, isolation.directoryScope);
        const input = Schema.decodeUnknownSync(ScreenActionInput)(body.input);
        return json(
          await screens.act(
            actionMatch[1],
            cwd,
            input,
            "human",
            { id: body.control?.controlId, generation: body.control?.generation },
            { browserProfileMode: isolation.browserProfileMode }
          )
        );
      }

      const controlMatch = url.pathname.match(/^\/v1\/screens\/([^/]+)\/control$/);
      if (request.method === "POST" && controlMatch?.[1]) {
        const control = Schema.decodeUnknownSync(ScreenControlIdentity)(await request.json());
        return json({ allowed: screens.viewerMayInput(controlMatch[1], control) });
      }

      const takeoverMatch = url.pathname.match(/^\/v1\/screens\/([^/]+)\/takeover$/);
      if (request.method === "POST" && takeoverMatch?.[1]) {
        const body = (await request.json()) as { cwd?: string; active?: unknown };
        if (!body.cwd) return json({ error: "cwd is required" }, 400);
        const isolation = extractRequestIsolationContext(request, body, url.searchParams);
        const cwd = safePath(body.cwd, isolation.directoryScope);
        const raw = body as { renew?: unknown; activity?: unknown };
        const input = Schema.decodeUnknownSync(ScreenTakeoverInput)(body);
        // `activity` is reported only by the server's VNC proxy, never by end-user clients.
        return json(await screens.takeover(takeoverMatch[1], cwd, input.active, {
          ...input,
          activity: raw.activity === true,
          browserProfileMode: isolation.browserProfileMode,
        }));
      }

      const pauseMatch = url.pathname.match(/^\/v1\/screens\/([^/]+)\/pause$/);
      if (request.method === "POST" && pauseMatch?.[1]) {
        const body = (await request.json()) as { cwd?: string; paused?: unknown };
        if (!body.cwd) return json({ error: "cwd is required" }, 400);
        const isolation = extractRequestIsolationContext(request, body, url.searchParams);
        const cwd = safePath(body.cwd, isolation.directoryScope);
        const input = Schema.decodeUnknownSync(ScreenPauseInput)({ paused: body.paused });
        return json(
          await screens.pauseAgent(pauseMatch[1], cwd, input.paused, {
            browserProfileMode: isolation.browserProfileMode,
          })
        );
      }

      const mcpDiscoverMatch = url.pathname.match(/^\/v1\/mcp\/connections\/([^/]+)\/discover$/);
      if (request.method === "POST" && mcpDiscoverMatch?.[1]) {
        const body = (await request.json()) as { configuration?: unknown; runtimeGeneration?: number };
        return json({ tools: await stdioMcp.discover(mcpDiscoverMatch[1], body.configuration, body.runtimeGeneration) });
      }

      const mcpCallMatch = url.pathname.match(/^\/v1\/mcp\/connections\/([^/]+)\/call$/);
      if (request.method === "POST" && mcpCallMatch?.[1]) {
        const body = (await request.json()) as {
          configuration?: unknown;
          toolName?: unknown;
          arguments?: unknown;
          runtimeGeneration?: number;
        };
        if (typeof body.toolName !== "string") return json({ error: "toolName is required" }, 400);
        // A connector call may outlast the idle timeout; it has its own budget.
        requestServer.timeout(request, 0);
        return json({
          result: await stdioMcp.call(
            mcpCallMatch[1],
            body.configuration,
            body.toolName,
            body.arguments,
            body.runtimeGeneration
          ),
        });
      }

      // File exchange with a connector's private state directory (specs/009 §3.3.3).
      const exchangeInbound = url.pathname.match(/^\/v1\/mcp\/connections\/([^/]+)\/exchange\/inbound\/([^/]+)$/);
      if (request.method === "GET" && exchangeInbound?.[1] && exchangeInbound[2]) {
        const file = await mcpExchange.readInbound(exchangeInbound[1], exchangeInbound[2]);
        // A large media file may outlast the idle timeout.
        requestServer.timeout(request, 0);
        return new Response(file.body, {
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(file.size),
            "cache-control": "no-store",
          },
        });
      }
      const exchangeOutboundFile = url.pathname.match(/^\/v1\/mcp\/connections\/([^/]+)\/exchange\/outbound\/([^/]+)\/([^/]+)$/);
      if (request.method === "PUT" && exchangeOutboundFile?.[1] && exchangeOutboundFile[2] && exchangeOutboundFile[3]) {
        requestServer.timeout(request, 0);
        const length = request.headers.get("content-length");
        return json(
          await mcpExchange.writeOutbound(
            exchangeOutboundFile[1],
            exchangeOutboundFile[2],
            exchangeOutboundFile[3],
            request.body,
            length !== null && /^\d+$/.test(length) ? Number(length) : undefined
          )
        );
      }
      const exchangeOutboundDirectory = url.pathname.match(/^\/v1\/mcp\/connections\/([^/]+)\/exchange\/outbound\/([^/]+)$/);
      if (request.method === "DELETE" && exchangeOutboundDirectory?.[1] && exchangeOutboundDirectory[2]) {
        await mcpExchange.removeOutbound(exchangeOutboundDirectory[1], exchangeOutboundDirectory[2]);
        return json({ ok: true });
      }

      const mcpForgetMatch = url.pathname.match(/^\/v1\/mcp\/connections\/([^/]+)\/state$/);
      if (request.method === "DELETE" && mcpForgetMatch?.[1]) {
        const generation = request.headers.get("x-outcomego-mcp-generation");
        if (generation === null) return json({ error: "Runtime generation required" }, 400);
        await stdioMcp.forget(mcpForgetMatch[1], Number(generation));
        return json({ ok: true });
      }

      const mcpConnectionMatch = url.pathname.match(/^\/v1\/mcp\/connections\/([^/]+)$/);
      if (request.method === "GET" && mcpConnectionMatch?.[1]) {
        return json(stdioMcp.status(mcpConnectionMatch[1]));
      }
      if (request.method === "DELETE" && mcpConnectionMatch?.[1]) {
        const generation = request.headers.get("x-outcomego-mcp-generation");
        await stdioMcp.close(mcpConnectionMatch[1], generation === null ? undefined : Number(generation));
        return json({ ok: true });
      }

      if (request.method === "POST" && url.pathname === COMPUTER_API_PATHS.turns) {
        const rawBody = await request.json();
        const isolation = extractRequestIsolationContext(request, rawBody, url.searchParams);
        if (isolation.controlTokenEpoch !== undefined) {
          const bodyEpochCheck = lifecycle.validateAndAdvanceEpochs(isolation.controlTokenEpoch);
          if (!bodyEpochCheck.ok) {
            return json(
              {
                error: bodyEpochCheck.error,
                currentControlEpoch: bodyEpochCheck.currentControlEpoch,
              },
              bodyEpochCheck.status
            );
          }
        }
        const decoded = Schema.decodeUnknownSync(ComputerTurnRequest)(rawBody);
        safePath(decoded.cwd, isolation.directoryScope);
        const mergedTargetContext = mergeTargetComputerContext(
          decoded.targetComputerContext,
          isolation
        );
        const input = mergedTargetContext
          ? { ...decoded, targetComputerContext: mergedTargetContext }
          : decoded;
        await setBoxClock(input.timeZone);
        const events = await runtime.run(input, request.signal, {
          desktopRequired: isolation.desktopRequired,
          browserProfileMode: isolation.browserProfileMode,
          directoryScope: isolation.directoryScope,
        });
        return computerEventResponse(request, requestServer, events, {
          onCancel: async () => {
            // A disconnected worker must not leave tools or child tasks
            // alive on a run it has already marked interrupted.
            await runtime.cancel(input.runId, undefined, { source: "client_disconnected" }).catch(() => {});
          },
        });
      }

      const cancelMatch = url.pathname.match(/^\/v1\/turns\/([^/]+)\/cancel$/);
      if (request.method === "POST" && cancelMatch?.[1]) {
        const body = await request.json().catch(() => null) as { reason?: unknown; recovery?: unknown } | null;
        const cancelled = await runtime.cancel(cancelMatch[1], body?.reason === "user_message" || body?.reason === "parent_message" || body?.reason === "stop" ? body.reason : undefined, { recovery: body?.recovery === true });
        return cancelled ? json({ ok: true }) : json({ ok: false, error: "run_not_dispatched" }, 409);
      }

      const backgroundShellsMatch = url.pathname.match(/^\/v1\/bots\/([^/]+)\/background-shells\/stop$/);
      if (request.method === "POST" && backgroundShellsMatch?.[1])
        return json({ stopped: runtime.stopBackgroundShells(decodeURIComponent(backgroundShellsMatch[1])) });

      const backgroundShellRunsMatch = url.pathname.match(/^\/v1\/bots\/([^/]+)\/background-shells\/stop-runs$/);
      if (request.method === "POST" && backgroundShellRunsMatch?.[1]) {
        const body = await request.json().catch(() => null) as { runIds?: unknown } | null;
        if (!body || !Array.isArray(body.runIds) || body.runIds.some(id => typeof id !== "string" || !id.length))
          return json({ error: "runIds must be an array of run IDs" }, 400);
        const runIds = body.runIds as string[];
        return json({ stopped: runtime.stopBackgroundShells(decodeURIComponent(backgroundShellRunsMatch[1]), runIds), runIds });
      }

      const contextSessionMatch = url.pathname.match(/^\/v1\/context-sessions\/([^/]+)$/);
      if (request.method === "GET" && contextSessionMatch?.[1]) {
        return json(await runtime.contextState(contextSessionMatch[1]));
      }
      if (request.method === "DELETE" && contextSessionMatch?.[1]) {
        const body = (await request.json().catch(() => ({}))) as { sessionPath?: unknown };
        await runtime.deleteContextSession(
          contextSessionMatch[1],
          typeof body.sessionPath === "string" ? body.sessionPath : undefined
        );
        return json({ ok: true });
      }

      if (request.method === "POST" && url.pathname === COMPUTER_API_PATHS.inferenceStream) {
        const rawBody = await request.json();
        const isolation = extractRequestIsolationContext(request, rawBody, url.searchParams);
        if (isolation.controlTokenEpoch !== undefined) {
          const bodyEpochCheck = lifecycle.validateAndAdvanceEpochs(isolation.controlTokenEpoch);
          if (!bodyEpochCheck.ok) {
            return json(
              {
                error: bodyEpochCheck.error,
                currentControlEpoch: bodyEpochCheck.currentControlEpoch,
              },
              bodyEpochCheck.status
            );
          }
        }
        const body = parseComputerStreamInferenceRequest(rawBody);
        const cwd = safePath(
          typeof body.cwd === "string" ? body.cwd : workspaceRoot,
          isolation.directoryScope
        );
        const abort = new AbortController();
        const signal = AbortSignal.any([request.signal, abort.signal]);
        const encoder = new TextEncoder();
        const iterator = runtime.streamInfer({ ...body, cwd, signal });
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const next = await iterator.next();
              if (next.done) {
                controller.close();
                return;
              }
              controller.enqueue(encoder.encode(JSON.stringify(next.value) + "\n"));
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              controller.enqueue(
                encoder.encode(
                  JSON.stringify({ type: "error", code: "inference_failed", message }) + "\n"
                )
              );
              controller.close();
            }
          },
          cancel() {
            abort.abort();
            void iterator.return?.();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            "content-type": "application/x-ndjson; charset=utf-8",
            "cache-control": "no-store",
          },
        });
      }

      if (request.method === "POST" && url.pathname === COMPUTER_API_PATHS.inference) {
        const rawBody = await request.json();
        const isolation = extractRequestIsolationContext(request, rawBody, url.searchParams);
        if (isolation.controlTokenEpoch !== undefined) {
          const bodyEpochCheck = lifecycle.validateAndAdvanceEpochs(isolation.controlTokenEpoch);
          if (!bodyEpochCheck.ok) {
            return json(
              {
                error: bodyEpochCheck.error,
                currentControlEpoch: bodyEpochCheck.currentControlEpoch,
              },
              bodyEpochCheck.status
            );
          }
        }
        const body = parseComputerInferenceRequest(rawBody);
        const cwd = safePath(
          typeof body.cwd === "string" ? body.cwd : workspaceRoot,
          isolation.directoryScope
        );
        if (isolation.desktopRequired === false && body.screenBotId) {
          return json(
            { error: "Desktop screen observation is disabled when desktopRequired is false" },
            400
          );
        }
        try {
          request.signal.throwIfAborted();
          const observation = body.screenBotId
            ? await boundToolImage(
                await screens.actComputerUse(
                  body.screenBotId,
                  cwd,
                  [{ action: "screenshot" }],
                  request.signal,
                  { browserProfileMode: isolation.browserProfileMode }
                ),
                "image/png",
                true
              )
            : undefined;
          request.signal.throwIfAborted();
          if (observation && observation.type !== "image") throw new Error("Review screen observation could not be processed");
          const inferred = await runtime.inferWithMetrics({
            kind: body.kind,
            instructions: body.instructions,
            prompt: body.prompt,
            ...(observation?.type === "image" ? { images: [observation] } : {}),
            cwd,
            timeoutMs: Math.max(1_000, Math.min(body.timeoutMs, 90_000)),
            model: body.model,
            reasoning: body.reasoning,
            ...(body.enterprisePolicy ? { enterprisePolicy: body.enterprisePolicy } : {}),
            ...(body.retryBudget ? { retryBudget: body.retryBudget } : {}),
            signal: request.signal,
          });
          return json(inferred);
        } catch (error) {
          const failure = inferenceFailure(error);
          return json({ error: failure.error }, failure.status);
        }
      }

      return json({ error: "not_found" }, 404);
    } catch (error) {
      if (error instanceof ExchangeError) return json({ error: error.code }, error.status);
      return json({ error: error instanceof Error ? error.message : String(error) }, 400);
    }
  },
});

let shutdownPromise: Promise<void> | null = null;
const shutdown = (): Promise<void> => {
  if (shutdownPromise) return shutdownPromise;
  server.stop();
  runtime.closeIdleProviderConnections();
  shutdownPromise = Promise.all([
    browserNetwork.close(),
    runtime.disposeAllAcpSessions("shutdown").catch((error) => console.warn(`ACP session shutdown failed: ${String(error)}`)),
    runtime.recordLeftRunningProcesses().catch((error) => console.warn(`Left-running process record failed: ${String(error)}`)),
    stdioMcp.closeAll(),
    // A source a bot removed without running apt since must not come back at the next start.
    keepSources().catch((error) => console.error(`outcomego installs: keeping apt sources failed: ${String(error)}`)),
    (async () => {
      await Promise.all([agentStores.closeAll(), screens.shutdown(), lifecycle.flushPersistence()]);
      if (lifecycle.lifecycleMode !== "wiped") {
        // Include browser profiles: periodic snapshots defer a running browser's profile.
        boxStore.scheduleSnapshot(0, { sand: true, chrome: true });
        await boxStore.flushScheduledSnapshots();
      }
    })(),
  ]).then(() => undefined);
  return shutdownPromise;
};

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    // Exit explicitly: desktop processes would otherwise keep the gateway
    // alive until Docker kills the container.
    void shutdown()
      .catch((error) => {
        console.error(`OutcomeGo computer gateway shutdown failed: ${String(error)}`);
        process.exitCode = 1;
      })
      .finally(() => process.exit());
  });
}

console.log(`OutcomeGo computer gateway listening on ${server.url}`);
