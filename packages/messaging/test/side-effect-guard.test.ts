import { describe, expect, test } from "bun:test";
import type { Prisma, PrismaClient } from "@outcomego/db";
import {
  automationRetryDelay,
  extractModelErrorCode,
  isNonQueueRetryableModelError,
  requeueAutomationWake,
} from "../src/automation-retry";
import { resolveTurnImageGeneration } from "../src/image-generation";
import {
  evaluateSideEffectGuard,
  SideEffectGuard,
  type ExternalOutboundDeliveryEvidence,
  type PluginInvocationEvidence,
  type SideEffectRecordEvidence,
} from "../src/side-effect-guard";

interface MockTxState {
  run: {
    id: string;
    botId: string;
    status: string;
    origin: string;
    error: unknown;
    externalSideEffectState: string;
    pauseReasonCode: string | null;
    pauseSummary: unknown;
    requestStoppedAt: Date | null;
  };
  inbox: {
    id: string;
    botId: string;
    runId: string;
    type: string;
    attempts: number;
    status: string;
    payload: unknown;
  };
  botStatus: string;
  botSpaceType?: string;
  botEnterpriseLifecycleStatus?: string;
  sideEffectRecords: SideEffectRecordEvidence[];
  outboundDeliveries: ExternalOutboundDeliveryEvidence[];
  pluginInvocations: PluginInvocationEvidence[];
  actedRunItemCount: number;
  agentMessageCount: number;
  routineActive: boolean;
}

const createMockTx = (overrides: Partial<MockTxState> = {}) => {
  const state: MockTxState = {
    run: {
      id: "run-1",
      botId: "bot-1",
      status: "running",
      origin: "routine",
      error: null,
      externalSideEffectState: "none",
      pauseReasonCode: null,
      pauseSummary: null,
      requestStoppedAt: null,
      ...overrides.run,
    },
    inbox: {
      id: "inbox-1",
      botId: "bot-1",
      runId: "run-1",
      type: "routine.scheduled",
      attempts: 1,
      status: "processing",
      payload: null,
      ...overrides.inbox,
    },
    botStatus: overrides.botStatus ?? "active",
    botSpaceType: overrides.botSpaceType ?? "personal",
    botEnterpriseLifecycleStatus: overrides.botEnterpriseLifecycleStatus ?? "active",
    sideEffectRecords: overrides.sideEffectRecords ?? [],
    outboundDeliveries: overrides.outboundDeliveries ?? [],
    pluginInvocations: overrides.pluginInvocations ?? [],
    actedRunItemCount: overrides.actedRunItemCount ?? 0,
    agentMessageCount: overrides.agentMessageCount ?? 0,
    routineActive: overrides.routineActive ?? true,
  };

  const calls = {
    runUpdates: [] as Array<Record<string, unknown>>,
    inboxUpdates: [] as Array<Record<string, unknown>>,
    eventsCreated: [] as Array<Record<string, unknown>>,
  };

  const tx = {
    run: {
      findUnique: async () => state.run,
      update: async ({ data }: { where: { id: string }; data: Record<string, unknown> }) => {
        calls.runUpdates.push(data);
        Object.assign(state.run, data);
        return state.run;
      },
    },
    inboxEvent: {
      findUnique: async () => state.inbox,
      update: async ({ data }: { where: { id: string }; data: Record<string, unknown> }) => {
        calls.inboxUpdates.push(data);
        return state.inbox;
      },
    },
    bot: {
      findUnique: async () => ({
        status: state.botStatus,
        spaceType: state.botSpaceType,
        enterpriseLifecycleStatus: state.botEnterpriseLifecycleStatus,
      }),
    },
    runSideEffectRecord: {
      findMany: async () => state.sideEffectRecords,
    },
    externalOutboundDelivery: {
      findMany: async () => state.outboundDeliveries,
    },
    pluginInvocation: {
      findMany: async () => state.pluginInvocations,
    },
    runItem: {
      count: async () => state.actedRunItemCount,
      findMany: async () => [],
      update: async () => ({}),
      updateMany: async () => ({ count: 0 }),
    },
    channelMessage: {
      count: async () => state.agentMessageCount,
    },
    routineExecution: {
      findUnique: async () =>
        state.routineActive
          ? { routine: { deletedAt: null, pausedAt: null, enabled: true } }
          : null,
    },
    botRunLease: {
      deleteMany: async () => ({ count: 1 }),
    },
    event: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        calls.eventsCreated.push(data);
        return data;
      },
    },
  };

  return { tx: tx as unknown as Prisma.TransactionClient, state, calls };
};

