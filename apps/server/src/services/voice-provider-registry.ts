import { ApiError, type VoiceCompatibleTtsFormat, type VoiceProviderId, type VoiceRouteKind } from "@outcomego/contracts";
import { GeminiLiveStt, GeminiTts } from "./voice-providers/gemini";
import { DeepgramVoiceProvider } from "./voice-providers/deepgram";
import { VolcengineVoiceProvider } from "./voice-providers/volcengine";
import {
  CompatibleVoiceSttFactory,
  CompatibleVoiceTtsFactory,
  type FetchLike,
} from "./voice-providers/compatible";
import type { VoiceProvider, VoiceSttFactory, VoiceTtsFactory } from "./voice-provider";
import type { VoiceRuntimeSettings } from "./voice-settings";

export interface ResolvedSttStage {
  kind: VoiceRouteKind;
  baseUrl: string;
  apiKey: string;
  resolveRequestHeaders?: (signal?: AbortSignal) => Promise<Record<string, string>>;
  model: string;
  language: string;
  // Cloud-specific metadata when kind is volcengine/deepgram
  sttUrl?: string;
  sttResourceId?: string;
}

export interface ResolvedTtsStage {
  kind: VoiceRouteKind;
  baseUrl: string;
  apiKey: string;
  resolveRequestHeaders?: (signal?: AbortSignal) => Promise<Record<string, string>>;
  model: string;
  voice: string;
  language: string;
  format: VoiceCompatibleTtsFormat;
  // Cloud-specific metadata when kind is volcengine/deepgram
  ttsUrl?: string;
  ttsResourceId?: string;
}

export interface VoiceProviderRegistryOptions {
  fetchImpl?: FetchLike;
  managedV1BaseUrl?: () => string;
  managedToken?: () => string;
}

export class VoiceProviderRegistry {
  constructor(
    private readonly settings: (provider: VoiceProviderId) => VoiceRuntimeSettings,
    private readonly options: VoiceProviderRegistryOptions = {},
  ) {}

  /** Legacy combined provider accessor; rejects unknown provider IDs instead of falling back to volcengine. */
  get(id: VoiceProviderId): VoiceProvider {
    if (id !== "deepgram" && id !== "volcengine") {
      throw new ApiError(400, "invalid_voice_settings", `Unsupported voice provider: ${String(id)}`);
    }
    const settings = this.settings(id);
    if (id === "deepgram") {
      return new DeepgramVoiceProvider({
        apiKey: settings.deepgramApiKey,
        baseUrl: settings.deepgramBaseUrl,
        model: settings.sttModel,
        ttsModel: settings.ttsModel,
      });
    }
    return new VolcengineVoiceProvider({
      apiKey: settings.volcengineApiKey,
      baseUrl: settings.volcengineBaseUrl,
      sttUrl: settings.volcengineSttUrl,
      ttsUrl: settings.volcengineTtsUrl,
      sttResourceId: settings.volcengineSttResourceId,
      ttsResourceId: settings.volcengineTtsResourceId,
      sttModel: settings.sttModel,
      ttsModel: settings.ttsModel,
      voice: settings.voice,
    });
  }

