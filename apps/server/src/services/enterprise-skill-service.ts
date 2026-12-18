import { createHash } from "node:crypto";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve, relative, sep } from "node:path";
import { ApiError } from "@outcomego/contracts";
import type { PrismaClient } from "@outcomego/db";
import type { AgentDataStore } from "@outcomego/messaging";
import { appendEvent } from "./service-utils";
import {
  type EnterpriseHubTemplateGateway,
  type HubEnterpriseAssetItem,
  type HubTemplateAuthContext,
  createEnterpriseHubTemplateClient,
} from "./policy-schedule-guard";
import { getServerSpaceConfig } from "../space-mode";

export interface EnterpriseSkillActor {
  userId: string;
  role?: string | null;
  bearerToken?: string | null;
}

export interface EnterpriseSkillInstallationView {
  id: string;
  assetId: string;
  assetKey: string;
  assetName: string;
  assetVersion: string;
  scopeType: "workspace" | "bot";
  botId: string | null;
  savedSkillSlug: string;
  contentSha256: string;
  policyStatus: "active" | "suspended_by_policy" | "uninstalled";
  suspendedReason: string | null;
  lastPolicyVersion: string;
  installedAt: string;
  updatedAt: string;
}

export interface EnterpriseSkillCatalogEntry {
  assetId: string;
  assetKey: string;
  name: string;
  description: string;
  version: string;
  riskLevel: "low" | "medium" | "high";
  approvalState: "APPROVED" | "SUSPENDED" | "DEPRECATED";
  hasSkillBody: boolean;
  skillBodyPreview: string | null;
  handoverRetainable: boolean;
  installations: EnterpriseSkillInstallationView[];
}

export interface EnterpriseSkillServiceDeps {
  prisma: PrismaClient;
  agentData?: Pick<
    AgentDataStore,
    "root" | "botDirectory" | "enterpriseSkillsDirectory" | "enterpriseKnowledgeDirectory" | "projectBot"
  >;
  resolveHubClient?: () => EnterpriseHubTemplateGateway | null;
  resolveEnv?: () => NodeJS.ProcessEnv;
}

function slugifySegment(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || fallback;
}

function computeSkillSha256(
  skillBody: string,
  skillFrontmatter: Record<string, unknown>,
  supportingFiles: Record<string, string>
): string {
  const sortedSupport = Object.keys(supportingFiles)
    .sort()
    .map((k) => [k, supportingFiles[k]]);
  return createHash("sha256")
    .update(JSON.stringify({ skillBody, skillFrontmatter, supportingFiles: sortedSupport }), "utf8")
    .digest("hex");
}

function renderManagedSkillMarkdown(params: {
  name: string;
  description: string;
  body: string;
  assetId: string;
  assetKey: string;
  version: string;
}): string {
  const safeName = JSON.stringify(params.name);
  const safeDesc = JSON.stringify(params.description || params.name);
  return [
    "---",
    `name: ${safeName}`,
    `description: ${safeDesc}`,
    `managedByEnterprise: true`,
    `enterpriseAssetId: ${JSON.stringify(params.assetId)}`,
    `enterpriseAssetKey: ${JSON.stringify(params.assetKey)}`,
    `enterpriseAssetVersion: ${JSON.stringify(params.version)}`,
    "---",
    "",
    params.body.trim(),
    "",
  ].join("\n");
}

