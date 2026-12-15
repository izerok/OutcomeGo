/**
 * Pure presentation logic for the bot activity panel.
 *
 * The server owns status derivation and redaction; everything here only maps
 * the explicit status codes it sends to labels, ordering and elapsed text.
 * Nothing in this module infers a status from titles, colours or position.
 */

export type ActivityStatus =
  | "waiting_approval"
  | "stuck"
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
  "stuck",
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

/** Lower sorts first: waiting on the user, then stuck/failed, then live work. */
export const statusPriority = (status: ActivityStatus): number => {
  switch (status) {
    case "waiting_approval":
      return 0;
    case "stuck":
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

/** English source strings; the i18n catalog carries the translations. */
export const statusLabelKey = (status: ActivityStatus): string => {
  switch (status) {
    case "waiting_approval":
      return "Waiting for your approval";
    case "stuck":
      return "Stuck";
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
  status === "waiting_approval" || status === "stuck" || status === "failed";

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
 * The op a task dialog should open on: waiting, then failed/stuck, then
 * running, then the last op that is not merely queued. -1 for an empty log.
 */
export const defaultOpIndex = (ops: readonly ActivityOpLike[]): number => {
  if (ops.length === 0) return -1;
  const bands: ActivityStatus[][] = [
    ["waiting_approval"],
    ["failed", "stuck"],
    ["running", "verifying"],
  ];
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
  "message_send",
  "send_message",
  "draft_send",
]);

export const isExternalApprovalKind = (kind: string | undefined): boolean =>
  kind !== undefined && EXTERNAL_APPROVAL_KINDS.has(kind);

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
    case "human_action":
      return "Needs you";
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
    case "needs_human_action":
      return "This goal is waiting on an action only you can do. Complete it on the goal page.";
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

/** English source key for a goal status, or null when it is not a known one. */
export const goalStatusLabelKey = (status: string | undefined): string | null => {
  switch (status) {
    case "planning":
      return "Planning";
    case "pending_approval":
      return "Waiting for your approval";
    case "approved":
      return "Approved";
    case "running":
      return "Running";
    case "review_pending":
      return "Submitted · awaiting review";
    case "decision_pending":
      return "Waiting for your decision";
    case "human_action_pending":
      return "Waiting for your action";
    case "paused":
      return "Paused";
    case "failed":
      return "Failed";
    case "completed":
    case "done":
      return "Done";
    case "cancelled":
      return "Stopped";
    default:
      return null;
  }
};

/** English source key for a scheduled task's last result enum, or null. */
export const lastResultLabelKey = (result: string | undefined): string | null => {
  if (result === "completed" || result === "success" || result === "succeeded") return "Done";
  if (result === "skipped") return "Skipped";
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
export const approvalLandingTab = (actionableApprovals: number): "approvals" | "activity" =>
  actionableApprovals > 0 ? "approvals" : "activity";

/* ------------------------------------------------------------------ */
/* Server template copy: exact known strings translate, free text     */
/* (task titles, error text) passes through untouched.                */
/* ------------------------------------------------------------------ */

const PANEL_TEMPLATE_TEXTS: ReadonlySet<string> = new Set([
  // Task status detail lines
  "Queued",
  "Running",
  "Waiting for your approval",
  "Stuck, needs attention",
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
  // Op titles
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
export const panelTemplateLabelKey = (text: string): string | null =>
  PANEL_TEMPLATE_TEXTS.has(text) ? text : null;

const APPROVAL_TITLE_PREFIXES: Record<string, string> = {
  "Approve credential read": "Approve credential read",
  "Approve network policy change": "Approve network policy change",
  "Approve goal": "Approve goal",
  "Goal needs a decision": "Goal needs a decision",
  "Goal needs your action": "Goal needs your action",
  "Review message draft": "Review message draft",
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
