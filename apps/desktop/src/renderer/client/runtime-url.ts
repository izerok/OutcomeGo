import { normalizeBaseUrl } from "@outcomego/client-core/http";

const LOCAL_API_BASE = "http://127.0.0.1:8787";
export const CONFIGURED_API_BASE_KEY = "outcomego:server-url";

type StorageReader = Pick<Storage, "getItem">;
type StorageWriter = Pick<Storage, "setItem">;

export function resolveApiBase(pageUrl: string, configured?: string): string {
  if (configured) return normalizeBaseUrl(configured);
  try {
    const page = new URL(pageUrl);
    if (page.protocol === "http:" || page.protocol === "https:") return page.origin;
  } catch {
    // Packaged Electron uses the loopback API fallback below.
  }
  return LOCAL_API_BASE;
}

export function isHostedWebMode(
  pageUrl: string = globalThis.window?.location?.href ?? "",
  hasElectronBridge: boolean = Boolean(globalThis.window?.outcomego),
  userAgent: string = globalThis.navigator?.userAgent ?? ""
): boolean {
  if (hasElectronBridge || /\bElectron\//i.test(userAgent)) return false;
  try {
    const page = new URL(pageUrl);
    return page.protocol === "http:" || page.protocol === "https:";
  } catch {
    return false;
  }
}

export function resolveConfiguredApiBase(
  pageUrl: string,
  storage: StorageReader | undefined,
  environmentConfigured?: string,
  options?: { hostedWeb?: boolean }
): string {
  if (options?.hostedWeb) {
    return resolveApiBase(pageUrl, environmentConfigured);
  }
  try {
    const activeRaw = storage?.getItem("outcomego:active-space:v1");
    if (activeRaw) {
      const parsed = JSON.parse(activeRaw) as { serverUrl?: unknown };
      if (typeof parsed?.serverUrl === "string" && parsed.serverUrl.trim()) {
        return resolveApiBase(pageUrl, parsed.serverUrl.trim());
      }
    }
  } catch {
    // Ignore corrupt active-space state and fall back to configured server URL.
  }
  try {
    const persisted = storage?.getItem(CONFIGURED_API_BASE_KEY)?.trim();
    if (persisted) return resolveApiBase(pageUrl, persisted);
  } catch {
    // A corrupt or unavailable preference must not prevent the desktop from launching.
  }
  return resolveApiBase(pageUrl, environmentConfigured);
}

export const resolveRendererApiBase = () => {
  const pageUrl = globalThis.window?.location?.href ?? "";
  return resolveConfiguredApiBase(
    pageUrl,
    globalThis.localStorage,
    import.meta.env?.VITE_OUTCOMEGO_API_URL,
    { hostedWeb: isHostedWebMode(pageUrl) }
  );
};

export function saveConfiguredApiBase(storage: StorageWriter, value: string): string {
  const normalized = normalizeBaseUrl(value);
  storage.setItem(CONFIGURED_API_BASE_KEY, normalized);
  return normalized;
}

/** The authenticated relay always belongs to the selected API and requested bot. */
export function resolveVncSocketUrl(apiBase: string, path: string, botId: string): string {
  if (path !== `/api/v0/bots/${encodeURIComponent(botId)}/screen/vnc`) {
    throw new Error("Invalid computer endpoint");
  }
  const url = new URL(normalizeBaseUrl(apiBase) + path);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

/** The voice ticket owns the authenticated WebSocket path and server version prefix. */
export function resolveVoiceSocketUrl(apiBase: string, path: string): string {
  if (!/^\/api\/v0\/voice\/sessions\/[^/]+\/stream$/.test(path)) {
    throw new Error("Invalid voice endpoint");
  }
  const url = new URL(normalizeBaseUrl(apiBase) + path);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}
