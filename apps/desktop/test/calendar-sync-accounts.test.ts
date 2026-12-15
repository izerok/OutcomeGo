import { expect, test } from "bun:test";
import { createCalendarSyncApi } from "../src/renderer/client/calendar-sync-api";
import { CALENDAR_KINDS, connectionRows, isLocalServerUrl, KIND_LABELS, syncAccountNotices } from "../src/renderer/components/outcomego/settings/calendar-sync-model";
import { missingKeys } from "../src/renderer/lib/i18n-catalog";

test("the sync account panel stays hidden on a server that predates it", async () => {
  const missing = Object.assign(new Error("Not found"), { status: 404 });
  expect(await createCalendarSyncApi(async () => { throw missing; }).capabilities()).toBeNull();
  expect(await createCalendarSyncApi(async <T>() => ({ feeds: true, syncAccounts: false, writeBackKinds: [] }) as T).capabilities()).toBeNull();
  const offered = { feeds: true, syncAccounts: true, writeBackKinds: ["todo"] };
  expect(await createCalendarSyncApi(async <T>() => offered as T).capabilities()).toEqual(offered as never);
  // Anything other than "not found" is a real failure and must not look like an old server.
  await expect(createCalendarSyncApi(async () => { throw Object.assign(new Error("down"), { status: 500 }); }).capabilities()).rejects.toThrow("down");
});

test("sync account requests use the management routes", async () => {
  const calls: Array<[string, string | undefined, string | undefined]> = [];
  const api = createCalendarSyncApi(async <T>(path: string, init?: RequestInit) => {
    calls.push([path, init?.method, init?.body as string | undefined]);
    return {} as T;
  });
  await api.list();
  await api.create({ name: "Mac", kinds: ["todo"], writable: true });
  await api.update("a/b", { writable: false });
  await api.rotate("a/b");
  await api.revoke("a/b");
  expect(calls).toEqual([
    ["/api/calendar/sync-accounts", undefined, undefined],
    ["/api/calendar/sync-accounts", "POST", JSON.stringify({ name: "Mac", kinds: ["todo"], writable: true })],
    ["/api/calendar/sync-accounts/a%2Fb", "PATCH", JSON.stringify({ writable: false })],
    ["/api/calendar/sync-accounts/a%2Fb/rotate", "POST", undefined],
    ["/api/calendar/sync-accounts/a%2Fb", "DELETE", undefined],
  ]);
});

test("a created account warns about plain http and about an address other devices cannot reach", () => {
  expect(isLocalServerUrl("http://localhost:8787/caldav/")).toBe(true);
  expect(isLocalServerUrl("http://127.0.0.1:8787/caldav/")).toBe(true);
  expect(isLocalServerUrl("http://[::1]:8787/caldav/")).toBe(true);
  expect(isLocalServerUrl("https://calendar.example.test/caldav/")).toBe(false);
  expect(isLocalServerUrl("not a url")).toBe(false);
  expect(syncAccountNotices({ serverUrl: "https://calendar.example.test/caldav/", insecureTransport: false })).toEqual([]);
  expect(syncAccountNotices({ serverUrl: "http://calendar.example.test/caldav/", insecureTransport: true })).toEqual(["insecure"]);
  expect(syncAccountNotices({ serverUrl: "http://localhost:8787/caldav/", insecureTransport: false })).toEqual(["local"]);
});

test("one form offers every item kind to both connection types", () => {
  // A sync account reads the same items as a subscription; what it may change is decided by the server, not by this list.
  expect(CALENDAR_KINDS).toContain("follow_up");
  expect(CALENDAR_KINDS).toContain("routine_run");
  expect(CALENDAR_KINDS.filter((kind) => !KIND_LABELS[kind])).toEqual([]);
});

test("subscription links and sync accounts share one list, links first", () => {
  const feed = (id: string) => ({ id, name: `link ${id}`, kinds: ["todo"], includeLinks: false, createdAt: "2026-12-10T00:00:00Z", lastUsedAt: null }) as never;
  const account = (id: string, writable: boolean) => ({ id, name: `account ${id}`, kinds: ["todo"], includeTasks: false, writable, includeLinks: false, createdAt: "2026-12-09T00:00:00Z", lastUsedAt: null }) as never;
  expect(connectionRows([feed("f1"), feed("f2")], [account("a1", true)])).toEqual([
    { mode: "subscription", id: "f1", name: "link f1" },
    { mode: "subscription", id: "f2", name: "link f2" },
    { mode: "account", id: "a1", name: "account a1", writable: true },
  ]);
  expect(connectionRows([], [])).toEqual([]);
});

test("a sync account request can carry the link setting a subscription already had", async () => {
  const bodies: string[] = [];
  const api = createCalendarSyncApi(async <T>(_path: string, init?: RequestInit) => { bodies.push(init?.body as string); return {} as T; });
  await api.create({ name: "Phone", kinds: ["todo", "follow_up"], includeLinks: true, includeTasks: false, writable: false });
  expect(JSON.parse(bodies[0] ?? "{}")).toEqual({ name: "Phone", kinds: ["todo", "follow_up"], includeLinks: true, includeTasks: false, writable: false });
});

test("every string of the merged calendar form is translated", () => {
  expect(missingKeys([
    "Connect your schedule to Apple Calendar, Google Calendar, Outlook or any CalDAV app, and manage existing connections.",
    "Create a calendar connection",
    "The address or password is shown once. External calendar events are never included.",
    "Connection name",
    "Name, for example iPhone",
    "Connection type",
    "Subscription link (ICS)",
    "Read-only. Works with Apple Calendar, Google Calendar and Outlook.",
    "Sync account (CalDAV)",
    "Changes can be written back. Works with Apple Calendar, Thunderbird and DAVx5. Google Calendar cannot add it.",
    "Subscription items",
    "Include OutcomeGo links",
    "Also publish a task list, so a to-do can be ticked done",
    "Allow changes from the calendar app",
    "Write-back",
    ...Object.values(KIND_LABELS),
  ] as string[])).toEqual([]);
});
