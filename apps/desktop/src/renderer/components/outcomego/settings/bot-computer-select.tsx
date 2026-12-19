import type {
  EnterpriseComputerImageUpdateItem,
  ExecutionEnvironmentView,
} from "@outcomego/contracts";
import { useEffect, useState } from "react";
import { isEnterpriseSpace } from "../../../client/auth";
import { api } from "../../../client/outcomego-api";
import { useI18n } from "../../../lib/i18n";
import { requestErrorMessage } from "../../../lib/request-errors";
import { getEnterpriseImageUpgradeUiState } from "./cloud-computers";
import { settingsInput, settingsPrimaryButton, settingsSecondaryButton } from "./ui";

export function BotComputerSetting({
  assignedComputerId,
  onChange,
}: {
  assignedComputerId: string | null | undefined;
  onChange: (computerId: string | null) => Promise<void>;
}) {
  const { t } = useI18n();
  const enterprise = isEnterpriseSpace();
  const [computers, setComputers] = useState<ExecutionEnvironmentView[]>([]);
  const [imageUpdates, setImageUpdates] = useState<EnterpriseComputerImageUpdateItem[]>([]);
  const [saving, setSaving] = useState(false);
  const [upgradingId, setUpgradingId] = useState<string | null>(null);
  const [confirmItem, setConfirmItem] = useState<EnterpriseComputerImageUpdateItem | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void api
      .listExecutionEnvironments()
      .then((res) => {
        if (!active) return;
        setComputers(res.computers);
      })
      .catch(() => {
        if (active) setComputers([]);
      });
    if (enterprise) {
      void api
        .listEnterpriseComputerImageUpdates()
        .then((res) => {
          if (active) setImageUpdates(res.items);
        })
        .catch(() => {
          if (active) setImageUpdates([]);
        });
    }
    return () => {
      active = false;
    };
  }, [enterprise]);

  if (enterprise) {
    const bound =
      computers.find((c) => c.id === assignedComputerId) ??
      computers.find((c) => c.isDefault) ??
      computers[0];
    const imageItem =
      imageUpdates.find(
        (item) =>
          (bound && (item.computerId === bound.hubAllocationId || item.computerId === bound.id)) ||
          item.bindingId === assignedComputerId
      ) ?? imageUpdates[0];

    if (!bound && !imageItem) return null;
    const ui = imageItem ? getEnterpriseImageUpgradeUiState(imageItem, t) : null;

    const runUpgrade = async (item: EnterpriseComputerImageUpdateItem) => {
      setUpgradingId(item.bindingId);
      setError(null);
      setMessage(null);
      try {
        const res = await api.triggerEnterpriseComputerImageUpgrade(item.bindingId, {
          targetVersionId: item.targetImageVersionId ?? undefined,
        });
        setConfirmItem(null);
        if (res.upgraded) {
          setMessage(
            t("Cloud computer image updated to v{version}. Workspace files preserved.", {
              version: (res.currentImageVersion ?? item.targetImageVersion ?? "").replace(/^v/, ""),
            })
          );
        } else {
          setError(res.message || t("Could not upgrade cloud computer image"));
        }
        const refreshed = await api.listEnterpriseComputerImageUpdates().catch(() => ({ items: [] }));
        setImageUpdates(refreshed.items);
      } catch (err) {
        setError(requestErrorMessage(err, t("Could not upgrade cloud computer image")));
      } finally {
        setUpgradingId(null);
      }
    };

    return (
      <div className="grid min-w-0 gap-1.5 border-t border-border/60 pt-2">
        <div className="px-2 text-[13px] font-semibold">{t("Cloud computer")}</div>
        <div className="rounded-[9px] border border-border/60 bg-black/[0.02] px-2.5 py-2 text-[12px] dark:bg-white/[0.03]">
          <div className="font-medium">
            {ui ? ui.versionLabel : bound?.name ?? t("Managed cloud computer")}
          </div>
          {ui ? (
            <div className="mt-0.5 text-[11px] text-foreground-secondary">{ui.statusLabel}</div>
          ) : null}
          {imageItem && ui?.canSelfUpgrade ? (
            <div className="mt-2 space-y-2">
              {imageItem.releaseNotes ? (
                <p className="text-[11px] text-foreground-secondary">{imageItem.releaseNotes}</p>
              ) : null}
              {confirmItem?.bindingId === imageItem.bindingId ? (
                <div className="space-y-2 rounded-[7px] bg-sky-500/10 p-2">
                  <p className="text-[11px]">
                    {t("During upgrade, active tasks on this cloud computer will drain briefly. Your workspace files and browser login state will be preserved automatically.")}
                  </p>
                  <div className="flex gap-1.5">
                    <button
                      className={settingsPrimaryButton}
                      disabled={upgradingId === imageItem.bindingId}
                      onClick={() => void runUpgrade(imageItem)}
                      type="button"
                    >
                      {upgradingId === imageItem.bindingId ? t("Updating…") : t("Update now")}
                    </button>
                    <button
                      className={settingsSecondaryButton}
                      onClick={() => setConfirmItem(null)}
                      type="button"
                    >
                      {t("Cancel")}
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  className={settingsSecondaryButton}
                  onClick={() => setConfirmItem(imageItem)}
                  type="button"
                >
                  {t("Update cloud computer image")}
                </button>
              )}
            </div>
          ) : null}
          {message ? (
            <p className="mt-1.5 text-[11px] text-emerald-700 dark:text-emerald-300">{message}</p>
          ) : null}
          {error ? (
            <p className="mt-1.5 text-[11px] text-destructive" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      </div>
    );
  }

  const defaultComputer = computers.find((c) => c.isDefault) ?? computers[0];
  const selected = assignedComputerId
    ? computers.find((c) => c.id === assignedComputerId) ?? null
    : null;
  const boundOffline =
    selected !== null &&
    (selected.lifecycleState !== "ready" ||
      selected.status === "degraded" ||
      selected.status === "unavailable");

  return (
    <div className="grid min-w-0 gap-1.5 border-t border-border/60 pt-2">
      <div className="px-2 text-[13px] font-semibold">{t("Cloud computer")}</div>
      <select
        aria-label={t("Bot cloud computer")}
        className={`${settingsInput} w-full`}
        disabled={saving}
        onChange={async (event) => {
          const next = event.target.value.trim() || null;
          setSaving(true);
          setError(null);
          try {
            await onChange(next);
          } catch (err) {
            setError(requestErrorMessage(err, t("Could not update cloud computer binding")));
          } finally {
            setSaving(false);
          }
        }}
        value={assignedComputerId ?? ""}
      >
        <option value="">
          {defaultComputer
            ? t("Follow default cloud computer ({name})", { name: defaultComputer.name })
            : t("Follow default cloud computer")}
        </option>
        {computers.map((computer) => {
          const online = computer.lifecycleState === "ready" && computer.status === "ready";
          return (
            <option key={computer.id} value={computer.id}>
              {computer.name} ({online ? t("Online") : t("Offline")})
            </option>
          );
        })}
      </select>
      {boundOffline && selected ? (
        <p className="px-1 text-[11px] text-amber-700 dark:text-amber-300" role="status">
          {t("Bound cloud computer {name} is offline. Tasks will not fall back silently to another computer.", {
            name: selected.name,
          })}
        </p>
      ) : null}
      {error ? (
        <p className="px-1 text-[11px] text-destructive" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
