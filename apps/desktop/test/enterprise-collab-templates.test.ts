import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  EnterpriseCollabClient,
  EnterpriseDelegationView,
} from "@outcomego/client-core/enterprise-collab-client";
import {
  validateWorkflowReauthInput,
  type EnterpriseTemplateClient,
} from "@outcomego/client-core/enterprise-template-client";
import { EnterpriseCollabHub } from "../src/renderer/components/outcomego/enterprise/EnterpriseCollabHub";
import {
  EnterpriseDelegationReviewCard,
  hasRestrictedOrMissingEvidence,
  isDelegationAcceptanceLocked,
  summarizeLateReceiptNotice,
} from "../src/renderer/components/outcomego/enterprise/EnterpriseDelegationReviewCard";
import {
  EnterpriseTemplateCenter,
  buildInitialWorkflowReauth,
} from "../src/renderer/components/outcomego/enterprise/EnterpriseTemplateCenter";
import { I18nProvider } from "../src/renderer/lib/i18n";

const stubCollabClient = {
  listDirectory: async () => ({ entries: [] }),
  listChannels: async () => ({ channels: [] }),
  syncChannel: async () => ({
    channel: {
      channelId: "ch-1",
      hubChannelId: "hub-ch-1",
      enterpriseId: "ent-1",
      projectId: "proj-1",
      name: "Finance Sync",
      description: "",
      memberRole: "member" as const,
      permissions: {
        canPost: true,
        canDelegate: true,
        canForward: true,
        revoked: false,
        revokedReason: null,
      },
      lastSyncedSequence: "10",
      historyVisibleFromSeq: "1",
      archivedAt: null,
      revoked: false,
    },
    syncedCount: 0,
    skippedDuplicateCount: 0,
    skippedHistoryFloorCount: 0,
    lastSyncedSequence: "10",
    revoked: false,
    revokedReason: null,
  }),
  postChannelMessage: async () => ({
    channelId: "ch-1",
    hubChannelId: "hub-ch-1",
    messageId: "m-1",
    hubMessageId: "hm-1",
  }),
  listDelegations: async () => ({ delegations: [] }),
  getDelegation: async () => sampleDelegation(),
  createDelegation: async () => sampleDelegation(),
  decideDelegation: async () => sampleDelegation(),
  forwardDelegation: async () => sampleDelegation(),
  reportProgress: async () => ({ accepted: true, status: "in_progress" as const, lateRejected: false }),
  submitDelivery: async () => sampleDelegation(),
  decideAcceptance: async () => sampleDelegation({ status: "verified_accepted", acceptanceLockVersion: 2 }),
  listAutoAcceptRules: async () => ({ rules: [] }),
  upsertAutoAcceptRule: async () => ({
    id: "r-1",
    enterpriseId: "ent-1",
    ownerUserId: "u-1",
    name: "Trusted",
    allowedSenderUserIds: ["u-2"],
    allowedProjectIds: ["proj-1"],
    maxRiskLevel: "low" as const,
    executorBotId: null,
    enabled: true,
    expiresAt: null,
    createdAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
  }),
  deleteAutoAcceptRule: async () => ({ deleted: true as const }),
  getHandoverManifest: async () => ({
    id: "hm-1",
    outcomeId: "out-1",
    enterpriseId: "ent-1",
    outcomeRef: "ent:ent-1:outcome:out-1",
    ownerUserId: "u-1",
    manifestRevision: 1,
    payload: {
      schemaVersion: 1 as const,
      outcomeRef: "ent:ent-1:outcome:out-1",
      enterpriseId: "ent-1",
      ownerUserId: "u-1",
      title: "Q4 Close",
      goalSummary: "Complete Q4 financial close",
      acceptanceCriteriaSnapshot: [],
      openWorkItems: [],
      activeDelegations: [],
      authorizedEvidenceRefs: [],
      materialGaps: [],
      pendingVerificationItems: [],
      manifestRevision: 1,
      updatedAt: "2026-12-15T00:00:00Z",
    },
    contentHash: "abc",
    syncStatus: "synced",
    lastSyncedAt: "2026-12-15T00:00:00Z",
    updatedAt: "2026-12-15T00:00:00Z",
  }),
  resumeHandoverManifest: async () => ({
    outcomeId: "out-1",
    outcomeRef: "ent:ent-1:outcome:out-1",
    enterpriseId: "ent-1",
    successorUserId: "u-2",
    originalOwnerUserId: "u-1",
    manifestRevision: 1,
    rehydratedDelegationCount: 1,
    pendingVerificationCount: 0,
  }),
  flushOutbox: async () => ({ processed: 0, delivered: 0, failed: 0 }),
} satisfies EnterpriseCollabClient;

