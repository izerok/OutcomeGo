import type { CalendarFeedKind, CalendarFeedView, CalendarSyncAccountView, CreatedCalendarSyncAccount } from "@outcomego/contracts/task-overview";

/**
 * Items a subscription link or a sync account can carry, in the order the owner reads them. Both read the same items;
 * which of them a CalDAV client may change is decided by the server (specs/004.13 design §3.3.3), not by this list.
 */
export const CALENDAR_KINDS: readonly CalendarFeedKind[] = ["goal_due", "human_task", "work_item", "todo", "follow_up", "routine_run", "scheduled_once"];

export const KIND_LABELS: Partial<Record<CalendarFeedKind, string>> = {
  goal_due: "Goal deadlines",
  human_task: "Human tasks",
  work_item: "Bot tasks",
  todo: "To-dos",
  follow_up: "Follow-ups",
  routine_run: "Routines",
  scheduled_once: "Upcoming work",
};

/** How a calendar app connects: a read-only ICS link, or a CalDAV account that can write changes back. */
export type CalendarConnectionMode = "subscription" | "account";

/** One line of the connection list, whichever way the connection was made. */
export type CalendarConnectionRow =
  | { mode: "subscription"; id: string; name: string }
  | { mode: "account"; id: string; name: string; writable: boolean };

/** Subscription links first, then sync accounts; each group keeps the order the server returned. */
export function connectionRows(feeds: readonly CalendarFeedView[], accounts: readonly CalendarSyncAccountView[]): CalendarConnectionRow[] {
  return [
    ...feeds.map((feed): CalendarConnectionRow => ({ mode: "subscription", id: feed.id, name: feed.name })),
    ...accounts.map((account): CalendarConnectionRow => ({ mode: "account", id: account.id, name: account.name, writable: account.writable })),
  ];
}

/** The address is only reachable from this machine, so a phone or another computer cannot add the account. */
export function isLocalServerUrl(serverUrl: string): boolean {
  try {
    const host = new URL(serverUrl).hostname.replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "::1" || /^127\./.test(host) || host.endsWith(".localhost");
  } catch {
    return false;
  }
}

export type SyncAccountNotice = "insecure" | "local";

/** What to warn about next to a just-created account. The password is shown once, so the warning must be too. */
export function syncAccountNotices(created: Pick<CreatedCalendarSyncAccount, "serverUrl" | "insecureTransport">): SyncAccountNotice[] {
  return [...(created.insecureTransport ? ["insecure" as const] : []), ...(isLocalServerUrl(created.serverUrl) ? ["local" as const] : [])];
}
