import { afterEach, describe, expect, test } from "bun:test";
import {
  WORKER_BROWSER_PROFILE_MODE_HEADER,
  WORKER_CONTROL_EPOCH_HEADER,
  WORKER_DIRECTORY_SCOPE_HEADER,
} from "../src/execution-environment";
import { defaultEnterpriseExecutionGuard } from "../src/runtime-dispatch";
import { WakeWorker } from "../src/worker";

const ENV_KEYS = [
  "OUTCOMEGO_SERVER_KIND",
  "OUTCOMEGO_ENTERPRISE_ID",
  "OUTCOMEGO_HUB_URL",
  "OUTCOMEGO_INSTANCE_ID",
  "OUTCOMEGO_HUB_INSTANCE_TOKEN",
  "OUTCOMEGO_ENTERPRISE_OWNER_USER_ID",
] as const;

const savedEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) savedEnv[key] = process.env[key];

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

interface RecordedTurnRequest {
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

const createMockComputer = () => {
  const requests: RecordedTurnRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/v1/context-sessions/ctx-1") {
        return Response.json({
          type: "context.state",
          contextSessionId: "ctx-1",
          epoch: 0,
          archives: [],
        });
      }
      if (url.pathname === "/v1/task-capabilities") {
        return Response.json({ desktopAvailable: true, boxAvailable: true });
      }
      if (url.pathname === "/v1/turns") {
        const body = (await request.json()) as Record<string, unknown>;
        const headers: Record<string, string> = {};
        request.headers.forEach((value, key) => {
          headers[key.toLowerCase()] = value;
        });
        requests.push({ path: url.pathname, headers, body });
        return new Response(
          `${JSON.stringify({
            type: "turn.completed",
            turnId: "turn-1",
            status: "completed",
            text: "ok",
          })}\n`
        );
      }
      return new Response("not found", { status: 404 });
    },
  });
  return { server, requests };
};

