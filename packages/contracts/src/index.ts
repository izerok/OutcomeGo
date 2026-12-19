import { LocationSubmission } from "./user-location";
export * from "./user-location";
export type {
  ServerUpdateView,
  ServerUpdateRequest,
  ServerUpdateHeartbeat,
} from "./server-updates";
export { stillWorking, updateBusyMessage, isUpdateBusyMessage } from "./server-updates";
import type { NotificationRouting } from "./notification-presence";
export type { SystemActivityView } from "./system-activity";
import { withReferenceContract, referenceTool } from "./tool-contracts";
import { Schema } from "effect";
import { AssetRef } from "./asset-ref";
export * from "./asset-ref";
import { OutcomePlanMode, OutcomeThreadPurposeSchema, TurnAccessMode } from "./outcome-plan";
import { TurnImageGeneration } from "./image-generation";
import { BOT_AVATAR_COLOR_NAMES } from "./bot-avatar";
import { BOT_IDENTITY_MAX_LENGTH } from "./identity-revisions";
export { validateProcessSecretName } from "./process-secrets";
import {
  MAX_INLINE_IMAGE_URL_LENGTH,
  MAX_TASK_ATTACHMENTS,
  TASK_ATTACHMENT_LIMIT_MESSAGE,
  isTaskMediaPath,
} from "./media-input";
import cursorToolsDocument from "./cursor-tools.json";
export * from "./user-forms";
export { formatUserFormReceipt } from "./user-form-receipts";
import nativeToolsDocument from "./native-tools.json";
import { CLIENT_CAPABILITIES, type ClientCapabilities } from "./capabilities";
import { PI_REASONING_LEVELS, RUNTIME_ENGINES, type InferenceFallbackRecord, type InferenceModelSelection, type RuntimeEngine, type ServerInferenceSettings } from "./inference";
import type { EnterpriseCapability, ServerKind, SpaceContextView } from "./space-access";
import type { SideEffectClassification, UsageStatus } from "./model-governance";
import type {
  AgentNotificationKind,
  ChannelNotificationState,
  NotificationReadState,
} from "./notification-content";

export * from "./bot-avatar";
export * from "./capabilities";
export * from "./client-preferences";
export * from "./inference";
export * from "./inference-presets";
export * from "./transcription";
export * from "./voice";
export * from "./localization";
export * from "./notification-content";
export * from "./plugin-settings";
export * from "./plugin-notifications";
export * from "./routine-types";
export * from "./memory-management";
export * from "./memory-curation";
export * from "./identity-revisions";
export * from "./automation-tools";
export * from "./state-tools";
export * from "./computer-network-policy";
export * from "./dingtalk";

export interface NativeToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

const observedNativeTools = nativeToolsDocument.native as NativeToolDefinition[];

export const NATIVE_TOOLS = observedNativeTools.map((definition) => {
  return withReferenceContract({
    type: "function" as const,
    name: definition.name,
    description: definition.description,
    inputSchema: definition.parameters,
  });
});

const nativeTool = <const Name extends string>(name: Name) => {
  const definition = NATIVE_TOOLS.find((candidate) => candidate.name === name);
  if (!definition) throw new Error(`Missing native tool definition: ${name}`);
  return { ...definition, name };
};

/** The attachment's native catalog. */
export const NATIVE_TOOL_NAMES = NATIVE_TOOLS.map(({ name }) => name);

export interface CursorToolDefinition {
  tool: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** The explicitly supported Cursor-compatible subset; no other Cursor tools are exposed. */
export const CURSOR_TOOLS = (cursorToolsDocument.cursor as CursorToolDefinition[]).map((t) => {
  const c = withReferenceContract({ ...t, name: t.tool });
  return { ...t, description: c.description, inputSchema: c.inputSchema };
});
export const CURSOR_TOOL_NAMES = CURSOR_TOOLS.map(({ tool }) => tool);

const cursorTool = <const Name extends string>(name: Name) => {
  const definition = CURSOR_TOOLS.find((candidate) => candidate.tool === name);
  if (!definition) throw new Error(`Missing Cursor-compatible tool definition: ${name}`);
  return {
    name,
    description: definition.description,
    inputSchema: definition.inputSchema,
  };
};

export const BotStatus = Schema.Literal("provisioning", "active", "archived", "failed");
export type BotStatus = typeof BotStatus.Type;

export const OnboardingStatus = Schema.Literal(
  "pending",
  "queued",
  "running",
  "completed",
  "failed",
  "skipped_by_user"
);
export type OnboardingStatus = typeof OnboardingStatus.Type;

export const ConversationContinuity = Schema.Literal("empty", "attached", "detached");
export type ConversationContinuity = typeof ConversationContinuity.Type;

export const RunStatus = Schema.Literal(
  "queued",
  "running",

  "completed",
  "failed",
  "cancelled",
  "interrupted"
);
export type RunStatus = typeof RunStatus.Type;

export const MessageRole = Schema.Literal("user", "assistant", "system");
export type MessageRole = typeof MessageRole.Type;

export const ChannelKind = Schema.Literal("bot_dm", "agent_dm", "group", "external_dm", "enterprise_channel");
export type ChannelKind = typeof ChannelKind.Type;

/** specs/021-统筹群模式: relay is the existing baton group; coordinated adds a coordinator. */
export const GroupMode = Schema.Literal("relay", "coordinated");
export type GroupMode = typeof GroupMode.Type;
export const GroupWakePolicy = Schema.Literal("chief_first", "all_turns");
export type GroupWakePolicy = typeof GroupWakePolicy.Type;
export const GroupGoalStatus = Schema.Literal("drafting", "active", "paused", "complete", "stopped");
export type GroupGoalStatus = typeof GroupGoalStatus.Type;
export const GroupGoalStageStatus = Schema.Literal("pending", "passed", "rework");
export type GroupGoalStageStatus = typeof GroupGoalStageStatus.Type;

export interface GroupGoalStageView {
  title: string;
  status: GroupGoalStageStatus;
  /** Evidence the coordinator accepted when passing the stage; null until passed. */
  evidence: string | null;
  /** What is missing, written when the stage was sent back for rework. */
  reworkReason: string | null;
}

/** The one goal of a coordinated group (specs/021). Rides on GroupTaskBoard.goal. */
export interface GroupGoalView {
  id: string;
  channelId: string;
  title: string;
  criteria: string;
  status: GroupGoalStatus;
  stages: GroupGoalStageView[];
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export const ChannelMessageSender = Schema.Literal("user", "agent", "system");
export type ChannelMessageSender = typeof ChannelMessageSender.Type;

export const RunOrigin = Schema.Literal(
  "user",
  "agent",
  "group",
  "bootstrap",
  "routine",
  "event",
  "connector",
  "background_revival",
  "handoff_resume",
  "broadcast",
  "outcome",
  "outcome_thread"
);
export type RunOrigin = typeof RunOrigin.Type;

export const RuntimeRequestSource = Schema.Literal(
  "turn",
  "agent",
  "automation",
  "event",
  "background-revival",
  "handoff-resume",
  "broadcast",
  "connector",
  "voice-call",
  "voice-digest-silent"
);
export type RuntimeRequestSource = typeof RuntimeRequestSource.Type;

export const SEND_TO_USER_REPLY_NUDGE_PROMPT =
  "Your previous turn left the user without the result they're waiting on — you never called SendToUser that turn, or every SendToUser you tried failed to deliver. Either way they received nothing and are still waiting. Do not assume a send from an earlier turn covered it: an opening acknowledgement back then did not deliver this result (ack ≠ delivery). Deliver the result now by actually invoking the SendToUser tool — make a real tool/function call, not text you write. Plain assistant text is NEVER shown to the user; only a real SendToUser tool invocation reaches them, so if you don't call the tool they just keep seeing silence.";

/**
 * Sent once when a turn that already reached the user, or a background result wake, ends on plain
 * assistant text. That text is never shown, so it was either meant for them and lost, or was never
 * meant to be sent; the model decides which, so a result it judged stale can stay silent.
 */
export const SEND_TO_USER_UNSENT_TEXT_NUDGE_PROMPT =
  "Your last message was plain assistant text. Plain assistant text is NEVER shown to the user; only a real SendToUser tool invocation reaches them. If that message holds something they have not been told yet — an answer, a result, a question — deliver it now by actually invoking the SendToUser tool, not by writing text. If everything they need has already gone out, or you meant to stay silent, send nothing and end the turn.";

export const RunItemKind = Schema.Literal(
  "agent_message",
  "reasoning",
  "command",
  "file_change",
  "tool",
  "compaction",
  "error"
);
export type RunItemKind = typeof RunItemKind.Type;

export const CreateBotInput = Schema.Struct({
  clientRequestId: Schema.String.pipe(Schema.minLength(8), Schema.maxLength(120)),
  name: Schema.optional(Schema.String.pipe(Schema.minLength(1))),
  title: Schema.optional(Schema.String.pipe(Schema.maxLength(120))),
  description: Schema.optional(Schema.String.pipe(Schema.maxLength(2_000))),
  voice: Schema.optional(Schema.String.pipe(Schema.maxLength(200))),
  icon: Schema.optional(Schema.String.pipe(Schema.maxLength(16))),
  color: Schema.optional(Schema.String.pipe(Schema.pattern(/^#[0-9a-fA-F]{6}$/))),
  notificationsEnabled: Schema.optional(Schema.Boolean),
  assignedComputerId: Schema.optional(Schema.NullOr(Schema.String)),
});
export type CreateBotInput = typeof CreateBotInput.Type;

export const InferenceModelSelectionSchema = Schema.Struct({
  providerId: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(128)),
  modelId: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(256)),
  reasoning: Schema.optional(Schema.Literal(...PI_REASONING_LEVELS)),
});

export const UpdateBotInput = Schema.Struct({
  name: Schema.optional(
    Schema.String.pipe(
      Schema.filter((value) => value.trim().length > 0, {
        message: () => "Bot name must not be blank",
      })
    )
  ),
  title: Schema.optional(Schema.String.pipe(Schema.maxLength(120))),
  description: Schema.optional(Schema.String.pipe(Schema.maxLength(2_000))),
  identityRecognition: Schema.optional(Schema.String.pipe(Schema.maxLength(BOT_IDENTITY_MAX_LENGTH))),
  voice: Schema.optional(Schema.String.pipe(Schema.maxLength(200))),
  icon: Schema.optional(Schema.String.pipe(Schema.maxLength(16))),
  color: Schema.optional(Schema.String.pipe(Schema.pattern(/^#[0-9a-fA-F]{6}$/))),
  notificationsEnabled: Schema.optional(Schema.Boolean),
  draftingDisabled: Schema.optional(Schema.Boolean),
  imageGenerationEnabled: Schema.optional(Schema.Boolean),
  draftAllowedRecipients: Schema.optional(
    Schema.Array(
      Schema.String.pipe(
        Schema.pattern(/^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/),
        Schema.maxLength(320)
      )
    ).pipe(Schema.maxItems(500))
  ),
  model: Schema.optional(Schema.NullOr(InferenceModelSelectionSchema)),
  assignedComputerId: Schema.optional(Schema.NullOr(Schema.String)),
});
export type UpdateBotInput = typeof UpdateBotInput.Type;

export const PushDevicePlatform = Schema.Literal("ios", "android");
export type PushDevicePlatform = typeof PushDevicePlatform.Type;

/** Native APNs or FCM registration; APNs hex tokens are lowercased by the server. */
export const RegisterPushDeviceInput = Schema.Struct({
  installationId: Schema.String.pipe(Schema.minLength(8), Schema.maxLength(200)),
  platform: PushDevicePlatform,
  pushToken: Schema.String.pipe(Schema.minLength(20), Schema.maxLength(4096)),
  provider: Schema.Literal("apns", "fcm"),
  apnsEnvironment: Schema.optional(Schema.Literal("development", "production")),
  apnsTopic: Schema.optional(
    Schema.String.pipe(Schema.pattern(/^[A-Za-z0-9][A-Za-z0-9.-]{2,199}$/))
  ),
  notificationScope: Schema.String.pipe(Schema.pattern(/^[a-f0-9]{64}$/)),
  timeZone: Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(120))),
  locale: Schema.optional(Schema.String.pipe(Schema.minLength(2), Schema.maxLength(35))),
});
export type RegisterPushDeviceInput = typeof RegisterPushDeviceInput.Type;

export interface PushDeviceView {
  installationId: string;
  platform: PushDevicePlatform;
  enabled: boolean;
  lastSeenAt: string;
}

export const MarkChannelReadInput = Schema.Struct({
  throughSequence: Schema.optional(Schema.String.pipe(Schema.pattern(/^\d+$/))),
  throughNotificationSequence: Schema.optional(Schema.String.pipe(Schema.pattern(/^\d+$/))),
});
export type MarkChannelReadInput = typeof MarkChannelReadInput.Type;

export interface AgentNotificationPayload {
  schemaVersion: 1;
  kind: AgentNotificationKind;
  botId: string;
  channelId: string;
  runId: string;
  title: string;
  body: string;
  badgeCount: number;
  notificationSequence: string;
  messageSequence: string;
  /** Stable message identity for opening an alert outside the latest history page. */
  messageId?: string;
  /** Set when the message is a reply inside a thread, so opening the alert opens that thread. */
  threadMessageId?: string;
  sender?: import("./notification-content").NotificationSender;
}

export interface BadgeSyncNotificationPayload {
  schemaVersion: 1;
  kind: "badge-sync";
  badgeCount: number;
  readState?: NotificationReadState;
  mutedChannelId?: string;
}

export type PushNotificationPayload = AgentNotificationPayload | BadgeSyncNotificationPayload | import("./notification-content").OutcomeNotificationPayload | import("./notification-content").RequestNotificationPayload | import("./notification-content").TodoNotificationPayload | import("./notification-content").PluginWorkNotificationPayload;

/** Transient multimodal payload used only between trusted OutcomeGo services. */
export const RuntimeInlineImage = Schema.Struct({
  url: Schema.String.pipe(
    Schema.maxLength(MAX_INLINE_IMAGE_URL_LENGTH),
    Schema.pattern(
      /^(?:data:image\/(?:gif|jpeg|png|webp);base64,|\/api\/v0\/assets\/[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$)/i
    )
  ),
  alt: Schema.optional(Schema.String.pipe(Schema.maxLength(2_000))),
});
export type RuntimeInlineImage = typeof RuntimeInlineImage.Type;

export const UploadAssetInput = Schema.Struct({
  fileName: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(255)),
  mimeType: Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(120))),
  bytesBase64: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(280_000_000)),
  alt: Schema.optional(Schema.String.pipe(Schema.maxLength(2_000))),
});
export type UploadAssetInput = typeof UploadAssetInput.Type;

export const SendMessageInput = Schema.Struct({
  location: Schema.optional(LocationSubmission),
  content: Schema.String,
  sourceMachineId: Schema.optional(
    Schema.String.pipe(Schema.pattern(/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i))
  ),
  clientId: Schema.String.pipe(Schema.minLength(8), Schema.maxLength(120)),
  replyToMessageId: Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(120))),
  richText: Schema.optional(Schema.String),
  isFork: Schema.optional(Schema.Boolean),
  goalMode: Schema.optional(Schema.Boolean),
  attachments: Schema.optional(
    Schema.Array(AssetRef).pipe(
      Schema.maxItems(CLIENT_CAPABILITIES.uploads.maxAttachmentsPerMessage)
    )
  ),
  timeZone: Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(100))),
  voice: Schema.optional(
    Schema.Struct({
      sessionId: Schema.String,
      turnId: Schema.String,
      durationMs: Schema.Number.pipe(Schema.int(), Schema.between(0, 60_000)),
      provider: Schema.Literal("volcengine", "deepgram"),
      language: Schema.optional(Schema.String.pipe(Schema.maxLength(40))),
    })
  ),
}).pipe(
  Schema.filter(
    (input) =>
      (input.content.trim().length > 0 || Boolean(input.attachments?.length)) &&
      (!input.isFork || Boolean(input.replyToMessageId)),
    {
      message: () =>
        "A message needs text or an attachment, and a thread reply needs a reply target",
    }
  )
);
export type SendMessageInput = typeof SendMessageInput.Type;

