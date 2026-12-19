import { useState } from "react";
import { AlertTriangle, CheckCircle2, Clock, FileCheck2, Lock, RefreshCw, ShieldAlert } from "lucide-react";
import type {
  EnterpriseCollabClient,
  EnterpriseDelegationView,
  EnterpriseHandoverManifestView,
  EnterpriseSuccessorContinuationResult,
  LateReceiptNotice,
} from "@outcomego/client-core/enterprise-collab-client";
import type { SpaceKind } from "@outcomego/contracts/space-access";
import { useI18n } from "../../../lib/i18n";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";

export interface EnterpriseDelegationReviewCardProps {
  spaceKind: SpaceKind;
  delegation: EnterpriseDelegationView;
  client: Pick<
    EnterpriseCollabClient,
    "decideAcceptance" | "getHandoverManifest" | "resumeHandoverManifest"
  >;
  manifest?: EnterpriseHandoverManifestView | null;
  onUpdated?: (updated: EnterpriseDelegationView) => void;
  onSuccessorResumed?: (result: EnterpriseSuccessorContinuationResult) => void;
}

export const isDelegationAcceptanceLocked = (delegation: EnterpriseDelegationView): boolean =>
  delegation.status === "verified_accepted";

export const hasRestrictedOrMissingEvidence = (delegation: EnterpriseDelegationView): boolean =>
  Boolean(delegation.evidenceRestricted) || (delegation.uncoveredGaps?.length ?? 0) > 0;

export const summarizeLateReceiptNotice = (notice: LateReceiptNotice): string =>
  `${notice.type === "late_delivery" ? "Delivery" : "Progress"} v${notice.deliveryVersion ?? "-"} · lock v${notice.currentAcceptanceLockVersion}: ${notice.summary}`;

/**
 * Initiator delegation review card for Spec 017.3 Task 3.2.
 * Strictly hidden outside enterprise spaces (`spaceKind !== "enterprise"`).
 */
