import { type ActivityStatus, isActivityStatus } from "../lib/activity-panel";
import { request } from "./http";

/**
 * Client for the activity-panel contract.
 *
 *   GET  /api/activity/panel                  -> PanelSummary
 *   GET  /api/activity/panel/bots/:botId      -> BotActivityPanel
 *   GET  /api/activity/panel/tasks/:id        -> ActivityTaskDetail
 *   POST /api/activity/panel/approvals/:id/approve | /reject | /undo
 *
 * The server redacts every text field before it leaves; the renderer never
 * receives (and never asks for) the unredacted original. Responses are
 * normalised defensively so a partial or older payload renders as an empty
 * state instead of crashing the panel.
 */

export interface BotActivitySummary {
  botId: string;
  headlineStatus: ActivityStatus;
  headlineText: string;
  sinceAt?: string;
  pendingApprovals: number;
  stuckCount: number;
  runningCount: number;
}

export interface PanelSummary {
  global: { pendingTotal: number; pendingApprovals: number; stuckTotal: number };
  bots: BotActivitySummary[];
}

export interface ScheduledTask {
  id: string;
  title: string;
  nextRunAt?: string;
  lastResult?: string;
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
}

export interface ActivityApproval {
  id: string;
  title: string;
  detail?: string;
  createdAt: string;
  recipient?: string;
  subject?: string;
  body?: string;
}

export interface ActivityGoal {
  id: string;
  title: string;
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
}

export interface ActivityOp {
  id: string;
  kind: string;
  title: string;
  detail?: string;
  command?: string;
  output?: string;
  exitCode?: number;
  status: ActivityStatus;
  startedAt: string;
  endedAt?: string;
  approvalId?: string;
}

export interface ActivityTaskDetail {
  task: ActivityTask | null;
  ops: ActivityOp[];
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;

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
  return {
    botId,
    headlineStatus: isActivityStatus(entry.headlineStatus) ? entry.headlineStatus : "idle",
    headlineText: text(entry.headlineText) ?? "",
    sinceAt: text(entry.sinceAt),
    pendingApprovals: count(entry.pendingApprovals),
    stuckCount: count(entry.stuckCount),
    runningCount: count(entry.runningCount),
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
    status: isActivityStatus(entry.status) ? entry.status : "idle",
    startedAt: text(entry.startedAt) ?? "",
    updatedAt: text(entry.updatedAt) ?? text(entry.startedAt) ?? "",
    detailLine: text(entry.detailLine),
    approvalId: text(entry.approvalId),
  };
};

export const EMPTY_PANEL_SUMMARY: PanelSummary = {
  global: { pendingTotal: 0, pendingApprovals: 0, stuckTotal: 0 },
  bots: [],
};

export const activityPanelApi = {
  summary: async (signal?: AbortSignal): Promise<PanelSummary> => {
    const payload = record(await request("/api/activity/panel", { signal }));
    const global = record(payload.global);
    return {
      global: {
        pendingTotal: count(global.pendingTotal),
        pendingApprovals: count(global.pendingApprovals),
        stuckTotal: count(global.stuckTotal),
      },
      bots: list(payload.bots, summaryOf),
    };
  },

  botPanel: async (botId: string, signal?: AbortSignal): Promise<BotActivityPanel> => {
    const payload = record(
      await request(`/api/activity/panel/bots/${encodeURIComponent(botId)}`, { signal })
    );
    return {
      summary: summaryOf(payload.summary),
      scheduled: list(payload.scheduled, (entry) => {
        const id = text(entry.id);
        return id
          ? {
              id,
              title: text(entry.title) ?? "",
              nextRunAt: text(entry.nextRunAt),
              lastResult: text(entry.lastResult),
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
              title: text(entry.title) ?? "",
              detail: text(entry.detail),
              createdAt: text(entry.createdAt) ?? "",
              recipient: text(entry.recipient),
              subject: text(entry.subject),
              body: text(entry.body),
            }
          : null;
      }),
      goals: list(payload.goals, (entry) => {
        const id = text(entry.id);
        return id
          ? {
              id,
              title: text(entry.title) ?? "",
              shared: entry.shared === true,
              nextStep: text(entry.nextStep),
            }
          : null;
      }),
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
              output: text(entry.output),
              exitCode:
                typeof entry.exitCode === "number" && Number.isFinite(entry.exitCode)
                  ? entry.exitCode
                  : undefined,
              status: isActivityStatus(entry.status) ? entry.status : "idle",
              startedAt: text(entry.startedAt) ?? "",
              endedAt: text(entry.endedAt),
              approvalId: text(entry.approvalId),
            }
          : null;
      }),
    };
  },

  /**
   * One approval object, decided once. The chat card for an external draft
   * keeps its own editable send path (`mutateExternalDraft`); approvals that
   * surface in this panel are decided here, keyed by the same approvalId the
   * task dialog footer shows, so every entry point converges on one state.
   */
  decideApproval: (approvalId: string, decision: "approve" | "reject") =>
    request(`/api/activity/panel/approvals/${encodeURIComponent(approvalId)}/${decision}`, {
      method: "POST",
      body: JSON.stringify({}),
    }),

  undoApproval: (approvalId: string) =>
    request(`/api/activity/panel/approvals/${encodeURIComponent(approvalId)}/undo`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
};
