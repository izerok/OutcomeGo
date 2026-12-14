import { afterAll, describe, expect, test } from "bun:test";
import {
  authRequestWithClientIp,
  loginOriginAllowed,
  resolveRequestOrigin,
  SERVER_ORIGIN_HEADER,
} from "../../src/auth-request";

process.env.OUTCOMEGO_AUTH_SECRET ??= "outcomego-test-auth-secret-that-is-at-least-32-characters";
process.env.DATABASE_URL ??= "postgresql://outcomego:outcomego@127.0.0.1:1/outcomego";

const { auth, authPrisma } = await import("../../src/auth");
const proxySecret = "outcomego-test-proxy-secret-that-is-at-least-32-characters";

afterAll(async () => {
  await authPrisma.$disconnect();
});

describe("Better Auth dynamic trusted origins", () => {
  test("accepts same-origin localhost and trusted-proxy HTTPS cookie-bearing sign-out requests", async () => {
    const localhostSignOut = new Request("http://localhost:8787/api/auth/sign-out", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: "better-auth.session_token=stale.token",
        origin: "http://localhost:8787",
      },
      body: JSON.stringify({}),
    });
    const localhostResponse = await auth.handler(
      authRequestWithClientIp(
        localhostSignOut,
        { requestIP: () => ({ address: "127.0.0.1" }) },
        proxySecret,
        undefined,
        await localhostSignOut.text()
      )
    );
    expect(localhostResponse.status).not.toBe(403);

    const proxiedSignOut = new Request("http://server:8787/api/auth/sign-out", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: "better-auth.session_token=stale.token",
        origin: "https://team.example.test",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "team.example.test",
        "x-forwarded-for": "198.51.100.11",
        "x-outcomego-proxy": proxySecret,
      },
      body: JSON.stringify({}),
    });
    const proxiedResponse = await auth.handler(
      authRequestWithClientIp(
        proxiedSignOut,
        { requestIP: () => ({ address: "172.20.0.5" }) },
        proxySecret,
        undefined,
        await proxiedSignOut.text()
      )
    );
    expect(proxiedResponse.status).not.toBe(403);
  });

  test("rejects cross-origin sign-in and cookie-bearing sign-out even with spoofed headers", async () => {
    const crossSiteSignIn = new Request("http://192.168.1.20:8787/api/auth/login", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example.test",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "evil.example.test",
        [SERVER_ORIGIN_HEADER]: "https://evil.example.test",
      },
      body: JSON.stringify({}),
    });
    const effectiveOrigin = resolveRequestOrigin(
      crossSiteSignIn,
      { requestIP: () => ({ address: "198.51.100.12" }) },
      proxySecret
    );
    expect(effectiveOrigin).toBe("http://192.168.1.20:8787");
    expect(loginOriginAllowed(crossSiteSignIn, effectiveOrigin)).toBe(false);

    const crossSiteSignOut = new Request("http://192.168.1.20:8787/api/auth/sign-out", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: "better-auth.session_token=stale.token",
        origin: "https://evil.example.test",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "evil.example.test",
        [SERVER_ORIGIN_HEADER]: "https://evil.example.test",
      },
      body: JSON.stringify({}),
    });
    const crossSiteSignOutResponse = await auth.handler(
      authRequestWithClientIp(
        crossSiteSignOut,
        { requestIP: () => ({ address: "198.51.100.13" }) },
        proxySecret,
        undefined,
        await crossSiteSignOut.text()
      )
    );
    expect(crossSiteSignOutResponse.status).toBe(403);
  });
});
