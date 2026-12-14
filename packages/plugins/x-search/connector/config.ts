import { join } from "node:path";
import { XSearchError, type XSearchConfig } from "./types";

export const DEFAULT_XAI_BASE_URL = "https://api.x.ai/v1";
export const DEFAULT_XAI_MODEL = "grok-4-1-fast";
export const DEFAULT_TIMEZONE = "UTC";
export const DEFAULT_REQUEST_TIMEOUT_MS = 45_000;
export const DEFAULT_OEMBED_TIMEOUT_MS = 10_000;

function isPrivateOrLocalHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower.endsWith(".local")) {
    return true;
  }
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(lower)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(lower)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(lower)) return true;
  // Tailscale CGNAT 100.64.0.0/10
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(lower)) return true;
  if (lower.endsWith(".ts.net")) return true;
  return false;
}

export function normalizeXaiBaseUrl(raw?: string): string {
  const value = (raw ?? "").trim();
  if (!value) return DEFAULT_XAI_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new XSearchError("CONFIG_ERROR", "XAI_BASE_URL must be a valid HTTP(S) URL.");
  }
  if (parsed.username || parsed.password) {
    throw new XSearchError("CONFIG_ERROR", "XAI_BASE_URL must not contain embedded credentials.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new XSearchError("CONFIG_ERROR", "XAI_BASE_URL must use https:// or local/LAN http://.");
  }
  if (parsed.protocol === "http:" && !isPrivateOrLocalHost(parsed.hostname)) {
    throw new XSearchError(
      "CONFIG_ERROR",
      "Plain HTTP XAI_BASE_URL is only allowed for localhost, LAN, or Tailscale hosts; use https:// for public endpoints."
    );
  }
  const pathname = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${pathname}`;
}

export function normalizeTimezone(raw?: string): string {
  const candidate = (raw ?? "").trim() || DEFAULT_TIMEZONE;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: candidate }).format(new Date());
    return candidate;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

export function formatDateInTimezone(date: Date, timezone: string): string {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: normalizeTimezone(timezone),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = formatter.formatToParts(date);
  const year = parts.find((part) => part.type === "year")?.value ?? "1970";
  const month = parts.find((part) => part.type === "month")?.value ?? "01";
  const day = parts.find((part) => part.type === "day")?.value ?? "01";
  return `${year}-${month}-${day}`;
}

export function redactSecret(text: string, secret: string | null | undefined): string {
  if (!secret || secret.length < 4) return text;
  return text.split(secret).join("[REDACTED]");
}

function parseTimeout(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1_000 || parsed > 180_000) return fallback;
  return Math.floor(parsed);
}

export function loadXSearchConfig(env: NodeJS.ProcessEnv = process.env): XSearchConfig {
  const apiKey = (env.XAI_API_KEY ?? "").trim() || null;
  const baseUrl = normalizeXaiBaseUrl(env.XAI_BASE_URL);
  const model = (env.XAI_MODEL ?? "").trim() || DEFAULT_XAI_MODEL;
  const timezone = normalizeTimezone(env.X_SEARCH_DEFAULT_TIMEZONE);
  const stateDir =
    (env.OUTCOMEGO_PLUGIN_STATE_DIR ?? "").trim() ||
    (env.OPENTEAM_PLUGIN_STATE_DIR ?? "").trim() ||
    null;
  const stateFilePath = stateDir ? join(stateDir, "state.json") : null;
  return {
    mode: apiKey ? "full" : "oembed_only",
    apiKey,
    baseUrl,
    model,
    timezone,
    stateDir,
    stateFilePath,
    requestTimeoutMs: parseTimeout(env.XAI_REQUEST_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS),
    oembedTimeoutMs: parseTimeout(env.X_OEMBED_TIMEOUT_MS, DEFAULT_OEMBED_TIMEOUT_MS),
  };
}
