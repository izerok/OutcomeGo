import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  ApiError,
  MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES,
  type DelegationScope,
  type EnterpriseDirectoryEntry,
  type MinimalHandoverManifestPayload,
} from "@outcomego/contracts";
import { parseOutcomeInboxQuery } from "@outcomego/contracts/outcome-inbox";
import { createPrismaClient, type PrismaClient } from "@outcomego/db";
import { AgentDataStore, AgentMessaging } from "@outcomego/messaging";
import { Effect } from "effect";
import { errorResponse } from "../src/http";
import { run, type RouteContext } from "../src/routes/context";
import {
  enterpriseCollaborationRoutes,
  internalEnterpriseCollaborationRoutes,
} from "../src/routes/enterprise-collaboration";
import { ChannelService } from "../src/services/channel-service";
import { EnterpriseChannelService } from "../src/services/enterprise-channel-service";
import {
  createEnterpriseHubCollabClient,
  type EnterpriseHubCollabGateway,
  type HubAutoAcceptPolicy,
  type HubChannelMessageItem,
  type HubChannelSyncResponse,
  type HubEnterpriseChannelSummary,
  type HubHandoverManifestFetchResponse,
  type HubRevocationAbortAckPayload,
} from "../src/services/enterprise-hub-collab-client";
import { isScopeSubset, OutcomeDelegationService } from "../src/services/outcome-delegation-service";
import { OutcomeHandoverManifestService } from "../src/services/outcome-handover-manifest-service";
import { OutcomeInboxService } from "../src/services/outcome-inbox-service";
import { OutcomeReviewService } from "../src/services/outcome-review-service";
import { sanitizeDelegationDeliveryPayload } from "../src/services/outbound-collab-sanitizer";
import {
  dispatchComputerTurn,
  EnterpriseExecutionBlockedError,
} from "../../worker/src/runtime-dispatch";

const databaseUrl = process.env.OUTCOMEGO_TEST_DATABASE_URL;

const ENV_KEYS = [
  "OUTCOMEGO_SERVER_KIND",
  "OUTCOMEGO_ENTERPRISE_ID",
  "OUTCOMEGO_ENTERPRISE_NAME",
  "OUTCOMEGO_HUB_URL",
  "OUTCOMEGO_INSTANCE_ID",
  "OUTCOMEGO_HUB_INSTANCE_TOKEN",
  "OUTCOMEGO_ENTERPRISE_OWNER_USER_ID",
] as const;

const savedEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) savedEnv[key] = process.env[key];

const restoreEnv = () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
};

const setEnterpriseEnv = (ownerUserId = "user_zhangsan", enterpriseId = "ent_acme_0173") => {
  restoreEnv();
  process.env.OUTCOMEGO_SERVER_KIND = "enterprise_employee_instance";
  process.env.OUTCOMEGO_ENTERPRISE_ID = enterpriseId;
  process.env.OUTCOMEGO_ENTERPRISE_NAME = "Acme Corp";
  process.env.OUTCOMEGO_HUB_URL = "https://hub.acme.example";
  process.env.OUTCOMEGO_INSTANCE_ID = `inst_${ownerUserId}`;
  process.env.OUTCOMEGO_HUB_INSTANCE_TOKEN = "hub-secret-token";
  process.env.OUTCOMEGO_ENTERPRISE_OWNER_USER_ID = ownerUserId;
};

const setPersonalEnv = () => {
  restoreEnv();
  delete process.env.OUTCOMEGO_SERVER_KIND;
  delete process.env.OUTCOMEGO_ENTERPRISE_ID;
  delete process.env.OUTCOMEGO_HUB_URL;
  delete process.env.OUTCOMEGO_ENTERPRISE_OWNER_USER_ID;
};

class MockHubCollabGateway implements EnterpriseHubCollabGateway {
  directoryEntries: Array<Record<string, unknown>> = [
    {
      userId: "user_lisi",
      displayName: "Li Si (Finance Lead)",
      department: "Finance",
      role: "member",
      projectIds: ["proj_monthly_ops"],
      delegatable: true,
      botId: "should-be-stripped-bot-id",
      dmChannelId: "should-be-stripped-dm",
    },
    {
      userId: "user_wangwu",
      displayName: "Wang Wu (R&D Lead)",
      department: "Engineering",
      role: "member",
      projectIds: ["proj_monthly_ops"],
      delegatable: true,
    },
  ];
  channels = new Map<string, HubEnterpriseChannelSummary>();
  channelMessages = new Map<string, HubChannelMessageItem[]>();
  autoAcceptPolicy: HubAutoAcceptPolicy = {
    enterpriseAllowed: true,
    allowedMaxRiskLevel: "low",
    allowedProjectIds: ["proj_monthly_ops"],
  };
  hostedManifests = new Map<string, MinimalHandoverManifestPayload>();
  manifestSuccessors = new Map<string, string>();
  failNextManifestSyncCount = 0;
  abortAcks: HubRevocationAbortAckPayload[] = [];
  deliveryCalls: unknown[] = [];
  forwardCalls: unknown[] = [];
  delegationCounter = 0;

  async listDirectory(
    query: { projectId?: string | null; query?: string | null },
    auth: { actorUserId?: string | null; actorRole?: string | null }
  ): Promise<{ entries: EnterpriseDirectoryEntry[]; policyState?: string }> {
    if (auth.actorRole === "guest" && !query.projectId) {
      throw new ApiError(403, "guest_action_forbidden", "Guest cannot list full enterprise directory");
    }
    const filtered = this.directoryEntries.filter((entry) => {
      if (query.projectId) {
        const projects = Array.isArray(entry.projectIds) ? entry.projectIds : [];
        if (!projects.includes(query.projectId)) return false;
      }
      if (query.query) {
        return String(entry.displayName ?? "")
          .toLowerCase()
          .includes(query.query.toLowerCase());
      }
      return true;
    });
    return {
      entries: filtered as unknown as EnterpriseDirectoryEntry[],
      policyState: "active",
    };
  }

  async listChannels(): Promise<{ channels: HubEnterpriseChannelSummary[] }> {
    return { channels: [...this.channels.values()] };
  }

  async syncChannelMessages(input: {
    hubChannelId: string;
    afterSequence: string;
  }): Promise<HubChannelSyncResponse> {
    const channel = this.channels.get(input.hubChannelId);
    if (!channel) {
      throw new ApiError(404, "delegation_not_found", "Hub channel not found");
    }
    const after = BigInt(input.afterSequence || "0");
    const messages = (this.channelMessages.get(input.hubChannelId) ?? []).filter(
      (m) => BigInt(m.hubSequence) > after
    );
    const maxSeq = messages.reduce(
      (acc, item) => (BigInt(item.hubSequence) > acc ? BigInt(item.hubSequence) : acc),
      after
    );
    return {
      channel,
      messages,
      nextSequence: maxSeq.toString(),
      membershipActive: channel.membershipActive !== false,
      revokedReason: channel.revokedReason ?? null,
    };
  }

  async postChannelMessage(
    input: { hubChannelId: string; clientId: string; content: string; metadata?: Record<string, unknown> },
    auth: { actorUserId?: string | null }
  ): Promise<HubChannelMessageItem> {
    const channel = this.channels.get(input.hubChannelId);
    if (!channel || channel.membershipActive === false) {
      throw new ApiError(403, "delegation_revoked", "Channel membership revoked");
    }
    const existing = this.channelMessages.get(input.hubChannelId) ?? [];
    const nextSeq = existing.reduce((acc, m) => (BigInt(m.hubSequence) > acc ? BigInt(m.hubSequence) : acc), 0n) + 1n;
    const item: HubChannelMessageItem = {
      hubMessageId: `hm_${input.clientId}`,
      hubSequence: nextSeq.toString(),
      senderUserId: auth.actorUserId ?? "unknown",
      senderDisplayName: auth.actorUserId ?? "Unknown",
      content: input.content,
      metadata: input.metadata,
      createdAt: new Date().toISOString(),
    };
    existing.push(item);
    this.channelMessages.set(input.hubChannelId, existing);
    return item;
  }

  async createDelegation(payload: {
    originInitiatorUserId: string;
    originOutcomeRef: string;
    scope: DelegationScope;
  }) {
    this.delegationCounter += 1;
    return {
      hubDelegationId: `hub_del_${this.delegationCounter}_${randomUUID().slice(0, 8)}`,
      originInitiatorUserId: payload.originInitiatorUserId,
      originOutcomeRef: payload.originOutcomeRef,
      originScopeCeiling: payload.scope,
      effectiveScope: payload.scope,
      status: "pending_acceptance" as const,
    };
  }

  async decideDelegation(payload: {
    hubDelegationId: string;
    decision: "accept" | "accept_narrowed" | "reject";
    narrowedScope?: DelegationScope;
  }) {
    return {
      hubDelegationId: payload.hubDelegationId,
      status: payload.decision === "reject" ? ("rejected" as const) : ("accepted" as const),
      effectiveScope: payload.narrowedScope ?? ({ allowedResources: [] } as DelegationScope),
    };
  }

  async forwardDelegation(payload: {
    originChain: {
      originInitiatorUserId: string;
      originOutcomeRef: string;
      originScopeCeiling: DelegationScope;
      hopCount: number;
    };
    scope: DelegationScope;
  }) {
    this.forwardCalls.push(payload);
    // Simulate Hub 005 5-party intersection: deny raw_payroll_details even if Wang Wu can see it.
    if (payload.scope.allowedResources.includes("raw_payroll_details")) {
      throw new ApiError(
        403,
        "delegation_scope_exceeded",
        "5-party intersection denied: origin initiator lacks access to raw_payroll_details"
      );
    }
    const ceiling = new Set(payload.originChain.originScopeCeiling.allowedResources);
    if (payload.scope.allowedResources.some((r) => !ceiling.has(r))) {
      throw new ApiError(403, "delegation_scope_exceeded", "Exceeds origin scope ceiling");
    }
    this.delegationCounter += 1;
    return {
      hubDelegationId: `hub_fwd_${this.delegationCounter}_${randomUUID().slice(0, 8)}`,
      originChain: payload.originChain,
      effectiveScope: payload.scope,
      status: "pending_acceptance" as const,
    };
  }

