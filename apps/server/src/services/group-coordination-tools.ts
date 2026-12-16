import { ApiError, type DynamicToolCallRequest } from "@outcomego/contracts";
import {
  decodeGroupCoordinationInput,
  isGroupCoordinatorTool,
  type GroupCoordinationToolName,
} from "@outcomego/contracts/group-coordination";
import type { GroupCoordinationService, ToolContext } from "@outcomego/messaging";

export interface GroupCoordinationToolScope {
  /** Stable id of the request that woke the run (the round's root message, else the run). */
  requestId: string;
}

export interface GroupCoordinationAccess {
  /** The run is the member's own group turn (not a subagent or a background run). */
  groupRun: boolean;
  channelKind: string | null | undefined;
  groupMode: string | null | undefined;
  coordinatorBotId: string | null | undefined;
  botId: string;
}

/**
 * The tool-layer permission gate (specs/020), checked before dispatch so a refused call
 * gets a clear reason without touching the board. The service re-checks everything,
 * including that a reporter is an active member and owns the subtask it reports.
 */
export function assertGroupCoordinationAccess(
  tool: GroupCoordinationToolName,
  access: GroupCoordinationAccess
): void {
  if (!access.groupRun || access.channelKind !== "group")
    throw new ApiError(
      403,
      "group_coordination_unavailable",
      "Coordination tools exist only in a member's own coordinated-group conversation; subagents and background runs cannot use them"
    );
  if (access.groupMode !== "coordinated")
    throw new ApiError(
      409,
      "group_not_coordinated",
      "This is a relay group; coordination tools exist only in coordinated groups"
    );
  if (isGroupCoordinatorTool(tool) && access.coordinatorBotId !== access.botId)
    throw new ApiError(
      403,
      "group_coordinator_required",
      `Only this group's coordinator can use ${tool}; members report their own delegated work with ReportGroupWork`
    );
}

type CoordinationService = Pick<
  GroupCoordinationService,
  "delegate" | "report" | "setGoal" | "reviewStage" | "updateMemory"
>;

/**
 * Adapts the five coordinated-group tools to GroupCoordinationService (specs/021-统筹群模式).
 * The group is always the run's own channel; no argument can name another one. Tool inputs
 * are snake_case (assignments[].bot_id); the service API is camelCase and takes bot ids only.
 */
export class GroupCoordinationTools {
  constructor(private readonly coordination: CoordinationService) {}

  execute = async (
    request: DynamicToolCallRequest,
    context: ToolContext,
    scope?: GroupCoordinationToolScope
  ): Promise<unknown> => {
    const channelId = context.channelId;
    if (!channelId)
      throw new ApiError(
        403,
        "group_coordination_unavailable",
        "Coordination tools exist only in coordinated group chats"
      );
    const botId = context.botId;
    const input = <Name extends GroupCoordinationToolName>(name: Name) => {
      try {
        return decodeGroupCoordinationInput(name, request.arguments);
      } catch (error) {
        const detail = error instanceof Error ? error.message.replace(/\s+/g, " ").trim() : "";
        throw new ApiError(
          400,
          "invalid_request",
          `Invalid ${name} arguments${detail ? `: ${detail.slice(0, 300)}` : ""}`
        );
      }
    };
    switch (request.tool) {
      case "DelegateGroupWork": {
        const { title, description, assignments } = input("DelegateGroupWork");
        const result = await this.coordination.delegate(channelId, botId, {
          title,
          description,
          assignments: assignments.map((assignment) => ({
            botId: assignment.bot_id,
            title: assignment.title,
            description: assignment.description,
          })),
          // One delegation per tool call: a retry of the same call replays, never re-delegates.
          clientRequestId: `group-delegate:${scope?.requestId ?? context.runId}:${context.callId}`,
        });
        const subtasks = result.subtasks.map((task) => `#${task.number}`).join(", ");
        return {
          parent: result.parent,
          subtasks: result.subtasks,
          created: result.created,
          nextStep: result.created
            ? `Delegated #${result.parent.number} as ${subtasks}; each member starts now in parallel and reports with ReportGroupWork. You are woken once when every assignment has settled: do not poll, and do not do the delegated work yourself.`
            : `Delegation #${result.parent.number} (${subtasks}) was already created by this same call; nothing new was delegated.`,
        };
      }
      case "ReportGroupWork": {
        const result = await this.coordination.report(channelId, botId, input("ReportGroupWork"));
        return {
          ...result,
          nextStep:
            result.task.status === "done"
              ? `Reported #${result.task.number} done${result.summaryWoken ? "; every assignment has settled and the coordinator is being woken to summarise" : ""}.`
              : `Reported #${result.task.number} blocked${result.summaryWoken ? "; every assignment has settled and the coordinator is being woken to summarise" : ""}. Say in the group what you are waiting for if it needs a person.`,
        };
      }
      case "SetGroupGoal": {
        const { title, criteria, stages } = input("SetGroupGoal");
        const goal = await this.coordination.setGoal(channelId, botId, {
          title,
          criteria,
          stages: stages ? [...stages] : undefined,
        });
        return {
          goal,
          nextStep: `Goal set (${goal.status}) with ${goal.stages.length} stage(s); every member sees it each turn. Delegate the work, then review each stage with ReviewGroupStage.`,
        };
      }
      case "ReviewGroupStage": {
        const { stage, verdict, evidence, reason } = input("ReviewGroupStage");
        const goal = await this.coordination.reviewStage(channelId, botId, {
          stage,
          verdict,
          evidence,
          reason,
        });
        const reviewed = goal.stages[stage - 1];
        return {
          goal,
          nextStep:
            goal.status === "complete"
              ? `Stage ${stage} passed and every stage has passed: the goal is complete. Summarise the outcome for the user.`
              : reviewed?.status === "passed"
                ? `Stage ${stage} passed. Delegate or review the next stage.`
                : `Stage ${stage} sent back for rework. Delegate the fix to a member, then review it again.`,
        };
      }
      case "UpdateGroupMemory": {
        const { content } = input("UpdateGroupMemory");
        const result = await this.coordination.updateMemory(channelId, botId, content);
        return {
          ...result,
          nextStep: result.memory
            ? "Shared group memory updated; every member sees it from their next turn."
            : "Shared group memory cleared.",
        };
      }
      default:
        throw new ApiError(
          400,
          "invalid_request",
          `Unknown group coordination tool ${request.tool}`
        );
    }
  };
}
