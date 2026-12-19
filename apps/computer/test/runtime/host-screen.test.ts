import { afterEach, describe, expect, test } from "bun:test";
import { createJimp } from "@jimp/core";
import jpeg from "@jimp/js-jpeg";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComputerTurnRequest } from "@outcomego/contracts";
import { DESKTOP_CAPABILITY_TOOLS } from "@outcomego/contracts/desktop-capabilities";
import { HOST_SCREEN_TOOL_NAME } from "@outcomego/contracts/host-screen";
import { MachineDirectory, type RegisteredMachine } from "../../src/machine-directory";
import { NativeToolExecutor } from "../../src/native-tool-executor";
import { ComputerRuntime } from "../../src/runtime";
import { repairImageHistory } from "../../src/runtime/image-input";
import { RuntimeTools } from "../../src/runtime/tools";
import type { ActiveTurn } from "../../src/runtime/types";

const Jimp = createJimp({ formats: [jpeg] });

const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((path) => rm(path, { recursive: true, force: true }))
  );
});

const makeTurn = (subagentType: ActiveTurn["subagentType"], overrides: Record<string, unknown> = {}): ActiveTurn =>
  ({
    runId: "run-host-screen",
    botId: subagentType ? "bot-worker" : "bot-parent",
    screenBotId: "bot-parent",
    channelId: "channel-1",
    contextSessionId: "ctx-1",
    conversationId: "conv-1",
    deliveryId: null,
    cwd: "/workspace",
    instructions: "system",
    userInfoMessage: null,
    todoUpdate: null,
    resetSelfSummaryCount: false,
    requestSource: "turn",
    outcomesEnabled: false,
    groupTasksEnabled: false,
    turnId: "turn-1",
    session: null,
    sessionPath: null,
    sessionAttached: false,
    queue: {} as ActiveTurn["queue"],
    unsubscribe: null,
    assistantOrdinal: 0,
    currentAssistantId: null,
    currentReasoningId: null,
    startedItems: new Set(),
    toolArgs: new Map(),
    lastStopReason: null,
    lastErrorMessage: null,
    sentMessageCount: 0,
    initialUserStarted: false,
    pluginNamespaces: [],
    attachmentTempDirectories: [],
    imageGenerationCalls: 0,
    runtimeProfile: subagentType ? "subagent" : "agent",
    subagentType,
    ...overrides,
  }) as unknown as ActiveTurn;

const makeRuntimeTools = (workspaceRoot: string) =>
  new RuntimeTools({} as never, "http://server.invalid", "token", workspaceRoot, workspaceRoot);

