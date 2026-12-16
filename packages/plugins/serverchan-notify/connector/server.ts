import {
  createNotificationWebhook,
  notificationFailure,
  serveNotificationWebhook,
} from "../../_shared/notification-webhook";

export const SERVERCHAN_API_BASE = "https://sctapi.ftqq.com";

export interface ServerChanOptions {
  sendKey: string;
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
  now?: () => number;
}

export function isValidServerChanSendKey(value: string): boolean {
  return /^[A-Za-z0-9]{8,128}$/.test(value.trim());
}

export const createServerChanWebhook = (options: ServerChanOptions) =>
  createNotificationWebhook(
    {
      parseUrl: () => new URL(SERVERCHAN_API_BASE),
      invalidUrlMessage: "Server酱配置无效。",
      missingSecretMessage: "Server酱 SendKey 缺失或格式不对，请在 Server酱控制台重新复制。",
      rateLimitedMessage: "已达到 Server酱的发送频率限制。",
      unavailableMessage: "Server酱暂时无法接收通知。",
      unconfirmedMessage: "暂时无法确认 Server酱是否接收了通知。",
      timeoutMessage: "Server酱请求超时。",
      networkMessage: "无法连接 Server酱。",
      limits: [{ count: 20, windowMs: 60_000 }],
      rateLimitDelaySeconds: 60,
      request(url, secret, { title, body }) {
        url.pathname = `/${secret.trim()}.send`;
        return { title, desp: body };
      },
      responseCode(body) {
        return typeof body.code === "number" ? body.code : undefined;
      },
      responseFailure(code, body) {
        const detail = typeof body.message === "string" ? body.message : "";
        if (/sendkey|key/i.test(detail) || code === 401 || code === 403) {
          return notificationFailure(
            String(code),
            "Server酱 SendKey 无效，请在 Server酱控制台重新复制。"
          );
        }
        if (code >= 40000 && code < 50000) {
          return notificationFailure(
            String(code),
            "Server酱拒绝了通知参数，请检查 SendKey 和消息内容。"
          );
        }
      },
      isRateLimited: (code) => code === 429,
    },
    {
      url: SERVERCHAN_API_BASE,
      secret: isValidServerChanSendKey(options.sendKey) ? options.sendKey : "",
      fetch: options.fetch,
      now: options.now,
    }
  );

if (import.meta.main) {
  await serveNotificationWebhook(
    "outcomego-serverchan-notify",
    createServerChanWebhook({ sendKey: process.env.SERVERCHAN_SENDKEY ?? "" })
  );
}
