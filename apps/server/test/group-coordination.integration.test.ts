import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import { createPrismaClient } from "@outcomego/db";
import { AgentDataStore, AgentMessaging } from "@outcomego/messaging";
import { ChannelService } from "../src/services/channel-service";

// specs/021 coordinated groups: real-database run of the coordinated-group loop —
// delegate in parallel, report, fence summary, re-delegate blocked work and
// reassign the coordinator. Needs a disposable database with the current
// schema (bash scripts/test-db.sh apps/server/test/group-coordination.integration.test.ts).
// No model runs here: rounds advance to queued runs/deliveries only, which is
// exactly the boundary this suite asserts.
const databaseUrl = process.env.OUTCOMEGO_TEST_DATABASE_URL ?? process.env.OPENTEAM_TEST_DATABASE_URL;
const suite = databaseUrl ? describe : describe.skip;
const db = databaseUrl ? createPrismaClient(databaseUrl) : (undefined as never);

const channels: string[] = [];
const bots: string[] = [];
afterAll(async () => {
  if (!databaseUrl) return;
  await db.channel.deleteMany({ where: { id: { in: channels } } });
  await db.bot.deleteMany({ where: { id: { in: bots } } });
  await db.$disconnect();
});

async function fixture() {
  const stamp = randomUUID().slice(0, 8);
  const makeBot = async (name: string) => {
    const bot = await db.bot.create({
      data: {
        name: `${name} ${stamp}`,
        status: "active",
        defaultDirectory: "/tmp",
        notificationsEnabled: false,
        conversation: { create: {} },
      },
    });
    bots.push(bot.id);
    return bot;
  };
  const chief = await makeBot("Chief");
  const alpha = await makeBot("Alpha");
  const beta = await makeBot("Beta");
  const group = await db.channel.create({
    data: {
      kind: "group",
      name: `Coordinated ${stamp}`,
      groupMode: "coordinated",
      coordinatorBotId: chief.id,
      members: {
        create: [chief, alpha, beta].map((bot, ordinal) => ({ botId: bot.id, ordinal })),
      },
    },
  });
  channels.push(group.id);
  const messaging = new AgentMessaging(
    db,
    { send: async () => null, sendDebounced: async () => null } as never,
    new AgentDataStore(db, {
      root: `/tmp/group-coordination-${group.id}`,
      workspaceRoot: "/tmp",
    })
  );
  const service = new ChannelService(db, messaging, "/tmp", async () => new Response(null));
  return { chief, alpha, beta, group, messaging, service };
}

const summaryMessages = (channelId: string) =>
  db.channelMessage.findMany({
    where: {
      channelId,
      metadata: { path: ["kind"], equals: "group-delegation-summary" },
    },
    orderBy: { sequence: "asc" },
    include: { triggeredRound: { include: { deliveries: true } } },
  });

