import { timingSafeEqual } from "node:crypto";
import { ApiError, MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES } from "@outcomego/contracts";
import { getServerSpaceConfig } from "./space-mode";

const tokenMatches = (expected: string, supplied: string): boolean => {
  const expectedBytes = Buffer.from(expected);
  const suppliedBytes = Buffer.from(supplied);
  return (
    expectedBytes.length === suppliedBytes.length && timingSafeEqual(expectedBytes, suppliedBytes)
  );
};

export const isLoopbackAddress = (address: string | null | undefined): boolean =>
  address === "::1" ||
  address === "0:0:0:0:0:0:0:1" ||
  address?.startsWith("127.") === true ||
  address?.startsWith("::ffff:127.") === true;

export const isLoopbackHostname = (hostname: string): boolean =>
  hostname === "localhost" || hostname === "::1" || hostname.startsWith("127.");

export const isTrustedLocalApiClient = (
  address: string | null | undefined,
  hostname: string,
  trustLoopback: boolean
): boolean => trustLoopback && (isLoopbackAddress(address) || isLoopbackHostname(hostname));

export const authorizedApi = (
  request: Request,
  expectedToken: string | null,
  clientAddress: string | null | undefined,
  trustLoopback: boolean
): boolean => {
  if (!expectedToken) return true;
  if (trustLoopback && isLoopbackAddress(clientAddress)) return true;
  const supplied = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  return tokenMatches(expectedToken, supplied);
};

/**
 * Enforces fail-closed mandatory enterprise client capability gating in enterprise mode.
 * Personal mode is completely untouched.
 */
export const assertEnterpriseClientCapabilities = (
  request: Request,
  env: NodeJS.ProcessEnv = process.env
): void => {
  const space = getServerSpaceConfig(env);
  if (space.spaceKind !== "enterprise") return;
  const header = request.headers.get("x-outcomego-client-capabilities");
  const declared = new Set(
    (header ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean)
  );
  const missingCapabilities = MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES.filter(
    (capability) => !declared.has(capability)
  );
  if (header === null || missingCapabilities.length > 0) {
    throw new ApiError(
      426,
      "enterprise_capability_missing",
      `Client upgrade required: missing mandatory enterprise capabilities (${missingCapabilities.join(", ")})`,
      { missingCapabilities: [...missingCapabilities] }
    );
  }
};
