import { ApiError } from "@outcomego/contracts";
import type {
  PanelApprovalAction,
  PanelApprovalDecisionResponse,
  PanelApprovalItem,
  PanelBotResponse,
  PanelBotSummary,
  PanelGlobalSummary,
  PanelGoalSummary,
  PanelHeadlineStatus,
  PanelOp,
  PanelOpStatus,
  PanelOverviewResponse,
  PanelScheduledTask,
  PanelTaskDetailResponse,
  PanelTaskStatus,
  PanelTaskSummary,
} from "@outcomego/contracts/activity-panel";
import { resolveTaskPolicy } from "@outcomego/contracts/task-policy";
import {
  deriveRequestDisplayState,
  localDateOf,
  type RequestBlockSource,
  type RequestProgressState,
} from "@outcomego/contracts/task-overview";
import type { Prisma, PrismaClient } from "@outcomego/db";
import { readFeatureSettings, readUserTimeZone } from "@outcomego/messaging";
import { readRequestTitles } from "./request-titles";

/**
 * The bot activity panel projection: Run / RunItem / Routine / approval records
 * re-shaped for the panel with explicit statuses and server-side masking.
 * Read-only and derived; it stores nothing of its own and is reached only
 * through owner routes, never from a bot tool. Text never leaves unmasked and
 * there is no reveal path: the mask is fixed-length and the original is gone.
 */

export const PANEL_MASK = "********";

/** Finished tasks stay visible this long; unfinished work never ages out. */
const TASK_WINDOW_DAYS = 7;
const OVERVIEW_RUN_LIMIT = 1000;
const BOT_RUN_LIMIT = 300;
const OP_LIMIT = 500;
const TITLE_LIMIT = 120;
const DETAIL_LIMIT = 300;
const OUTPUT_LIMIT = 8000;

// ---------------------------------------------------------------------------
// Masking (pure)
// ---------------------------------------------------------------------------

const SENSITIVE_KEY =
  "[A-Za-z0-9_-]*?(?:api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|signing[_-]?secret|webhook[_-]?secret|session[_-]?secret|authorization|credential|password|passwd|secret|token|auth|pwd|topic)(?:[_-](?:id|value|hash))?";
const QUERY_SAFE_PARAMS = new Set([
  "page",
  "limit",
  "offset",
  "sort",
  "order",
  "tab",
  "view",
  "lang",
  "locale",
  "format",
  "type",
]);

function maskUrlQuery(url: string): string {
  const queryStart = url.indexOf("?");
  if (queryStart < 0) return url;
  const head = url.slice(0, queryStart + 1);
  const rest = url.slice(queryStart + 1);
  const hashStart = rest.indexOf("#");
  const query = hashStart < 0 ? rest : rest.slice(0, hashStart);
  const tail = hashStart < 0 ? "" : rest.slice(hashStart);
  const masked = query
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      if (eq < 0) return pair;
      const name = pair.slice(0, eq);
      return QUERY_SAFE_PARAMS.has(name.toLowerCase()) ? pair : `${name}=${PANEL_MASK}`;
    })
    .join("&");
  return head + masked + tail;
}

const MASK_RULES: ReadonlyArray<
  readonly [RegExp, string | ((match: string, ...groups: string[]) => string)]
> = [
  // PEM private key blocks, whole.
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, PANEL_MASK],
  // Authorization headers and bearer/basic credentials.
  [/\b(authorization\s*[:=]\s*)(?:bearer|basic|token)?\s*[^\s"',;\]]+/gi, `$1${PANEL_MASK}`],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/g, `Bearer ${PANEL_MASK}`],
  [/\bBasic\s+[A-Za-z0-9+/=]{8,}/g, `Basic ${PANEL_MASK}`],
  // Webhook / hook path segments: everything after the marker is the secret.
  [/(\/(?:webhooks?|hooks?)\/)[^\s"'<>)\]]+/gi, `$1${PANEL_MASK}`],
  // hooks.<provider> hosts (Slack and friends): the whole path is the secret.
  [/(\bhooks\.[A-Za-z0-9.-]+\/)[^\s"'<>)\]]+/gi, `$1${PANEL_MASK}`],
  // ntfy topics: ntfy.sh/<topic> and any ntfy host path.
  [
    /\b((?:https?:\/\/)?[A-Za-z0-9.-]*ntfy[A-Za-z0-9.-]*(?:\/[A-Za-z0-9._~-]+)?\/)[A-Za-z0-9._~-]+/gi,
    `$1${PANEL_MASK}`,
  ],
  // URL / connection-string userinfo password: scheme://user:pass@host
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+(@)/gi, `$1${PANEL_MASK}$2`],
  // Well-known token shapes.
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}\b/g, PANEL_MASK],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, PANEL_MASK],
  [/\bxox[bpars]-[A-Za-z0-9-]{10,}\b/g, PANEL_MASK],
  [/\bAKIA[0-9A-Z]{16}\b/g, PANEL_MASK],
  [/\bAIza[A-Za-z0-9_-]{20,}\b/g, PANEL_MASK],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, PANEL_MASK],
  // Key-value pairs: JSON, env assignments, headers, CLI flags, form fields.
  // The key must end in a sensitive word so `tokenCount: 5` stays readable.
  [
    new RegExp(
      `(["']?${SENSITIVE_KEY}["']?\\s*[:=]\\s*)("[^"\\r\\n]*"|'[^'\\r\\n]*'|[^\\s,;'"\\]}&]+)`,
      "gi"
    ),
    `$1${PANEL_MASK}`,
  ],
  [
    new RegExp(`(--${SENSITIVE_KEY}\\s+)("[^"\\r\\n]*"|'[^'\\r\\n]*'|[^\\s]+)`, "gi"),
    `$1${PANEL_MASK}`,
  ],
];

