import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScreenController } from "../../src/main/host/screen/controller";
import {
  ElectronScreenBackend,
  type ElectronScreenRuntime,
} from "../../src/main/host/screen/electron-capture";
import {
  NativeScreenInputClient,
  sanitizeAccessibilityElementInfo,
} from "../../src/main/host/screen/native-input";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const makeMockElectronRuntime = (): ElectronScreenRuntime => ({
  platform: "darwin",
  screen: {
    getPrimaryDisplay: () => ({
      id: 1,
      bounds: { x: 0, y: 0, width: 2560, height: 1440 },
      scaleFactor: 2,
    }),
    getAllDisplays: () => [
      { id: 1, bounds: { x: 0, y: 0, width: 2560, height: 1440 }, scaleFactor: 2 },
    ],
  },
  desktopCapturer: {
    getSources: async ({ thumbnailSize }) => [
      {
        display_id: "1",
        thumbnail: {
          isEmpty: () => false,
          getSize: () => thumbnailSize,
          resize: ({ width, height }) => ({
            getSize: () => ({ width, height }),
            resize: () => {
              throw new Error("unexpected resize");
            },
            toJPEG: () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
          }),
          toJPEG: () => new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
        },
      },
    ],
  },
  systemPreferences: {
    getMediaAccessStatus: () => "granted",
    isTrustedAccessibilityClient: () => true,
  },
});

async function writeFakeHelper(scriptBody: string): Promise<{ dir: string; scriptPath: string; logPath: string }> {
  const dir = await mkdtemp(join(tmpdir(), "outcomego-fake-screen-input-"));
  tempDirs.push(dir);
  const scriptPath = join(dir, "fake-helper.ts");
  const logPath = join(dir, "events.jsonl");
  await writeFile(
    scriptPath,
    `import { appendFileSync } from "node:fs";
const LOG_PATH = ${JSON.stringify(logPath)};
const log = (entry: unknown) => appendFileSync(LOG_PATH, JSON.stringify(entry) + "\\n");
const emit = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\\n");
${scriptBody}
`,
    "utf8"
  );
  return { dir, scriptPath, logPath };
}

test("JSON-line protocol executes Drive commands, handles chunked stdout, and releases all on EOF/dispose", async () => {
  const { scriptPath, logPath } = await writeFakeHelper(`
    let buffer = "";
    emit({ type: "ready", protocolVersion: 1 });
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      buffer += chunk;
      while (true) {
        const nl = buffer.indexOf("\\n");
        if (nl < 0) break;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const cmd = JSON.parse(line);
        log(cmd);
        if (cmd.command === "click") {
          // Send response split across two chunks to verify line framing.
          const raw = JSON.stringify({ type: "response", id: cmd.id, ok: true }) + "\\n";
          process.stdout.write(raw.slice(0, 12));
          setTimeout(() => process.stdout.write(raw.slice(12)), 10);
          continue;
        }
        emit({ type: "response", id: cmd.id, ok: true, result: { echoed: cmd.command } });
      }
    });
    process.stdin.on("end", () => {
      log({ event: "eof_release_all" });
      process.exit(0);
    });
  `);

  const client = new NativeScreenInputClient({
    command: [process.execPath, scriptPath],
  });

  expect(await client.setMonitoring(true)).toBe(true);
  await client.inject({ action: "click", x: 120, y: 340, button: "left", count: 2 });
  await client.inject({ action: "move", x: 50, y: 60 });
  await client.inject({
    action: "drag",
    path: [
      { x: 10, y: 10 },
      { x: 90, y: 90 },
    ],
  });
  await client.inject({ action: "type", text: "hello" });
  await client.inject({ action: "key", key: "meta+c" });
  await client.inject({ action: "scroll", x: 50, y: 60, direction: "down", amount: 3 });
  await client.releaseAll();

  expect(client.isRunning()).toBe(true);
  client.dispose();

  // Wait for fake child to process EOF releaseAll and exit.
  await Bun.sleep(100);
  expect(client.isRunning()).toBe(false);

  const lines = (await readFile(logPath, "utf8"))
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  expect(lines.map((l) => l.command ?? l.event)).toEqual([
    "watch",
    "click",
    "move",
    "drag",
    "type",
    "key",
    "scroll",
    "releaseAll",
    "releaseAll",
    "eof_release_all",
  ]);
});

