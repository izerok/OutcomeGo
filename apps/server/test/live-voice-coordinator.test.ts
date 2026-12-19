import { expect, test } from "bun:test";
import { HOST_BRIDGE_PATHS as paths } from "@outcomego/contracts/service-protocol";
import type { HostScreenLatestFrame } from "@outcomego/contracts/host-screen";
import {
  LiveVoiceCoordinator,
  type LiveTurn,
  type LiveVoiceBackend,
} from "../src/services/live-voice-coordinator";
import { LiveVoiceDigestService, type VoiceDigest } from "../src/services/live-voice-digest";
import type { LiveScreenBridge } from "../src/services/live-voice-screen";
import type { RealtimeVoiceBrain } from "../src/services/realtime-voice-brain";
import { buildLiveVoiceSeedContext } from "../src/services/live-voice-context";

const tick = () => Bun.sleep(10);
const secret = "sensitive-device-data";
const enable = { type: "screen_control.set", enabled: true, instantCommands: true } as const;
function fixture(enterprise = false) {
  const controls: any[] = [];
  const sent: string[] = [];
  const context: string[] = [];
  const announcements: string[] = [];
  const responses: any[] = [];
  const turns: LiveTurn[] = [];
  const digests: VoiceDigest[] = [];
  const calls: Array<{ path: string; body: any; signal: AbortSignal }> = [];
  let listener: Parameters<LiveScreenBridge["frames"]["subscribe"]>[1] | undefined;
  let frame: HostScreenLatestFrame | null = null;
  let generation = 0;
  const state = {
    allowed: true,
    relay: (_path: string, _body: any, _signal: AbortSignal): Promise<Response> | undefined =>
      undefined,
  };
  const bridge: LiveScreenBridge = {
    frames: {
      subscribe: (_, cb) => {
        listener = cb;
        return () => {
          listener = undefined;
          frame = null;
        };
      },
      latestFrame: () => frame,
    },
    machines: {
      screenMachine: async () => ({ machineId: "mac", label: "Mac" }),
      assertRoutable: async () => {},
      list: async () =>
        [
          {
            machineId: "mac",
            connected: true,
            screen: "ready",
            screenPermissions: { accessibility: state.allowed, screenRecording: true },
          },
        ] as never,
      relay: {
        async forward(_, path, req) {
          const body = await req.json();
          calls.push({ path, body, signal: req.signal });
          const response = state.relay(path, body, req.signal);
          if (response) return response;
          if (path === paths.screenAxList)
            return Response.json({
              frame: { display: 0, width: 1280, height: 800 },
              items: Array.from({ length: 95 }, (_, idx) => ({
                idx,
                role: "AXButton",
                secure: idx === 0,
                title: idx === 0 ? secret : "t".repeat(80),
                value: secret,
                x: 640,
                y: 400,
              })),
            });
          return Response.json({ ok: true, state: "active", authEpoch: 12 });
        },
      },
    },
  };
  const brain: RealtimeVoiceBrain = {
    async connect() {},
    interrupt() {},
    remindConfirmation: () => context.push("请在屏幕上确认或取消"),
    close() {},
    pushInputPcm() {},
    endInput() {},
    pushScreenFrame: (data) => sent.push(data),
    injectSilentContext: (text) => context.push(text),
    announceWhenIdle: (text) => announcements.push(text),
    sendToolResponse: (id, name, response, scheduling) =>
      responses.push({ id, name, response, scheduling }),
  };
  const backend: LiveVoiceBackend = {
    async digest(request) {
      digests.push(request);
    },
    async persist(turn) {
      turns.push(turn);
    },
    async dispatch() {
      return "success";
    },
  };
  const coordinator = new LiveVoiceCoordinator({
    sessionId: "session",
    channelId: "channel",
    botId: "bot",
    enterprise,
    bridge,
    brain,
    backend,
    generation: () => generation,
    stopAudio: () => generation++,
    send: (message) => controls.push(message),
    play() {},
    unavailable() {},
  });
  return {
    coordinator,
    controls,
    calls,
    state,
    context,
    announcements,
    responses,
    sent,
    backend,
    turns,
    digests,
    push(seq: number, changedTiles = 1) {
      frame = {
        seq,
        changedTiles,
        data: secret + seq,
        display: 0,
        width: 1280,
        height: 800,
      } as HostScreenLatestFrame;
      listener?.(frame);
    },
    confirm: (callId: string, status: "pending" | "resolved") => listener?.(null, undefined, {
      type: "voice_confirmation", callId, status, voiceSessionId: "session", category: "send",
    }),
    stop: () => listener?.(null, "user_stopped"),
    active: () => !!listener,
    tool: (args: Record<string, unknown>, id = "screen") =>
      coordinator.tool({ name: "host_screen", id, args }),
  };
}