export const ReactToChannelMessageInput = Schema.Struct({
  emoji: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(32)),
  clientId: Schema.String.pipe(Schema.minLength(8), Schema.maxLength(120)),
  timeZone: Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(100))),
});
export type ReactToChannelMessageInput = typeof ReactToChannelMessageInput.Type;

export const CreateGroupInput = Schema.Struct({
  name: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(80)),
  // The server enforces the per-mode cap: relay at most 6, coordinated at most 24.
  botIds: Schema.Array(Schema.String).pipe(Schema.minItems(1), Schema.maxItems(24)),
  groupMode: Schema.optional(GroupMode),
  coordinatorBotId: Schema.optional(Schema.NullOr(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(120)))),
  wakePolicy: Schema.optional(GroupWakePolicy),
});
export type CreateGroupInput = typeof CreateGroupInput.Type;

export const SetChannelMembersInput = Schema.Struct({
  // The server enforces the cap for the group's mode (relay 6, coordinated 24).
  botIds: Schema.Array(Schema.String).pipe(Schema.minItems(1), Schema.maxItems(24)),
  clientId: Schema.String.pipe(Schema.minLength(8), Schema.maxLength(120)),
});
export type SetChannelMembersInput = typeof SetChannelMembersInput.Type;

/** specs/021: mode/coordinator/policy plus the user-editable goal title, criteria and status. */
export const UpdateGroupCoordinationInput = Schema.Struct({
  groupMode: Schema.optional(GroupMode),
  coordinatorBotId: Schema.optional(
    Schema.NullOr(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(120)))
  ),
  wakePolicy: Schema.optional(GroupWakePolicy),
  goalTitle: Schema.optional(Schema.String.pipe(Schema.maxLength(200))),
  goalCriteria: Schema.optional(Schema.String.pipe(Schema.maxLength(4_000))),
  goalStatus: Schema.optional(GroupGoalStatus),
  clientId: Schema.String.pipe(Schema.minLength(8), Schema.maxLength(120)),
});
export type UpdateGroupCoordinationInput = typeof UpdateGroupCoordinationInput.Type;

export const SetChannelHiddenInput = Schema.Struct({
  hidden: Schema.Boolean,
  clientId: Schema.String.pipe(Schema.minLength(8), Schema.maxLength(120)),
});
export type SetChannelHiddenInput = typeof SetChannelHiddenInput.Type;

export const SetChannelNotificationMuteInput = Schema.Struct({ muted: Schema.Boolean });

/**
 * A user's stop of a group channel's running round chains. `expectedRunIds`
 * names the runs the client saw when it asked to stop; when none of them is
 * in a chain that is still running, the stop is stale and stops nothing, so
 * a late stop cannot kill a newer reply. Omitted (or empty) stops whatever
 * is running now.
 */
export const ChannelRoundStopInput = Schema.Struct({
  expectedRunIds: Schema.optional(
    Schema.Array(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(120))).pipe(
      Schema.maxItems(256)
    )
  ),
});
export type ChannelRoundStopInput = typeof ChannelRoundStopInput.Type;

export const RenameChannelInput = Schema.Struct({
  name: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(80)),
  clientId: Schema.String.pipe(Schema.minLength(8), Schema.maxLength(120)),
  timeZone: Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(100))),
});
export type RenameChannelInput = typeof RenameChannelInput.Type;

export const UpdateChannelProfileInput = Schema.Struct({
  name: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(80)),
  description: Schema.String.pipe(Schema.maxLength(2_000)),
  clientId: Schema.String.pipe(Schema.minLength(8), Schema.maxLength(120)),
});
export type UpdateChannelProfileInput = typeof UpdateChannelProfileInput.Type;

export const SetChannelAvatarInput = Schema.Struct({
  pngBase64: Schema.NullOr(Schema.String.pipe(Schema.maxLength(7_000_000))),
  clientId: Schema.String.pipe(Schema.minLength(8), Schema.maxLength(120)),
});
export type SetChannelAvatarInput = typeof SetChannelAvatarInput.Type;

export const TodoStatus = Schema.Literal("pending", "in_progress", "completed", "cancelled");
export type TodoStatus = typeof TodoStatus.Type;

export const TODO_MAX_ITEMS = 64;
export const TODO_ID_MAX_LENGTH = 120;
export const TODO_CONTENT_MAX_LENGTH = 1_000;

export const TodoWriteInput = Schema.Struct({
  todos: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      content: Schema.optional(Schema.String),
      status: Schema.optional(TodoStatus),
    })
  ).pipe(Schema.minItems(1)),
  merge: Schema.Boolean,
}).pipe(
  Schema.filter((input) => input.merge || input.todos.length >= 2, {
    message: () =>
      "A replacement task list requires at least two items; merge updates may contain one item",
  }),
  Schema.filter(
    (input) =>
      input.merge ||
      input.todos.every((todo) => todo.content !== undefined && todo.status !== undefined),
    {
      message: () => "Replacement tasks require content and status",
    }
  )
);
export type TodoWriteInput = typeof TodoWriteInput.Type;

export const SubagentType = Schema.Literal(
  "executor",
  "videoReview",
  "watchVideo",
  "computerUse",
  "knowledgeWork"
);
export type SubagentType = typeof SubagentType.Type;

