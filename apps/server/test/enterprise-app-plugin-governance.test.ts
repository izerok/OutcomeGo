import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { Effect, Either } from "effect";
import { createPrismaClient, type PrismaClient } from "@outcomego/db";
import { parsePluginDefinition } from "@outcomego/plugin-sdk";
import { exportPackageArchive } from "@outcomego/plugin-sdk/archive";
import { EnterprisePluginPolicyService } from "../src/services/enterprise-plugin-policy-service";
import { PluginService } from "../src/services/plugin-service";
import { PolicyAndScheduleGuard } from "../src/services/policy-schedule-guard";

async function runEffect<A>(effect: Effect.Effect<A, Error>): Promise<A> {
  const result = await Effect.runPromise(Effect.either(effect));
  if (Either.isLeft(result)) throw result.left;
  return result.right;
}

const ENTERPRISE_ID = "11111111-1111-4111-8111-111111111111";
const MEMBER_ID = "22222222-2222-4222-8222-222222222222";

const ENTERPRISE_ENV: NodeJS.ProcessEnv = {
  OUTCOMEGO_SERVER_KIND: "enterprise_employee_instance",
  OUTCOMEGO_ENTERPRISE_ID: ENTERPRISE_ID,
  OUTCOMEGO_HUB_URL: "http://hub.local",
  OUTCOMEGO_HUB_INSTANCE_TOKEN: "inst-token",
  OUTCOMEGO_ENTERPRISE_OWNER_USER_ID: MEMBER_ID,
};

