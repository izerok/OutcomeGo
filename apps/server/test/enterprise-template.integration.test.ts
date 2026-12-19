import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ApiError,
  MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES,
  type DelegationScope,
  type EnterpriseDirectoryEntry,
  type OutcomeWorkflowTemplateV1,
} from "@outcomego/contracts";
import { createPrismaClient, type PrismaClient } from "@outcomego/db";
import {
  AgentDataStore,
  AgentMessaging,
  dispatchDueScheduledOutcomes,
  RoutineService,
} from "@outcomego/messaging";
import type { PgBoss } from "pg-boss";
import { errorResponse } from "../src/http";
import type { RouteContext } from "../src/routes/context";
import {
  enterpriseTemplateRoutes,
  internalEnterpriseTemplateRoutes,
} from "../src/routes/template";
import { BotService } from "../src/services/bot-service";
import { EnterpriseChannelService } from "../src/services/enterprise-channel-service";
import type {
  EnterpriseHubCollabGateway,
  HubAutoAcceptPolicy,
  HubChannelMessageItem,
  HubChannelSyncResponse,
  HubCreateDelegationPayload,
  HubCreateDelegationResponse,
  HubDecideDelegationPayload,
  HubDecideDelegationResponse,
  HubDelegationAcceptancePayload,
  HubDelegationAcceptanceResponse,
  HubDelegationDeliveryPayload,
  HubDelegationProgressPayload,
  HubForwardDelegationPayload,
  HubForwardDelegationResponse,
  HubHandoverManifestFetchResponse,
  HubRevocationAbortAckPayload,
} from "../src/services/enterprise-hub-collab-client";
import {
  createEnterpriseHubTemplateClient,
  createEnterpriseTemplateServices,
  type EnterpriseHubTemplateGateway,
  type EnterpriseTemplateServices,
} from "../src/services/enterprise-template-service";
import { OutcomeDelegationService } from "../src/services/outcome-delegation-service";
import { OutcomeHandoverManifestService } from "../src/services/outcome-handover-manifest-service";
import { extractAcceptedOutcomeWorkflowBlueprint } from "../src/services/outcome-plan-service";
import type {
  HubTemplateCatalogItem,
  HubTemplateDirectiveEvent,
  HubTemplateInstantiationCheckResponse,
  HubTemplatePreflightRequest,
  HubTemplatePreflightResponse,
  HubTemplateSubmitPayload,
  HubTemplateSubmitResponse,
} from "../src/services/policy-schedule-guard";
import { sanitizeTemplatePayload } from "../src/services/template-sanitizer";

const databaseUrl = process.env.OUTCOMEGO_TEST_DATABASE_URL;

const ENV_KEYS = [
  "OUTCOMEGO_SERVER_KIND",
  "OUTCOMEGO_ENTERPRISE_ID",
  "OUTCOMEGO_ENTERPRISE_NAME",
  "OUTCOMEGO_HUB_URL",
  "OUTCOMEGO_INSTANCE_ID",
  "OUTCOMEGO_HUB_INSTANCE_TOKEN",
  "OUTCOMEGO_ENTERPRISE_OWNER_USER_ID",
  "OUTCOMEGO_ENTERPRISE_SENSITIVE_TERMS",
] as const;

const savedEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) savedEnv[key] = process.env[key];

const restoreEnv = () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
};

const setEnterpriseEnv = (ownerUserId = "user_zhangsan", enterpriseId = "ent_acme_0177") => {
  restoreEnv();
  process.env.OUTCOMEGO_SERVER_KIND = "enterprise_employee_instance";
  process.env.OUTCOMEGO_ENTERPRISE_ID = enterpriseId;
  process.env.OUTCOMEGO_ENTERPRISE_NAME = "Acme Corp";
  process.env.OUTCOMEGO_HUB_URL = "https://hub.acme.example";
  process.env.OUTCOMEGO_INSTANCE_ID = `inst_${ownerUserId}`;
  process.env.OUTCOMEGO_HUB_INSTANCE_TOKEN = "hub-secret-token";
  process.env.OUTCOMEGO_ENTERPRISE_OWNER_USER_ID = ownerUserId;
  process.env.OUTCOMEGO_ENTERPRISE_SENSITIVE_TERMS = "ACME-SECRET-CLIENT,ProjectFalcon";
};

const setPersonalEnv = () => {
  restoreEnv();
  delete process.env.OUTCOMEGO_SERVER_KIND;
  delete process.env.OUTCOMEGO_ENTERPRISE_ID;
  delete process.env.OUTCOMEGO_HUB_URL;
  delete process.env.OUTCOMEGO_ENTERPRISE_OWNER_USER_ID;
  delete process.env.OUTCOMEGO_ENTERPRISE_SENSITIVE_TERMS;
};

class MockHubTemplateGateway implements EnterpriseHubTemplateGateway {
  unreachable = false;
  submissions: HubTemplateSubmitPayload[] = [];
  catalog: HubTemplateCatalogItem[] = [];
  templates = new Map<string, HubTemplateInstantiationCheckResponse>();
  directives: HubTemplateDirectiveEvent[] = [];
  latestMandatoryPolicyVersion = "1";
  preflightHandler: (
    input: HubTemplatePreflightRequest
  ) => HubTemplatePreflightResponse = (input) => ({
    allowed: true,
    ownerAndProjectAuthorized: true,
    pluginAndDataGrantsValid: true,
    templateNotForceRevoked: true,
    policyVersionCurrent: true,
    latestMandatoryPolicyVersion: this.latestMandatoryPolicyVersion,
    blockingReasons: [],
    recommendedPolicyStatus: "active",
    checkedAt: new Date().toISOString(),
  });

  private assertReachable() {
    if (this.unreachable) {
      throw new ApiError(503, "hub_unreachable", "Simulated Hub 006 network outage");
    }
  }

  async submitForReview(payload: HubTemplateSubmitPayload): Promise<HubTemplateSubmitResponse> {
    this.assertReachable();
    this.submissions.push(payload);
    return {
      submissionId: `sub_${this.submissions.length}`,
      templateId: `tpl_submitted_${this.submissions.length}`,
      status: "pending_review",
      digest: payload.digest,
      submittedAt: new Date().toISOString(),
    };
  }

  async listCatalog(query: {
    templateKind?: "enterprise_bot" | "outcome_workflow" | null;
    query?: string | null;
  }) {
    this.assertReachable();
    const items = this.catalog.filter((item) => {
      if (query.templateKind && item.templateKind !== query.templateKind) return false;
      if (query.query && !item.title.toLowerCase().includes(query.query.toLowerCase())) return false;
      return true;
    });
    return {
      items,
      latestMandatoryPolicyVersion: this.latestMandatoryPolicyVersion,
      policyState: "active",
    };
  }

  async instantiationCheck(input: {
    templateId: string;
    templateVersion?: string | null;
  }): Promise<HubTemplateInstantiationCheckResponse> {
    this.assertReachable();
    const key = input.templateVersion
      ? `${input.templateId}@${input.templateVersion}`
      : input.templateId;
    const found = this.templates.get(key) ?? this.templates.get(input.templateId);
    if (!found) {
      throw new ApiError(404, "template_not_found", `Template ${key} not found`);
    }
    return found;
  }

  async preflightCheck(input: HubTemplatePreflightRequest): Promise<HubTemplatePreflightResponse> {
    this.assertReachable();
    return this.preflightHandler(input);
  }

  async pullDirectives() {
    this.assertReachable();
    return {
      directives: [...this.directives],
      latestMandatoryPolicyVersion: this.latestMandatoryPolicyVersion,
      cursor: this.directives.at(-1)?.directiveId ?? null,
    };
  }
}

class MockHubCollabGateway implements EnterpriseHubCollabGateway {
  delegationCounter = 0;
  createdDelegations: HubCreateDelegationPayload[] = [];
  hostedManifests = new Map<string, unknown>();

