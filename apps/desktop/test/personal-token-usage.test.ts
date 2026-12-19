import { describe, expect, test } from "bun:test";
import type { PersonalTokenUsageDetailsView } from "@outcomego/contracts/model-governance";
import {
  computeRatioPercent,
  formatPersonalTokenUsageSummary,
  formatTokenNumber,
  PERSONAL_USAGE_PERIOD_OPTIONS,
  resolveBotItemDisplay,
  resolveModelItemDisplay,
  TASK_TYPE_LABEL_KEYS,
} from "../src/renderer/components/outcomego/settings/personal-token-usage";

const baseView = (
  overrides: Partial<PersonalTokenUsageDetailsView> = {}
): PersonalTokenUsageDetailsView => ({
  spaceMode: "personal",
  period: "30d",
  bucketGranularity: "day",
  rangeStartAt: "2026-11-17T00:00:00Z",
  rangeEndAt: "2026-12-16T00:00:00Z",
  status: "ready",
  summary: {
    totalTokens: 12500,
    inputTokens: 9000,
    cachedInputTokens: 1500,
    outputTokens: 3500,
    reasoningTokens: 400,
    invocationCount: 8,
    knownInvocationCount: 8,
    unknownInvocationCount: 0,
    notApplicableInvocationCount: 0,
  },
  byPeriod: [],
  byModel: [],
  byBot: [],
  byTaskType: [],
  updatedAt: "2026-12-16T00:00:00Z",
  ...overrides,
});

