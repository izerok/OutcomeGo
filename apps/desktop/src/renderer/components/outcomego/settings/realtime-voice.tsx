import {
  DEFAULT_VOICE_INTERACTION,
  VOICE_DEFAULT_END_SILENCE_MS,
  VOICE_END_SILENCE_PRESETS,
  VOICE_MAX_END_SILENCE_MS,
  VOICE_MIN_END_SILENCE_MS,
  type VoiceCheckResultView,
  type VoiceCompatibleTtsFormat,
  type VoiceDataLocation,
  type VoiceInputMode,
  type VoiceInteractionSettings,
  type VoiceLocalModelActionInput,
  type VoiceLocalModelsView,
  type VoiceLocalModelView,
  type VoiceModelRetention,
  type VoiceProviderId,
  type VoiceRouteKind,
  type VoiceRoutingInput,
  type VoiceSettingsInput,
  type VoiceSettingsView,
  type VoiceVadMode,
} from "@outcomego/contracts/voice";
import { clientErrorMessage } from "@outcomego/product-core/redaction";
import {
  AlertTriangle,
  AudioLines,
  CheckCircle2,
  Download,
  HardDrive,
  Mic,
  Play,
  RefreshCw,
  ShieldAlert,
  Square,
  Volume2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SpaceKind } from "@outcomego/contracts/space-access";
import { isEnterpriseSpace } from "../../../client/auth";
import { api } from "../../../client/outcomego-api";
import { useI18n } from "../../../lib/i18n";
import { assessMicrophoneCapability } from "../../../lib/live-voice-audio";
import {
  readVoiceInputModePreference,
  subscribeVoiceInputModePreference,
  writeVoiceInputModePreference,
} from "../../../lib/live-voice-transport";
import { Select, SelectItem, SelectTrigger, SelectValue } from "../../ui/select";
import { LoadingOrb } from "../../ui/loading-orb";
import {
  InteractiveSwitch,
  SectionLabel,
  SettingsGroup,
  SettingsIntro,
  SettingsRow,
  settingsInput,
  settingsPrimaryButton,
  settingsSecondaryButton,
  settingsSelect,
} from "./ui";
import { SettingsSelectContent } from "./select-content";
import {
  DEEPGRAM_VOICES,
  MANAGED_KOKORO_VOICES,
  ProviderVoiceSelect,
  VolcengineVoiceSelect,
} from "./volcengine-voice-select";

const DEFAULT_VOLCENGINE_BASE_URL = "https://openspeech.bytedance.com";
const DEFAULT_DEEPGRAM_BASE_URL = "https://api.deepgram.com";
const DEFAULT_MANAGED_STT_MODEL = "sensevoice-small-int8";
const DEFAULT_MANAGED_TTS_MODEL = "kokoro-multi-lang-v1_1";
const DEFAULT_MANAGED_TTS_VOICE = "zf_001";

const MANAGED_STT_MODEL_OPTIONS = [
  { id: "sensevoice-small-int8", label: "SenseVoice Small (INT8)" },
  { id: "whisper-large-v3-turbo-int8", label: "Whisper Large v3 Turbo (INT8)" },
] as const;

const MANAGED_TTS_MODEL_OPTIONS = [
  { id: "kokoro-multi-lang-v1_1", label: "Kokoro Multi-Lang v1.1" },
] as const;

const VALID_MANAGED_VOICE_IDS = new Set(MANAGED_KOKORO_VOICES.map((voice) => voice.id));

/** Display-only mirror of the server's per-provider defaults, shown as placeholders for blank fields. */
const speechDefaults: Record<
  VoiceProviderId,
  { sttModel: string; ttsModel: string; voice: string; language: string }
> = {
  volcengine: {
    sttModel: "bigmodel",
    ttsModel: "",
    voice: "zh_female_vv_uranus_bigtts",
    language: "zh-CN",
  },
  deepgram: {
    sttModel: "nova-3",
    ttsModel: "aura-2-thalia-en",
    voice: "aura-2-thalia-en",
    language: "en-US",
  },
};

const providerLabel: Record<VoiceProviderId, string> = {
  volcengine: "Volcengine",
  deepgram: "Deepgram",
};

export interface VoiceSettingsUiCapabilities {
  isEnterprise: boolean;
  isLegacyServer: boolean;
  showModelControls: boolean;
  showProviderAndCredentials: boolean;
  showNarrationModel: boolean;
  showRouting: boolean;
  showInteraction: boolean;
  showChecksAndPreview: boolean;
  showLocalModels: boolean;
  showEnterpriseNotice: boolean;
}

/**
 * Pure visibility policy for the Realtime Voice settings screen.
 * Enterprise workspaces hide all model/provider/endpoint/key/voice/preview/local-model/narration controls.
 * Legacy servers (without `capabilities`) hide all 002.2 sections and fall back to legacy PUT payloads.
 */
export function getVoiceSettingsUiCapabilities(
  view: VoiceSettingsView,
  spaceKind?: SpaceKind
): VoiceSettingsUiCapabilities {
  const isEnterprise = view.workspaceScope === "enterprise" || spaceKind === "enterprise";
  const hasCapabilities = Boolean(view.capabilities);
  if (isEnterprise) {
    return {
      isEnterprise: true,
      isLegacyServer: !hasCapabilities,
      showModelControls: false,
      showProviderAndCredentials: false,
      showNarrationModel: false,
      showRouting: false,
      showInteraction: false,
      showChecksAndPreview: false,
      showLocalModels: false,
      showEnterpriseNotice: true,
    };
  }
  return {
    isEnterprise: false,
    isLegacyServer: !hasCapabilities,
    showModelControls: true,
    showProviderAndCredentials: true,
    showNarrationModel: true,
    showRouting: hasCapabilities,
    showInteraction: hasCapabilities,
    showChecksAndPreview: hasCapabilities,
    showLocalModels: Boolean(view.capabilities?.managedModels),
    showEnterpriseNotice: false,
  };
}

export interface VoiceSettingsDraft {
  enabled: boolean;
  defaultProvider: VoiceProviderId;
  volcengineApiKey: string;
  volcengineBaseUrl: string;
  volcengineSttUrl: string;
  volcengineTtsUrl: string;
  volcengineSttResourceId: string;
  volcengineTtsResourceId: string;
  deepgramApiKey: string;
  deepgramBaseUrl: string;
  sttModel: string;
  ttsModel: string;
  voice: string;
  language: string;
  narrationModel: string;
  // 002.2 independent routing
  localOnly: boolean;
  retention: VoiceModelRetention;
  sttKind: VoiceRouteKind;
  sttBaseUrl: string;
  sttStageModel: string;
  sttStageLanguage: string;
  sttCompatibleApiKey: string;
  ttsKind: VoiceRouteKind;
  ttsBaseUrl: string;
  ttsStageModel: string;
  ttsStageVoice: string;
  ttsStageLanguage: string;
  ttsStageFormat: VoiceCompatibleTtsFormat;
  ttsCompatibleApiKey: string;
  // 002.2 interaction
  endSilenceMs: string;
  vad: VoiceVadMode;
  allowInterrupt: boolean;
  recoverNoise: boolean;
}

export interface VoiceKeyRemovalFlags {
  removeVolcengineKey: boolean;
  removeDeepgramKey: boolean;
  removeSttCompatibleKey: boolean;
  removeTtsCompatibleKey: boolean;
}

export function draftFromVoiceSettingsView(view: VoiceSettingsView): VoiceSettingsDraft {
  const routing = view.routing;
  const interaction = view.interaction ?? DEFAULT_VOICE_INTERACTION;
  const fallbackKind: VoiceRouteKind = view.defaultProvider;

  return {
    enabled: view.enabled,
    defaultProvider: view.defaultProvider,
    volcengineApiKey: "",
    volcengineBaseUrl: view.providers.volcengine.baseUrl ?? DEFAULT_VOLCENGINE_BASE_URL,
    volcengineSttUrl: view.providers.volcengine.sttUrl ?? "",
    volcengineTtsUrl: view.providers.volcengine.ttsUrl ?? "",
    volcengineSttResourceId: view.providers.volcengine.sttResourceId ?? "",
    volcengineTtsResourceId: view.providers.volcengine.ttsResourceId ?? "",
    deepgramApiKey: "",
    deepgramBaseUrl: view.providers.deepgram.baseUrl ?? DEFAULT_DEEPGRAM_BASE_URL,
    sttModel: view.sttModel,
    ttsModel: view.ttsModel,
    voice: view.voice,
    language: view.language,
    narrationModel: view.narrationModel,
    localOnly: routing?.localOnly ?? false,
    retention: routing?.retention ?? "balanced",
    sttKind: routing?.stt.kind ?? fallbackKind,
    sttBaseUrl: routing?.stt.baseUrl ?? "",
    sttStageModel: routing?.stt.model ?? view.sttModel,
    sttStageLanguage: routing?.stt.language ?? view.language,
    sttCompatibleApiKey: "",
    ttsKind: routing?.tts.kind ?? fallbackKind,
    ttsBaseUrl: routing?.tts.baseUrl ?? "",
    ttsStageModel: routing?.tts.model ?? view.ttsModel,
    ttsStageVoice: routing?.tts.voice ?? view.voice,
    ttsStageLanguage: routing?.tts.language ?? view.language,
    ttsStageFormat: routing?.tts.format ?? "pcm",
    ttsCompatibleApiKey: "",
    endSilenceMs: String(interaction.endSilenceMs),
    vad: interaction.vad,
    allowInterrupt: interaction.allowInterrupt,
    recoverNoise: interaction.recoverNoise,
  };
}

