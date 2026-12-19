import { describe, expect, test } from "bun:test";
import {
  ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR,
  MODEL_CAPABILITY_SLOTS,
  MODEL_ERROR_CATEGORIES,
  PERSONAL_ENTERPRISE_TOKEN_USAGE_ALLOWED_KEYS,
  classifyUsageTaskType,
  isCloudComputerToolName,
  normalizeUsageStatusFromAdapter,
  parsePersonalTokenUsageDetailsView,
  sanitizePersonalEnterpriseTokenUsageView,
  type AcpRuntimeAdmissionEntry,
  type EnterpriseModelInvocationEnvelope,
  type RetryBudget,
  type UsageReportEvent,
} from "../src/model-governance";
import { parseComputerEvent } from "../src/service-protocol";

describe("model-governance contracts", () => {
  test("strictly allow-lists PersonalEnterpriseTokenUsageView and never coerces unknown usage to 0", () => {
    const sanitizedReady = sanitizePersonalEnterpriseTokenUsageView({
      spaceMode: "enterprise",
      spaceId: "ent_001",
      status: "ready",
      totalTokens: 12345,
      inputTokens: 10000,
      outputTokens: 2345,
      windowLabel: "2026-12",
      updatedAt: "2026-12-15T10:00:00Z",
      // Forbidden fields that must be stripped
      providerId: "openai",
      modelId: "gpt-5",
      accountId: "acct-secret",
      cost: 12.34,
      budget: 500,
      quotaLimit: 1000000,
      otherUserId: "emp_bob",
    });

    expect(sanitizedReady).toEqual({
      spaceMode: "enterprise",
      spaceId: "ent_001",
      status: "ready",
      totalTokens: 12345,
      inputTokens: 10000,
      outputTokens: 2345,
      windowLabel: "2026-12",
      updatedAt: "2026-12-15T10:00:00Z",
    });

    const allowed = new Set<string>(PERSONAL_ENTERPRISE_TOKEN_USAGE_ALLOWED_KEYS);
    for (const key of Object.keys(sanitizedReady)) {
      expect(allowed.has(key)).toBe(true);
    }

    // Unknown or updating status must never coerce missing counts to 0
    const unknownView = sanitizePersonalEnterpriseTokenUsageView({
      spaceId: "ent_001",
      status: "unknown",
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      windowLabel: "2026-12",
    });
    expect(unknownView.status).toBe("unknown");
    expect(unknownView.totalTokens).toBeNull();
    expect(unknownView.inputTokens).toBeNull();
    expect(unknownView.outputTokens).toBeNull();

    // Ready without numeric totalTokens degrades honestly to unknown
    const readyMissingTokens = sanitizePersonalEnterpriseTokenUsageView({
      spaceId: "ent_001",
      status: "ready",
      totalTokens: null,
      windowLabel: "2026-12",
    });
    expect(readyMissingTokens.status).toBe("unknown");
    expect(readyMissingTokens.totalTokens).toBeNull();
  });

  test("normalizes adapter usage statuses and covers full capability/error vocabularies", () => {
    expect(normalizeUsageStatusFromAdapter("exact")).toBe("known");
    expect(normalizeUsageStatusFromAdapter("delayed")).toBe("unknown");
    expect(normalizeUsageStatusFromAdapter("known")).toBe("known");
    expect(normalizeUsageStatusFromAdapter("unknown")).toBe("unknown");
    expect(normalizeUsageStatusFromAdapter("not_applicable")).toBe("not_applicable");

    expect(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR).toBe("enterprise_model_managed_by_hub");
    expect(MODEL_CAPABILITY_SLOTS).toContain("realtime_stt");
    expect(MODEL_CAPABILITY_SLOTS).toContain("realtime_tts");
    expect(MODEL_CAPABILITY_SLOTS).toContain("transcription");
    expect(MODEL_CAPABILITY_SLOTS).toContain("image_gen");
    expect(MODEL_CAPABILITY_SLOTS).toContain("automation");
    expect(MODEL_CAPABILITY_SLOTS).toContain("background");
    expect(MODEL_CAPABILITY_SLOTS).toContain("compression");
    expect(MODEL_ERROR_CATEGORIES).toContain("budget_exhausted");
    expect(MODEL_ERROR_CATEGORIES).toContain("paused_needs_verification");
  });

  test("validates usage.reported, side_effect.recorded, and pause turn.completed computer events", () => {
    const usageEvent = parseComputerEvent({
      type: "usage.reported",
      invocationId: "01941234-5678-7abc-8def-0123456789ab",
      runtimeEngine: "acp",
      adapterId: "corp-acp-v1",
      usageStatus: "unknown",
      inputTokens: null,
      outputTokens: null,
      occurredAt: "2026-12-15T10:00:00Z",
    });
    expect(usageEvent.type).toBe("usage.reported");

    const sideEffectEvent = parseComputerEvent({
      type: "side_effect.recorded",
      actionId: "act-1",
      actionType: "send_email",
      classification: "external_side_effect",
      targetSummary: "external recipient",
      status: "pending",
      initiatedAt: "2026-12-15T10:00:00Z",
    });
    expect(sideEffectEvent.type).toBe("side_effect.recorded");

    const pausedTurn = parseComputerEvent({
      type: "turn.completed",
      turnId: "turn-99",
      status: "paused_needs_verification",
      needsVerification: true,
      pauseReason: "external_side_effect_uncertain",
      budgetAction: "pause",
    });
    expect(pausedTurn.type).toBe("turn.completed");

    expect(() =>
      parseComputerEvent({
        type: "usage.reported",
        invocationId: "inv-1",
        usageStatus: "invalid_status",
        occurredAt: "2026-12-15T10:00:00Z",
      })
    ).toThrow("Usage status is invalid");

    expect(() =>
      parseComputerEvent({
        type: "side_effect.recorded",
        actionId: "act-2",
        actionType: "shell",
        classification: "unknown_class",
        status: "pending",
        initiatedAt: "2026-12-15T10:00:00Z",
      })
    ).toThrow("Side effect classification is invalid");
  });

  test("type-checks invocation envelope, retry budget, and ACP admission shapes", () => {
    const retryBudget: RetryBudget = {
      retryOwner: "hub",
      attemptNo: 1,
      maxAttempts: 2,
      allowPiInternalRetries: false,
      allowQueueReplay: false,
    };
    const envelope: EnterpriseModelInvocationEnvelope = {
      invocationId: "inv-1",
      spaceMode: "enterprise",
      spaceId: "ent_001",
      ownerUserId: "emp_alice",
      botId: "00000000-0000-4000-8000-000000000001",
      ownershipEpoch: 1,
      runId: null,
      capability: "chat",
      runtimeEngine: "acp",
      adapterId: "corp-acp",
      costBearer: { enterpriseId: "ent_001", projectId: "proj_alpha" },
      sideEffectPending: false,
      retryBudget,
      modelSourceMode: "hub_managed",
    };
    const admission: AcpRuntimeAdmissionEntry = {
      adapterId: "corp-acp",
      displayName: "Corp ACP",
      modelSourceMode: "hub_managed",
      supportsUsageReporting: true,
      requiresHardBudgetGuard: true,
    };
    const usageReport: UsageReportEvent = {
      invocationId: envelope.invocationId,
      spaceMode: "enterprise",
      spaceId: envelope.spaceId,
      ownerUserId: envelope.ownerUserId,
      botId: envelope.botId,
      ownershipEpoch: envelope.ownershipEpoch,
      runId: envelope.runId,
      capability: envelope.capability,
      runtimeEngine: envelope.runtimeEngine,
      adapterId: admission.adapterId,
      usageStatus: "known",
      inputTokens: 100,
      cachedInputTokens: 20,
      outputTokens: 50,
      reasoningTokens: null,
      costBearer: envelope.costBearer,
      sideEffectPending: false,
      occurredAt: "2026-12-15T10:00:00Z",
    };
    expect(usageReport.usageStatus).toBe("known");
  });

  test("classifies usage task types with deterministic priority (routine > cloud_computer > chat > other)", () => {
    // Routine always wins even if desktop/browser tools were invoked inside the routine
    expect(
      classifyUsageTaskType({
        runOrigin: "routine",
        desktopRequired: true,
        usedCloudComputerTool: true,
      })
    ).toBe("routine");
    expect(classifyUsageTaskType({ runOrigin: "event" })).toBe("routine");
    expect(classifyUsageTaskType({ capability: "routine" })).toBe("routine");

    // Cloud computer wins over normal chat when desktop/browser tools or desktopRequired are used
    expect(
      classifyUsageTaskType({
        runOrigin: "user",
        usedCloudComputerTool: true,
      })
    ).toBe("cloud_computer");
    expect(
      classifyUsageTaskType({
        runOrigin: "user",
        desktopRequired: true,
      })
    ).toBe("cloud_computer");
    expect(
      classifyUsageTaskType({
        runOrigin: "group",
        hasDedicatedComputerTarget: true,
      })
    ).toBe("cloud_computer");
    expect(classifyUsageTaskType({ capability: "computer_use" })).toBe("cloud_computer");

    // Standard chat origins and media capabilities
    expect(classifyUsageTaskType({ runOrigin: "user", capability: "chat" })).toBe("chat");
    expect(classifyUsageTaskType({ runOrigin: "group" })).toBe("chat");
    expect(classifyUsageTaskType({ capability: "transcription" })).toBe("chat");

    // Outcomes, bootstrap, utility, summaries -> other
    expect(classifyUsageTaskType({ runOrigin: "outcome" })).toBe("other");
    expect(classifyUsageTaskType({ runOrigin: "outcome_thread", capability: "planning" })).toBe("other");
    expect(classifyUsageTaskType({ runOrigin: "bootstrap" })).toBe("other");
    expect(classifyUsageTaskType({ capability: "utility" })).toBe("other");

    // Explicit stored taskType takes precedence
    expect(classifyUsageTaskType({ explicitTaskType: "cloud_computer", runOrigin: "user" })).toBe(
      "cloud_computer"
    );

    // Cloud computer tool matcher
    expect(isCloudComputerToolName("browser_navigate")).toBe(true);
    expect(isCloudComputerToolName("screen_click")).toBe(true);
    expect(isCloudComputerToolName("desktop_type")).toBe(true);
    expect(isCloudComputerToolName("computer_desktop")).toBe(true);
    expect(isCloudComputerToolName("web_search")).toBe(false);
    expect(isCloudComputerToolName("read_file")).toBe(false);
  });

  test("validates extended usage.reported fields and parses PersonalTokenUsageDetailsView", () => {
    const extendedEvent = parseComputerEvent({
      type: "usage.reported",
      invocationId: "inv-ext-1",
      providerId: "magpie01",
      modelId: "deepseek-v4.1-flash-1214",
      usedCloudComputerTool: true,
      usageStatus: "known",
      inputTokens: 1200,
      cachedInputTokens: 300,
      outputTokens: 450,
      reasoningTokens: 100,
      occurredAt: "2026-12-16T01:00:00Z",
    });
    expect(extendedEvent.type).toBe("usage.reported");
    if (extendedEvent.type === "usage.reported") {
      expect(extendedEvent.providerId).toBe("magpie01");
      expect(extendedEvent.modelId).toBe("deepseek-v4.1-flash-1214");
      expect(extendedEvent.usedCloudComputerTool).toBe(true);
    }

    const parsed = parsePersonalTokenUsageDetailsView({
      spaceMode: "personal",
      period: "7d",
      bucketGranularity: "day",
      rangeStartAt: "2026-12-10T00:00:00Z",
      rangeEndAt: "2026-12-16T23:59:59Z",
      status: "partial",
      summary: {
        totalTokens: 2050,
        inputTokens: 1500,
        cachedInputTokens: 300,
        outputTokens: 550,
        reasoningTokens: 100,
        invocationCount: 3,
        knownInvocationCount: 2,
        unknownInvocationCount: 1,
        notApplicableInvocationCount: 0,
      },
      byPeriod: [
        {
          bucketKey: "2026-12-16",
          label: "12-16",
          startAt: "2026-12-16T00:00:00Z",
          endAt: "2026-12-16T23:59:59Z",
          totalTokens: 2050,
          inputTokens: 1500,
          cachedInputTokens: 300,
          outputTokens: 550,
          reasoningTokens: 100,
          invocationCount: 3,
          knownInvocationCount: 2,
          unknownInvocationCount: 1,
          notApplicableInvocationCount: 0,
        },
      ],
      byModel: [
        {
          key: "magpie01::deepseek-v4.1-flash-1214",
          providerId: "magpie01",
          providerName: "magpie01",
          modelId: "deepseek-v4.1-flash-1214",
          modelName: "DeepSeek V4.1 Flash 1214",
          totalTokens: 2050,
          inputTokens: 1500,
          cachedInputTokens: 300,
          outputTokens: 550,
          reasoningTokens: 100,
          invocationCount: 3,
          knownInvocationCount: 2,
          unknownInvocationCount: 1,
          notApplicableInvocationCount: 0,
          sharePercent: 100,
        },
      ],
      byBot: [],
      byTaskType: [
        {
          taskType: "cloud_computer",
          totalTokens: 2050,
          inputTokens: 1500,
          cachedInputTokens: 300,
          outputTokens: 550,
          reasoningTokens: 100,
          invocationCount: 3,
          knownInvocationCount: 2,
          unknownInvocationCount: 1,
          notApplicableInvocationCount: 0,
          sharePercent: 100,
        },
      ],
      updatedAt: "2026-12-16T01:00:00Z",
    });

    expect(parsed.status).toBe("partial");
    expect(parsed.summary.totalTokens).toBe(2050);
    expect(parsed.summary.unknownInvocationCount).toBe(1);
    expect(parsed.byTaskType[0]?.taskType).toBe("cloud_computer");

    expect(() =>
      parsePersonalTokenUsageDetailsView({
        spaceMode: "enterprise",
      })
    ).toThrow("personal spaceMode");
  });
});
