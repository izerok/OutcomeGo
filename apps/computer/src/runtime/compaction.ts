import { fenceToolResults } from "./untrusted-results";
import { imagesBeforeText } from "./user-content-order";
import { repairImageHistory } from "./image-input";
import type {
  ExtensionFactory,
  ModelRuntime,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { convertToLlm } from "@earendil-works/pi-coding-agent";
import type { PiModelRef } from "@outcomego/contracts";
import { isEnterpriseComputerMode, type ModelExecutionGateway } from "../model-execution-gateway";
import type { BotCompactionEvent } from "../bot-compaction";
import {
  type BotCompactionCoordinator,
  type BotMessage,
  type BotObservation,
  botSummaryPrompt,
  type BotSummaryRequest,
  type BotSummaryResult,
  botSummarySystemPrompt,
  botSummaryResponse,
  canonicalJson,
  isValidBotEarlyThreshold,
  estimateBotMeasuredContextTokens,
  sha256,
} from "../bot-compaction";
import { textFromContent } from "./content";
import { isOpenCodeUrl, type OpenCodeRequestOptions } from "../opencode-zen";
import { preparePiToolWireContext, shouldMapPiToolWire } from "./pi-tool-wire";
import { inferenceReasoningOptions } from "./reasoning";
import type { RuntimeTools } from "./tools";
import type { ActiveTurn } from "./types";
import { communicationReminder, openingAcknowledgementGate, outputLimitReminder, owesOutputLimitReminder, promptFingerprint } from "./prompt-context";
import { compactRepeatedDiscovery } from "./discovery-context";
import { DISK_PRESSURE_REMINDER } from "./disk-pressure";
import { INSTALL_NOTICE_TYPE } from "./install-notice";
import { PROCESS_NOTICE_TYPE } from "./process-notice";

const TOO_MANY_MEDIA_MARKERS = [
  "request contained too many images or documents",
  "too many images or documents error",
  "too many images and documents",
  "too much media",
];
// Pi's overflow detector recognizes this phrase, which routes the error into compaction.
const MEDIA_OVERFLOW_NOTE = "context_length_exceeded: too many images or documents";

export const isTooManyMediaError = (message: unknown): boolean =>
  typeof message === "string" && TOO_MANY_MEDIA_MARKERS.some((marker) => message.toLowerCase().includes(marker));

export const modelVisibleSummaryTools = (
  tools: ReadonlyArray<{
    name: string;
    description: string;
    parameters: unknown;
    constrainedSampling?: unknown;
  }>
) =>
  tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    ...(tool.constrainedSampling === undefined
      ? {}
      : { constrainedSampling: tool.constrainedSampling }),
  }));

/** Use one context shape for every summary entry point. */
const STREAMING_CHAT_CONTEXT_TARGET = 256_000;

function compactionThreshold(active: ActiveTurn, maxTokens: number): number | undefined {
  const hasExplicitContextPolicy =
    active.contextWindowLimit !== undefined || active.compactionRatio !== undefined;
  return !hasExplicitContextPolicy && active.directTextReply && maxTokens > STREAMING_CHAT_CONTEXT_TARGET
    ? Math.min(active.compactionEarlyThreshold ?? Infinity, STREAMING_CHAT_CONTEXT_TARGET)
    : active.compactionEarlyThreshold;
}

export function compactionObservation(active: ActiveTurn): Omit<BotObservation, "infer"> {
  const usage = active.session?.getContextUsage();
  const maxTokens = usage?.contextWindow ?? active.session?.model?.contextWindow ?? 0;
  const piMessages =
    active.compactionReadPiMessages?.() ?? ((active.session?.messages ?? []) as BotMessage[]);
  const tools = modelVisibleSummaryTools(
    (active.session?.getAllTools() ?? []).filter((tool) =>
      active.session?.getActiveToolNames().includes(tool.name)
    )
  );
  return {
    contextSessionId: active.contextSessionId,
    piMessages,
    piBoundary: active.compactionReadPiBoundary?.(),
    // Hash and summarize the same system prefix as normal inference. Host
    // progress is persisted in conversation messages and may advance mid-summary.
    systemPrompt: taskProgressBaseInstructions(active.instructions),
    userInfoMessage: active.userInfoMessage,
    usedTokens: active.compactionUsageInvalidated?.() ? null : estimateBotMeasuredContextTokens(piMessages),
    maxTokens,
    modelKey: sha256(canonicalJson({ model: active.modelRef, reasoning: active.reasoning, tools })),
    earlyThreshold: compactionThreshold(active, maxTokens),
    ...(active.compactionRatio !== undefined ? { compactionRatio: active.compactionRatio } : {}),
    tools,
    projectRoot: active.cwd,
    isRootProject: active.isRootProject,
    // Workers have no ReadTranscript, which the transcript guidance points to.
    transcriptPath: active.subagentType ? undefined : active.sessionPath ?? undefined,
    todoUpdate: active.todoUpdate ?? undefined,
  };
}

