import { useEffect, useRef, useState } from "react";
import "../outcome-dashboard-detail.css";
import {
  CheckCheck,
  ChevronRight,
  CircleHelp,
  ClipboardCheck,
  Hand,
  X,
  type LucideIcon,
} from "lucide-react";
import type { PanelApprovalItem } from "@outcomego/contracts/activity-panel";
import { OUTCOME_LIMITS } from "@outcomego/contracts/outcome-state";
import { OutcomeGoClientError } from "@outcomego/client-core";
import type { OutcomeInboxCategory, OutcomeInboxItemView } from "@outcomego/contracts/outcome-inbox";
import type { OutcomeSummary } from "@outcomego/contracts/outcomes";
import { resolveTaskPolicy } from "@outcomego/contracts/task-policy";
import type { ActivityItem, ActivityResponse, NeedsMeItem, OutcomeTodoAttentionItem, OutcomeTodoDigest, OutcomeTodoUpcomingItem, PluginWorkActivityItem, PluginWorkNeedsMeItem, PluginWorkSyncStatus } from "@outcomego/contracts/task-overview";
import type { OutcomeDetail } from "@outcomego/contracts/outcomes";
import { toast } from "sonner";
import { type ActivityApproval, activityPanelApi } from "../../../../client/activity-panel-api";
import type { OutcomeClient } from "../../../../client/outcome-api";
import { subscribeActivityRefresh } from "../../../../lib/activity-events";
import {
  approvalErrorGuidanceKey,
  approvalKindLabelKey,
  approvalTitleParts,
  approvedToastKey,
  errorMessage,
  errorStatus,
  isChatCardActionKind,
} from "../../../../lib/activity-panel";
import { subscribeOutcomeListRefresh } from "../../../../lib/outcome-events";
import { useI18n } from "../../../../lib/i18n";
import { GOAL_OUTCOME_KINDS } from "../../../../lib/outcome-kinds";
import { ApprovalConfirmDialog, useActivityPanel } from "../../activity-panel";
import type { InboxClient } from "../inbox/inbox-api";
import { ExecutionAvatar, type OutcomeExecutionBot } from "../execution-avatar";
import { OutcomeButton } from "../outcome-ui";
import {
  attentionCategoryLabels,
  attentionRows,
  needsMeQueue,
  attentionVerbs,
  brief,
  DASHBOARD_ROW_LIMIT,
  formatCount,
  STALE_AFTER_MINUTES,
  summarizeOutcomes,
  waitingLabel,
  waitingMinutes,
  type AttentionRow,
} from "./dashboard-state";
import { ActivitySection } from "./activity-section";
import { PluginAgentBadge, PluginAgentIconsProvider } from "./lazy-plugin-agent-badge";
import { completedActivityItems, estimateInProgressRows, groupActivityByPlugin, isCompletedPluginWork, mergeInProgressItems, pluginWorkName, pluginWorkWorkspace, styleForActivity, visibleActivity } from "./activity-state";
import { GoalFocusDetail, type GoalFocusClient } from "./goal-focus";
import { QuickDecision } from "./quick-decision";
import { actOnTodoItem, TodoRow, todoAttentionLabels, updateTodoFollowUp, type TodoActionRequest } from "./todo-panel";
import { isTodoOutcome, todoSchedule, type TodoOutcome } from "./todo-state";
import { relativeDayHint, resolveOutcomeHierarchy, todoUpcomingReasonLabels } from "../outcome-relations";
import { formatTodoDateTime } from "../todo-datetime-picker";

interface Loaded {
  outcomes: OutcomeSummary[];
  steps: OutcomeInboxItemView[];
  moreSteps: boolean;
  /** Null when the area is not wanted or this server has no activity call: the area is then left out. */
  activity: ActivityItem[] | null;
  outcomeDigests: NonNullable<ActivityResponse["outcomeDigests"]>;
  pluginActivity: PluginWorkActivityItem[];
  outcomeFoldedWork: ActivityResponse["outcomeFoldedWork"];
  activitySync: ActivityResponse["pluginWorkSync"];
  pluginQueue: PluginWorkNeedsMeItem[];
  queueSync: PluginWorkSyncStatus[];
  /** Requests waiting on the owner. Empty when this server has no such call or it failed: the steps still show. */
  requests: NeedsMeItem[];
  /** Pending chat cards and send/access approvals from the server's masked projection. */
  approvals: PanelApprovalItem[];
  todos: OutcomeTodoAttentionItem[];
  /** The owner's to-dos and the bots' one-off scheduled tasks within the upcoming window, as one list. */
  upcomingTodos: OutcomeTodoUpcomingItem[];
  todoDigest: OutcomeTodoDigest | null;
}

// The initial values come from the policy metadata, never from a number written here.
const DEFAULT_POLICY = resolveTaskPolicy({});

const categoryIcons: Record<OutcomeInboxCategory, LucideIcon> = {
  decision_pending: CircleHelp,
  acceptance_pending: ClipboardCheck,
  human_action_pending: Hand,
  completed: CheckCheck,
};

