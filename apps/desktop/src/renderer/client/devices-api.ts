/**
 * Devices page data plane (WIN-NODE-INTERFACE): the center, enrolled
 * execution nodes and signed-in interface clients in one read, plus the
 * rename / kick / redispatch actions. Types are local to the renderer; the
 * server owns the wire shape.
 */
export interface DeviceCapabilities {
  shell: boolean;
  files: boolean;
  browser: boolean;
  desktopControl: boolean;
  imessage: boolean;
  contacts: boolean;
  chromeImport: boolean;
}

export interface DeviceCenter {
  label: string;
  online: boolean;
  platform: string;
  botsRunning: number;
  capabilities: string[];
}

export interface DeviceNode {
  machineId: string;
  label: string;
  platform: string | null;
  shellKind: string | null;
  appVersion: string | null;
  online: boolean;
  enabled: boolean;
  revoked: boolean;
  capabilities: DeviceCapabilities | null;
  lastSeenAt: string | null;
  currentTask: string | null;
  queuedCount: number;
  messages: "ready" | "needs_permission" | "off" | "unavailable";
}

export interface DeviceClient {
  sessionId: string;
  label: string;
  platform: "ios" | "android" | "macos" | "windows" | "web" | "unknown";
  online: boolean;
  lastSeenAt: string | null;
  isCurrent: boolean;
}

export interface DeviceMismatch {
  id: string;
  machineId: string;
  machineLabel: string;
  missingCapability: string;
  humanLabel: string;
  alternatives: Array<{ machineId: string; label: string; online?: boolean }>;
  /** False: the task cannot be moved; offer cancel only, no redispatch. */
  redispatchable: boolean;
  createdAt: string;
}

export interface DevicesView {
  center: DeviceCenter;
  nodes: DeviceNode[];
  clients: DeviceClient[];
  mismatches: DeviceMismatch[];
}

type Request = <T>(path: string, init?: RequestInit) => Promise<T>;

export function createDevicesApi(request: Request) {
  return {
    list: () => request<DevicesView>("/api/server-settings/devices"),
    renameNode: (machineId: string, label: string) =>
      request(`/api/server-settings/machines/${encodeURIComponent(machineId)}`, {
        method: "PATCH",
        body: JSON.stringify({ label }),
      }),
    /** Re-enabling also clears a revocation on the server. */
    setNodeEnabled: (machineId: string, enabled: boolean) =>
      request(`/api/server-settings/machines/${encodeURIComponent(machineId)}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled }),
      }),
    revokeNode: (machineId: string) =>
      request(`/api/server-settings/machines/${encodeURIComponent(machineId)}/revoke`, {
        method: "POST",
      }),
    kickClient: (sessionId: string) =>
      request(
        `/api/server-settings/devices/clients/${encodeURIComponent(sessionId)}/kick`,
        { method: "POST" }
      ),
    redispatchMismatch: (id: string, machineId: string) =>
      request(
        `/api/server-settings/devices/mismatches/${encodeURIComponent(id)}/redispatch`,
        { method: "POST", body: JSON.stringify({ machineId }) }
      ),
    dismissMismatch: (id: string) =>
      request(
        `/api/server-settings/devices/mismatches/${encodeURIComponent(id)}/dismiss`,
        { method: "POST" }
      ),
  };
}

export type DevicesApi = ReturnType<typeof createDevicesApi>;