const responseTokens = (message: BotMessage, includeOutput: boolean): number => {
  const usage = message.usage as Record<string, unknown> | undefined;
  return ["input", "cacheRead", "cacheWrite", ...(includeOutput ? ["output"] : [])].reduce(
    (sum, key) =>
      sum +
      (typeof usage?.[key] === "number" && Number.isFinite(usage[key]) && usage[key] > 0
        ? usage[key]
        : 0),
    0
  );
};

export function compactionExtension(
  compaction: BotCompactionCoordinator,
  inferCompaction: (
    active: ActiveTurn,
    request: BotSummaryRequest,
    signal: AbortSignal
  ) => Promise<BotSummaryResult>,
  sessionManager: SessionManager,
  active: ActiveTurn,
  acknowledgeToolOutcomes?: (messages: BotMessage[]) => Promise<void>,
  history?: import("./compaction-history").CompactionHistory
): { name: string; hidden: boolean; factory: ExtensionFactory } {
  const readPiMessages = history?.read ?? (() => sessionManager.buildSessionContext().messages as BotMessage[]);
  active.compactionReadPiMessages = readPiMessages;
  const appendHostCustomMessage = async (
    customType: string,
    content: string,
    details: Record<string, unknown>
  ): Promise<BotMessage> => {
    if (typeof sessionManager.appendCustomMessageEntry === "function") {
      const id = sessionManager.appendCustomMessageEntry(customType, content, false, details);
      const entry = sessionManager.getEntry(id);
      const timestamp = entry ? Date.parse(entry.timestamp) || Date.now() : Date.now();
      return {
        role: "custom",
        customType,
        content,
        display: false,
        details,
        timestamp,
      } as BotMessage;
    }
    await active.session!.sendCustomMessage(
      { customType, content, display: false, details },
      { triggerTurn: false }
    );
    return active.session!.messages.at(-1)! as BotMessage;
  };
  const infer = (request: BotSummaryRequest, signal: AbortSignal) =>
    inferCompaction(active, request, signal);
  let deferredAutomatic = false;
  let restoredMeasurement = false;
  return {
    name: "outcomego-bot-compaction",
    hidden: true,
    factory: (pi) => {
      pi.on("before_agent_start", async () => ({ systemPrompt: taskProgressBaseInstructions(active.instructions) }));
      // A turn a person opened must acknowledge them before its first work call; the refusal costs one retry.
      pi.on("tool_call", async (event) => {
        await active.directTextDelivery;
        const reason = openingAcknowledgementGate(readPiMessages(), active, event.toolName);
        return reason ? { block: true, reason } : undefined;
      });
      pi.on("context", async (event, ctx) => {
        await active.directTextDelivery;
        if (active.directTextDeliveryNotice && active.session) {
          const content = active.directTextDeliveryNotice;
          active.directTextDeliveryNotice = undefined;
          const appended = await appendHostCustomMessage("outcomego-reply-delivery", content, {
            origin: "host",
          });
          event.messages = [...event.messages, appended as typeof event.messages[number]];
        }
        if (!restoredMeasurement) {
          restoredMeasurement = true;
          const latest = await compaction.latestEvent(active.contextSessionId);
          if (
            latest &&
            !sessionManager
              .getEntries()
              .some(
                (entry) =>
                  entry.type === "custom" &&
                  entry.customType === "outcomego-compaction-usage" &&
                  (entry.data as { compactionId?: string } | undefined)?.compactionId ===
                    latest.compactionId
              )
          )
            active.pendingCompactionMeasurement = {
              compactionId: latest.compactionId,
              epoch: latest.epoch,
            };
        }
        event.messages = imagesBeforeText(event.messages);
        await acknowledgeToolOutcomes?.(event.messages as BotMessage[]);
        if (active.diskPressureEpisode != null && !active.diskPressureReminded && active.session) {
          active.diskPressureReminded = true;
          const appended = await appendHostCustomMessage("outcomego-disk-pressure", DISK_PRESSURE_REMINDER, {
            episode: active.diskPressureEpisode,
            origin: "host",
          });
          event.messages = [...event.messages, appended as typeof event.messages[number]];
        }
        if (active.installNotice && !active.installReminded && active.session) {
          active.installReminded = true;
          const appended = await appendHostCustomMessage(INSTALL_NOTICE_TYPE, active.installNotice.content, {
            episode: active.installNotice.episode,
            origin: "host",
          });
          event.messages = [...event.messages, appended as typeof event.messages[number]];
        }
        if (active.processNotice && !active.processReminded && active.session) {
          active.processReminded = true;
          const appended = await appendHostCustomMessage(PROCESS_NOTICE_TYPE, active.processNotice.content, {
            origin: "host",
          });
          event.messages = [...event.messages, appended as typeof event.messages[number]];
        }
        // Calls cut off at the output limit come back as errors; say why once, before the retry.
        if (owesOutputLimitReminder(readPiMessages(), active) && active.session) {
          active.outputLimitReminded = true;
          const appended = await appendHostCustomMessage("outcomego-output-limit", outputLimitReminder(active), {
            origin: "host",
          });
          event.messages = [...event.messages, appended as typeof event.messages[number]];
        }
        const reminder = communicationReminder(readPiMessages(), active);
        if (reminder && active.session) {
          const appended = await appendHostCustomMessage("outcomego-communication-reminder", reminder.content, {
            kind: reminder.kind,
            origin: "host",
          });
          event.messages = [...event.messages, appended as typeof event.messages[number]];
        }
        const observation = {
          ...compactionObservation(active),
          piMessages: readPiMessages(),
          infer,
        };
        await compaction.observe(observation);
        await compaction.waitForModelCapacity(
          observation,
          ctx?.signal ?? new AbortController().signal
        );
        let messages = await compaction.modelContextMessages({
          ...observation,
        });
        const adopted = compaction.takeProjectedEvent(active.contextSessionId);
        // A mid-loop summary keeps this turn's system prompt and user_info; the
        // next user turn renders them for the new epoch, as in the reference.
        if (adopted) {
          active.compactionEarlyThreshold = undefined;
          publishCompaction(active, adopted);
        }
        active.compactionRequestMessages = structuredClone(readPiMessages());
        messages = compactRepeatedDiscovery(messages);
        const fingerprint = promptFingerprint(
          taskProgressBaseInstructions(active.instructions),
          textFromContent(active.userInfoMessage?.content),
          modelVisibleSummaryTools(
            (active.session?.getAllTools() ?? []).filter((tool) =>
              active.session?.getActiveToolNames().includes(tool.name)
            )
          ),
          Number(
            (active.userInfoMessage?.providerOptions?.cursor as Record<string, unknown> | undefined)
              ?.userInfoSummarizationEpoch ?? 0
          )
        );
        const signature = JSON.stringify(fingerprint);
        if (active.lastPromptFingerprint !== signature) {
          active.lastPromptFingerprint = signature;
          active.queue.push({
            type: "item.completed",
            turnId: active.turnId,
            item: {
              id: `prompt:${active.turnId}:${fingerprint.systemSha}:${fingerprint.userInfoSha}:${fingerprint.toolsSha}`,
              type: "promptFingerprint",
              status: "completed",
              ...fingerprint,
            },
          });
        }
        // Pi captures the system prompt when a turn starts. A progress tool can
        // update the host record during that turn, after a summary was started.
        // Keep the latest snapshot explicitly after a potentially older summary.
        // Persist it once: an ephemeral tail message would move on every model
        // call and invalidate the cached prefix of the growing conversation.
        const progressStart = active.instructions.lastIndexOf(TASK_PROGRESS_START);
        if (active.session && progressStart >= 0 && active.instructions.indexOf(TASK_PROGRESS_END, progressStart) >= 0) {
          const content = `Latest host task record (observations only):\n${active.instructions.slice(progressStart)}`;
          const previous = messages.findLast(message =>
            message.role === "custom" && message.customType === "outcomego-task-progress");
          if (previous?.content !== content) {
            const appended = await appendHostCustomMessage("outcomego-task-progress", content, {
              origin: "host",
            });
            messages = [...messages, appended];
          }
        }
        return { messages: messages as typeof event.messages };
      });
      pi.on("message_start", async (event) => {
        if (event.message.role === "assistant") {
          active.compactionEarlyThreshold = undefined;
          active.compactionUsageSignature = undefined;
        }
        if (event.message.role !== "user" || !active.session) return;
        await compaction.observe({ ...compactionObservation(active), infer });
      });
      pi.on("message_update", async (event) => {
        const update = event.assistantMessageEvent;
        if (!("partial" in update) || !active.compactionRequestMessages) return;
        const partial = update.partial as unknown as BotMessage;
        if (partial.stopReason === "error" || partial.stopReason === "aborted") return;
        const observation = compactionObservation(active);
        const inputTokens = responseTokens(partial, false);
        if (inputTokens <= 0) return;
        // Only consume an explicit provider-reported field. Providers that do
        // not expose it keep the normal headroom policy; no guessed headers.
        const early = partial.earlyCompactionContextTokenThreshold;
        if (isValidBotEarlyThreshold(early, observation.maxTokens) && inputTokens >= early) {
          active.compactionEarlyThreshold = early;
        }
        const earlyThreshold = compactionThreshold(active, observation.maxTokens);
        const signature = `${inputTokens}:${earlyThreshold}`;
        if (signature === active.compactionUsageSignature) return;
        active.compactionUsageSignature = signature;
        await compaction.observe({
          ...observation,
          infer,
          piMessages: active.compactionRequestMessages,
          usedTokens: inputTokens,
          freshUsage: true,
          earlyThreshold,
        });
      });
      pi.on("message_end", async (event) => {
        if (event.message.role !== "assistant" || !active.session) return;
        const message = event.message as unknown as BotMessage;
        // Too many images or documents is recovered like an overflow: Pi summarizes and retries.
        if (message.stopReason === "error" && isTooManyMediaError(message.errorMessage)) {
          compaction.forceReason(active.contextSessionId, "approaching_image_limit");
          return { message: { ...event.message, errorMessage: `${String(message.errorMessage)} (${MEDIA_OVERFLOW_NOTE})` } };
        }
        if (["error", "aborted"].includes(String(message.stopReason))) return;
        const measuredInputTokens = responseTokens(message, false);
        if (measuredInputTokens > 0) history?.acceptUsage();
        if (active.pendingCompactionMeasurement && measuredInputTokens > 0) {
          const measurement = {
            ...active.pendingCompactionMeasurement,
            contextSessionId: active.contextSessionId,
            inputTokens: measuredInputTokens,
            source: "provider",
          };
          sessionManager.appendCustomEntry("outcomego-compaction-usage", measurement);
          console.info(JSON.stringify({ event: "compaction.first_request", ...measurement }));
          active.pendingCompactionMeasurement = undefined;
        }
        const observation = compactionObservation(active);
        const usedTokens = responseTokens(message, true);
        const early = message.earlyCompactionContextTokenThreshold;
        if (
          isValidBotEarlyThreshold(early, observation.maxTokens) &&
          responseTokens(message, false) >= early
        ) {
          active.compactionEarlyThreshold = early;
        }
        // Launch only over settled history, as the reference does at step start: a
        // response with calls waits for the next context hook, after its results.
        if (Array.isArray(message.content) && message.content.some((part) => part?.type === "toolCall")) return;
        await compaction.observe({
          ...observation,
          infer,
          // Pi emits this extension hook before appending the completed message.
          piMessages: [...observation.piMessages, message],
          usedTokens: usedTokens > 0 ? usedTokens : observation.usedTokens,
          freshUsage: usedTokens > 0,
          earlyThreshold: compactionThreshold(active, observation.maxTokens),
        });
      });
      pi.on("session_before_compact", async (event) => {
        deferredAutomatic = false;
        try {
          const observation = compactionObservation(active);
          const prepared = await compaction.beforePiCompaction({
            ...observation,
            piMessages: readPiMessages(),
            readPiMessages,
            reason: event.reason,
            firstKeptEntryId: event.preparation.firstKeptEntryId,
            tokensBefore: observation.usedTokens ?? event.preparation.tokensBefore,
            infer,
            signal: event.signal,
          });
          deferredAutomatic = event.reason !== "manual" && !prepared;
          return prepared ? { compaction: prepared as never } : { cancel: true };
        } catch (error) {
          // Pi swallows hook exceptions and then runs its native summarizer.
          // Explicit cancellation keeps the durable archive coordinate intact.
          console.error("OutcomeGo compaction preparation failed; cancelling Pi compaction", error);
          return { cancel: true };
        }
      });
      pi.on("session_compact", async (event) => {
        // Pi looks up this event's entry by summary text, which may repeat.
        // The durable leaf, and its archive ID, identify the new checkpoint.
        const checkpoint = sessionManager.getLeafEntry();
        const details = checkpoint?.type === "compaction"
          ? checkpoint.details as { outcomegoBotCompaction?: boolean; id?: string } | undefined
          : undefined;
        const staged = await compaction.stagedId(active.contextSessionId);
        if (checkpoint?.type !== "compaction" || !event.fromExtension ||
          details?.outcomegoBotCompaction !== true || details.id !== staged) {
          // An unowned native checkpoint must not change the archive's view.
          // The reader preserves its accepted basis and all later entries.
          readPiMessages();
          console.error("Ignoring unowned Pi compaction for OutcomeGo archive", checkpoint?.id);
          return;
        }
        // Counts always describe the durable transcript, including retry errors.
        // The model projection removes this entire prefix on every entry point.
        const piBaseMessageCount = sessionManager.buildSessionContext().messages.length;
        const adopted = await compaction.afterPiCompaction({
          contextSessionId: active.contextSessionId,
          piBaseMessageCount,
          piBoundary: { leafId: checkpoint.id, compactionEntryId: checkpoint.id },
        });
        if (!adopted) return;
        history?.acceptCompaction(checkpoint.id);
        active.compactionEarlyThreshold = undefined;
        publishCompaction(active, adopted);
      });
      pi.on("session_compact_failed", async () => {
        if (deferredAutomatic) {
          deferredAutomatic = false;
          return;
        }
        await compaction.failCompaction(active.contextSessionId);
      });
    },
  };
}

