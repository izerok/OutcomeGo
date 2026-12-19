import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES,
  type EnvironmentAllocationDescriptor,
} from "@outcomego/contracts";
import { createPrismaClient } from "@outcomego/db";
import { AgentDataStore } from "@outcomego/messaging";
import { Effect } from "effect";
import { resolveWorkerExecutionTarget } from "../../worker/src/execution-environment";
import { errorResponse } from "../src/http";
import type { RouteContext } from "../src/routes/context";
import { conversationRoutes } from "../src/routes/conversation";
import {
  executionEnvironmentRoutes,
  internalExecutionEnvironmentRoutes,
} from "../src/routes/execution-environment";
import { BotService } from "../src/services/bot-service";
import { ComputerNetworkPolicyService } from "../src/services/computer-network-policy-service";
import {
  EnterpriseTemplateService,
  type EnterpriseHubTemplateGateway,
} from "../src/services/enterprise-template-service";
import {
  ComputerClientPool,
  ComputerRegistry,
  DEFAULT_PERSONAL_COMPUTER_ID,
  EnvironmentLifecycleCoordinator,
  ExecutionEnvironmentRouter,
  HostMachineGrantService,
} from "../src/services/execution-environment";
import { MachineService } from "../src/services/machine-service";
import { ScreenService } from "../src/services/screen-service";

const databaseUrl = process.env.OUTCOMEGO_TEST_DATABASE_URL;
const CONTROL_TOKEN = "test-internal-control-token";

const ENV_KEYS = [
  "OUTCOMEGO_SERVER_KIND",
  "OUTCOMEGO_ENTERPRISE_ID",
  "OUTCOMEGO_ENTERPRISE_NAME",
  "OUTCOMEGO_HUB_URL",
  "OUTCOMEGO_INSTANCE_ID",
  "OUTCOMEGO_HUB_INSTANCE_TOKEN",
  "OUTCOMEGO_ENTERPRISE_OWNER_USER_ID",
  "OUTCOMEGO_COMPUTER_URL",
  "OUTCOMEGO_ENTERPRISE_ALLOW_HOST_MACHINE",
] as const;

const savedEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) savedEnv[key] = process.env[key];

const restoreEnv = () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
};

const setEnterpriseEnv = (ownerUserId = "user_lisi", enterpriseId = "ent_acme_01") => {
  restoreEnv();
  process.env.OUTCOMEGO_SERVER_KIND = "enterprise_employee_instance";
  process.env.OUTCOMEGO_ENTERPRISE_ID = enterpriseId;
  process.env.OUTCOMEGO_ENTERPRISE_NAME = "Acme Corp";
  process.env.OUTCOMEGO_HUB_URL = "https://hub.acme.example";
  process.env.OUTCOMEGO_INSTANCE_ID = `inst_${ownerUserId}`;
  process.env.OUTCOMEGO_HUB_INSTANCE_TOKEN = "hub-secret-token";
  process.env.OUTCOMEGO_ENTERPRISE_OWNER_USER_ID = ownerUserId;
  delete process.env.OUTCOMEGO_ENTERPRISE_ALLOW_HOST_MACHINE;
};

const setPersonalEnv = (computerUrl = "http://127.0.0.1:8790") => {
  restoreEnv();
  delete process.env.OUTCOMEGO_SERVER_KIND;
  delete process.env.OUTCOMEGO_ENTERPRISE_ID;
  delete process.env.OUTCOMEGO_ENTERPRISE_NAME;
  delete process.env.OUTCOMEGO_HUB_URL;
  delete process.env.OUTCOMEGO_INSTANCE_ID;
  delete process.env.OUTCOMEGO_HUB_INSTANCE_TOKEN;
  delete process.env.OUTCOMEGO_ENTERPRISE_OWNER_USER_ID;
  delete process.env.OUTCOMEGO_ENTERPRISE_ALLOW_HOST_MACHINE;
  process.env.OUTCOMEGO_COMPUTER_URL = computerUrl;
};

afterEach(() => {
  restoreEnv();
});

