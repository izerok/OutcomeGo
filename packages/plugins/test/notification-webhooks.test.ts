import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  fieldsForConnector,
  parsePluginNotificationDeliveryResult,
  substituteConfiguration,
  validateValues,
  type PluginNotificationDeliveryInput,
} from "@outcomego/plugin-sdk";
import { createBarkWebhook, parseBarkServerUrl } from "../bark-notify/connector/server";
import { createDingTalkWebhook } from "../dingtalk-notify/connector/server";
import { createFeishuWebhook } from "../feishu-notify/connector/server";
import { pluginCatalog } from "../src";
import { pluginTranslations } from "../src/translations";

const TIMESTAMP = 1_796_000_123_456;
const SECRET = ["fixture", "signing", "secret"].join("-");
const FEISHU_URL = "https://open.feishu.cn/open-apis/bot/v2/hook/fixture-hook";
const LARK_URL = "https://open.larksuite.com/open-apis/bot/v2/hook/fixture-hook";
const DINGTALK_URL = "https://oapi.dingtalk.com/robot/send?access_token=fixture-access-token";
const delivery: PluginNotificationDeliveryInput = {
  deliveryId: "fixture-delivery",
  notification: {
    category: "test",
    title: "【测试】OutcomeGo 通知",
    body: '<at user_id="all">everyone</at> @13800138000 [example](https://example.test)' +
      "\n请打开 OutcomeGo 处理",
    occurredAt: "2026-11-30T00:00:00Z",
  },
};

const platforms = [
  {
    key: "feishu-notify",
    envPrefix: "FEISHU_WEBHOOK",
    name: "飞书群通知",
    url: FEISHU_URL,
    create: createFeishuWebhook,
  },
  {
    key: "dingtalk-notify",
    envPrefix: "DINGTALK_WEBHOOK",
    name: "钉钉群通知",
    url: DINGTALK_URL,
    create: createDingTalkWebhook,
  },
] as const;

let received: { path: string; payload: unknown }[];
let reply: () => Response | Promise<Response>;
let local: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  local = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (request.method !== "POST" || !request.headers.get("Content-Type")?.startsWith("application/json")) {
        return new Response(null, { status: 405 });
      }
      received.push({ path: url.pathname + url.search, payload: await request.json() });
      return reply();
    },
  });
});

afterAll(async () => {
  await local.stop(true);
});

function fixture(response: () => Response | Promise<Response>) {
  received = [];
  reply = response;
  return (url: URL, init: RequestInit) => {
    const destination = new URL(local.url);
    destination.pathname = url.pathname;
    destination.search = url.search;
    return fetch(destination, init);
  };
}

