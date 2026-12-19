export const OUTCOMEGO_API_PROTOCOL_VERSION = 2;

export interface OutcomeGoClientCompatibilityPolicy {
  minimumClientVersion?: string | null;
  maximumClientVersionExclusive?: string | null;
  recommendedClientVersion?: string | null;
  minimumServerVersion?: string | null;
}

interface ParsedOutcomeGoVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  normalized: string;
}

const VERSION_PATTERN =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const parseOutcomeGoVersion = (value: string | null | undefined): ParsedOutcomeGoVersion | null => {
  if (!value) return null;
  const match = value.trim().match(VERSION_PATTERN);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (![major, minor, patch].every(Number.isSafeInteger)) return null;
  const prerelease = match[4]?.split(".") ?? [];
  const normalized = `${major}.${minor}.${patch}${
    prerelease.length ? `-${prerelease.join(".")}` : ""
  }`;
  return {
    major,
    minor,
    patch,
    prerelease,
    normalized,
  };
};

const compareNumericIdentifiers = (left: string, right: string) =>
  left.length === right.length ? (left < right ? -1 : 1) : left.length - right.length;

const compareParsedVersions = (
  left: ParsedOutcomeGoVersion,
  right: ParsedOutcomeGoVersion
): number => {
  for (const key of ["major", "minor", "patch"] as const) {
    if (left[key] !== right[key]) return left[key] - right[key];
  }
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    return left.prerelease.length === right.prerelease.length
      ? 0
      : left.prerelease.length === 0
        ? 1
        : -1;
  }
  const length = Math.max(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const a = left.prerelease[index];
    const b = right.prerelease[index];
    if (a === undefined || b === undefined) return a === undefined ? -1 : 1;
    if (a === b) continue;
    const aNumeric = /^\d+$/.test(a);
    const bNumeric = /^\d+$/.test(b);
    if (aNumeric && bNumeric) return compareNumericIdentifiers(a, b);
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    return a < b ? -1 : 1;
  }
  return 0;
};

export const normalizeOutcomeGoVersion = (value: string): string | null =>
  parseOutcomeGoVersion(value)?.normalized ?? null;

export const isOutcomeGoVersion = (value: string): boolean =>
  normalizeOutcomeGoVersion(value) !== null;

export const compareOutcomeGoVersions = (left: string, right: string): number | null => {
  const a = parseOutcomeGoVersion(left);
  const b = parseOutcomeGoVersion(right);
  return a && b ? compareParsedVersions(a, b) : null;
};

/**
 * Patch releases in the same minor line are compatible unless a release widens the window.
 *
 * Prereleases of a line sort below its `.0` release (`0.1.0-beta.1 < 0.1.0`), so the lower bound
 * is `X.Y.0-0`, the smallest prerelease of the line. A bound of plain `X.Y.0` would reject every
 * beta of its own line, including a client and server on the identical version.
 */
export const defaultOutcomeGoCompatibilityWindow = (
  releaseVersion: string
): { minimum: string; maximumExclusive: string } | null => {
  const parsed = parseOutcomeGoVersion(releaseVersion);
  if (!parsed) return null;
  return {
    minimum: `${parsed.major}.${parsed.minor}.0-0`,
    maximumExclusive: `${parsed.major}.${parsed.minor + 1}.0-0`,
  };
};

export type OutcomeGoCompatibilityState =
  | "compatible"
  | "update-recommended"
  | "client-update-required"
  | "server-update-required"
  | "unknown";

