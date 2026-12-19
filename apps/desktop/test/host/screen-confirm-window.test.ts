import { describe, expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";

const createdWindowOptions: Array<Record<string, unknown>> = [];
const showCalls: string[] = [];
const ipcEmitter = new EventEmitter();

class FakeBrowserWindow extends EventEmitter {
  private destroyed = false;
  private visible = false;
  readonly webContents = Object.assign(new EventEmitter(), {
    setWindowOpenHandler: () => {},
    setZoomLevel: () => {},
    isDestroyed: () => this.destroyed,
    send: () => {},
  });

  constructor(options: Record<string, unknown>) {
    super();
    createdWindowOptions.push(options);
  }

  setAlwaysOnTop() {}
  setVisibleOnAllWorkspaces() {}
  setContentProtection() {}
  setBounds() {}
  isDestroyed() {
    return this.destroyed;
  }
  isVisible() {
    return this.visible;
  }
  show() {
    this.visible = true;
    showCalls.push("show");
  }
  showInactive() {
    this.visible = true;
    showCalls.push("showInactive");
  }
  hide() {
    this.visible = false;
  }
  destroy() {
    this.destroyed = true;
    this.visible = false;
    this.emit("closed");
  }
}

mock.module("electron", () => ({
  BrowserWindow: FakeBrowserWindow,
  ipcMain: {
    on: (channel: string, listener: (...args: unknown[]) => void) => ipcEmitter.on(channel, listener),
    removeListener: (channel: string, listener: (...args: unknown[]) => void) =>
      ipcEmitter.removeListener(channel, listener),
  },
  screen: {
    getPrimaryDisplay: () => ({
      workArea: { x: 0, y: 0, width: 1440, height: 900 },
    }),
  },
}));

describe("ElectronScreenConfirmWindow non-focus-stealing behavior", () => {
  test("creates a non-focusable panel with acceptFirstMouse and displays via showInactive instead of show", async () => {
    createdWindowOptions.length = 0;
    showCalls.length = 0;

    const { ElectronScreenConfirmWindow } = await import(
      "../../src/main/host/screen/confirm-window"
    );

    let loadedWindow: FakeBrowserWindow | null = null;
    const confirmWindow = new ElectronScreenConfirmWindow({
      preloadPath: "/fake/preload.cjs",
      loadPage: async (win) => {
        loadedWindow = win as unknown as FakeBrowserWindow;
      },
      locale: () => "en-US",
    });

    try {
      const decisionPromise = confirmWindow.confirm({
        requestId: "req-focus-test",
        category: "send",
        action: "click",
        matchedRule: "title:send",
        targetSummary: "Mail: Send",
        timeoutMs: 5_000,
      });

      // Wait for async ensureWindow / loadPage to complete.
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(loadedWindow).not.toBeNull();

      // Simulate renderer ready -> triggers syncWindow().
      ipcEmitter.emit("screen-control-confirm:ready", { sender: loadedWindow!.webContents });

      expect(createdWindowOptions).toHaveLength(1);
      expect(createdWindowOptions[0]?.focusable).toBe(false);
      expect(createdWindowOptions[0]?.acceptFirstMouse).toBe(true);
      expect(showCalls).toEqual(["showInactive"]);

      // User clicks confirm directly without activating OutcomeGo.
      ipcEmitter.emit(
        "screen-control-confirm:respond",
        { sender: loadedWindow!.webContents },
        { requestId: "req-focus-test", decision: "confirm" }
      );
      expect(await decisionPromise).toBe("confirm");
    } finally {
      confirmWindow.dispose();
    }
  });
});
