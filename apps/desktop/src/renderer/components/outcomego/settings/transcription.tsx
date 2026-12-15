import { SettingsSelectContent } from "./select-content";
import {
  defaultTranscriptionSettings,
  type TranscriptionSettings,
  type TranscriptionSettingsView,
} from "@outcomego/contracts/transcription";
import { Sparkles } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { isEnterpriseSpace } from "../../../client/auth";
import { api } from "../../../client/outcomego-api";
import { requestRuntimeRefresh } from "../../../lib/runtime-refresh";
import { useI18n } from "../../../lib/i18n";
import {
  MODEL_TEST_DEADLINE_MS,
  requestErrorMessage,
  withDeadline,
} from "../../../lib/request-errors";
import {
  HOSTED_TRANSCRIPTION_ENDPOINTS,
  HOSTED_TRANSCRIPTION_MODELS,
} from "../../../lib/transcription-providers";
import { LoadingOrb } from "../../ui/loading-orb";
import { Select, SelectItem, SelectTrigger, SelectValue } from "../../ui/select";
import { ProviderMark } from "../setup/provider-marks";
import {
  InteractiveSwitch,
  SectionLabel,
  SettingsGroup,
  SettingsRow,
  SettingsIntro,
  settingsPrimaryButton,
  settingsSecondaryButton,
  settingsInput,
  settingsSelect,
} from "./ui";
import "./transcription.css";

const inputClass = `${settingsInput} transcription-input`;

export default function VoiceNotesSettings() {
  const { t } = useI18n();
  if (isEnterpriseSpace()) {
    return (
      <div className="transcription-settings" data-enterprise-transcription-managed="">
        <SettingsIntro>
          {t(
            "Voice notes transcription is managed centrally by your enterprise administrator. Provider and API key settings are hidden in enterprise spaces."
          )}
        </SettingsIntro>
      </div>
    );
  }
  return <TranscriptionSettingsPanel />;
}

