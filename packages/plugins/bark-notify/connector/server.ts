import {
  createNotificationWebhook,
  notificationFailure,
  serveNotificationWebhook,
} from "../../_shared/notification-webhook";

export const BARK_DEFAULT_SERVER = "https://api.day.app";
const LEVELS = ["active", "timeSensitive", "passive", "critical"] as const;
type BarkLevel = (typeof LEVELS)[number];

export interface BarkOptions {
  deviceKey: string;
  serverUrl?: string;
  group?: string;
  sound?: string;
  level?: string;
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
  now?: () => number;
}

function isLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".local")) return true;
  if (/^127\./.test(host) || host === "::1") return true;
  if (/^10\./.test(host) || /^192\.168\./.test(host)) return true;
  const match = /^172\.(\d+)\./.exec(host);
  return match !== null && Number(match[1]) >= 16 && Number(match[1]) <= 31;
}

/** Resolve the configured Bark server to its POST /push endpoint. */
export function parseBarkServerUrl(value: string): URL | null {
  const trimmed = value.trim() || BARK_DEFAULT_SERVER;
  if (/[\s#\\\p{Cc}]/u.test(trimmed)) return null;
  const url = URL.parse(trimmed);
  if (!url || url.username || url.password || url.search) return null;
  if (url.protocol === "http:") {
    // Plain HTTP would expose the device key; only allow it on the local network
    // where self-hosted bark-server instances commonly run without TLS.
    if (!isLocalHost(url.hostname)) return null;
  } else if (url.protocol !== "https:") {
    return null;
  }
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith("/push") ? path : `${path}/push`;
  return url;
}

export function isValidBarkDeviceKey(value: string): boolean {
  return /^[A-Za-z0-9_-]{8,128}$/.test(value.trim());
}

export const createBarkWebhook = (options: BarkOptions) => {
  const group = options.group?.trim() || "OutcomeGo";
  const sound = options.sound?.trim() || undefined;
  const level = LEVELS.includes(options.level?.trim() as BarkLevel)
    ? (options.level!.trim() as BarkLevel)
    : undefined;
  return createNotificationWebhook(
    {
      parseUrl: parseBarkServerUrl,
      invalidUrlMessage:
        "Bark 服务器地址无效：留空使用官方 https://api.day.app，或填写自建 bark-server 地址（公网须 HTTPS，局域网可用 HTTP）。",
      successCode: 200,
      missingSecretMessage: "Bark device key 缺失或格式不对，请从 Bark App 首页重新复制。",
      rateLimitedMessage: "已达到 Bark 推送的发送频率限制。",
      unavailableMessage: "Bark 服务器暂时无法接收推送。",
      unconfirmedMessage: "暂时无法确认 Bark 服务器是否接收了推送。",
      timeoutMessage: "Bark 推送请求超时。",
      networkMessage: "无法连接 Bark 服务器，请检查服务器地址。",
      httpMessages: {
        404: "Bark 服务器地址不对（找不到 /push 接口），请检查服务器地址。",
        413: "Bark 推送超出了服务器的报文大小限制。",
        415: "Bark 服务器拒绝了推送的报文类型。",
      },
      limits: [{ count: 60, windowMs: 60_000 }],
      rateLimitDelaySeconds: 60,
      request(_url, secret, { category, title, body }) {
        return {
          device_key: secret.trim(),
          title,
          body,
          group,
          level: level ?? (category === "action" ? "timeSensitive" : "active"),
          ...(sound ? { sound } : {}),
        };
      },
      responseCode(body) {
        return typeof body.code === "number" ? body.code : undefined;
      },
      responseFailure(code, body) {
        const detail = typeof body.message === "string" ? body.message : "";
        if (code === 400 && /device|key/i.test(detail)) {
          return notificationFailure(
            String(code),
            "Bark device key 无效，请从 Bark App 首页重新复制；如已重置 key 请更新这里。"
          );
        }
        if (code === 400) {
          return notificationFailure(String(code), "Bark 服务器拒绝了推送参数，请检查分组、铃声和级别设置。");
        }
        if (code === 404) {
          return notificationFailure(String(code), "Bark 服务器地址不对（找不到 /push 接口），请检查服务器地址。");
        }
      },
      isRateLimited: (code) => code === 429,
    },
    {
      url: options.serverUrl ?? "",
      // An invalid key shape is reported through the missing-secret path so the
      // user gets a fix-it message instead of a raw platform error.
      secret: isValidBarkDeviceKey(options.deviceKey) ? options.deviceKey : "",
      fetch: options.fetch,
      now: options.now,
    }
  );
};

if (import.meta.main) {
  await serveNotificationWebhook(
    "outcomego-bark-notify",
    createBarkWebhook({
      deviceKey: process.env.BARK_DEVICE_KEY ?? "",
      serverUrl: process.env.BARK_SERVER_URL,
      group: process.env.BARK_GROUP,
      sound: process.env.BARK_SOUND,
      level: process.env.BARK_LEVEL,
    })
  );
}
