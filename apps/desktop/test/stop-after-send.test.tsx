import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import type { Root } from "react-dom/client";
import type { BotView, ChannelMessageView, ChannelView, RunView } from "@outcomego/contracts";
import { CLIENT_CAPABILITIES } from "@outcomego/contracts/capabilities";
import {
  channelActiveRunIds,
  channelRunningRunIds,
  composerTrailingAction,
  groupRoundStoppable,
  groupStopTargetFor,
  isUserStoppedRun,
  mergeStoppedTraces,
  performStop,
  selectCurrentGroupRun,
  selectStoppableRun,
  stopLeavesTrace,
  stopSettled,
  stoppedTracesFromRuns,
  stopTargetFor,
  withStopping,
  withoutStopping,
  type StopApi,
} from "../src/renderer/lib/stop-after-send";

// Record toasts instead of mounting a Toaster, so warnings are assertable.
const toastWarnings: string[] = [];
const toastErrors: string[] = [];
mock.module("sonner", () => ({
  toast: {
    warning: (message: string) => toastWarnings.push(message),
    error: (message: string) => toastErrors.push(message),
    success: () => {},
    info: () => {},
    message: () => {},
  },
  Toaster: () => null,
}));

// Stop-after-send: the composer trailing button gains a stop state while a
// bot runs, a group stop ends the whole round, and a stopped turn leaves a
// "Stopped by you" trace. Pure state machine first, then the real composer.

describe("composer trailing action", () => {
  test("idle empty composer keeps the voice button", () => {
    expect(
      composerTrailingAction({ hasPayload: false, stopAvailable: false, stopping: false })
    ).toBe("voice");
  });

  test("running with an empty composer shows stop", () => {
    expect(
      composerTrailingAction({ hasPayload: false, stopAvailable: true, stopping: false })
    ).toBe("stop");
  });

  test("running with a draft or attachment keeps send, so steering still works", () => {
    expect(composerTrailingAction({ hasPayload: true, stopAvailable: true, stopping: false })).toBe(
      "send"
    );
    expect(composerTrailingAction({ hasPayload: true, stopAvailable: true, stopping: true })).toBe(
      "send"
    );
  });

  test("stopping replaces stop until the run settles", () => {
    expect(composerTrailingAction({ hasPayload: false, stopAvailable: true, stopping: true })).toBe(
      "stopping"
    );
  });
});

describe("stop target", () => {
  test("a direct chat stops its active run", () => {
    expect(
      stopTargetFor({
        channelKind: "bot_dm",
        channelId: "dm-1",
        activeRunId: "run-1",
        groupRunning: false,
      })
    ).toEqual({ kind: "run", runId: "run-1" });
    expect(
      stopTargetFor({
        channelKind: "bot_dm",
        channelId: "dm-1",
        activeRunId: undefined,
        groupRunning: false,
      })
    ).toBeNull();
  });

  test("a group chat's default target is the whole round", () => {
    expect(
      stopTargetFor({
        channelKind: "group",
        channelId: "group-1",
        activeRunId: "run-1",
        groupRunning: true,
        groupActiveRunIds: ["run-1", "run-2"],
        groupRunningRunIds: ["run-1"],
      })
    ).toEqual({
      kind: "channel-round",
      channelId: "group-1",
      expectedRunIds: ["run-1", "run-2"],
      targetedRunIds: ["run-1"],
    });
    expect(
      stopTargetFor({ channelKind: "group", channelId: "group-1", groupRunning: false })
    ).toBeNull();
  });

  test("view-only channels offer no stop", () => {
    expect(
      stopTargetFor({
        channelKind: "agent_dm",
        channelId: "a2a-1",
        activeRunId: "run-1",
        groupRunning: true,
      })
    ).toBeNull();
    expect(
      stopTargetFor({
        channelKind: "external_dm",
        channelId: "ext-1",
        activeRunId: "run-1",
        groupRunning: true,
      })
    ).toBeNull();
  });
});

