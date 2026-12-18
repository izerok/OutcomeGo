import {
  ApiError,
  VOICE_DEFAULT_REALTIME_MODE,
  type VoiceRealtimeMode,
  DEFAULT_VOICE_INTERACTION,
  GEMINI_VOICE_DEFAULTS,
  GEMINI_VOICE_NAMES,
  VOICE_MAX_END_SILENCE_MS,
  VOICE_MIN_END_SILENCE_MS,
  type VoiceCapabilitiesView,
  type VoiceCompatibleTtsFormat,
  type VoiceDataLocation,
  type VoiceEffectiveRouteView,
  type VoiceInteractionSettings,
  type VoiceModelRetention,
  type VoiceProviderId,
  type VoiceRouteKind,
  type VoiceRoutingInput,
  type VoiceRoutingView,
  type VoiceSettingsInput,
  type VoiceSettingsView,
  type VoiceStageRouteInput,
} from "@outcomego/contracts";
import { getServerSpaceConfig } from "../space-mode";
import type { PrismaClient } from "@outcomego/db";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import {
  enterpriseModelManagedError,
  isEnterpriseModelManaged,
  sanitizeEnterpriseVoiceSettingsView,
} from "./model-governance";
import type { ResolvedSttStage, ResolvedTtsStage } from "./voice-provider-registry";

const ID = "global";
const DEFAULT_VOLCENGINE_BASE_URL = "https://openspeech.bytedance.com";
const DEFAULT_VOLCENGINE_STT_RESOURCE_ID = "volc.seedasr.sauc.duration";
const DEFAULT_VOLCENGINE_TTS_RESOURCE_ID = "seed-tts-2.0";
const DEFAULT_DEEPGRAM_BASE_URL = "https://api.deepgram.com";
const DEFAULT_MANAGED_STT_MODEL = "sensevoice-small-int8";
const DEFAULT_MANAGED_TTS_MODEL = "kokoro-multi-lang-v1_1";
const DEFAULT_MANAGED_TTS_VOICE = "zf_001";

const PROVIDER_SPEECH_DEFAULTS: Record<VoiceProviderId, { sttModel: string; ttsModel: string; voice: string; language: string }> = {
  volcengine: { sttModel: "bigmodel", ttsModel: "", voice: "zh_female_vv_uranus_bigtts", language: "zh-CN" },
  deepgram: { sttModel: "nova-3", ttsModel: "aura-2-thalia-en", voice: "alloy", language: "en-US" },
};

const VALID_ROUTE_KINDS = new Set<VoiceRouteKind>(["volcengine", "deepgram", "gemini", "compatible", "managed"]);
const VALID_RETENTIONS = new Set<VoiceModelRetention>(["release", "balanced", "resident"]);
const VALID_FORMATS = new Set<VoiceCompatibleTtsFormat>(["pcm", "wav"]);

/** Known managed model catalog IDs and their valid voices. */
export const MANAGED_STT_MODELS = new Set(["sensevoice-small-int8", "whisper-large-v3-turbo-int8"]);
export const MANAGED_TTS_MODELS = new Set(["kokoro-multi-lang-v1_1"]);
export const MANAGED_TTS_VOICES = new Set([
  "zf_001", "zf_002", "zf_003", "zf_004",
  "zm_001", "zm_002", "zm_003", "zm_004",
  "af_maple", "af_sol", "bf_vale",
  "af_heart", "af_bella", "am_adam",
]);

const invalid = (message: string) => new ApiError(400, "invalid_voice_settings", message);

export interface StoredStageRoute {
  kind: VoiceRouteKind;
  baseUrl: string;
  model: string;
  voice: string;
  language: string;
  format: VoiceCompatibleTtsFormat;
}

export interface StoredVoiceRouting {
  transcribeNotes?: boolean;
  localOnly: boolean;
  retention: VoiceModelRetention;
  stt: StoredStageRoute;
  tts: StoredStageRoute;
}

export interface VoiceRuntimeSettings {
  realtimeMode: VoiceRealtimeMode;
  enabled: boolean;
  defaultProvider: VoiceProviderId;
  volcengineApiKey: string;
  volcengineBaseUrl: string;
  volcengineSttUrl: string;
  volcengineTtsUrl: string;
  volcengineSttResourceId: string;
  volcengineTtsResourceId: string;
  geminiApiKey: string;
  deepgramApiKey: string;
  deepgramBaseUrl: string;
  sttModel: string;
  ttsModel: string;
  voice: string;
  language: string;
  narrationModel: string;
  interaction: VoiceInteractionSettings;
  routing: StoredVoiceRouting | null;
  sttApiKey: string;
  ttsApiKey: string;
}

export interface ResolvedVoiceRoute {
  localOnly: boolean;
  retention: VoiceModelRetention;
  legacyProvider: VoiceProviderId;
  stt: ResolvedSttStage;
  tts: ResolvedTtsStage;
  effectiveRoute: VoiceEffectiveRouteView;
  interaction: VoiceInteractionSettings;
}

export interface VoiceSettingsServiceOptions {
  secret?: () => string | undefined;
  workspaceMode?: () => "personal" | "enterprise";
  enterpriseVoiceAuthorized?: () => boolean;
  cascadedAvailable?: () => boolean;
  managedV1BaseUrl?: () => string;
  managedToken?: () => string;
}

const defaults = (): VoiceRuntimeSettings => ({
  realtimeMode: VOICE_DEFAULT_REALTIME_MODE,
  enabled: false,
  defaultProvider: "volcengine",
  volcengineApiKey: "",
  volcengineBaseUrl: DEFAULT_VOLCENGINE_BASE_URL,
  volcengineSttUrl: "",
  volcengineTtsUrl: "",
  volcengineSttResourceId: DEFAULT_VOLCENGINE_STT_RESOURCE_ID,
  volcengineTtsResourceId: DEFAULT_VOLCENGINE_TTS_RESOURCE_ID,
  geminiApiKey: "",
  deepgramApiKey: "",
  deepgramBaseUrl: DEFAULT_DEEPGRAM_BASE_URL,
  sttModel: "",
  ttsModel: "",
  voice: "",
  language: "",
  narrationModel: "",
  interaction: { ...DEFAULT_VOICE_INTERACTION },
  routing: null,
  sttApiKey: "",
  ttsApiKey: "",
});

