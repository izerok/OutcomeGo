import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import {
  ApiError,
  GEMINI_VOICE_DEFAULTS,
  GEMINI_VOICE_NAMES,
  HUB_INTERNAL_HEADERS,
  VOICE_MAX_SESSION_MS,
  VOICE_FRAME_MS,
  VOICE_MAX_TURN_MS,
  VOICE_PROTOCOL,
  VOICE_OUTPUT_SAMPLE_RATE,
  VOICE_INPUT_SAMPLE_RATE,
  decodeVoiceFrame,
  voiceMessageMetadata,
  type VoiceCheckInput,
  type VoiceCheckResultView,
  type VoiceClientPlatform,
  type VoiceFeature,
  type VoiceLocalModelActionInput,
  type VoiceLocalModelsView,
  type VoiceProviderId,
  type VoiceSessionCreateInput,
  type VoiceSessionRouteSummary,
  type VoiceSessionTicketView,
  type VoiceSessionView,
  type VoiceSettingsInput,
  type VoiceSettingsView,
  type VoiceTurnView,
} from "@outcomego/contracts";
import type { PrismaClient } from "@outcomego/db";
import { Effect } from "effect";
import {
  groupMaxMembers,
  resolveCoordinatedVoiceResponderIds,
  resolveVoiceResponders,
} from "@outcomego/messaging";
import type { ChannelService } from "./channel-service";
import type { RunService } from "./run-service";
import { VoiceReplySource } from "./voice-reply";
import { VoiceSessionConnection, voiceInputConfig, voiceOutputConfig, type VoiceConnectionData } from "./voice-session";
import {
  VoiceSettingsService,
  resolveVoiceForTtsRoute,
  type ResolvedVoiceRoute,
  type VoiceRuntimeSettings,
  type VoiceSettingsServiceOptions,
} from "./voice-settings";
import { VoiceProviderRegistry } from "./voice-provider-registry";
import { VoiceLocalClient, type VoiceLocalClientOptions } from "./voice-local-client";
import { encodePcm16Wav, type FetchLike } from "./voice-providers/compatible";
import { transcribeVoiceNote } from "../transcription/voice-notes";
import { LiveVoiceCoordinator } from "./live-voice-coordinator";
import { liveSeed } from "./live-voice-backend";
import { LiveVoicePlayback } from "./live-voice-playback";
import type { LiveScreenBridge } from "./live-voice-screen";
import { GeminiLiveSession } from "./voice-providers/gemini-live-session";
import {
  CascadedVoiceBrain,
  type CascadedInferenceClient,
} from "./voice-providers/cascaded-voice-brain";
import type { RealtimeVoiceBrain } from "./realtime-voice-brain";
import { NativeOpusCodec } from "./native-opus";
import { normalizeVoiceText, stripVoiceMentions, unspokenRemainder } from "./voice-text";
import { pickGreeting, pickOpening } from "./voice-opening";
import { WarmTtsPool } from "./voice-tts-warm";
import type { StreamingTts } from "./voice-provider";
import { createVoiceVadEngine } from "./voice-silero-vad";
import { VoiceTurnController, type VoiceTurnTiming } from "./voice-turn-controller";
import {
  createHubModelClientIfEnterprise,
  enterpriseModelManagedError,
  sanitizeVoiceSessionRouteSummary,
} from "./model-governance";

const SUPPORTED_VOICE_FEATURES: readonly VoiceFeature[] = [
  "splitSpeech",
  "pauseOutput",
  "pushToTalk",
  "managedModels",
];

type Ticket = {
  sessionId: string;
  ownerSessionId: string | null;
  origin: string | null;
  expiresAt: number;
  settingsEpoch: number;
};

interface SessionSnapshot {
  live?: { apiKey: string; voice: string; language?: string };
  cascaded?: boolean;
  route: ResolvedVoiceRoute;
  settingsEpoch: number;
  voice: string;
}

export interface EnterpriseVoiceGatewayRoute {
  sttGatewayUrl: string;
  sttToken: string;
  ttsGatewayUrl: string;
  ttsToken: string;
  resolveSttHeaders?: (signal?: AbortSignal) => Promise<Record<string, string>>;
  resolveTtsHeaders?: (signal?: AbortSignal) => Promise<Record<string, string>>;
  language?: string;
  voice?: string;
}

const toHubGatewayV1Url = (gatewayUrl: string): string => {
  const clean = gatewayUrl.trim().replace(/\/+$/, "");
  return clean.endsWith("/v1") ? clean : `${clean}/v1`;
};

const buildVoiceLeaseHeaders = (auth: {
  invocationToken: string;
  handle: string;
  invocationId: string;
  capability: "realtime_stt" | "realtime_tts";
  enterpriseId?: string;
  ownerUserId?: string;
}): Record<string, string> => ({
  Authorization: `Bearer ${auth.invocationToken}`,
  [HUB_INTERNAL_HEADERS.executionLease]: auth.handle,
  [HUB_INTERNAL_HEADERS.capabilitySlot]: auth.capability,
  [HUB_INTERNAL_HEADERS.invocationId]: auth.invocationId,
  ...(auth.enterpriseId ? { [HUB_INTERNAL_HEADERS.enterpriseId]: auth.enterpriseId } : {}),
  ...(auth.ownerUserId ? { [HUB_INTERNAL_HEADERS.memberId]: auth.ownerUserId } : {}),
});

export interface VoiceServiceOptions {
  createBrain?: (config: { apiKey: string; voice: string; language?: string }) => RealtimeVoiceBrain;
  streamInfer?: CascadedInferenceClient;
  settingsOptions?: VoiceSettingsServiceOptions;
  localClientOptions?: VoiceLocalClientOptions;
  fetchImpl?: FetchLike;
  confirmEnterpriseVoicePolicy?: () => Promise<boolean>;
  authorizeEnterpriseVoice?: (input: {
    botId: string;
    channelId: string;
    ownerSessionId: string | null;
    ownerUserId?: string | null;
    ownershipEpoch?: number;
  }) => Promise<EnterpriseVoiceGatewayRoute>;
}

const nativeOrigin = (value: string | null) => value === "null" || value === "file://" || value === "http://outcomego-vnc.invalid" ? null : value;
const providerId = (value: string): VoiceProviderId => {
  if (value === "deepgram" || value === "volcengine") return value;
  throw new ApiError(400, "invalid_voice_settings", `Unsupported voice provider: ${value}`);
};

/** Sessions that have already been greeted, so a reconnect does not greet again. */
const greeted = new Set<string>();