test("when input monitor cannot be installed, Drive actions fail with input_monitor_unavailable while screenshots still work", async () => {
  const { scriptPath } = await writeFakeHelper(`
    let buffer = "";
    emit({ type: "ready", protocolVersion: 1 });
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      buffer += chunk;
      while (true) {
        const nl = buffer.indexOf("\\n");
        if (nl < 0) break;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const cmd = JSON.parse(line);
        if (cmd.command === "watch" && cmd.active) {
          emit({
            type: "response",
            id: cmd.id,
            ok: false,
            code: "input_monitor_unavailable",
            error: "Cannot create CGEventTap without permission",
          });
          continue;
        }
        emit({ type: "response", id: cmd.id, ok: true });
      }
    });
    process.stdin.on("end", () => process.exit(0));
  `);

  const driver = new NativeScreenInputClient({
    command: [process.execPath, scriptPath],
  });
  const backend = new ElectronScreenBackend({
    runtimeLoader: async () => makeMockElectronRuntime(),
    inputDriver: driver,
  });
  const controller = new ScreenController({
    backend,
    machineId: "mac-no-tap",
    getLabel: () => "MacBook Pro",
    settleMs: 0,
  });

  // Screenshot succeeds even when monitor installation failed.
  const shot = await controller.execute({ botId: "bot-1", input: { action: "screenshot" } });
  expect(shot.kind).toBe("image");

  // Drive action is rejected with input_monitor_unavailable.
  await expect(
    controller.execute({ botId: "bot-1", input: { action: "click", x: 100, y: 100 } })
  ).rejects.toThrow("input_monitor_unavailable");

  controller.dispose();
  backend.dispose();
});

test("end-to-end takeover threshold (24pt), injected event filtering, and Escx2 emergency stop over fake subprocess", async () => {
  const { scriptPath, logPath } = await writeFakeHelper(`
    let buffer = "";
    let pendingClickId: string | null = null;
    emit({ type: "ready", protocolVersion: 1 });
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      buffer += chunk;
      while (true) {
        const nl = buffer.indexOf("\\n");
        if (nl < 0) break;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const cmd = JSON.parse(line);
        log(cmd);
        if (cmd.command === "click" && cmd.x === 200) {
          // Simulate injected move + small trackpad jitter (< 24pt): must NOT trigger takeover.
          emit({ type: "userInput", kind: "mouseMove", dx: 200, dy: 200, injected: true });
          emit({ type: "userInput", kind: "mouseMove", dx: 10, dy: 0, injected: false });
          emit({ type: "userInput", kind: "mouseMove", dx: 10, dy: 0, injected: false });
          emit({ type: "response", id: cmd.id, ok: true });
          continue;
        }
        if (cmd.command === "click" && cmd.x === 400) {
          // Hold command open and emit real movement exceeding 24pt threshold.
          pendingClickId = cmd.id;
          setTimeout(() => {
            emit({ type: "userInput", kind: "mouseMove", dx: 14, dy: 0, injected: false });
            emit({ type: "userInput", kind: "mouseMove", dx: 12, dy: 0, injected: false });
          }, 15);
          continue;
        }
        if (cmd.command === "click" && cmd.x === 600) {
          // Hold command open and emit native escapeTwice event.
          pendingClickId = cmd.id;
          setTimeout(() => {
            emit({ type: "escapeTwice" });
          }, 15);
          continue;
        }
        if (cmd.command === "releaseAll") {
          if (pendingClickId) {
            emit({ type: "response", id: pendingClickId, ok: true });
            pendingClickId = null;
          }
          emit({ type: "response", id: cmd.id, ok: true });
          continue;
        }
        emit({ type: "response", id: cmd.id, ok: true });
      }
    });
    process.stdin.on("end", () => process.exit(0));
  `);

  const driver = new NativeScreenInputClient({
    command: [process.execPath, scriptPath],
  });
  const backend = new ElectronScreenBackend({
    runtimeLoader: async () => makeMockElectronRuntime(),
    inputDriver: driver,
  });
  const controller = new ScreenController({
    backend,
    machineId: "mac-proto",
    getLabel: () => "MacBook Pro",
    settleMs: 0,
    takeoverMoveThreshold: 24,
  });

  // Take initial screenshot (1280x720 mapping to 2560x1440 points => x*2).
  await controller.execute({ botId: "bot-1", input: { action: "screenshot" } });

  // Frame x=100 -> global x=200: injected move + 20pt jitter succeeds without takeover.
  const okRes = await controller.execute({
    botId: "bot-1",
    input: { action: "click", x: 100, y: 100 },
  });
  expect(okRes.kind).toBe("image");

  // Frame x=200 -> global x=400: 26pt real movement triggers user_took_over + releaseAll + frame invalidation.
  await expect(
    controller.execute({ botId: "bot-1", input: { action: "click", x: 200, y: 100 } })
  ).rejects.toThrow("user_took_over");
  await expect(
    controller.execute({ botId: "bot-1", input: { action: "click", x: 100, y: 100 } })
  ).rejects.toThrow("screenshot_required");

  // Retake screenshot, then trigger native escapeTwice during Drive action.
  await controller.execute({ botId: "bot-1", input: { action: "screenshot" } });
  await expect(
    controller.execute({ botId: "bot-1", input: { action: "click", x: 300, y: 100 } })
  ).rejects.toThrow("user_stopped");
  expect(controller.state()).toBe("stopped");

  controller.dispose();
  backend.dispose();
  await Bun.sleep(80);

  const commands = (await readFile(logPath, "utf8"))
    .trim()
    .split("\n")
    .map((l) => (JSON.parse(l) as { command?: string }).command);
  expect(commands.filter((c) => c === "releaseAll").length).toBeGreaterThanOrEqual(2);
});

