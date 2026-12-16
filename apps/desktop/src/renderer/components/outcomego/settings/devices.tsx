import { Globe, Laptop, Monitor, Server, Smartphone } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { clientErrorMessage } from "@outcomego/product-core/redaction";
import { api } from "../../../client/outcomego-api";
import type {
  DeviceCapabilities,
  DeviceClient,
  DeviceMismatch,
  DeviceNode,
  DevicesView as DevicesData,
} from "../../../client/devices-api";
import { useWindowVisible } from "../../../hooks/use-window-active";
import { cn } from "../../../lib/cn";
import { useI18n } from "../../../lib/i18n";
import { SectionLabel, SettingsGroup, settingsInput } from "./ui";

/**
 * The Devices page: center, execution nodes and interface clients on one
 * screen (WIN-EXECUTION-NODE-REQUIREMENTS §4). Capability tags show what a
 * node reported it can do; a capability it does not have stays visible,
 * greyed and struck through, so "this machine cannot send iMessage" reads
 * at a glance instead of being discovered by a failed dispatch.
 */

export interface DevicesActions {
  onRenameNode: (machineId: string, label: string) => void;
  onRevokeNode: (machineId: string) => void;
  onEnableNode: (machineId: string) => void;
  onKickClient: (sessionId: string) => void;
  onRedispatchMismatch: (id: string, machineId: string) => void;
  onDismissMismatch: (id: string) => void;
}

const CAPABILITY_ORDER: Array<keyof DeviceCapabilities> = [
  "shell",
  "files",
  "browser",
  "desktopControl",
  "imessage",
  "contacts",
  "chromeImport",
];

function useCapabilityLabels(shellKind: string | null) {
  const { t } = useI18n();
  return {
    shell: shellKind === "powershell" ? t("PowerShell") : t("Shell"),
    files: t("Files"),
    browser: t("Browser"),
    desktopControl: t("Desktop control"),
    imessage: t("iMessage"),
    contacts: t("Contacts"),
    chromeImport: t("Chrome import"),
  } satisfies Record<keyof DeviceCapabilities, string>;
}

function usePlatformLabel() {
  const { t } = useI18n();
  return (platform: string | null): string => {
    switch (platform) {
      case "darwin":
      case "macos":
        return t("macOS");
      case "win32":
      case "windows":
        return t("Windows");
      case "linux":
        return t("Linux");
      case "ios":
        return t("iOS");
      case "android":
        return t("Android");
      case "web":
        return t("Web");
      case "server":
        return t("Server");
      default:
        return t("Unknown platform");
    }
  };
}

/** "Last active 5 minutes ago" with the same relative phrasing as machines. */
function lastActiveText(at: string | null, locale: string, t: (key: string, values?: Record<string, string>) => string) {
  if (!at) return t("Never active yet");
  const seconds = Math.round((Date.parse(at) - Date.now()) / 1000);
  if (!Number.isFinite(seconds)) return t("Never active yet");
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  const steps: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ["minute", 60],
    ["hour", 3600],
    ["day", 86_400],
    ["week", 604_800],
    ["month", 2_592_000],
    ["year", 31_536_000],
  ];
  let [unit, size] = steps[0]!;
  for (const step of steps) if (Math.abs(seconds) >= step[1]) [unit, size] = step;
  return t("Last active {when}", { when: format.format(Math.round(seconds / size), unit) });
}

function StatusDot({ online }: { online: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "size-[9px] shrink-0 rounded-full",
        online ? "bg-emerald-500" : "bg-black/20 dark:bg-white/25"
      )}
    />
  );
}

function CapabilityTags({ node }: { node: DeviceNode }) {
  const { t } = useI18n();
  const labels = useCapabilityLabels(node.shellKind);
  if (!node.capabilities) {
    return (
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        <span className="rounded-full bg-black/[0.045] px-2 py-0.5 text-[11px] leading-4 text-foreground-secondary dark:bg-white/[0.07]">
          {t("Capabilities unknown — update OutcomeGo on that computer")}
        </span>
      </div>
    );
  }
  const capabilities = node.capabilities;
  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {CAPABILITY_ORDER.map((key) => (
        <span
          className={cn(
            "rounded-full px-2 py-0.5 text-[11px] leading-4",
            capabilities[key]
              ? "bg-black/[0.045] text-foreground dark:bg-white/[0.07]"
              : "bg-transparent text-foreground-tertiary line-through decoration-foreground-tertiary/60"
          )}
          data-capability={key}
          data-capability-available={capabilities[key] ? "true" : "false"}
          key={key}
        >
          {labels[key]}
        </span>
      ))}
    </div>
  );
}

