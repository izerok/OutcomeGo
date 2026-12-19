import {
  ENTERPRISE_POLICY_STATES,
  evaluateEnterpriseCompatibility,
  isEnterpriseCapability,
  isServerKind,
  isSpaceKind,
  normalizeEnterpriseErrorCode,
  type AuthConfigResponse,
  type EnterpriseCapability,
  type EnterpriseClientCompatibilitySubject,
  type EnterpriseCompatibilityRequirement,
  type EnterpriseCompatibilityResult,
  type EnterpriseErrorCode,
  type EnterpriseInstanceCompatibilitySubject,
  type EnterprisePolicyState,
  type ServerKind,
  type SpaceContextView,
  type SpaceDescriptor,
  type SpaceKind,
} from "@outcomego/contracts/space-access";
import {
  buildOutcomeGoClientHeaders,
  createJsonTransport,
  normalizeBaseUrl,
  OUTCOMEGO_CLIENT_HEADERS,
  OutcomeGoClientError,
  type OutcomeGoClientMetadata,
  type OutcomeGoFetch,
  type OutcomeGoSpaceIntent,
} from "./http";

export type OutcomeGoAuthMode = "required" | "disabled";
export type OutcomeGoAuthStatus =
  | "checking"
  | "authenticated"
  | "signed-out"
  | "enterprise_paused_offline"
  | "revoked"
  | "capability_blocked";
export type OutcomeGoAuthConnection = "unknown" | "online" | "offline";

export interface OutcomeGoAuthUser {
  id: string;
  name: string;
  email: string;
  username: string | null;
  image: string | null;
}

export interface OutcomeGoAuthSnapshot {
  status: OutcomeGoAuthStatus;
  mode: OutcomeGoAuthMode;
  connection: OutcomeGoAuthConnection;
  error: string | null;
  user: OutcomeGoAuthUser | null;
  spaceKind?: SpaceKind;
  spaceContext?: SpaceContextView | null;
  policyState?: EnterprisePolicyState | null;
  errorCode?: EnterpriseErrorCode | null;
  missingCapabilities?: string[];
}

export interface OutcomeGoAuthSession {
  session: unknown;
  user: OutcomeGoAuthUser;
  spaceContext?: SpaceContextView | null;
  policyState?: EnterprisePolicyState | null;
}

export interface OutcomeGoSignInResult {
  token: string;
  user: OutcomeGoAuthUser | null;
  spaceContext?: SpaceContextView | null;
  policyState?: EnterprisePolicyState | null;
}

export interface OutcomeGoAuthConfig {
  mode: OutcomeGoAuthMode;
  /**
   * The server has no owner account yet and accepts first-boot setup with
   * the one-time code shown on its console. Older servers omit the field,
   * which reads as false.
   */
  setupRequired: boolean;
}

export interface ParsedEnterpriseError {
  rawCode: string | null;
  code: EnterpriseErrorCode | null;
  message: string | null;
  missingCapabilities: string[];
  hubErrorCode: string | null;
  actionHint: string | null;
  traceId: string | null;
}

export interface DiscoveredServerConfig extends AuthConfigResponse {
  baseUrl: string;
  rawServerKind?: ServerKind;
  resolvedServerKind: ServerKind;
  legacyServer: boolean;
}

export interface DiscoverServerConfigOptions {
  fetch?: OutcomeGoFetch;
  timeoutMs?: number;
  clientMetadata?: OutcomeGoClientMetadata | (() => OutcomeGoClientMetadata | null | undefined);
  intent?: OutcomeGoSpaceIntent;
  redirect?: RequestRedirect;
}

export interface ServerIntentValidationClientInfo extends EnterpriseClientCompatibilitySubject {
  employeeInstance?: EnterpriseInstanceCompatibilitySubject | null;
}

export type ServerIntentValidationResult =
  | {
      ok: true;
      spaceKind: SpaceKind;
      serverKind: "personal" | "enterprise_hub";
      mode: OutcomeGoAuthMode;
      space: SpaceDescriptor | null;
      compatibility: EnterpriseCompatibilityRequirement | null;
      compatibilityResult: EnterpriseCompatibilityResult | null;
      legacyServer: boolean;
    }
  | {
      ok: false;
      code: EnterpriseErrorCode;
      message: string;
      actionHint?: string;
      serverKind?: ServerKind | null;
      missingCapabilities?: string[];
      compatibilityResult?: EnterpriseCompatibilityResult | null;
    };

const CAPABILITY_BLOCK_ERROR_CODES: ReadonlySet<EnterpriseErrorCode> = new Set([
  "enterprise_capability_missing",
  "enterprise_client_upgrade_required",
  "enterprise_instance_capability_missing",
  "enterprise_instance_upgrade_required",
]);

const REVOCATION_ERROR_CODES: ReadonlySet<EnterpriseErrorCode> = new Set([
  "enterprise_session_revoked",
  "enterprise_member_blocked",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const isPolicyState = (value: unknown): value is EnterprisePolicyState =>
  typeof value === "string" && (ENTERPRISE_POLICY_STATES as readonly string[]).includes(value);

const extractStringArray = (value: unknown): string[] => {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim()))];
};

const extractMissingCapabilities = (details: unknown): string[] => {
  if (!isRecord(details)) return [];
  return extractStringArray(details.missingCapabilities);
};

export const parseEnterpriseErrorEnvelope = (body: unknown): ParsedEnterpriseError => {
  if (!isRecord(body)) {
    return {
      rawCode: null,
      code: null,
      message: null,
      missingCapabilities: [],
      hubErrorCode: null,
      actionHint: null,
      traceId: null,
    };
  }
  const nested = isRecord(body.error) ? body.error : null;
  const details = isRecord(nested?.details)
    ? nested.details
    : isRecord(body.details)
      ? body.details
      : null;

  const rawCode =
    (typeof nested?.code === "string" && nested.code.trim()) ||
    (typeof body.code === "string" && body.code.trim()) ||
    null;
  const hubErrorCode =
    (typeof details?.hubErrorCode === "string" && details.hubErrorCode.trim()) ||
    (rawCode && rawCode === rawCode.toUpperCase() ? rawCode : null);
  const code =
    normalizeEnterpriseErrorCode(rawCode) ?? normalizeEnterpriseErrorCode(hubErrorCode);
  const message =
    (typeof nested?.message === "string" && nested.message.trim()) ||
    (typeof body.message === "string" && body.message.trim()) ||
    null;
  const missingCapabilities = extractStringArray(
    details?.missingCapabilities ?? nested?.missingCapabilities ?? body.missingCapabilities
  );
  const actionHint =
    typeof details?.actionHint === "string" && details.actionHint.trim()
      ? details.actionHint.trim()
      : null;
  const traceId =
    typeof details?.traceId === "string" && details.traceId.trim() ? details.traceId.trim() : null;

  return {
    rawCode,
    code,
    message,
    missingCapabilities,
    hubErrorCode,
    actionHint,
    traceId,
  };
};