test("enterprise and missing accessibility fail closed without interrupting voice", async () => {
  for (const enterprise of [true, false]) {
    const f = fixture(enterprise);
    f.state.allowed = false;
    await f.coordinator.setScreen(enable);
    expect(f.controls[0]).toMatchObject({
      enabled: false,
      state: "off",
      reasonCode: enterprise ? "screen_space_unsupported" : "permission_missing",
    });
    f.coordinator.input("test", false, true);
    f.coordinator.output("ok");
    f.coordinator.turnComplete();
    await f.coordinator.close();
    expect(f.turns[0]).toMatchObject({ user: "test", assistant: "ok" });
    expect(f.calls).toHaveLength(0);
  }
});

test("stream is throttled, AX is projected safely, stale geometry refreshes once and logs omit content", async () => {
  const f = fixture();
  const logs: unknown[] = [];
  const original = { info: console.info, warn: console.warn, error: console.error };
  console.info =
    console.warn =
    console.error =
      (...args) => {
        logs.push(args);
      };
  try {
    await f.coordinator.connect(buildLiveVoiceSeedContext({ persona: secret, messages: [] }));
    await f.coordinator.setScreen(enable);
    await tick();
    expect(f.calls[0]?.body).toMatchObject({ action: "start" });
    f.push(1);
    f.push(2);
    f.push(3);
    await tick();
    expect(f.sent).toEqual([secret + 1]);
    const axPayload = JSON.parse(f.context.at(-1)!);
    const items = axPayload.controls;
    expect(axPayload.coordinateSpace).toBe("0-1000");
    expect(axPayload.frame).toEqual({ display: 0, width: 1280, height: 800 });
    expect(items).toHaveLength(80);
    expect(items[0]).toEqual({ idx: 0, secure: true });
    expect(items[1].title).toHaveLength(60);
    expect(items[1].x).toBe(500);
    expect(items[1].y).toBe(501);
    expect(JSON.stringify(items)).not.toContain(secret);
    await Bun.sleep(1010);
    expect(f.sent).toEqual([secret + 1, secret + 3]);
    f.push(4, 0);
    f.state.relay = (path) =>
      path === paths.screenSyncFrame
        ? Promise.resolve(Response.json({ error: "frame_stale" }, { status: 409 }))
        : undefined;
    f.tool({ action: "click", x: 1, y: 2 });
    await tick();
    expect(f.calls.find((call) => call.path === paths.screenSyncFrame)?.body.frameSeq).toBe(3);
    expect(
      f.calls
        .filter((call) => call.path === paths.capabilities)
        .map((call) => call.body.arguments.action)
    ).toEqual(["screenshot"]);
    expect(f.responses.at(-1).response.status).toBe("frame_stale");
    for (const { body, path } of f.calls.filter(c => c.path !== paths.screenVoiceSession))
      expect(path === paths.capabilities ? body.arguments : body).toMatchObject({ voiceSessionId: "session", voiceAuthEpoch: 12 });
    f.coordinator.input(secret, false, true);
    f.coordinator.output(secret);
    f.coordinator.audio(new Int16Array([12345, 23456]));
    f.tool({ action: "type", text: secret });
    await tick();
    await f.coordinator.close();
    expect(f.calls.at(-1)?.body.action).toBe("stop");
    expect(f.active()).toBe(false);
    f.push(5);
    expect(f.sent).toHaveLength(2);
    expect(JSON.stringify(logs)).not.toContain(secret);
    expect(JSON.stringify(logs)).not.toContain("23456");
    expect(logs.length).toBeGreaterThan(1);
    for (const [record] of logs as [object][]) {
      expect(
        Object.keys(record).every((key) =>
          [
            "engine",
            "sessionId",
            "turnId",
            "setupMs",
            "seedChars",
            "toolName",
            "action",
            "resultStatus",
            "firstAudioMs",
            "toolDispatchMs",
            "digestDurationMs",
          ].includes(key)
        )
      ).toBe(true);
    }
  } finally {
    Object.assign(console, original);
    await f.coordinator.close();
  }
});

