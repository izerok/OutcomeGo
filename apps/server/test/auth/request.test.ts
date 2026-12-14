import { describe, expect, test } from "bun:test";
import {
  authRequestWithClientIp,
  loginOriginAllowed,
  resolveRequestOrigin,
  SERVER_ORIGIN_HEADER,
} from "../../src/auth-request";

const proxySecret = "outcomego-test-proxy-secret-that-is-at-least-32-characters";

describe("authentication client attribution", () => {
  test("ignores spoofed forwarding headers on a direct request", async () => {
    const request = new Request("http://outcomego.test/api/auth/login", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "198.51.100.8",
        "x-outcomego-client-ip": "198.51.100.9",
        "x-outcomego-proxy": "wrong-secret",
      },
      body: JSON.stringify({ username: "owner" }),
    });
    const attributed = authRequestWithClientIp(
      request,
      { requestIP: () => ({ address: "203.0.113.7" }) },
      proxySecret,
      undefined,
      await request.text()
    );

    expect(attributed.headers.get("x-outcomego-client-ip")).toBe("203.0.113.7");
    expect(attributed.headers.has("x-forwarded-for")).toBe(false);
    expect(attributed.headers.has("x-outcomego-proxy")).toBe(false);
  });

  test("accepts Caddy's client address only with the shared proxy proof", () => {
    const request = new Request("http://server:8787/api/auth/config", {
      headers: {
        "x-forwarded-for": "198.51.100.8",
        "x-forwarded-proto": "https",
        "x-outcomego-proxy": proxySecret,
      },
    });
    const attributed = authRequestWithClientIp(
      request,
      { requestIP: () => ({ address: "172.20.0.5" }) },
      proxySecret
    );

    expect(attributed.headers.get("x-outcomego-client-ip")).toBe("198.51.100.8");
    expect(attributed.headers.has("x-forwarded-proto")).toBe(false);
  });

  test("accepts a private upstream's forwarded address only in external-proxy mode", () => {
    const request = new Request("http://server:8787/api/auth/config", {
      headers: { "x-forwarded-for": "198.51.100.42" },
    });
    const attributed = authRequestWithClientIp(
      request,
      { requestIP: () => ({ address: "172.20.0.1" }) },
      proxySecret,
      undefined,
      undefined,
      { trustPrivateForwarder: true }
    );

    expect(attributed.headers.get("x-outcomego-client-ip")).toBe("198.51.100.42");
  });

  test("does not trust a client-prepended forwarded address", () => {
    const request = new Request("http://server:8787/api/auth/config", {
      headers: { "x-forwarded-for": "198.51.100.99, 198.51.100.42" },
    });
    const attributed = authRequestWithClientIp(
      request,
      { requestIP: () => ({ address: "172.20.0.1" }) },
      proxySecret,
      undefined,
      undefined,
      { trustPrivateForwarder: true }
    );

    expect(attributed.headers.get("x-outcomego-client-ip")).toBe("198.51.100.42");
  });

  test("recognizes IPv4-mapped and private IPv6 proxy addresses", () => {
    for (const address of ["::ffff:172.20.0.1", "fd00::1", "fe80::1"]) {
      const attributed = authRequestWithClientIp(
        new Request("http://server:8787/api/auth/config", {
          headers: { "x-forwarded-for": "2001:db8::42" },
        }),
        { requestIP: () => ({ address }) },
        proxySecret,
        undefined,
        undefined,
        { trustPrivateForwarder: true }
      );

      expect(attributed.headers.get("x-outcomego-client-ip")).toBe("2001:db8::42");
    }
  });

  test("gives native login requests the server origin without trusting a supplied origin", async () => {
    for (const suppliedOrigin of [undefined, "null"]) {
      const request = new Request("https://team.example.test/api/auth/login", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "better-auth.session_token=stale.invalid",
          ...(suppliedOrigin ? { origin: suppliedOrigin } : {}),
        },
        body: JSON.stringify({ username: "owner", password: "secret" }),
      });
      const attributed = authRequestWithClientIp(
        request,
        { requestIP: () => ({ address: "203.0.113.7" }) },
        proxySecret,
        new URL("/api/auth/sign-in/username", request.url),
        await request.text(),
        { fallbackOrigin: "https://team.example.test", stripCookies: true }
      );

      expect(attributed.headers.get("origin")).toBe("https://team.example.test");
      expect(attributed.headers.has("cookie")).toBe(false);
    }

    const crossOrigin = new Request("https://team.example.test/api/auth/login", {
      method: "POST",
      headers: { origin: "https://untrusted.example.test" },
      body: "{}",
    });
    const attributed = authRequestWithClientIp(
      crossOrigin,
      { requestIP: () => ({ address: "203.0.113.7" }) },
      proxySecret,
      undefined,
      await crossOrigin.text(),
      { fallbackOrigin: "https://team.example.test" }
    );
    expect(attributed.headers.get("origin")).toBe("https://untrusted.example.test");
    expect(loginOriginAllowed(crossOrigin, "https://team.example.test")).toBe(false);
    expect(
      loginOriginAllowed(
        new Request("https://team.example.test/api/auth/login", {
          headers: { origin: "https://team.example.test" },
        }),
        "https://team.example.test"
      )
    ).toBe(true);
    expect(
      loginOriginAllowed(
        new Request("https://team.example.test/api/auth/login"),
        "https://team.example.test"
      )
    ).toBe(true);
  });

  test("resolves effective origin behind trusted proxies and ignores spoofed headers", () => {
    const spoofedDirect = new Request("http://192.168.1.20:8787/api/auth/login", {
      method: "POST",
      headers: {
        origin: "https://evil.example.test",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "evil.example.test",
        [SERVER_ORIGIN_HEADER]: "https://evil.example.test",
      },
    });
    const directServer = { requestIP: () => ({ address: "198.51.100.25" }) };
    const directOrigin = resolveRequestOrigin(spoofedDirect, directServer, proxySecret);
    expect(directOrigin).toBe("http://192.168.1.20:8787");
    expect(loginOriginAllowed(spoofedDirect, directOrigin)).toBe(false);

    const sanitizedDirect = authRequestWithClientIp(spoofedDirect, directServer, proxySecret);
    expect(sanitizedDirect.headers.get(SERVER_ORIGIN_HEADER)).toBe("http://192.168.1.20:8787");
    expect(sanitizedDirect.headers.has("x-forwarded-host")).toBe(false);
    expect(sanitizedDirect.headers.has("x-forwarded-proto")).toBe(false);

    const caddyProxied = new Request("http://server:8787/api/auth/login", {
      method: "POST",
      headers: {
        origin: "https://team.example.test",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "team.example.test",
        "x-outcomego-proxy": proxySecret,
      },
    });
    const caddyOrigin = resolveRequestOrigin(
      caddyProxied,
      { requestIP: () => ({ address: "172.20.0.5" }) },
      proxySecret
    );
    expect(caddyOrigin).toBe("https://team.example.test");
    expect(loginOriginAllowed(caddyProxied, caddyOrigin)).toBe(true);

    const sanitizedCaddy = authRequestWithClientIp(
      caddyProxied,
      { requestIP: () => ({ address: "172.20.0.5" }) },
      proxySecret
    );
    expect(sanitizedCaddy.headers.get(SERVER_ORIGIN_HEADER)).toBe("https://team.example.test");

    const tailscaleProxied = new Request("http://127.0.0.1:8787/api/auth/login", {
      method: "POST",
      headers: {
        origin: "https://bot.tail123.ts.net:14443",
        "x-forwarded-proto": "http, https",
        "x-forwarded-host": "spoofed.example, bot.tail123.ts.net:14443",
      },
    });
    const tailscaleOrigin = resolveRequestOrigin(
      tailscaleProxied,
      { requestIP: () => ({ address: "127.0.0.1" }) },
      proxySecret,
      { trustPrivateForwarder: true }
    );
    expect(tailscaleOrigin).toBe("https://bot.tail123.ts.net:14443");
    expect(loginOriginAllowed(tailscaleProxied, tailscaleOrigin)).toBe(true);
  });
});