  async listDirectory(): Promise<{ entries: EnterpriseDirectoryEntry[]; policyState?: string }> {
    return {
      entries: [
        {
          userId: "user_wangwu",
          displayName: "Wang Wu",
          department: "Finance",
          role: "member",
          projectIds: ["proj_monthly_ops"],
          delegatable: true,
          controllableBot: false,
        },
      ],
      policyState: "active",
    };
  }
  async listChannels() {
    return { channels: [] };
  }
  async syncChannelMessages(): Promise<HubChannelSyncResponse> {
    throw new Error("not implemented");
  }
  async postChannelMessage(): Promise<HubChannelMessageItem> {
    throw new Error("not implemented");
  }
  async createDelegation(payload: HubCreateDelegationPayload): Promise<HubCreateDelegationResponse> {
    this.delegationCounter += 1;
    this.createdDelegations.push(payload);
    return {
      hubDelegationId: `hub_del_${this.delegationCounter}`,
      originInitiatorUserId: payload.originInitiatorUserId,
      originOutcomeRef: payload.originOutcomeRef,
      originScopeCeiling: payload.scope,
      effectiveScope: payload.scope,
      status: "pending_acceptance",
    };
  }
  async decideDelegation(_p: HubDecideDelegationPayload): Promise<HubDecideDelegationResponse> {
    throw new Error("not implemented");
  }
  async forwardDelegation(_p: HubForwardDelegationPayload): Promise<HubForwardDelegationResponse> {
    throw new Error("not implemented");
  }
  async submitProgress(_p: HubDelegationProgressPayload) {
    return { accepted: true };
  }
  async submitDelivery(_p: HubDelegationDeliveryPayload) {
    return { accepted: true, deliveryVersion: 1 };
  }
  async acceptOrReworkDelegation(
    _p: HubDelegationAcceptancePayload
  ): Promise<HubDelegationAcceptanceResponse> {
    throw new Error("not implemented");
  }
  async getAutoAcceptPolicy(): Promise<HubAutoAcceptPolicy> {
    return { enterpriseAllowed: false, allowedMaxRiskLevel: "none" };
  }
  async syncAutoAcceptRule() {
    return { hubRuleId: "hub_rule_1", enterpriseAllowed: false };
  }
  async syncHandoverManifest(input: { payload: { outcomeRef: string; manifestRevision: number }; deliveryKey: string }) {
    this.hostedManifests.set(input.payload.outcomeRef, input.payload);
    return { synced: true, manifestRevision: input.payload.manifestRevision, syncedAt: new Date().toISOString() };
  }
  async fetchHandoverManifest(): Promise<HubHandoverManifestFetchResponse> {
    throw new Error("not implemented");
  }
  async ackRevocationAbort(_p: HubRevocationAbortAckPayload) {
    return { acknowledged: true };
  }
  async pollCollabEvents() {
    return { events: [] };
  }
}

