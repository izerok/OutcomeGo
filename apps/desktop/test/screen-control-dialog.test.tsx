import { expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";

mock.module("../src/renderer/components/ui/dialog", () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <div>{children}</div> : null,
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
}));

test("ScreenPermissionsDialog polls while grants are missing, shows reopen and dev hints, and stops polling once granted", async () => {
  const dom = parseHTML("<html><body></body></html>");
  const storage = { getItem: () => null };
  let current: OutcomeGoScreenPermissions = {
    screenRecording: false,
    accessibility: false,
    devTargetApp: "Electron",
  };
  const requests: Array<string | undefined> = [];
  const screenPermissions = mock(async (request?: "screenRecording" | "accessibility") => {
    requests.push(request);
    return { ...current };
  });
  const onChange = mock((_value: OutcomeGoScreenPermissions) => {});

  const intervals = new Map<number, { fn: () => void; ms: number }>();
  let nextTimerId = 1;
  const setIntervalSpy = mock((fn: () => void, ms: number) => {
    const id = nextTimerId++;
    intervals.set(id, { fn, ms });
    return id;
  });
  const clearIntervalSpy = mock((id: number) => {
    intervals.delete(id);
  });

  Object.defineProperties(dom.window, {
    location: { configurable: true, value: { href: "http://localhost/" } },
    localStorage: { configurable: true, value: storage },
    setInterval: { configurable: true, value: setIntervalSpy },
    clearInterval: { configurable: true, value: clearIntervalSpy },
    outcomego: {
      configurable: true,
      value: {
        platform: "darwin",
        computer: {
          screenPermissions,
        },
      },
    },
  });

  const descriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.document,
    navigator: dom.window.navigator,
    localStorage: storage,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    descriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }

  const { createRoot } = await import("react-dom/client");
  const { SCREEN_PERMISSIONS_POLL_INTERVAL_MS, ScreenPermissionsDialog } = await import(
    "../src/renderer/components/outcomego/settings/screen-control"
  );
  const { I18nProvider } = await import("../src/renderer/lib/i18n");
  const root = createRoot(dom.document.body);

  try {
    await act(async () => {
      root.render(
        <I18nProvider>
          <ScreenPermissionsDialog onChange={onChange} onOpenChange={() => {}} open />
        </I18nProvider>
      );
    });

    expect(screenPermissions).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(intervals.size).toBe(1);
    const activeTimer = [...intervals.values()][0]!;
    expect(activeTimer.ms).toBe(SCREEN_PERMISSIONS_POLL_INTERVAL_MS);
    expect(dom.document.body.textContent).toContain("Development mode: grant permissions to Electron");

    // Unchanged poll does not trigger redundant onChange notifications.
    await act(async () => {
      activeTimer.fn();
      await Promise.resolve();
    });
    expect(screenPermissions).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenCalledTimes(1);

    // Clicking Screen Recording button shows the quit-and-reopen hint when still ungranted.
    const screenRecordingButton = [...dom.document.querySelectorAll("button")].find(
      (button) => button.getAttribute("aria-label") === "Open System Settings for Screen Recording"
    );
    expect(screenRecordingButton).toBeDefined();
    await act(async () => {
      screenRecordingButton!.click();
    });
    expect(requests.at(-1)).toBe("screenRecording");
    expect(dom.document.body.textContent).toContain(
      "Turn on Screen Recording in System Settings, then quit and reopen OutcomeGo for it to take effect."
    );

    // Once both permissions become granted, polling stops and dev/reopen hints disappear.
    current = { screenRecording: true, accessibility: true, devTargetApp: "Electron" };
    await act(async () => {
      [...intervals.values()][0]!.fn();
      await Promise.resolve();
    });
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(intervals.size).toBe(0);
    expect(dom.document.body.textContent).not.toContain("quit and reopen OutcomeGo");
    expect(dom.document.body.textContent).not.toContain("Development mode:");
  } finally {
    await act(async () => root.unmount());
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
});
