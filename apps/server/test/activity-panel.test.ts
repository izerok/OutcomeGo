import { describe, expect, test } from "bun:test";
import type { PanelApprovalItem, PanelTaskSummary } from "@outcomego/contracts/activity-panel";
import { createActivityRoutes } from "../src/routes/activity";
import type { RouteContext } from "../src/routes/context";
import {
  ActivityPanelService,
  derivePanelTaskStatus,
  groupPanelTasks,
  maskSecrets,
  panelOpTitle,
  projectRunItem,
  sortPanelTasks,
  summarizeBot,
  summarizeGlobal,
} from "../src/services/activity-panel";
import type { ActivityService } from "../src/services/activity-service";

const MASK = "********";
const now = new Date("2026-12-15T08:00:00.000Z"); // 16:00 Asia/Shanghai

describe("maskSecrets", () => {
  test("authorization and bearer credentials", () => {
    expect(maskSecrets("Authorization: Bearer abcdef1234567890")).toBe(`Authorization: ${MASK}`);
    expect(maskSecrets("curl -H 'Authorization: token xyzsecretvalue'")).not.toContain(
      "xyzsecretvalue"
    );
    expect(maskSecrets("header Bearer abc.def-123_456 end")).toBe(`header Bearer ${MASK} end`);
  });

  test("sensitive key-values in JSON, env, flags and form fields", () => {
    expect(maskSecrets('{"api_key": "sk-live-123", "name": "x"}')).toBe(
      `{"api_key": ${MASK}, "name": "x"}`
    );
    expect(maskSecrets("OPENAI_API_KEY=abc123secret run")).toBe(`OPENAI_API_KEY=${MASK} run`);
    expect(maskSecrets("export MY_TOKEN='hunter2secret'")).toBe(`export MY_TOKEN=${MASK}`);
    expect(maskSecrets("--password hunter2secret --verbose")).toBe(`--password ${MASK} --verbose`);
    expect(maskSecrets("password=hunter2&user=bob")).toBe(`password=${MASK}&user=bob`);
    expect(maskSecrets("client_secret: abcdef123456")).toBe(`client_secret: ${MASK}`);
  });

  test("non-sensitive keys stay readable", () => {
    expect(maskSecrets("tokenCount: 5, page=2")).toBe("tokenCount: 5, page=2");
    expect(maskSecrets("the secret ingredient is love")).toBe("the secret ingredient is love");
  });

  test("URL query parameters outside the safe list are masked whole", () => {
    expect(maskSecrets("GET https://api.example.com/v1/items?api_key=abc123&page=2&q=hello")).toBe(
      `GET https://api.example.com/v1/items?api_key=${MASK}&page=2&q=${MASK}`
    );
    expect(maskSecrets("https://example.com/cb?code=authcode123&state=xyz")).toBe(
      `https://example.com/cb?code=${MASK}&state=${MASK}`
    );
  });

  test("webhook paths and ntfy topics are masked whole, no prefix kept", () => {
    expect(maskSecrets("POST https://discord.com/api/webhooks/123456/abcdef-token")).toBe(
      `POST https://discord.com/api/webhooks/${MASK}`
    );
    expect(maskSecrets("curl https://hooks.slack.com/services/T000/B000/XXXXsecret")).not.toContain(
      "XXXXsecret"
    );
    expect(maskSecrets("ntfy publish https://ntfy.sh/my-secret-topic hello")).toBe(
      `ntfy publish https://ntfy.sh/${MASK} hello`
    );
    expect(maskSecrets("topic: my-secret-topic")).toBe(`topic: ${MASK}`);
  });

  test("connection-string passwords", () => {
    expect(maskSecrets("postgres://user:p4ssw0rd@db.internal:5432/app")).toBe(
      `postgres://user:${MASK}@db.internal:5432/app`
    );
    expect(maskSecrets("Server=db;User Id=sa;Password=p4ssw0rd;")).not.toContain("p4ssw0rd");
  });

  test("known token shapes and PEM blocks", () => {
    expect(maskSecrets("key sk-proj-abcdefghijklmnop1234 done")).toBe(`key ${MASK} done`);
    expect(maskSecrets("ghp_abcdefghijklmnopqrstuvwxyz0123456789")).toBe(MASK);
    expect(
      maskSecrets("-----BEGIN RSA PRIVATE KEY-----\nMIIsecret\n-----END RSA PRIVATE KEY-----")
    ).toBe(MASK);
    expect(maskSecrets("jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart")).toBe(
      `jwt ${MASK}`
    );
  });

  test("registered secrets are erased exactly, including URL-encoded form", () => {
    const secret = "p@ss word/123";
    const masked = maskSecrets(`echo ${secret} and ${encodeURIComponent(secret)}`, [secret]);
    expect(masked).toBe(`echo ${MASK} and ${MASK}`);
  });

  test("mask is fixed length regardless of secret length", () => {
    expect(maskSecrets("token=short")).toBe(`token=${MASK}`);
    expect(maskSecrets(`token=${"x".repeat(200)}`)).toBe(`token=${MASK}`);
  });
});