test("unexpected helper crash rejects in-flight command and surfaces protocol error", async () => {
  const { scriptPath } = await writeFakeHelper(`
    let buffer = "";
    emit({ type: "ready", protocolVersion: 1 });
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      buffer += chunk;
      while (true) {
        const nl = buffer.indexOf("\\n");
        if (nl < 0) break;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const cmd = JSON.parse(line);
        if (cmd.command === "watch") {
          emit({ type: "response", id: cmd.id, ok: true });
          continue;
        }
        // Crash immediately on inject.
        process.exit(137);
      }
    });
  `);

  const protocolErrors: Array<{ code: string; message: string }> = [];
  const client = new NativeScreenInputClient({
    command: [process.execPath, scriptPath],
    onProtocolError: (err) => protocolErrors.push(err),
  });

  await client.setMonitoring(true);
  await expect(client.inject({ action: "type", text: "crash" })).rejects.toThrow(
    "input_helper_exited"
  );
  expect(client.isRunning()).toBe(false);
  expect(protocolErrors.some((e) => e.code === "input_helper_exited")).toBe(true);
  client.dispose();
});

test("sanitizeAccessibilityElementInfo strips password/value fields and marks AXSecureTextField secure", () => {
  const sanitized = sanitizeAccessibilityElementInfo({
    role: "AXSecureTextField",
    subrole: "AXSecureTextField",
    title: "Password",
    value: "super-secret-password",
    text: "super-secret-password",
    appName: "Safari",
  });
  expect(sanitized).toEqual({
    role: "AXSecureTextField",
    subrole: "AXSecureTextField",
    title: "Password",
    appName: "Safari",
    secure: true,
  });
  expect(JSON.stringify(sanitized)).not.toContain("super-secret-password");
});

