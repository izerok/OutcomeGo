import { withDefaultScheme } from "@outcomego/client-core/http";
import type { SystemVersionView } from "@outcomego/contracts";
import type { SpaceKind } from "@outcomego/contracts/space-access";
import {
  Bot,
  Building2,
  Check,
  ChevronRight,
  Copy,
  Server,
  ShieldCheck,
  Sparkles,
  UserRound,
} from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import {
  canOpenLocalNetworkSettings,
  cancelAddServer,
  getAuthConfig,
  getServerSignOut,
  isAddingServer,
  listSavedServers,
  rememberCurrentServer,
  switchToSavedServer,
  getActiveSpace,
  getSavedSpaces,
  getSpaceDisplayName,
  isLocalNetworkDeniedError,
  openLocalNetworkSettings,
  refreshAuthSession,
  selectPendingSpace,
  serverSignOutNote,
  setupOwnerAccount,
  signIn,
  signInToServer,
  switchToSpace,
  testServerConnection,
} from "../../client/auth";
import { API_BASE } from "../../client/http";
import {
  CONFIGURED_API_BASE_KEY,
  isHostedWebMode,
  saveConfiguredApiBase,
} from "../../client/runtime-url";
import type { useAuthSession } from "../../hooks/use-auth-session";
import { authErrorMessage } from "../../lib/auth-error-message";
import { serverAddressProblem } from "../../lib/server-address";
import { useI18n } from "../../lib/i18n";
import { reloadInto } from "./first-run-shell";
import { changeScreen } from "./setup/screen-transition";
import {
  SetupDrawnCheck,
  SetupLayout,
  SetupLink,
  SetupPrimary,
  SetupSwap,
  useCopied,
  useSetupKeyboard,
} from "./setup/setup-layout";
import { RobotsVisual, TerminalVisual } from "./setup/sign-in-visuals";

type Stage = "welcome" | "endpoint" | "credentials" | "deploy";
type LocalServer = { url: string; username?: string };
const LocalDeployFlow = lazy(() => import("./local-deploy-flow"));