const task = (overrides: Partial<PanelTaskSummary>): PanelTaskSummary => ({
  id: "task-1",
  botId: "bot-1",
  title: "任务",
  status: "done",
  startedAt: "2026-12-15T01:00:00.000Z",
  updatedAt: "2026-12-15T02:00:00.000Z",
  detailLine: "",
  ...overrides,
});
const approval = (overrides: Partial<PanelApprovalItem>): PanelApprovalItem => ({
  id: "approval-1",
  botId: "bot-1",
  kind: "credential_read",
  title: "批准读取凭据",
  createdAt: "2026-12-15T03:00:00.000Z",
  expiresAt: null,
  ...overrides,
});
const summarize = (tasks: PanelTaskSummary[], approvals: PanelApprovalItem[] = []) =>
  summarizeBot({
    botId: "bot-1",
    name: "Bot",
    tasks,
    approvals,
    failedCutoff: new Date(now.getTime() - 24 * 3_600_000),
    fallbackSince: now,
  });

describe("headline priority", () => {
  test("waiting approval beats stuck and running when all coexist", () => {
    const summary = summarize(
      [
        task({ id: "a", status: "running" }),
        task({ id: "b", status: "stuck", detailLine: "等外部接口" }),
        task({ id: "c", status: "waiting_approval" }),
      ],
      [approval({ taskId: "c" })]
    );
    expect(summary.headlineStatus).toBe("waiting_approval");
    expect(summary.pendingApprovals).toBe(1); // linked approval not double-counted
    expect(summary.stuckCount).toBe(1);
    expect(summary.runningCount).toBe(1);
  });

  test("stuck beats running, failed beats submitted, submitted beats idle", () => {
    expect(
      summarize([task({ status: "running" }), task({ id: "b", status: "stuck" })]).headlineStatus
    ).toBe("stuck");
    expect(
      summarize([task({ status: "submitted" }), task({ id: "b", status: "failed" })]).headlineStatus
    ).toBe("failed");
    expect(summarize([task({ status: "submitted" })]).headlineStatus).toBe("submitted");
    expect(summarize([task({ status: "done" })]).headlineStatus).toBe("idle");
    expect(summarize([]).headlineText).toBe("空闲");
  });

  test("an approval with no task still makes the bot wait", () => {
    const summary = summarize([task({ status: "running" })], [approval({})]);
    expect(summary.headlineStatus).toBe("waiting_approval");
    expect(summary.pendingApprovals).toBe(1);
    expect(summary.sinceAt).toBe("2026-12-15T03:00:00.000Z");
  });

  test("old failures stop counting as stuck", () => {
    const summary = summarize([task({ status: "failed", updatedAt: "2026-12-10T02:00:00.000Z" })]);
    expect(summary.stuckCount).toBe(0);
    expect(summary.headlineStatus).toBe("idle");
  });

  test("global totals reconcile with per-bot counts", () => {
    const bots = [
      summarize(
        [task({ status: "waiting_approval" }), task({ id: "b", status: "stuck" })],
        [approval({})]
      ),
      summarize([task({ status: "failed" })]),
      summarize([]),
    ];
    const global = summarizeGlobal(bots);
    expect(global.pendingApprovals).toBe(bots.reduce((sum, bot) => sum + bot.pendingApprovals, 0));
    expect(global.stuckTotal).toBe(2);
    expect(global.pendingTotal).toBe(global.pendingApprovals + global.stuckTotal);
  });
});