describe("group notification webhook delivery", () => {
  test.each([FEISHU_URL, LARK_URL])("signs and sends Feishu post text to %s", async (url) => {
    const deliver = createFeishuWebhook({
      url, secret: SECRET, now: () => TIMESTAMP, fetch: fixture(() => Response.json({ code: 0 })),
    });
    expect(await deliver(delivery)).toEqual({ status: "sent" });
    expect(received).toEqual([{
      path: "/open-apis/bot/v2/hook/fixture-hook",
      payload: {
        timestamp: "1796000123",
        sign: "l99kXc9mjKOGSqQGlWiymNCaRYLwjixFS4stoe8YoeI=",
        msg_type: "post",
        content: { post: { zh_cn: {
          title: delivery.notification.title,
          content: [[{ tag: "text", text: delivery.notification.body }]],
        } } },
      },
    }]);
  });

  test("signs and sends DingTalk text with no mention metadata", async () => {
    const deliver = createDingTalkWebhook({
      url: DINGTALK_URL, secret: SECRET, now: () => TIMESTAMP,
      fetch: fixture(() => Response.json({ errcode: 0 })),
    });
    expect(await deliver(delivery)).toEqual({ status: "sent" });
    // The same delivery ID may be retried by the host.
    expect(await deliver(delivery)).toEqual({ status: "sent" });
    expect(received).toHaveLength(2);
    expect(received[0]).toEqual({
      path: new URL(DINGTALK_URL).pathname + new URL(DINGTALK_URL).search + "&timestamp=1796000123456" +
        "&sign=dmagnVTbxX%2FaRH2uQIZbWS2LwQzoXl4joH755mIYZKk%3D",
      payload: {
        msgtype: "text",
        text: { content: delivery.notification.title + "\n\n" + delivery.notification.body },
      },
    });
  });

  test("rejects unofficial, incomplete, and decorated webhook URLs before fetching", async () => {
    const noRequest = mockFetchThatMustNotRun();
    const invalid = [
      [createFeishuWebhook, FEISHU_URL.replace(".cn", ".cn.example.test")],
      [createFeishuWebhook, FEISHU_URL.replace("https:", "http:")],
      [createFeishuWebhook, FEISHU_URL.replace("open.", "user@open.")],
      [createFeishuWebhook, FEISHU_URL.replace(".cn/", ".cn:444/")],
      [createFeishuWebhook, FEISHU_URL.replace("/fixture-hook", "/extra/fixture-hook")],
      [createFeishuWebhook, FEISHU_URL.replace("fixture-hook", "%2Ffixture-hook")],
      [createFeishuWebhook, FEISHU_URL + "?unexpected=1"],
      [createDingTalkWebhook, "https://oapi.dingtalk.com/robot/send"],
      [createDingTalkWebhook, DINGTALK_URL + "#"],
      [createDingTalkWebhook, DINGTALK_URL + "&access_token=duplicate"],
      [createDingTalkWebhook, FEISHU_URL],
    ] as const;
    for (const [create, url] of invalid) {
      const result = await create({ url, secret: SECRET, fetch: noRequest.fetch })(delivery);
      expect(result).toMatchObject({ status: "failed", code: "invalid_webhook_url", retryable: false });
      expect(result.status === "failed" && result.message).toMatch(/\p{Script=Han}/u);
      expect(JSON.stringify(result)).not.toContain(url);
    }
    for (const { url, create } of platforms) {
      expect(await create({ url, secret: " ", fetch: noRequest.fetch })(delivery))
        .toMatchObject({ status: "failed", code: "missing_signing_secret", retryable: false });
    }
    expect(noRequest.callCount()).toBe(0);
  });

  test("does not follow redirects or expose redirect targets", async () => {
    const deliver = createFeishuWebhook({
      url: FEISHU_URL, secret: SECRET,
      fetch: fixture(() => new Response(null, {
        status: 307,
        headers: { Location: new URL("/redirect-target?secret=" + SECRET, local.url).href },
      })),
    });
    const result = await deliver(delivery);
    expect(result).toMatchObject({ status: "failed", code: "invalid_webhook_url", retryable: false });
    expect(received).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  test.each([
    [createFeishuWebhook, FEISHU_URL, 19021, "签名", ""],
    [createFeishuWebhook, FEISHU_URL, 19022, "白名单", ""],
    [createFeishuWebhook, FEISHU_URL, 19024, "关键词", ""],
    [createFeishuWebhook, FEISHU_URL, 9499, "格式", ""],
    [createDingTalkWebhook, DINGTALK_URL, 40035, "访问令牌", ""],
    [createDingTalkWebhook, DINGTALK_URL, 310000, "签名", "sign not match"],
    [createDingTalkWebhook, DINGTALK_URL, 310000, "关键词", "keywords not in content"],
    [createDingTalkWebhook, DINGTALK_URL, 310000, "白名单", "ip not in whitelist"],
  ] as const)("classifies provider rejection %# without returning raw details", async (create, url, code, summary, detail) => {
    const raw = [detail, url, SECRET, delivery.notification.body].join(" ");
    const data = create === createFeishuWebhook ? { code, msg: raw } : { errcode: code, errmsg: raw };
    const deliver = create({ url, secret: SECRET, fetch: fixture(() => Response.json(data)) });
    const result = await deliver(delivery);
    expect(result).toMatchObject({ status: "failed", code: String(code), retryable: false });
    expect(result.status === "failed" && result.message).toContain(summary);
    for (const value of [url, SECRET, delivery.notification.body]) expect(JSON.stringify(result)).not.toContain(value);
  });

  test.each([
    [createFeishuWebhook, FEISHU_URL, { code: 11232 }, "11232", 60],
    [createDingTalkWebhook, DINGTALK_URL, { errcode: 45009 }, "45009", 600],
  ] as const)("defers subsequent attempts after a platform limit %#", async (create, url, payload, code, delay) => {
    let now = TIMESTAMP;
    const deliver = create({ url, secret: SECRET, now: () => now, fetch: fixture(() => Response.json(payload)) });
    expect(await deliver(delivery)).toMatchObject({ code, retryable: true, retryAfterSeconds: delay });
    now += 1000;
    expect(await deliver(delivery)).toMatchObject({ code: "rate_limited", retryable: true, retryAfterSeconds: delay - 1 });
    expect(received).toHaveLength(1);
  });

  test.each(["7", new Date(TIMESTAMP + 7000).toUTCString()])("honors HTTP Retry-After %s", async (header) => {
    const deliver = createFeishuWebhook({
      url: FEISHU_URL, secret: SECRET, now: () => TIMESTAMP,
      fetch: fixture(() => new Response(null, { status: 429, headers: { "Retry-After": header } })),
    });
    expect(await deliver(delivery)).toMatchObject({ code: "http_429", retryable: true, retryAfterSeconds: 7 });
  });

  test("enforces Feishu's per-second and per-minute limits across simultaneous calls", async () => {
    let now = TIMESTAMP;
    const deliver = createFeishuWebhook({
      url: FEISHU_URL, secret: SECRET, now: () => now, fetch: fixture(() => Response.json({ code: 0 })),
    });
    const secondBatch = () => Promise.all(Array.from({ length: 5 }, () => deliver(delivery)));
    for (let second = 0; second < 20; second++) {
      expect(await secondBatch()).toEqual(Array(5).fill({ status: "sent" }));
      if (second === 0) {
        expect(await deliver(delivery)).toMatchObject({ code: "rate_limited", retryAfterSeconds: 1 });
      }
      now += 1000;
    }
    expect(await deliver(delivery)).toMatchObject({ code: "rate_limited", retryAfterSeconds: 40 });
    expect(received).toHaveLength(100);
    now += 40_000;
    expect(await deliver(delivery)).toEqual({ status: "sent" });
  });

  test("enforces DingTalk's rolling one-minute limit", async () => {
    let now = TIMESTAMP;
    const deliver = createDingTalkWebhook({
      url: DINGTALK_URL, secret: SECRET, now: () => now, fetch: fixture(() => Response.json({ errcode: 0 })),
    });
    const batch = await Promise.all(Array.from({ length: 21 }, () => deliver(delivery)));
    expect(batch.slice(0, 20)).toEqual(Array(20).fill({ status: "sent" }));
    expect(batch[20]).toMatchObject({ code: "rate_limited", retryAfterSeconds: 60 });
    expect(received).toHaveLength(20);
    now += 60_000;
    expect(await deliver(delivery)).toEqual({ status: "sent" });
  });

  test("retries server failures, network errors, and unconfirmed success", async () => {
    const raw = [FEISHU_URL, SECRET, delivery.notification.body].join(" ");
    for (const [makeFetch, code] of [
      [() => fixture(() => new Response(raw, { status: 503 })), "http_503"],
      [() => fixture(() => new Response(raw)), "invalid_webhook_response"],
      [() => async () => { throw new Error(raw); }, "webhook_network_error"],
    ] as const) {
      const result = await createFeishuWebhook({ url: FEISHU_URL, secret: SECRET, fetch: makeFetch() })(delivery);
      expect(result).toMatchObject({ code, retryable: true });
      for (const value of [FEISHU_URL, SECRET, delivery.notification.body]) expect(JSON.stringify(result)).not.toContain(value);
    }
  });

  test.each([
    [createFeishuWebhook, FEISHU_URL, 200, { code: 98765 }, "98765", true],
    [createDingTalkWebhook, DINGTALK_URL, 200, { errcode: 98765 }, "98765", true],
    [createDingTalkWebhook, DINGTALK_URL, 200, { errcode: 310000 }, "310000", true],
    [createFeishuWebhook, FEISHU_URL, 400, {}, "http_400", true],
    [createFeishuWebhook, FEISHU_URL, 403, {}, "http_403", true],
    [createFeishuWebhook, FEISHU_URL, 404, {}, "http_404", false],
    [createFeishuWebhook, FEISHU_URL, 413, { code: 98765 }, "98765", false],
  ] as const)("classifies uncategorized and confirmed HTTP errors %#", async (create, url, status, payload, code, retryable) => {
    const raw = [url, SECRET, delivery.notification.body].join(" ");
    const deliver = create({
      url, secret: SECRET,
      fetch: fixture(() => Response.json({ ...payload, msg: raw, errmsg: raw }, { status })),
    });
    const result = await deliver(delivery);
    expect(result).toMatchObject({ status: "failed", code, retryable });
    for (const value of [url, SECRET, delivery.notification.body]) expect(JSON.stringify(result)).not.toContain(value);
  });

  test("times out a stalled response body at about ten seconds", async () => {
    const deliver = createFeishuWebhook({
      url: FEISHU_URL, secret: SECRET,
      fetch: fixture(() => new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('{"code":')); },
      }))),
    });
    const started = performance.now();
    expect(await deliver(delivery)).toMatchObject({ code: "webhook_timeout", retryable: true });
    expect(performance.now() - started).toBeGreaterThanOrEqual(9_500);
  }, 15_000);
});

