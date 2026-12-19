import { Schema } from "effect";

export const VOICE_PROTOCOL_VERSION = 1 as const;
export const VOICE_PROTOCOL = "outcomego-voice.v1" as const;
export const VOICE_FRAME_HEADER_BYTES = 18 as const;
export const VOICE_MAX_FRAME_BYTES = 1500 as const;
export const VOICE_MAX_OPUS_PACKET_BYTES = 1275 as const;
export const VOICE_INPUT_SAMPLE_RATE = 48_000 as const;
export const VOICE_OUTPUT_SAMPLE_RATE = 24_000 as const;
export const VOICE_FRAME_MS = 20 as const;
export const VOICE_MAX_SESSION_MS = 30 * 60_000;
export const VOICE_MAX_TURN_MS = 60_000;
export const VOICE_PLAYBACK_LEAD_MS = 1_000;
export const VOICE_PLAYBACK_ACK_TIMEOUT_MS = 5_000;
export const VOICE_DEFAULT_END_SILENCE_MS = 650 as const;
export const VOICE_MIN_END_SILENCE_MS = 300 as const;
export const VOICE_MAX_END_SILENCE_MS = 5_000 as const;
export const VOICE_END_SILENCE_PRESETS = {
  fast: 500,
  natural: 900,
  relaxed: 1_500,
  deep: 2_500,
} as const;
export const VOICE_CANDIDATE_HOLD_MAX_MS = 2_000 as const;
export const VOICE_MAX_INPUT_QUEUE_FRAMES = 50 as const;
export const VOICE_MAX_BATCH_STT_BYTES = 1_920_000 as const;

export const VoiceClientPlatform = Schema.Literal("macos", "windows", "ios", "android");
export type VoiceClientPlatform = typeof VoiceClientPlatform.Type;
export const VoiceProviderId = Schema.Literal("volcengine", "deepgram");
export type VoiceProviderId = typeof VoiceProviderId.Type;
// New providers use routing. VoiceProviderId is retained for legacy session clients.
export const GEMINI_VOICE_DEFAULTS = {
  sttModel: "gemini-transcribe-live-1",
  ttsModel: "gemini-3.8-flash-tts",
  voice: "Kore",
  language: "",
} as const;
export const GEMINI_VOICE_NAMES: readonly string[] = [
  "Zephyr", "Puck", "Charon", "Kore", "Fenrir", "Leda", "Orus", "Aoede", "Callirrhoe", "Autonoe",
  "Enceladus", "Iapetus", "Umbriel", "Algieba", "Despina", "Erinome", "Algenib", "Rasalgethi",
  "Laomedeia", "Achernar", "Alnilam", "Schedar", "Gacrux", "Pulcherrima", "Achird", "Zubenelgenubi",
  "Vindemiatrix", "Sadachbia", "Sadaltager", "Sulafat",
];
export const VoiceRouteKind = Schema.Literal("volcengine", "deepgram", "gemini", "compatible", "managed");
export type VoiceRouteKind = typeof VoiceRouteKind.Type;
export const VoiceVadMode = Schema.Literal("energy", "silero");
export type VoiceVadMode = typeof VoiceVadMode.Type;
export const VoiceInputMode = Schema.Literal("open", "hold");
export type VoiceInputMode = typeof VoiceInputMode.Type;
export const VoiceCompatibleTtsFormat = Schema.Literal("pcm", "wav");
export type VoiceCompatibleTtsFormat = typeof VoiceCompatibleTtsFormat.Type;
export const VoiceModelRetention = Schema.Literal("release", "balanced", "resident");
export type VoiceModelRetention = typeof VoiceModelRetention.Type;
export const VoiceRealtimeMode = Schema.Literal("auto", "live", "cascaded", "classic");
export type VoiceRealtimeMode = typeof VoiceRealtimeMode.Type;
export const VOICE_DEFAULT_REALTIME_MODE = "auto" as const satisfies VoiceRealtimeMode;
export const VoiceFeature = Schema.Literal("splitSpeech", "pauseOutput", "pushToTalk", "managedModels", "screenControl");
export type VoiceFeature = typeof VoiceFeature.Type;
export const VoiceSessionStatus = Schema.Literal("created", "active", "closing", "ended", "failed");
export type VoiceSessionStatus = typeof VoiceSessionStatus.Type;
export const VoiceTurnStatus = Schema.Literal("listening", "processing", "speaking", "output_paused", "completed", "superseded", "interrupted", "cancelled", "failed");
export type VoiceTurnStatus = typeof VoiceTurnStatus.Type;

