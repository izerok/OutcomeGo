import type { BotView } from "@outcomego/contracts";
import {
  Check,
  ChevronDown,
  CircleDashed,
  ClipboardList,
  Clock,
  Copy,
  History,
  LoaderCircle,
  Square,
  Target,
  X,
} from "lucide-react";
import {
  createContext,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import {
  type ActivityApproval,
  type ActivityOp,
  type ActivityTask,
  activityPanelApi,
  type BotActivitySummary,
  type BotActivityPanel as BotPanelData,
  EMPTY_PANEL_SUMMARY,
  type PanelSummary,
} from "../../client/activity-panel-api";
import {
  approvalErrorGuidanceKey,
  approvalKindLabelKey,
  approvalLandingTab,
  approvalTitleParts,
  approveActionLabelKey,
  approvedToastKey,
  type ActivityStatus,
  defaultOpIndex,
  elapsedSeconds,
  errorMessage,
  errorStatus,
  formatElapsedClock,
  formatElapsedCoarse,
  goalStatusLabelKey,
  headlineRest,
  isExceptionStatus,
  lastResultLabelKey,
  networkModeLabelKey,
  opKindLabelKey,
  opListSubtitle,
  panelTemplateLabelKey,
  resolveWaitingTasks,
  sortActivityTasks,
  statusLabelKey,
} from "../../lib/activity-panel";
import {
  isActivityStreamHealthy,
  subscribeActivityRefresh,
  subscribeActivityStreamHealth,
} from "../../lib/activity-events";
import { cn } from "../../lib/cn";
import { useI18n } from "../../lib/i18n";
import { BotAvatar } from "./avatar";

export type ActivityPanelTab = "activity" | "approvals" | "goals";

/* ------------------------------------------------------------------ */
/* Shared summary state: one poll feeds the floating card, the sidebar */
/* badges and the panel header so the three never disagree.           */
/* ------------------------------------------------------------------ */

interface ActivityPanelContextValue {
  summary: PanelSummary;
  byBot: ReadonlyMap<string, BotActivitySummary>;
  /** True once a summary has actually loaded; before that state is unknown, not idle. */
  loaded: boolean;
  /** True when the latest poll failed and the summary shown may be outdated. */
  stale: boolean;
  refresh: () => void;
  openBotPanel: (botId: string, tab: ActivityPanelTab) => void;
}

const ActivityPanelContext = createContext<ActivityPanelContextValue>({
  summary: EMPTY_PANEL_SUMMARY,
  byBot: new Map(),
  loaded: false,
  stale: false,
  refresh: () => undefined,
  openBotPanel: () => undefined,
});

export const useActivityPanel = (): ActivityPanelContextValue => useContext(ActivityPanelContext);

export function ActivityPanelProvider({
  children,
  onOpenBotPanel,
}: {
  children: ReactNode;
  onOpenBotPanel: (botId: string, tab: ActivityPanelTab) => void;
}) {
  const [summary, setSummary] = useState<PanelSummary>(EMPTY_PANEL_SUMMARY);
  const [loaded, setLoaded] = useState(false);
  const [stale, setStale] = useState(false);
  const generation = useRef(0);

  const refresh = useCallback(() => {
    const ticket = ++generation.current;
    activityPanelApi
      .summary()
      .then((next) => {
        if (generation.current !== ticket) return;
        setSummary(next);
        setLoaded(true);
        setStale(false);
      })
      .catch(() => {
        if (generation.current !== ticket) return;
        // Keep the last good summary; a failed poll must not blank badges
        // that were true a moment ago. It is marked stale instead, and a
        // summary that never loaded reads as unknown rather than idle.
        setStale(true);
      });
  }, []);

  useActivityLiveRefresh(refresh);
  useEffect(() => {
    refresh();
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", refresh);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", refresh);
    };
  }, [refresh]);

  const value = useMemo<ActivityPanelContextValue>(
    () => ({
      summary,
      byBot: new Map(summary.bots.map((bot) => [bot.botId, bot])),
      loaded,
      stale,
      refresh,
      openBotPanel: onOpenBotPanel,
    }),
    [summary, loaded, stale, refresh, onOpenBotPanel]
  );
  return <ActivityPanelContext.Provider value={value}>{children}</ActivityPanelContext.Provider>;
}

/* ------------------------------------------------------------------ */
/* Status presentation                                                 */
/* ------------------------------------------------------------------ */

const statusTone = (status: ActivityStatus): string => {
  switch (status) {
    case "waiting_approval":
      return "text-emerald-700 dark:text-emerald-300";
    case "failed":
      return "text-red-600 dark:text-red-400";
    case "running":
    case "verifying":
      return "text-blue-600 dark:text-blue-400";
    default:
      return "text-muted-foreground";
  }
};

const statusDot = (status: ActivityStatus): string => {
  switch (status) {
    case "waiting_approval":
      return "bg-emerald-500";
    case "failed":
      return "bg-red-500";
    case "running":
    case "verifying":
      return "bg-blue-500";
    case "done":
      return "bg-emerald-500";
    default:
      return "bg-foreground-tertiary";
  }
};

export function ActivityStatusIcon({
  status,
  className,
}: {
  status: ActivityStatus;
  className?: string;
}) {
  const classes = cn("size-4 shrink-0", statusTone(status), className);
  switch (status) {
    case "waiting_approval":
    case "submitted":
      return <Clock aria-hidden className={classes} strokeWidth={1.8} />;
    case "failed":
      return <X aria-hidden className={classes} strokeWidth={2} />;
    case "running":
    case "verifying":
      return (
        <LoaderCircle
          aria-hidden
          className={cn(classes, "motion-safe:animate-spin")}
          strokeWidth={1.8}
        />
      );
    case "done":
      return <Check aria-hidden className={classes} strokeWidth={2} />;
    case "stopped":
      return <Square aria-hidden className={classes} strokeWidth={1.8} />;
    default:
      return <CircleDashed aria-hidden className={classes} strokeWidth={1.8} />;
  }
}

const useNow = (intervalMs: number): number => {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
};

/**
 * Event-driven refresh for one activity surface: live product events
 * (debounced 300ms to coalesce bursts) drive updates while the stream is
 * healthy; a 3s poll runs only while it is disconnected and stops the
 * moment the stream reconnects.
 */
const useActivityLiveRefresh = (refresh: () => void) => {
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => {
    let debounce: number | undefined;
    const unsubscribe = subscribeActivityRefresh(() => {
      window.clearTimeout(debounce);
      debounce = window.setTimeout(() => refreshRef.current(), 300);
    });
    let timer: number | undefined;
    const syncPoll = (healthy: boolean) => {
      window.clearInterval(timer);
      timer = healthy ? undefined : window.setInterval(() => refreshRef.current(), 3_000);
    };
    syncPoll(isActivityStreamHealthy());
    const unsubscribeHealth = subscribeActivityStreamHealth(syncPoll);
    return () => {
      window.clearTimeout(debounce);
      window.clearInterval(timer);
      unsubscribe();
      unsubscribeHealth();
    };
  }, []);
};

