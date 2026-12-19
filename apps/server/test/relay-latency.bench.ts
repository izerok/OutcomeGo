// Throwaway latency benchmark for the desktop <-> server machine relay.
// Uses the real MachineRelay and the real DesktopMachineEnrollment; only the network
// (RTT, uplink bandwidth), per-request database cost and the local bridge are simulated.
// Run: bun apps/server/test/relay-latency.bench.ts
import { MachineRelay } from "../src/machine-relay";
import { DesktopMachineEnrollment } from "../../desktop/src/main/host/machine-enrollment";

const MACHINE = "bench-machine";
const sleep = (ms: number) => (ms > 0 ? new Promise<void>((r) => setTimeout(r, ms)) : Promise.resolve());

interface Scenario {
  name: string;
  rttMs: number;
  dbMs: number; // server-side cost added to every channel request (authenticate) and every poll (heartbeat)
  responseBytes: number; // what the desktop returns for the action
  uplinkBytesPerSec: number; // 0 = unlimited
  localMs: number; // simulated local work (capture / input)
  gapMs: number; // idle time between consecutive actions (agent think time)
}

async function run(scenario: Scenario, iterations: number) {
  const relay = new MachineRelay();
  const bridge = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch() {
      await sleep(scenario.localMs);
      return new Response(new Uint8Array(scenario.responseBytes).fill(97), {
        headers: { "content-type": "application/octet-stream" },
      });
    },
  });

  let connectionId = "";
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/machines/enroll"))
        return Response.json({ machineId: MACHINE, credential: "secret" });
      const channel = pathname.replace(/^\/api\/v0\/machines\/channel/, "");
      if (channel === pathname) return new Response("nf", { status: 404 });
      const trace = (e: string) => { if (process.env.BENCH_TRACE) console.log(`  t=${(performance.now() - (globalThis as any).__t0).toFixed(0).padStart(5)}ms  ${e}`); };
      (globalThis as any).__trace = trace;
      await sleep(scenario.dbMs); // authenticate()
      if (channel.startsWith("/requests")) trace(`server received ${channel.split("/").pop()} request`);
      if (channel === "/connect") {
        connectionId = relay.connect(MACHINE).connectionId;
        return Response.json({ connectionId });
      }
      if (channel === "/disconnect") {
        relay.disconnect(MACHINE, request.headers.get("x-outcomego-connection-id") ?? "");
        return new Response(null, { status: 204 });
      }
      const cid = request.headers.get("x-outcomego-connection-id") ?? "";
      if (channel === "/poll") {
        const input = (await request.json()) as { active: string[] };
        await sleep(scenario.dbMs); // heartbeat() write
        const result = await relay.poll(MACHINE, cid, input.active, request.signal);
        trace(`poll returns requests=${result.requests.length} cancelled=${result.cancelled.length}`);
        return Response.json(result);
      }
      const op = channel.match(/^\/requests\/([\da-f-]{36})\/(body|response|failure)$/i);
      if (op?.[2] === "body") return relay.body(MACHINE, cid, op[1]!);
      if (op?.[2] === "response") return relay.respond(MACHINE, cid, op[1]!, request);
      return new Response("nf", { status: 404 });
    },
  });

  const owd = scenario.rttMs / 2;
  const wanFetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    // The local bridge is on this machine: it must not pay the simulated WAN latency.
    if (String(input).startsWith(`http://127.0.0.1:${bridge.port}`)) return fetch(input, init);
    const label = String(input).split("/").slice(-2).join("/");
    const at = () => (performance.now() - ((globalThis as any).__t0 ?? 0)).toFixed(0);
    if (process.env.BENCH_TRACE && !label.includes("poll")) console.log(`    [client] ${label} begins t=${at()}`);
    await sleep(owd);
    let next = init;
    if (scenario.uplinkBytesPerSec && init?.body && typeof init.body !== "string") {
      const bytes = new Uint8Array(await new Response(init.body as ReadableStream).arrayBuffer());
      await sleep((bytes.byteLength / scenario.uplinkBytesPerSec) * 1000);
      next = { ...init, body: bytes, duplex: undefined } as unknown as RequestInit;
    }
    const response = await fetch(input, next);
    if (process.env.BENCH_TRACE && !label.includes("poll")) console.log(`    [client] ${label} real fetch done t=${at()}`);
    await sleep(owd);
    if (process.env.BENCH_TRACE && !label.includes("poll")) console.log(`    [client] ${label} returned to caller t=${at()}`);
    return response;
  }) as typeof fetch;

  const desktop = new DesktopMachineEnrollment({
    machineId: MACHINE,
    localUrl: `http://127.0.0.1:${bridge.port}`,
    localToken: "local",
    getToken: async () => "token",
    getIdentity: async () => ({ label: "bench" }),
    fetch: wanFetch,
  });
  desktop.configure(`http://127.0.0.1:${server.port}`);
  for (let i = 0; i < 400 && !relay.connected(MACHINE); i++) await sleep(25);
  if (!relay.connected(MACHINE)) throw new Error("desktop never connected");
  await sleep(scenario.rttMs * 2 + 100); // let the first poll become the parked long poll

  const action = JSON.stringify({ tool: "bench", botId: "b", callId: "c", arguments: { action: "click", x: 1, y: 2 } });
  const samples: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const started = performance.now();
    (globalThis as any).__t0 = started;
    if (process.env.BENCH_TRACE) console.log(`-- action ${i}`);
    const response = await relay.forward(
      MACHINE,
      "/v1/capabilities",
      new Request("http://desktop/v1/capabilities", { method: "POST", body: action, headers: { "content-type": "application/json" } }),
    );
    if (process.env.BENCH_TRACE) console.log(`  t=${(performance.now() - started).toFixed(0).padStart(5)}ms  caller has response headers`);
    const bytes = (await response.arrayBuffer()).byteLength;
    if (bytes !== scenario.responseBytes) throw new Error(`unexpected response size ${bytes}`);
    samples.push(performance.now() - started);
    await sleep(scenario.gapMs);
  }
  await desktop.stop();
  relay.close();
  bridge.stop(true);
  server.stop(true);
  const sorted = samples.slice(1).sort((a, b) => a - b); // drop the first (cold) sample
  const q = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
  return { p50: q(0.5), p95: q(0.95), min: sorted[0]! };
}

