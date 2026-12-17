import { describe, expect, expectTypeOf, test } from "bun:test";
import { COMPUTER_USE_TOOL } from "../src/index";
import { HOST_BRIDGE_PATHS } from "../src/service-protocol";
import { DESKTOP_CAPABILITY_TOOLS, DESKTOP_MESSAGES_TOOLS } from "../src/desktop-capabilities";
import {
  HOST_SCREEN_STREAM_MAX_FPS,
  HOST_SCREEN_STREAM_MAX_FRAME_BYTES,
  HOST_SCREEN_STREAM_PROTOCOL,
  HOST_SCREEN_TOOL,
  HOST_SCREEN_TOOL_NAME,
  parseHostScreenInput,
  parseHostScreenStreamDeviceMessage,
  type HostScreenAxListItem,
  type HostScreenAxListRequest,
  type HostScreenAxListResponse,
  type HostScreenRunningApp,
  type HostScreenResponse,
  type HostScreenStreamFrameMessage,
  type HostScreenSyncFrameRequest,
  type HostScreenSyncFrameResponse,
  type HostScreenVoiceSessionRequest,
  type HostScreenVoiceSessionResponse,
} from "../src/host-screen";

describe("HostScreen voice bridge", () => {
  test("voice authorization survives parsing and confirmations require valid status", () => {
    const input = { action: "click", voiceSessionId: "session", voiceAuthEpoch: 7 } as const;
    expect(parseHostScreenInput(input)).toEqual(input);
    const event = { type: "voice_confirmation", voiceSessionId: "session", callId: "call", category: "send", status: "pending" } as const;
    expect(parseHostScreenStreamDeviceMessage(event)).toEqual(event);
    expect(parseHostScreenStreamDeviceMessage({ ...event, status: "approve" })).toBeNull();
  });

  test("exposes the desktop routes for voice control", () => {
    expect(HOST_BRIDGE_PATHS).toMatchObject({
      screenVoiceSession: "/v1/screen/voice-session",
      screenSyncFrame: "/v1/screen/sync-frame",
      screenAxList: "/v1/screen/ax-list",
    });
  });

  test("pins the shared request and response shapes for the server and desktop", () => {
    type Frame = { display: number; width: number; height: number };
    expectTypeOf<HostScreenVoiceSessionRequest>().toEqualTypeOf<{
      voiceSessionId: string; voiceAuthEpoch?: number; action: "start" | "stop" | "emergency_stop";
    }>();
    expectTypeOf<HostScreenVoiceSessionResponse>().toEqualTypeOf<{
      ok: true; authEpoch?: number; state: "idle" | "active" | "stopped";
    }>();
    expectTypeOf<HostScreenSyncFrameRequest>().toEqualTypeOf<{
      voiceSessionId?: string; voiceAuthEpoch?: number;
      botId: string; frameSeq: number; display: number; width: number; height: number;
    }>();
    expectTypeOf<HostScreenSyncFrameResponse>().toEqualTypeOf<{
      ok: true; frame: { display: number; width: number; height: number; displays: number };
    }>();
    expectTypeOf<HostScreenAxListRequest>().toEqualTypeOf<{
      voiceSessionId?: string; voiceAuthEpoch?: number;
      app?: string; bundleId?: string; pid?: number; maxItems?: number;
    }>();
    expectTypeOf<HostScreenAxListItem>().toEqualTypeOf<{
      idx: number; role: string; title?: string; identifier?: string;
      x: number; y: number; width: number; height: number; secure: boolean;
    }>();
    expectTypeOf<HostScreenAxListResponse>().toEqualTypeOf<{
      appName?: string; bundleId?: string; pid?: number; frame: Frame; items: HostScreenAxListItem[]; runningApps?: HostScreenRunningApp[];
    }>();
  });
});

