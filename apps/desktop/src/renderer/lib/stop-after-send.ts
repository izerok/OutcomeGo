import type { ChannelKind, RunView } from "@outcomego/contracts";

/**
 * Stop-after-send wiring for the composer.
 *
 * A direct chat stops its one active run. A group chat offers a choice:
 * stop the current bot only (its turn ends, the queued members behind it
 * are untouched and the round relays on), or stop all (the whole round
 * ends and nobody relays). Everything here is pure so the state machine
 * can be unit-tested without rendering the composer.
 */

export type StopTarget =
  | { kind: "run"; runId: string }
  | {
      kind: "channel-round";
      channelId: string;
      expectedRunIds: readonly string[];
      /**
       * Running members at click time. Only these settle the stopping
       * state: queued work behind the round is preserved by the server,
       * so waiting for it would wedge the button in "Stopping…".
       */
      targetedRunIds: readonly string[];
    };

export interface StopApi {
  cancelRun: (runId: string) => Promise<unknown>;
  /**
   * Stops a group round. `expectedRunIds` are the channel's active runs at
   * click time, so the server can tell this round apart from a newer one
   * that started in the race and report the request as stale instead of
   * stopping work the user never saw.
   */
  stopChannelRound: (channelId: string, expectedRunIds: readonly string[]) => Promise<unknown>;
}

export interface StopOutcome {
  /** Server-reported terminal status, when the response carries one. */
  status?: string;
  /** Runs the server actually stopped; empty when nothing was stopped. */
  stoppedRunIds: string[];
  /**
   * The round the user saw had already ended (or been replaced) before the
   * request landed, so nothing was stopped on the user's behalf.
   */
  stale: boolean;
  /** Background work (for example a detached shell) may still be running. */
  backgroundWorkPending: boolean;
}

const isActiveRun = (run: RunView): boolean =>
  run.status === "queued" || run.status === "running";

/**
 * Scheduled work, never a stop target. A direct routine carries origin
 * "routine"; a group routine's member runs carry origin "group" and are
 * marked by the server instead.
 */
export const isRoutineRun = (run: RunView): boolean =>
  run.origin === "routine" || run.routine === true;

/**
 * Ids of the channel's queued/running non-routine runs, as seen at click
 * time: the expected set a whole-round stop names, so the server can tell
 * this round from a newer one. Routine runs are not named — they are not
 * the stop's business.
 */
export const channelActiveRunIds = (
  runs: readonly RunView[],
  channelId: string
): string[] =>
  runs
    .filter((run) => run.channelId === channelId && isActiveRun(run) && !isRoutineRun(run))
    .map((run) => run.id);

/**
 * Ids of the channel's running non-routine runs: the members a whole-round
 * stop actually ends. Queued runs are preserved by the server, so they
 * must not hold the stopping state open.
 */
export const channelRunningRunIds = (
  runs: readonly RunView[],
  channelId: string
): string[] =>
  runs
    .filter((run) => run.channelId === channelId && run.status === "running" && !isRoutineRun(run))
    .map((run) => run.id);

/**
 * Whether a group round can be stopped right now. A queued-only round (for
 * example a routine waiting its turn) has no running chain to stop, and a
 * round where only a routine is generating is scheduled work — neither
 * must light the stop button.
 */
export const groupRoundStoppable = (runs: readonly RunView[], channelId: string): boolean =>
  runs.some(
    (run) => run.channelId === channelId && run.status === "running" && !isRoutineRun(run)
  );

/**
 * The direct-chat run a stop should target: the newest running one.
 * Queued runs are messages that have not started generating, so they are
 * never the target and survive the stop — the same rule the mobile
 * clients apply. Routine runs are excluded too: they are scheduled work,
 * not the reply the user is watching.
 */
export const selectStoppableRun = (
  runs: readonly RunView[],
  channelId: string
): RunView | undefined =>
  runs
    .filter(
      (run) => run.channelId === channelId && run.status === "running" && !isRoutineRun(run)
    )
    .sort(
      (left, right) =>
        right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id)
    )[0];

/** Which stop, if any, the composer should offer for this channel right now. */
export const stopTargetFor = (input: {
  channelKind: ChannelKind;
  channelId: string;
  activeRunId?: string | null;
  groupRunning: boolean;
  groupActiveRunIds?: readonly string[];
  groupRunningRunIds?: readonly string[];
}): StopTarget | null => {
  if (input.channelKind === "group")
    return input.groupRunning
      ? {
          kind: "channel-round",
          channelId: input.channelId,
          expectedRunIds: input.groupActiveRunIds ?? [],
          targetedRunIds: input.groupRunningRunIds ?? [],
        }
      : null;
  if (input.channelKind === "bot_dm" && input.activeRunId)
    return { kind: "run", runId: input.activeRunId };
  return null;
};

/**
 * The two stops a group composer offers. `current` cancels only the member
 * generating right now; the queue behind it survives and the round relays
 * to the next member. `all` ends the whole round with no relay.
 */
export type GroupStopChoice = "current" | "all";

/**
 * The group member a "stop current bot" should cancel: the newest running
 * run in the channel. Queued members have not started generating and are
 * never the target — stopping the current bot must not discard them — and
 * a routine running alongside is scheduled work, not the reply being
 * watched. With concurrent rounds the newest running member is the one
 * most recently seen generating.
 */
export const selectCurrentGroupRun = (
  runs: readonly RunView[],
  channelId: string
): RunView | undefined =>
  runs
    .filter(
      (run) => run.channelId === channelId && run.status === "running" && !isRoutineRun(run)
    )
    .sort(
      (left, right) =>
        right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id)
    )[0];

