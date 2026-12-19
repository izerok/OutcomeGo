import { ServerUpdates, serverUpdateRoute, updateChannelRoute } from "./server-updates";
import { internalNotificationsRoute } from "./routes/internal-notifications";
import { machineChannelResponse } from "./machine-http";
import { connectorTransferResponse, boundedRequest } from "./connector-transfer-http";
import { automationWebhookBinding, receiveAutomationWebhook } from "./automation-webhooks";
import { AdminBroadcastInput, DynamicToolCallRequest, ShellCompletionInput } from "@outcomego/contracts";
import { Effect } from "effect";
import { timingSafeEqual } from "node:crypto";
import { AppService } from "./app-service";
import { assertEnterpriseClientCapabilities } from "./api-auth";
import { ensureHubProxyShadowSession, verifyHubProxyRequest } from "./hub-proxy-auth";
import { assetResponse } from "./asset-http";
import { auth, authPrisma } from "./auth";
import { parseAuthMode } from "./auth-mode";
import {
  authRequestWithClientIp,
  loginOriginAllowed,
  resolveClientIp,
  resolveRequestOrigin,
} from "./auth-request";
import { corsHeaders, errorResponse, json, parseBody, withCors } from "./http";
import { ownerExists, runOwnerCredentialCommand, setupOwnerIfNone } from "./owner-credentials";
import { createSetupOwnerHandler } from "./setup-route";
import { botRoutes } from "./routes/bot";
import { channelRoutes } from "./routes/channel";
import { clientRoutes } from "./routes/client";
import { run, type RouteContext } from "./routes/context";
import { conversationRoutes } from "./routes/conversation";
import { eventRoutes } from "./routes/event";
import { pluginMutationRoutes } from "./routes/plugin-mutation";
import { pluginQueryRoutes } from "./routes/plugin-query";
import { createActivityRoutes } from "./routes/activity";
import { createScheduleRoutes } from "./routes/schedule";
import { calendarFeedResponse, createCalendarFeedRoutes } from "./routes/calendar-feed";
import { caldavResponse } from "./routes/caldav";
import { createCalendarSyncAccountRoutes } from "./routes/calendar-sync-accounts";
import { createExternalCalendarRoutes } from "./routes/external-calendar";
import { libraryRoutes } from "./routes/library";
import { outcomeRoutes } from "./routes/outcome";
import { outcomeInboxRoutes } from "./routes/outcome-inbox";
import { routineRoutes } from "./routes/routine";
import { humanWorkRoutes } from "./routes/human-work";
import { settingsRoutes } from "./routes/settings";
import { transcriptionRoutes } from "./routes/transcription";
import { internalWorkspaceModelRoutes, workspaceModelRoutes } from "./routes/workspace-model";
import { internalHandoverRoutes } from "./routes/internal-handover";
import {
  enterpriseCollaborationRoutes,
  internalEnterpriseCollaborationRoutes,
} from "./routes/enterprise-collaboration";
import {
  enterpriseTemplateRoutes,
  internalEnterpriseTemplateRoutes,
} from "./routes/template";
import {
  executionEnvironmentRoutes,
  internalExecutionEnvironmentRoutes,
} from "./routes/execution-environment";
import { CONTROL_EPOCH_HEADER } from "./services/execution-environment";
import { buildAuthConfigResponse, getServerSpaceConfig, resolveEffectiveAuthMode } from "./space-mode";
import { systemVersion, systemVersionEndpointPayload } from "./system-version";
import { ScreenVncProxy, type VncConnection } from "./screen-vnc";
import { BrowserNetworkService, networkStore, type NetworkConnection } from "./services/browser-network-service";
import { ScreenFrameStreamService, type ScreenStreamConnection } from "./services/screen-frame-stream-service";
import { isVoiceStreamPath, voiceRoutes } from "./routes/voice";
import type { VoiceConnectionData } from "./services/voice-session";
import { PluginWebhookReceiver } from "./services/plugin/work-webhook";
import { createWebStaticHandler } from "./web-static";

const port = Number(process.env.OUTCOMEGO_PORT ?? 8787);

const controlToken = process.env.OUTCOMEGO_CONTROL_TOKEN ?? "local-compose-only-change-me";

const proxySecret = process.env.OUTCOMEGO_PROXY_SECRET ?? "";

const trustPrivateForwarder = ["proxy", "tailscale"].includes(process.env.OUTCOMEGO_ACCESS_MODE ?? "");

const authMode = resolveEffectiveAuthMode(parseAuthMode(process.env.OUTCOMEGO_AUTH_MODE));

// First-boot owner setup over HTTP exists only while a one-time setup token
// is provisioned (bare-metal first boot generates it and shows it on the
// console). Without the token the route is absent; with an owner already
// created it permanently answers 409. See setup-route.ts.
const setupOwnerHandler =
  authMode === "required"
    ? createSetupOwnerHandler({
        token: process.env.OUTCOMEGO_SETUP_TOKEN,
        setupOwner: setupOwnerIfNone,
      })
    : null;

const webStatic = createWebStaticHandler(process.env.OUTCOMEGO_WEB_ROOT);

