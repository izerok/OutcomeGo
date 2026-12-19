const CACHE_COMPAT_APIS = new Set(["openai-completions", "openai-responses"]);

export function isMagpieProvider(providerId: string, icon?: string): boolean {
  const normalized = providerId.trim().toLowerCase();
  return (
    normalized === "magpie" ||
    normalized === "magpie-local" ||
    normalized.startsWith("magpie-local-") ||
    icon?.trim().toLowerCase() === "magpie"
  );
}

/**
 * Enables session-affinity headers and `prompt_cache_key` by default for Magpie gateways
 * speaking OpenAI-compatible wire protocols, while preserving explicit `model.compat` overrides.
 */
export function withProviderCacheCompat<
  T extends {
    provider: string;
    api?: string;
    compat?: Record<string, unknown>;
  },
>(model: T, options?: { icon?: string }): T {
  if (!model.api || !CACHE_COMPAT_APIS.has(model.api)) return model;
  if (!isMagpieProvider(model.provider, options?.icon)) return model;

  const existing = model.compat ?? {};
  const hasAffinity = existing.sendSessionAffinityHeaders !== undefined;
  const hasCacheKeyMode = existing.promptCacheKeyMode !== undefined;
  if (hasAffinity && hasCacheKeyMode) return model;

  return {
    ...model,
    compat: {
      ...existing,
      ...(hasAffinity ? {} : { sendSessionAffinityHeaders: true }),
      ...(hasCacheKeyMode ? {} : { promptCacheKeyMode: "enabled" }),
    },
  };
}