export const VoiceInteractionSettingsSchema = Schema.Struct({
  endSilenceMs: Schema.Number,
  vad: VoiceVadMode,
  allowInterrupt: Schema.Boolean,
  recoverNoise: Schema.Boolean,
});
export type VoiceInteractionSettings = typeof VoiceInteractionSettingsSchema.Type;

export const DEFAULT_VOICE_INTERACTION: VoiceInteractionSettings = {
  endSilenceMs: VOICE_DEFAULT_END_SILENCE_MS,
  vad: "energy",
  allowInterrupt: true,
  recoverNoise: true,
};

export const VoiceStageRouteInputSchema = Schema.Struct({
  kind: VoiceRouteKind,
  baseUrl: Schema.optional(Schema.String.pipe(Schema.maxLength(500))),
  model: Schema.optional(Schema.String.pipe(Schema.maxLength(200))),
  voice: Schema.optional(Schema.String.pipe(Schema.maxLength(200))),
  language: Schema.optional(Schema.String.pipe(Schema.maxLength(40))),
  format: Schema.optional(VoiceCompatibleTtsFormat),
  apiKey: Schema.optional(Schema.NullOr(Schema.String.pipe(Schema.maxLength(20_000)))),
});
export type VoiceStageRouteInput = typeof VoiceStageRouteInputSchema.Type;

export const VoiceRoutingInputSchema = Schema.Struct({
  transcribeNotes: Schema.optional(Schema.Boolean),
  localOnly: Schema.optional(Schema.Boolean),
  retention: Schema.optional(VoiceModelRetention),
  stt: VoiceStageRouteInputSchema,
  tts: VoiceStageRouteInputSchema,
});
export type VoiceRoutingInput = typeof VoiceRoutingInputSchema.Type;

export const VoiceSessionCreateInput = Schema.Struct({
  botId: Schema.String,
  channelId: Schema.String,
  clientPlatform: VoiceClientPlatform,
  clientInstanceId: Schema.String.pipe(Schema.minLength(8), Schema.maxLength(200)),
  timeZone: Schema.optional(Schema.String.pipe(Schema.minLength(1), Schema.maxLength(120))),
  provider: Schema.optional(VoiceProviderId),
  participantBotIds: Schema.optional(Schema.Array(Schema.String).pipe(Schema.maxItems(6))),
});
export type VoiceSessionCreateInput = typeof VoiceSessionCreateInput.Type;

export const VoiceSettingsInput = Schema.Struct({
  enabled: Schema.Boolean,
  realtimeMode: Schema.optional(VoiceRealtimeMode),
  defaultProvider: VoiceProviderId,
  volcengineApiKey: Schema.optional(Schema.NullOr(Schema.String.pipe(Schema.maxLength(20_000)))),
  volcengineBaseUrl: Schema.optional(Schema.String.pipe(Schema.maxLength(500))),
  volcengineSttUrl: Schema.optional(Schema.String.pipe(Schema.maxLength(500))),
  volcengineTtsUrl: Schema.optional(Schema.String.pipe(Schema.maxLength(500))),
  volcengineSttResourceId: Schema.optional(Schema.String.pipe(Schema.maxLength(200))),
  volcengineTtsResourceId: Schema.optional(Schema.String.pipe(Schema.maxLength(200))),
  geminiApiKey: Schema.optional(Schema.NullOr(Schema.String.pipe(Schema.maxLength(20_000)))),
  deepgramApiKey: Schema.optional(Schema.NullOr(Schema.String.pipe(Schema.maxLength(20_000)))),
  deepgramBaseUrl: Schema.optional(Schema.String.pipe(Schema.maxLength(500))),
  sttModel: Schema.optional(Schema.String.pipe(Schema.maxLength(200))),
  ttsModel: Schema.optional(Schema.String.pipe(Schema.maxLength(200))),
  voice: Schema.optional(Schema.String.pipe(Schema.maxLength(200))),
  language: Schema.optional(Schema.String.pipe(Schema.maxLength(40))),
  /** `provider/model` used for spoken progress narration; blank reuses the bot's own model. Omitted keeps the saved value. */
  narrationModel: Schema.optional(Schema.String.pipe(Schema.maxLength(200))),
  /** Optional interaction settings. Omitted keeps saved value; null restores defaults. */
  interaction: Schema.optional(Schema.NullOr(VoiceInteractionSettingsSchema)),
  /** Optional independent STT/TTS routing. Omitted keeps saved value; null restores legacy provider pairing and clears compatible keys. */
  routing: Schema.optional(Schema.NullOr(VoiceRoutingInputSchema)),
});
export type VoiceSettingsInput = typeof VoiceSettingsInput.Type;

