import { Effect } from "effect";
import { ApiError, PluginConfigurationInput, PluginDraftInput, PluginPackageInput, PluginSkillInput, PluginTestInput, PluginUpdateInput, PluginUrlInput } from "@outcomego/contracts";
import { json } from "../http";
import { serviceEffect } from "../services/service-utils";
import {
  assertEnterprisePluginAllowed,
  assertEnterprisePluginSourceAllowed,
  isEnterpriseModelManaged,
} from "../services/model-governance";
import { type RouteContext, run } from "./context";
import { bodyRoute, dispatchRoutes, effectRoute } from "./dispatch";
import { parseDingTalkAction } from "../services/dingtalk";

export async function assertEnterpriseConnectionAllowed(
  app: RouteContext["app"],
  connectionId: string
): Promise<void> {
  const enterprisePluginPolicy = app.plugins?.enterprisePluginPolicy;
  if (!isEnterpriseModelManaged() && !enterprisePluginPolicy?.isEnterpriseManaged()) return;
  const connection = await app.prisma?.pluginConnection?.findUnique({
    where: { id: connectionId },
    select: { installation: { select: { pluginKey: true } } },
  });
  if (connection?.installation?.pluginKey) {
    if (enterprisePluginPolicy?.isEnterpriseManaged()) {
      await enterprisePluginPolicy.assertPluginAllowed(
        connection.installation.pluginKey,
        { mode: "manage" }
      );
    } else {
      assertEnterprisePluginAllowed(connection.installation.pluginKey);
    }
  }
}

export async function assertEnterprisePluginActionAllowed(
  app: RouteContext["app"],
  pluginKey: string
): Promise<void> {
  const enterprisePluginPolicy = app.plugins?.enterprisePluginPolicy;
  if (enterprisePluginPolicy?.isEnterpriseManaged()) {
    await enterprisePluginPolicy.assertPluginAllowed(pluginKey, { mode: "manage" });
    return;
  }
  assertEnterprisePluginAllowed(pluginKey);
}

export async function assertEnterprisePluginSourceActionAllowed(
  app: RouteContext["app"],
  sourceUrl?: string | null
): Promise<void> {
  const enterprisePluginPolicy = app.plugins?.enterprisePluginPolicy;
  if (enterprisePluginPolicy?.isEnterpriseManaged()) {
    await enterprisePluginPolicy.assertCustomPluginSourceAllowed(sourceUrl);
    return;
  }
  assertEnterprisePluginSourceAllowed(sourceUrl);
}