function TodoDigestCard({ digest }: { digest: OutcomeTodoDigest }) {
  const { t } = useI18n();
  return (
    <aside aria-label={t("To-do morning summary")} className="outcome-dash-focus">
      <h3 className="outcome-dash-focus-title">{t("To-do morning summary")}</h3>
      <dl className="flex flex-wrap gap-3 text-xs">
        {Object.entries(todoAttentionLabels).map(([key, label]) => (
          <div key={key}>
            <dt>{t(label)}</dt>
            <dd>{digest.counts[key as keyof OutcomeTodoDigest["counts"]]}</dd>
          </div>
        ))}
      </dl>
      {digest.titles.length > 0 && <div className="text-xs">
        <p className="text-foreground-secondary">{t("Some titles may be written by bots.")}</p>
        <ul className="list-disc ps-4">
          {digest.titles.map((title, index) => <li key={index}>{title}</li>)}
        </ul>
      </div>}
    </aside>
  );
}

/** One compact clickable status pill; the "needs you" pill takes a warm tone when items wait. */
function Metric({
  label,
  value,
  tone,
  onClick,
}: {
  label: string;
  value: string;
  tone?: "attention";
  onClick: () => void;
}) {
  return (
    <button type="button" className="outcome-dash-metric" data-tone={tone} onClick={onClick}>
      <span className="outcome-dash-metric-value">{value}</span>
      <span className="outcome-dash-metric-label">{label}</span>
    </button>
  );
}

function SectionHeading({
  title,
  count,
  action,
}: {
  title: string;
  count?: string;
  action?: { label: string; onClick: () => void };
}) {
  return (
    <div className="outcome-dash-heading">
      <h2>
        {title}
        {count && <span>{count}</span>}
      </h2>
      {action && (
        <button type="button" data-dash="" onClick={action.onClick}>
          {action.label}
          <ChevronRight aria-hidden="true" className="size-3" />
        </button>
      )}
    </div>
  );
}

function Waiting({ since }: { since: string }) {
  const { t } = useI18n();
  const minutes = waitingMinutes(since);
  const label = waitingLabel(minutes);
  const time = "count" in label ? t(label.key, { count: label.count }) : t(label.key);
  return (
    <span className="outcome-dash-wait" data-stale={minutes >= STALE_AFTER_MINUTES || undefined}>
      {"count" in label ? t("Waiting {time}", { time }) : time}
    </span>
  );
}

/** A request that waits on the owner. Its reason is bot-written, shown as plain text and labelled as such. */
function RequestRow({
  item,
  botName,
  canOpen,
  onOpen,
  onRemove,
  removing,
}: {
  item: NeedsMeItem;
  botName: string;
  canOpen: boolean;
  onOpen: () => void;
  onRemove?: () => void;
  removing?: boolean;
}) {
  const { t } = useI18n();
  const style = styleForActivity(item.state);
  const body = (
    <>
      <span className="min-w-0 flex-1">
        <span className="outcome-row-title">{item.title || t("Request")}</span>
        <span className="outcome-row-meta">
          <span className="outcome-dash-tag" data-zone={item.zone}>
            <span aria-hidden="true">{style.icon}</span> {t(style.label)}
          </span>
          {` · ${botName}`}
          {item.reason ? ` · ${brief(item.reason)}` : ""}
          {item.reason ? ` (${t("Written by the bot")})` : ""}
        </span>
      </span>
      <Waiting since={item.since} />
      {canOpen && (
        <span className="outcome-dash-act">
          {t("Open conversation")}
          <ChevronRight aria-hidden="true" className="size-3" />
        </span>
      )}
    </>
  );
  return (
    <li data-needs-me-request={item.key} data-zone={item.zone} className={onRemove ? "outcome-dash-request-item" : undefined}>
      {canOpen ? (
        <button type="button" className="outcome-row outcome-dash-step" onClick={onOpen}>
          {body}
        </button>
      ) : (
        <div className="outcome-row outcome-dash-step">{body}</div>
      )}
      {onRemove && (
        <button
          type="button"
          className="outcome-dash-remove"
          data-request-remove={item.key}
          disabled={removing}
          aria-label={t("Stop and remove this record")}
          title={t("Stop and remove this record")}
          onClick={onRemove}
        >
          <X aria-hidden="true" className="size-3" />
          <span>{t("Remove")}</span>
        </button>
      )}
    </li>
  );
}

function toActivityApproval(item: PanelApprovalItem): ActivityApproval {
  return {
    id: item.id,
    botId: item.botId,
    kind: item.kind,
    title: item.title,
    detail: item.detail,
    createdAt: item.createdAt,
    expiresAt: item.expiresAt ?? undefined,
    taskId: item.taskId,
    channelId: item.channelId,
    messageId: item.messageId,
    recipient: item.recipient,
    subject: item.subject,
    body: item.bodyPreview,
    instanceName: item.instanceName,
    candidateCount: item.candidateCount,
    networkMode: item.networkMode,
    rulesSummary: item.rulesSummary,
    contractSummary: item.contractSummary,
  };
}

