import { describe, expect, test } from "bun:test";
import { ApiError, type DynamicToolCallRequest } from "@outcomego/contracts";
import type { ToolContext } from "@outcomego/messaging";
import { Effect } from "effect";
import {
  assertGroupCoordinationAccess,
  GroupCoordinationTools,
} from "../src/services/group-coordination-tools";
import { InternalToolService } from "../src/services/internal-tool-service";

const context: ToolContext = {
  runId: "run-1",
  botId: "chief",
  conversationId: "room",
  channelId: "room",
  deliveryId: "delivery-1",
  origin: "group",
  callId: "call-9",
  replyToMessageId: null,
  isFork: false,
};

const request = (tool: string, args: unknown): DynamicToolCallRequest =>
  ({
    runId: "run-1",
    botId: "chief",
    conversationId: "room",
    channelId: "room",
    deliveryId: "delivery-1",
    tool,
    arguments: args,
    callId: "call-9",
  }) as DynamicToolCallRequest;

const taskView = (number: number) => ({
  id: `task-${number}`,
  channelId: "room",
  number,
  parentNumber: number === 1 ? null : 1,
  title: `Task ${number}`,
  description: "",
  status: "in_progress",
  note: null,
  evidence: null,
  revision: 1,
  creator: { id: "chief", name: "Chief" },
  assignee: { id: "member", name: "Member" },
  createdAt: "2026-12-15T00:00:00.000Z",
  updatedAt: "2026-12-15T00:00:00.000Z",
  completedAt: null,
});

const goalView = (status = "active", stageStatus = "pending") => ({
  id: "goal-1",
  channelId: "room",
  title: "Launch",
  criteria: "green CI",
  status,
  stages: [{ title: "Build", status: stageStatus, evidence: null, reworkReason: null }],
  revision: 1,
  createdAt: "2026-12-15T00:00:00.000Z",
  updatedAt: "2026-12-15T00:00:00.000Z",
});

function fakeService() {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const record =
    (method: string, result: unknown) =>
    async (...args: unknown[]) => {
      calls.push({ method, args });
      return result;
    };
  const service = {
    delegate: record("delegate", {
      parent: taskView(1),
      subtasks: [taskView(2), taskView(3)],
      roundIds: ["round-2", "round-3"],
      created: true,
    }),
    report: record("report", {
      task: { ...taskView(2), status: "done" },
      summaryWoken: true,
    }),
    setGoal: record("setGoal", goalView()),
    reviewStage: record("reviewStage", goalView("complete", "passed")),
    updateMemory: record("updateMemory", { memory: "fact" }),
  };
  return { calls, tools: new GroupCoordinationTools(service as never) };
}

describe("GroupCoordinationTools adapter (specs/021)", () => {
  test("DelegateGroupWork maps bot_id to botId and derives the idempotency key from root + call", async () => {
    const { calls, tools } = fakeService();
    const result = (await tools.execute(
      request("DelegateGroupWork", {
        title: "Launch",
        assignments: [
          { bot_id: "member", title: "Research" },
          { bot_id: "other", title: "Build", description: "In the repo" },
        ],
      }),
      context,
      { requestId: "root-message" }
    )) as { created: boolean; nextStep: string };
    expect(calls).toEqual([
      {
        method: "delegate",
        args: [
          "room",
          "chief",
          {
            title: "Launch",
            description: undefined,
            assignments: [
              { botId: "member", title: "Research", description: undefined },
              { botId: "other", title: "Build", description: "In the repo" },
            ],
            clientRequestId: "group-delegate:root-message:call-9",
          },
        ],
      },
    ]);
    expect(result.created).toBe(true);
    expect(result.nextStep).toContain("#1");
    expect(result.nextStep).toContain("do not poll");
  });

  test("Report/SetGoal/Review/UpdateMemory map onto the service API unchanged in shape", async () => {
    const { calls, tools } = fakeService();
    const reported = (await tools.execute(
      request("ReportGroupWork", { task: 2, status: "done", evidence: "tests green" }),
      { ...context, botId: "member" }
    )) as { summaryWoken: boolean; nextStep: string };
    expect(reported.summaryWoken).toBe(true);
    expect(reported.nextStep).toContain("coordinator is being woken");

    await tools.execute(
      request("SetGroupGoal", { title: "Launch", criteria: "green CI", stages: ["Build"] }),
      context
    );
    const reviewed = (await tools.execute(
      request("ReviewGroupStage", { stage: 1, verdict: "pass", evidence: "checked" }),
      context
    )) as { nextStep: string };
    expect(reviewed.nextStep).toContain("goal is complete");
    await tools.execute(request("UpdateGroupMemory", { content: "fact" }), context);

    expect(calls.map((call) => [call.method, ...call.args])).toEqual([
      ["report", "room", "member", { task: 2, status: "done", evidence: "tests green" }],
      ["setGoal", "room", "chief", { title: "Launch", criteria: "green CI", stages: ["Build"] }],
      [
        "reviewStage",
        "room",
        "chief",
        { stage: 1, verdict: "pass", evidence: "checked", reason: undefined },
      ],
      ["updateMemory", "room", "chief", "fact"],
    ]);
  });

  test("invalid arguments and unknown tools are refused before the service", async () => {
    const { calls, tools } = fakeService();
    await expect(
      tools.execute(request("ReviewGroupStage", { stage: 1, verdict: "pass" }), context)
    ).rejects.toMatchObject({ status: 400, code: "invalid_request" });
    await expect(
      tools.execute(request("DelegateGroupWork", { title: "x", assignments: [] }), context)
    ).rejects.toBeInstanceOf(ApiError);
    await expect(tools.execute(request("NopeGroupWork", {}), context)).rejects.toMatchObject({
      code: "invalid_request",
    });
    expect(calls).toEqual([]);
  });
});

