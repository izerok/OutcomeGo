import { describe, expect, test } from "bun:test";
import type { PanelApprovalItem, PanelTaskSummary } from "@outcomego/contracts/activity-panel";
import { createActivityRoutes } from "../src/routes/activity";
import type { RouteContext } from "../src/routes/context";
import {
  ActivityPanelService,
  derivePanelTaskStatus,
  groupPanelTasks,
  maskSecrets,
  mergeConsecutiveReasoning,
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
  test("waiting approval beats failed and running when all coexist", () => {
    const summary = summarize(
      [
        task({ id: "a", status: "running" }),
        task({ id: "b", status: "failed", detailLine: "等外部接口" }),
        task({ id: "c", status: "waiting_approval" }),
      ],
      [approval({ taskId: "c" })]
    );
    expect(summary.headlineStatus).toBe("waiting_approval");
    expect(summary.pendingApprovals).toBe(1); // linked approval not double-counted
    expect(summary.runningCount).toBe(1);
  });

  test("failed beats running and submitted, submitted beats idle", () => {
    expect(
      summarize([task({ status: "running" }), task({ id: "b", status: "failed" })]).headlineStatus
    ).toBe("failed");
    expect(
      summarize([task({ status: "submitted" }), task({ id: "b", status: "failed" })]).headlineStatus
    ).toBe("failed");
    expect(summarize([task({ status: "submitted" })]).headlineStatus).toBe("submitted");
    expect(summarize([task({ status: "done" })]).headlineStatus).toBe("idle");
    expect(summarize([]).headlineText).toBe("Idle");
  });

  test("an approval with no task still makes the bot wait", () => {
    const summary = summarize([task({ status: "running" })], [approval({})]);
    expect(summary.headlineStatus).toBe("waiting_approval");
    expect(summary.pendingApprovals).toBe(1);
    expect(summary.sinceAt).toBe("2026-12-15T03:00:00.000Z");
  });

  test("old failures stop headlining; recent failures headline as failed only", () => {
    const summary = summarize([task({ status: "failed", updatedAt: "2026-12-10T02:00:00.000Z" })]);
    expect(summary.headlineStatus).toBe("idle");
    expect(summarize([task({ status: "failed" })]).headlineStatus).toBe("failed");
  });

  test("global totals reconcile with per-bot counts", () => {
    const bots = [
      summarize(
        [task({ status: "waiting_approval" }), task({ id: "b", status: "failed" })],
        [approval({})]
      ),
      summarize([task({ status: "failed" })]),
      summarize([]),
    ];
    const global = summarizeGlobal(bots);
    expect(global.pendingApprovals).toBe(bots.reduce((sum, bot) => sum + bot.pendingApprovals, 0));
    // Failed work never counts as waiting on the owner.
    expect(global.pendingTotal).toBe(global.pendingApprovals + global.waitingTasks);
    expect(global.pendingTotal).toBe(2);
  });
});

describe("task ordering and grouping", () => {
  test("anomalies first, then recency", () => {
    const sorted = sortPanelTasks([
      task({ id: "done-new", status: "done", updatedAt: "2026-12-15T07:00:00.000Z" }),
      task({ id: "run", status: "running" }),
      task({ id: "fail", status: "failed" }),
      task({ id: "wait", status: "waiting_approval" }),
      task({ id: "fail-new", status: "failed", updatedAt: "2026-12-15T06:00:00.000Z" }),
    ]);
    expect(sorted.map((row) => row.id)).toEqual(["wait", "fail-new", "fail", "run", "done-new"]);
  });

  test("unresolved older work stays in today; finished older work moves to earlier", () => {
    const grouped = groupPanelTasks(
      [
        task({ id: "old-done", status: "done", startedAt: "2026-12-13T01:00:00.000Z" }),
        task({ id: "old-running", status: "running", startedAt: "2026-12-13T01:00:00.000Z" }),
        task({ id: "today-done", status: "done", startedAt: "2026-12-15T01:00:00.000Z" }),
      ],
      now,
      "Asia/Shanghai"
    );
    expect(grouped.today.map((row) => row.id)).toEqual(["old-running", "today-done"]);
    expect(grouped.earlier.map((row) => row.id)).toEqual(["old-done"]);
  });
});