export async function inferCompaction(
  modelRuntime: ModelRuntime | null,
  resolveModel: (ref: PiModelRef) => NonNullable<ReturnType<ModelRuntime["getModel"]>>,
  customTools: RuntimeTools["customTools"],
  active: ActiveTurn,
  request: BotSummaryRequest,
  signal: AbortSignal,
  gateway?: ModelExecutionGateway
): Promise<BotSummaryResult> {
  if (signal.aborted) throw new DOMException("Compaction aborted", "AbortError");
  if (gateway?.isEnterpriseMode(active.enterprisePolicy) || isEnterpriseComputerMode(active.enterprisePolicy)) {
    const activeGateway = gateway;
    if (!activeGateway) {
      throw new Error("hub_unreachable: ModelExecutionGateway is required for enterprise compaction");
    }
    const prompt = request.external
      ? request.external.prompt
      : `${botSummaryPrompt(request.shorter)}\n\nMessages:\n${JSON.stringify(request.messagesToSummarize)}`;
    const instructions = request.external
      ? request.systemPrompt
      : botSummarySystemPrompt(request.systemPrompt);
    const result = await activeGateway.executeText({
      capability: "compression",
      instructions,
      prompt,
      maxTokens: request.external?.maxTokens,
      enterprisePolicy: active.enterprisePolicy,
      retryBudget: active.retryBudget,
      signal,
      personalExecute: async () => {
        throw new Error("Enterprise compaction cannot use personal execution");
      },
    });
    return botSummaryResponse({
      messages: [
        {
          role: "assistant",
          content: [{ type: "text", text: result.text }],
          stopReason: "stop",
          timestamp: Date.now(),
        } as BotMessage,
      ],
      usage:
        result.usage.usageStatus === "known"
          ? ({
              input: result.usage.inputTokens ?? undefined,
              cacheRead: result.usage.cachedInputTokens ?? undefined,
              output: result.usage.outputTokens ?? undefined,
              reasoning: result.usage.reasoningTokens ?? undefined,
            } as never)
          : undefined,
    });
  }
  if (!modelRuntime) throw new Error("Pi model runtime is not initialized");
  const model = resolveModel(active.modelRef);

  // The summarization wrapper sends the normal model-visible schemas through
  // a stream-only session. Calling the model runtime directly gives us the same
  // surface while making tool execution structurally impossible.
  const opencodeOptions =
    model.provider === "opencode" || isOpenCodeUrl(model.baseUrl)
      ? ({ opencodeCwd: active.cwd } satisfies OpenCodeRequestOptions)
      : {};
  const sessionId = active.session?.sessionId;
  const rawSummaryContext = request.external
    ? null
    : {
        systemPrompt: botSummarySystemPrompt(request.systemPrompt),
        messages: convertToLlm(
          fenceToolResults(await repairImageHistory([
            ...(request.userInfoMessage ? [request.userInfoMessage] : []),
            ...withPendingSummaryResults(request.messagesToSummarize),
            {
              role: "user",
              content: [{ type: "text", text: botSummaryPrompt(request.shorter) }],
              timestamp: Date.now(),
            },
          ] as never)) as never
        ),
        tools: (request.tools ?? modelVisibleSummaryTools(customTools(active))) as never,
      };
  const summaryContext =
    rawSummaryContext && shouldMapPiToolWire(model)
      ? preparePiToolWireContext(rawSummaryContext as never).context
      : rawSummaryContext;
  const result = request.external ? await modelRuntime.completeSimple(
    model,
    {
      systemPrompt: request.systemPrompt,
      messages: [{ role: "user", content: [{ type: "text", text: request.external.prompt }], timestamp: Date.now() }] as never,
      tools: [],
    },
    {
      signal,
      ...(sessionId ? { sessionId } : {}),
      ...inferenceReasoningOptions(model, active.reasoning),
      ...opencodeOptions,
      maxTokens: Math.min(request.external.maxTokens, model.maxTokens || request.external.maxTokens),
    }
  ) : await modelRuntime.completeSimple(
    model,
    summaryContext as never,
    {
      signal,
      ...(sessionId ? { sessionId } : {}),
      ...inferenceReasoningOptions(model, active.reasoning),
      ...opencodeOptions,
    }
  );
  if (signal.aborted) throw new DOMException("Compaction aborted", "AbortError");
  // Pi resolves failed streams to assistant-message values, including partial
  // output. Never let failed prose satisfy the coordinator's success check.
  if (result.stopReason === "aborted")
    throw new DOMException(result.errorMessage ?? "Compaction aborted", "AbortError");
  let responseError: Error | undefined;
  if (result.stopReason === "error" || result.stopReason === "length") {
    responseError = new Error(
      result.errorMessage ??
        (result.stopReason === "length"
          ? "Summary exceeded the output token limit"
          : "Summary provider failed")
    );
    if (result.stopReason === "length") responseError.name = "OutputTokensLimitExceededError";
  }
  // The coordinator owns the special empty-output retry path.
  return botSummaryResponse({
    messages: [result as unknown as BotMessage],
    usage: result.usage as never,
    error: responseError,
  });
}

