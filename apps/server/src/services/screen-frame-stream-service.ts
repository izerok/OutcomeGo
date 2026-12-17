import type { ScreenConfirmationEvent } from "@outcomego/contracts/host-screen";
import { ApiError } from "@outcomego/contracts";
import {
  HOST_SCREEN_STREAM_PROTOCOL,
  parseHostScreenStreamDeviceMessage,
  type HostScreenLatestFrame,
  type HostScreenStreamEndReason,
} from "@outcomego/contracts/host-screen";

export interface ScreenStreamSocket {
  data: ScreenStreamConnection;
  readyState: number;
  send(data: string | Uint8Array): number;
  close(code?: number, reason?: string): void;
  getBufferedAmount(): number;
}

export interface ScreenStreamConnection {
  kind: "screen-stream";
  role: "device" | "viewer";
  machineId: string;
  connectionId?: string;
  sessionId?: string | null;
  request?: Request;
  socket?: ScreenStreamSocket;
  checkedAt: number;
  checking?: boolean;
}

export interface ScreenFrameStreamMachines {
  authenticate(request: Request): Promise<{
    machineId: string;
    enabled: boolean;
    screenEnabled?: boolean;
  }>;
  isEnterpriseMode(): boolean;
  relay: {
    matchesConnection(machineId: string, connectionId: string): boolean;
    touch?(machineId: string, connectionId: string): boolean;
  };
  onScreenRevoke: (machineId: string) => void;
}

export interface ScreenFrameStreamOptions {
  /** Periodic revalidation interval in ms for active publishers and session-bound viewers (default 10_000). */
  revalidateIntervalMs?: number;
  /** Verifies whether an authenticated browser viewer session is still active. */
  isSessionValid?: (sessionId: string) => Promise<boolean>;
}

export interface ScreenStreamViewerUpgradeOptions {
  expectedOrigin?: string;
  sessionId?: string | null;
}

export interface ScreenFrameStreamServer {
  upgrade(
    request: Request,
    options: { data: ScreenStreamConnection; headers?: Record<string, string> }
  ): boolean;
}

const MAX_PUBLISHERS = 16;
const MAX_VIEWERS_PER_MACHINE = 5;
const VIEWER_BACKPRESSURE_LIMIT = 1024 * 1024;
const DEFAULT_REVALIDATE_INTERVAL_MS = 10_000;

/**
 * Validates the Origin header for Cookie-authenticated browser viewer WebSockets.
 * Rejects cross-origin websites and sandboxed `"null"` origins to prevent CSWSH,
 * while permitting same-origin requests, packaged Electron `"file://"`, and non-browser clients omitting Origin.
 */
export const isScreenStreamViewerOriginAllowed = (
  request: Request,
  expectedOrigin: string
): boolean => {
  const supplied = request.headers.get("origin")?.trim();
  if (!supplied) return true;
  if (supplied === "null") return false;
  if (supplied === "file://") return true;
  try {
    return new URL(supplied).origin === new URL(expectedOrigin).origin;
  } catch {
    return false;
  }
};

const decodeTextMessage = (raw: string | Buffer | Uint8Array): string | null => {
  if (typeof raw === "string") return raw;
  if (raw instanceof Uint8Array) return new TextDecoder().decode(raw);
  return null;
};

/**
 * WebSocket channel and in-memory latest-frame store for HostScreen change-gated streaming (Task 3.1).
 *
 * - Devices authenticate over `/api/machines/channel/screen-stream` using enrollment credentials.
 * - Retains strictly one latest frame per machine in memory; frames are never written to disk or logged.
 * - Enterprise spaces are unconditionally rejected (`screen_space_unsupported`).
 * - Immediately drops frames and closes sockets on session_end, disconnect, switch off, or revocation.
 */
export class ScreenFrameStreamService {
  private readonly publishers = new Map<string, ScreenStreamConnection>();
  private readonly viewers = new Map<string, Set<ScreenStreamConnection>>();
  private readonly listeners = new Map<string, Set<(frame: HostScreenLatestFrame | null, reason?: HostScreenStreamEndReason, confirmation?: ScreenConfirmationEvent) => void>>();