describe("Spec 018 · Desktop/Web personal token usage summary & breakdown display", () => {
  test("formats ready, partial, empty, and unknown states honestly", () => {
    const t = (key: string, params?: Record<string, string | number>) =>
      params
        ? key.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? ""))
        : key;

    const ready = formatPersonalTokenUsageSummary(baseView(), "en-US", t);
    expect(ready.totalLabel).toBe("12.5K");
    expect(ready.totalExactTitle).toBe("12,500");
    expect(ready.inputLabel).toBe("9,000");
    expect(ready.cachedInputLabel).toBe("Cached 1,500");
    expect(ready.cacheHitBadge).toBe("16.7%");
    expect(ready.cacheHitTooltip).toBe("Cache hit rate: 16.7%");
    expect(ready.outputLabel).toBe("3,500");
    expect(ready.reasoningLabel).toBe("Reasoning 400");
    expect(ready.reasoningBadge).toBe("11.4%");
    expect(ready.reasoningTooltip).toBe("Reasoning share: 11.4%");
    expect(ready.invocationsLabel).toBe("8");
    expect(ready.statusNote).toBeNull();
    expect(ready.isEmpty).toBe(false);

    // Compact K / M / B unit switching boundaries
    expect(formatTokenNumber(9_999, "en-US", t)).toBe("9,999");
    expect(formatTokenNumber(10_000, "en-US", t)).toBe("10K");
    expect(formatTokenNumber(553_254, "en-US", t)).toBe("553.3K");
    expect(formatTokenNumber(4_628_557, "en-US", t)).toBe("4.63M");
    expect(formatTokenNumber(1_250_000_000, "en-US", t)).toBe("1.25B");
    expect(computeRatioPercent(3_742_704, 4_623_340)).toBe(81.0);
    expect(computeRatioPercent(0, 4_623_340)).toBe(0);
    expect(computeRatioPercent(100, 0)).toBeNull();

    const partial = formatPersonalTokenUsageSummary(
      baseView({
        status: "partial",
        summary: {
          ...baseView().summary,
          invocationCount: 10,
          knownInvocationCount: 8,
          unknownInvocationCount: 2,
        },
      }),
      "en-US",
      t
    );
    expect(partial.totalLabel).toBe("12.5K");
    expect(partial.statusNote).toContain("2");

    const empty = formatPersonalTokenUsageSummary(
      baseView({
        status: "empty",
        summary: {
          totalTokens: null,
          inputTokens: null,
          cachedInputTokens: null,
          outputTokens: null,
          reasoningTokens: null,
          invocationCount: 0,
          knownInvocationCount: 0,
          unknownInvocationCount: 0,
          notApplicableInvocationCount: 0,
        },
      }),
      "en-US",
      t
    );
    expect(empty.isEmpty).toBe(true);
    expect(empty.invocationsLabel).toBe("0");

    const unknown = formatPersonalTokenUsageSummary(
      baseView({
        status: "unknown",
        summary: {
          totalTokens: null,
          inputTokens: null,
          cachedInputTokens: null,
          outputTokens: null,
          reasoningTokens: null,
          invocationCount: 3,
          knownInvocationCount: 0,
          unknownInvocationCount: 3,
          notApplicableInvocationCount: 0,
        },
      }),
      "en-US",
      t
    );
    expect(unknown.totalLabel).toBe("Unknown");
    expect(unknown.invocationsLabel).toBe("3");
    expect(unknown.statusNote).toContain("did not return token counts");
  });

  test("resolves model, bot, period, and task type labels cleanly", () => {
    expect(PERSONAL_USAGE_PERIOD_OPTIONS.map((o) => o.value)).toEqual([
      "today",
      "7d",
      "30d",
      "current_month",
      "all",
    ]);
    expect(Object.keys(TASK_TYPE_LABEL_KEYS)).toEqual([
      "chat",
      "routine",
      "cloud_computer",
      "other",
    ]);

    const modelDisplay = resolveModelItemDisplay(
      {
        key: "magpie01::deepseek-v4.1-flash-1214",
        providerId: "magpie01",
        providerName: "magpie01",
        modelId: "deepseek-v4.1-flash-1214",
        modelName: "deepseek-v4.1-flash-1214",
        totalTokens: 500,
        inputTokens: 400,
        cachedInputTokens: 0,
        outputTokens: 100,
        reasoningTokens: 0,
        invocationCount: 1,
        knownInvocationCount: 1,
        unknownInvocationCount: 0,
        notApplicableInvocationCount: 0,
        sharePercent: 100,
      },
      [{ id: "magpie01", name: "Magpie 01" }],
      [{ modelId: "deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash 1214" }]
    );
    expect(modelDisplay.primary).toBe("DeepSeek V4.1 Flash 1214");
    expect(modelDisplay.secondary).toBe("Magpie 01");

    const unknownModel = resolveModelItemDisplay({
      key: "unknown::unknown",
      providerId: null,
      providerName: null,
      modelId: null,
      modelName: null,
      totalTokens: 100,
      inputTokens: 80,
      cachedInputTokens: 0,
      outputTokens: 20,
      reasoningTokens: 0,
      invocationCount: 1,
      knownInvocationCount: 1,
      unknownInvocationCount: 0,
      notApplicableInvocationCount: 0,
      sharePercent: 100,
    });
    expect(unknownModel.primary).toBe("Unknown model");

    expect(
      resolveBotItemDisplay({
        key: "__system__",
        botId: null,
        botName: null,
        deleted: false,
        system: true,
        totalTokens: 100,
        inputTokens: 80,
        cachedInputTokens: 0,
        outputTokens: 20,
        reasoningTokens: 0,
        invocationCount: 1,
        knownInvocationCount: 1,
        unknownInvocationCount: 0,
        notApplicableInvocationCount: 0,
        sharePercent: 100,
      })
    ).toBe("System / Background");

    expect(
      resolveBotItemDisplay({
        key: "__deleted_bot__",
        botId: null,
        botName: null,
        deleted: true,
        system: false,
        totalTokens: 100,
        inputTokens: 80,
        cachedInputTokens: 0,
        outputTokens: 20,
        reasoningTokens: 0,
        invocationCount: 1,
        knownInvocationCount: 1,
        unknownInvocationCount: 0,
        notApplicableInvocationCount: 0,
        sharePercent: 100,
      })
    ).toBe("Deleted bot");
  });
});
