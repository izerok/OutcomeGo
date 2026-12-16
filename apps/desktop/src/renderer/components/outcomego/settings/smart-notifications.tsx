import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type {
  BotMessageNotifyLevel,
  NotificationRouting,
} from "@outcomego/contracts/notification-presence";
import { api } from "../../../client/outcomego-api";
import { isHostedWebMode } from "../../../client/runtime-url";
import { webNotifications } from "../../../lib/web-notifications";
import { Select, SelectItem, SelectTrigger, SelectValue } from "../../ui/select";
import { SettingsSelectContent } from "./select-content";
import {
  InteractiveSwitch,
  SectionLabel,
  SettingsGroup,
  SettingsRow,
  settingsSecondaryButton,
  settingsSelect,
} from "./ui";
import { useI18n } from "../../../lib/i18n";

type Preferences = Pick<NotificationRouting, "smartEnabled" | "botMessageLevel">;

function WebNotificationRow() {
  const { t } = useI18n();
  const permission = useSyncExternalStore(
    webNotifications.subscribePermission,
    webNotifications.getPermission,
    webNotifications.getPermission
  );
  const [requesting, setRequesting] = useState(false);

  useEffect(() => {
    const syncPermission = () => {
      webNotifications.getPermission();
    };
    window.addEventListener("focus", syncPermission);
    document.addEventListener("visibilitychange", syncPermission);
    return () => {
      window.removeEventListener("focus", syncPermission);
      document.removeEventListener("visibilitychange", syncPermission);
    };
  }, []);

  const statusLabel =
    permission === "granted"
      ? t("Allowed")
      : permission === "denied"
        ? t("Blocked")
        : permission === "default"
          ? t("Not requested")
          : t("Unavailable");

  const description =
    permission === "granted"
      ? t("Receive notifications in this browser for new Bot messages and decisions.")
      : permission === "default"
        ? t("Allow this browser to show notifications for new Bot messages and decisions.")
        : permission === "denied"
          ? t("Allow notifications in your browser’s site settings.")
          : permission === "insecure"
            ? t("Browser notifications require HTTPS or localhost.")
            : t("Browser notifications are unavailable in this browser.");

  const requestAccess = async () => {
    if (requesting) return;
    setRequesting(true);
    try {
      await webNotifications.requestPermission();
    } finally {
      setRequesting(false);
    }
  };

  return (
    <SettingsRow
      stackControl
      title={t("Browser notifications")}
      description={description}
      control={
        <div className="flex items-center gap-3">
          <span
            className="inline-flex items-center gap-1.5 text-[12px] text-foreground-secondary"
            role="status"
          >
            <span
              aria-hidden="true"
              className={`size-1.5 rounded-full ${permission === "granted" ? "bg-emerald-500" : "bg-foreground-tertiary"}`}
            />
            {statusLabel}
          </span>
          {permission === "default" ? (
            <button
              className={settingsSecondaryButton}
              disabled={requesting}
              onClick={() => void requestAccess()}
              type="button"
            >
              {requesting ? t("Requesting…") : t("Enable notifications")}
            </button>
          ) : null}
        </div>
      }
    />
  );
}

export function SmartNotificationSettings() {
  const { t } = useI18n();
  const hostedWeb = isHostedWebMode();
  const [preferences, setPreferences] = useState<Preferences | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lastResponse = useRef(-1);
  const apply = (value: NotificationRouting) => {
    if (value.serverTime < lastResponse.current) return;
    lastResponse.current = value.serverTime;
    setPreferences({ smartEnabled: value.smartEnabled, botMessageLevel: value.botMessageLevel });
  };
  const save = (changes: { smartEnabled?: boolean; botMessageLevel?: BotMessageNotifyLevel }) => {
    setSaving(true);
    setError(null);
    void api
      .updateNotificationPreferences(changes)
      .then(apply)
      .catch(() => setError(t("Couldn’t save notification settings. Try again.")))
      .finally(() => setSaving(false));
  };
  useEffect(() => {
    let active = true;
    const refresh = () => {
      void api
        .notificationPreferences()
        .then((value) => {
          if (active) apply(value);
        })
        .catch(() => {
          /* The section stays hidden until the setting loads. */
        });
    };
    refresh();
    window.addEventListener("outcomego:notification-preferences-changed", refresh);
    return () => {
      active = false;
      window.removeEventListener("outcomego:notification-preferences-changed", refresh);
    };
  }, []);
  if (preferences === null && !hostedWeb) return null;
  return (
    <>
      <SectionLabel>{t("Notifications")}</SectionLabel>
      <SettingsGroup>
        {hostedWeb ? <WebNotificationRow /> : null}
        {preferences && preferences.botMessageLevel !== undefined ? (
          <SettingsRow
            title={t("Bot message alerts")}
            description={t(
              "Applies to desktop and mobile alerts. Choose whether every Bot message alerts you or only the final summary of each task."
            )}
            control={
              <Select
                disabled={saving}
                onValueChange={(value) => save({ botMessageLevel: value as BotMessageNotifyLevel })}
                value={preferences.botMessageLevel}
              >
                <SelectTrigger
                  aria-label={t("Bot message alerts")}
                  className={`${settingsSelect} w-auto`}
                >
                  <SelectValue />
                </SelectTrigger>
                <SettingsSelectContent>
                  <SelectItem value="every_message">{t("Every message")}</SelectItem>
                  <SelectItem value="final_only">{t("Final summary only")}</SelectItem>
                </SettingsSelectContent>
              </Select>
            }
          />
        ) : null}
        {preferences ? (
          <SettingsRow
            title={t("Pause mobile alerts while using this desktop")}
            description={t(
              "Alerts resume after 5 minutes of inactivity or when you open OutcomeGo on Mobile."
            )}
            control={
              <InteractiveSwitch
                label={t("Pause mobile alerts while using this desktop")}
                checked={preferences.smartEnabled}
                disabled={saving}
                onChange={(value) => save({ smartEnabled: value })}
              />
            }
          />
        ) : null}
        <SettingsRow
          title={t("Needs-you alerts")}
          description={t("Approvals and failed tasks alert you right away.")}
          control={
            <span className="text-[12px] font-medium text-amber-700 dark:text-amber-400">P0</span>
          }
        />
        <SettingsRow
          title={t("Results")}
          description={t("Finished tasks alert you only while you're away.")}
          control={<span className="text-[12px] font-medium text-foreground-secondary">P1</span>}
        />
        <SettingsRow
          title={t("Digest")}
          description={t("Routine progress is logged, never pushed.")}
          control={<span className="text-[12px] font-medium text-foreground-secondary">P2</span>}
        />
        <SettingsRow
          title={t("Channels and recent deliveries")}
          description={t(
            "Choose channels in each plugin connection; its last delivery and errors show there."
          )}
        />
        {error && (
          <p role="alert" className="pb-3 text-xs text-destructive">
            {error}
          </p>
        )}
      </SettingsGroup>
    </>
  );
}
