import { isTranscriptionModel } from "@outcomego/contracts/model-kind";
import { ApiError } from "@outcomego/contracts";
import {
  MAX_VOICE_NOTE_BYTES,
  type TranscriptionCheck,
  type TranscriptionResult,
  type TranscriptionSettings,
  type TranscriptionSettingsView,
} from "@outcomego/contracts/transcription";
import { getServerSpaceConfig } from "../space-mode";
import {
  assertModelConfigWritable,
  createHubModelClientIfEnterprise,
  isEnterpriseModelManaged,
  type WorkspaceModelGovernanceService,
} from "../services/model-governance";
import type { VoiceService } from "../services/voice-service";
import type { TranscriptionStore } from "./store";

const AUDIO_FORMATS: Record<string, string> = {
  "audio/webm": "webm",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/mp4": "m4a",
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
  "video/mp4": "mp4",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/ogg": "ogg",
  "audio/flac": "flac",
};

type ProviderCredentials = Pick<TranscriptionSettings, "provider"> & { apiKey: string | null };
const providerHeaders = ({ provider, apiKey }: ProviderCredentials): HeadersInit =>
  apiKey ? { authorization: `${provider === "deepgram" ? "Token" : "Bearer"} ${apiKey}` } : {};

/** Deepgram's catalog separates batch-capable speech models from TTS and streaming-only models. */
function providerModels(
  body: unknown,
  provider: TranscriptionSettings["provider"]
): Record<string, unknown>[] {
  const catalog = body as { stt?: unknown; data?: unknown } | null;
  const models = provider === "deepgram" ? catalog?.stt : catalog?.data;
  if (!Array.isArray(models)) throw new Error("Invalid catalog");
  return models
    .map((model: unknown) => {
      if (!model || typeof model !== "object") throw new Error("Invalid catalog");
      const value = model as Record<string, unknown>;
      const id = provider === "deepgram" ? (value.canonical_name ?? value.name) : value.id;
      if (typeof id !== "string" || !id || id.length > 256 || /[\p{Cc}\p{Cf}]/u.test(id))
        throw new Error("Invalid catalog");
      return provider === "deepgram" ? { ...value, id, task: "transcription" } : value;
    })
    .filter((model) => provider !== "deepgram" || model.batch === true);
}