const invalidString = (value: unknown, field: string, max: number): string => {
  if (typeof value !== "string" || value.length > max || /[\x00-\x1f\x7f]/.test(value))
    throw invalid(`Voice ${field} is invalid.`);
  return value.trim();
};

const optionalString = (value: unknown, field: string, max: number): string | undefined => {
  if (value === undefined) return undefined;
  if (value === null) return "";
  return invalidString(value, field, max);
};

const optionalSecret = (value: unknown, field: string, max: number): string | null | undefined => {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = invalidString(value, field, max);
  return trimmed ? trimmed : null;
};

const httpUrl = (value: string, field: string): string => {
  if (!value) throw invalid(`Voice ${field} is required.`);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid(`Voice ${field} must be a full HTTP or HTTPS URL.`);
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.toString().includes("@") || url.search || url.hash)
    throw invalid(`Voice ${field} must be an HTTP or HTTPS URL without credentials, query parameters, or fragments.`);
  return url.toString().replace(/\/+$/, "");
};

const websocketUrl = (value: string, field: string): string => {
  if (!value) return "";
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid(`Voice ${field} must be a full WebSocket URL.`);
  }
  if (!["ws:", "wss:"].includes(url.protocol) || url.username || url.password || url.toString().includes("@") || url.search || url.hash)
    throw invalid(`Voice ${field} must be a WebSocket URL without credentials, query parameters, or fragments.`);
  return url.toString().replace(/\/+$/, "");
};

function parseInteraction(raw: unknown): VoiceInteractionSettings | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw invalid("Voice interaction settings must be an object.");
  }
  const value = raw as Record<string, unknown>;
  if (
    typeof value.endSilenceMs !== "number" ||
    !Number.isInteger(value.endSilenceMs) ||
    value.endSilenceMs < VOICE_MIN_END_SILENCE_MS ||
    value.endSilenceMs > VOICE_MAX_END_SILENCE_MS
  ) {
    throw invalid(
      `Voice endSilenceMs must be an integer between ${VOICE_MIN_END_SILENCE_MS} and ${VOICE_MAX_END_SILENCE_MS}.`,
    );
  }
  if (value.vad !== "energy" && value.vad !== "silero") {
    throw invalid("Voice VAD mode must be 'energy' or 'silero'.");
  }
  if (typeof value.allowInterrupt !== "boolean") {
    throw invalid("Voice allowInterrupt must be a boolean.");
  }
  if (typeof value.recoverNoise !== "boolean") {
    throw invalid("Voice recoverNoise must be a boolean.");
  }
  return {
    endSilenceMs: value.endSilenceMs,
    vad: value.vad,
    allowInterrupt: value.allowInterrupt,
    recoverNoise: value.recoverNoise,
  };
}

function hydrateInteraction(raw: unknown): VoiceInteractionSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_VOICE_INTERACTION };
  }
  try {
    return parseInteraction(raw) ?? { ...DEFAULT_VOICE_INTERACTION };
  } catch {
    return { ...DEFAULT_VOICE_INTERACTION };
  }
}

interface ParsedStageRoute extends StoredStageRoute {
  apiKey?: string | null;
}

interface ParsedRoutingInput {
  transcribeNotes?: boolean;
  localOnly: boolean;
  retention: VoiceModelRetention;
  stt: ParsedStageRoute;
  tts: ParsedStageRoute;
}

function parseStageRoute(raw: unknown, stage: "stt" | "tts"): ParsedStageRoute {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw invalid(`Voice routing.${stage} must be an object.`);
  }
  const value = raw as Record<string, unknown>;
  if (typeof value.kind !== "string" || !VALID_ROUTE_KINDS.has(value.kind as VoiceRouteKind)) {
    throw invalid(`Voice routing.${stage}.kind is unsupported.`);
  }
  const kind = value.kind as VoiceRouteKind;
  const rawBaseUrl = value.baseUrl === undefined ? "" : invalidString(value.baseUrl, `routing.${stage}.baseUrl`, 500);
  const model = value.model === undefined ? "" : invalidString(value.model, `routing.${stage}.model`, 200);
  const voice = value.voice === undefined ? "" : invalidString(value.voice, `routing.${stage}.voice`, 200);
  const language = value.language === undefined ? "" : invalidString(value.language, `routing.${stage}.language`, 40);
  const apiKey = optionalSecret(value.apiKey, `routing.${stage}.apiKey`, 20_000);

  let format: VoiceCompatibleTtsFormat = "pcm";
  if (value.format !== undefined) {
    if (typeof value.format !== "string" || !VALID_FORMATS.has(value.format as VoiceCompatibleTtsFormat)) {
      throw invalid(`Voice routing.${stage}.format must be 'pcm' or 'wav'.`);
    }
    format = value.format as VoiceCompatibleTtsFormat;
  }

  let baseUrl = "";
  if (kind === "compatible") {
    baseUrl = httpUrl(rawBaseUrl, `routing.${stage}.baseUrl`);
    if (!model) throw invalid(`Voice routing.${stage}.model is required for compatible endpoints.`);
  } else if (kind === "managed") {
    if (rawBaseUrl) throw invalid(`Voice routing.${stage}.baseUrl is not allowed for managed local models.`);
    if (apiKey !== undefined && apiKey !== null) {
      throw invalid(`Voice routing.${stage}.apiKey is not allowed for managed local models.`);
    }
    const effectiveModel = model || (stage === "stt" ? DEFAULT_MANAGED_STT_MODEL : DEFAULT_MANAGED_TTS_MODEL);
    const catalog = stage === "stt" ? MANAGED_STT_MODELS : MANAGED_TTS_MODELS;
    if (!catalog.has(effectiveModel)) {
      throw invalid(`Voice routing.${stage}.model '${effectiveModel}' is not in the managed model catalog.`);
    }
    if (stage === "tts" && voice && !MANAGED_TTS_VOICES.has(voice)) {
      throw invalid(`Voice routing.tts.voice '${voice}' is not in the managed voice catalog.`);
    }
    return {
      kind,
      baseUrl: "",
      model: effectiveModel,
      voice: stage === "tts" ? voice || DEFAULT_MANAGED_TTS_VOICE : "",
      language: language || "zh",
      format: stage === "tts" ? format : "pcm",
      apiKey: null,
    };
  } else {
    if (kind === "gemini" && stage === "tts" && voice && !GEMINI_VOICE_NAMES.includes(voice)) {
      throw invalid("Unsupported Gemini voice.");
    }
    // Cloud provider: ignore custom stage baseUrl/apiKey (reuses top-level provider credentials).
    if (rawBaseUrl) throw invalid(`Voice routing.${stage}.baseUrl is only allowed for compatible endpoints.`);
  }

  return {
    kind,
    baseUrl,
    model,
    voice: stage === "tts" ? voice : "",
    language,
    format: stage === "tts" ? format : "pcm",
    ...(apiKey !== undefined ? { apiKey } : {}),
  };
}

