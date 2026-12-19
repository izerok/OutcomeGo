import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWebStaticHandler } from "../src/web-static";

const tempDirs: string[] = [];

const createTempFixture = () => {
  const base = mkdtempSync(join(tmpdir(), "outcomego-web-static-"));
  tempDirs.push(base);
  const webRoot = join(base, "web");
  mkdirSync(join(webRoot, "assets"), { recursive: true });
  writeFileSync(join(webRoot, "index.html"), "<!doctype html><html><body>OutcomeGo</body></html>");
  writeFileSync(join(webRoot, "manifest.json"), '{"index.html":{}}');
  writeFileSync(join(webRoot, "screenbot.html"), "<html>screenbot</html>");
  writeFileSync(join(webRoot, "botdock.html"), "<html>botdock</html>");
  writeFileSync(join(webRoot, "screen-control-overlay.html"), "<html>overlay</html>");
  writeFileSync(join(webRoot, "screen-control-confirm.html"), "<html>confirm</html>");
  writeFileSync(join(webRoot, "assets", "app-abc123.js"), "console.log('ok');");
  writeFileSync(join(base, "secret.txt"), "top-secret");
  symlinkSync(join(base, "secret.txt"), join(webRoot, "assets", "escape.txt"));
  return { base, webRoot };
};

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("web static handler", () => {
  test("returns null when root is unset or invalid", () => {
    expect(createWebStaticHandler(undefined)).toBeNull();
    expect(createWebStaticHandler("   ")).toBeNull();
    expect(createWebStaticHandler(join(tmpdir(), "nonexistent-outcomego-web-dir"))).toBeNull();

    const emptyDir = mkdtempSync(join(tmpdir(), "outcomego-web-empty-"));
    tempDirs.push(emptyDir);
    expect(createWebStaticHandler(emptyDir)).toBeNull();
  });

  test("serves index.html for / with no-cache and hashed assets with immutable cache", async () => {
    const { webRoot } = createTempFixture();
    const handler = createWebStaticHandler(webRoot)!;
    expect(handler).not.toBeNull();

    const rootResponse = await handler.serve(
      new Request("http://127.0.0.1:8787/"),
      new URL("http://127.0.0.1:8787/")
    );
    expect(rootResponse?.status).toBe(200);
    expect(rootResponse?.headers.get("content-type")).toContain("text/html");
    expect(rootResponse?.headers.get("cache-control")).toBe("no-cache");
    expect(rootResponse?.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await rootResponse?.text()).toContain("OutcomeGo");

    const assetResponse = await handler.serve(
      new Request("http://127.0.0.1:8787/assets/app-abc123.js"),
      new URL("http://127.0.0.1:8787/assets/app-abc123.js")
    );
    expect(assetResponse?.status).toBe(200);
    expect(assetResponse?.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(assetResponse?.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await assetResponse?.text()).toBe("console.log('ok');");

    const headResponse = await handler.serve(
      new Request("http://127.0.0.1:8787/assets/app-abc123.js", { method: "HEAD" }),
      new URL("http://127.0.0.1:8787/assets/app-abc123.js")
    );
    expect(headResponse?.status).toBe(200);
    expect(headResponse?.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
    expect(await headResponse?.text()).toBe("");
  });

  test("falls through for reserved API, health, CalDAV, and non-GET/HEAD requests", async () => {
    const { webRoot } = createTempFixture();
    const handler = createWebStaticHandler(webRoot)!;

    for (const pathname of [
      "/api",
      "/api/health",
      "/api/v0/bots",
      "/health",
      "/caldav",
      "/caldav/calendars",
      "/calendar/feed/abc",
      "/.well-known/caldav",
    ]) {
      const url = new URL(`http://127.0.0.1:8787${pathname}`);
      expect(await handler.serve(new Request(url), url)).toBeNull();
    }

    const postUrl = new URL("http://127.0.0.1:8787/");
    expect(await handler.serve(new Request(postUrl, { method: "POST" }), postUrl)).toBeNull();
  });

  test("blocks traversal, symlink escapes, internal build files, and missing paths with 404", async () => {
    const { webRoot } = createTempFixture();
    const handler = createWebStaticHandler(webRoot)!;

    for (const rawPath of [
      "/../secret.txt",
      "/%2e%2e/secret.txt",
      "/assets/%2e%2e/%2e%2e/secret.txt",
      "/assets/escape.txt",
      "/manifest.json",
      "/screenbot.html",
      "/botdock.html",
      "/screen-control-overlay.html",
      "/screen-control-confirm.html",
      "/assets/",
      "/does-not-exist",
      "/%E0%A4%A",
    ]) {
      const url = new URL(`http://127.0.0.1:8787${rawPath}`);
      const response = await handler.serve(new Request(url), url);
      expect(response?.status).toBe(404);
      expect(await response?.text()).toBe("Not Found");
    }
  });
});