describe("task ordering and grouping", () => {
  test("anomalies first, then recency", () => {
    const sorted = sortPanelTasks([
      task({ id: "done-new", status: "done", updatedAt: "2026-12-15T07:00:00.000Z" }),
      task({ id: "run", status: "running" }),
      task({ id: "fail", status: "failed" }),
      task({ id: "wait", status: "waiting_approval" }),
      task({ id: "stuck", status: "stuck" }),
    ]);
    expect(sorted.map((row) => row.id)).toEqual(["wait", "stuck", "fail", "run", "done-new"]);
  });

  test("unresolved older work stays in today; finished older work moves to earlier", () => {
    const grouped = groupPanelTasks(
      [
        task({ id: "old-done", status: "done", startedAt: "2026-12-13T01:00:00.000Z" }),
        task({ id: "old-stuck", status: "stuck", startedAt: "2026-12-13T01:00:00.000Z" }),
        task({ id: "today-done", status: "done", startedAt: "2026-12-15T01:00:00.000Z" }),
      ],
      now,
      "Asia/Shanghai"
    );
    expect(grouped.today.map((row) => row.id)).toEqual(["old-stuck", "today-done"]);
    expect(grouped.earlier.map((row) => row.id)).toEqual(["old-done"]);
  });
});

describe("derivePanelTaskStatus", () => {
  const policy = { checkOverdueMinutes: 10 };
  test("request progress drives the status with the activity-list derivation", () => {
    expect(
      derivePanelTaskStatus(
        { runStatus: "completed", requestState: "blocked", blockSource: "user" },
        now,
        policy
      )
    ).toBe("waiting_approval");
    expect(
      derivePanelTaskStatus(
        { runStatus: "completed", requestState: "blocked", blockSource: "tool" },
        now,
        policy
      )
    ).toBe("stuck");
    expect(
      derivePanelTaskStatus(
        {
          runStatus: "completed",
          requestState: "waiting",
          nextCheckAt: new Date(now.getTime() + 60_000),
        },
        now,
        policy
      )
    ).toBe("submitted");
    expect(
      derivePanelTaskStatus(
        { runStatus: "running", requestState: "working", reconciliations: 2 },
        now,
        policy
      )
    ).toBe("running");
    expect(
      derivePanelTaskStatus({ runStatus: "completed", requestState: "complete" }, now, policy)
    ).toBe("done");
  });
  test("pending approval outranks run state; cancelled is stopped", () => {
    expect(
      derivePanelTaskStatus({ runStatus: "running", hasPendingApproval: true }, now, policy)
    ).toBe("waiting_approval");
    expect(derivePanelTaskStatus({ runStatus: "cancelled" }, now, policy)).toBe("stopped");
    expect(derivePanelTaskStatus({ runStatus: "interrupted" }, now, policy)).toBe("failed");
    expect(derivePanelTaskStatus({ runStatus: "queued" }, now, policy)).toBe("queued");
  });
});