export const TaskInput = Schema.Struct({
  description: Schema.String,
  request_run_id: Schema.optional(Schema.UUID),
  prompt: Schema.String.pipe(Schema.minLength(1)),
  resume: Schema.optional(Schema.String),
  subagent_type: Schema.optional(SubagentType),
  file_attachments: Schema.optional(
    Schema.Array(
      Schema.String.pipe(
        Schema.filter(isTaskMediaPath, {
          message: () =>
            "Task file_attachments accepts supported images or videos only. For ZIPs, PDFs and other files, put the shared filesystem path in the Task prompt and omit file_attachments.",
        })
      )
    ).pipe(
      Schema.maxItems(MAX_TASK_ATTACHMENTS, {
        message: () => TASK_ATTACHMENT_LIMIT_MESSAGE,
      })
    )
  ),
  run_in_background: Schema.optional(Schema.Boolean),
  read_only: Schema.optional(Schema.Boolean),
});
export type TaskInput = typeof TaskInput.Type;

export const WakeParentInput = Schema.Struct({
  message: Schema.String.pipe(Schema.minLength(1)),
});
export type WakeParentInput = typeof WakeParentInput.Type;

export const CheckSubagentInput = Schema.Struct({
  subagent_id: Schema.optional(Schema.String),
});
export type CheckSubagentInput = typeof CheckSubagentInput.Type;

export const MessageSubagentInput = Schema.Struct({
  subagent_id: Schema.String.pipe(Schema.minLength(1)),
  message: Schema.String.pipe(Schema.minLength(1)),
});
export type MessageSubagentInput = typeof MessageSubagentInput.Type;

/** One running subagent by id, or every running subagent with all: true. */
export const StopSubagentInput = Schema.Union(
  Schema.Struct({
    subagent_id: Schema.String.pipe(Schema.minLength(1)),
    all: Schema.optional(Schema.Literal(false)),
  }),
  Schema.Struct({ all: Schema.Literal(true) })
);
export type StopSubagentInput = typeof StopSubagentInput.Type;

export const CreateAgentInput = Schema.Struct({
  name: Schema.String.pipe(Schema.minLength(1)),
  description: Schema.optional(Schema.String),
  section_id: Schema.optional(Schema.String.pipe(Schema.minLength(1))),
});
export type CreateAgentInput = typeof CreateAgentInput.Type;

export const UpdateAgentInput = Schema.Struct({
  agent_id: Schema.String.pipe(Schema.minLength(1)),
  name: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
});
export type UpdateAgentInput = typeof UpdateAgentInput.Type;

export const CreateChannelInput = Schema.Struct({
  name: Schema.String.pipe(Schema.minLength(1)),
  member_ids: Schema.Array(Schema.String.pipe(Schema.minLength(1))).pipe(Schema.minItems(1)),
});
export type CreateChannelInput = typeof CreateChannelInput.Type;

export const UpdateChannelInput = Schema.Struct({
  channel_id: Schema.String.pipe(Schema.minLength(1)),
  add_member_ids: Schema.optional(Schema.Array(Schema.String.pipe(Schema.minLength(1)))),
  remove_member_ids: Schema.optional(Schema.Array(Schema.String.pipe(Schema.minLength(1)))),
});
export type UpdateChannelInput = typeof UpdateChannelInput.Type;

export const AgentImageInput = Schema.Struct({
  url: Schema.String.pipe(Schema.minLength(1)),
  alt: Schema.optional(Schema.String),
});
export type AgentImageInput = typeof AgentImageInput.Type;

export const SendToAgentInput = Schema.Struct({
  target_id: Schema.String.pipe(Schema.minLength(1)),
  message: Schema.String.pipe(Schema.minLength(1)),
  images: Schema.optional(Schema.Array(AgentImageInput)),
  priority: Schema.optional(Schema.Boolean),
});
export type SendToAgentInput = typeof SendToAgentInput.Type;

export const AgentSendToUserInput = Schema.Struct({
  type: Schema.Literal(
    "text",
    "attachment",
    "widget",
    "secret-request",
    "computer-handoff",
    "user-form",
    "external-draft",
    "imessage-send",
    "bot-template"
  ),
  form: Schema.optional(Schema.Unknown),
  draft: Schema.optional(Schema.Unknown),
  imessage: Schema.optional(Schema.Unknown),
  template: Schema.optional(Schema.Unknown),
  end_turn: Schema.optional(Schema.Boolean),
  content: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  alt: Schema.optional(Schema.String),
  images: Schema.optional(
    Schema.Array(
      Schema.Struct({
        url: Schema.String,
        alt: Schema.optional(Schema.String),
      })
    )
  ),
  reply_to: Schema.optional(Schema.String),
  channel: Schema.optional(Schema.String),
  to: Schema.optional(Schema.Literal("dm")),
  widget: Schema.optional(
    Schema.Struct({
      prompt: Schema.String,
      helpText: Schema.optional(Schema.String),
      multiSelect: Schema.optional(Schema.Boolean),
      allowCustom: Schema.optional(Schema.Boolean),
      dismissOnMoveOn: Schema.optional(Schema.Boolean),
      options: Schema.Array(
        Schema.Struct({
          label: Schema.String,
          value: Schema.optional(Schema.String),
          description: Schema.optional(Schema.String),
          style: Schema.optional(Schema.Literal("default", "primary", "danger")),
        })
      ).pipe(Schema.minItems(1), Schema.maxItems(6)),
    })
  ),
  secret: Schema.optional(
    Schema.Struct({
      label: Schema.String,
      name: Schema.optional(Schema.String),
      scope: Schema.optional(Schema.Literal("bot", "personal")),
      connector: Schema.optional(Schema.String),
      field: Schema.optional(Schema.String),
      description: Schema.optional(Schema.String),
    })
  ),
  computerHandoff: Schema.optional(
    Schema.Struct({
      reason: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(1_000)),
      category: Schema.optional(Schema.String),
      domain: Schema.optional(Schema.String),
      idpDomain: Schema.optional(Schema.String),
    })
  ),
});
export type AgentSendToUserInput = typeof AgentSendToUserInput.Type;

/** Safe renderer-facing shape parsed from channel-message metadata. */
export interface RichMessageWidgetOption {
  label: string;
  value?: string;
  description?: string;
  style?: "default" | "primary" | "danger";
}

export interface RichMessageWidget {
  prompt: string;
  helpText?: string;
  options: RichMessageWidgetOption[];
  multiSelect?: boolean;
  allowCustom?: boolean;
  dismissOnMoveOn?: boolean;
}

export interface RichMessageSecretRequest {
  label: string;
  description?: string;
  name?: string;
  scope?: "bot" | "personal";
  connector?: string;
  field?: string;
}

export interface RichMessageComputerHandoff {
  reason: string;
  category?: string;
  domain?: string;
  idpDomain?: string;
}

export type RichMessageComputerHandoffState =
  | "requested"
  | "active"
  | "completed"
  | "skipped"
  | "dismissed";

/** Renderer-safe snapshot for a shareable Bot/template card. */
export interface RichMessageCloudAgent {
  id?: string;
  sourceBotId?: string;
  name: string;
  title?: string;
  description?: string;
  instructions?: string;
  icon?: string;
  color: string;
  status: "draft" | "published";
}

export const WidgetResponseInput = Schema.Struct({
  value: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(20_000)),
  clientId: Schema.String.pipe(Schema.minLength(8), Schema.maxLength(120)),
});
export type WidgetResponseInput = typeof WidgetResponseInput.Type;

export const WidgetDismissInput = Schema.Struct({
  clientId: Schema.String.pipe(Schema.minLength(8), Schema.maxLength(120)),
});
export type WidgetDismissInput = typeof WidgetDismissInput.Type;

export const SecretSubmissionInput = Schema.Struct({
  value: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(64_000)),
  clientId: Schema.String.pipe(Schema.minLength(8), Schema.maxLength(120)),
});
export type SecretSubmissionInput = typeof SecretSubmissionInput.Type;

export const ComputerHandoffMutationInput = Schema.Struct({
  action: Schema.Literal("start", "complete", "skip", "dismiss"),
  clientId: Schema.String.pipe(Schema.minLength(8), Schema.maxLength(120)),
});
export type ComputerHandoffMutationInput = typeof ComputerHandoffMutationInput.Type;

export interface RichMessageMutationView {
  accepted: boolean;
  message: ChannelMessageView;
  runId: string | null;
}

export const AdminBroadcastInput = Schema.Struct({
  clientId: Schema.String.pipe(Schema.minLength(8), Schema.maxLength(120)),
  message: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(20_000)),
  botIds: Schema.optional(
    Schema.Array(
      Schema.String.pipe(
        Schema.pattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
      )
    ).pipe(Schema.maxItems(100))
  ),
});
export type AdminBroadcastInput = typeof AdminBroadcastInput.Type;

export const ReactToMessageInput = Schema.Struct({
  message_address: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(120)),
  emoji: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(16)),
});
export type ReactToMessageInput = typeof ReactToMessageInput.Type;

/** Per-call Shell and AwaitShell wait caps: computerUse workers get the longer one. */
export const SHELL_WAIT_CAP_MS = 780_000;
export const GRAPHICAL_SHELL_WAIT_CAP_MS = 3_480_000;

export const ShellToolInput = Schema.Struct({
  command: Schema.String,
  block_until_ms: Schema.optional(
    Schema.Number.pipe(Schema.finite(), Schema.greaterThanOrEqualTo(0))
  ),
  description: Schema.optional(Schema.String),
  working_directory: Schema.optional(Schema.String),
  machineId: Schema.optional(Schema.String),
});
export type ShellToolInput = typeof ShellToolInput.Type;

export const AwaitShellInput = Schema.Struct({
  shell_id: Schema.optional(Schema.String.pipe(Schema.minLength(1))),
  block_until_ms: Schema.optional(Schema.Number.pipe(Schema.between(0, 7_140_000))),
  pattern: Schema.optional(Schema.String),
  machineId: Schema.optional(Schema.String),
});
export type AwaitShellInput = typeof AwaitShellInput.Type;

export const ReadToolInput = Schema.Struct({
  path: Schema.String,
  offset: Schema.optional(Schema.Number.pipe(Schema.int())),
  limit: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.greaterThan(0))),
  machineId: Schema.optional(Schema.String),
});
export type ReadToolInput = typeof ReadToolInput.Type;

export const GetDynamicToolsInput = Schema.Struct({
  namespace: Schema.optional(Schema.String),
  pattern: Schema.optional(Schema.String),
  toolName: Schema.optional(Schema.String),
});
export type GetDynamicToolsInput = typeof GetDynamicToolsInput.Type;

export const CallDynamicToolInput = Schema.Struct({
  namespace: Schema.String,
  toolName: Schema.String,
  arguments: Schema.optional(
    Schema.Union(Schema.Record({ key: Schema.String, value: Schema.Unknown }), Schema.String)
  ),
});
export type CallDynamicToolInput = typeof CallDynamicToolInput.Type;

export const PluginToolDescriptor = Schema.Struct({
  connectionId: Schema.String,
  name: Schema.String,
  description: Schema.String,
  inputSchema: Schema.Record({ key: Schema.String, value: Schema.Unknown }),
  source: Schema.String,
  /** The server declares that the tool only reads. */
  readOnly: Schema.optional(Schema.Boolean),
});
export type PluginToolDescriptor = typeof PluginToolDescriptor.Type;

