import { type ActivityStatus, normalizeActivityStatus } from "../lib/activity-panel";
import { request } from "./http";

/**
 * Client for the activity-panel contract.
 *
 *   GET  /api/activity/panel                  -> PanelSummary
 *   GET  /api/activity/panel/bots/:botId      -> BotActivityPanel
 *   GET  /api/activity/panel/tasks/:id        -> ActivityTaskDetail
 *   POST /api/activity/panel/approvals/:id/approve | /reject
 *
 * The server redacts every text field before it leaves; the renderer never
 * receives (and never asks for) the unredacted original. Responses are
 * normalised defensively so a partial or older payload renders as an empty
 * state instead of crashing the panel. Fields the panel presents — approval
 * kind, waiting-task counts, truncation and generation time — are carried
 * through, never dropped; absent fields stay undefined so the UI can tell an
 * older payload apart from a real zero.
 */

export interface BotActivitySummary {
  botId: string;
  headlineStatus: ActivityStatus;
  headlineText: string;
  /** Structured counts behind the headline, for client-side translation. */
  headlineParams?: {
    pendingApprovals: number;
    waitingTasks: number;
    running: number;
  };
  sinceAt?: string;
  /** Approval objects that can actually be decided in the queue. */
  pendingApprovals: number;
  /** Tasks waiting on the user with no approval object; absent on old payloads. */
  waitingTasks?: number;
  runningCount: number;
}

export interface PanelSummary {
  global: {
    pendingTotal: number;
    pendingApprovals: number;
    waitingTasks?: number;
  };
  bots: BotActivitySummary[];
  generatedAt?: string;
  truncated: boolean;
}

export interface ScheduledTask {
  id: string;
  title: string;
  scheduleText?: string;
  nextRunAt?: string;
  paused: boolean;
  lastResult?: string;
  lastRunAt?: string;
  lastDetail?: string;
}

export interface ActivityTask {
  id: string;
  botId: string;
  title: string;
  status: ActivityStatus;
  startedAt: string;
  updatedAt: string;
  detailLine?: string;
  approvalId?: string;
  /** When the current wait began, when the server reports it. */
  waitingSince?: string;
}

export interface ActivityApproval {
  id: string;
  botId?: string;
  /** credential_read | network_policy | outcome_approval | outcome_decision | human_action | external send kinds. */
  kind: string;
  title: string;
  detail?: string;
  createdAt: string;
  expiresAt?: string;
  taskId?: string;
  channelId?: string;
  messageId?: string;
  recipient?: string;
  subject?: string;
  body?: string;
  /** credential_read: vault instance the read would use, masked. */
  instanceName?: string;
  /** credential_read: matching saved logins; more than one needs the chat card. */
  candidateCount?: number;
  /** network_policy: proposed mode and masked rule summary. */
  networkMode?: string;
  rulesSummary?: string;
  /** outcome_*: masked contract text being approved. */
  contractSummary?: string;
}

export interface ActivityGoal {
  id: string;
  title: string;
  status?: string;
  detailLine?: string;
  updatedAt?: string;
  shared: boolean;
  nextStep?: string;
}

export interface BotActivityPanel {
  summary: BotActivitySummary | null;
  scheduled: ScheduledTask[];
  today: ActivityTask[];
  earlier: ActivityTask[];
  approvals: ActivityApproval[];
  goals: ActivityGoal[];
  /** Waiting tasks with no approval object; absent on old payloads. */
  waitingTasks?: number;
  /** Failed tasks last updated before this no longer need a look. */
  failedSince?: string;
  generatedAt?: string;
  truncated: boolean;
}

export interface ActivityOp {
  id: string;
  kind: string;
  title: string;
  detail?: string;
  command?: string;
  commandTruncated: boolean;
  output?: string;
  outputTruncated: boolean;
  exitCode?: number;
  status: ActivityStatus;
  /** Original internal tool name; detail area only. */
  toolName?: string;
  /** Consecutive thinking steps merged into this row, when > 1. */
  repeatCount?: number;
  startedAt: string;
  endedAt?: string;
  approvalId?: string;
}

export interface ActivityTaskDetail {
  task: ActivityTask | null;
  ops: ActivityOp[];
  generatedAt?: string;
  truncated: boolean;
}

export interface ApprovalDecision {
  id: string;
  kind: string;
  status: string;
  pending: boolean;
  idempotent: boolean;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;

/** A count that may arrive as a number or as the list itself; undefined when absent. */
const countOrUndefined = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.floor(value));
  if (Array.isArray(value)) return value.length;
  return undefined;
};

