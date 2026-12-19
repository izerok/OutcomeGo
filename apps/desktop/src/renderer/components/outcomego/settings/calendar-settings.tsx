import type { PluginSettingsView } from "@outcomego/contracts";
import type { ExternalCalendarSummary } from "@outcomego/contracts/task-overview";
import { useEffect, useMemo, useState } from "react";
import { api } from "../../../client/outcomego-api";
import { useI18n } from "../../../lib/i18n";
import { CalendarConnections } from "./calendar-connections";
import { settingsInput, SettingsGroup, SettingsRow } from "./ui";

const STORAGE_KEY = "outcomego.goal-calendar";

type ExternalSelection = { connectionId: string; calendarId: string; busyOnly: boolean };

function readSelection(): ExternalSelection {
  try {
    const value = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Partial<ExternalSelection>;
    return { connectionId: value.connectionId ?? "", calendarId: value.calendarId ?? "", busyOnly: value.busyOnly === true };
  } catch {
    return { connectionId: "", calendarId: "", busyOnly: false };
  }
}

function saveSelection(value: ExternalSelection) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
  window.dispatchEvent(new CustomEvent("outcomego:external-calendar-changed"));
}

export function CalendarSettings() {
  const { t } = useI18n();
  const [pluginSettings, setPluginSettings] = useState<PluginSettingsView | null>(null);
  const [selection, setSelection] = useState<ExternalSelection>(() => readSelection());
  const [calendars, setCalendars] = useState<ExternalCalendarSummary[]>([]);
  const connections = useMemo(
    () => pluginSettings?.installs.flatMap((install) => install.pluginKey === "google-calendar" ? install.connections.filter((connection) => connection.connectorKey === "calendar") : []) ?? [],
    [pluginSettings],
  );

  useEffect(() => {
    void api.pluginSettings().then(setPluginSettings).catch(() => undefined);
  }, []);
  useEffect(() => {
    if (!selection.connectionId) {
      setCalendars([]);
      return;
    }
    void api.externalCalendar.calendars(selection.connectionId).then((value) => {
      setCalendars(value.calendars);
      if (!value.calendars.some((calendar) => calendar.id === selection.calendarId)) {
        const next = value.calendars[0]?.id ?? "";
        setSelection((current) => {
          const updated = { ...current, calendarId: next };
          saveSelection(updated);
          return updated;
        });
      }
    }).catch(() => setCalendars([]));
  }, [selection.connectionId, selection.calendarId]);

  return (
    <div className="space-y-3">
      <CalendarConnections />
      <SettingsGroup>
        <SettingsRow title={t("External calendar overlay")} description={t("Read-only events from a connected Google Calendar. External events stay out of subscriptions and bot context.")} />
        <div className="space-y-2 border-t border-black/[0.065] py-3 dark:border-white/[0.07]">
          <select aria-label={t("Calendar account")} className={settingsInput} value={selection.connectionId} onChange={(event) => { const updated = { ...selection, connectionId: event.target.value, calendarId: "" }; setSelection(updated); saveSelection(updated); }}>
            <option value="">{t("Choose an account")}</option>
            {connections.map((connection) => <option key={connection.id} value={connection.id}>{connection.alias || connection.name}</option>)}
          </select>
          <select aria-label={t("External calendar")} className={settingsInput} value={selection.calendarId} disabled={!selection.connectionId} onChange={(event) => { const updated = { ...selection, calendarId: event.target.value }; setSelection(updated); saveSelection(updated); }}>
            <option value="">{t("Choose a calendar")}</option>
            {calendars.map((calendar) => <option key={calendar.id} value={calendar.id}>{calendar.name}</option>)}
          </select>
          <label className="inline-flex items-center gap-1.5 text-[12px]"><input type="checkbox" checked={selection.busyOnly} onChange={(event) => { const updated = { ...selection, busyOnly: event.target.checked }; setSelection(updated); saveSelection(updated); }} />{t("Show only busy")}</label>
        </div>
      </SettingsGroup>
    </div>
  );
}
