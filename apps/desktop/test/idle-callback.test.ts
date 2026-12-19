import { describe, expect, test } from "bun:test";
import { scheduleIdle } from "../src/renderer/lib/idle-callback";

describe("scheduleIdle", () => {
  test("uses requestIdleCallback and cancelIdleCallback when available", () => {
    let scheduledCallback: IdleRequestCallback | undefined;
    let scheduledOptions: IdleRequestOptions | undefined;
    let cancelledId: number | undefined;
    let ran = 0;

    const cancel = scheduleIdle(
      () => {
        ran += 1;
      },
      { timeout: 2_000 },
      {
        requestIdleCallback: (cb, options) => {
          scheduledCallback = cb;
          scheduledOptions = options;
          return 42;
        },
        cancelIdleCallback: (id) => {
          cancelledId = id;
        },
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
      }
    );

    expect(scheduledOptions).toEqual({ timeout: 2_000 });
    scheduledCallback?.({ didTimeout: false, timeRemaining: () => 16 });
    expect(ran).toBe(1);

    cancel();
    expect(cancelledId).toBe(42);
  });

  test("falls back to setTimeout when requestIdleCallback is unavailable (Safari / iOS WebKit)", async () => {
    let ran = 0;
    const safariHost = {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    };

    const cancelCancelled = scheduleIdle(
      () => {
        ran += 1;
      },
      { timeout: 2_000 },
      safariHost
    );
    cancelCancelled();

    scheduleIdle(
      () => {
        ran += 1;
      },
      { timeout: 2_000 },
      safariHost
    );

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ran).toBe(1);
  });
});
