import { afterAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { Effect } from "effect";
import { createPrismaClient } from "@outcomego/db";
import { AgentDataStore, AgentMessaging } from "@outcomego/messaging";
import { ChannelService } from "../src/services/channel-service";
import { RunService } from "../src/services/run-service";
import { SnapshotService } from "../src/services/snapshot-service";
import { SubagentService } from "../src/services/subagent/service";

const db = process.env.OUTCOMEGO_TEST_DATABASE_URL
  ? createPrismaClient(process.env.OUTCOMEGO_TEST_DATABASE_URL)
  : null;
afterAll(() => db?.$disconnect());

async function fixture(options: { coordinated?: boolean } = {}) {
  const bots = await Promise.all(
    (options.coordinated ? ["Alpha", "Beta", "Gamma"] : ["Alpha", "Beta"]).map((name) =>
      db!.bot.create({
        data: {
          name,
          status: "active",
          defaultDirectory: "/tmp",
          notificationsEnabled: false,
          conversation: { create: {} },
        },
        include: { conversation: true },
      })
    )
  );
  const channel = await db!.channel.create({
    data: {
      kind: "group",
      name: "Round stop QA",
      ...(options.coordinated
        ? { groupMode: "coordinated" as const, coordinatorBotId: bots[0]!.id }
        : {}),
      members: { create: bots.map((bot, ordinal) => ({ botId: bot.id, ordinal })) },
    },
  });
  const agentData = new AgentDataStore(db!, {
    root: `/tmp/group-round-stop-${channel.id}`,
    workspaceRoot: "/tmp",
  });
  const messaging = new AgentMessaging(
    db!,
    { send: async () => null, sendDebounced: async () => null } as never,
    agentData
  );
  const computerCalls: string[] = [];
  let computerHandler: (path: string) => Promise<Response> = async () =>
    Response.json({ ok: true });
  const computerFetch = async (path: string) => {
    computerCalls.push(path);
    return computerHandler(path);
  };
  const channels = new ChannelService(db!, messaging, "/tmp", computerFetch as never);
  const subagents = new SubagentService(
    db!,
    messaging,
    new RunService(db!, computerFetch as never),
    "/tmp",
    computerFetch as never,
    agentData
  );
  const post = (content: string) =>
    Effect.runPromise(channels.sendGroupMessage(channel.id, { content, clientId: randomUUID() }));
  const cleanup = async () => {
    const deliveries = await db!.channelDelivery.findMany({
      where: { round: { channelId: channel.id } },
      select: { id: true },
    });
    await db!.idempotencyRecord.deleteMany({
      where: {
        OR: [
          { scope: `channel:${channel.id}:message` },
          { scope: `channel:${channel.id}:coordination` },
          ...deliveries.map((delivery) => ({
            scope: { startsWith: `group-outbox:${delivery.id}:` },
          })),
        ],
      },
    });
    await db!.channel.delete({ where: { id: channel.id } });
    await db!.bot.deleteMany({ where: { id: { in: bots.map((bot) => bot.id) } } });
  };
  return {
    bots,
    channel,
    messaging,
    channels,
    subagents,
    post,
    computerCalls,
    cleanup,
    setComputerHandler: (handler: (path: string) => Promise<Response>) => {
      computerHandler = handler;
    },
  };
}

test.skipIf(!db)("stopping the round chain fences every member and never relays", async () => {
  const f = await fixture();
  try {
    const accepted = await f.post("Discuss the plan");
    await f.messaging.advanceRound(accepted.round.id);
    const firstRun = await db!.run.findFirstOrThrow({
      where: { delivery: { roundId: accepted.round.id } },
    });
    expect(firstRun.status).toBe("queued");

    const stopped = await Effect.runPromise(f.subagents.stopChannelRound(f.channel.id));
    expect(stopped).toEqual({
      ok: true,
      stoppedRunIds: [firstRun.id],
      backgroundWorkPending: false,
    });

    const round = await db!.channelRound.findUniqueOrThrow({
      where: { id: accepted.round.id },
      include: { deliveries: true },
    });
    expect(round.status).toBe("completed");
    expect(round.deliveries.every((delivery) => delivery.status === "skipped")).toBe(true);
    const run = await db!.run.findUniqueOrThrow({ where: { id: firstRun.id } });
    expect(run.status).toBe("cancelled");
    expect((run.error as { code?: string }).code).toBe("cancelled_by_user");
    // The live turn's cancel was dispatched to the computer.
    expect(f.computerCalls.some((path) => path.includes(firstRun.id))).toBe(true);
    const event = await db!.event.findFirst({
      where: { topic: "channel.round.stopped", entityId: accepted.round.id },
    });
    expect(event).not.toBeNull();

    // No relay: advancing the stopped round dispatches nobody.
    await f.messaging.advanceRound(accepted.round.id);
    const runs = await db!.run.findMany({ where: { channelId: f.channel.id } });
    expect(runs.map((candidate) => candidate.id)).toEqual([firstRun.id]);
    const deliveries = await db!.channelDelivery.findMany({
      where: { round: { channelId: f.channel.id } },
    });
    expect(deliveries.some((delivery) => ["queued", "processing"].includes(delivery.status))).toBe(
      false
    );

    // Idempotent: a second stop finds nothing active.
    const again = await Effect.runPromise(f.subagents.stopChannelRound(f.channel.id));
    expect(again).toEqual({ ok: true, stoppedRunIds: [], backgroundWorkPending: false });

    // The stopped trace stays in the channel state for a cold-starting
    // client; the bootstrap carries no separate stopped list.
    const snapshots = new SnapshotService(db!, "/tmp", "http://127.0.0.1:1", () => true, 100);
    const bootstrap = await Effect.runPromise(snapshots.bootstrap());
    expect("stoppedRuns" in bootstrap).toBe(false);
    const state = await Effect.runPromise(snapshots.channelState(f.channel.id));
    const trace = state.runs.find((candidate) => candidate.id === firstRun.id);
    expect(trace?.status).toBe("cancelled");
    expect((trace?.error as { code?: string }).code).toBe("cancelled_by_user");
  } finally {
    await f.cleanup();
  }
});

test.skipIf(!db)("a round queued under a different root survives the stop", async () => {
  const f = await fixture();
  try {
    const accepted = await f.post("First topic");
    await f.messaging.advanceRound(accepted.round.id);
    // A later root queued behind the active chain (for example a routine).
    const queuedMessage = await db!.channelMessage.create({
      data: { channelId: f.channel.id, sender: "user", content: "Queued topic" },
    });
    const queuedRound = await db!.$transaction((tx) =>
      f.messaging.createGroupRound(tx, {
        channelId: f.channel.id,
        triggerMessageId: queuedMessage.id,
        initiatorBotId: null,
      })
    );

    const stopped = await Effect.runPromise(f.subagents.stopChannelRound(f.channel.id));
    expect(stopped.stoppedRunIds).toHaveLength(1);
    const surviving = await db!.channelRound.findUniqueOrThrow({
      where: { id: queuedRound.id },
      include: { deliveries: true },
    });
    expect(surviving.status).toBe("queued");
    expect(surviving.deliveries.every((delivery) => delivery.status === "pending")).toBe(true);

    // The queued round still advances normally afterwards.
    await f.messaging.advanceRound(queuedRound.id);
    const dispatched = await db!.channelDelivery.findMany({
      where: { roundId: queuedRound.id, status: "queued" },
    });
    expect(dispatched).toHaveLength(1);
  } finally {
    await f.cleanup();
  }
});

test.skipIf(!db)("stopping the round also stops subagents the member launched", async () => {
  const f = await fixture();
  const child = await db!.bot.create({
    data: {
      name: "Worker",
      status: "active",
      defaultDirectory: "/tmp",
      notificationsEnabled: false,
      conversation: { create: {} },
    },
    include: { conversation: true },
  });
  try {
    const accepted = await f.post("Delegate something");
    await f.messaging.advanceRound(accepted.round.id);
    const memberRun = await db!.run.findFirstOrThrow({
      where: { delivery: { roundId: accepted.round.id } },
    });
    await db!.run.update({ where: { id: memberRun.id }, data: { status: "running" } });
    const childRun = await db!.run.create({
      data: {
        botId: child.id,
        conversationId: child.conversation!.id,
        userMessageId: randomUUID(),
        channelId: f.channel.id,
        origin: "agent",
        status: "running",
      },
    });
    const subagent = await db!.subagent.create({
      data: {
        parentBotId: memberRun.botId,
        childBotId: child.id,
        parentRunId: memberRun.id,
        requestRunId: memberRun.id,
        parentChannelId: f.channel.id,
        currentRunId: childRun.id,
        launchCallId: randomUUID(),
        description: "Inspect",
        prompt: "Inspect the thing",
        subagentType: "executor",
        status: "running",
        outputPath: "/tmp/round-stop-result",
      },
    });

    const stopped = await Effect.runPromise(f.subagents.stopChannelRound(f.channel.id));
    expect(stopped.stoppedRunIds).toEqual([memberRun.id]);
    expect((await db!.subagent.findUniqueOrThrow({ where: { id: subagent.id } })).status).toBe(
      "stopped"
    );
    expect((await db!.run.findUniqueOrThrow({ where: { id: childRun.id } })).status).toBe(
      "cancelled"
    );
  } finally {
    await f.cleanup();
    await db!.bot.delete({ where: { id: child.id } }).catch(() => undefined);
  }
});

test.skipIf(!db)(
  "stopping with nothing active is an empty success, unknown groups 404",
  async () => {
    const f = await fixture();
    try {
      expect(await Effect.runPromise(f.subagents.stopChannelRound(f.channel.id))).toEqual({
        ok: true,
        stoppedRunIds: [],
        backgroundWorkPending: false,
      });
      await expect(Effect.runPromise(f.subagents.stopChannelRound(randomUUID()))).rejects.toThrow(
        "Active group not found"
      );
    } finally {
      await f.cleanup();
    }
  }
);

test.skipIf(!db)("a stale stop does not kill the running reply, a matching one does", async () => {
  const f = await fixture();
  try {
    const accepted = await f.post("Discuss the plan");
    await f.messaging.advanceRound(accepted.round.id);
    const firstRun = await db!.run.findFirstOrThrow({
      where: { delivery: { roundId: accepted.round.id } },
    });

    const stale = await Effect.runPromise(
      f.subagents.stopChannelRound(f.channel.id, [randomUUID()])
    );
    expect(stale).toEqual({
      ok: true,
      stoppedRunIds: [],
      backgroundWorkPending: false,
      stale: true,
    });
    expect((await db!.run.findUniqueOrThrow({ where: { id: firstRun.id } })).status).toBe("queued");
    expect(
      (await db!.channelRound.findUniqueOrThrow({ where: { id: accepted.round.id } })).status
    ).toBe("running");

    const stopped = await Effect.runPromise(
      f.subagents.stopChannelRound(f.channel.id, [firstRun.id])
    );
    expect(stopped.stoppedRunIds).toEqual([firstRun.id]);
  } finally {
    await f.cleanup();
  }
});

test.skipIf(!db)("concurrent root chains all stop, a purely queued root survives", async () => {
  const f = await fixture();
  try {
    const first = await f.post("First topic");
    await f.messaging.advanceRound(first.round.id);
    // A second root running concurrently (for example a routine reply).
    const secondMessage = await db!.channelMessage.create({
      data: { channelId: f.channel.id, sender: "user", content: "Second topic" },
    });
    const secondRound = await db!.$transaction((tx) =>
      f.messaging.createGroupRound(tx, {
        channelId: f.channel.id,
        triggerMessageId: secondMessage.id,
        initiatorBotId: null,
      })
    );
    await f.messaging.advanceRound(secondRound.id);
    const queuedMessage = await db!.channelMessage.create({
      data: { channelId: f.channel.id, sender: "user", content: "Queued topic" },
    });
    const queuedRound = await db!.$transaction((tx) =>
      f.messaging.createGroupRound(tx, {
        channelId: f.channel.id,
        triggerMessageId: queuedMessage.id,
        initiatorBotId: null,
      })
    );

    const stopped = await Effect.runPromise(f.subagents.stopChannelRound(f.channel.id));
    expect(stopped.stoppedRunIds).toHaveLength(2);
    for (const roundId of [first.round.id, secondRound.id])
      expect((await db!.channelRound.findUniqueOrThrow({ where: { id: roundId } })).status).toBe(
        "completed"
      );
    expect(
      (await db!.channelRound.findUniqueOrThrow({ where: { id: queuedRound.id } })).status
    ).toBe("queued");
  } finally {
    await f.cleanup();
  }
});

test.skipIf(!db)("a failed turn cancel answers 503 and a repeat stop finishes it", async () => {
  const f = await fixture();
  try {
    const accepted = await f.post("Discuss the plan");
    await f.messaging.advanceRound(accepted.round.id);
    const firstRun = await db!.run.findFirstOrThrow({
      where: { delivery: { roundId: accepted.round.id } },
    });
    await db!.run.update({ where: { id: firstRun.id }, data: { status: "running" } });

    let reachable = false;
    f.setComputerHandler(async (path) => {
      if (!reachable && path.includes(firstRun.id)) throw new Error("computer unreachable");
      return Response.json({ ok: true });
    });
    const exit = await Effect.runPromiseExit(
      f.subagents.stopChannelRound(f.channel.id, [firstRun.id])
    );
    expect(exit._tag).toBe("Failure");
    // The fence landed; only the computer cancel is outstanding.
    expect((await db!.run.findUniqueOrThrow({ where: { id: firstRun.id } })).status).toBe(
      "cancelled"
    );

    reachable = true;
    const retried = await Effect.runPromise(
      f.subagents.stopChannelRound(f.channel.id, [firstRun.id])
    );
    expect(retried).toEqual({ ok: true, stoppedRunIds: [], backgroundWorkPending: false });
    expect(
      f.computerCalls.filter((path) => path.includes(`/turns/${firstRun.id}/cancel`))
    ).toHaveLength(2);
  } finally {
    await f.cleanup();
  }
});

test.skipIf(!db)("a running routine chain is not stopped and its runs are marked routine", async () => {
  const f = await fixture();
  try {
    const accepted = await f.post("Routine topic");
    await f.messaging.advanceRound(accepted.round.id);
    const memberRun = await db!.run.findFirstOrThrow({
      where: { delivery: { roundId: accepted.round.id } },
    });
    await db!.run.update({ where: { id: memberRun.id }, data: { status: "running" } });
    const routine = await db!.routine.create({
      data: {
        channelId: f.channel.id,
        slug: `round-stop-${randomUUID()}`,
        name: "Round stop routine",
        prompt: "Discuss",
        scheduleText: "daily",
        scheduleKind: "cron",
        cronExpression: "0 9 * * *",
        timezone: "UTC",
      },
    });
    const revision = await db!.routineRevision.create({
      data: {
        routineId: routine.id,
        revision: 1,
        name: routine.name,
        prompt: routine.prompt,
        scheduleText: routine.scheduleText,
        scheduleKind: routine.scheduleKind,
        cronExpression: routine.cronExpression,
        timezoneMode: routine.timezoneMode,
        timezone: routine.timezone,
        enabled: true,
        source: "test",
      },
    });
    await db!.routineExecution.create({
      data: {
        routineId: routine.id,
        routineRevisionId: revision.id,
        channelMessageId: accepted.round.rootMessageId,
        kind: "scheduled",
        status: "running",
        dedupeKey: `round-stop-${randomUUID()}`,
        scheduledFor: new Date(),
      },
    });

    // Clients can tell the scheduled chain from a reply being watched.
    const snapshots = new SnapshotService(db!, "/tmp", "http://127.0.0.1:1", () => true, 100);
    const bootstrap = await Effect.runPromise(snapshots.bootstrap());
    expect(bootstrap.activeRuns.find((run) => run.id === memberRun.id)?.routine).toBe(true);

    const stopped = await Effect.runPromise(
      f.subagents.stopChannelRound(f.channel.id, [memberRun.id])
    );
    expect(stopped).toEqual({
      ok: true,
      stoppedRunIds: [],
      backgroundWorkPending: false,
      stale: true,
    });
    expect((await db!.run.findUniqueOrThrow({ where: { id: memberRun.id } })).status).toBe(
      "running"
    );
    expect(
      (await db!.channelRound.findUniqueOrThrow({ where: { id: accepted.round.id } })).status
    ).toBe("running");
    expect(f.computerCalls.some((path) => path.includes(memberRun.id))).toBe(false);
  } finally {
    await f.cleanup();
  }
});

test.skipIf(!db)(
  "stopping a coordinated delegation terminates subtasks and parent, wakes no summary, frees relay",
  async () => {
    const f = await fixture({ coordinated: true });
    try {
      const [chief, beta, gamma] = f.bots as [
        (typeof f.bots)[0],
        (typeof f.bots)[0],
        (typeof f.bots)[0],
      ];
      const delegate = () =>
        f.messaging.groupCoordination.delegate(f.channel.id, chief.id, {
          title: "Launch plan",
          assignments: [
            { botId: beta.id, title: "Research the market" },
            { botId: gamma.id, title: "Build the prototype" },
          ],
        });
      const delegated = await delegate();
      const memberRuns = await db!.run.findMany({
        where: { delivery: { roundId: { in: delegated.roundIds } } },
      });
      expect(memberRuns).toHaveLength(2);

      const stopped = await Effect.runPromise(
        f.subagents.stopChannelRound(
          f.channel.id,
          memberRuns.map((run) => run.id)
        )
      );
      expect([...stopped.stoppedRunIds].sort()).toEqual(memberRuns.map((run) => run.id).sort());

      // The whole delegation is terminal: nothing stays in_progress on the
      // board, and the parent's fence is claimed so no summary follows.
      const tasks = await db!.groupTask.findMany({
        where: { channelId: f.channel.id },
        orderBy: { number: "asc" },
      });
      expect(tasks).toHaveLength(3);
      for (const task of tasks) {
        expect(task.status).toBe("cancelled");
        expect(task.note).toContain("用户停止");
        expect(task.completedAt).not.toBeNull();
      }
      expect(tasks[0]!.summaryWokenAt).not.toBeNull();
      const summaries = await db!.channelMessage.findMany({
        where: {
          channelId: f.channel.id,
          metadata: { path: ["kind"], equals: "group-delegation-summary" },
        },
      });
      expect(summaries).toHaveLength(0);

      // Advancing the fenced rounds starts nobody.
      for (const roundId of delegated.roundIds) await f.messaging.advanceRound(roundId);
      expect(await db!.run.count({ where: { channelId: f.channel.id } })).toBe(2);

      // The same delegation title is free again (no duplicate refusal), and
      // after stopping that one too the group can switch back to relay.
      const again = await delegate();
      expect(again.created).toBe(true);
      const againRuns = await db!.run.findMany({
        where: { delivery: { roundId: { in: again.roundIds } } },
      });
      await Effect.runPromise(
        f.subagents.stopChannelRound(
          f.channel.id,
          againRuns.map((run) => run.id)
        )
      );
      const switched = await Effect.runPromise(
        f.channels.updateGroupCoordination(f.channel.id, {
          groupMode: "relay",
          clientId: randomUUID(),
        })
      );
      expect(switched.groupMode).toBe("relay");
    } finally {
      await f.cleanup();
    }
  }
);

test.skipIf(!db)(
  "queued delegation and summary rounds fence with the stop and never start; queued user root survives",
  async () => {
    const f = await fixture({ coordinated: true });
    try {
      const [chief, beta] = f.bots as [(typeof f.bots)[0], (typeof f.bots)[0]];
      // The coordinator's running turn is what the user stops.
      const accepted = await f.post("Coordinate the launch");
      await f.messaging.advanceRound(accepted.round.id);
      const chiefRun = await db!.run.findFirstOrThrow({
        where: { delivery: { roundId: accepted.round.id } },
      });

      const task = (data: Record<string, unknown>) =>
        db!.groupTask.create({
          data: {
            channelId: f.channel.id,
            titleKey: String(data.title).toLowerCase(),
            status: "in_progress",
            creatorBotId: chief.id,
            ...data,
          } as never,
        });
      const parent = await task({ number: 1, title: "Launch", assigneeBotId: chief.id });
      const subtask = await task({
        number: 2,
        title: "Research",
        parentId: parent.id,
        assigneeBotId: beta.id,
      });
      const summaryParent = await task({
        number: 3,
        title: "Pricing",
        assigneeBotId: chief.id,
        summaryWokenAt: new Date(),
      });
      const summarySubtask = await task({
        number: 4,
        title: "Survey",
        parentId: summaryParent.id,
        assigneeBotId: beta.id,
        status: "blocked",
        note: "no access",
      });
      const queuedRound = async (metadata: Record<string, string>, botId: string) => {
        const message = await db!.channelMessage.create({
          data: {
            channelId: f.channel.id,
            sender: "system",
            clientId: randomUUID(),
            content: "queued coordinated work",
            metadata: { type: "text", ...metadata },
          },
        });
        return db!.channelRound.create({
          data: {
            channelId: f.channel.id,
            triggerMessageId: message.id,
            rootMessageId: message.id,
            status: "queued",
            deliveries: { create: [{ botId, ordinal: 0 }] },
          },
          include: { deliveries: true },
        });
      };
      const delegationRound = await queuedRound(
        { kind: "group-delegation", taskId: subtask.id, batchId: parent.id },
        beta.id
      );
      const summaryRound = await queuedRound(
        { kind: "group-delegation-summary", taskId: summaryParent.id, batchId: summaryParent.id },
        chief.id
      );
      // A queued user message keeps waiting its turn, as in a relay group.
      const queuedMessage = await db!.channelMessage.create({
        data: { channelId: f.channel.id, sender: "user", content: "Queued topic" },
      });
      const queuedUserRound = await db!.$transaction((tx) =>
        f.messaging.createGroupRound(tx, {
          channelId: f.channel.id,
          triggerMessageId: queuedMessage.id,
          initiatorBotId: null,
        })
      );

      const stopped = await Effect.runPromise(
        f.subagents.stopChannelRound(f.channel.id, [chiefRun.id])
      );
      expect(stopped.stoppedRunIds).toEqual([chiefRun.id]);

      for (const round of [delegationRound, summaryRound]) {
        const fenced = await db!.channelRound.findUniqueOrThrow({
          where: { id: round.id },
          include: { deliveries: true },
        });
        expect(fenced.status).toBe("completed");
        expect(fenced.deliveries.every((delivery) => delivery.status === "skipped")).toBe(true);
        // Advancing a fenced queued round starts nobody.
        await f.messaging.advanceRound(round.id);
        expect(await db!.run.count({ where: { delivery: { roundId: round.id } } })).toBe(0);
      }
      const tasks = await db!.groupTask.findMany({ where: { channelId: f.channel.id } });
      expect(tasks).toHaveLength(4);
      for (const row of tasks) {
        expect(row.status).toBe("cancelled");
        expect(row.note).toContain("用户停止");
      }
      expect(tasks.find((row) => row.id === parent.id)!.summaryWokenAt).not.toBeNull();

      const surviving = await db!.channelRound.findUniqueOrThrow({
        where: { id: queuedUserRound.id },
        include: { deliveries: true },
      });
      expect(surviving.status).toBe("queued");
      expect(surviving.deliveries.every((delivery) => delivery.status === "pending")).toBe(true);
      await f.messaging.advanceRound(queuedUserRound.id);
      expect(
        await db!.channelDelivery.count({
          where: { roundId: queuedUserRound.id, status: "queued" },
        })
      ).toBe(1);
    } finally {
      await f.cleanup();
    }
  }
);
