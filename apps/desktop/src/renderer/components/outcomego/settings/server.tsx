import { lazy, Suspense, useEffect, useState } from "react";
import {
  ACTIVE_SPACE_CHANGED_EVENT,
  getActiveSpace,
  isEnterpriseSpace,
  updateActiveSpaceName,
} from "../../../client/auth";
import { API_BASE } from "../../../client/http";
import { useServerUpdateStatus } from "../../../hooks/use-server-update-status";
import { AdvancedComputerSettings, MachineSettings } from "./machines";
import { TailscaleSettings } from "./tailscale";
import { ServerActivity } from "./server-activity";
import { AutomationWebhookPublicUrlSettings } from "./automation-webhook-url";
import { PluginWebhookBaseUrlSettings } from "./plugin-webhook-base-url";
import {
  SectionLabel,
  SettingsGroup,
  SettingsLink,
  SettingsRow,
  settingsInput,
  settingsSecondaryButton,
} from "./ui";
import { useI18n } from "../../../lib/i18n";

const ServerLocationSettings = lazy(() => import("./server-location"));
const SavedServersSettings = lazy(() => import("./saved-servers"));

export default function ServerSettings() {
  const { t } = useI18n();
  const enterprise = isEnterpriseSpace();
  const [savedSpaceName, setSavedSpaceName] = useState(() => getActiveSpace().customName ?? "");
  const [spaceName, setSpaceName] = useState(() => getActiveSpace().customName ?? "");
  const [spaceNameSaved, setSpaceNameSaved] = useState(false);
  const { status: server, loading } = useServerUpdateStatus(window.outcomego?.versions.app ?? null);

  useEffect(() => {
    const syncSpaceName = () => {
      const current = getActiveSpace().customName ?? "";
      setSavedSpaceName(current);
      setSpaceName(current);
    };
    window.addEventListener(ACTIVE_SPACE_CHANGED_EVENT, syncSpaceName);
    return () => window.removeEventListener(ACTIVE_SPACE_CHANGED_EVENT, syncSpaceName);
  }, []);

  const saveSpaceName = () => {
    const trimmed = spaceName.trim();
    if (trimmed === savedSpaceName) return;
    const updated = updateActiveSpaceName(trimmed || null);
    const next = updated.customName ?? "";
    setSavedSpaceName(next);
    setSpaceName(next);
    setSpaceNameSaved(true);
  };

  return (
    <>
      <Suspense fallback={null}><SavedServersSettings /></Suspense>
      <Suspense fallback={null}>
        <ServerLocationSettings />
      </Suspense>
      <section aria-label={t("Connected server")} className="my-7">
        <SectionLabel>{t("Connected server")}</SectionLabel>
        <SettingsGroup>
          <SettingsRow
            title={
              loading
                ? t("Checking server…")
                : t("Server {version}", { version: server?.currentVersion ?? t("version unknown") })
            }
            description={new URL(API_BASE).host}
            control={<SettingsLink anchor="server-update">{t("View updates")}</SettingsLink>}
          />
          {!enterprise ? (
            <SettingsRow
              title={t("Space name")}
              description={
                spaceNameSaved
                  ? `${t("Saved")}. ${t("Shown in the space switcher and saved spaces list.")}`
                  : t("Shown in the space switcher and saved spaces list.")
              }
              stackControl
              control={
                <div className="flex min-w-0 items-center gap-2">
                  <input
                    aria-label={t("Space name")}
                    className={`${settingsInput} w-[184px] flex-1`}
                    maxLength={80}
                    onChange={(event) => {
                      setSpaceName(event.target.value);
                      setSpaceNameSaved(false);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") saveSpaceName();
                    }}
                    placeholder={t("Personal space")}
                    value={spaceName}
                  />
                  <button
                    className={settingsSecondaryButton}
                    disabled={spaceName.trim() === savedSpaceName}
                    onClick={saveSpaceName}
                    type="button"
                  >
                    {t("Save")}
                  </button>
                </div>
              }
            />
          ) : null}
        </SettingsGroup>
      </section>
      <ServerActivity />
      <AutomationWebhookPublicUrlSettings />
      <PluginWebhookBaseUrlSettings />
      <TailscaleSettings />
      <MachineSettings />
      <AdvancedComputerSettings />
    </>
  );
}
