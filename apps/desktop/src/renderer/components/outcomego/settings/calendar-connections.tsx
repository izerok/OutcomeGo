import type { CalendarFeedKind, CalendarFeedView, CalendarSyncAccountView, CreatedCalendarFeed, CreatedCalendarSyncAccount } from "@outcomego/contracts/task-overview";
import { useEffect, useState } from "react";
import { api } from "../../../client/outcomego-api";
import { useI18n } from "../../../lib/i18n";
import { CALENDAR_KINDS, connectionRows, KIND_LABELS, syncAccountNotices, type CalendarConnectionMode, type CalendarConnectionRow } from "./calendar-sync-model";
import { settingsInput, settingsSecondaryButton, SettingsGroup, SettingsRow } from "./ui";

/** What was just created or rotated. It is shown once and lives in component state alone. */
type Secret =
  | { mode: "subscription"; value: CreatedCalendarFeed }
  | { mode: "account"; value: CreatedCalendarSyncAccount };

function CopyField({ label, value }: { label: string; value: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center gap-2">
      <span className="w-16 shrink-0 text-foreground-secondary">{t(label)}</span>
      <code className="min-w-0 flex-1 break-all rounded bg-background px-2 py-1">{value}</code>
      <button type="button" className={settingsSecondaryButton} onClick={() => void navigator.clipboard.writeText(value).then(() => setCopied(true), () => undefined)}>
        {copied ? t("Copied") : t("Copy")}
      </button>
    </div>
  );
}

const divider = "border-t border-black/[0.065] dark:border-white/[0.07]";

/**
 * Subscription links (ICS) and CalDAV sync accounts in one form and one list (specs/004.13 design §3.4). The two differ in
 * how a calendar app connects, not in what it shows, so the owner picks the connection type and the rest is shared. Sync
 * accounts are offered only when the server supports them.
 */
