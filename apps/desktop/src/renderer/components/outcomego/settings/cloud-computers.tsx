import type {
  BrowserProfileMode,
  EnterpriseComputerImageUpdateItem,
  ExecutionEnvironmentView,
  PersonalComputerTestResult,
} from "@outcomego/contracts";
import { OutcomeGoClientError } from "@outcomego/client-core";
import { useCallback, useEffect, useState } from "react";
import { isEnterpriseSpace } from "../../../client/auth";
import { api } from "../../../client/outcomego-api";
import { useI18n } from "../../../lib/i18n";
import { requestErrorMessage } from "../../../lib/request-errors";
import {
  SectionLabel,
  SettingsGroup,
  SettingsIntro,
  SettingsRow,
  settingsInput,
  settingsPrimaryButton,
  settingsSecondaryButton,
} from "./ui";

export interface EnterpriseImageUpgradeUiState {
  showVersionBadge: boolean;
  versionLabel: string;
  showUpgradeBanner: boolean;
  canSelfUpgrade: boolean;
  mandatory: boolean;
  statusLabel: string;
}

/** Pure helper shared by UI and unit tests to evaluate enterprise image update controls. */
export function getEnterpriseImageUpgradeUiState(
  item: EnterpriseComputerImageUpdateItem,
  t: (key: string, values?: Record<string, string | number>) => string = (key) => key
): EnterpriseImageUpgradeUiState {
  const profileLabel = item.imageProfileName || item.computerLabel;
  const versionText = item.currentImageVersion ? `v${item.currentImageVersion.replace(/^v/, "")}` : t("Standard");
  const canSelfUpgrade =
    item.updateAvailable &&
    (item.updatePolicy === "USER_OPT_IN" || item.updatePolicy === "MANDATORY_MIN_VERSION") &&
    item.canSelfUpgrade;
  const mandatory = item.updateAvailable && item.updatePolicy === "MANDATORY_MIN_VERSION";

  let statusLabel = t("Up to date");
  if (item.upgradeStatus === "DRAINING") {
    statusLabel = t("Draining tasks…");
  } else if (item.upgradeStatus === "SWITCHING") {
    statusLabel = t("Switching image…");
  } else if (item.upgradeStatus === "ROLLED_BACK") {
    statusLabel = t("Upgrade failed and rolled back safely");
  } else if (item.upgradeStatus === "FAILED") {
    statusLabel = t("Upgrade failed");
  } else if (canSelfUpgrade && item.targetImageVersion) {
    statusLabel = t("Update available: v{version}", {
      version: item.targetImageVersion.replace(/^v/, ""),
    });
  } else if (item.updateAvailable && item.updatePolicy === "ADMIN_ONLY") {
    statusLabel = t("Managed by enterprise administrator");
  }

  return {
    showVersionBadge: true,
    versionLabel: `${profileLabel} · ${versionText}`,
    showUpgradeBanner: canSelfUpgrade,
    canSelfUpgrade,
    mandatory,
    statusLabel,
  };
}

interface ComputerFormState {
  id: string | null;
  displayName: string;
  endpointUrl: string;
  controlToken: string;
  browserProfileMode: BrowserProfileMode;
  isDefault: boolean;
  notes: string;
}

const EMPTY_FORM: ComputerFormState = {
  id: null,
  displayName: "",
  endpointUrl: "",
  controlToken: "",
  browserProfileMode: "shared",
  isDefault: false,
  notes: "",
};

interface DeleteConflictState {
  computerId: string;
  computerName: string;
  boundBots: Array<{ id: string; name: string }>;
}

const statusTone = (status: string, lifecycleState: string): string => {
  if (lifecycleState === "ready" && status === "ready") return "bg-emerald-500";
  if (lifecycleState === "provisioning" || status === "starting") return "bg-amber-500";
  return "bg-red-500";
};

