import { describe, expect, test } from "bun:test";
import { buildLiveVoiceSeedContext, type LiveVoiceSeedInput } from "../src/services/live-voice-context";

const user = (text: string) => ({ role: "user" as const, text });
const model = (text: string) => ({ role: "model" as const, text });
const build = (messages: LiveVoiceSeedInput["messages"]) => buildLiveVoiceSeedContext({ persona: "Bot", messages });

describe("live voice seed context", () => {
  test("reserves space for each section and counts separators", () => {
    const result = buildLiveVoiceSeedContext({
      persona: "人".repeat(10_000),
      memorySummary: "忆".repeat(10_000),
      behaviorRules: "规".repeat(10_000),
      messages: [],
    });
    expect(result.systemInstruction.split("\n")).toEqual([
      "人".repeat(1199) + "…", "忆".repeat(1497) + "…", "规".repeat(799) + "…",
    ]);
    expect(result.stats.systemChars).toBe(3500);
    expect(result.systemInstruction.length).toBe(3500);
  });

  test("empty history never prompts a reply and default rules survive an oversized persona", () => {
    const result = buildLiveVoiceSeedContext({ persona: "x".repeat(10_000), messages: [user("   ")] });
    expect(result.systemInstruction).toContain("dispatch_background_task");
    expect(result.systemInstruction).toContain("AX");
    expect(result.turns).toEqual([]);
    expect(result.turnComplete).toBe(false);
    expect(result.stats).toEqual({
      systemChars: result.systemInstruction.length, historyChars: 0, includedMessages: 0, truncatedMessages: 0,
    });
  });

  test("takes the newest 20 messages before merging adjacent speakers in order", () => {
    const messages = Array.from({ length: 100 }, (_, i) => user(String(i)));
    const result = build([...messages, model("one"), model("two"), user("three")]);
    expect(result.turns).toEqual([
      { role: "user", parts: messages.slice(-17).map(({ text }) => ({ text })) },
      { role: "model", parts: [{ text: "one" }, { text: "two" }] },
      { role: "user", parts: [{ text: "three" }] },
    ]);
    expect(result.stats.includedMessages).toBe(20);
    expect(result.stats.truncatedMessages).toBe(83);
    expect(result.stats.historyChars).toBe(45);
    expect(result.turnComplete).toBe(false);
  });

  test("retains exactly 4500 characters and stops at the first message that would overflow", () => {
    const recent = Array.from({ length: 7 }, () => user("字".repeat(600)));
    const exact = build([user("old"), model("a".repeat(300)), ...recent]);
    expect(exact.stats.historyChars).toBe(4500);
    expect(exact.stats.includedMessages).toBe(8);
    expect(exact.turns.flatMap(turn => turn.parts).map(p => p.text).join("").length).toBe(4500);
    const overflow = build([user("old"), model("a".repeat(301)), ...recent]);
    expect(overflow.stats.historyChars).toBe(4200);
    expect(overflow.stats.truncatedMessages).toBe(2);
    expect(overflow.turns).toEqual([{ role: "user", parts: recent.map(({ text }) => ({ text })) }]);
  });

  test("keeps 600 characters intact and clips longer text at both ends without broken emoji", () => {
    const first = "a".repeat(400);
    const last = "b".repeat(180);
    const exact = first + "-".repeat(20) + last;
    const result = build([user(exact), user(first + "-".repeat(21) + last)]);
    expect(result.turns[0]?.parts).toEqual([{ text: exact }, { text: first + "…" + last }]);
    expect(result.stats.truncatedMessages).toBe(1);
    expect(result.stats.historyChars).toBe(1181);
    const emoji = "a".repeat(399) + "😀" + "-".repeat(99) + "😀" + "b".repeat(179);
    expect(build([user(emoji)]).turns[0]?.parts[0]?.text).toBe("a".repeat(399) + "…" + "b".repeat(179));
  });

  test("omits a 10000-character code block before clipping and preserves short code", () => {
    const code = (n: number) => "```ts\n" + "x".repeat(n) + "\n```";
    const result = build([user("start " + code(10_000) + " end"), user(code(120)), user(code(121))]);
    expect(result.turns[0]?.parts).toEqual([
      { text: "start [代码片段已省略] end" }, { text: code(120) }, { text: "[代码片段已省略]" },
    ]);
  });

  test("removes inline data URLs and raw image payloads before applying the text budget", () => {
    const data = "A".repeat(20_000);
    const result = build([user("before data:image/png;base64," + data + " after"),
      model("data:application/pdf;base64," + data), user("iVBORw0KGgo" + data)]);
    expect(result.turns.flatMap(turn => turn.parts)).toEqual([
      { text: "before [图片] after" }, { text: "[文件]" }, { text: "[图片]" },
    ]);
  });

  test("strips raw and fenced tool JSON while retaining ordinary JSON", () => {
    const tool = { type: "tool_result", content: { value: "secret" } };
    const raw = JSON.stringify(tool);
    const result = build([user("before"), model(JSON.stringify(tool, null, 2)),
      user("after\n```json\n" + raw + "\n```"), user(raw + '\n{"theme":"dark"}')]);
    expect(result.turns).toEqual([
      { role: "user", parts: [{ text: "before" }, { text: "after" }, { text: '{"theme":"dark"}' }] },
    ]);
  });

  test("includes capabilitiesSummary within the 3500-char budget and preserves default rules with caller and zh preference", () => {
    const result = buildLiveVoiceSeedContext({
      persona: "助手".repeat(800),
      userName: "Jackson",
      language: "zh-CN",
      memorySummary: "记".repeat(2000),
      capabilitiesSummary: "Background agent has Gmail, Slack, GitHub and Skills: deploy.",
      messages: [],
    });
    expect(result.systemInstruction.length).toBeLessThanOrEqual(3500);
    expect(result.systemInstruction).toContain("Gmail, Slack, GitHub");
    expect(result.systemInstruction).toContain("dispatch_background_task");
    expect(result.systemInstruction).toContain("Never confirm high-risk prompts");
    expect(result.systemInstruction).toContain("Simplified Chinese");
  });
});