test("interim emergency stop aborts in-flight input immediately and blocks further tools", async () => {
  const f = fixture();
  await f.coordinator.setScreen(enable);
  f.state.relay = (path, _, signal) =>
    path === paths.capabilities
      ? new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(new Error(secret)))
        )
      : undefined;
  f.coordinator.input("输入我的名字", false, true);
  f.tool({ action: "type", text: secret });
  await tick();
  const active = f.calls.at(-1)!;
  const start = performance.now();
  f.coordinator.input("停！", true, false);
  expect(active.signal.aborted).toBe(true);
  await tick();
  expect(performance.now() - start).toBeLessThan(200);
  expect(f.calls.at(-1)?.body.action).toBe("emergency_stop");
  expect(f.controls.some((item) => item.type === "audio.stopped")).toBe(true);
  expect(f.controls.some((item) => item.state === "stopped")).toBe(true);
  f.tool({ action: "key", key: "Return" }, "second");
  await tick();
  expect(f.responses.at(-1)?.response.status).toBe("user_stopped");
  await f.coordinator.close();
});

test("confirmation requires a local decision and cannot be accepted by speech or Return", async () => {
  const f = fixture();
  await f.coordinator.setScreen(enable);
  f.state.relay = (path) =>
    path === paths.capabilities
      ? Promise.resolve(Response.json({ status: "awaiting_user_confirmation_on_mac" }))
      : undefined;
  f.tool({ action: "key", key: "Return" });
  await tick();
  expect(f.responses[0].response.reminder).toBe("请在屏幕上确认或取消");
  f.coordinator.input("确认", false, true);
  f.coordinator.turnComplete();
  f.coordinator.input("回车", false, true);
  f.tool({ action: "click", x: 4, y: 6 });
  await tick();
  expect(f.calls.filter((call) => call.path === paths.capabilities)).toHaveLength(1);
  await f.coordinator.close();
});

test("instant commands use HostScreen once, desktop stop revokes subscription", async () => {
  const f = fixture();
  await f.coordinator.setScreen(enable);
  f.coordinator.input("撤销", false, true);
  await tick();
  expect(f.calls.find((item) => item.path === paths.capabilities)?.body).toMatchObject({
    tool: "HostScreen",
    arguments: { key: "meta+z" },
  });
  expect(f.context.some((text) => text.includes("undo completed"))).toBe(true);
  f.tool({ action: "key", key: "meta+z" });
  await tick();
  expect(f.calls.filter((item) => item.path === paths.capabilities)).toHaveLength(1);
  f.stop();
  expect(f.active()).toBe(false);
  expect(f.controls.at(-1).state).toBe("stopped");
  await f.coordinator.close();
});

test("non-blocking dispatch, captions and post-call worker delivery", async () => {
  for (const hangup of [false, true]) {
    const f = fixture();
    const chat: string[] = [];
    let resolve!: () => void;
    f.backend.dispatch = async (_, goal, signal) => {
      await new Promise<void>((done) => {
        resolve = done;
      });
      signal.throwIfAborted();
      chat.push(goal);
      return goal;
    };
    f.coordinator.tool({
      id: "task",
      name: "dispatch_background_task",
      args: { goal: "x".repeat(500) },
    });
    expect(f.controls[0].status).toBe("running");
    f.coordinator.input("a", true, false);
    f.coordinator.input("ab", false, false);
    f.coordinator.input("c", false, true);
    f.coordinator.output("re");
    f.coordinator.output("ply");
    f.coordinator.turnComplete();
    if (hangup) await f.coordinator.close();
    resolve();
    await tick();
    expect(chat[0]?.length).toBe(500);
    expect(f.turns[0]).toMatchObject({ user: "abc", assistant: "reply" });
    expect(f.controls.filter((item) => item.type === "transcript.final")).toHaveLength(1);
    if (hangup) expect(f.responses).toHaveLength(0);
    else {
      expect(f.responses[0].scheduling).toBe("WHEN_IDLE");
      expect(f.responses[0].response.summary.length).toBe(400);
    }
    await f.coordinator.close();
    expect(f.digests).toHaveLength(1);
    expect(f.digests[0]?.requestSource).toBe("voice-digest-silent");
  }
});

