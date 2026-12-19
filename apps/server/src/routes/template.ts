import {
  ApiError,
  TEMPLATE_ENTITY_TYPES,
  TEMPLATE_POLICY_STATUSES,
  type TemplateEntityType,
  type TemplatePolicyStatus,
} from "@outcomego/contracts";
import { assertEnterpriseClientCapabilities } from "../api-auth";
import { json } from "../http";
import { getServerSpaceConfig } from "../space-mode";
import type {
  EnterpriseTemplateActor,
  EnterpriseTemplateServices,
  ExportTemplatePreviewInput,
  ImportRoleTemplateInput,
  InstantiateWorkflowOutcomeInput,
  SubmitEnterpriseTemplateInput,
} from "../services/enterprise-template-service";
import type { HubTemplateDirectiveEvent } from "../services/policy-schedule-guard";
import type { RouteContext } from "./context";

export type { EnterpriseTemplateServices };

export type EnterpriseTemplateRouteContext = RouteContext & {
  enterpriseTemplates?: EnterpriseTemplateServices;
};

export interface InternalEnterpriseTemplateRouteDeps {
  enterpriseTemplates: EnterpriseTemplateServices;
  authorizedInternal: (request: Request) => boolean;
}

const ENTITY_TYPE_SET = new Set<string>(TEMPLATE_ENTITY_TYPES);
const POLICY_STATUS_SET = new Set<string>(TEMPLATE_POLICY_STATUSES);

const parseJsonObject = async (request: Request): Promise<Record<string, unknown>> => {
  const raw = await request.json().catch(() => null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ApiError(400, "invalid_request", "Expected a JSON object body");
  }
  return raw as Record<string, unknown>;
};

const extractBearerToken = (request: Request): string | null => {
  const header = request.headers.get("authorization");
  if (!header) return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
};

const assertEnterpriseTemplateCapabilities = (request: Request): void => {
  assertEnterpriseClientCapabilities(request);
};

const resolveTemplateActor = (context: RouteContext): EnterpriseTemplateActor => {
  const space = getServerSpaceConfig();
  const role =
    context.request.headers.get("x-outcomego-actor-role")?.trim() ||
    context.request.headers.get("x-enterprise-actor-role")?.trim() ||
    null;

  // In required auth mode, only trust the authenticated session userId (never raw identity headers).
  const headerUser =
    context.authMode === "disabled"
      ? context.request.headers.get("x-outcomego-actor-user-id")?.trim() ||
        context.request.headers.get("x-enterprise-user-id")?.trim() ||
        null
      : null;

  const explicitUserId = context.authenticatedUserId?.trim() || headerUser;
  const userId =
    explicitUserId ??
    (context.authMode === "disabled" && space.spaceKind === "enterprise"
      ? space.enterpriseOwnerUserId
      : null);

  if (!userId) {
    throw new ApiError(401, "unauthorized", "Enterprise user identity is required");
  }

  return {
    userId,
    role,
    bearerToken: extractBearerToken(context.request),
  };
};

const normalizeTemplatePath = (path: string): string =>
  path.startsWith("/api/v0/") ? `/api/${path.slice("/api/v0/".length)}` : path;

const resolveServices = (
  context: EnterpriseTemplateRouteContext,
  deps?: EnterpriseTemplateServices
): EnterpriseTemplateServices => {
  const services =
    deps ??
    context.enterpriseTemplates ??
    (context.app as { enterpriseTemplates?: EnterpriseTemplateServices } | undefined)
      ?.enterpriseTemplates;
  if (!services) {
    throw new ApiError(
      503,
      "enterprise_templates_unavailable",
      "Enterprise template services are not mounted on this server"
    );
  }
  return services;
};

/**
 * Authenticated user-facing routes for Spec 017.7 enterprise role templates and Outcome workflow
 * reuse (`/api/enterprise/templates/*` and `/api/v0/enterprise/templates/*`).
 * Strictly disabled in personal mode (`403 enterprise_templates_disabled`).
 */
