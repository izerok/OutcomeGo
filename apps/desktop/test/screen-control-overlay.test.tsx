import { expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";

test("ScreenControlOverlayApp shows both Resume and Stop when paused and wires bridge actions", async () => {
  const dom = parseHTML("<html><body></body></html>");
  let emitState: ((payload: { state: "idle" | "active" | "stopped"; locale: "en-US" | "zh-CN" }) => void) | null = null;
  const ready = mock(() => {});
  const stop = mock(() => {});
  const resume = mock(() => {});

  Object.defineProperties(dom.window, {
    screenControlOverlay: {
      configurable: true,
      value: {
        onState: (cb: typeof emitState) => {
          emitState = cb;
          return () => {
            if (emitState === cb) emitState = null;
          };
        },
        ready,
        stop,
        resume,
      },
    },
  });

  const descriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    descriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }

  const { createRoot } = await import("react-dom/client");
  const { ScreenControlOverlayApp } = await import(
    "../src/renderer/screen-control-overlay/overlay-app"
  );
  const root = createRoot(dom.document.body);

  try {
    await act(async () => {
      root.render(<ScreenControlOverlayApp />);
    });
    expect(ready).toHaveBeenCalledTimes(1);
    expect(dom.document.body.textContent).toBe("");

    // Active state shows Esc × 2 hint and Stop button.
    await act(async () => {
      emitState?.({ state: "active", locale: "zh-CN" });
    });
    expect(dom.document.body.textContent).toContain("机器人正在控制此电脑");
    expect(dom.document.body.textContent).toContain("连按两次 Esc");
    const activeButtons = [...dom.document.body.querySelectorAll("button")];
    expect(activeButtons.map((button) => button.textContent)).toEqual(["停止"]);

    // Paused state shows both Resume ("恢复") and Stop ("停止") buttons.
    await act(async () => {
      emitState?.({ state: "stopped", locale: "zh-CN" });
    });
    expect(dom.document.body.textContent).toContain("已暂停本机屏幕控制");
    const pausedButtons = [...dom.document.body.querySelectorAll("button")];
    expect(pausedButtons.map((button) => button.textContent)).toEqual(["恢复", "停止"]);

    await act(async () => {
      pausedButtons[0]!.click();
      pausedButtons[1]!.click();
    });
    expect(resume).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);

    // English locale also renders both Resume and Stop when paused.
    await act(async () => {
      emitState?.({ state: "stopped", locale: "en-US" });
    });
    expect(dom.document.body.textContent).toContain("Screen control paused");
    const enButtons = [...dom.document.body.querySelectorAll("button")];
    expect(enButtons.map((button) => button.textContent)).toEqual(["Resume", "Stop"]);
  } finally {
    await act(async () => {
      root.unmount();
    });
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
