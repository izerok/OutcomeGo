import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ChevronRight, Clock3, Plus, Target, X } from "lucide-react";
import type { BotView } from "@outcomego/contracts";
import type { OutcomeListPage } from "@outcomego/contracts/outcomes";
import { api } from "../../../client/outcomego-api";
import { cn } from "../../../lib/cn";
import { useI18n } from "../../../lib/i18n";
import { subscribeOutcomeListRefresh } from "../../../lib/outcome-events";
import { FINISHED_GOAL_STATUSES, GOAL_OUTCOME_KINDS, OPEN_GOAL_STATUSES } from "../../../lib/outcome-kinds";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../../ui/dialog";
import { Switch } from "../../ui/switch";
import { BotAvatar } from "../avatar";
import { OutcomeButton } from "./outcome-ui";
import { outcomeStatusLabels } from "./outcome-status-labels";
import { NewOutcomeForm } from "./thread/new-outcome-form";
import { OutcomeRouteView, type OutcomeDetailRoute } from "./inbox/outcome-route-view";
import "./outcome-ui.css";


export default function ChatGoals({
  bot,
  bots,
  onClose,
  onNewGoal,
}: {
  bot: BotView;
  bots: BotView[];
  onClose: () => void;
  onNewGoal?: () => void;
}) {
  const { t } = useI18n();
  const [route, setRoute] = useState<OutcomeDetailRoute>();
  const [creating, setCreating] = useState(false);
  const [showCompleted, setShowCompleted] = useState(false);
  const [page, setPage] = useState<OutcomeListPage>();
  const [cursor, setCursor] = useState<string>();
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState(false);
  const movingToComposer = useRef(false);
  const listing = !route && !creating;

  useEffect(() => {
    if (!listing) return;
    return subscribeOutcomeListRefresh(() => {
      setCursor(undefined);
      setRetry((n) => n + 1);
    });
  }, [listing]);

  useEffect(() => {
    if (!listing) return;
    let active = true;
    const query = new URLSearchParams({ botId: bot.id, kinds: GOAL_OUTCOME_KINDS.join(",") });
    if (!showCompleted) query.set("statuses", OPEN_GOAL_STATUSES.join(","));
    if (cursor) query.set("cursor", cursor);
    setError(false);
    void api.outcomes.list(query.toString()).then(
      (next) => {
        if (!active) return;
        setPage((previous) => ({
          ...next,
          items: cursor
            ? [...new Map([...(previous?.items ?? []), ...next.items].map((item) => [item.id, item])).values()]
            : next.items,
        }));
      },
      () => {
        if (active) setError(true);
      }
    );
    return () => {
      active = false;
    };
  }, [bot.id, cursor, listing, retry, showCompleted]);

  const back = () => {
    setCursor(undefined);
    setRoute(undefined);
    setCreating(false);
  };

  const handleNewGoal = () => {
    if (onNewGoal) {
      movingToComposer.current = true;
      onNewGoal();
      onClose();
      return;
    }
    setCreating(true);
  };

  const visibleItems =
    page?.items.filter((goal) => showCompleted || !FINISHED_GOAL_STATUSES.has(goal.status)) ?? [];
  const isEmpty = Boolean(page && visibleItems.length === 0);

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent
        className={cn("chat-goals-modal outcome-page", !listing && "chat-goals-modal-wide")}
        overlayClassName="chat-goals-modal-overlay"
        showCloseButton={false}
        surface="transparent"
        onCloseAutoFocus={(event) => {
          if (movingToComposer.current) event.preventDefault();
        }}
      >
        <DialogDescription className="sr-only">
          {t("Review the goal and handle current decisions.")}
        </DialogDescription>

        <header className="chat-goals-header">
          {listing ? (
            <div className="flex min-w-0 items-center gap-2.5">
              <BotAvatar bot={bot} mode="still" size="xs" />
              <DialogTitle className="truncate text-[15px] font-semibold tracking-[-0.01em] text-foreground">
                {t("Goals with {name}", { name: bot.name })}
              </DialogTitle>
            </div>
          ) : (
            <div className="flex min-w-0 items-center gap-2">
              <button
                type="button"
                className="chat-goals-back"
                onClick={back}
              >
                <ArrowLeft aria-hidden="true" className="size-3.5" />
                <span>{t("Back to all goals")}</span>
              </button>
              <DialogTitle className="sr-only">
                {t("Goals with {name}", { name: bot.name })}
              </DialogTitle>
            </div>
          )}

          <div className="flex shrink-0 items-center gap-2">
            {listing && (
              <>
                <label className="chat-goals-switch-pill">
                  <Switch
                    checked={showCompleted}
                    onCheckedChange={(checked) => {
                      setCursor(undefined);
                      setPage(undefined);
                      setShowCompleted(checked);
                    }}
                  />
                  <span>{t("Show completed goals")}</span>
                </label>
                {!isEmpty && (
                  <OutcomeButton
                    className="chat-goals-primary-btn"
                    variant="default"
                    onClick={handleNewGoal}
                  >
                    <Plus aria-hidden="true" className="size-3.5" />
                    {t("New Outcome")}
                  </OutcomeButton>
                )}
              </>
            )}
            <button
              type="button"
              aria-label={t("Close")}
              className="chat-goals-close"
              onClick={onClose}
            >
              <X aria-hidden="true" className="size-4" />
            </button>
          </div>
        </header>

        <div className="chat-goals-body">
          {listing ? (
            <>
              {!page && !error && (
                <div className="chat-goals-empty" role="status">
                  <p className="text-[13px] text-foreground-secondary">{t("Loading goals…")}</p>
                </div>
              )}
              {error && (
                <div className="chat-goals-empty" role="alert">
                  <p className="text-[13px] text-destructive">
                    {t("Could not load goals. Try again.")}{" "}
                    <button
                      type="button"
                      className="font-medium underline underline-offset-2"
                      onClick={() => setRetry((n) => n + 1)}
                    >
                      {t("Retry")}
                    </button>
                  </p>
                </div>
              )}
              {isEmpty && (
                <div className="chat-goals-empty">
                  <div className="chat-goals-empty-icon" aria-hidden="true">
                    <Target className="size-5" strokeWidth={1.6} />
                  </div>
                  <h3>{t(showCompleted ? "No goals yet." : "No goals in progress.")}</h3>
                  <p>
                    {t(
                      showCompleted
                        ? "Turn a task into a clear goal. Plan it with your Bot and follow its progress here."
                        : 'Turn on "Show completed goals" to view accepted or cancelled goals.'
                    )}
                  </p>
                  <div className="mt-5">
                    <OutcomeButton
                      className="chat-goals-primary-btn"
                      variant="default"
                      onClick={handleNewGoal}
                    >
                      <Plus aria-hidden="true" className="size-3.5" />
                      {t("New Outcome")}
                    </OutcomeButton>
                  </div>
                </div>
              )}
              {visibleItems.length > 0 && (
                <ul className="chat-goals-list">
                  {visibleItems.map((goal) => (
                    <li key={goal.id}>
                      <button
                        type="button"
                        className="chat-goals-row"
                        onClick={() => setRoute({ kind: "outcome", id: goal.id })}
                      >
                        <span className="chat-goals-row-icon">
                          <Target aria-hidden="true" className="size-4" strokeWidth={1.6} />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="outcome-row-title">{goal.title}</span>
                          <span className="outcome-row-meta inline-flex flex-wrap items-center gap-1.5">
                            <Clock3 aria-hidden="true" className="size-3 shrink-0 opacity-75" strokeWidth={1.7} />
                            <span>{new Date(goal.updatedAt).toLocaleString()}</span>
                            {goal.currentRevision !== null && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span>
                                  {t("Revision")} {goal.currentRevision}
                                </span>
                              </>
                            )}
                          </span>
                        </span>
                        <span
                          className="outcome-status chat-goal-status-badge shrink-0"
                          data-outcome-status={goal.status}
                        >
                          {t(outcomeStatusLabels[goal.status])}
                        </span>
                        <ChevronRight
                          aria-hidden="true"
                          className="size-3.5 shrink-0 text-foreground-tertiary"
                        />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {page?.nextCursor && (
                <div className="mt-3 flex justify-center">
                  <OutcomeButton
                    disabled={page.nextCursor === cursor}
                    onClick={() => setCursor(page.nextCursor!)}
                  >
                    {t("Load more")}
                  </OutcomeButton>
                </div>
              )}
            </>
          ) : (
            <div className="space-y-4">
              {creating ? (
                <NewOutcomeForm client={api.outcomes} bots={[bot]} botId={bot.id} onCreated={onClose} />
              ) : (
                route && <OutcomeRouteView route={route} bots={bots} onOpen={setRoute} />
              )}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
