import { afterEach, describe, expect, test } from "bun:test";
import type { EnvironmentAllocationDescriptor } from "@outcomego/contracts";
import { createPrismaClient } from "@outcomego/db";
import {
  dispatchComputerTurn,
  EnterpriseExecutionBlockedError,
} from "../../worker/src/runtime-dispatch";
import { errorResponse } from "../src/http";
import { internalExecutionEnvironmentRoutes } from "../src/routes/execution-environment";
import {
  BROWSER_PROFILE_MODE_HEADER,
  CONTROL_EPOCH_HEADER,
  ComputerClientPool,
  ComputerRegistry,
  EnvironmentLifecycleCoordinator,
  ExecutionEnvironmentRouter,
  HostMachineGrantService,
  sanitizeExecutionAuditPayload,
} from "../src/services/execution-environment";

const databaseUrl = process.env.OUTCOMEGO_TEST_DATABASE_URL;
const CONTROL_TOKEN = "test-drain-reclaim-control-token";

const ENV_KEYS = [
  "OUTCOMEGO_SERVER_KIND",
  "OUTCOMEGO_ENTERPRISE_ID",
  "OUTCOMEGO_ENTERPRISE_NAME",
  "OUTCOMEGO_HUB_URL",
  "OUTCOMEGO_INSTANCE_ID",
  "OUTCOMEGO_HUB_INSTANCE_TOKEN",
  "OUTCOMEGO_ENTERPRISE_OWNER_USER_ID",
  "OUTCOMEGO_COMPUTER_URL",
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
};

interface RecordedMockCall {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown> | null;
}

interface MockComputerControl {
  url: string;
  calls: RecordedMockCall[];
  setWipeBehavior: (mode: "ok" | "fail_500") => void;
  setOnDrain: (fn: ((call: RecordedMockCall) => Promise<void> | void) | null) => void;
  setPolicyRevision: (rev: number) => void;
  stop: () => void;
}

function startMockComputerServer(): MockComputerControl {
  const calls: RecordedMockCall[] = [];
  let wipeBehavior: "ok" | "fail_500" = "ok";
  let onDrain: ((call: RecordedMockCall) => Promise<void> | void) | null = null;
  let policyRevision = 2;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const headers: Record<string, string> = {};
      request.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      const text = await request.text();
      let body: Record<string, unknown> | null = null;
      if (text) {
        try {
          body = JSON.parse(text) as Record<string, unknown>;
        } catch {
          body = null;
        }
      }
      const recorded: RecordedMockCall = {
        method: request.method,
        path: url.pathname,
        headers,
        body,
      };
      calls.push(recorded);

      if (url.pathname === "/health/authenticated" && request.method === "GET") {
        return Response.json({
          status: "ready",
          inference: { ready: true, authenticated: true },
        });
      }

      if (url.pathname === "/v1/computer-network-policy" && request.method === "GET") {
        return Response.json({
          state: "applied",
          appliedRevision: policyRevision,
          modelEndpointCount: 1,
          error: null,
        });
      }

      if (url.pathname === "/v1/runtime/drain" && request.method === "POST") {
        if (onDrain) await onDrain(recorded);
        const epoch = typeof body?.controlTokenEpoch === "number" ? body.controlTokenEpoch : 1;
        return Response.json({
          status: "drained",
          controlTokenEpoch: epoch,
          cancelledRunIds: [],
          pendingVerificationRunIds: [],
          releasedScreenSessions: 1,
          drainedAt: new Date().toISOString(),
        });
      }

      if (url.pathname === "/v1/runtime/wipe-user-state" && request.method === "POST") {
        const epoch = typeof body?.controlTokenEpoch === "number" ? body.controlTokenEpoch : 1;
        if (wipeBehavior === "fail_500") {
          return Response.json(
            {
              wiped: false,
              controlTokenEpoch: epoch,
              clearedBotIds: [],
              clearedBrowserProfiles: false,
              error: "env_wipe_failed",
              failedSteps: ["browser_profile", "workspace_temp"],
            },
            { status: 500 }
          );
        }
        const botIds = Array.isArray(body?.botIds)
          ? body.botIds.filter((id): id is string => typeof id === "string")
          : [];
        return Response.json({
          wiped: true,
          controlTokenEpoch: epoch,
          clearedBotIds: botIds,
          clearedBrowserProfiles: true,
          error: null,
        });
      }

      return Response.json({ error: "not_found" }, { status: 404 });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    calls,
    setWipeBehavior(mode) {
      wipeBehavior = mode;
    },
    setOnDrain(fn) {
      onDrain = fn;
    },
    setPolicyRevision(rev) {
      policyRevision = rev;
    },
    stop() {
      server.stop(true);
    },
  };
}

