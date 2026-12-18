import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ApiError, type DynamicToolCallRequest } from "@outcomego/contracts";
import {
  decodeEnterpriseTemplateToolInput,
  type EnterpriseTemplateToolName,
} from "@outcomego/contracts/enterprise-template-tools";
import type { PrismaClient } from "@outcomego/db";
import type { AgentDataStore } from "@outcomego/messaging";
import { getServerSpaceConfig } from "../space-mode";
import type { EnterpriseSkillService } from "./enterprise-skill-service";
import type {
  EnterpriseTemplateActor,
  EnterpriseTemplateService,
} from "./enterprise-template-service";

export interface EnterpriseTemplateToolsDeps {
  prisma: PrismaClient;
  templates: Pick<
    EnterpriseTemplateService,
    | "listCatalog"
    | "getTemplateDetail"
    | "importRoleTemplateAsBot"
    | "applyTemplateToBot"
    | "mountKnowledgeFilesForBot"
  >;
  skills: Pick<EnterpriseSkillService, "listCatalog" | "installSkill">;
  agentData?: Pick<
    AgentDataStore,
    "root" | "botDirectory" | "enterpriseSkillsDirectory" | "enterpriseKnowledgeDirectory" | "projectBot"
  >;
  resolveEnv?: () => NodeJS.ProcessEnv;
}

export interface EnterpriseTemplateToolContext {
  runId: string;
  botId: string;
  origin: string;
}

const MAX_KNOWLEDGE_PREVIEW_BYTES_PER_FILE = 12_288;
const MAX_KNOWLEDGE_PREVIEW_BYTES_TOTAL = 36_864;

function matchesQuery(query: string, haystacks: Array<string | null | undefined>): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const tokens = needle.split(/\s+/).filter(Boolean);
  const combined = haystacks
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .join("\n")
    .toLowerCase();
  return tokens.every((token) => combined.includes(token));
}

export class EnterpriseTemplateTools {
  private readonly resolveEnv: () => NodeJS.ProcessEnv;

  constructor(private readonly deps: EnterpriseTemplateToolsDeps) {
    this.resolveEnv = deps.resolveEnv ?? (() => process.env);
  }

  private async resolveEnterpriseActor(botId: string): Promise<{
    enterpriseId: string;
    actor: EnterpriseTemplateActor;
  }> {
    const space = getServerSpaceConfig(this.resolveEnv());
    if (space.spaceKind !== "enterprise" || !space.enterpriseId) {
      throw new ApiError(
        403,
        "enterprise_templates_disabled",
        "Enterprise template tools are available only in enterprise mode"
      );
    }

    const bot = await this.deps.prisma.bot.findUnique({
      where: { id: botId },
      select: { id: true, ownerUserId: true },
    });
    const userId = bot?.ownerUserId?.trim() || space.enterpriseOwnerUserId?.trim() || "";
    if (!userId) {
      throw new ApiError(
        401,
        "unauthorized",
        "Enterprise member identity could not be resolved for this bot"
      );
    }

    return {
      enterpriseId: space.enterpriseId,
      actor: { userId, role: "employee" },
    };
  }

