import { OutcomeGoClientError } from "@outcomego/client-core";
import { normalizeEnterpriseErrorCode } from "@outcomego/contracts/space-access";
import { clientErrorMessage, redactSensitiveText } from "@outcomego/product-core/redaction";
import { translateCurrent } from "./i18n-catalog";

/** How long setup waits for an ordinary request before saying so and offering a retry. */
export const REQUEST_DEADLINE_MS = 20_000;
/**
 * How long setup waits for the real model test. The server gives the model 60 s and
 * itself 15 s more (settings-service.ts), so this is a little longer than that.
 */
export const MODEL_TEST_DEADLINE_MS = 90_000;
export const IMAGE_TEST_DEADLINE_MS = 135_000;

/** The sentence a lost connection shows. A function so it follows the interface language. */
export const offlineMessage = (): string =>
  translateCurrent("Couldn't reach your server. Check your connection and try again.");
/** The sentence a silent server shows. A function so it follows the interface language. */
export const timeoutMessage = (): string =>
  translateCurrent("Your server didn't answer in time. Check that it's running and try again.");

/**
 * Runs a request with a deadline. When it passes, the request is cancelled and the promise
 * rejects with a timeout, so a silent server becomes a message instead of a spinner.
 */
export function withDeadline<T>(
  run: (signal: AbortSignal) => Promise<T>,
  ms = REQUEST_DEADLINE_MS
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new OutcomeGoClientError(timeoutMessage(), "timeout"));
      controller.abort();
    }, ms);
  });
  return Promise.race([run(controller.signal), deadline]).finally(() => clearTimeout(timer));
}

const failure = (cause: unknown) =>
  (cause && typeof cause === "object" ? cause : {}) as {
    code?: unknown;
    status?: unknown;
    name?: unknown;
    details?: { hubErrorCode?: unknown; actionHint?: unknown } | unknown;
  };

