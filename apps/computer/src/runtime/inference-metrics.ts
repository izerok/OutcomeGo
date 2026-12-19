import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { getOpenAICodexWebSocketDebugStats } from "@earendil-works/pi-ai/api/openai-codex-responses";
import {
  ACP_RUNTIME_ENGINE,
  DEFAULT_RUNTIME_ENGINE,
  isCloudComputerToolName,
  type ComputerEvent,
  type RuntimeEngine,
  type UsageStatus,
} from "@outcomego/contracts";
import { createHash, randomUUID } from "node:crypto";
import type { AcpMeteringMode } from "../model-execution-gateway";

const fingerprint = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value ?? null)).digest("hex").slice(0, 8);

export type UsageReportedComputerEvent = Extract<ComputerEvent, { type: "usage.reported" }>;

export interface InferenceMetricsOptions {
  turnId?: string;
  runtimeEngine?: RuntimeEngine;
  adapterId?: string | null;
  /**
   * Resolves the authoritative Hub invocationId for the active provider step (e.g. step 0 initial
   * lease or step N `/authorize-step` invocationId) so worker usage flush hits Hub idempotency
   * instead of creating duplicate unattributed rows.
   */
  resolveInvocationId?: () => string | null | undefined;
  onUsageReported?: (event: UsageReportedComputerEvent) => void;
}

const optionalNonNegativeTokenCount = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;

/**
 * Builds a content-free structured `usage.reported` ComputerEvent.
 * Missing or unavailable token metrics are strictly emitted as `null` (never coerced to `0`).
 */
export function buildUsageReportedEvent(input: {
  invocationId?: string;
  turnId?: string;
  runtimeEngine?: RuntimeEngine;
  adapterId?: string | null;
  providerId?: string | null;
  modelId?: string | null;
  usedCloudComputerTool?: boolean;
  stopReason?: string | null;
  usage?: {
    input?: unknown;
    cacheRead?: unknown;
    output?: unknown;
    reasoning?: unknown;
  } | null;
  usageStatus?: UsageStatus;
  mediaUnits?: Record<string, number | undefined> | null;
  occurredAt?: string;
}): UsageReportedComputerEvent {
  const rawUsage = input.usage ?? null;
  const inputTokens = optionalNonNegativeTokenCount(rawUsage?.input);
  const cachedInputTokens = optionalNonNegativeTokenCount(rawUsage?.cacheRead);
  const outputTokens = optionalNonNegativeTokenCount(rawUsage?.output);
  const reasoningTokens = optionalNonNegativeTokenCount(rawUsage?.reasoning);

  const hasAnyTokenMetric =
    inputTokens !== null ||
    cachedInputTokens !== null ||
    outputTokens !== null ||
    reasoningTokens !== null;
  const isSyntheticZeroErrorUsage =
    (input.stopReason === "error" || input.stopReason === "aborted") &&
    (inputTokens ?? 0) === 0 &&
    (cachedInputTokens ?? 0) === 0 &&
    (outputTokens ?? 0) === 0 &&
    (reasoningTokens ?? 0) === 0;

  let usageStatus: UsageStatus;
  if (input.usageStatus === "not_applicable") {
    usageStatus = "not_applicable";
  } else if (input.usageStatus === "unknown" || !hasAnyTokenMetric || isSyntheticZeroErrorUsage) {
    usageStatus = "unknown";
  } else {
    usageStatus = "known";
  }

  const providerId =
    typeof input.providerId === "string" && input.providerId.trim()
      ? input.providerId.trim()
      : input.providerId === null
        ? null
        : undefined;
  const modelId =
    typeof input.modelId === "string" && input.modelId.trim()
      ? input.modelId.trim()
      : input.modelId === null
        ? null
        : undefined;

  return {
    type: "usage.reported",
    ...(input.turnId ? { turnId: input.turnId } : {}),
    invocationId: input.invocationId ?? randomUUID(),
    runtimeEngine: input.runtimeEngine ?? DEFAULT_RUNTIME_ENGINE,
    ...(input.adapterId !== undefined ? { adapterId: input.adapterId } : {}),
    ...(providerId !== undefined ? { providerId } : {}),
    ...(modelId !== undefined ? { modelId } : {}),
    ...(input.usedCloudComputerTool === true ? { usedCloudComputerTool: true } : {}),
    usageStatus,
    inputTokens: usageStatus === "known" ? inputTokens : null,
    cachedInputTokens: usageStatus === "known" ? cachedInputTokens : null,
    outputTokens: usageStatus === "known" ? outputTokens : null,
    reasoningTokens: usageStatus === "known" ? reasoningTokens : null,
    ...(input.mediaUnits !== undefined ? { mediaUnits: input.mediaUnits } : {}),
    occurredAt: input.occurredAt ?? new Date().toISOString(),
  };
}

