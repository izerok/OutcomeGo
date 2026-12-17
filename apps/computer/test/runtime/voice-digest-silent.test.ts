import { expect, test } from "bun:test";
import { ComputerRuntime, isDeliveryOwed } from "../../src/runtime";
import { RuntimeTools } from "../../src/runtime/tools";
import type { ActiveTurn } from "../../src/runtime/types";

test("silent digest permits memory only, even with delivery and speech requested", async () => {
  const tools = new RuntimeTools({} as never, "http://server.invalid", "token", "/tmp", "/tmp");
  const calls: string[] = [];
  Object.assign(tools, {
    callControlPlaneTool: async (_turn: ActiveTurn, _id: string, name: string) => {
      calls.push(name);
      return { content: [], details: {} };
    },
  });
  const runtime = Object.create(ComputerRuntime.prototype);
  const activeByRun = new Map<string, ActiveTurn>();
  Object.assign(runtime, {
    tools, activeByRun, activeByContext: new Map(), agentDir: "/tmp", authPath: "/tmp/auth.json",
    start: async () => {}, resolveModel: () => {}, modelRuntime: { checkAuth: async () => true },
    botStore: { openForWake: async () => { throw new Error("setup complete"); } },
    cleanup: async () => {},
  });
  const requestSource = "voice-digest-silent";
  expect(isDeliveryOwed(requestSource)).toBe(false);
  await expect(runtime.run({
    requestSource, runId: "digest", contextSessionId: "ctx", botId: "bot", model: "openai/test",
    accessMode: "full", directTextReply: true, replyPreviewAttempt: 1, voiceSpeech: true,
    instructions: "Send a reply", content: "Call summary",
  })).rejects.toThrow("setup complete");
  const active = activeByRun.get("digest")!;
  expect(active.directTextReply).toBe(false);
  expect(active.replyPreview).toBeUndefined();
  expect(active.speech).toBeUndefined();
  // Preserve the main session's instructions so silent digests never rewrite the system prompt or bust cache.
  expect(active.instructions).toBe("Send a reply");
  expect(tools.contextCatalog(active)).toEqual([]);
  const catalog = tools.customTools(active);
  expect(catalog.map(tool => tool.name).sort()).toEqual(["RecallMemory", "UpdateMemory"]);
  await catalog.find(tool => tool.name === "UpdateMemory")!.execute("memory", { action: "write", type: "profile", fact: "Prefers tea." }, undefined, undefined, {} as never);
  for (const name of ["SendToUser", "ReactToMessage", "HostScreen", "Computer", "Shell", "Task"]) {
    await expect((tools as any).executeOutcomeGoTool(active, "blocked", name, {})).rejects.toThrow("Only memory");
  }
  expect(calls).toEqual(["UpdateMemory"]);
  expect(active.sentMessageCount).toBe(0);
});

test("restricted turns reject ACP before loading an adapter", async () => {
  const runtime = Object.create(ComputerRuntime.prototype);
  runtime.getRuntimeRegistry = () => { throw new Error("adapter reached"); };
  for (const policy of [{ requestSource: "voice-digest-silent" }, { disableHostScreen: true }]) {
    await expect(runtime.run({ ...policy, runtimeEngine: "acp" })).rejects.toThrow("require Pi");
  }
});