const list = <T>(value: unknown, map: (entry: Record<string, unknown>) => T | null): T[] =>
  Array.isArray(value)
    ? value.flatMap((entry) => {
        const mapped = map(record(entry));
        return mapped ? [mapped] : [];
      })
    : [];

const summaryOf = (value: unknown): BotActivitySummary | null => {
  const entry = record(value);
  const botId = text(entry.botId);
  if (!botId) return null;
  const pendingApprovals = count(entry.pendingApprovals);
  const waitingTasks = countOrUndefined(entry.waitingTasks);
  const runningCount = count(entry.runningCount);
  return {
    botId,
    // An older server's legacy headline folds into the real state its own
    // counts describe: waiting on the owner, running, or idle.
    headlineStatus: normalizeActivityStatus(
      entry.headlineStatus,
      pendingApprovals > 0 || (waitingTasks ?? 0) > 0
        ? "waiting_approval"
        : runningCount > 0
          ? "running"
          : "idle"
    ),
    headlineText: text(entry.headlineText) ?? "",
    headlineParams:
      entry.headlineParams && typeof entry.headlineParams === "object"
        ? {
            pendingApprovals: count(record(entry.headlineParams).pendingApprovals),
            waitingTasks: count(record(entry.headlineParams).waitingTasks),
            running: count(record(entry.headlineParams).running),
          }
        : undefined,
    sinceAt: text(entry.sinceAt),
    pendingApprovals,
    waitingTasks,
    runningCount,
  };
};

const taskOf = (value: unknown): ActivityTask | null => {
  const entry = record(value);
  const id = text(entry.id);
  if (!id) return null;
  return {
    id,
    botId: text(entry.botId) ?? "",
    title: text(entry.title) ?? "",
    // Legacy status input folds into waiting (approval anchored) or running.
    status: normalizeActivityStatus(
      entry.status,
      text(entry.approvalId) ? "waiting_approval" : entry.status === "stuck" ? "running" : "idle"
    ),
    startedAt: text(entry.startedAt) ?? "",
    updatedAt: text(entry.updatedAt) ?? text(entry.startedAt) ?? "",
    detailLine: text(entry.detailLine),
    approvalId: text(entry.approvalId),
    waitingSince:
      text(entry.waitingSince) ??
      text(entry.sinceAt) ??
      text(entry.waitingSinceAt) ??
      text(entry.waitingStartedAt) ??
      text(entry.blockedSince),
  };
};

export const EMPTY_PANEL_SUMMARY: PanelSummary = {
  global: { pendingTotal: 0, pendingApprovals: 0 },
  bots: [],
  truncated: false,
};