describe("SideEffectGuard evaluation", () => {
  test("allows automatic replay when no side effects or observable actions occurred", () => {
    const clean = evaluateSideEffectGuard({
      runId: "run-clean",
      runExternalSideEffectState: "none",
      sideEffectRecords: [
        {
          actionId: "act-ro",
          actionType: "calendar.list",
          classification: "read_only",
          status: "confirmed",
        },
        {
          actionId: "act-noop",
          actionType: "email.send",
          classification: "external_side_effect",
          status: "failed_no_effect",
        },
      ],
      outboundDeliveries: [],
      pluginInvocations: [],
      actedRunItemCount: 0,
      agentMessageCount: 0,
    });

    expect(clean.allowAutoReplay).toBe(true);
    expect(clean.requiresVerification).toBe(false);
    expect(clean.recommendedRunState).toBeNull();
    expect(clean.reasons).toEqual([]);
    expect(clean.sideEffects).toEqual([]);
  });

  test("blocks replay and requires paused_needs_verification for pending or confirmed external RunSideEffectRecord", () => {
    const pending = evaluateSideEffectGuard({
      runId: "run-pending",
      sideEffectRecords: [
        {
          actionId: "act-1",
          actionType: "slack.post_message",
          classification: "external_side_effect",
          targetSummary: "#ops-alerts",
          status: "pending",
          initiatedAt: "2026-12-15T10:00:00.000Z",
        },
      ],
    });
    expect(pending.allowAutoReplay).toBe(false);
    expect(pending.requiresVerification).toBe(true);
    expect(pending.recommendedRunState).toBe("paused_needs_verification");
    expect(pending.reasons).toContain("pending_side_effect_record");
    expect(pending.sideEffects).toHaveLength(1);
    expect(pending.sideEffects[0]).toMatchObject({
      actionId: "act-1",
      actionType: "slack.post_message",
      status: "pending",
    });

    const confirmed = evaluateSideEffectGuard({
      runId: "run-confirmed",
      sideEffectRecords: [
        {
          actionId: "act-2",
          actionType: "email.send",
          classification: "external_side_effect",
          targetSummary: "ceo@corp.test",
          status: "confirmed",
          initiatedAt: "2026-12-15T10:00:00.000Z",
          resolvedAt: "2026-12-15T10:00:05.000Z",
        },
      ],
    });
    expect(confirmed.allowAutoReplay).toBe(false);
    expect(confirmed.requiresVerification).toBe(true);
    expect(confirmed.recommendedRunState).toBe("paused_needs_verification");
    expect(confirmed.reasons).toContain("confirmed_external_side_effect");
  });

  test("blocks replay and requires paused_needs_verification for ExternalOutboundDelivery (sending|uncertain|sent)", () => {
    for (const status of ["sending", "uncertain"] as const) {
      const decision = evaluateSideEffectGuard({
        runId: `run-${status}`,
        outboundDeliveries: [
          {
            id: "del-1",
            callId: "external-delivery:tc-1",
            status,
            createdAt: "2026-12-15T10:00:00.000Z",
          },
        ],
      });
      expect(decision.allowAutoReplay).toBe(false);
      expect(decision.requiresVerification).toBe(true);
      expect(decision.recommendedRunState).toBe("paused_needs_verification");
      expect(decision.reasons).toContain("uncertain_outbound_delivery");
      expect(decision.counts.uncertainOutboundDeliveries).toBe(1);
    }

    const sent = evaluateSideEffectGuard({
      runId: "run-sent",
      outboundDeliveries: [{ id: "del-2", status: "sent" }],
    });
    expect(sent.allowAutoReplay).toBe(false);
    expect(sent.requiresVerification).toBe(true);
    expect(sent.recommendedRunState).toBe("paused_needs_verification");
    expect(sent.reasons).toContain("effective_outbound_delivery");
  });

  test("blocks replay and requires paused_needs_verification for PluginInvocation and Run external flag", () => {
    const withPlugin = evaluateSideEffectGuard({
      runId: "run-plugin",
      pluginInvocations: [
        {
          id: "inv-1",
          toolName: "dingtalk.send_message",
          status: "running",
          startedAt: "2026-12-15T10:00:00.000Z",
        },
      ],
    });
    expect(withPlugin.allowAutoReplay).toBe(false);
    expect(withPlugin.requiresVerification).toBe(true);
    expect(withPlugin.recommendedRunState).toBe("paused_needs_verification");
    expect(withPlugin.reasons).toContain("plugin_invocation_present");

    const flaggedRun = evaluateSideEffectGuard({
      runId: "run-flagged",
      runExternalSideEffectState: "pending_verify",
    });
    expect(flaggedRun.allowAutoReplay).toBe(false);
    expect(flaggedRun.requiresVerification).toBe(true);
    expect(flaggedRun.recommendedRunState).toBe("paused_needs_verification");
    expect(flaggedRun.reasons).toContain("run_external_side_effect_flagged");
  });

  test("blocks replay for local RunItem or agent message without mislabeling as external verification", () => {
    const decision = evaluateSideEffectGuard({
      runId: "run-local",
      actedRunItemCount: 1,
      agentMessageCount: 0,
    });
    expect(decision.allowAutoReplay).toBe(false);
    expect(decision.requiresVerification).toBe(false);
    expect(decision.recommendedRunState).toBeNull();
    expect(decision.reasons).toEqual(["observable_run_action"]);
  });
});