export const parseSpaceContext = (value: unknown): SpaceContextView | null => {
  if (!isRecord(value) || !isSpaceKind(value.spaceKind)) return null;
  const serverDisplayUrl =
    typeof value.serverDisplayUrl === "string" ? value.serverDisplayUrl.trim() : "";
  const userDisplayName =
    typeof value.userDisplayName === "string" ? value.userDisplayName.trim() : "";
  const policyState = isPolicyState(value.policyState) ? value.policyState : "active";
  const grantedCapabilities = Array.isArray(value.grantedCapabilities)
    ? value.grantedCapabilities.filter((cap): cap is EnterpriseCapability =>
        isEnterpriseCapability(cap)
      )
    : [];
  const enterpriseId =
    typeof value.enterpriseId === "string" && value.enterpriseId.trim()
      ? value.enterpriseId.trim()
      : undefined;
  const enterpriseName =
    typeof value.enterpriseName === "string" && value.enterpriseName.trim()
      ? value.enterpriseName.trim()
      : undefined;
  return {
    spaceKind: value.spaceKind,
    ...(enterpriseId ? { enterpriseId } : {}),
    ...(enterpriseName ? { enterpriseName } : {}),
    serverDisplayUrl,
    userDisplayName,
    policyState,
    grantedCapabilities,
  };
};

const parseSpaceDescriptor = (value: unknown): SpaceDescriptor | null | "invalid" => {
  if (value === undefined || value === null) return null;
  if (!isRecord(value) || !isSpaceKind(value.spaceKind)) return "invalid";
  let enterpriseId: string | null = null;
  if (value.enterpriseId !== undefined && value.enterpriseId !== null) {
    if (typeof value.enterpriseId !== "string") return "invalid";
    enterpriseId = value.enterpriseId.trim() || null;
  }
  let enterpriseName: string | null = null;
  if (value.enterpriseName !== undefined && value.enterpriseName !== null) {
    if (typeof value.enterpriseName !== "string") return "invalid";
    enterpriseName = value.enterpriseName.trim() || null;
  }
  let authMethods: string[] | undefined;
  if (value.authMethods !== undefined) {
    if (!Array.isArray(value.authMethods) || !value.authMethods.every((m) => typeof m === "string")) {
      return "invalid";
    }
    authMethods = value.authMethods;
  }
  return {
    spaceKind: value.spaceKind,
    enterpriseId,
    enterpriseName,
    ...(authMethods ? { authMethods } : {}),
  };
};

const parseOptionalString = (value: unknown): string | null | "invalid" => {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return "invalid";
  return value.trim() || null;
};

const parseOptionalCapabilityList = (value: unknown): EnterpriseCapability[] | undefined | "invalid" => {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) return "invalid";
  return value.map((item) => item.trim()).filter(Boolean) as EnterpriseCapability[];
};

const parseCompatibilityRequirement = (
  value: unknown
): EnterpriseCompatibilityRequirement | null | "invalid" => {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) return "invalid";
  const mandatoryClientCapabilities = parseOptionalCapabilityList(value.mandatoryClientCapabilities);
  if (mandatoryClientCapabilities === "invalid" || mandatoryClientCapabilities === undefined) {
    return "invalid";
  }
  const mandatoryInstanceCapabilities = parseOptionalCapabilityList(
    value.mandatoryInstanceCapabilities
  );
  if (mandatoryInstanceCapabilities === "invalid") return "invalid";
  const optionalCapabilities = parseOptionalCapabilityList(value.optionalCapabilities);
  if (optionalCapabilities === "invalid") return "invalid";

  const minimumClientVersion = parseOptionalString(value.minimumClientVersion);
  const maximumClientVersionExclusive = parseOptionalString(value.maximumClientVersionExclusive);
  const recommendedClientVersion = parseOptionalString(value.recommendedClientVersion);
  const minimumInstanceVersion = parseOptionalString(value.minimumInstanceVersion);
  if (
    minimumClientVersion === "invalid" ||
    maximumClientVersionExclusive === "invalid" ||
    recommendedClientVersion === "invalid" ||
    minimumInstanceVersion === "invalid"
  ) {
    return "invalid";
  }

  let policyState: EnterprisePolicyState | undefined;
  if (value.policyState !== undefined && value.policyState !== null) {
    if (!isPolicyState(value.policyState)) return "invalid";
    policyState = value.policyState;
  }

  return {
    minimumClientVersion,
    maximumClientVersionExclusive,
    recommendedClientVersion,
    minimumInstanceVersion,
    mandatoryClientCapabilities,
    ...(mandatoryInstanceCapabilities ? { mandatoryInstanceCapabilities } : {}),
    ...(optionalCapabilities ? { optionalCapabilities } : {}),
    ...(policyState ? { policyState } : {}),
  };
};

export const parseAuthUser = (value: unknown): OutcomeGoAuthUser | null => {
  if (!isRecord(value)) return null;
  const id = typeof value.id === "string" ? value.id : "";
  const name = typeof value.name === "string" ? value.name.trim() : "";
  const email = typeof value.email === "string" ? value.email.trim() : "";
  const username = typeof value.username === "string" ? value.username.trim() : "";
  if (!id || (!name && !email && !username)) return null;
  return {
    id,
    name: name || username || email,
    email,
    username: username || null,
    image: typeof value.image === "string" && value.image.trim() ? value.image.trim() : null,
  };
};

const responseBody = async (response: Response): Promise<Record<string, unknown> | null> => {
  const value = (await response.json().catch(() => null)) as unknown;
  return isRecord(value) ? value : null;
};

const fallbackAuthErrorMessage = (status: number): string =>
  status === 401
    ? "The username or password is incorrect. Check your details and try again."
    : status === 403
      ? "This account cannot sign in to this server. Contact your server administrator."
      : status === 426
        ? "This OutcomeGo client must be upgraded before connecting to this enterprise space."
        : status === 429
          ? "Too many sign-in attempts. Wait a moment and try again."
          : status >= 500
            ? "The server could not complete sign-in. Please try again shortly."
            : "Could not sign in. Please try again.";

