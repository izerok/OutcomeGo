import { describe, expect, test } from "bun:test";
import {
  CONFIGURED_API_BASE_KEY,
  isHostedWebMode,
  resolveApiBase,
  resolveConfiguredApiBase,
  resolveVoiceSocketUrl,
  resolveVncSocketUrl,
  saveConfiguredApiBase,
} from "../src/renderer/client/runtime-url";

describe("runtime URLs", () => {
  test("uses the Vite origin for browser development", () => {
    expect(resolveApiBase("http://100.94.42.50:5173/chat")).toBe("http://100.94.42.50:5173");
  });

  test("keeps the loopback API for packaged Electron", () => {
    expect(resolveApiBase("file:///Applications/OutcomeGo.app/index.html")).toBe(
      "http://127.0.0.1:8787"
    );
  });

  test("honors an explicitly configured API", () => {
    expect(resolveApiBase("http://127.0.0.1:5173", "http://outcomego.example:8787/")).toBe(
      "http://outcomego.example:8787"
    );
  });

  test("detects hosted web mode and locks API base to page origin", () => {
    expect(isHostedWebMode("https://team.example.test/", false, "Mozilla/5.0 Chrome/140.0")).toBe(true);
    expect(isHostedWebMode("http://192.168.1.20:8787/#chat", false, "Mozilla/5.0 Safari/605.1")).toBe(true);
    expect(isHostedWebMode("http://127.0.0.1:5173/", true, "Mozilla/5.0 Chrome/140.0")).toBe(false);
    expect(
      isHostedWebMode(
        "http://127.0.0.1:8787/",
        false,
        "Mozilla/5.0 AppleWebKit/537.36 Electron/43.4.1 Chrome/140.0 Safari/537.36"
      )
    ).toBe(false);
    expect(isHostedWebMode("file:///Applications/OutcomeGo.app/index.html", false, "")).toBe(false);

    const values = new Map([[CONFIGURED_API_BASE_KEY, "https://stale.example.test"]]);
    const storage = { getItem: (key: string) => values.get(key) ?? null };

    expect(
      resolveConfiguredApiBase("https://team.example.test/", storage, undefined, { hostedWeb: true })
    ).toBe("https://team.example.test");
  });

  test("prefers a user-selected API over the build-time default", () => {
    const values = new Map([[CONFIGURED_API_BASE_KEY, "https://bots.example.test/"]]);
    const storage = { getItem: (key: string) => values.get(key) ?? null };

    expect(
      resolveConfiguredApiBase(
        "file:///Applications/OutcomeGo.app/index.html",
        storage,
        "https://build.example.test"
      )
    ).toBe("https://bots.example.test");
  });

  test("normalizes a user-selected API before saving it", () => {
    const values = new Map<string, string>();
    const storage = { setItem: (key: string, value: string) => values.set(key, value) };

    expect(saveConfiguredApiBase(storage, " https://bots.example.test/// ")).toBe(
      "https://bots.example.test"
    );
    expect(values.get(CONFIGURED_API_BASE_KEY)).toBe("https://bots.example.test");
  });

  test("ignores a corrupt saved API instead of breaking desktop launch", () => {
    const storage = { getItem: () => "file:///tmp/not-an-outcomego-server" };

    expect(
      resolveConfiguredApiBase(
        "file:///Applications/OutcomeGo.app/index.html",
        storage,
        "https://build.example.test"
      )
    ).toBe("https://build.example.test");
  });

  test("uses the selected server for authenticated VNC, including HTTPS and path prefixes", () => {
    const path = "/api/v0/bots/test-bot/screen/vnc";
    expect(resolveVncSocketUrl("http://100.94.42.50:8787", path, "test-bot"))
      .toBe("ws://100.94.42.50:8787" + path);
    expect(resolveVncSocketUrl("https://server.ts.net:10000/team", path, "test-bot"))
      .toBe("wss://server.ts.net:10000/team" + path);
  });
  test("uses the authenticated voice ticket path, including HTTPS and path prefixes", () => {
    const path = "/api/v0/voice/sessions/voice-session/stream";
    expect(resolveVoiceSocketUrl("http://100.94.42.50:8787", path))
      .toBe("ws://100.94.42.50:8787" + path);
    expect(resolveVoiceSocketUrl("https://server.ts.net:10000/team", path))
      .toBe("wss://server.ts.net:10000/team" + path);
  });
  test("rejects an invalid voice endpoint", () => {
    expect(() => resolveVoiceSocketUrl("https://server.test", "/api/voice/sessions/session/stream")).toThrow();
    expect(() => resolveVoiceSocketUrl("https://server.test", "/api/v0/voice/sessions/session/stream?token=secret")).toThrow();
  });
  test("rejects cross-server, cross-bot and credential-bearing grants", () => {
    for (const path of ["https://other.test/vnc", "//other.test/vnc", "/api/v0/bots/other/screen/vnc",
      "/api/v0/bots/test-bot/screen/vnc?token=secret", "/api/v0/bots/test-bot/screen/vnc#password=secret"]) {
      expect(() => resolveVncSocketUrl("https://server.test", path, "test-bot")).toThrow();
    }
  });
});
