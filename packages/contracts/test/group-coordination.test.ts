import { describe, expect, test } from "bun:test";
import {
  decodeGroupCoordinationInput,
  GROUP_COORDINATION_TOOL_DESCRIPTIONS_EN,
  GROUP_COORDINATION_TOOL_DESCRIPTIONS_ZH,
  GROUP_COORDINATION_TOOL_NAMES,
  GROUP_COORDINATION_TOOLS,
  GROUP_COORDINATOR_TOOL_NAMES,
  isGroupCoordinationTool,
  isGroupCoordinatorTool,
  visibleGroupCoordinationToolNames,
} from "../src/group-coordination";
import { requiresGroupTaskClaim } from "../src/group-tasks";
import { firstPartyNamespaceDescription } from "../src/tool-contracts";

describe("group coordination tools (specs/020)", () => {
  test("the five tools are registered with bilingual descriptions and object schemas", () => {
    expect(GROUP_COORDINATION_TOOL_NAMES).toEqual([
      "DelegateGroupWork",
      "ReportGroupWork",
      "SetGroupGoal",
      "ReviewGroupStage",
      "UpdateGroupMemory",
    ]);
    expect(GROUP_COORDINATION_TOOLS.map((tool) => tool.name)).toEqual(
      GROUP_COORDINATION_TOOL_NAMES
    );
    for (const tool of GROUP_COORDINATION_TOOLS) {
      expect(tool.description).toContain(GROUP_COORDINATION_TOOL_DESCRIPTIONS_EN[tool.name]);
      expect(tool.description).toContain(GROUP_COORDINATION_TOOL_DESCRIPTIONS_ZH[tool.name]);
      expect(tool.inputSchema).toMatchObject({ type: "object" });
      expect(isGroupCoordinationTool(tool.name)).toBe(true);
    }
    expect(isGroupCoordinationTool("ListGroupTasks")).toBe(false);
    expect(isGroupCoordinationTool("Shell")).toBe(false);
  });

  test("only ReportGroupWork is a member tool; the other four are coordinator-only", () => {
    expect(GROUP_COORDINATOR_TOOL_NAMES).toEqual([
      "DelegateGroupWork",
      "SetGroupGoal",
      "ReviewGroupStage",
      "UpdateGroupMemory",
    ]);
    expect(isGroupCoordinatorTool("ReportGroupWork")).toBe(false);
    expect(
      visibleGroupCoordinationToolNames({
        groupCoordinationEnabled: true,
        isGroupCoordinator: true,
      })
    ).toEqual(GROUP_COORDINATION_TOOL_NAMES);
    expect(
      visibleGroupCoordinationToolNames({
        groupCoordinationEnabled: true,
        isGroupCoordinator: false,
      })
    ).toEqual(["ReportGroupWork"]);
    expect(
      visibleGroupCoordinationToolNames({
        groupCoordinationEnabled: false,
        isGroupCoordinator: true,
      })
    ).toEqual([]);
    expect(
      visibleGroupCoordinationToolNames({
        groupCoordinationEnabled: false,
        isGroupCoordinator: false,
      })
    ).toEqual([]);
  });

  test("coordination tools never require a prior group task claim", () => {
    for (const name of GROUP_COORDINATION_TOOL_NAMES)
      expect(requiresGroupTaskClaim(name, {}, "room")).toBe(false);
    expect(requiresGroupTaskClaim("Shell", { command: "pwd" }, "room")).toBe(true);
  });

  test("first-party hints cover all five tools", () => {
    const description = firstPartyNamespaceDescription([...GROUP_COORDINATION_TOOL_NAMES]);
    for (const name of GROUP_COORDINATION_TOOL_NAMES) expect(description).toContain(`- ${name}:`);
  });
});