describe("Bark notification delivery", () => {
  const KEY = "fixture-device-key-1234";

  test("posts to the official server by default with group and category level", async () => {
    const deliver = createBarkWebhook({
      deviceKey: KEY, fetch: fixture(() => Response.json({ code: 200, message: "success" })),
    });
    expect(await deliver(delivery)).toEqual({ status: "sent" });
    expect(received).toEqual([{
      path: "/push",
      payload: {
        device_key: KEY,
        title: delivery.notification.title,
        body: delivery.notification.body,
        group: "OutcomeGo",
        level: "active",
      },
    }]);
    const action = createBarkWebhook({
      deviceKey: KEY, group: "机器人", sound: "bell",
      fetch: fixture(() => Response.json({ code: 200, message: "success" })),
    });
    expect(await action({
      ...delivery, notification: { ...delivery.notification, category: "action" },
    })).toEqual({ status: "sent" });
    expect(received[0]!.payload).toMatchObject({ group: "机器人", sound: "bell", level: "timeSensitive" });
  });

  test("honors an explicit level and self-hosted server paths", async () => {
    expect(parseBarkServerUrl("")?.href).toBe("https://api.day.app/push");
    expect(parseBarkServerUrl("https://bark.example.test/")?.href).toBe("https://bark.example.test/push");
    expect(parseBarkServerUrl("https://example.test/bark")?.href).toBe("https://example.test/bark/push");
    expect(parseBarkServerUrl("https://example.test/bark/push")?.href).toBe("https://example.test/bark/push");
    expect(parseBarkServerUrl("http://192.168.1.10:8080")?.href).toBe("http://192.168.1.10:8080/push");
    const deliver = createBarkWebhook({
      deviceKey: KEY, serverUrl: "https://example.test/bark", level: "passive",
      fetch: fixture(() => Response.json({ code: 200, message: "success" })),
    });
    expect(await deliver(delivery)).toEqual({ status: "sent" });
    expect(received[0]!.path).toBe("/bark/push");
    expect(received[0]!.payload).toMatchObject({ level: "passive" });
  });

  test("rejects unsafe server addresses and malformed device keys before fetching", async () => {
    const noRequest = mockFetchThatMustNotRun();
    for (const serverUrl of [
      "http://bark.example.test",
      "https://user@api.day.app",
      "https://api.day.app?x=1",
      "https://api.day.app/#frag",
      "ftp://api.day.app",
      "not a url",
    ]) {
      const result = await createBarkWebhook({ deviceKey: KEY, serverUrl, fetch: noRequest.fetch })(delivery);
      expect(result).toMatchObject({ status: "failed", code: "invalid_webhook_url", retryable: false });
      expect(JSON.stringify(result)).not.toContain(KEY);
    }
    for (const deviceKey of ["", "short", "has space in key", "key/with/slash"]) {
      const result = await createBarkWebhook({ deviceKey, fetch: noRequest.fetch })(delivery);
      expect(result).toMatchObject({ status: "failed", code: "missing_signing_secret", retryable: false });
    }
    expect(noRequest.callCount()).toBe(0);
  });

  test("classifies Bark rejections without leaking the device key", async () => {
    const invalid = createBarkWebhook({
      deviceKey: KEY,
      fetch: fixture(() => Response.json({ code: 400, message: "device key is invalid " + KEY }, { status: 400 })),
    });
    const result = await invalid(delivery);
    expect(result).toMatchObject({ status: "failed", code: "400", retryable: false });
    expect(result.status === "failed" && result.message).toContain("device key");
    expect(JSON.stringify(result)).not.toContain(KEY);

    const limited = createBarkWebhook({
      deviceKey: KEY, now: () => TIMESTAMP,
      fetch: fixture(() => Response.json({ code: 429, message: "too many" }, { status: 429 })),
    });
    expect(await limited(delivery)).toMatchObject({ code: "http_429", retryable: true });
  });

  test("packages bark-notify with secret device key and optional fields", () => {
    const plugin = pluginCatalog.find((entry) => entry.key === "bark-notify")!;
    expect(plugin).toBeDefined();
    const connector = plugin.connections[0]!;
    expect(connector.notifications).toMatchObject({ deliverTool: "deliver_notification", platform: "bark" });
    expect(pluginTranslations["bark-notify"]?.[plugin.name]).toBe("Bark 通知");
    const fields = fieldsForConnector(plugin, connector.key);
    expect(fields.map(({ key, secret, required }) => ({ key, secret, required }))).toEqual([
      { key: "BARK_DEVICE_KEY", secret: true, required: true },
      { key: "BARK_SERVER_URL", secret: false, required: false },
      { key: "BARK_GROUP", secret: false, required: false },
      { key: "BARK_SOUND", secret: false, required: false },
      { key: "BARK_LEVEL", secret: false, required: false },
    ]);
    expect(() => validateValues(fields, {})).toThrow("Device key is required");
    expect(validateValues(fields, { BARK_DEVICE_KEY: KEY })).toMatchObject({ BARK_DEVICE_KEY: KEY });
  });
});