  private async findInstantiatedBots(enterpriseId: string, ownerUserId: string, templateIds?: string[]) {
    const provenances = await this.deps.prisma.templateProvenance.findMany({
      where: {
        entityType: "bot",
        spaceId: enterpriseId,
        ...(templateIds && templateIds.length > 0 ? { templateId: { in: templateIds } } : {}),
      },
      orderBy: { createdAt: "desc" },
    });
    if (provenances.length === 0) return [];

    const botIds = Array.from(new Set(provenances.map((p) => p.entityId)));
    const bots = await this.deps.prisma.bot.findMany({
      where: {
        id: { in: botIds },
        status: { in: ["active", "provisioning"] },
        enterpriseLifecycleStatus: "active",
        OR: [{ ownerUserId }, { ownerUserId: null }],
      },
      select: { id: true, name: true, description: true },
    });
    const botById = new Map(bots.map((b) => [b.id, b]));

    return provenances
      .map((p) => {
        const bot = botById.get(p.entityId);
        if (!bot) return null;
        return {
          templateId: p.templateId,
          templateVersion: p.templateVersion,
          policyStatus: p.policyStatus,
          botId: bot.id,
          name: bot.name,
          description: bot.description,
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
  }

  async execute(
    request: DynamicToolCallRequest,
    context: EnterpriseTemplateToolContext,
    options?: { isSubagent?: boolean; isBackgroundRun?: boolean }
  ): Promise<unknown> {
    const toolName = request.tool as EnterpriseTemplateToolName;
    const { enterpriseId, actor } = await this.resolveEnterpriseActor(context.botId);

    if (
      (toolName === "InstallEnterpriseTemplate" || toolName === "InstallEnterpriseSkill") &&
      (options?.isSubagent || options?.isBackgroundRun)
    ) {
      throw new ApiError(
        403,
        "enterprise_template_install_forbidden",
        `${toolName} can only be invoked from an interactive user-facing conversation`
      );
    }

    if (toolName === "SearchEnterpriseTemplates") {
      const input = decodeEnterpriseTemplateToolInput("SearchEnterpriseTemplates", request.arguments);
      const query = input.query?.trim() ?? "";
      const templateKind =
        input.templateKind && input.templateKind !== "all" ? input.templateKind : null;
      const includeSkills = input.includeSkills !== false;

      const [catalogResult, skillsResult] = await Promise.all([
        this.deps.templates.listCatalog({ templateKind, query: query || null }, actor),
        includeSkills
          ? this.deps.skills.listCatalog(actor).catch(() => ({
              items: [],
              mandatoryPolicyVersion: 0,
            }))
          : Promise.resolve({ items: [], mandatoryPolicyVersion: 0 }),
      ]);

      const filteredTemplates = catalogResult.items.filter((item) =>
        matchesQuery(query, [
          item.templateId,
          item.title,
          item.summary,
          ...(item.capabilityHints ?? []),
          ...(item.requiredPlugins ?? []).map((p) => p.pluginId),
        ])
      );

      const templateIds = filteredTemplates.map((t) => t.templateId);
      const [instantiatedBots, botAppliedSkillInstalls] = await Promise.all([
        this.findInstantiatedBots(enterpriseId, actor.userId, templateIds),
        this.deps.prisma.enterpriseSkillInstallation.findMany({
          where: {
            enterpriseId,
            botId: context.botId,
            policyStatus: "active",
            assetId: { startsWith: "template:" },
          },
          select: { assetId: true },
        }),
      ]);

      const appliedTemplateIds = new Set(
        botAppliedSkillInstalls
          .map((row) => row.assetId.split(":")[1] ?? "")
          .filter(Boolean)
      );

      const templates = filteredTemplates.map((item) => ({
        templateId: item.templateId,
        templateKind: item.templateKind,
        title: item.title,
        summary: item.summary,
        latestVersion: item.latestVersion,
        policyVersion: item.policyVersion,
        requiredPlugins: (item.requiredPlugins ?? []).map((p) => p.pluginId),
        capabilityHints: item.capabilityHints ?? [],
        appliedToCurrentBot: appliedTemplateIds.has(item.templateId),
        instantiatedBots: instantiatedBots
          .filter((b) => b.templateId === item.templateId)
          .map(({ botId, name, templateVersion, policyStatus }) => ({
            botId,
            name,
            templateVersion,
            policyStatus,
          })),
      }));

      const skills = skillsResult.items
        .filter((item) =>
          matchesQuery(query, [
            item.assetId,
            item.assetKey,
            item.name,
            item.description,
            item.skillBodyPreview,
          ])
        )
        .map((item) => {
          const activeInstall = item.installations.find(
            (inst) =>
              inst.policyStatus === "active" &&
              (inst.scopeType === "workspace" || inst.botId === context.botId)
          );
          return {
            assetId: item.assetId,
            assetKey: item.assetKey,
            name: item.name,
            description: item.description,
            version: item.version,
            riskLevel: item.riskLevel,
            approvalState: item.approvalState,
            hasSkillBody: item.hasSkillBody,
            installed: Boolean(activeInstall),
            installedScope: activeInstall?.scopeType ?? null,
            savedSkillSlug: activeInstall?.savedSkillSlug ?? null,
          };
        });

      return {
        enterpriseId,
        query: query || null,
        policyState: catalogResult.policyState,
        templateCount: templates.length,
        skillCount: skills.length,
        templates,
        skills,
        hint:
          templates.length === 0 && skills.length === 0
            ? query
              ? `No published enterprise templates or enterprise skills matched "${query}". Retry with no query to browse the full approved catalog.`
              : "No published enterprise templates or approved enterprise skills are currently available in Hub for this account."
            : "Use GetEnterpriseTemplate(templateId) for full instructions/skills/knowledge details, InstallEnterpriseTemplate or InstallEnterpriseSkill to install, or InvokeEnterpriseTemplate to execute immediately.",
      };
    }

    if (toolName === "GetEnterpriseTemplate") {
      const input = decodeEnterpriseTemplateToolInput("GetEnterpriseTemplate", request.arguments);
      const detail = await this.deps.templates.getTemplateDetail(
        input.templateId,
        input.templateVersion ?? null,
        actor
      );
      const [instantiatedBots, currentMounts] = await Promise.all([
        this.findInstantiatedBots(enterpriseId, actor.userId, [detail.templateId]),
        detail.knowledgeFiles.length > 0
          ? this.deps.prisma.enterpriseKnowledgeMount.findMany({
              where: {
                enterpriseId,
                botId: context.botId,
                fileId: { in: detail.knowledgeFiles.map((kf) => kf.fileId) },
                policyStatus: "active",
              },
              select: { fileId: true, localRelPath: true, normalizedFilename: true },
            })
          : Promise.resolve([]),
      ]);

      return {
        templateId: detail.templateId,
        templateKind: detail.templateKind,
        title: detail.title,
        summary: detail.summary,
        version: detail.version,
        latestPublishedVersion: detail.latestPublishedVersion,
        policyVersion: detail.policyVersion,
        roleTitle: detail.roleTitle,
        instructions: detail.instructions,
        responsibilities: detail.responsibilities,
        operatingRules: detail.operatingRules,
        skills: detail.skills,
        skillRefs: detail.skillRefs,
        knowledgeFiles: detail.knowledgeFiles.map((kf) => ({
          fileId: kf.fileId,
          originalFilename: kf.originalFilename,
          normalizedFilename: kf.normalizedFilename,
          normalizedFormat: kf.normalizedFormat,
          sizeBytes: kf.sizeBytes,
          mountedOnCurrentBot: currentMounts.some((m) => m.fileId === kf.fileId),
        })),
        requiredPlugins: detail.requiredPlugins,
        workflowNodes: detail.workflowNodes,
        acceptanceCriteria: detail.acceptanceCriteria,
        approvalGates: detail.approvalGates,
        capabilityHints: detail.capabilityHints,
        suspendedAssetKeys: detail.suspendedAssetKeys,
        instantiatedBots: instantiatedBots.map(({ botId, name, templateVersion, policyStatus }) => ({
          botId,
          name,
          templateVersion,
          policyStatus,
        })),
      };
    }

    if (toolName === "InstallEnterpriseTemplate") {
      const input = decodeEnterpriseTemplateToolInput("InstallEnterpriseTemplate", request.arguments);
      const mode = input.mode ?? "apply_to_self";

      if (mode === "create_bot") {
        const detail = await this.deps.templates.getTemplateDetail(
          input.templateId,
          input.templateVersion ?? null,
          actor
        );
        if (detail.templateKind === "outcome_workflow") {
          return {
            installed: false,
            mode: "create_bot",
            requiresUserReauthorization: true,
            templateId: detail.templateId,
            templateVersion: detail.version,
            templateKind: detail.templateKind,
            title: detail.title,
            summary: detail.summary,
            workflowNodes: detail.workflowNodes,
            acceptanceCriteria: detail.acceptanceCriteria,
            approvalGates: detail.approvalGates,
            guidance:
              "This is an enterprise Outcome workflow template. Launching a formal governed Outcome requires explicit employee reauthorization (chargeback project, execution environment, independent tool authorization) in the desktop Enterprise Templates panel. To reuse its skills and knowledge pack on yourself immediately, call InstallEnterpriseTemplate with mode=\"apply_to_self\".",
          };
        }

        const imported = await this.deps.templates.importRoleTemplateAsBot(
          detail.templateId,
          {
            clientRequestId: `bot-tool:${context.runId}:${request.callId}`.slice(0, 120),
            templateVersion: detail.version,
            botNameOverride: input.botName?.trim() || null,
          },
          actor
        );

        const createdBot = await this.deps.prisma.bot.findUnique({
          where: { id: imported.botId },
          select: { id: true, name: true, description: true },
        });

        return {
          installed: true,
          mode: "create_bot",
          botId: imported.botId,
          botName: createdBot?.name ?? input.botName ?? detail.title,
          templateId: imported.provenance.templateId,
          templateVersion: imported.provenance.templateVersion,
          pendingPlugins: imported.pendingPlugins,
          ignoredFields: imported.ignoredFields,
          nextStep:
            "A new enterprise role bot has been created for the employee. You can collaborate with it immediately via SendToAgent using its botId, or tell the user they can open it in the sidebar.",
        };
      }

      const applied = await this.deps.templates.applyTemplateToBot(
        context.botId,
        {
          templateId: input.templateId,
          templateVersion: input.templateVersion ?? null,
          skillsService: this.deps.skills,
        },
        actor
      );

      return {
        installed: true,
        mode: "apply_to_self",
        ...applied,
        ...(applied.templateKind === "outcome_workflow"
          ? {
              workflowReauthNotice:
                "Reusable skills and knowledge files from this workflow template are now installed on this bot. Launching a formal governed Outcome still requires employee reauthorization in the desktop Enterprise Templates panel.",
            }
          : {}),
        nextStep:
          "Installed enterprise skills and read-only knowledge files are ready immediately on disk. Call InvokeEnterpriseTemplate or follow the installed SKILL.md / knowledge files directly to carry out the user's task.",
      };
    }

    if (toolName === "InstallEnterpriseSkill") {
      const input = decodeEnterpriseTemplateToolInput("InstallEnterpriseSkill", request.arguments);
      const scopeType = input.scopeType ?? "bot";
      const { installation } = await this.deps.skills.installSkill(actor, input.assetId, {
        scopeType,
        botId: scopeType === "bot" ? context.botId : null,
      });

      const skillDirRoot = this.deps.agentData?.enterpriseSkillsDirectory(
        installation.scopeType === "bot" ? installation.botId : null
      );
      const skillFilePath = skillDirRoot
        ? join(skillDirRoot, installation.savedSkillSlug, "SKILL.md")
        : null;

      let skillContent: string | null = null;
      if (skillFilePath) {
        skillContent = await readFile(skillFilePath, "utf8").catch(() => null);
      }
      if (!skillContent) {
        const saved = await this.deps.prisma.savedSkill.findUnique({
          where: { slug: installation.savedSkillSlug },
          select: { body: true },
        });
        skillContent = saved?.body ?? null;
      }

      return {
        installed: true,
        installation,
        skillFilePath,
        skillContent,
        nextStep:
          "This enterprise skill is installed and active immediately. Follow skillContent (or Read skillFilePath) to execute the user's request now.",
      };
    }

    // InvokeEnterpriseTemplate
    const input = decodeEnterpriseTemplateToolInput("InvokeEnterpriseTemplate", request.arguments);
    const detail = await this.deps.templates.getTemplateDetail(
      input.templateId,
      input.templateVersion ?? null,
      actor
    );
    if (detail.suspendedAssetKeys.length > 0) {
      throw new ApiError(
        409,
        "template_asset_suspended",
        `Cannot invoke template "${detail.title}" because Hub suspended required asset(s): ${detail.suspendedAssetKeys.join(", ")}`,
        { templateId: detail.templateId, suspendedAssetKeys: detail.suspendedAssetKeys }
      );
    }

    const mode = input.mode ?? "inline";
    if (mode === "delegate_bot") {
      const candidates = await this.findInstantiatedBots(enterpriseId, actor.userId, [
        detail.templateId,
      ]);
      const activeCandidates = candidates.filter((c) => c.policyStatus === "active");
      const targetBot = input.targetBotId?.trim()
        ? activeCandidates.find((c) => c.botId === input.targetBotId!.trim()) ?? null
        : activeCandidates[0] ?? null;

      if (!targetBot) {
        return {
          invoked: false,
          mode: "delegate_bot",
          templateId: detail.templateId,
          templateVersion: detail.version,
          title: detail.title,
          task: input.task,
          candidateBots: activeCandidates,
          guidance:
            "No active enterprise bot has been instantiated from this template yet. Either call InvokeEnterpriseTemplate with mode=\"inline\" to execute directly right now, or call InstallEnterpriseTemplate with mode=\"create_bot\" first.",
        };
      }

      return {
        invoked: true,
        mode: "delegate_bot",
        templateId: detail.templateId,
        templateVersion: detail.version,
        title: detail.title,
        task: input.task,
        targetBot,
        suggestedTool: "SendToAgent",
        guidance: `Send the task to bot "${targetBot.name}" (botId: ${targetBot.botId}) via SendToAgent.`,
      };
    }

    // mode === "inline": mount read-only standardized knowledge files & return bounded previews + full instructions/skills
    const mountedFiles = await this.deps.templates.mountKnowledgeFilesForBot(
      context.botId,
      detail.knowledgeFiles,
      actor
    );

    const includeKnowledgeContent = input.includeKnowledgeContent !== false;
    let remainingBudget = MAX_KNOWLEDGE_PREVIEW_BYTES_TOTAL;
    const knowledgeFiles = await Promise.all(
      mountedFiles.map(async (mount) => {
        let contentPreview: string | null = null;
        let truncated = false;
        if (includeKnowledgeContent && mount.absolutePath && remainingBudget > 0) {
          try {
            const raw = await readFile(mount.absolutePath, "utf8");
            const limit = Math.min(MAX_KNOWLEDGE_PREVIEW_BYTES_PER_FILE, remainingBudget);
            if (Buffer.byteLength(raw, "utf8") > limit) {
              contentPreview = raw.slice(0, limit);
              truncated = true;
            } else {
              contentPreview = raw;
            }
            remainingBudget = Math.max(0, remainingBudget - Buffer.byteLength(contentPreview, "utf8"));
          } catch {
            contentPreview = null;
          }
        }
        return {
          fileId: mount.fileId,
          originalFilename: mount.originalFilename,
          normalizedFilename: mount.normalizedFilename,
          normalizedFormat: mount.normalizedFormat,
          localPath: mount.absolutePath,
          truncated,
          ...(contentPreview !== null ? { contentPreview } : {}),
        };
      })
    );

    return {
      invoked: true,
      mode: "inline",
      templateId: detail.templateId,
      templateVersion: detail.version,
      templateKind: detail.templateKind,
      title: detail.title,
      summary: detail.summary,
      task: input.task,
      roleTitle: detail.roleTitle,
      instructions: detail.instructions,
      responsibilities: detail.responsibilities,
      operatingRules: detail.operatingRules,
      skills: detail.skills,
      skillRefs: detail.skillRefs,
      knowledgeFiles,
      requiredPlugins: detail.requiredPlugins,
      workflowNodes: detail.workflowNodes,
      acceptanceCriteria: detail.acceptanceCriteria,
      complianceNote:
        "Live Hub compliance check passed. Follow the template instructions, skills, and read-only knowledge files above to complete the user's task. Do not modify enterprise-managed knowledge files or bypass enterprise tool/workflow approvals.",
    };
  }
}
