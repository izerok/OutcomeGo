import { JSONSchema, Schema } from "effect";

/**
 * specs/020-统筹群模式: the coordinator/member tools of a coordinated group. The group is
 * always the run's own channel, so no input carries a channel id, and assignments name a
 * member by bot id only (never a display name, which is not unique).
 *
 * This module is standalone (it does not import group-tasks) so group-tasks can import
 * isGroupCoordinationTool for the work-claim exemption without a cycle. The caps mirror
 * GROUP_TASK_LIMITS and messaging's GROUP_GOAL_LIMITS / COORDINATION_MEMORY_MAX_LENGTH;
 * keep them in step.
 */

export const GROUP_COORDINATION_LIMITS = {
  title: 200,
  description: 4_000,
  note: 2_000,
  evidence: 2_000,
  /** Assignments in one delegation (mirrors GROUP_TASK_LIMITS.subtasksPerParent). */
  assignments: 30,
  goalTitle: 200,
  goalCriteria: 4_000,
  goalStages: 30,
  goalStageTitle: 200,
  memory: 8_000,
} as const;

// ---------------------------------------------------------------------------------------------
// Bot tools.

const TaskNumber = Schema.Number.pipe(Schema.int(), Schema.positive());
const Text = (max: number) => Schema.String.pipe(Schema.minLength(1), Schema.maxLength(max));
const OptionalText = (max: number) => Schema.optional(Schema.String.pipe(Schema.maxLength(max)));

export const GROUP_COORDINATION_INPUTS = {
  DelegateGroupWork: Schema.Struct({
    title: Text(GROUP_COORDINATION_LIMITS.title),
    description: OptionalText(GROUP_COORDINATION_LIMITS.description),
    assignments: Schema.Array(
      Schema.Struct({
        /** The member's bot id, exactly as listed for this group; names are not accepted. */
        bot_id: Text(120),
        title: Text(GROUP_COORDINATION_LIMITS.title),
        description: OptionalText(GROUP_COORDINATION_LIMITS.description),
      })
    ).pipe(Schema.minItems(1), Schema.maxItems(GROUP_COORDINATION_LIMITS.assignments)),
  }),
  ReportGroupWork: Schema.Struct({
    /** The delegated subtask's group-local number, as given in the delegation message. */
    task: TaskNumber,
    status: Schema.Literal("done", "blocked"),
    note: OptionalText(GROUP_COORDINATION_LIMITS.note),
    evidence: OptionalText(GROUP_COORDINATION_LIMITS.evidence),
  }).pipe(
    Schema.filter((input) =>
      input.status === "done"
        ? Boolean(input.evidence?.trim() || input.note?.trim()) ||
          "Reporting done requires evidence (or a note) the coordinator can check"
        : Boolean(input.note?.trim() || input.evidence?.trim()) ||
          "Reporting blocked requires a note saying what you are waiting for"
    )
  ),
  SetGroupGoal: Schema.Struct({
    title: Text(GROUP_COORDINATION_LIMITS.goalTitle),
    criteria: Text(GROUP_COORDINATION_LIMITS.goalCriteria),
    stages: Schema.optional(
      Schema.Array(Text(GROUP_COORDINATION_LIMITS.goalStageTitle)).pipe(
        Schema.maxItems(GROUP_COORDINATION_LIMITS.goalStages)
      )
    ),
  }),
  ReviewGroupStage: Schema.Struct({
    /** 1-based stage number, as listed in the goal. */
    stage: TaskNumber,
    verdict: Schema.Literal("pass", "rework"),
    evidence: OptionalText(GROUP_COORDINATION_LIMITS.evidence),
    reason: OptionalText(GROUP_COORDINATION_LIMITS.evidence),
  }).pipe(
    Schema.filter((input) =>
      input.verdict === "pass"
        ? Boolean(input.evidence?.trim()) ||
          "Passing a stage requires evidence: what was checked and what it showed"
        : Boolean(input.reason?.trim()) ||
          "Sending a stage back requires a reason: what is missing or wrong"
    )
  ),
  UpdateGroupMemory: Schema.Struct({
    /** The whole shared memory, replacing the previous text; empty clears it. */
    content: Schema.String.pipe(Schema.maxLength(GROUP_COORDINATION_LIMITS.memory)),
  }),
} as const;

export type GroupCoordinationToolName = keyof typeof GROUP_COORDINATION_INPUTS;
export const GROUP_COORDINATION_TOOL_NAMES = Object.keys(
  GROUP_COORDINATION_INPUTS
) as GroupCoordinationToolName[];

/** Coordinator-only tools; ReportGroupWork is the one member tool. */
export const GROUP_COORDINATOR_TOOL_NAMES = [
  "DelegateGroupWork",
  "SetGroupGoal",
  "ReviewGroupStage",
  "UpdateGroupMemory",
] as const satisfies readonly GroupCoordinationToolName[];
export type GroupCoordinatorToolName = (typeof GROUP_COORDINATOR_TOOL_NAMES)[number];

export const isGroupCoordinationTool = (name: string): name is GroupCoordinationToolName =>
  (GROUP_COORDINATION_TOOL_NAMES as readonly string[]).includes(name);

export const isGroupCoordinatorTool = (name: string): name is GroupCoordinatorToolName =>
  (GROUP_COORDINATOR_TOOL_NAMES as readonly string[]).includes(name);