describe("group stop choices", () => {
  test("stop current bot cancels only the generating member, never the queue", () => {
    const runs = [
      runFixture({ id: "run-1", channelId: "group-1", status: "running", error: null }),
      runFixture({
        id: "run-2",
        channelId: "group-1",
        status: "queued",
        error: null,
        createdAt: "2026-12-15T10:02:00.000Z",
      }),
      runFixture({
        id: "run-routine",
        channelId: "group-1",
        status: "running",
        origin: "routine",
        error: null,
        createdAt: "2026-12-15T10:03:00.000Z",
      }),
    ];
    expect(selectCurrentGroupRun(runs, "group-1")?.id).toBe("run-1");
    expect(
      groupStopTargetFor({
        choice: "current",
        channelId: "group-1",
        currentRunId: selectCurrentGroupRun(runs, "group-1")?.id,
        groupActiveRunIds: ["run-1", "run-2"],
      })
    ).toEqual({ kind: "run", runId: "run-1" });
  });

  test("stop all ends the whole round with the click-time run ids", () => {
    expect(
      groupStopTargetFor({
        choice: "all",
        channelId: "group-1",
        currentRunId: "run-1",
        groupActiveRunIds: ["run-1", "run-2"],
        groupRunningRunIds: ["run-1"],
      })
    ).toEqual({
      kind: "channel-round",
      channelId: "group-1",
      expectedRunIds: ["run-1", "run-2"],
      // Only the running member settles the stopping state; the queued
      // run behind the round is preserved and must not wedge the button.
      targetedRunIds: ["run-1"],
    });
  });

  test("stop current with nobody generating resolves to nothing, never to stop all", () => {
    expect(
      groupStopTargetFor({
        choice: "current",
        channelId: "group-1",
        currentRunId: undefined,
        groupActiveRunIds: ["run-2"],
      })
    ).toBeNull();
    const queuedOnly = [
      runFixture({ id: "run-2", channelId: "group-1", status: "queued", error: null }),
    ];
    expect(selectCurrentGroupRun(queuedOnly, "group-1")).toBeUndefined();
  });
});

describe("performStop", () => {
  const recordingApi = (response: unknown) => {
    const calls: string[] = [];
    const api: StopApi = {
      cancelRun: async (runId) => {
        calls.push(`cancelRun:${runId}`);
        return response;
      },
      stopChannelRound: async (channelId, expectedRunIds) => {
        calls.push(`stopChannelRound:${channelId}:${expectedRunIds.join(",")}`);
        return response;
      },
    };
    return { api, calls };
  };

  test("a direct stop cancels the run and reports background work", async () => {
    const { api, calls } = recordingApi({
      ok: true,
      status: "cancelled",
      backgroundWorkPending: true,
    });
    const outcome = await performStop({ kind: "run", runId: "run-1" }, api);
    expect(calls).toEqual(["cancelRun:run-1"]);
    expect(outcome).toEqual({
      status: "cancelled",
      stoppedRunIds: [],
      stale: false,
      backgroundWorkPending: true,
    });
  });

  test("a group stop calls the whole-round API with the click-time run ids", async () => {
    const { api, calls } = recordingApi({
      ok: true,
      stoppedRunIds: ["run-1", "run-2"],
      backgroundWorkPending: true,
    });
    const outcome = await performStop(
      { kind: "channel-round", channelId: "group-1", expectedRunIds: ["run-1", "run-2"], targetedRunIds: ["run-1"] },
      api
    );
    expect(calls).toEqual(["stopChannelRound:group-1:run-1,run-2"]);
    expect(outcome).toEqual({
      status: undefined,
      stoppedRunIds: ["run-1", "run-2"],
      stale: false,
      backgroundWorkPending: true,
    });
  });

  test("an empty or stale group stop reports that nothing was stopped", async () => {
    const target = {
      kind: "channel-round",
      channelId: "group-1",
      expectedRunIds: ["run-1"],
      targetedRunIds: ["run-1"],
    } as const;
    const empty = await performStop(
      target,
      recordingApi({ ok: true, stoppedRunIds: [], backgroundWorkPending: false }).api
    );
    expect(empty.stoppedRunIds).toEqual([]);
    expect(empty.stale).toBe(false);
    expect(stopLeavesTrace(target, empty)).toBe(false);

    const stale = await performStop(
      target,
      recordingApi({ ok: true, stoppedRunIds: [], stale: true }).api
    );
    expect(stale.stale).toBe(true);
    expect(stopLeavesTrace(target, stale)).toBe(false);
  });

  test("only a confirmed stop leaves a trace", () => {
    const round = {
      kind: "channel-round",
      channelId: "group-1",
      expectedRunIds: ["run-1"],
      targetedRunIds: ["run-1"],
    } as const;
    const base = { stoppedRunIds: [] as string[], stale: false, backgroundWorkPending: false };
    expect(stopLeavesTrace(round, { ...base, stoppedRunIds: ["run-1"] })).toBe(true);
    expect(stopLeavesTrace(round, base)).toBe(false);
    expect(stopLeavesTrace(round, { ...base, stoppedRunIds: ["run-1"], stale: true })).toBe(
      false
    );
    const run = { kind: "run", runId: "run-1" } as const;
    expect(stopLeavesTrace(run, { ...base, status: "cancelled" })).toBe(true);
    expect(stopLeavesTrace(run, { ...base, status: "completed" })).toBe(false);
    expect(stopLeavesTrace(run, { ...base, status: "failed" })).toBe(false);
  });

  test("a failed stop propagates instead of reporting success", async () => {
    const api: StopApi = {
      cancelRun: async () => {
        throw new Error("run_not_active");
      },
      stopChannelRound: async () => undefined,
    };
    await expect(performStop({ kind: "run", runId: "run-1" }, api)).rejects.toThrow(
      "run_not_active"
    );
  });
});