const stubTemplateClient = {
  previewExport: async () => ({
    draft: {
      schemaVersion: "1" as const,
      templateKind: "enterprise_bot" as const,
      profile: { name: "Role", description: "Desc" },
      instructions: "Help with finance",
      memory: [],
      skills: [],
      routines: [],
      requiredPlugins: [],
    },
    sanitizationReport: { strippedFields: ["inferenceModel"], warnings: [], blockers: [], canSubmit: true },
    canSubmit: true,
  }),
  submitForReview: async () => ({ submissionId: "sub-1", status: "pending_review" as const, digest: "sha" }),
  listCatalog: async () => ({ templates: [], items: [] }),
  getTemplateDetail: async () => {
    throw new Error("not used");
  },
  listProvenance: async () => ({ items: [] }),
  getProvenanceStatus: async () => ({ provenance: null }),
  reauthorizeProvenance: async () => ({
    provenance: {
      entityType: "outcome" as const,
      entityId: "out-1",
      templateId: "tpl-2",
      templateVersion: "1.0.0",
      policyVersion: "1",
      policyStatus: "active" as const,
    },
  }),
  pullDirectives: async () => ({ appliedCount: 0, pausedCount: 0, latestDirectiveId: null }),
  importBotTemplate: async () => ({
    botId: "bot-new",
    provenance: {
      entityType: "bot" as const,
      entityId: "bot-new",
      templateId: "tpl-1",
      templateVersion: "1.0.0",
      policyVersion: "1",
      policyStatus: "active" as const,
    },
    ignoredFields: ["inferenceModel"],
  }),
  instantiateOutcomeTemplate: async () => ({
    outcomeId: "out-new",
    contractRevisionId: "rev-1",
    provenance: {
      entityType: "outcome" as const,
      entityId: "out-new",
      templateId: "tpl-2",
      templateVersion: "1.0.0",
      policyVersion: "1",
      policyStatus: "active" as const,
    },
    pendingDelegations: [],
  }),
  listPolicyDirectives: async () => ({ policyVersion: "1", directives: [], affectedEntities: [] }),
  getPermissions: async () => ({
    canSubmitTemplate: true,
    isEnterpriseAdmin: false,
    inSubmitterAllowlist: true,
    memberStatus: "ACTIVE",
    memberType: "EMPLOYEE",
    reason: "Allowlisted",
  }),
  listAssets: async () => ({ items: [] }),
  listMySubmissions: async () => ({ items: [] }),
  uploadKnowledgeFile: async () => {
    throw new Error("not used");
  },
  listEnterpriseSkills: async () => ({
    items: [],
    suspendedInstallations: [],
    mandatoryPolicyVersion: 1,
  }),
  installEnterpriseSkill: async () => {
    throw new Error("not used");
  },
  uninstallEnterpriseSkill: async () => ({ uninstalled: true, removedCount: 1 }),
  syncEnterpriseSkillPolicy: async () => ({ appliedCount: 0, pausedCount: 0, latestDirectiveId: null }),
  getVersionStatus: async () => ({
    templateId: "tpl-1",
    latestVersion: "1.0.0",
    status: "published" as const,
    hasUpdateAvailable: false,
    revoked: false,
    policyStatus: "active" as const,
    mandatoryPolicies: [],
    checkedAt: "2026-12-15T00:00:00Z",
  }),
} satisfies EnterpriseTemplateClient;

