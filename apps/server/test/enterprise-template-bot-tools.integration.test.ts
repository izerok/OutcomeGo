import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiError } from "@outcomego/contracts";
import { ENTERPRISE_TEMPLATE_TOOL_NAMES } from "@outcomego/contracts/enterprise-template-tools";
import { createPrismaClient, type PrismaClient } from "@outcomego/db";
import { AgentDataStore, ENTERPRISE_TEMPLATES_SECTION } from "@outcomego/messaging";
import { Effect } from "effect";
import { dynamicCatalog } from "../../../apps/computer/src/runtime/dynamic-catalog";
import { allowsCursorTool } from "../../../apps/computer/src/runtime/access-mode";
import type { ActiveTurn } from "../../../apps/computer/src/runtime/types";
import {
  createEnterpriseTemplateServices,
  type EnterpriseHubTemplateGateway,
} from "../src/services/enterprise-template-service";
import { EnterpriseTemplateTools } from "../src/services/enterprise-template-tools";
import type { BotService } from "../src/services/bot-service";

const ENT_ID = randomUUID();
const OWNER_ID = randomUUID();
const NEWS_TEMPLATE_ID = randomUUID();
const WORKFLOW_TEMPLATE_ID = randomUUID();
const NEWS_KNOWLEDGE_FILE_ID = randomUUID();
const STANDALONE_SKILL_ASSET_ID = randomUUID();

const KNOWLEDGE_CONTENT = "# 权威新闻源白名单\n\n- 新华网\n- 澎湃新闻\n- 路透社\n";
const KNOWLEDGE_SHA = createHash("sha256").update(KNOWLEDGE_CONTENT, "utf8").digest("hex");
const STANDALONE_SKILL_BODY = "# 行业快讯速递\n\n1. 按主题检索近 24 小时权威新闻\n2. 列出原文出处与时间";
const STANDALONE_SKILL_SHA = createHash("sha256")
  .update(
    JSON.stringify({
      skillBody: STANDALONE_SKILL_BODY,
      skillFrontmatter: {},
      supportingFiles: [],
    }),
    "utf8"
  )
  .digest("hex");

function makeActiveTurn(overrides: Partial<ActiveTurn> = {}): ActiveTurn {
  return {
    runId: randomUUID(),
    botId: randomUUID(),
    conversationId: randomUUID(),
    channelId: randomUUID(),
    deliveryId: randomUUID(),
    cwd: "/tmp",
    runtimeProfile: "main",
    requestSource: "chat",
    accessMode: "full",
    pluginNamespaces: [],
    enterprisePolicy: null,
    ...overrides,
  } as unknown as ActiveTurn;
}