const actionButton =
  "shrink-0 rounded-md px-1.5 py-1 text-[12.5px] leading-4 text-[#0071e3] outline-none transition-colors hover:bg-black/[0.045] focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50 dark:text-[#2997ff] dark:hover:bg-white/[0.06]";
const dangerButton = cn(actionButton, "text-red-600 dark:text-red-400");

function NodeRow({
  node,
  busy,
  actions,
}: {
  node: DeviceNode;
  busy: boolean;
  actions: DevicesActions;
}) {
  const { locale, t } = useI18n();
  const platformLabel = usePlatformLabel();
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(node.label);
  const [confirmingKick, setConfirmingKick] = useState(false);
  const online = node.online && node.enabled && !node.revoked;
  const status = node.revoked
    ? t("Revoked")
    : !node.enabled
      ? t("Disabled")
      : online
        ? t("Online")
        : t("Offline");
  const meta = [
    platformLabel(node.platform),
    status,
    ...(node.currentTask ? [node.currentTask] : []),
    ...(node.queuedCount > 0
      ? [t("{count} task(s) queued", { count: String(node.queuedCount) })]
      : []),
    // No current task known is not proof of idleness: the status word above
    // already says "Online", and that is all we claim.
    ...(!online ? [lastActiveText(node.lastSeenAt, locale, t)] : []),
    ...(node.messages === "needs_permission" ? [t("Messages needs permissions")] : []),
    ...(node.appVersion ? [`v${node.appVersion}`] : []),
  ].join(" · ");
  return (
    <div
      className={cn(
        "flex items-center gap-3 border-t border-black/[0.065] py-3 first:border-t-0 dark:border-white/[0.07]",
        !online && "opacity-55"
      )}
      data-device-node={node.machineId}
    >
      <StatusDot online={online} />
      <span className="grid size-10 shrink-0 place-items-center rounded-[11px] bg-black/[0.045] text-foreground-secondary dark:bg-white/[0.07]">
        <Laptop aria-hidden className="size-5" strokeWidth={1.7} />
      </span>
      <div className="min-w-0 flex-1">
        {renaming ? (
          <form
            className="flex items-center gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              const label = draft.trim();
              if (!label || label === node.label) {
                setRenaming(false);
                return;
              }
              actions.onRenameNode(node.machineId, label);
              setRenaming(false);
            }}
          >
            <input
              aria-label={t("Device name")}
              autoFocus
              className={cn(settingsInput, "min-w-0 flex-1")}
              maxLength={80}
              onChange={(event) => setDraft(event.target.value)}
              value={draft}
            />
            <button className={actionButton} disabled={busy || !draft.trim()} type="submit">
              {t("Save")}
            </button>
            <button
              className={actionButton}
              onClick={() => {
                setDraft(node.label);
                setRenaming(false);
              }}
              type="button"
            >
              {t("Cancel")}
            </button>
          </form>
        ) : (
          <div className="truncate text-[13.5px] font-medium leading-[18px] text-foreground">
            {node.label}
          </div>
        )}
        <div className="mt-px break-words text-[12px] leading-4 text-foreground-secondary">{meta}</div>
        <CapabilityTags node={node} />
      </div>
      {!renaming ? (
        <div className="flex shrink-0 items-center">
          <button
            className={actionButton}
            disabled={busy}
            onClick={() => {
              setDraft(node.label);
              setRenaming(true);
            }}
            type="button"
          >
            {t("Rename")}
          </button>
          {node.revoked || !node.enabled ? (
            <button
              className={actionButton}
              disabled={busy}
              onClick={() => actions.onEnableNode(node.machineId)}
              type="button"
            >
              {t("Enable")}
            </button>
          ) : confirmingKick ? (
            <button
              className={dangerButton}
              disabled={busy}
              onClick={() => {
                setConfirmingKick(false);
                actions.onRevokeNode(node.machineId);
              }}
              type="button"
            >
              {t("Confirm kick")}
            </button>
          ) : (
            <button
              className={dangerButton}
              disabled={busy}
              onClick={() => setConfirmingKick(true)}
              type="button"
            >
              {t("Kick offline")}
            </button>
          )}
        </div>
      ) : null}
    </div>
  );
}