export function CalendarConnections() {
  const { t } = useI18n();
  const [feeds, setFeeds] = useState<CalendarFeedView[]>([]);
  const [accounts, setAccounts] = useState<CalendarSyncAccountView[]>([]);
  const [syncAvailable, setSyncAvailable] = useState(false);
  const [mode, setMode] = useState<CalendarConnectionMode>("subscription");
  const [created, setCreated] = useState<Secret | null>(null);
  const [name, setName] = useState("");
  const [kinds, setKinds] = useState<CalendarFeedKind[]>([...CALENDAR_KINDS]);
  const [includeLinks, setIncludeLinks] = useState(false);
  const [includeTasks, setIncludeTasks] = useState(false);
  const [writable, setWritable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void api.calendarFeeds.list().then((value) => { if (live) setFeeds(value.items); }).catch(() => undefined);
    void api.calendarSync.capabilities().then(async (capabilities) => {
      if (!capabilities || !live) return;
      const list = await api.calendarSync.list();
      if (!live) return;
      setAccounts(list.items);
      setSyncAvailable(true);
    }).catch(() => undefined);
    return () => { live = false; };
  }, []);

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : t("The request failed. Try again."));
    } finally {
      setBusy(false);
    }
  };
  const create = () => run(async () => {
    const base = { name: name.trim(), kinds, includeLinks };
    if (mode === "account") {
      const value = await api.calendarSync.create({ ...base, includeTasks, writable });
      setCreated({ mode, value });
      setAccounts((current) => [...current, value]);
    } else {
      const value = await api.calendarFeeds.create(base);
      setCreated({ mode, value });
      setFeeds((current) => [...current, value]);
    }
    setName("");
  });
  const rotate = (row: CalendarConnectionRow) => {
    const message = row.mode === "account" ? "Rotate this account? The old password will stop working." : "Rotate this subscription? The old address will stop working.";
    if (!window.confirm(t(message))) return Promise.resolve();
    return run(async () => {
      if (row.mode === "account") {
        const value = await api.calendarSync.rotate(row.id);
        setCreated({ mode: "account", value });
        setAccounts((current) => current.map((item) => item.id === row.id ? value : item));
      } else {
        const value = await api.calendarFeeds.rotate(row.id);
        setCreated({ mode: "subscription", value });
        setFeeds((current) => current.map((item) => item.id === row.id ? value : item));
      }
    });
  };
  const revoke = (row: CalendarConnectionRow) => {
    const message = row.mode === "account" ? "Revoke this account? Calendar apps using it will stop syncing." : "Revoke this subscription?";
    if (!window.confirm(t(message))) return Promise.resolve();
    return run(async () => {
      if (row.mode === "account") {
        await api.calendarSync.revoke(row.id);
        setAccounts((current) => current.filter((item) => item.id !== row.id));
      } else {
        await api.calendarFeeds.revoke(row.id);
        setFeeds((current) => current.filter((item) => item.id !== row.id));
      }
      setCreated((current) => current?.value.id === row.id ? null : current);
    });
  };
  const toggleWritable = (id: string, current: boolean) => run(async () => {
    const value = await api.calendarSync.update(id, { writable: !current });
    setAccounts((items) => items.map((item) => item.id === id ? value : item));
  });
  const toggleKind = (kind: CalendarFeedKind) => setKinds((current) => current.includes(kind) ? current.filter((value) => value !== kind) : [...current, kind]);
  const notices = created?.mode === "account" ? syncAccountNotices(created.value) : [];
  const modeOption = (value: CalendarConnectionMode, title: string, hint: string) => (
    <label className="flex items-start gap-1.5">
      <input type="radio" name="calendar-connection-mode" className="mt-0.5" checked={mode === value} onChange={() => setMode(value)} />
      <span><span>{t(title)}</span><span className="block text-foreground-secondary">{t(hint)}</span></span>
    </label>
  );

  return (
    <SettingsGroup>
      <SettingsRow
        title={t("Create a calendar connection")}
        description={t("The address or password is shown once. External calendar events are never included.")}
        control={<div className="flex gap-1.5"><input aria-label={t("Connection name")} className={settingsInput} value={name} onChange={(event) => setName(event.target.value)} placeholder={t("Name, for example iPhone")} /><button type="button" className={settingsSecondaryButton} disabled={busy || !name.trim() || !kinds.length} onClick={() => void create()}>{t("Create")}</button></div>}
      />
      {syncAvailable && (
        <div role="radiogroup" aria-label={t("Connection type")} className={`space-y-2 py-3 text-[12px] ${divider}`}>
          <p className="text-foreground-secondary">{t("Connection type")}</p>
          {modeOption("subscription", "Subscription link (ICS)", "Read-only. Works with Apple Calendar, Google Calendar and Outlook.")}
          {modeOption("account", "Sync account (CalDAV)", "Changes can be written back. Works with Apple Calendar, Thunderbird and DAVx5. Google Calendar cannot add it.")}
        </div>
      )}
      <div className={`space-y-2 py-3 ${divider}`}>
        <p className="text-[12px] text-foreground-secondary">{t("Subscription items")}</p>
        <div className="flex flex-wrap gap-x-4 gap-y-2 text-[12px]">{CALENDAR_KINDS.map((kind) => <label key={kind} className="inline-flex items-center gap-1.5"><input type="checkbox" checked={kinds.includes(kind)} onChange={() => toggleKind(kind)} />{t(KIND_LABELS[kind] ?? kind)}</label>)}</div>
        <label className="flex items-center gap-1.5 text-[12px]"><input type="checkbox" checked={includeLinks} onChange={(event) => setIncludeLinks(event.target.checked)} />{t("Include OutcomeGo links")}</label>
        {mode === "account" && (
          <>
            <label className="flex items-center gap-1.5 text-[12px]"><input type="checkbox" checked={includeTasks} onChange={(event) => setIncludeTasks(event.target.checked)} />{t("Also publish a task list, so a to-do can be ticked done")}</label>
            <label className="flex items-center gap-1.5 text-[12px]"><input type="checkbox" checked={writable} onChange={(event) => setWritable(event.target.checked)} />{t("Allow changes from the calendar app")}</label>
            {writable && <p className="text-[12px] text-foreground-secondary">{t("The calendar app can move and rename your to-dos and upcoming work, move deadlines, create new to-dos, and delete or complete them. Bot tasks only move before they start. Repeating events and invitations are refused.")}</p>}
          </>
        )}
      </div>
      {error && <p role="alert" className={`py-2 text-[12px] text-red-600 ${divider}`}>{error}</p>}
      {created?.mode === "subscription" && <div role="status" className={`py-3 text-[12px] ${divider}`}><p className="font-medium">{t("Save this address now. It will not be shown again.")}</p><code className="mt-1 block break-all rounded bg-background px-2 py-1">{created.value.url}</code></div>}
      {created?.mode === "account" && (
        <div role="status" className={`space-y-1.5 py-3 text-[12px] ${divider}`}>
          <p className="font-medium">{t("Save these now. The password will not be shown again.")}</p>
          <CopyField label="Server" value={created.value.serverUrl} />
          <CopyField label="User" value={created.value.username} />
          <CopyField label="Password" value={created.value.password} />
          {notices.includes("insecure") && <p className="text-amber-600">{t("This address uses plain http, so the password can be read on the network. Use https before adding it to a calendar app.")}</p>}
          {notices.includes("local") && <p className="text-amber-600">{t("This address only works on this computer. Set the public address of the server to use it from a phone.")}</p>}
        </div>
      )}
      {connectionRows(feeds, accounts).map((row) => (
        <div key={`${row.mode}:${row.id}`} className={`flex items-center gap-2 py-2 text-[12px] ${divider}`}>
          <span className="min-w-0 flex-1 truncate">{row.name}</span>
          <span className="shrink-0 rounded bg-black/[0.06] px-1.5 py-0.5 text-[11px] text-foreground-secondary dark:bg-white/[0.09]">{row.mode === "account" ? "CalDAV" : "ICS"}</span>
          {row.mode === "account" && <label className="inline-flex items-center gap-1.5"><input type="checkbox" aria-label={t("Allow changes from the calendar app")} checked={row.writable} disabled={busy} onChange={() => void toggleWritable(row.id, row.writable)} />{t("Write-back")}</label>}
          <button type="button" className={settingsSecondaryButton} disabled={busy} onClick={() => void rotate(row)}>{t("Rotate")}</button>
          <button type="button" className={settingsSecondaryButton} disabled={busy} onClick={() => void revoke(row)}>{t("Revoke")}</button>
        </div>
      ))}
    </SettingsGroup>
  );
}