const sampleDelegation = (
  overrides: Partial<EnterpriseDelegationView> = {}
): EnterpriseDelegationView => ({
  id: "del-1",
  hubDelegationId: "hub-del-1",
  direction: "outbound",
  enterpriseId: "ent-1",
  outcomeId: "out-1",
  workItemId: "wi-1",
  contractRevisionId: "rev-1",
  originInitiatorUserId: "user-alice",
  originOutcomeRef: "ent:ent-1:outcome:out-1",
  originScopeCeiling: { projectId: "proj-q4", allowedResources: ["ledger:q4", "summary:q4"] },
  parentDelegationId: null,
  senderUserId: "user-alice",
  assigneeUserId: "user-bob",
  executorBotId: null,
  costCenterOrProject: "proj-q4",
  purpose: "Reconcile Q4 ledger figures",
  scope: { projectId: "proj-q4", allowedResources: ["ledger:q4"] },
  expectedDeliverable: "Reconciled Q4 summary",
  acceptanceCriteria: [{ statement: "Matches audited ledger", required: true }],
  dueAt: "2026-12-20T12:00:00Z",
  status: "delivered",
  acceptanceLockVersion: 1,
  reworkRound: 0,
  latestDeliveryVersion: 1,
  needsVerification: false,
  lateReceiptNotices: [],
  idempotencyKey: "idem-1",
  revocationReason: null,
  createdAt: "2026-12-15T00:00:00Z",
  updatedAt: "2026-12-15T01:00:00Z",
  deliverySummary: "Allow-listed summary of reconciled figures",
  authorizedEvidenceRefs: [
    {
      evidenceId: "ev-1",
      title: "Q4 Ledger Digest",
      summary: "Totals verified",
      contentHash: "hash-1",
      sourceType: "enterprise_delegation",
    },
  ],
  uncoveredGaps: [],
  evidenceRestricted: false,
  ...overrides,
});

const renderWithI18n = (node: ReturnType<typeof createElement>): string =>
  renderToStaticMarkup(createElement(I18nProvider, null, node));

