import { createConnection } from "node:net";
import type { Server } from "node:http";

export const isAddressInUseError = (error: unknown): error is NodeJS.ErrnoException =>
  error instanceof Error && "code" in error && error.code === "EADDRINUSE";

const addressInUseError = (hostname: string, port: number): NodeJS.ErrnoException => {
  const error = new Error(
    `listen EADDRINUSE: address already in use ${hostname}:${port}`
  ) as NodeJS.ErrnoException;
  error.code = "EADDRINUSE";
  return error;
};

/**
 * On macOS/BSD, `0.0.0.0:port` and `127.0.0.1:port` can bind simultaneously without EADDRINUSE,
 * causing loopback requests to `127.0.0.1:port` to hit the wrong app instance (401 unauthorized).
 * Probe loopback before binding a fixed port so either bind order triggers EADDRINUSE reliably.
 */
const probeLoopbackInUse = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const done = (inUse: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(inUse);
    };
    socket.setTimeout(300, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });

export const listenForHostBridge = async (
  server: Server,
  port: number,
  hostname = "0.0.0.0"
): Promise<Server> => {
  if (
    port > 0 &&
    (hostname === "0.0.0.0" || hostname === "127.0.0.1" || hostname === "::" || hostname === "::1") &&
    (await probeLoopbackInUse(port))
  ) {
    throw addressInUseError(hostname, port);
  }
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve(server);
    };

    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, hostname);
  });
};
