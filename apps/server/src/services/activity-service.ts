import { ApiError } from "@outcomego/contracts";
import { GROUP_TASK_ACTIVE_STATUSES } from "@outcomego/contracts/group-tasks";
import { truncatePreviewText } from "@outcomego/contracts/message-preview";
import { GOAL_OUTCOME_KINDS } from "@outcomego/contracts/outcome-state";
import { parseOutcomeWorkItemProgress } from "@outcomego/contracts/outcomes";
import { resolveTaskPolicy } from "@outcomego/contracts/task-policy";
import {
  ACTIVITY_LIST_LIMIT,
  compareNeedsMe,
  deriveRequestDisplayState,
  deriveRoutineDisplayState,
  deriveWorkItemDisplayState,
  needsMeZone,
  type ActivityItem,
  type ActivityResponse,
  type NeedsMeItem,
  type NeedsMeResponse,
  type NeedsMeState,
  type PluginWorkActivityItem,
  type PluginWorkNeedsMeItem,
  type RequestBlockSource,
  type RequestDisplayState,
  type RequestProgressDetailView,
  type RequestProgressState,
} from "@outcomego/contracts/task-overview";
import { Prisma, type PrismaClient } from "@outcomego/db";
import {
  ACTIVE_REQUEST_WORKER_WHERE,
  INDEPENDENT_RUN_ORIGINS,
  OPEN_REQUEST_WORKER_STATUSES,
  activeRequestRunWhere,
  readFeatureSettings,
  stopRequestProgress,
} from "@outcomego/messaging";
import { ActivityPanelService, type BotOwnershipActor, type PanelApprovalPorts } from "./activity-panel";
import { readRequestTitles } from "./request-titles";
import { groupTaskOverview, groupTaskOverviewFields } from "./group-task-overview";
import type { ActivityDigestService, ActivityDigestSource } from "./activity-digest-service";
import { activityPluginWork, PluginWorkReadModel, pluginWorkQueue, type PluginWorkFold, type PluginWorkReadSyncer } from "./plugin/work-read-model";

/** What the runtime keeps in `Run.requestProgress`: written by the bot, bounded by its tool. */
interface StoredProgress {
  state: RequestProgressState;
  summary: string;
  evidence?: string[];
  remaining?: string[];
  nextAction?: string;
  checkAt?: string;
  deadline?: string;
  blockSource?: RequestBlockSource;
  toolError?: string;
}

export interface ActivityQuery {
  /** Only this bot's work. Without it, every bot of the owner. */
  botId?: string;
  /** The authenticated owner. This is applied to Outcome-backed activity sources. */
  ownerId?: string;
  /** Also what is hidden by default: finished work older than the "recently completed" window. */
  includeAll?: boolean;
  /** Overrides the policy's "recently completed" window, in hours. */
  recentHours?: number;
}

/** The longest reason copied from a failed run's error; a bad run cannot flood the list. A format limit. */
const REASON_LIMIT = 300;
/** More routines than this are not scanned for failures. A scale limit; an owner has far fewer. */
const ROUTINE_SCAN_LIMIT = 1000;

/** These states already show in the "needs me" queue, so the activity list marks them and does not draw them twice. */
const NEEDS_OWNER: readonly RequestDisplayState[] = ["needs_owner", "no_follow_up", "check_not_fired"];
/** A request that is moving needs no reason; every other state says why it is not. */
const NO_REASON: readonly RequestDisplayState[] = ["in_progress", "completed"];

const requestRows = {
  id: true,
  botId: true,
  conversationId: true,
  channelId: true,
  userMessageId: true,
  outcomeId: true,
  requestProgress: true,
  requestRevision: true,
  requestReconciliations: true,
  requestNextCheckAt: true,
  updatedAt: true,
} satisfies Prisma.RunSelect;
type RequestRow = Prisma.RunGetPayload<{ select: typeof requestRows }>;

