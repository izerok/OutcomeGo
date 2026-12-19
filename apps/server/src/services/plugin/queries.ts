import { publicDeviceLink } from "./device-link";
import { rankPluginsLexically } from "@outcomego/contracts/reference-formatters";
import { PLUGIN_WORKFLOW_HOST_CONTEXT } from "@outcomego/contracts/plugin-workflows";
import { pluginDynamicNamespaces } from "@outcomego/contracts/plugin-namespaces";
import type {
  PluginActivityView,
  PluginConnectionStatusesView,
  PluginDynamicNamespace,
  PluginInstallView,
  PluginSettingsView,
} from "@outcomego/contracts";
import { createHash } from "node:crypto";
import {
  ApiError,
  PLUGIN_BOT_ACCESS_PAGE_SIZE,
  PLUGIN_BOT_ACCESS_QUERY_MAX_LENGTH,
  PLUGIN_CONNECTION_ID_MAX_LENGTH,
  PLUGIN_CONNECTION_STATUS_MAX_IDS,
} from "@outcomego/contracts";
import { Prisma, type PrismaClient } from "@outcomego/db";
import type { AgentDataStore } from "@outcomego/messaging";
import type { PluginDefinition } from "@outcomego/plugin-sdk";
import { loadConnectionNamespaces } from "./namespaces";
import { serviceEffect } from "../service-utils";
import {
  catalogView,
  canonicalJson,
  connectionConfigured,
  connectionSetupPhase,
  connectionCallbackMode,
  connectionView,
  connectionWorkWebhookView,
  oauthAuthorizationExpiry,
  definitionFromManifest,
  jsonObject,
  namespaceName,
  publicTools,
  toolSnapshot,
} from "./values";
import { readPluginWebhookBaseUrl, resolvePluginWebhookBaseUrl } from "./work-webhook-url";
import { pluginSecretOwner } from "../process-secrets";
import type { EnterprisePluginPolicyService } from "../enterprise-plugin-policy-service";