export class VoiceService {
  screenBridge?: LiveScreenBridge;
  private readonly createBrain: NonNullable<VoiceServiceOptions["createBrain"]>;
  private readonly streamInfer?: CascadedInferenceClient;
  readonly settings: VoiceSettingsService;
  readonly localModels: VoiceLocalClient;
  readonly providers: VoiceProviderRegistry;
  readonly replies: VoiceReplySource;
  private readonly confirmEnterpriseVoicePolicy?: VoiceServiceOptions["confirmEnterpriseVoicePolicy"];
  private readonly authorizeEnterpriseVoice?: VoiceServiceOptions["authorizeEnterpriseVoice"];
  private readonly tickets = new Map<string, Ticket>();
  private readonly connections = new Map<string, VoiceSessionConnection>();
  private readonly expirations = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly sessionSnapshots = new Map<string, SessionSnapshot>();
  private readonly revokedSessionIds = new Set<string>();
  private readonly activeOperations = new Set<AbortController>();
  private settingsEpoch = 1;
  private saveLock: Promise<void> = Promise.resolve();
  private switchingSettings = false;
  private readonly groupAnswerSinks = new Map<string, (input: { text: string; generation: number; speakerBotId: string; voice: string; onAudible: () => void }) => Promise<void>>();
  /**
   * Sentences of a room reply already spoken while the model was still writing it, per run and tool call.
   * `onGroupDeliverySettled` reads this so the saved message is only read from where the stream stopped.
   */
  private readonly groupStreams = new Map<string, Map<string, { raw: string; generation: number; speakerBotId: string; captioned: boolean }>>();
  private readonly groupRunOwners = new Map<string, { sessionId: string; speakerBotId: string; voice: string; names: string[] } | null>();
  private readonly sessionRuns = new Map<string, Set<string>>();
  private groupDeliveryWatcherAbort: AbortController | null = null;
  private groupDeliveryWatcherPromise: Promise<void> | null = null;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly channels: ChannelService,
    private readonly runs: RunService,
    options: VoiceServiceOptions = {},
  ) {
    this.createBrain = options.createBrain ?? (config => new GeminiLiveSession({ ...config, model: process.env.OUTCOMEGO_GEMINI_LIVE_MODEL?.trim() || undefined }));
    this.streamInfer = options.streamInfer;
    this.confirmEnterpriseVoicePolicy = options.confirmEnterpriseVoicePolicy;
    this.authorizeEnterpriseVoice = options.authorizeEnterpriseVoice;
    this.localModels = new VoiceLocalClient({
      ...options.localClientOptions,
      ...(options.fetchImpl && !options.localClientOptions?.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });
    this.settings = new VoiceSettingsService(prisma, {
      ...options.settingsOptions,
      cascadedAvailable: options.settingsOptions?.cascadedAvailable ?? (() => Boolean(this.streamInfer)),
      managedV1BaseUrl: options.settingsOptions?.managedV1BaseUrl ?? (() => this.localModels.v1BaseUrl()),
      managedToken: options.settingsOptions?.managedToken ?? (() => this.localModels.internalToken()),
    });
    this.providers = new VoiceProviderRegistry(provider => this.settings.runtime(provider), {
      fetchImpl: options.fetchImpl,
      managedV1BaseUrl: () => this.localModels.v1BaseUrl(),
      managedToken: () => this.localModels.internalToken(),
    });
    this.replies = new VoiceReplySource(prisma);
  }

  async startGroupDeliveryWatcher(wakeup: {
    currentVersion: number;
    wait: (afterVersion: number, timeoutMs: number, signal?: AbortSignal) => Promise<number>;
  }): Promise<void> {
    if (this.groupDeliveryWatcherPromise) return;
    const latest = await this.prisma.event.aggregate({ _max: { sequence: true } });
    let cursor = latest._max.sequence ?? 0n;
    const abort = new AbortController();
    this.groupDeliveryWatcherAbort = abort;
    this.groupDeliveryWatcherPromise = (async () => {
      while (!abort.signal.aborted) {
        // Read the version before querying: a notification that lands between an empty query and
        // the wait would otherwise be missed until the next unrelated event.
        const version = wakeup.currentVersion;
        const events = await this.prisma.event.findMany({
          where: { topic: "channel.delivery.completed", sequence: { gt: cursor } },
          orderBy: { sequence: "asc" },
          take: 100,
          select: { sequence: true, entityId: true, payload: true },
        });
        if (events.length > 0) {
          for (const event of events) {
            cursor = event.sequence;
            if (!event.entityId) continue;
            const delivery = await this.prisma.channelDelivery.findUnique({
              where: { id: event.entityId },
              select: { roundId: true, run: { select: { id: true } } },
            });
            if (delivery?.run?.id) {
              await this.onGroupDeliverySettled({
                runId: delivery.run.id,
                roundId: delivery.roundId,
              });
            }
          }
          continue;
        }
        // The notification is an optimization; the short timeout bounds how late a missed one can be.
        await wakeup.wait(version, 5_000, abort.signal);
      }
    })().catch((error) => {
      if (!abort.signal.aborted) console.error("group delivery voice watcher", error);
    }).finally(() => {
      if (this.groupDeliveryWatcherAbort === abort) {
        this.groupDeliveryWatcherAbort = null;
        this.groupDeliveryWatcherPromise = null;
      }
    });
  }

  async stopGroupDeliveryWatcher(): Promise<void> {
    this.groupDeliveryWatcherAbort?.abort();
    await this.groupDeliveryWatcherPromise;
  }

  private view(session: { id: string; botId: string; conversationId: string; channelId: string; participantBotIds: string[]; clientPlatform: string; provider: string; status: string; expiresAt: Date; createdAt: Date; routeSummary?: unknown }): VoiceSessionView {
    const enterprise = this.settings.isEnterpriseWorkspace();
    const rawRouteSummary =
      session.routeSummary && typeof session.routeSummary === "object"
        ? (session.routeSummary as Record<string, unknown>)
        : null;
    const sanitizedRouteSummary = rawRouteSummary
      ? (sanitizeVoiceSessionRouteSummary(rawRouteSummary, process.env, enterprise) as unknown as VoiceSessionRouteSummary)
      : undefined;
    return {
      id: session.id,
      botId: session.botId,
      conversationId: session.conversationId,
      channelId: session.channelId,
      ...(session.participantBotIds.length > 0 ? { participantBotIds: session.participantBotIds } : {}),
      clientPlatform: session.clientPlatform as VoiceClientPlatform,
      provider: enterprise ? ("hub-managed" as unknown as VoiceProviderId) : providerId(session.provider),
      status: session.status as VoiceSessionView["status"],
      expiresAt: session.expiresAt.toISOString(),
      createdAt: session.createdAt.toISOString(),
      input: voiceInputConfig(),
      output: voiceOutputConfig(),
      limits: { maxSessionMs: VOICE_MAX_SESSION_MS, maxTurnMs: VOICE_MAX_TURN_MS },
      ...(sanitizedRouteSummary ? { routeSummary: sanitizedRouteSummary } : {}),
    };
  }

  private async authorizedSession(sessionId: string, ownerSessionId: string | null) {
    const session = await this.prisma.voiceSession.findUnique({ where: { id: sessionId }, include: { channel: true } });
    if (!session || (ownerSessionId && session.ownerSessionId !== ownerSessionId) || session.expiresAt <= new Date()) throw new ApiError(404, "voice_session_not_found", "Voice session was not found");
    return session;
  }

  private async ticket(session: { id: string; ownerSessionId: string | null }, origin: string | null, epoch = this.settingsEpoch): Promise<[string, string]> {
    const now = Date.now();
    for (const [key, value] of this.tickets) if (value.expiresAt <= now || value.sessionId === session.id) this.tickets.delete(key);
    const token = `ticket.${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`.slice(0, 50);
    this.tickets.set(token, { sessionId: session.id, ownerSessionId: session.ownerSessionId, origin: nativeOrigin(origin), expiresAt: now + 30_000, settingsEpoch: epoch });
    return [VOICE_PROTOCOL, token];
  }

  /**
   * Serialized settings update coordinated through VoiceService:
   * blocks invalidated routes during transition, persists to DB (retaining previous settings on failure),
   * and immediately revokes invalidated tickets, active connections, warm pools, and in-flight probes.
   */
  async saveSettings(input: VoiceSettingsInput): Promise<VoiceSettingsView> {
    const run = async (): Promise<VoiceSettingsView> => {
      const { previous, next } = await this.settings.prepareSave(input);
      const shouldInvalidate = this.requiresImmediateInvalidation(previous, next);
      const previousEpoch = this.settingsEpoch;
      if (shouldInvalidate) {
        this.switchingSettings = true;
      }
      try {
        const savedView = await this.settings.save(input);
        this.settingsEpoch = previousEpoch + 1;
        if (next.routing?.retention && next.routing.retention !== previous.routing?.retention) {
          void this.localModels.syncRetention(next.routing.retention);
        }
        if (shouldInvalidate) {
          await this.invalidateAffectedSessions(previous, next);
        }
        return savedView;
      } finally {
        this.switchingSettings = false;
      }
    };
    const nextRun = this.saveLock.catch(() => undefined).then(run);
    this.saveLock = nextRun.then(() => undefined, () => undefined);
    return nextRun;
  }

  private requiresImmediateInvalidation(previous: VoiceRuntimeSettings, next: VoiceRuntimeSettings): boolean {
    // Disabling transcription cancels pending uploads without closing compliant calls.
    // Plain future route changes take effect on new sessions without disrupting compliant ongoing calls.
    if (previous.enabled && !next.enabled) return true;
    if (previous.routing?.transcribeNotes && !next.routing?.transcribeNotes) return true;
    const prevLocalOnly = previous.routing?.localOnly ?? false;
    const nextLocalOnly = next.routing?.localOnly ?? false;
    if (!prevLocalOnly && nextLocalOnly) return true;
    if (previous.volcengineApiKey && !next.volcengineApiKey) return true;
    if (previous.geminiApiKey && !next.geminiApiKey) return true;
    if (previous.deepgramApiKey && !next.deepgramApiKey) return true;
    if (previous.sttApiKey && !next.sttApiKey) return true;
    if (previous.ttsApiKey && !next.ttsApiKey) return true;
    return false;
  }

  private async invalidateAffectedSessions(_previous: VoiceRuntimeSettings, next: VoiceRuntimeSettings): Promise<void> {
    // 1. Abort all in-flight checks and prewarm operations.
    for (const controller of this.activeOperations) controller.abort();
    this.activeOperations.clear();

    // 2. Determine which sessions violate the new policy / credentials.
    const nextLocalOnly = next.routing?.localOnly ?? false;
    const isSessionAffected = (snapshot: SessionSnapshot | undefined): boolean => {
      if (!next.enabled) return true;
      if (!snapshot) return true;
      if (snapshot.live && (nextLocalOnly || !next.geminiApiKey)) return true;
      if (nextLocalOnly && (snapshot.route.stt.kind !== "managed" || snapshot.route.tts.kind !== "managed")) {
        return true;
      }
      if (snapshot.route.stt.kind === "volcengine" && !next.volcengineApiKey) return true;
      if (snapshot.route.tts.kind === "volcengine" && !next.volcengineApiKey) return true;
      if ((snapshot.route.stt.kind === "gemini" || snapshot.route.tts.kind === "gemini") && !next.geminiApiKey) return true;
      if (snapshot.route.stt.kind === "deepgram" && !next.deepgramApiKey) return true;
      if (snapshot.route.tts.kind === "deepgram" && !next.deepgramApiKey) return true;
      if (snapshot.route.stt.kind === "compatible" && snapshot.route.stt.apiKey && !next.sttApiKey) return true;
      if (snapshot.route.tts.kind === "compatible" && snapshot.route.tts.apiKey && !next.ttsApiKey) return true;
      return false;
    };

    const affectedSessionIds = new Set<string>();
    for (const [sessionId, snapshot] of this.sessionSnapshots) {
      if (isSessionAffected(snapshot)) affectedSessionIds.add(sessionId);
    }
    for (const sessionId of this.connections.keys()) {
      if (isSessionAffected(this.sessionSnapshots.get(sessionId))) affectedSessionIds.add(sessionId);
    }

    // 3. Revoke tickets only for affected sessions (compliant ongoing sessions remain reconnectable).
    for (const [token, ticket] of this.tickets) {
      if (affectedSessionIds.has(ticket.sessionId)) {
        this.tickets.delete(token);
      }
    }

    // 4. Close affected connections (triggers onClose -> ttsPool.close(), cancelTts(), turnController.close()) and drop snapshots.
    const failures: unknown[] = [];
    for (const sessionId of affectedSessionIds) {
      this.revokedSessionIds.add(sessionId);
      try {
        await this.closeSession(sessionId, "Voice settings changed", 1008);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      throw new ApiError(
        500,
        "voice_settings_cleanup_failed",
        "Voice settings were saved, but closing one or more superseded sessions failed. Affected routes remain disabled.",
      );
    }
  }

  get noteTranscriptionEnabled(): boolean | undefined {
    const enabled = this.settings.runtime().routing?.transcribeNotes;
    if (!enabled) return enabled;
    return this.settings.resolveEffectiveRoute().effectiveRoute.stt.available;
  }

  async transcribeNote(bytes: Uint8Array, signal: AbortSignal): Promise<string> {
    if (this.settings.isEnterpriseWorkspace() || !this.noteTranscriptionEnabled || this.switchingSettings) {
      throw new ApiError(409, "voice_settings_changed", "Voice settings changed. Retry the recording.");
    }
    const route = this.settings.resolveEffectiveRoute();
    if (!route.effectiveRoute.stt.available) {
      throw new ApiError(503, "transcription_not_configured", "Check the recognition provider in Voice settings.");
    }
    const controller = new AbortController();
    this.activeOperations.add(controller);
    try {
      return await transcribeVoiceNote(
        bytes,
        this.providers.sttFactory(route.stt),
        route.stt.language,
        AbortSignal.any([signal, controller.signal]),
      );
    } finally {
      this.activeOperations.delete(controller);
    }
  }

  /**
   * Tests the saved STT or TTS route using provider setup or fixed short samples.
   * Creates zero sessions, messages, or runs. Returns audio/wav when preview=true on TTS.
   */
  async check(input: VoiceCheckInput): Promise<VoiceCheckResultView | Response> {
    if (this.settings.isEnterpriseWorkspace()) {
      throw enterpriseModelManagedError(
        "Voice endpoint testing is managed by your enterprise workspace.",
        { surface: "voice_check" },
      );
    }
    if (this.switchingSettings) {
      throw new ApiError(409, "voice_settings_switching", "Voice settings are updating; retry shortly.");
    }
    const route = this.settings.resolveEffectiveRoute();
    const startedAt = Date.now();
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(new Error("Voice check timed out")), 10_000);
    this.activeOperations.add(abort);

    try {
      if (input.stage === "stt") {
        if (!route.effectiveRoute.stt.available) {
          return {
            stage: "stt",
            ok: false,
            latencyMs: Date.now() - startedAt,
            code: route.effectiveRoute.stt.reason ?? "voice_stt_unconfigured",
            message: "Voice STT is not configured",
          };
        }
        const factory = this.providers.sttFactory(route.stt);
        const stt = await factory.open({ language: route.stt.language, signal: abort.signal });
        try {
          if (stt.checkConnection) {
            await stt.checkConnection();
          } else {
            // Providers that authenticate on the first audio request need a 400 ms silent sample.
            await stt.pushPcm(new Int16Array(6_400));
            await stt.finish();
          }
          return {
            stage: "stt",
            ok: true,
            latencyMs: Date.now() - startedAt,
            code: "ok",
          };
        } finally {
          await stt.cancel().catch(() => undefined);
        }
      }

      // TTS stage check or preview
      if (!route.effectiveRoute.tts.available) {
        return {
          stage: "tts",
          ok: false,
          latencyMs: Date.now() - startedAt,
          code: route.effectiveRoute.tts.reason ?? "voice_tts_unconfigured",
          message: "Voice TTS is not configured",
        };
      }
      const factory = this.providers.ttsFactory(route.tts);
      const tts = await factory.open({
        language: route.tts.language,
        voice: route.tts.voice,
        signal: abort.signal,
      });
      try {
        const sampleText = route.tts.language.toLowerCase().startsWith("en")
          ? "Voice synthesis test succeeded."
          : "你好，语音合成连接正常。";
        await tts.writeText(sampleText);
        await tts.end();
        const pcmParts: Uint8Array[] = [];
        let totalBytes = 0;
        for await (const chunk of tts.audio) {
          if (abort.signal.aborted) break;
          pcmParts.push(chunk);
          totalBytes += chunk.byteLength;
          if (!input.preview && totalBytes >= 1_920) break; // got playable audio
          if (totalBytes > 4 * 1024 * 1024) break;
        }
        if (totalBytes === 0) {
          return {
            stage: "tts",
            ok: false,
            latencyMs: Date.now() - startedAt,
            code: "voice_tts_empty",
            message: "TTS returned no audio data",
          };
        }
        if (input.preview) {
          const merged = new Uint8Array(totalBytes);
          let offset = 0;
          for (const part of pcmParts) {
            merged.set(part, offset);
            offset += part.byteLength;
          }
          const wav = encodePcm16Wav(merged, VOICE_OUTPUT_SAMPLE_RATE, 1);
          return new Response(wav as Uint8Array<ArrayBuffer>, {
            status: 200,
            headers: {
              "content-type": "audio/wav",
              "cache-control": "no-store",
            },
          });
        }
        return {
          stage: "tts",
          ok: true,
          latencyMs: Date.now() - startedAt,
          code: "ok",
        };
      } finally {
        await tts.cancel().catch(() => undefined);
      }
    } catch (error) {
      const code = error instanceof ApiError ? error.code : abort.signal.aborted ? "voice_check_timeout" : input.stage === "stt" ? "voice_stt_failed" : "voice_tts_failed";
      const message = error instanceof Error ? error.message : "Voice check failed";
      return {
        stage: input.stage,
        ok: false,
        latencyMs: Date.now() - startedAt,
        code,
        message,
      };
    } finally {
      clearTimeout(timer);
      this.activeOperations.delete(abort);
    }
  }

  async listLocalModels(): Promise<VoiceLocalModelsView> {
    if (this.settings.isEnterpriseWorkspace()) {
      throw enterpriseModelManagedError(
        "Local voice model management is unavailable in enterprise workspaces.",
        { surface: "voice_local_models" },
      );
    }
    const retention = this.settings.resolveEffectiveRoute().retention;
    return this.localModels.listModels(retention);
  }

  async localModelAction(input: VoiceLocalModelActionInput): Promise<{ status: number; body: Record<string, unknown> }> {
    if (this.settings.isEnterpriseWorkspace()) {
      throw enterpriseModelManagedError(
        "Local voice model management is unavailable in enterprise workspaces.",
        { surface: "voice_local_model_action" },
      );
    }
    const retention = this.settings.resolveEffectiveRoute().retention;
    return this.localModels.modelAction({ ...input, retention });
  }

  async create(input: VoiceSessionCreateInput, ownerSessionId: string | null, origin: string | null): Promise<VoiceSessionTicketView> {
    if (this.switchingSettings) {
      throw new ApiError(409, "voice_settings_switching", "Voice settings are updating; retry shortly.");
    }
    const enterprise = this.settings.isEnterpriseWorkspace();
    let route: ResolvedVoiceRoute | null = null;
    if (enterprise) {
      if (input.provider !== undefined) {
        throw enterpriseModelManagedError(
          "Custom voice provider overrides are not allowed in enterprise workspaces.",
          { surface: "voice_session_provider" },
        );
      }
      const authorized = this.confirmEnterpriseVoicePolicy
        ? await this.confirmEnterpriseVoicePolicy()
        : this.settings.isEnterpriseVoiceAuthorized();
      if (!authorized) {
        throw new ApiError(403, "enterprise_voice_unauthorized", "Enterprise voice authorization could not be confirmed.");
      }
    } else {
      const settings = this.settings.runtime();
      if (!settings.enabled) throw new ApiError(404, "voice_unavailable", "Realtime voice is not enabled");
      route = this.settings.resolveEffectiveRoute(settings, input.provider);
    }
    const channel = await this.prisma.channel.findFirst({
      where: { id: input.channelId, archivedAt: null },
      include: {
        members: {
          orderBy: { ordinal: "asc" },
          include: { bot: { include: { conversation: true } } },
        },
      },
    });
    if (route && (!route.effectiveRoute.stt.available || !route.effectiveRoute.tts.available)) {
      const personal = !enterprise && this.settings.runtime();
      if (
        !personal ||
        channel?.kind !== "bot_dm" ||
        route.localOnly ||
        !personal.geminiApiKey ||
        personal.realtimeMode === "classic" ||
        personal.realtimeMode === "cascaded"
      )
        throw new ApiError(409, "voice_provider_unconfigured", "The selected voice STT or TTS route is not configured");
    }
    const directBot = channel?.members.find((member) => member.botId === input.botId)?.bot;
    let bot = directBot;
    let participantBotIds: string[] = [];
    if (channel?.kind === "group") {
      const requested = input.participantBotIds ?? [];
      const requestedIds = new Set(requested);
      const activeMembers = channel.members.filter((member) => member.bot.status === "active");
      const activeIds = new Set(activeMembers.map((member) => member.botId));
      if (
        requestedIds.size < 1 ||
        requestedIds.size > groupMaxMembers(channel.groupMode) ||
        requested.some((botId) => !activeIds.has(botId)) ||
        !requestedIds.has(input.botId)
      ) {
        throw new ApiError(400, "voice_invalid_participants", "Voice participants are invalid");
      }
      participantBotIds = channel.members
        .filter((member) => member.bot.status === "active" && requestedIds.has(member.botId))
        .map((member) => member.botId);
      bot = channel.members.find((member) => member.botId === input.botId)?.bot;
    }
    // An external conversation belongs to an outside chat; the app has no microphone path into it.
    if (channel?.kind === "external_dm") throw new ApiError(409, "external_channel_read_only", "This conversation is read-only in the app");
    if (!channel || !bot?.conversation) throw new ApiError(404, "voice_target_not_found", "Bot conversation was not found");
    if (ownerSessionId) {
      const active = await this.prisma.voiceSession.count({ where: { ownerSessionId, status: { in: ["created", "active"] }, expiresAt: { gt: new Date() } } });
      if (active >= 3) throw new ApiError(429, "voice_concurrency_limit", "Too many active voice sessions");
    }

    if (enterprise) {
      // Enterprise voice routes exclusively through Hub 003 using real bot.ownerUserId and bot.ownershipEpoch;
      // never consult local VoiceSettings credentials or unauthorized voice-local.
      const hubRoute = await this.resolveEnterpriseVoiceRoute(input, ownerSessionId, {
        ownerUserId: bot.ownerUserId ?? null,
        ownershipEpoch: typeof bot.ownershipEpoch === "number" ? bot.ownershipEpoch : 1,
      });
      const interaction = this.settings.runtime().interaction;
      const language = hubRoute.language || "zh-CN";
      const voice = hubRoute.voice || "default";
      route = {
        localOnly: false,
        retention: "balanced",
        legacyProvider: "volcengine",
        stt: {
          kind: "compatible",
          baseUrl: toHubGatewayV1Url(hubRoute.sttGatewayUrl),
          apiKey: hubRoute.sttToken,
          resolveRequestHeaders: hubRoute.resolveSttHeaders,
          model: "realtime_stt",
          language,
        },
        tts: {
          kind: "compatible",
          baseUrl: toHubGatewayV1Url(hubRoute.ttsGatewayUrl),
          apiKey: hubRoute.ttsToken,
          resolveRequestHeaders: hubRoute.resolveTtsHeaders,
          model: "realtime_tts",
          voice,
          language,
          format: "pcm",
        },
        effectiveRoute: {
          localOnly: false,
          stt: {
            kind: "compatible",
            model: "",
            language,
            available: true,
            dataLocation: "cloud",
          },
          tts: {
            kind: "compatible",
            model: "",
            voice,
            language,
            available: true,
            dataLocation: "cloud",
          },
        },
        interaction: { ...interaction },
      };
    }
    const resolvedRoute = route!;

    const effectiveVoice = resolveVoiceForTtsRoute(bot.voice, resolvedRoute.tts);
    const routeSummary: Record<string, unknown> = enterprise
      ? {
          localOnly: false,
          ttsVoice: effectiveVoice,
          interaction: { ...resolvedRoute.interaction },
        }
      : {
          localOnly: resolvedRoute.localOnly,
          sttKind: resolvedRoute.stt.kind,
          sttModel: resolvedRoute.stt.model,
          ttsKind: resolvedRoute.tts.kind,
          ttsModel: resolvedRoute.tts.model,
          ttsVoice: effectiveVoice,
          interaction: { ...resolvedRoute.interaction },
        };
    const session = await this.prisma.voiceSession.create({
      data: {
        botId: input.botId,
        conversationId: bot.conversation.id,
        channelId: input.channelId,
        ownerSessionId,
        clientPlatform: input.clientPlatform,
        clientInstanceId: input.clientInstanceId,
        provider: enterprise ? "hub-managed" : resolvedRoute.legacyProvider,
        // Blank means "use the provider default"; it is resolved safely per active TTS route when speaking.
        voice: bot.voice.trim(),
        participantBotIds,
        routeSummary: routeSummary as never,
        status: "created",
        expiresAt: new Date(Date.now() + VOICE_MAX_SESSION_MS),
      },
    });
    const epoch = this.settingsEpoch;
    const personalSettings = !enterprise && channel.kind === "bot_dm" ? this.settings.runtime() : null;
    const canGeminiLive = Boolean(
      personalSettings &&
        !resolvedRoute.localOnly &&
        personalSettings.geminiApiKey &&
        (personalSettings.realtimeMode === "auto" || personalSettings.realtimeMode === "live")
    );
    const live = canGeminiLive && personalSettings
      ? {
          apiKey: personalSettings.geminiApiKey,
          voice: [bot.voice, effectiveVoice].find(v => GEMINI_VOICE_NAMES.includes(v)) ?? GEMINI_VOICE_DEFAULTS.voice,
          language: resolvedRoute.stt.language?.trim() || undefined,
        }
      : undefined;
    const cascaded = Boolean(
      !live &&
        personalSettings &&
        this.streamInfer &&
        resolvedRoute.effectiveRoute.stt.available &&
        resolvedRoute.effectiveRoute.tts.available &&
        (personalSettings.realtimeMode === "auto" || personalSettings.realtimeMode === "cascaded")
    );
    const expiry = setTimeout(() => void this.closeSession(session.id, "Voice session expired")
      .catch(() => console.warn({ sessionId: session.id, reasonCode: "voice_close_failed" })),
      Math.max(0, session.expiresAt.getTime() - Date.now()));
    expiry.unref?.();
    this.expirations.set(session.id, expiry);
    this.sessionSnapshots.set(session.id, { route: resolvedRoute, settingsEpoch: epoch, voice: effectiveVoice, live, cascaded });
    return this.ticketView(session, origin, epoch);
  }

  private async resolveEnterpriseVoiceRoute(
    input: VoiceSessionCreateInput,
    ownerSessionId: string | null,
    botOwnership: { ownerUserId: string | null; ownershipEpoch: number },
  ): Promise<EnterpriseVoiceGatewayRoute> {
    if (this.authorizeEnterpriseVoice) {
      return this.authorizeEnterpriseVoice({
        botId: input.botId,
        channelId: input.channelId,
        ownerSessionId,
        ownerUserId: botOwnership.ownerUserId,
        ownershipEpoch: botOwnership.ownershipEpoch,
      });
    }
    const hubClient = createHubModelClientIfEnterprise();
    if (!hubClient) {
      throw new ApiError(
        503,
        "policy_unconfirmed",
        "Enterprise Hub voice gateway is not configured; refusing to fall back to local voice credentials.",
      );
    }
    const enterpriseId = process.env.OUTCOMEGO_ENTERPRISE_ID?.trim() ?? "";
    const ownerUserId =
      botOwnership.ownerUserId?.trim() ||
      process.env.OUTCOMEGO_ENTERPRISE_OWNER_USER_ID?.trim() ||
      "enterprise_owner";
    const ownershipEpoch = botOwnership.ownershipEpoch;
    const authorizeStage = (capability: "realtime_stt" | "realtime_tts", signal?: AbortSignal) =>
      hubClient.authorizeInvocation(
        {
          invocationId: crypto.randomUUID(),
          spaceMode: "enterprise",
          spaceId: enterpriseId,
          ownerUserId,
          botId: input.botId,
          ownershipEpoch,
          runId: null,
          capability,
          runtimeEngine: "pi",
          costBearer: { enterpriseId },
          sideEffectPending: false,
          retryBudget: {
            retryOwner: "hub",
            attemptNo: 1,
            maxAttempts: 1,
            allowPiInternalRetries: false,
            allowQueueReplay: false,
          },
          modelSourceMode: "hub_managed",
        },
        { signal }
      );
    const [initialSttAuth, initialTtsAuth] = await Promise.all([
      authorizeStage("realtime_stt"),
      authorizeStage("realtime_tts"),
    ]);
    let pendingSttAuth: typeof initialSttAuth | null = initialSttAuth;
    let pendingTtsAuth: typeof initialTtsAuth | null = initialTtsAuth;

    return {
      sttGatewayUrl: initialSttAuth.gatewayUrl,
      sttToken: initialSttAuth.invocationToken,
      ttsGatewayUrl: initialTtsAuth.gatewayUrl,
      ttsToken: initialTtsAuth.invocationToken,
      resolveSttHeaders: async (signal) => {
        const auth = pendingSttAuth ?? (await authorizeStage("realtime_stt", signal));
        pendingSttAuth = null;
        return buildVoiceLeaseHeaders({
          invocationToken: auth.invocationToken,
          handle: auth.handle,
          invocationId: auth.invocationId,
          capability: "realtime_stt",
          enterpriseId: auth.enterpriseId ?? enterpriseId,
          ownerUserId: auth.ownerUserId ?? ownerUserId,
        });
      },
      resolveTtsHeaders: async (signal) => {
        const auth = pendingTtsAuth ?? (await authorizeStage("realtime_tts", signal));
        pendingTtsAuth = null;
        return buildVoiceLeaseHeaders({
          invocationToken: auth.invocationToken,
          handle: auth.handle,
          invocationId: auth.invocationId,
          capability: "realtime_tts",
          enterpriseId: auth.enterpriseId ?? enterpriseId,
          ownerUserId: auth.ownerUserId ?? ownerUserId,
        });
      },
    };
  }

  private async ticketView(session: Parameters<VoiceService["view"]>[0], origin: string | null, epoch = this.settingsEpoch): Promise<VoiceSessionTicketView> {
    const protocols = await this.ticket({ id: session.id, ownerSessionId: (session as { ownerSessionId?: string | null }).ownerSessionId ?? null }, origin, epoch);
    return { ...this.view(session), path: `/api/v0/voice/sessions/${encodeURIComponent(session.id)}/stream`, protocols: protocols as [typeof VOICE_PROTOCOL, string] };
  }

  async get(sessionId: string, ownerSessionId: string | null): Promise<{ session: VoiceSessionView; turns: VoiceTurnView[] }> {
    const session = await this.authorizedSession(sessionId, ownerSessionId);
    const turns = await this.prisma.voiceTurn.findMany({ where: { sessionId }, orderBy: { createdAt: "asc" } });
    return { session: this.view(session), turns: turns.map(turn => ({ id: turn.id, sessionId: turn.sessionId, status: turn.status as VoiceTurnView["status"], transcript: turn.transcript, userMessageId: turn.userMessageId, runId: turn.runId, assistantMessageIds: turn.assistantMessageIds, generation: turn.generation, createdAt: turn.createdAt.toISOString(), completedAt: turn.completedAt?.toISOString() ?? null })) };
  }

  async issueReconnectTicket(sessionId: string, ownerSessionId: string | null, origin: string | null) {
    if (this.settings.isEnterpriseWorkspace() && !this.settings.isEnterpriseVoiceAuthorized()) {
      throw new ApiError(403, "enterprise_voice_unauthorized", "Enterprise voice authorization could not be confirmed.");
    }
    const session = await this.authorizedSession(sessionId, ownerSessionId);
    if (["ended", "failed", "closing"].includes(session.status)) throw new ApiError(409, "voice_session_ended", "Voice session has ended");
    const snapshot = this.sessionSnapshots.get(sessionId);
    if (!snapshot || this.revokedSessionIds.has(sessionId)) {
      throw new ApiError(409, "voice_session_expired", "Voice session configuration expired. Start a new voice session.");
    }
    return this.ticketView(session, origin, snapshot.settingsEpoch);
  }

  async end(sessionId: string, ownerSessionId: string | null, reason = "stop") {
    await this.authorizedSession(sessionId, ownerSessionId);
    await this.closeSession(sessionId, reason);
    return { ok: true };
  }

  async upgrade(request: Request, server: Server<VoiceConnectionData>, sessionId: string) {
    const protocols = request.headers.get("sec-websocket-protocol")?.split(",").map(value => value.trim()) ?? [];
    const token = protocols.find(value => value.startsWith("ticket."));
    const ticket = token ? this.tickets.get(token) : undefined;
    if (token) this.tickets.delete(token);
    if (!ticket || !protocols.includes(VOICE_PROTOCOL) || ticket.sessionId !== sessionId || ticket.expiresAt <= Date.now() || ticket.origin !== nativeOrigin(request.headers.get("origin"))) return new Response("Voice access denied", { status: 403 });
    if (this.settings.isEnterpriseWorkspace() && !this.settings.isEnterpriseVoiceAuthorized()) {
      return new Response("Enterprise voice authorization revoked", { status: 403 });
    }
    if (this.switchingSettings || this.revokedSessionIds.has(sessionId)) {
      return new Response("Voice session ticket invalidated by settings change", { status: 409 });
    }
    const session = await this.prisma.voiceSession.findUnique({ where: { id: sessionId }, include: { channel: true } });
    if (!session || session.expiresAt <= new Date() || ["ended", "failed"].includes(session.status)) return new Response("Voice session has ended", { status: 409 });
    const snapshot = this.sessionSnapshots.get(sessionId);
    if (!snapshot) {
      await this.prisma.voiceSession.updateMany({ where: { id: sessionId, status: { notIn: ["ended", "failed"] } }, data: { status: "ended", endedAt: new Date(), closeReason: "snapshot_expired" } });
      return new Response("Voice session snapshot expired", { status: 409 });
    }
    const previous = this.connections.get(sessionId);
    await previous?.close(1000, "Voice session reconnected");
    let inputCodec: NativeOpusCodec | null = null;
    let outputCodec: NativeOpusCodec | null = null;
    let activeTts: StreamingTts | null = null;
    let ttsChain = Promise.resolve();
    // Narration waiting in the chain that has not begun speaking. A real answer drops these;
    // a narration that already started is always read to the end.
    const queuedNarrations = new Set<{ dropped: boolean }>();
    let echoCancellation = true;
    // Per-turn timestamps for one latency line: where the wait between speech and sound goes.
    let activeTiming: VoiceTurnTiming | null = null;
    let lastOpening: string | null = null;
    const logLatency = (kind: string) => {
      const timing = activeTiming;
      if (!timing || timing.logged) return;
      timing.logged = true;
      const at = Date.now();
      const since = (value?: number) => (value === undefined ? null : value - timing.endedAt);
      console.info(JSON.stringify({
        event: "voice.turn_latency",
        sessionId,
        turnId: timing.turnId,
        firstAudioKind: kind,
        sttKind: snapshot.route.stt.kind,
        ttsKind: snapshot.route.tts.kind,
        sttFinalMs: since(timing.sttDoneAt),
        openingMs: since(timing.openingAudioAt),
        acceptedMs: since(timing.acceptedAt),
        firstTextMs: since(timing.firstTextAt),
        firstTtsSentMs: since(timing.firstTtsSentAt),
        firstAudioMs: at - timing.endedAt,
      }));
    };
    const sttFactory = this.providers.sttFactory(snapshot.route.stt);
    const ttsFactory = this.providers.ttsFactory(snapshot.route.tts);
    const language = snapshot.route.stt.language;
    const ttsLanguage = snapshot.route.tts.language;
    const interaction = snapshot.route.interaction;
    const negotiatedFeatures = new Set<VoiceFeature>();
    let turnController: VoiceTurnController | null = null;
    // Only cloud WebSocket TTS pools warm connections ahead of time; HTTP adapters never open empty requests.
    const ttsPool = ttsFactory.capabilities.warmable
      ? new WarmTtsPool(() => ttsFactory.open({ language: ttsLanguage, voice: snapshot.voice }))
      : null;
    // Track session-scoped leases on managed local models so `retention: "release"` unloads at session end.
    const heldLeases = new Set<string>();
    const warmManagedModel = async (stage: "stt" | "tts"): Promise<boolean> => {
      const stageRoute = stage === "stt" ? snapshot.route.stt : snapshot.route.tts;
      if (stageRoute.kind !== "managed") return true;
      const abort = new AbortController();
      this.activeOperations.add(abort);
      if (negotiatedFeatures.has("managedModels")) {
        connection.send({ type: "model.status", stage, status: "loading", modelId: stageRoute.model });
      }
      try {
        const ok = await this.localModels.warmModel(stageRoute.model, snapshot.route.retention, abort.signal);
        if (ok && !heldLeases.has(stageRoute.model) && !connection.isClosed) {
          const leased = await this.localModels.acquireLease(stageRoute.model, abort.signal);
          if (leased) heldLeases.add(stageRoute.model);
        }
        if (negotiatedFeatures.has("managedModels") && !connection.isClosed) {
          connection.send({ type: "model.status", stage, status: ok ? "ready" : "failed", modelId: stageRoute.model });
        }
        return ok;
      } finally {
        this.activeOperations.delete(abort);
      }
    };
    const cancelTts = async () => {
      const stream = activeTts;
      activeTts = null;
      await stream?.cancel().catch(() => undefined);
    };
    const speak = (
      text: string,
      generation: number,
      kind: "answer" | "narration" = "answer",
      speakerBotId = session.botId,
      speakerVoice?: string,
      onAudible?: () => void
    ) => {
      const narration = kind === "narration" ? { dropped: false } : null;
      if (narration) queuedNarrations.add(narration);
      else for (const queued of queuedNarrations) queued.dropped = true;
      ttsChain = ttsChain.catch(() => undefined).then(async () => {
        if (narration) {
          queuedNarrations.delete(narration);
          if (narration.dropped) return;
        }
        if (!outputCodec || generation !== connection.media.currentGeneration) return;
        // Called once, when this message is the one being heard: after everything queued before it has
        // played. A caption shown at publication time would run ahead of the voice.
        let announced = false;
        const announce = () => {
          if (announced) return;
          announced = true;
          onAudible?.();
        };
        const untilEarlierSpeechPlayed = async () => connection.waitForPlayback(
          generation,
          connection.media.queuedFrames * VOICE_FRAME_MS,
          connection.media.bufferedMs + 3_000
        );
        if (!text.trim()) {
          if (onAudible && await untilEarlierSpeechPlayed()) announce();
          return;
        }
        // Spec §4.3: without AEC or when interrupt is disabled, wait for any active recording turn to finish before starting playback.
        if ((!echoCancellation || !interaction.allowInterrupt) && turnController?.hasActiveTurn) {
          await turnController.waitUntilNoActiveTurn();
          if (!outputCodec || generation !== connection.media.currentGeneration) return;
        }
        const routeDefaultVoice = snapshot.route.tts.voice;
        const selectedVoice = resolveVoiceForTtsRoute(speakerVoice ?? snapshot.voice, snapshot.route.tts);
        const useWarmPool = Boolean(ttsPool) && selectedVoice === snapshot.voice;
        // Retry once on a fresh connection if a warmed WS went stale, OR once on the active route's default voice if a custom voice was rejected before any audio.
        for (let attempt = 0; attempt < 2; attempt += 1) {
        const attemptVoice = attempt === 0 ? selectedVoice : routeDefaultVoice;
        const { stream, warmed } = attempt === 0 && useWarmPool && ttsPool
          ? await ttsPool.take()
          : { stream: await ttsFactory.open({ language: ttsLanguage, voice: attemptVoice }), warmed: false };
        activeTts = stream;
        let started = false;
        try {
          if (kind === "answer" && activeTiming) activeTiming.firstTtsSentAt ??= Date.now();
          await stream.writeText(text);
          // Synthesis starts now, so this message is ready the moment the earlier one finishes playing.
          await stream.end();
          if (onAudible) {
            if (!await untilEarlierSpeechPlayed()) {
              await stream.cancel().catch(() => undefined);
              return;
            }
            announce();
          }
          let pending: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
          for await (const chunk of stream.audio) {
            if (generation !== connection.media.currentGeneration) return;
            pending = concatBytes(pending, chunk);
            while (pending.byteLength >= 960) {
              const pcm = new Int16Array(pending.buffer.slice(pending.byteOffset, pending.byteOffset + 960));
              pending = pending.slice(960);
              const packet = await outputCodec.encode(pcm);
              if (!started) {
                started = true;
                connection.send({ type: "audio.started", turnId: "", generation, speakerBotId });
                if (kind === "answer") logLatency(kind);
                else if (activeTiming) activeTiming.openingAudioAt ??= Date.now();
              }
              await connection.queueAudio(packet, Date.now());
            }
          }
          if (pending.byteLength > 0 && generation === connection.media.currentGeneration) {
            const padded = new Uint8Array(960);
            padded.set(pending);
            await connection.queueAudio(await outputCodec.encode(new Int16Array(padded.buffer)), Date.now());
          }
          return;
        } catch (error) {
          const canFallbackVoice =
            !started &&
            attempt === 0 &&
            attemptVoice !== routeDefaultVoice &&
            generation === connection.media.currentGeneration &&
            error instanceof ApiError &&
            error.status === 400 &&
            error.code !== "voice_format_unsupported";
          if (((warmed && !started) || canFallbackVoice) && attempt === 0 && generation === connection.media.currentGeneration) {
            continue;
          }
          announce();
          // A rejected synthesis request must reach the user instead of leaving a silent call.
          const errorCode = error instanceof ApiError ? error.code : "voice_tts_failed";
          connection.send({ type: "error", code: errorCode, message: error instanceof Error ? error.message : "Voice synthesis failed", retryable: true });
          return;
        } finally {
          if (activeTts === stream) activeTts = null;
        }
        }
      });
      return ttsChain;
    };
    this.groupAnswerSinks.set(sessionId, ({ text, generation, speakerBotId, voice, onAudible }) =>
      speak(text, generation, "answer", speakerBotId, voice, onAudible)
    );
    const createTurnController = async (initialInputMode: "open" | "hold") => {
      const vadEngine = await createVoiceVadEngine({
        mode: interaction.vad,
        endSilenceMs: interaction.endSilenceMs,
        maxTurnMs: VOICE_MAX_TURN_MS,
      });
      return new VoiceTurnController({
        sessionId,
        vadEngine,
        initialInputMode,
        allowInterrupt: interaction.allowInterrupt,
        recoverNoise: interaction.recoverNoise,
        supportsPauseOutput: () => negotiatedFeatures.has("pauseOutput"),
        openStt: () => sttFactory.open({ language }),
        isPlaybackActive: () => connection.media.bufferedMs > 0,
        getOutputGeneration: () => connection.media.currentGeneration,
        isEchoCancellationEnabled: () => echoCancellation,
        onTurnStarted: turnId => {
          connection.send({ type: "turn.started", turnId });
          // The user is speaking, so a reply is coming; make sure a connection or local TTS model is ready for it.
          ttsPool?.warm();
          void warmManagedModel("tts");
        },
        onPartialTranscript: (turnId, text) => {
          connection.send({ type: "transcript.partial", turnId, text, isFinal: false });
        },
        onFinalTranscript: (turnId, text) => {
          connection.send({ type: "transcript.final", turnId, text, isFinal: true });
        },
        onTurnDiscarded: (turnId, reason, characters, durationMs) => {
          if (characters > 0) {
            console.info(JSON.stringify({ event: "voice.turn_discarded", sessionId, turnId, reason, characters, durationMs }));
          }
        },
        onCandidateHold: (generation, turnId) => {
          if (generation !== connection.media.currentGeneration) return;
          connection.holdOutput();
          connection.send({ type: "output.hold", generation, turnId });
        },
        onCandidateResume: (generation, turnId) => {
          if (generation !== connection.media.currentGeneration) return;
          connection.resumeOutput();
          connection.send({ type: "output.resume", generation, turnId });
        },
        onBargeIn: async (turnId, expectedGeneration) => {
          if (expectedGeneration !== undefined && expectedGeneration !== connection.media.currentGeneration) {
            return;
          }
          const generation = connection.stopOutputGeneration();
          // Emit barge_in & audio.stopped before awaiting cancelTts so they always precede transcript.final.
          connection.send({ type: "barge_in", turnId, generation });
          connection.send({ type: "audio.stopped", generation, reason: "barge_in" });
          await cancelTts();
        },
        onAcceptTranscript: async ({ turnId, text, durationMs, timing }) => {
          activeTiming = timing;
          if (session.channel.kind === "bot_dm") {
            // A fixed acknowledgement covers the wait while the agent starts. It is spoken like a queued
            // narration, so the real answer replaces it if that arrives first.
            const opening = pickOpening(text, lastOpening);
            lastOpening = opening;
            void speak(opening, connection.media.currentGeneration, "narration");
          }
          await this.acceptTranscript({
            sessionId,
            turnId,
            text,
            durationMs,
            onReply: (replyText, _generation, kind) => {
              if (timing && kind === "answer") timing.firstTextAt ??= Date.now();
              return speak(replyText, connection.media.currentGeneration, kind);
            },
          }, session.ownerSessionId);
          timing.acceptedAt = Date.now();
        },
        onError: (code, message, retryable) => {
          connection.send({ type: "error", code, message, retryable });
        },
      });
    };
    let live: LiveVoiceCoordinator | undefined;
    let brain: RealtimeVoiceBrain | undefined;
    let cascadedBrain: CascadedVoiceBrain | undefined;
    let mode: "open" | "hold" = "open";
    // A cancelled push-to-talk recording must never reach the provider.
    let press: { id: string; frames: Int16Array[] } | undefined;
    let fallback: Promise<void> | undefined;
    let uplinkFrames = 0;
    let uplinkPeak = 0;
    let uplinkLastLogAt = 0;

    const classic = async () => {
      turnController = await createTurnController(mode);
      if (connection.isClosed) return turnController.close();
      ttsPool?.warm();
      await warmManagedModel("stt");
    };
    const connection: VoiceSessionConnection = new VoiceSessionConnection({
      sessionId,
      onHello: async (helloEchoCancellation, helloMessage) => {
        if (inputCodec) return;
        try {
          inputCodec = new NativeOpusCodec(VOICE_INPUT_SAMPLE_RATE);
          outputCodec = new NativeOpusCodec(VOICE_OUTPUT_SAMPLE_RATE);
        } catch (error) {
          connection.send({ type: "error", code: "voice_codec_unavailable", message: error instanceof Error ? error.message : "Voice codec is unavailable", retryable: false });
          await connection.close(1011, "Voice codec unavailable");
          return;
        }
        echoCancellation = helloEchoCancellation !== false;
        negotiatedFeatures.clear();
        for (const candidate of helloMessage.features ?? []) {
          if ((SUPPORTED_VOICE_FEATURES as readonly string[]).includes(candidate)) {
            negotiatedFeatures.add(candidate as VoiceFeature);
          }
        }
        const initialInputMode =
          negotiatedFeatures.has("pushToTalk") && helloMessage.inputMode === "hold" ? "hold" : "open";
        mode = initialInputMode;
        if ((snapshot.live || snapshot.cascaded) && !this.settings.isEnterpriseWorkspace()) {
          try {
            const seed = await liveSeed(this.prisma, {
              ...session,
              language: snapshot.live?.language ?? (language.trim() || undefined),
            });
            if (connection.isClosed) return;
            const engine = snapshot.live ? "gemini_live" : "cascaded_llm";
            if (snapshot.live) {
              const inferredLanguage =
                snapshot.live.language ||
                (/[\u4e00-\u9fff]/.test(seed.systemInstruction) ? "zh-Hans" : undefined);
              brain = this.createBrain({ ...snapshot.live, language: inferredLanguage });
            } else {
              cascadedBrain = new CascadedVoiceBrain({
                sessionId,
                infer: this.streamInfer!,
                sttFactory,
                ttsFactory,
                language,
                ttsLanguage,
                voice: snapshot.voice,
                routeDefaultVoice: snapshot.route.tts.voice,
                interaction,
                initialInputMode,
                isPlaybackActive: () => connection.media.bufferedMs > 0,
                getOutputGeneration: () => connection.media.currentGeneration,
                isEchoCancellationEnabled: () => echoCancellation,
                supportsPauseOutput: () => negotiatedFeatures.has("pauseOutput"),
                onCandidateHold: (generation, turnId) => {
                  if (generation !== connection.media.currentGeneration) return;
                  connection.holdOutput();
                  connection.send({ type: "output.hold", generation, turnId });
                },
                onCandidateResume: (generation, turnId) => {
                  if (generation !== connection.media.currentGeneration) return;
                  connection.resumeOutput();
                  connection.send({ type: "output.resume", generation, turnId });
                },
                onWarmManagedTts: () => {
                  void warmManagedModel("tts");
                },
                onError: (code, message, retryable) => {
                  connection.send({ type: "error", code, message, retryable });
                },
              });
              brain = cascadedBrain;
            }
            const playback = new LiveVoicePlayback(connection, outputCodec);
            const bridge = session.clientPlatform === "macos" && helloMessage.features?.includes("screenControl")
              ? this.screenBridge : undefined;
            live = new LiveVoiceCoordinator({
              sessionId, botId: session.botId, channelId: session.channelId, enterprise: false,
              engine,
              bridge, brain, backend: this.channels.liveVoiceBackend(session, this.runs, { engine }),
              send: message => connection.send(message),
              generation: () => connection.media.currentGeneration,
              play: (pcm, _turnId, flush) => playback.push(pcm, flush),
              stopAudio: () => playback.stop(),
              unavailable: () => {
                if (!live || connection.isClosed) return;
                live.interrupted();
                void live.close();
                live = brain = cascadedBrain = undefined;
                if (negotiatedFeatures.delete("screenControl")) connection.send({
                  type: "screen_control.state", enabled: false, state: "off", reasonCode: "live_brain_unavailable",
                });
                fallback = classic().catch(() => connection.close(1011, "Voice fallback failed"));
              },
            });
            await live.connect(seed);
            if (cascadedBrain) {
              await warmManagedModel("stt");
            }
            if (bridge) negotiatedFeatures.add("screenControl");
          } catch {
            void live?.close();
            brain?.close();
            live = brain = cascadedBrain = undefined;
            console.warn({ sessionId, engine: "classic", reasonCode: "live_brain_unavailable" });
          }
        }
        if (connection.isClosed) return;
        if (!live) await (fallback ?? classic());
        if (connection.isClosed) return;

        await this.prisma.voiceSession.updateMany({
          where: { id: sessionId, status: { in: ["created", "active"] } }, data: { status: "active" },
        });
        const featuresList = Array.from(negotiatedFeatures);
        const activeVadMode = cascadedBrain?.vadMode ?? turnController?.vadEngine.activeMode;
        const activeVadFallbackReason =
          cascadedBrain?.vadFallbackReason ?? turnController?.vadEngine.fallbackReason;
        connection.send({
          type: "ready",
          input: voiceInputConfig(),
          output: voiceOutputConfig(),
          echoCancellation,
          ...(featuresList.length > 0 ? { features: featuresList, inputMode: initialInputMode } : {}),
          vadMode: activeVadMode,
          ...(activeVadFallbackReason
            ? { vadFallbackReason: activeVadFallbackReason }
            : {}),
        });
      },
      onControl: async message => {
        if (message.type === "screen_control.set") {
          if (live) void live.setScreen(message);
          else connection.send({ type: "screen_control.state", enabled: false, state: "off",
            reasonCode: this.settings.isEnterpriseWorkspace() ? "screen_space_unsupported" : "screen_off" });
          return;
        }
        if (live && brain) {
          if (message.type === "client_ready") return;
          if (message.type === "cancel_turn") return live.interrupt();
          if (negotiatedFeatures.has("pushToTalk")) {
            if (cascadedBrain) {
              if (message.type === "input.mode") {
                const result = cascadedBrain.setInputMode(message.mode);
                mode = result.mode;
                connection.send({
                  type: "input.mode_ack",
                  mode: result.mode,
                  accepted: result.accepted,
                  ...(result.reason ? { reason: result.reason } : {}),
                });
                return;
              }
              if (message.type === "ptt.start") {
                await cascadedBrain.pttStart(message.pressId);
                return;
              }
              if (message.type === "ptt.end") {
                cascadedBrain.pttEnd(message.pressId);
                return;
              }
              if (message.type === "ptt.cancel") {
                await cascadedBrain.pttCancel(message.pressId);
                return;
              }
            } else {
              if (message.type === "input.mode") {
                mode = message.mode;
                press = undefined;
                connection.send({ type: "input.mode_ack", mode, accepted: true });
              }
              if (mode === "hold" && message.type === "ptt.start" && !press) press = { id: message.pressId, frames: [] };
              if ((message.type === "ptt.end" || message.type === "ptt.cancel") && press && press.id === message.pressId) {
                const frames = press.frames;
                press = undefined;
                if (message.type === "ptt.end" && frames.length) {
                  const activeBrain = brain;
                  for (const pcm of frames) activeBrain.pushInputPcm(pcm);
                  activeBrain.endInput();
                }
              }
            }
          }
        }
        if (message.type === "ping") connection.send({ type: "pong" });
        // The client is ready to play once it has answered `ready`, so the greeting waits for that.
        // Greet first, so the user hears the call is live without having to speak. A reconnect stays silent.
        if (message.type === "client_ready" && !greeted.has(sessionId)) {
          greeted.add(sessionId);
          const greeting = pickGreeting(language, Math.random, session.participantBotIds.length > 1);
          // Show the greeting as a caption too; clients that only play audio would otherwise see nothing.
          connection.send({ type: "reply.message", turnId: "", messageId: `greeting:${sessionId}`, text: greeting, generation: connection.media.currentGeneration, speakerBotId: session.botId });
          void speak(greeting, connection.media.currentGeneration, "narration");
        }
        if (message.type === "playback.ack") {
          connection.acknowledgePlayback(message.generation, message.frameSequence);
        }
        if (message.type === "input.mode" && negotiatedFeatures.has("pushToTalk") && turnController) {
          const result = turnController.setInputMode(message.mode);
          connection.send({
            type: "input.mode_ack",
            mode: result.mode,
            accepted: result.accepted,
            ...(result.reason ? { reason: result.reason } : {}),
          });
        }
        if (message.type === "ptt.start" && negotiatedFeatures.has("pushToTalk") && turnController) {
          await turnController.pttStart(message.pressId);
        }
        if (message.type === "ptt.end" && negotiatedFeatures.has("pushToTalk") && turnController) {
          turnController.pttEnd(message.pressId);
        }
        if (message.type === "ptt.cancel" && negotiatedFeatures.has("pushToTalk") && turnController) {
          await turnController.pttCancel(message.pressId);
        }
        if (message.type === "stop") {
          turnController?.clearAllCandidates();
          const stoppedGen = connection.stopOutputGeneration();
          await cancelTts();
          connection.send({ type: "audio.stopped", generation: stoppedGen, reason: "stop" });
          await this.closeSession(sessionId, "stop");
        }
        if (message.type === "cancel_turn") {
          turnController?.clearAllCandidates();
          const stoppedGen = connection.stopOutputGeneration();
          await cancelTts();
          connection.send({ type: "audio.stopped", generation: stoppedGen, reason: "cancel" });
          await turnController?.cancelActive();
          if (message.turnId) await this.cancelTurn(sessionId, message.turnId);
        }
      },
      onInputFrame: async bytes => {
        const frame = decodeVoiceFrame(bytes, "input");
        if (!inputCodec) throw new Error("Voice codec is not ready");
        const pcm = await inputCodec.decode(frame.payload);
        const sttPcm = resamplePcm16(pcm, VOICE_INPUT_SAMPLE_RATE, 16_000);
        if (brain) {
          if (cascadedBrain) {
            cascadedBrain.pushInputPcm(sttPcm);
            return;
          }
          if (mode === "open") {
            uplinkFrames += 1;
            for (let i = 0; i < sttPcm.length; i += 4) {
              const abs = Math.abs(sttPcm[i]!);
              if (abs > uplinkPeak) uplinkPeak = abs;
            }
            const now = Date.now();
            if (uplinkFrames === 1 || now - uplinkLastLogAt >= 5000) {
              console.info({ sessionId, engine: "gemini_live", uplinkFrames, uplinkPeak });
              uplinkPeak = 0;
              uplinkLastLogAt = now;
            }
            brain.pushInputPcm(sttPcm);
          }
          else if (press && press.frames.length < VOICE_MAX_TURN_MS / VOICE_FRAME_MS) press.frames.push(sttPcm);
          return;
        }
        await fallback;
        await turnController?.observePcm(sttPcm);
      },
      onClose: async reason => {
        const owns = this.connections.get(sessionId) === connection;
        if (owns) this.connections.delete(sessionId);
        void live?.close();
        if (owns && reason !== "Voice session reconnected") {
          await this.closeSession(sessionId, reason).catch(() => console.warn({ sessionId, reasonCode: "voice_close_failed" }));
        }
        press = undefined;
        await turnController?.close();
        turnController = null;
        ttsPool?.close();
        await cancelTts();
        for (const modelId of heldLeases) {
          await this.localModels.releaseLease(modelId);
        }
        heldLeases.clear();
        await inputCodec?.close();
        await outputCodec?.close();
        inputCodec = null;
        outputCodec = null;
        if (this.connections.get(sessionId) === connection) this.connections.delete(sessionId);
        this.groupAnswerSinks.delete(sessionId);
      },
    });
    this.connections.set(sessionId, connection);
    const data: VoiceConnectionData = { sessionId, connection };
    if (server.upgrade(request, { data, headers: { "sec-websocket-protocol": VOICE_PROTOCOL } })) return;
    this.connections.delete(sessionId);
    return new Response("WebSocket upgrade required", { status: 400 });
  }

  websocket(): WebSocketHandler<VoiceConnectionData> { return VoiceSessionConnection.handler(); }

  async acceptTranscript(input: { sessionId: string; turnId?: string; text: string; durationMs: number; language?: string; onReply?: (text: string, generation: number, kind: "answer" | "narration") => Promise<void> }, ownerSessionId: string | null) {
    const session = await this.authorizedSession(input.sessionId, ownerSessionId);
    const text = input.text.trim().slice(0, 20_000);
    if (!text) return { accepted: false, reason: "empty_transcript" };
    if (input.turnId) {
      const existing = await this.prisma.voiceTurn.findUnique({ where: { id: input.turnId } });
      if (existing) {
        if (existing.sessionId !== session.id) {
          throw new ApiError(409, "voice_turn_conflict", "Voice turn does not belong to this session");
        }
        if (existing.status === "failed") {
          throw new ApiError(409, "voice_turn_failed", "Voice turn previously failed");
        }
        return {
          accepted: true,
          turnId: existing.id,
          userMessageId: existing.userMessageId,
          runId: existing.runId,
        };
      }
    }
    let turn;
    const enterprise = this.settings.isEnterpriseWorkspace();
    const sessionSnapshot = this.sessionSnapshots.get(session.id);
    const providerMetadata = enterprise
      ? {
          provider: "hub-managed",
          localOnly: false,
        }
      : sessionSnapshot
        ? {
            provider: session.provider,
            sttKind: sessionSnapshot.route.stt.kind,
            ttsKind: sessionSnapshot.route.tts.kind,
            localOnly: sessionSnapshot.route.localOnly,
          }
        : { provider: session.provider };
    try {
      turn = await this.prisma.voiceTurn.create({ data: { ...(input.turnId ? { id: input.turnId } : {}), sessionId: session.id, status: "processing", transcript: text, durationMs: input.durationMs, language: input.language, providerMetadata } });
    } catch (error) {
      if (input.turnId && (error as { code?: unknown })?.code === "P2002") {
        const existing = await this.prisma.voiceTurn.findUnique({ where: { id: input.turnId } });
        if (existing && existing.sessionId === session.id) {
          if (existing.status === "failed") {
            throw new ApiError(409, "voice_turn_failed", "Voice turn previously failed");
          }
          return {
            accepted: true,
            turnId: existing.id,
            userMessageId: existing.userMessageId,
            runId: existing.runId,
          };
        }
        throw new ApiError(409, "voice_turn_conflict", "Voice turn does not belong to this session");
      }
      throw error;
    }
    const clientId = `voice:${session.id}:${turn.id}`;
    try {
      const voice = voiceMessageMetadata({
        sessionId: session.id,
        turnId: turn.id,
        durationMs: input.durationMs,
        provider: enterprise ? ("hub-managed" as unknown as VoiceProviderId) : providerId(session.provider),
        language: input.language,
      });
      const response = session.channel.kind === "group"
        ? await this.sendGroupTranscript(session, text, clientId, voice)
        : await Effect.runPromise(this.channels.sendDirectMessage(session.conversationId, { content: text, clientId, voice }));
      const accepted = response as { message?: { id?: string }; run?: { id?: string } };
      const userMessageId = accepted.message?.id ?? null;
      const runId = session.channel.kind === "group" ? null : accepted.run?.id ?? null;
      await this.prisma.voiceTurn.update({ where: { id: turn.id }, data: { userMessageId, runId, status: "speaking" } });
      if (runId && session.channel.kind !== "group") {
        this.replies.register(runId, this.replySink(session.id, turn.id, runId, session.botId, input.onReply));
        const runs = this.sessionRuns.get(session.id) ?? new Set<string>();
        runs.add(runId);
        this.sessionRuns.set(session.id, runs);
        await this.replies.reconcileRun(runId);
      }
      return { accepted: true, turnId: turn.id, userMessageId, runId };
    } catch (error) {
      await this.prisma.voiceTurn.update({ where: { id: turn.id }, data: { status: "failed", completedAt: new Date() } });
      throw error;
    }
  }

  private async sendGroupTranscript(
    session: { id: string; botId: string; channelId: string; participantBotIds: string[]; provider: string },
    text: string,
    clientId: string,
    voice: ReturnType<typeof voiceMessageMetadata>
  ) {
    const members = await this.prisma.channelMember.findMany({
      where: {
        channelId: session.channelId,
        botId: { in: session.participantBotIds },
        bot: { status: "active" },
      },
      orderBy: { ordinal: "asc" },
      include: { bot: { select: { id: true, name: true } } },
    });
    // specs/021: in a coordinated group a spoken transcript follows the same
    // three-state wake as text — naming a participant wakes them, naming nobody
    // follows the wake policy/coordinator among the call participants.
    const channel = await this.prisma.channel.findUnique({
      where: { id: session.channelId },
      select: { groupMode: true, coordinatorBotId: true, wakePolicy: true },
    });
    const participants = members.map((member) => ({
      id: member.bot.id,
      name: member.bot.name,
    }));
    const responderIds =
      channel?.groupMode === "coordinated"
        ? resolveCoordinatedVoiceResponderIds(
            text,
            participants,
            channel.coordinatorBotId,
            channel.wakePolicy === "all_turns" ? "all_turns" : "chief_first",
            session.botId
          )
        : resolveVoiceResponders(text, participants, session.botId);
    return Effect.runPromise(
      this.channels.sendGroupMessage(
        session.channelId,
        { content: text, clientId, voice },
        { responderIds }
      )
    );
  }

  async onGroupDeliverySettled({ runId, roundId }: { runId: string; roundId: string }): Promise<void> {
    const run = await this.prisma.run.findUnique({
      where: { id: runId },
      include: { delivery: { include: { round: true } } },
    });
    if (!run || run.delivery?.roundId !== roundId) return;
    // A relay round is triggered by a bot reply, so the spoken origin is the user message that opened the room turn.
    const root = await this.prisma.channelMessage.findUnique({
      where: { id: run.delivery.round.rootMessageId },
      select: { metadata: true },
    });
    const rootMetadata =
      root?.metadata && !Array.isArray(root.metadata) && typeof root.metadata === "object"
        ? root.metadata as Record<string, unknown>
        : {};
    const voice =
      rootMetadata.voice &&
      typeof rootMetadata.voice === "object" &&
      !Array.isArray(rootMetadata.voice)
        ? rootMetadata.voice as { sessionId?: unknown; turnId?: unknown }
        : null;
    if (typeof voice?.sessionId !== "string" || typeof voice.turnId !== "string") return;
    const connection = this.connections.get(voice.sessionId);
    const speak = this.groupAnswerSinks.get(voice.sessionId);
    if (!connection || !speak) return;
    const turn = await this.prisma.voiceTurn.findUnique({ where: { id: voice.turnId } });
    if (!turn || turn.sessionId !== voice.sessionId) return;
    const roomNames = (await this.prisma.bot.findMany({
      where: { channelMemberships: { some: { channelId: run.delivery.round.channelId } } },
      select: { name: true },
    })).flatMap(bot => [bot.name, ...bot.name.trim().split(/\s+/)]);
    const messages = await this.prisma.channelMessage.findMany({
      where: { sourceRunId: runId, sender: "agent" },
      orderBy: { sequence: "asc" },
      include: { senderBot: { select: { id: true, voice: true } } },
    });
    for (const message of messages) {
      if (turn.assistantMessageIds.includes(message.id)) continue;
      const speakerBotId = message.senderBotId ?? run.botId;
      const generation = (turn.generation + 1) >>> 0;
      await this.prisma.voiceTurn.update({
        where: { id: turn.id },
        data: {
          assistantMessageIds: { push: message.id },
          generation,
          status: "speaking",
        },
      });
      turn.assistantMessageIds.push(message.id);
      turn.generation = generation;
      const callId = message.clientId?.startsWith("tool:") ? message.clientId.slice(5) : undefined;
      const streamed = callId ? this.groupStreams.get(runId)?.get(callId) : undefined;
      // Sentences already spoken while the bot was writing: only what came after is read now.
      const rest = streamed ? unspokenRemainder(message.content, streamed.raw) : message.content;
      const outputGeneration = streamed && rest !== null ? streamed.generation : connection.media.currentGeneration;
      // The caption appears when this message's voice starts, not when the text is published, so
      // it never runs ahead of the participant who is still speaking. A message that began streaming
      // already has its caption; this one replaces it with the full text.
      const showCaption = () => connection.send({
        type: "reply.message",
        turnId: turn.id,
        messageId: message.id,
        text: message.content,
        generation: outputGeneration,
        speakerBotId,
        ...(streamed ? { replaces: `stream:${runId}:${callId}` } : {}),
      });
      // The @ that hands the next turn to another participant is for the chat, not for the ear.
      const spoken = normalizeVoiceText(stripVoiceMentions(rest ?? message.content, roomNames));
      if (streamed && rest !== null && streamed.generation !== connection.media.currentGeneration) continue;
      void speak({
        text: spoken,
        generation: outputGeneration,
        speakerBotId,
        voice: message.senderBot?.voice ?? "",
        onAudible: showCaption,
      });
    }
    this.groupStreams.delete(runId);
    this.groupRunOwners.delete(runId);
  }

  private replySink(sessionId: string, turnId: string, runId: string, speakerBotId: string, onReply?: (text: string, generation: number, kind: "answer" | "narration") => Promise<void>) {
    let answered = false;
    // Sentences of a SendToUser message already spoken while the model was still writing it.
    const streamed = new Map<string, { raw: string; generation: number }>();
    return { deliverChunk: async (callId: string, text: string) => {
      const connection = this.connections.get(sessionId);
      if (!connection || !onReply) return false;
      const entry = streamed.get(callId) ?? { raw: "", generation: connection.media.currentGeneration };
      // The user cut in after this message began: the rest of it is not to be spoken.
      if (entry.generation !== connection.media.currentGeneration) return false;
      answered = true;
      streamed.set(callId, { raw: entry.raw + text, generation: entry.generation });
      const speakable = normalizeVoiceText(text);
      if (speakable) await onReply(speakable, entry.generation, "answer");
      return true;
    }, deliverReply: async ({ messageId, content, metadata, callId, raw }: { turnId: string; messageId: string; content: string; metadata: unknown; callId?: string; raw?: string }) => {
      const narration = (metadata as { type?: unknown } | null)?.type === "voice-narration";
      // Narration that arrives after the real answer is stale: it stays in the chat but is not spoken.
      if (narration && answered) return;
      if (!narration) answered = true;
      const turn = await this.prisma.voiceTurn.findUnique({ where: { id: turnId } });
      if (!turn || turn.runId !== runId || turn.assistantMessageIds.includes(messageId)) return;
      const turnGeneration = (turn.generation + 1) >>> 0;
      await this.prisma.voiceTurn.update({ where: { id: turn.id }, data: { assistantMessageIds: { push: messageId }, generation: turnGeneration, status: "speaking" } });
      const connection = this.connections.get(sessionId);
      const outputGeneration = connection?.media.currentGeneration ?? turnGeneration;
      if (connection) connection.send({ type: "reply.message", turnId, messageId, text: content, generation: outputGeneration, speakerBotId });
      let spoken = content;
      const early = callId ? streamed.get(callId) : undefined;
      if (callId && early) {
        streamed.delete(callId);
        const rest = unspokenRemainder(raw ?? content, early.raw);
        // A saved text that does not start with what was spoken is read in full rather than left silent.
        spoken = early.generation !== outputGeneration ? "" : rest === null ? content : normalizeVoiceText(rest);
      }
      if (onReply && spoken) await onReply(spoken, outputGeneration, narration ? "narration" : "answer");
    }, reconcileRun: async () => this.replies.reconcileRun(runId) };
  }

  async onVisibleMessage(runId: string, messageId: string) { await this.replies.onVisibleMessage(runId, messageId); }

  async speakChunk(runId: string, callId: string, text: string): Promise<boolean> {
    if (await this.replies.speakChunk(runId, callId, text)) return true;
    return this.speakGroupChunk(runId, callId, text);
  }

  /** The voice call, speaker and room names a room run belongs to, or null when it is not part of a voice call. */
  private async groupRunOwner(runId: string) {
    if (this.groupRunOwners.has(runId)) return this.groupRunOwners.get(runId)!;
    const run = await this.prisma.run.findUnique({
      where: { id: runId },
      select: { botId: true, bot: { select: { voice: true } }, delivery: { select: { round: { select: { channelId: true, rootMessageId: true } } } } },
    });
    const round = run?.delivery?.round;
    let owner: { sessionId: string; speakerBotId: string; voice: string; names: string[] } | null = null;
    if (run && round) {
      const root = await this.prisma.channelMessage.findUnique({ where: { id: round.rootMessageId }, select: { metadata: true } });
      const metadata = root?.metadata && !Array.isArray(root.metadata) && typeof root.metadata === "object" ? root.metadata as Record<string, unknown> : {};
      const voice = metadata.voice && typeof metadata.voice === "object" && !Array.isArray(metadata.voice) ? metadata.voice as { sessionId?: unknown } : null;
      if (typeof voice?.sessionId === "string") {
        const names = (await this.prisma.bot.findMany({ where: { channelMemberships: { some: { channelId: round.channelId } } }, select: { name: true } }))
          .flatMap(bot => [bot.name, ...bot.name.trim().split(/\s+/)]);
        owner = { sessionId: voice.sessionId, speakerBotId: run.botId, voice: run.bot.voice ?? "", names };
      }
    }
    this.groupRunOwners.set(runId, owner);
    return owner;
  }

  /**
   * A finished sentence of a room reply the bot is still writing. It goes to the speaker at once;
   * the caption appears with the first sentence's voice, and the saved message later only adds the rest.
   */
  private async speakGroupChunk(runId: string, callId: string, text: string): Promise<boolean> {
    const owner = await this.groupRunOwner(runId);
    if (!owner) return false;
    const connection = this.connections.get(owner.sessionId);
    const speak = this.groupAnswerSinks.get(owner.sessionId);
    if (!connection || !speak) return false;
    const streams = this.groupStreams.get(runId) ?? new Map();
    this.groupStreams.set(runId, streams);
    const entry = streams.get(callId) ?? { raw: "", generation: connection.media.currentGeneration, speakerBotId: owner.speakerBotId, captioned: false };
    // The user cut in after this reply began: the rest of it is not to be spoken.
    if (entry.generation !== connection.media.currentGeneration) return false;
    const first = !entry.captioned;
    entry.raw += text;
    entry.captioned = true;
    streams.set(callId, entry);
    // Fixed now: by the time this sentence is heard, more may have been written, and that must not show yet.
    const captionText = entry.raw;
    const spoken = normalizeVoiceText(stripVoiceMentions(text, owner.names));
    if (!spoken && !first) return true;
    void speak({
      text: spoken,
      generation: entry.generation,
      speakerBotId: owner.speakerBotId,
      voice: owner.voice,
      // The caption shows the text written so far; the saved message replaces it with the whole.
      onAudible: first ? () => connection.send({ type: "reply.message", turnId: "", messageId: `stream:${runId}:${callId}`, text: captionText, generation: entry.generation, speakerBotId: owner.speakerBotId }) : () => undefined,
    });
    return true;
  }

  private async cancelTurn(sessionId: string, turnId: string) {
    const turn = await this.prisma.voiceTurn.findFirst({ where: { id: turnId, sessionId } });
    if (!turn || !turn.runId) return;
    await this.runs.cancel(turn.runId);
    await this.prisma.voiceTurn.update({ where: { id: turn.id }, data: { status: "interrupted", completedAt: new Date() } });
  }

  private async closeSession(sessionId: string, reason: string, code = 1000) {
    greeted.delete(sessionId);
    this.sessionSnapshots.delete(sessionId);
    for (const [token, ticket] of this.tickets) {
      if (ticket.sessionId === sessionId) this.tickets.delete(token);
    }
    clearTimeout(this.expirations.get(sessionId));
    this.expirations.delete(sessionId);
    const connection = this.connections.get(sessionId);
    this.connections.delete(sessionId);
    const closing = connection?.close(code, reason);
    for (const runId of this.sessionRuns.get(sessionId) ?? []) this.replies.unregister(runId);
    this.sessionRuns.delete(sessionId);
    await Promise.all([closing, this.prisma.voiceSession.updateMany({
      where: { id: sessionId, status: { notIn: ["ended", "failed"] } },
      data: { status: "ended", endedAt: new Date(), closeReason: reason },
    })]);
  }
}

function resamplePcm16(samples: Int16Array, inputRate: number, outputRate: number): Int16Array {
  if (inputRate === outputRate) return samples;
  const length = Math.max(1, Math.round(samples.length * outputRate / inputRate));
  const result = new Int16Array(length);
  for (let index = 0; index < length; index += 1) {
    const position = index * inputRate / outputRate;
    const left = Math.min(samples.length - 1, Math.floor(position));
    const right = Math.min(samples.length - 1, left + 1);
    const fraction = position - left;
    result[index] = Math.round(samples[left]! * (1 - fraction) + samples[right]! * fraction);
  }
  return result;
}

function concatBytes(left: Uint8Array<ArrayBufferLike>, right: Uint8Array<ArrayBufferLike>): Uint8Array<ArrayBufferLike> {
  const result = new Uint8Array(left.byteLength + right.byteLength);
  result.set(left);
  result.set(right, left.byteLength);
  return result;
}
