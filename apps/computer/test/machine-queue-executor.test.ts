import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeToolExecutor } from "../src/native-tool-executor";

const winId = crypto.randomUUID();
const directId = crypto.randomUUID();
const bridgeIdempotencyKeys: Array<string | null> = [];
let directBridgeHits = 0;
const queued = {
  queued: true,
  jobId: "11111111-2222-3333-4444-555555555555",
  expiresAt: new Date(Date.now() + 24 * 3600_000).toISOString(),
  message: "节点离线，任务已排队，等节点上线后执行",
};

const server: ReturnType<typeof Bun.serve> = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request: Request): Response | Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path.startsWith("/direct-bridge/")) {
      directBridgeHits++;
      return Response.json({ ok: true });
    }
    if (path === "/api/v0/internal/machines") {
      return Response.json([
        {
          machineId: winId,
          label: "客厅 Windows",
          bridgeUrl: null,
          transport: "relay",
          enabled: true,
          connected: false,
          messages: "unavailable",
          platform: "win32",
          shellKind: "powershell",
          appVersion: "0.1.9",
          capabilities: {
            shell: true,
            files: true,
            browser: true,
            desktopControl: false,
            imessage: false,
            contacts: false,
            chromeImport: false,
          },
        },
        {
          machineId: directId,
          label: "直连弱节点",
          bridgeUrl: `${server.url.origin}/direct-bridge`,
          transport: "direct",
          enabled: true,
          connected: true,
          messages: "unavailable",
          platform: "linux",
          shellKind: "bash",
          appVersion: "0.1.9",
          capabilities: {
            shell: false,
            files: false,
            browser: false,
            desktopControl: false,
            imessage: false,
            contacts: false,
            chromeImport: false,
          },
        },
      ]);
    }
    if (path === "/api/v0/internal/machines/preferred") return Response.json({ machineId: winId });
    if (path.endsWith("/bridge/v1/shell") || path.endsWith("/bridge/v1/read")) {
      bridgeIdempotencyKeys.push(request.headers.get("idempotency-key"));
      return Response.json(queued, { status: 202 });
    }
    if (path.endsWith("/bridge/v1/capabilities")) {
      return Response.json(
        {
          error: {
            code: "capability_mismatch",
            message:
              "客厅 Windows 不支持导入 Chrome 登录状态（缺少 chromeImport 能力），任务未下发。可以改派到：书房 Mac。",
            details: { missingCapability: "chromeImport", machineId: winId, alternatives: [] },
          },
        },
        { status: 409 }
      );
    }
    return new Response(null, { status: 404 });
  },
});

const executor = new NativeToolExecutor({
  agentDir: mkdtempSync(join(tmpdir(), "outcomego-executor-test-")),
  controlToken: "fixture",
  serverUrl: server.url.origin,
});

afterAll(() => server.stop(true));

const textOf = (result: { content: Array<{ type: string; text?: string }> }) =>
  result.content.map((part) => part.text ?? "").join("\n");

describe("offline queue results reach the bot explicitly", () => {
  test("externalShell returns queued text with jobId and expiry, not a fake success", async () => {
    const result = await executor.externalShell({ command: "dir", machineId: winId } as any);
    const text = textOf(result as any);
    expect(text).toContain("已排队");
    expect(text).toContain(queued.jobId);
    expect(text).toContain("24 小时");
    expect(text).toContain("尚未执行");
    expect(result.details).toMatchObject({ queued: true, jobId: queued.jobId });
  });

  test("externalRead returns queued text", async () => {
    const result = await executor.externalRead({ path: "C:\\notes.txt", machineId: winId } as any);
    expect(textOf(result as any)).toContain(queued.jobId);
    expect(result.details).toMatchObject({ queued: true });
  });

  test("capability_mismatch refusal surfaces the human message", async () => {
    await expect(
      executor.desktopCapability("RequestCookieOriginApproval", crypto.randomUUID(), {})
    ).rejects.toThrow("不支持导入 Chrome 登录状态");
  });

  test("direct transport is capability-gated before any connection", async () => {
    const error = await executor
      .externalShell({ command: "ls", machineId: directId } as any)
      .catch((e) => e);
    expect(error.code).toBe("capability_mismatch");
    expect(error.message).toContain("直连弱节点");
    expect(error.message).toContain("不支持执行命令");
    expect(error.message).toContain("客厅 Windows");
    expect(error.details.missingCapability).toBe("shell");
    expect(error.details.alternatives[0].machineId).toBe(winId);
    expect(directBridgeHits).toBe(0);

    const readError = await executor
      .externalRead({ path: "/tmp/x", machineId: directId } as any)
      .catch((e) => e);
    expect(readError.details.missingCapability).toBe("files");
    expect(directBridgeHits).toBe(0);
  });

  test("hostFetch sends a stable idempotency key per tool call", async () => {
    bridgeIdempotencyKeys.length = 0;
    await executor.externalShell({ command: "dir", machineId: winId } as any, undefined, "call-1");
    await executor.externalShell({ command: "dir", machineId: winId } as any, undefined, "call-1");
    await executor.externalShell({ command: "dir", machineId: winId } as any);
    await executor.externalShell({ command: "dir", machineId: winId } as any);
    expect(bridgeIdempotencyKeys[0]).toBe("call:call-1");
    expect(bridgeIdempotencyKeys[1]).toBe("call:call-1");
    expect(bridgeIdempotencyKeys[2]).toStartWith("call:");
    expect(bridgeIdempotencyKeys[3]).toStartWith("call:");
    expect(bridgeIdempotencyKeys[2]).not.toBe(bridgeIdempotencyKeys[3]);
  });

  test("ListMachines carries platform, shellKind and capabilities", async () => {
    const result = await executor.listMachines();
    const parsed = JSON.parse(textOf(result as any));
    expect(parsed.machines[0]).toMatchObject({
      machineId: winId,
      platform: "win32",
      shellKind: "powershell",
      connected: false,
    });
    expect(parsed.machines[0].capabilities.imessage).toBe(false);
    expect(parsed.machines[0].capabilities.shell).toBe(true);
  });
});
