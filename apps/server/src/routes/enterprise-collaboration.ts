import { ApiError } from "@outcomego/contracts";
import { assertEnterpriseClientCapabilities } from "../api-auth";
import { json } from "../http";
import { getServerSpaceConfig } from "../space-mode";
import type {
  EnterpriseChannelService,
  EnterpriseCollabActor,
} from "../services/enterprise-channel-service";
import type { HubCollabInboundEvent } from "../services/enterprise-hub-collab-client";
import type {
  CreateEnterpriseDelegationInput,
  EnterpriseDelegationAcceptanceInput,
  EnterpriseDelegationDecisionInput,
  EnterpriseForwardDelegationInput,
  OutcomeDelegationService,
  RevocationCommandInput,
  UpsertAutoAcceptRuleInput,
} from "../services/outcome-delegation-service";
import type { OutcomeHandoverManifestService } from "../services/outcome-handover-manifest-service";
import type { RouteContext } from "./context";

export interface EnterpriseCollabServices {
  readonly channels: EnterpriseChannelService;
  readonly delegations: OutcomeDelegationService;
  readonly handoverManifests: OutcomeHandoverManifestService;
}

export interface InternalEnterpriseCollabRouteDeps {
  enterprise: EnterpriseCollabServices;
  authorizedInternal: (request: Request) => boolean;
}

const parseJsonObject = async (request: Request): Promise<Record<string, unknown>> => {
  const raw = await request.json().catch(() => null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ApiError(400, "invalid_request", "Expected a JSON object body");
  }
  return raw as Record<string, unknown>;
};

const extractBearerToken = (request: Request): string | null => {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
};

const resolveCollabActor = (context: RouteContext): EnterpriseCollabActor => {
  const space = getServerSpaceConfig();
  const headerUser =
    context.request.headers.get("x-outcomego-actor-user-id")?.trim() ||
    context.request.headers.get("x-enterprise-user-id")?.trim() ||
    null;
  const role =
    context.request.headers.get("x-outcomego-actor-role")?.trim() ||
    context.request.headers.get("x-enterprise-actor-role")?.trim() ||
    null;

  const explicitUserId = context.authenticatedUserId?.trim() || headerUser;
  const userId =
    explicitUserId ??
    (context.authMode === "disabled" && space.spaceKind === "enterprise"
      ? space.enterpriseOwnerUserId
      : null);

  if (!userId) {
    throw new ApiError(401, "unauthorized", "Enterprise user identity is required");
  }

  return {
    userId,
    role,
    bearerToken: extractBearerToken(context.request),
  };
};

/**
 * Authenticated user-facing routes for Spec 017.3 cross-employee collaboration (`/api/enterprise/collab/*`).
 * Strictly disabled in personal mode (`403 enterprise_collab_disabled`).
 */
