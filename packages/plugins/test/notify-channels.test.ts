import { describe, expect, test } from "bun:test";
import {
  fieldsForConnector,
  validateValues,
  type PluginNotificationDeliveryInput,
} from "@outcomego/plugin-sdk";
import { createBarkWebhook, parseBarkServerUrl } from "../bark-notify/connector/server";
import { createDiscordWebhook, parseDiscordWebhookUrl } from "../discord-notify/connector/server";
import { createGotifyWebhook, parseGotifyServerUrl } from "../gotify-notify/connector/server";
import { createNtfyWebhook, parseNtfyServerUrl } from "../ntfy-notify/connector/server";
import { createPushPlusWebhook } from "../pushplus-notify/connector/server";
import { createServerChanWebhook } from "../serverchan-notify/connector/server";
import {
  classifySmtpError,
  createSmtpDeliver,
  parseSmtpConfig,
} from "../smtp-notify/connector/server";
import { createTelegramWebhook } from "../telegram-notify/connector/server";
import { createWeComWebhook } from "../wecom-notify/connector/server";
import { pluginCatalog } from "../src";
import { pluginTranslations } from "../src/translations";

const TIMESTAMP = 1_796_000_123_456;
const delivery: PluginNotificationDeliveryInput = {
  deliveryId: "fixture-delivery",
  notification: {
    category: "test",
    title: "OutcomeGo 通知",
    body: "请打开 OutcomeGo 处理",
    occurredAt: "2026-11-30T00:00:00Z",
  },
};
const actionDelivery: PluginNotificationDeliveryInput = {
  ...delivery,
  notification: { ...delivery.notification, category: "action" },
};

type Captured = { url: string; headers: Record<string, string>; payload: unknown };

function stubFetch(reply: () => Response) {
  const captured: Captured[] = [];
  const fetch = async (url: URL, init: RequestInit) => {
    captured.push({
      url: url.href,
      headers: init.headers as Record<string, string>,
      payload: JSON.parse(init.body as string),
    });
    return reply();
  };
  return { captured, fetch };
}

function noFetch() {
  let calls = 0;
  return {
    callCount: () => calls,
    fetch: async (): Promise<Response> => {
      calls++;
      throw new Error("Unexpected HTTP request");
    },
  };
}

describe("ntfy notification delivery", () => {
  test("publishes JSON to the official server by default", async () => {
    const { captured, fetch } = stubFetch(() =>
      Response.json({ id: "abc", time: 1, event: "message", topic: "fixture-topic" })
    );
    const deliver = createNtfyWebhook({ topic: "fixture-topic", fetch });
    expect(await deliver(delivery)).toEqual({ status: "sent" });
    expect(captured).toEqual([
      {
        url: "https://ntfy.sh/",
        headers: { "Content-Type": "application/json" },
        payload: {
          topic: "fixture-topic",
          title: delivery.notification.title,
          message: delivery.notification.body,
          priority: 3,
        },
      },
    ]);
    const action = createNtfyWebhook({ topic: "fixture-topic", accessToken: "tk_fixture", fetch });
    expect(await action(actionDelivery)).toEqual({ status: "sent" });
    expect(captured[1]!.headers.Authorization).toBe("Bearer tk_fixture");
    expect(captured[1]!.payload).toMatchObject({ priority: 4 });
  });

  test("honors self-hosted servers and rejects unsafe addresses and topics", async () => {
    expect(parseNtfyServerUrl("")?.href).toBe("https://ntfy.sh/");
    expect(parseNtfyServerUrl("https://ntfy.example.test/")?.href).toBe(
      "https://ntfy.example.test/"
    );
    expect(parseNtfyServerUrl("http://192.168.1.10:8080")?.href).toBe("http://192.168.1.10:8080/");
    const blocked = noFetch();
    for (const serverUrl of ["http://ntfy.example.test", "https://user@ntfy.sh", "ftp://ntfy.sh"]) {
      const result = await createNtfyWebhook({
        topic: "fixture-topic",
        serverUrl,
        fetch: blocked.fetch,
      })(delivery);
      expect(result).toMatchObject({
        status: "failed",
        code: "invalid_webhook_url",
        retryable: false,
      });
    }
    for (const topic of ["", "has space", "topic/with/slash", "x".repeat(65)]) {
      const result = await createNtfyWebhook({ topic, fetch: blocked.fetch })(delivery);
      expect(result).toMatchObject({
        status: "failed",
        code: "missing_signing_secret",
        retryable: false,
      });
    }
    expect(blocked.callCount()).toBe(0);
  });

  test("classifies ntfy rejections without leaking the topic", async () => {
    const { fetch } = stubFetch(() =>
      Response.json({ code: 40301, http: 403, error: "forbidden fixture-topic" }, { status: 403 })
    );
    const result = await createNtfyWebhook({ topic: "fixture-topic", fetch })(delivery);
    expect(result).toMatchObject({ status: "failed", code: "40301", retryable: false });
    expect(JSON.stringify(result)).not.toContain("fixture-topic");
  });
});