export const outcomeGoCompatibility = (
  clientVersion: string,
  serverVersion: string | null,
  serverProtocolVersion: number | null = OUTCOMEGO_API_PROTOCOL_VERSION,
  policy: OutcomeGoClientCompatibilityPolicy = {}
): OutcomeGoCompatibilityState => {
  const client = parseOutcomeGoVersion(clientVersion);
  const server = parseOutcomeGoVersion(serverVersion);
  if (!client || !server || !Number.isInteger(serverProtocolVersion)) return "unknown";

  if ((serverProtocolVersion as number) > OUTCOMEGO_API_PROTOCOL_VERSION) {
    return "client-update-required";
  }
  if ((serverProtocolVersion as number) < OUTCOMEGO_API_PROTOCOL_VERSION) {
    return "server-update-required";
  }

  const serverWindow = defaultOutcomeGoCompatibilityWindow(server.normalized);
  const clientWindow = defaultOutcomeGoCompatibilityWindow(client.normalized);
  const minimumClient = parseOutcomeGoVersion(
    policy.minimumClientVersion ?? serverWindow?.minimum ?? ""
  );
  const maximumClient = parseOutcomeGoVersion(
    policy.maximumClientVersionExclusive ?? serverWindow?.maximumExclusive ?? ""
  );
  const minimumServer = parseOutcomeGoVersion(
    policy.minimumServerVersion ?? clientWindow?.minimum ?? ""
  );
  if (!minimumClient || !maximumClient || !minimumServer) return "unknown";

  if (compareParsedVersions(client, minimumClient) < 0) return "client-update-required";
  if (
    compareParsedVersions(client, maximumClient) >= 0 ||
    compareParsedVersions(server, minimumServer) < 0
  ) {
    return "server-update-required";
  }
  return client.normalized === server.normalized ? "compatible" : "update-recommended";
};

/** Enterprise capability identifiers negotiated across client, employee instance, and Hub. */
export const ENTERPRISE_CAPABILITIES = [
  "space_isolation_v1",
  "hide_model_settings_v1",
  "enterprise_disconnect_fail_closed_v1",
  "bot_ownership_guard_v1",
  "enterprise_model_lock_v1",
  "enterprise_exit_notice_v1",
  "enterprise_bot_handover",
  "collab.delegation_origin_chain",
  "collab.minimal_outbound_sanitizer",
  "collab.revocation_abort",
  "collab.handover_manifest_sync",
  "multi_computer_routing",
  "isolation_tier_enforcement",
  "reclaim_preservation_gate",
  "acp_enterprise_admission",
  "enterprise_template_reauth_v1",
] as const;

export type EnterpriseCapability = (typeof ENTERPRISE_CAPABILITIES)[number];

export const isEnterpriseCapability = (value: unknown): value is EnterpriseCapability =>
  typeof value === "string" && (ENTERPRISE_CAPABILITIES as readonly string[]).includes(value);

export const MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES: readonly EnterpriseCapability[] = [
  "space_isolation_v1",
  "hide_model_settings_v1",
  "enterprise_disconnect_fail_closed_v1",
  "bot_ownership_guard_v1",
] as const;

export const MANDATORY_ENTERPRISE_EXIT_CLIENT_CAPABILITIES: readonly EnterpriseCapability[] = [
  ...MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES,
  "enterprise_exit_notice_v1",
] as const;

export const MANDATORY_ENTERPRISE_INSTANCE_CAPABILITIES: readonly EnterpriseCapability[] = [
  "enterprise_model_lock_v1",
  "enterprise_disconnect_fail_closed_v1",
  "bot_ownership_guard_v1",
] as const;

export const MANDATORY_ENTERPRISE_COLLAB_CAPABILITIES: readonly EnterpriseCapability[] = [
  "collab.delegation_origin_chain",
  "collab.minimal_outbound_sanitizer",
  "collab.revocation_abort",
  "collab.handover_manifest_sync",
] as const;

export const ENTERPRISE_POLICY_STATES = [
  "active",
  "paused_unverified",
  "revoked",
  "restricted_expired",
  "exiting",
] as const;

export type EnterprisePolicyState = (typeof ENTERPRISE_POLICY_STATES)[number];

export type EnterpriseCompatibilityVerdict =
  | "compatible"
  | "update-recommended"
  | "compatible-degraded"
  | "enterprise-blocked-client-upgrade-required"
  | "enterprise-blocked-instance-upgrade-required";

