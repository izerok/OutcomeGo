import { expect, test } from "bun:test";
import type { OutcomeStatusFor } from "../src/outcomes";
import {
  compareOutcomeTodoAttention,
  compareOutcomeTodoUpcoming,
  deriveOutcomeTodoAttention,
  deriveOutcomeTodoDisplayState,
  deriveOutcomeTodoUpcoming,
} from "../src/task-overview";

const now = new Date("2026-11-25T23:45:00Z");
const base = { status: "open" as OutcomeStatusFor<"todo">, dueAt: null, scheduledAt: null, prepareAt: null, snoozeUntil: null, followUpAt: null, expiresAt: null };

test("follow-ups enter on time and snoozed or future items stay out", () => {
  expect(deriveOutcomeTodoAttention({ ...base, status: "waiting", followUpAt: now }, now, "Asia/Singapore")).toBe("follow_up");
  expect(deriveOutcomeTodoAttention({ ...base, status: "open", followUpAt: now }, now, "Asia/Singapore")).toBe("follow_up");
  expect(deriveOutcomeTodoAttention({ ...base, status: "waiting", followUpAt: new Date(+now + 1) }, now, "Asia/Singapore")).toBeNull();
  expect(deriveOutcomeTodoAttention({ ...base, status: "waiting", followUpAt: now, snoozeUntil: new Date(+now + 1) }, now, "Asia/Singapore")).toBeNull();
  expect(deriveOutcomeTodoAttention({ ...base, dueAt: new Date("2026-11-26T02:00:00Z") }, now, "Asia/Singapore")).toBe("today");
  expect(deriveOutcomeTodoAttention({ ...base, dueAt: new Date("2026-11-26T02:00:00Z") }, now, "UTC")).toBeNull();
  expect(deriveOutcomeTodoAttention({ ...base, scheduledAt: new Date("2026-11-24T08:00:00Z") }, now, "UTC")).toBe("today");
  expect(deriveOutcomeTodoAttention(base, now, "UTC")).toBeNull();
});

test("urgency sorts within the zone after overdue and before the wait time", () => {
  const rows = [
    { attention: "suggested", urgency: "high", since: "01", key: "high-suggested" },
    { attention: "today", urgency: "low", since: "02", key: "low-today-new" },
    { attention: "today", urgency: "low", since: "01", key: "low-today-old" },
    { attention: "follow_up", urgency: "high", since: "03", key: "high-follow-up" },
    { attention: "overdue", urgency: "low", since: "03", key: "low-overdue" },
  ] as const;
  expect([...rows].sort(compareOutcomeTodoAttention).map(({ key }) => key)).toEqual([
    "low-overdue", "high-follow-up", "low-today-old", "low-today-new", "high-suggested",
  ]);
});

test("terminal todo Outcomes stay out of the attention queue", () => {
  for (const status of ["accepted", "cancelled"] as const) {
    const outcome = { ...base, status, dueAt: new Date(+now - 1) };
    expect(deriveOutcomeTodoAttention(outcome, now, "UTC")).toBeNull();
    expect(deriveOutcomeTodoUpcoming(outcome, now, "UTC", 7)).toBeNull();
    expect(deriveOutcomeTodoDisplayState(outcome, now, "UTC")).toEqual({ displayState: status, overdue: false });
  }
});

test("upcoming and advance-preparation to-dos derive cleanly without duplicating immediate attention", () => {
  const prepTime = new Date("2026-11-25T20:00:00Z");
  const farDue = new Date("2026-12-20T09:00:00Z");
  // Not due yet, but prepareAt has arrived
  expect(deriveOutcomeTodoUpcoming({ ...base, dueAt: farDue, prepareAt: prepTime }, now, "UTC", 7)).toEqual({
    reason: "prepare_now",
    targetAt: prepTime,
  });
  // Not due yet, but scheduledAt is today or earlier
  const scheduledToday = new Date("2026-11-25T10:00:00Z");
  expect(deriveOutcomeTodoUpcoming({ ...base, dueAt: farDue, scheduledAt: scheduledToday }, now, "UTC", 7)).toEqual({
    reason: "prepare_now",
    targetAt: scheduledToday,
  });
  // Due within upcomingDays window
  const dueSoon = new Date("2026-11-29T10:00:00Z");
  expect(deriveOutcomeTodoUpcoming({ ...base, status: "waiting", dueAt: dueSoon }, now, "UTC", 7)).toEqual({
    reason: "due_soon",
    targetAt: dueSoon,
  });
  // Due beyond upcomingDays window stays out
  expect(deriveOutcomeTodoUpcoming({ ...base, dueAt: farDue }, now, "UTC", 7)).toBeNull();
  // Waiting follow-up within upcomingDays window
  const followSoon = new Date("2026-11-27T09:00:00Z");
  expect(deriveOutcomeTodoUpcoming({ ...base, status: "waiting", dueAt: farDue, followUpAt: followSoon }, now, "UTC", 7)).toEqual({
    reason: "follow_up_soon",
    targetAt: followSoon,
  });
  // Future prepareAt within upcomingDays window
  const prepSoon = new Date("2026-11-28T09:00:00Z");
  expect(deriveOutcomeTodoUpcoming({ ...base, dueAt: farDue, prepareAt: prepSoon }, now, "UTC", 7)).toEqual({
    reason: "scheduled_soon",
    targetAt: prepSoon,
  });
  // Snoozed stays out
  expect(deriveOutcomeTodoUpcoming({ ...base, dueAt: dueSoon, snoozeUntil: new Date(+now + 60_000) }, now, "UTC", 7)).toBeNull();
  // Already in immediate attention (overdue / due today / follow-up due now) does not duplicate
  expect(deriveOutcomeTodoUpcoming({ ...base, dueAt: new Date("2026-11-25T12:00:00Z") }, now, "UTC", 7)).toBeNull();
  expect(deriveOutcomeTodoUpcoming({ ...base, status: "waiting", followUpAt: now, dueAt: dueSoon }, now, "UTC", 7)).toBeNull();
});

test("upcoming to-dos and bot scheduled runs pin prepare_now first, then sort all remaining items chronologically by targetAt", () => {
  const rows = [
    { key: "sched", reason: "scheduled_soon", targetAt: "2026-11-26T09:00:00Z", urgency: "high" },
    { key: "follow", reason: "follow_up_soon", targetAt: "2026-11-26T08:00:00Z", urgency: "normal" },
    { key: "due-late", reason: "due_soon", targetAt: "2026-11-29T08:00:00Z", urgency: "high" },
    { key: "due-early-low", reason: "due_soon", targetAt: "2026-11-27T08:00:00Z", urgency: "low" },
    { key: "due-early-high", reason: "due_soon", targetAt: "2026-11-27T08:00:00Z", urgency: "high" },
    { key: "bot-run", reason: "auto_run", targetAt: "2026-11-28T09:00:00Z", urgency: "normal" },
    { key: "bot-run-tie", reason: "auto_run", targetAt: "2026-11-27T08:00:00Z", urgency: "high" },
    { key: "prep-later", reason: "prepare_now", targetAt: "2026-11-25T22:00:00Z", urgency: "high" },
    { key: "prep-earlier", reason: "prepare_now", targetAt: "2026-11-25T20:00:00Z", urgency: "low" },
  ] as const;
  expect([...rows].sort(compareOutcomeTodoUpcoming).map(({ key }) => key)).toEqual([
    "prep-earlier",
    "prep-later",
    "follow",
    "sched",
    "due-early-high",
    "due-early-low",
    "bot-run-tie",
    "bot-run",
    "due-late",
  ]);
});
