import type {
  EnterpriseBotTemplateV1,
  OutcomeWorkflowTemplateV1,
  RoleSlotSpec,
  TemplateCapabilityHint,
  TemplateEntityType,
  TemplatePolicyDirective,
  TemplatePolicyStatus,
  TemplateSanitizationReport,
  WorkflowReauthInput,
} from "@outcomego/contracts/workflow-template";
import { OutcomeGoClientError, type createJsonTransport } from "./http";

type Transport = ReturnType<typeof createJsonTransport>;

export type EnterpriseTemplateSourceType = "bot" | "outcome";
export type EnterpriseTemplateKind = "enterprise_bot" | "outcome_workflow";
export type EnterpriseTemplateCatalogStatus = "published" | "revoked" | "deprecated";

export interface EnterpriseTemplateExportPreviewInput {
  sourceType: EnterpriseTemplateSourceType;
  sourceId: string;
}

export interface EnterpriseTemplateExportPreviewResult {
  sourceType?: EnterpriseTemplateSourceType;
  sourceId?: string;
  draft: EnterpriseBotTemplateV1 | OutcomeWorkflowTemplateV1 | null;
  sanitizationReport: TemplateSanitizationReport;
  canSubmit: boolean;
}

export interface EnterpriseKnowledgeFileRef {
  fileId: string;
  originalFilename: string;
  normalizedFilename: string;
  normalizedFormat: "md" | "csv" | "json" | "yaml";
  conversionMethod: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  downloadPath: string;
}

export interface EnterpriseTemplatePermissionsView {
  canSubmitTemplate: boolean;
  isEnterpriseAdmin: boolean;
  inSubmitterAllowlist: boolean;
  memberStatus: string;
  memberType: string;
  reason: string;
}

export interface EnterpriseAssetCatalogItem {
  assetId: string;
  assetKey: string;
  kind: "knowledge" | "skill" | "mcp" | "plugin";
  name: string;
  description: string;
  version: string;
  approvalState: "APPROVED" | "SUSPENDED" | "DEPRECATED";
  riskLevel: "low" | "medium" | "high";
  audienceScopeType: string;
  usageGuidelines: string;
  handoverRetainable: boolean;
  hasSkillBody?: boolean;
  skillBody?: string | null;
  knowledgeFiles?: EnterpriseKnowledgeFileRef[];
}