  subscribe(machineId: string, listener: (frame: HostScreenLatestFrame | null, reason?: HostScreenStreamEndReason, confirmation?: ScreenConfirmationEvent) => void) {
    const group = this.listeners.get(machineId) ?? new Set();
    group.add(listener);
    this.listeners.set(machineId, group);
    return () => {
      group.delete(listener);
      if (!group.size) {
        this.listeners.delete(machineId);
        this.latestFrames.delete(machineId);
      }
    };
  }

  private readonly latestFrames = new Map<string, HostScreenLatestFrame>();
  private readonly revalidateIntervalMs: number;
  private readonly isSessionValid?: (sessionId: string) => Promise<boolean>;
  private readonly revalidateTimer: ReturnType<typeof setInterval>;

  constructor(
    private readonly machines: ScreenFrameStreamMachines,
    private readonly internalAuthorized: (request: Request) => boolean,
    private readonly now: () => number = () => Date.now(),
    options: ScreenFrameStreamOptions = {}
  ) {
    this.revalidateIntervalMs = Math.max(
      10,
      options.revalidateIntervalMs ?? DEFAULT_REVALIDATE_INTERVAL_MS
    );
    this.isSessionValid = options.isSessionValid;
    const previousRevoke = machines.onScreenRevoke;
    machines.onScreenRevoke = (machineId) => {
      previousRevoke?.(machineId);
      this.revoke(machineId);
    };
    const sweepIntervalMs = Math.min(
      1_000,
      Math.max(10, Math.floor(this.revalidateIntervalMs / 2))
    );
    this.revalidateTimer = setInterval(() => {
      this.sweepRevalidations();
    }, sweepIntervalMs);
    this.revalidateTimer.unref?.();
  }

  /** Returns the latest in-memory frame for a machine (null if none or in enterprise mode). */
  latestFrame(machineId: string): HostScreenLatestFrame | null {
    if (this.machines.isEnterpriseMode()) return null;
    const frame = this.latestFrames.get(machineId);
    return frame ? { ...frame } : null;
  }

  /** Returns the latest frame for HTTP API responses, enforcing enterprise and availability errors. */
  latestFrameJson(machineId: string): HostScreenLatestFrame {
    if (this.machines.isEnterpriseMode()) {
      throw new ApiError(
        403,
        "screen_space_unsupported",
        "Screen control of the user's Mac is not available in an enterprise space."
      );
    }
    const frame = this.latestFrames.get(machineId);
    if (!frame) {
      throw new ApiError(
        404,
        "screen_frame_unavailable",
        "No active screen frame is available for this computer."
      );
    }
    return { ...frame };
  }

  /** True while a desktop publisher socket is connected for `machineId`. */
  isStreaming(machineId: string): boolean {
    return this.publishers.has(machineId);
  }

