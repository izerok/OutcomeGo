import {
  createNotificationWebhook,
  notificationFailure,
  serveNotificationWebhook,
} from "../../_shared/notification-webhook";

export const WECOM_WEBHOOK_BASE = "https://qyapi.weixin.qq.com/cgi-bin/webhook/send";

export interface WeComOptions {
  webhookKey: string;
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
  now?: () => number;
}

export function isValidWeComWebhookKey(value: string): boolean {
  return /^[A-Za-z0-9_-]{8,128}$/.test(value.trim());
}

export const createWeComWebhook = (options: WeComOptions) =>
  createNotificationWebhook(
    {
      parseUrl: () => new URL(WECOM_WEBHOOK_BASE),
      invalidUrlMessage: "企业微信群机器人配置无效。",
      missingSecretMessage:
        "企业微信群机器人 webhook key 缺失或格式不对，请从群机器人设置里重新复制。",
      rateLimitedMessage: "已达到企业微信群机器人的发送频率限制。",
      unavailableMessage: "企业微信暂时无法接收群通知。",
      unconfirmedMessage: "暂时无法确认企业微信是否接收了群通知。",
      timeoutMessage: "企业微信群通知请求超时。",
      networkMessage: "无法连接企业微信群机器人 Webhook。",
      limits: [{ count: 20, windowMs: 60_000 }],
      rateLimitDelaySeconds: 60,
      request(url, secret, { title, body }) {
        url.searchParams.set("key", secret.trim());
        // WeCom text content is capped at 2048 bytes.
        const full = body ? `${title}\n\n${body}` : title;
        let content = full;
        while (new TextEncoder().encode(content).length > 2048) content = content.slice(0, -16);
        return { msgtype: "text", text: { content } };
      },
      responseCode(body) {
        return typeof body.errcode === "number" ? body.errcode : undefined;
      },
      responseFailure(code) {
        if (code === 93000) {
          return notificationFailure(
            String(code),
            "企业微信群机器人 webhook key 无效，请从群机器人设置里重新复制。"
          );
        }
        if (code === 40058 || code === 40008) {
          return notificationFailure(String(code), "企业微信拒绝了群通知参数。");
        }
      },
      isRateLimited: (code) => code === 45009,
    },
    {
      url: WECOM_WEBHOOK_BASE,
      secret: isValidWeComWebhookKey(options.webhookKey) ? options.webhookKey : "",
      fetch: options.fetch,
      now: options.now,
    }
  );

if (import.meta.main) {
  await serveNotificationWebhook(
    "outcomego-wecom-notify",
    createWeComWebhook({ webhookKey: process.env.WECOM_WEBHOOK_KEY ?? "" })
  );
}
