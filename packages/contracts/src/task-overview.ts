import type { PanelApprovalItem } from "./activity-panel";
import { MISSED_SCHEDULE_REASON_CODE } from "./outcome-inbox-categories";
import type {
  AgentWorkItemStatus,
  HumanWorkItemStatus,
  OutcomeStatus,
  OutcomeStatusFor,
  OutcomeSummary,
  OutcomeUrgency,
  WorkItemExecutorType,
  WorkItemStatus,
} from "./outcomes";
import type { TaskPolicy } from "./task-policy";

/**
 * Display states shared by the activity view, the "needs me" queue, the goal timeline, the calendar and
 * calendar feeds (specs/004.10 design §2.2). Everything here is derived when it is read and never stored;
 * the task state machine and the Outcome status derivation are unchanged.
 *
 * Business numbers (tolerances, retention hours) are never defined in this file. Callers pass them in from the
 * task policy, so changing a policy takes effect without a code change.
 */

// ---------------------------------------------------------------------------
// Requests (Run.requestProgress)
// ---------------------------------------------------------------------------

export type RequestProgressState = "working" | "waiting" | "blocked" | "complete";
export type RequestBlockSource = "user" | "policy" | "tool" | "runtime";

export type RequestDisplayState =
  | "in_progress"
  | "verifying"
  | "waiting"
  | "check_not_fired"
  | "needs_owner"
  | "blocked"
  | "no_follow_up"
  | "completed";

export interface RequestDisplayInput {
  state: RequestProgressState;
  blockSource?: RequestBlockSource | undefined;
  /** How many times the runtime has privately asked the parent to reconcile this request. */
  reconciliations: number;
  /** When the saved check is due. Null when none is recorded. */
  nextCheckAt: Date | null;
}

/**
 * A request is only presented, never changed: "verifying", "no one following up" and "check not fired" are
 * read off fields the request progress record already keeps (design §3.5, property 11).
 */
export function deriveRequestDisplayState(
  input: RequestDisplayInput,
  now: Date,
  policy: { checkOverdueMinutes: number }
): RequestDisplayState {
  switch (input.state) {
    case "working":
      // The runtime moves a request to blocked once its reminders are used up, so any working request that
      // has been reconciled at all is in the verifying stage.
      return input.reconciliations > 0 ? "verifying" : "in_progress";
    case "waiting": {
      if (!input.nextCheckAt) return "waiting";
      const overdueMs = now.getTime() - input.nextCheckAt.getTime();
      return overdueMs > policy.checkOverdueMinutes * 60_000 ? "check_not_fired" : "waiting";
    }
    case "blocked":
      if (input.blockSource === "user" || input.blockSource === "policy") return "needs_owner";
      if (input.blockSource === "runtime") return "no_follow_up";
      return "blocked";
    case "complete":
      return "completed";
  }
}

/** Whether a finished request is still inside the "recently completed" window set by policy. */
export function isRecentlyCompleted(completedAt: Date, now: Date, recentCompletedHours: number): boolean {
  return now.getTime() - completedAt.getTime() <= recentCompletedHours * 3_600_000;
}

// ---------------------------------------------------------------------------
// Work items (bot tasks and human tasks of a goal)
// ---------------------------------------------------------------------------

export type WorkItemDisplayState =
  | WorkItemStatus
  | "waiting_dependency"
  | "scheduled"
  | "deferred"
  | "missed_schedule";

export interface WorkItemDisplayInput {
  executorType: WorkItemExecutorType;
  status: WorkItemStatus;
  statusReason: string | null;
  scheduledAt: Date | null;
  hasUnfinishedDependency: boolean;
}

/** Dependencies count as finished in exactly these states: the same rule the dispatcher uses to release a task. */
const FINISHED_DEPENDENCY_STATUSES: readonly WorkItemStatus[] = ["completed", "accepted"];

export function hasUnfinishedDependency(
  dependsOn: readonly string[],
  statusById: ReadonlyMap<string, WorkItemStatus>
): boolean {
  return dependsOn.some((id) => {
    const status = statusById.get(id);
    return status === undefined || !FINISHED_DEPENDENCY_STATUSES.includes(status);
  });
}

/**
 * Only a queued bot task gets a derived state; every other task keeps its stored status. Scheduled, deferred and
 * missed-schedule are reads of the existing status, reason and date, not new stored states.
 */
export function deriveWorkItemDisplayState(input: WorkItemDisplayInput, now: Date): WorkItemDisplayState {
  if (input.executorType !== "agent" || input.status !== "queued") return input.status;
  if (input.statusReason === MISSED_SCHEDULE_REASON_CODE) return "missed_schedule";
  if (input.scheduledAt && input.scheduledAt.getTime() > now.getTime()) {
    return input.statusReason === "deferred_by_agent" ? "deferred" : "scheduled";
  }
  // A due time that has arrived does not hide a dependency that is still open: the dependency is what holds
  // the task back.
  return input.hasUnfinishedDependency ? "waiting_dependency" : "queued";
}

