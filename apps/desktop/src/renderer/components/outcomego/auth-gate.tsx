import {
  parseEnterpriseInviteUrl,
  type EnterpriseInviteTarget,
  type EnterprisePolicyState,
} from "@outcomego/contracts/space-access";
import { AlertTriangle, Building2, RefreshCw, ShieldAlert, WifiOff } from "lucide-react";
import type { ReactNode } from "react";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import {
  changeServer,
  isAddingServer,
  getActiveSpace,
  getSavedSpaces,
  getSpaceDisplayName,
  refreshAuthSession,
  selectPendingSpace,
  switchToSpace,
  testServerConnection,
} from "../../client/auth";
import { isHostedWebMode } from "../../client/runtime-url";
import { useAuthSession } from "../../hooks/use-auth-session";
import { OUTCOMEGO_DEEP_LINK_EVENT } from "../../lib/app-deep-links";
import { useI18n } from "../../lib/i18n";
import { getDesktopClientVersion } from "../../lib/space-partition";
import { LoadingOrb } from "../ui/loading-orb";
import { FirstRunShell, isFirstRun } from "./first-run-shell";
import type { VerifiedEnterpriseInviteTarget } from "./sign-in-flow";

// Sign-in screens load only when someone is signed out, keeping them out of every launch.
const SignInFlow = lazy(() => import("./sign-in-flow"));

interface PendingInviteState {
  raw: EnterpriseInviteTarget;
  status: "probing" | "verified" | "error";
  enterpriseId?: string | null;
  enterpriseName?: string | null;
  error?: string;
}

function Checking({ signedIn = false }: { signedIn?: boolean }) {
  const { t } = useI18n();
  // A first run shows setup's frame, so what comes next fades in on a frame that is already
  // there: the server check when someone is signed in, otherwise the sign-in screens.
  // Returning launches keep the plain spinner.
  if (isFirstRun()) return <FirstRunShell serverCheck={signedIn} />;
  return (
    <main
      aria-live="polite"
      className="grid h-screen place-items-center bg-background text-muted-foreground"
      role="status"
    >
      <div className="electron-window-drag-strip" />
      <LoadingOrb label={t("Checking session")} size={20} />
    </main>
  );
}