export async function pluginManagementRoutes(context: RouteContext): Promise<Response | undefined> {
  const { request, path, app } = context;
  const pair = /^\/api\/plugin-connections\/([\da-f-]{36})\/dsh-pair$/.exec(path);
  if (request.method === "POST" && pair) {
    await assertEnterprisePluginActionAllowed(app, "dsh-web");
    if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json")
      throw new ApiError(415, "json_required", "Send the LAN login as JSON.");
    const input = await request.json().catch(() => null);
    if (!input || ![input.hostUrl, input.username, input.password].every(v => typeof v === "string" && v.length > 0 && v.length <= 4096))
      throw new ApiError(400, "invalid_dsh_login", "Enter the LAN address, username, and password.");
    return json(await run(app.plugins.pairDsh(pair[1]!, input)));
  }
  const connectionTestMatch = path.match(/^\/api\/plugin-connections\/([^/]+)\/test$/);
  if (request.method === "POST" && connectionTestMatch?.[1]) {
    await assertEnterpriseConnectionAllowed(app, connectionTestMatch[1]);
  }
  const connectionConfigurationMatch = path.match(/^\/api\/plugin-connections\/([^/]+)\/configuration$/);
  if (request.method === "PUT" && connectionConfigurationMatch?.[1]) {
    await assertEnterpriseConnectionAllowed(app, connectionConfigurationMatch[1]);
  }
  const pluginUpdateOrRollbackMatch = path.match(/^\/api\/plugins\/([^/]+)\/(update|rollback)$/);
  if (request.method === "POST" && pluginUpdateOrRollbackMatch?.[1]) {
    await assertEnterprisePluginActionAllowed(app, decodeURIComponent(pluginUpdateOrRollbackMatch[1]));
  }
  if (path === "/api/plugins/dingtalk-workspace/runtime") {
    if (request.method === "GET") return json(await app.dingtalk.call());
    if (request.method === "POST") return json(await app.dingtalk.call(parseDingTalkAction(await request.json())));
  }
  if (request.method === "GET" && path === "/api/plugins/composer") {
    const botId = context.url.searchParams.get("botId");
    if (!botId || !/^[0-9a-f-]{36}$/i.test(botId)) throw new ApiError(400, "plugin_bot_required", "Choose a Bot to see its plugins");
    return json(await run(app.plugins.composer(botId)));
  }
  if (request.method === "POST" && path === "/api/plugin-drafts/archive") {
    await assertEnterprisePluginSourceActionAllowed(app, null);
    if (Number(request.headers.get("content-length")) > 20 * 1024 * 1024) throw new ApiError(413, "plugin_package_too_large", "Package exceeds 20 MB");
    const reader = request.body?.getReader();
    if (!reader) throw new ApiError(400, "plugin_package_empty", "Choose a package archive");
    const chunks: Uint8Array[] = []; let size = 0;
    try {
      while (true) { const part = await reader.read(); if (part.done) break; size += part.value.length; if (size > 20 * 1024 * 1024) throw new ApiError(413, "plugin_package_too_large", "Package exceeds 20 MB"); chunks.push(part.value); }
    } finally { await reader.cancel().catch(() => undefined); }
    const bytes = new Uint8Array(size); let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return json(await run(app.plugins.management.importArchive(bytes)), 201);
  }
  const exportMatch = path.match(/^\/api\/(plugin-drafts|plugins)\/([^/]+)\/export$/);
  if (request.method === "GET" && exportMatch?.[2]) {
    const key = decodeURIComponent(exportMatch[2]);
    const bytes = await run(exportMatch[1] === "plugin-drafts" ? app.plugins.management.exportDraft(key) : app.plugins.management.exportInstalled(key));
    return json({ filename: `${key}.zip`, base64: Buffer.from(bytes).toString("base64") });
  }
  return dispatchRoutes(context, routes);
}
const routes = [
  effectRoute("GET", "/api/plugin-management", ({ app }) => app.plugins.management.overview()),
  bodyRoute("POST", /^\/api\/plugin-connections\/([^/]+)\/test$/, PluginTestInput, ({ app }, id, input) => app.plugins.testTool(id, input)),
  bodyRoute("POST", "/api/plugin-drafts/import", PluginPackageInput, ({ app }, _, input) =>
    serviceEffect(async () => {
      await assertEnterprisePluginSourceActionAllowed(app, input.sourceUrl);
      return Effect.runPromise(app.plugins.management.importFiles(input.files, input.sourceUrl));
    }), 201),
  bodyRoute("POST", "/api/plugin-drafts/url", PluginUrlInput, ({ app }, _, input) =>
    serviceEffect(async () => {
      await assertEnterprisePluginSourceActionAllowed(app, input.url);
      return Effect.runPromise(app.plugins.management.importUrl(input.url));
    }), 201),
  bodyRoute("PUT", /^\/api\/plugin-drafts\/([^/]+)$/, PluginDraftInput, ({ app }, id, input) =>
    serviceEffect(async () => {
      await assertEnterprisePluginSourceActionAllowed(app, null);
      return Effect.runPromise(app.plugins.management.saveDraft(id, input.definition));
    })),
  effectRoute("DELETE", /^\/api\/plugin-drafts\/([^/]+)$/, ({ app }, id) => app.plugins.management.deleteDraft(id)),
  effectRoute("POST", /^\/api\/plugin-drafts\/([^/]+)\/install$/, ({ app }, id) =>
    serviceEffect(async () => {
      await assertEnterprisePluginSourceActionAllowed(app, null);
      return Effect.runPromise(app.plugins.management.installDraft(id));
    })),
  bodyRoute("POST", "/api/plugin-sources", PluginUrlInput, ({ app }, _, input) =>
    serviceEffect(async () => {
      await assertEnterprisePluginSourceActionAllowed(app, input.url);
      return Effect.runPromise(app.plugins.management.addSource(input.url, input.name));
    }), 201),
  bodyRoute("PUT", /^\/api\/plugin-sources\/([^/]+)$/, PluginUrlInput, ({ app }, id, input) =>
    serviceEffect(async () => {
      await assertEnterprisePluginSourceActionAllowed(app, input.url);
      return Effect.runPromise(app.plugins.management.updateSource(id, input.url, input.name));
    })),
  effectRoute("POST", /^\/api\/plugin-sources\/([^/]+)\/refresh$/, ({ app }, id) => app.plugins.management.refreshSource(id)),
  effectRoute("DELETE", /^\/api\/plugin-sources\/([^/]+)$/, ({ app }, id) => app.plugins.management.deleteSource(id)),
  effectRoute("GET", /^\/api\/plugins\/([^/]+)\/package$/, ({ app }, id) => app.plugins.management.package(decodeURIComponent(id))),
  bodyRoute("POST", /^\/api\/plugins\/([^/]+)\/update$/, PluginUpdateInput, ({ app }, id, input) => app.plugins.management.update(decodeURIComponent(id), input.digest)),
  effectRoute("POST", /^\/api\/plugins\/([^/]+)\/rollback$/, ({ app }, id) => app.plugins.management.update(decodeURIComponent(id), "", true)),
  effectRoute("POST", "/api/plugins/sync", ({ app }) => app.plugins.management.retrySync()),
  effectRoute("GET", /^\/api\/plugin-connections\/([^/]+)\/configuration$/, ({ app }, id) => app.plugins.configuration.get(id)),
  bodyRoute("PUT", /^\/api\/plugin-connections\/([^/]+)\/configuration$/, PluginConfigurationInput, ({ app }, id, input) => app.plugins.configuration.save(id, input)),
  bodyRoute("POST", "/api/plugin-skills", PluginSkillInput, ({ app }, _, input) => app.plugins.management.saveSkill(null, input), 201),
  bodyRoute("PUT", /^\/api\/plugin-skills\/([^/]+)$/, PluginSkillInput, ({ app }, id, input) => app.plugins.management.saveSkill(id, input)),
  effectRoute("DELETE", /^\/api\/plugin-skills\/([^/]+)$/, ({ app }, id) => app.plugins.management.deleteSkill(id)),
];