export interface EnterpriseMySubmissionItem {
  templateId: string;
  templateType: "role_bot" | "outcome_workflow";
  slug: string;
  name: string;
  description: string;
  versionId: string;
  version: number;
  state: "DRAFT" | "IN_REVIEW" | "PUBLISHED" | "REJECTED" | "REVOKED";
  changeSummary: string;
  upgradeImpact: string;
  audienceScopeType: string;
  sanitizationPassed: boolean;
  reviewComment: string | null;
  revokedReason: string | null;
  submittedAt: string;
  reviewedAt: string | null;
  publishedAt: string | null;
  knowledgeFileIds: string[];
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

export interface SubmitEnterpriseTemplateInput {
  clientRequestId: string;
  sourceType: EnterpriseTemplateSourceType;
  sourceId?: string | null;
  confirmedDraft: EnterpriseBotTemplateV1 | OutcomeWorkflowTemplateV1 | Record<string, unknown>;
  audienceHint?: string | Record<string, unknown> | null;
  confirmedBlockerResolutions?: string[];
}

export interface SubmitEnterpriseTemplateResult {
  submissionId: string;
  status: "pending_review" | "approved" | "rejected";
  digest: string;
}

export interface EnterpriseTemplateCatalogItem {
  templateId: string;
  templateKind: EnterpriseTemplateKind;
  title: string;
  summary: string;
  latestVersion: string;
  policyVersion?: string | null;
  status: EnterpriseTemplateCatalogStatus;
  audienceLabel?: string | null;
  capabilityHints: TemplateCapabilityHint[];
  roleSlots?: RoleSlotSpec[];
  requiredPlugins?: Array<{ pluginId: string; assetKey?: string; kind?: string; scopeHint?: string }>;
  knowledgeRefs?: Array<{ assetKey: string; minVersion?: string; required?: boolean }>;
  knowledgeFiles?: EnterpriseKnowledgeFileRef[];
  professionalCapabilityLayer?: Record<string, unknown>;
  mandatoryPolicies?: TemplatePolicyDirective[];
  hasNewerVersion?: boolean;
  revokedReason?: string | null;
  updatedAt: string;
}

export interface EnterpriseTemplateCatalogResponse {
  templates: EnterpriseTemplateCatalogItem[];
  items: EnterpriseTemplateCatalogItem[];
  latestMandatoryPolicyVersion?: string | null;
  policyState?: string;
}

export interface ReauthorizeTemplateProvenanceInput {
  policyVersion?: string | null;
  chargebackProjectId?: string | null;
  environmentId?: string | null;
  approvedPlugins?: string[];
  approvalConfirmed: boolean;
}

export interface PullTemplateDirectivesResult {
  appliedCount: number;
  pausedCount?: number;
  latestDirectiveId?: string | null;
}

export interface EnterpriseTemplateCatalogQuery {
  kind?: EnterpriseTemplateKind;
  query?: string | null;
  audience?: string | null;
}

export interface EnterpriseTemplateProvenanceView {
  entityType: TemplateEntityType;
  entityId: string;
  templateId: string;
  templateVersion: string;
  policyVersion: string;
  policyStatus: TemplatePolicyStatus;
}

export interface ImportEnterpriseBotTemplateInput {
  clientRequestId: string;
  templateVersion: string;
  botNameOverride?: string | null;
}

export interface ImportEnterpriseBotTemplateResult {
  botId: string;
  provenance: EnterpriseTemplateProvenanceView;
  ignoredFields: string[];
}

export interface InstantiateEnterpriseOutcomeInput {
  clientRequestId: string;
  templateVersion: string;
  reauthorization: WorkflowReauthInput;
}

export interface InstantiateEnterpriseOutcomeResult {
  outcomeId: string;
  contractRevisionId: string;
  provenance: EnterpriseTemplateProvenanceView;
  pendingDelegations: Array<{
    slotKey: string;
    assigneeUserId: string;
    delegationId: string;
  }>;
  ignoredFields?: string[];
}

export interface EnterpriseTemplateVersionStatusView {
  templateId: string;
  currentVersion?: string | null;
  latestVersion: string;
  status: EnterpriseTemplateCatalogStatus;
  hasUpdateAvailable: boolean;
  revoked: boolean;
  revokedReason?: string | null;
  policyStatus: TemplatePolicyStatus;
  mandatoryPolicies: TemplatePolicyDirective[];
  checkedAt: string;
}

export interface EnterpriseTemplatePoliciesQuery {
  entityType?: TemplateEntityType;
  entityId?: string;
  templateId?: string;
  policyStatus?: TemplatePolicyStatus;
}

export interface EnterpriseTemplatePoliciesResponse {
  policyVersion: string;
  directives: TemplatePolicyDirective[];
  affectedEntities: Array<{
    entityType: TemplateEntityType;
    entityId: string;
    templateId: string;
    policyStatus: TemplatePolicyStatus;
    reason?: string | null;
  }>;
}

export interface WorkflowReauthValidationResult {
  valid: boolean;
  missingFields: string[];
}

const DISALLOWED_TEMPLATE_UI_KEYS = new Set([
  "inferenceprovider",
  "inferencemodel",
  "inferencereasoning",
  "model",
  "modelid",
  "modelname",
  "provider",
  "providerid",
  "providername",
  "price",
  "unitprice",
  "cost",
  "estimatedcost",
  "budget",
  "budgetamount",
  "currency",
  "apikey",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const requireNonEmptyId = (value: string, label: string): string => {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new OutcomeGoClientError(`${label} is required`, "invalid_request");
  }
  return trimmed;
};

/**
 * Checks recursively whether an enterprise template UI payload leaks model/provider/cost/budget keys.
 */
export const findDisallowedEnterpriseTemplateFields = (
  value: unknown,
  prefix = ""
): string[] => {
  if (!value || typeof value !== "object") return [];
  if (Array.isArray(value)) {
    return value.flatMap((item, index) =>
      findDisallowedEnterpriseTemplateFields(item, `${prefix}[${index}]`)
    );
  }
  const found: string[] = [];
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (DISALLOWED_TEMPLATE_UI_KEYS.has(key.toLowerCase())) {
      found.push(path);
      continue;
    }
    if (nested && typeof nested === "object") {
      found.push(...findDisallowedEnterpriseTemplateFields(nested, path));
    }
  }
  return found;
};

/**
 * Strips any leaked model/provider/price/budget fields from a catalog item before rendering.
 */
export const sanitizeEnterpriseTemplateCatalogItem = (
  raw: unknown
): EnterpriseTemplateCatalogItem => {
  const record = isRecord(raw) ? raw : {};
  const templateKind: EnterpriseTemplateKind =
    record.templateKind === "outcome_workflow" ? "outcome_workflow" : "enterprise_bot";
  const status: EnterpriseTemplateCatalogStatus =
    record.status === "revoked" || record.status === "deprecated" ? record.status : "published";
  const capabilityHints = Array.isArray(record.capabilityHints)
    ? record.capabilityHints.filter(
        (item): item is TemplateCapabilityHint =>
          item === "reasoning" || item === "image" || item === "voice" || item === "browser"
      )
    : [];
  const roleSlots = Array.isArray(record.roleSlots)
    ? (record.roleSlots as RoleSlotSpec[])
    : undefined;
  const requiredPlugins = Array.isArray(record.requiredPlugins)
    ? (record.requiredPlugins as Array<{ pluginId: string; scopeHint?: string }>)
    : undefined;
  const mandatoryPolicies = Array.isArray(record.mandatoryPolicies)
    ? (record.mandatoryPolicies as TemplatePolicyDirective[])
    : undefined;
  return {
    templateId: typeof record.templateId === "string" ? record.templateId : "",
    templateKind,
    title: typeof record.title === "string" ? record.title : "",
    summary: typeof record.summary === "string" ? record.summary : "",
    latestVersion: typeof record.latestVersion === "string" ? record.latestVersion : "1.0.0",
    policyVersion: typeof record.policyVersion === "string" ? record.policyVersion : null,
    status,
    audienceLabel:
      typeof record.audienceLabel === "string"
        ? record.audienceLabel
        : typeof record.audienceScope === "string"
          ? record.audienceScope
          : null,
    capabilityHints,
    ...(roleSlots ? { roleSlots } : {}),
    ...(requiredPlugins ? { requiredPlugins } : {}),
    ...(Array.isArray(record.knowledgeRefs)
      ? { knowledgeRefs: record.knowledgeRefs as EnterpriseTemplateCatalogItem["knowledgeRefs"] }
      : {}),
    ...(Array.isArray(record.knowledgeFiles)
      ? { knowledgeFiles: record.knowledgeFiles as EnterpriseKnowledgeFileRef[] }
      : {}),
    ...(isRecord(record.professionalCapabilityLayer)
      ? { professionalCapabilityLayer: record.professionalCapabilityLayer }
      : {}),
    ...(mandatoryPolicies ? { mandatoryPolicies } : {}),
    ...(typeof record.hasNewerVersion === "boolean"
      ? { hasNewerVersion: record.hasNewerVersion }
      : {}),
    revokedReason: typeof record.revokedReason === "string" ? record.revokedReason : null,
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : "",
  };
};

/**
 * Validates all mandatory reauthorization fields for instantiating an enterprise Outcome workflow.
 * Does NOT accept or require any model, provider, price, or budget selection.
 */
export const validateWorkflowReauthInput = (
  input: Partial<WorkflowReauthInput>,
  requiredRoleSlots: readonly RoleSlotSpec[] = [],
  requiredPluginIds: readonly string[] = []
): WorkflowReauthValidationResult => {
  const missingFields: string[] = [];
  if (!input.ownerId?.trim()) missingFields.push("ownerId");
  if (!input.environmentId?.trim()) missingFields.push("environmentId");
  if (!input.chargebackProjectId?.trim()) missingFields.push("chargebackProjectId");
  if (input.approvalConfirmed !== true) missingFields.push("approvalConfirmed");

  const assignments = input.roleAssignments ?? [];
  if (requiredRoleSlots.length > 0) {
    const bySlot = new Map(assignments.map((item) => [item.slotKey, item]));
    for (const slot of requiredRoleSlots) {
      const assigned = bySlot.get(slot.slotKey);
      if (!assigned) {
        missingFields.push(`roleSlot:${slot.slotKey}`);
        continue;
      }
      if (assigned.assigneeType === "self_bot" && !assigned.botId?.trim()) {
        missingFields.push(`roleSlot:${slot.slotKey}:botId`);
      } else if (assigned.assigneeType === "colleague_delegation" && !assigned.userId?.trim()) {
        missingFields.push(`roleSlot:${slot.slotKey}:userId`);
      }
    }
  } else if (assignments.length === 0) {
    missingFields.push("roleAssignments");
  }

  if (requiredPluginIds.length > 0) {
    const grantsByPlugin = new Map((input.pluginGrants ?? []).map((grant) => [grant.pluginId, grant]));
    for (const pluginId of requiredPluginIds) {
      const grant = grantsByPlugin.get(pluginId);
      if (!grant || grant.approved !== true) {
        missingFields.push(`pluginGrant:${pluginId}`);
      }
    }
  }

  return {
    valid: missingFields.length === 0,
    missingFields,
  };
};

/**
 * Client for Spec 017.7 enterprise role & Outcome workflow templates (`/api/enterprise/templates/*`).
 * Callers must only invoke this client when `spaceKind === "enterprise"`.
 */
export const createEnterpriseTemplateClient = (transport: Transport) => ({
  previewExport: (
    input: EnterpriseTemplateExportPreviewInput,
    signal?: AbortSignal
  ): Promise<EnterpriseTemplateExportPreviewResult> => {
    const sourceId = requireNonEmptyId(input.sourceId, "sourceId");
    return transport.request<EnterpriseTemplateExportPreviewResult>(
      "/api/enterprise/templates/export-preview",
      {
        method: "POST",
        signal,
        body: JSON.stringify({ sourceType: input.sourceType, sourceId }),
      }
    );
  },

  submitForReview: (
    input: SubmitEnterpriseTemplateInput,
    signal?: AbortSignal
  ): Promise<SubmitEnterpriseTemplateResult> => {
    const sourceId = input.sourceId?.trim() || undefined;
    const clientRequestId = requireNonEmptyId(input.clientRequestId, "clientRequestId");
    const leakedFields = findDisallowedEnterpriseTemplateFields(input.confirmedDraft);
    if (leakedFields.length > 0) {
      throw new OutcomeGoClientError(
        `Enterprise template draft contains disallowed model or cost fields: ${leakedFields.join(", ")}`,
        "invalid_request"
      );
    }
    const normalizedAudienceHint =
      typeof input.audienceHint === "string"
        ? input.audienceHint.trim()
          ? { label: input.audienceHint.trim() }
          : null
        : (input.audienceHint ?? null);
    return transport.request<SubmitEnterpriseTemplateResult>(
      "/api/enterprise/templates/submissions",
      {
        method: "POST",
        signal,
        body: JSON.stringify({
          ...input,
          ...(sourceId ? { sourceId } : {}),
          clientRequestId,
          audienceHint: normalizedAudienceHint,
        }),
      }
    );
  },

  getPermissions: (signal?: AbortSignal): Promise<EnterpriseTemplatePermissionsView> =>
    transport.request<EnterpriseTemplatePermissionsView>("/api/enterprise/templates/permissions", {
      signal,
    }),

  listAssets: (
    query: { kind?: "knowledge" | "skill" | "mcp" | "plugin" } = {},
    signal?: AbortSignal
  ): Promise<{ items: EnterpriseAssetCatalogItem[]; notice?: string; mandatoryPolicyVersion?: number }> => {
    const params = new URLSearchParams();
    if (query.kind) params.set("kind", query.kind);
    const qs = params.toString();
    return transport.request<{
      items: EnterpriseAssetCatalogItem[];
      notice?: string;
      mandatoryPolicyVersion?: number;
    }>(`/api/enterprise/templates/assets${qs ? `?${qs}` : ""}`, { signal });
  },

  listMySubmissions: (signal?: AbortSignal): Promise<{ items: EnterpriseMySubmissionItem[] }> =>
    transport.request<{ items: EnterpriseMySubmissionItem[] }>(
      "/api/enterprise/templates/submissions/mine",
      { signal }
    ),

  uploadKnowledgeFile: (
    file: File,
    signal?: AbortSignal
  ): Promise<{ file: EnterpriseKnowledgeFileRef }> => {
    const formData = new FormData();
    formData.append("file", file);
    return transport.request<{ file: EnterpriseKnowledgeFileRef }>(
      "/api/enterprise/templates/knowledge-files",
      {
        method: "POST",
        signal,
        body: formData,
      }
    );
  },

  listEnterpriseSkills: (signal?: AbortSignal): Promise<{
    items: EnterpriseSkillCatalogEntry[];
    suspendedInstallations: EnterpriseSkillInstallationView[];
    mandatoryPolicyVersion: number;
  }> =>
    transport.request<{
      items: EnterpriseSkillCatalogEntry[];
      suspendedInstallations: EnterpriseSkillInstallationView[];
      mandatoryPolicyVersion: number;
    }>("/api/enterprise/skills/catalog", { signal }),

  installEnterpriseSkill: (
    assetId: string,
    input: { scopeType: "workspace" | "bot"; botId?: string | null },
    signal?: AbortSignal
  ): Promise<{ installation: EnterpriseSkillInstallationView }> => {
    const id = requireNonEmptyId(assetId, "assetId");
    return transport.request<{ installation: EnterpriseSkillInstallationView }>(
      `/api/enterprise/skills/${encodeURIComponent(id)}/install`,
      {
        method: "POST",
        signal,
        body: JSON.stringify(input),
      }
    );
  },

  uninstallEnterpriseSkill: (
    assetId: string,
    input: { scopeType?: "workspace" | "bot"; botId?: string | null } = {},
    signal?: AbortSignal
  ): Promise<{ uninstalled: boolean; removedCount: number }> => {
    const id = requireNonEmptyId(assetId, "assetId");
    const params = new URLSearchParams();
    if (input.scopeType) params.set("scopeType", input.scopeType);
    if (input.botId) params.set("botId", input.botId);
    const qs = params.toString();
    return transport.request<{ uninstalled: boolean; removedCount: number }>(
      `/api/enterprise/skills/${encodeURIComponent(id)}/install${qs ? `?${qs}` : ""}`,
      {
        method: "DELETE",
        signal,
      }
    );
  },

  syncEnterpriseSkillPolicy: (signal?: AbortSignal): Promise<PullTemplateDirectivesResult> =>
    transport.request<PullTemplateDirectivesResult>("/api/enterprise/skills/sync-policy", {
      method: "POST",
      signal,
      body: JSON.stringify({}),
    }),

  listCatalog: async (
    query: EnterpriseTemplateCatalogQuery = {},
    signal?: AbortSignal
  ): Promise<EnterpriseTemplateCatalogResponse> => {
    const params = new URLSearchParams();
    if (query.kind) params.set("templateKind", query.kind);
    if (query.query?.trim()) params.set("q", query.query.trim());
    if (query.audience?.trim()) params.set("audience", query.audience.trim());
    const qs = params.toString();
    const raw = await transport.request<unknown>(
      `/api/enterprise/templates/catalog${qs ? `?${qs}` : ""}`,
      { signal }
    );
    const record = isRecord(raw) ? raw : {};
    const rawItems = Array.isArray(record.items)
      ? record.items
      : Array.isArray(record.templates)
        ? record.templates
        : [];
    const templates = rawItems
      .map(sanitizeEnterpriseTemplateCatalogItem)
      .filter((item) => item.templateId.length > 0);
    return {
      templates,
      items: templates,
      latestMandatoryPolicyVersion:
        typeof record.latestMandatoryPolicyVersion === "string"
          ? record.latestMandatoryPolicyVersion
          : null,
      ...(typeof record.policyState === "string" ? { policyState: record.policyState } : {}),
    };
  },

  getTemplateDetail: async (
    templateId: string,
    options: { version?: string } = {},
    signal?: AbortSignal
  ): Promise<{
    item: EnterpriseTemplateCatalogItem;
    payload: EnterpriseBotTemplateV1 | OutcomeWorkflowTemplateV1;
  }> => {
    const id = requireNonEmptyId(templateId, "templateId");
    const params = new URLSearchParams();
    if (options.version?.trim()) params.set("version", options.version.trim());
    const qs = params.toString();
    const raw = await transport.request<{
      item: unknown;
      payload: EnterpriseBotTemplateV1 | OutcomeWorkflowTemplateV1;
    }>(`/api/enterprise/templates/${encodeURIComponent(id)}${qs ? `?${qs}` : ""}`, { signal });
    return {
      item: sanitizeEnterpriseTemplateCatalogItem(raw.item),
      payload: raw.payload,
    };
  },

  importBotTemplate: (
    templateId: string,
    input: ImportEnterpriseBotTemplateInput,
    signal?: AbortSignal
  ): Promise<ImportEnterpriseBotTemplateResult> => {
    const id = requireNonEmptyId(templateId, "templateId");
    const clientRequestId = requireNonEmptyId(input.clientRequestId, "clientRequestId");
    const templateVersion = requireNonEmptyId(input.templateVersion, "templateVersion");
    return transport.request<ImportEnterpriseBotTemplateResult>(
      `/api/enterprise/templates/${encodeURIComponent(id)}/import-bot`,
      {
        method: "POST",
        signal,
        body: JSON.stringify({
          clientRequestId,
          templateVersion,
          ...(input.botNameOverride?.trim() ? { botNameOverride: input.botNameOverride.trim() } : {}),
        }),
      }
    );
  },

  instantiateOutcomeTemplate: (
    templateId: string,
    input: InstantiateEnterpriseOutcomeInput,
    signal?: AbortSignal
  ): Promise<InstantiateEnterpriseOutcomeResult> => {
    const id = requireNonEmptyId(templateId, "templateId");
    const clientRequestId = requireNonEmptyId(input.clientRequestId, "clientRequestId");
    const templateVersion = requireNonEmptyId(input.templateVersion, "templateVersion");
    const validation = validateWorkflowReauthInput(input.reauthorization);
    if (!validation.valid) {
      throw new OutcomeGoClientError(
        `Missing required workflow reauthorization fields: ${validation.missingFields.join(", ")}`,
        "reauthorization_incomplete",
        422
      );
    }
    return transport.request<InstantiateEnterpriseOutcomeResult>(
      `/api/enterprise/templates/${encodeURIComponent(id)}/instantiate-outcome`,
      {
        method: "POST",
        signal,
        body: JSON.stringify({
          clientRequestId,
          templateVersion,
          reauthorization: input.reauthorization,
        }),
      }
    );
  },

  listProvenance: (
    query: EnterpriseTemplatePoliciesQuery = {},
    signal?: AbortSignal
  ): Promise<{ items: EnterpriseTemplateProvenanceView[] }> => {
    const params = new URLSearchParams();
    if (query.entityType) params.set("entityType", query.entityType);
    if (query.entityId?.trim()) params.set("entityId", query.entityId.trim());
    if (query.templateId?.trim()) params.set("templateId", query.templateId.trim());
    if (query.policyStatus) params.set("policyStatus", query.policyStatus);
    const qs = params.toString();
    return transport.request<{ items: EnterpriseTemplateProvenanceView[] }>(
      `/api/enterprise/templates/provenance${qs ? `?${qs}` : ""}`,
      { signal }
    );
  },

  getProvenanceStatus: (
    entityType: TemplateEntityType,
    entityId: string,
    signal?: AbortSignal
  ): Promise<{ provenance: EnterpriseTemplateProvenanceView | null }> => {
    const id = requireNonEmptyId(entityId, "entityId");
    return transport.request<{ provenance: EnterpriseTemplateProvenanceView | null }>(
      `/api/enterprise/templates/provenance/${encodeURIComponent(entityType)}/${encodeURIComponent(id)}`,
      { signal }
    );
  },

  reauthorizeProvenance: (
    entityType: TemplateEntityType,
    entityId: string,
    input: ReauthorizeTemplateProvenanceInput,
    signal?: AbortSignal
  ): Promise<{ provenance: EnterpriseTemplateProvenanceView }> => {
    const id = requireNonEmptyId(entityId, "entityId");
    return transport.request<{ provenance: EnterpriseTemplateProvenanceView }>(
      `/api/enterprise/templates/provenance/${encodeURIComponent(entityType)}/${encodeURIComponent(id)}/reauthorize`,
      {
        method: "POST",
        signal,
        body: JSON.stringify(input),
      }
    );
  },

  pullDirectives: (
    options: { afterDirectiveId?: string | null } = {},
    signal?: AbortSignal
  ): Promise<PullTemplateDirectivesResult> =>
    transport.request<PullTemplateDirectivesResult>("/api/enterprise/templates/directives/pull", {
      method: "POST",
      signal,
      body: JSON.stringify(
        options.afterDirectiveId?.trim() ? { afterDirectiveId: options.afterDirectiveId.trim() } : {}
      ),
    }),

  listPolicyDirectives: async (
    query: EnterpriseTemplatePoliciesQuery = {},
    signal?: AbortSignal
  ): Promise<EnterpriseTemplatePoliciesResponse> => {
    const params = new URLSearchParams();
    if (query.entityType) params.set("entityType", query.entityType);
    if (query.entityId?.trim()) params.set("entityId", query.entityId.trim());
    if (query.templateId?.trim()) params.set("templateId", query.templateId.trim());
    if (query.policyStatus) params.set("policyStatus", query.policyStatus);
    const qs = params.toString();
    const raw = await transport.request<unknown>(
      `/api/enterprise/templates/provenance${qs ? `?${qs}` : ""}`,
      { signal }
    );
    const record = isRecord(raw) ? raw : {};
    if (Array.isArray(record.affectedEntities)) {
      return raw as EnterpriseTemplatePoliciesResponse;
    }
    const items = Array.isArray(record.items)
      ? (record.items as EnterpriseTemplateProvenanceView[])
      : [];
    return {
      policyVersion: items[0]?.policyVersion ?? "1",
      directives: [],
      affectedEntities: items.map((item) => ({
        entityType: item.entityType,
        entityId: item.entityId,
        templateId: item.templateId,
        policyStatus: item.policyStatus,
      })),
    };
  },

  getVersionStatus: (
    templateId: string,
    options: { currentVersion?: string } = {},
    signal?: AbortSignal
  ): Promise<EnterpriseTemplateVersionStatusView> => {
    const id = requireNonEmptyId(templateId, "templateId");
    const params = new URLSearchParams();
    if (options.currentVersion?.trim()) params.set("currentVersion", options.currentVersion.trim());
    const qs = params.toString();
    return transport.request<EnterpriseTemplateVersionStatusView>(
      `/api/enterprise/templates/${encodeURIComponent(id)}/status${qs ? `?${qs}` : ""}`,
      { signal }
    );
  },
});

export type EnterpriseTemplateClient = ReturnType<typeof createEnterpriseTemplateClient>;