export default function CloudComputersSettings() {
  const { t } = useI18n();
  const enterprise = isEnterpriseSpace();
  const [computers, setComputers] = useState<ExecutionEnvironmentView[]>([]);
  const [imageUpdates, setImageUpdates] = useState<EnterpriseComputerImageUpdateItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<ComputerFormState>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);

  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, PersonalComputerTestResult>>({});
  const [deleteConflict, setDeleteConflict] = useState<DeleteConflictState | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const [confirmUpgrade, setConfirmUpgrade] = useState<EnterpriseComputerImageUpdateItem | null>(null);
  const [upgradingId, setUpgradingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const envRes = await api.listExecutionEnvironments();
      setComputers(envRes.computers);
      if (enterprise || envRes.spaceKind === "enterprise") {
        try {
          const updatesRes = await api.listEnterpriseComputerImageUpdates();
          setImageUpdates(updatesRes.items);
        } catch {
          setImageUpdates([]);
        }
      }
    } catch (err) {
      setError(requestErrorMessage(err, t("Could not load cloud computers")));
    } finally {
      setLoading(false);
    }
  }, [enterprise, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const openAddForm = () => {
    setForm(EMPTY_FORM);
    setFormOpen(true);
    setError(null);
    setNotice(null);
  };

  const openEditForm = (computer: ExecutionEnvironmentView) => {
    setForm({
      id: computer.id,
      displayName: computer.name,
      endpointUrl: computer.endpointUrl ?? "",
      controlToken: "",
      browserProfileMode: computer.browserProfileMode,
      isDefault: computer.isDefault,
      notes: computer.notes ?? "",
    });
    setFormOpen(true);
    setError(null);
    setNotice(null);
  };

  const saveForm = async () => {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      if (form.id) {
        await api.updatePersonalComputer(form.id, {
          displayName: form.displayName.trim(),
          endpointUrl: form.endpointUrl.trim(),
          ...(form.controlToken.trim() ? { controlToken: form.controlToken.trim() } : {}),
          browserProfileMode: form.browserProfileMode,
          isDefault: form.isDefault ? true : undefined,
          notes: form.notes.trim() || null,
        });
        setNotice(t("Cloud computer updated."));
      } else {
        await api.createPersonalComputer({
          displayName: form.displayName.trim(),
          endpointUrl: form.endpointUrl.trim(),
          ...(form.controlToken.trim() ? { controlToken: form.controlToken.trim() } : {}),
          browserProfileMode: form.browserProfileMode,
          isDefault: form.isDefault,
          notes: form.notes.trim() || null,
        });
        setNotice(t("Cloud computer added."));
      }
      setFormOpen(false);
      setForm(EMPTY_FORM);
      await load();
    } catch (err) {
      setError(requestErrorMessage(err, t("Could not save cloud computer")));
    } finally {
      setSaving(false);
    }
  };

  const handleTest = async (computerId: string) => {
    setTestingId(computerId);
    setError(null);
    try {
      const result = await api.testPersonalComputer(computerId);
      setTestResults((prev) => ({ ...prev, [computerId]: result }));
      await load();
    } catch (err) {
      setError(requestErrorMessage(err, t("Could not test cloud computer connection")));
    } finally {
      setTestingId(null);
    }
  };

  const handleSetDefault = async (computerId: string) => {
    setError(null);
    setNotice(null);
    try {
      await api.updatePersonalComputer(computerId, { isDefault: true });
      setNotice(t("Default cloud computer updated."));
      await load();
    } catch (err) {
      setError(requestErrorMessage(err, t("Could not update default cloud computer")));
    }
  };

  const handleDelete = async (computer: ExecutionEnvironmentView, reassignToDefault = false) => {
    setDeletingId(computer.id);
    setError(null);
    setNotice(null);
    try {
      await api.deletePersonalComputer(computer.id, { reassignToDefault });
      setDeleteConflict(null);
      setNotice(t("Cloud computer removed."));
      await load();
    } catch (err) {
      if (
        err instanceof OutcomeGoClientError &&
        err.code === "computer_in_use" &&
        err.details &&
        typeof err.details === "object" &&
        Array.isArray((err.details as { boundBots?: unknown }).boundBots)
      ) {
        const rawBots = (err.details as { boundBots: Array<{ id: string; name: string }> }).boundBots;
        setDeleteConflict({
          computerId: computer.id,
          computerName: computer.name,
          boundBots: rawBots,
        });
      } else {
        setError(requestErrorMessage(err, t("Could not remove cloud computer")));
      }
    } finally {
      setDeletingId(null);
    }
  };

  const handleEnterpriseUpgrade = async (item: EnterpriseComputerImageUpdateItem) => {
    setUpgradingId(item.bindingId);
    setError(null);
    setNotice(null);
    setImageUpdates((prev) =>
      prev.map((row) =>
        row.bindingId === item.bindingId ? { ...row, upgradeStatus: "DRAINING" } : row
      )
    );
    try {
      const result = await api.triggerEnterpriseComputerImageUpgrade(item.bindingId, {
        targetVersionId: item.targetImageVersionId ?? undefined,
      });
      setConfirmUpgrade(null);
      if (result.upgraded) {
        setNotice(
          t("Cloud computer image updated to v{version}. Workspace files preserved.", {
            version: (result.currentImageVersion ?? item.targetImageVersion ?? "").replace(/^v/, ""),
          })
        );
      } else if (result.rolledBack) {
        setError(
          result.message ||
            t("New image failed health check and was rolled back safely with your data preserved.")
        );
      } else {
        setError(result.message || t("Could not upgrade cloud computer image"));
      }
      await load();
    } catch (err) {
      setError(requestErrorMessage(err, t("Could not upgrade cloud computer image")));
      await load();
    } finally {
      setUpgradingId(null);
    }
  };

  return (
    <>
      <SettingsIntro>
        {enterprise
          ? t("Cloud computers in enterprise space are managed by OutcomeGo Hub. View image versions and apply approved updates here.")
          : t("Manage multiple personal cloud computers, verify connectivity, switch the default computer, and bind specific bots to dedicated machines.")}
      </SettingsIntro>

      {error ? (
        <div
          className="mb-4 rounded-[9px] border border-red-500/25 bg-red-500/8 px-3 py-2 text-[12px] text-red-700 dark:text-red-300"
          role="alert"
        >
          {error}
        </div>
      ) : null}

      {notice ? (
        <div className="mb-4 rounded-[9px] border border-emerald-500/25 bg-emerald-500/8 px-3 py-2 text-[12px] text-emerald-700 dark:text-emerald-300">
          {notice}
        </div>
      ) : null}

      {!enterprise ? (
        <div className="mb-4 flex items-center justify-between gap-2">
          <SectionLabel>{t("Registered cloud computers")}</SectionLabel>
          <button
            className={settingsPrimaryButton}
            onClick={openAddForm}
            type="button"
          >
            {t("Add cloud computer")}
          </button>
        </div>
      ) : (
        <SectionLabel>{t("Enterprise cloud computers")}</SectionLabel>
      )}

      {!enterprise && formOpen ? (
        <SettingsGroup className="mb-5 p-4">
          <div className="mb-3 text-[13px] font-medium">
            {form.id ? t("Edit cloud computer") : t("Add cloud computer")}
          </div>
          <div className="grid gap-3">
            <label className="grid gap-1 text-[12px]">
              <span className="text-foreground-secondary">{t("Display name")}</span>
              <input
                className={`${settingsInput} w-full`}
                maxLength={120}
                onChange={(e) => setForm((f) => ({ ...f, displayName: e.target.value }))}
                placeholder={t("e.g. Dev workstation")}
                value={form.displayName}
              />
            </label>
            <label className="grid gap-1 text-[12px]">
              <span className="text-foreground-secondary">{t("Endpoint URL")}</span>
              <input
                className={`${settingsInput} w-full`}
                onChange={(e) => setForm((f) => ({ ...f, endpointUrl: e.target.value }))}
                placeholder="http://192.168.1.20:8790"
                value={form.endpointUrl}
              />
            </label>
            <label className="grid gap-1 text-[12px]">
              <span className="text-foreground-secondary">
                {form.id ? t("Control token (leave blank to keep existing)") : t("Control token (optional)")}
              </span>
              <input
                autoComplete="off"
                className={`${settingsInput} w-full`}
                onChange={(e) => setForm((f) => ({ ...f, controlToken: e.target.value }))}
                placeholder="••••••••"
                type="password"
                value={form.controlToken}
              />
            </label>
            <div className="grid grid-cols-2 gap-3 max-[560px]:grid-cols-1">
              <label className="grid gap-1 text-[12px]">
                <span className="text-foreground-secondary">{t("Browser profile mode")}</span>
                <select
                  className={`${settingsInput} w-full`}
                  onChange={(e) =>
                    setForm((f) => ({
                      ...f,
                      browserProfileMode: e.target.value === "isolated" ? "isolated" : "shared",
                    }))
                  }
                  value={form.browserProfileMode}
                >
                  <option value="shared">{t("Shared browser profile")}</option>
                  <option value="isolated">{t("Isolated browser profile")}</option>
                </select>
              </label>
              <label className="flex items-center gap-2 self-end pb-1.5 text-[12px]">
                <input
                  checked={form.isDefault}
                  onChange={(e) => setForm((f) => ({ ...f, isDefault: e.target.checked }))}
                  type="checkbox"
                />
                <span>{t("Set as default cloud computer")}</span>
              </label>
            </div>
            <label className="grid gap-1 text-[12px]">
              <span className="text-foreground-secondary">{t("Notes (optional)")}</span>
              <input
                className={`${settingsInput} w-full`}
                maxLength={240}
                onChange={(e) => setForm((f) => ({ ...f, notes: e.target.value }))}
                value={form.notes}
              />
            </label>
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                className={settingsSecondaryButton}
                onClick={() => {
                  setFormOpen(false);
                  setForm(EMPTY_FORM);
                }}
                type="button"
              >
                {t("Cancel")}
              </button>
              <button
                className={settingsPrimaryButton}
                disabled={saving || !form.displayName.trim() || !form.endpointUrl.trim()}
                onClick={() => void saveForm()}
                type="button"
              >
                {saving ? t("Saving…") : t("Save")}
              </button>
            </div>
          </div>
        </SettingsGroup>
      ) : null}

      {deleteConflict ? (
        <SettingsGroup className="mb-5 border-amber-500/40 bg-amber-500/8 p-4">
          <div className="text-[13px] font-medium">
            {t("Cloud computer is still bound to bots")}
          </div>
          <p className="mt-1 text-[12px] text-foreground-secondary">
            {t("The following bots currently use {name}. Confirm to switch them back to the default cloud computer before deleting:", {
              name: deleteConflict.computerName,
            })}
          </p>
          <ul className="mt-2 list-disc pl-5 text-[12px]">
            {deleteConflict.boundBots.map((bot) => (
              <li key={bot.id}>{bot.name}</li>
            ))}
          </ul>
          <div className="mt-3 flex items-center justify-end gap-2">
            <button
              className={settingsSecondaryButton}
              onClick={() => setDeleteConflict(null)}
              type="button"
            >
              {t("Cancel")}
            </button>
            <button
              className={settingsPrimaryButton}
              disabled={deletingId === deleteConflict.computerId}
              onClick={() => {
                const target = computers.find((c) => c.id === deleteConflict.computerId);
                if (target) void handleDelete(target, true);
              }}
              type="button"
            >
              {t("Rebind to default and delete")}
            </button>
          </div>
        </SettingsGroup>
      ) : null}

      <SettingsGroup>
        {loading ? (
          <SettingsRow title={t("Loading cloud computers…")} control={null} />
        ) : computers.length === 0 ? (
          <SettingsRow
            title={t("No cloud computers available")}
            description={
              enterprise
                ? t("Contact your enterprise administrator to allocate a cloud computer.")
                : t("Add a cloud computer to get started.")
            }
            control={null}
          />
        ) : (
          computers.map((computer) => {
            const testResult = testResults[computer.id];
            const descriptionParts = [
              !enterprise && computer.endpointUrl ? computer.endpointUrl : null,
              computer.browserProfileMode === "isolated"
                ? t("Isolated browser profile")
                : t("Shared browser profile"),
              t("{count} bound bots", { count: computer.boundBotCount }),
              computer.notes,
            ].filter(Boolean);

            return (
              <SettingsRow
                key={computer.id}
                stackControl
                title={
                  computer.isDefault
                    ? `${computer.name} · ${t("Default")}`
                    : computer.name
                }
                description={
                  <div className="space-y-1">
                    <div className="flex items-center gap-1.5">
                      <span
                        className={`inline-block size-2 shrink-0 rounded-full ${statusTone(
                          computer.status,
                          computer.lifecycleState
                        )}`}
                      />
                      <span>{descriptionParts.join(" · ")}</span>
                    </div>
                    {testResult ? (
                      <div
                        className={
                          testResult.healthy
                            ? "text-[11px] text-emerald-700 dark:text-emerald-300"
                            : "text-[11px] text-red-600 dark:text-red-400"
                        }
                      >
                        {testResult.healthy
                          ? t("Connected ({ms} ms)", { ms: testResult.latencyMs })
                          : testResult.error || t("Connection failed")}
                      </div>
                    ) : null}
                  </div>
                }
                control={
                  !enterprise ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        className={settingsSecondaryButton}
                        disabled={testingId === computer.id}
                        onClick={() => void handleTest(computer.id)}
                        type="button"
                      >
                        {testingId === computer.id ? t("Testing…") : t("Test connection")}
                      </button>
                      {!computer.isDefault ? (
                        <button
                          className={settingsSecondaryButton}
                          onClick={() => void handleSetDefault(computer.id)}
                          type="button"
                        >
                          {t("Set as default")}
                        </button>
                      ) : null}
                      <button
                        className={settingsSecondaryButton}
                        onClick={() => openEditForm(computer)}
                        type="button"
                      >
                        {t("Edit")}
                      </button>
                      {!computer.isDefault ? (
                        <button
                          className={settingsSecondaryButton}
                          disabled={deletingId === computer.id}
                          onClick={() => void handleDelete(computer, false)}
                          type="button"
                        >
                          {t("Delete")}
                        </button>
                      ) : null}
                    </div>
                  ) : (
                    <span className="text-[12px] text-foreground-secondary">
                      {computer.status}
                    </span>
                  )
                }
              />
            );
          })
        )}
      </SettingsGroup>

      {enterprise && imageUpdates.length > 0 ? (
        <section className="mt-7">
          <SectionLabel>{t("Cloud computer image versions")}</SectionLabel>
          <SettingsGroup>
            {imageUpdates.map((item) => {
              const ui = getEnterpriseImageUpgradeUiState(item, t);
              return (
                <SettingsRow
                  key={item.bindingId}
                  stackControl
                  title={ui.versionLabel}
                  description={
                    <div className="space-y-1">
                      <div>{ui.statusLabel}</div>
                      {item.releaseNotes && ui.showUpgradeBanner ? (
                        <div className="text-[11px] text-foreground-secondary">
                          {item.releaseNotes}
                        </div>
                      ) : null}
                    </div>
                  }
                  control={
                    ui.canSelfUpgrade ? (
                      <button
                        className={settingsPrimaryButton}
                        disabled={upgradingId === item.bindingId}
                        onClick={() => setConfirmUpgrade(item)}
                        type="button"
                      >
                        {upgradingId === item.bindingId
                          ? t("Updating…")
                          : t("Update cloud computer image")}
                      </button>
                    ) : null
                  }
                />
              );
            })}
          </SettingsGroup>
        </section>
      ) : null}

      {confirmUpgrade ? (
        <SettingsGroup className="mt-4 border-sky-500/35 bg-sky-500/8 p-4">
          <div className="text-[13px] font-medium">
            {t("Confirm cloud computer image update")}
          </div>
          <p className="mt-1 text-[12px] text-foreground-secondary">
            {t("During upgrade, active tasks on this cloud computer will drain briefly. Your workspace files and browser login state will be preserved automatically.")}
          </p>
          {confirmUpgrade.releaseNotes ? (
            <p className="mt-2 text-[12px]">{confirmUpgrade.releaseNotes}</p>
          ) : null}
          <div className="mt-3 flex items-center justify-end gap-2">
            <button
              className={settingsSecondaryButton}
              disabled={upgradingId === confirmUpgrade.bindingId}
              onClick={() => setConfirmUpgrade(null)}
              type="button"
            >
              {t("Cancel")}
            </button>
            <button
              className={settingsPrimaryButton}
              disabled={upgradingId === confirmUpgrade.bindingId}
              onClick={() => void handleEnterpriseUpgrade(confirmUpgrade)}
              type="button"
            >
              {upgradingId === confirmUpgrade.bindingId ? t("Updating…") : t("Update now")}
            </button>
          </div>
        </SettingsGroup>
      ) : null}
    </>
  );
}
