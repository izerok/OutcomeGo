import type { BotView } from "@outcomego/contracts";
import type { PanelApprovalItem } from "@outcomego/contracts/activity-panel";
import type { NeedsMeItem } from "@outcomego/contracts/task-overview";
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  Clock,
  Copy,
  LoaderCircle,
  Square,
  X,
} from "lucide-react";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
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
import { api } from "../../client/outcomego-api";
import {
  isActivityStreamHealthy,
  subscribeActivityRefresh,
  subscribeActivityStreamHealth,
} from "../../lib/activity-events";
import { subscribeOutcomeListRefresh } from "../../lib/outcome-events";
import {
  type ActivityStatus,
  approvalErrorGuidanceKey,
  approvalKindLabelKey,
  approvalTitleParts,
  approveActionLabelKey,
  approvedToastKey,
  defaultOpIndex,
  elapsedSeconds,
  errorMessage,
  errorStatus,
  formatElapsedCoarse,
  isChatCardActionKind,
  isExceptionStatus,
  networkModeLabelKey,
  opKindLabelKey,
  opListSubtitle,
  panelTemplateLabelKey,
  sortActivityTasks,
  statusLabelKey,
  taskStatusLabelKey,
} from "../../lib/activity-panel";
import { cn } from "../../lib/cn";
import { useI18n } from "../../lib/i18n";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { BotAvatar } from "./avatar";
import { SectionHeader, sectionClass } from "./section-accordion";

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
  openBotPanel: (botId: string) => void;
  openOverview?: () => void;
  openMessage: (channelId: string, messageId?: string) => void;
}

const ActivityPanelContext = createContext<ActivityPanelContextValue>({
  summary: EMPTY_PANEL_SUMMARY,
  byBot: new Map(),
  loaded: false,
  stale: false,
  refresh: () => undefined,
  openBotPanel: () => undefined,
  openOverview: undefined,
  openMessage: () => undefined,
});

export const useActivityPanel = (): ActivityPanelContextValue => useContext(ActivityPanelContext);

export function ActivityPanelProvider({
  children,
  onOpenBotPanel,
  onOpenOverview,
  onOpenMessage,
}: {
  children: ReactNode;
  onOpenBotPanel: (botId: string) => void;
  onOpenOverview?: () => void;
  onOpenMessage?: (channelId: string, messageId?: string) => void;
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
      openOverview: onOpenOverview,
      openMessage: onOpenMessage ?? (() => undefined),
    }),
    [summary, loaded, stale, refresh, onOpenBotPanel, onOpenOverview, onOpenMessage]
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

type Translate = (key: string, values?: Record<string, string | number>) => string;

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

/* ------------------------------------------------------------------ */
/* Global pending entry                               */
/* ------------------------------------------------------------------ */