export const VoiceCheckInput = Schema.Struct({
  stage: Schema.Literal("stt", "tts"),
  preview: Schema.optional(Schema.Boolean),
});
export type VoiceCheckInput = typeof VoiceCheckInput.Type;

export const VoiceLocalModelActionInput = Schema.Struct({
  modelId: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(200)),
  action: Schema.Literal("download", "cancel", "warm", "unload"),
});
export type VoiceLocalModelActionInput = typeof VoiceLocalModelActionInput.Type;

export interface VoiceAudioConfig { codec: "opus"; sampleRate: number; channels: 1; frameMs: 20; maxFrameBytes: number }
export interface VoiceSessionView {
  id: string;
  botId: string;
  conversationId: string;
  channelId: string;
  participantBotIds?: string[];
  clientPlatform: VoiceClientPlatform;
  provider: VoiceProviderId;
  status: VoiceSessionStatus;
  expiresAt: string;
  createdAt: string;
  input: VoiceAudioConfig;
  output: VoiceAudioConfig;
  limits: { maxSessionMs: number; maxTurnMs: number };
  routeSummary?: VoiceSessionRouteSummary | null;
}
export interface VoiceSessionRouteSummary {
  localOnly: boolean;
  sttKind: VoiceRouteKind;
  sttModel: string;
  ttsKind: VoiceRouteKind;
  ttsModel: string;
  ttsVoice: string;
  interaction: VoiceInteractionSettings;
}
export interface VoiceSessionTicketView extends VoiceSessionView { path: string; protocols: [typeof VOICE_PROTOCOL, string] }
export interface VoiceTurnView { id: string; sessionId: string; status: VoiceTurnStatus; transcript: string | null; userMessageId: string | null; runId: string | null; assistantMessageIds: string[]; generation: number; createdAt: string; completedAt: string | null }
export interface VoiceProviderSettingsView {
  configured: boolean;
  stt: boolean;
  tts: boolean;
  baseUrl: string | null;
  sttUrl?: string | null;
  ttsUrl?: string | null;
  sttResourceId?: string | null;
  ttsResourceId?: string | null;
  apiKeySuffix?: string | null;
}
export interface VoiceCapabilitiesView {
  screenControl?: boolean;
  voiceTranscription?: boolean;
  splitSpeech: boolean;
  pauseOutput: boolean;
  pushToTalk: boolean;
  managedModels: boolean;
}
export interface VoiceStageRouteView {
  kind: VoiceRouteKind;
  baseUrl: string | null;
  model: string;
  voice?: string;
  language: string;
  format?: VoiceCompatibleTtsFormat;
  apiKeyConfigured?: boolean;
  apiKeySuffix?: string | null;
}
export interface VoiceRoutingView {
  /** Omitted until the owner switches from independent transcription settings. */
  transcribeNotes?: boolean;
  localOnly: boolean;
  retention: VoiceModelRetention;
  stt: VoiceStageRouteView;
  tts: VoiceStageRouteView;
}
export type VoiceDataLocation = "local_managed" | "custom_compatible" | "cloud";
export interface VoiceEffectiveStageView {
  kind: VoiceRouteKind;
  model: string;
  voice?: string;
  language: string;
  available: boolean;
  reason?: string;
  dataLocation: VoiceDataLocation;
}
export interface VoiceEffectiveRouteView {
  localOnly: boolean;
  stt: VoiceEffectiveStageView;
  tts: VoiceEffectiveStageView;
}
export interface VoiceSettingsView {
  enabled: boolean;
  realtimeMode?: VoiceRealtimeMode;
  defaultProvider: VoiceProviderId;
  providers: Record<VoiceProviderId, VoiceProviderSettingsView> & { gemini?: VoiceProviderSettingsView };
  sttModel: string;
  ttsModel: string;
  voice: string;
  language: string;
  narrationModel: string;
  capabilities?: VoiceCapabilitiesView;
  interaction?: VoiceInteractionSettings;
  routing?: VoiceRoutingView | null;
  effectiveRoute?: VoiceEffectiveRouteView;
  workspaceScope?: "personal" | "enterprise";
}