describe("op projection", () => {
  test("left title is a template; command and output are masked", () => {
    const op = projectRunItem({
      id: "op-1",
      kind: "command",
      status: "completed",
      title: "curl -H 'Authorization: Bearer secrettoken123' https://api.example.com?key=abc",
      content: {
        type: "commandExecution",
        command: "curl -H 'Authorization: Bearer secrettoken123' https://api.example.com?key=abc",
        result: {
          content: [{ type: "text", text: "token=outputsecret123 ok" }],
          details: { exitCode: 0 },
        },
      },
      startedAt: now,
      completedAt: now,
      createdAt: now,
    });
    expect(op.title).toBe("执行命令");
    expect(op.command).not.toContain("secrettoken123");
    expect(op.command).not.toContain("key=abc");
    expect(op.output).toBe(`token=${MASK} ok`);
    expect(op.exitCode).toBe(0);
    expect(op.status).toBe("done");
  });

  test("tool titles keep only a safe tool name", () => {
    expect(panelOpTitle("tool", "SendToUser")).toBe("调用工具 SendToUser");
    expect(panelOpTitle("tool", "evil name with secret=abc")).toBe("调用工具");
    expect(panelOpTitle("file_change")).toBe("修改文件");
  });
});

// ---------------------------------------------------------------------------
// Service over a fake prisma: counts reconcile, nothing unmasked leaves.
// ---------------------------------------------------------------------------

const botId = "11111111-1111-4111-8111-111111111111";
const runId = "22222222-2222-4222-8222-222222222222";
const messageId = "33333333-3333-4333-8333-333333333333";

function fakePrisma() {
  const run = {
    id: runId,
    botId,
    channelId: null,
    userMessageId: messageId,
    outcomeId: null,
    origin: "user",
    status: "running",
    error: null,
    requestProgress: {
      state: "blocked",
      blockSource: "user",
      summary: "等你批准发送，token=summarysecret",
    },
    requestReconciliations: 0,
    requestNextCheckAt: null,
    startedAt: new Date("2026-12-15T01:00:00.000Z"),
    completedAt: null,
    createdAt: new Date("2026-12-15T01:00:00.000Z"),
    updatedAt: new Date("2026-12-15T07:00:00.000Z"),
    routineExecution: null,
    outcomeWorkItem: null,
  };
  return {
    featureSettings: { findUnique: async () => null },
    userTimeZoneSettings: {
      findUnique: async () => ({ detected: "Asia/Shanghai", override: null }),
    },
    bot: {
      findMany: async () => [{ id: botId, name: "管家", updatedAt: now }],
      findFirst: async () => ({ id: botId, name: "管家", updatedAt: now }),
    },
    run: {
      findMany: async () => [run],
      findUnique: async () => run,
    },
    runItem: {
      findMany: async () => [
        {
          id: "op-1",
          kind: "command",
          status: "completed",
          title: "env",
          content: {
            type: "commandExecution",
            command: "API_KEY=opsecret123 env",
            result: { content: [{ type: "text", text: "done" }], details: { exitCode: 0 } },
          },
          startedAt: now,
          completedAt: now,
          createdAt: now,
        },
      ],
    },
    message: {
      findMany: async () => [
        { id: messageId, clientId: null, content: "帮我发邮件 password=titleSecret1" },
      ],
    },
    channelMessage: { findMany: async () => [] },
    bitwardenReadApproval: {
      findMany: async () => [
        {
          id: "44444444-4444-4444-8444-444444444444",
          botId,
          title: "邮箱",
          hostname: "mail.example.com",
          sourceRunId: runId,
          createdAt: new Date("2026-12-15T06:00:00.000Z"),
          expiresAt: new Date("2026-12-15T09:00:00.000Z"),
        },
      ],
    },
    computerNetworkPolicyApproval: { findMany: async () => [] },
    outcome: { findMany: async () => [] },
    routine: { findMany: async () => [] },
  } as never;
}

