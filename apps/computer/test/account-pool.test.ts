import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AccountPool,
  defaultLegacyProfileId,
  resolveAccountSlotCredential,
} from "../src/account-pool";
import { classifyModelError, ModelGatewayError } from "../src/inference-error";
import { ModelExecutionGateway } from "../src/model-execution-gateway";
import { ImageGenerationService } from "../src/image-generation/service";
import { SAMPLE_IMAGE } from "../src/image-generation/sample-image";
import { ComputerRuntime } from "../src/runtime";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("AccountPool (personal multi-account slots)", () => {
  test("sorts slots by ascending priority and supports reordering", () => {
    const pool = new AccountPool();
    pool.upsertSlot({
      profileId: "slot-backup",
      providerId: "openai",
      label: "Backup Key",
      authType: "api_key",
      priority: 2,
    });
    pool.upsertSlot({
      profileId: "slot-primary",
      providerId: "openai",
      label: "Primary Key",
      authType: "api_key",
      priority: 0,
    });
    pool.upsertSlot({
      profileId: "slot-mid",
      providerId: "openai",
      label: "Middle OAuth",
      authType: "oauth",
      priority: 1,
    });

    expect(pool.listSlots("openai").map((s) => s.profileId)).toEqual([
      "slot-primary",
      "slot-mid",
      "slot-backup",
    ]);
    expect(pool.selectSlot("openai")?.profileId).toBe("slot-primary");

    pool.reorderSlots("openai", ["slot-backup", "slot-primary", "slot-mid"]);
    expect(pool.listSlots("openai").map((s) => [s.profileId, s.priority])).toEqual([
      ["slot-backup", 0],
      ["slot-primary", 1],
      ["slot-mid", 2],
    ]);
    expect(pool.selectSlot("openai")?.profileId).toBe("slot-backup");
  });

  test("handles 429 rate-limit cooldown without marking quota exhausted, switches healthy slot, and recovers after cooldown", () => {
    const t0 = Date.parse("2026-12-15T10:00:00.000Z");
    const pool = new AccountPool([
      {
        profileId: "p1",
        providerId: "openai",
        label: "Primary",
        authType: "api_key",
        priority: 0,
        enabled: true,
        healthState: "healthy",
        cooldownUntil: null,
      },
      {
        profileId: "p2",
        providerId: "openai",
        label: "Secondary",
        authType: "api_key",
        priority: 1,
        enabled: true,
        healthState: "healthy",
        cooldownUntil: null,
      },
    ]);

    const next = pool.failover("openai", "p1", "rate_limited", {
      now: t0,
      cooldownMs: 30_000,
    });
    expect(next?.profileId).toBe("p2");

    const p1DuringCooldown = pool.getSlot("openai", "p1", t0 + 10_000);
    expect(p1DuringCooldown?.healthState).toBe("rate_limited");
    expect(p1DuringCooldown?.healthState).not.toBe("quota_exhausted");
    expect(pool.selectSlot("openai", { now: t0 + 10_000 })?.profileId).toBe("p2");

    // Once cooldown expires, p1 recovers back to healthy and is probed first again.
    const selectedAfterCooldown = pool.selectSlot("openai", { now: t0 + 30_001 });
    expect(selectedAfterCooldown?.profileId).toBe("p1");
    expect(selectedAfterCooldown?.healthState).toBe("healthy");
    expect(selectedAfterCooldown?.cooldownUntil).toBeNull();
  });

  test("switches on quota exhaustion and keeps auth_invalid disabled until explicit re-auth", () => {
    const t0 = Date.parse("2026-12-15T10:00:00.000Z");
    const pool = new AccountPool();
    pool.upsertSlot({
      profileId: "acct-a",
      providerId: "anthropic",
      label: "Account A",
      authType: "api_key",
      priority: 0,
    });
    pool.upsertSlot({
      profileId: "acct-b",
      providerId: "anthropic",
      label: "Account B",
      authType: "api_key",
      priority: 1,
    });
    pool.upsertSlot({
      profileId: "acct-c",
      providerId: "anthropic",
      label: "Account C",
      authType: "oauth",
      priority: 2,
    });

    const afterQuota = pool.failover("anthropic", "acct-a", "quota_exhausted", {
      now: t0,
      cooldownMs: 120_000,
    });
    expect(afterQuota?.profileId).toBe("acct-b");
    expect(pool.getSlot("anthropic", "acct-a", t0 + 1_000)?.healthState).toBe("quota_exhausted");

    const afterAuthFail = pool.failover("anthropic", "acct-b", "auth_invalid", { now: t0 + 1_000 });
    expect(afterAuthFail?.profileId).toBe("acct-c");
    expect(pool.getSlot("anthropic", "acct-b", t0 + 999_999)?.healthState).toBe("auth_invalid");

    // After quota cooldown, acct-a recovers, while acct-b remains auth_invalid until markHealthy.
    expect(pool.selectSlot("anthropic", { now: t0 + 120_001 })?.profileId).toBe("acct-a");
    expect(pool.getSlot("anthropic", "acct-b", t0 + 120_001)?.healthState).toBe("auth_invalid");

    pool.markHealthy("anthropic", "acct-b");
    expect(pool.getSlot("anthropic", "acct-b")?.healthState).toBe("healthy");
  });

  test("enforces capability and image-input matching during slot selection", () => {
    const pool = new AccountPool();
    pool.upsertSlot({
      profileId: "text-only",
      providerId: "openai",
      authType: "api_key",
      priority: 0,
      capabilities: ["chat", "utility"],
      supportsImageInput: false,
    });
    pool.upsertSlot({
      profileId: "vision-capable",
      providerId: "openai",
      authType: "api_key",
      priority: 1,
      capabilities: ["chat", "computer_use", "image_generate"],
      supportsImageInput: true,
    });

    expect(
      pool.selectSlot("openai", { capability: "computer_use", requiresImageInput: true })?.profileId
    ).toBe("vision-capable");
    expect(pool.selectSlot("openai", { capability: "image_generate" })?.profileId).toBe(
      "vision-capable"
    );
    expect(pool.selectSlot("openai", { capability: "chat" })?.profileId).toBe("text-only");
  });

  test("maintains backward compatibility with legacy single-account auth.json (default priority = 0)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "outcomego-account-pool-"));
    tempDirs.push(dir);
    const authPath = join(dir, "auth.json");
    const poolPath = join(dir, "account-pool.json");
    writeFileSync(
      authPath,
      JSON.stringify({
        openai: { type: "api_key", apiKey: "sk-legacy" },
        "openai-codex": { type: "oauth", access: "a", refresh: "r", expires: Date.now() + 60_000 },
      })
    );

    const pool = await AccountPool.loadFromFile(poolPath, authPath);
    const openaiSlot = pool.selectSlot("openai");
    const codexSlot = pool.selectSlot("openai-codex");
    expect(openaiSlot).toMatchObject({
      profileId: defaultLegacyProfileId("openai"),
      providerId: "openai",
      authType: "api_key",
      priority: 0,
      enabled: true,
      healthState: "healthy",
      cooldownUntil: null,
    });
    expect(codexSlot).toMatchObject({
      profileId: defaultLegacyProfileId("openai-codex"),
      providerId: "openai-codex",
      authType: "oauth",
      priority: 0,
      enabled: true,
      healthState: "healthy",
    });

    await pool.saveToFile(poolPath);
    const reloaded = await AccountPool.loadFromFile(poolPath);
    expect(reloaded.listSlots()).toHaveLength(2);
  });

  test("P2-1 resolves slot credentialRef (auth/env/file/inline) and fails over personal image generation across healthy slots", async () => {
    const dir = mkdtempSync(join(tmpdir(), "outcomego-account-pool-p2-"));
    tempDirs.push(dir);
    const authPath = join(dir, "auth.json");
    const poolPath = join(dir, "account-pool.json");
    const modelsPath = join(dir, "models.json");
    const keyFilePath = join(dir, "slot-file-key.json");

    writeFileSync(
      authPath,
      JSON.stringify({
        "openai:slot-a": { type: "api_key", apiKey: "sk-slot-primary" },
        "openai:slot-b": { type: "api_key", apiKey: "sk-slot-secondary" },
      })
    );
    writeFileSync(keyFilePath, JSON.stringify({ apiKey: "sk-from-file" }));
    writeFileSync(modelsPath, JSON.stringify({ providers: {} }));

    const pool = new AccountPool();
    pool.upsertSlot({
      profileId: "slot-primary",
      providerId: "openai",
      label: "Primary",
      authType: "api_key",
      priority: 0,
      credentialRef: "auth:openai:slot-a",
    });
    pool.upsertSlot({
      profileId: "slot-secondary",
      providerId: "openai",
      label: "Secondary",
      authType: "api_key",
      priority: 1,
      credentialRef: "auth:openai:slot-b",
    });
    await pool.saveToFile(poolPath);

    // Verify all credentialRef resolution schemes directly.
    expect(
      await resolveAccountSlotCredential(pool.getSlot("openai", "slot-primary"), {
        agentDir: dir,
        authPath,
      })
    ).toMatchObject({ apiKey: "sk-slot-primary", source: "auth_file" });
    expect(
      await resolveAccountSlotCredential(
        { ...pool.getSlot("openai", "slot-primary")!, credentialRef: "env:TEST_PERSONAL_KEY" },
        { env: { TEST_PERSONAL_KEY: "sk-from-env" } }
      )
    ).toMatchObject({ apiKey: "sk-from-env", source: "env" });
    expect(
      await resolveAccountSlotCredential(
        { ...pool.getSlot("openai", "slot-primary")!, credentialRef: `file:${keyFilePath}` },
        { agentDir: dir }
      )
    ).toMatchObject({ apiKey: "sk-from-file", source: "file" });
    expect(
      await resolveAccountSlotCredential(
        { ...pool.getSlot("openai", "slot-primary")!, credentialRef: "inline:sk-inline-key" },
        {}
      )
    ).toMatchObject({ apiKey: "sk-inline-key", source: "inline" });

    // Verify ImageGenerationService loads persisted account-pool.json, resolves each slot's
    // credentialRef into Authorization headers, and switches from a 429 primary to secondary.
    const seenAuthHeaders: string[] = [];
    const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get("authorization") ?? "";
      seenAuthHeaders.push(auth);
      if (auth === "Bearer sk-slot-primary") {
        return Response.json(
          { error: { message: "429 rate_limited: try again later" } },
          { status: 429 }
        );
      }
      return Response.json({
        data: [{ b64_json: Buffer.from(SAMPLE_IMAGE.bytes).toString("base64") }],
      });
    }) as typeof fetch;

    const fakeRuntime = {
      refresh: async () => ({}),
      getProvider: (id: string) =>
        id === "openai"
          ? { id: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1" }
          : undefined,
      checkAuth: async () => undefined,
      getAuth: async () => undefined,
    } as never;

    const gateway = new ModelExecutionGateway({ fetchImpl: mockFetch, env: {} });
    const service = new ImageGenerationService(
      () => fakeRuntime,
      modelsPath,
      mockFetch,
      gateway,
      { accountPoolPath: poolPath, authPath }
    );

    const image = await service.execute({
      mode: "generate",
      providerId: "openai",
      modelId: "gpt-image-1",
      prompt: "A mountain sunrise",
      images: [],
      signal: new AbortController().signal,
    });

    expect(image.mimeType).toBe("image/png");
    expect(seenAuthHeaders).toEqual(["Bearer sk-slot-primary", "Bearer sk-slot-secondary"]);
    expect(gateway.accountPool.getSlot("openai", "slot-primary")?.healthState).toBe("rate_limited");
    expect(gateway.accountPool.getSlot("openai", "slot-secondary")?.healthState).toBe("healthy");
  });

  test("P2-1 ComputerRuntime.infer loads persisted account-pool.json, resolves slot credentialRef, and fails over on 402 quota exhaustion", async () => {
    const dir = mkdtempSync(join(tmpdir(), "outcomego-runtime-pool-p2-"));
    tempDirs.push(dir);
    const authPath = join(dir, "auth.json");
    const poolPath = join(dir, "account-pool.json");

    writeFileSync(
      authPath,
      JSON.stringify({
        "openai:acct-1": { type: "api_key", apiKey: "sk-runtime-primary" },
        "openai:acct-2": { type: "api_key", apiKey: "sk-runtime-backup" },
      })
    );
    const persisted = new AccountPool();
    persisted.upsertSlot({
      profileId: "acct-1",
      providerId: "openai",
      label: "Primary",
      authType: "api_key",
      priority: 0,
      credentialRef: "auth:openai:acct-1",
    });
    persisted.upsertSlot({
      profileId: "acct-2",
      providerId: "openai",
      label: "Backup",
      authType: "api_key",
      priority: 1,
      credentialRef: "auth:openai:acct-2",
    });
    await persisted.saveToFile(poolPath);

    const runtime = new ComputerRuntime() as any;
    runtime.agentDir = dir;
    runtime.authPath = authPath;
    runtime.accountPoolPath = poolPath;
    runtime.started = true;
    await runtime.modelGateway.accountPool.mergeFromFile(poolPath, authPath);

    const seenKeys: string[] = [];
    runtime.resolveModel = () => ({
      id: "gpt-5",
      name: "GPT-5",
      provider: "openai",
      api: "openai-completions",
      baseUrl: "https://api.openai.com/v1",
      reasoning: false,
      input: ["text"],
      contextWindow: 128_000,
      maxTokens: 4_096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    runtime.modelRuntime = {
      checkAuth: async () => undefined,
      streamSimple: (_model: unknown, _context: unknown, options: { apiKey?: string }) => {
        const key = options?.apiKey ?? "";
        seenKeys.push(key);
        return {
          async *[Symbol.asyncIterator]() {},
          async result() {
            if (key === "sk-runtime-primary") {
              return {
                role: "assistant",
                stopReason: "error",
                errorMessage: "HTTP 402 insufficient_quota",
                content: [],
                usage: {},
              };
            }
            return {
              role: "assistant",
              stopReason: "stop",
              content: [{ type: "text", text: "ok-from-backup-slot" }],
              usage: { input: 25, output: 10 },
            };
          },
        };
      },
    };
    runtime.start = async () => {};

    const text = await runtime.infer({
      kind: "extraction",
      instructions: "Extract",
      prompt: "Hello",
      cwd: dir,
      timeoutMs: 5_000,
      model: "openai/gpt-5",
      reasoning: "off",
    });

    expect(text).toBe("ok-from-backup-slot");
    expect(seenKeys).toEqual(["sk-runtime-primary", "sk-runtime-backup"]);
    expect(runtime.modelGateway.accountPool.getSlot("openai", "acct-1")?.healthState).toBe(
      "quota_exhausted"
    );
    expect(runtime.modelGateway.accountPool.getSlot("openai", "acct-2")?.healthState).toBe("healthy");
  });
});

