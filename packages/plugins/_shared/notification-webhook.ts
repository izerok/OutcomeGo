import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  PLUGIN_NOTIFICATION_CATEGORIES,
  type PluginNotificationDeliveryInput,
  type PluginNotificationDeliveryResult,
} from "@outcomego/plugin-sdk";
import { createToolValidator } from "@outcomego/plugin-sdk/json-schema";

type Notification = PluginNotificationDeliveryInput["notification"];
type DeliveryResult = PluginNotificationDeliveryResult;
type WebhookFetch = (url: URL, init: RequestInit) => Promise<Response>;

export const DELIVER_TOOL = "deliver_notification";
const SENT = { status: "sent" } as const;
const HTTP_TIMEOUT_MS = 10_000;
const HTTP_REJECTION_MESSAGES: Readonly<Record<number, string>> = {
  404: "找不到群机器人的 Webhook，请重新复制官方地址。",
  410: "群机器人的 Webhook 已失效，请重新复制官方地址。",
  413: "群通知超出了平台的报文大小限制。",
  415: "平台拒绝了群通知的报文类型。",
};

const deliverySchema = {
  type: "object",
  properties: {
    deliveryId: { type: "string" },
    notification: {
      type: "object",
      properties: {
        category: { type: "string", enum: [...PLUGIN_NOTIFICATION_CATEGORIES, "test"] },
        title: { type: "string" },
        body: { type: "string" },
        occurredAt: { type: "string" },
      },
      required: ["category", "title", "body", "occurredAt"],
      additionalProperties: false,
    },
  },
  required: ["deliveryId", "notification"],
  additionalProperties: false,
} as const;

const validateDelivery = createToolValidator(deliverySchema);

export function notificationFailure(
  code: string,
  message: string,
  retryable = false,
  retryAfterSeconds?: number
): DeliveryResult {
  return {
    status: "failed",
    code,
    message,
    retryable,
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
  };
}

export function parseWebhookUrl(value: string): URL | null {
  // Require a direct HTTPS authority and reject fragments and URL parser cleanup of input.
  if (!/^https:\/\/[a-z0-9.]+(?::443)?\//i.test(value) || /[\s#\\\p{Cc}]/u.test(value)) return null;
  return URL.parse(value);
}

export function isLocalNotificationHost(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/^::ffff:/, "");
  if (host === "localhost" || host.endsWith(".local")) return true;
  if (/^127\./.test(host) || host === "::1") return true;
  if (/^10\./.test(host) || /^192\.168\./.test(host)) return true;
  // IPv6 unique-local (fc00::/7) self-hosted addresses. Link-local and
  // cloud-metadata addresses (169.254.0.0/16, fe80::/10) deliberately stay
  // non-local so plain HTTP to them is rejected.
  if (/^f[cd][0-9a-f]{2}:/.test(host)) return true;
  const match = /^172\.(\d+)\./.exec(host);
  return match !== null && Number(match[1]) >= 16 && Number(match[1]) <= 31;
}

/**
 * Resolve a user-configured notification server (official or self-hosted) to
 * its delivery endpoint. Public servers must use HTTPS because the request
 * carries a secret; plain HTTP is only accepted for local-network addresses
 * where self-hosted instances commonly run without TLS.
 */