export interface EnterpriseClientCompatibilitySubject {
  version: string;
  apiProtocolVersion?: number | null;
  capabilities: readonly string[];
}

export interface EnterpriseInstanceCompatibilitySubject {
  version: string | null;
  apiProtocolVersion?: number | null;
  capabilities?: readonly string[];
}

export interface EnterpriseHubCompatibilityPolicy {
  version?: string | null;
  apiProtocolVersion?: number | null;
  minimumClientVersion?: string | null;
  maximumClientVersionExclusive?: string | null;
  recommendedClientVersion?: string | null;
  minimumInstanceVersion?: string | null;
  mandatoryClientCapabilities?: readonly string[];
  mandatoryInstanceCapabilities?: readonly string[];
  optionalCapabilities?: readonly string[];
  policyState?: EnterprisePolicyState;
}

export interface EnterpriseCompatibilityResult {
  verdict: EnterpriseCompatibilityVerdict;
  allowed: boolean;
  missingClientCapabilities: string[];
  missingInstanceCapabilities: string[];
  effectiveCapabilities: string[];
  errorCode:
    | "enterprise_capability_missing"
    | "enterprise_client_upgrade_required"
    | "enterprise_instance_capability_missing"
    | "enterprise_instance_upgrade_required"
    | null;
  recommendedClientVersion: string | null;
}

const uniqueStrings = (values: readonly string[]): string[] => [...new Set(values)];

/**
 * Evaluates three-party enterprise compatibility across client, employee instance, and Hub.
 * Enforces mandatory enterprise capabilities fail-closed while keeping personal mode untouched.
 */
