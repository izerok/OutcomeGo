/**
 * The bot activity panel projection (specs: activity panel requirements §5–§7).
 * Everything here is derived on the server from Run / RunItem / Routine /
 * approval records and shipped with an explicit status; clients never infer
 * state from titles, colours or the last row. Every text field is masked on
 * the server before it leaves (fixed-length mask, no reveal endpoint).
 */

/** One step inside a task. `title` is a server template, never command text. */
export type PanelOpStatus =
  | "queued"
  | "running"
  | "waiting_approval"
  | "done"
  | "failed"
  | "stopped";

export interface PanelOp {
  id: string;
  /** RunItem kind, plus `approval` for a pending approval anchored to the task. */
  kind: string;
  /** Server-templated action name (verb + object class); no free text, no command. */
  title: string;
  /** Masked detail text (message body, error, file paths). */
  detail?: string;
  /** Masked command skeleton for command ops, capped server-side. */
  command?: string;
  /** Set when `command` hit the server length cap. */
  commandTruncated?: boolean;
  /** Masked output; truncated server-side when `outputTruncated` is set. */
  output?: string;
  outputTruncated?: boolean;
  exitCode?: number;
  status: PanelOpStatus;
  /** Original internal tool name; detail area only, never the list title. */
  toolName?: string;
  /** Consecutive thinking steps merged into this one row, when > 1. */
  repeatCount?: number;
  startedAt: string;
  endedAt?: string;
  approvalId?: string;
}

/** A task is one Run; `submitted` is work handed off and waiting on review/external checks. */
export type PanelTaskStatus = PanelOpStatus | "submitted";

export interface PanelTaskSummary {
  id: string;
  botId: string;
  /** Masked, truncated task title. */
  title: string;
  status: PanelTaskStatus;
  startedAt: string;
  updatedAt: string;
  /** One masked line: what it is doing, why it waits, or how it ended. */
  detailLine: string;
  /** Set when a pending approval object is anchored to this task. */
  approvalId?: string;
  /** Goal this run belongs to, when known; lets clients dedupe goal approvals. */
  outcomeId?: string;
}

/**
 * Bot headline, highest priority first:
 * waiting_approval > failed > running/queued > submitted > idle.
 * Waiting for approval is the only state that waits on the owner.
 */
export type PanelHeadlineStatus =
  | "waiting_approval"
  | "failed"
  | "running"
  | "queued"
  | "submitted"
  | "idle";

export interface PanelBotSummary {
  botId: string;
  /** Masked bot name. */
  name: string;
  headlineStatus: PanelHeadlineStatus;
  /**
   * English source string for the headline; clients translate it (or render
   * from `headlineStatus` + `headlineParams`). Masked.
   */
  headlineText: string;
  /** Structured counts behind the headline, for client-side translation. */
  headlineParams: {
    pendingApprovals: number;
    waitingTasks: number;
    running: number;
  };
  /** When the headline state began (earliest item in the winning tier). */
  sinceAt: string;
  /**
   * Pending approval objects only. Approvals anchored to a cancelled run are
   * excluded (they stay in the queue for cleanup but never report as waiting).
   */
  pendingApprovals: number;
  /**
   * Tasks waiting on the owner with no approval object behind them. Counted
   * separately from `pendingApprovals`; a task linked to an approval object
   * (by task or by goal) is never counted here.
   */
  waitingTasks: number;
  runningCount: number;
}

export interface PanelGlobalSummary {
  /** pendingApprovals + waitingTasks across every bot. */
  pendingTotal: number;
  pendingApprovals: number;
  waitingTasks: number;
}

export interface PanelOverviewResponse {
  global: PanelGlobalSummary;
  bots: PanelBotSummary[];
  generatedAt: string;
  truncated: boolean;
}

