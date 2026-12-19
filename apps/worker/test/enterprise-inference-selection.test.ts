import { describe, expect, test } from "bun:test";
import type { ComputerEvent } from "@outcomego/contracts";
import {
  classifyEnterpriseRunError,
  EnterpriseHubAuthorizationError,
  EnterpriseHubModelResolutionStrategy,
  fetchEnterpriseWorkspaceImagePolicy,
  HUB_MANAGED_PROVIDER_SENTINEL,
  PersonalModelResolutionStrategy,
  selectModelResolutionStrategy,
} from "../src/inference-selection";
import {
  flushPendingReportsToHub,
  persistUsageReportedEvent,
  Projection,
  sanitizeEnterpriseInferenceFallbackPayload,
  sanitizeEnterpriseSessionAttachedEvent,
} from "../src/projection";

const globalInference = {
  providerId: "openai-codex",
  modelId: "gpt-5.6-terra",
  reasoning: "medium" as const,
};

describe("EnterpriseHubModelResolutionStrategy vs PersonalModelResolutionStrategy", () => {
  test("personal strategy retains parent > routine > routine_default > role > bot > global priority", async () => {
    const strategy = selectModelResolutionStrategy({ spaceType: "personal" }, {});
    expect(strategy).toBeInstanceOf(PersonalModelResolutionStrategy);
    const plan = await strategy.resolveRun({
      routineModel: {
        inferenceProvider: "anthropic",
        inferenceModel: "claude-sonnet-4",
        inferenceReasoning: "high",
      },
      botModel: {
        inferenceProvider: "openai",
        inferenceModel: "gpt-5",
        inferenceReasoning: "low",
      },
      globalInference,
      checkAvailability: async () => ({ available: true }),
    });
    expect(plan.mode).toBe("personal");
    expect(plan.settings).toEqual({
      providerId: "anthropic",
      modelId: "claude-sonnet-4",
      reasoning: "high",
    });
    expect(plan.source).toBe("routine");
  });

  test("enterprise strategy ignores Bot/Routine/FeatureSettings/VoiceSettings local models and emits Hub envelope + RetryBudget", async () => {
    let availabilityChecks = 0;
    const strategy = selectModelResolutionStrategy(
      { spaceType: "enterprise", enterpriseId: "ent-acme" },
      {
        OUTCOMEGO_HUB_GATEWAY_URL: "https://hub.acme.example",
        OUTCOMEGO_HUB_ROUTE_HANDLE: "handle-abc",
      }
    );
    expect(strategy).toBeInstanceOf(EnterpriseHubModelResolutionStrategy);

    const runPlan = await strategy.resolveRun(
      {
        parentRun: {
          inferenceProvider: "openai",
          inferenceModel: "gpt-5",
          inferenceReasoning: "high",
        },
        routineModel: {
          inferenceProvider: "anthropic",
          inferenceModel: "claude-opus-4",
          inferenceReasoning: "high",
        },
        routineDefaultModel: {
          providerId: "openrouter",
          modelId: "google/gemini-2.5-pro",
          reasoning: "low",
        },
        turnModel: {
          providerId: "openai",
          modelId: "gpt-5-mini",
          reasoning: "medium",
        },
        botModel: {
          inferenceProvider: "anthropic",
          inferenceModel: "claude-sonnet-4",
          inferenceReasoning: "high",
        },
        globalInference,
        checkAvailability: async () => {
          availabilityChecks += 1;
          return { available: true };
        },
      },
      {
        spaceId: "ent-acme",
        enterpriseId: "ent-acme",
        ownerUserId: "emp-42",
        botId: "bot-9",
        ownershipEpoch: 3,
        runId: "run-7",
        subagentType: "computerUse",
      }
    );

    expect(availabilityChecks).toBe(0);
    expect(runPlan.mode).toBe("enterprise");
    if (runPlan.mode !== "enterprise") throw new Error("expected enterprise plan");
    expect(runPlan.capability).toBe("automation");
    expect(runPlan.settings.providerId).toBe(HUB_MANAGED_PROVIDER_SENTINEL);
    expect(runPlan.settings.modelId).toBe("automation");
    expect(runPlan.fallback).toBeNull();
    expect(runPlan.retryBudget).toEqual({
      retryOwner: "hub",
      attemptNo: 1,
      maxAttempts: 1,
      maxTransientRetries: 0,
      maxRelayHops: 0,
      allowPiInternalRetries: false,
      allowQueueReplay: false,
    });
    expect(runPlan.invocationEnvelope).toMatchObject({
      spaceMode: "enterprise",
      spaceId: "ent-acme",
      ownerUserId: "emp-42",
      botId: "bot-9",
      ownershipEpoch: 3,
      runId: "run-7",
      capability: "automation",
      modelSourceMode: "hub_managed",
      retryBudget: runPlan.retryBudget,
    });
    expect(JSON.stringify(runPlan)).not.toContain("claude-opus-4");
    expect(JSON.stringify(runPlan)).not.toContain("gpt-5");

    // Voice narration ignores VoiceSettings.narrationModel and FeatureSettings.utilityModel.
    const narration = await strategy.resolveVoiceNarration(
      {
        narrationModel: "openai/gpt-4.1-mini",
        utilityModel: { providerId: "anthropic", modelId: "claude-haiku-4", reasoning: "off" },
        fallback: globalInference,
        checkAvailability: async () => {
          availabilityChecks += 1;
          return { available: true };
        },
      },
      { spaceId: "ent-acme", enterpriseId: "ent-acme", ownerUserId: "emp-42", botId: "bot-9" }
    );
    expect(availabilityChecks).toBe(0);
    expect(narration.modelRef).toBe("hub-managed/background");
    expect(narration.modelRef).not.toContain("gpt-4.1-mini");
    expect(narration.modelRef).not.toContain("claude-haiku-4");
  });
});