/** Close only unanswered snapshot calls before Pi can invent error results.
 * This projection never changes the durable tape or the real continuation tail. */
export function withPendingSummaryResults(messages: readonly BotMessage[]): BotMessage[] {
  const answered = new Set(
    messages.flatMap((message) =>
      message.role === "toolResult" && typeof message.toolCallId === "string"
        ? [message.toolCallId]
        : []
    )
  );
  return messages.flatMap((message) => {
    if (message.role !== "assistant" || !Array.isArray(message.content)) return [message];
    const missing = message.content.filter(
      (part) => part?.type === "toolCall" && typeof part.id === "string" && !answered.has(part.id)
    );
    return [
      message,
      ...missing.map((call) => ({
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: [
          {
            type: "text",
            text: "Result pending at the summarization snapshot. No outcome is available yet; this does not establish success or failure.",
          },
        ],
        isError: false,
        timestamp: message.timestamp ?? 0,
      })),
    ];
  });
}

export function publishCompaction(active: ActiveTurn, adopted: BotCompactionEvent): void {
  active.pendingCompactionMeasurement = {
    compactionId: adopted.compactionId,
    epoch: adopted.epoch,
  };
  console.info(
    JSON.stringify({
      event: "compaction.adopted",
      contextSessionId: active.contextSessionId,
      compactionId: adopted.compactionId,
      epoch: adopted.epoch,
      tokensBefore: adopted.tokensBefore,
      estimatedTokensAfter: adopted.tokensAfter,
      startToAdoptionMs: Date.parse(adopted.completedAt) - Date.parse(adopted.startedAt),
      ...adopted.metrics,
    })
  );
  active.queue.push({
    type: "compaction",
    turnId: active.turnId,
    contextSessionId: adopted.contextSessionId,
    compactionId: adopted.compactionId,
    epoch: adopted.epoch,
    reason: adopted.reason,
    prefixDigest: adopted.prefixDigest,
    summaryDigest: adopted.summaryDigest,
    tokensBefore: adopted.tokensBefore,
    tokensAfter: adopted.tokensAfter,
    imageCount: adopted.imageCount,
    turnCount: adopted.turnCount,
    startedAt: adopted.startedAt,
    completedAt: adopted.completedAt,
  });
}
import { TASK_PROGRESS_START, TASK_PROGRESS_END, taskProgressBaseInstructions } from "@outcomego/contracts/task-progress";