describe("HostScreen tool catalog gating", () => {
  test("never appears in DESKTOP_CAPABILITY_TOOLS", () => {
    expect(DESKTOP_CAPABILITY_TOOLS.some((tool) => tool.name === HOST_SCREEN_TOOL_NAME)).toBe(false);
  });

  test("only appears in customTools for a graphical computerUse worker when screenAvailable is true", () => {
    const tools = makeRuntimeTools("/tmp");
    const visibleNames = (active: ActiveTurn) => {
      const direct = tools.customTools(active).map((tool) => tool.name);
      const dynamic = (tools as any)
        .dynamicCatalog(active)
        .flatMap((namespace: { tools: Array<{ name: string }> }) => namespace.tools.map((tool) => tool.name));
      return { direct, dynamic, all: [...direct, ...dynamic] };
    };

    const graphicalOn = visibleNames(makeTurn("computerUse", { screenAvailable: true }));
    expect(graphicalOn.direct).toContain(HOST_SCREEN_TOOL_NAME);
    expect(graphicalOn.dynamic).not.toContain(HOST_SCREEN_TOOL_NAME);

    const hostScreenTool = tools
      .customTools(makeTurn("computerUse", { screenAvailable: true }))
      .find((tool) => tool.name === HOST_SCREEN_TOOL_NAME) as any;
    expect(hostScreenTool.executionMode).toBe("sequential");
    expect(hostScreenTool.prepareArguments({ action: "left_click", x: 10, y: 20, machineId: "mac-1" })).toEqual({
      action: "click",
      button: "left",
      x: 10,
      y: 20,
      machineId: "mac-1",
    });

    // All non-qualifying profiles and screenAvailable=false must not see HostScreen.
    const hiddenTurns: Array<[string, ActiveTurn]> = [
      ["voice child", makeTurn("computerUse", { screenAvailable: true, disableHostScreen: true })],
      ["main agent with screenAvailable=true", makeTurn(null, { screenAvailable: true })],
      ["computerUse worker with screenAvailable=false", makeTurn("computerUse", { screenAvailable: false })],
      ["computerUse worker with screenAvailable undefined", makeTurn("computerUse")],
      [
        "research_readonly computerUse worker",
        makeTurn("computerUse", { accessMode: "research_readonly", screenAvailable: true }),
      ],
      ["executor subagent", makeTurn("executor", { screenAvailable: true })],
      ["knowledgeWork subagent", makeTurn("knowledgeWork", { screenAvailable: true })],
      ["videoReview subagent", makeTurn("videoReview", { screenAvailable: true })],
      ["watchVideo subagent", makeTurn("watchVideo", { screenAvailable: true })],
      [
        "automation run",
        makeTurn(null, { requestSource: "automation", screenAvailable: true }),
      ],
    ];
    for (const [label, active] of hiddenTurns) {
      expect(visibleNames(active).all, label).not.toContain(HOST_SCREEN_TOOL_NAME);
    }
  });

  test("adds the Mac screen delegation hint to the main agent's Task tool only when screenAvailable is true", () => {
    const tools = makeRuntimeTools("/tmp");
    const taskDescription = (active: ActiveTurn) =>
      tools.customTools(active).find((tool) => tool.name === "Task")?.description;

    const mainAvailable = taskDescription(makeTurn(null, { screenAvailable: true }));
    expect(mainAvailable).toBeDefined();
    expect(mainAvailable).toContain("computerUse");
    expect(mainAvailable).toContain("HostScreen");
    expect(mainAvailable).toContain("Mac");

    const mainUnavailable = taskDescription(makeTurn(null, { screenAvailable: false }));
    expect(mainUnavailable).toBeDefined();
    expect(mainUnavailable).not.toContain("HostScreen");

    const mainGraphicalDisabled = taskDescription(
      makeTurn(null, {
        screenAvailable: true,
        taskConfiguration: { executorProfiles: [], graphicalAvailable: false },
      })
    );
    expect(mainGraphicalDisabled).toBeDefined();
    expect(mainGraphicalDisabled).not.toContain("HostScreen");

    const automation = taskDescription(makeTurn(null, { requestSource: "automation", screenAvailable: true }));
    expect(automation).toBeDefined();
    expect(automation).not.toContain("HostScreen");
  });
});

