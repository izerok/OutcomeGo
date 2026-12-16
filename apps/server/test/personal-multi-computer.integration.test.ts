import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { ApiError } from "@outcomego/contracts";
import { createPrismaClient, type PrismaClient } from "@outcomego/db";
import {
  ComputerClientPool,
  ComputerRegistry,
  ExecutionEnvironmentRouter,
} from "../src/services/execution-environment";
import { resolveWorkerExecutionTarget } from "../../worker/src/execution-environment";

const DATABASE_URL = process.env.DATABASE_URL ?? process.env.OUTCOMEGO_TEST_DATABASE_URL;

describe.skipIf(!DATABASE_URL)("017.5.1 Personal multi-computer CRUD, routing & enterprise guard (AC-1 & AC-2)", () => {
  let prisma: PrismaClient;

  beforeAll(async () => {
    prisma = createPrismaClient(DATABASE_URL);
    await prisma.$connect();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.bot.deleteMany({});
    await prisma.computer.deleteMany({});
  });

  const personalEnv = () => ({
    ...process.env,
    OUTCOMEGO_SERVER_KIND: "personal",
    OUTCOMEGO_DEPLOYMENT_MODE: "personal",
  });

  const enterpriseEnv = () => ({
    ...process.env,
    OUTCOMEGO_SERVER_KIND: "enterprise_employee_instance",
    OUTCOMEGO_DEPLOYMENT_MODE: "enterprise",
    OUTCOMEGO_ENTERPRISE_ID: "ent-test-01751",
    OUTCOMEGO_ENTERPRISE_OWNER_USER_ID: "user-emp-1",
    OUTCOMEGO_HUB_URL: "http://127.0.0.1:4810",
  });

  test("AC-1: personal CRUD, token redaction, connectivity probe, safe delete & enterprise 403", async () => {
    const seenAuthHeaders: string[] = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      seenAuthHeaders.push(headers.get("authorization") ?? "");
      if (url.startsWith("http://10.0.0.22:8790/health/authenticated")) {
        if (headers.get("authorization") !== "Bearer dev-secret-token-1") {
          return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
        }
        return new Response(
          JSON.stringify({
            status: "ready",
            version: "0.2.0-dev",
            inference: { ready: true, authenticated: true },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ status: "ready" }), { status: 200 });
    }) as typeof fetch;

    const registry = new ComputerRegistry(prisma, {
      defaultComputerUrl: "http://127.0.0.1:8790",
      controlToken: "default-local-token",
      fetcher: mockFetch,
      env: personalEnv,
    });

    // 1. Default computer auto-seeded and never exposes plaintext controlToken.
    const initial = await registry.listPublicComputers();
    expect(initial).toHaveLength(1);
    expect(initial[0]!.isDefault).toBe(true);
    expect(initial[0]!.endpointUrl).toBe("http://127.0.0.1:8790");
    expect(JSON.stringify(initial)).not.toContain("default-local-token");

    // 2. Add second personal computer ("dev-box") with custom controlToken.
    const devBox = await registry.createPersonalComputer({
      displayName: "dev-box",
      endpointUrl: "http://10.0.0.22:8790/",
      controlToken: "dev-secret-token-1",
      browserProfileMode: "isolated",
      notes: "Workstation for coding bots",
    });
    expect(devBox.name).toBe("dev-box");
    expect(devBox.endpointUrl).toBe("http://10.0.0.22:8790");
    expect(devBox.isDefault).toBe(false);
    expect(devBox.browserProfileMode).toBe("isolated");
    expect(devBox.hasControlToken).toBe(true);
    expect(JSON.stringify(devBox)).not.toContain("dev-secret-token-1");

    // Duplicate name or endpoint rejected with 409.
    await expect(
      registry.createPersonalComputer({
        displayName: "dev-box",
        endpointUrl: "http://10.0.0.23:8790",
      })
    ).rejects.toMatchObject({ status: 409, code: "computer_name_conflict" });
    await expect(
      registry.createPersonalComputer({
        displayName: "dev-box-2",
        endpointUrl: "http://10.0.0.22:8790",
      })
    ).rejects.toMatchObject({ status: 409, code: "computer_endpoint_conflict" });

    // 3. Probe connectivity verifies custom controlToken and updates health state.
    const probe = await registry.testPersonalComputer(devBox.id);
    expect(probe.healthy).toBe(true);
    expect(probe.reachable).toBe(true);
    expect(probe.tokenValid).toBe(true);
    expect(probe.version).toBe("0.2.0-dev");
    expect(seenAuthHeaders).toContain("Bearer dev-secret-token-1");

    // 4. PATCH leaving controlToken blank keeps existing token.
    const updatedDev = await registry.updatePersonalComputer(devBox.id, {
      displayName: "dev-box-pro",
      controlToken: "",
    });
    expect(updatedDev.name).toBe("dev-box-pro");
    expect(JSON.stringify(updatedDev)).not.toContain("dev-secret-token-1");
    const probeAfterPatch = await registry.testPersonalComputer(devBox.id);
    expect(probeAfterPatch.healthy).toBe(true);
    expect(probeAfterPatch.tokenValid).toBe(true);

    // 5. Bind Bot-B to dev-box and verify delete conflict + reassignToDefault.
    const botB = await prisma.bot.create({
      data: {
        name: "Bot-B",
        defaultDirectory: "/workspace/bot-b",
        assignedComputerId: devBox.id,
      },
    });
    const listWithCounts = await registry.listPublicComputers();
    expect(listWithCounts.find((c) => c.id === devBox.id)?.boundBotCount).toBe(1);

    // Direct delete blocked with 409 + boundBots payload.
    try {
      await registry.deletePersonalComputer(devBox.id, { reassignToDefault: false });
      throw new Error("Expected delete to fail with 409");
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      const apiErr = err as ApiError;
      expect(apiErr.status).toBe(409);
      expect(apiErr.code).toBe("computer_in_use");
      expect((apiErr.details as { boundBots: Array<{ id: string; name: string }> }).boundBots).toEqual([
        { id: botB.id, name: "Bot-B" },
      ]);
    }

    // Cannot delete default computer.
    await expect(registry.deletePersonalComputer(initial[0]!.id)).rejects.toMatchObject({
      status: 409,
      code: "cannot_delete_default_computer",
    });

    // Confirm delete with reassignToDefault=true unbinds Bot-B cleanly and removes dev-box.
    const deleted = await registry.deletePersonalComputer(devBox.id, { reassignToDefault: true });
    expect(deleted).toEqual({ deleted: true, computerId: devBox.id, reassignedBotCount: 1 });
    const reloadedBotB = await prisma.bot.findUniqueOrThrow({ where: { id: botB.id } });
    expect(reloadedBotB.assignedComputerId).toBeNull();

    // 6. Enterprise mode strictly forbids personal write operations with 403.
    const enterpriseRegistry = new ComputerRegistry(prisma, {
      defaultComputerUrl: "http://127.0.0.1:8790",
      env: enterpriseEnv,
    });
    await expect(
      enterpriseRegistry.createPersonalComputer({
        displayName: "blocked",
        endpointUrl: "http://10.0.0.99:8790",
      })
    ).rejects.toMatchObject({ status: 403, code: "enterprise_managed_read_only" });
    await expect(
      enterpriseRegistry.updatePersonalComputer(initial[0]!.id, { displayName: "x" })
    ).rejects.toMatchObject({ status: 403, code: "enterprise_managed_read_only" });
    await expect(
      enterpriseRegistry.testPersonalComputer(initial[0]!.id)
    ).rejects.toMatchObject({ status: 403, code: "enterprise_managed_read_only" });
    await expect(
      enterpriseRegistry.deletePersonalComputer(initial[0]!.id)
    ).rejects.toMatchObject({ status: 403, code: "enterprise_managed_read_only" });
  });

  test("AC-2: personal bots route to distinct computers and bound offline computer fails closed without silent fallback", async () => {
    const dispatchedRequests: Array<{ url: string; auth: string | null; profile: string | null }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      dispatchedRequests.push({
        url: typeof input === "string" ? input : input.toString(),
        auth: headers.get("authorization"),
        profile: headers.get("x-outcomego-browser-profile-mode"),
      });
      return new Response(JSON.stringify({ status: "ready" }), { status: 200 });
    }) as typeof fetch;

    const registry = new ComputerRegistry(prisma, {
      defaultComputerUrl: "http://127.0.0.1:8790",
      controlToken: "token-default-A",
      fetcher: mockFetch,
      env: personalEnv,
    });
    const clientPool = new ComputerClientPool(prisma, registry, {
      controlToken: "token-default-A",
      fetcher: mockFetch,
      env: personalEnv,
    });
    const router = new ExecutionEnvironmentRouter(prisma, registry, {
      clientPool,
      env: personalEnv,
    });

    const defaultComp = await registry.ensurePersonalDefaultComputer();
    const devBox = await registry.createPersonalComputer({
      displayName: "Dev-Machine-B",
      endpointUrl: "http://10.0.0.30:8790",
      controlToken: "token-dev-B",
      browserProfileMode: "isolated",
    });
    await prisma.computer.update({
      where: { id: devBox.id },
      data: { status: "ready", lifecycleState: "ready", lastSeenAt: new Date() },
    });

    const botA = await prisma.bot.create({
      data: { name: "Bot-A", defaultDirectory: "/workspace/a", assignedComputerId: null },
    });
    const botB = await prisma.bot.create({
      data: { name: "Bot-B", defaultDirectory: "/workspace/b", assignedComputerId: devBox.id },
    });

    // Server router routes Bot-A -> Default A, Bot-B -> Dev-Machine-B.
    const routeA = await router.resolve({ botId: botA.id, requiresTools: true });
    expect(routeA.allowed).toBe(true);
    if (routeA.allowed && routeA.mode === "computer") {
      expect(routeA.computer.id).toBe(defaultComp.id);
      expect(routeA.endpointUrl).toBe("http://127.0.0.1:8790");
    }

    const routeB = await router.resolve({ botId: botB.id, requiresTools: true });
    expect(routeB.allowed).toBe(true);
    if (routeB.allowed && routeB.mode === "computer") {
      expect(routeB.computer.id).toBe(devBox.id);
      expect(routeB.endpointUrl).toBe("http://10.0.0.30:8790");
      expect(routeB.browserProfileMode).toBe("isolated");
    }

    // ClientPool sends per-computer token & profile headers.
    await clientPool.fetchForBot(botA.id, "/v1/screens/check");
    await clientPool.fetchForBot(botB.id, "/v1/screens/check");
    expect(dispatchedRequests[0]).toEqual({
      url: "http://127.0.0.1:8790/v1/screens/check",
      auth: "Bearer token-default-A",
      profile: "shared",
    });
    expect(dispatchedRequests[1]).toEqual({
      url: "http://10.0.0.30:8790/v1/screens/check",
      auth: "Bearer token-dev-B",
      profile: "isolated",
    });

    // Worker target resolution routes Bot-B to Dev-Machine-B with its controlToken.
    const workerTargetB = await resolveWorkerExecutionTarget(
      prisma,
      { botId: botB.id },
      { defaultComputerUrl: "http://127.0.0.1:8790", env: personalEnv() }
    );
    expect(workerTargetB.allowed).toBe(true);
    if (workerTargetB.allowed) {
      expect(workerTargetB.endpointUrl).toBe("http://10.0.0.30:8790");
      expect(workerTargetB.controlToken).toBe("token-dev-B");
      expect(workerTargetB.targetContext?.browserProfileMode).toBe("isolated");
    }

    // Mark Dev-Machine-B offline (degraded) -> Bot-B MUST fail closed naming Dev-Machine-B, NEVER fall back to A.
    await prisma.computer.update({
      where: { id: devBox.id },
      data: { status: "degraded", lifecycleState: "degraded" },
    });

    const offlineRouteB = await router.resolve({ botId: botB.id, requiresTools: true });
    expect(offlineRouteB.allowed).toBe(false);
    if (!offlineRouteB.allowed) {
      expect(offlineRouteB.errorCode).toBe("assigned_computer_unavailable");
      expect(offlineRouteB.message).toContain("Dev-Machine-B");
    }

    const offlineWorkerB = await resolveWorkerExecutionTarget(
      prisma,
      { botId: botB.id },
      { defaultComputerUrl: "http://127.0.0.1:8790", env: personalEnv() }
    );
    expect(offlineWorkerB.allowed).toBe(false);
    if (!offlineWorkerB.allowed) {
      expect(offlineWorkerB.code).toBe("assigned_computer_unavailable");
      expect(offlineWorkerB.message).toContain("Dev-Machine-B");
    }
  });
});