test("checkpoint and final flush serialize, retry twice and advance only once", async () => {
  let attempts = 0;
  const requests: VoiceDigest[] = [];
  const service = new LiveVoiceDigestService(
    async (request) => {
      if (++attempts < 3) throw new Error(secret);
      requests.push(request);
    },
    20,
    1
  );
  service.append("user", "x".repeat(4000));
  await Bun.sleep(55);
  expect(service.lastDigestedCursor).toBe(1);
  service.append("assistant", "second");
  await Promise.all([service.flush(true), service.flush(true)]);
  expect(attempts).toBe(4);
  expect(requests[0]!.summary.length).toBeLessThanOrEqual(2000);
  expect(requests[1]!.transcript).toBe("assistant: second");
  expect(service.lastDigestedCursor).toBe(2);
});

test("checking and cancelling a background task only targets this call", async () => {
  const f = fixture();
  f.backend.dispatch = (_, __, signal) =>
    new Promise((_, reject) => {
      signal.addEventListener("abort", () => reject(new Error("cancelled")));
    });
  f.coordinator.tool({ id: "job", name: "dispatch_background_task", args: { goal: "work" } });
  f.coordinator.tool({
    id: "other",
    name: "cancel_background_task",
    args: { taskId: "unrelated" },
  });
  const taskId = f.controls[0].taskId;
  expect(taskId).not.toBe("job");
  f.coordinator.cancel(["job"]);
  f.coordinator.tool({ id: "check", name: "check_background_task", args: { taskId } });
  await tick();
  expect(f.responses.find((item) => item.id === "other").response.status).toBe("unknown");
  expect(f.responses.find((item) => item.id === "check").response.status).toBe("running");
  f.coordinator.tool({ id: "cancel", name: "cancel_background_task", args: { taskId } });
  await tick();
  expect(f.controls.at(-1)).toMatchObject({ status: "failed", summary: "Cancelled" });
  await f.coordinator.close();
});

test("turning off during startup aborts the relay, clears subscription and sends stop", async () => {
  const f = fixture();
  f.state.relay = (_, body, signal) =>
    body.action === "start"
      ? new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(new Error("cancelled")))
        )
      : undefined;
  const start = f.coordinator.setScreen(enable);
  await tick();
  await f.coordinator.setScreen({ ...enable, enabled: false });
  await start;
  await tick();
  expect(f.calls[0]!.signal.aborted).toBe(true);
  expect(f.calls[1]!.body.action).toBe("stop");
  expect(f.controls.at(-1).state).toBe("off");
  expect(f.active()).toBe(false);
  await f.coordinator.close();
});

test("desktop takeover and explicit tool cancellation cannot replay an action", async () => {
  const f = fixture();
  await f.coordinator.setScreen(enable);
  f.state.relay = (path, _, signal) =>
    path === paths.capabilities
      ? new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(new Error("cancelled")))
        )
      : undefined;
  f.tool({ action: "key", key: "Return" });
  await tick();
  f.coordinator.cancel(["screen"]);
  await tick();
  expect(f.calls.at(-1)?.signal.aborted).toBe(true);
  expect(f.responses).toHaveLength(0);
  f.state.relay = (path) =>
    path === paths.capabilities
      ? Promise.resolve(Response.json({ error: "user_took_over: private" }, { status: 400 }))
      : undefined;
  f.tool({ action: "type", text: "sample" }, "takeover");
  await tick();
  expect(f.controls.at(-1)).toMatchObject({ state: "stopped", reasonCode: "user_took_over" });
  expect(f.active()).toBe(false);
  await f.coordinator.close();
});

test("digest exhaustion never exposes errors to voice clients", async () => {
  const f = fixture();
  let attempts = 0;
  f.backend.digest = async () => {
    attempts++;
    throw new Error(secret);
  };
  f.coordinator.input("remember this", false, true);
  await f.coordinator.close();
  expect(attempts).toBe(3);
  expect(f.controls.some((item) => item.type === "error")).toBe(false);
  expect(JSON.stringify(f.controls)).not.toContain(secret);
});