const INSTALL_COMMAND = "curl -fsSL https://github.com/jingyi0605/OutcomeGo/releases/latest/download/install.sh | sh";

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** Reads the release a server reports; the address already answered, so this is best effort. */
const serverVersion = async (baseUrl: string): Promise<string | null> => {
  try {
    const response = await fetch(`${baseUrl}/api/system/version`, {
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) return null;
    return ((await response.json()) as SystemVersionView).releaseVersion;
  } catch {
    return null;
  }
};

export interface VerifiedEnterpriseInviteTarget {
  hubUrl: string;
  enterpriseId?: string | null;
  enterpriseName?: string | null;
}

/** Welcome, server address, and sign-in: the first stage of setup, before an account exists here. */
export default function SignInFlow({
  auth,
  initialEnterpriseInvite,
}: {
  auth: ReturnType<typeof useAuthSession>;
  initialEnterpriseInvite?: VerifiedEnterpriseInviteTarget | null;
}) {
  const { t } = useI18n();
  const hostedWeb = isHostedWebMode();
  const activeSpace = getActiveSpace();
  const savedSpaces = hostedWeb ? [] : getSavedSpaces();
  const [connectToEnterprise, setConnectToEnterprise] = useState(
    Boolean(initialEnterpriseInvite || activeSpace.spaceKind === "enterprise")
  );
  const [targetSpace, setTargetSpace] = useState<{
    spaceKind: SpaceKind;
    enterpriseId?: string | null;
    enterpriseName?: string | null;
  }>(() =>
    initialEnterpriseInvite
      ? {
          spaceKind: "enterprise",
          enterpriseId: initialEnterpriseInvite.enterpriseId ?? null,
          enterpriseName: initialEnterpriseInvite.enterpriseName ?? null,
        }
      : {
          spaceKind: auth.spaceKind ?? activeSpace.spaceKind,
          enterpriseId: auth.spaceContext?.enterpriseId ?? activeSpace.enterpriseId,
          enterpriseName: auth.spaceContext?.enterpriseName ?? activeSpace.enterpriseName,
        }
  );
  const canDeploy = Boolean(
    !hostedWeb &&
      !connectToEnterprise &&
      window.outcomego?.localDeploy &&
      ["darwin", "win32"].includes(window.outcomego.platform)
  );
  // When the server signed this device out (for example, the sign-in expired partway through
  // setup), the account step opens for the same server and account and says why.
  const [signedOut] = useState(getServerSignOut);
  const [adding] = useState(isAddingServer);
  const [stage, setStage] = useState<Stage>(
    initialEnterpriseInvite || hostedWeb || signedOut || auth.status === "revoked"
      ? "credentials"
      : adding
        ? "endpoint"
        : "welcome"
  );
  const [direction, setDirection] = useState<"forward" | "back">("forward");
  // A server chosen before is offered again; otherwise the field starts empty with its example.
  const [serverUrl, setServerUrl] = useState(() =>
    initialEnterpriseInvite?.hubUrl ??
    (localStorage.getItem(CONFIGURED_API_BASE_KEY) ? API_BASE : "")
  );
  const [connectedApiBase, setConnectedApiBase] = useState(
    initialEnterpriseInvite?.hubUrl ?? API_BASE
  );
  const [username, setUsername] = useState(signedOut?.username ?? "");
  const [password, setPassword] = useState("");
  // Hosted web UI on a first-boot server: no owner exists yet, so the
  // credentials step becomes owner creation with the console setup code.
  // null while the config check is in flight.
  const [setupRequired, setSetupRequired] = useState<boolean | null>(hostedWeb ? null : false);
  const [confirmPassword, setConfirmPassword] = useState("");
  const [setupCode, setSetupCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [localNetworkBlocked, setLocalNetworkBlocked] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [localServer, setLocalServer] = useState<LocalServer | null>(null);
  const [savedServers, setSavedServers] = useState<SavedServerView[]>([]);
  useEffect(() => {
    if (hostedWeb) return;
    void listSavedServers().then(setSavedServers).catch(() => undefined);
  }, [hostedWeb]);
  const [showInstall, setShowInstall] = useState(false);
  const [stillTrying, setStillTrying] = useState(false);
  const [found, setFound] = useState<string | null>(null);
  const [installCopied, copyInstall] = useCopied();
  // Each connection attempt has a number; leaving the screen makes a late answer stale.
  const attempt = useRef(0);

  // Each step changes as a view transition, like the setup screens after sign-in.
  const goTo = (next: Stage, back = false) =>
    changeScreen(
      () => {
        setDirection(back ? "back" : "forward");
        setError(null);
        setLocalNetworkBlocked(false);
        setStage(next);
      },
      back ? "back" : "forward"
    );
  // Signing in to another server reloads the app; the panel's content eases out first so
  // the setup screens that follow feel like the next step rather than a restart.
  const [leaving, setLeaving] = useState(false);
  const leaveEndpoint = () => {
    attempt.current += 1;
    setConnecting(false);
    setStillTrying(false);
    setFound(null);
    goTo("welcome", true);
  };
  const leaveCredentials = () => {
    if (hostedWeb) return;
    setPassword("");
    goTo("endpoint", true);
  };
  useSetupKeyboard(
    stage === "credentials"
      ? hostedWeb
        ? undefined
        : leaveCredentials
      : stage === "endpoint"
        ? leaveEndpoint
        : undefined
  );

  useEffect(() => {
    if (auth.error) setError(auth.error);
  }, [auth.error]);

  useEffect(() => {
    if (!hostedWeb) return;
    let mounted = true;
    void getAuthConfig()
      .then((config) => {
        if (mounted) setSetupRequired(config.setupRequired === true);
      })
      .catch(() => {
        if (mounted) setSetupRequired(false);
      });
    return () => {
      mounted = false;
    };
  }, [hostedWeb]);

  useEffect(() => {
    // A saved server choice wins; otherwise offer the server installed on this computer.
    if (localStorage.getItem(CONFIGURED_API_BASE_KEY)) return;
    void window.outcomego?.localServer
      ?.detect()
      .then((server) => {
        if (!server) return;
        setLocalServer(server);
        setServerUrl(server.url);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    if (!canDeploy || signedOut || !window.outcomego?.localServer?.status) return;
    let mounted = true;
    void window.outcomego.localServer.status().then((status) => {
      if (mounted && status.awaiting) setStage(current => current === "welcome" ? "deploy" : current);
    }).catch(() => undefined);
    return () => { mounted = false; };
  }, [canDeploy, signedOut]);

  const submit = async () => {
    if (!username.trim() || !password || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      if (connectedApiBase === API_BASE && targetSpace.spaceKind === activeSpace.spaceKind) {
        await signIn(username, password);
        saveConfiguredApiBase(localStorage, connectedApiBase);
      } else {
        await signInToServer(connectedApiBase, username, password, targetSpace);
        // The configured base mirrors the active server only once sign-in
        // has succeeded; writing it earlier would strand the old session.
        saveConfiguredApiBase(localStorage, connectedApiBase);
        setLeaving(true);
        await new Promise((resolve) => window.setTimeout(resolve, 260));
        reloadInto(connectedApiBase);
      }
      setPassword("");
    } catch (cause) {
      setError(authErrorMessage(cause, t("Could not sign in to OutcomeGo")));
    } finally {
      setSubmitting(false);
    }
  };

  const submitSetup = async () => {
    if (!username.trim() || !password || !setupCode.trim() || submitting) return;
    if (password !== confirmPassword) {
      setError(t("Passwords do not match."));
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await setupOwnerAccount(username, password, setupCode.trim());
      setPassword("");
      setConfirmPassword("");
      setSetupCode("");
    } catch (cause) {
      const code =
        cause && typeof cause === "object" && "code" in cause
          ? String((cause as { code?: unknown }).code)
          : "";
      if (code === "setup_already_completed") {
        // Someone (or the console) created the owner first; sign in instead.
        setSetupRequired(false);
        setPassword("");
        setConfirmPassword("");
        setSetupCode("");
        setError(t("This server already has an owner account. Sign in instead."));
      } else if (code === "invalid_setup_token") {
        setError(t("The setup code is incorrect. Check the VM console and try again."));
      } else if (code === "setup_rate_limited") {
        setError(t("Too many setup attempts. Wait a few minutes and try again."));
      } else {
        setError(authErrorMessage(cause, t("Could not create the owner account")));
      }
    } finally {
      setSubmitting(false);
    }
  };

  const connectTo = async (
    address: string,
    knownUsername?: string,
    expectedSpaceOverride?: SpaceKind
  ) => {
    if (!address.trim() || connecting) return;
    const problem = serverAddressProblem(address);
    if (problem) {
      setLocalNetworkBlocked(false);
      setError(problem);
      return;
    }
    const expectedSpace: SpaceKind =
      expectedSpaceOverride ?? (connectToEnterprise ? "enterprise" : "personal");
    const candidate = withDefaultScheme(address);
    const id = ++attempt.current;
    const current = () => attempt.current === id;
    setConnecting(true);
    setError(null);
    setLocalNetworkBlocked(false);
    setFound(null);
    setStillTrying(false);
    // A slow answer usually means the wrong network; say so instead of a silent spinner.
    const slow = window.setTimeout(() => current() && setStillTrying(true), 4_000);
    try {
      const connection = await testServerConnection(candidate, { expectedSpace });
      // Back or Esc during the attempt cancelled it.
      if (!current()) return;
      const nextSpaceKind: SpaceKind = connection.spaceKind ?? expectedSpace;
      const nextTarget = {
        spaceKind: nextSpaceKind,
        enterpriseId: connection.space?.enterpriseId ?? null,
        enterpriseName: connection.space?.enterpriseName ?? null,
      };
      setTargetSpace(nextTarget);
      const serverChanged =
        connection.baseUrl !== API_BASE || nextSpaceKind !== activeSpace.spaceKind;
      await selectPendingSpace({
        spaceKind: nextSpaceKind,
        serverUrl: connection.baseUrl,
        enterpriseId: nextTarget.enterpriseId,
        enterpriseName: nextTarget.enterpriseName,
      });
      saveConfiguredApiBase(localStorage, connection.baseUrl);
      setServerUrl(connection.baseUrl);
      setConnectedApiBase(connection.baseUrl);
      if (connection.mode === "disabled" && nextSpaceKind === "personal") {
        await rememberCurrentServer("disabled", connection.baseUrl);
        if (serverChanged) reloadInto(connection.baseUrl);
        else await refreshAuthSession();
        return;
      }
      if (knownUsername) setUsername(knownUsername);
      if (stage === "endpoint") {
        const version = await serverVersion(connection.baseUrl);
        if (!current()) return;
        setFound(
          nextSpaceKind === "enterprise" && nextTarget.enterpriseName
            ? t("Found enterprise space: {name}", { name: nextTarget.enterpriseName })
            : version
              ? t("Found OutcomeGo {version}", { version })
              : t("Found OutcomeGo")
        );
        await new Promise((resolve) => window.setTimeout(resolve, 800));
        if (!current()) return;
      }
      goTo("credentials");
    } catch (cause) {
      if (!current()) return;
      if (stage !== "endpoint") goTo("endpoint");
      setLocalNetworkBlocked(isLocalNetworkDeniedError(cause));
      setError(authErrorMessage(cause, t("Could not connect to this OutcomeGo server")));
    } finally {
      window.clearTimeout(slow);
      if (current()) {
        setStillTrying(false);
        setConnecting(false);
      }
    }
  };

  if (stage === "deploy") {
    return <Suspense fallback={null}>
      <LocalDeployFlow onBack={() => goTo("welcome", true)} onConnect={async (result, secret) => {
        const connection = await testServerConnection(result.url, { expectedSpace: "personal" });
        await signInToServer(connection.baseUrl, result.username, secret, { spaceKind: "personal" });
        saveConfiguredApiBase(localStorage, connection.baseUrl);
        reloadInto(connection.baseUrl);
      }} />
    </Suspense>;
  }

  if (stage === "welcome") {
    return (
      <SetupLayout
        body={t(
          "Let's connect to your server and set up your first bot. It takes about two minutes."
        )}
        direction={direction}
        footer={
          <>
            <SetupPrimary busy={connecting}>{t(canDeploy ? "Connect to an existing server" : "Get started")}</SetupPrimary>
            {canDeploy ? <SetupLink onClick={() => goTo("deploy")}>{t("Deploy on this computer")}</SetupLink> : localServer || showInstall ? null : (
              <SetupLink onClick={() => setShowInstall(true)}>
                {t("I still need to install the server")}
              </SetupLink>
            )}
          </>
        }
        onSubmit={() => {
          if (localServer && !canDeploy) void connectTo(localServer.url, localServer.username);
          else goTo("endpoint");
        }}
        screenKey="welcome"
        stage={0}
        title={t("Welcome to OutcomeGo")}
        visual={<RobotsVisual />}
      >
        <ol className="setup-steps">
          <li>
            <Server aria-hidden="true" className="size-4" />
            <span>
              <strong>{t("Connect your server")}</strong>
              <small>{t(canDeploy ? "On this computer or on another server" : "The one you installed with the terminal")}</small>
            </span>
          </li>
          <li>
            <Sparkles aria-hidden="true" className="size-4" />
            <span>
              <strong>{t("Choose the AI you already have")}</strong>
              <small>{t("An AI subscription, an API, or a local model")}</small>
            </span>
          </li>
          <li>
            <Bot aria-hidden="true" className="size-4" />
            <span>
              <strong>{t("Meet your first bot")}</strong>
              <small>{t("Give it a name and a job")}</small>
            </span>
          </li>
        </ol>
        <p className="setup-assurance">
          <ShieldCheck aria-hidden="true" className="size-4" />
          {t("Your data stays on your own server, never on ours.")}
        </p>
        {localServer ? (
          <p className="setup-note" data-tone="success">
            <SetupDrawnCheck />
            {t("OutcomeGo is running on this computer.")}
          </p>
        ) : null}
        {showInstall ? (
          <div className="setup-install">
            <div>
              <code>{INSTALL_COMMAND}</code>
              <button
                aria-label={installCopied ? t("Copied") : t("Copy the install command")}
                onClick={() => copyInstall(INSTALL_COMMAND)}
                type="button"
              >
                <SetupSwap
                  active={installCopied}
                  off={<Copy aria-hidden="true" className="size-3.5" />}
                  on={
                    <>
                      <Check aria-hidden="true" className="size-3.5" /> {t("Copied")}
                    </>
                  }
                />
              </button>
            </div>
            {t("Run this on the computer that will host your bots, then come back here.")}
          </div>
        ) : null}
        {error ? (
          <p className="setup-note" data-tone="error" role="alert">
            {error}
            {localNetworkBlocked && canOpenLocalNetworkSettings() ? (
              <>
                {" "}
                <button
                  className="setup-link-inline"
                  onClick={() => void openLocalNetworkSettings()}
                  type="button"
                >
                  {t("Open Local Network Settings")}
                </button>
              </>
            ) : null}
          </p>
        ) : null}
      </SetupLayout>
    );
  }

  if (stage === "endpoint") {
    return (
      <SetupLayout
        body={
          connectToEnterprise
            ? t("Enter your enterprise Hub address provided by your administrator.")
            : t("Paste the address your terminal printed at the end of setup.")
        }
        direction={direction}
        footer={
          <>
            <SetupPrimary busy={connecting} disabled={!serverUrl.trim()}>
              {t("Connect")}
            </SetupPrimary>
            {adding ? (
              <SetupLink onClick={() => cancelAddServer()}>
                {t("Back to current server")}
              </SetupLink>
            ) : null}
          </>
        }
        onBack={leaveEndpoint}
        onSubmit={() => void connectTo(serverUrl)}
        screenKey="endpoint"
        stage={0}
        title={connectToEnterprise ? t("Connect to Enterprise") : t("Where's your server?")}
        visual={<TerminalVisual highlight="server" />}
      >
        {savedServers.length > 0 ? (
          <>
            <p className="setup-label">{t("Saved servers")}</p>
            <div className="setup-saved-servers">
              {savedServers.map((server) => (
                <button
                  className="setup-saved-server"
                  disabled={connecting}
                  key={server.id}
                  onClick={() => {
                    if (server.hasToken || server.mode === "disabled") {
                      setConnecting(true);
                      void switchToSavedServer(server).catch((cause: unknown) => {
                        setConnecting(false);
                        if (
                          cause instanceof Error &&
                          cause.message.includes("saved-sign-in-expired")
                        ) {
                          setError(
                            t("Your saved sign-in expired. Sign in again to reconnect.")
                          );
                          void connectTo(server.baseUrl, server.username);
                        } else {
                          setError(
                            authErrorMessage(
                              cause,
                              t("Could not connect to this OutcomeGo server")
                            )
                          );
                        }
                      });
                    } else {
                      void connectTo(server.baseUrl, server.username);
                    }
                  }}
                  type="button"
                >
                  <Server aria-hidden="true" className="size-4" />
                  <span>
                    <strong>{server.name}</strong>
                    <small>
                      {server.baseUrl}
                      {server.username ? ` · ${server.username}` : ""}
                    </small>
                  </span>
                </button>
              ))}
            </div>
          </>
        ) : null}
        <div
          aria-label={t("Space type")}
          className="setup-switch"
          data-enterprise-toggle=""
          data-value={connectToEnterprise ? "enterprise" : "personal"}
          role="radiogroup"
        >
          <i aria-hidden="true" />
          {(
            [
              { enterprise: false, label: "Personal space", Icon: UserRound },
              { enterprise: true, label: "Enterprise space", Icon: Building2 },
            ] as const
          ).map(({ enterprise, label, Icon }) => (
            <button
              aria-checked={connectToEnterprise === enterprise}
              disabled={connecting}
              key={label}
              onClick={() => {
                if (connectToEnterprise === enterprise) return;
                setConnectToEnterprise(enterprise);
                setError(null);
                setFound(null);
                setLocalNetworkBlocked(false);
              }}
              role="radio"
              type="button"
            >
              <Icon aria-hidden="true" className="size-4" />
              {t(label)}
            </button>
          ))}
        </div>
        <label className="setup-label" htmlFor="server-url">
          {connectToEnterprise ? t("Enterprise Hub address") : t("Server address")}
        </label>
        <input
          aria-describedby="server-hint"
          aria-invalid={Boolean(error)}
          autoCapitalize="none"
          autoComplete="url"
          // biome-ignore lint/a11y/noAutofocus: The address is the only thing this screen asks for.
          autoFocus
          aria-busy={connecting}
          className="setup-input"
          id="server-url"
          inputMode="url"
          onChange={(event) => {
            setServerUrl(event.target.value);
            setUsername("");
            setPassword("");
            setError(null);
            setLocalNetworkBlocked(false);
          }}
          placeholder={connectToEnterprise ? "https://hub.company.example" : "192.168.1.20:8787"}
          // Read-only, not disabled, while connecting, so focus stays put for keyboard users.
          readOnly={connecting}
          spellCheck={false}
          type="text"
          value={serverUrl}
        />
        <p
          aria-live={error ? undefined : "polite"}
          className="setup-note"
          data-tone={error ? "error" : found ? "success" : undefined}
          id="server-hint"
          role={error ? "alert" : undefined}
        >
          {error ? (
            <>
              {error}
              {localNetworkBlocked && canOpenLocalNetworkSettings() ? (
                <>
                  {" "}
                  <button
                    className="setup-link-inline"
                    onClick={() => void openLocalNetworkSettings()}
                    type="button"
                  >
                    {t("Open Local Network Settings")}
                  </button>
                </>
              ) : null}
            </>
          ) : found ? (
            <>
              <SetupDrawnCheck />
              {found}
            </>
          ) : stillTrying ? (
            t(
              "Still trying {address}… Make sure the server is on and you're on the same network or VPN.",
              { address: hostOf(withDefaultScheme(serverUrl)) }
            )
          ) : connectToEnterprise ? (
            t("Only enter your enterprise Hub URL. Employee instances are routed automatically.")
          ) : localServer ? (
            <>
              {t("Lost it? Run")} <code>outcomego status</code>{" "}
              {t("on your server, or")}{" "}
              <button
                className="setup-link-inline"
                onClick={() => void connectTo(localServer.url, localServer.username, "personal")}
                type="button"
              >
                {t("use this computer")}
              </button>
              {t(".")}
            </>
          ) : (
            <>
              {t("Lost it? Run")} <code>outcomego status</code> {t("on your server.")}
            </>
          )}
        </p>
        {savedSpaces.length > 0 ? (
          <section aria-label={t("Connected spaces")} className="setup-spaces">
            <h2>{t("Connected spaces")}</h2>
            <ul>
              {savedSpaces.slice(0, 4).map((space) => {
                const enterprise = space.spaceKind === "enterprise";
                const Icon = enterprise ? Building2 : UserRound;
                return (
                  <li key={space.partitionHash}>
                    <button
                      className="setup-space"
                      data-kind={enterprise ? "enterprise" : "personal"}
                      disabled={connecting}
                      onClick={() =>
                        void switchToSpace(space, { allowExpiredSignIn: true }).catch(
                          (cause: unknown) =>
                            setError(
                              cause instanceof Error
                                ? cause.message
                                : t("Could not verify that space. Please try again.")
                            )
                        )
                      }
                      type="button"
                    >
                      <span aria-hidden="true" className="setup-space-icon">
                        <Icon className="size-4" />
                      </span>
                      <span className="setup-space-text">
                        <strong>{getSpaceDisplayName(space, t)}</strong>
                        <small>
                          {[hostOf(space.serverUrl), space.userDisplayName]
                            .filter(Boolean)
                            .join(" · ")}
                        </small>
                      </span>
                      <ChevronRight aria-hidden="true" className="size-4" />
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}
      </SetupLayout>
    );
  }

  if (hostedWeb && setupRequired === null) {
    return (
      <SetupLayout
        body={t("Checking this server…")}
        direction={direction}
        footer={<SetupPrimary busy>{t("Sign in")}</SetupPrimary>}
        onSubmit={() => {}}
        screenKey="credentials-checking"
        stage={0}
        title={t("Sign in to your server")}
        visual={<TerminalVisual highlight="username" />}
      >
        <p className="setup-host" title={connectedApiBase}>
          <Server aria-hidden="true" className="size-3.5" />
          <span>{hostOf(connectedApiBase)}</span>
        </p>
      </SetupLayout>
    );
  }

  if (hostedWeb && setupRequired) {
    return (
      <SetupLayout
        body={t(
          "This server has no owner account yet. Create it here with the one-time setup code shown on the VM console."
        )}
        direction={direction}
        footer={
          <SetupPrimary
            busy={submitting}
            disabled={!username.trim() || !password || !confirmPassword || !setupCode.trim()}
          >
            {t("Create account")}
          </SetupPrimary>
        }
        onSubmit={() => void submitSetup()}
        screenKey="setup-owner"
        stage={0}
        title={t("Create your owner account")}
        visual={<TerminalVisual highlight="username" />}
      >
        <p className="setup-host" title={connectedApiBase}>
          <Server aria-hidden="true" className="size-3.5" />
          <span>{hostOf(connectedApiBase)}</span>
        </p>
        <label className="setup-label" htmlFor="setup-username">
          {t("Username")}
        </label>
        <input
          autoCapitalize="none"
          autoComplete="username"
          // biome-ignore lint/a11y/noAutofocus: Focus lands on the first field.
          autoFocus
          className="setup-input"
          id="setup-username"
          onChange={(event) => {
            setUsername(event.target.value);
            setError(null);
          }}
          placeholder={t("Username")}
          readOnly={submitting}
          spellCheck={false}
          value={username}
        />
        <label className="setup-label" htmlFor="setup-password">
          {t("Password")}
        </label>
        <input
          autoComplete="new-password"
          className="setup-input"
          id="setup-password"
          onChange={(event) => {
            setPassword(event.target.value);
            setError(null);
          }}
          placeholder={t("At least 8 characters")}
          readOnly={submitting}
          type="password"
          value={password}
        />
        <label className="setup-label" htmlFor="setup-confirm-password">
          {t("Confirm password")}
        </label>
        <input
          autoComplete="new-password"
          className="setup-input"
          id="setup-confirm-password"
          onChange={(event) => {
            setConfirmPassword(event.target.value);
            setError(null);
          }}
          placeholder={t("Confirm password")}
          readOnly={submitting}
          type="password"
          value={confirmPassword}
        />
        <label className="setup-label" htmlFor="setup-code">
          {t("Setup code")}
        </label>
        <input
          aria-describedby="setup-hint"
          aria-invalid={Boolean(error)}
          autoCapitalize="characters"
          autoComplete="one-time-code"
          className="setup-input"
          id="setup-code"
          onChange={(event) => {
            setSetupCode(event.target.value);
            setError(null);
          }}
          placeholder="XXXX-XXXX-XXXX-XXXX"
          readOnly={submitting}
          spellCheck={false}
          value={setupCode}
        />
        <p
          aria-live={error ? undefined : "polite"}
          className="setup-note"
          data-tone={error ? "error" : undefined}
          id="setup-hint"
          role={error ? "alert" : undefined}
        >
          {error ?? (
            <>
              {t("Lost the code? Log in on the VM console and run")}{" "}
              <code>sudo outcomego-setup-token</code>
              {t(".")}
            </>
          )}
        </p>
      </SetupLayout>
    );
  }

  const isEnterpriseTarget = targetSpace.spaceKind === "enterprise";
  return (
    <SetupLayout
      body={
        isEnterpriseTarget
          ? t("Sign in with your enterprise account.")
          : t("Use the account you created in the terminal.")
      }
      direction={direction}
      leaving={leaving}
      footer={
        <SetupPrimary busy={submitting} disabled={!username.trim() || !password}>
          {t("Sign in")}
        </SetupPrimary>
      }
      onBack={hostedWeb ? undefined : leaveCredentials}
      onSubmit={() => void submit()}
      screenKey="credentials"
      stage={0}
      title={
        isEnterpriseTarget
          ? targetSpace.enterpriseName
            ? t("Sign in to {enterprise}", { enterprise: targetSpace.enterpriseName })
            : t("Sign in to Enterprise")
          : t("Sign in to your server")
      }
      visual={<TerminalVisual highlight="username" />}
    >
      <p className="setup-host" title={connectedApiBase}>
        <Server aria-hidden="true" className="size-3.5" />
        <span>
          {isEnterpriseTarget
            ? `${targetSpace.enterpriseName ?? t("Enterprise space")} · ${hostOf(connectedApiBase)}`
            : hostOf(connectedApiBase)}
        </span>
      </p>
      <label className="setup-label" htmlFor="username">
        {t("Username")}
      </label>
      <input
        autoCapitalize="none"
        autoComplete="username"
        // biome-ignore lint/a11y/noAutofocus: Focus lands on the first empty field.
        autoFocus={!username}
        className="setup-input"
        id="username"
        onChange={(event) => {
          setUsername(event.target.value);
          setError(null);
        }}
        placeholder={t("Username")}
        readOnly={submitting}
        spellCheck={false}
        value={username}
      />
      <label className="setup-label" htmlFor="password">
        {t("Password")}
      </label>
      <input
        aria-describedby="credentials-hint"
        aria-invalid={Boolean(error)}
        autoComplete="current-password"
        // biome-ignore lint/a11y/noAutofocus: Focus lands on the first empty field.
        autoFocus={Boolean(username)}
        className="setup-input"
        id="password"
        onChange={(event) => {
          setPassword(event.target.value);
          setError(null);
        }}
        placeholder={t("Password")}
        readOnly={submitting}
        type="password"
        value={password}
      />
      <p
        aria-live={error ? undefined : "polite"}
        className="setup-note"
        data-tone={error ? "error" : undefined}
        id="credentials-hint"
        role={error ? "alert" : undefined}
      >
        {error ??
          (signedOut && !password ? (
            serverSignOutNote()
          ) : isEnterpriseTarget ? (
            t("Contact your enterprise administrator if you need help signing in.")
          ) : (
            <>
              {t("Forgot it? Run")} <code>outcomego account update --password</code>{" "}
              {t("on your server.")}
            </>
          ))}
      </p>
    </SetupLayout>
  );
}