describe("ActivityPanelService", () => {
  test("overview, bot panel and task detail reconcile and stay masked", async () => {
    const panel = new ActivityPanelService(fakePrisma());
    const overview = await panel.overview("local", now);
    expect(overview.bots).toHaveLength(1);
    expect(overview.bots[0]!.headlineStatus).toBe("waiting_approval");
    expect(overview.global).toEqual({ pendingTotal: 1, pendingApprovals: 1, stuckTotal: 0 });

    const botPanel = await panel.botPanel(botId, "local", now);
    expect(botPanel).not.toBeNull();
    expect(botPanel!.today).toHaveLength(1);
    expect(botPanel!.today[0]!.status).toBe("waiting_approval");
    expect(botPanel!.today[0]!.approvalId).toBe("44444444-4444-4444-8444-444444444444");
    expect(botPanel!.approvals).toHaveLength(1);
    expect(botPanel!.scheduled).toEqual([]);
    expect(botPanel!.goals).toEqual([]);
    expect(JSON.stringify(botPanel)).not.toContain("titleSecret1");
    expect(JSON.stringify(botPanel)).not.toContain("summarysecret");

    const detail = await panel.taskDetail(runId, "local", now);
    // Chronological: the approval (06:00) precedes the command op (08:00).
    expect(detail!.ops.map((op) => op.kind)).toEqual(["approval", "command"]);
    expect(detail!.ops[1]!.command).toBe(`API_KEY=${MASK} env`);
    expect(detail!.ops[0]!.status).toBe("waiting_approval");
    expect(JSON.stringify(detail)).not.toContain("opsecret123");
  });

  test("unknown bot and task return null", async () => {
    const prisma = fakePrisma() as { bot: { findFirst: unknown }; run: { findUnique: unknown } };
    prisma.bot.findFirst = async () => null;
    prisma.run.findUnique = async () => null;
    const panel = new ActivityPanelService(prisma as never);
    expect(await panel.botPanel(botId, "local", now)).toBeNull();
    expect(await panel.taskDetail(runId, "local", now)).toBeNull();
  });
});

describe("panel routes", () => {
  const context = (path: string, required = false) =>
    ({
      request: new Request(`http://localhost${path}`),
      url: new URL(`http://localhost${path}`),
      path,
      authMode: required ? "required" : "disabled",
      authenticatedSessionId: null,
    }) as RouteContext;
  const service = () =>
    ({
      panel: {
        overview: async () => ({
          global: { pendingTotal: 0, pendingApprovals: 0, stuckTotal: 0 },
          bots: [],
          generatedAt: "",
          truncated: false,
        }),
        botPanel: async () => null,
        taskDetail: async () => null,
      },
    }) as unknown as ActivityService;

  test("same owner auth as the existing activity routes", async () => {
    const route = createActivityRoutes(service());
    await expect(route(context("/api/activity/panel", true))).rejects.toMatchObject({
      status: 401,
    });
    await expect(route(context(`/api/activity/panel/bots/${botId}`, true))).rejects.toMatchObject({
      status: 401,
    });
    const response = await route(context("/api/activity/panel"));
    expect(response?.status).toBe(200);
    expect(response?.headers.get("cache-control")).toBe("no-store");
  });

  test("bad ids are 400 and missing bot/task are 404", async () => {
    const route = createActivityRoutes(service());
    await expect(route(context("/api/activity/panel/bots/nope"))).rejects.toMatchObject({
      status: 400,
    });
    await expect(route(context(`/api/activity/panel/bots/${botId}`))).rejects.toMatchObject({
      status: 404,
    });
    await expect(route(context(`/api/activity/panel/tasks/${runId}`))).rejects.toMatchObject({
      status: 404,
    });
  });
});

// ---------------------------------------------------------------------------
// Approval decisions: the panel reuses the card / goal mechanisms, idempotently.
// ---------------------------------------------------------------------------

const credId = "55555555-5555-4555-8555-555555555555";
const netId = "66666666-6666-4666-8666-666666666666";
const outcomeId = "77777777-7777-4777-8777-777777777777";
const cardId = "88888888-8888-4888-8888-888888888888";
const future = new Date("2026-12-15T09:00:00.000Z");

