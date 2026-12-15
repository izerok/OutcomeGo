import { describe, expect, test } from "bun:test";
import {
  MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES,
  MANDATORY_ENTERPRISE_INSTANCE_CAPABILITIES,
  OUTCOMEGO_API_PROTOCOL_VERSION,
} from "@outcomego/contracts/version-compatibility";
import {
  authHeadersForUrl,
  createOutcomeGoAuthClient,
  discoverServerConfig,
  parseEnterpriseErrorEnvelope,
  validateServerForIntent,
} from "../src/auth";
import { createOutcomeGoClient } from "../src/client";
import {
  buildOutcomeGoClientHeaders,
  createJsonTransport,
  OUTCOMEGO_CLIENT_HEADERS,
} from "../src/http";

describe("common client metadata headers", () => {
  test("attaches all five OutcomeGo client headers while preserving per-request overrides", async () => {
    const captured: Headers[] = [];
    const transport = createJsonTransport({
      baseUrl: "https://hub.corp.test",
      clientMetadata: {
        clientType: "desktop",
        clientVersion: "0.2.0",
        clientProtocol: OUTCOMEGO_API_PROTOCOL_VERSION,
        clientCapabilities: [
          "space_isolation_v1",
          "hide_model_settings_v1",
          "space_isolation_v1",
        ],
        spaceIntent: "enterprise",
      },
      fetch: async (_input, init) => {
        captured.push(new Headers(init?.headers));
        return Response.json({ ok: true });
      },
    });

    await transport.request("/api/v0/ping");
    expect(captured[0]?.get(OUTCOMEGO_CLIENT_HEADERS.clientType)).toBe("desktop");
    expect(captured[0]?.get(OUTCOMEGO_CLIENT_HEADERS.clientVersion)).toBe("0.2.0");
    expect(captured[0]?.get(OUTCOMEGO_CLIENT_HEADERS.clientProtocol)).toBe(
      String(OUTCOMEGO_API_PROTOCOL_VERSION)
    );
    expect(captured[0]?.get(OUTCOMEGO_CLIENT_HEADERS.clientCapabilities)).toBe(
      "space_isolation_v1,hide_model_settings_v1"
    );
    expect(captured[0]?.get(OUTCOMEGO_CLIENT_HEADERS.spaceIntent)).toBe("enterprise");

    // Per-request space intent override takes precedence over default metadata
    await transport.request("/api/auth/config", {
      headers: { [OUTCOMEGO_CLIENT_HEADERS.spaceIntent]: "auto" },
    });
    expect(captured[1]?.get(OUTCOMEGO_CLIENT_HEADERS.spaceIntent)).toBe("auto");

    // No headers emitted when metadata is omitted (100% legacy personal server compatibility)
    expect(buildOutcomeGoClientHeaders(undefined)).toEqual({});
    expect(
      authHeadersForUrl("https://hub.corp.test", "tok", "/api/v0/assets/1", {
        clientType: "web",
        spaceIntent: "enterprise",
      })
    ).toEqual({
      "X-OutcomeGo-Client-Type": "web",
      "X-OutcomeGo-Space-Intent": "enterprise",
      authorization: "Bearer tok",
    });
  });

  test("normalizes Hub uppercase error codes in JSON transport responses", async () => {
    const transport = createJsonTransport({
      baseUrl: "https://hub.corp.test",
      fetch: async () =>
        Response.json(
          {
            error: {
              code: "SERVER_TYPE_MISMATCH",
              message: "Endpoint does not match requested space",
              details: { actionHint: "enable_enterprise_mode" },
            },
          },
          { status: 400 }
        ),
    });

    await expect(transport.request("/api/v0/test")).rejects.toMatchObject({
      code: "space_kind_mismatch",
      status: 400,
      details: {
        actionHint: "enable_enterprise_mode",
        hubErrorCode: "SERVER_TYPE_MISMATCH",
      },
    });

    expect(
      parseEnterpriseErrorEnvelope({
        error: {
          code: "CLIENT_INCOMPATIBLE_MANDATORY",
          message: "Upgrade required",
          details: { missingCapabilities: ["hide_model_settings_v1"], traceId: "tr-1" },
        },
      })
    ).toEqual({
      rawCode: "CLIENT_INCOMPATIBLE_MANDATORY",
      code: "enterprise_capability_missing",
      message: "Upgrade required",
      missingCapabilities: ["hide_model_settings_v1"],
      hubErrorCode: "CLIENT_INCOMPATIBLE_MANDATORY",
      actionHint: null,
      traceId: "tr-1",
    });
  });
});