  /** Creates an independent STT adapter factory for the resolved route. */
  sttFactory(stage: ResolvedSttStage): VoiceSttFactory {
    if (stage.kind === "gemini") {
      return {
        kind: "gemini",
        capabilities: { partial: true },
        open: async input => new GeminiLiveStt(stage.apiKey, stage.model, input.language || stage.language, input.signal),
      };
    }
    if (stage.kind === "volcengine") {
      const provider = new VolcengineVoiceProvider({
        apiKey: stage.apiKey,
        baseUrl: stage.baseUrl,
        sttUrl: stage.sttUrl ?? "",
        ttsUrl: "",
        sttResourceId: stage.sttResourceId ?? "volc.seedasr.sauc.duration",
        ttsResourceId: "",
        sttModel: stage.model,
        ttsModel: "",
        voice: "",
      });
      return {
        kind: "volcengine",
        capabilities: { partial: true },
        open: input => provider.stt({ language: input.language || stage.language }),
      };
    }
    if (stage.kind === "deepgram") {
      const provider = new DeepgramVoiceProvider({
        apiKey: stage.apiKey,
        baseUrl: stage.baseUrl,
        model: stage.model,
        ttsModel: "",
      });
      return {
        kind: "deepgram",
        capabilities: { partial: true },
        open: input => provider.stt({ language: input.language || stage.language }),
      };
    }
    if (stage.kind === "compatible") {
      return new CompatibleVoiceSttFactory({
        kind: "compatible",
        baseUrl: stage.baseUrl,
        apiKey: stage.apiKey || undefined,
        resolveRequestHeaders: stage.resolveRequestHeaders,
        model: stage.model,
        language: stage.language,
        fetchImpl: this.options.fetchImpl,
      });
    }
    if (stage.kind === "managed") {
      const baseUrl = this.options.managedV1BaseUrl?.() ?? stage.baseUrl;
      const apiKey = this.options.managedToken?.() ?? stage.apiKey;
      return new CompatibleVoiceSttFactory({
        kind: "managed",
        baseUrl,
        apiKey: apiKey || undefined,
        model: stage.model,
        language: stage.language,
        fetchImpl: this.options.fetchImpl,
      });
    }
    throw new ApiError(400, "invalid_voice_settings", `Unsupported STT route kind: ${String(stage.kind)}`);
  }

  /** Creates an independent TTS adapter factory for the resolved route. */
  ttsFactory(stage: ResolvedTtsStage): VoiceTtsFactory {
    if (stage.kind === "gemini") {
      return {
        kind: "gemini",
        capabilities: { warmable: false, format: "pcm" },
        open: async input => new GeminiTts(stage.apiKey, stage.model, input.voice || stage.voice, input.signal, this.options.fetchImpl),
      };
    }
    if (stage.kind === "volcengine") {
      const provider = new VolcengineVoiceProvider({
        apiKey: stage.apiKey,
        baseUrl: stage.baseUrl,
        sttUrl: "",
        ttsUrl: stage.ttsUrl ?? "",
        sttResourceId: "",
        ttsResourceId: stage.ttsResourceId ?? "seed-tts-2.0",
        sttModel: "",
        ttsModel: stage.model,
        voice: stage.voice,
      });
      return {
        kind: "volcengine",
        capabilities: { warmable: true, format: "pcm" },
        open: input => provider.tts({ language: input.language || stage.language, voice: input.voice || stage.voice }),
      };
    }
    if (stage.kind === "deepgram") {
      const provider = new DeepgramVoiceProvider({
        apiKey: stage.apiKey,
        baseUrl: stage.baseUrl,
        model: "",
        ttsModel: stage.model,
      });
      return {
        kind: "deepgram",
        capabilities: { warmable: true, format: "pcm" },
        open: input => provider.tts({ language: input.language || stage.language, voice: input.voice || stage.voice }),
      };
    }
    if (stage.kind === "compatible") {
      return new CompatibleVoiceTtsFactory({
        kind: "compatible",
        baseUrl: stage.baseUrl,
        apiKey: stage.apiKey || undefined,
        resolveRequestHeaders: stage.resolveRequestHeaders,
        model: stage.model,
        voice: stage.voice,
        format: stage.format,
        fetchImpl: this.options.fetchImpl,
      });
    }
    if (stage.kind === "managed") {
      const baseUrl = this.options.managedV1BaseUrl?.() ?? stage.baseUrl;
      const apiKey = this.options.managedToken?.() ?? stage.apiKey;
      return new CompatibleVoiceTtsFactory({
        kind: "managed",
        baseUrl,
        apiKey: apiKey || undefined,
        model: stage.model,
        voice: stage.voice,
        format: stage.format,
        fetchImpl: this.options.fetchImpl,
      });
    }
    throw new ApiError(400, "invalid_voice_settings", `Unsupported TTS route kind: ${String(stage.kind)}`);
  }
}