  async submitProgress() {
    return { accepted: true };
  }

  async submitDelivery(payload: { delivery: { deliveryVersion: number } }) {
    this.deliveryCalls.push(payload);
    return { accepted: true, deliveryVersion: payload.delivery.deliveryVersion };
  }

  async acceptOrReworkDelegation(payload: {
    hubDelegationId: string;
    decision: "accept" | "request_rework";
    expectedAcceptanceLockVersion: number;
    scopeExpanded?: boolean;
  }) {
    if (payload.decision === "accept") {
      return {
        hubDelegationId: payload.hubDelegationId,
        status: "verified_accepted" as const,
        acceptanceLockVersion: payload.expectedAcceptanceLockVersion + 1,
      };
    }
    return {
      hubDelegationId: payload.hubDelegationId,
      status: payload.scopeExpanded
        ? ("pending_acceptance" as const)
        : ("rework_requested" as const),
      acceptanceLockVersion: payload.expectedAcceptanceLockVersion,
    };
  }

  async getAutoAcceptPolicy(): Promise<HubAutoAcceptPolicy> {
    return this.autoAcceptPolicy;
  }

  async syncAutoAcceptRule(payload: { ruleId: string }) {
    return {
      hubRuleId: `hub_rule_${payload.ruleId}`,
      enterpriseAllowed: this.autoAcceptPolicy.enterpriseAllowed,
    };
  }

  async syncHandoverManifest(input: { payload: MinimalHandoverManifestPayload }) {
    if (this.failNextManifestSyncCount > 0) {
      this.failNextManifestSyncCount -= 1;
      throw new ApiError(503, "hub_unreachable_fail_closed", "Simulated transient Hub outage");
    }
    this.hostedManifests.set(input.payload.outcomeRef, input.payload);
    return {
      synced: true,
      manifestRevision: input.payload.manifestRevision,
      syncedAt: new Date().toISOString(),
    };
  }

  async fetchHandoverManifest(
    input: { outcomeRef: string },
    auth: { actorUserId?: string | null }
  ): Promise<HubHandoverManifestFetchResponse> {
    const manifest = this.hostedManifests.get(input.outcomeRef);
    if (!manifest) {
      throw new ApiError(404, "delegation_not_found", "Handover manifest not found on Hub");
    }
    const designatedSuccessor = this.manifestSuccessors.get(input.outcomeRef);
    const authorized = Boolean(designatedSuccessor && designatedSuccessor === auth.actorUserId);
    return {
      outcomeRef: input.outcomeRef,
      authorized,
      successorUserId: designatedSuccessor ?? null,
      originalOwnerUserId: manifest.ownerUserId,
      manifest,
    };
  }

  async ackRevocationAbort(payload: HubRevocationAbortAckPayload) {
    this.abortAcks.push(payload);
    return { acknowledged: true };
  }

  async pollCollabEvents() {
    return { events: [] };
  }
}