export const authResponseError = async (response: Response): Promise<string> => {
  const body = await responseBody(response);
  const parsed = parseEnterpriseErrorEnvelope(body);
  return parsed.message || fallbackAuthErrorMessage(response.status);
};

export interface OutcomeGoAuthClientOptions {
  baseUrl: string;
  fetch?: OutcomeGoFetch;
  /** Includes receiving and parsing the response body, not just connecting. */
  timeoutMs?: number;
  /** Optional common client metadata headers sent on auth requests. */
  clientMetadata?: OutcomeGoClientMetadata | (() => OutcomeGoClientMetadata | null | undefined);
}

const invalidOutcomeGoServer = (status: number): OutcomeGoClientError =>
  new OutcomeGoClientError(
    "This endpoint is reachable, but it is not a compatible OutcomeGo server.",
    "invalid_server",
    status
  );

const unavailableOutcomeGoServer = (status: number): OutcomeGoClientError =>
  new OutcomeGoClientError("The OutcomeGo server is temporarily unavailable.", "offline", status);

const interruptedOutcomeGoServer = (status: number): OutcomeGoClientError =>
  new OutcomeGoClientError(
    "The connection dropped while checking this server. Try again.",
    "offline",
    status
  );

const hostedSpaceUnknownError = (status = 0, causeMessage?: string): OutcomeGoClientError =>
  new OutcomeGoClientError(
    causeMessage ??
      "Unable to confirm whether this hosted web endpoint is a personal or enterprise space. Check the address and service status.",
    "hosted_space_unknown",
    status,
    { actionHint: "check_server_status" }
  );

/**
 * Reads a JSON object body. Unlike responseBody, a body that can't be read (the connection
 * dropped partway through the answer) throws, so it isn't mistaken for a body without
 * OutcomeGo's fields.
 */
const readResponseBody = async (response: Response): Promise<Record<string, unknown> | null> => {
  const text = await response.text();
  try {
    const value = JSON.parse(text) as unknown;
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
};

const runWithDeadline = async <T>(
  timeoutMs: number | undefined,
  operation: (signal: AbortSignal) => Promise<T>
): Promise<T> => {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new OutcomeGoClientError(
          "The server took too long to respond. Please try again.",
          "timeout"
        )
      );
      controller.abort();
    }, timeoutMs ?? 15_000);
  });
  try {
    return await Promise.race([operation(controller.signal), deadline]);
  } finally {
    clearTimeout(timer!);
  }
};

/**
 * Probes `GET /api/auth/config` and parses the space/compatibility metadata.
 * In hosted web mode (`intent: "auto"`), any probe failure or incomplete/malformed
 * response fails closed with `hosted_space_unknown` instead of guessing.
 */
export const discoverServerConfig = async (
  baseUrl: string,
  options: DiscoverServerConfigOptions = {}
): Promise<DiscoveredServerConfig> => {
  const isHostedAuto = options.intent === "auto";
  const transport = createJsonTransport({
    baseUrl,
    fetch: options.fetch,
    clientMetadata: options.clientMetadata,
  });

  const extraHeaders: Record<string, string> = {};
  if (options.intent) {
    extraHeaders[OUTCOMEGO_CLIENT_HEADERS.spaceIntent] = options.intent;
  }

  try {
    return await runWithDeadline(options.timeoutMs, async (signal) => {
      const response = await transport.open("/api/auth/config", {
        signal,
        headers: extraHeaders,
        ...(options.redirect ? { redirect: options.redirect } : {}),
      });

      if (!response.ok) {
        if (isHostedAuto) {
          throw hostedSpaceUnknownError(response.status);
        }
        if (response.status >= 500) {
          throw unavailableOutcomeGoServer(response.status);
        }
        const errBody = await responseBody(response);
        const parsedErr = parseEnterpriseErrorEnvelope(errBody);
        if (parsedErr.code) {
          throw new OutcomeGoClientError(
            parsedErr.message ?? fallbackAuthErrorMessage(response.status),
            parsedErr.code,
            response.status,
            {
              ...(parsedErr.hubErrorCode ? { hubErrorCode: parsedErr.hubErrorCode } : {}),
              ...(parsedErr.actionHint ? { actionHint: parsedErr.actionHint } : {}),
              ...(parsedErr.missingCapabilities.length > 0
                ? { missingCapabilities: parsedErr.missingCapabilities }
                : {}),
              ...(parsedErr.traceId ? { traceId: parsedErr.traceId } : {}),
            }
          );
        }
        throw invalidOutcomeGoServer(response.status);
      }

      let body: Record<string, unknown> | null;
      try {
        body = await readResponseBody(response);
      } catch (cause) {
        if (signal.aborted) throw cause;
        if (isHostedAuto) throw hostedSpaceUnknownError(response.status);
        throw interruptedOutcomeGoServer(response.status);
      }

      if (!body || (body.mode !== "required" && body.mode !== "disabled")) {
        if (isHostedAuto) throw hostedSpaceUnknownError(response.status);
        throw invalidOutcomeGoServer(response.status);
      }

      let rawServerKind: ServerKind | undefined;
      if (body.serverKind !== undefined && body.serverKind !== null) {
        if (!isServerKind(body.serverKind)) {
          if (isHostedAuto) throw hostedSpaceUnknownError(response.status);
          throw invalidOutcomeGoServer(response.status);
        }
        rawServerKind = body.serverKind;
      }

      const space = parseSpaceDescriptor(body.space);
      if (space === "invalid") {
        if (isHostedAuto) throw hostedSpaceUnknownError(response.status);
        throw invalidOutcomeGoServer(response.status);
      }

      const compatibility = parseCompatibilityRequirement(body.compatibility);
      if (compatibility === "invalid") {
        if (isHostedAuto) throw hostedSpaceUnknownError(response.status);
        throw invalidOutcomeGoServer(response.status);
      }

      if (isHostedAuto) {
        // Hosted web must never guess when serverKind is missing or enterprise metadata is incomplete.
        if (!rawServerKind) {
          throw hostedSpaceUnknownError(response.status);
        }
        if (
          rawServerKind === "enterprise_hub" &&
          (body.mode !== "required" ||
            !space ||
            space.spaceKind !== "enterprise" ||
            !space.enterpriseId)
        ) {
          throw hostedSpaceUnknownError(response.status);
        }
        if (rawServerKind === "personal" && space && space.spaceKind !== "personal") {
          throw hostedSpaceUnknownError(response.status);
        }
      }

      return {
        baseUrl: transport.baseUrl,
        mode: body.mode,
        ...(rawServerKind !== undefined ? { serverKind: rawServerKind, rawServerKind } : {}),
        resolvedServerKind: rawServerKind ?? "personal",
        legacyServer: rawServerKind === undefined,
        setupRequired: body.setupRequired === true,
        space,
        compatibility,
      };
    });
  } catch (cause) {
    if (isHostedAuto) {
      if (cause instanceof OutcomeGoClientError && cause.code === "hosted_space_unknown") {
        throw cause;
      }
      throw hostedSpaceUnknownError(cause instanceof OutcomeGoClientError ? cause.status : 0);
    }
    throw cause;
  }
};