  /** Upgrades either a desktop publisher (`device`) or a live frame viewer (`viewer` / `internal-viewer`). */
  async upgrade(
    request: Request,
    server: ScreenFrameStreamServer,
    role: "device" | "viewer" | "internal-viewer",
    requestedMachineId?: string,
    viewerOptions?: ScreenStreamViewerUpgradeOptions
  ): Promise<undefined> {
    if (this.machines.isEnterpriseMode()) {
      throw new ApiError(
        403,
        "screen_space_unsupported",
        "Screen control of the user's Mac is not available in an enterprise space."
      );
    }

    if (role === "device") {
      if (
        request.headers.get("origin") ||
        request.headers.get("sec-websocket-protocol") !== HOST_SCREEN_STREAM_PROTOCOL
      ) {
        throw new ApiError(403, "screen_stream_unauthorized", "Screen stream channel denied");
      }
      const machine = await this.machines.authenticate(request);
      if (machine.screenEnabled === false) {
        throw new ApiError(409, "screen_off", "Screen control is turned off on this Mac");
      }
      const connectionId = request.headers.get("x-outcomego-connection-id") ?? "";
      if (!connectionId || !this.machines.relay.matchesConnection(machine.machineId, connectionId)) {
        throw new ApiError(
          401,
          "machine_unauthorized",
          "Computer enrollment connection is no longer active"
        );
      }
      if (this.publishers.size >= MAX_PUBLISHERS && !this.publishers.has(machine.machineId)) {
        throw new ApiError(429, "screen_stream_capacity", "Too many active screen streams");
      }

      const peer: ScreenStreamConnection = {
        kind: "screen-stream",
        role: "device",
        machineId: machine.machineId,
        connectionId,
        request,
        checkedAt: this.now(),
      };
      if (
        server.upgrade(request, {
          data: peer,
          headers: { "sec-websocket-protocol": HOST_SCREEN_STREAM_PROTOCOL },
        })
      ) {
        return;
      }
      throw new ApiError(400, "screen_stream_upgrade", "WebSocket upgrade required");
    }

    if (role === "internal-viewer") {
      if (!this.internalAuthorized(request)) {
        throw new ApiError(401, "unauthorized", "Unauthorized");
      }
    } else {
      const expectedOrigin = viewerOptions?.expectedOrigin ?? new URL(request.url).origin;
      if (!isScreenStreamViewerOriginAllowed(request, expectedOrigin)) {
        throw new ApiError(403, "invalid_origin", "Origin does not match this server");
      }
    }

    const machineId = requestedMachineId?.trim() ?? "";
    if (!machineId || machineId.length > 128) {
      throw new ApiError(400, "machine_context_invalid", "Invalid machineId");
    }
    const existingViewers = this.viewers.get(machineId);
    if (existingViewers && existingViewers.size >= MAX_VIEWERS_PER_MACHINE) {
      throw new ApiError(429, "screen_stream_viewer_limit", "Too many active screen viewers");
    }

    const peer: ScreenStreamConnection = {
      kind: "screen-stream",
      role: "viewer",
      machineId,
      sessionId: role === "viewer" ? (viewerOptions?.sessionId ?? null) : null,
      checkedAt: this.now(),
    };
    const requestedProtocol = request.headers.get("sec-websocket-protocol");
    const headers =
      requestedProtocol === HOST_SCREEN_STREAM_PROTOCOL
        ? { "sec-websocket-protocol": HOST_SCREEN_STREAM_PROTOCOL }
        : undefined;
    if (server.upgrade(request, { data: peer, ...(headers ? { headers } : {}) })) {
      return;
    }
    throw new ApiError(400, "screen_stream_upgrade", "WebSocket upgrade required");
  }

