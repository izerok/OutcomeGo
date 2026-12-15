import {
  createNotificationWebhook,
  notificationFailure,
  serveNotificationWebhook,
} from "../../_shared/notification-webhook";

export const TELEGRAM_API_BASE = "https://api.telegram.org";

export interface TelegramOptions {
  botToken: string;
  chatId: string;
  proxyUrl?: string;
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
  now?: () => number;
}

export function isValidTelegramBotToken(value: string): boolean {
  return /^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(value.trim());
}

export function isValidTelegramChatId(value: string): boolean {
  const trimmed = value.trim();
  return /^-?\d+$/.test(trimmed) || /^@[A-Za-z0-9_]{5,}$/.test(trimmed);
}

export function isValidTelegramProxyUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (/[\s#\\\p{Cc}]/u.test(trimmed)) return false;
  const url = URL.parse(trimmed);
  return (
    url !== null &&
    ["http:", "https:", "socks5:", "socks5h:"].includes(url.protocol) &&
    !!url.hostname
  );
}

export const createTelegramWebhook = (options: TelegramOptions) => {
  const chatId = options.chatId.trim();
  const proxyUrl = options.proxyUrl?.trim() || undefined;
  const baseFetch = options.fetch ?? fetch;
  // Bun's fetch accepts a per-request proxy; the connector always runs under Bun.
  const send = proxyUrl
    ? (url: URL, init: RequestInit) => baseFetch(url, { ...init, proxy: proxyUrl } as RequestInit)
    : options.fetch;
  return createNotificationWebhook(
    {
      parseUrl() {
        if (!isValidTelegramProxyUrl(proxyUrl ?? "")) return null;
        if (!isValidTelegramChatId(chatId)) return null;
        return new URL(TELEGRAM_API_BASE);
      },
      invalidUrlMessage:
        "Telegram 配置无效：chat ID 须为数字（群聊为负数）或 @频道名；代理地址须为 http/https/socks5 地址。",
      missingSecretMessage: "Telegram bot token 缺失或格式不对，请从 @BotFather 重新复制。",
      rateLimitedMessage: "已达到 Telegram 的发送频率限制。",
      unavailableMessage: "Telegram 暂时无法接收消息。",
      unconfirmedMessage: "暂时无法确认 Telegram 是否接收了消息。",
      timeoutMessage: "Telegram 请求超时，请检查网络或代理设置。",
      networkMessage: "无法连接 Telegram，请检查网络或代理设置。",
      httpMessages: {
        401: "Telegram bot token 无效，请从 @BotFather 重新复制。",
        403: "Telegram 拒绝了发送：bot 可能已被移出群聊或被用户屏蔽。",
        404: "Telegram bot token 无效，请从 @BotFather 重新复制。",
      },
      // Telegram allows about one message per second to the same chat.
      limits: [
        { count: 1, windowMs: 1_000 },
        { count: 20, windowMs: 60_000 },
      ],
      rateLimitDelaySeconds: 60,
      request(url, secret, { title, body }) {
        url.pathname = `/bot${secret.trim()}/sendMessage`;
        return {
          chat_id: /^-?\d+$/.test(chatId) ? Number(chatId) : chatId,
          text: (body ? `${title}\n\n${body}` : title).slice(0, 4096),
          disable_web_page_preview: true,
        };
      },
      responseCode(body) {
        if (body.ok === true) return 0;
        return typeof body.error_code === "number" ? body.error_code : undefined;
      },
      responseFailure(code, body) {
        const detail = typeof body.description === "string" ? body.description : "";
        if (code === 401 || code === 404) {
          return notificationFailure(
            String(code),
            "Telegram bot token 无效，请从 @BotFather 重新复制。"
          );
        }
        if (code === 400 && /chat not found/i.test(detail)) {
          return notificationFailure(
            String(code),
            "找不到这个 Telegram chat：请先给 bot 发一条消息（群聊先把 bot 拉进群），再核对 chat ID。"
          );
        }
        if (code === 400) {
          return notificationFailure(String(code), "Telegram 拒绝了消息参数，请检查 chat ID。");
        }
        if (code === 403) {
          return notificationFailure(
            String(code),
            "Telegram 拒绝了发送：bot 可能已被移出群聊或被用户屏蔽。"
          );
        }
      },
      isRateLimited: (code) => code === 429,
      retryAfterSeconds(body) {
        const parameters = body.parameters;
        if (parameters && typeof parameters === "object" && !Array.isArray(parameters)) {
          const retryAfter = (parameters as Record<string, unknown>).retry_after;
          if (typeof retryAfter === "number") return retryAfter;
        }
        return undefined;
      },
    },
    {
      url: TELEGRAM_API_BASE,
      secret: isValidTelegramBotToken(options.botToken) ? options.botToken : "",
      fetch: send,
      now: options.now,
    }
  );
};

if (import.meta.main) {
  await serveNotificationWebhook(
    "outcomego-telegram-notify",
    createTelegramWebhook({
      botToken: process.env.TELEGRAM_BOT_TOKEN ?? "",
      chatId: process.env.TELEGRAM_CHAT_ID ?? "",
      proxyUrl: process.env.TELEGRAM_PROXY_URL,
    })
  );
}
