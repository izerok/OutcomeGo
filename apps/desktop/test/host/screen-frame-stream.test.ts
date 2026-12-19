import { describe, expect, test } from "bun:test";
import type { IncomingMessage } from "node:http";
import { WebSocketServer } from "ws";
import {
  HOST_SCREEN_STREAM_PROTOCOL,
  type HostScreenStreamEndReason,
  type HostScreenStreamFrameMessage,
} from "@outcomego/contracts/host-screen";
import { ScreenController } from "../../src/main/host/screen/controller";
import {
  ElectronScreenBackend,
  type ElectronScreenRuntime,
} from "../../src/main/host/screen/electron-capture";
import { FakeScreenBackend } from "../../src/main/host/screen/fake-backend";
import {
  DesktopScreenStreamClient,
  HostScreenFrameStream,
  type ScreenFrameStreamSink,
} from "../../src/main/host/screen/frame-stream";
import {
  ChangeGatedFrameFilter,
  compareGrayscaleSamples,
  SAMPLE_GRID_HEIGHT,
  SAMPLE_GRID_SIZE,
  SAMPLE_GRID_WIDTH,
  sampleGrayscaleFromBitmap,
  TILE_COLUMNS,
  TILE_COUNT,
  TILE_PIXEL_SIZE,
  TILE_ROWS,
  TILE_SAMPLE_STEP_X,
  TILE_SAMPLE_STEP_Y,
} from "../../src/main/host/screen/pixel-diff";
import {
  ScreenFrameStreamService,
  type ScreenStreamConnection,
} from "../../../../apps/server/src/services/screen-frame-stream-service";

/** Builds a synthetic 128x72 grayscale grid filled with `baseLuma`. */
function makeGrid(baseLuma = 100): Uint8Array {
  const grid = new Uint8Array(SAMPLE_GRID_SIZE);
  grid.fill(baseLuma);
  return grid;
}

/** Paints `tileCount` distinct 40x40 tiles (starting at `startTile`) with `luma` on a 128x72 grid. */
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

/** Builds a synthetic BGRA bitmap of `width` x `height` filled with a uniform grayscale value. */
function makeBitmap(width: number, height: number, luma: number): Uint8Array {
  const buf = new Uint8Array(width * height * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = luma;
    buf[i + 1] = luma;
    buf[i + 2] = luma;
    buf[i + 3] = 255;
  }
  return buf;
}

