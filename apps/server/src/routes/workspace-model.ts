import { ApiError } from "@outcomego/contracts";
import { assertEnterpriseClientCapabilities } from "../api-auth";
import { json } from "../http";
import type { WorkspaceModelGovernanceService } from "../services/model-governance";
import type { RouteContext } from "./context";

const resolveActorUserId = (context: RouteContext): string | null =>
  context.authenticatedUserId?.trim() || null;

const extractBearerToken = (request: Request): string | null => {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
};

export interface InternalWorkspaceModelDeps {
  modelGovernance: Pick<WorkspaceModelGovernanceService, "spaceConfig" | "getTokenUsage">;
  authorizedInternal: (request: Request) => boolean;
}

/**
 * Internal control-token authenticated endpoint used by local CLI (`outcomego model usage`)
 * to read the current instance owner's strictly sanitized token usage summary.
 */
export async function internalWorkspaceModelRoutes(
  request: Request,
  url: URL,
  path: string,
  deps: InternalWorkspaceModelDeps
): Promise<Response | undefined> {
  if (path !== "/api/internal/workspace/token-usage") return undefined;
  if (!deps.authorizedInternal(request)) {
    return json({ error: { code: "unauthorized", message: "Unauthorized" } }, 401);
  }
  if (request.method !== "GET") {
    return json({ error: { code: "method_not_allowed", message: "Method not allowed" } }, 405);
  }
  const config = deps.modelGovernance.spaceConfig();
  const usage = await deps.modelGovernance.getTokenUsage({
    ownerUserId: config.spaceKind === "enterprise" ? config.enterpriseOwnerUserId : null,
    windowLabel: url.searchParams.get("window") ?? undefined,
  });
  return json(usage, 200, { "cache-control": "no-store" });
}

export async function workspaceModelRoutes(context: RouteContext): Promise<Response | undefined> {
  const { app, request, url, path } = context;

  if (request.method === "GET" && path === "/api/workspace/model-policy") {
    assertEnterpriseClientCapabilities(request);
    const policy = await app.modelGovernance.getWorkspaceModelPolicy({
      ownerUserId: resolveActorUserId(context),
      bearerToken: extractBearerToken(request),
      bypassCache: url.searchParams.get("refresh") === "1",
    });
    return json(policy, 200, { "cache-control": "no-store" });
  }

  if (request.method === "GET" && path === "/api/workspace/token-usage") {
    assertEnterpriseClientCapabilities(request);
    const usage = await app.modelGovernance.getTokenUsage({
      ownerUserId: resolveActorUserId(context),
      windowLabel: url.searchParams.get("window") ?? undefined,
      bearerToken: extractBearerToken(request),
    });
    return json(usage, 200, { "cache-control": "no-store" });
  }

  const verificationMatch = path.match(
    /^\/api\/(?:v0\/)?runs\/([^/]+)\/(?:verification|verification-decision)$/,
  );
  if (request.method === "POST" && verificationMatch?.[1]) {
    assertEnterpriseClientCapabilities(request);
    const raw = await request.json().catch(() => null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new ApiError(400, "invalid_request", "Verification decision body must be an object");
    }
    const body = raw as { decision?: unknown; note?: unknown };
    if (body.note !== undefined && typeof body.note !== "string") {
      throw new ApiError(400, "invalid_request", "note must be a string");
    }
    const result = await app.modelGovernance.resolveVerificationDecision({
      runId: decodeURIComponent(verificationMatch[1]),
      decision: body.decision,
      actorUserId: resolveActorUserId(context),
      note: body.note,
    });
    return json(result, 200, { "cache-control": "no-store" });
  }

  return undefined;
}
