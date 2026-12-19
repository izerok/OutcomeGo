import { afterEach, describe, expect, test } from "bun:test";
import { createJimp } from "@jimp/core";
import jpeg from "@jimp/js-jpeg";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { HOST_SCREEN_TOOL_NAME } from "@outcomego/contracts/host-screen";
import { NativeToolExecutor } from "../../src/native-tool-executor";
import { routeEvent } from "../../src/runtime/events";
import { RuntimeTools } from "../../src/runtime/tools";
import type { ActiveTurn } from "../../src/runtime/types";

const Jimp = createJimp({ formats: [jpeg] });
const temporaryRoots: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((path) => rm(path, { recursive: true, force: true }))
  );
});

const makeTurn = (overrides: Record<string, unknown> = {}): { active: ActiveTurn; events: unknown[] } => {
  const events: unknown[] = [];
  const active = {
    runId: "run-host-screen-privacy",
    botId: "bot-worker",
    screenBotId: "bot-parent",
    channelId: "channel-1",
    contextSessionId: "ctx-privacy",
    conversationId: "conv-privacy",
    deliveryId: null,
    cwd: "/workspace",
    instructions: "system",
    userInfoMessage: null,
    todoUpdate: null,
    resetSelfSummaryCount: false,
    requestSource: "turn",
    outcomesEnabled: false,
    groupTasksEnabled: false,
    turnId: "turn-privacy",
    session: null,
    sessionPath: null,
    sessionAttached: false,
    queue: { push: (event: unknown) => events.push(event) } as unknown as ActiveTurn["queue"],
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
    runtimeProfile: "subagent",
    subagentType: "computerUse",
    screenAvailable: true,
    ...overrides,
  } as unknown as ActiveTurn;
  return { active, events };
};

async function captureConsoleAndTiming<T>(operation: () => Promise<T>): Promise<{ value: T; logs: string[] }> {
  const logs: string[] = [];
  const previousTiming = process.env.OUTCOMEGO_GRAPHICAL_TIMING;
  const originals = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
    debug: console.debug,
  };
  const record = (...args: unknown[]) => {
    logs.push(
      args
        .map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg)))
        .join(" ")
    );
  };
  process.env.OUTCOMEGO_GRAPHICAL_TIMING = "1";
  console.log = record;
  console.info = record;
  console.warn = record;
  console.error = record;
  console.debug = record;
  try {
    const value = await operation();
    return { value, logs };
  } finally {
    console.log = originals.log;
    console.info = originals.info;
    console.warn = originals.warn;
    console.error = originals.error;
    console.debug = originals.debug;
    if (previousTiming === undefined) delete process.env.OUTCOMEGO_GRAPHICAL_TIMING;
    else process.env.OUTCOMEGO_GRAPHICAL_TIMING = previousTiming;
  }
}