/**
 * Mask credentials in free text. `knownSecrets` are erased exactly first
 * (raw and URL-encoded forms); the pattern layer then covers Authorization /
 * Bearer, sensitive key-values (JSON, env, flags), URL query parameters
 * outside a small safe list, webhook paths, ntfy topics, connection-string
 * passwords and known token shapes. The mask is fixed-length: no prefix,
 * suffix or length leaks.
 */
export function maskSecrets(text: string, knownSecrets: readonly string[] = []): string {
  let masked = text;
  for (const secret of knownSecrets) {
    if (secret.length < 4) continue;
    masked = masked.split(secret).join(PANEL_MASK);
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) masked = masked.split(encoded).join(PANEL_MASK);
  }
  // URLs first for query masking, before key-value rules see the pairs.
  masked = masked.replace(/https?:\/\/[^\s"'<>)\]]+/gi, (url) => maskUrlQuery(url));
  for (const [pattern, replacement] of MASK_RULES) {
    masked = masked.replace(pattern, replacement as never);
  }
  return masked;
}

/** Mask, collapse to one line and cap the length for titles and detail lines. */
export function maskLine(text: string, limit = DETAIL_LIMIT): string {
  const oneLine = maskSecrets(text).replace(/\s+/g, " ").trim();
  return oneLine.length > limit ? `${oneLine.slice(0, limit - 1)}…` : oneLine;
}

// ---------------------------------------------------------------------------
// Status derivation (pure)
// ---------------------------------------------------------------------------

export interface TaskStatusInput {
  runStatus: string;
  requestState?: RequestProgressState | undefined;
  blockSource?: RequestBlockSource | undefined;
  reconciliations?: number;
  nextCheckAt?: Date | null;
  hasPendingApproval?: boolean;
}

/**
 * One task's panel status. A pending approval outranks everything; then the
 * request-progress display state (the same derivation the activity list uses);
 * then the run's own status. Cancelled is stopped, never failed.
 */
export function derivePanelTaskStatus(
  input: TaskStatusInput,
  now: Date,
  policy: { checkOverdueMinutes: number }
): PanelTaskStatus {
  if (input.hasPendingApproval) return "waiting_approval";
  if (input.runStatus === "cancelled") return "stopped";
  if (input.requestState) {
    const display = deriveRequestDisplayState(
      {
        state: input.requestState,
        blockSource: input.blockSource,
        reconciliations: input.reconciliations ?? 0,
        nextCheckAt: input.nextCheckAt ?? null,
      },
      now,
      policy
    );
    switch (display) {
      case "needs_owner":
        return "waiting_approval";
      case "no_follow_up":
      case "check_not_fired":
      case "blocked":
        return "stuck";
      case "waiting":
        return "submitted";
      case "in_progress":
      case "verifying":
        return "running";
      case "completed":
        return "done";
    }
  }
  switch (input.runStatus) {
    case "queued":
      return "queued";
    case "running":
      return "running";
    case "completed":
      return "done";
    case "failed":
    case "interrupted":
      return "failed";
    default:
      return "queued";
  }
}

/** Anomaly-first ordering for task lists; same tier by recency, then id. */
const TASK_RANK: Record<PanelTaskStatus, number> = {
  waiting_approval: 0,
  stuck: 1,
  failed: 2,
  running: 3,
  queued: 4,
  submitted: 5,
  done: 6,
  stopped: 7,
};

export function comparePanelTasks(a: PanelTaskSummary, b: PanelTaskSummary): number {
  if (TASK_RANK[a.status] !== TASK_RANK[b.status]) return TASK_RANK[a.status] - TASK_RANK[b.status];
  if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function sortPanelTasks(tasks: readonly PanelTaskSummary[]): PanelTaskSummary[] {
  return [...tasks].sort(comparePanelTasks);
}

const UNRESOLVED: ReadonlySet<PanelTaskStatus> = new Set([
  "waiting_approval",
  "stuck",
  "failed",
  "running",
  "queued",
  "submitted",
]);

/**
 * Split into today / earlier in the owner's time zone. Unresolved work stays
 * in today however old it is; finished work from before today moves to earlier.
 */
export function groupPanelTasks(
  tasks: readonly PanelTaskSummary[],
  now: Date,
  timeZone: string
): { today: PanelTaskSummary[]; earlier: PanelTaskSummary[] } {
  const todayKey = localDateOf(now, timeZone);
  const today: PanelTaskSummary[] = [];
  const earlier: PanelTaskSummary[] = [];
  for (const task of tasks) {
    const startedToday = localDateOf(new Date(task.startedAt), timeZone) === todayKey;
    (startedToday || UNRESOLVED.has(task.status) ? today : earlier).push(task);
  }
  return { today: sortPanelTasks(today), earlier: sortPanelTasks(earlier) };
}

export interface BotSummaryInput {
  botId: string;
  name: string;
  tasks: readonly PanelTaskSummary[];
  approvals: readonly PanelApprovalItem[];
  /** Failed tasks older than this no longer count as needing a look. */
  failedCutoff: Date;
  /** Headline start when the bot has no tasks at all. */
  fallbackSince: Date;
}

const HEADLINE_TEXT: Record<
  PanelHeadlineStatus,
  (input: BotSummaryInput, counts: { pending: number; stuck: number; running: number }) => string
> = {
  waiting_approval: (_input, counts) => `等你批准 · ${counts.pending} 项待批`,
  stuck: (input, counts) => {
    const task = input.tasks.find((row) => row.status === "stuck");
    return `卡住 · ${task?.detailLine || task?.title || `${counts.stuck} 个任务`}`;
  },
  failed: (input) => {
    const task = input.tasks.find((row) => row.status === "failed");
    return `失败 · ${task?.detailLine || task?.title || "任务失败"}`;
  },
  running: (input, counts) => {
    const task = input.tasks.find((row) => row.status === "running");
    return counts.running > 1
      ? `运行中 · ${counts.running} 个任务`
      : `运行中 · ${task?.title ?? ""}`.trim();
  },
  queued: () => "排队中",
  submitted: () => "已提交 · 等 review",
  idle: () => "空闲",
};

/**
 * A bot's headline and counts from its tasks and approval queue, one source so
 * badges and lists cannot disagree. Priority: waiting approval > stuck/failed
 * > running/queued > submitted > idle. Only the highest tier is reported.
 */
export function summarizeBot(input: BotSummaryInput): PanelBotSummary {
  const linkedTaskIds = new Set(input.approvals.flatMap((row) => (row.taskId ? [row.taskId] : [])));
  const unlinkedWaiting = input.tasks.filter(
    (task) => task.status === "waiting_approval" && !linkedTaskIds.has(task.id)
  ).length;
  const pendingApprovals = input.approvals.length + unlinkedWaiting;
  const stuckTasks = input.tasks.filter((task) => task.status === "stuck");
  const failedTasks = input.tasks.filter(
    (task) => task.status === "failed" && new Date(task.updatedAt) >= input.failedCutoff
  );
  const stuckCount = stuckTasks.length + failedTasks.length;
  const runningCount = input.tasks.filter((task) => task.status === "running").length;

  const tiers: Array<{ status: PanelHeadlineStatus; since: string[] }> = [
    {
      status: "waiting_approval",
      since: [
        ...input.approvals.map((row) => row.createdAt),
        ...input.tasks
          .filter((task) => task.status === "waiting_approval")
          .map((task) => task.updatedAt),
      ],
    },
    { status: "stuck", since: stuckTasks.map((task) => task.updatedAt) },
    { status: "failed", since: failedTasks.map((task) => task.updatedAt) },
    {
      status: "running",
      since: input.tasks.filter((task) => task.status === "running").map((task) => task.startedAt),
    },
    {
      status: "queued",
      since: input.tasks.filter((task) => task.status === "queued").map((task) => task.startedAt),
    },
    {
      status: "submitted",
      since: input.tasks
        .filter((task) => task.status === "submitted")
        .map((task) => task.updatedAt),
    },
  ];
  const winning = tiers.find((tier) => tier.since.length > 0);
  const headlineStatus = winning?.status ?? "idle";
  const sinceAt = winning
    ? winning.since.reduce((earliest, at) => (at < earliest ? at : earliest))
    : (input.tasks
        .map((task) => task.updatedAt)
        .sort()
        .at(-1) ?? input.fallbackSince.toISOString());
  return {
    botId: input.botId,
    name: input.name,
    headlineStatus,
    headlineText: maskLine(
      HEADLINE_TEXT[headlineStatus](input, {
        pending: pendingApprovals,
        stuck: stuckCount,
        running: runningCount,
      }),
      TITLE_LIMIT
    ),
    sinceAt,
    pendingApprovals,
    stuckCount,
    runningCount,
  };
}

export function summarizeGlobal(bots: readonly PanelBotSummary[]): PanelGlobalSummary {
  const pendingApprovals = bots.reduce((sum, bot) => sum + bot.pendingApprovals, 0);
  const stuckTotal = bots.reduce((sum, bot) => sum + bot.stuckCount, 0);
  return { pendingTotal: pendingApprovals + stuckTotal, pendingApprovals, stuckTotal };
}

// ---------------------------------------------------------------------------
// Op projection (pure)
// ---------------------------------------------------------------------------

const OP_TITLES: Record<string, string> = {
  command: "执行命令",
  file_change: "修改文件",
  agent_message: "发送消息",
  reasoning: "思考",
  compaction: "压缩上下文",
  error: "运行出错",
  approval: "等待批准",
};

/** Left-column action name: a server template, never free text or command text. */
export function panelOpTitle(kind: string, toolName?: string | null): string {
  if (kind === "tool") {
    const safe = toolName && /^[A-Za-z0-9_.-]{1,64}$/.test(toolName) ? toolName : null;
    return safe ? `调用工具 ${safe}` : "调用工具";
  }
  return OP_TITLES[kind] ?? "执行步骤";
}

export function panelOpStatus(runItemStatus: string): PanelOpStatus {
  switch (runItemStatus) {
    case "running":
      return "running";
    case "completed":
      return "done";
    case "failed":
      return "failed";
    case "cancelled":
      return "stopped";
    default:
      return "queued";
  }
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

export interface RunItemRow {
  id: string;
  kind: string;
  status: string;
  title: string | null;
  content: unknown;
  startedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
}

/** Project one stored RunItem into a masked panel op. */
export function projectRunItem(row: RunItemRow): PanelOp {
  const content = record(row.content);
  const result = record(content.result);
  const details = record(result.details);
  const toolName = text(content.tool) ?? (row.kind === "tool" ? row.title : null);
  const op: PanelOp = {
    id: row.id,
    kind: row.kind,
    title: panelOpTitle(row.kind, toolName),
    status: panelOpStatus(row.status),
    startedAt: (row.startedAt ?? row.createdAt).toISOString(),
    ...(row.completedAt ? { endedAt: row.completedAt.toISOString() } : {}),
  };
  const command = text(content.command);
  if (command) op.command = maskSecrets(command);
  const exitCode =
    typeof details.exitCode === "number"
      ? details.exitCode
      : typeof content.exitCode === "number"
        ? content.exitCode
        : null;
  if (exitCode !== null) op.exitCode = exitCode;
  const outputParts = Array.isArray(result.content)
    ? result.content.flatMap((part) => {
        const piece = record(part);
        return piece.type === "text" && typeof piece.text === "string" ? [piece.text] : [];
      })
    : [];
  const output = outputParts.join("\n") || text(content.output) || text(content.aggregatedOutput);
  if (output) {
    const masked = maskSecrets(output);
    op.output = masked.length > OUTPUT_LIMIT ? masked.slice(0, OUTPUT_LIMIT) : masked;
    if (masked.length > OUTPUT_LIMIT) op.outputTruncated = true;
  }
  const detail =
    row.kind === "error"
      ? (text(content.message) ?? text(record(content.error).message) ?? row.title)
      : row.kind === "agent_message"
        ? text(content.text)
        : row.kind === "file_change" && Array.isArray(content.changes)
          ? content.changes
              .flatMap((change) => {
                const path = text(record(change).path);
                return path ? [path] : [];
              })
              .join("\n") || null
          : null;
  if (detail) op.detail = maskLine(detail, OUTPUT_LIMIT);
  return op;
}

// ---------------------------------------------------------------------------
// Service: real records in, panel projection out
// ---------------------------------------------------------------------------

interface StoredProgress {
  state: RequestProgressState;
  summary: string;
  nextAction?: string;
  blockSource?: RequestBlockSource;
}

const runRows = {
  id: true,
  botId: true,
  channelId: true,
  userMessageId: true,
  outcomeId: true,
  origin: true,
  status: true,
  error: true,
  requestProgress: true,
  requestReconciliations: true,
  requestNextCheckAt: true,
  startedAt: true,
  completedAt: true,
  createdAt: true,
  updatedAt: true,
  routineExecution: { select: { routine: { select: { name: true } } } },
  outcomeWorkItem: { select: { title: true } },
} satisfies Prisma.RunSelect;
type RunRow = Prisma.RunGetPayload<{ select: typeof runRows }>;

const ORIGIN_TITLES: Record<string, string> = {
  user: "对话任务",
  agent: "后台任务",
  group: "群聊任务",
  routine: "预定任务运行",
  event: "事件触发任务",
  connector: "连接器任务",
  background_revival: "续跑任务",
  handoff_resume: "续跑任务",
  broadcast: "广播任务",
  outcome: "目标任务",
  outcome_thread: "目标讨论",
};

const STATUS_DETAIL: Record<PanelTaskStatus, string> = {
  queued: "排队中",
  running: "运行中",
  waiting_approval: "等你批准",
  stuck: "卡住，等待处理",
  failed: "失败",
  submitted: "已提交 · 等 review",
  done: "已完成",
  stopped: "已停止",
};

function errorText(error: unknown): string | null {
  if (typeof error === "string") return error || null;
  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof error.message === "string"
  ) {
    return error.message || null;
  }
  return null;
}

/**
 * The existing decision mechanisms the panel reuses, injected so the panel
 * never grows a parallel approval state: credential and network approvals are
 * decided through their chat card (respond/dismiss wakes the bot exactly as
 * answering the card does), and a goal waiting on approval goes through the
 * same contract-approval call as the goal page.
 */
export interface PanelApprovalPorts {
  respondToWidget: (
    messageId: string,
    input: { value: string; clientId: string }
  ) => Promise<{ accepted: boolean }>;
  dismissWidget: (
    messageId: string,
    input: { clientId: string }
  ) => Promise<{ accepted: boolean }>;
  approveOutcome: (
    outcomeId: string,
    revisionNumber: number,
    input: { expectedRevision: number; confirmationText: string; clientRequestId: string },
    actor: `user:${string}` | "owner:local"
  ) => Promise<unknown>;
}

export class ActivityPanelService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly ports?: PanelApprovalPorts
  ) {}

  /**
   * Decide one queued approval object. Approve/reject land on the real record
   * through its existing mechanism; repeating the landed decision returns the
   * terminal state without deciding again, and deciding against it is a 409.
   * Objects with no safe generic decision (a goal decision with options to
   * choose between, a human action to perform, a contract to reject, a
   * firewall policy still to verify verbatim) return an explicit 409 rather
   * than a fabricated success. Undo has no existing mechanism to reuse — a
   * dismissed card cannot be un-dismissed — so it is a 501, never a fake
   * restore. Unknown ids and another owner's goal are both 404.
   */
  async decideApproval(
    approvalId: string,
    action: PanelApprovalAction,
    ownerId = "local",
    now = new Date()
  ): Promise<PanelApprovalDecisionResponse> {
    const [credential, network, outcome] = await Promise.all([
      this.prisma.bitwardenReadApproval.findUnique({
        where: { id: approvalId },
        select: {
          id: true,
          status: true,
          title: true,
          itemId: true,
          connectionId: true,
          candidates: true,
          widgetMessageId: true,
          expiresAt: true,
        },
      }),
      this.prisma.computerNetworkPolicyApproval.findUnique({
        where: { id: approvalId },
        select: { id: true, status: true, widgetMessageId: true, expiresAt: true, consumedAt: true },
      }),
      this.prisma.outcome.findUnique({
        where: { id: approvalId },
        select: {
          id: true,
          ownerId: true,
          kind: true,
          status: true,
          currentRevision: { select: { revision: true, status: true } },
        },
      }),
    ]);
    // Lease/search rows share the credential table but are not approvals.
    if (credential && !credential.title.startsWith("__"))
      return this.decideCredential(credential, action, now);
    if (network) return this.decideNetwork(network, action, now);
    if (outcome && outcome.ownerId === ownerId) return this.decideOutcome(outcome, action, ownerId);
    throw new ApiError(404, "approval_not_found", "No approval has this ID");
  }

  private decision(
    id: string,
    kind: string,
    action: PanelApprovalAction,
    status: string,
    pending: boolean,
    idempotent = false
  ): PanelApprovalDecisionResponse {
    return { id, kind, action, status, pending, idempotent };
  }

  private undoUnsupported(): never {
    throw new ApiError(
      501,
      "approval_undo_unsupported",
      "This decision cannot be undone. Ask the bot to request approval again if it is still needed."
    );
  }

  private alreadyDecided(status: string): never {
    throw new ApiError(409, "approval_already_decided", `This approval is already ${status}`, {
      status,
    });
  }

  private requirePorts(): PanelApprovalPorts {
    if (!this.ports)
      throw new ApiError(503, "approval_decision_unavailable", "Approval decisions are not configured");
    return this.ports;
  }

  private async decideCredential(
    row: {
      id: string;
      status: string;
      itemId: string | null;
      connectionId: string | null;
      candidates: unknown;
      widgetMessageId: string | null;
      expiresAt: Date;
    },
    action: PanelApprovalAction,
    now: Date
  ): Promise<PanelApprovalDecisionResponse> {
    const kind = "credential_read";
    if (action === "undo") this.undoUnsupported();
    if (row.status === "approved") {
      if (action === "approve" && row.expiresAt > now)
        return this.decision(row.id, kind, action, "approved", false, true);
      this.alreadyDecided(row.expiresAt > now ? "approved" : "expired");
    }
    if (row.status === "denied") {
      if (action === "reject") return this.decision(row.id, kind, action, "denied", false, true);
      this.alreadyDecided("denied");
    }
    if (row.status !== "pending" || row.expiresAt <= now) {
      if (row.status === "pending")
        await this.prisma.bitwardenReadApproval.updateMany({
          where: { id: row.id, status: "pending" },
          data: { status: "expired" },
        });
      throw new ApiError(409, "approval_expired", "This credential approval has expired");
    }
    if (action === "reject") {
      if (row.widgetMessageId)
        await this.requirePorts().dismissWidget(row.widgetMessageId, {
          clientId: `panel:${row.id}:reject`,
        });
      else
        await this.prisma.bitwardenReadApproval.updateMany({
          where: { id: row.id, status: "pending" },
          data: { status: "denied" },
        });
      return this.settledCredential(row.id, action);
    }
    // Approve: the card answer must name the item. One known item is safe to
    // answer from the panel; choosing between several is the card's job.
    const candidates = Array.isArray(row.candidates)
      ? (row.candidates as Array<{ connectionId?: unknown; itemId?: unknown }>)
      : [];
    const value =
      row.itemId && row.connectionId
        ? `${row.connectionId}:${row.itemId}`
        : row.itemId
          ? row.itemId
          : candidates.length === 1 &&
              typeof candidates[0]!.connectionId === "string" &&
              typeof candidates[0]!.itemId === "string"
            ? `${candidates[0]!.connectionId}:${candidates[0]!.itemId}`
            : null;
    if (!value)
      throw new ApiError(
        409,
        "approval_needs_selection",
        "Choose which saved login may be read on the approval card in chat"
      );
    if (!row.widgetMessageId)
      throw new ApiError(
        409,
        "approval_card_missing",
        "The approval card is no longer available; ask the bot to request approval again"
      );
    await this.requirePorts().respondToWidget(row.widgetMessageId, {
      value,
      clientId: `panel:${row.id}:approve`,
    });
    return this.settledCredential(row.id, action);
  }

  /** Re-read after deciding through the card so a race reports the real terminal state. */
  private async settledCredential(
    id: string,
    action: PanelApprovalAction
  ): Promise<PanelApprovalDecisionResponse> {
    const row = await this.prisma.bitwardenReadApproval.findUnique({
      where: { id },
      select: { status: true },
    });
    const status = row?.status ?? "expired";
    const wanted = action === "approve" ? "approved" : "denied";
    if (status === wanted) return this.decision(id, "credential_read", action, status, false);
    if (status === "pending")
      throw new ApiError(409, "approval_not_settled", "The approval did not settle; try again");
    this.alreadyDecided(status);
  }

  private async decideNetwork(
    row: {
      id: string;
      status: string;
      widgetMessageId: string | null;
      expiresAt: Date;
      consumedAt: Date | null;
    },
    action: PanelApprovalAction,
    now: Date
  ): Promise<PanelApprovalDecisionResponse> {
    const kind = "network_policy";
    if (action === "undo") this.undoUnsupported();
    if (row.status === "approved") {
      if (action === "approve") return this.decision(row.id, kind, action, "approved", false, true);
      this.alreadyDecided("approved");
    }
    if (row.status === "denied") {
      if (action === "reject") return this.decision(row.id, kind, action, "denied", false, true);
      this.alreadyDecided("denied");
    }
    const live = ["verification_pending", "approval_pending"].includes(row.status);
    if (!live || row.expiresAt <= now) {
      if (live)
        await this.prisma.computerNetworkPolicyApproval.updateMany({
          where: { id: row.id, status: row.status },
          data: { status: "expired" },
        });
      throw new ApiError(409, "approval_expired", "This firewall approval has expired");
    }
    if (action === "reject") {
      if (row.widgetMessageId)
        await this.requirePorts().dismissWidget(row.widgetMessageId, {
          clientId: `panel:${row.id}:reject`,
        });
      else
        await this.prisma.computerNetworkPolicyApproval.updateMany({
          where: { id: row.id, status: row.status },
          data: { status: "denied" },
        });
      return this.settledNetwork(row.id, action);
    }
    // The verification step exists so the owner checks the exact rules on the
    // card; the panel does not show them, so it must not verify blind. Once
    // verified, the final approval can be given from the panel.
    if (row.status === "verification_pending")
      throw new ApiError(
        409,
        "approval_needs_verification",
        "Verify the exact firewall policy on the card in chat first, then approve it here"
      );
    if (!row.widgetMessageId)
      throw new ApiError(
        409,
        "approval_card_missing",
        "The final approval card has not been published yet; try again in a moment"
      );
    await this.requirePorts().respondToWidget(row.widgetMessageId, {
      value: "approve",
      clientId: `panel:${row.id}:approve`,
    });
    return this.settledNetwork(row.id, action);
  }

  private async settledNetwork(
    id: string,
    action: PanelApprovalAction
  ): Promise<PanelApprovalDecisionResponse> {
    const row = await this.prisma.computerNetworkPolicyApproval.findUnique({
      where: { id },
      select: { status: true },
    });
    const status = row?.status ?? "expired";
    const wanted = action === "approve" ? "approved" : "denied";
    if (status === wanted) return this.decision(id, "network_policy", action, status, false);
    if (status === "verification_pending" || status === "approval_pending")
      throw new ApiError(409, "approval_not_settled", "The approval did not settle; try again");
    this.alreadyDecided(status);
  }

  private async decideOutcome(
    row: {
      id: string;
      kind: string;
      status: string;
      currentRevision: { revision: number; status: string } | null;
    },
    action: PanelApprovalAction,
    ownerId: string
  ): Promise<PanelApprovalDecisionResponse> {
    const kind =
      row.status === "decision_pending"
        ? "outcome_decision"
        : row.status === "human_action_pending"
          ? "human_action"
          : "outcome_approval";
    if (action === "undo") this.undoUnsupported();
    // A decision offers options to choose between and a human action is work
    // to perform and report; neither collapses to approve/reject safely.
    if (row.status === "decision_pending")
      throw new ApiError(
        409,
        "approval_needs_choice",
        "This goal is waiting on a choice between options; decide it on the goal page"
      );
    if (row.status === "human_action_pending")
      throw new ApiError(
        409,
        "approval_needs_human_action",
        "This goal is waiting on an action only you can do; complete it on the goal page"
      );
    if (row.status !== "pending_approval") {
      if (action === "approve" && row.currentRevision?.status === "approved")
        return this.decision(row.id, kind, action, row.status, false, true);
      throw new ApiError(
        409,
        "approval_not_pending",
        `This goal is not waiting for approval (it is ${row.status})`,
        { status: row.status }
      );
    }
    // There is no reject-a-contract path; cancelling the goal is a separate,
    // destructive action on the goal page, not a panel reject.
    if (action === "reject")
      throw new ApiError(
        409,
        "approval_reject_unsupported",
        "A goal contract cannot be rejected from the panel; edit or cancel the goal on its page"
      );
    if (row.kind !== "standard" || !row.currentRevision)
      throw new ApiError(
        409,
        "approval_unsupported",
        "This goal cannot be approved from the panel; open it on the goal page"
      );
    const revision = row.currentRevision.revision;
    await this.requirePorts().approveOutcome(
      row.id,
      revision,
      {
        expectedRevision: revision,
        confirmationText: "Approved from the activity panel after reviewing the goal.",
        // Deterministic, so a repeated panel approve replays the same
        // idempotent approval instead of approving twice.
        clientRequestId: `panel-approve:${row.id}:${revision}`,
      },
      ownerId === "local" ? "owner:local" : `user:${ownerId}`
    );
    const after = await this.prisma.outcome.findUnique({
      where: { id: row.id },
      select: { status: true },
    });
    return this.decision(row.id, kind, action, after?.status ?? "approved", false);
  }

  /** Global totals plus every active bot's headline, from one read. */
  async overview(ownerId = "local", now = new Date()): Promise<PanelOverviewResponse> {
    const bots = await this.bots();
    const botIds = bots.map((bot) => bot.id);
    const [approvals, policy] = await Promise.all([
      this.approvals(botIds, ownerId, now),
      this.policy(),
    ]);
    const tasks = await this.tasks(botIds, OVERVIEW_RUN_LIMIT, now, approvals);
    const failedCutoff = new Date(now.getTime() - policy.recentHours * 3_600_000);
    const summaries = bots.map((bot) =>
      summarizeBot({
        botId: bot.id,
        name: bot.name,
        tasks: tasks.rows.filter((task) => task.botId === bot.id),
        approvals: approvals.filter((row) => row.botId === bot.id),
        failedCutoff,
        fallbackSince: bot.updatedAt,
      })
    );
    return {
      global: summarizeGlobal(summaries),
      bots: summaries,
      generatedAt: now.toISOString(),
      truncated: tasks.truncated,
    };
  }

  /** One bot: headline, scheduled routines, today/earlier tasks, approval queue, goals. */
  async botPanel(
    botId: string,
    ownerId = "local",
    now = new Date()
  ): Promise<PanelBotResponse | null> {
    const bot = await this.prisma.bot.findFirst({
      where: { id: botId, status: "active", subagentIdentity: { is: null } },
      select: { id: true, name: true, updatedAt: true },
    });
    if (!bot) return null;
    const [approvals, scheduled, goals, policy, timeZone] = await Promise.all([
      this.approvals([botId], ownerId, now),
      this.scheduled(botId),
      this.goals(botId, ownerId),
      this.policy(),
      readUserTimeZone(this.prisma).catch(() => "UTC"),
    ]);
    const tasks = await this.tasks([botId], BOT_RUN_LIMIT, now, approvals);
    const summary = summarizeBot({
      botId: bot.id,
      name: bot.name,
      tasks: tasks.rows,
      approvals,
      failedCutoff: new Date(now.getTime() - policy.recentHours * 3_600_000),
      fallbackSince: bot.updatedAt,
    });
    const grouped = groupPanelTasks(tasks.rows, now, timeZone);
    return {
      summary,
      scheduled,
      today: grouped.today,
      earlier: grouped.earlier,
      approvals,
      goals,
      generatedAt: now.toISOString(),
      truncated: tasks.truncated,
    };
  }

  /** One task with its masked ops; pending approvals anchored to it ride along as ops. */
  async taskDetail(
    taskId: string,
    ownerId = "local",
    now = new Date()
  ): Promise<PanelTaskDetailResponse | null> {
    const row = await this.prisma.run.findUnique({ where: { id: taskId }, select: runRows });
    if (!row) return null;
    const [items, approvals, titles, policy] = await Promise.all([
      this.prisma.runItem.findMany({
        where: { runId: taskId },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: OP_LIMIT,
        select: {
          id: true,
          kind: true,
          status: true,
          title: true,
          content: true,
          startedAt: true,
          completedAt: true,
          createdAt: true,
        },
      }),
      this.approvals([row.botId], ownerId, now),
      readRequestTitles(this.prisma, [row]),
      this.policy(),
    ]);
    const taskApprovals = approvals.filter((approval) => approval.taskId === taskId);
    const task = this.taskSummary(
      row,
      titles.get(row.userMessageId),
      taskApprovals[0],
      now,
      policy.checkOverdueMinutes
    );
    const ops = items.map((item) => projectRunItem(item));
    for (const approval of taskApprovals) {
      ops.push({
        id: `approval:${approval.id}`,
        kind: "approval",
        title: panelOpTitle("approval"),
        detail: approval.title,
        status: "waiting_approval",
        startedAt: approval.createdAt,
        approvalId: approval.id,
      });
    }
    ops.sort((a, b) =>
      a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : a.id < b.id ? -1 : 1
    );
    return { task, ops, generatedAt: now.toISOString() };
  }

  private async policy(): Promise<{ recentHours: number; checkOverdueMinutes: number }> {
    const policy = resolveTaskPolicy((await readFeatureSettings(this.prisma)).taskPolicy);
    return {
      recentHours: Number(policy["activity.recentCompletedHours"]),
      checkOverdueMinutes: Number(policy["activity.checkOverdueMinutes"]),
    };
  }

  private bots() {
    return this.prisma.bot.findMany({
      where: { status: "active", subagentIdentity: { is: null } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true, name: true, updatedAt: true },
    });
  }

  /**
   * Tasks are Runs: unfinished however old, blocked/waiting requests however
   * old, finished ones inside the window. Bootstrap provisioning runs are not
   * bot work and never appear.
   */
  private async tasks(
    botIds: readonly string[],
    limit: number,
    now: Date,
    approvals: readonly PanelApprovalItem[]
  ): Promise<{ rows: PanelTaskSummary[]; truncated: boolean }> {
    if (!botIds.length) return { rows: [], truncated: false };
    const cutoff = new Date(now.getTime() - TASK_WINDOW_DAYS * 86_400_000);
    const [rows, policy] = await Promise.all([
      this.prisma.run.findMany({
        where: {
          botId: { in: [...botIds] },
          origin: { not: "bootstrap" },
          OR: [
            { status: { in: ["queued", "running"] } },
            { updatedAt: { gte: cutoff } },
            { requestProgress: { path: ["state"], equals: "blocked" } },
            { requestProgress: { path: ["state"], equals: "waiting" } },
          ],
        },
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        take: limit + 1,
        select: runRows,
      }),
      this.policy(),
    ]);
    const truncated = rows.length > limit;
    const page = truncated ? rows.slice(0, limit) : rows;
    const titles = await readRequestTitles(this.prisma, page);
    const approvalByTask = new Map(
      approvals.flatMap((approval) =>
        approval.taskId ? [[approval.taskId, approval] as const] : []
      )
    );
    return {
      rows: page.map((row) =>
        this.taskSummary(
          row,
          titles.get(row.userMessageId),
          approvalByTask.get(row.id),
          now,
          policy.checkOverdueMinutes
        )
      ),
      truncated,
    };
  }

  private taskSummary(
    row: RunRow,
    requestTitle: string | undefined,
    approval: PanelApprovalItem | undefined,
    now: Date,
    checkOverdueMinutes: number
  ): PanelTaskSummary {
    const progress = (row.requestProgress as unknown as StoredProgress | null) ?? null;
    const status = derivePanelTaskStatus(
      {
        runStatus: row.status,
        requestState: progress?.state,
        blockSource: progress?.blockSource,
        reconciliations: row.requestReconciliations,
        nextCheckAt: row.requestNextCheckAt,
        hasPendingApproval: Boolean(approval),
      },
      now,
      { checkOverdueMinutes }
    );
    const rawTitle =
      requestTitle?.trim() ||
      row.outcomeWorkItem?.title ||
      row.routineExecution?.routine.name ||
      ORIGIN_TITLES[row.origin] ||
      "任务";
    const detail =
      (status === "failed" || status === "stuck" ? errorText(row.error) : null) ??
      progress?.nextAction ??
      progress?.summary ??
      STATUS_DETAIL[status];
    return {
      id: row.id,
      botId: row.botId,
      title: maskLine(rawTitle, TITLE_LIMIT),
      status,
      startedAt: (row.startedAt ?? row.createdAt).toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      detailLine: maskLine(detail, DETAIL_LIMIT),
      ...(approval ? { approvalId: approval.id } : {}),
    };
  }

  /**
   * The pending approval queue from the real approval records: credential
   * reads, network-policy changes, and outcomes waiting on the owner.
   * External-message drafts have no unified approval table, so they are not
   * invented here; a request blocked on the owner still surfaces as a
   * waiting_approval task.
   */
  private async approvals(
    botIds: readonly string[],
    ownerId: string,
    now: Date
  ): Promise<PanelApprovalItem[]> {
    if (!botIds.length) return [];
    const [credential, network, outcomes] = await Promise.all([
      this.prisma.bitwardenReadApproval.findMany({
        where: { botId: { in: [...botIds] }, status: "pending", expiresAt: { gt: now } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: {
          id: true,
          botId: true,
          title: true,
          hostname: true,
          sourceRunId: true,
          createdAt: true,
          expiresAt: true,
        },
      }),
      this.prisma.computerNetworkPolicyApproval.findMany({
        where: {
          botId: { in: [...botIds] },
          status: { in: ["verification_pending", "approval_pending"] },
          expiresAt: { gt: now },
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { id: true, botId: true, sourceRunId: true, createdAt: true, expiresAt: true },
      }),
      this.prisma.outcome.findMany({
        where: {
          ownerId,
          botId: { in: [...botIds] },
          kind: { in: ["standard", "tracked"] },
          status: { in: ["pending_approval", "decision_pending", "human_action_pending"] },
        },
        orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
        select: { id: true, botId: true, title: true, status: true, updatedAt: true },
      }),
    ]);
    const items: PanelApprovalItem[] = [
      ...credential.map((row) => ({
        id: row.id,
        botId: row.botId,
        kind: "credential_read",
        title: maskLine(`批准读取凭据 · ${row.title || row.hostname}`, TITLE_LIMIT),
        detail: maskLine(row.hostname, TITLE_LIMIT),
        createdAt: row.createdAt.toISOString(),
        expiresAt: row.expiresAt.toISOString(),
        taskId: row.sourceRunId,
      })),
      ...network.map((row) => ({
        id: row.id,
        botId: row.botId,
        kind: "network_policy",
        title: "批准网络策略变更",
        createdAt: row.createdAt.toISOString(),
        expiresAt: row.expiresAt.toISOString(),
        taskId: row.sourceRunId,
      })),
      ...outcomes.map((row) => ({
        id: row.id,
        botId: row.botId!,
        kind:
          row.status === "pending_approval"
            ? "outcome_approval"
            : row.status === "decision_pending"
              ? "outcome_decision"
              : "human_action",
        title: maskLine(
          `${row.status === "pending_approval" ? "批准目标" : row.status === "decision_pending" ? "目标待决策" : "目标待你处理"} · ${row.title}`,
          TITLE_LIMIT
        ),
        detail: maskLine(row.title, DETAIL_LIMIT),
        createdAt: row.updatedAt.toISOString(),
        expiresAt: null,
      })),
    ];
    return items.sort((a, b) =>
      a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1
    );
  }

  private async scheduled(botId: string): Promise<PanelScheduledTask[]> {
    const routines = await this.prisma.routine.findMany({
      where: { enabled: true, deletedAt: null, OR: [{ botId }, { executorBotId: botId }] },
      orderBy: [{ nextRunAt: "asc" }, { id: "asc" }],
      take: 200,
      select: {
        id: true,
        name: true,
        scheduleText: true,
        nextRunAt: true,
        pausedAt: true,
        executions: {
          orderBy: { createdAt: "desc" },
          take: 1,
          select: {
            status: true,
            error: true,
            skipReason: true,
            completedAt: true,
            updatedAt: true,
          },
        },
      },
    });
    const lastStatus = (status: string | undefined): PanelOpStatus | null => {
      switch (status) {
        case "queued":
          return "queued";
        case "running":
          return "running";
        case "completed":
          return "done";
        case "failed":
          return "failed";
        case "cancelled":
          return "stopped";
        case "skipped":
          return "stopped";
        default:
          return null;
      }
    };
    return routines.map((routine) => {
      const last = routine.executions[0] ?? null;
      const detail =
        last?.status === "failed"
          ? errorText(last.error)
          : last?.status === "skipped"
            ? last.skipReason
            : null;
      const name = maskLine(routine.name, TITLE_LIMIT);
      const status = lastStatus(last?.status);
      return {
        id: routine.id,
        botId,
        name,
        title: name,
        scheduleText: routine.scheduleText,
        nextRunAt: routine.nextRunAt?.toISOString() ?? null,
        paused: routine.pausedAt !== null,
        lastStatus: status,
        lastResult: status,
        lastRunAt: last ? (last.completedAt ?? last.updatedAt).toISOString() : null,
        lastDetail: detail ? maskLine(detail, DETAIL_LIMIT) : null,
      };
    });
  }

  private async goals(botId: string, ownerId: string): Promise<PanelGoalSummary[]> {
    const rows = await this.prisma.outcome.findMany({
      where: {
        ownerId,
        botId,
        kind: { in: ["standard", "tracked"] },
        status: {
          in: [
            "planning",
            "pending_approval",
            "approved",
            "running",
            "review_pending",
            "decision_pending",
            "human_action_pending",
            "paused",
            "failed",
          ],
        },
      },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take: 50,
      select: { id: true, title: true, description: true, status: true, updatedAt: true },
    });
    return rows.map((row) => ({
      id: row.id,
      botId,
      title: maskLine(row.title, TITLE_LIMIT),
      status: row.status,
      detailLine: row.description ? maskLine(row.description, DETAIL_LIMIT) : "",
      updatedAt: row.updatedAt.toISOString(),
    }));
  }
}
