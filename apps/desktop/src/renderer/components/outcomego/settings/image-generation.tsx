import { OutcomeGoClientError } from "@outcomego/client-core";
import type {
  ImageGenerationSettingsView,
  ImageGenerationTestInput,
  ImageModelRef,
  ImageModelView,
  ImageProviderView,
} from "@outcomego/contracts/image-generation";
import { IMAGE_GENERATION_MAX_CALLS_LIMIT } from "@outcomego/contracts/image-generation-limits";
import { ChevronDown } from "lucide-react";
import { type ComponentProps, useEffect, useRef, useState } from "react";
import { isEnterpriseSpace } from "../../../client/auth";
import { api } from "../../../client/outcomego-api";
import type { ModelTestState } from "../../../hooks/use-model-setup";
import { useI18n } from "../../../lib/i18n";
import { providerName } from "../../../lib/provider-names";
import { IMAGE_TEST_DEADLINE_MS, requestErrorMessage, withDeadline } from "../../../lib/request-errors";
import { LoadingOrb } from "../../ui/loading-orb";
import { ModelTestStatus } from "../model-setup";
import {
  InteractiveSwitch, SettingsGroup, SettingsRow, settingsInput, settingsPrimaryButton, settingsRow,
  settingsSecondaryButton, settingsSelect,
} from "./ui";

type ImageSettingsClient = Pick<typeof api, "imageGenerationSettings" | "updateImageGenerationSettings" | "testImageGeneration">;

function capability(model?: ImageModelView): string {
  if (model?.editing === true) return model.textToImage === false ? "Editing only" : "Supports image editing";
  return model?.editing === false ? "Image editing unavailable" : "Image editing capability unknown";
}

function completeModel(model: ImageModelRef | null): model is ImageModelRef {
  return Boolean(model?.providerId && model.modelId);
}

function sameModel(left: ImageModelRef | null, right: ImageModelRef | null) {
  return left?.providerId === right?.providerId && left?.modelId === right?.modelId;
}

function ImageSelect(props: ComponentProps<"select">) {
  return (
    <div className="relative min-w-0">
      <select {...props} className={`${settingsSelect} w-full appearance-none border pr-6`} />
      <ChevronDown aria-hidden className="pointer-events-none absolute right-2 top-1/2 size-3.5 -translate-y-1/2 opacity-60" />
    </div>
  );
}