const KB = 1024;
const grid: Scenario[] = [];
for (const rttMs of [30, 80, 150]) {
  for (const [gapLabel, gapMs] of [["5ms", 5], ["agent", rttMs * 4 + 300]] as const)
    grid.push({ name: `ack/gap ${gapLabel}`, rttMs, dbMs: 4, responseBytes: 2 * KB, uplinkBytesPerSec: 0, localMs: 0, gapMs });
  for (const [label, bytes] of [["shot 300KB", 300 * KB], ["shot 1.2MB", 1200 * KB]] as const)
    grid.push({ name: label, rttMs, dbMs: 4, responseBytes: bytes, uplinkBytesPerSec: 2_500_000, localMs: 0, gapMs: rttMs * 4 + 800 });
}
if (process.env.BENCH_TRACE) grid.splice(0, grid.length, { name: "trace", rttMs: 80, dbMs: 4, responseBytes: 2 * KB, uplinkBytesPerSec: 0, localMs: 0, gapMs: 700 });
console.log("scenario          rtt(ms) db(ms) uplink     p50(ms)  p95(ms)  min(ms)");
for (const scenario of grid) {
  const result = await run(scenario, process.env.BENCH_TRACE ? 4 : 14);
  console.log(
    `${scenario.name.padEnd(17)} ${String(scenario.rttMs).padStart(6)} ${String(scenario.dbMs).padStart(6)} ` +
    `${(scenario.uplinkBytesPerSec ? "20Mbps" : "none").padEnd(9)} ${result.p50.toFixed(0).padStart(8)} ${result.p95.toFixed(0).padStart(8)} ${result.min.toFixed(0).padStart(8)}`,
  );
}
process.exit(0);