function ApprovalRow({
  item,
  botName,
  canOpenChat,
  busy,
  onPrimary,
  onReject,
}: {
  item: PanelApprovalItem;
  botName: string;
  canOpenChat: boolean;
  busy: boolean;
  onPrimary: () => void;
  onReject?: () => void;
}) {
  const { t } = useI18n();
  const parts = approvalTitleParts(item.title);
  const title = parts ? (parts.rest ? `${t(parts.key)} · ${parts.rest}` : t(parts.key)) : item.title;
  const chatCard = isChatCardActionKind(item.kind);
  const clickable = chatCard ? canOpenChat : true;
  const actionLabel = chatCard ? t("Handle in chat") : t("Review and approve…");
  const rejectLabel = item.kind === "user_question" ? t("Dismiss") : t("Reject");
  const body = (
    <>
      <span className="min-w-0 flex-1">
        <span className="outcome-row-title">{title}</span>
        <span className="outcome-row-meta">
          <span className="outcome-dash-tag" data-zone="blocked">
            {t(approvalKindLabelKey(item.kind))}
          </span>
          {` · ${botName}`}
          {item.detail ? ` · ${brief(item.detail)}` : ""}
        </span>
      </span>
      <Waiting since={item.createdAt} />
      {clickable && (
        <span className="outcome-dash-act">
          {actionLabel}
          <ChevronRight aria-hidden="true" className="size-3" />
        </span>
      )}
    </>
  );
  return (
    <li
      data-needs-me-approval={item.id}
      data-approval-kind={item.kind}
      data-zone="blocked"
      className={onReject ? "outcome-dash-request-item" : undefined}
    >
      {clickable ? (
        <button
          type="button"
          className="outcome-row outcome-dash-step"
          disabled={busy}
          onClick={onPrimary}
        >
          {body}
        </button>
      ) : (
        <div className="outcome-row outcome-dash-step">{body}</div>
      )}
      {onReject && (
        <button
          type="button"
          className="outcome-dash-remove"
          data-approval-reject={item.id}
          disabled={busy}
          aria-label={rejectLabel}
          title={rejectLabel}
          onClick={onReject}
        >
          <X aria-hidden="true" className="size-3" />
          <span>{rejectLabel}</span>
        </button>
      )}
    </li>
  );
}

function PluginWorkRow({ item, onAcknowledge, acknowledging }: {
  item: PluginWorkNeedsMeItem;
  onAcknowledge?: (() => void) | undefined;
  acknowledging: boolean;
}) {
  const { t, locale } = useI18n();
  const source = pluginWorkName(item.plugin);
  const interrupted = item.state === "interrupted";
  const reason = interrupted ? "Session was interrupted" : item.state === "failed" ? "Session error"
    : item.state === "completed" ? "Completed" : item.attention === "permission" ? "Waiting for permission"
    : item.attention === "question" ? "Waiting for an answer" : "Needs you";
  const since = new Date(item.since).toLocaleString(locale);
  const title = item.digest?.title ?? item.title;
  const detail = item.reason ?? item.digest?.brief ?? null;
  return (
    <li data-needs-me-plugin-work={item.key} data-zone={item.zone}>
      <div className="outcome-row outcome-dash-step">
        <span className="min-w-0 flex-1">
          <span className="outcome-row-title" title={item.digest?.title ? item.title : undefined}>{title}</span>
          <span className="outcome-row-meta">
            {item.zone === "review" && <span className="outcome-dash-tag" data-zone={item.zone}>{t("To review")}</span>}{" "}
            <span className="outcome-dash-tag" data-zone={item.zone}>{t(reason)}</span>
            {` · ${source} · ${pluginWorkWorkspace(item)}`}
            {` · ${t(item.origin === "bot" ? "Started by a bot" : "Started outside OutcomeGo")}`}
            {item.agentType && <>{" "}<PluginAgentBadge item={item} /></>}
          </span>
          {!interrupted && detail && <span className="outcome-row-meta break-words">
            {detail}{` (${t("From {source}", { source })})`}
          </span>}
          <time className="outcome-row-meta" dateTime={item.since}>{t("State since {time}", { time: since })}</time>
        </span>
        {onAcknowledge && <OutcomeButton variant="ghost" onClick={onAcknowledge} disabled={acknowledging}>
          {t("Confirm as handled")}
        </OutcomeButton>}
      </div>
    </li>
  );
}

function PluginWorkNotices({ statuses }: { statuses: readonly PluginWorkSyncStatus[] }) {
  const { t } = useI18n();
  const interrupted = new Set(statuses.filter((status) => status.stale).map((status) => pluginWorkName(status.plugin)));
  return <>
    {[...interrupted].map((source) => <p key={`stale:${source}`} className="outcome-activity-description" role="status">
      {t("{source} sync interrupted", { source })}
    </p>)}
  </>;
}

function CategoryTag({ category }: { category: OutcomeInboxCategory }) {
  const { t } = useI18n();
  const Icon = categoryIcons[category];
  return (
    <span className="outcome-dash-tag">
      <Icon aria-hidden="true" className="size-3" strokeWidth={1.8} />
      {t(attentionCategoryLabels[category])}
    </span>
  );
}