const compatibilityFailureMessage = (result: EnterpriseCompatibilityResult): string => {
  switch (result.errorCode) {
    case "enterprise_capability_missing":
      return `This OutcomeGo client is missing required enterprise capabilities: ${result.missingClientCapabilities.join(", ")}. Upgrade your client to connect.`;
    case "enterprise_client_upgrade_required":
      return "This OutcomeGo client version is below the minimum version required by this enterprise space. Upgrade your client to continue.";
    case "enterprise_instance_capability_missing":
      return `Your enterprise employee instance is missing required governance capabilities: ${result.missingInstanceCapabilities.join(", ")}. Contact your enterprise administrator.`;
    case "enterprise_instance_upgrade_required":
      return "Your enterprise employee instance must be upgraded before continuing. Contact your enterprise administrator.";
    default:
      return "Client or instance compatibility requirements for this enterprise space were not satisfied.";
  }
};

/**
 * Validates a discovered `/api/auth/config` payload against the user's connection intent
 * (`"personal"`, `"enterprise"`, or hosted-web `"auto"`) and optional three-party enterprise
 * compatibility subject.
 */
export const validateServerForIntent = (
  config: AuthConfigResponse | DiscoveredServerConfig | null | undefined,
  intent: OutcomeGoSpaceIntent,
  clientInfo?: ServerIntentValidationClientInfo
): ServerIntentValidationResult => {
  if (!config || !isRecord(config) || (config.mode !== "required" && config.mode !== "disabled")) {
    if (intent === "auto") {
      return {
        ok: false,
        code: "hosted_space_unknown",
        serverKind: null,
        message:
          "Unable to confirm whether this hosted web endpoint is a personal or enterprise space. Check the address and service status.",
        actionHint: "check_server_status",
      };
    }
    return {
      ok: false,
      code: "space_kind_mismatch",
      serverKind: null,
      message: "The server did not return a valid OutcomeGo authentication configuration.",
    };
  }

  const rawKindValue = (config as { rawServerKind?: unknown; serverKind?: unknown }).rawServerKind !== undefined
    ? (config as { rawServerKind?: unknown }).rawServerKind
    : config.serverKind;

  if (rawKindValue !== undefined && rawKindValue !== null && !isServerKind(rawKindValue)) {
    return {
      ok: false,
      code: intent === "auto" ? "hosted_space_unknown" : "space_kind_mismatch",
      serverKind: null,
      message:
        intent === "auto"
          ? "The hosted web endpoint returned an unrecognized server kind. Refusing to guess."
          : "The server returned an unrecognized server kind.",
      actionHint: "check_server_status",
    };
  }

  const rawServerKind = rawKindValue === null ? undefined : (rawKindValue as ServerKind | undefined);

  // Direct employee instance connections are always blocked in every mode.
  if (rawServerKind === "enterprise_employee_instance") {
    return {
      ok: false,
      code: "space_kind_mismatch",
      serverKind: "enterprise_employee_instance",
      message:
        "This address is an internal enterprise employee instance. Connect through your enterprise Hub address instead.",
      actionHint: "use_enterprise_hub",
    };
  }

  if (intent === "personal") {
    if (rawServerKind === "enterprise_hub") {
      return {
        ok: false,
        code: "space_kind_mismatch",
        serverKind: "enterprise_hub",
        message:
          "This address is an enterprise Hub. Check 'Connect to Enterprise' before continuing.",
        actionHint: "enable_enterprise_mode",
      };
    }
    const space = config.space ?? null;
    if (space && space.spaceKind !== "personal") {
      return {
        ok: false,
        code: "space_kind_mismatch",
        serverKind: rawServerKind ?? "personal",
        message: "The server's space descriptor does not match personal mode.",
      };
    }
    return {
      ok: true,
      spaceKind: "personal",
      serverKind: "personal",
      mode: config.mode,
      space: space ?? { spaceKind: "personal" },
      compatibility: null,
      compatibilityResult: null,
      legacyServer: rawServerKind === undefined,
    };
  }

  if (intent === "auto") {
    if (rawServerKind === undefined) {
      return {
        ok: false,
        code: "hosted_space_unknown",
        serverKind: null,
        message:
          "The hosted web endpoint did not declare a server kind. Refusing to guess between personal and enterprise spaces.",
        actionHint: "check_server_status",
      };
    }
    if (rawServerKind === "personal") {
      const space = config.space ?? null;
      if (space && space.spaceKind !== "personal") {
        return {
          ok: false,
          code: "hosted_space_unknown",
          serverKind: "personal",
          message: "The hosted web endpoint returned a conflicting space declaration.",
          actionHint: "check_server_status",
        };
      }
      return {
        ok: true,
        spaceKind: "personal",
        serverKind: "personal",
        mode: config.mode,
        space: space ?? { spaceKind: "personal" },
        compatibility: null,
        compatibilityResult: null,
        legacyServer: false,
      };
    }
    // rawServerKind === "enterprise_hub" under hosted auto mode:
    const space = config.space ?? null;
    if (
      config.mode !== "required" ||
      !space ||
      space.spaceKind !== "enterprise" ||
      !space.enterpriseId?.trim()
    ) {
      return {
        ok: false,
        code: "hosted_space_unknown",
        serverKind: "enterprise_hub",
        message: "The hosted enterprise endpoint returned an incomplete space declaration.",
        actionHint: "check_server_status",
      };
    }
  }

  // Enterprise path (both explicit `intent === "enterprise"` and hosted `"auto"` verified as `enterprise_hub`).
  if (rawServerKind !== "enterprise_hub") {
    return {
      ok: false,
      code: "space_kind_mismatch",
      serverKind: rawServerKind ?? "personal",
      message:
        "This address is a personal server. Verify the enterprise Hub address or uncheck 'Connect to Enterprise'.",
      actionHint: "disable_enterprise_mode_or_check_url",
    };
  }

  const space = config.space ?? null;
  if (
    config.mode !== "required" ||
    !space ||
    space.spaceKind !== "enterprise" ||
    !space.enterpriseId?.trim()
  ) {
    return {
      ok: false,
      code: "enterprise_policy_unverified",
      serverKind: "enterprise_hub",
      message: "Enterprise Hub did not return a valid enterprise space descriptor.",
      actionHint: "contact_enterprise_admin",
    };
  }

  const compatibility = config.compatibility ?? null;
  let compatibilityResult: EnterpriseCompatibilityResult | null = null;
  if (clientInfo) {
    compatibilityResult = evaluateEnterpriseCompatibility(
      clientInfo,
      clientInfo.employeeInstance ?? null,
      {
        minimumClientVersion: compatibility?.minimumClientVersion,
        maximumClientVersionExclusive: compatibility?.maximumClientVersionExclusive,
        recommendedClientVersion: compatibility?.recommendedClientVersion,
        minimumInstanceVersion: compatibility?.minimumInstanceVersion,
        mandatoryClientCapabilities: compatibility?.mandatoryClientCapabilities,
        mandatoryInstanceCapabilities: compatibility?.mandatoryInstanceCapabilities,
        optionalCapabilities: compatibility?.optionalCapabilities,
        policyState: compatibility?.policyState,
      }
    );
    if (!compatibilityResult.allowed) {
      const missingCapabilities =
        compatibilityResult.missingClientCapabilities.length > 0
          ? compatibilityResult.missingClientCapabilities
          : compatibilityResult.missingInstanceCapabilities;
      return {
        ok: false,
        code: compatibilityResult.errorCode ?? "enterprise_capability_missing",
        serverKind: "enterprise_hub",
        message: compatibilityFailureMessage(compatibilityResult),
        missingCapabilities,
        compatibilityResult,
      };
    }
  }

  return {
    ok: true,
    spaceKind: "enterprise",
    serverKind: "enterprise_hub",
    mode: "required",
    space,
    compatibility,
    compatibilityResult,
    legacyServer: false,
  };
};

