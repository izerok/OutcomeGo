import { describe, expect, it } from "bun:test";
import { ApiError } from "@outcomego/contracts";
import {
  buildCatalogSyncPayload,
  EnterprisePluginPolicyService,
} from "../src/services/enterprise-plugin-policy-service";

const ENTERPRISE_ENV: NodeJS.ProcessEnv = {
  OUTCOMEGO_SERVER_KIND: "enterprise_employee_instance",
  OUTCOMEGO_ENTERPRISE_ID: "11111111-1111-4111-8111-111111111111",
  OUTCOMEGO_HUB_URL: "http://hub.internal",
  OUTCOMEGO_HUB_INSTANCE_TOKEN: "inst-secret-token",
  OUTCOMEGO_ENTERPRISE_OWNER_USER_ID: "22222222-2222-4222-8222-222222222222",
  OUTCOMEGO_ENTERPRISE_PLUGIN_POLICY_TTL_MS: "5000",
};

const PERSONAL_ENV: NodeJS.ProcessEnv = {
  OUTCOMEGO_SERVER_KIND: "personal",
};

describe("Spec 017.7.2 EnterprisePluginPolicyService", () => {
  it("completely bypasses Hub policy in personal space with zero network calls", async () => {
    let called = 0;
    const svc = new EnterprisePluginPolicyService({
      resolveEnv: () => PERSONAL_ENV,
      fetchImpl: (async () => {
        called += 1;
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
    });

    expect(svc.isEnterpriseManaged()).toBe(false);
    const policy = await svc.getEffectivePolicy();
    expect(policy.managed).toBe(false);
    await svc.assertPluginInstallAllowed("github");
    await svc.assertPluginAllowed("github", { mode: "runtime" });
    await svc.assertCustomMcpAllowed();
    await svc.assertCustomPluginSourceAllowed("https://example.com/plugin.zip");
    expect(called).toBe(0);
  });

  it("enforces fail-closed default-deny when Hub is unreachable and never falls back to stale cache", async () => {
    let clock = 1_000_000;
    let shouldFail = false;
    let policyCalls = 0;

    const svc = new EnterprisePluginPolicyService({
      resolveEnv: () => ENTERPRISE_ENV,
      now: () => clock,
      fetchImpl: (async (url: string | URL) => {
        const str = String(url);
        if (str.endsWith("/api/v1/app-plugins/policy")) {
          policyCalls += 1;
          if (shouldFail) {
            throw new Error("ECONNREFUSED");
          }
          return new Response(
            JSON.stringify({
              policyVersion: 3,
              allowCustomMcp: false,
              allowCustomPluginSources: false,
              allowedPluginKeys: ["github"],
              allowedPlugins: [
                {
                  pluginKey: "github",
                  name: "GitHub",
                  nameZh: "GitHub",
                  riskLevel: "medium",
                  usageGuidelines: "仅限企业组织仓库",
                  grantSource: "INHERITED_PARENT_DEPARTMENT",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          );
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch,
    });

    // Fresh fetch caches for 5s
    const p1 = await svc.getEffectivePolicy();
    expect(p1.managed).toBe(true);
    expect(p1.policyStatus).toBe("synced");
    expect(p1.allowedPluginKeys.has("github")).toBe(true);
    expect(p1.allowedPluginKeys.has("ramp")).toBe(false);
    await svc.assertPluginAllowed("github");

    // Cache hit within TTL does not refetch
    clock += 2_000;
    await svc.getEffectivePolicy();
    expect(policyCalls).toBe(1);

    // Unauthorized plugin is blocked
    await expect(svc.assertPluginAllowed("ramp", { mode: "manage" })).rejects.toMatchObject({
      status: 403,
      code: "enterprise_plugin_not_authorized",
    });
    await expect(svc.assertPluginAllowed("ramp", { mode: "runtime" })).rejects.toMatchObject({
      status: 403,
      code: "enterprise_plugin_revoked",
    });
    await expect(svc.assertCustomMcpAllowed()).rejects.toMatchObject({
      status: 403,
      code: "enterprise_custom_mcp_blocked",
    });

    // After TTL expires and Hub goes offline -> strict Fail-Closed (does NOT reuse stale github allow)
    clock += 10_000;
    shouldFail = true;
    const p2 = await svc.getEffectivePolicy();
    expect(p2.policyStatus).toBe("unavailable");
    expect(p2.allowedPluginKeys.size).toBe(0);
    await expect(svc.assertPluginAllowed("github", { mode: "runtime" })).rejects.toMatchObject({
      status: 503,
      code: "enterprise_plugin_policy_unavailable",
    });
  });

  it("executes live install-check on Hub and maps 403 / 409 / 503 deterministically", async () => {
    const calls: string[] = [];
    const svc = new EnterprisePluginPolicyService({
      resolveEnv: () => ENTERPRISE_ENV,
      fetchImpl: (async (url: string | URL) => {
        const str = String(url);
        calls.push(str);
        if (str.endsWith("/api/v1/app-plugins/github/install-check")) {
          return new Response(JSON.stringify({ decision: "ALLOW", policyVersion: 4 }), {
            status: 200,
          });
        }
        if (str.endsWith("/api/v1/app-plugins/siyuan/install-check")) {
          return new Response(
            JSON.stringify({ error: { code: "app_plugin_disabled", message: "已停用" } }),
            { status: 409 }
          );
        }
        if (str.endsWith("/api/v1/app-plugins/ramp/install-check")) {
          return new Response(
            JSON.stringify({ error: { code: "app_plugin_not_authorized", message: "未授权" } }),
            { status: 403 }
          );
        }
        throw new Error("Hub offline");
      }) as unknown as typeof fetch,
    });

    await svc.assertPluginInstallAllowed("github");
    await expect(svc.assertPluginInstallAllowed("siyuan")).rejects.toMatchObject({
      status: 409,
      code: "enterprise_plugin_disabled",
    });
    await expect(svc.assertPluginInstallAllowed("ramp")).rejects.toMatchObject({
      status: 403,
      code: "enterprise_plugin_not_authorized",
    });
    await expect(svc.assertPluginInstallAllowed("unknown")).rejects.toBeInstanceOf(ApiError);
    expect(calls.length).toBe(4);
  });

  it("builds metadata-only catalog sync payload without scripts or credentials and triggers revocation handler on directive", async () => {
    const payload = buildCatalogSyncPayload([
      {
        key: "github",
        version: "1.2.3",
        name: "GitHub",
        description: "Manage repos",
        publisher: "OpenTeam",
        category: "Productivity",
        components: ["mcp", "skills"],
        files: {
          "locales/zh-CN.json": JSON.stringify({ GitHub: "GitHub", "Manage repos": "管理仓库" }),
          "scripts/secret.sh": "echo should-never-be-synced",
        },
      } as never,
    ]);
    expect(payload).toEqual([
      {
        pluginKey: "github",
        name: "GitHub",
        nameZh: "GitHub",
        description: "Manage repos",
        descriptionZh: "管理仓库",
        category: "Productivity",
        components: ["mcp", "skills"],
        publisher: "OpenTeam",
        version: "1.2.3",
      },
    ]);

    let invalidatedAllowedCount = -1;
    const svc = new EnterprisePluginPolicyService({
      resolveEnv: () => ENTERPRISE_ENV,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ policyVersion: 5, allowedPluginKeys: [] }), {
          status: 200,
        })) as unknown as typeof fetch,
      onPolicyInvalidated: (policy) => {
        invalidatedAllowedCount = policy.allowedPluginKeys.size;
      },
    });
    await svc.handlePolicyDirective();
    expect(invalidatedAllowedCount).toBe(0);
  });
});