/**
 * Which coordination tools a turn is offered: none outside a coordinated group, all five
 * for the coordinator, and only ReportGroupWork for an ordinary member.
 */
export function visibleGroupCoordinationToolNames(input: {
  groupCoordinationEnabled: boolean;
  isGroupCoordinator: boolean;
}): GroupCoordinationToolName[] {
  if (!input.groupCoordinationEnabled) return [];
  return input.isGroupCoordinator
    ? [...GROUP_COORDINATION_TOOL_NAMES]
    : GROUP_COORDINATION_TOOL_NAMES.filter((name) => !isGroupCoordinatorTool(name));
}

export const GROUP_COORDINATION_TOOL_DESCRIPTIONS_EN: Record<GroupCoordinationToolName, string> = {
  DelegateGroupWork:
    "Coordinator only. Delegate work to members of this coordinated group in parallel: one assignment per member, named by bot_id (the member's bot id, never a display name), each with its own title and optional description. Every member starts at once on their own subtask and reports back with ReportGroupWork; when every assignment has settled you are woken once to summarise, so do not poll and do not do the delegated work yourself. A reply posted in the group wakes nobody: this tool is how members are woken. Titles must differ between assignments.",
  ReportGroupWork:
    "Report the delegated work named by task (its group-local subtask number). status done requires evidence the coordinator can check (what you produced and where, test results, links); status blocked requires a note saying what you are waiting for. Only the member the work was delegated to (or the coordinator) can report it. Ending your turn without reporting settles the assignment as blocked (unreported).",
  SetGroupGoal:
    "Coordinator only. Set or replace this coordinated group's goal: title, criteria (how the group will know the goal is met) and optionally stages, an ordered list of stage titles the coordinator reviews one by one. Every member sees the goal each turn. Replacing the stages resets their review state and the goal status (back to drafting), so omit stages when only the wording of the goal changes.",
  ReviewGroupStage:
    "Coordinator only. Review one goal stage by its 1-based stage number. verdict pass requires evidence: what was checked and what it showed. verdict rework requires a reason: what is missing or wrong, so the group can fix it. When every stage has passed the goal completes. Only a drafting or active goal can be reviewed; a paused, stopped or complete goal must first be reopened with SetGroupGoal.",
  UpdateGroupMemory:
    "Coordinator only. Replace this coordinated group's shared memory with content: the durable facts, decisions and conventions every member should see each turn (an empty string clears it). It is separate from your private memory and from the goal; keep it short and current, and rewrite the whole text rather than appending blindly.",
};

export const GROUP_COORDINATION_TOOL_DESCRIPTIONS_ZH: Record<GroupCoordinationToolName, string> = {
  DelegateGroupWork:
    "仅管理员可用。把工作并行派给本统筹群成员：每名成员一条 assignment，用 bot_id（成员的 bot id，不要用显示名）指定，各自带标题与可选描述。成员立即各自开工并用 ReportGroupWork 回报；全部结清后你会被唤醒一次做汇总，不要轮询，也不要自己做已派出的工作。群内普通回复不唤醒任何人，唤醒成员只能靠这个工具。各 assignment 标题须互不相同。",
  ReportGroupWork:
    "回报 task 指定的被派工作（群内子任务编号）。status 为 done 时必须附管理员可核查的 evidence（产出是什么、在哪里、测试结果、链接）；为 blocked 时必须在 note 写明在等什么。只有被派到的成员（或管理员）能回报。本轮结束未回报，该 assignment 会按 blocked（未回报）结清。",
  SetGroupGoal:
    "仅管理员可用。设置或替换本统筹群的 Goal：title、criteria（如何判定达成）与可选的 stages（有序阶段标题列表，管理员逐个验收）。全体成员每轮都看得到 Goal。替换 stages 会重置其验收状态与 Goal 状态（回到 drafting），只改 Goal 措辞时不要传 stages。",
  ReviewGroupStage:
    "仅管理员可用。按 1 起的 stage 编号验收一个 Goal 阶段。verdict 为 pass 必须附 evidence（查了什么、结果如何）；为 rework 必须写 reason（缺什么或哪里不对，好让群里补齐）。全部阶段 pass 后 Goal 自动完成。只有 drafting/active 的 Goal 可验收；paused/stopped/complete 须先用 SetGroupGoal 重新打开。",
  UpdateGroupMemory:
    "仅管理员可用。用 content 整体替换本统筹群的共享记忆：全体成员每轮都应看到的长期事实、决定与约定（空字符串为清空）。它与你的私有记忆、与 Goal 都分开；保持简短、最新，整体重写而不是盲目追加。",
};

export const GROUP_COORDINATION_TOOLS = GROUP_COORDINATION_TOOL_NAMES.map((name) => ({
  name,
  description: `${GROUP_COORDINATION_TOOL_DESCRIPTIONS_EN[name]}\n${GROUP_COORDINATION_TOOL_DESCRIPTIONS_ZH[name]}`,
  inputSchema: JSONSchema.make(GROUP_COORDINATION_INPUTS[name] as Schema.Schema.AnyNoContext),
}));

export function decodeGroupCoordinationInput<Name extends GroupCoordinationToolName>(
  name: Name,
  value: unknown
): (typeof GROUP_COORDINATION_INPUTS)[Name]["Type"] {
  return Schema.decodeUnknownSync(GROUP_COORDINATION_INPUTS[name] as Schema.Schema.AnyNoContext)(
    value ?? {},
    { onExcessProperty: "error" }
  );
}
