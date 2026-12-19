import type { Prisma } from "@outcomego/db";
import { delegationTrigger, lockChannel, settleStoppedDelegations } from "./group-coordination";
import { settleGroupOutbox } from "./group-outbox";

// Use the same lock before advancing, publishing, or accepting a new room turn.
// In particular, acquire it before the transcript-address and delivery locks.
export async function lockGroupExecution(tx: Prisma.TransactionClient, channelId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`group-execution:${channelId}`}))`;
}

export async function lockGroupRound(tx: Prisma.TransactionClient, roundId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('group-execution:' || "channelId"::text))
    FROM "outcomego_channel_round" WHERE id = ${roundId}::uuid`;
}

export async function lockGroupDelivery(tx: Prisma.TransactionClient, deliveryId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('group-execution:' || r."channelId"::text))
    FROM "outcomego_channel_delivery" d JOIN "outcomego_channel_round" r ON r.id = d."roundId"
    WHERE d.id = ${deliveryId}::uuid`;
}

type FenceRound = {
  id: string;
  deliveries: Array<{
    id: string;
    status: string;
    run: { id: string; status: string } | null;
  }>;
};

/**
 * Durable fence for one room round: unfinished deliveries are skipped, their
 * runs and inbox events are settled as cancelled, and the round completes.
 * Once this commits, advanceRound cannot relay to the next member.
 * Returns the run ids this fence cancelled (or, when `onlyActiveRuns` is
 * false, every unfinished delivery's run id, matching supersession).
 */
async function fenceGroupRound(
  tx: Prisma.TransactionClient,
  round: FenceRound,
  error: { code: string; message: string; [key: string]: Prisma.InputJsonValue },
  completedAt: Date,
  onlyActiveRuns: boolean
): Promise<string[]> {
  const runIds: string[] = [];
  for (const delivery of round.deliveries) {
    if (!["pending", "queued", "processing"].includes(delivery.status)) continue;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`delivery:${delivery.id}`}))`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`group-outbox:${delivery.id}`}))`;
    await settleGroupOutbox(tx, delivery.id, false);
    if (delivery.run) {
      if (onlyActiveRuns) {
        const cancelled = await tx.run.updateMany({
          where: { id: delivery.run.id, status: { in: ["queued", "running"] } },
          data: { status: "cancelled", completedAt, error },
        });
        if (cancelled.count) runIds.push(delivery.run.id);
      } else {
        await tx.run.update({
          where: { id: delivery.run.id },
          data: { status: "cancelled", completedAt, error },
        });
        runIds.push(delivery.run.id);
      }
      await tx.inboxEvent.updateMany({
        where: { runId: delivery.run.id, status: { in: ["pending", "processing"] } },
        data: { status: "completed", completedAt, error },
      });
    }
    await tx.channelDelivery.update({
      where: { id: delivery.id },
      data: { status: "skipped", completedAt, error },
    });
  }
  await tx.channelRound.update({
    where: { id: round.id },
    data: { status: "completed", completedAt },
  });
  return runIds;
}

/** A newer user message replaces unfinished user turns, retaining their input history. */
export async function supersedeGroupUserTurns(
  tx: Prisma.TransactionClient,
  channelId: string,
  replacementMessageId: string
) {
  await lockGroupExecution(tx, channelId);
  const replacement = await tx.channelMessage.findUniqueOrThrow({
    where: { id: replacementMessageId },
    select: { sequence: true },
  });
  const rounds = await tx.channelRound.findMany({
    where: { channelId, status: { in: ["queued", "running"] } },
    include: { deliveries: { include: { run: true } } },
  });
  const roots = await tx.channelMessage.findMany({
    where: {
      channelId,
      id: { in: rounds.map((round) => round.rootMessageId) },
      sender: "user",
      sequence: { lt: replacement.sequence },
      routineExecution: { is: null },
    },
    select: { id: true },
  });
  const replacedRoots = new Set(roots.map((root) => root.id));
  const runIds: string[] = [];
  const completedAt = new Date();
  const error = {
    code: "group_user_superseded",
    message: "A newer user message replaced this room turn",
    replacementMessageId,
  };
  for (const round of rounds) {
    if (!replacedRoots.has(round.rootMessageId)) continue;
    runIds.push(...(await fenceGroupRound(tx, round, error, completedAt, false)));
    await tx.event.create({
      data: {
        topic: "channel.round.superseded",
        entityId: round.id,
        payload: { channelId, roundId: round.id, replacementMessageId },
      },
    });
  }
  return runIds;
}

export interface StoppedGroupRoundChain {
  rootMessageIds: string[];
  roundIds: string[];
  /** Runs this fence newly cancelled. */
  stoppedRunIds: string[];
  /**
   * Every member run of the stopped chains, including deliveries that had
   * already completed and rounds of the chain that finished earlier. Their
   * subagents and background shells are stopped with the chain, but they are
   * not reported as newly stopped.
   */
  memberRunIds: string[];
}

export type StopGroupRoundResult =
  | { outcome: "stopped"; chain: StoppedGroupRoundChain }
  | { outcome: "stale"; targetRunIds: string[] }
  | { outcome: "none" };

/**
 * The user stops the room's running turns: every root chain that contains a
 * running round is fenced as a whole, so concurrent replies all stop and no
 * member relays after the stop. A root whose rounds are all still queued (a
 * later message or routine waiting its turn) is left alone, and a routine's
 * own chain is never a stop target: scheduled work keeps running even when
 * it is the only thing generating in the room, and stopping the user's
 * reply alongside it must not kill it — except queued coordinated
 * delegation/summary rounds (specs/021): those are system roots of work
 * already handed out, so leaving them would let a member start (or the
 * coordinator summarise and delegate again) right after the stop. They are
 * fenced with the running chains, and every delegation a fenced round
 * belongs to is terminated in the same transaction (subtasks and parent
 * cancelled, no summary wake), because a skipped delivery never reaches the
 * unreported settlement that would otherwise close the fence. When
 * `expectedRunIds` names the runs the client saw and none of them belongs to
 * a running chain or a queued delegation/summary round, the stop is stale:
 * nothing is fenced, so a late stop cannot kill a newer reply.
 */
export async function stopGroupRoundChain(
  tx: Prisma.TransactionClient,
  channelId: string,
  expectedRunIds?: readonly string[]
): Promise<StopGroupRoundResult> {
  await lockGroupExecution(tx, channelId);
  // Hold the task-board lock from the snapshot to the settlement, so a
  // delegation or report cannot slip a queued delegation/summary round in
  // between the fence and the settlement (a report landing after the stop
  // then finds its subtask cancelled and is refused).
  await lockChannel(tx, channelId);
  const activeRounds = await tx.channelRound.findMany({
    where: { channelId, status: { in: ["queued", "running"] } },
    include: {
      deliveries: { include: { run: { select: { id: true, status: true } } } },
      triggerMessage: { select: { metadata: true } },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const runningRootCandidates = [
    ...new Set(
      activeRounds.filter((round) => round.status === "running").map((round) => round.rootMessageId)
    ),
  ];
  const queuedDelegationRounds = activeRounds.filter(
    (round) => round.status === "queued" && delegationTrigger(round.triggerMessage.metadata)
  );
  if (!runningRootCandidates.length && !queuedDelegationRounds.length)
    return { outcome: "none" };
  // A routine's seed message carries its execution; that chain is scheduled
  // work, not the reply the user is watching, so it is excluded exactly as
  // supersession excludes it.
  const routineRoots = new Set(
    (
      await tx.channelMessage.findMany({
        where: { id: { in: runningRootCandidates }, routineExecution: { isNot: null } },
        select: { id: true },
      })
    ).map((message) => message.id)
  );
  const runningRoots = runningRootCandidates.filter((root) => !routineRoots.has(root));
  const targetRoots = [
    ...new Set([...runningRoots, ...queuedDelegationRounds.map((round) => round.rootMessageId)]),
  ];
  if (!targetRoots.length) return { outcome: "none" };
  const queuedDelegationIds = new Set(queuedDelegationRounds.map((round) => round.id));
  const targetRounds = activeRounds.filter(
    (round) => runningRoots.includes(round.rootMessageId) || queuedDelegationIds.has(round.id)
  );
  // Members of rounds of these chains that already finished still belong to
  // the chain: their leftover subagents and background shells stop with it.
  const finishedRounds = await tx.channelRound.findMany({
    where: {
      channelId,
      rootMessageId: { in: targetRoots },
      status: { notIn: ["queued", "running"] },
    },
    include: { deliveries: { include: { run: { select: { id: true, status: true } } } } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const memberRunIdsByRoot = new Map<string, string[]>();
  for (const round of [...finishedRounds, ...targetRounds]) {
    const members = memberRunIdsByRoot.get(round.rootMessageId) ?? [];
    for (const delivery of round.deliveries)
      if (delivery.run && !members.includes(delivery.run.id)) members.push(delivery.run.id);
    memberRunIdsByRoot.set(round.rootMessageId, members);
  }
  // Queued delegation/summary members count for the stale check too: a stop
  // naming their run is this work's stop, not a late stop for an older reply.
  const memberRunIds = [
    ...new Set(targetRoots.flatMap((root) => memberRunIdsByRoot.get(root) ?? [])),
  ];
  const expected = [...new Set((expectedRunIds ?? []).filter((runId) => runId))];
  if (expected.length && !expected.some((runId) => memberRunIds.includes(runId)))
    return { outcome: "stale", targetRunIds: memberRunIds };
  const completedAt = new Date();
  const error = {
    code: "cancelled_by_user",
    message: "The user stopped this room turn",
  };
  const stoppedRunIds: string[] = [];
  for (const round of targetRounds) {
    const runIds = await fenceGroupRound(tx, round, error, completedAt, true);
    stoppedRunIds.push(...runIds);
    for (const runId of runIds) {
      await tx.event.create({
        data: {
          topic: "run.cancelled",
          entityId: runId,
          payload: { runId, channelId, roundId: round.id, stoppedByUser: true },
        },
      });
    }
    await tx.event.create({
      data: {
        topic: "channel.round.stopped",
        entityId: round.id,
        payload: {
          channelId,
          roundId: round.id,
          rootMessageId: round.rootMessageId,
          stoppedRunIds: runIds,
          // The whole chain's members, so a retry can finish stopping the
          // subagents of members that had already completed.
          memberRunIds: memberRunIdsByRoot.get(round.rootMessageId) ?? [],
        },
      },
    });
  }
  // Terminate the delegations the fenced rounds belonged to in this same
  // transaction: their deliveries are skipped now, so no later settlement
  // would ever close their subtasks, parent or fence.
  await settleStoppedDelegations(
    tx,
    channelId,
    targetRounds.flatMap((round) => {
      const trigger = delegationTrigger(round.triggerMessage.metadata);
      return trigger ? [trigger.taskId] : [];
    }),
    completedAt
  );
  return {
    outcome: "stopped",
    chain: {
      rootMessageIds: targetRoots,
      roundIds: targetRounds.map((round) => round.id),
      stoppedRunIds,
      memberRunIds,
    },
  };
}