const invokeInternalRoute = async (
  deps: Parameters<typeof internalExecutionEnvironmentRoutes>[2],
  method: string,
  path: string,
  options: { body?: unknown; headers?: Record<string, string> } = {}
) => {
  const headers = new Headers(options.headers);
  if (!headers.has("authorization")) {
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
    const response = await internalExecutionEnvironmentRoutes(
      request,
      new URL(request.url).pathname,
      deps
    );
    if (!response) throw new Error(`Internal route did not match ${method} ${path}`);
    return { status: response.status, body: await response.json() };
  } catch (error) {
    const response = errorResponse(error);
    return { status: response.status, body: await response.json() };
  }
};

async function cleanTables(prisma: ReturnType<typeof createPrismaClient>) {
  await prisma.runSideEffectRecord.deleteMany({});
  await prisma.botHandoverRecord.deleteMany({});
  await prisma.processSecret.deleteMany({});
  await prisma.hostMachineGrant.deleteMany({});
  await prisma.hostMachine.deleteMany({});
  await prisma.computerNetworkPolicyApproval.deleteMany({});
  await prisma.computerNetworkPolicy.deleteMany({});
  await prisma.routine.deleteMany({});
  await prisma.run.deleteMany({});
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
    assignedComputerId?: string | null;
    requiredIsolationTier?: string | null;
    requiredIsolationRank?: number;
    environmentMode?: "default_shared" | "dedicated_isolated" | "ephemeral_per_task" | "headless_only";
    enterpriseLifecycleStatus?: "active" | "frozen" | "handover_pending" | "transferred";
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
      enterpriseId: options.spaceType === "enterprise" ? "ent_acme_01" : null,
      ownerUserId: options.spaceType === "enterprise" ? (options.ownerUserId ?? "user_lisi") : null,
      ownershipEpoch: 1,
      enterpriseLifecycleStatus: options.enterpriseLifecycleStatus ?? "active",
      assignedComputerId: options.assignedComputerId ?? null,
      requiredIsolationTier: options.requiredIsolationTier ?? null,
      requiredIsolationRank: options.requiredIsolationRank ?? 0,
      environmentMode: options.environmentMode ?? "default_shared",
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

afterEach(() => {
  restoreEnv();
});

describe.skipIf(!databaseUrl)("017.5 drain-switch, freeze-preserve-reclaim & audit sanitization", () => {
  test("AC-4: drains old computer, pauses pending_verify runs without auto-replay, increments epoch & revokes old computer, rejects stale callbacks, replays idempotently, and blocks downgrade switches", async () => {
    setEnterpriseEnv("user_lisi", "ent_acme_01");
    const prisma = createPrismaClient(databaseUrl!);
    const mockC1 = startMockComputerServer();
    const mockC2 = startMockComputerServer();
    try {
      await cleanTables(prisma);
      const revokedVncBots: string[] = [];
      const registry = new ComputerRegistry(prisma, { controlToken: CONTROL_TOKEN });
      const clientPool = new ComputerClientPool(prisma, registry, { controlToken: CONTROL_TOKEN });
      const hostMachineGrants = new HostMachineGrantService(prisma);
      const router = new ExecutionEnvironmentRouter(prisma, registry, {
        clientPool,
        hostMachineAuthorizer: hostMachineGrants,
      });
      const lifecycle = new EnvironmentLifecycleCoordinator(prisma, registry, clientPool, {
        hostMachineGrants,
        revokeBotVnc: (botId) => revokedVncBots.push(botId),
      });
      const internalDeps = {
        registry,
        clientPool,
        lifecycle,
        hostMachineGrants,
        authorizedInternal: (req: Request) =>
          req.headers.get("authorization") === `Bearer ${CONTROL_TOKEN}`,
      };

      const allocations: EnvironmentAllocationDescriptor[] = [
        {
          hubAllocationId: "alloc-default-1",
          name: "Default Standard",
          role: "default",
          isolationTier: "standard",
          isolationRank: 0,
          lifecycleState: "ready",
          endpointUrl: "http://127.0.0.1:19999",
          viewerHost: "default.internal",
          controlTokenEpoch: 1,
          allocationRevision: 10,
          policyRevision: 2,
          browserProfileMode: "shared",
          expiresAt: null,
        },
        {
          hubAllocationId: "alloc-finance-c1",
          name: "Finance Dedicated C1",
          role: "dedicated",
          isolationTier: "finance_high",
          isolationRank: 2,
          lifecycleState: "ready",
          endpointUrl: mockC1.url,
          viewerHost: "c1.internal",
          controlTokenEpoch: 1,
          allocationRevision: 10,
          policyRevision: 2,
          browserProfileMode: "isolated",
          expiresAt: null,
        },
        {
          hubAllocationId: "alloc-finance-c2",
          name: "Finance Dedicated C2",
          role: "dedicated",
          isolationTier: "finance_high",
          isolationRank: 2,
          lifecycleState: "ready",
          endpointUrl: mockC2.url,
          viewerHost: "c2.internal",
          controlTokenEpoch: 1,
          allocationRevision: 10,
          policyRevision: 2,
          browserProfileMode: "isolated",
          expiresAt: null,
        },
      ];
      await registry.syncAllocations({
        allocationRevision: 10,
        enterpriseId: "ent_acme_01",
        ownerUserId: "user_lisi",
        allocations,
      });

      const defaultComp = (await registry.getByHubAllocationId("alloc-default-1"))!;
      const compC1 = (await registry.getByHubAllocationId("alloc-finance-c1"))!;
      const compC2 = (await registry.getByHubAllocationId("alloc-finance-c2"))!;

      const botB = await createBotFixture(prisma, {
        name: "Finance Bot B",
        spaceType: "enterprise",
        assignedComputerId: compC1.id,
        requiredIsolationTier: "finance_high",
        requiredIsolationRank: 2,
        environmentMode: "dedicated_isolated",
      });

      // Run T1: local report with no external side effects.
      const runT1 = await prisma.run.create({
        data: {
          botId: botB.botId,
          conversationId: botB.conversationId,
          userMessageId: crypto.randomUUID(),
          status: "running",
          targetComputerId: compC1.id,
          requiredIsolationRank: 2,
          externalSideEffectState: "none",
        },
      });
      // Run T2: outbound external email with pending_verify external side effect.
      const runT2 = await prisma.run.create({
        data: {
          botId: botB.botId,
          conversationId: botB.conversationId,
          userMessageId: crypto.randomUUID(),
          status: "running",
          targetComputerId: compC1.id,
          requiredIsolationRank: 2,
          externalSideEffectState: "pending_verify",
        },
      });
      await prisma.runSideEffectRecord.create({
        data: {
          actionId: `email-send-${crypto.randomUUID()}`,
          runId: runT2.id,
          botId: botB.botId,
          computerId: compC1.id,
          actionType: "send_email",
          classification: "external_side_effect",
          targetSummary: "audit-report",
          status: "pending",
        },
      });

      // Mid-drain invariant: while /v1/runtime/drain is in flight, C1 must already be `draining` and reject new tasks.
      const midDrain: { state: string | null; allowed: boolean | null; code: string | null } = {
        state: null,
        allowed: null,
        code: null,
      };
      mockC1.setOnDrain(async () => {
        const snap = await prisma.computer.findUniqueOrThrow({ where: { id: compC1.id } });
        midDrain.state = snap.lifecycleState;
        const routeCheck = await router.resolve({ botId: botB.botId, desktopRequired: true });
        midDrain.allowed = routeCheck.allowed;
        if (!routeCheck.allowed) midDrain.code = routeCheck.errorCode;
      });

      const drainPayload = {
        idempotencyKey: "drain-c1-to-c2-001",
        fromAllocationId: "alloc-finance-c1",
        toAllocationId: "alloc-finance-c2",
        reason: "scheduled_migration",
        actorUserId: "hub_admin",
      };
      const drainRes = await invokeInternalRoute(
        internalDeps,
        "POST",
        "/api/internal/execution-environments/drain-switch",
        { body: drainPayload }
      );
      expect(drainRes.status).toBe(200);
      expect(drainRes.body.status).toBe("drained");
      expect(drainRes.body.idempotentReplay).toBe(false);
      expect(drainRes.body.controlTokenEpoch).toBe(2);
      expect(drainRes.body.switchedToComputerId).toBe(compC2.id);
      expect(drainRes.body.reboundBotIds).toEqual([botB.botId]);
      expect(drainRes.body.switchBlockedReason).toBeNull();
      expect(drainRes.body.cancelledRunIds).toContain(runT1.id);
      expect(drainRes.body.pendingVerificationRunIds).toContain(runT2.id);
      expect(revokedVncBots).toContain(botB.botId);

      // Verify mid-drain C1 rejected new tasks.
      expect(midDrain.state).toBe("draining");
      expect(midDrain.allowed).toBe(false);
      expect(midDrain.code).toBe("env_dedicated_unavailable");

      // Verify real HTTP call + header passthrough to mock C1.
      const drainCalls = mockC1.calls.filter((c) => c.path === "/v1/runtime/drain");
      expect(drainCalls).toHaveLength(1);
      expect(drainCalls[0]!.headers["authorization"]).toBe(`Bearer ${CONTROL_TOKEN}`);
      expect(drainCalls[0]!.headers[CONTROL_EPOCH_HEADER]).toBe("1");
      expect(drainCalls[0]!.headers[BROWSER_PROFILE_MODE_HEADER]).toBe("isolated");
      expect(drainCalls[0]!.body?.mode).toBe("drain");

      // Verify Run T1 cancelled and Run T2 paused with pending_verify + autoReplayForbidden.
      const persistedT1 = await prisma.run.findUniqueOrThrow({ where: { id: runT1.id } });
      expect(persistedT1.status).toBe("cancelled");
      expect(persistedT1.pauseReasonCode).toBe("env_drained");

      const persistedT2 = await prisma.run.findUniqueOrThrow({ where: { id: runT2.id } });
      expect(persistedT2.status).toBe("interrupted");
      expect(persistedT2.externalSideEffectState).toBe("pending_verify");
      expect(persistedT2.pauseReasonCode).toBe("external_side_effect_pending_verify");
      expect((persistedT2.pauseSummary as Record<string, unknown>)?.autoReplayForbidden).toBe(true);

      // Even if someone flips T2 back to running and tries to dispatch on C2, Worker guard MUST refuse auto-replay!
      await prisma.run.update({
        where: { id: runT2.id },
        data: { status: "running", targetComputerId: compC2.id },
      });
      let dispatchSent = false;
      let blockedErr: unknown = null;
      try {
        await dispatchComputerTurn(prisma, runT2.id, async () => {
          dispatchSent = true;
          return new Response("{}", { status: 200 });
        });
      } catch (err) {
        blockedErr = err;
      }
      expect(dispatchSent).toBe(false);
      expect(blockedErr).toBeInstanceOf(EnterpriseExecutionBlockedError);
      expect((blockedErr as EnterpriseExecutionBlockedError).code).toBe("external_result_unknown");
      expect((blockedErr as EnterpriseExecutionBlockedError).needsVerification).toBe(true);

      // Verify C1 is revoked with epoch 2, and Bot B is atomically bound to C2.
      const updatedC1 = await prisma.computer.findUniqueOrThrow({ where: { id: compC1.id } });
      expect(updatedC1.lifecycleState).toBe("revoked");
      expect(updatedC1.controlTokenEpoch).toBe(2);

      const reboundBotB = await prisma.bot.findUniqueOrThrow({ where: { id: botB.botId } });
      expect(reboundBotB.assignedComputerId).toBe(compC2.id);
      expect(reboundBotB.directoryScope).toBe(`isolated:${compC2.id}:${botB.botId}`);

      const postSwitchDecision = await router.resolve({ botId: botB.botId, desktopRequired: true });
      expect(postSwitchDecision.allowed && postSwitchDecision.mode === "computer").toBe(true);
      if (postSwitchDecision.allowed && postSwitchDecision.mode === "computer") {
        expect(postSwitchDecision.computer.id).toBe(compC2.id);
      }

      // Late callback from old C1 carrying stale X-OutcomeGo-Control-Epoch is rejected with 409.
      const staleCallback = await invokeInternalRoute(
        internalDeps,
        "POST",
        "/api/internal/execution-environments/callback-verify",
        {
          headers: { [CONTROL_EPOCH_HEADER]: "1" },
          body: { computerId: compC1.id, actorUserId: "user_lisi" },
        }
      );
      expect(staleCallback.status).toBe(409);
      expect(staleCallback.body.error.code).toBe("env_control_token_epoch_stale");

      // Even current epoch callback on a revoked computer is rejected.
      const revokedCallback = await invokeInternalRoute(
        internalDeps,
        "POST",
        "/api/internal/execution-environments/callback-verify",
        {
          headers: { [CONTROL_EPOCH_HEADER]: "2" },
          body: { computerId: compC1.id, actorUserId: "user_lisi" },
        }
      );
      expect(revokedCallback.status).toBe(409);
      expect(revokedCallback.body.error.code).toBe("env_control_token_epoch_stale");

      // Valid callback on active C2 with matching epoch succeeds.
      const validC2Callback = await invokeInternalRoute(
        internalDeps,
        "POST",
        "/api/internal/execution-environments/callback-verify",
        {
          headers: { [CONTROL_EPOCH_HEADER]: "1" },
          body: { computerId: compC2.id, actorUserId: "user_lisi" },
        }
      );
      expect(validC2Callback.status).toBe(200);
      expect(validC2Callback.body.ok).toBe(true);

      // Idempotent replay does NOT re-call /v1/runtime/drain or increment epoch again.
      const replayRes = await invokeInternalRoute(
        internalDeps,
        "POST",
        "/api/internal/execution-environments/drain-switch",
        { body: drainPayload }
      );
      expect(replayRes.status).toBe(200);
      expect(replayRes.body.idempotentReplay).toBe(true);
      expect(replayRes.body.controlTokenEpoch).toBe(2);
      expect(mockC1.calls.filter((c) => c.path === "/v1/runtime/drain")).toHaveLength(1);
      expect((await prisma.computer.findUniqueOrThrow({ where: { id: compC1.id } })).controlTokenEpoch).toBe(2);

      // Switching C2 -> lower-isolation default computer MUST block the switch without downgrading Bot B.
      const downgradeSwitch = await invokeInternalRoute(
        internalDeps,
        "POST",
        "/api/internal/execution-environments/drain-switch",
        {
          body: {
            idempotencyKey: "drain-c2-to-default-blocked",
            fromAllocationId: "alloc-finance-c2",
            toComputerId: defaultComp.id,
            reason: "invalid_downgrade_attempt",
          },
        }
      );
      expect(downgradeSwitch.status).toBe(200);
      expect(downgradeSwitch.body.switchedToComputerId).toBeNull();
      expect(downgradeSwitch.body.reboundBotIds).toEqual([]);
      expect(downgradeSwitch.body.switchBlockedReason).toBe("env_isolation_policy_unverified");
      expect((await prisma.bot.findUniqueOrThrow({ where: { id: botB.botId } })).assignedComputerId).toBe(
        compC2.id
      );
    } finally {
      mockC1.stop();
      mockC2.stop();
      await cleanTables(prisma);
      await prisma.$disconnect();
    }
  });

  test("AC-5: enforces suspension freeze without ownership change, handover preservation gate, transferred bot skip, wipe failure guard, terminal reclaim, and sanitized audit trail", async () => {
    setEnterpriseEnv("user_lisi", "ent_acme_01");
    const prisma = createPrismaClient(databaseUrl!);
    const mockComp = startMockComputerServer();
    try {
      await cleanTables(prisma);
      const revokedMachines: string[] = [];
      const registry = new ComputerRegistry(prisma, { controlToken: CONTROL_TOKEN });
      const clientPool = new ComputerClientPool(prisma, registry, { controlToken: CONTROL_TOKEN });
      const hostMachineGrants = new HostMachineGrantService(prisma, {
        onRevoke: (machineId) => revokedMachines.push(machineId),
      });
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

      await registry.syncAllocations({
        allocationRevision: 1,
        enterpriseId: "ent_acme_01",
        ownerUserId: "user_lisi",
        allocations: [
          {
            hubAllocationId: "alloc-reclaim-c1",
            name: "Finance Dedicated C1",
            role: "dedicated",
            isolationTier: "finance_high",
            isolationRank: 2,
            lifecycleState: "ready",
            endpointUrl: mockComp.url,
            viewerHost: "reclaim-c1.internal",
            controlTokenEpoch: 1,
            allocationRevision: 1,
            policyRevision: 2,
            browserProfileMode: "isolated",
            expiresAt: null,
          },
        ],
      });
      const compC1 = (await registry.getByHubAllocationId("alloc-reclaim-c1"))!;

      // Active host machine grant that must be revoked upon suspension/freeze.
      await prisma.hostMachine.create({
        data: { machineId: "mac-lisi-1", label: "Lisi Mac", transport: "relay", enabled: true },
      });
      await hostMachineGrants.createGrant({
        machineId: "mac-lisi-1",
        ownerUserId: "user_lisi",
        scopeType: "bot",
        scopeId: "any-bot",
        allowedCapabilities: ["fs.read"],
      });

      // Bot A: already transferred to Wangwu — MUST be skipped and NEVER deleted.
      const botA = await createBotFixture(prisma, {
        name: "Handed Over Bot A",
        spaceType: "enterprise",
        ownerUserId: "user_wangwu",
        assignedComputerId: compC1.id,
        enterpriseLifecycleStatus: "transferred",
      });
      await prisma.processSecret.create({
        data: {
          ownerKey: `bot:${botA.botId}`,
          botId: botA.botId,
          name: "WANGWU_RETAINED_SECRET",
          value: "must-survive-reclaim",
        },
      });

      // Bot B: Lisi's active finance bot — unpreserved initially, with routine and local secret.
      const botB = await createBotFixture(prisma, {
        name: "Finance Bot B",
        spaceType: "enterprise",
        ownerUserId: "user_lisi",
        assignedComputerId: compC1.id,
        requiredIsolationTier: "finance_high",
        requiredIsolationRank: 2,
        environmentMode: "dedicated_isolated",
        enterpriseLifecycleStatus: "active",
      });
      const routineB = await prisma.routine.create({
        data: {
          botId: botB.botId,
          slug: "daily-reconcile",
          name: "Daily Reconcile",
          prompt: "Run daily check",
          scheduleText: "Every day at 9am",
          scheduleKind: "cron",
          cronExpression: "0 9 * * *",
          timezone: "Asia/Shanghai",
          enabled: true,
          targetComputerId: compC1.id,
        },
      });
      await prisma.processSecret.create({
        data: {
          ownerKey: `bot:${botB.botId}`,
          botId: botB.botId,
          name: "LISI_TEMP_SECRET",
          value: "must-be-wiped-on-reclaim",
        },
      });

      // Personal Bot P: must NEVER be affected by enterprise freeze/reclaim.
      const personalBot = await createBotFixture(prisma, {
        name: "Personal Private Bot",
        spaceType: "personal",
      });

      // Step 1: Temporary suspension freezes environments & bots WITHOUT altering ownerUserId / ownershipEpoch.
      const freezeRes = await invokeInternalRoute(
        internalDeps,
        "POST",
        "/api/internal/execution-environments/freeze-employee",
        { body: { ownerUserId: "user_lisi", reason: "temporary_suspension", actorUserId: "admin_1" } }
      );
      expect(freezeRes.status).toBe(200);
      expect(freezeRes.body.frozenComputerIds).toEqual([compC1.id]);
      expect(freezeRes.body.revokedHostMachineIds).toContain("mac-lisi-1");
      expect(freezeRes.body.pausedRoutineCount).toBe(1);
      expect(revokedMachines).toContain("mac-lisi-1");

      const frozenBotB = await prisma.bot.findUniqueOrThrow({ where: { id: botB.botId } });
      expect(frozenBotB.enterpriseLifecycleStatus).toBe("frozen");
      expect(frozenBotB.ownerUserId).toBe("user_lisi");
      expect(frozenBotB.ownershipEpoch).toBe(1);
      expect((await prisma.routine.findUniqueOrThrow({ where: { id: routineB.id } })).enabled).toBe(false);
      expect((await prisma.bot.findUniqueOrThrow({ where: { id: personalBot.botId } })).enterpriseLifecycleStatus).toBe(
        "active"
      );

      // Step 2: Reclaim attempt while Bot B is frozen and NOT yet preserved -> preservation_required, blocks wipe!
      const blockedReclaim = await invokeInternalRoute(
        internalDeps,
        "POST",
        "/api/internal/execution-environments/freeze-reclaim",
        {
          body: {
            idempotencyKey: "reclaim-step-1-blocked",
            allocationId: "alloc-reclaim-c1",
            ownerUserId: "user_lisi",
            reason: "offboarding",
          },
        }
      );
      expect(blockedReclaim.status).toBe(200);
      expect(blockedReclaim.body.status).toBe("preservation_required");
      expect(blockedReclaim.body.blockingBotIds).toEqual([botB.botId]);
      expect(blockedReclaim.body.skippedTransferredBotIds).toEqual([botA.botId]);
      expect(mockComp.calls.filter((c) => c.path === "/v1/runtime/wipe-user-state")).toHaveLength(0);
      expect((await prisma.computer.findUniqueOrThrow({ where: { id: compC1.id } })).lifecycleState).toBe(
        "frozen"
      );

      // Step 3: Record handover preservation for Bot B, but simulate Computer wipe failure (HTTP 500 env_wipe_failed).
      await prisma.botHandoverRecord.create({
        data: {
          handoverId: crypto.randomUUID(),
          botId: botB.botId,
          enterpriseId: "ent_acme_01",
          direction: "export",
          sourceOwnerUserId: "user_lisi",
          targetOwnerUserId: "user_wangwu",
          sourceEpoch: 1,
          targetEpoch: 2,
          status: "preserved",
        },
      });
      mockComp.setWipeBehavior("fail_500");

      const failedWipe = await invokeInternalRoute(
        internalDeps,
        "POST",
        "/api/internal/execution-environments/freeze-reclaim",
        {
          body: {
            idempotencyKey: "reclaim-step-2-wipe-fail",
            allocationId: "alloc-reclaim-c1",
            ownerUserId: "user_lisi",
            reason: "offboarding",
          },
        }
      );
      expect(failedWipe.status).toBe(200);
      expect(failedWipe.body.status).toBe("wipe_failed");
      expect(failedWipe.body.lifecycleState).toBe("revoked");
      expect(failedWipe.body.failedSteps).toEqual(["browser_profile", "workspace_temp"]);
      expect(failedWipe.body.skippedTransferredBotIds).toEqual([botA.botId]);

      // CRITICAL INVARIANT: Computer stays `revoked` and MUST NOT be marked `reclaimed` on wipe failure!
      const afterFailedWipe = await prisma.computer.findUniqueOrThrow({ where: { id: compC1.id } });
      expect(afterFailedWipe.lifecycleState).toBe("revoked");

      // Verify wipe request targeted ONLY non-transferred Bot B (never transferred Bot A), with incremented epoch header.
      const wipeCalls1 = mockComp.calls.filter((c) => c.path === "/v1/runtime/wipe-user-state");
      expect(wipeCalls1).toHaveLength(1);
      expect(wipeCalls1[0]!.headers[CONTROL_EPOCH_HEADER]).toBe(String(failedWipe.body.controlTokenEpoch));
      expect(wipeCalls1[0]!.body?.mode).toBe("wipe_all");
      expect(wipeCalls1[0]!.body?.botIds).toEqual([botB.botId]);

      // Transferred Bot A's secret is strictly preserved; Lisi's Bot B secret is wiped.
      expect(
        await prisma.processSecret.findUnique({
          where: { ownerKey_name: { ownerKey: `bot:${botA.botId}`, name: "WANGWU_RETAINED_SECRET" } },
        })
      ).not.toBeNull();
      expect(
        await prisma.processSecret.findUnique({
          where: { ownerKey_name: { ownerKey: `bot:${botB.botId}`, name: "LISI_TEMP_SECRET" } },
        })
      ).toBeNull();

      // Step 4: Wipe now succeeds (HTTP 200) -> transitions to terminal `reclaimed` and returns `reclaim_ready`.
      mockComp.setWipeBehavior("ok");
      const reclaimedRes = await invokeInternalRoute(
        internalDeps,
        "POST",
        "/api/internal/execution-environments/freeze-reclaim",
        {
          body: {
            idempotencyKey: "reclaim-step-3-success",
            allocationId: "alloc-reclaim-c1",
            ownerUserId: "user_lisi",
            reason: "offboarding",
          },
        }
      );
      expect(reclaimedRes.status).toBe(200);
      expect(reclaimedRes.body.status).toBe("reclaim_ready");
      expect(reclaimedRes.body.lifecycleState).toBe("reclaimed");
      expect(reclaimedRes.body.blockingBotIds).toEqual([]);
      expect(reclaimedRes.body.skippedTransferredBotIds).toEqual([botA.botId]);
      expect((await prisma.computer.findUniqueOrThrow({ where: { id: compC1.id } })).lifecycleState).toBe(
        "reclaimed"
      );

      // Idempotent replay returns cached reclaim_ready without re-invoking wipe-user-state.
      const replayReclaim = await invokeInternalRoute(
        internalDeps,
        "POST",
        "/api/internal/execution-environments/freeze-reclaim",
        {
          body: {
            idempotencyKey: "reclaim-step-3-success",
            allocationId: "alloc-reclaim-c1",
            ownerUserId: "user_lisi",
            reason: "offboarding",
          },
        }
      );
      expect(replayReclaim.status).toBe(200);
      expect(replayReclaim.body.idempotentReplay).toBe(true);
      expect(mockComp.calls.filter((c) => c.path === "/v1/runtime/wipe-user-state")).toHaveLength(2);

      // Personal Bot P and Transferred Bot A remain untouched.
      expect((await prisma.bot.findUniqueOrThrow({ where: { id: personalBot.botId } })).status).toBe("active");
      expect(
        (await prisma.bot.findUniqueOrThrow({ where: { id: botA.botId } })).enterpriseLifecycleStatus
      ).toBe("transferred");

      // Audit events contain required operational metadata and ZERO sensitive keys/values.
      const envEvents = await prisma.event.findMany({
        where: { topic: { startsWith: "env." } },
        orderBy: { sequence: "asc" },
      });
      const topics = envEvents.map((e) => e.topic);
      expect(topics).toContain("env.employee_frozen");
      expect(topics).toContain("env.reclaim_blocked_preservation_required");
      expect(topics).toContain("env.reclaim_wipe_failed");
      expect(topics).toContain("env.reclaimed");

      const forbiddenKeys = [
        "endpointUrl",
        "viewerHost",
        "password",
        "secret",
        "token",
        "cookie",
        "cookies",
        "messageText",
        "privateMemory",
        "prompt",
        "authorization",
      ];
      for (const evt of envEvents) {
        const rawJson = JSON.stringify(evt.payload);
        expect(rawJson).not.toContain(mockComp.url);
        expect(rawJson).not.toContain("reclaim-c1.internal");
        expect(rawJson).not.toContain(CONTROL_TOKEN);
        expect(rawJson).not.toContain("must-be-wiped-on-reclaim");
        expect(rawJson).not.toContain("must-survive-reclaim");
        for (const key of forbiddenKeys) {
          expect(rawJson).not.toContain(`"${key}"`);
        }
      }
    } finally {
      mockComp.stop();
      await cleanTables(prisma);
      await prisma.$disconnect();
    }
  });

  test("AC-6: isolates per-computer health probes across healthy and unreachable runtimes and recursively sanitizes execution audit payloads", async () => {
    setEnterpriseEnv("user_lisi", "ent_acme_01");
    const prisma = createPrismaClient(databaseUrl!);
    const healthyMock = startMockComputerServer();
    healthyMock.setPolicyRevision(3);
    try {
      await cleanTables(prisma);
      const registry = new ComputerRegistry(prisma, { controlToken: CONTROL_TOKEN });
      await registry.syncAllocations({
        allocationRevision: 1,
        enterpriseId: "ent_acme_01",
        ownerUserId: "user_lisi",
        allocations: [
          {
            hubAllocationId: "alloc-healthy-1",
            name: "Healthy PC",
            role: "default",
            isolationTier: "standard",
            isolationRank: 0,
            lifecycleState: "ready",
            endpointUrl: healthyMock.url,
            viewerHost: "healthy.internal",
            controlTokenEpoch: 4,
            allocationRevision: 1,
            policyRevision: 3,
            browserProfileMode: "shared",
            expiresAt: null,
          },
          {
            hubAllocationId: "alloc-down-1",
            name: "Down Dedicated PC",
            role: "dedicated",
            isolationTier: "finance_high",
            isolationRank: 2,
            lifecycleState: "ready",
            endpointUrl: "http://127.0.0.1:1",
            viewerHost: "down.internal",
            controlTokenEpoch: 2,
            allocationRevision: 1,
            policyRevision: 3,
            browserProfileMode: "isolated",
            expiresAt: null,
          },
        ],
      });

      const probes = await registry.probeAllActive({ timeoutMs: 800, checkPolicy: true });
      expect(probes).toHaveLength(2);
      const healthyComp = (await registry.getByHubAllocationId("alloc-healthy-1"))!;
      const downComp = (await registry.getByHubAllocationId("alloc-down-1"))!;

      const healthyProbe = probes.find((p) => p.computerId === healthyComp.id)!;
      const downProbe = probes.find((p) => p.computerId === downComp.id)!;

      expect(healthyProbe.healthy).toBe(true);
      expect(healthyProbe.lifecycleState).toBe("ready");
      expect(healthyProbe.appliedPolicyRevision).toBe(3);
      expect(healthyProbe.policyState).toBe("applied");

      expect(downProbe.healthy).toBe(false);
      expect(downProbe.lifecycleState).toBe("degraded");
      expect(downProbe.status).toBe("degraded");

      // Verify X-OutcomeGo-Control-Epoch header was forwarded to healthy mock.
      const healthCall = healthyMock.calls.find((c) => c.path === "/health/authenticated");
      expect(healthCall?.headers[CONTROL_EPOCH_HEADER]).toBe("4");

      // Verify recursive audit sanitization strips sensitive fields cleanly.
      const cleaned = sanitizeExecutionAuditPayload({
        computerId: healthyComp.id,
        isolationTier: "finance_high",
        reasonCode: "reclaim_ready",
        endpointUrl: "http://internal:8790",
        viewerHost: "internal-vnc",
        cookie: "SID=abc",
        token: "secret-jwt",
        messageText: "Private chat content",
        nested: {
          keep: "ok",
          prompt: "System prompt secret",
          password: "pw",
          privateMemory: "secret note",
        },
      });
      expect(cleaned).toEqual({
        computerId: healthyComp.id,
        isolationTier: "finance_high",
        reasonCode: "reclaim_ready",
        nested: { keep: "ok" },
      });
    } finally {
      healthyMock.stop();
      await cleanTables(prisma);
      await prisma.$disconnect();
    }
  });
});
