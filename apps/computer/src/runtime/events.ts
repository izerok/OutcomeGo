import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
  mayBeSilentReplyPrefix,
  sanitizeSilentReplyText,
  SEND_TO_USER_TOOL,
  stripLeadingSilentNotes,
} from "@outcomego/contracts";
import { existsSync } from "node:fs";
import type { BotAgentStore } from "../bot-agent-store";
import { isEnterpriseComputerMode } from "../model-execution-gateway";
import { safeToolResult, textFromContent, thinkingFromContent, toolItem } from "./content";
import { observeGraphicalToolResult } from "./graphical-completion";
import type { ActiveTurn } from "./types";

/** Any delivered send/tapback counts as output; only text or a tapback acknowledges the user. */
export function markDelivered(active: ActiveTurn, acknowledgesUser: boolean): void {
  active.sentMessageCount += 1;
  if (acknowledgesUser) active.userAcknowledged = true;
}

export function startAgentMessage(active: ActiveTurn, itemId: string): void {
  if (active.startedItems.has(itemId)) return;
  active.startedItems.add(itemId);
  active.queue.push({
    type: "item.started",
    turnId: active.turnId,
    item: {
      type: "agentMessage",
      id: itemId,
      text: "",
      status: "inProgress",
    },
  });
}

export function attachSession(active: ActiveTurn): void {
  if (
    active.sessionAttached ||
    !active.session ||
    !active.sessionPath ||
    !existsSync(active.sessionPath)
  ) {
    return;
  }
  active.sessionAttached = true;
  const enterprise = isEnterpriseComputerMode(active.enterprisePolicy);
  active.queue.push({
    type: "session.attached",
    runtimeEngine: active.runtimeEngine ?? "pi",
    inferenceProvider: enterprise ? "hub-managed" : active.modelRef.providerId,
    contextSessionId: active.contextSessionId,
    sessionId: active.session.sessionId,
    sessionPath: active.sessionPath,
    model: enterprise
      ? active.subagentType === "computerUse"
        ? "computer_use"
        : "chat"
      : active.modelRef.modelId,
  });
}

export function startReasoning(active: ActiveTurn, itemId: string): void {
  if (active.startedItems.has(itemId)) return;
  active.startedItems.add(itemId);
  active.queue.push({
    type: "item.started",
    turnId: active.turnId,
    item: { type: "reasoning", id: itemId, text: "", status: "inProgress" },
  });
}

