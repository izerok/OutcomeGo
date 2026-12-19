import { describe, expect, test } from "bun:test";
import { ApiError } from "@outcomego/contracts";
import {
  HOST_SCREEN_STREAM_MAX_FRAME_BYTES,
  HOST_SCREEN_STREAM_PROTOCOL,
  type HostScreenStreamFrameMessage,
} from "@outcomego/contracts/host-screen";
import {
  ScreenFrameStreamService,
  type ScreenFrameStreamMachines,
  type ScreenStreamConnection,
} from "../src/services/screen-frame-stream-service";

const MACHINE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const VALID_CRED = "machine-secret-token";
const VALID_CONN_ID = "conn-active-1";
const INTERNAL_TOKEN = "internal-control-token";

type WebSocketWithHeadersCtor = new (
  url: string,
  options: { protocols?: string[]; headers?: Record<string, string> }
) => WebSocket;

const openWs = (
  url: string,
  options: { protocols?: string[]; headers?: Record<string, string> } = {}
): WebSocket => {
  const Ctor = globalThis.WebSocket as unknown as WebSocketWithHeadersCtor;
  return new Ctor(url, options);
};

const waitUntil = async (predicate: () => boolean, timeoutMs = 2_000) => {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

function makeFrame(seq: number, tag: string): HostScreenStreamFrameMessage {
  const bytes = Buffer.from(tag);
  return {
    type: "frame",
    seq,
    capturedAt: 1_700_000_000_000 + seq * 500,
    display: 0,
    width: 1280,
    height: 720,
    displays: 2,
    mimeType: "image/jpeg",
    data: bytes.toString("base64"),
    byteLength: bytes.byteLength,
    changedTiles: 24,
    totalTiles: 576,
  };
}

function createHarness(options: { enterprise?: boolean; screenEnabled?: boolean } = {}) {
  let enterprise = options.enterprise ?? false;
  let screenEnabled = options.screenEnabled ?? true;
  let activeConnectionId = VALID_CONN_ID;

  const machines: ScreenFrameStreamMachines = {
    authenticate: async (request) => {
      const id = request.headers.get("x-outcomego-machine-id");
      const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
      if (id !== MACHINE_ID || token !== VALID_CRED) {
        throw new ApiError(401, "machine_unauthorized", "Unauthorized computer");
      }
      return { machineId: MACHINE_ID, enabled: true, screenEnabled };
    },
    isEnterpriseMode: () => enterprise,
    relay: {
      matchesConnection: (id, connId) => id === MACHINE_ID && connId === activeConnectionId,
    },
    onScreenRevoke: () => {},
  };

  const service = new ScreenFrameStreamService(
    machines,
    (request) => request.headers.get("authorization") === `Bearer ${INTERNAL_TOKEN}`
  );

  const server = Bun.serve<ScreenStreamConnection>({
    port: 0,
    websocket: {
      open: (socket) => service.websocket.open(socket as any),
      message: (socket, msg) => service.websocket.message(socket as any, msg),
      close: (socket) => service.websocket.close(socket as any),
    },
    async fetch(request, srv) {
      const url = new URL(request.url);
      const path = url.pathname.replace(/^\/api\/v0(?=\/|$)/, "/api");
      try {
        if (request.method === "GET" && path === "/api/machines/channel/screen-stream") {
          return await service.upgrade(request, srv, "device");
        }
        if (request.method === "GET" && path === "/api/internal/machines/screen-stream") {
          return await service.upgrade(
            request,
            srv,
            "internal-viewer",
            url.searchParams.get("machineId") ?? undefined
          );
        }
        const latestMatch = path.match(/^\/api\/internal\/machines\/([\da-f-]{36})\/screen-frame$/i);
        if (request.method === "GET" && latestMatch) {
          if (request.headers.get("authorization") !== `Bearer ${INTERNAL_TOKEN}`) {
            return Response.json({ error: { code: "unauthorized" } }, { status: 401 });
          }
          return Response.json(service.latestFrameJson(latestMatch[1]!));
        }
        return Response.json({ error: { code: "not_found" } }, { status: 404 });
      } catch (error) {
        if (error instanceof ApiError) {
          return Response.json(
            { error: { code: error.code, message: error.message } },
            { status: error.status }
          );
        }
        return Response.json({ error: { code: "internal_error" } }, { status: 500 });
      }
    },
  });

  return {
    baseHttp: `http://127.0.0.1:${server.port}`,
    baseWs: `ws://127.0.0.1:${server.port}`,
    service,
    machines,
    setEnterprise: (next: boolean) => {
      enterprise = next;
    },
    setScreenEnabled: (next: boolean) => {
      screenEnabled = next;
    },
    setActiveConnectionId: (next: string) => {
      activeConnectionId = next;
    },
    cleanup: () => {
      service.close();
      server.stop(true);
    },
  };
}

describe("ScreenFrameStreamService", () => {
  test("enforces protocol, origin, auth, screenEnabled, and enterprise-space rejection on upgrade", async () => {
    const h = createHarness();
    try {
      // Missing subprotocol -> 403
      const noProto = await fetch(`${h.baseHttp}/api/v0/machines/channel/screen-stream`, {
        headers: {
          authorization: `Bearer ${VALID_CRED}`,
          "x-outcomego-machine-id": MACHINE_ID,
          "x-outcomego-connection-id": VALID_CONN_ID,
        },
      });
      expect(noProto.status).toBe(403);

      // Browser Origin header present -> 403
      const withOrigin = await fetch(`${h.baseHttp}/api/v0/machines/channel/screen-stream`, {
        headers: {
          origin: "https://evil.example",
          "sec-websocket-protocol": HOST_SCREEN_STREAM_PROTOCOL,
          authorization: `Bearer ${VALID_CRED}`,
          "x-outcomego-machine-id": MACHINE_ID,
          "x-outcomego-connection-id": VALID_CONN_ID,
        },
      });
      expect(withOrigin.status).toBe(403);

      // Bad credential -> 401
      const badAuth = await fetch(`${h.baseHttp}/api/v0/machines/channel/screen-stream`, {
        headers: {
          "sec-websocket-protocol": HOST_SCREEN_STREAM_PROTOCOL,
          authorization: "Bearer wrong",
          "x-outcomego-machine-id": MACHINE_ID,
          "x-outcomego-connection-id": VALID_CONN_ID,
        },
      });
      expect(badAuth.status).toBe(401);

      // Stale connectionId -> 401
      const staleConn = await fetch(`${h.baseHttp}/api/v0/machines/channel/screen-stream`, {
        headers: {
          "sec-websocket-protocol": HOST_SCREEN_STREAM_PROTOCOL,
          authorization: `Bearer ${VALID_CRED}`,
          "x-outcomego-machine-id": MACHINE_ID,
          "x-outcomego-connection-id": "stale-conn",
        },
      });
      expect(staleConn.status).toBe(401);

      // Screen control switch turned off -> 409 screen_off
      h.setScreenEnabled(false);
      const screenOff = await fetch(`${h.baseHttp}/api/v0/machines/channel/screen-stream`, {
        headers: {
          "sec-websocket-protocol": HOST_SCREEN_STREAM_PROTOCOL,
          authorization: `Bearer ${VALID_CRED}`,
          "x-outcomego-machine-id": MACHINE_ID,
          "x-outcomego-connection-id": VALID_CONN_ID,
        },
      });
      expect(screenOff.status).toBe(409);
      expect(((await screenOff.json()) as { error: { code: string } }).error.code).toBe("screen_off");
      h.setScreenEnabled(true);

      // Enterprise space -> 403 screen_space_unsupported on both WS upgrade and latest-frame HTTP route
      h.setEnterprise(true);
      const entWs = await fetch(`${h.baseHttp}/api/v0/machines/channel/screen-stream`, {
        headers: {
          "sec-websocket-protocol": HOST_SCREEN_STREAM_PROTOCOL,
          authorization: `Bearer ${VALID_CRED}`,
          "x-outcomego-machine-id": MACHINE_ID,
          "x-outcomego-connection-id": VALID_CONN_ID,
        },
      });
      expect(entWs.status).toBe(403);
      expect(((await entWs.json()) as { error: { code: string } }).error.code).toBe(
        "screen_space_unsupported"
      );

      const entLatest = await fetch(`${h.baseHttp}/api/internal/machines/${MACHINE_ID}/screen-frame`, {
        headers: { authorization: `Bearer ${INTERNAL_TOKEN}` },
      });
      expect(entLatest.status).toBe(403);
      expect(((await entLatest.json()) as { error: { code: string } }).error.code).toBe(
        "screen_space_unsupported"
      );
    } finally {
      h.cleanup();
    }
  });

  test("retains strictly the latest frame per device, broadcasts to viewers, and clears on session_end or revoke", async () => {
    const h = createHarness();
    try {
      const deviceWs = openWs(`${h.baseWs}/api/v0/machines/channel/screen-stream`, {
        protocols: [HOST_SCREEN_STREAM_PROTOCOL],
        headers: {
          authorization: `Bearer ${VALID_CRED}`,
          "x-outcomego-machine-id": MACHINE_ID,
          "x-outcomego-connection-id": VALID_CONN_ID,
        },
      });
      await new Promise<void>((resolve, reject) => {
        deviceWs.addEventListener("open", () => resolve(), { once: true });
        deviceWs.addEventListener("error", () => reject(new Error("device WS failed")), { once: true });
      });

      // Push frame 1 and frame 2; server retains only latest frame (seq 2).
      deviceWs.send(JSON.stringify(makeFrame(1, "jpeg-one")));
      deviceWs.send(JSON.stringify(makeFrame(2, "jpeg-two")));
      await waitUntil(() => h.service.latestFrame(MACHINE_ID)?.seq === 2);

      const latestRes = await fetch(`${h.baseHttp}/api/internal/machines/${MACHINE_ID}/screen-frame`, {
        headers: { authorization: `Bearer ${INTERNAL_TOKEN}` },
      });
      expect(latestRes.status).toBe(200);
      const latestBody = (await latestRes.json()) as { seq: number; data: string; machineId: string };
      expect(latestBody.machineId).toBe(MACHINE_ID);
      expect(latestBody.seq).toBe(2);
      expect(Buffer.from(latestBody.data, "base64").toString()).toBe("jpeg-two");

      // Viewer connects -> immediately receives latest frame (seq 2), then live frame 3.
      const viewerMessages: Array<Record<string, unknown>> = [];
      let viewerClosed = false;
      const viewerWs = openWs(
        `${h.baseWs}/api/internal/machines/screen-stream?machineId=${MACHINE_ID}`,
        {
          protocols: [HOST_SCREEN_STREAM_PROTOCOL],
          headers: { authorization: `Bearer ${INTERNAL_TOKEN}` },
        }
      );
      viewerWs.addEventListener("message", (event) => {
        viewerMessages.push(JSON.parse(String(event.data)));
      });
      viewerWs.addEventListener("close", () => {
        viewerClosed = true;
      });

      await waitUntil(() => viewerMessages.length >= 1);
      expect(viewerMessages[0]).toMatchObject({ type: "frame", seq: 2, machineId: MACHINE_ID });

      deviceWs.send(JSON.stringify(makeFrame(3, "jpeg-three")));
      await waitUntil(() => viewerMessages.length >= 2);
      expect(viewerMessages[1]).toMatchObject({ type: "frame", seq: 3, machineId: MACHINE_ID });

      // Revoking the machine (e.g. switch off, disabled, or session revoked) disconnects both sides and drops frame.
      let deviceClosed = false;
      deviceWs.addEventListener("close", () => {
        deviceClosed = true;
      });
      h.machines.onScreenRevoke(MACHINE_ID);

      await waitUntil(() => deviceClosed && viewerClosed);
      expect(h.service.latestFrame(MACHINE_ID)).toBeNull();
      expect(h.service.isStreaming(MACHINE_ID)).toBe(false);
      expect(viewerMessages.some((m) => m.type === "session_end" && m.reason === "revoked")).toBe(true);

      const afterRevoke = await fetch(`${h.baseHttp}/api/internal/machines/${MACHINE_ID}/screen-frame`, {
        headers: { authorization: `Bearer ${INTERNAL_TOKEN}` },
      });
      expect(afterRevoke.status).toBe(404);
    } finally {
      h.cleanup();
    }
  });

  test("rejects oversized or malformed frames and clears stored frame", async () => {
    const h = createHarness();
    try {
      const deviceWs = openWs(`${h.baseWs}/api/v0/machines/channel/screen-stream`, {
        protocols: [HOST_SCREEN_STREAM_PROTOCOL],
        headers: {
          authorization: `Bearer ${VALID_CRED}`,
          "x-outcomego-machine-id": MACHINE_ID,
          "x-outcomego-connection-id": VALID_CONN_ID,
        },
      });
      await new Promise<void>((resolve, reject) => {
        deviceWs.addEventListener("open", () => resolve(), { once: true });
        deviceWs.addEventListener("error", () => reject(new Error("device WS failed")), { once: true });
      });

      deviceWs.send(JSON.stringify(makeFrame(1, "valid-frame")));
      await waitUntil(() => h.service.latestFrame(MACHINE_ID)?.seq === 1);

      let closeCode = 0;
      deviceWs.addEventListener("close", (event) => {
        closeCode = event.code;
      });

      // Oversized byteLength (> 250 KB) must terminate publisher with 1008 and drop latest frame.
      deviceWs.send(
        JSON.stringify({
          ...makeFrame(2, "bad"),
          byteLength: HOST_SCREEN_STREAM_MAX_FRAME_BYTES + 1,
        })
      );

      await waitUntil(() => closeCode !== 0);
      expect(closeCode).toBe(1008);
      expect(h.service.latestFrame(MACHINE_ID)).toBeNull();
    } finally {
      h.cleanup();
    }
  });

  test("viewer route rejects cross-origin and null-origin upgrades, allows same-origin, and disconnects on sign-out or session expiry", async () => {
    const validSessions = new Set(["sess-a", "sess-b"]);
    let enterprise = false;
    const machines: ScreenFrameStreamMachines = {
      authenticate: async (request) => {
        const id = request.headers.get("x-outcomego-machine-id");
        const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
        if (id !== MACHINE_ID || token !== VALID_CRED) {
          throw new ApiError(401, "machine_unauthorized", "Unauthorized computer");
        }
        return { machineId: MACHINE_ID, enabled: true, screenEnabled: true };
      },
      isEnterpriseMode: () => enterprise,
      relay: {
        touch: (id, connId) => id === MACHINE_ID && connId === VALID_CONN_ID,
        matchesConnection: (id, connId) => id === MACHINE_ID && connId === VALID_CONN_ID,
      } as ScreenFrameStreamMachines["relay"],
      onScreenRevoke: () => {},
    };

    const service = new ScreenFrameStreamService(
      machines,
      (request) => request.headers.get("authorization") === `Bearer ${INTERNAL_TOKEN}`,
      () => Date.now(),
      {
        revalidateIntervalMs: 40,
        isSessionValid: async (sessionId) => validSessions.has(sessionId),
      }
    );

    const server = Bun.serve<ScreenStreamConnection>({
      port: 0,
      websocket: {
        open: (socket) => service.websocket.open(socket as any),
        message: (socket, msg) => service.websocket.message(socket as any, msg),
        close: (socket) => service.websocket.close(socket as any),
      },
      async fetch(request, srv) {
        const url = new URL(request.url);
        const path = url.pathname.replace(/^\/api\/v0(?=\/|$)/, "/api");
        try {
          if (request.method === "GET" && path === "/api/machines/channel/screen-stream") {
            return await service.upgrade(request, srv, "device");
          }
          const viewerMatch = path.match(/^\/api\/machines\/([\da-f-]{36})\/screen-stream$/i);
          if (request.method === "GET" && viewerMatch) {
            const sessionId = request.headers.get("x-test-session-id");
            return await service.upgrade(request, srv, "viewer", viewerMatch[1]!, {
              expectedOrigin: url.origin,
              sessionId,
            });
          }
          return Response.json({ error: { code: "not_found" } }, { status: 404 });
        } catch (error) {
          if (error instanceof ApiError) {
            return Response.json(
              { error: { code: error.code, message: error.message } },
              { status: error.status }
            );
          }
          return Response.json({ error: { code: "internal_error" } }, { status: 500 });
        }
      },
    });

    const baseHttp = `http://127.0.0.1:${server.port}`;
    const baseWs = `ws://127.0.0.1:${server.port}`;
    try {
      // Cross-origin viewer request must be rejected with 403.
      const crossOrigin = await fetch(`${baseHttp}/api/v0/machines/${MACHINE_ID}/screen-stream`, {
        headers: {
          origin: "https://evil.example",
          "x-test-session-id": "sess-a",
        },
      });
      expect(crossOrigin.status).toBe(403);

      // Sandboxed iframe null origin must be rejected with 403.
      const nullOrigin = await fetch(`${baseHttp}/api/v0/machines/${MACHINE_ID}/screen-stream`, {
        headers: {
          origin: "null",
          "x-test-session-id": "sess-a",
        },
      });
      expect(nullOrigin.status).toBe(403);

      // Same-origin viewer A and viewer B connect cleanly.
      const viewerA = openWs(`${baseWs}/api/v0/machines/${MACHINE_ID}/screen-stream`, {
        protocols: [HOST_SCREEN_STREAM_PROTOCOL],
        headers: { origin: baseHttp, "x-test-session-id": "sess-a" },
      });
      const viewerB = openWs(`${baseWs}/api/v0/machines/${MACHINE_ID}/screen-stream`, {
        protocols: [HOST_SCREEN_STREAM_PROTOCOL],
        headers: { origin: baseHttp, "x-test-session-id": "sess-b" },
      });
      let viewerAClosedCode = 0;
      let viewerBClosedCode = 0;
      viewerA.addEventListener("close", (e) => {
        viewerAClosedCode = e.code;
      });
      viewerB.addEventListener("close", (e) => {
        viewerBClosedCode = e.code;
      });

      await Promise.all([
        new Promise<void>((resolve, reject) => {
          viewerA.addEventListener("open", () => resolve(), { once: true });
          viewerA.addEventListener("error", () => reject(new Error("viewerA open failed")), { once: true });
        }),
        new Promise<void>((resolve, reject) => {
          viewerB.addEventListener("open", () => resolve(), { once: true });
          viewerB.addEventListener("error", () => reject(new Error("viewerB open failed")), { once: true });
        }),
      ]);

      // Sign-out of sess-a immediately disconnects viewerA without disconnecting viewerB.
      service.revokeSession("sess-a");
      await waitUntil(() => viewerAClosedCode !== 0);
      expect(viewerAClosedCode).toBe(1008);
      expect(viewerBClosedCode).toBe(0);

      // Expiring sess-b causes periodic revalidation to disconnect viewerB.
      validSessions.delete("sess-b");
      await waitUntil(() => viewerBClosedCode !== 0);
      expect(viewerBClosedCode).toBe(1008);
    } finally {
      service.close();
      server.stop(true);
    }
  });

  test("periodic publisher revalidation uses non-renewing relay check and revokes on session expiry or screenEnabled=false", async () => {
    let clock = 10_000;
    let screenEnabled = true;
    let sessionValid = true;
    let touchCalls = 0;
    let matchesCalls = 0;

    const machines: ScreenFrameStreamMachines = {
      authenticate: async (request) => {
        const id = request.headers.get("x-outcomego-machine-id");
        const token = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
        if (id !== MACHINE_ID || token !== VALID_CRED || !sessionValid) {
          throw new ApiError(401, "machine_unauthorized", "Session expired");
        }
        return { machineId: MACHINE_ID, enabled: true, screenEnabled };
      },
      isEnterpriseMode: () => false,
      relay: {
        touch: () => {
          touchCalls += 1;
          return true;
        },
        matchesConnection: (id: string, connId: string) => {
          matchesCalls += 1;
          return id === MACHINE_ID && connId === VALID_CONN_ID;
        },
      } as ScreenFrameStreamMachines["relay"],
      onScreenRevoke: () => {},
    };

    const service = new ScreenFrameStreamService(
      machines,
      () => true,
      () => clock,
      { revalidateIntervalMs: 5_000 }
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

    const baseWs = `ws://127.0.0.1:${server.port}`;
    try {
      // Scenario A: screenEnabled flips to false -> revoked & latest frame cleared, relay.touch never called.
      const ws1 = openWs(`${baseWs}/api/v0/machines/channel/screen-stream`, {
        protocols: [HOST_SCREEN_STREAM_PROTOCOL],
        headers: {
          authorization: `Bearer ${VALID_CRED}`,
          "x-outcomego-machine-id": MACHINE_ID,
          "x-outcomego-connection-id": VALID_CONN_ID,
        },
      });
      let ws1Closed = 0;
      ws1.addEventListener("close", (e) => {
        ws1Closed = e.code;
      });
      await new Promise<void>((resolve, reject) => {
        ws1.addEventListener("open", () => resolve(), { once: true });
        ws1.addEventListener("error", () => reject(new Error("ws1 open failed")), { once: true });
      });

      ws1.send(JSON.stringify(makeFrame(1, "frame-before-off")));
      await waitUntil(() => service.latestFrame(MACHINE_ID)?.seq === 1);
      expect(touchCalls).toBe(0);
      expect(matchesCalls).toBeGreaterThanOrEqual(1);

      // Advance past revalidation interval and turn screen control off.
      screenEnabled = false;
      clock += 6_000;
      ws1.send(JSON.stringify(makeFrame(2, "frame-after-off")));

      await waitUntil(() => ws1Closed !== 0);
      expect(ws1Closed).toBe(1008);
      expect(service.latestFrame(MACHINE_ID)).toBeNull();
      expect(touchCalls).toBe(0);

      // Scenario B: session expires -> revoked & latest frame cleared.
      screenEnabled = true;
      sessionValid = true;
      const ws2 = openWs(`${baseWs}/api/v0/machines/channel/screen-stream`, {
        protocols: [HOST_SCREEN_STREAM_PROTOCOL],
        headers: {
          authorization: `Bearer ${VALID_CRED}`,
          "x-outcomego-machine-id": MACHINE_ID,
          "x-outcomego-connection-id": VALID_CONN_ID,
        },
      });
      let ws2Closed = 0;
      ws2.addEventListener("close", (e) => {
        ws2Closed = e.code;
      });
      await new Promise<void>((resolve, reject) => {
        ws2.addEventListener("open", () => resolve(), { once: true });
        ws2.addEventListener("error", () => reject(new Error("ws2 open failed")), { once: true });
      });

      ws2.send(JSON.stringify(makeFrame(1, "frame-before-expiry")));
      await waitUntil(() => service.latestFrame(MACHINE_ID)?.seq === 1);

      sessionValid = false;
      clock += 6_000;
      ws2.send(JSON.stringify(makeFrame(2, "frame-after-expiry")));

      await waitUntil(() => ws2Closed !== 0);
      expect(ws2Closed).toBe(1008);
      expect(service.latestFrame(MACHINE_ID)).toBeNull();
      expect(touchCalls).toBe(0);
    } finally {
      service.close();
      server.stop(true);
    }
  });
});