test("after helper crashes unexpectedly, ScreenController resets monitoringActive and refuses unmonitored click injection", async () => {
  const { scriptPath, logPath } = await writeFakeHelper(`
    import { existsSync, writeFileSync } from "node:fs";
    const FLAG_PATH = LOG_PATH + ".crashed";
    const isSecondRun = existsSync(FLAG_PATH);
    let buffer = "";
    emit({ type: "ready", protocolVersion: 1 });
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      buffer += chunk;
      while (true) {
        const nl = buffer.indexOf("\\n");
        if (nl < 0) break;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const cmd = JSON.parse(line);
        log({ run: isSecondRun ? 2 : 1, command: cmd.command });
        if (cmd.command === "watch" && cmd.active) {
          if (isSecondRun) {
            emit({
              type: "response",
              id: cmd.id,
              ok: false,
              code: "input_monitor_unavailable",
              error: "Cannot reinstall monitor after crash",
            });
            continue;
          }
          emit({ type: "response", id: cmd.id, ok: true });
          // Crash shortly after watch succeeds (simulating unexpected helper termination).
          writeFileSync(FLAG_PATH, "1");
          setTimeout(() => process.exit(137), 20);
          continue;
        }
        emit({ type: "response", id: cmd.id, ok: true });
      }
    });
    process.stdin.on("end", () => process.exit(0));
  `);

  const driver = new NativeScreenInputClient({
    command: [process.execPath, scriptPath],
  });
  const backend = new ElectronScreenBackend({
    runtimeLoader: async () => makeMockElectronRuntime(),
    inputDriver: driver,
  });
  const controller = new ScreenController({
    backend,
    machineId: "mac-crash-guard",
    getLabel: () => "MacBook Pro",
    settleMs: 0,
  });

  try {
    // First screenshot succeeds and activates monitoring on run #1.
    const shot = await controller.execute({ botId: "bot-1", input: { action: "screenshot" } });
    expect(shot.kind).toBe("image");

    // Wait for helper process #1 to crash.
    const started = Date.now();
    while (driver.isRunning()) {
      if (Date.now() - started > 2_000) throw new Error("Timed out waiting for helper crash");
      await Bun.sleep(10);
    }

    // Direct injection on crashed/unmonitored driver must also refuse without respawning an unmonitored helper.
    await expect(
      backend.inject({ action: "click", x: 100, y: 100 })
    ).rejects.toThrow("input_monitor_unavailable");

    // Subsequent Drive click through ScreenController must refuse because monitoring was lost and cannot be reinstalled.
    await expect(
      controller.execute({ botId: "bot-1", input: { action: "click", x: 100, y: 100 } })
    ).rejects.toThrow("input_monitor_unavailable");

    const entries = (await readFile(logPath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { run: number; command: string });
    // Helper must never have received a click command without active monitoring.
    expect(entries.some((entry) => entry.command === "click")).toBe(false);
  } finally {
    controller.dispose();
    backend.dispose();
  }
});

test("axList helper protocol forwards app and limits and strips secure subrole metadata", async () => {
  const { scriptPath } = await writeFakeHelper(`
    emit({ type: "ready", protocolVersion: 1 });
    for await (const line of console) {
      const cmd = JSON.parse(line);
      if (cmd.command === "axList" && cmd.app === "Browser" && cmd.maxItems === 40 && cmd.bounds.width === 2560) {
        emit({ type: "response", id: cmd.id, ok: true, result: { items: [{
          role: "AXTextField", subrole: "AXSecureTextField", title: "secret", value: "secret",
          x: 100, y: 80, width: 40, height: 20
        }] } });
      } else emit({ type: "response", id: cmd.id, ok: false, code: "invalid_arguments" });
    }
  `);
  const backend = new ElectronScreenBackend({
    runtimeLoader: async () => makeMockElectronRuntime(),
    inputDriver: new NativeScreenInputClient({ command: [process.execPath, scriptPath] }),
  });
  const controller = new ScreenController({ backend, machineId: "mac", getLabel: () => "Mac" });
  try {
    const result = await controller.listAccessibilityControls({ app: "Browser", maxItems: 80 });
    expect(result.items).toEqual([{
      idx: 0, role: "AXTextField", secure: true, x: 50, y: 40, width: 20, height: 10,
    }]);
  } finally {
    controller.dispose();
    backend.dispose();
  }
});

test.skipIf(process.platform !== "darwin")("releaseAll cancels a click queued behind a slow helper command", async () => {
  const dir = await mkdtemp(join(tmpdir(), "screen-queue-"));
  tempDirs.push(dir);
  // Exercise the real queue with CGEvent posting replaced so this test cannot operate the Mac.
  const source = (await readFile(join(import.meta.dir, "../../native/screen-input.swift"), "utf8"))
    .replaceAll("event.post(tap: .cghidEventTap)", 'emitJSON(["type": "injection"])')
    .replace('case "ping":', 'case "ping": emitJSON(["type": "busy"]); usleep(300000)')
    .replace("if CGEventSource.keyState(.combinedSessionState, key: mod)", "if false");
  expect(source).not.toContain(".post(tap:");
  await writeFile(join(dir, "main.swift"), source);
  const child = Bun.spawn(["xcrun", "swift", join(dir, "main.swift")], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  try {
    child.stdin.write(JSON.stringify({ id: "slow", command: "ping" }) + "\n");
    await child.stdin.flush();
    let output = "";
    let sent = false;
    for await (const chunk of child.stdout) {
      output += new TextDecoder().decode(chunk);
      const packets = output.split("\n").slice(0, -1).map(line => JSON.parse(line));
      const click = packets.find(p => p.id === "click");
      if (!sent && packets.some(p => p.type === "busy")) {
        sent = true;
        child.stdin.write(["click", "releaseAll"].map(command => JSON.stringify({ id: command, command })).join("\n") + "\n");
        await child.stdin.flush();
      }
      if (!click || !packets.some(p => p.id === "releaseAll")) continue;
      expect(click).toMatchObject({ ok: false, code: "cancelled" });
      expect(packets.some(p => p.id === "releaseAll" && p.ok)).toBe(true);
      expect(packets.some(p => p.type === "injection")).toBe(false);
      return;
    }
    throw new Error("No click response");
  } finally { child.kill(); }
}, 30000);
