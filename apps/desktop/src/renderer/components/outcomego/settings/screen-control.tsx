import { Check } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { isEnterpriseSpace } from "../../../client/auth";
import { useI18n } from "../../../lib/i18n";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../../ui/dialog";
import {
  InteractiveSwitch,
  SectionLabel,
  SettingsGroup,
  SettingsRow,
  settingsSecondaryButton,
} from "./ui";

type ScreenGrant = "screenRecording" | "accessibility";

export const SCREEN_PERMISSIONS_POLL_INTERVAL_MS = 1_500;

export const hasMissingScreenGrants = (
  permissions: OutcomeGoScreenPermissions | null
): boolean => !permissions || !permissions.screenRecording || !permissions.accessibility;

const sameScreenPermissions = (
  a: OutcomeGoScreenPermissions | null,
  b: OutcomeGoScreenPermissions
): boolean =>
  a !== null &&
  a.screenRecording === b.screenRecording &&
  a.accessibility === b.accessibility &&
  a.devTargetApp === b.devTargetApp;

const SCREEN_GRANT_ROWS: Array<{
  key: ScreenGrant;
  label: string;
  description: string;
  actionLabel: string;
}> = [
  {
    key: "screenRecording",
    label: "Screen Recording",
    description: "Lets bots capture screenshots of this Mac",
    actionLabel: "Open System Settings",
  },
  {
    key: "accessibility",
    label: "Accessibility",
    description: "Lets bots click, type, and scroll on this Mac",
    actionLabel: "Allow",
  },
];

type Translate = (key: string, values?: Record<string, string | number>) => string;

/** Returns whether this Mac should render the personal-space screen control settings section. */
export const shouldShowScreenControlSettings = (
  computer: Pick<OutcomeGoComputerSettings, "screenControlSupported">,
  enterprise: boolean = isEnterpriseSpace()
): boolean => !enterprise && computer.screenControlSupported === true;

/** Lists missing macOS screen-control grants in setup order. */
export const missingScreenGrants = (
  permissions: OutcomeGoScreenPermissions | null,
  t?: Translate
): string[] =>
  permissions
    ? SCREEN_GRANT_ROWS.filter((row) => !permissions[row.key]).map((row) =>
        t ? t(row.label) : row.label
      )
    : [];

