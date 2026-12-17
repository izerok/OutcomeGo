import { expect, test } from "bun:test";
import {
  matchEmergencyStopPhrase,
  parseInstantScreenCommand,
} from "../src/services/live-screen-instant-commands";

test("short emergency words ignore punctuation, never long sentences", () => {
  for (const text of ["停", "停！", "停止", "停一下。", "别动", "STOP!", "请停一下", "马上停止"]) {
    expect(matchEmergencyStopPhrase(text)).toBe(true);
  }
  for (const text of [
    "不停",
    "停车",
    "停止之后继续点击",
    "stop by the store",
    "别动手",
    "不要停",
    "请告诉我怎么停止",
  ]) {
    expect(matchEmergencyStopPhrase(text)).toBe(false);
  }
});
const examples = {
  scroll_down: ["下滚", "向下滚动", "往下滚一下", "请下滑", "Scroll down."],
  scroll_up: ["上滚", "向上滚动", "往上滚一下", "请上滑", "scroll up"],
  undo: ["撤销", "撤销上一步", "请撤销", "撤销一下", "undo"],
  enter: ["按回车", "请按下回车键", "回车", "Enter", "按一下回车"],
  back: ["返回", "后退", "返回上一页", "Go back", "后退一页"],
};
for (const [command, samples] of Object.entries(examples)) {
  for (const sample of samples)
    test(sample, () =>
      expect(parseInstantScreenCommand(sample)).toBe(command as keyof typeof examples)
    );
}
for (const text of [
  "返回然后回车",
  "撤销删除",
  "不要返回",
  "下滚并发送",
  "撤销吗",
  "按回车？",
  "请勿按回车",
  "不要上滑",
  "scroll down and click",
  "滚动",
  "回车后返回",
  "回车，返回",
  "向上滚再向下滚",
  "undo twice",
  "enter password",
  "enter?",
  "确认",
  "付款",
  "退回",
  "上",
  "下来",
  "请按",
  "撤销这笔转账",
  "back up",
]) {
  test("reject " + text, () => expect(parseInstantScreenCommand(text)).toBeNull());
}
