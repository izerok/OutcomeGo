import { withDefaultScheme } from "@outcomego/client-core/http";
import {
  ArrowRight,
  ArrowRightLeft,
  Building2,
  Check,
  HardDrive,
  Play,
  RotateCw,
  ScrollText,
  Square,
  Stethoscope,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  canOpenLocalNetworkSettings,
  changeServer as forgetServer,
  getActiveSpace,
  getSavedSpaces,
  getSpaceDisplayName,
  isLocalNetworkDeniedError,
  openLocalNetworkSettings,
  selectPendingSpace,
  switchToSpace,
  testServerConnection,
} from "../../../client/auth";
import { API_BASE } from "../../../client/http";
import { isHostedWebMode, saveConfiguredApiBase } from "../../../client/runtime-url";
import { cn } from "../../../lib/cn";
import { useI18n } from "../../../lib/i18n";
import type { LocalServerStatus } from "../../../lib/local-deploy-contract";
import {
  canDeleteLocalData,
  isLocalServer,
  serverStateLabel,
} from "../../../lib/server-location";
import { serverAddressProblem } from "../../../lib/server-address";
import { reloadInto } from "../first-run-shell";
import { AutostartSection } from "./local-service/autostart-section";
import { ContainersPanel } from "./local-service/containers-panel";
import { IconActionButton } from "./local-service/icon-action-button";
import { ProxySection } from "./local-service/proxy-section";
import { ResourcesSection } from "./local-service/resources-section";
import { SectionLabel, SettingsGroup, settingsInput, settingsSecondaryButton } from "./ui";

const engineKindLabel = (kind: string | undefined): string => {
  if (kind === "managed-wsl") return "Managed WSL 2";
  if (kind === "managed-lima") return "Managed Lima VM";
  if (kind === "external") return "External Docker Engine";
  return "Local container engine";
};

const stackDotClass = (state: LocalServerStatus["stack"]["state"] | undefined): string => {
  if (state === "running") return "bg-emerald-500";
  if (state === "starting" || state === "updating") return "bg-amber-500";
  if (state === "unhealthy") return "bg-red-500";
  return "bg-foreground-tertiary";
};

export const canShowServerLocationSwitcher = (
  hostedWeb: boolean = isHostedWebMode(),
  supportsLocalServices: boolean = Boolean(
    globalThis.window?.outcomego?.localServer?.status &&
      ["win32", "darwin"].includes(globalThis.window?.outcomego?.platform ?? "")
  ),
  localStackState?: LocalServerStatus["stack"]["state"]
): boolean =>
  !hostedWeb &&
  supportsLocalServices &&
  Boolean(localStackState && localStackState !== "not-installed");

