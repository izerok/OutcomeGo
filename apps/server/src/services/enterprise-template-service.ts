import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import {
  ApiError,
  parseBotRecipe,
  parseOutcomeWorkflowTemplateV1,
  stripDisallowedTemplateFields,
  type BotRecipe,
  type OutcomeWorkflowTemplateV1,
  type RoleSlotSpec,
  type TemplatePolicyStatus,
  type WorkflowReauthInput,
} from "@outcomego/contracts";
import { Prisma, type PrismaClient } from "@outcomego/db";
import type { AgentDataStore } from "@outcomego/messaging";
import { Effect } from "effect";
import { getServerSpaceConfig } from "../space-mode";
import type { BotService } from "./bot-service";
import type { EnterpriseCollabActor } from "./enterprise-channel-service";
import { EnterpriseSkillService } from "./enterprise-skill-service";
import type { DelegationView, OutcomeDelegationService } from "./outcome-delegation-service";
import {
  createEnterpriseHubTemplateClient,
  findUnknownMandatoryPolicies,
  PolicyAndScheduleGuard,
  type EnterpriseHubTemplateGateway,
  type HubEnterpriseAssetItem,
  type HubKnowledgeFileRef,
  type HubMySubmissionItem,
  type HubTemplateAuthContext,
  type HubTemplateCatalogDetailResponse,
  type HubTemplateCatalogItem,
  type HubTemplatePermissionsResponse,
  type TemplateProvenanceView,
} from "./policy-schedule-guard";
import { appendEvent, hashRequest, metadataRecord, toJson } from "./service-utils";
import {
  loadPluginAdmissionSets,
  sanitizeBotForEnterpriseTemplate,
  sanitizeOutcomeForEnterpriseTemplate,
  sanitizeTemplatePayload,
  type TemplateSanitizationReportWithDigest,
} from "./template-sanitizer";

export {
  createEnterpriseHubTemplateClient,
  PolicyAndScheduleGuard,
  type EnterpriseHubTemplateGateway,
  type HubTemplateAuthContext,
  type HubTemplateCatalogItem,
  type TemplateProvenanceView,
};

export interface EnterpriseTemplateActor {
  userId: string;
  role?: string | null;
  bearerToken?: string | null;
}

export interface ExportTemplatePreviewInput {
  sourceType: "bot" | "outcome";
  sourceId: string;
  sensitiveTerms?: string[];
}

export interface ExportTemplatePreviewResult {
  sourceType: "bot" | "outcome";
  sourceId: string;
  draft: Record<string, unknown> | null;
  sanitizationReport: TemplateSanitizationReportWithDigest;
  canSubmit: boolean;
}

export interface SubmitEnterpriseTemplateInput {
  clientRequestId: string;
  sourceType: "bot" | "outcome";
  sourceId?: string | null;
  confirmedDraft: Record<string, unknown>;
  audienceHint?: Record<string, unknown> | null;
  sensitiveTerms?: string[];
}

export interface SubmitEnterpriseTemplateResult {
  submissionId: string;
  templateId: string | null;
  status: "pending_review" | "approved" | "rejected";
  digest: string;
  sanitizationReport: TemplateSanitizationReportWithDigest;
}

export interface ImportRoleTemplateInput {
  clientRequestId: string;
  templateVersion?: string | null;
  botNameOverride?: string | null;
}

export interface ImportRoleTemplateResult {
  botId: string;
  ownerUserId: string;
  provenance: TemplateProvenanceView;
  ignoredFields: string[];
  pendingPlugins: string[];
}

export interface AppliedTemplateSkillView {
  slug: string;
  name: string;
  description: string;
  source: "embedded" | "enterprise_asset";
  assetId: string;
  skillFilePath: string | null;
}

export interface MountedKnowledgeFileView {
  mountId: string;
  fileId: string;
  originalFilename: string;
  normalizedFilename: string;
  normalizedFormat: string;
  localRelPath: string;
  absolutePath: string | null;
  sha256: string;
}

export interface ApplyTemplateToBotResult {
  botId: string;
  templateId: string;
  templateVersion: string;
  templateKind: "enterprise_bot" | "outcome_workflow";
  title: string;
  summary: string;
  instructions: string;
  installedSkills: AppliedTemplateSkillView[];
  mountedKnowledgeFiles: MountedKnowledgeFileView[];
  pendingPlugins: string[];
}

export interface InstantiateWorkflowOutcomeInput {
  clientRequestId: string;
  templateVersion?: string | null;
  titleOverride?: string | null;
  dueAt?: string | null;
  reauthorization: Partial<WorkflowReauthInput>;
}

export interface PendingTemplateDelegationView {
  slotKey: string;
  roleName: string;
  assigneeUserId: string;
  delegationId: string | null;
  hubDelegationId: string | null;
  status: string;
}

export interface InstantiateWorkflowOutcomeResult {
  outcomeId: string;
  contractRevisionId: string;
  approvalStatus: "pending_reapproval";
  chargebackProjectId: string;
  environmentId: string;
  provenance: TemplateProvenanceView;
  routineId: string | null;
  routineProvenance: TemplateProvenanceView | null;
  pendingDelegations: PendingTemplateDelegationView[];
  ignoredFields: string[];
}

export interface EnterpriseTemplateServiceDeps {
  prisma: PrismaClient;
  bots: Pick<BotService, "create">;
  agentData?: Pick<
    AgentDataStore,
    "root" | "botDirectory" | "enterpriseSkillsDirectory" | "enterpriseKnowledgeDirectory" | "projectBot"
  >;
  delegations?: Pick<OutcomeDelegationService, "createDelegation">;
  hubClient?: EnterpriseHubTemplateGateway | null;
  resolveHubClient?: () => EnterpriseHubTemplateGateway | null;
  resolveEnv?: () => NodeJS.ProcessEnv;
  sensitiveTerms?: readonly string[];
}

const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

const validateClientRequestId = (value: unknown): string => {
  if (typeof value !== "string" || value.trim().length < 8 || value.trim().length > 120) {
    throw new ApiError(
      400,
      "invalid_request",
      "clientRequestId must be a string between 8 and 120 characters"
    );
  }
  return value.trim();
};