// ---------------------------------------------------------------------------
// Overdue (an overlay, never a state)
// ---------------------------------------------------------------------------

/** Nothing without a due date is ever overdue; nothing finished is overdue. */
export function isOverdue(dueAt: Date | null, now: Date, finished: boolean): boolean {
  return dueAt !== null && !finished && dueAt.getTime() < now.getTime();
}

export const FINISHED_AGENT_STATUSES: readonly AgentWorkItemStatus[] = ["completed", "failed", "cancelled"];
/** Human work stops being overdue once a receipt is in, or the task is closed. */
export const FINISHED_HUMAN_STATUSES: readonly HumanWorkItemStatus[] = ["submitted", "review_pending", "accepted", "cancelled"];

/** A task is finished for display when nothing more is expected of it: it ended, or the human's receipt is in. */
export function isWorkItemFinished(input: { executorType: WorkItemExecutorType; status: WorkItemStatus }): boolean {
  return input.executorType === "agent"
    ? FINISHED_AGENT_STATUSES.includes(input.status as AgentWorkItemStatus)
    : FINISHED_HUMAN_STATUSES.includes(input.status as HumanWorkItemStatus);
}

/**
 * Whether the owner can still change a task's schedule: a bot task that is waiting its turn, or a person's task until
 * the receipt is in. A preview for deciding whether to offer the control; the server decides and answers 409
 * `schedule_not_editable` (for example when a queued task's turn is already running).
 */
export function isWorkItemScheduleEditable(input: { executorType: WorkItemExecutorType; status: WorkItemStatus }): boolean {
  return input.executorType === "agent" ? input.status === "queued" : !isWorkItemFinished(input);
}

export function isWorkItemOverdue(
  input: { executorType: WorkItemExecutorType; status: WorkItemStatus; dueAt: Date | null },
  now: Date
): boolean {
  return isOverdue(input.dueAt, now, isWorkItemFinished(input));
}

// ---------------------------------------------------------------------------
// Routines
// ---------------------------------------------------------------------------

export type RoutineDisplayState = "running" | "failed" | "skipped" | "paused" | "idle";
export type RoutineExecutionState = "queued" | "running" | "completed" | "failed" | "cancelled" | "skipped";

/** The latest execution decides first; a pause never hides a failure or a run in flight. */
export function deriveRoutineDisplayState(input: {
  pausedAt: Date | null;
  lastExecutionStatus: RoutineExecutionState | null;
}): RoutineDisplayState {
  if (input.lastExecutionStatus === "running" || input.lastExecutionStatus === "queued") return "running";
  if (input.lastExecutionStatus === "failed") return "failed";
  if (input.lastExecutionStatus === "skipped") return "skipped";
  return input.pausedAt ? "paused" : "idle";
}

export type DisplayState = RequestDisplayState | WorkItemDisplayState | RoutineDisplayState;

// ---------------------------------------------------------------------------
// Dates in the owner's time zone
// ---------------------------------------------------------------------------

let dateFormat: Intl.DateTimeFormat | undefined;
let dateFormatZone: string | undefined;

/** The calendar date (YYYY-MM-DD) an instant falls on in a time zone. Calendar and feed all-day items use it. */
export function localDateOf(instant: Date, timeZone: string): string {
  if (!dateFormat || dateFormatZone !== timeZone) {
    dateFormat = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
    dateFormatZone = timeZone;
  }
  const parts = dateFormat.formatToParts(instant);
  const value = (type: string) => parts.find((part) => part.type === type)!.value;
  return `${value("year")}-${value("month")}-${value("day")}`;
}

export type OutcomeTodoAttention = "overdue" | "today" | "follow_up" | "suggested";
/**
 * Why an item is in the overview's "Coming up" list. The first four are the owner's own to-dos; `auto_run` is a bot's
 * one-off scheduled task (`scheduled_once`) that starts by itself at its `scheduledAt`.
 */
export type OutcomeTodoUpcomingReason = "prepare_now" | "due_soon" | "follow_up_soon" | "scheduled_soon" | "auto_run";
export type OutcomeTodoDisplayState = OutcomeStatusFor<"todo"> | "today" | "this_week" | "upcoming" | "unscheduled" | "snoozed" | "follow_up";

export interface OutcomeTodoDigest {
  date: string;
  counts: Record<OutcomeTodoAttention, number>;
  titles: string[];
}