describe("MachineDirectory and NativeToolExecutor screen routing", () => {
  test("screenAvailable reflects connected relay Macs with ready or needs_permission screen state", async () => {
    const check = async (rows: RegisteredMachine[]) => {
      const directory = new MachineDirectory("http://server.invalid", "tok", "http://bridge.invalid", (async () =>
        Response.json(rows)) as unknown as typeof fetch);
      return directory.screenAvailable();
    };

    expect(
      await check([
        { machineId: "mac-1", label: "Mac", bridgeUrl: null, transport: "relay", enabled: true, connected: true, screen: "ready" },
      ])
    ).toBe(true);
    expect(
      await check([
        { machineId: "mac-1", label: "Mac", bridgeUrl: null, transport: "relay", enabled: true, connected: true, screen: "needs_permission" },
      ])
    ).toBe(true);
    expect(
      await check([
        { machineId: "mac-1", label: "Mac", bridgeUrl: null, transport: "relay", enabled: true, connected: true, screen: "off" },
      ])
    ).toBe(false);
    // Enterprise mode reports screen: "unavailable" for every machine.
    expect(
      await check([
        { machineId: "mac-1", label: "Mac", bridgeUrl: null, transport: "relay", enabled: true, connected: true, screen: "unavailable" },
      ])
    ).toBe(false);
    expect(
      await check([
        { machineId: "mac-1", label: "Mac", bridgeUrl: null, transport: "relay", enabled: true, connected: false, screen: "ready" },
      ])
    ).toBe(false);
    expect(
      await check([
        { machineId: "mac-1", label: "Mac", bridgeUrl: "http://bridge.invalid", transport: "direct", enabled: true, connected: true, screen: "ready" },
      ])
    ).toBe(false);
  });

  test("screenMachine requests /api/v0/internal/machines/screen and forwards 403/404/409 refusal messages", async () => {
    const urls: string[] = [];
    const directory = new MachineDirectory("http://server.invalid", "tok", "http://bridge.invalid", (async (input: string | URL | Request) => {
      const url = String(input);
      urls.push(url);
      if (url.includes("machineId=enterprise")) {
        return Response.json(
          { error: { code: "screen_space_unsupported", message: "Screen control of the user's Mac is not available in an enterprise space." } },
          { status: 403 }
        );
      }
      if (url.includes("machineId=missing")) {
        return Response.json(
          { error: { code: "screen_machine_unknown", message: "No computer has machineId missing." } },
          { status: 404 }
        );
      }
      return Response.json({ machineId: "mac-1", label: "Studio Mac" });
    }) as unknown as typeof fetch);

    expect(await directory.screenMachine("bot-parent", "chan-1", "mac-1")).toBe("mac-1");
    expect(urls[0]).toBe("http://server.invalid/api/v0/internal/machines/screen?botId=bot-parent&channelId=chan-1&machineId=mac-1");
    await expect(directory.screenMachine("bot-parent", undefined, "enterprise")).rejects.toThrow(
      "Screen control of the user's Mac is not available in an enterprise space."
    );
    await expect(directory.screenMachine("bot-parent", undefined, "missing")).rejects.toThrow(
      "No computer has machineId missing."
    );
  });

  test("desktopCapability routes HostScreen through screenMachine, strips machineId from arguments, and listMachines includes screen state", async () => {
    const root = await mkdtemp(join(tmpdir(), "outcomego-host-screen-exec-"));
    temporaryRoots.push(root);
    const previousFetch = globalThis.fetch;
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const machines: RegisteredMachine[] = [
      {
        machineId: "mac-studio",
        label: "Studio Mac",
        bridgeUrl: null,
        transport: "relay",
        enabled: true,
        connected: true,
        messages: "off",
        screen: "ready",
      },
    ];
    try {
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ url, method, body });
        if (url === "http://server.invalid/api/v0/internal/machines") {
          return Response.json(machines);
        }
        if (url.startsWith("http://server.invalid/api/v0/internal/machines/screen?")) {
          return Response.json({ machineId: "mac-studio", label: "Studio Mac" });
        }
        if (url === "http://server.invalid/api/v0/internal/machines/mac-studio/bridge/v1/capabilities") {
          return Response.json({
            kind: "image",
            data: "ZmFrZQ==",
            mimeType: "image/jpeg",
            frame: { display: 0, width: 1280, height: 720, displays: 1 },
            actions: ["click"],
            machineId: "mac-studio",
            label: "Studio Mac",
          });
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch;

      const executor = new NativeToolExecutor({
        agentDir: root,
        controlToken: "control-token",
        serverUrl: "http://server.invalid",
      });

      const listResult = await executor.listMachines();
      const parsedList = JSON.parse((listResult.content[0] as { text: string }).text);
      expect(parsedList.machines).toEqual([
        {
          machineId: "mac-studio",
          label: "Studio Mac",
          connected: true,
          messages: "off",
          screen: "ready",
        },
      ]);

      await executor.desktopCapability(
        HOST_SCREEN_TOOL_NAME,
        "bot-worker",
        { action: "click", x: 100, y: 200, machineId: "mac-studio" },
        undefined,
        "call-1",
        "subagent-channel",
        "bot-parent"
      );

      const screenLookup = calls.find((entry) => entry.url.includes("/api/v0/internal/machines/screen?"));
      expect(screenLookup?.url).toBe(
        "http://server.invalid/api/v0/internal/machines/screen?botId=bot-parent&machineId=mac-studio"
      );
      const bridgeCall = calls.find((entry) => entry.url.endsWith("/v1/capabilities"));
      expect(bridgeCall?.body).toEqual({
        tool: HOST_SCREEN_TOOL_NAME,
        botId: "bot-worker",
        callId: "call-1",
        machineId: "mac-studio",
        arguments: { action: "click", x: 100, y: 200 },
      });
    } finally {
      globalThis.fetch = previousFetch;
    }
  });
});

