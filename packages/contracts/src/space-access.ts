import {
  ENTERPRISE_CAPABILITIES,
  ENTERPRISE_POLICY_STATES,
  MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES,
  MANDATORY_ENTERPRISE_COLLAB_CAPABILITIES,
  MANDATORY_ENTERPRISE_EXIT_CLIENT_CAPABILITIES,
  MANDATORY_ENTERPRISE_INSTANCE_CAPABILITIES,
  evaluateEnterpriseCompatibility,
  isEnterpriseCapability,
  type EnterpriseCapability,
  type EnterpriseClientCompatibilitySubject,
  type EnterpriseCompatibilityResult,
  type EnterpriseCompatibilityVerdict,
  type EnterpriseHubCompatibilityPolicy,
  type EnterpriseInstanceCompatibilitySubject,
  type EnterprisePolicyState,
} from "./version-compatibility";
import {
  enterpriseJoinDeepLink,
  parseEnterpriseInviteUrl,
  type EnterpriseInviteTarget,
} from "./app-deep-links";

export {
  ENTERPRISE_CAPABILITIES,
  ENTERPRISE_POLICY_STATES,
  MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES,
  MANDATORY_ENTERPRISE_COLLAB_CAPABILITIES,
  MANDATORY_ENTERPRISE_EXIT_CLIENT_CAPABILITIES,
  MANDATORY_ENTERPRISE_INSTANCE_CAPABILITIES,
  evaluateEnterpriseCompatibility,
  isEnterpriseCapability,
  enterpriseJoinDeepLink,
  parseEnterpriseInviteUrl,
  type EnterpriseCapability,
  type EnterpriseClientCompatibilitySubject,
  type EnterpriseCompatibilityResult,
  type EnterpriseCompatibilityVerdict,
  type EnterpriseHubCompatibilityPolicy,
  type EnterpriseInstanceCompatibilitySubject,
  type EnterprisePolicyState,
  type EnterpriseInviteTarget,
};

export const SERVER_KINDS = [
  "personal",
  "enterprise_hub",
  "enterprise_employee_instance",
] as const;
export type ServerKind = (typeof SERVER_KINDS)[number];

export const isServerKind = (value: unknown): value is ServerKind =>
  typeof value === "string" && (SERVER_KINDS as readonly string[]).includes(value);

export const SPACE_KINDS = ["personal", "enterprise"] as const;
export type SpaceKind = (typeof SPACE_KINDS)[number];

export const isSpaceKind = (value: unknown): value is SpaceKind =>
  typeof value === "string" && (SPACE_KINDS as readonly string[]).includes(value);

export const ENTERPRISE_CONNECTION_STATES = [
  "signed_out",
  "probing_and_gating",
  "blocked",
  "enterprise_online",
  "enterprise_paused_offline",
] as const;
export type EnterpriseConnectionState = (typeof ENTERPRISE_CONNECTION_STATES)[number];

export interface SpaceDescriptor {
  spaceKind: SpaceKind;
  enterpriseId?: string | null;
  enterpriseName?: string | null;
  authMethods?: string[];
}

export interface EnterpriseCompatibilityRequirement {
  minimumClientVersion?: string | null;
  maximumClientVersionExclusive?: string | null;
  recommendedClientVersion?: string | null;
  minimumInstanceVersion?: string | null;
  mandatoryClientCapabilities: EnterpriseCapability[];
  mandatoryInstanceCapabilities?: EnterpriseCapability[];
  optionalCapabilities?: EnterpriseCapability[];
  policyState?: EnterprisePolicyState;
}

export interface SpaceContextView {
  spaceKind: SpaceKind;
  enterpriseId?: string;
  enterpriseName?: string;
  serverDisplayUrl: string;
  userDisplayName: string;
  policyState: EnterprisePolicyState;
  grantedCapabilities: EnterpriseCapability[];
}

export interface AuthConfigResponse {
  mode: "required" | "disabled";
  /** First-boot servers with no owner yet accept one-time owner setup. */
  setupRequired?: boolean;
  serverKind?: ServerKind;
  space?: SpaceDescriptor | null;
  compatibility?: EnterpriseCompatibilityRequirement | null;
}

export const ENTERPRISE_ERROR_CODES = [
  "space_kind_mismatch",
  "enterprise_session_revoked",
  "employee_instance_unassigned",
  "enterprise_policy_unverified",
  "hosted_space_unknown",
  "invite_target_unverified",
  "enterprise_capability_missing",
  "enterprise_instance_capability_missing",
  "enterprise_client_upgrade_required",
  "enterprise_instance_upgrade_required",
  "enterprise_member_blocked",
  "enterprise_restricted_expired",
  "enterprise_exiting",
] as const;
export type EnterpriseErrorCode = (typeof ENTERPRISE_ERROR_CODES)[number];

export interface EnterpriseErrorEnvelope {
  error: {
    code: string;
    message: string;
    details?: {
      hubErrorCode?: string;
      actionHint?: string;
      missingCapabilities?: string[];
      traceId?: string;
      [key: string]: unknown;
    };
  };
}

