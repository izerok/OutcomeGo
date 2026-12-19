import {
  ApiError,
  type RoleSlotSpec,
  type TemplateEntityType,
  type TemplatePolicyDirective,
  type TemplatePolicyStatus,
  type TemplatePreflightResult,
} from "@outcomego/contracts";
import type { PrismaClient } from "@outcomego/db";
import { getServerSpaceConfig, type ServerSpaceConfig } from "../space-mode";
import { appendEvent, hashRequest, metadataRecord, toJson } from "./service-utils";

export const KNOWN_MANDATORY_POLICY_TYPES: ReadonlySet<string> = new Set([
  "plugin_disabled",
  "plugin_suspended",
  "asset_suspended",
  "approval_gate_required",
  "external_egress_restricted",
  "template_force_revoked",
  "reauth_required",
  "compliance_rule_updated",
]);

/**
 * Returns any mandatory policy directives whose `policyType` is unrecognized by this instance.
 * Per Spec 017.7 §4.2, unknown mandatory policies MUST fail closed (never silently ignored).
 */
export const findUnknownMandatoryPolicies = (
  directives?: readonly TemplatePolicyDirective[] | null
): string[] => {
  if (!Array.isArray(directives) || directives.length === 0) return [];
  const unknown: string[] = [];
  for (const directive of directives) {
    if (!directive || typeof directive !== "object") continue;
    if (directive.enforcement !== "mandatory") continue;
    const type = typeof directive.policyType === "string" ? directive.policyType.trim() : "";
    if (!type || !KNOWN_MANDATORY_POLICY_TYPES.has(type)) {
      unknown.push(type || "unknown_policy");
    }
  }
  return [...new Set(unknown)];
};

/**
 * Compares numeric or dotted version strings (e.g. `"2"` vs `"10"`, `"1.2.0"` vs `"1.10.0"`).
 * Returns `< 0` if `a < b`, `0` if equal, `> 0` if `a > b`.
 */
export const comparePolicyVersions = (a: string, b: string): number => {
  const partsA = a.trim().replace(/^v/i, "").split(".");
  const partsB = b.trim().replace(/^v/i, "").split(".");
  const length = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < length; i++) {
    const rawA = partsA[i] ?? "0";
    const rawB = partsB[i] ?? "0";
    const numA = /^\d+$/.test(rawA) ? Number.parseInt(rawA, 10) : Number.NaN;
    const numB = /^\d+$/.test(rawB) ? Number.parseInt(rawB, 10) : Number.NaN;
    if (!Number.isNaN(numA) && !Number.isNaN(numB)) {
      if (numA !== numB) return numA - numB;
    } else if (rawA !== rawB) {
      return rawA.localeCompare(rawB);
    }
  }
  return 0;
};

export interface HubTemplateAuthContext {
  actorUserId?: string | null;
  actorRole?: string | null;
  bearerToken?: string | null;
}

export interface HubTemplateSubmitPayload {
  clientRequestId: string;
  enterpriseId: string;
  sourceType: "bot" | "outcome";
  templateKind: "enterprise_bot" | "outcome_workflow";
  title: string;
  summary: string;
  draft: Record<string, unknown>;
  digest: string;
  audienceHint?: Record<string, unknown> | null;
  sanitizationSummary: {
    strippedCount: number;
    warningCount: number;
  };
}

export interface HubTemplateSubmitResponse {
  submissionId: string;
  templateId?: string | null;
  status: "pending_review" | "approved" | "rejected";
  digest: string;
  submittedAt?: string;
}

export interface HubKnowledgeFileRef {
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

export interface HubTemplatePermissionsResponse {
  canSubmitTemplate: boolean;
  isEnterpriseAdmin: boolean;
  inSubmitterAllowlist: boolean;
  memberStatus: string;
  memberType: string;
  reason: string;
}

export interface HubEnterpriseAssetItem {
  assetId: string;
  enterpriseId: string;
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
  contentSha256?: string | null;
  knowledgeFiles?: HubKnowledgeFileRef[];
}

export interface HubMySubmissionItem {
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

export interface HubSkillInstallCheckResponse {
  decision: "ALLOW";
  asset: {
    assetId: string;
    assetKey: string;
    name: string;
    description: string;
    version: string;
    riskLevel: "low" | "medium" | "high";
    skillBody: string;
    skillFrontmatter: Record<string, unknown>;
    supportingFiles: Record<string, string>;
    contentSha256: string;
    handoverRetainable: boolean;
  };
  mandatoryPolicyVersion: number;
  independentAuthorizationNotice: string;
}

export interface HubTemplateCatalogItem {
  templateId: string;
  templateKind: "enterprise_bot" | "outcome_workflow";
  title: string;
  summary: string;
  latestVersion: string;
  policyVersion: string;
  status: "published" | "revoked";
  revokedReason?: string | null;
  audienceScope?: string | null;
  requiredPlugins?: Array<{ pluginId: string; assetKey?: string; kind?: string; scopeHint?: string }>;
  knowledgeRefs?: Array<{ assetKey: string; minVersion?: string; required?: boolean }>;
  knowledgeFiles?: HubKnowledgeFileRef[];
  capabilityHints?: string[];
  roleSlots?: RoleSlotSpec[];
  professionalCapabilityLayer?: Record<string, unknown>;
  updatedAt?: string;
}

export interface HubTemplateCatalogResponse {
  items: HubTemplateCatalogItem[];
  latestMandatoryPolicyVersion?: string | null;
  policyState?: string;
}

export interface HubTemplateInstantiationCheckResponse {
  allowed: boolean;
  revoked: boolean;
  revokedReason?: string | null;
  forceBlockRunning?: boolean;
  audienceAllowed: boolean;
  forbiddenReason?: string | null;
  templateId: string;
  templateVersion: string;
  templateKind: "enterprise_bot" | "outcome_workflow";
  latestVersion?: string | null;
  policyVersion: string;
  latestMandatoryPolicyVersion?: string | null;
  payload: Record<string, unknown>;
  knowledgeFiles?: HubKnowledgeFileRef[];
  mandatoryPolicies?: TemplatePolicyDirective[];
}

export interface HubTemplatePreflightRequest {
  enterpriseId: string;
  entityType: TemplateEntityType;
  entityId: string;
  templateId: string;
  templateVersion: string;
  localPolicyVersion: string;
  ownerUserId?: string | null;
  participantUserIds?: string[];
  chargebackProjectId?: string | null;
  requiredPluginIds?: string[];
}

export interface HubTemplatePreflightResponse {
  allowed: boolean;
  ownerAndProjectAuthorized: boolean;
  pluginAndDataGrantsValid: boolean;
  templateNotForceRevoked: boolean;
  policyVersionCurrent: boolean;
  latestMandatoryPolicyVersion?: string | null;
  latestTemplateVersion?: string | null;
  blockingReasons: string[];
  mandatoryPolicies?: TemplatePolicyDirective[];
  unknownMandatoryPolicies?: string[];
  recommendedPolicyStatus?: TemplatePolicyStatus;
  checkedAt?: string;
}

export interface HubTemplateDirectiveEvent {
  directiveId: string;
  enterpriseId?: string;
  eventType:
    | "template.version_published"
    | "template.revoked"
    | "template.mandatory_policy_changed"
    | "asset.suspended"
    | "app_plugin.policy_changed";
  templateId?: string | null;
  templateVersion?: string | null;
  latestVersion?: string | null;
  mandatoryPolicyVersion?: string | null;
  forceBlockRunning?: boolean;
  affectedPluginIds?: string[];
  affectedAssetIds?: string[];
  affectedAssetKeys?: string[];
  mandatoryPolicies?: TemplatePolicyDirective[];
  reason?: string | null;
  publishedAt?: string | null;
}

export interface HubTemplateCatalogDetailResponse {
  templateId: string;
  templateKind: "enterprise_bot" | "outcome_workflow";
  slug: string;
  title: string;
  summary: string;
  version: string;
  latestPublishedVersion: string | null;
  policyVersion: string;
  latestMandatoryPolicyVersion: string;
  instructions: string;
  roleTitle: string;
  responsibilities: string[];
  operatingRules: string[];
  skills: Array<{
    slug?: string;
    name: string;
    description: string;
    body: string;
    supportingFiles?: Record<string, string>;
  }>;
  skillRefs: Array<{
    assetId?: string;
    assetKey: string;
    required?: boolean;
  }>;
  requiredPlugins: Array<{
    assetKey: string;
    pluginId: string;
    kind?: string;
    required?: boolean;
    liveApprovalState?: string;
  }>;
  knowledgeRefs: Array<{
    assetId?: string;
    assetKey: string;
    required?: boolean;
    liveApprovalState?: string;
  }>;
  knowledgeFiles: HubKnowledgeFileRef[];
  workflowNodes: Array<Record<string, unknown>>;
  acceptanceCriteria: string[];
  approvalGates: Array<Record<string, unknown>>;
  capabilityHints: string[];
  suspendedAssetKeys: string[];
  publishedAt?: string | null;
  updatedAt?: string | null;
}

export interface HubTemplateDirectivesResponse {
  directives: HubTemplateDirectiveEvent[];
  latestMandatoryPolicyVersion?: string | null;
  cursor?: string | null;
}

/**
 * Public HTTP/JSON contract gateway for Hub 006 (`/api/v1/templates/*`).
 * Always `null` in personal mode so standalone servers make zero Hub calls.
 */
export interface EnterpriseHubTemplateGateway {
  submitForReview(
    payload: HubTemplateSubmitPayload,
    auth: HubTemplateAuthContext
  ): Promise<HubTemplateSubmitResponse>;
  listCatalog(
    query: { templateKind?: "enterprise_bot" | "outcome_workflow" | null; query?: string | null },
    auth: HubTemplateAuthContext
  ): Promise<HubTemplateCatalogResponse>;
  getCatalogTemplateDetail?(
    input: { templateId: string; templateVersion?: string | null },
    auth: HubTemplateAuthContext
  ): Promise<HubTemplateCatalogDetailResponse>;
  instantiationCheck(
    input: { templateId: string; templateVersion?: string | null },
    auth: HubTemplateAuthContext
  ): Promise<HubTemplateInstantiationCheckResponse>;
  preflightCheck(
    input: HubTemplatePreflightRequest,
    auth?: HubTemplateAuthContext
  ): Promise<HubTemplatePreflightResponse>;
  pullDirectives(
    input: { enterpriseId: string; afterDirectiveId?: string | null; sincePolicyVersion?: number },
    auth?: HubTemplateAuthContext
  ): Promise<HubTemplateDirectivesResponse>;
  getPermissions?(auth: HubTemplateAuthContext): Promise<HubTemplatePermissionsResponse>;
  listAssets?(
    query: { kind?: "knowledge" | "skill" | "mcp" | "plugin" | null },
    auth: HubTemplateAuthContext
  ): Promise<{ items: HubEnterpriseAssetItem[]; notice?: string; mandatoryPolicyVersion?: number }>;
  listMySubmissions?(auth: HubTemplateAuthContext): Promise<{ items: HubMySubmissionItem[] }>;
  uploadKnowledgeFile?(
    params: { filename: string; mimeType: string; buffer: Buffer; assetId?: string },
    auth: HubTemplateAuthContext
  ): Promise<{ file: HubKnowledgeFileRef }>;
  downloadKnowledgeFile?(
    fileId: string,
    auth: HubTemplateAuthContext
  ): Promise<{
    buffer: Buffer;
    contentType: string;
    contentDisposition: string | null;
    sha256: string | null;
  }>;
  checkSkillInstall?(
    assetId: string,
    input: { targetBotId?: string; localPolicyVersion?: number },
    auth: HubTemplateAuthContext
  ): Promise<HubSkillInstallCheckResponse>;
}

export interface EnterpriseHubTemplateClientOptions {
  env?: () => NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const asUuidOrNull = (value: string | null | undefined): string | null =>
  value && UUID_PATTERN.test(value) ? value : null;

const parseHubErrorEnvelope = async (
  response: Response
): Promise<{ code: string; message: string; details?: Record<string, unknown> }> => {
  const text = await response.text().catch(() => "");
  if (text) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const errObj =
        parsed.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)
          ? (parsed.error as Record<string, unknown>)
          : parsed;
      const code =
        typeof errObj.code === "string" && errObj.code.trim()
          ? errObj.code.trim().toLowerCase()
          : `hub_http_${response.status}`;
      const message =
        typeof errObj.message === "string" && errObj.message.trim()
          ? errObj.message.trim()
          : `Hub template API failed with status ${response.status}`;
      const details =
        errObj.details && typeof errObj.details === "object" && !Array.isArray(errObj.details)
          ? (errObj.details as Record<string, unknown>)
          : undefined;
      return { code, message, details };
    } catch {
      /* Fallback to raw text. */
    }
  }
  return {
    code: `hub_http_${response.status}`,
    message: text || `Hub template API failed with status ${response.status}`,
  };
};

