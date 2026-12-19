import { HostScreenFrameStream } from "../../src/main/host/screen/frame-stream";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createComputerSettingsStore } from "../../src/main/computer-settings";
import type { ScreenDisplay } from "../../src/main/host/screen/backend";
import {
  ScreenController,
  type ScreenSessionState,
} from "../../src/main/host/screen/controller";
import {
  ElectronScreenBackend,
  encodeFrameWithinBudget,
  MAX_SCREENSHOT_BYTES,
  type EncodableNativeImage,
  type ElectronScreenRuntime,
} from "../../src/main/host/screen/electron-capture";
import { FakeScreenBackend } from "../../src/main/host/screen/fake-backend";
import { framePointToGlobal } from "../../src/main/host/screen/geometry";
import { createHostScreenLogger, type HostScreenLogEntry } from "../../src/main/host/screen/log";
import { shouldShowScreenControlSettings } from "../../src/renderer/components/outcomego/settings/screen-control";

const deferred = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

const MULTI_DISPLAYS_PRIMARY_SECOND: ScreenDisplay[] = [
  {
    index: 0,
    id: "display-portrait",
    primary: false,
    bounds: { x: -1080, y: -240, width: 1080, height: 1920 },
    scaleFactor: 1,
  },
  {
    index: 1,
    id: "display-main-retina",
    primary: true,
    bounds: { x: 0, y: 0, width: 2560, height: 1440 },
    scaleFactor: 2,
  },
];

test("selects system primary display even when not index 0 and converts Retina, portrait, and offset coordinates", async () => {
  const backend = new FakeScreenBackend({ displays: MULTI_DISPLAYS_PRIMARY_SECOND });
  const controller = new ScreenController({
    backend,
    machineId: "mac-1",
    getLabel: () => "Studio Mac",
    settleMs: 0,
  });

  // Default screenshot must choose primary display (index 1), not enumeration index 0.
  const mainShot = await controller.execute({
    botId: "bot-main",
    input: { action: "screenshot" },
  });
  expect(mainShot.frame).toEqual({ display: 1, width: 1280, height: 720, displays: 2 });
  expect(mainShot.machineId).toBe("mac-1");
  expect(mainShot.label).toBe("Studio Mac");

  // Click at frame center (640, 360) on 2560x1440@2x display maps to global points (1280, 720).
  await controller.execute({
    botId: "bot-main",
    input: { action: "click", x: 640, y: 360 },
  });
  expect(backend.injectedActions[0]).toEqual({ action: "click", x: 1280, y: 720 });

  // Second bot captures portrait display (index 0, width 1080 < 1280 stays 1080x1920) with negative offset.
  const portraitShot = await controller.execute({
    botId: "bot-portrait",
    input: { action: "screenshot", display: 0 },
  });
  expect(portraitShot.frame).toEqual({ display: 0, width: 1080, height: 1920, displays: 2 });

  // Each bot uses its own saved display geometry independently.
  await controller.execute({
    botId: "bot-portrait",
    input: { action: "drag", x: 100, y: 200, x2: 540, y2: 960 },
  });
  expect(backend.injectedActions[1]).toEqual({
    action: "drag",
    path: [
      { x: -980, y: -40 },
      { x: -540, y: 720 },
    ],
  });

  // Bot main still converts against its own Retina primary display frame.
  await controller.execute({
    botId: "bot-main",
    input: { action: "move", x: 100, y: 50 },
  });
  expect(backend.injectedActions[2]).toEqual({ action: "move", x: 200, y: 100 });

  // Pure helper clamping keeps out-of-range coordinates inside display bounds.
  expect(
    framePointToGlobal(
      { x: 9999, y: 9999 },
      { bounds: { x: -1080, y: -240, width: 1080, height: 1920 }, frameWidth: 1080, frameHeight: 1920 }
    )
  ).toEqual({ x: -1, y: 1679 });

  controller.dispose();
});

test("JPEG budget steps quality 70 -> 55 -> 40 before scaling down dimensions", () => {
  const calls: Array<{ width: number; height: number; quality: number }> = [];
  const makeImage = (width: number, height: number): EncodableNativeImage => ({
    getSize: () => ({ width, height }),
    resize: (options) => makeImage(options.width, options.height),
    toJPEG: (quality) => {
      calls.push({ width, height, quality });
      // Exceed 250 KB for all qualities at 1280px; fit within budget once resized below 1000px.
      const size = width > 1000 ? MAX_SCREENSHOT_BYTES + 10_000 : MAX_SCREENSHOT_BYTES - 1_000;
      return new Uint8Array(size);
    },
  });

  const encoded = encodeFrameWithinBudget(makeImage(1280, 720));
  expect(calls.slice(0, 3)).toEqual([
    { width: 1280, height: 720, quality: 70 },
    { width: 1280, height: 720, quality: 55 },
    { width: 1280, height: 720, quality: 40 },
  ]);
  expect(encoded.width).toBeLessThan(1280);
  expect(encoded.height).toBeLessThan(720);
  expect(encoded.byteLength).toBeLessThanOrEqual(MAX_SCREENSHOT_BYTES);
  expect(encoded.mimeType).toBe("image/jpeg");
});

