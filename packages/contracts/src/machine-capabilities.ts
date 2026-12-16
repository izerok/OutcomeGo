import { DESKTOP_MESSAGES_TOOLS } from "./desktop-capability-names";

/**
 * What an enrolled execution node (a user's Mac / Windows / Linux desktop)
 * declares it can do. The node reports this on enroll and on every heartbeat;
 * the server stores it and refuses to dispatch work the node cannot run
 * instead of letting it fail on the far side.
 */
export const MACHINE_CAPABILITY_KEYS = [
  "shell",
  "files",
  "browser",
  "desktopControl",
  "imessage",
  "contacts",
  "chromeImport",
] as const;

export type MachineCapabilityKey = (typeof MACHINE_CAPABILITY_KEYS)[number];

export type MachineCapabilities = Record<MachineCapabilityKey, boolean>;

export const isMachineCapabilityKey = (value: unknown): value is MachineCapabilityKey =>
  typeof value === "string" && (MACHINE_CAPABILITY_KEYS as readonly string[]).includes(value);

/** Human names for capability labels and refusal messages. */
export const MACHINE_CAPABILITY_LABELS: Record<MachineCapabilityKey, string> = {
  shell: "执行命令",
  files: "读写文件",
  browser: "浏览器操作",
  desktopControl: "桌面控制",
  imessage: "iMessage",
  contacts: "通讯录",
  chromeImport: "导入 Chrome 登录状态",
};

/** The identity a node reports alongside its label: platform, shell, version, capabilities. */
export interface MachineReport {
  /** `process.platform` verbatim: "darwin" | "win32" | "linux" (kept open for future platforms). */
  platform: string;
  /** "powershell" on win32, "zsh"/"bash" on darwin, "bash" on linux; null when unknown. */
  shellKind: string | null;
  appVersion: string | null;
  capabilities: MachineCapabilities;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const boundedString = (value: unknown, max: number): string | null =>
  typeof value === "string" && value.trim() && value.length <= max ? value.trim() : null;

/**
 * Parses a capability map from the wire or the database. Missing keys count as
 * absent capabilities (false); a non-object yields null, which callers treat
 * as "never reported" rather than "supports nothing".
 */
export function parseMachineCapabilities(value: unknown): MachineCapabilities | null {
  if (!isRecord(value)) return null;
  const capabilities = {} as MachineCapabilities;
  for (const key of MACHINE_CAPABILITY_KEYS) capabilities[key] = value[key] === true;
  return capabilities;
}

/** Parses the `report` field of an enroll/heartbeat identity; null when absent or malformed. */
export function parseMachineReport(value: unknown): MachineReport | null {
  if (!isRecord(value)) return null;
  const platform = boundedString(value.platform, 32);
  const capabilities = parseMachineCapabilities(value.capabilities);
  if (!platform || !capabilities) return null;
  // iMessage, Contacts and Chrome-login import only exist on macOS. A node on
  // any other platform claiming them is clamped to false at the door, so a
  // buggy or spoofed report can never route that work to a Windows/Linux box.
  if (platform !== "darwin") {
    capabilities.imessage = false;
    capabilities.contacts = false;
    capabilities.chromeImport = false;
  }
  return {
    platform,
    shellKind: boundedString(value.shellKind, 32),
    appVersion: boundedString(value.appVersion, 64),
    capabilities,
  };
}

/** The capability a desktop capability tool needs, or null when it needs none of the seven. */
export function requiredCapabilityForTool(tool: unknown): MachineCapabilityKey | null {
  if (typeof tool !== "string") return null;
  if (tool === "FindContacts") return "contacts";
  if (tool === "RequestCookieOriginApproval") return "chromeImport";
  if (tool === "SendIMessageWithAttachments") return "imessage";
  if ((DESKTOP_MESSAGES_TOOLS as readonly string[]).includes(tool)) return "imessage";
  return null;
}

/** Human task name for a desktop capability tool, used in queue/mismatch labels. */
export function humanLabelForTool(tool: unknown): string {
  switch (tool) {
    case "SendIMessage":
    case "SendIMessageWithAttachments":
      return "发送 iMessage";
    case "FindContacts":
      return "查找通讯录联系人";
    case "FindIMessageChats":
      return "查找 iMessage 会话";
    case "ChatItems":
    case "SearchIMessages":
    case "IMessageActivity":
      return "读取 iMessage";
    case "FetchIMessageAttachment":
      return "获取 iMessage 附件";
    case "CheckIMessagePermissions":
      return "检查 iMessage 权限";
    case "RequestCookieOriginApproval":
      return "导入 Chrome 登录状态";
    default:
      return typeof tool === "string" && tool ? tool : "桌面任务";
  }
}

/**
 * The capability a host-bridge path needs. `body` is the parsed JSON payload,
 * consulted only for the capabilities path where the tool decides.
 */
export function requiredCapabilityForBridgePath(
  path: string,
  body?: unknown
): MachineCapabilityKey | null {
  if (path === "/v1/shell" || path === "/v1/await-shell") return "shell";
  if (path === "/v1/read" || path.startsWith("/v1/file-transfer")) return "files";
  if (path === "/v1/capabilities") {
    return requiredCapabilityForTool(isRecord(body) ? body.tool : undefined);
  }
  return null;
}

/** One node that could take a refused task instead. */
export interface CapabilityAlternative {
  machineId: string;
  label: string;
  online: boolean;
}

/** `ApiError.details` for a 409 `capability_mismatch` refusal. */
export interface CapabilityMismatchDetails {
  missingCapability: MachineCapabilityKey;
  machineId: string;
  alternatives: CapabilityAlternative[];
  /**
   * Whether the refused task was stored (as a blocked job) so the devices
   * page can redispatch it. False for non-queueable calls (await-shell,
   * transfers, non-POST) and for payloads carrying credential-shaped fields:
   * those can only be cancelled and sent again.
   */
  redispatchable: boolean;
}

const SENSITIVE_KEY =
  /credential|token|secret|password|passwd|authorization|cookie|api[-_]?key|private[-_]?key/i;

/**
 * Deep-copies a dispatch payload for audit storage, masking credential-shaped
 * fields so a stored mismatch/job never becomes a secret store. The rest of
 * the payload stays intact so the task can be redispatched as-is.
 */
export function redactSensitivePayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSensitivePayload);
  if (!isRecord(value)) return value;
  const copy: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    copy[key] = SENSITIVE_KEY.test(key) ? "[redacted]" : redactSensitivePayload(entry);
  }
  return copy;
}