test("screen disable releases the session and does not end ordinary voice", async () => {
  const f = fixture();
  await f.coordinator.setScreen({ ...enable, instantCommands: false });
  f.coordinator.input("回车", false, true);
  f.coordinator.turnComplete();
  f.coordinator.tool({ id: "refresh", name: "refresh_screen_controls", args: {} });
  await tick();
  expect(
    f.calls
      .filter((call) => call.path === paths.capabilities)
      .map((call) => call.body.arguments.action)
  ).toEqual(["screenshot"]);
  expect(f.calls.some((call) => call.path === paths.screenAxList)).toBe(true);
  await f.coordinator.setScreen({ type: "screen_control.set", enabled: false });
  await tick();
  expect(f.calls.at(-1)?.body.action).toBe("stop");
  expect(f.controls.at(-1).state).toBe("off");
  f.coordinator.input("hello", false, true);
  f.coordinator.output("hello");
  f.coordinator.turnComplete();
  await f.coordinator.close();
  expect(f.turns).toHaveLength(2);
});

test("a pending Mac prompt speaks once and resolves without speech approval", async () => {
  const f = fixture();
  await f.coordinator.setScreen(enable);
  let resolve!: (value: Response) => void;
  f.state.relay = path => path === paths.capabilities ? new Promise(done => { resolve = done; }) : undefined;
  f.tool({ action: "key", key: "Return" });
  await tick();
  const id = f.calls.at(-1)!.body.callId;
  f.confirm(id, "pending");
  f.confirm(id, "pending");
  expect(f.context.filter(x => x.includes("请在屏幕上确认或取消"))).toHaveLength(1);
  f.tool({ action: "key", key: "Return" }, "again");
  await tick();
  expect(f.responses.at(-1).response.status).toBe("awaiting_user_confirmation_on_mac");
  f.confirm(id, "resolved");
  resolve(Response.json({ ok: true }));
  await tick();
  f.state.relay = () => undefined;
  f.tool({ action: "key", key: "Return" }, "after");
  await tick();
  expect(f.responses.at(-1).response.status).toBe("completed");
  await f.coordinator.close();
});

test("split emergency words interrupt after a command but longer phrases do not", async () => {
  for (const phrase of ["停", "停止", "别动", "stop"]) {
    const f = fixture();
    await f.coordinator.setScreen(enable);
    f.coordinator.input("停", true, false);
    f.coordinator.input("停车场在哪", false, true);
    f.coordinator.audio(new Int16Array(480));
    f.tool({ action: "key", key: "Return" });
    await tick();
    expect(f.active()).toBe(true);
    f.coordinator.input(phrase.slice(0, 1), false, false);
    f.coordinator.input(phrase.slice(1), false, true);
    await tick();
    expect(f.calls.at(-1)?.body.action).toBe("emergency_stop");
    await f.coordinator.close();
  }
});

test("AX control versions resolve unique targets, reject old versions and deduplicate", async () => {
  const f = fixture();
  await f.coordinator.setScreen(enable);
  f.state.relay = path => path === paths.screenAxList ? Promise.resolve(Response.json({
    pid: 42, items: [{ idx: 3, role: "AXButton", identifier: "search", title: "Find" }],
  })) : undefined;
  f.push(1);
  await tick();
  const { controlVersion } = JSON.parse(f.context.at(-1)!);
  f.tool({ action: "ax_press", controlIdx: 3, controlVersion });
  await tick();
  expect(f.calls.find(c => c.path === paths.capabilities)?.body.arguments.target).toMatchObject({ pid: 42, identifier: "search" });
  f.tool({ action: "ax_press", controlIdx: 3, controlVersion: 0 }, "stale");
  await tick();
  expect(f.responses.at(-1).response.status).toBe("controls_stale");
  expect(f.context.filter(c => c.includes("controlVersion"))).toHaveLength(1);
  await f.coordinator.close();
});

test("provider cancellation does not cancel accepted work or hide its final chat delivery", async () => {
  const f = fixture();
  let finish!: () => void;
  f.backend.dispatch = async (_, __, signal) => {
    await new Promise<void>(resolve => { finish = resolve; });
    signal.throwIfAborted();
    return "Report delivered";
  };
  f.coordinator.tool({ id: "upstream", name: "dispatch_background_task", args: { goal: "report" } });
  f.coordinator.cancel(["upstream"]);
  finish();
  await tick();
  expect(f.controls.at(-1)).toMatchObject({ status: "completed", summary: "Report delivered" });
  expect(f.responses).toHaveLength(0);
  expect(f.announcements).toHaveLength(1);
  expect(f.announcements[0]).toContain("Report delivered");
  await f.coordinator.close();
});