describe("derivePanelTaskStatus", () => {
  const policy = { checkOverdueMinutes: 10 };
  test("an owner wait nobody answered for over a week lapses; a live approval never does", () => {
    const old = new Date(now.getTime() - 8 * 86_400_000);
    const input = { runStatus: "completed", requestState: "blocked", blockSource: "user" } as const;
    expect(derivePanelTaskStatus({ ...input, updatedAt: old }, now, policy)).toBe("stopped");
    expect(derivePanelTaskStatus({ ...input, updatedAt: new Date(now.getTime() - 86_400_000) }, now, policy)).toBe("waiting_approval");
    expect(derivePanelTaskStatus({ ...input, updatedAt: old, hasPendingApproval: true }, now, policy)).toBe("waiting_approval");
  });
  test("request progress drives the status with the activity-list derivation", () => {
    expect(
      derivePanelTaskStatus(
        { runStatus: "completed", requestState: "blocked", blockSource: "user" },
        now,
        policy
      )
    ).toBe("waiting_approval");
    // Blocked by a tool/runtime is not waiting on the owner: the run's real
    // state shows instead (ended run = failed, live run = running).
    expect(
      derivePanelTaskStatus(
        { runStatus: "completed", requestState: "blocked", blockSource: "tool" },
        now,
        policy
      )
    ).toBe("failed");
    expect(
      derivePanelTaskStatus(
        { runStatus: "running", requestState: "blocked", blockSource: "runtime" },
        now,
        policy
      )
    ).toBe("running");
    expect(
      derivePanelTaskStatus(
        { runStatus: "failed", requestState: "blocked", blockSource: "tool" },
        now,
        policy
      )
    ).toBe("failed");
    // An overdue external check is still submitted, not waiting on the owner;
    // a pending approval object makes the same task waiting instead.
    expect(
      derivePanelTaskStatus(
        {
          runStatus: "completed",
          requestState: "waiting",
          nextCheckAt: new Date(now.getTime() - 60 * 60_000),
        },
        now,
        policy
      )
    ).toBe("submitted");
    expect(
      derivePanelTaskStatus(
        {
          runStatus: "completed",
          requestState: "waiting",
          nextCheckAt: new Date(now.getTime() - 60 * 60_000),
          hasPendingApproval: true,
        },
        now,
        policy
      )
    ).toBe("waiting_approval");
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
    expect(op.title).toBe("Run command");
    expect(op.command).not.toContain("secrettoken123");
    expect(op.command).not.toContain("key=abc");
    expect(op.output).toBe(`token=${MASK} ok`);
    expect(op.exitCode).toBe(0);
    expect(op.status).toBe("done");
  });

  test("tool titles are purpose templates, never the internal name", () => {
    expect(panelOpTitle("tool", "SendToUser")).toBe("Send message");
    expect(panelOpTitle("tool", "evil name with secret=abc")).toBe("Call tool");
    expect(panelOpTitle("file_change")).toBe("Edit files");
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
    processSecret: { findMany: async () => [{ value: "registered-secret-value" }] },
    pluginConnection: {
      findMany: async () => [
        {
          credentials: { oauth: { accessToken: "connection-token-value" } },
          configuration: { webhookUrl: "https://push.example.com/hook/abc123secret" },
        },
      ],
    },
    featureSettings: { findUnique: async () => null, updateMany: async () => ({ count: 0 }), create: async () => ({}) },
    userTimeZoneSettings: {
      findUnique: async () => ({ detected: "Asia/Shanghai", override: null }),
    },
    bot: {
      findMany: async () => [
        {
          id: botId,
          name: "管家",
          updatedAt: now,
          spaceType: "personal",
          enterpriseId: null,
          ownerUserId: null,
          ownershipEpoch: 1,
          enterpriseLifecycleStatus: "active",
        },
      ],
      findFirst: async () => ({ id: botId, name: "管家", updatedAt: now }),
      findUnique: async () => ({
        id: botId,
        spaceType: "personal",
        enterpriseId: null,
        ownerUserId: null,
        ownershipEpoch: 1,
        enterpriseLifecycleStatus: "active",
        frozenReason: null,
        status: "active",
      }),
    },
    run: {
      findMany: async () => [run],
      findUnique: async () => run,
    },
    runItem: {
      count: async () => 1,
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
    channelMessage: {
      findMany: async () => [
        {
          id: "99999999-9999-4999-8999-999999999999",
          senderBotId: botId,
          sourceRunId: runId,
          metadata: {
            type: "external-draft",
            draft: {
              platform: "email",
              to: ["alice@example.com"],
              subject: "Report token=subjectsecret",
              body: "Hello, key is registered-secret-value and connection-token-value",
              runId,
            },
          },
          createdAt: new Date("2026-12-15T06:30:00.000Z"),
        },
      ],
      findUnique: async () => null,
    },
    bitwardenReadApproval: {
      findMany: async () => [
        {
          id: "44444444-4444-4444-8444-444444444444",
          botId,
          title: "邮箱",
          hostname: "mail.example.com",
          instanceName: "vault-main",
          candidates: [{}, {}],
          itemId: null,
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

describe("ActivityPanelService dismissTask", () => {
  const build = (row: Record<string, unknown> | null) => {
    const updates: Array<Record<string, any>> = [];
    const base = fakePrisma() as any;
    const prisma = {
      ...base,
      run: {
        ...base.run,
        findUnique: async () => row,
        updateMany: async (args: Record<string, any>) => {
          updates.push(args);
          return { count: 1 };
        },
      },
      $transaction: async (fn: (tx: unknown) => unknown) => fn(prisma),
    };
    return { panel: new ActivityPanelService(prisma as never), updates };
  };
  const failed = { id: runId, botId, status: "failed", requestStoppedAt: null, requestProgress: null };

  test("marks a finished plain run request-stopped so it leaves the list", async () => {
    const { panel, updates } = build(failed);
    expect(await panel.dismissTask(runId, undefined, now)).toEqual({ id: runId, dismissed: true });
    expect(updates).toHaveLength(1);
    expect(updates[0]!.where).toEqual({ id: runId, requestStoppedAt: null });
    expect(updates[0]!.data.requestStoppedAt).toEqual(now);
  });

  test("is idempotent, and refuses live or unknown tasks", async () => {
    const done = build({ ...failed, requestStoppedAt: now });
    expect(await done.panel.dismissTask(runId, undefined, now)).toEqual({ id: runId, dismissed: true });
    expect(done.updates).toHaveLength(0);
    await expect(build({ ...failed, status: "running" }).panel.dismissTask(runId)).rejects.toMatchObject({
      code: "task_still_running",
    });
    await expect(build(null).panel.dismissTask(runId)).rejects.toMatchObject({ code: "task_not_found" });
  });
});

describe("ActivityPanelService history start", () => {
  /** An in-memory settings table: no row until something creates one. */
  const settingsTable = () => {
    let row: { id: string; activityPanelSince: Date | null; taskPolicy?: unknown } | null = null;
    const calls = { create: 0, updateMany: 0 };
    return {
      calls,
      table: {
        findUnique: async () => row,
        updateMany: async ({ data }: { data: { activityPanelSince: Date } }) => {
          calls.updateMany += 1;
          if (row && row.activityPanelSince === null) row.activityPanelSince = data.activityPanelSince;
          return { count: row ? 1 : 0 };
        },
        create: async ({ data }: { data: { id: string; activityPanelSince: Date } }) => {
          calls.create += 1;
          row = { id: data.id, activityPanelSince: data.activityPanelSince };
          return row;
        },
      },
    };
  };
  const capture = (settings: ReturnType<typeof settingsTable>) => {
    const wheres: Array<Record<string, any>> = [];
    const prisma = fakePrisma() as any;
    prisma.featureSettings = settings.table;
    const original = prisma.run.findMany;
    prisma.run.findMany = async (args: { where?: Record<string, any> }) => {
      if (args.where?.botId) wheres.push(args.where);
      return original(args);
    };
    return { prisma, wheres };
  };

  test("task queries start at the stamped first-run time, except live work", async () => {
    const settings = settingsTable();
    const { prisma, wheres } = capture(settings);
    await new ActivityPanelService(prisma).botPanel(botId, "local", now);
    const unresolved = wheres.find((where) => Array.isArray(where.OR))!;
    const finished = wheres.find((where) => where.status?.in?.includes("completed"))!;
    expect(finished.createdAt.gte).toEqual(now);
    const branches = unresolved.OR as Array<Record<string, any>>;
    // Live runs carry no date floor; old blocked/waiting ones do.
    expect(branches[0]).toEqual({ status: { in: ["queued", "running"] } });
    expect(branches.filter((branch) => branch.createdAt?.gte)).toHaveLength(2);
  });

  test("the stamp is written once and never moves on later reads", async () => {
    const settings = settingsTable();
    const first = capture(settings);
    await new ActivityPanelService(first.prisma).botPanel(botId, "local", now);
    expect(settings.calls.create).toBe(1);
    // A later process (after a restart) reads the stored stamp, not its own clock.
    const later = capture(settings);
    await new ActivityPanelService(later.prisma).botPanel(botId, "local", new Date(now.getTime() + 86_400_000));
    expect(settings.calls.create).toBe(1);
    const finished = later.wheres.find((where) => where.status?.in?.includes("completed"))!;
    expect(finished.createdAt.gte).toEqual(now);
  });

  test("an existing settings row without a stamp gets stamped in place", async () => {
    const settings = settingsTable();
    await settings.table.create({ data: { id: "global", activityPanelSince: null as never } });
    settings.calls.create = 0;
    const { prisma } = capture(settings);
    await new ActivityPanelService(prisma).botPanel(botId, "local", now);
    expect(settings.calls.create).toBe(0);
    expect((await settings.table.findUnique())?.activityPanelSince).toEqual(now);
  });
});

describe("ActivityPanelService", () => {
  test("goal list queries the same kinds and open statuses as the chat goal list", async () => {
    const wheres: Array<Record<string, any>> = [];
    const prisma = fakePrisma() as any;
    const original = prisma.outcome.findMany;
    prisma.outcome.findMany = async (args: { where?: Record<string, any> }) => {
      if (args.where && "kind" in args.where) wheres.push(args.where);
      return original(args);
    };
    await new ActivityPanelService(prisma).botPanel(botId, "local", now);
    const goalWhere = wheres.find((where) => where.kind?.in?.includes("scheduled_once"));
    expect(goalWhere?.kind.in).toEqual(["standard", "tracked", "scheduled_once"]);
    expect(goalWhere?.status.in).toContain("scheduled");
    expect(goalWhere?.status.in).toContain("preparing");
    expect(goalWhere?.status.in).not.toContain("accepted");
    expect(goalWhere?.status.in).not.toContain("cancelled");
  });

  test("overview, bot panel and task detail reconcile and stay masked", async () => {
    const panel = new ActivityPanelService(fakePrisma());
    const overview = await panel.overview("local", now);
    expect(overview.bots).toHaveLength(1);
    expect(overview.bots[0]!.headlineStatus).toBe("waiting_approval");
    // Two approval objects (credential + external draft) on one waiting task:
    // objects count, the linked task does not double-count as waiting.
    expect(overview.global).toEqual({
      pendingTotal: 2,
      pendingApprovals: 2,
      waitingTasks: 0,
    });
    expect(overview.bots[0]!.headlineText).toContain("Waiting for your approval");

    const botPanel = await panel.botPanel(botId, "local", now);
    expect(botPanel).not.toBeNull();
    expect(botPanel!.today).toHaveLength(1);
    expect(botPanel!.today[0]!.status).toBe("waiting_approval");
    expect(botPanel!.today[0]!.approvalId).toBe("44444444-4444-4444-8444-444444444444");
    expect(botPanel!.approvals).toHaveLength(2);
    const credentialItem = botPanel!.approvals.find((row) => row.kind === "credential_read")!;
    expect(credentialItem.instanceName).toBe("vault-main");
    expect(credentialItem.candidateCount).toBe(2);
    const draftItem = botPanel!.approvals.find((row) => row.kind === "external_draft")!;
    expect(draftItem.recipient).toBe("alice@example.com");
    expect(draftItem.subject).not.toContain("subjectsecret");
    expect(draftItem.bodyPreview).not.toContain("registered-secret-value");
    expect(draftItem.bodyPreview).not.toContain("connection-token-value");
    expect(botPanel!.scheduled).toEqual([]);
    expect(botPanel!.goals).toEqual([]);
    expect(JSON.stringify(botPanel)).not.toContain("titleSecret1");
    expect(JSON.stringify(botPanel)).not.toContain("summarysecret");
    expect(JSON.stringify(botPanel)).not.toContain("registered-secret-value");

    const detail = await panel.taskDetail(runId, "local", now);
    // Chronological: the approvals (06:00, 06:30) precede the command op (08:00).
    expect(detail!.ops.map((op) => op.kind)).toEqual(["approval", "approval", "command"]);
    expect(detail!.ops[2]!.command).toBe(`API_KEY=${MASK} env`);
    expect(detail!.ops[0]!.status).toBe("waiting_approval");
    expect(detail!.truncated).toBe(false);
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
          global: { pendingTotal: 0, pendingApprovals: 0, waitingTasks: 0 },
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
    botId,
    channelId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    sourceRunId: runId,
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
    botId,
    channelId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    sourceRunId: runId,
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
    findUnique: async ({ where }: { where: { id: string } }) => (where.id === row.id ? row : null),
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
  const draftCard: Record<string, unknown> = {
    id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    channelId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    senderBotId: botId,
    sourceRunId: runId,
    metadata: {
      type: "external-draft",
      draft: { platform: "email", to: ["alice@example.com"], subject: "Hi", body: "Body", runId },
    },
    channel: { archivedAt: null },
  };
  const calls: Array<[string, ...unknown[]]> = [];
  const botRow: Record<string, unknown> = {
    id: botId,
    spaceType: "personal",
    enterpriseId: null,
    ownerUserId: null,
    ownershipEpoch: 1,
    enterpriseLifecycleStatus: "active",
    frozenReason: null,
    status: "active",
  };
  const prisma = {
    bot: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        where.id === botId ? botRow : null,
    },
    bitwardenReadApproval: table(credential),
    computerNetworkPolicyApproval: table(network),
    outcome: table(outcome),
    channelMessage: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        where.id === draftCard.id ? draftCard : null,
    },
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
    mutateExternalDraft: async (messageId: string, input: { action: "send" | "cancel" }) => {
      calls.push(["mutateDraft", messageId, input]);
      const metadata = draftCard.metadata as Record<string, unknown>;
      metadata.cardState = input.action === "send" ? "sent" : "dismissed";
      return { accepted: true };
    },
    wakeAfterRejection: async (input: object) => {
      calls.push(["wake", input]);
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
    draftCard,
    botRow,
    calls,
  };
}

describe("panel approval decisions", () => {
  test("credential approve answers the card with the known item, then is idempotent", async () => {
    const { panel, credential, calls } = decideFixture();
    const first = await panel.decideApproval(credId, "approve", "local", now);
    expect(first).toMatchObject({
      kind: "credential_read",
      status: "approved",
      pending: false,
      idempotent: false,
    });
    expect(calls).toEqual([
      ["respond", cardId, { value: "conn-1:item-1", clientId: `panel:${credId}:approve` }],
    ]);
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
    expect(calls).toEqual([
      ["respond", cardId, { value: "approve", clientId: `panel:${netId}:approve` }],
    ]);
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
          return {
            id: credId,
            kind: "credential_read",
            action: "approve",
            status: "approved",
            pending: false,
            idempotent: false,
          };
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
    expect(decided).toHaveLength(1);
    expect(decided[0]).toEqual([
      credId,
      "approve",
      undefined,
      expect.any(Date),
      { userId: null, requestedEpoch: null, enterpriseId: null, role: null },
    ]);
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

// ---------------------------------------------------------------------------
// Review fixes: masking shapes, counting, rejection wake, drafts, truncation.
// ---------------------------------------------------------------------------

describe("maskSecrets review shapes", () => {
  const cases: Array<[string, string]> = [
    ["Cookie: session=abc123secret; theme=dark", "abc123secret"],
    ["Set-Cookie: sid=abc123secret; Path=/; HttpOnly", "abc123secret"],
    ["curl -u alice:hunter2secret https://api.example.com", "hunter2secret"],
    ["curl --user alice:hunter2secret https://api.example.com", "hunter2secret"],
    ["mysql -u root -phunter2secret -e 'select 1'", "hunter2secret"],
    ["mysqldump -phunter2secret app > dump.sql", "hunter2secret"],
    ["sshpass -p hunter2secret ssh host", "hunter2secret"],
    ["sshpass -phunter2secret ssh host", "hunter2secret"],
    ["redis-cli -a hunter2secret ping", "hunter2secret"],
    [
      "POST https://api.telegram.org/bot123456789:AAEsecretTokenValue1234567890/sendMessage",
      "AAEsecretTokenValue1234567890",
    ],
    ["curl https://sctapi.ftqq.com/SCT123456abcdefSECRET.send?title=hi", "SCT123456abcdefSECRET"],
    ['{"webhookUrl": "https://push.example.com/hook/abc123secret"}', "abc123secret"],
    ['{"barkKey": "barksecretvalue123"}', "barksecretvalue123"],
    ["pass=hunter2secret&user=bob", "hunter2secret"],
    [
      'Authorization: Digest username="alice", realm="x", nonce="abc123nonce", response="deadbeefcafe1234"',
      "deadbeefcafe1234",
    ],
    ['Digest response="deadbeefcafe1234", nonce="abc123nonce"', "deadbeefcafe1234"],
    [
      String.raw`curl -d '{\"token\": \"escapedsecret123\"}' https://api.example.com`,
      "escapedsecret123",
    ],
    ["callback ?code=authcode123&state=xyzstate", "authcode123"],
    ["redirect #access_token=toksecret123&token_type=bearer", "toksecret123"],
    ["redis://:hunter2secret@cache.internal:6379/0", "hunter2secret"],
    ["amqp://hunter2secret@mq.internal/vhost", "hunter2secret"],
    ["https://push.example.com/topics/my-secret-topic", "my-secret-topic"],
    ["https://ntfy.example.com/notify/my-secret-topic", "my-secret-topic"],
    ["https://example.com/hook/abc123secret", "abc123secret"],
    ["https://example.com/cb#eyJhbGciOiJIUzI1NiJ9tokenvalue", "eyJhbGciOiJIUzI1NiJ9tokenvalue"],
    ["SSHPASS=hunter2secret sshpass -e ssh host", "hunter2secret"],
    ['{"cookie": "session=abc123secret"}', "abc123secret"],
    ["apiKey=abc123secretvalue", "abc123secretvalue"],
  ];
  for (const [input, secret] of cases) {
    test(`masks ${input.slice(0, 48)}`, () => {
      expect(maskSecrets(input)).not.toContain(secret);
    });
  }

  test("benign neighbours stay readable", () => {
    expect(maskSecrets("ssh -p 2222 host")).toBe("ssh -p 2222 host");
    expect(maskSecrets("docker run -p 8080:80 app")).toBe("docker run -p 8080:80 app");
    expect(maskSecrets("mysql -u root -p -e 'select 1'")).toContain("-p -e");
    expect(maskSecrets("https://example.com/docs?page=2#install")).toBe(
      "https://example.com/docs?page=2#install"
    );
    expect(maskSecrets("curl -u alice https://api.example.com")).toContain("-u alice");
  });

  test("command length is capped with a truncation flag", () => {
    const op = projectRunItem({
      id: "op-long",
      kind: "command",
      status: "completed",
      title: null,
      content: { command: `echo ${"x".repeat(5000)}` },
      startedAt: now,
      completedAt: now,
      createdAt: now,
    });
    expect(op.command!.length).toBe(4000);
    expect(op.commandTruncated).toBe(true);
  });
});

describe("counting: approvals vs waiting tasks", () => {
  test("waiting task with no object counts as waitingTasks, not pendingApprovals", () => {
    const summary = summarize([task({ status: "waiting_approval" })]);
    expect(summary.pendingApprovals).toBe(0);
    expect(summary.waitingTasks).toBe(1);
    expect(summary.headlineStatus).toBe("waiting_approval");
    expect(summary.headlineParams).toMatchObject({ pendingApprovals: 0, waitingTasks: 1 });
  });

  test("goal approval and its waiting run count once", () => {
    const summary = summarize(
      [task({ id: "run-1", status: "waiting_approval", outcomeId: "goal-1" })],
      [approval({ id: "goal-1", kind: "outcome_approval" })]
    );
    expect(summary.pendingApprovals).toBe(1);
    expect(summary.waitingTasks).toBe(0);
  });

  test("cancelled run with a leftover approval does not report waiting", () => {
    const summary = summarize(
      [task({ id: "run-1", status: "stopped" }), task({ id: "run-2", status: "running" })],
      [approval({ taskId: "run-1" })]
    );
    expect(summary.pendingApprovals).toBe(0);
    expect(summary.headlineStatus).toBe("running");
    expect(
      derivePanelTaskStatus({ runStatus: "cancelled", hasPendingApproval: true }, now, {
        checkOverdueMinutes: 10,
      })
    ).toBe("stopped");
  });

  test("bot name is masked", () => {
    const summary = summarizeBot({
      botId: "bot-1",
      name: "管家 token=namesecret123",
      tasks: [],
      approvals: [],
      failedCutoff: now,
      fallbackSince: now,
    });
    expect(summary.name).not.toContain("namesecret123");
  });
});

describe("rejection wake and external drafts", () => {
  const draftId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  test("credential reject dismisses and wakes; idempotent repeat re-asks the wake", async () => {
    const { panel, calls } = decideFixture();
    await panel.decideApproval(credId, "reject", "local", now);
    expect(calls.map((call) => call[0])).toEqual(["dismiss", "wake"]);
    expect(calls[1]![1]).toMatchObject({ approvalId: credId, kind: "credential_read", botId });
    await panel.decideApproval(credId, "reject", "local", now);
    expect(calls.map((call) => call[0])).toEqual(["dismiss", "wake", "wake"]);
  });

  test("card-less network denial still wakes the bot", async () => {
    const { panel, network, calls } = decideFixture();
    network.widgetMessageId = null;
    expect(await panel.decideApproval(netId, "reject", "local", now)).toMatchObject({
      status: "denied",
    });
    expect(calls.map((call) => call[0])).toEqual(["wake"]);
    expect(calls[0]![1]).toMatchObject({ approvalId: netId, kind: "network_policy" });
  });

  test("external draft approve sends through mutate; reject discards and wakes", async () => {
    const approved = decideFixture();
    expect(await approved.panel.decideApproval(draftId, "approve", "local", now)).toMatchObject({
      kind: "external_draft",
      status: "sent",
      pending: false,
    });
    expect(approved.calls).toEqual([["mutateDraft", draftId, { action: "send" }]]);
    expect(await approved.panel.decideApproval(draftId, "approve", "local", now)).toMatchObject({
      status: "sent",
      idempotent: true,
    });
    await expect(
      approved.panel.decideApproval(draftId, "reject", "local", now)
    ).rejects.toMatchObject({ status: 409 });

    const rejected = decideFixture();
    expect(await rejected.panel.decideApproval(draftId, "reject", "local", now)).toMatchObject({
      kind: "external_draft",
      status: "dismissed",
      pending: false,
    });
    expect(rejected.calls.map((call) => call[0])).toEqual(["mutateDraft", "wake"]);
    expect(rejected.calls[1]![1]).toMatchObject({ approvalId: draftId, kind: "external_draft" });
  });
});

describe("approval decision fields and truncation", () => {
  test("network and goal approvals carry mode/rules and contract summary, masked", async () => {
    const prisma = fakePrisma() as Record<string, any>;
    prisma.computerNetworkPolicyApproval.findMany = async () => [
      {
        id: netId,
        botId,
        mode: "allowlist",
        rules: [{ address: "192.168.1.10", port: "443", label: "nas token=rulesecret" }],
        status: "approval_pending",
        sourceRunId: runId,
        createdAt: new Date("2026-12-15T06:00:00.000Z"),
        expiresAt: future,
      },
    ];
    prisma.outcome.findMany = async (args: any) =>
      args.where.status.in.includes("pending_approval")
        ? [
            {
              id: outcomeId,
              botId,
              title: "Ship it",
              description: "desc",
              status: "pending_approval",
              updatedAt: new Date("2026-12-15T06:00:00.000Z"),
              currentRevision: {
                goal: ["Do the thing with registered-secret-value"],
                boundaries: { included: ["code"], excluded: ["prod"] },
                changeSummary: null,
              },
            },
          ]
        : [];
    const panel = new ActivityPanelService(prisma as never);
    const botPanel = await panel.botPanel(botId, "local", now);
    const network = botPanel!.approvals.find((row) => row.kind === "network_policy")!;
    expect(network.networkMode).toBe("allowlist");
    expect(network.rulesSummary).toContain("192.168.1.10:443");
    expect(network.rulesSummary).not.toContain("rulesecret");
    const goal = botPanel!.approvals.find((row) => row.kind === "outcome_approval")!;
    expect(goal.contractSummary).toContain("Do the thing");
    expect(goal.contractSummary).toContain("Out of scope: prod");
    expect(goal.contractSummary).not.toContain("registered-secret-value");
  });

  test("scheduleText is masked", async () => {
    const prisma = fakePrisma() as Record<string, any>;
    prisma.routine.findMany = async () => [
      {
        id: "routine-1",
        name: "晨报",
        scheduleText: "每天 9 点 token=schedulesecret",
        nextRunAt: null,
        pausedAt: null,
        executions: [],
      },
    ];
    const panel = new ActivityPanelService(prisma as never);
    const botPanel = await panel.botPanel(botId, "local", now);
    expect(botPanel!.scheduled[0]!.scheduleText).not.toContain("schedulesecret");
  });

  test("unresolved tasks are never truncated; finished ones cap with the flag", async () => {
    const prisma = fakePrisma() as Record<string, any>;
    const base = {
      botId,
      channelId: null,
      userMessageId: messageId,
      outcomeId: null,
      origin: "user",
      error: null,
      requestProgress: null,
      requestReconciliations: 0,
      requestNextCheckAt: null,
      startedAt: now,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
      routineExecution: null,
      outcomeWorkItem: null,
    };
    prisma.run.findMany = async (args: any) =>
      args.take === undefined
        ? Array.from({ length: 400 }, (_, i) => ({ ...base, id: `run-u-${i}`, status: "running" }))
        : Array.from({ length: 301 }, (_, i) => ({
            ...base,
            id: `run-f-${i}`,
            status: "completed",
          }));
    prisma.channelMessage.findMany = async () => [];
    prisma.bitwardenReadApproval.findMany = async () => [];
    const panel = new ActivityPanelService(prisma as never);
    const botPanel = await panel.botPanel(botId, "local", now);
    const all = [...botPanel!.today, ...botPanel!.earlier];
    expect(all.filter((row) => row.status === "running")).toHaveLength(400);
    expect(botPanel!.truncated).toBe(true);
    expect(botPanel!.summary.runningCount).toBe(400);
  });

  test("ops keep the latest 500 plus older failures, with truncated flag", async () => {
    const prisma = fakePrisma() as Record<string, any>;
    const item = (i: number, status = "completed") => ({
      id: `op-${i}`,
      kind: "command",
      status,
      title: null,
      content: { command: `echo ${i}` },
      startedAt: new Date(now.getTime() + i * 1000),
      completedAt: null,
      createdAt: new Date(now.getTime() + i * 1000),
    });
    prisma.runItem.count = async () => 900;
    prisma.runItem.findMany = async (args: any) =>
      args.where.status === "failed"
        ? [item(3, "failed")]
        : Array.from({ length: 500 }, (_, i) => item(899 - i));
    prisma.channelMessage.findMany = async () => [];
    prisma.bitwardenReadApproval.findMany = async () => [];
    const panel = new ActivityPanelService(prisma as never);
    const detail = await panel.taskDetail(runId, "local", now);
    expect(detail!.ops).toHaveLength(501);
    expect(detail!.ops[0]!.id).toBe("op-3");
    expect(detail!.ops[0]!.status).toBe("failed");
    expect(detail!.ops.at(-1)!.id).toBe("op-899");
    expect(detail!.truncated).toBe(true);
  });
});

describe("op naming", () => {
  test("tool titles are purpose names; internal names never reach the list", () => {
    expect(panelOpTitle("tool", "SendToUser")).toBe("Send message");
    expect(panelOpTitle("tool", "Task")).toBe("Delegate a task");
    expect(panelOpTitle("tool", "ReportRequestProgress")).toBe("Report progress");
    expect(panelOpTitle("tool", "promptFingerprint")).toBe("Prepare context");
    expect(panelOpTitle("tool", "SomeUnknownInternalTool")).toBe("Call tool");
    expect(panelOpTitle("tool", null)).toBe("Call tool");
    expect(panelOpTitle("reasoning")).toBe("Thinking");
  });

  test("the original tool name rides along for the detail area only", () => {
    const op = projectRunItem({
      id: "op-1",
      kind: "tool",
      status: "completed",
      title: "SendToUser",
      content: { tool: "SendToUser" },
      startedAt: now,
      completedAt: now,
      createdAt: now,
    });
    expect(op.title).toBe("Send message");
    expect(op.toolName).toBe("SendToUser");
  });

  test("consecutive thinking merges into one row with count and span", () => {
    const think = (id: string, start: string, end: string, status = "done") =>
      ({
        id,
        kind: "reasoning",
        title: "Thinking",
        status,
        startedAt: start,
        endedAt: end,
      }) as never;
    const merged = mergeConsecutiveReasoning([
      think("a", "2026-12-15T01:00:00.000Z", "2026-12-15T01:00:10.000Z"),
      think("b", "2026-12-15T01:00:10.000Z", "2026-12-15T01:00:40.000Z"),
      think("c", "2026-12-15T01:00:40.000Z", "2026-12-15T01:01:00.000Z", "running"),
      {
        id: "d",
        kind: "command",
        title: "Run command",
        status: "done",
        startedAt: "2026-12-15T01:01:00.000Z",
      } as never,
      think("e", "2026-12-15T01:02:00.000Z", "2026-12-15T01:02:05.000Z"),
    ]);
    expect(merged).toHaveLength(3);
    expect(merged[0]!.repeatCount).toBe(3);
    expect(merged[0]!.startedAt).toBe("2026-12-15T01:00:00.000Z");
    expect(merged[0]!.endedAt).toBe("2026-12-15T01:01:00.000Z");
    expect(merged[0]!.status).toBe("running");
    expect(merged[2]!.repeatCount).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Ownership: an enterprise bot's panel and approvals belong to its sole
// owner. Non-owners are rejected by the shared bot ownership guard before
// anything is read or decided; the overview omits the bot entirely.
// ---------------------------------------------------------------------------

describe("panel ownership", () => {
  const owner = { userId: "user_owner", enterpriseId: "ent_1" };
  const stranger = { userId: "user_stranger", enterpriseId: "ent_1" };
  const makeEnterprise = (botRow: Record<string, unknown>) => {
    botRow.spaceType = "enterprise";
    botRow.enterpriseId = "ent_1";
    botRow.ownerUserId = "user_owner";
  };

  test("non-owner cannot decide an enterprise bot approval; owner can", async () => {
    const { panel, credential, botRow, calls } = decideFixture();
    makeEnterprise(botRow);
    await expect(
      panel.decideApproval(credId, "approve", "local", now, stranger)
    ).rejects.toMatchObject({ status: 403, code: "bot_ownership_forbidden" });
    expect(credential.status).toBe("pending");
    expect(calls).toEqual([]);
    const decided = await panel.decideApproval(credId, "approve", "local", now, owner);
    expect(decided).toMatchObject({ status: "approved", pending: false });
  });

  test("missing actor fails closed for enterprise approvals", async () => {
    const { panel, credential, botRow } = decideFixture();
    makeEnterprise(botRow);
    await expect(panel.decideApproval(credId, "reject", "local", now)).rejects.toMatchObject({
      status: 403,
    });
    expect(credential.status).toBe("pending");
  });

  test("stale ownership epoch is rejected before deciding", async () => {
    const { panel, botRow } = decideFixture();
    makeEnterprise(botRow);
    botRow.ownershipEpoch = 2;
    await expect(
      panel.decideApproval(credId, "approve", "local", now, { ...owner, requestedEpoch: 1 })
    ).rejects.toMatchObject({ status: 403, code: "ownership_epoch_stale" });
  });

  test("overview omits enterprise bots the actor does not own", async () => {
    const prisma = fakePrisma() as {
      bot: { findMany: unknown };
    };
    prisma.bot.findMany = async () => [
      {
        id: botId,
        name: "企业管家",
        updatedAt: now,
        spaceType: "enterprise",
        enterpriseId: "ent_1",
        ownerUserId: "user_owner",
        ownershipEpoch: 1,
        enterpriseLifecycleStatus: "active",
      },
    ];
    const panel = new ActivityPanelService(prisma as never);
    expect((await panel.overview("local", now, stranger)).bots).toEqual([]);
    expect((await panel.overview("local", now, owner)).bots).toHaveLength(1);
    expect((await panel.overview("local", now)).bots).toEqual([]);
  });

  test("bot panel and task detail reject non-owners", async () => {
    const prisma = fakePrisma() as {
      bot: { findUnique: unknown };
    };
    prisma.bot.findUnique = async () => ({
      id: botId,
      spaceType: "enterprise",
      enterpriseId: "ent_1",
      ownerUserId: "user_owner",
      ownershipEpoch: 1,
      enterpriseLifecycleStatus: "active",
      frozenReason: null,
      status: "active",
    });
    const panel = new ActivityPanelService(prisma as never);
    await expect(panel.botPanel(botId, "local", now, stranger)).rejects.toMatchObject({
      status: 403,
      code: "bot_ownership_forbidden",
    });
    await expect(panel.taskDetail(runId, "local", now, stranger)).rejects.toMatchObject({
      status: 403,
      code: "bot_ownership_forbidden",
    });
    expect(await panel.botPanel(botId, "local", now, owner)).not.toBeNull();
  });
});

describe("ActivityPanelService interactive cards, imessage-send and outcome review", () => {
  const channelId = "77777777-7777-4777-8777-777777777777";
  const widgetId = "88888888-8888-4888-8888-888888888881";
  const boundWidgetId = "88888888-8888-4888-8888-888888888882";
  const secretId = "88888888-8888-4888-8888-888888888883";
  const formId = "88888888-8888-4888-8888-888888888884";
  const escalatedFormId = "88888888-8888-4888-8888-888888888885";
  const handoffId = "88888888-8888-4888-8888-888888888886";
  const imessageId = "88888888-8888-4888-8888-888888888887";
  const oldWidgetId = "88888888-8888-4888-8888-888888888888";
  const reviewOutcomeId = "88888888-8888-4888-8888-888888888889";

  test("projects open interactive chat cards, imessage-send, and review_pending outcomes while skipping settled/expired/bound cards", async () => {
    const base = fakePrisma() as any;
    const completedRun = {
      id: runId,
      botId,
      channelId,
      userMessageId: messageId,
      outcomeId: null,
      origin: "user",
      status: "completed",
      error: null,
      requestProgress: null,
      requestReconciliations: 0,
      requestNextCheckAt: null,
      startedAt: new Date("2026-12-15T07:30:00.000Z"),
      completedAt: new Date("2026-12-15T07:31:00.000Z"),
      createdAt: new Date("2026-12-15T07:30:00.000Z"),
      updatedAt: new Date("2026-12-15T07:31:00.000Z"),
      routineExecution: null,
      outcomeWorkItem: null,
    };
    const prisma = {
      ...base,
      run: {
        findMany: async () => [completedRun],
        findUnique: async () => completedRun,
      },
      bitwardenReadApproval: {
        findMany: async (args?: { where?: { widgetMessageId?: unknown } }) =>
          args?.where?.widgetMessageId
            ? [{ widgetMessageId: boundWidgetId }]
            : [],
      },
      computerNetworkPolicyApproval: {
        findMany: async () => [],
      },
      outcome: {
        findMany: async () => [
          {
            id: reviewOutcomeId,
            botId,
            title: "季度报告",
            description: "检查最终报告",
            status: "review_pending",
            updatedAt: new Date("2026-12-15T07:20:00.000Z"),
            currentRevision: { goal: "输出季度报告", boundaries: null, changeSummary: null },
          },
        ],
      },
      channelMessage: {
        findMany: async () => [
          {
            id: widgetId,
            channelId,
            senderBotId: botId,
            sourceRunId: runId,
            metadata: {
              type: "widget",
              widget: {
                prompt: "测试事务：这份清单要现在删掉，还是先留着？token=widgetsecret",
                options: [
                  { label: "现在删", value: "delete" },
                  { label: "先留着", value: "keep" },
                  { label: "再看一遍清单", value: "review" },
                ],
              },
            },
            createdAt: new Date("2026-12-15T07:30:30.000Z"),
          },
          // Bound to an expired/denied Bitwarden approval: must NOT leak as user_question
          {
            id: boundWidgetId,
            channelId,
            senderBotId: botId,
            sourceRunId: runId,
            metadata: {
              type: "widget",
              widget: { prompt: "Allow Bitwarden?", options: [{ label: "Yes", value: "yes" }] },
            },
            createdAt: new Date("2026-12-15T07:29:00.000Z"),
          },
          // Already answered widget: ignored
          {
            id: "88888888-8888-4888-8888-888888888890",
            channelId,
            senderBotId: botId,
            sourceRunId: runId,
            metadata: {
              type: "widget",
              respondedValue: "keep",
              widget: { prompt: "Answered", options: [{ label: "Keep", value: "keep" }] },
            },
            createdAt: new Date("2026-12-15T07:28:00.000Z"),
          },
          // Stale widget older than 7 days: lapsed
          {
            id: oldWidgetId,
            channelId,
            senderBotId: botId,
            sourceRunId: runId,
            metadata: {
              type: "widget",
              widget: { prompt: "Old question", options: [{ label: "A", value: "a" }] },
            },
            createdAt: new Date("2026-12-01T07:00:00.000Z"),
          },
          {
            id: secretId,
            channelId,
            senderBotId: botId,
            sourceRunId: null,
            metadata: {
              type: "secret-request",
              secretRequest: { label: "GitHub Token", description: "用于拉取私有仓库" },
            },
            createdAt: new Date("2026-12-15T07:32:00.000Z"),
          },
          {
            id: formId,
            channelId,
            senderBotId: botId,
            sourceRunId: null,
            metadata: {
              type: "user-form",
              form: { id: "f1", title: "登录验证表单", summary: "输入短信验证码" },
            },
            createdAt: new Date("2026-12-15T07:33:00.000Z"),
          },
          {
            id: escalatedFormId,
            channelId,
            senderBotId: botId,
            sourceRunId: null,
            metadata: {
              type: "user-form",
              cardState: "escalated",
              computerHandoffState: "requested",
              form: { id: "f2", title: "网银安全控件" },
            },
            createdAt: new Date("2026-12-15T07:34:00.000Z"),
          },
          {
            id: handoffId,
            channelId,
            senderBotId: botId,
            sourceRunId: null,
            metadata: {
              type: "computer-handoff",
              computerHandoffState: "requested",
              computerHandoff: { reason: "请完成图形验证码" },
            },
            createdAt: new Date("2026-12-15T07:35:00.000Z"),
          },
          {
            id: imessageId,
            channelId,
            senderBotId: botId,
            sourceRunId: null,
            metadata: {
              type: "imessage-send",
              imessage: {
                recipientLabel: "张三",
                machineLabel: "MacBook Pro",
                text: "会议改到明天，key=imessagesecret",
              },
            },
            createdAt: new Date("2026-12-15T07:36:00.000Z"),
          },
        ],
      },
    };
    const panel = new ActivityPanelService(prisma as never);
    const view = await panel.botPanel(botId, "local", now);
    expect(view).not.toBeNull();
    const byId = new Map(view!.approvals.map((item) => [item.id, item]));
    expect(byId.has(boundWidgetId)).toBe(false);
    expect(byId.has(oldWidgetId)).toBe(false);

    const question = byId.get(widgetId);
    expect(question).toMatchObject({
      kind: "user_question",
      channelId,
      messageId: widgetId,
      taskId: runId,
      detail: "现在删 / 先留着 / 再看一遍清单",
    });
    expect(question!.title).toContain("Choose an option · 测试事务：这份清单要现在删掉，还是先留着？");
    expect(question!.title).not.toContain("widgetsecret");

    expect(byId.get(secretId)).toMatchObject({
      kind: "secret_request",
      title: "Provide secret · GitHub Token",
      detail: "用于拉取私有仓库",
      channelId,
      messageId: secretId,
    });
    expect(byId.get(formId)).toMatchObject({
      kind: "user_form",
      title: "Fill out form · 登录验证表单",
      detail: "输入短信验证码",
    });
    expect(byId.get(escalatedFormId)).toMatchObject({
      kind: "computer_handoff",
      title: "Take over computer · 网银安全控件",
    });
    expect(byId.get(handoffId)).toMatchObject({
      kind: "computer_handoff",
      title: "Take over computer · 请完成图形验证码",
    });
    const sms = byId.get(imessageId);
    expect(sms).toMatchObject({
      kind: "imessage_send",
      title: "Review text message · 张三",
      detail: "MacBook Pro",
      recipient: "张三",
    });
    expect(sms!.bodyPreview).not.toContain("imessagesecret");
    expect(byId.get(reviewOutcomeId)).toMatchObject({
      kind: "outcome_review",
      title: "Goal needs your review · 季度报告",
    });

    // The completed run anchored to the open widget now reports as waiting_approval
    const runTask = view!.today.find((row) => row.id === runId);
    expect(runTask?.status).toBe("waiting_approval");
    expect(runTask?.approvalId).toBe(widgetId);
    expect(view!.summary.headlineStatus).toBe("waiting_approval");
    expect(view!.summary.pendingApprovals).toBe(7);
    expect(view!.summary.waitingTasks).toBe(0);
  });

  test("deciding interactive cards, imessage-send, and review_pending outcomes enforces honest semantics", async () => {
    const base = fakePrisma() as any;
    const widgets: Record<string, Record<string, unknown>> = {
      [widgetId]: {
        type: "widget",
        widget: { prompt: "选一个", options: [{ label: "A", value: "a" }] },
      },
      [secretId]: {
        type: "secret-request",
        secretRequest: { label: "API Key" },
      },
      [formId]: {
        type: "user-form",
        form: { id: "f1", title: "表单" },
      },
      [handoffId]: {
        type: "computer-handoff",
        computerHandoffState: "requested",
        computerHandoff: { reason: "验证码" },
      },
      [imessageId]: {
        type: "imessage-send",
        imessage: { recipientLabel: "张三", text: "hi", runId },
      },
    };
    const wakes: Array<{ approvalId: string; kind: string }> = [];
    const imessageCalls: Array<{ id: string; action: string }> = [];
    const prisma = {
      ...base,
      bitwardenReadApproval: { findUnique: async () => null },
      computerNetworkPolicyApproval: { findUnique: async () => null },
      outcome: {
        findUnique: async ({ where }: { where: { id: string } }) =>
          where.id === reviewOutcomeId
            ? { id: reviewOutcomeId, ownerId: "local", botId, kind: "standard", status: "review_pending", currentRevision: { revision: 1, status: "approved" } }
            : null,
      },
      channelMessage: {
        findUnique: async ({ where }: { where: { id: string } }) =>
          widgets[where.id]
            ? {
                id: where.id,
                channelId,
                sender: "agent",
                senderBotId: botId,
                sourceRunId: runId,
                metadata: widgets[where.id],
                channel: { archivedAt: null },
              }
            : null,
      },
    };
    const panel = new ActivityPanelService(prisma as never, {
      respondToWidget: async () => ({ accepted: true }),
      dismissWidget: async (id) => {
        widgets[id] = { ...widgets[id], widgetDismissed: true };
        return { accepted: true };
      },
      approveOutcome: async () => ({}),
      mutateIMessageSend: async (id, input) => {
        imessageCalls.push({ id, action: input.action });
        widgets[id] = {
          ...widgets[id],
          cardState: input.action === "send" ? "sent" : "dismissed",
        };
      },
      wakeAfterRejection: async (input) => {
        wakes.push({ approvalId: input.approvalId, kind: input.kind });
      },
    });

    // user_question: cannot blind-approve, can dismiss (reject) + wake idempotently
    await expect(panel.decideApproval(widgetId, "approve", "local", now)).rejects.toMatchObject({
      status: 409,
      code: "approval_needs_chat_choice",
    });
    expect(await panel.decideApproval(widgetId, "reject", "local", now)).toEqual({
      id: widgetId,
      kind: "user_question",
      action: "reject",
      status: "dismissed",
      pending: false,
      idempotent: false,
    });
    expect(await panel.decideApproval(widgetId, "reject", "local", now)).toMatchObject({
      status: "dismissed",
      idempotent: true,
    });
    expect(wakes.some((w) => w.approvalId === widgetId && w.kind === "user_question")).toBe(true);

    // secret_request, user_form, computer_handoff refuse generic panel decisions
    for (const id of [secretId, formId, handoffId]) {
      await expect(panel.decideApproval(id, "approve", "local", now)).rejects.toMatchObject({
        status: 409,
        code: "approval_needs_chat_action",
      });
    }

    // outcome_review refuses generic panel decision
    await expect(panel.decideApproval(reviewOutcomeId, "approve", "local", now)).rejects.toMatchObject({
      status: 409,
      code: "approval_needs_review",
    });

    // imessage_send approves through mutateIMessageSend
    expect(await panel.decideApproval(imessageId, "approve", "local", now)).toEqual({
      id: imessageId,
      kind: "imessage_send",
      action: "approve",
      status: "sent",
      pending: false,
      idempotent: false,
    });
    expect(imessageCalls).toEqual([{ id: imessageId, action: "send" }]);
  });

  test("pendingChatApprovals surfaces non-outcome chat cards for /api/needs-me and drops cancelled runs", async () => {
    const cancelledRunId = "22222222-2222-4222-8222-222222222299";
    const cancelledWidgetId = "88888888-8888-4888-8888-888888888891";
    const base = fakePrisma() as any;
    const prisma = {
      ...base,
      run: {
        findMany: async () => [{ id: cancelledRunId }],
      },
      bitwardenReadApproval: { findMany: async () => [] },
      computerNetworkPolicyApproval: { findMany: async () => [] },
      outcome: {
        findMany: async () => [
          {
            id: reviewOutcomeId,
            botId,
            title: "季度报告",
            description: "desc",
            status: "review_pending",
            updatedAt: now,
            currentRevision: null,
          },
        ],
      },
      channelMessage: {
        findMany: async () => [
          {
            id: widgetId,
            channelId,
            senderBotId: botId,
            sourceRunId: runId,
            metadata: {
              type: "widget",
              widget: {
                prompt: "这份清单要现在删掉吗？",
                options: [{ label: "现在删", value: "del" }],
              },
            },
            createdAt: new Date("2026-12-15T07:30:00.000Z"),
          },
          {
            id: cancelledWidgetId,
            channelId,
            senderBotId: botId,
            sourceRunId: cancelledRunId,
            metadata: {
              type: "widget",
              widget: {
                prompt: "Cancelled question",
                options: [{ label: "A", value: "a" }],
              },
            },
            createdAt: new Date("2026-12-15T07:31:00.000Z"),
          },
        ],
      },
    };
    const panel = new ActivityPanelService(prisma as never);
    const items = await panel.pendingChatApprovals("local", now);
    expect(items.map((item) => item.id)).toEqual([widgetId]);
    expect(items[0]).toMatchObject({
      kind: "user_question",
      channelId,
      messageId: widgetId,
      taskId: runId,
    });
  });
});
