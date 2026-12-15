import {
  createNotificationWebhook,
  notificationFailure,
  parseNotificationServerUrl,
  serveNotificationWebhook,
} from "../../_shared/notification-webhook";

export interface GotifyOptions {
  serverUrl: string;
  appToken: string;
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
  now?: () => number;
}

/** Gotify is self-hosted only, so the server address is required. */
export function parseGotifyServerUrl(value: string): URL | null {
  return parseNotificationServerUrl(value, { pathSuffix: "/message" });
}

export const createGotifyWebhook = (options: GotifyOptions) =>
  createNotificationWebhook(
    {
      parseUrl: parseGotifyServerUrl,
      invalidUrlMessage:
        "Gotify 服务器地址无效：请填写自建 Gotify 服务器地址（公网须 HTTPS，局域网可用 HTTP）。",
      // Gotify confirms with the created message object; error bodies carry errorCode.
      successOnHttpOk: true,
      missingSecretMessage: "Gotify 应用令牌缺失，请在 Gotify 的 Apps 页面重新复制。",
      rateLimitedMessage: "已达到 Gotify 推送的发送频率限制。",
      unavailableMessage: "Gotify 服务器暂时无法接收推送。",
      unconfirmedMessage: "暂时无法确认 Gotify 服务器是否接收了推送。",
      timeoutMessage: "Gotify 推送请求超时。",
      networkMessage: "无法连接 Gotify 服务器，请检查服务器地址。",
      httpMessages: {
        401: "Gotify 应用令牌无效，请在 Gotify 的 Apps 页面重新复制。",
        403: "Gotify 服务器拒绝了这个应用令牌。",
        404: "Gotify 服务器地址不对（找不到 /message 接口），请检查服务器地址。",
        413: "Gotify 推送超出了服务器的报文大小限制。",
      },
      limits: [{ count: 60, windowMs: 60_000 }],
      rateLimitDelaySeconds: 60,
      request(_url, _secret, { category, title, body }) {
        return { title, message: body, priority: category === "action" ? 8 : 5 };
      },
      headers(secret) {
        return { "X-Gotify-Key": secret.trim() };
      },
      responseCode(body) {
        return typeof body.errorCode === "number" ? body.errorCode : undefined;
      },
      responseFailure(code) {
        if (code === 401 || code === 403) {
          return notificationFailure(
            String(code),
            "Gotify 应用令牌无效，请在 Gotify 的 Apps 页面重新复制。"
          );
        }
        if (code === 404) {
          return notificationFailure(
            String(code),
            "Gotify 服务器地址不对（找不到 /message 接口），请检查服务器地址。"
          );
        }
        if (code === 400) {
          return notificationFailure(String(code), "Gotify 服务器拒绝了推送参数。");
        }
      },
      isRateLimited: (code) => code === 429,
    },
    {
      url: options.serverUrl,
      secret: options.appToken,
      fetch: options.fetch,
      now: options.now,
    }
  );

if (import.meta.main) {
  await serveNotificationWebhook(
    "outcomego-gotify-notify",
    createGotifyWebhook({
      serverUrl: process.env.GOTIFY_SERVER_URL ?? "",
      appToken: process.env.GOTIFY_APP_TOKEN ?? "",
    })
  );
}