export function routeEvent(
  botStore: BotAgentStore | undefined,
  active: ActiveTurn,
  event: AgentSessionEvent,
  deliverAssistantText?: (callId: string, content: string, endTurn: boolean) => Promise<void>
): void {
  if (event.type === "message_start") {
    const message = event.message as { role?: string };
    if (message.role === "assistant") {
      // A refresh applies to the next model response, never its already-emitted siblings.
      if (active.pendingDraftStateRevision) {
        active.draftStateRevision = active.pendingDraftStateRevision;
        active.pendingDraftStateRevision = undefined;
      }
      active.assistantOrdinal += 1;
      active.currentAssistantId = `assistant:${active.runId}:${active.assistantOrdinal}`;
      active.currentReasoningId = `reasoning:${active.runId}:${active.assistantOrdinal}`;
    }
    return;
  }

  if (event.type === "message_update") {
    const update = event.assistantMessageEvent;
    if (update.type === "text_delta" && active.currentAssistantId) {
      if (active.directTextReply && !active.endTurnRequested && !active.pluginAbortController?.signal.aborted) {
        const callId = `text:${active.currentAssistantId}`;
        const rawContent = textFromContent(update.partial.content).trimStart();
        if (rawContent && !mayBeSilentReplyPrefix(rawContent)) {
          const content = stripLeadingSilentNotes(rawContent);
          if (content) {
            active.firstReplyTextAt ??= performance.now();
            active.replyPreview?.observe(callId, content);
            active.speech?.observe(callId, { content });
          }
        }
      }
      startAgentMessage(active, active.currentAssistantId);
      active.queue.push({
        type: "agent.delta",
        turnId: active.turnId,
        itemId: active.currentAssistantId,
        delta: update.delta,
      });
    }
    // Streaming shows an ordinary SendToUser message while it is written; delivery is unchanged.
    if (update.type === "toolcall_delta" && !active.directTextReply && !active.endTurnRequested &&
        !active.pluginAbortController?.signal.aborted) {
      const block = update.partial.content[update.contentIndex];
      // One preview per response: a later send would replace this one before it is saved.
      if (block?.type === "toolCall" && block.name === SEND_TO_USER_TOOL.name &&
          block === update.partial.content.find(part => part.type === "toolCall")) {
        const { type, content, reply_to, channel, to } = block.arguments ?? {};
        if ((type ?? "text") === "text" && !reply_to && !channel && !to) {
          active.firstReplyTextAt ??= performance.now();
          active.replyPreview?.observe(block.id, content);
        } else active.replyPreview?.finish(block.id, true);
      }
    }
    return;
  }

  if (event.type === "message_end") {
    const message = event.message as {
      role?: string;
      content?: unknown;
      stopReason?: string;
      errorMessage?: string;
    };
    if (message.role === "user") {
      if (!active.initialUserStarted) {
        if (active.initialUserClientId) active.session?.sessionManager.appendCustomEntry("outcomego-input-receipt", { messageId: `input:${active.initialUserClientId}` });
        active.initialUserStarted = true;
        active.queue.push({ type: "prompt.delivered", turnId: active.turnId });
      }
      return;
    }
    if (message.role !== "assistant") return;
    // Capture the response's calls before any executes. A send that ends the
    // turn still runs the calls emitted with it, once each; later responses get none.
    active.pendingResponseCalls = new Map();
    active.responseCallEnds = new Map();
    active.failedResponseCalls = [];
    active.failedResponseSends = new Set();
    if (!active.endTurnRequested) {
      active.finishResponseCalls = false;
      if (Array.isArray(message.content)) for (const part of message.content) {
        if (part?.type === "toolCall" && typeof part.id === "string")
          active.pendingResponseCalls.set(part.id, JSON.stringify(part.arguments));
      }
    }
    active.lastStopReason = message.stopReason ?? null;
    active.lastErrorMessage = message.errorMessage ?? null;
    const text = textFromContent(message.content);
    const sanitizedText = sanitizeSilentReplyText(text);
    if (message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "length")
      active.replyPreview?.stop(true);
    if (active.directTextReply && active.currentAssistantId) {
      const callId = `text:${active.currentAssistantId}`;
      const finished = message.stopReason === "stop" || message.stopReason === "toolUse";
      if (sanitizedText && finished && !active.endTurnRequested && !active.pluginAbortController?.signal.aborted) {
        const endTurn = message.stopReason === "stop" && active.pendingResponseCalls.size === 0;
        active.directTextDelivery = deliverAssistantText?.(callId, sanitizedText, endTurn);
      } else {
        active.replyPreview?.finish(callId, true);
        active.speech?.discard(callId);
      }
    }
    void botStore?.appendConversationEnvelope(active.botId, {
      role: "assistant",
      content: message.content,
      stopReason: message.stopReason ?? null,
      contextSessionId: active.contextSessionId,
      turnId: active.turnId,
    });
    if (text && active.currentAssistantId) {
      active.lastAgentMessage = { id: active.currentAssistantId, text };
      startAgentMessage(active, active.currentAssistantId);
      active.queue.push({
        type: "item.completed",
        turnId: active.turnId,
        item: {
          type: "agentMessage",
          id: active.currentAssistantId,
          text,
          status: "completed",
        },
      });
    }
    const thinking = thinkingFromContent(message.content);
    if (thinking && active.currentReasoningId) {
      startReasoning(active, active.currentReasoningId);
      active.queue.push({
        type: "item.completed",
        turnId: active.turnId,
        item: {
          type: "reasoning",
          id: active.currentReasoningId,
          text: thinking,
          status: "completed",
        },
      });
    }
    if (message.stopReason === "error" && message.errorMessage) {
      active.queue.push({
        type: "runtime.error",
        turnId: active.turnId,
        message: message.errorMessage,
        retrying: false,
      });
    }
    return;
  }

  if (event.type === "tool_execution_start") {
    active.narrator?.toolStarted(event.toolName);
    active.toolArgs.set(event.toolCallId, {
      toolName: event.toolName,
      args: event.args,
      responseCall: active.pendingResponseCalls?.get(event.toolCallId) === JSON.stringify(event.args),
    });
    if (active.responseCallEnds && !active.responseCallEnds.has(event.toolCallId)) {
      let settle!: () => void;
      const ended = new Promise<void>((resolve) => { settle = resolve; });
      active.responseCallEnds.set(event.toolCallId, { ended, settle });
    }
    active.queue.push({
      type: "item.started",
      turnId: active.turnId,
      item: toolItem(event.toolCallId, event.toolName, event.args, "inProgress"),
    });
    return;
  }

  if (event.type === "tool_execution_end") {
    const stored = active.toolArgs.get(event.toolCallId);
    const outcome = event.result as {isError?: boolean; content?: unknown} | undefined;
    const failed = event.isError || outcome?.isError === true;
    observeGraphicalToolResult(active, failed, textFromContent(outcome?.content));
    if (stored?.responseCall && failed) active.failedResponseCalls?.push(event.toolCallId);
    active.responseCallEnds?.get(event.toolCallId)?.settle();
    active.queue.push({
      type: "item.completed",
      turnId: active.turnId,
      item: toolItem(
        event.toolCallId,
        stored?.toolName ?? event.toolName,
        stored?.args ?? {},
        event.isError ? "failed" : "completed",
        safeToolResult(event.result, event.isError)
      ),
    });
    active.toolArgs.delete(event.toolCallId);
    return;
  }

  if (event.type === "auto_retry_start") {
    active.queue.push({
      type: "runtime.error",
      turnId: active.turnId,
      message: event.errorMessage,
      retrying: true,
    });
  }
}