const release = systemVersion();

if (process.argv[2] === "owner-credentials") {
  try {
    await runOwnerCredentialCommand();
  } finally {
    await authPrisma.$disconnect();
  }
  process.exit(0);
}

const app = new AppService(authMode);
const pluginWebhook = new PluginWebhookReceiver(
  app.prisma,
  (event) => app.routines.dispatchEventToAll(event),
  (connectionId, options) => app.pluginWorkSyncer.requestRefresh(connectionId, options),
  undefined,
  (connectionId) => app.pluginWorkNotifier.evaluate(connectionId)
);
const serverUpdates = new ServerUpdates(
  app.agentData.assetRoot,
  release.releaseVersion,
  Date.now,
  release.updateChannel === "beta"
);

await Effect.runPromise(app.boot());

const prunePluginWebhookReceipts = () => {
  void pluginWebhook.pruneReceipts().catch(() => console.warn("Plugin webhook receipt cleanup failed"));
};
prunePluginWebhookReceipts();
const pluginWebhookPruneTimer = setInterval(prunePluginWebhookReceipts, 60 * 60_000);
pluginWebhookPruneTimer.unref?.();

let enterpriseUsageFlushTimer: ReturnType<typeof setInterval> | null = null;
if (app.modelGovernance.isEnterprise()) {
  const flushEnterpriseUsageReports = () => {
    void app.modelGovernance.usageMeter
      .flushPendingReportsToHub(100)
      .catch(() => console.warn("Enterprise usage report flush failed"));
  };
  flushEnterpriseUsageReports();
  enterpriseUsageFlushTimer = setInterval(flushEnterpriseUsageReports, 30_000);
  enterpriseUsageFlushTimer.unref?.();
}

const vnc = new ScreenVncProxy({
  endpoint: (botId) => app.screens.vncEndpoint(botId),
  authorized: async ({ botId, sessionId }) => {
    const [bot, session] = await Promise.all([
      app.prisma.bot.findUnique({
        where: { id: botId },
        select: { status: true, spaceType: true, ownerUserId: true, enterpriseLifecycleStatus: true },
      }),
      authMode === "disabled"
        ? Promise.resolve({ id: "local", userId: null as string | null })
        : sessionId
          ? authPrisma.session.findFirst({
              where: { id: sessionId, expiresAt: { gt: new Date() } },
              select: { id: true, userId: true },
            })
          : Promise.resolve(null),
    ]);
    if (!bot || bot.status !== "active" || !session) return false;
    if (bot.spaceType === "enterprise") {
      if (bot.enterpriseLifecycleStatus !== "active") return false;
      if (authMode === "required" && (!session.userId || session.userId !== bot.ownerUserId)) {
        return false;
      }
    }
    return true;
  },
  // Best effort: a missed report only lets the idle timer run slightly longer.
  onActivity: (botId) => { void run(app.screenActivity(botId)).catch(() => undefined); },
});

const authorizedInternal = (request: Request): boolean => {
  const supplied = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  const expectedBytes = Buffer.from(controlToken);
  const suppliedBytes = Buffer.from(supplied);
  return (
    expectedBytes.length === suppliedBytes.length && timingSafeEqual(expectedBytes, suppliedBytes)
  );
};

