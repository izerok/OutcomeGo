import { afterAll, describe, expect, test } from "bun:test";
import { ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR } from "@outcomego/contracts";
import { createPrismaClient } from "@outcomego/db";
import { errorResponse } from "../src/http";
import type { RouteContext } from "../src/routes/context";
import { workspaceModelRoutes } from "../src/routes/workspace-model";
import { WorkspaceModelGovernanceService } from "../src/services/model-governance";
import { outcomeInference } from "../src/services/outcome-inference";

const databaseUrl = process.env.OUTCOMEGO_TEST_DATABASE_URL;

const makeContext = (
  app: Record<string, unknown>,
  method: string,
  pathWithQuery: string
): RouteContext => {
  const url = new URL(`http://localhost${pathWithQuery}`);
  const request = new Request(url, { method });
  return {
    app: app as never,
    request,
    url,
    path: url.pathname,
    authMode: "disabled",
    authenticatedSessionId: null,
    authenticatedUserId: "local-owner",
  };
};

const runRoute = async (
  app: Record<string, unknown>,
  method: string,
  pathWithQuery: string
): Promise<Response> => {
  try {
    const response = await workspaceModelRoutes(makeContext(app, method, pathWithQuery));
    if (!response) throw new Error(`Route not matched: ${method} ${pathWithQuery}`);
    return response;
  } catch (error) {
    return errorResponse(error);
  }
};

