import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import {
  ApiError,
  VOICE_MAX_SESSION_MS,
  VOICE_FRAME_MS,
  VOICE_MAX_TURN_MS,
  VOICE_PROTOCOL,
  VOICE_PROTOCOL_VERSION,
  VOICE_INPUT_SAMPLE_RATE,
  VOICE_OUTPUT_SAMPLE_RATE,
  decodeVoiceFrame,
  voiceMessageMetadata,
  type VoiceClientPlatform,
  type VoiceProviderId,
  type VoiceSessionCreateInput,
  type VoiceSessionTicketView,
  type VoiceSessionView,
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
import { VoiceSettingsService } from "./voice-settings";
import { VoiceProviderRegistry } from "./voice-provider-registry";
import { NativeOpusCodec } from "./native-opus";
import { PcmPreroll, VoiceVad } from "./voice-vad";
import { isMeaningfulTranscript, normalizeVoiceText, stripVoiceMentions, unspokenRemainder } from "./voice-text";
import { pickGreeting, pickOpening } from "./voice-opening";
import { WarmTtsPool } from "./voice-tts-warm";
import type { StreamingStt, StreamingTts } from "./voice-provider";

type Ticket = { sessionId: string; ownerSessionId: string | null; origin: string | null; expiresAt: number };

const nativeOrigin = (value: string | null) => value === "null" || value === "file://" || value === "http://outcomego-vnc.invalid" ? null : value;
const providerId = (value: string): VoiceProviderId => value === "deepgram" ? "deepgram" : "volcengine";

/** Sessions that have already been greeted, so a reconnect does not greet again. */
const greeted = new Set<string>();

export class VoiceService {
  readonly settings: VoiceSettingsService;
  readonly providers = new VoiceProviderRegistry(provider => this.settings.runtime(provider));
  readonly replies: VoiceReplySource;
  private readonly tickets = new Map<string, Ticket>();
  private readonly connections = new Map<string, VoiceSessionConnection>();
  private readonly groupAnswerSinks = new Map<string, (input: { text: string; generation: number; speakerBotId: string; voice: string; onAudible: () => void }) => Promise<void>>();
  private readonly echoes = new Map<string, boolean>();
  /**
   * Sentences of a room reply already spoken while the model was still writing it, per run and tool call.
   * `onGroupDeliverySettled` reads this so the saved message is only read from where the stream stopped.
   */
  private readonly groupStreams = new Map<string, Map<string, { raw: string; generation: number; speakerBotId: string; captioned: boolean }>>();
  private readonly groupRunOwners = new Map<string, { sessionId: string; speakerBotId: string; voice: string; names: string[] } | null>();
  private readonly sessionRuns = new Map<string, Set<string>>();
  private groupDeliveryWatcherAbort: AbortController | null = null;
  private groupDeliveryWatcherPromise: Promise<void> | null = null;

  constructor(private readonly prisma: PrismaClient, private readonly channels: ChannelService, private readonly runs: RunService) {
    this.settings = new VoiceSettingsService(prisma);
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

  private view(session: { id: string; botId: string; conversationId: string; channelId: string; participantBotIds: string[]; clientPlatform: string; provider: string; status: string; expiresAt: Date; createdAt: Date }): VoiceSessionView {
    return { id: session.id, botId: session.botId, conversationId: session.conversationId, channelId: session.channelId, ...(session.participantBotIds.length > 0 ? { participantBotIds: session.participantBotIds } : {}), clientPlatform: session.clientPlatform as VoiceClientPlatform, provider: providerId(session.provider), status: session.status as VoiceSessionView["status"], expiresAt: session.expiresAt.toISOString(), createdAt: session.createdAt.toISOString(), input: voiceInputConfig(), output: voiceOutputConfig(), limits: { maxSessionMs: VOICE_MAX_SESSION_MS, maxTurnMs: VOICE_MAX_TURN_MS } };
  }

  private async authorizedSession(sessionId: string, ownerSessionId: string | null) {
    const session = await this.prisma.voiceSession.findUnique({ where: { id: sessionId }, include: { channel: true } });
    if (!session || (ownerSessionId && session.ownerSessionId !== ownerSessionId) || session.expiresAt <= new Date()) throw new ApiError(404, "voice_session_not_found", "Voice session was not found");
    return session;
  }

  private async ticket(session: { id: string; ownerSessionId: string | null }, origin: string | null): Promise<[string, string]> {
    const now = Date.now();
    for (const [key, value] of this.tickets) if (value.expiresAt <= now || value.sessionId === session.id) this.tickets.delete(key);
    const token = `ticket.${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`.slice(0, 50);
    this.tickets.set(token, { sessionId: session.id, ownerSessionId: session.ownerSessionId, origin: nativeOrigin(origin), expiresAt: now + 30_000 });
    return [VOICE_PROTOCOL, token];
  }

  async create(input: VoiceSessionCreateInput, ownerSessionId: string | null, origin: string | null): Promise<VoiceSessionTicketView> {
    const settings = this.settings.runtime();
    if (!settings.enabled) throw new ApiError(404, "voice_unavailable", "Realtime voice is not enabled");
    const channel = await this.prisma.channel.findFirst({
      where: { id: input.channelId, archivedAt: null },
      include: {
        members: {
          orderBy: { ordinal: "asc" },
          include: { bot: { include: { conversation: true } } },
        },
      },
    });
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
    const provider = input.provider ?? settings.defaultProvider;
    if (!this.settings.providerConfigured(provider)) throw new ApiError(409, "voice_provider_unconfigured", "The selected voice provider is not configured");
    const session = await this.prisma.voiceSession.create({
      data: {
        botId: input.botId,
        conversationId: bot.conversation.id,
        channelId: input.channelId,
        ownerSessionId,
        clientPlatform: input.clientPlatform,
        clientInstanceId: input.clientInstanceId,
        provider,
        // Blank means "use the provider default"; it is resolved when speaking.
        voice: bot.voice.trim(),
        participantBotIds,
        status: "created",
        expiresAt: new Date(Date.now() + VOICE_MAX_SESSION_MS),
      },
    });
    return this.ticketView(session, origin);
  }

  private async ticketView(session: Parameters<VoiceService["view"]>[0], origin: string | null): Promise<VoiceSessionTicketView> {
    const protocols = await this.ticket({ id: session.id, ownerSessionId: (session as { ownerSessionId?: string | null }).ownerSessionId ?? null }, origin);
    return { ...this.view(session), path: `/api/v0/voice/sessions/${encodeURIComponent(session.id)}/stream`, protocols: protocols as [typeof VOICE_PROTOCOL, string] };
  }

  async get(sessionId: string, ownerSessionId: string | null): Promise<{ session: VoiceSessionView; turns: VoiceTurnView[] }> {
    const session = await this.authorizedSession(sessionId, ownerSessionId);
    const turns = await this.prisma.voiceTurn.findMany({ where: { sessionId }, orderBy: { createdAt: "asc" } });
    return { session: this.view(session), turns: turns.map(turn => ({ id: turn.id, sessionId: turn.sessionId, status: turn.status as VoiceTurnView["status"], transcript: turn.transcript, userMessageId: turn.userMessageId, runId: turn.runId, assistantMessageIds: turn.assistantMessageIds, generation: turn.generation, createdAt: turn.createdAt.toISOString(), completedAt: turn.completedAt?.toISOString() ?? null })) };
  }

  async issueReconnectTicket(sessionId: string, ownerSessionId: string | null, origin: string | null) {
    const session = await this.authorizedSession(sessionId, ownerSessionId);
    if (["ended", "failed", "closing"].includes(session.status)) throw new ApiError(409, "voice_session_ended", "Voice session has ended");
    return this.ticketView(session, origin);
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
    const session = await this.prisma.voiceSession.findUnique({ where: { id: sessionId }, include: { channel: true } });
    if (!session || session.expiresAt <= new Date() || ["ended", "failed"].includes(session.status)) return new Response("Voice session has ended", { status: 409 });
    const previous = this.connections.get(sessionId);
    await previous?.close(1000, "Voice session reconnected");
    let inputCodec: NativeOpusCodec | null = null;
    let outputCodec: NativeOpusCodec | null = null;
    let stt: StreamingStt | null = null;
    let activeTts: StreamingTts | null = null;
    let ttsChain = Promise.resolve();
    // Narration waiting in the chain that has not begun speaking. A real answer drops these;
    // a narration that already started is always read to the end.
    const queuedNarrations = new Set<{ dropped: boolean }>();
    let currentTurn: { id: string; startedAt: number } | null = null;
    let finalSttText = "";
    let echoCancellation = true;
    const vad = new VoiceVad();
    const preroll = new PcmPreroll();
    // Per-turn timestamps for one latency line: where the wait between speech and sound goes.
    let timing: { turnId: string; endedAt: number; sttDoneAt?: number; acceptedAt?: number; firstTextAt?: number; openingAudioAt?: number; logged?: boolean } | null = null;
    let lastOpening: string | null = null;
    const logLatency = (kind: string) => {
      if (!timing || timing.logged) return;
      timing.logged = true;
      const at = Date.now();
      const since = (value?: number) => (value === undefined ? null : value - timing!.endedAt);
      console.info(JSON.stringify({ event: "voice.turn_latency", sessionId, turnId: timing.turnId, firstAudioKind: kind, sttFinalMs: since(timing.sttDoneAt), openingMs: since(timing.openingAudioAt), acceptedMs: since(timing.acceptedAt), firstTextMs: since(timing.firstTextAt), firstAudioMs: at - timing.endedAt }));
    };
    const provider = this.providers.get(providerId(session.provider));
    const sessionProvider = providerId(session.provider);
    const language = this.settings.runtime(sessionProvider).language;
    // One synthesis connection is kept open ahead of time so the first spoken line skips the handshake.
    const ttsPool = new WarmTtsPool(() => provider.tts({ language, voice: session.voice || this.settings.runtime(sessionProvider).voice }));
    const startStt = async () => {
      if (stt) return stt;
      stt = await provider.stt({ language });
      stt.onResult((event) => {
        if (!currentTurn || event.isFinal) {
          if (event.isFinal) finalSttText = event.text;
          return;
        }
        connection.send({ type: "transcript.partial", turnId: currentTurn.id, text: event.text, isFinal: false });
      });
      return stt;
    };
    const finishTurn = async () => {
      const turn = currentTurn;
      if (!turn) return;
      currentTurn = null;
      const currentStt = stt;
      stt = null;
      timing = { turnId: turn.id, endedAt: Date.now() };
      const result = await currentStt?.finish().catch(() => null);
      timing.sttDoneAt = Date.now();
      const text = (finalSttText || result?.text || "").trim();
      finalSttText = "";
      if (!text || !isMeaningfulTranscript(text)) {
        // Noise or a stray sound: drop it and clear the partial text the client was showing.
        if (text) console.info(JSON.stringify({ event: "voice.turn_discarded", sessionId, turnId: turn.id, reason: "not_meaningful", characters: text.length, durationMs: Date.now() - turn.startedAt }));
        connection.send({ type: "transcript.partial", turnId: turn.id, text: "", isFinal: false });
        return;
      }
      connection.send({ type: "transcript.final", turnId: turn.id, text, isFinal: true });
      if (session.channel.kind === "bot_dm") {
        // A fixed acknowledgement covers the wait while the agent starts. It is spoken like a queued
        // narration, so the real answer replaces it if that arrives first.
        const opening = pickOpening(text, lastOpening);
        lastOpening = opening;
        void speak(opening, connection.media.currentGeneration, "narration");
      }
      await this.acceptTranscript({
        sessionId,
        turnId: turn.id,
        text,
        durationMs: Date.now() - turn.startedAt,
        onReply: (text, _generation, kind) => {
          if (timing && kind === "answer") timing.firstTextAt ??= Date.now();
          return speak(text, connection.media.currentGeneration, kind);
        },
      }, session.ownerSessionId);
      if (timing?.turnId === turn.id) timing.acceptedAt = Date.now();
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
        const defaultVoice = session.voice || this.settings.runtime(sessionProvider).voice;
        const selectedVoice = speakerVoice?.trim() || defaultVoice;
        const useWarmPool = !speakerVoice || selectedVoice === defaultVoice;
        // A warmed connection may have gone stale while idle; if it fails before any audio, retry once on a fresh one.
        for (let attempt = 0; attempt < 2; attempt += 1) {
        const { stream, warmed } = attempt === 0 && useWarmPool
          ? await ttsPool.take()
          : { stream: await provider.tts({ language, voice: selectedVoice }), warmed: false };
        activeTts = stream;
        let started = false;
        try {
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
                else if (timing) timing.openingAudioAt ??= Date.now();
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
          if (warmed && !started && attempt === 0 && generation === connection.media.currentGeneration) continue;
          announce();
          // A rejected synthesis request must reach the user instead of leaving a silent call.
          connection.send({ type: "error", code: "voice_tts_failed", message: error instanceof Error ? error.message : "Voice synthesis failed", retryable: true });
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
    const connection = new VoiceSessionConnection({
      sessionId,
      onHello: async echoCancellation => {
        try {
          inputCodec = new NativeOpusCodec(VOICE_INPUT_SAMPLE_RATE);
          outputCodec = new NativeOpusCodec(VOICE_OUTPUT_SAMPLE_RATE);
        } catch (error) {
          connection.send({ type: "error", code: "voice_codec_unavailable", message: error instanceof Error ? error.message : "Voice codec is unavailable", retryable: false });
          await connection.close(1011, "Voice codec unavailable");
          return;
        }
        echoCancellation = echoCancellation !== false;
        this.echoes.set(sessionId, echoCancellation);
        ttsPool.warm();
        await this.prisma.voiceSession.update({ where: { id: sessionId }, data: { status: "active" } });
        connection.send({ type: "ready", input: voiceInputConfig(), output: voiceOutputConfig(), echoCancellation });
      },
      onControl: async message => {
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
        if (message.type === "stop") await this.closeSession(sessionId, "stop");
        if (message.type === "cancel_turn" && message.turnId) await this.cancelTurn(sessionId, message.turnId);
      },
      onInputFrame: async bytes => {
        const frame = decodeVoiceFrame(bytes, "input");
        if (!inputCodec) throw new Error("Voice codec is not ready");
        const pcm = await inputCodec.decode(frame.payload);
        const sttPcm = resamplePcm16(pcm, VOICE_INPUT_SAMPLE_RATE, 16_000);
        const events = vad.observe(sttPcm, connection.media.bufferedMs > 0, echoCancellation);
        let turnOpened = false;
        for (const event of events) {
          if (event.type === "barge_in") {
            const generation = connection.stopOutputGeneration();
            await cancelTts();
            connection.send({ type: "barge_in", turnId: currentTurn?.id ?? "", generation });
            connection.send({ type: "audio.stopped", generation, reason: "barge_in" });
            vad.reset();
            continue;
          }
          if (event.type === "started") {
            currentTurn = { id: crypto.randomUUID(), startedAt: Date.now() };
            finalSttText = "";
            turnOpened = true;
            connection.send({ type: "turn.started", turnId: currentTurn.id });
            // The user is speaking, so a reply is coming; make sure a connection is ready for it.
            ttsPool.warm();
            await startStt();
          }
          if (event.type === "ended") await finishTurn();
        }
        if (currentTurn) {
          const currentStt = await startStt();
          // The turn opens a few hundred ms after speech began; send that lead-in first.
          if (turnOpened) for (const buffered of preroll.drain()) await currentStt.pushPcm(buffered);
          await currentStt.pushPcm(sttPcm);
        } else {
          preroll.push(sttPcm);
        }
      },
      onClose: async () => {
        await stt?.cancel().catch(() => undefined);
        ttsPool.close();
        await cancelTts();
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
        return {
          accepted: true,
          turnId: existing.id,
          userMessageId: existing.userMessageId,
          runId: existing.runId,
        };
      }
    }
    const turn = await this.prisma.voiceTurn.create({ data: { ...(input.turnId ? { id: input.turnId } : {}), sessionId: session.id, status: "processing", transcript: text, durationMs: input.durationMs, language: input.language, providerMetadata: { provider: session.provider } } });
    const clientId = `voice:${session.id}:${turn.id}`;
    try {
      const voice = voiceMessageMetadata({ sessionId: session.id, turnId: turn.id, durationMs: input.durationMs, provider: providerId(session.provider), language: input.language });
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
    // specs/020: in a coordinated group a spoken transcript follows the same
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

  private async closeSession(sessionId: string, reason: string) {
    greeted.delete(sessionId);
    const connection = this.connections.get(sessionId);
    await connection?.close(1000, reason);
    for (const runId of this.sessionRuns.get(sessionId) ?? []) this.replies.unregister(runId);
    this.sessionRuns.delete(sessionId);
    await this.prisma.voiceSession.updateMany({ where: { id: sessionId, status: { notIn: ["ended", "failed"] } }, data: { status: "ended", endedAt: new Date(), closeReason: reason } });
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
