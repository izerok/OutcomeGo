import type {
  PauseVerificationDecision,
  RunSideEffectSummary,
} from "@outcomego/contracts/model-governance";
import { ShieldAlert } from "lucide-react";
import { useState } from "react";
import { api } from "../../client/outcomego-api";
import { useI18n } from "../../lib/i18n";
import { requestErrorMessage } from "../../lib/request-errors";

export type VerificationUserAction =
  | "mark_verified_and_continue"
  | "confirm_no_effect_and_retry"
  | "terminate";

export interface PausedVerificationRunCandidate {
  id: string;
  channelId?: string | null;
  status?: string;
  pauseReasonCode?: string | null;
  externalSideEffectState?: string | null;
  pauseSummary?: unknown;
  createdAt?: string;
  updatedAt?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

export const isRunPausedNeedsVerification = (
  run: PausedVerificationRunCandidate | null | undefined
): boolean => {
  if (!run) return false;
  if (run.status === "completed" || run.status === "cancelled") return false;
  return (
    run.pauseReasonCode === "paused_needs_verification" ||
    run.externalSideEffectState === "pending_verify"
  );
};

export const extractRunSideEffectSummaries = (pauseSummary: unknown): RunSideEffectSummary[] => {
  const rawList = Array.isArray(pauseSummary)
    ? pauseSummary
    : isRecord(pauseSummary) && Array.isArray(pauseSummary.sideEffects)
      ? pauseSummary.sideEffects
      : [];
  const results: RunSideEffectSummary[] = [];
  for (let index = 0; index < rawList.length; index += 1) {
    const item = rawList[index];
    if (!isRecord(item)) continue;
    const actionType =
      typeof item.actionType === "string" && item.actionType.trim()
        ? item.actionType.trim()
        : "external_action";
    const actionId =
      typeof item.actionId === "string" && item.actionId.trim()
        ? item.actionId.trim()
        : `side-effect-${index}`;
    const targetSummary =
      typeof item.targetSummary === "string" && item.targetSummary.trim()
        ? item.targetSummary.trim()
        : actionType;
    const classification: RunSideEffectSummary["classification"] =
      item.classification === "read_only" ||
      item.classification === "local_write" ||
      item.classification === "external_side_effect"
        ? item.classification
        : "external_side_effect";
    const status: RunSideEffectSummary["status"] =
      item.status === "confirmed" || item.status === "failed_no_effect" ? item.status : "pending";
    const initiatedAt =
      typeof item.initiatedAt === "string" && item.initiatedAt.trim()
        ? item.initiatedAt.trim()
        : "";
    const resolvedAt =
      typeof item.resolvedAt === "string" && item.resolvedAt.trim()
        ? item.resolvedAt.trim()
        : null;
    results.push({
      actionId,
      actionType,
      classification,
      targetSummary,
      status,
      initiatedAt,
      resolvedAt,
    });
  }
  return results;
};

export const findPausedVerificationRun = (
  activeRun: PausedVerificationRunCandidate | null | undefined,
  runs: readonly PausedVerificationRunCandidate[],
  channelId: string
): PausedVerificationRunCandidate | null => {
  if (
    activeRun &&
    (!activeRun.channelId || activeRun.channelId === channelId) &&
    isRunPausedNeedsVerification(activeRun)
  ) {
    return activeRun;
  }
  let matched: PausedVerificationRunCandidate | null = null;
  for (const run of runs) {
    if (run.channelId && run.channelId !== channelId) continue;
    if (!isRunPausedNeedsVerification(run)) continue;
    if (!matched) {
      matched = run;
      continue;
    }
    const candidateTime = run.updatedAt ?? run.createdAt ?? "";
    const matchedTime = matched.updatedAt ?? matched.createdAt ?? "";
    if (candidateTime >= matchedTime) {
      matched = run;
    }
  }
  return matched;
};

export const mapVerificationActionToDecision = (
  action: VerificationUserAction | PauseVerificationDecision
): PauseVerificationDecision => {
  if (action === "mark_verified_and_continue" || action === "verified_continue") {
    return "verified_continue";
  }
  if (action === "confirm_no_effect_and_retry" || action === "no_effect_retry") {
    return "no_effect_retry";
  }
  return "terminate";
};

export interface PausedVerificationCardProps {
  runId: string;
  summaries: readonly RunSideEffectSummary[];
  onResolved?: (decision: PauseVerificationDecision) => void;
  client?: Pick<typeof api, "resolvePausedRunVerification">;
}

/**
 * Displays sanitized external side-effect summaries when a run enters
 * `paused_needs_verification` and lets the user submit an explicit decision.
 */
export function PausedVerificationCard({
  runId,
  summaries,
  onResolved,
  client = api,
}: PausedVerificationCardProps) {
  const { t } = useI18n();
  const [busyAction, setBusyAction] = useState<VerificationUserAction | null>(null);
  const [error, setError] = useState<string | null>(null);

  const submit = async (action: VerificationUserAction) => {
    if (busyAction) return;
    const decision = mapVerificationActionToDecision(action);
    setBusyAction(action);
    setError(null);
    try {
      await client.resolvePausedRunVerification(runId, decision);
      onResolved?.(decision);
    } catch (cause) {
      setError(
        requestErrorMessage(cause, t("Could not submit your verification decision. Try again."))
      );
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <section
      className="space-y-3 rounded-xl border border-amber-500/35 bg-amber-500/8 p-3.5 text-[12px]"
      data-paused-verification-card=""
      role="alert"
    >
      <div className="flex items-start gap-2">
        <ShieldAlert
          aria-hidden="true"
          className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400"
        />
        <div className="min-w-0 flex-1">
          <p className="font-medium text-foreground">
            {t("Manual verification required before continuing")}
          </p>
          <p className="mt-0.5 text-muted-foreground">
            {t(
              "An external action may have already been sent before the connection paused. Verify its outcome before resuming or retrying."
            )}
          </p>
        </div>
      </div>

      {summaries.length > 0 ? (
        <ul className="space-y-1.5 rounded-lg border border-border/60 bg-background/80 p-2.5">
          {summaries.map((item) => (
            <li className="flex flex-wrap items-center justify-between gap-2" key={item.actionId}>
              <span className="font-medium text-foreground">{item.actionType}</span>
              <span className="truncate text-muted-foreground">{item.targetSummary}</span>
            </li>
          ))}
        </ul>
      ) : null}

      {error ? <p className="text-destructive">{error}</p> : null}

      <div className="flex flex-wrap items-center gap-2">
        <button
          className="h-7 rounded-md bg-foreground px-2.5 text-[12px] font-medium text-background hover:opacity-90 disabled:opacity-50"
          disabled={Boolean(busyAction)}
          onClick={() => void submit("mark_verified_and_continue")}
          type="button"
        >
          {t("Mark verified and continue")}
        </button>
        <button
          className="h-7 rounded-md border border-border bg-background px-2.5 text-[12px] text-foreground hover:bg-hover disabled:opacity-50"
          disabled={Boolean(busyAction)}
          onClick={() => void submit("confirm_no_effect_and_retry")}
          type="button"
        >
          {t("Confirm no effect and retry")}
        </button>
        <button
          className="h-7 rounded-md border border-destructive/40 px-2.5 text-[12px] text-destructive hover:bg-destructive/10 disabled:opacity-50"
          disabled={Boolean(busyAction)}
          onClick={() => void submit("terminate")}
          type="button"
        >
          {t("Terminate task")}
        </button>
      </div>
    </section>
  );
}
