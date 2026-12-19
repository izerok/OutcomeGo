import { expect, test } from "bun:test";
import { Cause, Effect } from "effect";
import { RunService } from "../src/services/run-service";
import { SubagentService } from "../src/services/subagent/service";

type Row = Record<string, any>;

const matches = (row: Row, where: Row): boolean =>
  Object.entries(where ?? {}).every(([key, value]: [string, any]) => {
    if (key === "OR") return value.some((condition: Row) => matches(row, condition));
    if (key === "AND") return value.every((condition: Row) => matches(row, condition));
    if (value && typeof value === "object" && "path" in value) {
      const actual = value.path.reduce((node: any, part: string) => node?.[part], row[key]);
      return actual === value.equals;
    }
    if (value && typeof value === "object" && !(value instanceof Date)) {
      if ("in" in value) return value.in.includes(row[key]);
      if ("notIn" in value) return !value.notIn.includes(row[key]);
      if ("not" in value) return (row[key] ?? null) !== value.not;
      if ("startsWith" in value) return String(row[key] ?? "").startsWith(value.startsWith);
      if ("gte" in value) return row[key] >= value.gte;
      if ("lte" in value) return row[key] != null && row[key] <= value.lte;
      // A nested relation filter such as requestRun: { requestStoppedAt: ... }.
      return row[key] != null && typeof row[key] === "object" && matches(row[key], value);
    }
    return (row[key] ?? null) === value;
  });

