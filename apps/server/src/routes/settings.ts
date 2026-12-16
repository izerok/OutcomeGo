import { ApiError } from "@outcomego/contracts";
import { json } from "../http";
import { readPluginWebhookBaseUrl, savePluginWebhookBaseUrl } from "../services/plugin/work-webhook-url";
import { systemActivity } from "../system-activity";
import { type RouteContext, run } from "./context";
import { dispatchRoutes, effectRoute } from "./dispatch";

export async function settingsRoutes(context: RouteContext): Promise<Response | undefined> {
  const { app, request, path } = context;
  if (path === "/api/system/activity" && request.method === "GET") {
    return json(await systemActivity());
  }
  if (path === "/api/server-settings/computer-network-policy") {
    if (request.method === "GET") return json(await app.computerNetworkPolicyView());
    if (request.method === "PATCH")
      return json(await app.updateComputerNetworkPolicy(await request.json().catch(() => null)));
  }
  if (path === "/api/server-settings/tasks") {
    if (request.method === "GET") return json(await run(app.taskSettings()));
    if (request.method === "PATCH") return json(await run(app.updateTaskSettings(await request.json().catch(() => null))));
  }
  if (path === "/api/machines/enroll" && request.method === "POST") {
    return json(await app.machines.enroll(await request.json(), context.authenticatedSessionId));
  }
  if(path === "/api/server-settings/computer-display") {
    if(request.method==="GET")return json(await app.machines.display());
    if(request.method==="PATCH")return json(await app.machines.saveDisplay(await request.json()));
  }
  if(path === "/api/server-settings/machines") {
    if(request.method === "GET")return json(await app.machines.list(true));
    if(request.method === "POST")return json(await app.machines.save(await request.json()));
  }
  const machine=path.match(/^\/api\/server-settings\/machines\/([^/]+)$/);
  if (machine?.[1] && request.method === "PATCH") {
    const input = await request.json() as { enabled?: unknown; label?: unknown };
    if (input.label !== undefined && input.enabled === undefined) {
      return json(await app.machines.rename(decodeURIComponent(machine[1]), input.label));
    }
    if (typeof input.enabled !== "boolean") throw new ApiError(400, "machine_enabled_invalid", "enabled must be a boolean");
    const result = await app.machines.setEnabled(decodeURIComponent(machine[1]), input.enabled);
    if (input.label !== undefined) await app.machines.rename(decodeURIComponent(machine[1]), input.label);
    return json(result);
  }
  if(machine?.[1] && request.method === "DELETE")return json(await app.machines.remove(decodeURIComponent(machine[1])));
  const machineRevoke=path.match(/^\/api\/server-settings\/machines\/([^/]+)\/revoke$/);
  if(machineRevoke?.[1] && request.method === "POST")return json(await app.machines.revoke(decodeURIComponent(machineRevoke[1])));
  if(path === "/api/server-settings/devices" && request.method === "GET") {
    return json(await app.machines.devices(context.authenticatedSessionId));
  }
  const clientKick=path.match(/^\/api\/server-settings\/devices\/clients\/([^/]+)\/kick$/);
  if(clientKick?.[1] && request.method === "POST")return json(await app.machines.kickSession(decodeURIComponent(clientKick[1])));
  const mismatchAction=path.match(/^\/api\/server-settings\/devices\/mismatches\/([^/]+)\/(redispatch|dismiss)$/);
  if(mismatchAction?.[1] && request.method === "POST") {
    if (mismatchAction[2] === "dismiss") return json(await app.machines.dismissMismatch(decodeURIComponent(mismatchAction[1])));
    const input = await request.json().catch(() => null) as { machineId?: unknown } | null;
    return json(await app.machines.redispatchMismatch(decodeURIComponent(mismatchAction[1]), input?.machineId));
  }
  const messages=path.match(/^\/api\/server-settings\/machines\/([^/]+)\/messages$/);
  if(messages?.[1] && request.method === "GET")return json(await app.machines.messagesSettings(decodeURIComponent(messages[1])));
  if(messages?.[1] && request.method === "PATCH")return json(await app.machines.updateMessagesSettings(decodeURIComponent(messages[1]), await request.json()));
  if(path === "/api/server-settings/automation-webhooks") {
    if(request.method === "GET")return json(await app.automationWebhooks.list());
    if(request.method === "POST")return json(await app.automationWebhooks.save(await request.json()));
  }
  if (path === "/api/server-settings/automation-webhook-public-url") {
    if (request.method === "GET") return json(app.automationWebhooks.publicUrlView());
    if (request.method === "PATCH")
      return json(await app.automationWebhooks.updatePublicUrl(await request.json().catch(() => null)));
  }
  if (path === "/api/server-settings/automation-webhook-public-url/check" && request.method === "POST")
    return json(await app.automationWebhooks.testPublicUrl(await request.json().catch(() => null)));
  if (path === "/api/server-settings/plugin-webhook-base-url") {
    if (request.method === "GET") return json(await readPluginWebhookBaseUrl(app.prisma));
    if (request.method === "PUT")
      return json(await savePluginWebhookBaseUrl(app.prisma, await request.json().catch(() => null)));
  }
  const webhook=path.match(/^\/api\/server-settings\/automation-webhooks\/([\da-f-]{36})(?:\/(connect))?$/i);
  if(webhook?.[1] && request.method === "DELETE")return json(await app.automationWebhooks.remove(webhook[1]));
  if(webhook?.[1] && webhook[2] && request.method === "POST")return json(await app.automationWebhooks.connect(webhook[1]));
  if (path === "/api/server-settings/web-providers") {
    if (request.method === "GET") return json(await app.webProviders.view());
    if (request.method === "PATCH")
      return json(await app.webProviders.save(await request.json().catch(() => null)));
  }
  if (path === "/api/server-settings/web-providers/check" && request.method === "POST")
    return json(await app.webProviders.check(await request.json().catch(() => null)));

  if (path === "/api/server-settings/image-generation") {
    if (request.method === "GET") {
      return json(await app.imageGeneration.view({ catalog: context.url.searchParams.get("catalog") !== "false" }));
    }
    if (request.method === "PUT")
      return json(await app.imageGeneration.save(await request.json().catch(() => null)));
  }
  if (path === "/api/server-settings/image-generation/test" && request.method === "POST")
    return json(await app.imageGeneration.test(await request.json().catch(() => null)));

  if (request.method === "POST" && path === "/api/server-settings/inference/test") {
    // An empty body tests the saved model; a body tests a choice before it is applied.
    return json(await run(app.testInference(await request.json().catch(() => null))));
  }
  if (request.method === "POST" && path === "/api/inference-providers") {
    return json(await run(app.addInferenceProvider(await request.json().catch(() => null))), 201);
  }
  if (request.method === "PATCH" && path === "/api/server-settings/inference") {
    return json(await run(app.updateInferenceSettings(await request.json().catch(() => null))));
  }
  const inferenceProviderAuthStartMatch = path.match(
    /^\/api\/inference-providers\/([^/]+)\/auth-sessions$/
  );
  if (request.method === "POST" && inferenceProviderAuthStartMatch?.[1]) {
    const input = (await request.json().catch(() => null)) as { authType?: unknown } | null;
    if (input?.authType !== "api_key" && input?.authType !== "oauth") {
      throw new ApiError(400, "invalid_provider_auth_type", "authType must be api_key or oauth");
    }
    return json(
      await run(
        app.startInferenceProviderAuth(
          decodeURIComponent(inferenceProviderAuthStartMatch[1]),
          input.authType
        )
      ),
      201
    );
  }

  const inferenceAuthResponseMatch = path.match(
    /^\/api\/inference-provider-auth-sessions\/([^/]+)\/respond$/
  );
  if (request.method === "POST" && inferenceAuthResponseMatch?.[1]) {
    const input = (await request.json().catch(() => null)) as {
      promptId?: unknown;
      value?: unknown;
    } | null;
    if (
      typeof input?.promptId !== "string" ||
      typeof input.value !== "string" ||
      input.value.length === 0 ||
      input.value.length > 20_000
    ) {
      throw new ApiError(
        400,
        "invalid_provider_auth_response",
        "promptId and a bounded value are required"
      );
    }
    return json(
      await run(
        app.respondToInferenceProviderAuth(
          decodeURIComponent(inferenceAuthResponseMatch[1]),
          input.promptId,
          input.value
        )
      )
    );
  }

  if (request.method === "PATCH" && path === "/api/settings/sidebar") {
    const input = await request.json().catch(() => null);
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new ApiError(
        400,
        "invalid_sidebar_preferences",
        "Sidebar preferences must be an object"
      );
    }
    return json(await run(app.updateSidebarPreferences(input)));
  }
  if (request.method === "GET" && path === "/api/active-agent") {
    return json({ activeAgentId: await run(app.activeAgent()) });
  }
  if (request.method === "PATCH" && path === "/api/active-agent") {
    const input = (await request.json().catch(() => null)) as {
      activeAgentId?: unknown;
    } | null;
    if (!input || typeof input.activeAgentId !== "string") {
      throw new ApiError(400, "invalid_active_agent", "activeAgentId must be a string");
    }
    return json(await run(app.setActiveAgent(input.activeAgentId)));
  }

  return dispatchRoutes(context, routes);
}

const routes = [
  effectRoute("GET", "/api/settings", ({ app }) => app.rootSettings()),
  effectRoute("GET", "/api/server-settings", ({ app, url }, id) =>
    app.serverSettings(url.searchParams.get("provider") ?? undefined)
  ),
  effectRoute("GET", "/api/inference-provider-presets", ({ app }) => app.inferenceProviderPresets()),
  effectRoute("DELETE", /^\/api\/inference-custom-providers\/([^/]+)$/, ({ app }, id) =>
    app.removeInferenceProvider(decodeURIComponent(id))
  ),
  effectRoute("DELETE", /^\/api\/inference-providers\/([^/]+)$/, ({ app }, id) =>
    app.disconnectInferenceProvider(decodeURIComponent(id))
  ),
  effectRoute("GET", /^\/api\/inference-provider-auth-sessions\/([^/]+)$/, ({ app }, id) =>
    app.inferenceProviderAuthSession(decodeURIComponent(id))
  ),
  effectRoute("DELETE", /^\/api\/inference-provider-auth-sessions\/([^/]+)$/, ({ app }, id) =>
    app.cancelInferenceProviderAuth(decodeURIComponent(id))
  ),
];