describe("Bark notification delivery", () => {
  const KEY = "fixture-device-key-1234";

  test("posts to the official server by default with group and category level", async () => {
    const { captured, fetch } = stubFetch(() =>
      Response.json({ code: 200, message: "success" })
    );
    const deliver = createBarkWebhook({ deviceKey: KEY, fetch });
    expect(await deliver(delivery)).toEqual({ status: "sent" });
    expect(captured).toEqual([
      {
        url: "https://api.day.app/push",
        headers: { "Content-Type": "application/json" },
        payload: {
          device_key: KEY,
          title: delivery.notification.title,
          body: delivery.notification.body,
          group: "OutcomeGo",
          level: "active",
        },
      },
    ]);
    const action = createBarkWebhook({ deviceKey: KEY, group: "机器人", sound: "bell", fetch });
    expect(await action(actionDelivery)).toEqual({ status: "sent" });
    expect(captured[1]!.payload).toMatchObject({
      group: "机器人",
      sound: "bell",
      level: "timeSensitive",
    });
  });

  test("honors an explicit level and self-hosted server paths", async () => {
    expect(parseBarkServerUrl("")?.href).toBe("https://api.day.app/push");
    expect(parseBarkServerUrl("https://bark.example.test/")?.href).toBe(
      "https://bark.example.test/push"
    );
    expect(parseBarkServerUrl("https://example.test/bark")?.href).toBe(
      "https://example.test/bark/push"
    );
    expect(parseBarkServerUrl("https://example.test/bark/push")?.href).toBe(
      "https://example.test/bark/push"
    );
    expect(parseBarkServerUrl("http://192.168.1.10:8080")?.href).toBe(
      "http://192.168.1.10:8080/push"
    );
    const { captured, fetch } = stubFetch(() =>
      Response.json({ code: 200, message: "success" })
    );
    const deliver = createBarkWebhook({
      deviceKey: KEY,
      serverUrl: "https://example.test/bark",
      level: "passive",
      fetch,
    });
    expect(await deliver(delivery)).toEqual({ status: "sent" });
    expect(captured[0]!.url).toBe("https://example.test/bark/push");
    expect(captured[0]!.payload).toMatchObject({ level: "passive" });
  });

  test("rejects unsafe server addresses and malformed device keys before fetching", async () => {
    const blocked = noFetch();
    for (const serverUrl of [
      "http://bark.example.test",
      "https://user@api.day.app",
      "https://api.day.app?x=1",
      "https://api.day.app/#frag",
      "ftp://api.day.app",
      "not a url",
    ]) {
      const result = await createBarkWebhook({ deviceKey: KEY, serverUrl, fetch: blocked.fetch })(
        delivery
      );
      expect(result).toMatchObject({
        status: "failed",
        code: "invalid_webhook_url",
        retryable: false,
      });
      expect(JSON.stringify(result)).not.toContain(KEY);
    }
    for (const deviceKey of ["", "short", "has space in key", "key/with/slash"]) {
      const result = await createBarkWebhook({ deviceKey, fetch: blocked.fetch })(delivery);
      expect(result).toMatchObject({
        status: "failed",
        code: "missing_signing_secret",
        retryable: false,
      });
    }
    expect(blocked.callCount()).toBe(0);
  });

  test("classifies Bark rejections without leaking the device key", async () => {
    const invalid = stubFetch(() =>
      Response.json({ code: 400, message: "device key is invalid " + KEY }, { status: 400 })
    );
    const result = await createBarkWebhook({ deviceKey: KEY, fetch: invalid.fetch })(delivery);
    expect(result).toMatchObject({ status: "failed", code: "400", retryable: false });
    expect(result.status === "failed" && result.message).toContain("device key");
    expect(JSON.stringify(result)).not.toContain(KEY);

    const limited = stubFetch(() =>
      Response.json({ code: 429, message: "too many" }, { status: 429 })
    );
    const limitedResult = await createBarkWebhook({
      deviceKey: KEY,
      now: () => TIMESTAMP,
      fetch: limited.fetch,
    })(delivery);
    expect(limitedResult).toMatchObject({ code: "http_429", retryable: true });
  });
});