/** macOS permission setup dialog for Screen Recording and Accessibility. */
export function ScreenPermissionsDialog({
  open,
  onOpenChange,
  onChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChange?: (permissions: OutcomeGoScreenPermissions) => void;
}) {
  const { t } = useI18n();
  const [permissions, setPermissions] = useState<OutcomeGoScreenPermissions | null>(null);
  const [pending, setPending] = useState<ScreenGrant | null>(null);
  const [failed, setFailed] = useState<Partial<Record<ScreenGrant, string>>>({});
  const [screenRecordingRequested, setScreenRecordingRequested] = useState(false);
  const permissionsRef = useRef<OutcomeGoScreenPermissions | null>(null);
  const inFlightRef = useRef(false);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  const apply = useCallback((value: OutcomeGoScreenPermissions | null) => {
    if (!value) return;
    if (value.screenRecording) setScreenRecordingRequested(false);
    if (sameScreenPermissions(permissionsRef.current, value)) return;
    permissionsRef.current = value;
    setPermissions(value);
    onChangeRef.current?.(value);
  }, []);

  const refresh = useCallback(() => {
    if (inFlightRef.current) return;
    const call = window.outcomego?.computer.screenPermissions?.();
    if (!call) return;
    inFlightRef.current = true;
    void call
      .then((value) => apply(value ?? null))
      .catch(() => {})
      .finally(() => {
        inFlightRef.current = false;
      });
  }, [apply]);

  useEffect(() => {
    if (!open) {
      setScreenRecordingRequested(false);
      return;
    }
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [open, refresh]);

  const shouldPoll = open && hasMissingScreenGrants(permissions);
  useEffect(() => {
    if (!shouldPoll) return;
    const timer = window.setInterval(refresh, SCREEN_PERMISSIONS_POLL_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [shouldPoll, refresh]);

  const requestGrant = async (key: ScreenGrant) => {
    setPending(key);
    setFailed((current) => ({ ...current, [key]: undefined }));
    try {
      const next = await window.outcomego?.computer.screenPermissions?.(key);
      apply(next ?? null);
      if (key === "screenRecording" && next?.screenRecording !== true) {
        setScreenRecordingRequested(true);
      }
    } catch {
      setFailed((current) => ({ ...current, [key]: t("Couldn't save. Try again.") }));
    } finally {
      setPending(null);
    }
  };

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent className="max-w-[440px] gap-0 rounded-[14px] p-6">
        <DialogTitle className="text-[15px] font-semibold">
          {t("Allow OutcomeGo to Control This Screen")}
        </DialogTitle>
        <DialogDescription className="mt-1 text-[13px]">
          {t(
            "OutcomeGo needs Screen Recording to capture your screen and Accessibility to click, type, and scroll when asked"
          )}
        </DialogDescription>
        <div className="mt-4 flex flex-col">
          {SCREEN_GRANT_ROWS.map((row) => {
            const granted = permissions?.[row.key] === true;
            const description =
              failed[row.key] ??
              (row.key === "screenRecording" && !granted && screenRecordingRequested
                ? t(
                    "Turn on Screen Recording in System Settings, then quit and reopen OutcomeGo for it to take effect."
                  )
                : t(row.description));
            return (
              <div
                className="flex min-h-[52px] items-center gap-4 border-t border-black/[0.065] py-2 first:border-t-0 dark:border-white/[0.07]"
                key={row.key}
              >
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] leading-[17px] text-foreground">{t(row.label)}</div>
                  <div
                    className="mt-px text-[12px] leading-4 text-foreground-secondary"
                    role={failed[row.key] ? "alert" : undefined}
                  >
                    {description}
                  </div>
                </div>
                {granted ? (
                  <span className="inline-flex items-center gap-1 text-[12px] text-foreground-secondary">
                    <Check aria-hidden className="size-3.5" strokeWidth={2.25} />
                    {t("Done")}
                  </span>
                ) : (
                  <button
                    aria-label={
                      row.key === "screenRecording"
                        ? t("Open System Settings for {name}", { name: t(row.label) })
                        : t("Allow {name}", { name: t(row.label) })
                    }
                    className="inline-flex h-7 shrink-0 items-center rounded-[8px] bg-[var(--control-accent)] px-3 text-[12px] font-medium text-white disabled:opacity-50"
                    disabled={!permissions || pending !== null}
                    onClick={() => void requestGrant(row.key)}
                    type="button"
                  >
                    {t(row.actionLabel)}
                  </button>
                )}
              </div>
            );
          })}
        </div>
        {permissions?.devTargetApp && hasMissingScreenGrants(permissions) ? (
          <p className="mt-3 rounded-[8px] bg-black/[0.04] px-3 py-2 text-[12px] leading-4 text-foreground-secondary dark:bg-white/[0.06]">
            {t(
              "Development mode: grant permissions to {app} (or the terminal running it) in System Settings, not the installed OutcomeGo app.",
              { app: permissions.devTargetApp }
            )}
          </p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

/** Opens the screen permissions dialog when a bot call fails due to a missing macOS grant. */
export function ScreenGrantsPrompt() {
  const [open, setOpen] = useState(false);
  useEffect(
    () =>
      window.outcomego?.computer.onScreenGrantsNeeded?.(() => {
        if (!isEnterpriseSpace()) setOpen(true);
      }),
    []
  );
  if (isEnterpriseSpace()) return null;
  return <ScreenPermissionsDialog onOpenChange={setOpen} open={open} />;
}

/** Personal-space settings for HostScreen: master switch, macOS permissions, and stop/resume control. */
export function ScreenControlSettings({
  computer,
  onComputerChange,
}: {
  computer: OutcomeGoComputerSettings;
  onComputerChange: (value: OutcomeGoComputerSettings) => void;
}) {
  const { t } = useI18n();
  const visible = shouldShowScreenControlSettings(computer);
  const [permissions, setPermissions] = useState<OutcomeGoScreenPermissions | null>(null);
  const [screenState, setScreenState] = useState<OutcomeGoScreenSessionState>("idle");
  const [saving, setSaving] = useState<"enabled" | "state" | null>(null);
  const [failed, setFailed] = useState<"enabled" | "state" | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);

  const notifyMachinesChanged = () =>
    window.dispatchEvent(new Event("outcomego:machines-changed"));

  useEffect(() => {
    if (!visible) return;
    const refresh = () => {
      void window.outcomego?.computer
        .screenPermissions?.()
        .then((value) => {
          if (!value) {
            setPermissions(null);
            return;
          }
          setPermissions((current) => {
            if (current && !sameScreenPermissions(current, value)) {
              notifyMachinesChanged();
            }
            return value;
          });
        })
        .catch(() => {});
      void window.outcomego?.computer
        .screenState?.()
        .then((value) => {
          if (value) setScreenState(value);
        })
        .catch(() => {});
    };
    refresh();
    const unsubscribe = window.outcomego?.computer.onScreenStateChanged?.(setScreenState);
    window.addEventListener("focus", refresh);
    return () => {
      unsubscribe?.();
      window.removeEventListener("focus", refresh);
    };
  }, [visible]);

  if (!visible) return null;

  const enabled = computer.screenControlEnabled === true;
  const missing = missingScreenGrants(permissions, t);

  const setEnabled = async (screenControlEnabled: boolean) => {
    setSaving("enabled");
    setFailed(null);
    try {
      onComputerChange(await window.outcomego!.computer.update({ screenControlEnabled }));
      notifyMachinesChanged();
      if (screenControlEnabled) {
        const current = await window.outcomego!.computer.screenPermissions?.().catch(() => null);
        if (current) setPermissions(current);
        if (missingScreenGrants(current ?? null).length > 0) setDialogOpen(true);
      }
    } catch {
      setFailed("enabled");
    } finally {
      setSaving(null);
    }
  };

  const resume = async () => {
    setSaving("state");
    setFailed(null);
    try {
      const next = await window.outcomego?.computer.resumeScreenControl?.();
      if (next) setScreenState(next);
    } catch {
      setFailed("state");
    } finally {
      setSaving(null);
    }
  };

  const stop = async () => {
    setSaving("state");
    setFailed(null);
    try {
      const next = await window.outcomego?.computer.stopScreenControl?.();
      if (next) setScreenState(next);
    } catch {
      setFailed("state");
    } finally {
      setSaving(null);
    }
  };

  return (
    <>
      <SectionLabel>{t("Screen control")}</SectionLabel>
      <SettingsGroup>
        <SettingsRow
          title={t("Allow bots to control this Mac's screen")}
          description={
            failed === "enabled"
              ? t("Couldn't save. Try again.")
              : t(
                  "Lets bots view screenshots and operate apps on this Mac. Screenshots are sent to your model and kept in the conversation."
                )
          }
          control={
            <InteractiveSwitch
              label={t("Allow bots to control this Mac's screen")}
              checked={enabled}
              disabled={saving !== null}
              onChange={(value) => void setEnabled(value)}
            />
          }
        />
        {enabled ? (
          <SettingsRow
            title={t("macOS permissions")}
            description={
              !permissions
                ? t("Loading…")
                : missing.length
                  ? t("Needs {grants}", { grants: missing.join(", ") })
                  : t("Screen Recording and Accessibility are allowed")
            }
            control={
              <button
                className={settingsSecondaryButton}
                disabled={!permissions}
                onClick={() => setDialogOpen(true)}
                type="button"
              >
                {missing.length ? t("Set up") : t("Review")}
              </button>
            }
          />
        ) : null}
        {enabled && screenState === "stopped" ? (
          <SettingsRow
            title={t("Screen control is stopped")}
            description={
              failed === "state"
                ? t("Couldn't save. Try again.")
                : t(
                    "You stopped bot control on this Mac. Resume when you want to allow it again."
                  )
            }
            control={
              <button
                className={settingsSecondaryButton}
                disabled={saving !== null}
                onClick={() => void resume()}
                type="button"
              >
                {t("Resume")}
              </button>
            }
          />
        ) : null}
        {enabled && screenState === "active" ? (
          <SettingsRow
            title={t("Bot is controlling this Mac")}
            description={t("Press Esc twice or click Stop to interrupt immediately")}
            control={
              <button
                className={settingsSecondaryButton}
                disabled={saving !== null}
                onClick={() => void stop()}
                type="button"
              >
                {t("Stop")}
              </button>
            }
          />
        ) : null}
      </SettingsGroup>
      <ScreenPermissionsDialog
        onChange={(value) => {
          setPermissions(value);
          notifyMachinesChanged();
        }}
        onOpenChange={setDialogOpen}
        open={dialogOpen}
      />
    </>
  );
}