export interface VoiceCheckResultView {
  stage: "stt" | "tts";
  ok: boolean;
  latencyMs: number;
  code: string;
  message?: string;
}

export type VoiceLocalModelDiskStatus = "not_installed" | "downloading" | "verifying" | "installed" | "failed";
export type VoiceLocalModelMemoryStatus = "unloaded" | "loading" | "ready" | "failed";
export interface VoiceLocalModelVoice {
  id: string;
  name: string;
  language: string;
  gender?: string;
}
export interface VoiceLocalModelView {
  id: string;
  task: "stt" | "tts" | "vad";
  name: string;
  version: string;
  languages: string[];
  voices?: VoiceLocalModelVoice[];
  license: string;
  platforms: string[];
  verified: boolean;
  recommended?: boolean;
  sizeBytes: number;
  downloadedBytes: number;
  diskStatus: VoiceLocalModelDiskStatus;
  memoryStatus: VoiceLocalModelMemoryStatus;
  activeLeases: number;
  error: string | null;
}
export interface VoiceLocalModelsView {
  available: boolean;
  health: "ready" | "degraded" | "unavailable";
  catalogVersion: string;
  retention: VoiceModelRetention;
  error?: string;
  models: VoiceLocalModelView[];
}

export const VoiceScreenControlSetSchema = Schema.Struct({
  type: Schema.Literal("screen_control.set"),
  enabled: Schema.Boolean,
  machineId: Schema.optional(Schema.String),
  instantCommands: Schema.optional(Schema.Boolean),
});
export type VoiceScreenControlSet = typeof VoiceScreenControlSetSchema.Type;

export const VoiceScreenControlStateSchema = Schema.Struct({
  type: Schema.Literal("screen_control.state"),
  enabled: Schema.Boolean,
  state: Schema.Literal("off", "active", "stopped", "degraded"),
  machineId: Schema.optional(Schema.String),
  reasonCode: Schema.optional(Schema.String),
});
export type VoiceScreenControlState = typeof VoiceScreenControlStateSchema.Type;

export const VoiceBackgroundTaskSchema = Schema.Struct({
  type: Schema.Literal("voice.background_task"),
  taskId: Schema.String,
  status: Schema.Literal("running", "completed", "failed"),
  summary: Schema.optional(Schema.String),
});
export type VoiceBackgroundTask = typeof VoiceBackgroundTaskSchema.Type;

type VoiceMessageEnvelope = { version: 1; sessionId: string; sequence: number };

export type VoiceControlMessage =
  | (VoiceMessageEnvelope & VoiceScreenControlSet)
  | { type: "hello"; version: 1; sessionId: string; sequence: number; echoCancellation: boolean; features?: string[]; inputMode?: VoiceInputMode }
  | { type: "client_ready"; version: 1; sessionId: string; sequence: number }
  | { type: "stop"; version: 1; sessionId: string; sequence: number }
  | { type: "cancel_turn"; version: 1; sessionId: string; sequence: number; turnId?: string }
  | { type: "playback.ack"; version: 1; sessionId: string; sequence: number; generation: number; frameSequence: number }
  | { type: "input.mode"; version: 1; sessionId: string; sequence: number; mode: VoiceInputMode }
  | { type: "ptt.start"; version: 1; sessionId: string; sequence: number; pressId: string }
  | { type: "ptt.end"; version: 1; sessionId: string; sequence: number; pressId: string }
  | { type: "ptt.cancel"; version: 1; sessionId: string; sequence: number; pressId: string }
  | { type: "ping"; version: 1; sessionId: string; sequence: number };