export function buildVoiceSettingsPayload(
  saved: VoiceSettingsView,
  draft: VoiceSettingsDraft,
  removals: VoiceKeyRemovalFlags
): VoiceSettingsInput {
  const legacyMode = !saved.capabilities;
  const defaultProvider: VoiceProviderId = legacyMode
    ? draft.defaultProvider
    : draft.sttKind === "deepgram" || draft.ttsKind === "deepgram"
      ? "deepgram"
      : draft.sttKind === "volcengine" || draft.ttsKind === "volcengine"
        ? "volcengine"
        : saved.defaultProvider;

  const basePayload: VoiceSettingsInput = {
    enabled: draft.enabled,
    defaultProvider,
    volcengineBaseUrl: draft.volcengineBaseUrl.trim() || DEFAULT_VOLCENGINE_BASE_URL,
    volcengineSttUrl: draft.volcengineSttUrl.trim(),
    volcengineTtsUrl: draft.volcengineTtsUrl.trim(),
    volcengineSttResourceId: draft.volcengineSttResourceId.trim(),
    volcengineTtsResourceId: draft.volcengineTtsResourceId.trim(),
    deepgramBaseUrl: draft.deepgramBaseUrl.trim() || DEFAULT_DEEPGRAM_BASE_URL,
    sttModel: legacyMode ? draft.sttModel.trim() : saved.sttModel,
    ttsModel: legacyMode ? draft.ttsModel.trim() : saved.ttsModel,
    voice: legacyMode ? draft.voice.trim() : saved.voice,
    language: legacyMode ? draft.language.trim() : saved.language,
    narrationModel: draft.narrationModel.trim(),
    ...(removals.removeVolcengineKey
      ? { volcengineApiKey: null }
      : draft.volcengineApiKey.trim()
        ? { volcengineApiKey: draft.volcengineApiKey.trim() }
        : {}),
    ...(removals.removeDeepgramKey
      ? { deepgramApiKey: null }
      : draft.deepgramApiKey.trim()
        ? { deepgramApiKey: draft.deepgramApiKey.trim() }
        : {}),
  };

  if (legacyMode) {
    return basePayload;
  }

  const parsedEndSilence = Number(draft.endSilenceMs.trim());
  const interaction: VoiceInteractionSettings = {
    endSilenceMs: Number.isFinite(parsedEndSilence)
      ? Math.round(parsedEndSilence)
      : VOICE_DEFAULT_END_SILENCE_MS,
    vad: draft.vad,
    allowInterrupt: draft.allowInterrupt,
    recoverNoise: draft.recoverNoise,
  };

  const sttKind: VoiceRouteKind = draft.localOnly ? "managed" : draft.sttKind;
  const ttsKind: VoiceRouteKind = draft.localOnly ? "managed" : draft.ttsKind;

  const sttRoute: VoiceRoutingInput["stt"] =
    sttKind === "compatible"
      ? {
          kind: "compatible",
          baseUrl: draft.sttBaseUrl.trim(),
          model: draft.sttStageModel.trim(),
          language: draft.sttStageLanguage.trim(),
          ...(removals.removeSttCompatibleKey
            ? { apiKey: null }
            : draft.sttCompatibleApiKey.trim()
              ? { apiKey: draft.sttCompatibleApiKey.trim() }
              : {}),
        }
      : sttKind === "managed"
        ? {
            kind: "managed",
            model: draft.sttStageModel.trim() || DEFAULT_MANAGED_STT_MODEL,
            language: draft.sttStageLanguage.trim() || "zh",
          }
        : {
            kind: sttKind,
            model: draft.sttStageModel.trim(),
            language: draft.sttStageLanguage.trim(),
          };

  const ttsRoute: VoiceRoutingInput["tts"] =
    ttsKind === "compatible"
      ? {
          kind: "compatible",
          baseUrl: draft.ttsBaseUrl.trim(),
          model: draft.ttsStageModel.trim(),
          voice: draft.ttsStageVoice.trim(),
          language: draft.ttsStageLanguage.trim(),
          format: draft.ttsStageFormat,
          ...(removals.removeTtsCompatibleKey
            ? { apiKey: null }
            : draft.ttsCompatibleApiKey.trim()
              ? { apiKey: draft.ttsCompatibleApiKey.trim() }
              : {}),
        }
      : ttsKind === "managed"
        ? {
            kind: "managed",
            model: draft.ttsStageModel.trim() || DEFAULT_MANAGED_TTS_MODEL,
            voice: draft.ttsStageVoice.trim() || DEFAULT_MANAGED_TTS_VOICE,
            language: draft.ttsStageLanguage.trim() || "zh-CN",
          }
        : {
            kind: ttsKind,
            model: draft.ttsStageModel.trim(),
            voice: draft.ttsStageVoice.trim(),
            language: draft.ttsStageLanguage.trim(),
          };

  return {
    ...basePayload,
    interaction,
    routing: {
      localOnly: draft.localOnly,
      retention: draft.retention,
      stt: sttRoute,
      tts: ttsRoute,
    },
  };
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  }
  return `${Math.max(1, Math.round(bytes / (1024 * 1024)))} MB`;
}