/** Global "needs you" entry at the top of the sidebar; hidden when clear. */
export function ActivityPendingEntry({ compact = false }: { compact?: boolean }) {
  const { t } = useI18n();
  const { summary, openBotPanel, openOverview } = useActivityPanel();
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
    if (openOverview) {
      openOverview();
      return;
    }
    if (first) openBotPanel(first.botId);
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

const toActivityApproval = (item: PanelApprovalItem): ActivityApproval => ({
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
});

/**
 * Aggregated immediate bot pending-action trigger for the sidebar logo row.
 * Hidden when clear; separate from Outcome's long-term goal badges so urgent
 * bot prompts, forms, drafts and approvals across all bots stay one click away.
 */
export function GlobalBotPendingButton({
  botById,
  compact = false,
}: {
  botById: ReadonlyMap<string, BotView>;
  compact?: boolean;
}) {
  const { t } = useI18n();
  const { openMessage, openOverview, refresh: refreshActivity } = useActivityPanel();
  const [open, setOpen] = useState(false);
  const [approvals, setApprovals] = useState<PanelApprovalItem[]>([]);
  const [requests, setRequests] = useState<NeedsMeItem[]>([]);
  const [confirming, setConfirming] = useState<ActivityApproval | null>(null);
  const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null);
  const loadSeq = useRef(0);
  const now = useNow(30_000);

  const load = useCallback(() => {
    if (!api.outcomes.needsMe) return;
    const ticket = ++loadSeq.current;
    api.outcomes
      .needsMe()
      .then((res) => {
        if (loadSeq.current !== ticket) return;
        const nextApprovals = res.approvals ?? [];
        const coveredKeys = new Set(
          nextApprovals.flatMap((item) => (item.taskId ? [`request:${item.taskId}`] : []))
        );
        const nextRequests = (res.items ?? []).filter(
          (item) => item.zone === "blocked" && !coveredKeys.has(item.key)
        );
        setApprovals(nextApprovals);
        setRequests(nextRequests);
      })
      .catch(() => {
        // Keep last good state; next refresh retries.
      });
  }, []);

  useActivityLiveRefresh(load);
  useEffect(() => {
    load();
    const onVisible = () => {
      if (document.visibilityState === "visible") load();
    };
    const unsubscribeOutcome = subscribeOutcomeListRefresh(load);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", load);
    return () => {
      loadSeq.current += 1;
      unsubscribeOutcome();
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", load);
    };
  }, [load]);

  const decide = useCallback(
    async (item: { id: string; kind: string }, decision: "approve" | "reject") => {
      if (busyApprovalId) return;
      setBusyApprovalId(item.id);
      try {
        const result = await activityPanelApi.decideApproval(item.id, decision);
        setConfirming(null);
        if (result.pending) {
          toast.info(
            result.status === "sending"
              ? t("Sending…")
              : t("Send didn't finish. It's still waiting.")
          );
          load();
          refreshActivity();
          return;
        }
        setApprovals((current) => current.filter((entry) => entry.id !== item.id));
        if (decision === "approve") {
          toast.success(t(approvedToastKey(result.kind || item.kind)));
        } else {
          toast.success(
            t((result.kind || item.kind) === "user_question" ? "Dismissed" : "Rejected")
          );
        }
        load();
        refreshActivity();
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
          setConfirming(null);
          load();
          refreshActivity();
        }
      } finally {
        setBusyApprovalId(null);
      }
    },
    [busyApprovalId, load, refreshActivity, t]
  );

  const total = approvals.length + requests.length;
  if (total === 0 && !confirming) return null;
  const label = t("{count} need you", { count: total });

  return (
    <>
      {total > 0 && (
        <Popover
          onOpenChange={(next) => {
            setOpen(next);
            if (next) load();
          }}
          open={open}
        >
          <Tooltip>
            <TooltipTrigger asChild>
              <PopoverTrigger asChild>
                <button
                  aria-label={label}
                  className={cn(
                    "electron-no-drag relative grid shrink-0 place-items-center rounded-lg text-amber-700 outline-none transition-colors hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring/40 dark:text-amber-400",
                    compact ? "mx-auto size-11" : "size-8"
                  )}
                  data-global-bot-pending=""
                  type="button"
                >
                  <Clock
                    aria-hidden
                    className={compact ? "size-[18px]" : "size-[17px]"}
                    strokeWidth={1.8}
                  />
                  <span className="pointer-events-none absolute right-0 top-0 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500 px-1 text-[10px] font-semibold leading-none tabular-nums text-white shadow-[0_0_0_1.5px_var(--sidebar)]">
                    {total > 99 ? "99+" : total}
                  </span>
                </button>
              </PopoverTrigger>
            </TooltipTrigger>
            <TooltipContent side={compact ? "right" : "bottom"}>{label}</TooltipContent>
          </Tooltip>
          <PopoverContent
            align={compact ? "start" : "end"}
            className="w-[320px] overflow-hidden rounded-[12px] p-0"
            side={compact ? "right" : "bottom"}
            sideOffset={6}
          >
            <div className="flex items-center justify-between border-b border-border px-3 py-2.5">
              <span className="text-[13px] font-semibold">{label}</span>
              {openOverview && (
                <button
                  className="text-[12px] text-muted-foreground outline-none hover:text-foreground focus-visible:underline"
                  onClick={() => {
                    setOpen(false);
                    openOverview();
                  }}
                  type="button"
                >
                  {t("View all")}
                </button>
              )}
            </div>
            <div className="max-h-[360px] divide-y divide-border/60 overflow-y-auto">
              {approvals.map((item) => {
                const bot = botById.get(item.botId);
                const chatCard = isChatCardActionKind(item.kind);
                const waited = elapsedSeconds(item.createdAt, now);
                const canDismiss = !chatCard || item.kind === "user_question";
                const dismissLabel = item.kind === "user_question" ? t("Dismiss") : t("Reject");
                return (
                  <div
                    className="group flex items-start gap-2 px-3 py-2.5 hover:bg-hover/60"
                    data-global-pending-approval={item.id}
                    key={item.id}
                  >
                    <button
                      className="flex min-w-0 flex-1 items-start gap-2.5 text-left outline-none"
                      disabled={busyApprovalId === item.id}
                      onClick={() => {
                        setOpen(false);
                        if (chatCard) {
                          if (item.channelId) openMessage(item.channelId, item.messageId);
                          else if (bot) openMessage(bot.dmChannelId);
                        } else {
                          setConfirming(toActivityApproval(item));
                        }
                      }}
                      type="button"
                    >
                      {bot ? (
                        <BotAvatar bot={bot} className="mt-0.5 shrink-0" mode="still" size="xs" />
                      ) : (
                        <Clock
                          aria-hidden
                          className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400"
                        />
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                          <span className="font-medium text-amber-700 dark:text-amber-400">
                            {t(approvalKindLabelKey(item.kind))}
                          </span>
                          {bot?.name && (
                            <>
                              <span aria-hidden>·</span>
                              <span className="truncate">{bot.name}</span>
                            </>
                          )}
                          {waited !== null && (
                            <>
                              <span aria-hidden>·</span>
                              <span className="shrink-0 tabular-nums">
                                {formatElapsedCoarse(waited)}
                              </span>
                            </>
                          )}
                        </span>
                        <span className="mt-0.5 line-clamp-2 block break-words text-[13px] font-medium leading-snug text-foreground">
                          {approvalTitleText(item.title, t)}
                        </span>
                        {item.detail && (
                          <span className="mt-0.5 line-clamp-1 block break-words text-[11px] text-muted-foreground">
                            {item.detail}
                          </span>
                        )}
                      </span>
                      <ChevronRight
                        aria-hidden
                        className="mt-1 size-3.5 shrink-0 text-muted-foreground/70"
                      />
                    </button>
                    {canDismiss && (
                      <button
                        aria-label={dismissLabel}
                        className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground outline-none hover:bg-black/[0.06] hover:text-destructive focus-visible:ring-2 focus-visible:ring-ring/40 dark:hover:bg-white/[0.08]"
                        disabled={busyApprovalId !== null}
                        onClick={() => void decide(item, "reject")}
                        title={dismissLabel}
                        type="button"
                      >
                        <X aria-hidden className="size-3.5" strokeWidth={2} />
                      </button>
                    )}
                  </div>
                );
              })}
              {requests.map((item) => {
                const bot = botById.get(item.botId);
                const waited = elapsedSeconds(item.since, now);
                return (
                  <button
                    className="flex w-full items-start gap-2.5 px-3 py-2.5 text-left outline-none hover:bg-hover/60"
                    data-global-pending-request={item.key}
                    key={item.key}
                    onClick={() => {
                      setOpen(false);
                      if (item.link.type === "channel") openMessage(item.link.id);
                      else if (bot) openMessage(bot.dmChannelId);
                      else openOverview?.();
                    }}
                    type="button"
                  >
                    {bot ? (
                      <BotAvatar bot={bot} className="mt-0.5 shrink-0" mode="still" size="xs" />
                    ) : (
                      <Clock
                        aria-hidden
                        className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400"
                      />
                    )}
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                        <span className="font-medium text-amber-700 dark:text-amber-400">
                          {t("Waiting for you")}
                        </span>
                        {bot?.name && (
                          <>
                            <span aria-hidden>·</span>
                            <span className="truncate">{bot.name}</span>
                          </>
                        )}
                        {waited !== null && (
                          <>
                            <span aria-hidden>·</span>
                            <span className="shrink-0 tabular-nums">
                              {formatElapsedCoarse(waited)}
                            </span>
                          </>
                        )}
                      </span>
                      <span className="mt-0.5 line-clamp-2 block break-words text-[13px] font-medium leading-snug text-foreground">
                        {item.title || t("Request")}
                      </span>
                      {item.reason && (
                        <span className="mt-0.5 line-clamp-1 block break-words text-[11px] text-muted-foreground">
                          {item.reason}
                        </span>
                      )}
                    </span>
                    <ChevronRight
                      aria-hidden
                      className="mt-1 size-3.5 shrink-0 text-muted-foreground/70"
                    />
                  </button>
                );
              })}
            </div>
          </PopoverContent>
        </Popover>
      )}
      {confirming && (
        <ApprovalConfirmDialog
          approval={confirming}
          busy={busyApprovalId === confirming.id}
          onCancel={() => setConfirming(null)}
          onConfirm={() => void decide(confirming, "approve")}
        />
      )}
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
  const field = "rounded-[9px] bg-muted px-3 py-2 leading-relaxed whitespace-pre-wrap break-words";

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open && !busy) onCancel();
      }}
      open
    >
      <DialogContent
        aria-describedby={undefined}
        className="max-h-[86vh] max-w-[480px] flex flex-col gap-0 overflow-hidden rounded-[14px] p-0"
        data-activity-confirm=""
        // The safe action takes focus first; approving is one deliberate Tab away.
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          cancelRef.current?.focus();
        }}
        showCloseButton={false}
      >
        <div className="border-b border-border px-4 py-3">
          <p className="text-[12px] text-amber-700 dark:text-amber-400">
            {t(approvalKindLabelKey(approval.kind))}
          </p>
          <DialogTitle className="mt-0.5 text-[14px] leading-snug">
            {approvalTitleText(approval.title, t)}
          </DialogTitle>
          {approval.detail && (
            <DialogDescription className="mt-1 text-[12px]">{approval.detail}</DialogDescription>
          )}
        </div>
        <dl className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-3 text-[13px]">
          {approval.instanceName && (
            <div>
              <dt className="text-[12px] text-muted-foreground">{t("Vault")}</dt>
              <dd className="mt-0.5 break-words font-medium">{approval.instanceName}</dd>
            </div>
          )}
          {approval.networkMode && (
            <div>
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
            <div>
              <dt className="text-[12px] text-muted-foreground">{t("Rules")}</dt>
              <dd className={cn("mt-1", field)}>{approval.rulesSummary}</dd>
            </div>
          )}
          {approval.contractSummary && (
            <div>
              <dt className="text-[12px] text-muted-foreground">{t("Goal contract")}</dt>
              <dd className={cn("mt-1", field)}>{approval.contractSummary}</dd>
            </div>
          )}
          {approval.recipient && (
            <div>
              <dt className="text-[12px] text-muted-foreground">{t("Recipient")}</dt>
              <dd className="mt-0.5 break-words font-medium">{approval.recipient}</dd>
            </div>
          )}
          {approval.subject && (
            <div>
              <dt className="text-[12px] text-muted-foreground">{t("Subject")}</dt>
              <dd className="mt-0.5 break-words font-medium">{approval.subject}</dd>
            </div>
          )}
          {approval.body && (
            <div>
              <dt className="text-[12px] text-muted-foreground">{t("Full text")}</dt>
              <dd className={cn("mt-1", field)}>{approval.body}</dd>
            </div>
          )}
          {(approval.candidateCount ?? 0) > 1 && (
            <p className="rounded-[9px] bg-amber-500/[0.09] px-3 py-2 text-[12px] leading-snug">
              {t(
                "{count} saved logins match. Choose which one may be read on the approval card in chat.",
                { count: approval.candidateCount ?? 0 }
              )}
            </p>
          )}
          <p className="text-[12px] text-muted-foreground">
            {t("Credentials in this text are masked before they reach this screen.")}
          </p>
        </dl>
        <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-2.5">
          <Button disabled={busy} onClick={onCancel} ref={cancelRef} size="sm" variant="ghost">
            {t("Cancel")}
          </Button>
          <Button
            disabled={busy || (approval.candidateCount ?? 0) > 1}
            onClick={onConfirm}
            size="sm"
          >
            {busy ? t("Approving…") : t(approveActionLabelKey(approval.kind))}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ */
/* Task detail dialog: the steps on the left; every command, exit code, */
/* output and file detail of the selected step on the right.            */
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
    <div className="min-w-0 px-4 py-3">
      <h4 className="break-words text-[14px] font-semibold leading-snug">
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
        <div className="mt-4 overflow-hidden rounded-[9px] bg-muted">
          <div className="flex items-center gap-2 px-3 pt-2">
            <span className="text-[11px] font-medium text-muted-foreground">{t("Command")}</span>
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
                "-my-0.5 mr-1 grid size-7 shrink-0 place-items-center rounded-[7px] outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring/40",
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
            className="flex h-8 items-center gap-1.5 rounded-[8px] px-2 text-[13px] font-medium outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring/40"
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
            <pre className="max-h-[320px] overflow-auto whitespace-pre-wrap break-all rounded-[9px] bg-muted px-3 py-2.5 font-mono text-[12px] leading-[1.65] [overflow-wrap:anywhere]">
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
  onOpenMessage,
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
  onOpenMessage?: (channelId: string, messageId?: string) => void;
}) {
  const { locale, t } = useI18n();
  const [ops, setOps] = useState<ActivityOp[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [opsStale, setOpsStale] = useState(false);
  const [opsTruncated, setOpsTruncated] = useState(false);
  const [selectedOpId, setSelectedOpId] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const loadSeq = useRef(0);
  const selectedOpIdRef = useRef<string | null>(null);
  selectedOpIdRef.current = selectedOpId;

  // Load once, then keep the open dialog fresh on live events (3s poll only while disconnected)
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

  return (
    <Dialog
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      open
    >
      <DialogContent
        aria-describedby={undefined}
        className="h-[min(620px,82vh)] max-w-[860px] flex flex-col gap-0 overflow-hidden rounded-[14px] p-0"
        data-activity-task-dialog=""
        onKeyDown={(event) => {
          if (event.key === "[") {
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
      >
        <div className="border-b border-border py-3 pl-4 pr-12">
          <DialogTitle className="break-words text-[14px] leading-snug">
            {templateText(task.title, t)}
          </DialogTitle>
          <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[12px] tabular-nums text-muted-foreground">
            <span>{botName}</span>
            <span aria-hidden>·</span>
            <span className={cn("inline-flex items-center gap-1", statusTone(task.status))}>
              <ActivityStatusIcon className="size-3.5" status={task.status} />
              {t(taskStatusLabelKey(task))}
            </span>
            <span aria-hidden>·</span>
            <span>{taskTime(task.startedAt, locale)}</span>
          </p>
          {task.detailLine && templateText(task.detailLine, t) !== t(taskStatusLabelKey(task)) && (
            <p className="mt-0.5 truncate text-[12px] text-muted-foreground">
              {templateText(task.detailLine, t)}
            </p>
          )}
        </div>

        {(opsStale || opsTruncated) && ops !== null && ops.length > 0 && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-amber-500/[0.07] px-4 py-1.5 text-[12px] text-muted-foreground">
            {opsStale && <span>{t("Refresh failed; showing the last loaded steps.")}</span>}
            {opsTruncated && (
              <span>{t("This step list was truncated; only part of it is shown.")}</span>
            )}
            {opsStale && (
              <Button
                className="text-foreground"
                onClick={() => loadOps(false)}
                size="xs"
                variant="ghost"
              >
                {t("Retry")}
              </Button>
            )}
          </div>
        )}

        {ops === null ? (
          <p
            className="grid flex-1 place-items-center px-4 py-10 text-[13px] text-muted-foreground"
            role="status"
          >
            {t("Loading activity…")}
          </p>
        ) : ops.length === 0 ? (
          <div className="grid flex-1 place-items-center px-4 py-10 text-center">
            <div>
              <p className="text-[13px] text-muted-foreground">
                {loadError
                  ? t("Couldn't load this task's activity.")
                  : t("No steps recorded for this task yet.")}
              </p>
              {loadError && (
                <Button className="mt-2" onClick={() => loadOps(true)} size="sm" variant="ghost">
                  {t("Retry")}
                </Button>
              )}
            </div>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1">
            <div
              aria-label={t("Steps")}
              className="grid w-[240px] shrink-0 content-start gap-0.5 overflow-y-auto border-r border-border p-1.5"
              ref={listRef}
              role="listbox"
            >
              {ops.map((op) => {
                const selected = op.id === selectedOpId;
                const subtitle = opListSubtitle({
                  kind: op.kind,
                  titleKey: op.title,
                  repeatCount: op.repeatCount,
                  durationSeconds:
                    op.endedAt && op.startedAt
                      ? Math.max(
                          0,
                          Math.round((Date.parse(op.endedAt) - Date.parse(op.startedAt)) / 1000)
                        )
                      : null,
                });
                const parts = [
                  subtitle.kindKey ? t(subtitle.kindKey) : null,
                  subtitle.repeatCount ? t("{count} times", { count: subtitle.repeatCount }) : null,
                  subtitle.durationSeconds ? formatElapsedCoarse(subtitle.durationSeconds) : null,
                ].filter(Boolean);
                return (
                  <button
                    aria-selected={selected}
                    className={cn(
                      "flex min-h-[42px] w-full items-center gap-2 rounded-[9px] px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/25",
                      selected ? "bg-selected" : "hover:bg-hover"
                    )}
                    key={op.id}
                    onClick={() => setSelectedOpId(op.id)}
                    role="option"
                    title={templateText(op.title, t)}
                    type="button"
                  >
                    <ActivityStatusIcon className="size-3.5" status={op.status} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] font-medium">
                        {templateText(op.title, t)}
                      </span>
                      {parts.length > 0 && (
                        <span className="block truncate text-[11px] text-muted-foreground">
                          {parts.join(" · ")}
                        </span>
                      )}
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
                <p className="px-4 py-10 text-[13px] text-muted-foreground">
                  {t("Pick a step to see its details.")}
                </p>
              )}
            </div>
          </div>
        )}

        {approval && (
          <div className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-2.5">
            <span className="min-w-0 flex-1 truncate text-[13px]">
              <span className="font-medium text-emerald-700 dark:text-emerald-300">
                {t(
                  isChatCardActionKind(approval.kind)
                    ? "Waiting for you"
                    : "Waiting for your approval"
                )}
              </span>
              <span className="text-muted-foreground">
                {" "}
                · {approvalTitleText(approval.title, t)}
              </span>
            </span>
            {isChatCardActionKind(approval.kind) ? (
              <>
                {approval.kind === "user_question" && (
                  <Button
                    className="text-destructive hover:text-destructive"
                    disabled={busyApprovalId !== null}
                    onClick={() => onReject(approval)}
                    size="sm"
                    variant="ghost"
                  >
                    {t("Dismiss")}
                  </Button>
                )}
                {approval.channelId && onOpenMessage && (
                  <Button
                    disabled={busyApprovalId !== null}
                    onClick={() => {
                      onClose();
                      onOpenMessage(approval.channelId!, approval.messageId);
                    }}
                    size="sm"
                  >
                    {t("Handle in chat")}
                  </Button>
                )}
              </>
            ) : (
              <>
                <Button
                  className="text-destructive hover:text-destructive"
                  disabled={busyApprovalId !== null}
                  onClick={() => onReject(approval)}
                  size="sm"
                  variant="ghost"
                >
                  {t("Reject")}
                </Button>
                <Button
                  disabled={busyApprovalId !== null}
                  onClick={() => onApprove(approval)}
                  size="sm"
                >
                  {t("Review and approve…")}
                </Button>
              </>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/* ------------------------------------------------------------------ */
/* Right column: the current bot's panel                               */
/* ------------------------------------------------------------------ */

function TaskRow({
  task,
  onOpen,
  onDismiss,
}: {
  task: ActivityTask;
  onOpen: (task: ActivityTask, trigger: HTMLElement) => void;
  /** When set, a hover/focus "remove" control replaces the time on the right. */
  onDismiss?: (task: ActivityTask) => void;
}) {
  const { locale, t } = useI18n();
  const now = useNow(30_000);
  const waiting = task.status === "waiting_approval";
  // Only a server-reported wait start may be called waiting time; without
  // one the honest label is how long the task has been running.
  const waited = waiting ? elapsedSeconds(task.waitingSince, now) : null;
  const ranFor = waiting && waited === null ? elapsedSeconds(task.startedAt, now) : null;
  const elapsed = waited ?? ranFor;
  // A detail line that only repeats the status ("Running" under 运行中)
  // adds nothing; keep only real detail.
  const detailText =
    task.detailLine && templateText(task.detailLine, t) !== t(taskStatusLabelKey(task))
      ? templateText(task.detailLine, t)
      : null;
  return (
    <div className="group relative">
      <button
        className="flex min-h-[42px] w-full items-center gap-2 rounded-[9px] px-2 py-1.5 text-left outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring/25"
        data-activity-task={task.id}
        onClick={(event) => onOpen(task, event.currentTarget)}
        type="button"
      >
        <ActivityStatusIcon className="size-3.5" status={task.status} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-medium">
            {templateText(task.title, t)}
          </span>
          <span className="block truncate text-[11px] text-muted-foreground">
            <span className={cn(isExceptionStatus(task.status) && statusTone(task.status))}>
              {t(taskStatusLabelKey(task))}
            </span>
            {detailText && ` · ${detailText}`}
            {elapsed !== null &&
              ` · ${
                waited !== null
                  ? t("waiting {duration}", { duration: formatElapsedCoarse(elapsed) })
                  : t("running for {duration}", { duration: formatElapsedCoarse(elapsed) })
              }`}
          </span>
        </span>
        <span
          className={cn(
            "shrink-0 text-[11px] tabular-nums text-muted-foreground",
            onDismiss && "group-focus-within:opacity-0 group-hover:opacity-0"
          )}
        >
          {taskTime(task.startedAt, locale)}
        </span>
      </button>
      {onDismiss && (
        <button
          aria-label={t("Remove from list")}
          className="absolute right-1.5 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded-[7px] text-muted-foreground opacity-0 outline-none hover:bg-black/[0.055] hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/25 group-hover:opacity-100 dark:hover:bg-white/[0.08]"
          data-activity-dismiss={task.id}
          onClick={() => onDismiss(task)}
          title={t("Remove from list")}
          type="button"
        >
          <X aria-hidden className="size-3.5" strokeWidth={2} />
        </button>
      )}
    </div>
  );
}

/**
 * The bot's run log on the profile Activity tab (pinned below routines).
 * Pending cards and approvals live in the Outcome "Needs your action" queue so
 * the right column never duplicates a chat card already visible beside it;
 * opening a run still surfaces its steps and any anchored approval in the task
 * detail dialog.
 */
export function BotPendingSection({
  bot,
  logOpen,
  onLogOpenChange,
}: {
  bot: BotView;
  /** The run log is open: it expands to take the page. */
  logOpen: boolean;
  onLogOpenChange: (open: boolean) => void;
}) {
  const { t } = useI18n();
  const { refresh, openMessage } = useActivityPanel();
  const [data, setData] = useState<BotPanelData | null>(null);
  const [openTask, setOpenTask] = useState<ActivityTask | null>(null);
  const [confirming, setConfirming] = useState<ActivityApproval | null>(null);
  const [busyApprovalId, setBusyApprovalId] = useState<string | null>(null);
  const taskTriggerRef = useRef<HTMLElement | null>(null);
  const loadSeq = useRef(0);

  // A sequence ticket guards every load: a slow earlier response (or one for
  // the previous bot) must never overwrite newer data or resurrect a decided
  // approval.
  const load = useCallback(() => {
    const ticket = ++loadSeq.current;
    activityPanelApi
      .botPanel(bot.id)
      .then((next) => {
        if (loadSeq.current === ticket) setData(next);
      })
      .catch(() => {
        // Keep whatever is shown; the next refresh retries.
      });
  }, [bot.id]);

  useEffect(() => {
    setData(null);
    setOpenTask(null);
    setConfirming(null);
    load();
    return () => {
      loadSeq.current += 1;
    };
  }, [load]);

  useActivityLiveRefresh(load);

  const approvals = data?.approvals ?? [];
  const today = useMemo(() => sortActivityTasks(data?.today ?? []), [data]);
  const earlier = useMemo(() => sortActivityTasks(data?.earlier ?? []), [data]);
  const allTasks = useMemo(() => [...today, ...earlier], [today, earlier]);

  const decide = useCallback(
    async (approval: ActivityApproval, decision: "approve" | "reject") => {
      if (busyApprovalId) return;
      setBusyApprovalId(approval.id);
      try {
        const result = await activityPanelApi.decideApproval(approval.id, decision);
        setConfirming(null);
        if (result.pending) {
          // Still queued (an external draft mid-send, or reopened after a
          // failed send): keep the entry and say so.
          toast.info(
            result.status === "sending"
              ? t("Sending…")
              : t("Send didn't finish. It's still waiting.")
          );
          load();
          refresh();
          return;
        }
        // Drop it at once; a failed reload must not resurrect a decided approval.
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
          // The server cannot undo a decision (501), so no undo action.
          toast.success(
            t((result.kind || approval.kind) === "user_question" ? "Dismissed" : "Rejected")
          );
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
          // The object moved on (decided, expired, or not decidable here).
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

  const dismiss = (task: ActivityTask) => {
    // Optimistic: drop it now; put it back if the server refuses.
    const before = data;
    setData((current) =>
      current
        ? {
            ...current,
            today: current.today.filter((entry) => entry.id !== task.id),
            earlier: current.earlier.filter((entry) => entry.id !== task.id),
          }
        : current
    );
    activityPanelApi.dismissTask(task.id).then(refresh, (error) => {
      setData((current) => (current ? before : current));
      toast.error(errorMessage(error) ?? t("Couldn't remove. Try again."));
      load();
    });
  };

  if (!data || today.length === 0) return null;

  // Only the approval anchored to this exact task may ride in its dialog.
  const openTaskLive = openTask
    ? (allTasks.find((entry) => entry.id === openTask.id) ?? openTask)
    : null;
  const approvalForTask = openTaskLive?.approvalId
    ? (approvals.find((approval) => approval.id === openTaskLive.approvalId) ?? null)
    : null;
  const open = (entry: ActivityTask, trigger: HTMLElement) => {
    taskTriggerRef.current = trigger;
    setOpenTask(entry);
  };

  return (
    <>
      <section
        aria-label={t("Run log")}
        className={sectionClass(logOpen, "order-last mt-auto")}
        data-bot-run-log=""
      >
        <SectionHeader
          count={today.length}
          onToggle={() => onLogOpenChange(!logOpen)}
          open={logOpen}
          title={t("Run log")}
        />
        {logOpen && (
          <div className="grid min-h-0 flex-1 content-start gap-0.5 overflow-y-auto">
            {today.map((task) => (
              <TaskRow
                key={task.id}
                onDismiss={
                  task.status === "running" || task.status === "queued" ? undefined : dismiss
                }
                onOpen={open}
                task={task}
              />
            ))}
          </div>
        )}
      </section>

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
          onOpenMessage={openMessage}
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
    </>
  );
}