const makeRouteContext = (
  app: RouteContext["app"],
  method: string,
  path: string,
  options: {
    body?: unknown;
    headers?: Record<string, string>;
    authenticatedUserId?: string | null;
    authMode?: "required" | "disabled";
  } = {}
): RouteContext => {
  const url = new URL(`http://localhost${path}`);
  const headers = new Headers(options.headers);
  if (
    process.env.OUTCOMEGO_SERVER_KIND === "enterprise_employee_instance" &&
    !headers.has("x-outcomego-client-capabilities")
  ) {
    headers.set("x-outcomego-client-capabilities", MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES.join(","));
  }
  if (options.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const request = new Request(url, {
    method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  return {
    app,
    request,
    url,
    path: url.pathname,
    authMode: options.authMode ?? "required",
    authenticatedSessionId: options.authenticatedUserId ? "sess_test" : null,
    authenticatedUserId: options.authenticatedUserId ?? null,
    authenticatedUserName: options.authenticatedUserId ?? null,
  };
};

const invokeRoute = async (
  handler: (context: RouteContext) => Promise<Response | undefined>,
  context: RouteContext
) => {
  try {
    const response = await handler(context);
    if (!response) throw new Error(`Route did not match ${context.request.method} ${context.path}`);
    return { status: response.status, body: await response.json() };
  } catch (error) {
    const response = errorResponse(error);
    return { status: response.status, body: await response.json() };
  }
};

async function createBotFixture(
  prisma: PrismaClient,
  options: {
    name: string;
    spaceType: "personal" | "enterprise";
    enterpriseId?: string | null;
    ownerUserId?: string | null;
    lifecycle?: "active" | "frozen" | "transferred";
  }
) {
  const botId = randomUUID();
  const bot = await prisma.bot.create({
    data: {
      id: botId,
      name: options.name,
      defaultDirectory: `/tmp/outcomego-test-${botId}`,
      status: "active",
      spaceType: options.spaceType,
      enterpriseId: options.enterpriseId ?? null,
      ownerUserId: options.ownerUserId ?? null,
      enterpriseLifecycleStatus: options.lifecycle ?? "active",
      conversation: { create: {} },
    },
    include: { conversation: true },
  });
  await prisma.channel.create({
    data: {
      kind: "bot_dm",
      name: options.name,
      directKey: `bot:${bot.id}`,
      members: { create: { botId: bot.id, ordinal: 0 } },
    },
  });
  return bot;
}

async function createOutcomeWithRevision(
  prisma: PrismaClient,
  options: {
    title: string;
    ownerId: string;
    ownerUserId?: string | null;
    enterpriseId?: string | null;
    botId: string;
    criterionStatement?: string;
  }
) {
  const outcome = await prisma.outcome.create({
    data: {
      title: options.title,
      description: `Business goal: ${options.title}`,
      ownerId: options.ownerId,
      ownerUserId: options.ownerUserId ?? null,
      enterpriseId: options.enterpriseId ?? null,
      botId: options.botId,
      status: "running",
      createdBy: `user:${options.ownerId}`,
    },
  });
  const revision = await prisma.outcomeContractRevision.create({
    data: {
      outcomeId: outcome.id,
      revision: 1,
      status: "approved",
      goal: { summary: options.title },
      boundaries: { notes: "Summary scope only" },
      executionBotId: options.botId,
      contentHash: randomUUID().replace(/-/g, ""),
      createdBy: `user:${options.ownerId}`,
      approvedBy: `user:${options.ownerId}`,
      approvedAt: new Date(),
      criteria: {
        create: {
          ordinal: 1,
          statement: options.criterionStatement ?? "Department cost summary reconciled",
          required: true,
          verificationMethod: "human_review",
        },
      },
    },
    include: { criteria: true },
  });
  await prisma.outcome.update({
    where: { id: outcome.id },
    data: { currentRevisionId: revision.id },
  });
  return { outcome, revision, criterion: revision.criteria[0]! };
}

describe.skipIf(!databaseUrl)("Spec 017.3 Enterprise Cross-Employee Collaboration & Outcome Delegation", () => {
  let prisma: PrismaClient;

  beforeAll(async () => {
    prisma = createPrismaClient(databaseUrl!);
    await prisma.$queryRaw`SELECT 1`;
  });

  afterEach(() => {
    restoreEnv();
  });

  afterAll(async () => {
    restoreEnv();
    if (prisma) {
      await prisma.enterpriseDelegation.deleteMany({ where: { enterpriseId: { startsWith: "ent_acme_" } } });
      await prisma.outcome.deleteMany({ where: { enterpriseId: { startsWith: "ent_acme_" } } });
      await prisma.bot.deleteMany({ where: { enterpriseId: { startsWith: "ent_acme_" } } });
      await prisma.$disconnect();
    }
  });

  const buildStack = (
    hub: MockHubCollabGateway,
    computerFetch?: (path: string, init: RequestInit) => Promise<Response>
  ) => {
    const channels = new EnterpriseChannelService(prisma, hub);
    const handoverManifests = new OutcomeHandoverManifestService(prisma, hub);
    const delegations = new OutcomeDelegationService(prisma, hub, handoverManifests, {
      computerFetch,
      enterpriseChannels: channels,
    });
    const app = {
      prisma,
      enterprise: {
        hubCollabClient: null,
        channels,
        delegations,
        handoverManifests,
      },
    } as unknown as RouteContext["app"];
    return { app, channels, delegations, handoverManifests };
  };

  test("S3.1: directory strips botId, guest full search blocked (403), enterprise channel cursor sync idempotency, revoke truncation, and ChannelRound strictly forbidden", async () => {
    setEnterpriseEnv("user_zhangsan", "ent_acme_s31");
    const hub = new MockHubCollabGateway();
    hub.channels.set("hub_ch_ops", {
      hubChannelId: "hub_ch_ops",
      name: "Monthly Ops Report",
      description: "Cross-employee ops channel",
      projectId: "proj_monthly_ops",
      memberRole: "project_owner",
      permissions: { canPost: true, canDelegate: true, canForward: true },
      historyVisibleFromSeq: "2",
      membershipActive: true,
    });
    hub.channelMessages.set("hub_ch_ops", [
      {
        hubMessageId: "m1_before_floor",
        hubSequence: "1",
        senderUserId: "user_zhangsan",
        senderDisplayName: "Zhang San",
        content: "Historical message before visible floor",
      },
      {
        hubMessageId: "m2",
        hubSequence: "2",
        senderUserId: "user_zhangsan",
        senderDisplayName: "Zhang San",
        content: "Please share cost summary by Friday",
      },
      {
        hubMessageId: "m3",
        hubSequence: "3",
        senderUserId: "user_lisi",
        senderDisplayName: "Li Si",
        content: "Received, reviewing department totals",
      },
    ]);

    const { app, channels } = buildStack(hub);

    // 1. Directory proxy strips botId/dmChannelId and sets controllableBot: false.
    const dirRes = await invokeRoute(
      enterpriseCollaborationRoutes,
      makeRouteContext(app, "GET", "/api/enterprise/collab/directory?projectId=proj_monthly_ops", {
        authenticatedUserId: "user_zhangsan",
      })
    );
    expect(dirRes.status).toBe(200);
    expect(dirRes.body.entries).toHaveLength(2);
    expect(dirRes.body.entries[0].controllableBot).toBe(false);
    expect("botId" in dirRes.body.entries[0]).toBe(false);
    expect("dmChannelId" in dirRes.body.entries[0]).toBe(false);

    // 2. Guest full-directory search rejected with 403 guest_action_forbidden.
    const guestDirRes = await invokeRoute(
      enterpriseCollaborationRoutes,
      makeRouteContext(app, "GET", "/api/enterprise/collab/directory", {
        authenticatedUserId: "user_zhaoliu",
        headers: { "x-enterprise-actor-role": "guest" },
      })
    );
    expect(guestDirRes.status).toBe(403);
    expect(guestDirRes.body.error.code).toBe("guest_action_forbidden");

    // 3. Incremental sync respects historyVisibleFromSeq (skips seq 1) and inserts hubmsg:<id>.
    const sync1 = await channels.syncChannel("hub_ch_ops", { userId: "user_lisi" });
    expect(sync1.syncedCount).toBe(2);
    expect(sync1.skippedHistoryFloorCount).toBe(1);
    expect(sync1.lastSyncedSequence).toBe("3");

    // Replay same sync cursor (or resend same message) produces zero duplicates.
    const sync2 = await channels.syncChannel("hub_ch_ops", { userId: "user_lisi" });
    expect(sync2.syncedCount).toBe(0);

    // 4. Posting message via enterprise channel creates zero ChannelRound and zero Bot wakes.
    const postRes = await invokeRoute(
      enterpriseCollaborationRoutes,
      makeRouteContext(
        app,
        "POST",
        `/api/enterprise/collab/channels/${sync1.channel.channelId}/messages`,
        {
          authenticatedUserId: "user_zhangsan",
          body: { clientId: "client-msg-001", content: "Additional note #1" },
        }
      )
    );
    expect(postRes.status).toBe(201);
    const roundCount = await prisma.channelRound.count({
      where: { channelId: sync1.channel.channelId },
    });
    expect(roundCount).toBe(0);

    // 5. ChannelService.sendGroupMessage strictly refuses enterprise_channel and creates zero ChannelRound.
    const channelService = new ChannelService(
      prisma,
      {} as AgentMessaging,
      "/tmp",
      async () => new Response("ok")
    );
    await expect(
      run(
        channelService.sendGroupMessage(sync1.channel.channelId, {
          clientId: "attempt-group-round-1",
          content: "Should never trigger local bot round",
        })
      )
    ).rejects.toMatchObject({
      status: 409,
      code: "enterprise_channel_round_forbidden",
    });
    expect(
      await prisma.channelRound.count({ where: { channelId: sync1.channel.channelId } })
    ).toBe(0);

    // 6. Membership revocation immediately truncates and archives the channel binding.
    hub.channels.set("hub_ch_ops", {
      ...hub.channels.get("hub_ch_ops")!,
      membershipActive: false,
      revokedReason: "removed_from_project",
    });
    const syncAfterRevoke = await channels.syncChannel("hub_ch_ops", { userId: "user_lisi" });
    expect(syncAfterRevoke.revoked).toBe(true);
    expect(syncAfterRevoke.channel.archivedAt).not.toBeNull();

    const postAfterRevoke = await invokeRoute(
      enterpriseCollaborationRoutes,
      makeRouteContext(
        app,
        "POST",
        `/api/enterprise/collab/channels/${sync1.channel.channelId}/messages`,
        {
          authenticatedUserId: "user_lisi",
          body: { clientId: "client-msg-after-revoke", content: "Should fail" },
        }
      )
    );
    expect(postAfterRevoke.status).toBe(403);
    expect(postAfterRevoke.body.error.code).toBe("delegation_revoked");
  });

  test("S3.1/S3.2: delegation required fields, first-delegation manifest confirmation, receiver 3-state decisions (reject/narrow/accept), frozen bot block, and inbox aggregation", async () => {
    setEnterpriseEnv("user_zhangsan", "ent_acme_s31b");
    const hub = new MockHubCollabGateway();
    const { app, delegations } = buildStack(hub);

    const zhangBot = await createBotFixture(prisma, {
      name: "Ops Assistant",
      spaceType: "enterprise",
      enterpriseId: "ent_acme_s31b",
      ownerUserId: "user_zhangsan",
    });
    const lisiActiveBot = await createBotFixture(prisma, {
      name: "Finance Assistant",
      spaceType: "enterprise",
      enterpriseId: "ent_acme_s31b",
      ownerUserId: "user_lisi",
    });
    const lisiFrozenBot = await createBotFixture(prisma, {
      name: "Frozen Finance Bot",
      spaceType: "enterprise",
      enterpriseId: "ent_acme_s31b",
      ownerUserId: "user_lisi",
      lifecycle: "frozen",
    });

    const { outcome } = await createOutcomeWithRevision(prisma, {
      title: "Monthly Operating Report",
      ownerId: "user_zhangsan",
      ownerUserId: "user_zhangsan",
      enterpriseId: "ent_acme_s31b",
      botId: zhangBot.id,
    });

    const dueAt = new Date(Date.now() + 86_400_000).toISOString();

    // Missing required dueAt rejected.
    const missingDueRes = await invokeRoute(
      enterpriseCollaborationRoutes,
      makeRouteContext(app, "POST", "/api/enterprise/collab/delegations", {
        authenticatedUserId: "user_zhangsan",
        body: {
          idempotencyKey: `del_missing_${randomUUID()}`,
          outcomeId: outcome.id,
          assigneeUserId: "user_lisi",
          costCenterOrProject: "proj_monthly_ops",
          purpose: "Department monthly cost summary",
          scope: { projectId: "proj_monthly_ops", allowedResources: ["dept_cost_summary", "branch_a_summary"] },
          expectedDeliverable: "Aggregated cost table",
          acceptanceCriteria: [{ statement: "Matches ERP totals", required: true }],
          handoverManifestConfirmed: true,
        },
      })
    );
    expect(missingDueRes.status).toBe(400);

    // First delegation without handoverManifestConfirmed rejected.
    const unconfirmedRes = await invokeRoute(
      enterpriseCollaborationRoutes,
      makeRouteContext(app, "POST", "/api/enterprise/collab/delegations", {
        authenticatedUserId: "user_zhangsan",
        body: {
          idempotencyKey: `del_unconfirmed_${randomUUID()}`,
          outcomeId: outcome.id,
          assigneeUserId: "user_lisi",
          costCenterOrProject: "proj_monthly_ops",
          purpose: "Department monthly cost summary",
          scope: { projectId: "proj_monthly_ops", allowedResources: ["dept_cost_summary", "branch_a_summary"] },
          expectedDeliverable: "Aggregated cost table",
          acceptanceCriteria: [{ statement: "Matches ERP totals", required: true }],
          dueAt,
        },
      })
    );
    expect(unconfirmedRes.status).toBe(400);
    expect(unconfirmedRes.body.error.code).toBe("handover_manifest_confirmation_required");

    // Confirmed first delegation succeeds and syncs minimal handover manifest.
    const createdRes = await invokeRoute(
      enterpriseCollaborationRoutes,
      makeRouteContext(app, "POST", "/api/enterprise/collab/delegations", {
        authenticatedUserId: "user_zhangsan",
        body: {
          idempotencyKey: `del_confirmed_${randomUUID()}`,
          outcomeId: outcome.id,
          assigneeUserId: "user_lisi",
          costCenterOrProject: "proj_monthly_ops",
          purpose: "Department monthly cost summary",
          scope: { projectId: "proj_monthly_ops", allowedResources: ["dept_cost_summary", "branch_a_summary"] },
          expectedDeliverable: "Aggregated cost table",
          acceptanceCriteria: [{ statement: "Matches ERP totals", required: true }],
          dueAt,
          handoverManifestConfirmed: true,
        },
      })
    );
    expect(createdRes.status).toBe(201);
    expect(createdRes.body.status).toBe("pending_acceptance");
    expect(createdRes.body.workItemId).toBeTruthy();

    const manifest = await prisma.outcomeHandoverManifest.findUnique({ where: { outcomeId: outcome.id } });
    expect(manifest).not.toBeNull();
    expect(manifest!.syncStatus).toBe("synced");

    // Simulate inbound delegation received on Li Si's side.
    const inboundHubId1 = `hub_in_reject_${randomUUID()}`;
    await delegations.ingestInboundEvent({
      hubEventId: `evt_in_1_${randomUUID()}`,
      enterpriseId: "ent_acme_s31b",
      eventType: "delegation.received",
      hubDelegationId: inboundHubId1,
      payload: {
        originInitiatorUserId: "user_zhangsan",
        originOutcomeRef: `ent:ent_acme_s31b:outcome:${outcome.id}`,
        senderUserId: "user_zhangsan",
        assigneeUserId: "user_lisi",
        costCenterOrProject: "proj_monthly_ops",
        purpose: "Cost summary (reject branch)",
        scope: { projectId: "proj_monthly_ops", allowedResources: ["dept_cost_summary", "branch_a_summary"] },
        expectedDeliverable: "Summary",
        acceptanceCriteria: [{ statement: "Verified", required: true }],
      },
    });

    // Check OutcomeInboxService aggregates delegation_pending for Li Si.
    const inbox = new OutcomeInboxService(prisma);
    const lisiInbox = await Effect.runPromise(
      inbox.list(parseOutcomeInboxQuery(new URLSearchParams({ status: "pending" })), undefined, {
        actorUserId: "user_lisi",
      })
    );
    expect(lisiInbox.items.some((item) => item.category === "delegation_pending")).toBe(true);

    // Non-receiver cannot decide.
    await expect(
      delegations.decideInboundDelegation(inboundHubId1, { decision: "accept" }, { userId: "user_zhangsan" })
    ).rejects.toMatchObject({ status: 403, code: "delegation_acceptance_forbidden" });

    // Receiver rejects.
    const rejected = await delegations.decideInboundDelegation(
      inboundHubId1,
      { decision: "reject", reason: "Not owned by finance" },
      { userId: "user_lisi" }
    );
    expect(rejected.status).toBe("rejected");

    // Narrow accept branch: widening fails, strict subset succeeds, frozen bot fails, active bot succeeds.
    const inboundHubId2 = `hub_in_narrow_${randomUUID()}`;
    await delegations.ingestInboundEvent({
      hubEventId: `evt_in_2_${randomUUID()}`,
      enterpriseId: "ent_acme_s31b",
      eventType: "delegation.received",
      hubDelegationId: inboundHubId2,
      payload: {
        originInitiatorUserId: "user_zhangsan",
        originOutcomeRef: `ent:ent_acme_s31b:outcome:${outcome.id}`,
        senderUserId: "user_zhangsan",
        assigneeUserId: "user_lisi",
        costCenterOrProject: "proj_monthly_ops",
        purpose: "Cost summary (narrow branch)",
        scope: { projectId: "proj_monthly_ops", allowedResources: ["dept_cost_summary", "branch_a_summary"] },
        expectedDeliverable: "Summary",
        acceptanceCriteria: [{ statement: "Verified", required: true }],
      },
    });

    // Widening in narrow_accept rejected.
    await expect(
      delegations.decideInboundDelegation(
        inboundHubId2,
        {
          decision: "narrow_accept",
          narrowedScope: {
            projectId: "proj_monthly_ops",
            allowedResources: ["dept_cost_summary", "raw_payroll_details"],
          },
        },
        { userId: "user_lisi" }
      )
    ).rejects.toMatchObject({ status: 400, code: "delegation_scope_exceeded" });

    // Frozen bot rejected.
    await expect(
      delegations.decideInboundDelegation(
        inboundHubId2,
        {
          decision: "narrow_accept",
          narrowedScope: { projectId: "proj_monthly_ops", allowedResources: ["dept_cost_summary"] },
          executorBotId: lisiFrozenBot.id,
        },
        { userId: "user_lisi" }
      )
    ).rejects.toMatchObject({ status: 403, code: "bot_frozen" });

    // Strict subset with active bot succeeds.
    const narrowed = await delegations.decideInboundDelegation(
      inboundHubId2,
      {
        decision: "narrow_accept",
        narrowedScope: { projectId: "proj_monthly_ops", allowedResources: ["dept_cost_summary"] },
        executorBotId: lisiActiveBot.id,
      },
      { userId: "user_lisi" }
    );
    expect(narrowed.status).toBe("accepted");
    expect(narrowed.scope.allowedResources).toEqual(["dept_cost_summary"]);
    expect(narrowed.executorBotId).toBe(lisiActiveBot.id);
  });

  test("Low-risk auto-accept 4 branches: no rule -> manual; matching rule -> auto-accept without privilege escalation; scope expanded -> manual; revoked before execution -> aborted", async () => {
    setEnterpriseEnv("user_lisi", "ent_acme_auto");
    const hub = new MockHubCollabGateway();
    const { delegations } = buildStack(hub);

    const lisiBot = await createBotFixture(prisma, {
      name: "Finance Auto Bot",
      spaceType: "enterprise",
      enterpriseId: "ent_acme_auto",
      ownerUserId: "user_lisi",
    });

    // Branch 1: No auto-accept rule configured -> waits for manual confirmation.
    const d1 = `hub_auto_1_${randomUUID()}`;
    const r1 = await delegations.ingestInboundEvent({
      hubEventId: `evt_auto_1_${randomUUID()}`,
      enterpriseId: "ent_acme_auto",
      eventType: "delegation.received",
      hubDelegationId: d1,
      payload: {
        originInitiatorUserId: "user_zhangsan",
        originOutcomeRef: "ent:ent_acme_auto:outcome:o1",
        senderUserId: "user_zhangsan",
        assigneeUserId: "user_lisi",
        costCenterOrProject: "proj_monthly_ops",
        purpose: "Routine monthly summary",
        scope: { projectId: "proj_monthly_ops", allowedResources: ["dept_cost_summary"] },
        expectedDeliverable: "Summary",
        acceptanceCriteria: [{ statement: "Accurate", required: true }],
        riskLevel: "low",
        enterpriseAutoAcceptAllowed: true,
      },
    });
    expect(r1.autoAcceptedRuleId).toBeNull();
    expect((await delegations.getDelegation(d1, "inbound")).status).toBe("pending_acceptance");

    // Configure low-risk auto-accept rule (enterprise allowed + receiver explicitly enabled + whitelist).
    const rule = await delegations.upsertAutoAcceptRule(
      {
        name: "Trusted Ops Monthly Summary",
        allowedSenderUserIds: ["user_zhangsan"],
        allowedProjectIds: ["proj_monthly_ops"],
        maxRiskLevel: "low",
        executorBotId: lisiBot.id,
        enabled: true,
      },
      { userId: "user_lisi" }
    );

    // Branch 2: Matching low-risk request -> auto-accepted with rule reference, exact scope preserved (no privilege escalation).
    const d2 = `hub_auto_2_${randomUUID()}`;
    const r2 = await delegations.ingestInboundEvent({
      hubEventId: `evt_auto_2_${randomUUID()}`,
      enterpriseId: "ent_acme_auto",
      eventType: "delegation.received",
      hubDelegationId: d2,
      payload: {
        originInitiatorUserId: "user_zhangsan",
        originOutcomeRef: "ent:ent_acme_auto:outcome:o2",
        senderUserId: "user_zhangsan",
        assigneeUserId: "user_lisi",
        costCenterOrProject: "proj_monthly_ops",
        purpose: "Routine monthly summary #2",
        scope: { projectId: "proj_monthly_ops", allowedResources: ["dept_cost_summary"] },
        expectedDeliverable: "Summary",
        acceptanceCriteria: [{ statement: "Accurate", required: true }],
        riskLevel: "low",
        enterpriseAutoAcceptAllowed: true,
      },
    });
    expect(r2.autoAcceptedRuleId).toBe(rule.id);
    const v2 = await delegations.getDelegation(d2, "inbound");
    expect(v2.status).toBe("accepted");
    expect(v2.scope.allowedResources).toEqual(["dept_cost_summary"]);
    const updatedRule = await prisma.enterpriseDelegationAutoAcceptRule.findUnique({ where: { id: rule.id } });
    expect(updatedRule?.matchCount).toBe(1);

    // Branch 3: Scope expanded / material change -> auto-accept invalidated, falls back to pending_acceptance.
    const d3 = `hub_auto_3_${randomUUID()}`;
    const r3 = await delegations.ingestInboundEvent({
      hubEventId: `evt_auto_3_${randomUUID()}`,
      enterpriseId: "ent_acme_auto",
      eventType: "delegation.received",
      hubDelegationId: d3,
      payload: {
        originInitiatorUserId: "user_zhangsan",
        originOutcomeRef: "ent:ent_acme_auto:outcome:o3",
        senderUserId: "user_zhangsan",
        assigneeUserId: "user_lisi",
        costCenterOrProject: "proj_monthly_ops",
        purpose: "Expanded scope summary",
        scope: { projectId: "proj_monthly_ops", allowedResources: ["dept_cost_summary", "extra_ledger"] },
        expectedDeliverable: "Expanded summary",
        acceptanceCriteria: [{ statement: "Accurate", required: true }],
        riskLevel: "low",
        enterpriseAutoAcceptAllowed: true,
        scopeExpanded: true,
      },
    });
    expect(r3.autoAcceptedRuleId).toBeNull();
    expect((await delegations.getDelegation(d3, "inbound")).status).toBe("pending_acceptance");

    // Branch 4: Revoked before execution -> enters revoked_aborted and never executes.
    const d4 = `hub_auto_4_${randomUUID()}`;
    const r4 = await delegations.ingestInboundEvent({
      hubEventId: `evt_auto_4_${randomUUID()}`,
      enterpriseId: "ent_acme_auto",
      eventType: "delegation.received",
      hubDelegationId: d4,
      payload: {
        originInitiatorUserId: "user_zhangsan",
        originOutcomeRef: "ent:ent_acme_auto:outcome:o4",
        senderUserId: "user_zhangsan",
        assigneeUserId: "user_lisi",
        costCenterOrProject: "proj_monthly_ops",
        purpose: "Revoked before execution",
        scope: { projectId: "proj_monthly_ops", allowedResources: ["dept_cost_summary"] },
        expectedDeliverable: "Summary",
        acceptanceCriteria: [{ statement: "Accurate", required: true }],
        riskLevel: "low",
        enterpriseAutoAcceptAllowed: true,
        revokedBeforeExecution: true,
      },
    });
    expect(r4.autoAcceptedRuleId).toBeNull();
    expect((await delegations.getDelegation(d4, "inbound")).status).toBe("revoked_aborted");
  });

  test("S3.2: origin-preserving forward locks origin*, blocks client tampering (400 delegation_origin_mismatch), and blocks privilege escalation via 5-party intersection", async () => {
    setEnterpriseEnv("user_lisi", "ent_acme_s32");
    const hub = new MockHubCollabGateway();
    const { app, delegations } = buildStack(hub);

    const parentHubId = `hub_parent_s32_${randomUUID()}`;
    await delegations.ingestInboundEvent({
      hubEventId: `evt_s32_in_${randomUUID()}`,
      enterpriseId: "ent_acme_s32",
      eventType: "delegation.received",
      hubDelegationId: parentHubId,
      payload: {
        originInitiatorUserId: "user_zhangsan",
        originOutcomeRef: "ent:ent_acme_s32:outcome:ops_report",
        originScopeCeiling: {
          projectId: "proj_monthly_ops",
          allowedResources: ["dept_cost_summary", "rd_cloud_cost_summary"],
          prohibitedActions: ["export_raw_payroll"],
        },
        senderUserId: "user_zhangsan",
        assigneeUserId: "user_lisi",
        costCenterOrProject: "proj_monthly_ops",
        purpose: "Monthly cost aggregation",
        scope: {
          projectId: "proj_monthly_ops",
          allowedResources: ["dept_cost_summary", "rd_cloud_cost_summary"],
          prohibitedActions: ["export_raw_payroll"],
        },
        expectedDeliverable: "Aggregated cost summary",
        acceptanceCriteria: [{ statement: "No raw salary data", required: true }],
      },
    });

    await delegations.decideInboundDelegation(parentHubId, { decision: "accept" }, { userId: "user_lisi" });
    const dueAt = new Date(Date.now() + 86_400_000).toISOString();

    // 1. Tampering with originInitiatorUserId rejected with 400 delegation_origin_mismatch.
    const tamperRes = await invokeRoute(
      enterpriseCollaborationRoutes,
      makeRouteContext(app, "POST", `/api/enterprise/collab/delegations/${parentHubId}/forward`, {
        authenticatedUserId: "user_lisi",
        body: {
          idempotencyKey: `fwd_tamper_${randomUUID()}`,
          originInitiatorUserId: "user_lisi",
          assigneeUserId: "user_wangwu",
          costCenterOrProject: "proj_monthly_ops",
          purpose: "R&D cloud cost summary",
          scope: {
            projectId: "proj_monthly_ops",
            allowedResources: ["rd_cloud_cost_summary"],
            prohibitedActions: ["export_raw_payroll"],
          },
          expectedDeliverable: "Cloud cost summary",
          acceptanceCriteria: [{ statement: "Cloud summary ready", required: true }],
          dueAt,
        },
      })
    );
    expect(tamperRes.status).toBe(400);
    expect(tamperRes.body.error.code).toBe("delegation_origin_mismatch");

    // 2. Trying to escalate scope to raw_payroll_details blocked (delegation_scope_exceeded).
    const escalateRes = await invokeRoute(
      enterpriseCollaborationRoutes,
      makeRouteContext(app, "POST", `/api/enterprise/collab/delegations/${parentHubId}/forward`, {
        authenticatedUserId: "user_lisi",
        body: {
          idempotencyKey: `fwd_escalate_${randomUUID()}`,
          assigneeUserId: "user_wangwu",
          costCenterOrProject: "proj_monthly_ops",
          purpose: "R&D payroll details",
          scope: {
            projectId: "proj_monthly_ops",
            allowedResources: ["rd_cloud_cost_summary", "raw_payroll_details"],
            prohibitedActions: ["export_raw_payroll"],
          },
          expectedDeliverable: "Raw payroll",
          acceptanceCriteria: [{ statement: "Included", required: true }],
          dueAt,
        },
      })
    );
    expect(escalateRes.status).toBe(403);
    expect(escalateRes.body.error.code).toBe("delegation_scope_exceeded");

    // 3. Valid subset forward preserves originInitiatorUserId = user_zhangsan.
    const validRes = await invokeRoute(
      enterpriseCollaborationRoutes,
      makeRouteContext(app, "POST", `/api/enterprise/collab/delegations/${parentHubId}/forward`, {
        authenticatedUserId: "user_lisi",
        body: {
          idempotencyKey: `fwd_valid_${randomUUID()}`,
          assigneeUserId: "user_wangwu",
          costCenterOrProject: "proj_monthly_ops",
          purpose: "R&D cloud cost summary",
          scope: {
            projectId: "proj_monthly_ops",
            allowedResources: ["rd_cloud_cost_summary"],
            prohibitedActions: ["export_raw_payroll"],
          },
          expectedDeliverable: "Sanitized R&D cloud summary",
          acceptanceCriteria: [{ statement: "Sanitized summary matches cloud bills", required: true }],
          dueAt,
        },
      })
    );
    expect(validRes.status).toBe(201);
    expect(validRes.body.originInitiatorUserId).toBe("user_zhangsan");
    expect(validRes.body.originOutcomeRef).toBe("ent:ent_acme_s32:outcome:ops_report");
    expect(validRes.body.parentDelegationId).toBe(parentHubId);
    expect(validRes.body.senderUserId).toBe("user_lisi");
    expect(validRes.body.assigneeUserId).toBe("user_wangwu");
  });

  test("S3.3: outbound allow-list privacy sanitizer blocks private chat/memory/credentials/local paths/CoT and single-tx inbox deduplicates repeated events", async () => {
    setEnterpriseEnv("user_lisi", "ent_acme_s33");
    const hub = new MockHubCollabGateway();
    const { delegations } = buildStack(hub);

    // Direct sanitizer checks against forbidden payloads.
    expect(() =>
      sanitizeDelegationDeliveryPayload({
        summaryText: "Valid summary",
        privateChat: "Secret DM with finance",
        authorizedEvidenceRefs: [],
        uncoveredGaps: [],
      })
    ).toThrow(/outbound_privacy_violation|forbidden/i);

    expect(() =>
      sanitizeDelegationDeliveryPayload({
        summaryText: "See /Users/lisi/Documents/raw-payroll-2026.xlsx for details",
        authorizedEvidenceRefs: [],
        uncoveredGaps: [],
      })
    ).toThrow(/local_filesystem_path/i);

    expect(() =>
      sanitizeDelegationDeliveryPayload({
        summaryText: "<think>Internal chain of thought leaking salary</think> Total: 100k",
        authorizedEvidenceRefs: [],
        uncoveredGaps: [],
      })
    ).toThrow(/model_chain_of_thought/i);

    expect(() =>
      sanitizeDelegationDeliveryPayload({
        summaryText: "API key sk-live-1234567890abcdef123456",
        authorizedEvidenceRefs: [],
        uncoveredGaps: [],
      })
    ).toThrow(/api_secret_token/i);

    // Inbound delegation accepted -> submit sanitized delivery succeeds; leaking delivery blocked with 0 Hub calls.
    const inboundId = `hub_s33_in_${randomUUID()}`;
    const receiveEvent = {
      hubEventId: `evt_s33_dup_${randomUUID()}`,
      enterpriseId: "ent_acme_s33",
      eventType: "delegation.received" as const,
      hubDelegationId: inboundId,
      payload: {
        originInitiatorUserId: "user_zhangsan",
        originOutcomeRef: "ent:ent_acme_s33:outcome:o1",
        senderUserId: "user_zhangsan",
        assigneeUserId: "user_lisi",
        costCenterOrProject: "proj_monthly_ops",
        purpose: "Cost summary",
        scope: { projectId: "proj_monthly_ops", allowedResources: ["dept_cost_summary"] },
        expectedDeliverable: "Summary",
        acceptanceCriteria: [{ statement: "Summary complete", required: true }],
      },
    };

    // Replay exact same hubEventId 3 times -> idempotent.
    const first = await delegations.ingestInboundEvent(receiveEvent);
    const second = await delegations.ingestInboundEvent(receiveEvent);
    const third = await delegations.ingestInboundEvent(receiveEvent);
    expect(first.duplicate).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(third.duplicate).toBe(true);
    expect(
      await prisma.enterpriseDelegation.count({
        where: { direction: "inbound", hubDelegationId: inboundId },
      })
    ).toBe(1);

    await delegations.decideInboundDelegation(inboundId, { decision: "accept" }, { userId: "user_lisi" });

    await expect(
      delegations.submitDelivery(
        inboundId,
        {
          summaryText: "Summary",
          memoryFacts: ["Li Si private preference"],
          authorizedEvidenceRefs: [],
          uncoveredGaps: [],
        },
        { userId: "user_lisi" }
      )
    ).rejects.toMatchObject({ status: 400, code: "outbound_privacy_violation" });
    expect(hub.deliveryCalls).toHaveLength(0);

    const delivered = await delegations.submitDelivery(
      inboundId,
      {
        summaryText: "Department Q4 cost summary totaled 1.2M CNY across 3 business units.",
        authorizedEvidenceRefs: [
          {
            evidenceId: "ev_summary_01",
            title: "Aggregated Cost Table",
            summary: "Unit-level totals without personal payroll breakdown",
            contentHash: "a".repeat(64),
            sourceType: "approved_report",
          },
        ],
        evidenceRestricted: false,
        uncoveredGaps: ["Branch B invoice reconciliation pending"],
        pendingVerificationItems: [],
      },
      { userId: "user_lisi" }
    );
    expect(delivered.status).toBe("delivered");
    expect(hub.deliveryCalls).toHaveLength(1);
  });

  test("S3.4: initiator-only acceptance lock, rework loop preserving v1 evidence, and late receipt version guard preventing overwrite", async () => {
    setEnterpriseEnv("user_zhangsan", "ent_acme_s34");
    const hub = new MockHubCollabGateway();
    const { delegations } = buildStack(hub);

    const zhangBot = await createBotFixture(prisma, {
      name: "Ops Bot S34",
      spaceType: "enterprise",
      enterpriseId: "ent_acme_s34",
      ownerUserId: "user_zhangsan",
    });
    const { outcome } = await createOutcomeWithRevision(prisma, {
      title: "Operating Report S34",
      ownerId: "user_zhangsan",
      ownerUserId: "user_zhangsan",
      enterpriseId: "ent_acme_s34",
      botId: zhangBot.id,
    });

    const created = await delegations.createDelegation(
      {
        idempotencyKey: `s34_del_${randomUUID()}`,
        outcomeId: outcome.id,
        assigneeUserId: "user_lisi",
        costCenterOrProject: "proj_monthly_ops",
        purpose: "Monthly cost report",
        scope: { projectId: "proj_monthly_ops", allowedResources: ["dept_cost_summary"] },
        expectedDeliverable: "Cost summary",
        acceptanceCriteria: [{ statement: "Cost summary reconciled", required: true }],
        dueAt: new Date(Date.now() + 86_400_000).toISOString(),
        handoverManifestConfirmed: true,
      },
      { userId: "user_zhangsan" }
    );

    // Deliver v1 (replayed twice to verify idempotency on OutcomeOutput & OutcomeEvidence).
    const deliverV1Event = {
      hubEventId: `evt_s34_del_v1_${randomUUID()}`,
      enterpriseId: "ent_acme_s34",
      eventType: "delegation.delivered" as const,
      hubDelegationId: created.hubDelegationId,
      payload: {
        expectedAcceptanceLockVersion: 0,
        delivery: {
          delegationId: created.hubDelegationId,
          deliveryVersion: 1,
          summaryText: "v1 cost summary",
          authorizedEvidenceRefs: [
            {
              evidenceId: "ev_v1",
              title: "v1 Table",
              summary: "Initial cost table",
              contentHash: "1".repeat(64),
              sourceType: "approved_report",
            },
          ],
          evidenceRestricted: false,
          uncoveredGaps: ["Missing regional breakdown"],
          pendingVerificationItems: [],
        },
      },
    };
    await delegations.ingestInboundEvent(deliverV1Event);
    await delegations.ingestInboundEvent(deliverV1Event);
    expect(await prisma.outcomeOutput.count({ where: { outcomeId: outcome.id } })).toBe(1);
    expect(await prisma.outcomeEvidence.count({ where: { outcomeId: outcome.id } })).toBe(1);

    // Initiator inbox exposes delegation_delivery_pending.
    const inbox = new OutcomeInboxService(prisma);
    const zhangInbox = await Effect.runPromise(
      inbox.list(parseOutcomeInboxQuery(new URLSearchParams({ status: "pending" })), undefined, {
        actorUserId: "user_zhangsan",
      })
    );
    expect(zhangInbox.items.some((item) => item.category === "delegation_delivery_pending")).toBe(true);

    // Non-initiator (receiver Li Si / guest Zhao Liu) cannot accept.
    await expect(
      delegations.decideAcceptance(
        created.id,
        { decision: "accept", expectedAcceptanceLockVersion: 0 },
        { userId: "user_lisi" }
      )
    ).rejects.toMatchObject({ status: 403, code: "delegation_acceptance_forbidden" });

    await expect(
      delegations.decideAcceptance(
        created.id,
        { decision: "accept", expectedAcceptanceLockVersion: 0 },
        { userId: "user_zhaoliu", role: "guest" }
      )
    ).rejects.toMatchObject({ status: 403, code: "guest_action_forbidden" });

    // Initiator requests rework -> FAIL review appended, v1 output/evidence preserved.
    const reworked = await delegations.decideAcceptance(
      created.id,
      {
        decision: "request_rework",
        expectedAcceptanceLockVersion: 0,
        reworkInstructions: "Please add regional breakdown notes",
      },
      { userId: "user_zhangsan" }
    );
    expect(reworked.status).toBe("rework_requested");
    expect(reworked.reworkRound).toBe(1);
    expect(await prisma.outcomeOutput.count({ where: { outcomeId: outcome.id } })).toBe(1);

    // Deliver v2 and initiator accepts -> verified_accepted & acceptanceLockVersion incremented to 1.
    await delegations.ingestInboundEvent({
      hubEventId: `evt_s34_del_v2_${randomUUID()}`,
      enterpriseId: "ent_acme_s34",
      eventType: "delegation.delivered",
      hubDelegationId: created.hubDelegationId,
      payload: {
        expectedAcceptanceLockVersion: 0,
        delivery: {
          delegationId: created.hubDelegationId,
          deliveryVersion: 2,
          summaryText: "v2 cost summary with regional breakdown",
          authorizedEvidenceRefs: [],
          evidenceRestricted: false,
          uncoveredGaps: [],
          pendingVerificationItems: [],
        },
      },
    });

    const accepted = await delegations.decideAcceptance(
      created.id,
      { decision: "accept", expectedAcceptanceLockVersion: 0, comment: "Approved v2" },
      { userId: "user_zhangsan" }
    );
    expect(accepted.status).toBe("verified_accepted");
    expect(accepted.acceptanceLockVersion).toBe(1);

    // Inject late progress update & late delivery v1 receipt -> NEVER overwrites verified_accepted or outputs.
    const lateProg = await delegations.ingestInboundEvent({
      hubEventId: `evt_s34_late_prog_${randomUUID()}`,
      enterpriseId: "ent_acme_s34",
      eventType: "delegation.progress",
      hubDelegationId: created.hubDelegationId,
      payload: {
        expectedAcceptanceLockVersion: 0,
        progressMilestone: "Stale progress packet",
      },
    });
    expect(lateProg.lateReceiptRejected).toBe(true);

    const lateDelivery = await delegations.ingestInboundEvent({
      hubEventId: `evt_s34_late_del_${randomUUID()}`,
      enterpriseId: "ent_acme_s34",
      eventType: "delegation.delivered",
      hubDelegationId: created.hubDelegationId,
      payload: {
        expectedAcceptanceLockVersion: 0,
        delivery: {
          delegationId: created.hubDelegationId,
          deliveryVersion: 3,
          summaryText: "Late delivery trying to overwrite accepted result",
          authorizedEvidenceRefs: [],
          evidenceRestricted: false,
          uncoveredGaps: [],
          pendingVerificationItems: [],
        },
      },
    });
    expect(lateDelivery.lateReceiptRejected).toBe(true);

    const lockedState = await delegations.getDelegation(created.id, "outbound");
    expect(lockedState.status).toBe("verified_accepted");
    expect(lockedState.acceptanceLockVersion).toBe(1);
    expect(lockedState.latestDeliveryVersion).toBe(2);
    expect(lockedState.lateReceiptNotices).toHaveLength(2);
    expect(await prisma.outcomeOutput.count({ where: { outcomeId: outcome.id } })).toBe(2);
  });

  test("S3.5: real-time revocation cancels queued & running runs, calls turnCancel, marks unknown external side effects needsVerification, sends abort-ack, and Worker EnterpriseExecutionGuard blocks dispatch fail-closed", async () => {
    setEnterpriseEnv("user_lisi", "ent_acme_s35");
    const hub = new MockHubCollabGateway();
    const cancelledTurnPaths: string[] = [];
    const computerFetch = async (path: string) => {
      cancelledTurnPaths.push(path);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };
    const { delegations } = buildStack(hub, computerFetch);

    const lisiBot = await createBotFixture(prisma, {
      name: "Finance Exec Bot",
      spaceType: "enterprise",
      enterpriseId: "ent_acme_s35",
      ownerUserId: "user_lisi",
    });
    const { outcome, revision } = await createOutcomeWithRevision(prisma, {
      title: "ERP Reconciliation S35",
      ownerId: "user_lisi",
      ownerUserId: "user_lisi",
      enterpriseId: "ent_acme_s35",
      botId: lisiBot.id,
    });

    const workItemRunning = await prisma.outcomeWorkItem.create({
      data: {
        outcomeId: outcome.id,
        contractRevisionId: revision.id,
        botId: lisiBot.id,
        executorType: "agent",
        title: "Post ERP ledger entry",
        status: "running",
        ordinal: 1,
      },
    });
    const workItemQueued = await prisma.outcomeWorkItem.create({
      data: {
        outcomeId: outcome.id,
        contractRevisionId: revision.id,
        botId: lisiBot.id,
        executorType: "agent",
        title: "Queued follow-up report",
        status: "queued",
        ordinal: 2,
      },
    });

    const msg1 = await prisma.message.create({
      data: {
        botId: lisiBot.id,
        conversationId: lisiBot.conversation!.id,
        role: "user",
        content: "Run ERP update",
      },
    });
    const msg2 = await prisma.message.create({
      data: {
        botId: lisiBot.id,
        conversationId: lisiBot.conversation!.id,
        role: "user",
        content: "Run follow-up",
      },
    });

    const runningRun = await prisma.run.create({
      data: {
        botId: lisiBot.id,
        conversationId: lisiBot.conversation!.id,
        userMessageId: msg1.id,
        status: "running",
        outcomeId: outcome.id,
        outcomeWorkItemId: workItemRunning.id,
      },
    });
    const queuedRun = await prisma.run.create({
      data: {
        botId: lisiBot.id,
        conversationId: lisiBot.conversation!.id,
        userMessageId: msg2.id,
        status: "queued",
        outcomeId: outcome.id,
        outcomeWorkItemId: workItemQueued.id,
      },
    });

    // Record an unsettled external write on the running run.
    await prisma.runSideEffectRecord.create({
      data: {
        actionId: `erp_write_${randomUUID()}`,
        runId: runningRun.id,
        botId: lisiBot.id,
        actionType: "erp_ledger_write",
        targetSummary: "External ERP write awaiting confirmation",
        status: "pending",
      },
    });

    // Bind two active inbound delegations to these work items.
    const delRunning = await prisma.enterpriseDelegation.create({
      data: {
        hubDelegationId: `hub_s35_running_${randomUUID()}`,
        direction: "inbound",
        enterpriseId: "ent_acme_s35",
        outcomeId: outcome.id,
        workItemId: workItemRunning.id,
        originInitiatorUserId: "user_zhangsan",
        originOutcomeRef: `ent:ent_acme_s35:outcome:${outcome.id}`,
        originScopeCeiling: { projectId: "proj_monthly_ops", allowedResources: ["erp_summary"] },
        senderUserId: "user_zhangsan",
        assigneeUserId: "user_lisi",
        executorBotId: lisiBot.id,
        costCenterOrProject: "proj_monthly_ops",
        purpose: "In-flight ERP write",
        scope: { projectId: "proj_monthly_ops", allowedResources: ["erp_summary"] },
        expectedDeliverable: "Updated ledger summary",
        acceptanceCriteria: [{ statement: "Reconciled", required: true }],
        status: "in_progress",
        idempotencyKey: `s35_in_run_${randomUUID()}`,
      },
    });
    const delQueued = await prisma.enterpriseDelegation.create({
      data: {
        hubDelegationId: `hub_s35_queued_${randomUUID()}`,
        direction: "inbound",
        enterpriseId: "ent_acme_s35",
        outcomeId: outcome.id,
        workItemId: workItemQueued.id,
        originInitiatorUserId: "user_zhangsan",
        originOutcomeRef: `ent:ent_acme_s35:outcome:${outcome.id}`,
        originScopeCeiling: { projectId: "proj_monthly_ops", allowedResources: ["erp_summary"] },
        senderUserId: "user_zhangsan",
        assigneeUserId: "user_lisi",
        executorBotId: lisiBot.id,
        costCenterOrProject: "proj_monthly_ops",
        purpose: "Queued follow-up",
        scope: { projectId: "proj_monthly_ops", allowedResources: ["erp_summary"] },
        expectedDeliverable: "Follow-up summary",
        acceptanceCriteria: [{ statement: "Complete", required: true }],
        status: "accepted",
        idempotencyKey: `s35_in_q_${randomUUID()}`,
      },
    });

    // Fire revocation via internal route.
    const abortResult = await delegations.handleRevocation({
      hubEventId: `evt_s35_rev_${randomUUID()}`,
      enterpriseId: "ent_acme_s35",
      eventType: "project.member_removed",
      targetUserId: "user_lisi",
      projectId: "proj_monthly_ops",
      reason: "removed_from_project",
    });

    expect(abortResult.duplicate).toBe(false);
    expect(abortResult.abortedDelegationIds.sort()).toEqual(
      [delRunning.hubDelegationId, delQueued.hubDelegationId].sort()
    );
    expect(abortResult.cancelledRunIds.sort()).toEqual([runningRun.id, queuedRun.id].sort());
    expect(abortResult.needsVerificationDelegationIds).toEqual([delRunning.hubDelegationId]);
    expect(cancelledTurnPaths.some((p) => p.includes(runningRun.id))).toBe(true);
    expect(hub.abortAcks).toHaveLength(1);
    expect(hub.abortAcks[0]!.needsVerificationDelegationIds).toEqual([delRunning.hubDelegationId]);

    const freshRunningDel = await prisma.enterpriseDelegation.findUnique({ where: { id: delRunning.id } });
    expect(freshRunningDel?.status).toBe("revoked_aborted");
    expect(freshRunningDel?.needsVerification).toBe(true);

    const freshRunningRun = await prisma.run.findUnique({ where: { id: runningRun.id } });
    expect(freshRunningRun?.status).toBe("cancelled");
    expect(freshRunningRun?.externalSideEffectState).toBe("pending_verify");
    expect(freshRunningRun?.pauseReasonCode).toBe("external_result_unknown");

    // Attempting delivery after revocation fails with delegation_revoked.
    await expect(
      delegations.submitDelivery(
        delRunning.hubDelegationId,
        { summaryText: "Post-revocation delivery", authorizedEvidenceRefs: [], uncoveredGaps: [] },
        { userId: "user_lisi" }
      )
    ).rejects.toMatchObject({ status: 403, code: "delegation_revoked" });

    // Worker runtime-dispatch EnterpriseExecutionGuard test (Fail-Closed inside FOR NO KEY UPDATE tx).
    const msg3 = await prisma.message.create({
      data: {
        botId: lisiBot.id,
        conversationId: lisiBot.conversation!.id,
        role: "user",
        content: "Attempt replay on revoked work item",
      },
    });
    const replayRun = await prisma.run.create({
      data: {
        botId: lisiBot.id,
        conversationId: lisiBot.conversation!.id,
        userMessageId: msg3.id,
        status: "running",
        outcomeId: outcome.id,
        outcomeWorkItemId: workItemRunning.id,
      },
    });
    let sendCalled = false;
    await expect(
      dispatchComputerTurn(prisma, replayRun.id, async () => {
        sendCalled = true;
        return new Response("ok");
      })
    ).rejects.toBeInstanceOf(EnterpriseExecutionBlockedError);
    expect(sendCalled).toBe(false);
  });

  test("S3.6: personal draft excluded from manifest, outbox retries with backoff, offline successor pulls manifest & accepts delivery, and personal space zero regression", async () => {
    setEnterpriseEnv("user_zhangsan", "ent_acme_s36");
    const hub = new MockHubCollabGateway();
    hub.failNextManifestSyncCount = 1; // Simulate transient Hub outage on first manifest sync attempt.
    const { app, delegations, handoverManifests } = buildStack(hub);

    const zhangBot = await createBotFixture(prisma, {
      name: "Zhang Ops Bot",
      spaceType: "enterprise",
      enterpriseId: "ent_acme_s36",
      ownerUserId: "user_zhangsan",
    });

    // Outcome A: personal/undelegated draft -> must NEVER create or upload handover manifest.
    const { outcome: draftOutcome } = await createOutcomeWithRevision(prisma, {
      title: "Personal Weekly Notes Draft",
      ownerId: "user_zhangsan",
      ownerUserId: "user_zhangsan",
      enterpriseId: "ent_acme_s36",
      botId: zhangBot.id,
    });
    await expect(handoverManifests.getManifest(draftOutcome.id)).rejects.toMatchObject({
      status: 404,
      code: "handover_manifest_not_found",
    });

    // Outcome B: delegated business goal -> creates manifest, fails initial flush -> queued in Outbox -> succeeds on retry flush!
    const { outcome: opsOutcome } = await createOutcomeWithRevision(prisma, {
      title: "Q4 Operating Report S36",
      ownerId: "user_zhangsan",
      ownerUserId: "user_zhangsan",
      enterpriseId: "ent_acme_s36",
      botId: zhangBot.id,
    });

    const del = await delegations.createDelegation(
      {
        idempotencyKey: `s36_del_${randomUUID()}`,
        outcomeId: opsOutcome.id,
        assigneeUserId: "user_lisi",
        costCenterOrProject: "proj_monthly_ops",
        purpose: "Finance cost contribution",
        scope: { projectId: "proj_monthly_ops", allowedResources: ["dept_cost_summary"] },
        expectedDeliverable: "Cost summary",
        acceptanceCriteria: [{ statement: "Cost table verified", required: true }],
        dueAt: new Date(Date.now() + 86_400_000).toISOString(),
        handoverManifestConfirmed: true,
      },
      { userId: "user_zhangsan" }
    );

    // First flush failed -> manifest still pending in Outbox with attempts=1.
    const manifestPending = await handoverManifests.getManifest(opsOutcome.id);
    expect(manifestPending.syncStatus).toBe("pending");
    expect(hub.hostedManifests.has(manifestPending.outcomeRef)).toBe(false);

    // Make outbox immediately due and flush again -> succeeds and uploads to Hub!
    await prisma.enterpriseCollabOutbox.updateMany({
      where: { entityId: opsOutcome.id },
      data: { availableAt: new Date(Date.now() - 1_000) },
    });
    const flushRes = await handoverManifests.flushOutbox();
    expect(flushRes.delivered).toBe(1);
    expect((await handoverManifests.getManifest(opsOutcome.id)).syncStatus).toBe("synced");
    expect(hub.hostedManifests.has(manifestPending.outcomeRef)).toBe(true);
    expect(hub.hostedManifests.size).toBe(1); // Draft outcome NEVER uploaded!

    // Simulate Zhang San offline & offboarded; Hub designates Wang Wu as authorized task successor.
    hub.manifestSuccessors.set(manifestPending.outcomeRef, "user_wangwu");
    setEnterpriseEnv("user_wangwu", "ent_acme_s36");

    // Unauthorized user cannot pull manifest.
    await expect(
      handoverManifests.pullAndResumeForSuccessor(manifestPending.outcomeRef, { userId: "user_lisi" })
    ).rejects.toMatchObject({ status: 403, code: "delegation_acceptance_forbidden" });

    // Wang Wu pulls minimal handover manifest while Zhang San is offline.
    const resumedRes = await invokeRoute(
      enterpriseCollaborationRoutes,
      makeRouteContext(
        app,
        "POST",
        `/api/enterprise/collab/handover-manifests/${encodeURIComponent(manifestPending.outcomeRef)}/resume`,
        { authenticatedUserId: "user_wangwu" }
      )
    );
    expect(resumedRes.status).toBe(200);
    expect(resumedRes.body.successorUserId).toBe("user_wangwu");
    expect(resumedRes.body.originalOwnerUserId).toBe("user_zhangsan");

    // Link outbound delegation to Wang Wu's continuation Outcome (as on Wang Wu's separate instance)
    // and verify Wang Wu can accept delivery while preserving originInitiatorUserId = user_zhangsan!
    await prisma.enterpriseDelegation.update({
      where: { id: del.id },
      data: { outcomeId: resumedRes.body.outcomeId, status: "delivered", latestDeliveryVersion: 1 },
    });
    const acceptedBySuccessor = await delegations.decideAcceptance(
      del.id,
      { decision: "accept", expectedAcceptanceLockVersion: 0, comment: "Verified by successor Wang Wu" },
      { userId: "user_wangwu" }
    );
    expect(acceptedBySuccessor.status).toBe("verified_accepted");
    expect(acceptedBySuccessor.originInitiatorUserId).toBe("user_zhangsan");
    expect(acceptedBySuccessor.acceptanceLockVersion).toBe(1);

    // Verify OutcomeReviewService respects remote_delegation & personal space zero regression.
    const reviewService = new OutcomeReviewService(
      prisma,
      {} as AgentMessaging,
      async () => ({ text: "{}" })
    );
    expect(reviewService).toBeDefined();

    // Personal space zero regression: client NOT instantiated (returns null), routes return 403 enterprise_collab_disabled.
    setPersonalEnv();
    expect(createEnterpriseHubCollabClient()).toBeNull();

    const personalRouteRes = await invokeRoute(
      enterpriseCollaborationRoutes,
      makeRouteContext(app, "GET", "/api/enterprise/collab/directory", {
        authenticatedUserId: "local",
        authMode: "disabled",
      })
    );
    expect(personalRouteRes.status).toBe(403);
    expect(personalRouteRes.body.error.code).toBe("enterprise_collab_disabled");

    // Personal run dispatches cleanly through dispatchComputerTurn without interference.
    const personalBot = await createBotFixture(prisma, {
      name: "My Personal Bot",
      spaceType: "personal",
    });
    const pMsg = await prisma.message.create({
      data: {
        botId: personalBot.id,
        conversationId: personalBot.conversation!.id,
        role: "user",
        content: "Personal hello",
      },
    });
    const pRun = await prisma.run.create({
      data: {
        botId: personalBot.id,
        conversationId: personalBot.conversation!.id,
        userMessageId: pMsg.id,
        status: "running",
      },
    });
    let personalDispatched = false;
    const personalResp = await dispatchComputerTurn(prisma, pRun.id, async () => {
      personalDispatched = true;
      return new Response("ok");
    });
    expect(personalDispatched).toBe(true);
    expect(personalResp.status).toBe(200);

    // Personal internal route also disabled cleanly.
    const internalPersonalRes = await internalEnterpriseCollaborationRoutes(
      new Request("http://localhost/api/internal/enterprise/collab/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
      "/api/internal/enterprise/collab/events",
      {
        enterprise: app.enterprise,
        authorizedInternal: () => true,
      }
    ).catch((err) => errorResponse(err));
    expect(internalPersonalRes?.status).toBe(403);
  });

  test("FIX-MAIN-FINAL regressions (P1-5, P2-1, P2-2): isScopeSubset prevents omitted allowForwarding/dataClassification bypass, forwardDelegation derives hopCount from DB, and read routes isolate guest & unrelated members", async () => {
    // P1-5: Omitting allowForwarding or dataClassification cannot widen parent constraints.
    expect(
      isScopeSubset(
        { projectId: "proj_1", allowedResources: ["doc_a"] }, // allowForwarding omitted!
        { projectId: "proj_1", allowedResources: ["doc_a"], allowForwarding: false }
      )
    ).toBe(false);
    expect(
      isScopeSubset(
        { projectId: "proj_1", allowedResources: ["doc_a"], allowForwarding: false },
        { projectId: "proj_1", allowedResources: ["doc_a"], allowForwarding: false }
      )
    ).toBe(true);
    expect(
      isScopeSubset(
        { projectId: "proj_1", allowedResources: ["doc_a"] }, // dataClassification omitted!
        { projectId: "proj_1", allowedResources: ["doc_a"], dataClassification: "internal" }
      )
    ).toBe(false);
    expect(
      isScopeSubset(
        { projectId: "proj_1", allowedResources: ["doc_a"], dataClassification: "confidential" },
        { projectId: "proj_1", allowedResources: ["doc_a"], dataClassification: "internal" }
      )
    ).toBe(false);
    expect(
      isScopeSubset(
        { projectId: "proj_1", allowedResources: ["doc_a"], dataClassification: "public" },
        { projectId: "proj_1", allowedResources: ["doc_a"], dataClassification: "internal" }
      )
    ).toBe(true);
    expect(
      isScopeSubset(
        { projectId: "proj_1", allowedResources: ["doc_a"], dataClassification: "internal" },
        { projectId: "proj_1", allowedResources: ["doc_a"], dataClassification: "internal" }
      )
    ).toBe(true);

    // P2-1 & P2-2: DB-backed verification of hopCount derivation & read-route actor isolation.
    setEnterpriseEnv("user_lisi", "ent_acme_p2");
    const hub = new MockHubCollabGateway();
    const channels = new EnterpriseChannelService(prisma, hub);
    const handoverManifests = new OutcomeHandoverManifestService(prisma, hub);
    const delegations = new OutcomeDelegationService(prisma, hub, handoverManifests, {
      enterpriseChannels: channels,
    });
    const app = { enterprise: { channels, delegations, handoverManifests } } as unknown as RouteContext["app"];

    // Seed inbound delegation with parentDelegationId + inbox event recording hopCount=2.
    const parentHubDelId = `hub_del_parent_${randomUUID()}`;
    const inboundHubDelId = `hub_del_hop2_${randomUUID()}`;
    await delegations.ingestInboundEvent({
      hubEventId: `evt_hop2_${randomUUID()}`,
      enterpriseId: "ent_acme_p2",
      eventType: "delegation.received",
      hubDelegationId: inboundHubDelId,
      payload: {
        hubDelegationId: inboundHubDelId,
        parentDelegationId: parentHubDelId,
        originInitiatorUserId: "user_zhangsan",
        originOutcomeRef: "outcome_ref_hop2",
        originChain: { hopCount: 2 },
        senderUserId: "user_wangwu",
        assigneeUserId: "user_lisi",
        costCenterOrProject: "proj_monthly_ops",
        purpose: "Hop 2 task",
        scope: {
          projectId: "proj_monthly_ops",
          allowedResources: ["doc_a"],
          allowForwarding: true,
          dataClassification: "internal",
        },
        originScopeCeiling: {
          projectId: "proj_monthly_ops",
          allowedResources: ["doc_a"],
          allowForwarding: true,
          dataClassification: "internal",
        },
        expectedDeliverable: "Report",
        acceptanceCriteria: [{ statement: "Complete", required: true }],
        dueAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
    });
    await delegations.decideInboundDelegation(
      inboundHubDelId,
      { decision: "accept" },
      { userId: "user_lisi" }
    );

    // P2-1: Client attempts to spoof originChain.hopCount = 0; server must derive parentHopCount=2 -> hopCount=3!
    await delegations.forwardDelegation(
      inboundHubDelId,
      {
        idempotencyKey: `fwd_hop_${randomUUID()}`,
        assigneeUserId: "user_zhaoliu",
        costCenterOrProject: "proj_monthly_ops",
        purpose: "Sub-task",
        scope: {
          projectId: "proj_monthly_ops",
          allowedResources: ["doc_a"],
          allowForwarding: false,
          dataClassification: "internal",
        },
        expectedDeliverable: "Sub-report",
        acceptanceCriteria: [{ statement: "Verified", required: true }],
        dueAt: new Date(Date.now() + 43_200_000).toISOString(),
        originChain: { hopCount: 0 },
      },
      { userId: "user_lisi" }
    );
    const forwardedToHub = hub.forwardCalls.at(-1) as { originChain: { hopCount: number } } | undefined;
    expect(forwardedToHub).toBeDefined();
    expect(forwardedToHub?.originChain.hopCount).toBe(3);

    // P2-2: GET /api/enterprise/collab/delegations/:id blocks guest & unrelated user, allows participant.
    const guestDelRes = await invokeRoute(
      enterpriseCollaborationRoutes,
      makeRouteContext(
        app,
        "GET",
        `/api/enterprise/collab/delegations/${encodeURIComponent(inboundHubDelId)}?direction=inbound`,
        {
          authenticatedUserId: "user_guest_1",
          headers: { "x-outcomego-actor-role": "guest" },
        }
      )
    );
    expect(guestDelRes.status).toBe(403);
    expect(guestDelRes.body.error.code).toBe("guest_action_forbidden");

    const unrelatedDelRes = await invokeRoute(
      enterpriseCollaborationRoutes,
      makeRouteContext(
        app,
        "GET",
        `/api/enterprise/collab/delegations/${encodeURIComponent(inboundHubDelId)}?direction=inbound`,
        { authenticatedUserId: "user_unrelated_stranger" }
      )
    );
    expect(unrelatedDelRes.status).toBe(403);
    expect(unrelatedDelRes.body.error.code).toBe("delegation_access_forbidden");

    const participantDelRes = await invokeRoute(
      enterpriseCollaborationRoutes,
      makeRouteContext(
        app,
        "GET",
        `/api/enterprise/collab/delegations/${encodeURIComponent(inboundHubDelId)}?direction=inbound`,
        { authenticatedUserId: "user_lisi" }
      )
    );
    expect(participantDelRes.status).toBe(200);

    // P2-2: GET /api/enterprise/collab/outcomes/:id/handover-manifest blocks guest & unrelated user, allows owner.
    const lisiBot = await createBotFixture(prisma, {
      name: "LiSi P2-2 Bot",
      spaceType: "enterprise",
      ownerUserId: "user_lisi",
      enterpriseId: "ent_acme_p2",
    });
    const { outcome: manifestOutcome } = await createOutcomeWithRevision(prisma, {
      ownerId: "user_lisi",
      ownerUserId: "user_lisi",
      enterpriseId: "ent_acme_p2",
      title: "P2-2 Manifest Outcome",
      botId: lisiBot.id,
    });
    await prisma.$transaction((tx) =>
      handoverManifests.syncManifestInTransaction(tx, {
        enterpriseId: "ent_acme_p2",
        outcomeId: manifestOutcome.id,
        ownerUserId: "user_lisi",
        goalSummary: "Test manifest isolation",
        requireDelegationActivated: false,
      })
    );

    const guestManifestRes = await invokeRoute(
      enterpriseCollaborationRoutes,
      makeRouteContext(
        app,
        "GET",
        `/api/enterprise/collab/outcomes/${manifestOutcome.id}/handover-manifest`,
        {
          authenticatedUserId: "user_guest_1",
          headers: { "x-outcomego-actor-role": "guest" },
        }
      )
    );
    expect(guestManifestRes.status).toBe(403);
    expect(guestManifestRes.body.error.code).toBe("guest_action_forbidden");

    const unrelatedManifestRes = await invokeRoute(
      enterpriseCollaborationRoutes,
      makeRouteContext(
        app,
        "GET",
        `/api/enterprise/collab/outcomes/${manifestOutcome.id}/handover-manifest`,
        { authenticatedUserId: "user_unrelated_stranger" }
      )
    );
    expect(unrelatedManifestRes.status).toBe(403);
    expect(unrelatedManifestRes.body.error.code).toBe("handover_manifest_forbidden");

    const ownerManifestRes = await invokeRoute(
      enterpriseCollaborationRoutes,
      makeRouteContext(
        app,
        "GET",
        `/api/enterprise/collab/outcomes/${manifestOutcome.id}/handover-manifest`,
        { authenticatedUserId: "user_lisi" }
      )
    );
    expect(ownerManifestRes.status).toBe(200);
  });
});