describe("Telegram notification delivery", () => {
  const TOKEN = "123456789:AAfixture-token-value-1234567890";

  test("sends sendMessage with numeric chat id and no link preview", async () => {
    const { captured, fetch } = stubFetch(() =>
      Response.json({ ok: true, result: { message_id: 1 } })
    );
    const deliver = createTelegramWebhook({ botToken: TOKEN, chatId: "-1001234567890", fetch });
    expect(await deliver(delivery)).toEqual({ status: "sent" });
    expect(captured[0]!.url).toBe(`https://api.telegram.org/bot${TOKEN}/sendMessage`);
    expect(captured[0]!.payload).toEqual({
      chat_id: -1001234567890,
      text: `${delivery.notification.title}\n\n${delivery.notification.body}`,
      disable_web_page_preview: true,
    });
    const channel = createTelegramWebhook({ botToken: TOKEN, chatId: "@fixture_channel", fetch });
    expect(await channel(delivery)).toEqual({ status: "sent" });
    expect(captured[1]!.payload).toMatchObject({ chat_id: "@fixture_channel" });
  });

  test("passes the proxy through to fetch and validates configuration first", async () => {
    const seen: unknown[] = [];
    const fetch = async (_url: URL, init: RequestInit) => {
      seen.push((init as { proxy?: string }).proxy);
      return Response.json({ ok: true, result: {} });
    };
    const deliver = createTelegramWebhook({
      botToken: TOKEN,
      chatId: "123456789",
      proxyUrl: "socks5://127.0.0.1:1080",
      fetch,
    });
    expect(await deliver(delivery)).toEqual({ status: "sent" });
    expect(seen).toEqual(["socks5://127.0.0.1:1080"]);

    const blocked = noFetch();
    for (const options of [
      { botToken: "not-a-token", chatId: "123456789" },
      { botToken: TOKEN, chatId: "not a chat" },
      { botToken: TOKEN, chatId: "123456789", proxyUrl: "ftp://127.0.0.1:21" },
    ]) {
      const result = await createTelegramWebhook({ ...options, fetch: blocked.fetch })(delivery);
      expect(result.status).toBe("failed");
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    }
    expect(blocked.callCount()).toBe(0);
  });

  test("classifies Telegram rejections and honors retry_after", async () => {
    const chatMissing = stubFetch(() =>
      Response.json(
        { ok: false, error_code: 400, description: "Bad Request: chat not found" },
        { status: 400 }
      )
    );
    const missing = await createTelegramWebhook({
      botToken: TOKEN,
      chatId: "123456789",
      fetch: chatMissing.fetch,
    })(delivery);
    expect(missing).toMatchObject({ status: "failed", code: "400", retryable: false });
    expect(missing.status === "failed" && missing.message).toContain("chat");
    expect(JSON.stringify(missing)).not.toContain(TOKEN);

    const unauthorized = stubFetch(() =>
      Response.json({ ok: false, error_code: 401, description: "Unauthorized" }, { status: 401 })
    );
    expect(
      await createTelegramWebhook({
        botToken: TOKEN,
        chatId: "123456789",
        fetch: unauthorized.fetch,
      })(delivery)
    ).toMatchObject({ status: "failed", code: "401", retryable: false });

    let now = TIMESTAMP;
    const limited = stubFetch(() =>
      Response.json(
        {
          ok: false,
          error_code: 429,
          description: "Too Many Requests",
          parameters: { retry_after: 17 },
        },
        { status: 429 }
      )
    );
    const deliver = createTelegramWebhook({
      botToken: TOKEN,
      chatId: "123456789",
      now: () => now,
      fetch: limited.fetch,
    });
    expect(await deliver(delivery)).toMatchObject({
      code: "http_429",
      retryable: true,
      retryAfterSeconds: 17,
    });
    now += 1000;
    expect(await deliver(delivery)).toMatchObject({
      code: "rate_limited",
      retryable: true,
      retryAfterSeconds: 16,
    });
    expect(limited.captured).toHaveLength(1);
  });
});