describe("HostScreen tool definition", () => {
  test("is named HostScreen and stays out of the main bot's desktop capability catalog", () => {
    expect(HOST_SCREEN_TOOL.name).toBe("HostScreen");
    expect(HOST_SCREEN_TOOL_NAME).toBe("HostScreen");
    expect(DESKTOP_CAPABILITY_TOOLS.map((tool) => tool.name)).not.toContain("HostScreen");
    expect(DESKTOP_MESSAGES_TOOLS as readonly string[]).not.toContain("HostScreen");
  });

  test("describes the user's own Mac, image-pixel coordinates, Background AX mode, and a returned result screen", () => {
    const description = HOST_SCREEN_TOOL.description;
    expect(description).toContain("user's real Mac, not your cloud computer");
    expect(description).toContain("pixels in the most recently returned image");
    expect(description).toContain("Every call returns an image of the resulting screen");
    expect(description).toContain("ax_press");
    expect(description).toContain("ax_focus");
    expect(description).toContain("ax_insert_text");
  });

  test("input schema extends the Computer schema with machineId, display, and Background Accessibility fields without mutating Computer", () => {
    const schema = HOST_SCREEN_TOOL.inputSchema;
    const computer = COMPUTER_USE_TOOL.inputSchema as {
      properties: Record<string, Record<string, unknown>>;
      required: string[];
    };
    expect(Object.keys(schema.properties).sort()).toEqual(
      [...Object.keys(computer.properties), "machineId", "display", "target", "replace", "app", "bundleId", "pid"].sort()
    );
    expect(schema.required).toEqual(computer.required);
    expect(schema.properties.machineId).toMatchObject({ type: "string", minLength: 1, maxLength: 128 });
    expect(schema.properties.display).toMatchObject({ type: "integer", minimum: 0 });
    expect(schema.properties.action?.enum).toEqual(
      expect.arrayContaining(["screenshot", "click", "ax_press", "ax_focus", "ax_insert_text", "focus_app"])
    );
    expect(schema.properties.target).toMatchObject({ type: "object" });
    expect(schema.properties.replace).toMatchObject({ type: "boolean" });
    // Extending for the Mac must not leak into the cloud Computer tool.
    expect(JSON.stringify(computer)).not.toContain("this Mac");
    expect(JSON.stringify(computer)).not.toContain("ax_press");
  });
});

describe("parseHostScreenInput", () => {
  test("accepts all existing Computer actions with routing fields (backward compatible)", () => {
    expect(parseHostScreenInput({ action: "screenshot", machineId: "mac-1", display: 1 })).toEqual({
      action: "screenshot",
      machineId: "mac-1",
      display: 1,
    });
    expect(
      parseHostScreenInput({
        action: "click",
        x: 10,
        y: 20,
        then: [{ action: "type", text: "hello" }, { action: "key", key: "Return" }],
      })
    ).toEqual({
      action: "click",
      x: 10,
      y: 20,
      then: [{ action: "type", text: "hello" }, { action: "key", key: "Return" }],
    });
    expect(parseHostScreenInput({ action: "drag", path: [{ x: 1, y: 1 }, { x: 5, y: 5 }] }).action).toBe("drag");
    expect(parseHostScreenInput({ action: "wait", durationMs: 500 }).action).toBe("wait");
  });

  test("accepts Background Accessibility actions (ax_press, ax_focus, ax_insert_text) by target or coordinates and in then batches", () => {
    expect(
      parseHostScreenInput({
        action: "ax_press",
        target: { app: "TextEdit", identifier: "bg" },
        machineId: "mac-1",
      })
    ).toEqual({
      action: "ax_press",
      target: { app: "TextEdit", identifier: "bg" },
      machineId: "mac-1",
    });

    expect(
      parseHostScreenInput({
        action: "ax_focus",
        x: 120,
        y: 240,
        then: [
          {
            action: "ax_insert_text",
            target: { bundleId: "com.apple.TextEdit", role: "AXTextArea" },
            text: "draft note",
            replace: true,
          },
        ],
      })
    ).toEqual({
      action: "ax_focus",
      x: 120,
      y: 240,
      then: [
        {
          action: "ax_insert_text",
          target: { bundleId: "com.apple.TextEdit", role: "AXTextArea" },
          text: "draft note",
          replace: true,
        },
      ],
    });
  });

  test("accepts focus_app by app, bundleId, or pid and rejects empty focus_app", () => {
    expect(parseHostScreenInput({ action: "focus_app", app: "Microsoft Edge" })).toEqual({
      action: "focus_app",
      app: "Microsoft Edge",
    });
    expect(parseHostScreenInput({ action: "focus_app", bundleId: "com.microsoft.edgemac" })).toEqual({
      action: "focus_app",
      bundleId: "com.microsoft.edgemac",
    });
    expect(() => parseHostScreenInput({ action: "focus_app" })).toThrow();
  });

  test("rejects invalid Drive and Background Accessibility actions", () => {
    for (const bad of [
      {},
      { action: "doubleclick", x: 1, y: 1 },
      { action: "click", x: 1 },
      { action: "type" },
      { action: "key" },
      { action: "scroll", x: 1, y: 1 },
      { action: "wait" },
      { action: "drag", x: 1, y: 1 },
      { action: "click", x: -1, y: 1 },
      { action: "click", x: 1, y: 1, holdDurationMs: 100, count: 2 },
      // Missing locator for ax_*
      { action: "ax_press" },
      { action: "ax_press", target: { app: "TextEdit" } },
      { action: "ax_focus", x: 10 },
      // Missing text for ax_insert_text
      { action: "ax_insert_text", target: { identifier: "field" } },
      // replace is invalid on ax_press / ax_focus
      { action: "ax_press", target: { identifier: "ok" }, replace: true },
      // Invalid pid / index
      { action: "ax_focus", target: { pid: 0, identifier: "field" } },
      { action: "ax_focus", target: { identifier: "field", index: -1 } },
      "screenshot",
      null,
    ]) {
      expect(() => parseHostScreenInput(bad)).toThrow("Invalid HostScreen arguments");
    }
  });

  test("limits then to 1–9 follow-up actions for normal calls and up to 31 for voice sessions without screenshots", () => {
    const step = { action: "key", key: "Tab" };
    expect(parseHostScreenInput({ action: "click", x: 1, y: 1, then: Array(9).fill(step) }).then).toHaveLength(9);
    expect(() => parseHostScreenInput({ action: "click", x: 1, y: 1, then: Array(10).fill(step) })).toThrow();
    expect(
      parseHostScreenInput({
        action: "key",
        key: "1",
        voiceSessionId: "voice-1",
        then: Array(26).fill(step),
      }).then
    ).toHaveLength(26);
    expect(() =>
      parseHostScreenInput({
        action: "key",
        key: "1",
        voiceSessionId: "voice-1",
        then: Array(32).fill(step),
      })
    ).toThrow();
    expect(() => parseHostScreenInput({ action: "click", x: 1, y: 1, then: [] })).toThrow();
    expect(() =>
      parseHostScreenInput({ action: "click", x: 1, y: 1, then: [step, { action: "screenshot" }] })
    ).toThrow();
    expect(() => parseHostScreenInput({ action: "click", x: 1, y: 1, then: [{ action: "type" }] })).toThrow();
  });

  test("bounds machineId to 1–128 characters", () => {
    expect(parseHostScreenInput({ action: "screenshot", machineId: "m".repeat(128) }).machineId).toHaveLength(128);
    expect(() => parseHostScreenInput({ action: "screenshot", machineId: "m".repeat(129) })).toThrow();
    expect(() => parseHostScreenInput({ action: "screenshot", machineId: "" })).toThrow();
    expect(() => parseHostScreenInput({ action: "screenshot", machineId: 7 })).toThrow();
  });

  test("requires display to be a non-negative integer", () => {
    expect(parseHostScreenInput({ action: "screenshot", display: 0 }).display).toBe(0);
    for (const display of [-1, 1.5, "1", null]) {
      expect(() => parseHostScreenInput({ action: "screenshot", display })).toThrow();
    }
  });
});