/** The one thing to do first, with the facts needed to do it and, for decisions, the answer buttons. */
function FocusStep({
  row,
  inbox,
  outcomes,
  onOpen,
  onResolved,
}: {
  row: AttentionRow;
  inbox: Pick<InboxClient, "decision" | "resolve">;
  outcomes: GoalFocusClient;
  onOpen: () => void;
  onResolved: () => void;
}) {
  const { t } = useI18n();
  // Two lines at most: what to do, then what is in the way. Everything else lives in the details.
  const lines = [
    // Server-written facts are fixed English; translate the whole sentence before it is shortened.
    { text: t(row.next || row.completed), tone: undefined },
    { text: t(row.problem), tone: "problem" },
  ].filter((line) => line.text.trim());
  const facts = lines.length > 0 && (
    <div className="outcome-dash-facts">
      {lines.map((line) => (
        <p key={line.tone ?? "next"} data-tone={line.tone} title={line.text}>
          {brief(line.text)}
        </p>
      ))}
    </div>
  );
  const decision = Boolean(row.step?.decisionId && row.category === "decision_pending");
  return (
    <article className="outcome-dash-focus" data-category={row.category}>
      <div className="outcome-dash-focus-meta">
        <span className="outcome-dash-eyebrow">{t("Do this first")}</span>
        <CategoryTag category={row.category} />
        <Waiting since={row.since} />
      </div>
      <h3 className="outcome-dash-focus-title">{row.title}</h3>
      {decision ? (
        <>
          {facts}
          <div className="outcome-dash-focus-actions">
            <QuickDecision decisionId={row.step!.decisionId!} client={inbox} onResolved={onResolved} />
            <OutcomeButton variant="ghost" className="outcome-dash-details" onClick={onOpen}>
              {t("View details")}
              <ChevronRight aria-hidden="true" className="size-3.5" />
            </OutcomeButton>
          </div>
        </>
      ) : (
        <GoalFocusDetail row={row} outcomes={outcomes} fallback={facts} onOpen={onOpen} onResolved={onResolved} />
      )}
    </article>
  );
}

/**
 * First screen of the goals page. Top: compact clickable status strip + minimal actions.
 * First focus: what needs the owner's action right now.
 * Second focus: unified "In progress" work (bot activity + active/paused/failed goals, deduplicated).
 * On demand: what is coming up (to-dos and bot scheduled tasks in one list) when present.
 */
