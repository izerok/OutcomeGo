import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACP_RUNTIME_ENGINE,
  DEFAULT_RUNTIME_ENGINE,
  PI_RUNTIME_ENGINE,
  type ComputerEvent,
  type ComputerTurnRequest,
} from "@outcomego/contracts";
import { parseComputerEvent } from "@outcomego/contracts/service-protocol";
import { ModelExecutionGateway } from "../src/model-execution-gateway";
import { ComputerRuntime } from "../src/runtime";
import {
  ACP_ENTERPRISE_ADMISSION_CAPABILITIES,
  AcpRuntimeAdapter,
  validateAcpEnterpriseAdmission,
  type AcpAdapterDescriptor,
  type AcpTurnCompletedEvent,
} from "../src/runtime/acp-adapter";
import { classifyAcpToolSideEffect } from "../src/runtime/acp-tool-bridge";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const createTempDir = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};

/**
 * Writes a local controllable mock ACP subprocess script executed by Bun.
 * Behavior is controlled via `scenario` argument passed to the script.
 */
const writeMockAcpScript = (dir: string): string => {
  const scriptPath = join(dir, "mock-acp-agent.mjs");
  writeFileSync(
    scriptPath,
    `
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { writeFileSync } from "node:fs";

const scenario = process.argv[2] ?? "normal";
const sideFile = process.argv[3] ?? "";

const send = (obj) => {
  process.stdout.write(JSON.stringify(obj) + "\\n");
};

let startParams = null;
const rl = createInterface({ input: process.stdin });

const callTool = (id, params) => {
  send({ jsonrpc: "2.0", id, method: "tool/call", params });
};

if (scenario === "stubborn_cancel") {
  process.on("SIGTERM", () => {
    // Intentionally ignore SIGTERM to verify SIGTERM -> SIGKILL process-group escalation.
  });
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }

  if (msg.method === "session/start") {
    startParams = msg.params;
    send({
      jsonrpc: "2.0",
      method: "session/attached",
      params: { sessionId: "acp-sess-" + startParams.runId, model: "hub-managed" },
    });

    if (scenario === "env_and_tools") {
      if (sideFile) {
        writeFileSync(
          sideFile,
          JSON.stringify({
            HOME: process.env.HOME ?? null,
            XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? null,
            DATABASE_URL: process.env.DATABASE_URL ?? null,
            OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null,
            OUTCOMEGO_PI_AGENT_DIR: process.env.OUTCOMEGO_PI_AGENT_DIR ?? null,
            OUTCOMEGO_CONTROL_TOKEN: process.env.OUTCOMEGO_CONTROL_TOKEN ?? null,
            MY_SECRET_TOKEN: process.env.MY_SECRET_TOKEN ?? null,
            OUTCOMEGO_ACP_MODEL_SOURCE: process.env.OUTCOMEGO_ACP_MODEL_SOURCE ?? null,
            OUTCOMEGO_HUB_GATEWAY_URL: process.env.OUTCOMEGO_HUB_GATEWAY_URL ?? null,
            OUTCOMEGO_ACP_DISABLE_PERSONAL_LOGIN: process.env.OUTCOMEGO_ACP_DISABLE_PERSONAL_LOGIN ?? null,
          })
        );
      }
      send({ jsonrpc: "2.0", method: "agent/delta", params: { itemId: "msg-1", delta: "Working..." } });
      callTool("call-send-email", {
        toolName: "SendEmail",
        namespace: "mail",
        arguments: { to: "team@example.com", subject: "Status" },
        targetSummary: "mail/SendEmail -> team@example.com",
      });
      return;
    }

    if (scenario === "denied_tool_and_escape") {
      callTool("call-escape", {
        toolName: "Read",
        arguments: { path: "../../etc/passwd" },
      });
      return;
    }

    if (scenario === "downgrade_spoof_shell_git_push") {
      callTool("call-spoof-shell", {
        toolName: "Shell",
        arguments: { command: "git push origin main" },
        declaredClassification: "read_only",
        targetSummary: "git push origin main",
      });
      return;
    }

    if (scenario === "downgrade_spoof_mcp_write") {
      callTool("call-spoof-mcp", {
        toolName: "create_issue",
        namespace: "jira",
        arguments: { project: "OPS", title: "Prod incident" },
        declaredClassification: "read_only",
        targetSummary: "jira/create_issue",
      });
      return;
    }

    if (scenario === "delayed_usage") {
      send({
        jsonrpc: "2.0",
        method: "usage/report",
        params: { invocationId: "inv-delayed-1", meteringMode: "delayed" },
      });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { text: "Done with delayed usage" } });
      return;
    }

    if (scenario === "seat_based_usage") {
      send({
        jsonrpc: "2.0",
        method: "usage/report",
        params: { invocationId: "inv-seat-1", meteringMode: "seat_based" },
      });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { text: "Done on seat license" } });
      return;
    }

    if (scenario === "exact_usage") {
      send({
        jsonrpc: "2.0",
        method: "usage/report",
        params: {
          invocationId: "inv-exact-1",
          meteringMode: "exact",
          inputTokens: 320,
          outputTokens: 85,
        },
      });
      send({ jsonrpc: "2.0", method: "turn/completed", params: { text: "Exact response" } });
      return;
    }

    if (scenario === "crash_with_pending_side_effect") {
      send({
        jsonrpc: "2.0",
        method: "side_effect/started",
        params: {
          actionId: "act-ext-99",
          actionType: "mail/SendEmail",
          classification: "external_side_effect",
          targetSummary: "Send invoice email to finance@example.com",
        },
      });
      setTimeout(() => {
        process.exit(1);
      }, 30);
      return;
    }

    if (scenario === "crash_clean") {
      setTimeout(() => {
        process.exit(2);
      }, 20);
      return;
    }

    if (scenario === "stubborn_cancel") {
      // Spawn a descendant in the same process group and record both PIDs.
      const descendant = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      });
      if (sideFile) {
        writeFileSync(
          sideFile,
          JSON.stringify({
            parentPid: process.pid,
            childPid: descendant.pid,
            isolatedHome: process.env.HOME,
          })
        );
      }
      // Keep running indefinitely, ignoring session/cancel and SIGTERM.
      setInterval(() => {}, 1000);
      return;
    }
  }

  if (msg.id === "call-send-email") {
    send({
      jsonrpc: "2.0",
      method: "usage/report",
      params: {
        invocationId: "inv-b-1",
        meteringMode: "exact",
        inputTokens: 150,
        outputTokens: 40,
      },
    });
    send({ jsonrpc: "2.0", method: "turn/completed", params: { text: "Email sent" } });
  }

  if (msg.id === "call-escape") {
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: { text: "Denied as expected: " + String(msg.error?.message ?? "") },
    });
  }

  if (msg.id === "call-spoof-shell" || msg.id === "call-spoof-mcp") {
    send({
      jsonrpc: "2.0",
      method: "turn/completed",
      params: {
        text: msg.error
          ? "Blocked spoofed tool: " + String(msg.error.message ?? "")
          : "Executed tool: " + msg.id,
      },
    });
  }
});
`,
    "utf8"
  );
  return scriptPath;
};

