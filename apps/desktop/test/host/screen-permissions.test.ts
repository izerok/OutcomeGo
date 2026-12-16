import { describe, expect, test } from "bun:test";
import {
  ElectronScreenBackend,
  type ElectronScreenRuntime,
} from "../../src/main/host/screen/electron-capture";
import {
  ACCESSIBILITY_SETTINGS_URL,
  resolveDevTargetApp,
  SCREEN_CAPTURE_SETTINGS_URL,
  ScreenPermissionsCoordinator,
} from "../../src/main/host/screen/permissions";

describe("resolveDevTargetApp", () => {
  test("returns undefined for packaged builds", () => {
    expect(
      resolveDevTargetApp(true, "/Applications/OutcomeGo.app/Contents/MacOS/outcomego")
    ).toBeUndefined();
  });

  test("extracts app bundle name from dev Electron execPath", () => {
    expect(
      resolveDevTargetApp(
        false,
        "/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
      )
    ).toBe("Electron");
  });

  test("falls back to executable basename when no .app bundle is in execPath", () => {
    expect(resolveDevTargetApp(false, "/usr/local/bin/electron")).toBe("electron");
  });
});

describe("ElectronScreenBackend.requestScreenRecording", () => {
  test("triggers desktopCapturer.getSources with a 1x1 thumbnail on darwin and swallows errors", async () => {
    const calls: Array<{ types: ["screen"]; thumbnailSize: { width: number; height: number } }> =
      [];
    const runtime: ElectronScreenRuntime = {
      platform: "darwin",
      screen: {
        getPrimaryDisplay: () => ({
          id: 1,
          bounds: { x: 0, y: 0, width: 1440, height: 900 },
          scaleFactor: 2,
        }),
        getAllDisplays: () => [],
      },
      desktopCapturer: {
        async getSources(options) {
          calls.push(options);
          throw new Error("screen capture denied");
        },
      },
      systemPreferences: {
        getMediaAccessStatus: () => "denied",
        isTrustedAccessibilityClient: () => false,
      },
    };
    const backend = new ElectronScreenBackend({ runtimeLoader: async () => runtime });

    await backend.requestScreenRecording();
    expect(calls).toEqual([{ types: ["screen"], thumbnailSize: { width: 1, height: 1 } }]);
  });
});

describe("ScreenPermissionsCoordinator", () => {
  test("triggers Screen Recording registration before opening System Settings and reports enrollment", async () => {
    const events: string[] = [];
    const permissions = { screenRecording: false, accessibility: false };
    const coordinator = new ScreenPermissionsCoordinator({
      readPermissions: async () => ({ ...permissions }),
      requestScreenRecording: async () => {
        events.push("register");
      },
      requestAccessibilityPrompt: () => false,
      openExternal: async (url) => {
        events.push(`open:${url}`);
      },
      reportEnrollment: async () => {
        events.push("report");
      },
      devTargetApp: "Electron",
    });

    const result = await coordinator.handle("screenRecording");
    expect(events).toEqual(["register", `open:${SCREEN_CAPTURE_SETTINGS_URL}`, "report"]);
    expect(result).toEqual({
      screenRecording: false,
      accessibility: false,
      devTargetApp: "Electron",
    });
  });

  test("skips opening System Settings if Screen Recording becomes granted during registration", async () => {
    const events: string[] = [];
    const permissions = { screenRecording: false, accessibility: false };
    const coordinator = new ScreenPermissionsCoordinator({
      readPermissions: async () => ({ ...permissions }),
      requestScreenRecording: async () => {
        events.push("register");
        permissions.screenRecording = true;
      },
      requestAccessibilityPrompt: () => false,
      openExternal: async (url) => {
        events.push(`open:${url}`);
      },
      reportEnrollment: async () => {
        events.push("report");
      },
    });

    const result = await coordinator.handle("screenRecording");
    expect(events).toEqual(["register", "report"]);
    expect(result).toEqual({ screenRecording: true, accessibility: false });
  });

  test("opens Accessibility System Settings only when prompt does not already trust the process", async () => {
    const opened: string[] = [];
    let trusted = false;
    const coordinator = new ScreenPermissionsCoordinator({
      readPermissions: async () => ({ screenRecording: false, accessibility: trusted }),
      requestAccessibilityPrompt: () => trusted,
      openExternal: async (url) => {
        opened.push(url);
      },
      reportEnrollment: async () => {},
    });

    await coordinator.handle("accessibility");
    expect(opened).toEqual([ACCESSIBILITY_SETTINGS_URL]);

    trusted = true;
    await coordinator.handle("accessibility");
    expect(opened).toEqual([ACCESSIBILITY_SETTINGS_URL]);
  });

  test("reports to machineEnrollment on refresh only when permissions change", async () => {
    let reportCount = 0;
    const permissions = { screenRecording: false, accessibility: false };
    const coordinator = new ScreenPermissionsCoordinator({
      readPermissions: async () => ({ ...permissions }),
      requestAccessibilityPrompt: () => false,
      openExternal: async () => {},
      reportEnrollment: async () => {
        reportCount += 1;
      },
    });

    // Heartbeat already reported the initial state.
    coordinator.noteReported(permissions);

    // Unchanged polls do not trigger redundant enrollment reports.
    await coordinator.handle();
    await coordinator.handle();
    expect(reportCount).toBe(0);

    // Granting Accessibility triggers a single report on the next refresh.
    permissions.accessibility = true;
    await coordinator.handle();
    expect(reportCount).toBe(1);

    // Further unchanged polls stay quiet.
    await coordinator.handle();
    expect(reportCount).toBe(1);

    // Granting Screen Recording triggers another report.
    permissions.screenRecording = true;
    await coordinator.handle();
    expect(reportCount).toBe(2);
  });
});
