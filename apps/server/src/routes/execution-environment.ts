import { ApiError } from "@outcomego/contracts";
import { assertEnterpriseClientCapabilities } from "../api-auth";
import { json } from "../http";
import {
  getEnterpriseExecutionEnvironmentCapabilities,
  getServerSpaceConfig,
} from "../space-mode";
import {
  CONTROL_EPOCH_HEADER,
  type ComputerClientPool,
  type ComputerRegistry,
  type DrainAndSwitchInput,
  type EnvironmentLifecycleCoordinator,
  type FreezeAndPreserveForReclaimInput,
  type FreezeEmployeeEnvironmentsInput,
  type HostMachineGrantService,
  type SyncEnvironmentAllocationsInput,
} from "../services/execution-environment";
import type { RouteContext } from "./context";

export interface InternalExecutionEnvironmentRouteDeps {
  registry: ComputerRegistry;
  clientPool: ComputerClientPool;
  lifecycle: EnvironmentLifecycleCoordinator;
  hostMachineGrants: HostMachineGrantService;
  authorizedInternal: (request: Request) => boolean;
}

const parseJsonObject = async (request: Request): Promise<Record<string, unknown>> => {
  const raw = await request.json().catch(() => null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ApiError(400, "invalid_request", "Expected a JSON object body");
  }
  return raw as Record<string, unknown>;
};

export async function internalExecutionEnvironmentRoutes(
  request: Request,
  path: string,
  deps: InternalExecutionEnvironmentRouteDeps
): Promise<Response | undefined> {
  if (!path.startsWith("/api/internal/execution-environments")) return undefined;
  if (!deps.authorizedInternal(request)) {
    return json({ error: { code: "unauthorized", message: "Unauthorized" } }, 401);
  }

  if (path === "/api/internal/execution-environments" && request.method === "GET") {
    return json({
      computers: await deps.registry.listPublicComputers(),
      capabilities: [...getEnterpriseExecutionEnvironmentCapabilities()],
    });
  }

  if (path === "/api/internal/execution-environments/sync" && request.method === "POST") {
    const body = await parseJsonObject(request);
    return json(
      await deps.registry.syncAllocations(body as unknown as SyncEnvironmentAllocationsInput)
    );
  }

  if (path === "/api/internal/execution-environments/drain-switch" && request.method === "POST") {
    const body = await parseJsonObject(request);
    return json(
      await deps.lifecycle.drainAndSwitchEnvironment(body as unknown as DrainAndSwitchInput)
    );
  }

  if (
    path === "/api/internal/execution-environments/freeze-reclaim" &&
    request.method === "POST"
  ) {
    const body = await parseJsonObject(request);
    return json(
      await deps.lifecycle.freezeAndPreserveForReclaim(
        body as unknown as FreezeAndPreserveForReclaimInput
      )
    );
  }

  if (
    path === "/api/internal/execution-environments/freeze-employee" &&
    request.method === "POST"
  ) {
    const body = await parseJsonObject(request);
    return json(
      await deps.lifecycle.freezeEmployeeEnvironments(
        body as unknown as FreezeEmployeeEnvironmentsInput
      )
    );
  }

  if (
    path === "/api/internal/execution-environments/callback-verify" &&
    request.method === "POST"
  ) {
    const body = await parseJsonObject(request);
    const computerId = typeof body.computerId === "string" ? body.computerId : "";
    const headerEpoch = request.headers.get(CONTROL_EPOCH_HEADER);
    const suppliedEpoch =
      headerEpoch !== null
        ? headerEpoch
        : typeof body.controlTokenEpoch === "number" || typeof body.controlTokenEpoch === "string"
          ? body.controlTokenEpoch
          : null;
    const verified = await deps.clientPool.validateCallbackEpoch(
      computerId,
      suppliedEpoch,
      typeof body.actorUserId === "string" ? body.actorUserId : null
    );
    return json({
      ok: true,
      computerId: verified.computer.id,
      controlTokenEpoch: verified.computer.controlTokenEpoch,
      lifecycleState: verified.computer.lifecycleState,
    });
  }

  if (
    path === "/api/internal/execution-environments/host-machine-policy" &&
    request.method === "PATCH"
  ) {
    const body = await parseJsonObject(request);
    if (typeof body.allowHostMachine !== "boolean") {
      throw new ApiError(400, "invalid_request", "allowHostMachine boolean is required");
    }
    await deps.hostMachineGrants.setEnterpriseHostMachinePolicy(
      body.allowHostMachine,
      typeof body.actorUserId === "string" ? body.actorUserId : null
    );
    return json({ allowHostMachine: deps.hostMachineGrants.isEnterpriseHostMachineEnabled() });
  }

  const probeMatch = path.match(
    /^\/api\/internal\/execution-environments\/([^/]+)\/health-probe$/
  );
  if (probeMatch?.[1] && request.method === "POST") {
    return json(await deps.registry.probeHealth(decodeURIComponent(probeMatch[1])));
  }

  return json({ error: { code: "not_found", message: "Execution environment route not found" } }, 404);
}