export interface OutcomeTodoAttentionItem {
  key: string;
  attention: OutcomeTodoAttention;
  urgency: OutcomeUrgency;
  since: string;
  outcome: OutcomeSummary;
}

/** One row of the overview's "Coming up" list: an owner to-do or a bot's one-off scheduled task, within the same window. */
export interface OutcomeTodoUpcomingItem {
  key: string;
  reason: OutcomeTodoUpcomingReason;
  /** The timestamp driving this notice (prepareAt, dueAt, followUpAt, or scheduledAt; for `auto_run`, the run time). */
  targetAt: string;
  urgency: OutcomeUrgency;
  outcome: OutcomeSummary;
}

const ATTENTION_RANK: Record<OutcomeTodoAttention, number> = { overdue: 0, today: 1, follow_up: 1, suggested: 2 };
const UPCOMING_RANK: Record<OutcomeTodoUpcomingReason, number> = {
  prepare_now: 0,
  due_soon: 1,
  follow_up_soon: 2,
  scheduled_soon: 3,
  auto_run: 4,
};
const URGENCY_RANK: Record<OutcomeUrgency, number> = { high: 0, normal: 1, low: 2 };

type OutcomeTodoAttentionOrder = Pick<OutcomeTodoAttentionItem, "key" | "attention" | "urgency" | "since">;
type OutcomeTodoUpcomingOrder = Pick<OutcomeTodoUpcomingItem, "key" | "reason" | "urgency" | "targetAt">;

export function compareOutcomeTodoAttention(left: OutcomeTodoAttentionOrder, right: OutcomeTodoAttentionOrder): number {
  return ATTENTION_RANK[left.attention] - ATTENTION_RANK[right.attention] ||
    URGENCY_RANK[left.urgency] - URGENCY_RANK[right.urgency] ||
    left.since.localeCompare(right.since) || left.key.localeCompare(right.key);
}

export function compareOutcomeTodoUpcoming(left: OutcomeTodoUpcomingOrder, right: OutcomeTodoUpcomingOrder): number {
  const leftPrep = left.reason === "prepare_now" ? 0 : 1;
  const rightPrep = right.reason === "prepare_now" ? 0 : 1;
  return leftPrep - rightPrep ||
    left.targetAt.localeCompare(right.targetAt) ||
    UPCOMING_RANK[left.reason] - UPCOMING_RANK[right.reason] ||
    URGENCY_RANK[left.urgency] - URGENCY_RANK[right.urgency] ||
    left.key.localeCompare(right.key);
}

interface OutcomeTodoSchedule {
  status: OutcomeStatusFor<"todo">;
  dueAt: Date | null;
  scheduledAt: Date | null;
  prepareAt?: Date | null;
  snoozeUntil: Date | null;
  followUpAt: Date | null;
}

function addLocalDays(dateYmd: string, days: number): string {
  const shifted = new Date(`${dateYmd}T00:00:00Z`);
  shifted.setUTCDate(shifted.getUTCDate() + days);
  return shifted.toISOString().slice(0, 10);
}

export function deriveOutcomeTodoAttention(input: OutcomeTodoSchedule & { expiresAt: Date | null }, now: Date, timeZone: string): OutcomeTodoAttention | null {
  const { status, dueAt, followUpAt, expiresAt } = input;
  if (input.snoozeUntil && input.snoozeUntil > now) return null;
  if (status === "suggested") return expiresAt && expiresAt <= now ? null : "suggested";
  if (status !== "open" && status !== "waiting") return null;
  if (isOverdue(dueAt, now, false)) return "overdue";
  if (followUpAt && followUpAt <= now) return "follow_up";
  const today = localDateOf(now, timeZone);
  if (dueAt) return localDateOf(dueAt, timeZone) === today ? "today" : null;
  if (status === "open" && input.scheduledAt) return localDateOf(input.scheduledAt, timeZone) <= today ? "today" : null;
  return null;
}

/**
 * To-dos that are not yet in the immediate "needs me" attention queue, but either require advance preparation now
 * (`prepareAt <= now` or `scheduledAt <= today` while `dueAt` is still in the future) or fall within the upcoming
 * lookahead window (`todo.upcomingDays`).
 */