/**
 * Resolves a group stop choice to its target at click time. `current`
 * needs a running member to cancel; without one (the round ended while
 * the menu was open) it resolves to null rather than falling back to
 * stopping everything the user did not choose.
 */
export const groupStopTargetFor = (input: {
  choice: GroupStopChoice;
  channelId: string;
  currentRunId?: string | null;
  groupActiveRunIds?: readonly string[];
  groupRunningRunIds?: readonly string[];
}): StopTarget | null => {
  if (input.choice === "current")
    return input.currentRunId ? { kind: "run", runId: input.currentRunId } : null;
  return {
    kind: "channel-round",
    channelId: input.channelId,
    expectedRunIds: input.groupActiveRunIds ?? [],
    targetedRunIds: input.groupRunningRunIds ?? [],
  };
};

export type ComposerTrailingAction = "send" | "stop" | "stopping" | "voice";

/**
 * The composer's trailing button. A draft or attachment always keeps the
 * send button, so steering a running bot by sending stays possible; the
 * stop button only replaces the voice button on an empty composer.
 */
export const composerTrailingAction = (input: {
  hasPayload: boolean;
  stopAvailable: boolean;
  stopping: boolean;
}): ComposerTrailingAction => {
  if (input.hasPayload) return "send";
  if (input.stopping) return "stopping";
  if (input.stopAvailable) return "stop";
  return "voice";
};

const stopOutcomeFrom = (response: unknown): StopOutcome => {
  const record =
    response && typeof response === "object" ? (response as Record<string, unknown>) : {};
  return {
    status: typeof record.status === "string" ? record.status : undefined,
    stoppedRunIds: Array.isArray(record.stoppedRunIds)
      ? record.stoppedRunIds.filter((id): id is string => typeof id === "string")
      : [],
    stale: record.stale === true,
    backgroundWorkPending: record.backgroundWorkPending === true,
  };
};

/** Runs the stop for a target: one run in a direct chat, the round in a group. */
export const performStop = async (target: StopTarget, api: StopApi): Promise<StopOutcome> =>
  stopOutcomeFrom(
    target.kind === "run"
      ? await api.cancelRun(target.runId)
      : await api.stopChannelRound(target.channelId, target.expectedRunIds)
  );

/**
 * Whether a settled stop leaves a "Stopped by you" trace. Only work the
 * server confirms it stopped counts: a stale request, an empty group stop,
 * or a direct run that ended some other way (completed, failed) was not
 * stopped by the user and must not claim otherwise.
 */
export const stopLeavesTrace = (target: StopTarget, outcome: StopOutcome): boolean => {
  if (outcome.stale) return false;
  if (target.kind === "channel-round") return outcome.stoppedRunIds.length > 0;
  return !outcome.status || outcome.status === "cancelled";
};

/**
 * Whether a stop request has settled: none of the runs it targeted is
 * still active. A group round settles only when every member run that was
 * active at click time has ended.
 */
export const stopSettled = (
  targetedRunIds: readonly string[],
  activeRunIds: ReadonlySet<string>
): boolean => targetedRunIds.every((runId) => !activeRunIds.has(runId));

/**
 * In-flight stops keyed by channel, so stopping one channel never
 * overwrites (or is cleared by) another channel's stop when the user
 * switches chats mid-stop.
 */
export type StoppingByChannel = ReadonlyMap<string, readonly string[]>;

export const withStopping = (
  stopping: StoppingByChannel,
  channelId: string,
  runIds: readonly string[]
): StoppingByChannel => new Map(stopping).set(channelId, runIds);

export const withoutStopping = (
  stopping: StoppingByChannel,
  channelId: string
): StoppingByChannel => {
  if (!stopping.has(channelId)) return stopping;
  const next = new Map(stopping);
  next.delete(channelId);
  return next;
};

export interface StoppedTrace {
  id: string;
  createdAt: string;
}

/** A run the user stopped, as opposed to one superseded or interrupted. */
export const isUserStoppedRun = (run: Pick<RunView, "status" | "error">): boolean =>
  run.status === "cancelled" &&
  Boolean(
    run.error &&
      typeof run.error === "object" &&
      (run.error as Record<string, unknown>).code === "cancelled_by_user"
  );

/**
 * "Stopped by you" traces derived from the channel's runs. The runs the
 * chat pane receives merge bootstrap's active runs with each loaded
 * channel's state, and channel state carries a bounded window of recent
 * finished runs alongside the active ones — so a user-cancelled run
 * projects here once that channel's state has loaded, including after a
 * cold start. Until it loads (or if the run falls out of the recent
 * window), the pane's local trace covers a stop made in this session.
 */
export const stoppedTracesFromRuns = (
  runs: readonly RunView[],
  channelId: string
): StoppedTrace[] =>
  runs
    .filter((run) => run.channelId === channelId && isUserStoppedRun(run))
    .map((run) => ({ id: `stopped:${run.id}`, createdAt: run.updatedAt }))
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));

/**
 * Merges derived and local traces, dropping duplicates and collapsing a
 * burst of traces with no message between them (a stopped group round
 * cancels several runs at once but is one user action).
 */
export const mergeStoppedTraces = (
  traces: readonly StoppedTrace[],
  messageCreatedAts: readonly string[]
): StoppedTrace[] => {
  const seen = new Set<string>();
  const sorted = [...traces]
    .filter((trace) => !seen.has(trace.id) && seen.add(trace.id))
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  const kept: StoppedTrace[] = [];
  for (const trace of sorted) {
    const previous = kept.at(-1);
    if (
      previous &&
      !messageCreatedAts.some(
        (createdAt) => createdAt > previous.createdAt && createdAt <= trace.createdAt
      )
    )
      continue;
    kept.push(trace);
  }
  return kept;
};