function EnterpriseInviteConfirmModal({
  invite,
  onCancel,
  onConfirm,
}: {
  invite: PendingInviteState;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useI18n();
  return (
    <div
      aria-modal="true"
      className="fixed inset-0 z-50 grid place-items-center bg-black/45 p-4 backdrop-blur-[2px]"
      role="dialog"
    >
      <div className="w-full max-w-[440px] rounded-2xl border border-border bg-background p-6 shadow-xl">
        <div className="flex items-center gap-2.5">
          <Building2 aria-hidden="true" className="size-5 text-foreground" />
          <h2 className="text-[16px] font-semibold text-foreground">
            {t("Join enterprise space")}
          </h2>
        </div>
        <p className="mt-2 text-[13px] text-muted-foreground">
          {invite.status === "probing"
            ? t("Verifying enterprise Hub before connecting…")
            : invite.status === "verified"
              ? t("Confirm you want to sign in to this enterprise space with an independent enterprise account.")
              : invite.error ??
                t("Could not verify this enterprise invite target. Refusing to connect.")}
        </p>
        <div className="mt-4 space-y-1 rounded-xl border border-border/70 bg-subtle/60 px-3.5 py-2.5 text-[12px]">
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">{t("Enterprise")}</span>
            <span className="font-medium text-foreground">
              {invite.status === "verified"
                ? invite.enterpriseName ?? t("Enterprise space")
                : invite.status === "probing"
                  ? t("Verifying…")
                  : t("Unverified")}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">{t("Hub address")}</span>
            <span className="truncate font-mono text-[11px] text-foreground">
              {invite.raw.hubUrl}
            </span>
          </div>
        </div>
        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            className="h-8 rounded-lg border border-border px-3 text-[13px] text-foreground hover:bg-hover"
            onClick={onCancel}
            type="button"
          >
            {t("Cancel")}
          </button>
          <button
            className="h-8 rounded-lg bg-foreground px-3.5 text-[13px] font-medium text-background hover:opacity-90 disabled:opacity-45"
            disabled={invite.status !== "verified"}
            onClick={onConfirm}
            type="button"
          >
            {t("Continue to sign in")}
          </button>
        </div>
      </div>
    </div>
  );
}

export interface EnterprisePolicyNoticeCopy {
  policyState: "restricted_expired" | "exiting";
  title: string;
  body: string;
}

export const enterprisePolicyNoticeFor = (
  policyState: EnterprisePolicyState | string | null | undefined
): EnterprisePolicyNoticeCopy | null => {
  if (policyState === "restricted_expired") {
    return {
      policyState: "restricted_expired",
      title: "Enterprise subscription expired — restricted mode",
      body: "This enterprise space is in a restricted state. Only approved operations are available. Contact your administrator to renew.",
    };
  }
  if (policyState === "exiting") {
    return {
      policyState: "exiting",
      title: "Enterprise space exiting",
      body: "This enterprise space is in an exit window. Contact your administrator about data export or bot handover.",
    };
  }
  return null;
};

function EnterprisePolicyNoticeBanner({
  enterpriseName,
  notice,
}: {
  enterpriseName: string | null | undefined;
  notice: EnterprisePolicyNoticeCopy;
}) {
  const { t } = useI18n();
  const hostedWeb = isHostedWebMode();
  const isExiting = notice.policyState === "exiting";

  return (
    <div
      className={
        isExiting
          ? "flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-[12px] text-foreground"
          : "flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-amber-500/35 bg-amber-500/12 px-4 py-2 text-[12px] text-foreground"
      }
      data-enterprise-policy-banner={notice.policyState}
      role="alert"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <AlertTriangle
          aria-hidden="true"
          className={
            isExiting
              ? "size-4 shrink-0 text-destructive"
              : "size-4 shrink-0 text-amber-600 dark:text-amber-400"
          }
        />
        <p className="min-w-0 truncate">
          <span className="font-semibold">
            {enterpriseName ? `${enterpriseName} · ` : ""}
            {t(notice.title)}
          </span>
          <span className="ml-2 text-muted-foreground">{t(notice.body)}</span>
        </p>
      </div>
      {!hostedWeb ? (
        <button
          className="h-6 shrink-0 rounded-md border border-border bg-background/80 px-2.5 text-[11px] font-medium text-foreground hover:bg-hover"
          onClick={() => void changeServer()}
          type="button"
        >
          {t("Switch space")}
        </button>
      ) : null}
    </div>
  );
}

function EnterpriseBlockingGate({
  auth,
}: {
  auth: ReturnType<typeof useAuthSession>;
}) {
  const { t } = useI18n();
  const hostedWeb = isHostedWebMode();
  const activeSpace = getActiveSpace();
  const savedSpaces = hostedWeb
    ? []
    : getSavedSpaces().filter((entry) => entry.partitionHash !== activeSpace.partitionHash);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);

  const isHostedUnknown = auth.errorCode === "hosted_space_unknown";
  const isPausedOffline = auth.status === "enterprise_paused_offline";
  const isInstanceBlocked =
    auth.errorCode === "enterprise_instance_capability_missing" ||
    auth.errorCode === "enterprise_instance_upgrade_required";

  const title = isHostedUnknown
    ? t("Unable to identify space")
    : isPausedOffline
      ? t("Enterprise space paused")
      : isInstanceBlocked
        ? t("Enterprise instance upgrade required")
        : t("Client upgrade required");

  const defaultBody = isHostedUnknown
    ? t(
        "Unable to confirm whether this hosted web endpoint is a personal or enterprise space. Check the address and service status."
      )
    : isPausedOffline
      ? t(
          "Enterprise Hub is currently unreachable. Enterprise actions are paused to protect workspace policies and will not switch to a personal server."
        )
      : isInstanceBlocked
        ? t(
            "Your enterprise employee instance must be upgraded before continuing. Contact your enterprise administrator."
          )
        : hostedWeb
          ? t(
              "This web client version is outdated or missing required enterprise capabilities. Reload to fetch the latest version."
            )
          : t(
              "This OutcomeGo client does not meet the enterprise space version or capability requirements. Upgrade to continue."
            );

  const triggerUpdateCheck = async () => {
    if (hostedWeb) {
      window.location.reload();
      return;
    }
    setCheckingUpdate(true);
    try {
      const result = await window.outcomego?.updates?.check();
      if (result?.status === "available") {
        await window.outcomego?.updates?.openDownload();
      }
    } finally {
      setCheckingUpdate(false);
    }
  };

  return (
    <main
      aria-live="assertive"
      className="grid min-h-screen place-items-center bg-background p-6 text-foreground"
      data-enterprise-gate={isHostedUnknown ? "hosted_space_unknown" : auth.status}
      role="alert"
    >
      <div className="electron-window-drag-strip" />
      <div className="w-full max-w-[460px] rounded-2xl border border-border bg-card p-6 shadow-sm">
        <div className="flex items-center gap-2.5">
          {isPausedOffline ? (
            <WifiOff aria-hidden="true" className="size-5 text-amber-600 dark:text-amber-400" />
          ) : (
            <ShieldAlert aria-hidden="true" className="size-5 text-destructive" />
          )}
          <h1 className="text-[17px] font-semibold">{title}</h1>
        </div>
        <p className="mt-2.5 text-[13px] leading-relaxed text-muted-foreground">
          {auth.error || defaultBody}
        </p>

        {activeSpace.spaceKind === "enterprise" ? (
          <div className="mt-4 space-y-1 rounded-xl border border-border/70 bg-subtle/50 px-3.5 py-2.5 text-[12px]">
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">{t("Space")}</span>
              <span className="font-medium">
                {activeSpace.enterpriseName ?? t("Enterprise space")}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">{t("Server")}</span>
              <span className="truncate font-mono text-[11px]">{activeSpace.serverUrl}</span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">{t("Client version")}</span>
              <span className="font-mono text-[11px]">{getDesktopClientVersion()}</span>
            </div>
          </div>
        ) : null}

        {auth.missingCapabilities && auth.missingCapabilities.length > 0 ? (
          <div className="mt-3 rounded-xl border border-destructive/20 bg-destructive/5 px-3.5 py-2.5 text-[12px]">
            <p className="font-medium text-destructive">{t("Missing required capabilities")}</p>
            <p className="mt-1 font-mono text-[11px] text-muted-foreground">
              {auth.missingCapabilities.join(", ")}
            </p>
          </div>
        ) : null}

        <div className="mt-5 flex flex-wrap items-center gap-2">
          {!isHostedUnknown && !isPausedOffline && !isInstanceBlocked ? (
            <button
              className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-foreground px-3.5 text-[13px] font-medium text-background hover:opacity-90 disabled:opacity-50"
              disabled={checkingUpdate}
              onClick={() => void triggerUpdateCheck()}
              type="button"
            >
              {hostedWeb ? t("Reload latest version") : t("Check for updates")}
            </button>
          ) : null}
          <button
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border px-3 text-[13px] hover:bg-hover"
            onClick={() => void refreshAuthSession()}
            type="button"
          >
            <RefreshCw aria-hidden="true" className="size-3.5" />
            {t("Retry")}
          </button>
          {!hostedWeb ? (
            <button
              className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border px-3 text-[13px] hover:bg-hover"
              onClick={() => void changeServer()}
              type="button"
            >
              {t("Switch space")}
            </button>
          ) : null}
        </div>

        {savedSpaces.length > 0 ? (
          <div className="mt-4 border-t border-border/60 pt-3">
            <p className="mb-1.5 text-[11px] font-medium text-muted-foreground">
              {t("Switch to a saved space")}
            </p>
            <div className="flex flex-wrap gap-1.5">
              {savedSpaces.slice(0, 4).map((space) => (
                <button
                  className="rounded-lg border border-border/80 px-2.5 py-1 text-[12px] hover:bg-hover"
                  key={space.partitionHash}
                  onClick={() =>
                    void switchToSpace(space, { allowExpiredSignIn: true }).catch(
                      (cause: unknown) =>
                        setSwitchError(
                          cause instanceof Error
                            ? cause.message
                            : t("Could not verify that space. Please try again.")
                        )
                    )
                  }
                  type="button"
                >
                  {getSpaceDisplayName(space, t)}
                </button>
              ))}
            </div>
            {switchError ? (
              <p className="mt-2 text-[12px] text-destructive" role="alert">
                {switchError}
              </p>
            ) : null}
          </div>
        ) : null}
      </div>
    </main>
  );
}

