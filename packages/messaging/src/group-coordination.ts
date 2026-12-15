import {
  ApiError,
  type GroupGoalStageStatus,
  type GroupGoalStageView,
  type GroupGoalStatus,
  type GroupGoalView,
  type GroupWakePolicy,
} from "@outcomego/contracts";
import { GROUP_TASK_CHANGED_TOPIC } from "@outcomego/contracts/event-protocol";
import {
  GROUP_TASK_LIMITS,
  normalizeGroupTaskTitle,
  type GroupTaskStatus,
  type GroupTaskView,
} from "@outcomego/contracts/group-tasks";
import type { Prisma, PrismaClient } from "@outcomego/db";

/**
 * specs/020-统筹群模式: the coordinated-group layer. The coordinator delegates parallel work
 * (parent task + one subtask and one round per member), members report with evidence, and a
 * persisted fence (GroupTask.summaryWokenAt, claimed by conditional update) wakes the
 * coordinator exactly once when every subtask has settled. Goal stages and the shared
 * coordination memory live here too. Relay groups never reach this service.
 */

export const GROUP_COORDINATION_CHANGED_TOPIC = "channel.coordination.updated";
export const COORDINATION_MEMORY_MAX_LENGTH = 8_000;
export const GROUP_GOAL_LIMITS = {
  title: 200,
  criteria: 4_000,
  stages: 30,
  stageTitle: 200,
  evidence: 2_000,
} as const;
/** Note written when a member's run ended without a ReportGroupWork. */
export const UNREPORTED_NOTE =
  "未回报：成员本轮已结束但没有回报（ReportGroupWork），按 blocked 结清，避免栅栏卡死";

const taskInclude = {
  creator: { select: { id: true, name: true } },
  assignee: { select: { id: true, name: true } },
  parent: { select: { number: true } },
} satisfies Prisma.GroupTaskInclude;
type TaskRow = Prisma.GroupTaskGetPayload<{ include: typeof taskInclude }>;
type Db = PrismaClient | Prisma.TransactionClient;

const toTaskView = (row: TaskRow): GroupTaskView => ({
  id: row.id,
  channelId: row.channelId,
  number: row.number,
  parentNumber: row.parent?.number ?? null,
  title: row.title,
  description: row.description,
  status: row.status,
  note: row.note,
  evidence: row.evidence,
  revision: row.revision,
  creator: row.creator,
  assignee: row.assignee,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
  completedAt: row.completedAt?.toISOString() ?? null,
});

type GoalRow = {
  id: string;
  channelId: string;
  title: string;
  criteria: string;
  status: string;
  stages: Prisma.JsonValue;
  revision: number;
  createdAt: Date;
  updatedAt: Date;
};

const STAGE_STATUSES: readonly GroupGoalStageStatus[] = ["pending", "passed", "rework"];
const GOAL_STATUSES: readonly GroupGoalStatus[] = [
  "drafting",
  "active",
  "paused",
  "complete",
  "stopped",
];

export const parseGroupGoalStages = (value: unknown): GroupGoalStageView[] => {
  if (!Array.isArray(value)) return [];
  return value.flatMap((stage) => {
    if (!stage || typeof stage !== "object" || Array.isArray(stage)) return [];
    const record = stage as Record<string, unknown>;
    if (typeof record.title !== "string" || !record.title.trim()) return [];
    return [
      {
        title: record.title,
        status: STAGE_STATUSES.includes(record.status as GroupGoalStageStatus)
          ? (record.status as GroupGoalStageStatus)
          : "pending",
        evidence: typeof record.evidence === "string" && record.evidence ? record.evidence : null,
        reworkReason:
          typeof record.reworkReason === "string" && record.reworkReason
            ? record.reworkReason
            : null,
      },
    ];
  });
};

export const toGroupGoalView = (row: GoalRow): GroupGoalView => ({
  id: row.id,
  channelId: row.channelId,
  title: row.title,
  criteria: row.criteria,
  status: GOAL_STATUSES.includes(row.status as GroupGoalStatus)
    ? (row.status as GroupGoalStatus)
    : "drafting",
  stages: parseGroupGoalStages(row.stages),
  revision: row.revision,
  createdAt: row.createdAt.toISOString(),
  updatedAt: row.updatedAt.toISOString(),
});