describe("real-pixel diff (128x72 grayscale, 32x18 tiles, threshold 6)", () => {
  test("samples 1280x720 BGRA bitmap into 128x72 grid and enforces luminance threshold > 6", () => {
    const width = 1280;
    const height = 720;
    const base = makeBitmap(width, height, 100);
    const smallNoise = makeBitmap(width, height, 106); // delta === 6 must NOT trigger
    const aboveThreshold = makeBitmap(width, height, 100);

    // Paint one exact 40x40 tile at tile (2, 3) => x: 80..119, y: 120..159 with delta 7.
    for (let y = 3 * TILE_PIXEL_SIZE; y < 4 * TILE_PIXEL_SIZE; y++) {
      for (let x = 2 * TILE_PIXEL_SIZE; x < 3 * TILE_PIXEL_SIZE; x++) {
        const offset = (y * width + x) * 4;
        aboveThreshold[offset] = 107;
        aboveThreshold[offset + 1] = 107;
        aboveThreshold[offset + 2] = 107;
      }
    }

    const sBase = sampleGrayscaleFromBitmap(base, width, height);
    const sNoise = sampleGrayscaleFromBitmap(smallNoise, width, height);
    const sChanged = sampleGrayscaleFromBitmap(aboveThreshold, width, height);

    expect(sBase.length).toBe(SAMPLE_GRID_WIDTH * SAMPLE_GRID_HEIGHT);
    expect(TILE_COLUMNS * TILE_ROWS).toBe(576);

    const noiseDiff = compareGrayscaleSamples(sBase, sNoise);
    expect(noiseDiff.changedTiles).toBe(0);
    expect(noiseDiff.changedSamples).toBe(0);
    expect(noiseDiff.boundingBox).toBeNull();

    const tileDiff = compareGrayscaleSamples(sBase, sChanged);
    expect(tileDiff.changedTiles).toBe(1);
    expect(tileDiff.totalTiles).toBe(576);
    expect(tileDiff.changedSamples).toBe(16);
    expect(tileDiff.boundingBox).toEqual({
      x: 2 * TILE_PIXEL_SIZE,
      y: 3 * TILE_PIXEL_SIZE,
      width: TILE_PIXEL_SIZE,
      height: TILE_PIXEL_SIZE,
    });
  });

  test("synthetic sequences: static, small-area jitter, large-area change, and continuous video rate cap", () => {
    // 1. Static screen over 10 seconds at 10 fps (100 captures): only initial frame sent (near-zero traffic).
    const staticFilter = new ChangeGatedFrameFilter();
    const base = makeGrid(100);
    let staticSent = 0;
    for (let step = 0; step < 100; step++) {
      const decision = staticFilter.evaluate(base, step * 100);
      if (decision.shouldSend) staticSent += 1;
    }
    expect(staticSent).toBe(1);

    // 2. Small-area jitter (1-2 tiles oscillating every frame like menu bar clock / blinking caret)
    //    plus transient 1-frame 20-tile flicker: zero extra frames sent after initial baseline.
    const jitterFilter = new ChangeGatedFrameFilter();
    let jitterSent = 0;
    expect(jitterFilter.evaluate(base, 0).shouldSend).toBe(true);
    for (let step = 1; step < 100; step++) {
      let frame: Uint8Array;
      if (step === 30 || step === 60) {
        // Single-frame transient spike (20 tiles) that reverts on step + 1.
        frame = paintTiles(base, 20, 220, 10);
      } else {
        // 1 or 2 tiles blinking every 100 ms.
        frame = paintTiles(base, (step % 2) + 1, step % 2 === 0 ? 180 : 100, 0);
      }
      const decision = jitterFilter.evaluate(frame, step * 100);
      if (decision.shouldSend) jitterSent += 1;
    }
    expect(jitterSent).toBe(0);

    // 3. Large-area change: silent while idle, emits once after debounce when 40 tiles change, then silent again.
    const largeFilter = new ChangeGatedFrameFilter();
    const sentTimes: number[] = [];
    const changed = paintTiles(base, 40, 210, 50);
    for (let step = 0; step < 60; step++) {
      const t = step * 100;
      const frame = step >= 15 ? changed : base;
      const decision = largeFilter.evaluate(frame, t);
      if (decision.shouldSend) sentTimes.push(t);
    }
    expect(sentTimes).toEqual([0, 1700]); // initial at 0 ms, changed at 1500 ms + >= 150 ms debounce -> 1700 ms

    // 4. Continuous video-like changes: every 100 ms frame changes 120 tiles for 10 seconds (100 captures).
    //    Strictly capped at <= 2 fps (min 500 ms interval between sent frames).
    const videoFilter = new ChangeGatedFrameFilter();
    const videoSentTimes: number[] = [];
    for (let step = 0; step < 100; step++) {
      const t = step * 100;
      const frame = paintTiles(base, 120, 40 + ((step * 23) % 180), (step * 7) % TILE_COUNT);
      const decision = videoFilter.evaluate(frame, t);
      if (decision.shouldSend) videoSentTimes.push(t);
    }
    expect(videoSentTimes.length).toBeLessThanOrEqual(21); // <= 2 fps across 10 s (inclusive endpoints)
    expect(videoSentTimes.length).toBeGreaterThanOrEqual(19);
    for (let i = 1; i < videoSentTimes.length; i++) {
      expect(videoSentTimes[i]! - videoSentTimes[i - 1]!).toBeGreaterThanOrEqual(500);
    }
  });
});