export function OutcomeDashboard({
  outcomes,
  inbox,
  bots,
  onSelectOutcome,
  onSelectStep,
  onShowSteps,
  onShowGoals,
  onOpenChannel,
  onOpenGroupTasks,
  onOpenRoutine,
  activityPolicy,
  refreshVersion = 0,
  onBusyChange,
}: {
  outcomes: Pick<OutcomeClient, "list" | "activity" | "stopRequest" | "needsMe" | "acknowledgePluginWork" | "foldedPluginWork" | "act" | "update" | "convert"> & GoalFocusClient;
  inbox: Pick<InboxClient, "list" | "decision" | "resolve">;
  bots: readonly OutcomeExecutionBot[];
  onSelectOutcome: (id: string) => void;
  onSelectStep: (item: OutcomeInboxItemView) => void;
  onShowSteps: () => void;
  onShowGoals: () => void;
  onCreateGoal?: () => void;
  onCreateIdea?: () => void;
  /** Opens a channel's conversation (and optionally focuses a specific message card). */
  onOpenChannel?: (channelId: string, messageId?: string) => void;
  onOpenGroupTasks?: (channelId: string) => void;
  onOpenRoutine?: (routineId: string, botId: string) => void;
  /** The owner's choices for the activity area; each falls back to the policy's initial value. */
  activityPolicy?: { cardMaxItems?: number | undefined };
  refreshVersion?: number;
  onBusyChange?: (busy: boolean) => void;
}) {
  const { t, locale } = useI18n();
  const { refresh: refreshActivityPanel } = useActivityPanel();
  const cardMaxItems = activityPolicy?.cardMaxItems ?? (DEFAULT_POLICY["activity.cardMaxItems"] as number);
  const [showAll, setShowAll] = useState(false);
  const [completedExpanded, setCompletedExpanded] = useState(false);
  const [data, setData] = useState<Loaded | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState(false);
  const [allQueue, setAllQueue] = useState(false);
  const [allUpcomingTodos, setAllUpcomingTodos] = useState(false);
  const [todoActing, setTodoActing] = useState(false);
  const [todoError, setTodoError] = useState(false);
  const [removingIds, setRemovingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [removeError, setRemoveError] = useState(false);
  const [acknowledgingIds, setAcknowledgingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [acknowledgeError, setAcknowledgeError] = useState(false);
  const [confirmingApproval, setConfirmingApproval] = useState<ActivityApproval | null>(null);
  const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null);
  const inProgressRef = useRef<HTMLElement>(null);
  const generation = useRef(0);
  async function load() {
    const request = ++generation.current;
    setBusy(true);
    setError(false);
    try {
      const [goals, steps, activity, needsMe] = await Promise.all([
        outcomes.list(new URLSearchParams({ kinds: GOAL_OUTCOME_KINDS.join(","), limit: String(OUTCOME_LIMITS.listPageSizeMax) }).toString()),
        // An older server without the Inbox still gets a working dashboard, just without steps.
        inbox.list({ status: "pending" }).catch(() => ({ items: [], nextCursor: null })),
        // A server without the activity endpoint, or one that fails, simply leaves bot activity out; goals still show.
        outcomes.activity
          ? outcomes.activity({ includeAll: showAll }).catch(() => null)
          : Promise.resolve(null),
        // Requests nobody can move join the owner's list. An older server just has none.
        outcomes.needsMe?.().catch(() => null) ?? Promise.resolve(null),
      ]);
      if (generation.current !== request) return;
      setData({ outcomes: goals.items, steps: steps.items, moreSteps: steps.nextCursor !== null,
        activity: activity?.items ?? null,
        outcomeDigests: activity?.outcomeDigests ?? {},
        pluginActivity: activity?.pluginWork ?? [], outcomeFoldedWork: activity?.outcomeFoldedWork, activitySync: activity?.pluginWorkSync,
        requests: needsMe?.items ?? [], approvals: needsMe?.approvals ?? [], todos: needsMe?.todos ?? [],
        pluginQueue: needsMe?.pluginWork ?? [], queueSync: needsMe?.pluginWorkSync ?? activity?.pluginWorkSync ?? [],
        upcomingTodos: needsMe?.upcomingTodos ?? [],
        todoDigest: needsMe?.todoDigest ?? null });
    } catch {
      if (generation.current === request) setError(true);
    } finally {
      if (generation.current === request) setBusy(false);
    }
  }
  useEffect(() => {
    void load();
    const refresh = () => {
      if (document.visibilityState === "visible") void load();
    };
    window.addEventListener("focus", refresh);
    const interval = window.setInterval(refresh, 30_000);
    const unsubscribe = subscribeOutcomeListRefresh(refresh);
    const unsubscribeActivity = subscribeActivityRefresh(refresh);
    return () => {
      generation.current++;
      window.removeEventListener("focus", refresh);
      window.clearInterval(interval);
      unsubscribe();
      unsubscribeActivity();
    };
  }, [outcomes, inbox, showAll]);
  useEffect(() => {
    if (refreshVersion > 0) void load();
  }, [refreshVersion]);
  useEffect(() => {
    onBusyChange?.(busy);
  }, [busy, onBusyChange]);

  const goals = data?.outcomes ?? [];
  const stats = summarizeOutcomes(goals);
  const attention = attentionRows(data?.steps ?? [], goals);
  const entries = needsMeQueue(attention, data?.requests ?? [], data?.todos, data?.pluginQueue, data?.approvals ?? []);
  const first = entries[0];
  const focus = first?.kind === "step" ? first.row : undefined;
  const queue = focus ? entries.slice(1) : entries;
  const rowLimit = DASHBOARD_ROW_LIMIT - 1;
  const visibleQueue = allQueue ? queue : queue.slice(0, rowLimit);
  const upcomingTodos = data?.upcomingTodos ?? [];
  const visibleUpcomingTodos = allUpcomingTodos ? upcomingTodos : upcomingTodos.slice(0, DASHBOARD_ROW_LIMIT);
  const inProgressItems = mergeInProgressItems(data?.activity, goals, attention, data?.outcomeDigests);
  const completedItems = completedActivityItems(data?.activity);
  const queuedWorkKeys = new Set(data?.pluginQueue.map((item) => item.key));
  const pluginActivity = visibleActivity(data?.pluginActivity ?? []).filter((item) => !queuedWorkKeys.has(item.id));
  const activePluginWork = pluginActivity.filter((item) => !isCompletedPluginWork(item));
  const completedPluginWork = pluginActivity.filter(isCompletedPluginWork);
  const inProgressCount = inProgressItems.length + activePluginWork.length;
  const completedCount = completedItems.length + completedPluginWork.length;
  const pluginGroupSizes = groupActivityByPlugin(activePluginWork, data?.activitySync).map((group) => group.items.length);
  const inProgressDense = estimateInProgressRows(inProgressItems, cardMaxItems, pluginGroupSizes) > 2;
  const toggleShowAll = () => {
    const next = !showAll;
    setShowAll(next);
    setCompletedExpanded(next);
  };
  const attentionCount = data ? `${formatCount(entries.length)}${data.moreSteps ? "+" : ""}` : "–";
  const value = (count: number) => (data ? formatCount(count) : "–");
  const open = (row: AttentionRow) => (row.step ? onSelectStep(row.step) : onSelectOutcome(row.outcomeId));
  async function mutateTodo(write: () => Promise<OutcomeDetail>) {
    if (todoActing) return false;
    setTodoActing(true);
    setTodoError(false);
    try {
      const updated = await write();
      if (!isTodoOutcome(updated) || updated.status === "accepted" || updated.status === "cancelled" || todoSchedule(updated).displayState === "snoozed") {
        setData((current) => current && {
          ...current,
          todos: current.todos.filter((entry) => entry.outcome.id !== updated.id),
          upcomingTodos: current.upcomingTodos.filter((entry) => entry.outcome.id !== updated.id),
        });
      }
      void load();
      return true;
    } catch {
      setTodoError(true);
      void load();
      return false;
    } finally {
      setTodoActing(false);
    }
  }
  const actOnTodo = (item: TodoOutcome, request: TodoActionRequest) => mutateTodo(() => actOnTodoItem(outcomes, item, request));
  const todoHandoff = { bots, client: outcomes, change: mutateTodo, onSelectOutcome };
  async function acknowledgeWork(item: PluginWorkNeedsMeItem) {
    if (!outcomes.acknowledgePluginWork || !item.key.startsWith("plugin_work:") || acknowledgingIds.has(item.key)) return;
    const id = item.key.slice("plugin_work:".length);
    if (!id) return;
    setAcknowledgeError(false);
    setAcknowledgingIds((previous) => new Set(previous).add(item.key));
    try {
      await outcomes.acknowledgePluginWork(id, item.revision);
      setData((current) => current && {
        ...current,
        pluginQueue: current.pluginQueue.filter((entry) => entry.key !== item.key || entry.revision !== item.revision),
      });
      await load();
    } catch (error) {
      if (error instanceof OutcomeGoClientError && error.status === 409) await load();
      else setAcknowledgeError(true);
    } finally {
      setAcknowledgingIds((previous) => {
        const next = new Set(previous);
        next.delete(item.key);
        return next;
      });
    }
  }
  async function decideApproval(item: { id: string; kind: string }, decision: "approve" | "reject") {
    if (busyApprovalId) return;
    setBusyApprovalId(item.id);
    try {
      const result = await activityPanelApi.decideApproval(item.id, decision);
      setConfirmingApproval(null);
      if (result.pending) {
        toast.info(
          result.status === "sending"
            ? t("Sending…")
            : t("Send didn't finish. It's still waiting.")
        );
        void load();
        refreshActivityPanel();
        return;
      }
      setData((current) =>
        current
          ? { ...current, approvals: current.approvals.filter((entry) => entry.id !== item.id) }
          : current
      );
      if (decision === "approve") {
        toast.success(t(approvedToastKey(result.kind || item.kind)));
      } else {
        toast.success(t((result.kind || item.kind) === "user_question" ? "Dismissed" : "Rejected"));
      }
      void load();
      refreshActivityPanel();
    } catch (err) {
      const guidance = approvalErrorGuidanceKey(err);
      if (guidance) {
        toast.error(t(guidance));
      } else if (errorStatus(err) >= 400 && errorMessage(err)) {
        toast.error(errorMessage(err) ?? "");
      } else {
        toast.error(
          decision === "approve"
            ? t("Couldn't approve. It's still waiting.")
            : t("Couldn't reject. It's still waiting.")
        );
      }
      if (errorStatus(err) === 409) {
        setConfirmingApproval(null);
        void load();
        refreshActivityPanel();
      }
    } finally {
      setBusyApprovalId(null);
    }
  }
  async function removeRequest(itemKey: string) {
    if (!outcomes.stopRequest || !itemKey.startsWith("request:") || removingIds.has(itemKey)) return;
    const runId = itemKey.slice("request:".length);
    if (!runId) return;
    setRemoveError(false);
    setRemovingIds((previous) => new Set(previous).add(itemKey));
    try {
      await outcomes.stopRequest(runId);
      setData((current) =>
        current && {
          ...current,
          requests: current.requests.filter((entry) => entry.key !== itemKey),
          activity: current.activity ? current.activity.filter((entry) => entry.id !== itemKey) : null,
        }
      );
      void load();
    } catch {
      setRemoveError(true);
      void load();
    } finally {
      setRemovingIds((previous) => {
        const next = new Set(previous);
        next.delete(itemKey);
        return next;
      });
    }
  }
  const channelOpener = (item: ActivityItem) =>
    item.type === "group_task" ? onOpenGroupTasks ?? onOpenChannel : onOpenChannel;
  const canOpenActivity = (item: ActivityItem) =>
    item.link.type === "outcome" || (item.link.type === "channel" && channelOpener(item) !== undefined) ||
      (item.link.type === "routine" && onOpenRoutine !== undefined);
  const openActivity = (item: ActivityItem) => {
    if (item.link.type === "outcome") onSelectOutcome(item.link.id);
    else if (item.link.type === "channel") channelOpener(item)?.(item.link.id);
    else if (item.link.type === "routine") onOpenRoutine?.(item.link.id, item.botId);
  };
  const botAvatar = (botId: string) => <ExecutionAvatar bot={bots.find((bot) => bot.id === botId)} />;
  const jumpToInProgress = () => {
    if (inProgressCount > 0 && inProgressRef.current?.scrollIntoView) {
      inProgressRef.current.scrollIntoView({ behavior: "smooth", block: "start" });
    } else {
      onShowGoals();
    }
  };
  const agentIconSources = [...(data?.activitySync ?? []), ...(data?.queueSync ?? [])];
  return (
    <PluginAgentIconsProvider value={agentIconSources}><section aria-label={t("Dashboard")} aria-busy={busy} className="outcome-dash">
      <div className="outcome-dash-topbar">
        <div className="outcome-dash-metrics" role="group" aria-label={t("Overview summary")}>
          <Metric
            label={t("Needs your action")}
            value={attentionCount}
            tone={entries.length > 0 ? "attention" : undefined}
            onClick={onShowSteps}
          />
          <Metric
            label={t("In progress")}
            value={value(inProgressCount)}
            onClick={jumpToInProgress}
          />
          <Metric
            label={t("Accepted")}
            value={value(stats.accepted)}
            onClick={onShowGoals}
          />
          <Metric
            label={t("All goals")}
            value={value(stats.total)}
            onClick={onShowGoals}
          />
        </div>
      </div>
      {error && (
        <p role="alert" className="mt-3 text-xs text-destructive">
          {t("Could not load goals. Try again.")}{" "}
          <OutcomeButton variant="ghost" onClick={() => void load()}>
            {t("Retry")}
          </OutcomeButton>
        </p>
      )}

      <section aria-label={t("Needs your action")} className="outcome-dash-section">
        <SectionHeading
          title={t("Needs your action")}
          count={entries.length > 0 ? attentionCount : undefined}
          action={
            !allQueue && queue.length > rowLimit && entries.some((entry) => entry.kind === "todo" || entry.kind === "plugin_work" || entry.kind === "approval")
              ? { label: t("View all"), onClick: () => setAllQueue(true) }
              : (!allQueue && queue.length > rowLimit) || data?.moreSteps
              ? { label: t("View all"), onClick: onShowSteps }
              : undefined
          }
        />
        {data && <PluginWorkNotices statuses={data.queueSync} />}
        {data?.todoDigest && <TodoDigestCard digest={data.todoDigest} />}
        {todoError && <p role="alert" className="text-xs text-destructive">{t("Could not update the to-do. Try again.")}</p>}
        {removeError && <p role="alert" className="text-xs text-destructive">{t("Could not remove the record. Try again.")}</p>}
        {acknowledgeError && <p role="alert" className="text-xs text-destructive">{t("Could not confirm the session. Try again.")}</p>}
        {data && entries.length === 0 && (
          <p className="outcome-dash-empty" role="status">
            <CheckCheck aria-hidden="true" className="size-4" strokeWidth={1.6} />
            {t("You're all caught up.")}
          </p>
        )}
        {focus && (
          <FocusStep
            // A new step is a new card: its decision, selection and request IDs never carry over.
            key={focus.key}
            row={focus}
            inbox={inbox}
            outcomes={outcomes}
            onOpen={() => open(focus)}
            onResolved={() => void load()}
          />
        )}
        {queue.length > 0 && (
          <ul className="outcome-rows outcome-dash-queue">
            {visibleQueue.map((entry) =>
              entry.kind === "approval" ? (
                <ApprovalRow
                  key={entry.key}
                  item={entry.item}
                  botName={bots.find((bot) => bot.id === entry.item.botId)?.name ?? t("Bot")}
                  canOpenChat={Boolean(entry.item.channelId && onOpenChannel)}
                  busy={busyApprovalId === entry.item.id}
                  onPrimary={() => {
                    if (isChatCardActionKind(entry.item.kind)) {
                      if (entry.item.channelId) {
                        onOpenChannel?.(entry.item.channelId, entry.item.messageId);
                      }
                    } else {
                      setConfirmingApproval(toActivityApproval(entry.item));
                    }
                  }}
                  onReject={
                    !isChatCardActionKind(entry.item.kind) || entry.item.kind === "user_question"
                      ? () => void decideApproval(entry.item, "reject")
                      : undefined
                  }
                />
              ) : entry.kind === "request" ? (
                <RequestRow
                  key={entry.key}
                  item={entry.item}
                  botName={bots.find((bot) => bot.id === entry.item.botId)?.name ?? t("Bot")}
                  canOpen={entry.item.link.type === "channel" && onOpenChannel !== undefined}
                  onOpen={() => onOpenChannel?.(entry.item.link.id)}
                  onRemove={outcomes.stopRequest ? () => void removeRequest(entry.item.key) : undefined}
                  removing={removingIds.has(entry.item.key)}
                />
              ) : entry.kind === "plugin_work" ? (
                <PluginWorkRow key={entry.key} item={entry.item} acknowledging={acknowledgingIds.has(entry.key)}
                  onAcknowledge={outcomes.acknowledgePluginWork ? () => void acknowledgeWork(entry.item) : undefined} />
              ) : entry.kind === "todo" ? (
                isTodoOutcome(entry.item.outcome) && <TodoRow key={entry.key} item={entry.item.outcome} attention={entry.item.attention}
                  disabled={todoActing} act={actOnTodo} handoff={todoHandoff} onSelectOutcome={onSelectOutcome}
                  update={(item, followUpAt) => mutateTodo(() => updateTodoFollowUp(outcomes, item, followUpAt))} />
              ) : (
                <li key={entry.key}>
                  <button
                    className="outcome-row outcome-dash-step"
                    data-category={entry.row.category}
                    onClick={() => open(entry.row)}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="outcome-row-title">{entry.row.title}</span>
                      <span className="outcome-row-meta">
                        <CategoryTag category={entry.row.category} />
                        {entry.row.next ? ` · ${brief(t(entry.row.next))}` : ""}
                      </span>
                    </span>
                    <Waiting since={entry.row.since} />
                    <span className="outcome-dash-act">
                      {t(attentionVerbs[entry.row.category])}
                      <ChevronRight aria-hidden="true" className="size-3" />
                    </span>
                  </button>
                </li>
              )
            )}
          </ul>
        )}
      </section>

      <div
        className="outcome-dash-mid"
        data-has-upcoming={upcomingTodos.length > 0 ? "true" : undefined}
        data-in-progress-dense={inProgressDense ? "true" : undefined}
      >
        <ActivitySection
          sectionRef={inProgressRef}
          title="In progress"
          description={null}
          emptyLabel="No goals in progress."
          items={inProgressItems}
          pluginWork={activePluginWork}
          pluginWorkSync={data?.activitySync}
          outcomeFoldedWork={data?.outcomeFoldedWork}
          foldedPluginWork={outcomes.foldedPluginWork}
          botName={(botId) => bots.find((bot) => bot.id === botId)?.name ?? t(botId ? "Bot" : "Unassigned")}
          botAvatar={botAvatar}
          cardMaxItems={cardMaxItems}
          showAll={showAll}
          showAllToggle={false}
          onToggleAll={toggleShowAll}
          viewAllAction={stats.total > 0 ? { label: t("View all"), onClick: onShowGoals } : undefined}
          onOpen={openActivity}
          canOpen={canOpenActivity}
          onRemove={outcomes.stopRequest ? (item) => void removeRequest(item.id) : undefined}
          canRemove={(item) => item.type === "request" && Boolean(outcomes.stopRequest)}
          removingIds={removingIds}
        />

        {upcomingTodos.length > 0 && (
          <section aria-label={t("Coming up")} className="outcome-dash-section">
            <SectionHeading
              title={t("Coming up")}
              count={String(upcomingTodos.length)}
              action={
                !allUpcomingTodos && upcomingTodos.length > DASHBOARD_ROW_LIMIT
                  ? { label: t("View all"), onClick: () => setAllUpcomingTodos(true) }
                  : { label: t("View all"), onClick: onShowGoals }
              }
            />
            <ul className="outcome-rows">
              {visibleUpcomingTodos.map((entry) => {
                const { outcome } = entry;
                const botName = outcome.botId ? bots.find((bot) => bot.id === outcome.botId)?.name : null;
                const hierarchy = resolveOutcomeHierarchy(outcome);
                const parentDisplay = hierarchy.parentTitle ?? (hierarchy.parentId ? `#${hierarchy.parentId.slice(0, 8)}` : null);
                const hint = relativeDayHint(entry.targetAt);
                const targetLabel = hint
                  ? `${t(hint.key)} ${formatTodoDateTime(entry.targetAt, locale, { timeOnly: true })}`
                  : formatTodoDateTime(entry.targetAt, locale, { compact: true });
                return (
                  <li key={entry.key} data-upcoming-todo={entry.key} data-reason={entry.reason}>
                    <button
                      type="button"
                      className="outcome-row outcome-dash-step outcome-upcoming-row"
                      onClick={() => onSelectOutcome(outcome.id)}
                    >
                      <span className="outcome-upcoming-body">
                        <span className="outcome-upcoming-head">
                          <span className="outcome-row-title">{outcome.title}</span>
                          <time
                            className="outcome-dash-wait"
                            data-stale={entry.reason === "prepare_now" || undefined}
                            dateTime={entry.targetAt}
                            title={formatTodoDateTime(entry.targetAt, locale)}
                          >
                            {targetLabel}
                          </time>
                        </span>
                        <span className="outcome-row-meta">
                          <span className="outcome-row-badges">
                            <span className="outcome-upcoming-tag" data-reason={entry.reason}>
                              {t(todoUpcomingReasonLabels[entry.reason])}
                            </span>
                            {entry.reason === "auto_run" && outcome.status === "preparing" && (
                              <span className="outcome-upcoming-tag" data-reason="preparing">{t("Preparing")}</span>
                            )}
                            {hierarchy.isParent && (
                              <span className="outcome-role-badge" data-role="parent">
                                {t("Parent task")} · {t("{count} subtasks", { count: hierarchy.childCount })}
                              </span>
                            )}
                            {hierarchy.isChild && (
                              <span className="outcome-role-badge" data-role="child">
                                {t("Subtask")}
                              </span>
                            )}
                            {hierarchy.isChild && hierarchy.parentId && parentDisplay && (
                              <span
                                role="link"
                                tabIndex={0}
                                className="outcome-parent-ref outcome-parent-link"
                                title={parentDisplay}
                                onClick={(event) => {
                                  event.stopPropagation();
                                  onSelectOutcome(hierarchy.parentId!);
                                }}
                                onKeyDown={(event) => {
                                  if (event.key === "Enter" || event.key === " ") {
                                    event.preventDefault();
                                    event.stopPropagation();
                                    onSelectOutcome(hierarchy.parentId!);
                                  }
                                }}
                              >
                                {t("Parent task: {title}", { title: parentDisplay })}
                              </span>
                            )}
                          </span>
                          {botName && <> · {botName}</>}
                          {entry.reason !== "due_soon" && outcome.dueAt && (
                            <> · {t("Due")} <time dateTime={outcome.dueAt} title={formatTodoDateTime(outcome.dueAt, locale)}>{formatTodoDateTime(outcome.dueAt, locale, { dateOnly: true })}</time></>
                          )}
                        </span>
                      </span>
                      <ChevronRight aria-hidden="true" className="size-3 shrink-0 text-foreground-tertiary" />
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        )}
      </div>

      {(data?.activity != null || completedCount > 0) && (
        <ActivitySection
          title="Recently completed"
          description={null}
          emptyLabel={showAll ? "No completed history yet." : "No recently completed items."}
          items={completedItems}
          pluginWork={completedPluginWork}
          foldedPluginWork={outcomes.foldedPluginWork}
          botName={(botId) => bots.find((bot) => bot.id === botId)?.name ?? t(botId ? "Bot" : "Unassigned")}
          botAvatar={botAvatar}
          cardMaxItems={cardMaxItems}
          showAll={showAll}
          showAllToggle={data?.activity != null}
          showNextCheck={false}
          onToggleAll={toggleShowAll}
          collapsed={!completedExpanded}
          onToggleCollapsed={completedCount > 0 || completedExpanded ? () => setCompletedExpanded((previous) => !previous) : undefined}
          onOpen={openActivity}
          canOpen={canOpenActivity}
          onRemove={outcomes.stopRequest ? (item) => void removeRequest(item.id) : undefined}
          canRemove={(item) => item.type === "request" && Boolean(outcomes.stopRequest)}
          removingIds={removingIds}
        />
      )}
      {confirmingApproval && (
        <ApprovalConfirmDialog
          approval={confirmingApproval}
          busy={busyApprovalId === confirmingApproval.id}
          onCancel={() => setConfirmingApproval(null)}
          onConfirm={() => void decideApproval(confirmingApproval, "approve")}
        />
      )}
    </section></PluginAgentIconsProvider>
  );
}
