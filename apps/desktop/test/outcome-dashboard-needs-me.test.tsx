import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import type { NeedsMeItem, PluginWorkNeedsMeItem } from "@outcomego/contracts/task-overview";
import type { OutcomeSummary } from "@outcomego/contracts/outcomes";
import { OutcomeGoClientError } from "@outcomego/client-core";
import type { OutcomeClient } from "../src/renderer/client/outcome-api";

// Specs/004.10 task 4.4 (requirement A4): the owner's queue on the dashboard, with the requests nobody else can move.
// The clients are replaced, so no request leaves the test. Fixtures are scenario-neutral placeholders.
const dom = parseHTML("<!doctype html><html><body></body></html>");
const originalGlobals = new Map<string, PropertyDescriptor | undefined>();
let createRoot: typeof import("react-dom/client").createRoot;
let root: Root | undefined;
let host: HTMLElement;

beforeAll(async () => {
  for (const key of ["window", "document", "HTMLElement", "HTMLInputElement", "Event", "CustomEvent", "IS_REACT_ACT_ENVIRONMENT", "localStorage", "navigator"])
    originalGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  const storage = new Map<string, string>();
  Object.defineProperty(dom.window, "localStorage", { configurable: true, value: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v) } });
  Object.defineProperty(dom.window, "navigator", { configurable: true, value: { language: "en" } });
  Object.defineProperty(dom.window, "location", { configurable: true, value: { href: "http://127.0.0.1:5173/" } });
  Object.assign(dom.document, { oninput: null, visibilityState: "visible" });
  // The refresh button measures itself and reads the reduced-motion preference; this DOM stand-in has neither.
  Object.assign(dom.window.HTMLElement.prototype, { getClientRects: () => [] });
  Object.assign(dom.window, {
    matchMedia: () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined, addListener: () => undefined, removeListener: () => undefined }),
  });
  for (const [key, value] of Object.entries({
    window: dom.window, document: dom.document, HTMLElement: dom.window.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement,
    Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true,
  })) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  ({ createRoot } = await import("react-dom/client"));
});
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  host?.remove();
});
afterAll(() => {
  for (const [key, descriptor] of originalGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

let counter = 0;
const asked = (overrides: Partial<NeedsMeItem> = {}): NeedsMeItem => {
  counter += 1;
  return {
    key: `request:${counter}`, source: "request", botId: "bot-a", title: `Request ${counter}`, state: "needs_owner", zone: "blocked",
    reason: null, since: new Date(2026, 10, 25, 9, counter).toISOString(), link: { type: "channel", id: `channel-${counter}` }, ...overrides,
  };
};
const step = (id: string, title: string, availableAt: string) => ({
  id, outcomeId: `goal-${id}`, title, category: "decision_pending", availableAt, completed: "", problem: "", next: "", status: "pending",
});

interface Options {
  requests?: NeedsMeItem[];
  steps?: unknown[];
  /** Replaces the call; null models a server that has no such call. */
  needsMe?: (() => Promise<unknown>) | null;
  stopRequest?: (id: string) => Promise<{ stopped: true; requestRunId: string }>;
  acknowledgePluginWork?: OutcomeClient["acknowledgePluginWork"];
}
async function mount(options: Options = {}) {
  const { OutcomeDashboard } = await import("../src/renderer/components/outcomego/outcomes/dashboard/outcome-dashboard");
  const { I18nProvider } = await import("../src/renderer/lib/i18n");
  const opened = { channel: [] as string[], messages: [] as Array<{ channelId: string; messageId?: string }> };
  const outcomes = {
    list: async () => ({ items: [], nextCursor: null }),
    ...(options.needsMe === null ? {} : { needsMe: options.needsMe ?? (async () => ({ items: options.requests ?? [] })) }),
    ...(options.stopRequest ? { stopRequest: options.stopRequest } : {}),
    ...(options.acknowledgePluginWork ? { acknowledgePluginWork: options.acknowledgePluginWork } : {}),
  };
  const inbox = { list: async () => ({ items: options.steps ?? [], nextCursor: null }), decision: async () => null, resolve: async () => null };
  host = dom.document.createElement("div");
  dom.document.body.append(host);
  root = createRoot(host);
  await act(async () =>
    root!.render(
      createElement(I18nProvider, {
        children: createElement(OutcomeDashboard as never, {
          outcomes, inbox, bots: [{ id: "bot-a", name: "Alpha" }, { id: "bot-b", name: "Beta" }],
          onSelectOutcome: () => undefined, onSelectStep: () => undefined, onShowSteps: () => undefined,
          onShowGoals: () => undefined, onCreateGoal: () => undefined, onCreateIdea: () => undefined,
          onOpenChannel: (id: string, messageId?: string) => {
            opened.channel.push(id);
            opened.messages.push({ channelId: id, messageId });
          },
        }),
      })
    )
  );
  await act(async () => void (await Promise.resolve()));
  return { opened };
}
const text = () => host.textContent ?? "";
const queue = () => host.querySelector('section[aria-label="Needs your action"]')!;
const rows = () => [...queue().querySelectorAll("[data-needs-me-request]")].map((row) => row.getAttribute("data-needs-me-request"));
const click = (el: Element) => act(async () => void el.dispatchEvent(new dom.window.Event("click", { bubbles: true })));

const session = (overrides: Partial<PluginWorkNeedsMeItem> = {}): PluginWorkNeedsMeItem => ({
  key: "plugin_work:11111111-1111-4111-8111-111111111111", source: "plugin_work", origin: "external", zone: "blocked",
  state: "waiting_owner", attention: "question", title: "An external session", reason: null, revision: 3,
  since: "2026-11-25T07:00:00.000Z", plugin: "dsh-web", account: "local", workspaceId: "repo", workspaceName: "Workbench", ...overrides,
});
const workRows = () => [...queue().querySelectorAll("[data-needs-me-plugin-work]")];

describe("plugin work in the owner's queue", () => {
  test("shows exceptions, blocked sessions and reviews with source, state and origin, without parsing or attributing interruption", async () => {
    const failed = session({ key: "plugin_work:error", zone: "exception", state: "failed", title: "<b>Session title</b>", attention: "error", reason: "CODE: <img src=x>", origin: "bot" });
    const question = session({ reason: "**Choose one**" });
    const permission = session({ key: "plugin_work:permission", attention: "permission" });
    const interrupted = session({ key: "plugin_work:review", zone: "review", state: "interrupted", reason: "Specific actor and cause" });
    await mount({ needsMe: async () => ({ items: [], pluginWork: [interrupted, permission, question, failed] }) });
    const [errorRow, questionRow, permissionRow, reviewRow] = workRows();
    expect(workRows().map((row) => row.getAttribute("data-zone"))).toEqual(["exception", "blocked", "blocked", "review"]);
    expect(errorRow!.textContent).toContain("Session error");
    expect(errorRow!.textContent).toContain("<b>Session title</b>");
    expect(errorRow!.textContent).toContain("CODE: <img src=x> (From DSH-WEB)");
    expect(errorRow!.textContent).toContain("Started by a bot");
    expect(errorRow!.querySelector("img,b")).toBeNull();
    expect(questionRow!.textContent).toContain("Waiting for an answer · DSH-WEB · Workbench · Started outside OutcomeGo");
    expect(questionRow!.textContent).toContain("**Choose one** (From DSH-WEB)");
    const start = questionRow!.querySelector("time")!;
    expect(start.getAttribute("datetime") ?? start.getAttribute("dateTime")).toBe(question.since);
    expect(permissionRow!.textContent).toContain("Waiting for permission");
    expect(reviewRow!.textContent).toContain("To review");
    expect(reviewRow!.textContent).toContain("Session was interrupted");
    expect(reviewRow!.textContent).not.toContain("Specific actor and cause");
  });

  test("stale notices are nonblocking and shown once per plugin", async () => {
    await mount({ needsMe: async () => ({ items: [], pluginWork: [], pluginWorkSync: [
      { plugin: "dsh-web", account: "a", stale: true, webhook: false, syncedAt: null },
      { plugin: "dsh-web", account: "b", stale: true, webhook: false, syncedAt: null },
    ] }) });
    const notices = [...queue().querySelectorAll('[role="status"]')].map((node) => node.textContent);
    expect(notices.filter((message) => message === "DSH-WEB sync interrupted")).toHaveLength(1);
    expect(notices.some((message) => message?.includes("webhook"))).toBe(false);
    expect(queue().querySelector('[role="alert"]')).toBeNull();
  });

  test("successful acknowledgment submits the mirror ID and exact revision and rereads the queue", async () => {
    const item = session({ state: "completed", zone: "review" });
    let pluginWork = [item];
    let reads = 0;
    const writes: Array<[string, number]> = [];
    await mount({
      needsMe: async () => { reads++; return { items: [], pluginWork }; },
      acknowledgePluginWork: async (id, revision) => {
        writes.push([id, revision]);
        pluginWork = [];
        return { acknowledged: true, revision };
      },
    });
    expect(workRows()[0]!.textContent).toContain("Completed");
    expect(workRows()[0]!.querySelector("button")!.textContent).toContain("Confirm as handled");
    await click(workRows()[0]!.querySelector("button")!);
    expect(writes).toEqual([["11111111-1111-4111-8111-111111111111", item.revision]]);
    expect(reads).toBe(2);
    expect(workRows()).toEqual([]);
  });

  test("a 409 rereads without removing or acknowledging the new revision", async () => {
    let item = session();
    let reads = 0;
    const revisions: number[] = [];
    await mount({
      needsMe: async () => { reads++; return { items: [], pluginWork: [item] }; },
      acknowledgePluginWork: async (_id, revision) => {
        revisions.push(revision);
        item = { ...item, revision: 4, title: "Updated session", attention: "permission" };
        throw new OutcomeGoClientError("Conflict", "revision_changed", 409);
      },
    });
    await click(workRows()[0]!.querySelector("button")!);
    expect(revisions).toEqual([3]);
    expect(reads).toBe(2);
    expect(workRows()[0]!.textContent).toContain("Updated session");
    expect(workRows()[0]!.textContent).toContain("Waiting for permission");
    expect(queue().querySelector('[role="alert"]')).toBeNull();
  });

  test("shows agentType pill and summarized title when present", async () => {
    await mount({
      needsMe: async () => ({
        items: [],
        pluginWork: [
          session({
            title: "目前本项目的bot机器人对话都",
            agentType: "Claude Code",
            digest: { title: "确认是否保留旧字段", brief: "等待确认兼容策略" },
          }),
        ],
      }),
    });
    await import("../src/renderer/components/outcomego/outcomes/dashboard/plugin-agent-badge");
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
    const row = workRows()[0]!;
    expect(row.textContent).toContain("确认是否保留旧字段");
    expect(row.querySelector('[data-plugin-agent="Claude Code"]')?.textContent).toBe("Claude Code");
    expect(row.querySelector('[data-agent-icon="claude-code"]')).not.toBeNull();
  });
});

describe("requests in the owner's queue", () => {
  for (const [name, title, bot, reason] of [
    ["first request", "Pick one of the two options", "Alpha", "Needs a choice"],
    ["second request", "Confirm the numbers", "Beta", "Waiting for a yes"],
  ] as const) {
    test(`(${name}) shows its title, the bot, its state and the reason as plain text, labelled as written by the bot`, async () => {
      await mount({ requests: [asked({ title, botId: bot === "Alpha" ? "bot-a" : "bot-b", reason })] });
      expect(queue().textContent).toContain(title);
      expect(queue().textContent).toContain(bot);
      expect(queue().textContent).toContain("Needs you");
      expect(queue().textContent).toContain(reason);
      expect(queue().textContent).toContain("Written by the bot");
    });
  }

  test("the reason is text: markup in it is shown as it is and creates no element", async () => {
    await mount({ requests: [asked({ reason: '<img src=x onerror="alert(1)"> **bold**' })] });
    expect(queue().querySelector("img")).toBeNull();
    expect(queue().textContent).toContain("<img src=x");
  });

  test("the count is on show and counts the requests, and the empty message is gone", async () => {
    await mount({ requests: [asked(), asked({ zone: "exception", state: "no_follow_up" })] });
    expect(host.querySelector(".outcome-dash-metrics")!.textContent).toContain("2");
    expect(text()).not.toContain("You're all caught up.");
  });

  test("exceptions are first, and Inbox steps and blocked requests share one list", async () => {
    const blocked = asked({ since: "2026-11-25T08:00:00.000Z" });
    const exception = asked({ zone: "exception", state: "no_follow_up", since: "2026-11-25T11:00:00.000Z" });
    await mount({ requests: [blocked, exception], steps: [step("s1", "An Inbox step", "2026-11-25T07:00:00.000Z")] });
    expect(rows()[0]).toBe(exception.key);
    expect(queue().textContent).toContain("An Inbox step");
    expect(rows()).toContain(blocked.key);
  });

  test("opening a request opens its channel; one that leads nowhere is text only", async () => {
    const { opened } = await mount({ requests: [asked({ link: { type: "channel", id: "the-channel" } }), asked({ link: { type: "conversation", id: "c" } })] });
    const [withChannel, without] = [...queue().querySelectorAll("[data-needs-me-request]")];
    expect(without!.querySelector("button")).toBeNull();
    await click(withChannel!.querySelector("button")!);
    expect(opened.channel).toEqual(["the-channel"]);
  });

  test("an older server, or a failing call, shows the Inbox steps alone and no error", async () => {
    for (const needsMe of [null, async () => { throw new Error("no such call"); }]) {
      await mount({ needsMe, steps: [step("s1", "An Inbox step", "2026-11-25T07:00:00.000Z")] });
      expect(text()).toContain("An Inbox step");
      expect(rows()).toEqual([]);
      expect(host.querySelector('[role="alert"]')).toBeNull();
      await act(async () => root!.unmount());
      host.remove();
    }
  });

  test("with nothing waiting the dashboard says so", async () => {
    await mount({ requests: [] });
    expect(text()).toContain("You're all caught up.");
  });

  test("clicking Remove on a needs-me request stops it and removes it from the queue", async () => {
    const req = asked({ key: "request:11111111-1111-4111-8111-111111111111", title: "Stale decision" });
    let items = [req];
    const stopped: string[] = [];
    await mount({
      needsMe: async () => ({ items }),
      stopRequest: async (id) => {
        stopped.push(id);
        items = [];
        return { stopped: true, requestRunId: id };
      },
    });
    const removeButton = queue().querySelector<HTMLButtonElement>(`[data-request-remove="${req.key}"]`)!;
    expect(removeButton).not.toBeNull();
    await click(removeButton);
    await act(async () => void (await Promise.resolve()));
    expect(stopped).toEqual(["11111111-1111-4111-8111-111111111111"]);
    expect(rows()).toEqual([]);
  });

  test("chat choice cards surface in Needs your action and jump straight to the message", async () => {
    const { opened } = await mount({
      needsMe: async () => ({
        items: [],
        approvals: [
          {
            id: "msg-choice-1",
            botId: "bot-a",
            kind: "user_question",
            title: "Choose an option · Delete this checklist now?",
            detail: "Delete / Keep",
            createdAt: "2026-11-25T09:00:00.000Z",
            expiresAt: null,
            channelId: "ch-bot-a",
            messageId: "msg-choice-1",
          },
        ],
      }),
    });
    const row = queue().querySelector<HTMLElement>('[data-needs-me-approval="msg-choice-1"]');
    expect(row).not.toBeNull();
    expect(row!.textContent).toContain("Delete this checklist now?");
    expect(row!.textContent).toContain("Handle in chat");
    await click(row!.querySelector("button")!);
    expect(opened.messages).toEqual([{ channelId: "ch-bot-a", messageId: "msg-choice-1" }]);
  });
});
