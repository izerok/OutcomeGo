import {
  createNotificationWebhook,
  notificationFailure,
  serveNotificationWebhook,
} from "../../_shared/notification-webhook";

export const PUSHPLUS_SEND_URL = "https://www.pushplus.plus/send";

export interface PushPlusOptions {
  token: string;
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
  now?: () => number;
}

export const createPushPlusWebhook = (options: PushPlusOptions) =>
  createNotificationWebhook(
    {
      parseUrl: () => new URL(PUSHPLUS_SEND_URL),
      invalidUrlMessage: "PushPlus 配置无效。",
      successCode: 200,
      missingSecretMessage: "PushPlus token 缺失，请在 PushPlus 个人中心重新复制。",
      rateLimitedMessage: "已达到 PushPlus 的发送频率限制。",
      unavailableMessage: "PushPlus 暂时无法接收通知。",
      unconfirmedMessage: "暂时无法确认 PushPlus 是否接收了通知。",
      timeoutMessage: "PushPlus 请求超时。",
      networkMessage: "无法连接 PushPlus。",
      limits: [{ count: 30, windowMs: 60_000 }],
      rateLimitDelaySeconds: 60,
      request(_url, secret, { title, body }) {
        return { token: secret.trim(), title, content: body, template: "txt" };
      },
      responseCode(body) {
        return typeof body.code === "number" ? body.code : undefined;
      },
      responseFailure(code, body) {
        const detail = typeof body.msg === "string" ? body.msg : "";
        if (code === 401 || code === 403 || /token/i.test(detail)) {
          return notificationFailure(
            String(code),
            "PushPlus token 无效，请在 PushPlus 个人中心重新复制。"
          );
        }
        if (code === 400) {
          return notificationFailure(String(code), "PushPlus 拒绝了通知参数。");
        }
      },
      isRateLimited: (code) => code === 429,
    },
    {
      url: PUSHPLUS_SEND_URL,
      secret: options.token,
      fetch: options.fetch,
      now: options.now,
    }
  );

if (import.meta.main) {
  await serveNotificationWebhook(
    "outcomego-pushplus-notify",
    createPushPlusWebhook({ token: process.env.PUSHPLUS_TOKEN ?? "" })
  );
}
