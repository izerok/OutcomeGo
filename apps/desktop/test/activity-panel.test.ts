import { describe, expect, test } from "bun:test";
import {
  type ActivityStatus,
  type ActivityTaskLike,
  defaultOpIndex,
  elapsedSeconds,
  formatElapsedClock,
  formatElapsedCoarse,
  sortActivityTasks,
  statusPriority,
} from "../src/renderer/lib/activity-panel";

const task = (id: string, status: ActivityStatus, updatedAt: string): ActivityTaskLike => ({
  id,
  status,
  startedAt: updatedAt,
  updatedAt,
});

describe("activity panel ordering", () => {
  test("waiting beats stuck beats running beats done", () => {
    expect(statusPriority("waiting_approval")).toBeLessThan(statusPriority("stuck"));
    expect(statusPriority("failed")).toBeLessThan(statusPriority("running"));
    expect(statusPriority("verifying")).toBeLessThan(statusPriority("done"));
  });

  test("exceptions sort first, newest first inside a band", () => {
    const sorted = sortActivityTasks([
      task("done", "done", "2026-12-15T12:00:00Z"),
      task("run-old", "running", "2026-12-15T10:00:00Z"),
      task("wait", "waiting_approval", "2026-12-15T09:00:00Z"),
      task("stuck", "stuck", "2026-12-15T11:00:00Z"),
      task("run-new", "running", "2026-12-15T11:30:00Z"),
    ]);
    expect(sorted.map((entry) => entry.id)).toEqual([
      "wait",
      "stuck",
      "run-new",
      "run-old",
      "done",
    ]);
  });
});

describe("default op selection", () => {
  const ops = (...statuses: ActivityStatus[]) => statuses.map((status) => ({ status }));

  test("empty log selects nothing instead of crashing", () => {
    expect(defaultOpIndex([])).toBe(-1);
  });

  test("waiting, then failed, then running", () => {
    expect(defaultOpIndex(ops("done", "failed", "waiting_approval"))).toBe(2);
    expect(defaultOpIndex(ops("done", "running", "failed"))).toBe(2);
    expect(defaultOpIndex(ops("done", "queued", "running"))).toBe(2);
  });

  test("falls back to the last non-queued op", () => {
    expect(defaultOpIndex(ops("done", "done", "queued"))).toBe(1);
    expect(defaultOpIndex(ops("queued", "queued"))).toBe(1);
  });
});

describe("elapsed formatting", () => {
  test("clock format pads minutes and seconds", () => {
    expect(formatElapsedClock(0)).toBe("0:00");
    expect(formatElapsedClock(26 * 60 + 4)).toBe("26:04");
    expect(formatElapsedClock(3723)).toBe("1:02:03");
  });

  test("coarse format stays short", () => {
    expect(formatElapsedCoarse(45)).toBe("45s");
    expect(formatElapsedCoarse(40 * 60)).toBe("40m");
    expect(formatElapsedCoarse(2 * 3600 + 5 * 60)).toBe("2h 5m");
    expect(formatElapsedCoarse(3 * 86400)).toBe("3d");
  });

  test("elapsed seconds clamp and reject bad input", () => {
    const now = Date.parse("2026-12-15T12:00:00Z");
    expect(elapsedSeconds("2026-12-15T11:59:00Z", now)).toBe(60);
    expect(elapsedSeconds("2026-12-15T12:01:00Z", now)).toBe(0);
    expect(elapsedSeconds(undefined, now)).toBeNull();
    expect(elapsedSeconds("not-a-date", now)).toBeNull();
  });
});