const browserNetwork = new BrowserNetworkService(
  networkStore(app.prisma),
  app.machines,
  authorizedInternal,
  {
    canUseMachineAsEgress: (machineId, computerId) =>
      app.hostMachineGrants.canUseAsBrowserEgress(machineId, computerId),
  }
);
const screenFrameStream = new ScreenFrameStreamService(app.machines, authorizedInternal, Date.now, {
  isSessionValid: async (sessionId) => {
    if (authMode === "disabled") return true;
    const session = await authPrisma.session.findFirst({
      where: { id: sessionId, expiresAt: { gt: new Date() } },
      select: { id: true },
    });
    return Boolean(session);
  },
});
app.voice.screenBridge = { machines: app.machines, frames: screenFrameStream };
app.setVncBotRevoker((botId) => vnc.revokeBot(botId));
const voiceWebsocket = app.voice.websocket();
type ServerWebSocketData = VncConnection | NetworkConnection | VoiceConnectionData | ScreenStreamConnection;
const isNetwork = (data: ServerWebSocketData): data is NetworkConnection => "kind" in data && data.kind === "browser-network";
const isScreenStream = (data: ServerWebSocketData): data is ScreenStreamConnection => "kind" in data && data.kind === "screen-stream";
const isVoice = (data: ServerWebSocketData): data is VoiceConnectionData => "connection" in data && "sessionId" in data;
const server = Bun.serve<ServerWebSocketData>({
  hostname: process.env.OUTCOMEGO_SERVER_HOST ?? "0.0.0.0",
  port,
  idleTimeout: 255,
  maxRequestBodySize: Number.MAX_SAFE_INTEGER,
  websocket: {
    maxPayloadLength: 1024 * 1024, backpressureLimit: 4 * 1024 * 1024, closeOnBackpressureLimit: true, idleTimeout: 60, sendPings: true,
    open: socket => isNetwork(socket.data) ? browserNetwork.websocket.open?.(socket as any) : isScreenStream(socket.data) ? screenFrameStream.websocket.open(socket as any) : isVoice(socket.data) ? voiceWebsocket.open?.(socket as any) : vnc.websocket.open?.(socket as any),
    message: (socket, message) => isNetwork(socket.data) ? browserNetwork.websocket.message(socket as any, message) : isScreenStream(socket.data) ? screenFrameStream.websocket.message(socket as any, message) : isVoice(socket.data) ? voiceWebsocket.message(socket as any, message) : vnc.websocket.message(socket as any, message),
    close: (socket, code, reason) => isNetwork(socket.data) ? browserNetwork.websocket.close?.(socket as any, code, reason) : isScreenStream(socket.data) ? screenFrameStream.websocket.close(socket as any) : isVoice(socket.data) ? voiceWebsocket.close?.(socket as any, code, reason) : vnc.websocket.close?.(socket as any, code, reason),
  },
  async fetch(request, requestServer) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/calendar/feed/")) return await calendarFeedResponse(app.calendarFeeds, request, url.pathname);
    if (url.pathname === "/.well-known/caldav" || url.pathname === "/caldav" || url.pathname.startsWith("/caldav/"))
      return await caldavResponse({ service: app.caldav, auth: app.caldavAuth, find: (id) => app.calendarSyncAccounts.find(id), writer: app.caldavWriter }, request, url, requestServer.requestIP(request)?.address ?? "unknown");
    if (request.method === "OPTIONS")
      return new Response(null, { status: 204, headers: corsHeaders });
    if (webStatic) {
      const staticResponse = await webStatic.serve(request, url);
      if (staticResponse) return staticResponse;
    }
    const path = url.pathname.replace(/^\/api\/v0(?=\/|$)/, "/api");
    const networkRequest=request;
    const requestIpServer={requestIP:()=>requestServer.requestIP(networkRequest)};
    try {
      if (request.method === "GET" && path === "/api/machines/channel/browser-network-identity") {
        await app.machines.authenticate(request);
        return json({ deploymentId: (await networkStore(app.prisma).read()).deploymentId });
      }
      if (request.method === "GET" && path === "/api/machines/channel/browser-network") return await browserNetwork.upgrade(request, requestServer, "device");
      if (request.method === "GET" && path === "/api/internal/browser-network/channel") return await browserNetwork.upgrade(request, requestServer, "computer");
      if (request.method === "GET" && path === "/api/machines/channel/screen-stream") return await screenFrameStream.upgrade(request, requestServer, "device");
      if (request.method === "GET" && path === "/api/internal/machines/screen-stream") return await screenFrameStream.upgrade(request, requestServer, "internal-viewer", url.searchParams.get("machineId") ?? undefined);
      if(path==="/api/internal/connector-transfer" && request.method==="POST") {
        if(!authorizedInternal(request))return json({error:{code:"unauthorized",message:"Unauthorized"}},401);
        requestServer.timeout(networkRequest,0);
        return await connectorTransferResponse(request,app.internalTools);
      }
      if (path.startsWith("/api/machines/channel/")) {
        requestServer.timeout(networkRequest, 0);
        return await machineChannelResponse(app.machines, request, path);
      }
      const machineRelay = path.match(/^\/api\/internal\/machines\/([\da-f-]{36})\/bridge(\/.*)$/i);
      if (machineRelay) {
        if (!authorizedInternal(request)) return json({ error: "Unauthorized" }, 401);
        const scopeTypeHeader = request.headers.get("x-outcomego-grant-scope-type");
        const scopeType =
          scopeTypeHeader === "task" || scopeTypeHeader === "bot" ? scopeTypeHeader : undefined;
        await app.machines.assertRoutable(machineRelay[1]!, {
          ownerUserId: request.headers.get("x-outcomego-owner-user-id"),
          scopeType,
          scopeId: request.headers.get("x-outcomego-grant-scope-id"),
          capability:
            request.headers.get("x-outcomego-machine-capability") ??
            machineRelay[2]!.replace(/^\/v1\//, ""),
        });
        requestServer.timeout(networkRequest, 0);
        return await app.machines.relay.forward(machineRelay[1]!, machineRelay[2]!, request);
      }
      if (request.method === "GET" && path === "/api/internal/computer-network-policy") {
        if (!authorizedInternal(request)) return json({ error: "Unauthorized" }, 401);
        return json(await app.computerNetworkPolicySnapshot(url.searchParams.get("computerId")));
      }
      const pluginHook = path.match(/^\/api\/plugin-webhooks\/([^/]+)$/);
      if (pluginHook && request.method === "POST") return await pluginWebhook.receive(pluginHook[1]!, request);
      request=boundedRequest(request,280*1024*1024);
      if (path === "/api/internal/system/update-agent") {
        if (!authorizedInternal(request)) return json({ error: { code: "unauthorized" } }, 401);
        if (request.method !== "POST") return json({ error: { code: "method_not_allowed" } }, 405);
        return json(serverUpdates.heartbeat(await request.json()));
      }
      const automationHook = path.match(/^\/api\/automation-hooks\/([a-zA-Z0-9_-]{1,100})$/);
      if (automationHook && request.method === "POST") {
        const native=await app.automationWebhooks.receive(automationHook[1]!,request);
        if(native)return native;
        const binding = await automationWebhookBinding(automationHook[1]!);
        if (!binding) return json({ error: "Webhook not found" }, 404);
        return await receiveAutomationWebhook(
          request,
          binding,
          (binding.secretEnv ? process.env[binding.secretEnv] : "") ?? "",
          (owner, event, routineId) =>
            routineId
              ? app.routines.dispatchEventToRoutine(owner, routineId, event)
              : app.routines.dispatchEvent(owner, event)
        );
      }
      const publicTemplate = path.match(/^\/api\/templates\/([a-f0-9-]{36})$/i);
      if (request.method === "GET" && publicTemplate?.[1]) return json(await app.sharedTemplateRecipe(publicTemplate[1], true));
      if (request.method === "GET" && path === "/api/auth/config") {
        // setupRequired tells first-boot clients to offer owner creation
        // instead of sign-in. It is only ever true while a setup token is
        // provisioned and no owner exists yet; older clients ignore it.
        let setupRequired = false;
        if (setupOwnerHandler) {
          try {
            setupRequired = !(await ownerExists());
          } catch {
            setupRequired = false;
          }
        }
        return json({ ...buildAuthConfigResponse(authMode), setupRequired });
      }
      if (path === "/api/auth/setup-owner" && setupOwnerHandler) {
        const effectiveOrigin = resolveRequestOrigin(request, requestIpServer, proxySecret, {
          trustPrivateForwarder,
        });
        return withCors(
          await setupOwnerHandler(request, {
            clientIp:
              resolveClientIp(request, requestIpServer, proxySecret, {
                trustPrivateForwarder,
              }) || "unknown",
            effectiveOrigin,
          })
        );
      }
      if (request.method === "GET" && path === "/api/system/version") {
        return json(systemVersionEndpointPayload(process.env, serverUpdates.updateChannel));
      }
      if (request.method === "POST" && url.pathname === "/api/auth/login") {
        const effectiveOrigin = resolveRequestOrigin(request, requestIpServer, proxySecret, {
          trustPrivateForwarder,
        });
        if (!loginOriginAllowed(request, effectiveOrigin)) {
          return json(
            { error: { code: "invalid_origin", message: "Origin does not match this server" } },
            403
          );
        }
        const loginRequest = authRequestWithClientIp(
          request,
          requestIpServer,
          proxySecret,
          new URL("/api/auth/sign-in/username", request.url),
          await request.text(),
          { trustPrivateForwarder, fallbackOrigin: effectiveOrigin, stripCookies: true }
        );
        return withCors(await auth.handler(loginRequest));
      }
      if (url.pathname === "/api/auth/sign-in/username") {
        return json({ error: { code: "not_found", message: "Not found" } }, 404);
      }
      if (request.method === "POST" && url.pathname === "/api/auth/sign-out") {
        const authRequest = authRequestWithClientIp(
          request,
          requestIpServer,
          proxySecret,
          undefined,
          await request.text(),
          { trustPrivateForwarder }
        );
        const signingOutSession = authMode === "required" ? await auth.api.getSession({ headers: authRequest.headers }) : null;
        // Retire the owner session before releasing its computers. Otherwise a
        // reconnect can mint a fresh device credential while sign-out is pending.
        const response = await auth.handler(authRequest);
        if (response.ok && signingOutSession) {
          vnc.revokeSession(signingOutSession.session.id);
          screenFrameStream.revokeSession(signingOutSession.session.id);
          try {
            await app.userLocations.revokeOwner(signingOutSession.user.id);
          } finally {
            // Location cleanup must not prevent the existing device revocations.
            await run(app.disablePushDevicesForSession(signingOutSession.session.id));
            await app.machines.revokeSession(signingOutSession.session.id);
          }
        }
        return withCors(response);
      }
      if (url.pathname.startsWith("/api/auth/")) {
        return withCors(
          await auth.handler(
            authRequestWithClientIp(request, requestIpServer, proxySecret, undefined, undefined, {
              trustPrivateForwarder,
            })
          )
        );
      }
      if(request.method === "GET" && path === "/api/internal/computer-display") {
        if(!authorizedInternal(request))return json({error:"Unauthorized"},401);
        return json(await app.machines.display(url.searchParams.get("computerId")));
      }
      if (request.method === "POST" && path === "/api/internal/tools/call") {
        if (!authorizedInternal(request)) {
          return json({ error: { code: "unauthorized", message: "Unauthorized" } }, 401);
        }
        requestServer.timeout(networkRequest, 0);
        return json(
          await Effect.runPromise(app.handleDynamicTool(await parseBody(request, DynamicToolCallRequest)), {signal:request.signal})
        );
      }
      if (request.method === "POST" && path === "/api/internal/automation-events") {
        if (!authorizedInternal(request)) return json({ error: { code: "unauthorized", message: "Unauthorized" } }, 401);
        const input = await request.json() as { owner?: { kind: "bot" | "group"; id: string }; event?: unknown };
        if (!input.owner || !["bot", "group"].includes(input.owner.kind) || typeof input.owner.id !== "string" || !/^[a-f0-9-]{36}$/i.test(input.owner.id)) return json({ error: { code: "invalid_owner", message: "A valid event owner is required" } }, 400);
        return json({ executions: await app.routines.dispatchEvent(input.owner, input.event) });
      }
      if (request.method === "POST" && path === "/api/internal/shell-completions") {
        if (!authorizedInternal(request)) return json({ error: { code: "unauthorized", message: "Unauthorized" } }, 401);
        const computerIdHeader = request.headers.get("x-outcomego-computer-id");
        const epochHeader = request.headers.get(CONTROL_EPOCH_HEADER);
        if (computerIdHeader && epochHeader !== null) {
          await app.computerClientPool.validateCallbackEpoch(computerIdHeader, epochHeader);
        }
        return json(await app.messaging.completeShell(await parseBody(request, ShellCompletionInput)));
      }
      if (path.startsWith("/api/internal/execution-environments")) {
        const envResponse = await internalExecutionEnvironmentRoutes(request, path, {
          registry: app.computerRegistry,
          clientPool: app.computerClientPool,
          lifecycle: app.environmentLifecycle,
          hostMachineGrants: app.hostMachineGrants,
          authorizedInternal,
        });
        if (envResponse) return envResponse;
      }
      if (path.startsWith("/api/internal/handover/")) {
        const handoverResponse = await internalHandoverRoutes(request, path, {
          prisma: app.prisma,
          revocation: app.botRevocation,
          exporter: app.handoverExporter,
          importer: app.handoverImporter,
          authorizedInternal,
        });
        if (handoverResponse) return handoverResponse;
      }
      if (path.startsWith("/api/internal/enterprise/collab/")) {
        const collabResponse = await internalEnterpriseCollaborationRoutes(request, path, {
          enterprise: app.enterprise,
          authorizedInternal,
        });
        if (collabResponse) return collabResponse;
      }
      if (path === "/api/internal/templates/directives") {
        const templateDirectiveResponse = await internalEnterpriseTemplateRoutes(
          { request, path },
          {
            enterpriseTemplates: app.enterpriseTemplates,
            authorizedInternal,
          }
        );
        if (templateDirectiveResponse) return templateDirectiveResponse;
      }
      if (request.method === "POST" && path === "/api/internal/broadcast") {
        if (!authorizedInternal(request)) {
          return json({ error: { code: "unauthorized", message: "Unauthorized" } }, 401);
        }
        return json(await run(app.broadcast(await parseBody(request, AdminBroadcastInput))));
      }
      if (path.startsWith("/api/internal/machines")) {
        if (!authorizedInternal(request)) return json({error:{code:"unauthorized",message:"Unauthorized"}},401);
        if(path === "/api/internal/machines" && request.method === "GET")return json(await app.machines.list());
        if(path === "/api/internal/machines/preferred" && request.method === "GET")return json(await app.machines.preferred(url.searchParams.get("botId") ?? "", url.searchParams.get("channelId") ?? undefined));
        if(path === "/api/internal/machines/messages" && request.method === "GET")return json(await app.machines.messagesMachine(url.searchParams.get("botId") ?? "", url.searchParams.get("channelId") ?? undefined, url.searchParams.get("machineId") ?? undefined));
        if(path === "/api/internal/machines/screen" && request.method === "GET")return json(await app.machines.screenMachine(url.searchParams.get("botId") ?? "", url.searchParams.get("channelId") ?? undefined, url.searchParams.get("machineId") ?? undefined));
        const screenFrameMatch = path.match(/^\/api\/internal\/machines\/([\da-f-]{36})\/screen-frame$/i);
        if(screenFrameMatch && request.method === "GET")return json(screenFrameStream.latestFrameJson(screenFrameMatch[1]!));
        if(path === "/api/internal/machines/register" && request.method === "POST")return json(await app.machines.save(await request.json()));
        if(path === "/api/internal/machines/observe" && request.method === "POST")return json(await app.machines.observe(await request.json()));
        return json({error:{code:"not_found",message:"Not found"}},404);
      }
      if (request.method === "GET" && path === "/api/internal/busy-bots") {
        // `outcomego update --when-idle` asks with the installation's control token before it stops anything.
        if (!authorizedInternal(request)) return json({ error: { code: "unauthorized", message: "Unauthorized" } }, 401);
        return json(await run(app.busyBots()));
      }
      if (path === "/api/internal/server-settings/web-search/credentials" || path === "/api/internal/server-settings/web-fetch/credentials") {
        if (!authorizedInternal(request))
          return json({ error: { code: "unauthorized", message: "Unauthorized" } }, 401);
        if (request.method !== "GET")
          return json({ error: { code: "method_not_allowed", message: "Method not allowed" } }, 405);
        const space = getServerSpaceConfig();
        if (space.spaceKind === "enterprise") {
          return json({ mode: "hub_proxy", strategy: "failover", providers: [], cursor: 0 });
        }
        return json(await app.webProviders.credentials(path.includes("/web-fetch/") ? "fetch" : "search"));
      }
      if (path === "/api/internal/web-tools/search" || path === "/api/internal/web-tools/fetch") {
        if (!authorizedInternal(request))
          return json({ error: { code: "unauthorized", message: "Unauthorized" } }, 401);
        if (request.method !== "POST")
          return json({ error: { code: "method_not_allowed", message: "Method not allowed" } }, 405);
        const space = getServerSpaceConfig();
        if (space.spaceKind !== "enterprise" || !space.hubUrl || !space.enterpriseId || !space.enterpriseOwnerUserId) {
          return json(
            { error: { code: "enterprise_hub_not_configured", message: "Enterprise Hub web gateway is not configured." } },
            503,
          );
        }
        const hubToken = space.hubInstanceToken || process.env.OUTCOMEGO_HUB_INTERNAL_TOKEN || "";
        const kind = path.endsWith("/fetch") ? "fetch" : "search";
        const body = await request.text();
        try {
          const upstream = await fetch(`${space.hubUrl}/api/v1/models/gateway/v1/web/${kind}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "X-Hub-Internal-Token": hubToken,
              "X-OutcomeGo-Enterprise-Id": space.enterpriseId,
              "X-OutcomeGo-Member-Id": space.enterpriseOwnerUserId,
            },
            body,
            signal: AbortSignal.timeout(kind === "fetch" ? 65_000 : 35_000),
          });
          const payload = await upstream.json().catch(() => ({}));
          return json(payload, upstream.status);
        } catch (err) {
          return json(
            {
              error: {
                code: "hub_web_gateway_unreachable",
                message: err instanceof Error ? err.message : "Failed to reach enterprise Hub web gateway.",
              },
            },
            502,
          );
        }
      }
      if (path === "/api/internal/models/authorize-step") {
        if (!authorizedInternal(request))
          return json({ error: { code: "unauthorized", message: "Unauthorized" } }, 401);
        if (request.method !== "POST")
          return json({ error: { code: "method_not_allowed", message: "Method not allowed" } }, 405);
        const space = getServerSpaceConfig();
        if (space.spaceKind !== "enterprise" || !space.hubUrl || !space.enterpriseId || !space.enterpriseOwnerUserId) {
          return json(
            { error: { code: "enterprise_hub_not_configured", message: "Enterprise Hub model gateway is not configured." } },
            503,
          );
        }
        const rawBody = (await request.json().catch(() => ({}))) as Record<string, unknown>;
        const runId = typeof rawBody.runId === "string" && rawBody.runId.trim() ? rawBody.runId.trim() : "turn";
        const stepIndex =
          typeof rawBody.stepIndex === "number" && Number.isFinite(rawBody.stepIndex)
            ? Math.max(1, Math.trunc(rawBody.stepIndex))
            : 1;
        const botId = typeof rawBody.botId === "string" && rawBody.botId.trim() ? rawBody.botId.trim() : null;
        const capabilitySlot =
          typeof rawBody.capability === "string" && rawBody.capability.trim()
            ? rawBody.capability.trim()
            : "chat";
        const ownershipEpoch =
          typeof rawBody.ownershipEpoch === "number" && Number.isFinite(rawBody.ownershipEpoch)
            ? Math.max(1, Math.trunc(rawBody.ownershipEpoch))
            : 1;
        const delegationId =
          typeof rawBody.delegationId === "string" && rawBody.delegationId.trim()
            ? rawBody.delegationId.trim()
            : null;
        const invocationId = `${runId}:step-${stepIndex}:${crypto.randomUUID().slice(0, 8)}`;
        const hubToken = space.hubInstanceToken || process.env.OUTCOMEGO_HUB_INTERNAL_TOKEN || "";
        try {
          const upstream = await fetch(`${space.hubUrl}/api/v1/models/authorize-invocation`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(hubToken ? { "X-Hub-Internal-Token": hubToken } : {}),
              "X-OutcomeGo-Enterprise-Id": space.enterpriseId,
              ...(space.instanceId ? { "X-OutcomeGo-Instance-Id": space.instanceId } : {}),
              "X-OutcomeGo-Member-Id": space.enterpriseOwnerUserId,
            },
            body: JSON.stringify({
              invocationId,
              enterpriseId: space.enterpriseId,
              spaceId: space.enterpriseId,
              memberId: space.enterpriseOwnerUserId,
              ownerUserId: space.enterpriseOwnerUserId,
              botId,
              ownershipEpoch: botId ? ownershipEpoch : null,
              taskId: runId,
              delegationId,
              capabilitySlot,
              runtimeType: "pi",
              acpRuntimeId: null,
              acpModelSourceMode: null,
              costBearer: {
                enterpriseId: space.enterpriseId,
                departmentId: null,
                projectId: null,
                memberId: space.enterpriseOwnerUserId,
                delegationId,
                verified: true,
              },
              sideEffectPending: false,
              cancelled: false,
            }),
            signal: AbortSignal.timeout(10_000),
          });
          const payload = await upstream.json().catch(() => ({}));
          return json(payload, upstream.status);
        } catch (err) {
          return json(
            {
              error: {
                code: "hub_model_authorize_unreachable",
                message: err instanceof Error ? err.message : "Failed to reach enterprise Hub model authorization.",
              },
            },
            502,
          );
        }
      }
      if (path === "/api/internal/server-settings/notifications")
        return internalNotificationsRoute(request, app.apnsSettings, authorizedInternal);
      if (request.method === "PATCH" && path === "/api/internal/server-settings/inference") {
        if (!authorizedInternal(request)) {
          return json({ error: { code: "unauthorized", message: "Unauthorized" } }, 401);
        }
        return json(await run(app.updateInferenceSettings(await request.json().catch(() => null))));
      }
      if (request.method === "GET" && path === "/api/internal/server-settings") {
        if (!authorizedInternal(request)) {
          return json({ error: { code: "unauthorized", message: "Unauthorized" } }, 401);
        }
        return json(await run(app.serverSettings(url.searchParams.get("provider") ?? undefined)));
      }
      if (path === "/api/internal/workspace/token-usage") {
        const usageResponse = await internalWorkspaceModelRoutes(request, url, path, {
          modelGovernance: app.modelGovernance,
          authorizedInternal,
        });
        if (usageResponse) return usageResponse;
      }
      if (
        path === "/api/internal/server-settings/transcription" ||
        path === "/api/internal/server-settings/transcription/check" ||
        path === "/api/internal/server-settings/transcription/models"
      ) {
        if (!authorizedInternal(request))
          return json({ error: { code: "unauthorized", message: "Unauthorized" } }, 401);
        const response = await transcriptionRoutes({
          app,
          request,
          url,
          path: path.replace("/internal/", "/"),
          authMode,
          authenticatedSessionId: null,
        });
        if (response) return response;
        return json({ error: { code: "method_not_allowed", message: "Method not allowed" } }, 405);
      }
      if (request.method === "GET" && (url.pathname === "/health" || path === "/api/health")) {
        const runtime = await run(app.health());
        return json(
          { status: runtime.server, runtime, release },
          runtime.server === "ready" ? 200 : 503
        );
      }
      const publicCallback = request.method === "GET" && path === "/api/plugin-oauth/callback";
      const vncMatch = path.match(/^\/api\/bots\/([\da-f-]{36})\/screen\/vnc$/i);
      if (request.method === "GET" && vncMatch)
        return await vnc.upgrade(networkRequest, requestServer, vncMatch[1]!);
      const voiceStreamPath = isVoiceStreamPath(request.method, path);
      let authenticatedSessionId: string | null = null;
      let authenticatedUserId: string | null = null;
      let authenticatedUserName: string | null = null;
      if (authMode === "required" && !publicCallback && !voiceStreamPath) {
        const hubProxyAuth = await verifyHubProxyRequest(request, getServerSpaceConfig());
        if (hubProxyAuth.kind === "invalid") {
          return json(
            {
              error: {
                code: "unauthorized",
                message: "Enterprise Hub proxy authentication failed",
                reason: hubProxyAuth.reason,
              },
            },
            401
          );
        }
        if (hubProxyAuth.kind === "verified") {
          await ensureHubProxyShadowSession(app.prisma, hubProxyAuth.identity);
          authenticatedSessionId = hubProxyAuth.identity.sessionId;
          authenticatedUserId = hubProxyAuth.identity.memberId;
          authenticatedUserName = hubProxyAuth.identity.memberId;
        } else {
          const session = await auth.api.getSession({ headers: request.headers });
          if (!session) {
            return json(
              { error: { code: "unauthorized", message: "Sign in to OutcomeGo to continue" } },
              401
            );
          }
          authenticatedSessionId = session.session.id;
          authenticatedUserId = session.user.id;
          authenticatedUserName =
            session.user.name ?? (session.user as { username?: string | null }).username ?? session.user.email ?? null;
        }
      }
      if (!publicCallback && !voiceStreamPath && path.startsWith("/api/")) {
        assertEnterpriseClientCapabilities(request);
      }
      if (path === "/api/system/update")
        return await serverUpdateRoute(request, serverUpdates, authenticatedSessionId);
      if (path === "/api/system/update-channel")
        return await updateChannelRoute(request, serverUpdates, authenticatedSessionId);
      if (request.method === "POST" && vncMatch) {
        const response = json(await vnc.issue(vncMatch[1]!, authenticatedSessionId, request.headers.get("origin")));
        response.headers.set("cache-control", "no-store");
        return response;
      }
      const machineScreenStreamMatch = path.match(/^\/api\/machines\/([\da-f-]{36})\/screen-stream$/i);
      if (request.method === "GET" && machineScreenStreamMatch) {
        const expectedOrigin = resolveRequestOrigin(networkRequest, requestIpServer, proxySecret, {
          trustPrivateForwarder,
        });
        return await screenFrameStream.upgrade(
          networkRequest,
          requestServer,
          "viewer",
          machineScreenStreamMatch[1]!,
          { expectedOrigin, sessionId: authenticatedSessionId }
        );
      }
      // Attachments follow the account's authentication mode just like messages.
      // Knowing a content hash does not grant access to a private conversation.
      const assetMatch = path.match(/^\/api\/assets\/([a-f0-9]{64})$/i);
      if (["GET", "HEAD"].includes(request.method) && assetMatch?.[1]) {
        return await assetResponse(app.assets, app.agentData, request, url, assetMatch[1]);
      }
      const context: RouteContext = {
        app,
        request,
        url,
        path,
        authMode,
        authenticatedSessionId,
        authenticatedUserId,
        authenticatedUserName,
        server,
      };
      if (path === "/api/server-settings/browser-network") {
        const computerId = url.searchParams.get("computerId")?.trim() || null;
        const defaultComputer = computerId
          ? await app.computerRegistry.getDefaultComputer().catch(() => null)
          : null;
        const useScopedStore = Boolean(
          computerId && (!defaultComputer || computerId !== defaultComputer.id)
        );
        if (useScopedStore && computerId) {
          const scopedStore = networkStore(app.prisma, computerId);
          if (request.method === "GET") return json(await browserNetwork.viewForStore(scopedStore));
          if (request.method === "PATCH")
            return json(
              await browserNetwork.updateForStore(
                scopedStore,
                await request.json().catch(() => null),
                computerId
              ),
              202
            );
        } else {
          if (request.method === "GET") return json(await browserNetwork.view());
          if (request.method === "PATCH")
            return json(await browserNetwork.update(await request.json().catch(() => null)), 202);
        }
      }
      if (path === "/api/server-settings/browser-network/quality" && request.method === "POST") {
        const computerId = url.searchParams.get("computerId")?.trim() || null;
        const defaultComputer = computerId
          ? await app.computerRegistry.getDefaultComputer().catch(() => null)
          : null;
        const useScoped = Boolean(
          computerId && (!defaultComputer || computerId !== defaultComputer.id)
        );
        return json(
          useScoped
            ? await app.browserNetworkQuality(computerId)
            : await browserNetwork.egress(() => app.browserNetworkQuality())
        );
      }
      if (path === "/api/server-settings/browser-network/egress" && request.method === "POST") {
        const computerId = url.searchParams.get("computerId")?.trim() || null;
        const defaultComputer = computerId
          ? await app.computerRegistry.getDefaultComputer().catch(() => null)
          : null;
        const useScoped = Boolean(
          computerId && (!defaultComputer || computerId !== defaultComputer.id)
        );
        return json(
          useScoped
            ? await app.browserNetworkEgress(computerId)
            : await browserNetwork.egress(() => app.browserNetworkEgress())
        );
      }
      if (path === "/api/server-settings/browser-network/retry" && request.method === "POST") {
        const computerId = url.searchParams.get("computerId")?.trim() || null;
        const defaultComputer = computerId
          ? await app.computerRegistry.getDefaultComputer().catch(() => null)
          : null;
        const useScoped = Boolean(
          computerId && (!defaultComputer || computerId !== defaultComputer.id)
        );
        return json(
          useScoped && computerId
            ? await browserNetwork.viewForStore(networkStore(app.prisma, computerId))
            : await browserNetwork.retry()
        );
      }
      for (const route of [
        (context: RouteContext) => humanWorkRoutes(context, app.humanWork, {
          humanReceipts: app.humanReceipts, knowledge: app.knowledge,
        }),
        clientRoutes,
        workspaceModelRoutes,
        executionEnvironmentRoutes,
        enterpriseCollaborationRoutes,
        enterpriseTemplateRoutes,
        pluginQueryRoutes,
        settingsRoutes,
        voiceRoutes,
        transcriptionRoutes,
        pluginMutationRoutes,
        botRoutes,
        routineRoutes,
        libraryRoutes,
        outcomeRoutes,
        createActivityRoutes(app.activity, app.outcomes),
        createScheduleRoutes(app.schedule, app.outcomes),
        createCalendarFeedRoutes(app.calendarFeeds),
        createCalendarSyncAccountRoutes(app.calendarSyncAccounts, app.calendarFeeds),
        createExternalCalendarRoutes(app.externalCalendar, app.outcomes),
        outcomeInboxRoutes,
        channelRoutes,
        conversationRoutes,
        eventRoutes,
      ]) {
        const response = await route(context);
        if (response) return response;
      }
      return json({ error: { code: "not_found", message: "Route not found" } }, 404);
    } catch (error) {
      return errorResponse(error);
    }
  },
});

const shutdown = async () => {
  clearInterval(pluginWebhookPruneTimer);
  if (enterpriseUsageFlushTimer) clearInterval(enterpriseUsageFlushTimer);
  vnc.stop();
  browserNetwork.close();
  screenFrameStream.close();
  app.machines.relay.close();
  server.stop();
  await Effect.runPromise(app.close());
  process.exit(0);
};

process.once("SIGINT", shutdown);

process.once("SIGTERM", shutdown);

console.log(`OutcomeGo server listening on ${server.url}`);
if (webStatic) {
  console.log(`OutcomeGo web UI enabled from ${webStatic.root}`);
}
void app.materials.startBackfill()
  .catch(error => console.warn("library.backfill.failed", { code: (error as { code?: string })?.code ?? "unexpected_error" }));