export const evaluateEnterpriseCompatibility = (
  client: EnterpriseClientCompatibilitySubject,
  employeeInstance: EnterpriseInstanceCompatibilitySubject | null,
  hub: EnterpriseHubCompatibilityPolicy
): EnterpriseCompatibilityResult => {
  const clientCaps = new Set(client.capabilities);
  const requiredClientCaps = uniqueStrings([
    ...MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES,
    ...(hub.policyState === "restricted_expired" || hub.policyState === "exiting"
      ? (["enterprise_exit_notice_v1"] as const)
      : []),
    ...(hub.mandatoryClientCapabilities ?? []),
  ]);

  const missingClientCapabilities = requiredClientCaps.filter((cap) => !clientCaps.has(cap));
  if (missingClientCapabilities.length > 0) {
    return {
      verdict: "enterprise-blocked-client-upgrade-required",
      allowed: false,
      missingClientCapabilities,
      missingInstanceCapabilities: [],
      effectiveCapabilities: [],
      errorCode: "enterprise_capability_missing",
      recommendedClientVersion: hub.recommendedClientVersion ?? null,
    };
  }

  const parsedClient = parseOutcomeGoVersion(client.version);
  const clientProtocol = client.apiProtocolVersion ?? OUTCOMEGO_API_PROTOCOL_VERSION;
  if (
    !parsedClient ||
    (hub.apiProtocolVersion != null && clientProtocol < hub.apiProtocolVersion)
  ) {
    return {
      verdict: "enterprise-blocked-client-upgrade-required",
      allowed: false,
      missingClientCapabilities: [],
      missingInstanceCapabilities: [],
      effectiveCapabilities: [],
      errorCode: "enterprise_client_upgrade_required",
      recommendedClientVersion: hub.recommendedClientVersion ?? null,
    };
  }

  if (hub.minimumClientVersion) {
    const minClient = parseOutcomeGoVersion(hub.minimumClientVersion);
    if (!minClient || compareParsedVersions(parsedClient, minClient) < 0) {
      return {
        verdict: "enterprise-blocked-client-upgrade-required",
        allowed: false,
        missingClientCapabilities: [],
        missingInstanceCapabilities: [],
        effectiveCapabilities: [],
        errorCode: "enterprise_client_upgrade_required",
        recommendedClientVersion: hub.recommendedClientVersion ?? null,
      };
    }
  }

  if (hub.maximumClientVersionExclusive) {
    const maxClient = parseOutcomeGoVersion(hub.maximumClientVersionExclusive);
    if (maxClient && compareParsedVersions(parsedClient, maxClient) >= 0) {
      return {
        verdict: "enterprise-blocked-instance-upgrade-required",
        allowed: false,
        missingClientCapabilities: [],
        missingInstanceCapabilities: [],
        effectiveCapabilities: [],
        errorCode: "enterprise_instance_upgrade_required",
        recommendedClientVersion: hub.recommendedClientVersion ?? null,
      };
    }
  }

  const requiredInstanceCaps = uniqueStrings([
    ...MANDATORY_ENTERPRISE_INSTANCE_CAPABILITIES,
    ...(hub.mandatoryInstanceCapabilities ?? []),
  ]);

  let instanceCaps: Set<string> | null = null;
  if (employeeInstance !== null) {
    instanceCaps = new Set(employeeInstance.capabilities ?? []);
    const missingInstanceCapabilities = requiredInstanceCaps.filter((cap) => !instanceCaps!.has(cap));
    if (missingInstanceCapabilities.length > 0) {
      return {
        verdict: "enterprise-blocked-instance-upgrade-required",
        allowed: false,
        missingClientCapabilities: [],
        missingInstanceCapabilities,
        effectiveCapabilities: [],
        errorCode: "enterprise_instance_capability_missing",
        recommendedClientVersion: hub.recommendedClientVersion ?? null,
      };
    }

    if (hub.minimumInstanceVersion) {
      const parsedInstance = parseOutcomeGoVersion(employeeInstance.version);
      const minInstance = parseOutcomeGoVersion(hub.minimumInstanceVersion);
      if (!parsedInstance || !minInstance || compareParsedVersions(parsedInstance, minInstance) < 0) {
        return {
          verdict: "enterprise-blocked-instance-upgrade-required",
          allowed: false,
          missingClientCapabilities: [],
          missingInstanceCapabilities: [],
          effectiveCapabilities: [],
          errorCode: "enterprise_instance_upgrade_required",
          recommendedClientVersion: hub.recommendedClientVersion ?? null,
        };
      }
    }
  }

  const hubAdvertised =
    hub.optionalCapabilities !== undefined
      ? new Set([
          ...requiredClientCaps,
          ...requiredInstanceCaps,
          ...hub.optionalCapabilities,
        ])
      : null;

  const effectiveCapabilities = uniqueStrings(
    client.capabilities.filter((cap) => {
      if (instanceCaps && !instanceCaps.has(cap) && !requiredClientCaps.includes(cap)) {
        return false;
      }
      if (hubAdvertised && !hubAdvertised.has(cap)) {
        return false;
      }
      return true;
    })
  );

  const degraded =
    (hubAdvertised !== null &&
      client.capabilities.some((cap) => !hubAdvertised.has(cap))) ||
    (hub.optionalCapabilities !== undefined &&
      hub.optionalCapabilities.some(
        (cap) => !clientCaps.has(cap) || (instanceCaps !== null && !instanceCaps.has(cap))
      ));

  const recommended = hub.recommendedClientVersion
    ? parseOutcomeGoVersion(hub.recommendedClientVersion)
    : null;
  if (recommended && compareParsedVersions(parsedClient, recommended) < 0) {
    return {
      verdict: "update-recommended",
      allowed: true,
      missingClientCapabilities: [],
      missingInstanceCapabilities: [],
      effectiveCapabilities,
      errorCode: null,
      recommendedClientVersion: recommended.normalized,
    };
  }

  return {
    verdict: degraded ? "compatible-degraded" : "compatible",
    allowed: true,
    missingClientCapabilities: [],
    missingInstanceCapabilities: [],
    effectiveCapabilities,
    errorCode: null,
    recommendedClientVersion: recommended?.normalized ?? null,
  };
};
