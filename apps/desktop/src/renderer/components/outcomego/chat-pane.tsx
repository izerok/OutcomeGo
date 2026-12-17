import { toast } from "sonner";
import { useDayClock } from "../../hooks/use-day-clock";
import { useReplyPreview } from "../../hooks/use-reply-preview";
import { isOutcomeUpdateCardMetadata, parseOutcomeChatCard } from "@outcomego/contracts/outcome-chat-card";
import { OutcomeRequestIds } from "./outcomes/planning/outcome-client";
import { ResourceActivityProvider } from "../../hooks/resource-activity";
import { ThinkingCaption } from "./thinking-caption";
import { generatedImageFileName, pendingImageGeneration, thinkingActivity } from "../../lib/thinking-activity";
import { ImageGenerationCanvas } from "./image-generation-canvas";
import { EXECUTING_ASYNC_TASK_STATUSES } from "../../lib/async-tasks";
import {
  firstUnreadMessageId,
  groupChatActivity,
  type GroupActivity,
} from "../../lib/group-chat-presentation";
import { GroupActivityContent } from "./group-activity";
import { TranscriptSenderAvatar, TranscriptSenderName } from "./transcript-sender";
import "./group-chat.css";
import { ConversationTimestampPeek, TimestampedEntry } from "../ai-elements/timestamp-peek";
import type { PromptDraft } from "../ai-elements/prompt-input";
import "./permission-cards.css";
import { usePluginMentions } from "../../hooks/use-plugin-mentions";
import { DeliveryFooter } from "./delivery-footer";
import { retainOutgoingMessageKey } from "../../lib/outgoing-message-key";
import { sendProgressOwner } from "../../lib/send-progress";
import type {
  AssetRef,
  BotView,
  ChannelMessageView,
  ChannelView,
  ClientCapabilities,
  ClientSnapshot,
  RunItemView,
  RunView,
  SubagentActivityView,
} from "@outcomego/contracts";
import {
  channelMessageAddress,
  type DurableSendPayload,
  type DurableSendRecord,
  messageAssets,
  messageDisplayProjection,
  messageMetadata,
  messageReactionPills,
  messageSenderLabel,
  ownReactionEmojiSet,
  projectOutgoingMessages,
  replyQuoteText,
  replyTargetFor,
} from "@outcomego/product-core";
import {
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  Clock3,
  Copy,
  Download,
  Ellipsis,
  File,
  LockKeyhole,
  Mic,
  MessageCircle,
  Reply,
  Smile,
  Square,
  Target,
  TriangleAlert,
  X,
} from "lucide-react";
import { ExternalDeliveryStatus, externalDeliveryOf, externalPlatformLabel, externalSourceOf } from "./external-delivery-status";
import {
  extractRunSideEffectSummaries,
  findPausedVerificationRun,
  PausedVerificationCard,
  type PausedVerificationRunCandidate,
} from "./paused-verification-card";
import {
  Fragment,
  lazy,
  memo,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { StickToBottomContext } from "use-stick-to-bottom";
import { api } from "../../client/outcomego-api";
import { conversationLayoutIsWarm, VirtualizedTimeline } from "./virtualized-timeline";
import { a2aProjectionFor, collapseA2ATimeline } from "../../lib/a2a-events";
import {
  type A2AActivityEntry,
  collapseVoiceTimeline,
  type VoiceConversationEntry,
} from "@outcomego/product-core/messages";
import {
  channelIdentityChangedEventFor,
  type ChannelIdentityChangedEvent,
  channelNameChangedEventFor,
  routineChangedActionLabel,
  routineChangedEventFor,
  turnInterruptedEventFor,
} from "../../lib/channel-events";
const IdentityHistoryDialog = lazy(() =>
  import("./identity-history-dialog").then((module) => ({ default: module.IdentityHistoryDialog }))
);
import { cn } from "../../lib/cn";
import { useI18n } from "../../lib/i18n";
import {
  channelActiveRunIds,
  channelRunningRunIds,
  groupRoundStoppable,
  groupStopTargetFor,
  selectCurrentGroupRun,
  mergeStoppedTraces,
  performStop,
  selectStoppableRun,
  stopLeavesTrace,
  stopSettled,
  stoppedTracesFromRuns,
  stopTargetFor,
  withStopping,
  withoutStopping,
  type StoppedTrace,
  type StoppingByChannel,
} from "../../lib/stop-after-send";
import {
  desktopDurableSendController,
  discardDesktopDeliveryStages,
  stageDesktopDeliveryFile,
} from "../../lib/durable-sends";
import { GOAL_MODE_OPTION_ID, type MentionOption, mentionHandleFor } from "../../lib/mentions";
import { formatIdleGapTimestamp, shouldShowIdleGapTimestamp } from "../../lib/message-timestamps";
import { addContextGaps } from "../../lib/search-context";
import { mergeThreadTrayPin, type ThreadTrayPin } from "../../lib/thread-pin";
import { deriveThreads, isBranchedMessage } from "../../lib/threads";
import {
  Conversation,
  ConversationContent,
  ConversationScrollButton,
  ConversationTopDivider,
  ConversationViewportAnchor,
  glideConversationToBottom,
} from "../ai-elements/conversation";
import {
  Message,
  MessageAction,
  MessageActions,
  MessageContent,
  MessageResponse,
  MessageRendererBoundary,
} from "../ai-elements/message";
import { PromptInput } from "../ai-elements/prompt-input";
import { Button } from "../ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "../ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu";
import { BotAvatar } from "./avatar";
import { EmojiPanel, EmojiPicker, MoreEmojiIcon, QUICK_REACTIONS } from "./emoji/picker";
import { type DisplayImage, MessageImageGallery } from "./image-attachment";
import { isWindowVisible } from "../../lib/window-visibility";

const RichMessage = lazy(() =>
  import("./rich-message").then((module) => ({ default: module.RichMessage }))
);
const ThreadTray = lazy(() =>
  import("./thread-tray").then((module) => ({ default: module.ThreadTray }))
);

const MessageFileAttachments = lazy(() =>
  import("./file-attachment").then((module) => ({ default: module.MessageFileAttachments }))
);

const downloadAttachments = async (attachments: readonly AssetRef[]) =>
  (await import("./file-attachment")).downloadAttachments(attachments);

type Mutate = <T>(operation: () => Promise<T>) => Promise<T>;

interface ChatPaneProps {
  composerFocusRequest?: number;
  goalModeRequest?: number;
  onGoalModeRequestApplied?: () => void;
  incomingDraft?: PromptDraft | null;
  onDraftApplied?: () => void;
  active?: boolean;
  goalsEnabled?: boolean;
  agentNameById: ReadonlyMap<string, string>;
  channel: ChannelView;
  capabilities: ClientCapabilities;
  selectedBot?: BotView;
  messages: ChannelMessageView[];
  runs: RunView[];
  subagents: SubagentActivityView[];
  itemsByRun: ReadonlyMap<string, RunItemView[]>;
  botById: ReadonlyMap<string, BotView>;
  activeRun?: RunView;
  runtime: ClientSnapshot["runtime"];
  mutate: Mutate;
  threadContextMessageIds?: ReadonlySet<string>;
  searchContextMessageIds?: ReadonlySet<string>;
  activityTruncated?: boolean;
  threadContextTruncated?: boolean;
  focusMessage: { messageId: string; nonce: number; branchOnly?: boolean } | null;
  historyGeneration?: number;
  initialHistoryPending?: boolean;
  /** The channel's newest message is known but not yet in this transcript. */
  transcriptBehind?: boolean;
  historyMode?: "latest" | "history" | "context";
  hasOlder?: boolean;
  hasNewer?: boolean;
  hasNewerGap?: boolean;
  loadingOlder?: boolean;
  loadingNewer?: boolean;
  onLoadOlder?: (viewportMessageIds?: readonly string[]) => unknown;
  onLoadNewer?: (viewportMessageIds?: readonly string[]) => unknown;
  onReactMessage?: (messageId: string, emoji: string) => Promise<unknown>;
  onScrollToNewest?: () => unknown;
  onViewportAtBottomChange?: (atBottom: boolean) => void;
  onViewportMessagesChange?: (
    messageIds: readonly string[],
    fill: "older-first" | "newer-first"
  ) => void;
  onCloseViewOnly?: () => void;
  onOpenA2A?: (sourceBotId: string, peerId: string, trigger: HTMLButtonElement) => void;
  onOpenRoutine?: (routineId: string) => void;
  onOpenBotChat?: (botId: string) => void;
  onOpenBotProfile?: (botId: string) => void;
}

const runGroupsEqual = <T,>(
  runs: RunView[],
  previous: ReadonlyMap<string, T[]>,
  next: ReadonlyMap<string, T[]>
) => runs.every((run) => previous.get(run.id) === next.get(run.id));

const chatPanePropsEqual = (previous: ChatPaneProps, next: ChatPaneProps) =>
  previous.composerFocusRequest === next.composerFocusRequest &&
  previous.goalModeRequest === next.goalModeRequest &&
  previous.onGoalModeRequestApplied === next.onGoalModeRequestApplied &&
  previous.incomingDraft === next.incomingDraft &&
  previous.onDraftApplied === next.onDraftApplied &&
  previous.active === next.active &&
  previous.goalsEnabled === next.goalsEnabled &&
  previous.channel === next.channel &&
  previous.capabilities === next.capabilities &&
  previous.agentNameById === next.agentNameById &&
  previous.selectedBot === next.selectedBot &&
  previous.messages === next.messages &&
  previous.runs === next.runs &&
  previous.subagents === next.subagents &&
  previous.botById === next.botById &&
  previous.activeRun === next.activeRun &&
  previous.runtime === next.runtime &&
  previous.mutate === next.mutate &&
  previous.threadContextMessageIds === next.threadContextMessageIds &&
  previous.searchContextMessageIds === next.searchContextMessageIds &&
  previous.activityTruncated === next.activityTruncated &&
  previous.threadContextTruncated === next.threadContextTruncated &&
  previous.focusMessage === next.focusMessage &&
  previous.historyGeneration === next.historyGeneration &&
  previous.initialHistoryPending === next.initialHistoryPending &&
  previous.transcriptBehind === next.transcriptBehind &&
  previous.historyMode === next.historyMode &&
  previous.hasOlder === next.hasOlder &&
  previous.hasNewer === next.hasNewer &&
  previous.hasNewerGap === next.hasNewerGap &&
  previous.loadingOlder === next.loadingOlder &&
  previous.loadingNewer === next.loadingNewer &&
  previous.onLoadOlder === next.onLoadOlder &&
  previous.onLoadNewer === next.onLoadNewer &&
  previous.onReactMessage === next.onReactMessage &&
  previous.onScrollToNewest === next.onScrollToNewest &&
  previous.onViewportAtBottomChange === next.onViewportAtBottomChange &&
  previous.onViewportMessagesChange === next.onViewportMessagesChange &&
  previous.onCloseViewOnly === next.onCloseViewOnly &&
  previous.onOpenA2A === next.onOpenA2A &&
  previous.onOpenRoutine === next.onOpenRoutine &&
  previous.onOpenBotChat === next.onOpenBotChat &&
  previous.onOpenBotProfile === next.onOpenBotProfile &&
  runGroupsEqual(next.runs, previous.itemsByRun, next.itemsByRun);

type MessageGroupPosition = "single" | "first" | "middle" | "last";
type ThinkingPhase = "hidden" | "visible" | "exiting";

const THINKING_EXIT_MS = 140;
const EMPTY_PANE_MESSAGES: ChannelMessageView[] = [];

const messagesShareGroup = (
  previous: ChannelMessageView | undefined,
  next: ChannelMessageView | undefined
) =>
  Boolean(
    previous &&
      next &&
      !a2aProjectionFor(previous) &&
      !a2aProjectionFor(next) &&
      !channelNameChangedEventFor(previous) &&
      !channelNameChangedEventFor(next) &&
      !routineChangedEventFor(previous) &&
      !routineChangedEventFor(next) &&
      !turnInterruptedEventFor(previous) &&
      !turnInterruptedEventFor(next) &&
      previous.sender === next.sender &&
      (previous.sender !== "agent" || previous.senderBotId === next.senderBotId) &&
      !shouldShowIdleGapTimestamp(previous.createdAt, next.createdAt)
  );

const getMessageGroupPosition = (
  messages: ChannelMessageView[],
  index: number,
  unreadMessageId: string | null
): MessageGroupPosition => {
  const groupedWithPrevious =
    messages[index]?.id !== unreadMessageId &&
    messagesShareGroup(messages[index - 1], messages[index]);
  const groupedWithNext =
    messages[index + 1]?.id !== unreadMessageId &&
    messagesShareGroup(messages[index], messages[index + 1]);

  if (groupedWithPrevious && groupedWithNext) return "middle";
  if (groupedWithPrevious) return "last";
  if (groupedWithNext) return "first";
  return "single";
};

const appendThinkingIndicatorToGroup = (
  position: MessageGroupPosition,
  seamedToThinkingIndicator: boolean
): MessageGroupPosition => {
  if (!seamedToThinkingIndicator) return position;
  if (position === "single") return "first";
  if (position === "last") return "middle";
  return position;
};

const useThinkingPresence = (
  active: boolean,
  exitMs: number,
  suppressed = false
): ThinkingPhase => {
  const [phase, setPhase] = useState<ThinkingPhase>(active ? "visible" : "hidden");

  useEffect(() => {
    if (suppressed) {
      setPhase("hidden");
      return;
    }
    if (active) {
      setPhase("visible");
      return;
    }
    setPhase((current) => (current === "visible" ? "exiting" : current));
  }, [active, suppressed]);

  useEffect(() => {
    if (phase !== "exiting") return;
    const timer = window.setTimeout(() => {
      setPhase((current) => (current === "exiting" ? "hidden" : current));
    }, exitMs);
    return () => window.clearTimeout(timer);
  }, [exitMs, phase]);

  return suppressed ? "hidden" : active ? "visible" : phase;
};

interface MessageTimelineEntry {
  type: "message";
  id: string;
  createdAt: string;
  message: ChannelMessageView;
  animateEntrance: boolean;
  pending: boolean;
  delivery: DurableSendRecord | null;
  streaming?: boolean;
}

const streamedReplyKey = (runId: string, clientId: string) => `reply:${runId}:${clientId}`;

const messageImages = (message: ChannelMessageView, sourceRunItems?: readonly RunItemView[]) => {
  const generatedFiles = sourceRunItems?.map(generatedImageFileName);
  return messageAssets(message)
    .filter((attachment) => attachment.kind === "image")
    .map((attachment) => ({
      url: api.assetUrl(attachment),
      alt: attachment.alt ?? attachment.fileName,
      width: attachment.width,
      height: attachment.height,
      generated: generatedFiles?.includes(attachment.fileName),
    }));
};

const copyMessage = (message: ChannelMessageView) => {
  if (!navigator.clipboard) return;
  void navigator.clipboard.writeText(message.content).catch(() => undefined);
};

const copyRequestId = (message: ChannelMessageView) => {
  if (!navigator.clipboard) return;
  void navigator.clipboard.writeText(message.id).catch(() => undefined);
};

const MessageRow = memo(function MessageRow({
  message,
  channel,
  senderBot,
  senderName,
  groupPosition,
  separatedFromPrevious,
  replyPreview,
  canInteract,
  canReply,
  onReply,
  onReact,
  onOpenThread,
  onOpenRoutine,
  onOpenBotChat,
  onOpenBotProfile,
  onOpenIdentityChange,
  threadReplyCount,
  animateEntrance,
  entranceKey,
  onConsumeEntrance,
  pending,
  streaming,
  delivery,
  sendingSinceMs,
  sourceRunItems,
  onCancelSend,
  onDeleteSend,
  onResendSend,
}: {
  message: ChannelMessageView;
  channel: ChannelView;
  senderBot?: BotView;
  senderName?: string;
  groupPosition: MessageGroupPosition;
  separatedFromPrevious: boolean;
  replyPreview?: { content: string; senderLabel: string } | null;
  canInteract: boolean;
  /** Goal notices are system messages: quotable, but reactions stay off. */
  canReply: boolean;
  onReply: (message: ChannelMessageView) => void;
  onReact: (message: ChannelMessageView, emoji: string) => void;
  onOpenThread: (message: ChannelMessageView) => void;
  onOpenRoutine?: (routineId: string) => void;
  onOpenBotChat?: (botId: string) => void;
  onOpenBotProfile?: (botId: string) => void;
  onOpenIdentityChange?: (event: ChannelIdentityChangedEvent) => void;
  threadReplyCount: number;
  animateEntrance: boolean;
  entranceKey: string;
  onConsumeEntrance: (key: string) => void;
  pending: boolean;
  streaming?: boolean;
  delivery: DurableSendRecord | null;
  sendingSinceMs: number | null;
  sourceRunItems?: readonly RunItemView[];
  onCancelSend: (nonce: string) => Promise<void>;
  onDeleteSend: (nonce: string) => Promise<void>;
  onResendSend: (nonce: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const [entranceActive, setEntranceActive] = useState(animateEntrance);
  useLayoutEffect(() => {
    if (entranceActive) onConsumeEntrance(entranceKey);
  }, [entranceActive, entranceKey, onConsumeEntrance]);
  const channelEvent = channelNameChangedEventFor(message);
  const routineEvent = routineChangedEventFor(message);
  const interruptedEvent = turnInterruptedEventFor(message);
  const identityEvent = channelIdentityChangedEventFor(message);
  const from =
    message.sender === "user" ? "user" : message.sender === "system" ? "system" : "assistant";
  const hasAgentGutter = message.sender === "agent" && channel.kind !== "bot_dm";
  const showAgentAvatar =
    hasAgentGutter && (groupPosition === "single" || groupPosition === "last");
  const a2aProjection = channel.kind === "bot_dm" ? a2aProjectionFor(message) : null;
  const userReactionSet = ownReactionEmojiSet(message);
  const display = messageDisplayProjection(message);
  const isWidget = messageMetadata(message).type === "widget";
  const isOutcomeCard = messageMetadata(message).type === "outcome-card";
  const externalDelivery = externalDeliveryOf(message.metadata);
  const externalSource = externalSourceOf(message.metadata);
  const isDraftCard =
    messageMetadata(message).type === "external-draft" ||
    messageMetadata(message).type === "imessage-send";
  const { attachments, stagedAttachments, displayContent, files: fileAttachments } = display;
  const stagedImageAttachments = stagedAttachments.filter(
    (attachment) => attachment.kind === "image" && attachment.previewUri
  );
  const stagedFileAttachments = stagedAttachments.filter(
    (attachment) => attachment.kind !== "image" || !attachment.previewUri
  );
  const images: DisplayImage[] = [
    ...messageImages(message, sourceRunItems),
    ...stagedImageAttachments.map((attachment) => ({
      url: attachment.previewUri as string,
      alt: attachment.alt ?? attachment.fileName,
      ...(attachment.width && attachment.height
        ? { width: attachment.width, height: attachment.height }
        : {}),
    })),
  ];
  const hasAttachmentStack =
    images.length > 0 || fileAttachments.length > 0 || stagedFileAttachments.length > 0;
  // Beside attachments, hover actions belong next to the caption bubble, not the wider stack.
  const actionsBesideCaption =
    !display.richMessage && hasAttachmentStack && Boolean(displayContent);
  const reactionPills = messageReactionPills(message);
  const previousReactionKeys = useRef<ReadonlySet<string> | null>(null);
  const newReactionKeys = new Set(
    previousReactionKeys.current
      ? reactionPills
          .filter(({ emoji }) => !previousReactionKeys.current?.has(emoji))
          .map(({ emoji }) => emoji)
      : []
  );
  useEffect(() => {
    previousReactionKeys.current = new Set(reactionPills.map(({ emoji }) => emoji));
  }, [reactionPills]);
  if (identityEvent) {
    return <div className="flex justify-center px-5 pb-3 pt-2 text-center text-xs leading-5 text-muted-foreground" data-channel-event="identity-changed" data-message-id={message.id}>
      {onOpenIdentityChange ? <button type="button" className="hover:underline" onClick={() => onOpenIdentityChange(identityEvent)}>{t("{name} updated identity · View changes", { name: channel.name })}</button> : t("Identity updated")}
    </div>;
  }
  if (channelEvent) {
    return (
      <div
        className={`flex justify-center px-5 pb-3 pt-2 text-xs leading-5 text-muted-foreground${
          separatedFromPrevious ? " mt-3" : ""
        }`}
        data-channel-event="name-changed"
        data-message-id={message.id}
      >
        {t("Renamed to {name}", { name: channelEvent.to })}
      </div>
    );
  }
  if (interruptedEvent) {
    return (
      <div
        className={`flex justify-center px-5 pb-3 pt-2 text-center text-xs leading-5 text-muted-foreground${
          separatedFromPrevious ? " mt-3" : ""
        }`}
        data-channel-event="turn-interrupted"
        data-message-id={message.id}
      >
        {message.content}
      </div>
    );
  }
  if (routineEvent) {
    return (
      <div
        className={`flex min-h-8 items-center justify-center gap-1 px-5 pb-3 pt-2 text-[12px] leading-5 text-muted-foreground${
          separatedFromPrevious ? " mt-3" : ""
        }`}
        data-channel-event="automation-changed"
        data-message-id={message.id}
      >
        <span>{routineChangedActionLabel(routineEvent.action)}</span>
        <button
          aria-label={t("Open routine {name}", { name: routineEvent.automationName })}
          className="inline-flex h-6 min-w-0 items-center gap-1 rounded-full px-1.5 outline-none transition-colors hover:bg-[#f1f1f1] hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/35 dark:hover:bg-[#252525]"
          data-routine-event-link=""
          onClick={() => onOpenRoutine?.(routineEvent.automationId)}
          title={routineEvent.automationName}
          type="button"
        >
          <Clock3 className="size-3 shrink-0" strokeWidth={1.7} />
          <span className="max-w-[240px] truncate">{routineEvent.automationName}</span>
        </button>
      </div>
    );
  }
  const actions = (
    <MessageActions
      data-message-actions=""
      className={`pointer-events-none absolute z-[1] px-0 opacity-0 group-hover/message:pointer-events-auto group-hover/message:opacity-100 group-focus-within/message:pointer-events-auto group-focus-within/message:opacity-100 ${
        from === "user" ? "right-full mr-1.5 flex-row-reverse" : "left-full ml-1.5"
      } ${hasAttachmentStack && !actionsBesideCaption ? "bottom-0" : "top-1/2 -translate-y-1/2"}`}
    >
      <EmojiPicker
        compactFirst
        onSelect={(emoji) => onReact(message, emoji)}
        selectedEmojis={userReactionSet}
      >
        <button
          aria-label={t("React to message")}
          className="flex size-6 shrink-0 items-center justify-center rounded-full transition-colors duration-[120ms] hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
          disabled={!canInteract}
          type="button"
        >
          <Smile className="size-[15px]" />
        </button>
      </EmojiPicker>
      <MessageAction
        className="size-6 shrink-0 rounded-full transition-colors duration-[120ms]"
        disabled={!canReply}
        onClick={() => onReply(message)}
        tooltip={t("Reply")}
      >
        <Reply className="size-[15px]" />
      </MessageAction>
      {channel.kind !== "group" && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              aria-label={t("More message actions")}
              className="flex size-6 shrink-0 items-center justify-center rounded-full transition-colors duration-[120ms] hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
              type="button"
            >
              <Ellipsis className="size-[15px]" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align={from === "user" ? "end" : "start"}
            className="w-[156px] min-w-0"
          >
            <DropdownMenuItem className="h-8 text-[13px]" onSelect={() => copyMessage(message)}>
              <Copy className="size-3.5" /> {t("Copy")}
            </DropdownMenuItem>
            <DropdownMenuItem className="h-8 text-[13px]" onSelect={() => copyRequestId(message)}>
              <Copy className="size-3.5" /> {t("Copy request ID")}
            </DropdownMenuItem>
            {attachments.length > 1 && (
              <DropdownMenuItem
                className="h-8 text-[13px]"
                onSelect={() => void downloadAttachments(attachments)}
              >
                <Download className="size-3.5" /> {t("Download all")}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </MessageActions>
  );
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild disabled={streaming}>
        <Message
          className={`group/message${separatedFromPrevious && !hasAgentGutter ? " mt-3" : ""}`}
          data-group-author={hasAgentGutter || undefined}
          data-enter={entranceActive && !images.some((image) => image.generated) ? "new" : undefined}
          data-message-address={channelMessageAddress(message)}
          data-message-id={message.id}
          data-reply-preview={streaming ? "" : undefined}
          data-failed={delivery?.phase === "failed" || undefined}
          data-pending={pending || undefined}
          aria-busy={pending || undefined}
          from={from}
          onAnimationEnd={(event) => {
            if (
              event.animationName === "message-row-enter" ||
              event.animationName === "message-row-enter-outgoing" ||
              event.animationName === "message-row-enter-reduced"
            ) {
              setEntranceActive(false);
            }
          }}
        >
          {a2aProjection && (
            <div className="flex items-center gap-1.5 px-1 pt-2 text-xs font-medium text-muted-foreground">
              <MessageCircle className="size-3.5" />
              <span>
                {a2aProjection.direction === "incoming" ? t("Message from") : t("Messaged")}{" "}
                {a2aProjection.peerName ?? (senderBot?.name || t("another agent"))}
              </span>
            </div>
          )}
          {message.sender === "agent" &&
            channel.kind !== "bot_dm" &&
            groupPosition !== "middle" &&
            groupPosition !== "last" && (
              <TranscriptSenderName
                bot={senderBot}
                name={senderName ?? senderBot?.name ?? t("Bot")}
                onOpenChat={onOpenBotChat}
              />
            )}
          {replyPreview && (
            <div
              className={`flex max-w-[min(88%,640px,calc(100%-82px))] items-center gap-1.5 px-2 pb-0.5 text-xs text-muted-foreground ${
                from === "user"
                  ? "self-end"
                  : hasAgentGutter
                    ? "ml-[30px] self-start"
                    : "self-start"
              }`}
            >
              <Reply className="size-3 shrink-0" />
              <span className="shrink-0 font-medium">{replyPreview.senderLabel}</span>
              <span className="truncate">{replyPreview.content}</span>
            </div>
          )}
          <div
            className={`group-message-body flex w-full max-w-full gap-2 ${
              hasAttachmentStack ? "items-end" : "items-center"
            } ${from === "user" ? "justify-end" : "justify-start"}`}
          >
            {hasAgentGutter && (
              <div
                className="flex w-[22px] shrink-0 self-stretch items-end justify-center"
                data-message-agent-gutter=""
              >
                {showAgentAvatar && (
                  <TranscriptSenderAvatar
                    bot={senderBot}
                    name={senderName ?? senderBot?.name ?? t("Bot")}
                    onOpenChat={onOpenBotChat}
                    onOpenProfile={onOpenBotProfile}
                  />
                )}
              </div>
            )}
            <div
              className={`flex min-w-0 flex-1 ${from === "user" ? "justify-end" : "justify-start"}`}
            >
              <div
                data-role={from}
                data-group-position={groupPosition}
                className={cn(
                  "message-with-actions relative min-w-0",
                  isOutcomeCard ? "w-fit" : display.richMessage ? "w-full" : "w-fit",
                  isDraftCard
                    ? "max-w-[min(100%,560px,calc(100%-82px))]"
                    : display.richMessage && !isWidget && !isOutcomeCard
                      ? "max-w-[min(88%,520px,calc(100%-82px))]"
                      : "max-w-[min(88%,640px,calc(100%-82px))]"
                )}
              >
                {display.richMessage ? (
                  <Suspense fallback={<MessageResponse>{message.content}</MessageResponse>}>
                    <RichMessage bot={senderBot} message={message} />
                  </Suspense>
                ) : hasAttachmentStack ? (
                  <div
                    className={`flex max-w-full flex-col gap-1.5 ${
                      from === "user" ? "items-end" : "items-start"
                    }`}
                    data-message-bubble-id={message.id}
                  >
                    <MessageImageGallery images={images} onReply={canReply ? () => onReply(message) : undefined} />
                    {fileAttachments.length > 0 && (
                      <MessageRendererBoundary
                        content={t("Attachment previews unavailable.\n{files}", {
                          files: fileAttachments.map((file) => file.fileName).join("\n"),
                        })}
                      >
                        <Suspense
                          fallback={
                            <div
                              data-chat-layout-pending
                              className="h-[61px] w-[246px] max-w-full"
                            />
                          }
                        >
                          <MessageFileAttachments
                            attachments={fileAttachments}
                            onReply={canReply ? () => onReply(message) : undefined}
                          />
                        </Suspense>
                      </MessageRendererBoundary>
                    )}
                    {stagedFileAttachments.map((attachment) => (
                      <article
                        className="flex h-[52px] w-[246px] max-w-full items-center gap-2 rounded-[12px] border border-black/10 bg-background px-3 dark:border-white/15"
                        data-staged-attachment=""
                        key={attachment.stagingId}
                      >
                        <File className="size-[17px] shrink-0 text-foreground-secondary" />
                        <span className="min-w-0 flex-1 truncate text-[13px] font-medium">
                          {attachment.fileName}
                        </span>
                      </article>
                    ))}
                    {displayContent && (
                      <div className="message-caption relative max-w-full">
                        <MessageContent
                          className="max-w-full"
                          data-group-position={groupPosition}
                          from={from}
                        >
                          <MessageResponse>{displayContent}</MessageResponse>
                        </MessageContent>
                        {actions}
                      </div>
                    )}
                  </div>
                ) : (
                  <MessageContent
                    data-group-position={groupPosition}
                    data-message-bubble-id={message.id}
                    from={from}
                  >
                    <ResourceActivityProvider active={!streaming}>
                      <MessageResponse streaming={streaming}>{message.content}</MessageResponse>
                    </ResourceActivityProvider>
                  </MessageContent>
                )}
                {!streaming && !actionsBesideCaption && actions}
              </div>
            </div>
          </div>
          {message.sender === "agent" && externalDelivery ? (
            <ExternalDeliveryStatus state={externalDelivery} />
          ) : null}
          {message.sender === "user" && externalSource ? (
            <div className="mr-2.5 mt-0.5 self-end text-xs text-muted-foreground" data-external-source={externalSource}>
              {t("From {platform}", { platform: externalPlatformLabel(externalSource, t) })}
            </div>
          ) : null}
          {message.sender === "user" && messageMetadata(message).goalMode === true ? (
            <div className="mr-2.5 mt-0.5 flex items-center gap-1 self-end text-[11px] text-emerald-700 dark:text-emerald-300" data-goal-mode-message="">
              <Target aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.8} />
              <span>{t("Goal mode")}</span>
            </div>
          ) : null}
          {(reactionPills.length > 0 || userReactionSet.size > 0) && (
            <div
              className={`relative -mt-2 flex flex-row flex-wrap gap-1 ${
                from === "user"
                  ? "ml-auto mr-2.5 self-end justify-end"
                  : hasAgentGutter
                    ? "ml-[40px] self-start"
                    : "ml-2.5 self-start"
              }`}
            >
              {reactionPills.map(({ emoji, count }) => {
                const selected = userReactionSet.has(emoji);
                return (
                  <button
                    aria-label={
                      selected
                        ? t("Remove {emoji} reaction", { emoji })
                        : t("Add {emoji} reaction", { emoji })
                    }
                    aria-pressed={selected}
                    className={`inline-flex h-[22px] origin-center items-center gap-[3px] rounded-full border-0 py-0 pl-[7px] pr-2 text-xs leading-4 tabular-nums text-[#666] shadow-[0_0_0_2px_#fcfcfc] transition-[transform,background-color] duration-[120ms] active:scale-95 disabled:cursor-default dark:text-[rgba(240,240,240,0.74)] dark:shadow-[0_0_0_2px_#070707] ${
                      newReactionKeys.has(emoji) ? "reaction-pill-enter" : ""
                    } ${
                      selected
                        ? "bg-[#e5f0ff] hover:bg-[#d9eaff] dark:bg-[#1a2e55] dark:hover:bg-[#1e3b69]"
                        : "bg-[#f3f3f3] hover:bg-[#ececec] dark:bg-[#202020] dark:hover:bg-[#292929]"
                    }`}
                    disabled={!canInteract}
                    key={emoji}
                    onClick={() => onReact(message, emoji)}
                    type="button"
                  >
                    <span
                      aria-hidden="true"
                      className="reaction-emoji text-[14px] leading-none text-foreground"
                    >
                      {emoji}
                    </span>
                    {count > 1 && <span>{count}</span>}
                  </button>
                );
              })}
            </div>
          )}
          {threadReplyCount > 0 && (
            <button
              className={`mt-0.5 inline-flex h-7 items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground ${
                from === "user"
                  ? "self-end"
                  : hasAgentGutter
                    ? "ml-[30px] self-start"
                    : "self-start"
              }`}
              data-thread-summary-id={message.id}
              onClick={() => onOpenThread(message)}
              type="button"
            >
              <MessageCircle className="size-3.5" />
              {threadReplyCount === 1
                ? t("{count} reply", { count: threadReplyCount })
                : t("{count} replies", { count: threadReplyCount })}
            </button>
          )}
          {from === "user" && (
            <DeliveryFooter
              delivery={delivery}
              sendingSinceMs={sendingSinceMs}
              onCancel={onCancelSend}
              onDelete={onDeleteSend}
              onResend={onResendSend}
            />
          )}
        </Message>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-[246px]">
        {canInteract && (
          <>
            <div className="flex items-center gap-0.5 px-1 py-0.5">
              {QUICK_REACTIONS.map((emoji) => (
                <button
                  aria-label={t("React with {emoji}", { emoji })}
                  className={`flex size-[30px] items-center justify-center rounded-lg text-[20px] hover:bg-accent ${
                    userReactionSet.has(emoji) ? "bg-accent ring-1 ring-input" : ""
                  }`}
                  key={emoji}
                  onClick={() => {
                    onReact(message, emoji);
                  }}
                  type="button"
                >
                  {emoji}
                </button>
              ))}
              <ContextMenuSub>
                <ContextMenuSubTrigger
                  aria-label={t("Open emoji picker")}
                  className="size-[30px] justify-center gap-0 p-0"
                >
                  <MoreEmojiIcon />
                </ContextMenuSubTrigger>
                <ContextMenuSubContent className="w-[296px] p-0">
                  <EmojiPanel
                    onSelect={(emoji) => {
                      onReact(message, emoji);
                    }}
                    selectedEmojis={userReactionSet}
                  />
                </ContextMenuSubContent>
              </ContextMenuSub>
            </div>
            <ContextMenuSeparator className="my-0.5" />
          </>
        )}
        {canReply && (
          <ContextMenuItem onSelect={() => onReply(message)}>
            <Reply className="size-4" /> {t("Reply")}
          </ContextMenuItem>
        )}
        <ContextMenuItem onSelect={() => copyMessage(message)}>
          <Copy className="size-4" /> {t("Copy")}
        </ContextMenuItem>
        {from === "user" && (
          <ContextMenuItem onSelect={() => copyRequestId(message)}>
            <Copy className="size-4" /> {t("Copy request ID")}
          </ContextMenuItem>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
});

const BotThinkingSlot = memo(function BotThinkingSlot({
  bot,
  phase,
  activity = "Thinking",
  group = false,
  groupActivity,
  groupStart = false,
  imageWaiting = false,
}: {
  bot?: BotView;
  phase: ThinkingPhase;
  activity?: string;
  group?: boolean;
  groupActivity?: GroupActivity;
  groupStart?: boolean;
  imageWaiting?: boolean;
}) {
  const { t } = useI18n();
  const name = bot?.name ?? t("Bot");
  const mounted = phase !== "hidden";
  return (
    <div
      aria-hidden={!mounted}
      className={cn(
        "flex shrink-0",
        imageWaiting ? "flex-col" : "h-9 items-center",
        groupStart && "mt-3"
      )}
      data-active={phase === "visible" || undefined}
      data-bot-thinking-slot=""
      data-phase={phase}
      data-timeline-entry="thinking"
    >
      {mounted ? (
        <div
          aria-label={group ? t(activity) : `${name}: ${t(activity)}`}
          aria-hidden={phase === "exiting" || undefined}
          className={cn(
            "bot-thinking-content flex min-w-0 items-center gap-2",
            imageWaiting && "h-9",
            group && "group-activity-content"
          )}
          data-bot-thinking=""
          data-exiting={phase === "exiting" || undefined}
          role="status"
        >
          {groupActivity ? (
            <GroupActivityContent activity={groupActivity} />
          ) : (
            <>
              <BotAvatar bot={bot} size="sm" mode="thinking" />
              <ThinkingCaption text={t(activity)} group={group} />
            </>
          )}
        </div>
      ) : null}
      {mounted && imageWaiting && <ImageGenerationCanvas />}
    </div>
  );
});

const A2AActivityRow = memo(function A2AActivityRow({
  count,
  direction,
  onOpen,
  peer,
  peerName,
}: {
  count: number;
  direction?: "incoming" | "outgoing";
  onOpen?: (trigger: HTMLButtonElement) => void;
  peer?: BotView;
  peerName: string;
}) {
  const { t } = useI18n();
  const name = peer?.name ?? peerName;
  const peerContent = (
    <>
      <BotAvatar bot={peer} size="activity" />
      <span className="truncate">{name}</span>
    </>
  );
  return (
    <div
      className="mx-auto mt-2 flex h-6 items-center gap-1.5 px-2 text-xs text-muted-foreground dark:text-[#9a9a9a]"
      data-a2a-activity=""
    >
      <span className="leading-5">
        {count === 1 && direction
          ? direction === "incoming"
            ? t("Message from")
            : t("Messaged")
          : count === 1
            ? t("{count} message with", { count })
            : t("{count} messages with", { count })}
      </span>
      {onOpen ? (
        <button
          aria-label={t("Open A2A exchange with {name}", { name })}
          className="inline-flex h-6 max-w-[min(320px,55vw)] items-center gap-1 rounded-full bg-transparent pl-1 pr-2 leading-5 text-inherit transition-colors hover:bg-[#efefef] focus-visible:bg-[#efefef] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30 dark:hover:bg-[#1b1b1b] dark:focus-visible:bg-[#1b1b1b]"
          data-a2a-peer-pill=""
          onClick={(event) => onOpen(event.currentTarget)}
          type="button"
        >
          {peerContent}
        </button>
      ) : (
        <span
          className="inline-flex h-6 max-w-[min(320px,55vw)] items-center gap-1 rounded-full bg-transparent pl-1 pr-2 leading-5"
          data-a2a-peer-pill=""
        >
          {peerContent}
        </span>
      )}
    </div>
  );
});

const VoiceConversationCard = memo(function VoiceConversationCard({
  botName,
  messages,
}: {
  botName: string;
  messages: ChannelMessageView[];
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const first = messages[0];
  const last = messages[messages.length - 1];
  const preview = messages.find((message) => message.sender === "user")?.content.trim() ?? "";
  const minutes =
    first && last
      ? Math.max(
          1,
          Math.round(
            (new Date(last.createdAt).getTime() - new Date(first.createdAt).getTime()) / 60_000
          )
        )
      : 1;
  return (
    <div className="mx-auto my-1 w-full max-w-[640px] px-1" data-voice-conversation="">
      <button
        aria-expanded={open}
        className="flex w-full items-center gap-2 rounded-xl border border-border bg-muted/40 px-3 py-2 text-left text-sm text-muted-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
        onClick={() => setOpen((value) => !value)}
        type="button"
      >
        <Mic aria-hidden className="size-4 shrink-0" />
        <span className="shrink-0">
          {messages.length === 1
            ? t("Voice conversation · {count} message · {minutes} min", {
                count: messages.length,
                minutes,
              })
            : t("Voice conversation · {count} messages · {minutes} min", {
                count: messages.length,
                minutes,
              })}
        </span>
        <span
          className="min-w-0 flex-1 truncate text-right text-xs italic text-muted-foreground/70"
          data-voice-preview=""
          title={open ? undefined : preview}
        >
          {open ? "" : preview}
        </span>
        <ChevronDown
          aria-hidden
          className={cn("size-4 shrink-0 transition-transform", open && "rotate-180")}
        />
      </button>
      {open && (
        <ol
          className="mt-1 space-y-1.5 rounded-xl border border-border px-3 py-2 text-sm"
          data-voice-transcript=""
        >
          {messages.map((message) => (
            <li key={message.id}>
              <span className="mr-2 text-xs text-muted-foreground">
                {message.sender === "user" ? t("You") : botName}
              </span>
              <span className="whitespace-pre-wrap break-words">{message.content}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
});


export const ChatPane = memo(function ChatPane({
  composerFocusRequest,
  goalModeRequest,
  onGoalModeRequestApplied,
  incomingDraft,
  onDraftApplied,
  active = true,
  goalsEnabled = false,
  agentNameById,
  channel,
  capabilities,
  selectedBot,
  messages: loadedMessages,
  runs,
  subagents,
  itemsByRun,
  botById,
  activeRun,
  runtime,
  mutate,
  threadContextMessageIds,
  searchContextMessageIds,
  activityTruncated = false,
  threadContextTruncated = false,
  focusMessage,
  historyGeneration = 0,
  initialHistoryPending = false,
  transcriptBehind = false,
  historyMode = "latest",
  hasOlder,
  hasNewer,
  hasNewerGap = false,
  loadingOlder,
  loadingNewer,
  onLoadOlder,
  onLoadNewer,
  onReactMessage,
  onScrollToNewest,
  onViewportAtBottomChange,
  onViewportMessagesChange,
  onCloseViewOnly,
  onOpenA2A,
  onOpenRoutine,
  onOpenBotChat,
  onOpenBotProfile,
}: ChatPaneProps) {
  const { t } = useI18n();
  const [identityChange, setIdentityChange] = useState<ChannelIdentityChangedEvent | null>(null);
  useEffect(() => { if (!active) setIdentityChange(null); }, [active]);
  const now = useDayClock(active);
  // Until the first history page arrives the loading orb covers the transcript.
  // Rows measured then (a bootstrap preview) would keep stale heights and jump
  // the transcript once the real page renders around them.
  const messages = initialHistoryPending ? EMPTY_PANE_MESSAGES : loadedMessages;
  const preview = useReplyPreview(
    active && channel.kind === "bot_dm" && historyMode === "latest" && !hasNewerGap ? channel.id : null
  );
  const visiblePreview = preview && !initialHistoryPending && !messages.some(message =>
    message.sourceRunId === preview.runId && message.clientId === preview.clientId
  ) ? preview : null;
  const lastPreviewKey = useRef<string | null>(null);
  if (visiblePreview) lastPreviewKey.current = streamedReplyKey(visiblePreview.runId, visiblePreview.clientId);
  // Keep the arrival boundary for this visit even after the read receipt is
  // acknowledged. Warm, inactive panes capture a fresh boundary on re-entry.
  const unreadVisit = useRef<{ channelId: string; active: boolean; through: string | null }>({
    channelId: channel.id,
    active: false,
    through: null,
  });
  if (unreadVisit.current.channelId !== channel.id || (active && !unreadVisit.current.active)) {
    unreadVisit.current = {
      channelId: channel.id,
      active,
      through:
        (channel.unreadCount ?? 0) > 0
          ? (channel.notificationState?.lastReadSequence ?? null)
          : null,
    };
  } else unreadVisit.current.active = active;
  const [replyTarget, setReplyTarget] = useState<{
    channelId: string;
    message: ChannelMessageView;
  } | null>(null);
  const [goalModeChannelId, setGoalModeChannelId] = useState<string | null>(null);
  const goalModeAvailable = goalsEnabled && channel.kind === "bot_dm" && selectedBot?.status === "active";
  const goalMode = goalModeAvailable && goalModeChannelId === channel.id;
  const setGoalMode = useCallback(
    (enabled: boolean) => {
      setGoalModeChannelId(enabled ? channel.id : null);
    },
    [channel.id]
  );
  const lastAppliedGoalModeRequest = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (
      goalModeRequest === undefined ||
      goalModeRequest === lastAppliedGoalModeRequest.current
    ) {
      return;
    }
    lastAppliedGoalModeRequest.current = goalModeRequest;
    if (goalModeAvailable) {
      setGoalModeChannelId(channel.id);
      setReplyTarget((current) => {
        if (current?.channelId !== channel.id) return current;
        return messageMetadata(current.message).type === "outcome-card" ? null : current;
      });
    }
    onGoalModeRequestApplied?.();
  }, [channel.id, goalModeAvailable, goalModeRequest, onGoalModeRequestApplied]);
  const [pendingAttachmentCount, setPendingAttachmentCount] = useState(0);
  const [composerExpanded, setComposerExpanded] = useState(false);
  const fileDropTargetRef = useRef<HTMLDivElement>(null);
  const [sendController] = useState(desktopDurableSendController);
  const durableSends = useSyncExternalStore(
    sendController.subscribe,
    sendController.getSnapshot,
    sendController.getSnapshot
  );
  const durableRecoveries = useSyncExternalStore(
    sendController.subscribe,
    sendController.getRecoverySnapshot,
    sendController.getRecoverySnapshot
  );
  const [composerRecovery, setComposerRecovery] = useState<{
    id: string;
    payload: DurableSendPayload;
    message?: string;
    durable?: boolean;
  } | null>(null);
  const [threadState, setThreadState] = useState<{
    open: boolean;
    pin: ThreadTrayPin;
  } | null>(null);
  const threadCloseTimer = useRef<number | null>(null);
  const knownMessageIds = useRef<Set<string> | null>(null);
  // Virtualization and chat switches remount rows. An arrival belongs to the
  // stable delivery key, rather than to each mounted instance of that row.
  const consumedEntrances = useRef(new Set<string>());
  const consumeEntrance = useCallback((key: string) => {
    consumedEntrances.current.add(key);
  }, []);
  const knownMessageChannelId = useRef(channel.id);
  const knownMessageHistoryMode = useRef(historyMode);
  const knownLatestMessageId = useRef<string | null>(null);
  const enteringMessageIds = useMemo(() => {
    const known = knownMessageChannelId.current === channel.id ? knownMessageIds.current : null;
    const latestMessageId = messages.at(-1)?.id ?? null;
    // Arrivals nobody watched land without an entrance. An inactive pane has no
    // rows to consume one, so it would replay on switching back; a hidden
    // window pauses animations, so rows would sit invisible until it is shown.
    if (
      !active ||
      !isWindowVisible() ||
      !known ||
      historyMode !== "latest" ||
      knownMessageHistoryMode.current !== "latest" ||
      knownLatestMessageId.current === latestMessageId
    ) {
      return new Set<string>();
    }
    return new Set(
      messages.filter((message) => !known.has(message.id)).map((message) => message.id)
    );
  }, [active, channel.id, historyMode, messages]);
  useEffect(() => {
    knownMessageChannelId.current = channel.id;
    knownMessageHistoryMode.current = historyMode;
    knownLatestMessageId.current = messages.at(-1)?.id ?? null;
    knownMessageIds.current = new Set(messages.map((message) => message.id));
  }, [channel.id, historyMode, messages]);
  useEffect(() => {
    void sendController.reconcile(messages);
  }, [messages, sendController]);
  const channelSends = useMemo(
    () => durableSends.filter((record) => record.target.channelId === channel.id),
    [channel.id, durableSends]
  );
  const channelRecoveries = useMemo(
    () => durableRecoveries.filter((record) => record.target.channelId === channel.id),
    [channel.id, durableRecoveries]
  );
  const outgoingKeyAliases = useRef(new Map<string, string>());
  const visibleMessages = useMemo(
    () =>
      projectOutgoingMessages(messages, channelSends).map((entry) => ({
        ...entry,
        // A safe retry gets a new backend nonce but keeps the original bubble.
        // Remember the accepted nonce too, so retiring the journal cannot remount it.
        renderKey: retainOutgoingMessageKey(entry, outgoingKeyAliases.current),
        animateEntrance: entry.delivery !== null || enteringMessageIds.has(entry.message.id),
      })),
    [channelSends, enteringMessageIds, messages]
  );
  const messagesById = useMemo(
    () => new Map(visibleMessages.map(({ message }) => [message.id, message] as const)),
    [visibleMessages]
  );
  useEffect(() => {
    setReplyTarget((current) => {
      if (!current || current.channelId !== channel.id) return current;
      const authoritative = messagesById.get(current.message.id);
      return authoritative && authoritative !== current.message
        ? { ...current, message: authoritative }
        : current;
    });
  }, [channel.id, messagesById]);
  useEffect(() => {
    if (composerRecovery) return;
    const recovery = channelRecoveries.find((record) => record.payload.isFork !== true);
    if (!recovery) return;
    if (recovery.payload.replyToMessageId && messagesById.has(recovery.payload.replyToMessageId)) {
      setReplyTarget({
        channelId: channel.id,
        message: messagesById.get(recovery.payload.replyToMessageId) as ChannelMessageView,
      });
    }
    setComposerRecovery({
      id: recovery.nonce,
      payload: recovery.payload,
      message: recovery.failure?.message,
      durable: true,
    });
  }, [channel.id, channelRecoveries, composerRecovery, messagesById]);
  const threads = useMemo(
    () => deriveThreads(visibleMessages.map(({ message }) => message)),
    [visibleMessages]
  );
  const focusedThreadRootId = useMemo(() => {
    if (!focusMessage) return null;
    const target = messagesById.get(focusMessage.messageId);
    if (!target || !isBranchedMessage(target)) return null;
    for (const [rootId, thread] of threads) {
      if (thread.replies.some((reply) => reply.id === target.id)) return rootId;
    }
    return null;
  }, [focusMessage, messagesById, threads]);
  const openedThreadFocus = useRef<{ messageId: string; nonce: number } | null>(null);
  useLayoutEffect(() => {
    const nonce = focusMessage?.nonce;
    // Open once per focus request (search result or alert click): a thread the
    // user closed must stay closed when later messages arrive.
    if (!focusedThreadRootId || nonce === undefined || !focusMessage) return;
    if (
      openedThreadFocus.current?.nonce === nonce &&
      openedThreadFocus.current.messageId === focusMessage.messageId
    )
      return;
    if (threadCloseTimer.current) window.clearTimeout(threadCloseTimer.current);
    const root = messagesById.get(focusedThreadRootId);
    if (!root) return;
    openedThreadFocus.current = { messageId: focusMessage.messageId, nonce };
    setThreadState({
      open: true,
      pin: mergeThreadTrayPin({
        replies: threads.get(focusedThreadRootId)?.replies ?? [],
        focusMessageId: focusMessage?.messageId,
        root,
        truncated: threadContextTruncated,
      }),
    });
  }, [
    focusMessage?.messageId,
    focusMessage?.nonce,
    focusedThreadRootId,
    messagesById,
    threadContextTruncated,
    threads,
  ]);

  useEffect(() => {
    setThreadState((current) => {
      if (!current) return current;
      const rootId = current.pin.root.id;
      const root = messagesById.get(rootId);
      const liveThread = threads.get(rootId);
      if (!root && !liveThread) return current;
      return {
        ...current,
        pin: mergeThreadTrayPin({
          previous: current.pin,
          focusMessageId: focusedThreadRootId === rootId ? focusMessage?.messageId : null,
          replies: liveThread?.replies ?? [],
          root: root ?? current.pin.root,
          truncated: threadContextTruncated,
        }),
      };
    });
  }, [focusMessage?.messageId, focusedThreadRootId, messagesById, threadContextTruncated, threads]);
  const mainMessageRecords = useMemo(
    () =>
      visibleMessages.filter(({ message }) => {
        if (isBranchedMessage(message)) {
          return !focusMessage?.branchOnly && message.id === focusMessage?.messageId && !focusedThreadRootId;
        }
        return !threadContextMessageIds?.has(message.id) || threads.has(message.id);
      }),
    [
      focusMessage?.branchOnly,
      focusMessage?.messageId,
      focusedThreadRootId,
      threadContextMessageIds,
      threads,
      visibleMessages,
    ]
  );
  const mainMessages = useMemo(
    () => mainMessageRecords.map(({ message }) => message),
    [mainMessageRecords]
  );
  const sendProgress = useMemo(
    () =>
      sendProgressOwner(mainMessageRecords.flatMap(({ delivery }) => (delivery ? [delivery] : []))),
    [mainMessageRecords]
  );
  const visibleContextMessageIds = useMemo(() => {
    const ids = new Set(searchContextMessageIds ?? []);
    for (const message of mainMessages) {
      if (threadContextMessageIds?.has(message.id)) ids.add(message.id);
    }
    return ids;
  }, [mainMessages, searchContextMessageIds, threadContextMessageIds]);
  const mainMessageIndexById = useMemo(
    () => new Map(mainMessages.map((message, index) => [message.id, index] as const)),
    [mainMessages]
  );
  const timeline = useMemo(() => {
    const ordered: MessageTimelineEntry[] = mainMessageRecords.map(
      ({ animateEntrance, delivery, message, pending, renderKey }): MessageTimelineEntry => ({
        type: "message" as const,
        id: channel.kind === "bot_dm" && message.sender === "agent" &&
          message.sourceRunId && message.clientId?.startsWith("tool:")
          ? streamedReplyKey(message.sourceRunId, message.clientId)
          : renderKey,
        createdAt: message.createdAt,
        message,
        animateEntrance,
        pending,
        delivery,
      })
    );
    const collapsed =
      channel.kind === "bot_dm" ? collapseA2ATimeline(ordered, (entry) => entry.message) : ordered;
    // Only plain message entries are ever wrapped, so the folded entries keep their message shape.
    const withVoice: Array<
      | MessageTimelineEntry
      | A2AActivityEntry<MessageTimelineEntry>
      | VoiceConversationEntry<MessageTimelineEntry>
    > =
      channel.kind === "bot_dm"
        ? (collapseVoiceTimeline(collapsed, (entry) =>
            entry.type === "message" ? entry.message : null
          ) as Array<
            | MessageTimelineEntry
            | A2AActivityEntry<MessageTimelineEntry>
            | VoiceConversationEntry<MessageTimelineEntry>
          >)
        : collapsed;
    const messageTimeline = addContextGaps(withVoice, (entry) =>
      entry.type === "message"
        ? visibleContextMessageIds.has(entry.message.id)
        : entry.entries.some((candidate) => visibleContextMessageIds.has(candidate.message.id))
    );
    return messageTimeline.sort(
      (left, right) => new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime()
    );
  }, [channel.kind, mainMessageRecords, visibleContextMessageIds]);
  const replyingTo = replyTarget?.channelId === channel.id ? replyTarget.message : null;
  const replyMetadata = replyingTo ? messageMetadata(replyingTo) : null;
  const goalReplyId = goalsEnabled && channel.kind === "bot_dm" && replyMetadata?.type === "outcome-card"
    ? parseOutcomeChatCard(replyMetadata.outcomeCard)?.outcomeId
    : undefined;
  const goalReplyRequests = useRef(new OutcomeRequestIds());
  const replyToMessage = useCallback(
    (message: ChannelMessageView) => {
      setReplyTarget({ channelId: channel.id, message });
    },
    [channel.id]
  );
  const openThread = useCallback(
    (message: ChannelMessageView) => {
      if (threadCloseTimer.current) window.clearTimeout(threadCloseTimer.current);
      setThreadState({
        open: true,
        pin: mergeThreadTrayPin({
          replies: threads.get(message.id)?.replies ?? [],
          root: message,
          truncated: threadContextTruncated,
        }),
      });
    },
    [threadContextTruncated, threads]
  );
  const closeThread = useCallback(() => {
    setThreadState((current) => (current ? { ...current, open: false } : null));
    if (threadCloseTimer.current) window.clearTimeout(threadCloseTimer.current);
    threadCloseTimer.current = window.setTimeout(() => setThreadState(null), 300);
  }, []);
  useEffect(
    () => () => {
      if (threadCloseTimer.current) window.clearTimeout(threadCloseTimer.current);
    },
    []
  );
  const reactToMessage = useCallback(
    (message: ChannelMessageView, emoji: string) => {
      if (!onReactMessage) return;
      void onReactMessage(message.id, emoji).catch(() => undefined);
    },
    [onReactMessage]
  );
  const pluginMentions = usePluginMentions(selectedBot?.id ?? channel.members[0]?.botId, active);
  const threadMentionOptions = useMemo<MentionOption[]>(() => {
    const bots =
      channel.kind === "group"
        ? channel.members.flatMap((member) => {
            const bot = botById.get(member.botId);
            return bot ? [bot] : [];
          })
        : [...botById.values()].filter(
            (bot) => bot.status === "active" && bot.id !== selectedBot?.id
          );
    return [
      ...pluginMentions,
      ...(channel.kind === "group" && channel.members.length >= 2
        ? [
            {
              id: "__everyone__",
              label: "everyone",
              handle: "everyone",
            },
          ]
        : []),
      ...bots.map((bot) => ({
        id: bot.id,
        label: bot.name,
        handle: mentionHandleFor(bot.name),
        color: bot.color,
        icon: bot.icon,
        hasAvatar: bot.hasAvatar,
        updatedAt: bot.updatedAt,
      })),
    ];
  }, [botById, channel.kind, channel.members, selectedBot?.id, pluginMentions]);
  const mentionOptions = useMemo<MentionOption[]>(() => {
    if (!goalModeAvailable) return threadMentionOptions;
    return [
      {
        id: GOAL_MODE_OPTION_ID,
        label: t("Goal mode"),
        handle: "goal-mode",
        trigger: "/",
        kind: "mode",
      },
      ...threadMentionOptions,
    ];
  }, [goalModeAvailable, t, threadMentionOptions]);
  const enqueueDurableSend = useCallback(
    (
      content: string,
      attachments: AssetRef[],
      replyToMessageId?: string,
      options?: {
        richText?: string;
        isFork?: boolean;
        goalMode?: boolean;
        stagedAttachments?: DurableSendPayload["stagedAttachments"];
      }
    ) =>
      sendController.enqueue({
        target: {
          channelId: channel.id,
          conversationId:
            channel.kind === "bot_dm" && selectedBot ? selectedBot.conversationId : null,
        },
        payload: {
          content,
          attachments,
          ...(options?.stagedAttachments?.length
            ? { stagedAttachments: options.stagedAttachments }
            : {}),
          ...(replyToMessageId ? { replyToMessageId } : {}),
          ...(options?.richText ? { richText: options.richText } : {}),
          ...(options?.isFork !== undefined ? { isFork: options.isFork } : {}),
          ...(options?.goalMode !== undefined ? { goalMode: options.goalMode } : {}),
        },
      }),
    [channel.id, channel.kind, selectedBot, sendController]
  );
  const conversationRef = useRef<StickToBottomContext>(null);
  // Sending always reveals the sent message, from any reading position. In the
  // latest window the glide starts before the optimistic row renders, so that
  // row is animated into view instead of snapped to by bottom-follow.
  const revealSentMessage = useCallback(() => {
    const loadingLatest = Promise.resolve(onScrollToNewest?.());
    const glide = () => {
      const conversation = conversationRef.current;
      if (conversation)
        void glideConversationToBottom(conversation, { awaitGrowth: 1_000, durationMs: 350 });
    };
    if (historyMode === "latest" && !hasNewerGap) {
      glide();
      loadingLatest.catch(() => undefined);
      return;
    }
    loadingLatest
      .then(() => new Promise((resolve) => window.requestAnimationFrame(resolve)))
      .then(glide, () => undefined);
  }, [hasNewerGap, historyMode, onScrollToNewest]);
  const submit = useCallback(
    (
      content: string,
      attachments: AssetRef[],
      options?: {
        richText?: string;
        stagedAttachments?: DurableSendPayload["stagedAttachments"];
      }
    ) => {
      if (goalReplyId && api.outcomes.sendThreadMessage && !goalMode) {
        if (attachments.length || options?.stagedAttachments?.length)
          return Promise.reject(new Error(t("Send a text-only reply to the goal planner.")));
        const requestKey = `chat-planner:${goalReplyId}`;
        return api.outcomes.sendThreadMessage(goalReplyId, {
          text: content, clientRequestId: goalReplyRequests.current.for(requestKey, { text: content }),
        }).then(() => {
          goalReplyRequests.current.complete(requestKey);
          toast.success(t("Sent to the goal planner"));
        });
      }
      const sentGoalMode = goalMode;
      const sent = enqueueDurableSend(content, attachments, replyingTo?.id, {
        ...options,
        ...(sentGoalMode ? { goalMode: true } : {}),
      });
      if (sentGoalMode) {
        setGoalMode(false);
        void sent.catch(() => setGoalMode(true));
      }
      revealSentMessage();
      return sent;
    },
    [enqueueDurableSend, goalMode, goalReplyId, replyingTo?.id, revealSentMessage, setGoalMode, t]
  );
  const resendDurableSend = useCallback(
    async (nonce: string) => {
      await sendController.resendFailed(nonce);
    },
    [sendController]
  );
  const deleteDurableSend = useCallback(
    async (nonce: string) => {
      await sendController.deleteFailed(nonce);
    },
    [sendController]
  );
  const cancelDurableSend = useCallback(
    async (nonce: string) => {
      const payload = await sendController.cancelQueued(nonce);
      if (!payload) return;
      if (payload.replyToMessageId && messagesById.has(payload.replyToMessageId)) {
        setReplyTarget({
          channelId: channel.id,
          message: messagesById.get(payload.replyToMessageId) as ChannelMessageView,
        });
      }
      setComposerRecovery({ id: `${nonce}:${Date.now()}`, payload });
    },
    [channel.id, messagesById, sendController]
  );
  const botCanQueue = selectedBot && ["provisioning", "active"].includes(selectedBot.status);
  const pausedVerificationRun = useMemo(
    () =>
      findPausedVerificationRun(
        activeRun as PausedVerificationRunCandidate | undefined,
        runs as readonly PausedVerificationRunCandidate[],
        channel.id
      ),
    [activeRun, channel.id, runs]
  );
  const pausedVerificationSummaries = useMemo(
    () =>
      pausedVerificationRun
        ? extractRunSideEffectSummaries(pausedVerificationRun.pauseSummary)
        : [],
    [pausedVerificationRun]
  );
  const pausedVerificationClient = useMemo(
    () => ({
      resolvePausedRunVerification: (
        runId: string,
        decision: Parameters<typeof api.resolvePausedRunVerification>[1],
        options?: Parameters<typeof api.resolvePausedRunVerification>[2]
      ) => mutate(() => api.resolvePausedRunVerification(runId, decision, options)),
    }),
    [mutate]
  );
  const onboardingInProgress = Boolean(
    selectedBot && ["pending", "queued", "running"].includes(selectedBot.onboardingStatus)
  );
  const canSend =
    channel.kind !== "agent_dm" &&
    (channel.kind === "bot_dm" ? Boolean(botCanQueue) : runtime.inference === "ready");
  const committedGroupRuns = useRef(new Set<string>());
  const groupActivity = useMemo(() => {
    if (channel.kind !== "group") return undefined;
    const activeRuns = runs.filter(
      (run) => run.channelId === channel.id && ["queued", "running"].includes(run.status)
    );
    const retained = new Set<string>();
    for (const run of activeRuns) {
      if (
        committedGroupRuns.current.has(run.id) ||
        (itemsByRun.get(run.id) ?? []).some((item) =>
          ["tool", "command", "file_change"].includes(item.kind)
        )
      )
        retained.add(run.id);
    }
    committedGroupRuns.current = retained;
    return groupChatActivity(activeRuns, botById, itemsByRun, retained);
  }, [botById, channel.id, channel.kind, itemsByRun, runs]);
  // Stop-after-send. A direct chat stops its active run; a group offers
  // stopping the current bot only or the whole round. The stopping state
  // lasts until the targeted runs leave
  // the snapshot, the request fails, or it takes implausibly long, so the
  // button can never wedge disabled. It is keyed by channel: switching
  // chats mid-stop neither overwrites nor clears another channel's stop.
  const channelActiveIds = useMemo(
    () => channelActiveRunIds(runs, channel.id),
    [channel.id, runs]
  );
  const channelActiveIdSet = useMemo(() => new Set(channelActiveIds), [channelActiveIds]);
  // Only running members settle a whole-round stop: queued work behind the
  // round is preserved by the server and must not wedge "Stopping…".
  const channelRunningIds = useMemo(
    () => channelRunningRunIds(runs, channel.id),
    [channel.id, runs]
  );
  const stopTarget = stopTargetFor({
    channelKind: channel.kind,
    channelId: channel.id,
    // Not the snapshot's activeRun: a routine run must never become the
    // stop target ahead of the reply the user is watching.
    activeRunId: selectStoppableRun(runs, channel.id)?.id,
    // Only a round with a running member can be stopped; a queued-only
    // round (for example a waiting routine) offers no stop.
    groupRunning: channel.kind === "group" && groupRoundStoppable(runs, channel.id),
    groupActiveRunIds: channelActiveIds,
    groupRunningRunIds: channelRunningIds,
  });
  const [stopping, setStopping] = useState<StoppingByChannel>(new Map());
  const stoppingHere = stopping.get(channel.id);
  useEffect(() => {
    if (stoppingHere && stopSettled(stoppingHere, channelActiveIdSet))
      setStopping((current) => withoutStopping(current, channel.id));
  }, [channel.id, channelActiveIdSet, stoppingHere]);
  useEffect(() => {
    if (!stoppingHere) return;
    const timer = window.setTimeout(() => {
      setStopping((current) =>
        current.get(channel.id) === stoppingHere
          ? withoutStopping(current, channel.id)
          : current
      );
      toast.warning(t("Stopping is taking longer than expected. You can try again."));
    }, 30_000);
    return () => window.clearTimeout(timer);
  }, [channel.id, stoppingHere, t]);
  // Local "Stopped by you" traces, keyed by channel. The derived traces
  // come from this channel's recent finished runs once its channel state
  // has loaded; until then (cold start, state not yet read) a stop made
  // here is remembered in memory so the trace shows immediately. The local
  // copy is session-only: unmounting the pane loses it, and the derived
  // trace takes over on the next load.
  const [localStoppedTraces, setLocalStoppedTraces] = useState<
    ReadonlyMap<string, StoppedTrace[]>
  >(new Map());
  const stoppedTraces = useMemo(
    () =>
      mergeStoppedTraces(
        [
          ...stoppedTracesFromRuns(runs, channel.id),
          ...(localStoppedTraces.get(channel.id) ?? []),
        ],
        mainMessages.map((message) => message.createdAt)
      ),
    [channel.id, localStoppedTraces, mainMessages, runs]
  );
  const stopGenerating = useCallback(
    (target = stopTarget) => {
      if (!target || stoppingHere) return;
      const runIds = target.kind === "run" ? [target.runId] : [...target.targetedRunIds];
      setStopping((current) => withStopping(current, channel.id, runIds));
      void performStop(target, api)
      .then((outcome) => {
        // Only a stop the server confirms leaves a trace: a stale round,
        // an empty group stop, or a run that finished on its own in the
        // race was not stopped by the user.
        if (stopLeavesTrace(target, outcome)) {
          const trace: StoppedTrace = {
            id: `stopped:local:${channel.id}:${Date.now()}`,
            createdAt: new Date().toISOString(),
          };
          setLocalStoppedTraces((current) => {
            const next = new Map(current);
            next.set(channel.id, [...(next.get(channel.id) ?? []), trace]);
            return next;
          });
        } else {
          // Nothing was stopped on the user's behalf (the round had
          // already ended or been replaced): silently re-enable the
          // button so a fresh stop can target whatever is running now.
          setStopping((current) => withoutStopping(current, channel.id));
        }
        if (outcome.backgroundWorkPending)
          toast.warning(t("Background tasks may still be running."));
      })
        .catch(() => {
          // Never claim it stopped: re-enable the button and say so.
          setStopping((current) => withoutStopping(current, channel.id));
          toast.error(t("Couldn’t stop. Try again."));
        });
    },
    [channel.id, stopTarget, stoppingHere, t]
  );
  // Group stop choices, resolved from the runs visible when the option is
  // picked: "current" cancels only the member generating now (the queue
  // behind it relays on), "all" ends the whole round. A current-bot pick
  // after that member already finished resolves to nothing instead of
  // escalating to a whole-round stop the user did not choose.
  const stopGroupChoice = useCallback(
    (choice: "current" | "all") => {
      const target = groupStopTargetFor({
        choice,
        channelId: channel.id,
        currentRunId: selectCurrentGroupRun(runs, channel.id)?.id,
        groupActiveRunIds: channelActiveIds,
        groupRunningRunIds: channelRunningIds,
      });
      if (target) stopGenerating(target);
    },
    [channel.id, channelActiveIds, channelRunningIds, runs, stopGenerating]
  );
  const lastImageRun = useRef<string | null>(null);
  const imageActivity = (() => {
    for (const run of runs) {
      if (run.channelId !== channel.id) continue;
      if (run.status !== "running" &&
        !(run.status === "completed" && transcriptBehind && lastImageRun.current === run.id)) continue;
      const items = itemsByRun.get(run.id);
      if (!items?.length) continue;
      const delivered = new Set(mainMessages.flatMap((message) =>
        message.sender === "agent" && message.sourceRunId === run.id
          ? messageAssets(message).filter((asset) => asset.kind === "image").map((asset) => asset.fileName)
          : []
      ));
      const status = pendingImageGeneration(items, delivered);
      if (status) return { runId: run.id, botId: run.botId, status };
    }
    return null;
  })();
  lastImageRun.current = imageActivity?.runId ?? null;
  const imageStatus = imageActivity?.status;
  const hasBackgroundTask = useMemo(
    () =>
      channel.kind === "bot_dm" &&
      subagents.some(
        (task) =>
          task.parentChannelId === channel.id &&
          task.parentBotId === selectedBot?.id &&
          EXECUTING_ASYNC_TASK_STATUSES.has(task.status)
      ),
    [channel.id, channel.kind, selectedBot?.id, subagents]
  );
  const latestMessage = mainMessages.at(-1);
  const latestMessageWasStreamed = Boolean(
    latestMessage?.sourceRunId && latestMessage.clientId &&
    lastPreviewKey.current === streamedReplyKey(latestMessage.sourceRunId, latestMessage.clientId)
  );
  const finishingStream = latestMessageWasStreamed && activeRun &&
    latestMessage?.sourceRunId === activeRun.id && messageMetadata(latestMessage).end_turn === true;
  const suppressThinking = !imageStatus && (Boolean(visiblePreview) || finishingStream);
  const wantsThinkingIndicator = Boolean(imageStatus) || (groupActivity
    ? groupActivity.workers.length + groupActivity.readers.length > 0
    : Boolean(
        (activeRun || hasBackgroundTask) && !(visibleMessages.length === 0 && onboardingInProgress)
      ));
  // A run usually starts from a message this transcript has not received yet.
  // Appearing first, the indicator would then be pushed down by that message.
  // Only its appearance waits; an indicator already showing stays put.
  const thinkingShownRef = useRef(false);
  const showThinkingIndicator =
    !suppressThinking && wantsThinkingIndicator && (!transcriptBehind || thinkingShownRef.current);
  const thinkingPhase = useThinkingPresence(
    showThinkingIndicator,
    channel.kind === "group" ? 160 : THINKING_EXIT_MS,
    suppressThinking
  );
  useEffect(() => {
    thinkingShownRef.current = thinkingPhase !== "hidden";
  }, [thinkingPhase]);
  const thinkingText = useMemo(() => {
    if (imageStatus === "generating") return t("Generating a photo");
    if (imageStatus === "delivering") return t("Preparing the image");
    if (groupActivity) return groupActivity.text;
    if (hasBackgroundTask && !activeRun) return t("Working in the background");
    return t(thinkingActivity(activeRun ? itemsByRun.get(activeRun.id) : undefined));
  }, [activeRun, imageStatus, groupActivity, hasBackgroundTask, itemsByRun, t]);
  const unreadMessageId = firstUnreadMessageId(mainMessages, unreadVisit.current.through);
  const lastThinkingText = useRef({ channelId: channel.id, text: thinkingText });
  if (showThinkingIndicator || lastThinkingText.current.channelId !== channel.id) {
    lastThinkingText.current = { channelId: channel.id, text: thinkingText };
  }
  const thinkingMounted = thinkingPhase !== "hidden";
  // Keep the thinking row's space when it exits. Removing that space in a
  // bottom-locked transcript makes the newly arrived reply jump a second time.
  const restingThinkingSpace =
    !thinkingMounted && timeline.length > 0 && channel.kind !== "agent_dm"
      ? channel.kind === "group" && mainMessages.at(-1)?.sender !== "agent"
        ? 52
        : 40
      : 0;
  const renderedTimeline = useMemo(() => {
    let transcriptTimeline = timeline;
    if (visiblePreview) {
      const id = streamedReplyKey(visiblePreview.runId, visiblePreview.clientId);
      const createdAt = activeRun?.createdAt ?? transcriptTimeline.at(-1)?.createdAt ?? channel.createdAt;
      const entry: MessageTimelineEntry = {
        type: "message",
        id,
        createdAt,
        message: {
          id,
          clientId: visiblePreview.clientId,
          sequence: "",
          channelId: channel.id,
          sender: "agent",
          senderBotId: selectedBot?.id ?? null,
          sourceRunId: visiblePreview.runId,
          content: visiblePreview.content,
          metadata: {},
          createdAt,
        },
        animateEntrance: false,
        pending: false,
        delivery: null,
        streaming: true,
      };
      transcriptTimeline = [...transcriptTimeline, entry];
    }
    // "Stopped by you" traces sit where the thinking row was, ordered by
    // when the stop landed relative to the messages around it.
    const withStoppedTraces = stoppedTraces.length
      ? [
          ...transcriptTimeline,
          ...stoppedTraces.map((trace) => ({
            type: "stopped" as const,
            id: trace.id,
            createdAt: trace.createdAt,
          })),
        ].sort(
          (left, right) =>
            new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime()
        )
      : transcriptTimeline;
    if (!thinkingMounted) return withStoppedTraces;
    return [
      ...withStoppedTraces,
      {
        type: "thinking" as const,
        id: "thinking-slot",
        createdAt:
          activeRun?.createdAt ?? withStoppedTraces.at(-1)?.createdAt ?? channel.createdAt,
        phase: thinkingPhase,
        bot: imageActivity ? botById.get(imageActivity.botId) : activeRun ? botById.get(activeRun.botId) : selectedBot,
      },
    ];
  }, [activeRun, botById, channel.createdAt, channel.id, imageActivity?.botId, selectedBot, stoppedTraces, thinkingMounted, thinkingPhase, timeline, visiblePreview]);
  const latestEntry = renderedTimeline.at(visiblePreview && thinkingMounted ? -2 : -1);
  const messageGroups = latestEntry?.type === "message" && latestEntry.streaming
    ? [...mainMessages, latestEntry.message]
    : mainMessages;
  const timelineMessageIds = useCallback((entry: (typeof renderedTimeline)[number]) => {
    if (entry.type === "message") return entry.streaming ? [] : [entry.message.id];
    if (entry.type === "a2a" || entry.type === "voice")
      return entry.entries.map((candidate) => candidate.message.id);
    return [];
  }, []);
  const focusedRenderedTimelineEntry = useMemo(() => {
    if (!focusMessage || !messagesById.has(focusMessage.messageId)) return null;
    const index = renderedTimeline.findIndex((entry) =>
      entry.type === "message"
        ? entry.message.id === focusMessage.messageId
        : entry.type === "voice" &&
          entry.entries.some((candidate) => candidate.message.id === focusMessage.messageId)
    );
    return index < 0
      ? null
      : { index, messageId: focusMessage.messageId, nonce: focusMessage.nonce };
  }, [focusMessage, messagesById, renderedTimeline]);
  const content = (
    <div
      className={cn(
        "relative flex size-full min-h-0 flex-col bg-background",
        active && channel.kind !== "agent_dm" && !onboardingInProgress && "chat-composer-overlap"
      )}
      data-chat-drop-target=""
      ref={fileDropTargetRef}
    >
      {active && (
        <Conversation contextRef={conversationRef}>
          {channel.kind !== "bot_dm" && <ConversationTopDivider />}
          <ConversationTimestampPeek />
          <ConversationContent
            initialContentPending={initialHistoryPending}
            warmLayout={conversationLayoutIsWarm(channel.id, historyGeneration)}
            overlayScrollbars
            className="max-w-none gap-1 px-4 pt-11"
            style={{
              paddingBottom: `calc(${24 + restingThinkingSpace}px + var(--composer-overlap, 0px))`,
            }}
          >
            {activityTruncated && (
              <div
                className="mx-auto mb-2 w-full max-w-[640px] rounded-lg border border-border bg-muted/45 px-3 py-2 text-xs text-muted-foreground"
                role="status"
              >
                {t("Older run details are summarized; active runs remain visible.")}
              </div>
            )}
            {threadContextTruncated && (
              <div
                className="mx-auto mb-2 w-full max-w-[640px] rounded-lg border border-border bg-muted/45 px-3 py-2 text-xs text-muted-foreground"
                role="status"
              >
                {t(
                  "Some older thread context is omitted. Open or search an older reply to load its local thread window."
                )}
              </div>
            )}
            {timeline.length === 0 && onboardingInProgress ? (
              <>
                <div className="flex justify-center pb-3 pt-[26.5px]">
                  <time
                    className="select-none text-xs tabular-nums text-muted-foreground"
                    dateTime={channel.createdAt}
                  >
                    {formatIdleGapTimestamp(channel.createdAt, now)}
                  </time>
                </div>
                <BotThinkingSlot bot={selectedBot} phase="visible" />
              </>
            ) : renderedTimeline.length === 0 ? (
              <span className="sr-only">{t("No messages yet")}</span>
            ) : (
              <VirtualizedTimeline
                conversationId={channel.id}
                entries={renderedTimeline}
                focus={focusedRenderedTimelineEntry}
                hasOlder={hasOlder}
                hasNewer={hasNewer}
                loadingOlder={loadingOlder}
                loadingNewer={loadingNewer}
                historyGeneration={historyGeneration}
                onLoadOlder={onLoadOlder}
                onLoadNewer={onLoadNewer}
                onViewportMessagesChange={onViewportMessagesChange}
                messageIdsForEntry={timelineMessageIds}
                renderEntry={(entry, index) =>
                  entry.type === "context_gap" ? (
                    <div
                      aria-label={t(
                        "Messages between this search context and the latest view are omitted"
                      )}
                      className="mx-auto my-2 flex w-full max-w-[640px] items-center gap-3 px-4 text-[11px] text-muted-foreground"
                      role="separator"
                    >
                      <span className="h-px flex-1 bg-border" />
                      <span>
                        {t("Messages between this search context and the latest view are omitted")}
                      </span>
                      <span className="h-px flex-1 bg-border" />
                    </div>
                  ) : (
                    <Fragment>
                      {entry.type === "message" && entry.message.id === unreadMessageId && (
                        <div
                          className="chat-unread-divider"
                          role="separator"
                          aria-label={t("New messages")}
                          data-unread-divider=""
                        >
                          {t("NEW")}
                        </div>
                      )}
                      {entry.type !== "thinking" && entry.type !== "stopped" && !(entry.type === "message" && entry.streaming) &&
                        shouldShowIdleGapTimestamp(
                          renderedTimeline[index - 1]?.createdAt,
                          entry.createdAt
                        ) && (
                          <div
                            className={`flex justify-center ${index === 0 ? "pb-3 pt-[26.5px]" : "pb-3.5 pt-5"}`}
                          >
                            <time
                              className="select-none text-xs tabular-nums text-muted-foreground"
                              dateTime={entry.createdAt}
                            >
                              {formatIdleGapTimestamp(entry.createdAt, now)}
                            </time>
                          </div>
                        )}
                      <TimestampedEntry
                        createdAt={entry.type === "thinking" || (entry.type === "message" && entry.streaming)
                          ? undefined
                          : entry.createdAt}
                        from={
                          entry.type === "message" && entry.message.sender === "user"
                            ? "user"
                            : "other"
                        }
                      >
                        {entry.type === "stopped" ? (
                          <div
                            className="flex items-center justify-center gap-1.5 px-5 pb-3 pt-2 text-center text-xs leading-5 text-muted-foreground"
                            data-channel-event="stopped-by-you"
                            data-stopped-trace=""
                            role="status"
                          >
                            <Square aria-hidden="true" className="size-2.5 fill-current" strokeWidth={0} />
                            <span>{t("Stopped by you")}</span>
                          </div>
                        ) : entry.type === "thinking" ? (
                          <BotThinkingSlot
                            bot={entry.bot}
                            phase={entry.phase}
                            activity={lastThinkingText.current.text}
                            imageWaiting={entry.phase === "visible" && Boolean(imageStatus)}
                            group={channel.kind === "group"}
                            groupStart={
                              channel.kind === "group" &&
                              mainMessages.length > 0 &&
                              mainMessages.at(-1)?.sender !== "agent"
                            }
                            groupActivity={
                              groupActivity
                                ? { ...groupActivity, text: lastThinkingText.current.text }
                                : undefined
                            }
                          />
                        ) : entry.type === "voice" ? (
                          <VoiceConversationCard
                            botName={selectedBot?.name ?? t("Assistant")}
                            messages={entry.entries.map((candidate) => candidate.message)}
                          />
                        ) : entry.type === "a2a" ? (
                          <A2AActivityRow
                            count={entry.entries.length}
                            direction={
                              entry.entries[0]?.message
                                ? a2aProjectionFor(entry.entries[0].message)?.direction
                                : undefined
                            }
                            onOpen={
                              entry.peerId && onOpenA2A && selectedBot
                                ? (trigger) =>
                                    onOpenA2A(selectedBot.id, entry.peerId as string, trigger)
                                : undefined
                            }
                            peer={entry.peerId ? botById.get(entry.peerId) : undefined}
                            peerName={entry.peerName ?? t("another agent")}
                          />
                        ) : (
                          <MessageRow
                            animateEntrance={
                              entry.animateEntrance && !consumedEntrances.current.has(entry.id) &&
                              entry.id !== lastPreviewKey.current
                            }
                            entranceKey={entry.id}
                            onConsumeEntrance={consumeEntrance}
                            canInteract={
                              canSend &&
                              !entry.streaming &&
                              !entry.pending &&
                              entry.delivery?.phase !== "failed" &&
                              entry.message.sender !== "system"
                            }
                            canReply={
                              canSend &&
                              !entry.streaming &&
                              !entry.pending &&
                              entry.delivery?.phase !== "failed" &&
                              (entry.message.sender !== "system" ||
                                isOutcomeUpdateCardMetadata(entry.message.metadata))
                            }
                            channel={channel}
                            groupPosition={appendThinkingIndicatorToGroup(
                              getMessageGroupPosition(
                                messageGroups,
                                entry.streaming ? mainMessages.length : (mainMessageIndexById.get(entry.message.id) ?? -1),
                                unreadMessageId
                              ),
                              (() => {
                                const following = renderedTimeline[index + 1];
                                return Boolean(
                                  channel.kind === "bot_dm" &&
                                    thinkingMounted &&
                                    following?.type === "thinking" &&
                                    entry.message.sender === "agent" &&
                                    (!entry.message.senderBotId ||
                                      !following.bot?.id ||
                                      entry.message.senderBotId === following.bot.id)
                                );
                              })()
                            )}
                            message={entry.message}
                            sourceRunItems={entry.message.sender === "agent" && entry.message.sourceRunId
                              ? itemsByRun.get(entry.message.sourceRunId)
                              : undefined}
                            delivery={entry.delivery}
                            sendingSinceMs={
                              entry.delivery?.nonce === sendProgress?.nonce
                                ? (sendProgress?.sinceMs ?? null)
                                : null
                            }
                            pending={entry.pending}
                            streaming={entry.streaming}
                            onCancelSend={cancelDurableSend}
                            onDeleteSend={deleteDurableSend}
                            onReact={reactToMessage}
                            onReply={replyToMessage}
                            onResendSend={resendDurableSend}
                            onOpenThread={openThread}
                            onOpenRoutine={onOpenRoutine}
                            onOpenBotChat={onOpenBotChat}
                            onOpenBotProfile={onOpenBotProfile}
                            onOpenIdentityChange={selectedBot && channel.kind === "bot_dm" ? setIdentityChange : undefined}
                            replyPreview={(() => {
                              const preview = replyTargetFor(entry.message, messagesById);
                              if (!preview) return null;
                              return {
                                content: replyQuoteText(preview),
                                senderLabel: messageSenderLabel(preview, botById),
                              };
                            })()}
                            separatedFromPrevious={(() => {
                              const previous = renderedTimeline[index - 1];
                              return Boolean(
                                previous &&
                                  (previous.type !== "message" ||
                                    !messagesShareGroup(previous.message, entry.message)) &&
                                  !shouldShowIdleGapTimestamp(
                                    previous.createdAt,
                                    entry.message.createdAt
                                  )
                              );
                            })()}
                            senderBot={
                              entry.message.senderBotId
                                ? botById.get(entry.message.senderBotId)
                                : undefined
                            }
                            senderName={
                              entry.message.senderBotId
                                ? agentNameById.get(entry.message.senderBotId)
                                : undefined
                            }
                            threadReplyCount={threads.get(entry.message.id)?.replies.length ?? 0}
                          />
                        )}
                      </TimestampedEntry>
                    </Fragment>
                  )
                }
              />
            )}
          </ConversationContent>
          <ConversationViewportAnchor active={composerExpanded || pendingAttachmentCount > 0} />
          <ConversationScrollButton
            authoritativeMessageCount={messages.length}
            conversationId={channel.id}
            forceLatest={historyMode !== "latest" || hasNewerGap}
            latestEntryKey={
              renderedTimeline.length > 0
                ? `${renderedTimeline[renderedTimeline.length - 1]?.type}:${renderedTimeline[renderedTimeline.length - 1]?.id}`
                : null
            }
            latestMessageKey={messages.at(-1)?.id ?? null}
            messageCount={renderedTimeline.length}
            onAtBottomChange={onViewportAtBottomChange}
            onScrollToNewest={onScrollToNewest}
            streamingReply={Boolean(visiblePreview)}
            latestMessageWasStreamed={latestMessageWasStreamed}
            trackNewMessages={historyMode === "latest"}
          />
        </Conversation>
      )}
      {pausedVerificationRun ? (
        <div className="mx-auto w-full max-w-[1040px] shrink-0 px-5 pb-3">
          <PausedVerificationCard
            client={pausedVerificationClient}
            runId={pausedVerificationRun.id}
            summaries={pausedVerificationSummaries}
          />
        </div>
      ) : null}
      {channel.kind === "agent_dm" ? (
        <div className="a2a-exchange-footer mx-auto w-full max-w-[1040px] px-5 pb-4">
          <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
            <LockKeyhole className="size-3.5" />
            <span>{t("This chat is view-only")}</span>
            {onCloseViewOnly && (
              <Button
                className="h-7 rounded-full px-3 text-xs"
                onClick={onCloseViewOnly}
                variant="secondary"
              >
                {t("Close Chat")}
              </Button>
            )}
          </div>
        </div>
      ) : channel.kind === "external_dm" ? (
        <div className="mx-auto w-full max-w-[1040px] px-5 pb-4" data-external-readonly="">
          <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
            <LockKeyhole className="size-3.5" />
            <span>
              {t("This chat comes from {platform}. Replies are sent by the Bot, so you can read it here but not write.", {
                platform: externalPlatformLabel(channel.externalPlatform, t),
              })}
            </span>
          </div>
        </div>
      ) : onboardingInProgress ? null : (
        <div
          className="relative z-[3] w-full shrink-0"
          data-composer-dock=""
          style={{ marginTop: "calc(-1 * var(--composer-overlap, 0px))" }}
        >
          <PromptInput
            focusRequest={composerFocusRequest}
            transcriptionConfigured={runtime.transcription === "configured" && !threadState?.open}
            uploadCapabilities={capabilities.uploads}
            disabled={!canSend}
            docked
            dropTargetRef={fileDropTargetRef}
            key={channel.id}
            incomingDraft={incomingDraft}
            onDraftApplied={onDraftApplied}
            recovery={composerRecovery}
            onAttachmentsChange={setPendingAttachmentCount}
            onCancelReply={() => setReplyTarget(null)}
            onExpandedChange={setComposerExpanded}
            onRecoveryApplied={() =>
              setComposerRecovery((current) => (current?.durable ? current : null))
            }
            onRecoveryConsumed={async (nonce) => {
              await sendController.acknowledgeRecovery(nonce);
              setComposerRecovery((current) => (current?.id === nonce ? null : current));
            }}
            onSubmit={submit}
            stopAction={
              stopTarget
                ? {
                    label:
                      stopTarget.kind === "channel-round"
                        ? t("Stop")
                        : t("Stop generating"),
                    stoppingLabel: t("Stopping…"),
                    stopping: Boolean(stoppingHere),
                    onStop: () => stopGenerating(),
                    options:
                      stopTarget.kind === "channel-round"
                        ? {
                            currentLabel: t("Stop current bot"),
                            allLabel: t("Stop all"),
                            onStopCurrent: () => stopGroupChoice("current"),
                            onStopAll: () => stopGroupChoice("all"),
                          }
                        : undefined,
                  }
                : null
            }
            onStage={stageDesktopDeliveryFile}
            onDiscardStages={discardDesktopDeliveryStages}
            goalMode={goalMode}
            onCancelGoalMode={() => setGoalMode(false)}
            onSelectMode={(option) => {
              if (option.id !== GOAL_MODE_OPTION_ID || !goalModeAvailable) return;
              setGoalMode(true);
              if (replyMetadata?.type === "outcome-card") setReplyTarget(null);
            }}
            mentionOptions={mentionOptions}
            placeholder={
              goalMode
                ? t("Describe the goal you want {name} to achieve…", { name: channel.name })
                : goalReplyId
                  ? t("Reply to the goal planner")
                  : selectedBot?.status === "provisioning"
                    ? t("Message {name} — it will be queued", { name: channel.name })
                    : runtime.inference !== "ready"
                      ? channel.kind === "bot_dm"
                        ? t("Message {name} — it will be queued", { name: channel.name })
                        : t("Pi runtime is not ready")
                      : t("Message {name}", { name: channel.name })
            }
            reply={
              replyingTo
                ? {
                    id: replyingTo.id,
                    content: replyQuoteText(replyingTo),
                  }
                : null
            }
          />
        </div>
      )}
      {active && selectedBot && identityChange && (
        <Suspense fallback={null}>
          <IdentityHistoryDialog key={identityChange.revisionId} bot={selectedBot} event={identityChange} open onOpenChange={(open) => { if (!open) setIdentityChange(null); }} />
        </Suspense>
      )}
      {threadState && (
        <Suspense fallback={null}>
        <ThreadTray
          key={threadState.pin.root.id}
          transcriptionConfigured={runtime.transcription === "configured"}
          botById={botById}
          deliveries={channelSends}
          recoveries={channelRecoveries}
          focusMessageId={focusedThreadRootId && focusMessage ? focusMessage.messageId : null}
          mentionOptions={threadMentionOptions}
          onClose={closeThread}
          onCancelSend={(nonce) => sendController.cancelQueued(nonce)}
          onDeleteSend={(nonce) => sendController.deleteFailed(nonce)}
          onResendSend={(nonce) => sendController.resendFailed(nonce)}
          onAcknowledgeRecovery={(nonce) => sendController.acknowledgeRecovery(nonce)}
          onSubmit={(content, attachments, options) => {
            const replyTargetId = threadState.pin.latestReplyId ?? threadState.pin.root.id;
            return enqueueDurableSend(content, attachments, replyTargetId, {
              ...options,
              isFork: true,
            });
          }}
          onStage={stageDesktopDeliveryFile}
          onDiscardStages={discardDesktopDeliveryStages}
          open={threadState.open}
          replies={threadState.pin.replies}
          repliesTruncated={threadState.pin.truncated}
          root={threadState.pin.root}
        />
        </Suspense>
      )}
    </div>
  );
  return <ResourceActivityProvider active={active}>{content}</ResourceActivityProvider>;
}, chatPanePropsEqual);
