import type {
  BrowserProfileMode,
  CloudComputerOsFamily,
  CloudComputerTelemetryItem,
  EnterpriseComputerImageUpdateItem,
  ExecutionEnvironmentView,
  PersonalComputerTestResult,
} from "@outcomego/contracts";
import { OutcomeGoClientError } from "@outcomego/client-core";
import { clientErrorMessage } from "@outcomego/product-core/redaction";
import { MoreHorizontal, SlidersHorizontal } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { isEnterpriseSpace } from "../../../client/auth";
import { api } from "../../../client/outcomego-api";
import { isHostedWebMode } from "../../../client/runtime-url";
import { useI18n } from "../../../lib/i18n";
import { requestErrorMessage } from "../../../lib/request-errors";
import { isWindowVisible, WINDOW_VISIBILITY_EVENT } from "../../../lib/window-visibility";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../../ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../../ui/dropdown-menu";
import { IconActionButton } from "./local-service/icon-action-button";
import {
  SectionLabel,
  SettingsGroup,
  SettingsIntro,
  SettingsRow,
  settingsInput,
  settingsPrimaryButton,
  settingsSecondaryButton,
} from "./ui";

const BrowserNetworkSettings = lazy(() => import("./browser-network"));
const ComputerSettings = lazy(() => import("./computer"));
const ComputerNetworkPolicyDialog = lazy(() =>
  import("./computer-network-policy").then((module) => ({
    default: module.ComputerNetworkPolicyDialog,
  }))
);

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
  if (lifecycleState === "ready" && status === "ready") return "bg-emerald-400";
  if (lifecycleState === "provisioning" || status === "starting" || lifecycleState === "draining")
    return "bg-amber-400";
  return "bg-red-400";
};

const statusText = (
  status: string,
  lifecycleState: string,
  t: (key: string) => string
): string => {
  if (lifecycleState === "ready" && status === "ready") return t("Online");
  if (lifecycleState === "provisioning" || status === "starting") return t("Provisioning");
  if (lifecycleState === "draining") return t("Draining");
  if (lifecycleState === "frozen") return t("Frozen");
  if (lifecycleState === "degraded" || status === "degraded") return t("Degraded");
  return t("Offline");
};

export interface CloudComputerOsPresentation {
  name: string;
  family: CloudComputerOsFamily;
  archLabel: string | null;
}

const normalizeArchLabel = (arch: string | null | undefined): string | null => {
  const raw = arch?.trim().toLowerCase();
  if (!raw) return null;
  if (raw === "x64" || raw === "amd64") return "x86_64";
  if (raw === "arm64" || raw === "aarch64") return "ARM64";
  return raw;
};

/** Pure helper shared by UI and tests to derive display OS info for a cloud computer card. */
export function resolveCloudComputerOsPresentation(
  computer: Pick<ExecutionEnvironmentView, "capabilities">,
  telemetry?: CloudComputerTelemetryItem | null,
  t: (key: string) => string = (key) => key
): CloudComputerOsPresentation {
  if (telemetry?.os?.name) {
    return {
      name: telemetry.os.name,
      family: telemetry.os.family,
      archLabel: normalizeArchLabel(telemetry.os.arch),
    };
  }
  const caps = computer.capabilities ?? {};
  const rawOs =
    typeof caps.osName === "string" && caps.osName.trim()
      ? caps.osName.trim()
      : typeof caps.os === "string" && caps.os.trim()
        ? caps.os.trim()
        : null;
  const rawArch = typeof caps.arch === "string" ? caps.arch : null;
  if (rawOs) {
    const lower = rawOs.toLowerCase();
    const family: CloudComputerOsFamily = lower.includes("ubuntu")
      ? "ubuntu"
      : lower.includes("debian")
        ? "debian"
        : lower.includes("alpine")
          ? "alpine"
          : lower.includes("fedora") || lower.includes("centos") || lower.includes("rhel")
            ? "fedora"
            : lower.includes("arch")
              ? "arch"
              : lower.includes("mac") || lower.includes("darwin")
                ? "macos"
                : lower.includes("win")
                  ? "windows"
                  : "linux";
    return {
      name: rawOs,
      family,
      archLabel: normalizeArchLabel(rawArch),
    };
  }
  const hasDesktop = caps.graphical === true || caps.fileManager === "thunar";
  return {
    name: hasDesktop ? t("Linux Desktop") : "Linux",
    family: "linux",
    archLabel: normalizeArchLabel(rawArch),
  };
}