function decideFixture() {
  const credential: Record<string, unknown> = {
    id: credId,
    status: "pending",
    title: "邮箱",
    itemId: "item-1",
    connectionId: "conn-1",
    candidates: null,
    widgetMessageId: cardId,
    expiresAt: future,
  };
  const network: Record<string, unknown> = {
    id: netId,
    status: "approval_pending",
    widgetMessageId: cardId,
    expiresAt: future,
    consumedAt: null,
  };
  const outcome: Record<string, unknown> = {
    id: outcomeId,
    ownerId: "local",
    kind: "standard",
    status: "pending_approval",
    currentRevision: { revision: 3, status: "pending_approval" },
  };
  const table = (row: Record<string, unknown>) => ({
    findUnique: async ({ where }: { where: { id: string } }) =>
      where.id === row.id ? row : null,
    updateMany: async ({
      where,
      data,
    }: {
      where: { id: string; status: string };
      data: { status: string };
    }) => {
      if (where.id !== row.id || where.status !== row.status) return { count: 0 };
      row.status = data.status;
      return { count: 1 };
    },
  });
  const calls: Array<[string, ...unknown[]]> = [];
  const prisma = {
    bitwardenReadApproval: table(credential),
    computerNetworkPolicyApproval: table(network),
    outcome: table(outcome),
  };
  const ports = {
    respondToWidget: async (messageId: string, input: { value: string; clientId: string }) => {
      calls.push(["respond", messageId, input]);
      if (credential.widgetMessageId === messageId && credential.status === "pending")
        credential.status = "approved";
      if (network.widgetMessageId === messageId && network.status === "approval_pending")
        network.status = input.value === "approve" ? "approved" : "denied";
      return { accepted: true };
    },
    dismissWidget: async (messageId: string, input: { clientId: string }) => {
      calls.push(["dismiss", messageId, input]);
      if (credential.widgetMessageId === messageId && credential.status === "pending")
        credential.status = "denied";
      if (
        network.widgetMessageId === messageId &&
        ["verification_pending", "approval_pending"].includes(String(network.status))
      )
        network.status = "denied";
      return { accepted: true };
    },
    approveOutcome: async (...args: unknown[]) => {
      calls.push(["approveOutcome", ...args]);
      outcome.status = "approved";
      (outcome.currentRevision as { status: string }).status = "approved";
      return {};
    },
  };
  return {
    panel: new ActivityPanelService(prisma as never, ports),
    credential,
    network,
    outcome,
    calls,
  };
}

