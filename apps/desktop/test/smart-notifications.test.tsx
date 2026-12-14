import { afterAll, describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { SmartNotificationSettings } from "../src/renderer/components/outcomego/settings/smart-notifications";
import { I18nProvider } from "../src/renderer/lib/i18n";

const renderSettings = () =>
  renderToStaticMarkup(
    <I18nProvider>
      <SmartNotificationSettings />
    </I18nProvider>
  );

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");

const setRuntime = (options: {
  href: string;
  hasElectronBridge: boolean;
  userAgent: string;
  isSecureContext?: boolean;
}) => {
  const nav = { userAgent: options.userAgent, language: "en-US", languages: ["en-US"] };
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      location: { href: options.href },
      isSecureContext: options.isSecureContext ?? options.href.startsWith("https://"),
      navigator: nav,
      localStorage: {
        getItem: () => null,
        setItem: () => undefined,
        removeItem: () => undefined,
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      ...(options.hasElectronBridge ? { outcomego: {} } : {}),
    },
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: nav,
  });
};

afterAll(() => {
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else Reflect.deleteProperty(globalThis, "window");
  if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
  else Reflect.deleteProperty(globalThis, "navigator");
});

describe("SmartNotificationSettings browser notification visibility", () => {
  test("hides browser notification row in Electron desktop environments", () => {
    setRuntime({
      href: "file:///Applications/OutcomeGo.app/index.html",
      hasElectronBridge: true,
      userAgent: "Mozilla/5.0 Electron/43.4.1 Chrome/140.0",
    });
    expect(renderSettings()).toBe("");

    setRuntime({
      href: "http://127.0.0.1:5173/",
      hasElectronBridge: true,
      userAgent: "Mozilla/5.0 Electron/43.4.1 Chrome/140.0",
    });
    expect(renderSettings()).toBe("");

    setRuntime({
      href: "http://127.0.0.1:8787/",
      hasElectronBridge: false,
      userAgent: "Mozilla/5.0 Electron/43.4.1 Chrome/140.0",
    });
    expect(renderSettings()).toBe("");
  });

  test("shows browser notification row in standard web browsers", () => {
    setRuntime({
      href: "https://team.example.test/",
      hasElectronBridge: false,
      userAgent: "Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36",
      isSecureContext: true,
    });
    const html = renderSettings();
    expect(html).toContain("Browser notifications");
  });
});
