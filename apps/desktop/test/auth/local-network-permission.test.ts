import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  desktopTestServerConnection,
  LOCAL_NETWORK_DENIED_MESSAGE,
} from "../../src/main/auth-client";
import {
  isLocalNetworkBlockedError,
  isLocalNetworkHostname,
  isLocalNetworkUrl,
  LOCAL_NETWORK_SETTINGS_URL,
  MDNS_MULTICAST_ADDRESS,
  MDNS_MULTICAST_PORT,
  requestLocalNetworkAccess,
  type LocalNetworkProbeSocket,
} from "../../src/main/local-network-permission";

const errnoError = (code: string, message = `connect ${code}`) =>
  Object.assign(new Error(message), { code });

describe("macOS local network permission helpers", () => {
  test("classifies local-network hosts separately from loopback and public hosts", () => {
    for (const lan of [
      "http://10.255.0.45:8787",
      "http://172.16.0.1:8787",
      "http://172.31.255.254:8787",
      "http://192.168.1.20:8787",
      "http://169.254.10.20:8787",
      "http://[fe80::1]:8787",
      "http://[fd12:3456:789a::1]:8787",
      "http://[::ffff:192.168.1.20]:8787",
      "http://mac-mini.local:8787",
      "http://nas:8787",
    ]) {
      expect(isLocalNetworkUrl(lan)).toBe(true);
    }

    for (const nonLan of [
      "http://127.0.0.1:8787",
      "http://localhost:8787",
      "http://api.localhost:8787",
      "http://[::1]:8787",
      "http://0.0.0.0:8787",
      "http://172.15.0.1:8787",
      "http://172.32.0.1:8787",
      "https://8.8.8.8",
      "https://outcomego.example.com",
      "not a url",
    ]) {
      expect(isLocalNetworkUrl(nonLan)).toBe(false);
    }

    expect(isLocalNetworkHostname("fe80::1%en0")).toBe(true);
    expect(isLocalNetworkHostname("server.local.")).toBe(true);
    expect(isLocalNetworkHostname("")).toBe(false);
  });

  test("detects EHOSTUNREACH and EPERM across nested undici and AggregateError causes", () => {
    const undiciEhostunreach = new TypeError("fetch failed", {
      cause: errnoError("EHOSTUNREACH", "connect EHOSTUNREACH 192.168.1.20:8787"),
    });
    const undiciEperm = new TypeError("fetch failed", {
      cause: errnoError("EPERM", "connect EPERM 10.255.0.45:8787"),
    });
    const happyEyeballs = new TypeError("fetch failed", {
      cause: new AggregateError(
        [errnoError("ECONNREFUSED"), errnoError("EHOSTUNREACH")],
        "AggregateError"
      ),
    });

    expect(isLocalNetworkBlockedError(undiciEhostunreach)).toBe(true);
    expect(isLocalNetworkBlockedError(undiciEperm)).toBe(true);
    expect(isLocalNetworkBlockedError(happyEyeballs)).toBe(true);
    expect(isLocalNetworkBlockedError(new Error("net::ERR_ADDRESS_UNREACHABLE"))).toBe(true);

    expect(
      isLocalNetworkBlockedError(new TypeError("fetch failed", { cause: errnoError("ECONNREFUSED") }))
    ).toBe(false);
    expect(
      isLocalNetworkBlockedError(new TypeError("fetch failed", { cause: errnoError("ENOTFOUND") }))
    ).toBe(false);
    expect(isLocalNetworkBlockedError(new Error("Something else"))).toBe(false);
  });

  test("requestLocalNetworkAccess sends a single mDNS probe on macOS and cleans up the socket", async () => {
    let created = 0;
    const sent: Array<{ bytes: number; port: number; address: string }> = [];
    let closed = 0;

    expect(
      await requestLocalNetworkAccess({
        platform: "linux",
        createSocket: () => {
          created += 1;
          throw new Error("should not run on non-macOS");
        },
      })
    ).toBe(false);
    expect(created).toBe(0);

    const ok = await requestLocalNetworkAccess({
      platform: "darwin",
      createSocket: (): LocalNetworkProbeSocket => {
        created += 1;
        return {
          once: () => undefined,
          send: (msg, port, address, callback) => {
            sent.push({ bytes: msg.length, port, address });
            callback(null);
          },
          close: () => {
            closed += 1;
          },
        };
      },
    });
    expect(ok).toBe(true);
    expect(created).toBe(1);
    expect(closed).toBe(1);
    expect(sent).toEqual([
      { bytes: 1, port: MDNS_MULTICAST_PORT, address: MDNS_MULTICAST_ADDRESS },
    ]);

    let failedClosed = 0;
    const denied = await requestLocalNetworkAccess({
      platform: "darwin",
      createSocket: (): LocalNetworkProbeSocket => ({
        once: () => undefined,
        send: (_msg, _port, _address, callback) => {
          callback(errnoError("EPERM"));
        },
        close: () => {
          failedClosed += 1;
        },
      }),
    });
    expect(denied).toBe(false);
    expect(failedClosed).toBe(1);
  });

  test("desktopTestServerConnection probes macOS local network and classifies EHOSTUNREACH/EPERM", async () => {
    let probes = 0;
    const ok = await desktopTestServerConnection("http://192.168.1.20:8787/", {
      platform: "darwin",
      probeLocalNetwork: async () => {
        probes += 1;
        return true;
      },
      fetch: async () =>
        new Response(JSON.stringify({ mode: "required" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    expect(probes).toBe(1);
    expect(ok).toMatchObject({
      ok: true,
      baseUrl: "http://192.168.1.20:8787",
      mode: "required",
      serverKind: "personal",
      spaceKind: "personal",
      legacyServer: true,
    });

    const blocked = await desktopTestServerConnection("http://10.255.0.45:8787", {
      platform: "darwin",
      probeLocalNetwork: async () => {
        probes += 1;
        return false;
      },
      fetch: async () => {
        throw new TypeError("fetch failed", {
          cause: errnoError("EHOSTUNREACH", "connect EHOSTUNREACH 10.255.0.45:8787"),
        });
      },
    });
    expect(probes).toBe(2);
    expect(blocked).toEqual({
      ok: false,
      baseUrl: "http://10.255.0.45:8787",
      code: "local-network-denied",
      message: LOCAL_NETWORK_DENIED_MESSAGE,
    });

    const refused = await desktopTestServerConnection("http://10.255.0.45:8787", {
      platform: "darwin",
      probeLocalNetwork: async () => true,
      fetch: async () => {
        throw new TypeError("fetch failed", {
          cause: errnoError("ECONNREFUSED", "connect ECONNREFUSED 10.255.0.45:8787"),
        });
      },
    });
    expect(refused.ok).toBe(false);
    if (!refused.ok) expect(refused.code).toBe("offline");

    let publicProbes = 0;
    const publicFailure = await desktopTestServerConnection("https://bots.example.test", {
      platform: "darwin",
      probeLocalNetwork: async () => {
        publicProbes += 1;
        return true;
      },
      fetch: async () => {
        throw new TypeError("fetch failed", {
          cause: errnoError("EHOSTUNREACH"),
        });
      },
    });
    expect(publicProbes).toBe(0);
    expect(publicFailure.ok).toBe(false);
    if (!publicFailure.ok) expect(publicFailure.code).toBe("offline");

    let linuxProbes = 0;
    const linuxFailure = await desktopTestServerConnection("http://192.168.1.20:8787", {
      platform: "linux",
      probeLocalNetwork: async () => {
        linuxProbes += 1;
        return true;
      },
      fetch: async () => {
        throw new TypeError("fetch failed", {
          cause: errnoError("EHOSTUNREACH"),
        });
      },
    });
    expect(linuxProbes).toBe(0);
    expect(linuxFailure.ok).toBe(false);
    if (!linuxFailure.ok) expect(linuxFailure.code).toBe("offline");
  });

  test("declares macOS local network usage description, Bonjour services, and settings deep-link", () => {
    const pkg = JSON.parse(
      readFileSync(resolve(import.meta.dir, "../../package.json"), "utf8")
    ) as {
      build?: { mac?: { extendInfo?: Record<string, unknown> } };
    };
    const extendInfo = pkg.build?.mac?.extendInfo ?? {};
    expect(typeof extendInfo.NSLocalNetworkUsageDescription).toBe("string");
    expect((extendInfo.NSLocalNetworkUsageDescription as string).length).toBeGreaterThan(0);
    expect(extendInfo.NSBonjourServices).toEqual(["_http._tcp", "_https._tcp"]);
    expect(LOCAL_NETWORK_SETTINGS_URL).toBe(
      "x-apple.systempreferences:com.apple.preference.security?Privacy_LocalNetwork"
    );
  });
});
