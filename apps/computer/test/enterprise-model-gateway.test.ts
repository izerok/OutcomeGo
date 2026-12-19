import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACP_RUNTIME_ENGINE,
  DEFAULT_RUNTIME_ENGINE,
  ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR,
  PI_RUNTIME_ENGINE,
  type RetryBudget,
} from "@outcomego/contracts";
import type { ComputerEnterprisePolicyEnvelope } from "@outcomego/contracts/service-protocol";
import { ModelGatewayError } from "../src/inference-error";
import {
  checkEnterpriseModelRouteGuard,
  isEnterpriseComputerMode,
  ModelExecutionGateway,
} from "../src/model-execution-gateway";
import { RuntimeRegistry, type AgentRuntimeAdapter } from "../src/runtime/adapter";
import { buildUsageReportedEvent, inferenceMetricsExtension } from "../src/runtime/inference-metrics";
import { PiRuntimeAdapter, resolvePiRetrySettings } from "../src/runtime/pi-adapter";
import {
  FIRST_OUTPUT_DEADLINE_MS,
  retryFirstOutputStalls,
  streamDeadlines,
  type StreamTimers,
} from "../src/runtime/stream-deadlines";
import { VoiceNarrator } from "../src/runtime/voice-narration";
import { ImageGenerationService } from "../src/image-generation/service";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const enterprisePolicy: ComputerEnterprisePolicyEnvelope = {
  spaceMode: "enterprise",
  spaceId: "ent-123",
  enterpriseId: "ent-123",
  ownerUserId: "user-1",
  ownershipEpoch: 2,
  modelSourceMode: "hub_managed",
  hubGatewayUrl: "https://hub.enterprise.local",
  hubRouteHandle: "hub-short-token-xyz",
  costBearer: { enterpriseId: "ent-123", projectId: "proj-1" },
};

const hubRetryBudget: RetryBudget = {
  retryOwner: "hub",
  attemptNo: 1,
  maxAttempts: 1,
  maxTransientRetries: 0,
  maxRelayHops: 0,
  allowPiInternalRetries: false,
  allowQueueReplay: false,
};

