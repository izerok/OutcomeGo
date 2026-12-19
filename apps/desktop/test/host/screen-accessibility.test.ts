import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScreenController } from "../../src/main/host/screen/controller";
import {
  ElectronScreenBackend,
  type ElectronScreenRuntime,
} from "../../src/main/host/screen/electron-capture";
import { FakeScreenBackend } from "../../src/main/host/screen/fake-backend";
import { createHostScreenLogger, type HostScreenLogEntry } from "../../src/main/host/screen/log";
import { NativeScreenInputClient } from "../../src/main/host/screen/native-input";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const makeMockElectronRuntime = (): ElectronScreenRuntime => ({
  platform: "darwin",
  screen: {
    getPrimaryDisplay: () => ({
      id: 1,
      bounds: { x: 0, y: 0, width: 2560, height: 1440 },
      scaleFactor: 2,
    }),
    getAllDisplays: () => [
      { id: 1, bounds: { x: 0, y: 0, width: 2560, height: 1440 }, scaleFactor: 2 },
    ],
  },
  desktopCapturer: {
    getSources: async ({ thumbnailSize }) => [
      {
        display_id: "1",
        thumbnail: {
          isEmpty: () => false,
          getSize: () => thumbnailSize,
          resize: ({ width, height }) => ({
            getSize: () => ({ width, height }),
            resize: () => {
              throw new Error("unexpected resize");
            },
            toJPEG: () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
          }),
          toJPEG: () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
        },
      },
    ],
  },
  systemPreferences: {
    getMediaAccessStatus: () => "granted",
    isTrustedAccessibilityClient: () => true,
  },
});

test("Background AX actions (press, focus, insert text) run by target without prior screenshot and do not collide with user pointer movement", async () => {
  const backend = new FakeScreenBackend();
  backend.setAccessibilityImpl(async (action) => {
    // User moves mouse freely while Background AX action runs — must NOT trigger takeover.
    backend.emitUserInput({ kind: "mouseMove", dx: 120, dy: 80 });
    backend.emitUserInput({ kind: "mouseClick" });
    return {
      role: action.target?.role ?? "AXButton",
      title: action.target?.title,
      identifier: action.target?.identifier,
      appName: action.target?.app,
      secure: false,
    };
  });

  const controller = new ScreenController({
    backend,
    machineId: "mac-ax-1",
    getLabel: () => "Studio Mac",
    settleMs: 0,
  });

  // Target-addressed Background actions do not require a prior screenshot and never invoke Drive inject.
  const res = await controller.execute({
    botId: "bot-bg",
    input: {
      action: "ax_focus",
      target: { app: "TextEdit", identifier: "field" },
      then: [
        {
          action: "ax_insert_text",
          target: { app: "TextEdit", identifier: "field" },
          text: "hello background",
          replace: false,
        },
        {
          action: "ax_press",
          target: { app: "TextEdit", identifier: "save-btn", title: "Save Draft" },
        },
      ],
    },
  });

  expect(res.kind).toBe("image");
  expect(res.actions).toEqual(["ax_focus", "ax_insert_text", "ax_press"]);
  expect(backend.injectedActions).toHaveLength(0);
  expect(backend.accessibilityActions).toEqual([
    { action: "ax_focus", target: { app: "TextEdit", identifier: "field" } },
    {
      action: "ax_insert_text",
      target: { app: "TextEdit", identifier: "field" },
      text: "hello background",
      replace: false,
    },
    {
      action: "ax_press",
      target: { app: "TextEdit", identifier: "save-btn", title: "Save Draft" },
    },
  ]);

  // Coordinate-addressed Background action translates frame coordinates to global screen points.
  await controller.execute({
    botId: "bot-bg",
    input: { action: "ax_press", x: 640, y: 360 },
  });
  expect(backend.accessibilityActions[3]).toEqual({
    action: "ax_press",
    x: 1280,
    y: 720,
  });
  expect(backend.injectedActions).toHaveLength(0);

  controller.dispose();
});

test("unsupported Accessibility control returns explicit ax_unsupported error and NEVER silently degrades to Drive mode", async () => {
  const logs: HostScreenLogEntry[] = [];
  const backend = new FakeScreenBackend();
  backend.setAccessibilityImpl(async (action) => {
    if (action.action === "ax_press") {
      throw new Error(
        "ax_unsupported: Target control does not support AXPress in Background mode. Use Drive mode (click) instead."
      );
    }
    return { role: "AXTextField", secure: false };
  });

  const controller = new ScreenController({
    backend,
    machineId: "mac-ax-2",
    getLabel: () => "Studio Mac",
    logger: createHostScreenLogger((entry) => logs.push(entry)),
    settleMs: 0,
  });

  await expect(
    controller.execute({
      botId: "bot-bg",
      input: {
        action: "ax_focus",
        target: { app: "CustomCanvasApp", role: "AXTextField" },
        then: [{ action: "ax_press", target: { app: "CustomCanvasApp", title: "CustomWidget" } }],
      },
    })
  ).rejects.toThrow("ax_unsupported");

  // Critically: no Drive action was silently executed as a fallback.
  expect(backend.injectedActions).toHaveLength(0);
  expect(logs).toHaveLength(1);
  expect(logs[0]).toMatchObject({
    result: "error",
    reasonCode: "ax_unsupported",
    actions: ["ax_focus", "ax_press"],
  });

  controller.dispose();
});