/**
 * Creates a fail-closed HTTP client for Hub 006 `/api/v1/templates/*`.
 * Returns `null` in personal mode so personal deployments make zero outbound Hub requests.
 */
export function createEnterpriseHubTemplateClient(
  options: EnterpriseHubTemplateClientOptions = {}
): EnterpriseHubTemplateGateway | null {
  const resolveEnv = options.env ?? (() => process.env);
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const initialSpace = getServerSpaceConfig(resolveEnv());
  if (initialSpace.spaceKind !== "enterprise") {
    return null;
  }

  const buildHubHeaders = (auth: HubTemplateAuthContext | undefined): { space: ServerSpaceConfig; headers: Record<string, string> } => {
    const space: ServerSpaceConfig = getServerSpaceConfig(resolveEnv());
    if (space.spaceKind !== "enterprise") {
      throw new ApiError(
        403,
        "enterprise_templates_disabled",
        "Enterprise template gateway is disabled in personal space"
      );
    }
    if (!space.hubUrl || !space.enterpriseId) {
      throw new ApiError(
        503,
        "hub_unreachable",
        "Enterprise Hub URL or enterpriseId is not configured"
      );
    }

    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const rawUser = auth?.actorUserId?.trim() || null;
    const resolvedMemberId =
      rawUser && uuidPattern.test(rawUser)
        ? rawUser
        : space.enterpriseOwnerUserId ?? rawUser;
    const headers: Record<string, string> = {
      accept: "application/json",
      "x-outcomego-enterprise-id": space.enterpriseId,
    };
    if (space.instanceId) headers["x-outcomego-instance-id"] = space.instanceId;
    if (rawUser) headers["x-outcomego-actor-user-id"] = rawUser;
    if (resolvedMemberId) headers["x-outcomego-member-id"] = resolvedMemberId;
    if (auth?.actorRole) headers["x-outcomego-actor-role"] = auth.actorRole;
    const userBearer = auth?.bearerToken?.trim() || null;
    const internalToken = space.hubInstanceToken?.trim() || null;
    const token = userBearer || internalToken;
    if (token) headers.authorization = `Bearer ${token}`;
    if (internalToken) headers["x-hub-internal-token"] = internalToken;
    return { space, headers };
  };

  const requestHub = async <T>(
    method: "GET" | "POST",
    path: string,
    auth: HubTemplateAuthContext | undefined,
    body?: unknown
  ): Promise<T> => {
    const { space, headers } = buildHubHeaders(auth);
    if (body !== undefined) headers["content-type"] = "application/json";

    const url = `${space.hubUrl}${path}`;
    let response: Response;
    try {
      response = await fetchImpl(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new ApiError(
        503,
        "hub_unreachable",
        error instanceof Error ? `Enterprise Hub unreachable: ${error.message}` : "Enterprise Hub unreachable",
        { hubPath: path }
      );
    }

    if (!response.ok) {
      const parsed = await parseHubErrorEnvelope(response);
      if (response.status >= 500) {
        throw new ApiError(503, "hub_unreachable", parsed.message, {
          hubStatus: response.status,
          hubErrorCode: parsed.code,
          ...(parsed.details ?? {}),
        });
      }
      throw new ApiError(response.status, parsed.code, parsed.message, parsed.details);
    }

    return (await response.json()) as T;
  };

  return {
    submitForReview: async (payload, auth) => {
      const draftObj = metadataRecord(payload.draft);
      const profileObj = metadataRecord(draftObj.profile);
      const rawPlugins = Array.isArray(draftObj.requiredPlugins)
        ? draftObj.requiredPlugins
        : Array.isArray(draftObj.plugins)
          ? draftObj.plugins
          : [];
      const requiredPlugins = rawPlugins
        .map((item) => {
          if (typeof item === "string" && item.trim()) {
            return { assetKey: item.trim(), kind: "plugin", required: true };
          }
          const rec = metadataRecord(item);
          const key =
            (typeof rec.assetKey === "string" && rec.assetKey.trim()) ||
            (typeof rec.pluginId === "string" && rec.pluginId.trim());
          if (!key) return null;
          return {
            ...(typeof rec.assetId === "string" ? { assetId: rec.assetId } : {}),
            assetKey: key,
            kind:
              rec.kind === "mcp" || rec.kind === "skill" || rec.kind === "plugin"
                ? rec.kind
                : "plugin",
            ...(typeof rec.minVersion === "string" ? { minVersion: rec.minVersion } : {}),
            required: rec.required !== false,
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);

      const rawKnowledgeRefs = Array.isArray(draftObj.knowledgeRefs) ? draftObj.knowledgeRefs : [];
      const knowledgeRefs = rawKnowledgeRefs
        .map((item) => {
          if (typeof item === "string" && item.trim()) {
            return { assetKey: item.trim(), required: true };
          }
          const rec = metadataRecord(item);
          const key = typeof rec.assetKey === "string" ? rec.assetKey.trim() : "";
          if (!key) return null;
          return {
            ...(typeof rec.assetId === "string" ? { assetId: rec.assetId } : {}),
            assetKey: key,
            required: rec.required !== false,
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);

      const rawSkills = Array.isArray(draftObj.skills) ? draftObj.skills : [];
      const skills = rawSkills
        .map((item) => {
          const rec = metadataRecord(item);
          const name = typeof rec.name === "string" ? rec.name.trim() : "";
          if (!name) return null;
          return {
            ...(typeof rec.slug === "string" ? { slug: rec.slug } : {}),
            name,
            description: typeof rec.description === "string" ? rec.description : "",
            body:
              typeof rec.body === "string"
                ? rec.body
                : typeof rec.content === "string"
                  ? rec.content
                  : "",
            supportingFiles:
              rec.supportingFiles && typeof rec.supportingFiles === "object" && !Array.isArray(rec.supportingFiles)
                ? (rec.supportingFiles as Record<string, string>)
                : {},
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);

      const rawSkillRefs = Array.isArray(draftObj.skillRefs) ? draftObj.skillRefs : [];
      const skillRefs = rawSkillRefs
        .map((item) => {
          if (typeof item === "string" && item.trim()) return { assetKey: item.trim(), required: true };
          const rec = metadataRecord(item);
          const key = typeof rec.assetKey === "string" ? rec.assetKey.trim() : "";
          if (!key) return null;
          return {
            ...(typeof rec.assetId === "string" ? { assetId: rec.assetId } : {}),
            assetKey: key,
            required: rec.required !== false,
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);

      const knowledgeFileIds = Array.isArray(draftObj.knowledgeFileIds)
        ? draftObj.knowledgeFileIds.filter((id): id is string => typeof id === "string" && UUID_PATTERN.test(id))
        : [];

      const audienceHint = metadataRecord(payload.audienceHint);
      const rawScopeType =
        typeof audienceHint.audienceScopeType === "string"
          ? audienceHint.audienceScopeType.toUpperCase()
          : typeof draftObj.audienceScopeType === "string"
            ? draftObj.audienceScopeType.toUpperCase()
            : "ENTERPRISE";
      const audienceScopeType =
        rawScopeType === "DEPARTMENT" || rawScopeType === "PROJECT" ? rawScopeType : "ENTERPRISE";

      const hubBody = {
        ...(typeof draftObj.templateId === "string" && UUID_PATTERN.test(draftObj.templateId)
          ? { templateId: draftObj.templateId }
          : {}),
        templateType: payload.templateKind === "enterprise_bot" ? "role_bot" : "outcome_workflow",
        name: payload.title,
        description: payload.summary,
        sourceSpaceKind: "enterprise",
        audienceScopeType,
        changeSummary: typeof draftObj.changeSummary === "string" ? draftObj.changeSummary : "",
        upgradeImpact: typeof draftObj.upgradeImpact === "string" ? draftObj.upgradeImpact : "",
        professionalCapabilityLayer: {
          roleTitle:
            (typeof profileObj.title === "string" && profileObj.title.trim()) ||
            (typeof draftObj.roleTitle === "string" && draftObj.roleTitle.trim()) ||
            payload.title,
          responsibilities: Array.isArray(draftObj.responsibilities) ? draftObj.responsibilities : [],
          operatingRules: Array.isArray(draftObj.operatingRules) ? draftObj.operatingRules : [],
          systemInstructions:
            (typeof draftObj.instructions === "string" && draftObj.instructions) ||
            (typeof draftObj.systemInstructions === "string" && draftObj.systemInstructions) ||
            payload.summary,
          acceptanceCriteria: Array.isArray(draftObj.acceptanceCriteria) ? draftObj.acceptanceCriteria : [],
          approvalGates: Array.isArray(draftObj.approvalGates) ? draftObj.approvalGates : [],
          workflowNodes: Array.isArray(draftObj.workflowNodes) ? draftObj.workflowNodes : [],
          skills,
          skillRefs,
        },
        requiredPlugins,
        knowledgeRefs,
        knowledgeFileIds,
        capabilityHints: Array.isArray(draftObj.capabilityHints) ? draftObj.capabilityHints : [],
      };

      const raw = await requestHub<Record<string, unknown>>(
        "POST",
        "/api/v1/templates/submissions",
        auth,
        hubBody
      );
      const state = String(raw.state ?? raw.status ?? "IN_REVIEW").toUpperCase();
      return {
        submissionId: String(raw.submissionId ?? raw.versionId ?? raw.templateId ?? ""),
        templateId: typeof raw.templateId === "string" ? raw.templateId : null,
        status:
          state === "PUBLISHED" || state === "APPROVED"
            ? "approved"
            : state === "REJECTED"
              ? "rejected"
              : "pending_review",
        digest: payload.digest,
        submittedAt: typeof raw.submittedAt === "string" ? raw.submittedAt : new Date().toISOString(),
      };
    },
    listCatalog: async (query, auth) => {
      const params = new URLSearchParams();
      if (query.templateKind) {
        params.set("templateKind", query.templateKind);
        params.set(
          "templateType",
          query.templateKind === "enterprise_bot" ? "role_bot" : query.templateKind
        );
      }
      if (query.query) params.set("q", query.query);
      const qs = params.toString();
      const raw = await requestHub<Record<string, unknown>>(
        "GET",
        `/api/v1/templates/catalog${qs ? `?${qs}` : ""}`,
        auth
      );
      const rawItems = Array.isArray(raw.items)
        ? raw.items
        : Array.isArray(raw.templates)
          ? raw.templates
          : [];
      const items = rawItems.map((entry) => {
        const rec = (entry && typeof entry === "object" ? entry : {}) as Record<string, unknown>;
        const rawKind = rec.templateKind ?? rec.templateType;
        const templateKind =
          rawKind === "role_bot" || rawKind === "enterprise_bot"
            ? "enterprise_bot"
            : "outcome_workflow";
        const normalizedPlugins = Array.isArray(rec.requiredPlugins)
          ? rec.requiredPlugins.map((p) => {
              const pr = metadataRecord(p);
              const pluginId = String(pr.pluginId ?? pr.assetKey ?? "");
              return {
                pluginId,
                ...(typeof pr.assetKey === "string" ? { assetKey: pr.assetKey } : {}),
                ...(typeof pr.kind === "string" ? { kind: pr.kind } : {}),
                ...(typeof pr.scopeHint === "string" ? { scopeHint: pr.scopeHint } : {}),
              };
            })
          : undefined;
        return {
          templateId: String(rec.templateId ?? rec.id ?? ""),
          templateKind,
          title: String(rec.title ?? rec.name ?? ""),
          summary: String(rec.summary ?? rec.description ?? ""),
          latestVersion: String(rec.latestVersion ?? rec.latestPublishedVersion ?? rec.version ?? "1"),
          policyVersion: String(rec.policyVersion ?? rec.mandatoryPolicyVersion ?? "1"),
          status:
            rec.status === "revoked" || rec.reviewStatus === "REVOKED"
              ? "revoked"
              : "published",
          revokedReason: typeof rec.revokedReason === "string" ? rec.revokedReason : null,
          audienceScope:
            typeof rec.audienceScope === "string"
              ? rec.audienceScope
              : typeof rec.audienceScopeType === "string"
                ? rec.audienceScopeType
                : null,
          ...(normalizedPlugins ? { requiredPlugins: normalizedPlugins } : {}),
          ...(Array.isArray(rec.knowledgeRefs) ? { knowledgeRefs: rec.knowledgeRefs } : {}),
          ...(Array.isArray(rec.knowledgeFiles) ? { knowledgeFiles: rec.knowledgeFiles } : {}),
          ...(Array.isArray(rec.capabilityHints) ? { capabilityHints: rec.capabilityHints } : {}),
          ...(Array.isArray(rec.roleSlots) ? { roleSlots: rec.roleSlots } : {}),
          ...(rec.professionalCapabilityLayer && typeof rec.professionalCapabilityLayer === "object"
            ? { professionalCapabilityLayer: rec.professionalCapabilityLayer as Record<string, unknown> }
            : {}),
          ...(typeof rec.updatedAt === "string" ? { updatedAt: rec.updatedAt } : {}),
        } as HubTemplateCatalogItem;
      });
      return {
        items,
        ...(typeof raw.policyVersion === "string" ? { policyVersion: raw.policyVersion } : {}),
      };
    },
    getCatalogTemplateDetail: async (input, auth) => {
      const params = new URLSearchParams();
      if (input.templateVersion?.trim()) {
        params.set("version", input.templateVersion.trim());
      }
      const qs = params.toString();
      const raw = await requestHub<Record<string, unknown>>(
        "GET",
        `/api/v1/templates/catalog/${encodeURIComponent(input.templateId)}${qs ? `?${qs}` : ""}`,
        auth
      );
      const rawKind = raw.templateKind ?? raw.templateType;
      const templateKind: "enterprise_bot" | "outcome_workflow" =
        rawKind === "role_bot" || rawKind === "enterprise_bot"
          ? "enterprise_bot"
          : "outcome_workflow";
      const layer = metadataRecord(raw.professionalCapabilityLayer);
      const rawSkills = Array.isArray(layer.skills) ? layer.skills : [];
      const skills = rawSkills
        .map((s) => {
          const sr = metadataRecord(s);
          const name = typeof sr.name === "string" ? sr.name.trim() : "";
          if (!name) return null;
          return {
            ...(typeof sr.slug === "string" && sr.slug.trim() ? { slug: sr.slug.trim() } : {}),
            name,
            description: typeof sr.description === "string" ? sr.description : "",
            body:
              typeof sr.body === "string"
                ? sr.body
                : typeof sr.content === "string"
                  ? sr.content
                  : "",
            ...(sr.supportingFiles &&
            typeof sr.supportingFiles === "object" &&
            !Array.isArray(sr.supportingFiles)
              ? { supportingFiles: sr.supportingFiles as Record<string, string> }
              : {}),
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
      const rawSkillRefs = Array.isArray(layer.skillRefs) ? layer.skillRefs : [];
      const skillRefs = rawSkillRefs
        .map((s) => {
          const sr = metadataRecord(s);
          const assetKey = typeof sr.assetKey === "string" ? sr.assetKey.trim() : "";
          if (!assetKey) return null;
          return {
            ...(typeof sr.assetId === "string" && sr.assetId.trim() ? { assetId: sr.assetId.trim() } : {}),
            assetKey,
            required: sr.required !== false,
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
      const rawPlugins = Array.isArray(raw.requiredPlugins) ? raw.requiredPlugins : [];
      const requiredPlugins = rawPlugins
        .map((p) => {
          const pr = metadataRecord(p);
          const assetKey = String(pr.assetKey ?? pr.pluginId ?? "").trim();
          if (!assetKey) return null;
          return {
            assetKey,
            pluginId: String(pr.pluginId ?? assetKey),
            ...(typeof pr.kind === "string" ? { kind: pr.kind } : {}),
            required: pr.required !== false,
            ...(typeof pr.liveApprovalState === "string"
              ? { liveApprovalState: pr.liveApprovalState }
              : {}),
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
      const rawKnowledgeRefs = Array.isArray(raw.knowledgeRefs) ? raw.knowledgeRefs : [];
      const knowledgeRefs = rawKnowledgeRefs
        .map((k) => {
          const kr = metadataRecord(k);
          const assetKey = typeof kr.assetKey === "string" ? kr.assetKey.trim() : "";
          if (!assetKey) return null;
          return {
            ...(typeof kr.assetId === "string" && kr.assetId.trim() ? { assetId: kr.assetId.trim() } : {}),
            assetKey,
            required: kr.required !== false,
            ...(typeof kr.liveApprovalState === "string"
              ? { liveApprovalState: kr.liveApprovalState }
              : {}),
          };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);

      return {
        templateId: String(raw.templateId ?? input.templateId),
        templateKind,
        slug: String(raw.slug ?? ""),
        title: String(raw.title ?? raw.name ?? layer.roleTitle ?? "Enterprise Template"),
        summary: String(raw.summary ?? raw.description ?? ""),
        version: String(raw.version ?? raw.latestPublishedVersion ?? input.templateVersion ?? "1"),
        latestPublishedVersion:
          raw.latestPublishedVersion !== undefined && raw.latestPublishedVersion !== null
            ? String(raw.latestPublishedVersion)
            : null,
        policyVersion: String(raw.mandatoryPolicyVersion ?? raw.policyVersion ?? "1"),
        latestMandatoryPolicyVersion: String(
          raw.latestMandatoryPolicyVersion ?? raw.mandatoryPolicyVersion ?? "1"
        ),
        instructions: String(layer.systemInstructions ?? raw.instructions ?? ""),
        roleTitle: String(layer.roleTitle ?? raw.name ?? ""),
        responsibilities: extractStringArray(layer.responsibilities),
        operatingRules: extractStringArray(layer.operatingRules),
        skills,
        skillRefs,
        requiredPlugins,
        knowledgeRefs,
        knowledgeFiles: Array.isArray(raw.knowledgeFiles)
          ? (raw.knowledgeFiles as HubKnowledgeFileRef[])
          : [],
        workflowNodes: Array.isArray(layer.workflowNodes)
          ? (layer.workflowNodes.filter((n) => n && typeof n === "object") as Array<
              Record<string, unknown>
            >)
          : [],
        acceptanceCriteria: extractStringArray(layer.acceptanceCriteria),
        approvalGates: Array.isArray(layer.approvalGates)
          ? (layer.approvalGates.filter((g) => g && typeof g === "object") as Array<
              Record<string, unknown>
            >)
          : [],
        capabilityHints: extractStringArray(raw.capabilityHints),
        suspendedAssetKeys: extractStringArray(raw.suspendedAssetKeys),
        publishedAt: typeof raw.publishedAt === "string" ? raw.publishedAt : null,
        updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : null,
      };
    },
    instantiationCheck: async (input, auth) => {
      const version = input.templateVersion?.trim() || "1";
      const raw = await requestHub<Record<string, unknown>>(
        "POST",
        `/api/v1/templates/${encodeURIComponent(input.templateId)}/versions/${encodeURIComponent(version)}/instantiation-check`,
        auth,
        {
          templateVersion: version,
          reauth: {
            executionEnvironment: { environmentId: "enterprise-managed-instance", verified: true },
          },
        }
      );
      // Pass through if already in normalized OutcomeGo format (e.g. unit tests)
      if (typeof raw.allowed === "boolean" && typeof raw.templateKind === "string") {
        return raw as unknown as HubTemplateInstantiationCheckResponse;
      }
      const decision = String(raw.decision ?? "BLOCK").toUpperCase();
      const rawKind = raw.templateKind ?? raw.templateType;
      const templateKind: "enterprise_bot" | "outcome_workflow" =
        rawKind === "role_bot" || rawKind === "enterprise_bot"
          ? "enterprise_bot"
          : "outcome_workflow";
      const layer = metadataRecord(raw.professionalCapabilityLayer);
      const rawSkills = Array.isArray(layer.skills) ? layer.skills : [];
      const adaptedSkills = rawSkills.map((s) => {
        const sr = metadataRecord(s);
        return {
          name: String(sr.name ?? "Enterprise Skill"),
          description: String(sr.description ?? ""),
          content: String(sr.body ?? sr.content ?? ""),
        };
      });
      const rawPlugins = Array.isArray(raw.requiredPlugins) ? raw.requiredPlugins : [];
      const adaptedPlugins = rawPlugins
        .map((p) => {
          const pr = metadataRecord(p);
          const pluginId = String(pr.pluginId ?? pr.assetKey ?? "").trim();
          return pluginId ? { pluginId } : null;
        })
        .filter((x): x is { pluginId: string } => x !== null);

      const payload: Record<string, unknown> = {
        profile: {
          name: String(layer.roleTitle ?? raw.name ?? "Enterprise Assistant"),
          title: String(layer.roleTitle ?? ""),
          description: String(layer.systemInstructions ?? "").slice(0, 240),
        },
        instructions: String(layer.systemInstructions ?? ""),
        skills: adaptedSkills,
        requiredPlugins: adaptedPlugins,
        capabilityHints: Array.isArray(metadataRecord(raw.modelPolicy).capabilityHints)
          ? metadataRecord(raw.modelPolicy).capabilityHints
          : [],
        workflowNodes: Array.isArray(layer.workflowNodes) ? layer.workflowNodes : [],
        acceptanceCriteria: Array.isArray(layer.acceptanceCriteria) ? layer.acceptanceCriteria : [],
      };

      return {
        allowed: decision === "ALLOW",
        revoked: String(raw.reasonCode ?? "") === "TEMPLATE_REVOKED",
        revokedReason: typeof raw.revokedReason === "string" ? raw.revokedReason : null,
        audienceAllowed: decision === "ALLOW",
        forbiddenReason: decision !== "ALLOW" ? String(raw.reasonCode ?? "instantiation_blocked") : null,
        templateId: String(raw.templateId ?? input.templateId),
        templateVersion: String(raw.templateVersion ?? version),
        templateKind,
        policyVersion: String(raw.mandatoryPolicyVersion ?? "1"),
        latestMandatoryPolicyVersion: String(raw.mandatoryPolicyVersion ?? "1"),
        payload,
        knowledgeFiles: Array.isArray(raw.knowledgeFiles)
          ? (raw.knowledgeFiles as HubKnowledgeFileRef[])
          : [],
      };
    },
    preflightCheck: (input, auth) =>
      requestHub<HubTemplatePreflightResponse>("POST", "/api/v1/templates/preflight-check", auth, input),
    pullDirectives: async (input, auth) => {
      const params = new URLSearchParams();
      params.set("enterpriseId", input.enterpriseId);
      if (input.afterDirectiveId) params.set("afterDirectiveId", input.afterDirectiveId);
      if (input.sincePolicyVersion !== undefined) {
        params.set("sincePolicyVersion", String(input.sincePolicyVersion));
      }
      const raw = await requestHub<Record<string, unknown>>(
        "GET",
        `/api/v1/templates/directives?${params.toString()}`,
        auth
      );
      if (Array.isArray(raw.directives)) {
        return raw as unknown as HubTemplateDirectivesResponse;
      }
      const rawItems = Array.isArray(raw.items) ? raw.items : [];
      const directives: HubTemplateDirectiveEvent[] = rawItems.map((entry) => {
        const rec = metadataRecord(entry);
        const policyType = String(rec.policyType ?? "GENERAL_COMPLIANCE").toUpperCase();
        const filters = metadataRecord(rec.affectedFilters);
        let eventType: HubTemplateDirectiveEvent["eventType"] = "template.mandatory_policy_changed";
        if (policyType === "APP_PLUGIN_POLICY_CHANGED") {
          eventType = "app_plugin.policy_changed";
        } else if (policyType === "TOOL_SUSPENDED" || policyType === "KNOWLEDGE_SUSPENDED") {
          eventType = "asset.suspended";
        } else if (policyType === "TEMPLATE_REVOKED_FORCE_STOP") {
          eventType = "template.revoked";
        }
        const affectedPluginKeys = Array.from(
          new Set([
            ...extractStringArray(filters.assetKeys),
            ...extractStringArray(filters.pluginKeys),
          ])
        );
        return {
          directiveId: String(rec.directiveId ?? ""),
          enterpriseId: typeof rec.enterpriseId === "string" ? rec.enterpriseId : input.enterpriseId,
          eventType,
          templateId: Array.isArray(filters.templateIds) ? String(filters.templateIds[0] ?? "") || null : null,
          mandatoryPolicyVersion:
            rec.mandatoryPolicyVersion !== undefined ? String(rec.mandatoryPolicyVersion) : null,
          forceBlockRunning: String(rec.action ?? "") === "PAUSE_RUNNING",
          affectedAssetIds: extractStringArray(filters.assetIds),
          affectedAssetKeys: extractStringArray(filters.assetKeys),
          affectedPluginIds: affectedPluginKeys,
          reason: typeof rec.reason === "string" ? rec.reason : null,
          publishedAt: typeof rec.createdAt === "string" ? rec.createdAt : null,
        };
      });
      return {
        directives,
        latestMandatoryPolicyVersion:
          raw.latestMandatoryPolicyVersion !== undefined
            ? String(raw.latestMandatoryPolicyVersion)
            : null,
      };
    },
    getPermissions: (auth) =>
      requestHub<HubTemplatePermissionsResponse>("GET", "/api/v1/templates/permissions", auth),
    listAssets: (query, auth) => {
      const params = new URLSearchParams();
      if (query.kind) params.set("kind", query.kind);
      const qs = params.toString();
      return requestHub<{ items: HubEnterpriseAssetItem[]; notice?: string; mandatoryPolicyVersion?: number }>(
        "GET",
        `/api/v1/templates/assets${qs ? `?${qs}` : ""}`,
        auth
      );
    },
    listMySubmissions: (auth) =>
      requestHub<{ items: HubMySubmissionItem[] }>("GET", "/api/v1/templates/submissions/mine", auth),
    uploadKnowledgeFile: async (params, auth) => {
      const { space, headers } = buildHubHeaders(auth);
      const formData = new FormData();
      formData.append(
        "file",
        new File([new Uint8Array(params.buffer)], params.filename, { type: params.mimeType })
      );
      if (params.assetId) formData.append("assetId", params.assetId);

      const url = `${space.hubUrl}/api/v1/templates/knowledge-files`;
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: "POST",
          headers,
          body: formData,
          signal: AbortSignal.timeout(Math.max(timeoutMs, 30_000)),
        });
      } catch (error) {
        throw new ApiError(
          503,
          "hub_unreachable",
          error instanceof Error ? `Enterprise Hub unreachable: ${error.message}` : "Enterprise Hub unreachable"
        );
      }
      if (!response.ok) {
        const parsed = await parseHubErrorEnvelope(response);
        throw new ApiError(response.status >= 500 ? 503 : response.status, parsed.code, parsed.message, parsed.details);
      }
      return (await response.json()) as { file: HubKnowledgeFileRef };
    },
    downloadKnowledgeFile: async (fileId, auth) => {
      const { space, headers } = buildHubHeaders(auth);
      headers.accept = "*/*";
      const url = `${space.hubUrl}/api/v1/templates/knowledge-files/${encodeURIComponent(fileId)}/download`;
      let response: Response;
      try {
        response = await fetchImpl(url, {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(Math.max(timeoutMs, 30_000)),
        });
      } catch (error) {
        throw new ApiError(
          503,
          "hub_unreachable",
          error instanceof Error ? `Enterprise Hub unreachable: ${error.message}` : "Enterprise Hub unreachable"
        );
      }
      if (!response.ok) {
        const parsed = await parseHubErrorEnvelope(response);
        throw new ApiError(response.status >= 500 ? 503 : response.status, parsed.code, parsed.message, parsed.details);
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      return {
        buffer,
        contentType: response.headers.get("content-type") || "text/markdown; charset=utf-8",
        contentDisposition: response.headers.get("content-disposition"),
        sha256: response.headers.get("x-content-sha256"),
      };
    },
    checkSkillInstall: (assetId, input, auth) =>
      requestHub<HubSkillInstallCheckResponse>(
        "POST",
        `/api/v1/templates/assets/${encodeURIComponent(assetId)}/install-check`,
        auth,
        input
      ),
  };
}

export interface DirectiveApplyResult {
  directiveId: string;
  eventType: HubTemplateDirectiveEvent["eventType"];
  applied: boolean;
  duplicate: boolean;
  affectedProvenanceIds: string[];
  pausedOutcomeIds: string[];
  pausedRoutineIds: string[];
  unknownMandatoryPolicies: string[];
}

export interface TemplateProvenanceView {
  id: string;
  entityType: TemplateEntityType;
  entityId: string;
  spaceId: string;
  templateId: string;
  templateVersion: string;
  policyVersion: string;
  policyStatus: TemplatePolicyStatus;
  reauthSummary: Record<string, unknown>;
  lastCheckedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

const TERMINAL_OUTCOME_STATUSES = new Set(["accepted", "cancelled", "archived"]);
const PAUSABLE_WORK_ITEM_STATUSES = ["queued", "running", "retry_pending", "pending", "ready", "in_progress"] as const;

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
  entityType: row.entityType as TemplateEntityType,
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

const extractStringArray = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : [];

/**
 * Handles enterprise template lifecycle governance (Spec 017.7 Tasks 2.3):
 * - `template.version_published` (advisory optional upgrade banner; never overwrites active plans/memories/outputs)
 * - `template.revoked` (blocks new imports, preserves delivered outputs; pauses in-flight when `forceBlockRunning`)
 * - `template.mandatory_policy_changed` / `asset.suspended` (pauses matching in-flight Outcomes/Routines without deleting memories/outputs; fails closed on unknown mandatory policy)
 * - `verifyScheduledRunPreflight` (4-condition fail-closed check before scheduled Routine/Outcome dispatch)
 */
export type AssetSuspendedHook = (params: {
  enterpriseId: string;
  assetIds: string[];
  assetKeys: string[];
  reason: string;
  policyVersion: string;
}) => Promise<void>;

export type AppPluginPolicyChangedHook = (params: {
  enterpriseId: string;
  pluginKeys: string[];
  reason: string;
  policyVersion: string;
}) => Promise<void>;

export class PolicyAndScheduleGuard {
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private onAssetSuspended?: AssetSuspendedHook;
  private onAppPluginPolicyChanged?: AppPluginPolicyChangedHook;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly resolveHubClient: () => EnterpriseHubTemplateGateway | null = () =>
      createEnterpriseHubTemplateClient(),
    private readonly resolveEnv: () => NodeJS.ProcessEnv = () => process.env,
    onAssetSuspended?: AssetSuspendedHook
  ) {
    this.onAssetSuspended = onAssetSuspended;
  }

  setAssetSuspendedHook(hook: AssetSuspendedHook): void {
    this.onAssetSuspended = hook;
  }

  setAppPluginPolicyChangedHook(hook: AppPluginPolicyChangedHook): void {
    this.onAppPluginPolicyChanged = hook;
  }

  startPeriodicSync(intervalMs?: number): void {
    if (this.pollTimer) return;
    const env = this.resolveEnv();
    const space = getServerSpaceConfig(env);
    if (space.spaceKind !== "enterprise") return;
    const rawInterval = Number(env.OUTCOMEGO_ENTERPRISE_POLICY_POLL_MS ?? intervalMs ?? 30_000);
    if (!Number.isFinite(rawInterval) || rawInterval <= 0) return;
    const safeInterval = Math.max(5_000, Math.floor(rawInterval));
    this.pollTimer = setInterval(() => {
      void this.pullAndApplyDirectives().catch(() => {
        /* Fail-closed checks will re-verify before execution. */
      });
    }, safeInterval);
    this.pollTimer.unref?.();
  }

  stopPeriodicSync(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private requireEnterpriseSpace(): { enterpriseId: string } {
    const space = getServerSpaceConfig(this.resolveEnv());
    if (space.spaceKind !== "enterprise" || !space.enterpriseId) {
      throw new ApiError(
        403,
        "enterprise_templates_disabled",
        "Enterprise template policy guard is disabled in personal space"
      );
    }
    return { enterpriseId: space.enterpriseId };
  }

  /** Applies a single Hub 006 directive idempotently with monotonic version & non-destructive guarantees. */
  async applyDirective(
    directive: HubTemplateDirectiveEvent,
    now = new Date()
  ): Promise<DirectiveApplyResult> {
    const { enterpriseId } = this.requireEnterpriseSpace();
    if (!directive.directiveId?.trim()) {
      throw new ApiError(400, "invalid_request", "directiveId is required");
    }
    if (directive.enterpriseId && directive.enterpriseId !== enterpriseId) {
      throw new ApiError(403, "enterprise_mismatch", "Directive belongs to a different enterprise");
    }

    const scope = `enterprise-template:directive:${enterpriseId}`;
    const requestHash = hashRequest(directive);
    const existing = await this.prisma.idempotencyRecord.findUnique({
      where: { scope_key: { scope, key: directive.directiveId } },
    });
    if (existing?.response) {
      const prior = metadataRecord(existing.response);
      return {
        directiveId: directive.directiveId,
        eventType: directive.eventType,
        applied: Boolean(prior.applied),
        duplicate: true,
        affectedProvenanceIds: extractStringArray(prior.affectedProvenanceIds),
        pausedOutcomeIds: extractStringArray(prior.pausedOutcomeIds),
        pausedRoutineIds: extractStringArray(prior.pausedRoutineIds),
        unknownMandatoryPolicies: extractStringArray(prior.unknownMandatoryPolicies),
      };
    }

    const unknownMandatoryPolicies = findUnknownMandatoryPolicies(directive.mandatoryPolicies);
    const affectedProvenanceIds: string[] = [];
    const pausedOutcomeIds: string[] = [];
    const pausedRoutineIds: string[] = [];

    await this.prisma.$transaction(async (tx) => {
      const allProvenances = await tx.templateProvenance.findMany({
        where: {
          spaceId: enterpriseId,
          ...(directive.templateId ? { templateId: directive.templateId } : {}),
          ...(directive.templateVersion ? { templateVersion: directive.templateVersion } : {}),
        },
        orderBy: { createdAt: "asc" },
      });

      if (directive.eventType === "template.version_published") {
        // Advisory upgrade hint ONLY: never modifies templateVersion, active plans, memories, or delivered outputs.
        const latestVersion = directive.latestVersion?.trim() || directive.templateVersion?.trim() || null;
        for (const prov of allProvenances) {
          if (latestVersion && comparePolicyVersions(prov.templateVersion, latestVersion) >= 0) {
            continue;
          }
          const summary = metadataRecord(prov.reauthSummary);
          await tx.templateProvenance.update({
            where: { id: prov.id },
            data: {
              lastCheckedAt: now,
              reauthSummary: toJson({
                ...summary,
                optionalUpgradeAvailable: {
                  latestVersion,
                  advisoryOnly: true,
                  directiveId: directive.directiveId,
                  publishedAt: directive.publishedAt ?? now.toISOString(),
                },
              }),
            },
          });
          affectedProvenanceIds.push(prov.id);
        }
        await appendEvent(
          tx,
          "enterprise.template.version_notified",
          asUuidOrNull(directive.templateId) ?? asUuidOrNull(enterpriseId),
          {
          directiveId: directive.directiveId,
          templateId: directive.templateId ?? null,
          latestVersion,
          affectedCount: affectedProvenanceIds.length,
        });
      } else if (directive.eventType === "template.revoked") {
        const forceBlockRunning = directive.forceBlockRunning === true;
        const reason = directive.reason?.trim() || "template_revoked";
        for (const prov of allProvenances) {
          const summary = metadataRecord(prov.reauthSummary);
          const nextSummary = {
            ...summary,
            revoked: true,
            newImportBlocked: true,
            forceBlockRunning,
            revokedReason: reason,
            revokedAt: directive.publishedAt ?? now.toISOString(),
          };
          let nextStatus = prov.policyStatus;

          if (forceBlockRunning) {
            if (prov.entityType === "outcome") {
              const paused = await this.pauseInFlightOutcome(tx, prov.entityId, "paused_by_policy", reason, now);
              if (paused) {
                pausedOutcomeIds.push(prov.entityId);
                nextStatus = "paused_by_policy";
              }
            } else if (prov.entityType === "routine") {
              const paused = await this.pauseRoutine(tx, prov.entityId, reason, now);
              if (paused) {
                pausedRoutineIds.push(prov.entityId);
                nextStatus = "paused_by_policy";
              }
            } else if (prov.entityType === "bot") {
              nextStatus = "paused_by_policy";
            }
          }

          await tx.templateProvenance.update({
            where: { id: prov.id },
            data: {
              policyStatus: nextStatus,
              lastCheckedAt: now,
              reauthSummary: toJson(nextSummary),
            },
          });
          affectedProvenanceIds.push(prov.id);
        }
        await appendEvent(
          tx,
          "enterprise.template.revoked",
          asUuidOrNull(directive.templateId) ?? asUuidOrNull(enterpriseId),
          {
          directiveId: directive.directiveId,
          templateId: directive.templateId ?? null,
          templateVersion: directive.templateVersion ?? null,
          forceBlockRunning,
          reason,
          pausedOutcomeCount: pausedOutcomeIds.length,
          pausedRoutineCount: pausedRoutineIds.length,
        });
      } else if (
        directive.eventType === "template.mandatory_policy_changed" ||
        directive.eventType === "asset.suspended"
      ) {
        const affectedPlugins = new Set(
          (directive.affectedPluginIds ?? []).map((id) => id.trim().toLowerCase()).filter(Boolean)
        );
        const affectedAssets = new Set(
          (directive.affectedAssetIds ?? []).map((id) => id.trim().toLowerCase()).filter(Boolean)
        );
        const requiredPolicyVersion = directive.mandatoryPolicyVersion?.trim() || null;
        const reason =
          unknownMandatoryPolicies.length > 0
            ? `unknown_mandatory_policy:${unknownMandatoryPolicies.join(",")}`
            : directive.reason?.trim() ||
              (directive.eventType === "asset.suspended"
                ? "enterprise_asset_suspended"
                : "enterprise_policy_changed");

        for (const prov of allProvenances) {
          const summary = metadataRecord(prov.reauthSummary);
          const provenancePlugins = [
            ...extractStringArray(summary.approvedPlugins),
            ...extractStringArray(summary.pendingPlugins),
          ].map((id) => id.toLowerCase());

          const matchesAssetOrPlugin =
            affectedPlugins.size === 0 && affectedAssets.size === 0
              ? true
              : provenancePlugins.some((id) => affectedPlugins.has(id) || affectedAssets.has(id)) ||
                affectedAssets.has(prov.templateId.toLowerCase());

          if (!matchesAssetOrPlugin && unknownMandatoryPolicies.length === 0) {
            continue;
          }

          if (
            directive.eventType === "template.mandatory_policy_changed" &&
            requiredPolicyVersion &&
            unknownMandatoryPolicies.length === 0 &&
            comparePolicyVersions(prov.policyVersion, requiredPolicyVersion) >= 0
          ) {
            continue;
          }

          let shouldMarkPaused = false;
          if (prov.entityType === "outcome") {
            const paused = await this.pauseInFlightOutcome(tx, prov.entityId, "paused_by_policy", reason, now);
            if (paused) {
              pausedOutcomeIds.push(prov.entityId);
              shouldMarkPaused = true;
            }
          } else if (prov.entityType === "routine") {
            const paused = await this.pauseRoutine(tx, prov.entityId, reason, now);
            if (paused) {
              pausedRoutineIds.push(prov.entityId);
              shouldMarkPaused = true;
            }
          } else if (prov.entityType === "bot") {
            // Mark provenance paused_by_policy for review banner; NEVER delete personal memory!
            shouldMarkPaused = true;
          }

          if (shouldMarkPaused) {
            await tx.templateProvenance.update({
              where: { id: prov.id },
              data: {
                policyStatus: "paused_by_policy",
                lastCheckedAt: now,
                reauthSummary: toJson({
                  ...summary,
                  pausedReason: reason,
                  pausedDirectiveId: directive.directiveId,
                  pausedAt: now.toISOString(),
                  ...(requiredPolicyVersion ? { requiredPolicyVersion } : {}),
                  ...(unknownMandatoryPolicies.length > 0 ? { unknownMandatoryPolicies } : {}),
                }),
              },
            });
            affectedProvenanceIds.push(prov.id);
          }
        }

        await appendEvent(
          tx,
          "enterprise.template.policy_paused",
          asUuidOrNull(directive.templateId) ?? asUuidOrNull(enterpriseId),
          {
          directiveId: directive.directiveId,
          eventType: directive.eventType,
          requiredPolicyVersion,
          reason,
          unknownMandatoryPolicies,
          pausedOutcomeIds,
          pausedRoutineIds,
        });
      }

      const persisted: DirectiveApplyResult = {
        directiveId: directive.directiveId,
        eventType: directive.eventType,
        applied: true,
        duplicate: false,
        affectedProvenanceIds,
        pausedOutcomeIds,
        pausedRoutineIds,
        unknownMandatoryPolicies,
      };
      await tx.idempotencyRecord.create({
        data: {
          scope,
          key: directive.directiveId,
          requestHash,
          status: "completed",
          response: toJson(persisted),
          expiresAt: new Date(now.getTime() + 90 * 24 * 60 * 60 * 1_000),
        },
      });
    });

    if (directive.eventType === "asset.suspended" && this.onAssetSuspended) {
      const assetIds = extractStringArray(directive.affectedAssetIds);
      const assetKeys = Array.from(
        new Set([
          ...extractStringArray(directive.affectedAssetKeys),
          ...extractStringArray(directive.affectedPluginIds),
        ])
      );
      if (assetIds.length > 0 || assetKeys.length > 0) {
        await this.onAssetSuspended({
          enterpriseId,
          assetIds,
          assetKeys,
          reason: directive.reason?.trim() || "enterprise_asset_suspended",
          policyVersion: directive.mandatoryPolicyVersion?.trim() || "1",
        });
      }
    }

    if (
      (directive.eventType === "app_plugin.policy_changed" ||
        directive.eventType === "asset.suspended" ||
        directive.eventType === "template.mandatory_policy_changed") &&
      this.onAppPluginPolicyChanged
    ) {
      await this.onAppPluginPolicyChanged({
        enterpriseId,
        pluginKeys: extractStringArray(directive.affectedPluginIds),
        reason: directive.reason?.trim() || "app_plugin_policy_changed",
        policyVersion: directive.mandatoryPolicyVersion?.trim() || "1",
      });
    }

    return {
      directiveId: directive.directiveId,
      eventType: directive.eventType,
      applied: true,
      duplicate: false,
      affectedProvenanceIds,
      pausedOutcomeIds,
      pausedRoutineIds,
      unknownMandatoryPolicies,
    };
  }

  /** Pulls pending directives from Hub 006 and applies them sequentially. Fails closed if Hub is unreachable. */
  async pullAndApplyDirectives(
    auth?: HubTemplateAuthContext,
    afterDirectiveId?: string | null
  ): Promise<{
    results: DirectiveApplyResult[];
    latestMandatoryPolicyVersion: string | null;
    cursor: string | null;
  }> {
    const { enterpriseId } = this.requireEnterpriseSpace();
    const hub = this.resolveHubClient();
    if (!hub) {
      throw new ApiError(503, "hub_unreachable", "Enterprise Hub template client is unavailable");
    }
    const pulled = await hub.pullDirectives({ enterpriseId, afterDirectiveId }, auth);
    const results: DirectiveApplyResult[] = [];
    for (const directive of pulled.directives) {
      results.push(await this.applyDirective(directive));
    }
    return {
      results,
      latestMandatoryPolicyVersion: pulled.latestMandatoryPolicyVersion ?? null,
      cursor: pulled.cursor ?? null,
    };
  }

  /**
   * Four-condition fail-closed preflight verification before firing any scheduled enterprise
   * Routine or Outcome derived from an enterprise template:
   * 1. Owner & participants are active and authorized for the chargeback project (and Bot is active).
   * 2. Required plugins & knowledge assets are APPROVED with valid grants.
   * 3. Source template is NOT in force-block-running revoked state.
   * 4. `localPolicyVersion >= latestMandatoryPolicyVersion` (and no unknown mandatory policies).
   *
   * Any failure or Hub unreachability skips dispatch and persists `paused_by_auth` / `paused_by_policy`.
   */
  async verifyScheduledRunPreflight(
    input: {
      entityType: "routine" | "outcome";
      entityId: string;
      now?: Date;
    },
    auth?: HubTemplateAuthContext
  ): Promise<TemplatePreflightResult> {
    const now = input.now ?? new Date();
    const checkedAt = now.toISOString();
    const space = getServerSpaceConfig(this.resolveEnv());
    if (space.spaceKind !== "enterprise" || !space.enterpriseId) {
      return {
        allowed: true,
        ownerAndProjectAuthorized: true,
        pluginAndDataGrantsValid: true,
        templateNotForceRevoked: true,
        policyVersionCurrent: true,
        blockingReasons: [],
        recommendedPolicyStatus: "active",
        checkedAt,
      };
    }

    let provenance = await this.prisma.templateProvenance.findUnique({
      where: {
        entityType_entityId: {
          entityType: input.entityType,
          entityId: input.entityId,
        },
      },
    });

    // Resolve linked entity metadata (botId, ownerUserId) for local lifecycle checks.
    let botId: string | null = null;
    let ownerUserId: string | null = null;
    if (input.entityType === "routine") {
      const routine = await this.prisma.routine.findUnique({
        where: { id: input.entityId },
        select: { id: true, botId: true },
      });
      botId = routine?.botId ?? null;
      if (!provenance && botId) {
        provenance = await this.prisma.templateProvenance.findUnique({
          where: { entityType_entityId: { entityType: "bot", entityId: botId } },
        });
      }
    } else {
      const outcome = await this.prisma.outcome.findUnique({
        where: { id: input.entityId },
        select: { id: true, botId: true, ownerUserId: true, ownerId: true },
      });
      botId = outcome?.botId ?? null;
      ownerUserId = outcome?.ownerUserId ?? (outcome?.ownerId !== "local" ? outcome?.ownerId ?? null : null);
    }

    let localBotActive = true;
    const localBlockingReasons: string[] = [];
    if (botId) {
      const bot = await this.prisma.bot.findUnique({
        where: { id: botId },
        select: { status: true, spaceType: true, enterpriseLifecycleStatus: true, ownerUserId: true },
      });
      if (!ownerUserId && bot?.ownerUserId) ownerUserId = bot.ownerUserId;
      if (!bot || bot.status !== "active") {
        localBotActive = false;
        localBlockingReasons.push("bot_inactive");
      } else if (bot.spaceType === "enterprise" && bot.enterpriseLifecycleStatus !== "active") {
        localBotActive = false;
        localBlockingReasons.push(`bot_lifecycle_${bot.enterpriseLifecycleStatus}`);
      }
    }

    // Non-template enterprise entities still enforce Bot lifecycle (frozen/handover_pending/transferred).
    if (!provenance) {
      if (!localBotActive) {
        await this.persistPreflightPause(input.entityType, input.entityId, null, "paused_by_auth", localBlockingReasons, now);
        return {
          allowed: false,
          ownerAndProjectAuthorized: false,
          pluginAndDataGrantsValid: true,
          templateNotForceRevoked: true,
          policyVersionCurrent: true,
          blockingReasons: localBlockingReasons,
          recommendedPolicyStatus: "paused_by_auth",
          checkedAt,
        };
      }
      return {
        allowed: true,
        ownerAndProjectAuthorized: true,
        pluginAndDataGrantsValid: true,
        templateNotForceRevoked: true,
        policyVersionCurrent: true,
        blockingReasons: [],
        recommendedPolicyStatus: "active",
        checkedAt,
      };
    }

    const summary = metadataRecord(provenance.reauthSummary);
    const chargebackProjectId =
      typeof summary.chargebackProjectId === "string" ? summary.chargebackProjectId : null;
    const requiredPluginIds = extractStringArray(summary.approvedPlugins);
    const participantUserIds = extractStringArray(summary.participantUserIds);
    if (!ownerUserId && typeof summary.ownerId === "string") {
      ownerUserId = summary.ownerId;
    }

    const hub = this.resolveHubClient();
    if (!hub) {
      const reasons = [...localBlockingReasons, "hub_unreachable"];
      await this.persistPreflightPause(input.entityType, input.entityId, provenance.id, "paused_by_policy", reasons, now);
      return {
        allowed: false,
        ownerAndProjectAuthorized: false,
        pluginAndDataGrantsValid: false,
        templateNotForceRevoked: false,
        policyVersionCurrent: false,
        blockingReasons: reasons,
        recommendedPolicyStatus: "paused_by_policy",
        checkedAt,
      };
    }

    let hubResp: HubTemplatePreflightResponse;
    try {
      hubResp = await hub.preflightCheck(
        {
          enterpriseId: space.enterpriseId,
          entityType: input.entityType,
          entityId: input.entityId,
          templateId: provenance.templateId,
          templateVersion: provenance.templateVersion,
          localPolicyVersion: provenance.policyVersion,
          ownerUserId,
          participantUserIds,
          chargebackProjectId,
          requiredPluginIds,
        },
        auth
      );
    } catch {
      // Fail-closed when Hub is unreachable or returns 5xx.
      const reasons = [...localBlockingReasons, "hub_unreachable"];
      await this.persistPreflightPause(input.entityType, input.entityId, provenance.id, "paused_by_policy", reasons, now);
      return {
        allowed: false,
        ownerAndProjectAuthorized: false,
        pluginAndDataGrantsValid: false,
        templateNotForceRevoked: false,
        policyVersionCurrent: false,
        blockingReasons: reasons,
        recommendedPolicyStatus: "paused_by_policy",
        checkedAt,
      };
    }

    const unknownMandatoryPolicies = [
      ...(hubResp.unknownMandatoryPolicies ?? []),
      ...findUnknownMandatoryPolicies(hubResp.mandatoryPolicies),
    ];
    const uniqueUnknown = [...new Set(unknownMandatoryPolicies)];

    const ownerAndProjectAuthorized = Boolean(hubResp.ownerAndProjectAuthorized) && localBotActive;
    const pluginAndDataGrantsValid = Boolean(hubResp.pluginAndDataGrantsValid);
    const templateNotForceRevoked = Boolean(hubResp.templateNotForceRevoked);
    const versionMatches =
      !hubResp.latestMandatoryPolicyVersion ||
      comparePolicyVersions(provenance.policyVersion, hubResp.latestMandatoryPolicyVersion) >= 0;
    const policyVersionCurrent =
      Boolean(hubResp.policyVersionCurrent) && versionMatches && uniqueUnknown.length === 0;

    const blockingReasons = [...localBlockingReasons, ...(hubResp.blockingReasons ?? [])];
    if (!ownerAndProjectAuthorized && !blockingReasons.some((r) => r.includes("owner") || r.includes("bot") || r.includes("project"))) {
      blockingReasons.push("owner_or_project_unauthorized");
    }
    if (!pluginAndDataGrantsValid && !blockingReasons.some((r) => r.includes("plugin") || r.includes("grant"))) {
      blockingReasons.push("plugin_or_data_grant_invalid");
    }
    if (!templateNotForceRevoked && !blockingReasons.some((r) => r.includes("revoked"))) {
      blockingReasons.push("template_force_revoked");
    }
    if (!versionMatches && !blockingReasons.some((r) => r.includes("policy_version"))) {
      blockingReasons.push("policy_version_outdated");
    }
    if (uniqueUnknown.length > 0 && !blockingReasons.includes("unknown_mandatory_policy")) {
      blockingReasons.push("unknown_mandatory_policy");
    }
    // Previously paused provenance requires explicit reauthorization/review before auto-resuming.
    const alreadyPaused =
      provenance.policyStatus === "paused_by_policy" || provenance.policyStatus === "paused_by_auth";
    if (alreadyPaused) {
      blockingReasons.push(`provenance_${provenance.policyStatus}_requires_reauth`);
    }

    const uniqueReasons = [...new Set(blockingReasons)];
    const allowed =
      Boolean(hubResp.allowed) &&
      ownerAndProjectAuthorized &&
      pluginAndDataGrantsValid &&
      templateNotForceRevoked &&
      policyVersionCurrent &&
      uniqueUnknown.length === 0 &&
      !alreadyPaused;

    const recommendedPolicyStatus: TemplatePolicyStatus = allowed
      ? "active"
      : !templateNotForceRevoked || !policyVersionCurrent || uniqueUnknown.length > 0
        ? "paused_by_policy"
        : alreadyPaused
          ? (provenance.policyStatus as TemplatePolicyStatus)
          : "paused_by_auth";

    if (!allowed) {
      await this.persistPreflightPause(
        input.entityType,
        input.entityId,
        provenance.id,
        recommendedPolicyStatus,
        uniqueReasons,
        now,
        hubResp.latestTemplateVersion ?? null
      );
    } else {
      const nextSummary = hubResp.latestTemplateVersion &&
        comparePolicyVersions(provenance.templateVersion, hubResp.latestTemplateVersion) < 0
        ? {
            ...summary,
            optionalUpgradeAvailable: {
              latestVersion: hubResp.latestTemplateVersion,
              advisoryOnly: true,
              checkedAt,
            },
          }
        : summary;
      await this.prisma.templateProvenance.update({
        where: { id: provenance.id },
        data: {
          policyStatus: "active",
          lastCheckedAt: now,
          reauthSummary: toJson(nextSummary),
        },
      });
    }

    return {
      allowed,
      ownerAndProjectAuthorized,
      pluginAndDataGrantsValid,
      templateNotForceRevoked,
      policyVersionCurrent,
      blockingReasons: uniqueReasons,
      ...(uniqueUnknown.length > 0 ? { unknownMandatoryPolicies: uniqueUnknown } : {}),
      recommendedPolicyStatus,
      checkedAt,
    };
  }

  /** Creates a `RoutineService` preflight guard hook for wiring into `packages/messaging` / `worker.ts`. */
  createRoutinePreflightGuard() {
    return async (context: {
      routineId: string;
      botId: string | null;
      channelId: string | null;
      scheduledFor: Date;
      now: Date;
    }): Promise<{
      allowed: boolean;
      policyStatus?: TemplatePolicyStatus;
      reason?: string;
      blockingReasons?: string[];
    }> => {
      const result = await this.verifyScheduledRunPreflight({
        entityType: "routine",
        entityId: context.routineId,
        now: context.now,
      });
      return {
        allowed: result.allowed,
        policyStatus: result.recommendedPolicyStatus,
        reason: result.blockingReasons.join(",") || undefined,
        blockingReasons: result.blockingReasons,
      };
    };
  }

  /** Creates a scheduled Outcome preflight guard hook for wiring into `dispatchDueScheduledOutcomes`. */
  createOutcomePreflightGuard() {
    return async (context: {
      outcomeId: string;
      botId: string | null;
      ownerId: string;
      ownerUserId: string | null;
      enterpriseId: string | null;
      scheduledAt: Date | null;
      now: Date;
    }): Promise<{
      allowed: boolean;
      policyStatus?: TemplatePolicyStatus;
      reason?: string;
      blockingReasons?: string[];
    }> => {
      const result = await this.verifyScheduledRunPreflight({
        entityType: "outcome",
        entityId: context.outcomeId,
        now: context.now,
      });
      return {
        allowed: result.allowed,
        policyStatus: result.recommendedPolicyStatus,
        reason: result.blockingReasons.join(",") || undefined,
        blockingReasons: result.blockingReasons,
      };
    };
  }

  async getProvenanceStatus(
    entityType: TemplateEntityType,
    entityId: string
  ): Promise<TemplateProvenanceView> {
    const { enterpriseId } = this.requireEnterpriseSpace();
    const row = await this.prisma.templateProvenance.findUnique({
      where: { entityType_entityId: { entityType, entityId } },
    });
    if (!row || row.spaceId !== enterpriseId) {
      throw new ApiError(404, "template_provenance_not_found", "Template provenance record not found");
    }
    return toProvenanceView(row);
  }

  async listProvenance(filter: {
    entityType?: TemplateEntityType | null;
    entityId?: string | null;
    templateId?: string | null;
    policyStatus?: TemplatePolicyStatus | null;
  } = {}): Promise<TemplateProvenanceView[]> {
    const { enterpriseId } = this.requireEnterpriseSpace();
    const rows = await this.prisma.templateProvenance.findMany({
      where: {
        spaceId: enterpriseId,
        ...(filter.entityType ? { entityType: filter.entityType } : {}),
        ...(filter.entityId ? { entityId: filter.entityId } : {}),
        ...(filter.templateId ? { templateId: filter.templateId } : {}),
        ...(filter.policyStatus ? { policyStatus: filter.policyStatus } : {}),
      },
      orderBy: { updatedAt: "desc" },
    });
    return rows.map(toProvenanceView);
  }

  /**
   * Explicitly resumes a paused template provenance after the owner (or post-handover successor)
   * confirms reauthorization and Hub preflight verifies updated policy compliance (fail-closed).
   */
  async confirmReauthorizationResume(
    entityType: TemplateEntityType,
    entityId: string,
    input: {
      policyVersion?: string | null;
      chargebackProjectId?: string | null;
      environmentId?: string | null;
      approvedPlugins?: string[];
      approvalConfirmed: boolean;
    },
    actor: { userId: string },
    auth?: HubTemplateAuthContext
  ): Promise<TemplateProvenanceView> {
    const { enterpriseId } = this.requireEnterpriseSpace();
    if (!input.approvalConfirmed) {
      throw new ApiError(
        422,
        "reauthorization_incomplete",
        "Explicit approval confirmation is required to resume a paused template entity",
        { missingConditions: ["approvalConfirmed"] }
      );
    }
    const existing = await this.prisma.templateProvenance.findUnique({
      where: { entityType_entityId: { entityType, entityId } },
    });
    if (!existing || existing.spaceId !== enterpriseId) {
      throw new ApiError(404, "template_provenance_not_found", "Template provenance record not found");
    }

    const summary = metadataRecord(existing.reauthSummary);
    if (
      summary.revoked === true &&
      (summary.forceBlockRunning === true || summary.recoverable === false)
    ) {
      throw new ApiError(
        409,
        "template_revoked",
        "Force-revoked template entity cannot be resumed",
        {
          templateId: existing.templateId,
          revokedReason: summary.revokedReason ?? null,
        }
      );
    }

    const hub = this.resolveHubClient();
    if (!hub) {
      throw new ApiError(
        503,
        "hub_unreachable",
        "Enterprise Hub template client is unavailable; cannot verify reauthorization"
      );
    }

    const effectiveChargebackProjectId =
      input.chargebackProjectId?.trim() ||
      (typeof summary.chargebackProjectId === "string" ? summary.chargebackProjectId : null);
    const effectiveApprovedPlugins =
      input.approvedPlugins !== undefined
        ? input.approvedPlugins
        : extractStringArray(summary.approvedPlugins);
    const participantUserIds = extractStringArray(summary.participantUserIds);

    let hubResp: HubTemplatePreflightResponse;
    try {
      hubResp = await hub.preflightCheck(
        {
          enterpriseId,
          entityType,
          entityId,
          templateId: existing.templateId,
          templateVersion: existing.templateVersion,
          localPolicyVersion: existing.policyVersion,
          ownerUserId: actor.userId,
          participantUserIds,
          chargebackProjectId: effectiveChargebackProjectId,
          requiredPluginIds: effectiveApprovedPlugins,
        },
        auth ?? { actorUserId: actor.userId }
      );
    } catch (error) {
      if (error instanceof ApiError && error.status === 503) {
        throw error;
      }
      throw new ApiError(
        503,
        "hub_unreachable",
        "Enterprise Hub preflight verification is unreachable; refusing fail-open resume"
      );
    }

    const unknownMandatoryPolicies = [
      ...(hubResp.unknownMandatoryPolicies ?? []),
      ...findUnknownMandatoryPolicies(hubResp.mandatoryPolicies),
    ];
    const uniqueUnknown = [...new Set(unknownMandatoryPolicies)];

    if (!hubResp.templateNotForceRevoked) {
      throw new ApiError(
        409,
        "template_revoked",
        "Hub reports source template is force-revoked and cannot be resumed",
        {
          templateId: existing.templateId,
          blockingReasons: hubResp.blockingReasons ?? [],
        }
      );
    }
    if (uniqueUnknown.length > 0) {
      throw new ApiError(
        409,
        "unknown_mandatory_policy",
        "Hub requires unknown mandatory policies; refusing resume",
        { unknownMandatoryPolicies: uniqueUnknown }
      );
    }
    if (!hubResp.ownerAndProjectAuthorized || !hubResp.pluginAndDataGrantsValid) {
      throw new ApiError(
        403,
        "reauthorization_denied",
        "Hub preflight denied reauthorization resume",
        {
          ownerAndProjectAuthorized: Boolean(hubResp.ownerAndProjectAuthorized),
          pluginAndDataGrantsValid: Boolean(hubResp.pluginAndDataGrantsValid),
          blockingReasons: hubResp.blockingReasons ?? [],
        }
      );
    }

    const now = new Date();
    // Never trust client-supplied policyVersion; adopt only Hub's authoritative latestMandatoryPolicyVersion.
    const nextPolicyVersion =
      hubResp.latestMandatoryPolicyVersion?.trim() || existing.policyVersion;

    const updated = await this.prisma.$transaction(async (tx) => {
      const next = await tx.templateProvenance.update({
        where: { id: existing.id },
        data: {
          policyVersion: nextPolicyVersion,
          policyStatus: "active",
          lastCheckedAt: now,
          reauthSummary: toJson({
            ...summary,
            ownerId: actor.userId,
            ...(effectiveChargebackProjectId
              ? { chargebackProjectId: effectiveChargebackProjectId }
              : {}),
            ...(input.environmentId ? { environmentId: input.environmentId } : {}),
            ...(input.approvedPlugins ? { approvedPlugins: input.approvedPlugins } : {}),
            reauthorizedBy: actor.userId,
            reauthorizedAt: now.toISOString(),
            pausedReason: null,
          }),
        },
      });
      await appendEvent(tx, "enterprise.template.reauthorized", asUuidOrNull(entityId), {
        entityType,
        entityId,
        templateId: existing.templateId,
        policyVersion: nextPolicyVersion,
        actorUserId: actor.userId,
      });
      return next;
    });

    return toProvenanceView(updated);
  }

  private async pauseInFlightOutcome(
    tx: import("@outcomego/db").Prisma.TransactionClient,
    outcomeId: string,
    policyStatus: TemplatePolicyStatus,
    reason: string,
    now: Date
  ): Promise<boolean> {
    const outcome = await tx.outcome.findUnique({ where: { id: outcomeId } });
    // Never alter accepted/delivered or terminal Outcomes!
    if (!outcome || outcome.acceptedAt != null || TERMINAL_OUTCOME_STATUSES.has(outcome.status)) {
      return false;
    }
    const meta = metadataRecord(outcome.kindMeta);
    await tx.outcome.update({
      where: { id: outcome.id },
      data: {
        status: "paused",
        resumeStatus: outcome.status === "paused" ? outcome.resumeStatus : outcome.status,
        kindMeta: toJson({
          ...meta,
          policyStatus,
          policyPauseReason: reason,
          policyPausedAt: now.toISOString(),
        }),
      },
    });
    await tx.outcomeWorkItem.updateMany({
      where: {
        outcomeId: outcome.id,
        status: { in: [...PAUSABLE_WORK_ITEM_STATUSES] },
      },
      data: {
        status: "paused",
        statusReason: reason,
      },
    });
    return true;
  }

  private async pauseRoutine(
    tx: import("@outcomego/db").Prisma.TransactionClient,
    routineId: string,
    reason: string,
    now: Date
  ): Promise<boolean> {
    const routine = await tx.routine.findUnique({ where: { id: routineId } });
    if (!routine || routine.deletedAt) return false;
    await tx.routine.update({
      where: { id: routine.id },
      data: {
        enabled: false,
        pausedAt: now,
        nextRunAt: null,
        validationError: reason,
      },
    });
    return true;
  }

  private async persistPreflightPause(
    entityType: "routine" | "outcome",
    entityId: string,
    provenanceId: string | null,
    policyStatus: TemplatePolicyStatus,
    blockingReasons: string[],
    now: Date,
    latestTemplateVersion: string | null = null
  ): Promise<void> {
    const reason = blockingReasons.join(",") || policyStatus;
    await this.prisma.$transaction(async (tx) => {
      if (entityType === "routine") {
        await this.pauseRoutine(tx, entityId, reason, now);
      } else {
        await this.pauseInFlightOutcome(tx, entityId, policyStatus, reason, now);
      }
      if (provenanceId) {
        const prov = await tx.templateProvenance.findUnique({ where: { id: provenanceId } });
        if (prov) {
          const summary = metadataRecord(prov.reauthSummary);
          await tx.templateProvenance.update({
            where: { id: prov.id },
            data: {
              policyStatus,
              lastCheckedAt: now,
              reauthSummary: toJson({
                ...summary,
                pausedReason: reason,
                lastPreflightBlockingReasons: blockingReasons,
                ...(latestTemplateVersion &&
                comparePolicyVersions(prov.templateVersion, latestTemplateVersion) < 0
                  ? {
                      optionalUpgradeAvailable: {
                        latestVersion: latestTemplateVersion,
                        advisoryOnly: true,
                        checkedAt: now.toISOString(),
                      },
                    }
                  : {}),
              }),
            },
          });
        }
      }
      await appendEvent(tx, "enterprise.template.preflight_blocked", asUuidOrNull(entityId), {
        entityType,
        entityId,
        policyStatus,
        blockingReasons,
      });
    });
  }
}