export class PluginQueries {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly catalog: () => Promise<PluginDefinition[]>,
    private readonly definition: (pluginKey: string) => Promise<PluginDefinition | undefined>,
    private readonly publicUrl: string,
    private readonly skillLibrary?: Pick<AgentDataStore, "listSkills">,
    private readonly enterprisePluginPolicy?: EnterprisePluginPolicyService
  ) {}
  settings = () =>
    serviceEffect(async (): Promise<PluginSettingsView> => {
      const [catalog, installs, botCount, activity, pluginSecrets, enterprisePolicy] =
        await Promise.all([
          this.catalog(),
          this.prisma.pluginInstallation.findMany({
            include: { connections: true },
            orderBy: { installedAt: "desc" },
          }),
          this.prisma.bot.count({ where: { status: { not: "archived" } } }),
          this.prisma.pluginActivity.findMany({
            include: { installation: { select: { pluginKey: true } } },
            orderBy: { createdAt: "desc" },
            take: 100,
          }),
          this.prisma.processSecret.findMany({
            where: { ownerKey: { startsWith: "plugin:" } },
            select: { ownerKey: true, name: true },
          }),
          this.enterprisePluginPolicy?.getEffectivePolicy() ?? Promise.resolve(undefined),
        ]);
      const visibleCatalog = enterprisePolicy?.managed
        ? enterprisePolicy.policyStatus === "synced"
          ? catalog.filter((plugin) =>
              enterprisePolicy.allowedPluginKeys.has(plugin.key.toLowerCase())
            )
          : []
        : catalog;
      const installedKeys = new Set(installs.map((install) => install.pluginKey));
      const installed = installs.map((install) => ({
        install,
        definition: definitionFromManifest(install.manifest),
      }));
      const hasWorkWebhook = installed.some(({ install, definition }) =>
        install.connections.some((connection) =>
          definition?.connections.some(
            (connector) =>
              connector.key === connection.connectorKey && connector.workTracking?.webhook
          )
        )
      );
      const webhookBaseUrl = hasWorkWebhook
        ? (await readPluginWebhookBaseUrl(this.prisma)).baseUrl
        : null;
      const enterpriseSummary =
        enterprisePolicy && this.enterprisePluginPolicy
          ? this.enterprisePluginPolicy.buildSummaryView(enterprisePolicy)
          : undefined;
      return {
        catalog: visibleCatalog.map((plugin) => catalogView(plugin, installedKeys.has(plugin.key))),
        installs: installed.map(
          ({ install, definition }): PluginInstallView => ({
            packageDigest: createHash("sha256")
              .update(canonicalJson(install.manifest))
              .digest("hex"),
            catalog: definition ? catalogView(definition, true) : undefined,
            id: install.id,
            pluginKey: install.pluginKey,
            version: install.version,
            name: install.name,
            description: install.description,
            publisher: install.publisher,
            status: install.status,
            installedAt: install.installedAt.toISOString(),
            hasSkills: Boolean(definition?.components.some((kind) => kind !== "mcp")),
            configuredEnvironment: pluginSecrets
              .filter((secret) => secret.ownerKey === pluginSecretOwner(install.pluginKey))
              .map((secret) => secret.name),
            connections: install.connections.map((connection) =>
              connectionView(
                this.publicUrl,
                install.pluginKey,
                connection,
                definition,
                webhookBaseUrl
              )
            ),
            ...(enterprisePolicy && this.enterprisePluginPolicy
              ? {
                  enterpriseGovernance: this.enterprisePluginPolicy.buildInstallGovernanceView(
                    install.pluginKey,
                    enterprisePolicy
                  ),
                }
              : {}),
          })
        ),
        botCount,
        activity: activity.map(
          (entry): PluginActivityView => ({
            id: entry.id,
            pluginKey: entry.installation?.pluginKey ?? null,
            connectionId: entry.connectionId,
            botId: entry.botId,
            kind: entry.kind,
            summary: entry.summary,
            createdAt: entry.createdAt.toISOString(),
          })
        ),
        ...(enterpriseSummary ? { enterprisePluginGovernance: enterpriseSummary } : {}),
      };
    });

  pollConnectionStatuses = (connectionIds: readonly string[]) =>
    serviceEffect(async (): Promise<PluginConnectionStatusesView> => {
      const ids = [
        ...new Set(
          connectionIds.filter(
            (id) => id.length > 0 && id.length <= PLUGIN_CONNECTION_ID_MAX_LENGTH
          )
        ),
      ].slice(0, PLUGIN_CONNECTION_STATUS_MAX_IDS);
      if (ids.length === 0) return { connections: [] };
      return {
        connections:
          // Project only provider setup metadata, never package files/artwork on frequent polls.
          (
            await this.prisma.$queryRaw<Array<{
            id: string;
            authType: string;
            connectorKey: string;
            status: PluginConnectionStatusesView["connections"][number]["status"];
            statusMessage: string | null;
            configuration: Prisma.JsonValue;
            credentials: Prisma.JsonValue;
            toolSnapshot: Prisma.JsonValue;
            updatedAt: Date;
            webhookReceivedAt: Date | null;
            pluginWebhookBaseUrl: string | null;
            manifest: Prisma.JsonValue;
          }>>(Prisma.sql`
            SELECT c."id", c."authType", c."connectorKey", c."status", c."statusMessage",
              c."configuration", c."credentials", c."toolSnapshot", c."updatedAt",
              c."webhookReceivedAt", s."pluginWebhookBaseUrl",
              jsonb_build_object(
                'key', i."pluginKey", 'name', i."name", 'skills', '[]'::jsonb,
                'setup', i."manifest"->'setup', 'setupFields', i."manifest"->'setupFields',
                'connections', COALESCE((SELECT jsonb_agg(jsonb_build_object(
                  'key', connector->'key', 'oauth', connector->'oauth', 'setup', connector->'setup', 'deviceLink', connector->'deviceLink',
                  'workTracking', jsonb_build_object('webhook', connector->'workTracking'->'webhook')
                )) FROM jsonb_array_elements(i."manifest"->'connections') connector
                  WHERE connector->>'key' = c."connectorKey"), '[]'::jsonb)
              ) AS "manifest"
            FROM "outcomego_plugin_connection" c JOIN "outcomego_plugin_installation" i ON i."id" = c."installationId"
            LEFT JOIN "outcomego_automation_webhook_settings" s ON s."id" = 'global'
            WHERE c."id" = ANY(ARRAY(
              SELECT candidate::uuid FROM unnest(ARRAY[${Prisma.join(ids)}]::text[]) AS requested(candidate)
              WHERE pg_input_is_valid(candidate, 'uuid')
            )) ORDER BY c."id"
          `)
        ).map((connection) => {
          const plugin = definitionFromManifest(connection.manifest);
          const connector = plugin?.connections.find((entry) => entry.key === connection.connectorKey);
          const webhook = connector?.workTracking?.webhook;
          return {
            id: connection.id,
            revision: connection.updatedAt.toISOString(),
            status: connection.status,
            statusMessage: connection.statusMessage,
            authorizationUrl:
              typeof jsonObject(jsonObject(connection.credentials).oauth).authorizationUrl === "string"
                ? String(jsonObject(jsonObject(connection.credentials).oauth).authorizationUrl)
                : null,
            authorizationExpiresAt: oauthAuthorizationExpiry(connection.credentials),
            ...(connector?.deviceLink ? { deviceLink: publicDeviceLink(connection.credentials) } : {}),
            ...connectionWorkWebhookView(
              connection,
              webhook,
              webhook ? resolvePluginWebhookBaseUrl(connection.pluginWebhookBaseUrl).baseUrl : null
            ),
            oauthCallbackMode: connectionCallbackMode(this.publicUrl, connection),
            setupPhase: connectionSetupPhase(connection, plugin),
            configured: connectionConfigured(connection, plugin),
            tools: publicTools(connection.toolSnapshot),
          };
        }),
      };
    });

  searchCatalog = async (queryValue: string): Promise<unknown> => {
    const query = queryValue.trim().toLowerCase();
    const [rawCatalog, installedRows, enterprisePolicy] = await Promise.all([
      this.catalog(),
      this.prisma.pluginInstallation.findMany({ select: { pluginKey: true } }),
      this.enterprisePluginPolicy?.getEffectivePolicy() ?? Promise.resolve(undefined),
    ]);
    const installed = new Set(installedRows.map((item) => item.pluginKey));
    const filteredCatalog = enterprisePolicy?.managed
      ? enterprisePolicy.policyStatus === "synced"
        ? rawCatalog.filter((plugin) =>
            enterprisePolicy.allowedPluginKeys.has(plugin.key.toLowerCase())
          )
        : []
      : rawCatalog;
    const allConnections = ((await this.connectionStatuses()) as {
      connections: Array<{ pluginKey?: string }>;
    }).connections;
    const visibleConnections = enterprisePolicy?.managed
      ? enterprisePolicy.policyStatus === "synced"
        ? allConnections.filter(
            (c) => c.pluginKey && enterprisePolicy.allowedPluginKeys.has(c.pluginKey.toLowerCase())
          )
        : []
      : allConnections;
    return {
      plugins: (
        rankPluginsLexically(
          filteredCatalog.map((plugin) => ({ ...plugin, displayName: plugin.name })),
          query
        ) as PluginDefinition[]
      ).map((plugin) => ({
        key: plugin.key,
        plugin_id: plugin.key,
        name: plugin.name,
        description: plugin.description,
        category: plugin.category,
        installed: installed.has(plugin.key),
        components: plugin.components,
        connectorCount: plugin.connections.length,
        skills: plugin.skills.map(({ name, description }) => ({ name, description })),
      })),
      // Installed plugins with a signed-out account say so in the results.
      connections: visibleConnections,
    };
  };

  catalogDetail = async (pluginKey: string): Promise<unknown> => {
    const enterprisePolicy = await this.enterprisePluginPolicy?.getEffectivePolicy();
    const plugin = await this.definition(pluginKey);
    const installation = await this.prisma.pluginInstallation.findUnique({
      where: { pluginKey },
      include: {
        connections: true,
      },
    });
    if (enterprisePolicy?.managed) {
      const normalized = pluginKey.trim().toLowerCase();
      const allowed =
        enterprisePolicy.policyStatus === "synced" &&
        enterprisePolicy.allowedPluginKeys.has(normalized);
      if (!allowed && !installation) {
        throw new ApiError(
          enterprisePolicy.policyStatus === "unavailable" ? 503 : 403,
          enterprisePolicy.policyStatus === "unavailable"
            ? "enterprise_plugin_policy_unavailable"
            : "enterprise_plugin_not_authorized",
          enterprisePolicy.policyStatus === "unavailable"
            ? "暂时无法连接企业 Hub 获取应用插件权限策略，请稍后重试。"
            : `当前部门未被企业管理员授权查看或安装插件「${pluginKey}」，请联系管理员在 Hub 应用插件中心配置。`
        );
      }
    }
    if (!plugin && !installation) throw new ApiError(404, "plugin_not_found", "Plugin not found");
    const namespaces = await loadConnectionNamespaces(this.prisma);
    return {
      plugin: plugin
        ? {
            key: plugin.key,
            plugin_id: plugin.key,
            version: plugin.version,
            name: plugin.name,
            description: plugin.description,
            publisher: plugin.publisher,
            category: plugin.category,
            components: plugin.components,
            skills: plugin.skills.map(({ name, description }) => ({ name, description })),
            connectorCount: plugin.connections.length,
            homepageUrl: plugin.homepageUrl ?? null,
            sourceUrl: plugin.sourceUrl ?? null,
            sourceRevision: plugin.sourceRevision ?? null,
            setupFields: plugin.setupFields ?? [],
            setup: plugin.setup ?? null,
            connections: plugin.connections.map((connection) => ({
              key: connection.key,
              name: connection.name,
              transport: connection.transport,
              auth: connection.auth,
              declaredTools: connection.tools.map((tool) => tool.name),
            })),
          }
        : {
            key: installation?.pluginKey,
            plugin_id: installation?.pluginKey,
            version: installation?.version,
            name: installation?.name,
            description: installation?.description,
            publisher: installation?.publisher,
            components: ["mcp"],
          },
      installed: Boolean(installation),
      connections:
        installation?.connections.map((connection) => ({
          id: connection.id,
          server_id: namespaces.get(connection.id),
          name: connection.name,
          pluginKey: installation.pluginKey,
          toolCount: toolSnapshot(connection.toolSnapshot).length,
          customInstructions: connection.instructions ?? "",
          statusMessage: connection.statusMessage,
          alias: connection.alias,
          status: connection.status,
          transport: connection.transport,
          auth: connection.authType,
        })) ?? [],
    };
  };

  connectionStatuses = async (connectionId?: string): Promise<unknown> => {
    const namespaces = await loadConnectionNamespaces(this.prisma);
    return {
    connections: await this.prisma.pluginConnection
      .findMany({
        where: connectionId ? { id: connectionId } : undefined,
        include: {
          installation: { select: { pluginKey: true, name: true } },
        },
        orderBy: { createdAt: "asc" },
      })
      .then((connections) =>
        connections.map((connection) => ({
          id: connection.id,
          server_id: namespaces.get(connection.id),
          account_label: connection.alias,
          transport: connection.transport,
          customInstructions: connection.instructions ?? "",
          pluginKey: connection.installation.pluginKey,
          pluginName: connection.installation.name,
          name: connection.name,
          alias: connection.alias,
          status: connection.status,
          statusMessage: connection.statusMessage,
          toolCount: toolSnapshot(connection.toolSnapshot).length,
          lastCheckedAt: connection.lastCheckedAt?.toISOString() ?? null,
        }))
      ),
    };
  };

  dynamicNamespaces = async (botId: string): Promise<PluginDynamicNamespace[]> => {
    const [connections, enterprisePolicy] = await Promise.all([
      this.prisma.pluginConnection.findMany({
        where: {
          status: { in: ["ready", "needs_auth", "error"] },
          installation: { status: "installed" },
        },
        include: { installation: true },
        orderBy: { createdAt: "asc" },
      }),
      this.enterprisePluginPolicy?.getEffectivePolicy() ?? Promise.resolve(undefined),
    ]);
    const allowedConnections = enterprisePolicy?.managed
      ? enterprisePolicy.policyStatus === "synced"
        ? connections.filter((c) =>
            enterprisePolicy.allowedPluginKeys.has(c.installation.pluginKey.toLowerCase())
          )
        : []
      : connections;
    return pluginDynamicNamespaces(allowedConnections, await loadConnectionNamespaces(this.prisma));
  };

  skillInstructions = async (botId: string): Promise<string> => {
    const [installations, enterprisePolicy] = await Promise.all([
      this.prisma.pluginInstallation.findMany({
        where: { status: "installed" },
      }),
      this.enterprisePluginPolicy?.getEffectivePolicy() ?? Promise.resolve(undefined),
    ]);
    const allowedInstallations = enterprisePolicy?.managed
      ? enterprisePolicy.policyStatus === "synced"
        ? installations.filter((inst) =>
            enterprisePolicy.allowedPluginKeys.has(inst.pluginKey.toLowerCase())
          )
        : []
      : installations;
    const sections = allowedInstallations.flatMap((installation) => {
      const plugin = definitionFromManifest(installation.manifest);
      return (plugin?.skills ?? []).map(
        (skill) =>
          `### ${plugin?.name}: ${skill.name}\n${skill.description}\n\n${skill.body}\n\nSupporting files: find pluginId ${JSON.stringify(installation.pluginKey)} and skill ${JSON.stringify(skill.name)} in ${process.env.OUTCOMEGO_AGENT_DATA_ROOT ?? "/agent-data"}/plugin-skills/cache.json. Resolve relative file links from that SKILL.md directory.`
      );
    });
    const privateSkills = await this.prisma.pluginPrivateSkill.findMany({
      where: { enabledBotIds: { array_contains: [botId] } },
    });
    sections.push(
      ...privateSkills.map(
        (skill) =>
          `### Private skill: ${skill.name}\n${skill.description}\n\n${skill.body}\n\nSupporting files: find pluginId ${JSON.stringify(`private-${skill.id}`)} in ${process.env.OUTCOMEGO_AGENT_DATA_ROOT ?? "/agent-data"}/plugin-skills/cache.json and resolve links from its SKILL.md directory.`
      )
    );
    return sections.length ? `\n\n## Installed plugin skills\n\n${PLUGIN_WORKFLOW_HOST_CONTEXT}\n\n${sections.join("\n\n")}` : "";
  };

  composer = (botId: string) =>
    serviceEffect(async () => {
      const [namespaces, installations, privateSkills, librarySkills, enterprisePolicy] =
        await Promise.all([
          this.dynamicNamespaces(botId),
          this.prisma.pluginInstallation.findMany({
            where: { status: "installed" },
          }),
          this.prisma.pluginPrivateSkill.findMany({
            where: { enabledBotIds: { array_contains: [botId] } },
          }),
          this.skillLibrary?.listSkills() ?? Promise.resolve([]),
          this.enterprisePluginPolicy?.getEffectivePolicy() ?? Promise.resolve(undefined),
        ]);
      const allowedInstallations = enterprisePolicy?.managed
        ? enterprisePolicy.policyStatus === "synced"
          ? installations.filter((inst) =>
              enterprisePolicy.allowedPluginKeys.has(inst.pluginKey.toLowerCase())
            )
          : []
        : installations;
      return {
        items: [
          ...namespaces.map((namespace) => ({
            id: namespace.name,
            label: namespace.description.split("\n")[0]!,
            handle: namespace.name,
            trigger: "@" as const,
            kind: "connection" as const,
            status: namespace.namespaceStatus,
          })),
          ...allowedInstallations.flatMap((installation) =>
            (definitionFromManifest(installation.manifest)?.skills ?? []).map((skill) => ({
              id: `${installation.id}:${skill.name}`,
              label: skill.name,
              handle: `${installation.pluginKey}:${skill.name.toLowerCase().replace(/[^a-z0-9.-]+/g, "-")}`,
              trigger: "/" as const,
              kind: "skill" as const,
              status: installation.skillSyncStatus,
            }))
          ),
          ...privateSkills.map((skill) => ({
            id: skill.id,
            label: skill.name,
            handle: `private:${skill.name.toLowerCase().replace(/[^a-z0-9.-]+/g, "-")}`,
            trigger: "/" as const,
            kind: "skill" as const,
            status: "ready",
          })),
          ...librarySkills.map((skill) => ({
            id: skill.id,
            label: skill.name,
            handle: skill.slug,
            trigger: "/" as const,
            kind: "skill" as const,
            status: "ready",
          })),
        ],
      };
    });
}