const toProvenanceView = (row: {
  id: string;
  entityType: string;
  entityId: string;
  spaceId: string;
  templateId: string;
  templateVersion: string;
  policyVersion: string;
  policyStatus: string;
  reauthSummary: unknown;
  lastCheckedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): TemplateProvenanceView => ({
  id: row.id,
  entityType: row.entityType as TemplateProvenanceView["entityType"],
  entityId: row.entityId,
  spaceId: row.spaceId,
  templateId: row.templateId,
  templateVersion: row.templateVersion,
  policyVersion: row.policyVersion,
  policyStatus: row.policyStatus as TemplatePolicyStatus,
  reauthSummary: metadataRecord(row.reauthSummary),
  lastCheckedAt: row.lastCheckedAt?.toISOString() ?? null,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

const sanitizeCatalogRoleSlots = (raw: unknown): RoleSlotSpec[] | undefined => {
  if (!Array.isArray(raw)) return undefined;
  const slots: RoleSlotSpec[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const { sanitized } = stripDisallowedTemplateFields(entry as Record<string, unknown>);
    const slotKey = typeof sanitized.slotKey === "string" ? sanitized.slotKey.trim() : "";
    const roleName = typeof sanitized.roleName === "string" ? sanitized.roleName.trim() : "";
    if (!slotKey || !roleName) continue;
    const collaborationMode =
      sanitized.collaborationMode === "cross_employee_delegation"
        ? "cross_employee_delegation"
        : "self";
    const requiredBotTemplateId =
      typeof sanitized.requiredBotTemplateId === "string" &&
      sanitized.requiredBotTemplateId.trim().length > 0
        ? sanitized.requiredBotTemplateId.trim()
        : null;
    slots.push({
      slotKey,
      roleName,
      requiredBotTemplateId,
      collaborationMode,
    });
  }
  return slots;
};

const sanitizeCatalogItemForEmployee = (item: HubTemplateCatalogItem): HubTemplateCatalogItem => {
  const { sanitized } = stripDisallowedTemplateFields(item as unknown as Record<string, unknown>);
  const roleSlots = sanitizeCatalogRoleSlots(sanitized.roleSlots ?? item.roleSlots);
  return {
    templateId: String(sanitized.templateId ?? item.templateId),
    templateKind: item.templateKind,
    title: String(sanitized.title ?? item.title),
    summary: String(sanitized.summary ?? item.summary),
    latestVersion: String(sanitized.latestVersion ?? item.latestVersion),
    policyVersion: String(sanitized.policyVersion ?? item.policyVersion),
    status: item.status,
    revokedReason: item.revokedReason ?? null,
    audienceScope: item.audienceScope ?? null,
    ...(Array.isArray(item.requiredPlugins) ? { requiredPlugins: item.requiredPlugins } : {}),
    ...(Array.isArray(item.capabilityHints) ? { capabilityHints: item.capabilityHints } : {}),
    ...(roleSlots !== undefined ? { roleSlots } : {}),
    ...(item.updatedAt ? { updatedAt: item.updatedAt } : {}),
  };
};

const normalizeBotRecipeFromEnterprisePayload = (
  payload: Record<string, unknown>,
  meta: {
    templateId: string;
    templateVersion: string;
    botNameOverride?: string | null;
  }
): {
  recipe: BotRecipe;
  instructions: string;
  title: string;
  ignoredFields: string[];
} => {
  const { draft: stripped, report } = sanitizeTemplatePayload<Record<string, unknown>>(payload, {
    templateKind: "enterprise_bot",
  });
  const ignoredFields = [...report.strippedFields];

  const runtimeEngine = typeof stripped.runtimeEngine === "string" ? stripped.runtimeEngine.trim() : "pi";
  if (runtimeEngine !== "pi" && runtimeEngine !== "acp") {
    throw new ApiError(
      422,
      "unsupported_runtime_engine",
      `Template runtimeEngine '${runtimeEngine}' is not admitted in this enterprise workspace`
    );
  }

  const profileObj = metadataRecord(stripped.profile);
  const name =
    meta.botNameOverride?.trim() ||
    (typeof profileObj.name === "string" && profileObj.name.trim()) ||
    "Enterprise Assistant";
  const title = typeof profileObj.title === "string" ? profileObj.title.trim() : "";
  const description =
    (typeof profileObj.description === "string" && profileObj.description.trim()) ||
    `${name} (imported from enterprise template)`;
  const instructions =
    typeof stripped.instructions === "string" ? stripped.instructions.trim() : "";

  const rawMemory = Array.isArray(stripped.memory) ? stripped.memory : [];
  const rawSkills = Array.isArray(stripped.skills) ? stripped.skills : [];
  const rawRoutines = Array.isArray(stripped.routines) ? stripped.routines : [];
  const rawPlugins = Array.isArray(stripped.requiredPlugins)
    ? stripped.requiredPlugins
    : Array.isArray(stripped.plugins)
      ? stripped.plugins
      : [];

  const candidateRecipe: Record<string, unknown> = {
    profile: {
      name,
      description,
      ...(typeof profileObj.avatarColor === "string" && profileObj.avatarColor.trim()
        ? { avatarColor: profileObj.avatarColor.trim() }
        : {}),
      ...(typeof profileObj.avatarShape === "string" && profileObj.avatarShape.trim()
        ? { avatarShape: profileObj.avatarShape.trim() }
        : {}),
    },
    memory: rawMemory,
    skills: rawSkills,
    routines: rawRoutines.map((item) => {
      const rec = metadataRecord(item);
      return {
        slug: typeof rec.slug === "string" ? rec.slug : "routine-draft",
        ...(typeof rec.name === "string" ? { name: rec.name } : {}),
        description:
          typeof rec.description === "string" && rec.description.trim()
            ? rec.description
            : typeof rec.name === "string" && rec.name.trim()
              ? rec.name
              : "Template routine draft",
        content: typeof rec.content === "string" ? rec.content : "",
      };
    }),
    plugins: rawPlugins
      .map((item) => {
        if (typeof item === "string" && item.trim()) return { pluginId: item.trim() };
        const rec = metadataRecord(item);
        return typeof rec.pluginId === "string" && rec.pluginId.trim()
          ? { pluginId: rec.pluginId.trim() }
          : null;
      })
      .filter((entry): entry is { pluginId: string } => entry !== null),
    visibility: "team",
    ...(Array.isArray(stripped.capabilityHints) ? { capabilityHints: stripped.capabilityHints } : {}),
    ...(stripped.gettingStarted ? { gettingStarted: stripped.gettingStarted } : {}),
    sourceTemplateId: meta.templateId,
    sourceTemplateVersion: meta.templateVersion,
    sanitizedAt: new Date().toISOString(),
  };

  const recipe = parseBotRecipe(candidateRecipe);
  return { recipe, instructions, title, ignoredFields };
};

/**
 * Core backend service for Spec 017.7 enterprise role templates and Outcome workflow reuse.
 * - Makes zero Hub calls in personal mode (`403 enterprise_templates_disabled`).
 * - Fails closed when Hub 006 is unreachable (`503 hub_unreachable`).
 * - Re-runs deterministic `template-sanitizer.ts` on the server before Hub submission.
 * - Strips all personal model bindings, prices, budgets, and historical approvals on import.
 */
export class EnterpriseTemplateService {
  private readonly resolveEnv: () => NodeJS.ProcessEnv;
  private readonly resolveHubClient: () => EnterpriseHubTemplateGateway | null;

  constructor(private readonly deps: EnterpriseTemplateServiceDeps) {
    this.resolveEnv = deps.resolveEnv ?? (() => process.env);
    this.resolveHubClient =
      deps.resolveHubClient ??
      (() =>
        deps.hubClient !== undefined
          ? deps.hubClient
          : createEnterpriseHubTemplateClient({ env: this.resolveEnv }));
  }

  private requireEnterprise(): { enterpriseId: string } {
    const space = getServerSpaceConfig(this.resolveEnv());
    if (space.spaceKind !== "enterprise" || !space.enterpriseId) {
      throw new ApiError(
        403,
        "enterprise_templates_disabled",
        "Enterprise templates are disabled in personal space"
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
        "Enterprise Hub template service is unreachable (fail-closed)"
      );
    }
    return hub;
  }

  private toHubAuth(actor: EnterpriseTemplateActor): HubTemplateAuthContext {
    return {
      actorUserId: actor.userId,
      actorRole: actor.role ?? null,
      bearerToken: actor.bearerToken ?? null,
    };
  }

  /** Generates a sanitized export preview and deterministic blocker report for a Bot or Outcome. */
  async exportPreview(
    input: ExportTemplatePreviewInput,
    actor: EnterpriseTemplateActor
  ): Promise<ExportTemplatePreviewResult> {
    this.requireEnterprise();
    if (!actor.userId?.trim()) {
      throw new ApiError(401, "unauthorized", "Enterprise user identity is required");
    }
    if (input.sourceType !== "bot" && input.sourceType !== "outcome") {
      throw new ApiError(400, "invalid_request", "sourceType must be 'bot' or 'outcome'");
    }
    if (!input.sourceId?.trim() || !UUID_PATTERN.test(input.sourceId.trim())) {
      throw new ApiError(400, "invalid_request", "sourceId must be a valid UUID");
    }

    const sensitiveTerms = [...(this.deps.sensitiveTerms ?? []), ...(input.sensitiveTerms ?? [])];
    if (input.sourceType === "bot") {
      const result = await sanitizeBotForEnterpriseTemplate(this.deps.prisma, input.sourceId.trim(), {
        actorUserId: actor.userId,
        sensitiveTerms,
        env: this.resolveEnv(),
      });
      return {
        sourceType: "bot",
        sourceId: input.sourceId.trim(),
        draft: result.draft as unknown as Record<string, unknown>,
        sanitizationReport: result.report,
        canSubmit: result.canSubmit,
      };
    }

    const result = await sanitizeOutcomeForEnterpriseTemplate(this.deps.prisma, input.sourceId.trim(), {
      sensitiveTerms,
      throwOnUnaccepted: false,
      env: this.resolveEnv(),
    });
    return {
      sourceType: "outcome",
      sourceId: input.sourceId.trim(),
      draft: result.draft as unknown as Record<string, unknown> | null,
      sanitizationReport: result.report,
      canSubmit: result.canSubmit,
    };
  }

  /**
   * Submits a user-confirmed draft to Hub 006 for review.
   * Always re-runs `template-sanitizer.ts` on the server (never trusts client-submitted text)
   * and enforces idempotency by `clientRequestId`.
   */
  async submitForReview(
    input: SubmitEnterpriseTemplateInput,
    actor: EnterpriseTemplateActor
  ): Promise<SubmitEnterpriseTemplateResult> {
    const { enterpriseId } = this.requireEnterprise();
    if (!actor.userId?.trim()) {
      throw new ApiError(401, "unauthorized", "Enterprise user identity is required");
    }
    const clientRequestId = validateClientRequestId(input.clientRequestId);
    if (input.sourceType !== "bot" && input.sourceType !== "outcome") {
      throw new ApiError(400, "invalid_request", "sourceType must be 'bot' or 'outcome'");
    }
    const trimmedSourceId = input.sourceId?.trim() || null;
    if (trimmedSourceId && !UUID_PATTERN.test(trimmedSourceId)) {
      throw new ApiError(400, "invalid_request", "sourceId must be a valid UUID when provided");
    }
    if (!input.confirmedDraft || typeof input.confirmedDraft !== "object" || Array.isArray(input.confirmedDraft)) {
      throw new ApiError(400, "invalid_request", "confirmedDraft must be a JSON object");
    }

    const scope = `enterprise-template:submit:${enterpriseId}:${actor.userId}`;
    const requestHash = hashRequest({
      sourceType: input.sourceType,
      sourceId: trimmedSourceId ?? "blank-draft",
      confirmedDraft: input.confirmedDraft,
      audienceHint: input.audienceHint ?? null,
    });
    const prior = await this.deps.prisma.idempotencyRecord.findUnique({
      where: { scope_key: { scope, key: clientRequestId } },
    });
    if (prior) {
      if (prior.requestHash !== requestHash) {
        throw new ApiError(
          409,
          "idempotency_conflict",
          "clientRequestId was already used with a different submission payload"
        );
      }
      return prior.response as unknown as SubmitEnterpriseTemplateResult;
    }

    // Verify source entity belongs to this enterprise workspace and meets export preconditions (when linked to an existing entity).
    if (trimmedSourceId && input.sourceType === "outcome") {
      const outcome = await this.deps.prisma.outcome.findUnique({
        where: { id: trimmedSourceId },
        select: { id: true, enterpriseId: true, acceptedAt: true, status: true },
      });
      if (!outcome) {
        throw new ApiError(404, "outcome_not_found", "Outcome not found");
      }
      if (outcome.enterpriseId !== enterpriseId) {
        throw new ApiError(
          403,
          "personal_space_export_forbidden",
          "Personal space Outcomes cannot be submitted to the enterprise template catalog"
        );
      }
      if (outcome.acceptedAt == null) {
        throw new ApiError(
          422,
          "outcome_not_accepted",
          "Only accepted Outcomes (acceptedAt != null) can be submitted as enterprise workflow templates",
          { outcomeId: outcome.id, status: outcome.status }
        );
      }
    } else if (trimmedSourceId && input.sourceType === "bot") {
      const bot = await this.deps.prisma.bot.findUnique({
        where: { id: trimmedSourceId },
        select: { id: true, spaceType: true, enterpriseId: true, ownerUserId: true },
      });
      if (!bot) {
        throw new ApiError(404, "bot_not_found", "Bot not found");
      }
      if (bot.spaceType !== "enterprise" || bot.enterpriseId !== enterpriseId) {
        throw new ApiError(
          403,
          "personal_space_export_forbidden",
          "Personal space Bots cannot be submitted to the enterprise template catalog"
        );
      }
      if (bot.ownerUserId && bot.ownerUserId !== actor.userId) {
        throw new ApiError(
          403,
          "bot_ownership_forbidden",
          "Only the Bot owner can submit this Bot as an enterprise template"
        );
      }
    }

    // Mandatory second-pass server-side deterministic sanitization.
    const pluginAdmission = await loadPluginAdmissionSets(this.deps.prisma);
    const templateKind = input.sourceType === "bot" ? "enterprise_bot" : "outcome_workflow";
    const sensitiveTerms = [...(this.deps.sensitiveTerms ?? []), ...(input.sensitiveTerms ?? [])];
    const sanitized = sanitizeTemplatePayload<Record<string, unknown>>(input.confirmedDraft, {
      templateKind,
      sensitiveTerms,
      admittedPluginIds: pluginAdmission.admittedPluginIds,
      customPluginIds: pluginAdmission.customPluginIds,
      env: this.resolveEnv(),
    });
    if (!sanitized.canSubmit) {
      throw new ApiError(
        422,
        "template_sanitization_blocked",
        "Template draft failed server-side sanitization checks and cannot be submitted",
        {
          sanitizationReport: sanitized.report,
          blockers: sanitized.report.blockers,
        }
      );
    }

    const hub = this.requireHub();
    const profileObj = metadataRecord(sanitized.draft.profile);
    const title =
      (typeof sanitized.draft.title === "string" && sanitized.draft.title.trim()) ||
      (typeof profileObj.name === "string" && profileObj.name.trim()) ||
      "Untitled Template";
    const summary =
      (typeof sanitized.draft.summary === "string" && sanitized.draft.summary.trim()) ||
      (typeof profileObj.description === "string" && profileObj.description.trim()) ||
      title;

    const hubResp = await hub.submitForReview(
      {
        clientRequestId,
        enterpriseId,
        sourceType: input.sourceType,
        templateKind,
        title,
        summary,
        draft: sanitized.draft,
        digest: sanitized.digest,
        audienceHint: input.audienceHint ?? null,
        sanitizationSummary: {
          strippedCount: sanitized.report.strippedFields.length,
          warningCount: sanitized.report.warnings.length,
        },
      },
      this.toHubAuth(actor)
    );

    const response: SubmitEnterpriseTemplateResult = {
      submissionId: hubResp.submissionId,
      templateId: hubResp.templateId ?? null,
      status: hubResp.status,
      digest: sanitized.digest,
      sanitizationReport: sanitized.report,
    };

    await this.deps.prisma.$transaction(async (tx) => {
      await tx.idempotencyRecord.upsert({
        where: { scope_key: { scope, key: clientRequestId } },
        create: {
          scope,
          key: clientRequestId,
          requestHash,
          status: "completed",
          response: toJson(response),
          expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
        },
        update: {},
      });
      await appendEvent(tx, "enterprise.template.submitted", trimmedSourceId ?? null, {
        actorUserId: actor.userId,
        sourceType: input.sourceType,
        templateKind,
        submissionId: hubResp.submissionId,
        digest: sanitized.digest,
        strippedCount: sanitized.report.strippedFields.length,
      });
    });

    return response;
  }

  /** Queries Hub 006.1 whether the current member is authorized to submit enterprise templates. */
  async getPermissions(actor: EnterpriseTemplateActor): Promise<HubTemplatePermissionsResponse> {
    this.requireEnterprise();
    if (!actor.userId?.trim()) {
      throw new ApiError(401, "unauthorized", "Enterprise user identity is required");
    }
    const hub = this.requireHub();
    if (!hub.getPermissions) {
      return {
        canSubmitTemplate: false,
        isEnterpriseAdmin: false,
        inSubmitterAllowlist: false,
        memberStatus: "ACTIVE",
        memberType: "EMPLOYEE",
        reason: "Hub permissions endpoint is unavailable",
      };
    }
    return hub.getPermissions(this.toHubAuth(actor));
  }

  /** Lists APPROVED enterprise assets (mcp, plugin, skill, knowledge) visible to this member. */
  async listEnterpriseAssets(
    query: { kind?: "knowledge" | "skill" | "mcp" | "plugin" | null },
    actor: EnterpriseTemplateActor
  ): Promise<{ items: HubEnterpriseAssetItem[]; notice?: string; mandatoryPolicyVersion?: number }> {
    this.requireEnterprise();
    if (!actor.userId?.trim()) {
      throw new ApiError(401, "unauthorized", "Enterprise user identity is required");
    }
    const hub = this.requireHub();
    if (!hub.listAssets) {
      return { items: [] };
    }
    return hub.listAssets(query, this.toHubAuth(actor));
  }

  /** Lists the current member's template submissions and their Hub review status/comments. */
  async listMySubmissions(actor: EnterpriseTemplateActor): Promise<{ items: HubMySubmissionItem[] }> {
    this.requireEnterprise();
    if (!actor.userId?.trim()) {
      throw new ApiError(401, "unauthorized", "Enterprise user identity is required");
    }
    const hub = this.requireHub();
    if (!hub.listMySubmissions) {
      return { items: [] };
    }
    return hub.listMySubmissions(this.toHubAuth(actor));
  }

  /** Proxies a knowledge pack file upload to Hub 006.1 (converted to md/csv/json/yaml on Hub). */
  async uploadKnowledgeFile(
    params: { filename: string; mimeType: string; buffer: Buffer; assetId?: string },
    actor: EnterpriseTemplateActor
  ): Promise<{ file: HubKnowledgeFileRef }> {
    this.requireEnterprise();
    if (!actor.userId?.trim()) {
      throw new ApiError(401, "unauthorized", "Enterprise user identity is required");
    }
    const hub = this.requireHub();
    if (!hub.uploadKnowledgeFile) {
      throw new ApiError(503, "hub_capability_missing", "Hub knowledge upload endpoint is unavailable");
    }
    return hub.uploadKnowledgeFile(params, this.toHubAuth(actor));
  }

  /** Proxies a controlled knowledge pack file download from Hub 006.1. */
  async downloadKnowledgeFile(fileId: string, actor: EnterpriseTemplateActor) {
    this.requireEnterprise();
    if (!actor.userId?.trim()) {
      throw new ApiError(401, "unauthorized", "Enterprise user identity is required");
    }
    const hub = this.requireHub();
    if (!hub.downloadKnowledgeFile) {
      throw new ApiError(503, "hub_capability_missing", "Hub knowledge download endpoint is unavailable");
    }
    return hub.downloadKnowledgeFile(fileId, this.toHubAuth(actor));
  }

  /** Lists approved enterprise templates from Hub 006 (fail-closed if Hub unreachable). */
  async listCatalog(
    query: { templateKind?: "enterprise_bot" | "outcome_workflow" | null; query?: string | null },
    actor: EnterpriseTemplateActor
  ): Promise<{
    items: HubTemplateCatalogItem[];
    latestMandatoryPolicyVersion: string | null;
    policyState: string;
  }> {
    this.requireEnterprise();
    if (!actor.userId?.trim()) {
      throw new ApiError(401, "unauthorized", "Enterprise user identity is required");
    }
    const hub = this.requireHub();
    const result = await hub.listCatalog(query, this.toHubAuth(actor));
    return {
      items: (result.items ?? []).map(sanitizeCatalogItemForEmployee),
      latestMandatoryPolicyVersion: result.latestMandatoryPolicyVersion ?? null,
      policyState: result.policyState ?? "active",
    };
  }

  /**
   * Fetches the full published enterprise template specification from Hub (fail-closed).
   * Falls back to `instantiationCheck` only when an older Hub lacks `/catalog/:id`.
   */
  async getTemplateDetail(
    templateId: string,
    templateVersion: string | null | undefined,
    actor: EnterpriseTemplateActor
  ): Promise<HubTemplateCatalogDetailResponse> {
    this.requireEnterprise();
    if (!actor.userId?.trim()) {
      throw new ApiError(401, "unauthorized", "Enterprise user identity is required");
    }
    if (!templateId?.trim()) {
      throw new ApiError(400, "invalid_request", "templateId is required");
    }
    const hub = this.requireHub();
    const auth = this.toHubAuth(actor);

    if (hub.getCatalogTemplateDetail) {
      try {
        return await hub.getCatalogTemplateDetail(
          { templateId: templateId.trim(), templateVersion: templateVersion ?? null },
          auth
        );
      } catch (error) {
        // Only fall back when an older Hub returns 404 route-not-found on /catalog/:id.
        const shouldFallback =
          error instanceof ApiError &&
          error.status === 404 &&
          /route not found/i.test(error.message);
        if (!shouldFallback) throw error;
      }
    }

    const check = await hub.instantiationCheck(
      { templateId: templateId.trim(), templateVersion: templateVersion ?? null },
      auth
    );
    if (check.revoked) {
      throw new ApiError(
        409,
        "template_revoked",
        check.revokedReason || "This template version has been revoked",
        { templateId: check.templateId, templateVersion: check.templateVersion }
      );
    }
    if (!check.audienceAllowed || !check.allowed) {
      throw new ApiError(
        403,
        "template_forbidden",
        check.forbiddenReason || "You are not authorized to access this enterprise template",
        { templateId: check.templateId }
      );
    }
    const payload = metadataRecord(check.payload);
    const profile = metadataRecord(payload.profile);
    const rawSkills = Array.isArray(payload.skills) ? payload.skills : [];
    const rawPlugins = Array.isArray(payload.requiredPlugins)
      ? payload.requiredPlugins
      : Array.isArray(payload.plugins)
        ? payload.plugins
        : [];
    return {
      templateId: check.templateId,
      templateKind: check.templateKind,
      slug: "",
      title: String(profile.name ?? profile.title ?? check.templateId),
      summary: String(profile.description ?? ""),
      version: check.templateVersion,
      latestPublishedVersion: check.templateVersion,
      policyVersion: check.policyVersion || "1",
      latestMandatoryPolicyVersion: check.latestMandatoryPolicyVersion || check.policyVersion || "1",
      instructions: String(payload.instructions ?? ""),
      roleTitle: String(profile.title ?? profile.name ?? ""),
      responsibilities: Array.isArray(payload.responsibilities)
        ? payload.responsibilities.filter((x): x is string => typeof x === "string")
        : [],
      operatingRules: Array.isArray(payload.operatingRules)
        ? payload.operatingRules.filter((x): x is string => typeof x === "string")
        : [],
      skills: rawSkills
        .map((s) => {
          const sr = metadataRecord(s);
          const name = typeof sr.name === "string" ? sr.name.trim() : "";
          if (!name) return null;
          return {
            name,
            description: typeof sr.description === "string" ? sr.description : "",
            body: typeof sr.content === "string" ? sr.content : typeof sr.body === "string" ? sr.body : "",
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null),
      skillRefs: [],
      requiredPlugins: rawPlugins
        .map((p) => {
          const pr = metadataRecord(p);
          const pluginId = typeof p === "string" ? p.trim() : String(pr.pluginId ?? pr.assetKey ?? "").trim();
          return pluginId ? { assetKey: pluginId, pluginId, required: true } : null;
        })
        .filter((x): x is NonNullable<typeof x> => x !== null),
      knowledgeRefs: [],
      knowledgeFiles: check.knowledgeFiles ?? [],
      workflowNodes: Array.isArray(payload.workflowNodes)
        ? (payload.workflowNodes.filter((n) => n && typeof n === "object") as Array<Record<string, unknown>>)
        : [],
      acceptanceCriteria: Array.isArray(payload.acceptanceCriteria)
        ? payload.acceptanceCriteria.filter((x): x is string => typeof x === "string")
        : [],
      approvalGates: Array.isArray(payload.approvalGates)
        ? (payload.approvalGates.filter((g) => g && typeof g === "object") as Array<Record<string, unknown>>)
        : [],
      capabilityHints: Array.isArray(payload.capabilityHints)
        ? payload.capabilityHints.filter((x): x is string => typeof x === "string")
        : [],
      suspendedAssetKeys: [],
      publishedAt: null,
      updatedAt: null,
    };
  }

  /**
   * Downloads (if needed), verifies SHA-256, and mounts standardized read-only knowledge pack files
   * into `<botDir>/enterprise-knowledge/<fileId>/<normalizedFilename>`, recording `EnterpriseKnowledgeMount`.
   */
  async mountKnowledgeFilesForBot(
    botId: string,
    knowledgeFiles: HubKnowledgeFileRef[],
    actor: EnterpriseTemplateActor
  ): Promise<MountedKnowledgeFileView[]> {
    const { enterpriseId } = this.requireEnterprise();
    const hub = this.requireHub();
    if (knowledgeFiles.length === 0) return [];

    const existingMounts = await this.deps.prisma.enterpriseKnowledgeMount.findMany({
      where: {
        enterpriseId,
        botId,
        fileId: { in: knowledgeFiles.map((kf) => kf.fileId) },
      },
    });
    const byFileId = new Map(existingMounts.map((m) => [m.fileId, m]));
    const mounted: MountedKnowledgeFileView[] = [];

    for (const kf of knowledgeFiles) {
      const existing = byFileId.get(kf.fileId);
      if (existing && existing.policyStatus === "active") {
        const absolutePath = this.deps.agentData
          ? resolve(this.deps.agentData.botDirectory(botId), existing.localRelPath)
          : null;
        mounted.push({
          mountId: existing.id,
          fileId: existing.fileId,
          originalFilename: existing.originalFilename,
          normalizedFilename: existing.normalizedFilename,
          normalizedFormat: existing.normalizedFormat,
          localRelPath: existing.localRelPath,
          absolutePath,
          sha256: existing.sha256,
        });
        continue;
      }

      if (!hub.downloadKnowledgeFile) continue;
      const downloaded = await hub.downloadKnowledgeFile(kf.fileId, this.toHubAuth(actor));
      const actualSha = createHash("sha256").update(downloaded.buffer).digest("hex");
      if (kf.sha256 && actualSha !== kf.sha256) {
        throw new ApiError(
          502,
          "asset_integrity_mismatch",
          `Downloaded knowledge file "${kf.normalizedFilename}" failed SHA-256 verification`
        );
      }

      const safeName = kf.normalizedFilename.replace(/[/\\\0]/g, "_");
      const relDir = join("enterprise-knowledge", kf.fileId);
      const localRelPath = join(relDir, safeName);
      let absolutePath: string | null = null;
      if (this.deps.agentData) {
        const botDir = this.deps.agentData.botDirectory(botId);
        const knowledgeRoot = this.deps.agentData.enterpriseKnowledgeDirectory(botId);
        await mkdir(knowledgeRoot, { recursive: true });
        const targetDir = resolve(botDir, relDir);
        const relCheck = relative(resolve(botDir), targetDir);
        if (!relCheck || relCheck.startsWith("..") || relCheck.startsWith(sep)) {
          throw new ApiError(400, "invalid_path", "Invalid enterprise knowledge mount path");
        }
        await mkdir(targetDir, { recursive: true });
        const fullFilePath = join(targetDir, safeName);
        await writeFile(fullFilePath, downloaded.buffer, { mode: 0o444 });
        absolutePath = fullFilePath;
      }

      const saved = existing
        ? await this.deps.prisma.enterpriseKnowledgeMount.update({
            where: { id: existing.id },
            data: {
              originalFilename: kf.originalFilename,
              normalizedFilename: kf.normalizedFilename,
              normalizedFormat: kf.normalizedFormat,
              localRelPath,
              sha256: actualSha,
              policyStatus: "active",
            },
          })
        : await this.deps.prisma.enterpriseKnowledgeMount.create({
            data: {
              enterpriseId,
              botId,
              fileId: kf.fileId,
              originalFilename: kf.originalFilename,
              normalizedFilename: kf.normalizedFilename,
              normalizedFormat: kf.normalizedFormat,
              localRelPath,
              sha256: actualSha,
              policyStatus: "active",
            },
          });

      mounted.push({
        mountId: saved.id,
        fileId: saved.fileId,
        originalFilename: saved.originalFilename,
        normalizedFilename: saved.normalizedFilename,
        normalizedFormat: saved.normalizedFormat,
        localRelPath: saved.localRelPath,
        absolutePath,
        sha256: saved.sha256,
      });
    }

    return mounted;
  }

  /**
   * Installs an approved enterprise template's embedded/referenced skills and standardized
   * read-only knowledge pack files directly onto an existing enterprise bot without
   * overwriting the bot's identity or model settings.
   */
  async applyTemplateToBot(
    botId: string,
    input: {
      templateId: string;
      templateVersion?: string | null;
      skillsService?: Pick<EnterpriseSkillService, "listCatalog" | "installSkill">;
    },
    actor: EnterpriseTemplateActor
  ): Promise<ApplyTemplateToBotResult> {
    const { enterpriseId } = this.requireEnterprise();
    if (!actor.userId?.trim()) {
      throw new ApiError(401, "unauthorized", "Enterprise user identity is required");
    }
    const bot = await this.deps.prisma.bot.findUnique({
      where: { id: botId },
      select: { id: true, spaceType: true, ownerUserId: true },
    });
    if (!bot) {
      throw new ApiError(404, "bot_not_found", "Target bot was not found");
    }

    const detail = await this.getTemplateDetail(input.templateId, input.templateVersion, actor);
    if (detail.suspendedAssetKeys.length > 0) {
      throw new ApiError(
        409,
        "template_asset_suspended",
        `This enterprise template references suspended asset(s): ${detail.suspendedAssetKeys.join(", ")}`,
        { templateId: detail.templateId, suspendedAssetKeys: detail.suspendedAssetKeys }
      );
    }

    const installedSkills: AppliedTemplateSkillView[] = [];
    const skillDirRoot = this.deps.agentData?.enterpriseSkillsDirectory(botId) ?? null;

    // 1. Install embedded template skills into managed enterprise-skills/ + SavedSkill
    for (let idx = 0; idx < detail.skills.length; idx++) {
      const skill = detail.skills[idx]!;
      const rawSlug = skill.slug || skill.name || `skill-${idx + 1}`;
      const slugBase = rawSlug
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 36);
      const shortTpl = detail.templateId.replace(/[^a-z0-9]/gi, "").slice(0, 8).toLowerCase() || "tpl";
      const slug = `ent-tpl-${shortTpl}-${slugBase || `skill-${idx + 1}`}`;
      const assetId = `template:${detail.templateId}:${slug}`;
      const bodyText = skill.body.trim() || `# ${skill.name}\n\n${skill.description || detail.summary}`;
      const markdown = [
        "---",
        `name: ${JSON.stringify(skill.name)}`,
        `description: ${JSON.stringify(skill.description || skill.name)}`,
        `managedByEnterprise: true`,
        `enterpriseTemplateId: ${JSON.stringify(detail.templateId)}`,
        `enterpriseTemplateVersion: ${JSON.stringify(detail.version)}`,
        `enterpriseAssetId: ${JSON.stringify(assetId)}`,
        "---",
        "",
        bodyText,
        "",
      ].join("\n");
      const contentSha256 = createHash("sha256").update(markdown, "utf8").digest("hex");

      let skillFilePath: string | null = null;
      if (skillDirRoot) {
        await mkdir(skillDirRoot, { recursive: true });
        const targetDir = resolve(skillDirRoot, slug);
        const relCheck = relative(resolve(skillDirRoot), targetDir);
        if (!relCheck || relCheck.startsWith("..") || relCheck.startsWith(sep)) {
          throw new ApiError(400, "invalid_path", "Invalid enterprise skill installation path");
        }
        await mkdir(targetDir, { recursive: true });
        skillFilePath = join(targetDir, "SKILL.md");
        await writeFile(skillFilePath, markdown, "utf8");
        if (skill.supportingFiles) {
          for (const [relPath, fileContent] of Object.entries(skill.supportingFiles)) {
            if (!relPath || relPath.includes("..") || relPath.startsWith("/") || relPath.startsWith("\\")) {
              continue;
            }
            const supportFile = resolve(targetDir, relPath);
            const supportRel = relative(targetDir, supportFile);
            if (!supportRel || supportRel.startsWith("..") || supportRel.startsWith(sep)) continue;
            await mkdir(resolve(supportFile, ".."), { recursive: true });
            await writeFile(supportFile, fileContent, "utf8");
          }
        }
      }

      await this.deps.prisma.$transaction(async (tx) => {
        await tx.savedSkill.upsert({
          where: { slug },
          create: {
            slug,
            name: skill.name,
            description: skill.description || skill.name,
            body: bodyText,
            botId,
            sourceTemplateId: detail.templateId,
            sourceTemplateVersion: detail.version,
            enterpriseAssetId: assetId,
            managedByEnterprise: true,
          },
          update: {
            name: skill.name,
            description: skill.description || skill.name,
            body: bodyText,
            botId,
            sourceTemplateId: detail.templateId,
            sourceTemplateVersion: detail.version,
            enterpriseAssetId: assetId,
            managedByEnterprise: true,
          },
        });
        const existingInst = await tx.enterpriseSkillInstallation.findFirst({
          where: { enterpriseId, assetId, scopeType: "bot", botId },
        });
        if (existingInst) {
          await tx.enterpriseSkillInstallation.update({
            where: { id: existingInst.id },
            data: {
              ownerUserId: actor.userId,
              assetKey: slug,
              assetName: skill.name,
              assetVersion: detail.version,
              savedSkillSlug: slug,
              contentSha256,
              policyStatus: "active",
              suspendedReason: null,
              lastPolicyVersion: detail.latestMandatoryPolicyVersion,
            },
          });
        } else {
          await tx.enterpriseSkillInstallation.create({
            data: {
              enterpriseId,
              ownerUserId: actor.userId,
              assetId,
              assetKey: slug,
              assetName: skill.name,
              assetVersion: detail.version,
              scopeType: "bot",
              botId,
              savedSkillSlug: slug,
              contentSha256,
              policyStatus: "active",
              lastPolicyVersion: detail.latestMandatoryPolicyVersion,
            },
          });
        }
      });

      installedSkills.push({
        slug,
        name: skill.name,
        description: skill.description,
        source: "embedded",
        assetId,
        skillFilePath,
      });
    }

    // 2. Install referenced standalone enterprise skills (if any) via EnterpriseSkillService
    if (detail.skillRefs.length > 0 && input.skillsService) {
      const skillCatalog = await input.skillsService.listCatalog(actor);
      for (const ref of detail.skillRefs) {
        const matched = skillCatalog.items.find(
          (item) =>
            (ref.assetId && item.assetId === ref.assetId) ||
            item.assetKey.toLowerCase() === ref.assetKey.toLowerCase()
        );
        if (!matched) continue;
        const { installation: installed } = await input.skillsService.installSkill(
          actor,
          matched.assetId,
          { scopeType: "bot", botId }
        );
        installedSkills.push({
          slug: installed.savedSkillSlug,
          name: installed.assetName,
          description: matched.description,
          source: "enterprise_asset",
          assetId: installed.assetId,
          skillFilePath: skillDirRoot ? join(skillDirRoot, installed.savedSkillSlug, "SKILL.md") : null,
        });
      }
    }

    // 3. Download, verify SHA-256, and mount standardized read-only knowledge pack files
    const mountedKnowledgeFiles = await this.mountKnowledgeFilesForBot(
      botId,
      detail.knowledgeFiles,
      actor
    );

    if (this.deps.agentData) {
      await this.deps.agentData.projectBot(botId).catch(() => {});
    }

    await appendEvent(this.deps.prisma, "enterprise.template.applied_to_bot", botId, {
      actorUserId: actor.userId,
      botId,
      templateId: detail.templateId,
      templateVersion: detail.version,
      installedSkillCount: installedSkills.length,
      mountedKnowledgeFileCount: mountedKnowledgeFiles.length,
    });

    return {
      botId,
      templateId: detail.templateId,
      templateVersion: detail.version,
      templateKind: detail.templateKind,
      title: detail.title,
      summary: detail.summary,
      instructions: detail.instructions,
      installedSkills,
      mountedKnowledgeFiles,
      pendingPlugins: detail.requiredPlugins.map((p) => p.pluginId),
    };
  }

  /**
   * Imports an approved enterprise role template into a brand-new, independent Bot owned
   * exclusively by the importing employee.
   * - Live checks Hub 006 (`409 template_revoked` / `403 template_forbidden` / `503 hub_unreachable`).
   * - Fails closed on unknown mandatory policies (`422 unknown_mandatory_policy`).
   * - Strips all personal model bindings/budgets/credentials and records `ignoredFields`.
   * - Creates a fresh Bot UUID, private DM, isolated `SavedSkill`s, unenabled routine drafts,
   *   and `TemplateProvenance(entityType: "bot")`.
   */
  async importRoleTemplateAsBot(
    templateId: string,
    input: ImportRoleTemplateInput,
    actor: EnterpriseTemplateActor
  ): Promise<ImportRoleTemplateResult> {
    const { enterpriseId } = this.requireEnterprise();
    if (!actor.userId?.trim()) {
      throw new ApiError(401, "unauthorized", "Enterprise user identity is required");
    }
    if (!templateId?.trim()) {
      throw new ApiError(400, "invalid_request", "templateId is required");
    }
    const clientRequestId = validateClientRequestId(input.clientRequestId);

    const scope = `enterprise-template:import-bot:${enterpriseId}:${actor.userId}`;
    const requestHash = hashRequest({
      templateId: templateId.trim(),
      templateVersion: input.templateVersion ?? null,
      botNameOverride: input.botNameOverride ?? null,
    });
    const prior = await this.deps.prisma.idempotencyRecord.findUnique({
      where: { scope_key: { scope, key: clientRequestId } },
    });
    if (prior) {
      if (prior.requestHash !== requestHash) {
        throw new ApiError(
          409,
          "idempotency_conflict",
          "clientRequestId was already used with a different bot import request"
        );
      }
      return prior.response as unknown as ImportRoleTemplateResult;
    }

    const hub = this.requireHub();
    const check = await hub.instantiationCheck(
      { templateId: templateId.trim(), templateVersion: input.templateVersion ?? null },
      this.toHubAuth(actor)
    );

    if (check.revoked) {
      throw new ApiError(
        409,
        "template_revoked",
        check.revokedReason || "This template version has been revoked and cannot be imported",
        {
          templateId: check.templateId,
          templateVersion: check.templateVersion,
          revokedReason: check.revokedReason ?? null,
        }
      );
    }
    if (!check.audienceAllowed || !check.allowed) {
      throw new ApiError(
        403,
        "template_forbidden",
        check.forbiddenReason || "You are not authorized to import this enterprise template",
        { templateId: check.templateId }
      );
    }
    if (check.templateKind !== "enterprise_bot") {
      throw new ApiError(
        422,
        "invalid_template_kind",
        `Expected an enterprise_bot template, got '${check.templateKind}'`
      );
    }

    const payloadPolicies = Array.isArray(check.payload?.mandatoryPolicies)
      ? (check.payload.mandatoryPolicies as import("@outcomego/contracts").TemplatePolicyDirective[])
      : [];
    const unknownPolicies = findUnknownMandatoryPolicies([
      ...(check.mandatoryPolicies ?? []),
      ...payloadPolicies,
    ]);
    if (unknownPolicies.length > 0) {
      throw new ApiError(
        422,
        "unknown_mandatory_policy",
        `Template declares unrecognized mandatory policies: ${unknownPolicies.join(", ")}`,
        { unknownMandatoryPolicies: unknownPolicies }
      );
    }

    const { recipe, instructions, title, ignoredFields } = normalizeBotRecipeFromEnterprisePayload(
      check.payload ?? {},
      {
        templateId: check.templateId,
        templateVersion: check.templateVersion,
        botNameOverride: input.botNameOverride,
      }
    );

    const botClientRequestId = `ent-tpl-bot:${hashRequest({
      enterpriseId,
      actorUserId: actor.userId,
      clientRequestId,
    }).slice(0, 48)}`;

    const createdBot = await Effect.runPromise(
      this.deps.bots.create(
        {
          clientRequestId: botClientRequestId,
          name: recipe.profile.name,
          ...(title ? { title } : {}),
          description: recipe.profile.description,
          ...(recipe.profile.avatarShape ? { icon: recipe.profile.avatarShape } : {}),
          ...(recipe.profile.avatarColor && /^#[0-9a-fA-F]{6}$/.test(recipe.profile.avatarColor)
            ? { color: recipe.profile.avatarColor }
            : {}),
        },
        recipe
      )
    );

    const now = new Date();
    const pendingPlugins = recipe.plugins.map((plugin) => plugin.pluginId);

    const provenanceRow = await this.deps.prisma.$transaction(async (tx) => {
      // Enforce single-owner exclusivity for the importing employee and clear any model fields.
      await tx.bot.update({
        where: { id: createdBot.id },
        data: {
          spaceType: "enterprise",
          enterpriseId,
          ownerUserId: actor.userId,
          inferenceProvider: null,
          inferenceModel: null,
          inferenceReasoning: null,
          ...(instructions ? { instructions } : {}),
        },
      });
      await tx.memoryFact.updateMany({
        where: { writtenByBotId: createdBot.id },
        data: { ownerUserId: actor.userId },
      });

      const prov = await tx.templateProvenance.upsert({
        where: { entityType_entityId: { entityType: "bot", entityId: createdBot.id } },
        create: {
          entityType: "bot",
          entityId: createdBot.id,
          spaceId: enterpriseId,
          templateId: check.templateId,
          templateVersion: check.templateVersion,
          policyVersion: check.policyVersion || "1",
          policyStatus: "active",
          reauthSummary: toJson({
            ownerId: actor.userId,
            importedAt: now.toISOString(),
            ignoredFields,
            pendingPlugins,
          }),
          lastCheckedAt: now,
        },
        update: {},
      });

      await appendEvent(tx, "enterprise.template.bot_imported", createdBot.id, {
        actorUserId: actor.userId,
        botId: createdBot.id,
        templateId: check.templateId,
        templateVersion: check.templateVersion,
        policyVersion: check.policyVersion || "1",
        ignoredFields,
        pendingPlugins,
      });

      return prov;
    });

    // Spec 017.7.1: Download and mount normalized read-only knowledge pack files into `<botDir>/enterprise-knowledge/`
    const knowledgeFiles = check.knowledgeFiles ?? [];
    if (knowledgeFiles.length > 0 && this.deps.agentData && hub.downloadKnowledgeFile) {
      const botDir = this.deps.agentData.botDirectory(createdBot.id);
      const knowledgeRoot = this.deps.agentData.enterpriseKnowledgeDirectory(createdBot.id);
      await mkdir(knowledgeRoot, { recursive: true });
      for (const kf of knowledgeFiles) {
        const downloaded = await hub.downloadKnowledgeFile(kf.fileId, this.toHubAuth(actor));
        const actualSha = createHash("sha256").update(downloaded.buffer).digest("hex");
        if (kf.sha256 && actualSha !== kf.sha256) {
          throw new ApiError(
            502,
            "asset_integrity_mismatch",
            `Downloaded knowledge file "${kf.normalizedFilename}" failed SHA-256 verification`
          );
        }
        const safeName = kf.normalizedFilename.replace(/[/\\\0]/g, "_");
        const relDir = join("enterprise-knowledge", kf.fileId);
        const targetDir = resolve(botDir, relDir);
        const relCheck = relative(resolve(botDir), targetDir);
        if (!relCheck || relCheck.startsWith("..") || relCheck.startsWith(sep)) {
          throw new ApiError(400, "invalid_path", "Invalid enterprise knowledge mount path");
        }
        await mkdir(targetDir, { recursive: true });
        const fullFilePath = join(targetDir, safeName);
        await writeFile(fullFilePath, downloaded.buffer, { mode: 0o444 });
        await this.deps.prisma.enterpriseKnowledgeMount.create({
          data: {
            enterpriseId,
            botId: createdBot.id,
            fileId: kf.fileId,
            originalFilename: kf.originalFilename,
            normalizedFilename: kf.normalizedFilename,
            normalizedFormat: kf.normalizedFormat,
            localRelPath: join(relDir, safeName),
            sha256: actualSha,
            policyStatus: "active",
          },
        });
      }
    }

    const result: ImportRoleTemplateResult = {
      botId: createdBot.id,
      ownerUserId: actor.userId,
      provenance: toProvenanceView(provenanceRow),
      ignoredFields,
      pendingPlugins,
    };

    await this.deps.prisma.idempotencyRecord.upsert({
      where: { scope_key: { scope, key: clientRequestId } },
      create: {
        scope,
        key: clientRequestId,
        requestHash,
        status: "completed",
        response: toJson(result),
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
      },
      update: {},
    });

    return result;
  }

  /**
   * Instantiates an enterprise Outcome workflow template into a brand-new Outcome with
   * strict mandatory reauthorization (`422 reauthorization_incomplete` if any condition is missing).
   * - Never inherits historical approvals, outputs, evidence, personal models, or budgets.
   * - Never silently relaxes acceptance criteria.
   * - Initiates fresh pending cross-employee delegations via `OutcomeDelegationService`.
   * - Records `TemplateProvenance` for `outcome` (and `routine` when recurrence is enabled).
   * - Never exposes model names, providers, prices, or budgets in the response.
   */
  async instantiateWorkflowOutcome(
    templateId: string,
    input: InstantiateWorkflowOutcomeInput,
    actor: EnterpriseTemplateActor
  ): Promise<InstantiateWorkflowOutcomeResult> {
    const { enterpriseId } = this.requireEnterprise();
    if (!actor.userId?.trim()) {
      throw new ApiError(401, "unauthorized", "Enterprise user identity is required");
    }
    if (!templateId?.trim()) {
      throw new ApiError(400, "invalid_request", "templateId is required");
    }
    const clientRequestId = validateClientRequestId(input.clientRequestId);

    const scope = `enterprise-template:instantiate-outcome:${enterpriseId}:${actor.userId}`;
    const requestHash = hashRequest({
      templateId: templateId.trim(),
      templateVersion: input.templateVersion ?? null,
      titleOverride: input.titleOverride ?? null,
      dueAt: input.dueAt ?? null,
      reauthorization: input.reauthorization ?? null,
    });
    const prior = await this.deps.prisma.idempotencyRecord.findUnique({
      where: { scope_key: { scope, key: clientRequestId } },
    });
    if (prior) {
      if (prior.requestHash !== requestHash) {
        throw new ApiError(
          409,
          "idempotency_conflict",
          "clientRequestId was already used with a different workflow instantiation request"
        );
      }
      return prior.response as unknown as InstantiateWorkflowOutcomeResult;
    }

    const hub = this.requireHub();
    const check = await hub.instantiationCheck(
      { templateId: templateId.trim(), templateVersion: input.templateVersion ?? null },
      this.toHubAuth(actor)
    );

    if (check.revoked) {
      throw new ApiError(
        409,
        "template_revoked",
        check.revokedReason || "This workflow template has been revoked and cannot be imported",
        {
          templateId: check.templateId,
          templateVersion: check.templateVersion,
          revokedReason: check.revokedReason ?? null,
        }
      );
    }
    if (!check.audienceAllowed || !check.allowed) {
      throw new ApiError(
        403,
        "template_forbidden",
        check.forbiddenReason || "You are not authorized to instantiate this workflow template",
        { templateId: check.templateId }
      );
    }
    if (check.templateKind !== "outcome_workflow") {
      throw new ApiError(
        422,
        "invalid_template_kind",
        `Expected an outcome_workflow template, got '${check.templateKind}'`
      );
    }

    const payloadPolicies = Array.isArray(check.payload?.mandatoryPolicies)
      ? (check.payload.mandatoryPolicies as import("@outcomego/contracts").TemplatePolicyDirective[])
      : [];
    const unknownPolicies = findUnknownMandatoryPolicies([
      ...(check.mandatoryPolicies ?? []),
      ...payloadPolicies,
    ]);
    if (unknownPolicies.length > 0) {
      throw new ApiError(
        422,
        "unknown_mandatory_policy",
        `Workflow template declares unrecognized mandatory policies: ${unknownPolicies.join(", ")}`,
        { unknownMandatoryPolicies: unknownPolicies }
      );
    }

    // Parse & deterministically strip disallowed model/budget/cost/approval/machine fields.
    const preSanitized = sanitizeTemplatePayload<Record<string, unknown>>(check.payload ?? {}, {
      templateKind: "outcome_workflow",
      env: this.resolveEnv(),
    });
    let parsed: { template: OutcomeWorkflowTemplateV1; ignoredFields: string[] };
    try {
      parsed = parseOutcomeWorkflowTemplateV1(preSanitized.draft);
    } catch (error) {
      throw new ApiError(
        422,
        "invalid_workflow_template",
        error instanceof Error ? error.message : "Invalid workflow template payload"
      );
    }
    const template = parsed.template;
    const ignoredFields = [...new Set([...preSanitized.report.strippedFields, ...parsed.ignoredFields])];

    // Strict mandatory reauthorization validation.
    const reauth = input.reauthorization ?? {};
    const missingConditions: string[] = [];

    const ownerId = typeof reauth.ownerId === "string" ? reauth.ownerId.trim() : "";
    if (!ownerId) missingConditions.push("ownerId");

    const environmentId = typeof reauth.environmentId === "string" ? reauth.environmentId.trim() : "";
    if (!environmentId) missingConditions.push("environmentId");

    const chargebackProjectId =
      typeof reauth.chargebackProjectId === "string" ? reauth.chargebackProjectId.trim() : "";
    if (!chargebackProjectId) missingConditions.push("chargebackProjectId");

    if (reauth.approvalConfirmed !== true) {
      missingConditions.push("approvalConfirmed");
    }

    const assignments = Array.isArray(reauth.roleAssignments) ? reauth.roleAssignments : [];
    const assignmentBySlot = new Map(assignments.map((item) => [item.slotKey, item]));
    for (const slot of template.roleSlots) {
      const assigned = assignmentBySlot.get(slot.slotKey);
      if (!assigned) {
        missingConditions.push(`roleAssignments:${slot.slotKey}`);
        continue;
      }
      if (slot.collaborationMode === "cross_employee_delegation" || assigned.assigneeType === "colleague_delegation") {
        if (!assigned.userId?.trim()) {
          missingConditions.push(`roleAssignments:${slot.slotKey}:userId`);
        }
        if (assigned.botId?.trim()) {
          // Cross-employee delegation can never bind directly to a colleague's Bot.
          missingConditions.push(`roleAssignments:${slot.slotKey}:cannot_bind_colleague_bot`);
        }
      } else if (assigned.assigneeType === "self_bot") {
        if (!assigned.botId?.trim() || !UUID_PATTERN.test(assigned.botId.trim())) {
          missingConditions.push(`roleAssignments:${slot.slotKey}:botId`);
        }
      } else if (assigned.assigneeType === "self_human") {
        if (!assigned.userId?.trim()) {
          missingConditions.push(`roleAssignments:${slot.slotKey}:userId`);
        }
      } else {
        missingConditions.push(`roleAssignments:${slot.slotKey}:assigneeType`);
      }
    }

    const grants = Array.isArray(reauth.pluginGrants) ? reauth.pluginGrants : [];
    const grantByPlugin = new Map(grants.map((grant) => [grant.pluginId, grant]));
    const requiredPlugins = template.requiredPlugins ?? [];
    for (const plugin of requiredPlugins) {
      const grant = grantByPlugin.get(plugin.pluginId);
      if (!grant || grant.approved !== true) {
        missingConditions.push(`pluginGrants:${plugin.pluginId}`);
      }
    }

    const recurrence = reauth.recurrence ?? null;
    if (recurrence?.enabled) {
      const validCron =
        recurrence.scheduleKind === "cron" &&
        typeof recurrence.cronExpression === "string" &&
        recurrence.cronExpression.trim().length > 0;
      const validInterval =
        recurrence.scheduleKind === "interval" &&
        typeof recurrence.intervalSeconds === "number" &&
        recurrence.intervalSeconds >= 60;
      const validTz = typeof recurrence.timezone === "string" && recurrence.timezone.trim().length > 0;
      if ((!validCron && !validInterval) || !validTz) {
        missingConditions.push("recurrence");
      }
    }

    if (missingConditions.length > 0) {
      throw new ApiError(
        422,
        "reauthorization_incomplete",
        `Workflow instantiation requires complete reauthorization: ${missingConditions.join(", ")}`,
        { missingConditions }
      );
    }

    // Verify all self_bot assignments belong to the current employee and resolve primary execution Bot.
    let primaryBotId: string | null = null;
    for (const assignment of assignments) {
      if (assignment.assigneeType === "self_bot" && assignment.botId?.trim()) {
        const bot = await this.deps.prisma.bot.findUnique({
          where: { id: assignment.botId.trim() },
          select: {
            id: true,
            status: true,
            spaceType: true,
            enterpriseId: true,
            ownerUserId: true,
            enterpriseLifecycleStatus: true,
          },
        });
        if (!bot || bot.status === "archived") {
          throw new ApiError(404, "bot_not_found", `Assigned Bot ${assignment.botId} not found`);
        }
        if (bot.spaceType !== "enterprise" || bot.enterpriseId !== enterpriseId) {
          throw new ApiError(403, "bot_ownership_forbidden", "Assigned Bot does not belong to this enterprise");
        }
        if (bot.ownerUserId && bot.ownerUserId !== actor.userId) {
          throw new ApiError(
            403,
            "bot_ownership_forbidden",
            "Cannot assign another employee's Bot directly; use colleague_delegation instead"
          );
        }
        if (bot.enterpriseLifecycleStatus !== "active") {
          throw new ApiError(
            409,
            "bot_unavailable",
            `Assigned Bot is in '${bot.enterpriseLifecycleStatus}' lifecycle state`
          );
        }
        if (!primaryBotId) primaryBotId = bot.id;
      }
    }

    if (!primaryBotId) {
      const ownedBot = await this.deps.prisma.bot.findFirst({
        where: {
          spaceType: "enterprise",
          enterpriseId,
          ownerUserId: actor.userId,
          status: { not: "archived" },
          enterpriseLifecycleStatus: "active",
          subagentIdentity: { is: null },
        },
        orderBy: { createdAt: "asc" },
        select: { id: true },
      });
      if (!ownedBot) {
        throw new ApiError(
          422,
          "reauthorization_incomplete",
          "An active enterprise Bot owned by the current employee is required to execute this workflow",
          { missingConditions: ["executionBot"] }
        );
      }
      primaryBotId = ownedBot.id;
    }

    const now = new Date();
    const outcomeTitle = input.titleOverride?.trim() || template.title;
    const dueAt =
      input.dueAt && Number.isFinite(Date.parse(input.dueAt))
        ? new Date(input.dueAt)
        : new Date(now.getTime() + 7 * 24 * 60 * 60 * 1_000);
    const approvedPlugins = requiredPlugins.map((plugin) => plugin.pluginId);
    const participantUserIds = [
      ...new Set(
        [
          ownerId,
          actor.userId,
          ...assignments
            .map((assignment) => assignment.userId?.trim())
            .filter((uid): uid is string => Boolean(uid)),
        ].filter(Boolean)
      ),
    ];

    const created = await this.deps.prisma.$transaction(async (tx) => {
      const outcomeId = crypto.randomUUID();
      const revisionId = crypto.randomUUID();

      await tx.outcome.create({
        data: {
          id: outcomeId,
          ownerId: actor.userId,
          ownerUserId: actor.userId,
          enterpriseId,
          kind: "standard",
          botId: primaryBotId,
          title: outcomeTitle,
          description: template.summary,
          status: "pending_approval",
          createdBy: `owner:${actor.userId}`,
          dueAt,
          kindMeta: toJson({
            createdVia: "enterprise_workflow_template",
            sourceTemplateId: check.templateId,
            sourceTemplateVersion: check.templateVersion,
            chargebackProjectId,
            environmentId,
            approvalStatus: "pending_reapproval",
            approvedPlugins,
            recurrenceEnabled: Boolean(recurrence?.enabled),
          }),
        },
      });

      const goalLines = [
        template.goalTemplate.objective,
        ...template.goalTemplate.deliverables.filter((line) => line !== template.goalTemplate.objective),
      ];
      const boundaries = {
        included: template.goalTemplate.deliverables,
        excluded: template.goalTemplate.boundaries ?? [],
      };
      const contentHash = hashRequest({
        goal: goalLines,
        criteria: template.criteriaTemplates,
        boundaries,
        executionBotId: primaryBotId,
      });

      const planTasks = template.taskTemplates.map((task) => {
        const assignment = assignmentBySlot.get(task.roleSlotKey);
        return {
          key: task.planKey,
          title: task.title,
          instructions: task.instructions,
          botId:
            assignment?.assigneeType === "self_bot" && assignment.botId
              ? assignment.botId
              : primaryBotId,
          ...(task.dependsOn.length > 0 ? { dependsOn: task.dependsOn } : {}),
          covers: task.covers.map((ordinal) => String(ordinal)),
          nature: "deliverable",
          ...(task.estimateMinutes != null ? { estimateMinutes: task.estimateMinutes } : {}),
        };
      });

      await tx.outcomeContractRevision.create({
        data: {
          id: revisionId,
          outcomeId,
          revision: 1,
          // Always reset approval state; NEVER inherit historical approvedBy/approvedAt/approvalProof or budget.
          status: "pending_approval",
          goal: toJson(goalLines),
          boundaries: toJson(boundaries),
          budget: Prisma.DbNull,
          executionBotId: primaryBotId,
          conflicts: toJson([]),
          contentHash,
          createdBy: `owner:${actor.userId}`,
          approvedBy: null,
          approvedAt: null,
          approvalProof: Prisma.DbNull,
          plan: toJson({
            notes: `Instantiated from enterprise template ${check.templateId}@${check.templateVersion}`,
            tasks: planTasks,
          }),
        },
      });

      // Preserve ALL template acceptance criteria verbatim (never silently relax acceptance criteria).
      for (const criterion of template.criteriaTemplates) {
        await tx.outcomeAcceptanceCriterion.create({
          data: {
            contractRevisionId: revisionId,
            ordinal: criterion.ordinal,
            statement: criterion.statement,
            required: criterion.required,
            verificationMethod: criterion.verificationMethod,
            evidenceRequired: criterion.evidenceRequired,
          },
        });
      }

      await tx.outcome.update({
        where: { id: outcomeId },
        data: { currentRevisionId: revisionId },
      });

      const reauthSummary = {
        ownerId,
        actorUserId: actor.userId,
        chargebackProjectId,
        environmentId,
        approvalStatus: "pending_reapproval",
        approvedPlugins,
        participantUserIds,
        roleAssignments: assignments.map((assignment) => ({
          slotKey: assignment.slotKey,
          assigneeType: assignment.assigneeType,
          botId: assignment.botId ?? null,
          userId: assignment.userId ?? null,
        })),
        ignoredFields,
        instantiatedAt: now.toISOString(),
      };

      const outcomeProvenance = await tx.templateProvenance.create({
        data: {
          entityType: "outcome",
          entityId: outcomeId,
          spaceId: enterpriseId,
          templateId: check.templateId,
          templateVersion: check.templateVersion,
          policyVersion: check.policyVersion || "1",
          policyStatus: "active",
          reauthSummary: toJson(reauthSummary),
          lastCheckedAt: now,
        },
      });

      let routineId: string | null = null;
      let routineProvenanceRow: typeof outcomeProvenance | null = null;

      if (recurrence?.enabled) {
        routineId = crypto.randomUUID();
        const intervalSec =
          recurrence.scheduleKind === "interval" ? recurrence.intervalSeconds ?? 3600 : null;
        const nextRunAt =
          recurrence.scheduleKind === "interval" && intervalSec
            ? new Date(now.getTime() + intervalSec * 1_000)
            : new Date(now.getTime() + 60 * 60 * 1_000);
        const scheduleText =
          recurrence.scheduleKind === "cron"
            ? `cron:${recurrence.cronExpression}`
            : `every ${intervalSec}s`;

        await tx.routine.create({
          data: {
            id: routineId,
            botId: primaryBotId,
            slug: `tpl-wf-${outcomeId.slice(0, 8)}`,
            name: `${outcomeTitle} (Recurring)`,
            prompt: `Run enterprise workflow template '${outcomeTitle}' (${check.templateId}@${check.templateVersion}) for project ${chargebackProjectId}.`,
            trigger: toJson({
              kind: "schedule",
              scheduleKind: recurrence.scheduleKind,
              ...(recurrence.cronExpression ? { cronExpression: recurrence.cronExpression } : {}),
              ...(intervalSec ? { intervalSeconds: intervalSec } : {}),
            }),
            provenance: "enterprise_template",
            scheduleText,
            scheduleKind: recurrence.scheduleKind,
            cronExpression: recurrence.scheduleKind === "cron" ? recurrence.cronExpression ?? null : null,
            intervalSeconds: intervalSec,
            timezoneMode: "explicit",
            timezone: recurrence.timezone,
            enabled: true,
            nextRunAt,
            inferenceProvider: null,
            inferenceModel: null,
            inferenceReasoning: null,
          },
        });

        await tx.routineRevision.create({
          data: {
            routineId,
            revision: 1,
            name: `${outcomeTitle} (Recurring)`,
            prompt: `Run enterprise workflow template '${outcomeTitle}' (${check.templateId}@${check.templateVersion}) for project ${chargebackProjectId}.`,
            scheduleText,
            scheduleKind: recurrence.scheduleKind,
            cronExpression: recurrence.scheduleKind === "cron" ? recurrence.cronExpression ?? null : null,
            intervalSeconds: intervalSec,
            timezoneMode: "explicit",
            timezone: recurrence.timezone,
            enabled: true,
            source: "enterprise_template",
            callId: `tpl-inst:${clientRequestId}`,
          },
        });

        routineProvenanceRow = await tx.templateProvenance.create({
          data: {
            entityType: "routine",
            entityId: routineId,
            spaceId: enterpriseId,
            templateId: check.templateId,
            templateVersion: check.templateVersion,
            policyVersion: check.policyVersion || "1",
            policyStatus: "active",
            reauthSummary: toJson({
              ...reauthSummary,
              linkedOutcomeId: outcomeId,
            }),
            lastCheckedAt: now,
          },
        });
      }

      await appendEvent(tx, "enterprise.template.outcome_instantiated", outcomeId, {
        actorUserId: actor.userId,
        outcomeId,
        contractRevisionId: revisionId,
        routineId,
        templateId: check.templateId,
        templateVersion: check.templateVersion,
        policyVersion: check.policyVersion || "1",
        chargebackProjectId,
        environmentId,
        ignoredFields,
      });

      return {
        outcomeId,
        contractRevisionId: revisionId,
        outcomeProvenance,
        routineId,
        routineProvenanceRow,
      };
    });

    // Trigger fresh cross-employee delegations for every collaborative slot (never controlling colleague's Bot).
    const pendingDelegations: PendingTemplateDelegationView[] = [];
    const collabActor: EnterpriseCollabActor = {
      userId: actor.userId,
      role: actor.role ?? null,
      bearerToken: actor.bearerToken ?? null,
    };
    for (const slot of template.roleSlots) {
      const assignment = assignmentBySlot.get(slot.slotKey);
      const isCrossEmployee =
        slot.collaborationMode === "cross_employee_delegation" ||
        assignment?.assigneeType === "colleague_delegation";
      if (!isCrossEmployee || !assignment?.userId?.trim()) continue;

      const slotTasks = template.taskTemplates.filter((task) => task.roleSlotKey === slot.slotKey);
      const purpose =
        slotTasks.map((task) => task.title).join("; ") || `${outcomeTitle} - ${slot.roleName}`;
      const expectedDeliverable =
        slotTasks.map((task) => task.instructions).join("\n") ||
        template.goalTemplate.deliverables.join("; ");

      if (this.deps.delegations) {
        const delegated: DelegationView = await this.deps.delegations.createDelegation(
          {
            idempotencyKey: `tpl-del:${hashRequest({
              clientRequestId,
              outcomeId: created.outcomeId,
              slotKey: slot.slotKey,
              assigneeUserId: assignment.userId.trim(),
            }).slice(0, 48)}`,
            outcomeId: created.outcomeId,
            assigneeUserId: assignment.userId.trim(),
            costCenterOrProject: chargebackProjectId,
            purpose,
            scope: {
              projectId: chargebackProjectId,
              allowedResources: [
                `project:${chargebackProjectId}`,
                `slot:${slot.slotKey}`,
                ...approvedPlugins.map((pluginId) => `plugin:${pluginId}`),
              ],
              dataClassification: "internal",
              allowForwarding: false,
            },
            expectedDeliverable,
            acceptanceCriteria: template.criteriaTemplates.map((criterion) => ({
              statement: criterion.statement,
              required: criterion.required,
              verificationMethod: criterion.verificationMethod,
            })),
            dueAt: dueAt.toISOString(),
            riskLevel: "medium",
            handoverManifestConfirmed: true,
          },
          collabActor
        );
        pendingDelegations.push({
          slotKey: slot.slotKey,
          roleName: slot.roleName,
          assigneeUserId: assignment.userId.trim(),
          delegationId: delegated.id,
          hubDelegationId: delegated.hubDelegationId,
          status: delegated.status,
        });
      } else {
        pendingDelegations.push({
          slotKey: slot.slotKey,
          roleName: slot.roleName,
          assigneeUserId: assignment.userId.trim(),
          delegationId: null,
          hubDelegationId: null,
          status: "pending_acceptance",
        });
      }
    }

    // Response strictly excludes model names, providers, prices, or budgets.
    const result: InstantiateWorkflowOutcomeResult = {
      outcomeId: created.outcomeId,
      contractRevisionId: created.contractRevisionId,
      approvalStatus: "pending_reapproval",
      chargebackProjectId,
      environmentId,
      provenance: toProvenanceView(created.outcomeProvenance),
      routineId: created.routineId,
      routineProvenance: created.routineProvenanceRow
        ? toProvenanceView(created.routineProvenanceRow)
        : null,
      pendingDelegations,
      ignoredFields,
    };

    await this.deps.prisma.idempotencyRecord.upsert({
      where: { scope_key: { scope, key: clientRequestId } },
      create: {
        scope,
        key: clientRequestId,
        requestHash,
        status: "completed",
        response: toJson(result),
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1_000),
      },
      update: {},
    });

    return result;
  }
}

export interface EnterpriseTemplateServices {
  readonly templates: EnterpriseTemplateService;
  readonly policyGuard: PolicyAndScheduleGuard;
  readonly skills: EnterpriseSkillService;
}

/**
 * Wiring factory for mounting Spec 017.7 & 017.7.1 into `app-service.ts`, `main.ts`, and `worker.ts`.
 */
export function createEnterpriseTemplateServices(
  deps: EnterpriseTemplateServiceDeps
): EnterpriseTemplateServices {
  const resolveEnv = deps.resolveEnv ?? (() => process.env);
  const resolveHubClient =
    deps.resolveHubClient ??
    (() =>
      deps.hubClient !== undefined
        ? deps.hubClient
        : createEnterpriseHubTemplateClient({ env: resolveEnv }));

  const skills = new EnterpriseSkillService({
    prisma: deps.prisma,
    agentData: deps.agentData,
    resolveHubClient,
    resolveEnv,
  });
  const policyGuard = new PolicyAndScheduleGuard(
    deps.prisma,
    resolveHubClient,
    resolveEnv,
    async (params) => {
      await skills.suspendAssetsByPolicy(params);
    }
  );
  const templates = new EnterpriseTemplateService({
    ...deps,
    resolveEnv,
    resolveHubClient,
  });

  return { templates, policyGuard, skills };
}