function ClientRow({
  client,
  busy,
  actions,
}: {
  client: DeviceClient;
  busy: boolean;
  actions: DevicesActions;
}) {
  const { locale, t } = useI18n();
  const platformLabel = usePlatformLabel();
  const [confirmingKick, setConfirmingKick] = useState(false);
  const Icon =
    client.platform === "ios" || client.platform === "android"
      ? Smartphone
      : client.platform === "web"
        ? Globe
        : Monitor;
  const meta = [
    platformLabel(client.platform),
    client.online ? t("Online") : t("Offline"),
    client.isCurrent
      ? t("This device")
      : client.online
        ? t("Viewing now")
        : lastActiveText(client.lastSeenAt, locale, t),
  ].join(" · ");
  return (
    <div
      className={cn(
        "flex items-center gap-3 border-t border-black/[0.065] py-3 first:border-t-0 dark:border-white/[0.07]",
        !client.online && "opacity-55"
      )}
      data-device-client={client.sessionId}
    >
      <StatusDot online={client.online} />
      <span className="grid size-10 shrink-0 place-items-center rounded-[11px] bg-black/[0.045] text-foreground-secondary dark:bg-white/[0.07]">
        <Icon aria-hidden className="size-5" strokeWidth={1.7} />
      </span>
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13.5px] font-medium leading-[18px] text-foreground">
          {client.label}
        </div>
        <div className="mt-px break-words text-[12px] leading-4 text-foreground-secondary">{meta}</div>
      </div>
      {!client.isCurrent ? (
        confirmingKick ? (
          <button
            className={dangerButton}
            disabled={busy}
            onClick={() => {
              setConfirmingKick(false);
              actions.onKickClient(client.sessionId);
            }}
            type="button"
          >
            {t("Confirm kick")}
          </button>
        ) : (
          <button
            className={dangerButton}
            disabled={busy}
            onClick={() => setConfirmingKick(true)}
            type="button"
          >
            {t("Kick offline")}
          </button>
        )
      ) : null}
    </div>
  );
}

function MismatchBanner({
  mismatch,
  busy,
  actions,
}: {
  mismatch: DeviceMismatch;
  busy: boolean;
  actions: DevicesActions;
}) {
  const { t } = useI18n();
  const labels = useCapabilityLabels(null);
  const missing =
    mismatch.missingCapability in labels
      ? labels[mismatch.missingCapability as keyof DeviceCapabilities]
      : mismatch.missingCapability;
  return (
    <div
      className="mt-3 rounded-[14px] border border-emerald-500/35 bg-emerald-200/40 px-4 py-3 text-[13px] leading-[1.55] text-emerald-950 backdrop-blur-md dark:border-emerald-400/40 dark:bg-emerald-500/20 dark:text-emerald-100"
      data-device-mismatch={mismatch.id}
      role="status"
    >
      <p>
        <strong className="font-semibold">{t("Capability mismatch")}</strong>
        {": "}
        {t(
          "“{task}” was meant for “{machine}”, but that computer has no {capability} capability, so the task was not sent.",
          { task: mismatch.humanLabel, machine: mismatch.machineLabel, capability: missing }
        )}
      </p>
      {!mismatch.redispatchable ? (
        <p className="mt-1 opacity-80">
          {t("This task cannot be redispatched; cancel it and send it again.")}
        </p>
      ) : null}
      <div className="mt-2 flex flex-wrap gap-2">
        {(mismatch.redispatchable ? mismatch.alternatives : []).map((alternative) => (
          <button
            className="rounded-full bg-emerald-500 px-3.5 py-1.5 text-[12.5px] leading-4 text-white outline-none transition-opacity hover:opacity-85 focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50"
            disabled={busy}
            key={alternative.machineId}
            onClick={() => actions.onRedispatchMismatch(mismatch.id, alternative.machineId)}
            type="button"
          >
            {t("Redispatch to {name}", { name: alternative.label })}
          </button>
        ))}
        <button
          className="rounded-full bg-white/60 px-3.5 py-1.5 text-[12.5px] leading-4 text-emerald-950 outline-none transition-colors hover:bg-white/80 focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50 dark:bg-white/15 dark:text-emerald-100 dark:hover:bg-white/25"
          disabled={busy}
          onClick={() => actions.onDismissMismatch(mismatch.id)}
          type="button"
        >
          {t("Cancel task")}
        </button>
      </div>
    </div>
  );
}