export const PluginDynamicNamespace = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  namespaceStatus: Schema.Literal("ready", "needsAuth", "error", "loading"),
  /** Why the connection is not ready and how to recover, for the agent to relay. */
  statusMessage: Schema.optional(Schema.String),
  tools: Schema.Array(PluginToolDescriptor),
  fileTransfers: Schema.optional(
    Schema.Struct({ upload: Schema.Boolean, download: Schema.Boolean })
  ),
});
export type PluginDynamicNamespace = typeof PluginDynamicNamespace.Type;

export const InstallPluginInput = Schema.Struct({
  pluginKey: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(160)),
  values: Schema.optional(
    Schema.Record({
      key: Schema.String,
      value: Schema.Union(Schema.String, Schema.Number, Schema.Boolean),
    })
  ),
});
export type InstallPluginInput = typeof InstallPluginInput.Type;

export const UpdatePluginEnvironmentInput = Schema.Struct({
  values: Schema.Record({ key: Schema.String, value: Schema.String }),
});
export type UpdatePluginEnvironmentInput = typeof UpdatePluginEnvironmentInput.Type;

export const AddCustomMcpInput = Schema.Struct({
  name: Schema.String.pipe(Schema.minLength(2), Schema.maxLength(100)),
  url: Schema.optional(Schema.String.pipe(Schema.minLength(8), Schema.maxLength(2_000))),
  command: Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(500))),
  args: Schema.optional(Schema.Array(Schema.String.pipe(Schema.maxLength(2_000)))),
  cwd: Schema.optional(Schema.String.pipe(Schema.maxLength(2000))),
  env: Schema.optional(Schema.Record({ key: Schema.String, value: Schema.String })),
  headers: Schema.optional(Schema.Record({ key: Schema.String, value: Schema.String })),
  auth: Schema.optional(Schema.Literal("none", "token", "oauth")),
  alias: Schema.optional(Schema.String.pipe(Schema.minLength(2), Schema.maxLength(80))),
});
export type AddCustomMcpInput = typeof AddCustomMcpInput.Type;

export const ConnectPluginInput = Schema.Struct({
  alias: Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(80))),
});
export type ConnectPluginInput = typeof ConnectPluginInput.Type;

export const ConfigurePluginConnectionInput = Schema.Struct({
  token: Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(20_000))),
  headers: Schema.optional(Schema.Record({ key: Schema.String, value: Schema.String })),
  clientId: Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(1_000))),
  clientSecret: Schema.optional(Schema.String.pipe(Schema.maxLength(10_000))),
  scope: Schema.optional(Schema.String.pipe(Schema.maxLength(4_000))),
});
export type ConfigurePluginConnectionInput = typeof ConfigurePluginConnectionInput.Type;

export const RenamePluginAccountInput = Schema.Struct({
  alias: Schema.String.pipe(Schema.minLength(2), Schema.maxLength(80)),
});
export type RenamePluginAccountInput = typeof RenamePluginAccountInput.Type;

/** Which Bot receives a messaging connection's inbound chat, and whether it is on (specs/009). */
export const PutExternalMessagingInput = Schema.Struct({
  enabled: Schema.Boolean,
  botId: Schema.UUID,
  /** Daily nudge that keeps a platform's reply window open. Omitted: leave it as it is. */
  reminder: Schema.optional(
    Schema.Struct({
      enabled: Schema.Boolean,
      /** Local time of day, `HH:MM`. */
      time: Schema.String.pipe(Schema.pattern(/^([01][0-9]|2[0-3]):[0-5][0-9]$/)),
    })
  ),
});
export type PutExternalMessagingInput = typeof PutExternalMessagingInput.Type;

/** Diagnostics for one messaging binding. No cursor, lease or retry bookkeeping is exposed. */
export interface ExternalMessagingBindingView {
  enabled: boolean;
  botId: string;
  inboundPolicy: string;
  status: string;
  lastPolledAt: string | null;
  lastAcceptedAt: string | null;
  lastErrorCode: string | null;
  lastErrorAt: string | null;
  consecutiveFailures: number;
  rejectedCounts: Record<string, number>;
  reminder: {
    enabled: boolean;
    time: string;
    lastSentAt: string | null;
    lastOutcome: "sent" | "failed" | "uncertain" | null;
  };
}

export interface ExternalMessagingView {
  supported: boolean;
  /** The platform limits how long after the person last wrote it accepts a reply (hours), if it does. */
  replyWindowHours: number | null;
  platform: string | null;
  binding: ExternalMessagingBindingView | null;
}

/** Delivery state mirrored onto a Bot message sent into an `external_dm` chat. */
export interface ExternalDeliveryState {
  id: string;
  status: "pending" | "sending" | "sent" | "failed" | "uncertain";
  code: string | null;
}

export const SetMcpInstructionsInput = Schema.Struct({
  instructions: Schema.String,
});
export type SetMcpInstructionsInput = typeof SetMcpInstructionsInput.Type;

export interface PluginCatalogToolView {
  name: string;
  description: string;
  risk: "read" | "write" | "destructive";
}

export interface PluginCatalogConnectionView {
  key: string;
  name: string;
  transport: "http" | "stdio" | "builtin";
  auth: "none" | "oauth" | "token";
  tools: PluginCatalogToolView[];
}

export interface PluginCatalogSkillView {
  name: string;
  description: string;
}

export type {
  PluginField as PluginCatalogSetupFieldView,
  PluginField as PluginSetupFieldView,
  PluginSetup as PluginSetupView,
} from "@outcomego/plugin-sdk";
import type {
  PluginField as PluginCatalogSetupFieldView,
  PluginField as PluginSetupFieldView,
  PluginSetup as PluginSetupView,
} from "@outcomego/plugin-sdk";
import type { PluginWorkWebhookView } from "./plugin-management";
export * from "./plugin-management";

export interface PluginDeviceLinkView {
  sessionId: string;
  qrCodeDataUrl: string | null;
  expiresAt: number;
  sessionExpiresAt?: number;
  challengeGeneration?: number;
  instructions: string;
}

export interface PluginCatalogItemView {
  key: string;
  version: string;
  name: string;
  description: string;
  publisher: string;
  category: string;
  featured: boolean;
  installed: boolean;
  components: Array<"skills" | "mcp" | "rules" | "commands" | "agents" | "hooks">;
  connections: PluginCatalogConnectionView[];
  skills: PluginCatalogSkillView[];
  homepageUrl: string | null;
  sourceUrl: string | null;
  sourceRevision: string | null;
  logoUrl: string | null;
  installationSteps?: string[];
  usageTips?: Array<{ title: string; prompt: string }>;
  setupFields: PluginCatalogSetupFieldView[];
  setup: PluginSetupView | null;
}

export interface PluginConnectionView extends PluginWorkWebhookView {
  deviceLink?: PluginDeviceLinkView | null;
  id: string;
  revision: string;
  pluginKey: string;
  connectorKey: string;
  name: string;
  alias: string;
  transport: "http" | "stdio" | "builtin";
  auth: "none" | "oauth" | "token";
  status: "disconnected" | "needs_auth" | "ready" | "error" | "revoked";
  statusMessage: string | null;
  instructions: string;
  authorizationUrl: string | null;
  authorizationExpiresAt?: string | null;
  oauthRedirectUrl: string | null;
  oauthCallbackMode?: "desktop" | "server" | "manual";
  manualCallbackSupported?: boolean;
  setupPhase?:
    | "provider_setup_required"
    | "ready_to_authorize"
    | "ready_to_connect"
    | "authorization_pending"
    | "validation_failed"
    | "connected";
  oauthLoopbackPort?: number;
  canAuthenticate: boolean;
  configured: boolean;
  command: string | null;
  tools: PluginCatalogToolView[];
}

export interface EnterprisePluginGovernanceSummaryView {
  managed: boolean;
  enforcementMode: "hub_allowlist_default_deny";
  policyStatus: "synced" | "unavailable";
  policyVersion: number | null;
  allowCustomMcp: boolean;
  allowCustomPluginSources: boolean;
  message?: string;
}

export interface PluginInstallEnterpriseGovernanceView {
  state: "allowed" | "revoked" | "policy_unavailable";
  reason?: string;
  usageGuidelines?: string;
  canUninstall: boolean;
}

export interface PluginInstallView {
  catalog?: PluginCatalogItemView;
  packageDigest?: string;
  id: string;
  pluginKey: string;
  version: string;
  name: string;
  description: string;
  publisher: string;
  status: "installed" | "error";
  installedAt: string;
  hasSkills: boolean;
  /** Environment variable names whose setup secrets are stored; never their values. */
  configuredEnvironment: string[];
  connections: PluginConnectionView[];
  enterpriseGovernance?: PluginInstallEnterpriseGovernanceView;
}

export interface PluginActivityView {
  id: string;
  pluginKey: string | null;
  connectionId: string | null;
  botId: string | null;
  kind: string;
  summary: string;
  createdAt: string;
}

export interface PluginSettingsView {
  catalog: PluginCatalogItemView[];
  installs: PluginInstallView[];
  botCount: number;
  activity: PluginActivityView[];
  enterprisePluginGovernance?: EnterprisePluginGovernanceSummaryView;
}

export interface PluginConnectionStatusView extends PluginWorkWebhookView {
  deviceLink?: PluginDeviceLinkView | null;
  oauthCallbackMode?: PluginConnectionView["oauthCallbackMode"];
  setupPhase?: PluginConnectionView["setupPhase"];
  id: string;
  revision: string;
  status: PluginConnectionView["status"];
  statusMessage: string | null;
  authorizationUrl: string | null;
  authorizationExpiresAt?: string | null;
  configured: boolean;
  tools: PluginCatalogToolView[];
}

export interface PluginConnectionStatusesView {
  connections: PluginConnectionStatusView[];
}

export const ScreenActionInput = Schema.Union(
  Schema.Struct({
    action: Schema.Literal("move"),
    x: Schema.Number.pipe(Schema.int(), Schema.between(0, 1279)),
    y: Schema.Number.pipe(Schema.int(), Schema.between(0, 799)),
  }),
  Schema.Struct({
    action: Schema.Literal("click"),
    x: Schema.Number.pipe(Schema.int(), Schema.between(0, 1279)),
    y: Schema.Number.pipe(Schema.int(), Schema.between(0, 799)),
    button: Schema.optional(Schema.Literal("left", "middle", "right")),
    double: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literal("drag"),
    path: Schema.Array(
      Schema.Struct({
        x: Schema.Number.pipe(Schema.int(), Schema.between(0, 1279)),
        y: Schema.Number.pipe(Schema.int(), Schema.between(0, 799)),
      })
    ).pipe(Schema.minItems(2), Schema.maxItems(100)),
    button: Schema.optional(Schema.Literal("left", "middle", "right")),
  }),
  Schema.Struct({
    action: Schema.Literal("type"),
    text: Schema.String.pipe(Schema.maxLength(10_000)),
  }),
  Schema.Struct({
    action: Schema.Literal("key"),
    keys: Schema.Array(
      Schema.String.pipe(
        Schema.minLength(1),
        Schema.maxLength(40),
        Schema.pattern(/^[A-Za-z0-9_+-]+$/)
      )
    ).pipe(Schema.minItems(1), Schema.maxItems(12)),
  }),
  Schema.Struct({
    action: Schema.Literal("scroll"),
    deltaY: Schema.Number.pipe(Schema.int(), Schema.between(-20, 20)),
  }),
  Schema.Struct({
    action: Schema.Literal("open_app"),
    app: Schema.Literal("chromium", "thunar", "terminal"),
  }),
  Schema.Struct({
    action: Schema.Literal("wait"),
    ms: Schema.Number.pipe(Schema.int(), Schema.between(0, 10_000)),
  })
);
export type ScreenActionInput = typeof ScreenActionInput.Type;