describe("automation-retry integration with SideEffectGuard and ModelErrorCategory", () => {
  test("terminates delayed requeue for all non-queue-retryable model and enterprise error categories", async () => {
    const nonRetryableErrors = [
      "rate_limited",
      "quota_exhausted",
      "account_quota_exhausted",
      "budget_exhausted",
      "cost_bearer_unknown",
      "no_available_model",
      "capability_disabled",
      "auth_revoked",
      "ownership_stale",
      "hub_unreachable",
      "policy_unconfirmed",
      "paused_needs_verification",
      "owner_revoked",
      "cancelled",
      "auth_invalid",
      "acp_admission_denied",
    ] as const;

    for (const category of nonRetryableErrors) {
      expect(isNonQueueRetryableModelError({ category })).toBe(true);
      expect(isNonQueueRetryableModelError({ code: category.toUpperCase() })).toBe(true);
      expect(extractModelErrorCode({ category })).toBe(category);
      expect(automationRetryDelay("routine.scheduled", 1, { category })).toBeNull();

      const { tx, calls } = createMockTx();
      const delay = await requeueAutomationWake(
        tx,
        { botId: "bot-1", runId: "run-1", inboxId: "inbox-1", attempt: 1 },
        Object.assign(new Error(`Model error: ${category}`), { category })
      );
      expect(delay).toBeNull();
      expect(calls.inboxUpdates).toHaveLength(0);
      expect(calls.eventsCreated).toHaveLength(0);
    }

    // Also respects run.error, run.pauseReasonCode, and nonRetryableByQueue flag
    expect(isNonQueueRetryableModelError(new Error("generic"), { code: "budget_exhausted" })).toBe(
      true
    );
    expect(
      isNonQueueRetryableModelError(new Error("generic"), null, "paused_needs_verification")
    ).toBe(true);
    expect(
      isNonQueueRetryableModelError({ code: "rate_limited", nonRetryableByQueue: true })
    ).toBe(true);
  });

  test("requeues transient failures when SideEffectGuard confirms no side effects", async () => {
    const { tx, calls } = createMockTx();
    const delay = await requeueAutomationWake(
      tx,
      { botId: "bot-1", runId: "run-1", inboxId: "inbox-1", attempt: 1 },
      Object.assign(new Error("Temporary stream drop"), { category: "transient_stream_stall" })
    );

    expect(delay).toBe(30_000);
    expect(calls.inboxUpdates).toHaveLength(1);
    expect(calls.eventsCreated).toHaveLength(1);
    expect(calls.runUpdates[0]).toMatchObject({ status: "queued" });
  });

  test("stops requeue and marks run paused_needs_verification when uncertain outbound delivery or pending side effect exists", async () => {
    const { tx, state, calls } = createMockTx({
      outboundDeliveries: [
        {
          id: "del-1",
          callId: "external-delivery:call-1",
          status: "uncertain",
          createdAt: "2026-12-15T10:00:00.000Z",
        },
      ],
    });

    const guardDecision = await SideEffectGuard.inspectRun(tx, "run-1");
    expect(guardDecision.allowAutoReplay).toBe(false);
    expect(guardDecision.requiresVerification).toBe(true);
    expect(guardDecision.recommendedRunState).toBe("paused_needs_verification");

    const delay = await requeueAutomationWake(
      tx,
      { botId: "bot-1", runId: "run-1", inboxId: "inbox-1", attempt: 1 },
      new Error("Worker crashed mid-turn")
    );

    expect(delay).toBeNull();
    expect(calls.inboxUpdates).toHaveLength(0);
    expect(calls.eventsCreated).toHaveLength(0);
    expect(state.run.externalSideEffectState).toBe("pending_verify");
    expect(state.run.pauseReasonCode).toBe("paused_needs_verification");
    expect(state.run.pauseSummary).toBeTruthy();
  });

  test("blocks requeue when an enterprise bot is not in active lifecycle status", async () => {
    for (const lifecycleStatus of ["frozen", "handing_over", "transferred", "revoked"] as const) {
      const { tx, calls } = createMockTx({
        botSpaceType: "enterprise",
        botEnterpriseLifecycleStatus: lifecycleStatus,
      });
      const delay = await requeueAutomationWake(
        tx,
        { botId: "bot-1", runId: "run-1", inboxId: "inbox-1", attempt: 1 },
        Object.assign(new Error("Temporary stream drop"), { category: "transient_stream_stall" })
      );
      expect(delay).toBeNull();
      expect(calls.inboxUpdates).toHaveLength(0);
      expect(calls.eventsCreated).toHaveLength(0);
    }

    const activeEnt = createMockTx({
      botSpaceType: "enterprise",
      botEnterpriseLifecycleStatus: "active",
    });
    const activeDelay = await requeueAutomationWake(
      activeEnt.tx,
      { botId: "bot-1", runId: "run-1", inboxId: "inbox-1", attempt: 1 },
      Object.assign(new Error("Temporary stream drop"), { category: "transient_stream_stall" })
    );
    expect(activeDelay).toBe(30_000);
  });
});

