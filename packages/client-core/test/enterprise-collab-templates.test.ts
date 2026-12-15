import { describe, expect, test } from "bun:test";
import { createOutcomeGoClient } from "../src/client";
import { sanitizeEnterpriseDirectoryEntry } from "../src/enterprise-collab-client";
import {
  findDisallowedEnterpriseTemplateFields,
  sanitizeEnterpriseTemplateCatalogItem,
  validateWorkflowReauthInput,
} from "../src/enterprise-template-client";

interface RecordedRequest {
  url: string;
  method: string;
  body?: unknown;
}

const createMockClient = (handler: (req: RecordedRequest) => unknown) => {
  const requests: RecordedRequest[] = [];
  const client = createOutcomeGoClient({
    baseUrl: "https://hub.enterprise.example",
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      const recorded: RecordedRequest = { url, method, body };
      requests.push(recorded);
      const result = handler(recorded);
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  return { client, requests };
};

describe("017.3 Enterprise collaboration client", () => {
  test("sanitizes directory entries so botId and direct control flags are never exposed", async () => {
    const { client, requests } = createMockClient(() => ({
      entries: [
        {
          userId: "user-alice",
          displayName: "Alice",
          department: "Finance",
          title: "Analyst",
          role: "member",
          delegatable: true,
          controllableBot: true,
          botId: "secret-bot-1",
          dmChannelId: "secret-dm-1",
        },
        {
          userId: "user-guest",
          displayName: "Guest Bob",
          role: "guest",
          delegatable: true,
        },
      ],
    }));

    const res = await client.enterpriseCollab.listDirectory({ projectId: "proj-1", query: "Ali" });
    expect(requests[0]?.url).toBe(
      "https://hub.enterprise.example/api/enterprise/collab/directory?projectId=proj-1&q=Ali"
    );
    expect(res.entries).toHaveLength(2);
    expect(res.entries[0]?.controllableBot).toBe(false);
    expect((res.entries[0] as unknown as Record<string, unknown>).botId).toBeUndefined();
    expect((res.entries[0] as unknown as Record<string, unknown>).dmChannelId).toBeUndefined();
    expect(res.entries[1]?.delegatable).toBe(false);
  });

  test("covers channels, sync, delegations, decisions, forwarding, delivery, acceptance, rules, and handover manifest routes", async () => {
    const { client, requests } = createMockClient((req) => {
      if (req.url.includes("/channels?")) return { channels: [] };
      if (req.url.endsWith("/sync")) return { syncedCount: 2, revoked: false };
      if (req.url.endsWith("/messages")) return { messageId: "m1", hubMessageId: "hm1" };
      if (req.url.includes("/delegations?")) return { delegations: [] };
      if (req.url.endsWith("/progress")) return { accepted: true, status: "in_progress", lateRejected: false };
      if (req.url.endsWith("/auto-accept-rules") && req.method === "GET") return { rules: [] };
      if (req.url.includes("/auto-accept-rules/") && req.method === "DELETE") return { deleted: true };
      if (req.url.endsWith("/outbox/flush")) return { processed: 1, delivered: 1, failed: 0 };
      return { id: "d1", status: "pending_acceptance" };
    });

    await client.enterpriseCollab.listChannels({ projectId: "proj-1", refresh: true });
    await client.enterpriseCollab.syncChannel("hub-ch-1", { limit: 50 });
    await client.enterpriseCollab.postChannelMessage("hub-ch-1", {
      clientId: "c1",
      content: "Project update",
    });
    await client.enterpriseCollab.listDelegations({ direction: "inbound", status: "pending_acceptance" });
    await client.enterpriseCollab.createDelegation({
      idempotencyKey: "k1",
      assigneeUserId: "user-bob",
      costCenterOrProject: "proj-1",
      purpose: "Prepare Q4 data",
      scope: { projectId: "proj-1", allowedResources: ["report:q4"] },
      expectedDeliverable: "Verified Q4 summary",
      acceptanceCriteria: [{ statement: "All figures reconciled", required: true }],
      dueAt: "2026-12-20T12:00:00Z",
      handoverManifestConfirmed: true,
    });
    await client.enterpriseCollab.decideDelegation("del-1", {
      decision: "accept_narrowed",
      narrowedScope: { projectId: "proj-1", allowedResources: ["report:q4"] },
    });
    await client.enterpriseCollab.forwardDelegation("del-1", {
      idempotencyKey: "k2",
      assigneeUserId: "user-carol",
      costCenterOrProject: "proj-1",
      purpose: "Sub-check figures",
      scope: { projectId: "proj-1", allowedResources: ["report:q4"] },
      expectedDeliverable: "Checked figures",
      acceptanceCriteria: [{ statement: "Matches ledger", required: true }],
      dueAt: "2026-12-19T12:00:00Z",
    });
    await client.enterpriseCollab.reportProgress("del-1", {
      progressMilestone: "Halfway",
      percentComplete: 50,
    });
    await client.enterpriseCollab.submitDelivery("del-1", {
      summaryText: "Delivered summary",
      authorizedEvidenceRefs: [],
      uncoveredGaps: [],
    });
    await client.enterpriseCollab.decideAcceptance("del-1", {
      decision: "accept",
      expectedAcceptanceLockVersion: 1,
    });
    await client.enterpriseCollab.listAutoAcceptRules();
    await client.enterpriseCollab.upsertAutoAcceptRule({
      name: "Trusted finance",
      allowedSenderUserIds: ["user-alice"],
      allowedProjectIds: ["proj-1"],
      enabled: true,
    });
    await client.enterpriseCollab.deleteAutoAcceptRule("rule-1");
    await client.enterpriseCollab.getHandoverManifest("out-1");
    await client.enterpriseCollab.resumeHandoverManifest("ent:e1:outcome:out-1");
    await client.enterpriseCollab.flushOutbox();

    expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
      "GET /api/enterprise/collab/channels",
      "POST /api/enterprise/collab/channels/hub-ch-1/sync",
      "POST /api/enterprise/collab/channels/hub-ch-1/messages",
      "GET /api/enterprise/collab/delegations",
      "POST /api/enterprise/collab/delegations",
      "POST /api/enterprise/collab/delegations/del-1/decision",
      "POST /api/enterprise/collab/delegations/del-1/forward",
      "POST /api/enterprise/collab/delegations/del-1/progress",
      "POST /api/enterprise/collab/delegations/del-1/deliver",
      "POST /api/enterprise/collab/delegations/del-1/acceptance",
      "GET /api/enterprise/collab/auto-accept-rules",
      "POST /api/enterprise/collab/auto-accept-rules",
      "DELETE /api/enterprise/collab/auto-accept-rules/rule-1",
      "GET /api/enterprise/collab/outcomes/out-1/handover-manifest",
      "POST /api/enterprise/collab/handover-manifests/ent%3Ae1%3Aoutcome%3Aout-1/resume",
      "POST /api/enterprise/collab/outbox/flush",
    ]);
  });

  test("rejects narrowed decision without allowedResources", () => {
    const { client } = createMockClient(() => ({}));
    expect(() =>
      client.enterpriseCollab.decideDelegation("del-1", {
        decision: "accept_narrowed",
        narrowedScope: { allowedResources: [] },
      })
    ).toThrow("narrowedScope");
    expect(sanitizeEnterpriseDirectoryEntry({ userId: "u1", displayName: "A", botId: "b1" }).controllableBot).toBe(false);
  });
});