/** Headline copy shared by the floating card and the panel status line. */
const headlineLine = (
  summary: BotActivitySummary | undefined,
  now: number,
  t: (key: string, values?: Record<string, string | number>) => string,
  options?: { unknown?: boolean; stale?: boolean }
): string => {
  // No summary (not loaded yet, or the bot is absent from the overview
  // in a create/archive race) is unknown, never a fabricated "Idle".
  if (!summary) return t("Status unknown");
  const params = summary.headlineParams;
  // Waiting with nothing to approve is "waiting for you", not "approve".
  const label =
    summary.headlineStatus === "waiting_approval" &&
    params !== undefined &&
    params.pendingApprovals === 0 &&
    params.waitingTasks > 0
      ? t("Waiting for you")
      : t(statusLabelKey(summary.headlineStatus));
  let rest = headlineRest(summary.headlineText, label);
  if (params) {
    if (summary.headlineStatus === "waiting_approval") {
      rest =
        params.pendingApprovals > 0
          ? t("{count} to approve", { count: params.pendingApprovals })
          : params.waitingTasks > 0
            ? t("{count} waiting on you", { count: params.waitingTasks })
            : "";
    } else if (summary.headlineStatus === "running" && params.running > 1) {
      rest = t("{count} tasks", { count: params.running });
    }
  }
  const elapsed = summary.headlineStatus === "idle" ? null : elapsedSeconds(summary.sinceAt, now);
  const clock = elapsed === null ? "" : ` · ${formatElapsedClock(elapsed)}`;
  const line = rest ? `${label} · ${rest}${clock}` : `${label}${clock}`;
  return options?.stale ? `${line} · ${t("may be outdated")}` : line;
};

type Translate = (key: string, values?: Record<string, string | number>) => string;

/** Frosted light-green surface for the waiting-for-approval prompt. */
const WAITING_PILL =
  "border border-emerald-600/25 bg-emerald-400/15 text-emerald-800 shadow-[inset_0_1px_0_rgba(255,255,255,0.35)] backdrop-blur-md dark:border-emerald-300/25 dark:bg-emerald-300/15 dark:text-emerald-200";

/** Translate a known server template string; free text passes through. */
const templateText = (text: string, t: Translate): string => {
  const key = panelTemplateLabelKey(text);
  return key ? t(key) : text;
};

/** Translate a templated approval title's prefix; the masked rest stays. */
const approvalTitleText = (title: string, t: Translate): string => {
  const parts = approvalTitleParts(title);
  if (!parts) return title;
  return parts.rest ? `${t(parts.key)} · ${parts.rest}` : t(parts.key);
};

/** Keep Tab inside an open dialog instead of escaping to the page behind it. */
const trapTabKey = (event: ReactKeyboardEvent<HTMLElement>) => {
  if (event.key !== "Tab") return;
  const focusable = [
    ...event.currentTarget.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    ),
  ].filter((element) => element.offsetParent !== null || element === document.activeElement);
  if (focusable.length === 0) return;
  const first = focusable[0]!;
  const last = focusable[focusable.length - 1]!;
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
};

/* ------------------------------------------------------------------ */
/* Global pending entry                               */
/* ------------------------------------------------------------------ */

/** Global "needs you" entry at the top of the sidebar; hidden when clear. */
export function ActivityPendingEntry({ compact = false }: { compact?: boolean }) {
  const { t } = useI18n();
  const { summary, openBotPanel } = useActivityPanel();
  const waitingTasks = summary.global.waitingTasks ?? 0;
  // The needs-you total covers actionable approvals and waiting tasks with
  // no approval object; never report less than their sum.
  const total = Math.max(
    summary.global.pendingTotal,
    summary.global.pendingApprovals + waitingTasks
  );
  if (total <= 0) return null;
  const first =
    summary.bots.find((bot) => bot.pendingApprovals > 0) ??
    summary.bots.find((bot) => (bot.waitingTasks ?? 0) > 0);
  const open = () => {
    if (first) openBotPanel(first.botId, approvalLandingTab(first.pendingApprovals));
  };
  if (compact) {
    return (
      <button
        aria-label={t("{count} need you", { count: total })}
        className="relative mx-auto grid size-11 place-items-center rounded-[10px] text-amber-700 outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring/40 dark:text-amber-400"
        data-activity-pending=""
        onClick={open}
        type="button"
      >
        <Clock aria-hidden className="size-5" strokeWidth={1.8} />
        <span className="absolute right-0.5 top-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500 px-0.5 text-[10px] font-semibold leading-none text-white dark:text-black">
          {total > 99 ? "99+" : total}
        </span>
      </button>
    );
  }
  return (
    <div className="px-3 pb-2">
      <button
        className="flex min-h-11 w-full items-center gap-2 rounded-[10px] border border-amber-500/30 bg-amber-500/10 px-3 text-left outline-none hover:bg-amber-500/15 focus-visible:ring-2 focus-visible:ring-ring/40"
        data-activity-pending=""
        onClick={open}
        type="button"
      >
        <Clock
          aria-hidden
          className="size-4 shrink-0 text-amber-700 dark:text-amber-400"
          strokeWidth={1.8}
        />
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium">
          {t("{count} need you", { count: total })}
        </span>
        {summary.global.pendingApprovals > 0 && (
          <span className="shrink-0 text-[12px] tabular-nums text-amber-700 dark:text-amber-400">
            {t("{count} to approve", { count: summary.global.pendingApprovals })}
          </span>
        )}
        {waitingTasks > 0 && (
          <span className="shrink-0 text-[12px] tabular-nums text-amber-700 dark:text-amber-400">
            {t("{count} waiting on you", { count: waitingTasks })}
          </span>
        )}
      </button>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Floating card over the chat column                                  */
/* ------------------------------------------------------------------ */

export function ActivityFloatingCard({
  bot,
  onOpen,
}: {
  bot: BotView;
  onOpen: (tab: ActivityPanelTab) => void;
}) {
  const { t } = useI18n();
  const { byBot, loaded, stale } = useActivityPanel();
  const summary = byBot.get(bot.id);
  const now = useNow(1000);
  const status = summary?.headlineStatus ?? "idle";
  const line = headlineLine(summary, now, t, { unknown: !loaded, stale: stale && loaded });
  return (
    <>
      {/* Translucent blur fade the messages scroll under; no hard line. */}
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 z-10 h-[118px] bg-background/55 backdrop-blur-[12px] backdrop-saturate-150 [mask-image:linear-gradient(to_bottom,black_55%,transparent)]"
        data-activity-topfade=""
      />
      <button
        aria-label={t("Open {name}'s activity: {status}", { name: bot.name, status: line })}
        className="absolute left-1/2 top-[54px] z-20 flex min-h-11 min-w-[148px] max-w-[92%] -translate-x-1/2 flex-col items-center rounded-[24px] border border-border bg-background px-[18px] pb-[11px] pt-[30px] shadow-[0_8px_28px_rgba(0,0,0,0.10)] outline-none transition-shadow hover:shadow-[0_10px_32px_rgba(0,0,0,0.14)] focus-visible:ring-2 focus-visible:ring-ring/50"
        data-activity-floating-card=""
        onClick={() => onOpen(approvalLandingTab(summary?.pendingApprovals ?? 0))}
        type="button"
      >
        <span className="absolute -top-6 left-1/2 -translate-x-1/2">
          <span className="relative block rounded-full border-[2.5px] border-background">
            <BotAvatar bot={bot} className="!size-[50px]" mode="still" />
            <span
              aria-hidden
              className={cn(
                "absolute bottom-0.5 right-0 size-2.5 rounded-full border-2 border-background",
                statusDot(status),
                isExceptionStatus(status) && "motion-safe:animate-pulse"
              )}
            />
          </span>
        </span>
        <span className="max-w-[300px] truncate text-[16px] font-semibold leading-tight">
          {bot.name}
        </span>
        <span
          className={cn(
            "mt-[3px] max-w-[300px] truncate text-[12px] tabular-nums",
            status === "waiting_approval"
              ? cn("rounded-full px-2.5 py-0.5 font-semibold", WAITING_PILL)
              : isExceptionStatus(status)
                ? cn("font-semibold", statusTone(status))
                : "text-muted-foreground"
          )}
        >
          {line}
        </span>
      </button>
    </>
  );
}

/* ------------------------------------------------------------------ */
/* Approval confirmation layer                                         */
/* ------------------------------------------------------------------ */

export function ApprovalConfirmDialog({
  approval,
  busy,
  onCancel,
  onConfirm,
}: {
  approval: ActivityApproval;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const restoreRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    restoreRef.current = document.activeElement as HTMLElement | null;
    // The safe action takes focus first; approving is one deliberate Tab away.
    cancelRef.current?.focus();
    return () => restoreRef.current?.focus?.({ preventScroll: true });
  }, []);

  // Portaled to <body>: the inspector column is transformed, which would
  // otherwise trap this fixed overlay inside its 340px width.
  return createPortal(
    <div
      className="fixed inset-0 z-[70] flex items-center justify-end bg-black/40 p-4 max-[760px]:items-end max-[760px]:p-0"
      data-activity-confirm=""
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onCancel();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          if (!busy) onCancel();
        } else {
          trapTabKey(event);
        }
      }}
      role="presentation"
    >
      <div
        aria-label={t("Review before approving")}
        aria-modal="true"
        className="flex max-h-[86vh] w-full max-w-[480px] flex-col overflow-hidden rounded-[18px] bg-background shadow-2xl max-[760px]:max-h-[92dvh] max-[760px]:max-w-full max-[760px]:rounded-b-none"
        role="dialog"
      >
        <div className="border-b border-border px-5 py-4">
          <p className="text-[11px] font-medium uppercase tracking-wide text-amber-700 dark:text-amber-400">
            {t(approvalKindLabelKey(approval.kind))}
          </p>
          <h3 className="mt-0.5 text-[16px] font-semibold leading-snug">
            {approvalTitleText(approval.title, t)}
          </h3>
          {approval.detail && (
            <p className="mt-1 text-[13px] text-muted-foreground">{approval.detail}</p>
          )}
        </div>
        <dl className="min-h-0 flex-1 overflow-y-auto px-5 py-4 text-[13px]">
          {approval.instanceName && (
            <div className="mb-3">
              <dt className="text-[12px] text-muted-foreground">{t("Vault")}</dt>
              <dd className="mt-0.5 break-words font-medium">{approval.instanceName}</dd>
            </div>
          )}
          {approval.networkMode && (
            <div className="mb-3">
              <dt className="text-[12px] text-muted-foreground">{t("Network mode")}</dt>
              <dd className="mt-0.5 break-words font-medium">
                {(() => {
                  const modeKey = networkModeLabelKey(approval.networkMode);
                  return modeKey ? t(modeKey) : approval.networkMode;
                })()}
              </dd>
            </div>
          )}
          {approval.rulesSummary && (
            <div className="mb-3">
              <dt className="text-[12px] text-muted-foreground">{t("Rules")}</dt>
              <dd className="mt-1 whitespace-pre-wrap break-words rounded-[10px] bg-muted px-3 py-2.5 leading-relaxed">
                {approval.rulesSummary}
              </dd>
            </div>
          )}
          {approval.contractSummary && (
            <div className="mb-3">
              <dt className="text-[12px] text-muted-foreground">{t("Goal contract")}</dt>
              <dd className="mt-1 whitespace-pre-wrap break-words rounded-[10px] bg-muted px-3 py-2.5 leading-relaxed">
                {approval.contractSummary}
              </dd>
            </div>
          )}
          {approval.recipient && (
            <div className="mb-3">
              <dt className="text-[12px] text-muted-foreground">{t("Recipient")}</dt>
              <dd className="mt-0.5 break-words font-medium">{approval.recipient}</dd>
            </div>
          )}
          {approval.subject && (
            <div className="mb-3">
              <dt className="text-[12px] text-muted-foreground">{t("Subject")}</dt>
              <dd className="mt-0.5 break-words font-medium">{approval.subject}</dd>
            </div>
          )}
          {approval.body && (
            <div>
              <dt className="text-[12px] text-muted-foreground">{t("Full text")}</dt>
              <dd className="mt-1 whitespace-pre-wrap break-words rounded-[10px] bg-muted px-3 py-2.5 leading-relaxed">
                {approval.body}
              </dd>
            </div>
          )}
          {(approval.candidateCount ?? 0) > 1 && (
            <p className="mt-3 rounded-[10px] bg-amber-500/[0.09] px-3 py-2.5 text-[12.5px] leading-snug">
              {t(
                "{count} saved logins match. Choose which one may be read on the approval card in chat.",
                { count: approval.candidateCount ?? 0 }
              )}
            </p>
          )}
          <p className="mt-3 text-[12px] text-muted-foreground">
            {t("Credentials in this text are masked before they reach this screen.")}
          </p>
        </dl>
        <div className="flex items-center justify-end gap-2 border-t border-border px-5 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <button
            className="min-h-11 rounded-full px-4 text-[13px] font-medium outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
            disabled={busy}
            onClick={onCancel}
            ref={cancelRef}
            type="button"
          >
            {t("Cancel")}
          </button>
          <button
            className="min-h-11 rounded-full bg-foreground px-4 text-[13px] font-semibold text-background outline-none hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50"
            disabled={busy || (approval.candidateCount ?? 0) > 1}
            onClick={onConfirm}
            type="button"
          >
            {busy ? t("Approving…") : t(approveActionLabelKey(approval.kind))}
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}