function ensureWithin(root: string, target: string): string {
  const resolvedRoot = resolve(root);
  const resolvedTarget = resolve(target);
  const rel = relative(resolvedRoot, resolvedTarget);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`)) {
    throw new ApiError(400, "invalid_path", "Resolved skill path escapes enterprise storage root");
  }
  return resolvedTarget;
}

function toInstallationView(row: {
  id: string;
  assetId: string;
  assetKey: string;
  assetName: string;
  assetVersion: string;
  scopeType: string;
  botId: string | null;
  savedSkillSlug: string;
  contentSha256: string;
  policyStatus: string;
  suspendedReason: string | null;
  lastPolicyVersion: string;
  installedAt: Date;
  updatedAt: Date;
}): EnterpriseSkillInstallationView {
  return {
    id: row.id,
    assetId: row.assetId,
    assetKey: row.assetKey,
    assetName: row.assetName,
    assetVersion: row.assetVersion,
    scopeType: row.scopeType === "bot" ? "bot" : "workspace",
    botId: row.botId,
    savedSkillSlug: row.savedSkillSlug,
    contentSha256: row.contentSha256,
    policyStatus:
      row.policyStatus === "suspended_by_policy"
        ? "suspended_by_policy"
        : row.policyStatus === "uninstalled"
          ? "uninstalled"
          : "active",
    suspendedReason: row.suspendedReason,
    lastPolicyVersion: row.lastPolicyVersion,
    installedAt: row.installedAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Spec 017.7.1: Full lifecycle for standalone enterprise skills:
 * - Catalog aggregation (Hub approved skills + local active/suspended installations)
 * - One-click install (Hub install-check -> SHA-256 verification -> isolated enterprise-skills/ disk write -> managed SavedSkill -> projectBot)
 * - One-click uninstall (disk removal + DB cleanup + projectBot)
 * - Real-time suspension enforcement triggered by Hub TOOL_SUSPENDED / KNOWLEDGE_SUSPENDED directives
 * - Startup disk reconciliation
 */
export class EnterpriseSkillService {
  private readonly resolveEnv: () => NodeJS.ProcessEnv;
  private readonly resolveHubClient: () => EnterpriseHubTemplateGateway | null;

  constructor(private readonly deps: EnterpriseSkillServiceDeps) {
    this.resolveEnv = deps.resolveEnv ?? (() => process.env);
    this.resolveHubClient =
      deps.resolveHubClient ??
      (() => createEnterpriseHubTemplateClient({ env: this.resolveEnv }));
  }

  private requireEnterprise(): { enterpriseId: string } {
    const space = getServerSpaceConfig(this.resolveEnv());
    if (space.spaceKind !== "enterprise" || !space.enterpriseId) {
      throw new ApiError(
        403,
        "enterprise_skills_disabled",
        "Enterprise skills are disabled in personal space"
      );
    }
    return { enterpriseId: space.enterpriseId };
  }

  private requireHub(): EnterpriseHubTemplateGateway {
    const hub = this.resolveHubClient();
    if (!hub) {
      throw new ApiError(
        503,
        "hub_unreachable",
        "Enterprise Hub skill service is unreachable (fail-closed)"
      );
    }
    return hub;
  }

  private toHubAuth(actor: EnterpriseSkillActor): HubTemplateAuthContext {
    return {
      actorUserId: actor.userId,
      actorRole: actor.role ?? null,
      bearerToken: actor.bearerToken ?? null,
    };
  }

  private async refreshAffectedBots(enterpriseId: string, botId: string | null): Promise<void> {
    if (!this.deps.agentData) return;
    if (botId) {
      await this.deps.agentData.projectBot(botId).catch(() => {});
      return;
    }
    const bots = await this.deps.prisma.bot.findMany({
      where: { enterpriseId, spaceType: "enterprise", status: "active" },
      select: { id: true },
    });
    for (const bot of bots) {
      await this.deps.agentData.projectBot(bot.id).catch(() => {});
    }
  }

  async listCatalog(actor: EnterpriseSkillActor): Promise<{
    items: EnterpriseSkillCatalogEntry[];
    suspendedInstallations: EnterpriseSkillInstallationView[];
    mandatoryPolicyVersion: number;
  }> {
    const { enterpriseId } = this.requireEnterprise();
    const hub = this.requireHub();
    if (!hub.listAssets) {
      throw new ApiError(503, "hub_capability_missing", "Hub asset catalog method is unavailable");
    }

    const [hubRes, localRows] = await Promise.all([
      hub.listAssets({ kind: "skill" }, this.toHubAuth(actor)),
      this.deps.prisma.enterpriseSkillInstallation.findMany({
        where: {
          enterpriseId,
          policyStatus: { in: ["active", "suspended_by_policy"] },
        },
        orderBy: { updatedAt: "desc" },
      }),
    ]);

    const byAssetId = new Map<string, EnterpriseSkillInstallationView[]>();
    const suspendedInstallations: EnterpriseSkillInstallationView[] = [];
    for (const row of localRows) {
      const view = toInstallationView(row);
      const list = byAssetId.get(row.assetId) ?? [];
      list.push(view);
      byAssetId.set(row.assetId, list);
      if (view.policyStatus === "suspended_by_policy") {
        suspendedInstallations.push(view);
      }
    }

    const seenAssetIds = new Set<string>();
    const items: EnterpriseSkillCatalogEntry[] = (hubRes.items ?? []).map((a: HubEnterpriseAssetItem) => {
      seenAssetIds.add(a.assetId);
      return {
        assetId: a.assetId,
        assetKey: a.assetKey,
        name: a.name,
        description: a.description,
        version: a.version,
        riskLevel: a.riskLevel,
        approvalState: a.approvalState,
        hasSkillBody: Boolean(a.hasSkillBody || (a.skillBody && a.skillBody.trim().length > 0)),
        skillBodyPreview: a.skillBody ?? null,
        handoverRetainable: a.handoverRetainable,
        installations: byAssetId.get(a.assetId) ?? [],
      };
    });

    // Include locally suspended skills even if Hub no longer lists them under APPROVED
    for (const [assetId, list] of byAssetId.entries()) {
      if (seenAssetIds.has(assetId)) continue;
      const first = list[0];
      if (!first) continue;
      items.push({
        assetId,
        assetKey: first.assetKey,
        name: first.assetName,
        description: first.suspendedReason || "已被企业安全策略暂停",
        version: first.assetVersion,
        riskLevel: "high",
        approvalState: "SUSPENDED",
        hasSkillBody: false,
        skillBodyPreview: null,
        handoverRetainable: false,
        installations: list,
      });
    }

    return {
      items,
      suspendedInstallations,
      mandatoryPolicyVersion: hubRes.mandatoryPolicyVersion ?? 1,
    };
  }

  async installSkill(
    actor: EnterpriseSkillActor,
    assetId: string,
    input: { scopeType?: "workspace" | "bot"; botId?: string | null }
  ): Promise<{ installation: EnterpriseSkillInstallationView }> {
    const { enterpriseId } = this.requireEnterprise();
    if (!actor.userId?.trim()) {
      throw new ApiError(401, "unauthorized", "Enterprise user identity is required");
    }
    const scopeType: "workspace" | "bot" = input.scopeType === "bot" ? "bot" : "workspace";
    const targetBotId = scopeType === "bot" ? input.botId?.trim() || null : null;
    if (scopeType === "bot" && !targetBotId) {
      throw new ApiError(400, "invalid_request", "botId is required when scopeType is 'bot'");
    }

    if (targetBotId) {
      const bot = await this.deps.prisma.bot.findUnique({
        where: { id: targetBotId },
        select: { id: true, spaceType: true, enterpriseId: true, ownerUserId: true },
      });
      if (!bot || bot.spaceType !== "enterprise" || bot.enterpriseId !== enterpriseId) {
        throw new ApiError(404, "bot_not_found", "Enterprise Bot not found");
      }
      if (bot.ownerUserId && bot.ownerUserId !== actor.userId) {
        throw new ApiError(403, "bot_ownership_forbidden", "Only the Bot owner may install skills onto this Bot");
      }
    }

    const hub = this.requireHub();
    if (!hub.checkSkillInstall) {
      throw new ApiError(503, "hub_capability_missing", "Hub skill install-check method is unavailable");
    }

    const check = await hub.checkSkillInstall(
      assetId,
      { ...(targetBotId ? { targetBotId } : {}) },
      this.toHubAuth(actor)
    );
    if (check.decision !== "ALLOW" || !check.asset?.skillBody?.trim()) {
      throw new ApiError(409, "skill_install_blocked", "Enterprise skill installation was blocked by Hub");
    }

    const expectedSha = check.asset.contentSha256;
    const actualSha = computeSkillSha256(
      check.asset.skillBody,
      check.asset.skillFrontmatter ?? {},
      check.asset.supportingFiles ?? {}
    );
    if (expectedSha && actualSha !== expectedSha) {
      throw new ApiError(
        502,
        "asset_integrity_mismatch",
        "Enterprise skill SHA-256 verification failed; aborting installation"
      );
    }

    const scopeSuffix = targetBotId ? targetBotId.slice(0, 8) : "ws";
    const savedSkillSlug = `ent-${slugifySegment(check.asset.assetKey, "skill")}-${scopeSuffix}`;
    const skillDirRoot = this.deps.agentData?.enterpriseSkillsDirectory(targetBotId) ?? null;
    const targetDir = skillDirRoot ? ensureWithin(skillDirRoot, join(skillDirRoot, savedSkillSlug)) : null;

    if (targetDir) {
      await mkdir(targetDir, { recursive: true });
      const md = renderManagedSkillMarkdown({
        name: check.asset.name,
        description: check.asset.description,
        body: check.asset.skillBody,
        assetId: check.asset.assetId,
        assetKey: check.asset.assetKey,
        version: check.asset.version,
      });
      await writeFile(join(targetDir, "SKILL.md"), md, { encoding: "utf8", mode: 0o644 });
      for (const [relPath, fileContent] of Object.entries(check.asset.supportingFiles ?? {})) {
        const dest = ensureWithin(targetDir, join(targetDir, relPath));
        await mkdir(join(dest, ".."), { recursive: true });
        await writeFile(dest, fileContent, { encoding: "utf8", mode: 0o644 });
      }
    }

    try {
      const saved = await this.deps.prisma.$transaction(async (tx) => {
        const frontmatter = {
          ...(check.asset.skillFrontmatter ?? {}),
          name: check.asset.name,
          description: check.asset.description,
          managedByEnterprise: true,
          enterpriseAssetId: check.asset.assetId,
          enterpriseAssetKey: check.asset.assetKey,
          enterpriseAssetVersion: check.asset.version,
        };

        await tx.savedSkill.upsert({
          where: { slug: savedSkillSlug },
          create: {
            botId: targetBotId,
            slug: savedSkillSlug,
            name: check.asset.name,
            description: check.asset.description || check.asset.name,
            body: check.asset.skillBody,
            frontmatter: frontmatter as never,
            enterpriseAssetId: check.asset.assetId,
            managedByEnterprise: true,
          },
          update: {
            botId: targetBotId,
            name: check.asset.name,
            description: check.asset.description || check.asset.name,
            body: check.asset.skillBody,
            frontmatter: frontmatter as never,
            enterpriseAssetId: check.asset.assetId,
            managedByEnterprise: true,
          },
        });

        const inst = await tx.enterpriseSkillInstallation.upsert({
          where: { savedSkillSlug },
          create: {
            enterpriseId,
            ownerUserId: actor.userId,
            assetId: check.asset.assetId,
            assetKey: check.asset.assetKey,
            assetName: check.asset.name,
            assetVersion: check.asset.version,
            scopeType,
            botId: targetBotId,
            savedSkillSlug,
            contentSha256: actualSha,
            policyStatus: "active",
            suspendedReason: null,
            lastPolicyVersion: String(check.mandatoryPolicyVersion ?? 1),
          },
          update: {
            ownerUserId: actor.userId,
            assetName: check.asset.name,
            assetVersion: check.asset.version,
            contentSha256: actualSha,
            policyStatus: "active",
            suspendedReason: null,
            lastPolicyVersion: String(check.mandatoryPolicyVersion ?? 1),
          },
        });

        await appendEvent(tx, "enterprise.skill.installed", targetBotId ?? null, {
          actorUserId: actor.userId,
          assetId: check.asset.assetId,
          assetKey: check.asset.assetKey,
          version: check.asset.version,
          scopeType,
          botId: targetBotId,
          savedSkillSlug,
        });

        return inst;
      });

      await this.refreshAffectedBots(enterpriseId, targetBotId);
      return { installation: toInstallationView(saved) };
    } catch (err) {
      if (targetDir) {
        await rm(targetDir, { recursive: true, force: true }).catch(() => {});
      }
      throw err;
    }
  }

  async uninstallSkill(
    actor: EnterpriseSkillActor,
    assetId: string,
    input: { scopeType?: "workspace" | "bot"; botId?: string | null }
  ): Promise<{ uninstalled: boolean; removedCount: number }> {
    const { enterpriseId } = this.requireEnterprise();
    if (!actor.userId?.trim()) {
      throw new ApiError(401, "unauthorized", "Enterprise user identity is required");
    }

    const matches = await this.deps.prisma.enterpriseSkillInstallation.findMany({
      where: {
        enterpriseId,
        assetId,
        ...(input.scopeType ? { scopeType: input.scopeType } : {}),
        ...(input.botId ? { botId: input.botId } : {}),
        policyStatus: { in: ["active", "suspended_by_policy"] },
      },
    });

    if (matches.length === 0) {
      return { uninstalled: false, removedCount: 0 };
    }

    await this.deps.prisma.$transaction(async (tx) => {
      for (const inst of matches) {
        await tx.savedSkill.deleteMany({
          where: { slug: inst.savedSkillSlug, managedByEnterprise: true },
        });
        await tx.enterpriseSkillInstallation.update({
          where: { id: inst.id },
          data: { policyStatus: "uninstalled" },
        });
        await appendEvent(tx, "enterprise.skill.uninstalled", inst.botId ?? null, {
          actorUserId: actor.userId,
          assetId: inst.assetId,
          assetKey: inst.assetKey,
          savedSkillSlug: inst.savedSkillSlug,
        });
      }
    });

    const affectedBots = new Set<string | null>();
    for (const inst of matches) {
      if (this.deps.agentData) {
        const root = this.deps.agentData.enterpriseSkillsDirectory(inst.botId);
        const dir = ensureWithin(root, join(root, inst.savedSkillSlug));
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
      affectedBots.add(inst.botId);
    }

    if (affectedBots.has(null)) {
      await this.refreshAffectedBots(enterpriseId, null);
    } else {
      for (const bid of affectedBots) {
        await this.refreshAffectedBots(enterpriseId, bid);
      }
    }

    return { uninstalled: true, removedCount: matches.length };
  }

  /**
   * Real-time suspension enforcement invoked when Hub publishes a TOOL_SUSPENDED or
   * KNOWLEDGE_SUSPENDED PolicyDirective:
   * - Marks installations/mounts `suspended_by_policy`
   * - Removes managed SavedSkill rows
   * - Physically deletes disk SKILL.md & knowledge mount files
   * - Projects all affected Bots so Agent runtime immediately stops discovering/reading them
   */
  async suspendAssetsByPolicy(params: {
    enterpriseId: string;
    assetIds: string[];
    assetKeys: string[];
    reason: string;
    policyVersion: string;
  }): Promise<{ suspendedSkillCount: number; suspendedKnowledgeCount: number }> {
    const idFilter = params.assetIds.filter(Boolean);
    const keyFilter = params.assetKeys.filter(Boolean);
    if (idFilter.length === 0 && keyFilter.length === 0) {
      return { suspendedSkillCount: 0, suspendedKnowledgeCount: 0 };
    }

    const orClauses = [
      ...(idFilter.length > 0 ? [{ assetId: { in: idFilter } }] : []),
      ...(keyFilter.length > 0 ? [{ assetKey: { in: keyFilter } }] : []),
    ];

    const [matchingSkills, matchingKnowledge] = await Promise.all([
      this.deps.prisma.enterpriseSkillInstallation.findMany({
        where: {
          enterpriseId: params.enterpriseId,
          policyStatus: "active",
          OR: orClauses,
        },
      }),
      this.deps.prisma.enterpriseKnowledgeMount.findMany({
        where: {
          enterpriseId: params.enterpriseId,
          policyStatus: "active",
          OR: orClauses,
        },
      }),
    ]);

    if (matchingSkills.length === 0 && matchingKnowledge.length === 0) {
      return { suspendedSkillCount: 0, suspendedKnowledgeCount: 0 };
    }

    await this.deps.prisma.$transaction(async (tx) => {
      for (const inst of matchingSkills) {
        await tx.savedSkill.deleteMany({
          where: { slug: inst.savedSkillSlug, managedByEnterprise: true },
        });
        await tx.enterpriseSkillInstallation.update({
          where: { id: inst.id },
          data: {
            policyStatus: "suspended_by_policy",
            suspendedReason: params.reason,
            lastPolicyVersion: params.policyVersion,
          },
        });
        await appendEvent(tx, "enterprise.skill.suspended_by_policy", inst.botId ?? null, {
          assetId: inst.assetId,
          assetKey: inst.assetKey,
          savedSkillSlug: inst.savedSkillSlug,
          reason: params.reason,
          policyVersion: params.policyVersion,
        });
      }

      for (const mount of matchingKnowledge) {
        await tx.enterpriseKnowledgeMount.update({
          where: { id: mount.id },
          data: {
            policyStatus: "suspended_by_policy",
            suspendedReason: params.reason,
          },
        });
        await appendEvent(tx, "enterprise.knowledge.suspended_by_policy", mount.botId, {
          assetId: mount.assetId,
          assetKey: mount.assetKey,
          fileId: mount.fileId,
          reason: params.reason,
          policyVersion: params.policyVersion,
        });
      }
    });

    const affectedBots = new Set<string | null>();
    for (const inst of matchingSkills) {
      if (this.deps.agentData) {
        const root = this.deps.agentData.enterpriseSkillsDirectory(inst.botId);
        const dir = ensureWithin(root, join(root, inst.savedSkillSlug));
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
      affectedBots.add(inst.botId);
    }

    for (const mount of matchingKnowledge) {
      if (this.deps.agentData) {
        const botRoot = this.deps.agentData.botDirectory(mount.botId);
        const filePath = ensureWithin(botRoot, join(botRoot, mount.localRelPath));
        await rm(filePath, { force: true }).catch(() => {});
      }
    }

    if (affectedBots.has(null)) {
      await this.refreshAffectedBots(params.enterpriseId, null);
    } else {
      for (const bid of affectedBots) {
        await this.refreshAffectedBots(params.enterpriseId, bid);
      }
    }

    return {
      suspendedSkillCount: matchingSkills.length,
      suspendedKnowledgeCount: matchingKnowledge.length,
    };
  }

  /** Startup reconciliation: purge any enterprise-skills disk folders that are not active in DB. */
  async reconcileOnStartup(): Promise<void> {
    if (!this.deps.agentData) return;
    const space = getServerSpaceConfig(this.resolveEnv());
    if (space.spaceKind !== "enterprise" || !space.enterpriseId) return;

    const active = await this.deps.prisma.enterpriseSkillInstallation.findMany({
      where: { enterpriseId: space.enterpriseId, policyStatus: "active" },
      select: { savedSkillSlug: true, botId: true },
    });
    const activeWorkspaceSlugs = new Set(
      active.filter((a) => !a.botId).map((a) => a.savedSkillSlug)
    );

    const wsRoot = this.deps.agentData.enterpriseSkillsDirectory(null);
    const entries = await readdir(wsRoot).catch(() => [] as string[]);
    for (const entry of entries) {
      if (!activeWorkspaceSlugs.has(entry)) {
        await rm(ensureWithin(wsRoot, join(wsRoot, entry)), { recursive: true, force: true }).catch(
          () => {}
        );
      }
    }
  }
}