const formatCompactBytes = (bytes: number): string => {
  if (!Number.isFinite(bytes) || bytes < 0) return "0G";
  const gib = bytes / 1024 ** 3;
  if (gib >= 100) return `${Math.round(gib)}G`;
  if (gib >= 1) return `${gib.toFixed(1).replace(/\.0$/, "")}G`;
  const mib = Math.max(1, Math.round(bytes / 1024 ** 2));
  return `${mib}M`;
};

const formatUsedOverTotal = (used: number | null, total: number | null): string | null => {
  if (used === null || total === null || !Number.isFinite(used) || !Number.isFinite(total) || total <= 0) {
    return null;
  }
  return `${formatCompactBytes(used)}/${formatCompactBytes(total)}`;
};

const screenThemeByOs = (family: CloudComputerOsFamily): string => {
  switch (family) {
    case "ubuntu":
      return "from-[#2d142c] via-[#1f1629] to-[#12111d]";
    case "debian":
      return "from-[#1e1526] via-[#151a2c] to-[#0f1320]";
    case "macos":
      return "from-[#132238] via-[#17263f] to-[#0e1525]";
    case "windows":
      return "from-[#0e2340] via-[#122a4d] to-[#0c192d]";
    case "fedora":
      return "from-[#10243d] via-[#162a47] to-[#0e1726]";
    default:
      return "from-[#131d2d] via-[#162033] to-[#0d121d]";
  }
};