describe("HostScreen execution, image fidelity, and no-disk-write guarantee", () => {
  test("preserves 1280x720 JPEG dimensions into conversation and through repairImageHistory without writing to screenshotDirectory", async () => {
    const root = await mkdtemp(join(tmpdir(), "outcomego-host-screen-tool-"));
    temporaryRoots.push(root);
    const jpegBytes = await new Jimp({ width: 1280, height: 720, color: 0x224466ff }).getBuffer("image/jpeg", {
      quality: 70,
    });
    const tools = makeRuntimeTools(root);
    let capturedCall: { tool: string; botId: string; args: unknown; routeBotId?: string } | undefined;
    (tools as any).nativeToolExecutor.desktopCapability = async (
      tool: string,
      botId: string,
      args: unknown,
      _signal?: AbortSignal,
      _callId?: string,
      _channelId?: string,
      routeBotId?: string
    ) => {
      capturedCall = { tool, botId, args, routeBotId };
      return {
        kind: "image",
        data: jpegBytes.toString("base64"),
        mimeType: "image/jpeg",
        frame: { display: 1, width: 1280, height: 720, displays: 2 },
        actions: ["click", "type"],
        machineId: "mac-studio",
        label: "Studio Mac",
      };
    };

    const active = makeTurn("computerUse", {
      cwd: root,
      screenAvailable: true,
      lastGraphicalSurface: "computer",
    });
    const hostScreen = tools.customTools(active).find((tool) => tool.name === HOST_SCREEN_TOOL_NAME)!;
    const result = await hostScreen.execute(
      "call-hs-1",
      {
        action: "left_click",
        x: 320,
        y: 180,
        machineId: "mac-studio",
        then: [{ action: "type", text: "secret-text" }],
      },
      undefined,
      undefined,
      {} as never
    );

    expect(capturedCall).toEqual({
      tool: HOST_SCREEN_TOOL_NAME,
      botId: "bot-worker",
      routeBotId: "bot-parent",
      args: {
        action: "click",
        button: "left",
        x: 320,
        y: 180,
        machineId: "mac-studio",
        then: [{ action: "type", text: "secret-text" }],
      },
    });
    expect(active.lastGraphicalSurface).toBeUndefined();

    const textPart = result.content[0] as { type: "text"; text: string };
    const imagePart = result.content[1] as { type: "image"; data: string; mimeType: string };
    expect(textPart.type).toBe("text");
    expect(textPart.text).toContain("Studio Mac");
    expect(textPart.text).toContain("click, type");
    expect(textPart.text).toContain("1280x720");
    expect(textPart.text).toContain("display 1 of 2");
    expect(textPart.text).toContain("pixel space");

    expect(imagePart.type).toBe("image");
    expect(imagePart.mimeType).toBe("image/jpeg");
    const returnedImage = await Jimp.read(Buffer.from(imagePart.data, "base64"));
    expect([returnedImage.width, returnedImage.height]).toEqual([1280, 720]);

    // History revalidation must keep the exact 1280x720 pixel dimensions.
    const [repaired] = await repairImageHistory([
      {
        role: "toolResult",
        toolName: HOST_SCREEN_TOOL_NAME,
        content: [imagePart],
      },
    ]);
    const repairedPart = repaired!.content[0] as { type: "image"; data: string; mimeType: string };
    const repairedImage = await Jimp.read(Buffer.from(repairedPart.data, "base64"));
    expect([repairedImage.width, repairedImage.height]).toEqual([1280, 720]);

    // HostScreen must never save screenshots into screenshotDirectory.
    const entries = await readdir(root);
    expect(entries).toEqual([]);
    expect(JSON.stringify(result.details)).not.toContain("secret-text");
    expect(JSON.stringify(result.details)).not.toContain(jpegBytes.toString("base64"));
  });

  test("preserves stable and stabilityNote from desktop response in summary and details", async () => {
    const root = await mkdtemp(join(tmpdir(), "outcomego-host-screen-stable-"));
    temporaryRoots.push(root);
    const jpegBytes = await new Jimp({ width: 1280, height: 720, color: 0x112233ff }).getBuffer("image/jpeg", {
      quality: 70,
    });
    const tools = makeRuntimeTools(root);
    const stabilityNote =
      "The screen was still changing and did not stabilize within 2000ms; returning the latest frame.";
    let stableFlag = false;
    (tools as any).nativeToolExecutor.desktopCapability = async () => ({
      kind: "image",
      data: jpegBytes.toString("base64"),
      mimeType: "image/jpeg",
      frame: { display: 0, width: 1280, height: 720, displays: 1 },
      actions: ["click"],
      machineId: "mac-studio",
      label: "Studio Mac",
      stable: stableFlag,
      ...(stableFlag ? {} : { stabilityNote }),
    });

    const active = makeTurn("computerUse", { cwd: root, screenAvailable: true });
    const hostScreen = tools.customTools(active).find((tool) => tool.name === HOST_SCREEN_TOOL_NAME)!;

    // Unstable response must tell the model explicitly and preserve stable: false in details.
    const unstableResult = await hostScreen.execute(
      "call-unstable",
      { action: "click", x: 100, y: 100, machineId: "mac-studio" },
      undefined,
      undefined,
      {} as never
    );
    const unstableSummary = (unstableResult.content[0] as { type: "text"; text: string }).text;
    expect(unstableSummary).toContain("did not stabilize within 2000ms");
    expect(unstableResult.details.stable).toBe(false);

    // Stable response preserves stable: true in details.
    stableFlag = true;
    const stableResult = await hostScreen.execute(
      "call-stable",
      { action: "click", x: 100, y: 100, machineId: "mac-studio" },
      undefined,
      undefined,
      {} as never
    );
    expect(stableResult.details.stable).toBe(true);
  });
});