describe("stopping settles", () => {
  test("only when every targeted run has left the active set", () => {
    expect(stopSettled(["run-1"], new Set(["run-1"]))).toBe(false);
    expect(stopSettled(["run-1"], new Set())).toBe(true);
    expect(stopSettled(["run-1", "run-2"], new Set(["run-2"]))).toBe(false);
    expect(stopSettled(["run-1", "run-2"], new Set(["run-3"]))).toBe(true);
  });
});

const runFixture = (overrides: Partial<RunView> = {}): RunView => ({
  id: "run-1",
  botId: "bot-1",
  conversationId: "conv-1",
  status: "cancelled",
  runtimeTurnId: null,
  origin: "user",
  channelId: "dm-1",
  deliveryId: null,
  error: { code: "cancelled_by_user", message: "The user stopped this turn" },
  createdAt: "2026-12-15T10:00:00.000Z",
  updatedAt: "2026-12-15T10:01:00.000Z",
  ...overrides,
});

describe("stoppable selection", () => {
  test("a queued-only group round offers no stop; a running member does", () => {
    const queued = [
      runFixture({ id: "run-1", channelId: "group-1", status: "queued", error: null }),
      runFixture({
        id: "run-2",
        channelId: "group-1",
        status: "queued",
        origin: "routine",
        error: null,
      }),
    ];
    expect(groupRoundStoppable(queued, "group-1")).toBe(false);
    // Expected ids name non-routine work only; running ids settle the stop.
    expect(channelActiveRunIds(queued, "group-1")).toEqual(["run-1"]);
    expect(channelRunningRunIds(queued, "group-1")).toEqual([]);
    const running = [
      ...queued,
      runFixture({ id: "run-3", channelId: "group-1", status: "running", error: null }),
      runFixture({ id: "run-4", channelId: "group-2", status: "running", error: null }),
    ];
    expect(groupRoundStoppable(running, "group-1")).toBe(true);
    expect(groupRoundStoppable(running, "group-2")).toBe(true);
    expect(groupRoundStoppable(running, "group-3")).toBe(false);
    expect(channelActiveRunIds(running, "group-1")).toEqual(["run-1", "run-3"]);
    expect(channelRunningRunIds(running, "group-1")).toEqual(["run-3"]);
  });

  test("a group where only a routine is generating offers no stop", () => {
    // A group routine's member runs carry origin "group"; the server marks
    // the chain instead, and that mark alone must keep Stop dark.
    const routineMember = runFixture({
      id: "run-routine",
      channelId: "group-1",
      status: "running",
      origin: "group",
      routine: true,
      error: null,
    });
    expect(groupRoundStoppable([routineMember], "group-1")).toBe(false);
    expect(channelActiveRunIds([routineMember], "group-1")).toEqual([]);
    expect(channelRunningRunIds([routineMember], "group-1")).toEqual([]);
    expect(selectCurrentGroupRun([routineMember], "group-1")).toBeUndefined();
    const reply = runFixture({
      id: "run-reply",
      channelId: "group-1",
      status: "running",
      origin: "group",
      error: null,
      createdAt: "2026-12-15T10:02:00.000Z",
    });
    expect(groupRoundStoppable([routineMember, reply], "group-1")).toBe(true);
    expect(channelActiveRunIds([routineMember, reply], "group-1")).toEqual(["run-reply"]);
    expect(selectCurrentGroupRun([routineMember, reply], "group-1")?.id).toBe("run-reply");
  });

  test("a routine run never becomes the direct-chat stop target", () => {
    const routine = runFixture({
      id: "run-routine",
      status: "running",
      origin: "routine",
      error: null,
    });
    expect(selectStoppableRun([routine], "dm-1")).toBeUndefined();
    const queuedReply = runFixture({
      id: "run-reply",
      status: "queued",
      error: null,
      createdAt: "2026-12-15T10:02:00.000Z",
    });
    // A queued reply has not started generating: like the mobile clients,
    // it is never the stop target and survives untouched.
    expect(selectStoppableRun([routine, queuedReply], "dm-1")).toBeUndefined();
    expect(selectStoppableRun([queuedReply], "dm-1")).toBeUndefined();
    const runningReply = runFixture({ id: "run-live", status: "running", error: null });
    expect(selectStoppableRun([queuedReply, runningReply], "dm-1")?.id).toBe("run-live");
    expect(
      selectStoppableRun([runFixture({ id: "run-done", status: "completed", error: null })], "dm-1")
    ).toBeUndefined();
  });

  test("stopping state is kept per channel", () => {
    let stopping = withStopping(new Map(), "dm-1", ["run-1"]);
    stopping = withStopping(stopping, "group-1", ["run-2", "run-3"]);
    expect(stopping.get("dm-1")).toEqual(["run-1"]);
    expect(stopping.get("group-1")).toEqual(["run-2", "run-3"]);
    stopping = withoutStopping(stopping, "dm-1");
    expect(stopping.has("dm-1")).toBe(false);
    expect(stopping.get("group-1")).toEqual(["run-2", "run-3"]);
    expect(withoutStopping(stopping, "dm-1")).toBe(stopping);
  });
});

