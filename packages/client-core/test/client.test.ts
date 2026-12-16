import { describe, expect, test } from "bun:test";
import {
  consumeProductEventStream,
  createOutcomeGoClient,
  createOpenTeamClient,
  normalizeBaseUrl,
  sidebarPreferencesFromRootSettings,
  withDefaultScheme,
} from "../src";

describe("mobile-safe outcomeGo client", () => {
  test("normalizes a configured server origin", () => {
    expect(normalizeBaseUrl(" https://outcomego.example.test/// ")).toBe(
      "https://outcomego.example.test"
    );
  });

  test("rejects unsafe configured server URLs in every client", () => {
    expect(() => normalizeBaseUrl("file:///tmp/outcomego")).toThrow("HTTP or HTTPS");
    expect(() => normalizeBaseUrl("https://owner:secret@outcomego.test")).toThrow(
      "username or password"
    );
    expect(() => normalizeBaseUrl("https://outcomego.test?token=secret")).toThrow(
      "query or fragment"
    );
  });

  test("adds idempotency and timezone fields to messages", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof globalThis.fetch;
    const client = createOutcomeGoClient({
      baseUrl: "http://outcomego.test/",
      fetch,
      createId: () => "mobile-request-1",
      timeZone: () => "Asia/Jerusalem",
    });

    await client.sendChannelMessage("channel/1", "hello");

    expect(calls[0]?.url).toBe("http://outcomego.test/api/v0/channels/channel%2F1/messages");
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      content: "hello",
      attachments: [],
      clientId: "mobile-request-1",
      timeZone: "Asia/Jerusalem",
    });
  });

  test("preserves a durable caller nonce and exposes delivery acceptance lookup", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return Response.json({});
    }) as unknown as typeof globalThis.fetch;
    const client = createOutcomeGoClient({ baseUrl: "http://outcomego.test", fetch });

    await client.sendChannelMessage("channel/1", "hello", [], undefined, {
      clientId: "durable-nonce-0001",
    });
    await client.messageDeliveryStatus("channel/1", "durable-nonce-0001");

    expect(JSON.parse(String(calls[0]?.init?.body))).toMatchObject({
      clientId: "durable-nonce-0001",
    });
    expect(calls[1]?.url).toBe(
      "http://outcomego.test/api/v0/channels/channel%2F1/message-deliveries/durable-nonce-0001"
    );
  });

  test("desktop sends its source machine on both direct and group messages", async () => {
    const bodies: unknown[]=[];
    const machineId=crypto.randomUUID();
    const client=createOutcomeGoClient({baseUrl:"http://fixture",sourceMachineId:()=>machineId,fetch:(async(_url,init)=>{bodies.push(JSON.parse(String(init?.body)));return Response.json({});}) as typeof fetch});
    await client.sendDirectMessage("conversation","hello");await client.sendChannelMessage("channel","hello");
    for(const body of bodies)expect(body).toMatchObject({sourceMachineId:machineId,content:"hello"});
  });

  test("routes widget and secure handoff actions through one-shot message endpoints", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    let nextId = 0;
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return Response.json({ accepted: true, message: {}, runId: null }, { status: 202 });
    }) as unknown as typeof globalThis.fetch;
    const client = createOutcomeGoClient({
      baseUrl: "http://outcomego.test",
      fetch,
      createId: () => `rich-client-${++nextId}`,
    });

    await client.respondToWidget("message/1", "Deploy");
    await client.dismissWidget("message/2");
    await client.submitSecret("message/3", "  preserve-whitespace  ");
    await client.mutateComputerHandoff("message/4", "start");
    await client.mutateComputerHandoff("message/4", "complete");

    expect(
      calls.map((call) => [call.url, call.init?.method, JSON.parse(String(call.init?.body))])
    ).toEqual([
      [
        "http://outcomego.test/api/v0/channel-messages/message%2F1/widget-response",
        "POST",
        { value: "Deploy", clientId: "rich-client-1" },
      ],
      [
        "http://outcomego.test/api/v0/channel-messages/message%2F2/widget-dismiss",
        "POST",
        { clientId: "rich-client-2" },
      ],
      [
        "http://outcomego.test/api/v0/channel-messages/message%2F3/secret",
        "POST",
        { value: "  preserve-whitespace  ", clientId: "rich-client-3" },
      ],
      [
        "http://outcomego.test/api/v0/channel-messages/message%2F4/computer-handoff",
        "POST",
        { action: "start", clientId: "rich-client-4" },
      ],
      [
        "http://outcomego.test/api/v0/channel-messages/message%2F4/computer-handoff",
        "POST",
        { action: "complete", clientId: "rich-client-5" },
      ],
    ]);
  });

  test("exposes additive bootstrap and cursor-paginated history surfaces", async () => {
    const calls: string[] = [];
    const fetch = (async (url: string | URL | Request) => {
      calls.push(String(url));
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof globalThis.fetch;
    const client = createOutcomeGoClient({ baseUrl: "http://outcomego.test", fetch });

    await client.bootstrap();
    await client.runtime();
    await client.channelHistory("channel/1", { beforeSequence: "900", limit: 50 });
    await client.channelState("channel/1");
    await client.messageContext("message/1", { before: 20, after: 10 });
    await client.messageContext("older/edge", { direction: "before", limit: 25 });
    await client.messageContext("newer/edge", { direction: "after", limit: 30 });

    expect(calls).toEqual([
      "http://outcomego.test/api/v0/client-bootstrap",
      "http://outcomego.test/api/v0/client-runtime",
      "http://outcomego.test/api/v0/channels/channel%2F1/history?before=900&limit=50",
      "http://outcomego.test/api/v0/channels/channel%2F1/client-state",
      "http://outcomego.test/api/v0/channel-messages/message%2F1/context?before=20&after=10",
      "http://outcomego.test/api/v0/channel-messages/older%2Fedge/context?direction=before&limit=25",
      "http://outcomego.test/api/v0/channel-messages/newer%2Fedge/context?direction=after&limit=30",
    ]);
  });

  test("streams authenticated product events across arbitrary response chunks", async () => {
    const calls: Array<{ url: string; authorization: string | null; accept: string | null }> = [];
    const encoded = new TextEncoder().encode(
      ': connected\r\n\r\nid: 41\r\nevent: product\r\ndata: {"sequence":"41","topic":"channel.message.accepted","entityId":"message-1","payload":{},"createdAt":"2026-08-31T00:00:00.000Z"}\r\n\r\n'
    );
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(url),
        authorization: headers.get("authorization"),
        accept: headers.get("accept"),
      });
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(encoded.slice(0, 19));
            controller.enqueue(encoded.slice(19, 67));
            controller.enqueue(encoded.slice(67));
            controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } }
      );
    }) as unknown as typeof globalThis.fetch;
    const client = createOutcomeGoClient({
      baseUrl: "http://outcomego.test",
      fetch,
      getAuthToken: () => "mobile-session",
    });
    const topics: string[] = [];

    await client.listenForEvents("40", {
      onEvent: (event) => topics.push(`${event.sequence}:${event.topic}`),
    });

    expect(calls).toEqual([
      {
        url: "http://outcomego.test/api/v0/events?after=40",
        authorization: "Bearer mobile-session",
        accept: "text/event-stream",
      },
    ]);
    expect(topics).toEqual(["41:channel.message.accepted"]);
  });

  test("long-polls ordered product events for fetch runtimes without streaming bodies", async () => {
    const calls: Array<{ url: string; authorization: string | null; accept: string | null }> = [];
    const controller = new AbortController();
    const responses = [
      {
        events: [
          {
            sequence: "41",
            topic: "channel.message.accepted",
            entityId: "message-1",
            payload: {},
            createdAt: "2026-08-31T00:00:00.000Z",
          },
        ],
      },
      {
        events: [
          {
            sequence: "42",
            topic: "run.completed",
            entityId: "run-1",
            payload: {},
            createdAt: "2026-08-31T00:00:01.000Z",
          },
        ],
      },
    ];
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({
        url: String(url),
        authorization: headers.get("authorization"),
        accept: headers.get("accept"),
      });
      return Response.json(responses.shift());
    }) as unknown as typeof globalThis.fetch;
    const client = createOutcomeGoClient({
      baseUrl: "http://outcomego.test",
      fetch,
      getAuthToken: () => "mobile-session",
      eventTransport: "long-poll",
    });
    const topics: string[] = [];
    let opens = 0;

    await client.listenForEvents(
      "40",
      {
        onOpen: () => {
          opens += 1;
        },
        onEvent: (event) => {
          topics.push(`${event.sequence}:${event.topic}`);
          if (event.sequence === "42") controller.abort();
        },
      },
      controller.signal
    );

    expect(opens).toBe(1);
    expect(calls).toEqual([
      {
        url: "http://outcomego.test/api/v0/events/poll?after=40&waitMs=0",
        authorization: "Bearer mobile-session",
        accept: "application/json",
      },
      {
        url: "http://outcomego.test/api/v0/events/poll?after=41&waitMs=25000",
        authorization: "Bearer mobile-session",
        accept: "application/json",
      },
    ]);
    expect(topics).toEqual(["41:channel.message.accepted", "42:run.completed"]);
  });

  test("surfaces stream diagnostics without confusing them for product events", async () => {
    const response = new Response(
      'event: stream-error\ndata: {"message":"listener unavailable"}\n\n',
      { status: 200 }
    );
    const events: string[] = [];
    const errors: string[] = [];

    await consumeProductEventStream(response, {
      onEvent: (event) => events.push(event.topic),
      onStreamError: (message) => errors.push(message),
    });

    expect(events).toEqual([]);
    expect(errors).toEqual(["listener unavailable"]);
  });

  test("cancels the network body when product event handling throws", async () => {
    let cancelled = false;
    const encoded = new TextEncoder().encode(
      'event: product\ndata: {"sequence":"1","topic":"bot.updated","entityId":null,"payload":{},"createdAt":"2026-08-31T00:00:00.000Z"}\n\n'
    );
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoded);
        },
        cancel() {
          cancelled = true;
        },
      })
    );

    await expect(
      consumeProductEventStream(response, {
        onEvent: () => {
          throw new Error("consumer failed");
        },
      })
    ).rejects.toThrow("consumer failed");
    expect(cancelled).toBe(true);
  });

  test("adapts canonical root sidebar settings while preserving local-only fields", () => {
    const fallback = {
      version: 2 as const,
      pinnedIds: [],
      unreadIds: ["channel-unread"],
      unassignedCollapsed: true,
      sections: [],
      sectionByChannel: {},
      channelOrderByGroup: { section: ["channel-2"] },
    };

    expect(
      sidebarPreferencesFromRootSettings(
        {
          valid: true,
          settings: {
            pinnedAgentIds: ["channel-1"],
            sidebarSections: [
              {
                id: "priority",
                name: "Priority",
                agentIds: ["channel-1", "channel-2"],
                isCollapsed: false,
              },
            ],
          },
        },
        fallback
      )
    ).toEqual({
      ...fallback,
      pinnedIds: ["channel-1"],
      sections: [{ id: "priority", name: "Priority", collapsed: false }],
      sectionByChannel: { "channel-1": "priority", "channel-2": "priority" },
    });
  });

  test("exposes mobile Bot and group creation and editing mutations", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof globalThis.fetch;
    const client = createOutcomeGoClient({
      baseUrl: "http://outcomego.test",
      fetch,
      createId: () => "mobile-mutation-1",
      timeZone: () => "America/New_York",
    });

    await client.createBot({ clientRequestId: "create-bot-1", name: "Research" });
    await client.createGroup({ name: "Launch", botIds: ["bot/1"] });
    await client.renameChannel("channel/1", "Launch room");
    await client.updateChannelProfile("channel/1", "Launch room", "Ships the launch");
    await client.setChannelMembers("channel/1", ["bot/1", "bot/2"]);
    await client.setChannelHidden("channel/1", true);
    await client.groups(true);
    await client.deleteGroup("channel/1");
    await client.archiveBot("bot/1");

    expect(
      calls.map((call) => [
        call.url,
        call.init?.method,
        call.init?.body ? JSON.parse(String(call.init.body)) : null,
      ])
    ).toEqual([
      [
        "http://outcomego.test/api/v0/bots",
        "POST",
        { clientRequestId: "create-bot-1", name: "Research" },
      ],
      ["http://outcomego.test/api/v0/channels", "POST", { name: "Launch", botIds: ["bot/1"] }],
      [
        "http://outcomego.test/api/v0/channels/channel%2F1/name",
        "PATCH",
        { name: "Launch room", clientId: "mobile-mutation-1", timeZone: "America/New_York" },
      ],
      [
        "http://outcomego.test/api/v0/channels/channel%2F1/profile",
        "PATCH",
        {
          name: "Launch room",
          description: "Ships the launch",
          clientId: "mobile-mutation-1",
        },
      ],
      [
        "http://outcomego.test/api/v0/channels/channel%2F1/members",
        "PUT",
        { botIds: ["bot/1", "bot/2"], clientId: "mobile-mutation-1" },
      ],
      [
        "http://outcomego.test/api/v0/channels/channel%2F1/hidden",
        "PATCH",
        { hidden: true, clientId: "mobile-mutation-1" },
      ],
      ["http://outcomego.test/api/v0/groups?includeHidden=1", undefined, null],
      ["http://outcomego.test/api/v0/channels/channel%2F1", "DELETE", null],
      ["http://outcomego.test/api/v0/bots/bot%2F1", "DELETE", null],
    ]);
  });

  test("uploads attachment bytes without base64 expansion", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const asset = {
      assetId: "a".repeat(64),
      fileName: "截图.png",
      mimeType: "image/png",
      byteSize: 3,
      kind: "image" as const,
    };
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify(asset), {
        status: 201,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof globalThis.fetch;
    const client = createOutcomeGoClient({ baseUrl: "http://outcomego.test", fetch });
    const image = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });

    await expect(client.uploadAsset(image, "截图.png")).resolves.toEqual(asset);

    expect(calls[0]?.url).toBe("http://outcomego.test/api/v0/assets");
    expect(calls[0]?.init?.body).toBe(image);
    expect(new Headers(calls[0]?.init?.headers).get("content-type")).toBe("image/png");
    expect(new Headers(calls[0]?.init?.headers).get("x-file-name")).toBe("%E6%88%AA%E5%9B%BE.png");
    expect(client.assetUrl(asset)).toBe(
      `http://outcomego.test/api/v0/assets/${asset.assetId}?name=${encodeURIComponent(asset.fileName)}`
    );
  });

  test("uses the byte-progress upload adapter with the normal auth and error handling", async () => {
    const file = new Blob(["abcdef"], { type: "text/plain" });
    const controller = new AbortController();
    const progress: number[] = [];
    const unauthorized: Array<string | null> = [];
    const client = createOutcomeGoClient({
      baseUrl: "https://outcomego.test/prefix/",
      fetch: async () => { throw new Error("Unexpected fetch"); },
      getAuthToken: () => "upload-token",
      onUnauthorized: (token) => unauthorized.push(token),
      uploadWithProgress: async (url, init, onProgress) => {
        expect(url).toBe("https://outcomego.test/prefix/api/v0/assets");
        expect(init.method).toBe("POST");
        expect(init.body).toBe(file);
        expect(init.signal).toBe(controller.signal);
        const headers = new Headers(init.headers);
        expect(headers.get("authorization")).toBe("Bearer upload-token");
        expect(headers.get("content-type")).toBe(file.type);
        expect(headers.get("x-file-name")).toBe(encodeURIComponent("季度.txt"));
        onProgress(2);
        onProgress(6);
        return Response.json({ error: { code: "unauthorized", message: "Sign in" } }, { status: 401 });
      },
    });
    await expect(client.uploadAsset(file, "季度.txt", file.type, {
      signal: controller.signal,
      onProgress: (loadedBytes) => progress.push(loadedBytes),
    })).rejects.toMatchObject({ status: 401, code: "unauthorized" });
    expect(progress).toEqual([2, 6]);
    expect(unauthorized).toEqual(["upload-token"]);
  });

  test("retains the canonical JSON upload transport for non-Blob clients", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const asset = {
      assetId: "c".repeat(64),
      fileName: "notes.txt",
      mimeType: "text/plain",
      byteSize: 5,
      kind: "text" as const,
    };
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return Response.json(asset, { status: 201 });
    }) as unknown as typeof globalThis.fetch;
    const client = createOutcomeGoClient({ baseUrl: "http://outcomego.test", fetch });
    const input = {
      fileName: "notes.txt",
      mimeType: "text/plain",
      bytesBase64: "aGVsbG8=",
    };

    await expect(client.uploadAsset(input)).resolves.toEqual(asset);
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual(input);
  });

  test("sends attachment-only messages through the shared durable-asset contract", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof globalThis.fetch;
    const client = createOutcomeGoClient({
      baseUrl: "http://outcomego.test",
      fetch,
      createId: () => "mobile-image-request-1",
      timeZone: () => "Asia/Jerusalem",
    });
    const attachment = {
      assetId: "b".repeat(64),
      fileName: "upload-test.png",
      mimeType: "image/png",
      byteSize: 12,
      kind: "image" as const,
      alt: "Upload test",
    };

    await client.sendDirectMessage("conversation/1", "", [attachment], "message/1");

    expect(calls[0]?.url).toBe(
      "http://outcomego.test/api/v0/conversations/conversation%2F1/messages"
    );
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      content: "",
      attachments: [attachment],
      replyToMessageId: "message/1",
      clientId: "mobile-image-request-1",
      timeZone: "Asia/Jerusalem",
    });
  });

  test("maps API failures to stable client errors", async () => {
    const fetch = (async () =>
      new Response(JSON.stringify({ error: { code: "stale", message: "Already resolved" } }), {
        status: 409,
      })) as unknown as typeof globalThis.fetch;
    const client = createOutcomeGoClient({ baseUrl: "http://outcomego.test", fetch });

    await expect(client.cancelRun("run-1")).rejects.toMatchObject({
      name: "OutcomeGoClientError",
      code: "stale",
      status: 409,
      message: "Already resolved",
    });
  });

  test("attaches bearer sessions and reports expired authentication", async () => {
    const calls: RequestInit[] = [];
    const unauthorized: Array<string | null> = [];
    const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push(init ?? {});
      return new Response(JSON.stringify({ error: { code: "unauthorized" } }), { status: 401 });
    }) as unknown as typeof globalThis.fetch;
    const client = createOutcomeGoClient({
      baseUrl: "http://outcomego.test",
      fetch,
      getAuthToken: async () => "signed-session",
      onUnauthorized: (usedToken) => {
        unauthorized.push(usedToken);
      },
    });

    await expect(client.bootstrap()).rejects.toMatchObject({ status: 401 });
    expect(new Headers(calls[0]?.headers).get("authorization")).toBe("Bearer signed-session");
    expect(unauthorized).toEqual(["signed-session"]);
  });

  test("brokers shared-computer status, input, takeover, and frames through the server", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof globalThis.fetch;
    const client = createOutcomeGoClient({ baseUrl: "http://outcomego.test", fetch });

    await client.screenStatus("bot/1");
    await client.screenAction("bot/1", { action: "click", x: 640, y: 400 });
    await client.setScreenTakeover("bot/1", true);

    expect(calls.map((call) => [call.url, call.init?.method ?? "GET"])).toEqual([
      ["http://outcomego.test/api/v0/bots/bot%2F1/screen", "GET"],
      ["http://outcomego.test/api/v0/bots/bot%2F1/screen/actions", "POST"],
      ["http://outcomego.test/api/v0/bots/bot%2F1/screen/takeover", "POST"],
    ]);
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({
      action: "click",
      x: 640,
      y: 400,
    });
    expect(JSON.parse(String(calls[2]?.init?.body))).toEqual({ active: true });
    expect(client.screenFrameUrl("bot/1", 42)).toBe(
      "http://outcomego.test/api/v0/bots/bot%2F1/screen/frame?v=42"
    );
  });
});