const makeContext = (
  app: Partial<RouteContext["app"]>,
  method: string,
  path: string,
  options: {
    body?: unknown;
    headers?: Record<string, string>;
    authenticatedUserId?: string | null;
    authMode?: "required" | "disabled";
    omitCapabilitiesHeader?: boolean;
  } = {}
): RouteContext => {
  const url = new URL(`http://localhost${path}`);
  const headers = new Headers(options.headers);
  if (
    process.env.OUTCOMEGO_SERVER_KIND === "enterprise_employee_instance" &&
    !options.omitCapabilitiesHeader &&
    !headers.has("x-outcomego-client-capabilities")
  ) {
    headers.set("x-outcomego-client-capabilities", MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES.join(","));
  }
  if (options.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const request = new Request(url, {
    method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  return {
    app: app as RouteContext["app"],
    request,
    url,
    path: url.pathname,
    authMode: options.authMode ?? "required",
    authenticatedSessionId: options.authenticatedUserId ? "sess_test" : null,
    authenticatedUserId: options.authenticatedUserId ?? null,
    authenticatedUserName: options.authenticatedUserId ?? null,
  };
};

const invokeRoute = async (
  handler: (context: RouteContext) => Promise<Response | undefined>,
  context: RouteContext
) => {
  try {
    const response = await handler(context);
    if (!response) throw new Error(`Route did not match ${context.request.method} ${context.path}`);
    return { status: response.status, body: await response.json() };
  } catch (error) {
    const response = errorResponse(error);
    return { status: response.status, body: await response.json() };
  }
};

const invokeInternalRoute = async (
  deps: Parameters<typeof internalExecutionEnvironmentRoutes>[2],
  method: string,
  path: string,
  options: { body?: unknown; headers?: Record<string, string>; authorized?: boolean } = {}
) => {
  const headers = new Headers(options.headers);
  if (options.authorized !== false && !headers.has("authorization")) {
    headers.set("authorization", `Bearer ${CONTROL_TOKEN}`);
  }
  if (options.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const request = new Request(`http://localhost${path}`, {
    method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  try {
    const response = await internalExecutionEnvironmentRoutes(request, new URL(request.url).pathname, deps);
    if (!response) throw new Error(`Internal route did not match ${method} ${path}`);
    return { status: response.status, body: await response.json() };
  } catch (error) {
    const response = errorResponse(error);
    return { status: response.status, body: await response.json() };
  }
};

async function cleanExecutionTables(prisma: ReturnType<typeof createPrismaClient>) {
  await prisma.hostMachineGrant.deleteMany({});
  await prisma.hostMachine.deleteMany({});
  await prisma.computerNetworkPolicyApproval.deleteMany({});
  await prisma.computerNetworkPolicy.deleteMany({});
  await prisma.computerDisplaySettings.deleteMany({});
  await prisma.browserNetworkSettings.deleteMany({});
  await prisma.idempotencyRecord.deleteMany({
    where: { scope: { in: ["env:drain_switch", "env:freeze_reclaim"] } },
  });
  await prisma.event.deleteMany({ where: { topic: { startsWith: "env." } } });
  await prisma.channel.deleteMany({ where: { directKey: { startsWith: "bot:" } } });
  await prisma.bot.deleteMany({});
  await prisma.computer.deleteMany({});
}

async function createBotFixture(
  prisma: ReturnType<typeof createPrismaClient>,
  options: {
    name: string;
    spaceType: "personal" | "enterprise";
    ownerUserId?: string | null;
    enterpriseId?: string | null;
    assignedComputerId?: string | null;
    requiredIsolationTier?: string | null;
    requiredIsolationRank?: number;
    environmentMode?: "default_shared" | "dedicated_isolated" | "ephemeral_per_task" | "headless_only";
    directoryScope?: string | null;
  }
) {
  const botId = crypto.randomUUID();
  const conversationId = crypto.randomUUID();
  const channelId = crypto.randomUUID();
  const bot = await prisma.bot.create({
    data: {
      id: botId,
      name: options.name,
      instructions: "Test bot",
      defaultDirectory: "/workspace",
      status: "active",
      onboardingStatus: "completed",
      spaceType: options.spaceType,
      enterpriseId: options.spaceType === "enterprise" ? (options.enterpriseId ?? "ent_acme_01") : null,
      ownerUserId: options.spaceType === "enterprise" ? (options.ownerUserId ?? "user_lisi") : null,
      ownershipEpoch: 1,
      enterpriseLifecycleStatus: "active",
      assignedComputerId: options.assignedComputerId ?? null,
      requiredIsolationTier: options.requiredIsolationTier ?? null,
      requiredIsolationRank: options.requiredIsolationRank ?? 0,
      environmentMode: options.environmentMode ?? "default_shared",
      directoryScope: options.directoryScope ?? null,
      conversation: { create: { id: conversationId } },
    },
  });
  await prisma.channel.create({
    data: {
      id: channelId,
      kind: "bot_dm",
      name: options.name,
      directKey: `bot:${botId}`,
      members: { create: { botId, ordinal: 0 } },
    },
  });
  return { bot, botId, conversationId, channelId };
}

function buildStandardAllocations(overrides: {
  revision?: number;
  defaultUrl?: string;
  dedicatedUrl?: string;
  ephemeralUrl?: string;
  ephemeralExpiresAt?: string;
} = {}): EnvironmentAllocationDescriptor[] {
  const rev = overrides.revision ?? 5;
  const futureExpiry =
    overrides.ephemeralExpiresAt ?? new Date(Date.now() + 60 * 60 * 1_000).toISOString();
  return [
    {
      hubAllocationId: "alloc-lisi-default-1",
      name: "Lisi Default Cloud PC",
      role: "default",
      isolationTier: "standard",
      isolationRank: 0,
      lifecycleState: "ready",
      endpointUrl: overrides.defaultUrl ?? "http://10.99.0.10:8790",
      viewerHost: "internal-default.cluster.local",
      controlTokenEpoch: 1,
      allocationRevision: rev,
      policyRevision: 2,
      browserProfileMode: "shared",
      expiresAt: null,
    },
    {
      hubAllocationId: "alloc-lisi-finance-dedicated-1",
      name: "Lisi Finance Dedicated PC",
      role: "dedicated",
      isolationTier: "finance_high",
      isolationRank: 2,
      lifecycleState: "ready",
      endpointUrl: overrides.dedicatedUrl ?? "http://10.99.0.20:8790",
      viewerHost: "internal-finance.cluster.local",
      controlTokenEpoch: 1,
      allocationRevision: rev,
      policyRevision: 2,
      browserProfileMode: "isolated",
      expiresAt: null,
    },
    {
      hubAllocationId: "alloc-lisi-audit-ephemeral-1",
      name: "Lisi Audit Ephemeral PC",
      role: "ephemeral",
      isolationTier: "audit_high",
      isolationRank: 2,
      lifecycleState: "ready",
      endpointUrl: overrides.ephemeralUrl ?? "http://10.99.0.30:8790",
      viewerHost: "internal-ephemeral.cluster.local",
      controlTokenEpoch: 1,
      allocationRevision: rev,
      policyRevision: 2,
      browserProfileMode: "isolated",
      expiresAt: futureExpiry,
    },
  ];
}

describe.skipIf(!databaseUrl)("017.5 multi-computer routing, isolation & host-machine grants", () => {
  test("AC-1: idempotently syncs Hub 004 allocations, rejects stale revisions, and redacts internal endpointUrl/viewerHost", async () => {
    setEnterpriseEnv("user_lisi", "ent_acme_01");
    const prisma = createPrismaClient(databaseUrl!);
    try {
      await cleanExecutionTables(prisma);
      const registry = new ComputerRegistry(prisma, { controlToken: CONTROL_TOKEN });
      const clientPool = new ComputerClientPool(prisma, registry, { controlToken: CONTROL_TOKEN });
      const hostMachineGrants = new HostMachineGrantService(prisma);
      const lifecycle = new EnvironmentLifecycleCoordinator(prisma, registry, clientPool, {
        hostMachineGrants,
      });
      const internalDeps = {
        registry,
        clientPool,
        lifecycle,
        hostMachineGrants,
        authorizedInternal: (req: Request) =>
          req.headers.get("authorization") === `Bearer ${CONTROL_TOKEN}`,
      };

      // Unauthorized internal sync is rejected.
      const unauthRes = await invokeInternalRoute(
        internalDeps,
        "POST",
        "/api/internal/execution-environments/sync",
        {
          authorized: false,
          body: { allocationRevision: 5, allocations: buildStandardAllocations() },
        }
      );
      expect(unauthRes.status).toBe(401);

      // Initial sync with default + dedicated + ephemeral.
      const syncPayload = {
        allocationRevision: 5,
        enterpriseId: "ent_acme_01",
        ownerUserId: "user_lisi",
        allocations: buildStandardAllocations({ revision: 5 }),
      };
      const firstSync = await invokeInternalRoute(
        internalDeps,
        "POST",
        "/api/internal/execution-environments/sync",
        { body: syncPayload }
      );
      expect(firstSync.status).toBe(200);
      expect(firstSync.body.accepted).toBe(true);
      expect(firstSync.body.idempotentReplay).toBe(false);
      expect(firstSync.body.syncedCount).toBe(3);
      expect(firstSync.body.computers).toHaveLength(3);

      // Idempotent replay with same revision does not duplicate rows.
      const replaySync = await invokeInternalRoute(
        internalDeps,
        "POST",
        "/api/internal/execution-environments/sync",
        { body: syncPayload }
      );
      expect(replaySync.status).toBe(200);
      expect(replaySync.body.accepted).toBe(true);
      expect(replaySync.body.idempotentReplay).toBe(true);
      expect(await prisma.computer.count()).toBe(3);

      // Out-of-order lower allocationRevision is rejected fail-closed with 409.
      const staleSync = await invokeInternalRoute(
        internalDeps,
        "POST",
        "/api/internal/execution-environments/sync",
        {
          body: {
            allocationRevision: 4,
            enterpriseId: "ent_acme_01",
            ownerUserId: "user_lisi",
            allocations: buildStandardAllocations({ revision: 4 }),
          },
        }
      );
      expect(staleSync.status).toBe(409);
      expect(staleSync.body.error.code).toBe("env_allocation_revision_stale");

      // Missing capability header on public route is blocked with 426.
      const missingCapRes = await invokeRoute(
        executionEnvironmentRoutes,
        makeContext(
          { computerRegistry: registry, hostMachineGrants },
          "GET",
          "/api/execution-environments",
          { authenticatedUserId: "user_lisi", omitCapabilitiesHeader: true }
        )
      );
      expect(missingCapRes.status).toBe(426);
      expect(missingCapRes.body.error.code).toBe("enterprise_capability_missing");

      // Public route strictly strips internal endpointUrl and viewerHost.
      const publicRes = await invokeRoute(
        executionEnvironmentRoutes,
        makeContext(
          { computerRegistry: registry, hostMachineGrants },
          "GET",
          "/api/execution-environments",
          { authenticatedUserId: "user_lisi" }
        )
      );
      expect(publicRes.status).toBe(200);
      expect(publicRes.body.spaceKind).toBe("enterprise");
      expect(publicRes.body.computers).toHaveLength(3);
      expect(publicRes.body.capabilities).toContain("isolation_tier_enforcement_v1");

      const serialized = JSON.stringify(publicRes.body);
      expect(serialized).not.toContain("10.99.0.10");
      expect(serialized).not.toContain("10.99.0.20");
      expect(serialized).not.toContain("10.99.0.30");
      expect(serialized).not.toContain("internal-default.cluster.local");
      expect(serialized).not.toContain("internal-finance.cluster.local");
      for (const comp of publicRes.body.computers as Array<Record<string, unknown>>) {
        expect("endpointUrl" in comp).toBe(false);
        expect("viewerHost" in comp).toBe(false);
        const caps = (comp.capabilities ?? {}) as Record<string, unknown>;
        expect("endpointUrl" in caps).toBe(false);
        expect("viewerHost" in caps).toBe(false);
      }

      const staleAudit = await prisma.event.findFirst({
        where: { topic: "env.allocations_sync_rejected_stale" },
      });
      expect(staleAudit).not.toBeNull();
    } finally {
      await cleanExecutionTables(prisma);
      await prisma.$disconnect();
    }
  });

  test("AC-1: routes normal bots to default, dedicated finance bot to isolated dedicated computer, ephemeral bot to ephemeral, and pure Q&A / headless_only without touching /v1/screens/*", async () => {
    setEnterpriseEnv("user_lisi", "ent_acme_01");
    const prisma = createPrismaClient(databaseUrl!);
    try {
      await cleanExecutionTables(prisma);
      const registry = new ComputerRegistry(prisma, { controlToken: CONTROL_TOKEN });
      const clientPool = new ComputerClientPool(prisma, registry, { controlToken: CONTROL_TOKEN });
      const router = new ExecutionEnvironmentRouter(prisma, registry, { clientPool });

      await registry.syncAllocations({
        allocationRevision: 1,
        enterpriseId: "ent_acme_01",
        ownerUserId: "user_lisi",
        allocations: buildStandardAllocations({ revision: 1 }),
      });
      const defaultComp = (await registry.getByHubAllocationId("alloc-lisi-default-1"))!;
      const dedicatedComp = (await registry.getByHubAllocationId("alloc-lisi-finance-dedicated-1"))!;
      const ephemeralComp = (await registry.getByHubAllocationId("alloc-lisi-audit-ephemeral-1"))!;

      const botA1 = await createBotFixture(prisma, {
        name: "Daily Assistant A1",
        spaceType: "enterprise",
        environmentMode: "default_shared",
        requiredIsolationRank: 0,
      });
      const botA2 = await createBotFixture(prisma, {
        name: "Daily Assistant A2",
        spaceType: "enterprise",
        environmentMode: "default_shared",
        requiredIsolationRank: 0,
      });
      const botB = await createBotFixture(prisma, {
        name: "Finance Dedicated Bot B",
        spaceType: "enterprise",
        assignedComputerId: dedicatedComp.id,
        requiredIsolationTier: "finance_high",
        requiredIsolationRank: 2,
        environmentMode: "dedicated_isolated",
      });
      const botEphemeral = await createBotFixture(prisma, {
        name: "Audit Ephemeral Bot",
        spaceType: "enterprise",
        requiredIsolationTier: "audit_high",
        requiredIsolationRank: 2,
        environmentMode: "ephemeral_per_task",
      });
      const botHeadless = await createBotFixture(prisma, {
        name: "Headless Q&A Bot",
        spaceType: "enterprise",
        environmentMode: "headless_only",
        requiredIsolationRank: 0,
      });

      // Normal bots A1 & A2 both route to default computer.
      const decisionA1 = await router.resolve({ botId: botA1.botId, desktopRequired: true });
      const decisionA2 = await router.resolve({ botId: botA2.botId, desktopRequired: true });
      expect(decisionA1.allowed && decisionA1.mode === "computer").toBe(true);
      expect(decisionA2.allowed && decisionA2.mode === "computer").toBe(true);
      if (decisionA1.allowed && decisionA1.mode === "computer" && decisionA2.allowed && decisionA2.mode === "computer") {
        expect(decisionA1.computer.id).toBe(defaultComp.id);
        expect(decisionA2.computer.id).toBe(defaultComp.id);
        expect(decisionA1.browserProfileMode).toBe("shared");
        expect(decisionA1.modelSource).toBe("hub_managed");
      }

      // Sensitive finance Bot B routes to dedicated computer with isolated browser profile & directory scope.
      const decisionB = await router.resolve({ botId: botB.botId, desktopRequired: true });
      expect(decisionB.allowed && decisionB.mode === "computer").toBe(true);
      if (decisionB.allowed && decisionB.mode === "computer") {
        expect(decisionB.computer.id).toBe(dedicatedComp.id);
        expect(decisionB.browserProfileMode).toBe("isolated");
        expect(decisionB.directoryScope).toBe(`isolated:${dedicatedComp.id}:${botB.botId}`);
        expect(decisionB.directoryScope).not.toBe(`default:${defaultComp.id}`);
        expect(decisionB.targetContext.browserProfileMode).toBe("isolated");
        expect(decisionB.modelSource).toBe("hub_managed");
      }

      // Ephemeral audit Bot routes to ephemeral computer, isolated from default.
      const decisionE = await router.resolve({ botId: botEphemeral.botId, desktopRequired: true });
      expect(decisionE.allowed && decisionE.mode === "computer").toBe(true);
      if (decisionE.allowed && decisionE.mode === "computer") {
        expect(decisionE.computer.id).toBe(ephemeralComp.id);
        expect(decisionE.browserProfileMode).toBe("isolated");
      }

      // Pure Q&A (desktopRequired: false) on normal Bot A1 bypasses desktop completely.
      const qaDecision = await router.resolve({
        botId: botA1.botId,
        desktopRequired: false,
      });
      expect(qaDecision.allowed).toBe(true);
      if (qaDecision.allowed) {
        expect(qaDecision.mode).toBe("headless");
        expect(qaDecision.desktopSkipped).toBe(true);
        expect(qaDecision.targetComputer).toBeNull();
        expect(qaDecision.modelSource).toBe("hub_managed");
      }

      // headless_only Bot bypasses desktop and ScreenService never triggers /v1/screens/*.
      const headlessDecision = await router.resolve({ botId: botHeadless.botId });
      expect(headlessDecision.allowed && headlessDecision.mode === "headless").toBe(true);

      const screenCalls: string[] = [];
      const spyFetch = (async (input: string | URL | Request) => {
        screenCalls.push(String(input));
        return new Response(JSON.stringify({ state: "ready" }), { status: 200 });
      }) as typeof fetch;
      const spyRegistry = new ComputerRegistry(prisma, { controlToken: CONTROL_TOKEN, fetcher: spyFetch });
      const spyPool = new ComputerClientPool(prisma, spyRegistry, { controlToken: CONTROL_TOKEN, fetcher: spyFetch });
      const spyRouter = new ExecutionEnvironmentRouter(prisma, spyRegistry, { clientPool: spyPool });
      const screenService = new ScreenService(
        prisma,
        "/tmp/agent-data",
        "127.0.0.1",
        (path, init) => {
          screenCalls.push(path);
          return spyFetch(`http://127.0.0.1:8790${path}`, init);
        },
        "http://127.0.0.1:8790",
        spyRouter,
        spyPool
      );

      let screenErr: unknown = null;
      try {
        await Effect.runPromise(screenService.status(botHeadless.botId));
      } catch (err) {
        screenErr = err;
      }
      expect(screenErr).not.toBeNull();
      expect(String(screenErr)).toContain("headless");
      expect(screenCalls.filter((u) => u.includes("/v1/screens/"))).toHaveLength(0);

      // Worker-side router matches Server routing decisions.
      const workerA1 = await resolveWorkerExecutionTarget(
        prisma,
        { botId: botA1.botId, desktopRequired: true },
        { defaultComputerUrl: "http://127.0.0.1:8790" }
      );
      const workerB = await resolveWorkerExecutionTarget(
        prisma,
        { botId: botB.botId, desktopRequired: true },
        { defaultComputerUrl: "http://127.0.0.1:8790" }
      );
      expect(workerA1.allowed && workerA1.computerId).toBe(defaultComp.id);
      expect(workerB.allowed && workerB.computerId).toBe(dedicatedComp.id);
      if (workerB.allowed) {
        expect(workerB.targetContext?.browserProfileMode).toBe("isolated");
        expect(workerB.targetContext?.directoryScope).toBe(`isolated:${dedicatedComp.id}:${botB.botId}`);
      }
    } finally {
      await cleanExecutionTables(prisma);
      await prisma.$disconnect();
    }
  });

  test("AC-2: enforces fail-closed isolation (degraded dedicated, policy drift, expired ephemeral, Hub unreachable) and forbids rebinding sensitive bot via PATCH /api/bots/:id", async () => {
    setEnterpriseEnv("user_lisi", "ent_acme_01");
    const prisma = createPrismaClient(databaseUrl!);
    const tempDir = await mkdtemp(join(tmpdir(), "multi-comp-ac2-"));
    try {
      await cleanExecutionTables(prisma);
      const registry = new ComputerRegistry(prisma, { controlToken: CONTROL_TOKEN });
      const clientPool = new ComputerClientPool(prisma, registry, { controlToken: CONTROL_TOKEN });
      const router = new ExecutionEnvironmentRouter(prisma, registry, { clientPool });

      await registry.syncAllocations({
        allocationRevision: 2,
        enterpriseId: "ent_acme_01",
        ownerUserId: "user_lisi",
        allocations: buildStandardAllocations({ revision: 2 }),
      });
      const defaultComp = (await registry.getByHubAllocationId("alloc-lisi-default-1"))!;
      const dedicatedComp = (await registry.getByHubAllocationId("alloc-lisi-finance-dedicated-1"))!;
      const ephemeralComp = (await registry.getByHubAllocationId("alloc-lisi-audit-ephemeral-1"))!;

      const botB = await createBotFixture(prisma, {
        name: "Finance Dedicated Bot B",
        spaceType: "enterprise",
        assignedComputerId: dedicatedComp.id,
        requiredIsolationTier: "finance_high",
        requiredIsolationRank: 2,
        environmentMode: "dedicated_isolated",
      });
      const botE = await createBotFixture(prisma, {
        name: "Audit Ephemeral Bot",
        spaceType: "enterprise",
        assignedComputerId: ephemeralComp.id,
        requiredIsolationTier: "audit_high",
        requiredIsolationRank: 2,
        environmentMode: "ephemeral_per_task",
      });

      // 1. Dedicated computer offline/degraded -> fail-closed env_dedicated_unavailable, NEVER fallback to default.
      await prisma.computer.update({
        where: { id: dedicatedComp.id },
        data: { lifecycleState: "degraded", status: "degraded" },
      });
      const degradedDecision = await router.resolve({ botId: botB.botId, desktopRequired: true });
      expect(degradedDecision.allowed).toBe(false);
      if (!degradedDecision.allowed) {
        expect(degradedDecision.pause).toBe(true);
        expect(degradedDecision.errorCode).toBe("env_dedicated_unavailable");
        expect(degradedDecision.computerId).toBe(dedicatedComp.id);
        expect(degradedDecision.computerId).not.toBe(defaultComp.id);
      }
      const workerDegraded = await resolveWorkerExecutionTarget(
        prisma,
        { botId: botB.botId, desktopRequired: true },
        { defaultComputerUrl: "http://127.0.0.1:8790" }
      );
      expect(workerDegraded.allowed).toBe(false);
      if (!workerDegraded.allowed) {
        expect(workerDegraded.code).toBe("env_dedicated_unavailable");
      }

      // 2. Restore dedicated to ready, then simulate network policy revision drift -> env_isolation_policy_unverified.
      await prisma.computer.update({
        where: { id: dedicatedComp.id },
        data: { lifecycleState: "ready", status: "ready", lastSeenAt: new Date(), policyRevision: 2 },
      });
      await prisma.computerNetworkPolicy.create({
        data: {
          id: `computer:${dedicatedComp.id}`,
          computerId: dedicatedComp.id,
          mode: "allowlist",
          rules: [],
          revision: 5,
        },
      });
      const policyDriftDecision = await router.resolve({ botId: botB.botId, desktopRequired: true });
      expect(policyDriftDecision.allowed).toBe(false);
      if (!policyDriftDecision.allowed) {
        expect(policyDriftDecision.errorCode).toBe("env_isolation_policy_unverified");
      }
      const workerPolicyDrift = await resolveWorkerExecutionTarget(
        prisma,
        { botId: botB.botId, desktopRequired: true },
        { defaultComputerUrl: "http://127.0.0.1:8790" }
      );
      expect(workerPolicyDrift.allowed).toBe(false);
      if (!workerPolicyDrift.allowed) {
        expect(workerPolicyDrift.code).toBe("env_isolation_policy_unverified");
      }

      // Align policy revision back to 5 so we can test Hub unreachable separately.
      await prisma.computer.update({
        where: { id: dedicatedComp.id },
        data: { policyRevision: 5 },
      });
      const hubDownDecision = await router.resolve({
        botId: botB.botId,
        desktopRequired: true,
        hubReachable: false,
      });
      expect(hubDownDecision.allowed).toBe(false);
      if (!hubDownDecision.allowed) {
        expect(hubDownDecision.errorCode).toBe("env_isolation_policy_unverified");
      }

      // 3. Expired ephemeral computer -> env_dedicated_unavailable, NEVER fallback to default.
      await prisma.computer.update({
        where: { id: ephemeralComp.id },
        data: { expiresAt: new Date(Date.now() - 5_000) },
      });
      const expiredDecision = await router.resolve({ botId: botE.botId, desktopRequired: true });
      expect(expiredDecision.allowed).toBe(false);
      if (!expiredDecision.allowed) {
        expect(expiredDecision.errorCode).toBe("env_dedicated_unavailable");
      }
      const workerExpired = await resolveWorkerExecutionTarget(
        prisma,
        { botId: botE.botId, desktopRequired: true },
        { defaultComputerUrl: "http://127.0.0.1:8790" }
      );
      expect(workerExpired.allowed).toBe(false);
      if (!workerExpired.allowed) {
        expect(workerExpired.code).toBe("env_dedicated_unavailable");
      }

      // 4. Forbid unauthorized rebind via PATCH /api/bots/:id to lower-isolation default computer.
      const agentData = new AgentDataStore(prisma, {
        root: join(tempDir, "agent-data"),
        workspaceRoot: tempDir,
      });
      const botService = new BotService(
        prisma,
        {} as never,
        tempDir,
        async () => new Response("{}", { status: 200 }),
        agentData,
        undefined,
        undefined,
        router,
        clientPool
      );
      const mockApp = {
        prisma,
        updateBot: botService.update,
      };

      const rebindToDefault = await invokeRoute(
        conversationRoutes,
        makeContext(mockApp, "PATCH", `/api/bots/${botB.botId}`, {
          authenticatedUserId: "user_lisi",
          body: { assignedComputerId: defaultComp.id },
        })
      );
      expect(rebindToDefault.status).toBe(403);
      expect(rebindToDefault.body.error.code).toBe("env_isolation_policy_unverified");

      const downgradeRank = await invokeRoute(
        conversationRoutes,
        makeContext(mockApp, "PATCH", `/api/bots/${botB.botId}`, {
          authenticatedUserId: "user_lisi",
          body: { requiredIsolationRank: 0, environmentMode: "default_shared" },
        })
      );
      expect(downgradeRank.status).toBe(403);
      expect(downgradeRank.body.error.code).toBe("env_isolation_policy_unverified");

      const unbindDedicated = await invokeRoute(
        conversationRoutes,
        makeContext(mockApp, "PATCH", `/api/bots/${botB.botId}`, {
          authenticatedUserId: "user_lisi",
          body: { assignedComputerId: null },
        })
      );
      expect(unbindDedicated.status).toBe(403);
      expect(unbindDedicated.body.error.code).toBe("env_isolation_policy_unverified");

      // DB row must remain untouched and sanitized audit events must exist.
      const persistedBotB = await prisma.bot.findUniqueOrThrow({ where: { id: botB.botId } });
      expect(persistedBotB.assignedComputerId).toBe(dedicatedComp.id);
      expect(persistedBotB.requiredIsolationRank).toBe(2);
      expect(persistedBotB.environmentMode).toBe("dedicated_isolated");

      const rebindAudit = await prisma.event.findFirst({
        where: { topic: "env.bot_rebind_rejected", entityId: botB.botId },
      });
      expect(rebindAudit).not.toBeNull();
    } finally {
      await cleanExecutionTables(prisma);
      await prisma.$disconnect();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test("AC-3: enforces scoped HostMachine grants, immediate revocation, policy disablement, and browser egress anti-diffusion", async () => {
    setEnterpriseEnv("user_lisi", "ent_acme_01");
    const prisma = createPrismaClient(databaseUrl!);
    try {
      await cleanExecutionTables(prisma);
      const revokedMachines: string[] = [];
      const registry = new ComputerRegistry(prisma, { controlToken: CONTROL_TOKEN });
      const clientPool = new ComputerClientPool(prisma, registry, { controlToken: CONTROL_TOKEN });
      const hostMachineGrants = new HostMachineGrantService(prisma, {
        onRevoke: (machineId) => {
          revokedMachines.push(machineId);
        },
      });
      const router = new ExecutionEnvironmentRouter(prisma, registry, {
        clientPool,
        hostMachineAuthorizer: hostMachineGrants,
      });
      const lifecycle = new EnvironmentLifecycleCoordinator(prisma, registry, clientPool, {
        hostMachineGrants,
      });
      const machines = new MachineService(prisma, CONTROL_TOKEN, fetch, undefined, true);
      machines.setGrantGuard(hostMachineGrants);

      await registry.syncAllocations({
        allocationRevision: 3,
        enterpriseId: "ent_acme_01",
        ownerUserId: "user_lisi",
        allocations: buildStandardAllocations({ revision: 3 }),
      });
      const defaultComp = (await registry.getByHubAllocationId("alloc-lisi-default-1"))!;
      const dedicatedComp = (await registry.getByHubAllocationId("alloc-lisi-finance-dedicated-1"))!;
      const botA1 = await createBotFixture(prisma, {
        name: "Daily Bot A1",
        spaceType: "enterprise",
        environmentMode: "default_shared",
      });

      await prisma.hostMachine.createMany({
        data: [
          { machineId: "mac-lisi-1", label: "Lisi Mac-1", transport: "relay", enabled: true },
          { machineId: "mac-lisi-2", label: "Lisi Mac-2", transport: "relay", enabled: true },
        ],
      });

      // Create scoped grant via HTTP route for mac-lisi-1 task:task-1 with fs.read only.
      const createRes = await invokeRoute(
        executionEnvironmentRoutes,
        makeContext({ computerRegistry: registry, hostMachineGrants }, "POST", "/api/host-machine-grants", {
          authenticatedUserId: "user_lisi",
          body: {
            machineId: "mac-lisi-1",
            scopeType: "task",
            scopeId: "task-audit-1",
            allowedCapabilities: ["fs.read"],
            allowBrowserEgress: false,
            expiresAt: new Date(Date.now() + 30 * 60 * 1_000).toISOString(),
          },
        })
      );
      expect(createRes.status).toBe(201);
      const grantId = createRes.body.id as string;
      expect(grantId).toBeTruthy();

      // Exact match (machineId, scopeType, scopeId, capability) succeeds.
      const okAuth = await hostMachineGrants.assertAuthorized({
        machineId: "mac-lisi-1",
        ownerUserId: "user_lisi",
        scopeType: "task",
        scopeId: "task-audit-1",
        capability: "fs.read",
      });
      expect(okAuth.authorized).toBe(true);
      await expect(
        machines.assertRoutable("mac-lisi-1", {
          ownerUserId: "user_lisi",
          scopeType: "task",
          scopeId: "task-audit-1",
          capability: "fs.read",
        })
      ).resolves.toBeUndefined();

      const routerOk = await router.resolve({
        botId: botA1.botId,
        desktopRequired: true,
        hostMachineRequest: {
          machineId: "mac-lisi-1",
          ownerUserId: "user_lisi",
          scopeType: "task",
          scopeId: "task-audit-1",
          capability: "fs.read",
        },
      });
      expect(routerOk.allowed).toBe(true);

      // Out-of-scope capability, task, and other machine are immediately rejected.
      const wrongCap = await router.resolve({
        botId: botA1.botId,
        desktopRequired: true,
        hostMachineRequest: {
          machineId: "mac-lisi-1",
          ownerUserId: "user_lisi",
          scopeType: "task",
          scopeId: "task-audit-1",
          capability: "shell.exec",
        },
      });
      expect(wrongCap.allowed).toBe(false);
      if (!wrongCap.allowed) expect(wrongCap.errorCode).toBe("env_host_machine_unauthorized");

      const wrongScope = await router.resolve({
        botId: botA1.botId,
        desktopRequired: true,
        hostMachineRequest: {
          machineId: "mac-lisi-1",
          ownerUserId: "user_lisi",
          scopeType: "task",
          scopeId: "task-other-2",
          capability: "fs.read",
        },
      });
      expect(wrongScope.allowed).toBe(false);
      if (!wrongScope.allowed) expect(wrongScope.errorCode).toBe("env_host_machine_unauthorized");

      const wrongMachine = await router.resolve({
        botId: botA1.botId,
        desktopRequired: true,
        hostMachineRequest: {
          machineId: "mac-lisi-2",
          ownerUserId: "user_lisi",
          scopeType: "task",
          scopeId: "task-audit-1",
          capability: "fs.read",
        },
      });
      expect(wrongMachine.allowed).toBe(false);
      if (!wrongMachine.allowed) expect(wrongMachine.errorCode).toBe("env_host_machine_unauthorized");

      // Expired grant is immediately rejected.
      await hostMachineGrants.createGrant({
        machineId: "mac-lisi-2",
        ownerUserId: "user_lisi",
        scopeType: "bot",
        scopeId: botA1.botId,
        allowedCapabilities: ["fs.read"],
        expiresAt: new Date(Date.now() - 10_000),
      });
      await expect(
        hostMachineGrants.assertAuthorized({
          machineId: "mac-lisi-2",
          ownerUserId: "user_lisi",
          scopeType: "bot",
          scopeId: botA1.botId,
          capability: "fs.read",
        })
      ).rejects.toMatchObject({ code: "env_host_machine_unauthorized" });

      // Anti-diffusion: without allowBrowserEgress, mac-lisi-1 cannot be browser egress for default or dedicated.
      expect(await hostMachineGrants.canUseAsBrowserEgress("mac-lisi-1", defaultComp.id)).toBe(false);
      expect(await hostMachineGrants.canUseAsBrowserEgress("mac-lisi-1", dedicatedComp.id)).toBe(false);

      // Even WITH explicit allowBrowserEgress grant, high-isolation dedicated computer MUST NEVER use HostMachine egress.
      const egressGrant = await hostMachineGrants.createGrant({
        machineId: "mac-lisi-1",
        ownerUserId: "user_lisi",
        scopeType: "bot",
        scopeId: botA1.botId,
        allowedCapabilities: ["browser.egress"],
        allowBrowserEgress: true,
      });
      expect(await hostMachineGrants.canUseAsBrowserEgress("mac-lisi-1", dedicatedComp.id)).toBe(false);
      expect(await hostMachineGrants.canUseAsBrowserEgress("mac-lisi-1", defaultComp.id)).toBe(true);

      // Revoking grant via DELETE route immediately invalidates authorization and triggers disconnect hook.
      const revokeRes = await invokeRoute(
        executionEnvironmentRoutes,
        makeContext(
          { computerRegistry: registry, hostMachineGrants },
          "DELETE",
          `/api/host-machine-grants/${grantId}`,
          { authenticatedUserId: "user_lisi" }
        )
      );
      expect(revokeRes.status).toBe(200);
      expect(revokeRes.body.revokedAt).toBeTruthy();
      expect(revokedMachines).toContain("mac-lisi-1");
      await expect(
        hostMachineGrants.assertAuthorized({
          machineId: "mac-lisi-1",
          ownerUserId: "user_lisi",
          scopeType: "task",
          scopeId: "task-audit-1",
          capability: "fs.read",
        })
      ).rejects.toMatchObject({ code: "env_host_machine_unauthorized" });

      // Disabling enterprise host-machine policy immediately blocks egress and new grants.
      const internalDeps = {
        registry,
        clientPool,
        lifecycle,
        hostMachineGrants,
        authorizedInternal: (req: Request) =>
          req.headers.get("authorization") === `Bearer ${CONTROL_TOKEN}`,
      };
      const disablePolicy = await invokeInternalRoute(
        internalDeps,
        "PATCH",
        "/api/internal/execution-environments/host-machine-policy",
        { body: { allowHostMachine: false, actorUserId: "admin_1" } }
      );
      expect(disablePolicy.status).toBe(200);
      expect(disablePolicy.body.allowHostMachine).toBe(false);
      expect(await hostMachineGrants.canUseAsBrowserEgress("mac-lisi-1", defaultComp.id)).toBe(false);
      await expect(
        hostMachineGrants.assertAuthorized({
          machineId: "mac-lisi-1",
          ownerUserId: "user_lisi",
          scopeType: "bot",
          scopeId: botA1.botId,
          capability: "browser.egress",
        })
      ).rejects.toMatchObject({ code: "env_host_machine_unauthorized" });
      expect(egressGrant.id).toBeTruthy();
    } finally {
      await cleanExecutionTables(prisma);
      await prisma.$disconnect();
    }
  });

  test("AC-6: preserves personal single-computer OUTCOMEGO_COMPUTER_URL and 'global' network policy compatibility, and sanitizes roleSlots in enterprise template catalog", async () => {
    setPersonalEnv("http://127.0.0.1:9790");
    const prisma = createPrismaClient(databaseUrl!);
    try {
      await cleanExecutionTables(prisma);
      const registry = new ComputerRegistry(prisma, {
        defaultComputerUrl: "http://127.0.0.1:9790",
        controlToken: CONTROL_TOKEN,
      });
      const router = new ExecutionEnvironmentRouter(prisma, registry);
      const grants = new HostMachineGrantService(prisma);
      const networkPolicy = new ComputerNetworkPolicyService(prisma);

      const personalBot = await createBotFixture(prisma, {
        name: "Personal Helper",
        spaceType: "personal",
      });

      // Personal mode routes to DEFAULT_PERSONAL_COMPUTER_ID with OUTCOMEGO_COMPUTER_URL.
      const decision = await router.resolve({ botId: personalBot.botId, desktopRequired: true });
      expect(decision.allowed && decision.mode === "computer").toBe(true);
      if (decision.allowed && decision.mode === "computer") {
        expect(decision.computer.id).toBe(DEFAULT_PERSONAL_COMPUTER_ID);
        expect(decision.endpointUrl).toBe("http://127.0.0.1:9790");
        expect(decision.modelSource).toBe("personal");
        expect(decision.browserProfileMode).toBe("shared");
      }

      const workerDecision = await resolveWorkerExecutionTarget(
        prisma,
        { botId: personalBot.botId, desktopRequired: true },
        { defaultComputerUrl: "http://127.0.0.1:9790" }
      );
      expect(workerDecision.allowed).toBe(true);
      if (workerDecision.allowed) {
        expect(workerDecision.endpointUrl).toBe("http://127.0.0.1:9790");
        expect(workerDecision.targetContext).toBeNull();
      }

      // Personal mode keeps "global" ComputerNetworkPolicy behavior intact.
      const initialPolicy = await networkPolicy.view();
      expect(initialPolicy.policy.mode).toBe("lan");
      expect(initialPolicy.policy.revision).toBe(1);
      const updatedPolicy = await networkPolicy.update({
        expectedRevision: 1,
        mode: "allowlist",
        rules: [{ address: "10.10.0.10", port: "443", note: "Internal ERP" }],
      });
      expect(updatedPolicy.policy.mode).toBe("allowlist");
      expect(updatedPolicy.policy.revision).toBe(2);
      const globalRow = await prisma.computerNetworkPolicy.findUnique({ where: { id: "global" } });
      expect(globalRow?.revision).toBe(2);

      // Personal mode leaves HostMachine authorization and browser egress unrestricted.
      expect((await grants.assertAuthorized({ machineId: "any-mac", capability: "bridge" })).authorized).toBe(true);
      expect(await grants.canUseAsBrowserEgress("any-mac", DEFAULT_PERSONAL_COMPUTER_ID)).toBe(true);

      // Enterprise allocation sync is forbidden on personal instances.
      await expect(
        registry.syncAllocations({
          allocationRevision: 1,
          allocations: buildStandardAllocations({ revision: 1 }),
        })
      ).rejects.toMatchObject({ code: "env_enterprise_mode_required" });

      // Cross-client enhancement check: sanitizeCatalogItemForEmployee safely passes through sanitized roleSlots.
      setEnterpriseEnv("user_lisi", "ent_acme_01");
      const mockGateway: EnterpriseHubTemplateGateway = {
        submitForReview: async () => {
          throw new Error("not used");
        },
        listCatalog: async () => ({
          items: [
            {
              templateId: "tpl-workflow-q4",
              templateKind: "outcome_workflow",
              title: "Quarterly Close Workflow",
              summary: "Sanitized workflow template",
              latestVersion: "1.0.0",
              policyVersion: "3",
              status: "published",
              requiredPlugins: [{ pluginId: "erp", scopeHint: "read" }],
              roleSlots: [
                {
                  slotKey: "role_lead",
                  roleName: "Finance Lead",
                  requiredBotTemplateId: "tpl-bot-finance",
                  collaborationMode: "self",
                  // Extra disallowed fields must be stripped during sanitization:
                  ownerUserId: "user_secret_owner",
                  botId: "bot-secret-id",
                } as never,
                {
                  slotKey: "role_reviewer",
                  roleName: "Compliance Reviewer",
                  collaborationMode: "cross_employee_delegation",
                },
              ],
            },
          ],
          latestMandatoryPolicyVersion: "3",
          policyState: "active",
        }),
        instantiationCheck: async () => {
          throw new Error("not used");
        },
        preflightCheck: async () => {
          throw new Error("not used");
        },
        pullDirectives: async () => ({
          directives: [],
          latestMandatoryPolicyVersion: "3",
        }),
      };
      const templateService = new EnterpriseTemplateService({
        prisma,
        bots: {} as never,
        hubClient: mockGateway,
      });
      const catalog = await templateService.listCatalog({}, { userId: "user_lisi" });
      expect(catalog.items).toHaveLength(1);
      expect(catalog.items[0]!.roleSlots).toEqual([
        {
          slotKey: "role_lead",
          roleName: "Finance Lead",
          requiredBotTemplateId: "tpl-bot-finance",
          collaborationMode: "self",
        },
        {
          slotKey: "role_reviewer",
          roleName: "Compliance Reviewer",
          requiredBotTemplateId: null,
          collaborationMode: "cross_employee_delegation",
        },
      ]);
      expect(JSON.stringify(catalog.items[0])).not.toContain("user_secret_owner");
      expect(JSON.stringify(catalog.items[0])).not.toContain("bot-secret-id");
    } finally {
      await cleanExecutionTables(prisma);
      await prisma.$disconnect();
    }
  });
});
