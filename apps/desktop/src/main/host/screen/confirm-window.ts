import { randomUUID } from "node:crypto";
import { BrowserWindow, ipcMain, screen, type IpcMainEvent } from "electron";
import {
  awaitConfirmationWithTimeout,
  type ScreenActionConfirmer,
  type ScreenConfirmationDecision,
  type ScreenConfirmationRequest,
  type ScreenConfirmationWindowPayload,
} from "./confirmation";

export interface ElectronScreenConfirmWindowOptions {
  preloadPath: string;
  loadPage: (window: BrowserWindow) => Promise<void>;
  locale: () => "en-US" | "zh-CN";
}

const CONFIRM_WIDTH = 420;
const CONFIRM_HEIGHT = 248;

interface ActiveConfirmation {
  payload: ScreenConfirmationWindowPayload;
  resolve: (decision: "confirm" | "cancel") => void;
}

/**
 * Always-on-top countdown confirmation window shown on the user's Mac before executing
 * a high-risk HostScreen action (send, delete, payment, credentials).
 * Timeout, window close, or signal abort all resolve as cancelled (Requirement 7.3).
 */
export class ElectronScreenConfirmWindow implements ScreenActionConfirmer {
  private window: BrowserWindow | null = null;
  private loading: Promise<BrowserWindow> | null = null;
  private pageReady = false;
  private disposed = false;
  private active: ActiveConfirmation | null = null;
  private readonly cleanups: Array<() => void> = [];

  constructor(private readonly options: ElectronScreenConfirmWindowOptions) {
    const listen = (
      channel: string,
      listener: (event: IpcMainEvent, ...args: unknown[]) => void
    ) => {
      ipcMain.on(channel, listener);
      this.cleanups.push(() => ipcMain.removeListener(channel, listener));
    };

    listen("screen-control-confirm:ready", (event) => {
      if (!this.ownsSender(event)) return;
      this.pageReady = true;
      this.syncWindow();
    });

    listen("screen-control-confirm:respond", (event, rawPayload) => {
      if (!this.ownsSender(event)) return;
      const record =
        rawPayload && typeof rawPayload === "object"
          ? (rawPayload as Record<string, unknown>)
          : null;
      const requestId = typeof record?.requestId === "string" ? record.requestId : "";
      const decision = record?.decision === "confirm" ? "confirm" : "cancel";
      if (!this.active || this.active.payload.requestId !== requestId) return;
      const current = this.active;
      this.active = null;
      this.hideWindow();
      current.resolve(decision);
    });
  }

  async confirm(
    request: ScreenConfirmationRequest,
    signal?: AbortSignal
  ): Promise<ScreenConfirmationDecision> {
    if (this.disposed || signal?.aborted) return "cancel";

    if (this.active) {
      const previous = this.active;
      this.active = null;
      previous.resolve("cancel");
    }

    const requestId = request.requestId || randomUUID();
    const payload: ScreenConfirmationWindowPayload = {
      requestId,
      category: request.category,
      action: request.action,
      targetSummary: request.targetSummary,
      timeoutMs: request.timeoutMs,
      deadlineAt: Date.now() + request.timeoutMs,
      locale: this.options.locale(),
    };

    try {
      await this.ensureWindow();
    } catch {
      return "cancel";
    }

    return awaitConfirmationWithTimeout(
      request.timeoutMs,
      (resolveDecision) => {
        this.active = { payload, resolve: resolveDecision };
        this.syncWindow();
        return () => {
          if (this.active?.payload.requestId === requestId) {
            this.active = null;
          }
          this.hideWindow();
        };
      },
      signal
    );
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.active) {
      const current = this.active;
      this.active = null;
      current.resolve("cancel");
    }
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
    const win = new BrowserWindow({
      show: false,
      width: CONFIRM_WIDTH,
      height: CONFIRM_HEIGHT,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: true,
      resizable: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      alwaysOnTop: true,
      type: darwin ? "panel" : "toolbar",
      acceptFirstMouse: true,
      title: "OutcomeGo Action Confirmation",
      webPreferences: {
        preload: this.options.preloadPath,
        partition: "persist:screen-control-confirm",
        backgroundThrottling: false,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
      },
    });
    win.setAlwaysOnTop(true, "screen-saver");
    win.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
    win.setContentProtection(true);
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    win.webContents.on("will-navigate", (event) => event.preventDefault());
    win.webContents.on("render-process-gone", () => {
      if (this.active) {
        const current = this.active;
        this.active = null;
        current.resolve("cancel");
      }
      if (this.window === win) {
        this.window = null;
        this.pageReady = false;
      }
      if (!win.isDestroyed()) win.destroy();
    });
    win.on("close", (event) => {
      if (this.active) {
        const current = this.active;
        this.active = null;
        current.resolve("cancel");
      }
      if (!this.disposed) {
        event.preventDefault();
        win.hide();
      }
    });
    win.once("closed", () => {
      if (this.window === win) {
        this.window = null;
        this.pageReady = false;
      }
    });

    this.window = win;
    this.pageReady = false;
    try {
      await this.options.loadPage(win);
    } catch (error) {
      if (this.window === win) this.window = null;
      if (!win.isDestroyed()) win.destroy();
      throw error;
    }
    return win;
  }

  private centerOnPrimaryDisplay(win: BrowserWindow): void {
    const primary = screen.getPrimaryDisplay();
    const { x, y, width, height } = primary.workArea;
    win.setBounds({
      x: Math.round(x + (width - CONFIRM_WIDTH) / 2),
      y: Math.round(y + (height - CONFIRM_HEIGHT) / 2),
      width: CONFIRM_WIDTH,
      height: CONFIRM_HEIGHT,
    });
  }

  private syncWindow(): void {
    const win = this.window;
    if (!win || win.isDestroyed() || !this.active) return;
    this.centerOnPrimaryDisplay(win);
    win.webContents.setZoomLevel(0);
    if (!win.webContents.isDestroyed()) {
      win.webContents.send("screen-control-confirm:request", this.active.payload);
    }
    if (this.pageReady && !win.isVisible()) {
      win.showInactive();
    }
  }

  private hideWindow(): void {
    const win = this.window;
    if (!win || win.isDestroyed()) return;
    if (win.isVisible()) win.hide();
    if (!win.webContents.isDestroyed()) {
      win.webContents.send("screen-control-confirm:request", null);
    }
  }
}