describe("HostScreenResponse stability fields and frame stream protocol", () => {
  test("HostScreenResponse allows optional stable and stabilityNote while remaining backward compatible", () => {
    const legacy: HostScreenResponse = {
      kind: "image",
      data: "AQID",
      mimeType: "image/jpeg",
      frame: { display: 0, width: 1280, height: 720, displays: 1 },
      actions: ["screenshot"],
      machineId: "mac-1",
      label: "My Mac",
    };
    expect(legacy.stable).toBeUndefined();

    const settled: HostScreenResponse = {
      ...legacy,
      actions: ["click"],
      stable: true,
    };
    expect(settled.stable).toBe(true);

    const timedOut: HostScreenResponse = {
      ...legacy,
      actions: ["click"],
      stable: false,
      stabilityNote: "Screen did not stabilize within 2000ms after the action; returning the current frame.",
    };
    expect(timedOut.stable).toBe(false);
    expect(timedOut.stabilityNote).toContain("did not stabilize");
  });

  test("parseHostScreenStreamDeviceMessage validates frames, session_end, and size bounds", () => {
    expect(HOST_SCREEN_STREAM_PROTOCOL).toBe("outcomego-screen-stream-v1");
    expect(HOST_SCREEN_STREAM_MAX_FPS).toBe(2);

    const validFrame: HostScreenStreamFrameMessage = {
      type: "frame",
      seq: 1,
      capturedAt: 1_700_000_000_000,
      display: 0,
      width: 1280,
      height: 720,
      displays: 2,
      mimeType: "image/jpeg",
      data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64"),
      byteLength: 4,
      changedTiles: 12,
      totalTiles: 576,
    };
    expect(parseHostScreenStreamDeviceMessage(validFrame)).toEqual(validFrame);
    expect(parseHostScreenStreamDeviceMessage({ type: "session_end", reason: "idle" })).toEqual({
      type: "session_end",
      reason: "idle",
    });
    expect(parseHostScreenStreamDeviceMessage({ type: "session_end" })).toEqual({
      type: "session_end",
    });

    // Rejects oversized byteLength, oversized base64, invalid tiles, bad mimeType, unknown reason.
    for (const bad of [
      null,
      {},
      { type: "unknown" },
      { type: "session_end", reason: "bogus" },
      { ...validFrame, seq: 0 },
      { ...validFrame, mimeType: "image/png" },
      { ...validFrame, byteLength: HOST_SCREEN_STREAM_MAX_FRAME_BYTES + 1 },
      { ...validFrame, data: "A".repeat(HOST_SCREEN_STREAM_MAX_FRAME_BYTES * 2) },
      { ...validFrame, changedTiles: 600, totalTiles: 576 },
      { ...validFrame, data: "" },
    ]) {
      expect(parseHostScreenStreamDeviceMessage(bad)).toBeNull();
    }
  });
});
