import { Component, StrictMode, useEffect, useState, type ComponentType, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { Toaster } from "sonner";
import { AuthGate } from "./components/outcomego/auth-gate";
import { DesktopUpdateDialog } from "./components/outcomego/desktop-update-dialog";
import { FirstRunShell, isFirstRun } from "./components/outcomego/first-run-shell";
import { installRandomUuidPolyfill } from "./lib/uuid-polyfill";
import { installPerformanceMonitoring } from "./lib/performance";
import { initializeTheme } from "./lib/theme";
import { installWindowVisibility } from "./lib/window-visibility";
import { I18nProvider, useI18n } from "./lib/i18n";
import { WindowResourceActivity } from "./hooks/resource-activity";
import "./styles.css";

// The signed-out window needs authentication UI, not the transcript, sidebar,
// drag-and-drop engine and workspace state. Load the workspace after auth.
function Workspace() {
  const { t } = useI18n();
  const [loaded, setLoaded] = useState<{ component: ComponentType } | { error: unknown }>();
  useEffect(() => {
    let active = true;
    // Commit as soon as the module resolves. Suspense retries can deliberately
    // retain a just-shown fallback for 300 ms, delaying the workspace bootstrap.
    let stopScreenBot: (() => void) | undefined;
    void import("./App").then(
      ({ default: component }) => {
        if (active) setLoaded({ component });
      },
      (error: unknown) => {
        if (active) setLoaded({ error });
      }
    );
    // ScreenBots send through this signed-in window.
    if (window.outcomego?.screenbot) {
      void import("./lib/screenbot-bridge").then(({ startScreenBotBridge }) => {
        if (active) stopScreenBot = startScreenBotBridge();
      });
    }
    return () => {
      active = false;
      stopScreenBot?.();
    };
  }, []);
  if (loaded && "error" in loaded) return <LoadFailure error={loaded.error} />;
  // A first run keeps setup's empty frame up while the workspace loads (first-run-shell.tsx).
  if (!loaded && isFirstRun()) return <FirstRunShell serverCheck />;
  if (!loaded)
    return (
      <div
        className="grid h-dvh place-items-center text-sm text-foreground-secondary"
        role="status"
      >
        {t("Loading workspace…")}
      </div>
    );
  const App = loaded.component;
  return <App />;
}

// A workspace chunk that fails to load or render (for example a browser that
// cannot parse the Electron-targeted bundle) must never unmount the whole
// tree: an empty #root revives the boot-shell logo and hides the error.
function LoadFailure({ error }: { error: unknown }) {
  const { t } = useI18n();
  const detail = error instanceof Error ? error.message : String(error);
  return (
    <main className="grid h-dvh place-items-center bg-background p-6 text-foreground">
      <div className="w-full max-w-md space-y-3 text-center">
        <h1 className="text-base font-semibold">{t("Load failed")}</h1>
        <p className="break-words font-mono text-xs text-muted-foreground">{detail}</p>
        <button
          className="h-9 rounded-lg bg-foreground px-4 text-sm font-medium text-background hover:opacity-90"
          onClick={() => window.location.reload()}
          type="button"
        >
          {t("Try again")}
        </button>
      </div>
    </main>
  );
}

class RootErrorBoundary extends Component<
  { children: ReactNode },
  { error: unknown }
> {
  state: { error: unknown } = { error: null };
  static getDerivedStateFromError(error: unknown) {
    return { error };
  }
  override render() {
    if (this.state.error) return <LoadFailure error={this.state.error} />;
    return this.props.children;
  }
}

installRandomUuidPolyfill();
installPerformanceMonitoring();
initializeTheme();
const disposeVisibility = installWindowVisibility();
if (import.meta.hot) import.meta.hot.dispose(disposeVisibility);

const root = document.getElementById("root");
if (!root) throw new Error("OutcomeGo renderer root is missing");

createRoot(root).render(
  <StrictMode>
    {/* App sets --toast-inset-right so toasts stay clear of the open details panel. */}
    <Toaster
      closeButton
      offset={{ right: "calc(var(--toast-inset-right, 0px) + 24px)" }}
      position="bottom-right"
      richColors
      theme="system"
    />
    <I18nProvider>
      <RootErrorBoundary>
        <DesktopUpdateDialog />
        <AuthGate>
          <WindowResourceActivity>
            <Workspace />
          </WindowResourceActivity>
        </AuthGate>
      </RootErrorBoundary>
    </I18nProvider>
  </StrictMode>
);