  readonly websocket = {
    open: (socket: ScreenStreamSocket) => {
      const peer = socket.data;
      peer.socket = socket;

      if (this.machines.isEnterpriseMode()) {
        socket.close(1008, "Screen stream is not available in an enterprise space");
        return;
      }

      if (peer.role === "device") {
        const previous = this.publishers.get(peer.machineId);
        if (previous && previous !== peer) {
          previous.socket?.close(1001, "Replaced by newer screen stream");
        }
        this.publishers.set(peer.machineId, peer);
        return;
      }

      let group = this.viewers.get(peer.machineId);
      if (!group) {
        group = new Set();
        this.viewers.set(peer.machineId, group);
      }
      group.add(peer);

      const latest = this.latestFrames.get(peer.machineId);
      if (latest) {
        this.sendToViewer(peer, JSON.stringify({ type: "frame", ...latest }));
      }
    },

    message: (socket: ScreenStreamSocket, raw: string | Buffer | Uint8Array) => {
      const peer = socket.data;
      if (peer.role !== "device") return;
      if (this.publishers.get(peer.machineId) !== peer) {
        socket.close(1001, "Stale screen stream publisher");
        return;
      }
      if (this.machines.isEnterpriseMode()) {
        this.revoke(peer.machineId);
        return;
      }

      const now = this.now();
      if (now - peer.checkedAt >= this.revalidateIntervalMs) {
        if (
          !peer.connectionId ||
          !this.machines.relay.matchesConnection(peer.machineId, peer.connectionId)
        ) {
          this.revoke(peer.machineId);
          return;
        }
        this.triggerPublisherRevalidation(peer);
      }

      const text = decodeTextMessage(raw);
      if (!text) {
        this.dropPublisher(peer, 1008, "Invalid screen stream payload", "revoked");
        return;
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(text);
      } catch {
        this.dropPublisher(peer, 1008, "Malformed screen stream JSON", "revoked");
        return;
      }

      const message = parseHostScreenStreamDeviceMessage(parsedJson);
      if (!message) {
        this.dropPublisher(peer, 1008, "Invalid screen stream message", "revoked");
        return;
      }

      if (message.type === "voice_confirmation") {
        for (const listener of this.listeners.get(peer.machineId) ?? []) listener(null, undefined, message);
        return;
      }
      if (message.type === "session_end") {
        this.dropPublisher(peer, 1000, "Screen session ended", message.reason ?? "idle");
        return;
      }

      const latest: HostScreenLatestFrame = {
        machineId: peer.machineId,
        seq: message.seq,
        capturedAt: message.capturedAt,
        receivedAt: now,
        display: message.display,
        width: message.width,
        height: message.height,
        displays: message.displays,
        mimeType: message.mimeType,
        data: message.data,
        byteLength: message.byteLength,
        changedTiles: message.changedTiles,
        totalTiles: message.totalTiles,
      };
      this.latestFrames.set(peer.machineId, latest);
      for (const listener of this.listeners.get(peer.machineId) ?? []) listener(latest);

      const group = this.viewers.get(peer.machineId);
      if (group && group.size > 0) {
        const serialized = JSON.stringify({ type: "frame", ...latest });
        for (const viewer of [...group]) {
          this.sendToViewer(viewer, serialized);
        }
      }
    },

    close: (socket: ScreenStreamSocket) => {
      const peer = socket.data;
      if (peer.role === "device") {
        if (this.publishers.get(peer.machineId) === peer) {
          this.publishers.delete(peer.machineId);
          this.latestFrames.delete(peer.machineId);
          this.notifyViewersEnded(peer.machineId, "idle", false);
        }
        return;
      }

      const group = this.viewers.get(peer.machineId);
      if (group) {
        group.delete(peer);
        if (group.size === 0) {
          this.viewers.delete(peer.machineId);
        }
      }
    },
  };

  /** Immediately closes all browser viewer sockets bound to an invalidated auth session. */
  revokeSession(sessionId: string): void {
    for (const [machineId, group] of [...this.viewers.entries()]) {
      for (const viewer of [...group]) {
        if (viewer.sessionId !== sessionId) continue;
        this.closeViewer(machineId, viewer, 1008, "Session expired");
      }
    }
  }

  /** Immediately terminates any active stream and drops cached frames for a machine. */
  revoke(machineId: string): void {
    this.latestFrames.delete(machineId);
    const publisher = this.publishers.get(machineId);
    if (publisher) {
      this.publishers.delete(machineId);
      try {
        publisher.socket?.close(1008, "Screen stream revoked");
      } catch {
        // Ignore already-closed socket.
      }
    }
    this.notifyViewersEnded(machineId, "revoked", true);
  }

  /** Closes all active publisher and viewer sockets and releases all in-memory frames. */
  close(): void {
    clearInterval(this.revalidateTimer);
    for (const group of this.listeners.values()) for (const listener of group) listener(null, "disposed");
    this.listeners.clear();
    this.latestFrames.clear();
    for (const publisher of this.publishers.values()) {
      try {
        publisher.socket?.close(1001, "Server shutting down");
      } catch {
        // Ignore close error.
      }
    }
    this.publishers.clear();
    for (const group of this.viewers.values()) {
      for (const viewer of group) {
        try {
          viewer.socket?.close(1001, "Server shutting down");
        } catch {
          // Ignore close error.
        }
      }
    }
    this.viewers.clear();
  }

  private sweepRevalidations(): void {
    const now = this.now();
    for (const peer of [...this.publishers.values()]) {
      if (now - peer.checkedAt >= this.revalidateIntervalMs) {
        this.triggerPublisherRevalidation(peer);
      }
    }
    if (this.isSessionValid) {
      for (const [machineId, group] of [...this.viewers.entries()]) {
        for (const viewer of [...group]) {
          if (viewer.sessionId && !viewer.checking && now - viewer.checkedAt >= this.revalidateIntervalMs) {
            this.triggerViewerRevalidation(machineId, viewer);
          }
        }
      }
    }
  }