describe("discoverServerConfig and validateServerForIntent", () => {
  test("interprets legacy personal server without serverKind as personal in personal mode, and blocks in enterprise mode", async () => {
    const seenIntents: Array<string | null> = [];
    const config = await discoverServerConfig("https://home.example:8787/", {
      intent: "personal",
      clientMetadata: { clientType: "desktop", clientVersion: "0.2.0" },
      fetch: async (_url, init) => {
        seenIntents.push(new Headers(init?.headers).get(OUTCOMEGO_CLIENT_HEADERS.spaceIntent));
        return Response.json({ mode: "required" });
      },
    });

    expect(seenIntents).toEqual(["personal"]);
    expect(config).toMatchObject({
      baseUrl: "https://home.example:8787",
      mode: "required",
      resolvedServerKind: "personal",
      legacyServer: true,
    });

    const personalCheck = validateServerForIntent(config, "personal");
    expect(personalCheck).toMatchObject({
      ok: true,
      spaceKind: "personal",
      serverKind: "personal",
      legacyServer: true,
    });

    const enterpriseCheck = validateServerForIntent(config, "enterprise");
    expect(enterpriseCheck).toMatchObject({
      ok: false,
      code: "space_kind_mismatch",
    });
  });

  test("blocks enterprise_hub in personal mode and personal server in enterprise mode", () => {
    const hubConfig = {
      mode: "required" as const,
      serverKind: "enterprise_hub" as const,
      space: {
        spaceKind: "enterprise" as const,
        enterpriseId: "ent-1",
        enterpriseName: "Acme Corp",
      },
      compatibility: {
        minimumClientVersion: "0.2.0",
        mandatoryClientCapabilities: [...MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES],
      },
    };

    expect(validateServerForIntent(hubConfig, "personal")).toMatchObject({
      ok: false,
      code: "space_kind_mismatch",
      serverKind: "enterprise_hub",
      actionHint: "enable_enterprise_mode",
    });

    expect(
      validateServerForIntent(
        {
          mode: "required",
          serverKind: "personal",
          space: { spaceKind: "personal" },
        },
        "enterprise"
      )
    ).toMatchObject({
      ok: false,
      code: "space_kind_mismatch",
      serverKind: "personal",
      actionHint: "disable_enterprise_mode_or_check_url",
    });
  });

  test("blocks enterprise_employee_instance in personal, enterprise, and auto modes with Hub guidance", () => {
    const instanceConfig = {
      mode: "required" as const,
      serverKind: "enterprise_employee_instance" as const,
      space: {
        spaceKind: "enterprise" as const,
        enterpriseId: "ent-1",
        enterpriseName: "Acme Corp",
      },
    };

    for (const intent of ["personal", "enterprise", "auto"] as const) {
      const result = validateServerForIntent(instanceConfig, intent);
      expect(result).toMatchObject({
        ok: false,
        code: "space_kind_mismatch",
        serverKind: "enterprise_employee_instance",
        actionHint: "use_enterprise_hub",
      });
      if (!result.ok) {
        expect(result.message.toLowerCase()).toContain("hub");
      }
    }
  });

  test("enforces three-party enterprise capability and version gating when clientInfo is provided", () => {
    const hubConfig = {
      mode: "required" as const,
      serverKind: "enterprise_hub" as const,
      space: {
        spaceKind: "enterprise" as const,
        enterpriseId: "ent-1",
        enterpriseName: "Acme Corp",
      },
      compatibility: {
        minimumClientVersion: "0.2.0",
        mandatoryClientCapabilities: [...MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES],
        mandatoryInstanceCapabilities: [...MANDATORY_ENTERPRISE_INSTANCE_CAPABILITIES],
      },
    };

    // Missing hide_model_settings_v1 must be hard-blocked
    const missingCap = validateServerForIntent(hubConfig, "enterprise", {
      version: "0.2.0",
      capabilities: ["space_isolation_v1", "enterprise_disconnect_fail_closed_v1", "bot_ownership_guard_v1"],
    });
    expect(missingCap).toMatchObject({
      ok: false,
      code: "enterprise_capability_missing",
      missingCapabilities: ["hide_model_settings_v1"],
    });

    // Old client version must be hard-blocked
    const oldClient = validateServerForIntent(hubConfig, "enterprise", {
      version: "0.1.9",
      capabilities: [...MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES],
    });
    expect(oldClient).toMatchObject({
      ok: false,
      code: "enterprise_client_upgrade_required",
    });

    // Compliant client + compliant employee instance succeeds
    const okResult = validateServerForIntent(hubConfig, "enterprise", {
      version: "0.2.0",
      capabilities: [...MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES],
      employeeInstance: {
        version: "0.2.0",
        capabilities: [...MANDATORY_ENTERPRISE_INSTANCE_CAPABILITIES],
      },
    });
    expect(okResult).toMatchObject({
      ok: true,
      spaceKind: "enterprise",
      serverKind: "enterprise_hub",
    });
    if (okResult.ok) {
      expect(okResult.compatibilityResult?.allowed).toBe(true);
    }
  });

  test("hosted web (intent: auto) returns hosted_space_unknown on probe failures or malformed structures", async () => {
    // 1. Network failure
    await expect(
      discoverServerConfig("https://hosted.example", {
        intent: "auto",
        fetch: async () => {
          throw new Error("network down");
        },
      })
    ).rejects.toMatchObject({ code: "hosted_space_unknown" });

    // 2. HTTP 500
    await expect(
      discoverServerConfig("https://hosted.example", {
        intent: "auto",
        fetch: async () => new Response("Internal error", { status: 500 }),
      })
    ).rejects.toMatchObject({ code: "hosted_space_unknown" });

    // 3. Legacy server omitting serverKind -> hosted web refuses to guess
    await expect(
      discoverServerConfig("https://hosted.example", {
        intent: "auto",
        fetch: async () => Response.json({ mode: "required" }),
      })
    ).rejects.toMatchObject({ code: "hosted_space_unknown" });

    // 4. Invalid serverKind
    await expect(
      discoverServerConfig("https://hosted.example", {
        intent: "auto",
        fetch: async () => Response.json({ mode: "required", serverKind: "mystery" }),
      })
    ).rejects.toMatchObject({ code: "hosted_space_unknown" });

    // 5. Enterprise Hub missing enterpriseId
    await expect(
      discoverServerConfig("https://hosted.example", {
        intent: "auto",
        fetch: async () =>
          Response.json({
            mode: "required",
            serverKind: "enterprise_hub",
            space: { spaceKind: "enterprise" },
          }),
      })
    ).rejects.toMatchObject({ code: "hosted_space_unknown" });

    // 6. Auth client helper surfaces hosted_space_unknown as structured validation failure
    const authClient = createOutcomeGoAuthClient({
      baseUrl: "https://hosted.example",
      fetch: async () => new Response("<html>Bad gateway</html>", { status: 502 }),
    });
    expect(await authClient.validateServerForIntent("auto")).toMatchObject({
      ok: false,
      code: "hosted_space_unknown",
    });

    // 7. Pure validateServerForIntent also refuses to guess on null / missing serverKind
    expect(validateServerForIntent(null, "auto")).toMatchObject({
      ok: false,
      code: "hosted_space_unknown",
    });
    expect(validateServerForIntent({ mode: "required" }, "auto")).toMatchObject({
      ok: false,
      code: "hosted_space_unknown",
    });

    // 8. Valid explicit hosted personal and enterprise responses succeed
    expect(
      validateServerForIntent({ mode: "required", serverKind: "personal" }, "auto")
    ).toMatchObject({
      ok: true,
      spaceKind: "personal",
      serverKind: "personal",
    });
    expect(
      validateServerForIntent(
        {
          mode: "required",
          serverKind: "enterprise_hub",
          space: { spaceKind: "enterprise", enterpriseId: "ent-9", enterpriseName: "Corp Nine" },
        },
        "auto"
      )
    ).toMatchObject({
      ok: true,
      spaceKind: "enterprise",
      serverKind: "enterprise_hub",
    });
  });
});

