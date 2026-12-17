/**
 * Pure presentation logic for the bot activity panel.
 *
 * The server owns status derivation and redaction; everything here only maps
 * the explicit status codes it sends to labels, ordering and elapsed text.
 * Nothing in this module infers a status from titles, colours or position.
 */

import type { OutcomeStatus } from "@outcomego/contracts/outcome-state";
import type { BotActivitySummary } from "../client/activity-panel-api";
import { outcomeStatusLabels } from "../components/outcomego/outcomes/outcome-status-labels";

export type ActivityStatus =
  | "waiting_approval"
  | "failed"
  | "running"
  | "verifying"
  | "submitted"
  | "idle"
  | "done"
  | "queued"
  | "stopped";

export const ACTIVITY_STATUSES: readonly ActivityStatus[] = [
  "waiting_approval",
  "failed",
  "running",
  "verifying",
  "submitted",
  "idle",
  "done",
  "queued",
  "stopped",
];

export const isActivityStatus = (value: unknown): value is ActivityStatus =>
  typeof value === "string" && (ACTIVITY_STATUSES as readonly string[]).includes(value);

/**
 * Map a status from the wire to one the panel reports. An older server's
 * legacy state is folded into the caller's real-state fallback (waiting when
 * an approval object exists, otherwise running/failed/idle as appropriate);
 * it is never shown as a state of its own.
 */
export const normalizeActivityStatus = (
  value: unknown,
  fallback: ActivityStatus = "idle"
): ActivityStatus => (isActivityStatus(value) ? value : fallback);

/** Lower sorts first: waiting on the user, then failed, then live work. */
export const statusPriority = (status: ActivityStatus): number => {
  switch (status) {
    case "waiting_approval":
      return 0;
    case "failed":
      return 1;
    case "running":
    case "verifying":
      return 2;
    case "queued":
    case "submitted":
      return 3;
    default:
      return 4;
  }
};

/**
 * A task is "waiting_approval" for two different reasons: an approval object is
 * anchored to it (the owner can approve it), or the bot is blocked on the
 * owner's input (sign in, paste a code) with nothing to approve. Only the
 * first is an approval; the second is a request for the owner to act.
 */
export const taskStatusLabelKey = (task: {
  status: ActivityStatus;
  approvalId?: string | undefined;
}): string =>
  task.status === "waiting_approval" && !task.approvalId
    ? "Waiting for you"
    : statusLabelKey(task.status);

/** English source strings; the i18n catalog carries the translations. */
export const statusLabelKey = (status: ActivityStatus): string => {
  switch (status) {
    case "waiting_approval":
      return "Waiting for your approval";
    case "failed":
      return "Failed";
    case "running":
      return "Running";
    case "verifying":
      return "Verifying";
    case "submitted":
      return "Submitted · awaiting review";
    case "done":
      return "Done";
    case "queued":
      return "Queued";
    case "stopped":
      return "Stopped";
    default:
      return "Idle";
  }
};

export const isExceptionStatus = (status: ActivityStatus): boolean =>
  status === "waiting_approval" || status === "failed";

export interface ActivityTaskLike {
  id: string;
  status: ActivityStatus;
  startedAt: string;
  updatedAt: string;
}

/** Exceptions first, then live work, newest first inside each band. */
export const sortActivityTasks = <T extends ActivityTaskLike>(tasks: readonly T[]): T[] =>
  [...tasks].sort((left, right) => {
    const band = statusPriority(left.status) - statusPriority(right.status);
    if (band !== 0) return band;
    return (
      Date.parse(right.updatedAt || right.startedAt) - Date.parse(left.updatedAt || left.startedAt)
    );
  });

export interface ActivityOpLike {
  status: ActivityStatus;
}

/**
 * The op a task drawer should open on: waiting, then failed, then
 * running, then the last op that is not merely queued. -1 for an empty log.
 */
export const defaultOpIndex = (ops: readonly ActivityOpLike[]): number => {
  if (ops.length === 0) return -1;
  const bands: ActivityStatus[][] = [["waiting_approval"], ["failed"], ["running", "verifying"]];
  for (const band of bands) {
    const index = ops.findIndex((op) => band.includes(op.status));
    if (index >= 0) return index;
  }
  for (let index = ops.length - 1; index >= 0; index -= 1) {
    if (ops[index]!.status !== "queued") return index;
  }
  return ops.length - 1;
};

