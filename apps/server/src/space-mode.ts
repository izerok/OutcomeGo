import {
  MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES,
  MANDATORY_ENTERPRISE_INSTANCE_CAPABILITIES,
  type AuthConfigResponse,
  type EnterpriseCapability,
  type EnterprisePolicyState,
  type ServerKind,
  type SpaceContextView,
  type SpaceKind,
} from "@outcomego/contracts";

export type LocalServerKind = Extract<ServerKind, "personal" | "enterprise_employee_instance">;

export const ENTERPRISE_EXECUTION_ENVIRONMENT_CAPABILITIES = [
  "multi_computer_routing",
  "multi_computer_routing_v1",
  "isolation_tier_enforcement",
  "isolation_tier_enforcement_v1",
  "reclaim_preservation_gate",
  "reclaim_preservation_gate_v1",
] as const;

export const getEnterpriseExecutionEnvironmentCapabilities = (
  env: NodeJS.ProcessEnv = process.env
): readonly string[] =>
  getServerSpaceConfig(env).spaceKind === "enterprise"
    ? ENTERPRISE_EXECUTION_ENVIRONMENT_CAPABILITIES
    : [];

export interface ServerSpaceConfig {
  serverKind: LocalServerKind;
  spaceKind: SpaceKind;
  enterpriseId: string | null;
  enterpriseName: string | null;
  hubUrl: string | null;
  instanceId: string | null;
  hubInstanceToken: string | null;
  enterpriseOwnerUserId: string | null;
  serverDisplayUrl: string;
  instanceCapabilities: readonly EnterpriseCapability[];
}

const trimOptional = (value: string | undefined): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const normalizeUrl = (value: string | undefined): string | null => {
  const trimmed = trimOptional(value);
  return trimmed ? trimmed.replace(/\/+$/, "") : null;
};

/**
 * Parses read-only space configuration from environment variables.
 * Defaults to `"personal"` so standalone personal deployments remain zero-config and unchanged.
 */
export const getServerSpaceConfig = (
  env: NodeJS.ProcessEnv = process.env
): ServerSpaceConfig => {
  const rawKind = trimOptional(env.OUTCOMEGO_SERVER_KIND);
  const serverKind: LocalServerKind =
    rawKind === "enterprise_employee_instance" ? "enterprise_employee_instance" : "personal";
  const spaceKind: SpaceKind = serverKind === "enterprise_employee_instance" ? "enterprise" : "personal";

  const enterpriseId = spaceKind === "enterprise" ? trimOptional(env.OUTCOMEGO_ENTERPRISE_ID) : null;
  const enterpriseName =
    spaceKind === "enterprise" ? trimOptional(env.OUTCOMEGO_ENTERPRISE_NAME) : null;
  const hubUrl = spaceKind === "enterprise" ? normalizeUrl(env.OUTCOMEGO_HUB_URL) : null;
  const instanceId = spaceKind === "enterprise" ? trimOptional(env.OUTCOMEGO_INSTANCE_ID) : null;
  const hubInstanceToken =
    spaceKind === "enterprise" ? trimOptional(env.OUTCOMEGO_HUB_INSTANCE_TOKEN) : null;
  const enterpriseOwnerUserId =
    spaceKind === "enterprise" ? trimOptional(env.OUTCOMEGO_ENTERPRISE_OWNER_USER_ID) : null;

  const publicUrl = normalizeUrl(env.OUTCOMEGO_PUBLIC_URL);
  const fallbackLocalUrl = `http://127.0.0.1:${trimOptional(env.OUTCOMEGO_PORT) ?? "8787"}`;
  const serverDisplayUrl = publicUrl ?? hubUrl ?? fallbackLocalUrl;

  const instanceCapabilities: readonly EnterpriseCapability[] =
    spaceKind === "enterprise" ? MANDATORY_ENTERPRISE_INSTANCE_CAPABILITIES : [];

  return {
    serverKind,
    spaceKind,
    enterpriseId,
    enterpriseName,
    hubUrl,
    instanceId,
    hubInstanceToken,
    enterpriseOwnerUserId,
    serverDisplayUrl,
    instanceCapabilities,
  };
};

export interface BuildSpaceContextOptions {
  env?: NodeJS.ProcessEnv;
  serverDisplayUrl?: string;
  userDisplayName?: string;
  policyState?: EnterprisePolicyState;
  grantedCapabilities?: EnterpriseCapability[];
}

/** Builds the `SpaceContextView` attached to `/api/v0/client-bootstrap`. */
export const buildSpaceContextView = (
  options: BuildSpaceContextOptions = {}
): SpaceContextView => {
  const config = getServerSpaceConfig(options.env);
  const defaultPolicyState: EnterprisePolicyState =
    config.spaceKind === "enterprise"
      ? config.hubUrl && config.enterpriseId
        ? "active"
        : "paused_unverified"
      : "active";

  const context: SpaceContextView = {
    spaceKind: config.spaceKind,
    serverDisplayUrl: options.serverDisplayUrl?.trim() || config.serverDisplayUrl,
    userDisplayName:
      options.userDisplayName?.trim() ||
      (config.spaceKind === "enterprise" ? config.enterpriseOwnerUserId ?? "Enterprise Member" : "Owner"),
    policyState: options.policyState ?? defaultPolicyState,
    grantedCapabilities: options.grantedCapabilities
      ? [...options.grantedCapabilities]
      : [...config.instanceCapabilities],
  };

  if (config.spaceKind === "enterprise") {
    if (config.enterpriseId) context.enterpriseId = config.enterpriseId;
    if (config.enterpriseName) context.enterpriseName = config.enterpriseName;
  }

  return context;
};

/**
 * Resolves effective server auth mode: enterprise instances always enforce `"required"`,
 * while personal instances honor the configured `OUTCOMEGO_AUTH_MODE`.
 */
export const resolveEffectiveAuthMode = (
  configuredMode: "required" | "disabled",
  env: NodeJS.ProcessEnv = process.env
): "required" | "disabled" =>
  getServerSpaceConfig(env).spaceKind === "enterprise" ? "required" : configuredMode;

/** Builds the `/api/auth/config` declaration with space and compatibility metadata. */
export const buildAuthConfigResponse = (
  mode: "required" | "disabled",
  env: NodeJS.ProcessEnv = process.env
): AuthConfigResponse => {
  const config = getServerSpaceConfig(env);
  if (config.spaceKind === "personal") {
    return {
      mode,
      serverKind: "personal",
      space: {
        spaceKind: "personal",
      },
    };
  }

  const policyState: EnterprisePolicyState =
    config.hubUrl && config.enterpriseId ? "active" : "paused_unverified";

  return {
    mode: "required",
    serverKind: "enterprise_employee_instance",
    space: {
      spaceKind: "enterprise",
      enterpriseId: config.enterpriseId,
      enterpriseName: config.enterpriseName,
    },
    compatibility: {
      mandatoryClientCapabilities: [...MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES],
      mandatoryInstanceCapabilities: [...MANDATORY_ENTERPRISE_INSTANCE_CAPABILITIES],
      policyState,
    },
  };
};