function parseRouting(raw: unknown): ParsedRoutingInput | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw invalid("Voice routing must be an object or null.");
  }
  const value = raw as Record<string, unknown>;
  const transcribeNotes = value.transcribeNotes;
  if (transcribeNotes !== undefined && typeof transcribeNotes !== "boolean") {
    throw invalid("Voice routing.transcribeNotes must be a boolean.");
  }
  const localOnly = value.localOnly === undefined ? false : value.localOnly;
  if (typeof localOnly !== "boolean") throw invalid("Voice routing.localOnly must be a boolean.");
  const retention = value.retention === undefined ? "balanced" : value.retention;
  if (typeof retention !== "string" || !VALID_RETENTIONS.has(retention as VoiceModelRetention)) {
    throw invalid("Voice routing.retention must be 'release', 'balanced', or 'resident'.");
  }
  const stt = parseStageRoute(value.stt, "stt");
  const tts = parseStageRoute(value.tts, "tts");
  if (localOnly && (stt.kind !== "managed" || tts.kind !== "managed")) {
    throw invalid("When local-only voice mode is enabled, both STT and TTS must use managed local models.");
  }
  return {
    transcribeNotes,
    localOnly,
    retention: retention as VoiceModelRetention,
    stt,
    tts,
  };
}

function hydrateRouting(raw: unknown): StoredVoiceRouting | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  try {
    const parsed = parseRouting(raw);
    if (!parsed) return null;
    return {
      transcribeNotes: parsed.transcribeNotes,
      localOnly: parsed.localOnly,
      retention: parsed.retention,
      stt: {
        kind: parsed.stt.kind,
        baseUrl: parsed.stt.baseUrl,
        model: parsed.stt.model,
        voice: "",
        language: parsed.stt.language,
        format: "pcm",
      },
      tts: {
        kind: parsed.tts.kind,
        baseUrl: parsed.tts.baseUrl,
        model: parsed.tts.model,
        voice: parsed.tts.voice,
        language: parsed.tts.language,
        format: parsed.tts.format,
      },
    };
  } catch {
    return null;
  }
}

interface ParsedSettings {
  realtimeMode?: VoiceRealtimeMode;
  enabled: boolean;
  defaultProvider: VoiceProviderId;
  volcengineApiKey?: string | null;
  volcengineBaseUrl: string;
  volcengineSttUrl: string;
  volcengineTtsUrl: string;
  volcengineSttResourceId: string;
  volcengineTtsResourceId: string;
  geminiApiKey?: string | null;
  deepgramApiKey?: string | null;
  deepgramBaseUrl: string;
  sttModel: string;
  ttsModel: string;
  voice: string;
  language: string;
  narrationModel?: string;
  interaction?: VoiceInteractionSettings | null;
  routing?: ParsedRoutingInput | null;
}

function parseInput(input: unknown): ParsedSettings {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw invalid("Voice settings are required.");
  const value = input as Record<string, unknown>;
  if (typeof value.enabled !== "boolean") throw invalid("Voice enabled must be a boolean.");
  if (value.defaultProvider !== "deepgram" && value.defaultProvider !== "volcengine")
    throw invalid("Choose a supported voice provider.");

  const mode = value.realtimeMode;
  if (mode !== undefined && mode !== "auto" && mode !== "classic" && mode !== "live" && mode !== "cascaded") {
    throw invalid("Unsupported realtime voice mode.");
  }
  const parsed: ParsedSettings = {
    realtimeMode: mode,
    enabled: value.enabled,
    defaultProvider: value.defaultProvider,
    volcengineBaseUrl: httpUrl(
      invalidString(value.volcengineBaseUrl ?? DEFAULT_VOLCENGINE_BASE_URL, "Volcengine base URL", 500),
      "Volcengine base URL",
    ),
    volcengineSttUrl: websocketUrl(
      invalidString(value.volcengineSttUrl ?? "", "Volcengine STT URL", 500),
      "Volcengine STT URL",
    ),
    volcengineTtsUrl: websocketUrl(
      invalidString(value.volcengineTtsUrl ?? "", "Volcengine TTS URL", 500),
      "Volcengine TTS URL",
    ),
    volcengineSttResourceId: invalidString(
      value.volcengineSttResourceId ?? DEFAULT_VOLCENGINE_STT_RESOURCE_ID,
      "Volcengine STT resource ID",
      200,
    ),
    volcengineTtsResourceId: invalidString(
      value.volcengineTtsResourceId ?? DEFAULT_VOLCENGINE_TTS_RESOURCE_ID,
      "Volcengine TTS resource ID",
      200,
    ),
    deepgramBaseUrl: httpUrl(
      invalidString(value.deepgramBaseUrl ?? DEFAULT_DEEPGRAM_BASE_URL, "Deepgram base URL", 500),
      "Deepgram base URL",
    ),
    sttModel: invalidString(value.sttModel ?? "", "STT model", 200),
    ttsModel: invalidString(value.ttsModel ?? "", "TTS model", 200),
    voice: invalidString(value.voice ?? "", "TTS voice", 200),
    language: invalidString(value.language ?? "", "language", 40),
  };

  const narrationModel = optionalString(value.narrationModel, "narration model", 200);
  if (narrationModel !== undefined) {
    if (narrationModel && narrationModel.indexOf("/") <= 0)
      throw invalid("Voice narration model must look like provider/model.");
    parsed.narrationModel = narrationModel;
  }

  for (const field of ["volcengineApiKey", "deepgramApiKey", "geminiApiKey"] as const) {
    const key = optionalSecret(value[field], field, 20_000);
    if (key !== undefined) parsed[field] = key;
  }

  const interaction = parseInteraction(value.interaction);
  if (interaction !== undefined) parsed.interaction = interaction;

  const routing = parseRouting(value.routing);
  if (routing !== undefined) parsed.routing = routing;

  return parsed;
}