describe.if(Boolean(databaseUrl))("Spec 018 · Personal workspace model usage details (DB integration)", () => {
  const prisma = createPrismaClient(databaseUrl);

  afterAll(async () => {
    await prisma.$disconnect();
  });

  test("aggregates personal usage by period, model, bot, and task type with conservation, legacy backfill, and partial/empty/unknown states", async () => {
    await prisma.modelUsageRecord.deleteMany({ where: { spaceMode: "personal" } });

    const botAlpha = await prisma.bot.create({
      data: {
        name: "Alpha Analyst",
        description: "Personal assistant",
        defaultDirectory: "/workspace/alpha",
      },
    });
    const botBeta = await prisma.bot.create({
      data: {
        name: "Beta Operator",
        description: "Routine & desktop bot",
        defaultDirectory: "/workspace/beta",
      },
    });
    const convo = await prisma.conversation.create({
      data: {
        botId: botAlpha.id,
      },
    });
    const msgLegacy = await prisma.message.create({
      data: {
        conversationId: convo.id,
        botId: botAlpha.id,
        role: "user",
        content: "legacy message",
        status: "completed",
      },
    });
    const legacyRun = await prisma.run.create({
      data: {
        botId: botAlpha.id,
        conversationId: convo.id,
        userMessageId: msgLegacy.id,
        status: "completed",
        origin: "user",
        inferenceProvider: "openai",
        inferenceModel: "gpt-5-mini",
        desktopRequired: true,
      },
    });

    const governance = new WorkspaceModelGovernanceService(prisma, {
      env: () => ({ OUTCOMEGO_SERVER_KIND: "personal_server" }),
    });

    // Reference anchor: 2026-12-16T08:30:00+08:00 == 2026-12-16T00:30:00Z
    const now = new Date("2026-12-16T00:30:00.000Z");

    // 1. Today chat invocation on botAlpha (magpie01 / deepseek-v4.1-flash)
    await governance.usageMeter.recordUsage({
      invocationId: `inv-chat-today-${crypto.randomUUID()}`,
      spaceMode: "personal",
      spaceId: "personal",
      ownerUserId: "local-owner",
      botId: botAlpha.id,
      ownershipEpoch: 1,
      runId: null,
      capability: "chat",
      runtimeEngine: "pi",
      providerId: "magpie01",
      modelId: "deepseek-v4.1-flash",
      taskType: "chat",
      usageStatus: "known",
      inputTokens: 1000,
      cachedInputTokens: 200,
      outputTokens: 300,
      reasoningTokens: 100,
      costBearer: null,
      sideEffectPending: false,
      occurredAt: "2026-12-16T00:10:00.000Z", // 08:10 +08:00 (today)
    });

    // 2. 3 days ago routine invocation on botBeta (anthropic / claude-sonnet-4)
    await governance.usageMeter.recordUsage({
      invocationId: `inv-routine-3d-${crypto.randomUUID()}`,
      spaceMode: "personal",
      spaceId: "personal",
      ownerUserId: "local-owner",
      botId: botBeta.id,
      ownershipEpoch: 1,
      runId: null,
      capability: "background",
      runtimeEngine: "pi",
      providerId: "anthropic",
      modelId: "claude-sonnet-4",
      taskType: "routine",
      usageStatus: "known",
      inputTokens: 2000,
      cachedInputTokens: 0,
      outputTokens: 500,
      reasoningTokens: 0,
      costBearer: null,
      sideEffectPending: false,
      occurredAt: "2026-12-13T05:00:00.000Z", // 3 days ago
    });

    // 3. 10 days ago legacy row (providerId/modelId/taskType NULL, backfilled from legacyRun => openai/gpt-5-mini + cloud_computer)
    await prisma.modelUsageRecord.create({
      data: {
        invocationId: `inv-legacy-10d-${crypto.randomUUID()}`,
        spaceMode: "personal",
        spaceId: "personal",
        ownerUserId: "local-owner",
        botId: botAlpha.id,
        ownershipEpoch: 1,
        runId: legacyRun.id,
        capability: "chat",
        runtimeEngine: "pi",
        providerId: null,
        modelId: null,
        taskType: null,
        usageStatus: "known",
        inputTokens: 400,
        cachedInputTokens: 0,
        outputTokens: 100,
        reasoningTokens: 0,
        occurredAt: new Date("2026-12-06T04:00:00.000Z"), // 10 days ago, in 30d & current_month
      },
    });

    // 4. 2 days ago system background (botId = null, runId = null) + 1 unknown invocation today
    await governance.usageMeter.recordUsage({
      invocationId: `inv-system-2d-${crypto.randomUUID()}`,
      spaceMode: "personal",
      spaceId: "personal",
      ownerUserId: "local-owner",
      botId: null,
      ownershipEpoch: 0,
      runId: null,
      capability: "background",
      runtimeEngine: "pi",
      providerId: "magpie01",
      modelId: "deepseek-v4.1-flash",
      taskType: "other",
      usageStatus: "known",
      inputTokens: 300,
      cachedInputTokens: 0,
      outputTokens: 100,
      reasoningTokens: 0,
      costBearer: null,
      sideEffectPending: false,
      occurredAt: "2026-12-14T06:00:00.000Z",
    });

    await governance.usageMeter.recordUsage({
      invocationId: `inv-unknown-today-${crypto.randomUUID()}`,
      spaceMode: "personal",
      spaceId: "personal",
      ownerUserId: "local-owner",
      botId: botAlpha.id,
      ownershipEpoch: 1,
      runId: null,
      capability: "chat",
      runtimeEngine: "pi",
      providerId: "magpie01",
      modelId: "deepseek-v4.1-flash",
      taskType: "chat",
      usageStatus: "unknown",
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      costBearer: null,
      sideEffectPending: false,
      occurredAt: "2026-12-16T00:15:00.000Z",
    });

    // 5. Old record 45 days ago (only in "all", excluded from 30d)
    await governance.usageMeter.recordUsage({
      invocationId: `inv-old-45d-${crypto.randomUUID()}`,
      spaceMode: "personal",
      spaceId: "personal",
      ownerUserId: "local-owner",
      botId: botBeta.id,
      ownershipEpoch: 1,
      runId: null,
      capability: "chat",
      runtimeEngine: "pi",
      providerId: "openai",
      modelId: "gpt-5",
      taskType: "chat",
      usageStatus: "known",
      inputTokens: 9000,
      cachedInputTokens: 0,
      outputTokens: 1000,
      reasoningTokens: 0,
      costBearer: null,
      sideEffectPending: false,
      occurredAt: "2026-11-01T02:00:00.000Z",
    });

    // Query 30d (tzOffsetMinutes = -480 => UTC+8)
    const d30 = await governance.getPersonalTokenUsageDetails({
      period: "30d",
      tzOffsetMinutes: -480,
      now,
    });

    expect(d30.spaceMode).toBe("personal");
    expect(d30.period).toBe("30d");
    expect(d30.bucketGranularity).toBe("day");
    expect(d30.byPeriod.length).toBe(30);
    // Partial because 1 unknown + 4 known records in 30d
    expect(d30.status).toBe("partial");
    // Expected totals: (1000+200+300+100)=1600 + 2500 + 500 + 400 = 5000
    expect(d30.summary.totalTokens).toBe(5000);
    expect(d30.summary.inputTokens).toBe(3900);
    expect(d30.summary.cachedInputTokens).toBe(200);
    expect(d30.summary.outputTokens).toBe(1100);
    expect(d30.summary.reasoningTokens).toBe(100);
    expect(d30.summary.invocationCount).toBe(5);
    expect(d30.summary.knownInvocationCount).toBe(4);
    expect(d30.summary.unknownInvocationCount).toBe(1);

    // Conservation invariant across all 4 dimensions
    const sumTokens = (items: Array<{ totalTokens: number | null }>) =>
      items.reduce((acc, item) => acc + (item.totalTokens ?? 0), 0);
    const sumInvocations = (items: Array<{ invocationCount: number }>) =>
      items.reduce((acc, item) => acc + item.invocationCount, 0);

    expect(sumTokens(d30.byPeriod)).toBe(5000);
    expect(sumTokens(d30.byModel)).toBe(5000);
    expect(sumTokens(d30.byBot)).toBe(5000);
    expect(sumTokens(d30.byTaskType)).toBe(5000);
    expect(sumInvocations(d30.byPeriod)).toBe(5);
    expect(sumInvocations(d30.byModel)).toBe(5);
    expect(sumInvocations(d30.byBot)).toBe(5);
    expect(sumInvocations(d30.byTaskType)).toBe(5);

    // Verify legacy Run backfill mapped to openai/gpt-5-mini and cloud_computer
    const legacyModel = d30.byModel.find((m) => m.modelId === "gpt-5-mini");
    expect(legacyModel?.providerId).toBe("openai");
    expect(legacyModel?.totalTokens).toBe(500);
    const cloudTask = d30.byTaskType.find((t) => t.taskType === "cloud_computer");
    expect(cloudTask?.totalTokens).toBe(500);
    const routineTask = d30.byTaskType.find((t) => t.taskType === "routine");
    expect(routineTask?.totalTokens).toBe(2500);
    const chatTask = d30.byTaskType.find((t) => t.taskType === "chat");
    expect(chatTask?.totalTokens).toBe(1600);
    const otherTask = d30.byTaskType.find((t) => t.taskType === "other");
    expect(otherTask?.totalTokens).toBe(400);

    // System bucket present
    const sysBot = d30.byBot.find((b) => b.system);
    expect(sysBot?.totalTokens).toBe(400);

    // Today query has 24 hourly buckets and only today's 2 invocations
    const todayView = await governance.getPersonalTokenUsageDetails({
      period: "today",
      tzOffsetMinutes: -480,
      now,
    });
    expect(todayView.bucketGranularity).toBe("hour");
    expect(todayView.byPeriod.length).toBe(24);
    expect(todayView.summary.totalTokens).toBe(1600);
    expect(todayView.summary.invocationCount).toBe(2);
    expect(todayView.byPeriod.find((b) => b.label === "08:00")?.totalTokens).toBe(1600);

    // All query includes the 45-day-old 10,000-token record and monthly buckets
    const allView = await governance.getPersonalTokenUsageDetails({
      period: "all",
      tzOffsetMinutes: -480,
      now,
    });
    expect(allView.bucketGranularity).toBe("month");
    expect(allView.summary.totalTokens).toBe(15000);
    expect(allView.byPeriod.map((b) => b.label)).toEqual(["2026-11", "2026-12"]);

    // Clean up test bots & records
    await prisma.modelUsageRecord.deleteMany({ where: { spaceMode: "personal" } });

    // Empty period state
    const emptyView = await governance.getPersonalTokenUsageDetails({ period: "7d", now });
    expect(emptyView.status).toBe("empty");
    expect(emptyView.summary.invocationCount).toBe(0);
    expect(emptyView.summary.totalTokens).toBeNull();

    // All-unknown state never coerces to 0
    await governance.usageMeter.recordUsage({
      invocationId: `inv-only-unknown-${crypto.randomUUID()}`,
      spaceMode: "personal",
      spaceId: "personal",
      ownerUserId: "local-owner",
      botId: null,
      ownershipEpoch: 0,
      runId: null,
      capability: "chat",
      runtimeEngine: "pi",
      usageStatus: "unknown",
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      costBearer: null,
      sideEffectPending: false,
      occurredAt: "2026-12-16T00:20:00.000Z",
    });
    const unknownOnly = await governance.getPersonalTokenUsageDetails({ period: "today", now });
    expect(unknownOnly.status).toBe("unknown");
    expect(unknownOnly.summary.totalTokens).toBeNull();
    expect(unknownOnly.summary.invocationCount).toBe(1);

    await prisma.modelUsageRecord.deleteMany({ where: { spaceMode: "personal" } });
    await prisma.bot.deleteMany({ where: { id: { in: [botAlpha.id, botBeta.id] } } });
  });

  test("HTTP route validates query params, records personal outcomeInference as taskType=other, and blocks enterprise space with 403", async () => {
    await prisma.modelUsageRecord.deleteMany({ where: { spaceMode: "personal" } });

    const personalGovernance = new WorkspaceModelGovernanceService(prisma, {
      env: () => ({ OUTCOMEGO_SERVER_KIND: "personal_server" }),
    });

    // Personal outcomeInference records usage with providerId/modelId/taskType=other
    const infer = outcomeInference(
      {
        loadInferenceSettings: async () => ({
          providerId: "magpie01",
          modelId: "deepseek-v4.1-flash",
          reasoning: "low",
        }),
      },
      async () =>
        ({
          text: "summary output",
          providerId: "magpie01",
          modelId: "deepseek-v4.1-flash",
          usage: {
            status: "known",
            inputTokens: 250,
            cachedInputTokens: 50,
            outputTokens: 100,
            reasoningTokens: 0,
          },
        }) as never,
      undefined,
      personalGovernance
    );
    const inferResult = await infer({
      kind: "extraction",
      instructions: "summarize",
      prompt: "hello",
    });
    expect(inferResult.text).toBe("summary output");

    // Valid HTTP GET in personal space
    const okResp = await runRoute(
      { modelGovernance: personalGovernance },
      "GET",
      "/api/workspace/token-usage/details?period=30d&tzOffsetMinutes=-480"
    );
    expect(okResp.status).toBe(200);
    const okBody = (await okResp.json()) as {
      status: string;
      summary: { totalTokens: number };
      byTaskType: Array<{ taskType: string; totalTokens: number }>;
    };
    expect(okBody.status).toBe("ready");
    expect(okBody.summary.totalTokens).toBe(400);
    expect(okBody.byTaskType.find((t) => t.taskType === "other")?.totalTokens).toBe(400);

    // Invalid period => 400
    const badPeriod = await runRoute(
      { modelGovernance: personalGovernance },
      "GET",
      "/api/workspace/token-usage/details?period=invalid_period"
    );
    expect(badPeriod.status).toBe(400);

    // Invalid tzOffsetMinutes => 400
    const badTz = await runRoute(
      { modelGovernance: personalGovernance },
      "GET",
      "/api/workspace/token-usage/details?period=7d&tzOffsetMinutes=9999"
    );
    expect(badTz.status).toBe(400);

    // Enterprise space => 403 enterprise_model_managed_by_hub
    const enterpriseGovernance = new WorkspaceModelGovernanceService(prisma, {
      env: () => ({
        OUTCOMEGO_SERVER_KIND: "enterprise_employee_instance",
        OUTCOMEGO_ENTERPRISE_ID: "ent_acme_01",
        OUTCOMEGO_HUB_URL: "https://hub.acme.example",
      }),
    });
    const forbidden = await runRoute(
      { modelGovernance: enterpriseGovernance },
      "GET",
      "/api/workspace/token-usage/details?period=30d"
    );
    expect(forbidden.status).toBe(403);
    const errJson = (await forbidden.json()) as { error: { code: string } };
    expect(errJson.error.code).toBe(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR);

    await prisma.modelUsageRecord.deleteMany({ where: { spaceMode: "personal" } });
  });

  test("automatically merges historical subagent (computerUse and executor) usage into the owning parent bot", async () => {
    await prisma.modelUsageRecord.deleteMany({ where: { spaceMode: "personal" } });

    const parentBot = await prisma.bot.create({
      data: {
        name: "哆哆",
        description: "Parent assistant",
        defaultDirectory: "/workspace/duoduo",
      },
    });
    const computerUseChildBot = await prisma.bot.create({
      data: {
        name: "清华招标采购网搜IT设备项目",
        title: "Subagent (computerUse)",
        description: "Background subagent owned by 哆哆",
        hiddenFromSidebar: true,
        defaultDirectory: "/workspace/duoduo",
      },
    });
    const executorChildBot = await prisma.bot.create({
      data: {
        name: "整理采购数据",
        title: "Subagent (executor)",
        description: "Background subagent owned by 哆哆",
        hiddenFromSidebar: true,
        defaultDirectory: "/workspace/duoduo",
      },
    });
    const parentRunId = crypto.randomUUID();
    const parentChannelId = crypto.randomUUID();
    await prisma.subagent.createMany({
      data: [
        {
          parentBotId: parentBot.id,
          childBotId: computerUseChildBot.id,
          parentRunId,
          parentChannelId,
          launchCallId: `call-cu-${crypto.randomUUID()}`,
          description: computerUseChildBot.name,
          prompt: "Search procurement portal",
          subagentType: "computerUse",
          status: "completed",
          outputPath: `/tmp/${computerUseChildBot.id}.jsonl`,
        },
        {
          parentBotId: parentBot.id,
          childBotId: executorChildBot.id,
          parentRunId,
          parentChannelId,
          launchCallId: `call-exec-${crypto.randomUUID()}`,
          description: executorChildBot.name,
          prompt: "Summarize results",
          subagentType: "executor",
          status: "completed",
          outputPath: `/tmp/${executorChildBot.id}.jsonl`,
        },
      ],
    });

    const governance = new WorkspaceModelGovernanceService(prisma, {
      env: () => ({ OUTCOMEGO_SERVER_KIND: "personal_server" }),
    });
    const now = new Date("2026-12-16T08:00:00.000Z");

    // Parent bot direct chat usage: 1000 input + 200 output = 1200
    await governance.usageMeter.recordUsage({
      invocationId: `inv-parent-direct-${crypto.randomUUID()}`,
      spaceMode: "personal",
      spaceId: "personal",
      ownerUserId: "local-owner",
      botId: parentBot.id,
      ownershipEpoch: 1,
      runId: null,
      capability: "chat",
      runtimeEngine: "pi",
      providerId: "openai",
      modelId: "gpt-5",
      taskType: "chat",
      usageStatus: "known",
      inputTokens: 1000,
      cachedInputTokens: 100,
      outputTokens: 200,
      reasoningTokens: 0,
      costBearer: null,
      sideEffectPending: false,
      occurredAt: "2026-12-16T07:00:00.000Z",
    });

    // Historical computerUse subagent row still pointing at childBotId (with old taskType="chat"): 2000 + 500 + 300 = 2800
    await prisma.modelUsageRecord.create({
      data: {
        invocationId: `inv-child-cu-legacy-${crypto.randomUUID()}`,
        spaceMode: "personal",
        spaceId: "personal",
        ownerUserId: "local-owner",
        botId: computerUseChildBot.id,
        ownershipEpoch: 1,
        runId: null,
        capability: "chat",
        runtimeEngine: "pi",
        providerId: "openai",
        modelId: "gpt-5",
        taskType: "chat",
        usageStatus: "known",
        inputTokens: 2000,
        cachedInputTokens: 500,
        outputTokens: 300,
        reasoningTokens: 0,
        occurredAt: new Date("2026-12-16T07:05:00.000Z"),
      },
    });

    // Historical executor subagent row still pointing at childBotId: 800 + 200 = 1000
    await prisma.modelUsageRecord.create({
      data: {
        invocationId: `inv-child-exec-legacy-${crypto.randomUUID()}`,
        spaceMode: "personal",
        spaceId: "personal",
        ownerUserId: "local-owner",
        botId: executorChildBot.id,
        ownershipEpoch: 1,
        runId: null,
        capability: "chat",
        runtimeEngine: "pi",
        providerId: "openai",
        modelId: "gpt-5",
        taskType: "chat",
        usageStatus: "known",
        inputTokens: 800,
        cachedInputTokens: 0,
        outputTokens: 200,
        reasoningTokens: 0,
        occurredAt: new Date("2026-12-16T07:10:00.000Z"),
      },
    });

    const details = await governance.getPersonalTokenUsageDetails({
      period: "30d",
      tzOffsetMinutes: -480,
      now,
    });

    // All three records merge into a single parent bot entry; neither subagent appears separately.
    expect(details.byBot).toHaveLength(1);
    expect(details.byBot[0]).toMatchObject({
      key: parentBot.id,
      botId: parentBot.id,
      botName: "哆哆",
      deleted: false,
      system: false,
      totalTokens: 5100,
      inputTokens: 4400,
      cachedInputTokens: 600,
      outputTokens: 700,
      reasoningTokens: 0,
      invocationCount: 3,
      sharePercent: 100,
    });

    // Historical computerUse subagent row is reclassified as cloud_computer in byTaskType.
    expect(details.byTaskType.find((item) => item.taskType === "cloud_computer")?.totalTokens).toBe(2800);
    expect(details.byTaskType.find((item) => item.taskType === "chat")?.totalTokens).toBe(2300);

    // 4-dimension conservation
    const sumTokens = (items: Array<{ totalTokens: number | null }>) =>
      items.reduce((acc, item) => acc + (item.totalTokens ?? 0), 0);
    expect(details.summary.totalTokens).toBe(5100);
    expect(sumTokens(details.byPeriod)).toBe(5100);
    expect(sumTokens(details.byModel)).toBe(5100);
    expect(sumTokens(details.byBot)).toBe(5100);
    expect(sumTokens(details.byTaskType)).toBe(5100);

    await prisma.modelUsageRecord.deleteMany({ where: { spaceMode: "personal" } });
    await prisma.bot.deleteMany({
      where: { id: { in: [parentBot.id, computerUseChildBot.id, executorChildBot.id] } },
    });
  });
});