export async function enterpriseTemplateRoutes(
  context: EnterpriseTemplateRouteContext,
  deps?: EnterpriseTemplateServices
): Promise<Response | undefined> {
  const normalizedPath = normalizeTemplatePath(context.path);
  const isTemplatePath =
    normalizedPath === "/api/enterprise/templates" ||
    normalizedPath.startsWith("/api/enterprise/templates/");
  const isSkillPath =
    normalizedPath === "/api/enterprise/skills" ||
    normalizedPath.startsWith("/api/enterprise/skills/");
  if (!isTemplatePath && !isSkillPath) {
    return undefined;
  }

  const space = getServerSpaceConfig();
  if (space.spaceKind !== "enterprise") {
    throw new ApiError(
      403,
      "enterprise_templates_disabled",
      "Enterprise template routes are disabled in personal space"
    );
  }

  assertEnterpriseTemplateCapabilities(context.request);
  const actor = resolveTemplateActor(context);
  const services = resolveServices(context, deps);
  const { request, url } = context;

  // 0. Spec 017.7.1: Submitter permissions, admitted assets catalog, my submissions, knowledge file upload/download
  if (request.method === "GET" && normalizedPath === "/api/enterprise/templates/permissions") {
    const result = await services.templates.getPermissions(actor);
    return json(result, 200, { "cache-control": "no-store" });
  }

  if (request.method === "GET" && normalizedPath === "/api/enterprise/templates/assets") {
    const rawKind = url.searchParams.get("kind");
    const kind =
      rawKind === "knowledge" || rawKind === "skill" || rawKind === "mcp" || rawKind === "plugin"
        ? rawKind
        : null;
    const result = await services.templates.listEnterpriseAssets({ kind }, actor);
    return json(result, 200, { "cache-control": "no-store" });
  }

  if (request.method === "GET" && normalizedPath === "/api/enterprise/templates/submissions/mine") {
    const result = await services.templates.listMySubmissions(actor);
    return json(result, 200, { "cache-control": "no-store" });
  }

  if (request.method === "POST" && normalizedPath === "/api/enterprise/templates/knowledge-files") {
    const contentType = request.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().includes("multipart/form-data")) {
      throw new ApiError(400, "invalid_request", "Expected multipart/form-data with 'file' field");
    }
    const formData = await request.formData();
    const uploaded = formData.get("file");
    if (!(uploaded instanceof File)) {
      throw new ApiError(400, "invalid_request", "Missing 'file' field in multipart upload");
    }
    const rawAssetId = formData.get("assetId");
    const assetId =
      typeof rawAssetId === "string" && rawAssetId.trim().length > 0 ? rawAssetId.trim() : undefined;
    const result = await services.templates.uploadKnowledgeFile(
      {
        filename: uploaded.name || "knowledge.md",
        mimeType: uploaded.type || "application/octet-stream",
        buffer: Buffer.from(await uploaded.arrayBuffer()),
        assetId,
      },
      actor
    );
    return json(result, 201, { "cache-control": "no-store" });
  }

  const downloadKnowledgeMatch = normalizedPath.match(
    /^\/api\/enterprise\/templates\/knowledge-files\/([^/]+)\/download$/
  );
  if (request.method === "GET" && downloadKnowledgeMatch?.[1]) {
    const dl = await services.templates.downloadKnowledgeFile(
      decodeURIComponent(downloadKnowledgeMatch[1]),
      actor
    );
    const headers: Record<string, string> = {
      "content-type": dl.contentType,
      "cache-control": "no-store",
    };
    if (dl.contentDisposition) headers["content-disposition"] = dl.contentDisposition;
    if (dl.sha256) headers["x-content-sha256"] = dl.sha256;
    return new Response(new Uint8Array(dl.buffer), { status: 200, headers });
  }

  // Enterprise Skill Catalog, One-Click Install / Uninstall & Real-Time Policy Sync (Spec 017.7.1)
  if (request.method === "GET" && normalizedPath === "/api/enterprise/skills/catalog") {
    const result = await services.skills.listCatalog(actor);
    return json(result, 200, { "cache-control": "no-store" });
  }

  if (request.method === "POST" && normalizedPath === "/api/enterprise/skills/sync-policy") {
    const result = await services.policyGuard.pullAndApplyDirectives({
      actorUserId: actor.userId,
      actorRole: actor.role ?? null,
      bearerToken: actor.bearerToken ?? null,
    });
    return json(result, 200, { "cache-control": "no-store" });
  }

  const skillInstallMatch = normalizedPath.match(/^\/api\/enterprise\/skills\/([^/]+)\/install$/);
  if (skillInstallMatch?.[1]) {
    const assetId = decodeURIComponent(skillInstallMatch[1]);
    if (request.method === "POST") {
      const body: Record<string, unknown> = await parseJsonObject(request).catch(() => ({}));
      const scopeType = body.scopeType === "bot" ? "bot" : "workspace";
      const botId = typeof body.botId === "string" ? body.botId : null;
      const result = await services.skills.installSkill(actor, assetId, { scopeType, botId });
      return json(result, 201, { "cache-control": "no-store" });
    }
    if (request.method === "DELETE") {
      const rawScope = url.searchParams.get("scopeType");
      const scopeType = rawScope === "bot" ? "bot" : rawScope === "workspace" ? "workspace" : undefined;
      const botId = url.searchParams.get("botId") || undefined;
      const result = await services.skills.uninstallSkill(actor, assetId, { scopeType, botId });
      return json(result, 200, { "cache-control": "no-store" });
    }
  }

  // 1. Export preview & deterministic sanitization scan
  if (request.method === "POST" && normalizedPath === "/api/enterprise/templates/export-preview") {
    const body = await parseJsonObject(request);
    const result = await services.templates.exportPreview(
      body as unknown as ExportTemplatePreviewInput,
      actor
    );
    return json(result, 200, { "cache-control": "no-store" });
  }

  // 2. Submit confirmed draft to Hub 006 for review (re-runs server-side sanitizer)
  if (request.method === "POST" && normalizedPath === "/api/enterprise/templates/submissions") {
    const body = await parseJsonObject(request);
    const result = await services.templates.submitForReview(
      body as unknown as SubmitEnterpriseTemplateInput,
      actor
    );
    return json(result, 201, { "cache-control": "no-store" });
  }

  // 3. Browse enterprise template catalog
  if (request.method === "GET" && normalizedPath === "/api/enterprise/templates/catalog") {
    const rawKind = url.searchParams.get("templateKind");
    const templateKind =
      rawKind === "enterprise_bot" || rawKind === "outcome_workflow" ? rawKind : null;
    const result = await services.templates.listCatalog(
      { templateKind, query: url.searchParams.get("q") },
      actor
    );
    return json(result, 200, { "cache-control": "no-store" });
  }

  // 4. Pull & apply mandatory policy / revocation / version directives from Hub 006
  if (request.method === "POST" && normalizedPath === "/api/enterprise/templates/directives/pull") {
    const rawBody = await request.json().catch(() => ({}));
    const afterDirectiveId =
      rawBody && typeof rawBody === "object" && typeof (rawBody as { afterDirectiveId?: unknown }).afterDirectiveId === "string"
        ? (rawBody as { afterDirectiveId: string }).afterDirectiveId
        : null;
    const result = await services.policyGuard.pullAndApplyDirectives(
      {
        actorUserId: actor.userId,
        actorRole: actor.role ?? null,
        bearerToken: actor.bearerToken ?? null,
      },
      afterDirectiveId
    );
    return json(result, 200, { "cache-control": "no-store" });
  }

  // 5. Query provenance list
  if (request.method === "GET" && normalizedPath === "/api/enterprise/templates/provenance") {
    const rawEntityType = url.searchParams.get("entityType");
    const entityType =
      rawEntityType && ENTITY_TYPE_SET.has(rawEntityType)
        ? (rawEntityType as TemplateEntityType)
        : null;
    const rawPolicyStatus = url.searchParams.get("policyStatus");
    const policyStatus =
      rawPolicyStatus && POLICY_STATUS_SET.has(rawPolicyStatus)
        ? (rawPolicyStatus as TemplatePolicyStatus)
        : null;
    const items = await services.policyGuard.listProvenance({
      entityType,
      entityId: url.searchParams.get("entityId"),
      templateId: url.searchParams.get("templateId"),
      policyStatus,
    });
    return json({ items }, 200, { "cache-control": "no-store" });
  }

  // 6. Query single provenance status or confirm reauthorization resume
  const provenanceMatch = normalizedPath.match(
    /^\/api\/enterprise\/templates\/provenance\/([^/]+)\/([^/]+)(?:\/(reauthorize))?$/
  );
  if (provenanceMatch?.[1] && provenanceMatch[2]) {
    const rawType = decodeURIComponent(provenanceMatch[1]);
    if (!ENTITY_TYPE_SET.has(rawType)) {
      throw new ApiError(400, "invalid_request", `Invalid entityType '${rawType}'`);
    }
    const entityType = rawType as TemplateEntityType;
    const entityId = decodeURIComponent(provenanceMatch[2]);
    const action = provenanceMatch[3];
    if (request.method === "GET" && !action) {
      const provenance = await services.policyGuard.getProvenanceStatus(entityType, entityId);
      return json({ provenance }, 200, { "cache-control": "no-store" });
    }
    if (request.method === "POST" && action === "reauthorize") {
      const body = await parseJsonObject(request);
      const provenance = await services.policyGuard.confirmReauthorizationResume(
        entityType,
        entityId,
        {
          chargebackProjectId:
            typeof body.chargebackProjectId === "string" ? body.chargebackProjectId : null,
          environmentId: typeof body.environmentId === "string" ? body.environmentId : null,
          approvedPlugins: Array.isArray(body.approvedPlugins)
            ? body.approvedPlugins.filter((p): p is string => typeof p === "string")
            : undefined,
          approvalConfirmed: body.approvalConfirmed === true,
        },
        actor
      );
      return json({ provenance }, 200, { "cache-control": "no-store" });
    }
  }

  // 7. Import role template as a brand-new independent Bot
  const importBotMatch = normalizedPath.match(
    /^\/api\/enterprise\/templates\/([^/]+)\/import-bot$/
  );
  if (request.method === "POST" && importBotMatch?.[1]) {
    const body = await parseJsonObject(request);
    const result = await services.templates.importRoleTemplateAsBot(
      decodeURIComponent(importBotMatch[1]),
      body as unknown as ImportRoleTemplateInput,
      actor
    );
    return json(result, 201, { "cache-control": "no-store" });
  }

  // 8. Instantiate workflow template into a brand-new Outcome with mandatory reauthorization
  const instantiateMatch = normalizedPath.match(
    /^\/api\/enterprise\/templates\/([^/]+)\/instantiate-outcome$/
  );
  if (request.method === "POST" && instantiateMatch?.[1]) {
    const body = await parseJsonObject(request);
    const result = await services.templates.instantiateWorkflowOutcome(
      decodeURIComponent(instantiateMatch[1]),
      body as unknown as InstantiateWorkflowOutcomeInput,
      actor
    );
    return json(result, 201, { "cache-control": "no-store" });
  }

  return undefined;
}

/**
 * Internal Hub-authenticated directive delivery endpoint (`/api/internal/templates/directives`).
 * Allows Hub 006 to push version/revocation/mandatory policy directives directly to an employee instance.
 */
export async function internalEnterpriseTemplateRoutes(
  context: Pick<RouteContext, "request" | "path">,
  deps: InternalEnterpriseTemplateRouteDeps
): Promise<Response | undefined> {
  const normalizedPath = normalizeTemplatePath(context.path);
  if (normalizedPath !== "/api/internal/templates/directives") return undefined;

  const space = getServerSpaceConfig();
  if (space.spaceKind !== "enterprise") {
    throw new ApiError(
      403,
      "enterprise_templates_disabled",
      "Internal enterprise template routes are disabled in personal space"
    );
  }
  if (!deps.authorizedInternal(context.request)) {
    throw new ApiError(401, "unauthorized", "Internal authorization required");
  }
  if (context.request.method === "POST") {
    const body = await parseJsonObject(context.request);
    const result = await deps.enterpriseTemplates.policyGuard.applyDirective(
      body as unknown as HubTemplateDirectiveEvent
    );
    return json(result, 200, { "cache-control": "no-store" });
  }
  return undefined;
}
