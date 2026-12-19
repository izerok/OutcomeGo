import {
  assertEnterpriseConnectionAllowed,
  assertEnterprisePluginActionAllowed,
  pluginManagementRoutes,
} from "./plugin-management";
import { PluginOAuthStartInput, PluginOAuthCallbackInput, PluginOAuthManualInput } from "@outcomego/contracts/plugin-management";
import { pluginOAuthPage } from "./plugin-oauth-page";
import {
  AddCustomMcpInput,
  ApiError,
  ConfigurePluginConnectionInput,
  ConnectPluginInput,
  InstallPluginInput,
  UpdatePluginEnvironmentInput,
  PutExternalMessagingInput,
  PluginNotificationSubscriptionUpdate,
  RenamePluginAccountInput,
  SetMcpInstructionsInput,
} from "@outcomego/contracts";
import { json, parseBody } from "../http";
import {
  assertEnterpriseCustomMcpAllowed,
  assertEnterprisePluginAllowed,
} from "../services/model-governance";
import { type RouteContext, run } from "./context";
import { bodyRoute, dispatchRoutes, effectRoute } from "./dispatch";

export async function pluginMutationRoutes(context: RouteContext): Promise<Response | undefined> {
  const managed = await pluginManagementRoutes(context);
  if (managed) return managed;
  const { app, request, url, path } = context;

  if (request.method === "GET" && path === "/api/plugin-oauth/callback") {
    let connectionId = url.searchParams.get("connectionId");
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const oauthError = url.searchParams.get("error");
    const iss = url.searchParams.get("iss") ?? undefined;
    if (!state || state.length > 4096 || Boolean(code) === Boolean(oauthError) ||
      (code?.length ?? 0) > 8192 || (oauthError?.length ?? 0) > 1000 || (iss?.length ?? 0) > 2000 ||
      ["connectionId", "code", "state", "error", "iss"].some(key => url.searchParams.getAll(key).length > 1)) return pluginOAuthPage("stale", 400);
    try {
      connectionId ??= await run(app.plugins.connectionForOAuthState(state));
      await run(app.plugins.finishServerAuthentication(connectionId, { state, code: code ?? undefined, error: oauthError ?? undefined, iss }));
      return pluginOAuthPage(oauthError ? (oauthError === "access_denied" ? "cancelled" : "failed") : "connected");
    } catch (cause) {
      return pluginOAuthPage(cause instanceof ApiError && ["plugin_oauth_state_invalid", "plugin_oauth_session_changed", "connection_not_found"].includes(cause.code) ? "stale" : "failed", 400);
    }
  }

  const connectionActionMatch = path.match(
    /^\/api\/plugin-connections\/([^/]+)\/(connect|disconnect)$/
  );
  if (request.method === "POST" && connectionActionMatch?.[1]) {
    if (connectionActionMatch[2] === "connect") {
      await assertEnterpriseConnectionAllowed(app, connectionActionMatch[1]);
      return json(await run(app.plugins.connect(connectionActionMatch[1], context.authenticatedSessionId)));
    }
    return json(await run(app.disconnectPlugin(connectionActionMatch[1])));
  }
  const deviceLinkCancelMatch = path.match(
    /^\/api\/plugin-connections\/([^/]+)\/device-link\/cancel$/
  );
  if (request.method === "POST" && deviceLinkCancelMatch?.[1]) {
    const body = (await request.json()) as { sessionId?: unknown };
    if (typeof body?.sessionId !== "string" || !body.sessionId || body.sessionId.length > 128)
      throw new ApiError(
        400,
        "plugin_link_session_invalid",
        "Refresh the linking code and try again."
      );
    return json(await run(app.plugins.cancelDeviceLink(deviceLinkCancelMatch[1], body.sessionId)));
  }
  const deviceLinkPollMatch = path.match(/^\/api\/plugin-connections\/([^/]+)\/device-link\/poll$/);
  if (request.method === "POST" && deviceLinkPollMatch?.[1])
    return json(await run(app.plugins.pollDeviceLink(deviceLinkPollMatch[1])));
  const connectionAccountMatch = path.match(/^\/api\/plugin-connections\/([^/]+)\/accounts$/);
  if (request.method === "POST" && connectionAccountMatch?.[1]) {
    await assertEnterpriseConnectionAllowed(app, connectionAccountMatch[1]);
    const input = await parseBody(request, ConnectPluginInput);
    return json(await run(app.addPluginAccount(connectionAccountMatch[1], input.alias ?? "")), 201);
  }

  const connectionAuthenticateMatch = path.match(
    /^\/api\/plugin-connections\/([^/]+)\/authenticate$/
  );
  const cancelAuthenticationMatch = path.match(/^\/api\/plugin-connections\/([^/]+)\/authenticate\/cancel$/);
  const manualCallbackMatch = path.match(/^\/api\/plugin-connections\/([^/]+)\/authenticate\/manual$/);
  if (request.method === "POST" && manualCallbackMatch?.[1]) {
    await assertEnterpriseConnectionAllowed(app, manualCallbackMatch[1]);
    // Schema diagnostics can echo rejected values. Never return a pasted authorization code.
    const input = await parseBody(request, PluginOAuthManualInput).catch(() => {
      throw new ApiError(400, "plugin_oauth_callback_invalid", "Paste the complete callback URL from your browser address bar.");
    });
    return json(await run(app.plugins.finishManualAuthentication(manualCallbackMatch[1], input.callbackUrl, context.authenticatedSessionId)));
  }
  const desktopCallbackMatch = path.match(/^\/api\/plugin-connections\/([^/]+)\/authenticate\/callback$/);
  if (request.method === "POST" && desktopCallbackMatch?.[1]) {
    await assertEnterpriseConnectionAllowed(app, desktopCallbackMatch[1]);
    const input = await parseBody(request, PluginOAuthCallbackInput);
    return json(await run(app.plugins.finishDesktopAuthentication(
      desktopCallbackMatch[1], input, context.authenticatedSessionId
    )));
  }
  if (request.method === "POST" && cancelAuthenticationMatch?.[1]) {
    const input = (await request.json().catch(() => null)) as { state?: unknown; redirectUrl?: unknown;
    } | null;
    if (typeof input?.state !== "string" || !input.state || input.state.length > 4096)
      throw new ApiError(400, "plugin_oauth_state_invalid", "The authorization session is missing. Refresh and try again.");
    return json(await run(app.plugins.cancelClientAuthentication(cancelAuthenticationMatch[1], input.state,
      context.authenticatedSessionId, typeof input.redirectUrl === "string" ? input.redirectUrl : undefined)));
  }
  if (request.method === "POST" && connectionAuthenticateMatch?.[1]) {
    await assertEnterpriseConnectionAllowed(app, connectionAuthenticateMatch[1]);
    const input = await parseBody(request, PluginOAuthStartInput);
    return json(
      await run(app.plugins.authenticate(connectionAuthenticateMatch[1], input.force === true,
        input.redirectUrl ? { redirectUrl: input.redirectUrl, sessionId: context.authenticatedSessionId } : undefined, context.authenticatedSessionId))
    );
  }

  const pluginEnvironmentMatch = path.match(/^\/api\/plugins\/([^/]+)\/environment$/);
  if (request.method === "PUT" && pluginEnvironmentMatch?.[1]) {
    await assertEnterprisePluginActionAllowed(app, decodeURIComponent(pluginEnvironmentMatch[1]));
  }
  const connectionWriteMatch = path.match(/^\/api\/plugin-connections\/([^/]+)\/(configure|restart)$/);
  if (request.method === "POST" && connectionWriteMatch?.[1]) {
    await assertEnterpriseConnectionAllowed(app, connectionWriteMatch[1]);
  }

  return dispatchRoutes(context, routes);
}