describe("workspace model governance client APIs", () => {
  test("fetches workspace model policy, scrubs personal token usage via allow-list, and resolves paused run verification", async () => {
    const requests: Array<{ url: string; method: string; body: string | null }> = [];
    const client = createOutcomeGoClient({
      baseUrl: "https://hub.corp.test",
      clientMetadata: {
        clientType: "web",
        clientVersion: "0.2.0",
        spaceIntent: "enterprise",
      },
      fetch: async (input, init) => {
        const url = String(input);
        requests.push({
          url,
          method: init?.method ?? "GET",
          body: typeof init?.body === "string" ? init.body : null,
        });
        if (url.endsWith("/api/workspace/model-policy")) {
          return Response.json({
            spaceMode: "enterprise",
            spaceId: "ent-1",
            allowModelConfiguration: false,
            hideModelSettings: true,
            modelSourceMode: "hub_managed",
            enabledCapabilities: ["chat", "planning", "image_generate"],
            acpEnabled: false,
            policyConfirmed: true,
            updatedAt: "2026-12-15T10:00:00.000Z",
          });
        }
        if (url.includes("/api/workspace/token-usage")) {
          // Simulate a leaky upstream trying to return forbidden provider/model/cost/budget/other-user fields
          return Response.json({
            spaceMode: "enterprise",
            spaceId: "ent-1",
            status: "ready",
            totalTokens: 12345,
            inputTokens: 10000,
            outputTokens: 2345,
            windowLabel: "2026-12",
            updatedAt: "2026-12-15T10:05:00.000Z",
            providerId: "anthropic",
            modelId: "claude-sonnet-4",
            accountId: "corp-key-1",
            costUsd: 4.56,
            budgetLimitUsd: 500,
            otherUsers: [{ userId: "bob", totalTokens: 999 }],
          });
        }
        if (url.endsWith("/api/v0/runs/run-123/verification")) {
          return Response.json({
            runId: "run-123",
            decision: "verified_continue",
            status: "queued",
            resumed: true,
          });
        }
        return new Response("Not found", { status: 404 });
      },
    });

    const policy = await client.getWorkspaceModelPolicy();
    expect(policy).toMatchObject({
      spaceMode: "enterprise",
      allowModelConfiguration: false,
      hideModelSettings: true,
      modelSourceMode: "hub_managed",
    });

    const usage = await client.getPersonalTokenUsage({ window: "2026-12" });
    expect(usage).toEqual({
      spaceMode: "enterprise",
      spaceId: "ent-1",
      status: "ready",
      totalTokens: 12345,
      inputTokens: 10000,
      outputTokens: 2345,
      windowLabel: "2026-12",
      updatedAt: "2026-12-15T10:05:00.000Z",
    });
    expect("providerId" in usage).toBe(false);
    expect("modelId" in usage).toBe(false);
    expect("accountId" in usage).toBe(false);
    expect("costUsd" in usage).toBe(false);
    expect("budgetLimitUsd" in usage).toBe(false);
    expect("otherUsers" in usage).toBe(false);

    const resolved = await client.resolvePausedRunVerification("run-123", "verified_continue", {
      note: "Checked external email manually",
    });
    expect(resolved).toMatchObject({
      runId: "run-123",
      decision: "verified_continue",
      resumed: true,
    });
    expect(requests[2]).toEqual({
      url: "https://hub.corp.test/api/v0/runs/run-123/verification",
      method: "POST",
      body: JSON.stringify({
        decision: "verified_continue",
        note: "Checked external email manually",
      }),
    });

    // Unknown token usage status must never coerce totalTokens to 0
    const unknownClient = createOutcomeGoClient({
      baseUrl: "https://hub.corp.test",
      fetch: async () =>
        Response.json({
          spaceMode: "enterprise",
          spaceId: "ent-1",
          status: "unknown",
          totalTokens: 0,
          inputTokens: 0,
          outputTokens: 0,
          windowLabel: "current_period",
          updatedAt: null,
        }),
    });
    const unknownUsage = await unknownClient.getPersonalTokenUsage();
    expect(unknownUsage.status).toBe("unknown");
    expect(unknownUsage.totalTokens).toBeNull();
    expect(unknownUsage.inputTokens).toBeNull();
    expect(unknownUsage.outputTokens).toBeNull();
  });
});
