import {
  BrowserWindow,
  ipcMain,
  screen,
  type IpcMainEvent,
} from "electron";
import type { ScreenControlOverlay, ScreenSessionState } from "./controller";

export interface ScreenControlOverlayPayload {
  state: ScreenSessionState;
  locale: "en-US" | "zh-CN";
}

export interface ElectronScreenControlOverlayOptions {
  preloadPath: string;
  loadPage: (window: BrowserWindow) => Promise<void>;
  locale: () => "en-US" | "zh-CN";
  onStop: () => void;
  onResume: () => void;
}

const OVERLAY_WIDTH = 440;
const OVERLAY_HEIGHT = 56;
const OVERLAY_TOP_MARGIN = 10;

/**
 * Always-on-top, non-focus-stealing banner displayed while a bot controls this Mac's screen.
 * Uses setContentProtection(true) to attempt exclusion from screen capture.
 */
export class ElectronScreenControlOverlay implements ScreenControlOverlay {
  private window: BrowserWindow | null = null;
  private loading: Promise<BrowserWindow> | null = null;
  private currentState: ScreenSessionState = "idle";
  private pageReady = false;
  private disposed = false;
  private readonly cleanups: Array<() => void> = [];

  constructor(private readonly options: ElectronScreenControlOverlayOptions) {
    const listen = (channel: string, listener: (event: IpcMainEvent) => void) => {
      ipcMain.on(channel, listener);
      this.cleanups.push(() => ipcMain.removeListener(channel, listener));
    };
    listen("screen-control-overlay:ready", (event) => {
      if (!this.ownsSender(event)) return;
      this.pageReady = true;
      this.syncWindow();
    });
    listen("screen-control-overlay:stop", (event) => {
      if (!this.ownsSender(event)) return;
      this.options.onStop();
    });
    listen("screen-control-overlay:resume", (event) => {
      if (!this.ownsSender(event)) return;
      this.options.onResume();
    });
  }

  update(state: ScreenSessionState): void {
    this.currentState = state;
    if (this.disposed) return;
    if (state === "idle") {
      this.hideWindow();
      return;
    }
    void this.ensureWindow()
      .then(() => {
        if (!this.disposed) this.syncWindow();
      })
      .catch(() => {
        // Overlay failure must never block or crash screen control state transitions.
      });
  }

  /** Updates the displayed language when the app locale changes while visible. */
  refreshLocale(): void {
    if (this.disposed || this.currentState === "idle") return;
    this.pushState();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const cleanup of this.cleanups.splice(0)) cleanup();
    this.pageReady = false;
    this.loading = null;
    if (this.window && !this.window.isDestroyed()) {
      this.window.destroy();
    }
    this.window = null;
  }

  private ownsSender(event: IpcMainEvent): boolean {
    return !!this.window && !this.window.isDestroyed() && event.sender === this.window.webContents;
  }

  private ensureWindow(): Promise<BrowserWindow> {
    if (this.window && !this.window.isDestroyed()) {
      return Promise.resolve(this.window);
    }
    this.loading ??= this.createWindow().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  private async createWindow(): Promise<BrowserWindow> {
    const darwin = process.platform === "darwin";
    const overlay = new BrowserWindow({
      show: false,
      width: OVERLAY_WIDTH,
      height: OVERLAY_HEIGHT,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      alwaysOnTop: true,
      type: darwin ? "panel" : "toolbar",
      hiddenInMissionControl: true,
      acceptFirstMouse: true,
      title: "OutcomeGo Screen Control",
      webPreferences: {
        preload: this.options.preloadPath,
        partition: "persist:screen-control-overlay",
        backgroundThrottling: true,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
      },
    });
    overlay.setAlwaysOnTop(true, "screen-saver");
    overlay.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
    // Attempt to keep the indicator banner out of screenshots sent to models.
    overlay.setContentProtection(true);
    overlay.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    overlay.webContents.on("will-navigate", (event) => event.preventDefault());
    overlay.webContents.on("render-process-gone", () => {
      if (this.window === overlay) {
        this.window = null;
        this.pageReady = false;
      }
      if (!overlay.isDestroyed()) overlay.destroy();
    });
    overlay.on("close", (event) => {
      if (!this.disposed) {
        event.preventDefault();
        overlay.hide();
      }
    });
    overlay.once("closed", () => {
      if (this.window === overlay) {
        this.window = null;
        this.pageReady = false;
      }
    });

    this.window = overlay;
    this.pageReady = false;
    try {
      await this.options.loadPage(overlay);
    } catch (error) {
      if (this.window === overlay) this.window = null;
      if (!overlay.isDestroyed()) overlay.destroy();
      throw error;
    }
    return overlay;
  }

  private positionOnPrimaryDisplay(window: BrowserWindow): void {
    const primary = screen.getPrimaryDisplay();
    const { x, y, width } = primary.workArea;
    window.setBounds({
      x: Math.round(x + (width - OVERLAY_WIDTH) / 2),
      y: Math.round(y + OVERLAY_TOP_MARGIN),
      width: OVERLAY_WIDTH,
      height: OVERLAY_HEIGHT,
    });
  }

  private pushState(): void {
    const window = this.window;
    if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return;
    const payload: ScreenControlOverlayPayload = {
      state: this.currentState,
      locale: this.options.locale(),
    };
    window.webContents.send("screen-control-overlay:state", payload);
  }

  private syncWindow(): void {
    const window = this.window;
    if (!window || window.isDestroyed()) return;
    if (this.currentState === "idle") {
      this.hideWindow();
      return;
    }
    this.positionOnPrimaryDisplay(window);
    window.webContents.setZoomLevel(0);
    window.webContents.setBackgroundThrottling(false);
    this.pushState();
    if (this.pageReady && !window.isVisible()) {
      window.showInactive();
    }
  }

  private hideWindow(): void {
    const window = this.window;
    if (!window || window.isDestroyed()) return;
    if (window.isVisible()) window.hide();
    if (!window.webContents.isDestroyed()) {
      window.webContents.setBackgroundThrottling(true);
      this.pushState();
    }
  }
}