async function boundedBytes(
  response: Request | Response,
  limit: number,
  signal?: AbortSignal
): Promise<Uint8Array> {
  const invalidResponse = () =>
    new ApiError(
      502,
      "invalid_transcription_response",
      "The transcription provider returned an invalid response."
    );
  const tooLarge = () =>
    response instanceof Request
      ? new ApiError(413, "audio_too_large", "Voice notes must be 25 MB or smaller.")
      : invalidResponse();
  if (Number(response.headers.get("content-length")) > limit) throw tooLarge();
  if (!response.body)
    throw response instanceof Request
      ? new ApiError(400, "empty_audio", "No recording was received.")
      : invalidResponse();
  if (signal?.aborted) {
    await response.body.cancel().catch(() => undefined);
    signal.throwIfAborted();
  }
  const reader = response.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
  const result = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

const providerFailure = (status: number) =>
  new ApiError(
    status === 429 ? 429 : 502,
    "transcription_provider_error",
    status === 401 || status === 403
      ? "The transcription provider rejected the API key. Check Voice settings."
      : status === 404
        ? "The transcription endpoint or model was not found. Check the base URL and model in Voice settings."
        : status === 429
          ? "The transcription provider is busy or its quota has been reached. Try again later."
          : status === 400 || status === 415 || status === 422
            ? "The transcription provider rejected this recording or model. Check its supported audio formats and Voice settings."
            : `The transcription provider failed (HTTP ${status}). Try again later.`
  );

const estimateAudioSeconds = (bytes: Uint8Array, mimeType: string): number => {
  if (
    (mimeType === "audio/wav" || mimeType === "audio/x-wav" || mimeType === "audio/wave") &&
    bytes.byteLength >= 44 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const byteRate = view.getUint32(28, true);
    if (byteRate > 0) {
      return Math.max(0.1, Number(((bytes.byteLength - 44) / byteRate).toFixed(2)));
    }
  }
  // Conservative fallback estimate (~16 KB/s for compressed speech audio).
  return Math.max(1, Math.round(bytes.byteLength / 16_000));
};

export class TranscriptionService {
  private active = 0;
  constructor(
    readonly store: TranscriptionStore,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly governance?: Pick<
      WorkspaceModelGovernanceService,
      | "isEnterprise"
      | "getWorkspaceModelPolicy"
      | "authorizeEnterpriseCapability"
      | "hubClient"
      | "usageMeter"
      | "spaceConfig"
    >,
    private readonly voice?: () => Pick<VoiceService, "noteTranscriptionEnabled" | "transcribeNote" | "check">
  ) {}

  async status(): Promise<"configured" | "missing" | "invalid"> {
    if (this.governance?.isEnterprise() || isEnterpriseModelManaged()) {
      return (await this.view()).configured ? "configured" : "missing";
    }
    const enabled = this.voice?.().noteTranscriptionEnabled;
    if (enabled === undefined) return this.store.status();
    return enabled ? "configured" : "missing";
  }

  async save(input: unknown): Promise<TranscriptionSettingsView> {
    assertModelConfigWritable("transcription_settings");
    if (this.voice?.().noteTranscriptionEnabled !== undefined) {
      throw new ApiError(409, "voice_transcription_managed", "Manage voice transcription in Voice settings.");
    }
    return this.store.save(input);
  }

  async view(): Promise<TranscriptionSettingsView> {
    if (this.governance?.isEnterprise() || isEnterpriseModelManaged()) {
      const policy = this.governance
        ? await this.governance.getWorkspaceModelPolicy().catch(() => null)
        : null;
      const enabled = Boolean(
        policy?.policyConfirmed && policy.enabledCapabilities.includes("transcription")
      );
      return {
        enabled,
        provider: "openai-compatible",
        baseUrl: "",
        model: "",
        language: "",
        hasApiKey: false,
        apiKeySuffix: null,
        configured: enabled,
      };
    }
    const enabled = this.voice?.().noteTranscriptionEnabled;
    if (enabled === undefined) return this.store.view();
    // Older clients only understand the existing provider enum. Do not expose
    // the shared endpoint, internal token or any stale independent credential.
    return {
      enabled,
      configured: enabled,
      provider: "openai-compatible",
      baseUrl: "",
      model: "",
      language: "",
      hasApiKey: false,
      apiKeySuffix: null,
    };
  }

  async models(input: unknown): Promise<{ models: string[] }> {
    assertModelConfigWritable("transcription_models");
    const settings = await this.store.discoveryCredentials(input);
    try {
      const response = await this.fetchImpl(`${settings.baseUrl}/models`, {
        headers: providerHeaders(settings),
        redirect: "error",
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 404 || response.status === 405)
          throw new ApiError(
            422,
            "model_discovery_unavailable",
            "This provider does not offer model discovery. Enter its transcription model ID manually."
          );
        throw providerFailure(response.status);
      }
      const body = JSON.parse(new TextDecoder().decode(await boundedBytes(response, 1024 * 1024)));
      const models = providerModels(body, settings.provider);
      return {
        models: [
          ...new Set<string>(
            models
              .filter((m: Record<string, unknown>) =>
                isTranscriptionModel(m, settings.baseUrl !== "https://api.openai.com/v1")
              )
              .map((m) => m.id as string)
          ),
        ].sort(),
      };
    } catch (error) {
      if (error instanceof ApiError && error.code !== "invalid_transcription_response") throw error;
      throw new ApiError(
        502,
        "model_discovery_failed",
        "Could not load transcription models. Check the base URL, credentials and connection, or enter a model ID manually."
      );
    }
  }

  async check(): Promise<TranscriptionCheck> {
    assertModelConfigWritable("transcription_check");
    const voice = this.voice?.();
    if (voice?.noteTranscriptionEnabled) {
      const result = await voice.check({ stage: "stt" });
      if (!(result instanceof Response) && result.ok) {
        return { level: "pass", status: "ready", detail: "Voice recognition is ready." };
      }
      return { level: "fail", status: "unavailable", detail: "Check the recognition provider in Voice settings." };
    }
    const status = await this.status();
    if (status === "missing")
      return {
        level: "warn",
        status: "missing",
        detail:
          "Not configured; voice notes are disabled. Set up transcription in Voice settings.",
      };
    if (status === "invalid")
      return {
        level: "fail",
        status: "invalid",
        detail:
          "Saved transcription settings or credentials are invalid. Save them again in Voice settings.",
      };
    try {
      const settings = await this.store.credentials();
      const signal = AbortSignal.timeout(8_000);
      // Deepgram's public model catalog does not validate the supplied API key.
      if (settings.provider === "deepgram") {
        const auth = await this.fetchImpl(`${settings.baseUrl}/auth/token`, {
          headers: providerHeaders(settings),
          redirect: "error",
          signal,
        });
        await auth.body?.cancel();
        if (!auth.ok) throw providerFailure(auth.status);
      }
      const response = await this.fetchImpl(`${settings.baseUrl}/models`, {
        headers: providerHeaders(settings),
        redirect: "error",
        signal,
      });
      if (response.status === 404 || response.status === 405) {
        await response.body?.cancel();
        return {
          level: "warn",
          status: "unverified",
          detail:
            "Server is reachable but does not support model discovery. Transcription and model availability are not yet verified; try a voice note.",
        };
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw providerFailure(response.status);
      }
      const body = JSON.parse(new TextDecoder().decode(await boundedBytes(response, 1024 * 1024)));
      let models: Record<string, unknown>[];
      try {
        models = providerModels(body, settings.provider);
      } catch {
        return {
          level: "fail",
          status: "invalid",
          detail:
            settings.provider === "deepgram"
              ? "Deepgram did not return a valid speech-to-text model list. Try again later."
              : "The base URL did not return an OpenAI-compatible model list. Check its API path (usually /v1).",
        };
      }
      if (
        !models.some(
          (m) =>
            m.id === settings.model ||
            (settings.provider === "deepgram" &&
              (m.name === settings.model ||
                m.uuid === settings.model ||
                // Bare model families select their general model in Deepgram's API.
                (m.name === "general" && m.architecture === settings.model)))
        )
      )
        return {
          level: "warn",
          status: "unverified",
          detail: `Server is reachable; ${settings.model} is not listed. Some servers load models on demand. Try a voice note to verify it.`,
        };
      return {
        level: "pass",
        status: "ready",
        detail: `${settings.model} is listed and reachable from the OutcomeGo server. No audio was sent.`,
      };
    } catch (error) {
      return {
        level: "fail",
        status: "unavailable",
        detail:
          error instanceof ApiError
            ? error.message
            : "The transcription provider could not be reached or returned an invalid response. Check the base URL, network, and service.",
      };
    }
  }

  async transcribe(request: Request): Promise<TranscriptionResult> {
    const enterprise = Boolean(this.governance?.isEnterprise() || isEnterpriseModelManaged());
    const voice = enterprise ? undefined : this.voice?.();
    const shared = voice?.noteTranscriptionEnabled;
    if (shared === false) {
      throw new ApiError(503, "transcription_not_configured", "Enable transcription in Voice settings.");
    }
    const settings = enterprise || shared ? null : await this.store.credentials();
    if (this.active >= 2)
      throw new ApiError(
        429,
        "transcription_busy",
        "Two voice notes are already processing. Try again shortly."
      );
    const mimeType = (request.headers.get("content-type") ?? "")
      .split(";")[0]!
      .trim()
      .toLowerCase();
    const extension = AUDIO_FORMATS[mimeType];
    if (!extension)
      throw new ApiError(
        415,
        "unsupported_audio",
        "Use a WAV, WebM, M4A, MP3, MP4, OGG, or FLAC recording."
      );
    this.active++;
    try {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(120_000)]);
      const bytes = await boundedBytes(request, MAX_VOICE_NOTE_BYTES, signal);
      if (bytes.length < 44)
        throw new ApiError(
          400,
          "empty_audio",
          "The recording is empty or too short. Try speaking for longer."
        );
      request.signal.throwIfAborted();
      if (enterprise) {
        // Enterprise mode routes strictly through Hub 003 and records audio-duration metering;
        // never reads local personal TranscriptionStore credentials.
        const config = this.governance?.spaceConfig() ?? getServerSpaceConfig();
        const hubClient =
          this.governance?.hubClient() ??
          createHubModelClientIfEnterprise({ fetchImpl: this.fetchImpl });
        if (!hubClient || !config.enterpriseId) {
          throw new ApiError(
            503,
            "policy_unconfirmed",
            "Enterprise Hub transcription is unconfigured; refusing to fall back to personal settings."
          );
        }
        const invocationId = crypto.randomUUID();
        const ownerUserId = config.enterpriseOwnerUserId ?? "enterprise_owner";
        const auth = this.governance
          ? await this.governance.authorizeEnterpriseCapability({
              capability: "transcription",
              invocationId,
              ownerUserId,
              signal,
            })
          : await hubClient.authorizeInvocation(
              {
                invocationId,
                spaceMode: "enterprise",
                spaceId: config.enterpriseId,
                ownerUserId,
                botId: null,
                ownershipEpoch: 0,
                runId: null,
                capability: "transcription",
                runtimeEngine: "pi",
                costBearer: { enterpriseId: config.enterpriseId },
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
        const result = await hubClient.executeAuthorizedTranscription(
          auth,
          { audioBytes: bytes, mimeType, extension },
          signal
        );
        const audioSeconds = result.audioSeconds ?? estimateAudioSeconds(bytes, mimeType);
        if (this.governance?.usageMeter) {
          await this.governance.usageMeter
            .recordUsage({
              invocationId: auth.invocationId,
              spaceMode: "enterprise",
              spaceId: config.enterpriseId,
              ownerUserId,
              botId: null,
              ownershipEpoch: 0,
              runId: null,
              capability: "transcription",
              runtimeEngine: "pi",
              usageStatus: "not_applicable",
              inputTokens: null,
              cachedInputTokens: null,
              outputTokens: null,
              reasoningTokens: null,
              mediaUnits: { audioSeconds },
              costBearer: { enterpriseId: config.enterpriseId },
              sideEffectPending: false,
              occurredAt: new Date().toISOString(),
            })
            .catch(() => undefined);
          await this.governance.usageMeter.flushPendingReportsToHub(20).catch(() => undefined);
        }
        request.signal.throwIfAborted();
        return { text: result.text };
      }
      if (shared && voice) {
        return { text: await voice.transcribeNote(bytes, signal) };
      }
      if (voice?.noteTranscriptionEnabled !== undefined) {
        throw new ApiError(409, "voice_settings_changed", "Voice settings changed. Retry the recording.");
      }
      const personalSettings = settings!;
      let url = `${personalSettings.baseUrl}/audio/transcriptions`;
      let body: BodyInit;
      const headers = new Headers(providerHeaders(personalSettings));
      if (personalSettings.provider === "deepgram") {
        const endpoint = new URL(`${personalSettings.baseUrl}/listen`);
        endpoint.searchParams.set("model", personalSettings.model);
        endpoint.searchParams.set("smart_format", "true");
        if (personalSettings.language) endpoint.searchParams.set("language", personalSettings.language);
        else endpoint.searchParams.set("detect_language", "true");
        url = endpoint.toString();
        body = new Blob([bytes as BlobPart], { type: mimeType });
        headers.set("content-type", mimeType);
      } else {
        const form = new FormData();
        form.append(
          "file",
          new Blob([bytes as BlobPart], { type: mimeType }),
          `voice-note.${extension}`
        );
        form.append("model", personalSettings.model);
        const gptTranscribe =
          personalSettings.provider === "openai" && /^gpt-transcribe(?:-|$)/.test(personalSettings.model);
        // GPT Transcribe returns JSON by default and accepts plural language hints.
        if (!gptTranscribe) form.append("response_format", "json");
        if (personalSettings.language)
          form.append(gptTranscribe ? "languages[]" : "language", personalSettings.language);
        body = form;
      }
      const response = await this.fetchImpl(url, {
        method: "POST",
        body,
        headers,
        redirect: "error",
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw providerFailure(response.status);
      }
      const result = JSON.parse(
        new TextDecoder().decode(await boundedBytes(response, 1024 * 1024, signal))
      );
      const transcript =
        personalSettings.provider === "deepgram"
          ? result?.results?.channels?.[0]?.alternatives?.[0]?.transcript
          : result?.text;
      if (typeof transcript !== "string" || transcript.length > 100_000)
        throw new ApiError(
          502,
          "invalid_transcription_response",
          "The transcription provider returned an invalid transcript."
        );
      const text = transcript.trim();
      if (!text)
        throw new ApiError(422, "no_speech", "No speech was detected. Try recording again.");
      request.signal.throwIfAborted();
      return { text };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (request.signal.aborted)
        throw new ApiError(499, "transcription_cancelled", "Voice note cancelled.");
      if (error instanceof Error && error.name === "TimeoutError")
        throw new ApiError(
          504,
          "transcription_timeout",
          "Transcription took too long. Try a shorter recording or check the provider."
        );
      throw new ApiError(
        502,
        "transcription_unavailable",
        "Transcription failed. Check the provider connection in Voice settings and try again."
      );
    } finally {
      this.active--;
    }
  }
}
