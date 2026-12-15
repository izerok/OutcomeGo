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
  | "stuck"
  | "stopped";

export interface PanelOp {
  id: string;
  /** RunItem kind, plus `approval` for a pending approval anchored to the task. */
  kind: string;
  /** Server-templated action name (verb + object class); no free text, no command. */
  title: string;
  /** Masked detail text (message body, error, file paths). */
  detail?: string;
  /** Masked command skeleton for command ops. */
  command?: string;
  /** Masked output; truncated server-side when `outputTruncated` is set. */
  output?: string;
  outputTruncated?: boolean;
  exitCode?: number;
  status: PanelOpStatus;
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
}

/**
 * Bot headline, highest priority first:
 * waiting_approval > stuck/failed > running/queued > submitted > idle.
 */
export type PanelHeadlineStatus =
  | "waiting_approval"
  | "stuck"
  | "failed"
  | "running"
  | "queued"
  | "submitted"
  | "idle";

export interface PanelBotSummary {
  botId: string;
  name: string;
  headlineStatus: PanelHeadlineStatus;
  /** Server-templated headline sentence, masked. */
  headlineText: string;
  /** When the headline state began (earliest item in the winning tier). */
  sinceAt: string;
  /** Pending approval objects plus waiting tasks with no approval object. */
  pendingApprovals: number;
  /** Stuck tasks plus recently failed tasks still needing a look. */
  stuckCount: number;
  runningCount: number;
}

export interface PanelGlobalSummary {
  /** pendingApprovals + stuckTotal across every bot. */
  pendingTotal: number;
  pendingApprovals: number;
  stuckTotal: number;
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

export interface PanelApprovalItem {
  id: string;
  botId: string;
  /** credential_read | network_policy | outcome_approval | outcome_decision | human_action */
  kind: string;
  /** Server-templated, masked. */
  title: string;
  /** Masked one-line context for the confirmation layer, when known. */
  detail?: string;
  createdAt: string;
  expiresAt: string | null;
  /** Task (run) this approval is anchored to, when known. */
  taskId?: string;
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
  generatedAt: string;
  truncated: boolean;
}

export interface PanelTaskDetailResponse {
  task: PanelTaskSummary;
  ops: PanelOp[];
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
