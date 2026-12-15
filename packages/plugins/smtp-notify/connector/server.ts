import nodemailer from "nodemailer";
import type {
  PluginNotificationDeliveryInput,
  PluginNotificationDeliveryResult,
} from "@outcomego/plugin-sdk";
import {
  createDeliveryRateLimiter,
  isLocalNotificationHost,
  notificationFailure,
  serveNotificationWebhook,
} from "../../_shared/notification-webhook";

export type SmtpTlsMode = "starttls" | "ssl" | "none";

export interface SmtpOptions {
  host: string;
  port?: string;
  username?: string;
  password?: string;
  from: string;
  to: string;
  tls?: string;
  now?: () => number;
  /** Injectable for tests; defaults to the same nodemailer transport the email plugin uses. */
  createTransport?: typeof nodemailer.createTransport;
}

const EMAIL_PATTERN = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

export function parseSmtpConfig(
  options: SmtpOptions
):
  | {
      ok: true;
      host: string;
      port: number;
      tls: SmtpTlsMode;
      username?: string;
      password?: string;
      from: string;
      to: string;
    }
  | { ok: false; message: string } {
  const host = options.host.trim();
  if (!/^[A-Za-z0-9.-]+$/.test(host) || !host.includes(".")) {
    return { ok: false, message: "SMTP 服务器地址无效，请填写邮件服务商提供的 SMTP 主机名。" };
  }
  const tls = (options.tls?.trim() || "starttls") as SmtpTlsMode;
  if (!["starttls", "ssl", "none"].includes(tls)) {
    return { ok: false, message: "SMTP 加密方式无效，请选择 starttls、ssl 或 none。" };
  }
  const portText = options.port?.trim() || (tls === "ssl" ? "465" : "587");
  const port = /^\d+$/.test(portText) ? Number(portText) : NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, message: "SMTP 端口无效，请填写 1 到 65535 之间的数字。" };
  }
  const from = options.from.trim();
  const to = options.to.trim();
  if (!EMAIL_PATTERN.test(from) || !EMAIL_PATTERN.test(to)) {
    return { ok: false, message: "发件人或收件人邮箱地址格式不对。" };
  }
  const username = options.username?.trim() || undefined;
  const password = options.password || undefined;
  if (username && !password) {
    return {
      ok: false,
      message: "已填写 SMTP 用户名，还需要填写密码（多数服务商要求使用授权码或应用专用密码）。",
    };
  }
  if (tls === "none" && password && !isLocalNotificationHost(host)) {
    return {
      ok: false,
      message:
        "加密方式为 none 时密码会明文传输，只允许用于局域网 SMTP 服务器；公网服务器请选择 starttls 或 ssl。",
    };
  }
  return { ok: true, host, port, tls, username, password, from, to };
}

type SmtpError = { code?: string; responseCode?: number };

export function classifySmtpError(error: unknown): PluginNotificationDeliveryResult {
  const { code, responseCode } = (error ?? {}) as SmtpError;
  if (code === "EAUTH" || responseCode === 535) {
    return notificationFailure(
      "smtp_auth_failed",
      "SMTP 登录失败，请检查用户名和密码（多数服务商要求使用授权码或应用专用密码）。"
    );
  }
  if (code === "EENVELOPE" || responseCode === 550 || responseCode === 553) {
    return notificationFailure(
      "smtp_envelope_rejected",
      "邮件服务器拒绝了发件人或收件人地址，请检查后重试。"
    );
  }
  if (code === "ECONNECTION" || code === "ETIMEDOUT" || code === "ESOCKET" || code === "EDNS") {
    return notificationFailure(
      "smtp_connection_failed",
      "无法连接 SMTP 服务器，请检查主机、端口和加密方式。",
      true
    );
  }
  if (typeof responseCode === "number" && responseCode >= 400 && responseCode < 500) {
    return notificationFailure(
      "smtp_temporary_rejection",
      "邮件服务器暂时拒绝了通知，稍后会重试。",
      true
    );
  }
  // Never echo the raw transport error: it can contain the username or host details.
  return notificationFailure(
    "smtp_send_failed",
    "邮件通知发送失败，暂时无法确认邮件服务器是否接收。",
    true
  );
}

export const createSmtpDeliver = (options: SmtpOptions) => {
  const config = parseSmtpConfig(options);
  const now = options.now ?? Date.now;
  const limiter = createDeliveryRateLimiter([{ count: 30, windowMs: 60_000 }], now);
  const createTransport = options.createTransport ?? nodemailer.createTransport;

  return async (
    input: PluginNotificationDeliveryInput
  ): Promise<PluginNotificationDeliveryResult> => {
    if (!config.ok) return notificationFailure("invalid_smtp_config", config.message);
    const waitSeconds = limiter.acquire(now());
    if (waitSeconds !== null) {
      return notificationFailure(
        "rate_limited",
        "已达到邮件通知的发送频率限制。",
        true,
        waitSeconds
      );
    }
    const transport = createTransport({
      host: config.host,
      port: config.port,
      secure: config.tls === "ssl",
      requireTLS: config.tls === "starttls",
      ...(config.username ? { auth: { user: config.username, pass: config.password } } : {}),
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
    });
    try {
      const info = await transport.sendMail({
        from: config.from,
        to: config.to,
        subject: input.notification.title.replace(/[\r\n]+/g, " ").slice(0, 200),
        text: input.notification.body,
      });
      if (info.rejected.length > 0 && info.accepted.length === 0) {
        return notificationFailure(
          "smtp_envelope_rejected",
          "邮件服务器拒绝了收件人地址，请检查后重试。"
        );
      }
      return { status: "sent" };
    } catch (error) {
      return classifySmtpError(error);
    } finally {
      transport.close();
    }
  };
};

if (import.meta.main) {
  await serveNotificationWebhook(
    "outcomego-smtp-notify",
    createSmtpDeliver({
      host: process.env.SMTP_HOST ?? "",
      port: process.env.SMTP_PORT,
      username: process.env.SMTP_USERNAME,
      password: process.env.SMTP_PASSWORD,
      from: process.env.SMTP_FROM ?? "",
      to: process.env.SMTP_TO ?? "",
      tls: process.env.SMTP_TLS,
    })
  );
}
