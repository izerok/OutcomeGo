import { expect, test } from "bun:test";
import type { ComputerTurnRequest } from "@outcomego/contracts";
import { enforceVoiceTurnPolicy, inheritsScreenRestriction, runtimeRequestSourceForOrigin } from "../src/worker";

test("Worker serializes a silent event with no delivery, audio or plugin capabilities", () => {
  const request = {
    requestSource: runtimeRequestSourceForOrigin("event", "voice-digest-silent"),
    runtimeEngine: "pi", voiceSpeech: true, voiceNarration: {}, imageGeneration: {},
    directTextReply: true, replyPreviewAttempt: 1, dynamicNamespaces: [{}], pluginRuntimePackages: [{}],
  } as unknown as ComputerTurnRequest;
  const wire: ComputerTurnRequest = JSON.parse(JSON.stringify(enforceVoiceTurnPolicy(request)));
  expect(wire.requestSource).toBe("voice-digest-silent");
  expect(wire.disableHostScreen).toBe(true);
  expect(wire.dynamicNamespaces).toEqual([]);
  for (const key of ["directTextReply", "replyPreviewAttempt", "voiceSpeech", "voiceNarration", "pluginRuntimePackages", "imageGeneration"])
    expect(key in wire).toBe(false);
  expect(() => enforceVoiceTurnPolicy({ ...request, runtimeEngine: "acp" })).toThrow("require Pi");
  expect(runtimeRequestSourceForOrigin("user", "voice-digest-silent")).toBe("turn");
});

test("child, retry and revival claims inherit a durable voice restriction", async () => {
  const tx = { inboxEvent: { findFirst: async ({ where }: any) => where.runId.in.includes("voice") } } as never;
  for (const payload of [{ taskContextRunId: "voice" }, { interruptedRunId: "voice" }, { disableHostScreen: true }])
    expect(await inheritsScreenRestriction(tx, [{ type: "revival", payload }])).toBe(true);
  expect(await inheritsScreenRestriction(tx, [], "voice")).toBe(true);
  expect(await inheritsScreenRestriction(tx, [], "ordinary")).toBe(false);
  const shell = (id: string) => ({ type: "shell.completed", payload: { clientId: "shell-completion:bot:" + id } });
  expect(await inheritsScreenRestriction(tx, [shell("voice_" + crypto.randomUUID() + "_42")])).toBe(true);
  expect(await inheritsScreenRestriction(tx, [shell("42")])).toBe(false);
});