export function EnterpriseDelegationReviewCard({
  spaceKind,
  delegation,
  client,
  manifest: initialManifest = null,
  onUpdated,
  onSuccessorResumed,
}: EnterpriseDelegationReviewCardProps) {
  const { t } = useI18n();
  const [reworkNote, setReworkNote] = useState("");
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [manifest, setManifest] = useState<EnterpriseHandoverManifestView | null>(initialManifest);
  const [successorOutcomeRef, setSuccessorOutcomeRef] = useState(delegation.originOutcomeRef);
  const [resumeResult, setResumeResult] = useState<EnterpriseSuccessorContinuationResult | null>(null);

  if (spaceKind !== "enterprise") return null;

  const locked = isDelegationAcceptanceLocked(delegation);
  const canDecideAcceptance =
    delegation.direction === "outbound" && delegation.status === "delivered" && !locked;
  const restrictedEvidence = hasRestrictedOrMissingEvidence(delegation);
  const needsVerificationAlert =
    delegation.needsVerification || delegation.status === "revoked_aborted";

  const handleAcceptance = async (decision: "accept" | "request_rework") => {
    if (busy || !canDecideAcceptance) return;
    if (decision === "request_rework" && !reworkNote.trim()) {
      setError(t("Enter rework instructions before requesting rework."));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const updated = await client.decideAcceptance(delegation.hubDelegationId || delegation.id, {
        decision,
        expectedAcceptanceLockVersion: delegation.acceptanceLockVersion,
        ...(comment.trim() ? { comment: comment.trim() } : {}),
        ...(decision === "request_rework" ? { reworkInstructions: reworkNote.trim() } : {}),
      });
      setReworkNote("");
      onUpdated?.(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Failed to submit acceptance decision."));
    } finally {
      setBusy(false);
    }
  };

  const handleLoadManifest = async () => {
    if (!delegation.outcomeId || busy) return;
    setBusy(true);
    setError(null);
    try {
      const loaded = await client.getHandoverManifest(delegation.outcomeId);
      setManifest(loaded);
      setSuccessorOutcomeRef(loaded.outcomeRef);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Could not load minimal handover manifest."));
    } finally {
      setBusy(false);
    }
  };

  const handleResumeAsSuccessor = async () => {
    if (!successorOutcomeRef.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const resumed = await client.resumeHandoverManifest(successorOutcomeRef.trim());
      setResumeResult(resumed);
      onSuccessorResumed?.(resumed);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Could not resume handover manifest."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      className="space-y-3 rounded-xl border border-border bg-background p-4 text-sm"
      data-enterprise-delegation-review={delegation.id}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h4 className="font-semibold text-foreground">{delegation.purpose}</h4>
          <p className="text-xs text-foreground-secondary">
            {t("Project")}: {delegation.costCenterOrProject} · {t("Assignee")}:{" "}
            {delegation.assigneeUserId} · {t("Rework round")}: {delegation.reworkRound}
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          {locked ? (
            <span
              className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-300"
              data-acceptance-locked="true"
            >
              <Lock className="size-3" />
              {t("Acceptance locked v{version}", { version: delegation.acceptanceLockVersion })}
            </span>
          ) : (
            <span className="rounded-full bg-muted px-2.5 py-0.5 text-xs font-medium text-foreground-secondary">
              {delegation.status}
            </span>
          )}
        </div>
      </div>

      {needsVerificationAlert && (
        <div
          className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-900 dark:text-amber-200"
          data-verification-interrupted="true"
          role="alert"
        >
          <ShieldAlert className="mt-0.5 size-4 shrink-0" />
          <div className="space-y-1">
            <div className="font-semibold">
              {t("Delegation interrupted — external verification required")}
            </div>
            <p>
              {t("External side effects may be uncertain. Do not auto-replay until manually verified.")}
            </p>
            {delegation.revocationReason && (
              <p className="opacity-80">
                {t("Reason")}: {delegation.revocationReason}
              </p>
            )}
          </div>
        </div>
      )}

      <div className="space-y-2 rounded-lg bg-muted/40 p-3">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold text-foreground">{t("Delivery summary")}</span>
          <span className="text-xs text-foreground-secondary">
            {t("Delivery v{version}", { version: delegation.latestDeliveryVersion })}
          </span>
        </div>
        <p className="text-xs text-foreground-secondary">
          {delegation.deliverySummary?.trim() || delegation.expectedDeliverable}
        </p>

        {delegation.authorizedEvidenceRefs && delegation.authorizedEvidenceRefs.length > 0 && (
          <div className="space-y-1 pt-1">
            <div className="text-xs font-medium text-foreground">
              {t("Authorized evidence references")}
            </div>
            <ul className="space-y-1">
              {delegation.authorizedEvidenceRefs.map((ref) => (
                <li
                  key={ref.evidenceId}
                  className="flex items-center justify-between rounded bg-background px-2 py-1 text-xs"
                >
                  <span className="font-medium text-foreground">{ref.title}</span>
                  <span className="truncate pl-2 text-foreground-secondary">{ref.summary}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {restrictedEvidence && (
          <div
            className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-900 dark:text-amber-200"
            data-evidence-restricted="true"
          >
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <div className="space-y-1">
              <div className="font-medium">
                {t("Evidence restricted or supplementary proof required")}
              </div>
              {delegation.uncoveredGaps && delegation.uncoveredGaps.length > 0 ? (
                <ul className="list-disc pl-4">
                  {delegation.uncoveredGaps.map((gap) => (
                    <li key={gap}>{gap}</li>
                  ))}
                </ul>
              ) : (
                <p>
                  {t("Only allow-listed business summaries are shared. Request supplementary authorized evidence if needed.")}
                </p>
              )}
            </div>
          </div>
        )}
      </div>

      {delegation.lateReceiptNotices.length > 0 && (
        <div
          aria-readonly="true"
          className="space-y-1.5 rounded-lg border border-sky-500/30 bg-sky-500/10 p-3 text-xs text-sky-900 dark:text-sky-200"
          data-late-receipt-readonly="true"
        >
          <div className="flex items-center gap-1.5 font-semibold">
            <Clock className="size-3.5 shrink-0" />
            {t("Late receipt notice (read-only)")}
          </div>
          <p className="opacity-85">
            {t("Received after acceptance was locked. Locked acceptance conclusions are never overwritten.")}
          </p>
          <ul className="space-y-1">
            {delegation.lateReceiptNotices.map((notice) => (
              <li
                key={notice.hubEventId}
                className="rounded bg-background/70 px-2 py-1 text-[11px] text-foreground"
              >
                {summarizeLateReceiptNotice(notice)}
              </li>
            ))}
          </ul>
        </div>
      )}

      {canDecideAcceptance && (
        <div className="space-y-2 rounded-lg border border-border p-3">
          <div className="text-xs font-medium text-foreground">{t("Initiator acceptance review")}</div>
          <Input
            onChange={(e) => setComment(e.target.value)}
            placeholder={t("Optional acceptance note")}
            value={comment}
          />
          <Input
            onChange={(e) => setReworkNote(e.target.value)}
            placeholder={t("Rework instructions (required if requesting rework)")}
            value={reworkNote}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={busy}
              onClick={() => void handleAcceptance("accept")}
              size="sm"
              type="button"
            >
              <CheckCircle2 className="mr-1.5 size-3.5" />
              {t("Verify and lock acceptance")}
            </Button>
            <Button
              disabled={busy}
              onClick={() => void handleAcceptance("request_rework")}
              size="sm"
              type="button"
              variant="outline"
            >
              <RefreshCw className="mr-1.5 size-3.5" />
              {t("Request rework")}
            </Button>
          </div>
        </div>
      )}

      <div className="space-y-2 rounded-lg border border-dashed border-border p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
            <FileCheck2 className="size-3.5" />
            {t("Minimal handover manifest & offline continuation")}
          </div>
          {delegation.outcomeId && (
            <Button
              disabled={busy}
              onClick={() => void handleLoadManifest()}
              size="sm"
              type="button"
              variant="ghost"
            >
              {t("Load manifest")}
            </Button>
          )}
        </div>

        {manifest && (
          <div className="space-y-1 rounded bg-muted/40 p-2 text-xs text-foreground-secondary">
            <div>
              {t("Revision")}: #{manifest.manifestRevision} · {t("Sync status")}: {manifest.syncStatus}
            </div>
            <div>{manifest.payload.goalSummary}</div>
            <div>
              {t("Open items")}: {manifest.payload.openWorkItems.length} ·{" "}
              {t("Pending verifications")}: {manifest.payload.pendingVerificationItems.length}
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <Input
            className="min-w-0 flex-1"
            onChange={(e) => setSuccessorOutcomeRef(e.target.value)}
            placeholder={t("Enterprise outcome reference")}
            value={successorOutcomeRef}
          />
          <Button
            disabled={busy || !successorOutcomeRef.trim()}
            onClick={() => void handleResumeAsSuccessor()}
            size="sm"
            type="button"
            variant="secondary"
          >
            {t("Resume as successor")}
          </Button>
        </div>

        {resumeResult && (
          <p className="text-xs text-emerald-700 dark:text-emerald-300" data-successor-resumed="true">
            {t("Resumed revision #{revision} ({count} active delegations rehydrated).", {
              revision: resumeResult.manifestRevision,
              count: resumeResult.rehydratedDelegationCount,
            })}
          </p>
        )}
      </div>

      {error && (
        <p className="text-xs text-destructive" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
