import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import type { OutcomeDetail, OutcomeSummary } from "@outcomego/contracts/outcomes";
import type { OutcomeTodoUpcomingItem } from "@outcomego/contracts/task-overview";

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

const parentId = "11111111-1111-4111-8111-111111111111";
const childId = "22222222-2222-4222-8222-222222222222";
const standaloneId = "33333333-3333-4333-8333-333333333333";
const botId = "44444444-4444-4444-8444-444444444444";

const makeTodo = (overrides: Partial<Extract<OutcomeSummary, { kind: "todo" }>> = {}): Extract<OutcomeSummary, { kind: "todo" }> => ({
  id: standaloneId,
  title: "Standalone todo",
  kind: "todo",
  status: "waiting",
  botId,
  revision: 1,
  currentRevision: null,
  updatedAt: "2026-12-05T07:19:40.000Z",
  parentOutcomeId: null,
  attachments: [],
  tags: [],
  urgency: "normal",
  executor: "owner",
  dueAt: null,
  prepareAt: null,
  scheduledAt: null,
  followUpAt: null,
  snoozeUntil: null,
  kindMeta: {},
  ...overrides,
});

async function render(node: React.ReactElement) {
  const { I18nProvider } = await import("../src/renderer/lib/i18n");
  host = dom.document.createElement("div");
  dom.document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(createElement(I18nProvider, { children: node })));
  await act(async () => void (await Promise.resolve()));
}

const click = (el: Element) => act(async () => void el.dispatchEvent(new dom.window.Event("click", { bubbles: true })));

describe("OutcomeList parent/subtask hierarchy display", () => {
  test("shows todo type, parent task badge with child count, subtask badge, and parent task title", async () => {
    const { OutcomeList } = await import("../src/renderer/components/outcomego/outcomes/outcome-list");
    const parentTodo = makeTodo({
      id: parentId,
      title: "Annual contract renewal",
      status: "open",
      childCount: 2,
    });
    const childTodo = makeTodo({
      id: childId,
      title: "Collect stamped contract",
      status: "waiting",
      parentOutcomeId: parentId,
      parentOutcome: { id: parentId, title: "Annual contract renewal", kind: "todo" },
      dueAt: "2026-12-12T08:00:00.000Z",
      prepareAt: "2026-12-08T08:00:00.000Z",
    });
    const standalone = makeTodo({
      id: standaloneId,
      title: "Order coffee beans",
      status: "open",
    });

    const client = {
      list: async () => ({ items: [parentTodo, childTodo, standalone], nextCursor: null }),
    };
    await render(
      createElement(OutcomeList as never, {
        client,
        bots: [{ id: botId, name: "Dodo" }],
        onSelect: () => undefined,
        onCreate: () => undefined,
      }),
    );

    const rows = [...host.querySelectorAll(".outcome-row")];
    expect(rows).toHaveLength(3);

    // Parent row
    expect(rows[0]!.textContent).toContain("To-dos");
    expect(rows[0]!.textContent).toContain("Parent task");
    expect(rows[0]!.textContent).toContain("2 subtasks");
    expect(rows[0]!.textContent).not.toContain("Subtask");

    // Child row
    expect(rows[1]!.textContent).toContain("To-dos");
    expect(rows[1]!.textContent).toContain("Subtask");
    expect(rows[1]!.textContent).toContain("Parent task: Annual contract renewal");
    expect(rows[1]!.textContent).toContain("Prepare");
    expect(rows[1]!.textContent).toContain("Due");

    // Standalone row
    expect(rows[2]!.textContent).toContain("To-dos");
    expect(rows[2]!.textContent).not.toContain("Parent task");
    expect(rows[2]!.textContent).not.toContain("Subtask");
  });

  test("falls back to loaded sibling records when older server omits parentOutcome and childCount", async () => {
    const { OutcomeList } = await import("../src/renderer/components/outcomego/outcomes/outcome-list");
    const parentTodo = makeTodo({ id: parentId, title: "Master project", status: "open" });
    const childTodo = makeTodo({ id: childId, title: "Prepare acceptance report", parentOutcomeId: parentId });
    await render(
      createElement(OutcomeList as never, {
        client: { list: async () => ({ items: [parentTodo, childTodo], nextCursor: null }) },
        bots: [{ id: botId, name: "Dodo" }],
        onSelect: () => undefined,
        onCreate: () => undefined,
      }),
    );

    const rows = [...host.querySelectorAll(".outcome-row")];
    expect(rows[0]!.textContent).toContain("Parent task");
    expect(rows[0]!.textContent).toContain("1 subtasks");
    expect(rows[1]!.textContent).toContain("Subtask");
    expect(rows[1]!.textContent).toContain("Parent task: Master project");
  });
});