/**
 * Platform-neutral authentication protocol. Persistence and lifecycle policy stay
 * in the desktop/mobile adapters so secrets never cross into an unsafe storage API.
 */
export const createOutcomeGoAuthClient = (options: OutcomeGoAuthClientOptions) => {
  const transport = createJsonTransport(options);

  // A silent server (or stalled response body) must not leave onboarding permanently busy.
  const withDeadline = <T>(operation: (signal: AbortSignal) => Promise<T>): Promise<T> =>
    runWithDeadline(options.timeoutMs, operation);

  const requestConfig = (strict: boolean): Promise<OutcomeGoAuthConfig> =>
    withDeadline(async (signal) => {
      const response = await transport.open("/api/auth/config", { signal });
      if (!response.ok) {
        if (strict) {
          throw response.status >= 500
            ? unavailableOutcomeGoServer(response.status)
            : invalidOutcomeGoServer(response.status);
        }
        return { mode: "required", setupRequired: false };
      }
      let body: Record<string, unknown> | null;
      try {
        body = await readResponseBody(response);
      } catch (cause) {
        // The deadline cut it off and has already answered.
        if (signal.aborted) throw cause;
        // A cut-off answer is a connection problem, not proof of a different server.
        if (strict) throw interruptedOutcomeGoServer(response.status);
        body = null;
      }
      if (body?.mode === "required" || body?.mode === "disabled") {
        return { mode: body.mode, setupRequired: body.setupRequired === true };
      }
      if (strict) throw invalidOutcomeGoServer(response.status);
      return { mode: "required", setupRequired: false };
    });

  const discoverMode = async (): Promise<OutcomeGoAuthMode> =>
    (await requestConfig(false)).mode;
  const validateServer = async (): Promise<OutcomeGoAuthMode> =>
    (await requestConfig(true)).mode;
  const validateServerConfig = (): Promise<OutcomeGoAuthConfig> => requestConfig(true);

  /**
   * Creates the owner account on a first-boot server using the one-time
   * setup code from its console. Create-only on the server: once an owner
   * exists this fails with code "setup_already_completed" (409). Sign in
   * afterwards with the new credentials.
   */
  const setupOwner = (
    username: string,
    password: string,
    setupToken: string
  ): Promise<{ username: string }> =>
    withDeadline(async (signal) => {
      const response = await transport.open("/api/auth/setup-owner", {
        method: "POST",
        signal,
        body: JSON.stringify({ username: username.trim(), password, setupToken }),
      });
      if (!response.ok) {
        const body = await responseBody(response);
        const nested = isRecord(body?.error) ? body.error : null;
        const code = typeof nested?.code === "string" ? nested.code : "setup_failed";
        const message =
          (typeof nested?.message === "string" && nested.message) ||
          "Could not create the owner account. Please try again.";
        throw new OutcomeGoClientError(message, code, response.status);
      }
      const body = await responseBody(response);
      return { username: typeof body?.username === "string" ? body.username : username.trim() };
    });

  const discoverConfig = (
    discoverOptions?: Omit<DiscoverServerConfigOptions, "fetch" | "timeoutMs" | "clientMetadata"> &
      Partial<Pick<DiscoverServerConfigOptions, "fetch" | "timeoutMs" | "clientMetadata">>
  ): Promise<DiscoveredServerConfig> =>
    discoverServerConfig(transport.baseUrl, {
      fetch: discoverOptions?.fetch ?? options.fetch,
      timeoutMs: discoverOptions?.timeoutMs ?? options.timeoutMs,
      clientMetadata: discoverOptions?.clientMetadata ?? options.clientMetadata,
      intent: discoverOptions?.intent,
      redirect: discoverOptions?.redirect,
    });

  const validateForIntent = async (
    intent: OutcomeGoSpaceIntent,
    clientInfo?: ServerIntentValidationClientInfo
  ): Promise<ServerIntentValidationResult> => {
    try {
      const config = await discoverConfig({ intent });
      return validateServerForIntent(config, intent, clientInfo);
    } catch (cause) {
      if (cause instanceof OutcomeGoClientError && cause.code === "hosted_space_unknown") {
        return {
          ok: false,
          code: "hosted_space_unknown",
          serverKind: null,
          message: cause.message,
          actionHint: "check_server_status",
        };
      }
      throw cause;
    }
  };

  const signIn = (username: string, password: string): Promise<OutcomeGoSignInResult> =>
    withDeadline(async (signal) => {
      const response = await transport.open("/api/auth/login", {
        method: "POST",
        signal,
        body: JSON.stringify({ username: username.trim(), password, rememberMe: true }),
      });
      if (!response.ok) {
        const body = await responseBody(response);
        const parsed = parseEnterpriseErrorEnvelope(body);
        const message = parsed.message || fallbackAuthErrorMessage(response.status);
        throw new OutcomeGoClientError(
          message,
          parsed.code ?? parsed.rawCode ?? "sign_in_failed",
          response.status,
          {
            ...(parsed.hubErrorCode ? { hubErrorCode: parsed.hubErrorCode } : {}),
            ...(parsed.actionHint ? { actionHint: parsed.actionHint } : {}),
            ...(parsed.missingCapabilities.length > 0
              ? { missingCapabilities: parsed.missingCapabilities }
              : {}),
            ...(parsed.traceId ? { traceId: parsed.traceId } : {}),
          }
        );
      }
      const token = response.headers.get("set-auth-token")?.trim() ?? "";
      if (!token) throw new Error("The server did not return an OutcomeGo session token");
      const body = await responseBody(response);
      const spaceContext = parseSpaceContext(body?.spaceContext);
      const explicitPolicyState = isPolicyState(body?.policyState) ? body.policyState : null;
      const policyState = explicitPolicyState ?? spaceContext?.policyState ?? null;
      const result: OutcomeGoSignInResult = {
        token,
        user: parseAuthUser(body?.user),
      };
      if (spaceContext !== null) result.spaceContext = spaceContext;
      if (policyState !== null) result.policyState = policyState;
      return result;
    });

  const getSession = (token: string): Promise<OutcomeGoAuthSession | null> =>
    withDeadline(async (signal) => {
      const response = await transport.open("/api/auth/get-session", {
        signal,
        headers: { authorization: `Bearer ${token}` },
      });
      // A proxy or server error (e.g. while OutcomeGo restarts for an update)
      // says nothing about the credential. Report it as unavailable so callers
      // can keep personal sessions offline or pause enterprise sessions fail-closed.
      if (response.status >= 500 || response.status === 408 || response.status === 429) {
        throw unavailableOutcomeGoServer(response.status);
      }
      if (!response.ok) {
        const body = await responseBody(response);
        const parsed = parseEnterpriseErrorEnvelope(body);
        if (
          response.status === 426 ||
          (parsed.code && CAPABILITY_BLOCK_ERROR_CODES.has(parsed.code))
        ) {
          throw new OutcomeGoClientError(
            parsed.message || fallbackAuthErrorMessage(426),
            parsed.code ?? "enterprise_capability_missing",
            response.status,
            {
              ...(parsed.hubErrorCode ? { hubErrorCode: parsed.hubErrorCode } : {}),
              ...(parsed.actionHint ? { actionHint: parsed.actionHint } : {}),
              missingCapabilities: parsed.missingCapabilities,
              ...(parsed.traceId ? { traceId: parsed.traceId } : {}),
            }
          );
        }
        if (parsed.code && REVOCATION_ERROR_CODES.has(parsed.code)) {
          throw new OutcomeGoClientError(
            parsed.message || fallbackAuthErrorMessage(response.status),
            parsed.code,
            response.status,
            {
              ...(parsed.hubErrorCode ? { hubErrorCode: parsed.hubErrorCode } : {}),
              ...(parsed.actionHint ? { actionHint: parsed.actionHint } : {}),
              ...(parsed.traceId ? { traceId: parsed.traceId } : {}),
            }
          );
        }
        return null;
      }
      const body = await responseBody(response);
      const user = parseAuthUser(body?.user);
      if (!body?.session || !user) return null;
      const spaceContext = parseSpaceContext(body.spaceContext);
      const explicitPolicyState = isPolicyState(body.policyState) ? body.policyState : null;
      const policyState = explicitPolicyState ?? spaceContext?.policyState ?? null;
      const result: OutcomeGoAuthSession = { session: body.session, user };
      if (spaceContext !== null) result.spaceContext = spaceContext;
      if (policyState !== null) result.policyState = policyState;
      return result;
    });

  const signOut = (token: string): Promise<void> =>
    withDeadline(async (signal) => {
      const response = await transport.open("/api/auth/sign-out", {
        method: "POST",
        signal,
        // Native fetch otherwise includes saved login cookies without an Origin,
        // which correctly fails the server's cookie-based CSRF protection.
        credentials: "omit",
        headers: { authorization: `Bearer ${token}` },
        // Better Auth requires JSON on POST even when the endpoint has no fields.
        body: "{}",
      });
      if (!response.ok)
        throw new OutcomeGoClientError(
          "The server could not complete sign-out. Please try again.",
          "sign_out_failed",
          response.status
        );
    });

  return {
    baseUrl: transport.baseUrl,
    discoverConfig,
    discoverMode,
    getSession,
    setupOwner,
    signIn,
    signOut,
    validateServer,
    validateServerConfig,
    validateServerForIntent: validateForIntent,
  };
};

