import type { HostScreenInput } from "@outcomego/contracts/host-screen";

export class SpeechFragment {
  private committed = "";
  append(delta: string, interim: boolean) {
    const next = (this.committed + delta).slice(0, 256);
    if (!interim) this.committed = next;
    return next;
  }
  get text() { return this.committed; }
  reset() { this.committed = ""; }
}

export function matchEmergencyStopPhrase(text: string) {
  const phrase = text.replace(/[\s\p{P}]/gu, "").toLowerCase();
  return (
    phrase.length <= 6 &&
    /^(?:请|快|马上|立即)?(?:停|停止|停一下|别动|stop)(?:啊|吧)?$/.test(phrase)
  );
}

export const instantActions = {
  scroll_down: { action: "scroll", direction: "down" },
  scroll_up: { action: "scroll", direction: "up" },
  undo: { action: "key", key: "meta+z" },
  enter: { action: "key", key: "Return" },
  back: { action: "key", key: "meta+[" },
} as const satisfies Record<string, HostScreenInput>;

const commands: Record<keyof typeof instantActions, RegExp> = {
  scroll_down: /^(?:[向往]?下(?:滚动?|滑|翻)(?:一下)?|scroll down)$/,
  scroll_up: /^(?:[向往]?上(?:滚动?|滑|翻)(?:一下)?|scroll up)$/,
  undo: /^(?:撤销(?:一下|上一步)?|undo)$/,
  enter: /^(?:按(?:下|一下)?)?(?:回车键?|enter)$/,
  back: /^(?:返回(?:上一页)?|后退(?:一页)?|go back)$/,
};

export function parseInstantScreenCommand(text: string) {
  const phrase = text
    .trim()
    .toLowerCase()
    .replace(/[。！!.]+$/, "")
    .replace(/^请/, "");
  for (const key of Object.keys(commands) as Array<keyof typeof commands>) {
    if (commands[key].test(phrase)) return key;
  }
  return null;
}