  private triggerPublisherRevalidation(peer: ScreenStreamConnection): void {
    if (peer.checking) return;
    if (
      this.machines.isEnterpriseMode() ||
      !peer.connectionId ||
      !peer.request ||
      !this.machines.relay.matchesConnection(peer.machineId, peer.connectionId)
    ) {
      if (this.publishers.get(peer.machineId) === peer) {
        this.revoke(peer.machineId);
      }
      return;
    }
    peer.checking = true;
    void this.machines
      .authenticate(peer.request)
      .then((machine) => {
        if (this.publishers.get(peer.machineId) !== peer) return;
        if (
          this.machines.isEnterpriseMode() ||
          !machine.enabled ||
          machine.screenEnabled === false ||
          !peer.connectionId ||
          !this.machines.relay.matchesConnection(peer.machineId, peer.connectionId)
        ) {
          this.revoke(peer.machineId);
          return;
        }
        peer.checkedAt = this.now();
      })
      .catch(() => {
        if (this.publishers.get(peer.machineId) === peer) {
          this.revoke(peer.machineId);
        }
      })
      .finally(() => {
        peer.checking = false;
      });
  }

  private triggerViewerRevalidation(machineId: string, viewer: ScreenStreamConnection): void {
    const sessionId = viewer.sessionId;
    if (!sessionId || !this.isSessionValid || viewer.checking) return;
    viewer.checking = true;
    void this.isSessionValid(sessionId)
      .then((valid) => {
        const group = this.viewers.get(machineId);
        if (!group?.has(viewer)) return;
        if (!valid || this.machines.isEnterpriseMode()) {
          this.closeViewer(machineId, viewer, 1008, "Session expired");
          return;
        }
        viewer.checkedAt = this.now();
      })
      .catch(() => {
        const group = this.viewers.get(machineId);
        if (group?.has(viewer)) {
          this.closeViewer(machineId, viewer, 1008, "Session expired");
        }
      })
      .finally(() => {
        viewer.checking = false;
      });
  }

  private closeViewer(
    machineId: string,
    viewer: ScreenStreamConnection,
    code: number,
    reason: string
  ): void {
    const group = this.viewers.get(machineId);
    if (group) {
      group.delete(viewer);
      if (group.size === 0) {
        this.viewers.delete(machineId);
      }
    }
    this.sendToViewer(viewer, JSON.stringify({ type: "session_end", machineId, reason: "revoked" }));
    try {
      viewer.socket?.close(code, reason);
    } catch {
      // Ignore already-closed socket.
    }
  }

  private dropPublisher(
    peer: ScreenStreamConnection,
    closeCode: number,
    closeReason: string,
    endReason: HostScreenStreamEndReason
  ): void {
    if (this.publishers.get(peer.machineId) === peer) {
      this.publishers.delete(peer.machineId);
    }
    this.latestFrames.delete(peer.machineId);
    this.notifyViewersEnded(peer.machineId, endReason, false);
    try {
      peer.socket?.close(closeCode, closeReason);
    } catch {
      // Ignore already-closed socket.
    }
  }

  private sendToViewer(viewer: ScreenStreamConnection, payload: string): void {
    const socket = viewer.socket;
    if (!socket || socket.readyState !== 1) return;
    // Drop frames for slow viewers rather than buffering stale screen frames.
    if (socket.getBufferedAmount() + payload.length > VIEWER_BACKPRESSURE_LIMIT) return;
    try {
      socket.send(payload);
    } catch {
      // Close handler cleans up dead viewer sockets.
    }
  }

  private notifyViewersEnded(
    machineId: string,
    reason: HostScreenStreamEndReason,
    closeSockets: boolean
  ): void {
    for (const listener of this.listeners.get(machineId) ?? []) listener(null, reason);
    const group = this.viewers.get(machineId);
    if (!group) return;
    const payload = JSON.stringify({ type: "session_end", machineId, reason });
    for (const viewer of [...group]) {
      this.sendToViewer(viewer, payload);
      if (closeSockets) {
        try {
          viewer.socket?.close(1008, "Screen stream revoked");
        } catch {
          // Ignore close error.
        }
      }
    }
    if (closeSockets) {
      this.viewers.delete(machineId);
    }
  }
}