const routes = [
  bodyRoute(
    "PUT",
    /^\/api\/plugin-connections\/([^/]+)\/notifications$/,
    PluginNotificationSubscriptionUpdate,
    ({ app }, id, input) => app.putPluginNotifications(id, input)
  ),
  effectRoute("POST", /^\/api\/plugin-connections\/([^/]+)\/notifications\/test$/, ({ app }, id) =>
    app.testPluginNotification(id)
  ),
  bodyRoute(
    "POST",
    "/api/plugins/install",
    InstallPluginInput,
    ({ app }, id, input) => {
      if (!app.plugins?.enterprisePluginPolicy?.isEnterpriseManaged()) {
        assertEnterprisePluginAllowed(input.pluginKey);
      }
      return app.installPlugin(input.pluginKey, input.values);
    },
    201
  ),
  bodyRoute(
    "POST",
    "/api/plugins/custom-mcp",
    AddCustomMcpInput,
    ({ app }, id, input) => {
      if (!app.plugins?.enterprisePluginPolicy?.isEnterpriseManaged()) {
        assertEnterpriseCustomMcpAllowed();
      }
      return app.addCustomMcp(input);
    },
    201
  ),
  effectRoute("DELETE", /^\/api\/plugins\/([^/]+)$/, ({ app }, id) =>
    app.uninstallPlugin(decodeURIComponent(id))
  ),
  bodyRoute(
    "PUT",
    /^\/api\/plugins\/([^/]+)\/environment$/,
    UpdatePluginEnvironmentInput,
    ({ app }, id, input) => app.updatePluginEnvironment(decodeURIComponent(id), input.values)
  ),
  bodyRoute(
    "POST",
    /^\/api\/plugin-connections\/([^/]+)\/configure$/,
    ConfigurePluginConnectionInput,
    ({ app }, id, input) => app.configurePluginConnection(id, input)
  ),
  bodyRoute(
    "PUT",
    /^\/api\/plugin-connections\/([^/]+)\/messaging$/,
    PutExternalMessagingInput,
    ({ app }, id, input) => app.putExternalMessaging(id, input)
  ),
  effectRoute("DELETE", /^\/api\/plugin-connections\/([^/]+)\/messaging$/, ({ app }, id) =>
    app.deleteExternalMessaging(id)
  ),
  effectRoute("POST", /^\/api\/plugin-connections\/([^/]+)\/restart$/, ({ app, authenticatedSessionId }, id) =>
    app.restartPluginConnection(id, authenticatedSessionId)
  ),
  bodyRoute(
    "PATCH",
    /^\/api\/plugin-connections\/([^/]+)\/instructions$/,
    SetMcpInstructionsInput,
    ({ app }, id, input) => app.setMcpInstructions(id, input.instructions)
  ),
  bodyRoute(
    "PATCH",
    /^\/api\/plugin-connections\/([^/]+)\/account$/,
    RenamePluginAccountInput,
    ({ app }, id, input) => app.renamePluginAccount(id, input.alias)
  ),
  effectRoute("DELETE", /^\/api\/plugin-connections\/([^/]+)\/account$/, ({ app }, id) =>
    app.removePluginAccount(id)
  ),
];
