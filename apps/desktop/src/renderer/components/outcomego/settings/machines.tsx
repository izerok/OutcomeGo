import { useCallback, useEffect, useState } from "react";
import { useWindowVisible } from "../../../hooks/use-window-active";
import { Monitor, MoreHorizontal, Smartphone } from "lucide-react";
import { clientErrorMessage } from "@outcomego/product-core/redaction";
import { api } from "../../../client/outcomego-api";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../ui/dropdown-menu";
import { lastOpenedLocale } from "./last-opened";
import { SectionLabel, SettingsGroup, settingsInput, settingsSecondaryButton } from "./ui";
import { useI18n } from "../../../lib/i18n";

type Machine = Awaited<ReturnType<typeof api.machines>>[number];

const MESSAGES_LABELS: Record<string, string> = {
  ready: "Messages on",
  needs_permission: "Messages needs permissions",
  off: "Messages off",
};

/** One row per computer: online now or when it was last opened, and whether Messages is on there. */
function DeviceRow({
  machine,
  current,
  busy,
  onChange,
}: {
  machine: Machine;
  current: boolean;
  busy: boolean;
  onChange: (action: () => Promise<unknown>) => void;
}) {
  const { locale, t } = useI18n();
  const isMobile = machine.deviceKind === "mobile";
  const online = machine.enabled && machine.connected;
  const status: { key: string; values?: Record<string, string> } = !machine.enabled
    ? { key: "Disabled" }
    : online
      ? { key: "Online now" }
      : isMobile && !machine.lastSeenAt
        ? { key: "Offline" }
        : lastOpenedLocale(machine.lastSeenAt, locale);
  const messages = !isMobile && machine.transport === "relay" ? MESSAGES_LABELS[machine.messages] : undefined;
  const DeviceIcon = isMobile ? Smartphone : Monitor;
  const kindLabel = machine.transport === "relay" ? t(isMobile ? "Mobile" : "Computer") : machine.bridgeUrl;
  return (
    <div className="flex min-h-[52px] items-center gap-3 border-t border-black/[0.065] py-2 first:border-t-0 dark:border-white/[0.07]">
      <DeviceIcon
        aria-hidden
        className="size-4 shrink-0 text-foreground-secondary"
        strokeWidth={1.7}
      />
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] leading-[17px] text-foreground">
          {machine.label}
          {current ? (
            <span className="text-foreground-secondary"> · {t("This computer")}</span>
          ) : null}
        </div>
        <div className="mt-px flex items-center gap-1.5 text-[12px] leading-4 text-foreground-secondary">
          <span
            aria-hidden
            className={`size-1.5 shrink-0 rounded-full ${online ? "bg-emerald-500" : "bg-foreground-tertiary"}`}
          />
          <span className="truncate">
            {kindLabel} ·{" "}
            {t(status.key, status.values)}
            {messages ? ` · ${t(messages)}` : ""}
          </span>
        </div>
      </div>
      {!current ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              aria-label={t("More actions for {name}", { name: machine.label })}
              className="grid size-7 place-items-center rounded-md text-foreground-secondary hover:bg-black/[0.06] hover:text-foreground disabled:opacity-50 dark:hover:bg-white/[0.08]"
              disabled={busy}
              type="button"
            >
              <MoreHorizontal className="size-4" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {machine.transport === "relay" ? (
              <DropdownMenuItem
                onSelect={() =>
                  onChange(() => api.setMachineEnabled(machine.machineId, !machine.enabled))
                }
              >
                {machine.enabled ? t("Disable") : t("Enable")}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem onSelect={() => onChange(() => api.removeMachine(machine.machineId))}>
              {t("Remove")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </div>
  );
}

export function MachineSettings() {
  const { t } = useI18n();
  const visible = useWindowVisible();
  const [machines, setMachines] = useState<Machine[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [local, setLocal] = useState<{
    machineId: string;
    connected: boolean;
    configured: boolean;
    error: string | null;
  } | null>(null);
  const load = useCallback(async () => {
    const [roster, status] = await Promise.all([
      api.machines(),
      window.outcomego?.auth.machineStatus?.().catch(() => null),
    ]);
    setMachines(roster);
    setLocal(status ?? null);
  }, []);
  useEffect(() => {
    if (!visible) return;
    void load().catch((e) => setError(clientErrorMessage(e, t("Could not load computers"))));
    const refresh = () => {
      void load().catch(() => {});
    };
    const timer = setInterval(refresh, 10_000);
    window.addEventListener("outcomego:machines-changed", refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener("outcomego:machines-changed", refresh);
    };
  }, [load, visible]);
  // This computer first, then the ones online, then the rest.
  const rank = (machine: Machine) =>
    local?.machineId === machine.machineId ? 0 : machine.connected ? 1 : machine.enabled ? 2 : 3;
  const change = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      await load();
    } catch (e) {
      setError(clientErrorMessage(e, t("Could not update computers")));
    } finally {
      setBusy(false);
    }
  };
  const offlineRemovable = machines.filter(
    (machine) => !machine.connected && machine.machineId !== local?.machineId
  );
  const duplicateRemovableCount = (() => {
    const groups = new Map<string, Machine[]>();
    for (const machine of machines) {
      const key = `${machine.deviceKind ?? "desktop"}:${machine.label.trim().toLowerCase()}`;
      const list = groups.get(key) ?? [];
      list.push(machine);
      groups.set(key, list);
    }
    let count = 0;
    for (const group of groups.values()) {
      if (group.length <= 1) continue;
      count += group.filter(
        (machine) => !machine.connected && machine.machineId !== local?.machineId
      ).length;
    }
    return count;
  })();
  return (
    <>
      <div className="flex items-center justify-between gap-2">
        <SectionLabel>{t("Manage devices")}</SectionLabel>
        {offlineRemovable.length > 0 ? (
          <div className="flex items-center gap-2">
            {duplicateRemovableCount > 0 ? (
              <button
                className="text-[12px] text-foreground-secondary transition-colors hover:text-foreground disabled:opacity-50"
                disabled={busy}
                onClick={() =>
                  void change(() =>
                    api.cleanupMachines({
                      mode: "duplicates",
                      excludeMachineId: local?.machineId,
                    })
                  )
                }
                type="button"
              >
                {t("Remove duplicates")}
              </button>
            ) : null}
            <button
              className="text-[12px] text-foreground-secondary transition-colors hover:text-foreground disabled:opacity-50"
              disabled={busy}
              onClick={() =>
                void change(() =>
                  api.cleanupMachines({
                    mode: "offline",
                    excludeMachineId: local?.machineId,
                  })
                )
              }
              type="button"
            >
              {t("Remove offline ({count})", { count: String(offlineRemovable.length) })}
            </button>
          </div>
        ) : null}
      </div>
      <SettingsGroup>
        {local && !local.connected && (
          <p role="status" className="pt-3 text-xs text-foreground-secondary">
            {local.error ??
              (local.configured
                ? t("Connecting this computer…")
                : t("Sign in to connect this computer."))}
          </p>
        )}
        {[...machines]
          .sort((a, b) => rank(a) - rank(b))
          .map((machine) => (
            <DeviceRow
              busy={busy}
              current={local?.machineId === machine.machineId}
              key={machine.machineId}
              machine={machine}
              onChange={(action) => void change(action)}
            />
          ))}
        {!machines.length ? (
          <p className="py-3 text-xs text-foreground-secondary">
            {t("Open the OutcomeGo desktop app on a computer and sign in to add it here.")}
          </p>
        ) : null}
        {error && (
          <p role="alert" className="pb-3 text-xs text-red-600">
            {error}
          </p>
        )}
      </SettingsGroup>
    </>
  );
}

const fieldClass = settingsInput;
const buttonClass = settingsSecondaryButton;

/** Manual bridges and the bot's screen size: rarely needed, kept out of the device list. */
export function AdvancedComputerSettings() {
  const { t } = useI18n();
  const [display, setDisplay] = useState({ width: 1280, height: 800 });
  const [displaySaved, setDisplaySaved] = useState(false);
  const [address, setAddress] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void api
      .computerDisplay()
      .then(setDisplay)
      .catch((e) => setError(clientErrorMessage(e, t("Could not load display settings"))));
  }, []);
  const change = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      window.dispatchEvent(new Event("outcomego:machines-changed"));
    } catch (e) {
      setError(clientErrorMessage(e, t("Could not update computers")));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <SectionLabel>{t("Advanced")}</SectionLabel>
      <SettingsGroup>
        <details className="animated-disclosure border-b border-black/[0.065] py-3 text-[12.5px] dark:border-white/[0.07]">
          <summary>{t("Connect a bridge manually")}</summary>
          <form
            className="flex flex-wrap gap-2 pt-2.5"
            onSubmit={(event) => {
              event.preventDefault();
              void change(async () => {
                await api.registerMachine(address);
                setAddress("");
              });
            }}
          >
            <input
              aria-label={t("Computer bridge URL")}
              type="url"
              required
              placeholder="http://computer.local:port"
              value={address}
              onChange={(event) => setAddress(event.target.value)}
              className={`${fieldClass} min-w-0 flex-1`}
            />
            <button type="submit" disabled={busy || !address.trim()} className={buttonClass}>
              {t("Add computer")}
            </button>
          </form>
        </details>
        <form
          className="py-3"
          onSubmit={(event) => {
            event.preventDefault();
            void change(async () => {
              setDisplay(await api.saveComputerDisplay(display));
              setDisplaySaved(true);
            });
          }}
        >
          <div className="flex flex-wrap items-center gap-2 text-[12.5px]">
            <span className="mr-auto">{t("Box display")}</span>
            <input
              aria-label={t("Box display width")}
              className={`${fieldClass} w-20`}
              type="number"
              min={640}
              max={7680}
              required
              value={display.width}
              onChange={(e) => {
                setDisplaySaved(false);
                setDisplay({ ...display, width: Number(e.target.value) });
              }}
            />
            <span aria-hidden className="text-foreground-secondary">
              ×
            </span>
            <input
              aria-label={t("Box display height")}
              className={`${fieldClass} w-20`}
              type="number"
              min={480}
              max={4320}
              required
              value={display.height}
              onChange={(e) => {
                setDisplaySaved(false);
                setDisplay({ ...display, height: Number(e.target.value) });
              }}
            />
            <button className={buttonClass} disabled={busy} type="submit">
              {t("Save display")}
            </button>
          </div>
          {error && (
            <p role="alert" className="mt-1.5 text-[12px] text-red-600 dark:text-red-400">
              {error}
            </p>
          )}
          <p className="mt-1.5 text-[12px] leading-4 text-foreground-secondary">
            {displaySaved ? `${t("Saved")}. ` : ""}
            {t(
              "Applies to newly opened box desktops. Restart an existing box desktop to apply it there."
            )}
          </p>
        </form>
      </SettingsGroup>
    </>
  );
}
