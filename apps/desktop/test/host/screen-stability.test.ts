import { describe, expect, test } from "bun:test";
import { ScreenController } from "../../src/main/host/screen/controller";
import {
  ElectronScreenBackend,
  type ElectronScreenRuntime,
} from "../../src/main/host/screen/electron-capture";
import { FakeScreenBackend } from "../../src/main/host/screen/fake-backend";
import {
  SAMPLE_GRID_SIZE,
  SAMPLE_GRID_WIDTH,
  TILE_COLUMNS,
  TILE_COUNT,
  TILE_SAMPLE_STEP_X,
  TILE_SAMPLE_STEP_Y,
} from "../../src/main/host/screen/pixel-diff";
import { waitForStableScreen } from "../../src/main/host/screen/stability";

function makeGrid(luma: number): Uint8Array {
  const grid = new Uint8Array(SAMPLE_GRID_SIZE);
  grid.fill(luma);
  return grid;
}

function paintTiles(
  source: Uint8Array,
  tileCount: number,
  luma: number,
  startTile = 0
): Uint8Array {
  const next = new Uint8Array(source);
  for (let i = 0; i < tileCount; i++) {
    const tileIdx = (startTile + i) % TILE_COUNT;
    const tileX = tileIdx % TILE_COLUMNS;
    const tileY = Math.floor(tileIdx / TILE_COLUMNS);
    const gxStart = tileX * TILE_SAMPLE_STEP_X;
    const gyStart = tileY * TILE_SAMPLE_STEP_Y;
    for (let dy = 0; dy < TILE_SAMPLE_STEP_Y; dy++) {
      for (let dx = 0; dx < TILE_SAMPLE_STEP_X; dx++) {
        next[(gyStart + dy) * SAMPLE_GRID_WIDTH + (gxStart + dx)] = luma;
      }
    }
  }
  return next;
}

function makeFakeClock() {
  let now = 10_000;
  return {
    now: () => now,
    sleep: async (ms: number, signal?: AbortSignal) => {
      signal?.throwIfAborted();
      now += ms;
    },
  };
}