/** Build an inference digest source for a tracked plugin work item. */
export function pluginWorkDigestSource(input: {
  id: string;
  title: string;
  state: string;
  summary: string | null;
  historyContext: string | null;
}): ActivityDigestSource {
  const waiting = input.state === "waiting_owner" || input.state === "failed";
  return {
    id: input.id,
    title: input.title,
    progress: waiting ? null : input.summary,
    waitingOn: waiting ? input.summary : null,
    state: input.state,
    context: input.historyContext,
    forceCondense: true,
  };
}

/**
 * What every bot is doing, for the owner (specs/004.10 design §3). Read-only and derived: it presents the request
 * progress the runtime already keeps and stores nothing of its own. It is reached only through owner routes and is
 * never exposed to a bot tool, so what one bot wrote cannot reach another bot through it.
 */
export class ActivityService {
  private readonly pluginWork: PluginWorkReadModel;
  /** The bot activity panel projection over the same records. */
  readonly panel: ActivityPanelService;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly stopRequestWorkers?: (botId: string, requestRunId: string, callId: string) => Promise<number>,
    private readonly cancelRun?: (runId: string) => Promise<void>,
    private readonly digests?: Pick<ActivityDigestService, "lookup">,
    pluginWorkSyncer?: PluginWorkReadSyncer,
    panelApprovalPorts?: PanelApprovalPorts,
  ) {
    this.pluginWork = new PluginWorkReadModel(prisma, pluginWorkSyncer);
    this.panel = new ActivityPanelService(prisma, panelApprovalPorts);
  }

  async list(query: ActivityQuery, now = new Date()): Promise<ActivityResponse> {
    const policy = await this.policy();
    const recentHours = query.recentHours ?? Number(policy["activity.recentCompletedHours"]);
    const cutoff = new Date(now.getTime() - recentHours * 3_600_000);
    const checkOverdueMinutes = Number(policy["activity.checkOverdueMinutes"]);
    const [{ visible, upcoming, truncated }, mirror] = await Promise.all([
      this.activityItems(query, cutoff, now, checkOverdueMinutes),
      this.pluginWork.read({ ...query, ownerId: query.ownerId ?? "local", policy, now, refresh: true,
        requestKeys: () => this.needsMeRequestKeys(now, checkOverdueMinutes, query.ownerId ?? "local"),
      }),
    ]);
    const work = activityPluginWork(mirror.work, this.requestStates(visible), query.includeAll ? null : cutoff);
    const withFoldedWork = visible.map((item) => {
      const foldedWork = item.type === "request" ? work.requestSummaries.get(item.id.slice("request:".length)) : undefined;
      return foldedWork ? { ...item, foldedWork } : item;
    });
    const standalone = work.standalone.slice(0, ACTIVITY_LIST_LIMIT);
    const historyById = new Map(mirror.work.map((row) => [row.activity.id, row.historyContext]));
    const pluginSources = this.pluginDigestSources(standalone, historyById);
    const cardText = await this.withCardText(query, withFoldedWork, pluginSources);
    const pluginWork = standalone.map((item) => {
      const digest = cardText.pluginDigests.get(item.id);
      return digest ? { ...item, digest } : item;
    });
    return { items: cardText.items, outcomeDigests: cardText.outcomeDigests, upcoming,
      ...(mirror.sync.length ? { pluginWork, pluginWorkSync: mirror.sync,
        outcomeFoldedWork: Object.fromEntries(work.outcomeSummaries) } : {}),
      truncated: truncated || work.standalone.length > ACTIVITY_LIST_LIMIT };
  }

  private async activityItems(query: ActivityQuery, cutoff: Date, now: Date, checkOverdueMinutes: number) {
    // Each source reads its own records; they share the types, the derivation and the limit, and nothing else.
    const [requests, routines, goalTasks, groupTasks, upcoming] = await Promise.all([
      this.requestItems(query, cutoff, now, checkOverdueMinutes),
      this.routineItems(query, cutoff),
      this.goalTaskItems(query, now),
      this.groupTaskItems(query, cutoff),
      this.upcoming(query),
    ]);
    // A thing has one id (`<type>:<source id>`), so the same thing seen twice collapses to one row.
    const byId = new Map<string, ActivityItem>();
    for (const item of [...requests, ...routines, ...goalTasks, ...groupTasks]) if (!byId.has(item.id)) byId.set(item.id, item);
    const merged = [...byId.values()].sort(
      (a, b) => (a.lastActivityAt < b.lastActivityAt ? 1 : a.lastActivityAt > b.lastActivityAt ? -1 : a.id < b.id ? -1 : 1)
    );
    const upcomingIds = new Set(upcoming.map((item) => item.id));
    const items = merged.filter((item) => !upcomingIds.has(item.id));
    return {
      visible: items.slice(0, ACTIVITY_LIST_LIMIT),
      upcoming: upcoming.slice(0, ACTIVITY_LIST_LIMIT),
      truncated: items.length > ACTIVITY_LIST_LIMIT || upcoming.length > ACTIVITY_LIST_LIMIT,
    };
  }

  private requestStates(items: ActivityItem[]): ReadonlyMap<string, ActivityItem["state"]> {
    return new Map(items.flatMap((item) => item.type === "request" ? [[item.id.slice("request:".length), item.state]] : []));
  }

  async foldedPluginWork(target: PluginWorkFold, query: ActivityQuery, now = new Date()): Promise<{ items: PluginWorkActivityItem[] }> {
    const policy = await this.policy();
    const checkOverdueMinutes = Number(policy["activity.checkOverdueMinutes"]);
    const cutoff = new Date(now.getTime() - (query.recentHours ?? Number(policy["activity.recentCompletedHours"])) * 3_600_000);
    const [{ visible }, mirror] = await Promise.all([
      this.activityItems(query, cutoff, now, checkOverdueMinutes),
      this.pluginWork.read({ ...query, ownerId: query.ownerId ?? "local", policy, now,
        requestKeys: () => this.needsMeRequestKeys(now, checkOverdueMinutes, query.ownerId ?? "local"),
      }),
    ]);
    const { folded } = activityPluginWork(mirror.work, this.requestStates(visible), query.includeAll ? null : cutoff);
    const items = folded.flatMap((row) => target.requestRunId
      ? (row.target.requestRunId === target.requestRunId ? [row.activity] : [])
      : (row.target.outcomeId === target.outcomeId ? [row.activity] : []));
    const historyById = new Map(mirror.work.map((row) => [row.activity.id, row.historyContext]));
    return { items: await this.attachPluginDigests(items, historyById) };
  }

  acknowledgePluginWork(id: string, revision: number, ownerId = "local") {
    return this.pluginWork.acknowledge(id, revision, ownerId);
  }

  /** Adds the short card wording that is already generated; the rest is generated for a later read. */
  private async withCardText(
    query: ActivityQuery,
    items: ActivityItem[],
    pluginSources: readonly ActivityDigestSource[] = [],
  ): Promise<Pick<ActivityResponse, "items" | "outcomeDigests"> & { pluginDigests: Map<string, NonNullable<ActivityItem["digest"]>> }> {
    if (!this.digests) return { items, pluginDigests: new Map() };
    // A goal without a live activity row is drawn by the client as an in-progress card of its own.
    const goals = await this.prisma.outcome.findMany({
      where: { ownerId: query.ownerId ?? "local", botId: query.botId, kind: { in: ["standard", "tracked", "scheduled_once"] },
        status: { in: ["planning", "approved", "running", "paused", "failed"] } },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take: ACTIVITY_LIST_LIMIT,
      select: { id: true, title: true },
    });
    const found = await this.digests.lookup([
      ...items.map((item) => ({ id: item.id, title: item.title, progress: item.doing, waitingOn: item.reason, state: item.state })),
      ...goals.map((goal) => ({ id: `outcome:${goal.id}`, title: goal.title, progress: null, waitingOn: null, state: null })),
      ...pluginSources,
    ]);
    return {
      items: items.map((item) => {
        const digest = found.get(item.id);
        return digest ? { ...item, digest } : item;
      }),
      outcomeDigests: Object.fromEntries(goals.flatMap((goal) => {
        const digest = found.get(`outcome:${goal.id}`);
        return digest ? [[goal.id, digest] as const] : [];
      })),
      pluginDigests: new Map(pluginSources.flatMap((source) => {
        const digest = found.get(source.id);
        return digest ? [[source.id, digest] as const] : [];
      })),
    };
  }

  private pluginDigestSources(
    items: readonly (PluginWorkActivityItem | PluginWorkNeedsMeItem)[],
    historyById: ReadonlyMap<string, string | null>,
  ): ActivityDigestSource[] {
    return items.map((item) => {
      const id = "id" in item ? item.id : item.key;
      const isNeedsMe = "key" in item;
      return pluginWorkDigestSource({
        id,
        title: item.title,
        state: isNeedsMe ? item.state : item.display,
        summary: isNeedsMe ? item.reason : item.summary,
        historyContext: historyById.get(id) ?? null,
      });
    });
  }

  private async attachPluginDigests<T extends PluginWorkActivityItem | PluginWorkNeedsMeItem>(
    items: T[],
    historyById: ReadonlyMap<string, string | null>,
  ): Promise<T[]> {
    if (!this.digests || !items.length) return items;
    const found = await this.digests.lookup(this.pluginDigestSources(items, historyById));
    return items.map((item) => {
      const digest = found.get("id" in item ? item.id : item.key);
      return digest ? { ...item, digest } : item;
    });
  }

  private async groupTaskItems(query: ActivityQuery, cutoff: Date): Promise<ActivityItem[]> {
    const rows = await this.prisma.groupTask.findMany({
      where: {
        channel: { kind: "group", archivedAt: null },
        assigneeBotId: query.botId,
        OR: [
          { status: { in: [...GROUP_TASK_ACTIVE_STATUSES] } },
          { status: "done", ...(query.includeAll ? {} : { completedAt: { gte: cutoff } }) },
        ],
      },
      select: groupTaskOverviewFields,
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take: ACTIVITY_LIST_LIMIT + 1,
    });
    return rows.map((row) => ({
      ...groupTaskOverview(row),
      type: "group_task",
      botId: row.assigneeBotId ?? "",
      reason: row.status === "blocked" ? row.note : null,
      doing: row.status === "done" ? row.note : null,
      progress: null,
      lastActivityAt: row.updatedAt.toISOString(),
      nextCheckAt: null,
      needsOwner: false,
    }));
  }

  private async upcoming(query: ActivityQuery): Promise<NonNullable<ActivityResponse["upcoming"]>> {
    const take = ACTIVITY_LIST_LIMIT + 1;
    const rows = await this.prisma.outcome.findMany({
      where: { kind: "scheduled_once", status: { in: ["scheduled", "preparing"] }, scheduledAt: { not: null },
        ownerId: query.ownerId ?? "local", botId: query.botId, bot: { status: "active" } },
      orderBy: [{ scheduledAt: "asc" }, { id: "asc" }], take,
      select: { id: true, botId: true, title: true, status: true, scheduledAt: true, updatedAt: true },
    });
    return rows.map((row) => {
      const runAt = row.scheduledAt!.toISOString();
      return { id: `scheduled_once:${row.id}`, type: "scheduled_once", botId: row.botId!, title: row.title,
        state: row.status === "preparing" ? "preparing" : "scheduled", runAt,
        reason: null, doing: null, progress: null, lastActivityAt: row.updatedAt.toISOString(), nextCheckAt: runAt,
        needsOwner: false, link: { type: "outcome", id: row.id } };
    });
  }

  /**
   * The requests that wait on the owner: blocked on the owner or policy, or with nobody following them up. They are the
   * same rows the activity list marks `needsOwner`, so the two cannot disagree. Derived on every read and stored nowhere:
   * once the request moves on, it is simply no longer here.
   */
  async needsMe(now = new Date(), ownerId = "local", actor?: BotOwnershipActor): Promise<NeedsMeResponse> {
    const policy = await this.policy();
    const requests = this.needsMeRequests(now, Number(policy["activity.checkOverdueMinutes"]), ownerId);
    const [items, mirror, approvals] = await Promise.all([
      requests,
      this.pluginWork.read({ ownerId, policy, now, refresh: true,
        requestKeys: async () => new Set((await requests).map((item) => item.key)),
      }),
      this.panel.pendingChatApprovals(ownerId, now, actor).catch(() => []),
    ]);
    const queue = pluginWorkQueue(mirror.work).slice(0, ACTIVITY_LIST_LIMIT);
    const historyById = new Map(mirror.work.map((row) => [row.activity.id, row.historyContext]));
    const pluginWork = await this.attachPluginDigests(queue, historyById);
    return {
      items,
      ...(approvals.length ? { approvals } : {}),
      ...(mirror.sync.length ? { pluginWork, pluginWorkSync: mirror.sync } : {}),
    };
  }

  private async needsMeRequestKeys(now: Date, checkOverdueMinutes: number, ownerId = "local"): Promise<ReadonlySet<string>> {
    return new Set((await this.needsMeRequests(now, checkOverdueMinutes, ownerId)).map((item) => item.key));
  }

  private async needsMeRequests(now: Date, checkOverdueMinutes: number, ownerId = "local"): Promise<NeedsMeItem[]> {
    // Only a blocked or a waiting request can need the owner; the rest are left in the database.
    const rows = await this.prisma.run.findMany({
      where: activeRequestRunWhere(
        { requestProgress: { not: Prisma.DbNull } },
        { OR: [{ requestProgress: { path: ["state"], equals: "blocked" } }, { requestProgress: { path: ["state"], equals: "waiting" } }] },
      ),
      orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
      take: ACTIVITY_LIST_LIMIT + 1,
      select: requestRows,
    });
    const linkedOutcomeIds = [...new Set(rows.flatMap((row) => (row.outcomeId ? [row.outcomeId] : [])))];
    const [titles, ownerWaitingOutcomes] = await Promise.all([
      readRequestTitles(this.prisma, rows),
      linkedOutcomeIds.length > 0
        ? this.prisma.outcome
            .findMany({
              where: {
                id: { in: linkedOutcomeIds },
                ownerId,
                kind: { in: [...GOAL_OUTCOME_KINDS] },
                status: {
                  in: ["pending_approval", "decision_pending", "human_action_pending", "review_pending"],
                },
              },
              select: { id: true },
            })
            .catch(() => [] as Array<{ id: string }>)
        : Promise.resolve([] as Array<{ id: string }>),
    ]);
    const pendingOutcomeIds = new Set(ownerWaitingOutcomes.map((outcome) => outcome.id));
    const items = rows.flatMap((row): NeedsMeItem[] => {
      const progress = row.requestProgress as unknown as StoredProgress;
      const state = this.displayState(row, progress, now, checkOverdueMinutes);
      const zone = needsMeZone(state);
      if (!zone) return [];
      // A blocked request linked to a goal already waiting on the owner is
      // counted on the Outcome badge and listed in the Outcome inbox; omit it
      // here so the Outcome logo and the agent pending clock never double-count.
      if (zone === "blocked" && row.outcomeId && pendingOutcomeIds.has(row.outcomeId)) return [];
      const item = this.item(row, titles.get(row.userMessageId) ?? "", now, checkOverdueMinutes);
      return [{
        key: item.id,
        source: "request",
        botId: row.botId,
        title: item.title,
        state: state as NeedsMeState,
        zone,
        reason: item.reason,
        since: item.lastActivityAt,
        link: item.link,
        ...(row.outcomeId ? { outcomeId: row.outcomeId } : {}),
      }];
    });
    return items.sort(compareNeedsMe).slice(0, ACTIVITY_LIST_LIMIT);
  }

  /** One request with what the list leaves out (evidence, the tool's error). Null when it is not a tracked request. */
  async requestDetail(requestRunId: string, now = new Date(), _ownerId?: string): Promise<RequestProgressDetailView | null> {
    const row = await this.prisma.run.findFirst({
      where: {
        id: requestRunId,
        requestProgress: { not: Prisma.DbNull },
        origin: { notIn: [...INDEPENDENT_RUN_ORIGINS] },
      },
      select: requestRows,
    });
    if (!row) return null;
    const policy = await this.policy();
    const progress = row.requestProgress as unknown as StoredProgress;
    const titles = await readRequestTitles(this.prisma, [row]);
    return {
      requestRunId: row.id,
      botId: row.botId,
      title: titles.get(row.userMessageId) ?? "",
      state: progress.state,
      displayState: this.displayState(row, progress, now, Number(policy["activity.checkOverdueMinutes"])),
      summary: progress.summary,
      remaining: progress.remaining ?? [],
      nextAction: progress.nextAction ?? null,
      blockSource: progress.blockSource ?? null,
      checkAt: progress.checkAt ?? null,
      deadline: progress.deadline ?? null,
      updatedAt: row.updatedAt.toISOString(),
      revision: row.requestRevision,
      reconciliations: row.requestReconciliations,
      evidence: progress.evidence ?? [],
      toolError: progress.toolError ?? null,
    };
  }

  /**
   * Owner action to stop and remove a tracked request (including active, blocked, waiting, or completed records).
   * Idempotent when already stopped.
   */
  async stopRequest(requestRunId: string): Promise<{ stopped: true; requestRunId: string; stoppedWorkers: number }> {
    const row = await this.prisma.run.findFirst({
      where: {
        id: requestRunId,
        requestProgress: { not: Prisma.DbNull },
        origin: { notIn: [...INDEPENDENT_RUN_ORIGINS] },
      },
      select: { id: true, botId: true, status: true },
    });
    if (!row) throw new ApiError(404, "request_not_found", "No tracked request has this ID");
    await this.prisma.$transaction((tx) => stopRequestProgress(tx, row.botId, row.id));
    let stoppedWorkers = 0;
    if (this.stopRequestWorkers) {
      stoppedWorkers = await this.stopRequestWorkers(row.botId, row.id, `owner-stop:request:${row.id}`);
    } else {
      const now = new Date();
      stoppedWorkers = await this.prisma.$transaction(async (tx) => {
        const workers = await tx.subagent.findMany({
          where: { requestRunId: row.id, status: { in: [...OPEN_REQUEST_WORKER_STATUSES] } },
          select: { id: true },
        });
        if (!workers.length) return 0;
        const ids = workers.map((worker) => worker.id);
        await tx.subagent.updateMany({
          where: { id: { in: ids }, status: { in: [...OPEN_REQUEST_WORKER_STATUSES] } },
          data: { status: "stopped", stoppedAt: now, completedAt: now, nextCheckAt: null },
        });
        await tx.subagentAttempt.updateMany({
          where: { subagentId: { in: ids }, status: { in: [...OPEN_REQUEST_WORKER_STATUSES] } },
          data: { status: "stopped", stoppedAt: now, completedAt: now },
        });
        return workers.length;
      });
    }
    if (["queued", "running"].includes(row.status) && this.cancelRun) {
      await this.cancelRun(row.id).catch(async (error) => {
        const current = await this.prisma.run.findUnique({ where: { id: row.id }, select: { status: true } });
        if (current && ["completed", "failed", "cancelled", "interrupted"].includes(current.status)) return;
        throw error;
      });
    }
    return { stopped: true, requestRunId: row.id, stoppedWorkers };
  }

  /** Unfinished requests, with the executors each one started folded in as a count. */
  private async requestItems(query: ActivityQuery, cutoff: Date, now: Date, checkOverdueMinutes: number): Promise<ActivityItem[]> {
    const rows = await this.prisma.run.findMany({
      where: activeRequestRunWhere(
        { requestProgress: { not: Prisma.DbNull } },
        { groupTaskId: null },
        ...(query.botId ? [{ botId: query.botId }] : []),
        // Finished work leaves the list after the window; everything unfinished stays however old it is.
        ...(query.includeAll
          ? []
          : [{ OR: [{ NOT: { requestProgress: { path: ["state"], equals: "complete" } } }, { updatedAt: { gte: cutoff } }] }]),
      ),
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take: ACTIVITY_LIST_LIMIT + 1,
      select: requestRows,
    });
    const titles = await readRequestTitles(this.prisma, rows);
    const workers = await this.workerCounts(rows.map((row) => row.id));
    const linked = await this.linkedOutcomes(rows.flatMap((row) => (row.outcomeId ? [row.outcomeId] : [])));
    return rows.map((row) => {
      const relatedOutcome = row.outcomeId ? linked.get(row.outcomeId) : undefined;
      return {
        ...this.item(row, titles.get(row.userMessageId) ?? "", now, checkOverdueMinutes),
        workerCount: workers.get(row.id) ?? 0,
        ...(relatedOutcome ? { relatedOutcome } : {}),
      };
    });
  }

  /** The to-dos requests are linked to. A deleted one is simply absent. */
  private async linkedOutcomes(ids: readonly string[]): Promise<Map<string, { id: string; title: string }>> {
    if (!ids.length) return new Map();
    const rows = await this.prisma.outcome.findMany({ where: { id: { in: [...ids] } }, select: { id: true, title: true } });
    return new Map(rows.map((row) => [row.id, row]));
  }

  /** Executors still working, per request: they are summarised under their request and never listed on their own. */
  private async workerCounts(requestRunIds: readonly string[]): Promise<Map<string, number>> {
    if (!requestRunIds.length) return new Map();
    const groups = await this.prisma.subagent.groupBy({
      by: ["requestRunId"],
      where: { requestRunId: { in: [...requestRunIds] }, ...ACTIVE_REQUEST_WORKER_WHERE },
      _count: { _all: true },
    });
    return new Map(groups.flatMap((group) => (group.requestRunId ? [[group.requestRunId, group._count._all] as const] : [])));
  }

  /**
   * Routines whose last run is running, failed or skipped. A run that succeeded is not a row (it is in the routine's own
   * page), unless "show all" is asked for. A failure stays until the routine runs well again, however long ago it was,
   * because it still needs a look; a skip is noise and only shows inside the recent window.
   */
  private async routineItems(query: ActivityQuery, cutoff: Date): Promise<ActivityItem[]> {
    const routines = await this.prisma.routine.findMany({
      where: {
        enabled: true,
        deletedAt: null,
        ...(query.botId ? { AND: { OR: [{ botId: query.botId }, { executorBotId: query.botId }] } } : {}),
      },
      orderBy: { updatedAt: "desc" },
      take: ROUTINE_SCAN_LIMIT,
      select: {
        id: true, name: true, botId: true, executorBotId: true, channelId: true, nextRunAt: true, pausedAt: true, updatedAt: true,
        executions: { orderBy: { createdAt: "desc" }, take: 1, select: { status: true, error: true, skipReason: true, updatedAt: true } },
      },
    });
    return routines.flatMap((routine): ActivityItem[] => {
      const botId = routine.botId ?? routine.executorBotId;
      if (!botId) return [];
      const last = routine.executions[0] ?? null;
      const state = deriveRoutineDisplayState({ pausedAt: routine.pausedAt, lastExecutionStatus: last?.status ?? null });
      const quiet = state === "idle" || state === "paused";
      if (quiet && !query.includeAll) return [];
      if (state === "skipped" && !query.includeAll && (last?.updatedAt ?? routine.updatedAt) < cutoff) return [];
      const reason = state === "failed" ? errorText(last?.error) : state === "skipped" ? (last?.skipReason ?? null) : null;
      return [
        {
          id: `routine:${routine.id}`,
          type: "routine",
          botId,
          title: routine.name,
          state,
          reason: reason ? truncatePreviewText(reason, REASON_LIMIT) : null,
          doing: null,
          progress: null,
          lastActivityAt: (last?.updatedAt ?? routine.updatedAt).toISOString(),
          nextCheckAt: routine.nextRunAt?.toISOString() ?? null,
          needsOwner: false,
          link: routine.channelId ? { type: "channel", id: routine.channelId } : { type: "routine", id: routine.id },
        },
      ];
    });
  }

  /**
   * A goal's bot tasks that are running, or waiting for a time that has not come. A task whose time has not come is
   * "scheduled" or "deferred", never "working". A goal a bot registered for itself has no task, so it is not here.
   */
  private async goalTaskItems(query: ActivityQuery, now: Date): Promise<ActivityItem[]> {
    const rows = await this.prisma.outcomeWorkItem.findMany({
      where: {
        executorType: "agent",
        ...(query.botId ? { botId: query.botId } : {}),
        outcome: { ownerId: query.ownerId ?? "local", cancelledAt: null, acceptedAt: null },
        OR: [{ status: "running" }, { status: "queued", scheduledAt: { gt: now } }],
      },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take: ACTIVITY_LIST_LIMIT + 1,
      select: {
        id: true, botId: true, title: true, status: true, statusReason: true, scheduledAt: true, progress: true, updatedAt: true,
        contractRevisionId: true, outcome: { select: { id: true, title: true, currentRevisionId: true } },
      },
    });
    return rows.flatMap((row): ActivityItem[] => {
      // Only the current plan's tasks: a replaced plan's leftovers are not work in progress.
      if (row.contractRevisionId !== row.outcome.currentRevisionId) return [];
      const state = deriveWorkItemDisplayState(
        { executorType: "agent", status: row.status, statusReason: row.statusReason, scheduledAt: row.scheduledAt, hasUnfinishedDependency: false },
        now
      );
      const progress = state === "running" ? parseOutcomeWorkItemProgress(row.progress) : null;
      return [
        {
          id: `goal_task:${row.id}`,
          type: "goal_task",
          botId: row.botId,
          title: `${row.title} — ${row.outcome.title}`,
          state,
          reason: null,
          doing: progress?.summary ?? null,
          progress: progress
            ? { done: progress.tasks.filter((step) => step.status === "completed").length, total: progress.tasks.length, phase: progress.phase }
            : null,
          lastActivityAt: row.updatedAt.toISOString(),
          nextCheckAt: state === "scheduled" || state === "deferred" ? (row.scheduledAt?.toISOString() ?? null) : null,
          needsOwner: false,
          link: { type: "outcome", id: row.outcome.id },
        },
      ];
    });
  }

  private async policy() {
    return resolveTaskPolicy((await readFeatureSettings(this.prisma)).taskPolicy);
  }

  private displayState(row: RequestRow, progress: StoredProgress, now: Date, checkOverdueMinutes: number): RequestDisplayState {
    return deriveRequestDisplayState(
      {
        state: progress.state,
        blockSource: progress.blockSource,
        reconciliations: row.requestReconciliations,
        nextCheckAt: row.requestNextCheckAt,
      },
      now,
      { checkOverdueMinutes }
    );
  }

  private item(row: RequestRow, title: string, now: Date, checkOverdueMinutes: number): ActivityItem {
    const progress = row.requestProgress as unknown as StoredProgress;
    const state = this.displayState(row, progress, now, checkOverdueMinutes);
    return {
      id: `request:${row.id}`,
      type: "request",
      botId: row.botId,
      title,
      state,
      reason: NO_REASON.includes(state) ? null : (progress.nextAction ?? progress.summary),
      doing: progress.summary,
      progress: null,
      lastActivityAt: row.updatedAt.toISOString(),
      nextCheckAt: row.requestNextCheckAt?.toISOString() ?? null,
      needsOwner: NEEDS_OWNER.includes(state),
      // The channel is what the owner opens to read the conversation; without one, the conversation itself.
      link: row.channelId ? { type: "channel", id: row.channelId } : { type: "conversation", id: row.conversationId },
    };
  }
}

/** The words of a failed run's error, as plain text. The runtime stores either a string or an object with a message. */
function errorText(error: unknown): string | null {
  if (typeof error === "string") return error || null;
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") return error.message || null;
  return null;
}