function ImageModelFields({ label, model, providers, preferredProviderId, onChange, disabled }: {
  label: string;
  model: ImageModelRef | null;
  providers: ImageProviderView[];
  preferredProviderId?: string;
  onChange: (model: ImageModelRef | null) => void;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const providerId = model?.providerId ??
    providers.find((entry) => entry.providerId === preferredProviderId)?.providerId ??
    providers.find((entry) => entry.models.length > 0)?.providerId ?? providers[0]?.providerId ?? "";
  const provider = providers.find((entry) => entry.providerId === providerId);
  const candidate = provider?.models.find((entry) => entry.modelId === model?.modelId);
  const description = model?.modelId ? capability(candidate)
    : provider?.models.length ? undefined
    : provider?.message === "No image models were listed. Enter a model ID manually."
      ? "No image models were listed."
      : provider?.message;
  return (
    <SettingsRow title={label} description={description} stackControl control={
      <div className="grid w-[228px] max-w-full min-w-0 gap-1.5">
        <ImageSelect
          aria-label={`${t(label)} · ${t("Provider")}`}
          disabled={disabled || !providers.length}
          value={providerId}
          onChange={(event) => {
            onChange({ providerId: event.currentTarget.value, modelId: "" });
          }}
        >
          {!providerId && <option value="">{t("Choose a provider")}</option>}
          {providerId && !provider && <option value={providerId}>{providerName(providerId)}</option>}
          {providers.map((entry) => (
            <option key={entry.providerId} value={entry.providerId}>
              {providerName(entry.providerId, entry.name)}
            </option>
          ))}
        </ImageSelect>
        <ImageSelect
          aria-label={t(label)}
          disabled={disabled || !provider?.models.length}
          value={model?.modelId ?? ""}
          onChange={(event) => {
            const modelId = event.currentTarget.value;
            onChange(modelId ? { providerId, modelId } : null);
          }}
        >
          <option value="" disabled>{t("Choose a model")}</option>
          {model?.modelId && !candidate && <option value={model.modelId}>{model.modelId}</option>}
          {provider?.models.map((entry) => (
            <option key={entry.modelId} value={entry.modelId}>{entry.name}</option>
          ))}
        </ImageSelect>
      </div>
    } />
  );
}

export function ImageGenerationSettings({ client = api, preferredProviderId, connectionRevision }: {
  client?: ImageSettingsClient;
  preferredProviderId?: string;
  connectionRevision?: string;
}) {
  const enterprise = isEnterpriseSpace();
  const { t } = useI18n();
  const [view, setView] = useState<ImageGenerationSettingsView | null>(null);
  const [model, setModel] = useState<ImageModelRef | null>(null);
  const [editModel, setEditModel] = useState<ImageModelRef | null>(null);
  const [limit, setLimit] = useState("");
  const [unsupported, setUnsupported] = useState(false);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [busy, setBusy] = useState<"save" | "test" | null>(null);
  const [test, setTest] = useState<ModelTestState>({ status: "idle" });
  const initializedClient = useRef<ImageSettingsClient>(null);

  function syncDraft(saved: ImageGenerationSettingsView) {
    setModel(saved.model);
    setEditModel(saved.editModel);
    setLimit(saved.maxCallsPerTurn === null ? "" : String(saved.maxCallsPerTurn));
  }

  useEffect(() => {
    if (enterprise) return;
    let current = true;
    setLoadError(null);
    void withDeadline((signal) => client.imageGenerationSettings(undefined, signal)).then((saved) => {
      if (!current) return;
      if (initializedClient.current !== client) {
        initializedClient.current = client;
        setView(saved);
        syncDraft(saved);
      } else {
        setView((currentView) => currentView && ({
          ...currentView, providers: saved.providers, catalogError: saved.catalogError,
        }));
      }
    }).catch((error) => {
      if (!current) return;
      if (error instanceof OutcomeGoClientError && error.status === 404) setUnsupported(true);
      else setLoadError(error);
    });
    return () => { current = false; };
  }, [client, connectionRevision, loadAttempt]);

  const maximum = limit.trim() === "" ? null : Number(limit);
  const validLimit = maximum === null || (
    /^\d+$/.test(limit.trim()) && Number.isInteger(maximum) && maximum >= 1 && maximum <= IMAGE_GENERATION_MAX_CALLS_LIMIT
  );
  const validModels = (!model || completeModel(model)) && (!editModel || completeModel(editModel));
  const changed = view && (
    !sameModel(view.model, model) || !sameModel(view.editModel, editModel) || view.maxCallsPerTurn !== maximum
  );

  const runTest = async (mode: ImageGenerationTestInput["mode"], selected: ImageModelRef) => {
    setTest({ status: "running" });
    try {
      const result = await withDeadline(
        (signal) => client.testImageGeneration({ ...selected, mode }, signal),
        IMAGE_TEST_DEADLINE_MS,
      );
      setTest(result.ok
        ? { status: "passed", latencyMs: result.durationMs }
        : { status: "failed", error: t(result.message) });
    } catch (error) {
      setTest({ status: "failed", error: requestErrorMessage(error, t("Could not test the image model.")) });
    }
  };

  const apply = async () => {
    if (!view || !changed || !validLimit || !validModels || busy) return;
    setBusy("save");
    setTest({ status: "idle" });
    try {
      const saved = await withDeadline((signal) => client.updateImageGenerationSettings({
        model, editModel: model ? editModel : null, maxCallsPerTurn: maximum,
      }, signal));
      setView((current) => ({
        ...saved, providers: current?.providers ?? view.providers,
        catalogError: current ? current.catalogError : view.catalogError,
      }));
      syncDraft(saved);
      if (saved.model && !sameModel(view.model, saved.model)) {
        await runTest("generate", saved.model);
      } else if (saved.editModel && !sameModel(view.editModel, saved.editModel)) {
        await runTest("edit", saved.editModel);
      }
    } catch (error) {
      setTest({ status: "failed", error: requestErrorMessage(error, t("Could not save image generation settings.")) });
    } finally {
      setBusy(null);
    }
  };

  const testSaved = async (mode: ImageGenerationTestInput["mode"]) => {
    const selected = mode === "generate" ? view?.model : view?.effectiveEditModel;
    if (changed || !selected || busy) return;
    setBusy("test");
    await runTest(mode, selected);
    setBusy(null);
  };

  if (enterprise || unsupported) return null;
  const selectModel = (selected: ImageModelRef | null) => {
    setModel(selected);
    if (!selected) setEditModel(null);
    setTest({ status: "idle" });
  };
  const savedProvider = view?.providers.find((entry) => entry.providerId === view.model?.providerId);
  const savedModel = savedProvider?.models.find((entry) => entry.modelId === view?.model?.modelId);
  return (
    <section className="mt-4 grid gap-2" aria-label={t("Image generation")}>
      <h2 className="px-2 text-sm font-medium">{t("Image generation")}</h2>
      {!view ? (
        loadError ? <div className="flex items-center gap-2 px-2 text-xs text-destructive" role="alert">
          {requestErrorMessage(loadError, t("Could not load image generation settings."))}
          <button className={settingsSecondaryButton} type="button" onClick={() => setLoadAttempt((attempt) => attempt + 1)}>{t("Try again")}</button>
        </div> : <p className="px-2 text-xs text-muted-foreground" role="status">{t("Loading…")}</p>
      ) : (
        <>
          {view.catalogError && (
            <div className="flex items-center gap-2 px-2 text-xs">
              <p className="text-destructive" role="alert">{t(view.catalogError)}</p>
              <button className={settingsSecondaryButton} type="button" disabled={Boolean(busy)}
                onClick={() => setLoadAttempt((attempt) => attempt + 1)}>{t("Try again")}</button>
            </div>
          )}
          {!view.catalogError && !view.providers.length && (
            <p className="px-2 text-[12px] text-foreground-secondary">{t("Connect a provider with image support above.")}</p>
          )}
          <SettingsGroup>
            <ImageModelFields label="Generation model" model={model} providers={view.providers}
              preferredProviderId={preferredProviderId} disabled={Boolean(busy)} onChange={selectModel} />
            <SettingsRow title="Edit model" description={editModel ? undefined : "Follow generation model"} control={
              <InteractiveSwitch label="Use a separate edit model" checked={editModel !== null} disabled={!completeModel(model) || Boolean(busy)}
                onChange={(checked) => { setEditModel(checked ? model : null); setTest({ status: "idle" }); }} />
            } />
            {editModel && <ImageModelFields label="Separate edit model" model={editModel} providers={view.providers}
              disabled={!completeModel(model) || Boolean(busy)}
              onChange={(selected) => { setEditModel(selected); setTest({ status: "idle" }); }} />}
            <SettingsRow title="Image calls per turn" description="Leave blank for unlimited calls. Enter a whole number from 1 to 100." control={
              <input aria-label={t("Image calls per turn")} className={`${settingsInput} w-20`} inputMode="numeric"
                aria-invalid={!validLimit} value={limit} disabled={Boolean(busy)}
                onChange={(event) => { setLimit(event.currentTarget.value); setTest({ status: "idle" }); }} />
            } />
            <div className={`${settingsRow} flex-wrap justify-between gap-x-3 gap-y-2`}>
              <div className="min-w-0 text-[12px] text-foreground-secondary">
                {test.status !== "idle" ? <ModelTestStatus test={test} />
                  : view.model ? t("In use: {provider} · {model}", {
                    provider: providerName(view.model.providerId, savedProvider?.name),
                    model: savedModel?.name ?? view.model.modelId,
                  }) : t("No image model chosen yet.")}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {model && <button className={settingsSecondaryButton} type="button" disabled={Boolean(busy)}
                  onClick={() => selectModel(null)}>{t("Clear generation model")}</button>}
                <button className={settingsSecondaryButton} type="button" disabled={Boolean(changed || busy || !view.model)}
                  onClick={() => void testSaved("generate")}>{t("Test generation")}</button>
                <button className={settingsSecondaryButton} type="button" disabled={Boolean(changed || busy || !view.effectiveEditModel)}
                  onClick={() => void testSaved("edit")}>{t("Test editing")}</button>
                <button className={settingsPrimaryButton} type="button" disabled={!changed || !validLimit || !validModels || Boolean(busy)}
                  onClick={() => void apply()}>
                  {busy === "save" && <LoadingOrb aria-hidden size={14} />}
                  {t("Apply")}
                </button>
              </div>
            </div>
          </SettingsGroup>
          <p className="px-2 text-[12px] text-foreground-secondary">
            {t("Images selected for editing are uploaded to the chosen provider.")}{" "}
            {t("Testing or applying a new image model may incur a charge.")}
          </p>
        </>
      )}
    </section>
  );
}