export async function enterpriseCollaborationRoutes(
  context: RouteContext
): Promise<Response | undefined> {
  const { app, request, url, path } = context;
  if (!path.startsWith("/api/enterprise/collab/")) return undefined;

  const space = getServerSpaceConfig();
  if (space.spaceKind !== "enterprise") {
    throw new ApiError(
      403,
      "enterprise_collab_disabled",
      "Enterprise collaboration routes are disabled in personal space"
    );
  }

  assertEnterpriseClientCapabilities(request);
  const actor = resolveCollabActor(context);
  const enterprise = app.enterprise;

  // Directory proxy
  if (request.method === "GET" && path === "/api/enterprise/collab/directory") {
    const result = await enterprise.channels.listDirectory(actor, {
      projectId: url.searchParams.get("projectId"),
      query: url.searchParams.get("q"),
    });
    return json(result, 200, { "cache-control": "no-store" });
  }

  // Enterprise channels list
  if (request.method === "GET" && path === "/api/enterprise/collab/channels") {
    const channels = await enterprise.channels.listChannels(actor, {
      projectId: url.searchParams.get("projectId"),
      refresh: url.searchParams.get("refresh") === "1",
    });
    return json({ channels }, 200, { "cache-control": "no-store" });
  }

  // Incremental channel sync
  const channelSyncMatch = path.match(/^\/api\/enterprise\/collab\/channels\/([^/]+)\/sync$/);
  if (request.method === "POST" && channelSyncMatch?.[1]) {
    const rawBody = await request.json().catch(() => ({}));
    const limit =
      rawBody && typeof rawBody === "object" && typeof (rawBody as { limit?: unknown }).limit === "number"
        ? ((rawBody as { limit: number }).limit)
        : undefined;
    const result = await enterprise.channels.syncChannel(
      decodeURIComponent(channelSyncMatch[1]),
      actor,
      { limit }
    );
    return json(result, 200, { "cache-control": "no-store" });
  }

  // Enterprise channel message send (never creates ChannelRound or wakes remote bots)
  const channelMsgMatch = path.match(/^\/api\/enterprise\/collab\/channels\/([^/]+)\/messages$/);
  if (request.method === "POST" && channelMsgMatch?.[1]) {
    const body = await parseJsonObject(request);
    const result = await enterprise.channels.postMessage(
      decodeURIComponent(channelMsgMatch[1]),
      {
        clientId: typeof body.clientId === "string" ? body.clientId : "",
        content: typeof body.content === "string" ? body.content : "",
        metadata:
          body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)
            ? (body.metadata as Record<string, unknown>)
            : undefined,
      },
      actor
    );
    return json(result, 201, { "cache-control": "no-store" });
  }

  // Delegations collection
  if (path === "/api/enterprise/collab/delegations") {
    if (request.method === "GET") {
      const directionParam = url.searchParams.get("direction");
      const direction =
        directionParam === "outbound" || directionParam === "inbound" ? directionParam : undefined;
      const delegations = await enterprise.delegations.listDelegations(actor, {
        direction,
        status: url.searchParams.get("status") ?? undefined,
        outcomeId: url.searchParams.get("outcomeId") ?? undefined,
      });
      return json({ delegations }, 200, { "cache-control": "no-store" });
    }
    if (request.method === "POST") {
      const body = await parseJsonObject(request);
      const created = await enterprise.delegations.createDelegation(
        body as unknown as CreateEnterpriseDelegationInput,
        actor
      );
      return json(created, 201, { "cache-control": "no-store" });
    }
  }

  // Delegation item actions
  const delegationMatch = path.match(
    /^\/api\/enterprise\/collab\/delegations\/([^/]+)(?:\/(decision|forward|progress|deliver|acceptance))?$/
  );
  if (delegationMatch?.[1]) {
    const delegationId = decodeURIComponent(delegationMatch[1]);
    const action = delegationMatch[2];
    if (request.method === "GET" && !action) {
      const directionParam = url.searchParams.get("direction");
      const direction =
        directionParam === "outbound" || directionParam === "inbound" ? directionParam : undefined;
      return json(await enterprise.delegations.getDelegation(delegationId, direction, actor), 200, {
        "cache-control": "no-store",
      });
    }
    if (request.method === "POST" && action === "decision") {
      const body = await parseJsonObject(request);
      return json(
        await enterprise.delegations.decideInboundDelegation(
          delegationId,
          body as unknown as EnterpriseDelegationDecisionInput,
          actor
        ),
        200,
        { "cache-control": "no-store" }
      );
    }
    if (request.method === "POST" && action === "forward") {
      const body = await parseJsonObject(request);
      return json(
        await enterprise.delegations.forwardDelegation(
          delegationId,
          body as unknown as EnterpriseForwardDelegationInput,
          actor
        ),
        201,
        { "cache-control": "no-store" }
      );
    }
    if (request.method === "POST" && action === "progress") {
      const body = await parseJsonObject(request);
      return json(
        await enterprise.delegations.reportProgress(
          delegationId,
          {
            progressMilestone: typeof body.progressMilestone === "string" ? body.progressMilestone : "",
            percentComplete:
              typeof body.percentComplete === "number" ? body.percentComplete : null,
            statusNote: typeof body.statusNote === "string" ? body.statusNote : null,
            blockedReason: typeof body.blockedReason === "string" ? body.blockedReason : null,
          },
          actor
        ),
        200,
        { "cache-control": "no-store" }
      );
    }
    if (request.method === "POST" && action === "deliver") {
      const body = await parseJsonObject(request);
      return json(await enterprise.delegations.submitDelivery(delegationId, body, actor), 200, {
        "cache-control": "no-store",
      });
    }
    if (request.method === "POST" && action === "acceptance") {
      const body = await parseJsonObject(request);
      return json(
        await enterprise.delegations.decideAcceptance(
          delegationId,
          body as unknown as EnterpriseDelegationAcceptanceInput,
          actor
        ),
        200,
        { "cache-control": "no-store" }
      );
    }
  }

  // Low-risk auto-accept rules
  if (path === "/api/enterprise/collab/auto-accept-rules") {
    if (request.method === "GET") {
      return json({ rules: await enterprise.delegations.listAutoAcceptRules(actor) }, 200, {
        "cache-control": "no-store",
      });
    }
    if (request.method === "POST") {
      const body = await parseJsonObject(request);
      return json(
        await enterprise.delegations.upsertAutoAcceptRule(
          body as unknown as UpsertAutoAcceptRuleInput,
          actor
        ),
        200,
        { "cache-control": "no-store" }
      );
    }
  }
  const autoAcceptRuleMatch = path.match(/^\/api\/enterprise\/collab\/auto-accept-rules\/([^/]+)$/);
  if (request.method === "DELETE" && autoAcceptRuleMatch?.[1]) {
    return json(
      await enterprise.delegations.deleteAutoAcceptRule(
        decodeURIComponent(autoAcceptRuleMatch[1]),
        actor
      )
    );
  }

  // Minimal handover manifest read & offline successor continuation
  const outcomeManifestMatch = path.match(
    /^\/api\/enterprise\/collab\/outcomes\/([^/]+)\/handover-manifest$/
  );
  if (request.method === "GET" && outcomeManifestMatch?.[1]) {
    return json(
      await enterprise.handoverManifests.getManifest(
        decodeURIComponent(outcomeManifestMatch[1]),
        actor
      ),
      200,
      { "cache-control": "no-store" }
    );
  }

  const resumeManifestMatch = path.match(
    /^\/api\/enterprise\/collab\/handover-manifests\/([^/]+)\/resume$/
  );
  if (request.method === "POST" && resumeManifestMatch?.[1]) {
    return json(
      await enterprise.handoverManifests.pullAndResumeForSuccessor(
        decodeURIComponent(resumeManifestMatch[1]),
        actor
      ),
      200,
      { "cache-control": "no-store" }
    );
  }

  if (request.method === "POST" && path === "/api/enterprise/collab/outbox/flush") {
    return json(await enterprise.handoverManifests.flushOutbox(), 200, {
      "cache-control": "no-store",
    });
  }

  return json({ error: { code: "not_found", message: "Enterprise collaboration route not found" } }, 404);
}

