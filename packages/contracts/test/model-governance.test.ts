import { describe, expect, test } from "bun:test";
import {
  ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR,
  MODEL_CAPABILITY_SLOTS,
  MODEL_ERROR_CATEGORIES,
  PERSONAL_ENTERPRISE_TOKEN_USAGE_ALLOWED_KEYS,
  normalizeUsageStatusFromAdapter,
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
    expect(MODEL_CAPABILITY_SLOTS).toContain("stt");
    expect(MODEL_CAPABILITY_SLOTS).toContain("tts");
    expect(MODEL_CAPABILITY_SLOTS).toContain("transcription");
    expect(MODEL_CAPABILITY_SLOTS).toContain("image_generate");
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
});