const dataLocationForKind = (kind: VoiceRouteKind): VoiceDataLocation =>
  kind === "managed" ? "local_managed" : kind === "compatible" ? "custom_compatible" : "cloud";

const maskSuffix = (key: string): string | null => (key.length > 4 ? key.slice(-4) : null);

/**
 * Ensures a Bot's saved voice identifier is compatible with the active TTS route kind.
 * Never forwards Volcengine speaker IDs to Deepgram/managed/compatible TTS or vice versa;
 * falls back strictly within the active TTS provider's default voice.
 */
export function resolveVoiceForTtsRoute(botVoice: string | undefined, tts: Pick<ResolvedTtsStage, "kind" | "voice">): string {
  const candidate = (botVoice ?? "").trim();
  if (!candidate) return tts.voice;
  const geminiVoice = GEMINI_VOICE_NAMES.includes(candidate);
  if (tts.kind === "gemini") return geminiVoice ? candidate : tts.voice;
  if (geminiVoice) return tts.voice;
  const looksVolcengine = /_bigtts$|_mars_bigtts$|^BV\d+|^zh_(?:female|male)_.*bigtts/i.test(candidate);
  const looksDeepgram = /^aura-/i.test(candidate);
  const looksManagedKokoro = MANAGED_TTS_VOICES.has(candidate);

  if (tts.kind === "volcengine") {
    if (looksDeepgram || looksManagedKokoro) return tts.voice;
    return candidate;
  }
  if (tts.kind === "deepgram") {
    if (looksVolcengine || looksManagedKokoro || candidate === "alloy") return tts.voice;
    return candidate;
  }
  if (tts.kind === "managed") {
    return MANAGED_TTS_VOICES.has(candidate) ? candidate : tts.voice;
  }
  // Compatible endpoint: reject obvious Volcengine/Deepgram proprietary speaker IDs.
  if (looksVolcengine || looksDeepgram) return tts.voice;
  return candidate;
}

export class VoiceSettingsService {
  private cached: VoiceRuntimeSettings | null = null;
  private readonly secret: () => string | undefined;
  private readonly workspaceMode: () => "personal" | "enterprise";
  private readonly enterpriseVoiceAuthorized: () => boolean;
  private readonly cascadedAvailable: () => boolean;
  private readonly managedV1BaseUrl: () => string;
  private readonly managedToken: () => string;

  constructor(
    private readonly prisma: Pick<PrismaClient, "voiceSettings">,
    secretOrOptions: (() => string | undefined) | VoiceSettingsServiceOptions = {},
  ) {
    const opts: VoiceSettingsServiceOptions =
      typeof secretOrOptions === "function" ? { secret: secretOrOptions } : secretOrOptions;
    this.secret = opts.secret ?? (() => process.env.OUTCOMEGO_AUTH_SECRET);
    this.workspaceMode =
      opts.workspaceMode ??
      (() =>
        isEnterpriseModelManaged() || process.env.OUTCOMEGO_WORKSPACE_MODE === "enterprise"
          ? "enterprise"
          : "personal");
    this.enterpriseVoiceAuthorized =
      opts.enterpriseVoiceAuthorized ?? (() => process.env.OUTCOMEGO_ENTERPRISE_VOICE_AUTHORIZED !== "false");
    this.cascadedAvailable = opts.cascadedAvailable ?? (() => false);
    this.managedV1BaseUrl =
      opts.managedV1BaseUrl ??
      (() => `${(process.env.OUTCOMEGO_VOICE_LOCAL_URL || "http://voice-local:8795").replace(/\/+$/, "")}/v1`);
    this.managedToken = opts.managedToken ?? (() => process.env.OUTCOMEGO_VOICE_LOCAL_TOKEN || "");
  }

  isEnterpriseWorkspace(): boolean {
    return getServerSpaceConfig().spaceKind === "enterprise" || this.workspaceMode() === "enterprise";
  }

  isEnterpriseVoiceAuthorized(): boolean {
    return !this.isEnterpriseWorkspace() || this.enterpriseVoiceAuthorized();
  }

  private key(): Buffer {
    const secret = this.secret();
    if (!secret || secret.length < 32)
      throw invalid("The server auth secret must be configured before saving a voice provider key.");
    return createHash("sha256").update(`openteam-voice-settings-v1:${secret}`).digest();
  }

