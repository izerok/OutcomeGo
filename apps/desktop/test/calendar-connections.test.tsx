import { afterAll, afterEach, beforeAll, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";

// Specs/004.13 task 5.5, requirements 9.7 and 9.8: subscription links and sync accounts share one form and one list. The
// API client is replaced, so no request leaves the test.
const calls: Array<[string, unknown]> = [];
let syncOffered = true;
const feedView = { id: "f1", name: "Google", kinds: ["todo"], includeLinks: false, createdAt: "2026-12-10T00:00:00Z", lastUsedAt: null };
const accountView = { id: "a1", name: "Mac", kinds: ["todo"], includeTasks: false, writable: true, includeLinks: false, createdAt: "2026-12-10T00:00:00Z", lastUsedAt: null };
mock.module("../src/renderer/client/outcomego-api", () => ({
  api: {
    calendarFeeds: {
      list: async () => ({ items: [feedView] }),
      create: async (input: Record<string, unknown>) => {
        calls.push(["feed.create", input]);
        return { ...feedView, id: "f2", name: input.name, url: "https://calendar.example.test/calendar/feed/secret-token.ics" };
      },
      rotate: async (id: string) => { calls.push(["feed.rotate", id]); return { ...feedView, id: "f3", url: "https://calendar.example.test/calendar/feed/rotated.ics" }; },
      revoke: async (id: string) => void calls.push(["feed.revoke", id]),
    },
    calendarSync: {
      capabilities: async () => syncOffered ? { feeds: true, syncAccounts: true, writeBackKinds: ["todo"] } : null,
      list: async () => ({ items: [accountView] }),
      create: async (input: Record<string, unknown>) => {
        calls.push(["account.create", input]);
        return { ...accountView, id: "a2", name: input.name, serverUrl: "https://calendar.example.test/caldav/", username: "user-1", password: "password-1", insecureTransport: false };
      },
      update: async (id: string, input: Record<string, unknown>) => { calls.push(["account.update", { id, ...input }]); return { ...accountView, ...input }; },
      rotate: async (id: string) => { calls.push(["account.rotate", id]); return { ...accountView, serverUrl: "https://calendar.example.test/caldav/", username: "user-1", password: "password-2", insecureTransport: false }; },
      revoke: async (id: string) => void calls.push(["account.revoke", id]),
    },
  },
}));

const dom = parseHTML("<!doctype html><html><body></body></html>");
const originalGlobals = new Map<string, PropertyDescriptor | undefined>();
let createRoot: typeof import("react-dom/client").createRoot;
let root: Root | undefined;
let host: HTMLElement;

beforeAll(async () => {
  for (const key of ["window", "document", "HTMLElement", "HTMLInputElement", "Event", "CustomEvent", "IS_REACT_ACT_ENVIRONMENT", "localStorage", "navigator"])
    originalGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(dom.window, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => undefined } });
  Object.defineProperty(dom.window, "navigator", { configurable: true, value: { language: "en", clipboard: { writeText: async () => undefined } } });
  Object.defineProperty(dom.window, "location", { configurable: true, value: { href: "http://127.0.0.1:5173/" } });
  Object.defineProperty(dom.window, "confirm", { configurable: true, value: () => true });
  Object.assign(dom.document, { oninput: null });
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
  calls.length = 0;
});
afterAll(() => {
  for (const [key, descriptor] of originalGlobals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

async function mount(offered: boolean) {
  syncOffered = offered;
  const { I18nProvider } = await import("../src/renderer/lib/i18n");
  const { CalendarConnections } = await import("../src/renderer/components/outcomego/settings/calendar-connections");
  host = dom.document.createElement("div");
  dom.document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(createElement(I18nProvider, { children: createElement(CalendarConnections) })));
  await act(async () => undefined);
}
const click = (element: Element) => act(async () => void element.dispatchEvent(new dom.window.Event("click", { bubbles: true })));
/**
 * React tracks a controlled input through the element's own setter, so typing goes through the prototype's. A browser
 * reports `type` as "text" for an input with no type attribute and React keys on that; this stand-in does not, so it is set.
 */
const typeInto = (box: HTMLInputElement, value: string) =>
  act(async () => {
    box.setAttribute("type", "text");
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(box, value);
    box.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    box.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
/** The stand-in DOM has no `checked` accessor to bypass, so the state is assigned and the click reports the change. */
const choose = (box: HTMLInputElement, checked: boolean) =>
  act(async () => {
    box.checked = checked;
    box.dispatchEvent(new dom.window.Event("click", { bubbles: true }));
  });
const labelled = (text: string) => Array.from(host.querySelectorAll<HTMLLabelElement>("label")).find((label) => label.textContent?.includes(text))?.querySelector<HTMLInputElement>("input");
const button = (text: string) => Array.from(host.querySelectorAll<HTMLButtonElement>("button")).find((item) => item.textContent === text)!;
const nameBox = () => host.querySelector<HTMLInputElement>('input[placeholder="Name, for example iPhone"]')!;
const rows = () => Array.from(host.querySelectorAll("span.truncate")).map((item) => item.textContent);

test("one list shows subscription links and sync accounts, each marked with its type", async () => {
  await mount(true);
  expect(rows()).toEqual(["Google", "Mac"]);
  expect(host.textContent).toContain("ICS");
  expect(host.textContent).toContain("CalDAV");
  // Only a sync account has a write-back switch.
  expect(host.querySelectorAll('input[aria-label="Allow changes from the calendar app"]').length).toBe(1);
});

test("the form offers both item kinds that used to be missing from sync accounts", async () => {
  await mount(true);
  for (const label of ["Follow-ups", "Routines", "Upcoming work"]) expect(labelled(label)).toBeTruthy();
});

test("a subscription link is created with the shared settings and its address is shown once", async () => {
  await mount(true);
  await typeInto(nameBox(), "  Google Calendar  ");
  await choose(labelled("Include OutcomeGo links")!, true);
  await click(button("Create"));
  expect(calls).toEqual([["feed.create", { name: "Google Calendar", kinds: ["goal_due", "human_task", "work_item", "todo", "follow_up", "routine_run", "scheduled_once"], includeLinks: true }]]);
  expect(host.textContent).toContain("https://calendar.example.test/calendar/feed/secret-token.ics");
  expect(rows()).toEqual(["Google", "Google Calendar", "Mac"]);
});

test("choosing a sync account adds its own options and sends them, together with the link setting", async () => {
  await mount(true);
  // Until a sync account is chosen, its options are not on the form.
  expect(labelled("Allow changes from the calendar app")).toBeUndefined();
  expect(labelled("Also publish a task list")).toBeUndefined();
  await choose(labelled("Sync account (CalDAV)")!, true);
  await typeInto(nameBox(), "iPhone");
  await choose(labelled("Also publish a task list")!, true);
  await choose(labelled("Allow changes from the calendar app")!, true);
  await choose(labelled("Include OutcomeGo links")!, true);
  expect(host.textContent).toContain("The calendar app can move and rename your to-dos");
  await click(button("Create"));
  expect(calls).toEqual([["account.create", {
    name: "iPhone", kinds: ["goal_due", "human_task", "work_item", "todo", "follow_up", "routine_run", "scheduled_once"],
    includeLinks: true, includeTasks: true, writable: true,
  }]]);
  expect(host.textContent).toContain("password-1");
  expect(host.textContent).toContain("https://calendar.example.test/caldav/");
  expect(rows()).toEqual(["Google", "Mac", "iPhone"]);
});

test("rotating and revoking go to the route of the connection's own type", async () => {
  await mount(true);
  const [feedRotate, accountRotate] = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).filter((item) => item.textContent === "Rotate");
  await click(feedRotate!);
  await click(accountRotate!);
  const [feedRevoke, accountRevoke] = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).filter((item) => item.textContent === "Revoke");
  await click(accountRevoke!);
  await click(feedRevoke!);
  // Rotating a subscription link replaces it with a new one, so the revoke goes to the new id.
  expect(calls).toEqual([["feed.rotate", "f1"], ["account.rotate", "a1"], ["account.revoke", "a1"], ["feed.revoke", "f3"]]);
  expect(rows()).toEqual([]);
});

test("a server without sync accounts gets no connection type and only creates subscription links", async () => {
  await mount(false);
  expect(host.querySelector('[role="radiogroup"]')).toBeNull();
  expect(labelled("Sync account (CalDAV)")).toBeUndefined();
  expect(rows()).toEqual(["Google"]);
  await typeInto(nameBox(), "Outlook");
  await click(button("Create"));
  expect(calls.map(([name]) => name)).toEqual(["feed.create"]);
});