/* ------------------------------------------------------------------ */
/* Task drawer (right edge, full height): left is only status + action + kind + time; every     */
/* command, exit code, output and file detail lives on the right.     */
/* ------------------------------------------------------------------ */

const opTime = (iso: string, locale: string): string => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
};

const taskTime = (iso: string, locale: string): string => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  return sameDay
    ? date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString(locale, { month: "short", day: "numeric" }) +
        " " +
        date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
};

function OpDetail({ op, botName }: { op: ActivityOp; botName: string }) {
  const { locale, t } = useI18n();
  const [outputOpen, setOutputOpen] = useState(true);
  useEffect(() => setOutputOpen(true), [op.id]);
  const duration =
    op.endedAt && op.startedAt
      ? Math.max(0, Math.round((Date.parse(op.endedAt) - Date.parse(op.startedAt)) / 1000))
      : null;
  return (
    <div className="min-w-0 px-5 py-4">
      <h4 className="break-words text-[16px] font-semibold leading-snug">
        {templateText(op.title, t)}
      </h4>
      <p className="mt-1 flex flex-wrap items-center gap-x-2 text-[12px] tabular-nums text-muted-foreground">
        <span>{botName}</span>
        <span aria-hidden>·</span>
        <span>{taskTime(op.startedAt, locale)}</span>
        {op.kind && t(opKindLabelKey(op.kind)) !== templateText(op.title, t) && (
          <>
            <span aria-hidden>·</span>
            <span>{t(opKindLabelKey(op.kind))}</span>
          </>
        )}
        {duration !== null && (
          <>
            <span aria-hidden>·</span>
            <span>{formatElapsedCoarse(duration)}</span>
          </>
        )}
        <span className={cn("inline-flex items-center gap-1 font-medium", statusTone(op.status))}>
          <ActivityStatusIcon className="size-3.5" status={op.status} />
          {t(statusLabelKey(op.status))}
        </span>
      </p>

      {op.detail && (
        <p className="mt-4 whitespace-pre-wrap break-words text-[13px] leading-relaxed">
          {op.kind === "approval" ? approvalTitleText(op.detail, t) : op.detail}
        </p>
      )}

      {op.toolName && (
        <p className="mt-4 text-[12px] text-muted-foreground">
          {t("Tool name")}{" "}
          <span className="font-mono text-[12px] text-foreground">{op.toolName}</span>
        </p>
      )}

      {op.kind === "reasoning" && !op.detail && !op.command && !op.output && (
        <p className="mt-4 text-[13px] leading-relaxed text-muted-foreground">
          {(op.repeatCount ?? 1) > 1
            ? `${t("{count} times", { count: op.repeatCount ?? 1 })} · `
            : ""}
          {t("Thinking is shown as time only; no separate content is stored.")}
        </p>
      )}

      {op.command && (
        <div className="mt-4 overflow-hidden rounded-[10px] bg-muted">
          <div className="flex items-center gap-2 px-3 pt-2">
            <span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
              {t("Command")}
            </span>
            {op.exitCode !== undefined && (
              <span
                className={cn(
                  "ml-auto rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums",
                  op.exitCode === 0
                    ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400"
                    : "bg-red-500/15 text-red-600 dark:text-red-400"
                )}
              >
                {t("Exit {code}", { code: op.exitCode })}
              </span>
            )}
            <button
              aria-label={t("Copy command")}
              className={cn(
                "-my-1 grid size-11 shrink-0 place-items-center rounded-full outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring/40",
                op.exitCode === undefined && "ml-auto"
              )}
              onClick={() => {
                void navigator.clipboard
                  ?.writeText(op.command ?? "")
                  .then(() => toast.success(t("Copied")))
                  .catch(() => toast.error(t("Couldn't copy")));
              }}
              type="button"
            >
              <Copy aria-hidden className="size-4" strokeWidth={1.8} />
            </button>
          </div>
          <pre className="overflow-x-auto whitespace-pre-wrap break-all px-3 pb-3 pt-1 font-mono text-[12px] leading-[1.65] [overflow-wrap:anywhere]">
            {op.command}
          </pre>
          {op.commandTruncated && (
            <p className="px-3 pb-2.5 text-[12px] text-muted-foreground">
              {t("This command was truncated; only the first part is shown.")}
            </p>
          )}
        </div>
      )}

      {!op.command && op.exitCode !== undefined && (
        <p className="mt-4 text-[13px] tabular-nums">
          <span
            className={cn(
              "rounded-full px-2 py-0.5 text-[11px] font-medium",
              op.exitCode === 0
                ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400"
                : "bg-red-500/15 text-red-600 dark:text-red-400"
            )}
          >
            {t("Exit {code}", { code: op.exitCode })}
          </span>
        </p>
      )}

      {op.output && (
        <div className="mt-4">
          <button
            aria-expanded={outputOpen}
            className="flex min-h-11 items-center gap-1.5 rounded-full px-2 text-[13px] font-medium outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring/40"
            onClick={() => setOutputOpen((open) => !open)}
            type="button"
          >
            <ChevronDown
              aria-hidden
              className={cn("size-4 transition-transform", outputOpen && "rotate-180")}
              strokeWidth={1.8}
            />
            {outputOpen
              ? t("Hide output")
              : op.outputTruncated
                ? t("Show output (truncated)")
                : t("Show output")}
          </button>
          {outputOpen && op.outputTruncated && (
            <p className="mb-1.5 px-2 text-[12px] text-muted-foreground">
              {t("This output was truncated; only the first part is shown.")}
            </p>
          )}
          {outputOpen && (
            <pre className="max-h-[320px] overflow-auto whitespace-pre-wrap break-all rounded-[10px] bg-muted px-3 py-2.5 font-mono text-[12px] leading-[1.65] [overflow-wrap:anywhere]">
              {op.output}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

export function ActivityTaskDialog({
  botName,
  task,
  tasks,
  approval,
  busyApprovalId,
  onClose,
  onSelectTask,
  onApprove,
  onReject,
}: {
  botName: string;
  task: ActivityTask;
  tasks: ActivityTask[];
  approval: ActivityApproval | null;
  busyApprovalId: string | null;
  onClose: () => void;
  onSelectTask: (task: ActivityTask) => void;
  onApprove: (approval: ActivityApproval) => void;
  onReject: (approval: ActivityApproval) => void;
}) {
  const { locale, t } = useI18n();
  const [ops, setOps] = useState<ActivityOp[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [opsStale, setOpsStale] = useState(false);
  const [opsTruncated, setOpsTruncated] = useState(false);
  const [selectedOpId, setSelectedOpId] = useState<string | null>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const loadSeq = useRef(0);
  const selectedOpIdRef = useRef<string | null>(null);
  selectedOpIdRef.current = selectedOpId;

  useEffect(() => {
    restoreRef.current = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    return () => restoreRef.current?.focus?.({ preventScroll: true });
  }, []);

  // Load once, then keep the open drawer fresh on live events (3s poll only while disconnected)
  // without blanking the log or stealing the selected step. A sequence
  // ticket keeps a slow earlier response from resurrecting stale ops.
  const loadOps = useCallback(
    (initial: boolean) => {
      const ticket = ++loadSeq.current;
      activityPanelApi
        .taskDetail(task.id)
        .then((detail) => {
          if (loadSeq.current !== ticket) return;
          setOps(detail.ops);
          setOpsTruncated(detail.truncated);
          setLoadError(false);
          setOpsStale(false);
          const keep = selectedOpIdRef.current;
          if (!keep || !detail.ops.some((op) => op.id === keep)) {
            const index = defaultOpIndex(detail.ops);
            setSelectedOpId(index >= 0 ? detail.ops[index]!.id : null);
          }
        })
        .catch(() => {
          if (loadSeq.current !== ticket) return;
          if (initial) {
            setOps([]);
            setLoadError(true);
          } else {
            setOpsStale(true);
          }
        });
    },
    [task.id]
  );

  useEffect(() => {
    setOps(null);
    setLoadError(false);
    setOpsStale(false);
    setOpsTruncated(false);
    setSelectedOpId(null);
    selectedOpIdRef.current = null;
    loadOps(true);
    return () => {
      loadSeq.current += 1;
    };
  }, [loadOps]);

  useActivityLiveRefresh(() => loadOps(false));
  const selectedOp = ops?.find((op) => op.id === selectedOpId) ?? null;
  const taskIndex = tasks.findIndex((entry) => entry.id === task.id);
  const stepTask = useCallback(
    (delta: number) => {
      const next = tasks[taskIndex + delta];
      if (next) onSelectTask(next);
    },
    [tasks, taskIndex, onSelectTask]
  );

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>('[aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [selectedOpId]);

  const moveOp = (delta: number) => {
    if (!ops || ops.length === 0) return;
    const index = ops.findIndex((op) => op.id === selectedOpId);
    const next = ops[Math.max(0, Math.min(ops.length - 1, index + delta))];
    if (next) setSelectedOpId(next.id);
  };

  // Portaled to <body> for the same transformed-ancestor reason as above.
  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex justify-end bg-black/40"
      data-activity-task-dialog=""
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onClose();
        } else if (event.key === "Tab") {
          trapTabKey(event);
        } else if (event.key === "[") {
          event.preventDefault();
          stepTask(-1);
        } else if (event.key === "]") {
          event.preventDefault();
          stepTask(1);
        } else if (event.key === "ArrowDown") {
          event.preventDefault();
          moveOp(1);
        } else if (event.key === "ArrowUp") {
          event.preventDefault();
          moveOp(-1);
        }
      }}
      role="presentation"
    >
      <div
        aria-label={templateText(task.title, t)}
        aria-modal="true"
        className="flex h-full w-full max-w-[min(900px,92vw)] flex-col overflow-hidden rounded-l-[18px] bg-background shadow-2xl motion-safe:animate-in motion-safe:slide-in-from-right-full max-[760px]:max-w-full max-[760px]:rounded-none"
        role="dialog"
      >
        <div className="flex items-start gap-3 border-b border-border px-5 py-4">
          <div className="min-w-0 flex-1">
            <h3 className="break-words text-[17px] font-semibold leading-snug">
              {templateText(task.title, t)}
            </h3>
            <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[12px] tabular-nums text-muted-foreground">
              <span>{botName}</span>
              <span aria-hidden>·</span>
              <span
                className={cn(
                  "inline-flex items-center gap-1 font-medium",
                  statusTone(task.status)
                )}
              >
                <ActivityStatusIcon className="size-3.5" status={task.status} />
                {t(statusLabelKey(task.status))}
              </span>
              <span aria-hidden>·</span>
              <span>{taskTime(task.startedAt, locale)}</span>
            </p>
            {task.detailLine &&
              templateText(task.detailLine, t) !== t(statusLabelKey(task.status)) && (
                <p className="mt-0.5 truncate text-[12.5px] text-muted-foreground">
                  {templateText(task.detailLine, t)}
                </p>
              )}
          </div>
          <button
            aria-label={t("Close")}
            className="grid size-11 shrink-0 place-items-center rounded-full outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring/40"
            onClick={onClose}
            ref={closeRef}
            type="button"
          >
            <X aria-hidden className="size-5" strokeWidth={1.8} />
          </button>
        </div>

        {(opsStale || opsTruncated) && ops !== null && ops.length > 0 && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-amber-500/[0.07] px-5 py-1.5 text-[12.5px] text-muted-foreground">
            {opsStale && <span>{t("Refresh failed; showing the last loaded steps.")}</span>}
            {opsTruncated && (
              <span>{t("This step list was truncated; only part of it is shown.")}</span>
            )}
            {opsStale && (
              <button
                className="min-h-11 rounded-full px-3 font-medium text-foreground outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring/40"
                onClick={() => loadOps(false)}
                type="button"
              >
                {t("Retry")}
              </button>
            )}
          </div>
        )}

        {ops === null ? (
          <p
            className="grid flex-1 place-items-center px-5 py-10 text-[13px] text-muted-foreground"
            role="status"
          >
            {t("Loading activity…")}
          </p>
        ) : ops.length === 0 ? (
          <div className="grid flex-1 place-items-center px-5 py-10 text-center">
            <div>
              <p className="text-[13px] text-muted-foreground">
                {loadError
                  ? t("Couldn't load this task's activity.")
                  : t("No steps recorded for this task yet.")}
              </p>
              {loadError && (
                <button
                  className="mt-2 min-h-11 rounded-full px-4 text-[13px] font-medium outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring/40"
                  onClick={() => loadOps(true)}
                  type="button"
                >
                  {t("Retry")}
                </button>
              )}
            </div>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 max-[760px]:flex-col">
            <div
              aria-label={t("Steps")}
              className="w-[248px] shrink-0 overflow-y-auto border-r border-border py-2 max-[760px]:flex max-[760px]:w-full max-[760px]:gap-1.5 max-[760px]:overflow-x-auto max-[760px]:overflow-y-hidden max-[760px]:border-b max-[760px]:border-r-0 max-[760px]:px-3"
              ref={listRef}
              role="listbox"
            >
              {ops.map((op) => {
                const selected = op.id === selectedOpId;
                return (
                  <button
                    aria-selected={selected}
                    className={cn(
                      "relative flex min-h-11 w-full items-center gap-2 px-3 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 max-[760px]:w-auto max-[760px]:shrink-0 max-[760px]:rounded-full max-[760px]:border max-[760px]:border-border",
                      selected
                        ? "bg-selected font-semibold max-[760px]:bg-foreground max-[760px]:text-background"
                        : "hover:bg-hover"
                    )}
                    key={op.id}
                    onClick={() => setSelectedOpId(op.id)}
                    role="option"
                    title={templateText(op.title, t)}
                    type="button"
                  >
                    {selected && (
                      <span
                        aria-hidden
                        className="absolute inset-y-1 left-0 w-0.5 rounded bg-foreground max-[760px]:hidden"
                      />
                    )}
                    <ActivityStatusIcon status={op.status} />
                    <span className="min-w-0 flex-1 max-[760px]:flex-none">
                      <span className="block truncate text-[13.5px] leading-tight max-[760px]:max-w-[140px]">
                        {templateText(op.title, t)}
                      </span>
                      {(() => {
                        const subtitle = opListSubtitle({
                          kind: op.kind,
                          titleKey: op.title,
                          repeatCount: op.repeatCount,
                          durationSeconds:
                            op.endedAt && op.startedAt
                              ? Math.max(
                                  0,
                                  Math.round(
                                    (Date.parse(op.endedAt) - Date.parse(op.startedAt)) / 1000
                                  )
                                )
                              : null,
                        });
                        const parts = [
                          subtitle.kindKey ? t(subtitle.kindKey) : null,
                          subtitle.repeatCount
                            ? t("{count} times", { count: subtitle.repeatCount })
                            : null,
                          subtitle.durationSeconds
                            ? formatElapsedCoarse(subtitle.durationSeconds)
                            : null,
                        ].filter(Boolean);
                        return parts.length > 0 ? (
                          <span className="block truncate text-[11px] leading-tight text-muted-foreground max-[760px]:hidden">
                            {parts.join(" · ")}
                          </span>
                        ) : null;
                      })()}
                    </span>
                    <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                      {opTime(op.startedAt, locale)}
                    </span>
                  </button>
                );
              })}
            </div>
            <div className="min-h-0 min-w-0 flex-1 overflow-y-auto">
              {selectedOp ? (
                <OpDetail botName={botName} op={selectedOp} />
              ) : (
                <p className="px-5 py-10 text-[13px] text-muted-foreground">
                  {t("Pick a step to see its details.")}
                </p>
              )}
            </div>
          </div>
        )}

        {approval && (
          <div className="flex flex-wrap items-center gap-2 border-t border-border px-5 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
            <span className="min-w-0 flex-1 truncate text-[13px]">
              <span className="font-medium text-emerald-700 dark:text-emerald-300">
                {t("Waiting for your approval")}
              </span>
              <span className="text-muted-foreground">
                {" "}
                · {approvalTitleText(approval.title, t)}
              </span>
            </span>
            <button
              className="min-h-11 rounded-full px-4 text-[13px] font-medium text-red-600 outline-none hover:bg-red-500/10 focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50 dark:text-red-400"
              disabled={busyApprovalId !== null}
              onClick={() => onReject(approval)}
              type="button"
            >
              {t("Reject")}
            </button>
            <button
              className="min-h-11 rounded-full bg-foreground px-4 text-[13px] font-semibold text-background outline-none hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50"
              disabled={busyApprovalId !== null}
              onClick={() => onApprove(approval)}
              type="button"
            >
              {t("Review and approve…")}
            </button>
          </div>
        )}
      </div>
    </div>,
    document.body
  );
}

/* ------------------------------------------------------------------ */
/* Right column: the current bot's panel                               */
/* ------------------------------------------------------------------ */

const TABS: Array<{ id: ActivityPanelTab; labelKey: string; Icon: typeof ClipboardList }> = [
  { id: "activity", labelKey: "Activity", Icon: ClipboardList },
  { id: "approvals", labelKey: "To approve", Icon: Clock },
  { id: "goals", labelKey: "Goals", Icon: Target },
];

function GroupHeading({
  title,
  open,
  onToggle,
}: {
  title: string;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <button
      aria-expanded={open}
      className="flex min-h-11 w-full items-center gap-1.5 rounded-[8px] px-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
      onClick={onToggle}
      type="button"
    >
      <span className="flex-1 text-[18px] font-semibold leading-tight">{title}</span>
      <ChevronDown
        aria-hidden
        className={cn(
          "size-4 shrink-0 text-muted-foreground transition-transform",
          !open && "-rotate-90"
        )}
        strokeWidth={1.8}
      />
    </button>
  );
}

function TaskRow({
  task,
  onOpen,
}: {
  task: ActivityTask;
  onOpen: (task: ActivityTask, trigger: HTMLElement) => void;
}) {
  const { locale, t } = useI18n();
  const now = useNow(30_000);
  const waiting = task.status === "waiting_approval";
  // Only a server-reported wait start may be called waiting time; without
  // one the honest label is how long the task has been running.
  const waited = waiting ? elapsedSeconds(task.waitingSince, now) : null;
  const ranFor = waiting && waited === null ? elapsedSeconds(task.startedAt, now) : null;
  const elapsed = waited ?? ranFor;
  // A detail line that only repeats the status pill ("Running" under
  // 运行中) adds nothing; keep only real detail.
  const detailText =
    task.detailLine && templateText(task.detailLine, t) !== t(statusLabelKey(task.status))
      ? templateText(task.detailLine, t)
      : null;
  return (
    <button
      className="flex min-h-[57px] w-full items-center gap-2.5 rounded-[10px] px-2 py-2 text-left outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring/40"
      data-activity-task={task.id}
      onClick={(event) => onOpen(task, event.currentTarget)}
      type="button"
    >
      <ActivityStatusIcon status={task.status} />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="min-w-0 truncate text-[14px] font-medium leading-tight">
            {templateText(task.title, t)}
          </span>
          <span
            className={cn(
              "shrink-0 rounded-full px-1.5 py-px text-[11px] font-medium leading-[15px]",
              task.status === "waiting_approval" &&
                "border border-emerald-600/25 bg-emerald-400/15 text-emerald-800 backdrop-blur-md dark:border-emerald-300/25 dark:bg-emerald-300/15 dark:text-emerald-200",
              task.status === "failed" && "bg-red-500/12 text-red-600 dark:text-red-400",
              !isExceptionStatus(task.status) &&
                "bg-black/[0.05] text-muted-foreground dark:bg-white/[0.08]"
            )}
          >
            {t(statusLabelKey(task.status))}
          </span>
        </span>
        {(detailText || elapsed !== null) && (
          <span className="mt-0.5 block truncate text-[12.5px] leading-tight text-muted-foreground">
            {detailText}
            {detailText && elapsed !== null ? " · " : ""}
            {elapsed !== null &&
              (waited !== null
                ? t("waiting {duration}", { duration: formatElapsedCoarse(elapsed) })
                : t("running for {duration}", { duration: formatElapsedCoarse(elapsed) }))}
          </span>
        )}
      </span>
      <span className="shrink-0 text-[12px] tabular-nums text-muted-foreground">
        {taskTime(task.startedAt, locale)}
      </span>
    </button>
  );
}

export function BotActivityPanel({
  bot,
  bots,
  tab,
  onTabChange,
  onSelectBot,
  onOpenGoal,
  onClose,
}: {
  bot: BotView;
  bots: BotView[];
  tab: ActivityPanelTab;
  onTabChange: (tab: ActivityPanelTab) => void;
  onSelectBot: (botId: string) => void;
  onOpenGoal: (goalId: string) => void;
  onClose: () => void;
}) {
  const { locale, t } = useI18n();
  const { byBot, loaded: summaryLoaded, stale: summaryStale, refresh } = useActivityPanel();
  const [data, setData] = useState<BotPanelData | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [dataStale, setDataStale] = useState(false);
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  const [openTask, setOpenTask] = useState<ActivityTask | null>(null);
  const [confirming, setConfirming] = useState<ActivityApproval | null>(null);
  const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null);
  const taskTriggerRef = useRef<HTMLElement | null>(null);
  const loadSeq = useRef(0);
  const now = useNow(1000);

  // A sequence ticket guards every load: a slow earlier response (or one for
  // the previous bot) must never overwrite newer data or resurrect a decided
  // approval.
  const load = useCallback(() => {
    const ticket = ++loadSeq.current;
    activityPanelApi
      .botPanel(bot.id)
      .then((next) => {
        if (loadSeq.current !== ticket) return;
        setData(next);
        setLoadError(false);
        setDataStale(false);
      })
      .catch(() => {
        if (loadSeq.current !== ticket) return;
        setLoadError(true);
        setDataStale(true);
      });
  }, [bot.id]);

  useEffect(() => {
    setData(null);
    setLoadError(false);
    setDataStale(false);
    setOpenTask(null);
    setConfirming(null);
    load();
    return () => {
      loadSeq.current += 1;
    };
  }, [load]);

  // Keep the open panel fresh without stealing scroll or selection.
  useActivityLiveRefresh(load);

  const summary = data?.summary ?? byBot.get(bot.id);
  const status = summary?.headlineStatus ?? "idle";
  const approvals = data?.approvals ?? [];
  const today = useMemo(() => sortActivityTasks(data?.today ?? []), [data]);
  const earlier = useMemo(() => sortActivityTasks(data?.earlier ?? []), [data]);
  const allTasks = useMemo(() => [...today, ...earlier], [today, earlier]);
  // Waiting tasks with no approval object: presented on the activity page,
  // never counted as queue entries and never a reason to open an empty queue.
  const waitingTasks = resolveWaitingTasks({
    explicit: data?.waitingTasks ?? summary?.waitingTasks,
    pendingApprovals: data ? (data.summary?.pendingApprovals ?? approvals.length) : undefined,
    approvalCount: data ? approvals.length : undefined,
    waitingTaskCount: allTasks.filter(
      (task) => task.status === "waiting_approval" && !task.approvalId
    ).length,
  });
  const panelStale =
    (data !== null && dataStale) || (data === null && summaryStale && summaryLoaded);
  const headlineUnknown = !summary && (!summaryLoaded || loadError);
  const groupOpen = (key: string, fallback: boolean) => openGroups[`${bot.id}:${key}`] ?? fallback;
  const toggleGroup = (key: string, fallback: boolean) =>
    setOpenGroups((current) => ({
      ...current,
      [`${bot.id}:${key}`]: !(current[`${bot.id}:${key}`] ?? fallback),
    }));

  const decide = useCallback(
    async (approval: ActivityApproval, decision: "approve" | "reject") => {
      if (busyApprovalId) return;
      setBusyApprovalId(approval.id);
      try {
        const result = await activityPanelApi.decideApproval(approval.id, decision);
        setConfirming(null);
        if (result.pending) {
          // Still in the queue afterwards (an external draft mid-send, or
          // reopened after a failed send): keep the entry and say so
          // instead of reporting a send that has not landed.
          toast.info(
            result.status === "sending"
              ? t("Sending…")
              : t("Send didn't finish. It's still waiting.")
          );
          load();
          refresh();
          return;
        }
        // Drop it from the queue at once; the reload below confirms, and a
        // failed reload must not resurrect a decided approval.
        setData((current) =>
          current
            ? {
                ...current,
                approvals: current.approvals.filter((entry) => entry.id !== approval.id),
              }
            : current
        );
        if (decision === "approve") {
          toast.success(t(approvedToastKey(result.kind || approval.kind)));
        } else {
          // No undo action: the server cannot undo a decision (501), so the
          // toast reports the rejection and nothing more.
          toast.success(t("Rejected"));
        }
        load();
        refresh();
      } catch (error) {
        const guidance = approvalErrorGuidanceKey(error);
        if (guidance) {
          toast.error(t(guidance));
        } else if (errorStatus(error) >= 400 && errorMessage(error)) {
          toast.error(errorMessage(error) ?? "");
        } else {
          toast.error(
            decision === "approve"
              ? t("Couldn't approve. It's still waiting.")
              : t("Couldn't reject. It's still waiting.")
          );
        }
        if (errorStatus(error) === 409) {
          // The object moved on (decided, expired, or not decidable here):
          // close the confirm layer and resync the queue with the server.
          setConfirming(null);
          load();
          refresh();
        }
      } finally {
        setBusyApprovalId(null);
      }
    },
    [busyApprovalId, load, refresh, t]
  );

  // Only the approval anchored to this exact task may ride in its dialog;
  // a lone queue entry belonging to something else is never attached.
  // The drawer header follows the live task row, not the click-time snapshot.
  const openTaskLive = openTask
    ? (allTasks.find((entry) => entry.id === openTask.id) ?? openTask)
    : null;
  const approvalForTask = openTaskLive?.approvalId
    ? (approvals.find((approval) => approval.id === openTaskLive.approvalId) ?? null)
    : null;

  return (
    <aside
      aria-label={t("{name}'s activity", { name: bot.name })}
      className="flex size-full max-w-full flex-col overflow-hidden bg-background"
      data-activity-panel=""
      onKeyDown={(event) => {
        if (event.key === "Escape" && !openTask && !confirming) {
          event.stopPropagation();
          onClose();
        }
      }}
    >
      {/* Small screens: switch bots without leaving the full-screen panel,
          and always offer an explicit way out — touch has no Esc key. */}
      <div className="hidden max-w-full shrink-0 items-center gap-1.5 px-3 pb-1 pt-12 max-[760px]:flex">
        <div
          aria-label={t("Switch bot")}
          className="flex min-w-0 flex-1 gap-1.5 overflow-x-auto"
          role="tablist"
        >
          {bots.map((candidate) => {
            const candidateSummary = byBot.get(candidate.id);
            const selected = candidate.id === bot.id;
            return (
              <button
                aria-selected={selected}
                className={cn(
                  "flex min-h-11 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-[13px] outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                  selected
                    ? "border-transparent bg-foreground font-semibold text-background"
                    : "border-border hover:bg-hover"
                )}
                key={candidate.id}
                onClick={() => onSelectBot(candidate.id)}
                role="tab"
                type="button"
              >
                <span className="relative">
                  <BotAvatar bot={candidate} className="!size-6" mode="still" />
                  <span
                    aria-hidden
                    className={cn(
                      "absolute -bottom-0.5 -right-0.5 size-2 rounded-full border border-background",
                      statusDot(candidateSummary?.headlineStatus ?? "idle")
                    )}
                  />
                </span>
                <span className="max-w-[110px] truncate">{candidate.name}</span>
              </button>
            );
          })}
        </div>
        <button
          aria-label={t("Close")}
          className="grid size-11 shrink-0 place-items-center rounded-full outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring/40"
          data-activity-close=""
          onClick={onClose}
          type="button"
        >
          <X aria-hidden className="size-5" strokeWidth={1.8} />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-[22px] pb-6 pt-11 max-[760px]:pt-3">
        <div className="flex flex-col items-center text-center">
          <span className="relative">
            <BotAvatar bot={bot} className="!size-[118px]" mode="still" />
            <span
              aria-hidden
              className={cn(
                "absolute bottom-1.5 right-1.5 size-4 rounded-full border-[2.5px] border-background",
                statusDot(status),
                isExceptionStatus(status) && "motion-safe:animate-pulse"
              )}
            />
          </span>
          <h2 className="mt-3 max-w-full truncate text-[26px] font-semibold leading-tight">
            {bot.name}
          </h2>
          <p
            className={cn(
              "mt-1 max-w-full truncate text-[14px] tabular-nums",
              status === "waiting_approval"
                ? cn("rounded-full px-3 py-1 font-medium", WAITING_PILL)
                : isExceptionStatus(status)
                  ? cn("font-medium", statusTone(status))
                  : "text-muted-foreground"
            )}
            title={headlineLine(summary, now, t, { unknown: headlineUnknown, stale: panelStale })}
          >
            {headlineLine(summary, now, t, { unknown: headlineUnknown, stale: panelStale })}
          </p>
          {data?.generatedAt && (
            <p className="mt-0.5 text-[11px] tabular-nums text-muted-foreground">
              {t("Updated {time}", { time: taskTime(data.generatedAt, locale) })}
            </p>
          )}
        </div>

        <div
          aria-label={t("{name}'s activity", { name: bot.name })}
          className="sticky top-0 z-10 mt-5 flex rounded-full bg-black/[0.05] p-1 dark:bg-white/[0.08]"
          onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            const index = TABS.findIndex((entry) => entry.id === tab);
            const next =
              TABS[(index + (event.key === "ArrowRight" ? 1 : TABS.length - 1)) % TABS.length]!;
            event.preventDefault();
            onTabChange(next.id);
            event.currentTarget
              .querySelector<HTMLElement>(`[data-activity-tab="${next.id}"]`)
              ?.focus();
          }}
          role="tablist"
        >
          {TABS.map(({ id, labelKey, Icon }) => {
            const selected = tab === id;
            return (
              <button
                aria-selected={selected}
                className={cn(
                  "relative flex min-h-11 flex-1 flex-col items-center justify-center gap-0.5 rounded-full px-1 outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                  selected
                    ? "bg-background shadow-sm dark:bg-[#333] dark:shadow-[inset_0_0_0_1px_rgba(255,255,255,0.14)]"
                    : "text-muted-foreground hover:text-foreground"
                )}
                data-activity-tab={id}
                key={id}
                onClick={() => onTabChange(id)}
                role="tab"
                tabIndex={selected ? 0 : -1}
                type="button"
              >
                <span className="relative">
                  <Icon aria-hidden className="size-5" strokeWidth={1.8} />
                  {id === "approvals" &&
                    (data ? approvals.length : (summary?.pendingApprovals ?? 0)) > 0 && (
                      <span className="absolute -right-3 -top-1.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-red-500 px-0.5 text-[10px] font-semibold leading-none text-white">
                        {(data ? approvals.length : (summary?.pendingApprovals ?? 0)) > 99
                          ? "99+"
                          : data
                            ? approvals.length
                            : summary?.pendingApprovals}
                      </span>
                    )}
                </span>
                <span className="text-[11px] font-medium leading-none">{t(labelKey)}</span>
              </button>
            );
          })}
        </div>

        {data && (panelStale || data.truncated) && (
          <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-[10px] bg-amber-500/[0.07] px-3 py-1.5 text-[12.5px] text-muted-foreground">
            {panelStale && <span>{t("Refresh failed; showing the last loaded data.")}</span>}
            {data.truncated && (
              <span>{t("This list was truncated; only part of it is shown.")}</span>
            )}
            {panelStale && (
              <button
                className="min-h-11 rounded-full px-3 font-medium text-foreground outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring/40"
                onClick={load}
                type="button"
              >
                {t("Retry")}
              </button>
            )}
          </div>
        )}

        {loadError && !data ? (
          <div className="mt-8 text-center">
            <p className="text-[13px] text-muted-foreground">
              {t("Couldn't load {name}'s activity.", { name: bot.name })}
            </p>
            <button
              className="mt-2 min-h-11 rounded-full px-4 text-[13px] font-medium outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring/40"
              onClick={load}
              type="button"
            >
              {t("Retry")}
            </button>
          </div>
        ) : tab === "activity" ? (
          <div className="mt-4">
            {waitingTasks > 0 && (
              <p
                className={cn(
                  "mb-2 rounded-[10px] px-3 py-2.5 text-[13px] leading-snug",
                  WAITING_PILL
                )}
              >
                {t(
                  "{count} task(s) are waiting on you, with nothing to approve directly. They are listed below.",
                  { count: waitingTasks }
                )}
              </p>
            )}
            <GroupHeading
              onToggle={() => toggleGroup("scheduled", true)}
              open={groupOpen("scheduled", true)}
              title={t("{count} scheduled", { count: data?.scheduled.length ?? 0 })}
            />
            {groupOpen("scheduled", true) &&
              ((data?.scheduled.length ?? 0) === 0 ? (
                <p className="px-1 pb-2 text-[13px] text-muted-foreground">
                  {t("Nothing scheduled.")}
                </p>
              ) : (
                <ul>
                  {data!.scheduled.map((entry) => {
                    const lastLabel = lastResultLabelKey(entry.lastResult);
                    const meta = [
                      entry.scheduleText,
                      lastLabel ? t("Last run: {result}", { result: t(lastLabel) }) : undefined,
                    ]
                      .filter(Boolean)
                      .join(" · ");
                    return (
                      <li
                        className="flex min-h-11 items-center gap-2.5 rounded-[10px] px-2 py-2"
                        key={entry.id}
                      >
                        <History
                          aria-hidden
                          className="size-4 shrink-0 text-muted-foreground"
                          strokeWidth={1.8}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-2">
                            <span className="min-w-0 truncate text-[14px] font-medium leading-tight">
                              {entry.title}
                            </span>
                            {entry.paused && (
                              <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-px text-[11px] font-medium leading-[15px] text-muted-foreground dark:bg-white/[0.08]">
                                {t("Paused")}
                              </span>
                            )}
                          </span>
                          {meta && (
                            <span className="mt-0.5 block truncate text-[12.5px] leading-tight text-muted-foreground">
                              {meta}
                            </span>
                          )}
                          {entry.lastDetail && (
                            <span className="mt-0.5 block truncate text-[12.5px] leading-tight text-muted-foreground">
                              {entry.lastDetail}
                            </span>
                          )}
                        </span>
                        {!entry.paused && entry.nextRunAt && (
                          <span className="shrink-0 text-right text-[12px] tabular-nums text-muted-foreground">
                            {t("Next {time}", { time: taskTime(entry.nextRunAt, locale) })}
                          </span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              ))}

            <div className="mt-3">
              <GroupHeading
                onToggle={() => toggleGroup("today", true)}
                open={groupOpen("today", true)}
                title={`${t("Today")} · ${today.length}`}
              />
              {groupOpen("today", true) &&
                (today.length === 0 ? (
                  <p className="px-1 pb-2 text-[13px] text-muted-foreground">
                    {t("No tasks today yet.")}
                  </p>
                ) : (
                  today.map((task) => (
                    <TaskRow
                      key={task.id}
                      onOpen={(entry, trigger) => {
                        taskTriggerRef.current = trigger;
                        setOpenTask(entry);
                      }}
                      task={task}
                    />
                  ))
                ))}
            </div>

            {earlier.length > 0 && (
              <div className="mt-3">
                <GroupHeading
                  onToggle={() => toggleGroup("earlier", false)}
                  open={groupOpen("earlier", false)}
                  title={`${t("Earlier")} · ${earlier.length}`}
                />
                {groupOpen("earlier", false) &&
                  earlier.map((task) => (
                    <TaskRow
                      key={task.id}
                      onOpen={(entry, trigger) => {
                        taskTriggerRef.current = trigger;
                        setOpenTask(entry);
                      }}
                      task={task}
                    />
                  ))}
              </div>
            )}
          </div>
        ) : tab === "approvals" ? (
          <div className="mt-4">
            {approvals.length === 0 ? (
              <div className="px-1 py-6 text-center">
                <p className="text-[13px] text-muted-foreground">
                  {t("Nothing waiting for your approval.")}
                </p>
                {waitingTasks > 0 && (
                  <>
                    <p className="mt-2 text-[13px] leading-snug text-muted-foreground">
                      {t("{count} task(s) are waiting on you, with nothing to approve directly.", {
                        count: waitingTasks,
                      })}
                    </p>
                    <button
                      className="mt-1 min-h-11 rounded-full px-4 text-[13px] font-medium outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring/40"
                      onClick={() => onTabChange("activity")}
                      type="button"
                    >
                      {t("View waiting tasks")}
                    </button>
                  </>
                )}
              </div>
            ) : (
              approvals.map((approval) => {
                const waited = elapsedSeconds(approval.createdAt, now);
                return (
                  <article
                    className="mb-2 rounded-[14px] border border-amber-500/30 bg-amber-500/[0.07] px-3.5 py-3"
                    data-activity-approval={approval.id}
                    key={approval.id}
                  >
                    <p className="text-[11px] font-medium uppercase tracking-wide text-amber-700 dark:text-amber-400">
                      {t(approvalKindLabelKey(approval.kind))}
                    </p>
                    <h3 className="mt-0.5 break-words text-[14px] font-medium leading-snug">
                      {approvalTitleText(approval.title, t)}
                    </h3>
                    {approval.detail && (
                      <p className="mt-1 line-clamp-2 break-words text-[12.5px] text-muted-foreground">
                        {approval.detail}
                      </p>
                    )}
                    <p className="mt-1.5 text-[12px] tabular-nums text-muted-foreground">
                      {taskTime(approval.createdAt, locale)}
                      {waited !== null &&
                        ` · ${t("waiting {duration}", { duration: formatElapsedCoarse(waited) })}`}
                      {approval.expiresAt &&
                        ` · ${t("Expires {time}", { time: taskTime(approval.expiresAt, locale) })}`}
                    </p>
                    <div className="mt-2 flex items-center gap-2">
                      <button
                        className="min-h-11 flex-1 rounded-full bg-foreground px-3 text-[13px] font-semibold text-background outline-none hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50"
                        disabled={busyApprovalId !== null}
                        onClick={() => setConfirming(approval)}
                        type="button"
                      >
                        {t("Review and approve…")}
                      </button>
                      <button
                        className="min-h-11 rounded-full px-3 text-[13px] font-medium text-red-600 outline-none hover:bg-red-500/10 focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50 dark:text-red-400"
                        disabled={busyApprovalId !== null}
                        onClick={() => void decide(approval, "reject")}
                        type="button"
                      >
                        {t("Reject")}
                      </button>
                    </div>
                  </article>
                );
              })
            )}
          </div>
        ) : (
          <div className="mt-4">
            <h3 className="px-1 text-[18px] font-semibold leading-tight">
              {t("{name}'s goals", { name: bot.name })}
            </h3>
            {(data?.goals.length ?? 0) === 0 ? (
              <p className="px-1 py-6 text-center text-[13px] text-muted-foreground">
                {t("No goals for this bot yet.")}
              </p>
            ) : (
              data!.goals.map((goal) => {
                const statusLabel = goalStatusLabelKey(goal.status);
                const detail = goal.detailLine ?? goal.nextStep;
                return (
                  <button
                    className="flex min-h-11 w-full items-center gap-2.5 rounded-[10px] px-2 py-2 text-left outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring/40"
                    key={goal.id}
                    onClick={() => onOpenGoal(goal.id)}
                    type="button"
                  >
                    <Target
                      aria-hidden
                      className="size-4 shrink-0 text-muted-foreground"
                      strokeWidth={1.8}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-2">
                        <span className="min-w-0 truncate text-[14px] font-medium leading-tight">
                          {goal.title}
                        </span>
                        {statusLabel && (
                          <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-px text-[11px] font-medium leading-[15px] text-muted-foreground dark:bg-white/[0.08]">
                            {t(statusLabel)}
                          </span>
                        )}
                        {goal.shared && (
                          <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-px text-[11px] font-medium leading-[15px] text-muted-foreground dark:bg-white/[0.08]">
                            {t("Shared")}
                          </span>
                        )}
                      </span>
                      {detail && (
                        <span className="mt-0.5 block truncate text-[12.5px] leading-tight text-muted-foreground">
                          {detail}
                        </span>
                      )}
                    </span>
                    {goal.updatedAt && (
                      <span className="shrink-0 text-[12px] tabular-nums text-muted-foreground">
                        {taskTime(goal.updatedAt, locale)}
                      </span>
                    )}
                  </button>
                );
              })
            )}
          </div>
        )}
      </div>

      {openTaskLive && (
        <ActivityTaskDialog
          approval={approvalForTask}
          botName={bot.name}
          busyApprovalId={busyApprovalId}
          onApprove={(approval) => setConfirming(approval)}
          onClose={() => {
            setOpenTask(null);
            taskTriggerRef.current?.focus({ preventScroll: true });
          }}
          onReject={(approval) => void decide(approval, "reject")}
          onSelectTask={setOpenTask}
          task={openTaskLive}
          tasks={allTasks}
        />
      )}
      {confirming && (
        <ApprovalConfirmDialog
          approval={confirming}
          busy={busyApprovalId === confirming.id}
          onCancel={() => setConfirming(null)}
          onConfirm={() => void decide(confirming, "approve")}
        />
      )}
    </aside>
  );
}