test("ElectronScreenBackend captures via desktopCapturer, refuses Drive without helper, and delegates to ScreenInputDriver", async () => {
  const runtime: ElectronScreenRuntime = {
    platform: "darwin",
    screen: {
      getPrimaryDisplay: () => ({
        id: 20,
        bounds: { x: 0, y: 0, width: 2560, height: 1440 },
        scaleFactor: 2,
      }),
      getAllDisplays: () => [
        { id: 10, bounds: { x: -1080, y: 0, width: 1080, height: 1920 }, scaleFactor: 1 },
        { id: 20, bounds: { x: 0, y: 0, width: 2560, height: 1440 }, scaleFactor: 2 },
      ],
    },
    desktopCapturer: {
      getSources: async ({ thumbnailSize }) => [
        {
          display_id: "20",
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
  };

  // Without an inputDriver, screenshots still work while Drive actions fail with input_monitor_unavailable.
  const backendWithoutDriver = new ElectronScreenBackend(async () => runtime);
  const controllerWithoutDriver = new ScreenController({
    backend: backendWithoutDriver,
    machineId: "mac-no-driver",
    getLabel: () => "My Mac",
    settleMs: 0,
  });
  const shot = await controllerWithoutDriver.execute({
    botId: "bot-1",
    input: { action: "screenshot" },
  });
  expect(shot.frame).toEqual({ display: 1, width: 1280, height: 720, displays: 2 });
  await expect(
    controllerWithoutDriver.execute({ botId: "bot-1", input: { action: "click", x: 100, y: 100 } })
  ).rejects.toThrow("input_monitor_unavailable");
  controllerWithoutDriver.dispose();

  // With a ScreenInputDriver, Drive actions and monitoring delegate cleanly.
  const delegated: string[] = [];
  const backendWithDriver = new ElectronScreenBackend({
    runtimeLoader: async () => runtime,
    inputDriver: {
      inject: async (action) => {
        delegated.push(action.action);
      },
      releaseAll: async () => {
        delegated.push("releaseAll");
      },
      setMonitoring: async (active) => {
        delegated.push(`watch:${active}`);
        return active;
      },
      performAccessibility: async (action) => ({
        role: action.target?.role ?? "AXButton",
        title: action.target?.title,
        secure: false,
      }),
      inspectTarget: async () => null,
      onUserInput: () => () => {},
      onEscapeTwice: () => () => {},
      dispose: () => {
        delegated.push("dispose");
      },
    },
  });
  const controllerWithDriver = new ScreenController({
    backend: backendWithDriver,
    machineId: "mac-with-driver",
    getLabel: () => "My Mac",
    settleMs: 0,
  });
  await controllerWithDriver.execute({ botId: "bot-1", input: { action: "screenshot" } });
  await controllerWithDriver.execute({ botId: "bot-1", input: { action: "click", x: 100, y: 100 } });
  expect(delegated).toEqual(["watch:true", "click"]);
  controllerWithDriver.dispose();
  backendWithDriver.dispose();
  expect(delegated).toContain("dispose");
});

test("batch semantics: stops on failure with completed count, skips settle for trailing wait/screenshot", async () => {
  const backend = new FakeScreenBackend();
  const controller = new ScreenController({
    backend,
    machineId: "mac-1",
    getLabel: () => "My Mac",
    settleMs: 40,
  });

  await controller.execute({ botId: "bot-1", input: { action: "screenshot" } });

  // Trailing wait skips extra settle delay.
  const startWait = performance.now();
  const waitRes = await controller.execute({
    botId: "bot-1",
    input: { action: "click", x: 10, y: 10, then: [{ action: "wait", durationMs: 5 }] },
  });
  expect(waitRes.actions).toEqual(["click", "wait"]);
  expect(performance.now() - startWait).toBeLessThan(35);

  // Trailing non-wait/non-screenshot waits settleMs.
  const startSettle = performance.now();
  const clickRes = await controller.execute({
    botId: "bot-1",
    input: { action: "click", x: 10, y: 10 },
  });
  expect(clickRes.actions).toEqual(["click"]);
  expect(performance.now() - startSettle).toBeGreaterThanOrEqual(30);

  // Failure mid-batch stops immediately and reports completed count without replaying.
  let count = 0;
  backend.setInjectImpl(async () => {
    count += 1;
    if (count === 2) throw new Error("synthetic inject boom");
  });
  backend.injectedActions = [];
  await expect(
    controller.execute({
      botId: "bot-1",
      input: {
        action: "click",
        x: 10,
        y: 10,
        then: [
          { action: "type", text: "second" },
          { action: "key", key: "Return" },
        ],
      },
    })
  ).rejects.toThrow("stopped at action 2 of 3 (type). 1 earlier action(s) completed");
  expect(backend.injectedActions.map((a) => a.action)).toEqual(["click", "type"]);

  controller.dispose();
});

test("rejects coordinate actions before screenshot or after display configuration changes", async () => {
  const backend = new FakeScreenBackend();
  const controller = new ScreenController({
    backend,
    machineId: "mac-1",
    getLabel: () => "My Mac",
    settleMs: 0,
  });

  await expect(
    controller.execute({ botId: "bot-1", input: { action: "click", x: 50, y: 50 } })
  ).rejects.toThrow("screenshot_required");

  await controller.execute({ botId: "bot-1", input: { action: "screenshot" } });

  // Change display resolution.
  backend.displayList[0]!.bounds.width = 1920;
  await expect(
    controller.execute({ botId: "bot-1", input: { action: "click", x: 50, y: 50 } })
  ).rejects.toThrow("display_changed");

  // Taking a new screenshot refreshes the stored geometry.
  await controller.execute({ botId: "bot-1", input: { action: "screenshot" } });
  await expect(
    controller.execute({ botId: "bot-1", input: { action: "click", x: 50, y: 50 } })
  ).resolves.toMatchObject({ kind: "image" });

  controller.dispose();
});

test("session timer, overlay updates, Escx2 window, injected-event ignoring, stopped & resume", async () => {
  let clock = 1_000;
  const overlayStates: ScreenSessionState[] = [];
  const backend = new FakeScreenBackend();
  const controller = new ScreenController({
    backend,
    machineId: "mac-1",
    getLabel: () => "My Mac",
    overlay: { update: (state) => overlayStates.push(state) },
    sessionIdleMs: 45,
    settleMs: 0,
    escapeWindowMs: 1_000,
    now: () => clock,
  });

  expect(controller.state()).toBe("idle");

  // Outside a session, real Escx2 must be ignored.
  backend.emitUserInput({ kind: "keyDown", key: "Escape" });
  clock += 100;
  backend.emitUserInput({ kind: "keyDown", key: "Escape" });
  expect(controller.state()).toBe("idle");
  expect(overlayStates).toEqual([]);

  // First call starts active session and shows overlay.
  await controller.execute({ botId: "bot-1", input: { action: "screenshot" } });
  expect(controller.state()).toBe("active");
  expect(backend.monitoring).toBe(true);
  expect(overlayStates).toEqual(["active"]);

  // Injected Escape events are ignored.
  backend.emitUserInput({ kind: "keyDown", key: "Escape", injected: true });
  clock += 100;
  backend.emitUserInput({ kind: "keyDown", key: "Escape", injected: true });
  expect(controller.state()).toBe("active");

  // Real Escape presses > 1s apart do not trigger stop.
  backend.emitUserInput({ kind: "keyDown", key: "Escape" });
  clock += 1_200;
  backend.emitUserInput({ kind: "keyDown", key: "Escape" });
  expect(controller.state()).toBe("active");

  // Two real Escape presses within 1s trigger emergency stop.
  clock += 200;
  backend.emitUserInput({ kind: "keyDown", key: "Escape" });
  expect(controller.state()).toBe("stopped");
  expect(backend.monitoring).toBe(false);
  expect(overlayStates).toEqual(["active", "stopped"]);

  // Stopped state rejects all calls without touching capture/inject.
  const capturesBefore = backend.capturedCalls.length;
  await expect(
    controller.execute({ botId: "bot-1", input: { action: "screenshot" } })
  ).rejects.toThrow("user_stopped");
  expect(backend.capturedCalls.length).toBe(capturesBefore);

  // Resume returns to idle and hides overlay.
  controller.resume();
  expect(controller.state()).toBe("idle");
  expect(overlayStates).toEqual(["active", "stopped", "idle"]);

  // Next call re-enters active, then idle timer closes the session after 45ms.
  await controller.execute({ botId: "bot-1", input: { action: "screenshot" } });
  expect(controller.state()).toBe("active");
  await Bun.sleep(75);
  expect(controller.state()).toBe("idle");
  expect(backend.monitoring).toBe(false);
  expect(overlayStates).toEqual(["active", "stopped", "idle", "active", "idle"]);

  controller.dispose();
});

test("mouse movement, clicks, and single keys do not pause control; only Esc×2 pauses and terminate ends without resume", async () => {
  const backend = new FakeScreenBackend();
  const stateChanges: Array<{ state: ScreenSessionState; reason?: string }> = [];
  const controller = new ScreenController({
    backend,
    machineId: "mac-1",
    getLabel: () => "My Mac",
    settleMs: 0,
    onStateChange: (state, reason) => stateChanges.push({ state, reason }),
  });

  await controller.execute({ botId: "bot-a", input: { action: "screenshot" } });
  await controller.execute({ botId: "bot-b", input: { action: "screenshot" } });

  // Large pointer movements, clicks, and non-double-Escape key presses during Drive do NOT interrupt control.
  backend.setInjectImpl(async () => {
    backend.emitUserInput({ kind: "mouseMove", dx: 100, dy: 100, injected: true });
    backend.emitUserInput({ kind: "mouseMove", dx: 80, dy: 60 });
    backend.emitUserInput({ kind: "mouseClick" });
    backend.emitUserInput({ kind: "keyDown", key: "a" });
    backend.emitUserInput({ kind: "keyDown", key: "Escape" });
  });
  await expect(
    controller.execute({ botId: "bot-a", input: { action: "click", x: 100, y: 100 } })
  ).resolves.toMatchObject({ kind: "image" });
  expect(controller.state()).toBe("active");
  expect(backend.releaseAllCount).toBe(0);

  // Two Escape presses during Drive pause control, release keys, and invalidate all bots' frames.
  const injectStarted = deferred();
  backend.setInjectImpl(async (_action, signal) => {
    injectStarted.resolve();
    await new Promise<void>((resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });

  const running = controller.execute({
    botId: "bot-a",
    input: { action: "click", x: 100, y: 100 },
  });
  await injectStarted.promise;
  backend.emitUserInput({ kind: "keyDown", key: "Escape" });
  backend.emitUserInput({ kind: "keyDown", key: "Escape" });

  await expect(running).rejects.toThrow("user_stopped");
  expect(controller.state()).toBe("stopped");
  expect(backend.releaseAllCount).toBe(1);

  // Terminating from paused state returns to idle with reason "ended" and clears frames.
  controller.terminate();
  expect(controller.state()).toBe("idle");
  expect(stateChanges.at(-1)).toEqual({ state: "idle", reason: "ended" });

  // Both bot-a and bot-b must retake a screenshot before using coordinates again.
  backend.setInjectImpl(undefined);
  await expect(
    controller.execute({ botId: "bot-a", input: { action: "click", x: 100, y: 100 } })
  ).rejects.toThrow("screenshot_required");
  await expect(
    controller.execute({ botId: "bot-b", input: { action: "click", x: 100, y: 100 } })
  ).rejects.toThrow("screenshot_required");

  controller.dispose();
});

test("serializes concurrent bot calls, honors AbortSignal in queue and in flight, and aborts on switch-off or suspend", async () => {
  const backend = new FakeScreenBackend();
  let enabled = true;
  const controller = new ScreenController({
    backend,
    machineId: "mac-1",
    getLabel: () => "My Mac",
    isEnabled: () => enabled,
    settleMs: 0,
  });

  const order: string[] = [];
  const firstGate = deferred();
  const firstStarted = deferred();
  let captureCount = 0;
  backend.setCaptureImpl(async (display, maxWidth, signal) => {
    captureCount += 1;
    const id = captureCount;
    order.push(`start-${id}`);
    if (id === 1) {
      firstStarted.resolve();
      await Promise.race([
        firstGate.promise,
        new Promise<never>((_, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
      ]);
    }
    order.push(`end-${id}`);
    return {
      data: Buffer.from(`img-${id}`).toString("base64"),
      mimeType: "image/jpeg",
      width: maxWidth,
      height: 720,
      byteLength: 5,
    };
  });

  const call1 = controller.execute({ botId: "bot-1", input: { action: "screenshot" } });
  await firstStarted.promise;

  const cancel2 = new AbortController();
  const call2 = controller.execute(
    { botId: "bot-2", input: { action: "screenshot" } },
    cancel2.signal
  );
  const call3 = controller.execute({ botId: "bot-3", input: { action: "screenshot" } });

  // Cancel queued call2 before call1 finishes: it exits immediately and never runs.
  cancel2.abort();
  await expect(call2).rejects.toThrow();

  firstGate.resolve();
  await Promise.all([call1, call3]);
  expect(order).toEqual(["start-1", "end-1", "start-2", "end-2"]);

  // Turning off the switch immediately aborts an in-flight call and refuses subsequent calls.
  const slowGate = deferred();
  backend.setCaptureImpl(undefined);
  backend.setInjectImpl(async (_action, signal) => {
    slowGate.resolve();
    await new Promise<void>((_, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const inFlight = controller.execute({
    botId: "bot-1",
    input: { action: "click", x: 100, y: 100 },
  });
  await slowGate.promise;
  enabled = false;
  controller.abortAll("screen_off");
  await expect(inFlight).rejects.toThrow("screen_off");
  expect(backend.releaseAllCount).toBeGreaterThanOrEqual(1);
  expect(controller.state()).toBe("idle");

  await expect(
    controller.execute({ botId: "bot-1", input: { action: "screenshot" } })
  ).rejects.toThrow("screen_off");

  // Re-enable and verify powerMonitor suspend also aborts in-flight call.
  enabled = true;
  backend.setInjectImpl(undefined);
  await controller.execute({ botId: "bot-1", input: { action: "screenshot" } });
  const suspendGate = deferred();
  backend.setInjectImpl(async (_action, signal) => {
    suspendGate.resolve();
    await new Promise<void>((_, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const beforeSleep = controller.execute({
    botId: "bot-1",
    input: { action: "click", x: 100, y: 100 },
  });
  await suspendGate.promise;
  controller.abortAll("system_suspend");
  await expect(beforeSleep).rejects.toThrow("system_suspend");

  controller.dispose();
});

test("enforces Screen Recording, Accessibility, and input monitor requirements", async () => {
  const prompts: string[] = [];
  const backend = new FakeScreenBackend({
    permissions: { screenRecording: false, accessibility: false },
  });
  const controller = new ScreenController({
    backend,
    machineId: "mac-1",
    getLabel: () => "My Mac",
    onGrantMissing: (missing) => prompts.push(missing),
    settleMs: 0,
  });

  // Without Screen Recording, screenshot is refused and prompts user.
  await expect(
    controller.execute({ botId: "bot-1", input: { action: "screenshot" } })
  ).rejects.toThrow("permission_missing");
  expect(prompts).toEqual(["screenRecording"]);
  expect(backend.capturedCalls).toHaveLength(0);

  // With Screen Recording but without Accessibility, screenshots work while Drive actions fail.
  backend.permissionState.screenRecording = true;
  await expect(
    controller.execute({ botId: "bot-1", input: { action: "screenshot" } })
  ).resolves.toMatchObject({ kind: "image" });
  await expect(
    controller.execute({ botId: "bot-1", input: { action: "click", x: 10, y: 10 } })
  ).rejects.toThrow("permission_missing");
  expect(prompts).toEqual(["screenRecording", "accessibility"]);

  // With both grants but unavailable input monitor, Drive actions are refused while screenshots work.
  const noMonitorBackend = new FakeScreenBackend({
    permissions: { screenRecording: true, accessibility: true },
    monitorAvailable: false,
  });
  const noMonitorController = new ScreenController({
    backend: noMonitorBackend,
    machineId: "mac-1",
    getLabel: () => "My Mac",
    settleMs: 0,
  });
  await expect(
    noMonitorController.execute({ botId: "bot-1", input: { action: "screenshot" } })
  ).resolves.toMatchObject({ kind: "image" });
  await expect(
    noMonitorController.execute({ botId: "bot-1", input: { action: "click", x: 10, y: 10 } })
  ).rejects.toThrow("input_monitor_unavailable");

  noMonitorController.dispose();
  controller.dispose();
});

test("Drive action rejected for unavailable monitor from idle does not enter active state, show overlay, or start frame stream", async () => {
  const backend = new FakeScreenBackend({
    permissions: { screenRecording: true, accessibility: true },
    monitorAvailable: false,
  });
  const overlayStates: string[] = [];
  let streamStarts = 0;
  const controller = new ScreenController({
    backend,
    machineId: "mac-no-active-leak",
    getLabel: () => "My Mac",
    overlay: {
      update: (state) => overlayStates.push(state),
    },
    frameStream: {
      start: () => {
        streamStarts += 1;
      },
      setDisplayIndex: () => {},
      stop: () => {},
    },
    settleMs: 0,
  });

  await expect(
    controller.execute({ botId: "bot-1", input: { action: "type", text: "blocked" } })
  ).rejects.toThrow("input_monitor_unavailable");

  expect(controller.state()).toBe("idle");
  expect(overlayStates).toEqual([]);
  expect(streamStarts).toBe(0);

  controller.dispose();
});

test("relay disconnect immediately aborts active run, releases held keys, stops frame stream, and hides overlay", async () => {
  let rejectInject: (() => void) | null = null;
  const backend = new FakeScreenBackend({
    injectImpl: (_action, signal) =>
      new Promise<void>((_resolve, reject) => {
        rejectInject = () => reject(new Error("aborted"));
        signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), {
          once: true,
        });
      }),
  });
  const overlayStates: string[] = [];
  const streamEvents: string[] = [];
  const controller = new ScreenController({
    backend,
    machineId: "mac-disconnect",
    getLabel: () => "My Mac",
    overlay: {
      update: (state) => overlayStates.push(state),
    },
    frameStream: {
      start: () => streamEvents.push("start"),
      setDisplayIndex: () => {},
      stop: (reason) => streamEvents.push(`stop:${reason ?? "none"}`),
    },
    sessionIdleMs: 30_000,
    settleMs: 0,
  });

  await controller.execute({ botId: "bot-1", input: { action: "screenshot" } });
  expect(controller.state()).toBe("active");

  const inFlight = controller.execute({
    botId: "bot-1",
    input: { action: "click", x: 100, y: 100 },
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(rejectInject).not.toBeNull();

  // Simulate machineEnrollment onConnection(null) disconnect cleanup.
  const { handleScreenEnrollmentConnectionChange } = await import(
    "../../src/main/host/screen/frame-stream"
  );
  let configuredConnection: unknown = "initial";
  handleScreenEnrollmentConnectionChange(null, {
    screenStreamClient: { configure: (conn) => (configuredConnection = conn) },
    screenFrameStream: { stop: (reason) => streamEvents.push(`direct-stop:${reason ?? "none"}`) },
    screenController: controller,
  });

  await expect(inFlight).rejects.toThrow("machine_disconnected");
  expect(configuredConnection).toBeNull();
  expect(controller.state()).toBe("idle");
  expect(overlayStates.at(-1)).toBe("idle");
  expect(backend.releaseAllCount).toBeGreaterThanOrEqual(1);
  expect(backend.monitoring).toBe(false);
  expect(streamEvents.some((e) => e.startsWith("stop:"))).toBe(true);

  controller.dispose();
});

test("mouse movement during wait step inside a Drive batch does not abort remaining actions, while Esc×2 does", async () => {
  const backend = new FakeScreenBackend();
  let triggerEscapeTwice = false;
  const controller = new ScreenController({
    backend,
    machineId: "mac-wait-takeover",
    getLabel: () => "My Mac",
    settleMs: 0,
    sleep: async (_ms, signal) => {
      // Simulate real user mouse movement during the wait step: must NOT interrupt.
      backend.emitUserInput({ kind: "mouseMove", dx: 30, dy: 0, injected: false });
      if (triggerEscapeTwice) {
        backend.emitUserInput({ kind: "keyDown", key: "Escape", injected: false });
        backend.emitUserInput({ kind: "keyDown", key: "Escape", injected: false });
      }
      signal?.throwIfAborted();
    },
  });

  await controller.execute({ botId: "bot-1", input: { action: "screenshot" } });

  const okResult = await controller.execute({
    botId: "bot-1",
    input: {
      action: "click",
      x: 100,
      y: 100,
      then: [
        { action: "wait", durationMs: 250 },
        { action: "type", text: "allowed-after-mouse-move" },
      ],
    },
  });
  expect(okResult.kind).toBe("image");
  expect(backend.injectedActions).toEqual([
    { action: "click", x: 200, y: 200 },
    { action: "type", text: "allowed-after-mouse-move" },
  ]);

  // Pressing Esc twice during wait aborts wait and skips trailing actions.
  backend.injectedActions.length = 0;
  triggerEscapeTwice = true;
  await expect(
    controller.execute({
      botId: "bot-1",
      input: {
        action: "click",
        x: 100,
        y: 100,
        then: [
          { action: "wait", durationMs: 250 },
          { action: "type", text: "must-not-be-typed" },
        ],
      },
    })
  ).rejects.toThrow("user_stopped");

  expect(backend.injectedActions).toEqual([{ action: "click", x: 200, y: 200 }]);
  expect(controller.frameFor("bot-1")).toBeUndefined();

  controller.dispose();
});

test("structured logs record metadata only and never contain typed text or screenshot bytes (task 1.7)", async () => {
  const logs: HostScreenLogEntry[] = [];
  const secretTypedText = "TopSecretPassphrase_987654321!";
  const secretImagePayload = Buffer.from("SENSITIVE_SCREENSHOT_PIXEL_BYTES_XYZ").toString("base64");

  const backend = new FakeScreenBackend({
    captureImpl: async () => ({
      data: secretImagePayload,
      mimeType: "image/jpeg",
      width: 1280,
      height: 720,
      byteLength: 36,
    }),
  });

  const controller = new ScreenController({
    backend,
    machineId: "mac-privacy-test",
    getLabel: () => "Private Mac",
    logger: createHostScreenLogger((entry) => logs.push(entry)),
    settleMs: 0,
  });

  await controller.execute({
    botId: "bot-privacy",
    callId: "call-1",
    input: { action: "screenshot" },
  });
  await controller.execute({
    botId: "bot-privacy",
    callId: "call-2",
    input: {
      action: "click",
      x: 120,
      y: 240,
      then: [{ action: "type", text: secretTypedText }],
    },
  });

  // Also test error path where error message contains sensitive text.
  backend.setInjectImpl(async () => {
    throw new Error(`Unexpected widget label: ${secretTypedText}`);
  });
  await expect(
    controller.execute({
      botId: "bot-privacy",
      callId: "call-3",
      input: { action: "type", text: secretTypedText },
    })
  ).rejects.toThrow();

  expect(logs).toHaveLength(3);
  expect(logs[0]).toMatchObject({
    event: "host_screen",
    machineId: "mac-privacy-test",
    botId: "bot-privacy",
    callId: "call-1",
    actions: ["screenshot"],
    result: "ok",
  });
  expect(logs[1]).toMatchObject({
    event: "host_screen",
    machineId: "mac-privacy-test",
    botId: "bot-privacy",
    callId: "call-2",
    actions: ["click", "type"],
    result: "ok",
  });
  expect(logs[2]).toMatchObject({
    event: "host_screen",
    machineId: "mac-privacy-test",
    botId: "bot-privacy",
    callId: "call-3",
    actions: ["type"],
    result: "error",
    reasonCode: "execution_failed",
  });

  const serialized = JSON.stringify(logs);
  expect(serialized).not.toContain(secretTypedText);
  expect(serialized).not.toContain(secretImagePayload);
  expect(serialized).not.toContain("SENSITIVE_SCREENSHOT");

  controller.dispose();
});

test("computer settings default screenControlEnabled to false and settings UI hides in enterprise space", async () => {
  const root = await mkdtemp(join(tmpdir(), "outcomego-screen-settings-"));
  try {
    const store = createComputerSettingsStore(join(root, "computer-settings.json"));
    expect((await store.read()).screenControlEnabled).toBe(false);
    expect((await store.update({ screenControlEnabled: true })).screenControlEnabled).toBe(true);
    expect((await store.read()).screenControlEnabled).toBe(true);
    expect((await store.update({ screenControlEnabled: false })).screenControlEnabled).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }

  expect(shouldShowScreenControlSettings({ screenControlSupported: true }, false)).toBe(true);
  expect(shouldShowScreenControlSettings({ screenControlSupported: true }, true)).toBe(false);
  expect(shouldShowScreenControlSettings({ screenControlSupported: false }, false)).toBe(false);
});

const voiceScreen = () => {
  const backend = new FakeScreenBackend();
  let now = 0;
  const states: ScreenSessionState[] = [];
  const stream = new HostScreenFrameStream({
    backend, now: () => now, captureIntervalMs: 10000,
    sink: { sendFrame: () => true, stop: () => {} }, filter: { debounceMs: 0 },
  });
  const controller = new ScreenController({
    backend, frameStream: stream, overlay: { update: state => states.push(state) },
    machineId: "mac", getLabel: () => "Mac", sessionIdleMs: 10, settleMs: 0,
  });
  return { controller, backend, stream, states, tick: (ms: number) => { now += ms; } };
};

const sync = { botId: "bot", frameSeq: 1, display: 0, width: 1280, height: 720 };

test("voice keeps the overlay and stream alive after tools idle until the last call ends", async () => {
  const { controller, backend, stream, states } = voiceScreen();
  try {
    await controller.voiceSession({ action: "start", voiceSessionId: "one" });
    await controller.voiceSession({ action: "start", voiceSessionId: "two" });
    expect(await stream.captureOnce()).toBe(true);
    expect((await controller.syncFrame(sync)).frame).toEqual({ display: 0, width: 1280, height: 720, displays: 1 });
    await controller.execute({ botId: "bot", input: { action: "move", x: 100, y: 50 } });
    expect(backend.injectedActions).toEqual([{ action: "move", x: 200, y: 100 }]);
    await controller.voiceSession({ action: "stop", voiceSessionId: "one" });
    await Bun.sleep(40);
    expect(stream.isActive()).toBe(true);
    expect(states).toEqual(["active"]);
    await controller.voiceSession({ action: "stop", voiceSessionId: "two" });
    expect(states).toEqual(["active", "idle"]);
    expect(stream.isActive()).toBe(false);
    expect(backend.monitoring).toBe(false);
    expect(backend.releaseAllCount).toBeGreaterThan(0);
    await expect(controller.syncFrame(sync)).rejects.toThrow("frame_stale");
  } finally {
    controller.dispose();
  }
});

test("voice limits changing frames to 1 fps and rejects superseded geometry and emergency stop", async () => {
  const { controller, backend, stream, tick } = voiceScreen();
  try {
    await controller.voiceSession({ action: "start", voiceSessionId: "call" });
    await stream.captureOnce();
    const frame = await backend.capture(backend.displayList[0]!, 1280);
    frame.lumaSample!.fill(20);
    backend.setCaptureImpl(() => frame);
    tick(999);
    expect(await stream.captureOnce()).toBe(false);
    tick(1);
    expect(await stream.captureOnce()).toBe(true);
    tick(1000);
    expect(await stream.captureOnce()).toBe(false);
    await expect(controller.syncFrame(sync)).rejects.toThrow("frame_stale");
    const latest = { ...sync, frameSeq: 2 };
    await controller.syncFrame(latest);
    backend.displayList[0]!.bounds.x++;
    await expect(controller.syncFrame(latest)).rejects.toThrow("frame_stale");
    backend.displayList[0]!.bounds.x--;
    await controller.voiceSession({ action: "emergency_stop", voiceSessionId: "call" });
    expect(controller.state()).toBe("stopped");
    expect(stream.isActive()).toBe(false);
    expect(backend.releaseAllCount).toBeGreaterThan(0);
    await expect(controller.syncFrame(latest)).rejects.toThrow("frame_stale");
    await expect(controller.voiceSession({ action: "start", voiceSessionId: "call" })).rejects.toThrow("user_stopped");
  } finally {
    controller.dispose();
  }
});

test("mouse movement during voice drive does not pause control; Esc×2 pauses and invalidates the reference", async () => {
  const { controller, backend, stream } = voiceScreen();
  try {
    await controller.voiceSession({ action: "start", voiceSessionId: "call" });
    await stream.captureOnce();
    await controller.syncFrame(sync);
    backend.setInjectImpl(() => backend.emitUserInput({ kind: "mouseMove", dx: 80, dy: 20 }));
    await expect(controller.execute({ botId: "bot", input: { action: "move", x: 5, y: 5 } }))
      .resolves.toMatchObject({ kind: "image" });
    expect(controller.state()).toBe("active");

    backend.setInjectImpl(() => {
      backend.emitUserInput({ kind: "keyDown", key: "Escape" });
      backend.emitUserInput({ kind: "keyDown", key: "Escape" });
    });
    await expect(controller.execute({ botId: "bot", input: { action: "move", x: 5, y: 5 } }))
      .rejects.toThrow("user_stopped");
    expect(controller.state()).toBe("stopped");
    expect(controller.frameFor("bot")).toBeUndefined();
    await expect(controller.syncFrame(sync)).rejects.toThrow("frame_stale");
  } finally {
    controller.dispose();
  }
});

test("hangup during permission preflight cannot reactivate voice capture", async () => {
  const { controller, backend, stream } = voiceScreen();
  const grants = deferred();
  backend.permissions = async () => {
    await grants.promise;
    return backend.permissionState;
  };
  const start = controller.voiceSession({ action: "start", voiceSessionId: "call" });
  await controller.voiceSession({ action: "stop", voiceSessionId: "call" });
  grants.resolve();
  await expect(start).rejects.toThrow("user_stopped");
  expect(stream.isActive()).toBe(false);
  expect(backend.monitoring).toBe(false);
  expect(controller.state()).toBe("idle");
  controller.dispose();
});

test("voice confirmation is local, emits both states and rechecks authority before injection", async () => {
  const backend = new FakeScreenBackend({
    inspectImpl: () => ({ role: "AXButton", title: "Send", secure: false }),
  });
  const started = deferred();
  const decision = deferred<"confirm">();
  const events: unknown[] = [];
  const controller = new ScreenController({
    backend, machineId: "mac", getLabel: () => "Mac", settleMs: 0,
    frameStream: { start() {}, setDisplayIndex() {}, stop() {}, confirmation: e => events.push(e) },
    confirmer: { confirm: () => { started.resolve(); return decision.promise; } },
  });
  try {
    const voiceSessionId = "one";
    const start = await controller.voiceSession({ action: "start", voiceSessionId });
    const auth = { voiceSessionId, voiceAuthEpoch: start.authEpoch };
    await controller.voiceSession({ action: "start", voiceSessionId: "two" });
    const action = () => controller.execute({ botId: "bot", callId: "call", input: { action: "key", key: "Return", ...auth } });
    const first = action();
    await started.promise;
    const queued = action();
    backend.emitUserInput({ kind: "mouseMove", dx: 99, dy: 0 });
    expect(controller.state()).toBe("active");
    expect(events).toMatchObject([{ status: "pending", category: "send", callId: "call", voiceSessionId }]);
    await controller.voiceSession({ action: "stop", voiceSessionId });
    const next = await controller.voiceSession({ action: "start", voiceSessionId });
    expect(next.authEpoch!).toBeGreaterThan(start.authEpoch!);
    decision.resolve("confirm");
    for (const result of await Promise.allSettled([first, queued, action(), controller.syncFrame({ ...sync, ...auth }),
      controller.listAccessibilityControls(auth)])) {
      expect(result.status).toBe("rejected");
      if (result.status === "rejected") expect(result.reason.message).toBe("screen_voice_session_revoked");
    }
    expect(events.at(-1)).toMatchObject({ status: "resolved", callId: "call" });
    expect(backend.injectedActions).toHaveLength(0);
  } finally { controller.dispose(); }
});

test("mouse movement and single keys keep voice active between actions; only Esc×2 pauses and revokes voice", async () => {
  const { controller, backend, stream } = voiceScreen();
  const reasons: unknown[] = [];
  const stop = stream.stop.bind(stream);
  stream.stop = reason => { reasons.push(reason); stop(reason); };
  try {
    const { authEpoch } = await controller.voiceSession({ action: "start", voiceSessionId: "voice" });
    backend.emitUserInput({ kind: "mouseMove", dx: 120, dy: 40 });
    backend.emitUserInput({ kind: "mouseClick" });
    backend.emitUserInput({ kind: "keyDown", key: "a" });
    backend.emitUserInput({ kind: "keyDown", key: "Escape" });
    expect(controller.state()).toBe("active");
    expect(reasons).toHaveLength(0);

    backend.emitUserInput({ kind: "keyDown", key: "Escape" });
    expect(controller.state()).toBe("stopped");
    expect(reasons).toContain("user_stopped");
    controller.resume();
    await expect(controller.execute({ botId: "bot", input: {
      action: "key", key: "Return", voiceSessionId: "voice", voiceAuthEpoch: authEpoch,
    } })).rejects.toThrow("screen_voice_session_revoked");
    expect(controller.state()).toBe("idle");
  } finally { controller.dispose(); }
});

test("terminate ends an active or paused voice session to idle without keeping the paused banner", async () => {
  const backend = new FakeScreenBackend();
  const transitions: Array<{ state: ScreenSessionState; reason?: string }> = [];
  const stream = new HostScreenFrameStream({
    backend, now: () => 0, captureIntervalMs: 10000,
    sink: { sendFrame: () => true, stop: () => {} }, filter: { debounceMs: 0 },
  });
  const controller = new ScreenController({
    backend, frameStream: stream,
    onStateChange: (state, reason) => transitions.push({ state, reason }),
    machineId: "mac", getLabel: () => "Mac", sessionIdleMs: 10, settleMs: 0,
  });
  try {
    await controller.voiceSession({ action: "start", voiceSessionId: "voice" });
    expect(controller.state()).toBe("active");
    controller.stop();
    expect(controller.state()).toBe("stopped");
    controller.terminate();
    expect(controller.state()).toBe("idle");
    expect(stream.isActive()).toBe(false);
    expect(backend.monitoring).toBe(false);
    expect(transitions).toEqual([
      { state: "active", reason: undefined },
      { state: "stopped", reason: undefined },
      { state: "idle", reason: "ended" },
    ]);
  } finally {
    controller.dispose();
  }
});

test("voice coordinates cannot cross a changed frame between sync and injection", async () => {
  const { controller, backend, stream, tick } = voiceScreen();
  try {
    const voiceSessionId = "voice";
    const { authEpoch } = await controller.voiceSession({ action: "start", voiceSessionId });
    const auth = { voiceSessionId, voiceAuthEpoch: authEpoch };
    await stream.captureOnce();
    await controller.syncFrame({ ...sync, ...auth });
    const frame = await backend.capture(backend.displayList[0]!, 1280);
    frame.lumaSample!.fill(30);
    backend.setCaptureImpl(() => frame);
    tick(1100);
    expect(await stream.captureOnce()).toBe(true);
    await expect(controller.execute({ botId: "bot", input: { ...auth, action: "click", x: 5, y: 5 } }))
      .rejects.toThrow("frame_stale");
    expect(backend.injectedActions).toHaveLength(0);
  } finally { controller.dispose(); }
});