export type OutcomeGoAuthClient = ReturnType<typeof createOutcomeGoAuthClient>;

export interface OutcomeGoAuthAssessment {
  status: Exclude<OutcomeGoAuthStatus, "checking">;
  mode: OutcomeGoAuthMode;
  connection: Exclude<OutcomeGoAuthConnection, "unknown">;
  user: OutcomeGoAuthUser | null;
  /** The server explicitly reported this mode, so a platform may cache it for offline starts. */
  observedMode: OutcomeGoAuthMode | null;
  /** Invalid and auth-disabled sessions must be removed from platform-secure storage. */
  clearCredentials: boolean;
  /** Space kind evaluated for this assessment. */
  spaceKind?: SpaceKind;
  /** Normalized enterprise error code when paused, revoked, or capability-blocked. */
  errorCode?: EnterpriseErrorCode | null;
  /** Human-readable reason when paused, revoked, or capability-blocked. */
  error?: string | null;
  /** Missing mandatory capabilities when `status === "capability_blocked"`. */
  missingCapabilities?: string[];
  /** Authoritative space context returned by the server/Hub when available. */
  spaceContext?: SpaceContextView | null;
  /** Current enterprise policy state when available. */
  policyState?: EnterprisePolicyState | null;
}

export interface AssessOutcomeGoAuthSessionOptions {
  client: OutcomeGoAuthClient;
  loadToken: () => Promise<string | null>;
  loadCachedMode?: () => Promise<OutcomeGoAuthMode | null>;
  isCurrent?: () => boolean;
  /** Defaults to `"personal"` to preserve existing personal offline tolerance. */
  spaceKind?: SpaceKind;
  /** Optional client version & capabilities for enterprise three-party compatibility gating. */
  clientInfo?: ServerIntentValidationClientInfo;
  /** Triggered when credentials must be cleared (e.g., enterprise revocation). */
  onClearCredentials?: () => Promise<void> | void;
}