function fixture(
  computerFetch?: (path: string) => Promise<Response>,
  options: { clientPool?: unknown } = {}
) {
  const channel: Row = { id: "chan", kind: "group", archivedAt: null };
  const rounds: Row[] = [];
  const deliveries: Row[] = [];
  const runs: Record<string, Row> = {};
  const subagents: Row[] = [];
  const routineRoots = new Set<string>();
  const tasks: Row[] = [];
  const events: Row[] = [];
  const inbox: Record<string, Row> = {};
  const items: Record<string, Row[]> = {};
  let sequence = 0;
  let roundCount = 0;

  const addRun = (id: string, botId: string, status: string, extra: Row = {}) => {
    runs[id] = {
      id,
      botId,
      status,
      channelId: "chan",
      origin: "group",
      error: null,
      completedAt: null,
      requestStoppedAt: null,
      requestProgress: null,
      backgroundWorkPending: false,
      outcomeWorkItemId: null,
      createdAt: new Date(),
      ...extra,
    };
    inbox[id] = { runId: id, status: status === "queued" ? "pending" : "processing" };
    return runs[id];
  };

  const addRound = (
    rootMessageId: string,
    status: string,
    members: Array<{
      runId: string;
      botId: string;
      runStatus: string;
      deliveryStatus: string;
      backgroundWorkPending?: boolean;
      targetComputerId?: string;
    }>,
    triggerMetadata: Row = {}
  ) => {
    roundCount += 1;
    const round: Row = {
      id: `round-${roundCount}`,
      channelId: "chan",
      rootMessageId,
      status,
      triggerMetadata,
      createdAt: new Date(roundCount * 1000),
    };
    rounds.push(round);
    for (const member of members) {
      addRun(member.runId, member.botId, member.runStatus, {
        deliveryId: `delivery-${member.runId}`,
        targetComputerId: member.targetComputerId ?? null,
        backgroundWorkPending: member.backgroundWorkPending ?? false,
        completedAt: ["completed", "failed"].includes(member.runStatus) ? new Date() : null,
      });
      deliveries.push({
        id: `delivery-${member.runId}`,
        roundId: round.id,
        botId: member.botId,
        status: member.deliveryStatus,
        runId: member.runId,
      });
    }
    return round;
  };

  const addSubagent = (parentRunId: string, parentBotId: string, childRunId: string) => {
    const childBotId = `${childRunId}-bot`;
    addRun(childRunId, childBotId, "running", { origin: "agent" });
    const subagent: Row = {
      id: `sub-${childRunId}`,
      parentBotId,
      childBotId,
      parentRunId,
      requestRunId: parentRunId,
      currentRunId: childRunId,
      status: "running",
      subagentType: "executor",
      prompt: "Inspect",
      progressRevision: 0,
      createdAt: new Date(),
    };
    subagents.push(subagent);
    return subagent;
  };

  const seedStoppedEvent = (runIds: string[], ageMs = 0) => {
    sequence += 1;
    events.push({
      sequence,
      topic: "channel.round.stopped",
      entityId: `seeded-round-${sequence}`,
      payload: {
        channelId: "chan",
        roundId: `seeded-round-${sequence}`,
        rootMessageId: `seeded-root-${sequence}`,
        stoppedRunIds: runIds,
        memberRunIds: runIds,
      },
      createdAt: new Date(Date.now() - ageMs),
    });
  };

  const addTask = (row: Row) => {
    const task: Row = {
      channelId: "chan",
      parentId: null,
      status: "in_progress",
      note: null,
      summaryWokenAt: null,
      revision: 1,
      completedAt: null,
      ...row,
    };
    tasks.push(task);
    return task;
  };

  const expandRound = (round: Row) => ({
    ...round,
    triggerMessage: { metadata: round.triggerMetadata ?? {} },
    deliveries: deliveries
      .filter((delivery) => delivery.roundId === round.id)
      .map((delivery) => ({
        ...delivery,
        run: delivery.runId ? { id: delivery.runId, status: runs[delivery.runId]?.status } : null,
      })),
  });

  const db: any = {
    $executeRaw: async () => 1,
    channel: {
      findUnique: async ({ where }: any) => (where.id === "chan" ? { ...channel } : null),
      findFirst: async () => ({ ...channel }),
      update: async () => ({ ...channel }),
    },
    channelRound: {
      findMany: async ({ where }: any) =>
        rounds.filter((round) => matches(round, where)).map(expandRound),
      update: async ({ where, data }: any) => {
        const round = rounds.find((candidate) => candidate.id === where.id)!;
        Object.assign(round, data);
        return round;
      },
    },
    channelDelivery: {
      count: async ({ where }: any) =>
        deliveries.filter((candidate) => matches(candidate, where)).length,
      findUnique: async ({ where }: any) => {
        const delivery = deliveries.find((candidate) => candidate.id === where.id);
        if (!delivery) return null;
        return {
          ...delivery,
          run: delivery.runId ? { ...runs[delivery.runId] } : null,
          round: rounds.find((round) => round.id === delivery.roundId),
        };
      },
      update: async ({ where, data }: any) => {
        const delivery = deliveries.find((candidate) => candidate.id === where.id)!;
        Object.assign(delivery, data);
        return delivery;
      },
    },
    channelMessage: {
      count: async () => 0,
      findMany: async ({ where }: any) =>
        [...routineRoots]
          .filter((id) => where.id.in.includes(id))
          .map((id) => ({ id, routineExecution: { id: `execution-${id}` } })),
    },
    groupTask: {
      findMany: async ({ where }: any) =>
        tasks.filter((task) => matches(task, where)).map((task) => ({ ...task })),
      update: async ({ where, data }: any) => {
        const task = tasks.find((candidate) => candidate.id === where.id)!;
        for (const [key, value] of Object.entries(data))
          task[key] =
            value && typeof value === "object" && "increment" in (value as Row)
              ? task[key] + (value as Row).increment
              : value;
        return { ...task };
      },
    },
    idempotencyRecord: { findMany: async () => [] },
    automationResult: { findUnique: async () => null, findMany: async () => [] },
    run: {
      findUnique: async ({ where }: any) =>
        runs[where.id]
          ? {
              ...runs[where.id],
              inboxEvents: inbox[where.id]
                ? [{ payload: {}, type: "group.message", status: inbox[where.id]!.status }]
                : [],
            }
          : null,
      findMany: async ({ where }: any) =>
        Object.values(runs)
          .filter((row) => matches({ ...row, requestRun: runs[row.id] }, where))
          .map((row) => ({ ...row, inboxEvents: [] })),
      update: async ({ where, data }: any) => Object.assign(runs[where.id]!, data),
      updateMany: async ({ where, data }: any) => {
        const rows = Object.values(runs).filter((row) => matches(row, where));
        for (const row of rows) Object.assign(row, data);
        return { count: rows.length };
      },
      count: async ({ where }: any) =>
        Object.values(runs).filter((row) => matches(row, where)).length,
    },
    runItem: { findMany: async ({ where }: any) => items[where.runId] ?? [] },
    inboxEvent: {
      findMany: async () => [],
      updateMany: async ({ where, data }: any) => {
        const row = inbox[where.runId];
        if (!row || !matches(row, where)) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    },
    subagent: {
      findFirst: async ({ where }: any) => subagents.find((row) => matches(row, where)) ?? null,
      findMany: async ({ where }: any) => subagents.filter((row) => matches(row, where)),
      findUnique: async ({ where }: any) => subagents.find((row) => row.id === where.id) ?? null,
      updateMany: async ({ where, data }: any) => {
        const rows = subagents.filter((row) => matches(row, where));
        for (const row of rows) Object.assign(row, data);
        return { count: rows.length };
      },
      count: async ({ where }: any) => subagents.filter((row) => matches(row, where)).length,
    },
    subagentAttempt: { updateMany: async () => ({ count: 1 }) },
    event: {
      create: async ({ data }: any) => {
        sequence += 1;
        const event = { sequence, createdAt: new Date(), ...data };
        events.push(event);
        return event;
      },
      findMany: async ({ where, take }: any) =>
        events
          .filter((event) => matches(event, where))
          .sort((left, right) => right.sequence - left.sequence)
          .slice(0, take ?? events.length),
    },
  };
  db.$transaction = async (fn: any) => fn(db);

  const calls: string[] = [];
  const fetchImpl = computerFetch ?? (async () => Response.json({ ok: true }));
  const recordingFetch = async (path: string) => {
    calls.push(path);
    return fetchImpl(path);
  };
  const completedDeliveries: Array<{ deliveryId: string; status: string; runId?: string }> = [];
  const messaging = {
    // Mirrors AgentMessaging.completeDelivery's observable contract: the
    // delivery settles (once) and the round advances past it.
    completeDelivery: async (deliveryId: string, status: string, _error?: unknown, runId?: string) => {
      completedDeliveries.push({ deliveryId, status, runId });
      const delivery = deliveries.find((candidate) => candidate.id === deliveryId);
      if (delivery && !["completed", "failed", "skipped"].includes(delivery.status)) {
        delivery.status = status;
        delivery.completedAt = new Date();
      }
    },
  };
  const service = new SubagentService(
    db,
    messaging as never,
    new RunService(db, recordingFetch as never, options.clientPool as never),
    "/workspace",
    recordingFetch as never,
    {} as never
  );
  const turnCancels = () =>
    calls.filter((path) => path.includes("/cancel")).map((path) => path.split("/")[3]);
  return {
    service,
    rounds,
    deliveries,
    runs,
    subagents,
    events,
    calls,
    turnCancels,
    addRun,
    addRound,
    markRoutineRoot: (rootMessageId: string) => routineRoots.add(rootMessageId),
    addSubagent,
    addTask,
    tasks,
    seedStoppedEvent,
    completedDeliveries,
    inbox,
  };
}

const stop = (f: ReturnType<typeof fixture>, expectedRunIds?: string[]) =>
  Effect.runPromise(f.service.stopChannelRound("chan", expectedRunIds));

test("a turn cancel transport failure fails the stop with a retryable 503 and a repeat stop re-sends it", async () => {
  let reachable = false;
  const f = fixture(async (path) => {
    if (!reachable && path.includes("/turns/run-a/cancel")) throw new Error("computer unreachable");
    return Response.json({ ok: true });
  });
  f.addRound("root-a", "running", [
    { runId: "run-a", botId: "bot-a", runStatus: "running", deliveryStatus: "processing" },
  ]);

  const exit = await Effect.runPromiseExit(f.service.stopChannelRound("chan", ["run-a"]));
  expect(exit._tag).toBe("Failure");
  if (exit._tag === "Failure")
    expect(Cause.squash(exit.cause)).toMatchObject({
      status: 503,
      code: "round_stop_incomplete",
    });
  // The durable fence landed even though the cancel did not.
  expect(f.runs["run-a"]!.status).toBe("cancelled");
  expect(f.rounds[0]!.status).toBe("completed");

  reachable = true;
  const retried = await stop(f, ["run-a"]);
  expect(retried).toEqual({ ok: true, stoppedRunIds: [], backgroundWorkPending: false });
  // The cancel was sent again on the retry, not just the subagent stop.
  expect(f.turnCancels()).toEqual(["run-a", "run-a"]);
});

test("a turn cancel the computer refuses is incomplete, but a turn already gone there is stopped", async () => {
  const refused = fixture(async () => new Response("boom", { status: 500 }));
  refused.addRound("root-a", "running", [
    { runId: "run-a", botId: "bot-a", runStatus: "running", deliveryStatus: "processing" },
  ]);
  const refusedExit = await Effect.runPromiseExit(refused.service.stopChannelRound("chan"));
  expect(refusedExit._tag).toBe("Failure");
  if (refusedExit._tag === "Failure")
    expect(Cause.squash(refusedExit.cause)).toMatchObject({
      status: 503,
      code: "round_stop_incomplete",
    });

  const gone = fixture(async () => new Response("Run is not actively executing", { status: 400 }));
  gone.addRound("root-a", "running", [
    { runId: "run-a", botId: "bot-a", runStatus: "running", deliveryStatus: "processing" },
  ]);
  expect(await stop(gone)).toEqual({
    ok: true,
    stoppedRunIds: ["run-a"],
    backgroundWorkPending: false,
  });

  const undispatched = fixture(async () =>
    Response.json({ ok: false, error: "run_not_dispatched" }, { status: 409 })
  );
  undispatched.addRound("root-a", "running", [
    { runId: "run-a", botId: "bot-a", runStatus: "queued", deliveryStatus: "queued" },
  ]);
  expect((await stop(undispatched)).stoppedRunIds).toEqual(["run-a"]);
});

test("a stale stop whose expected runs are gone does not kill the newer reply", async () => {
  const f = fixture();
  f.addRun("run-old", "bot-old", "cancelled", {
    error: { code: "cancelled_by_user" },
    completedAt: new Date(),
  });
  f.seedStoppedEvent(["run-old"]);
  f.addRound("root-new", "running", [
    { runId: "run-new", botId: "bot-new", runStatus: "running", deliveryStatus: "processing" },
  ]);

  const result = await stop(f, ["run-old"]);
  expect(result).toEqual({
    ok: true,
    stoppedRunIds: [],
    backgroundWorkPending: false,
    stale: true,
  });
  expect(f.runs["run-new"]!.status).toBe("running");
  expect(f.rounds[0]!.status).toBe("running");
  // Only the earlier round's cancel was finished; the new turn was untouched.
  expect(f.turnCancels()).toEqual(["run-old"]);
});

test("concurrent root chains all stop while a purely queued root is preserved", async () => {
  const f = fixture();
  f.addRound("root-1", "running", [
    { runId: "run-1", botId: "bot-1", runStatus: "running", deliveryStatus: "processing" },
  ]);
  // A queued continuation round of the same chain stops with it.
  f.addRound("root-1", "queued", [
    { runId: "run-1b", botId: "bot-2", runStatus: "queued", deliveryStatus: "pending" },
  ]);
  f.addRound("root-2", "running", [
    { runId: "run-2", botId: "bot-3", runStatus: "running", deliveryStatus: "processing" },
  ]);
  const queued = f.addRound("root-3", "queued", [
    { runId: "run-3", botId: "bot-4", runStatus: "queued", deliveryStatus: "pending" },
  ]);

  const result = await stop(f, ["run-2"]);
  expect([...result.stoppedRunIds].sort()).toEqual(["run-1", "run-1b", "run-2"]);
  expect(f.runs["run-3"]!.status).toBe("queued");
  expect(queued.status).toBe("queued");
  expect(f.deliveries.find((delivery) => delivery.runId === "run-3")!.status).toBe("pending");
});

test("completed members' subagents stop with the chain and background work aggregates", async () => {
  const f = fixture();
  // An earlier round of the chain already finished; its member left a worker.
  f.addRound("root-a", "completed", [
    { runId: "run-early", botId: "bot-early", runStatus: "completed", deliveryStatus: "completed" },
  ]);
  const earlyWorker = f.addSubagent("run-early", "bot-early", "child-early");
  f.addRound("root-a", "running", [
    {
      runId: "run-done",
      botId: "bot-done",
      runStatus: "completed",
      deliveryStatus: "completed",
      backgroundWorkPending: true,
    },
    { runId: "run-live", botId: "bot-live", runStatus: "running", deliveryStatus: "processing" },
  ]);
  const doneWorker = f.addSubagent("run-done", "bot-done", "child-done");

  const result = await stop(f, ["run-live"]);
  // Only the newly cancelled run is reported as stopped.
  expect(result.stoppedRunIds).toEqual(["run-live"]);
  expect(result.backgroundWorkPending).toBe(true);
  expect(earlyWorker.status).toBe("stopped");
  expect(doneWorker.status).toBe("stopped");
  expect(f.runs["child-early"]!.status).toBe("cancelled");
  expect(f.runs["child-done"]!.status).toBe("cancelled");
});

test("a repeat stop retries every recent stopped round, not only the latest", async () => {
  const f = fixture();
  for (const name of ["older", "newer"]) {
    f.addRun(`run-${name}`, `bot-${name}`, "cancelled", {
      error: { code: "cancelled_by_user" },
      completedAt: new Date(),
    });
    f.seedStoppedEvent([`run-${name}`]);
  }
  const olderWorker = f.addSubagent("run-older", "bot-older", "child-older");
  const newerWorker = f.addSubagent("run-newer", "bot-newer", "child-newer");
  // A stopped round older than the retry window is left alone.
  f.addRun("run-ancient", "bot-ancient", "cancelled", {
    error: { code: "cancelled_by_user" },
    completedAt: new Date(),
  });
  f.seedStoppedEvent(["run-ancient"], 25 * 60 * 60_000);

  const result = await stop(f);
  expect(result).toEqual({ ok: true, stoppedRunIds: [], backgroundWorkPending: false });
  expect([...f.turnCancels()].sort()).toEqual(
    ["child-newer", "child-older", "run-newer", "run-older"].sort()
  );
  expect(olderWorker.status).toBe("stopped");
  expect(newerWorker.status).toBe("stopped");
});

test("stopping with nothing running is an empty success, unknown expected runs are stale", async () => {
  const f = fixture();
  expect(await stop(f)).toEqual({ ok: true, stoppedRunIds: [], backgroundWorkPending: false });
  expect(await stop(f, ["run-gone"])).toEqual({
    ok: true,
    stoppedRunIds: [],
    backgroundWorkPending: false,
    stale: true,
  });
  await expect(Effect.runPromise(f.service.stopChannelRound("missing"))).rejects.toThrow(
    "Active group not found"
  );
});

const stopCurrent = (f: ReturnType<typeof fixture>, runId: string) =>
  Effect.runPromise(f.service.stopRun(runId));

test("stopping the current group member before dispatch settles its delivery so the round relays", async () => {
  // The computer never accepted the turn: cancel fences the run and its
  // inbox, and no worker remains to settle the delivery or advance.
  const f = fixture(async () =>
    Response.json({ ok: false, error: "run_not_dispatched" }, { status: 409 })
  );
  f.addRound("root-a", "running", [
    { runId: "run-a", botId: "bot-a", runStatus: "running", deliveryStatus: "processing" },
    { runId: "run-b", botId: "bot-b", runStatus: "queued", deliveryStatus: "pending" },
  ]);

  const result = await stopCurrent(f, "run-a");
  expect(result.status).toBe("cancelled");
  expect(f.completedDeliveries).toEqual([
    { deliveryId: "delivery-run-a", status: "failed", runId: "run-a" },
  ]);
  // Only the current member stopped: the queued next member is untouched
  // and no round fence skipped it.
  expect(f.runs["run-b"]!.status).toBe("queued");
  expect(f.deliveries.find((d) => d.id === "delivery-run-b")!.status).toBe("pending");
  expect(f.rounds[0]!.status).toBe("running");
});

test("stopping the current group member mid-turn leaves delivery settlement to its worker", async () => {
  const f = fixture();
  f.addRound("root-a", "running", [
    { runId: "run-a", botId: "bot-a", runStatus: "running", deliveryStatus: "processing" },
    { runId: "run-b", botId: "bot-b", runStatus: "queued", deliveryStatus: "pending" },
  ]);

  const result = await stopCurrent(f, "run-a");
  expect(result.status).toBe("cancelled");
  // The inbox is still processing: the worker owns settlement and the
  // advance, so the next member must not start over the winding-down turn.
  expect(f.inbox["run-a"]!.status).toBe("processing");
  expect(f.completedDeliveries).toEqual([]);
  expect(f.deliveries.find((d) => d.id === "delivery-run-a")!.status).toBe("processing");
  expect(f.runs["run-b"]!.status).toBe("queued");
});

test("a repeat stop-current after the fence settles a delivery the first stop missed", async () => {
  const f = fixture();
  f.addRound("root-a", "running", [
    { runId: "run-a", botId: "bot-a", runStatus: "cancelled", deliveryStatus: "processing" },
    { runId: "run-b", botId: "bot-b", runStatus: "queued", deliveryStatus: "pending" },
  ]);
  f.runs["run-a"]!.error = { code: "cancelled_by_user", message: "The user stopped this turn" };
  f.runs["run-a"]!.completedAt = new Date();
  f.inbox["run-a"]!.status = "completed";

  const result = await stopCurrent(f, "run-a");
  expect(result.status).toBe("cancelled");
  expect(f.completedDeliveries).toEqual([
    { deliveryId: "delivery-run-a", status: "failed", runId: "run-a" },
  ]);
  expect(f.runs["run-b"]!.status).toBe("queued");
});

test("stop all cancels a member on its own computer, never the default one", async () => {
  const poolCalls: string[] = [];
  const clientPool = {
    fetchForComputer: async (computerId: string, path: string) => {
      poolCalls.push(`computer:${computerId}:${path}`);
      return Response.json({ ok: true });
    },
    fetchForBot: async (botId: string, path: string) => {
      poolCalls.push(`bot:${botId}:${path}`);
      return Response.json({ ok: true });
    },
  };
  const f = fixture(undefined, { clientPool });
  f.addRound("root-a", "running", [
    {
      runId: "run-a",
      botId: "bot-a",
      runStatus: "running",
      deliveryStatus: "processing",
      targetComputerId: "computer-remote",
    },
    // No pinned target: routed by the member bot's own computer (relay).
    { runId: "run-b", botId: "bot-b", runStatus: "running", deliveryStatus: "processing" },
  ]);

  const result = await stop(f, ["run-a", "run-b"]);
  expect([...result.stoppedRunIds].sort()).toEqual(["run-a", "run-b"]);
  expect(poolCalls.some((call) => call.startsWith("computer:computer-remote:") && call.includes("/turns/run-a/cancel"))).toBe(true);
  expect(poolCalls.some((call) => call.startsWith("bot:bot-b:") && call.includes("/turns/run-b/cancel"))).toBe(true);
  // The default computer fetch never saw either cancel.
  expect(f.turnCancels()).toEqual([]);
});

test("stop all answers 503 when a member's computer is unreachable", async () => {
  const clientPool = {
    fetchForComputer: async () => {
      throw new Error("relay unreachable");
    },
    fetchForBot: async () => Response.json({ ok: true }),
  };
  const f = fixture(undefined, { clientPool });
  f.addRound("root-a", "running", [
    {
      runId: "run-a",
      botId: "bot-a",
      runStatus: "running",
      deliveryStatus: "processing",
      targetComputerId: "computer-remote",
    },
  ]);

  const exit = await Effect.runPromiseExit(f.service.stopChannelRound("chan", ["run-a"]));
  expect(exit._tag).toBe("Failure");
  if (exit._tag === "Failure")
    expect(Cause.squash(exit.cause)).toMatchObject({
      status: 503,
      code: "round_stop_incomplete",
    });
  // The fence landed; only the cancel on the member's computer is outstanding.
  expect(f.runs["run-a"]!.status).toBe("cancelled");
});

test("a running routine chain is never a stop target", async () => {
  const f = fixture();
  f.addRound("root-routine", "running", [
    { runId: "run-routine", botId: "bot-a", runStatus: "running", deliveryStatus: "processing" },
  ]);
  f.markRoutineRoot("root-routine");

  // Only the routine is generating: the stop is stale, nothing is fenced.
  const result = await stop(f, ["run-routine"]);
  expect(result).toEqual({
    ok: true,
    stoppedRunIds: [],
    backgroundWorkPending: false,
    stale: true,
  });
  expect(f.runs["run-routine"]!.status).toBe("running");
  expect(f.rounds[0]!.status).toBe("running");
  expect(f.turnCancels()).toEqual([]);
});

test("stopping the user's reply alongside a routine leaves the routine running", async () => {
  const f = fixture();
  f.addRound("root-user", "running", [
    { runId: "run-user", botId: "bot-a", runStatus: "running", deliveryStatus: "processing" },
  ]);
  f.addRound("root-routine", "running", [
    { runId: "run-routine", botId: "bot-b", runStatus: "running", deliveryStatus: "processing" },
  ]);
  f.markRoutineRoot("root-routine");

  const result = await stop(f, ["run-user"]);
  expect(result.stoppedRunIds).toEqual(["run-user"]);
  expect(f.runs["run-user"]!.status).toBe("cancelled");
  expect(f.runs["run-routine"]!.status).toBe("running");
  expect(f.rounds[1]!.status).toBe("running");
  expect(f.turnCancels()).toEqual(["run-user"]);
});

test("stopping running delegation rounds terminates the delegation instead of wedging its fence", async () => {
  const f = fixture();
  const parent = f.addTask({ id: "parent", number: 1 });
  const subtask = f.addTask({ id: "sub-1", number: 2, parentId: "parent" });
  const blocked = f.addTask({
    id: "sub-2",
    number: 3,
    parentId: "parent",
    status: "blocked",
    note: "waiting on access",
  });
  f.addRound(
    "delegation-1",
    "running",
    [
      {
        runId: "run-member",
        botId: "bot-member",
        runStatus: "running",
        deliveryStatus: "processing",
      },
    ],
    { kind: "group-delegation", taskId: "sub-1" }
  );

  const result = await stop(f, ["run-member"]);

  expect(result.stoppedRunIds).toEqual(["run-member"]);
  expect(f.runs["run-member"]!.status).toBe("cancelled");
  // Subtasks and parent are terminal, so the board, duplicate guard and relay
  // switch are free again; the fence is claimed so no summary can follow.
  for (const task of [subtask, blocked, parent]) {
    expect(task.status).toBe("cancelled");
    expect(task.note).toContain("用户停止");
    expect(task.completedAt).toBeInstanceOf(Date);
  }
  expect(parent.summaryWokenAt).toBeInstanceOf(Date);
  expect(f.events.some((event) => event.topic === "channel.round.created")).toBe(false);
  expect(f.events.some((event) => event.topic === "channel.group_tasks.changed")).toBe(true);
});

test("queued delegation and summary rounds fence with the stop; a queued user root survives", async () => {
  const f = fixture();
  const parent = f.addTask({ id: "parent", number: 1 });
  const subtask = f.addTask({ id: "sub-1", number: 2, parentId: "parent" });
  const summaryParent = f.addTask({
    id: "summary-parent",
    number: 3,
    summaryWokenAt: new Date(),
  });
  const summarySubtask = f.addTask({
    id: "sub-2",
    number: 4,
    parentId: "summary-parent",
    status: "blocked",
    note: "no access",
  });
  // The coordinator's running turn is what the user saw and stopped.
  f.addRound("root-user", "running", [
    { runId: "run-chief", botId: "bot-chief", runStatus: "running", deliveryStatus: "processing" },
  ]);
  // Handed-out work still queued behind it must not start after the stop.
  const queuedDelegation = f.addRound(
    "delegation-1",
    "queued",
    [
      {
        runId: "run-queued-member",
        botId: "bot-member",
        runStatus: "queued",
        deliveryStatus: "pending",
      },
    ],
    { kind: "group-delegation", taskId: "sub-1" }
  );
  const queuedSummary = f.addRound(
    "summary-1",
    "queued",
    [{ runId: "run-summary", botId: "bot-chief", runStatus: "queued", deliveryStatus: "pending" }],
    { kind: "group-delegation-summary", taskId: "summary-parent" }
  );
  // A queued user message keeps the relay-group semantics: it waits its turn.
  const queuedUser = f.addRound("root-queued-user", "queued", [
    {
      runId: "run-queued-user",
      botId: "bot-member",
      runStatus: "queued",
      deliveryStatus: "pending",
    },
  ]);

  const result = await stop(f, ["run-chief"]);

  expect([...result.stoppedRunIds].sort()).toEqual(
    ["run-chief", "run-queued-member", "run-summary"].sort()
  );
  expect(queuedDelegation.status).toBe("completed");
  expect(queuedSummary.status).toBe("completed");
  expect(f.deliveries.find((delivery) => delivery.runId === "run-queued-member")!.status).toBe(
    "skipped"
  );
  expect(f.deliveries.find((delivery) => delivery.runId === "run-summary")!.status).toBe("skipped");
  for (const task of [subtask, parent, summarySubtask, summaryParent]) {
    expect(task.status).toBe("cancelled");
    expect(task.note).toContain("用户停止");
  }
  expect(parent.summaryWokenAt).toBeInstanceOf(Date);
  // The queued user root is untouched and can still advance afterwards.
  expect(queuedUser.status).toBe("queued");
  expect(f.runs["run-queued-user"]!.status).toBe("queued");
  expect(f.deliveries.find((delivery) => delivery.runId === "run-queued-user")!.status).toBe(
    "pending"
  );
});

test("a stop naming a queued delegation member run is not stale", async () => {
  const f = fixture();
  const parent = f.addTask({ id: "parent", number: 1 });
  const subtask = f.addTask({ id: "sub-1", number: 2, parentId: "parent" });
  const queuedDelegation = f.addRound(
    "delegation-1",
    "queued",
    [
      {
        runId: "run-queued-member",
        botId: "bot-member",
        runStatus: "queued",
        deliveryStatus: "pending",
      },
    ],
    { kind: "group-delegation", taskId: "sub-1" }
  );

  const result = await stop(f, ["run-queued-member"]);

  expect(result.stale).toBeUndefined();
  expect(result.stoppedRunIds).toEqual(["run-queued-member"]);
  expect(queuedDelegation.status).toBe("completed");
  expect(subtask.status).toBe("cancelled");
  expect(parent.status).toBe("cancelled");
});