describe("HostScreenFrameStream & lazy JPEG encoding", () => {
  test("skips JPEG encoding on static and below-threshold frames via captureRaw", async () => {
    let clock = 1_000;
    let jpegEncodeCount = 0;
    let currentBitmap = makeBitmap(1280, 720, 90);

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
              toBitmap: () => currentBitmap,
              resize: () => {
                throw new Error("unexpected resize");
              },
              toJPEG: () => {
                jpegEncodeCount += 1;
                return new Uint8Array([0xff, 0xd8, 0x01, 0x02, 0xff, 0xd9]);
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
    const sent: HostScreenStreamFrameMessage[] = [];
    const sink: ScreenFrameStreamSink = {
      sendFrame: (msg) => {
        sent.push(msg);
        return true;
      },
      stop: () => {},
    };

    const stream = new HostScreenFrameStream({
      backend,
      sink,
      captureIntervalMs: 10_000, // drive captureOnce manually with synthetic clock
      now: () => clock,
    });
    stream.start();

    // Initial frame encodes once.
    expect(await stream.captureOnce()).toBe(true);
    expect(jpegEncodeCount).toBe(1);

    // Paused stream suppresses captures until resumed.
    stream.pause();
    clock += 100;
    expect(await stream.captureOnce()).toBe(false);
    expect(stream.stats().captures).toBe(1);
    stream.resume();

    // 10 static frames must never invoke toJPEG().
    for (let i = 0; i < 10; i++) {
      clock += 100;
      expect(await stream.captureOnce()).toBe(false);
    }
    expect(jpegEncodeCount).toBe(1);
    expect(stream.stats().droppedUnchanged).toBe(10);

    // Large bitmap change encodes only once after debounce passes.
    currentBitmap = makeBitmap(1280, 720, 200);
    clock += 100;
    expect(await stream.captureOnce()).toBe(false); // debouncing
    expect(jpegEncodeCount).toBe(1);

    clock += 200;
    expect(await stream.captureOnce()).toBe(true); // emitted!
    expect(jpegEncodeCount).toBe(2);
    expect(sent).toHaveLength(2);
    expect(sent[1]!.changedTiles).toBe(576);

    stream.dispose();
  });

  test("captureRaw falls back to fallbackLumaSampleFromEncoded instead of all-zeros when toBitmap is unavailable", async () => {
    let payloadTag = "frame-alpha-payload-1111111111111111";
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
              // No toBitmap implementation on thumbnail
              resize: () => {
                throw new Error("unexpected resize");
              },
              toJPEG: () => new Uint8Array(Buffer.from(payloadTag)),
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
    const [display] = await backend.displays();
    const raw1 = await backend.captureRaw(display!, 1280);
    payloadTag = "frame-beta-completely-different-bytes-9999999999999999";
    const raw2 = await backend.captureRaw(display!, 1280);

    // Must not be all-zero arrays; distinct encoded frames must produce non-zero changed tiles.
    expect(raw1.lumaSample.some((v) => v !== 0)).toBe(true);
    const diff = compareGrayscaleSamples(raw1.lumaSample, raw2.lumaSample);
    expect(diff.changedTiles).toBeGreaterThan(0);
  });

  test("starts on active session and stops immediately on idle, Escx2 stop, switch off, suspend, and dispose", async () => {
    const events: string[] = [];
    const backend = new FakeScreenBackend();
    const sink: ScreenFrameStreamSink = {
      start: () => events.push("start"),
      sendFrame: () => {
        events.push("frame");
        return true;
      },
      stop: (reason) => events.push(`stop:${reason ?? "none"}`),
    };
    const stream = new HostScreenFrameStream({
      backend,
      sink,
      captureIntervalMs: 5_000,
    });
    const controller = new ScreenController({
      backend,
      machineId: "mac-stream-1",
      getLabel: () => "Mac",
      frameStream: stream,
      sessionIdleMs: 35,
      settleMs: 0,
    });

    expect(stream.isActive()).toBe(false);

    // First call enters active session -> starts stream.
    await controller.execute({ botId: "bot-1", input: { action: "screenshot" } });
    expect(stream.isActive()).toBe(true);
    expect(events[0]).toBe("start");

    // Idle timeout stops stream automatically.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(controller.state()).toBe("idle");
    expect(stream.isActive()).toBe(false);
    expect(events).toContain("stop:idle");

    // Escx2 / stop() stops stream immediately.
    await controller.execute({ botId: "bot-1", input: { action: "screenshot" } });
    expect(stream.isActive()).toBe(true);
    controller.stop();
    expect(stream.isActive()).toBe(false);
    expect(events).toContain("stop:user_stopped");

    // Resume, start again, then switch off stops stream immediately.
    controller.resume();
    await controller.execute({ botId: "bot-1", input: { action: "screenshot" } });
    expect(stream.isActive()).toBe(true);
    controller.abortAll("screen_off");
    expect(stream.isActive()).toBe(false);
    expect(events).toContain("stop:screen_off");

    // Suspend stops stream immediately.
    await controller.execute({ botId: "bot-1", input: { action: "screenshot" } });
    expect(stream.isActive()).toBe(true);
    controller.abortAll("system_suspend");
    expect(stream.isActive()).toBe(false);
    expect(events).toContain("stop:system_suspend");

    // Dispose stops stream immediately.
    await controller.execute({ botId: "bot-1", input: { action: "screenshot" } });
    expect(stream.isActive()).toBe(true);
    controller.dispose();
    expect(stream.isActive()).toBe(false);
    expect(events).toContain("stop:disposed");
  });

  test("DesktopScreenStreamClient streams synthetic frames to ScreenFrameStreamService and clears on stop", async () => {
    const machineId = "11111111-1111-4111-8111-111111111111";
    const service = new ScreenFrameStreamService(
      {
        authenticate: async (request) => {
          if (request.headers.get("authorization") !== "Bearer test-cred") {
            throw new Error("unauthorized");
          }
          return { machineId, enabled: true, screenEnabled: true };
        },
        isEnterpriseMode: () => false,
        relay: { matchesConnection: (id, connId) => id === machineId && connId === "conn-1" },
        onScreenRevoke: () => {},
      },
      () => true
    );

    const server = Bun.serve<ScreenStreamConnection>({
      port: 0,
      websocket: {
        open: (socket) => service.websocket.open(socket as any),
        message: (socket, msg) => service.websocket.message(socket as any, msg),
        close: (socket) => service.websocket.close(socket as any),
      },
      async fetch(request, srv) {
        const path = new URL(request.url).pathname.replace(/^\/api\/v0(?=\/|$)/, "/api");
        if (path === "/api/machines/channel/screen-stream") {
          return await service.upgrade(request, srv, "device");
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const client = new DesktopScreenStreamClient({ machineId });
      client.configure({
        serverUrl: `http://127.0.0.1:${server.port}`,
        credential: "test-cred",
        connectionId: "conn-1",
      });

      let frameIndex = 0;
      const base = makeGrid(60);
      const changed = paintTiles(base, 50, 210, 0);
      let clock = 5_000;
      const backend = new FakeScreenBackend({
        captureImpl: () => {
          frameIndex += 1;
          const isSecond = frameIndex >= 2;
          const payload = Buffer.from(isSecond ? "frame-2-jpeg" : "frame-1-jpeg");
          return {
            data: payload.toString("base64"),
            mimeType: "image/jpeg",
            width: 1280,
            height: 720,
            byteLength: payload.byteLength,
            lumaSample: isSecond ? changed : base,
          };
        },
      });

      const stream = new HostScreenFrameStream({
        backend,
        sink: client,
        captureIntervalMs: 10_000,
        now: () => clock,
      });

      stream.start();
      await stream.captureOnce(); // initial frame queued until WS opens, then flushed on open

      const waitUntil = async (predicate: () => boolean, timeoutMs = 2_000) => {
        const start = Date.now();
        while (!predicate()) {
          if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for condition");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      };

      await waitUntil(() => service.latestFrame(machineId)?.seq === 1);
      expect(service.latestFrame(machineId)?.data).toBe(
        Buffer.from("frame-1-jpeg").toString("base64")
      );

      // Trigger changed frame past debounce + rate limit.
      clock += 600;
      await stream.captureOnce(); // starts debounce
      clock += 200;
      await stream.captureOnce(); // emits seq 2

      await waitUntil(() => service.latestFrame(machineId)?.seq === 2);
      expect(service.latestFrame(machineId)?.data).toBe(
        Buffer.from("frame-2-jpeg").toString("base64")
      );
      expect(service.latestFrame(machineId)?.changedTiles).toBe(50);

      // Ending session sends session_end and clears server latest frame immediately.
      stream.stop("idle");
      await waitUntil(() => service.latestFrame(machineId) === null && !service.isStreaming(machineId));
      expect(service.latestFrame(machineId)).toBeNull();
    } finally {
      service.close();
      server.stop(true);
    }
  });

  test("DesktopScreenStreamClient default factory uses ws package so subprotocol and auth headers reach server under Node/Electron WebSocket", async () => {
    const machineId = "22222222-2222-4222-8222-222222222222";
    const receivedHeaders: Array<IncomingMessage["headers"]> = [];
    const receivedMessages: Array<Record<string, unknown>> = [];

    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const address = wss.address();
    if (!address || typeof address === "string") {
      wss.close();
      throw new Error("Expected numeric WebSocketServer port");
    }

    wss.on("connection", (ws, req) => {
      receivedHeaders.push(req.headers);
      ws.on("message", (data) => {
        receivedMessages.push(JSON.parse(String(data)));
      });
    });

    const originalWebSocket = globalThis.WebSocket;
    // Simulate Node/Electron globalThis.WebSocket, which rejects Bun's non-standard { protocols, headers } object.
    class StrictStandardWebSocket {
      constructor(_url: string, protocols?: string | string[]) {
        if (protocols && typeof protocols === "object" && !Array.isArray(protocols)) {
          throw new SyntaxError("Standard WebSocket does not accept an options object with headers");
        }
        throw new Error("Unexpected fallback to globalThis.WebSocket instead of ws");
      }
    }
    (globalThis as Record<string, unknown>).WebSocket = StrictStandardWebSocket;

    const client = new DesktopScreenStreamClient({ machineId, reconnectDelayMs: 50 });
    try {
      client.configure({
        serverUrl: `http://127.0.0.1:${address.port}`,
        credential: "ws-secret-token",
        connectionId: "conn-ws-1",
      });
      client.start();
      const payload = Buffer.from("ws-frame-bytes");
      client.sendFrame({
        type: "frame",
        seq: 1,
        capturedAt: 1_700_000_000_000,
        display: 0,
        width: 1280,
        height: 720,
        displays: 1,
        mimeType: "image/jpeg",
        data: payload.toString("base64"),
        byteLength: payload.byteLength,
        changedTiles: 12,
        totalTiles: 576,
      });

      const started = Date.now();
      while (receivedMessages.length === 0) {
        if (Date.now() - started > 1_500) {
          throw new Error("Timed out waiting for ws server to receive frame");
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }

      expect(receivedHeaders).toHaveLength(1);
      expect(receivedHeaders[0]?.["sec-websocket-protocol"]).toBe(HOST_SCREEN_STREAM_PROTOCOL);
      expect(receivedHeaders[0]?.authorization).toBe("Bearer ws-secret-token");
      expect(receivedHeaders[0]?.["x-outcomego-machine-id"]).toBe(machineId);
      expect(receivedHeaders[0]?.["x-outcomego-connection-id"]).toBe("conn-ws-1");
      expect(receivedMessages[0]).toMatchObject({ type: "frame", seq: 1 });
    } finally {
      client.stop("disposed");
      (globalThis as Record<string, unknown>).WebSocket = originalWebSocket;
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });
});