export class AuthSessionSupersededError extends Error {
  constructor() {
    super("The OutcomeGo server changed while authentication was in progress.");
    this.name = "AuthSessionSupersededError";
  }
}

const isCapabilityBlockedError = (cause: unknown): cause is OutcomeGoClientError => {
  if (!(cause instanceof OutcomeGoClientError)) return false;
  if (cause.status === 426) return true;
  const normalized = normalizeEnterpriseErrorCode(cause.code);
  return normalized !== null && CAPABILITY_BLOCK_ERROR_CODES.has(normalized);
};

const isRevokedError = (cause: unknown): cause is OutcomeGoClientError => {
  if (!(cause instanceof OutcomeGoClientError)) return false;
  const normalized = normalizeEnterpriseErrorCode(cause.code);
  return normalized !== null && REVOCATION_ERROR_CODES.has(normalized);
};

const assessEnterpriseAuthSession = async ({
  client,
  loadToken,
  isCurrent,
  clientInfo,
  onClearCredentials,
}: Required<Pick<AssessOutcomeGoAuthSessionOptions, "client" | "loadToken" | "isCurrent">> &
  Pick<AssessOutcomeGoAuthSessionOptions, "clientInfo" | "onClearCredentials">): Promise<OutcomeGoAuthAssessment> => {
  const ensureCurrent = () => {
    if (!isCurrent()) throw new AuthSessionSupersededError();
  };

  const clearPartitionCredentials = async () => {
    await onClearCredentials?.();
    ensureCurrent();
  };

  let config: DiscoveredServerConfig | null = null;
  try {
    config = await client.discoverConfig({ intent: "enterprise" });
    ensureCurrent();
  } catch (cause) {
    if (cause instanceof AuthSessionSupersededError) throw cause;
    ensureCurrent();
    if (isCapabilityBlockedError(cause)) {
      const code = normalizeEnterpriseErrorCode(cause.code) ?? "enterprise_capability_missing";
      return {
        status: "capability_blocked",
        mode: "required",
        connection: "online",
        user: null,
        observedMode: null,
        clearCredentials: false,
        spaceKind: "enterprise",
        errorCode: code,
        error: cause.message,
        missingCapabilities: extractMissingCapabilities(cause.details),
      };
    }
    if (isRevokedError(cause)) {
      const code = normalizeEnterpriseErrorCode(cause.code) ?? "enterprise_session_revoked";
      await clearPartitionCredentials();
      return {
        status: "revoked",
        mode: "required",
        connection: "online",
        user: null,
        observedMode: null,
        clearCredentials: true,
        spaceKind: "enterprise",
        errorCode: code,
        error: cause.message,
        policyState: "revoked",
      };
    }

    const token = await loadToken();
    ensureCurrent();
    if (!token) {
      return {
        status: "signed-out",
        mode: "required",
        connection: "offline",
        user: null,
        observedMode: null,
        clearCredentials: false,
        spaceKind: "enterprise",
      };
    }
    // Fail-closed: enterprise sessions must never silently return `authenticated` while offline/5xx.
    return {
      status: "enterprise_paused_offline",
      mode: "required",
      connection: "offline",
      user: null,
      observedMode: null,
      clearCredentials: false,
      spaceKind: "enterprise",
      errorCode: "enterprise_policy_unverified",
      error:
        cause instanceof Error
          ? cause.message
          : "Enterprise Hub is unreachable; enterprise operations are paused.",
      policyState: "paused_unverified",
    };
  }

  const validation = validateServerForIntent(config, "enterprise", clientInfo);
  if (!validation.ok) {
    if (CAPABILITY_BLOCK_ERROR_CODES.has(validation.code)) {
      return {
        status: "capability_blocked",
        mode: "required",
        connection: "online",
        user: null,
        observedMode: config.mode,
        clearCredentials: false,
        spaceKind: "enterprise",
        errorCode: validation.code,
        error: validation.message,
        missingCapabilities: validation.missingCapabilities ?? [],
      };
    }
    return {
      status: "enterprise_paused_offline",
      mode: "required",
      connection: "online",
      user: null,
      observedMode: config.mode,
      clearCredentials: false,
      spaceKind: "enterprise",
      errorCode: validation.code,
      error: validation.message,
      policyState: "paused_unverified",
    };
  }

  const token = await loadToken();
  ensureCurrent();
  if (!token) {
    return {
      status: "signed-out",
      mode: "required",
      connection: "online",
      user: null,
      observedMode: "required",
      clearCredentials: false,
      spaceKind: "enterprise",
    };
  }

  try {
    const session = await client.getSession(token);
    ensureCurrent();
    if (!session) {
      await clearPartitionCredentials();
      return {
        status: "revoked",
        mode: "required",
        connection: "online",
        user: null,
        observedMode: "required",
        clearCredentials: true,
        spaceKind: "enterprise",
        errorCode: "enterprise_session_revoked",
        error: "Your enterprise session has expired or been revoked. Sign in again to continue.",
        policyState: "revoked",
      };
    }

    const effectivePolicyState: EnterprisePolicyState =
      session.policyState ??
      session.spaceContext?.policyState ??
      config.compatibility?.policyState ??
      "active";

    if (effectivePolicyState === "revoked") {
      await clearPartitionCredentials();
      return {
        status: "revoked",
        mode: "required",
        connection: "online",
        user: null,
        observedMode: "required",
        clearCredentials: true,
        spaceKind: "enterprise",
        errorCode: "enterprise_session_revoked",
        error: "Your enterprise session has been revoked.",
        spaceContext: session.spaceContext ?? null,
        policyState: "revoked",
      };
    }

    if (effectivePolicyState === "paused_unverified") {
      return {
        status: "enterprise_paused_offline",
        mode: "required",
        connection: "online",
        user: null,
        observedMode: "required",
        clearCredentials: false,
        spaceKind: "enterprise",
        errorCode: "enterprise_policy_unverified",
        error: "Enterprise policy could not be verified. Operations are paused.",
        spaceContext: session.spaceContext ?? null,
        policyState: "paused_unverified",
      };
    }

    if (
      clientInfo &&
      (effectivePolicyState === "restricted_expired" || effectivePolicyState === "exiting")
    ) {
      const exitCheck = evaluateEnterpriseCompatibility(
        clientInfo,
        clientInfo.employeeInstance ?? null,
        {
          minimumClientVersion: config.compatibility?.minimumClientVersion,
          maximumClientVersionExclusive: config.compatibility?.maximumClientVersionExclusive,
          recommendedClientVersion: config.compatibility?.recommendedClientVersion,
          minimumInstanceVersion: config.compatibility?.minimumInstanceVersion,
          mandatoryClientCapabilities: config.compatibility?.mandatoryClientCapabilities,
          mandatoryInstanceCapabilities: config.compatibility?.mandatoryInstanceCapabilities,
          optionalCapabilities: config.compatibility?.optionalCapabilities,
          policyState: effectivePolicyState,
        }
      );
      if (!exitCheck.allowed) {
        return {
          status: "capability_blocked",
          mode: "required",
          connection: "online",
          user: null,
          observedMode: "required",
          clearCredentials: false,
          spaceKind: "enterprise",
          errorCode: exitCheck.errorCode ?? "enterprise_capability_missing",
          error: compatibilityFailureMessage(exitCheck),
          missingCapabilities:
            exitCheck.missingClientCapabilities.length > 0
              ? exitCheck.missingClientCapabilities
              : exitCheck.missingInstanceCapabilities,
          spaceContext: session.spaceContext ?? null,
          policyState: effectivePolicyState,
        };
      }
    }

    return {
      status: "authenticated",
      mode: "required",
      connection: "online",
      user: session.user,
      observedMode: "required",
      clearCredentials: false,
      spaceKind: "enterprise",
      spaceContext: session.spaceContext ?? null,
      policyState: effectivePolicyState,
    };
  } catch (cause) {
    if (cause instanceof AuthSessionSupersededError) throw cause;
    ensureCurrent();
    if (isCapabilityBlockedError(cause)) {
      const code = normalizeEnterpriseErrorCode(cause.code) ?? "enterprise_capability_missing";
      return {
        status: "capability_blocked",
        mode: "required",
        connection: "online",
        user: null,
        observedMode: "required",
        clearCredentials: false,
        spaceKind: "enterprise",
        errorCode: code,
        error: cause.message,
        missingCapabilities: extractMissingCapabilities(cause.details),
      };
    }
    if (isRevokedError(cause)) {
      const code = normalizeEnterpriseErrorCode(cause.code) ?? "enterprise_session_revoked";
      await clearPartitionCredentials();
      return {
        status: "revoked",
        mode: "required",
        connection: "online",
        user: null,
        observedMode: "required",
        clearCredentials: true,
        spaceKind: "enterprise",
        errorCode: code,
        error: cause.message,
        policyState: "revoked",
      };
    }
    // Fail-closed: network errors, timeouts, and 5xx pause the enterprise space instead of authenticating.
    return {
      status: "enterprise_paused_offline",
      mode: "required",
      connection: "offline",
      user: null,
      observedMode: "required",
      clearCredentials: false,
      spaceKind: "enterprise",
      errorCode: "enterprise_policy_unverified",
      error:
        cause instanceof Error
          ? cause.message
          : "Enterprise Hub is unreachable; enterprise operations are paused.",
      policyState: "paused_unverified",
    };
  }
};

