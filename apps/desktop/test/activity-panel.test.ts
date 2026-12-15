import { describe, expect, test } from "bun:test";
import {
  approvalErrorGuidanceKey,
  approvalLandingTab,
  approveActionLabelKey,
  approvedToastKey,
  type ActivityStatus,
  type ActivityTaskLike,
  defaultOpIndex,
  elapsedSeconds,
  formatElapsedClock,
  formatElapsedCoarse,
  goalStatusLabelKey,
  headlineRest,
  lastResultLabelKey,
  opKindLabelKey,
  resolveWaitingTasks,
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

describe("approval kind copy", () => {
  test("only an external send may say send", () => {
    expect(approveActionLabelKey("external_send")).toBe("Approve and send");
    expect(approvedToastKey("external_message")).toBe("Approved and sent");
    expect(approveActionLabelKey("credential_read")).toBe("Approve reading");
    expect(approveActionLabelKey("network_policy")).toBe("Approve rules");
    expect(approveActionLabelKey("outcome_approval")).toBe("Approve goal");
    expect(approvedToastKey("credential_read")).toBe("Approved reading");
    expect(approvedToastKey("network_policy")).toBe("Approved rules");
    expect(approvedToastKey("outcome_approval")).toBe("Approved goal");
    expect(approveActionLabelKey("human_action")).toBe("Approve");
    expect(approveActionLabelKey(undefined)).toBe("Approve");
    expect(approvedToastKey("")).toBe("Approved");
  });

  test("409 codes map to guidance, with or without the approval_ prefix", () => {
    expect(approvalErrorGuidanceKey({ code: "approval_needs_selection" })).toContain(
      "approval card in chat"
    );
    expect(approvalErrorGuidanceKey({ code: "needs_verification" })).toContain("exact rules");
    expect(approvalErrorGuidanceKey({ code: "approval_reject_unsupported" })).toContain(
      "goal page"
    );
    expect(approvalErrorGuidanceKey({ code: "approval_expired" })).toContain("expired");
    expect(approvalErrorGuidanceKey({ code: "request_failed" })).toBeNull();
    expect(approvalErrorGuidanceKey(new Error("boom"))).toBeNull();
    expect(approvalErrorGuidanceKey(null)).toBeNull();
  });
});

describe("enum labels never leak raw English", () => {
  test("op kinds, goal statuses and last results map or hide", () => {
    expect(opKindLabelKey("command")).toBe("Command");
    expect(opKindLabelKey("file_change")).toBe("File change");
    expect(opKindLabelKey("something_new")).toBe("Step");
    expect(goalStatusLabelKey("pending_approval")).toBe("Waiting for your approval");
    expect(goalStatusLabelKey("human_action_pending")).toBe("Waiting for your action");
    expect(goalStatusLabelKey("mystery")).toBeNull();
    expect(goalStatusLabelKey(undefined)).toBeNull();
    expect(lastResultLabelKey("done")).toBe("Done");
    expect(lastResultLabelKey("completed")).toBe("Done");
    expect(lastResultLabelKey("failed")).toBe("Failed");
    expect(lastResultLabelKey("skipped")).toBe("Skipped");
    expect(lastResultLabelKey("上次成功")).toBeNull();
  });
});

describe("headline de-duplication", () => {
  test("the server status word is not repeated after the client label", () => {
    expect(headlineRest("等你批准 · 2 项待批", "等你批准")).toBe("2 项待批");
    expect(headlineRest("卡住 · CI 排队超时", "卡住")).toBe("CI 排队超时");
    expect(headlineRest("运行中 · 3 个任务", "运行中")).toBe("3 个任务");
    expect(headlineRest("Running · syncing", "Running")).toBe("syncing");
    expect(headlineRest("发送邮件给客户", "等你批准")).toBe("发送邮件给客户");
    expect(headlineRest("排队中", "排队中")).toBe("");
    expect(headlineRest("", "空闲")).toBe("");
  });
});

describe("waiting tasks without an approval object", () => {
  test("explicit server count wins", () => {
    expect(
      resolveWaitingTasks({
        explicit: 2,
        pendingApprovals: 1,
        approvalCount: 1,
        waitingTaskCount: 0,
      })
    ).toBe(2);
    expect(resolveWaitingTasks({ explicit: 0, waitingTaskCount: 3 })).toBe(0);
  });

  test("older payloads fall back to the count gap and the task list", () => {
    // Old server: pendingApprovals folds waiting tasks in (3 = 1 object + 2 waiting).
    expect(
      resolveWaitingTasks({ pendingApprovals: 3, approvalCount: 1, waitingTaskCount: 2 })
    ).toBe(2);
    // New counts without the field: the gap is zero, the list still shows them.
    expect(
      resolveWaitingTasks({ pendingApprovals: 1, approvalCount: 1, waitingTaskCount: 2 })
    ).toBe(2);
    expect(resolveWaitingTasks({})).toBe(0);
  });

  test("landing never opens an empty approvals queue", () => {
    expect(approvalLandingTab(1)).toBe("approvals");
    expect(approvalLandingTab(0)).toBe("activity");
  });
});