const makeRouteRequest = async (
  services: EnterpriseTemplateServices,
  method: string,
  path: string,
  options: {
    userId?: string;
    body?: unknown;
    capabilities?: string | null;
  } = {}
): Promise<{ status: number; body: Record<string, unknown> }> => {
  const url = new URL(`http://127.0.0.1:8787${path}`);
  const headers = new Headers();
  if (options.userId) headers.set("x-outcomego-actor-user-id", options.userId);
  if (options.capabilities === undefined) {
    headers.set("x-outcomego-client-capabilities", MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES.join(","));
  } else if (options.capabilities !== null) {
    headers.set("x-outcomego-client-capabilities", options.capabilities);
  }
  if (options.body !== undefined) headers.set("content-type", "application/json");
  const request = new Request(url.toString(), {
    method,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const ctx = {
    app: {} as never,
    request,
    url,
    path: url.pathname,
    authMode: "disabled" as const,
    authenticatedSessionId: null,
    authenticatedUserId: options.userId ?? null,
    enterpriseTemplates: services,
  } as RouteContext & { enterpriseTemplates: EnterpriseTemplateServices };

  try {
    const response = await enterpriseTemplateRoutes(ctx, services);
    if (!response) return { status: 404, body: { error: "not_found" } };
    return {
      status: response.status,
      body: (await response.json()) as Record<string, unknown>,
    };
  } catch (error) {
    const response = errorResponse(error);
    return {
      status: response.status,
      body: (await response.json()) as Record<string, unknown>,
    };
  }
};

describe.skipIf(!databaseUrl)("Spec 017.7 enterprise templates & policy schedule guard integration", () => {
  let prisma: PrismaClient;
  let tempDir: string;
  let agentData: AgentDataStore;
  let messaging: AgentMessaging;
  let bots: BotService;
  let hubTemplates: MockHubTemplateGateway;
  let hubCollab: MockHubCollabGateway;
  let delegations: OutcomeDelegationService;
  let services: EnterpriseTemplateServices;
  const fakeBoss = {
    send: async () => randomUUID(),
  } as unknown as PgBoss;
  const fakeComputerFetch = async () => new Response("{}", { status: 200 });

  beforeAll(async () => {
    prisma = createPrismaClient(databaseUrl!);
    tempDir = await mkdtemp(join(tmpdir(), "outcomego-0177-test-"));
    agentData = new AgentDataStore(prisma, { root: tempDir, workspaceRoot: tempDir });
    messaging = new AgentMessaging(prisma, fakeBoss, agentData);
    bots = new BotService(prisma, fakeBoss, tempDir, fakeComputerFetch, agentData, messaging);
    hubTemplates = new MockHubTemplateGateway();
    hubCollab = new MockHubCollabGateway();

    const channels = new EnterpriseChannelService(prisma, hubCollab);
    const manifests = new OutcomeHandoverManifestService(prisma, hubCollab);
    delegations = new OutcomeDelegationService(prisma, hubCollab, manifests, {
      computerFetch: fakeComputerFetch,
      enterpriseChannels: channels,
    });

    services = createEnterpriseTemplateServices({
      prisma,
      bots,
      delegations,
      resolveHubClient: () => hubTemplates,
    });
  });

  afterEach(() => {
    restoreEnv();
    hubTemplates.unreachable = false;
    hubTemplates.directives = [];
    hubTemplates.latestMandatoryPolicyVersion = "1";
    hubTemplates.preflightHandler = () => ({
      allowed: true,
      ownerAndProjectAuthorized: true,
      pluginAndDataGrantsValid: true,
      templateNotForceRevoked: true,
      policyVersionCurrent: true,
      latestMandatoryPolicyVersion: hubTemplates.latestMandatoryPolicyVersion,
      blockingReasons: [],
      recommendedPolicyStatus: "active",
      checkedAt: new Date().toISOString(),
    });
  });

  afterAll(async () => {
    restoreEnv();
    // Remove fixture outcomes before deleting bots, which nulls the outcome owner reference.
    const bots = await prisma.bot.findMany({ where: { defaultDirectory: tempDir }, select: { id: true } });
    const ids = bots.map(bot => bot.id);
    await prisma.outcome.deleteMany({ where: { botId: { in: ids } } });
    await prisma.bot.deleteMany({ where: { id: { in: ids } } });
    await prisma.channel.deleteMany({ where: { directKey: { in: ids.map(id => `bot:${id}`) } } });
    await prisma.$disconnect();
    await rm(tempDir, { recursive: true, force: true });
  });

  const createEnterpriseBotRow = async (ownerUserId: string, name: string, extra: Record<string, unknown> = {}) => {
    const botId = randomUUID();
    const convId = randomUUID();
    const channelId = randomUUID();
    await prisma.bot.create({
      data: {
        id: botId,
        name,
        description: `${name} description`,
        defaultDirectory: tempDir,
        status: "active",
        spaceType: "enterprise",
        enterpriseId: "ent_acme_0177",
        ownerUserId,
        enterpriseLifecycleStatus: "active",
        conversation: { create: { id: convId } },
        ...extra,
      },
    });
    await prisma.channel.create({
      data: {
        id: channelId,
        kind: "bot_dm",
        name,
        directKey: `bot:${botId}`,
        members: { create: { botId, ordinal: 0 } },
      },
    });
    return { botId, convId, channelId };
  };

  test("S7-1: blocks unaccepted Outcomes, secrets, local/intranet paths, PII, DAG cycles, and unadmitted plugins; submits clean blueprint idempotently", async () => {
    setEnterpriseEnv("user_zhangsan");
    const { botId } = await createEnterpriseBotRow("user_zhangsan", "Ops Assistant", {
      inferenceProvider: "openai",
      inferenceModel: "gpt-4.1",
      inferenceReasoning: "high",
    });

    // 1. Unaccepted Outcome (acceptedAt == null) must be rejected everywhere.
    const draftOutcomeId = randomUUID();
    const draftRevId = randomUUID();
    await prisma.outcome.create({
      data: {
        id: draftOutcomeId,
        ownerId: "user_zhangsan",
        ownerUserId: "user_zhangsan",
        enterpriseId: "ent_acme_0177",
        botId,
        title: "Unaccepted Monthly Draft",
        description: "Still in progress",
        status: "running",
        acceptedAt: null,
      },
    });
    await prisma.outcomeContractRevision.create({
      data: {
        id: draftRevId,
        outcomeId: draftOutcomeId,
        revision: 1,
        status: "approved",
        goal: ["Draft goal"],
        boundaries: { included: ["Draft report"], excluded: [] },
        executionBotId: botId,
        contentHash: "hash-draft",
        createdBy: "owner:user_zhangsan",
      },
    });
    await prisma.outcome.update({
      where: { id: draftOutcomeId },
      data: { currentRevisionId: draftRevId },
    });

    await expect(
      extractAcceptedOutcomeWorkflowBlueprint(prisma, draftOutcomeId)
    ).rejects.toMatchObject({ code: "outcome_not_accepted" });

    const unacceptedPreview = await makeRouteRequest(
      services,
      "POST",
      "/api/v0/enterprise/templates/export-preview",
      {
        userId: "user_zhangsan",
        body: { sourceType: "outcome", sourceId: draftOutcomeId },
      }
    );
    expect(unacceptedPreview.status).toBe(200);
    expect(unacceptedPreview.body.canSubmit).toBe(false);
    const unacceptedReport = unacceptedPreview.body.sanitizationReport as {
      blockers: Array<{ code: string }>;
    };
    expect(unacceptedReport.blockers.some((b) => b.code === "outcome_not_accepted")).toBe(true);

    // 2. Accepted Outcome with dirty secrets, local paths, PII, historical approvals, budget, and blocked plugin.
    const acceptedOutcomeId = randomUUID();
    const acceptedRevId = randomUUID();
    const criterionId = randomUUID();
    await prisma.outcome.create({
      data: {
        id: acceptedOutcomeId,
        ownerId: "user_zhangsan",
        ownerUserId: "user_zhangsan",
        enterpriseId: "ent_acme_0177",
        botId,
        title: "Monthly Ops Report for ACME-SECRET-CLIENT",
        description:
          "Read /Users/zhangsan/secret.xlsx from 10.255.0.45 with sk-live-secretkey1234567890 and mail alice@client.com or 13812345678",
        status: "accepted",
        acceptedAt: new Date(),
        kindMeta: {
          requiredPlugins: [{ pluginId: "codex-host" }],
        },
      },
    });
    await prisma.outcomeContractRevision.create({
      data: {
        id: acceptedRevId,
        outcomeId: acceptedOutcomeId,
        revision: 1,
        status: "approved",
        goal: ["Produce monthly report with ghp_1234567890abcdefghijklmno"],
        boundaries: { included: ["Monthly summary"], excluded: [] },
        budget: { maxUsd: 500 },
        executionBotId: botId,
        contentHash: "hash-accepted",
        createdBy: "owner:user_zhangsan",
        approvedBy: "user_zhangsan",
        approvedAt: new Date(),
        approvalProof: { signature: "old-proof" },
        plan: {
          tasks: [
            {
              key: "collect",
              title: "Collect",
              instructions: "Use xoxb_1234567890abcd and postgres://admin:superpass@192.168.1.9:5432/prod",
              botId,
              covers: [criterionId],
              nature: "deliverable",
            },
          ],
        },
      },
    });
    await prisma.outcomeAcceptanceCriterion.create({
      data: {
        id: criterionId,
        contractRevisionId: acceptedRevId,
        ordinal: 1,
        statement: "Deliver accurate report",
        required: true,
        verificationMethod: "human_review",
        evidenceRequired: true,
      },
    });
    const acceptedWorkItemId = randomUUID();
    await prisma.outcomeWorkItem.create({
      data: {
        id: acceptedWorkItemId,
        outcomeId: acceptedOutcomeId,
        contractRevisionId: acceptedRevId,
        planKey: "step_1",
        ordinal: 1,
        title: "Collect monthly metrics",
        instructions: "Collect monthly ops metrics",
        executorType: "agent",
        botId,
        status: "completed",
      },
    });
    await prisma.outcomeOutput.create({
      data: {
        outcomeId: acceptedOutcomeId,
        workItemId: acceptedWorkItemId,
        kind: "final_result",
        title: "Old March Report",
        content: "Historical deliverable",
        dedupeKey: `final:${acceptedWorkItemId}`,
      },
    });
    await prisma.outcome.update({
      where: { id: acceptedOutcomeId },
      data: { currentRevisionId: acceptedRevId },
    });

    const dirtyPreview = await services.templates.exportPreview(
      { sourceType: "outcome", sourceId: acceptedOutcomeId },
      { userId: "user_zhangsan" }
    );
    expect(dirtyPreview.canSubmit).toBe(false);
    expect(dirtyPreview.sanitizationReport.strippedFields).toContain("contractRevision.approvedBy");
    expect(dirtyPreview.sanitizationReport.strippedFields).toContain("contractRevision.approvalProof");
    expect(dirtyPreview.sanitizationReport.strippedFields).toContain("contractRevision.budget");
    expect(dirtyPreview.sanitizationReport.strippedFields).toContain("contractRevision.executionBotId");
    expect(dirtyPreview.sanitizationReport.strippedFields).toContain("outcome.outputs");

    const blockerCodes = new Set(dirtyPreview.sanitizationReport.blockers.map((b) => b.code));
    expect(blockerCodes.has("local_path_macos")).toBe(true);
    expect(blockerCodes.has("intranet_ip_10")).toBe(true);
    expect(blockerCodes.has("intranet_ip_192_168")).toBe(true);
    expect(blockerCodes.has("secret_openai_or_sk_key")).toBe(true);
    expect(blockerCodes.has("secret_github_token")).toBe(true);
    expect(blockerCodes.has("secret_slack_token")).toBe(true);
    expect(blockerCodes.has("secret_connection_string_password")).toBe(true);
    expect(blockerCodes.has("pii_email_address")).toBe(true);
    expect(blockerCodes.has("pii_mobile_phone")).toBe(true);
    expect(blockerCodes.has("sensitive_term_detected")).toBe(true);
    expect(blockerCodes.has("unadmitted_custom_plugin")).toBe(true);

    // 3. Direct sanitizer check for DAG cycle, Windows path, AKIA, JWT, PEM, Bearer, ID card, bank card.
    const cyclicScan = sanitizeTemplatePayload(
      {
        schemaVersion: "1",
        templateKind: "outcome_workflow",
        title: "Cyclic Workflow",
        summary:
          "C:\\Users\\admin\\doc.txt AKIAIOSFODNN7EXAMPLE Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456 -----BEGIN RSA PRIVATE KEY----- 110105199001011234 6222021234567890123",
        goalTemplate: { objective: "Test", deliverables: ["Report"] },
        criteriaTemplates: [
          {
            ordinal: 1,
            statement: "Done",
            required: true,
            verificationMethod: "human_review",
            evidenceRequired: true,
          },
        ],
        roleSlots: [{ slotKey: "role_primary", roleName: "Lead", collaborationMode: "self" }],
        taskTemplates: [
          {
            planKey: "a",
            title: "Task A",
            instructions: "Do A",
            roleSlotKey: "role_primary",
            executorType: "agent",
            dependsOn: ["b"],
            covers: [1],
          },
          {
            planKey: "b",
            title: "Task B",
            instructions: "Do B",
            roleSlotKey: "role_primary",
            executorType: "agent",
            dependsOn: ["a"],
            covers: [1],
          },
        ],
      },
      { templateKind: "outcome_workflow" }
    );
    expect(cyclicScan.canSubmit).toBe(false);
    const cyclicCodes = new Set(cyclicScan.report.blockers.map((b) => b.code));
    expect(cyclicCodes.has("workflow_dag_cycle")).toBe(true);
    expect(cyclicCodes.has("local_path_windows")).toBe(true);
    expect(cyclicCodes.has("secret_aws_access_key")).toBe(true);
    expect(cyclicCodes.has("secret_jwt_token")).toBe(true);
    expect(cyclicCodes.has("secret_pem_private_key")).toBe(true);
    expect(cyclicCodes.has("secret_bearer_token")).toBe(true);
    expect(cyclicCodes.has("pii_id_card")).toBe(true);
    expect(cyclicCodes.has("pii_bank_account")).toBe(true);

    // 4. Server-side re-scan blocks tampered submission even if client bypasses preview.
    const tamperedResp = await makeRouteRequest(
      services,
      "POST",
      "/api/v0/enterprise/templates/submissions",
      {
        userId: "user_zhangsan",
        body: {
          clientRequestId: "submit-tampered-001",
          sourceType: "outcome",
          sourceId: acceptedOutcomeId,
          confirmedDraft: dirtyPreview.draft,
        },
      }
    );
    expect(tamperedResp.status).toBe(422);
    expect((tamperedResp.body.error as { code?: string })?.code).toBe("template_sanitization_blocked");

    // 5. Clean draft submits successfully and replays idempotently.
    const cleanDraft: OutcomeWorkflowTemplateV1 = {
      schemaVersion: "1",
      templateKind: "outcome_workflow",
      title: "Monthly Operating Report",
      summary: "Standard monthly operating report workflow using workspace placeholders.",
      goalTemplate: {
        objective: "Compile monthly operating KPIs and variance commentary",
        deliverables: ["Executive summary markdown", "KPI variance table"],
      },
      criteriaTemplates: [
        {
          ordinal: 1,
          statement: "All KPI variances reconciled against ledger",
          required: true,
          verificationMethod: "human_review",
          evidenceRequired: true,
        },
      ],
      roleSlots: [{ slotKey: "role_primary", roleName: "Ops Analyst", collaborationMode: "self" }],
      taskTemplates: [
        {
          planKey: "collect",
          title: "Collect KPIs",
          instructions: "Aggregate approved monthly metrics from workspace folder.",
          roleSlotKey: "role_primary",
          executorType: "agent",
          dependsOn: [],
          covers: [1],
        },
      ],
    };

    const submit1 = await makeRouteRequest(
      services,
      "POST",
      "/api/v0/enterprise/templates/submissions",
      {
        userId: "user_zhangsan",
        body: {
          clientRequestId: "submit-clean-ops-001",
          sourceType: "outcome",
          sourceId: acceptedOutcomeId,
          confirmedDraft: cleanDraft,
        },
      }
    );
    expect(submit1.status).toBe(201);
    expect(submit1.body.status).toBe("pending_review");
    expect(typeof submit1.body.digest).toBe("string");

    const submitReplay = await makeRouteRequest(
      services,
      "POST",
      "/api/v0/enterprise/templates/submissions",
      {
        userId: "user_zhangsan",
        body: {
          clientRequestId: "submit-clean-ops-001",
          sourceType: "outcome",
          sourceId: acceptedOutcomeId,
          confirmedDraft: cleanDraft,
        },
      }
    );
    expect(submitReplay.status).toBe(201);
    expect(submitReplay.body.submissionId).toBe(submit1.body.submissionId);
    expect(hubTemplates.submissions.length).toBe(1);
  });

  test("S7-2: Zhang San & Li Si import the same role template into independent Bots, strip personal model bindings, and isolate SavedSkills without overwriting employee's own skill", async () => {
    setEnterpriseEnv("user_zhangsan");

    // Pre-existing employee-owned global SavedSkill with the exact same name as template skill.
    const existingOwnSkill = await prisma.savedSkill.create({
      data: {
        botId: null,
        slug: "employee-own-monthly-ops",
        name: "Monthly Ops Analysis",
        description: "Employee custom private workflow",
        body: "ORIGINAL_EMPLOYEE_CUSTOM_SKILL_BODY",
      },
    });

    hubTemplates.templates.set("tpl_ops_bot@1", {
      allowed: true,
      revoked: false,
      audienceAllowed: true,
      templateId: "tpl_ops_bot",
      templateVersion: "1",
      templateKind: "enterprise_bot",
      policyVersion: "1",
      payload: {
        schemaVersion: "1",
        templateKind: "enterprise_bot",
        inferenceProvider: "openai",
        inferenceModel: "gpt-4.1-mini",
        inferenceReasoning: "high",
        budget: { monthlyUsd: 999 },
        price: 12.5,
        profile: {
          name: "Ops Role Assistant",
          title: "Enterprise Ops Helper",
          description: "Standardized enterprise ops assistant",
        },
        instructions: "Follow enterprise SOP strictly.",
        memory: [
          { kind: "profile", content: "Always format KPI tables in Markdown." },
          { kind: "log", content: "[note] Zhang San personal coffee preference" },
        ],
        skills: [
          {
            name: "Monthly Ops Analysis",
            description: "Enterprise standardized monthly analysis skill",
            content: "ENTERPRISE_TEMPLATE_SKILL_V1_BODY",
          },
        ],
        routines: [
          {
            slug: "monthly-kpi-check",
            name: "Monthly KPI Check",
            description: "Check monthly KPIs",
            content: "Review KPI dashboard every 1st of month.",
            inferenceModel: "claude-sonnet-4",
          },
        ],
        requiredPlugins: [{ pluginId: "slack-enterprise", scopeHint: "read:channels" }],
      },
    });

    const pluginConnsBefore = await prisma.pluginConnection.count();

    // Zhang San imports tpl_ops_bot@1
    const zhangImport = await makeRouteRequest(
      services,
      "POST",
      "/api/v0/enterprise/templates/tpl_ops_bot/import-bot",
      {
        userId: "user_zhangsan",
        body: { clientRequestId: "import-bot-zhangsan-001", templateVersion: "1" },
      }
    );
    expect(zhangImport.status).toBe(201);
    const zhangBotId = String(zhangImport.body.botId);
    expect(zhangImport.body.ownerUserId).toBe("user_zhangsan");
    const ignoredFields = zhangImport.body.ignoredFields as string[];
    expect(ignoredFields).toContain("inferenceProvider");
    expect(ignoredFields).toContain("inferenceModel");
    expect(ignoredFields).toContain("inferenceReasoning");
    expect(ignoredFields).toContain("budget");
    expect(ignoredFields).toContain("price");
    expect(JSON.stringify(zhangImport.body)).not.toContain("gpt-4.1");

    // Li Si imports the exact same template v1
    const liImport = await makeRouteRequest(
      services,
      "POST",
      "/api/v0/enterprise/templates/tpl_ops_bot/import-bot",
      {
        userId: "user_lisi",
        body: { clientRequestId: "import-bot-lisi-001", templateVersion: "1" },
      }
    );
    expect(liImport.status).toBe(201);
    const liBotId = String(liImport.body.botId);
    expect(liBotId).not.toBe(zhangBotId);
    expect(liImport.body.ownerUserId).toBe("user_lisi");

    // Verify independent Bots, independent conversations, zero model bindings, exclusive owners.
    const [zhangBot, liBot] = await Promise.all([
      prisma.bot.findUniqueOrThrow({ where: { id: zhangBotId }, include: { conversation: true } }),
      prisma.bot.findUniqueOrThrow({ where: { id: liBotId }, include: { conversation: true } }),
    ]);
    expect(zhangBot.ownerUserId).toBe("user_zhangsan");
    expect(liBot.ownerUserId).toBe("user_lisi");
    expect(zhangBot.conversation?.id).not.toBe(liBot.conversation?.id);
    expect(zhangBot.inferenceProvider).toBeNull();
    expect(zhangBot.inferenceModel).toBeNull();
    expect(zhangBot.inferenceReasoning).toBeNull();
    expect(liBot.inferenceProvider).toBeNull();
    expect(liBot.inferenceModel).toBeNull();
    expect(liBot.inferenceReasoning).toBeNull();

    // Verify employee's own same-name SavedSkill was NOT overwritten, and each Bot got an isolated copy.
    const ownSkillAfter = await prisma.savedSkill.findUniqueOrThrow({
      where: { id: existingOwnSkill.id },
    });
    expect(ownSkillAfter.body).toBe("ORIGINAL_EMPLOYEE_CUSTOM_SKILL_BODY");
    expect(ownSkillAfter.botId).toBeNull();

    const [zhangSkills, liSkills] = await Promise.all([
      prisma.savedSkill.findMany({ where: { botId: zhangBotId } }),
      prisma.savedSkill.findMany({ where: { botId: liBotId } }),
    ]);
    expect(zhangSkills).toHaveLength(1);
    expect(liSkills).toHaveLength(1);
    expect(zhangSkills[0]!.sourceTemplateId).toBe("tpl_ops_bot");
    expect(zhangSkills[0]!.sourceTemplateVersion).toBe("1");
    expect(liSkills[0]!.sourceTemplateId).toBe("tpl_ops_bot");
    expect(liSkills[0]!.sourceTemplateVersion).toBe("1");
    expect(zhangSkills[0]!.slug).not.toBe(liSkills[0]!.slug);

    // Verify routine was written ONLY as an unenabled draft file (0 Routine DB rows) and zero plugin credentials inherited.
    const [zhangRoutines, liRoutines, pluginConnsAfter, slackPluginConns] = await Promise.all([
      prisma.routine.count({ where: { botId: zhangBotId } }),
      prisma.routine.count({ where: { botId: liBotId } }),
      prisma.pluginConnection.count(),
      prisma.pluginConnection.count({ where: { installation: { pluginKey: "slack-enterprise" } } }),
    ]);
    expect(zhangRoutines).toBe(0);
    expect(liRoutines).toBe(0);
    expect(pluginConnsAfter).toBe(pluginConnsBefore);
    expect(slackPluginConns).toBe(0);

    const draftRoutineText = await readFile(
      join(tempDir, "agents", liBotId, "template-routines", "0-monthly-kpi-check.md"),
      "utf8"
    );
    expect(draftRoutineText).toContain("Monthly KPI Check");

    // Verify TemplateProvenance created for both Bots & idempotent replay returns same botId.
    const liReplay = await makeRouteRequest(
      services,
      "POST",
      "/api/v0/enterprise/templates/tpl_ops_bot/import-bot",
      {
        userId: "user_lisi",
        body: { clientRequestId: "import-bot-lisi-001", templateVersion: "1" },
      }
    );
    expect(liReplay.status).toBe(201);
    expect(liReplay.body.botId).toBe(liBotId);

    const provQuery = await makeRouteRequest(
      services,
      "GET",
      `/api/v0/enterprise/templates/provenance/bot/${liBotId}`,
      { userId: "user_lisi" }
    );
    expect(provQuery.status).toBe(200);
    expect((provQuery.body.provenance as { templateId: string }).templateId).toBe("tpl_ops_bot");
  });

  test("S7-3: workflow template instantiation enforces all mandatory reauthorization conditions (422), strips old approvals/models/budgets, triggers fresh cross-employee delegation, and records outcome + routine provenance", async () => {
    setEnterpriseEnv("user_lisi");
    const { botId: lisiBotId } = await createEnterpriseBotRow("user_lisi", "Li Si Ops Bot");
    const { botId: zhangBotId } = await createEnterpriseBotRow("user_zhangsan", "Zhang San Private Bot");

    hubTemplates.templates.set("tpl_monthly_wf@1", {
      allowed: true,
      revoked: false,
      audienceAllowed: true,
      templateId: "tpl_monthly_wf",
      templateVersion: "1",
      templateKind: "outcome_workflow",
      policyVersion: "1",
      payload: {
        schemaVersion: "1",
        templateKind: "outcome_workflow",
        title: "Monthly Financial Operating Report",
        summary: "End-to-end monthly financial and operational close report.",
        inferenceModel: "gpt-4.1",
        budget: { maxUsd: 2500 },
        price: 199,
        approvedBy: "user_zhangsan",
        approvalProof: { historical: true },
        goalTemplate: {
          objective: "Deliver reconciled monthly P&L and commentary",
          deliverables: ["Reconciled P&L sheet", "Executive commentary"],
        },
        criteriaTemplates: [
          {
            ordinal: 1,
            statement: "P&L numbers reconcile 100% with ERP ledger",
            required: true,
            verificationMethod: "deterministic_check",
            evidenceRequired: true,
          },
          {
            ordinal: 2,
            statement: "Finance controller signs off on variance notes",
            required: true,
            verificationMethod: "human_review",
            evidenceRequired: true,
          },
        ],
        roleSlots: [
          { slotKey: "role_primary", roleName: "Ops Owner", collaborationMode: "self" },
          {
            slotKey: "role_finance",
            roleName: "Finance Controller",
            collaborationMode: "cross_employee_delegation",
          },
        ],
        taskTemplates: [
          {
            planKey: "prepare_ops",
            title: "Prepare Ops Metrics",
            instructions: "Compile monthly operating KPIs.",
            roleSlotKey: "role_primary",
            executorType: "agent",
            dependsOn: [],
            covers: [1],
          },
          {
            planKey: "finance_signoff",
            title: "Finance Variance Review",
            instructions: "Review variance explanations against ledger.",
            roleSlotKey: "role_finance",
            executorType: "remote_delegation",
            dependsOn: ["prepare_ops"],
            covers: [2],
          },
        ],
        requiredPlugins: [{ pluginId: "erp-finance", scopeHint: "read:ledger" }],
      },
    });

    // 1. Missing required reauthorization fields -> 422 reauthorization_incomplete + missingConditions.
    const incompleteResp = await makeRouteRequest(
      services,
      "POST",
      "/api/v0/enterprise/templates/tpl_monthly_wf/instantiate-outcome",
      {
        userId: "user_lisi",
        body: {
          clientRequestId: "inst-wf-incomplete-001",
          templateVersion: "1",
          reauthorization: {
            ownerId: "user_lisi",
            roleAssignments: [{ slotKey: "role_primary", assigneeType: "self_bot", botId: lisiBotId }],
            pluginGrants: [{ pluginId: "erp-finance", approved: false }],
            environmentId: "",
            chargebackProjectId: "",
            approvalConfirmed: false,
          },
        },
      }
    );
    expect(incompleteResp.status).toBe(422);
    const incompleteErr = incompleteResp.body.error as {
      code: string;
      details: { missingConditions: string[] };
    };
    expect(incompleteErr.code).toBe("reauthorization_incomplete");
    expect(incompleteErr.details.missingConditions).toContain("environmentId");
    expect(incompleteErr.details.missingConditions).toContain("chargebackProjectId");
    expect(incompleteErr.details.missingConditions).toContain("approvalConfirmed");
    expect(incompleteErr.details.missingConditions).toContain("roleAssignments:role_finance");
    expect(incompleteErr.details.missingConditions).toContain("pluginGrants:erp-finance");

    // 2. Trying to hijack Zhang San's Bot directly -> rejected with 403 bot_ownership_forbidden.
    const hijackResp = await makeRouteRequest(
      services,
      "POST",
      "/api/v0/enterprise/templates/tpl_monthly_wf/instantiate-outcome",
      {
        userId: "user_lisi",
        body: {
          clientRequestId: "inst-wf-hijack-001",
          templateVersion: "1",
          reauthorization: {
            ownerId: "user_lisi",
            roleAssignments: [
              { slotKey: "role_primary", assigneeType: "self_bot", botId: zhangBotId },
              { slotKey: "role_finance", assigneeType: "colleague_delegation", userId: "user_wangwu" },
            ],
            pluginGrants: [{ pluginId: "erp-finance", approved: true }],
            environmentId: "env_cloud_finance_01",
            chargebackProjectId: "proj_monthly_ops",
            approvalConfirmed: true,
          },
        },
      }
    );
    expect(hijackResp.status).toBe(403);

    // 3. Complete reauthorization + recurrence enabled -> creates clean Outcome, Revision, Routine, Provenances, and fresh pending delegation.
    const okResp = await makeRouteRequest(
      services,
      "POST",
      "/api/v0/enterprise/templates/tpl_monthly_wf/instantiate-outcome",
      {
        userId: "user_lisi",
        body: {
          clientRequestId: "inst-wf-complete-001",
          templateVersion: "1",
          reauthorization: {
            ownerId: "user_lisi",
            roleAssignments: [
              { slotKey: "role_primary", assigneeType: "self_bot", botId: lisiBotId },
              { slotKey: "role_finance", assigneeType: "colleague_delegation", userId: "user_wangwu" },
            ],
            pluginGrants: [{ pluginId: "erp-finance", approved: true }],
            environmentId: "env_cloud_finance_01",
            chargebackProjectId: "proj_monthly_ops",
            approvalConfirmed: true,
            recurrence: {
              enabled: true,
              scheduleKind: "interval",
              intervalSeconds: 86400,
              timezone: "Asia/Shanghai",
            },
          },
        },
      }
    );
    expect(okResp.status).toBe(201);
    const outcomeId = String(okResp.body.outcomeId);
    const revisionId = String(okResp.body.contractRevisionId);
    const routineId = String(okResp.body.routineId);

    // Response strictly hides model names, prices, and budgets.
    const serialized = JSON.stringify(okResp.body);
    expect(serialized).not.toContain("gpt-4.1");
    expect(serialized).not.toContain(":2500");
    expect(serialized).not.toContain(":199");
    expect(okResp.body).not.toHaveProperty("budget");
    expect(okResp.body).not.toHaveProperty("price");

    // Verify clean OutcomeContractRevision: no historical approvals, no budget, all 2 criteria preserved verbatim.
    const revision = await prisma.outcomeContractRevision.findUniqueOrThrow({
      where: { id: revisionId },
      include: { criteria: { orderBy: { ordinal: "asc" } } },
    });
    expect(revision.status).toBe("pending_approval");
    expect(revision.approvedBy).toBeNull();
    expect(revision.approvedAt).toBeNull();
    expect(revision.approvalProof).toBeNull();
    expect(revision.budget).toBeNull();
    expect(revision.criteria).toHaveLength(2);
    expect(revision.criteria[0]!.statement).toBe("P&L numbers reconcile 100% with ERP ledger");
    expect(revision.criteria[1]!.statement).toBe("Finance controller signs off on variance notes");

    // Verify fresh cross-employee delegation created via OutcomeDelegationService for Wang Wu.
    const pendingDelegations = okResp.body.pendingDelegations as Array<{
      slotKey: string;
      assigneeUserId: string;
      hubDelegationId: string;
      status: string;
    }>;
    expect(pendingDelegations).toHaveLength(1);
    expect(pendingDelegations[0]!.slotKey).toBe("role_finance");
    expect(pendingDelegations[0]!.assigneeUserId).toBe("user_wangwu");
    expect(pendingDelegations[0]!.status).toBe("pending_acceptance");
    expect(hubCollab.createdDelegations.length).toBeGreaterThanOrEqual(1);

    // Verify Routine created with null model fields & both Outcome + Routine TemplateProvenance rows exist.
    const routine = await prisma.routine.findUniqueOrThrow({ where: { id: routineId } });
    expect(routine.inferenceProvider).toBeNull();
    expect(routine.inferenceModel).toBeNull();
    expect(routine.inferenceReasoning).toBeNull();
    const [outcomeProv, routineProv] = await Promise.all([
      prisma.templateProvenance.findUniqueOrThrow({
        where: { entityType_entityId: { entityType: "outcome", entityId: outcomeId } },
      }),
      prisma.templateProvenance.findUniqueOrThrow({
        where: { entityType_entityId: { entityType: "routine", entityId: routineId } },
      }),
    ]);
    expect(outcomeProv.templateId).toBe("tpl_monthly_wf");
    expect(routineProv.templateId).toBe("tpl_monthly_wf");

    // Idempotent replay returns exact same outcomeId.
    const replayResp = await makeRouteRequest(
      services,
      "POST",
      "/api/v0/enterprise/templates/tpl_monthly_wf/instantiate-outcome",
      {
        userId: "user_lisi",
        body: {
          clientRequestId: "inst-wf-complete-001",
          templateVersion: "1",
          reauthorization: {
            ownerId: "user_lisi",
            roleAssignments: [
              { slotKey: "role_primary", assigneeType: "self_bot", botId: lisiBotId },
              { slotKey: "role_finance", assigneeType: "colleague_delegation", userId: "user_wangwu" },
            ],
            pluginGrants: [{ pluginId: "erp-finance", approved: true }],
            environmentId: "env_cloud_finance_01",
            chargebackProjectId: "proj_monthly_ops",
            approvalConfirmed: true,
            recurrence: {
              enabled: true,
              scheduleKind: "interval",
              intervalSeconds: 86400,
              timezone: "Asia/Shanghai",
            },
          },
        },
      }
    );
    expect(replayResp.status).toBe(201);
    expect(replayResp.body.outcomeId).toBe(outcomeId);
  });

  test("S7-4 & S7-6: version_published preserves in-flight plans/memories, revoked blocks new imports while keeping delivered outputs, mandatory policy & unknown policy pause in-flight tasks fail-closed", async () => {
    setEnterpriseEnv("user_lisi");
    const { botId } = await createEnterpriseBotRow("user_lisi", "Li Si Policy Bot");

    // Personal memory on Li Si's Bot (must NEVER be deleted by version/revocation/policy events).
    const personalFact = await prisma.memoryFact.create({
      data: {
        namespace: `bot:${botId}:agent`,
        scope: "agent",
        tier: "profile",
        fact: "Li Si prefers executive bullet points",
        factHash: randomUUID(),
        logicalId: randomUUID(),
        writtenByBotId: botId,
        visibilityClass: "personal_private",
        ownerUserId: "user_lisi",
      },
    });
    await prisma.templateProvenance.create({
      data: {
        entityType: "bot",
        entityId: botId,
        spaceId: "ent_acme_0177",
        templateId: "tpl_policy_test",
        templateVersion: "1",
        policyVersion: "1",
        policyStatus: "active",
        reauthSummary: { ownerId: "user_lisi", approvedPlugins: ["erp-finance"] },
      },
    });

    // In-flight Outcome & already-accepted delivered Outcome from same template v1.
    const inFlightId = randomUUID();
    const inFlightRevId = randomUUID();
    const deliveredId = randomUUID();
    const deliveredRevId = randomUUID();

    await prisma.outcome.create({
      data: {
        id: inFlightId,
        ownerId: "user_lisi",
        ownerUserId: "user_lisi",
        enterpriseId: "ent_acme_0177",
        botId,
        title: "April Close (In-Flight)",
        status: "running",
      },
    });
    await prisma.outcomeContractRevision.create({
      data: {
        id: inFlightRevId,
        outcomeId: inFlightId,
        revision: 1,
        status: "approved",
        goal: ["Original confirmed April plan"],
        boundaries: { included: ["April report"], excluded: [] },
        executionBotId: botId,
        contentHash: "hash-inflight",
        createdBy: "owner:user_lisi",
      },
    });
    const workItem = await prisma.outcomeWorkItem.create({
      data: {
        outcomeId: inFlightId,
        contractRevisionId: inFlightRevId,
        botId,
        executorType: "agent",
        title: "Run Ledger Check",
        status: "running",
        ordinal: 1,
      },
    });
    await prisma.outcome.update({
      where: { id: inFlightId },
      data: { currentRevisionId: inFlightRevId },
    });
    await prisma.templateProvenance.create({
      data: {
        entityType: "outcome",
        entityId: inFlightId,
        spaceId: "ent_acme_0177",
        templateId: "tpl_policy_test",
        templateVersion: "1",
        policyVersion: "1",
        policyStatus: "active",
        reauthSummary: { ownerId: "user_lisi", approvedPlugins: ["erp-finance"] },
      },
    });

    await prisma.outcome.create({
      data: {
        id: deliveredId,
        ownerId: "user_lisi",
        ownerUserId: "user_lisi",
        enterpriseId: "ent_acme_0177",
        botId,
        title: "March Close (Delivered)",
        status: "accepted",
        acceptedAt: new Date(),
      },
    });
    await prisma.outcomeContractRevision.create({
      data: {
        id: deliveredRevId,
        outcomeId: deliveredId,
        revision: 1,
        status: "approved",
        goal: ["March goal"],
        boundaries: { included: ["March report"], excluded: [] },
        executionBotId: botId,
        contentHash: "hash-delivered",
        createdBy: "owner:user_lisi",
      },
    });
    const deliveredWorkItemId = randomUUID();
    await prisma.outcomeWorkItem.create({
      data: {
        id: deliveredWorkItemId,
        outcomeId: deliveredId,
        contractRevisionId: deliveredRevId,
        planKey: "step_1",
        ordinal: 1,
        title: "Generate March Close Final Report",
        instructions: "Produce March close report",
        executorType: "agent",
        botId,
        status: "completed",
      },
    });
    const deliveredOutput = await prisma.outcomeOutput.create({
      data: {
        outcomeId: deliveredId,
        workItemId: deliveredWorkItemId,
        kind: "final_result",
        title: "March Close Final Report",
        content: "Accepted deliverable",
        dedupeKey: `final:${deliveredWorkItemId}`,
      },
    });
    await prisma.templateProvenance.create({
      data: {
        entityType: "outcome",
        entityId: deliveredId,
        spaceId: "ent_acme_0177",
        templateId: "tpl_policy_test",
        templateVersion: "1",
        policyVersion: "1",
        policyStatus: "active",
        reauthSummary: { ownerId: "user_lisi", approvedPlugins: ["erp-finance"] },
      },
    });

    // 1. template.version_published (v2): only sets optionalUpgradeAvailable, does NOT overwrite plan/memory/output.
    hubTemplates.directives = [
      {
        directiveId: "dir_v2_pub",
        enterpriseId: "ent_acme_0177",
        eventType: "template.version_published",
        templateId: "tpl_policy_test",
        latestVersion: "2",
      },
    ];
    const pullV2 = await makeRouteRequest(
      services,
      "POST",
      "/api/v0/enterprise/templates/directives/pull",
      { userId: "user_lisi", body: {} }
    );
    expect(pullV2.status).toBe(200);

    const inFlightAfterV2 = await prisma.outcome.findUniqueOrThrow({
      where: { id: inFlightId },
      include: { currentRevision: true },
    });
    expect(inFlightAfterV2.status).toBe("running");
    expect(inFlightAfterV2.currentRevision?.goal).toEqual(["Original confirmed April plan"]);
    const provAfterV2 = await prisma.templateProvenance.findUniqueOrThrow({
      where: { entityType_entityId: { entityType: "outcome", entityId: inFlightId } },
    });
    expect(provAfterV2.templateVersion).toBe("1");
    expect(provAfterV2.policyStatus).toBe("active");
    expect(
      (provAfterV2.reauthSummary as { optionalUpgradeAvailable?: { latestVersion: string } })
        .optionalUpgradeAvailable?.latestVersion
    ).toBe("2");

    // 2. template.revoked: blocks new imports (409 template_revoked), preserves delivered outputs.
    hubTemplates.templates.set("tpl_policy_test@1", {
      allowed: false,
      revoked: true,
      revokedReason: "Replaced by compliant v2",
      audienceAllowed: true,
      templateId: "tpl_policy_test",
      templateVersion: "1",
      templateKind: "enterprise_bot",
      policyVersion: "1",
      payload: {},
    });
    const revokedImport = await makeRouteRequest(
      services,
      "POST",
      "/api/v0/enterprise/templates/tpl_policy_test/import-bot",
      {
        userId: "user_lisi",
        body: { clientRequestId: "import-revoked-001", templateVersion: "1" },
      }
    );
    expect(revokedImport.status).toBe(409);
    expect((revokedImport.body.error as { code?: string })?.code).toBe("template_revoked");

    await services.policyGuard.applyDirective({
      directiveId: "dir_revoked_soft",
      enterpriseId: "ent_acme_0177",
      eventType: "template.revoked",
      templateId: "tpl_policy_test",
      templateVersion: "1",
      forceBlockRunning: false,
      reason: "Superseded",
    });
    const deliveredAfterRevoke = await prisma.outcomeOutput.findUnique({
      where: { id: deliveredOutput.id },
    });
    expect(deliveredAfterRevoke).not.toBeNull();

    // 3. template.mandatory_policy_changed (v2): pauses in-flight Outcome + WorkItem, preserves delivered Outcome & personal memory.
    const internalReq = new Request("http://127.0.0.1:8787/api/internal/templates/directives", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer internal-secret" },
      body: JSON.stringify({
        directiveId: "dir_policy_v2",
        enterpriseId: "ent_acme_0177",
        eventType: "template.mandatory_policy_changed",
        templateId: "tpl_policy_test",
        mandatoryPolicyVersion: "2",
        affectedPluginIds: ["erp-finance"],
        reason: "erp-finance egress tightened",
      }),
    });
    const internalResp = await internalEnterpriseTemplateRoutes(
      { request: internalReq, path: "/api/internal/templates/directives" },
      { enterpriseTemplates: services, authorizedInternal: () => true }
    );
    expect(internalResp?.status).toBe(200);

    const [inFlightPaused, workItemPaused, deliveredStillAccepted, memoryStillExists, provPaused] =
      await Promise.all([
        prisma.outcome.findUniqueOrThrow({ where: { id: inFlightId } }),
        prisma.outcomeWorkItem.findUniqueOrThrow({ where: { id: workItem.id } }),
        prisma.outcome.findUniqueOrThrow({ where: { id: deliveredId } }),
        prisma.memoryFact.findUnique({ where: { id: personalFact.id } }),
        prisma.templateProvenance.findUniqueOrThrow({
          where: { entityType_entityId: { entityType: "outcome", entityId: inFlightId } },
        }),
      ]);
    expect(inFlightPaused.status).toBe("paused");
    expect(workItemPaused.status).toBe("paused");
    expect(deliveredStillAccepted.status).toBe("accepted");
    expect(memoryStillExists).not.toBeNull();
    expect(provPaused.policyStatus).toBe("paused_by_policy");

    // 4. S7-6: Unknown mandatory policy fails closed on import (422 unknown_mandatory_policy).
    hubTemplates.templates.set("tpl_unknown_policy@1", {
      allowed: true,
      revoked: false,
      audienceAllowed: true,
      templateId: "tpl_unknown_policy",
      templateVersion: "1",
      templateKind: "enterprise_bot",
      policyVersion: "9",
      mandatoryPolicies: [
        {
          policyId: "pol_future_99",
          policyType: "quantum_enclave_attestation_v99",
          policyVersion: "9",
          enforcement: "mandatory",
          action: "pause_active",
        },
      ],
      payload: {
        schemaVersion: "1",
        templateKind: "enterprise_bot",
        profile: { name: "Future Bot", description: "Future" },
        instructions: "Test",
        memory: [],
        skills: [],
        routines: [],
        requiredPlugins: [],
      },
    });
    const unknownPolicyResp = await makeRouteRequest(
      services,
      "POST",
      "/api/v0/enterprise/templates/tpl_unknown_policy/import-bot",
      {
        userId: "user_lisi",
        body: { clientRequestId: "import-unknown-pol-001", templateVersion: "1" },
      }
    );
    expect(unknownPolicyResp.status).toBe(422);
    expect((unknownPolicyResp.body.error as { code?: string })?.code).toBe(
      "unknown_mandatory_policy"
    );

    // 5. S7-6: Old client missing or incomplete mandatory capabilities rejected with 426 enterprise_capability_missing.
    const oldClientResp = await makeRouteRequest(
      services,
      "GET",
      "/api/v0/enterprise/templates/catalog",
      {
        userId: "user_lisi",
        capabilities: "space_isolation_v1",
      }
    );
    expect(oldClientResp.status).toBe(426);
    expect((oldClientResp.body.error as { code?: string })?.code).toBe(
      "enterprise_capability_missing"
    );

    const missingCapHeaderResp = await makeRouteRequest(
      services,
      "GET",
      "/api/v0/enterprise/templates/catalog",
      {
        userId: "user_lisi",
        capabilities: null,
      }
    );
    expect(missingCapHeaderResp.status).toBe(426);
    expect((missingCapHeaderResp.body.error as { code?: string })?.code).toBe(
      "enterprise_capability_missing"
    );

    // 6. S7-6: Hub unreachable -> fail-closed 503 hub_unreachable.
    hubTemplates.unreachable = true;
    const offlineResp = await makeRouteRequest(
      services,
      "GET",
      "/api/v0/enterprise/templates/catalog",
      { userId: "user_lisi" }
    );
    expect(offlineResp.status).toBe(503);
    expect((offlineResp.body.error as { code?: string })?.code).toBe("hub_unreachable");
  });

  test("S7-5 & Personal Regression: scheduled Routine & scheduled Outcome preflight guard skips dispatch and persists paused_by_auth/paused_by_policy on failure, while personal mode runs with zero regression", async () => {
    setEnterpriseEnv("user_lisi");
    const { botId } = await createEnterpriseBotRow("user_lisi", "Li Si Scheduled Bot");

    const createDueRoutine = async (slug: string, templateVersion = "1", policyVersion = "1") => {
      const routineId = randomUUID();
      const pastDue = new Date(Date.now() - 60_000);
      await prisma.routine.create({
        data: {
          id: routineId,
          botId,
          slug,
          name: `Routine ${slug}`,
          prompt: "Run scheduled check",
          trigger: { kind: "schedule", scheduleKind: "interval", intervalSeconds: 3600 },
          scheduleText: "every 3600s",
          scheduleKind: "interval",
          intervalSeconds: 3600,
          timezoneMode: "explicit",
          timezone: "UTC",
          enabled: true,
          nextRunAt: pastDue,
        },
      });
      await prisma.routineRevision.create({
        data: {
          routineId,
          revision: 1,
          name: `Routine ${slug}`,
          prompt: "Run scheduled check",
          scheduleText: "every 3600s",
          scheduleKind: "interval",
          intervalSeconds: 3600,
          timezoneMode: "explicit",
          timezone: "UTC",
          enabled: true,
          source: "enterprise_template",
          callId: `call-${routineId}`,
        },
      });
      await prisma.templateProvenance.create({
        data: {
          entityType: "routine",
          entityId: routineId,
          spaceId: "ent_acme_0177",
          templateId: "tpl_sched_wf",
          templateVersion,
          policyVersion,
          policyStatus: "active",
          reauthSummary: {
            ownerId: "user_lisi",
            chargebackProjectId: "proj_monthly_ops",
            approvedPlugins: ["erp-finance"],
          },
        },
      });
      return routineId;
    };

    let wakeCalls = 0;
    const wakeHost = {
      enqueueWake: async (
        tx: Parameters<AgentMessaging["enqueueWake"]>[0],
        input: Parameters<AgentMessaging["enqueueWake"]>[1]
      ) => {
        wakeCalls += 1;
        return messaging.enqueueWake(tx, input);
      },
    };
    const guardedRoutineService = new RoutineService(prisma, wakeHost, undefined, {
      enterprisePreflightGuard: services.policyGuard.createRoutinePreflightGuard(),
    });

    // Case A: Owner removed from project -> preflight fails -> skips dispatch, persists paused_by_auth.
    const rAuthId = await createDueRoutine("sched-auth-fail");
    hubTemplates.preflightHandler = () => ({
      allowed: false,
      ownerAndProjectAuthorized: false,
      pluginAndDataGrantsValid: true,
      templateNotForceRevoked: true,
      policyVersionCurrent: true,
      blockingReasons: ["owner_removed_from_project"],
      recommendedPolicyStatus: "paused_by_auth",
    });
    const dispatchedAuth = await guardedRoutineService.dispatchDue(new Date());
    expect(dispatchedAuth).toBe(0);
    expect(wakeCalls).toBe(0);

    const [rAuthRow, rAuthProv] = await Promise.all([
      prisma.routine.findUniqueOrThrow({ where: { id: rAuthId } }),
      prisma.templateProvenance.findUniqueOrThrow({
        where: { entityType_entityId: { entityType: "routine", entityId: rAuthId } },
      }),
    ]);
    expect(rAuthRow.enabled).toBe(false);
    expect(rAuthRow.pausedAt).not.toBeNull();
    expect(rAuthProv.policyStatus).toBe("paused_by_auth");

    // Case B: Outdated policyVersion (local "1" < Hub latestMandatoryPolicyVersion "3") -> skips dispatch, persists paused_by_policy.
    const rPolicyId = await createDueRoutine("sched-policy-fail", "1", "1");
    hubTemplates.latestMandatoryPolicyVersion = "3";
    hubTemplates.preflightHandler = () => ({
      allowed: true,
      ownerAndProjectAuthorized: true,
      pluginAndDataGrantsValid: true,
      templateNotForceRevoked: true,
      policyVersionCurrent: true,
      latestMandatoryPolicyVersion: "3",
      blockingReasons: [],
    });
    const dispatchedPolicy = await guardedRoutineService.dispatchDue(new Date());
    expect(dispatchedPolicy).toBe(0);
    expect(wakeCalls).toBe(0);

    const rPolicyProv = await prisma.templateProvenance.findUniqueOrThrow({
      where: { entityType_entityId: { entityType: "routine", entityId: rPolicyId } },
    });
    expect(rPolicyProv.policyStatus).toBe("paused_by_policy");

    // Case C: Hub unreachable -> fail-closed skip & paused_by_policy on scheduled Outcome!
    const schedOutcomeId = randomUUID();
    await prisma.outcome.create({
      data: {
        id: schedOutcomeId,
        ownerId: "user_lisi",
        ownerUserId: "user_lisi",
        enterpriseId: "ent_acme_0177",
        kind: "scheduled_once",
        botId,
        title: "Scheduled Enterprise Outcome",
        status: "scheduled",
        scheduledAt: new Date(Date.now() - 30_000),
      },
    });
    await prisma.templateProvenance.create({
      data: {
        entityType: "outcome",
        entityId: schedOutcomeId,
        spaceId: "ent_acme_0177",
        templateId: "tpl_sched_wf",
        templateVersion: "1",
        policyVersion: "3",
        policyStatus: "active",
        reauthSummary: { ownerId: "user_lisi", chargebackProjectId: "proj_monthly_ops" },
      },
    });

    hubTemplates.unreachable = true;
    const prevOutcomesEnabled = process.env.OUTCOMEGO_OUTCOME_DISPATCH;
    process.env.OUTCOMEGO_OUTCOME_DISPATCH = "true";
    // Enable outcomes feature setting if needed.
    await prisma.featureSettings.upsert({
      where: { id: "global" },
      create: { id: "global", outcomesEnabled: true },
      update: { outcomesEnabled: true },
    });
    const dispatchedOutcomes = await dispatchDueScheduledOutcomes(prisma, messaging, new Date(), {
      enterprisePreflightGuard: services.policyGuard.createOutcomePreflightGuard(),
    });
    if (prevOutcomesEnabled === undefined) delete process.env.OUTCOMEGO_OUTCOME_DISPATCH;
    else process.env.OUTCOMEGO_OUTCOME_DISPATCH = prevOutcomesEnabled;

    expect(dispatchedOutcomes).toBe(0);
    const [schedOutcomeRow, schedOutcomeProv] = await Promise.all([
      prisma.outcome.findUniqueOrThrow({ where: { id: schedOutcomeId } }),
      prisma.templateProvenance.findUniqueOrThrow({
        where: { entityType_entityId: { entityType: "outcome", entityId: schedOutcomeId } },
      }),
    ]);
    expect(schedOutcomeRow.status).toBe("paused");
    expect(schedOutcomeProv.policyStatus).toBe("paused_by_policy");

    // Case D: Post-handover explicit reauthorization resumes provenance via fail-closed Hub preflight
    // and ignores spoofed client policyVersion (P1-2).
    // D.1: Hub unreachable -> fail-closed 503, provenance stays paused_by_auth.
    hubTemplates.unreachable = true;
    const unreachableReauthResp = await makeRouteRequest(
      services,
      "POST",
      `/api/v0/enterprise/templates/provenance/routine/${rAuthId}/reauthorize`,
      {
        userId: "user_wangwu",
        body: {
          policyVersion: "999",
          chargebackProjectId: "proj_monthly_ops",
          approvalConfirmed: true,
        },
      }
    );
    expect(unreachableReauthResp.status).toBe(503);
    expect((unreachableReauthResp.body.error as { code?: string })?.code).toBe("hub_unreachable");

    // D.2: Hub reachable -> ignores spoofed policyVersion "999" and applies Hub latestMandatoryPolicyVersion "3".
    hubTemplates.unreachable = false;
    const reauthResp = await makeRouteRequest(
      services,
      "POST",
      `/api/v0/enterprise/templates/provenance/routine/${rAuthId}/reauthorize`,
      {
        userId: "user_wangwu",
        body: {
          policyVersion: "999",
          chargebackProjectId: "proj_monthly_ops",
          environmentId: "env_cloud_finance_01",
          approvalConfirmed: true,
        },
      }
    );
    expect(reauthResp.status).toBe(200);
    const resumedProv = reauthResp.body.provenance as { policyStatus: string; policyVersion: string };
    expect(resumedProv.policyStatus).toBe("active");
    expect(resumedProv.policyVersion).toBe("3");

    // D.3: Force-revoked template provenance cannot be resumed (409 template_revoked).
    const rRevokedId = await createDueRoutine("sched-force-revoked", "1", "1");
    await prisma.routine.update({
      where: { id: rRevokedId },
      data: { enabled: false, pausedAt: new Date() },
    });
    await prisma.templateProvenance.update({
      where: { entityType_entityId: { entityType: "routine", entityId: rRevokedId } },
      data: {
        policyStatus: "paused_by_policy",
        reauthSummary: {
          ownerId: "user_lisi",
          chargebackProjectId: "proj_monthly_ops",
          revoked: true,
          forceBlockRunning: true,
          revokedReason: "security_incident",
        },
      },
    });
    const revokedReauthResp = await makeRouteRequest(
      services,
      "POST",
      `/api/v0/enterprise/templates/provenance/routine/${rRevokedId}/reauthorize`,
      {
        userId: "user_wangwu",
        body: {
          policyVersion: "999",
          chargebackProjectId: "proj_monthly_ops",
          approvalConfirmed: true,
        },
      }
    );
    expect(revokedReauthResp.status).toBe(409);
    expect((revokedReauthResp.body.error as { code?: string })?.code).toBe("template_revoked");

    // Case E: Personal space zero regression (0 Hub calls, routes disabled, unguarded RoutineService dispatches normally).
    setPersonalEnv();
    expect(createEnterpriseHubTemplateClient()).toBeNull();
    const personalRouteResp = await makeRouteRequest(
      services,
      "GET",
      "/api/v0/enterprise/templates/catalog",
      { userId: "owner" }
    );
    expect(personalRouteResp.status).toBe(403);
    expect((personalRouteResp.body.error as { code?: string })?.code).toBe(
      "enterprise_templates_disabled"
    );

    const personalBotId = randomUUID();
    const personalChannelId = randomUUID();
    await prisma.bot.create({
      data: {
        id: personalBotId,
        name: "Personal Helper",
        defaultDirectory: tempDir,
        status: "active",
        spaceType: "personal",
        conversation: { create: { id: randomUUID() } },
      },
    });
    await prisma.channel.create({
      data: {
        id: personalChannelId,
        kind: "bot_dm",
        name: "Personal Helper",
        directKey: `bot:${personalBotId}`,
        members: { create: { botId: personalBotId, ordinal: 0 } },
      },
    });
    const personalRoutineId = randomUUID();
    await prisma.routine.create({
      data: {
        id: personalRoutineId,
        botId: personalBotId,
        slug: "personal-daily",
        name: "Personal Daily",
        prompt: "Say hello",
        trigger: { kind: "schedule", scheduleKind: "interval", intervalSeconds: 3600 },
        scheduleText: "every 3600s",
        scheduleKind: "interval",
        intervalSeconds: 3600,
        timezoneMode: "explicit",
        timezone: "UTC",
        enabled: true,
        nextRunAt: new Date(Date.now() - 60_000),
      },
    });
    await prisma.routineRevision.create({
      data: {
        routineId: personalRoutineId,
        revision: 1,
        name: "Personal Daily",
        prompt: "Say hello",
        scheduleText: "every 3600s",
        scheduleKind: "interval",
        intervalSeconds: 3600,
        timezoneMode: "explicit",
        timezone: "UTC",
        enabled: true,
        source: "ui",
        callId: `call-${personalRoutineId}`,
      },
    });
    const personalRoutineService = new RoutineService(prisma, wakeHost);
    const personalDispatched = await personalRoutineService.dispatchDue(new Date());
    expect(personalDispatched).toBe(1);
    expect(wakeCalls).toBe(1);
  });
});