export const ScreenClipboardInput = Schema.Union(
  Schema.Struct({
    action: Schema.Literal("paste"),
    text: Schema.String.pipe(Schema.maxLength(1_000_000)),
    shift: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literal("copy", "cut"),
    shift: Schema.optional(Schema.Boolean),
  })
);
export type ScreenClipboardInput = typeof ScreenClipboardInput.Type;
export interface ScreenClipboardView {
  text?: string;
}

const ComputerUseActionName = Schema.Literal(
  "screenshot",
  "click",
  "move",
  "drag",
  "type",
  "key",
  "scroll",
  "wait"
);
const ComputerUseModifier = Schema.String.pipe(
  Schema.filter((value) =>
    value
      .split("+")
      .every((key) => ["ctrl", "alt", "shift", "meta", "super"].includes(key.toLowerCase()))
  )
);
const ComputerUsePoint = Schema.Struct({
  x: Schema.Number.pipe(Schema.int(), Schema.greaterThanOrEqualTo(0)),
  y: Schema.Number.pipe(Schema.int(), Schema.greaterThanOrEqualTo(0)),
});
const ComputerUseActionFields = {
  action: ComputerUseActionName,
  x: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.greaterThanOrEqualTo(0))),
  y: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.greaterThanOrEqualTo(0))),
  x2: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.greaterThanOrEqualTo(0))),
  y2: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.greaterThanOrEqualTo(0))),
  path: Schema.optional(Schema.Array(ComputerUsePoint)),
  text: Schema.optional(Schema.String),
  key: Schema.optional(Schema.String),
  button: Schema.optional(Schema.Literal("left", "right", "middle")),
  count: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.between(1, 3))),
  modifiers: Schema.optional(ComputerUseModifier),
  direction: Schema.optional(Schema.Literal("up", "down", "left", "right")),
  amount: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.greaterThanOrEqualTo(1))),
  durationMs: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.between(0, 30_000))),
  holdDurationMs: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.between(1, 30_000))),
};

const validComputerUseAction = (input: {
  action: typeof ComputerUseActionName.Type;
  x?: number;
  y?: number;
  x2?: number;
  y2?: number;
  path?: ReadonlyArray<{ x: number; y: number }>;
  text?: string;
  key?: string;
  direction?: "up" | "down" | "left" | "right";
  durationMs?: number;
  holdDurationMs?: number;
  count?: number;
  modifiers?: string;
}): boolean => {
  if (
    input.holdDurationMs !== undefined &&
    (input.action !== "click" || (input.count ?? 1) > 1 || input.modifiers !== undefined)
  )
    return false;
  const coordinatePair = (input.x === undefined) === (input.y === undefined);
  switch (input.action) {
    case "screenshot":
      return true;
    case "click":
    case "move":
      return coordinatePair;
    case "drag":
      return Boolean(
        (input.path && input.path.length >= 2) ||
          (input.x !== undefined &&
            input.y !== undefined &&
            input.x2 !== undefined &&
            input.y2 !== undefined)
      );
    case "type":
      return input.text !== undefined;
    case "key":
      return input.key !== undefined;
    case "scroll":
      return coordinatePair && input.direction !== undefined;
    case "wait":
      return input.durationMs !== undefined;
  }
};

export const ComputerUseActionInput = Schema.Struct(ComputerUseActionFields).pipe(
  Schema.filter(validComputerUseAction, {
    message: () => "Invalid fields for the selected Computer action",
  })
);
export type ComputerUseActionInput = typeof ComputerUseActionInput.Type;

export const ComputerUseInput = Schema.Struct({
  ...ComputerUseActionFields,
  then: Schema.optional(
    Schema.Array(ComputerUseActionInput).pipe(
      Schema.minItems(1),
      Schema.maxItems(9),
      Schema.filter((actions) => actions.every((action) => action.action !== "screenshot"), {
        message: () => "Batched follow-up actions cannot take intermediate screenshots",
      })
    )
  ),
  description: Schema.optional(Schema.String),
}).pipe(
  Schema.filter(validComputerUseAction, {
    message: () => "Invalid fields for the selected Computer action",
  })
);
export type ComputerUseInput = typeof ComputerUseInput.Type;

/**
 * `renew` marks a heartbeat: it extends a lease the user already holds and never acquires one,
 * so a late heartbeat cannot revive a released or idle-expired lease. A heartbeat does not count
 * as user activity; the computer releases the lease after five minutes without real input.
 */
export const ScreenTakeoverInput = Schema.Struct({
  active: Schema.Boolean,
  // Compatibility for old clients; never extends a persistent control session.
  renew: Schema.optional(Schema.Boolean),
  controlId: Schema.optional(Schema.String.pipe(Schema.pattern(/^[a-zA-Z0-9:_-]{1,128}$/))),
  generation: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.nonNegative())),
  force: Schema.optional(Schema.Boolean),
});
export type ScreenTakeoverInput = typeof ScreenTakeoverInput.Type;

export const ScreenControlIdentity = Schema.Struct({
  controlId: Schema.optional(Schema.String.pipe(Schema.pattern(/^[a-zA-Z0-9:_-]{1,128}$/))),
  generation: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.nonNegative())),
});
export type ScreenControlIdentity = typeof ScreenControlIdentity.Type;

export const ScreenPauseInput = Schema.Struct({ paused: Schema.Boolean });
export type ScreenPauseInput = typeof ScreenPauseInput.Type;

export interface ScreenVncSessionView {
  path: string;
  protocols: string[];
  password: string;
}

export interface ComputerControlSession {
  id: string;
  generation: number;
}

export interface ScreenStatusView {
  botId: string;
  state: "starting" | "ready" | "failed";
  width: number;
  height: number;
  display: number;
  viewerUrl: string;
  humanTakeover: boolean;
  /** Present on servers supporting persistent control; optional for older servers. */
  controlPending?: boolean;
  controlSession?: ComputerControlSession | null;
  agentInputPaused: boolean;
  apps: Array<"chromium" | "thunar" | "terminal">;
  browserProfileScope: "computer";
  browserSessionScope: "computer";
  browserSessionMechanism: "shared-profiles";
  browserStateCoverage: Array<
    | "cookies"
    | "local-storage"
    | "indexed-db"
    | "service-workers"
    | "cache-storage"
    | "extensions"
    | "saved-passwords"
    | "client-certificates"
    | "settings"
    | "bookmarks"
    | "history"
  >;
  browserTargetRouting: "bot-owned-tabs";
}

export const SEND_TO_AGENT_TOOL = cursorTool("SendToAgent");

export const SEND_TO_USER_TOOL = nativeTool("SendToUser");
export const REACT_TO_MESSAGE_TOOL = nativeTool("ReactToMessage");
export const SHELL_TOOL = nativeTool("Shell");
export const READ_TOOL = nativeTool("Read");
/** Looked up in the cursor namespace, as in the reference, rather than called directly. */
export const LIST_MACHINES_TOOL = { type: "function" as const, ...referenceTool("ListMachines") };
export const GET_DYNAMIC_TOOLS_TOOL = nativeTool("GetDynamicTools");
export const CALL_DYNAMIC_TOOL_TOOL = nativeTool("CallDynamicTool");

export const CHECK_SUBAGENT_TOOL = cursorTool("CheckSubagent");
export const CREATE_AGENT_TOOL = cursorTool("CreateAgent");
export const CREATE_CHANNEL_TOOL = cursorTool("CreateChannel");
export const MESSAGE_SUBAGENT_TOOL = cursorTool("MessageSubagent");
export const REQUEST_BOX_HELP_TOOL = cursorTool("request_box_help");
export const STOP_SUBAGENT_TOOL = cursorTool("StopSubagent");
export const TASK_TOOL = cursorTool("Task");
export const WAKE_PARENT_TOOL = cursorTool("WakeParent");
export const TODO_WRITE_TOOL = cursorTool("TodoWrite");
export const UPDATE_AGENT_TOOL = cursorTool("UpdateAgent");
export const AWAIT_SHELL_TOOL = cursorTool("AwaitShell");
export const UPDATE_CHANNEL_TOOL = cursorTool("UpdateChannel");

export const RequestBoxHelpInput = Schema.Struct({
  reason: Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(1_000))),
  instruction: Schema.optional(Schema.String),
  domain: Schema.optional(Schema.String),
  idp_domain: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
});
export type RequestBoxHelpInput = typeof RequestBoxHelpInput.Type;

/** profile and journal are the bot's own memory; shared_profile and shared_journal are its shard of shared user memory. */
export const MemoryType = Schema.Literal("profile", "journal", "shared_profile", "shared_journal");
export type MemoryType = typeof MemoryType.Type;

/** The shared durable-state handler's input. Each state tool is one fixed target of it. */
export const UpdateStateInput = Schema.Struct({
  target: Schema.Literal("memory", "routine", "skill", "profile", "settings", "channel", "avatar"),
  action: Schema.Literal(
    "write",
    "forget",
    "replace",
    "retire",
    "create",
    "get",
    "update",
    "pause",
    "resume",
    "delete",
    "set",
    "disconnect",
    "clear"
  ),
  fact: Schema.optional(Schema.String.pipe(Schema.minLength(1))),
  type: Schema.optional(MemoryType),
  id: Schema.optional(Schema.String.pipe(Schema.minLength(1))),
  name: Schema.optional(Schema.String.pipe(Schema.minLength(1))),
  title: Schema.optional(Schema.String),
  avatar_shape: Schema.optional(Schema.String.pipe(Schema.minLength(1))),
  avatar_color: Schema.optional(
    Schema.Union(
      Schema.Literal(...BOT_AVATAR_COLOR_NAMES),
      Schema.String.pipe(Schema.pattern(/^#[0-9a-fA-F]{6}$/))
    )
  ),
  description: Schema.optional(Schema.String),
  identity: Schema.optional(Schema.String),
  identity_append: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
  prompt: Schema.optional(Schema.String.pipe(Schema.minLength(1))),
  schedule: Schema.optional(Schema.String.pipe(Schema.minLength(1))),
  trigger: Schema.optional(Schema.Unknown),
  webhook: Schema.optional(
    Schema.Struct({
      publicUrl: Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(2_000))),
      key: Schema.optional(Schema.String.pipe(Schema.minLength(16), Schema.maxLength(16_000))),
    })
  ),
  enabled: Schema.optional(Schema.Boolean),
  body: Schema.optional(Schema.String.pipe(Schema.minLength(1))),
  notify_on_updates: Schema.optional(Schema.Boolean),
  drafting_disabled: Schema.optional(Schema.Boolean),
  platform: Schema.optional(Schema.String.pipe(Schema.minLength(1))),
  path: Schema.optional(Schema.String.pipe(Schema.minLength(1))),
});
export type UpdateStateInput = typeof UpdateStateInput.Type;