const readDetailString = (details: unknown, key: "hubErrorCode" | "actionHint"): string | null => {
  if (!details || typeof details !== "object" || Array.isArray(details)) return null;
  const value = (details as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
};

const INSTANCE_UNASSIGNED_TEXT =
  /No enterprise employee instance is currently assigned to your account|当前账号尚未分配企业员工实例/i;

/** Whether a request failed because the enterprise employee has not been assigned an instance yet. */
export function isEmployeeInstanceUnassignedError(cause: unknown): boolean {
  if (!cause) return false;
  const error = failure(cause);
  const rawCode =
    (typeof error.code === "string" && error.code.trim() ? error.code.trim() : null) ??
    readDetailString(error.details, "hubErrorCode");
  const hubCode = readDetailString(error.details, "hubErrorCode");
  const normalized =
    normalizeEnterpriseErrorCode(rawCode) ?? normalizeEnterpriseErrorCode(hubCode);
  const lowerCode = (rawCode ?? hubCode ?? "").toLowerCase();
  if (normalized === "employee_instance_unassigned" || lowerCode === "instance_unassigned") {
    return true;
  }
  const text = plainMessage(cause);
  return INSTANCE_UNASSIGNED_TEXT.test(text);
}

/**
 * Translates known enterprise/Hub error codes and English server error messages
 * into localized user-facing text so enterprise guidance never leaks raw English.
 */
export function localizeEnterpriseErrorMessage(cause: unknown, rawMessage?: string): string | null {
  const error = failure(cause);
  const rawCode =
    (typeof error.code === "string" && error.code.trim() ? error.code.trim() : null) ??
    readDetailString(error.details, "hubErrorCode");
  const hubCode = readDetailString(error.details, "hubErrorCode");
  const normalized =
    normalizeEnterpriseErrorCode(rawCode) ?? normalizeEnterpriseErrorCode(hubCode);
  const lowerCode = (rawCode ?? hubCode ?? "").toLowerCase();
  const text = (rawMessage ?? plainMessage(cause)).trim();

  if (
    normalized === "employee_instance_unassigned" ||
    lowerCode === "instance_unassigned" ||
    /No enterprise employee instance is currently assigned to your account/i.test(text)
  ) {
    return translateCurrent(
      "No enterprise employee instance is currently assigned to your account. Stay in the enterprise space and contact your administrator."
    );
  }
  if (
    lowerCode === "instance_unavailable" ||
    /assigned enterprise employee instance is temporarily unavailable or restricted/i.test(text)
  ) {
    return translateCurrent(
      "Your assigned enterprise employee instance is temporarily unavailable or restricted. Enterprise operations remain paused."
    );
  }
  if (
    lowerCode === "enterprise_target_unknown" ||
    /Unable to identify a unique target enterprise for this host or link/i.test(text)
  ) {
    return translateCurrent(
      "Unable to identify a unique target enterprise for this host or link. Please verify the entry URL or invitation link."
    );
  }
  if (
    lowerCode === "auth_failed" ||
    /Enterprise authentication failed\. Verify your enterprise credentials/i.test(text)
  ) {
    return translateCurrent(
      "Enterprise authentication failed. Verify your enterprise credentials or contact your enterprise administrator."
    );
  }
  if (
    lowerCode === "invitation_invalid" ||
    /Invitation is invalid, expired, revoked, or has reached its usage limit/i.test(text)
  ) {
    return translateCurrent(
      "Invitation is invalid, expired, revoked, or has reached its usage limit."
    );
  }
  if (
    normalized === "enterprise_member_blocked" ||
    /Enterprise access has been blocked due to suspension, offboarding/i.test(text)
  ) {
    return translateCurrent(
      "Enterprise access has been blocked due to suspension, offboarding, expiration, or stale authorization version."
    );
  }
  if (normalized === "enterprise_session_revoked") {
    return translateCurrent(
      "Your enterprise access was revoked. Sign in again or contact your administrator."
    );
  }
  if (
    normalized === "enterprise_capability_missing" ||
    normalized === "enterprise_client_upgrade_required" ||
    /Client is missing mandatory enterprise capabilities/i.test(text)
  ) {
    return translateCurrent(
      "This OutcomeGo client does not meet the enterprise space version or capability requirements. Upgrade to continue."
    );
  }
  if (
    normalized === "enterprise_instance_capability_missing" ||
    normalized === "enterprise_instance_upgrade_required" ||
    /Employee instance is missing mandatory enterprise capabilities/i.test(text)
  ) {
    return translateCurrent(
      "Your enterprise employee instance must be upgraded before continuing. Contact your enterprise administrator."
    );
  }
  if (normalized === "enterprise_restricted_expired") {
    return translateCurrent(
      "This enterprise space is in a restricted state. Only approved operations are available. Contact your administrator to renew."
    );
  }
  if (normalized === "enterprise_exiting") {
    return translateCurrent(
      "This enterprise space is in an exit window. Contact your administrator about data export or bot handover."
    );
  }
  if (
    normalized === "enterprise_policy_unverified" ||
    /Enterprise space is paused while disconnected from Hub/i.test(text)
  ) {
    return translateCurrent(
      "Enterprise space is paused while disconnected from Hub. Write operations are blocked."
    );
  }
  if (
    lowerCode === "permission_denied" ||
    lowerCode === "permission_denied_boundary" ||
    /Operation denied by enterprise role or ownership boundary policy/i.test(text)
  ) {
    return translateCurrent("Operation denied by enterprise role or ownership boundary policy.");
  }
  if (
    lowerCode === "commercial_policy_blocked" ||
    /Operation is blocked by current enterprise commercial policy state/i.test(text)
  ) {
    return translateCurrent(
      "Operation is blocked by current enterprise commercial policy state."
    );
  }
  if (
    normalized === "space_kind_mismatch" ||
    /This address belongs to OutcomeGo Hub \(enterprise server\)/i.test(text)
  ) {
    const actionHint = readDetailString(error.details, "actionHint");
    if (actionHint === "disable_enterprise_mode_or_check_url") {
      return translateCurrent(
        'This address is a personal server. Verify the enterprise Hub address or uncheck "Connect to Enterprise".'
      );
    }
    if (actionHint === "use_enterprise_hub") {
      return translateCurrent(
        "This address is an internal enterprise employee instance. Connect through your enterprise Hub address instead."
      );
    }
    if (
      actionHint === "enable_enterprise_mode" ||
      actionHint === "ENABLE_CONNECT_TO_ENTERPRISE" ||
      /This address belongs to OutcomeGo Hub \(enterprise server\)/i.test(text)
    ) {
      return translateCurrent(
        'This address is an enterprise Hub. Check "Connect to Enterprise" before continuing.'
      );
    }
    return null;
  }
  if (normalized === "hosted_space_unknown") {
    return translateCurrent(
      "Unable to confirm whether this hosted web endpoint is a personal or enterprise space. Check the address and service status."
    );
  }
  return null;
}

// What fetch reports, in each engine, when the connection fails or drops.
const NETWORK_FAILURE =
  /^(?:failed to fetch|fetch failed|load failed|network ?error|networkerror when attempting to fetch resource|network request failed|the network connection was lost|the internet connection appears to be offline)\.?$/i;
const TIMED_OUT =
  /^(?:the operation was aborted due to timeout|the operation timed out|signal timed out)\.?$/i;

// Words meant for people: no JSON and no bare "Request failed (503)".
const readable = (text: string | null | undefined): text is string =>
  typeof text === "string" &&
  text.length > 0 &&
  !/[{}[\]]/.test(text) &&
  !/^Request failed \(\d+\)$/.test(text) &&
  text !== "OutcomeGo returned an invalid response";

const plainMessage = (cause: unknown) =>
  clientErrorMessage(cause, "")
    .replace(/^[A-Za-z]*Error:\s*/, "")
    .trim();

/** Whether a request failed because its deadline passed. */
export const timedOut = (cause: unknown): boolean => {
  const error = failure(cause);
  return (
    error.code === "timeout" || error.name === "TimeoutError" || TIMED_OUT.test(plainMessage(cause))
  );
};

/**
 * A failed request as a sentence: a lost connection or a silent server in plain words, the
 * server's own message when it wrote one, and `fallback` otherwise.
 */
export function requestErrorMessage(cause: unknown, fallback: string): string {
  const error = failure(cause);
  const message = plainMessage(cause);
  const status = typeof error.status === "number" ? error.status : 0;
  if (timedOut(cause)) return timeoutMessage();
  if (NETWORK_FAILURE.test(message) || (error.code === "offline" && !status)) {
    return offlineMessage();
  }
  const enterpriseLocalized = localizeEnterpriseErrorMessage(cause, message);
  if (enterpriseLocalized) return enterpriseLocalized;
  if (readable(message)) return message;
  if (status === 429) return translateCurrent("Your server is busy. Wait a moment and try again.");
  if (status >= 500)
    return translateCurrent("Your server ran into a problem. Try again in a moment.");
  return fallback;
}

// The message inside a provider's JSON error, e.g. `500 {"error":{"message":"…"}}`.
const embeddedMessage = (text: string): string | null => {
  const start = text.indexOf("{");
  if (start < 0) return null;
  try {
    const body = JSON.parse(text.slice(start)) as {
      message?: unknown;
      error?: { message?: unknown } | string;
    };
    const nested =
      typeof body.error === "string" ? body.error : (body.error?.message ?? body.message);
    return typeof nested === "string" ? nested.trim() : null;
  } catch {
    return null;
  }
};

const REJECTED =
  /\b401\b|invalid[_ ]api[_ ]key|incorrect api key|invalid x-api-key|unauthori[sz]ed|authentication_error/i;

/** Whether a provider's error says it turned the key or sign-in down. */
export const keyRejected = (raw: string): boolean =>
  REJECTED.test(`${raw} ${embeddedMessage(raw) ?? ""}`);

/**
 * Why the model test failed, in plain words. The server passes on the provider's own error,
 * sometimes as a status code and raw JSON, so known causes (a refused key, a rate limit, a
 * timeout, an outage) are named, and anything else is kept only when it reads as a sentence.
 */
export function modelTestErrorMessage(raw: string, name: string): string {
  const nested = embeddedMessage(raw);
  const text = `${raw} ${nested ?? ""}`;
  if (REJECTED.test(text)) {
    return `${name} didn't accept this sign-in or key. Sign in again, or use a different key.`;
  }
  if (/\b429\b|rate[_ -]?limit|quota|too many requests/i.test(text)) {
    return `${name} is limiting requests, or your plan's usage has run out. Wait a moment, then try again.`;
  }
  if (/\b403\b|forbidden|permission_error/i.test(text)) {
    return `${name} turned the request down. Check that your account can use this model.`;
  }
  if (/timed? ?out|timeout|aborted/i.test(text)) {
    return `${name} didn't answer in time. Try again.`;
  }
  if (/fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|socket hang up/i.test(text)) {
    return `Your server couldn't reach ${name}. Check its internet connection and try again.`;
  }
  if (/\b5\d\d\b|server_error|overloaded|internal (?:server )?error/i.test(text)) {
    return `${name} had a problem on its end. Try again in a moment.`;
  }
  // The server's word for a request the provider refused as configured, e.g. reasoning off.
  if (/rejected the configuration or request/i.test(text)) {
    return `${name} didn't accept a request to this model. Choose a different model, or a different reasoning effort in Settings → Model.`;
  }
  if (readable(nested)) return redactSensitiveText(nested);
  if (readable(raw.trim())) return redactSensitiveText(raw.trim());
  return `${name} sent back an error. Try again, or choose a different AI.`;
}

/**
 * Why a just-connected key didn't work, in plain words: the provider refused it (its model
 * list answers 401 or 403), isn't answering, or has no chat models for it. `message` is the
 * sign-in's error or the server's note on the provider's model list.
 */
export function keyCheckMessage(message: string, name: string): string {
  if (keyRejected(message) || /\b403\b|rejected/i.test(message)) {
    return `${name} didn't accept that key. Check it and try again.`;
  }
  if (/\b429\b|rate[_ -]?limit|too many requests/i.test(message)) {
    return `${name} is limiting requests right now. Wait a moment, then try again.`;
  }
  if (/\b5\d\d\b|failed|unavailable|timed? ?out/i.test(message)) {
    return `${name} isn't answering right now. Try again in a moment.`;
  }
  if (/no supported chat models/i.test(message)) {
    return `${name} accepted the key, but it offers no chat models. Check the key's project and permissions.`;
  }
  return readable(message.trim())
    ? redactSensitiveText(message.trim())
    : `${name} didn't accept that key. Check it and try again.`;
}