describe("Task 3.2: pixel-based screen stability detection", () => {
  test("settles quickly (faster than old 500 ms wait) when the screen is already calm", async () => {
    const clock = makeFakeClock();
    const calm = makeGrid(120);
    const backend = new FakeScreenBackend({
      captureImpl: () => {
        const bytes = Buffer.from("calm-frame");
        return {
          data: bytes.toString("base64"),
          mimeType: "image/jpeg",
          width: 1280,
          height: 720,
          byteLength: bytes.byteLength,
          lumaSample: calm,
        };
      },
    });

    const controller = new ScreenController({
      backend,
      machineId: "mac-1",
      getLabel: () => "My Mac",
      now: clock.now,
      sleep: clock.sleep,
    });

    await controller.execute({ botId: "bot-1", input: { action: "screenshot" } });
    const started = clock.now();
    const result = await controller.execute({
      botId: "bot-1",
      input: { action: "click", x: 100, y: 100 },
    });
    const elapsed = clock.now() - started;

    expect(result.stable).toBe(true);
    expect(result.stabilityNote).toBeUndefined();
    expect(elapsed).toBe(240); // Default 240 ms quiet window (< old fixed 500 ms)
    controller.dispose();
  });

  test("waits out a multi-frame UI render transition and returns the latest settled frame", async () => {
    const clock = makeFakeClock();
    const frames = [
      { tag: "anim-0", grid: makeGrid(40) },
      { tag: "anim-1", grid: paintTiles(makeGrid(40), 40, 120, 0) },
      { tag: "anim-2", grid: paintTiles(makeGrid(40), 80, 180, 0) },
      { tag: "settled-final", grid: paintTiles(makeGrid(40), 120, 220, 0) },
    ];
    let captureIdx = 0;

    const backend = new FakeScreenBackend({
      captureImpl: () => {
        const picked = frames[Math.min(captureIdx, frames.length - 1)]!;
        captureIdx += 1;
        const bytes = Buffer.from(picked.tag);
        return {
          data: bytes.toString("base64"),
          mimeType: "image/jpeg",
          width: 1280,
          height: 720,
          byteLength: bytes.byteLength,
          lumaSample: picked.grid,
        };
      },
    });

    const controller = new ScreenController({
      backend,
      machineId: "mac-1",
      getLabel: () => "My Mac",
      stability: {
        pollIntervalMs: 80,
        stableDurationMs: 240,
        timeoutMs: 2_000,
      },
      now: clock.now,
      sleep: clock.sleep,
    });

    // Initial screenshot consumes anim-0; reset index so post-click sees the full transition.
    await controller.execute({ botId: "bot-1", input: { action: "screenshot" } });
    captureIdx = 0;

    const started = clock.now();
    const res = await controller.execute({
      botId: "bot-1",
      input: { action: "click", x: 200, y: 150 },
    });
    const elapsed = clock.now() - started;

    expect(res.stable).toBe(true);
    expect(res.stabilityNote).toBeUndefined();
    expect(Buffer.from(res.data, "base64").toString()).toBe("settled-final");
    // 3 transitions (0 -> 80 -> 160 -> 240 ms) + 240 ms quiet = 480 ms total.
    expect(elapsed).toBe(480);
    controller.dispose();
  });

  test("ignores localized 1-2 tile jitter (menu clock / blinking caret) so stability does not timeout", async () => {
    const clock = makeFakeClock();
    const base = makeGrid(100);
    let idx = 0;

    const backend = new FakeScreenBackend({
      captureImpl: () => {
        idx += 1;
        const grid = paintTiles(base, (idx % 2) + 1, idx % 2 === 0 ? 200 : 100, 0);
        const bytes = Buffer.from(`jitter-${idx}`);
        return {
          data: bytes.toString("base64"),
          mimeType: "image/jpeg",
          width: 1280,
          height: 720,
          byteLength: bytes.byteLength,
          lumaSample: grid,
        };
      },
    });

    const settled = await waitForStableScreen({
      backend,
      display: backend.displayList[0]!,
      maxWidth: 1280,
      pollIntervalMs: 80,
      stableDurationMs: 240,
      timeoutMs: 2_000,
      now: clock.now,
      sleep: clock.sleep,
    });

    expect(settled.stable).toBe(true);
    expect(settled.stabilityNote).toBeUndefined();
    expect(settled.elapsedMs).toBe(240);
  });

  test("times out on continuously changing screen, returning latest frame with stable=false and explanation", async () => {
    const clock = makeFakeClock();
    let idx = 0;

    const backend = new FakeScreenBackend({
      captureImpl: () => {
        idx += 1;
        const grid = paintTiles(makeGrid(20), 100, 50 + ((idx * 37) % 180), (idx * 5) % TILE_COUNT);
        const bytes = Buffer.from(`video-frame-${idx}`);
        return {
          data: bytes.toString("base64"),
          mimeType: "image/jpeg",
          width: 1280,
          height: 720,
          byteLength: bytes.byteLength,
          lumaSample: grid,
        };
      },
    });

    const controller = new ScreenController({
      backend,
      machineId: "mac-1",
      getLabel: () => "My Mac",
      stability: {
        pollIntervalMs: 100,
        stableDurationMs: 240,
        timeoutMs: 600,
      },
      now: clock.now,
      sleep: clock.sleep,
    });

    await controller.execute({ botId: "bot-1", input: { action: "screenshot" } });
    const countBeforeClick = idx;

    const result = await controller.execute({
      botId: "bot-1",
      input: { action: "click", x: 100, y: 100 },
    });

    expect(result.stable).toBe(false);
    expect(result.stabilityNote).toContain("did not stabilize within 600ms");
    // Must return the very latest captured frame (not the initial stale frame).
    expect(idx).toBeGreaterThan(countBeforeClick + 1);
    expect(Buffer.from(result.data, "base64").toString()).toBe(`video-frame-${idx}`);
    controller.dispose();
  });

  test("detects slow monotonic fade against stable baseline instead of declaring early stability", async () => {
    const clock = makeFakeClock();
    // Luminance increases by +3 per poll (<= 6 between consecutive frames, but > 6 after 3 polls).
    let step = 0;
    const backend = new FakeScreenBackend({
      captureImpl: () => {
        const luma = step <= 5 ? 100 + step * 3 : 115;
        step += 1;
        const bytes = Buffer.from(`fade-${luma}`);
        return {
          data: bytes.toString("base64"),
          mimeType: "image/jpeg",
          width: 1280,
          height: 720,
          byteLength: bytes.byteLength,
          lumaSample: makeGrid(luma),
        };
      },
    });

    const settled = await waitForStableScreen({
      backend,
      display: backend.displayList[0]!,
      maxWidth: 1280,
      pollIntervalMs: 80,
      stableDurationMs: 240,
      timeoutMs: 2_000,
      now: clock.now,
      sleep: clock.sleep,
    });

    expect(settled.stable).toBe(true);
    // At t=240 ms luma was 109 (delta 9 > 6 from baseline 100), so it reset and settled at luma 115!
    expect(Buffer.from(settled.frame.data, "base64").toString()).toBe("fade-115");
    expect(settled.elapsedMs).toBeGreaterThan(240);
  });

  test("skips stability polling for trailing wait and screenshot, and aborts cleanly on Escx2", async () => {
    const clock = makeFakeClock();
    const backend = new FakeScreenBackend();
    const controller = new ScreenController({
      backend,
      machineId: "mac-1",
      getLabel: () => "My Mac",
      stability: {
        pollIntervalMs: 80,
        stableDurationMs: 240,
        timeoutMs: 2_000,
      },
      now: clock.now,
      sleep: clock.sleep,
    });

    // Screenshot captures once with no stability wait.
    const shot = await controller.execute({ botId: "bot-1", input: { action: "screenshot" } });
    expect(shot.stable).toBe(true);
    expect(backend.capturedCalls).toHaveLength(1);

    // Trailing wait skips stability wait too (only 1 post-action capture).
    const waitRes = await controller.execute({
      botId: "bot-1",
      input: { action: "click", x: 10, y: 10, then: [{ action: "wait", durationMs: 50 }] },
    });
    expect(waitRes.stable).toBe(true);
    expect(backend.capturedCalls).toHaveLength(2);

    // Interrupting during stability wait throws user_stopped immediately.
    let stopTriggered = false;
    const realSleepController = new ScreenController({
      backend,
      machineId: "mac-2",
      getLabel: () => "My Mac",
      stability: {
        pollIntervalMs: 50,
        stableDurationMs: 300,
        timeoutMs: 2_000,
      },
      sleep: async (ms, signal) => {
        if (!stopTriggered) {
          stopTriggered = true;
          realSleepController.stop();
        }
        signal?.throwIfAborted();
        await new Promise((resolve) => setTimeout(resolve, ms));
      },
    });
    await realSleepController.execute({ botId: "bot-1", input: { action: "screenshot" } });
    await expect(
      realSleepController.execute({ botId: "bot-1", input: { action: "click", x: 10, y: 10 } })
    ).rejects.toThrow("user_stopped");

    controller.dispose();
    realSleepController.dispose();
  });

  test("encodes JPEG only once for the final returned frame when backend supports captureRaw", async () => {
    const clock = makeFakeClock();
    let toJpegCalls = 0;
    const bitmap = new Uint8Array(1280 * 720 * 4);
    bitmap.fill(140);

    const runtime: ElectronScreenRuntime = {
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
              toBitmap: () => bitmap,
              resize: () => {
                throw new Error("unexpected resize");
              },
              toJPEG: () => {
                toJpegCalls += 1;
                return new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
              },
            },
          },
        ],
      },
      systemPreferences: {
        getMediaAccessStatus: () => "granted",
        isTrustedAccessibilityClient: () => true,
      },
    };

    const backend = new ElectronScreenBackend(async () => runtime);
    const displays = await backend.displays();
    const settled = await waitForStableScreen({
      backend,
      display: displays[0]!,
      maxWidth: 1280,
      pollIntervalMs: 80,
      stableDurationMs: 240,
      timeoutMs: 2_000,
      now: clock.now,
      sleep: clock.sleep,
    });

    expect(settled.stable).toBe(true);
    expect(settled.captures).toBe(4); // t=0, 80, 160, 240 ms
    expect(toJpegCalls).toBe(1); // Only the final settled frame paid JPEG encoding cost
  });

  test("pauses frame stream sampling during post-action stability wait and resumes afterward", async () => {
    const events: string[] = [];
    const calm = makeGrid(120);
    const backend = new FakeScreenBackend({
      captureImpl: () => {
        events.push("capture");
        const bytes = Buffer.from("calm");
        return {
          data: bytes.toString("base64"),
          mimeType: "image/jpeg",
          width: 1280,
          height: 720,
          byteLength: bytes.byteLength,
          lumaSample: calm,
        };
      },
    });

    const controller = new ScreenController({
      backend,
      machineId: "mac-pause-stream",
      getLabel: () => "My Mac",
      frameStream: {
        start: () => events.push("stream:start"),
        setDisplayIndex: () => {},
        pause: () => events.push("stream:pause"),
        resume: () => events.push("stream:resume"),
        stop: () => events.push("stream:stop"),
      },
      stability: {
        pollIntervalMs: 10,
        stableDurationMs: 20,
        timeoutMs: 200,
      },
    });

    await controller.execute({ botId: "bot-1", input: { action: "screenshot" } });
    events.length = 0;

    await controller.execute({ botId: "bot-1", input: { action: "click", x: 100, y: 100 } });

    const pauseIndex = events.indexOf("stream:pause");
    const firstCaptureIndex = events.indexOf("capture");
    const lastCaptureIndex = events.lastIndexOf("capture");
    const resumeIndex = events.indexOf("stream:resume");

    expect(pauseIndex).toBeGreaterThanOrEqual(0);
    expect(resumeIndex).toBeGreaterThan(lastCaptureIndex);
    expect(firstCaptureIndex).toBeGreaterThan(pauseIndex);

    controller.dispose();
  });
});