// ---------------------------------------------------------------------------------------------
// Pure rules, so the fence and goal gates are testable without a database.

/** A subtask has settled for the fence once it is reported done/blocked or cancelled. */
export const isFenceSettledStatus = (status: GroupTaskStatus): boolean =>
  status === "done" || status === "blocked" || status === "cancelled";

export const fenceReady = (statuses: readonly GroupTaskStatus[]): boolean =>
  statuses.length > 0 && statuses.every(isFenceSettledStatus);

export interface GroupGoalStageInput {
  title: string;
  status?: GroupGoalStageStatus;
  evidence?: string | null;
  reworkReason?: string | null;
}

export const normalizeGoalStages = (
  stages: readonly (string | GroupGoalStageInput)[]
): GroupGoalStageView[] => {
  if (stages.length > GROUP_GOAL_LIMITS.stages)
    throw new ApiError(
      400,
      "invalid_request",
      `A goal has at most ${GROUP_GOAL_LIMITS.stages} stages`
    );
  return stages.map((stage) => {
    const input = typeof stage === "string" ? { title: stage } : stage;
    const title = input.title.replace(/\s+/g, " ").trim();
    if (!title) throw new ApiError(400, "invalid_request", "A goal stage needs a title");
    if (title.length > GROUP_GOAL_LIMITS.stageTitle)
      throw new ApiError(
        400,
        "invalid_request",
        `A stage title is at most ${GROUP_GOAL_LIMITS.stageTitle} characters`
      );
    const status = input.status ?? "pending";
    if (!STAGE_STATUSES.includes(status))
      throw new ApiError(400, "invalid_request", `Unknown stage status: ${status}`);
    const evidence = input.evidence?.trim() || null;
    const reworkReason = input.reworkReason?.trim() || null;
    if (status === "passed" && !evidence)
      throw new ApiError(400, "invalid_request", "A passed stage needs evidence");
    if (status === "rework" && !reworkReason)
      throw new ApiError(400, "invalid_request", "A rework stage needs a reason");
    return { title, status, evidence, reworkReason };
  });
};

/**
 * One stage review. `stage` is 1-based, like task numbers. Pass requires evidence and
 * rework requires a reason; when every stage has passed the goal completes, and sending a
 * completed goal's stage back reopens it as active.
 */
export function planGoalStageReview(
  stages: readonly GroupGoalStageView[],
  goalStatus: GroupGoalStatus,
  input: { stage: number; verdict: "pass" | "rework"; evidence?: string; reason?: string }
): { stages: GroupGoalStageView[]; status: GroupGoalStatus } {
  const index = input.stage - 1;
  const current = stages[index];
  if (!Number.isInteger(input.stage) || !current)
    throw new ApiError(
      404,
      "group_goal_stage_not_found",
      `Stage ${input.stage} does not exist; the goal has ${stages.length} stage(s)`
    );
  const evidence = input.evidence?.trim() ?? "";
  const reason = input.reason?.trim() ?? "";
  if (input.verdict === "pass" && !evidence)
    throw new ApiError(
      400,
      "invalid_request",
      "Passing a stage requires evidence: what was checked and what it showed"
    );
  if (input.verdict === "rework" && !reason)
    throw new ApiError(
      400,
      "invalid_request",
      "Sending a stage back requires a reason: what is missing or wrong"
    );
  if (evidence.length > GROUP_GOAL_LIMITS.evidence || reason.length > GROUP_GOAL_LIMITS.evidence)
    throw new ApiError(
      400,
      "invalid_request",
      `Evidence and reasons are at most ${GROUP_GOAL_LIMITS.evidence} characters`
    );
  const next = stages.map((stage, position) =>
    position === index
      ? input.verdict === "pass"
        ? { ...stage, status: "passed" as const, evidence, reworkReason: null }
        : { ...stage, status: "rework" as const, evidence: evidence || null, reworkReason: reason }
      : stage
  );
  const allPassed = next.length > 0 && next.every((stage) => stage.status === "passed");
  const status = allPassed ? "complete" : goalStatus === "complete" ? "active" : goalStatus;
  return { stages: next, status };
}