  private encrypt(value: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key(), iv);
    const bytes = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString("base64");
  }

  private decrypt(value: string): string {
    try {
      const bytes = Buffer.from(value, "base64");
      const decipher = createDecipheriv("aes-256-gcm", this.key(), bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(12, 28));
      return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
    } catch {
      throw invalid("A saved voice provider key cannot be decrypted. Save it again in Voice settings.");
    }
  }

  private decryptSavedKey(value: string, label: string): string {
    try {
      return this.decrypt(value);
    } catch {
      console.warn(`Saved ${label} voice key could not be decrypted; save it again in Voice settings.`);
      return "";
    }
  }

  private async read(): Promise<VoiceRuntimeSettings> {
    const row = await this.prisma.voiceSettings.findUnique({ where: { id: ID } });
    if (!row) return defaults();
    const rowRecord = row as Record<string, unknown>;
    const encryptedGeminiKey = (rowRecord.routing as { encryptedGeminiApiKey?: unknown } | null)?.encryptedGeminiApiKey;
    const mode = (rowRecord.interaction as { realtimeMode?: unknown } | null)?.realtimeMode;
    return {
      realtimeMode:
        mode === "live" || mode === "cascaded" || mode === "classic"
          ? mode
          : VOICE_DEFAULT_REALTIME_MODE,
      enabled: row.enabled,
      defaultProvider: row.provider === "deepgram" ? "deepgram" : "volcengine",
      volcengineApiKey: row.encryptedVolcengineApiKey
        ? this.decryptSavedKey(row.encryptedVolcengineApiKey, "volcengine")
        : "",
      volcengineBaseUrl: row.volcengineBaseUrl,
      volcengineSttUrl: row.volcengineSttUrl ?? "",
      volcengineTtsUrl: row.volcengineTtsUrl ?? "",
      volcengineSttResourceId: row.volcengineSttResourceId,
      volcengineTtsResourceId: row.volcengineTtsResourceId,
      geminiApiKey: typeof encryptedGeminiKey === "string" && encryptedGeminiKey
        ? this.decryptSavedKey(encryptedGeminiKey, "gemini")
        : "",
      deepgramApiKey: row.encryptedDeepgramApiKey
        ? this.decryptSavedKey(row.encryptedDeepgramApiKey, "deepgram")
        : "",
      deepgramBaseUrl: row.deepgramBaseUrl,
      sttModel: row.sttModel,
      ttsModel: row.ttsModel,
      voice: row.voice,
      language: row.language,
      narrationModel: row.narrationModel,
      interaction: hydrateInteraction(rowRecord.interaction),
      routing: hydrateRouting(rowRecord.routing),
      sttApiKey:
        typeof rowRecord.encryptedSttKey === "string" && rowRecord.encryptedSttKey
          ? this.decryptSavedKey(rowRecord.encryptedSttKey, "compatible-stt")
          : "",
      ttsApiKey:
        typeof rowRecord.encryptedTtsKey === "string" && rowRecord.encryptedTtsKey
          ? this.decryptSavedKey(rowRecord.encryptedTtsKey, "compatible-tts")
          : "",
    };
  }

  async load(): Promise<VoiceRuntimeSettings> {
    this.cached = await this.read();
    return this.cached;
  }

  /** Settings with blank speech fields replaced by the provider's defaults. */
  runtime(provider?: VoiceProviderId): VoiceRuntimeSettings {
    const settings = this.cached ?? defaults();
    const speech = PROVIDER_SPEECH_DEFAULTS[provider ?? settings.defaultProvider];
    return {
      ...settings,
      sttModel: settings.sttModel || speech.sttModel,
      ttsModel: settings.ttsModel || speech.ttsModel,
      voice: settings.voice || speech.voice,
      language: settings.language || speech.language,
    };
  }

  /**
   * Single authoritative route resolver shared by save, view, session create, upgrade, check,
   * preview, prewarm, narration, and retries.
   */
  resolveEffectiveRoute(
    source?: VoiceRuntimeSettings,
    legacyProviderOverride?: VoiceProviderId,
  ): ResolvedVoiceRoute {
    const settings = source ?? this.cached ?? defaults();
    const routing = settings.routing;

    if (routing) {
      if (routing.localOnly && (routing.stt.kind !== "managed" || routing.tts.kind !== "managed")) {
        throw invalid("Local-only voice mode requires both STT and TTS to use managed local models.");
      }
      if (legacyProviderOverride !== undefined) {
        if (
          routing.localOnly ||
          routing.stt.kind !== legacyProviderOverride ||
          routing.tts.kind !== legacyProviderOverride
        ) {
          throw new ApiError(
            409,
            "voice_route_conflict",
            "Session provider override conflicts with the configured independent voice routing.",
          );
        }
      }
      const stt = this.resolveStageStt(settings, routing.stt);
      const tts = this.resolveStageTts(settings, routing.tts);
      const sttAvail = this.stageAvailability("stt", stt);
      const ttsAvail = this.stageAvailability("tts", tts);
      const legacyProvider: VoiceProviderId =
        stt.kind === "deepgram" || tts.kind === "deepgram"
          ? "deepgram"
          : settings.defaultProvider;
      return {
        localOnly: routing.localOnly,
        retention: routing.retention,
        legacyProvider,
        stt,
        tts,
        effectiveRoute: {
          localOnly: routing.localOnly,
          stt: {
            kind: stt.kind,
            model: stt.model,
            language: stt.language,
            available: sttAvail.available,
            ...(sttAvail.reason ? { reason: sttAvail.reason } : {}),
            dataLocation: dataLocationForKind(stt.kind),
          },
          tts: {
            kind: tts.kind,
            model: tts.model,
            voice: tts.voice,
            language: tts.language,
            available: ttsAvail.available,
            ...(ttsAvail.reason ? { reason: ttsAvail.reason } : {}),
            dataLocation: dataLocationForKind(tts.kind),
          },
        },
        interaction: { ...settings.interaction },
      };
    }

    // Legacy paired route derived from defaultProvider (or explicit legacy override).
    const provider = legacyProviderOverride ?? settings.defaultProvider;
    if (provider !== "volcengine" && provider !== "deepgram") {
      throw invalid(`Unsupported voice provider: ${String(provider)}`);
    }
    const speech = PROVIDER_SPEECH_DEFAULTS[provider];
    const sttStage: StoredStageRoute = {
      kind: provider,
      baseUrl: "",
      model: settings.sttModel || speech.sttModel,
      voice: "",
      language: settings.language || speech.language,
      format: "pcm",
    };
    const ttsStage: StoredStageRoute = {
      kind: provider,
      baseUrl: "",
      model: settings.ttsModel || speech.ttsModel,
      voice: settings.voice || speech.voice,
      language: settings.language || speech.language,
      format: "pcm",
    };
    const stt = this.resolveStageStt(settings, sttStage);
    const tts = this.resolveStageTts(settings, ttsStage);
    const sttAvail = this.stageAvailability("stt", stt);
    const ttsAvail = this.stageAvailability("tts", tts);
    return {
      localOnly: false,
      retention: "balanced",
      legacyProvider: provider,
      stt,
      tts,
      effectiveRoute: {
        localOnly: false,
        stt: {
          kind: stt.kind,
          model: stt.model,
          language: stt.language,
          available: sttAvail.available,
          ...(sttAvail.reason ? { reason: sttAvail.reason } : {}),
          dataLocation: dataLocationForKind(stt.kind),
        },
        tts: {
          kind: tts.kind,
          model: tts.model,
          voice: tts.voice,
          language: tts.language,
          available: ttsAvail.available,
          ...(ttsAvail.reason ? { reason: ttsAvail.reason } : {}),
          dataLocation: dataLocationForKind(tts.kind),
        },
      },
      interaction: { ...settings.interaction },
    };
  }

  private resolveStageStt(settings: VoiceRuntimeSettings, stage: StoredStageRoute): ResolvedSttStage {
    if (stage.kind === "gemini") {
      return {
        kind: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com",
        apiKey: settings.geminiApiKey,
        model: stage.model || GEMINI_VOICE_DEFAULTS.sttModel,
        language: stage.language,
      };
    }
    if (stage.kind === "volcengine") {
      const def = PROVIDER_SPEECH_DEFAULTS.volcengine;
      return {
        kind: "volcengine",
        baseUrl: settings.volcengineBaseUrl,
        apiKey: settings.volcengineApiKey,
        model: stage.model || settings.sttModel || def.sttModel,
        language: stage.language || settings.language || def.language,
        sttUrl: settings.volcengineSttUrl,
        sttResourceId: settings.volcengineSttResourceId,
      };
    }
    if (stage.kind === "deepgram") {
      const def = PROVIDER_SPEECH_DEFAULTS.deepgram;
      return {
        kind: "deepgram",
        baseUrl: settings.deepgramBaseUrl,
        apiKey: settings.deepgramApiKey,
        model: stage.model || settings.sttModel || def.sttModel,
        language: stage.language || settings.language || def.language,
      };
    }
    if (stage.kind === "compatible") {
      return {
        kind: "compatible",
        baseUrl: stage.baseUrl,
        apiKey: settings.sttApiKey,
        model: stage.model,
        language: stage.language || settings.language || "zh",
      };
    }
    return {
      kind: "managed",
      baseUrl: this.managedV1BaseUrl(),
      apiKey: this.managedToken(),
      model: stage.model || DEFAULT_MANAGED_STT_MODEL,
      language: stage.language || settings.language || "zh",
    };
  }

  private resolveStageTts(settings: VoiceRuntimeSettings, stage: StoredStageRoute): ResolvedTtsStage {
    if (stage.kind === "gemini") {
      return {
        kind: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com",
        apiKey: settings.geminiApiKey,
        model: stage.model || GEMINI_VOICE_DEFAULTS.ttsModel,
        language: stage.language,
        voice: stage.voice || GEMINI_VOICE_DEFAULTS.voice,
        format: "pcm",
      };
    }
    if (stage.kind === "volcengine") {
      const def = PROVIDER_SPEECH_DEFAULTS.volcengine;
      return {
        kind: "volcengine",
        baseUrl: settings.volcengineBaseUrl,
        apiKey: settings.volcengineApiKey,
        model: stage.model || settings.ttsModel || def.ttsModel,
        voice: stage.voice || settings.voice || def.voice,
        language: stage.language || settings.language || def.language,
        format: "pcm",
        ttsUrl: settings.volcengineTtsUrl,
        ttsResourceId: settings.volcengineTtsResourceId,
      };
    }
    if (stage.kind === "deepgram") {
      const def = PROVIDER_SPEECH_DEFAULTS.deepgram;
      return {
        kind: "deepgram",
        baseUrl: settings.deepgramBaseUrl,
        apiKey: settings.deepgramApiKey,
        model: stage.model || settings.ttsModel || def.ttsModel,
        voice: stage.voice || settings.voice || def.voice,
        language: stage.language || settings.language || def.language,
        format: "pcm",
      };
    }
    if (stage.kind === "compatible") {
      return {
        kind: "compatible",
        baseUrl: stage.baseUrl,
        apiKey: settings.ttsApiKey,
        model: stage.model,
        voice: stage.voice || "default",
        language: stage.language || settings.language || "zh-CN",
        format: stage.format || "pcm",
      };
    }
    return {
      kind: "managed",
      baseUrl: this.managedV1BaseUrl(),
      apiKey: this.managedToken(),
      model: stage.model || DEFAULT_MANAGED_TTS_MODEL,
      voice: stage.voice || DEFAULT_MANAGED_TTS_VOICE,
      language: stage.language || settings.language || "zh-CN",
      format: stage.format || "pcm",
    };
  }

  private stageAvailability(stage: "stt" | "tts", resolved: ResolvedSttStage | ResolvedTtsStage): { available: boolean; reason?: string } {
    if (resolved.kind === "volcengine" || resolved.kind === "deepgram" || resolved.kind === "gemini") {
      return resolved.apiKey
        ? { available: true }
        : { available: false, reason: `${resolved.kind}_api_key_missing` };
    }
    if (resolved.kind === "compatible") {
      if (!resolved.baseUrl) return { available: false, reason: `${stage}_base_url_missing` };
      if (!resolved.model) return { available: false, reason: `${stage}_model_missing` };
      return { available: true };
    }
    if (!resolved.model) return { available: false, reason: `${stage}_model_missing` };
    return { available: true };
  }

  private providerView(settings: VoiceRuntimeSettings, provider: VoiceProviderId | "gemini"): VoiceSettingsView["providers"][VoiceProviderId] {
    const key = settings[`${provider}ApiKey`];
    const baseUrl = provider === "gemini" ? null : settings[`${provider}BaseUrl`];
    return {
      configured: Boolean(key),
      stt: Boolean(key),
      tts: Boolean(key),
      baseUrl,
      ...(provider === "volcengine"
        ? {
            sttUrl: settings.volcengineSttUrl || null,
            ttsUrl: settings.volcengineTtsUrl || null,
            sttResourceId: settings.volcengineSttResourceId,
            ttsResourceId: settings.volcengineTtsResourceId,
          }
        : {}),
      apiKeySuffix: maskSuffix(key),
    };
  }

  private routingView(settings: VoiceRuntimeSettings): VoiceRoutingView | null {
    if (!settings.routing) return null;
    const { transcribeNotes, localOnly, retention, stt, tts } = settings.routing;
    return {
      transcribeNotes,
      localOnly,
      retention,
      stt: {
        kind: stt.kind,
        baseUrl: stt.kind === "compatible" ? stt.baseUrl : null,
        model: stt.model,
        language: stt.language,
        ...(stt.kind === "compatible"
          ? { apiKeyConfigured: Boolean(settings.sttApiKey), apiKeySuffix: maskSuffix(settings.sttApiKey) }
          : {}),
      },
      tts: {
        kind: tts.kind,
        baseUrl: tts.kind === "compatible" ? tts.baseUrl : null,
        model: tts.model,
        voice: tts.voice,
        language: tts.language,
        format: tts.format,
        ...(tts.kind === "compatible"
          ? { apiKeyConfigured: Boolean(settings.ttsApiKey), apiKeySuffix: maskSuffix(settings.ttsApiKey) }
          : {}),
      },
    };
  }

  capabilities(): VoiceCapabilitiesView {
    if (this.isEnterpriseWorkspace()) {
      return {
        splitSpeech: false,
        pauseOutput: true,
        pushToTalk: true,
        managedModels: false,
      };
    }
    return {
      voiceTranscription: true,
      splitSpeech: true,
      pauseOutput: true,
      pushToTalk: true,
      managedModels: true,
    };
  }

  async view(): Promise<VoiceSettingsView> {
    const settings = this.cached ?? (await this.load());
    if (this.isEnterpriseWorkspace()) {
      const authorized = this.isEnterpriseVoiceAuthorized();
      return sanitizeEnterpriseVoiceSettingsView({
        enabled: authorized,
        defaultProvider: settings.defaultProvider,
        providers: {
          volcengine: { configured: false, stt: false, tts: false, baseUrl: null },
          deepgram: { configured: false, stt: false, tts: false, baseUrl: null },
        },
        sttModel: "",
        ttsModel: "",
        voice: "",
        language: "",
        narrationModel: "",
        capabilities: this.capabilities(),
        interaction: { ...settings.interaction },
        routing: null,
        workspaceScope: "enterprise",
      });
    }
    const resolved = this.resolveEffectiveRoute(settings);
    const geminiLiveReady = !resolved.localOnly && Boolean(settings.geminiApiKey);
    const cascadedReady =
      this.cascadedAvailable() &&
      resolved.effectiveRoute.stt.available &&
      resolved.effectiveRoute.tts.available;
    const screenControl =
      settings.realtimeMode !== "classic" &&
      (settings.realtimeMode === "cascaded"
        ? cascadedReady
        : settings.realtimeMode === "live"
          ? geminiLiveReady
          : geminiLiveReady || cascadedReady);
    return {
      enabled: settings.enabled,
      realtimeMode: settings.realtimeMode,
      defaultProvider: settings.defaultProvider,
      providers: {
        volcengine: this.providerView(settings, "volcengine"),
        deepgram: this.providerView(settings, "deepgram"),
        gemini: this.providerView(settings, "gemini"),
      },
      sttModel: settings.sttModel,
      ttsModel: settings.ttsModel,
      voice: settings.voice,
      language: settings.language,
      narrationModel: settings.narrationModel,
      capabilities: {
        ...this.capabilities(),
        screenControl,
      },
      interaction: { ...settings.interaction },
      routing: this.routingView(settings),
      effectiveRoute: resolved.effectiveRoute,
      workspaceScope: "personal",
    };
  }

  /**
   * Validates and computes the next VoiceRuntimeSettings without persisting yet.
   * Throws ApiError(403) in enterprise workspace mode or ApiError(400) on invalid input.
   */
  async prepareSave(input: VoiceSettingsInput): Promise<{ previous: VoiceRuntimeSettings; next: VoiceRuntimeSettings }> {
    if (this.isEnterpriseWorkspace()) {
      throw enterpriseModelManagedError(
        "Voice models and providers are managed by your enterprise workspace.",
        { surface: "voice_settings" },
      );
    }
    const parsed = parseInput(input);
    const previous = this.cached ?? (await this.load());

    let nextRouting: StoredVoiceRouting | null = previous.routing;
    let nextSttKey = previous.sttApiKey;
    let nextTtsKey = previous.ttsApiKey;

    if (parsed.routing === null) {
      // Explicitly resetting all routing restores independent legacy settings.
      nextRouting = null;
      nextSttKey = "";
      nextTtsKey = "";
    } else if (parsed.routing !== undefined) {
      const prevStt = previous.routing?.stt;
      const prevTts = previous.routing?.tts;
      const stt = parsed.routing.stt;
      const tts = parsed.routing.tts;

      const sttEndpointChanged =
        !prevStt || prevStt.kind !== stt.kind || (stt.kind === "compatible" && prevStt.baseUrl !== stt.baseUrl);
      const ttsEndpointChanged =
        !prevTts || prevTts.kind !== tts.kind || (tts.kind === "compatible" && prevTts.baseUrl !== tts.baseUrl);

      if (stt.kind !== "compatible") {
        nextSttKey = "";
      } else if (stt.apiKey !== undefined) {
        nextSttKey = stt.apiKey ?? "";
      } else if (sttEndpointChanged) {
        // Security: never send a previously saved API key to a newly changed baseUrl/kind.
        nextSttKey = "";
      }

      if (tts.kind !== "compatible") {
        nextTtsKey = "";
      } else if (tts.apiKey !== undefined) {
        nextTtsKey = tts.apiKey ?? "";
      } else if (ttsEndpointChanged) {
        nextTtsKey = "";
      }

      nextRouting = {
        transcribeNotes: parsed.routing.transcribeNotes ?? previous.routing?.transcribeNotes,
        localOnly: parsed.routing.localOnly,
        retention: parsed.routing.retention,
        stt: {
          kind: stt.kind,
          baseUrl: stt.baseUrl,
          model: stt.model,
          voice: "",
          language: stt.language,
          format: "pcm",
        },
        tts: {
          kind: tts.kind,
          baseUrl: tts.baseUrl,
          model: tts.model,
          voice: tts.voice,
          language: tts.language,
          format: tts.format,
        },
      };
    }

    if (!nextRouting && parsed.geminiApiKey && parsed.routing !== null)
      nextRouting = hydrateRouting({ stt: { kind: "gemini" }, tts: { kind: "gemini" } });
    const next: VoiceRuntimeSettings = {
      geminiApiKey: nextRouting
        ? (parsed.geminiApiKey === undefined ? previous.geminiApiKey : parsed.geminiApiKey ?? "")
        : "",
      enabled: parsed.enabled,
      realtimeMode: parsed.realtimeMode ?? previous.realtimeMode,
      defaultProvider: parsed.defaultProvider,
      volcengineApiKey:
        parsed.volcengineApiKey === undefined ? previous.volcengineApiKey : parsed.volcengineApiKey ?? "",
      volcengineBaseUrl: parsed.volcengineBaseUrl,
      volcengineSttUrl: parsed.volcengineSttUrl,
      volcengineTtsUrl: parsed.volcengineTtsUrl,
      volcengineSttResourceId: parsed.volcengineSttResourceId,
      volcengineTtsResourceId: parsed.volcengineTtsResourceId,
      deepgramApiKey:
        parsed.deepgramApiKey === undefined ? previous.deepgramApiKey : parsed.deepgramApiKey ?? "",
      deepgramBaseUrl: parsed.deepgramBaseUrl,
      sttModel: parsed.sttModel,
      ttsModel: parsed.ttsModel,
      voice: parsed.voice,
      language: parsed.language,
      narrationModel: parsed.narrationModel ?? previous.narrationModel,
      interaction:
        parsed.interaction === undefined
          ? { ...previous.interaction }
          : parsed.interaction === null
            ? { ...DEFAULT_VOICE_INTERACTION }
            : { ...parsed.interaction },
      routing: nextRouting,
      sttApiKey: nextSttKey,
      ttsApiKey: nextTtsKey,
    };

    // Validate effective route on save when enabled (never requiring unrelated cloud keys!).
    const effective = this.resolveEffectiveRoute(next);
    const live =
      !effective.localOnly &&
      Boolean(next.geminiApiKey) &&
      (next.realtimeMode === "auto" || next.realtimeMode === "live");
    if ((next.enabled && !live) || next.routing?.transcribeNotes) {
      if (!effective.effectiveRoute.stt.available) {
        throw invalid(`Voice STT (${effective.stt.kind}) is not configured (${effective.effectiveRoute.stt.reason ?? "missing credentials"}).`);
      }
      if (next.enabled && !live && !effective.effectiveRoute.tts.available) {
        throw invalid(`Voice TTS (${effective.tts.kind}) is not configured (${effective.effectiveRoute.tts.reason ?? "missing credentials"}).`);
      }
    }

    return { previous, next };
  }

  async save(input: VoiceSettingsInput): Promise<VoiceSettingsView> {
    const { next } = await this.prepareSave(input);
    const data = {
      id: ID,
      enabled: next.enabled,
      provider: next.defaultProvider,
      encryptedVolcengineApiKey: next.volcengineApiKey ? this.encrypt(next.volcengineApiKey) : null,
      volcengineBaseUrl: next.volcengineBaseUrl,
      volcengineSttUrl: next.volcengineSttUrl || null,
      volcengineTtsUrl: next.volcengineTtsUrl || null,
      volcengineSttResourceId: next.volcengineSttResourceId,
      volcengineTtsResourceId: next.volcengineTtsResourceId,
      encryptedDeepgramApiKey: next.deepgramApiKey ? this.encrypt(next.deepgramApiKey) : null,
      deepgramBaseUrl: next.deepgramBaseUrl,
      sttModel: next.sttModel,
      ttsModel: next.ttsModel,
      voice: next.voice,
      language: next.language,
      narrationModel: next.narrationModel,
      interaction: { ...next.interaction, realtimeMode: next.realtimeMode },
      // Only the persisted JSON carries this shared secret. hydrateRouting whitelists public route fields.
      routing: next.routing && next.geminiApiKey
        ? { ...next.routing, encryptedGeminiApiKey: this.encrypt(next.geminiApiKey) }
        : next.routing,
      encryptedSttKey: next.sttApiKey ? this.encrypt(next.sttApiKey) : null,
      encryptedTtsKey: next.ttsApiKey ? this.encrypt(next.ttsApiKey) : null,
    };
    await this.prisma.voiceSettings.upsert({
      where: { id: ID },
      create: data as never,
      update: data as never,
    });
    this.cached = next;
    return this.view();
  }

  providerConfigured(provider: VoiceProviderId): boolean {
    const settings = this.runtime(provider);
    return Boolean(provider === "volcengine" ? settings.volcengineApiKey : settings.deepgramApiKey);
  }
}