function OsEmblem({ family }: { family: CloudComputerOsFamily }) {
  if (family === "windows") {
    return (
      <svg aria-hidden="true" className="size-3.5 text-sky-300" viewBox="0 0 24 24" fill="currentColor">
        <path d="M3 5.5 11 4.4v7.1H3V5.5Zm9.5-1.3L21 3v8.5h-8.5V4.2ZM3 12.8h8v7.1l-8-1.1v-6Zm9.5 0H21V21l-8.5-1.2v-7Z" />
      </svg>
    );
  }
  if (family === "ubuntu") {
    return (
      <svg aria-hidden="true" className="size-3.5 text-orange-300" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9">
        <circle cx="12" cy="12" r="6.5" />
        <circle cx="12" cy="4.2" r="1.7" fill="currentColor" stroke="none" />
        <circle cx="5.2" cy="15.8" r="1.7" fill="currentColor" stroke="none" />
        <circle cx="18.8" cy="15.8" r="1.7" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  if (family === "debian") {
    return (
      <svg aria-hidden="true" className="size-3.5 text-rose-300" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round">
        <path d="M12.5 19.5c-4.5 0-8-3.4-8-7.8 0-4.1 3.3-7.2 7.5-7.2 3.8 0 6.8 2.8 6.8 6.3 0 2.9-2.2 5-5 5-2.3 0-4-1.6-4-3.7 0-1.7 1.3-3 3-3 1.3 0 2.3.9 2.3 2.1" />
      </svg>
    );
  }
  if (family === "macos") {
    return (
      <svg aria-hidden="true" className="size-3.5 text-sky-200" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <rect x="3.5" y="4.5" width="17" height="15" rx="3" />
        <path d="M8.5 10.5h.01M15.5 10.5h.01M8.5 14.5c1 1.2 2.2 1.8 3.5 1.8s2.5-.6 3.5-1.8" />
      </svg>
    );
  }
  // Default Linux / terminal-desktop emblem
  return (
    <svg aria-hidden="true" className="size-3.5 text-emerald-300" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
      <path d="m7.5 10 2.5 2-2.5 2" />
      <path d="M12.5 14h4" />
    </svg>
  );
}

function ResourceMeter({
  label,
  percent,
  detail,
}: {
  label: string;
  percent: number | null;
  detail?: string | null;
}) {
  const clamped =
    percent === null || !Number.isFinite(percent)
      ? null
      : Math.round(Math.max(0, Math.min(100, percent)));
  const barTone =
    clamped === null
      ? "bg-foreground-tertiary/30"
      : clamped < 70
        ? "bg-emerald-500"
        : clamped < 90
          ? "bg-amber-500"
          : "bg-red-500";
  const textTone =
    clamped === null
      ? "text-foreground-tertiary"
      : clamped < 70
        ? "text-foreground"
        : clamped < 90
          ? "text-amber-600 dark:text-amber-400"
          : "text-red-600 dark:text-red-400";

  return (
    <div className="min-w-0" title={detail ? `${label}: ${detail}` : undefined}>
      <div className="flex items-baseline justify-between gap-0.5 text-[10px]">
        <span className="truncate text-foreground-secondary">{label}</span>
        <span className={`shrink-0 font-medium tabular-nums ${textTone}`}>
          {clamped === null ? "—" : `${clamped}%`}
        </span>
      </div>
      <div className="mt-1 h-[3px] w-full overflow-hidden rounded-full bg-black/[0.08] dark:bg-white/[0.1]">
        <div
          className={`h-full rounded-full transition-[width] duration-300 ease-out ${barTone}`}
          style={{ width: clamped === null ? "0%" : `${Math.max(clamped > 0 ? 6 : 0, clamped)}%` }}
        />
      </div>
    </div>
  );
}

function CloudComputerMonitorCard({
  computer,
  telemetry,
  enterprise,
  testResult,
  testing,
  deleting,
  onOpenAdvanced,
  onTest,
  onSetDefault,
  onEdit,
  onDelete,
}: {
  computer: ExecutionEnvironmentView;
  telemetry: CloudComputerTelemetryItem | null;
  enterprise: boolean;
  testResult?: PersonalComputerTestResult;
  testing: boolean;
  deleting: boolean;
  onOpenAdvanced: () => void;
  onTest: () => void;
  onSetDefault: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { t } = useI18n();
  const os = resolveCloudComputerOsPresentation(computer, telemetry, t);
  const resources = telemetry?.resources ?? null;
  const hasTelemetry =
    resources !== null &&
    (resources.cpuPercent !== null ||
      resources.memoryPercent !== null ||
      resources.diskPercent !== null);

  return (
    <article className="flex flex-col overflow-hidden rounded-[12px] border border-black/[0.08] bg-black/[0.025] transition-colors hover:border-black/[0.15] dark:border-white/[0.09] dark:bg-[#161616] dark:hover:border-white/[0.18]">
      {/* Compact Monitor Stage */}
      <div className="flex flex-col items-center bg-gradient-to-b from-black/[0.03] to-black/[0.065] px-2.5 pb-2 pt-2.5 dark:from-white/[0.035] dark:to-white/[0.015]">
        {/* Monitor Bezel */}
        <div className="w-full max-w-[170px] overflow-hidden rounded-[7px] border-[2px] border-[#262a33] bg-[#0e1117] shadow-[0_6px_14px_-5px_rgba(0,0,0,0.42)] dark:border-[#343946]">
          {/* Screen Canvas */}
          <div
            className={`relative flex aspect-[16/10] flex-col justify-between overflow-hidden bg-gradient-to-br p-1.5 text-white ${screenThemeByOs(os.family)}`}
          >
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_22%_12%,rgba(255,255,255,0.14),transparent_55%)]"
            />
            {/* Top bar inside screen */}
            <div className="relative z-10 flex items-center justify-between gap-1">
              <span className="inline-flex items-center gap-1 rounded-full bg-black/40 px-1.5 py-px text-[9px] font-medium leading-tight text-white/90 ring-1 ring-white/10">
                <span
                  className={`size-1.5 shrink-0 rounded-full ${statusTone(
                    computer.status,
                    computer.lifecycleState
                  )}`}
                />
                <span>{statusText(computer.status, computer.lifecycleState, t)}</span>
              </span>
              {computer.isDefault ? (
                <span className="rounded-full bg-white/15 px-1.5 py-px text-[9px] font-medium leading-tight text-white/95 ring-1 ring-white/15">
                  {t("Default")}
                </span>
              ) : null}
            </div>

            {/* Center OS identity */}
            <div className="relative z-10 my-auto flex flex-col items-center gap-1 px-1 text-center">
              <div className="grid size-6 place-items-center rounded-[7px] bg-white/[0.09] ring-1 ring-white/15">
                <OsEmblem family={os.family} />
              </div>
              <div
                className="w-full truncate text-[11px] font-semibold leading-tight tracking-tight text-white/95"
                title={os.name}
              >
                {os.name}
              </div>
            </div>

            {/* Mini taskbar / dock inside screen */}
            <div className="relative z-10 flex items-center justify-center">
              <div className="inline-flex max-w-full items-center gap-1 rounded-full bg-black/35 px-2 py-px text-[9px] leading-tight text-white/75 ring-1 ring-white/10">
                <span className="truncate">
                  {t("{count} bound bots", { count: computer.boundBotCount })}
                </span>
                {os.archLabel ? (
                  <>
                    <span aria-hidden="true" className="text-white/35">
                      ·
                    </span>
                    <span className="shrink-0">{os.archLabel}</span>
                  </>
                ) : null}
              </div>
            </div>
          </div>
        </div>
        {/* Monitor Neck & Base Stand */}
        <div
          aria-hidden="true"
          className="h-2 w-6 bg-gradient-to-b from-[#343944] to-[#9aa1ae] dark:from-[#3d424e] dark:to-[#272b34]"
        />
        <div
          aria-hidden="true"
          className="h-[4px] w-14 rounded-full bg-gradient-to-r from-[#b4bac6] via-[#e4e8ef] to-[#b4bac6] dark:from-[#282d37] dark:via-[#4d5566] dark:to-[#282d37]"
        />
      </div>

      {/* Computer Identity & Controls */}
      <div className="flex flex-1 flex-col gap-1.5 px-2.5 py-2">
        <div className="min-w-0">
          <div className="truncate text-[12px] font-semibold leading-tight text-foreground" title={computer.name}>
            {computer.name}
          </div>
          {!enterprise && computer.endpointUrl ? (
            <div
              className="mt-0.5 truncate font-mono text-[10px] text-foreground-secondary"
              title={computer.endpointUrl}
            >
              {computer.endpointUrl}
            </div>
          ) : null}
          {computer.notes ? (
            <div className="mt-0.5 truncate text-[10px] text-foreground-tertiary" title={computer.notes}>
              {computer.notes}
            </div>
          ) : null}
        </div>

        {testResult ? (
          <div
            className={
              testResult.healthy
                ? "truncate text-[10px] text-emerald-700 dark:text-emerald-300"
                : "truncate text-[10px] text-red-600 dark:text-red-400"
            }
            title={testResult.healthy ? undefined : testResult.error ?? undefined}
          >
            {testResult.healthy
              ? t("Connected ({ms} ms)", { ms: testResult.latencyMs })
              : testResult.error || t("Connection failed")}
          </div>
        ) : null}

        <div className="mt-auto flex items-center gap-1 pt-0.5">
          <button
            className="inline-flex h-6 min-w-0 flex-1 items-center justify-center gap-1 rounded-[6px] bg-black/[0.06] px-2 text-[11px] font-normal text-foreground transition-colors hover:bg-black/[0.1] dark:bg-white/[0.09] dark:hover:bg-white/[0.14]"
            onClick={onOpenAdvanced}
            type="button"
          >
            <SlidersHorizontal className="size-3 shrink-0" />
            <span className="truncate">{t("Advanced settings")}</span>
          </button>
          {!enterprise ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  aria-label={t("More actions for {name}", { name: computer.name })}
                  className="grid size-6 shrink-0 place-items-center rounded-[6px] bg-black/[0.06] text-foreground-secondary transition-colors hover:bg-black/[0.1] hover:text-foreground dark:bg-white/[0.09] dark:hover:bg-white/[0.14]"
                  type="button"
                >
                  <MoreHorizontal className="size-3.5" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem disabled={testing} onSelect={onTest}>
                  {testing ? t("Testing…") : t("Test connection")}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={onEdit}>{t("Edit")}</DropdownMenuItem>
                {!computer.isDefault ? (
                  <>
                    <DropdownMenuItem onSelect={onSetDefault}>
                      {t("Set as default")}
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      className="text-destructive focus:text-destructive"
                      disabled={deleting}
                      onSelect={onDelete}
                    >
                      {t("Delete")}
                    </DropdownMenuItem>
                  </>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
      </div>

      {/* Resource Usage Footer */}
      <div className="border-t border-black/[0.065] bg-black/[0.02] px-2.5 py-2 dark:border-white/[0.07] dark:bg-white/[0.02]">
        <div className="flex items-center justify-between gap-1 text-[9.5px] text-foreground-tertiary">
          <span className="truncate">{t("Resource usage")}</span>
          <span className="inline-flex shrink-0 items-center gap-1">
            <span
              className={`size-1.5 rounded-full ${hasTelemetry ? "bg-emerald-500" : "bg-foreground-tertiary/50"}`}
            />
            <span>{hasTelemetry ? t("Live") : t("unavailable")}</span>
          </span>
        </div>
        <div className="mt-1 grid grid-cols-3 gap-1.5">
          <ResourceMeter label={t("CPU")} percent={resources?.cpuPercent ?? null} />
          <ResourceMeter
            label={t("RAM")}
            percent={resources?.memoryPercent ?? null}
            detail={formatUsedOverTotal(
              resources?.memoryUsedBytes ?? null,
              resources?.memoryTotalBytes ?? null
            )}
          />
          <ResourceMeter
            label={t("Disk")}
            percent={resources?.diskPercent ?? null}
            detail={formatUsedOverTotal(
              resources?.diskUsedBytes ?? null,
              resources?.diskTotalBytes ?? null
            )}
          />
        </div>
      </div>
    </article>
  );
}

function CloudComputerDisplaySection({ computerId }: { computerId: string }) {
  const { t } = useI18n();
  const [display, setDisplay] = useState({ width: 1280, height: 800 });
  const [displaySaved, setDisplaySaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setDisplaySaved(false);
    setError(null);
    void api
      .computerDisplay(computerId)
      .then((value) => {
        if (active) setDisplay(value);
      })
      .catch((cause) => {
        if (active) setError(clientErrorMessage(cause, t("Could not load display settings")));
      });
    return () => {
      active = false;
    };
  }, [computerId, t]);

  return (
    <section aria-label={t("Box display")} className="mt-6">
      <SectionLabel>{t("Box display")}</SectionLabel>
      <SettingsGroup>
        <form
          className="py-3"
          onSubmit={(event) => {
            event.preventDefault();
            setBusy(true);
            setError(null);
            void api
              .saveComputerDisplay(display, computerId)
              .then((saved) => {
                setDisplay(saved);
                setDisplaySaved(true);
              })
              .catch((cause) => {
                setError(clientErrorMessage(cause, t("Could not update computers")));
              })
              .finally(() => setBusy(false));
          }}
        >
          <div className="flex flex-wrap items-center gap-2 text-[12.5px]">
            <span className="mr-auto">{t("Box display")}</span>
            <input
              aria-label={t("Box display width")}
              className={`${settingsInput} w-20`}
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
              className={`${settingsInput} w-20`}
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
            <button className={settingsSecondaryButton} disabled={busy} type="submit">
              {t("Save display")}
            </button>
          </div>
          {error ? (
            <p role="alert" className="mt-1.5 text-[12px] text-red-600 dark:text-red-400">
              {error}
            </p>
          ) : null}
          <p className="mt-1.5 text-[12px] leading-4 text-foreground-secondary">
            {displaySaved ? `${t("Saved")}. ` : ""}
            {t(
              "Applies to newly opened box desktops. Restart an existing box desktop to apply it there."
            )}
          </p>
        </form>
      </SettingsGroup>
    </section>
  );
}

function CloudComputerAdvancedDialog({
  computer,
  telemetry,
  enterprise,
  onClose,
}: {
  computer: ExecutionEnvironmentView | null;
  telemetry: CloudComputerTelemetryItem | null;
  enterprise: boolean;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [policyOpen, setPolicyOpen] = useState(false);

  useEffect(() => {
    setPolicyOpen(false);
  }, [computer?.id]);

  if (!computer) return null;
  const os = resolveCloudComputerOsPresentation(computer, telemetry, t);
  const subtitleParts = [
    os.name,
    !enterprise && computer.endpointUrl ? computer.endpointUrl : null,
    computer.browserProfileMode === "isolated"
      ? t("Isolated browser profile")
      : t("Shared browser profile"),
  ].filter(Boolean);

  return (
    <>
      <Dialog
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
        open={Boolean(computer)}
      >
        <DialogContent className="max-h-[84vh] max-w-[660px] gap-0 overflow-y-auto p-6">
          <DialogHeader className="mb-4">
            <DialogTitle className="text-[15px]">
              {`${computer.name} · ${t("Advanced settings")}`}
            </DialogTitle>
            <DialogDescription className="text-[12px]">
              {subtitleParts.join(" · ")}
            </DialogDescription>
          </DialogHeader>

          <Suspense fallback={null}>
            <BrowserNetworkSettings className="my-0" computerId={computer.id} />
          </Suspense>

          <section aria-label={t("Cloud computer firewall")} className="mt-6">
            <SectionLabel>{t("Cloud computer firewall")}</SectionLabel>
            <SettingsGroup>
              <SettingsRow
                title={t("Private network access")}
                description={t(
                  "Choose whether the cloud computer can reach LAN services and manage TCP exceptions."
                )}
                control={
                  <IconActionButton
                    icon={<SlidersHorizontal size={13} />}
                    label={t("Manage")}
                    onClick={() => setPolicyOpen(true)}
                  />
                }
              />
            </SettingsGroup>
          </section>

          <CloudComputerDisplaySection computerId={computer.id} />
        </DialogContent>
      </Dialog>

      <Suspense fallback={null}>
        <ComputerNetworkPolicyDialog
          computerId={computer.id}
          computerName={computer.name}
          onOpenChange={setPolicyOpen}
          open={policyOpen}
        />
      </Suspense>
    </>
  );
}

export default function CloudComputersSettings() {
  const { t } = useI18n();
  const enterprise = isEnterpriseSpace();
  const showLocalComputer = !isHostedWebMode() && Boolean(window.outcomego?.computer);
  const [advancedComputerId, setAdvancedComputerId] = useState<string | null>(null);
  const [computers, setComputers] = useState<ExecutionEnvironmentView[]>([]);
  const [telemetryById, setTelemetryById] = useState<Record<string, CloudComputerTelemetryItem>>({});
  const [visible, setVisible] = useState(isWindowVisible);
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

  useEffect(() => {
    const update = () => setVisible(isWindowVisible());
    window.addEventListener(WINDOW_VISIBILITY_EVENT, update);
    update();
    return () => window.removeEventListener(WINDOW_VISIBILITY_EVENT, update);
  }, []);

  useEffect(() => {
    if (!visible || computers.length === 0) return;
    let disposed = false;
    let pending = false;
    let controller: AbortController | undefined;

    const refreshTelemetry = async () => {
      if (pending) return;
      pending = true;
      controller = new AbortController();
      const timeout = window.setTimeout(() => controller?.abort(), 4_500);
      try {
        const res = await api.getExecutionEnvironmentTelemetry(controller.signal);
        if (!disposed) {
          const map: Record<string, CloudComputerTelemetryItem> = {};
          for (const item of res.items) {
            map[item.computerId] = item;
          }
          setTelemetryById(map);
        }
      } catch {
        // Never substitute backend host metrics; leave unavailable until the cloud computer reports its own telemetry.
        if (!disposed) {
          setTelemetryById({});
        }
      } finally {
        window.clearTimeout(timeout);
        pending = false;
      }
    };

    void refreshTelemetry();
    const timer = window.setInterval(() => void refreshTelemetry(), 5_000);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      controller?.abort();
    };
  }, [computers, visible]);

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

      <div data-settings-anchor="browser-network">
        {loading ? (
          <SettingsGroup>
            <SettingsRow title={t("Loading cloud computers…")} control={null} />
          </SettingsGroup>
        ) : computers.length === 0 ? (
          <SettingsGroup>
            <SettingsRow
              title={t("No cloud computers available")}
              description={
                enterprise
                  ? t("Contact your enterprise administrator to allocate a cloud computer.")
                  : t("Add a cloud computer to get started.")
              }
              control={null}
            />
          </SettingsGroup>
        ) : (
          <div className="grid grid-cols-1 gap-3 min-[480px]:grid-cols-2 min-[740px]:grid-cols-3">
            {computers.map((computer) => (
              <CloudComputerMonitorCard
                key={computer.id}
                computer={computer}
                telemetry={telemetryById[computer.id] ?? null}
                enterprise={enterprise}
                testResult={testResults[computer.id]}
                testing={testingId === computer.id}
                deleting={deletingId === computer.id}
                onOpenAdvanced={() => setAdvancedComputerId(computer.id)}
                onTest={() => void handleTest(computer.id)}
                onSetDefault={() => void handleSetDefault(computer.id)}
                onEdit={() => openEditForm(computer)}
                onDelete={() => void handleDelete(computer, false)}
              />
            ))}
          </div>
        )}
      </div>

      <CloudComputerAdvancedDialog
        computer={computers.find((c) => c.id === advancedComputerId) ?? null}
        enterprise={enterprise}
        onClose={() => setAdvancedComputerId(null)}
        telemetry={advancedComputerId ? (telemetryById[advancedComputerId] ?? null) : null}
      />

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

      {showLocalComputer ? (
        <section className="my-7">
          <Suspense fallback={null}>
            <ComputerSettings />
          </Suspense>
        </section>
      ) : null}
    </>
  );
}