describe("WeCom group notification delivery", () => {
  const KEY = "693a91f6-7a1b-4bc4-97a0-0ec2sifa5aaa";

  test("posts text to the group robot webhook", async () => {
    const { captured, fetch } = stubFetch(() => Response.json({ errcode: 0, errmsg: "ok" }));
    expect(await createWeComWebhook({ webhookKey: KEY, fetch })(delivery)).toEqual({
      status: "sent",
    });
    expect(captured[0]!.url).toBe(`https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${KEY}`);
    expect(captured[0]!.payload).toEqual({
      msgtype: "text",
      text: { content: `${delivery.notification.title}\n\n${delivery.notification.body}` },
    });
  });

  test("classifies invalid key and rate limit without leaking the key", async () => {
    const invalid = stubFetch(() =>
      Response.json({ errcode: 93000, errmsg: `invalid webhook url ${KEY}` })
    );
    const result = await createWeComWebhook({ webhookKey: KEY, fetch: invalid.fetch })(delivery);
    expect(result).toMatchObject({ status: "failed", code: "93000", retryable: false });
    expect(JSON.stringify(result)).not.toContain(KEY);

    const limited = stubFetch(() =>
      Response.json({ errcode: 45009, errmsg: "api freq out of limit" })
    );
    expect(
      await createWeComWebhook({ webhookKey: KEY, now: () => TIMESTAMP, fetch: limited.fetch })(
        delivery
      )
    ).toMatchObject({ code: "45009", retryable: true, retryAfterSeconds: 60 });

    const blocked = noFetch();
    expect(
      await createWeComWebhook({ webhookKey: "bad key!", fetch: blocked.fetch })(delivery)
    ).toMatchObject({ status: "failed", code: "missing_signing_secret" });
    expect(blocked.callCount()).toBe(0);
  });
});

