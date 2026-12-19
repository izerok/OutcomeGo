import { describe, expect, test } from "bun:test";
import { CascadedStreamParser } from "../src/services/voice-providers/cascaded-stream-parser";
import type { LiveToolCall } from "../src/services/realtime-voice-brain";

describe("CascadedStreamParser", () => {
  test("flushes spoken sentences immediately and dispatches ACT lines before stream finishes", () => {
    const timeline: Array<{ kind: "speak" | "act" | "done"; value: unknown }> = [];
    const parser = new CascadedStreamParser(
      {
        onSpeak: (text) => timeline.push({ kind: "speak", value: text }),
        onAction: (call) => timeline.push({ kind: "act", value: { name: call.name, args: call.args } }),
        onDone: () => timeline.push({ kind: "done", value: true }),
      },
      new Set(["host_screen", "enable_screen_control", "dispatch_background_task"])
    );

    parser.push("SAY: 好的，我先打开设置。");
    // Sentence punctuation triggers immediate speech before newline arrives.
    expect(timeline).toEqual([{ kind: "speak", value: "好的，我先打开设置。" }]);

    parser.push("马上点击保存。\n");
    expect(timeline).toHaveLength(2);
    expect(timeline[1]).toEqual({ kind: "speak", value: "马上点击保存。" });

    parser.push('ACT: {"action":"click","controlIdx":4,"controlVersion":2}\n');
    // Action fires immediately while subsequent lines have not yet streamed.
    expect(timeline).toHaveLength(3);
    expect(timeline[2]).toEqual({
      kind: "act",
      value: { name: "host_screen", args: { action: "click", controlIdx: 4, controlVersion: 2 } },
    });

    parser.push('ACT: {"tool":"dispatch_background_task","goal":"Summarize logs"}\nDONE\n');
    parser.finish();

    expect(timeline[3]).toEqual({
      kind: "act",
      value: { name: "dispatch_background_task", args: { goal: "Summarize logs" } },
    });
    expect(timeline[4]).toEqual({ kind: "done", value: true });
    expect(parser.hasDoneMarker).toBe(true);
  });

  test("handles arbitrary character-by-character chunking, full-width colons, fences, and invalid lines", () => {
    const spoken: string[] = [];
    const actions: LiveToolCall[] = [];
    const parser = new CascadedStreamParser(
      {
        onSpeak: (text) => spoken.push(text),
        onAction: (call) => actions.push(call),
      },
      new Set(["host_screen", "enable_screen_control"])
    );

    const payload = [
      "```",
      "SAY：我来看看你的屏幕。",
      'ACT：{"tool":"enable_screen_control"}',
      "ACT: {broken json",
      'ACT: {"tool":"unknown_tool","x":1}',
      'ACT: {"action":"scroll","direction":"down","amount":3}',
      "```",
      "已经帮你往下滚啦！",
    ].join("\n");

    for (const ch of payload) {
      parser.push(ch);
    }
    parser.finish();

    expect(spoken).toEqual(["我来看看你的屏幕。", "已经帮你往下滚啦！"]);
    expect(actions.map((call) => ({ name: call.name, args: call.args }))).toEqual([
      { name: "enable_screen_control", args: {} },
      { name: "host_screen", args: { action: "scroll", direction: "down", amount: 3 } },
    ]);
  });
});
