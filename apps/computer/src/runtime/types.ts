import type { AgentSession, AgentToolResult } from "@earendil-works/pi-coding-agent";
import type {
  ComputerTurnRequest,
  PiModelRef,
  PiReasoningLevel,
  PluginDynamicNamespace,
  RetryBudget,
  RuntimeEngine,
  SubagentType,
} from "@outcomego/contracts";
import type { BrowserProfileMode, TargetComputerContext } from "@outcomego/contracts/execution-environment";
import type { ComputerEnterprisePolicyEnvelope } from "@outcomego/contracts/service-protocol";
import type { BotArchiveBlob, BotMessage } from "../bot-compaction";
import type { ComputerEventQueue } from "../computer-event-queue";
import type { DynamicToolDefinition } from "../dynamic-tool-gateway";
import type { TaskConfiguration } from "@outcomego/contracts/task-configuration";
import type { TurnAccessMode } from "@outcomego/contracts/outcome-plan";

export type TurnStatus = "completed" | "failed" | "interrupted" | "cancelled";

export interface ActiveTurn {
  taskConfiguration?: TaskConfiguration;
  /** A connected Mac had Messages turned on when the turn started, so the Messages tools are offered. */
  messagesAvailable?: boolean;
  /** A connected Mac had screen control turned on when the turn started (personal space only). */
  disableHostScreen?: boolean;
  screenAvailable?: boolean;
  pluginRuntimePackages?: readonly import("@outcomego/plugin-sdk").PluginRuntimePackage[];
  pluginAbortController?: AbortController;
  closePluginSession?: () => Promise<void>;
  accessMode?: TurnAccessMode;
  borrowedBotId?: string;
  runId: string;
  /** Stable scope shared by a parent turn and its delegated computerUse worker. */
  credentialScopeId?: string;
  botId: string;
  contextSessionId: string;
  screenBotId: string;
  conversationId: string;
  channelId: string;
  deliveryId: string | null;
  runtimeProfile: "agent" | "subagent";
  subagentType: SubagentType | null;
  modelRef: PiModelRef;
  reasoning: PiReasoningLevel;
  /** Explicit context window cap in tokens configured in Model settings. */
  contextWindowLimit?: number;
  /** Explicit auto-compaction trigger ratio (e.g. 0.8 for 80%) configured in Model settings. */
  compactionRatio?: number;
  cwd: string;
  instructions: string;
  userInfoMessage: BotMessage | null;
  isRootProject?: boolean;
  compactionEarlyThreshold?: number;
  compactionUsageSignature?: string;
  compactionRequestMessages?: BotMessage[];
  /** Canonical persisted history; Pi may remove retry failures only from memory. */
  compactionReadPiMessages?: () => BotMessage[];
  compactionReadPiBoundary?: () => BotArchiveBlob["piBoundary"];
  compactionUsageInvalidated?: () => boolean;
  pendingCompactionMeasurement?: { compactionId: string; epoch: number };
  todoUpdate: string | null;
  resetSelfSummaryCount: boolean;
  requestSource: NonNullable<ComputerTurnRequest["requestSource"]>;
  outcomeThread?: ComputerTurnRequest["outcomeThread"];
  /** A turn of a goal's own thread: only that thread's tools are offered (specs/004.8). */
  goalThread?: ComputerTurnRequest["goalThread"];
  /** Goal management can be switched off; the Outcome and Explore tools are offered only while it is on. */
  outcomesEnabled: boolean;
  /** A member's turn in a group chat: the group task board tools are offered (specs/010). */
  groupTasksEnabled: boolean;
  /** A member's turn in a coordinated group: the coordination tools are offered (specs/021). */
  groupCoordinationEnabled: boolean;
  /** This bot coordinates the group: coordinator-only tools are offered only then (specs/021). */
  isGroupCoordinator: boolean;
  /** A group room woke this bot: it owes the room the same opening acknowledgement as a private turn. */
  groupTurn?: boolean;
  /** The assistant message whose work calls the opening gate refused; its sibling calls are refused too, later responses are not. */
  openingGateMessage?: unknown;
  draftStatusAcknowledged?: boolean;
  draftStateRevision?: string;
  pendingDraftStateRevision?: string;
  turnId: string;
  session: AgentSession | null;
  sessionPath: string | null;
  sessionAttached: boolean;
  queue: ComputerEventQueue;
  unsubscribe: (() => void) | null;
  assistantOrdinal: number;
  currentAssistantId: string | null;
  currentReasoningId: string | null;
  startedItems: Set<string>;
  toolArgs: Map<string, { toolName: string; args: unknown; responseCall?: boolean }>;
  lastStopReason: string | null;
  lastErrorMessage: string | null;
  lastGraphicalSurface?: "browser" | "computer";
  sentMessageCount: number;
  /** A text send or tapback reached the user during this turn; attachments/widgets are not opening acknowledgements. */
  userAcknowledged?: boolean;
  /** SendToUser calls of a response go out one after another, in call order. */
  sendChain?: Promise<unknown>;
  directTextReply?: boolean;
  directTextDelivery?: Promise<void>;
  firstReplyTextAt?: number;
  directTextDeliveryUncertain?: boolean;
  directTextDeliveryNotice?: string;
  initialUserStarted: boolean;
  initialUserClientId?: string;
  pluginNamespaces: readonly PluginDynamicNamespace[];
  attachmentTempDirectories: string[];
  attachmentOwnerBotId?: string;
  imageGeneration?: ComputerTurnRequest["imageGeneration"];
  imageGenerationCalls: number;
  lastPromptFingerprint?: string;
  connectorInstructions?: string;
  endTurnRequested?: boolean;
  /** Commands this turn moved to the background whose result no turn has read yet. */
  backgroundShells?: Map<string, { machineId?: string; shellId: string }>;
  /** Recovery waits for ownership and provider resources to be released. */
  contextReleased?: Promise<void>;
  resolveContextReleased?: () => void;
  /** Unexecuted calls of the latest assistant response; each may run once after its closing send. */
  pendingResponseCalls?: Map<string, string>;
  /** A closing send, closing reaction, or question ended the turn; the rest of its response still runs. */
  finishResponseCalls?: boolean;
  /** Calls of the latest assistant response that started, each settled once its result is final. */
  responseCallEnds?: Map<string, { ended: Promise<void>; settle: () => void }>;
  /** Calls of the latest assistant response that failed. */
  failedResponseCalls?: string[];
  /** SendToUser calls of the latest assistant response that failed. */
  failedResponseSends?: Set<string>;
  /** This turn showed a question or handed the box back; it waits on the user and is never held open. */
  awaitingUser?: boolean;
  /** The closing send or reaction; a hold's reminder rides on its result. */
  endTurnCallId?: string;
  endTurnHolds?: number;
  acknowledgedCardOutcomes?: Set<string>;
  /** computerUse only: failure classes of the current run of failed calls. */
  toolFailureStreak?: string[];
  toolFailureBreakerTripped?: boolean;
  /** computerUse only: the pointer action repeated back to back, and how many times so far. */
  noProgressStreak?: { signature: string; count: number };
  /** computerUse only: set when the same pointer action ran too many times in a row and the worker was stopped. */
  noProgressBreakerTripped?: { count: number; action: string; screenshotPath?: string };
  /** computerUse only: file path of the screenshot the latest Computer call saved. */
  lastComputerScreenshotPath?: string;
  lastAgentMessage?: { id: string; text: string };
  outputLimitReminded?: boolean;
  /** The low-disk episode this main-agent turn tells the bot about, and whether it went out. */
  diskPressureEpisode?: string | null;
  diskPressureReminded?: boolean;
  /** Likewise for installs the computer's last start could not bring back, or rebuilt. */
  installNotice?: { episode: string; content: string } | null;
  installReminded?: boolean;
  /** Likewise for programs the bot left running that a restart stopped. */
  processNotice?: { keys: string[]; content: string } | null;
  processReminded?: boolean;
  /** A typed message superseded this run; calls it cut off say so. */
  interruptedByUserAt?: number;
  /** Realtime voice turns only: speaks short progress lines while tools run. */
  narrator?: import("./voice-narration").VoiceNarrator;
  /** Realtime voice turns only: speaks SendToUser sentences while the model is still writing them. */
  speech?: import("./voice-stream").SendToUserSpeech;
  replyPreview?: import("./reply-preview").ReplyPreviewPublisher;
  /** Stopped through the cancel-run API (the user's stop or StopSubagent): the turn settles as cancelled. */
  stopped?: boolean;
  /** Where the first cancel request came from; explains an interrupted or cancelled turn. */
  cancelSource?: import("./turn-end").CancelSource;
  /** Epoch milliseconds when the turn was accepted. */
  turnStartedAt?: number;
  /** Runtime engine executing this turn ("pi" default, "acp" reserved). */
  runtimeEngine?: RuntimeEngine;
  /** Enterprise model/space governance policy when running in an enterprise space. */
  enterprisePolicy?: ComputerEnterprisePolicyEnvelope | null;
  /** Single-layer retry budget coordinating Pi, stream deadlines, and Hub 003. */
  retryBudget?: RetryBudget | null;
  /** Reserved target-computer context for 017.5 multi-computer routing. */
  targetComputerContext?: TargetComputerContext | null;
  /** Effective browser profile isolation mode ("shared" default, "isolated" for dedicated/sensitive bots). */
  browserProfileMode?: BrowserProfileMode;
  /** Canonical directory scope root enforcing workspace containment for isolated bots. */
  directoryScope?: string;
  /** Explicit headless marker: when false, screen/browser initialization and tools are strictly forbidden. */
  desktopRequired?: boolean;
}

export interface RuntimeDynamicTool extends DynamicToolDefinition {
  execute: (
    active: ActiveTurn,
    callId: string,
    args: unknown,
    signal?: AbortSignal,
  ) => Promise<AgentToolResult<Record<string, unknown>>>;
}

export interface RuntimeImage {
  type: "image";
  data: string;
  mimeType: string;
}

export type RuntimeDynamicToolCaller = (
  active: ActiveTurn,
  callId: string,
  tool: string,
  args: unknown,
  signal?: AbortSignal
) => Promise<AgentToolResult<Record<string, unknown>>>;