describe("stopped traces", () => {
  test("only a user-cancelled run counts, not superseded or failed ones", () => {
    expect(isUserStoppedRun(runFixture())).toBe(true);
    expect(isUserStoppedRun(runFixture({ error: { code: "superseded_by_parent" } }))).toBe(false);
    expect(isUserStoppedRun(runFixture({ status: "failed" }))).toBe(false);
    expect(isUserStoppedRun(runFixture({ status: "running", error: null }))).toBe(false);
  });

  test("traces derive from this channel's cancelled runs only", () => {
    const traces = stoppedTracesFromRuns(
      [
        runFixture(),
        runFixture({ id: "run-2", channelId: "dm-2" }),
        runFixture({ id: "run-3", status: "completed", error: null }),
      ],
      "dm-1"
    );
    expect(traces).toEqual([{ id: "stopped:run-1", createdAt: "2026-12-15T10:01:00.000Z" }]);
  });

  test("a burst with no message between collapses to one trace", () => {
    const traces = mergeStoppedTraces(
      [
        { id: "stopped:run-1", createdAt: "2026-12-15T10:01:00.000Z" },
        { id: "stopped:run-2", createdAt: "2026-12-15T10:01:01.000Z" },
        { id: "stopped:local:dm-1:1", createdAt: "2026-12-15T10:01:02.000Z" },
        { id: "stopped:run-3", createdAt: "2026-12-15T10:05:00.000Z" },
      ],
      ["2026-12-15T10:00:00.000Z", "2026-12-15T10:04:00.000Z"]
    );
    expect(traces.map((trace) => trace.id)).toEqual(["stopped:run-1", "stopped:run-3"]);
  });
});

// Rendered composer states, using the same linkedom harness as the other
// composer tests.
const dom = parseHTML("<!doctype html><html><body></body></html>");
const descriptors = new Map<string, PropertyDescriptor | undefined>();
const storage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };

let api: typeof import("../src/renderer/client/outcomego-api").api;
let I18nProvider: typeof import("../src/renderer/lib/i18n").I18nProvider;
let PromptInput: typeof import("../src/renderer/components/ai-elements/prompt-input").PromptInput;
let ChatPane: typeof import("../src/renderer/components/outcomego/chat-pane").ChatPane;
let TooltipProvider: typeof import("../src/renderer/components/ui/tooltip").TooltipProvider;
let createRoot: typeof import("react-dom/client").createRoot;

beforeAll(async () => {
  Object.assign(dom.window.document, {
    hasFocus: () => true,
    fonts: { status: "loaded", ready: Promise.resolve() },
  });
  Object.defineProperty(dom.window, "location", {
    configurable: true,
    value: { href: "http://127.0.0.1:5173/" },
  });
  Object.defineProperty(dom.window, "localStorage", { configurable: true, value: storage });
  Object.defineProperty(dom.window, "navigator", {
    configurable: true,
    value: { platform: "MacIntel", language: "en-US", onLine: true },
  });
  Object.defineProperty(dom.window, "matchMedia", {
    configurable: true,
    value: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
  });
  Object.defineProperty(dom.window.HTMLElement.prototype, "getClientRects", {
    configurable: true,
    value: () => [],
  });
  if (!dom.window.HTMLElement.prototype.scrollIntoView) {
    Object.defineProperty(dom.window.HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: () => {},
    });
  }
  const globals = {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    navigator: dom.window.navigator,
    localStorage: storage,
    HTMLElement: dom.window.HTMLElement,
    HTMLDivElement: dom.window.HTMLDivElement,
    HTMLButtonElement: dom.window.HTMLButtonElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    DocumentFragment: dom.window.DocumentFragment,
    MutationObserver: dom.window.MutationObserver,
    NodeFilter: { SHOW_ELEMENT: 1, FILTER_ACCEPT: 1, FILTER_SKIP: 3 },
    Range: dom.window.Range,
    Text: dom.window.Text,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    KeyboardEvent: dom.window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
    getComputedStyle: () => ({
      borderTopWidth: "0",
      borderBottomWidth: "0",
      display: "block",
      visibility: "visible",
      position: "static",
      overflow: "visible",
      direction: "ltr",
      animationName: "none",
      getPropertyValue: () => "",
    }),
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    IntersectionObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      callback(0);
      return 1;
    },
    cancelAnimationFrame: () => {},
  };
  for (const [key, value] of Object.entries(globals)) {
    descriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, value });
  }
  ({ createRoot } = await import("react-dom/client"));
  ({ api } = await import("../src/renderer/client/outcomego-api"));
  ({ I18nProvider } = await import("../src/renderer/lib/i18n"));
  ({ PromptInput } = await import("../src/renderer/components/ai-elements/prompt-input"));
  ({ ChatPane } = await import("../src/renderer/components/outcomego/chat-pane"));
  ({ TooltipProvider } = await import("../src/renderer/components/ui/tooltip"));
});