export async function executionEnvironmentRoutes(
  context: RouteContext
): Promise<Response | undefined> {
  const { app, request, path } = context;

  if (path === "/api/execution-environments" && request.method === "GET") {
    assertEnterpriseClientCapabilities(request);
    const space = getServerSpaceConfig();
    const computers = await app.computerRegistry.listPublicComputers();
    return json(
      {
        spaceKind: space.spaceKind,
        computers,
        capabilities: [...getEnterpriseExecutionEnvironmentCapabilities()],
        hostMachinePolicyEnabled: app.hostMachineGrants.isEnterpriseHostMachineEnabled(),
      },
      200,
      { "cache-control": "no-store" }
    );
  }

  if (path === "/api/execution-environments/telemetry" && request.method === "GET") {
    assertEnterpriseClientCapabilities(request);
    const items = await app.computerRegistry.getPublicComputerTelemetry();
    return json({ items }, 200, { "cache-control": "no-store" });
  }

  if (path === "/api/execution-environments" && request.method === "POST") {
    assertEnterpriseClientCapabilities(request);
    const body = await parseJsonObject(request);
    const created = await app.computerRegistry.createPersonalComputer({
      displayName: typeof body.displayName === "string" ? body.displayName : undefined,
      name: typeof body.name === "string" ? body.name : undefined,
      endpointUrl: typeof body.endpointUrl === "string" ? body.endpointUrl : "",
      controlToken: typeof body.controlToken === "string" ? body.controlToken : undefined,
      browserProfileMode:
        body.browserProfileMode === "isolated"
          ? "isolated"
          : body.browserProfileMode === "shared"
            ? "shared"
            : undefined,
      isDefault: body.isDefault === true,
      notes: typeof body.notes === "string" || body.notes === null ? body.notes : undefined,
      viewerHost:
        typeof body.viewerHost === "string" || body.viewerHost === null
          ? body.viewerHost
          : undefined,
    });
    return json({ computer: created }, 201, { "cache-control": "no-store" });
  }

  const testPersonalMatch = path.match(/^\/api\/execution-environments\/([^/]+)\/test$/);
  if (testPersonalMatch?.[1] && request.method === "POST") {
    assertEnterpriseClientCapabilities(request);
    const result = await app.computerRegistry.testPersonalComputer(
      decodeURIComponent(testPersonalMatch[1])
    );
    return json(result, 200, { "cache-control": "no-store" });
  }

  const singlePersonalMatch = path.match(/^\/api\/execution-environments\/([^/]+)$/);
  if (singlePersonalMatch?.[1]) {
    const computerId = decodeURIComponent(singlePersonalMatch[1]);
    if (request.method === "PATCH") {
      assertEnterpriseClientCapabilities(request);
      const body = await parseJsonObject(request);
      const updated = await app.computerRegistry.updatePersonalComputer(computerId, {
        displayName: typeof body.displayName === "string" ? body.displayName : undefined,
        name: typeof body.name === "string" ? body.name : undefined,
        endpointUrl: typeof body.endpointUrl === "string" ? body.endpointUrl : undefined,
        controlToken: typeof body.controlToken === "string" ? body.controlToken : undefined,
        browserProfileMode:
          body.browserProfileMode === "isolated"
            ? "isolated"
            : body.browserProfileMode === "shared"
              ? "shared"
              : undefined,
        isDefault: typeof body.isDefault === "boolean" ? body.isDefault : undefined,
        notes: typeof body.notes === "string" || body.notes === null ? body.notes : undefined,
        viewerHost:
          typeof body.viewerHost === "string" || body.viewerHost === null
            ? body.viewerHost
            : undefined,
      });
      return json({ computer: updated }, 200, { "cache-control": "no-store" });
    }
    if (request.method === "DELETE") {
      assertEnterpriseClientCapabilities(request);
      const reassignRaw = context.url.searchParams.get("reassignToDefault");
      const reassignToDefault = reassignRaw === "true" || reassignRaw === "1";
      const result = await app.computerRegistry.deletePersonalComputer(computerId, {
        reassignToDefault,
      });
      return json(result, 200, { "cache-control": "no-store" });
    }
  }

  if (path === "/api/host-machine-grants") {
    assertEnterpriseClientCapabilities(request);
    if (request.method === "GET") {
      const machineId = context.url.searchParams.get("machineId") ?? undefined;
      const includeRevoked = context.url.searchParams.get("includeRevoked") === "1";
      return json(
        {
          policyEnabled: app.hostMachineGrants.isEnterpriseHostMachineEnabled(),
          grants: await app.hostMachineGrants.listGrants({
            machineId,
            ownerUserId: context.authenticatedUserId ?? undefined,
            includeRevoked,
          }),
        },
        200,
        { "cache-control": "no-store" }
      );
    }
    if (request.method === "POST") {
      const body = await parseJsonObject(request);
      const grant = await app.hostMachineGrants.createGrant({
        machineId: typeof body.machineId === "string" ? body.machineId : "",
        ownerUserId: context.authenticatedUserId ?? undefined,
        scopeType: body.scopeType === "task" ? "task" : body.scopeType === "bot" ? "bot" : ("" as "task"),
        scopeId: typeof body.scopeId === "string" ? body.scopeId : "",
        allowedCapabilities: Array.isArray(body.allowedCapabilities)
          ? body.allowedCapabilities.filter((v): v is string => typeof v === "string")
          : [],
        allowBrowserEgress: body.allowBrowserEgress === true,
        expiresAt:
          typeof body.expiresAt === "string" || body.expiresAt === null
            ? body.expiresAt
            : undefined,
        actorUserId: context.authenticatedUserId ?? undefined,
      });
      return json(grant, 201);
    }
  }

  const grantMatch = path.match(/^\/api\/host-machine-grants\/([^/]+)$/);
  if (grantMatch?.[1] && request.method === "DELETE") {
    assertEnterpriseClientCapabilities(request);
    const revoked = await app.hostMachineGrants.revokeGrant(
      decodeURIComponent(grantMatch[1]),
      context.authenticatedUserId
    );
    return json(revoked, 200);
  }

  return undefined;
}