function mockFetchThatMustNotRun() {
  let calls = 0;
  return {
    callCount: () => calls,
    async fetch() {
      calls++;
      throw new Error("Unexpected HTTP request");
    },
  };
}

describe("packaged group notification connectors", () => {
  test.each([...platforms])("packages, configures, and discovers $key through stdio", async ({ key, envPrefix, name, url }) => {
    const plugin = pluginCatalog.find((entry) => entry.key === key)!;
    expect(plugin).toBeDefined();
    const connector = plugin.connections[0]!;
    expect(connector.key).toBe("webhook");
    const notifications = connector.notifications!;
    expect(notifications.platform + "-notify").toBe(key);
    expect(connector.tools).toEqual([]);
    expect(pluginTranslations[key]?.[plugin.name]).toBe(name);
    expect(pluginTranslations[key]?.[plugin.installationSteps![0]!]).toMatch(/签名校验|加签/);

    const fields = fieldsForConnector(plugin, connector.key);
    const urlKey = envPrefix + "_URL";
    const secretKey = envPrefix + "_SECRET";
    expect(fields.map(({ key, secret, required }) => ({ key, secret, required }))).toEqual([
      { key: urlKey, secret: true, required: true },
      { key: secretKey, secret: true, required: true },
    ]);
    expect(() => validateValues(fields, { [urlKey]: url })).toThrow("Signing secret is required");
    expect(() => validateValues(fields, { [secretKey]: SECRET })).toThrow("Webhook URL is required");

    const root = await mkdtemp(join(tmpdir(), "outcomego-notify-"));
    try {
      const relativeEntry = "connector/server.mjs";
      const entry = join(root, relativeEntry);
      const bundle = plugin.files?.[relativeEntry];
      expect(bundle).toBeDefined();
      await Bun.write(entry, bundle!);

      const invalidUrl = url.replace(/https:\/\/[^/]+/, "https://example.test");
      const prelude = join(root, "fixture-network.mjs");
      await writeFile(prelude, [
        "const localFetch = globalThis.fetch;",
        "globalThis.fetch = (input, init) => {",
        "  const target = new URL(input);",
        "  const destination = new URL(process.env.FIXTURE_WEBHOOK_ORIGIN);",
        "  destination.pathname = target.pathname;",
        "  destination.search = target.search;",
        "  return localFetch(destination, init);",
        "};",
      ].join("\n"));
      fixture(() => Response.json(key === "feishu-notify" ? { code: 0 } : { errcode: 0 }));
      for (const configuredUrl of [url, invalidUrl]) {
        const values = validateValues(fields, { [urlKey]: configuredUrl, [secretKey]: SECRET });
        const config = substituteConfiguration(connector.configuration, { ...values, PLUGIN_ROOT: root });
        expect(config).toEqual({ command: "bun", args: [entry], env: values });
        const transport = new StdioClientTransport({
          command: process.execPath, args: ["--preload", prelude, entry],
          env: { [urlKey]: configuredUrl, [secretKey]: SECRET, FIXTURE_WEBHOOK_ORIGIN: local.url.href },
          stderr: "pipe",
        });
        let stderr = "";
        transport.stderr!.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
        const client = new Client({ name: "notification-fixture", version: "1.0.0" });
        try {
          await client.connect(transport);
          const { tools } = await client.listTools();
          expect(tools.map(({ name, _meta }) => ({ name, _meta }))).toEqual([{
            name: notifications.deliverTool,
            _meta: { "outcomego/hostOnly": true, "openteam/hostOnly": true },
          }]);
          const response = await client.callTool({ name: tools[0]!.name, arguments: { ...delivery } });
          const result = parsePluginNotificationDeliveryResult(response.structuredContent);
          if (configuredUrl === invalidUrl) {
            expect(result).toMatchObject({ status: "failed", code: "invalid_webhook_url", retryable: false });
          } else {
            expect(result).toEqual({ status: "sent" });
          }
          for (const value of [configuredUrl, SECRET, delivery.notification.body]) {
            expect(JSON.stringify(response)).not.toContain(value);
          }
        } finally {
          await client.close();
        }
        expect(stderr).toBe("");
      }
      expect(received).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