afterAll(() => {
  for (const [key, descriptor] of descriptors) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  toastWarnings.length = 0;
  toastErrors.length = 0;
  host = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
  dom.window.document.body.innerHTML = "";
});

const mount = async (node: ReactNode) => {
  await act(async () => {
    root.render(<I18nProvider>{node}</I18nProvider>);
  });
};

const composerProps = {
  onStage: async () => {
    throw new Error("unused");
  },
  onSubmit: async () => {},
};

describe("rendered composer", () => {
  test("idle: no stop button, trailing action stays voice", async () => {
    await mount(<PromptInput {...composerProps} />);
    expect(host.querySelector("[data-composer-stop]")).toBeNull();
    expect(
      host.querySelector("[data-composer-actions]")?.getAttribute("data-trailing-action")
    ).toBe("voice");
  });

  test("running with an empty composer: stop button stops on click", async () => {
    let stops = 0;
    await mount(
      <PromptInput
        {...composerProps}
        stopAction={{
          label: "Stop generating",
          stoppingLabel: "Stopping…",
          stopping: false,
          onStop: () => {
            stops += 1;
          },
        }}
      />
    );
    const button = host.querySelector("[data-composer-stop]") as HTMLButtonElement;
    expect(button).not.toBeNull();
    expect(button.getAttribute("aria-label")).toBe("Stop generating");
    expect(button.disabled).toBe(false);
    await act(async () => {
      button.click();
    });
    expect(stops).toBe(1);
  });

  test("stopping: the button is disabled and labelled Stopping…", async () => {
    await mount(
      <PromptInput
        {...composerProps}
        stopAction={{
          label: "Stop all replies",
          stoppingLabel: "Stopping…",
          stopping: true,
          onStop: () => {},
        }}
      />
    );
    const button = host.querySelector("[data-composer-stop]") as HTMLButtonElement;
    expect(button).not.toBeNull();
    expect(button.getAttribute("data-composer-stop")).toBe("stopping");
    expect(button.getAttribute("aria-label")).toBe("Stopping…");
    expect(button.disabled).toBe(true);
  });

  test("running with a draft: send wins over stop", async () => {
    await mount(
      <PromptInput
        {...composerProps}
        incomingDraft={{ id: "draft-1", content: "steer left", attachments: [] }}
        stopAction={{
          label: "Stop generating",
          stoppingLabel: "Stopping…",
          stopping: false,
          onStop: () => {},
        }}
      />
    );
    expect(host.querySelector("[data-composer-stop]")).toBeNull();
    expect(
      host.querySelector("[data-composer-actions]")?.getAttribute("data-trailing-action")
    ).toBe("send");
    expect(host.querySelector('button[aria-label="Send message"]')).not.toBeNull();
  });
});

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

const botFixture: BotView = {
  id: "bot-1",
  name: "Alpha",
  description: "",
  title: "",
  color: "#555555",
  icon: "helmet",
  hasAvatar: false,
  status: "active",
  hiddenFromSidebar: false,
  notificationsEnabled: true,
  defaultDirectory: "/workspace",
  conversationId: "conv-1",
  onboardingStatus: "completed",
  onboardingVersion: 1,
  createdAt: "2026-12-15T09:00:00.000Z",
  updatedAt: "2026-12-15T09:00:00.000Z",
};

const channelFixture = (kind: ChannelView["kind"]): ChannelView => ({
  id: kind === "group" ? "group-1" : "dm-1",
  kind,
  name: kind === "group" ? "Team" : "Alpha",
  description: "",
  directKey: kind === "group" ? null : "bot:bot-1",
  workingDirectory: "/workspace",
  archivedAt: null,
  hiddenFromSidebar: false,
  notificationsMuted: false,
  unreadCount: 0,
  members: [{ botId: "bot-1", ordinal: 0, joinedAt: "2026-12-15T09:00:00.000Z" }],
  createdAt: "2026-12-15T09:00:00.000Z",
  updatedAt: "2026-12-15T09:00:00.000Z",
});

const userMessage: ChannelMessageView = {
  id: "msg-1",
  clientId: null,
  sequence: "1",
  channelId: "dm-1",
  sender: "user",
  senderBotId: null,
  sourceRunId: null,
  content: "Write the report",
  metadata: {},
  createdAt: "2026-12-15T10:00:00.000Z",
};

const runningRun = (id: string, channelId: string): RunView =>
  runFixture({ id, channelId, status: "running", error: null });