describe("resolveTurnImageGeneration enterprise & personal space isolation", () => {
  const createMockPrisma = (options: {
    botStatus?: string;
    imageGenerationEnabled?: boolean;
    settings?: {
      providerId: string | null;
      modelId: string | null;
      editProviderId?: string | null;
      editModelId?: string | null;
      maxCallsPerTurn: number | null;
    } | null;
  } = {}) => {
    let settingsQueried = 0;
    const prisma = {
      bot: {
        findUnique: async () => ({
          status: options.botStatus ?? "active",
          imageGenerationEnabled: options.imageGenerationEnabled ?? true,
        }),
      },
      imageGenerationSettings: {
        findUnique: async () => {
          settingsQueried += 1;
          return options.settings ?? null;
        },
      },
    };
    return {
      prisma: prisma as unknown as PrismaClient,
      getSettingsQueryCount: () => settingsQueried,
    };
  };

  test("ignores personal ImageGenerationSettings in enterprise mode and resolves hub-managed placeholders from confirmed policy", async () => {
    const { prisma, getSettingsQueryCount } = createMockPrisma({ settings: null });

    const both = await resolveTurnImageGeneration(prisma, {
      botId: "bot-1",
      spaceMode: "enterprise",
      enterprisePolicy: {
        policyConfirmed: true,
        enabledCapabilities: ["chat", "image_generate", "image_edit"],
        maxCallsPerTurn: 4,
      },
      env: {},
    });
    expect(both).toEqual({
      generateModel: { providerId: "hub-managed", modelId: "image_generate" },
      editModel: { providerId: "hub-managed", modelId: "image_edit" },
      maxCallsPerTurn: 4,
    });

    const editOnly = await resolveTurnImageGeneration(prisma, {
      botId: "bot-1",
      env: { OUTCOMEGO_SERVER_KIND: "enterprise_employee_instance" },
      enterprisePolicy: {
        policyConfirmed: true,
        enabledCapabilities: ["image_edit"],
      },
    });
    expect(editOnly).toEqual({
      generateModel: { providerId: "hub-managed", modelId: "image_edit" },
      editModel: { providerId: "hub-managed", modelId: "image_edit" },
      maxCallsPerTurn: null,
    });

    const unconfirmed = await resolveTurnImageGeneration(prisma, {
      botId: "bot-1",
      env: { OUTCOMEGO_SPACE_MODE: "enterprise" },
      enterprisePolicy: {
        policyConfirmed: false,
        enabledCapabilities: ["image_generate"],
      },
    });
    expect(unconfirmed).toBeNull();

    const unauthorized = await resolveTurnImageGeneration(prisma, {
      botId: "bot-1",
      spaceMode: "enterprise",
      enterprisePolicy: {
        policyConfirmed: true,
        enabledCapabilities: ["chat"],
      },
      env: {},
    });
    expect(unauthorized).toBeNull();

    expect(getSettingsQueryCount()).toBe(0);
  });

  test("preserves personal ImageGenerationSettings resolution unchanged", async () => {
    const { prisma, getSettingsQueryCount } = createMockPrisma({
      settings: {
        providerId: "openai",
        modelId: "gpt-image-1",
        editProviderId: null,
        editModelId: null,
        maxCallsPerTurn: 3,
      },
    });
    const personal = await resolveTurnImageGeneration(prisma, {
      botId: "bot-1",
      env: {},
    });
    expect(personal).toEqual({
      generateModel: { providerId: "openai", modelId: "gpt-image-1" },
      editModel: { providerId: "openai", modelId: "gpt-image-1" },
      maxCallsPerTurn: 3,
    });
    expect(getSettingsQueryCount()).toBe(1);
  });
});