/** Shared session policy; personal spaces preserve offline tolerance while enterprise spaces fail closed. */
export const assessOutcomeGoAuthSession = async ({
  client,
  loadToken,
  loadCachedMode = async () => null,
  isCurrent = () => true,
  spaceKind = "personal",
  clientInfo,
  onClearCredentials,
}: AssessOutcomeGoAuthSessionOptions): Promise<OutcomeGoAuthAssessment> => {
  if (spaceKind === "enterprise") {
    return assessEnterpriseAuthSession({
      client,
      loadToken,
      isCurrent,
      clientInfo,
      onClearCredentials,
    });
  }

  const ensureCurrent = () => {
    if (!isCurrent()) throw new AuthSessionSupersededError();
  };

  let mode: OutcomeGoAuthMode = "required";
  let connection: Exclude<OutcomeGoAuthConnection, "unknown"> = "online";
  let observedMode: OutcomeGoAuthMode | null = null;
  try {
    mode = await client.discoverMode();
    ensureCurrent();
    observedMode = mode;
  } catch (cause) {
    if (cause instanceof AuthSessionSupersededError) throw cause;
    ensureCurrent();
    connection = "offline";
    mode = (await loadCachedMode()) ?? "required";
    ensureCurrent();
  }

  if (mode === "disabled") {
    await onClearCredentials?.();
    ensureCurrent();
    return {
      status: "authenticated",
      mode,
      connection,
      user: null,
      observedMode,
      clearCredentials: true,
    };
  }

  const token = await loadToken();
  ensureCurrent();
  if (!token) {
    return {
      status: "signed-out",
      mode,
      connection,
      user: null,
      observedMode,
      clearCredentials: false,
    };
  }

  try {
    const session = await client.getSession(token);
    ensureCurrent();
    if (session) {
      return {
        status: "authenticated",
        mode,
        connection: "online",
        user: session.user,
        observedMode,
        clearCredentials: false,
      };
    }
    await onClearCredentials?.();
    ensureCurrent();
    return {
      status: "signed-out",
      mode,
      connection: "online",
      user: null,
      observedMode,
      clearCredentials: true,
    };
  } catch (cause) {
    if (cause instanceof AuthSessionSupersededError) throw cause;
    ensureCurrent();
    // A previously established personal credential remains usable during a temporary outage.
    return {
      status: "authenticated",
      mode,
      connection: "offline",
      user: null,
      observedMode,
      clearCredentials: false,
    };
  }
};

export const createAuthSnapshotStore = (initial: OutcomeGoAuthSnapshot) => {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: (): OutcomeGoAuthSnapshot => snapshot,
    publish: (next: OutcomeGoAuthSnapshot): OutcomeGoAuthSnapshot => {
      snapshot = next;
      for (const listener of listeners) listener();
      return snapshot;
    },
    subscribe: (listener: () => void): (() => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
};

export const authHeadersForUrl = (
  baseUrl: string | null,
  token: string | null,
  url: string,
  clientMetadata?: OutcomeGoClientMetadata | null
): Record<string, string> | undefined => {
  if (!baseUrl || !token) return undefined;
  try {
    const server = new URL(normalizeBaseUrl(baseUrl));
    const target = new URL(url, server);
    if (target.origin !== server.origin || !target.pathname.startsWith("/api/")) return undefined;
    return {
      ...buildOutcomeGoClientHeaders(clientMetadata),
      authorization: `Bearer ${token}`,
    };
  } catch {
    return undefined;
  }
};