describe("Gotify notification delivery", () => {
  test("posts to the self-hosted server with the app token header", async () => {
    const { captured, fetch } = stubFetch(() =>
      Response.json({ id: 7, appid: 3, title: "t", message: "m", priority: 5 })
    );
    const deliver = createGotifyWebhook({
      serverUrl: "http://192.168.1.10:8080",
      appToken: "fixture-app-token",
      fetch,
    });
    expect(await deliver(delivery)).toEqual({ status: "sent" });
    expect(captured[0]!.url).toBe("http://192.168.1.10:8080/message");
    expect(captured[0]!.headers["X-Gotify-Key"]).toBe("fixture-app-token");
    expect(captured[0]!.payload).toEqual({
      title: delivery.notification.title,
      message: delivery.notification.body,
      priority: 5,
    });
    expect(
      await createGotifyWebhook({
        serverUrl: "https://gotify.example.test/gotify",
        appToken: "fixture-app-token",
        fetch,
      })(actionDelivery)
    ).toEqual({ status: "sent" });
    expect(captured[1]!.url).toBe("https://gotify.example.test/gotify/message");
    expect(captured[1]!.payload).toMatchObject({ priority: 8 });
  });

  test("requires a server address and classifies token rejection", async () => {
    expect(parseGotifyServerUrl("")?.href).toBeUndefined();
    expect(parseGotifyServerUrl("http://gotify.example.test")).toBeNull();
    const blocked = noFetch();
    expect(
      await createGotifyWebhook({
        serverUrl: "",
        appToken: "fixture-app-token",
        fetch: blocked.fetch,
      })(delivery)
    ).toMatchObject({ status: "failed", code: "invalid_webhook_url" });
    expect(blocked.callCount()).toBe(0);

    const rejected = stubFetch(() =>
      Response.json(
        {
          error: "Unauthorized",
          errorCode: 401,
          errorDescription: "token fixture-app-token invalid",
        },
        { status: 401 }
      )
    );
    const result = await createGotifyWebhook({
      serverUrl: "https://gotify.example.test",
      appToken: "fixture-app-token",
      fetch: rejected.fetch,
    })(delivery);
    expect(result).toMatchObject({ status: "failed", code: "401", retryable: false });
    expect(JSON.stringify(result)).not.toContain("fixture-app-token");
  });
});

describe("PushPlus notification delivery", () => {
  test("posts txt template with token and treats code 200 as sent", async () => {
    const { captured, fetch } = stubFetch(() =>
      Response.json({ code: 200, msg: "ok", data: "fixture" })
    );
    expect(
      await createPushPlusWebhook({ token: "fixture-pushplus-token", fetch })(delivery)
    ).toEqual({ status: "sent" });
    expect(captured[0]!.url).toBe("https://www.pushplus.plus/send");
    expect(captured[0]!.payload).toEqual({
      token: "fixture-pushplus-token",
      title: delivery.notification.title,
      content: delivery.notification.body,
      template: "txt",
    });
  });

  test("classifies token rejection without leaking the token", async () => {
    const { fetch } = stubFetch(() =>
      Response.json({ code: 401, msg: "token fixture-pushplus-token is invalid" })
    );
    const result = await createPushPlusWebhook({ token: "fixture-pushplus-token", fetch })(
      delivery
    );
    expect(result).toMatchObject({ status: "failed", code: "401", retryable: false });
    expect(JSON.stringify(result)).not.toContain("fixture-pushplus-token");

    const blocked = noFetch();
    expect(
      await createPushPlusWebhook({ token: " ", fetch: blocked.fetch })(delivery)
    ).toMatchObject({ status: "failed", code: "missing_signing_secret" });
    expect(blocked.callCount()).toBe(0);
  });
});

describe("ServerChan notification delivery", () => {
  const SENDKEY = "SCTfixture1234567890";

  test("posts title and desp to the SendKey endpoint", async () => {
    const { captured, fetch } = stubFetch(() =>
      Response.json({ code: 0, message: "", data: { pushid: "1" } })
    );
    expect(await createServerChanWebhook({ sendKey: SENDKEY, fetch })(delivery)).toEqual({
      status: "sent",
    });
    expect(captured[0]!.url).toBe(`https://sctapi.ftqq.com/${SENDKEY}.send`);
    expect(captured[0]!.payload).toEqual({
      title: delivery.notification.title,
      desp: delivery.notification.body,
    });
  });

  test("classifies SendKey rejection without leaking the key", async () => {
    const { fetch } = stubFetch(() =>
      Response.json({ code: 40001, message: `SendKey ${SENDKEY} is invalid` })
    );
    const result = await createServerChanWebhook({ sendKey: SENDKEY, fetch })(delivery);
    expect(result).toMatchObject({ status: "failed", code: "40001", retryable: false });
    expect(JSON.stringify(result)).not.toContain(SENDKEY);

    const blocked = noFetch();
    expect(
      await createServerChanWebhook({ sendKey: "bad key!", fetch: blocked.fetch })(delivery)
    ).toMatchObject({ status: "failed", code: "missing_signing_secret" });
    expect(blocked.callCount()).toBe(0);
  });
});