describe("Non-queue-retryable enterprise errors", () => {
  test("stops queue replay and resolves safe pause / verification / cancel dispositions", () => {
    const pauseCases = [
      "budget_exhausted",
      "cost_bearer_unknown",
      "no_available_model",
      "capability_disabled",
      "hub_unreachable",
      "policy_unconfirmed",
      "rate_limited",
      "account_quota_exhausted",
      "auth_invalid",
    ] as const;

    for (const code of pauseCases) {
      const disposition = classifyEnterpriseRunError(new Error(`${code}: upstream failure`));
      expect(disposition.nonRetryableByQueue).toBe(true);
      expect(disposition.runStatus).toBe("interrupted");
      expect(disposition.pauseReasonCode).toBe(code);
      expect(disposition.needsVerification).toBe(false);
    }

    const verify = classifyEnterpriseRunError(new Error("paused_needs_verification: mail sent?"));
    expect(verify.nonRetryableByQueue).toBe(true);
    expect(verify.runStatus).toBe("interrupted");
    expect(verify.needsVerification).toBe(true);
    expect(verify.pauseReasonCode).toBe("paused_needs_verification");

    const revoked = classifyEnterpriseRunError(new Error("auth_revoked: employee offboarded"));
    expect(revoked.nonRetryableByQueue).toBe(true);
    expect(revoked.runStatus).toBe("cancelled");
    expect(revoked.pauseReasonCode).toBe("auth_revoked");

    const stale = classifyEnterpriseRunError(new Error("ownership_stale: bot handed over"));
    expect(stale.nonRetryableByQueue).toBe(true);
    expect(stale.runStatus).toBe("cancelled");
    expect(stale.pauseReasonCode).toBe("ownership_stale");

    // Generic infra crash remains retryable by queue.
    const infra = classifyEnterpriseRunError(new Error("EPIPE worker process crashed"));
    expect(infra.nonRetryableByQueue).toBe(false);
  });
});