test("adds the scheme people leave off server addresses", () => {
  expect(withDefaultScheme("192.168.1.20:8787")).toBe("http://192.168.1.20:8787");
  expect(withDefaultScheme(" localhost:8787 ")).toBe("http://localhost:8787");
  expect(withDefaultScheme("mac-mini.local:8787")).toBe("http://mac-mini.local:8787");
  expect(withDefaultScheme("mac-mini:8787")).toBe("http://mac-mini:8787");
  expect(withDefaultScheme("[::1]:8787")).toBe("http://[::1]:8787");
  expect(withDefaultScheme("outcomego.example.com")).toBe("https://outcomego.example.com");
  expect(withDefaultScheme("box.tail1234.ts.net")).toBe("https://box.tail1234.ts.net");
  expect(withDefaultScheme("box.tail1234.ts.net:8788")).toBe("http://box.tail1234.ts.net:8788");
  expect(withDefaultScheme("outcomego.example.com:443")).toBe("https://outcomego.example.com:443");
  expect(withDefaultScheme("203.0.113.9:8787/")).toBe("http://203.0.113.9:8787/");
  expect(withDefaultScheme("http://outcomego.example.com")).toBe("http://outcomego.example.com");
  expect(withDefaultScheme("")).toBe("");
});

test("first-run requests can be given up on without waiting for the server", async () => {
  const signals: Array<AbortSignal | null | undefined> = [];
  const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    signals.push(init?.signal);
    return Response.json({});
  }) as unknown as typeof globalThis.fetch;
  const client = createOutcomeGoClient({ baseUrl: "http://outcomego.test", fetch });
  const signal = new AbortController().signal;

  await client.bootstrap(signal);
  await client.runtime(signal);
  await client.serverSettings(undefined, signal);
  await client.testInferenceSettings(undefined, signal);
  await client.createBot({ clientRequestId: "first-bot-1", name: "Juniper" }, signal);

  expect(signals).toEqual([signal, signal, signal, signal, signal]);
});