describe("Discord notification delivery", () => {
  const URL_FIXTURE =
    "https://discord.com/api/webhooks/123456789012345678/fixture-webhook-token_abc-123";

  test("posts content and treats a bare 204 as sent", async () => {
    const { captured, fetch } = stubFetch(() => new Response(null, { status: 204 }));
    expect(await createDiscordWebhook({ webhookUrl: URL_FIXTURE, fetch })(delivery)).toEqual({
      status: "sent",
    });
    expect(captured[0]!.url).toBe(URL_FIXTURE);
    expect(captured[0]!.payload).toEqual({
      content: `**${delivery.notification.title}**\n${delivery.notification.body}`,
      username: "OutcomeGo",
      allowed_mentions: { parse: [] },
    });
  });

  test("accepts only official webhook URLs before fetching", async () => {
    expect(parseDiscordWebhookUrl(URL_FIXTURE)?.href).toBe(URL_FIXTURE);
    expect(
      parseDiscordWebhookUrl(URL_FIXTURE.replace("discord.com", "canary.discord.com"))
    ).not.toBeNull();
    const blocked = noFetch();
    for (const webhookUrl of [
      URL_FIXTURE.replace("https:", "http:"),
      URL_FIXTURE.replace("discord.com", "discord.com.example.test"),
      URL_FIXTURE.replace("/api/webhooks/", "/api/channels/"),
      URL_FIXTURE + "?wait=true",
      "https://discord.com/api/webhooks/123",
    ]) {
      const result = await createDiscordWebhook({ webhookUrl, fetch: blocked.fetch })(delivery);
      expect(result).toMatchObject({
        status: "failed",
        code: "invalid_webhook_url",
        retryable: false,
      });
      expect(JSON.stringify(result)).not.toContain("fixture-webhook-token");
    }
    expect(blocked.callCount()).toBe(0);
  });

  test("classifies unknown webhook without leaking the token", async () => {
    const { fetch } = stubFetch(() =>
      Response.json(
        { message: "Unknown Webhook fixture-webhook-token_abc-123", code: 10015 },
        { status: 404 }
      )
    );
    const result = await createDiscordWebhook({ webhookUrl: URL_FIXTURE, fetch })(delivery);
    expect(result).toMatchObject({ status: "failed", code: "10015", retryable: false });
    expect(JSON.stringify(result)).not.toContain("fixture-webhook-token");
  });
});