const HUB_ERROR_CODE_MAP: Readonly<Record<string, EnterpriseErrorCode>> = {
  SERVER_TYPE_MISMATCH: "space_kind_mismatch",
  SPACE_KIND_MISMATCH: "space_kind_mismatch",
  CLIENT_INCOMPATIBLE_MANDATORY: "enterprise_capability_missing",
  ENTERPRISE_CAPABILITY_MISSING: "enterprise_capability_missing",
  INSTANCE_INCOMPATIBLE_MANDATORY: "enterprise_instance_capability_missing",
  ENTERPRISE_INSTANCE_CAPABILITY_MISSING: "enterprise_instance_capability_missing",
  CLIENT_UPGRADE_REQUIRED: "enterprise_client_upgrade_required",
  ENTERPRISE_CLIENT_UPGRADE_REQUIRED: "enterprise_client_upgrade_required",
  INSTANCE_UPGRADE_REQUIRED: "enterprise_instance_upgrade_required",
  ENTERPRISE_INSTANCE_UPGRADE_REQUIRED: "enterprise_instance_upgrade_required",
  INSTANCE_UNASSIGNED: "employee_instance_unassigned",
  EMPLOYEE_INSTANCE_UNASSIGNED: "employee_instance_unassigned",
  MEMBER_ACCESS_BLOCKED: "enterprise_member_blocked",
  ENTERPRISE_MEMBER_BLOCKED: "enterprise_member_blocked",
  MEMBER_REVOKED: "enterprise_session_revoked",
  SESSION_REVOKED: "enterprise_session_revoked",
  ENTERPRISE_SESSION_REVOKED: "enterprise_session_revoked",
  POLICY_UNVERIFIED: "enterprise_policy_unverified",
  ENTERPRISE_POLICY_UNVERIFIED: "enterprise_policy_unverified",
  HOSTED_SPACE_UNKNOWN: "hosted_space_unknown",
  INVITE_TARGET_UNVERIFIED: "invite_target_unverified",
  RESTRICTED_EXPIRED: "enterprise_restricted_expired",
  TENANT_RESTRICTED: "enterprise_restricted_expired",
  ENTERPRISE_RESTRICTED_EXPIRED: "enterprise_restricted_expired",
  TENANT_EXITING: "enterprise_exiting",
  ENTERPRISE_EXITING: "enterprise_exiting",
};

/**
 * Normalizes both canonical lowercase snake_case error codes and Hub 002 uppercase
 * error codes into canonical `EnterpriseErrorCode` values.
 */
export const normalizeEnterpriseErrorCode = (raw: string | null | undefined): EnterpriseErrorCode | null => {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if ((ENTERPRISE_ERROR_CODES as readonly string[]).includes(lower)) {
    return lower as EnterpriseErrorCode;
  }
  const upper = trimmed.toUpperCase();
  return HUB_ERROR_CODE_MAP[upper] ?? null;
};

export const PERSONAL_SPACE_PARTITION_ID = "__personal__";
export const LOCAL_SPACE_USER_ID = "__local__";

export interface SpacePartitionKeyInput {
  spaceKind: SpaceKind;
  serverUrl: string;
  enterpriseId?: string | null;
  userId?: string | null;
}

const sanitizePartitionSegment = (value: string, field: string): string => {
  const trimmed = value.trim();
  if (!trimmed || /[|\r\n\0]/.test(trimmed)) {
    throw new Error(`Invalid space partition ${field}`);
  }
  return trimmed;
};

/** Normalizes a server URL to lowercase `<scheme>://<host>[:non-default-port]` without credentials. */
export const normalizeSpaceServerOrigin = (serverUrl: string): string => {
  const trimmed = serverUrl.trim();
  if (!trimmed) throw new Error("Server URL is required");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid server URL: ${serverUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported server URL scheme: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Server URL must not contain embedded credentials");
  }
  return parsed.origin.toLowerCase();
};

/**
 * Builds the deterministic canonical partition key shared across Desktop, Web, Android, and iOS:
 * `<spaceKind>|<normalizedServerOrigin>|<enterpriseIdOrPersonal>|<userId>`
 */
export const canonicalizeSpacePartitionKey = (input: SpacePartitionKeyInput): string => {
  if (!isSpaceKind(input.spaceKind)) {
    throw new Error(`Invalid space kind: ${String(input.spaceKind)}`);
  }
  const origin = normalizeSpaceServerOrigin(input.serverUrl);
  if (input.spaceKind === "personal") {
    const userSegment = input.userId?.trim()
      ? sanitizePartitionSegment(input.userId, "userId")
      : LOCAL_SPACE_USER_ID;
    return `personal|${origin}|${PERSONAL_SPACE_PARTITION_ID}|${userSegment}`;
  }
  if (!input.enterpriseId?.trim()) {
    throw new Error("Enterprise space partition key requires enterpriseId");
  }
  if (!input.userId?.trim()) {
    throw new Error("Enterprise space partition key requires userId");
  }
  const enterpriseSegment = sanitizePartitionSegment(input.enterpriseId, "enterpriseId");
  const userSegment = sanitizePartitionSegment(input.userId, "userId");
  return `enterprise|${origin}|${enterpriseSegment}|${userSegment}`;
};

// Pure synchronous FIPS 180-4 SHA-256 over UTF-8 bytes so Desktop renderer, Web, Bun, and workers
// produce identical hashes without async WebCrypto or Node-only imports.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotr = (value: number, bits: number): number => (value >>> bits) | (value << (32 - bits));

export const sha256HexSync = (input: string): string => {
  const bytes = new TextEncoder().encode(input);
  const bitLength = bytes.length * 8;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLength / 0x1_0000_0000);
  const lowBits = bitLength >>> 0;
  view.setUint32(paddedLength - 8, highBits, false);
  view.setUint32(paddedLength - 4, lowBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
};

/**
 * Computes the deterministic 64-character lowercase SHA-256 hex digest of a space partition key.
 * Accepts either a pre-canonicalized partition key string or a `SpacePartitionKeyInput` object.
 */
export const hashSpacePartitionKey = (input: string | SpacePartitionKeyInput): string => {
  const canonical = typeof input === "string" ? input : canonicalizeSpacePartitionKey(input);
  return sha256HexSync(canonical);
};