const optionalText = Schema.optional(Schema.String.pipe(Schema.minLength(1)));

export const UpdateMemoryToolInput = Schema.Struct({
  action: Schema.Literal("write", "forget", "replace"),
  fact: Schema.String.pipe(Schema.minLength(1)),
  type: MemoryType,
  id: Schema.optional(Schema.String.pipe(Schema.minLength(1))),
  reason: Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(200))),
});
export type UpdateMemoryToolInput = typeof UpdateMemoryToolInput.Type;

export const UpdateRoutineToolInput = Schema.Struct({
  action: Schema.Literal("create", "get", "update", "pause", "resume", "delete"),
  id: optionalText,
  name: optionalText,
  prompt: optionalText,
  schedule: optionalText,
  trigger: Schema.optional(Schema.Unknown),
  webhook: Schema.optional(
    Schema.Struct({
      publicUrl: Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(2_000))),
      key: Schema.optional(Schema.String.pipe(Schema.minLength(16), Schema.maxLength(16_000))),
    })
  ),
  enabled: Schema.optional(Schema.Boolean),
});
export type UpdateRoutineToolInput = typeof UpdateRoutineToolInput.Type;

export const UpdateSkillToolInput = Schema.Struct({
  action: Schema.Literal("write", "delete"),
  id: optionalText,
  name: optionalText,
  description: Schema.optional(Schema.String),
  body: optionalText,
});
export type UpdateSkillToolInput = typeof UpdateSkillToolInput.Type;

const profileToolFields = {
  name: optionalText,
  description: Schema.optional(Schema.String),
  title: Schema.optional(Schema.String),
  avatar_shape: optionalText,
  avatar_color: UpdateStateInput.fields.avatar_color,
  notify_on_updates: Schema.optional(Schema.Boolean),
  drafting_disabled: Schema.optional(Schema.Boolean),
};

const boundedIdentityText = Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(BOT_IDENTITY_MAX_LENGTH)));
export const UpdateProfileToolInput = Schema.Struct({
  ...profileToolFields,
  identity: boundedIdentityText,
  identity_append: boundedIdentityText,
});
export type UpdateProfileToolInput = typeof UpdateProfileToolInput.Type;

export const UpdateProfileInvocationInput = Schema.Struct({
  ...profileToolFields,
  identity: UpdateStateInput.fields.identity,
  identity_append: UpdateStateInput.fields.identity_append,
});

export const UpdateComputerNetworkPolicyInput = Schema.Union(
  Schema.Struct({ approvalId: Schema.String.pipe(Schema.pattern(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i)) }),
  Schema.Struct({
    mode: Schema.Literal("lan", "allowlist"),
    rules: Schema.Array(Schema.Struct({
      address: Schema.String,
      port: Schema.Union(
        Schema.Number.pipe(Schema.int(), Schema.between(1, 65535)),
        Schema.String.pipe(Schema.maxLength(11), Schema.pattern(/^\d{1,5}(?:-\d{1,5})?$/), Schema.filter((value) => {
          const [first, last] = (value.includes("-") ? value.split("-") : [value, value]).map(Number);
          return first! >= 1 && first! <= last! && last! <= 65535;
        }, { message: () => "Use an ascending TCP port range from 1 to 65535." }))
      ),
      label: Schema.optional(Schema.String.pipe(Schema.maxLength(120))),
    })).pipe(Schema.maxItems(128)),
  })
);

export const UpdateAvatarToolInput = Schema.Struct({
  action: Schema.Literal("set", "clear"),
  path: optionalText,
});
export type UpdateAvatarToolInput = typeof UpdateAvatarToolInput.Type;

export const DisconnectChannelToolInput = Schema.Struct({
  platform: Schema.String.pipe(Schema.minLength(1)),
});
export type DisconnectChannelToolInput = typeof DisconnectChannelToolInput.Type;

export const UPDATE_MEMORY_TOOL = nativeTool("UpdateMemory");
export const UPDATE_ROUTINE_TOOL = nativeTool("UpdateRoutine");
export const UPDATE_SKILL_TOOL = cursorTool("UpdateSkill");
export const UPDATE_PROFILE_TOOL = cursorTool("UpdateProfile");
export const UPDATE_COMPUTER_NETWORK_POLICY_TOOL = cursorTool("UpdateComputerNetworkPolicy");
export const UPDATE_AVATAR_TOOL = cursorTool("UpdateAvatar");
export const DISCONNECT_CHANNEL_TOOL = cursorTool("DisconnectChannel");

export const SCREENSHOT_TOOL = nativeTool("Screenshot");

export const COMPUTER_TOOL = {
  type: "function",
  name: "Computer",
  description:
    "Interact with your persistent OutcomeGo Linux graphical screen. Coordinates use the 1280x800 screenshot. Actions are move, click, type, key, scroll, open_app, and wait. Human takeover or emergency stop can temporarily reject input. A successful action returns a fresh screenshot.",
  inputSchema: {
    oneOf: [
      {
        type: "object",
        properties: {
          action: { const: "move" },
          x: { type: "integer", minimum: 0, maximum: 1279 },
          y: { type: "integer", minimum: 0, maximum: 799 },
        },
        required: ["action", "x", "y"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: {
          action: { const: "click" },
          x: { type: "integer", minimum: 0, maximum: 1279 },
          y: { type: "integer", minimum: 0, maximum: 799 },
          button: { type: "string", enum: ["left", "middle", "right"] },
          double: { type: "boolean" },
        },
        required: ["action", "x", "y"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: {
          action: { const: "type" },
          text: { type: "string", maxLength: 10000 },
        },
        required: ["action", "text"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: {
          action: { const: "key" },
          keys: {
            type: "array",
            minItems: 1,
            maxItems: 12,
            items: { type: "string", pattern: "^[A-Za-z0-9_+-]+$" },
          },
        },
        required: ["action", "keys"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: {
          action: { const: "scroll" },
          deltaY: { type: "integer", minimum: -20, maximum: 20 },
        },
        required: ["action", "deltaY"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: {
          action: { const: "open_app" },
          app: { type: "string", enum: ["chromium", "thunar", "terminal"] },
        },
        required: ["action", "app"],
        additionalProperties: false,
      },
      {
        type: "object",
        properties: {
          action: { const: "wait" },
          ms: { type: "integer", minimum: 0, maximum: 10000 },
        },
        required: ["action", "ms"],
        additionalProperties: false,
      },
    ],
  },
} as const;

export const COMPUTER_USE_TOOL = { type: "function", ...referenceTool("Computer") };

export const DynamicToolCallRequest = Schema.Struct({
  runId: Schema.String,
  botId: Schema.String,
  conversationId: Schema.String,
  channelId: Schema.String,
  deliveryId: Schema.NullOr(Schema.String),
  tool: Schema.String,
  arguments: Schema.Unknown,
  callId: Schema.String,
});
export type DynamicToolCallRequest = typeof DynamicToolCallRequest.Type;

/** Images a turn shows the model inline: every photo a message can carry, as in the reference. */
export const MAX_TURN_INLINE_IMAGES = CLIENT_CAPABILITIES.uploads.maxAttachmentsPerMessage;
/** Raw image bytes a turn sends inline. Base64 grows them by a third, and the computer's server
 * refuses request bodies over Bun's 128 MiB default, so a turn stops adding images before that. */
export const MAX_TURN_INLINE_IMAGE_BYTES = 80 * 1024 * 1024;
export const ComputerTurnRequest = Schema.Struct({
  runId: Schema.String,
  /** Stable credential scope shared by a parent turn and its delegated computerUse worker. */
  credentialScopeId: Schema.optional(Schema.String),
  botId: Schema.String,
  contextSessionId: Schema.String,
  screenBotId: Schema.optional(Schema.String),
  conversationId: Schema.String,
  sessionPath: Schema.NullOr(Schema.String),
  content: Schema.String,
  clientMessageId: Schema.String,
  prependMessages: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        content: Schema.String,
        images: Schema.optional(Schema.Array(RuntimeInlineImage)),
      })
    )
  ),
  cwd: Schema.String,
  instructions: Schema.String,
  userInfo: Schema.optional(Schema.NullOr(Schema.String)),
  userInfoEpoch: Schema.optional(Schema.Number),
  connectorInstructions: Schema.optional(Schema.String),
  agentProfileSnapshot: Schema.optional(Schema.Unknown),
  todoUpdate: Schema.optional(Schema.NullOr(Schema.String)),
  resetSelfSummaryCount: Schema.optional(Schema.Boolean),
  requestSource: Schema.optional(RuntimeRequestSource),
  disableHostScreen: Schema.optional(Schema.Boolean),
  /** Set by the worker only for an Outcome sub-thread; routine and ordinary turns omit it. */
  outcomeThread: Schema.optional(Schema.Struct({ workItemId: Schema.String })),
  /** Set by the worker only for a turn of a goal's own thread (specs/004.8, 004.9). */
  goalThread: Schema.optional(
    Schema.Struct({
      threadId: Schema.String,
      outcomeId: Schema.String,
      purpose: OutcomeThreadPurposeSchema,
      planMode: Schema.optional(OutcomePlanMode),
      outcomeRevision: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.positive())),
    })
  ),
  channelId: Schema.String,
  deliveryId: Schema.NullOr(Schema.String),
  runtimeProfile: Schema.optional(Schema.Literal("agent", "subagent")),
  subagentType: Schema.optional(SubagentType),
  taskConfiguration: Schema.optional(Schema.Unknown),
  accessMode: TurnAccessMode,
  borrowedBotId: Schema.optional(Schema.UUID),
  /** The user's IANA time zone; the computer sets the box clock to it before the turn runs. */
  timeZone: Schema.optional(Schema.String),
  /** Goal management can be switched off; without it the turn gets no Outcome tools. */
  outcomesEnabled: Schema.optional(Schema.Boolean),
  /** A member's turn in a group chat: the turn gets the group task board tools (specs/010-群任务看板). */
  groupTasksEnabled: Schema.optional(Schema.Boolean),
  /** A member's turn in a coordinated group: the turn gets the coordination tools (specs/021). */
  groupCoordinationEnabled: Schema.optional(Schema.Boolean),
  /** This bot is the coordinated group's coordinator; coordinator-only tools are offered only then. */
  isGroupCoordinator: Schema.optional(Schema.Boolean),
  /** Set by the worker only when a group room woke this bot; its messages are not a private chat turn, but the opening acknowledgement still applies. */
  groupTurn: Schema.optional(Schema.Boolean),
  model: Schema.String,
  reasoning: Schema.Literal(...PI_REASONING_LEVELS),
  /** Explicit context window cap in tokens configured in Model settings. */
  contextWindowLimit: Schema.optional(Schema.Number.pipe(Schema.int(), Schema.positive())),
  /** Auto-compaction trigger percentage of the effective context window (50–95). */
  compactionThresholdPercent: Schema.optional(
    Schema.Number.pipe(Schema.int(), Schema.between(50, 95))
  ),
  fileAttachments: Schema.optional(Schema.Array(Schema.String)),
  attachmentOwnerBotId: Schema.optional(Schema.String),
  imageGeneration: Schema.optional(TurnImageGeneration),
  images: Schema.optional(
    Schema.Array(RuntimeInlineImage).pipe(Schema.maxItems(MAX_TURN_INLINE_IMAGES))
  ),
  dynamicNamespaces: Schema.optional(Schema.Array(PluginDynamicNamespace)),
  pluginRuntimePackages: Schema.optional(Schema.Array(Schema.Unknown)),
  /** Present only for realtime voice turns: the model that narrates slow tool work aloud. */
  voiceNarration: Schema.optional(
    Schema.Struct({ model: Schema.String, reasoning: Schema.Literal(...PI_REASONING_LEVELS) })
  ),
  /**
   * A turn whose SendToUser sentences are spoken as the model writes them, with no narrator.
   * Set for a room turn that belongs to a realtime voice call, where the message goes to the room.
   */
  voiceSpeech: Schema.optional(Schema.Literal(true)),
  directTextReply: Schema.optional(Schema.Literal(true)),
  replyPreviewAttempt: Schema.optional(Schema.Number),
  runtimeEngine: Schema.optional(Schema.Literal(...RUNTIME_ENGINES)),
  enterprisePolicy: Schema.optional(Schema.Unknown),
  targetComputerContext: Schema.optional(Schema.Unknown),
  retryBudget: Schema.optional(Schema.Unknown),
});
export type ComputerTurnRequest = typeof ComputerTurnRequest.Type;