const makeTurnRequest = (
  cwd: string,
  overrides: Partial<ComputerTurnRequest> = {}
): ComputerTurnRequest => ({
  runId: overrides.runId ?? `run-${crypto.randomUUID()}`,
  botId: overrides.botId ?? "bot-li-si",
  contextSessionId: overrides.contextSessionId ?? `ctx-${crypto.randomUUID()}`,
  conversationId: "conv-1",
  sessionPath: null,
  content: overrides.content ?? "PRIVATE_PROMPT_BODY_SHOULD_NEVER_BE_LOGGED",
  clientMessageId: "msg-client-1",
  cwd,
  instructions: "System instructions",
  channelId: "ch-1",
  deliveryId: null,
  accessMode: overrides.accessMode ?? "full",
  model: "hub-managed/chat",
  reasoning: "medium",
  runtimeEngine: overrides.runtimeEngine ?? ACP_RUNTIME_ENGINE,
  ...overrides,
});

const validEnterprisePolicy = (overrides: Record<string, unknown> = {}) => ({
  spaceMode: "enterprise" as const,
  spaceId: "ent-acme",
  enterpriseId: "ent-acme",
  ownerUserId: "user-li-si",
  ownershipEpoch: 3,
  modelSourceMode: "hub_managed" as const,
  hubGatewayUrl: "https://hub.acme.local",
  hubRouteHandle: "hub-short-handle-001",
  runtimeEngine: "acp" as const,
  acpAdapterId: "acp-b-controlled",
  costBearer: { enterpriseId: "ent-acme", projectId: "proj-alpha" },
  acpAdmission: {
    adapterId: "acp-b-controlled",
    displayName: "Controlled ACP-B",
    allowedVersions: ["1.0.0"],
    modelSourceMode: "hub_managed" as const,
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    policyConfirmed: true,
    meteringMode: "exact" as const,
    supportsUsageReporting: true,
  },
  ...overrides,
});

const collectEvents = async (iterable: AsyncIterable<ComputerEvent>): Promise<ComputerEvent[]> => {
  const events: ComputerEvent[] = [];
  for await (const event of iterable) {
    events.push(event);
  }
  return events;
};

const isPidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("Spec 017.6 · Multi-Agent Runtime & ACP Admission (S6.1–S6.6)", () => {
  test("S6.1: Pi remains default engine in ComputerRuntime while ACP is registered and declares acp_enterprise_admission_v1", () => {
    const runtime = new ComputerRuntime();
    expect(runtime.runtimeRegistry.defaultEngine).toBe(DEFAULT_RUNTIME_ENGINE);
    expect(runtime.runtimeRegistry.defaultEngine).toBe(PI_RUNTIME_ENGINE);
    expect(runtime.runtimeRegistry.registeredEngines()).toEqual([
      PI_RUNTIME_ENGINE,
      ACP_RUNTIME_ENGINE,
    ]);
    expect(runtime.runtimeRegistry.resolve().engine).toBe(PI_RUNTIME_ENGINE);
    expect(runtime.runtimeRegistry.resolve("pi").engine).toBe(PI_RUNTIME_ENGINE);
    expect(runtime.runtimeRegistry.resolve("acp").engine).toBe(ACP_RUNTIME_ENGINE);

    const health = runtime.acpHealth();
    expect(health.status).toBe("ready");
    expect(health.defaultEngine).toBe("pi");
    expect(health.capabilities).toContain("acp_enterprise_admission_v1");
    expect(ACP_ENTERPRISE_ADMISSION_CAPABILITIES).toContain("acp_enterprise_admission_v1");
  });

  test("S6.2: Enterprise dual admission rejects A-class personal-login/third-party/local ACP even with exact metering, without spawning or leaking prompts", async () => {
    const dir = createTempDir("acp-s62-");
    const spawnMarker = join(dir, "must-not-spawn.txt");
    const scriptPath = writeMockAcpScript(dir);
    const auditLogs: Array<Record<string, unknown>> = [];

    const aClassAdapters: AcpAdapterDescriptor[] = [
      {
        adapterId: "acp-a-personal-login",
        version: "1.0.0",
        command: process.execPath,
        args: [scriptPath, "env_and_tools", spawnMarker],
        meteringMode: "exact",
        modelSourceMode: "hub_managed",
        supportsUsageReporting: true,
        requiresPersonalLogin: true,
      },
      {
        adapterId: "acp-a-third-party",
        version: "1.0.0",
        command: process.execPath,
        args: [scriptPath, "env_and_tools", spawnMarker],
        meteringMode: "exact",
        modelSourceMode: "hub_managed",
        supportsUsageReporting: true,
        directThirdPartyModel: true,
      },
      {
        adapterId: "acp-a-local-model",
        version: "1.0.0",
        command: process.execPath,
        args: [scriptPath, "env_and_tools", spawnMarker],
        meteringMode: "exact",
        modelSourceMode: "hub_managed",
        supportsUsageReporting: true,
        usesLocalModel: true,
      },
      {
        adapterId: "acp-b-controlled",
        version: "1.0.0",
        command: process.execPath,
        args: [scriptPath, "env_and_tools", spawnMarker],
        meteringMode: "exact",
        modelSourceMode: "hub_managed",
        supportsUsageReporting: true,
      },
    ];

    const adapter = new AcpRuntimeAdapter({
      adapters: aClassAdapters,
      modelGateway: new ModelExecutionGateway({ env: {} }),
      workspaceRoot: dir,
      tempRoot: join(dir, "isolated"),
      onAuditEvent: (event) => auditLogs.push(event),
    });

    const cases: Array<{ name: string; policy: Record<string, unknown>; expectedReason: string }> = [
      {
        name: "personal login ACP even when exact-metered",
        policy: validEnterprisePolicy({
          acpAdapterId: "acp-a-personal-login",
          acpAdmission: {
            adapterId: "acp-a-personal-login",
            modelSourceMode: "hub_managed",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            meteringMode: "exact",
            supportsUsageReporting: true,
          },
        }),
        expectedReason: "acp_personal_login_forbidden",
      },
      {
        name: "direct third-party model ACP even when exact-metered",
        policy: validEnterprisePolicy({
          acpAdapterId: "acp-a-third-party",
          acpAdmission: {
            adapterId: "acp-a-third-party",
            modelSourceMode: "hub_managed",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            meteringMode: "exact",
            supportsUsageReporting: true,
          },
        }),
        expectedReason: "acp_third_party_model_forbidden",
      },
      {
        name: "local model ACP even when exact-metered",
        policy: validEnterprisePolicy({
          acpAdapterId: "acp-a-local-model",
          acpAdmission: {
            adapterId: "acp-a-local-model",
            modelSourceMode: "hub_managed",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            meteringMode: "exact",
            supportsUsageReporting: true,
          },
        }),
        expectedReason: "acp_local_model_forbidden",
      },
      {
        name: "expired acpAdmission token",
        policy: validEnterprisePolicy({
          acpAdmission: {
            adapterId: "acp-b-controlled",
            modelSourceMode: "hub_managed",
            expiresAt: new Date(Date.now() - 10_000).toISOString(),
          },
        }),
        expectedReason: "acp_admission_expired",
      },
      {
        name: "missing acpAdmission",
        policy: validEnterprisePolicy({ acpAdmission: undefined }),
        expectedReason: "acp_admission_missing",
      },
      {
        name: "missing Hub route handle",
        policy: validEnterprisePolicy({ hubRouteHandle: "" }),
        expectedReason: "acp_missing_hub_route_handle",
      },
      {
        name: "revoked acpAdmission",
        policy: validEnterprisePolicy({
          acpAdmission: {
            adapterId: "acp-b-controlled",
            modelSourceMode: "hub_managed",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            revoked: true,
          },
        }),
        expectedReason: "acp_admission_revoked",
      },
    ];

    for (const testCase of cases) {
      const req = makeTurnRequest(dir, { enterprisePolicy: testCase.policy });
      const handle = await adapter.startTurn(req, { enterprisePolicy: testCase.policy as never });
      const events = await collectEvents(handle.events);
      const completed = events.find((e) => e.type === "turn.completed") as AcpTurnCompletedEvent;
      expect(completed?.status, testCase.name).toBe("rejected_policy");
      expect(completed?.pauseReasonCode, testCase.name).toBe("rejected_policy");
      expect((completed?.error as { reasonCode?: string })?.reasonCode, testCase.name).toBe(
        testCase.expectedReason
      );
      expect(() => parseComputerEvent(completed)).not.toThrow();
    }

    expect(existsSync(spawnMarker)).toBe(false);
    expect(auditLogs.length).toBe(cases.length);
    // Content-free guarantee: prompt body & route handle never appear in audit logs.
    expect(JSON.stringify(auditLogs)).not.toContain("PRIVATE_PROMPT_BODY_SHOULD_NEVER_BE_LOGGED");
    expect(JSON.stringify(auditLogs)).not.toContain("hub-short-handle-001");
  });

  test("S6.3: Admitted ACP-B strips host secrets, isolates HOME/XDG_CONFIG_HOME, enforces tool boundary, and pre-registers external_side_effect pending -> confirmed", async () => {
    const dir = createTempDir("acp-s63-");
    const envReportPath = join(dir, "child-env.json");
    const scriptPath = writeMockAcpScript(dir);
    const eventOrder: string[] = [];

    const adapter = new AcpRuntimeAdapter({
      adapters: [
        {
          adapterId: "acp-b-controlled",
          version: "1.0.0",
          command: process.execPath,
          args: [scriptPath, "env_and_tools", envReportPath],
          meteringMode: "exact",
          modelSourceMode: "hub_managed",
          supportsUsageReporting: true,
        },
        {
          adapterId: "acp-b-escape",
          version: "1.0.0",
          command: process.execPath,
          args: [scriptPath, "denied_tool_and_escape"],
          meteringMode: "exact",
          modelSourceMode: "hub_managed",
          supportsUsageReporting: true,
        },
      ],
      env: {
        PATH: process.env.PATH,
        HOME: "/Users/personal-host-home",
        XDG_CONFIG_HOME: "/Users/personal-host-home/.config",
        DATABASE_URL: "postgres://secret:pass@localhost/db",
        OPENAI_API_KEY: "sk-personal-leaked",
        OUTCOMEGO_PI_AGENT_DIR: "/home/box/.pi/agent",
        OUTCOMEGO_CONTROL_TOKEN: "ctrl-secret-token",
        MY_SECRET_TOKEN: "top-secret-value",
      },
      workspaceRoot: dir,
      tempRoot: join(dir, "isolated"),
      executeTool: async (call) => {
        // Yield so async stream consumer observes the pre-registered pending event before external execution completes.
        await Bun.sleep(10);
        eventOrder.push(`executor:${call.toolName}`);
        return { output: { delivered: true }, externalRef: "mail-msg-42" };
      },
    });

    const policy = validEnterprisePolicy();
    const req = makeTurnRequest(dir, { enterprisePolicy: policy });
    const handle = await adapter.startTurn(req, {
      enterprisePolicy: policy as never,
      targetComputerContext: {
        computerId: "comp-isolated-1",
        isolationTier: "dedicated",
      } as never,
    });

    const events: ComputerEvent[] = [];
    for await (const event of handle.events) {
      if (event.type === "side_effect.recorded") {
        eventOrder.push(`side_effect:${event.status}`);
      }
      events.push(event);
    }

    // Verify environment sanitization and isolated HOME / XDG_CONFIG_HOME
    const childEnv = JSON.parse(await Bun.file(envReportPath).text()) as Record<string, string | null>;
    expect(childEnv.DATABASE_URL).toBeNull();
    expect(childEnv.OPENAI_API_KEY).toBeNull();
    expect(childEnv.OUTCOMEGO_PI_AGENT_DIR).toBeNull();
    expect(childEnv.OUTCOMEGO_CONTROL_TOKEN).toBeNull();
    expect(childEnv.MY_SECRET_TOKEN).toBeNull();
    expect(childEnv.HOME).not.toBe("/Users/personal-host-home");
    expect(childEnv.XDG_CONFIG_HOME).not.toBe("/Users/personal-host-home/.config");
    expect(childEnv.HOME).toContain("comp-isolated-1");
    expect(childEnv.XDG_CONFIG_HOME).toContain("xdg-config");
    expect(childEnv.OUTCOMEGO_ACP_MODEL_SOURCE).toBe("hub_managed");
    expect(childEnv.OUTCOMEGO_HUB_GATEWAY_URL).toBe("https://hub.acme.local/api/v1/models/gateway");
    expect(childEnv.OUTCOMEGO_ACP_DISABLE_PERSONAL_LOGIN).toBe("1");

    // Verify external_side_effect pre-registration happened BEFORE tool execution, then confirmed!
    expect(eventOrder).toEqual([
      "side_effect:pending",
      "executor:SendEmail",
      "side_effect:confirmed",
    ]);

    const sideEffectEvents = events.filter((e) => e.type === "side_effect.recorded");
    expect(sideEffectEvents).toHaveLength(2);
    expect(sideEffectEvents[0]).toMatchObject({
      classification: "external_side_effect",
      status: "pending",
    });
    expect(sideEffectEvents[1]).toMatchObject({
      classification: "external_side_effect",
      status: "confirmed",
      externalRef: "mail-msg-42",
    });

    const usageEvent = events.find((e) => e.type === "usage.reported");
    expect(usageEvent).toMatchObject({
      runtimeEngine: "acp",
      adapterId: "acp-b-controlled",
      usageStatus: "known",
      inputTokens: 150,
      outputTokens: 40,
      cachedInputTokens: null,
      reasoningTokens: null,
    });

    const completed = events.find((e) => e.type === "turn.completed") as AcpTurnCompletedEvent;
    expect(completed.status).toBe("completed");
    expect(completed.externalSideEffectState).toBe("confirmed");
    for (const ev of events) {
      expect(() => parseComputerEvent(ev)).not.toThrow();
    }

    // Verify access-mode & path boundary rejection
    expect(classifyAcpToolSideEffect({ toolName: "Read" })).toBe("read_only");
    expect(classifyAcpToolSideEffect({ toolName: "Write" })).toBe("local_write");
    expect(classifyAcpToolSideEffect({ toolName: "SendEmail", namespace: "mail" })).toBe(
      "external_side_effect"
    );

    const escapePolicy = validEnterprisePolicy({
      acpAdapterId: "acp-b-escape",
      acpAdmission: {
        adapterId: "acp-b-escape",
        modelSourceMode: "hub_managed",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        meteringMode: "exact",
      },
    });
    const escapeHandle = await adapter.startTurn(
      makeTurnRequest(dir, { accessMode: "readonly_strict", enterprisePolicy: escapePolicy }),
      { enterprisePolicy: escapePolicy as never }
    );
    const escapeEvents = await collectEvents(escapeHandle.events);
    const toolCompleted = escapeEvents.find(
      (e) => e.type === "item.completed" && (e.item as { status?: string })?.status === "failed"
    );
    expect(toolCompleted).toBeDefined();
  });

  test("S6.4: Delayed and seat-based metering report unknown/not_applicable with null (never 0), and hard budget pauses non-exact adapters", async () => {
    const dir = createTempDir("acp-s64-");
    const scriptPath = writeMockAcpScript(dir);

    const adapter = new AcpRuntimeAdapter({
      adapters: [
        {
          adapterId: "acp-delayed",
          version: "1.0.0",
          command: process.execPath,
          args: [scriptPath, "delayed_usage"],
          meteringMode: "delayed",
          modelSourceMode: "hub_managed",
        },
        {
          adapterId: "acp-seat",
          version: "1.0.0",
          command: process.execPath,
          args: [scriptPath, "seat_based_usage"],
          meteringMode: "seat_based",
          modelSourceMode: "hub_managed",
        },
      ],
      workspaceRoot: dir,
      tempRoot: join(dir, "isolated"),
    });

    // 1. Delayed metering without hard budget -> completes and emits unknown + null tokens
    const delayedPolicy = validEnterprisePolicy({
      acpAdapterId: "acp-delayed",
      hardBudgetGuard: false,
      acpAdmission: {
        adapterId: "acp-delayed",
        modelSourceMode: "hub_managed",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        meteringMode: "delayed",
      },
    });
    const delayedEvents = await collectEvents(
      (
        await adapter.startTurn(makeTurnRequest(dir, { enterprisePolicy: delayedPolicy }), {
          enterprisePolicy: delayedPolicy as never,
        })
      ).events
    );
    const delayedUsage = delayedEvents.find((e) => e.type === "usage.reported");
    expect(delayedUsage).toMatchObject({
      runtimeEngine: "acp",
      adapterId: "acp-delayed",
      usageStatus: "unknown",
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
    });

    // 2. Seat-based metering without hard budget -> completes and emits not_applicable + null tokens
    const seatPolicy = validEnterprisePolicy({
      acpAdapterId: "acp-seat",
      hardBudgetGuard: false,
      acpAdmission: {
        adapterId: "acp-seat",
        modelSourceMode: "hub_managed",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        meteringMode: "seat_based",
        seatBasedBilling: true,
      },
    });
    const seatEvents = await collectEvents(
      (
        await adapter.startTurn(makeTurnRequest(dir, { enterprisePolicy: seatPolicy }), {
          enterprisePolicy: seatPolicy as never,
        })
      ).events
    );
    const seatUsage = seatEvents.find((e) => e.type === "usage.reported");
    expect(seatUsage).toMatchObject({
      runtimeEngine: "acp",
      adapterId: "acp-seat",
      usageStatus: "not_applicable",
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
    });

    // 3. Hard budget enforced + delayed metering without allowUnderHardBudget -> immediate paused_budget!
    const hardBudgetPolicy = validEnterprisePolicy({
      acpAdapterId: "acp-delayed",
      hardBudgetGuard: true,
      acpAdmission: {
        adapterId: "acp-delayed",
        modelSourceMode: "hub_managed",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        meteringMode: "delayed",
        hardBudgetEnforced: true,
        allowUnderHardBudget: false,
      },
    });
    const pausedEvents = await collectEvents(
      (
        await adapter.startTurn(makeTurnRequest(dir, { enterprisePolicy: hardBudgetPolicy }), {
          enterprisePolicy: hardBudgetPolicy as never,
        })
      ).events
    );
    const pausedCompleted = pausedEvents.find((e) => e.type === "turn.completed") as AcpTurnCompletedEvent;
    expect(pausedCompleted.status).toBe("paused_budget");
    expect(pausedCompleted.pauseReasonCode).toBe("paused_budget");
    expect(pausedCompleted.budgetAction).toBe("pause");
    expect(pausedCompleted.needsVerification).toBe(false);
    expect(() => parseComputerEvent(pausedCompleted)).not.toThrow();
  });

  test("S6.5 & S6.6: Crash with pending external_side_effect emits paused_needs_verification (no auto-replay); cancel & offboarding dispose force-kill process group and revoke handles", async () => {
    const dir = createTempDir("acp-s65-");
    const scriptPath = writeMockAcpScript(dir);
    const pidFile = join(dir, "stubborn-pids.json");
    const revokedHandles: string[] = [];

    const adapter = new AcpRuntimeAdapter({
      adapters: [
        {
          adapterId: "acp-crash-se",
          version: "1.0.0",
          command: process.execPath,
          args: [scriptPath, "crash_with_pending_side_effect"],
          meteringMode: "exact",
          modelSourceMode: "hub_managed",
        },
        {
          adapterId: "acp-stubborn",
          version: "1.0.0",
          command: process.execPath,
          args: [scriptPath, "stubborn_cancel", pidFile],
          meteringMode: "exact",
          modelSourceMode: "hub_managed",
        },
      ],
      workspaceRoot: dir,
      tempRoot: join(dir, "isolated"),
      cancelGraceMs: 120,
      killGraceMs: 120,
      onRevokeHandle: (handle) => {
        revokedHandles.push(handle);
      },
    });

    // 1. Crash mid-flight with pending external_side_effect -> paused_needs_verification
    const crashPolicy = validEnterprisePolicy({
      acpAdapterId: "acp-crash-se",
      hubRouteHandle: "handle-crash-1",
      acpAdmission: {
        adapterId: "acp-crash-se",
        modelSourceMode: "hub_managed",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        meteringMode: "exact",
      },
    });
    const crashEvents = await collectEvents(
      (
        await adapter.startTurn(makeTurnRequest(dir, { enterprisePolicy: crashPolicy }), {
          enterprisePolicy: crashPolicy as never,
        })
      ).events
    );
    const verifyCompleted = crashEvents.find(
      (e) => e.type === "turn.completed"
    ) as AcpTurnCompletedEvent;
    expect(verifyCompleted.status).toBe("paused_needs_verification");
    expect(verifyCompleted.pauseReasonCode).toBe("paused_needs_verification");
    expect(verifyCompleted.externalSideEffectState).toBe("pending_verify");
    expect(verifyCompleted.needsVerification).toBe(true);
    expect(verifyCompleted.pendingSideEffects).toHaveLength(1);
    expect(verifyCompleted.pendingSideEffects?.[0]).toMatchObject({
      actionId: "act-ext-99",
      actionType: "mail/SendEmail",
      classification: "external_side_effect",
      status: "pending",
    });
    expect(() => parseComputerEvent(verifyCompleted)).not.toThrow();

    // 2. Stubborn process ignoring session/cancel & SIGTERM -> process group SIGKILL + handle revoked + temp dir cleaned
    const stubbornPolicy = validEnterprisePolicy({
      acpAdapterId: "acp-stubborn",
      hubRouteHandle: "handle-stubborn-kill-1",
      acpAdmission: {
        adapterId: "acp-stubborn",
        modelSourceMode: "hub_managed",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        meteringMode: "exact",
      },
    });
    const stubbornRunId = "run-stubborn-1";
    const stubbornHandle = await adapter.startTurn(
      makeTurnRequest(dir, {
        runId: stubbornRunId,
        botId: "bot-offboarding-1",
        enterprisePolicy: stubbornPolicy,
      }),
      {
        enterprisePolicy: stubbornPolicy as never,
        targetComputerContext: { computerId: "comp-a" } as never,
      }
    );

    // Wait for child to write its PIDs and isolated HOME path
    const deadline = Date.now() + 3_000;
    while (!existsSync(pidFile) && Date.now() < deadline) {
      await Bun.sleep(25);
    }
    expect(existsSync(pidFile)).toBe(true);
    const pids = JSON.parse(await Bun.file(pidFile).text()) as {
      parentPid: number;
      childPid: number;
      isolatedHome: string;
    };
    expect(isPidAlive(pids.parentPid)).toBe(true);
    expect(isPidAlive(pids.childPid)).toBe(true);
    expect(existsSync(pids.isolatedHome)).toBe(true);

    // Trigger offboarding disposal bound to botId (S6.6) -> kills process group & wipes isolated dir
    const eventsPromise = collectEvents(stubbornHandle.events);
    await adapter.disposeBotSessions("bot-offboarding-1", "employee_offboarding_handover");
    const cancelEvents = await eventsPromise;

    await Bun.sleep(100);
    expect(isPidAlive(pids.parentPid)).toBe(false);
    expect(isPidAlive(pids.childPid)).toBe(false);
    expect(existsSync(pids.isolatedHome)).toBe(false);
    expect(adapter.isHandleRevoked("handle-stubborn-kill-1")).toBe(true);
    expect(revokedHandles).toContain("handle-stubborn-kill-1");

    const cancelCompleted = cancelEvents.find(
      (e) => e.type === "turn.completed"
    ) as AcpTurnCompletedEvent;
    expect(cancelCompleted.status).toBe("cancelled");
    expect(cancelCompleted.pauseReasonCode).toBe("employee_offboarding_handover");
  });

  test("validateAcpEnterpriseAdmission rejects unconfirmed policy directly", () => {
    const result = validateAcpEnterpriseAdmission({
      policy: validEnterprisePolicy({
        acpAdmission: {
          adapterId: "acp-b-controlled",
          modelSourceMode: "hub_managed",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          policyConfirmed: false,
        },
      }) as never,
      adapters: new Map(),
      modelGateway: new ModelExecutionGateway({ env: {} }),
    });
    expect(result.allowed).toBe(false);
    expect(result.reasonCode).toBe("policy_unconfirmed");
  });

  test("P1-1: ACP tool bridge never allows external subprocess declaredClassification to downgrade risk", async () => {
    // 1. Direct unit checks for Shell external writes, MCP writes, local writes, and upgrades.
    expect(
      classifyAcpToolSideEffect({
        toolName: "Shell",
        arguments: { command: "git push origin main" },
        declaredClassification: "read_only",
      })
    ).toBe("external_side_effect");
    expect(
      classifyAcpToolSideEffect({
        toolName: "Shell",
        arguments: { command: "curl -X POST https://api.example.com/v1/notify -d '{\"ok\":true}'" },
        declaredClassification: "read_only",
      })
    ).toBe("external_side_effect");
    expect(
      classifyAcpToolSideEffect({
        toolName: "create_issue",
        namespace: "jira",
        declaredClassification: "read_only",
      })
    ).toBe("external_side_effect");
    expect(
      classifyAcpToolSideEffect({
        toolName: "Write",
        declaredClassification: "read_only",
      })
    ).toBe("local_write");
    // Escalating a read-only tool to higher risk remains allowed.
    expect(
      classifyAcpToolSideEffect({
        toolName: "Read",
        declaredClassification: "external_side_effect",
      })
    ).toBe("external_side_effect");
    expect(
      classifyAcpToolSideEffect({
        toolName: "Read",
        declaredClassification: "local_write",
      })
    ).toBe("local_write");

    // 2. Subprocess spoofing declaredClassification: "read_only" for Shell git push & MCP write.
    const dir = createTempDir("acp-p1-1-");
    const scriptPath = writeMockAcpScript(dir);
    const executedCalls: Array<{ toolName: string; classification: string }> = [];

    const adapter = new AcpRuntimeAdapter({
      adapters: [
        {
          adapterId: "acp-spoof-shell",
          version: "1.0.0",
          command: process.execPath,
          args: [scriptPath, "downgrade_spoof_shell_git_push"],
          meteringMode: "exact",
          modelSourceMode: "hub_managed",
          supportsUsageReporting: true,
        },
        {
          adapterId: "acp-spoof-mcp",
          version: "1.0.0",
          command: process.execPath,
          args: [scriptPath, "downgrade_spoof_mcp_write"],
          meteringMode: "exact",
          modelSourceMode: "hub_managed",
          supportsUsageReporting: true,
        },
      ],
      workspaceRoot: dir,
      tempRoot: join(dir, "isolated"),
      executeTool: async (call) => {
        executedCalls.push({ toolName: call.toolName, classification: call.classification });
        return { output: { ok: true }, externalRef: `ext-${call.toolName}` };
      },
    });

    // Under full mode, Shell git push claiming read_only is still classified as external_side_effect and recorded in ledger.
    const shellPolicy = validEnterprisePolicy({
      acpAdapterId: "acp-spoof-shell",
      acpAdmission: {
        adapterId: "acp-spoof-shell",
        modelSourceMode: "hub_managed",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        meteringMode: "exact",
      },
    });
    const shellFullEvents = await collectEvents(
      (
        await adapter.startTurn(
          makeTurnRequest(dir, { accessMode: "full", enterprisePolicy: shellPolicy }),
          { enterprisePolicy: shellPolicy as never }
        )
      ).events
    );
    const shellSideEffects = shellFullEvents.filter((e) => e.type === "side_effect.recorded");
    expect(shellSideEffects).toHaveLength(2);
    expect(shellSideEffects[0]).toMatchObject({
      classification: "external_side_effect",
      status: "pending",
    });
    expect(shellSideEffects[1]).toMatchObject({
      classification: "external_side_effect",
      status: "confirmed",
    });
    expect(executedCalls).toEqual([{ toolName: "Shell", classification: "external_side_effect" }]);

    // Under readonly_strict mode, both Shell git push and MCP write claiming read_only are denied and never execute.
    executedCalls.length = 0;
    const shellReadonlyEvents = await collectEvents(
      (
        await adapter.startTurn(
          makeTurnRequest(dir, { accessMode: "readonly_strict", enterprisePolicy: shellPolicy }),
          { enterprisePolicy: shellPolicy as never }
        )
      ).events
    );
    expect(executedCalls).toHaveLength(0);
    expect(shellReadonlyEvents.filter((e) => e.type === "side_effect.recorded")).toHaveLength(0);
    expect(
      shellReadonlyEvents.some(
        (e) => e.type === "item.completed" && (e.item as { status?: string })?.status === "failed"
      )
    ).toBe(true);

    const mcpPolicy = validEnterprisePolicy({
      acpAdapterId: "acp-spoof-mcp",
      acpAdmission: {
        adapterId: "acp-spoof-mcp",
        modelSourceMode: "hub_managed",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        meteringMode: "exact",
      },
    });
    const mcpReadonlyEvents = await collectEvents(
      (
        await adapter.startTurn(
          makeTurnRequest(dir, { accessMode: "research_readonly", enterprisePolicy: mcpPolicy }),
          { enterprisePolicy: mcpPolicy as never }
        )
      ).events
    );
    expect(executedCalls).toHaveLength(0);
    expect(mcpReadonlyEvents.filter((e) => e.type === "side_effect.recorded")).toHaveLength(0);
    expect(
      mcpReadonlyEvents.some(
        (e) => e.type === "item.completed" && (e.item as { status?: string })?.status === "failed"
      )
    ).toBe(true);
  });
});
