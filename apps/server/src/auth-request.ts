import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

export interface RequestIpSource {
  requestIP(request: Request): { address: string } | null;
}

const equalSecret = (supplied: string, expected: string): boolean => {
  const suppliedBytes = Buffer.from(supplied);
  const expectedBytes = Buffer.from(expected);
  return (
    suppliedBytes.length === expectedBytes.length && timingSafeEqual(suppliedBytes, expectedBytes)
  );
};

const isPrivateAddress = (address: string): boolean => {
  const normalized = address.toLowerCase().replace(/^::ffff:/, "");
  return (
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    /^10\./.test(normalized) ||
    /^192\.168\./.test(normalized) ||
    /^172\.(?:1[6-9]|2\d|3[01])\./.test(normalized) ||
    /^(?:fc|fd)[0-9a-f]{2}:/.test(normalized) ||
    /^fe[89ab][0-9a-f]:/.test(normalized)
  );
};

export const SERVER_ORIGIN_HEADER = "x-outcomego-server-origin";

const forwarderTrust = (
  request: Request,
  requestServer: RequestIpSource,
  proxySecret: string,
  trustPrivateForwarder?: boolean
): { direct: string; trusted: boolean } => {
  const proxyAuthenticated =
    proxySecret.length >= 32 &&
    equalSecret(request.headers.get("x-outcomego-proxy") ?? "", proxySecret);
  const direct = requestServer.requestIP(request)?.address ?? "";
  const trusted = proxyAuthenticated || (Boolean(trustPrivateForwarder) && isPrivateAddress(direct));
  return { direct, trusted };
};

export const resolveRequestOrigin = (
  request: Request,
  requestServer: RequestIpSource,
  proxySecret: string,
  options: { trustPrivateForwarder?: boolean } = {}
): string => {
  const requestUrl = new URL(request.url);
  const fallback = requestUrl.origin;
  const { trusted } = forwarderTrust(
    request,
    requestServer,
    proxySecret,
    options.trustPrivateForwarder
  );
  if (!trusted) return fallback;

  const rawProto =
    request.headers.get("x-forwarded-proto")?.split(",").at(-1)?.trim().toLowerCase() ?? "";
  const proto =
    rawProto === "http" || rawProto === "https" ? rawProto : requestUrl.protocol.replace(/:$/, "");
  const rawHost =
    request.headers.get("x-forwarded-host")?.split(",").at(-1)?.trim() ||
    request.headers.get("host")?.trim() ||
    requestUrl.host;

  if (!rawHost || /[\s/@\\]/.test(rawHost)) return fallback;
  try {
    return new URL(`${proto}://${rawHost}`).origin;
  } catch {
    return fallback;
  }
};

export const loginOriginAllowed = (request: Request, expectedOrigin: string): boolean => {
  const supplied = request.headers.get("origin")?.trim();
  if (!supplied || supplied === "null") return true;
  try {
    return new URL(supplied).origin === new URL(expectedOrigin).origin;
  } catch {
    return false;
  }
};

export const authRequestWithClientIp = (
  request: Request,
  requestServer: RequestIpSource,
  proxySecret: string,
  url?: URL,
  body?: string,
  options: { trustPrivateForwarder?: boolean; fallbackOrigin?: string; stripCookies?: boolean } = {}
): Request => {
  const headers = new Headers(request.headers);
  const { direct, trusted: trustedForwarder } = forwarderTrust(
    request,
    requestServer,
    proxySecret,
    options.trustPrivateForwarder
  );
  const effectiveOrigin = resolveRequestOrigin(request, requestServer, proxySecret, {
    trustPrivateForwarder: options.trustPrivateForwarder,
  });
  // Trust only the hop nearest the directly connected proxy. A client can prepend
  // arbitrary X-Forwarded-For values when a custom proxy appends instead of replaces.
  const forwarded = request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() ?? "";
  const clientIp = trustedForwarder && isIP(forwarded) ? forwarded : direct;
  headers.delete("x-outcomego-proxy");
  headers.delete("x-forwarded-for");
  headers.delete("x-forwarded-host");
  headers.delete("x-forwarded-proto");
  headers.delete(SERVER_ORIGIN_HEADER);
  headers.set(SERVER_ORIGIN_HEADER, effectiveOrigin);
  const origin = headers.get("origin")?.trim();
  if ((!origin || origin === "null") && options.fallbackOrigin) {
    headers.set("origin", options.fallbackOrigin);
  }
  if (options.stripCookies) headers.delete("cookie");
  if (isIP(clientIp)) headers.set("x-outcomego-client-ip", clientIp);
  else headers.delete("x-outcomego-client-ip");
  if (body !== undefined) {
    return new Request(url ?? request.url, { method: request.method, headers, body });
  }
  return new Request(url ?? request, { headers });
};