export function TranscriptionSettingsPanel() {
  const { t } = useI18n();
  const [saved, setSaved] = useState<TranscriptionSettingsView | null>(null);
  const [draft, setDraft] = useState<TranscriptionSettings>(defaultTranscriptionSettings);
  const [apiKey, setApiKey] = useState("");
  const [removeKey, setRemoveKey] = useState(false);
  const [busy, setBusy] = useState<"load" | "save" | "check" | null>("load");
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const loadVersion = useRef(0);
  const load = useCallback(async () => {
    const version = ++loadVersion.current;
    setBusy("load");
    setMessage("");
    setFailed(false);
    try {
      const value = await withDeadline(() => api.transcriptionSettings());
      if (version !== loadVersion.current) return;
      setSaved(value);
      const untouched = !value.configured && !value.baseUrl && !value.hasApiKey;
      setDraft(
        untouched
          ? {
              ...value,
              provider: "openai",
              baseUrl: HOSTED_TRANSCRIPTION_ENDPOINTS.openai ?? "",
              model: HOSTED_TRANSCRIPTION_MODELS.openai ?? "",
            }
          : value
      );
      setFailed(false);
    } catch (error) {
      if (version !== loadVersion.current) return;
      setFailed(true);
      setMessage(
        requestErrorMessage(error, t("Could not load transcription settings. Try again."))
      );
    } finally {
      if (version === loadVersion.current) setBusy(null);
    }
  }, []);
  useEffect(() => {
    void load();
    return () => {
      loadVersion.current++;
    };
  }, [load]);
  const change = <K extends keyof TranscriptionSettings>(
    key: K,
    value: TranscriptionSettings[K]
  ) => {
    setDraft((current) => ({ ...current, [key]: value }));
    setMessage("");
  };
  const sameEndpoint = saved?.provider === draft.provider && saved.baseUrl === draft.baseUrl;
  const hasSavedKey = sameEndpoint && saved?.hasApiKey && !removeKey;
  const changed =
    saved &&
    (apiKey.trim() !== "" ||
      removeKey ||
      (["enabled", "provider", "baseUrl", "model", "language"] as const).some(
        (key) => saved[key] !== draft[key]
      ));
  const save = async () => {
    if (!saved) return;
    setBusy("save");
    setMessage("");
    try {
      const key = apiKey.trim();
      const value = await withDeadline(() =>
        api.updateTranscriptionSettings({
          ...draft,
          baseUrl: draft.baseUrl.trim(),
          model: draft.model.trim(),
          language: draft.language.trim(),
          ...(removeKey ? { apiKey: null } : key ? { apiKey: key } : {}),
        })
      );
      setSaved(value);
      setDraft(value);
      setApiKey("");
      setRemoveKey(false);
      requestRuntimeRefresh();
      setFailed(false);
      setMessage(
        value.configured
          ? t("Saved. Voice notes are enabled on connected devices.")
          : t("Saved. Voice notes are disabled.")
      );
    } catch (error) {
      setFailed(true);
      setMessage(
        requestErrorMessage(error, t("Could not save transcription settings. Try again."))
      );
    } finally {
      setBusy(null);
    }
  };
  const check = async () => {
    setBusy("check");
    setMessage("");
    try {
      const result = await withDeadline(() => api.checkTranscription(), MODEL_TEST_DEADLINE_MS);
      setFailed(result.level === "fail");
      setMessage(result.detail);
    } catch (error) {
      setFailed(true);
      setMessage(requestErrorMessage(error, t("Could not check transcription. Try again.")));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="transcription-settings">
      <SettingsIntro>
        {t(
          "Turn recordings into text you can review before sending. Shared by all apps connected to this server."
        )}
      </SettingsIntro>
      {!saved ? (
        <SettingsGroup>
          <div
            className="flex min-h-[72px] items-center gap-2 py-4 text-[13px] text-foreground-secondary"
            role={failed ? "alert" : "status"}
          >
            {busy ? (
              <>
                <LoadingOrb aria-hidden size={16} /> {t("Loading voice notes…")}
              </>
            ) : (
              <>
                <span className="flex-1">{message}</span>
                <button
                  className={settingsSecondaryButton}
                  onClick={() => void load()}
                  type="button"
                >
                  {t("Try again")}
                </button>
              </>
            )}
          </div>
        </SettingsGroup>
      ) : (
        <fieldset disabled={Boolean(busy)} className="min-w-0">
          <SettingsGroup>
            <SettingsRow
              title={t("Voice notes")}
              description={t("Enable transcription for recorded messages on desktop and iPhone.")}
              control={
                <InteractiveSwitch
                  label={t("Enable voice notes")}
                  checked={draft.enabled}
                  onChange={(value) => change("enabled", value)}
                />
              }
            />
          </SettingsGroup>
          <SectionLabel>{t("Transcription service")}</SectionLabel>
          <SettingsGroup className="transcription-fields">
            <SettingsRow
              title={t("Provider")}
              stackControl
              control={
                <Select
                  value={draft.provider}
                  onValueChange={(value) => {
                    const provider = value as TranscriptionSettings["provider"];
                    setDraft((current) => ({
                      ...current,
                      provider,
                      baseUrl: HOSTED_TRANSCRIPTION_ENDPOINTS[provider] ?? "",
                      model: HOSTED_TRANSCRIPTION_MODELS[provider] ?? "",
                    }));
                    setApiKey("");
                    setRemoveKey(false);
                    setMessage("");
                  }}
                >
                  <SelectTrigger
                    aria-label={t("Transcription provider")}
                    className={`${settingsSelect} transcription-input`}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SettingsSelectContent>
                    <SelectItem value="openai">
                      <span className="flex items-center gap-2">
                        <ProviderMark id="openai" /> OpenAI
                      </span>
                    </SelectItem>
                    <SelectItem value="deepgram">
                      <span className="flex items-center gap-2">
                        <ProviderMark id="deepgram" /> Deepgram
                      </span>
                    </SelectItem>
                    <SelectItem value="openai-compatible">
                      <span className="flex items-center gap-2">
                        {/* A custom service has no brand; iPhone shows the same sparkles. */}
                        <Sparkles
                          aria-hidden
                          className="size-3.5 text-violet-500"
                          strokeWidth={1.8}
                        />
                        {t("Custom / OpenAI-compatible")}
                      </span>
                    </SelectItem>
                  </SettingsSelectContent>
                </Select>
              }
            />
            {draft.provider === "openai-compatible" ? (
              <SettingsRow
                title={t("Base URL")}
                stackControl
                description={t("An audio service reachable from your OutcomeGo server.")}
                control={
                  <input
                    className={inputClass}
                    aria-label={t("Transcription base URL")}
                    inputMode="url"
                    spellCheck={false}
                    value={draft.baseUrl}
                    placeholder="http://audio-server:8000/v1"
                    onChange={(e) => change("baseUrl", e.target.value)}
                  />
                }
              />
            ) : null}
            <SettingsRow
              title={t("Model")}
              stackControl
              control={
                <input
                  className={inputClass}
                  aria-label={t("Transcription model")}
                  spellCheck={false}
                  value={draft.model}
                  placeholder={t("Model ID")}
                  onChange={(e) => change("model", e.target.value)}
                />
              }
            />
          </SettingsGroup>
          <SectionLabel>{t("Credentials and language")}</SectionLabel>
          <SettingsGroup className="transcription-fields">
            <SettingsRow
              title={t("API key")}
              stackControl
              description={
                removeKey
                  ? t("Key will be deleted when you save.")
                  : hasSavedKey
                    ? t("Enter a new key to replace it.")
                    : saved.hasApiKey
                      ? t("Replace or delete the saved key to change endpoints.")
                      : t("Separate from chat sign-in. Keys stay on your server.")
              }
              control={
                <div className="transcription-key flex w-[270px] max-w-full flex-wrap items-center gap-2">
                  <input
                    className={`${inputClass} min-w-0 flex-1`}
                    type="password"
                    autoComplete="new-password"
                    aria-label={t("Transcription API key")}
                    value={apiKey}
                    placeholder={
                      hasSavedKey
                        ? saved.apiKeySuffix
                          ? `••••${saved.apiKeySuffix}`
                          : t("Key saved")
                        : t("API key")
                    }
                    onChange={(e) => {
                      setApiKey(e.target.value);
                      if (e.target.value.trim()) setRemoveKey(false);
                      setMessage("");
                    }}
                  />
                  {saved.hasApiKey ? (
                    <button
                      type="button"
                      className={`${settingsSecondaryButton} text-destructive`}
                      onClick={() => {
                        setRemoveKey((value) => !value);
                        setApiKey("");
                        setMessage("");
                      }}
                    >
                      {removeKey ? t("Undo deletion") : t("Delete key")}
                    </button>
                  ) : null}
                </div>
              }
            />
            <SettingsRow
              title={t("Language")}
              stackControl
              description={t("Leave blank to detect automatically, or use a code such as en.")}
              control={
                <input
                  className={inputClass}
                  aria-label={t("Transcription language")}
                  spellCheck={false}
                  value={draft.language}
                  placeholder={t("Automatic")}
                  onChange={(e) => change("language", e.target.value)}
                />
              }
            />
          </SettingsGroup>
          <div className="mt-4 flex flex-wrap items-center justify-end gap-2 px-2">
            <button
              type="button"
              className={settingsSecondaryButton}
              disabled={Boolean(busy) || Boolean(changed) || !saved.configured}
              onClick={() => void check()}
            >
              {busy === "check" ? <LoadingOrb aria-hidden size={14} /> : null}{" "}
              {t("Test connection")}
            </button>
            <button
              type="button"
              className={settingsPrimaryButton}
              disabled={Boolean(busy) || !changed}
              onClick={() => void save()}
            >
              {busy === "save" ? <LoadingOrb aria-hidden size={14} /> : null} {t("Save")}
            </button>
          </div>
          {message ? (
            <p
              role={failed ? "alert" : "status"}
              className={`mt-3 text-[12px] leading-5 ${failed ? "text-red-600 dark:text-red-400" : "text-foreground-secondary"}`}
            >
              {message}
            </p>
          ) : null}
        </fieldset>
      )}
    </div>
  );
}