/**
 * Internal Hub push routes (`/api/internal/enterprise/collab/*`), authenticated via installation control token.
 */
export async function internalEnterpriseCollaborationRoutes(
  request: Request,
  path: string,
  deps: InternalEnterpriseCollabRouteDeps
): Promise<Response | undefined> {
  if (!path.startsWith("/api/internal/enterprise/collab/")) return undefined;
  if (!deps.authorizedInternal(request)) {
    return json({ error: { code: "unauthorized", message: "Unauthorized" } }, 401);
  }
  if (request.method !== "POST") {
    return json({ error: { code: "method_not_allowed", message: "Method not allowed" } }, 405);
  }

  const space = getServerSpaceConfig();
  if (space.spaceKind !== "enterprise") {
    throw new ApiError(
      403,
      "enterprise_collab_disabled",
      "Enterprise collaboration internal routes are disabled in personal space"
    );
  }

  const body = await parseJsonObject(request);

  if (path === "/api/internal/enterprise/collab/events") {
    return json(
      await deps.enterprise.delegations.ingestInboundEvent(body as unknown as HubCollabInboundEvent),
      200,
      { "cache-control": "no-store" }
    );
  }

  if (path === "/api/internal/enterprise/collab/revocations") {
    return json(
      await deps.enterprise.delegations.handleRevocation(body as unknown as RevocationCommandInput),
      200,
      { "cache-control": "no-store" }
    );
  }

  return json({ error: { code: "not_found", message: "Internal collaboration route not found" } }, 404);
}