/** Apps report the zone their device detects; Settings sets or clears (null) an override. */
export const UpdateUserTimeZoneInput = Schema.Struct({
  detectedTimeZone: Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(100))),
  overrideTimeZone: Schema.optional(
    Schema.NullOr(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(100)))
  ),
});
export type UpdateUserTimeZoneInput = typeof UpdateUserTimeZoneInput.Type;

export interface UserTimeZoneView {
  detectedTimeZone: string | null;
  overrideTimeZone: string | null;
  /** The zone in effect: the override, else the detected zone, else UTC. */
  timeZone: string;
}

export const ShellCompletionInput = Schema.Struct({
  automationRunId: Schema.optional(Schema.String),
  machineId: Schema.optional(Schema.String),
  hostShellId: Schema.optional(Schema.String),
  id: Schema.String.pipe(Schema.pattern(/^[a-zA-Z0-9_-]+$/)),
  scope: Schema.String,
  outputPath: Schema.String.pipe(Schema.maxLength(4000)),
  exitCode: Schema.NullOr(Schema.Number),
  error: Schema.optional(Schema.String.pipe(Schema.maxLength(4000))),
  channelId: Schema.optional(Schema.String),
  /** The Shell call's description, else its (redacted) command. */
  title: Schema.optional(Schema.String.pipe(Schema.maxLength(4000))),
});
export type ShellCompletionInput = typeof ShellCompletionInput.Type;

export type ComputerEvent =
  | {
      type: "session.attached";
      runtimeEngine: RuntimeEngine;
      inferenceProvider: string;
      contextSessionId: string;
      sessionId: string;
      sessionPath: string;
      model: string;
    }
  | { type: "turn.started"; turnId: string }
  | { type: "prompt.delivered"; turnId: string }
  | { type: "item.started"; turnId: string; item: unknown }
  | { type: "agent.delta"; turnId: string; itemId: string; delta: string }
  | { type: "item.completed"; turnId: string; item: unknown }
  | {
      type: "context.state";
      contextSessionId: string;
      epoch: number;
      archives: Array<{
        id: string;
        sequence: number;
        reason: string;
        prefixDigest: string;
        summaryDigest: string;
        tokensBefore: number | null;
        tokensAfter: number | null;
        imageCount: number;
        turnCount: number;
        startedAt: string;
        completedAt: string;
      }>;
    }
  | {
      type: "compaction";
      turnId: string;
      contextSessionId: string;
      compactionId: string;
      epoch: number;
      reason: string;
      prefixDigest: string;
      summaryDigest: string;
      tokensBefore: number | null;
      tokensAfter: number | null;
      imageCount: number;
      turnCount: number;
      startedAt: string;
      completedAt: string;
    }
  | {
      type: "runtime.error";
      turnId?: string;
      message: string;
      retrying: boolean;
    }
  | {
      type: "usage.reported";
      turnId?: string;
      invocationId: string;
      runtimeEngine?: RuntimeEngine;
      adapterId?: string | null;
      providerId?: string | null;
      modelId?: string | null;
      usedCloudComputerTool?: boolean;
      usageStatus: UsageStatus;
      inputTokens?: number | null;
      cachedInputTokens?: number | null;
      outputTokens?: number | null;
      reasoningTokens?: number | null;
      mediaUnits?: Record<string, number | undefined> | null;
      occurredAt: string;
    }
  | {
      type: "side_effect.recorded";
      turnId?: string;
      actionId: string;
      actionType: string;
      classification: SideEffectClassification;
      targetSummary?: string;
      externalRef?: string | null;
      status: "pending" | "confirmed" | "failed_no_effect";
      initiatedAt: string;
      resolvedAt?: string | null;
    }
  | {
      type: "turn.completed";
      turnId: string;
      status: string;
      error?: unknown;
      /** Background commands started by this turn are still owed; their completion wakes a later turn. */
      backgroundWorkPending?: boolean;
      pauseReason?: string;
      needsVerification?: boolean;
      budgetAction?: "allow" | "pause";
    };

export interface BotView {
  id: string;
  name: string;
  title: string;
  description: string;
  instructions: string;
  /** Provider-specific TTS voice identifier. Empty means use the server default. */
  voice: string;
  icon: string;
  color: string;
  hasAvatar: boolean;
  notificationsEnabled: boolean;
  imageGenerationEnabled?: boolean;
  hiddenFromSidebar: boolean;
  /** Email and Slack drafts send without a review card. */
  draftingDisabled: boolean;
  /** Addresses this Bot may email without a review card. */
  draftAllowedRecipients: string[];
  defaultDirectory: string;
  status: BotStatus;
  onboardingStatus: OnboardingStatus;
  onboardingVersion: number;
  onboardingCompletedAt: string | null;
  provisioningError: unknown | null;
  createdAt: string;
  updatedAt: string;
  conversationId: string;
  dmChannelId: string;
  /** Per-bot configured model; null/undefined means global model. */
  model?: InferenceModelSelection | null;
  /** Effective model resolved for this bot (bot model or global model). */
  effectiveModel?: ServerInferenceSettings | null;
  /** Latest fallback annotation if the configured bot model failed to resolve. */
  inferenceFallback?: InferenceFallbackRecord | null;
  /** Bound execution environment (computer) ID; null/undefined means follow default computer. */
  assignedComputerId?: string | null;
}

export interface TranscriptEventView {
  schemaVersion: 1;
  id: string;
  botId: string;
  at: string;
  type: "visible_message" | "run_started" | "run_completed" | "run_failed";
  channel: {
    id: string;
    kind: ChannelKind;
    name: string;
  } | null;
  sender: {
    kind: "user" | "agent" | "system";
    botId: string | null;
    name: string;
  } | null;
  content: string | null;
  metadata: Record<string, unknown>;
}

export interface BotTranscriptView {
  botId: string;
  generatedAt: string;
  events: TranscriptEventView[];
}

export interface ChannelMemberView {
  botId: string;
  ordinal: number;
}

export interface ChannelView {
  id: string;
  kind: ChannelKind;
  name: string;
  description: string;
  notificationsMuted?: boolean;
  hasAvatar: boolean;
  directKey: string | null;
  workingDirectory: string | null;
  hiddenFromSidebar?: boolean;
  /** Set on `external_dm` chats: the messaging platform the peer is on, e.g. `wechat`. */
  externalPlatform?: string;
  /** specs/021: absent on older payloads, which are relay groups. */
  groupMode?: GroupMode;
  coordinatorBotId?: string | null;
  wakePolicy?: GroupWakePolicy;
  members: ChannelMemberView[];
  /** Number of unread user-visible agent messages, synchronized across clients. */
  unreadCount?: number;
  notificationState?: ChannelNotificationState;
  createdAt: string;
  updatedAt: string;
}

export interface ChannelMessageView {
  id: string;
  /** Client delivery nonce, retained so optimistic and echoed rows keep one identity. */
  clientId?: string | null;
  sequence: string;
  channelId: string;
  sender: ChannelMessageSender;
  senderBotId: string | null;
  sourceRunId: string | null;
  content: string;
  metadata: unknown;
  createdAt: string;
}

/** The side of an anchor message to load while expanding a context window. */
export type ChannelMessageContextDirection = "before" | "after";

/**
 * Context requests are either centered around the path message (the legacy
 * behavior) or expand one side of that message as a pagination anchor.
 */
export type ChannelMessageContextOptions =
  | {
      direction?: never;
      before?: number;
      after?: number;
      limit?: never;
    }
  | {
      direction: ChannelMessageContextDirection;
      limit?: number;
      before?: never;
      after?: never;
    };

export type MessageDeliveryStatus =
  | "not_found"
  | "pending"
  | "accepted"
  | "rejected"
  | "unknown_durability";

export interface MessageDeliveryStatusView {
  clientId: string;
  status: MessageDeliveryStatus;
  acceptedAtMs: number | null;
  message: ChannelMessageView | null;
  code?: string;
  messageText?: string;
}

/** A bounded, chronological window around or immediately beside one anchor message. */
export interface ChatBranchPage {
  items: Array<{ id: string; messageId: string; title: string; updatedAt: string; running?: boolean }>;
  nextBefore: string | null;
}

export interface ChannelMessageContextView {
  channelId: string;
  targetMessageId: string;
  messages: ChannelMessageView[];
  /** Older reply targets needed to reconstruct branched threads in `messages`. */
  threadContext: ChannelMessageView[];
  /** True only when a pathological reply graph exceeded the server safety cap. */
  threadContextTruncated: boolean;
  /** Sequence of the first returned message; pass it to channel history as `before`. */
  beforeSequence: string;
  /** Sequence of the last returned message. */
  afterSequence: string;
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  revision: string;
}

/** Result of toggling the current user's reaction, including the authoritative message. */
export interface ReactToChannelMessageView {
  messageId: string;
  emoji: string;
  reacted: boolean;
  removed: boolean;
  runId: string | null;
  message: ChannelMessageView;
}