export default function ServerLocationSettings() {
  const { t } = useI18n();
  const bridge = window.outcomego?.localServer;
  const supportsLocalServices = Boolean(
    bridge?.status && ["win32", "darwin"].includes(window.outcomego?.platform ?? "")
  );
  const hostedWeb = isHostedWebMode();
  const [snapshot, setSnapshot] = useState<LocalServerStatus>();
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState(false);
  const [issueMessage, setIssueMessage] = useState<string | null>(null);
  const [localNetworkBlocked, setLocalNetworkBlocked] = useState(false);
  const [copiedDiag, setCopiedDiag] = useState(false);
  const [address, setAddress] = useState("");
  const [connectToEnterprise, setConnectToEnterprise] = useState(false);
  const [mode, setMode] = useState<"remove" | "switch" | null>(null);
  const activeSpace = getActiveSpace();
  const savedSpaces = getSavedSpaces().filter(
    (entry) => entry.partitionHash !== activeSpace.partitionHash
  );
  const [permanent, setPermanent] = useState(false);
  const [word, setWord] = useState("");

  const refreshStatus = useCallback(async () => {
    if (!supportsLocalServices || !bridge?.status) return;
    try {
      const value = await bridge.status();
      setSnapshot(value);
    } catch {
      setIssue(true);
    }
  }, [bridge, supportsLocalServices]);

  useEffect(() => {
    if (!supportsLocalServices || !bridge?.status) return;
    let current = true;
    void bridge.status().then((value) => {
      if (current) setSnapshot(value);
    }).catch(() => {
      if (current) setIssue(true);
    });
    return () => {
      current = false;
    };
  }, [bridge, supportsLocalServices]);

  if (!canShowServerLocationSwitcher(hostedWeb, supportsLocalServices, snapshot?.stack.state)) {
    return null;
  }
  const local = supportsLocalServices && isLocalServer(API_BASE, snapshot?.apiPort ?? null);
  const state = supportsLocalServices ? snapshot?.stack.state : undefined;
  const working = busy || state === "starting" || state === "removing" || state === "updating";
  const engineKind = supportsLocalServices ? snapshot?.engine?.engine?.kind : undefined;
  const installed = Boolean(supportsLocalServices && local && state && state !== "not-installed");

  const run = async (operation: () => Promise<LocalServerStatus>) => {
    if (working) return;
    setBusy(true);
    setIssue(false);
    setIssueMessage(null);
    setLocalNetworkBlocked(false);
    try {
      setSnapshot(await operation());
      setMode(null);
    } catch {
      setIssue(true);
    } finally {
      setBusy(false);
    }
  };

  const changeServer = async (value: string, expectedSpaceOverride?: "personal" | "enterprise") => {
    if (working || !value.trim()) return;
    setBusy(true);
    setIssue(false);
    setIssueMessage(null);
    setLocalNetworkBlocked(false);
    const expectedSpace = expectedSpaceOverride ?? (connectToEnterprise ? "enterprise" : "personal");
    try {
      const problem = serverAddressProblem(value);
      if (problem) throw new Error(problem);
      const connection = await testServerConnection(withDefaultScheme(value), { expectedSpace });
      await selectPendingSpace({
        spaceKind: connection.spaceKind ?? expectedSpace,
        serverUrl: connection.baseUrl,
        enterpriseId: connection.space?.enterpriseId ?? null,
        enterpriseName: connection.space?.enterpriseName ?? null,
      });
      saveConfiguredApiBase(localStorage, connection.baseUrl);
      reloadInto(connection.baseUrl);
    } catch (cause) {
      setIssue(true);
      if (isLocalNetworkDeniedError(cause)) {
        setLocalNetworkBlocked(true);
        setIssueMessage(
          cause instanceof Error && cause.message
            ? cause.message
            : t(
                "macOS may be blocking local network access. Turn on OutcomeGo in System Settings → Privacy & Security → Local Network, then try again."
              )
        );
      } else if (cause instanceof Error && cause.message) {
        setIssueMessage(cause.message);
      }
    } finally {
      setBusy(false);
    }
  };

  const copyDiagnostics = async () => {
    if (!bridge?.diagnostics) return;
    try {
      const text = await bridge.diagnostics();
      await navigator.clipboard.writeText(text);
      setCopiedDiag(true);
      setTimeout(() => setCopiedDiag(false), 2000);
    } catch {
      setIssue(true);
    }
  };

  const remove = (purgeData: boolean) => {
    if (!bridge?.remove) return Promise.resolve();
    return run(async () => {
      const next = await bridge.remove({ purgeData });
      await forgetServer();
      return next;
    });
  };

  const subtitle = supportsLocalServices
    ? [
        state ? t(serverStateLabel(state)) : t("Checking server…"),
        local && engineKind ? t(engineKindLabel(engineKind)) : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : activeSpace.serverUrl || API_BASE;

  const primaryTitle = supportsLocalServices
    ? t(local ? "On this computer" : "Remote server")
    : getSpaceDisplayName(activeSpace, t);

  return (
    <section
      aria-label={t(local ? "Local service management" : "Server location")}
      className="my-7"
      data-settings-anchor="local-services"
    >
      <SectionLabel>{t(local ? "Local service management" : "Server location")}</SectionLabel>
      <SettingsGroup>
        <div className="flex min-h-[54px] items-center justify-between gap-4 py-2.5">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span
                className={cn(
                  "size-2 shrink-0 rounded-full",
                  supportsLocalServices ? stackDotClass(state) : "bg-emerald-500"
                )}
              />
              <span className="truncate text-[13px] font-medium text-foreground">
                {primaryTitle}
              </span>
            </div>
            <div className="mt-0.5 truncate pl-4 text-[12px] text-foreground-secondary">
              {subtitle}
            </div>
            {installed && snapshot?.directory ? (
              <div
                className="mt-0.5 truncate pl-4 font-mono text-[11px] text-foreground-tertiary"
                title={snapshot.directory}
              >
                {t("Data directory: {directory}", { directory: snapshot.directory })}
              </div>
            ) : null}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {installed && bridge ? (
              <>
                <IconActionButton
                  disabled={working}
                  icon={
                    state === "running" ? (
                      <Square className="fill-current" size={11} />
                    ) : (
                      <Play className="fill-current" size={12} />
                    )
                  }
                  label={t(state === "running" ? "Stop local services" : "Start local services")}
                  onClick={() => void run(state === "running" ? bridge.stop : bridge.start)}
                  variant={state === "running" ? "danger" : "default"}
                />
                {bridge.restart ? (
                  <IconActionButton
                    disabled={working || (state !== "running" && state !== "unhealthy")}
                    icon={<RotateCw className={working ? "animate-spin" : ""} size={14} />}
                    label={t("Restart local services")}
                    onClick={() => void run(() => bridge.restart!())}
                  />
                ) : null}
                {bridge.openLogsFolder ? (
                  <IconActionButton
                    disabled={working}
                    icon={<ScrollText size={14} />}
                    label={t("Open logs folder")}
                    onClick={() => void bridge.openLogsFolder?.()}
                  />
                ) : null}
                <IconActionButton
                  disabled={working}
                  icon={copiedDiag ? <Check size={14} /> : <Stethoscope size={14} />}
                  label={t(copiedDiag ? "Copied" : "Copy diagnostics")}
                  onClick={() => void copyDiagnostics()}
                />
              </>
            ) : null}

            <IconActionButton
              active={mode === "switch"}
              disabled={working}
              icon={<ArrowRightLeft size={14} />}
              label={t("Switch server")}
              onClick={() => setMode(mode === "switch" ? null : "switch")}
            />

            {installed ? (
              <IconActionButton
                active={mode === "remove"}
                disabled={working}
                icon={<Trash2 size={14} />}
                label={t("Remove local services")}
                onClick={() => {
                  setMode(mode === "remove" ? null : "remove");
                  setPermanent(false);
                  setWord("");
                }}
                variant="danger"
              />
            ) : null}
          </div>
        </div>

        {mode === "switch" ? (
          <form
            className="space-y-2 border-t border-black/[0.065] py-2.5 dark:border-white/[0.07]"
            onSubmit={(event) => {
              event.preventDefault();
              void changeServer(address);
            }}
          >
            <label className="flex cursor-pointer items-center gap-2 text-[12px] text-foreground-secondary">
              <input
                checked={connectToEnterprise}
                data-enterprise-toggle=""
                disabled={working}
                onChange={(event) => {
                  setConnectToEnterprise(event.target.checked);
                  setIssue(false);
                  setIssueMessage(null);
                }}
                type="checkbox"
              />
              <Building2 aria-hidden="true" className="size-3.5" />
              <span>{t("Connect to Enterprise")}</span>
            </label>
            <div className="flex items-center gap-2">
              {!connectToEnterprise && !local && snapshot?.apiPort && snapshot.stack.state === "running" ? (
                <IconActionButton
                  disabled={working}
                  icon={<HardDrive size={13} />}
                  label={t("Use local server")}
                  onClick={() => void changeServer(`http://127.0.0.1:${snapshot.apiPort}`, "personal")}
                />
              ) : null}
              <input
                aria-label={connectToEnterprise ? t("Enterprise Hub address") : t("Server address")}
                className={`${settingsInput} flex-1`}
                onChange={(event) => setAddress(event.target.value)}
                placeholder={connectToEnterprise ? "https://hub.company.example" : "https://example.com"}
                value={address}
              />
              <IconActionButton
                disabled={working || !address.trim()}
                icon={<ArrowRight size={13} />}
                label={t("Connect")}
                type="submit"
                variant="primary"
              />
              <IconActionButton
                icon={<X size={13} />}
                label={t("Cancel")}
                onClick={() => setMode(null)}
              />
            </div>
            {savedSpaces.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                {savedSpaces.slice(0, 4).map((space) => (
                  <button
                    className={settingsSecondaryButton}
                    disabled={working}
                    key={space.partitionHash}
                    onClick={() => {
                      if (working) return;
                      setBusy(true);
                      setIssue(false);
                      setIssueMessage(null);
                      void switchToSpace(space)
                        .catch((cause: unknown) => {
                          setIssue(true);
                          setIssueMessage(
                            cause instanceof Error
                              ? cause.message
                              : t("Could not verify that space. Please try again.")
                          );
                        })
                        .finally(() => setBusy(false));
                    }}
                    type="button"
                  >
                    {getSpaceDisplayName(space, t)}
                  </button>
                ))}
              </div>
            ) : null}
          </form>
        ) : null}

        {mode === "remove" && local ? (
          <div className="space-y-2.5 border-t border-black/[0.065] py-3 text-[12px] dark:border-white/[0.07]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-foreground-secondary">
                <input
                  checked={permanent}
                  onChange={(event) => setPermanent(event.target.checked)}
                  type="checkbox"
                />
                <span>{t("Permanently delete local data")}</span>
              </label>
              <div className="flex items-center gap-1.5">
                {!permanent ? (
                  <button
                    className={settingsSecondaryButton}
                    disabled={working}
                    onClick={() => void remove(false)}
                    type="button"
                  >
                    {t("Remove services and keep data")}
                  </button>
                ) : null}
                <IconActionButton
                  icon={<X size={13} />}
                  label={t("Cancel")}
                  onClick={() => setMode(null)}
                />
              </div>
            </div>
            {permanent ? (
              <div className="flex items-center gap-2">
                <input
                  aria-label={t("This cannot be undone. Type DELETE to confirm.")}
                  className={`${settingsInput} flex-1`}
                  id="remove-local-confirmation"
                  onChange={(event) => setWord(event.target.value)}
                  placeholder={t("This cannot be undone. Type DELETE to confirm.")}
                  value={word}
                />
                <IconActionButton
                  disabled={working || !canDeleteLocalData(permanent, word)}
                  icon={<Trash2 size={13} />}
                  label={t("Permanently delete local data")}
                  onClick={() => void remove(true)}
                  variant="danger"
                />
              </div>
            ) : null}
          </div>
        ) : null}
      </SettingsGroup>

      {issue ? (
        <p className="mt-2 px-2 text-[12px] text-red-600 dark:text-red-400" role="alert">
          {issueMessage ?? t("The local service operation did not finish.")}
          {localNetworkBlocked && canOpenLocalNetworkSettings() ? (
            <>
              {" "}
              <button
                className="underline underline-offset-2 hover:opacity-80"
                onClick={() => void openLocalNetworkSettings()}
                type="button"
              >
                {t("Open Local Network Settings")}
              </button>
            </>
          ) : null}
        </p>
      ) : null}

      {installed && bridge ? (
        <>
          <ContainersPanel
            busy={working}
            onAfterRestart={() => void refreshStatus()}
            onStartStack={() => void run(bridge.start)}
            stackState={state}
          />
          <AutostartSection busy={working} />
          <ResourcesSection busy={working} onApplied={() => void refreshStatus()} />
          <ProxySection
            busy={working}
            engineKind={engineKind}
            onApplied={() => void refreshStatus()}
          />
        </>
      ) : null}
    </section>
  );
}
