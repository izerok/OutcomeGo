import {
  createNotificationWebhook,
  notificationFailure,
  parseNotificationServerUrl,
  serveNotificationWebhook,
} from "../../_shared/notification-webhook";

export const NTFY_DEFAULT_SERVER = "https://ntfy.sh";

export interface NtfyOptions {
  topic: string;
  serverUrl?: string;
  accessToken?: string;
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
  now?: () => number;
}

/** Resolve the configured ntfy server to its JSON publish endpoint. */
export function parseNtfyServerUrl(value: string): URL | null {
  return parseNotificationServerUrl(value, { defaultUrl: NTFY_DEFAULT_SERVER });
}

export function isValidNtfyTopic(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(value.trim());
}

export const createNtfyWebhook = (options: NtfyOptions) => {
  const topic = options.topic.trim();
  const accessToken = options.accessToken?.trim() || undefined;
  return createNotificationWebhook(
    {
      parseUrl: parseNtfyServerUrl,
      invalidUrlMessage:
        "ntfy 服务器地址无效：留空使用官方 https://ntfy.sh，或填写自建 ntfy 服务器地址（公网须 HTTPS，局域网可用 HTTP）。",
      // ntfy confirms with the created message object; error bodies carry a code.
      successOnHttpOk: true,
      missingSecretMessage:
        "ntfy topic 缺失或格式不对：只能包含字母、数字、下划线和连字符，最长 64 个字符。",
      rateLimitedMessage: "已达到 ntfy 推送的发送频率限制。",
      unavailableMessage: "ntfy 服务器暂时无法接收推送。",
      unconfirmedMessage: "暂时无法确认 ntfy 服务器是否接收了推送。",
      timeoutMessage: "ntfy 推送请求超时。",
      networkMessage: "无法连接 ntfy 服务器，请检查服务器地址。",
      httpMessages: {
        401: "ntfy 服务器要求登录，请填写访问令牌或检查 topic 权限。",
        403: "ntfy 服务器拒绝了这个 topic，请检查访问令牌和 topic 权限。",
        404: "ntfy 服务器地址不对（找不到发布接口），请检查服务器地址。",
        413: "ntfy 推送超出了服务器的报文大小限制。",
      },
      limits: [{ count: 30, windowMs: 60_000 }],
      rateLimitDelaySeconds: 60,
      request(_url, _secret, { category, title, body }) {
        return {
          topic,
          title,
          message: body,
          priority: category === "action" ? 4 : 3,
        };
      },
      headers(): Record<string, string> {
        return accessToken ? { Authorization: `Bearer ${accessToken}` } : {};
      },
      responseCode(body) {
        return typeof body.code === "number" ? body.code : undefined;
      },
      responseFailure(code) {
        if (code >= 40100 && code < 40200) {
          return notificationFailure(
            String(code),
            "ntfy 服务器要求登录，请填写访问令牌或检查 topic 权限。"
          );
        }
        if (code >= 40300 && code < 40400) {
          return notificationFailure(
            String(code),
            "ntfy 服务器拒绝了这个 topic，请检查访问令牌和 topic 权限。"
          );
        }
        if (code >= 40000 && code < 40100) {
          return notificationFailure(
            String(code),
            "ntfy 服务器拒绝了推送参数，请检查 topic 名称。"
          );
        }
      },
      isRateLimited: (code) => code >= 42900 && code < 43000,
    },
    {
      url: options.serverUrl ?? "",
      // The topic name is the only credential on a public server, so it is
      // handled as the secret; a malformed topic fails before any request.
      secret: isValidNtfyTopic(topic) ? topic : "",
      fetch: options.fetch,
      now: options.now,
    }
  );
};

if (import.meta.main) {
  await serveNotificationWebhook(
    "outcomego-ntfy-notify",
    createNtfyWebhook({
      topic: process.env.NTFY_TOPIC ?? "",
      serverUrl: process.env.NTFY_SERVER_URL,
      accessToken: process.env.NTFY_ACCESS_TOKEN,
    })
  );
}