test("Background AX actions require Accessibility permission and Escx2 still stops active Background sessions", async () => {
  const prompts: string[] = [];
  const backend = new FakeScreenBackend({
    permissions: { screenRecording: true, accessibility: false },
  });
  const controller = new ScreenController({
    backend,
    machineId: "mac-ax-3",
    getLabel: () => "Studio Mac",
    onGrantMissing: (missing) => prompts.push(missing),
    settleMs: 0,
  });

  await expect(
    controller.execute({
      botId: "bot-bg",
      input: { action: "ax_press", target: { app: "Notes", title: "New Note" } },
    })
  ).rejects.toThrow("permission_missing");
  expect(prompts).toEqual(["accessibility"]);
  expect(backend.accessibilityActions).toHaveLength(0);

  // Grant Accessibility, start an async Background action, and trigger Escx2.
  backend.permissionState.accessibility = true;
  backend.setAccessibilityImpl(async (_action, signal) => {
    await new Promise<void>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      setTimeout(() => backend.emitEscapeTwice(), 10);
    });
    return { role: "AXButton", secure: false };
  });

  await expect(
    controller.execute({
      botId: "bot-bg",
      input: { action: "ax_press", target: { app: "Notes", title: "New Note" } },
    })
  ).rejects.toThrow("user_stopped");
  expect(controller.state()).toBe("stopped");

  controller.dispose();
});

test("Background AX over fake helper strips password field values and keeps typed secrets out of logs (Requirement 6.1 & 6.2)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "outcomego-ax-helper-"));
  tempDirs.push(dir);
  const scriptPath = join(dir, "fake-ax-helper.ts");
  await writeFile(
    scriptPath,
    `
const emit = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
let buffer = "";
emit({ type: "ready", protocolVersion: 1 });
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  while (true) {
    const nl = buffer.indexOf("\\n");
    if (nl < 0) break;
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (!line) continue;
    const cmd = JSON.parse(line);
    if (cmd.command === "axInsertText") {
      // Even if a buggy helper tried to return a 'value' field on a secure field, NativeScreenInputClient strips it.
      emit({
        type: "response",
        id: cmd.id,
        ok: true,
        result: {
          role: "AXSecureTextField",
          subrole: "AXSecureTextField",
          title: "Account Password",
          value: "LEAKED_EXISTING_SECRET",
          secure: true,
        },
      });
      continue;
    }
    emit({ type: "response", id: cmd.id, ok: true });
  }
});
process.stdin.on("end", () => process.exit(0));
`,
    "utf8"
  );

  const logs: HostScreenLogEntry[] = [];
  const driver = new NativeScreenInputClient({
    command: [process.execPath, scriptPath],
  });
  const backend = new ElectronScreenBackend({
    runtimeLoader: async () => makeMockElectronRuntime(),
    inputDriver: driver,
  });

  // Direct protocol call must strip 'value' from AXSecureTextField metadata.
  const info = await backend.performAccessibility({
    action: "ax_insert_text",
    target: { app: "Safari", role: "AXSecureTextField" },
    text: "MyNewPassword!42",
    replace: true,
  });
  expect(info.secure).toBe(true);
  expect(JSON.stringify(info)).not.toContain("LEAKED_EXISTING_SECRET");
  expect(JSON.stringify(info)).not.toContain("MyNewPassword!42");

  // Through controller, logs contain metadata only.
  const controller = new ScreenController({
    backend,
    machineId: "mac-ax-sec",
    getLabel: () => "Mac",
    logger: createHostScreenLogger((entry) => logs.push(entry)),
    settleMs: 0,
  });
  await controller.execute({
    botId: "bot-sec",
    input: {
      action: "ax_insert_text",
      target: { app: "Safari", role: "AXTextField", title: "Username" },
      text: "SecretTypedText_12345",
    },
  });
  expect(JSON.stringify(logs)).not.toContain("SecretTypedText_12345");
  expect(JSON.stringify(logs)).not.toContain("Username");

  controller.dispose();
  backend.dispose();
});