export interface PanelScheduledTask {
  /** Routine id. */
  id: string;
  botId: string;
  name: string;
  /** Same as `name`; the field the panel list renders. */
  title: string;
  scheduleText: string;
  nextRunAt: string | null;
  paused: boolean;
  /** Latest execution outcome, or null when it has never run. */
  lastStatus: PanelOpStatus | null;
  /** Same as `lastStatus`. */
  lastResult: PanelOpStatus | null;
  lastRunAt: string | null;
  /** Masked failure/skip reason of the latest execution. */
  lastDetail: string | null;
}

export type PanelApprovalKind =
  | "credential_read"
  | "network_policy"
  | "outcome_approval"
  | "outcome_decision"
  | "outcome_review"
  | "human_action"
  | "external_draft"
  | "imessage_send"
  | "user_question"
  | "secret_request"
  | "user_form"
  | "computer_handoff";

export interface PanelApprovalItem {
  id: string;
  botId: string;
  kind: PanelApprovalKind;
  /** English source string, masked; clients translate it. */
  title: string;
  /** Masked one-line context for the confirmation layer, when known. */
  detail?: string;
  createdAt: string;
  expiresAt: string | null;
  /** Task (run) this approval is anchored to, when known. */
  taskId?: string;
  /** Chat channel holding the backing interactive card, when applicable. */
  channelId?: string;
  /** Chat message id of the backing interactive card, when applicable. */
  messageId?: string;
  /** credential_read: vault instance the read would use, masked. */
  instanceName?: string;
  /** credential_read: how many saved logins match; >1 needs the chat card. */
  candidateCount?: number;
  /** network_policy: proposed mode (e.g. lan / allowlist / open). */
  networkMode?: string;
  /** network_policy: masked one-line summary of the proposed rules. */
  rulesSummary?: string;
  /** outcome_*: masked, truncated contract text the owner is approving. */
  contractSummary?: string;
  /** external_draft / imessage_send: masked recipient (email list or chat target). */
  recipient?: string;
  /** external_draft: masked subject, when the draft has one. */
  subject?: string;
  /** external_draft / imessage_send: masked, truncated draft body preview. */
  bodyPreview?: string;
}

export interface PanelGoalSummary {
  id: string;
  botId: string;
  title: string;
  /** Stored Outcome status, verbatim. */
  status: string;
  detailLine: string;
  updatedAt: string;
}

export interface PanelBotResponse {
  summary: PanelBotSummary;
  scheduled: PanelScheduledTask[];
  /** Today's tasks plus unresolved older ones, anomalies first. */
  today: PanelTaskSummary[];
  earlier: PanelTaskSummary[];
  approvals: PanelApprovalItem[];
  goals: PanelGoalSummary[];
  /** Failed tasks last updated before this no longer count as needing a look. */
  failedSince?: string;
  generatedAt: string;
  truncated: boolean;
}

/** Result of dismissing a finished task from the panel. */
export interface PanelTaskDismissResponse {
  id: string;
  dismissed: true;
}

export interface PanelTaskDetailResponse {
  task: PanelTaskSummary;
  /**
   * Latest ops plus every failed op, chronological. Older non-failed ops
   * beyond the cap are dropped and `truncated` is set.
   */
  ops: PanelOp[];
  truncated: boolean;
  generatedAt: string;
}

/** The three actions the panel offers on one approval object. */
export type PanelApprovalAction = "approve" | "reject" | "undo";

/**
 * The outcome of deciding one approval object from the panel. `status` is the
 * underlying record's status after the decision (approved / denied / expired /
 * the outcome's own status), never a panel-invented state: the panel decides
 * through the same mechanism as the chat card and the goal page, so every
 * entry point converges on one state. Repeating a decision that already
 * landed returns the same terminal status with `idempotent: true` instead of
 * deciding twice; deciding against a landed terminal state is a 409.
 * `pending` stays true only when the object is still in the queue afterwards.
 */
export interface PanelApprovalDecisionResponse {
  id: string;
  /** Same kind vocabulary as PanelApprovalItem. */
  kind: string;
  action: PanelApprovalAction;
  status: string;
  pending: boolean;
  idempotent: boolean;
}
