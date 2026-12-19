import { existsSync, readFileSync } from "node:fs";
import { parseEnvironment, type InstallationPaths } from "./config";
import { CliError } from "./errors";
import { cliTranslate } from "./localization";

export type CliSpaceMode = "personal" | "enterprise";

export type CliEnvInput =
  | ReadonlyMap<string, string>
  | NodeJS.ProcessEnv
  | Record<string, string | undefined>;

export const ENTERPRISE_MODEL_MANAGED_ERROR_CODE = "enterprise_model_managed_by_hub" as const;

export class EnterpriseGuardError extends CliError {
  readonly code = ENTERPRISE_MODEL_MANAGED_ERROR_CODE;

  constructor(message: string) {
    super(message, 2);
    this.name = "EnterpriseGuardError";
  }
}

const readEnvValue = (env: CliEnvInput | null | undefined, key: string): string => {
  if (!env) return "";
  const raw = env instanceof Map ? env.get(key) : (env as Record<string, string | undefined>)[key];
  return typeof raw === "string" ? raw.trim() : "";
};

/**
 * Detect whether a given environment declares a Hub-managed enterprise employee instance.
 *
 * Enterprise signals (017.1 / 017.2):
 * - OUTCOMEGO_SERVER_KIND=enterprise_employee_instance
 * - OUTCOMEGO_SPACE_MODE=enterprise
 * - non-empty OUTCOMEGO_HUB_URL
 */
export const detectCliSpaceMode = (env: CliEnvInput = process.env): CliSpaceMode => {
  const serverKind = readEnvValue(env, "OUTCOMEGO_SERVER_KIND").toLowerCase();
  if (serverKind === "enterprise_employee_instance") return "enterprise";

  const spaceMode = readEnvValue(env, "OUTCOMEGO_SPACE_MODE").toLowerCase();
  if (spaceMode === "enterprise") return "enterprise";

  const hubUrl = readEnvValue(env, "OUTCOMEGO_HUB_URL");
  if (hubUrl.length > 0) return "enterprise";

  return "personal";
};

/**
 * Read the target installation `.env` file when present.
 */
export const readInstallationEnvironment = (
  paths?: InstallationPaths
): ReadonlyMap<string, string> | null => {
  if (!paths || !existsSync(paths.environment)) return null;
  try {
    return parseEnvironment(readFileSync(paths.environment, "utf8"));
  } catch {
    return null;
  }
};

/**
 * Fail-closed space mode detection across both the process environment and the target
 * installation's `.env` file. If either declares an enterprise employee instance, the
 * result is always `"enterprise"`.
 */
export const detectInstallationSpaceMode = (
  paths?: InstallationPaths,
  processEnv: CliEnvInput = process.env
): CliSpaceMode => {
  if (detectCliSpaceMode(processEnv) === "enterprise") return "enterprise";
  const fileEnv = readInstallationEnvironment(paths);
  if (fileEnv && detectCliSpaceMode(fileEnv) === "enterprise") return "enterprise";
  return "personal";
};

export const isEnterpriseSpace = (env: CliEnvInput = process.env): boolean =>
  detectCliSpaceMode(env) === "enterprise";

export const enterpriseModelManagedError = (action?: string): EnterpriseGuardError => {
  const normalizedAction = action?.trim();
  const message = normalizedAction
    ? cliTranslate(
        "enterprise_model_managed_by_hub: Enterprise workspace models are managed centrally by OutcomeGo Hub. CLI cannot add, modify, select models, or import host login credentials ({action}). Use outcomego model usage to view your personal read-only token usage.",
        { action: normalizedAction }
      )
    : cliTranslate(
        "enterprise_model_managed_by_hub: Enterprise workspace models are managed centrally by OutcomeGo Hub. CLI cannot add, modify, select models, or import host login credentials. Use outcomego model usage to view your personal read-only token usage."
      );
  return new EnterpriseGuardError(message);
};

/**
 * Guard model/provider mutation and host credential import commands against running
 * in an enterprise employee instance.
 */
export const assertPersonalSpaceForModelMutation = (
  env: CliEnvInput,
  action?: string
): void => {
  if (detectCliSpaceMode(env) === "enterprise") {
    throw enterpriseModelManagedError(action);
  }
};

/**
 * Guard installation-targeted model/provider/host-login operations against running in
 * an enterprise employee instance (checking both process env and installation `.env`).
 */
export const assertPersonalInstallationForModelMutation = (
  paths: InstallationPaths,
  action?: string,
  processEnv: CliEnvInput = process.env
): void => {
  if (detectInstallationSpaceMode(paths, processEnv) === "enterprise") {
    throw enterpriseModelManagedError(action);
  }
};

export const spaceModeLabel = (mode: CliSpaceMode): string =>
  mode === "enterprise"
    ? cliTranslate("Enterprise employee instance")
    : cliTranslate("Personal standalone server");