test("precise desktop errors never trigger an unauthorized screenshot retry", async () => {
  for (const code of ["input_monitor_unavailable", "ax_unsupported", "screen_off", "permission_missing",
    "screen_voice_session_revoked", "screen_space_unsupported"]) {
    const f = fixture();
    await f.coordinator.setScreen(enable);
    f.state.relay = path => path === paths.capabilities
      ? Promise.resolve(Response.json({ error: code }, { status: 400 })) : undefined;
    f.tool({ action: "key", key: "Return" });
    await tick();
    expect(f.responses.at(-1).response.status).toBe(code);
    expect(f.calls.filter(c => c.path === paths.capabilities)).toHaveLength(1);
    await f.coordinator.close();
  }
});

test("multi-step screen calls serialize without busy drops, push post-action frames, and turn pressEnter/trailing \\n into Return", async () => {
  const f = fixture();
  await f.coordinator.setScreen(enable);
  f.push(1);
  await tick();
  let releaseFirst!: () => void;
  let step = 0;
  f.state.relay = (path) => {
    if (path !== paths.capabilities) return undefined;
    const current = ++step;
    if (current === 1) {
      return new Promise<Response>((resolve) => {
        releaseFirst = () =>
          resolve(
            Response.json({
              ok: true,
              stable: true,
              data: "post-click-frame",
              frame: { display: 0, width: 1280, height: 800, displays: 1 },
            })
          );
      });
    }
    return Promise.resolve(
      Response.json({
        ok: true,
        stable: true,
        data: `post-step-${current}-frame`,
        frame: { display: 0, width: 1280, height: 800, displays: 1 },
      })
    );
  };

  f.tool({ action: "click", x: 100, y: 50 }, "step1");
  f.tool({ action: "type", text: "https://www.youtube.com\\n" }, "step2");
  f.tool({ action: "type", text: "hello", pressEnter: true }, "step3");
  await tick();
  // Only the first call should be in flight; calls 2 and 3 must wait in queue instead of returning busy.
  expect(f.calls.filter((c) => c.path === paths.capabilities)).toHaveLength(1);
  expect(f.responses).toHaveLength(0);

  releaseFirst();
  await Bun.sleep(40);

  const capCalls = f.calls.filter((c) => c.path === paths.capabilities);
  expect(capCalls).toHaveLength(3);
  expect(capCalls[0]!.body.arguments).toMatchObject({ action: "click", x: 128, y: 40 });
  expect(capCalls[1]!.body.arguments).toMatchObject({
    action: "type",
    text: "https://www.youtube.com",
    then: [{ action: "key", key: "Return" }],
  });
  expect(capCalls[2]!.body.arguments).toMatchObject({
    action: "type",
    text: "hello",
    then: [{ action: "key", key: "Return" }],
  });
  expect(f.responses.map((r) => [r.id, r.response.status, r.scheduling])).toEqual([
    ["step1", "completed", undefined],
    ["step2", "completed", undefined],
    ["step3", "completed", undefined],
  ]);
  expect(f.sent).toContain("post-click-frame");
  expect(f.sent).toContain("post-step-2-frame");
  expect(f.sent).toContain("post-step-3-frame");
  await f.coordinator.close();
});

test("stopping screen control cancels queued actions without auto re-enabling", async () => {
  const f = fixture();
  await f.coordinator.setScreen(enable);
  let rejectFirst!: (error: Error) => void;
  f.state.relay = (path, _, signal) =>
    path === paths.capabilities
      ? new Promise((_, reject) => {
          rejectFirst = reject;
          signal.addEventListener("abort", () => reject(new Error("cancelled")));
        })
      : undefined;
  f.tool({ action: "key", key: "cmd+l" }, "first");
  f.tool({ action: "type", text: "youtube.com", pressEnter: true }, "queued");
  await tick();
  await f.coordinator.setScreen({ type: "screen_control.set", enabled: false });
  rejectFirst?.(new Error("cancelled"));
  await tick();
  expect(f.calls.filter((c) => c.path === paths.capabilities)).toHaveLength(1);
  expect(f.active()).toBe(false);
  expect(f.responses.find((r) => r.id === "queued")?.response.status).toBe("cancelled");
  await f.coordinator.close();
});

