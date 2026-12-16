import { expect, test } from "bun:test";
import { ComputerTurnRequest } from "@outcomego/contracts";
import { GROUP_COORDINATION_TOOL_NAMES } from "@outcomego/contracts/group-coordination";
import { Schema } from "effect";
import { ComputerRuntime } from "../../src/runtime";

const tools = () =>
  (
    new ComputerRuntime() as unknown as {
      tools: {
        dynamicCatalog(active: unknown): Array<{ name: string; tools: Array<{ name: string }> }>;
      };
    }
  ).tools;

const coordinationTools = (turn: Record<string, unknown>) =>
  tools()
    .dynamicCatalog({
      runtimeProfile: "agent",
      subagentType: null,
      pluginNamespaces: [],
      requestSource: "turn",
      ...turn,
    })
    .flatMap((namespace) => namespace.tools.map((tool) => tool.name))
    .filter((name) => (GROUP_COORDINATION_TOOL_NAMES as readonly string[]).includes(name));

test("the coordinator's coordinated-group turn gets all five tools", () => {
  expect(coordinationTools({ groupCoordinationEnabled: true, isGroupCoordinator: true })).toEqual(
    GROUP_COORDINATION_TOOL_NAMES
  );
});

test("an ordinary member gets only ReportGroupWork", () => {
  expect(coordinationTools({ groupCoordinationEnabled: true, isGroupCoordinator: false })).toEqual([
    "ReportGroupWork",
  ]);
  expect(coordinationTools({ groupCoordinationEnabled: true })).toEqual(["ReportGroupWork"]);
});

test("relay groups, direct chats and a stray coordinator flag get none", () => {
  expect(coordinationTools({})).toEqual([]);
  expect(coordinationTools({ groupCoordinationEnabled: false, isGroupCoordinator: true })).toEqual(
    []
  );
});

test("workers, routines, goal threads and read-only runs never get coordination tools", () => {
  for (const overrides of [
    { runtimeProfile: "subagent", subagentType: "executor" },
    { requestSource: "automation" },
    { requestSource: "automation", goalThread: { threadId: "t", outcomeId: "o", purpose: "plan" } },
    { goalThread: { threadId: "t", outcomeId: "o", purpose: "plan" } },
    { accessMode: "readonly_strict" },
    { accessMode: "research_readonly" },
  ]) {
    expect(
      coordinationTools({ groupCoordinationEnabled: true, isGroupCoordinator: true, ...overrides })
    ).toEqual([]);
  }
});

test("the turn contract carries the optional coordination markers", () => {
  const request = {
    runId: "run",
    botId: "bot",
    contextSessionId: "session",
    conversationId: "conversation",
    sessionPath: null,
    content: "fixture",
    clientMessageId: "message",
    cwd: "/workspace",
    instructions: "fixture",
    channelId: "channel",
    deliveryId: null,
    model: "fixture",
    reasoning: "high",
    accessMode: "full",
  };
  const decode = Schema.decodeUnknownSync(ComputerTurnRequest);
  expect(decode(request)).not.toHaveProperty("groupCoordinationEnabled");
  expect(decode(request)).not.toHaveProperty("isGroupCoordinator");
  const marked = decode({ ...request, groupCoordinationEnabled: true, isGroupCoordinator: true });
  expect(marked.groupCoordinationEnabled).toBe(true);
  expect(marked.isGroupCoordinator).toBe(true);
});
