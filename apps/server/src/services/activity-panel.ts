import { ApiError } from "@outcomego/contracts";
import type {
  PanelApprovalAction,
  PanelApprovalDecisionResponse,
  PanelApprovalItem,
  PanelApprovalKind,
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
  PanelTaskDismissResponse,
  PanelTaskStatus,
  PanelTaskSummary,
} from "@outcomego/contracts/activity-panel";
import { GOAL_OUTCOME_KINDS, OPEN_GOAL_STATUSES } from "@outcomego/contracts/outcome-state";
import { resolveTaskPolicy } from "@outcomego/contracts/task-policy";
import {
  deriveRequestDisplayState,
  localDateOf,
  type RequestBlockSource,
  type RequestProgressState,
} from "@outcomego/contracts/task-overview";
import type { Prisma, PrismaClient } from "@outcomego/db";
import { readFeatureSettings, readUserTimeZone, stopRequestProgress } from "@outcomego/messaging";
import {
  assertBotOwnership,
  type BotOwnershipActor,
} from "./bot-ownership-guard";
import { readRequestTitles } from "./request-titles";

export type { BotOwnershipActor };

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
/** A finished run the owner removed from the panel (a stopped run stays listed as stopped). */
const DISMISSED_RUN = {
  requestStoppedAt: { not: null },
  status: { in: ["completed", "failed", "interrupted"] },
} satisfies Prisma.RunWhereInput;
const OVERVIEW_RUN_LIMIT = 1000;
const BOT_RUN_LIMIT = 300;
const OP_LIMIT = 500;
const TITLE_LIMIT = 120;
const DETAIL_LIMIT = 300;
const OUTPUT_LIMIT = 8000;
const COMMAND_LIMIT = 4000;

// ---------------------------------------------------------------------------
// Masking (pure)
// ---------------------------------------------------------------------------

const SENSITIVE_KEY =
  "[A-Za-z0-9_-]*?(?:api[_-]?key|access[_-]?key|private[_-]?key|signing[_-]?key|encryption[_-]?key|master[_-]?key|client[_-]?secret|signing[_-]?secret|webhook[_-]?secret|webhook[_-]?url|session[_-]?secret|bark[_-]?key|authorization|credential|password|passwd|passphrase|secret|token|cookie|session|auth|pwd|pass|topic|dsn)(?:[_-](?:id|value|hash))?";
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

/** Mask `name=value` pairs outside the safe list; used for query and fragment. */
function maskPairs(pairs: string): string {
  return pairs
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      if (eq < 0) return /^[A-Za-z0-9._~+/=-]{20,}$/.test(pair) ? PANEL_MASK : pair;
      const name = pair.slice(0, eq);
      return QUERY_SAFE_PARAMS.has(name.toLowerCase()) ? pair : `${name}=${PANEL_MASK}`;
    })
    .join("&");
}

/**
 * Mask one URL: userinfo password (including an empty user, redis://:pass@),
 * query pairs outside the safe list, and the fragment when it carries pairs
 * or a bare token. Path secrets are left to the path rules below.
 */
function maskUrl(url: string): string {
  let masked = url.replace(
    /^([a-z][a-z0-9+.-]*:\/\/)([^\s/@]*)@/i,
    (whole, scheme: string, userinfo: string) => {
      const colon = userinfo.indexOf(":");
      if (colon >= 0) return `${scheme}${userinfo.slice(0, colon)}:${PANEL_MASK}@`;
      // No password separator: the userinfo itself is the credential for
      // connection strings and token-in-URL forms; a short http user stays.
      const bareScheme = scheme.slice(0, -3).toLowerCase();
      return bareScheme === "http" || bareScheme === "https" ? whole : `${scheme}${PANEL_MASK}@`;
    }
  );
  const hashStart = masked.indexOf("#");
  const fragment = hashStart < 0 ? "" : masked.slice(hashStart + 1);
  if (hashStart >= 0) masked = masked.slice(0, hashStart);
  const queryStart = masked.indexOf("?");
  if (queryStart >= 0)
    masked = masked.slice(0, queryStart + 1) + maskPairs(masked.slice(queryStart + 1));
  if (fragment) {
    const maskedFragment = fragment.includes("=")
      ? maskPairs(fragment)
      : /^[A-Za-z0-9._~+/=-]{16,}$/.test(fragment)
        ? PANEL_MASK
        : fragment;
    masked = `${masked}#${maskedFragment}`;
  }
  return masked;
}

const KV_VALUE = String.raw`(?:\\?"[^"\r\n]*\\?"|\\?'[^'\r\n]*\\?'|[^\s,;'"\]}&]+)`;

const MASK_RULES: ReadonlyArray<
  readonly [RegExp, string | ((match: string, ...groups: string[]) => string)]
