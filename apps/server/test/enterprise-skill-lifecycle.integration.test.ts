import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES } from "@outcomego/contracts";
import { createPrismaClient, type PrismaClient } from "@outcomego/db";
import { AgentDataStore } from "@outcomego/messaging";
import { errorResponse } from "../src/http";
import type { RouteContext } from "../src/routes/context";
import { enterpriseTemplateRoutes } from "../src/routes/template";
import {
  createEnterpriseTemplateServices,
  type EnterpriseHubTemplateGateway,
} from "../src/services/enterprise-template-service";

const ENT_ID = randomUUID();
const OWNER_ID = randomUUID();
const SKILL_ASSET_ID = randomUUID();
const SKILL_BODY = "# 费用报销合规审阅\n\n1. 核对发票抬头\n2. 校验审批单据";
const SKILL_SHA = createHash("sha256")
  .update(JSON.stringify({ skillBody: SKILL_BODY, skillFrontmatter: {}, supportingFiles: [] }), "utf8")
  .digest("hex");

describe("Spec 017.7.1 Enterprise Skill One-Click Install / Uninstall, Managed Protection & Real-Time Suspension", () => {
  let prisma: PrismaClient;
  let dataRoot: string;
  let agentData: AgentDataStore;
  let prevServerKind: string | undefined;
  let prevEnterpriseId: string | undefined;
  let prevOwnerId: string | undefined;

  beforeAll(async () => {
    const dbUrl = process.env.OUTCOMEGO_TEST_DATABASE_URL || process.env.DATABASE_URL;
    prisma = createPrismaClient(dbUrl);
    dataRoot = await mkdtemp(join(tmpdir(), "og-ent-skill-test-"));
    agentData = new AgentDataStore(prisma, { root: dataRoot, workspaceRoot: dataRoot });

    prevServerKind = process.env.OUTCOMEGO_SERVER_KIND;
    prevEnterpriseId = process.env.OUTCOMEGO_ENTERPRISE_ID;
    prevOwnerId = process.env.OUTCOMEGO_ENTERPRISE_OWNER_USER_ID;
  });

  afterAll(async () => {
    if (prevServerKind === undefined) delete process.env.OUTCOMEGO_SERVER_KIND;
    else process.env.OUTCOMEGO_SERVER_KIND = prevServerKind;
    if (prevEnterpriseId === undefined) delete process.env.OUTCOMEGO_ENTERPRISE_ID;
    else process.env.OUTCOMEGO_ENTERPRISE_ID = prevEnterpriseId;
    if (prevOwnerId === undefined) delete process.env.OUTCOMEGO_ENTERPRISE_OWNER_USER_ID;
    else process.env.OUTCOMEGO_ENTERPRISE_OWNER_USER_ID = prevOwnerId;
    if (prisma) await prisma.$disconnect();
    await rm(dataRoot, { recursive: true, force: true });
  });

  function setEnterpriseEnv() {
    process.env.OUTCOMEGO_SERVER_KIND = "enterprise_employee_instance";
    process.env.OUTCOMEGO_ENTERPRISE_ID = ENT_ID;
    process.env.OUTCOMEGO_ENTERPRISE_OWNER_USER_ID = OWNER_ID;
  }

  test("installs enterprise skill to isolated enterprise-skills/, blocks local tampering, physically removes on TOOL_SUSPENDED directive, and supports reinstall + uninstall", async () => {
    setEnterpriseEnv();

    let skillApproved = true;
    const directivesQueue: Array<{
      directiveId: string;
      enterpriseId: string;
      eventType: "asset.suspended";
      affectedAssetIds: string[];
      affectedAssetKeys: string[];
      mandatoryPolicyVersion: string;
      reason: string;
    }> = [];

    const mockHub: EnterpriseHubTemplateGateway = {
      submitForReview: async (payload) => ({
        submissionId: randomUUID(),
        templateId: randomUUID(),
        status: "pending_review",
        digest: payload.digest,
      }),
      listCatalog: async () => ({ items: [] }),
      instantiationCheck: async () => {
        throw new Error("not used in this test");
      },
      preflightCheck: async () => {
        throw new Error("not used in this test");
      },
      pullDirectives: async () => ({
        directives: [...directivesQueue],
        latestMandatoryPolicyVersion: directivesQueue.length > 0 ? "2" : "1",
      }),
      getPermissions: async () => ({
        canSubmitTemplate: true,
        isEnterpriseAdmin: false,
        inSubmitterAllowlist: true,
        memberStatus: "ACTIVE",
        memberType: "EMPLOYEE",
        reason: "Allowlisted",
      }),
      listAssets: async () => ({
        items: skillApproved
          ? [
              {
                assetId: SKILL_ASSET_ID,
                enterpriseId: ENT_ID,
                assetKey: "skill-expense-review",
                kind: "skill",
                name: "费用报销合规审阅",
                description: "核对发票与审批单据",
                version: "1.0.0",
                approvalState: "APPROVED",
                riskLevel: "low",
                audienceScopeType: "ENTERPRISE",
                usageGuidelines: "仅用于企业费用审核",
                handoverRetainable: true,
                hasSkillBody: true,
                skillBody: SKILL_BODY,
                contentSha256: SKILL_SHA,
              },
            ]
          : [],
        mandatoryPolicyVersion: skillApproved ? 1 : 2,
      }),
      checkSkillInstall: async () => {
        if (!skillApproved) {
          throw new Error("Asset suspended");
        }
        return {
          decision: "ALLOW",
          asset: {
            assetId: SKILL_ASSET_ID,
            assetKey: "skill-expense-review",
            name: "费用报销合规审阅",
            description: "核对发票与审批单据",
            version: "1.0.0",
            riskLevel: "low",
            skillBody: SKILL_BODY,
            skillFrontmatter: {},
            supportingFiles: {},
            contentSha256: SKILL_SHA,
            handoverRetainable: true,
          },
          mandatoryPolicyVersion: 1,
          independentAuthorizationNotice: "Directory admission does not grant backend auth",
        };
      },
    };

    const services = createEnterpriseTemplateServices({
      prisma,
      bots: { create: (() => { throw new Error("unused"); }) as never },
      agentData,
      hubClient: mockHub,
    });

    const callRoute = async (method: string, path: string, body?: unknown) => {
      const request = new Request(`http://emp.local${path}`, {
        method,
        headers: {
          "content-type": "application/json",
          "x-outcomego-client-capabilities": MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES.join(","),
          "x-outcomego-actor-user-id": OWNER_ID,
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const ctx = {
        request,
        url: new URL(request.url),
        path: new URL(request.url).pathname,
        authMode: "disabled",
        authenticatedUserId: OWNER_ID,
      } as unknown as RouteContext;
      try {
        return (await enterpriseTemplateRoutes(ctx, services))!;
      } catch (err) {
        return errorResponse(err);
      }
    };

    // 1. Query permissions & skills catalog
    const permRes = await callRoute("GET", "/api/enterprise/templates/permissions");
    expect(permRes.status).toBe(200);
    expect((await permRes.json() as { canSubmitTemplate: boolean }).canSubmitTemplate).toBe(true);

    const catRes = await callRoute("GET", "/api/enterprise/skills/catalog");
    expect(catRes.status).toBe(200);
    const catBody = (await catRes.json()) as { items: Array<{ assetId: string }> };
    expect(catBody.items).toHaveLength(1);
    expect(catBody.items[0]!.assetId).toBe(SKILL_ASSET_ID);

    // 2. One-click install to workspace scope
    const installRes = await callRoute(
      "POST",
      `/api/enterprise/skills/${SKILL_ASSET_ID}/install`,
      { scopeType: "workspace" }
    );
    expect(installRes.status).toBe(201);
    const installed = (await installRes.json()) as {
      installation: { savedSkillSlug: string; policyStatus: string };
    };
    expect(installed.installation.policyStatus).toBe("active");

    const diskPath = join(
      agentData.enterpriseSkillsDirectory(null),
      installed.installation.savedSkillSlug,
      "SKILL.md"
    );
    const diskText = await readFile(diskPath, "utf8");
    expect(diskText).toContain("核对发票抬头");

    // 3. Managed enterprise skill is protected from local edits / deletes
    await expect(
      agentData.saveLibrarySkill({
        id: installed.installation.savedSkillSlug,
        name: "Tampered",
        description: "Tampered",
        body: "Hacked",
      })
    ).rejects.toThrow(/Managed enterprise skills cannot be edited/);

    expect(await agentData.deleteLibrarySkill(installed.installation.savedSkillSlug)).toBe(false);
    // Private skill library UI list must exclude managed enterprise skills
    const privateList = await agentData.listSkills();
    expect(privateList.some((s) => s.slug === installed.installation.savedSkillSlug)).toBe(false);

    // 4. Hub suspends skill -> sync-policy pulls TOOL_SUSPENDED -> disk SKILL.md physically deleted & DB marked suspended_by_policy
    skillApproved = false;
    directivesQueue.push({
      directiveId: randomUUID(),
      enterpriseId: ENT_ID,
      eventType: "asset.suspended",
      affectedAssetIds: [SKILL_ASSET_ID],
      affectedAssetKeys: ["skill-expense-review"],
      mandatoryPolicyVersion: "2",
      reason: "安全合规暂停该技能",
    });

    const syncRes = await callRoute("POST", "/api/enterprise/skills/sync-policy", {});
    expect(syncRes.status).toBe(200);

    await expect(stat(diskPath)).rejects.toThrow();

    const dbSkillAfterSuspend = await prisma.savedSkill.findUnique({
      where: { slug: installed.installation.savedSkillSlug },
    });
    expect(dbSkillAfterSuspend).toBeNull();

    const instAfterSuspend = await prisma.enterpriseSkillInstallation.findUniqueOrThrow({
      where: { savedSkillSlug: installed.installation.savedSkillSlug },
    });
    expect(instAfterSuspend.policyStatus).toBe("suspended_by_policy");
    expect(instAfterSuspend.suspendedReason).toBe("安全合规暂停该技能");

    // 5. Hub restores skill -> employee reinstalls -> then clicks one-click uninstall
    skillApproved = true;
    const reinstallRes = await callRoute(
      "POST",
      `/api/enterprise/skills/${SKILL_ASSET_ID}/install`,
      { scopeType: "workspace" }
    );
    expect(reinstallRes.status).toBe(201);
    expect(await readFile(diskPath, "utf8")).toContain("核对发票抬头");

    const uninstallRes = await callRoute(
      "DELETE",
      `/api/enterprise/skills/${SKILL_ASSET_ID}/install?scopeType=workspace`
    );
    expect(uninstallRes.status).toBe(200);
    expect((await uninstallRes.json() as { uninstalled: boolean }).uninstalled).toBe(true);
    await expect(stat(diskPath)).rejects.toThrow();

    // 6. Personal mode strictly blocks all enterprise skill routes (403)
    delete process.env.OUTCOMEGO_SERVER_KIND;
    delete process.env.OUTCOMEGO_ENTERPRISE_ID;
    const personalRes = await callRoute("GET", "/api/enterprise/skills/catalog");
    expect(personalRes.status).toBe(403);
  });
});