export function AuthGate({ children }: { children: ReactNode }) {
  const auth = useAuthSession();
  // Once shown, the sign-in screens stay mounted while a new session is being verified.
  // Adding a server starts signed in, so seed from the flag or the gate would
  // sit on Checking forever (the session never becomes signed-out).
  const [signingIn, setSigningIn] = useState(() => isAddingServer());
  const [pendingInvite, setPendingInvite] = useState<PendingInviteState | null>(null);
  const [confirmedInvite, setConfirmedInvite] =
    useState<VerifiedEnterpriseInviteTarget | null>(null);

  const handleInviteUrl = useCallback((url: string) => {
    const parsed = parseEnterpriseInviteUrl(url);
    if (!parsed) return;
    setPendingInvite({ raw: parsed, status: "probing" });
    void testServerConnection(parsed.hubUrl, { expectedSpace: "enterprise" })
      .then((result) => {
        setPendingInvite((current) =>
          current?.raw.hubUrl === parsed.hubUrl
            ? {
                raw: parsed,
                status: "verified",
                enterpriseId: result.space?.enterpriseId ?? null,
                enterpriseName: result.space?.enterpriseName ?? null,
              }
            : current
        );
      })
      .catch((cause) => {
        setPendingInvite((current) =>
          current?.raw.hubUrl === parsed.hubUrl
            ? {
                raw: parsed,
                status: "error",
                error: cause instanceof Error ? cause.message : undefined,
              }
            : current
        );
      });
  }, []);

  useEffect(() => {
    void refreshAuthSession();
  }, []);

  useEffect(() => {
    // Check current web URL for https://.../enterprise/join?... invite links.
    const currentHref = globalThis.window?.location?.href;
    if (currentHref && parseEnterpriseInviteUrl(currentHref)?.source === "web_link") {
      handleInviteUrl(currentHref);
    }
    // Drain cold-start deep link buffered by Electron main.
    void window.outcomego?.takePendingDeepLink?.().then((url) => {
      if (url) handleInviteUrl(url);
    });
    const onCustom = (event: Event) => {
      const url = (event as CustomEvent<{ url?: string }>).detail?.url;
      if (url) handleInviteUrl(url);
    };
    window.addEventListener(OUTCOMEGO_DEEP_LINK_EVENT, onCustom);
    const unsubscribe = window.outcomego?.onDeepLink?.((url) => {
      handleInviteUrl(url);
    });
    return () => {
      window.removeEventListener(OUTCOMEGO_DEEP_LINK_EVENT, onCustom);
      unsubscribe?.();
    };
  }, [handleInviteUrl]);

  useEffect(() => {
    if (auth.status === "signed-out" || auth.status === "revoked") setSigningIn(true);
  }, [auth.status]);

  const confirmPendingInvite = async () => {
    if (!pendingInvite || pendingInvite.status !== "verified") return;
    const verified: VerifiedEnterpriseInviteTarget = {
      hubUrl: pendingInvite.raw.hubUrl,
      enterpriseId: pendingInvite.enterpriseId ?? null,
      enterpriseName: pendingInvite.enterpriseName ?? null,
    };
    setPendingInvite(null);
    await selectPendingSpace({
      spaceKind: "enterprise",
      serverUrl: verified.hubUrl,
      enterpriseId: verified.enterpriseId,
      enterpriseName: verified.enterpriseName,
    });
    setConfirmedInvite(verified);
    setSigningIn(true);
  };

  const inviteModal = pendingInvite ? (
    <EnterpriseInviteConfirmModal
      invite={pendingInvite}
      onCancel={() => setPendingInvite(null)}
      onConfirm={() => void confirmPendingInvite()}
    />
  ) : null;

  // Hard-blocking gates for enterprise incompatibility, hosted_space_unknown, and offline pause.
  if (
    auth.errorCode === "hosted_space_unknown" ||
    auth.status === "capability_blocked" ||
    auth.status === "enterprise_paused_offline"
  ) {
    return (
      <>
        <EnterpriseBlockingGate auth={auth} />
        {inviteModal}
      </>
    );
  }

  if (auth.status === "authenticated" && !confirmedInvite && !isAddingServer()) {
    const isEnterprise =
      auth.spaceKind === "enterprise" || auth.spaceContext?.spaceKind === "enterprise";
    const policyNotice = isEnterprise
      ? enterprisePolicyNoticeFor(auth.spaceContext?.policyState ?? auth.policyState)
      : null;
    if (policyNotice) {
      return (
        <div className="flex h-screen flex-col overflow-hidden">
          <EnterprisePolicyNoticeBanner
            enterpriseName={auth.spaceContext?.enterpriseName ?? getActiveSpace().enterpriseName}
            notice={policyNotice}
          />
          <div className="min-h-0 flex-1 overflow-hidden [&>main]:h-full">{children}</div>
          {inviteModal}
        </div>
      );
    }
    return (
      <>
        {children}
        {inviteModal}
      </>
    );
  }
  if (!signingIn && !confirmedInvite) {
    return (
      <>
        <Checking signedIn={Boolean(auth.user)} />
        {inviteModal}
      </>
    );
  }
  return (
    <>
      <Suspense fallback={<Checking />}>
        <SignInFlow auth={auth} initialEnterpriseInvite={confirmedInvite} />
      </Suspense>
      {inviteModal}
    </>
  );
}