const chatPane = (channel: ChannelView, runs: RunView[], activeRun?: RunView) => (
  <TooltipProvider>
    <ChatPane
      active
      channel={channel}
      selectedBot={channel.kind === "bot_dm" ? botFixture : undefined}
      botById={new Map([[botFixture.id, botFixture]])}
      agentNameById={new Map()}
      itemsByRun={new Map()}
      capabilities={CLIENT_CAPABILITIES}
      messages={[{ ...userMessage, channelId: channel.id }]}
      runs={runs}
      subagents={[]}
      activeRun={activeRun}
      runtime={{
        server: "ready",
        database: "ready",
        queue: "ready",
        computer: "ready",
        inference: "ready",
        transcription: "missing",
      }}
      mutate={async (operation) => operation()}
      focusMessage={null}
    />
  </TooltipProvider>
);

// Opens the group stop menu and picks one option, as a user would.
const pickGroupStopOption = async (choice: "current" | "all") => {
  const button = host.querySelector("[data-composer-stop]") as HTMLButtonElement;
  expect(button).not.toBeNull();
  // Radix menus open on pointerdown, not click.
  await act(async () => {
    const event = new dom.window.Event("pointerdown", { bubbles: true, cancelable: true });
    Object.assign(event, { button: 0, ctrlKey: false, metaKey: false, pointerType: "mouse", pointerId: 1 });
    button.dispatchEvent(event);
  });
  await settle();
  const option = dom.window.document.querySelector(
    `[data-stop-option="${choice}"]`
  ) as HTMLElement | null;
  expect(option).not.toBeNull();
  await act(async () => {
    option!.click();
  });
  await settle();
};