describe("classifyModelError canonical classification", () => {
  test("distinguishes 429 rate_limited from 402 / insufficient_quota account_quota_exhausted", () => {
    const rateLimited = classifyModelError(
      new Error("HTTP 429 Too Many Requests; retry-after: 15s")
    );
    expect(rateLimited.category).toBe("rate_limited");
    expect(rateLimited.contractCategory).toBe("rate_limited");
    expect(rateLimited.retryAfterMs).toBe(15_000);
    expect(rateLimited.retryableByQueue).toBe(false);

    const quota402 = classifyModelError(new Error("HTTP 402 Payment Required"));
    expect(quota402.category).toBe("account_quota_exhausted");
    expect(quota402.contractCategory).toBe("quota_exhausted");

    const insufficientQuota = classifyModelError(
      new Error("429 insufficient_quota: You exceeded your current quota")
    );
    expect(insufficientQuota.category).toBe("account_quota_exhausted");
  });

  test("classifies all enterprise governance and network categories accurately", () => {
    const cases: Array<[unknown, string]> = [
      [new ModelGatewayError("budget_exhausted", "Enterprise budget exceeded"), "budget_exhausted"],
      [new Error("cost_bearer_unknown: missing project bearer"), "cost_bearer_unknown"],
      [new Error("no_available_model in enterprise pool"), "no_available_model"],
      [new Error("capability_disabled: image_generate not enabled"), "capability_disabled"],
      [new Error("auth_revoked: employee session revoked"), "auth_revoked"],
      [new Error("ownership_stale: ownership_epoch_mismatch"), "ownership_stale"],
      [new Error("hub_unreachable: connection refused"), "hub_unreachable"],
      [new Error("policy_unconfirmed: stale policy cache"), "policy_unconfirmed"],
      [new Error("paused_needs_verification: external write unconfirmed"), "paused_needs_verification"],
      [new Error("401 unauthorized invalid_api_key"), "auth_invalid"],
      [new Error("503 Service Unavailable ECONNRESET"), "transient_network"],
      [new Error("unexpected parser failure"), "unknown"],
    ];

    for (const [error, expected] of cases) {
      expect(classifyModelError(error).category).toBe(expected as never);
    }
  });
});