/**
 * The first credential-shaped key in a payload, at any depth, or null. A
 * payload carrying one must never be queued or stored for redispatch: the
 * stored copy would either leak the secret or, once redacted, execute the
 * literal "[redacted]" as if it were the real value.
 */
export function findSensitivePayloadKey(value: unknown): string | null {
  if (Array.isArray(value)) {
    for (const entry of value) {
      const found = findSensitivePayloadKey(entry);
      if (found) return found;
    }
    return null;
  }
  if (!isRecord(value)) return null;
  for (const [key, entry] of Object.entries(value)) {
    if (SENSITIVE_KEY.test(key)) return key;
    const found = findSensitivePayloadKey(entry);
    if (found) return found;
  }
  return null;
}

/** Device page data plane: center / execution nodes / interface clients / mismatches. */
export interface DeviceCenterView {
  label: string;
  online: boolean;
  platform: "server";
  botsRunning: number;
  capabilities: string[];
}

export interface DeviceNodeView {
  machineId: string;
  label: string;
  platform: string | null;
  shellKind: string | null;
  appVersion: string | null;
  online: boolean;
  enabled: boolean;
  revoked: boolean;
  capabilities: MachineCapabilities | null;
  lastSeenAt: string | null;
  currentTask: string | null;
  queuedCount: number;
  messages: "ready" | "needs_permission" | "off" | "unavailable";
}

export type DeviceClientPlatform = "ios" | "android" | "macos" | "windows" | "web" | "unknown";

export interface DeviceClientView {
  sessionId: string;
  label: string;
  platform: DeviceClientPlatform;
  online: boolean;
  lastSeenAt: string | null;
  isCurrent: boolean;
}

export interface DeviceMismatchView {
  id: string;
  machineId: string;
  machineLabel: string;
  missingCapability: MachineCapabilityKey;
  humanLabel: string;
  alternatives: Array<{ machineId: string; label: string; online: boolean }>;
  /**
   * False when the refused task cannot be moved (non-queueable call or a
   * payload with credential-shaped fields, or its stored copy expired):
   * clients then offer only cancel, never redispatch buttons.
   */
  redispatchable: boolean;
  createdAt: string;
}

export interface DevicesView {
  center: DeviceCenterView;
  nodes: DeviceNodeView[];
  clients: DeviceClientView[];
  mismatches: DeviceMismatchView[];
}

/** Offline queue job kinds: the three queueable bridge operations. */
export const MACHINE_JOB_KINDS = ["shell", "read", "capability"] as const;
export type MachineJobKind = (typeof MACHINE_JOB_KINDS)[number];

export type MachineJobStatus =
  | "queued"
  | "dispatched"
  | "completed"
  | "failed"
  | "expired"
  | "unknown"
  /** Refused by the capability gate; payload held for devices-page redispatch. */
  | "blocked";

export interface MachineJobView {
  jobId: string;
  machineId: string;
  botId: string | null;
  kind: MachineJobKind;
  status: MachineJobStatus;
  humanLabel: string;
  requiredCapability: MachineCapabilityKey | null;
  createdAt: string;
  expiresAt: string;
  dispatchedAt: string | null;
  completedAt: string | null;
  result: unknown;
  error: string | null;
  message: string;
}