/** Seconds between an ISO timestamp and `nowMs`, clamped at zero. */
export const elapsedSeconds = (sinceIso: string | undefined, nowMs: number): number | null => {
  if (!sinceIso) return null;
  const since = Date.parse(sinceIso);
  if (!Number.isFinite(since)) return null;
  return Math.max(0, Math.floor((nowMs - since) / 1000));
};

/** `26:04` under an hour, `1:02:03` beyond it; tabular digits in the UI. */
export const formatElapsedClock = (totalSeconds: number): string => {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(rest)}` : `${minutes}:${pad(rest)}`;
};

/** Coarse duration for list rows: `40m`, `2h 5m`, `3d`. */
export const formatElapsedCoarse = (totalSeconds: number): string => {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
};

/* ------------------------------------------------------------------ */
/* Approval kinds: the confirm button and the toast must name the     */
/* thing actually being approved; only an external send may say send. */
/* ------------------------------------------------------------------ */

const EXTERNAL_APPROVAL_KINDS: ReadonlySet<string> = new Set([
  "external_send",
  "external_message",
  "external_draft",
  "imessage_send",
  "message_send",
  "send_message",
  "draft_send",
]);

const CHAT_CARD_ACTION_KINDS: ReadonlySet<string> = new Set([
  "user_question",
  "secret_request",
  "user_form",
  "computer_handoff",
]);

export const isExternalApprovalKind = (kind: string | undefined): boolean =>
  kind !== undefined && EXTERNAL_APPROVAL_KINDS.has(kind);

/** True for interactive chat cards that must be answered on the card in chat. */
export const isChatCardActionKind = (kind: string | undefined): boolean =>
  kind !== undefined && CHAT_CARD_ACTION_KINDS.has(kind);

/** English source key for the approve button of one approval kind. */
export const approveActionLabelKey = (kind: string | undefined): string => {
  if (isExternalApprovalKind(kind)) return "Approve and send";
  switch (kind) {
    case "credential_read":
      return "Approve reading";
    case "network_policy":
      return "Approve rules";
    case "outcome_approval":
      return "Approve goal";
    case "outcome_decision":
      return "Approve decision";
    default:
      return "Approve";
  }
};

/** English source key for the success toast of one approval kind. */
export const approvedToastKey = (kind: string | undefined): string => {
  if (isExternalApprovalKind(kind)) return "Approved and sent";
  switch (kind) {
    case "credential_read":
      return "Approved reading";
    case "network_policy":
      return "Approved rules";
    case "outcome_approval":
      return "Approved goal";
    case "outcome_decision":
      return "Approved decision";
    default:
      return "Approved";
  }
};

/** English source key naming the approval category itself. */
export const approvalKindLabelKey = (kind: string | undefined): string => {
  if (isExternalApprovalKind(kind)) return "External send";
  switch (kind) {
    case "credential_read":
      return "Credential read";
    case "network_policy":
      return "Network policy";
    case "outcome_approval":
      return "Goal approval";
    case "outcome_decision":
      return "Goal decision";
    case "outcome_review":
      return "Goal review";
    case "human_action":
      return "Needs you";
    case "user_question":
      return "Needs your choice";
    case "secret_request":
      return "Secret needed";
    case "user_form":
      return "Form to fill";
    case "computer_handoff":
      return "Computer handoff";
    default:
      return "Approval request";
  }
};

/**
 * Guidance copy for a refused decision. The server answers 409 with a stable
 * code when the panel cannot safely decide (a choice to make, rules to verify
 * verbatim, a contract that cannot be rejected here); each code maps to the
 * next step instead of a generic failure. Returns null for anything else so
 * the caller can pass the server's own message through.
 */
export const approvalErrorGuidanceKey = (error: unknown): string | null => {
  const code =
    error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code.replace(/^approval_/, "")
      : "";
  switch (code) {
    case "needs_selection":
      return "Choose which saved login may be read on the approval card in chat.";
    case "needs_verification":
      return "Verify the exact rules on the approval card in chat first, then approve here.";
    case "reject_unsupported":
      return "This can't be rejected here. Edit or cancel it on the goal page.";
    case "needs_choice":
      return "This goal needs a choice between options. Decide it on the goal page.";
    case "needs_review":
      return "This goal is waiting for your review. Inspect and accept it on the goal page.";
    case "needs_human_action":
      return "This goal is waiting on an action only you can do. Complete it on the goal page.";
    case "needs_chat_choice":
      return "Choose an option on the card in chat.";
    case "needs_chat_action":
      return "Handle this request on the card in chat.";
    case "expired":
      return "This approval has expired. Ask the bot to request it again.";
    case "already_decided":
      return "This approval was already decided.";
    case "not_pending":
      return "This goal is no longer waiting for approval.";
    case "not_settled":
      return "The approval didn't settle. Try again in a moment.";
    case "card_missing":
      return "The approval card is no longer available. Ask the bot to request approval again.";
    case "unsupported":
      return "This can't be approved here. Open it on the goal page.";
    case "not_found":
      return "This approval no longer exists.";
    case "decision_unavailable":
      return "Approval decisions aren't available right now. Try again later.";
    default:
      return null;
  }
};

/** HTTP status carried by a client error, when it has one. */
export const errorStatus = (error: unknown): number =>
  error && typeof error === "object" && "status" in error && typeof error.status === "number"
    ? error.status
    : 0;

/** The server's own message for a refused request, when it sent one. */
export const errorMessage = (error: unknown): string | null =>
  error instanceof Error && error.message.trim().length > 0 ? error.message.trim() : null;

/* ------------------------------------------------------------------ */
/* Enum labels: raw server enums never reach the screen untranslated. */
/* ------------------------------------------------------------------ */

/** English source key for one op kind; unknown kinds stay generic. */
export const opKindLabelKey = (kind: string): string => {
  switch (kind) {
    case "command":
    case "shell":
      return "Command";
    case "tool":
      return "Tool call";
    case "file_change":
    case "file":
      return "File change";
    case "agent_message":
    case "message":
      return "Message";
    case "reasoning":
      return "Thinking";
    case "compaction":
      return "Context compaction";
    case "error":
      return "Error";
    case "approval":
      return "Approval";
    case "wait":
      return "Waiting";
    case "browser":
      return "Browser";
    case "search":
      return "Search";
    default:
      return "Step";
  }
};

/** English source key for a goal status, from the same table every goal list uses; null when unknown. */
export const goalStatusLabelKey = (status: string | undefined): string | null =>
  status && Object.hasOwn(outcomeStatusLabels, status)
    ? outcomeStatusLabels[status as OutcomeStatus]
    : null;

/** English source key for a scheduled task's last result enum, or null. */
export const lastResultLabelKey = (result: string | undefined): string | null => {
  if (result === "completed" || result === "success" || result === "succeeded") return "Done";
  if (result === "skipped") return "Skipped";
  // Legacy stored result only; shown as the failure it was.
  if (result === "stuck") return "Failed";
  return isActivityStatus(result) ? statusLabelKey(result) : null;
};

/* ------------------------------------------------------------------ */
/* Headline copy and counts                                            */
/* ------------------------------------------------------------------ */

/**
 * The server headline already starts with its own status word
 * ("等你批准 · 2 项待批"); the client label must not repeat it. Strip leading
 * segments that merely restate the status, in either language, and collapse
 * consecutive repeats.
 */
// Includes the legacy status word an older server may still prefix, so it is
// stripped here and never reaches the screen.
const HEADLINE_STATUS_WORDS: ReadonlySet<string> = new Set([
  "等你批准",
  "卡住",
  "失败",
  "运行中",
  "排队中",
  "已提交",
  "已提交 · 等 review",
  "空闲",
  "Waiting for your approval",
  "Stuck",
  "Failed",
  "Running",
  "Queued",
  "Submitted",
  "Submitted · awaiting review",
  "Idle",
]);

export const headlineRest = (headlineText: string, label: string): string => {
  const parts = headlineText
    .split("·")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  while (parts.length > 0 && (parts[0] === label || HEADLINE_STATUS_WORDS.has(parts[0]!))) {
    parts.shift();
  }
  return parts.filter((part, index) => index === 0 || part !== parts[index - 1]).join(" · ");
};

/**
 * Tasks waiting on the user with no approval object to decide. The server
 * reports them as `waitingTasks` beside the actionable `pendingApprovals`;
 * older payloads fold them into `pendingApprovals`, so fall back to the gap
 * between that count and the queue actually shown, then to the waiting tasks
 * in the list itself.
 */
export const resolveWaitingTasks = (input: {
  explicit?: number | undefined;
  pendingApprovals?: number | undefined;
  approvalCount?: number | undefined;
  waitingTaskCount?: number | undefined;
}): number => {
  if (input.explicit !== undefined) return Math.max(0, Math.floor(input.explicit));
  const fromTasks = Math.max(0, Math.floor(input.waitingTaskCount ?? 0));
  if (input.pendingApprovals !== undefined && input.approvalCount !== undefined) {
    return Math.max(0, input.pendingApprovals - input.approvalCount, fromTasks);
  }
  return fromTasks;
};

/**
 * Where a tap on the floating card or the global entry lands: the approvals
 * queue only when there is an object to decide there, never an empty page
 * for waiting tasks that have no approval object.
 */
/* ------------------------------------------------------------------ */
/* Server template copy: exact known strings translate, free text     */
/* (task titles, error text) passes through untouched.                */
/* ------------------------------------------------------------------ */

const PANEL_TEMPLATE_TEXTS: ReadonlySet<string> = new Set([
  // Task status detail lines
  "Queued",
  "Running",
  "Waiting for your approval",
  "Failed",
  "Submitted · waiting for review",
  "Done",
  "Stopped",
  "Task failed",
  // Fallback task titles by origin
  "Chat task",
  "Background task",
  "Group task",
  "Scheduled run",
  "Event task",
  "Connector task",
  "Resumed task",
  "Broadcast task",
  "Goal task",
  "Goal discussion",
  "Task",
  // Op titles (tool purpose names; internal tool names never appear here)
  "Add an MCP server",
  "Ask for computer help",
  "Ask you to fill a form",
  "Check MCP status",
  "Check a subagent",
  "Check credential status",
  "Check message activity",
  "Check message permissions",
  "Choose an option",
  "Click on a page",
  "Copy a file from the computer",
  "Copy a file to the computer",
  "Create a channel",
  "Create a teammate",
  "Delegate a task",
  "Disconnect a channel",
  "Download a file",
  "Draft a message",
  "Drag on a page",
  "Fetch a message attachment",
  "Fetch a web page",
  "Fill a form",
  "Find contacts",
  "Find message chats",
  "Find on the page",
  "Find tools",
  "Go back a page",
  "Handle a dialog",
  "Hover on a page",
  "Install a plugin",
  "List computers",
  "List credentials",
  "List sections",
  "Manage browser tabs",
  "Message a subagent",
  "Message a teammate",
  "Open a web page",
  "Prepare context",
  "Press a key",
  "React to a message",
  "Read a file",
  "Read a transcript",
  "Read agent activity",
  "Read browser logs",
  "Read chat items",
  "Read the page",
  "Recall memory",
  "Remove an MCP account",
  "Rename an MCP account",
  "Report progress",
  "Report to the main task",
  "Request credential approval",
  "Restart MCP servers",
  "Run command",
  "Run page code",
  "Search messages",
  "Search plugins",
  "Search the web",
  "Send an iMessage",
  "Send message",
  "Set MCP instructions",
  "Share a bot",
  "Sign in to an MCP server",
  "Stop a subagent",
  "Take a screenshot",
  "Type on a page",
  "Uninstall a plugin",
  "Update a channel",
  "Update a routine",
  "Update a skill",
  "Update a teammate",
  "Update avatar",
  "Update form targets",
  "Update memory",
  "Update network policy",
  "Update profile",
  "Update the task list",
  "Upload a file",
  "Use a connector tool",
  "Use the computer",
  "View a plugin",
  "Wait for a command",
  "Wait for the page",
  "Run command",
  "Edit files",
  "Send message",
  "Thinking",
  "Compact context",
  "Run error",
  "Waiting for approval",
  "Call tool",
  "Run step",
]);

/** The i18n key for a known server template string, or null for free text. */
export const panelTemplateLabelKey = (text: string): string | null => {
  // Legacy detail line from an older server; shown as the failure it was.
  if (text === "Stuck, needs attention") return "Failed";
  return PANEL_TEMPLATE_TEXTS.has(text) ? text : null;
};

const APPROVAL_TITLE_PREFIXES: Record<string, string> = {
  "Approve credential read": "Approve credential read",
  "Approve network policy change": "Approve network policy change",
  "Approve goal": "Approve goal",
  "Goal needs a decision": "Goal needs a decision",
  "Goal needs your review": "Goal needs your review",
  "Goal needs your action": "Goal needs your action",
  "Review message draft": "Review message draft",
  "Review text message": "Review text message",
  "Choose an option": "Choose an option",
  "Provide secret": "Provide secret",
  "Fill out form": "Fill out form",
  "Take over computer": "Take over computer",
};

/**
 * Split a templated approval title ("Approve goal · <masked name>") into the
 * translatable prefix key and the masked remainder, or null for free text.
 */
export const approvalTitleParts = (title: string): { key: string; rest: string } | null => {
  const [head, ...rest] = title.split(" · ");
  const key = head ? APPROVAL_TITLE_PREFIXES[head] : undefined;
  return key ? { key, rest: rest.join(" · ") } : null;
};

/** English source key for a proposed network mode, or null when unknown. */
export const networkModeLabelKey = (mode: string | undefined): string | null => {
  switch (mode) {
    case "lan":
      return "Local network only";
    case "allowlist":
      return "Allowlist only";
    case "open":
      return "Open access";
    case "off":
    case "none":
      return "No network access";
    default:
      return null;
  }
};

/* ------------------------------------------------------------------ */
/* Live refresh: which product events can change the panel            */
/* ------------------------------------------------------------------ */

const ACTIVITY_REFRESH_PREFIXES: readonly string[] = [
  "run.",
  "run_item.",
  "approval.",
  "outcome.",
  "goal.",
  "routine.",
  "automation.",
  "bot.",
  "channel.message.",
  "channel.group_tasks.",
  "plugin_work.",
];

/**
 * Whether one product event (from the same SSE stream the chat consumes)
 * can change a task, an approval, a goal or a scheduled run the panel
 * shows. Streaming text deltas are excluded: they change no panel state
 * and would refresh on every token.
 */
export const shouldRefreshActivityForTopic = (topic: string): boolean =>
  topic === "snapshot.required" ||
  ACTIVITY_REFRESH_PREFIXES.some((prefix) => topic.startsWith(prefix));

/**
 * Left-column subtitle for one op: the kind label, unless it merely repeats
 * the title; merged thinking shows its count and span instead. Returns the
 * pieces the row joins with "·"; empty when there is nothing to add.
 */
export const opListSubtitle = (op: {
  kind: string;
  titleKey: string;
  repeatCount?: number;
  durationSeconds?: number | null;
}): { kindKey: string | null; repeatCount: number | null; durationSeconds: number | null } => {
  const duration =
    op.durationSeconds !== null && op.durationSeconds !== undefined && op.durationSeconds > 0
      ? op.durationSeconds
      : null;
  if (op.kind === "reasoning") {
    return {
      kindKey: null,
      repeatCount: (op.repeatCount ?? 1) > 1 ? (op.repeatCount ?? 1) : null,
      durationSeconds: duration,
    };
  }
  const kindKey = opKindLabelKey(op.kind);
  // The purpose title already says it for tool calls, and a kind word the
  // title contains ("Send message" / "Message") adds nothing: show the
  // duration instead of repeating the category.
  const redundant = op.kind === "tool" || op.titleKey.toLowerCase().includes(kindKey.toLowerCase());
  return {
    kindKey: redundant ? null : kindKey,
    repeatCount: null,
    durationSeconds: redundant ? duration : null,
  };
};

/** What needs the owner right now for one bot: approval objects plus tasks waiting on them or failed today. */
export function pendingCountFor(
  summary: Pick<BotActivitySummary, "pendingApprovals" | "waitingTasks"> | undefined
): number {
  return (summary?.pendingApprovals ?? 0) + (summary?.waitingTasks ?? 0);
}