describe("Spec 017.5 · P0-1 Worker multi-computer turn dispatch", () => {
  test("dispatches dedicated enterprise bot turns to dedicated endpointUrl with isolation headers and targetComputerContext", async () => {
    process.env.OUTCOMEGO_SERVER_KIND = "enterprise_employee_instance";
    process.env.OUTCOMEGO_ENTERPRISE_ID = "ent-acme";
    process.env.OUTCOMEGO_HUB_URL = "https://hub.acme.example";
    process.env.OUTCOMEGO_INSTANCE_ID = "inst-alice";
    process.env.OUTCOMEGO_HUB_INSTANCE_TOKEN = "hub-token";
    process.env.OUTCOMEGO_ENTERPRISE_OWNER_USER_ID = "user-alice";

    const defaultComputer = createMockComputer();
    const dedicatedComputer = createMockComputer();
    const settled: string[] = [];
    const failures: unknown[] = [];

    try {
      const dedicatedComputerRow = {
        id: "comp-dedicated-finance",
        hubAllocationId: "alloc-ded-1",
        role: "dedicated",
        isolationTier: "dedicated",
        isolationRank: 2,
        browserProfileMode: "isolated",
        controlTokenEpoch: 7,
        endpointUrl: dedicatedComputer.server.url.origin,
        lifecycleState: "ready",
        status: "ready",
        policyRevision: 3,
        allocationRevision: 2,
        expiresAt: null,
        lastSeenAt: new Date(),
        updatedAt: new Date(),
        createdAt: new Date(),
        capabilities: { appliedPolicyRevision: 3, expectedPolicyRevision: 3 },
      };

      const botRow = {
        id: "bot-finance-1",
        spaceType: "enterprise",
        enterpriseId: "ent-acme",
        ownerUserId: "user-alice",
        ownershipEpoch: 4,
        enterpriseLifecycleStatus: "active",
        status: "active",
        assignedComputerId: dedicatedComputerRow.id,
        requiredIsolationRank: 2,
        environmentMode: "dedicated_isolated",
        directoryScope: "isolated:finance:bot-finance-1",
        runtimeEngine: "pi",
        runtimeAdapterId: null,
        inferenceProvider: null,
        inferenceModel: null,
        inferenceReasoning: null,
        imageGenerationEnabled: false,
      };

      const worker = Object.create(WakeWorker.prototype) as any;
      worker.computerUrl = defaultComputer.server.url.origin;
      worker.controlToken = "ctrl-token-secret";
      worker.enterpriseExecutionGuard = defaultEnterpriseExecutionGuard;
      worker.hubFetch = async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/api/v1/models/authorize-invocation")) {
          return Response.json({
            allowed: true,
            decision: "allow",
            reasonCode: "OK",
            invocationId: "inv-1",
            capabilitySlot: "chat",
            executionLeaseId: "lease_short_1",
            gatewayUrl: "https://hub.acme.example/api/v1/models/gateway",
          });
        }
        return Response.json({ enterpriseId: "ent-acme", capabilities: {}, acpAllowed: false });
      };
      worker.prisma = {
        $executeRaw: async () => 0,
        $queryRaw: async () => [{ live: true }],
        $transaction: async (body: (tx: unknown) => Promise<unknown>) => body(worker.prisma),
        pluginInstallation: { findMany: async () => [] },
        pluginConnection: { findMany: async () => [] },
        run: {
          update: async () => ({}),
          updateMany: async () => ({ count: 1 }),
          findUnique: async () => ({
            status: "running",
            botId: botRow.id,
            outcomeId: null,
            outcomeWorkItemId: null,
            externalSideEffectState: "none",
            targetComputerId: dedicatedComputerRow.id,
            requiredIsolationRank: 2,
            desktopRequired: false,
          }),
        },
        inboxEvent: {
          findUnique: async () => ({
            attempts: 1,
            runId: "run-1",
            botId: botRow.id,
            status: "processing",
          }),
          findMany: async () => [],
        },
        botRunLease: {
          findUnique: async () => ({ ownerId: "owner-1" }),
          updateMany: async () => ({ count: 1 }),
        },
        subagent: { findUnique: async () => null },
        bot: { findUnique: async () => botRow },
        computer: {
          count: async () => 1,
          findUnique: async ({ where }: { where: { id: string } }) =>
            where.id === dedicatedComputerRow.id ? dedicatedComputerRow : null,
          findFirst: async () => null,
        },
        computerNetworkPolicy: {
          findUnique: async () => ({ revision: 3 }),
        },
        enterpriseDelegation: {
          findFirst: async () => null,
        },
        outcomeWorkItem: {
          findUnique: async () => null,
        },
        channelMessage: { findUnique: async () => null },
        externalMessageReceipt: { findFirst: async () => null },
        appSettings: { findUnique: async () => null },
        featureSettings: { findUnique: async () => null },
      };
      worker.agentData = {
        loadInferenceSettings: async () => ({
          providerId: "openai",
          modelId: "gpt-5.4",
          reasoning: "medium",
        }),
        loadTaskConfiguration: async () => ({ enabled: false }),
      };
      worker.messaging = {
        platformPrompt: async () => ({
          instructions: "Enterprise prompt",
          userInfo: {},
          todoUpdate: "",
        }),
        userTimeZone: async () => "UTC",
        acknowledgePlatformPrompt: async () => {},
      };
      worker.projection = { apply: async () => true };
      worker.pushNotifications = { drain: async () => {} };
      worker.supersededUnfinishedRun = async () => null;
      worker.settleCompletedWake = async (claimed: { runId: string }) => {
        settled.push(claimed.runId);
      };
      worker.fail = async (_claimed: unknown, error: unknown) => {
        failures.push(error);
      };

      await worker.execute({
        runId: "run-1",
        botId: botRow.id,
        pluginBotId: botRow.id,
        attachmentOwnerBotId: botRow.id,
        conversationId: "conv-1",
        contextSessionId: "ctx-1",
        channelId: "ch-1",
        runChannelId: "ch-1",
        deliveryId: null,
        triggerMessageId: "msg-1",
        inboxId: "inbox-1",
        inboxType: "user.message",
        origin: "user",
        runtimeProfile: "agent",
        subagentType: null,
        content: "Review quarterly finance ledger",
        images: [],
        fileAttachments: [],
        clientId: "client-1",
        cwd: "/workspace/bot-finance-1",
        ownerId: "owner-1",
        attempt: 1,
      });

      expect(failures).toEqual([]);
      expect(settled).toEqual(["run-1"]);

      // Must hit dedicated computer, never default computerUrl.
      expect(defaultComputer.requests).toHaveLength(0);
      expect(dedicatedComputer.requests).toHaveLength(1);

      const req = dedicatedComputer.requests[0]!;
      expect(req.headers.authorization).toBe("Bearer ctrl-token-secret");
      expect(req.headers[WORKER_BROWSER_PROFILE_MODE_HEADER]).toBe("isolated");
      expect(req.headers[WORKER_CONTROL_EPOCH_HEADER]).toBe("7");
      expect(req.headers[WORKER_DIRECTORY_SCOPE_HEADER]).toBe("isolated:finance:bot-finance-1");

      expect(req.body.targetComputerContext).toEqual({
        computerId: "comp-dedicated-finance",
        role: "dedicated",
        isolationTier: "dedicated",
        isolationRank: 2,
        browserProfileMode: "isolated",
        controlTokenEpoch: 7,
        directoryScope: "isolated:finance:bot-finance-1",
      });
    } finally {
      defaultComputer.server.stop(true);
      dedicatedComputer.server.stop(true);
    }
  });

  for (const digest of [false, true]) test(digest
    ? "voice-digest-silent crosses WakeWorker dispatch with no reply, preview, speech or plugin capabilities"
    : "personal mode bots fall back to worker.computerUrl without enterprise isolation headers or targetComputerContext", async () => {
    delete process.env.OUTCOMEGO_SERVER_KIND;
    delete process.env.OUTCOMEGO_ENTERPRISE_ID;

    const defaultComputer = createMockComputer();
    const settled: string[] = [];
    const failures: unknown[] = [];

    try {
      const worker = Object.create(WakeWorker.prototype) as any;
      worker.computerUrl = defaultComputer.server.url.origin;
      worker.controlToken = "personal-token";
      worker.enterpriseExecutionGuard = defaultEnterpriseExecutionGuard;
      worker.prisma = {
        $executeRaw: async () => 0,
        $queryRaw: async () => [{ live: true }],
        $transaction: async (body: (tx: unknown) => Promise<unknown>) => body(worker.prisma),
        pluginInstallation: { findMany: async () => [] },
        pluginConnection: { findMany: async () => [] },
        run: {
          update: async () => ({}),
          updateMany: async () => ({ count: 1 }),
          findUnique: async () => ({
            status: "running",
            botId: "bot-personal-1",
            outcomeId: null,
            outcomeWorkItemId: null,
            externalSideEffectState: "none",
            targetComputerId: null,
            requiredIsolationRank: 0,
            desktopRequired: false,
          }),
        },
        inboxEvent: {
          findUnique: async () => ({
            attempts: 1,
            runId: "run-personal-1",
            botId: "bot-personal-1",
            status: "processing",
          }),
          findMany: async () => [],
        },
        botRunLease: {
          findUnique: async () => ({ ownerId: "owner-1" }),
          updateMany: async () => ({ count: 1 }),
        },
        subagent: { findUnique: async () => null },
        bot: {
          findUnique: async () => ({
            id: "bot-personal-1",
            spaceType: "personal",
            enterpriseLifecycleStatus: "active",
            status: "active",
            assignedComputerId: null,
            requiredIsolationRank: 0,
            environmentMode: "standard_shared",
            directoryScope: null,
            inferenceProvider: null,
            inferenceModel: null,
            inferenceReasoning: null,
          }),
        },
        channelMessage: { findUnique: async () => digest ? { metadata: { voice: {} } } : null },
        externalMessageReceipt: { findFirst: async () => null },
        appSettings: { findUnique: async () => null },
        featureSettings: { findUnique: async () => null },
      };
      worker.agentData = {
        loadInferenceSettings: async () => ({
          providerId: "openai",
          modelId: "gpt-5.4",
          reasoning: "medium",
        }),
        loadTaskConfiguration: async () => ({ enabled: false }),
      };
      worker.messaging = {
        platformPrompt: async () => ({
          instructions: "Personal prompt",
          directTextReply: digest, replyPreview: digest,
          userInfo: {},
          todoUpdate: "",
        }),
        userTimeZone: async () => "UTC",
        acknowledgePlatformPrompt: async () => {},
      };
      worker.projection = { apply: async () => true };
      worker.pushNotifications = { drain: async () => {} };
      worker.supersededUnfinishedRun = async () => null;
      worker.settleCompletedWake = async (claimed: { runId: string }) => {
        settled.push(claimed.runId);
      };
      worker.fail = async (_claimed: unknown, error: unknown) => {
        failures.push(error);
      };

      await worker.execute({
        runId: "run-personal-1",
        botId: "bot-personal-1",
        pluginBotId: "bot-personal-1",
        attachmentOwnerBotId: "bot-personal-1",
        conversationId: "conv-1",
        contextSessionId: "ctx-1",
        channelId: "ch-1",
        runChannelId: "ch-1",
        deliveryId: null,
        triggerMessageId: "msg-1",
        inboxId: "inbox-1",
        inboxType: digest ? "voice-digest-silent" : "user.message",
        origin: digest ? "event" : "user",
        runtimeProfile: "agent",
        subagentType: null,
        content: "Hello personal bot",
        images: [],
        fileAttachments: [],
        clientId: "client-1",
        cwd: "/workspace/bot-personal-1",
        ownerId: "owner-1",
        attempt: 1,
      });

      expect(failures).toEqual([]);
      expect(settled).toEqual(["run-personal-1"]);
      expect(defaultComputer.requests).toHaveLength(1);
      const req = defaultComputer.requests[0]!;
      expect(req.headers.authorization).toBe("Bearer personal-token");
      expect(req.headers[WORKER_BROWSER_PROFILE_MODE_HEADER]).toBeUndefined();
      expect(req.headers[WORKER_CONTROL_EPOCH_HEADER]).toBeUndefined();
      expect(req.headers[WORKER_DIRECTORY_SCOPE_HEADER]).toBeUndefined();
      expect(req.body.targetComputerContext).toBeUndefined();
      if (digest) {
        expect(req.body).toMatchObject({
          requestSource: "voice-digest-silent", runtimeEngine: "pi", disableHostScreen: true, dynamicNamespaces: [],
        });
        for (const field of ["voiceSpeech", "voiceNarration", "directTextReply", "replyPreviewAttempt", "pluginRuntimePackages"])
          expect(req.body).not.toHaveProperty(field);
      }
    } finally {
      defaultComputer.server.stop(true);
    }
  });
});