suite("coordinated group (specs/021)", () => {
  test("delegate in parallel, report, fence wakes the coordinator exactly once", async () => {
    const { chief, alpha, beta, group, messaging } = await fixture();
    const coordination = messaging.groupCoordination;

    const delegation = await coordination.delegate(group.id, chief.id, {
      title: "Ship the report",
      assignments: [
        { botId: alpha.id, title: "Gather numbers" },
        { botId: beta.id, title: "Draft summary" },
      ],
      clientRequestId: `delegate-${group.id}`,
    });
    expect(delegation.created).toBe(true);
    expect(delegation.subtasks).toHaveLength(2);
    expect(delegation.roundIds).toHaveLength(2);

    // Parallel: one round per member, each advanced to a queued run for that
    // member only; neither waits on the other.
    const rounds = await db.channelRound.findMany({
      where: { id: { in: delegation.roundIds } },
      include: { deliveries: { include: { run: true } } },
    });
    expect(rounds).toHaveLength(2);
    const deliveredTo = rounds.map((round) => {
      expect(round.deliveries).toHaveLength(1);
      return round.deliveries[0]!.botId;
    });
    expect(deliveredTo.sort()).toEqual([alpha.id, beta.id].sort());

    // Idempotent replay of the same delegation creates nothing new.
    const replay = await coordination.delegate(group.id, chief.id, {
      title: "Ship the report",
      assignments: [
        { botId: alpha.id, title: "Gather numbers" },
        { botId: beta.id, title: "Draft summary" },
      ],
      clientRequestId: `delegate-${group.id}`,
    });
    expect(replay.created).toBe(false);
    expect(replay.parent.id).toBe(delegation.parent.id);

    const [alphaTask, betaTask] = delegation.subtasks;
    const first = await coordination.report(group.id, alpha.id, {
      task: alphaTask!.number,
      status: "done",
      evidence: "numbers in the shared sheet",
    });
    expect(first.summaryWoken).toBe(false);
    expect(await summaryMessages(group.id)).toHaveLength(0);

    const second = await coordination.report(group.id, beta.id, {
      task: betaTask!.number,
      status: "blocked",
      note: "waiting on the numbers",
    });
    expect(second.summaryWoken).toBe(true);

    const summaries = await summaryMessages(group.id);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.content).toContain("[done]");
    expect(summaries[0]!.content).toContain("[blocked]");
    expect(summaries[0]!.triggeredRound?.deliveries.map((d) => d.botId)).toEqual([chief.id]);
    const parent = await db.groupTask.findUniqueOrThrow({ where: { id: delegation.parent.id } });
    expect(parent.summaryWokenAt).not.toBeNull();

    // A late re-report settles the subtask but never re-fires the fence.
    const late = await coordination.report(group.id, beta.id, {
      task: betaTask!.number,
      status: "done",
      evidence: "draft finished after all",
    });
    expect(late.summaryWoken).toBe(false);
    expect(await summaryMessages(group.id)).toHaveLength(1);
  });

  test("coordinator re-delegates blocked work to another member and reassigns the coordinator", async () => {
    const { chief, alpha, beta, group, messaging, service } = await fixture();
    const coordination = messaging.groupCoordination;

    const delegation = await coordination.delegate(group.id, chief.id, {
      title: "Fix the flaky test",
      assignments: [{ botId: beta.id, title: "Reproduce it" }],
    });
    const blocked = await coordination.report(group.id, beta.id, {
      task: delegation.subtasks[0]!.number,
      status: "blocked",
      note: "cannot reproduce locally",
    });
    expect(blocked.summaryWoken).toBe(true);

    // Re-delegation: the coordinator hands the blocked work to alpha as a fresh
    // delegation; alpha's report settles its own fence.
    const redelegated = await coordination.delegate(group.id, chief.id, {
      title: "Fix the flaky test (reassigned)",
      assignments: [{ botId: alpha.id, title: "Reproduce it on CI" }],
    });
    expect(redelegated.subtasks[0]!.assignee?.id).toBe(alpha.id);
    const done = await coordination.report(group.id, alpha.id, {
      task: redelegated.subtasks[0]!.number,
      status: "done",
      evidence: "reproduced and fixed on CI",
    });
    expect(done.summaryWoken).toBe(true);
    expect(await summaryMessages(group.id)).toHaveLength(2);

    // Coordinator reassignment: handing the coordinator role to beta persists, and the new
    // coordinator can delegate while the old one no longer can.
    const updated = await Effect.runPromise(
      service.updateGroupCoordination(group.id, {
        coordinatorBotId: beta.id,
        clientId: `reassign-${group.id}`,
      })
    );
    expect(updated.coordinatorBotId).toBe(beta.id);
    await expect(
      coordination.delegate(group.id, chief.id, {
        title: "Old coordinator should be refused",
        assignments: [{ botId: alpha.id, title: "Nope" }],
      })
    ).rejects.toThrow();
    const byNewChief = await coordination.delegate(group.id, beta.id, {
      title: "New coordinator delegates",
      assignments: [{ botId: alpha.id, title: "Follow up" }],
    });
    expect(byNewChief.created).toBe(true);
  });

  test("a group created without coordination fields stays a relay group (old data defaults)", async () => {
    const { alpha, beta } = await fixture();
    const legacy = await db.channel.create({
      data: {
        kind: "group",
        name: `Legacy ${randomUUID().slice(0, 8)}`,
        members: {
          create: [alpha, beta].map((bot, ordinal) => ({ botId: bot.id, ordinal })),
        },
      },
    });
    channels.push(legacy.id);
    expect(legacy.groupMode).toBe("relay");
    expect(legacy.coordinatorBotId).toBeNull();
    expect(legacy.wakePolicy).toBe("chief_first");
    expect(legacy.coordinationMemory).toBe("");
  });
});