describe("Enterprise Mode Bot Template Search, Install & Invoke Tools", () => {
  let prisma: PrismaClient;
  let dataRoot: string;
  let agentData: AgentDataStore;
  let prevServerKind: string | undefined;
  let prevEnterpriseId: string | undefined;
  let prevOwnerId: string | undefined;

  beforeAll(async () => {
    const dbUrl = process.env.OUTCOMEGO_TEST_DATABASE_URL || process.env.DATABASE_URL;
    prisma = createPrismaClient(dbUrl);
    dataRoot = await mkdtemp(join(tmpdir(), "og-ent-bot-tools-"));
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

  function setPersonalEnv() {
    delete process.env.OUTCOMEGO_SERVER_KIND;
    delete process.env.OUTCOMEGO_ENTERPRISE_ID;
    delete process.env.OUTCOMEGO_ENTERPRISE_OWNER_USER_ID;
  }

  test("dynamicCatalog hides enterprise template tools in personal mode and exposes them selectively in enterprise mode", () => {
    setPersonalEnv();
    const noopCaller = async () => ({ content: [], details: {} });
    const noopTool = async () => ({ content: [], details: {} });

    const personalNamespaces = dynamicCatalog(
      noopCaller,
      noopTool,
      noopTool,
      makeActiveTurn({ enterprisePolicy: null }),
      noopTool
    );
    const personalCursorNames = personalNamespaces
      .find((ns) => ns.name === "cursor")!
      .tools.map((t) => t.name);
    for (const name of ENTERPRISE_TEMPLATE_TOOL_NAMES) {
      expect(personalCursorNames).not.toContain(name);
    }

    const enterprisePolicy = {
      spaceMode: "enterprise" as const,
      enterpriseId: ENT_ID,
      modelSourceMode: "hub_managed" as const,
    };
    const enterpriseNamespaces = dynamicCatalog(
      noopCaller,
      noopTool,
      noopTool,
      makeActiveTurn({ enterprisePolicy: enterprisePolicy as ActiveTurn["enterprisePolicy"] }),
      noopTool
    );
    const enterpriseCursorNames = enterpriseNamespaces
      .find((ns) => ns.name === "cursor")!
      .tools.map((t) => t.name);
    for (const name of ENTERPRISE_TEMPLATE_TOOL_NAMES) {
      expect(enterpriseCursorNames).toContain(name);
    }

    // Automation turns only see read + invoke (not interactive install)
    const automationNamespaces = dynamicCatalog(
      noopCaller,
      noopTool,
      noopTool,
      makeActiveTurn({
        requestSource: "automation",
        enterprisePolicy: enterprisePolicy as ActiveTurn["enterprisePolicy"],
      }),
      noopTool
    );
    const automationNames = automationNamespaces
      .find((ns) => ns.name === "cursor")!
      .tools.map((t) => t.name);
    expect(automationNames).toContain("SearchEnterpriseTemplates");
    expect(automationNames).toContain("GetEnterpriseTemplate");
    expect(automationNames).toContain("InvokeEnterpriseTemplate");
    expect(automationNames).not.toContain("InstallEnterpriseTemplate");
    expect(automationNames).not.toContain("InstallEnterpriseSkill");

    // Read-only research mode allows Search/Get and blocks mutating install/invoke
    expect(allowsCursorTool({ accessMode: "research_readonly" }, "SearchEnterpriseTemplates")).toBe(true);
    expect(allowsCursorTool({ accessMode: "research_readonly" }, "GetEnterpriseTemplate")).toBe(true);
    expect(allowsCursorTool({ accessMode: "research_readonly" }, "InstallEnterpriseTemplate")).toBe(false);
    expect(allowsCursorTool({ accessMode: "research_readonly" }, "InvokeEnterpriseTemplate")).toBe(false);

    expect(ENTERPRISE_TEMPLATES_SECTION).toContain("SearchEnterpriseTemplates");
    expect(ENTERPRISE_TEMPLATES_SECTION).toContain("InvokeEnterpriseTemplate");
  });

  test("full bot flow in enterprise mode: search -> inspect -> install (apply_to_self & create_bot & standalone skill) -> invoke (inline & delegate_bot) -> fail-closed on revocation/suspension", async () => {
    setEnterpriseEnv();

    const currentBot = await prisma.bot.create({
      data: {
        name: "小玲",
        description: "日常企业助手",
        defaultDirectory: "/workspace",
        spaceType: "enterprise",
        enterpriseId: ENT_ID,
        ownerUserId: OWNER_ID,
      },
    });

    let newsTemplateRevoked = false;
    let newsTemplateSuspendedKeys: string[] = [];

    const mockHub: EnterpriseHubTemplateGateway = {
      submitForReview: async (payload) => ({
        submissionId: randomUUID(),
        templateId: randomUUID(),
        status: "pending_review",
        digest: payload.digest,
      }),
      listCatalog: async () => ({
        items: [
          {
            templateId: NEWS_TEMPLATE_ID,
            templateKind: "enterprise_bot",
            title: "企业新闻简报专家",
            summary: "每日检索国内外权威新闻并生成结构化简报",
            latestVersion: "2",
            policyVersion: "5",
            status: "published",
            requiredPlugins: [{ pluginId: "web-news-mcp" }],
            capabilityHints: ["news", "summarization"],
          },
          {
            templateId: WORKFLOW_TEMPLATE_ID,
            templateKind: "outcome_workflow",
            title: "季度合规审计工作流",
            summary: "跨部门季度审计审批流程",
            latestVersion: "1",
            policyVersion: "5",
            status: "published",
          },
        ],
        policyState: "active",
      }),
      getCatalogTemplateDetail: async (input) => {
        if (input.templateId === WORKFLOW_TEMPLATE_ID) {
          return {
            templateId: WORKFLOW_TEMPLATE_ID,
            templateKind: "outcome_workflow",
            slug: "quarterly-audit",
            title: "季度合规审计工作流",
            summary: "跨部门季度审计审批流程",
            version: "1",
            latestPublishedVersion: "1",
            policyVersion: "5",
            latestMandatoryPolicyVersion: "5",
            instructions: "按企业审计规范逐项核对",
            roleTitle: "合规审计工作流",
            responsibilities: ["收集凭证"],
            operatingRules: ["需财务负责人审批"],
            skills: [],
            skillRefs: [],
            requiredPlugins: [],
            knowledgeRefs: [],
            knowledgeFiles: [],
            workflowNodes: [{ id: "n1", title: "初审", requiresApproval: true }],
            acceptanceCriteria: ["所有异常项均已闭环"],
            approvalGates: [{ id: "g1", title: "财务终审", mandatory: true }],
            capabilityHints: [],
            suspendedAssetKeys: [],
          };
        }
        if (newsTemplateRevoked) {
          throw new ApiError(409, "template_revoked", "模板已被管理员吊销");
        }
        return {
          templateId: NEWS_TEMPLATE_ID,
          templateKind: "enterprise_bot",
          slug: "enterprise-news-brief",
          title: "企业新闻简报专家",
          summary: "每日检索国内外权威新闻并生成结构化简报",
          version: "2",
          latestPublishedVersion: "2",
          policyVersion: "5",
          latestMandatoryPolicyVersion: "5",
          instructions: "始终优先核对权威新闻原文出处，并在每条新闻末尾标注媒体来源与发布时间。",
          roleTitle: "新闻情报专员",
          responsibilities: ["每日追踪重点行业新闻", "核实多源信息"],
          operatingRules: ["严禁编造未经证实的新闻链接"],
          skills: [
            {
              slug: "search-daily-news",
              name: "搜索今日新闻",
              description: "检索当天权威新闻并输出带来源链接的摘要",
              body: "# 搜索今日新闻\n\n1. 先查权威白名单媒体\n2. 核对原文日期与事实",
            },
          ],
          skillRefs: [],
          requiredPlugins: [
            {
              assetKey: "web-news-mcp",
              pluginId: "web-news-mcp",
              kind: "mcp",
              required: true,
              liveApprovalState: "APPROVED",
            },
          ],
          knowledgeRefs: [],
          knowledgeFiles: [
            {
              fileId: NEWS_KNOWLEDGE_FILE_ID,
              originalFilename: "新闻源清单.docx",
              normalizedFilename: "新闻源清单.md",
              normalizedFormat: "md",
              conversionMethod: "docx_to_markdown",
              mimeType: "text/markdown",
              sizeBytes: Buffer.byteLength(KNOWLEDGE_CONTENT, "utf8"),
              sha256: KNOWLEDGE_SHA,
              downloadPath: `/api/v1/templates/knowledge-files/${NEWS_KNOWLEDGE_FILE_ID}/download`,
            },
          ],
          workflowNodes: [],
          acceptanceCriteria: [],
          approvalGates: [],
          capabilityHints: ["news"],
          suspendedAssetKeys: [...newsTemplateSuspendedKeys],
        };
      },
      instantiationCheck: async (input) => ({
        allowed: !newsTemplateRevoked,
        revoked: newsTemplateRevoked,
        audienceAllowed: true,
        templateId: input.templateId,
        templateVersion: input.templateVersion || "2",
        templateKind: "enterprise_bot",
        policyVersion: "5",
        latestMandatoryPolicyVersion: "5",
        payload: {
          profile: {
            name: "新闻专员",
            title: "新闻情报专员",
            description: "企业新闻简报专家",
          },
          instructions: "优先核对权威来源",
          skills: [
            {
              name: "搜索今日新闻",
              description: "检索当天权威新闻",
              content: "# 搜索今日新闻",
            },
          ],
          requiredPlugins: [{ pluginId: "web-news-mcp" }],
        },
        knowledgeFiles: [
          {
            fileId: NEWS_KNOWLEDGE_FILE_ID,
            originalFilename: "新闻源清单.docx",
            normalizedFilename: "新闻源清单.md",
            normalizedFormat: "md",
            conversionMethod: "docx_to_markdown",
            mimeType: "text/markdown",
            sizeBytes: Buffer.byteLength(KNOWLEDGE_CONTENT, "utf8"),
            sha256: KNOWLEDGE_SHA,
            downloadPath: `/api/v1/templates/knowledge-files/${NEWS_KNOWLEDGE_FILE_ID}/download`,
          },
        ],
      }),
      preflightCheck: async () => ({
        allowed: true,
        ownerAndProjectAuthorized: true,
        pluginAndDataGrantsValid: true,
        templateNotForceRevoked: true,
        policyVersionCurrent: true,
        blockingReasons: [],
        latestMandatoryPolicyVersion: "5",
      }),
      pullDirectives: async () => ({ directives: [], latestMandatoryPolicyVersion: "5" }),
      listAssets: async () => ({
        items: [
          {
            assetId: STANDALONE_SKILL_ASSET_ID,
            enterpriseId: ENT_ID,
            kind: "skill",
            assetKey: "industry-news-flash",
            name: "行业快讯速递",
            description: "快速汇总近 24 小时行业新闻快讯",
            version: "1.0.0",
            riskLevel: "low",
            approvalState: "APPROVED",
            audienceScopeType: "ENTERPRISE",
            usageGuidelines: "检索近 24 小时权威新闻",
            hasSkillBody: true,
            skillBody: STANDALONE_SKILL_BODY,
            handoverRetainable: true,
          },
        ],
        mandatoryPolicyVersion: 5,
      }),
      checkSkillInstall: async () => ({
        decision: "ALLOW",
        mandatoryPolicyVersion: 5,
        independentAuthorizationNotice: "Enterprise skill admitted by Hub.",
        asset: {
          assetId: STANDALONE_SKILL_ASSET_ID,
          assetKey: "industry-news-flash",
          name: "行业快讯速递",
          description: "快速汇总近 24 小时行业新闻快讯",
          version: "1.0.0",
          riskLevel: "low",
          skillBody: STANDALONE_SKILL_BODY,
          skillFrontmatter: {},
          supportingFiles: {},
          contentSha256: STANDALONE_SKILL_SHA,
          handoverRetainable: true,
        },
      }),
      downloadKnowledgeFile: async () => ({
        buffer: Buffer.from(KNOWLEDGE_CONTENT, "utf8"),
        contentType: "text/markdown; charset=utf-8",
        contentDisposition: null,
        sha256: KNOWLEDGE_SHA,
      }),
    };

    const fakeBots: Pick<BotService, "create"> = {
      create: ((input: { name: string; description?: string }) =>
        Effect.promise(async () => {
          const created = await prisma.bot.create({
            data: {
              name: input.name,
              description: input.description ?? "",
              defaultDirectory: "/workspace",
              status: "active",
              spaceType: "enterprise",
              enterpriseId: ENT_ID,
              ownerUserId: OWNER_ID,
            },
          });
          return created as never;
        })) as BotService["create"],
    };

    const services = createEnterpriseTemplateServices({
      prisma,
      bots: fakeBots,
      agentData,
      hubClient: mockHub,
    });

    const tools = new EnterpriseTemplateTools({
      prisma,
      templates: services.templates,
      skills: services.skills,
      agentData,
    });

    const baseRequest = (tool: string, args: Record<string, unknown>) => ({
      runId: randomUUID(),
      botId: currentBot.id,
      conversationId: randomUUID(),
      channelId: randomUUID(),
      deliveryId: randomUUID(),
      callId: randomUUID(),
      tool,
      arguments: args,
    });

    const baseCtx = { runId: randomUUID(), botId: currentBot.id, origin: "chat" };

    // 1. SearchEnterpriseTemplates with keyword "新闻" finds matching template AND standalone skill
    const searchRes = (await tools.execute(
      baseRequest("SearchEnterpriseTemplates", { query: "新闻" }),
      baseCtx
    )) as {
      templateCount: number;
      skillCount: number;
      templates: Array<{ templateId: string; title: string; appliedToCurrentBot: boolean }>;
      skills: Array<{ assetId: string; name: string; installed: boolean }>;
    };
    expect(searchRes.templateCount).toBe(1);
    expect(searchRes.templates[0]!.templateId).toBe(NEWS_TEMPLATE_ID);
    expect(searchRes.templates[0]!.appliedToCurrentBot).toBe(false);
    expect(searchRes.skillCount).toBe(1);
    expect(searchRes.skills[0]!.assetId).toBe(STANDALONE_SKILL_ASSET_ID);
    expect(searchRes.skills[0]!.installed).toBe(false);

    // 2. GetEnterpriseTemplate returns full instructions, skills & standardized knowledge files
    const detailRes = (await tools.execute(
      baseRequest("GetEnterpriseTemplate", { templateId: NEWS_TEMPLATE_ID }),
      baseCtx
    )) as {
      title: string;
      instructions: string;
      skills: Array<{ name: string; body: string }>;
      knowledgeFiles: Array<{ normalizedFilename: string; normalizedFormat: string }>;
    };
    expect(detailRes.title).toBe("企业新闻简报专家");
    expect(detailRes.instructions).toContain("权威新闻原文出处");
    expect(detailRes.skills[0]!.name).toBe("搜索今日新闻");
    expect(detailRes.knowledgeFiles[0]!.normalizedFilename).toBe("新闻源清单.md");
    expect(detailRes.knowledgeFiles[0]!.normalizedFormat).toBe("md");

    // 3. InstallEnterpriseTemplate (mode="apply_to_self") installs managed skill + read-only knowledge file
    const applyRes = (await tools.execute(
      baseRequest("InstallEnterpriseTemplate", {
        templateId: NEWS_TEMPLATE_ID,
        mode: "apply_to_self",
      }),
      baseCtx
    )) as {
      installed: boolean;
      installedSkills: Array<{ slug: string; skillFilePath: string }>;
      mountedKnowledgeFiles: Array<{ absolutePath: string; normalizedFilename: string }>;
    };
    expect(applyRes.installed).toBe(true);
    expect(applyRes.installedSkills).toHaveLength(1);
    const skillDiskText = await readFile(applyRes.installedSkills[0]!.skillFilePath, "utf8");
    expect(skillDiskText).toContain("managedByEnterprise: true");
    expect(skillDiskText).toContain("搜索今日新闻");

    expect(applyRes.mountedKnowledgeFiles).toHaveLength(1);
    const knowledgePath = applyRes.mountedKnowledgeFiles[0]!.absolutePath;
    expect(await readFile(knowledgePath, "utf8")).toContain("新华网");
    const fileMode = (await stat(knowledgePath)).mode & 0o777;
    expect(fileMode).toBe(0o444);

    // 4. InstallEnterpriseSkill installs standalone enterprise skill and returns immediate SKILL.md content
    const skillInstallRes = (await tools.execute(
      baseRequest("InstallEnterpriseSkill", {
        assetId: STANDALONE_SKILL_ASSET_ID,
        scopeType: "bot",
      }),
      baseCtx
    )) as {
      installed: boolean;
      skillFilePath: string;
      skillContent: string;
    };
    expect(skillInstallRes.installed).toBe(true);
    expect(skillInstallRes.skillFilePath).toContain("enterprise-skills");
    expect(skillInstallRes.skillContent).toContain("行业快讯速递");

    // 5. InvokeEnterpriseTemplate (mode="inline") returns instructions + skills + knowledge preview
    const invokeInline = (await tools.execute(
      baseRequest("InvokeEnterpriseTemplate", {
        templateId: NEWS_TEMPLATE_ID,
        task: "帮我整理今日科技新闻",
        mode: "inline",
      }),
      baseCtx
    )) as {
      invoked: boolean;
      instructions: string;
      skills: Array<{ name: string }>;
      knowledgeFiles: Array<{ localPath: string; contentPreview: string }>;
    };
    expect(invokeInline.invoked).toBe(true);
    expect(invokeInline.instructions).toContain("权威新闻原文出处");
    expect(invokeInline.skills).toHaveLength(1);
    expect(invokeInline.knowledgeFiles[0]!.contentPreview).toContain("澎湃新闻");

    // 6. InstallEnterpriseTemplate (mode="create_bot") creates a new bot for role template, and refuses silent workflow bypass
    const workflowBlocked = (await tools.execute(
      baseRequest("InstallEnterpriseTemplate", {
        templateId: WORKFLOW_TEMPLATE_ID,
        mode: "create_bot",
      }),
      baseCtx
    )) as { installed: boolean; requiresUserReauthorization: boolean };
    expect(workflowBlocked.installed).toBe(false);
    expect(workflowBlocked.requiresUserReauthorization).toBe(true);

    const createBotRes = (await tools.execute(
      baseRequest("InstallEnterpriseTemplate", {
        templateId: NEWS_TEMPLATE_ID,
        mode: "create_bot",
        botName: "新闻小助手",
      }),
      baseCtx
    )) as { installed: boolean; botId: string; botName: string };
    expect(createBotRes.installed).toBe(true);
    expect(createBotRes.botName).toBe("新闻小助手");

    // 7. InvokeEnterpriseTemplate (mode="delegate_bot") resolves the newly instantiated bot
    const delegateRes = (await tools.execute(
      baseRequest("InvokeEnterpriseTemplate", {
        templateId: NEWS_TEMPLATE_ID,
        task: "请输出今日国际新闻简报",
        mode: "delegate_bot",
      }),
      baseCtx
    )) as { invoked: boolean; suggestedTool: string; targetBot: { botId: string; name: string } };
    expect(delegateRes.invoked).toBe(true);
    expect(delegateRes.suggestedTool).toBe("SendToAgent");
    expect(delegateRes.targetBot.botId).toBe(createBotRes.botId);

    // 8. Fail-closed when Hub suspends an asset or revokes the template
    newsTemplateSuspendedKeys = ["web-news-mcp"];
    await expect(
      tools.execute(
        baseRequest("InvokeEnterpriseTemplate", {
          templateId: NEWS_TEMPLATE_ID,
          task: "再搜一次新闻",
        }),
        baseCtx
      )
    ).rejects.toMatchObject({ status: 409, code: "template_asset_suspended" });

    newsTemplateSuspendedKeys = [];
    newsTemplateRevoked = true;
    await expect(
      tools.execute(
        baseRequest("InvokeEnterpriseTemplate", {
          templateId: NEWS_TEMPLATE_ID,
          task: "再搜一次新闻",
        }),
        baseCtx
      )
    ).rejects.toMatchObject({ status: 409, code: "template_revoked" });

    // 9. Personal mode fails closed
    setPersonalEnv();
    await expect(
      tools.execute(baseRequest("SearchEnterpriseTemplates", {}), baseCtx)
    ).rejects.toMatchObject({ status: 403, code: "enterprise_templates_disabled" });
  });
});
