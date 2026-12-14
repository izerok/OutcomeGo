import { createHash, timingSafeEqual } from "node:crypto";
import { loginOriginAllowed } from "./auth-request";

/**
 * First-boot owner setup over HTTP.
 *
 * The endpoint exists only while the operator has provisioned a one-time
 * setup token (OUTCOMEGO_SETUP_TOKEN, generated on the machine at first boot
 * and shown on its console). Creating the owner is delegated to a
 * create-only operation: once any user exists the endpoint answers 409
 * forever, so a leaked or leftover token can never reset the account. The
 * general owner-credentials command (which can reset) stays local-only.
 */

export class OwnerAlreadyExistsError extends Error {
  readonly code = "setup_already_completed";
  constructor() {
    super("OutcomeGo owner account has already been created");
    this.name = "OwnerAlreadyExistsError";
  }
}

/** Operator-facing username/password validation failure (safe to show). */
export class OwnerCredentialValidationError extends Error {
  readonly code = "invalid_request";
  constructor(message: string) {
    super(message);
    this.name = "OwnerCredentialValidationError";
  }
}

export interface SetupOwnerInput {
  username: string;
  password: string;
}

export interface SetupRouteContext {
  clientIp: string;
  effectiveOrigin: string;
}

export interface SetupRouteDeps {
  /** The provisioned one-time token; absent/blank disables the endpoint. */
  token: string | undefined;
  setupOwner: (input: SetupOwnerInput) => Promise<{ username: string }>;
  now?: () => number;
  /** Failed token attempts allowed per client IP inside the window. */
  maxFailures?: number;
  windowMs?: number;
}

export type SetupOwnerHandler = (
  request: Request,
  context: SetupRouteContext
) => Promise<Response>;

/** Setup codes are read off a console and typed by hand: case and grouping dashes don't matter. */
export const normalizeSetupToken = (value: string): string =>
  value.toUpperCase().replace(/[^A-Z0-9]/g, "");

const tokenMatches = (supplied: string, expected: string): boolean => {
  // Compare digests so timingSafeEqual always sees equal-length inputs and
  // the comparison time reveals neither length nor matching prefix.
  const suppliedDigest = createHash("sha256").update(normalizeSetupToken(supplied)).digest();
  const expectedDigest = createHash("sha256").update(normalizeSetupToken(expected)).digest();
  return timingSafeEqual(suppliedDigest, expectedDigest);
};

const errorJson = (code: string, message: string, status: number, headers?: HeadersInit) =>
  Response.json({ error: { code, message } }, { status, headers });

const MAX_BODY_BYTES = 8_192;

/**
 * Returns null when no setup token is provisioned, so the route simply does
 * not exist (callers fall through to the normal 404 handling).
 */
export const createSetupOwnerHandler = (deps: SetupRouteDeps): SetupOwnerHandler | null => {
  const expectedToken = deps.token?.trim() ?? "";
  if (!expectedToken || !normalizeSetupToken(expectedToken)) return null;

  const now = deps.now ?? Date.now;
  const maxFailures = deps.maxFailures ?? 5;
  const windowMs = deps.windowMs ?? 10 * 60_000;
  const failures = new Map<string, number[]>();

  const recentFailures = (clientIp: string, at: number): number[] => {
    const kept = (failures.get(clientIp) ?? []).filter((time) => at - time < windowMs);
    if (kept.length) failures.set(clientIp, kept);
    else failures.delete(clientIp);
    return kept;
  };

  return async (request, context) => {
    if (request.method !== "POST") {
      return errorJson("method_not_allowed", "Method not allowed", 405, { allow: "POST" });
    }
    if (!loginOriginAllowed(request, context.effectiveOrigin)) {
      return errorJson("invalid_origin", "Origin does not match this server", 403);
    }

    const at = now();
    const clientFailures = recentFailures(context.clientIp, at);
    if (clientFailures.length >= maxFailures) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((windowMs - (at - clientFailures[0]!)) / 1000)
      );
      return errorJson(
        "setup_rate_limited",
        "Too many setup attempts. Wait a moment and try again.",
        429,
        { "retry-after": String(retryAfterSeconds) }
      );
    }

    const declaredLength = Number(request.headers.get("content-length") ?? 0);
    if (declaredLength > MAX_BODY_BYTES) {
      return errorJson("payload_too_large", "Request body is too large", 413);
    }
    let body: unknown;
    try {
      const text = await request.text();
      if (text.length > MAX_BODY_BYTES) {
        return errorJson("payload_too_large", "Request body is too large", 413);
      }
      body = JSON.parse(text) as unknown;
    } catch {
      return errorJson("invalid_json", "Request body must be valid JSON", 400);
    }
    const fields =
      body && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    const suppliedToken = typeof fields.setupToken === "string" ? fields.setupToken : "";
    if (!tokenMatches(suppliedToken, expectedToken)) {
      clientFailures.push(at);
      failures.set(context.clientIp, clientFailures);
      // Bound memory under a distributed guessing attempt.
      if (failures.size > 4_096) {
        for (const ip of failures.keys()) recentFailures(ip, at);
      }
      return errorJson("invalid_setup_token", "The setup code is incorrect.", 401);
    }

    try {
      const result = await deps.setupOwner({
        username: typeof fields.username === "string" ? fields.username : "",
        password: typeof fields.password === "string" ? fields.password : "",
      });
      failures.delete(context.clientIp);
      return Response.json({ username: result.username }, { status: 201 });
    } catch (error) {
      if (error instanceof OwnerAlreadyExistsError) {
        return errorJson(error.code, error.message, 409);
      }
      // Username/password validation errors are written for the operator;
      // anything else (database, hashing) stays a generic 500.
      if (error instanceof OwnerCredentialValidationError) {
        return errorJson(error.code, error.message, 400);
      }
      console.error("owner setup failed", error);
      return errorJson("internal_error", "Could not create the owner account", 500);
    }
  };
};
