import { describe, expect, test } from "bun:test";
import {
  type ActivityStatus,
  type ActivityTaskLike,
  approvalErrorGuidanceKey,
  approvalKindLabelKey,
  approvalTitleParts,
  approveActionLabelKey,
  approvedToastKey,
  defaultOpIndex,
  elapsedSeconds,
  formatElapsedClock,
  formatElapsedCoarse,
  goalStatusLabelKey,
  headlineRest,
  isChatCardActionKind,
  isExternalApprovalKind,
  lastResultLabelKey,
  normalizeActivityStatus,
  opKindLabelKey,
  opListSubtitle,
  panelTemplateLabelKey,
  pendingCountFor,
  resolveWaitingTasks,
  shouldRefreshActivityForTopic,
  sortActivityTasks,
  statusPriority,
  taskStatusLabelKey,
} from "../src/renderer/lib/activity-panel";

const task = (id: string, status: ActivityStatus, updatedAt: string): ActivityTaskLike => ({
  id,
  status,
  startedAt: updatedAt,
  updatedAt,
});

describe("activity panel ordering", () => {
  test("waiting beats failed beats running beats done", () => {
    expect(statusPriority("waiting_approval")).toBeLessThan(statusPriority("failed"));
    expect(statusPriority("failed")).toBeLessThan(statusPriority("running"));
    expect(statusPriority("verifying")).toBeLessThan(statusPriority("done"));
  });

  test("exceptions sort first, newest first inside a band", () => {
    const sorted = sortActivityTasks([
      task("done", "done", "2026-12-15T12:00:00Z"),
      task("run-old", "running", "2026-12-15T10:00:00Z"),
      task("wait", "waiting_approval", "2026-12-15T09:00:00Z"),
      task("failed", "failed", "2026-12-15T11:00:00Z"),
      task("run-new", "running", "2026-12-15T11:30:00Z"),
    ]);
    expect(sorted.map((entry) => entry.id)).toEqual([
      "wait",
      "failed",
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

describe("task status label", () => {
  test("a wait with no approval object is not called an approval", () => {
    expect(taskStatusLabelKey({ status: "waiting_approval" })).toBe("Waiting for you");
    expect(taskStatusLabelKey({ status: "waiting_approval", approvalId: "a" })).toBe(
      "Waiting for your approval"
    );
    expect(taskStatusLabelKey({ status: "running" })).toBe("Running");
  });
});

describe("enum labels never leak raw English", () => {
  test("op kinds, goal statuses and last results map or hide", () => {
    expect(opKindLabelKey("command")).toBe("Command");
    expect(opKindLabelKey("file_change")).toBe("File change");
    expect(opKindLabelKey("something_new")).toBe("Step");
    expect(goalStatusLabelKey("pending_approval")).toBe("Awaiting approval");
    expect(goalStatusLabelKey("human_action_pending")).toBe("Awaiting human action");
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
    // A legacy headline prefix from an older server is stripped, never shown.
    expect(headlineRest("卡住 · CI 排队超时", "失败")).toBe("CI 排队超时");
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
});

describe("legacy status input folds into a real state", () => {
  test("normalize maps unknown and legacy values to the caller fallback", () => {
    expect(normalizeActivityStatus("running", "idle")).toBe("running");
    expect(normalizeActivityStatus("stuck", "running")).toBe("running");
    expect(normalizeActivityStatus("stuck", "waiting_approval")).toBe("waiting_approval");
    expect(normalizeActivityStatus("mystery", "idle")).toBe("idle");
    expect(normalizeActivityStatus(undefined)).toBe("idle");
  });

  test("legacy templates and results show as failed", () => {
    expect(panelTemplateLabelKey("Stuck, needs attention")).toBe("Failed");
    expect(lastResultLabelKey("stuck")).toBe("Failed");
  });
});

describe("live refresh topics", () => {
  test("work-changing events refresh; streaming deltas do not", () => {
    for (const topic of [
      "run_item.started",
      "run_item.completed",
      "run.completed",
      "approval.created",
      "goal.status.changed",
      "routine.updated",
      "channel.message.created",
      "snapshot.required",
    ]) {
      expect(shouldRefreshActivityForTopic(topic)).toBe(true);
    }
    for (const topic of ["message.delta", "memory.changed", "notification.presence.changed"]) {
      expect(shouldRefreshActivityForTopic(topic)).toBe(false);
    }
  });
});

describe("op list subtitle", () => {
  test("kind never repeats the title; tool rows show duration instead", () => {
    expect(
      opListSubtitle({ kind: "agent_message", titleKey: "Send message", durationSeconds: 12 })
    ).toEqual({ kindKey: null, repeatCount: null, durationSeconds: 12 });
    expect(
      opListSubtitle({ kind: "tool", titleKey: "Delegate a task", durationSeconds: 65 })
    ).toEqual({ kindKey: null, repeatCount: null, durationSeconds: 65 });
    expect(
      opListSubtitle({ kind: "approval", titleKey: "Waiting for approval", durationSeconds: 5 })
    ).toEqual({ kindKey: null, repeatCount: null, durationSeconds: 5 });
    expect(
      opListSubtitle({ kind: "file_change", titleKey: "Edit files", durationSeconds: 5 })
    ).toEqual({ kindKey: "File change", repeatCount: null, durationSeconds: null });
  });

  test("merged thinking shows count and span, not a repeated kind", () => {
    expect(
      opListSubtitle({
        kind: "reasoning",
        titleKey: "Thinking",
        repeatCount: 4,
        durationSeconds: 95,
      })
    ).toEqual({ kindKey: null, repeatCount: 4, durationSeconds: 95 });
    expect(
      opListSubtitle({
        kind: "reasoning",
        titleKey: "Thinking",
        repeatCount: 1,
        durationSeconds: 3,
      })
    ).toEqual({ kindKey: null, repeatCount: null, durationSeconds: 3 });
  });
});

describe("header pending entry count", () => {
  test("header pending entry count", () => {
    expect(pendingCountFor({ pendingApprovals: 2, waitingTasks: 3 })).toBe(5);
    expect(pendingCountFor({ pendingApprovals: 0, waitingTasks: 0 })).toBe(0);
    expect(pendingCountFor(undefined)).toBe(0);
  });
});

describe("interactive cards and expanded approval kinds", () => {
  test("imessage_send is treated as an external send; chat cards route to chat", () => {
    expect(isExternalApprovalKind("imessage_send")).toBe(true);
    expect(approveActionLabelKey("imessage_send")).toBe("Approve and send");
    expect(approvedToastKey("imessage_send")).toBe("Approved and sent");
    expect(approvalKindLabelKey("imessage_send")).toBe("External send");

    for (const kind of ["user_question", "secret_request", "user_form", "computer_handoff"]) {
      expect(isChatCardActionKind(kind)).toBe(true);
    }
    expect(isChatCardActionKind("external_draft")).toBe(false);
    expect(isChatCardActionKind("imessage_send")).toBe(false);

    expect(approvalKindLabelKey("outcome_review")).toBe("Goal review");
    expect(approvalKindLabelKey("user_question")).toBe("Needs your choice");
    expect(approvalKindLabelKey("secret_request")).toBe("Secret needed");
    expect(approvalKindLabelKey("user_form")).toBe("Form to fill");
    expect(approvalKindLabelKey("computer_handoff")).toBe("Computer handoff");

    expect(approvalTitleParts("Choose an option · 这份清单要现在删掉吗？")).toEqual({
      key: "Choose an option",
      rest: "这份清单要现在删掉吗？",
    });
    expect(approvalTitleParts("Review text message · 张三")).toEqual({
      key: "Review text message",
      rest: "张三",
    });
    expect(approvalTitleParts("Goal needs your review · Q4 Report")).toEqual({
      key: "Goal needs your review",
      rest: "Q4 Report",
    });
    expect(approvalErrorGuidanceKey({ code: "approval_needs_chat_choice" })).toContain(
      "card in chat"
    );
    expect(approvalErrorGuidanceKey({ code: "approval_needs_chat_action" })).toContain(
      "card in chat"
    );
    expect(approvalErrorGuidanceKey({ code: "approval_needs_review" })).toContain("goal page");
  });
});
