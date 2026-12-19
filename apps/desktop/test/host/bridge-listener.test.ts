import { afterEach, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import { isAddressInUseError, listenForHostBridge } from "../../src/main/host/bridge-listener";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          if (!server.listening) return resolve();
          server.close(() => resolve());
        })
    )
  );
});

describe("host bridge listener", () => {
  test("resolves after the server is listening", async () => {
    const server = createServer();
    servers.push(server);

    await expect(listenForHostBridge(server, 0)).resolves.toBe(server);
    expect(server.listening).toBe(true);
  });

  test("rejects a port collision instead of emitting an uncaught error", async () => {
    const first = createServer();
    const second = createServer();
    servers.push(first, second);
    await listenForHostBridge(first, 0);
    const address = first.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP listener");

    try {
      await listenForHostBridge(second, address.port);
      throw new Error("Expected the second listener to fail");
    } catch (error) {
      expect(isAddressInUseError(error)).toBe(true);
    }
  });

  test("rejects wildcard 0.0.0.0 bind when 127.0.0.1 already holds the port", async () => {
    const loopback = createServer();
    const wildcard = createServer();
    servers.push(loopback, wildcard);
    await listenForHostBridge(loopback, 0, "127.0.0.1");
    const address = loopback.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP listener");

    try {
      await listenForHostBridge(wildcard, address.port, "0.0.0.0");
      throw new Error("Expected wildcard listener to reject occupied loopback port");
    } catch (error) {
      expect(isAddressInUseError(error)).toBe(true);
    }
    expect(wildcard.listening).toBe(false);
  });

  test("rejects 127.0.0.1 bind when wildcard 0.0.0.0 already holds the port", async () => {
    const wildcard = createServer();
    const loopback = createServer();
    servers.push(wildcard, loopback);
    await listenForHostBridge(wildcard, 0, "0.0.0.0");
    const address = wildcard.address();
    if (!address || typeof address === "string") throw new Error("Expected a TCP listener");

    try {
      await listenForHostBridge(loopback, address.port, "127.0.0.1");
      throw new Error("Expected loopback listener to reject occupied wildcard port");
    } catch (error) {
      expect(isAddressInUseError(error)).toBe(true);
    }
    expect(loopback.listening).toBe(false);
  });
});