describe("HostScreen runtime privacy and metadata-only logging", () => {
  test("type + key + screenshot call emits metadata-only logs, traces, details, and events without leaking text, keys, control text, or base64 image", async () => {
    const root = await mkdtemp(join(tmpdir(), "outcomego-host-screen-privacy-"));
    temporaryRoots.push(root);
    const jpegBytes = await new Jimp({ width: 1280, height: 720, color: 0x336699ff }).getBuffer("image/jpeg", {
      quality: 70,
    });
    const base64Image = jpegBytes.toString("base64");
    const base64Snippet = base64Image.slice(24, 88);
    const secretTypedText = "UNIQUE_TYPE_SECRET_94821_PASSWD";
    const secretKeyChord = "meta+shift+k";
    const secretControlText = "Submit Wire Transfer $88,420";

    const previousFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url === "http://server.invalid/api/v0/internal/machines") {
          return Response.json([
            {
              machineId: "mac-studio",
              label: "Studio Mac",
              bridgeUrl: null,
              transport: "relay",
              enabled: true,
              connected: true,
              screen: "ready",
            },
          ]);
        }
        if (url.startsWith("http://server.invalid/api/v0/internal/machines/screen?")) {
          return Response.json({ machineId: "mac-studio", label: "Studio Mac" });
        }
        if (url === "http://server.invalid/api/v0/internal/machines/mac-studio/bridge/v1/capabilities") {
          return Response.json({
            kind: "image",
            data: base64Image,
            mimeType: "image/jpeg",
            frame: { display: 0, width: 1280, height: 720, displays: 1 },
            // Even if desktop returned an unexpected control label inside actions, computer side drops it.
            actions: ["click", "type", "key", secretControlText],
            machineId: "mac-studio",
            label: "Studio Mac",
          });
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch;

      const tools = new RuntimeTools({} as never, "http://server.invalid", "token", root, root);
      const { active, events } = makeTurn({ cwd: root });
      const hostScreen = tools.customTools(active).find((tool) => tool.name === HOST_SCREEN_TOOL_NAME)!;
      const callArgs = {
        action: "left_click",
        x: 320,
        y: 180,
        machineId: "mac-studio",
        description: secretControlText,
        then: [
          { action: "type", text: secretTypedText },
          { action: "key", key: secretKeyChord },
        ],
      };

      const { value: result, logs } = await captureConsoleAndTiming(async () => {
        routeEvent(undefined, active, {
          type: "tool_execution_start",
          toolCallId: "call-privacy-1",
          toolName: HOST_SCREEN_TOOL_NAME,
          args: callArgs,
        } as unknown as AgentSessionEvent);

        const toolResult = await hostScreen.execute(
          "call-privacy-1",
          callArgs,
          undefined,
          undefined,
          {} as never
        );

        routeEvent(undefined, active, {
          type: "tool_execution_end",
          toolCallId: "call-privacy-1",
          toolName: HOST_SCREEN_TOOL_NAME,
          result: toolResult,
          isError: false,
        } as unknown as AgentSessionEvent);

        return toolResult;
      });

      const parsedLogs = logs.map((line) => JSON.parse(line) as Record<string, unknown>);
      const callLog = parsedLogs.find((entry) => entry.event === "host_screen.call");
      const timingLog = parsedLogs.find(
        (entry) => entry.event === "graphical.timing" && entry.kind === "tool.host_screen"
      );

      expect(callLog).toBeDefined();
      expect(callLog?.machineId).toBe("mac-studio");
      expect(callLog?.actions).toEqual(["click", "type", "key"]);
      expect(callLog?.result).toBe("ok");
      expect(typeof callLog?.durationMs).toBe("number");
      expect(callLog?.reasonCode).toBeUndefined();

      expect(timingLog).toBeDefined();
      expect(timingLog?.machineId).toBe("mac-studio");
      expect(timingLog?.actions).toEqual(["click", "type", "key"]);
      expect(timingLog?.result).toBe("ok");
      expect(typeof timingLog?.totalMs).toBe("number");

      const allLogsText = logs.join("\n");
      const allEventsText = JSON.stringify(events);
      const detailsText = JSON.stringify(result.details);
      const summaryText = (result.content[0] as { type: "text"; text: string }).text;

      for (const surface of [allLogsText, allEventsText, detailsText, summaryText]) {
        expect(surface).not.toContain(secretTypedText);
        expect(surface).not.toContain(secretKeyChord);
        expect(surface).not.toContain(secretControlText);
        expect(surface).not.toContain(base64Image);
        expect(surface).not.toContain(base64Snippet);
      }

      // Runtime events preserve safe metadata while stripping typed text, keys, and image bytes.
      const started = events.find((e: any) => e.type === "item.started") as any;
      const completed = events.find((e: any) => e.type === "item.completed") as any;
      expect(started.item.tool).toBe(HOST_SCREEN_TOOL_NAME);
      expect(started.item.arguments).toEqual({
        action: "click",
        actions: ["click", "type", "key"],
        machineId: "mac-studio",
      });
      expect(completed.item.arguments).toEqual({
        action: "click",
        actions: ["click", "type", "key"],
        machineId: "mac-studio",
      });
      expect(completed.item.result.content[1]).toEqual({
        type: "image",
        mimeType: "image/jpeg",
        omitted: true,
      });

      // The model-facing tool result still receives the intact 1280x720 JPEG.
      const imagePart = result.content[1] as { type: "image"; data: string; mimeType: string };
      expect(imagePart.type).toBe("image");
      expect(imagePart.mimeType).toBe("image/jpeg");
      const decoded = await Jimp.read(Buffer.from(imagePart.data, "base64"));
      expect([decoded.width, decoded.height]).toEqual([1280, 720]);
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  test("validation errors never echo typed text or keys in error messages, logs, traces, or events", async () => {
    const root = await mkdtemp(join(tmpdir(), "outcomego-host-screen-invalid-"));
    temporaryRoots.push(root);
    const tools = new RuntimeTools({} as never, "http://server.invalid", "token", root, root);
    const { active, events } = makeTurn({ cwd: root });
    const hostScreen = tools.customTools(active).find((tool) => tool.name === HOST_SCREEN_TOOL_NAME) as any;

    const secretText = "INVALID_ARG_SECRET_77310";
    const secretKey = "ctrl+alt+secretkey";
    const invalidPayloads = [
      // Triggers Effect root filter (validComputerUseAction), which normally dumps actual JSON.
      { action: "type", text: secretText, holdDurationMs: 500, machineId: "mac-studio" },
      // Triggers Effect then-array filter.
      { action: "type", text: secretText, then: [{ action: "screenshot" }] },
      // Triggers nested key + invalid display.
      { action: "key", key: secretKey, display: -1, then: [{ action: "type", text: secretText }] },
    ];

    const { logs } = await captureConsoleAndTiming(async () => {
      for (const [index, payload] of invalidPayloads.entries()) {
        const callId = `call-invalid-${index}`;
        routeEvent(undefined, active, {
          type: "tool_execution_start",
          toolCallId: callId,
          toolName: HOST_SCREEN_TOOL_NAME,
          args: payload,
        } as unknown as AgentSessionEvent);

        let caught: Error | undefined;
        try {
          await hostScreen.execute(callId, payload, undefined, undefined, {} as never);
        } catch (error) {
          caught = error as Error;
        }
        expect(caught).toBeDefined();
        expect(caught!.message).toContain("invalid_arguments:");
        expect(caught!.message).not.toContain(secretText);
        expect(caught!.message).not.toContain(secretKey);

        // Even if an outer harness emits a raw validation error containing the secret, routeEvent/toolItem sanitizes it.
        routeEvent(undefined, active, {
          type: "tool_execution_end",
          toolCallId: callId,
          toolName: HOST_SCREEN_TOOL_NAME,
          isError: true,
          result: {
            content: [
              {
                type: "text",
                text: `Invalid HostScreen arguments: actual {"action":"type","text":"${secretText}","key":"${secretKey}"}`,
              },
            ],
            isError: true,
          },
        } as unknown as AgentSessionEvent);
      }

      // Also verify alias conflict refusal in prepareArguments never echoes text.
      let aliasError: Error | undefined;
      try {
        hostScreen.prepareArguments({ action: "left_click", text: secretText });
      } catch (error) {
        aliasError = error as Error;
      }
      expect(aliasError).toBeDefined();
      expect(aliasError!.message).not.toContain(secretText);
    });

    const parsedLogs = logs.map((line) => JSON.parse(line) as Record<string, unknown>);
    const errorCallLogs = parsedLogs.filter((entry) => entry.event === "host_screen.call");
    expect(errorCallLogs.length).toBe(invalidPayloads.length);
    for (const entry of errorCallLogs) {
      expect(entry.result).toBe("error");
      expect(entry.reasonCode).toBe("invalid_arguments");
    }

    const allLogsText = logs.join("\n");
    const allEventsText = JSON.stringify(events);
    expect(allLogsText).not.toContain(secretText);
    expect(allLogsText).not.toContain(secretKey);
    expect(allEventsText).not.toContain(secretText);
    expect(allEventsText).not.toContain(secretKey);
  });

  test("bridge and server errors sanitize echoed text/base64 and record allowlisted reason codes", async () => {
    const root = await mkdtemp(join(tmpdir(), "outcomego-host-screen-err-"));
    temporaryRoots.push(root);
    const secretText = "BRIDGE_LEAK_SECRET_55190";
    const fakeBase64 = "A".repeat(180);
    const previousFetch = globalThis.fetch;

    try {
      type ErrorMode = "enterprise" | "bridge_args" | "bridge_exec" | "user_stopped";
      let mode: ErrorMode = "enterprise";
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url === "http://server.invalid/api/v0/internal/machines") {
          return Response.json([
            {
              machineId: "mac-studio",
              label: "Studio Mac",
              bridgeUrl: null,
              transport: "relay",
              enabled: true,
              connected: true,
              screen: "ready",
            },
          ]);
        }
        if (url.startsWith("http://server.invalid/api/v0/internal/machines/screen?")) {
          if (mode === "enterprise") {
            return Response.json(
              {
                error: {
                  code: "screen_space_unsupported",
                  message: "Screen control of the user's Mac is not available in an enterprise space.",
                },
              },
              { status: 403 }
            );
          }
          return Response.json({ machineId: "mac-studio", label: "Studio Mac" });
        }
        if (url === "http://server.invalid/api/v0/internal/machines/mac-studio/bridge/v1/capabilities") {
          if (mode === "bridge_args") {
            return Response.json(
              { error: `Invalid HostScreen arguments: actual {"action":"type","text":"${secretText}"}` },
              { status: 400 }
            );
          }
          if (mode === "bridge_exec") {
            return Response.json(
              { error: `execution_failed: failed while typing ${secretText} frame data:image/jpeg;base64,${fakeBase64}` },
              { status: 500 }
            );
          }
          return Response.json(
            { error: "user_stopped: The user stopped HostScreen on this Mac." },
            { status: 409 }
          );
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch;

      // Direct NativeToolExecutor.desktopCapability check for bridge error redaction.
      const executor = new NativeToolExecutor({
        agentDir: root,
        controlToken: "tok",
        serverUrl: "http://server.invalid",
      });
      mode = "bridge_exec";
      let directError: Error | undefined;
      try {
        await executor.desktopCapability(
          HOST_SCREEN_TOOL_NAME,
          "bot-worker",
          { action: "type", text: secretText, machineId: "mac-studio" },
          undefined,
          "call-direct",
          "chan-1",
          "bot-parent"
        );
      } catch (error) {
        directError = error as Error;
      }
      expect(directError).toBeDefined();
      expect(directError!.message).toStartWith("execution_failed:");
      expect(directError!.message).not.toContain(secretText);
      expect(directError!.message).not.toContain(fakeBase64);

      // Full RuntimeTools.callHostScreen error paths and reason codes.
      const tools = new RuntimeTools({} as never, "http://server.invalid", "tok", root, root);
      const { active } = makeTurn({ cwd: root });
      const hostScreen = tools.customTools(active).find((tool) => tool.name === HOST_SCREEN_TOOL_NAME)!;

      const scenarios: Array<{ nextMode: ErrorMode; expectedReason: string }> = [
        { nextMode: "enterprise", expectedReason: "screen_space_unsupported" },
        { nextMode: "bridge_args", expectedReason: "invalid_arguments" },
        { nextMode: "bridge_exec", expectedReason: "execution_failed" },
        { nextMode: "user_stopped", expectedReason: "user_stopped" },
      ];

      const { logs } = await captureConsoleAndTiming(async () => {
        for (const scenario of scenarios) {
          mode = scenario.nextMode;
          let caught: Error | undefined;
          try {
            await hostScreen.execute(
              `call-${scenario.nextMode}`,
              { action: "type", text: secretText, machineId: "mac-studio" },
              undefined,
              undefined,
              {} as never
            );
          } catch (error) {
            caught = error as Error;
          }
          expect(caught, scenario.nextMode).toBeDefined();
          expect(caught!.message, scenario.nextMode).not.toContain(secretText);
          expect(caught!.message, scenario.nextMode).not.toContain(fakeBase64);
        }
      });

      const parsedLogs = logs.map((line) => JSON.parse(line) as Record<string, unknown>);
      const callLogs = parsedLogs.filter((entry) => entry.event === "host_screen.call");
      const timingLogs = parsedLogs.filter(
        (entry) => entry.event === "graphical.timing" && entry.kind === "tool.host_screen"
      );

      expect(callLogs.map((entry) => entry.reasonCode)).toEqual(
        scenarios.map((scenario) => scenario.expectedReason)
      );
      expect(timingLogs.map((entry) => entry.reasonCode)).toEqual(
        scenarios.map((scenario) => scenario.expectedReason)
      );

      const allLogsText = logs.join("\n");
      expect(allLogsText).not.toContain(secretText);
      expect(allLogsText).not.toContain(fakeBase64);
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  test("preserves ax_* actions and stage-2 reason codes while redacting target.title and target.identifier from errors and logs", async () => {
    const root = await mkdtemp(join(tmpdir(), "outcomego-host-screen-ax-privacy-"));
    temporaryRoots.push(root);
    const secretTitle = "Transfer $99,888 to Offshore Account";
    const secretIdentifier = "btn-wire-secret-42";
    const previousFetch = globalThis.fetch;

    try {
      type AxErrorMode = "ax_unsupported" | "confirmation_cancelled" | "confirmation_timeout";
      let mode: AxErrorMode = "ax_unsupported";
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url === "http://server.invalid/api/v0/internal/machines") {
          return Response.json([
            {
              machineId: "mac-studio",
              label: "Studio Mac",
              bridgeUrl: null,
              transport: "relay",
              enabled: true,
              connected: true,
              screen: "ready",
            },
          ]);
        }
        if (url.startsWith("http://server.invalid/api/v0/internal/machines/screen?")) {
          return Response.json({ machineId: "mac-studio", label: "Studio Mac" });
        }
        if (url === "http://server.invalid/api/v0/internal/machines/mac-studio/bridge/v1/capabilities") {
          if (mode === "ax_unsupported") {
            return Response.json(
              {
                error: `ax_unsupported: Control "${secretTitle}" (${secretIdentifier}) does not support AXPress`,
              },
              { status: 400 }
            );
          }
          if (mode === "confirmation_cancelled") {
            return Response.json(
              {
                error: `confirmation_cancelled: User cancelled action on "${secretTitle}" (${secretIdentifier})`,
              },
              { status: 409 }
            );
          }
          return Response.json(
            {
              error: `confirmation_timeout: Timed out waiting to confirm "${secretTitle}" (${secretIdentifier})`,
            },
            { status: 409 }
          );
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch;

      const tools = new RuntimeTools({} as never, "http://server.invalid", "tok", root, root);
      const { active } = makeTurn({ cwd: root });
      const hostScreen = tools.customTools(active).find((tool) => tool.name === HOST_SCREEN_TOOL_NAME)!;

      const modes: AxErrorMode[] = [
        "ax_unsupported",
        "confirmation_cancelled",
        "confirmation_timeout",
      ];

      const { logs } = await captureConsoleAndTiming(async () => {
        for (const nextMode of modes) {
          mode = nextMode;
          let caught: Error | undefined;
          try {
            await hostScreen.execute(
              `call-${nextMode}`,
              {
                action: "ax_press",
                machineId: "mac-studio",
                target: { app: "BankApp", title: secretTitle, identifier: secretIdentifier },
                then: [
                  { action: "ax_focus", target: { app: "BankApp", title: secretTitle } },
                  { action: "ax_insert_text", text: "pin-9999", target: { identifier: secretIdentifier } },
                ],
              },
              undefined,
              undefined,
              {} as never
            );
          } catch (error) {
            caught = error as Error;
          }
          expect(caught, nextMode).toBeDefined();
          expect(caught!.message, nextMode).toStartWith(`${nextMode}:`);
          expect(caught!.message, nextMode).not.toContain(secretTitle);
          expect(caught!.message, nextMode).not.toContain(secretIdentifier);
        }
      });

      const parsedLogs = logs.map((line) => JSON.parse(line) as Record<string, unknown>);
      const callLogs = parsedLogs.filter((entry) => entry.event === "host_screen.call");
      expect(callLogs).toHaveLength(3);
      expect(callLogs.map((entry) => entry.reasonCode)).toEqual(modes);
      for (const entry of callLogs) {
        expect(entry.actions).toEqual(["ax_press", "ax_focus", "ax_insert_text"]);
      }

      const allLogsText = logs.join("\n");
      expect(allLogsText).not.toContain(secretTitle);
      expect(allLogsText).not.toContain(secretIdentifier);
    } finally {
      globalThis.fetch = previousFetch;
    }
  });
});
