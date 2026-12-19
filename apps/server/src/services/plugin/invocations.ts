import { ApiError } from "@outcomego/contracts";
import { connectorHostTools } from "@outcomego/plugin-sdk";
import type { PrismaClient } from "@outcomego/db";
import { toJson } from "../service-utils";
import { loadConnectionNamespaces } from "./namespaces";
import type { PluginTransport } from "./transport";
import { isUnknownPluginOutcome } from "./invocation-outcomes";
import { assertReadonlyConnectorTool, type OutcomeResearchScope } from "./research";
import type { EnterprisePluginPolicyService } from "../enterprise-plugin-policy-service";
import {
  definitionFromManifest,
  toolSnapshot,
} from "./values";

export class PluginInvocations {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly executeInvocation: PluginTransport["executeInvocation"],
    private readonly enterprisePluginPolicy?: EnterprisePluginPolicyService
  ) {}
  invoke = async (
    request: {
      connectionId: string;
      namespace?: string;
      botId: string;
      runId: string;
      callId: string;
      toolName: string;
      arguments: unknown;
      /** Server-side callers only: a host-only tool, absent from the Bot-visible snapshot. */
      hostTool?: boolean;
      research?: OutcomeResearchScope;
    },
    signal?: AbortSignal
  ): Promise<unknown> => {
    signal?.throwIfAborted();
    const connection = await this.prisma.pluginConnection.findUnique({
      where: { id: request.connectionId },
      include: {
        installation: true,
      },
    });
    if (
      !connection ||
      connection.installation.status !== "installed"
    ) {
      throw new ApiError(404, "plugin_connection_unavailable", "Plugin connection is unavailable");
    }
    await this.enterprisePluginPolicy?.assertPluginAllowed(connection.installation.pluginKey, {
      mode: "runtime",
    });
    if (
      request.namespace &&
      request.namespace !== (await loadConnectionNamespaces(this.prisma)).get(connection.id)
    )
      throw new ApiError(
        409,
        "plugin_identifier_stale",
        "This account was renamed. Re-run GetMcpServerStatus or GetDynamicTools before calling its tools again."
      );
    if (connection.status !== "ready") {
      throw new ApiError(409, "plugin_connection_not_ready", "Plugin connection is not ready");
    }
    const connector = definitionFromManifest(connection.installation.manifest)?.connections.find(
      (c) => c.key === connection.connectorKey
    );
    if (request.research) {
      if (request.hostTool || connectorHostTools(connector).includes(request.toolName))
        throw new ApiError(403, "readonly_mcp_tool_required", "Research turns can call only Bot-visible read-only connector tools");
      assertReadonlyConnectorTool(connection, request.toolName);
    }
    if (
      connector?.deviceLink &&
      Object.entries(connector.deviceLink).some(
        ([key, value]) => key.endsWith("Tool") && value === request.toolName
      )
    )
      throw new ApiError(
        403,
        "plugin_host_tool_unsupported",
        "Device linking tools are available only in account settings"
      );
    if (!request.hostTool) {
      const tool = toolSnapshot(connection.toolSnapshot).find(
        (candidate) => candidate.name === request.toolName
      );
      if (!tool || connectorHostTools(connector).includes(request.toolName))
        throw new ApiError(404, "plugin_tool_not_found", "Plugin tool not found");
      // The agent repairs arguments against the schema; the connector judges them.
    } else if (
      connection.transport !== "stdio" ||
      !connectorHostTools(
        definitionFromManifest(connection.installation.manifest)?.connections.find(
          (connector) => connector.key === connection.connectorKey
        )
      ).includes(request.toolName)
    ) {
      throw new ApiError(400, "plugin_host_tool_unsupported", "This connector declares no such host tool");
    }

    const prepared = await this.prisma.$transaction(async (tx) => {
      // Claim each call once, including concurrent retries from different workers.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`plugin-call:${request.callId}`}))`;
      const previous = await tx.pluginInvocation.findUnique({
        where: { callId: request.callId },
      });
      if (
        previous &&
        (previous.connectionId !== request.connectionId ||
          previous.botId !== request.botId ||
          previous.runId !== request.runId ||
          previous.toolName !== request.toolName)
      ) {
        throw new ApiError(
          409,
          "plugin_call_conflict",
          "This call ID belongs to another bot, run, account, or tool"
        );
      }
      if (previous?.status === "completed")
        return { completed: true as const, result: previous.result };
      if (previous?.status === "failed" && isUnknownPluginOutcome(previous.error))
        throw new ApiError(409, "plugin_call_outcome_unknown", previous.error!);
      if (previous) {
        throw new ApiError(
          409,
          "plugin_call_replayed",
          `Plugin call is already ${previous.status}`
        );
      }
      const invocation = await tx.pluginInvocation.create({
        data: {
          callId: request.callId,
          connectionId: request.connectionId,
          botId: request.botId,
          runId: request.runId,
          toolName: request.toolName,
          arguments: toJson(request.arguments),
        },
      });
      if (request.research) await tx.pluginActivity.create({ data: {
        installationId: connection.installationId, connectionId: connection.id, botId: request.botId,
        kind: "research_readonly.tool_authorized", summary: `Authorized read-only ${request.toolName}`,
        metadata: toJson({ invocationId: invocation.id, runId: request.runId, toolName: request.toolName, accessMode: "research_readonly",
          ...request.research, sourceBotId: request.research.borrowedBotId ?? request.botId }),
      } });
      return { completed: false as const };
    });
    if (prepared.completed) return prepared.result;
    return this.executeInvocation(request.callId, signal);
  };
}