describe("SMTP notification delivery", () => {
  const base = {
    host: "smtp.example.test",
    username: "fixture@example.test",
    password: "fixture-app-password",
    from: "fixture@example.test",
    to: "owner@example.test",
  };

  function stubTransport(reply: () => Promise<{ accepted: string[]; rejected: string[] }>) {
    const seen: { config: unknown; mail: unknown }[] = [];
    let closed = false;
    const createTransport = ((config: unknown) => ({
      async sendMail(mail: unknown) {
        seen.push({ config, mail });
        return reply();
      },
      close() {
        closed = true;
      },
    })) as never;
    return { seen, createTransport, closed: () => closed };
  }

  test("sends plain-text email with STARTTLS defaults", async () => {
    const stub = stubTransport(async () => ({ accepted: [base.to], rejected: [] }));
    const deliver = createSmtpDeliver({ ...base, createTransport: stub.createTransport });
    expect(await deliver(delivery)).toEqual({ status: "sent" });
    expect(stub.seen[0]!.config).toMatchObject({
      host: "smtp.example.test",
      port: 587,
      secure: false,
      requireTLS: true,
      auth: { user: base.username, pass: base.password },
    });
    expect(stub.seen[0]!.mail).toEqual({
      from: base.from,
      to: base.to,
      subject: delivery.notification.title,
      text: delivery.notification.body,
    });
    expect(stub.closed()).toBe(true);
  });

  test("defaults to port 465 for SSL and validates configuration", async () => {
    expect(parseSmtpConfig({ ...base, tls: "ssl" })).toMatchObject({
      ok: true,
      port: 465,
      tls: "ssl",
    });
    expect(
      parseSmtpConfig({ ...base, host: "192.168.1.10", port: "2525", tls: "none" })
    ).toMatchObject({ ok: true, port: 2525 });
    // Plaintext credentials to a public host are refused.
    expect(parseSmtpConfig({ ...base, tls: "none" }).ok).toBe(false);
    expect(parseSmtpConfig({ ...base, from: '"><x>@example.test' }).ok).toBe(false);
    for (const options of [
      { ...base, host: "not a host" },
      { ...base, port: "99999" },
      { ...base, tls: "tls1.3" },
      { ...base, from: "not-an-email" },
      { ...base, password: "" },
    ]) {
      expect(parseSmtpConfig(options).ok).toBe(false);
      const stub = stubTransport(async () => ({ accepted: [base.to], rejected: [] }));
      const result = await createSmtpDeliver({ ...options, createTransport: stub.createTransport })(
        delivery
      );
      expect(result).toMatchObject({
        status: "failed",
        code: "invalid_smtp_config",
        retryable: false,
      });
      expect(stub.seen).toHaveLength(0);
      expect(JSON.stringify(result)).not.toContain(base.password);
    }
  });

  test("classifies transport failures without echoing credentials", async () => {
    expect(classifySmtpError({ code: "EAUTH" })).toMatchObject({
      code: "smtp_auth_failed",
      retryable: false,
    });
    expect(classifySmtpError({ responseCode: 550 })).toMatchObject({
      code: "smtp_envelope_rejected",
      retryable: false,
    });
    expect(classifySmtpError({ code: "ECONNECTION" })).toMatchObject({
      code: "smtp_connection_failed",
      retryable: true,
    });
    expect(classifySmtpError({ responseCode: 450 })).toMatchObject({
      code: "smtp_temporary_rejection",
      retryable: true,
    });

    const stub = stubTransport(async () => {
      throw Object.assign(new Error(`535 auth failed for ${base.username} ${base.password}`), {
        code: "EAUTH",
      });
    });
    const result = await createSmtpDeliver({ ...base, createTransport: stub.createTransport })(
      delivery
    );
    expect(result).toMatchObject({ status: "failed", code: "smtp_auth_failed" });
    expect(JSON.stringify(result)).not.toContain(base.password);
    expect(JSON.stringify(result)).not.toContain(base.username);
    expect(stub.closed()).toBe(true);
  });
});