describe("Enterprise sanitized projection & idempotent usage.reported persistence", () => {
  test("redacts provider, model, and account details in bot.session.attached and run.inference_fallback", async () => {
    const rawAttached: Extract<ComputerEvent, { type: "session.attached" }> = {
      type: "session.attached",
      runtimeEngine: "pi",
      inferenceProvider: "anthropic",
      contextSessionId: "ctx-1",
      sessionId: "sess-1",
      sessionPath: "/sessions/ctx-1.jsonl",
      model: "claude-opus-4-acct-secret",
    };

    const sanitizedAttached = sanitizeEnterpriseSessionAttachedEvent(rawAttached);
    expect(sanitizedAttached).toMatchObject({
      inferenceProvider: HUB_MANAGED_PROVIDER_SENTINEL,
      model: HUB_MANAGED_PROVIDER_SENTINEL,
    });
    expect(JSON.stringify(sanitizedAttached)).not.toContain("anthropic");
    expect(JSON.stringify(sanitizedAttached)).not.toContain("claude-opus-4");

    const sanitizedFallback = sanitizeEnterpriseInferenceFallbackPayload({
      runId: "run-1",
      botId: "bot-1",
      fallback: {
        fromLevel: "bot",
        toLevel: "global",
        requestedProviderId: "openai",
        requestedModelId: "gpt-5-secret",
        reason: "Account sk-1234 failed",
      },
    });
    expect(JSON.stringify(sanitizedFallback)).not.toContain("openai");
    expect(JSON.stringify(sanitizedFallback)).not.toContain("gpt-5-secret");
    expect(JSON.stringify(sanitizedFallback)).not.toContain("sk-1234");

    // Verify Projection.apply writes null model/provider and sanitized bot.session.attached event for enterprise bots.
    const writtenEvents: Array<{ topic: string; payload: unknown }> = [];
    const updatedRunWrites: Array<Record<string, unknown>> = [];
    const updatedSessionWrites: Array<Record<string, unknown>> = [];
    const tx = {
      bot: {
        findUniqueOrThrow: async () => ({
          id: "bot-ent",
          runtimeEngine: "pi",
          spaceType: "enterprise",
          enterpriseId: "ent-1",
          runtimeSessionId: null,
          runtimeSessionPath: null,
        }),
        update: async () => ({}),
      },
      contextSession: {
        findUniqueOrThrow: async () => ({
          id: "ctx-1",
          botId: "bot-ent",
          scope: "channel",
          runtimeSessionId: null,
          runtimeSessionPath: null,
        }),
        update: async ({ data }: { data: Record<string, unknown> }) => {
          updatedSessionWrites.push(data);
          return {};
        },
      },
      run: {
        update: async ({ data }: { data: Record<string, unknown> }) => {
          updatedRunWrites.push(data);
          return {};
        },
      },
      conversation: {
        update: async () => ({}),
      },
      event: {
        create: async ({ data }: { data: { topic: string; payload: unknown } }) => {
          writtenEvents.push({ topic: data.topic, payload: data.payload });
          return {};
        },
      },
    };
    const fakePrisma = {
      $transaction: async <T>(fn: (client: unknown) => Promise<T>) => fn(tx),
    };
    const projection = new Projection(fakePrisma as never);
    await projection.apply("run-1", "conv-1", "bot-ent", rawAttached);

    expect(updatedRunWrites[0]).toEqual({ inferenceProvider: null, inferenceModel: null });
    expect(updatedSessionWrites[0]).toMatchObject({ inferenceProvider: null, inferenceModel: null });
    expect(writtenEvents).toHaveLength(1);
    expect(writtenEvents[0]?.topic).toBe("bot.session.attached");
    expect(JSON.stringify(writtenEvents[0]?.payload)).not.toContain("anthropic");
    expect(JSON.stringify(writtenEvents[0]?.payload)).not.toContain("claude-opus-4");
  });

  test("persists usage.reported idempotently by invocationId and keeps unknown token counts null", async () => {
    const store = new Map<string, Record<string, unknown>>();
    const tx = {
      bot: {
        findUnique: async () => ({
          spaceType: "enterprise",
          enterpriseId: "ent-acme",
          ownerUserId: "emp-99",
          ownershipEpoch: 4,
          runtimeEngine: "pi",
          runtimeAdapterId: null,
        }),
      },
      run: {
        findUnique: async () => ({
          origin: "user",
          ownershipEpoch: 4,
          runtimeEngine: "pi",
          runtimeAdapterId: null,
          externalSideEffectState: "none",
        }),
      },
      modelUsageRecord: {
        findUnique: async ({ where }: { where: { invocationId: string } }) =>
          store.get(where.invocationId) ?? null,
        create: async ({ data }: { data: Record<string, unknown> }) => {
          const id = String(data.invocationId);
          if (store.has(id)) throw new Error("Duplicate invocationId");
          store.set(id, { id: `row-${store.size + 1}`, ...data });
          return store.get(id);
        },
        update: async ({
          where,
          data,
        }: {
          where: { invocationId: string };
          data: Record<string, unknown>;
        }) => {
          const existing = store.get(where.invocationId)!;
          const next = { ...existing, ...data };
          store.set(where.invocationId, next);
          return next;
        },
      },
    };

    const unknownEvent: Extract<ComputerEvent, { type: "usage.reported" }> = {
      type: "usage.reported",
      invocationId: "inv-001",
      runtimeEngine: "pi",
      usageStatus: "unknown",
      inputTokens: null,
      outputTokens: null,
      occurredAt: "2026-12-15T10:00:00.000Z",
    };

    // First insert records unknown with null counts (never 0).
    const first = await persistUsageReportedEvent(tx as never, {
      runId: "run-1",
      botId: "bot-1",
      event: unknownEvent,
    });
    expect(first).toEqual({ created: true, updated: false });
    expect(store.size).toBe(1);
    expect(store.get("inv-001")).toMatchObject({
      invocationId: "inv-001",
      spaceMode: "enterprise",
      spaceId: "ent-acme",
      ownerUserId: "emp-99",
      ownershipEpoch: 4,
      usageStatus: "unknown",
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
    });

    // Replaying the same unknown invocationId is a no-op.
    const dupUnknown = await persistUsageReportedEvent(tx as never, {
      runId: "run-1",
      botId: "bot-1",
      event: unknownEvent,
    });
    expect(dupUnknown).toEqual({ created: false, updated: false });
    expect(store.size).toBe(1);

    // Delayed authoritative receipt with the same invocationId updates in place without duplicating.
    const delayedKnown: Extract<ComputerEvent, { type: "usage.reported" }> = {
      type: "usage.reported",
      invocationId: "inv-001",
      runtimeEngine: "pi",
      usageStatus: "known",
      inputTokens: 250,
      outputTokens: 80,
      occurredAt: "2026-12-15T10:00:05.000Z",
    };
    const upgraded = await persistUsageReportedEvent(tx as never, {
      runId: "run-1",
      botId: "bot-1",
      event: delayedKnown,
    });
    expect(upgraded).toEqual({ created: false, updated: true });
    expect(store.size).toBe(1);
    expect(store.get("inv-001")).toMatchObject({
      usageStatus: "known",
      inputTokens: 250,
      outputTokens: 80,
      cachedInputTokens: null,
      reasoningTokens: null,
    });

    // Replaying a stale unknown or duplicate known event never duplicates or downgrades.
    const replayKnown = await persistUsageReportedEvent(tx as never, {
      runId: "run-1",
      botId: "bot-1",
      event: unknownEvent,
    });
    expect(replayKnown).toEqual({ created: false, updated: false });
    expect(store.get("inv-001")?.usageStatus).toBe("known");
    expect(store.get("inv-001")?.inputTokens).toBe(250);
  });

  test("P0-3: dynamically authorizes enterprise turns via Hub 003 and fails closed on budget_exhausted / hub_unreachable", async () => {
    const authCalls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    const hubFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      authCalls.push({ url: String(url), headers: new Headers(init?.headers), body: parsedBody });
      return Response.json({
        allowed: true,
        decision: "allow",
        reasonCode: "OK",
        invocationId: "hub-inv-9001",
        executionLeaseId: "lease_short_lived_9001",
        gatewayUrl: "https://gateway.acme.example/api/v1/models/gateway",
        retryBudget: {
          retryOwner: "hub",
          attemptNo: 1,
          maxAttempts: 1,
          maxTransientRetries: 0,
          maxRelayHops: 0,
          allowPiInternalRetries: false,
          allowQueueReplay: false,
        },
      });
    }) as typeof fetch;

    const strategy = selectModelResolutionStrategy(
      { spaceType: "enterprise", enterpriseId: "ent-acme" },
      {
        OUTCOMEGO_HUB_URL: "https://hub.acme.example",
        OUTCOMEGO_HUB_INSTANCE_TOKEN: "inst-secret-tok",
        OUTCOMEGO_INSTANCE_ID: "inst-01",
      },
      { fetchImpl: hubFetch }
    );

    const plan = await strategy.resolveRun(
      {
        globalInference,
        checkAvailability: async () => {
          throw new Error("must not check local model availability in enterprise mode");
        },
      },
      {
        spaceId: "ent-acme",
        enterpriseId: "ent-acme",
        ownerUserId: "emp-42",
        botId: "bot-9",
        ownershipEpoch: 5,
        runId: "run-99",
      }
    );

    expect(plan.mode).toBe("enterprise");
    if (plan.mode !== "enterprise") throw new Error("expected enterprise plan");
    expect(authCalls).toHaveLength(1);
    expect(authCalls[0]?.url).toBe("https://hub.acme.example/api/v1/models/authorize-invocation");
    expect(authCalls[0]?.headers.get("x-hub-internal-token")).toBe("inst-secret-tok");
    expect(authCalls[0]?.headers.get("x-outcomego-enterprise-id")).toBe("ent-acme");
    expect(authCalls[0]?.headers.get("x-outcomego-member-id")).toBe("emp-42");
    expect(authCalls[0]?.body.capabilitySlot).toBe("chat");
    expect(plan.enterprisePolicy).toMatchObject({
      hubGatewayUrl: "https://gateway.acme.example/api/v1/models/gateway",
      hubRouteHandle: "lease_short_lived_9001",
      invocationHandle: "lease_short_lived_9001",
      invocationToken: "lease_short_lived_9001",
      invocationId: "hub-inv-9001",
      ownershipEpoch: 5,
      ownerUserId: "emp-42",
    });

    // Fail-Closed when Hub returns canonical HTTP 200 allowed=false paused_budget
    const budgetStrategy = selectModelResolutionStrategy(
      { spaceType: "enterprise", enterpriseId: "ent-acme" },
      { OUTCOMEGO_HUB_URL: "https://hub.acme.example", OUTCOMEGO_HUB_INSTANCE_TOKEN: "inst-secret-tok" },
      {
        fetchImpl: (async () =>
          Response.json({
            allowed: false,
            decision: "paused_budget",
            reasonCode: "BUDGET_EXCEEDED_ENTERPRISE",
          })) as unknown as typeof fetch,
      }
    );
    await expect(
      budgetStrategy.resolveRun({ globalInference, checkAvailability: async () => ({ available: true }) })
    ).rejects.toMatchObject({ code: "budget_exhausted" });

    // Fail-Closed when neither Hub URL nor static handle is configured
    const unconfiguredStrategy = selectModelResolutionStrategy(
      { spaceType: "enterprise", enterpriseId: "ent-acme" },
      {}
    );
    try {
      await unconfiguredStrategy.resolveRun({
        globalInference,
        checkAvailability: async () => ({ available: true }),
      });
      throw new Error("Expected Fail-Closed error");
    } catch (error) {
      expect(error).toBeInstanceOf(EnterpriseHubAuthorizationError);
      expect((error as EnterpriseHubAuthorizationError).code).toBe("hub_unreachable");
      expect(classifyEnterpriseRunError(error).code).toBe("hub_unreachable");
    }
  });

  test("P0-2: fetchEnterpriseWorkspaceImagePolicy returns confirmed policy and fails closed on outage", async () => {
    const confirmed = await fetchEnterpriseWorkspaceImagePolicy({
      enterpriseId: "ent-acme",
      ownerUserId: "emp-42",
      env: {
        OUTCOMEGO_HUB_URL: "https://hub.acme.example",
        OUTCOMEGO_HUB_INSTANCE_TOKEN: "inst-tok",
      },
      fetchImpl: (async () =>
        Response.json({
          enterpriseId: "ent-acme",
          capabilities: { chat: true, image_gen: true, image_edit: false },
          acpAllowed: false,
          maxCallsPerTurn: 3,
        })) as unknown as typeof fetch,
    });
    expect(confirmed).toEqual({
      policyConfirmed: true,
      enabledCapabilities: ["chat", "image_gen"],
      maxCallsPerTurn: 3,
    });

    const unreachable = await fetchEnterpriseWorkspaceImagePolicy({
      enterpriseId: "ent-acme",
      env: { OUTCOMEGO_HUB_URL: "https://hub.acme.example" },
      fetchImpl: (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
    });
    expect(unreachable).toEqual({ policyConfirmed: false, enabledCapabilities: [] });
  });

  test("P1-2: flushPendingReportsToHub reports enterprise usage rows and Projection triggers flush on usage.reported / turn.completed", async () => {
    const markedIds: string[] = [];
    const uploadedBatches: Array<Record<string, unknown>> = [];
    const fakePrisma = {
      modelUsageRecord: {
        findMany: async () => [
          {
            invocationId: "inv-flush-1",
            spaceMode: "enterprise",
            spaceId: "ent-acme",
            ownerUserId: "emp-42",
            botId: "bot-1",
            ownershipEpoch: 2,
            runId: "run-1",
            capability: "chat",
            runtimeEngine: "pi",
            adapterId: null,
            usageStatus: "known",
            inputTokens: 120,
            cachedInputTokens: 10,
            outputTokens: 60,
            reasoningTokens: null,
            mediaUnits: null,
            costBearer: { enterpriseId: "ent-acme" },
            sideEffectPending: false,
            occurredAt: new Date("2026-12-15T12:00:00.000Z"),
            reportedToHubAt: null,
          },
        ],
        updateMany: async ({ where }: { where: { invocationId: { in: string[] } } }) => {
          markedIds.push(...where.invocationId.in);
          return { count: where.invocationId.in.length };
        },
      },
    };

    const result = await flushPendingReportsToHub(fakePrisma as never, {
      env: {
        OUTCOMEGO_HUB_URL: "https://hub.acme.example",
        OUTCOMEGO_HUB_INSTANCE_TOKEN: "inst-tok",
        OUTCOMEGO_ENTERPRISE_ID: "ent-acme",
        OUTCOMEGO_INSTANCE_ID: "inst-01",
      },
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        uploadedBatches.push(JSON.parse(String(init?.body)));
        return Response.json({ accepted: 1, duplicated: 0 });
      }) as typeof fetch,
    });
    expect(result).toEqual({ attempted: 1, reported: 1 });
    expect(markedIds).toEqual(["inv-flush-1"]);
    expect(uploadedBatches).toHaveLength(1);
    expect((uploadedBatches[0]?.events as Array<Record<string, unknown>>)?.[0]?.invocationId).toBe(
      "inv-flush-1"
    );

    // Verify Projection.apply invokes flush hook after usage.reported settles
    let flushTriggers = 0;
    const projectionTx = {
      bot: {
        findUnique: async () => ({
          spaceType: "enterprise",
          enterpriseId: "ent-acme",
          ownerUserId: "emp-42",
          ownershipEpoch: 2,
          runtimeEngine: "pi",
          runtimeAdapterId: null,
        }),
      },
      run: {
        findUnique: async () => ({
          origin: "user",
          ownershipEpoch: 2,
          runtimeEngine: "pi",
          runtimeAdapterId: null,
          externalSideEffectState: "none",
        }),
      },
      modelUsageRecord: {
        findUnique: async () => null,
        create: async () => ({}),
      },
    };
    const projection = new Projection(
      { $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(projectionTx) } as never,
      undefined,
      {
        flushPendingReportsToHub: async () => {
          flushTriggers += 1;
          return { attempted: 1, reported: 1 };
        },
      }
    );
    await projection.apply("run-1", "conv-1", "bot-1", {
      type: "usage.reported",
      invocationId: "inv-proj-1",
      runtimeEngine: "pi",
      usageStatus: "known",
      inputTokens: 10,
      outputTokens: 5,
      occurredAt: "2026-12-15T12:00:00.000Z",
    });
    expect(flushTriggers).toBe(1);
  });

  test("persistUsageReportedEvent attributes subagent usage (including computerUse) to its parent bot", async () => {
    const createdRows: Array<Record<string, unknown>> = [];

    // Personal space computerUse subagent -> parentBotId + capability=computer_use + taskType=cloud_computer
    const personalChildTx = {
      bot: {
        findUnique: async () => ({
          spaceType: "personal",
          enterpriseId: null,
          ownerUserId: null,
          ownershipEpoch: 1,
          runtimeEngine: "pi",
          runtimeAdapterId: null,
          environmentMode: "default_shared",
          subagentIdentity: {
            subagentType: "computerUse",
            parentBotId: "parent-bot-1",
            parentBot: {
              spaceType: "personal",
              enterpriseId: null,
              ownerUserId: "local-owner",
              ownershipEpoch: 1,
              runtimeEngine: "pi",
              runtimeAdapterId: null,
              environmentMode: "default_shared",
            },
          },
        }),
      },
      run: {
        findUnique: async () => ({
          origin: "agent",
          ownershipEpoch: 1,
          runtimeEngine: "pi",
          runtimeAdapterId: null,
          externalSideEffectState: "none",
          inferenceProvider: "openai",
          inferenceModel: "gpt-5",
          desktopRequired: false,
          targetComputerId: null,
        }),
      },
      modelUsageRecord: {
        findUnique: async () => null,
        create: async ({ data }: { data: Record<string, unknown> }) => {
          createdRows.push(data);
          return data;
        },
      },
    };

    const personalResult = await persistUsageReportedEvent(personalChildTx as never, {
      runId: "child-run-1",
      botId: "child-bot-computer-use",
      event: {
        type: "usage.reported",
        invocationId: "inv-subagent-personal-1",
        runtimeEngine: "pi",
        providerId: "openai",
        modelId: "gpt-5",
        usageStatus: "known",
        inputTokens: 1500,
        cachedInputTokens: 300,
        outputTokens: 200,
        reasoningTokens: 0,
        occurredAt: "2026-12-16T02:00:00.000Z",
      },
    });
    expect(personalResult).toEqual({ created: true, updated: false });
    expect(createdRows[0]).toMatchObject({
      invocationId: "inv-subagent-personal-1",
      spaceMode: "personal",
      spaceId: "personal",
      botId: "parent-bot-1",
      runId: "child-run-1",
      capability: "automation",
      taskType: "cloud_computer",
      inputTokens: 1500,
      cachedInputTokens: 300,
      outputTokens: 200,
    });

    // Enterprise space subagent -> inherits parentBotId, enterprise space, ownerUserId, and ownershipEpoch
    const enterpriseChildTx = {
      bot: {
        findUnique: async () => ({
          spaceType: "personal",
          enterpriseId: null,
          ownerUserId: null,
          ownershipEpoch: 1,
          runtimeEngine: "pi",
          runtimeAdapterId: null,
          environmentMode: "default_shared",
          subagentIdentity: {
            subagentType: "executor",
            parentBotId: "ent-parent-bot-1",
            parentBot: {
              spaceType: "enterprise",
              enterpriseId: "ent-acme",
              ownerUserId: "emp-77",
              ownershipEpoch: 5,
              runtimeEngine: "pi",
              runtimeAdapterId: null,
              environmentMode: "default_shared",
            },
          },
        }),
      },
      run: {
        findUnique: async () => ({
          origin: "agent",
          ownershipEpoch: 1,
          runtimeEngine: "pi",
          runtimeAdapterId: null,
          externalSideEffectState: "none",
          inferenceProvider: null,
          inferenceModel: null,
          desktopRequired: false,
          targetComputerId: null,
        }),
      },
      modelUsageRecord: {
        findUnique: async () => null,
        create: async ({ data }: { data: Record<string, unknown> }) => {
          createdRows.push(data);
          return data;
        },
      },
    };

    const entResult = await persistUsageReportedEvent(enterpriseChildTx as never, {
      runId: "child-run-2",
      botId: "child-bot-executor",
      event: {
        type: "usage.reported",
        invocationId: "inv-subagent-ent-1",
        runtimeEngine: "pi",
        usageStatus: "known",
        inputTokens: 500,
        outputTokens: 100,
        occurredAt: "2026-12-16T02:05:00.000Z",
      },
    });
    expect(entResult).toEqual({ created: true, updated: false });
    expect(createdRows[1]).toMatchObject({
      invocationId: "inv-subagent-ent-1",
      spaceMode: "enterprise",
      spaceId: "ent-acme",
      ownerUserId: "emp-77",
      botId: "ent-parent-bot-1",
      ownershipEpoch: 5,
      capability: "chat",
      taskType: null,
    });
  });
});