export function deriveOutcomeTodoUpcoming(
  input: OutcomeTodoSchedule,
  now: Date,
  timeZone: string,
  upcomingDays: number,
): { reason: OutcomeTodoUpcomingReason; targetAt: Date } | null {
  const { status, dueAt, scheduledAt, prepareAt = null, snoozeUntil, followUpAt } = input;
  if (status !== "open" && status !== "waiting") return null;
  if (snoozeUntil && snoozeUntil > now) return null;
  if (deriveOutcomeTodoAttention({ ...input, expiresAt: null }, now, timeZone) !== null) return null;

  const today = localDateOf(now, timeZone);
  if (prepareAt && prepareAt <= now) return { reason: "prepare_now", targetAt: prepareAt };
  if (scheduledAt && localDateOf(scheduledAt, timeZone) <= today) return { reason: "prepare_now", targetAt: scheduledAt };

  const horizon = addLocalDays(today, Math.max(1, Math.floor(upcomingDays)));
  if (dueAt && dueAt > now && localDateOf(dueAt, timeZone) <= horizon) {
    return { reason: "due_soon", targetAt: dueAt };
  }
  if (followUpAt && followUpAt > now && localDateOf(followUpAt, timeZone) <= horizon) {
    return { reason: "follow_up_soon", targetAt: followUpAt };
  }

  const upcomingPrep = prepareAt && prepareAt > now && localDateOf(prepareAt, timeZone) <= horizon ? prepareAt : null;
  const upcomingScheduled = scheduledAt && localDateOf(scheduledAt, timeZone) > today && localDateOf(scheduledAt, timeZone) <= horizon
    ? scheduledAt
    : null;
  if (upcomingPrep && upcomingScheduled) {
    return { reason: "scheduled_soon", targetAt: upcomingPrep.getTime() <= upcomingScheduled.getTime() ? upcomingPrep : upcomingScheduled };
  }
  if (upcomingPrep) return { reason: "scheduled_soon", targetAt: upcomingPrep };
  if (upcomingScheduled) return { reason: "scheduled_soon", targetAt: upcomingScheduled };
  return null;
}

export function deriveOutcomeTodoDisplayState(input: OutcomeTodoSchedule, now: Date, timeZone: string): { displayState: OutcomeTodoDisplayState; overdue: boolean } {
  const { status, dueAt, scheduledAt, snoozeUntil, followUpAt } = input;
  const overdue = isOverdue(dueAt, now, status !== "open" && status !== "waiting");
  if (status === "accepted" || status === "cancelled") return { displayState: status, overdue };
  if (snoozeUntil && snoozeUntil > now) return { displayState: "snoozed", overdue };
  if (status === "suggested") return { displayState: "suggested", overdue };
  if (status === "waiting") return { displayState: followUpAt && followUpAt <= now ? "follow_up" : "waiting", overdue };
  const date = dueAt ?? scheduledAt;
  if (!date) return { displayState: "unscheduled", overdue };
  const today = localDateOf(now, timeZone);
  const target = localDateOf(date, timeZone);
  const weekEnd = new Date(`${today}T00:00:00Z`);
  weekEnd.setUTCDate(weekEnd.getUTCDate() + (7 - weekEnd.getUTCDay()) % 7);
  return { displayState: target <= today ? "today" : target <= weekEnd.toISOString().slice(0, 10) ? "this_week" : "upcoming", overdue };
}

// ---------------------------------------------------------------------------
// Shared read models (types only; sources are added by later tasks)
// ---------------------------------------------------------------------------

export const CALENDAR_FEED_KINDS = ["goal_due", "work_item", "human_task", "todo", "follow_up", "routine_run", "scheduled_once", "note"] as const;
export const TIME_ITEM_KINDS = [...CALENDAR_FEED_KINDS, "group_task", "external_event"] as const;
export type TimeItemKind = (typeof TIME_ITEM_KINDS)[number];
export type CalendarFeedKind = (typeof CALENDAR_FEED_KINDS)[number];

export interface CreateCalendarFeedInput {
  name: string;
  kinds: CalendarFeedKind[];
  includeLinks?: boolean;
}