test("sequence executes timed multi-note batches in one call and converts 0-1000 coordinates to frame pixels", async () => {
  const f = fixture();
  await f.coordinator.setScreen(enable);
  f.push(1);
  await tick();
  const steps = [
    { action: "click", x: 500, y: 500 },
    ...["1", "1", "5", "5", "6", "6", "5"].flatMap((k) => [
      { action: "key", key: k },
      { action: "wait", durationMs: 250 },
    ]),
  ];
  f.tool({ action: "sequence", steps }, "melody");
  await tick();
  const capCalls = f.calls.filter((c) => c.path === paths.capabilities);
  expect(capCalls).toHaveLength(1);
  expect(capCalls[0]!.body.arguments).toMatchObject({
    action: "click",
    x: 640,
    y: 400,
  });
  expect(capCalls[0]!.body.arguments.then).toHaveLength(14);
  expect(capCalls[0]!.body.arguments.then[0]).toEqual({ action: "key", key: "1" });
  expect(capCalls[0]!.body.arguments.then[1]).toEqual({ action: "wait", durationMs: 250 });
  expect(f.responses.at(-1)?.response.status).toBe("completed");
  await f.coordinator.close();
});

test("dispatch attaches in-progress spoken request, summarizes cleanly for speech, and supports omitted taskId", async () => {
  const f = fixture();
  const goals: string[] = [];
  let finish!: (value: string) => void;
  f.backend.dispatch = async (_, goal, signal) => {
    goals.push(goal);
    return await new Promise<string>((resolve, reject) => {
      finish = resolve;
      signal.addEventListener("abort", () => reject(new Error("cancelled")));
    });
  };
  f.coordinator.input("帮我查一下今天的 PR 列表并整理成报告", false, false);
  f.coordinator.tool({
    id: "job-1",
    name: "dispatch_background_task",
    args: { goal: "Check today's PR list" },
  });
  await tick();
  expect(goals[0]).toContain("Check today's PR list");
  expect(goals[0]).toContain("帮我查一下今天的 PR 列表并整理成报告");

  // Omitting taskId checks the active task of this call.
  f.coordinator.tool({ id: "check-latest", name: "check_background_task", args: {} });
  await tick();
  expect(f.responses.find((r) => r.id === "check-latest")?.response.status).toBe("running");

  const longResult =
    "已完成今天的 PR 汇总，共有 3 个待审核的变更。" +
    "```ts\n" +
    "const x = 1;\n".repeat(40) +
    "```\n" +
    "详细信息已经发送到聊天窗口中。".repeat(25);
  finish(longResult);
  await tick();
  const jobResp = f.responses.find((r) => r.id === "job-1");
  expect(jobResp?.scheduling).toBe("WHEN_IDLE");
  expect(jobResp?.response.status).toBe("completed");
  expect(jobResp?.response.summary).toContain("[代码片段已发送到聊天]");
  expect(jobResp?.response.summary.length).toBeLessThanOrEqual(400);
  expect(jobResp?.response.summary.endsWith("。")).toBe(true);

  // Dispatch another task and cancel it without specifying taskId.
  f.coordinator.tool({ id: "job-2", name: "dispatch_background_task", args: { goal: "Long task" } });
  await tick();
  f.coordinator.tool({ id: "cancel-latest", name: "cancel_background_task", args: {} });
  await tick();
  expect(f.responses.find((r) => r.id === "cancel-latest")?.response.status).toBe("cancelling");
  expect(f.controls.at(-1)).toMatchObject({ status: "failed", summary: "Cancelled" });
  await f.coordinator.close();
});

test("dispatch timeout reports a clear timeout message without cancelling as user abort", async () => {
  const f = fixture();
  f.backend.dispatch = async () => {
    throw new Error("Task timed out");
  };
  f.coordinator.tool({ id: "slow-job", name: "dispatch_background_task", args: { goal: "deep analysis" } });
  await tick();
  expect(f.controls.at(-1)).toMatchObject({
    status: "failed",
    summary: "Task timed out waiting for result; check chat later",
  });
  expect(f.responses[0]?.response.summary).toBe("Task timed out waiting for result; check chat later");
  await f.coordinator.close();
});