describe("OutcomeDashboard upcoming & preparation to-dos", () => {
  test("renders In progress before Coming up with concise relative/date timestamps and opens details on click", async () => {
    const { OutcomeDashboard } = await import("../src/renderer/components/outcomego/outcomes/dashboard/outcome-dashboard");
    const today = new Date();
    const atLocalOffset = (dayOffset: number, hour: number, minute: number) =>
      new Date(today.getFullYear(), today.getMonth(), today.getDate() + dayOffset, hour, minute, 0, 0).toISOString();

    const todayTarget = atLocalOffset(0, 9, 0);
    const tomorrowTarget = atLocalOffset(1, 10, 30);
    const dayAfterTarget = atLocalOffset(2, 14, 15);
    const laterTarget = atLocalOffset(4, 17, 0);

    const prepTodo = makeTodo({
      id: childId,
      title: "Prepare annual acceptance report",
      status: "waiting",
      parentOutcomeId: parentId,
      parentOutcome: { id: parentId, title: "Annual contract renewal", kind: "todo" },
      prepareAt: todayTarget,
      dueAt: atLocalOffset(15, 9, 0),
    });
    const tomorrowTodo = makeTodo({
      id: "55555555-5555-4555-8555-555555555555",
      title: "Confirm discount approval",
      status: "waiting",
      followUpAt: tomorrowTarget,
    });
    const dayAfterTodo = makeTodo({
      id: "66666666-6666-4666-8666-666666666666",
      title: "Send draft contract",
      status: "waiting",
      scheduledAt: dayAfterTarget,
    });
    const dueSoonTodo = makeTodo({
      id: standaloneId,
      title: "Pay service fee within 5 days",
      status: "waiting",
      dueAt: laterTarget,
    });
    const upcomingTodos: OutcomeTodoUpcomingItem[] = [
      { key: `todo:${prepTodo.id}`, reason: "prepare_now", targetAt: todayTarget, urgency: "high", outcome: prepTodo },
      { key: `todo:${tomorrowTodo.id}`, reason: "follow_up_soon", targetAt: tomorrowTarget, urgency: "normal", outcome: tomorrowTodo },
      { key: `todo:${dayAfterTodo.id}`, reason: "scheduled_soon", targetAt: dayAfterTarget, urgency: "normal", outcome: dayAfterTodo },
      { key: `todo:${dueSoonTodo.id}`, reason: "due_soon", targetAt: laterTarget, urgency: "normal", outcome: dueSoonTodo },
    ];
    const opened: string[] = [];
    const outcomes = {
      list: async () => ({ items: [], nextCursor: null }),
      needsMe: async () => ({ items: [], todos: [], upcomingTodos }),
    };
    const inbox = { list: async () => ({ items: [], nextCursor: null }), decision: async () => null, resolve: async () => null };

    await render(
      createElement(OutcomeDashboard as never, {
        outcomes,
        inbox,
        bots: [{ id: botId, name: "Dodo" }],
        onSelectOutcome: (id: string) => opened.push(id),
        onSelectStep: () => undefined,
        onShowSteps: () => undefined,
        onShowGoals: () => undefined,
      }),
    );

    const mid = host.querySelector(".outcome-dash-mid");
    expect(mid?.getAttribute("data-has-upcoming")).toBe("true");
    expect(mid?.getAttribute("data-in-progress-dense")).toBeNull();
    const midSections = [...(mid?.children ?? [])].map((el) => el.getAttribute("aria-label"));
    expect(midSections).toEqual(["In progress", "Coming up"]);

    const section = mid?.querySelector('section[aria-label="Coming up"]') ?? null;
    expect(section).not.toBeNull();
    expect(section!.textContent).toContain("Coming up");
    expect(section!.textContent).toContain("Prepare now");
    expect(section!.textContent).toContain("Prepare annual acceptance report");
    expect(section!.textContent).toContain("Subtask");
    expect(section!.textContent).toContain("Parent task: Annual contract renewal");
    expect(section!.textContent).toContain("Due soon");
    expect(section!.textContent).toContain("Pay service fee within 5 days");

    const timeLabels = [...section!.querySelectorAll<HTMLElement>(".outcome-upcoming-head > .outcome-dash-wait")].map((el) => el.textContent);
    expect(timeLabels[0]).toBe("Today 09:00");
    expect(timeLabels[1]).toBe("Tomorrow 10:30");
    expect(timeLabels[2]).toBe("Day after tomorrow 14:15");
    expect(timeLabels[3]).not.toContain("In 4 days");
    expect(timeLabels[3]).toContain("17:00");

    const parentLink = section!.querySelector<HTMLElement>(".outcome-parent-link")!;
    expect(parentLink).not.toBeNull();
    await click(parentLink);
    expect(opened).toEqual([parentId]);

    const firstRow = section!.querySelector<HTMLButtonElement>("[data-upcoming-todo] button")!;
    await click(firstRow);
    expect(opened).toEqual([parentId, childId]);
  });

  test("hides the Coming up section when there are none", async () => {
    const { OutcomeDashboard } = await import("../src/renderer/components/outcomego/outcomes/dashboard/outcome-dashboard");
    await render(
      createElement(OutcomeDashboard as never, {
        outcomes: { list: async () => ({ items: [], nextCursor: null }), needsMe: async () => ({ items: [], todos: [], upcomingTodos: [] }) },
        inbox: { list: async () => ({ items: [], nextCursor: null }), decision: async () => null, resolve: async () => null },
        bots: [{ id: botId, name: "Dodo" }],
        onSelectOutcome: () => undefined,
        onSelectStep: () => undefined,
        onShowSteps: () => undefined,
        onShowGoals: () => undefined,
      }),
    );
    const mid = host.querySelector(".outcome-dash-mid");
    expect(mid?.getAttribute("data-has-upcoming")).toBeNull();
    expect(host.querySelector('section[aria-label="Coming up"]')).toBeNull();
  });

  test("shows a bot's scheduled task in the same Coming up list, tagged as running automatically", async () => {
    const { OutcomeDashboard } = await import("../src/renderer/components/outcomego/outcomes/dashboard/outcome-dashboard");
    const todoAt = new Date(Date.now() + 86_400_000).toISOString();
    const runAt = new Date(Date.now() + 2 * 86_400_000).toISOString();
    const todo = makeTodo({ id: standaloneId, title: "Pay service fee", status: "waiting", dueAt: todoAt });
    const scheduled = { ...makeTodo({ id: "77777777-7777-4777-8777-777777777777", title: "Renew certificates", botId }),
      kind: "scheduled_once", status: "preparing" } as unknown as OutcomeSummary;
    const upcomingTodos: OutcomeTodoUpcomingItem[] = [
      { key: `todo:${todo.id}`, reason: "due_soon", targetAt: todoAt, urgency: "normal", outcome: todo },
      { key: `scheduled_once:${scheduled.id}`, reason: "auto_run", targetAt: runAt, urgency: "normal", outcome: scheduled },
    ];
    const opened: string[] = [];
    await render(
      createElement(OutcomeDashboard as never, {
        outcomes: {
          list: async () => ({ items: [], nextCursor: null }),
          needsMe: async () => ({ items: [], todos: [], upcomingTodos }),
        },
        inbox: { list: async () => ({ items: [], nextCursor: null }), decision: async () => null, resolve: async () => null },
        bots: [{ id: botId, name: "Dodo" }],
        onSelectOutcome: (id: string) => opened.push(id),
        onSelectStep: () => undefined,
        onShowSteps: () => undefined,
        onShowGoals: () => undefined,
      }),
    );
    expect(host.querySelector('section[aria-label="Upcoming work"]')).toBeNull();
    const rows = [...host.querySelectorAll<HTMLElement>('section[aria-label="Coming up"] [data-upcoming-todo]')];
    expect(rows.map((row) => row.getAttribute("data-reason"))).toEqual(["due_soon", "auto_run"]);
    expect(rows[1]!.textContent).toContain("Renew certificates");
    expect(rows[1]!.textContent).toContain("Runs automatically");
    expect(rows[1]!.textContent).toContain("Preparing");
    expect(rows[1]!.textContent).toContain("Dodo");
    await click(rows[1]!.querySelector("button")!);
    expect(opened).toEqual([scheduled.id]);
  });

  test("switches split layout to 3:2 (data-in-progress-dense) only when In progress exceeds 2 rows", async () => {
    const { OutcomeDashboard } = await import("../src/renderer/components/outcomego/outcomes/dashboard/outcome-dashboard");
    const dueSoonTodo = makeTodo({
      id: standaloneId,
      title: "Upcoming item",
      status: "waiting",
      dueAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const upcomingTodos: OutcomeTodoUpcomingItem[] = [
      { key: `todo:${dueSoonTodo.id}`, reason: "due_soon", targetAt: dueSoonTodo.dueAt!, urgency: "normal", outcome: dueSoonTodo },
    ];
    const makeRunningGoal = (index: number) => ({
      ...makeTodo({
        id: `00000000-0000-4000-8000-00000000000${index}`,
        title: `Running goal ${index}`,
        status: "running" as unknown as "open",
        botId,
      }),
      kind: "goal" as const,
    });

    await render(
      createElement(OutcomeDashboard as never, {
        outcomes: {
          list: async () => ({ items: [1, 2, 3, 4, 5].map(makeRunningGoal), nextCursor: null }),
          needsMe: async () => ({ items: [], todos: [], upcomingTodos }),
        },
        inbox: { list: async () => ({ items: [], nextCursor: null }), decision: async () => null, resolve: async () => null },
        bots: [{ id: botId, name: "Dodo" }],
        onSelectOutcome: () => undefined,
        onSelectStep: () => undefined,
        onShowSteps: () => undefined,
        onShowGoals: () => undefined,
      }),
    );

    const mid = host.querySelector(".outcome-dash-mid");
    expect(mid?.getAttribute("data-has-upcoming")).toBe("true");
    expect(mid?.getAttribute("data-in-progress-dense")).toBe("true");
  });
});

describe("OutcomeRelationsPanel and TodoDetailPanel", () => {
  test("OutcomeRelationsPanel labels non-note parents as Parent task with parent title", async () => {
    const { OutcomeRelationsPanel } = await import("../src/renderer/components/outcomego/outcomes/detail/outcome-kind-panels");
    const opened: string[] = [];
    const detail = {
      ...makeTodo({
        id: childId,
        title: "Subtask item",
        parentOutcomeId: parentId,
        parentOutcome: { id: parentId, title: "Parent contract tracking", kind: "todo" },
      }),
      description: "",
      resumeStatus: null,
      sourceRef: null,
      prepareAt: null,
      prepareInstruction: null,
      dedupeKey: null,
      createdBy: "owner:local",
      createdAt: "2026-12-05T07:19:40.000Z",
      acceptedAt: null,
      cancelledAt: null,
      autoClosedAt: null,
      closeSummary: null,
      inspectionEnabled: true,
      currentRevisionView: null,
      children: [],
      revisions: [],
      workItems: [],
      outputs: [],
      evidence: [],
      reviews: [],
      decisions: [],
      humanReceipts: [],
      advice: null,
      prereview: null,
    } as unknown as OutcomeDetail;

    await render(
      createElement(OutcomeRelationsPanel, {
        outcome: detail,
        onSelectOutcome: (id) => opened.push(id),
      }),
    );
    expect(host.textContent).toContain("Parent task");
    expect(host.textContent).toContain("Parent contract tracking");
    await click(host.querySelector("button")!);
    expect(opened).toEqual([parentId]);
  });

  test("OutcomeRelationsPanel opens subtasks on row click, completes subtasks inline, and creates new subtasks", async () => {
    const { OutcomeRelationsPanel } = await import("../src/renderer/components/outcomego/outcomes/detail/outcome-kind-panels");
    const opened: string[] = [];
    const acted: Array<{ id: string; input: unknown }> = [];
    const created: unknown[] = [];
    let refreshed = 0;

    const child = makeTodo({
      id: childId,
      title: "Draft acceptance checklist",
      status: "open",
      revision: 3,
      parentOutcomeId: parentId,
    });
    const parentDetail = {
      ...makeTodo({
        id: parentId,
        title: "Annual contract renewal",
        status: "open",
      }),
      description: "",
      resumeStatus: null,
      sourceRef: null,
      prepareAt: null,
      prepareInstruction: null,
      dedupeKey: null,
      createdBy: "owner:local",
      createdAt: "2026-12-05T07:19:40.000Z",
      acceptedAt: null,
      cancelledAt: null,
      autoClosedAt: null,
      closeSummary: null,
      inspectionEnabled: true,
      currentRevisionView: null,
      children: [child],
      revisions: [],
      workItems: [],
      outputs: [],
      evidence: [],
      reviews: [],
      decisions: [],
      humanReceipts: [],
      advice: null,
      prereview: null,
    } as unknown as OutcomeDetail;

    const client = {
      act: async (id: string, input: unknown) => {
        acted.push({ id, input });
        return parentDetail;
      },
      create: async (input: unknown) => {
        created.push(input);
        return { outcome: parentDetail, turn: null };
      },
    };

    await render(
      createElement(OutcomeRelationsPanel, {
        outcome: parentDetail,
        onSelectOutcome: (id) => opened.push(id),
        client: client as never,
        onRefresh: () => { refreshed += 1; },
      }),
    );

    const rowBtn = host.querySelector<HTMLButtonElement>("button.outcome-relation-row")!;
    expect(rowBtn).not.toBeNull();
    await click(rowBtn);
    expect(opened).toEqual([childId]);

    const completeBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Complete")!;
    await click(completeBtn);
    expect(acted).toHaveLength(1);
    expect(acted[0]).toMatchObject({ id: childId, input: { action: "complete", expectedRevision: 3 } });
    expect(refreshed).toBe(1);

    const addBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Add subtask"))!;
    await click(addBtn);
    const titleInput = host.querySelector<HTMLInputElement>('input[placeholder="Enter subtask title"]')!;
    const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setValue.call(titleInput, "Verify signed PDF");
      titleInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      titleInput.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    const form = host.querySelector("form")!;
    await act(async () => {
      form.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      kind: "todo",
      title: "Verify signed PDF",
      parentOutcomeId: parentId,
      botId,
    });
    expect(refreshed).toBe(2);
  });

  test("OutcomeDetail renders a streamlined view for a subtask todo without empty cards or Goal-only sections", async () => {
    const { OutcomeDetail } = await import("../src/renderer/components/outcomego/outcomes/detail/outcome-detail");
    const opened: string[] = [];
    const subtaskDetail = {
      ...makeTodo({
        id: childId,
        title: "Review SLA renewal terms",
        status: "open",
        dueAt: "2026-12-16T10:00:00.000Z",
        scheduledAt: "2026-12-06T01:00:00.000Z",
        parentOutcomeId: parentId,
        parentOutcome: { id: parentId, title: "Year-2 renewal prep", kind: "todo" },
        tags: ["renewal"],
      }),
      description: "Verify SLA clauses before renewal.",
      resumeStatus: null,
      sourceRef: null,
      prepareAt: null,
      prepareInstruction: null,
      dedupeKey: null,
      createdBy: "owner:local",
      createdAt: "2026-12-05T07:19:40.000Z",
      acceptedAt: null,
      cancelledAt: null,
      autoClosedAt: null,
      closeSummary: null,
      inspectionEnabled: true,
      currentRevisionView: null,
      children: [],
      revisions: [],
      workItems: [],
      outputs: [],
      evidence: [],
      reviews: [],
      decisions: [],
      humanReceipts: [],
      advice: null,
      latestAdvice: null,
      prereview: null,
    } as unknown as OutcomeDetail;

    const client = {
      get: async () => subtaskDetail,
      setDue: async () => subtaskDetail,
      act: async () => subtaskDetail,
      update: async () => subtaskDetail,
      convert: async () => ({ outcome: subtaskDetail, turn: null }),
      create: async () => ({ outcome: subtaskDetail, turn: null }),
      plan: async () => ({}),
      thread: async () => ({ threadId: null, turns: [] }),
    };

    await render(
      createElement(OutcomeDetail as never, {
        outcomeId: childId,
        initialOutcome: subtaskDetail,
        bots: [{ id: botId, name: "Dodo" }],
        client,
        onSelectOutcome: (id: string) => opened.push(id),
      }),
    );

    // Interactive parent pill is in the header, not a large Linked items card
    const parentPill = host.querySelector<HTMLButtonElement>("button.outcome-parent-pill")!;
    expect(parentPill).not.toBeNull();
    expect(parentPill.textContent).toContain("Parent task: Year-2 renewal prep");
    await click(parentPill);
    expect(opened).toEqual([parentId]);

    // No empty Linked items card, no empty Plan card, no duplicate Change due date, no Goal-only brief or planner composer
    expect(host.querySelector('section[aria-label="Linked items"]')).toBeNull();
    expect(host.querySelector("[data-goal-due]")).toBeNull();
    expect(host.textContent).not.toContain("What needs you now");
    expect(host.textContent).not.toContain("No plan has been generated yet.");
    expect(host.querySelector("textarea")).toBeNull();
    // Evolution panel is hidden from main flow on todos (tucked inside the overflow menu)
    expect(host.querySelector('[aria-label="Evolve Outcome"]')).toBeNull();
    expect(host.querySelector('button[aria-label="Goal actions"]')).not.toBeNull();
  });

  test("OutcomeDetail renders a todo preparation brief once without duplicating Analysis results or planner thread", async () => {
    const { OutcomeDetail } = await import("../src/renderer/components/outcomego/outcomes/detail/outcome-detail");
    const briefSummary = "Client signed year-1 contract; confirm renewal scope before meeting.";
    const detail = {
      ...makeTodo({
        id: standaloneId,
        title: "Visit Acme client tomorrow",
        status: "open",
        revision: 2,
      }),
      description: "Renewal discussion",
      resumeStatus: null,
      sourceRef: null,
      prepareAt: null,
      prepareInstruction: null,
      dedupeKey: null,
      createdBy: "owner:local",
      createdAt: "2026-12-05T07:19:40.000Z",
      acceptedAt: null,
      cancelledAt: null,
      autoClosedAt: null,
      closeSummary: null,
      inspectionEnabled: true,
      currentRevisionView: null,
      children: [],
      revisions: [],
      workItems: [],
      outputs: [],
      evidence: [],
      reviews: [],
      decisions: [],
      humanReceipts: [],
      advice: null,
      latestAdvice: {
        schemaVersion: 1,
        summary: briefSummary,
        facts: [{ statement: "Year-1 acceptance signed in Nov", source: "memory" }],
        gaps: ["Final seat count"],
        recommendations: [{ action: "Confirm seat count with buyer", needsOwnerConfirm: true }],
      },
      prereview: null,
    } as unknown as OutcomeDetail;

    const client = {
      get: async () => detail,
      act: async () => detail,
      update: async () => detail,
      convert: async () => ({ outcome: detail, turn: null }),
      create: async () => ({ outcome: detail, turn: null }),
      plan: async () => ({}),
      thread: async () => ({
        threadId: "thread-1",
        turns: [{
          id: "turn-1",
          purpose: "plan",
          planMode: "advice",
          trigger: "Prepare brief",
          status: "completed",
          reply: `Saved brief: ${briefSummary}`,
          error: null,
          runId: "run-1",
          outcomeRevision: 2,
          createdAt: "2026-12-06T06:44:01.000Z",
          updatedAt: "2026-12-06T06:44:01.000Z",
          result: detail.latestAdvice,
        }],
      }),
    };

    await render(
      createElement(OutcomeDetail as never, {
        outcomeId: standaloneId,
        initialOutcome: detail,
        bots: [{ id: botId, name: "Sales Bot" }],
        client,
      }),
    );

    const briefSection = host.querySelector('section[aria-label="Preparation brief"]');
    expect(briefSection).not.toBeNull();
    expect(briefSection!.textContent).toContain(briefSummary);
    expect(host.querySelector('section[aria-label="Analysis results"]')).toBeNull();
    expect(host.querySelector("textarea")).toBeNull();
    // Summary appears only once on the whole detail view
    expect(host.textContent!.split(briefSummary).length - 1).toBe(1);
  });

  test("Hand to the bot drawer switches cleanly between Prepare brief and Delegate execution", async () => {
    const { OutcomeDetail } = await import("../src/renderer/components/outcomego/outcomes/detail/outcome-detail");
    const planCalls: unknown[] = [];
    const actCalls: unknown[] = [];
    const detail = {
      ...makeTodo({
        id: standaloneId,
        title: "Visit Acme client tomorrow",
        status: "open",
        revision: 4,
      }),
      description: "Discuss year-2 renewal and Q1 delivery plan.",
      resumeStatus: null,
      sourceRef: null,
      prepareAt: null,
      prepareInstruction: "Summarize Acme project history and open risks",
      dedupeKey: null,
      createdBy: "owner:local",
      createdAt: "2026-12-05T07:19:40.000Z",
      acceptedAt: null,
      cancelledAt: null,
      autoClosedAt: null,
      closeSummary: null,
      inspectionEnabled: true,
      currentRevisionView: null,
      children: [],
      revisions: [],
      workItems: [],
      outputs: [],
      evidence: [],
      reviews: [],
      decisions: [],
      humanReceipts: [],
      advice: null,
      latestAdvice: null,
      prereview: null,
    } as unknown as OutcomeDetail;

    const client = {
      get: async () => detail,
      setDue: async () => detail,
      act: async (_id: string, input: unknown) => {
        actCalls.push(input);
        return detail;
      },
      update: async () => detail,
      convert: async () => ({ outcome: detail, turn: null }),
      create: async () => ({ outcome: detail, turn: null }),
      plan: async (_id: string, input: unknown) => {
        planCalls.push(input);
        return {};
      },
      thread: async () => ({ threadId: null, turns: [] }),
    };

    await render(
      createElement(OutcomeDetail as never, {
        outcomeId: standaloneId,
        initialOutcome: detail,
        bots: [{ id: botId, name: "Sales Bot" }],
        client,
      }),
    );

    const findButton = (label: string) =>
      [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes(label))!;

    await click(findButton("Hand to the bot"));
    expect(findButton("Prepare brief").getAttribute("aria-selected")).toBe("true");
    expect(findButton("Delegate execution").getAttribute("aria-selected")).toBe("false");

    await click(findButton("Generate preparation brief"));
    expect(planCalls).toHaveLength(1);
    expect(planCalls[0]).toMatchObject({
      mode: "advice",
      expectedRevision: 4,
      prompt: "Summarize Acme project history and open risks",
    });
    expect(actCalls).toHaveLength(0);

    await click(findButton("Hand to the bot"));
    await click(findButton("Delegate execution"));
    expect(findButton("Delegate execution").getAttribute("aria-selected")).toBe("true");
    await click(findButton("Send to bot"));
    expect(actCalls).toHaveLength(1);
    const delegated = actCalls[0] as { action: string; expectedRevision: number; payload: { botId: string; instruction: string } };
    expect(delegated.action).toBe("handoff_to_bot");
    expect(delegated.expectedRevision).toBe(4);
    expect(delegated.payload.botId).toBe(botId);
    expect(delegated.payload.instruction).toContain('Please handle to-do "Visit Acme client tomorrow"');
    expect(delegated.payload.instruction).toContain("Discuss year-2 renewal and Q1 delivery plan.");
    expect(delegated.payload.instruction).toContain("- Execution:");
    expect(delegated.payload.instruction).toContain("- Deliverable:");
  });
});

describe("dashboard row layout", () => {
  // .outcome-row lives in another stylesheet that may load later, so these overrides cannot rely on source order.
  test("row variants outrank the shared row rule regardless of stylesheet order", async () => {
    const css = await Bun.file(new URL("../src/renderer/components/outcomego/outcomes/outcome-dashboard-detail.css", import.meta.url)).text();
    expect(css).toMatch(/\.outcome-row\.outcome-todo-row\s*\{[^}]*align-items: stretch;/);
    expect(css).toMatch(/\.outcome-row\.outcome-upcoming-row\s*\{[^}]*padding: 11px 14px;/);
  });
});