describe("017.7 Enterprise template client", () => {
  test("strips disallowed model/provider/cost/budget fields from catalog items and rejects them on submit", async () => {
    const scrubbed = sanitizeEnterpriseTemplateCatalogItem({
      templateId: "tpl-1",
      templateKind: "outcome_workflow",
      title: "Quarterly Review",
      summary: "Standardized review",
      latestVersion: "1.2.0",
      status: "published",
      capabilityHints: ["reasoning", "unknown_cap"],
      inferenceModel: "gpt-4o",
      inferenceProvider: "openai",
      budgetAmount: 500,
      unitPrice: 0.02,
      updatedAt: "2026-12-15T10:00:00Z",
    });
    expect(scrubbed.capabilityHints).toEqual(["reasoning"]);
    expect(findDisallowedEnterpriseTemplateFields(scrubbed)).toEqual([]);

    const { client } = createMockClient(() => ({}));
    expect(() =>
      client.enterpriseTemplates.submitForReview({
        clientRequestId: "req-1",
        sourceType: "bot",
        sourceId: "bot-1",
        confirmedDraft: {
          schemaVersion: "1",
          templateKind: "enterprise_bot",
          profile: { name: "Role", description: "Desc" },
          instructions: "Do work",
          memory: [],
          skills: [],
          routines: [],
          requiredPlugins: [],
          inferenceModel: "claude-opus",
        } as unknown as Parameters<typeof client.enterpriseTemplates.submitForReview>[0]["confirmedDraft"],
      })
    ).toThrow("disallowed model or cost fields");
  });

  test("validates workflow reauthorization fields and calls all /api/enterprise/templates/* endpoints", async () => {
    const missing = validateWorkflowReauthInput(
      {
        ownerId: "",
        environmentId: "",
        chargebackProjectId: "",
        approvalConfirmed: false,
        roleAssignments: [],
        pluginGrants: [],
      },
      [{ slotKey: "lead", roleName: "Lead", collaborationMode: "self" }],
      ["slack"]
    );
    expect(missing.valid).toBe(false);
    expect(missing.missingFields).toEqual([
      "ownerId",
      "environmentId",
      "chargebackProjectId",
      "approvalConfirmed",
      "roleSlot:lead",
      "pluginGrant:slack",
    ]);

    const { client, requests } = createMockClient((req) => {
      if (req.url.includes("/api/enterprise/templates/catalog")) {
        return {
          items: [
            {
              templateId: "tpl-1",
              title: "Bot Tpl",
              summary: "s",
              latestVersion: "1.0.0",
              audienceScope: "finance",
            },
          ],
          latestMandatoryPolicyVersion: "2",
          policyState: "active",
        };
      }
      if (req.url.includes("/api/enterprise/templates/provenance")) {
        return {
          items: [
            {
              entityType: "outcome",
              entityId: "out-1",
              templateId: "tpl-2",
              templateVersion: "2.0.0",
              policyVersion: "2",
              policyStatus: "paused_by_policy",
            },
          ],
        };
      }
      if (req.url.endsWith("/directives/pull")) {
        return { appliedCount: 1, pausedCount: 1, latestDirectiveId: "dir-1" };
      }
      return { ok: true };
    });

    expect(() =>
      client.enterpriseTemplates.instantiateOutcomeTemplate("tpl-1", {
        clientRequestId: "req-2",
        templateVersion: "1.0.0",
        reauthorization: {
          ownerId: "user-1",
          roleAssignments: [],
          pluginGrants: [],
          environmentId: "",
          chargebackProjectId: "proj-1",
          approvalConfirmed: false,
        },
      })
    ).toThrow("Missing required workflow reauthorization fields");

    await client.enterpriseTemplates.previewExport({ sourceType: "outcome", sourceId: "out-1" });
    const catalog = await client.enterpriseTemplates.listCatalog({ kind: "enterprise_bot" });
    expect(catalog.templates).toHaveLength(1);
    expect(catalog.templates[0]?.audienceLabel).toBe("finance");
    await client.enterpriseTemplates.importBotTemplate("tpl-1", {
      clientRequestId: "req-3",
      templateVersion: "1.0.0",
      botNameOverride: "My Finance Role",
    });
    await client.enterpriseTemplates.instantiateOutcomeTemplate("tpl-2", {
      clientRequestId: "req-4",
      templateVersion: "2.0.0",
      reauthorization: {
        ownerId: "user-1",
        roleAssignments: [{ slotKey: "analyst", assigneeType: "self_bot", botId: "bot-1" }],
        pluginGrants: [{ pluginId: "notion", approved: true }],
        environmentId: "env-cloud-1",
        chargebackProjectId: "proj-finance",
        approvalConfirmed: true,
      },
    });
    const policyView = await client.enterpriseTemplates.listPolicyDirectives();
    expect(policyView.affectedEntities).toHaveLength(1);
    await client.enterpriseTemplates.pullDirectives();
    await client.enterpriseTemplates.reauthorizeProvenance("outcome", "out-1", {
      policyVersion: "2",
      chargebackProjectId: "proj-finance",
      environmentId: "env-cloud-1",
      approvalConfirmed: true,
    });

    expect(requests.map((r) => `${r.method} ${new URL(r.url).pathname}`)).toEqual([
      "POST /api/enterprise/templates/export-preview",
      "GET /api/enterprise/templates/catalog",
      "POST /api/enterprise/templates/tpl-1/import-bot",
      "POST /api/enterprise/templates/tpl-2/instantiate-outcome",
      "GET /api/enterprise/templates/provenance",
      "POST /api/enterprise/templates/directives/pull",
      "POST /api/enterprise/templates/provenance/outcome/out-1/reauthorize",
    ]);
  });
});