test("Library pages retain conversation scope, cursor escaping, and cancellation", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const controller = new AbortController();
  const client = createOpenTeamClient({
    baseUrl: "http://openteam.test",
    fetch: (async (url, init) => {
      calls.push({ url: String(url), init });
      return Response.json({ items: [], nextCursor: null });
    }) as typeof fetch,
  });
  await client.channelLibrary("channel/1", "123.2", controller.signal);
  expect(calls[0]?.url).toBe(
    "http://openteam.test/api/v0/channels/channel%2F1/library?before=123.2"
  );
  expect(calls[0]?.init?.signal).toBe(controller.signal);
});

describe("external messaging binding endpoints", () => {
  test("reads, saves and removes a connection's messaging binding", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof globalThis.fetch;
    const client = createOutcomeGoClient({ baseUrl: "http://outcomego.test/", fetch });

    await client.externalMessaging("conn/1");
    await client.putExternalMessaging("conn/1", {
      enabled: true,
      botId: "00000000-0000-4000-8000-000000000001",
    });
    await client.deleteExternalMessaging("conn/1");
    await client.pollPluginDeviceLink("conn/1");
    await client.cancelPluginDeviceLink("conn/1", "session-1");

    const url = "http://outcomego.test/api/v0/plugin-connections/conn%2F1/messaging";
    expect(calls.map((call) => [call.url, call.init?.method ?? "GET"])).toEqual([
      [url, "GET"],
      [url, "PUT"],
      [url, "DELETE"],
      ["http://outcomego.test/api/v0/plugin-connections/conn%2F1/device-link/poll", "POST"],
      ["http://outcomego.test/api/v0/plugin-connections/conn%2F1/device-link/cancel", "POST"],
    ]);
    expect(JSON.parse(String(calls[4]?.init?.body))).toEqual({ sessionId: "session-1" });
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({
      enabled: true,
      botId: "00000000-0000-4000-8000-000000000001",
    });
  });
});