> = [
  // PEM private key blocks, whole.
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, PANEL_MASK],
  // Cookie / Set-Cookie headers: the whole value is session material.
  [/\b(set-cookie|cookie)(\s*[:=]\s*)[^\r\n'"]+/gi, `$1$2${PANEL_MASK}`],
  // Authorization headers, whole value (covers Digest parameter lists).
  [/\b(authorization\s*[:=]\s*)[^\r\n'"]+/gi, `$1${PANEL_MASK}`],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/g, `Bearer ${PANEL_MASK}`],
  [/\bBasic\s+[A-Za-z0-9+/=]{8,}/g, `Basic ${PANEL_MASK}`],
  // Digest challenge/response parameters wherever they appear.
  [/\b(response|nonce|cnonce|opaque)(\s*=\s*)("[^"\r\n]*"|[^\s,;'"\]]+)/gi, `$1$2${PANEL_MASK}`],
  // Webhook / hook / topic path segments: everything after the marker is
  // the secret (self-hosted push services included).
  [
    /(\/(?:webhooks?|hooks?|topics?|notify|bark|trigger|callback)\/)[^\s"'<>)\]]+/gi,
    `$1${PANEL_MASK}`,
  ],
  // hooks.<provider> hosts (Slack and friends): the whole path is the secret.
  [/(\bhooks\.[A-Za-z0-9.-]+\/)[^\s"'<>)\]]+/gi, `$1${PANEL_MASK}`],
  // ntfy topics: ntfy.sh/<topic> and any ntfy host path.
  [
    /\b((?:https?:\/\/)?[A-Za-z0-9.-]*ntfy[A-Za-z0-9.-]*(?:\/[A-Za-z0-9._~-]+)?\/)[A-Za-z0-9._~-]+/gi,
    `$1${PANEL_MASK}`,
  ],
  // Telegram bot tokens, in api.telegram.org/bot<id>:<token> paths or bare.
  [/\bbot\d{5,}:[A-Za-z0-9_-]{20,}\b/g, `bot${PANEL_MASK}`],
  [/\b\d{8,}:[A-Za-z0-9_-]{30,}\b/g, PANEL_MASK],
  // ServerChan (Server酱) send keys: SCT… and SCT….send paths.
  [/\bSCT[A-Za-z0-9]{10,}(?:\.send)?\b/g, PANEL_MASK],
  // Connection-string userinfo password outside a URL token (quoted DSNs).
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]*:)[^\s@/]+(@)/gi, `$1${PANEL_MASK}$2`],
  // curl -u / --user user:pass (quoted or bare).
  [/((?:^|\s)(?:-u|--user)(?:\s+|=)['"]?[^\s:'"]+:)[^\s'"]+/g, `$1${PANEL_MASK}`],
  // sshpass -p<pass> / -p <pass>.
  [/(\bsshpass\s+-p\s*)[^\s'"]+/g, `$1${PANEL_MASK}`],
  // mysql-family -p<pass> attached form (bare -p prompts, nothing to mask).
  [/(\b(?:mysql|mysqldump|mariadb|mariadb-dump)\b[^\r\n;|&]*?\s-p)[^\s'"]+/g, `$1${PANEL_MASK}`],
  // redis-cli -a <pass> / --pass <pass>, mongo -p <pass>.
  [/(\bredis-cli\b[^\r\n;|&]*?\s(?:-a|--pass)(?:\s+|=))[^\s'"]+/g, `$1${PANEL_MASK}`],
  [/(\b(?:mongo|mongosh)\b[^\r\n;|&]*?\s(?:-p|--password)(?:\s+|=))[^\s'"]+/g, `$1${PANEL_MASK}`],
  // Well-known token shapes.
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}\b/g, PANEL_MASK],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, PANEL_MASK],
  [/\bxox[bpars]-[A-Za-z0-9-]{10,}\b/g, PANEL_MASK],
  [/\bAKIA[0-9A-Z]{16}\b/g, PANEL_MASK],
  [/\bAIza[A-Za-z0-9_-]{20,}\b/g, PANEL_MASK],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, PANEL_MASK],
  // Key-value pairs: JSON (including backslash-escaped quotes inside a
  // command string), env assignments, headers, CLI flags, form fields.
  // The key must end in a sensitive word so `tokenCount: 5` stays readable.
  [
    new RegExp(
      `(?<![A-Za-z0-9_-])(\\\\?["']?${SENSITIVE_KEY}\\\\?["']?\\s*[:=]\\s*)${KV_VALUE}`,
      "gi"
    ),
    `$1${PANEL_MASK}`,
  ],
  // Bare `key=` / `*_key=` / camelCase `*Key=` pairs.
  [
    new RegExp(
      `(?<![A-Za-z0-9_-])((?:\\\\?["']?(?:[A-Za-z0-9]+[_-])?key\\\\?["']?|[A-Za-z0-9]*Key)\\s*[:=]\\s*)${KV_VALUE}`,
      "g"
    ),
    `$1${PANEL_MASK}`,
  ],
  [new RegExp(`(--${SENSITIVE_KEY}\\s+)${KV_VALUE}`, "gi"), `$1${PANEL_MASK}`],
];

/**
 * Mask credentials in free text. `knownSecrets` are erased exactly first
 * (raw, URL-encoded and base64 forms); the pattern layer then covers
 * Authorization / Cookie headers, sensitive key-values (JSON, env, flags,
 * escaped quotes), URL userinfo/query/fragment, bare query/fragment pairs,
 * webhook/topic paths, ntfy topics, Telegram and ServerChan keys, CLI
 * password forms (curl -u, mysql -p, sshpass -p) and known token shapes.
 * The mask is fixed-length: no prefix, suffix or length leaks.
 */
export function maskSecrets(text: string, knownSecrets: readonly string[] = []): string {
  let masked = text;
  const secrets = [...new Set(knownSecrets)]
    .filter((secret) => secret.length >= 4)
    .sort((a, b) => b.length - a.length);
  for (const secret of secrets) {
    masked = masked.split(secret).join(PANEL_MASK);
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) masked = masked.split(encoded).join(PANEL_MASK);
    if (secret.length >= 8) {
      const base64 = Buffer.from(secret, "utf8").toString("base64");
      if (base64.length >= 12) masked = masked.split(base64).join(PANEL_MASK);
    }
  }
  // URLs first, before key-value rules see their pairs.
  masked = masked.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)\]]+/gi, (url) => maskUrl(url));
  for (const [pattern, replacement] of MASK_RULES) {
    masked = masked.replace(pattern, replacement as never);
  }
  // Bare query / fragment pairs that were not part of a URL token.
  masked = masked.replace(
    /([?#])([A-Za-z0-9_-]+=[^&\s'"#]+(?:&[A-Za-z0-9_-]+=[^&\s'"#]+)*)/g,
    (_whole, mark: string, pairs: string) => `${mark}${maskPairs(pairs)}`
  );
  masked = masked.replace(/#[A-Za-z0-9._~+/=-]{24,}\b/g, `#${PANEL_MASK}`);
  return masked;
}

/** Mask, collapse to one line and cap the length for titles and detail lines. */
export function maskLine(
  text: string,
  limit = DETAIL_LIMIT,
  knownSecrets: readonly string[] = []
): string {
  const oneLine = maskSecrets(text, knownSecrets).replace(/\s+/g, " ").trim();
  return oneLine.length > limit ? `${oneLine.slice(0, limit - 1)}…` : oneLine;
}

/** Mask multi-line text (draft bodies, contract text) and cap its length. */
export function maskBlock(
  text: string,
  limit: number,
  knownSecrets: readonly string[] = []
): string {
  const masked = maskSecrets(text, knownSecrets).trim();
  return masked.length > limit ? `${masked.slice(0, limit - 1)}…` : masked;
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
  /** When the run last changed; lets an abandoned owner wait lapse. */
  updatedAt?: Date;
}

/**
 * One task's panel status. A cancelled run is stopped even when an approval
 * object is still anchored to it (the object stays in the queue for cleanup
 * but the task never reports as waiting); otherwise a pending approval
 * outranks everything, then the request-progress display state (the same
 * derivation the activity list uses), then the run's own status.
 */
export function derivePanelTaskStatus(
  input: TaskStatusInput,
  now: Date,
  policy: { checkOverdueMinutes: number }
): PanelTaskStatus {
  if (input.runStatus === "cancelled") return "stopped";
  if (input.hasPendingApproval) return "waiting_approval";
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
        // A bot blocked on the owner's input long ago and never answered is
        // abandoned, not pending: it stops counting and stops headlining as
        // waiting. A live approval object (handled above) never lapses.
        if (input.updatedAt && now.getTime() - input.updatedAt.getTime() > TASK_WINDOW_DAYS * 86_400_000)
          return "stopped";
        return "waiting_approval";
      case "waiting":
        return "submitted";
      case "in_progress":
      case "verifying":
        return "running";
      case "completed":
        return "done";
      case "no_follow_up":
      case "check_not_fired":
      case "blocked":
        // Not waiting on the owner (that is waiting_approval above, and only
        // that): report the run's real state instead. A run that already
        // ended without completing the request is a failed task; an overdue
        // external check is still submitted, awaiting its review.
        if (input.runStatus === "failed" || input.runStatus === "interrupted") return "failed";
        if (display === "check_not_fired") return "submitted";
        if (input.runStatus === "completed") return "failed";
        break;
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
  failed: 1,
  running: 2,
  queued: 3,
  submitted: 4,
  done: 5,
  stopped: 6,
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
  knownSecrets?: readonly string[];
}

interface HeadlineCounts {
  pending: number;
  waiting: number;
  running: number;
}

/**
 * English source strings; clients translate the headline (the structured
 * counts ride along in `headlineParams`). Task titles/details interpolated
 * here are already masked, and the whole line is masked again on the way out.
 */
const HEADLINE_TEXT: Record<
  PanelHeadlineStatus,
  (input: BotSummaryInput, counts: HeadlineCounts) => string
> = {
  waiting_approval: (_input, counts) =>
    counts.pending > 0
      ? `Waiting for your approval · ${counts.pending} to approve`
      : `Waiting for you · ${counts.waiting} task${counts.waiting === 1 ? "" : "s"} waiting`,
  failed: (input) => {
    const task = input.tasks.find((row) => row.status === "failed");
    return `Failed · ${task?.detailLine || task?.title || "Task failed"}`;
  },
  running: (input, counts) => {
    const task = input.tasks.find((row) => row.status === "running");
    return counts.running > 1
      ? `Running · ${counts.running} tasks`
      : `Running · ${task?.title ?? ""}`.trim();
  },
  queued: () => "Queued",
  submitted: () => "Submitted · waiting for review",
  idle: () => "Idle",
};

/**
 * A bot's headline and counts from its tasks and approval queue, one source so
 * badges and lists cannot disagree. Priority: waiting approval > failed
 * > running/queued > submitted > idle. Only the highest tier is reported.
 * Waiting for approval is the only tier that waits on the owner.
 *
 * Counting: `pendingApprovals` counts approval objects only;
 * `waitingTasks` counts waiting tasks with no object behind them. A task
 * linked to an object by task id or by goal id is counted once, as the
 * object. Approvals anchored to a cancelled (stopped) run neither count nor
 * headline as waiting; they remain in the queue list for cleanup.
 */
export function summarizeBot(input: BotSummaryInput): PanelBotSummary {
  const stoppedTaskIds = new Set(
    input.tasks.filter((task) => task.status === "stopped").map((task) => task.id)
  );
  const liveApprovals = input.approvals.filter(
    (row) => !row.taskId || !stoppedTaskIds.has(row.taskId)
  );
  const pendingApprovals = liveApprovals.length;
  const linkedTaskIds = new Set(liveApprovals.flatMap((row) => (row.taskId ? [row.taskId] : [])));
  const linkedOutcomeIds = new Set(
    liveApprovals
      .filter((row) => row.kind.startsWith("outcome_") || row.kind === "human_action")
      .map((row) => row.id)
  );
  const waitingTasks = new Set(
    input.tasks
      .filter(
        (task) =>
          task.status === "waiting_approval" &&
          !linkedTaskIds.has(task.id) &&
          !(task.outcomeId && linkedOutcomeIds.has(task.outcomeId))
      )
      .map((task) => task.id)
  ).size;
  const failedTasks = input.tasks.filter(
    (task) => task.status === "failed" && new Date(task.updatedAt) >= input.failedCutoff
  );
  const runningCount = input.tasks.filter((task) => task.status === "running").length;

  const tiers: Array<{ status: PanelHeadlineStatus; since: string[] }> = [
    {
      status: "waiting_approval",
      since: [
        ...liveApprovals.map((row) => row.createdAt),
        ...input.tasks
          .filter(
            (task) =>
              task.status === "waiting_approval" &&
              !linkedTaskIds.has(task.id) &&
              !(task.outcomeId && linkedOutcomeIds.has(task.outcomeId))
          )
          .map((task) => task.updatedAt),
      ],
    },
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
    name: maskLine(input.name, TITLE_LIMIT, input.knownSecrets),
    headlineStatus,
    headlineText: maskLine(
      HEADLINE_TEXT[headlineStatus](input, {
        pending: pendingApprovals,
        waiting: waitingTasks,
        running: runningCount,
      }),
      TITLE_LIMIT,
      input.knownSecrets
    ),
    headlineParams: {
      pendingApprovals,
      waitingTasks,
      running: runningCount,
    },
    sinceAt,
    pendingApprovals,
    waitingTasks,
    runningCount,
  };
}

export function summarizeGlobal(bots: readonly PanelBotSummary[]): PanelGlobalSummary {
  const pendingApprovals = bots.reduce((sum, bot) => sum + bot.pendingApprovals, 0);
  const waitingTasks = bots.reduce((sum, bot) => sum + bot.waitingTasks, 0);
  return {
    pendingTotal: pendingApprovals + waitingTasks,
    pendingApprovals,
    waitingTasks,
  };
}
// ---------------------------------------------------------------------------
// Op projection (pure)
// ---------------------------------------------------------------------------

/** English source strings; clients translate op titles. */
const OP_TITLES: Record<string, string> = {
  command: "Run command",
  file_change: "Edit files",
  agent_message: "Send message",
  reasoning: "Thinking",
  compaction: "Compact context",
  error: "Run error",
  approval: "Waiting for approval",
};

/**
 * Tool purpose names: the left column shows what the tool is for, never its
 * internal name (that rides along as `toolName` for the detail area only).
 * Unknown tools fall back to the generic template.
 */
const TOOL_TITLES: Record<string, string> = {
  SendToUser: "Send message",
  SendToAgent: "Message a teammate",
  MessageSubagent: "Message a subagent",
  Task: "Delegate a task",
  CheckSubagent: "Check a subagent",
  StopSubagent: "Stop a subagent",
  WakeParent: "Report to the main task",
  ReportRequestProgress: "Report progress",
  TodoWrite: "Update the task list",
  Shell: "Run command",
  AwaitShell: "Wait for a command",
  Read: "Read a file",
  WebSearch: "Search the web",
  WebFetch: "Fetch a web page",
  Computer: "Use the computer",
  Screenshot: "Take a screenshot",
  browser_navigate: "Open a web page",
  browser_navigate_back: "Go back a page",
  browser_snapshot: "Read the page",
  browser_take_screenshot: "Take a screenshot",
  browser_click: "Click on a page",
  browser_type: "Type on a page",
  browser_fill_form: "Fill a form",
  browser_press_key: "Press a key",
  browser_hover: "Hover on a page",
  browser_drag: "Drag on a page",
  browser_select_option: "Choose an option",
  browser_file_upload: "Upload a file",
  browser_wait_for: "Wait for the page",
  browser_tabs: "Manage browser tabs",
  browser_console_messages: "Read browser logs",
  browser_find: "Find on the page",
  browser_handle_dialog: "Handle a dialog",
  browser_run_code: "Run page code",
  UpdateProfile: "Update profile",
  UpdateAvatar: "Update avatar",
  UpdateMemory: "Update memory",
  RecallMemory: "Recall memory",
  UpdateRoutine: "Update a routine",
  UpdateSkill: "Update a skill",
  CreateAgent: "Create a teammate",
  UpdateAgent: "Update a teammate",
  CreateChannel: "Create a channel",
  UpdateChannel: "Update a channel",
  ListSections: "List sections",
  ChatItems: "Read chat items",
  ReadTranscript: "Read a transcript",
  ReadAgentActivity: "Read agent activity",
  DraftExternalMessage: "Draft a message",
  RequestUserForm: "Ask you to fill a form",
  RemapUserFormTargets: "Update form targets",
  request_box_help: "Ask for computer help",
  GetDynamicTools: "Find tools",
  CallDynamicTool: "Use a connector tool",
  AddMcpServer: "Add an MCP server",
  AuthenticateMcpServer: "Sign in to an MCP server",
  GetMcpServerStatus: "Check MCP status",
  RemoveMcpAccount: "Remove an MCP account",
  RenameMcpAccount: "Rename an MCP account",
  RestartMcpServers: "Restart MCP servers",
  SetMcpInstructions: "Set MCP instructions",
  InstallPlugin: "Install a plugin",
  UninstallPlugin: "Uninstall a plugin",
  GetPlugin: "View a plugin",
  SearchPlugins: "Search plugins",
  SearchEnterpriseTemplates: "Search enterprise templates",
  GetEnterpriseTemplate: "View an enterprise template",
  InstallEnterpriseTemplate: "Install an enterprise template",
  InstallEnterpriseSkill: "Install an enterprise skill",
  InvokeEnterpriseTemplate: "Use an enterprise template",
  ListCredentials: "List credentials",
  GetCredentialProviderStatus: "Check credential status",
  RequestCookieOriginApproval: "Request credential approval",
  CopyToBox: "Copy a file to the computer",
  CopyFromBox: "Copy a file from the computer",
  UploadFile: "Upload a file",
  DownloadFile: "Download a file",
  ListMachines: "List computers",
  FindContacts: "Find contacts",
  FindIMessageChats: "Find message chats",
  SearchIMessages: "Search messages",
  SendIMessage: "Send an iMessage",
  IMessageActivity: "Check message activity",
  FetchIMessageAttachment: "Fetch a message attachment",
  CheckIMessagePermissions: "Check message permissions",
  ReactToMessage: "React to a message",
  CreateBotShareJson: "Share a bot",
  DisconnectChannel: "Disconnect a channel",
  UpdateComputerNetworkPolicy: "Update network policy",
  promptFingerprint: "Prepare context",
};

/** Left-column action name: a server template, never free text or command text. */
export function panelOpTitle(kind: string, toolName?: string | null): string {
  if (kind === "tool") {
    return (toolName && TOOL_TITLES[toolName]) || "Call tool";
  }
  return OP_TITLES[kind] ?? "Run step";
}

/** A tool name safe to show in the detail area, or null. */
export function panelToolName(toolName?: string | null): string | null {
  return toolName && /^[A-Za-z0-9_.-]{1,64}$/.test(toolName) ? toolName : null;
}

/**
 * Collapse consecutive thinking steps into one row carrying the count and
 * the full time span, so a long think never floods the step list.
 */
export function mergeConsecutiveReasoning(ops: readonly PanelOp[]): PanelOp[] {
  const merged: PanelOp[] = [];
  for (const op of ops) {
    const previous = merged.at(-1);
    if (op.kind === "reasoning" && previous?.kind === "reasoning") {
      previous.repeatCount = (previous.repeatCount ?? 1) + (op.repeatCount ?? 1);
      previous.endedAt = op.endedAt ?? op.startedAt;
      if (op.status === "running") previous.status = "running";
      else if (op.status === "failed" && previous.status !== "running") previous.status = "failed";
      else if (previous.status !== "running" && previous.status !== "failed")
        previous.status = op.status;
      if (!previous.detail && op.detail) previous.detail = op.detail;
      continue;
    }
    merged.push({ ...op });
  }
  return merged;
}

export function panelOpStatus(runItemStatus: string): PanelOpStatus {
  switch (runItemStatus) {
    case "running":
      return "running";
    case "completed":
      return "done";
    case "failed":
    // Legacy stored input only; the panel never reports this state itself.
    case "stuck":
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
export function projectRunItem(row: RunItemRow, knownSecrets: readonly string[] = []): PanelOp {
  const content = record(row.content);
  const result = record(content.result);
  const details = record(result.details);
  const toolName = text(content.tool) ?? (row.kind === "tool" ? row.title : null);
  const op: PanelOp = {
    id: row.id,
    kind: row.kind,
    title: panelOpTitle(row.kind, toolName),
    ...(row.kind === "tool" && panelToolName(toolName)
      ? { toolName: panelToolName(toolName)! }
      : {}),
    status: panelOpStatus(row.status),
    startedAt: (row.startedAt ?? row.createdAt).toISOString(),
    ...(row.completedAt ? { endedAt: row.completedAt.toISOString() } : {}),
  };
  const command = text(content.command);
  if (command) {
    const masked = maskSecrets(command, knownSecrets);
    op.command = masked.length > COMMAND_LIMIT ? masked.slice(0, COMMAND_LIMIT) : masked;
    if (masked.length > COMMAND_LIMIT) op.commandTruncated = true;
  }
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
    const masked = maskSecrets(output, knownSecrets);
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
  if (detail) op.detail = maskLine(detail, OUTPUT_LIMIT, knownSecrets);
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

/** English source strings; clients translate origin/status templates. */
const ORIGIN_TITLES: Record<string, string> = {
  user: "Chat task",
  agent: "Background task",
  group: "Group task",
  routine: "Scheduled run",
  event: "Event task",
  connector: "Connector task",
  background_revival: "Resumed task",
  handoff_resume: "Resumed task",
  broadcast: "Broadcast task",
  outcome: "Goal task",
  outcome_thread: "Goal discussion",
};

const STATUS_DETAIL: Record<PanelTaskStatus, string> = {
  queued: "Queued",
  running: "Running",
  waiting_approval: "Waiting for your approval",
  failed: "Failed",
  submitted: "Submitted · waiting for review",
  done: "Done",
  stopped: "Stopped",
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

export interface PanelRejectionWake {
  botId: string;
  channelId: string;
  sourceRunId: string | null;
  approvalId: string;
  kind: PanelApprovalKind;
}

/**
 * The existing decision mechanisms the panel reuses, injected so the panel
 * never grows a parallel approval state: credential and network approvals are
 * decided through their chat card, a goal waiting on approval goes through
 * the same contract-approval call as the goal page, and an external draft
 * goes through the same mutate call as its review card.
 *
 * Rejecting needs its own wake: answering a card wakes the bot, but
 * dismissing one (and settling a discarded draft) deliberately does not, so
 * a panel rejection enqueues the wake itself through `wakeAfterRejection`.
 * The wake is keyed by approval id, so repeating a landed rejection is safe.
 */
export interface PanelApprovalPorts {
  respondToWidget: (
    messageId: string,
    input: { value: string; clientId: string }
  ) => Promise<{ accepted: boolean }>;
  dismissWidget: (messageId: string, input: { clientId: string }) => Promise<{ accepted: boolean }>;
  approveOutcome: (
    outcomeId: string,
    revisionNumber: number,
    input: { expectedRevision: number; confirmationText: string; clientRequestId: string },
    actor: `user:${string}` | "owner:local"
  ) => Promise<unknown>;
  /** Send (`send`) or discard (`cancel`) an external draft card. */
  mutateExternalDraft?: (
    messageId: string,
    input: { action: "send" | "cancel" }
  ) => Promise<unknown>;
  /** Send (`send`) or discard (`cancel`) an iMessage send approval card. */
  mutateIMessageSend?: (
    messageId: string,
    input: { action: "send" | "cancel" }
  ) => Promise<unknown>;
  /** Enqueue a bot wake after a rejection landed; idempotent per approval. */
  wakeAfterRejection?: (input: PanelRejectionWake) => Promise<void>;
}

const SENSITIVE_LEAF_KEY =
  /(api[_-]?key|access[_-]?key|private[_-]?key|secret|token|password|passwd|passphrase|credential|authorization|cookie|webhook|bark|session|auth|pwd|pass|key)/i;

/** String leaves of a JSON value whose key looks sensitive (or all, in credentials). */
function collectSecretLeaves(value: unknown, all: boolean, out: string[], depth = 0): void {
  if (depth > 6 || out.length > 1000) return;
  if (Array.isArray(value)) {
    for (const item of value) collectSecretLeaves(item, all, out, depth + 1);
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, leaf] of Object.entries(value as Record<string, unknown>)) {
    if (typeof leaf === "string") {
      if (leaf.length >= 6 && (all || SENSITIVE_LEAF_KEY.test(key))) out.push(leaf);
    } else {
      collectSecretLeaves(leaf, all || SENSITIVE_LEAF_KEY.test(key), out, depth + 1);
    }
  }
}

/** One-line summary of proposed network rules: mode is reported separately. */
export function summarizeNetworkRules(
  rules: unknown,
  knownSecrets: readonly string[] = []
): string {
  if (!Array.isArray(rules) || rules.length === 0) return "No rules";
  const parts = rules.slice(0, 8).map((rule) => {
    const row = record(rule);
    const address = text(row.address) ?? "?";
    const port =
      typeof row.port === "string" || typeof row.port === "number" ? String(row.port) : "?";
    const label = text(row.label);
    return label ? `${address}:${port} (${label})` : `${address}:${port}`;
  });
  const more = rules.length > parts.length ? `, +${rules.length - parts.length} more` : "";
  return maskLine(
    `${rules.length} rule${rules.length === 1 ? "" : "s"}: ${parts.join(", ")}${more}`,
    DETAIL_LIMIT,
    knownSecrets
  );
}

/** Masked, truncated goal-contract text for the confirmation layer. */
export function summarizeContract(
  revision: {
    goal?: unknown;
    boundaries?: unknown;
    changeSummary?: string | null;
  } | null,
  fallback: string,
  knownSecrets: readonly string[] = []
): string {
  const lines: string[] = [];
  const goal = revision?.goal;
  if (Array.isArray(goal))
    lines.push(...goal.filter((row): row is string => typeof row === "string"));
  else if (typeof goal === "string") lines.push(goal);
  const boundaries = record(revision?.boundaries);
  for (const [label, key] of [
    ["In scope", "included"],
    ["Out of scope", "excluded"],
  ] as const) {
    const rows = boundaries[key];
    if (Array.isArray(rows) && rows.length)
      lines.push(
        `${label}: ${rows.filter((row): row is string => typeof row === "string").join("; ")}`
      );
  }
  if (revision?.changeSummary) lines.push(revision.changeSummary);
  return maskBlock(lines.join("\n") || fallback, 600, knownSecrets);
}

export class ActivityPanelService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly ports?: PanelApprovalPorts
  ) {}

  private historyStartCache: Date | null = null;

  /**
   * When the panel first ran on this server. Runs created before it are never
   * listed (live work and live approvals excepted), so an upgrade starts a
   * clean log instead of surfacing every old task. Stamped once, on first use
   * after the upgrade, and never moved afterwards.
   */
  private async historyStart(now: Date): Promise<Date> {
    if (this.historyStartCache) return this.historyStartCache;
    const read = async () =>
      (
        await this.prisma.featureSettings.findUnique({
          where: { id: "global" },
          select: { activityPanelSince: true },
        })
      )?.activityPanelSince ?? null;
    let since = await read();
    if (!since) {
      // The settings row may exist without the stamp, or not exist at all.
      await this.prisma.featureSettings.updateMany({
        where: { id: "global", activityPanelSince: null },
        data: { activityPanelSince: now },
      });
      since = await read();
    }
    if (!since) {
      await this.prisma.featureSettings
        .create({ data: { id: "global", activityPanelSince: now } })
        .catch(() => undefined);
      since = (await read()) ?? now;
    }
    this.historyStartCache = since;
    return since;
  }

  /**
   * Ownership gate for every panel read and decision. Personal bots pass
   * through the shared guard unchanged; an enterprise bot is visible and
   * decidable only by its sole owner (epoch and lifecycle included), exactly
   * like the bot routes. A missing actor fails closed for enterprise bots.
   */
  private async assertOwned(
    botId: string | null | undefined,
    actor: BotOwnershipActor | undefined,
    operation: string
  ): Promise<void> {
    if (!botId) return;
    await assertBotOwnership(this.prisma, botId, actor ?? {}, { operation });
  }

  /**
   * Decide one queued approval object. Approve/reject land on the real record
   * through its existing mechanism; repeating the landed decision returns the
   * terminal state without deciding again, and deciding against it is a 409.
   * Objects with no safe generic decision (a goal decision with options to
   * choose between, a human action to perform, a contract to reject, a
   * firewall policy still to verify verbatim) return an explicit 409 rather
   * than a fabricated success. Undo has no existing mechanism to reuse — a
   * dismissed card cannot be un-dismissed — so it is a 501, never a fake
   * restore. Unknown ids and another owner's goal are both 404. The bot
   * behind the approval is ownership-checked before anything is decided:
   * a non-owner of an enterprise bot gets the guard's 403 and the record
   * is left untouched.
   */
  async decideApproval(
    approvalId: string,
    action: PanelApprovalAction,
    ownerId = "local",
    now = new Date(),
    actor?: BotOwnershipActor
  ): Promise<PanelApprovalDecisionResponse> {
    const [credential, network, outcome, draftCard] = await Promise.all([
      this.prisma.bitwardenReadApproval.findUnique({
        where: { id: approvalId },
        select: {
          id: true,
          botId: true,
          channelId: true,
          sourceRunId: true,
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
        select: {
          id: true,
          botId: true,
          channelId: true,
          sourceRunId: true,
          status: true,
          widgetMessageId: true,
          expiresAt: true,
          consumedAt: true,
        },
      }),
      this.prisma.outcome.findUnique({
        where: { id: approvalId },
        select: {
          id: true,
          ownerId: true,
          botId: true,
          kind: true,
          status: true,
          currentRevision: { select: { revision: true, status: true } },
        },
      }),
      this.prisma.channelMessage.findUnique({
        where: { id: approvalId },
        select: {
          id: true,
          channelId: true,
          sender: true,
          senderBotId: true,
          sourceRunId: true,
          metadata: true,
          channel: { select: { archivedAt: true } },
        },
      }),
    ]);
    // Lease/search rows share the credential table but are not approvals.
    if (credential && !credential.title.startsWith("__")) {
      await this.assertOwned(credential.botId, actor, "activity_panel_approval");
      return this.decideCredential(credential, action, now);
    }
    if (network) {
      await this.assertOwned(network.botId, actor, "activity_panel_approval");
      return this.decideNetwork(network, action, now);
    }
    if (outcome && outcome.ownerId === ownerId) {
      await this.assertOwned(outcome.botId, actor, "activity_panel_approval");
      return this.decideOutcome(outcome, action, ownerId);
    }
    if (draftCard?.senderBotId && !draftCard.channel.archivedAt) {
      const cardType = text(record(draftCard.metadata).type);
      if (cardType === "external-draft") {
        await this.assertOwned(draftCard.senderBotId, actor, "activity_panel_approval");
        return this.decideExternalDraft(draftCard, action);
      }
      if (cardType === "imessage-send") {
        await this.assertOwned(draftCard.senderBotId, actor, "activity_panel_approval");
        return this.decideIMessageSend(draftCard, action);
      }
      if (
        (!draftCard.sender || draftCard.sender === "agent") &&
        (cardType === "widget" ||
          cardType === "secret-request" ||
          cardType === "user-form" ||
          cardType === "computer-handoff")
      ) {
        if (cardType === "widget") {
          const [boundCredential, boundNetwork] = await Promise.all([
            this.prisma.bitwardenReadApproval
              .findUnique({ where: { widgetMessageId: draftCard.id }, select: { id: true } })
              .catch(() => null),
            this.prisma.computerNetworkPolicyApproval
              .findUnique({ where: { widgetMessageId: draftCard.id }, select: { id: true } })
              .catch(() => null),
          ]);
          if (boundCredential || boundNetwork)
            throw new ApiError(404, "approval_not_found", "No approval has this ID");
        }
        await this.assertOwned(draftCard.senderBotId, actor, "activity_panel_approval");
        return this.decideInteractiveCard(draftCard, cardType, action);
      }
    }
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
      throw new ApiError(
        503,
        "approval_decision_unavailable",
        "Approval decisions are not configured"
      );
    return this.ports;
  }

  /**
   * A rejection must wake the bot: dismissing a card and discarding a draft
   * deliberately do not, and a card-less denial has no card at all. Checked
   * before the decision lands so a missing wake path never strands the bot
   * behind a denial it never hears about.
   */
  private requireRejectionWake(): NonNullable<PanelApprovalPorts["wakeAfterRejection"]> {
    const wake = this.requirePorts().wakeAfterRejection;
    if (!wake)
      throw new ApiError(
        503,
        "approval_decision_unavailable",
        "Approval decisions are not configured"
      );
    return wake;
  }

  private async wakeRejected(input: PanelRejectionWake): Promise<void> {
    await this.requireRejectionWake()(input);
  }

  private async decideCredential(
    row: {
      id: string;
      botId: string;
      channelId: string;
      sourceRunId: string;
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
    const kind = "credential_read" as const;
    if (action === "undo") this.undoUnsupported();
    if (row.status === "approved") {
      if (action === "approve" && row.expiresAt > now)
        return this.decision(row.id, kind, action, "approved", false, true);
      this.alreadyDecided(row.expiresAt > now ? "approved" : "expired");
    }
    if (row.status === "denied") {
      if (action === "reject") {
        // Idempotent repeat: the wake is keyed by approval id, so re-asking
        // guarantees the bot heard about a denial that landed card-less or
        // through a dismissed card.
        await this.wakeRejected({
          botId: row.botId,
          channelId: row.channelId,
          sourceRunId: row.sourceRunId,
          approvalId: row.id,
          kind,
        });
        return this.decision(row.id, kind, action, "denied", false, true);
      }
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
      this.requireRejectionWake();
      if (row.widgetMessageId)
        await this.requirePorts().dismissWidget(row.widgetMessageId, {
          clientId: `panel:${row.id}:reject`,
        });
      else
        await this.prisma.bitwardenReadApproval.updateMany({
          where: { id: row.id, status: "pending" },
          data: { status: "denied" },
        });
      const settled = await this.settledCredential(row.id, action);
      await this.wakeRejected({
        botId: row.botId,
        channelId: row.channelId,
        sourceRunId: row.sourceRunId,
        approvalId: row.id,
        kind,
      });
      return settled;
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
      botId: string;
      channelId: string;
      sourceRunId: string;
      status: string;
      widgetMessageId: string | null;
      expiresAt: Date;
      consumedAt: Date | null;
    },
    action: PanelApprovalAction,
    now: Date
  ): Promise<PanelApprovalDecisionResponse> {
    const kind = "network_policy" as const;
    if (action === "undo") this.undoUnsupported();
    if (row.status === "approved") {
      if (action === "approve") return this.decision(row.id, kind, action, "approved", false, true);
      this.alreadyDecided("approved");
    }
    if (row.status === "denied") {
      if (action === "reject") {
        await this.wakeRejected({
          botId: row.botId,
          channelId: row.channelId,
          sourceRunId: row.sourceRunId,
          approvalId: row.id,
          kind,
        });
        return this.decision(row.id, kind, action, "denied", false, true);
      }
      this.alreadyDecided("denied");
    }
    const live = ["verification_pending", "approval_pending"].includes(row.status);
    if (!live || row.expiresAt <= now) {
      if (live)
        await this.prisma.computerNetworkPolicyApproval.updateMany({
          where: { id: row.id, status: row.status as "verification_pending" | "approval_pending" },
          data: { status: "expired" },
        });
      throw new ApiError(409, "approval_expired", "This firewall approval has expired");
    }
    if (action === "reject") {
      this.requireRejectionWake();
      if (row.widgetMessageId)
        await this.requirePorts().dismissWidget(row.widgetMessageId, {
          clientId: `panel:${row.id}:reject`,
        });
      else
        await this.prisma.computerNetworkPolicyApproval.updateMany({
          where: { id: row.id, status: row.status as "verification_pending" | "approval_pending" },
          data: { status: "denied" },
        });
      const settled = await this.settledNetwork(row.id, action);
      await this.wakeRejected({
        botId: row.botId,
        channelId: row.channelId,
        sourceRunId: row.sourceRunId,
        approvalId: row.id,
        kind,
      });
      return settled;
    }
    // The verification step exists so the owner checks the exact rules on the
    // card; the panel now shows mode and a rules summary, but verification is
    // still the verbatim check on the card, so it must not verify blind.
    // Once verified, the final approval can be given from the panel.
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

  /**
   * An external draft card, decided through the same mutate call as the
   * review card: approve sends, reject discards and wakes the bot (discard
   * alone does not). A send that fails before leaving reopens the card, and
   * that is reported as still pending, never as sent.
   */
  private async decideExternalDraft(
    row: {
      id: string;
      channelId: string;
      senderBotId: string | null;
      sourceRunId: string | null;
      metadata: unknown;
    },
    action: PanelApprovalAction
  ): Promise<PanelApprovalDecisionResponse> {
    const kind = "external_draft" as const;
    if (action === "undo") this.undoUnsupported();
    const metadata = record(row.metadata);
    const draft = record(metadata.draft);
    const state = typeof metadata.cardState === "string" ? metadata.cardState : "pending";
    const wake = () =>
      this.wakeRejected({
        botId: row.senderBotId!,
        channelId: row.channelId,
        sourceRunId: row.sourceRunId ?? (typeof draft.runId === "string" ? draft.runId : null),
        approvalId: row.id,
        kind,
      });
    if (state === "sent") {
      if (action === "approve") return this.decision(row.id, kind, action, "sent", false, true);
      this.alreadyDecided("sent");
    }
    if (state === "dismissed") {
      if (action === "reject") {
        await wake();
        return this.decision(row.id, kind, action, "dismissed", false, true);
      }
      this.alreadyDecided("dismissed");
    }
    if (state === "sending") {
      if (action === "approve") return this.decision(row.id, kind, action, "sending", true, true);
      throw new ApiError(409, "approval_not_settled", "This draft is already being sent");
    }
    if (state !== "pending") this.alreadyDecided(state);
    const mutate = this.requirePorts().mutateExternalDraft;
    if (!mutate)
      throw new ApiError(
        503,
        "approval_decision_unavailable",
        "Approval decisions are not configured"
      );
    if (action === "reject") this.requireRejectionWake();
    await mutate(row.id, { action: action === "approve" ? "send" : "cancel" });
    const after = await this.prisma.channelMessage.findUnique({
      where: { id: row.id },
      select: { metadata: true },
    });
    const afterState =
      typeof record(after?.metadata).cardState === "string"
        ? (record(after?.metadata).cardState as string)
        : "pending";
    if (action === "reject") {
      if (afterState !== "dismissed")
        throw new ApiError(409, "approval_not_settled", "The draft did not settle; try again");
      await wake();
      return this.decision(row.id, kind, action, "dismissed", false);
    }
    return this.decision(
      row.id,
      kind,
      action,
      afterState,
      afterState === "pending" || afterState === "sending"
    );
  }

  /**
   * An iMessage / SMS approval card, decided through the same mutate call as
   * the chat card: approve sends, reject discards and wakes the bot.
   */
  private async decideIMessageSend(
    row: {
      id: string;
      channelId: string;
      senderBotId: string | null;
      sourceRunId: string | null;
      metadata: unknown;
    },
    action: PanelApprovalAction
  ): Promise<PanelApprovalDecisionResponse> {
    const kind = "imessage_send" as const;
    if (action === "undo") this.undoUnsupported();
    const metadata = record(row.metadata);
    const imessage = record(metadata.imessage);
    const state = typeof metadata.cardState === "string" ? metadata.cardState : "pending";
    const wake = () =>
      this.wakeRejected({
        botId: row.senderBotId!,
        channelId: row.channelId,
        sourceRunId: row.sourceRunId ?? (typeof imessage.runId === "string" ? imessage.runId : null),
        approvalId: row.id,
        kind,
      });
    if (state === "sent") {
      if (action === "approve") return this.decision(row.id, kind, action, "sent", false, true);
      this.alreadyDecided("sent");
    }
    if (state === "dismissed") {
      if (action === "reject") {
        await wake();
        return this.decision(row.id, kind, action, "dismissed", false, true);
      }
      this.alreadyDecided("dismissed");
    }
    if (state === "sending") {
      if (action === "approve") return this.decision(row.id, kind, action, "sending", true, true);
      throw new ApiError(409, "approval_not_settled", "This text message is already being sent");
    }
    if (state !== "pending") this.alreadyDecided(state);
    const mutate = this.requirePorts().mutateIMessageSend;
    if (!mutate)
      throw new ApiError(
        503,
        "approval_decision_unavailable",
        "Approval decisions are not configured"
      );
    if (action === "reject") this.requireRejectionWake();
    await mutate(row.id, { action: action === "approve" ? "send" : "cancel" });
    const after = await this.prisma.channelMessage.findUnique({
      where: { id: row.id },
      select: { metadata: true },
    });
    const afterState =
      typeof record(after?.metadata).cardState === "string"
        ? (record(after?.metadata).cardState as string)
        : "pending";
    if (action === "reject") {
      if (afterState !== "dismissed")
        throw new ApiError(
          409,
          "approval_not_settled",
          "The text message did not settle; try again"
        );
      await wake();
      return this.decision(row.id, kind, action, "dismissed", false);
    }
    return this.decision(
      row.id,
      kind,
      action,
      afterState,
      afterState === "pending" || afterState === "sending"
    );
  }

  /**
   * An interactive chat card (choice widget, secret request, user form, or
   * computer handoff). Answering requires the card itself in chat, so approve
   * returns an explicit 409; a choice widget can still be dismissed (rejected)
   * cleanly from the panel and wakes the bot.
   */
  private async decideInteractiveCard(
    row: {
      id: string;
      channelId: string;
      senderBotId: string | null;
      sourceRunId: string | null;
      metadata: unknown;
    },
    cardType: "widget" | "secret-request" | "user-form" | "computer-handoff",
    action: PanelApprovalAction
  ): Promise<PanelApprovalDecisionResponse> {
    if (action === "undo") this.undoUnsupported();
    const metadata = record(row.metadata);
    if (cardType === "widget") {
      const kind = "user_question" as const;
      const wake = () =>
        this.wakeRejected({
          botId: row.senderBotId!,
          channelId: row.channelId,
          sourceRunId: row.sourceRunId,
          approvalId: row.id,
          kind,
        });
      if (typeof metadata.respondedValue === "string") this.alreadyDecided("answered");
      if (metadata.widgetDismissed === true) {
        if (action === "reject") {
          await wake();
          return this.decision(row.id, kind, action, "dismissed", false, true);
        }
        this.alreadyDecided("dismissed");
      }
      if (action === "approve") {
        throw new ApiError(
          409,
          "approval_needs_chat_choice",
          "Choose an option on the card in chat"
        );
      }
      this.requireRejectionWake();
      await this.requirePorts().dismissWidget(row.id, {
        clientId: `panel:${row.id}:reject`,
      });
      const after = await this.prisma.channelMessage.findUnique({
        where: { id: row.id },
        select: { metadata: true },
      });
      const afterMeta = record(after?.metadata);
      if (typeof afterMeta.respondedValue === "string") this.alreadyDecided("answered");
      if (afterMeta.widgetDismissed !== true)
        throw new ApiError(409, "approval_not_settled", "The question card did not settle; try again");
      await wake();
      return this.decision(row.id, kind, action, "dismissed", false);
    }
    if (cardType === "secret-request") {
      if (metadata.secretProvided === true) this.alreadyDecided("provided");
      throw new ApiError(
        409,
        "approval_needs_chat_action",
        "Provide this secret on the card in chat"
      );
    }
    if (cardType === "user-form") {
      const cardState = typeof metadata.cardState === "string" ? metadata.cardState : "pending";
      if (cardState === "submitted" || cardState === "dismissed") this.alreadyDecided(cardState);
      if (cardState === "escalated") {
        const handoffState =
          typeof metadata.computerHandoffState === "string"
            ? metadata.computerHandoffState
            : "requested";
        if (["completed", "skipped", "dismissed"].includes(handoffState))
          this.alreadyDecided(handoffState);
        throw new ApiError(
          409,
          "approval_needs_chat_action",
          "Take over or skip this computer request on the card in chat"
        );
      }
      throw new ApiError(
        409,
        "approval_needs_chat_action",
        "Fill out or dismiss this form on the card in chat"
      );
    }
    const handoffState =
      typeof metadata.computerHandoffState === "string"
        ? metadata.computerHandoffState
        : "requested";
    if (["completed", "skipped", "dismissed"].includes(handoffState))
      this.alreadyDecided(handoffState);
    throw new ApiError(
      409,
      "approval_needs_chat_action",
      "Take over or skip this computer request on the card in chat"
    );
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
        : row.status === "review_pending"
          ? "outcome_review"
          : row.status === "human_action_pending"
            ? "human_action"
            : "outcome_approval";
    if (action === "undo") this.undoUnsupported();
    // A decision offers options to choose between, a review inspects deliverables,
    // and a human action is work to perform and report; none collapses to approve/reject safely.
    if (row.status === "decision_pending")
      throw new ApiError(
        409,
        "approval_needs_choice",
        "This goal is waiting on a choice between options; decide it on the goal page"
      );
    if (row.status === "review_pending")
      throw new ApiError(
        409,
        "approval_needs_review",
        "This goal is waiting for your review; inspect and accept it on the goal page"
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

  /**
   * Registered secret values the pattern layer cannot know about: process
   * secrets (personal / per-bot / plugin setup, including protected
   * Bitwarden fields) and plugin connection credentials plus sensitive
   * configuration leaves (webhook URLs, bark keys and the like). Loaded per
   * request and erased exactly by maskSecrets; values never leave the
   * server. Gap: secrets that were never registered anywhere (a token the
   * bot invented inline, a vault item's password) have no registry to read,
   * so only the pattern layer covers those.
   */
  private async knownSecrets(): Promise<string[]> {
    const [processSecrets, connections] = await Promise.all([
      this.prisma.processSecret
        .findMany({ select: { value: true }, take: 1000 })
        .catch(() => [] as Array<{ value: string }>),
      this.prisma.pluginConnection
        .findMany({ select: { credentials: true, configuration: true }, take: 500 })
        .catch(() => [] as Array<{ credentials: unknown; configuration: unknown }>),
    ]);
    const values: string[] = [];
    for (const row of processSecrets) {
      values.push(row.value);
      // Multi-line values (PEM blocks): each line is also erased on its own.
      for (const line of row.value.split(/\r?\n/))
        if (line.trim().length >= 8) values.push(line.trim());
    }
    for (const row of connections) {
      collectSecretLeaves(row.credentials, true, values);
      collectSecretLeaves(row.configuration, false, values);
    }
    return [...new Set(values.filter((value) => value.length >= 4))].slice(0, 1000);
  }

  /**
   * Global totals plus every active bot's headline, from one read. Enterprise
   * bots the actor does not solely own are left out entirely — neither their
   * headline nor their counts may leak into another employee's overview.
   */
  async overview(
    ownerId = "local",
    now = new Date(),
    actor?: BotOwnershipActor
  ): Promise<PanelOverviewResponse> {
    const bots = (await this.bots()).filter((bot) => this.visibleTo(bot, actor));
    const botIds = bots.map((bot) => bot.id);
    const [secrets, policy] = await Promise.all([this.knownSecrets(), this.policy()]);
    const approvals = await this.approvals(botIds, ownerId, now, secrets);
    const tasks = await this.tasks(botIds, OVERVIEW_RUN_LIMIT, now, approvals, secrets);
    const failedCutoff = new Date(now.getTime() - policy.recentHours * 3_600_000);
    const summaries = bots.map((bot) =>
      summarizeBot({
        botId: bot.id,
        name: bot.name,
        tasks: tasks.rows.filter((task) => task.botId === bot.id),
        approvals: approvals.filter((row) => row.botId === bot.id),
        failedCutoff,
        fallbackSince: bot.updatedAt,
        knownSecrets: secrets,
      })
    );
    return {
      global: summarizeGlobal(summaries),
      bots: summaries,
      generatedAt: now.toISOString(),
      truncated: tasks.truncated,
    };
  }

  /**
   * Pending non-outcome approvals and interactive chat cards visible to the
   * caller across all active bots. Used by `/api/needs-me` so the Outcome
   * dashboard's "Needs your action" queue surfaces chat cards and send/access
   * approvals from the same masked projection without duplicating Outcome rows.
   */
  async pendingChatApprovals(
    ownerId = "local",
    now = new Date(),
    actor?: BotOwnershipActor
  ): Promise<PanelApprovalItem[]> {
    const bots = (await this.bots()).filter((bot) => this.visibleTo(bot, actor));
    const botIds = bots.map((bot) => bot.id);
    if (!botIds.length) return [];
    const secrets = await this.knownSecrets();
    const all = await this.approvals(botIds, ownerId, now, secrets);
    const nonOutcome = all.filter(
      (row) => !row.kind.startsWith("outcome_") && row.kind !== "human_action"
    );
    const runIds = [...new Set(nonOutcome.flatMap((row) => (row.taskId ? [row.taskId] : [])))];
    if (!runIds.length) return nonOutcome;
    const cancelled = await this.prisma.run
      .findMany({
        where: { id: { in: runIds }, status: "cancelled" },
        select: { id: true },
      })
      .catch(() => [] as Array<{ id: string }>);
    const cancelledIds = new Set(cancelled.map((row) => row.id));
    return nonOutcome.filter((row) => !row.taskId || !cancelledIds.has(row.taskId));
  }

  /**
   * One bot: headline, scheduled routines, today/earlier tasks, approval
   * queue, goals. A non-owner of an enterprise bot gets the guard's 403;
   * an unknown or inactive bot stays a plain null (route 404).
   */
  async botPanel(
    botId: string,
    ownerId = "local",
    now = new Date(),
    actor?: BotOwnershipActor
  ): Promise<PanelBotResponse | null> {
    const bot = await this.prisma.bot.findFirst({
      where: { id: botId, status: "active", subagentIdentity: { is: null } },
      select: { id: true, name: true, updatedAt: true },
    });
    if (!bot) return null;
    await this.assertOwned(botId, actor, "activity_panel_bot");
    const secrets = await this.knownSecrets();
    const [approvals, scheduled, goals, policy, timeZone] = await Promise.all([
      this.approvals([botId], ownerId, now, secrets),
      this.scheduled(botId, secrets),
      this.goals(botId, ownerId, secrets),
      this.policy(),
      readUserTimeZone(this.prisma).catch(() => "UTC"),
    ]);
    const tasks = await this.tasks([botId], BOT_RUN_LIMIT, now, approvals, secrets);
    const summary = summarizeBot({
      botId: bot.id,
      name: bot.name,
      tasks: tasks.rows,
      approvals,
      failedCutoff: new Date(now.getTime() - policy.recentHours * 3_600_000),
      fallbackSince: bot.updatedAt,
      knownSecrets: secrets,
    });
    const grouped = groupPanelTasks(tasks.rows, now, timeZone);
    return {
      summary,
      scheduled,
      today: grouped.today,
      earlier: grouped.earlier,
      approvals,
      goals,
      failedSince: new Date(now.getTime() - policy.recentHours * 3_600_000).toISOString(),
      generatedAt: now.toISOString(),
      truncated: tasks.truncated,
    };
  }

  /**
   * Owner action: remove a finished task from the panel. A task that is
   * still queued or running is not dismissable (stop it instead). The record
   * is marked request-stopped, the same flag "stop and remove a tracked
   * request" sets, and finished runs carrying it are no longer listed.
   * Idempotent; the bot is ownership-checked first.
   */
  async dismissTask(
    taskId: string,
    actor?: BotOwnershipActor,
    now = new Date()
  ): Promise<PanelTaskDismissResponse> {
    const row = await this.prisma.run.findUnique({
      where: { id: taskId },
      select: { id: true, botId: true, status: true, requestStoppedAt: true, requestProgress: true },
    });
    if (!row) throw new ApiError(404, "task_not_found", "No task has this ID");
    await this.assertOwned(row.botId, actor, "activity_panel_task_dismiss");
    if (row.status === "queued" || row.status === "running")
      throw new ApiError(409, "task_still_running", "This task is still running; stop it instead");
    if (row.requestStoppedAt) return { id: row.id, dismissed: true };
    await this.prisma.$transaction(async (tx) => {
      // Parked workers of a blocked request are closed by the shared stop.
      if (row.requestProgress) await stopRequestProgress(tx, row.botId, row.id);
      await tx.run.updateMany({
        where: { id: row.id, requestStoppedAt: null },
        data: { requestStoppedAt: now, requestNextCheckAt: null },
      });
    });
    return { id: row.id, dismissed: true };
  }

  /**
   * One task with its masked ops; pending approvals anchored to it ride
   * along as ops. The task's bot is ownership-checked before any op leaves.
   */
  async taskDetail(
    taskId: string,
    ownerId = "local",
    now = new Date(),
    actor?: BotOwnershipActor
  ): Promise<PanelTaskDetailResponse | null> {
    const row = await this.prisma.run.findUnique({ where: { id: taskId }, select: runRows });
    if (!row) return null;
    await this.assertOwned(row.botId, actor, "activity_panel_task");
    const secrets = await this.knownSecrets();
    const opSelect = {
      id: true,
      kind: true,
      status: true,
      title: true,
      content: true,
      startedAt: true,
      completedAt: true,
      createdAt: true,
    } as const;
    const [latest, failed, total, approvals, titles, policy] = await Promise.all([
      // Latest ops first: a long task's current state is never cut away.
      this.prisma.runItem.findMany({
        where: { runId: taskId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: OP_LIMIT,
        select: opSelect,
      }),
      // Plus every failed op, however old, so failures stay visible.
      this.prisma.runItem.findMany({
        where: { runId: taskId, status: "failed" },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        take: OP_LIMIT,
        select: opSelect,
      }),
      this.prisma.runItem.count({ where: { runId: taskId } }).catch(() => null),
      this.approvals([row.botId], ownerId, now, secrets),
      readRequestTitles(this.prisma, [row]),
      this.policy(),
    ]);
    const taskApprovals = approvals.filter((approval) => approval.taskId === taskId);
    const task = this.taskSummary(
      row,
      titles.get(row.userMessageId),
      taskApprovals[0],
      now,
      policy.checkOverdueMinutes,
      secrets
    );
    const byId = new Map<string, (typeof latest)[number]>();
    for (const item of [...failed, ...latest]) byId.set(item.id, item);
    const items = [...byId.values()].sort((a, b) =>
      a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1
    );
    const ops = items.map((item) => projectRunItem(item, secrets));
    // A cancelled run's leftover approval is queue cleanup, not waiting work.
    if (task.status !== "stopped") {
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
    }
    ops.sort((a, b) =>
      a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : a.id < b.id ? -1 : 1
    );
    return {
      task,
      ops: mergeConsecutiveReasoning(ops),
      truncated: total !== null && total > items.length,
      generatedAt: now.toISOString(),
    };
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
      select: {
        id: true,
        name: true,
        updatedAt: true,
        spaceType: true,
        enterpriseId: true,
        ownerUserId: true,
        ownershipEpoch: true,
        enterpriseLifecycleStatus: true,
      },
    });
  }

  /**
   * The overview filter mirrors assertBotOwnership's enterprise rules
   * (sole owner, same enterprise, active lifecycle, current epoch) without
   * a guard round-trip per bot; single-bot reads and decisions still go
   * through the guard itself, audit trail included.
   */
  private visibleTo(
    bot: {
      spaceType: string;
      enterpriseId: string | null;
      ownerUserId: string | null;
      ownershipEpoch: number;
      enterpriseLifecycleStatus: string;
    },
    actor?: BotOwnershipActor
  ): boolean {
    if (bot.spaceType !== "enterprise") return true;
    if (!actor?.userId || !bot.ownerUserId || actor.userId !== bot.ownerUserId) return false;
    if (actor.enterpriseId && bot.enterpriseId && actor.enterpriseId !== bot.enterpriseId)
      return false;
    if (actor.requestedEpoch != null && actor.requestedEpoch !== bot.ownershipEpoch) return false;
    return bot.enterpriseLifecycleStatus === "active";
  }

  /**
   * Tasks are Runs. Unresolved work (queued/running, blocked/waiting
   * requests, runs with a pending approval) is never truncated away however
   * old or numerous; only finished work inside the window is capped, and
   * `truncated` says when that cap cut. Bootstrap provisioning runs are not
   * bot work and never appear.
   */
  private async tasks(
    botIds: readonly string[],
    limit: number,
    now: Date,
    approvals: readonly PanelApprovalItem[],
    secrets: readonly string[]
  ): Promise<{ rows: PanelTaskSummary[]; truncated: boolean }> {
    if (!botIds.length) return { rows: [], truncated: false };
    const cutoff = new Date(now.getTime() - TASK_WINDOW_DAYS * 86_400_000);
    const historyStart = await this.historyStart(now);
    const approvalRunIds = approvals.flatMap((approval) =>
      approval.taskId ? [approval.taskId] : []
    );
    const [unresolved, finished, policy] = await Promise.all([
      this.prisma.run.findMany({
        where: {
          botId: { in: [...botIds] },
          origin: { not: "bootstrap" },
          NOT: DISMISSED_RUN,
          OR: [
            { status: { in: ["queued", "running"] } },
            {
              createdAt: { gte: historyStart },
              requestProgress: { path: ["state"], equals: "blocked" },
            },
            {
              createdAt: { gte: historyStart },
              requestProgress: { path: ["state"], equals: "waiting" },
            },
            ...(approvalRunIds.length ? [{ id: { in: approvalRunIds } }] : []),
          ],
        },
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        select: runRows,
      }),
      this.prisma.run.findMany({
        where: {
          botId: { in: [...botIds] },
          origin: { not: "bootstrap" },
          NOT: DISMISSED_RUN,
          status: { in: ["completed", "failed", "interrupted", "cancelled"] },
          createdAt: { gte: historyStart },
          updatedAt: { gte: cutoff },
        },
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        take: limit + 1,
        select: runRows,
      }),
      this.policy(),
    ]);
    const truncated = finished.length > limit;
    const byId = new Map<string, RunRow>();
    for (const row of [...unresolved, ...finished.slice(0, limit)]) byId.set(row.id, row);
    const page = [...byId.values()];
    const titles = await readRequestTitles(this.prisma, page);
    const approvalByTask = new Map<string, PanelApprovalItem>();
    for (const approval of approvals)
      if (approval.taskId && !approvalByTask.has(approval.taskId))
        approvalByTask.set(approval.taskId, approval);
    return {
      rows: page.map((row) =>
        this.taskSummary(
          row,
          titles.get(row.userMessageId),
          approvalByTask.get(row.id),
          now,
          policy.checkOverdueMinutes,
          secrets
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
    checkOverdueMinutes: number,
    secrets: readonly string[] = []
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
        updatedAt: row.updatedAt,
      },
      now,
      { checkOverdueMinutes }
    );
    const rawTitle =
      requestTitle?.trim() ||
      row.outcomeWorkItem?.title ||
      row.routineExecution?.routine.name ||
      ORIGIN_TITLES[row.origin] ||
      "Task";
    const detail =
      (status === "failed" ? errorText(row.error) : null) ??
      progress?.nextAction ??
      progress?.summary ??
      STATUS_DETAIL[status];
    return {
      id: row.id,
      botId: row.botId,
      title: maskLine(rawTitle, TITLE_LIMIT, secrets),
      status,
      startedAt: (row.startedAt ?? row.createdAt).toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      detailLine: maskLine(detail, DETAIL_LIMIT, secrets),
      ...(approval ? { approvalId: approval.id } : {}),
      ...(row.outcomeId ? { outcomeId: row.outcomeId } : {}),
    };
  }

  /**
   * The pending approval queue from the real approval and interactive-card
   * records: credential reads, network-policy changes, outcomes waiting on the
   * owner (approval, decision, review, human action), external-message /
   * iMessage draft cards awaiting review, and open interactive chat cards
   * (choice widgets, secret requests, user forms, computer handoffs) within
   * the active window. Every item carries masked fields.
   */
  private async approvals(
    botIds: readonly string[],
    ownerId: string,
    now: Date,
    secrets: readonly string[]
  ): Promise<PanelApprovalItem[]> {
    if (!botIds.length) return [];
    const cardCutoff = new Date(now.getTime() - TASK_WINDOW_DAYS * 86_400_000);
    const [credential, network, outcomes, cardMessages] = await Promise.all([
      this.prisma.bitwardenReadApproval.findMany({
        where: { botId: { in: [...botIds] }, status: "pending", expiresAt: { gt: now } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: {
          id: true,
          botId: true,
          channelId: true,
          widgetMessageId: true,
          title: true,
          hostname: true,
          instanceName: true,
          candidates: true,
          itemId: true,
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
        select: {
          id: true,
          botId: true,
          channelId: true,
          widgetMessageId: true,
          mode: true,
          rules: true,
          status: true,
          sourceRunId: true,
          createdAt: true,
          expiresAt: true,
        },
      }),
      this.prisma.outcome.findMany({
        where: {
          ownerId,
          botId: { in: [...botIds] },
          kind: { in: ["standard", "tracked"] },
          status: {
            in: ["pending_approval", "decision_pending", "review_pending", "human_action_pending"],
          },
        },
        orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
        select: {
          id: true,
          botId: true,
          title: true,
          description: true,
          status: true,
          updatedAt: true,
          currentRevision: {
            select: { goal: true, boundaries: true, changeSummary: true },
          },
        },
      }),
      // Draft / send cards (no expiry window) plus recent interactive chat
      // cards (choice widgets, secrets, forms, computer handoffs). Recent first
      // so live cards are never crowded out by settled history.
      this.prisma.channelMessage.findMany({
        where: {
          sender: "agent",
          senderBotId: { in: [...botIds] },
          channel: { archivedAt: null },
          OR: [
            { metadata: { path: ["type"], equals: "external-draft" } },
            { metadata: { path: ["type"], equals: "imessage-send" } },
            {
              createdAt: { gte: cardCutoff },
              OR: [
                { metadata: { path: ["type"], equals: "widget" } },
                { metadata: { path: ["type"], equals: "secret-request" } },
                { metadata: { path: ["type"], equals: "user-form" } },
                { metadata: { path: ["type"], equals: "computer-handoff" } },
              ],
            },
          ],
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 500,
        select: {
          id: true,
          channelId: true,
          senderBotId: true,
          sourceRunId: true,
          metadata: true,
          createdAt: true,
        },
      }),
    ]);

    // Widgets owned by a Bitwarden or firewall approval (live, denied, or
    // expired) have their own lifecycle and must never surface as generic
    // user_question cards.
    const boundWidgetIds = new Set<string>();
    for (const row of credential) if (row.widgetMessageId) boundWidgetIds.add(row.widgetMessageId);
    for (const row of network) if (row.widgetMessageId) boundWidgetIds.add(row.widgetMessageId);
    const candidateWidgetIds = cardMessages
      .filter((row) => {
        if (boundWidgetIds.has(row.id) || row.createdAt < cardCutoff) return false;
        const metadata = record(row.metadata);
        return (
          metadata.type === "widget" &&
          typeof metadata.respondedValue !== "string" &&
          metadata.widgetDismissed !== true
        );
      })
      .map((row) => row.id);
    if (candidateWidgetIds.length > 0) {
      const candidateSet = new Set(candidateWidgetIds);
      const [boundCredRows, boundNetRows] = await Promise.all([
        this.prisma.bitwardenReadApproval
          .findMany({
            where: { widgetMessageId: { in: candidateWidgetIds } },
            select: { widgetMessageId: true },
          })
          .catch(() => [] as Array<{ widgetMessageId?: string | null }>),
        this.prisma.computerNetworkPolicyApproval
          .findMany({
            where: { widgetMessageId: { in: candidateWidgetIds } },
            select: { widgetMessageId: true },
          })
          .catch(() => [] as Array<{ widgetMessageId?: string | null }>),
      ]);
      for (const row of [...boundCredRows, ...boundNetRows]) {
        if (row.widgetMessageId && candidateSet.has(row.widgetMessageId)) {
          boundWidgetIds.add(row.widgetMessageId);
        }
      }
    }

    const cardItems: PanelApprovalItem[] = [];
    for (const row of cardMessages) {
      if (!row.senderBotId) continue;
      const metadata = record(row.metadata);
      const cardType = text(metadata.type);
      const baseLink = {
        ...(row.channelId ? { channelId: row.channelId } : {}),
        messageId: row.id,
      };
      if (cardType === "external-draft") {
        const state = typeof metadata.cardState === "string" ? metadata.cardState : "pending";
        if (state !== "pending") continue;
        const draft = record(metadata.draft);
        const recipient =
          [draft.to, draft.cc]
            .flatMap((rows) =>
              Array.isArray(rows)
                ? rows.filter((item): item is string => typeof item === "string")
                : []
            )
            .join(", ") ||
          text(draft.target) ||
          "";
        const subject = text(draft.subject);
        cardItems.push({
          id: row.id,
          botId: row.senderBotId,
          kind: "external_draft",
          title: maskLine(
            `Review message draft${recipient ? ` · ${recipient}` : ""}`,
            TITLE_LIMIT,
            secrets
          ),
          detail: subject ? maskLine(subject, DETAIL_LIMIT, secrets) : undefined,
          createdAt: row.createdAt.toISOString(),
          expiresAt: null,
          taskId: row.sourceRunId ?? (typeof draft.runId === "string" ? draft.runId : undefined),
          ...baseLink,
          recipient: recipient ? maskLine(recipient, DETAIL_LIMIT, secrets) : undefined,
          subject: subject ? maskLine(subject, DETAIL_LIMIT, secrets) : undefined,
          bodyPreview:
            typeof draft.body === "string" ? maskBlock(draft.body, 600, secrets) : undefined,
        });
        continue;
      }
      if (cardType === "imessage-send") {
        const state = typeof metadata.cardState === "string" ? metadata.cardState : "pending";
        if (state !== "pending") continue;
        const imessage = record(metadata.imessage);
        const recipient =
          text(imessage.recipientLabel) ??
          text(imessage.recipientName) ??
          text(imessage.to) ??
          text(imessage.chatId) ??
          "";
        const machineLabel = text(imessage.machineLabel);
        cardItems.push({
          id: row.id,
          botId: row.senderBotId,
          kind: "imessage_send",
          title: maskLine(
            `Review text message${recipient ? ` · ${recipient}` : ""}`,
            TITLE_LIMIT,
            secrets
          ),
          detail: machineLabel ? maskLine(machineLabel, DETAIL_LIMIT, secrets) : undefined,
          createdAt: row.createdAt.toISOString(),
          expiresAt: null,
          taskId:
            row.sourceRunId ?? (typeof imessage.runId === "string" ? imessage.runId : undefined),
          ...baseLink,
          recipient: recipient ? maskLine(recipient, DETAIL_LIMIT, secrets) : undefined,
          bodyPreview:
            typeof imessage.text === "string" ? maskBlock(imessage.text, 600, secrets) : undefined,
        });
        continue;
      }
      if (row.createdAt < cardCutoff) continue;
      if (cardType === "widget") {
        if (
          boundWidgetIds.has(row.id) ||
          typeof metadata.respondedValue === "string" ||
          metadata.widgetDismissed === true
        ) {
          continue;
        }
        const widget = record(metadata.widget);
        const prompt = text(widget.prompt);
        if (!prompt) continue;
        const optionLabels = Array.isArray(widget.options)
          ? widget.options
              .flatMap((candidate) => {
                const label = text(record(candidate).label);
                return label ? [label] : [];
              })
              .slice(0, 6)
          : [];
        const detailRaw =
          optionLabels.length > 0 ? optionLabels.join(" / ") : (text(widget.helpText) ?? "");
        cardItems.push({
          id: row.id,
          botId: row.senderBotId,
          kind: "user_question",
          title: maskLine(`Choose an option · ${prompt}`, TITLE_LIMIT, secrets),
          detail: detailRaw ? maskLine(detailRaw, DETAIL_LIMIT, secrets) : undefined,
          createdAt: row.createdAt.toISOString(),
          expiresAt: null,
          taskId: row.sourceRunId ?? undefined,
          ...baseLink,
        });
        continue;
      }
      if (cardType === "secret-request") {
        if (metadata.secretProvided === true) continue;
        const secretReq = record(metadata.secretRequest ?? metadata.secret);
        const label = text(secretReq.label);
        if (!label) continue;
        const description = text(secretReq.description);
        cardItems.push({
          id: row.id,
          botId: row.senderBotId,
          kind: "secret_request",
          title: maskLine(`Provide secret · ${label}`, TITLE_LIMIT, secrets),
          detail: description ? maskLine(description, DETAIL_LIMIT, secrets) : undefined,
          createdAt: row.createdAt.toISOString(),
          expiresAt: null,
          taskId: row.sourceRunId ?? undefined,
          ...baseLink,
        });
        continue;
      }
      if (cardType === "user-form") {
        const form = record(metadata.form);
        const formTitle = text(form.title) ?? text(form.summary) ?? "Form";
        const cardState = typeof metadata.cardState === "string" ? metadata.cardState : "pending";
        if (cardState === "submitted" || cardState === "dismissed") continue;
        if (cardState === "escalated") {
          const handoffState =
            typeof metadata.computerHandoffState === "string"
              ? metadata.computerHandoffState
              : "requested";
          if (["completed", "skipped", "dismissed"].includes(handoffState)) continue;
          cardItems.push({
            id: row.id,
            botId: row.senderBotId,
            kind: "computer_handoff",
            title: maskLine(`Take over computer · ${formTitle}`, TITLE_LIMIT, secrets),
            createdAt: row.createdAt.toISOString(),
            expiresAt: null,
            taskId: row.sourceRunId ?? undefined,
            ...baseLink,
          });
          continue;
        }
        const summary = text(form.summary);
        cardItems.push({
          id: row.id,
          botId: row.senderBotId,
          kind: "user_form",
          title: maskLine(`Fill out form · ${formTitle}`, TITLE_LIMIT, secrets),
          detail:
            summary && summary !== formTitle ? maskLine(summary, DETAIL_LIMIT, secrets) : undefined,
          createdAt: row.createdAt.toISOString(),
          expiresAt: null,
          taskId: row.sourceRunId ?? undefined,
          ...baseLink,
        });
        continue;
      }
      if (cardType === "computer-handoff") {
        const handoffState =
          typeof metadata.computerHandoffState === "string"
            ? metadata.computerHandoffState
            : "requested";
        if (["completed", "skipped", "dismissed"].includes(handoffState)) continue;
        const handoff = record(metadata.computerHandoff);
        const reason = text(handoff.reason);
        if (!reason) continue;
        cardItems.push({
          id: row.id,
          botId: row.senderBotId,
          kind: "computer_handoff",
          title: maskLine(`Take over computer · ${reason}`, TITLE_LIMIT, secrets),
          createdAt: row.createdAt.toISOString(),
          expiresAt: null,
          taskId: row.sourceRunId ?? undefined,
          ...baseLink,
        });
      }
    }
    const items: PanelApprovalItem[] = [
      // Lease/search rows share the credential table but are not approvals.
      ...credential
        .filter((row) => !row.title.startsWith("__"))
        .map((row) => {
          const candidateCount = Array.isArray(row.candidates)
            ? row.candidates.length
            : row.itemId
              ? 1
              : 0;
          return {
            id: row.id,
            botId: row.botId,
            kind: "credential_read" as const,
            title: maskLine(
              `Approve credential read · ${row.title || row.hostname}`,
              TITLE_LIMIT,
              secrets
            ),
            detail: maskLine(
              [row.hostname, row.instanceName].filter(Boolean).join(" · "),
              TITLE_LIMIT,
              secrets
            ),
            createdAt: row.createdAt.toISOString(),
            expiresAt: row.expiresAt.toISOString(),
            taskId: row.sourceRunId,
            ...(row.channelId ? { channelId: row.channelId } : {}),
            ...(row.widgetMessageId ? { messageId: row.widgetMessageId } : {}),
            instanceName: row.instanceName
              ? maskLine(row.instanceName, TITLE_LIMIT, secrets)
              : undefined,
            candidateCount,
          };
        }),
      ...network.map((row) => ({
        id: row.id,
        botId: row.botId,
        kind: "network_policy" as const,
        title: "Approve network policy change",
        detail: maskLine(
          `${row.mode} · ${summarizeNetworkRules(row.rules, secrets)}`,
          DETAIL_LIMIT,
          secrets
        ),
        createdAt: row.createdAt.toISOString(),
        expiresAt: row.expiresAt.toISOString(),
        taskId: row.sourceRunId,
        ...(row.channelId ? { channelId: row.channelId } : {}),
        ...(row.widgetMessageId ? { messageId: row.widgetMessageId } : {}),
        networkMode: row.mode,
        rulesSummary: summarizeNetworkRules(row.rules, secrets),
      })),
      ...outcomes.map((row) => ({
        id: row.id,
        botId: row.botId!,
        kind: (row.status === "pending_approval"
          ? "outcome_approval"
          : row.status === "decision_pending"
            ? "outcome_decision"
            : row.status === "review_pending"
              ? "outcome_review"
              : "human_action") as PanelApprovalKind,
        title: maskLine(
          `${
            row.status === "pending_approval"
              ? "Approve goal"
              : row.status === "decision_pending"
                ? "Goal needs a decision"
                : row.status === "review_pending"
                  ? "Goal needs your review"
                  : "Goal needs your action"
          } · ${row.title}`,
          TITLE_LIMIT,
          secrets
        ),
        detail: maskLine(row.title, DETAIL_LIMIT, secrets),
        createdAt: row.updatedAt.toISOString(),
        expiresAt: null,
        contractSummary: summarizeContract(row.currentRevision, row.description, secrets),
      })),
      ...cardItems,
    ];
    return items.sort((a, b) =>
      a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1
    );
  }

  private async scheduled(
    botId: string,
    secrets: readonly string[]
  ): Promise<PanelScheduledTask[]> {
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
      const name = maskLine(routine.name, TITLE_LIMIT, secrets);
      const status = lastStatus(last?.status);
      return {
        id: routine.id,
        botId,
        name,
        title: name,
        scheduleText: maskLine(routine.scheduleText, DETAIL_LIMIT, secrets),
        nextRunAt: routine.nextRunAt?.toISOString() ?? null,
        paused: routine.pausedAt !== null,
        lastStatus: status,
        lastResult: status,
        lastRunAt: last ? (last.completedAt ?? last.updatedAt).toISOString() : null,
        lastDetail: detail ? maskLine(detail, DETAIL_LIMIT, secrets) : null,
      };
    });
  }

  private async goals(
    botId: string,
    ownerId: string,
    secrets: readonly string[]
  ): Promise<PanelGoalSummary[]> {
    const rows = await this.prisma.outcome.findMany({
      where: {
        ownerId,
        botId,
        // Same kinds and open statuses as the goal list the chat header opens.
        kind: { in: [...GOAL_OUTCOME_KINDS] },
        status: { in: [...OPEN_GOAL_STATUSES] },
      },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take: 50,
      select: { id: true, title: true, description: true, status: true, updatedAt: true },
    });
    return rows.map((row) => ({
      id: row.id,
      botId,
      title: maskLine(row.title, TITLE_LIMIT, secrets),
      status: row.status,
      detailLine: row.description ? maskLine(row.description, DETAIL_LIMIT, secrets) : "",
      updatedAt: row.updatedAt.toISOString(),
    }));
  }
}