export function parseNotificationServerUrl(
  value: string,
  options: { defaultUrl?: string; pathSuffix?: string } = {}
): URL | null {
  const trimmed = value.trim() || options.defaultUrl || "";
  if (!trimmed || /[\s#\\\p{Cc}]/u.test(trimmed)) return null;
  const url = URL.parse(trimmed);
  if (!url || url.username || url.password || url.search) return null;
  if (url.protocol === "http:") {
    if (!isLocalNotificationHost(url.hostname)) return null;
  } else if (url.protocol !== "https:") {
    return null;
  }
  const suffix = options.pathSuffix ?? "";
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = suffix && !path.endsWith(suffix) ? `${path}${suffix}` : path || "/";
  return url;
}

export type NotificationRateLimit = { count: number; windowMs: number };

/** Rolling-window attempt limiter shared by webhook and non-webhook channels. */
export function createDeliveryRateLimiter(
  limits: readonly NotificationRateLimit[],
  now: () => number = Date.now
) {
  const attempts: number[] = [];
  const longestWindow = Math.max(...limits.map(({ windowMs }) => windowMs));
  let blockedUntil = 0;
  return {
    /** Record an attempt, or return the seconds to wait before retrying. */
    acquire(timestamp = now()): number | null {
      while (attempts.length && attempts[0]! <= timestamp - longestWindow) attempts.shift();
      let availableAt = blockedUntil;
      for (const { count, windowMs } of limits) {
        const oldest = attempts[attempts.length - count];
        if (oldest !== undefined) availableAt = Math.max(availableAt, oldest + windowMs);
      }
      if (availableAt > timestamp) return Math.ceil((availableAt - timestamp) / 1000);
      attempts.push(timestamp);
      return null;
    },
    block(seconds: number, from = now()) {
      blockedUntil = Math.max(blockedUntil, from + seconds * 1000);
    },
  };
}

type WebhookOptions = {
  url: string;
  secret: string;
  fetch?: WebhookFetch;
  now?: () => number;
};

type NotificationWebhook = {
  parseUrl(value: string): URL | null;
  invalidUrlMessage: string;
  /** Response code that means delivered. Defaults to 0 (Feishu/DingTalk); Bark uses 200. */
  successCode?: number;
  /**
   * The platform confirms delivery with a bare HTTP success (no code field),
   * e.g. Discord 204 or Gotify/ntfy returning the created message object.
   * Error bodies still go through responseCode/responseFailure.
   */
  successOnHttpOk?: boolean;
  missingSecretMessage?: string;
  rateLimitedMessage?: string;
  unavailableMessage?: string;
  unconfirmedMessage?: string;
  timeoutMessage?: string;
  networkMessage?: string;
  httpMessages?: Readonly<Record<number, string>>;
  limits: readonly NotificationRateLimit[];
  rateLimitDelaySeconds: number;
  request(url: URL, secret: string, notification: Notification, timestampMs: number): object;
  headers?(secret: string, notification: Notification): Record<string, string>;
  responseCode(body: Record<string, unknown>): number | undefined;
  responseFailure(code: number, body: Record<string, unknown>): DeliveryResult | undefined;
  isRateLimited(code: number): boolean;
  /** Platform-provided retry delay from the response body, e.g. Telegram parameters.retry_after. */
  retryAfterSeconds?(body: Record<string, unknown>): number | undefined;
};

function retryAfter(header: string | null, now: number): number | undefined {
  if (header === null) return;
  const seconds = /^\d+$/.test(header)
    ? Number(header)
    : Math.ceil((Date.parse(header) - now) / 1000);
  if (Number.isSafeInteger(seconds)) return Math.min(86_400, Math.max(1, seconds));
}

export function createNotificationWebhook(provider: NotificationWebhook, options: WebhookOptions) {
  const webhookUrl = provider.parseUrl(options.url);
  const send = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const limiter = createDeliveryRateLimiter(provider.limits, now);

  return async (
    input: PluginNotificationDeliveryInput,
    signal?: AbortSignal
  ): Promise<DeliveryResult> => {
    if (!webhookUrl) return notificationFailure("invalid_webhook_url", provider.invalidUrlMessage);
    if (!options.secret.trim())
      return notificationFailure(
        "missing_signing_secret",
        provider.missingSecretMessage ?? "请填写群机器人的签名密钥。"
      );

    const timestamp = now();
    const waitSeconds = limiter.acquire(timestamp);
    if (waitSeconds !== null) {
      return notificationFailure(
        "rate_limited",
        provider.rateLimitedMessage ?? "已达到群机器人的发送频率限制。",
        true,
        waitSeconds
      );
    }

    const url = new URL(webhookUrl);
    const timeout = AbortSignal.timeout(HTTP_TIMEOUT_MS);
    try {
      const response = await send(url, {
        method: "POST",
        body: JSON.stringify(provider.request(url, options.secret, input.notification, timestamp)),
        headers: {
          "Content-Type": "application/json",
          ...provider.headers?.(options.secret, input.notification),
        },
        redirect: "manual",
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      });

      function rateLimited(code: string, body?: Record<string, unknown>): DeliveryResult {
        const receivedAt = now();
        const fromBody = body ? provider.retryAfterSeconds?.(body) : undefined;
        const delay =
          retryAfter(response.headers.get("Retry-After"), receivedAt) ??
          (fromBody !== undefined && Number.isSafeInteger(fromBody)
            ? Math.min(86_400, Math.max(1, fromBody))
            : undefined) ??
          provider.rateLimitDelaySeconds;
        limiter.block(delay, receivedAt);
        return notificationFailure(
          code,
          provider.rateLimitedMessage ?? "平台限制了群机器人的发送频率。",
          true,
          delay
        );
      }

      if (response.status === 429) {
        let body: unknown;
        try {
          body = await response.json();
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
        }
        const data =
          body && typeof body === "object" && !Array.isArray(body)
            ? (body as Record<string, unknown>)
            : undefined;
        return rateLimited("http_429", data);
      }
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        return notificationFailure("invalid_webhook_url", provider.invalidUrlMessage);
      }
      if (response.status >= 500 || response.status === 408) {
        await response.body?.cancel();
        return notificationFailure(
          "http_" + response.status,
          provider.unavailableMessage ?? "平台暂时无法接收群通知。",
          true
        );
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
      if (body && typeof body === "object" && !Array.isArray(body)) {
        const data = body as Record<string, unknown>;
        const code = provider.responseCode(data);
        if (typeof code === "number" && Number.isSafeInteger(code)) {
          const successCode = provider.successCode ?? 0;
          if (response.ok && code === successCode) return SENT;
          if (code !== successCode) {
            if (provider.isRateLimited(code)) return rateLimited(String(code), data);
            const failure = provider.responseFailure(code, data);
            if (failure) return failure;
            const message =
              provider.httpMessages?.[response.status] ?? HTTP_REJECTION_MESSAGES[response.status];
            return message
              ? notificationFailure(String(code), message)
              : notificationFailure(
                  String(code),
                  provider.unconfirmedMessage ?? "平台返回了未识别的错误，暂时无法确认投递结果。",
                  true
                );
          }
        }
      }

      if (response.ok && provider.successOnHttpOk) return SENT;
      if (!response.ok) {
        const message =
          provider.httpMessages?.[response.status] ?? HTTP_REJECTION_MESSAGES[response.status];
        return message
          ? notificationFailure("http_" + response.status, message)
          : notificationFailure(
              "http_" + response.status,
              provider.unconfirmedMessage ?? "暂时无法确认平台是否接收了群通知。",
              true
            );
      }
      return notificationFailure(
        "invalid_webhook_response",
        provider.unconfirmedMessage ?? "无法确认平台是否接收了群通知。",
        true
      );
    } catch {
      return timeout.aborted
        ? notificationFailure(
            "webhook_timeout",
            provider.timeoutMessage ?? "群通知请求超时。",
            true
          )
        : notificationFailure(
            "webhook_network_error",
            provider.networkMessage ?? "无法连接群机器人的 Webhook。",
            true
          );
    }
  };
}

export async function serveNotificationWebhook(
  name: string,
  deliver: ReturnType<typeof createNotificationWebhook>
) {
  const server = new Server({ name, version: "0.1.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: DELIVER_TOOL,
        description: "Deliver an OutcomeGo notification to the configured group webhook.",
        _meta: { "outcomego/hostOnly": true, "openteam/hostOnly": true },
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
        inputSchema: deliverySchema,
      },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
    if (params.name !== DELIVER_TOOL || !validateDelivery(params.arguments ?? {}).valid) {
      return {
        isError: true,
        content: [{ type: "text", text: "Invalid notification tool call." }],
      };
    }
    const result = await deliver(
      params.arguments as unknown as PluginNotificationDeliveryInput,
      signal
    );
    return {
      structuredContent: result,
      content: [{ type: "text", text: JSON.stringify(result) }],
    };
  });
  await server.connect(new StdioServerTransport());
}