describe("assertGroupCoordinationAccess", () => {
  const base = {
    groupRun: true,
    channelKind: "group",
    groupMode: "coordinated",
    coordinatorBotId: "chief",
    botId: "chief",
  };

  test("the coordinator may use every tool and a member may report", () => {
    for (const tool of [
      "DelegateGroupWork",
      "ReportGroupWork",
      "SetGroupGoal",
      "ReviewGroupStage",
      "UpdateGroupMemory",
    ] as const)
      expect(() => assertGroupCoordinationAccess(tool, base)).not.toThrow();
    expect(() =>
      assertGroupCoordinationAccess("ReportGroupWork", { ...base, botId: "member" })
    ).not.toThrow();
  });

  test("coordinator tools refuse an ordinary member with a clear reason", () => {
    for (const tool of [
      "DelegateGroupWork",
      "SetGroupGoal",
      "ReviewGroupStage",
      "UpdateGroupMemory",
    ] as const) {
      try {
        assertGroupCoordinationAccess(tool, { ...base, botId: "member" });
        throw new Error("expected refusal");
      } catch (error) {
        expect(error).toMatchObject({ status: 403, code: "group_coordinator_required" });
        expect((error as Error).message).toContain(tool);
        expect((error as Error).message).toContain("ReportGroupWork");
      }
    }
  });

  test("relay groups, non-group runs and subagent/background runs are refused", () => {
    expect(() =>
      assertGroupCoordinationAccess("ReportGroupWork", { ...base, groupMode: "relay" })
    ).toThrow(expect.objectContaining({ status: 409, code: "group_not_coordinated" }));
    for (const access of [
      { ...base, groupRun: false },
      { ...base, channelKind: "bot_dm" },
      { ...base, channelKind: undefined, groupMode: undefined, coordinatorBotId: undefined },
    ])
      expect(() => assertGroupCoordinationAccess("DelegateGroupWork", access)).toThrow(
        expect.objectContaining({ status: 403, code: "group_coordination_unavailable" })
      );
  });
});

describe("InternalToolService coordination dispatch", () => {
  const fixture = (
    options: {
      botId?: string;
      groupMode?: string;
      coordinatorBotId?: string | null;
      child?: boolean;
      origin?: string;
    } = {}
  ) => {
    const dispatched: Array<{ tool: string; scope: unknown }> = [];
    const botId = options.botId ?? "chief";
    const service = new InternalToolService(
      {
        run: {
          findUnique: async () => ({
            id: "run-1",
            botId,
            conversationId: "room",
            channelId: "room",
            deliveryId: "delivery-1",
            status: "running",
            origin: options.origin ?? "group",
            inboxEvents: [],
            channel: {
              kind: "group",
              groupMode: options.groupMode ?? "coordinated",
              coordinatorBotId:
                options.coordinatorBotId === undefined ? "chief" : options.coordinatorBotId,
            },
            delivery: { round: { rootMessageId: "root-message" } },
          }),
        },
        subagent: {
          findUnique: async () =>
            options.child
              ? {
                  id: "child",
                  parentBotId: "chief",
                  parentRunId: "run-0",
                  subagentType: "executor",
                }
              : null,
        },
      } as never,
      {} as never,
      {} as never,
      async () => {},
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        execute: async (req: DynamicToolCallRequest, _context: ToolContext, scope: unknown) => {
          dispatched.push({ tool: req.tool, scope });
          return { ok: req.tool };
        },
      }
    );
    const call = (tool: string, args: unknown = {}) =>
      Effect.runPromise(
        service.execute({
          runId: "run-1",
          botId,
          conversationId: "room",
          channelId: "room",
          deliveryId: "delivery-1",
          tool,
          arguments: args,
          callId: "call-9",
        } as DynamicToolCallRequest)
      );
    return { call, dispatched };
  };

  test("a coordinator delegation dispatches with the root message as request id, no claim needed", async () => {
    const { call, dispatched } = fixture();
    await expect(
      call("DelegateGroupWork", {
        title: "Launch",
        assignments: [{ bot_id: "member", title: "Research" }],
      })
    ).resolves.toEqual({ ok: "DelegateGroupWork" });
    expect(dispatched).toEqual([
      { tool: "DelegateGroupWork", scope: { requestId: "root-message" } },
    ]);
  });

  test("a member may report but not delegate; relay and subagent runs are refused", async () => {
    const member = fixture({ botId: "member" });
    await expect(
      member.call("ReportGroupWork", { task: 2, status: "done", evidence: "green" })
    ).resolves.toEqual({ ok: "ReportGroupWork" });
    await expect(
      member.call("DelegateGroupWork", {
        title: "x",
        assignments: [{ bot_id: "chief", title: "y" }],
      })
    ).rejects.toThrow("Only this group's coordinator");
    expect(member.dispatched.map((entry) => entry.tool)).toEqual(["ReportGroupWork"]);

    const relay = fixture({ groupMode: "relay" });
    await expect(
      relay.call("ReportGroupWork", { task: 2, status: "done", evidence: "green" })
    ).rejects.toThrow("relay group");
    expect(relay.dispatched).toEqual([]);

    const child = fixture({ child: true });
    await expect(
      child.call("ReportGroupWork", { task: 2, status: "done", evidence: "green" })
    ).rejects.toThrow("subagents and background runs");
    expect(child.dispatched).toEqual([]);
  });
});
