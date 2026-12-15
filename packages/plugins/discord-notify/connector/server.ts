import {
  createNotificationWebhook,
  notificationFailure,
  parseWebhookUrl,
  serveNotificationWebhook,
} from "../../_shared/notification-webhook";

export interface DiscordOptions {
  webhookUrl: string;
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
  now?: () => number;
}

/** Accept only official Discord webhook URLs; the URL itself carries the token. */
export function parseDiscordWebhookUrl(value: string): URL | null {
  const url = parseWebhookUrl(value.trim());
  if (!url) return null;
  if (!/^(canary\.|ptb\.)?discord(app)?\.com$/.test(url.hostname)) return null;
  if (!/^\/api\/webhooks\/\d+\/[A-Za-z0-9_-]+$/.test(url.pathname)) return null;
  if (url.search) return null;
  return url;
}

export const createDiscordWebhook = (options: DiscordOptions) =>
  createNotificationWebhook(
    {
      parseUrl: parseDiscordWebhookUrl,
      invalidUrlMessage:
        "请填写 Discord 频道设置里复制的官方 Webhook 地址（https://discord.com/api/webhooks/...）。",
      // Discord confirms with a bare 204; error bodies carry a code.
      successOnHttpOk: true,
      rateLimitedMessage: "已达到 Discord Webhook 的发送频率限制。",
      unavailableMessage: "Discord 暂时无法接收通知。",
      unconfirmedMessage: "暂时无法确认 Discord 是否接收了通知。",
      timeoutMessage: "Discord 请求超时。",
      networkMessage: "无法连接 Discord，请检查网络。",
      httpMessages: {
        401: "Discord Webhook 地址无效，请在频道设置里重新复制。",
        403: "Discord 拒绝了这个 Webhook，请在频道设置里重新复制。",
        404: "Discord Webhook 不存在或已被删除，请在频道设置里重新复制。",
        413: "Discord 通知超出了报文大小限制。",
      },
      limits: [
        { count: 5, windowMs: 2_000 },
        { count: 30, windowMs: 60_000 },
      ],
      rateLimitDelaySeconds: 60,
      request(_url, _secret, { title, body }) {
        const content = body ? `**${title}**\n${body}` : `**${title}**`;
        // Never let notification text ping @everyone/@here/roles/users.
        return {
          content: content.slice(0, 2000),
          username: "OutcomeGo",
          allowed_mentions: { parse: [] },
        };
      },
      responseCode(body) {
        return typeof body.code === "number" ? body.code : undefined;
      },
      responseFailure(code) {
        if (code === 10015) {
          return notificationFailure(
            String(code),
            "Discord Webhook 不存在或已被删除，请在频道设置里重新复制。"
          );
        }
        if (code === 50035) {
          return notificationFailure(String(code), "Discord 拒绝了通知参数。");
        }
      },
      isRateLimited: (code) => code === 429,
      retryAfterSeconds(body) {
        return typeof body.retry_after === "number" ? Math.ceil(body.retry_after) : undefined;
      },
    },
    {
      url: options.webhookUrl,
      // The webhook URL is the secret; the shared sender only needs a
      // non-empty marker here because the token travels inside the URL.
      secret: "discord-webhook",
      fetch: options.fetch,
      now: options.now,
    }
  );

if (import.meta.main) {
  await serveNotificationWebhook(
    "outcomego-discord-notify",
    createDiscordWebhook({ webhookUrl: process.env.DISCORD_WEBHOOK_URL ?? "" })
  );
}
