/**
 * Pure presentation logic for the bot activity panel.
 *
 * The server owns status derivation and redaction; everything here only maps
 * the explicit status codes it sends to labels, ordering and elapsed text.
 * Nothing in this module infers a status from titles, colours or position.
 */

export type ActivityStatus =
  | "waiting_approval"
  | "stuck"
  | "failed"
  | "running"
  | "verifying"
  | "submitted"
  | "idle"
  | "done"
  | "queued"
  | "stopped";

export const ACTIVITY_STATUSES: readonly ActivityStatus[] = [
  "waiting_approval",
  "stuck",
  "failed",
  "running",
  "verifying",
  "submitted",
  "idle",
  "done",
  "queued",
  "stopped",
];

export const isActivityStatus = (value: unknown): value is ActivityStatus =>
  typeof value === "string" && (ACTIVITY_STATUSES as readonly string[]).includes(value);

/** Lower sorts first: waiting on the user, then stuck/failed, then live work. */
export const statusPriority = (status: ActivityStatus): number => {
  switch (status) {
    case "waiting_approval":
      return 0;
    case "stuck":
    case "failed":
      return 1;
    case "running":
    case "verifying":
      return 2;
    case "queued":
    case "submitted":
      return 3;
    default:
      return 4;
  }
};

/** English source strings; the i18n catalog carries the translations. */
export const statusLabelKey = (status: ActivityStatus): string => {
  switch (status) {
    case "waiting_approval":
      return "Waiting for your approval";
    case "stuck":
      return "Stuck";
    case "failed":
      return "Failed";
    case "running":
      return "Running";
    case "verifying":
      return "Verifying";
    case "submitted":
      return "Submitted · awaiting review";
    case "done":
      return "Done";
    case "queued":
      return "Queued";
    case "stopped":
      return "Stopped";
    default:
      return "Idle";
  }
};

export const isExceptionStatus = (status: ActivityStatus): boolean =>
  status === "waiting_approval" || status === "stuck" || status === "failed";

export interface ActivityTaskLike {
  id: string;
  status: ActivityStatus;
  startedAt: string;
  updatedAt: string;
}

/** Exceptions first, then live work, newest first inside each band. */
export const sortActivityTasks = <T extends ActivityTaskLike>(tasks: readonly T[]): T[] =>
  [...tasks].sort((left, right) => {
    const band = statusPriority(left.status) - statusPriority(right.status);
    if (band !== 0) return band;
    return (
      Date.parse(right.updatedAt || right.startedAt) - Date.parse(left.updatedAt || left.startedAt)
    );
  });

export interface ActivityOpLike {
  status: ActivityStatus;
}

/**
 * The op a task dialog should open on: waiting, then failed/stuck, then
 * running, then the last op that is not merely queued. -1 for an empty log.
 */
export const defaultOpIndex = (ops: readonly ActivityOpLike[]): number => {
  if (ops.length === 0) return -1;
  const bands: ActivityStatus[][] = [
    ["waiting_approval"],
    ["failed", "stuck"],
    ["running", "verifying"],
  ];
  for (const band of bands) {
    const index = ops.findIndex((op) => band.includes(op.status));
    if (index >= 0) return index;
  }
  for (let index = ops.length - 1; index >= 0; index -= 1) {
    if (ops[index]!.status !== "queued") return index;
  }
  return ops.length - 1;
};

/** Seconds between an ISO timestamp and `nowMs`, clamped at zero. */
export const elapsedSeconds = (sinceIso: string | undefined, nowMs: number): number | null => {
  if (!sinceIso) return null;
  const since = Date.parse(sinceIso);
  if (!Number.isFinite(since)) return null;
  return Math.max(0, Math.floor((nowMs - since) / 1000));
};

/** `26:04` under an hour, `1:02:03` beyond it; tabular digits in the UI. */
export const formatElapsedClock = (totalSeconds: number): string => {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(rest)}` : `${minutes}:${pad(rest)}`;
};

/** Coarse duration for list rows: `40m`, `2h 5m`, `3d`. */
export const formatElapsedCoarse = (totalSeconds: number): string => {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours}h ${minutes % 60}m` : `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
};
