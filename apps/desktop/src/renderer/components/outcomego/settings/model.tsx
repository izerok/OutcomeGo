import {
  DEFAULT_COMPACTION_THRESHOLD_PERCENT,
  MAX_COMPACTION_THRESHOLD_PERCENT,
  MIN_COMPACTION_THRESHOLD_PERCENT,
  MIN_CONTEXT_WINDOW_LIMIT,
} from "@outcomego/contracts/inference";
import { Plus, X } from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../../ui/alert-dialog";
import { SettingsSelectContent } from "./select-content";
import { isEnterpriseSpace } from "../../../client/auth";
import { useModelSetup } from "../../../hooks/use-model-setup";
import EnterpriseTokenUsageSettings from "./enterprise-token-usage";
import PersonalTokenUsageCard from "./personal-token-usage";
import { useFeatureSettings } from "../../../hooks/use-feature-settings";
import { providerName } from "../../../lib/provider-names";
import { LoadingOrb } from "../../ui/loading-orb";
import {
  Select,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "../../ui/select";
import { ModelTestStatus, SignInProgress } from "../model-setup";
import { ModelPicker } from "../setup/model-picker";
import { OpenCodeFreeTermsDialog } from "../setup/opencode-terms-dialog";
import { useI18n } from "../../../lib/i18n";
import { ProviderRowMark } from "../setup/provider-icon";
import { ModelOverrideSelect } from "./model-override-select";
import {
  SettingsGroup,
  SettingsHeading,
  SettingsRow,
  SettingsIntro,
  settingsPrimaryButton,
  settingsSecondaryButton,
  settingsSelect,
  settingsRow,
  settingsInput,
} from "./ui";

// Not a provider id (ids start with a letter or digit): picking it opens the add dialog.
const ADD_PROVIDER = "__add-provider__";
const AddProviderDialog = lazy(() =>
  import("./add-provider-dialog").then(({ AddProviderDialog: Component }) => ({
    default: Component,
  }))
);
const ImageGenerationSettings = lazy(() =>
  import("./image-generation").then(({ ImageGenerationSettings: Component }) => ({
    default: Component,
  }))
);

const selectTrigger = settingsSelect;

const CONTEXT_WINDOW_MODEL_MAX = "__model_max__";
const CONTEXT_WINDOW_CUSTOM = "__custom__";
const CONTEXT_WINDOW_PRESETS = [64_000, 128_000, 200_000, 256_000, 512_000] as const;
const COMPACTION_PERCENT_CUSTOM = "__custom__";
const COMPACTION_PERCENT_PRESETS = [60, 70, 75, 80, 85, 90, 95] as const;

const formatTokenCount = (tokens: number): string => tokens.toLocaleString("en-US");

const formatContextPresetLabel = (tokens: number): string =>
  tokens % 1_000 === 0
    ? `${tokens / 1_000}K (${formatTokenCount(tokens)})`
    : formatTokenCount(tokens);

const reasoningLabel = (value: string): string =>
  value === "off"
    ? "Off"
    : value === "xhigh"
      ? "Extra high"
      : `${value[0]?.toUpperCase()}${value.slice(1)}`;

export default function ModelSettings() {
  if (isEnterpriseSpace()) {
    return <EnterpriseTokenUsageSettings />;
  }
  return <PersonalModelSettings />;
}

function PersonalModelSettings() {
  const { t } = useI18n();
  const setup = useModelSetup();
  const features = useFeatureSettings();
  const { data, provider, busy } = setup;
  const working = Boolean(busy) || setup.test.status === "running";
  const signingIn = Boolean(setup.authSession);
  const [adding, setAdding] = useState(false);
  const [confirmingOpenCodeTerms, setConfirmingOpenCodeTerms] = useState(false);
  const [customContextMode, setCustomContextMode] = useState(false);
  const [customContextInput, setCustomContextInput] = useState("");
  const [customCompactionMode, setCustomCompactionMode] = useState(false);
  const [customCompactionInput, setCustomCompactionInput] = useState("");
  const [removing, setRemoving] = useState<{ id: string; name: string } | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const [savingOverride, setSavingOverride] = useState(false);
  const [overrideError, setOverrideError] = useState<string | null>(null);

  const availableContextPresets = CONTEXT_WINDOW_PRESETS.filter(
    (tokens) => setup.modelContextWindow <= 0 || tokens < setup.modelContextWindow
  );
  const isPresetContextValue =
    setup.contextWindowLimit !== undefined &&
    availableContextPresets.includes(
      setup.contextWindowLimit as (typeof CONTEXT_WINDOW_PRESETS)[number]
    );
  const showCustomContextInput =
    customContextMode || (setup.contextWindowLimit !== undefined && !isPresetContextValue);
  const contextSelectValue = showCustomContextInput
    ? CONTEXT_WINDOW_CUSTOM
    : setup.contextWindowLimit === undefined
      ? CONTEXT_WINDOW_MODEL_MAX
      : String(setup.contextWindowLimit);

  const isPresetCompactionValue = COMPACTION_PERCENT_PRESETS.includes(
    setup.compactionThresholdPercent as (typeof COMPACTION_PERCENT_PRESETS)[number]
  );
  const showCustomCompactionInput = customCompactionMode || !isPresetCompactionValue;
  const compactionSelectValue = showCustomCompactionInput
    ? COMPACTION_PERCENT_CUSTOM
    : String(setup.compactionThresholdPercent);

  useEffect(() => {
    if (setup.contextWindowLimit === undefined) {
      setCustomContextMode(false);
      setCustomContextInput("");
    } else if (!isPresetContextValue) {
      setCustomContextInput(String(setup.contextWindowLimit));
    }
  }, [setup.contextWindowLimit, isPresetContextValue]);

  useEffect(() => {
    if (!isPresetCompactionValue) {
      setCustomCompactionInput(String(setup.compactionThresholdPercent));
    }
  }, [setup.compactionThresholdPercent, isPresetCompactionValue]);

  const effectiveContextWindow = setup.effectiveContextWindow;
  const compactionTriggerTokens =
    effectiveContextWindow > 0 && setup.compactionPercentValid
      ? Math.min(
          effectiveContextWindow - 1,
          Math.ceil((effectiveContextWindow * setup.compactionThresholdPercent) / 100)
        )
      : 0;
  // A finished sign-in stays on screen as "Connected"; only a running one blocks adding.
  const signInRunning =
    signingIn && !["connected", "failed", "cancelled"].includes(setup.authSession?.status ?? "");

  const saveFeatureModel = async (
    patch: Parameters<typeof features.update>[0]
  ) => {
    setSavingOverride(true);
    setOverrideError(null);
    try {
      await features.update(patch);
    } catch (error) {
      setOverrideError(
        error instanceof Error && error.message
          ? error.message
          : t("Couldn't save this setting. Try again.")
      );
      throw error;
    } finally {
      setSavingOverride(false);
    }
  };

  return (
    <>
      <SettingsIntro>
        {t("Choose the AI provider and model for all bots on this server.")}
      </SettingsIntro>
      <PersonalTokenUsageCard providers={data?.providers} models={data?.models} />
      <SettingsGroup>
        <SettingsRow
          stackControl
          anchors={["inference-provider"]}
          control={
            <Select
              disabled={!data || working}
              onOpenChange={setListOpen}
              open={listOpen}
              onValueChange={(value) => {
                if (value === ADD_PROVIDER) setAdding(true);
                else void setup.selectProvider(value);
              }}
              value={setup.providerId}
            >
              <SelectTrigger aria-label={t("Provider")} className={`${selectTrigger} w-[210px]`}>
                <SelectValue placeholder={t("Choose a provider")} />
              </SelectTrigger>
              <SettingsSelectContent>
                {(data?.providers ?? []).map((candidate) => {
                  // The provider bots use now stays; any other one added by hand can go.
                  const removable =
                    candidate.custom &&
                    !(
                      data?.inference.providerId === candidate.id && Boolean(data.inference.modelId)
                    );
                  return (
                    <div className="group relative" key={candidate.id}>
                      <SelectItem value={candidate.id}>
                        <span className="flex min-w-0 items-center gap-2">
                          {/* Names line up whether or not the provider has a mark. */}
                          <span className="grid size-3.5 shrink-0 place-items-center">
                            <ProviderRowMark icon={candidate.icon} id={candidate.id} />
                          </span>
                          <span className="truncate">
                            {providerName(candidate.id, candidate.name)}
                          </span>
                          {candidate.poweredBy === "pi" ? (
                            <span className="shrink-0 rounded bg-black/[0.06] px-1 py-0.5 text-[10px] font-medium text-foreground-secondary dark:bg-white/[0.1]">
                              Pi Agent
                            </span>
                          ) : null}
                        </span>
                      </SelectItem>
                      {removable ? (
                        // A sibling of the item, not inside it: the item's content is copied into the
                        // closed trigger, and a click here must not choose the provider.
                        <button
                          aria-label={t("Remove {name}", {
                            name: providerName(candidate.id, candidate.name),
                          })}
                          className="absolute right-1.5 top-1/2 grid size-5 -translate-y-1/2 place-items-center rounded-[5px] text-foreground-secondary opacity-0 outline-none transition-opacity hover:bg-black/[0.08] hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring/40 group-hover:opacity-100 dark:hover:bg-white/[0.12]"
                          data-testid={`remove-provider-${candidate.id}`}
                          onClick={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            // Close the list first: two overlays that hide the page at once
                            // leave the Settings dialog marked hidden for screen readers.
                            setListOpen(false);
                            setRemoving({
                              id: candidate.id,
                              name: providerName(candidate.id, candidate.name),
                            });
                          }}
                          onPointerDown={(event) => event.stopPropagation()}
                          type="button"
                        >
                          <X aria-hidden className="size-3.5" />
                        </button>
                      ) : null}
                    </div>
                  );
                })}
                <SelectSeparator />
                <SelectItem value={ADD_PROVIDER}>
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="grid size-3.5 shrink-0 place-items-center">
                      <Plus aria-hidden className="size-3.5" />
                    </span>
                    <span className="truncate">{t("Add provider")}</span>
                  </span>
                </SelectItem>
              </SettingsSelectContent>
            </Select>
          }
          description={t(
            "The account your bots use to think. Sign-ins and keys stay on your server."
          )}
          title={t("Provider")}
        />
        <SettingsRow
          control={
            provider?.connected ? (
              <div className="flex items-center gap-2">
                <button
                  className={settingsSecondaryButton}
                  disabled={working || signingIn}
                  onClick={() => void setup.disconnect()}
                  type="button"
                >
                  {t("Disconnect")}
                </button>
              </div>
            ) : signingIn ? null : (
              // The sign-in or key form below replaces these while it's open.
              <div className="flex items-center gap-2">
                {(provider?.authMethods ?? []).map((method) => (
                  <button
                    className={settingsPrimaryButton}
                    disabled={working || signingIn}
                    key={method.type}
                    onClick={() => {
                      if (provider?.id === "opencode" && method.type === "api_key") {
                        setConfirmingOpenCodeTerms(true);
                      } else {
                        void setup.connect(method.type);
                      }
                    }}
                    type="button"
                  >
                    {busy === "connect" ? <LoadingOrb aria-hidden size={14} /> : null}
                    {method.type === "oauth" ? t("Sign in") : t("Add API key")}
                  </button>
                ))}
              </div>
            )
          }
          description={
            <>
              <span>
                {provider?.connected
                  ? provider.authType === "oauth"
                    ? t("Signed in with your {provider} account.", {
                        provider: providerName(provider.id, provider.name),
                      })
                    : /env/i.test(provider.authSource ?? "")
                      ? t("Using an API key from the server's environment.")
                      : t("Connected with an API key.")
                  : t("Not connected.")}
              </span>
              {provider?.poweredBy === "pi" ? (
                <span className="mt-1 block text-[11.5px] text-foreground-secondary">
                  {t("Provided by the built-in Pi Agent, not OutcomeGo.")}
                </span>
              ) : null}
            </>
          }
          title={t("Connection")}
        />
        {signingIn ? (
          <SignInProgress
            setup={setup}
            controlStyles={{
              primaryButton: settingsPrimaryButton,
              secondaryButton: settingsSecondaryButton,
              input: settingsInput,
            }}
          />
        ) : null}
        <SettingsRow
          stackControl
          anchors={["inference-model"]}
          control={
            <ModelPicker
              models={data?.models ?? []}
              value={setup.modelId}
              providerName={providerName(setup.providerId, provider?.name)}
              disabled={working || !provider?.connected || !data?.models.length}
              onChange={setup.selectModel}
              variant="settings"
            />
          }
          description={
            provider?.modelMessage ?? t("Used for every bot's work and background tasks.")
          }
          title={t("Model")}
        />
        <SettingsRow
          stackControl
          anchors={["inference-reasoning"]}
          control={
            <Select
              disabled={working || !setup.selectedModel?.reasoning}
              onValueChange={(value) =>
                setup.setReasoning(value as typeof setup.effectiveReasoning)
              }
              value={setup.effectiveReasoning}
            >
              <SelectTrigger
                aria-label={t("Reasoning effort")}
                className={`${selectTrigger} w-[130px]`}
              >
                <SelectValue />
              </SelectTrigger>
              <SettingsSelectContent>
                {(setup.reasoningLevels.length ? setup.reasoningLevels : ["off"]).map((level) => (
                  <SelectItem key={level} value={level}>
                    {t(reasoningLabel(level))}
                  </SelectItem>
                ))}
              </SettingsSelectContent>
            </Select>
          }
          description={
            setup.selectedModel?.reasoning
              ? t("Higher effort is slower but more careful.")
              : t("This model doesn't offer reasoning levels.")
          }
          title={t("Reasoning effort")}
        />
        <SettingsRow
          stackControl
          control={
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Select
                disabled={working || !setup.selectedModel}
                onValueChange={(value) => {
                  if (value === CONTEXT_WINDOW_MODEL_MAX) {
                    setCustomContextMode(false);
                    setCustomContextInput("");
                    setup.setContextWindowLimit(undefined);
                  } else if (value === CONTEXT_WINDOW_CUSTOM) {
                    const fallback =
                      setup.contextWindowLimit ??
                      (setup.modelContextWindow > 0
                        ? Math.min(256_000, setup.modelContextWindow)
                        : 128_000);
                    setCustomContextMode(true);
                    setCustomContextInput(String(fallback));
                    setup.setContextWindowLimit(fallback);
                  } else {
                    setCustomContextMode(false);
                    const nextTokens = Number(value);
                    setCustomContextInput("");
                    setup.setContextWindowLimit(nextTokens);
                  }
                }}
                value={contextSelectValue}
              >
                <SelectTrigger
                  aria-label={t("Context window limit")}
                  className={`${selectTrigger} min-w-[175px]`}
                >
                  <SelectValue />
                </SelectTrigger>
                <SettingsSelectContent>
                  <SelectItem value={CONTEXT_WINDOW_MODEL_MAX}>
                    {setup.modelContextWindow > 0
                      ? t("Model max ({tokens})", {
                          tokens: formatTokenCount(setup.modelContextWindow),
                        })
                      : t("Model default")}
                  </SelectItem>
                  {availableContextPresets.map((tokens) => (
                    <SelectItem key={tokens} value={String(tokens)}>
                      {formatContextPresetLabel(tokens)}
                    </SelectItem>
                  ))}
                  <SelectItem value={CONTEXT_WINDOW_CUSTOM}>{t("Custom")}</SelectItem>
                </SettingsSelectContent>
              </Select>
              {showCustomContextInput ? (
                <input
                  aria-label={t("Custom context window limit")}
                  className={`${settingsInput} w-[132px] text-right tabular-nums`}
                  disabled={working || !setup.selectedModel}
                  inputMode="numeric"
                  max={setup.modelContextWindow > 0 ? setup.modelContextWindow : undefined}
                  min={MIN_CONTEXT_WINDOW_LIMIT}
                  onChange={(event) => {
                    const raw = event.target.value;
                    setCustomContextInput(raw);
                    const parsed = Number(raw.trim());
                    if (raw.trim() === "") {
                      setup.setContextWindowLimit(0);
                    } else if (Number.isFinite(parsed)) {
                      setup.setContextWindowLimit(parsed);
                    }
                  }}
                  placeholder={String(
                    setup.modelContextWindow > 0
                      ? Math.min(256_000, setup.modelContextWindow)
                      : 128_000
                  )}
                  step={1_000}
                  type="number"
                  value={customContextInput}
                />
              ) : null}
            </div>
          }
          description={
            !setup.contextWindowValid ? (
              <span className="text-destructive">
                {setup.modelContextWindow > 0
                  ? t("Enter an integer between {min} and {max} tokens.", {
                      min: formatTokenCount(MIN_CONTEXT_WINDOW_LIMIT),
                      max: formatTokenCount(setup.modelContextWindow),
                    })
                  : t("Enter an integer of at least {min} tokens.", {
                      min: formatTokenCount(MIN_CONTEXT_WINDOW_LIMIT),
                    })}
              </span>
            ) : setup.modelContextWindow > 0 ? (
              t("Model supports up to {max} tokens. Lowering this caps context size and cold-start cost.", {
                max: formatTokenCount(setup.modelContextWindow),
              })
            ) : (
              t("Explicit maximum context length used before automatic compaction.")
            )
          }
          title={t("Context window limit")}
        />
        <SettingsRow
          stackControl
          control={
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Select
                disabled={working || !setup.selectedModel}
                onValueChange={(value) => {
                  if (value === COMPACTION_PERCENT_CUSTOM) {
                    setCustomCompactionMode(true);
                    setCustomCompactionInput(String(setup.compactionThresholdPercent));
                  } else {
                    setCustomCompactionMode(false);
                    const nextPercent = Number(value);
                    setCustomCompactionInput("");
                    setup.setCompactionThresholdPercent(nextPercent);
                  }
                }}
                value={compactionSelectValue}
              >
                <SelectTrigger
                  aria-label={t("Auto-compaction threshold")}
                  className={`${selectTrigger} w-[130px]`}
                >
                  <SelectValue />
                </SelectTrigger>
                <SettingsSelectContent>
                  {COMPACTION_PERCENT_PRESETS.map((percent) => (
                    <SelectItem key={percent} value={String(percent)}>
                      {percent === DEFAULT_COMPACTION_THRESHOLD_PERCENT
                        ? t("{percent}% (default)", { percent })
                        : `${percent}%`}
                    </SelectItem>
                  ))}
                  <SelectItem value={COMPACTION_PERCENT_CUSTOM}>{t("Custom")}</SelectItem>
                </SettingsSelectContent>
              </Select>
              {showCustomCompactionInput ? (
                <div className="flex items-center gap-1">
                  <input
                    aria-label={t("Custom auto-compaction percentage")}
                    className={`${settingsInput} w-[76px] text-right tabular-nums`}
                    disabled={working || !setup.selectedModel}
                    inputMode="numeric"
                    max={MAX_COMPACTION_THRESHOLD_PERCENT}
                    min={MIN_COMPACTION_THRESHOLD_PERCENT}
                    onChange={(event) => {
                      const raw = event.target.value;
                      setCustomCompactionInput(raw);
                      const parsed = Number(raw.trim());
                      if (raw.trim() === "") {
                        setup.setCompactionThresholdPercent(0);
                      } else if (Number.isFinite(parsed)) {
                        setup.setCompactionThresholdPercent(parsed);
                      }
                    }}
                    step={1}
                    type="number"
                    value={customCompactionInput}
                  />
                  <span className="text-[12px] text-foreground-secondary">%</span>
                </div>
              ) : null}
            </div>
          }
          description={
            !setup.compactionPercentValid ? (
              <span className="text-destructive">
                {t("Enter an integer percentage between {min}% and {max}%.", {
                  min: MIN_COMPACTION_THRESHOLD_PERCENT,
                  max: MAX_COMPACTION_THRESHOLD_PERCENT,
                })}
              </span>
            ) : compactionTriggerTokens > 0 ? (
              t("Automatically compacts at {percent}% of the active context limit ({trigger} / {limit} tokens).", {
                percent: setup.compactionThresholdPercent,
                trigger: formatTokenCount(compactionTriggerTokens),
                limit: formatTokenCount(effectiveContextWindow),
              })
            ) : (
              t("Percentage of the active context window limit that triggers automatic compaction.")
            )
          }
          title={t("Auto-compaction threshold")}
        />
        <div className={`${settingsRow} flex-wrap justify-between`}>
          <div className="min-w-0 text-[12px] text-foreground-secondary">
            {setup.test.status !== "idle" ? (
              <ModelTestStatus test={setup.test} />
            ) : data?.inference.modelId ? (
              t("In use: {provider} · {model}", {
                provider: providerName(
                  data.inference.providerId,
                  data.providers.find((p) => p.id === data.inference.providerId)?.name
                ),
                model:
                  data.models.find((m) => m.modelId === data.inference.modelId)?.name ??
                  data.inference.modelId,
              })
            ) : data ? (
              t("No model chosen yet. Bots can't reply until you choose one.")
            ) : (
              t("Loading…")
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {setup.test.status === "failed" &&
            provider?.connected &&
            provider.authType === "oauth" &&
            !signingIn ? (
              // A plan sign-in that expired is fixed by signing in again, not by disconnecting.
              <button
                className={settingsSecondaryButton}
                disabled={working}
                onClick={() => void setup.connect("oauth")}
                type="button"
              >
                {t("Sign in again")}
              </button>
            ) : null}
            <button
              className={settingsSecondaryButton}
              disabled={
                setup.changed ||
                !data?.inference.modelId ||
                working ||
                setup.test.status === "running"
              }
              onClick={() => void setup.runTest()}
              type="button"
            >
              {t("Test")}
            </button>
            <button
              className={settingsPrimaryButton}
              disabled={
                !setup.changed ||
                !provider?.connected ||
                !setup.selectedModel ||
                !setup.contextWindowValid ||
                !setup.compactionPercentValid ||
                working
              }
              onClick={() => void setup.apply()}
              type="button"
            >
              {busy === "save" ? <LoadingOrb aria-hidden size={14} /> : null}
              {t("Apply")}
            </button>
          </div>
        </div>
      </SettingsGroup>
      <AlertDialog onOpenChange={(open) => !open && setRemoving(null)} open={Boolean(removing)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("Remove {name}?", { name: removing?.name ?? "" })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("Its address and key are deleted from your server.")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("Cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={(event) => {
                event.preventDefault();
                const target = removing;
                if (!target) return;
                void setup.removeProvider(target.id).then((done) => done && setRemoving(null));
              }}
            >
              {t("Remove")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {adding ? (
        <AddProviderDialog
          onAdd={async (input, apiKey) => {
            const result = await setup.addProvider(input, apiKey);
            return result;
          }}
          onOpenChange={setAdding}
          open
        />
      ) : null}
      {confirmingOpenCodeTerms ? (
        <OpenCodeFreeTermsDialog
          onAccept={() => {
            setConfirmingOpenCodeTerms(false);
            void setup.connect("api_key");
          }}
          onClose={() => setConfirmingOpenCodeTerms(false)}
        />
      ) : null}
      {setup.error ? (
        <div className="mt-3 px-2 text-[12px] text-red-600 dark:text-red-400" role="alert">
          {setup.error}
          {!data ? (
            <button
              className={settingsSecondaryButton}
              disabled={working}
              onClick={() => void setup.reload()}
              type="button"
            >
              {t("Try again")}
            </button>
          ) : null}
        </div>
      ) : null}
      <SettingsHeading className="mb-3 mt-8">{t("Specialized models")}</SettingsHeading>
      <SettingsGroup>
        <SettingsRow
          stackControl
          title={t("Background utility model")}
          description={t(
            "Used for memory extraction, voice narration, and background summaries. Route these to a separate provider or API key to keep main bot traffic clean."
          )}
          control={
            <ModelOverrideSelect
              ariaLabel={t("Background utility model")}
              className="ml-auto"
              defaultLabel={t("Use global model")}
              disabled={savingOverride}
              onChange={(model) => saveFeatureModel({ utilityModel: model })}
              value={features.utilityModel ?? null}
            />
          }
        />
        <SettingsRow
          stackControl
          title={t("Default routine model")}
          description={t(
            "Default model for scheduled and event-driven routines. Individual routines can override this."
          )}
          control={
            <ModelOverrideSelect
              ariaLabel={t("Default routine model")}
              className="ml-auto"
              defaultLabel={t("Use bot or global model")}
              disabled={savingOverride}
              onChange={(model) => saveFeatureModel({ routineModel: model })}
              value={features.routineModel ?? null}
            />
          }
        />
      </SettingsGroup>
      {overrideError ? (
        <div className="mt-2 px-2 text-[12px] text-red-600 dark:text-red-400" role="alert">
          {overrideError}
        </div>
      ) : null}
      <Suspense fallback={null}>
        <ImageGenerationSettings
          preferredProviderId={data?.inference.providerId}
          connectionRevision={data?.providers.filter((candidate) => candidate.connected)
            .map((candidate) => `${candidate.id}:${candidate.authType}`).sort().join(",")}
        />
      </Suspense>
    </>
  );
}
