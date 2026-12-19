import { botPersistThreshold } from "../compaction/messages";

export interface AgentContextBudgetOptions {
  contextWindowLimit?: number;
  compactionRatio?: number;
}

/**
 * Applies any explicit context window limit and keeps the advertised output maximum
 * from consuming the conversation's compaction budget.
 */
export function withAgentOutputBudget<T extends { contextWindow: number; maxTokens: number }>(
  model: T,
  options?: AgentContextBudgetOptions
): T {
  if (!Number.isFinite(model.contextWindow) || model.contextWindow <= 0 ||
      !Number.isFinite(model.maxTokens) || model.maxTokens <= 0) return model;
  const effectiveContextWindow =
    typeof options?.contextWindowLimit === "number" &&
    Number.isSafeInteger(options.contextWindowLimit) &&
    options.contextWindowLimit > 0
      ? Math.min(model.contextWindow, options.contextWindowLimit)
      : model.contextWindow;
  // Reserve space above the compaction threshold for a response, rather than
  // requesting the provider's full output capability on every turn.
  // Pi still clamps this further against its per-request input estimate.
  const maxTokens = Math.min(
    model.maxTokens,
    Math.max(
      1,
      Math.floor(
        effectiveContextWindow -
          botPersistThreshold(effectiveContextWindow, undefined, options?.compactionRatio)
      )
    )
  );
  if (effectiveContextWindow === model.contextWindow && maxTokens === model.maxTokens) return model;
  return { ...model, contextWindow: effectiveContextWindow, maxTokens };
}