describe("017.3 & 017.7 Desktop enterprise collaboration and template UI", () => {
  test("never renders enterprise collaboration, review card, or template center in personal space", () => {
    const collabHtml = renderWithI18n(
      createElement(EnterpriseCollabHub, {
        spaceKind: "personal",
        client: stubCollabClient,
      })
    );
    const reviewHtml = renderWithI18n(
      createElement(EnterpriseDelegationReviewCard, {
        spaceKind: "personal",
        delegation: sampleDelegation(),
        client: stubCollabClient,
      })
    );
    const templateHtml = renderWithI18n(
      createElement(EnterpriseTemplateCenter, {
        spaceKind: "personal",
        client: stubTemplateClient,
      })
    );

    expect(collabHtml).toBe("");
    expect(reviewHtml).toBe("");
    expect(templateHtml).toBe("");
  });

  test("renders read-only late receipt bar, locked acceptance badge, restricted evidence, and interrupted verification alert", () => {
    const delegation = sampleDelegation({
      status: "verified_accepted",
      acceptanceLockVersion: 2,
      needsVerification: true,
      revocationReason: "external_result_unknown",
      evidenceRestricted: true,
      uncoveredGaps: ["Raw invoice attachment withheld by enterprise policy"],
      lateReceiptNotices: [
        {
          type: "late_delivery",
          hubEventId: "evt-late-1",
          receivedAt: "2026-12-15T05:00:00Z",
          deliveryVersion: 2,
          expectedAcceptanceLockVersion: 1,
          currentAcceptanceLockVersion: 2,
          summary: "Late revised appendix arrived after lock",
        },
      ],
    });

    expect(isDelegationAcceptanceLocked(delegation)).toBe(true);
    expect(hasRestrictedOrMissingEvidence(delegation)).toBe(true);
    expect(summarizeLateReceiptNotice(delegation.lateReceiptNotices[0]!)).toContain("lock v2");

    const html = renderWithI18n(
      createElement(EnterpriseDelegationReviewCard, {
        spaceKind: "enterprise",
        delegation,
        client: stubCollabClient,
      })
    );

    expect(html).toContain('data-acceptance-locked="true"');
    expect(html).toContain('data-late-receipt-readonly="true"');
    expect(html).toContain('aria-readonly="true"');
    expect(html).toContain('data-evidence-restricted="true"');
    expect(html).toContain('data-verification-interrupted="true"');
    expect(html).not.toContain("Verify and lock acceptance");
    expect(html).not.toContain("Request rework");
  });

  test("blocks incomplete workflow reauthorization and forbids model/provider/price/budget fields", () => {
    const slots = [
      { slotKey: "analyst", roleName: "Analyst", collaborationMode: "self" as const },
      {
        slotKey: "reviewer",
        roleName: "Peer Reviewer",
        collaborationMode: "cross_employee_delegation" as const,
      },
    ];
    const plugins = [{ pluginId: "notion", scopeHint: "read workspace" }];

    const initial = buildInitialWorkflowReauth("user-alice", slots, plugins);
    const initialCheck = validateWorkflowReauthInput(initial, slots, ["notion"]);
    expect(initialCheck.valid).toBe(false);
    expect(initialCheck.missingFields).toContain("environmentId");
    expect(initialCheck.missingFields).toContain("chargebackProjectId");
    expect(initialCheck.missingFields).toContain("approvalConfirmed");
    expect(initialCheck.missingFields).toContain("roleSlot:reviewer:userId");
    expect(initialCheck.missingFields).toContain("pluginGrant:notion");

    const completed = {
      ...initial,
      environmentId: "cloud-tier-std",
      chargebackProjectId: "dept-finance",
      approvalConfirmed: true,
      roleAssignments: [
        { slotKey: "analyst", assigneeType: "self_human" as const, userId: "user-alice" },
        { slotKey: "reviewer", assigneeType: "colleague_delegation" as const, userId: "user-bob" },
      ],
      pluginGrants: [{ pluginId: "notion", approved: true }],
    };
    expect(validateWorkflowReauthInput(completed, slots, ["notion"])).toEqual({
      valid: true,
      missingFields: [],
    });

    const enterpriseDir = resolve(
      import.meta.dir,
      "../src/renderer/components/outcomego/enterprise"
    );
    const files = [
      "EnterpriseCollabHub.tsx",
      "EnterpriseDelegationReviewCard.tsx",
      "EnterpriseTemplateCenter.tsx",
    ];
    for (const file of files) {
      const source = readFileSync(resolve(enterpriseDir, file), "utf8");
      expect(source).not.toMatch(/inferenceProvider|inferenceModel|unitPrice|budgetAmount|modelSelector/i);
      expect(source).not.toMatch(/from\s+["']@outcomego\/contracts["']/);
      expect(source).not.toMatch(/from\s+["']electron["']|from\s+["']node:/);
    }

    const collabHtml = renderWithI18n(
      createElement(EnterpriseCollabHub, {
        spaceKind: "enterprise",
        enterpriseName: "Acme Corp",
        client: stubCollabClient,
      })
    );
    const templateHtml = renderWithI18n(
      createElement(EnterpriseTemplateCenter, {
        spaceKind: "enterprise",
        enterpriseName: "Acme Corp",
        currentUserId: "user-alice",
        client: stubTemplateClient,
      })
    );
    expect(collabHtml).toContain('data-enterprise-collab-hub="true"');
    expect(templateHtml).toContain('data-enterprise-template-center="true"');
    expect(templateHtml).not.toMatch(/Select model|Choose a model|Budget|Unit price|Provider/i);
  });

  test("lazily mounts enterprise collaboration and template panels in sidebar only for enterprise space", () => {
    const sidebarSource = readFileSync(
      resolve(import.meta.dir, "../src/renderer/components/outcomego/sidebar.tsx"),
      "utf8"
    );
    expect(sidebarSource).toContain('import("./enterprise/EnterpriseCollabHub")');
    expect(sidebarSource).toContain('import("./enterprise/EnterpriseTemplateCenter")');
    expect(sidebarSource).toContain('data-enterprise-sidebar-entries="true"');
    expect(sidebarSource).toContain('data-enterprise-channel-badge="true"');
  });
});
