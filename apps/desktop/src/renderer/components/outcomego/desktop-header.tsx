import type { BotView, ChannelView } from "@outcomego/contracts";
import {
  ArrowLeftRight,
  ChevronLeft,
  ChevronsRight,
  ClipboardList,
  Clock,
  Info,
  MessageCircle,
  Monitor,
  Settings,
  Target,
} from "lucide-react";
import type { ReactNode } from "react";
import { lazy, Suspense, useRef } from "react";
import type { A2AExchangePhase } from "../../lib/a2a-exchange";
import { pendingCountFor } from "../../lib/activity-panel";
import { cn } from "../../lib/cn";
import { useI18n } from "../../lib/i18n";
import { measureUntilNextPaint } from "../../lib/performance";
import { Button } from "../ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { useActivityPanel } from "./activity-panel";
import { BotAvatar, ChannelAvatar } from "./avatar";
import { CoordinatedBadge } from "./group-coordination";

const BotMemoryButton = lazy(() =>
  import("./bot-memory").then((module) => ({ default: module.BotMemoryButton }))
);

/** Amber clock with a count; only exists while the bot has something waiting on the owner. */
function PendingButton({ bot, onOpen }: { bot: BotView; onOpen: () => void }) {
  const { t } = useI18n();
  const { byBot } = useActivityPanel();
  const count = pendingCountFor(byBot.get(bot.id));
  if (count <= 0) return null;
  const label = t("{count} need you", { count });
  return (
    <div className="pointer-events-auto flex h-full shrink-0 items-center px-1">
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            aria-label={label}
            className="relative rounded-full text-amber-700 dark:text-amber-400"
            data-bot-pending-entry=""
            onClick={onOpen}
            size="icon-sm"
            variant="ghost"
          >
            <Clock className="size-4" />
            <span className="absolute -right-0.5 -top-0.5 inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-amber-500 px-0.5 text-[9px] font-semibold leading-none text-white">
              {count > 99 ? "99+" : count}
            </span>
          </Button>
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
    </div>
  );
}