export const activityPanelApi = {
  summary: async (signal?: AbortSignal): Promise<PanelSummary> => {
    const payload = record(await request("/api/activity/panel", { signal }));
    const global = record(payload.global);
    const bots = list(payload.bots, summaryOf);
    const waitingTasks =
      countOrUndefined(global.waitingTasks) ??
      (bots.some((bot) => bot.waitingTasks !== undefined)
        ? bots.reduce((sum, bot) => sum + (bot.waitingTasks ?? 0), 0)
        : undefined);
    return {
      global: {
        // Recomputed from the two waiting counts so an older server's total
        // (which folded in other work) never inflates the needs-you count.
        pendingTotal:
          waitingTasks !== undefined
            ? count(global.pendingApprovals) + waitingTasks
            : count(global.pendingTotal),
        pendingApprovals: count(global.pendingApprovals),
        waitingTasks,
      },
      bots,
      generatedAt: text(payload.generatedAt),
      truncated: payload.truncated === true,
    };
  },

  botPanel: async (botId: string, signal?: AbortSignal): Promise<BotActivityPanel> => {
    const payload = record(
      await request(`/api/activity/panel/bots/${encodeURIComponent(botId)}`, { signal })
    );
    const summary = summaryOf(payload.summary);
    return {
      summary,
      scheduled: list(payload.scheduled, (entry) => {
        const id = text(entry.id);
        return id
          ? {
              id,
              title: text(entry.title) ?? text(entry.name) ?? "",
              scheduleText: text(entry.scheduleText),
              nextRunAt: text(entry.nextRunAt),
              paused: entry.paused === true,
              lastResult: text(entry.lastResult) ?? text(entry.lastStatus),
              lastRunAt: text(entry.lastRunAt),
              lastDetail: text(entry.lastDetail),
            }
          : null;
      }),
      today: list(payload.today, taskOf),
      earlier: list(payload.earlier, taskOf),
      approvals: list(payload.approvals, (entry) => {
        const id = text(entry.id);
        return id
          ? {
              id,
              botId: text(entry.botId),
              kind: text(entry.kind) ?? "",
              title: text(entry.title) ?? "",
              detail: text(entry.detail),
              createdAt: text(entry.createdAt) ?? "",
              expiresAt: text(entry.expiresAt),
              taskId: text(entry.taskId),
              channelId: text(entry.channelId),
              messageId: text(entry.messageId),
              recipient: text(entry.recipient),
              subject: text(entry.subject),
              body: text(entry.body) ?? text(entry.bodyPreview),
              instanceName: text(entry.instanceName),
              candidateCount: countOrUndefined(entry.candidateCount),
              networkMode: text(entry.networkMode),
              rulesSummary: text(entry.rulesSummary),
              contractSummary: text(entry.contractSummary),
            }
          : null;
      }),
      goals: list(payload.goals, (entry) => {
        const id = text(entry.id);
        return id
          ? {
              id,
              title: text(entry.title) ?? "",
              status: text(entry.status),
              detailLine: text(entry.detailLine),
              updatedAt: text(entry.updatedAt),
              shared: entry.shared === true,
              nextStep: text(entry.nextStep),
            }
          : null;
      }),
      waitingTasks: countOrUndefined(payload.waitingTasks) ?? summary?.waitingTasks,
      failedSince: text(payload.failedSince),
      generatedAt: text(payload.generatedAt),
      truncated: payload.truncated === true,
    };
  },

  taskDetail: async (taskId: string, signal?: AbortSignal): Promise<ActivityTaskDetail> => {
    const payload = record(
      await request(`/api/activity/panel/tasks/${encodeURIComponent(taskId)}`, { signal })
    );
    return {
      task: taskOf(payload.task),
      ops: list(payload.ops, (entry) => {
        const id = text(entry.id);
        return id
          ? {
              id,
              kind: text(entry.kind) ?? "",
              title: text(entry.title) ?? "",
              detail: text(entry.detail),
              command: text(entry.command),
              commandTruncated: entry.commandTruncated === true,
              output: text(entry.output),
              outputTruncated: entry.outputTruncated === true,
              exitCode:
                typeof entry.exitCode === "number" && Number.isFinite(entry.exitCode)
                  ? entry.exitCode
                  : undefined,
              status: normalizeActivityStatus(
                entry.status,
                entry.status === "stuck" ? "failed" : "idle"
              ),
              toolName: text(entry.toolName),
              repeatCount: countOrUndefined(entry.repeatCount),
              startedAt: text(entry.startedAt) ?? "",
              endedAt: text(entry.endedAt),
              approvalId: text(entry.approvalId),
            }
          : null;
      }),
      generatedAt: text(payload.generatedAt),
      truncated: payload.truncated === true,
    };
  },

  /**
   * One approval object, decided once. The chat card for an external draft
   * keeps its own editable send path (`mutateExternalDraft`); approvals that
   * surface in this panel are decided here, keyed by the same approvalId the
   * task dialog footer shows, so every entry point converges on one state.
   * There is no undo: the server answers it 501, so the panel never offers
   * one. A refusal the panel cannot safely resolve arrives as a 409 with a
   * stable code the caller turns into guidance.
   */
  /** Remove a finished task from the panel; the server refuses one that is still running (409). */
  dismissTask: async (taskId: string): Promise<void> => {
    await request(`/api/activity/panel/tasks/${encodeURIComponent(taskId)}/dismiss`, {
      method: "POST",
      body: JSON.stringify({}),
    });
  },
  decideApproval: async (
    approvalId: string,
    decision: "approve" | "reject"
  ): Promise<ApprovalDecision> => {
    const payload = record(
      await request(`/api/activity/panel/approvals/${encodeURIComponent(approvalId)}/${decision}`, {
        method: "POST",
        body: JSON.stringify({}),
      })
    );
    return {
      id: text(payload.id) ?? approvalId,
      kind: text(payload.kind) ?? "",
      status: text(payload.status) ?? "",
      pending: payload.pending === true,
      idempotent: payload.idempotent === true,
    };
  },
};
