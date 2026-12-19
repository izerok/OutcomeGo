import type { SystemVersionView } from "@outcomego/contracts";
import {
  defaultOutcomeGoCompatibilityWindow,
  isOutcomeGoVersion,
  OUTCOMEGO_API_PROTOCOL_VERSION,
} from "@outcomego/contracts/version-compatibility";
import {
  ENTERPRISE_EXECUTION_ENVIRONMENT_CAPABILITIES,
  getServerSpaceConfig,
} from "./space-mode";

export { OUTCOMEGO_API_PROTOCOL_VERSION };
const FALLBACK_RELEASE_VERSION = "0.0.0";

const releaseVersionFrom = (environment: NodeJS.ProcessEnv): string => {
  const candidate = environment.OUTCOMEGO_VERSION?.trim();
  return candidate && isOutcomeGoVersion(candidate) ? candidate : FALLBACK_RELEASE_VERSION;
};

export const systemVersion = (environment: NodeJS.ProcessEnv = process.env): SystemVersionView => {
  const releaseVersion = releaseVersionFrom(environment);
  const compatibilityWindow = defaultOutcomeGoCompatibilityWindow(releaseVersion) ?? {
    minimum: releaseVersion,
    maximumExclusive: releaseVersion,
  };
  const minimumClientVersion = environment.OUTCOMEGO_MIN_CLIENT_VERSION?.trim();
  const maximumClientVersionExclusive = environment.OUTCOMEGO_MAX_CLIENT_VERSION_EXCLUSIVE?.trim();
  const recommendedClientVersion = environment.OUTCOMEGO_RECOMMENDED_CLIENT_VERSION?.trim();
  const updateChannel = environment.OUTCOMEGO_UPDATE_CHANNEL === "beta" ? "beta" : "stable";
  const space = getServerSpaceConfig(environment);
  return {
    releaseVersion,
    apiProtocolVersion: OUTCOMEGO_API_PROTOCOL_VERSION,
    minimumClientVersion:
      minimumClientVersion && isOutcomeGoVersion(minimumClientVersion)
        ? minimumClientVersion
        : compatibilityWindow.minimum,
    maximumClientVersionExclusive:
      maximumClientVersionExclusive && isOutcomeGoVersion(maximumClientVersionExclusive)
        ? maximumClientVersionExclusive
        : compatibilityWindow.maximumExclusive,
    recommendedClientVersion:
      recommendedClientVersion && isOutcomeGoVersion(recommendedClientVersion)
        ? recommendedClientVersion
        : releaseVersion,
    updateChannel,
    serverKind: space.serverKind,
    instanceCapabilities: [...space.instanceCapabilities],
  };
};

export const ENTERPRISE_HANDOVER_ENDPOINT_CAPABILITIES = [
  "enterprise_bot_handover",
  "enterprise_bot_handover_v1",
] as const;

export { ENTERPRISE_EXECUTION_ENVIRONMENT_CAPABILITIES };

export interface SystemVersionEndpointPayload extends Omit<SystemVersionView, "instanceCapabilities"> {
  instanceCapabilities: string[];
}

/**
 * Payload returned by `GET /api/system/version`. Incrementally advertises
 * handover and 017.5 multi-computer execution environment capabilities for enterprise employee
 * instances while preserving `systemVersion()` compatibility and empty capabilities in personal mode.
 */
export const systemVersionEndpointPayload = (
  environment: NodeJS.ProcessEnv = process.env,
  updateChannelOverride?: "stable" | "beta"
): SystemVersionEndpointPayload => {
  const base = systemVersion(environment);
  const instanceCapabilities: string[] =
    base.serverKind === "enterprise_employee_instance"
      ? [
          ...new Set([
            ...(base.instanceCapabilities ?? []),
            ...ENTERPRISE_HANDOVER_ENDPOINT_CAPABILITIES,
            ...ENTERPRISE_EXECUTION_ENVIRONMENT_CAPABILITIES,
          ]),
        ]
      : [...(base.instanceCapabilities ?? [])];
  return {
    ...base,
    instanceCapabilities,
    ...(updateChannelOverride ? { updateChannel: updateChannelOverride } : {}),
  };
};
