import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BotCompactionArchiveStore,
  BotCompactionCoordinator,
  botBackgroundThreshold,
  botPiPersistReserve,
  shouldStartBotSummary,
} from "../../src/bot-compaction";
import { compactionObservation } from "../../src/runtime/compaction";
import { withAgentOutputBudget } from "../../src/runtime/output-budget";
import { withProviderCacheCompat } from "../../src/runtime/provider-cache-compat";
import type { ActiveTurn } from "../../src/runtime/types";

describe("withProviderCacheCompat", () => {
  test("enables session affinity and prompt_cache_key for magpie OpenAI-compatible models", () => {
    type TestModel = {
      provider: string;
      api: string;
      id?: string;
      compat?: Record<string, unknown>;
    };
    const magpieModel = withProviderCacheCompat<TestModel>({
      provider: "magpie-local",
      api: "openai-completions",
      id: "auto/deepseek-v4.1-flash-1214",
    });
    expect(magpieModel.compat).toEqual({
      sendSessionAffinityHeaders: true,
      promptCacheKeyMode: "enabled",
    });

    const renamedMagpie = withProviderCacheCompat<TestModel>(
      {
        provider: "magpie01",
        api: "openai-responses",
        id: "auto/deepseek-v4.1-flash-1214",
      },
      { icon: "magpie" }
    );
    expect(renamedMagpie.compat).toEqual({
      sendSessionAffinityHeaders: true,
      promptCacheKeyMode: "enabled",
    });
  });

  test("preserves explicit compat overrides and leaves unrelated custom providers untouched", () => {
    type TestModel = {
      provider: string;
      api: string;
      compat?: Record<string, unknown>;
    };
    const overridden = withProviderCacheCompat<TestModel>({
      provider: "magpie-local",
      api: "openai-completions",
      compat: { sendSessionAffinityHeaders: false },
    });
    expect(overridden.compat).toEqual({
      sendSessionAffinityHeaders: false,
      promptCacheKeyMode: "enabled",
    });

    const unrelated: TestModel = {
      provider: "custom-proxy",
      api: "openai-completions",
    };
    expect(withProviderCacheCompat(unrelated)).toBe(unrelated);
  });
});

describe("explicit context window limit and compaction percentage", () => {
  test("caps model contextWindow and computes exact percentage trigger thresholds", () => {
    const model = withAgentOutputBudget(
      { contextWindow: 1_048_576, maxTokens: 16_384 },
      { contextWindowLimit: 256_000, compactionRatio: 0.8 }
    );
    expect(model.contextWindow).toBe(256_000);
    expect(model.maxTokens).toBe(16_384);

    // 80% of 256,000 = 204,800
    expect(botBackgroundThreshold(256_000, undefined, 0.8)).toBe(204_800);
    expect(shouldStartBotSummary(204_799, 256_000, undefined, 0.8)).toBe(false);
    expect(shouldStartBotSummary(204_800, 256_000, undefined, 0.8)).toBe(true);
    // Pi triggers when used > window - reserve => 256,000 - 51,201 = 204,799 => used >= 204,800
    expect(botPiPersistReserve(256_000, 0.8)).toBe(51_201);

    // Explicit 95% on 128,000 triggers at exact 121,600 (not clamped by default 10K unused guard)
    expect(botBackgroundThreshold(128_000, undefined, 0.95)).toBe(121_600);

    // Limit larger than model's native contextWindow is clamped to the model's native window
    const clamped = withAgentOutputBudget(
      { contextWindow: 128_000, maxTokens: 16_384 },
      { contextWindowLimit: 512_000, compactionRatio: 0.75 }
    );
    expect(clamped.contextWindow).toBe(128_000);
    expect(botBackgroundThreshold(clamped.contextWindow, undefined, 0.75)).toBe(96_000);
  });

  test("coordinator observes and starts compaction at explicit percentage of capped context", async () => {
    const root = await mkdtemp(join(tmpdir(), "explicit-compaction-ratio-"));
    const coordinator = new BotCompactionCoordinator(new BotCompactionArchiveStore(root), 0);
    const active = {
      contextSessionId: crypto.randomUUID(),
      instructions: "System fixture",
      cwd: root,
      directTextReply: true,
      contextWindowLimit: 300_000,
      compactionRatio: 0.8, // 240,000 tokens
      session: {
        messages: [
          { role: "user", content: "Question" },
          { role: "assistant", content: "Answer", usage: { input: 239_000, output: 1 } },
          { role: "user", content: "Follow-up" },
        ],
        getContextUsage: () => ({ contextWindow: 300_000 }),
        getAllTools: () => [],
        getActiveToolNames: () => [],
      },
    } as unknown as ActiveTurn;

    let summaryCalls = 0;
    const summary = Promise.withResolvers<{ text: string }>();
    const observe = () => ({
      ...compactionObservation(active),
      infer: async () => {
        summaryCalls += 1;
        return summary.promise;
      },
    });

    try {
      const below = observe();
      expect(below.maxTokens).toBe(300_000);
      expect(below.compactionRatio).toBe(0.8);
      // Explicit context policy is not overridden by STREAMING_CHAT_CONTEXT_TARGET (256K).
      expect(below.earlyThreshold).toBeUndefined();
      await coordinator.observe(below);
      expect(summaryCalls).toBe(0);

      // Push measured input across 240,000 (80% of 300,000)
      (active.session as unknown as { messages: Array<Record<string, unknown>> }).messages[1] = {
        role: "assistant",
        content: "Answer",
        usage: { input: 240_000, output: 1 },
      };
      await coordinator.observe(observe());
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(summaryCalls).toBe(1);
    } finally {
      summary.resolve({ text: "Compacted summary" });
      await rm(root, { recursive: true, force: true });
    }
  });
});
