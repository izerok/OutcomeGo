import { initialTaskProgress, taskProgress, taskScopeUpdates, ensureRequestForTask, stopRequestProgress, requestIsStopped, lockAgentLifecycle, stopGroupRoundChain } from "@outcomego/messaging";
import {
  ApiError,
  formatPiModelRef,
  type CheckSubagentInput,
  type MessageSubagentInput,
  resolveBotAvatarMark,
  normalizePiReasoningLevel,
  type StopSubagentInput,
  SubagentType,
  type BusyBotsView,
  type ChannelRoundStopView,
  type RunCancelView,
  type TaskInput,
} from "@outcomego/contracts";
import { COMPUTER_API_PATHS } from "@outcomego/contracts/service-protocol";
import { Prisma, type PrismaClient } from "@outcomego/db";
import { type AgentDataStore, type AgentMessaging, PRIORITY, type ToolContext } from "@outcomego/messaging";
import { Effect, Schema } from "effect";
import { fromPrisma } from "pg-boss";
import type { RunService } from "../run-service";
import { appendEvent, type ComputerFetch, hashRequest, serviceEffect, stopSubagentShells, toJson } from "../service-utils";
import { taskInference, parseTaskConfiguration } from "@outcomego/contracts/task-configuration";
import { normalizeSubagentTypeName, parentOnlyDispatchNotice, subagentTitle, withSiteDispatchNotes } from "@outcomego/contracts/subagent-dispatch";
import { isEnterpriseModelManaged } from "../model-governance/workspace-model-guard";

const ACTIVE_STATUSES = ["provisioning", "queued", "running"] as const;
const OPEN_STATUSES = [...ACTIVE_STATUSES, "waiting"] as const;
// The sender's copy of a direct agent message, keyed by the call that sent it.
const A2A_OUTGOING_PREFIX = "a2a:out:";
const DELEGATED_WORK_WINDOW_MS = 24 * 60 * 60_000;

const roundStopIncomplete = () =>
  new ApiError(
    503,
    "round_stop_incomplete",
    "The round stopped, but some work could not be stopped. Try Stop again.",
    { retryable: true }
  );

// The reference's activity log: a call adds "[pending] Name" when it starts and "[done]" or
// "[failed]" when it ends, repeats collapse, and only the newest 24 entries are kept.
const ACTIVITY_ENTRIES = 24;
const FINISHED_ITEM_STATUSES = ["completed", "failed", "cancelled"] as const;
type ActivityItem = { title: string | null; kind: string; status: string; startedAt?: Date | null; createdAt: Date; completedAt?: Date | null; updatedAt?: Date };
export const subagentActivity = (items: ActivityItem[]): string[] => {
  const events = items.flatMap((item) => {
    const name = item.title ?? item.kind;
    const started = { at: (item.startedAt ?? item.createdAt).getTime(), line: `[pending] ${name}` };
    if (!(FINISHED_ITEM_STATUSES as readonly string[]).includes(item.status)) return [started];
    const ended = (item.completedAt ?? item.updatedAt ?? item.createdAt).getTime();
    return [started, { at: Math.max(ended, started.at), line: `[${item.status === "completed" ? "done" : "failed"}] ${name}` }];
  }).sort((left, right) => left.at - right.at);
  const lines: string[] = [];
  for (const { line } of events) if (lines.at(-1) !== line) lines.push(line);
  return lines.slice(-ACTIVITY_ENTRIES);
};

/** A browser task that names a site with known pitfalls carries that site's notes. */
export const subagentTaskContent = (input: TaskInput, type: SubagentType = input.subagent_type ?? "executor"): string =>
  type === "computerUse" ? withSiteDispatchNotes(input.prompt) : input.prompt;

/** A task or resume opens the worker's turn like a typed message: the reference's <timestamp> and <user_query>. */
export const subagentTaskWake = (input: TaskInput, type?: SubagentType) => ({
  content: subagentTaskContent(input, type),
});

const STEER_HEADER = "[Steering message from the parent agent that dispatched you]";

export const subagentSteerPrompt = (message: string): string =>
  [
    STEER_HEADER,
    message.trim(),
    "Take this into account and continue your task from where you are. Do not start over.",
  ].join("\n\n");

const withEarlierInput = (earlier: string, steer: string): string => (earlier.trim() ? `${earlier}\n\n${steer}` : steer);
/** A pending steer's content without its message, keeping undelivered input carried ahead of it. */
const withoutLatestSteer = (content: string): string => {
  const at = content.lastIndexOf(STEER_HEADER);
  return at < 0 ? content : content.slice(0, at).trimEnd();
};

export const botSubagentId = (id: string): string =>
  id.startsWith("sand-subagent-") ? id : `sand-subagent-${id}`;

export const outcomegoSubagentId = (id: string): string => id.replace(/^sand-subagent-/, "");

const agentIdLine = (id: string) =>
  `Agent ID: ${botSubagentId(id)} (can be used with the \`resume\` parameter to send a follow-up after it completes)`;

export const subagentBackgroundResult = (id: string): string =>
  `Subagent is running in the background. When you end your turn, you will be automatically sent the subagent's final response upon its completion, so do not wait for it - either end your turn or work on something else.\n\n${agentIdLine(id)}`;

const failedTaskMessage = (status: string, error: Prisma.JsonValue | null): string => {
  const message = error && typeof error === "object" && !Array.isArray(error) && typeof error.message === "string" ? error.message : undefined;
  return `Error: ${message ?? (status === "stopped" ? "The subagent was stopped before it finished." : "The subagent failed before it finished.")}`;
};

type SubagentDatabase = PrismaClient | Prisma.TransactionClient;

export const assertSubagentCapacity = async (
  parentBotId: string,
  type: SubagentType,
  database: SubagentDatabase
): Promise<void> => {
  if (type !== "computerUse") return;
  const activeComputerUse = await database.subagent.count({
    where: {
      parentBotId,
      subagentType: "computerUse",
      status: { in: [...ACTIVE_STATUSES] },
    },
  });
  if (activeComputerUse > 0) {
    throw new ApiError(
      409,
      "subagent_computer_in_use",
      "A computerUse subagent is already using the box's desktop. Only one can run at a time. Wait for it to finish (you're notified automatically), then dispatch another."
    );
  }
};