/** The ambient block every coordinated-group turn carries (specs/020). Bounded by the caps. */
export function renderGroupCoordinationAmbient(input: {
  groupName: string;
  coordinatorName: string | null;
  isCoordinator: boolean;
  wakePolicy: GroupWakePolicy;
  goal: GroupGoalView | null;
  memory: string;
}): string {
  const clip = (text: string, max: number) =>
    text.length > max ? `${text.slice(0, max - 1)}…` : text;
  const lines = [
    `[Coordinated group: ${JSON.stringify(clip(input.groupName, 80))}]`,
    input.isCoordinator
      ? "You are this group's coordinator. You delegate, review and summarise; members execute and report."
      : `Coordinator: ${input.coordinatorName ?? "not set"}. The coordinator delegates, reviews and summarises; members execute and report.`,
    `Wake policy: ${input.wakePolicy === "all_turns" ? "a plain user message wakes every member" : "a plain user message wakes only the coordinator"}; @member wakes the named members and @all wakes everyone.`,
    "A reply posted in this group is visible only: it wakes nobody and starts no new round. Work is woken only by the user's message or by the coordinator's DelegateGroupWork.",
    ...(input.isCoordinator
      ? [
          "Delegate parallel work with DelegateGroupWork (one assignment per member); each member starts at once and reports back with ReportGroupWork. When every assignment has settled you are woken once to summarise. Set the goal with SetGroupGoal, review stages with ReviewGroupStage (pass needs evidence, rework needs a reason), and keep shared facts in UpdateGroupMemory.",
        ]
      : [
          "When the coordinator delegates work to you, do it and finish with ReportGroupWork: done with evidence, or blocked with what you are waiting for. Ending your turn without reporting settles your assignment as blocked (unreported).",
        ]),
  ];
  if (input.goal && (input.goal.title || input.goal.criteria || input.goal.stages.length > 0)) {
    lines.push(
      `Goal (${input.goal.status}): ${clip(input.goal.title, 200) || "(untitled)"}`,
      ...(input.goal.criteria ? [`Criteria: ${clip(input.goal.criteria, 1_000)}`] : []),
      ...input.goal.stages.map(
        (stage, index) =>
          `  Stage ${index + 1} [${stage.status}] ${clip(stage.title, 120)}${
            stage.status === "passed" && stage.evidence
              ? ` — evidence: ${clip(stage.evidence, 200)}`
              : stage.status === "rework" && stage.reworkReason
                ? ` — rework: ${clip(stage.reworkReason, 200)}`
                : ""
          }`
      )
    );
  } else {
    lines.push("Goal: not set yet.");
  }
  const memory = input.memory.trim();
  lines.push(
    memory
      ? `Shared group memory (written by the coordinator, visible to every member):\n${clip(memory, 4_000)}`
      : "Shared group memory: empty."
  );
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------
// Service.

/** The round machinery the service drives; AgentMessaging satisfies this structurally. */
export interface GroupCoordinationHost {
  createGroupRound(
    tx: Prisma.TransactionClient,
    input: {
      channelId: string;
      triggerMessageId: string;
      initiatorBotId: string | null;
      responderIds?: readonly string[];
    }
  ): Promise<{ id: string }>;
  advanceRound(roundId: string): Promise<void>;
}

export interface DelegateGroupWorkInput {
  title: string;
  description?: string;
  assignments: Array<{ botId: string; title: string; description?: string }>;
  clientRequestId?: string;
}
export interface DelegateGroupWorkResult {
  parent: GroupTaskView;
  subtasks: GroupTaskView[];
  roundIds: string[];
  created: boolean;
}
export interface ReportGroupWorkInput {
  /** The delegated subtask's group-local number. */
  task: number;
  status: "done" | "blocked";
  note?: string;
  evidence?: string;
}
export interface ReportGroupWorkResult {
  task: GroupTaskView;
  /** True when this report settled the fence and woke the coordinator. */
  summaryWoken: boolean;
}
export interface SetGroupGoalInput {
  title?: string;
  criteria?: string;
  status?: GroupGoalStatus;
  stages?: Array<string | GroupGoalStageInput>;
}
export interface ReviewGroupStageInput {
  /** 1-based stage number. */
  stage: number;
  verdict: "pass" | "rework";
  evidence?: string;
  reason?: string;
}

interface Member {
  id: string;
  name: string;
  active: boolean;
}
interface CoordinatedGroup {
  name: string;
  coordinatorBotId: string | null;
  wakePolicy: string;
  coordinationMemory: string;
  members: Member[];
}

const lockChannel = (tx: Prisma.TransactionClient, channelId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`channel:${channelId}`}))`;

const notifyBoard = (tx: Prisma.TransactionClient, channelId: string) =>
  tx.event.create({
    data: { topic: GROUP_TASK_CHANGED_TOPIC, entityId: channelId, payload: { channelId } },
  });
const notifyCoordination = (tx: Prisma.TransactionClient, channelId: string) =>
  tx.event.create({
    data: {
      topic: GROUP_COORDINATION_CHANGED_TOPIC,
      entityId: channelId,
      payload: { channelId },
    },
  });

async function loadGroup(db: Db, channelId: string): Promise<CoordinatedGroup> {
  const channel = await db.channel.findFirst({
    where: { id: channelId, kind: "group", archivedAt: null },
    select: {
      name: true,
      groupMode: true,
      coordinatorBotId: true,
      wakePolicy: true,
      coordinationMemory: true,
      members: {
        orderBy: { ordinal: "asc" },
        select: { bot: { select: { id: true, name: true, status: true } } },
      },
    },
  });
  if (!channel) throw new ApiError(404, "channel_not_found", "Channel not found");
  if (channel.groupMode !== "coordinated")
    throw new ApiError(
      409,
      "group_not_coordinated",
      "This is a relay group; coordination tools exist only in coordinated groups"
    );
  return {
    name: channel.name,
    coordinatorBotId: channel.coordinatorBotId,
    wakePolicy: channel.wakePolicy,
    coordinationMemory: channel.coordinationMemory,
    members: channel.members.map(({ bot }) => ({
      id: bot.id,
      name: bot.name,
      active: bot.status === "active",
    })),
  };
}

function assertMember(group: CoordinatedGroup, botId: string): Member {
  const member = group.members.find((candidate) => candidate.id === botId && candidate.active);
  if (!member)
    throw new ApiError(
      403,
      "group_coordination_unavailable",
      "Only active members of this coordinated group can use its coordination tools"
    );
  return member;
}

function assertCoordinator(group: CoordinatedGroup, botId: string): Member {
  const member = assertMember(group, botId);
  if (group.coordinatorBotId !== botId)
    throw new ApiError(
      403,
      "group_coordinator_required",
      "Only this group's coordinator can do that; members report their own delegated work"
    );
  return member;
}

const cleanTitle = (title: string): string => {
  const text = title.replace(/\s+/g, " ").trim();
  if (!text) throw new ApiError(400, "invalid_request", "A task needs a title");
  if (text.length > GROUP_TASK_LIMITS.title)
    throw new ApiError(
      400,
      "invalid_request",
      `A title is at most ${GROUP_TASK_LIMITS.title} characters`
    );
  return text;
};
const cleanText = (value: string | undefined, max: number, label: string): string => {
  const text = (value ?? "").trim();
  if (text.length > max)
    throw new ApiError(400, "invalid_request", `${label} is at most ${max} characters`);
  return text;
};

export class GroupCoordinationService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly host: GroupCoordinationHost
  ) {}

  private async openGroup(tx: Prisma.TransactionClient, channelId: string) {
    await lockChannel(tx, channelId);
    return loadGroup(tx, channelId);
  }

  /**
   * The fence, inside the caller's transaction (channel lock held): when every subtask of
   * the parent has settled and summaryWokenAt is still empty, claim it with a conditional
   * update and create the summary message plus the coordinator's round. Returns the round
   * to advance after commit, or null when the fence is not ready or already fired.
   */
  private async checkFence(
    tx: Prisma.TransactionClient,
    channelId: string,
    parentId: string
  ): Promise<string | null> {
    const parent = await tx.groupTask.findUnique({ where: { id: parentId }, include: taskInclude });
    if (!parent || parent.channelId !== channelId || parent.summaryWokenAt) return null;
    const subtasks = await tx.groupTask.findMany({
      where: { parentId },
      include: taskInclude,
      orderBy: { number: "asc" },
    });
    if (!fenceReady(subtasks.map((task) => task.status))) return null;
    const claimed = await tx.groupTask.updateMany({
      where: { id: parentId, summaryWokenAt: null },
      data: { summaryWokenAt: new Date(), revision: { increment: 1 } },
    });
    if (claimed.count === 0) return null;
    const channel = await tx.channel.findUniqueOrThrow({
      where: { id: channelId },
      select: { coordinatorBotId: true },
    });
    const clip = (text: string | null, max: number) => {
      const flat = (text ?? "").replace(/\s+/g, " ").trim();
      return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
    };
    const lines = subtasks.map((task) => {
      const owner = task.assignee?.name ?? "unowned";
      const detail = [
        task.note ? `note: ${clip(task.note, 500)}` : "",
        task.evidence ? `evidence: ${clip(task.evidence, 500)}` : "",
      ]
        .filter(Boolean)
        .join("; ");
      return `- #${task.number} [${task.status}] ${clip(task.title, 160)} — ${owner}${detail ? ` (${detail})` : ""}`;
    });
    const message = await tx.channelMessage.create({
      data: {
        channelId,
        sender: "system",
        clientId: `group-delegation-summary:${parentId}`,
        content: [
          `[Delegation settled: #${parent.number} ${clip(parent.title, 160)}]`,
          "Every assignment has reported or settled. Summarise the outcome for the user, call out anything blocked or unreported, and close the parent task when it is truly done.",
          ...lines,
        ].join("\n"),
        metadata: {
          type: "text",
          kind: "group-delegation-summary",
          taskId: parentId,
          batchId: parentId,
          parentNumber: parent.number,
        },
      },
    });
    const round = await this.host.createGroupRound(tx, {
      channelId,
      triggerMessageId: message.id,
      initiatorBotId: null,
      responderIds: channel.coordinatorBotId ? [channel.coordinatorBotId] : [],
    });
    await notifyBoard(tx, channelId);
    return round.id;
  }

  private async advance(roundIds: readonly string[]): Promise<void> {
    const results = await Promise.allSettled(
      roundIds.map((roundId) => this.host.advanceRound(roundId))
    );
    for (const result of results)
      if (result.status === "rejected")
        console.error("group coordination round advance", result.reason);
  }

  /** Coordinator-only: parent task + subtasks, one round per member, advanced in parallel. */
  delegate = async (
    channelId: string,
    coordinatorBotId: string,
    input: DelegateGroupWorkInput
  ): Promise<DelegateGroupWorkResult> => {
    const result = await this.prisma.$transaction(async (tx) => {
      const group = await this.openGroup(tx, channelId);
      assertCoordinator(group, coordinatorBotId);
      if (input.clientRequestId) {
        const prior = await tx.groupTask.findUnique({
          where: {
            channelId_clientRequestId: { channelId, clientRequestId: input.clientRequestId },
          },
          include: taskInclude,
        });
        if (prior) {
          const subtasks = await tx.groupTask.findMany({
            where: { parentId: prior.id },
            include: taskInclude,
            orderBy: { number: "asc" },
          });
          const triggers = await tx.channelMessage.findMany({
            where: {
              channelId,
              metadata: { path: ["batchId"], equals: prior.id },
            },
            select: { id: true },
          });
          const rounds = await tx.channelRound.findMany({
            where: {
              triggerMessageId: { in: triggers.map((trigger) => trigger.id) },
              status: "queued",
            },
            select: { id: true },
          });
          return {
            parent: toTaskView(prior),
            subtasks: subtasks.map(toTaskView),
            roundIds: rounds.map((round) => round.id),
            created: false,
          };
        }
      }
      const title = cleanTitle(input.title);
      const description = cleanText(
        input.description,
        GROUP_TASK_LIMITS.description,
        "A description"
      );
      if (!Array.isArray(input.assignments) || input.assignments.length === 0)
        throw new ApiError(400, "invalid_request", "Delegate at least one assignment");
      if (input.assignments.length > GROUP_TASK_LIMITS.subtasksPerParent)
        throw new ApiError(
          400,
          "invalid_request",
          `One delegation has at most ${GROUP_TASK_LIMITS.subtasksPerParent} assignments`
        );
      const assignments = input.assignments.map((assignment) => {
        const member = group.members.find(
          (candidate) => candidate.id === assignment.botId && candidate.active
        );
        if (!member)
          throw new ApiError(
            409,
            "group_task_assignee_invalid",
            `${assignment.botId} is not an active member of this group`
          );
        return {
          member,
          title: cleanTitle(assignment.title),
          description: cleanText(
            assignment.description,
            GROUP_TASK_LIMITS.description,
            "A description"
          ),
        };
      });
      const titleKeys = new Set<string>();
      for (const assignment of assignments) {
        const key = normalizeGroupTaskTitle(assignment.title);
        if (titleKeys.has(key))
          throw new ApiError(
            409,
            "group_task_duplicate",
            `Two assignments share the title ${JSON.stringify(assignment.title)}`
          );
        titleKeys.add(key);
      }
      const duplicate = await tx.groupTask.findFirst({
        where: {
          channelId,
          parentId: null,
          titleKey: normalizeGroupTaskTitle(title),
          status: { in: ["open", "in_progress", "blocked"] },
        },
        include: taskInclude,
      });
      if (duplicate)
        throw new ApiError(
          409,
          "group_task_duplicate",
          `An unfinished task with this title already exists: #${duplicate.number} (${duplicate.status})`
        );
      const active = await tx.groupTask.count({
        where: { channelId, status: { in: ["open", "in_progress", "blocked"] } },
      });
      if (active + 1 + assignments.length > GROUP_TASK_LIMITS.activePerGroup)
        throw new ApiError(
          409,
          "group_task_limit",
          `The board has ${GROUP_TASK_LIMITS.activePerGroup} unfinished tasks; finish or cancel some first`
        );
      const last = await tx.groupTask.aggregate({ where: { channelId }, _max: { number: true } });
      let number = (last._max.number ?? 0) + 1;
      const parent = await tx.groupTask.create({
        data: {
          channelId,
          number: number++,
          title,
          titleKey: normalizeGroupTaskTitle(title),
          description,
          status: "in_progress",
          creatorBotId: coordinatorBotId,
          assigneeBotId: coordinatorBotId,
          clientRequestId: input.clientRequestId ?? null,
        },
        include: taskInclude,
      });
      const subtasks: TaskRow[] = [];
      const roundIds: string[] = [];
      for (const assignment of assignments) {
        const subtask = await tx.groupTask.create({
          data: {
            channelId,
            number: number++,
            parentId: parent.id,
            title: assignment.title,
            titleKey: normalizeGroupTaskTitle(assignment.title),
            description: assignment.description,
            status: "in_progress",
            creatorBotId: coordinatorBotId,
            assigneeBotId: assignment.member.id,
          },
          include: taskInclude,
        });
        subtasks.push(subtask);
        const message = await tx.channelMessage.create({
          data: {
            channelId,
            sender: "system",
            clientId: `group-delegation:${subtask.id}`,
            content: [
              `[Delegated work #${subtask.number} of #${parent.number}: ${parent.title}]`,
              `@${assignment.member.name}: ${assignment.title}`,
              ...(assignment.description ? [assignment.description] : []),
              `Do this work now. When you finish, report with ReportGroupWork (task ${subtask.number}): status done with evidence, or blocked with what you are waiting for. Ending your turn without reporting settles it as blocked (unreported).`,
            ].join("\n"),
            metadata: {
              type: "text",
              kind: "group-delegation",
              taskId: subtask.id,
              batchId: parent.id,
              taskNumber: subtask.number,
              parentNumber: parent.number,
              assigneeBotId: assignment.member.id,
            },
          },
        });
        const round = await this.host.createGroupRound(tx, {
          channelId,
          triggerMessageId: message.id,
          // The coordinator may take a piece themselves; an initiator is excluded from
          // responders, so a self-assignment is initiated by nobody.
          initiatorBotId: assignment.member.id === coordinatorBotId ? null : coordinatorBotId,
          responderIds: [assignment.member.id],
        });
        roundIds.push(round.id);
      }
      await tx.channel.update({ where: { id: channelId }, data: { updatedAt: new Date() } });
      await notifyBoard(tx, channelId);
      return {
        parent: toTaskView(parent),
        subtasks: subtasks.map(toTaskView),
        roundIds,
        created: true,
      };
    });
    await this.advance(result.roundIds);
    return result;
  };

  /** Assignee (or the coordinator on their behalf) reports a delegated subtask. */
  report = async (
    channelId: string,
    botId: string,
    input: ReportGroupWorkInput
  ): Promise<ReportGroupWorkResult> => {
    const note = cleanText(input.note, GROUP_TASK_LIMITS.note, "A note");
    const evidence = cleanText(input.evidence, GROUP_TASK_LIMITS.note, "Evidence");
    if (input.status === "done" && !evidence && !note)
      throw new ApiError(
        400,
        "invalid_request",
        "Reporting done requires evidence (or a note) the coordinator can check"
      );
    if (input.status === "blocked" && !note && !evidence)
      throw new ApiError(
        400,
        "invalid_request",
        "Reporting blocked requires a note saying what you are waiting for"
      );
    const result = await this.prisma.$transaction(async (tx) => {
      const group = await this.openGroup(tx, channelId);
      assertMember(group, botId);
      const row = await tx.groupTask.findUnique({
        where: { channelId_number: { channelId, number: input.task } },
        include: taskInclude,
      });
      if (!row)
        throw new ApiError(404, "group_task_not_found", `Task #${input.task} is not on this board`);
      if (!row.parentId)
        throw new ApiError(
          400,
          "invalid_request",
          `Task #${row.number} is not delegated work; report a subtask of a delegation`
        );
      if (row.assigneeBotId !== botId && group.coordinatorBotId !== botId)
        throw new ApiError(
          403,
          "group_task_forbidden",
          "Only the member this work was delegated to (or the coordinator) can report it"
        );
      if (row.status === "done" || row.status === "cancelled") {
        if (row.status === "done" && input.status === "done")
          return { task: toTaskView(row), summaryRoundId: null as string | null };
        throw new ApiError(
          409,
          "group_task_closed",
          `Task #${row.number} is already ${row.status}; it cannot be reported again`
        );
      }
      const updated = await tx.groupTask.update({
        where: { id: row.id },
        data: {
          status: input.status,
          note: note || row.note,
          evidence: evidence || row.evidence,
          completedAt: input.status === "done" ? new Date() : null,
          revision: { increment: 1 },
        },
        include: taskInclude,
      });
      await notifyBoard(tx, channelId);
      const summaryRoundId = await this.checkFence(tx, channelId, row.parentId);
      return { task: toTaskView(updated), summaryRoundId };
    });
    if (result.summaryRoundId) await this.advance([result.summaryRoundId]);
    return { task: result.task, summaryWoken: result.summaryRoundId !== null };
  };

  /**
   * Delivery completion hook, inside the delivery transaction: a delegated member whose
   * run ended while their subtask is still open/in_progress never reported, so settle it
   * as blocked (visibly unreported, never dressed up as done) and check the fence.
   * Returns the summary round to advance after commit, or null.
   */
  settleUnreportedInTx = async (
    tx: Prisma.TransactionClient,
    input: { channelId: string; botId: string; triggerMetadata: unknown }
  ): Promise<string | null> => {
    const metadata =
      input.triggerMetadata &&
      typeof input.triggerMetadata === "object" &&
      !Array.isArray(input.triggerMetadata)
        ? (input.triggerMetadata as Record<string, unknown>)
        : {};
    if (metadata.kind !== "group-delegation" || typeof metadata.taskId !== "string") return null;
    await lockChannel(tx, input.channelId);
    const row = await tx.groupTask.findUnique({
      where: { id: metadata.taskId },
      include: taskInclude,
    });
    if (
      !row ||
      row.channelId !== input.channelId ||
      !row.parentId ||
      row.assigneeBotId !== input.botId ||
      isFenceSettledStatus(row.status)
    )
      return null;
    await tx.groupTask.update({
      where: { id: row.id },
      data: {
        status: "blocked",
        note: UNREPORTED_NOTE,
        completedAt: null,
        revision: { increment: 1 },
      },
    });
    await notifyBoard(tx, input.channelId);
    return this.checkFence(tx, input.channelId, row.parentId);
  };

  /** The goal for the task board and ambient context; null when unset. */
  goalFor = async (channelId: string): Promise<GroupGoalView | null> => {
    const row = await this.prisma.groupGoal.findUnique({ where: { channelId } });
    return row ? toGroupGoalView(row) : null;
  };

  /** Coordinator-only: create or update the group goal (partial fields merge). */
  setGoal = async (
    channelId: string,
    coordinatorBotId: string,
    input: SetGroupGoalInput
  ): Promise<GroupGoalView> =>
    this.prisma.$transaction(async (tx) => {
      const group = await this.openGroup(tx, channelId);
      assertCoordinator(group, coordinatorBotId);
      const title =
        input.title === undefined
          ? undefined
          : cleanText(input.title, GROUP_GOAL_LIMITS.title, "A goal title");
      const criteria =
        input.criteria === undefined
          ? undefined
          : cleanText(input.criteria, GROUP_GOAL_LIMITS.criteria, "Goal criteria");
      if (input.status !== undefined && !GOAL_STATUSES.includes(input.status))
        throw new ApiError(400, "invalid_request", `Unknown goal status: ${input.status}`);
      const stages = input.stages === undefined ? undefined : normalizeGoalStages(input.stages);
      const existing = await tx.groupGoal.findUnique({ where: { channelId } });
      const row = existing
        ? await tx.groupGoal.update({
            where: { channelId },
            data: {
              ...(title !== undefined ? { title } : {}),
              ...(criteria !== undefined ? { criteria } : {}),
              ...(input.status !== undefined ? { status: input.status } : {}),
              ...(stages !== undefined
                ? { stages: stages as unknown as Prisma.InputJsonValue }
                : {}),
              revision: { increment: 1 },
            },
          })
        : await tx.groupGoal.create({
            data: {
              channelId,
              title: title ?? "",
              criteria: criteria ?? "",
              status: input.status ?? "drafting",
              stages: (stages ?? []) as unknown as Prisma.InputJsonValue,
            },
          });
      await notifyBoard(tx, channelId);
      await notifyCoordination(tx, channelId);
      return toGroupGoalView(row);
    });

  /** Coordinator-only stage review; pass needs evidence, rework needs a reason. */
  reviewStage = async (
    channelId: string,
    coordinatorBotId: string,
    input: ReviewGroupStageInput
  ): Promise<GroupGoalView> =>
    this.prisma.$transaction(async (tx) => {
      const group = await this.openGroup(tx, channelId);
      assertCoordinator(group, coordinatorBotId);
      const existing = await tx.groupGoal.findUnique({ where: { channelId } });
      if (!existing)
        throw new ApiError(
          404,
          "group_goal_not_found",
          "This group has no goal yet; set one first"
        );
      const view = toGroupGoalView(existing);
      const plan = planGoalStageReview(view.stages, view.status, input);
      const row = await tx.groupGoal.update({
        where: { channelId },
        data: {
          stages: plan.stages as unknown as Prisma.InputJsonValue,
          status: plan.status,
          revision: { increment: 1 },
        },
      });
      await notifyBoard(tx, channelId);
      await notifyCoordination(tx, channelId);
      return toGroupGoalView(row);
    });

  /** Coordinator-only shared memory; every member sees it in their ambient context. */
  updateMemory = async (
    channelId: string,
    coordinatorBotId: string,
    memory: string
  ): Promise<{ memory: string }> => {
    const text = cleanText(memory, COORDINATION_MEMORY_MAX_LENGTH, "Group memory");
    return this.prisma.$transaction(async (tx) => {
      const group = await this.openGroup(tx, channelId);
      assertCoordinator(group, coordinatorBotId);
      await tx.channel.update({
        where: { id: channelId },
        data: { coordinationMemory: text, updatedAt: new Date() },
      });
      await notifyCoordination(tx, channelId);
      return { memory: text };
    });
  };
}