describe("Enterprise ModelExecutionGateway & local config lockdown", () => {
  test("detects enterprise mode via env or request policy and never executes personal local paths", async () => {
    expect(
      isEnterpriseComputerMode(null, { OUTCOMEGO_SERVER_KIND: "enterprise_employee_instance" })
    ).toBe(true);
    expect(isEnterpriseComputerMode(null, { OUTCOMEGO_SPACE_MODE: "enterprise" })).toBe(true);
    expect(isEnterpriseComputerMode(enterprisePolicy, {})).toBe(true);
    expect(isEnterpriseComputerMode(null, {})).toBe(false);

    let personalCalled = false;
    const hubRequests: Array<{
      url: string;
      auth: string | null;
      invocationId: string | null;
      executionLease: string | null;
      capabilitySlot: string | null;
      enterpriseId: string | null;
      memberId: string | null;
    }> = [];
    const gateway = new ModelExecutionGateway({
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        hubRequests.push({
          url: String(url),
          auth: headers.get("authorization"),
          invocationId: headers.get("x-outcomego-invocation-id"),
          executionLease: headers.get("x-hub-execution-lease"),
          capabilitySlot: headers.get("x-outcomego-capability-slot"),
          enterpriseId: headers.get("x-outcomego-enterprise-id"),
          memberId: headers.get("x-outcomego-member-id"),
        });
        return Response.json({
          id: "chatcmpl-1",
          model: "enterprise:compression",
          choices: [{ index: 0, message: { role: "assistant", content: "hub-managed-reply" } }],
          usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
        });
      }) as typeof fetch,
      env: {},
    });

    const result = await gateway.executeText({
      invocationId: "inv-compaction-001",
      capability: "compression",
      providerId: "openai",
      modelId: "gpt-5",
      instructions: "Summarize",
      prompt: "Hello",
      enterprisePolicy,
      retryBudget: hubRetryBudget,
      personalExecute: async () => {
        personalCalled = true;
        return { text: "personal-should-never-run" };
      },
    });

    expect(personalCalled).toBe(false);
    expect(result.text).toBe("hub-managed-reply");
    expect(result.usage).toEqual({
      usageStatus: "known",
      inputTokens: 120,
      cachedInputTokens: null,
      outputTokens: 45,
      reasoningTokens: null,
    });
    expect(hubRequests).toEqual([
      {
        url: "https://hub.enterprise.local/api/v1/models/gateway/v1/chat/completions",
        auth: "Bearer hub-short-token-xyz",
        invocationId: "inv-compaction-001",
        executionLease: "hub-short-token-xyz",
        capabilitySlot: "compression",
        enterpriseId: "ent-123",
        memberId: "user-1",
      },
    ]);
  });

  test("P0-3 aligns inference/image/openai paths and headers with HubModelClient and prefers dynamic policy handles over env", async () => {
    const calls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = [];
    const gateway = new ModelExecutionGateway({
      env: {
        OUTCOMEGO_SPACE_MODE: "enterprise",
        OUTCOMEGO_HUB_GATEWAY_URL: "https://static-env.hub.local",
        OUTCOMEGO_HUB_ROUTE_HANDLE: "static-env-handle",
      },
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({
          url: String(url),
          headers: new Headers(init?.headers),
          body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
        });
        if (String(url).endsWith("/v1/images/generations")) {
          return Response.json({
            data: [{ b64_json: Buffer.from("fake-png").toString("base64") }],
            output_format: "png",
          });
        }
        return Response.json({
          id: "chatcmpl-dyn",
          choices: [{ index: 0, message: { role: "assistant", content: "dynamic-ok" } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        });
      }) as typeof fetch,
    });

    const dynamicPolicy = {
      ...enterprisePolicy,
      hubGatewayUrl: "https://dynamic.hub.local/api/v1/models/gateway",
      hubRouteHandle: "lease_dynamic_999",
      invocationToken: "lease_dynamic_999",
      invocationId: "inv-dynamic-999",
    };

    const piModel = gateway.buildEnterprisePiModel(dynamicPolicy, "chat");
    expect(piModel.model.baseUrl).toBe("https://dynamic.hub.local/api/v1/models/gateway/v1");
    expect(piModel.model.headers).toMatchObject({
      authorization: "Bearer lease_dynamic_999",
      "X-OutcomeGo-Invocation-Id": "inv-dynamic-999",
      "X-Hub-Execution-Lease": "lease_dynamic_999",
      "X-OutcomeGo-Capability-Slot": "chat",
      "X-OutcomeGo-Enterprise-Id": "ent-123",
      "X-OutcomeGo-Member-Id": "user-1",
    });

    await gateway.executeText({
      capability: "background",
      kind: "verification",
      instructions: "Narrate",
      prompt: "Working",
      enterprisePolicy: dynamicPolicy,
      personalExecute: async () => ({ text: "never" }),
    });

    await gateway.executeImageGeneration({
      invocationId: "inv-img-1",
      mode: "generate",
      prompt: "A skyline",
      enterprisePolicy: dynamicPolicy,
      personalExecute: async () => {
        throw new Error("never");
      },
    });

    expect(calls.map((c) => c.url)).toEqual([
      "https://dynamic.hub.local/api/v1/models/gateway/v1/chat/completions",
      "https://dynamic.hub.local/api/v1/models/gateway/v1/images/generations",
    ]);
    expect(calls[0]!.headers.get("authorization")).toBe("Bearer lease_dynamic_999");
    expect(calls[0]!.headers.get("x-outcomego-invocation-id")).toBe("inv-dynamic-999");
    expect(calls[0]!.headers.get("x-hub-execution-lease")).toBe("lease_dynamic_999");
    expect(calls[0]!.headers.get("x-outcomego-capability-slot")).toBe("background");
    expect(calls[0]!.body.model).toBe("background");
    expect(calls[0]!.body.stream).toBe(false);

    expect(calls[1]!.headers.get("authorization")).toBe("Bearer lease_dynamic_999");
    expect(calls[1]!.headers.get("x-outcomego-invocation-id")).toBe("inv-img-1");
    expect(calls[1]!.headers.get("x-hub-execution-lease")).toBe("lease_dynamic_999");
    expect(calls[1]!.headers.get("x-outcomego-capability-slot")).toBe("image_gen");
    expect(calls[1]!.body.response_format).toBe("b64_json");
  });

  test("fails closed with hub_unreachable when Hub 003 is unreachable or route handle is missing", async () => {
    const unreachableGateway = new ModelExecutionGateway({
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED hub");
      },
      env: {},
    });

    await expect(
      unreachableGateway.executeText({
        capability: "chat",
        instructions: "System",
        prompt: "Hi",
        enterprisePolicy,
        personalExecute: async () => ({ text: "never" }),
      })
    ).rejects.toMatchObject({
      category: "hub_unreachable",
      code: "hub_unreachable",
    });

    const missingHandleGateway = new ModelExecutionGateway({ env: { OUTCOMEGO_SPACE_MODE: "enterprise" } });
    await expect(
      missingHandleGateway.executeText({
        capability: "background",
        instructions: "System",
        prompt: "Hi",
        personalExecute: async () => ({ text: "never" }),
      })
    ).rejects.toBeInstanceOf(ModelGatewayError);

    try {
      await missingHandleGateway.executeImageGeneration({
        mode: "generate",
        prompt: "A cat",
        personalExecute: async () => {
          throw new Error("should not call personal image generation");
        },
      });
      throw new Error("expected hub_unreachable");
    } catch (error) {
      expect(error).toBeInstanceOf(ModelGatewayError);
      expect((error as ModelGatewayError).category).toBe("hub_unreachable");
    }
  });

  test("blocks enterprise local image-generation provider inspection/verify/test without touching models.json", async () => {
    let runtimeTouched = false;
    const enterpriseGateway = new ModelExecutionGateway({
      env: { OUTCOMEGO_SERVER_KIND: "enterprise_employee_instance" },
    });
    const service = new ImageGenerationService(
      () => {
        runtimeTouched = true;
        throw new Error("must not access local ModelRuntime in enterprise mode");
      },
      "/nonexistent/models.json",
      fetch,
      enterpriseGateway
    );

    const signal = new AbortController().signal;
    await expect(service.providers(signal)).rejects.toMatchObject({
      code: ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR,
      status: 403,
    });
    await expect(service.verify("openai", signal)).rejects.toMatchObject({
      code: ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR,
      status: 403,
    });
    await expect(
      service.test({ providerId: "openai", modelId: "gpt-image-1", mode: "generate" }, signal)
    ).rejects.toMatchObject({
      code: ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR,
      status: 403,
    });
    expect(runtimeTouched).toBe(false);
  });

  test("VoiceNarrator propagates enterprisePolicy and retryBudget to gateway infer", async () => {
    let seenPolicy: ComputerEnterprisePolicyEnvelope | null | undefined;
    let seenBudget: RetryBudget | null | undefined;
    const scheduled: Array<() => void> = [];
    const narrator = new VoiceNarrator(
      { cwd: "/workspace", enterprisePolicy, retryBudget: hubRetryBudget },
      { model: "hub-managed/utility", reasoning: "off", userRequest: "Check status" },
      {
        infer: async (req) => {
          seenPolicy = req.enterprisePolicy;
          seenBudget = req.retryBudget;
          return "I'm checking that now.";
        },
        deliver: async () => {},
        now: () => 10_000,
        setTimer: (fn) => {
          scheduled.push(fn);
          return scheduled.length;
        },
        clearTimer: () => {},
      }
    );
    narrator.begin();
    // Force elapsed silence and invoke timer callback
    (narrator as unknown as { lastSpokeAt: number }).lastSpokeAt = 0;
    scheduled.at(-1)?.();
    await Bun.sleep(10);
    narrator.stop();
    expect(seenPolicy).toEqual(enterprisePolicy);
    expect(seenBudget).toEqual(hubRetryBudget);
  });

  test("HTTP route guard blocks local /v1/inference/* and /v1/image-generation/* write/auth/test routes with 403", () => {
    const entEnv = { OUTCOMEGO_SPACE_MODE: "enterprise" };
    const blocked: Array<[string, string]> = [
      ["POST", "/v1/inference/settings/verify"],
      ["POST", "/v1/inference/providers/openai/auth-sessions"],
      ["POST", "/v1/inference/custom-providers"],
      ["DELETE", "/v1/inference/custom-providers/local"],
      ["DELETE", "/v1/inference/providers/openai"],
      ["GET", "/v1/inference/auth-sessions/sess-1"],
      ["POST", "/v1/inference/auth-sessions/sess-1/respond"],
      ["DELETE", "/v1/inference/auth-sessions/sess-1"],
      ["POST", "/v1/image-generation/verify"],
      ["POST", "/v1/image-generation/test"],
    ];
    for (const [method, path] of blocked) {
      const guarded = checkEnterpriseModelRouteGuard(method, path, entEnv);
      expect(guarded).not.toBeNull();
      expect(guarded?.status).toBe(403);
      expect(guarded?.body.code).toBe(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR);
      expect(guarded?.body.error.code).toBe(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR);
    }

    // Personal mode remains completely unblocked.
    expect(checkEnterpriseModelRouteGuard("POST", "/v1/inference/custom-providers", {})).toBeNull();
    expect(checkEnterpriseModelRouteGuard("POST", "/v1/image-generation/test", {})).toBeNull();
  });

  test("provider-cli rejects personal credential login/import/add-custom in enterprise mode", async () => {
    const dir = mkdtempSync(join(tmpdir(), "outcomego-ent-cli-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "auth.json"), "{}");

    for (const args of [
      ["login", "openai", "api_key"],
      ["import", "openai-codex"],
      ["add-custom"],
      ["logout", "openai"],
      ["verify", "openai", "gpt-5"],
    ]) {
      const child = Bun.spawn({
        cmd: [process.execPath, join(import.meta.dir, "../src/provider-cli.ts"), ...args],
        cwd: join(import.meta.dir, ".."),
        env: {
          PATH: process.env.PATH,
          HOME: dir,
          PI_OFFLINE: "1",
          OUTCOMEGO_PI_AGENT_DIR: dir,
          OUTCOMEGO_AGENT_DATA_ROOT: dir,
          OUTCOMEGO_SERVER_KIND: "enterprise_employee_instance",
        },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const [status, stderr] = await Promise.all([
        child.exited,
        new Response(child.stderr).text(),
      ]);
      expect(status).toBe(1);
      expect(stderr).toContain(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR);
    }
  });
});

describe("Single-sided retry budget & RuntimeRegistry", () => {
  test("forces Pi retry disabled in enterprise mode and enforces stream-deadlines RetryBudget", () => {
    expect(resolvePiRetrySettings(enterprisePolicy, hubRetryBudget, {})).toEqual({
      enabled: false,
      maxRetries: 0,
    });
    expect(
      resolvePiRetrySettings(null, null, { OUTCOMEGO_SPACE_MODE: "enterprise" })
    ).toEqual({
      enabled: false,
      maxRetries: 0,
    });
    expect(resolvePiRetrySettings(null, null, {})).toEqual({
      enabled: true,
      maxRetries: 3,
    });

    const timers: StreamTimers = { set: () => 1, clear: () => {} };
    const enterpriseDeadlines = streamDeadlines(timers, {
      enterpriseMode: true,
      retryBudget: hubRetryBudget,
    });
    expect(enterpriseDeadlines.canRetryStall()).toBe(false);

    const fakeSession = {
      _isRetryableError: () => true,
    } as never;
    retryFirstOutputStalls(fakeSession, {
      enterpriseMode: true,
      retryBudget: hubRetryBudget,
    });
    const retryClassifier = (fakeSession as { _isRetryableError: (m: unknown) => boolean })
      ._isRetryableError;
    expect(
      retryClassifier({
        stopReason: "error",
        errorMessage: `The model provider did not start responding within ${Math.round(FIRST_OUTPUT_DEADLINE_MS / 1000)}s.`,
      })
    ).toBe(false);
    expect(retryClassifier({ stopReason: "error", errorMessage: "429 rate limited" })).toBe(false);
  });

  test("RuntimeRegistry defaults to pi and reserves acp slot", () => {
    const piAdapter = new PiRuntimeAdapter({
      startPiTurn: async () => (async function* () {})(),
      cancelPiTurn: async () => true,
      disposePiBotSessions: async () => {},
    });
    const registry = new RuntimeRegistry([piAdapter]);
    expect(registry.defaultEngine).toBe(DEFAULT_RUNTIME_ENGINE);
    expect(registry.reservedEngines).toContain(PI_RUNTIME_ENGINE);
    expect(registry.reservedEngines).toContain(ACP_RUNTIME_ENGINE);
    expect(registry.resolve()).toBe(piAdapter);
    expect(registry.resolve("pi")).toBe(piAdapter);
    expect(registry.has("acp")).toBe(false);
    expect(() => registry.resolve("acp")).toThrow(/not registered/i);
    expect(() => registry.resolve("unknown-engine")).toThrow(/unsupported runtime engine/i);

    const stubAcp: AgentRuntimeAdapter = {
      engine: "acp",
      startTurn: async (req) => ({
        runId: req.runId,
        botId: req.botId,
        contextSessionId: req.contextSessionId,
        engine: "acp",
        events: (async function* () {})(),
      }),
      cancelTurn: async () => ({ cancelled: true }),
      disposeBotSessions: async () => {},
    };
    registry.register(stubAcp);
    expect(registry.resolve("acp")).toBe(stubAcp);
  });

  test("usage.reported emits null (never 0) when usage metrics are missing or unknown", async () => {
    const missing = buildUsageReportedEvent({
      turnId: "turn-1",
      stopReason: "stop",
      usage: null,
    });
    expect(missing.usageStatus).toBe("unknown");
    expect(missing.inputTokens).toBeNull();
    expect(missing.cachedInputTokens).toBeNull();
    expect(missing.outputTokens).toBeNull();
    expect(missing.reasoningTokens).toBeNull();

    const syntheticErrorZero = buildUsageReportedEvent({
      turnId: "turn-2",
      stopReason: "error",
      usage: { input: 0, output: 0, cacheRead: 0, reasoning: 0 },
    });
    expect(syntheticErrorZero.usageStatus).toBe("unknown");
    expect(syntheticErrorZero.inputTokens).toBeNull();
    expect(syntheticErrorZero.outputTokens).toBeNull();

    const partialKnown = buildUsageReportedEvent({
      turnId: "turn-3",
      stopReason: "stop",
      usage: { input: 50, output: 20 },
    });
    expect(partialKnown.usageStatus).toBe("known");
    expect(partialKnown.inputTokens).toBe(50);
    expect(partialKnown.outputTokens).toBe(20);
    expect(partialKnown.cachedInputTokens).toBeNull();
    expect(partialKnown.reasoningTokens).toBeNull();

    // Verify inferenceMetricsExtension emits structured usage.reported without prompt content.
    const emitted: unknown[] = [];
    const handlers = new Map<string, Function>();
    await inferenceMetricsExtension("run-usage-test", {
      onUsageReported: (event) => emitted.push(event),
    }).factory({ on: (name: string, fn: Function) => handlers.set(name, fn) } as never);

    handlers.get("before_provider_request")!(
      { payload: { model: "hub-managed", instructions: "SECRET_PROMPT", input: [] } },
      { sessionManager: { getSessionId: () => "sess-1" } }
    );
    handlers.get("message_end")!({
      message: { role: "assistant", stopReason: "stop", content: [], usage: {} },
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({
      type: "usage.reported",
      usageStatus: "unknown",
      inputTokens: null,
      outputTokens: null,
      cachedInputTokens: null,
      reasoningTokens: null,
    });
    expect(JSON.stringify(emitted)).not.toContain("SECRET_PROMPT");
  });

  test("inferenceMetricsExtension uses authoritative Hub invocationId from resolveInvocationId per step", async () => {
    let activeInvId = "run-1:step-0:lease";
    const emitted: Array<{ invocationId?: string; inputTokens?: number | null; outputTokens?: number | null }> = [];
    const handlers = new Map<string, Function>();
    await inferenceMetricsExtension("run-step-sync", {
      resolveInvocationId: () => activeInvId,
      onUsageReported: (event) => emitted.push(event),
    }).factory({ on: (name: string, fn: Function) => handlers.set(name, fn) } as never);

    // Step 0 uses initial enterprise route invocationId
    handlers.get("before_provider_request")!(
      { payload: { model: "chat", messages: [] } },
      { sessionManager: { getSessionId: () => "sess-1" } }
    );
    handlers.get("message_end")!({
      message: { role: "assistant", stopReason: "toolUse", content: [], usage: { input: 671, cacheRead: 92400, output: 1100 } },
    });

    // Step 1 updates activeInvId inside fetch AFTER before_provider_request and BEFORE message_end
    handlers.get("before_provider_request")!(
      { payload: { model: "chat", messages: [] } },
      { sessionManager: { getSessionId: () => "sess-1" } }
    );
    activeInvId = "run-1:step-2:fresh999";
    handlers.get("message_end")!({
      message: { role: "assistant", stopReason: "stop", content: [], usage: { input: 300, output: 265 } },
    });

    expect(emitted).toHaveLength(2);
    expect(emitted[0]?.invocationId).toBe("run-1:step-0:lease");
    expect(emitted[1]?.invocationId).toBe("run-1:step-2:fresh999");

    // buildEnterprisePiModel also exposes generated invocationId on returned route
    const gw = new ModelExecutionGateway();
    const built = gw.buildEnterprisePiModel(
      {
        spaceMode: "enterprise",
        spaceId: "ent-1",
        enterpriseId: "ent-1",
        modelSourceMode: "hub_managed",
        hubGatewayUrl: "https://hub.local/api/v1/models/gateway",
        hubRouteHandle: "route-chat-1",
        invocationToken: "lease_abc",
      },
      "chat"
    );
    expect(built.route.invocationId).toBeTruthy();
    expect((built.model.headers as Record<string, string>)["X-OutcomeGo-Invocation-Id"]).toBe(
      built.route.invocationId ?? ""
    );
  });
});