/**
 * Maps an ACP adapter metering mode into the canonical `UsageStatus` vocabulary:
 * - `exact` -> `"known"`
 * - `delayed` -> `"unknown"`
 * - `seat_based` -> `"not_applicable"`
 */
export function usageStatusForAcpMeteringMode(meteringMode: AcpMeteringMode): UsageStatus {
  if (meteringMode === "exact") return "known";
  if (meteringMode === "seat_based") return "not_applicable";
  return "unknown";
}

/**
 * Builds a structured `usage.reported` ComputerEvent for an ACP runtime invocation.
 * Missing, delayed, or seat-based metrics strictly emit `null` (never coerced to `0`).
 */
export function buildAcpUsageReportedEvent(input: {
  invocationId?: string;
  turnId?: string;
  adapterId?: string | null;
  providerId?: string | null;
  modelId?: string | null;
  usedCloudComputerTool?: boolean;
  meteringMode: AcpMeteringMode;
  usageStatus?: UsageStatus;
  inputTokens?: unknown;
  cachedInputTokens?: unknown;
  outputTokens?: unknown;
  reasoningTokens?: unknown;
  mediaUnits?: Record<string, number | undefined> | null;
  occurredAt?: string;
}): UsageReportedComputerEvent {
  const mappedStatus =
    input.usageStatus ?? usageStatusForAcpMeteringMode(input.meteringMode);
  return buildUsageReportedEvent({
    invocationId: input.invocationId,
    turnId: input.turnId,
    runtimeEngine: ACP_RUNTIME_ENGINE,
    adapterId: input.adapterId,
    providerId: input.providerId,
    modelId: input.modelId,
    usedCloudComputerTool: input.usedCloudComputerTool,
    usageStatus: mappedStatus,
    usage:
      mappedStatus === "known"
        ? {
            input: input.inputTokens,
            cacheRead: input.cachedInputTokens,
            output: input.outputTokens,
            reasoning: input.reasoningTokens,
          }
        : null,
    mediaUnits: input.mediaUnits,
    occurredAt: input.occurredAt,
  });
}