describe("chat pane stop wiring", () => {
  test("direct chat: stop cancels the active run and leaves a stopped trace", async () => {
    const cancelled: string[] = [];
    const original = api.cancelRun;
    api.cancelRun = async (runId: string) => {
      cancelled.push(runId);
      return { ok: true, status: "cancelled", backgroundWorkPending: true };
    };
    try {
      const channel = channelFixture("bot_dm");
      const run = runningRun("run-1", channel.id);
      await mount(chatPane(channel, [run], run));
      await settle();

      const button = host.querySelector("[data-composer-stop]") as HTMLButtonElement;
      expect(button).not.toBeNull();
      expect(button.getAttribute("aria-label")).toBe("Stop generating");
      await act(async () => {
        button.click();
      });
      await settle();

      expect(cancelled).toEqual(["run-1"]);
      // Still stopping (disabled) until the run leaves the snapshot.
      const stoppingButton = host.querySelector("[data-composer-stop]") as HTMLButtonElement;
      expect(stoppingButton.getAttribute("data-composer-stop")).toBe("stopping");
      expect(stoppingButton.disabled).toBe(true);
      expect(host.querySelector("[data-stopped-trace]")?.textContent).toContain("Stopped by you");

      // The run settles: back to the idle composer, trace remains.
      await mount(chatPane(channel, [], undefined));
      await settle();
      expect(host.querySelector("[data-composer-stop]")).toBeNull();
      expect(host.querySelector("[data-stopped-trace]")?.textContent).toContain("Stopped by you");
    } finally {
      api.cancelRun = original;
    }
  });

  test("group chat: stop all ends the whole round via stopChannelRound", async () => {
    const rounds: Array<[string, readonly string[]]> = [];
    const cancelled: string[] = [];
    const originalRound = api.stopChannelRound;
    const originalCancel = api.cancelRun;
    api.stopChannelRound = async (channelId: string, expectedRunIds: readonly string[]) => {
      rounds.push([channelId, expectedRunIds]);
      return { ok: true, stoppedRunIds: ["run-1", "run-2"], backgroundWorkPending: true };
    };
    api.cancelRun = async (runId: string) => {
      cancelled.push(runId);
      return { ok: true, status: "cancelled" };
    };
    try {
      const channel = channelFixture("group");
      const runs = [runningRun("run-1", channel.id), runningRun("run-2", channel.id)];
      await mount(chatPane(channel, runs, runs[0]));
      await settle();

      const button = host.querySelector("[data-composer-stop]") as HTMLButtonElement;
      expect(button).not.toBeNull();
      expect(button.getAttribute("aria-label")).toBe("Stop");
      await pickGroupStopOption("all");

      // The click-time active run ids travel with the request, so a newer
      // round can never be stopped by this click.
      expect(rounds).toEqual([["group-1", ["run-1", "run-2"]]]);
      expect(cancelled).toEqual([]);
      expect(host.querySelector("[data-stopped-trace]")?.textContent).toContain("Stopped by you");
      // A group stop warns about background work exactly like a direct one.
      expect(toastWarnings).toContain("Background tasks may still be running.");
    } finally {
      api.stopChannelRound = originalRound;
      api.cancelRun = originalCancel;
    }
  });

  test("group chat: stop current bot cancels only that member, queue untouched", async () => {
    const rounds: string[] = [];
    const cancelled: string[] = [];
    const originalRound = api.stopChannelRound;
    const originalCancel = api.cancelRun;
    api.stopChannelRound = async (channelId: string) => {
      rounds.push(channelId);
      return { ok: true, stoppedRunIds: [], backgroundWorkPending: false };
    };
    api.cancelRun = async (runId: string) => {
      cancelled.push(runId);
      return { ok: true, status: "cancelled", backgroundWorkPending: false };
    };
    try {
      const channel = channelFixture("group");
      const runs = [
        runningRun("run-1", channel.id),
        runFixture({
          id: "run-2",
          channelId: channel.id,
          status: "queued",
          error: null,
          createdAt: "2026-12-15T10:02:00.000Z",
        }),
      ];
      await mount(chatPane(channel, runs, runs[0]));
      await settle();
      await pickGroupStopOption("current");

      // Only the generating member is cancelled; the whole-round API is
      // never called, so the queued member relays on.
      expect(cancelled).toEqual(["run-1"]);
      expect(rounds).toEqual([]);
      expect(host.querySelector("[data-stopped-trace]")?.textContent).toContain(
        "Stopped by you"
      );
    } finally {
      api.stopChannelRound = originalRound;
      api.cancelRun = originalCancel;
    }
  });

  test("a failed stop re-enables the button and leaves no trace", async () => {
    const original = api.cancelRun;
    api.cancelRun = async () => {
      throw new Error("run_not_active");
    };
    try {
      const channel = channelFixture("bot_dm");
      const run = runningRun("run-1", channel.id);
      await mount(chatPane(channel, [run], run));
      await settle();

      const button = host.querySelector("[data-composer-stop]") as HTMLButtonElement;
      await act(async () => {
        button.click();
      });
      await settle();

      const retry = host.querySelector("[data-composer-stop]") as HTMLButtonElement;
      expect(retry.getAttribute("data-composer-stop")).toBe("stop");
      expect(retry.disabled).toBe(false);
      expect(host.querySelector("[data-stopped-trace]")).toBeNull();
    } finally {
      api.cancelRun = original;
    }
  });

  test("group chat: an empty stop leaves no trace and re-enables the button", async () => {
    const originalRound = api.stopChannelRound;
    api.stopChannelRound = async () => ({
      ok: true,
      stoppedRunIds: [],
      backgroundWorkPending: false,
    });
    try {
      const channel = channelFixture("group");
      const runs = [runningRun("run-1", channel.id)];
      await mount(chatPane(channel, runs, runs[0]));
      await settle();
      await pickGroupStopOption("all");
      // Nothing was stopped, so no "Stopped by you" claim — and the button
      // is usable again even though the run is still in the snapshot.
      expect(host.querySelector("[data-stopped-trace]")).toBeNull();
      const retry = host.querySelector("[data-composer-stop]") as HTMLButtonElement;
      expect(retry.getAttribute("data-composer-stop")).toBe("stop");
      expect(retry.disabled).toBe(false);
    } finally {
      api.stopChannelRound = originalRound;
    }
  });

  test("group chat: a stale stop leaves no trace and silently re-enables", async () => {
    const originalRound = api.stopChannelRound;
    api.stopChannelRound = async () => ({
      ok: true,
      stoppedRunIds: [],
      stale: true,
      backgroundWorkPending: false,
    });
    try {
      const channel = channelFixture("group");
      const runs = [runningRun("run-1", channel.id)];
      await mount(chatPane(channel, runs, runs[0]));
      await settle();
      await pickGroupStopOption("all");
      expect(host.querySelector("[data-stopped-trace]")).toBeNull();
      const retry = host.querySelector("[data-composer-stop]") as HTMLButtonElement;
      expect(retry.getAttribute("data-composer-stop")).toBe("stop");
      expect(retry.disabled).toBe(false);
      expect(toastWarnings).toEqual([]);
      expect(toastErrors).toEqual([]);
    } finally {
      api.stopChannelRound = originalRound;
    }
  });

  test("group chat: a queued-only round offers no stop", async () => {
    const channel = channelFixture("group");
    const runs = [
      runFixture({ id: "run-1", channelId: channel.id, status: "queued", error: null }),
      runFixture({
        id: "run-2",
        channelId: channel.id,
        status: "queued",
        origin: "routine",
        error: null,
      }),
    ];
    await mount(chatPane(channel, runs, runs[0]));
    await settle();
    expect(host.querySelector("[data-composer-stop]")).toBeNull();
  });

  test("direct chat: a running routine is not the stop target", async () => {
    const cancelled: string[] = [];
    const original = api.cancelRun;
    api.cancelRun = async (runId: string) => {
      cancelled.push(runId);
      return { ok: true, status: "cancelled", backgroundWorkPending: false };
    };
    try {
      const channel = channelFixture("bot_dm");
      const routine = runFixture({
        id: "run-routine",
        channelId: channel.id,
        status: "running",
        origin: "routine",
        error: null,
      });
      await mount(chatPane(channel, [routine], routine));
      await settle();
      expect(host.querySelector("[data-composer-stop]")).toBeNull();

      // The user's queued reply behind the routine has not started
      // generating, so it offers no stop either (mobile parity).
      const reply = runFixture({
        id: "run-reply",
        channelId: channel.id,
        status: "queued",
        error: null,
        createdAt: "2026-12-15T10:02:00.000Z",
      });
      await mount(chatPane(channel, [routine, reply], routine));
      await settle();
      expect(host.querySelector("[data-composer-stop]")).toBeNull();
      expect(cancelled).toEqual([]);
    } finally {
      api.cancelRun = original;
    }
  });

  test("group chat: stop all unlocks once running members end, queued follow-up preserved", async () => {
    const originalRound = api.stopChannelRound;
    api.stopChannelRound = async () => ({
      ok: true,
      stoppedRunIds: ["run-1"],
      backgroundWorkPending: false,
    });
    try {
      const channel = channelFixture("group");
      const queued = runFixture({
        id: "run-queued",
        channelId: channel.id,
        status: "queued",
        error: null,
        createdAt: "2026-12-15T10:02:00.000Z",
      });
      const runs = [runningRun("run-1", channel.id), queued];
      await mount(chatPane(channel, runs, runs[0]));
      await settle();
      await pickGroupStopOption("all");
      // The running member is still in the snapshot: still stopping.
      expect(
        (host.querySelector("[data-composer-stop]") as HTMLButtonElement).getAttribute(
          "data-composer-stop"
        )
      ).toBe("stopping");

      // The round ended but the queued follow-up survives on the server:
      // the button must unlock now, not wedge in "Stopping…" until the
      // 30-second timeout fires a false warning.
      await mount(chatPane(channel, [queued], queued));
      await settle();
      expect(host.querySelector("[data-composer-stop]")).toBeNull();
      expect(toastWarnings).toEqual([]);
    } finally {
      api.stopChannelRound = originalRound;
    }
  });

  test("group chat: only a routine generating offers no stop", async () => {
    const channel = channelFixture("group");
    const routineMember = runFixture({
      id: "run-routine",
      channelId: channel.id,
      status: "running",
      origin: "group",
      routine: true,
      error: null,
    });
    await mount(chatPane(channel, [routineMember], routineMember));
    await settle();
    expect(host.querySelector("[data-composer-stop]")).toBeNull();
  });

  test("stopping one channel does not leak into another", async () => {
    const original = api.cancelRun;
    api.cancelRun = async () => ({
      ok: true,
      status: "cancelled",
      backgroundWorkPending: false,
    });
    try {
      const first = channelFixture("bot_dm");
      const firstRun = runningRun("run-1", first.id);
      await mount(chatPane(first, [firstRun], firstRun));
      await settle();
      await act(async () => {
        (host.querySelector("[data-composer-stop]") as HTMLButtonElement).click();
      });
      await settle();
      expect(
        (host.querySelector("[data-composer-stop]") as HTMLButtonElement).getAttribute(
          "data-composer-stop"
        )
      ).toBe("stopping");

      // Switch channels mid-stop: the other chat's stop is its own.
      const second = { ...channelFixture("bot_dm"), id: "dm-2" };
      const secondRun = runningRun("run-2", second.id);
      await mount(chatPane(second, [secondRun], secondRun));
      await settle();
      const secondButton = host.querySelector("[data-composer-stop]") as HTMLButtonElement;
      expect(secondButton.getAttribute("data-composer-stop")).toBe("stop");
      expect(secondButton.disabled).toBe(false);
      expect(host.querySelector("[data-stopped-trace]")).toBeNull();
      await act(async () => {
        secondButton.click();
      });
      await settle();
      expect(host.querySelector("[data-stopped-trace]")?.textContent).toContain(
        "Stopped by you"
      );

      // Back in the first chat its stop is still in flight, untouched.
      await mount(chatPane(first, [firstRun], firstRun));
      await settle();
      const backButton = host.querySelector("[data-composer-stop]") as HTMLButtonElement;
      expect(backButton.getAttribute("data-composer-stop")).toBe("stopping");
      expect(backButton.disabled).toBe(true);

      // The first run settles; the second channel's stop survives.
      await mount(chatPane(first, [], undefined));
      await settle();
      expect(host.querySelector("[data-composer-stop]")).toBeNull();
      await mount(chatPane(second, [secondRun], secondRun));
      await settle();
      expect(
        (host.querySelector("[data-composer-stop]") as HTMLButtonElement).getAttribute(
          "data-composer-stop"
        )
      ).toBe("stopping");
    } finally {
      api.cancelRun = original;
    }
  });
});