export class SubagentService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly messaging: AgentMessaging,
    private readonly runs: RunService,
    private readonly workspaceRoot: string,
    private readonly computerFetch: ComputerFetch,
    private readonly agentData: AgentDataStore
  ) {}

  /** As in the reference, every Task runs in the background whatever run_in_background says. */
  async task(context: ToolContext, input: TaskInput) {
    const nested = await this.prisma.subagent.findUnique({ where: { childBotId: context.botId } });
    if (nested) {
      throw new ApiError(403, "nested_subagent_forbidden", "Subagents cannot launch subagents");
    }
    const scope = `subagent-task:${context.botId}`;
    const requestHash = hashRequest(input);
    let receipt = await this.prisma.idempotencyRecord.findUnique({
      where: { scope_key: { scope, key: context.callId } },
    });
    if (receipt && receipt.requestHash !== requestHash) {
      throw new ApiError(409, "idempotency_conflict", "This Task call id was reused");
    }
    const replayId = this.receiptSubagentId(receipt?.response);
    let attempt = receipt ? await this.attemptForCall(context.botId, context.callId) : null;
    let subagent = attempt
      ? await this.owned(context.botId, attempt.subagentId)
      : replayId
        ? await this.owned(context.botId, replayId)
        : null;
    if (!subagent && receipt) {
      throw new ApiError(409, "request_in_progress", "This Task call is already being accepted");
    }
    // A dispatch that asks for steps only the parent can do says so in the result.
    const notice = parentOnlyDispatchNotice({ subagentType: input.subagent_type ?? (input.resume ? undefined : "executor"), prompt: input.prompt });
    const dispatched = (result: string) => (notice ? `${result}\n\n${notice}` : result);
    if (!receipt) {
      try {
        receipt = await this.prisma.idempotencyRecord.create({
          data: {
            scope,
            key: context.callId,
            requestHash,
            expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60_000),
          },
        });
      } catch (error) {
        if ((error as { code?: string }).code !== "P2002") throw error;
        throw new ApiError(409, "request_in_progress", "This Task call is already being accepted");
      }
    }
    if (!subagent) {
      try {
        const accepted = input.resume
          ? await this.resume(context, input)
          : await this.launch(context, input);
        subagent = accepted.subagent;
        attempt = accepted.attempt;
        await this.prisma.idempotencyRecord.update({
          where: { scope_key: { scope, key: context.callId } },
          data: {
            status: "completed",
            response: toJson({ subagentId: subagent.id, attemptId: accepted.attempt.id }),
          },
        });
      } catch (error) {
        await this.prisma.idempotencyRecord.deleteMany({
          where: { scope, key: context.callId, status: "processing" },
        });
        throw error;
      }
    }
    attempt ??= await this.attemptForCall(context.botId, context.callId);
    if (!attempt) {
      throw new ApiError(409, "subagent_attempt_missing", "This Task attempt is unavailable");
    }
    return dispatched(subagentBackgroundResult(subagent.id) + (subagent.requestRunId ? `\nParent request_run_id: ${subagent.requestRunId}. This is the original requested outcome, not just this scoped step; reconcile it with ReportRequestProgress.` : ""));
  }

  private receiptSubagentId(response: Prisma.JsonValue | null | undefined): string | null {
    return response &&
      typeof response === "object" &&
      !Array.isArray(response) &&
      typeof (response as Record<string, unknown>).subagentId === "string"
      ? ((response as Record<string, unknown>).subagentId as string)
      : null;
  }

  async check(parentBotId: string, input: CheckSubagentInput) {
    if (!input.subagent_id) {
      const running = await this.prisma.subagent.findMany({
        where: { parentBotId, status: { in: [...OPEN_STATUSES] } },
        orderBy: { createdAt: "asc" },
      });
      if (running.length === 0) return "No background subagents are running right now.";
      return { subagents: await Promise.all(running.map((subagent) => this.inspect(subagent))) };
    }
    const subagent = await this.runningOwned(parentBotId, input.subagent_id);
    if (typeof subagent === "string") return subagent;
    return this.inspect(subagent);
  }

  /**
   * As in the reference, a parent's message interrupts the running worker turn; the worker
   * then runs a new turn with the message. A message that arrives while that turn is still
   * waiting replaces it, as the reference keeps only the latest pending one. Input the cut-off
   * turn never delivered to the model (the task itself, early on) goes ahead of the message.
   */
  async message(parentBotId: string, callId: string, input: MessageSubagentInput) {
    const subagent = await this.runningOwned(parentBotId, input.subagent_id);
    if (typeof subagent === "string") return subagent;
    const currentRunId = subagent.currentRunId;
    if (subagent.status !== "running" || !currentRunId) return this.noRunningSubagentMessage(parentBotId, input.subagent_id);
    const steer = subagentSteerPrompt(input.message);
    const dispatch = await this.prisma.$transaction(async (tx) => {
      // Serialized with the worker's claim, so a pending turn is never rewritten after the worker read it.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`bot-run-claim:${subagent.childBotId}`}))`;
      const receiptScope = `subagent-steer:${subagent.id}`;
      const requestHash = hashRequest(input);
      const receipt = await tx.idempotencyRecord.findUnique({ where: { scope_key: { scope: receiptScope, key: callId } } });
      if (receipt) {
        if (receipt.requestHash !== requestHash) throw new ApiError(409, "idempotency_conflict", "This steering call id was reused for different instructions");
        return receipt.response as { runId: string; interruptRunId: string | null };
      }
      const run = await tx.run.findUnique({ where: { id: currentRunId } });
      if (!run || !["queued", "running"].includes(run.status)) return null;
      const attempt = await tx.subagentAttempt.findUnique({ where: { childRunId: run.id } });
      if (!attempt) return null;
      // Locks the row against a racing completion; a worker that finished or moved on gets nothing.
      const current = await tx.subagent.updateMany({ where: { id: subagent.id, currentRunId: run.id, status: "running" }, data: { currentRunId: run.id } });
      if (current.count === 0) return null;
      const persistScope = async (nextRunId: string) => {
        const row = await tx.subagent.findUniqueOrThrow({ where: { id: subagent.id } });
        const updates = taskScopeUpdates(row.scopeUpdates);
        if (!updates.some(update => update.callId === callId)) {
          updates.push({ callId, runId: nextRunId, message: input.message.trim() });
        }
        if (JSON.stringify(updates).length > 64000) throw new ApiError(409, "task_scope_full", "The steering history is full. Stop and start a fresh task with its complete current approved scope and limits before adding more instructions.");
        const previous = taskProgress(row.progress);
        const progress = { ...(previous?.remaining.length ? previous : initialTaskProgress(nextRunId)), state: "working" as const, runId: nextRunId, revision: row.progressRevision + 1, reconciliationRequired: true, nextAction: "Apply the newest parent steering and reconcile remaining work within the updated scope." };
        delete progress.checkAt; delete progress.blockSource; delete progress.toolError;
        await tx.subagent.update({ where: { id: row.id }, data: { scopeUpdates: toJson(updates), nextCheckAt: null, progress: toJson(progress), progressRevision: progress.revision } });
      };
      const accepted = async (runId: string, interruptRunId: string | null) => {
        await appendEvent(tx, "subagent.message_accepted", subagent.id, { parentBotId, subagentId: subagent.id, runId, interruptedRunId: interruptRunId, callId });
        const response = { runId, interruptRunId };
        await tx.idempotencyRecord.create({ data: { scope: receiptScope, key: callId, requestHash, status: "completed", response, expiresAt: new Date(Date.now() + 30 * 86400_000) } });
        return response;
      };
      const undelivered = run.inputDeliveredAt ? null : await tx.inboxEvent.findFirst({ where: { runId: run.id } });
      const payload = (undelivered?.payload ?? {}) as Record<string, unknown> & { content?: unknown; messageId?: unknown };
      const earlier = typeof payload.content === "string" ? payload.content : "";
      if (undelivered?.type === "subagent.steer" && undelivered.status === "pending") {
        const content = withEarlierInput(withoutLatestSteer(earlier), steer);
        const replaced = await tx.inboxEvent.updateMany({ where: { id: undelivered.id, status: "pending" }, data: { payload: { ...payload, content } as Prisma.InputJsonObject } });
        if (replaced.count > 0) {
          // The child's transcript shows the message the model gets.
          if (typeof payload.messageId === "string") await tx.message.update({ where: { id: payload.messageId }, data: { content } });
          await persistScope(run.id);
          return accepted(run.id, null);
        }
      }
      const channelId = run.channelId;
      if (!channelId) return null;
      const wake = await this.messaging.enqueueWake(tx, {
        botId: subagent.childBotId,
        channelId,
        origin: "agent",
        type: "subagent.steer",
        content: withEarlierInput(earlier, steer),
        wrapUserContent: false,
        clientId: `subagent-steer:${callId}`,
        priority: 350,
      });
      await tx.subagentAttempt.update({ where: { id: attempt.id }, data: { childRunId: wake.run.id } });
      await tx.subagent.update({ where: { id: subagent.id }, data: { currentRunId: wake.run.id } });
      await persistScope(wake.run.id);
      return accepted(wake.run.id, run.id);
    });
    if (!dispatch) return this.noRunningSubagentMessage(parentBotId, input.subagent_id);
    if (dispatch.interruptRunId) await this.interruptForMessage(dispatch.interruptRunId);
    return { delivered: true, subagent_id: botSubagentId(subagent.id), run_id: dispatch.runId };
  }

  /** Advisory background-shell flag; derivation failure reads as unknown, never as clean or as a failed stop. */
  private async backgroundWorkPending(runId: string): Promise<boolean> {
    try {
      return await this.runs.backgroundWorkPendingFor(runId);
    } catch {
      return true;
    }
  }

  /** The worker turn a parent's message superseded stops; its cut-off calls say they were interrupted. */
  private async interruptForMessage(runId: string): Promise<void> {
    const run = await this.prisma.run.findUnique({ where: { id: runId }, select: { status: true } });
    if (run?.status === "running")
      await this.computerFetch(COMPUTER_API_PATHS.turnCancel(runId), {
        method: "POST",
        body: JSON.stringify({ reason: "parent_message", recovery: true }),
      }).catch(() => undefined);
    await this.prisma.run.updateMany({
      where: { id: runId, status: { in: ["queued", "running"] } },
      data: { status: "cancelled", error: { code: "superseded_by_parent", message: "Steering message from the parent agent." } },
    });
  }

  /**
   * The user stopping a run, as the reference's agent-run interrupt: a worker's turn stops that
   * worker (its shells end and it won't report back, as with StopSubagent). An active bot turn
   * stops all its subagents; a finished turn stops workers owned by its original request.
   */
  stopRun = (runId: string) =>
    serviceEffect(async (): Promise<RunCancelView> => {
      const run = await this.prisma.run.findUnique({ where: { id: runId }, select: { botId: true, origin: true, outcomeWorkItemId: true, status: true, error: true, completedAt: true, requestStoppedAt: true, deliveryId: true,
        inboxEvents: { take: 1, select: { payload: true, type: true, status: true } } } });
      if (!run) throw new ApiError(404, "run_not_found", "Run not found");
      if (run.origin === "outcome" && !run.outcomeWorkItemId)
        throw new ApiError(409, "request_context_inactive", "The Outcome run has no active work-item context");
      if (run.outcomeWorkItemId) {
        if (!this.runs.cancelOutcomeWorkItems)
          throw new ApiError(503, "outcome_stop_incomplete", "Outcome run-group cancellation is not configured", { retryable: true });
        await Effect.runPromise(this.runs.cancelOutcomeWorkItems([run.outcomeWorkItemId]));
        return {
          ok: true as const,
          status: (await this.prisma.run.findUnique({ where: { id: runId }, select: { status: true } }))?.status ?? "cancelled",
          // Derived for this run; other runs of the group may hold their own.
          backgroundWorkPending: await this.backgroundWorkPending(runId),
        };
      }
      const callId = `user-stop:${runId}`;
      const worker = await this.prisma.subagent.findFirst({
        where: { childBotId: run.botId, currentRunId: runId, status: { in: [...OPEN_STATUSES] } },
      });
      if (worker) {
        await this.stopOne(worker.parentBotId, callId, worker, 0, true);
        const current = await this.prisma.run.findUnique({ where: { id: runId }, select: { status: true } });
        return {
          ok: true as const,
          status: current?.status ?? "cancelled",
          backgroundWorkPending: await this.backgroundWorkPending(runId),
        };
      }
      await this.prisma.$transaction(tx => stopRequestProgress(tx, run.botId, ["queued", "running"].includes(run.status) ? undefined : runId));
      const userCancelled = run.error && typeof run.error === "object" && !Array.isArray(run.error) &&
        (run.error as { code?: unknown }).code === "cancelled_by_user";
      const stoppedAt = run.status === "cancelled" && userCancelled ? run.completedAt ?? run.requestStoppedAt : null;
      const payload = run.inboxEvents[0]?.payload as { taskContextRunId?: string; automationContextRunId?: string } | undefined;
      const handoff = run.inboxEvents.some(event => event.type === "automation.wake_parent")
        ? await this.prisma.automationResult.findUnique({ where: { wakeRunId: runId }, select: { runId: true } }) : null;
      const requestRunId = payload?.taskContextRunId ?? payload?.automationContextRunId ?? handoff?.runId ?? runId;
      // A retry after a partial stop still owns its old workers, but must not
      // cancel a worker attached to a fresh request after the failed attempt.
      // A finished model turn may still own live delegated work. Stop that
      // request's workers too, without reaching independent sibling requests.
      const workerScope: Prisma.SubagentWhereInput = ["queued", "running"].includes(run.status) ? {}
        : stoppedAt ? { OR: [{ parentRunId: { in: [runId, requestRunId] } }, { requestRunId }, { requestRun: { requestStoppedAt: { lte: stoppedAt } } }] }
        : { OR: [{ parentRunId: { in: [runId, requestRunId] } }, { requestRunId }] };
      // A transport failure stopping the parent must not leave its workers
      // untouched or delay their stop, and child failures must reach the caller.
      const [cancellation, workers] = await Promise.all([
        Effect.runPromise(this.runs.cancel(runId)).then(
          result => ({ ok: true as const, result }),
          error => ({ ok: false as const, error }),
        ),
        this.stopRunningSubagents(run.botId, callId, workerScope, true),
      ]);
      if (workers.some(worker => worker.outcome === "failed"))
        throw new ApiError(503, "bot_stop_incomplete", "Some work could not be stopped. Try Stop again.");
      // Stopping one group member ("stop current bot") must let the round
      // relay to the next member: the queue behind it is untouched. A live
      // turn's worker settles its delivery and advances the round itself,
      // but a run fenced before dispatch (queued, or running yet never
      // accepted by the computer) has no worker left to do that — its inbox
      // is already completed by the fence — so settle the delivery here or
      // the round stalls until a restart recovers it. Idempotent: a repeat
      // stop after a crash between fence and settlement lands here too, and
      // completing an already-terminal delivery only re-checks the round.
      const settleStoppedGroupDelivery = async (status: string) => {
        if (status !== "cancelled" || !run.deliveryId) return;
        const current = await this.prisma.run.findUnique({
          where: { id: runId },
          select: { status: true, inboxEvents: { take: 1, select: { status: true } } },
        });
        if (current?.status !== "cancelled") return;
        if (current.inboxEvents[0]?.status !== "completed") return;
        await this.messaging.completeDelivery(
          run.deliveryId,
          "failed",
          { code: "cancelled_by_user", message: "The user stopped this turn" },
          runId
        );
      };
      if (!cancellation.ok) {
        const current = await this.prisma.run.findUnique({ where: { id: runId }, select: { status: true } });
        if (current && ["completed", "failed", "cancelled", "interrupted"].includes(current.status)) {
          await settleStoppedGroupDelivery(current.status);
          return {
            ok: true as const,
            status: current.status,
            backgroundWorkPending: await this.backgroundWorkPending(runId),
          };
        }
        throw cancellation.error;
      }
      await settleStoppedGroupDelivery(cancellation.result.status);
      return cancellation.result;
    });

  /**
   * The reference's escape from a pending update: every turn the bot has queued or running stops
   * as the user's stop above, then every subagent it still has running, so nothing reports back
   * or is redone. Nothing is posted to the chat.
   */
  stopBot = (botId: string) =>
    serviceEffect(async () => {
      const bot = await this.prisma.bot.findUnique({ where: { id: botId }, select: { id: true } });
      if (!bot) throw new ApiError(404, "bot_not_found", "Bot not found");
      const runs = await this.prisma.run.findMany({
        where: { botId, status: { in: ["queued", "running"] } },
        select: { id: true, outcomeWorkItemId: true },
        orderBy: { createdAt: "asc" },
      });
      // A completed turn can still own commands. Fence its WorkItem before late callbacks arrive.
      const outcomeItems = await this.prisma.outcomeWorkItem.findMany({
        where: { botId, executorType: "agent", status: { notIn: ["completed", "failed"] } },
        select: { id: true },
      });
      const outcomeStop = outcomeItems.length
        ? this.runs.cancelOutcomeWorkItems
          ? Effect.runPromise(this.runs.cancelOutcomeWorkItems(outcomeItems.map(item => item.id)))
          : Promise.reject(new ApiError(503, "outcome_stop_incomplete", "Outcome run-group cancellation is not configured", { retryable: true }))
        : Promise.resolve();
      const outcomeStopped = await outcomeStop.then(() => true, () => false);
      const stopped = await Promise.allSettled([
        ...runs.filter(run => !run.outcomeWorkItemId).map(run => Effect.runPromise(this.stopRun(run.id))),
      ]);
      const requests = await this.prisma.$transaction(tx => stopRequestProgress(tx, botId));
      const workers = await this.stopRunningSubagents(botId, `user-stop:bot:${botId}`);
      // Stop is best effort across all targets, but success must not hide a
      // failed cancellation. A turn that finished during the attempt is fine.
      const remaining = runs.length ? await this.prisma.run.count({
        where: { id: { in: runs.map(run => run.id) }, status: { in: ["queued", "running"] } },
      }) : 0;
      if (remaining || !outcomeStopped || stopped.some(result => result.status === "rejected") || workers.some(worker => worker.outcome === "failed"))
        throw new ApiError(503, "bot_stop_incomplete", "Some work could not be stopped. Try Stop again.");
      return { hadActiveRun: runs.length > 0 || outcomeItems.length > 0 || workers.length > 0 || requests > 0 };
    });

  /**
   * The user stops a group channel's running round chains as a whole: the
   * durable fence skips every unfinished delivery first, so no member relays
   * after the stop, then each member run's turn is cancelled on the computer
   * and its subagents are stopped with it, including members that had
   * already finished. Concurrent root chains all stop; a root that is only
   * queued is preserved, except queued coordinated delegation/summary
   * rounds, which fence with the running chains so handed-out work cannot
   * start (or be summarised) after the stop — and the fence terminates
   * those delegations' subtasks and parent in the same transaction instead
   * of waking the coordinator. When `expectedRunIds` names runs that are no
   * longer in a running chain or queued delegation, the stop is stale and
   * fences nothing, so a late stop cannot kill a newer reply. Idempotent:
   * with nothing running
   * it returns an empty stopped list, after finishing any earlier stop that
   * only partially landed. A turn cancel the computer does not acknowledge
   * (other than the turn already being gone there) fails the stop with a
   * retryable 503 instead of reporting a stop that did not happen; the
   * fence is already durable, and a repeat stop re-sends the cancel.
   */
  stopChannelRound = (channelId: string, expectedRunIds?: readonly string[]) =>
    serviceEffect(async (): Promise<ChannelRoundStopView> => {
      const expected = [...new Set((expectedRunIds ?? []).filter((runId) => runId))];
      const result = await this.prisma.$transaction(async (tx) => {
        const channel = await tx.channel.findUnique({
          where: { id: channelId },
          select: { kind: true, archivedAt: true },
        });
        if (!channel || channel.kind !== "group" || channel.archivedAt)
          throw new ApiError(404, "group_not_found", "Active group not found");
        return stopGroupRoundChain(tx, channelId, expected.length ? expected : undefined);
      });
      if (result.outcome === "stale") {
        // Finish the earlier stop the client meant, without touching the
        // newer chain that is running now.
        const retry = await this.retryStoppedRounds(channelId, new Set(expected));
        if (retry.failed) throw roundStopIncomplete();
        return {
          ok: true,
          stoppedRunIds: [],
          backgroundWorkPending: retry.backgroundWorkPending,
          stale: true,
        };
      }
      if (result.outcome === "none") {
        const retry = await this.retryStoppedRounds(
          channelId,
          expected.length ? new Set(expected) : undefined
        );
        if (retry.failed) throw roundStopIncomplete();
        return {
          ok: true,
          stoppedRunIds: [],
          backgroundWorkPending: retry.backgroundWorkPending,
          // The runs the client meant are neither running nor in a recent
          // stopped round: that stop already landed or never applied here.
          ...(expected.length && !retry.matched ? { stale: true } : {}),
        };
      }
      const { chain } = result;
      const finished = await this.finishStoppedRuns(chain.memberRunIds);
      // An earlier stop in this channel may also have landed only partially;
      // finish it in the same attempt rather than leaving it for a later one.
      const retry = await this.retryStoppedRounds(channelId, undefined, new Set(chain.roundIds));
      if (finished.failed || retry.failed) throw roundStopIncomplete();
      return {
        ok: true,
        stoppedRunIds: chain.stoppedRunIds,
        backgroundWorkPending: finished.backgroundWorkPending || retry.backgroundWorkPending,
      };
    });

  /**
   * Cancels each run's turn on the computer and stops the subagents it owns.
   * Every run is attempted even when another fails; `failed` reports whether
   * any turn cancel or subagent stop did not land, so the caller can answer
   * a retryable 503 instead of a false success.
   */
  private async finishStoppedRuns(
    runIds: readonly string[]
  ): Promise<{ backgroundWorkPending: boolean; failed: boolean }> {
    const unique = [...new Set(runIds)];
    if (!unique.length) return { backgroundWorkPending: false, failed: false };
    const cancels = await Promise.allSettled(
      // Routed to each run's own computer: a member on a non-default
      // computer or behind a relay must still hear the cancel, and an
      // unreachable target fails the stop instead of faking success.
      unique.map((runId) => this.runs.cancelTurnForRun(runId))
    );
    const stops = await Promise.allSettled(
      unique.map((runId) => Effect.runPromise(this.stopRun(runId)))
    );
    return {
      backgroundWorkPending: stops.some(
        (stop) => stop.status === "fulfilled" && stop.value.backgroundWorkPending
      ),
      failed:
        cancels.some((cancel) => cancel.status === "rejected") ||
        stops.some((stop) => stop.status === "rejected"),
    };
  }

  /**
   * A round stop that fenced the round but failed cancelling a turn or
   * stopping a subagent leaves no running round to find on retry; the
   * durable stopped events name the member runs, so a repeat stop finishes
   * that work instead of reporting success. All recent stopped rounds are
   * retried, not only the latest, bounded to the newest 20 events within
   * 24 hours. When `onlyRunIds` is given, only events naming one of those
   * runs are retried, so a stale stop finishes its own round and no other.
   */
  private async retryStoppedRounds(
    channelId: string,
    onlyRunIds?: ReadonlySet<string>,
    excludeRoundIds?: ReadonlySet<string>
  ): Promise<{ backgroundWorkPending: boolean; failed: boolean; matched: boolean }> {
    const events = await this.prisma.event.findMany({
      where: {
        topic: "channel.round.stopped",
        payload: { path: ["channelId"], equals: channelId },
        createdAt: { gte: new Date(Date.now() - 24 * 60 * 60_000) },
      },
      orderBy: { sequence: "desc" },
      take: 20,
      select: { payload: true },
    });
    const runIds = new Set<string>();
    let matched = false;
    for (const event of events) {
      const payload = event.payload as {
        channelId?: unknown;
        roundId?: unknown;
        stoppedRunIds?: unknown;
        memberRunIds?: unknown;
      } | null;
      if (!payload || payload.channelId !== channelId) continue;
      if (typeof payload.roundId === "string" && excludeRoundIds?.has(payload.roundId)) continue;
      const named = [payload.memberRunIds, payload.stoppedRunIds].flatMap((value) =>
        Array.isArray(value)
          ? value.filter((runId): runId is string => typeof runId === "string")
          : []
      );
      if (onlyRunIds && !named.some((runId) => onlyRunIds.has(runId))) continue;
      matched = true;
      for (const runId of named) runIds.add(runId);
    }
    if (!runIds.size) return { backgroundWorkPending: false, failed: false, matched };
    const finished = await this.finishStoppedRuns([...runIds]);
    return { ...finished, matched };
  }

  /**
   * The bots with work in progress, longest-running first, which an update waits for. A subagent's
   * turn counts for the bot that launched it, as the user can only stop that bot. Parked work (a
   * subagent waiting on the user or a later check, or a request's next check) is durable across a
   * restart and resumes from the database, so it never holds an update.
   */
  busyBots = () =>
    serviceEffect(async (): Promise<BusyBotsView> => {
      const [runs, subagents] = await Promise.all([
        this.prisma.run.findMany({
          where: { status: { in: ["queued", "running"] } },
          select: { id: true, botId: true },
          orderBy: { createdAt: "asc" },
        }),
        this.prisma.subagent.findMany({
          where: { status: { in: [...ACTIVE_STATUSES] } },
          select: { childBotId: true },
          orderBy: { createdAt: "asc" },
        }),
      ]);
      const parentOf = new Map<string, string>();
      let unresolved = [...new Set([...runs.map((run) => run.botId), ...subagents.map((row) => row.childBotId)])];
      while (unresolved.length > 0) {
        const links = await this.prisma.subagent.findMany({
          where: { childBotId: { in: unresolved } },
          select: { childBotId: true, parentBotId: true },
        });
        for (const link of links) parentOf.set(link.childBotId, link.parentBotId);
        unresolved = links.map((link) => link.parentBotId).filter((id) => !parentOf.has(id));
      }
      const root = (botId: string) => {
        let id = botId;
        for (let depth = 0; parentOf.has(id) && depth < 16; depth++) id = parentOf.get(id)!;
        return id;
      };
      const runIds = new Map<string, string[]>();
      for (const run of runs) runIds.set(root(run.botId), [...(runIds.get(root(run.botId)) ?? []), run.id]);
      for (const row of subagents) if (!runIds.has(root(row.childBotId))) runIds.set(root(row.childBotId), []);
      const names = new Map(
        (await this.prisma.bot.findMany({ where: { id: { in: [...runIds.keys()] } }, select: { id: true, name: true } }))
          .map((bot) => [bot.id, bot.name]),
      );
      return {
        bots: [...runIds].map(([botId, ids]) => ({ botId, name: names.get(botId) ?? "", runIds: ids })),
      };
    });

  async stop(parentBotId: string, callId: string, input: StopSubagentInput, callerRunId?: string) {
    const caller = callerRunId ? await this.prisma.run.findUnique({ where: { id: callerRunId } }) : null;
    if (callerRunId && (!caller || caller.botId !== parentBotId))
      throw new ApiError(409, "request_context_inactive", "The request context is no longer active");
    if (caller?.origin === "outcome" && !caller.outcomeWorkItemId)
      throw new ApiError(409, "request_context_inactive", "The Outcome run has no active work-item context");
    const family = caller?.outcomeWorkItemId
      ? await this.prisma.run.findMany({ where: { botId: parentBotId, outcomeWorkItemId: caller.outcomeWorkItemId }, select: { id: true } })
      : null;
    if (input.all === true) return this.stopAll(parentBotId, callId, family?.map(run => run.id));
    const subagent = await this.runningOwned(parentBotId, input.subagent_id);
    if (typeof subagent === "string") return subagent;
    if (family && !family.some(run => run.id === subagent.parentRunId))
      return this.noRunningSubagentMessage(parentBotId, input.subagent_id);
    if (callerRunId && !family && (await this.outcomeOwnedParentRuns([subagent])).size)
      return this.noRunningSubagentMessage(parentBotId, input.subagent_id);
    const result = await this.stopOne(parentBotId, callId, subagent, 0, !!callerRunId);
    // A subagent that finished before the stop reached it is no longer running.
    return result.stopped || (ACTIVE_STATUSES as readonly string[]).includes(result.status) ? result : this.noRunningSubagentMessage(parentBotId, input.subagent_id);
  }

  /** Stop each running subagent on its own, so one failure never hides or blocks the others. */
  private async stopAll(parentBotId: string, callId: string, outcomeRunIds?: string[]) {
    if (outcomeRunIds) {
      const outcomes = await this.stopRunningSubagents(parentBotId, callId, { parentRunId: { in: outcomeRunIds } });
      const of = (outcome: string) => outcomes.filter(entry => entry.outcome === outcome).map(({ outcome: _, ...entry }) => entry);
      return { stopped_all: true, stopped: of("stopped"), already_finished: of("finished"), failed: of("failed"), delegated: [] };
    }
    await this.prisma.$transaction(tx => stopRequestProgress(tx, parentBotId));
    const [outcomes, delegated] = await Promise.all([this.stopRunningSubagents(parentBotId, callId, {}, true), this.stopDelegatedWork(parentBotId, callId)]);
    const of = (outcome: string) => outcomes.filter((entry) => entry.outcome === outcome).map(({ outcome: _, ...entry }) => entry);
    return { stopped_all: true, stopped: of("stopped"), already_finished: of("finished"), failed: of("failed"), delegated };
  }

  /** Stop every open subagent owned by one tracked request (both active and waiting workers). */
  async stopRequestWorkers(parentBotId: string, requestRunId: string, callId: string): Promise<number> {
    const outcomes = await this.stopRunningSubagents(parentBotId, callId, { requestRunId }, true);
    if (outcomes.some((entry) => entry.outcome === "failed"))
      throw new ApiError(503, "request_stop_incomplete", "Some workers for this request could not be stopped. Try again.", { retryable: true });
    return outcomes.filter((entry) => entry.outcome === "stopped").length;
  }

  private async outcomeOwnedParentRuns(workers: readonly { parentRunId: string; requestRunId?: string | null }[]) {
    const ids = [...new Set(workers.flatMap(worker => [worker.parentRunId, ...(worker.requestRunId ? [worker.requestRunId] : [])]))];
    if (!ids.length) return new Set<string>();
    const runs = await this.prisma.run.findMany({
      where: { id: { in: ids }, OR: [{ origin: "outcome" }, { outcomeWorkItemId: { not: null } }] },
      select: { id: true },
    });
    return new Set(runs.map(run => run.id));
  }

  private async stopRunningSubagents(parentBotId: string, callId: string, scope: Prisma.SubagentWhereInput = {}, excludeOutcome = false) {
    const running = await this.prisma.subagent.findMany({
      where: { ...scope, parentBotId, status: { in: [...OPEN_STATUSES] } },
      orderBy: { createdAt: "asc" },
    });
    const protectedRuns = excludeOutcome ? await this.outcomeOwnedParentRuns(running) : new Set<string>();
    return Promise.all(running.filter(worker => !protectedRuns.has(worker.parentRunId) && !(worker.requestRunId && protectedRuns.has(worker.requestRunId))).map(async (subagent) => {
      const summary = { subagent_id: botSubagentId(subagent.id), subagent_type: subagent.subagentType, title: subagentTitle(subagent.prompt) };
      try {
        const result = await this.stopOne(parentBotId, callId, subagent, 0, excludeOutcome || Object.keys(scope).length > 0);
        if (result.stopped) return { ...summary, outcome: "stopped" as const };
        return (ACTIVE_STATUSES as readonly string[]).includes(result.status)
          ? { ...summary, outcome: "failed" as const, error: "it started a new attempt while the stop was in flight" }
          : { ...summary, outcome: "finished" as const };
      } catch (error) {
        return { ...summary, outcome: "failed" as const, error: error instanceof Error ? error.message : String(error) };
      }
    }));
  }

  /**
   * Peers this agent handed work to with a priority message in the last day: a turn that message
   * started and is still going is cancelled, with the subagents it dispatched; any other peer is idle.
   */
  private async stopDelegatedWork(parentBotId: string, callId: string) {
    const sent = await this.prisma.channelMessage.findMany({
      where: { senderBotId: parentBotId, clientId: { startsWith: A2A_OUTGOING_PREFIX }, createdAt: { gte: new Date(Date.now() - DELEGATED_WORK_WINDOW_MS) } },
      select: { clientId: true, metadata: true },
      orderBy: { createdAt: "desc" },
    });
    const handoffs = sent.flatMap(({ clientId, metadata }) => {
      const peer = (metadata as { toAgent?: { id?: unknown; name?: unknown } } | null)?.toAgent;
      return clientId && typeof peer?.id === "string"
        ? [{ key: `agent:${clientId.slice(A2A_OUTGOING_PREFIX.length)}:${peer.id}`, id: peer.id, name: typeof peer.name === "string" ? peer.name : peer.id }]
        : [];
    });
    if (!handoffs.length) return [];
    // A priority message's wake carries the urgent priority and starts the peer's turn on it; a
    // turn a typed message cut off runs again under `<key>:redrive:N`, and the newest one counts.
    const wakes = await this.prisma.inboxEvent.findMany({
      where: {
        OR: handoffs.flatMap(({ key }) => [{ idempotencyKey: key }, { idempotencyKey: { startsWith: `${key}:redrive:` } }]),
        priority: PRIORITY.urgentAgent,
      },
      select: { idempotencyKey: true, runId: true },
      orderBy: { createdAt: "desc" },
    });
    const peers = new Map<string, { id: string; name: string; runId: string | null }>();
    for (const handoff of handoffs) {
      const wake = wakes.find(({ idempotencyKey: key }) => key === handoff.key || key?.startsWith(`${handoff.key}:redrive:`));
      if (wake && !peers.has(handoff.id)) peers.set(handoff.id, { id: handoff.id, name: handoff.name, runId: wake.runId });
    }
    return Promise.all([...peers.values()].map(async (peer) => {
      const run = peer.runId ? await this.prisma.run.findUnique({ where: { id: peer.runId }, select: { status: true } }) : null;
      if (!peer.runId || !run || !["queued", "running"].includes(run.status)) return { id: peer.id, name: peer.name, result: "not_running" as const };
      try {
        await Effect.runPromise(this.runs.cancel(peer.runId));
        const dispatched = await this.prisma.subagent.findMany({ where: { parentBotId: peer.id, parentRunId: peer.runId, status: { in: [...OPEN_STATUSES] } } });
        await Promise.all(dispatched.map((subagent) => this.stopOne(peer.id, callId, subagent)));
        return { id: peer.id, name: peer.name, result: "stopped" as const };
      } catch (error) {
        return { id: peer.id, name: peer.name, result: "failed" as const, detail: error instanceof Error ? error.message : String(error) };
      }
    }));
  }

  private async stopOne(parentBotId: string, callId: string, subagent: Awaited<ReturnType<SubagentService["owned"]>>, continuationRace = 0, protectBinding = false): Promise<{ stopped: boolean; subagent_id: string; status: string }> {
    if (protectBinding) {
      return this.prisma.$transaction(async tx => {
        // Resume/Task holds this same parent lifecycle lock through rebinding.
        // Keep it until cancellation effects finish so a fresh owner cannot inherit them.
        await lockAgentLifecycle(tx, parentBotId);
        const current = await tx.subagent.findUnique({ where: { id: subagent.id } });
        if (!current || current.parentBotId !== parentBotId || current.parentRunId !== subagent.parentRunId || current.requestRunId !== subagent.requestRunId)
          return { stopped: false, subagent_id: botSubagentId(subagent.id), status: "unavailable" };
        return this.stopOne(parentBotId, callId, current, continuationRace);
      }, { timeout: 30_000 });
    }
    if (subagent.currentRunId) {
      try {
        await Effect.runPromise(this.runs.cancel(subagent.currentRunId));
      } catch (error) {
        // A completed run can race cancellation. Transport failures for a live
        // run must remain failures so the caller can retry the same worker.
        const run = await this.prisma.run.findUnique({ where: { id: subagent.currentRunId } });
        if (!run || !["completed", "failed", "cancelled", "interrupted"].includes(run.status)) throw error;
      }
    }
    // Before the stop is recorded, so a failure leaves it running and retryable.
    await stopSubagentShells(this.computerFetch, subagent.childBotId);
    const stopped = await this.prisma.$transaction(async (tx) => {
      const stoppedAt = new Date();
      const updated = await tx.subagent.updateMany({
        where: {
          id: subagent.id,
          currentRunId: subagent.currentRunId,
          status: { in: [...OPEN_STATUSES] },
        },
        data: { status: "stopped", stoppedAt, completedAt: stoppedAt, nextCheckAt: null },
      });
      // Do not overwrite completion or a new attempt that began while the
      // cancellation request was in flight.
      if (updated.count === 0) return false;
      const latest = await tx.subagent.findUnique({ where: { id: subagent.id }, select: { progressRevision: true } });
      if (latest && latest.progressRevision > 0) {
        const progressWakes = await tx.inboxEvent.findMany({ where: { status: "pending", idempotencyKey: { startsWith: `task-progress:${subagent.id}:` } }, select: { runId: true } });
        await tx.run.updateMany({ where: { id: { in: progressWakes.map(w => w.runId) }, status: "queued" }, data: { status: "cancelled", completedAt: stoppedAt } });
        await tx.inboxEvent.updateMany({ where: { status: "pending", idempotencyKey: { startsWith: `task-progress:${subagent.id}:` } }, data: { status: "completed", completedAt: stoppedAt } });
      }

      if (subagent.currentRunId) {
        await tx.subagentAttempt.updateMany({
          where: {
            subagentId: subagent.id,
            childRunId: subagent.currentRunId,
            status: { in: ["provisioning", "queued", "running", "waiting"] },
          },
          data: { status: "stopped", stoppedAt, completedAt: stoppedAt },
        });
      }
      await appendEvent(tx, "subagent.stopped", subagent.id, {
        parentBotId,
        subagentId: subagent.id,
        runId: subagent.currentRunId,
        callId,
      });
      return true;
    });
    if (!stopped) {
      const current = await this.prisma.subagent.findUnique({ where: { id: subagent.id } });
      // The worker may record the cancelled turn as stopped before this transaction does.
      if (current && subagent.parentRunId && continuationRace < 3 && current.currentRunId !== subagent.currentRunId && current.parentRunId === subagent.parentRunId && OPEN_STATUSES.includes(current.status as typeof OPEN_STATUSES[number]))
        return this.stopOne(parentBotId, callId, current, continuationRace + 1);
      if (current?.status === "stopped" && current.currentRunId === subagent.currentRunId)
        return { stopped: true, subagent_id: botSubagentId(subagent.id), status: "stopped" };
      return { stopped: false, subagent_id: botSubagentId(subagent.id), status: current?.status ?? "unavailable" };
    }
    return { stopped: true, subagent_id: botSubagentId(subagent.id), status: "stopped" };
  }

  private async launch(context: ToolContext, input: TaskInput, restoredId?: string) {
    const enterpriseManaged = isEnterpriseModelManaged();
    const [configuredInference, currentConfig, parentRun] = await Promise.all([
      this.agentData.loadInferenceSettings(enterpriseManaged ? { allowUnconfigured: true } : undefined),
      this.agentData.loadTaskConfiguration(),
      this.prisma.run.findUnique({ where: { id: context.runId } }),
    ]);
    const config = parentRun?.taskConfiguration ? parseTaskConfiguration(parentRun.taskConfiguration) : currentConfig;
    const type = input.subagent_type ?? "executor";
    if (type === "computerUse" && config.graphicalAvailable === false)
      throw new ApiError(409, "graphical_worker_unavailable", "Browser and desktop workers are unavailable on this computer.");
    let selectedInference;
    if (enterpriseManaged) {
      selectedInference = {
        providerId: "hub-managed",
        modelId: type === "computerUse" ? "automation" : "chat",
        reasoning: parentRun?.inferenceReasoning
          ? normalizePiReasoningLevel(parentRun.inferenceReasoning)
          : configuredInference.reasoning,
      };
    } else {
      const inherited = { ...configuredInference,
        ...(parentRun?.inferenceProvider && parentRun.inferenceModel ? {
          providerId: parentRun.inferenceProvider, modelId: parentRun.inferenceModel,
          reasoning: parentRun.inferenceReasoning ? normalizePiReasoningLevel(parentRun.inferenceReasoning) : configuredInference.reasoning,
        } : {}),
      };
      try { selectedInference = taskInference(config, input, inherited); }
      catch (error) { throw new ApiError(400, "invalid_executor_profile", (error as Error).message); }
    }
    const selectedModel = formatPiModelRef(selectedInference);
    const parent = await this.prisma.bot.findUnique({ where: { id: context.botId } });
    if (!parent || parent.status !== "active") {
      throw new ApiError(409, "parent_not_active", "The parent agent is not active");
    }
    const subagentId =
      restoredId && /^[0-9a-f-]{36}$/i.test(restoredId) ? restoredId : crypto.randomUUID();
    const childBotId = crypto.randomUUID();
    const conversationId = crypto.randomUUID();
    const channelId = crypto.randomUUID();
    const name = input.description.trim() || "Background task";
    const directory = this.workspaceRoot;
    const outputPath = `/home/box/agent-data/agent-transcripts/${childBotId}/${childBotId}.jsonl`;
    const avatar = resolveBotAvatarMark({ agentId: childBotId });
    return this.prisma.$transaction(async (tx) => {
      await lockAgentLifecycle(tx, context.botId);
      const currentParent = await tx.bot.findUnique({ where: { id: context.botId }, select: { status: true } });
      if (currentParent?.status !== "active") {
        throw new ApiError(409, "parent_not_active", "The parent agent is not active");
      }
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('outcomego-subagent-capacity'))`;
      await assertSubagentCapacity(context.botId, type, tx);
      const requestRunId = await ensureRequestForTask(tx, context.botId, context.runId, input.request_run_id);
      await tx.bot.create({
        data: {
          id: childBotId,
          name,
          title: `Subagent (${type})`,
          description: `Background subagent owned by ${parent.name}`,
          icon: avatar.shape,
          color: avatar.color,
          notificationsEnabled: false,
          hiddenFromSidebar: true,
          defaultDirectory: directory,
          status: "provisioning",
          onboardingStatus: "skipped_by_user",
          onboardingCompletedAt: new Date(),
          ...(parent.spaceType === "enterprise"
            ? {
                spaceType: "enterprise" as const,
                enterpriseId: parent.enterpriseId,
                ownerUserId: parent.ownerUserId,
                ownershipEpoch: parent.ownershipEpoch,
              }
            : {}),
          conversation: { create: { id: conversationId } },
        },
      });
      await tx.channel.create({
        data: {
          id: channelId,
          kind: "bot_dm",
          name,
          directKey: `bot:${childBotId}`,
          members: { create: { botId: childBotId, ordinal: 0 } },
        },
      });
      const created = await tx.subagent.create({
        data: {
          id: subagentId,
          parentBotId: context.botId,
          childBotId,
          parentRunId: context.runId,
          requestRunId,
          parentChannelId: context.channelId,
          launchCallId: context.callId,
          description: name,
          prompt: input.prompt,
          subagentType: type,
          model: selectedModel,
          reasoning: selectedInference.reasoning,
          taskConfiguration: toJson(config),
          fileAttachments: (input.file_attachments ?? []) as Prisma.InputJsonValue,
          readOnly: input.read_only ?? false,
          outputPath,
        },
      });
      const wake = await this.messaging.enqueueWake(tx, {
        botId: childBotId,
        channelId,
        origin: "agent",
        type: "subagent.task",
        ...subagentTaskWake(input),
        clientId: `subagent:${subagentId}:initial`,
        priority: 350,
      });
      const updated = await tx.subagent.update({
        where: { id: created.id },
        data: { currentRunId: wake.run.id, progress: toJson(initialTaskProgress(wake.run.id)) },
      });
      const attempt = await tx.subagentAttempt.create({
        data: {
          subagentId,
          parentRunId: context.runId,
          parentChannelId: context.channelId,
          parentToolCallId: context.callId,
          childRunId: wake.run.id,
          description: name,
          prompt: input.prompt,
          fileAttachments: (input.file_attachments ?? []) as Prisma.InputJsonValue,
          status: "provisioning",
        },
      });
      await appendEvent(tx, "subagent.created", subagentId, {
        parentBotId: context.botId,
        parentRunId: context.runId,
        childBotId,
        runId: wake.run.id,
        type,
      });
      await this.messaging.boss.send(
        "bot-provision",
        { botId: childBotId },
        {
          db: fromPrisma(tx),
          retryLimit: 8,
          retryDelay: 2,
          retryBackoff: true,
          expireInSeconds: 3 * 60,
        }
      );
      return { subagent: updated, attempt };
    });
  }

  private async resume(context: ToolContext, input: TaskInput) {
    if (!input.resume) throw new ApiError(400, "resume_id_required", "resume is required");
    const restoredId = outcomegoSubagentId(input.resume);
    const subagent = await this.prisma.subagent.findFirst({
      where: { id: restoredId, parentBotId: context.botId },
    });
    if (!subagent) {
      return this.launch(context, { ...input, resume: undefined }, restoredId);
    }
    const type = Schema.decodeUnknownSync(SubagentType)(subagent.subagentType);
    if (input.subagent_type !== undefined && normalizeSubagentTypeName(input.subagent_type) !== normalizeSubagentTypeName(type)) {
      throw new ApiError(
        409,
        "subagent_type_mismatch",
        `Cannot resume a "${type}" subagent as "${input.subagent_type}". A resumed subagent keeps its type: omit \`subagent_type\` to resume this child, or start a new "${input.subagent_type}" subagent without \`resume\`.`
      );
    }
    if (["provisioning", "queued", "running"].includes(subagent.status)) {
      throw new ApiError(
        409,
        "subagent_not_resumable",
        "That background subagent is still running, so it can't be resumed yet. You're notified automatically when it finishes. To act on it while it runs, use MessageSubagent to send it an instruction or StopSubagent to abort it (CheckSubagent shows how it's doing)."
      );
    }
    return this.prisma.$transaction(async (tx) => {
      await lockAgentLifecycle(tx, context.botId);
      const currentParent = await tx.bot.findUnique({ where: { id: context.botId }, select: { status: true } });
      if (currentParent?.status !== "active") {
        throw new ApiError(409, "parent_not_active", "The parent agent is not active");
      }
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('outcomego-subagent-capacity'))`;
      await assertSubagentCapacity(context.botId, type, tx);
      const priorRequest = subagent.requestRunId ? await tx.run.findUnique({ where: { id: subagent.requestRunId } }) : null;
      const inheritedRequestId = priorRequest && priorRequest.channelId === context.channelId && !requestIsStopped(priorRequest) && taskProgress(priorRequest.requestProgress)?.state !== "complete" ? priorRequest.id : undefined;
      const requestRunId = await ensureRequestForTask(tx, context.botId, context.runId, input.request_run_id ?? inheritedRequestId);
      const current = await tx.subagent.findUniqueOrThrow({ where: { id: subagent.id } });
      if (current.currentRunId !== subagent.currentRunId || !["completed", "failed", "stopped", "waiting"].includes(current.status)) throw new ApiError(409, "subagent_not_resumable", "The task already continued; inspect its current state before dispatching again");
      const child = await tx.bot.findUnique({
        where: { id: subagent.childBotId },
        include: {
          conversation: true,
          channelMemberships: { where: { channel: { kind: "bot_dm" } } },
        },
      });
      const channelId = child?.channelMemberships[0]?.channelId;
      if (!child?.conversation || child.status !== "active" || !channelId) {
        throw new ApiError(
          409,
          "subagent_unavailable",
          "The prior subagent runtime is unavailable"
        );
      }
      const wake = await this.messaging.enqueueWake(tx, {
        botId: child.id,
        channelId,
        origin: "agent",
        type: "subagent.resume",
        ...subagentTaskWake(input, type),
        clientId: `subagent:${subagent.id}:resume:${context.callId}`,
        priority: 350,
      });
      if (current.status === "waiting") await tx.subagentAttempt.updateMany({ where: { subagentId: subagent.id, childRunId: current.currentRunId, status: "waiting" }, data: { status: "completed", completedAt: new Date() } });
      const priorProgress = taskProgress(current.progress);
      const scopeUpdates = taskScopeUpdates(current.scopeUpdates);
      if (current.status === "stopped") scopeUpdates.push({
        callId: `host-stop:${current.currentRunId ?? current.id}`,
        runId: current.currentRunId ?? current.parentRunId,
        source: "host_stop",
        message: "The preceding task was explicitly stopped. Its earlier permission to continue actions does not carry over. The new parent instruction must convey current authorization for any send, submission, sharing, purchase or other external mutation. Unchanged prohibitions still apply.",
      });
      scopeUpdates.push({ callId: context.callId, runId: wake.run.id, message: input.prompt });
      if (JSON.stringify(scopeUpdates).length > 64000) throw new ApiError(409, "task_scope_full", "The steering history is full. Start a fresh task with its complete current approved scope and limits.");
      const fileAttachments = (input.file_attachments ?? current.fileAttachments) as Prisma.InputJsonValue;
      const resumedProgress = priorProgress?.remaining.length ? { ...priorProgress, state: "working" as const, runId: wake.run.id, revision: current.progressRevision + 1 } : { ...initialTaskProgress(wake.run.id), revision: current.progressRevision + 1 };
      if (resumedProgress) { delete resumedProgress.checkAt; delete resumedProgress.blockSource; delete resumedProgress.toolError; }
      const description = input.description.trim() || subagent.description;
      const attempt = await tx.subagentAttempt.create({
        data: {
          subagentId: subagent.id,
          parentRunId: context.runId,
          parentChannelId: context.channelId,
          parentToolCallId: context.callId,
          childRunId: wake.run.id,
          description,
          prompt: input.prompt,
          fileAttachments,
          status: "queued",
        },
      });
      const updated = await tx.subagent.update({
        where: { id: subagent.id },
        data: {
          parentRunId: context.runId,
          requestRunId,
          parentChannelId: context.channelId,
          launchCallId: context.callId,
          currentRunId: wake.run.id,
          description,
          prompt: current.prompt,
          fileAttachments,
          status: "queued",
          nextCheckAt: null,
          scopeUpdates: toJson(scopeUpdates),
          readOnly: current.readOnly || input.read_only === true,
          deadlineAt: priorProgress?.remaining.length ? current.deadlineAt : null,
          progress: resumedProgress ? toJson(resumedProgress) : Prisma.DbNull,
          progressRevision: current.progressRevision + 1,
          recoveryAttempts: 0,
          result: null,
          error: Prisma.DbNull,
          startedAt: null,
          completedAt: null,
          stoppedAt: null,
        },
      });
      await appendEvent(tx, "subagent.resumed", subagent.id, {
        parentBotId: context.botId,
        parentRunId: context.runId,
        runId: wake.run.id,
      });
      return { subagent: updated, attempt };
    });
  }

  private async owned(parentBotId: string, id: string) {
    const subagent = await this.prisma.subagent.findFirst({
      where: { id: outcomegoSubagentId(id), parentBotId },
    });
    if (!subagent) throw new ApiError(404, "subagent_not_found", "Subagent not found");
    return subagent;
  }

  /** A running subagent of this parent, or the reference's not-running answer, which is an ordinary result. */
  private async runningOwned(parentBotId: string, id: string) {
    const subagent = await this.prisma.subagent.findFirst({
      where: {
        id: outcomegoSubagentId(id),
        parentBotId,
        status: { in: [...OPEN_STATUSES] },
      },
    });
    return subagent ?? this.noRunningSubagentMessage(parentBotId, id);
  }

  private async noRunningSubagentMessage(parentBotId: string, id: string): Promise<string> {
    const running = await this.prisma.subagent.findMany({
      where: { parentBotId, status: { in: [...OPEN_STATUSES] } },
      select: { id: true },
      orderBy: { createdAt: "asc" },
    });
    const suffix = running.length
      ? ` Currently running: ${running.map(({ id: candidate }) => botSubagentId(candidate)).join(", ")}.`
      : " No subagents are running right now.";
    return `No subagent "${botSubagentId(outcomegoSubagentId(id))}" is currently running. It may have already finished (you're revived automatically with a finished subagent's result), or the id is wrong.${suffix}`;
  }

  private attemptForCall(parentBotId: string, parentToolCallId: string) {
    return this.prisma.subagentAttempt.findFirst({
      where: { parentToolCallId, subagent: { parentBotId } },
    });
  }

  private async inspect(subagent: Awaited<ReturnType<SubagentService["owned"]>>) {
    const currentRun = subagent.currentRunId
      ? await this.prisma.run.findFirst({
          where: { id: subagent.currentRunId, botId: subagent.childBotId },
          select: { id: true, status: true },
        })
      : null;
    // Prompt fingerprints are persisted as tool-kind diagnostics, not agent actions.
    // Filter before the recent-call limit so diagnostics cannot hide real activity.
    const activityWhere: Prisma.RunItemWhereInput = {
      runId: currentRun?.id,
      kind: { in: ["command", "file_change", "tool"] },
      OR: [
        { kind: { not: "tool" } },
        { title: null },
        { title: { not: "promptFingerprint" } },
      ],
    };
    const recentItems = currentRun
      ? await this.prisma.runItem.findMany({
          where: activityWhere,
          orderBy: { createdAt: "desc" },
          take: ACTIVITY_ENTRIES,
        })
      : [];
    const end = subagent.completedAt ?? subagent.stoppedAt ?? new Date();
    return {
      subagent_id: botSubagentId(subagent.id),
      title: subagentTitle(subagent.prompt),
      subagent_type: subagent.subagentType,
      status: subagent.status,
      run_status: currentRun?.status ?? null,
      elapsed_seconds: Math.max(
        0,
        Math.round((end.getTime() - (subagent.startedAt ?? subagent.createdAt).getTime()) / 1_000)
      ),
      // Like the reference, the count covers calls that have finished.
      tool_call_count: currentRun ? await this.prisma.runItem.count({ where: { AND: [activityWhere, { status: { in: [...FINISHED_ITEM_STATUSES] } }] } }) : 0,
      recent_activity: subagentActivity(recentItems),
      transcript_path: subagent.outputPath,
      progress: subagent.progress,
      next_check_at: subagent.nextCheckAt?.toISOString() ?? null,
      deadline_at: subagent.deadlineAt?.toISOString() ?? null,
      result: subagent.result,
      error: subagent.error,
    };
  }
}