describe("panel approval decisions", () => {
  test("credential approve answers the card with the known item, then is idempotent", async () => {
    const { panel, credential, calls } = decideFixture();
    const first = await panel.decideApproval(credId, "approve", "local", now);
    expect(first).toMatchObject({ kind: "credential_read", status: "approved", pending: false, idempotent: false });
    expect(calls).toEqual([["respond", cardId, { value: "conn-1:item-1", clientId: `panel:${credId}:approve` }]]);
    expect(credential.status).toBe("approved");
    const again = await panel.decideApproval(credId, "approve", "local", now);
    expect(again).toMatchObject({ status: "approved", idempotent: true });
    expect(calls).toHaveLength(1); // not decided twice
    await expect(panel.decideApproval(credId, "reject", "local", now)).rejects.toMatchObject({
      status: 409,
      code: "approval_already_decided",
    });
  });

  test("credential reject dismisses the card; undo is an explicit 501", async () => {
    const { panel, credential, calls } = decideFixture();
    const rejected = await panel.decideApproval(credId, "reject", "local", now);
    expect(rejected).toMatchObject({ status: "denied", pending: false });
    expect(calls[0]![0]).toBe("dismiss");
    expect(credential.status).toBe("denied");
    expect(await panel.decideApproval(credId, "reject", "local", now)).toMatchObject({
      status: "denied",
      idempotent: true,
    });
    await expect(panel.decideApproval(credId, "approve", "local", now)).rejects.toMatchObject({
      status: 409,
      code: "approval_already_decided",
    });
    await expect(panel.decideApproval(credId, "undo", "local", now)).rejects.toMatchObject({
      status: 501,
      code: "approval_undo_unsupported",
    });
    expect(credential.status).toBe("denied"); // undo did not fake a restore
  });

  test("credential with several candidates cannot be approved blind, but can be rejected", async () => {
    const { panel, credential, calls } = decideFixture();
    credential.itemId = null;
    credential.connectionId = null;
    credential.candidates = [
      { connectionId: "conn-1", itemId: "item-1" },
      { connectionId: "conn-2", itemId: "item-2" },
    ];
    await expect(panel.decideApproval(credId, "approve", "local", now)).rejects.toMatchObject({
      status: 409,
      code: "approval_needs_selection",
    });
    expect(calls).toEqual([]);
    expect(credential.status).toBe("pending");
    expect(await panel.decideApproval(credId, "reject", "local", now)).toMatchObject({
      status: "denied",
    });
  });

  test("expired credential approval is a 409 and settles to expired", async () => {
    const { panel, credential } = decideFixture();
    credential.expiresAt = new Date("2026-12-15T07:00:00.000Z");
    await expect(panel.decideApproval(credId, "approve", "local", now)).rejects.toMatchObject({
      status: 409,
      code: "approval_expired",
    });
    expect(credential.status).toBe("expired");
  });

  test("network approval after verification answers the final card, idempotently", async () => {
    const { panel, network, calls } = decideFixture();
    expect(await panel.decideApproval(netId, "approve", "local", now)).toMatchObject({
      kind: "network_policy",
      status: "approved",
      pending: false,
    });
    expect(calls).toEqual([["respond", cardId, { value: "approve", clientId: `panel:${netId}:approve` }]]);
    expect(await panel.decideApproval(netId, "approve", "local", now)).toMatchObject({
      status: "approved",
      idempotent: true,
    });
    expect(calls).toHaveLength(1);
    await expect(panel.decideApproval(netId, "reject", "local", now)).rejects.toMatchObject({
      status: 409,
      code: "approval_already_decided",
    });
    expect(network.status).toBe("approved");
  });

  test("network verification cannot be done blind from the panel; reject still works", async () => {
    const { panel, network, calls } = decideFixture();
    network.status = "verification_pending";
    await expect(panel.decideApproval(netId, "approve", "local", now)).rejects.toMatchObject({
      status: 409,
      code: "approval_needs_verification",
    });
    expect(calls).toEqual([]);
    expect(network.status).toBe("verification_pending");
    expect(await panel.decideApproval(netId, "reject", "local", now)).toMatchObject({
      status: "denied",
    });
    await expect(panel.decideApproval(netId, "undo", "local", now)).rejects.toMatchObject({
      status: 501,
      code: "approval_undo_unsupported",
    });
  });

  test("network approval without its final card yet is a 409, not a fake approval", async () => {
    const { panel, network } = decideFixture();
    network.widgetMessageId = null;
    await expect(panel.decideApproval(netId, "approve", "local", now)).rejects.toMatchObject({
      status: 409,
      code: "approval_card_missing",
    });
    expect(network.status).toBe("approval_pending");
    // Reject without a card still lands on the record itself.
    expect(await panel.decideApproval(netId, "reject", "local", now)).toMatchObject({
      status: "denied",
    });
  });

  test("goal pending approval goes through contract approval, idempotently", async () => {
    const { panel, outcome, calls } = decideFixture();
    const first = await panel.decideApproval(outcomeId, "approve", "local", now);
    expect(first).toMatchObject({ kind: "outcome_approval", status: "approved", pending: false });
    expect(calls).toEqual([
      [
        "approveOutcome",
        outcomeId,
        3,
        {
          expectedRevision: 3,
          confirmationText: "Approved from the activity panel after reviewing the goal.",
          clientRequestId: `panel-approve:${outcomeId}:3`,
        },
        "owner:local",
      ],
    ]);
    expect(outcome.status).toBe("approved");
    expect(await panel.decideApproval(outcomeId, "approve", "local", now)).toMatchObject({
      status: "approved",
      idempotent: true,
    });
    expect(calls).toHaveLength(1);
    await expect(panel.decideApproval(outcomeId, "reject", "local", now)).rejects.toMatchObject({
      status: 409,
    });
  });

  test("goal contract cannot be rejected from the panel", async () => {
    const { panel, outcome, calls } = decideFixture();
    await expect(panel.decideApproval(outcomeId, "reject", "local", now)).rejects.toMatchObject({
      status: 409,
      code: "approval_reject_unsupported",
    });
    expect(outcome.status).toBe("pending_approval");
    expect(calls).toEqual([]);
  });

  test("goal decision and human action need their own pages, not approve/reject", async () => {
    const { panel, outcome } = decideFixture();
    outcome.status = "decision_pending";
    await expect(panel.decideApproval(outcomeId, "approve", "local", now)).rejects.toMatchObject({
      status: 409,
      code: "approval_needs_choice",
    });
    await expect(panel.decideApproval(outcomeId, "reject", "local", now)).rejects.toMatchObject({
      status: 409,
      code: "approval_needs_choice",
    });
    outcome.status = "human_action_pending";
    await expect(panel.decideApproval(outcomeId, "approve", "local", now)).rejects.toMatchObject({
      status: 409,
      code: "approval_needs_human_action",
    });
    await expect(panel.decideApproval(outcomeId, "undo", "local", now)).rejects.toMatchObject({
      status: 501,
      code: "approval_undo_unsupported",
    });
  });

  test("unknown id and another owner's goal are both 404", async () => {
    const { panel, outcome } = decideFixture();
    await expect(
      panel.decideApproval("99999999-9999-4999-8999-999999999999", "approve", "local", now)
    ).rejects.toMatchObject({ status: 404, code: "approval_not_found" });
    await expect(
      panel.decideApproval("99999999-9999-4999-8999-999999999999", "undo", "local", now)
    ).rejects.toMatchObject({ status: 404 });
    outcome.ownerId = "someone-else";
    await expect(panel.decideApproval(outcomeId, "approve", "local", now)).rejects.toMatchObject({
      status: 404,
      code: "approval_not_found",
    });
    expect(outcome.status).toBe("pending_approval");
  });

  test("decision route shares activity auth and validates the id", async () => {
    const decided: unknown[] = [];
    const service = {
      panel: {
        decideApproval: async (...args: unknown[]) => {
          decided.push(args);
          return { id: credId, kind: "credential_read", action: "approve", status: "approved", pending: false, idempotent: false };
        },
      },
    } as unknown as ActivityService;
    const route = createActivityRoutes(service);
    const post = (path: string, required = false) =>
      ({
        request: new Request(`http://localhost${path}`, { method: "POST", body: "{}" }),
        url: new URL(`http://localhost${path}`),
        path,
        authMode: required ? "required" : "disabled",
        authenticatedSessionId: null,
      }) as RouteContext;
    await expect(
      route(post(`/api/activity/panel/approvals/${credId}/approve`, true))
    ).rejects.toMatchObject({ status: 401 });
    await expect(route(post("/api/activity/panel/approvals/nope/approve"))).rejects.toMatchObject({
      status: 400,
    });
    const response = await route(post(`/api/activity/panel/approvals/${credId}/approve`));
    expect(response?.status).toBe(200);
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect(decided).toEqual([[credId, "approve", undefined]]);
    // GET on a decision path is not a decision.
    const get = {
      request: new Request(`http://localhost/api/activity/panel/approvals/${credId}/approve`),
      url: new URL(`http://localhost/api/activity/panel/approvals/${credId}/approve`),
      path: `/api/activity/panel/approvals/${credId}/approve`,
      authMode: "disabled",
      authenticatedSessionId: null,
    } as RouteContext;
    expect(await route(get)).toBeUndefined();
  });
});