export type VoiceServerMessage =
  | (VoiceMessageEnvelope & VoiceScreenControlState)
  | (VoiceMessageEnvelope & VoiceBackgroundTask)
  | { type: "ready"; version: 1; sessionId: string; sequence: number; input: VoiceAudioConfig; output: VoiceAudioConfig; echoCancellation: boolean; features?: string[]; inputMode?: VoiceInputMode; vadMode?: VoiceVadMode; vadFallbackReason?: string }
  | { type: "session.state"; version: 1; sessionId: string; sequence: number; state: VoiceSessionStatus }
  | { type: "input.mode_ack"; version: 1; sessionId: string; sequence: number; mode: VoiceInputMode; accepted: boolean; reason?: string }
  | { type: "turn.started"; version: 1; sessionId: string; sequence: number; turnId: string }
  | { type: "transcript.partial"; version: 1; sessionId: string; sequence: number; turnId: string; text: string; isFinal: false }
  | { type: "transcript.final"; version: 1; sessionId: string; sequence: number; turnId: string; text: string; isFinal: true }
  | { type: "reply.message"; version: 1; sessionId: string; sequence: number; turnId: string; messageId: string; text: string; generation: number; speakerBotId?: string; replaces?: string }
  | { type: "audio.started"; version: 1; sessionId: string; sequence: number; turnId: string; generation: number; speakerBotId?: string }
  | { type: "audio.stopped"; version: 1; sessionId: string; sequence: number; generation: number; reason: "barge_in" | "stop" | "cancel" | "completed" }
  | { type: "output.hold"; version: 1; sessionId: string; sequence: number; generation: number; turnId: string }
  | { type: "output.resume"; version: 1; sessionId: string; sequence: number; generation: number; turnId: string }
  | { type: "barge_in"; version: 1; sessionId: string; sequence: number; turnId: string; generation: number }
  | { type: "model.status"; version: 1; sessionId: string; sequence: number; stage: "stt" | "tts"; status: "loading" | "ready" | "failed"; modelId?: string; message?: string }
  | { type: "turn.completed"; version: 1; sessionId: string; sequence: number; turnId: string; userMessageId: string; runId: string; assistantMessageIds: string[]; status: "completed" | "superseded" | "interrupted" }
  | { type: "error"; version: 1; sessionId: string; sequence: number; code: string; message: string; retryable: boolean }
  | { type: "ended"; version: 1; sessionId: string; sequence: number; reason: string }
  | { type: "pong"; version: 1; sessionId: string; sequence: number };

export interface VoiceFrame { kind: "input" | "output"; version: 1; generation: number; sequence: number; timestampMs: number; payload: Uint8Array }
export const encodeVoiceFrame = (frame: VoiceFrame): Uint8Array => {
  if (frame.payload.byteLength > VOICE_MAX_OPUS_PACKET_BYTES) throw new Error("Opus packet is too large");
  const result = new Uint8Array(VOICE_FRAME_HEADER_BYTES + frame.payload.byteLength);
  const view = new DataView(result.buffer);
  view.setUint16(0, 0x4f56); view.setUint8(2, frame.version); view.setUint8(3, frame.kind === "input" ? 1 : 2);
  view.setUint32(4, frame.generation >>> 0); view.setUint32(8, frame.sequence >>> 0); view.setUint32(12, frame.timestampMs >>> 0); view.setUint16(16, frame.payload.byteLength);
  result.set(frame.payload, VOICE_FRAME_HEADER_BYTES); return result;
};
export const decodeVoiceFrame = (bytes: Uint8Array, expectedKind?: VoiceFrame["kind"]): VoiceFrame => {
  if (bytes.byteLength < VOICE_FRAME_HEADER_BYTES || bytes.byteLength > VOICE_MAX_FRAME_BYTES) throw new Error("Voice frame length is invalid");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint16(0) !== 0x4f56 || view.getUint8(2) !== VOICE_PROTOCOL_VERSION) throw new Error("Voice frame header is invalid");
  const kindValue = view.getUint8(3); const kind = kindValue === 1 ? "input" : kindValue === 2 ? "output" : null;
  if (!kind || (expectedKind && kind !== expectedKind)) throw new Error("Voice frame direction is invalid");
  const payloadLength = view.getUint16(16);
  if (payloadLength > VOICE_MAX_OPUS_PACKET_BYTES || payloadLength + VOICE_FRAME_HEADER_BYTES !== bytes.byteLength) throw new Error("Voice frame payload length is invalid");
  return { kind, version: 1, generation: view.getUint32(4), sequence: view.getUint32(8), timestampMs: view.getUint32(12), payload: bytes.slice(VOICE_FRAME_HEADER_BYTES) };
};

export const voiceMessageMetadata = (input: { sessionId: string; turnId: string; durationMs: number; provider: VoiceProviderId; language?: string }) => ({
  sessionId: input.sessionId, turnId: input.turnId, durationMs: Math.max(0, Math.min(VOICE_MAX_TURN_MS, Math.round(input.durationMs))), provider: input.provider, ...(input.language ? { language: input.language } : {}),
});