describe("decodeGroupCoordinationInput", () => {
  test("DelegateGroupWork takes bot_id assignments and refuses names-shaped or empty input", () => {
    expect(
      decodeGroupCoordinationInput("DelegateGroupWork", {
        title: "Launch",
        description: "Ship it",
        assignments: [
          { bot_id: "bot-a", title: "Research" },
          { bot_id: "bot-b", title: "Build", description: "In the repo" },
        ],
      })
    ).toEqual({
      title: "Launch",
      description: "Ship it",
      assignments: [
        { bot_id: "bot-a", title: "Research" },
        { bot_id: "bot-b", title: "Build", description: "In the repo" },
      ],
    });
    // botId (camelCase) is not the tool spelling, and excess properties are refused.
    expect(() =>
      decodeGroupCoordinationInput("DelegateGroupWork", {
        title: "Launch",
        assignments: [{ botId: "bot-a", title: "Research" }],
      })
    ).toThrow();
    expect(() =>
      decodeGroupCoordinationInput("DelegateGroupWork", { title: "Launch", assignments: [] })
    ).toThrow();
    expect(() =>
      decodeGroupCoordinationInput("DelegateGroupWork", {
        assignments: [{ bot_id: "b", title: "T" }],
      })
    ).toThrow();
  });

  test("ReportGroupWork enforces evidence for done and a note for blocked", () => {
    expect(
      decodeGroupCoordinationInput("ReportGroupWork", {
        task: 3,
        status: "done",
        evidence: "tests green",
      })
    ).toEqual({ task: 3, status: "done", evidence: "tests green" });
    expect(
      decodeGroupCoordinationInput("ReportGroupWork", {
        task: 3,
        status: "blocked",
        note: "waiting on keys",
      })
    ).toEqual({ task: 3, status: "blocked", note: "waiting on keys" });
    expect(() =>
      decodeGroupCoordinationInput("ReportGroupWork", { task: 3, status: "done" })
    ).toThrow();
    expect(() =>
      decodeGroupCoordinationInput("ReportGroupWork", { task: 3, status: "blocked", note: "  " })
    ).toThrow();
    expect(() =>
      decodeGroupCoordinationInput("ReportGroupWork", { task: 0, status: "done", evidence: "x" })
    ).toThrow();
    expect(() =>
      decodeGroupCoordinationInput("ReportGroupWork", { task: 3, status: "cancelled", note: "x" })
    ).toThrow();
  });

  test("SetGroupGoal requires title and criteria; stages are plain titles", () => {
    expect(
      decodeGroupCoordinationInput("SetGroupGoal", {
        title: "Launch",
        criteria: "green CI",
        stages: ["Build", "Verify"],
      })
    ).toEqual({ title: "Launch", criteria: "green CI", stages: ["Build", "Verify"] });
    expect(
      decodeGroupCoordinationInput("SetGroupGoal", { title: "Launch", criteria: "green" })
    ).toEqual({
      title: "Launch",
      criteria: "green",
    });
    expect(() => decodeGroupCoordinationInput("SetGroupGoal", { title: "Launch" })).toThrow();
    expect(() =>
      decodeGroupCoordinationInput("SetGroupGoal", {
        title: "Launch",
        criteria: "green",
        stages: [{ title: "Build" }],
      })
    ).toThrow();
  });

  test("ReviewGroupStage is 1-based and enforces evidence/reason by verdict", () => {
    expect(
      decodeGroupCoordinationInput("ReviewGroupStage", {
        stage: 1,
        verdict: "pass",
        evidence: "checked",
      })
    ).toEqual({ stage: 1, verdict: "pass", evidence: "checked" });
    expect(
      decodeGroupCoordinationInput("ReviewGroupStage", {
        stage: 2,
        verdict: "rework",
        reason: "missing tests",
      })
    ).toEqual({ stage: 2, verdict: "rework", reason: "missing tests" });
    expect(() =>
      decodeGroupCoordinationInput("ReviewGroupStage", { stage: 1, verdict: "pass" })
    ).toThrow();
    expect(() =>
      decodeGroupCoordinationInput("ReviewGroupStage", { stage: 1, verdict: "rework" })
    ).toThrow();
    expect(() =>
      decodeGroupCoordinationInput("ReviewGroupStage", { stage: 0, verdict: "pass", evidence: "x" })
    ).toThrow();
  });

  test("UpdateGroupMemory takes the whole content, empty clears", () => {
    expect(decodeGroupCoordinationInput("UpdateGroupMemory", { content: "fact" })).toEqual({
      content: "fact",
    });
    expect(decodeGroupCoordinationInput("UpdateGroupMemory", { content: "" })).toEqual({
      content: "",
    });
    expect(() => decodeGroupCoordinationInput("UpdateGroupMemory", {})).toThrow();
    expect(() =>
      decodeGroupCoordinationInput("UpdateGroupMemory", { content: "x".repeat(8_001) })
    ).toThrow();
  });
});