describe("ComputerRuntime screenAvailable computation", () => {
  test("computes screenAvailable only for the main agent and graphical computerUse workers", async () => {
    const cases: Array<{ label: string; request: Partial<ComputerTurnRequest>; expectedCalls: number; expectedAvailable: boolean | undefined }> = [
      { label: "main agent", request: { runtimeProfile: "agent", requestSource: "turn" }, expectedCalls: 1, expectedAvailable: true },
      { label: "graphical computerUse worker", request: { runtimeProfile: "subagent", subagentType: "computerUse" }, expectedCalls: 1, expectedAvailable: true },
      { label: "research_readonly computerUse worker", request: { runtimeProfile: "subagent", subagentType: "computerUse", accessMode: "research_readonly" }, expectedCalls: 0, expectedAvailable: undefined },
      { label: "executor worker", request: { runtimeProfile: "subagent", subagentType: "executor" }, expectedCalls: 0, expectedAvailable: undefined },
      { label: "automation run", request: { runtimeProfile: "agent", requestSource: "automation" }, expectedCalls: 0, expectedAvailable: undefined },
    ];

    for (const scenario of cases) {
      const runtime = Object.create(ComputerRuntime.prototype) as any;
      let screenCalls = 0;
      let observedActive: ActiveTurn | undefined;
      Object.assign(runtime, {
        activeByRun: new Map(),
        activeByContext: new Map(),
        agentDir: "/tmp",
        authPath: "/tmp/auth.json",
        start: async () => {},
        resolveModel: () => {},
        modelRuntime: { checkAuth: async () => true },
        diskPressure: { claim: async () => null },
        installNotice: { claim: async () => null },
        processNotice: { claim: async () => null },
        tools: {
          messagesAvailable: async () => false,
          screenAvailable: async () => {
            screenCalls++;
            return true;
          },
          userForms: { beginTurn: async () => {} },
        },
        botStore: {
          openForWake: async () => {
            observedActive = [...runtime.activeByRun.values()][0];
            throw new Error("stop-after-setup");
          },
        },
        cleanup: async (active: ActiveTurn) => {
          runtime.activeByRun.delete(active.runId);
          runtime.activeByContext.delete(active.contextSessionId);
        },
      });

      const req = {
        runId: `run-${scenario.label}`,
        contextSessionId: `ctx-${scenario.label}`,
        botId: "bot-1",
        model: "openai/test",
        instructions: "test",
        ...scenario.request,
      } as ComputerTurnRequest;

      await expect(runtime.run(req)).rejects.toThrow("stop-after-setup");
      expect(screenCalls, scenario.label).toBe(scenario.expectedCalls);
      expect(observedActive?.screenAvailable, scenario.label).toBe(scenario.expectedAvailable);
    }
  });
});