describe("packaged notification channel plugins", () => {
  const channels = [
    {
      key: "bark-notify",
      platform: "bark",
      name: "Bark 通知",
      fields: [
        ["BARK_DEVICE_KEY", true, true],
        ["BARK_SERVER_URL", false, false],
        ["BARK_GROUP", false, false],
        ["BARK_SOUND", false, false],
        ["BARK_LEVEL", false, false],
      ],
    },
    {
      key: "ntfy-notify",
      platform: "ntfy",
      name: "ntfy 通知",
      fields: [
        ["NTFY_TOPIC", true, true],
        ["NTFY_SERVER_URL", false, false],
        ["NTFY_ACCESS_TOKEN", true, false],
      ],
    },
    {
      key: "telegram-notify",
      platform: "telegram",
      name: "Telegram 通知",
      fields: [
        ["TELEGRAM_BOT_TOKEN", true, true],
        ["TELEGRAM_CHAT_ID", false, true],
        ["TELEGRAM_PROXY_URL", true, false],
      ],
    },
    {
      key: "wecom-notify",
      platform: "wecom",
      name: "企业微信群通知",
      fields: [["WECOM_WEBHOOK_KEY", true, true]],
    },
    {
      key: "gotify-notify",
      platform: "gotify",
      name: "Gotify 通知",
      fields: [
        ["GOTIFY_SERVER_URL", false, true],
        ["GOTIFY_APP_TOKEN", true, true],
      ],
    },
    {
      key: "pushplus-notify",
      platform: "pushplus",
      name: "PushPlus 通知",
      fields: [["PUSHPLUS_TOKEN", true, true]],
    },
    {
      key: "serverchan-notify",
      platform: "serverchan",
      name: "Server酱通知",
      fields: [["SERVERCHAN_SENDKEY", true, true]],
    },
    {
      key: "discord-notify",
      platform: "discord",
      name: "Discord 通知",
      fields: [["DISCORD_WEBHOOK_URL", true, true]],
    },
    {
      key: "smtp-notify",
      platform: "smtp",
      name: "SMTP 邮件通知",
      fields: [
        ["SMTP_HOST", false, true],
        ["SMTP_PORT", false, false],
        ["SMTP_TLS", false, false],
        ["SMTP_USERNAME", false, false],
        ["SMTP_PASSWORD", true, false],
        ["SMTP_FROM", false, true],
        ["SMTP_TO", false, true],
      ],
    },
  ] as const;

  test.each([...channels])("packages $key with secret setup fields and translations", ({
    key,
    platform,
    name,
    fields,
  }) => {
    const plugin = pluginCatalog.find((entry) => entry.key === key)!;
    expect(plugin).toBeDefined();
    const connector = plugin.connections[0]!;
    expect(connector.notifications).toMatchObject({
      deliverTool: "deliver_notification",
      platform,
    });
    expect(connector.tools).toEqual([]);
    expect(pluginTranslations[key]?.[plugin.name]).toBe(name);
    const setupFields = fieldsForConnector(plugin, connector.key);
    expect(
      setupFields.map(({ key: fieldKey, secret, required }) => [fieldKey, secret, required])
    ).toEqual(fields.map((field) => [...field]));
    const requiredValues = Object.fromEntries(
      setupFields.filter((field) => field.required).map((field) => [field.key, "fixture-value"])
    );
    expect(validateValues(setupFields, requiredValues)).toMatchObject(requiredValues);
    expect(plugin.files?.["connector/server.mjs"]).toContain("deliver_notification");
  });
});

describe("review hardening", () => {
  test("discord payload cannot ping mentions", async () => {
    const { captured, fetch } = stubFetch(() => new Response(null, { status: 204 }));
    const deliver = createDiscordWebhook({
      webhookUrl: "https://discord.com/api/webhooks/123456789012345678/fixture-token",
      fetch,
    });
    const evil = {
      ...delivery,
      notification: { ...delivery.notification, title: "@everyone hi", body: "@here <@123>" },
    };
    expect(await deliver(evil)).toEqual({ status: "sent" });
    expect(captured[0]!.payload).toMatchObject({ allowed_mentions: { parse: [] } });
  });

  test("wecom content is truncated to 2048 bytes and telegram to 4096 chars", async () => {
    const long = {
      ...delivery,
      notification: { ...delivery.notification, title: "题".repeat(100), body: "文".repeat(3000) },
    };
    const w = stubFetch(() => Response.json({ errcode: 0, errmsg: "ok" }));
    await createWeComWebhook({ webhookKey: "fixture-key-1234", fetch: w.fetch })(long);
    const content = (w.captured[0]!.payload as any).text.content as string;
    expect(new TextEncoder().encode(content).length).toBeLessThanOrEqual(2048);
    const t = stubFetch(() => Response.json({ ok: true, result: {} }));
    await createTelegramWebhook({
      botToken: "123456789:fixture-token-abcdefghij",
      chatId: "42",
      fetch: t.fetch,
    })(long);
    expect(((t.captured[0]!.payload as any).text as string).length).toBeLessThanOrEqual(4096);
  });

  test("retry-after is capped at one day", async () => {
    const { fetch } = stubFetch(
      () => new Response("slow down", { status: 429, headers: { "Retry-After": "99999999" } })
    );
    const deliver = createDiscordWebhook({
      webhookUrl: "https://discord.com/api/webhooks/123456789012345678/fixture-token",
      fetch,
    });
    const result = await deliver(delivery);
    expect(result).toMatchObject({ status: "failed", retryable: true, retryAfterSeconds: 86_400 });
  });
});