export default function RealtimeVoiceSettings() {
  const { t } = useI18n();
  const [saved, setSaved] = useState<VoiceSettingsView | null>(null);
  const [draft, setDraft] = useState<VoiceSettingsDraft | null>(null);
  const [removeVolcengineKey, setRemoveVolcengineKey] = useState(false);
  const [removeDeepgramKey, setRemoveDeepgramKey] = useState(false);
  const [removeSttCompatibleKey, setRemoveSttCompatibleKey] = useState(false);
  const [removeTtsCompatibleKey, setRemoveTtsCompatibleKey] = useState(false);
  const [busy, setBusy] = useState<"load" | "save" | null>("load");
  const [message, setMessage] = useState("");
  const [error, setError] = useState(false);

  // Stage connectivity tests & TTS preview
  const [sttCheck, setSttCheck] = useState<VoiceCheckResultView | null>(null);
  const [ttsCheck, setTtsCheck] = useState<VoiceCheckResultView | null>(null);
  const [checkingStage, setCheckingStage] = useState<"stt" | "tts" | "preview" | null>(null);
  const [previewPlaying, setPreviewPlaying] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const previewAudioRef = useRef<HTMLAudioElement | null>(null);
  const previewUrlRef = useRef<string | null>(null);

  // Managed local models
  const [modelsView, setModelsView] = useState<VoiceLocalModelsView | null>(null);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelActionBusy, setModelActionBusy] = useState<string | null>(null);
  const [modelActionError, setModelActionError] = useState("");

  // Device-local input mode preference & microphone permission diagnostics
  const [inputModePref, setInputModePref] = useState<VoiceInputMode>(() =>
    readVoiceInputModePreference()
  );
  const [micPermission, setMicPermission] = useState<"granted" | "denied" | "prompt" | "unknown">(
    "unknown"
  );
  const micCapability = useMemo(() => assessMicrophoneCapability(), []);

  const stopPreview = useCallback(() => {
    if (previewAudioRef.current) {
      previewAudioRef.current.pause();
      previewAudioRef.current.src = "";
      previewAudioRef.current = null;
    }
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    setPreviewPlaying(false);
  }, []);

  useEffect(() => () => stopPreview(), [stopPreview]);

  useEffect(() => {
    return subscribeVoiceInputModePreference(() => {
      setInputModePref(readVoiceInputModePreference());
    });
  }, []);

  useEffect(() => {
    if (!micCapability.canCapture) return;
    let active = true;
    const permissions = typeof navigator !== "undefined" ? navigator.permissions : undefined;
    if (!permissions?.query) return;
    permissions
      .query({ name: "microphone" as PermissionName })
      .then((status) => {
        if (!active) return;
        const sync = () => {
          if (!active) return;
          if (status.state === "granted" || status.state === "denied" || status.state === "prompt") {
            setMicPermission(status.state);
          }
        };
        sync();
        status.onchange = sync;
      })
      .catch(() => {
        /* Safari and some WebViews reject microphone permission queries. */
      });
    return () => {
      active = false;
    };
  }, [micCapability.canCapture]);

  const loadModels = useCallback(async (silent = false) => {
    if (!silent) setModelsLoading(true);
    try {
      const next = await api.voice.listModels();
      setModelsView(next);
      setModelActionError("");
    } catch (cause) {
      if (!silent) {
        setModelActionError(clientErrorMessage(cause, t("Could not load local voice models.")));
      }
    } finally {
      if (!silent) setModelsLoading(false);
    }
  }, [t]);

  const load = useCallback(async () => {
    setBusy("load");
    setError(false);
    setMessage("");
    try {
      const value = await api.voice.settings();
      setSaved(value);
      setDraft(draftFromVoiceSettingsView(value));
      setSttCheck(null);
      setTtsCheck(null);
      setPreviewError("");
      if (!isEnterpriseSpace() && value.workspaceScope !== "enterprise" && value.capabilities?.managedModels) {
        void loadModels();
      }
    } catch (cause) {
      setError(true);
      setMessage(clientErrorMessage(cause, t("Could not load realtime voice settings.")));
    } finally {
      setBusy(null);
    }
  }, [loadModels, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const hasActiveModelTransition = useMemo(
    () =>
      Boolean(
        modelsView?.models.some(
          (model) =>
            model.diskStatus === "downloading" ||
            model.diskStatus === "verifying" ||
            model.memoryStatus === "loading"
        )
      ),
    [modelsView]
  );

  useEffect(() => {
    if (!hasActiveModelTransition) return undefined;
    const timer = window.setInterval(() => {
      void loadModels(true);
    }, 2000);
    return () => window.clearInterval(timer);
  }, [hasActiveModelTransition, loadModels]);

  if (!draft || !saved) {
    return (
      <SettingsGroup>
        <div
          className="flex min-h-[72px] items-center gap-2 py-4 text-[13px] text-foreground-secondary"
          role={error ? "alert" : "status"}
        >
          {busy ? (
            <>
              <LoadingOrb aria-hidden size={16} /> {t("Loading realtime voice settings…")}
            </>
          ) : (
            <>
              <span className="flex-1">{message}</span>
              <button className={settingsSecondaryButton} onClick={() => void load()} type="button">
                {t("Try again")}
              </button>
            </>
          )}
        </div>
      </SettingsGroup>
    );
  }

  const ui = getVoiceSettingsUiCapabilities(saved, isEnterpriseSpace() ? "enterprise" : "personal");
  const initialDraft = draftFromVoiceSettingsView(saved);

  const set = <K extends keyof VoiceSettingsDraft>(key: K, value: VoiceSettingsDraft[K]) => {
    setDraft((current) => (current ? { ...current, [key]: value } : current));
    setMessage("");
    setSttCheck(null);
    setTtsCheck(null);
    setPreviewError("");
    stopPreview();
  };

  const setLocalOnly = (enabled: boolean) => {
    setDraft((current) => {
      if (!current) return current;
      if (!enabled) return { ...current, localOnly: false };
      return {
        ...current,
        localOnly: true,
        sttKind: "managed",
        sttStageModel:
          current.sttKind === "managed" && current.sttStageModel
            ? current.sttStageModel
            : DEFAULT_MANAGED_STT_MODEL,
        sttStageLanguage: current.sttStageLanguage || "zh",
        ttsKind: "managed",
        ttsStageModel:
          current.ttsKind === "managed" && current.ttsStageModel
            ? current.ttsStageModel
            : DEFAULT_MANAGED_TTS_MODEL,
        ttsStageVoice:
          current.ttsKind === "managed" && VALID_MANAGED_VOICE_IDS.has(current.ttsStageVoice)
            ? current.ttsStageVoice
            : DEFAULT_MANAGED_TTS_VOICE,
        ttsStageLanguage: current.ttsStageLanguage || "zh-CN",
      };
    });
    setMessage("");
    setSttCheck(null);
    setTtsCheck(null);
    setPreviewError("");
    stopPreview();
  };

  const setSttKind = (nextKind: VoiceRouteKind) => {
    setDraft((current) => {
      if (!current) return current;
      return {
        ...current,
        sttKind: nextKind,
        sttStageModel:
          nextKind === "managed"
            ? DEFAULT_MANAGED_STT_MODEL
            : nextKind === current.sttKind
              ? current.sttStageModel
              : "",
        sttCompatibleApiKey: "",
      };
    });
    setRemoveSttCompatibleKey(false);
    setMessage("");
    setSttCheck(null);
  };

  const setTtsKind = (nextKind: VoiceRouteKind) => {
    setDraft((current) => {
      if (!current) return current;
      return {
        ...current,
        ttsKind: nextKind,
        ttsStageModel:
          nextKind === "managed"
            ? DEFAULT_MANAGED_TTS_MODEL
            : nextKind === current.ttsKind
              ? current.ttsStageModel
              : "",
        ttsStageVoice:
          nextKind === "managed"
            ? DEFAULT_MANAGED_TTS_VOICE
            : nextKind === current.ttsKind
              ? current.ttsStageVoice
              : "",
        ttsCompatibleApiKey: "",
      };
    });
    setRemoveTtsCompatibleKey(false);
    setMessage("");
    setTtsCheck(null);
    setPreviewError("");
    stopPreview();
  };

  const parsedEndSilence = Number(draft.endSilenceMs.trim());
  const endSilenceInvalid =
    ui.showInteraction &&
    (!Number.isInteger(parsedEndSilence) ||
      parsedEndSilence < VOICE_MIN_END_SILENCE_MS ||
      parsedEndSilence > VOICE_MAX_END_SILENCE_MS);

  const changed = ui.isLegacyServer
    ? draft.enabled !== initialDraft.enabled ||
      draft.defaultProvider !== initialDraft.defaultProvider ||
      draft.volcengineBaseUrl !== initialDraft.volcengineBaseUrl ||
      draft.volcengineSttUrl !== initialDraft.volcengineSttUrl ||
      draft.volcengineTtsUrl !== initialDraft.volcengineTtsUrl ||
      draft.volcengineSttResourceId !== initialDraft.volcengineSttResourceId ||
      draft.volcengineTtsResourceId !== initialDraft.volcengineTtsResourceId ||
      draft.deepgramBaseUrl !== initialDraft.deepgramBaseUrl ||
      draft.sttModel !== initialDraft.sttModel ||
      draft.ttsModel !== initialDraft.ttsModel ||
      draft.voice !== initialDraft.voice ||
      draft.language !== initialDraft.language ||
      draft.narrationModel !== initialDraft.narrationModel ||
      Boolean(draft.volcengineApiKey.trim()) ||
      Boolean(draft.deepgramApiKey.trim()) ||
      removeVolcengineKey ||
      removeDeepgramKey
    : draft.enabled !== initialDraft.enabled ||
      draft.volcengineBaseUrl !== initialDraft.volcengineBaseUrl ||
      draft.volcengineSttUrl !== initialDraft.volcengineSttUrl ||
      draft.volcengineTtsUrl !== initialDraft.volcengineTtsUrl ||
      draft.volcengineSttResourceId !== initialDraft.volcengineSttResourceId ||
      draft.volcengineTtsResourceId !== initialDraft.volcengineTtsResourceId ||
      draft.deepgramBaseUrl !== initialDraft.deepgramBaseUrl ||
      draft.narrationModel !== initialDraft.narrationModel ||
      draft.localOnly !== initialDraft.localOnly ||
      draft.retention !== initialDraft.retention ||
      draft.sttKind !== initialDraft.sttKind ||
      draft.sttBaseUrl !== initialDraft.sttBaseUrl ||
      draft.sttStageModel !== initialDraft.sttStageModel ||
      draft.sttStageLanguage !== initialDraft.sttStageLanguage ||
      draft.ttsKind !== initialDraft.ttsKind ||
      draft.ttsBaseUrl !== initialDraft.ttsBaseUrl ||
      draft.ttsStageModel !== initialDraft.ttsStageModel ||
      draft.ttsStageVoice !== initialDraft.ttsStageVoice ||
      draft.ttsStageLanguage !== initialDraft.ttsStageLanguage ||
      draft.ttsStageFormat !== initialDraft.ttsStageFormat ||
      draft.endSilenceMs !== initialDraft.endSilenceMs ||
      draft.vad !== initialDraft.vad ||
      draft.allowInterrupt !== initialDraft.allowInterrupt ||
      draft.recoverNoise !== initialDraft.recoverNoise ||
      Boolean(draft.volcengineApiKey.trim()) ||
      Boolean(draft.deepgramApiKey.trim()) ||
      Boolean(draft.sttCompatibleApiKey.trim()) ||
      Boolean(draft.ttsCompatibleApiKey.trim()) ||
      removeVolcengineKey ||
      removeDeepgramKey ||
      removeSttCompatibleKey ||
      removeTtsCompatibleKey;

  const save = async () => {
    if (endSilenceInvalid) {
      setError(true);
      setMessage(
        t("End silence threshold must be an integer between {min} and {max} ms.", {
          min: VOICE_MIN_END_SILENCE_MS,
          max: VOICE_MAX_END_SILENCE_MS,
        })
      );
      return;
    }
    setBusy("save");
    setError(false);
    setMessage("");
    try {
      const input = buildVoiceSettingsPayload(saved, draft, {
        removeVolcengineKey,
        removeDeepgramKey,
        removeSttCompatibleKey,
        removeTtsCompatibleKey,
      });
      const value = await api.voice.saveSettings(input);
      setSaved(value);
      setDraft(draftFromVoiceSettingsView(value));
      setRemoveVolcengineKey(false);
      setRemoveDeepgramKey(false);
      setRemoveSttCompatibleKey(false);
      setRemoveTtsCompatibleKey(false);
      setSttCheck(null);
      setTtsCheck(null);
      setPreviewError("");
      setMessage(
        value.enabled ? t("Realtime voice settings saved.") : t("Realtime voice is disabled.")
      );
    } catch (cause) {
      // Preserve draft inputs intact on failed save so the user can correct and retry.
      setError(true);
      setMessage(clientErrorMessage(cause, t("Could not save realtime voice settings.")));
    } finally {
      setBusy(null);
    }
  };

  const runStageCheck = async (stage: "stt" | "tts") => {
    setCheckingStage(stage);
    if (stage === "stt") setSttCheck(null);
    else {
      setTtsCheck(null);
      setPreviewError("");
    }
    try {
      const result = await api.voice.check({ stage });
      if (stage === "stt") setSttCheck(result);
      else setTtsCheck(result);
    } catch (cause) {
      const failed: VoiceCheckResultView = {
        stage,
        ok: false,
        latencyMs: 0,
        code: "request_failed",
        message: clientErrorMessage(cause, t("Voice service test failed.")),
      };
      if (stage === "stt") setSttCheck(failed);
      else setTtsCheck(failed);
    } finally {
      setCheckingStage(null);
    }
  };

  const runTtsPreview = async () => {
    if (previewPlaying) {
      stopPreview();
      return;
    }
    setCheckingStage("preview");
    setPreviewError("");
    try {
      const blob = await api.voice.previewTts();
      stopPreview();
      const url = URL.createObjectURL(blob);
      previewUrlRef.current = url;
      const element = new Audio(url);
      previewAudioRef.current = element;
      element.onended = () => stopPreview();
      element.onerror = () => {
        stopPreview();
        setPreviewError(t("Could not play the synthesized preview audio."));
      };
      setPreviewPlaying(true);
      await element.play();
    } catch (cause) {
      stopPreview();
      setPreviewError(clientErrorMessage(cause, t("Voice preview failed.")));
    } finally {
      setCheckingStage(null);
    }
  };

  const triggerModelAction = async (
    modelId: string,
    action: VoiceLocalModelActionInput["action"]
  ) => {
    setModelActionBusy(`${modelId}:${action}`);
    setModelActionError("");
    try {
      await api.voice.modelAction({ modelId, action });
      await loadModels(true);
    } catch (cause) {
      setModelActionError(clientErrorMessage(cause, t("Could not update local voice model.")));
    } finally {
      setModelActionBusy(null);
    }
  };

  const routeKindLabel = (kind: VoiceRouteKind): string => {
    switch (kind) {
      case "volcengine":
        return "Volcengine";
      case "deepgram":
        return "Deepgram";
      case "compatible":
        return t("Compatible endpoint");
      case "managed":
        return t("Managed local model");
    }
  };

  const dataLocationLabel = (location: VoiceDataLocation): string => {
    switch (location) {
      case "local_managed":
        return t("Local managed service (on this server)");
      case "custom_compatible":
        return t("Custom compatible endpoint");
      case "cloud":
        return t("Cloud voice provider");
    }
  };

  const diskStatusLabel = (status: VoiceLocalModelView["diskStatus"]): string => {
    switch (status) {
      case "not_installed":
        return t("Not installed");
      case "downloading":
        return t("Downloading");
      case "verifying":
        return t("Verifying");
      case "installed":
        return t("Installed");
      case "failed":
        return t("Download failed");
    }
  };

  const memoryStatusLabel = (status: VoiceLocalModelView["memoryStatus"]): string => {
    switch (status) {
      case "unloaded":
        return t("Unloaded");
      case "loading":
        return t("Loading");
      case "ready":
        return t("Loaded");
      case "failed":
        return t("Load failed");
    }
  };

  const renderMicrophoneDiagnostics = () => (
    <SettingsRow
      title={t("Microphone & browser environment")}
      description={
        micCapability.status === "insecure_context"
          ? t(
              "Browser microphone access requires HTTPS or localhost. Open this workspace over HTTPS or localhost to start voice calls. Text chat continues to work."
            )
          : micCapability.status === "unsupported"
            ? t(
                "This browser does not expose microphone capture APIs. Text chat continues to work normally."
              )
            : micPermission === "denied"
              ? t(
                  "Microphone permission is blocked. Allow microphone access in your browser site settings and system privacy settings, then reload. Text chat continues to work."
                )
              : t("Microphone capture is available in this environment.")
      }
      control={
        <span
          className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
            !micCapability.canCapture || micPermission === "denied"
              ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
              : "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
          }`}
        >
          <Mic className="size-3" />
          {micCapability.status === "insecure_context"
            ? t("Requires HTTPS")
            : micCapability.status === "unsupported"
              ? t("Unavailable")
              : micPermission === "denied"
                ? t("Permission denied")
                : micPermission === "granted"
                  ? t("Ready")
                  : t("Supported")}
        </span>
      }
    />
  );

  const renderDeviceInputModeRow = () => (
    <SettingsRow
      title={t("Default input mode (this device)")}
      description={t(
        "Stored locally on this device. Open mic detects speech automatically; Push to talk sends audio only while held."
      )}
      control={
        <Select
          value={inputModePref}
          onValueChange={(value) => {
            const next = value as VoiceInputMode;
            setInputModePref(next);
            writeVoiceInputModePreference(next);
          }}
        >
          <SelectTrigger aria-label={t("Default input mode (this device)")} className={`${settingsSelect} w-[180px]`}>
            <SelectValue />
          </SelectTrigger>
          <SettingsSelectContent>
            <SelectItem value="open">{t("Open mic")}</SelectItem>
            <SelectItem value="hold">{t("Push to talk")}</SelectItem>
          </SettingsSelectContent>
        </Select>
      }
    />
  );

  // Enterprise workspace: hide ALL model, provider, endpoint, API key, voice, preview, local model, and narration controls.
  if (ui.isEnterprise) {
    return (
      <div>
        <SettingsIntro>
          {t(
            "Voice services and models in this workspace are managed centrally by your enterprise."
          )}
        </SettingsIntro>
        <SettingsGroup>
          <SettingsRow
            title={t("Enterprise voice policy")}
            description={t(
              "Custom voice providers, endpoints, API keys, voices, local models, and narration models are disabled in enterprise workspaces."
            )}
            control={
              <span
                className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                  saved.enabled
                    ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                    : "bg-black/[0.06] text-foreground-secondary dark:bg-white/[0.1]"
                }`}
              >
                {saved.enabled ? t("Enabled") : t("Disabled")}
              </span>
            }
          />
          {renderDeviceInputModeRow()}
          {saved.interaction ? (
            <SettingsRow
              title={t("Turn pause & VAD")}
              description={t(
                "Pause threshold: {ms} ms · VAD: {vad}",
                {
                  ms: saved.interaction.endSilenceMs,
                  vad: saved.interaction.vad === "silero" ? t("Silero neural VAD") : t("Energy VAD"),
                }
              )}
            />
          ) : null}
          {renderMicrophoneDiagnostics()}
        </SettingsGroup>
      </div>
    );
  }

  const keyField = (
    provider: "volcengine" | "deepgram",
    label: string,
    savedKey: boolean,
    value: string,
    onChange: (value: string) => void,
    remove: boolean,
    toggleRemove: () => void
  ) => (
    <SettingsRow
      title={t("{label} API key", { label })}
      stackControl
      description={
        remove
          ? t("The saved key will be deleted when you save.")
          : savedKey
            ? t("Enter a new key to replace the saved key.")
            : t("The key is stored encrypted on the OutcomeGo server.")
      }
      control={
        <div className="flex w-[330px] max-w-full flex-wrap items-center gap-2">
          <input
            className={`${settingsInput} min-w-0 flex-1`}
            type={["pass", "word"].join("")}
            autoComplete="new-password"
            aria-label={t("{label} API key", { label })}
            value={value}
            placeholder={
              savedKey ? `••••${saved.providers[provider].apiKeySuffix ?? ""}` : t("API key")
            }
            onChange={(event) => {
              onChange(event.target.value);
              if (event.target.value.trim()) {
                if (provider === "volcengine") setRemoveVolcengineKey(false);
                else setRemoveDeepgramKey(false);
              }
            }}
          />
          {savedKey ? (
            <button
              className={`${settingsSecondaryButton} text-destructive`}
              onClick={toggleRemove}
              type="button"
            >
              {remove ? t("Undo deletion") : t("Delete key")}
            </button>
          ) : null}
        </div>
      }
    />
  );

  // Legacy server compatibility: hide all 002.2 sections and send only legacy PUT fields.
  if (ui.isLegacyServer) {
    return (
      <div>
        <SettingsIntro>
          {t(
            "Configure the server-side realtime conversation service. These settings are shared by macOS and Android clients."
          )}
        </SettingsIntro>
        <fieldset disabled={Boolean(busy)} className="min-w-0">
          <SettingsGroup>
            <SettingsRow
              title={t("Realtime voice")}
              description={t("Allow clients to open authenticated realtime voice sessions.")}
              control={
                <InteractiveSwitch
                  label={t("Enable realtime voice")}
                  checked={draft.enabled}
                  onChange={(value) => set("enabled", value)}
                />
              }
            />
            <SettingsRow
              title={t("Provider")}
              description={
                saved.providers[draft.defaultProvider].configured
                  ? t("{provider} is configured.", {
                      provider: providerLabel[draft.defaultProvider],
                    })
                  : t("{provider} needs a provider key.", {
                      provider: providerLabel[draft.defaultProvider],
                    })
              }
              control={
                <Select
                  value={draft.defaultProvider}
                  onValueChange={(value) => set("defaultProvider", value as VoiceProviderId)}
                >
                  <SelectTrigger
                    aria-label={t("Realtime voice provider")}
                    className={`${settingsSelect} w-[180px]`}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SettingsSelectContent>
                    {(Object.keys(providerLabel) as VoiceProviderId[]).map((provider) => (
                      <SelectItem key={provider} value={provider}>
                        {providerLabel[provider]}
                      </SelectItem>
                    ))}
                  </SettingsSelectContent>
                </Select>
              }
            />
          </SettingsGroup>

          <SettingsGroup>
            {draft.defaultProvider === "volcengine"
              ? keyField(
                  "volcengine",
                  "Volcengine",
                  saved.providers.volcengine.configured,
                  draft.volcengineApiKey,
                  (value) => set("volcengineApiKey", value),
                  removeVolcengineKey,
                  () => setRemoveVolcengineKey((value) => !value)
                )
              : keyField(
                  "deepgram",
                  "Deepgram",
                  saved.providers.deepgram.configured,
                  draft.deepgramApiKey,
                  (value) => set("deepgramApiKey", value),
                  removeDeepgramKey,
                  () => setRemoveDeepgramKey((value) => !value)
                )}
          </SettingsGroup>

          <details className="group mt-4">
            <summary className="flex cursor-pointer list-none items-center justify-between rounded-[10px] px-2 py-2 text-[12px] text-foreground-secondary outline-none hover:bg-black/[0.04] focus-visible:ring-2 focus-visible:ring-ring/40 dark:hover:bg-white/[0.06] [&::-webkit-details-marker]:hidden">
              <span>
                <span className="block text-[13px] text-foreground">{t("Advanced settings")}</span>
                <span className="block">
                  {t("Provider endpoints, resource IDs, models, and speech defaults")}
                </span>
              </span>
              <span className="text-[16px] transition-transform group-open:rotate-180">⌄</span>
            </summary>
            <div className="mt-2">
              {draft.defaultProvider === "volcengine" ? (
                <SettingsGroup>
                  {(
                    [
                      ["volcengineBaseUrl", "Base URL", DEFAULT_VOLCENGINE_BASE_URL],
                      ["volcengineSttUrl", "STT WebSocket URL", t("Optional provider-specific URL")],
                      ["volcengineTtsUrl", "TTS WebSocket URL", t("Optional provider-specific URL")],
                      ["volcengineSttResourceId", "STT resource ID", "volc.seedasr.sauc.duration"],
                      ["volcengineTtsResourceId", "TTS resource ID", "seed-tts-2.0"],
                    ] as const
                  ).map(([key, label, placeholder]) => (
                    <SettingsRow
                      key={key}
                      title={t(label)}
                      stackControl
                      control={
                        <input
                          className={`${settingsInput} w-[330px] max-w-full`}
                          aria-label={t(label)}
                          value={draft[key]}
                          placeholder={placeholder}
                          onChange={(event) => set(key, event.target.value)}
                        />
                      }
                    />
                  ))}
                </SettingsGroup>
              ) : (
                <SettingsGroup>
                  <SettingsRow
                    title={t("Base URL")}
                    stackControl
                    control={
                      <input
                        className={`${settingsInput} w-[330px] max-w-full`}
                        aria-label={t("Deepgram base URL")}
                        value={draft.deepgramBaseUrl}
                        placeholder={DEFAULT_DEEPGRAM_BASE_URL}
                        onChange={(event) => set("deepgramBaseUrl", event.target.value)}
                      />
                    }
                  />
                </SettingsGroup>
              )}
              <SettingsGroup className="mt-3">
                {(
                  [
                    ["sttModel", "STT model"],
                    ["ttsModel", "TTS model"],
                    ["voice", "TTS voice"],
                    ["language", "Language"],
                  ] as const
                ).map(([key, label]) => (
                  <SettingsRow
                    key={key}
                    title={t(label)}
                    description={t("Leave empty to use the recommended value.")}
                    stackControl
                    control={
                      key === "voice" && draft.defaultProvider === "volcengine" ? (
                        <VolcengineVoiceSelect
                          value={draft.voice}
                          defaultVoiceId={speechDefaults.volcengine.voice}
                          onChange={(value) => set("voice", value)}
                        />
                      ) : (
                        <input
                          className={`${settingsInput} w-[330px] max-w-full`}
                          aria-label={t(label)}
                          value={draft[key]}
                          placeholder={speechDefaults[draft.defaultProvider][key] || t("Automatic")}
                          onChange={(event) => set(key, event.target.value)}
                        />
                      )
                    }
                  />
                ))}
                <SettingsRow
                  title={t("Narration model")}
                  description={t(
                    "Speaks short progress updates while the agent works. Use a fast model as provider/model. Leave empty to use the bot's own model."
                  )}
                  stackControl
                  control={
                    <input
                      className={`${settingsInput} w-[330px] max-w-full`}
                      aria-label={t("Narration model")}
                      value={draft.narrationModel}
                      placeholder={t("Same as the bot")}
                      onChange={(event) => set("narrationModel", event.target.value)}
                    />
                  }
                />
              </SettingsGroup>
            </div>
          </details>
          <div className="mt-4 flex items-center justify-end gap-2 px-2">
            {message ? (
              <span
                className={`mr-auto flex items-center gap-1 text-[12px] ${error ? "text-red-600 dark:text-red-400" : "text-emerald-700 dark:text-emerald-400"}`}
              >
                {!error ? <CheckCircle2 className="size-3.5" /> : <AudioLines className="size-3.5" />}
                {message}
              </span>
            ) : null}
            <button
              className={settingsPrimaryButton}
              disabled={!changed || Boolean(busy)}
              onClick={() => void save()}
              type="button"
            >
              {busy === "save" ? <LoadingOrb aria-hidden size={14} /> : null} {t("Save settings")}
            </button>
          </div>
        </fieldset>
      </div>
    );
  }

  // Personal workspace (002.2 full experience)
  const effectiveStt = saved.effectiveRoute?.stt;
  const effectiveTts = saved.effectiveRoute?.tts;
  const savedSttCompatConfigured = Boolean(saved.routing?.stt.apiKeyConfigured);
  const savedTtsCompatConfigured = Boolean(saved.routing?.tts.apiKeyConfigured);
  const sttUsesCloud = draft.sttKind === "volcengine" || draft.sttKind === "deepgram";
  const ttsUsesCloud = draft.ttsKind === "volcengine" || draft.ttsKind === "deepgram";
  const managedTtsModelFromCatalog = modelsView?.models.find(
    (model) => model.task === "tts" && model.id === (draft.ttsStageModel || DEFAULT_MANAGED_TTS_MODEL)
  );
  const managedVoices =
    managedTtsModelFromCatalog?.voices?.filter((voice) => VALID_MANAGED_VOICE_IDS.has(voice.id))
      ?.length
      ? managedTtsModelFromCatalog.voices.filter((voice) => VALID_MANAGED_VOICE_IDS.has(voice.id))
      : MANAGED_KOKORO_VOICES;

  const renderCheckBadge = (result: VoiceCheckResultView | null) => {
    if (changed) {
      return (
        <span className="text-[11px] text-foreground-tertiary">
          {t("Save changes before testing")}
        </span>
      );
    }
    if (!result) {
      return <span className="text-[11px] text-foreground-tertiary">{t("Not tested")}</span>;
    }
    if (result.ok) {
      return (
        <span className="inline-flex items-center gap-1 text-[11px] text-emerald-700 dark:text-emerald-400">
          <CheckCircle2 className="size-3.5" />
          {t("Connected ({ms} ms)", { ms: result.latencyMs })}
        </span>
      );
    }
    return (
      <span className="inline-flex items-center gap-1 text-[11px] text-red-600 dark:text-red-400">
        <AlertTriangle className="size-3.5" />
        {result.message || result.code}
      </span>
    );
  };

  return (
    <div>
      <SettingsIntro>
        {t(
          "Configure independent speech recognition, voice synthesis, local models, and turn interaction for your personal OutcomeGo server."
        )}
      </SettingsIntro>
      <fieldset disabled={Boolean(busy)} className="min-w-0">
        {/* 1. Master enable + Local-only + Data location & privacy notice */}
        <SettingsGroup>
          <SettingsRow
            title={t("Realtime voice")}
            description={t("Allow clients to open authenticated realtime voice sessions.")}
            control={
              <InteractiveSwitch
                label={t("Enable realtime voice")}
                checked={draft.enabled}
                onChange={(value) => set("enabled", value)}
              />
            }
          />
          <SettingsRow
            title={t("Audio processing & privacy")}
            descriptionBelow
            description={
              <div className="space-y-1.5">
                <div className="flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-foreground">
                  <span>
                    {t("STT")}:{" "}
                    <strong>
                      {effectiveStt
                        ? dataLocationLabel(effectiveStt.dataLocation)
                        : routeKindLabel(draft.sttKind)}
                    </strong>
                  </span>
                  <span>
                    {t("TTS")}:{" "}
                    <strong>
                      {effectiveTts
                        ? dataLocationLabel(effectiveTts.dataLocation)
                        : routeKindLabel(draft.ttsKind)}
                    </strong>
                  </span>
                </div>
                <p className="text-[11.5px] leading-4 text-foreground-secondary">
                  {t(
                    "Audio is sent to your OutcomeGo server and routed to the providers above. Local voice does not make LLM chat, narration models, or tool calls offline—transcripts and messages still follow your normal chat and model settings."
                  )}
                </p>
              </div>
            }
          />
          <SettingsRow
            title={t("Local-only voice mode")}
            description={
              draft.localOnly
                ? t(
                    "Both STT and TTS are locked to managed local models. Saving this immediately ends any active calls using cloud or external endpoints and blocks all cloud voice requests."
                  )
                : t(
                    "Restrict all speech recognition, synthesis, testing, and narration audio to the managed local voice service."
                  )
            }
            control={
              <InteractiveSwitch
                label={t("Local-only voice mode")}
                checked={draft.localOnly}
                onChange={setLocalOnly}
              />
            }
          />
          {draft.localOnly && !saved.routing?.localOnly ? (
            <div className="border-t border-black/[0.065] py-2.5 dark:border-white/[0.07]">
              <div
                className="flex items-start gap-2 rounded-[8px] bg-amber-500/12 px-2.5 py-2 text-[12px] leading-4 text-amber-800 dark:text-amber-200"
                role="status"
              >
                <ShieldAlert className="mt-0.5 size-4 shrink-0" />
                <span>
                  {t(
                    "Enabling local-only mode will immediately disconnect active calls that rely on cloud or external compatible voice services."
                  )}
                </span>
              </div>
            </div>
          ) : null}
        </SettingsGroup>

        {/* 2. Independent STT section */}
        <SectionLabel>{t("Speech recognition (STT)")}</SectionLabel>
        <SettingsGroup>
          <SettingsRow
            title={t("STT provider")}
            description={
              draft.localOnly
                ? t("Locked to managed local models while local-only mode is on.")
                : t("Choose where user speech is transcribed to text.")
            }
            control={
              <Select
                disabled={draft.localOnly}
                value={draft.localOnly ? "managed" : draft.sttKind}
                onValueChange={(value) => setSttKind(value as VoiceRouteKind)}
              >
                <SelectTrigger aria-label={t("STT provider")} className={`${settingsSelect} w-[200px]`}>
                  <SelectValue />
                </SelectTrigger>
                <SettingsSelectContent>
                  {(["volcengine", "deepgram", "compatible", "managed"] as VoiceRouteKind[]).map(
                    (kind) => (
                      <SelectItem key={kind} value={kind}>
                        {routeKindLabel(kind)}
                      </SelectItem>
                    )
                  )}
                </SettingsSelectContent>
              </Select>
            }
          />

          {draft.sttKind === "managed" ? (
            <SettingsRow
              title={t("STT model")}
              description={t("Select a pinned model managed by the local voice service.")}
              stackControl
              control={
                <Select
                  value={draft.sttStageModel || DEFAULT_MANAGED_STT_MODEL}
                  onValueChange={(value) => set("sttStageModel", value)}
                >
                  <SelectTrigger aria-label={t("STT model")} className={`${settingsSelect} w-[330px] max-w-full`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SettingsSelectContent>
                    {MANAGED_STT_MODEL_OPTIONS.map((option) => (
                      <SelectItem key={option.id} value={option.id}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SettingsSelectContent>
                </Select>
              }
            />
          ) : (
            <>
              {draft.sttKind === "compatible" ? (
                <>
                  <SettingsRow
                    title={t("STT base URL")}
                    description={t(
                      "OpenAI-compatible endpoint base URL (for example http://asr:8000/v1). Changing the URL clears any saved key."
                    )}
                    stackControl
                    control={
                      <input
                        className={`${settingsInput} w-[330px] max-w-full`}
                        aria-label={t("STT base URL")}
                        value={draft.sttBaseUrl}
                        placeholder="http://asr:8000/v1"
                        onChange={(event) => set("sttBaseUrl", event.target.value)}
                      />
                    }
                  />
                  <SettingsRow
                    title={t("STT API key (optional)")}
                    stackControl
                    description={
                      removeSttCompatibleKey
                        ? t("The saved key will be deleted when you save.")
                        : savedSttCompatConfigured
                          ? t("Enter a new key to replace the saved key.")
                          : t("Optional bearer token stored encrypted on the OutcomeGo server.")
                    }
                    control={
                      <div className="flex w-[330px] max-w-full flex-wrap items-center gap-2">
                        <input
                          className={`${settingsInput} min-w-0 flex-1`}
                          type={["pass", "word"].join("")}
                          autoComplete="new-password"
                          aria-label={t("STT API key (optional)")}
                          value={draft.sttCompatibleApiKey}
                          placeholder={
                            savedSttCompatConfigured
                              ? `••••${saved.routing?.stt.apiKeySuffix ?? ""}`
                              : t("Optional API key")
                          }
                          onChange={(event) => {
                            set("sttCompatibleApiKey", event.target.value);
                            if (event.target.value.trim()) setRemoveSttCompatibleKey(false);
                          }}
                        />
                        {savedSttCompatConfigured ? (
                          <button
                            className={`${settingsSecondaryButton} text-destructive`}
                            onClick={() => setRemoveSttCompatibleKey((v) => !v)}
                            type="button"
                          >
                            {removeSttCompatibleKey ? t("Undo deletion") : t("Delete key")}
                          </button>
                        ) : null}
                      </div>
                    }
                  />
                </>
              ) : draft.sttKind === "volcengine" ? (
                keyField(
                  "volcengine",
                  "Volcengine",
                  saved.providers.volcengine.configured,
                  draft.volcengineApiKey,
                  (value) => set("volcengineApiKey", value),
                  removeVolcengineKey,
                  () => setRemoveVolcengineKey((value) => !value)
                )
              ) : (
                keyField(
                  "deepgram",
                  "Deepgram",
                  saved.providers.deepgram.configured,
                  draft.deepgramApiKey,
                  (value) => set("deepgramApiKey", value),
                  removeDeepgramKey,
                  () => setRemoveDeepgramKey((value) => !value)
                )
              )}
              <SettingsRow
                title={t("STT model")}
                description={
                  draft.sttKind === "compatible"
                    ? t("Required model identifier passed to /audio/transcriptions.")
                    : t("Leave empty to use the recommended value.")
                }
                stackControl
                control={
                  <input
                    className={`${settingsInput} w-[330px] max-w-full`}
                    aria-label={t("STT model")}
                    value={draft.sttStageModel}
                    placeholder={
                      draft.sttKind === "compatible"
                        ? "whisper-1"
                        : speechDefaults[draft.sttKind].sttModel || t("Automatic")
                    }
                    onChange={(event) => set("sttStageModel", event.target.value)}
                  />
                }
              />
            </>
          )}

          <SettingsRow
            title={t("STT language")}
            description={t("Language hint such as zh, zh-CN, or en-US.")}
            stackControl
            control={
              <input
                className={`${settingsInput} w-[330px] max-w-full`}
                aria-label={t("STT language")}
                value={draft.sttStageLanguage}
                placeholder={
                  sttUsesCloud
                    ? speechDefaults[draft.sttKind as VoiceProviderId].language
                    : "zh"
                }
                onChange={(event) => set("sttStageLanguage", event.target.value)}
              />
            }
          />

          <SettingsRow
            title={t("Test STT connection")}
            description={renderCheckBadge(sttCheck)}
            control={
              <button
                className={settingsSecondaryButton}
                disabled={changed || Boolean(busy) || checkingStage !== null}
                onClick={() => void runStageCheck("stt")}
                type="button"
              >
                {checkingStage === "stt" ? <LoadingOrb aria-hidden size={13} /> : null}
                {t("Test STT")}
              </button>
            }
          />
        </SettingsGroup>

        {/* 3. Independent TTS section */}
        <SectionLabel>{t("Speech synthesis (TTS)")}</SectionLabel>
        <SettingsGroup>
          <SettingsRow
            title={t("TTS provider")}
            description={
              draft.localOnly
                ? t("Locked to managed local models while local-only mode is on.")
                : t("Choose how assistant replies are synthesized to speech.")
            }
            control={
              <Select
                disabled={draft.localOnly}
                value={draft.localOnly ? "managed" : draft.ttsKind}
                onValueChange={(value) => setTtsKind(value as VoiceRouteKind)}
              >
                <SelectTrigger aria-label={t("TTS provider")} className={`${settingsSelect} w-[200px]`}>
                  <SelectValue />
                </SelectTrigger>
                <SettingsSelectContent>
                  {(["volcengine", "deepgram", "compatible", "managed"] as VoiceRouteKind[]).map(
                    (kind) => (
                      <SelectItem key={kind} value={kind}>
                        {routeKindLabel(kind)}
                      </SelectItem>
                    )
                  )}
                </SettingsSelectContent>
              </Select>
            }
          />

          {draft.ttsKind === "managed" ? (
            <SettingsRow
              title={t("TTS model")}
              description={t("Select a pinned speech synthesis model managed locally.")}
              stackControl
              control={
                <Select
                  value={draft.ttsStageModel || DEFAULT_MANAGED_TTS_MODEL}
                  onValueChange={(value) => set("ttsStageModel", value)}
                >
                  <SelectTrigger aria-label={t("TTS model")} className={`${settingsSelect} w-[330px] max-w-full`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SettingsSelectContent>
                    {MANAGED_TTS_MODEL_OPTIONS.map((option) => (
                      <SelectItem key={option.id} value={option.id}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SettingsSelectContent>
                </Select>
              }
            />
          ) : (
            <>
              {draft.ttsKind === "compatible" ? (
                <>
                  <SettingsRow
                    title={t("TTS base URL")}
                    description={t(
                      "OpenAI-compatible endpoint base URL (for example http://tts:8000/v1). Changing the URL clears any saved key."
                    )}
                    stackControl
                    control={
                      <input
                        className={`${settingsInput} w-[330px] max-w-full`}
                        aria-label={t("TTS base URL")}
                        value={draft.ttsBaseUrl}
                        placeholder="http://tts:8000/v1"
                        onChange={(event) => set("ttsBaseUrl", event.target.value)}
                      />
                    }
                  />
                  <SettingsRow
                    title={t("TTS API key (optional)")}
                    stackControl
                    description={
                      removeTtsCompatibleKey
                        ? t("The saved key will be deleted when you save.")
                        : savedTtsCompatConfigured
                          ? t("Enter a new key to replace the saved key.")
                          : t("Optional bearer token stored encrypted on the OutcomeGo server.")
                    }
                    control={
                      <div className="flex w-[330px] max-w-full flex-wrap items-center gap-2">
                        <input
                          className={`${settingsInput} min-w-0 flex-1`}
                          type={["pass", "word"].join("")}
                          autoComplete="new-password"
                          aria-label={t("TTS API key (optional)")}
                          value={draft.ttsCompatibleApiKey}
                          placeholder={
                            savedTtsCompatConfigured
                              ? `••••${saved.routing?.tts.apiKeySuffix ?? ""}`
                              : t("Optional API key")
                          }
                          onChange={(event) => {
                            set("ttsCompatibleApiKey", event.target.value);
                            if (event.target.value.trim()) setRemoveTtsCompatibleKey(false);
                          }}
                        />
                        {savedTtsCompatConfigured ? (
                          <button
                            className={`${settingsSecondaryButton} text-destructive`}
                            onClick={() => setRemoveTtsCompatibleKey((v) => !v)}
                            type="button"
                          >
                            {removeTtsCompatibleKey ? t("Undo deletion") : t("Delete key")}
                          </button>
                        ) : null}
                      </div>
                    }
                  />
                  <SettingsRow
                    title={t("Response audio format")}
                    description={t("Raw 24 kHz PCM is lowest latency; WAV supports automatic resampling.")}
                    control={
                      <Select
                        value={draft.ttsStageFormat}
                        onValueChange={(value) =>
                          set("ttsStageFormat", value as VoiceCompatibleTtsFormat)
                        }
                      >
                        <SelectTrigger aria-label={t("Response audio format")} className={`${settingsSelect} w-[140px]`}>
                          <SelectValue />
                        </SelectTrigger>
                        <SettingsSelectContent>
                          <SelectItem value="pcm">PCM (24 kHz)</SelectItem>
                          <SelectItem value="wav">WAV</SelectItem>
                        </SettingsSelectContent>
                      </Select>
                    }
                  />
                </>
              ) : draft.ttsKind === "volcengine" && draft.sttKind !== "volcengine" ? (
                keyField(
                  "volcengine",
                  "Volcengine",
                  saved.providers.volcengine.configured,
                  draft.volcengineApiKey,
                  (value) => set("volcengineApiKey", value),
                  removeVolcengineKey,
                  () => setRemoveVolcengineKey((value) => !value)
                )
              ) : draft.ttsKind === "deepgram" && draft.sttKind !== "deepgram" ? (
                keyField(
                  "deepgram",
                  "Deepgram",
                  saved.providers.deepgram.configured,
                  draft.deepgramApiKey,
                  (value) => set("deepgramApiKey", value),
                  removeDeepgramKey,
                  () => setRemoveDeepgramKey((value) => !value)
                )
              ) : null}
              <SettingsRow
                title={t("TTS model")}
                description={
                  draft.ttsKind === "compatible"
                    ? t("Required model identifier passed to /audio/speech.")
                    : t("Leave empty to use the recommended value.")
                }
                stackControl
                control={
                  <input
                    className={`${settingsInput} w-[330px] max-w-full`}
                    aria-label={t("TTS model")}
                    value={draft.ttsStageModel}
                    placeholder={
                      draft.ttsKind === "compatible"
                        ? "kokoro"
                        : speechDefaults[draft.ttsKind].ttsModel || t("Automatic")
                    }
                    onChange={(event) => set("ttsStageModel", event.target.value)}
                  />
                }
              />
            </>
          )}

          <SettingsRow
            title={t("Default voice")}
            description={t("Used when a bot does not specify a compatible voice.")}
            stackControl
            control={
              draft.ttsKind === "volcengine" ? (
                <VolcengineVoiceSelect
                  value={draft.ttsStageVoice}
                  defaultVoiceId={speechDefaults.volcengine.voice}
                  onChange={(value) => set("ttsStageVoice", value)}
                />
              ) : draft.ttsKind === "deepgram" ? (
                <ProviderVoiceSelect
                  value={draft.ttsStageVoice}
                  defaultVoiceId={speechDefaults.deepgram.voice}
                  voices={DEEPGRAM_VOICES}
                  onChange={(value) => set("ttsStageVoice", value)}
                />
              ) : draft.ttsKind === "managed" ? (
                <ProviderVoiceSelect
                  allowAutomatic={false}
                  value={draft.ttsStageVoice || DEFAULT_MANAGED_TTS_VOICE}
                  defaultVoiceId={DEFAULT_MANAGED_TTS_VOICE}
                  voices={managedVoices}
                  onChange={(value) => set("ttsStageVoice", value)}
                />
              ) : (
                <input
                  className={`${settingsInput} w-[330px] max-w-full`}
                  aria-label={t("Default voice")}
                  value={draft.ttsStageVoice}
                  placeholder="default"
                  onChange={(event) => set("ttsStageVoice", event.target.value)}
                />
              )
            }
          />

          <SettingsRow
            title={t("TTS language")}
            description={t("Language hint used for synthesis and preview samples.")}
            stackControl
            control={
              <input
                className={`${settingsInput} w-[330px] max-w-full`}
                aria-label={t("TTS language")}
                value={draft.ttsStageLanguage}
                placeholder={
                  ttsUsesCloud
                    ? speechDefaults[draft.ttsKind as VoiceProviderId].language
                    : "zh-CN"
                }
                onChange={(event) => set("ttsStageLanguage", event.target.value)}
              />
            }
          />

          <SettingsRow
            title={t("Test TTS & preview voice")}
            description={
              <div className="space-y-1">
                <div>{renderCheckBadge(ttsCheck)}</div>
                {previewError ? (
                  <div className="text-[11px] text-red-600 dark:text-red-400">{previewError}</div>
                ) : null}
              </div>
            }
            control={
              <div className="flex flex-wrap items-center gap-2">
                <button
                  className={settingsSecondaryButton}
                  disabled={changed || Boolean(busy) || checkingStage !== null}
                  onClick={() => void runStageCheck("tts")}
                  type="button"
                >
                  {checkingStage === "tts" ? <LoadingOrb aria-hidden size={13} /> : null}
                  {t("Test TTS")}
                </button>
                <button
                  className={settingsSecondaryButton}
                  disabled={changed || Boolean(busy) || (checkingStage !== null && !previewPlaying)}
                  onClick={() => void runTtsPreview()}
                  type="button"
                >
                  {checkingStage === "preview" ? (
                    <LoadingOrb aria-hidden size={13} />
                  ) : previewPlaying ? (
                    <Square className="size-3" />
                  ) : (
                    <Play className="size-3" />
                  )}
                  {previewPlaying ? t("Stop preview") : t("Preview voice")}
                </button>
              </div>
            }
          />
        </SettingsGroup>

        {/* 4. Local Model Management */}
        {ui.showLocalModels ? (
          <>
            <SectionLabel>{t("Local voice models")}</SectionLabel>
            <SettingsGroup>
              <SettingsRow
                title={t("Local inference service")}
                description={
                  modelsView
                    ? modelsView.available
                      ? t("Catalog version {version} · Shared by all clients connected to this server.", {
                          version: modelsView.catalogVersion || "v1",
                        })
                      : modelsView.error ||
                        t("Optional voice-local service is not running. Other voice routes continue to work.")
                    : t("Checking optional local voice inference service…")
                }
                control={
                  <div className="flex items-center gap-2">
                    <span
                      className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                        modelsView?.health === "ready"
                          ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                          : modelsView?.health === "degraded"
                            ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                            : "bg-black/[0.06] text-foreground-secondary dark:bg-white/[0.1]"
                      }`}
                    >
                      <HardDrive className="size-3" />
                      {modelsView?.health === "ready"
                        ? t("Ready")
                        : modelsView?.health === "degraded"
                          ? t("Degraded")
                          : t("Unavailable")}
                    </span>
                    <button
                      aria-label={t("Refresh models")}
                      className={settingsSecondaryButton}
                      disabled={modelsLoading}
                      onClick={() => void loadModels()}
                      type="button"
                    >
                      <RefreshCw className={`size-3.5 ${modelsLoading ? "animate-spin" : ""}`} />
                      {t("Refresh")}
                    </button>
                  </div>
                }
              />

              <SettingsRow
                title={t("Memory retention policy")}
                description={t(
                  "Controls when loaded local models are released from memory after calls finish."
                )}
                control={
                  <Select
                    value={draft.retention}
                    onValueChange={(value) => set("retention", value as VoiceModelRetention)}
                  >
                    <SelectTrigger aria-label={t("Memory retention policy")} className={`${settingsSelect} w-[210px]`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SettingsSelectContent>
                      <SelectItem value="release">{t("Release after call")}</SelectItem>
                      <SelectItem value="balanced">{t("Release after 5 min idle")}</SelectItem>
                      <SelectItem value="resident">{t("Keep loaded in memory")}</SelectItem>
                    </SettingsSelectContent>
                  </Select>
                }
              />

              {modelActionError ? (
                <div className="border-t border-black/[0.065] py-2 text-[12px] text-red-600 dark:border-white/[0.07] dark:text-red-400">
                  {modelActionError}
                </div>
              ) : null}

              {modelsView?.models.map((model) => {
                const progress =
                  model.sizeBytes > 0
                    ? Math.min(100, Math.round((model.downloadedBytes / model.sizeBytes) * 100))
                    : 0;
                const isBusy = modelActionBusy?.startsWith(`${model.id}:`) ?? false;
                return (
                  <div
                    className="border-t border-black/[0.065] py-3 dark:border-white/[0.07]"
                    key={model.id}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[13px] font-medium text-foreground">
                            {model.name}
                          </span>
                          <span className="rounded bg-black/[0.06] px-1.5 py-0.5 text-[10px] font-semibold uppercase text-foreground-secondary dark:bg-white/[0.1]">
                            {model.task}
                          </span>
                          <span className="text-[11px] text-foreground-tertiary">
                            {formatBytes(model.sizeBytes)} · {model.languages.join(", ")}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2 text-[11px] text-foreground-secondary">
                          <span>
                            {t("Disk")}: <strong>{diskStatusLabel(model.diskStatus)}</strong>
                          </span>
                          <span>·</span>
                          <span>
                            {t("Memory")}: <strong>{memoryStatusLabel(model.memoryStatus)}</strong>
                          </span>
                          {model.activeLeases > 0 ? (
                            <>
                              <span>·</span>
                              <span>
                                {t("Active sessions: {count}", { count: model.activeLeases })}
                              </span>
                            </>
                          ) : null}
                        </div>
                        {model.diskStatus === "downloading" || model.diskStatus === "verifying" ? (
                          <div className="mt-1.5 space-y-1">
                            <div className="h-1.5 w-full max-w-[320px] overflow-hidden rounded-full bg-black/[0.08] dark:bg-white/[0.12]">
                              <div
                                className="h-full rounded-full bg-[var(--control-accent)] transition-all"
                                style={{
                                  width: `${model.diskStatus === "verifying" ? 100 : progress}%`,
                                }}
                              />
                            </div>
                            <div className="text-[11px] text-foreground-tertiary">
                              {model.diskStatus === "verifying"
                                ? t("Verifying checksum…")
                                : `${progress}% (${formatBytes(model.downloadedBytes)} / ${formatBytes(model.sizeBytes)})`}
                            </div>
                          </div>
                        ) : null}
                        {model.error ? (
                          <div className="text-[11px] text-red-600 dark:text-red-400">
                            {model.error}
                          </div>
                        ) : null}
                      </div>

                      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                        {model.diskStatus === "not_installed" ? (
                          <button
                            className={settingsSecondaryButton}
                            disabled={isBusy}
                            onClick={() => void triggerModelAction(model.id, "download")}
                            type="button"
                          >
                            <Download className="size-3.5" />
                            {t("Download")}
                          </button>
                        ) : null}
                        {model.diskStatus === "failed" ? (
                          <button
                            className={settingsSecondaryButton}
                            disabled={isBusy}
                            onClick={() => void triggerModelAction(model.id, "download")}
                            type="button"
                          >
                            <RefreshCw className="size-3.5" />
                            {t("Retry")}
                          </button>
                        ) : null}
                        {model.diskStatus === "downloading" || model.diskStatus === "verifying" ? (
                          <button
                            className={settingsSecondaryButton}
                            disabled={isBusy}
                            onClick={() => void triggerModelAction(model.id, "cancel")}
                            type="button"
                          >
                            <X className="size-3.5" />
                            {t("Cancel")}
                          </button>
                        ) : null}
                        {model.diskStatus === "installed" &&
                        (model.memoryStatus === "unloaded" || model.memoryStatus === "failed") ? (
                          <button
                            className={settingsSecondaryButton}
                            disabled={isBusy}
                            onClick={() => void triggerModelAction(model.id, "warm")}
                            type="button"
                          >
                            {t("Warm up")}
                          </button>
                        ) : null}
                        {model.diskStatus === "installed" && model.memoryStatus === "ready" ? (
                          <button
                            className={settingsSecondaryButton}
                            disabled={isBusy || model.activeLeases > 0}
                            onClick={() => void triggerModelAction(model.id, "unload")}
                            title={
                              model.activeLeases > 0
                                ? t("Model is currently in use by an active session.")
                                : undefined
                            }
                            type="button"
                          >
                            {t("Unload")}
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </div>
                );
              })}
            </SettingsGroup>
          </>
        ) : null}

        {/* 5. Voice Interaction */}
        <SectionLabel>{t("Voice interaction")}</SectionLabel>
        <SettingsGroup>
          {renderDeviceInputModeRow()}

          <SettingsRow
            title={t("Pause before sending turn")}
            description={t(
              "How long to wait in silence before ending your turn (300–5000 ms). Longer pauses let you think mid-sentence."
            )}
            descriptionBelow
            control={
              <div className="flex flex-wrap items-center gap-1.5">
                {(
                  [
                    [VOICE_END_SILENCE_PRESETS.fast, t("Fast")],
                    [VOICE_DEFAULT_END_SILENCE_MS, t("Default")],
                    [VOICE_END_SILENCE_PRESETS.natural, t("Natural")],
                    [VOICE_END_SILENCE_PRESETS.relaxed, t("Relaxed")],
                    [VOICE_END_SILENCE_PRESETS.deep, t("Deep")],
                  ] as const
                ).map(([ms, label]) => {
                  const selectedPreset = draft.endSilenceMs.trim() === String(ms);
                  return (
                    <button
                      className={`h-7 rounded-[8px] px-2 text-[11.5px] transition-colors ${
                        selectedPreset
                          ? "bg-foreground text-background"
                          : "bg-black/[0.06] text-foreground hover:bg-black/[0.1] dark:bg-white/[0.09] dark:hover:bg-white/[0.14]"
                      }`}
                      key={ms}
                      onClick={() => set("endSilenceMs", String(ms))}
                      type="button"
                    >
                      {label} ({ms})
                    </button>
                  );
                })}
                <div className="flex items-center gap-1">
                  <input
                    aria-label={t("Custom pause milliseconds")}
                    className={`${settingsInput} w-[82px] text-right tabular-nums ${
                      endSilenceInvalid ? "border-red-500" : ""
                    }`}
                    inputMode="numeric"
                    max={VOICE_MAX_END_SILENCE_MS}
                    min={VOICE_MIN_END_SILENCE_MS}
                    onChange={(event) => set("endSilenceMs", event.target.value)}
                    type="number"
                    value={draft.endSilenceMs}
                  />
                  <span className="text-[11px] text-foreground-secondary">ms</span>
                </div>
              </div>
            }
          />

          <SettingsRow
            title={t("Voice activity detection (VAD)")}
            description={t(
              "Silero neural VAD improves noise rejection on servers with the model installed and automatically falls back to energy VAD if unavailable."
            )}
            control={
              <Select
                value={draft.vad}
                onValueChange={(value) => set("vad", value as VoiceVadMode)}
              >
                <SelectTrigger aria-label={t("Voice activity detection (VAD)")} className={`${settingsSelect} w-[200px]`}>
                  <SelectValue />
                </SelectTrigger>
                <SettingsSelectContent>
                  <SelectItem value="energy">{t("Energy VAD")}</SelectItem>
                  <SelectItem value="silero">{t("Silero neural VAD")}</SelectItem>
                </SettingsSelectContent>
              </Select>
            }
          />

          <SettingsRow
            title={t("Allow voice interrupt")}
            description={t("Let your speech interrupt the assistant while it is speaking.")}
            control={
              <InteractiveSwitch
                label={t("Allow voice interrupt")}
                checked={draft.allowInterrupt}
                onChange={(value) => set("allowInterrupt", value)}
              />
            }
          />

          <SettingsRow
            title={t("Recover from false interrupts")}
            description={t(
              "Briefly pause playback on a cough or short noise and resume from the same position if no speech follows."
            )}
            control={
              <InteractiveSwitch
                label={t("Recover from false interrupts")}
                checked={draft.recoverNoise}
                disabled={!draft.allowInterrupt}
                onChange={(value) => set("recoverNoise", value)}
              />
            }
          />
        </SettingsGroup>

        {/* 6. Advanced Cloud Endpoints & Narration Model */}
        <details className="group mt-4">
          <summary className="flex cursor-pointer list-none items-center justify-between rounded-[10px] px-2 py-2 text-[12px] text-foreground-secondary outline-none hover:bg-black/[0.04] focus-visible:ring-2 focus-visible:ring-ring/40 dark:hover:bg-white/[0.06] [&::-webkit-details-marker]:hidden">
            <span>
              <span className="block text-[13px] text-foreground">{t("Advanced settings")}</span>
              <span className="block">
                {t("Narration model and cloud provider endpoint overrides")}
              </span>
            </span>
            <span className="text-[16px] transition-transform group-open:rotate-180">⌄</span>
          </summary>
          <div className="mt-2">
            <SettingsGroup>
              <SettingsRow
                title={t("Narration model")}
                description={t(
                  "Speaks short progress updates while the agent works. Use a fast model as provider/model. Leave empty to use the bot's own model."
                )}
                stackControl
                control={
                  <input
                    className={`${settingsInput} w-[330px] max-w-full`}
                    aria-label={t("Narration model")}
                    value={draft.narrationModel}
                    placeholder={t("Same as the bot")}
                    onChange={(event) => set("narrationModel", event.target.value)}
                  />
                }
              />
              {draft.sttKind === "volcengine" || draft.ttsKind === "volcengine" ? (
                <>
                  {(
                    [
                      ["volcengineBaseUrl", "Base URL", DEFAULT_VOLCENGINE_BASE_URL],
                      ["volcengineSttUrl", "STT WebSocket URL", t("Optional provider-specific URL")],
                      ["volcengineTtsUrl", "TTS WebSocket URL", t("Optional provider-specific URL")],
                      ["volcengineSttResourceId", "STT resource ID", "volc.seedasr.sauc.duration"],
                      ["volcengineTtsResourceId", "TTS resource ID", "seed-tts-2.0"],
                    ] as const
                  ).map(([key, label, placeholder]) => (
                    <SettingsRow
                      key={key}
                      title={t(label)}
                      stackControl
                      control={
                        <input
                          className={`${settingsInput} w-[330px] max-w-full`}
                          aria-label={t(label)}
                          value={draft[key]}
                          placeholder={placeholder}
                          onChange={(event) => set(key, event.target.value)}
                        />
                      }
                    />
                  ))}
                </>
              ) : null}
              {draft.sttKind === "deepgram" || draft.ttsKind === "deepgram" ? (
                <SettingsRow
                  title={t("Deepgram base URL")}
                  stackControl
                  control={
                    <input
                      className={`${settingsInput} w-[330px] max-w-full`}
                      aria-label={t("Deepgram base URL")}
                      value={draft.deepgramBaseUrl}
                      placeholder={DEFAULT_DEEPGRAM_BASE_URL}
                      onChange={(event) => set("deepgramBaseUrl", event.target.value)}
                    />
                  }
                />
              ) : null}
            </SettingsGroup>
          </div>
        </details>

        {/* 7. Status & Diagnostics */}
        <SectionLabel>{t("Status & diagnostics")}</SectionLabel>
        <SettingsGroup>
          {effectiveStt ? (
            <SettingsRow
              title={t("Effective STT route")}
              description={`${routeKindLabel(effectiveStt.kind)} · ${effectiveStt.model || t("Automatic")} · ${effectiveStt.language}${effectiveStt.reason ? ` · ${effectiveStt.reason}` : ""}`}
              control={
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                    effectiveStt.available
                      ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                      : "bg-red-500/15 text-red-700 dark:text-red-300"
                  }`}
                >
                  {effectiveStt.available ? t("Available") : t("Needs setup")}
                </span>
              }
            />
          ) : null}
          {effectiveTts ? (
            <SettingsRow
              title={t("Effective TTS route")}
              description={`${routeKindLabel(effectiveTts.kind)} · ${effectiveTts.model || t("Automatic")}${effectiveTts.voice ? ` · ${effectiveTts.voice}` : ""}${effectiveTts.reason ? ` · ${effectiveTts.reason}` : ""}`}
              control={
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                    effectiveTts.available
                      ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                      : "bg-red-500/15 text-red-700 dark:text-red-300"
                  }`}
                >
                  <Volume2 className="size-3" />
                  {effectiveTts.available ? t("Available") : t("Needs setup")}
                </span>
              }
            />
          ) : null}
          {renderMicrophoneDiagnostics()}
        </SettingsGroup>

        {/* Save Bar */}
        <div className="mt-4 flex flex-wrap items-center justify-end gap-2 px-2">
          {message ? (
            <span
              className={`mr-auto flex items-center gap-1 text-[12px] ${error ? "text-red-600 dark:text-red-400" : "text-emerald-700 dark:text-emerald-400"}`}
              role={error ? "alert" : "status"}
            >
              {!error ? <CheckCircle2 className="size-3.5" /> : <AudioLines className="size-3.5" />}
              {message}
            </span>
          ) : changed ? (
            <span className="mr-auto text-[12px] text-foreground-secondary">
              {t("Unsaved changes apply after saving.")}
            </span>
          ) : null}
          <button
            className={settingsPrimaryButton}
            disabled={!changed || Boolean(busy) || endSilenceInvalid}
            onClick={() => void save()}
            type="button"
          >
            {busy === "save" ? <LoadingOrb aria-hidden size={14} /> : null} {t("Save settings")}
          </button>
        </div>
      </fieldset>
    </div>
  );
}