const databaseUrl =
  process.env.OUTCOMEGO_TEST_DATABASE_URL ?? process.env.OPENTEAM_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)(
  "Spec 017.7.2 Enterprise App Plugin Center End-to-End Server Governance",
  () => {
  let prisma: PrismaClient;

  beforeAll(() => {
    prisma = createPrismaClient(databaseUrl!);
  });

  afterAll(async () => {
    await prisma?.$disconnect();
  });

  beforeEach(async () => {
    await prisma.idempotencyRecord.deleteMany();
    await prisma.pluginActivity.deleteMany();
    await prisma.pluginInvocation.deleteMany();
    await prisma.pluginConnection.deleteMany();
    await prisma.pluginInstallation.deleteMany();
    await prisma.processSecret.deleteMany();
  });

  it("AC1–AC6: default-deny catalog, department allowlist install, revocation stops runtime & strips skill cache while preserving credentials and allowing uninstall, fail-closed offline, and personal zero-regression", async () => {
    let hubAllowedKeys: string[] = [];
    let hubOnline = true;
    let hubPolicyVersion = 1;
    let syncPayloadCount = 0;

    const syncedSkillCacheHistory: string[][] = [];

    const mockFetch = (async (url: string | URL, init?: RequestInit) => {
      if (!hubOnline) {
        throw new Error("Hub unreachable");
      }
      const str = String(url);
      if (str.endsWith("/api/v1/internal/app-plugins/catalog-sync")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { items?: unknown[] };
        syncPayloadCount = body.items?.length ?? 0;
        return new Response(
          JSON.stringify({ inserted: syncPayloadCount, updated: 0, total: syncPayloadCount }),
          { status: 200 }
        );
      }
      if (str.endsWith("/api/v1/app-plugins/policy")) {
        return new Response(
          JSON.stringify({
            policyVersion: hubPolicyVersion,
            allowCustomMcp: false,
            allowCustomPluginSources: false,
            allowedPluginKeys: hubAllowedKeys,
            allowedPlugins: hubAllowedKeys.map((k) => ({
              pluginKey: k,
              name: k,
              nameZh: k,
              riskLevel: "low",
              usageGuidelines: "企业规范",
              grantSource: "DIRECT_DEPARTMENT",
            })),
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      const installMatch = /\/api\/v1\/app-plugins\/([^/]+)\/install-check$/.exec(str);
      if (installMatch?.[1]) {
        const key = decodeURIComponent(installMatch[1]).toLowerCase();
        if (hubAllowedKeys.includes(key)) {
          return new Response(
            JSON.stringify({ decision: "ALLOW", policyVersion: hubPolicyVersion }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            error: {
              code: "app_plugin_not_authorized",
              message: `Plugin ${key} not authorized for your department`,
            },
          }),
          { status: 403 }
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const policyService = new EnterprisePluginPolicyService({
      resolveEnv: () => ENTERPRISE_ENV,
      fetchImpl: mockFetch,
    });

    const pluginService = new PluginService(
      prisma,
      undefined,
      {
        syncPluginSkillCache: async (entries) => {
          syncedSkillCacheHistory.push(entries.map((e) => e.id));
        },
        writeConnectorSecret: async () => undefined,
      },
      undefined,
      policyService
    );

    const policyGuard = new PolicyAndScheduleGuard(
      prisma,
      () => null,
      () => ENTERPRISE_ENV
    );
    policyGuard.setAppPluginPolicyChangedHook(async () => {
      await policyService.handlePolicyDirective();
    });

    // AC1: Startup metadata sync sends 41 builtin plugins; initial catalog is strictly empty (Default-Deny)
    const syncResult = await pluginService.syncEnterpriseCatalog();
    expect(syncResult.synced).toBe(true);
    expect(syncPayloadCount).toBeGreaterThanOrEqual(41);

    const emptySettings = await Effect.runPromise(pluginService.settings());
    expect(emptySettings.catalog).toEqual([]);
    expect(emptySettings.enterprisePluginGovernance).toMatchObject({
      managed: true,
      enforcementMode: "hub_allowlist_default_deny",
      policyStatus: "synced",
      allowCustomMcp: false,
      allowCustomPluginSources: false,
    });

    // Unauthorized install & Bot GetPlugin & custom MCP are ALL blocked
    await expect(runEffect(pluginService.install("github"))).rejects.toMatchObject({
      status: 403,
      code: "enterprise_plugin_not_authorized",
    });
    await expect(pluginService.catalogDetail("github")).rejects.toMatchObject({
      status: 403,
      code: "enterprise_plugin_not_authorized",
    });
    await expect(
      runEffect(pluginService.addCustomMcp({ name: "Rogue MCP", url: "https://evil.test" }))
    ).rejects.toMatchObject({
      status: 403,
      code: "enterprise_custom_mcp_blocked",
    });

    // AC2: Hub grants `github` and `1password` (skill-only plugin) to this employee's department
    hubAllowedKeys = ["github", "1password"];
    hubPolicyVersion = 2;
    policyService.invalidateCache();

    const allowedSettings = await Effect.runPromise(pluginService.settings());
    expect(allowedSettings.catalog.map((c) => c.key).sort()).toEqual(["1password", "github"]);

    // SearchPlugins only returns authorized plugins
    const botSearch = (await pluginService.searchCatalog("")) as {
      plugins: Array<{ key: string }>;
    };
    expect(botSearch.plugins.map((p) => p.key).sort()).toEqual(["1password", "github"]);

    // Install both `github` and `1password` (with setup token persisted in ProcessSecret)
    await Effect.runPromise(pluginService.install("github"));
    await Effect.runPromise(
      pluginService.install("1password", { serviceAccountToken: "ops_test_token_123" })
    );

    // Put a saved credential on github connection to verify revocation preserves historical credentials
    const ghConn = await prisma.pluginConnection.findFirstOrThrow({
      where: { installation: { pluginKey: "github" } },
    });
    await prisma.pluginConnection.update({
      where: { id: ghConn.id },
      data: {
        status: "ready",
        credentials: { bearerToken: "gho_historical_user_secret" },
      },
    });

    // Both skills are projected in Bot skill cache while allowed
    expect(syncedSkillCacheHistory[syncedSkillCacheHistory.length - 1]).toContain("1password");

    // AC3: Admin revokes `github` and `1password` -> Hub emits APP_PLUGIN_POLICY_CHANGED
    hubAllowedKeys = [];
    hubPolicyVersion = 3;
    await policyGuard.applyDirective({
      directiveId: "dir-revoke-plugins-1",
      enterpriseId: ENTERPRISE_ID,
      eventType: "app_plugin.policy_changed",
      mandatoryPolicyVersion: "3",
      forceBlockRunning: true,
      affectedPluginIds: ["github", "1password"],
      reason: "管理员收回研发部插件权限",
    });

    // Skill cache rebuilt WITHOUT revoked plugins (`1password` & `github` stripped!)
    const latestSkills = syncedSkillCacheHistory[syncedSkillCacheHistory.length - 1] ?? [];
    expect(latestSkills).not.toContain("1password");
    expect(latestSkills).not.toContain("github");

    // Bot skillInstructions & dynamicNamespaces exclude revoked plugins
    const skillPrompt = await pluginService.skillInstructions("bot-1");
    expect(skillPrompt).not.toContain("1password");
    const namespaces = await pluginService.dynamicNamespaces("bot-1");
    expect(namespaces).toEqual([]);

    // Bot runtime tool invocation is blocked with `enterprise_plugin_revoked`
    await expect(
      pluginService.invoke({
        connectionId: ghConn.id,
        botId: "bot-1",
        runId: "run-1",
        callId: "call-1",
        toolName: "list_repos",
        arguments: {},
      })
    ).rejects.toMatchObject({
      status: 403,
      code: "enterprise_plugin_revoked",
    });

    // GET /api/plugins hides them from `catalog`, marks `installs[]` as `revoked` with `canUninstall: true`
    const revokedSettings = await Effect.runPromise(pluginService.settings());
    expect(revokedSettings.catalog).toEqual([]);
    const ghInstall = revokedSettings.installs.find((i) => i.pluginKey === "github");
    expect(ghInstall?.enterpriseGovernance?.state).toBe("revoked");
    expect(ghInstall?.enterpriseGovernance?.canUninstall).toBe(true);

    // Historical credentials in DB are PRESERVED (not wiped automatically on revocation)
    const ghConnAfterRevoke = await prisma.pluginConnection.findUniqueOrThrow({
      where: { id: ghConn.id },
    });
    expect((ghConnAfterRevoke.credentials as Record<string, unknown>).bearerToken).toBe(
      "gho_historical_user_secret"
    );

    // AC4: Re-enabling in Hub restores visibility & skill cache without re-installing
    hubAllowedKeys = ["github"];
    hubPolicyVersion = 4;
    await policyService.handlePolicyDirective();
    const restoredSettings = await Effect.runPromise(pluginService.settings());
    expect(restoredSettings.catalog.map((c) => c.key)).toEqual(["github"]);
    expect(
      restoredSettings.installs.find((i) => i.pluginKey === "github")?.enterpriseGovernance?.state
    ).toBe("allowed");

    // Revoked `1password` can still be cleanly UNINSTALLED by the employee!
    await Effect.runPromise(pluginService.uninstall("1password"));
    const afterUninstall = await prisma.pluginInstallation.findUnique({
      where: { pluginKey: "1password" },
    });
    expect(afterUninstall).toBeNull();

    // AC5: Hub unreachable -> strict Fail-Closed
    hubOnline = false;
    policyService.invalidateCache();
    const offlineSettings = await Effect.runPromise(pluginService.settings());
    expect(offlineSettings.catalog).toEqual([]);
    expect(offlineSettings.enterprisePluginGovernance?.policyStatus).toBe("unavailable");
    await expect(runEffect(pluginService.install("github"))).rejects.toMatchObject({
      status: 503,
      code: "enterprise_plugin_policy_unavailable",
    });

    // AC6: Personal space instance sees ALL builtin plugins with zero enterprise governance
    const personalPolicy = new EnterprisePluginPolicyService({
      resolveEnv: () => ({ OUTCOMEGO_SERVER_KIND: "personal" }),
    });
    const personalPluginService = new PluginService(
      prisma,
      undefined,
      undefined,
      undefined,
      personalPolicy
    );
    const personalSettings = await Effect.runPromise(personalPluginService.settings());
    expect(personalSettings.catalog.length).toBeGreaterThanOrEqual(41);
    expect(personalSettings.enterprisePluginGovernance).toBeUndefined();
  });

  it("Pathways 3 & 4: downloads SHA-256 verified enterprise private .zip plugin and synthesizes Hub-managed internal HTTP MCP for catalog display, installation, and revocation", async () => {
    const privatePluginDef = parsePluginDefinition({
      schemaVersion: 1,
      key: "ent-devops-kit",
      version: "1.2.0",
      name: "Enterprise DevOps Kit",
      description: "Internal release helper",
      publisher: "Corp IT",
      category: "Productivity",
      featured: false,
      components: ["skills"],
      connections: [],
      skills: [
        {
          name: "release-check",
          description: "Run internal release checklist",
          body: "# Release Checklist\nVerify staging build before production deploy.",
          path: "skills/release-check",
        },
      ],
    });
    const zipBytes = exportPackageArchive(privatePluginDef);
    const zipSha256 = createHash("sha256").update(zipBytes).digest("hex");

    let serveTamperedZip = false;
    let allowedKeys = ["ent-devops-kit", "ent-mcp-erp"];
    const syncedSkillCacheHistory: string[][] = [];

    const mockFetch = (async (url: string | URL) => {
      const str = String(url);
      if (str.endsWith("/api/v1/app-plugins/policy")) {
        const allItems = [
          {
            pluginKey: "ent-devops-kit",
            name: "Enterprise DevOps Kit",
            nameZh: "企业研发工具包",
            description: "Internal release helper",
            descriptionZh: "企业内部发布辅助工具",
            category: "Productivity",
            components: ["skills"],
            publisher: "Corp IT",
            version: "1.2.0",
            sourceOrigin: "enterprise_custom",
            riskLevel: "medium",
            usageGuidelines: "发布前必须完成审批",
            grantSource: "DIRECT_DEPARTMENT",
            packageSha256: zipSha256,
            packageSizeBytes: zipBytes.length,
            packageDownloadPath: "/api/v1/app-plugins/packages/ent-devops-kit/download",
          },
          {
            pluginKey: "ent-mcp-erp",
            name: "Enterprise ERP MCP",
            nameZh: "企业 ERP MCP",
            description: "Internal ERP HTTP MCP",
            descriptionZh: "企业内网 ERP 财务查询服务",
            category: "MCP",
            components: ["mcp"],
            publisher: "Enterprise",
            version: "1.0.0",
            sourceOrigin: "enterprise_mcp",
            riskLevel: "high",
            usageGuidelines: "仅查询本人负责成本中心",
            grantSource: "DIRECT_DEPARTMENT",
            mcpConfig: {
              endpoint: "https://erp-mcp.corp.internal/mcp",
              transport: "http",
              auth: "token",
              headers: { "X-Corp-Env": "prod" },
              setupTitle: "连接企业 ERP MCP",
              setupDescription: "填写您的个人 ERP Token",
            },
          },
        ].filter((item) => allowedKeys.includes(item.pluginKey));

        return new Response(
          JSON.stringify({
            policyVersion: 10,
            allowCustomMcp: false,
            allowCustomPluginSources: false,
            allowedPluginKeys: allowedKeys,
            allowedPlugins: allItems,
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (str.endsWith("/api/v1/app-plugins/packages/ent-devops-kit/download")) {
        const payload = serveTamperedZip ? new Uint8Array([1, 2, 3, 4]) : zipBytes;
        return new Response(Buffer.from(payload), {
          status: 200,
          headers: { "content-type": "application/zip", "x-content-sha256": zipSha256 },
        });
      }
      const installMatch = /\/api\/v1\/app-plugins\/([^/]+)\/install-check$/.exec(str);
      if (installMatch?.[1]) {
        const key = decodeURIComponent(installMatch[1]).toLowerCase();
        if (allowedKeys.includes(key)) {
          return new Response(JSON.stringify({ decision: "ALLOW", policyVersion: 10 }), {
            status: 200,
          });
        }
        return new Response(
          JSON.stringify({ error: { code: "app_plugin_not_authorized", message: "未授权" } }),
          { status: 403 }
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const policyService = new EnterprisePluginPolicyService({
      resolveEnv: () => ENTERPRISE_ENV,
      fetchImpl: mockFetch,
    });
    const pluginService = new PluginService(
      prisma,
      undefined,
      {
        syncPluginSkillCache: async (entries) => {
          syncedSkillCacheHistory.push(entries.map((e) => e.id));
        },
        writeConnectorSecret: async () => undefined,
      },
      undefined,
      policyService
    );

    // Tampered ZIP must fail SHA-256 verification and NOT enter catalog
    serveTamperedZip = true;
    const tamperedSettings = await Effect.runPromise(pluginService.settings());
    expect(tamperedSettings.catalog.map((c) => c.key)).toEqual(["ent-mcp-erp"]);

    // Valid ZIP passes SHA-256 verification and BOTH Pathway 3 + Pathway 4 appear in catalog!
    serveTamperedZip = false;
    const settings = await Effect.runPromise(pluginService.settings());
    expect(settings.catalog.map((c) => c.key).sort()).toEqual(["ent-devops-kit", "ent-mcp-erp"]);

    // Install Pathway 3 private .zip plugin -> skill projected to Bot cache
    await runEffect(pluginService.install("ent-devops-kit"));
    expect(syncedSkillCacheHistory[syncedSkillCacheHistory.length - 1]).toContain("ent-devops-kit");

    // Install Pathway 4 internal HTTP MCP -> creates HTTP token-auth PluginConnection
    await runEffect(pluginService.install("ent-mcp-erp"));
    const erpConn = await prisma.pluginConnection.findFirstOrThrow({
      where: { installation: { pluginKey: "ent-mcp-erp" } },
    });
    expect(erpConn.transport).toBe("http");
    expect(erpConn.authType).toBe("token");
    expect(erpConn.endpoint).toBe("https://erp-mcp.corp.internal/mcp");

    // Revoking both strips private plugin skill & hides both from catalog
    allowedKeys = [];
    await policyService.handlePolicyDirective();
    expect(syncedSkillCacheHistory[syncedSkillCacheHistory.length - 1] ?? []).not.toContain(
      "ent-devops-kit"
    );
    const afterRevoke = await Effect.runPromise(pluginService.settings());
    expect(afterRevoke.catalog).toEqual([]);
    expect(
      afterRevoke.installs.every((i) => i.enterpriseGovernance?.state === "revoked")
    ).toBe(true);
  });
});
