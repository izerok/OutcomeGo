import { HOST_SCREEN_TOOL_NAME } from "@outcomego/contracts/desktop-capability-names";
import {
  sanitizeHostScreenActionList,
  sanitizeHostScreenEventArgs,
  sanitizeHostScreenMessage,
} from "../host-screen-privacy";

export const textFromContent = (content: unknown): string => {
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (part): part is { type: "text"; text: string } =>
        Boolean(part) &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string"
    )
    .map((part) => part.text)
    .join("");
};

export const thinkingFromContent = (content: unknown): string => {
  if (!Array.isArray(content)) return "";
  return content
    .filter(
      (part): part is { type: "thinking"; thinking: string } =>
        Boolean(part) &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "thinking" &&
        typeof (part as { thinking?: unknown }).thinking === "string"
    )
    .map((part) => part.thinking)
    .join("");
};

export const boundedText = (value: string, limit = 100_000): string =>
  value.length <= limit ? value : `${value.slice(0, limit)}\n… output truncated by OutcomeGo`;

export const safeToolResult = (result: unknown, isError = false): unknown => {
  if (!result || typeof result !== "object") return result;
  const record = result as {
    content?: unknown;
    details?: unknown;
    isError?: unknown;
  };
  const content = Array.isArray(record.content)
    ? record.content.map((part) => {
        if (!part || typeof part !== "object") return part;
        const item = part as Record<string, unknown>;
        if (item.type === "image") {
          return {
            type: "image",
            mimeType: item.mimeType ?? "image/png",
            omitted: true,
          };
        }
        return item.type === "text" && typeof item.text === "string"
          ? { type: "text", text: boundedText(item.text) }
          : item;
      })
    : [];
  return {
    content,
    details: record.details ?? null,
    isError: isError || Boolean(record.isError),
  };
};

export const toolItem = (
  id: string,
  toolName: string,
  args: unknown,
  status: "inProgress" | "completed" | "failed",
  result?: unknown
): Record<string, unknown> => {
  const record = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  if (["bash", "Shell"].includes(toolName)) {
    const toolResult =
      result && typeof result === "object" ? (result as Record<string, unknown>) : null;
    const details =
      toolResult?.details && typeof toolResult.details === "object"
        ? (toolResult.details as Record<string, unknown>)
        : null;
    return {
      type: "commandExecution",
      id,
      command: typeof record.command === "string" ? record.command : "Shell command",
      shellKind: details?.status === "running" ? "background" : "foreground",
      status,
      result,
    };
  }
  if (toolName === "edit" || toolName === "write") {
    return {
      type: "fileChange",
      id,
      tool: toolName,
      path: typeof record.path === "string" ? record.path : null,
      status,
      result,
    };
  }
  if (toolName === HOST_SCREEN_TOOL_NAME) {
    return {
      type: "dynamicToolCall",
      id,
      tool: toolName,
      arguments: sanitizeHostScreenEventArgs(args),
      status,
      result: sanitizeHostScreenEventResult(result, args),
    };
  }
  return {
    type: "dynamicToolCall",
    id,
    tool: toolName === "CallDynamicTool" && record.namespace === "cursor" && record.toolName === "GenerateImage"
      ? "GenerateImage" : toolName,
    arguments: args,
    status,
    result,
  };
};

const sanitizeHostScreenEventDetails = (details: unknown): unknown => {
  if (!details || typeof details !== "object" || Array.isArray(details)) return details ?? null;
  const record = details as Record<string, unknown>;
  const safe: Record<string, unknown> = {};
  if (typeof record.machineId === "string") safe.machineId = record.machineId;
  if (typeof record.label === "string") safe.label = record.label;
  if (Array.isArray(record.actions)) safe.actions = sanitizeHostScreenActionList(record.actions);
  if (record.frame && typeof record.frame === "object" && !Array.isArray(record.frame)) {
    const frame = record.frame as Record<string, unknown>;
    if (
      typeof frame.display === "number" &&
      typeof frame.width === "number" &&
      typeof frame.height === "number" &&
      typeof frame.displays === "number"
    ) {
      safe.frame = {
        display: frame.display,
        width: frame.width,
        height: frame.height,
        displays: frame.displays,
      };
    }
  }
  if (typeof record.coordinateSpace === "string") safe.coordinateSpace = record.coordinateSpace;
  if (typeof record.durationMs === "number" && Number.isFinite(record.durationMs)) safe.durationMs = record.durationMs;
  if (record.result === "ok" || record.result === "error") safe.result = record.result;
  if (typeof record.reasonCode === "string") safe.reasonCode = record.reasonCode;
  return safe;
};

const sanitizeHostScreenEventResult = (result: unknown, args: unknown): unknown => {
  if (result === undefined) return undefined;
  if (typeof result === "string") return sanitizeHostScreenMessage(result, args);
  if (!result || typeof result !== "object") return result;
  const record = result as { content?: unknown; details?: unknown; isError?: unknown };
  const content = Array.isArray(record.content)
    ? record.content.map((part) => {
        if (!part || typeof part !== "object") return part;
        const item = part as Record<string, unknown>;
        if (item.type === "image") {
          return {
            type: "image",
            mimeType: item.mimeType ?? "image/jpeg",
            omitted: true,
          };
        }
        if (item.type === "text" && typeof item.text === "string") {
          return { type: "text", text: sanitizeHostScreenMessage(item.text, args) };
        }
        return item;
      })
    : [];
  return {
    content,
    details: sanitizeHostScreenEventDetails(record.details),
    isError: Boolean(record.isError),
  };
};