/** Presentational page, split from fetching so the three states render in tests. */
export function DevicesPageView({
  data,
  busy = false,
  actions,
}: {
  data: DevicesData;
  busy?: boolean;
  actions: DevicesActions;
}) {
  const { t } = useI18n();
  const platformLabel = usePlatformLabel();
  const { center, nodes, clients, mismatches } = data;
  return (
    <div data-devices-page="">
      <p className="-mt-4 mb-1 px-2 text-[12px] leading-4 text-foreground-secondary">
        {t("The center, execution nodes and interface clients at a glance.")}
      </p>

      <SectionLabel>{t("Center")}</SectionLabel>
      <SettingsGroup>
        <div className="flex items-center gap-3 py-3" data-device-center="">
          <StatusDot online={center.online} />
          <span className="grid size-10 shrink-0 place-items-center rounded-[11px] bg-black/[0.045] text-foreground-secondary dark:bg-white/[0.07]">
            <Server aria-hidden className="size-5" strokeWidth={1.7} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13.5px] font-medium leading-[18px] text-foreground">
              {center.label}
            </div>
            <div className="mt-px break-words text-[12px] leading-4 text-foreground-secondary">
              {[
                platformLabel(center.platform),
                center.online ? t("Online") : t("Offline"),
                center.botsRunning === 1
                  ? t("1 bot running")
                  : t("{count} bots running", { count: String(center.botsRunning) }),
              ].join(" · ")}
            </div>
            {center.capabilities.length ? (
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {center.capabilities.map((capability) => (
                  <span
                    className="rounded-full bg-black/[0.045] px-2 py-0.5 text-[11px] leading-4 text-foreground dark:bg-white/[0.07]"
                    key={capability}
                  >
                    {capability}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      </SettingsGroup>

      <SectionLabel>{t("Execution nodes")}</SectionLabel>
      {nodes.length ? (
        <SettingsGroup>
          {nodes.map((node) => (
            <NodeRow actions={actions} busy={busy} key={node.machineId} node={node} />
          ))}
        </SettingsGroup>
      ) : (
        <SettingsGroup>
          <div className="px-4 py-8 text-center" data-devices-empty="">
            <Laptop
              aria-hidden
              className="mx-auto mb-2 size-7 text-foreground-tertiary"
              strokeWidth={1.5}
            />
            <p className="text-[13px] font-medium text-foreground">
              {t("No execution nodes yet")}
            </p>
            <p className="mx-auto mt-1 max-w-[380px] text-[12px] leading-[1.6] text-foreground-secondary">
              {t(
                "Install OutcomeGo on a Mac or Windows computer and sign in — that computer becomes the bots' hands and shows up here."
              )}
            </p>
          </div>
        </SettingsGroup>
      )}

      {mismatches.map((mismatch) => (
        <MismatchBanner
          actions={actions}
          busy={busy}
          key={mismatch.id}
          mismatch={mismatch}
        />
      ))}

      <SectionLabel>{t("Interface clients")}</SectionLabel>
      {clients.length ? (
        <SettingsGroup>
          {clients.map((client) => (
            <ClientRow actions={actions} busy={busy} client={client} key={client.sessionId} />
          ))}
        </SettingsGroup>
      ) : (
        <SettingsGroup>
          <p className="py-3 text-[12px] text-foreground-secondary">
            {t("No interface clients yet.")}
          </p>
        </SettingsGroup>
      )}
    </div>
  );
}

export default function DevicesSettings() {
  const { t } = useI18n();
  const visible = useWindowVisible();
  const [data, setData] = useState<DevicesData | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    setData(await api.devices.list());
  }, []);
  useEffect(() => {
    if (!visible) return;
    void load().catch((e) => setError(clientErrorMessage(e, t("Could not load devices"))));
    const timer = setInterval(() => {
      void load().catch(() => {});
    }, 10_000);
    return () => clearInterval(timer);
  }, [load, visible, t]);
  const change = useCallback(
    async (action: () => Promise<unknown>) => {
      setBusy(true);
      setError(null);
      try {
        await action();
        await load();
      } catch (e) {
        setError(clientErrorMessage(e, t("Could not update devices")));
      } finally {
        setBusy(false);
      }
    },
    [load, t]
  );
  const actions: DevicesActions = {
    onRenameNode: (machineId, label) => void change(() => api.devices.renameNode(machineId, label)),
    onRevokeNode: (machineId) => void change(() => api.devices.revokeNode(machineId)),
    onEnableNode: (machineId) => void change(() => api.devices.setNodeEnabled(machineId, true)),
    onKickClient: (sessionId) => void change(() => api.devices.kickClient(sessionId)),
    onRedispatchMismatch: (id, machineId) =>
      void change(() => api.devices.redispatchMismatch(id, machineId)),
    onDismissMismatch: (id) => void change(() => api.devices.dismissMismatch(id)),
  };
  return (
    <>
      {data ? (
        <DevicesPageView actions={actions} busy={busy} data={data} />
      ) : !error ? (
        <p className="px-2 py-3 text-[12px] text-foreground-secondary" role="status">
          {t("Loading devices…")}
        </p>
      ) : null}
      {error ? (
        <p className="px-2 pt-3 text-[12px] text-red-600 dark:text-red-400" role="alert">
          {error}
        </p>
      ) : null}
    </>
  );
}