export const SearchResultKind = Schema.Literal(
  "message",
  "bot",
  "channel",
  "file",
  "link",
  "routine"
);
export type SearchResultKind = typeof SearchResultKind.Type;

export const SearchCategory = Schema.Literal(
  "all",
  "messages",
  "bots",
  "channels",
  "files",
  "links",
  "routines"
);
export type SearchCategory = typeof SearchCategory.Type;

export interface SearchResultView {
  id: string;
  kind: SearchResultKind;
  title: string;
  subtitle: string;
  channelId: string | null;
  messageId: string | null;
  botId: string | null;
  url: string | null;
  createdAt: string;
}

export interface SearchResponse {
  query: string;
  results: SearchResultView[];
}

export interface ChannelRoundView {
  id: string;
  channelId: string;
  triggerMessageId: string;
  rootMessageId: string;
  roundIndex: number;
  memberTurnOffset: number;
  initiatorBotId: string | null;
  status: string;
  currentOrdinal: number;
  createdAt: string;
  completedAt: string | null;
}

export interface MessageView {
  id: string;
  conversationId: string;
  runId: string | null;
  role: MessageRole;
  content: string;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export interface RunItemView {
  id: string;
  runId: string;
  kind: RunItemKind;
  status: string;
  title: string | null;
  content: unknown;
  createdAt: string;
  updatedAt: string;
}

export interface RunView {
  id: string;
  botId: string;
  conversationId: string;
  status: RunStatus;
  runtimeTurnId: string | null;
  origin: RunOrigin;
  isFork?: boolean;
  /**
   * This run belongs to a routine's chain. A group routine's member runs
   * carry origin "group" like any member turn, so clients cannot tell
   * scheduled work from the reply being watched by origin alone; the
   * server marks the chain's runs here. Absent on older servers.
   */
  routine?: boolean;
  channelId: string | null;
  deliveryId: string | null;
  error: unknown;
  /** Background shell work this run started has not reported back yet. */
  backgroundWorkPending?: boolean;
  /** Parent request status; private evidence and scope records are not projected. */
  requestState?: "working" | "waiting" | "blocked" | "complete";
  requestNextCheckAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SubagentActivityView {
  /** Immutable Task attempt id. This is runtime state, not a transcript entry. */
  id: string;
  /** Reusable child session id returned by Task. */
  subagentId: string;
  parentBotId: string;
  parentRunId: string;
  parentIsThread?: boolean;
  parentChannelId: string;
  parentToolCallId: string;
  currentRunId: string | null;
  description: string;
  subagentType: SubagentType;
  status: "provisioning" | "queued" | "running" | "waiting" | "completed" | "failed" | "stopped";
  /** Sanitized completion candidate. It is never inserted into chat automatically. */
  summary: string | null;
  errorMessage: string | null;
  startedAt: string | null;
  completedAt: string | null;
  stoppedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Snapshot {
  notificationRouting?: NotificationRouting;
  cursor: string;
  workspace: {
    root: string;
    sharedDirectory: string;
    botsDirectory: string;
  };
  bots: BotView[];
  channels: ChannelView[];
  channelMessages: ChannelMessageView[];
  channelRounds: ChannelRoundView[];
  messages: MessageView[];
  runs: RunView[];
  runItems: RunItemView[];
  subagents: SubagentActivityView[];
  runtime: {
    server: "ready" | "degraded";
    database: "ready" | "unavailable";
    queue: "ready" | "unavailable";
    computer: "ready" | "unavailable";
    inference: "ready" | "missing" | "invalid" | "unavailable";
    transcription: "configured" | "missing" | "invalid";
  };
}

/** Renderer projection. Internal transcript messages stay server-side. */
export type ClientSnapshot = Omit<Snapshot, "messages">;

/** Initial bounded client payload used before channel history is loaded. */
export interface ClientBootstrapView {
  notificationRouting?: NotificationRouting;
  cursor: string;
  workspace: ClientSnapshot["workspace"];
  bots: ClientSnapshot["bots"];
  channels: ClientSnapshot["channels"];
  latestMessages: ClientSnapshot["channelMessages"];
  activeRuns: ClientSnapshot["runs"];
  channelRounds: ClientSnapshot["channelRounds"];
  subagents: ClientSnapshot["subagents"];
  runtime: ClientSnapshot["runtime"];
  capabilities: ClientCapabilities;
  spaceContext?: SpaceContextView;
}

export interface ChannelHistoryPage {
  channelId: string;
  messages: ClientSnapshot["channelMessages"];
  threadContext: ClientSnapshot["channelMessages"];
  threadContextTruncated: boolean;
  beforeSequence: string | null;
  hasMore: boolean;
  revision: string;
}

export interface ChannelLibraryItem {
  id: string;
  messageId: string;
  attachment: AssetRef;
  createdAt: string;
}

export interface ChannelLibraryPage {
  items: ChannelLibraryItem[];
  nextCursor: string | null;
}

export interface ChannelClientState {
  channelId: string;
  revision: string;
  channelRounds: ClientSnapshot["channelRounds"];
  runs: ClientSnapshot["runs"];
  runItems: ClientSnapshot["runItems"];
  subagents: ClientSnapshot["subagents"];
  truncated: {
    channelRounds: boolean;
    runs: boolean;
    runItems: boolean;
    subagents: boolean;
  };
}

export interface MarkChannelReadView {
  channelId: string;
  lastReadSequence: string;
  lastReadNotificationSequence?: string;
  unreadCount: number;
}

/** Lightweight readiness poll that does not rebuild client or channel projections. */
export interface ClientRuntimeView {
  runtime: ClientSnapshot["runtime"];
}

/** A user's stop of everything a bot is doing: its turns and the subagents it has running. */
export interface BotStopView {
  hadActiveRun: boolean;
}

/** A user's stop of one run; background shells it started may still be running. */
export interface RunCancelView {
  ok: true;
  status: string;
  backgroundWorkPending: boolean;
}

/**
 * A user's stop of a group channel's running round chains. `stoppedRunIds`
 * holds only the runs this stop newly cancelled; empty when nothing was
 * active. `backgroundWorkPending` aggregates every member run of the stopped
 * chains, including members that had already finished. `stale` is set when
 * the client's expected runs were no longer running and nothing was stopped.
 */
export interface ChannelRoundStopView {
  ok: true;
  stoppedRunIds: string[];
  backgroundWorkPending: boolean;
  stale?: boolean;
}

/** Bots with turns or subagents in progress, longest-running first; an update waits for none. */
export interface BusyBotsView {
  bots: Array<{ botId: string; name: string; runIds: string[] }>;
}

/** Public release metadata used by clients before loading version-sensitive API surfaces. */
export interface SystemVersionView {
  releaseVersion: string;
  apiProtocolVersion: number;
  minimumClientVersion: string;
  maximumClientVersionExclusive: string;
  recommendedClientVersion: string;
  updateChannel: "stable" | "beta";
  serverKind?: ServerKind;
  instanceCapabilities?: EnterpriseCapability[];
}

export interface ProductEvent {
  sequence: string;
  topic: string;
  entityId: string | null;
  payload: unknown;
  createdAt: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown
  ) {
    super(message);
    this.name = "ApiError";
  }
}
export * from "./external-draft";
export * from "./messages-send";
export * from "./outcomes";
export * from "./library";
export * from "./outcome-plan";
export * from "./group-coordination";
export * from "./group-tasks";
export * from "./bot-recipe";

export * from "./web-search";

export const UpdateNotificationPresenceInput = Schema.Struct({
  clientId: Schema.String.pipe(
    Schema.pattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
  ),
  sequence: Schema.Number.pipe(Schema.int(), Schema.between(0, 2_147_483_647)),
  platform: Schema.Literal("macos", "windows", "ios", "android"),
  active: Schema.Boolean,
  idleSeconds: Schema.optional(
    Schema.Number.pipe(Schema.finite(), Schema.between(0, 2_147_483_647))
  ),
});
/** Older clients send only `smartEnabled`; newer ones may send either field, but never neither. */
export const UpdateNotificationPreferencesInput = Schema.Struct({
  smartEnabled: Schema.optional(Schema.Boolean),
  botMessageLevel: Schema.optional(Schema.Literal("every_message", "final_only")),
}).pipe(
  Schema.filter(
    (input) =>
      input.smartEnabled !== undefined || input.botMessageLevel !== undefined ||
      "Provide smartEnabled or botMessageLevel"
  )
);

/** Optional product modules, switched on in Settings → General. Every module is off by default. */
export interface FeatureSettingsView {
  /** Goal management: the Outcomes entry, quick ideas, and the bots' goal tools and prompt. */
  outcomesEnabled: boolean;
  streamBotReplies: boolean;
  plannerBotId?: string | null;
  reviewerBotId?: string | null;
  plannerModel?: InferenceModelSelection | null;
  reviewerModel?: InferenceModelSelection | null;
  utilityModel?: InferenceModelSelection | null;
  routineModel?: InferenceModelSelection | null;
  environmentNote?: string | null;
  /** Owner-tuned business numbers (specs/004.10): only the keys that were changed. A missing key uses its initial value. */
  taskPolicy?: Record<string, number | boolean | string>;
  updatedAt?: string | null;
}
const OptionalFeatureUuid = Schema.optional(
  Schema.NullOr(
    Schema.String.pipe(
      Schema.pattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
    )
  )
);
export const UpdateFeatureSettingsInput = Schema.Struct({
  outcomesEnabled: Schema.optional(Schema.Boolean),
  streamBotReplies: Schema.optional(Schema.Boolean),
  plannerBotId: OptionalFeatureUuid,
  reviewerBotId: OptionalFeatureUuid,
  plannerModel: Schema.optional(Schema.NullOr(InferenceModelSelectionSchema)),
  reviewerModel: Schema.optional(Schema.NullOr(InferenceModelSelectionSchema)),
  utilityModel: Schema.optional(Schema.NullOr(InferenceModelSelectionSchema)),
  routineModel: Schema.optional(Schema.NullOr(InferenceModelSelectionSchema)),
  environmentNote: Schema.optional(Schema.NullOr(Schema.String.pipe(Schema.maxLength(8_000)))),
  // Keys and ranges are checked against TASK_POLICY_FIELDS (task-policy.ts); null restores the initial value.
  taskPolicy: Schema.optional(
    Schema.Record({
      key: Schema.String.pipe(Schema.maxLength(80)),
      value: Schema.NullOr(Schema.Union(Schema.Number, Schema.Boolean, Schema.String.pipe(Schema.maxLength(40)))),
    })
  ),
});
export type UpdateFeatureSettingsInput = typeof UpdateFeatureSettingsInput.Type;
export * from "./reply-preview";
export * from "./silent-reply";

export * from "./outcome-inbox";
export * from "./knowledge";
export * from "./human-work";
export * from "./space-access";
export * from "./model-governance";
export * from "./bot-ownership";
export * from "./execution-environment";
export * from "./enterprise-collaboration";
export * from "./workflow-template";