export interface CalendarFeedView {
  id: string;
  name: string;
  kinds: CalendarFeedKind[];
  includeLinks: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface CalendarFeedListResponse {
  items: CalendarFeedView[];
}

export interface CreatedCalendarFeed extends CalendarFeedView {
  url: string;
}

// ---------------------------------------------------------------------------
// CalDAV sync accounts (specs/004.13): the read-write counterpart of the ICS feed above
// ---------------------------------------------------------------------------

/** Most live sync accounts one owner may hold. */
export const CALENDAR_SYNC_ACCOUNT_LIMIT = 20;

export interface CreateCalendarSyncAccountInput {
  name: string;
  kinds: CalendarFeedKind[];
  /** Also publish a task collection of `VTODO`s, the only place a client can mark a to-do done. Default false. */
  includeTasks?: boolean;
  /** Let the client change OutcomeGo through CalDAV. Default false. */
  writable?: boolean;
  includeLinks?: boolean;
}

export type UpdateCalendarSyncAccountInput = Partial<CreateCalendarSyncAccountInput>;

export interface CalendarSyncAccountView {
  id: string;
  name: string;
  kinds: CalendarFeedKind[];
  includeTasks: boolean;
  writable: boolean;
  includeLinks: boolean;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface CalendarSyncAccountListResponse {
  items: CalendarSyncAccountView[];
}

/** Returned once, when an account is created or its password rotated. The password is never shown again. */
export interface CreatedCalendarSyncAccount extends CalendarSyncAccountView {
  serverUrl: string;
  username: string;
  password: string;
  /** The address is plain `http` and not on a local or private network, so the password crosses the network readable. */
  insecureTransport: boolean;
}

/** What this server offers, so a newer client can hide what an older server lacks. */
export interface CalendarSyncCapabilities {
  feeds: boolean;
  syncAccounts: boolean;
  /** The item kinds a CalDAV client may change. */
  writeBackKinds: CalendarFeedKind[];
}

export interface ExternalCalendarSummary {
  id: string;
  name: string;
  primary: boolean;
}

export interface ExternalCalendarListResponse {
  calendars: ExternalCalendarSummary[];
  unavailable?: { code: string; message: string };
}

export interface ExternalCalendarResponse {
  items: TimeItem[];
  unavailable?: { code: string; message: string };
}

export const SCHEDULE_RANGE_DAYS = 93;
export const SCHEDULE_ITEM_LIMIT = 1000;

export interface ScheduleQuery {
  from: string;
  to: string;
  kinds?: readonly TimeItemKind[];
  botId?: string;
  outcomeId?: string;
  mine?: boolean;
  /** Also include unfinished items overdue before `from` (and `now`) for due-dated kinds. */
  includeOverdue?: boolean;
}

export interface ScheduleResponse {
  items: TimeItem[];
  truncated: boolean;
}

export interface TimeItem {
  /** Stable: `<kind>:<source id>[:<sequence>]`. The same thing always has the same id (calendar feed UID). */
  id: string;
  kind: TimeItemKind;
  title: string;
  /** ISO 8601 UTC for timed items, YYYY-MM-DD in the owner's zone for all-day items. */
  start: string | null;
  end: string | null;
  allDay: boolean;
  timeBasis: "actual" | "scheduled" | "estimated" | "due";
  state: DisplayState | OutcomeStatus | OutcomeTodoDisplayState;
  overdue: boolean;
  owner: "me" | "bot" | "external";
  botId?: string;
  outcomeId?: string;
  /** The to-do a request follow-up works on; views list the follow-up under it. It opens through `link`. */
  relatedOutcomeId?: string;
  link: { type: "outcome" | "work_item" | "conversation" | "channel" | "routine" | "external"; id: string };
  editable: boolean;
  updatedAt: string;
}

/** The condensed wording of one card, written by the inference model from the item's own title and progress. */
export interface ActivityCardText {
  title: string;
  /** Empty when the item has nothing to say beyond its title. */
  brief: string;
}

export type ActivityItemType = "request" | "routine" | "goal_task" | "scheduled_once" | "group_task";

export interface ActivityItem {
  /** Stable: `<type>:<source id>`. */
  id: string;
  type: ActivityItemType;
  botId: string;
  title: string;
  state: DisplayState | "preparing";
  /** Why it is blocked or waiting. Bot-written text: render as plain text and label it as written by the bot. */
  reason: string | null;
  doing: string | null;
  progress: { done: number; total: number; phase?: string } | null;
  lastActivityAt: string;
  nextCheckAt: string | null;
  /** True when the item already shows in the "needs me" queue, so the activity list does not repeat it. */
  needsOwner: boolean;
  link: { type: string; id: string };
  /** Executors summarised under a request. */
  workerCount?: number;
  /** The to-do a request works on, when the bot linked one. */
  relatedOutcome?: { id: string; title: string };
  /** Short card wording. Absent while it is being generated, unavailable, or when the item is already short. */
  digest?: ActivityCardText;
  foldedWork?: FoldedPluginWorkSummary;
}

// ---------------------------------------------------------------------------
// Owner views of request progress and the activity list (specs/004.10 design §3.2, §3.8)
// ---------------------------------------------------------------------------

/** Longest title of a request in the activity list: the start of the owner's own message. A format limit, not a policy value. */
export const ACTIVITY_TITLE_LIMIT = 120;
/** The most items one activity query returns. A scale limit: more than this comes back with `truncated`. */
export const ACTIVITY_LIST_LIMIT = 200;

/**
 * What the owner sees of a request's progress. Everything in it was written by the bot, so clients show it as plain
 * text and say so. It never carries `evidence` or `toolError`; those are only in the single-request detail.
 */
export interface RequestProgressView {
  requestRunId: string;
  botId: string;
  state: RequestProgressState;
  summary: string;
  remaining: string[];
  nextAction: string | null;
  blockSource: RequestBlockSource | null;
  checkAt: string | null;
  deadline: string | null;
  updatedAt: string;
  revision: number;
  reconciliations: number;
}

/** The detail of one request: the list view plus what the list leaves out. Owner only. */
export interface RequestProgressDetailView extends RequestProgressView {
  title: string;
  displayState: DisplayState;
  evidence: string[];
  toolError: string | null;
}

export interface ActivityResponse {
  items: ActivityItem[];
  upcoming?: Array<ActivityItem & { runAt: string }>;
  /** Short card wording of unfinished goals, keyed by outcome ID, for goals that have no activity item. */
  outcomeDigests?: Record<string, ActivityCardText>;
  pluginWork?: PluginWorkActivityItem[];
  pluginWorkSync?: PluginWorkSyncStatus[];
  outcomeFoldedWork?: Record<string, FoldedPluginWorkSummary>;
  /** True when more than {@link ACTIVITY_LIST_LIMIT} items matched and the rest were left out. */
  truncated: boolean;
}

// ---------------------------------------------------------------------------
// The owner's "needs me" queue (specs/004.10 design §2.4, §3.8)
// ---------------------------------------------------------------------------

/** The states of a request that put it in the owner's queue. Every other state leaves it to the activity list. */
export type NeedsMeState = Extract<RequestDisplayState, "needs_owner" | "no_follow_up" | "check_not_fired">;

/** `exception`: nobody is following the work up. `blocked`: the owner's answer is what the work waits for. */
export type NeedsMeZone = "exception" | "blocked" | "review";

/** The zone a request state belongs to, or null when it does not need the owner. A zone never depends on urgency. */
export function needsMeZone(state: DisplayState): NeedsMeZone | null {
  if (state === "no_follow_up" || state === "check_not_fired") return "exception";
  if (state === "needs_owner") return "blocked";
  return null;
}

/** One request waiting on the owner. Its text was written by the bot: clients render it as plain text and say so. */
export interface NeedsMeItem {
  /** Stable: `<source>:<source id>`, the key the queue is deduplicated by. */
  key: string;
  source: "request";
  botId: string;
  title: string;
  state: NeedsMeState;
  zone: NeedsMeZone;
  reason: string | null;
  /** When the wait began; the longer ago, the earlier in its zone. */
  since: string;
  link: { type: string; id: string };
  /** Linked Outcome ID, when known; lets UIs avoid double-counting a goal already counted on the Outcome badge. */
  outcomeId?: string;
}

export interface NeedsMeResponse {
  items: NeedsMeItem[];
  /** Pending non-outcome approvals and interactive chat cards (masked server-side). */
  approvals?: PanelApprovalItem[];
  todos?: OutcomeTodoAttentionItem[];
  upcomingTodos?: OutcomeTodoUpcomingItem[];
  todoDigest?: OutcomeTodoDigest | null;
  pluginWork?: PluginWorkNeedsMeItem[];
  pluginWorkSync?: PluginWorkSyncStatus[];
}

const ZONE_RANK: Record<NeedsMeZone, number> = { exception: 0, blocked: 1, review: 2 };

/** Zone first, then the longest wait, then the key so the order never flips between reads. */
export function compareNeedsMe(a: Pick<NeedsMeItem, "zone" | "since" | "key">, b: Pick<NeedsMeItem, "zone" | "since" | "key">): number {
  if (a.zone !== b.zone) return ZONE_RANK[a.zone] - ZONE_RANK[b.zone];
  if (a.since !== b.since) return a.since < b.since ? -1 : 1;
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

export type PluginWorkState = "working" | "waiting_owner" | "failed" | "interrupted" | "completed" | "ended" | "idle";
export type PluginWorkAttention = "question" | "permission" | "error";
export type PluginWorkListStatus = "running" | "idle" | "unknown";
export type PluginWorkOrigin = "bot" | "external";
export type PluginWorkDisplay = Exclude<PluginWorkState, "idle"> | "unknown" | "hidden";
type PluginWorkNeedsMeState = Extract<PluginWorkState, "waiting_owner" | "failed" | "interrupted" | "completed">;
type PluginWorkNeedsMeReason = PluginWorkAttention | "waiting_owner" | "interrupted" | "completed";

export interface PluginWorkStateRow {
  state: PluginWorkState;
  attention: PluginWorkAttention | null;
  attentionRef: string | null;
  revision: number;
  stateSince: Date;
  edgeOccurredAt: Date | null;
  listStatus: PluginWorkListStatus | null;
  listUpdatedAt: Date | null;
  baselineUpdatedAt: Date | null;
  idleStreak: number;
  observedAt: Date | null;
  goneAt: Date | null;
  origin: PluginWorkOrigin;
  ackedRevision: number | null;
}

export type PluginWorkObservation = { observedAt: Date } & (
  | { kind: "edge"; occurredAt: Date; state: PluginWorkNeedsMeState; attention?: PluginWorkAttention | null; attentionRef?: string | null }
  | { kind: "list"; status: PluginWorkListStatus; updatedAt: Date | null; waiting?: boolean; hasQuestionsTool: boolean }
  | { kind: "questions"; openCallIds: readonly string[] }
  | { kind: "absent" }
);

export function reducePluginWork<Row extends PluginWorkStateRow>(
  row: Row,
  observation: PluginWorkObservation,
): Omit<Row, keyof PluginWorkStateRow> & PluginWorkStateRow {
  const { observedAt } = observation;
  const next = { ...row };
  function transition(
    state: PluginWorkState,
    attention: PluginWorkAttention | null = null,
    attentionRef: string | null = null,
    force = false,
  ) {
    if (force || row.state !== state || row.attention !== attention || row.attentionRef !== attentionRef) {
      next.state = state;
      next.attention = attention;
      next.attentionRef = attentionRef;
      next.revision = row.revision + 1;
      next.stateSince = observedAt;
      next.baselineUpdatedAt = attention === "permission" ? row.listUpdatedAt : null;
    }
  }

  switch (observation.kind) {
    case "edge": {
      const { occurredAt, state } = observation;
      if (row.edgeOccurredAt && occurredAt < row.edgeOccurredAt) return row;
      const attention = state === "failed" ? "error" : state === "waiting_owner" ? observation.attention ?? null : null;
      const attentionRef = attention ? observation.attentionRef ?? null : null;
      if (occurredAt.getTime() === row.edgeOccurredAt?.getTime() &&
          row.state === state && row.attention === attention && row.attentionRef === attentionRef) return row;
      const newerEdge = row.edgeOccurredAt !== null && occurredAt > row.edgeOccurredAt;
      next.edgeOccurredAt = occurredAt;
      next.idleStreak = 0;
      next.goneAt = null;
      if (state !== "waiting_owner" && row.listStatus === "idle") next.listStatus = null;
      transition(state, attention, attentionRef, newerEdge && state !== "waiting_owner");
      break;
    }
    case "list": {
      const { status, updatedAt, hasQuestionsTool, waiting } = observation;
      next.listStatus = status;
      next.listUpdatedAt = updatedAt;
      next.observedAt = observedAt;
      next.goneAt = null;
      if (status !== "idle") next.idleStreak = 0;
      if (row.attention === "permission" && row.baselineUpdatedAt === null && row.observedAt === null) {
        next.baselineUpdatedAt = updatedAt;
      }

      if (status === "idle") {
        if (row.state === "working") {
          next.idleStreak = row.idleStreak + 1;
          if (next.idleStreak >= 2) transition("ended");
        } else if (row.state === "waiting_owner" && row.attention === "permission") {
          transition("idle");
        }
      }

      if (status !== "running") break;
      if (row.state === "waiting_owner") {
        if (row.attention === "permission") {
          if (row.baselineUpdatedAt && updatedAt && updatedAt > row.baselineUpdatedAt) transition("working");
        } else if (row.attention === "question" && !hasQuestionsTool && waiting === false) {
          transition("working");
        }
        break;
      }

      if (row.state === "completed" || row.state === "failed" || row.state === "interrupted") {
        const newerTurn = updatedAt && row.edgeOccurredAt && updatedAt > row.edgeOccurredAt;
        if (row.listStatus !== "idle" && !newerTurn) break;
      }
      if (!hasQuestionsTool && waiting === true) transition("waiting_owner", "question", "list_waiting");
      else transition("working");
      break;
    }
    case "questions": {
      const { openCallIds } = observation;
      const tracked = row.attention === "question" ? row.attentionRef : null;
      if (tracked !== null && openCallIds.includes(tracked)) break;
      const first = openCallIds[0];
      if (first !== undefined) transition("waiting_owner", "question", first);
      else if (row.attention === "question") transition(row.listStatus === "running" ? "working" : "idle");
      break;
    }
    case "absent":
      next.goneAt ??= observedAt;
      next.idleStreak = 0;
      break;
  }
  return next;
}

export interface PluginWorkDisplayInput {
  row: Pick<PluginWorkStateRow, "state" | "attention" | "revision" | "stateSince" | "goneAt" | "origin" | "ackedRevision">;
  workSyncedAt: Date | null;
  syncIntervalSeconds: number;
  policy: Pick<TaskPolicy, "pluginWork.staleAfterMinutes" | "pluginWork.completedReviewHours" | "pluginWork.interruptedZone" | "pluginWork.botHandoffMinutes">;
  now: Date;
  botSubscribed: boolean;
  requestInNeedsMe: boolean;
}

export interface PluginWorkDisplayResult {
  display: PluginWorkDisplay;
  needsMe: { zone: NeedsMeZone; reason: PluginWorkNeedsMeReason } | null;
  handoffUntil?: Date;
}

export function isPluginWorkSyncStale({ workSyncedAt, syncIntervalSeconds, policy, now }: Pick<PluginWorkDisplayInput, "workSyncedAt" | "syncIntervalSeconds" | "policy" | "now">): boolean {
  const staleAfterMs = Math.max(Number(policy["pluginWork.staleAfterMinutes"]) * 60_000, syncIntervalSeconds * 2_000);
  return workSyncedAt === null || now.getTime() - workSyncedAt.getTime() > staleAfterMs;
}

export function derivePluginWorkDisplay(input: PluginWorkDisplayInput): PluginWorkDisplayResult {
  const { row, policy, now, botSubscribed, requestInNeedsMe } = input;
  if (row.goneAt) return { display: "hidden", needsMe: null };
  if (isPluginWorkSyncStale(input)) return { display: "unknown", needsMe: null };
  const { state, attention, origin } = row;
  if (state === "idle") return { display: "hidden", needsMe: null };
  const result = { display: state, needsMe: null } as const;
  if (state === "working" || state === "ended") return result;

  const acknowledged = row.ackedRevision === row.revision;
  const elapsedMs = now.getTime() - row.stateSince.getTime();
  if (state === "completed" || state === "interrupted") {
    const zone = state === "completed" ? "review" : policy["pluginWork.interruptedZone"];
    if (origin === "bot" || acknowledged || elapsedMs >= Number(policy["pluginWork.completedReviewHours"]) * 3_600_000) return result;
    return zone === "review" || zone === "exception" ? { display: state, needsMe: { zone, reason: state } } : result;
  }

  if (acknowledged) return result;
  if (origin === "bot") {
    if (state === "waiting_owner" && attention === "permission") return result;
    const handoffMs = Number(policy["pluginWork.botHandoffMinutes"]) * 60_000;
    if (botSubscribed && handoffMs > 0 && elapsedMs < handoffMs) {
      return { ...result, handoffUntil: new Date(row.stateSince.getTime() + handoffMs) };
    }
    if (requestInNeedsMe) return result;
  }
  return state === "waiting_owner"
    ? { display: state, needsMe: { zone: "blocked", reason: attention ?? state } }
    : { display: state, needsMe: { zone: "exception", reason: "error" } };
}

export interface FoldedPluginWorkSummary {
  total: number;
  working: number;
  waitingOwner: number;
  failed: number;
  completed: number;
}

export interface PluginWorkActivityItem {
  id: string;
  plugin: string;
  account: string;
  workspaceId: string;
  workspaceName?: string;
  title: string;
  summary: string | null;
  /** Agent/runtime label reported by the plugin (for example "DSH", "Codex", "Claude Code"). */
  agentType?: string;
  /** Short card wording derived from the session's title, history, and summary. */
  digest?: ActivityCardText;
  display: Exclude<PluginWorkDisplay, "hidden"> | "idle";
  attention: PluginWorkAttention | null;
  origin: PluginWorkOrigin;
  botId?: string;
  lastActivityAt: string;
  syncedAt: string | null;
  needsOwner: boolean;
  handoffUntil?: string;
}

export interface PluginWorkNeedsMeItem {
  key: string;
  source: "plugin_work";
  zone: NeedsMeZone;
  state: PluginWorkNeedsMeState;
  attention: PluginWorkAttention | null;
  title: string;
  /** Agent/runtime label reported by the plugin (for example "DSH", "Codex", "Claude Code"). */
  agentType?: string;
  /** Short card wording derived from the session's title, history, and summary. */
  digest?: ActivityCardText;
  reason: string | null;
  since: string;
  plugin: string;
  account: string;
  workspaceId: string;
  workspaceName?: string;
  origin: PluginWorkOrigin;
  botId?: string;
  revision: number;
}

/** A plugin-provided logo for one agent type. `url` is a base64 image data URL. */
export interface PluginAgentIcon {
  url: string;
  /** The logo is a single shape, to be drawn in the surrounding text colour. */
  monochrome?: boolean;
}

export interface PluginWorkSyncStatus {
  plugin: string;
  account: string;
  syncedAt: string | null;
  stale: boolean;
  webhook: boolean;
  /** Logos the plugin reported, keyed by the `agentType` of this account's sessions. */
  agentIcons?: Record<string, PluginAgentIcon>;
}