export function DesktopHeader({
  agentNameById,
  botById,
  detailsOpen,
  directPerspectiveBotId,
  exchange,
  inspectorWidth,
  inspectorMode,
  selected,
  selectedBot,
  liveVoice,
  onDetailsOpenChange,
  onOpenGroupTasks,
  onOpenChatGoals,
  onOpenPending,
  onShowSettings,
  onShowSummary,
}: {
  agentNameById: ReadonlyMap<string, string>;
  botById: ReadonlyMap<string, BotView>;
  detailsOpen: boolean;
  directPerspectiveBotId?: string;
  exchange?: {
    channel: ChannelView;
    perspectiveBotId: string;
    phase: A2AExchangePhase;
  };
  inspectorWidth: number;
  inspectorMode: "summary" | "settings" | "routine";
  selected: ChannelView | null;
  selectedBot?: BotView;
  liveVoice?: ReactNode;
  onDetailsOpenChange: (open: boolean) => void;
  onOpenGroupTasks?: () => void;
  onOpenChatGoals?: () => void;
  onOpenPending?: () => void;
  onShowSettings: () => void;
  onShowSummary: () => void;
}) {
  const { t } = useI18n();
  const computerRef = useRef<HTMLButtonElement>(null);
  const settingsRef = useRef<HTMLButtonElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const focusNext = (ref: { current: HTMLButtonElement | null }) =>
    requestAnimationFrame(() => ref.current?.focus({ preventScroll: true }));
  const showSummary = () => {
    onShowSummary();
    focusNext(settingsRef);
  };
  const showSettings = () => {
    onShowSettings();
    focusNext(backRef);
  };
  const changeDetails = (open: boolean) => {
    measureUntilNextPaint("view.details-toggle", { opening: open });
    onDetailsOpenChange(open);
    focusNext(open ? (inspectorMode === "summary" ? settingsRef : backRef) : computerRef);
  };
  const directChannel = exchange?.channel ?? (selected?.kind === "agent_dm" ? selected : undefined);
  const directNameFallbacks = directChannel?.name.split(" ↔ ") ?? [];
  const directMembers = directChannel
    ? directChannel.members
        .slice(0, 2)
        .map((member, index) => {
          const bot = botById.get(member.botId);
          return {
            bot,
            botId: member.botId,
            name:
              bot?.name ??
              agentNameById.get(member.botId) ??
              directNameFallbacks[index] ??
              t("Agent"),
          };
        })
        .sort(
          (left, right) =>
            Number(right.botId === (exchange?.perspectiveBotId ?? directPerspectiveBotId)) -
            Number(left.botId === (exchange?.perspectiveBotId ?? directPerspectiveBotId))
        )
    : [];
  const directTail = (
    <>
      <ArrowLeftRight className="size-3.5 shrink-0 text-muted-foreground" />
      <BotAvatar bot={directMembers[1]?.bot} size="xs" />
      <span className="ml-0.5 text-[13px] font-medium">{directMembers[1]?.name ?? t("Agent")}</span>
    </>
  );

  return (
    // The whole bar moves the window; buttons opt out via the global no-drag rule.
    <header
      className={cn(
        "electron-drag pointer-events-none absolute inset-x-0 top-0 z-30 flex h-11 items-center",
        // Bot chats have no title bar: the floating card is the only bot
        // identity, and a transparent header lets messages fade under its
        // blur mask with no hard bottom edge.
        selected?.kind === "bot_dm" ? "bg-transparent" : "bg-background"
      )}
    >
      {selected ? (
        <>
          <div
            className={cn(
              "flex h-full min-w-0 flex-1 items-center",
              selected.kind === "group" ? "px-3" : "px-4"
            )}
          >
            <h2
              aria-label={selected.name}
              className="pointer-events-auto inline-flex h-6 max-w-full items-center gap-1.5 overflow-hidden"
              data-chat-header-title=""
            >
              {directChannel ? (
                <div
                  className="inline-flex min-w-max shrink-0 items-center gap-1.5 whitespace-nowrap"
                  data-a2a-header-pair=""
                >
                  <BotAvatar bot={directMembers[0]?.bot} size="xs" />
                  <span className="ml-0.5 text-[13px] font-medium">
                    {directMembers[0]?.name ?? t("Agent")}
                  </span>
                  {exchange ? (
                    <span
                      className="a2a-exchange-header-tail shrink-0 whitespace-nowrap"
                      data-a2a-exchange-header-tail=""
                      data-state={exchange.phase}
                    >
                      {directTail}
                    </span>
                  ) : (
                    directTail
                  )}
                </div>
              ) : selected.kind === "bot_dm" ? null : (
                <button
                  aria-label={t("View conversation details")}
                  className="electron-no-drag inline-flex min-w-0 items-center gap-1.5 rounded-[5px] outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
                  onClick={() => {
                    changeDetails(true);
                    showSummary();
                  }}
                  type="button"
                >
                  {selected.kind === "group" ? (
                    <ChannelAvatar botById={botById} channel={selected} size="sm" compact />
                  ) : (
                    <MessageCircle className="size-4 text-violet-500" />
                  )}
                  <span className="truncate text-[13px] font-medium">{selected.name}</span>
                  {selected.kind === "group" && selected.groupMode === "coordinated" && (
                    <CoordinatedBadge />
                  )}
                </button>
              )}
            </h2>
          </div>

          {selectedBot && selected.kind === "bot_dm" && onOpenPending && (
            <PendingButton bot={selectedBot} onOpen={onOpenPending} />
          )}

          {selected.kind === "bot_dm" && onOpenChatGoals && (
            <div className="pointer-events-auto flex h-full shrink-0 items-center px-1">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    aria-label={t("Goals with {name}", { name: selected.name })}
                    className="rounded-full text-foreground-tertiary"
                    onClick={onOpenChatGoals}
                    size="icon-sm"
                    variant="ghost"
                  >
                    <Target className="size-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{t("Goals with {name}", { name: selected.name })}</TooltipContent>
              </Tooltip>
            </div>
          )}

          {liveVoice ? (
            <div className="pointer-events-auto mr-[2.5px] flex h-full shrink-0 items-center">
              {liveVoice}
            </div>
          ) : null}

          {selected.kind === "group" && onOpenGroupTasks ? (
            <div className="pointer-events-auto mr-[2.5px] flex h-full shrink-0 items-center px-1">
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    aria-label={t("Tasks")}
                    className="rounded-full text-foreground-tertiary"
                    onClick={onOpenGroupTasks}
                    size="icon-sm"
                    variant="ghost"
                  >
                    <ClipboardList className="size-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{t("Tasks")}</TooltipContent>
              </Tooltip>
            </div>
          ) : null}

          <div
            className={cn(
              // Shrinkable and capped: at small widths the inspector segment
              // is viewport-wide, and it must give way instead of pushing
              // its close button off the right edge.
              "pointer-events-auto relative h-full min-w-0 max-w-full shrink overflow-hidden",
              !detailsOpen && !selectedBot && selected.kind !== "group" && "w-0"
            )}
            style={{
              width: detailsOpen
                ? inspectorWidth
                : selectedBot || selected.kind === "group"
                  ? 40
                  : 0,
            }}
          >
            <div
              aria-hidden={!detailsOpen}
              className={cn(
                "absolute inset-y-0 left-0 grid grid-cols-[40px_1fr_40px] items-center px-1 transition-opacity duration-[var(--motion-reveal)] ease-[var(--ease-pane)]",
                detailsOpen ? "opacity-100" : "pointer-events-none opacity-0"
              )}
              inert={!detailsOpen}
              style={{ width: "100%", maxWidth: inspectorWidth }}
            >
              {inspectorMode === "settings" ? (
                <>
                  <Button
                    aria-label={t("Back to details")}
                    ref={backRef}
                    className="rounded-full text-foreground-tertiary"
                    onClick={showSummary}
                    size="icon-sm"
                    variant="ghost"
                  >
                    <ChevronLeft className="size-4" />
                  </Button>
                  <span className="relative top-0.5 text-center text-[13px] font-medium leading-[18px]">
                    {t("Settings")}
                  </span>
                </>
              ) : inspectorMode === "routine" ? (
                <>
                  <Button
                    aria-label={t("Back to Routines")}
                    ref={backRef}
                    className="rounded-full text-foreground-tertiary"
                    onClick={showSummary}
                    size="icon-sm"
                    variant="ghost"
                  >
                    <ChevronLeft className="size-4" />
                  </Button>
                  <span className="relative top-0.5 text-center text-[13px] font-medium leading-[18px]">
                    {t("Routine")}
                  </span>
                </>
              ) : (
                <>
                  <span />
                  <span />
                </>
              )}
              <div className="flex items-center justify-end">
                {inspectorMode === "summary" && (selectedBot || selected.kind === "group") ? (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        ref={settingsRef}
                        aria-label={
                          selected.kind === "group" ? t("Conversation settings") : t("Bot settings")
                        }
                        className="rounded-full text-foreground-tertiary"
                        onClick={() => {
                          measureUntilNextPaint("view.inspector-mode", { mode: "settings" });
                          showSettings();
                        }}
                        size="icon-sm"
                        variant="ghost"
                      >
                        <Settings className="size-3.5" />
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>
                      {selected.kind === "group" ? t("Conversation settings") : t("Bot settings")}
                    </TooltipContent>
                  </Tooltip>
                ) : null}
                {selectedBot && inspectorMode === "settings" && (
                  <Suspense fallback={null}>
                    <BotMemoryButton
                      key={selectedBot.id}
                      bot={selectedBot}
                      active={detailsOpen}
                      iconOnly
                    />
                  </Suspense>
                )}
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      aria-label={t("Close details")}
                      className="rounded-full text-foreground-tertiary hover:bg-transparent hover:text-foreground"
                      onClick={() => changeDetails(false)}
                      size="icon-sm"
                      variant="ghost"
                    >
                      <ChevronsRight className="size-4" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>{t("Close details")}</TooltipContent>
                </Tooltip>
              </div>
            </div>
            {selectedBot || selected.kind === "group" ? (
              <div
                aria-hidden={detailsOpen}
                className={cn(
                  "absolute inset-y-0 right-3 flex items-center transition-opacity duration-[var(--motion-reveal)] ease-[var(--ease-pane)]",
                  detailsOpen ? "pointer-events-none opacity-0" : "opacity-100"
                )}
                inert={detailsOpen}
              >
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      aria-label={
                        selected.kind === "group"
                          ? t("View conversation details")
                          : t("OutcomeGo's Computer")
                      }
                      aria-pressed={detailsOpen}
                      className="rounded-full text-foreground-tertiary"
                      ref={computerRef}
                      onClick={() => changeDetails(true)}
                      size="icon-sm"
                      variant="ghost"
                    >
                      {selected.kind === "group" ? (
                        <Info className="size-4" />
                      ) : (
                        <Monitor className="size-4" />
                      )}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>
                    {selected.kind === "group"
                      ? t("Conversation details")
                      : t("OutcomeGo's Computer")}
                  </TooltipContent>
                </Tooltip>
              </div>
            ) : null}
          </div>
        </>
      ) : null}
    </header>
  );
}