/** Content-free timings and structured usage reporting: never log prompts, output, headers, or credentials. */
export function inferenceMetricsExtension(
  runId: string,
  options: InferenceMetricsOptions = {}
): {
  name: string;
  hidden: boolean;
  factory: ExtensionFactory;
} {
  return {
    name: "outcomego-inference-metrics",
    hidden: true,
    factory(pi) {
      let request: Record<string, unknown> | null = null;
      let invocationId = "";
      let activeProviderId: string | null = null;
      let activeModelId: string | null = null;
      let startedAt = 0;
      let firstDeltaMs: number | null = null;
      let firstTextDeltaMs: number | null = null;
      let ordinal = 0;
      let updates = 0;
      let lastUpdateAt = 0;
      let textCharacters = 0;
      let thinkingCharacters = 0;
      let toolArgumentCharacters = 0;
      let progressTimer: ReturnType<typeof setInterval> | undefined;
      const stopProgress = () => {
        if (progressTimer !== undefined) clearInterval(progressTimer);
        progressTimer = undefined;
      };
      const progress = () => ({
        updates, textCharacters, thinkingCharacters, toolArgumentCharacters,
        lastUpdateMs: updates ? Math.round(lastUpdateAt - startedAt) : null,
        idleMs: Math.round(performance.now() - (updates ? lastUpdateAt : startedAt)),
      });
      pi.on("before_provider_request", (event, ctx) => {
        const payload = event.payload as {
          model?: string;
          reasoning?: { effort?: string };
          service_tier?: string;
          input?: unknown[];
          messages?: unknown[];
          tools?: unknown[];
          instructions?: unknown;
          system?: unknown;
          systemInstruction?: unknown;
          config?: { systemInstruction?: unknown; tools?: unknown[] };
          parallel_tool_calls?: boolean;
        };
        stopProgress();
        startedAt = performance.now();
        firstDeltaMs = null;
        firstTextDeltaMs = null;
        updates = textCharacters = thinkingCharacters = toolArgumentCharacters = 0;
        lastUpdateAt = startedAt;
        invocationId = randomUUID();
        const ctxModel = (ctx as { model?: { provider?: unknown; id?: unknown } }).model;
        activeProviderId =
          typeof ctxModel?.provider === "string" && ctxModel.provider.trim()
            ? ctxModel.provider.trim()
            : null;
        activeModelId =
          typeof ctxModel?.id === "string" && ctxModel.id.trim()
            ? ctxModel.id.trim()
            : typeof payload.model === "string" && payload.model.trim()
              ? payload.model.trim()
              : null;
        request = {
          runId,
          invocationId,
          ordinal: ++ordinal,
          model: payload.model,
          reasoning: payload.reasoning?.effort,
          serviceTier: payload.service_tier ?? "provider_default",
          inputItems: payload.input?.length ?? payload.messages?.length,
          toolCount: payload.tools?.length,
          systemPromptHash: fingerprint(payload.instructions ?? payload.system ?? payload.systemInstruction ??
            payload.config?.systemInstruction ?? (payload.messages ?? payload.input)?.filter(
              (item) => {
                const role = (item as { role?: string } | null)?.role;
                return role === "system" || role === "developer";
              }
            )),
          toolsHash: fingerprint(payload.tools ?? payload.config?.tools),
          parallelToolCalls: payload.parallel_tool_calls,
          sessionId: ctx.sessionManager.getSessionId(),
        };
        console.info(JSON.stringify({ event: "inference.started", ...request }));
        progressTimer = setInterval(() => {
          if (request) console.info(JSON.stringify({ event: "inference.progress", ...request,
            durationMs: Math.round(performance.now() - startedAt), ...progress() }));
        }, 30_000);
        progressTimer.unref?.();
      });
      pi.on("message_update", (event) => {
        if (!request) return;
        updates++;
        lastUpdateAt = performance.now();
        const delta = event.assistantMessageEvent;
        // Count only lengths; never retain or emit streamed content, including
        // reasoning and partial tool arguments which may contain private data.
        if (delta?.type === "text_delta") {
          textCharacters += delta.delta.length;
          if (delta.delta.length > 0 && firstTextDeltaMs === null) {
            firstTextDeltaMs = Math.round(lastUpdateAt - startedAt);
            console.info(JSON.stringify({ event: "inference.first_text_delta", ...request, firstTextDeltaMs }));
          }
        }
        if (delta?.type === "thinking_delta") thinkingCharacters += delta.delta.length;
        if (delta?.type === "toolcall_delta") toolArgumentCharacters += delta.delta.length;
        const hasOutput = (delta?.type === "text_delta" || delta?.type === "thinking_delta"
          || delta?.type === "toolcall_delta") && delta.delta.length > 0;
        if (hasOutput && firstDeltaMs === null) {
          firstDeltaMs = Math.round(performance.now() - startedAt);
          console.info(JSON.stringify({ event: "inference.first_delta", ...request, firstDeltaMs }));
        }
      });
      pi.on("message_end", (event) => {
        if (!request || event.message.role !== "assistant") return;
        stopProgress();
        const message = event.message as typeof event.message & {
          provider?: unknown;
          model?: unknown;
        };
        const usedCloudComputerTool = message.content.some(
          (part) => part.type === "toolCall" && isCloudComputerToolName(part.name)
        );
        const resolvedProviderId =
          typeof message.provider === "string" && message.provider.trim()
            ? message.provider.trim()
            : activeProviderId;
        const resolvedModelId =
          typeof message.model === "string" && message.model.trim()
            ? message.model.trim()
            : activeModelId;
        const authoritativeInvocationId = options.resolveInvocationId?.()?.trim() || "";
        const resolvedInvocationId = authoritativeInvocationId || invocationId || randomUUID();
        const usageEvent = buildUsageReportedEvent({
          invocationId: resolvedInvocationId,
          turnId: options.turnId ?? runId,
          runtimeEngine: options.runtimeEngine,
          adapterId: options.adapterId,
          ...(resolvedProviderId ? { providerId: resolvedProviderId } : {}),
          ...(resolvedModelId ? { modelId: resolvedModelId } : {}),
          ...(usedCloudComputerTool ? { usedCloudComputerTool: true } : {}),
          stopReason: message.stopReason,
          usage: message.usage,
        });
        console.info(
          JSON.stringify({
            event: "inference.metrics",
            ...request,
            invocationId: resolvedInvocationId,
            durationMs: Math.round(performance.now() - startedAt),
            firstDeltaMs,
            firstTextDeltaMs,
            responseId: message.responseId,
            ...progress(),
            stopReason: message.stopReason,
            usageStatus: usageEvent.usageStatus,
            inputTokens: usageEvent.inputTokens,
            cachedInputTokens: usageEvent.cachedInputTokens,
            outputTokens: usageEvent.outputTokens,
            reasoningTokens: usageEvent.reasoningTokens,
            toolCalls: message.content.filter((part) => part.type === "toolCall").length,
            transport: getOpenAICodexWebSocketDebugStats(String(request.sessionId)),
          })
        );
        options.onUsageReported?.(usageEvent);
        request = null;
        invocationId = "";
      });
      const stop = () => { stopProgress(); request = null; invocationId = ""; };
      pi.on("agent_end", stop);
      pi.on("session_shutdown", stop);
    },
  };
}