test("notification settings and test-send use the selected plugin connection", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return Response.json({ status: "failed", code: "signature", message: "请检查签名。", retryable: false });
  }) as typeof globalThis.fetch;
  const client = createOutcomeGoClient({ baseUrl: "http://outcomego.test", fetch });
  await client.pluginNotifications("account/1");
  const update = { enabled: false, categories: ["action"], botMessageLevel: "final_only" } as const;
  await client.putPluginNotifications("account/1", update);
  expect(await client.testPluginNotification("account/2")).toEqual({
    status: "failed", code: "signature", message: "请检查签名。", retryable: false,
  });
  expect(calls.map(({ url, init }) => [url, init?.method ?? "GET"])).toEqual([
    ["http://outcomego.test/api/v0/plugin-connections/account%2F1/notifications", "GET"],
    ["http://outcomego.test/api/v0/plugin-connections/account%2F1/notifications", "PUT"],
    ["http://outcomego.test/api/v0/plugin-connections/account%2F2/notifications/test", "POST"],
  ]);
  expect(JSON.parse(String(calls[1]?.init?.body))).toEqual(update);
});

test("stopping a group round sends the expected runs so a late stop stays stale", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return Response.json({ ok: true, stoppedRunIds: [], backgroundWorkPending: false, stale: true });
  }) as unknown as typeof globalThis.fetch;
  const client = createOutcomeGoClient({ baseUrl: "http://outcomego.test", fetch });

  const stale = await client.stopChannelRound("channel/1", ["run-1", "run-2"]);
  expect(stale.stale).toBe(true);
  expect(calls[0]?.url).toBe("http://outcomego.test/api/v0/channels/channel%2F1/round/stop");
  expect(calls[0]?.init?.method).toBe("POST");
  expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
    expectedRunIds: ["run-1", "run-2"],
  });

  await client.stopChannelRound("channel/1");
  expect(calls[1]?.init?.body).toBeUndefined();
});
