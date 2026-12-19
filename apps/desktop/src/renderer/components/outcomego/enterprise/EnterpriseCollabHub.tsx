import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowRightLeft,
  Building2,
  Check,
  Forward,
  Hash,
  RefreshCw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  UserCheck,
  X,
} from "lucide-react";
import type {
  EnterpriseAutoAcceptRuleView,
  EnterpriseChannelProjectionView,
  EnterpriseCollabClient,
  EnterpriseDelegationView,
} from "@outcomego/client-core/enterprise-collab-client";
import type { EnterpriseDirectoryEntry } from "@outcomego/contracts/enterprise-collaboration";
import type { SpaceKind } from "@outcomego/contracts/space-access";
import { useI18n } from "../../../lib/i18n";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { EnterpriseDelegationReviewCard } from "./EnterpriseDelegationReviewCard";

export interface EnterpriseCollabHubProps {
  spaceKind: SpaceKind;
  enterpriseName?: string | null;
  client: EnterpriseCollabClient;
  ownedBotIds?: Array<{ id: string; name: string }>;
}

type CollabTab = "directory" | "delegations" | "channels" | "rules";

const parseCommaList = (raw: string): string[] =>
  raw
    .split(/[,\n]/)
    .map((item) => item.trim())
    .filter(Boolean);

/**
 * Enterprise cross-employee collaboration hub (Spec 017.3 Tasks 3.1 & 3.2).
 * Renders nothing in personal space; never exposes remote botId or direct-DM controls.
 */
export function EnterpriseCollabHub({
  spaceKind,
  enterpriseName,
  client,
  ownedBotIds = [],
}: EnterpriseCollabHubProps) {
  const { t } = useI18n();
  const [tab, setTab] = useState<CollabTab>("directory");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Directory & delegation form
  const [directoryQuery, setDirectoryQuery] = useState("");
  const [directoryProjectId, setDirectoryProjectId] = useState("");
  const [directoryEntries, setDirectoryEntries] = useState<EnterpriseDirectoryEntry[]>([]);
  const [selectedAssignee, setSelectedAssignee] = useState<EnterpriseDirectoryEntry | null>(null);
  const [purpose, setPurpose] = useState("");
  const [costCenterOrProject, setCostCenterOrProject] = useState("");
  const [allowedResources, setAllowedResources] = useState("");
  const [dueAt, setDueAt] = useState("");
  const [expectedDeliverable, setExpectedDeliverable] = useState("");
  const [criteriaText, setCriteriaText] = useState("");
  const [manifestConfirmed, setManifestConfirmed] = useState(false);

  // Delegations & three-state decision / forward state
  const [delegations, setDelegations] = useState<EnterpriseDelegationView[]>([]);
  const [narrowResourcesById, setNarrowResourcesById] = useState<Record<string, string>>({});
  const [rejectReasonById, setRejectReasonById] = useState<Record<string, string>>({});
  const [executorBotById, setExecutorBotById] = useState<Record<string, string>>({});
  const [forwardingId, setForwardingId] = useState<string | null>(null);
  const [forwardAssignee, setForwardAssignee] = useState("");
  const [forwardPurpose, setForwardPurpose] = useState("");
  const [forwardResources, setForwardResources] = useState("");
  const [forwardDeliverable, setForwardDeliverable] = useState("");
  const [forwardDueAt, setForwardDueAt] = useState("");
  const [deliverySummaryById, setDeliverySummaryById] = useState<Record<string, string>>({});
  const [deliveryGapsById, setDeliveryGapsById] = useState<Record<string, string>>({});

  // Enterprise channels
  const [channels, setChannels] = useState<EnterpriseChannelProjectionView[]>([]);

  // Low-risk auto-accept rules
  const [rules, setRules] = useState<EnterpriseAutoAcceptRuleView[]>([]);
  const [ruleName, setRuleName] = useState("");
  const [ruleSenders, setRuleSenders] = useState("");
  const [ruleProjects, setRuleProjects] = useState("");
  const [ruleEnabled, setRuleEnabled] = useState(true);

  const loadDirectory = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await client.listDirectory({
        query: directoryQuery.trim() || undefined,
        projectId: directoryProjectId.trim() || undefined,
      });
      setDirectoryEntries(response.entries);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Could not load enterprise directory."));
    } finally {
      setLoading(false);
    }
  }, [client, directoryProjectId, directoryQuery, t]);

  const loadDelegations = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await client.listDelegations();
      setDelegations(response.delegations);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Could not load enterprise delegations."));
    } finally {
      setLoading(false);
    }
  }, [client, t]);

  const loadChannels = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await client.listChannels({ refresh: true });
      setChannels(response.channels);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Could not load enterprise channels."));
    } finally {
      setLoading(false);
    }
  }, [client, t]);

  const loadRules = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await client.listAutoAcceptRules();
      setRules(response.rules);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Could not load auto-accept rules."));
    } finally {
      setLoading(false);
    }
  }, [client, t]);

  useEffect(() => {
    if (spaceKind !== "enterprise") return;
    if (tab === "directory") void loadDirectory();
    if (tab === "delegations") void loadDelegations();
    if (tab === "channels") void loadChannels();
    if (tab === "rules") void loadRules();
  }, [loadChannels, loadDelegations, loadDirectory, loadRules, spaceKind, tab]);

  const inboundPending = useMemo(
    () =>
      delegations.filter(
        (item) => item.direction === "inbound" && item.status === "pending_acceptance"
      ),
    [delegations]
  );

  const inboundActive = useMemo(
    () =>
      delegations.filter(
        (item) =>
          item.direction === "inbound" &&
          (item.status === "accepted" ||
            item.status === "in_progress" ||
            item.status === "rework_requested")
      ),
    [delegations]
  );

  const reviewableDelegations = useMemo(
    () =>
      delegations.filter(
        (item) =>
          item.direction === "outbound" ||
          item.status === "delivered" ||
          item.status === "verified_accepted" ||
          item.status === "revoked_aborted" ||
          item.needsVerification
      ),
    [delegations]
  );

  if (spaceKind !== "enterprise") return null;

  const handleCreateDelegation = async () => {
    if (!selectedAssignee) return;
    if (!manifestConfirmed) {
      setError(t("Confirm minimal handover manifest sync before sending the first delegation."));
      return;
    }
    const resources = parseCommaList(allowedResources);
    const criteria = criteriaText
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .map((statement) => ({ statement, required: true as const }));
    if (resources.length === 0 || criteria.length === 0) {
      setError(t("Provide allowed scope resources and at least one acceptance criterion."));
      return;
    }
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      await client.createDelegation({
        idempotencyKey: crypto.randomUUID(),
        assigneeUserId: selectedAssignee.userId,
        costCenterOrProject: costCenterOrProject.trim(),
        purpose: purpose.trim(),
        scope: {
          projectId: costCenterOrProject.trim(),
          allowedResources: resources,
          allowForwarding: true,
        },
        expectedDeliverable: expectedDeliverable.trim(),
        acceptanceCriteria: criteria,
        dueAt: dueAt.trim(),
        handoverManifestConfirmed: true,
        handoverManifestConfirmation: {
          confirmed: true,
          goalSummary: purpose.trim(),
        },
      });
      setNotice(t("Delegation sent to {name}.", { name: selectedAssignee.displayName }));
      setPurpose("");
      setExpectedDeliverable("");
      setCriteriaText("");
      setManifestConfirmed(false);
      setSelectedAssignee(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Failed to create delegation."));
    } finally {
      setLoading(false);
    }
  };

  const handleDecision = async (
    delegation: EnterpriseDelegationView,
    decision: "accept" | "accept_narrowed" | "reject"
  ) => {
    setLoading(true);
    setError(null);
    try {
      const narrowedList = parseCommaList(
        narrowResourcesById[delegation.id] ?? delegation.scope.allowedResources.join(", ")
      );
      const updated = await client.decideDelegation(delegation.hubDelegationId || delegation.id, {
        decision,
        ...(decision === "accept_narrowed"
          ? {
              narrowedScope: {
                ...delegation.scope,
                allowedResources: narrowedList,
              },
            }
          : {}),
        ...(decision !== "reject" && executorBotById[delegation.id]?.trim()
          ? { executorBotId: executorBotById[delegation.id]!.trim() }
          : {}),
        ...(decision === "reject" && rejectReasonById[delegation.id]?.trim()
          ? { reason: rejectReasonById[delegation.id]!.trim() }
          : {}),
      });
      setDelegations((prev) => prev.map((row) => (row.id === updated.id ? updated : row)));
      setNotice(t("Delegation decision recorded."));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Failed to submit delegation decision."));
    } finally {
      setLoading(false);
    }
  };

  const handleForward = async (parent: EnterpriseDelegationView) => {
    const resources = parseCommaList(forwardResources);
    if (!forwardAssignee.trim() || !forwardPurpose.trim() || resources.length === 0) {
      setError(t("Fill in forward recipient, purpose, and narrowed scope resources."));
      return;
    }
    setLoading(true);
    setError(null);
    try {
      await client.forwardDelegation(parent.hubDelegationId || parent.id, {
        idempotencyKey: crypto.randomUUID(),
        parentDelegationId: parent.hubDelegationId || parent.id,
        originChain: {
          originInitiatorUserId: parent.originInitiatorUserId,
          originOutcomeRef: parent.originOutcomeRef,
          originScopeCeiling: parent.originScopeCeiling,
          parentDelegationId: parent.hubDelegationId || parent.id,
        },
        assigneeUserId: forwardAssignee.trim(),
        costCenterOrProject: parent.costCenterOrProject,
        purpose: forwardPurpose.trim(),
        scope: {
          ...parent.scope,
          allowedResources: resources,
        },
        expectedDeliverable: forwardDeliverable.trim() || parent.expectedDeliverable,
        acceptanceCriteria: parent.acceptanceCriteria,
        dueAt: forwardDueAt.trim() || parent.dueAt || new Date().toISOString(),
      });
      setForwardingId(null);
      setForwardAssignee("");
      setForwardPurpose("");
      setForwardResources("");
      setForwardDeliverable("");
      setNotice(t("Forwarded delegation with immutable origin chain."));
      await loadDelegations();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Failed to forward delegation."));
    } finally {
      setLoading(false);
    }
  };

  const handleSubmitDelivery = async (delegation: EnterpriseDelegationView) => {
    const summaryText = (deliverySummaryById[delegation.id] ?? "").trim();
    if (!summaryText) {
      setError(t("Enter a sanitized delivery summary before submitting."));
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const updated = await client.submitDelivery(delegation.hubDelegationId || delegation.id, {
        summaryText,
        authorizedEvidenceRefs: [],
        uncoveredGaps: parseCommaList(deliveryGapsById[delegation.id] ?? ""),
      });
      setDelegations((prev) => prev.map((row) => (row.id === updated.id ? updated : row)));
      setDeliverySummaryById((prev) => ({ ...prev, [delegation.id]: "" }));
      setDeliveryGapsById((prev) => ({ ...prev, [delegation.id]: "" }));
      setNotice(t("Sanitized delivery summary submitted for initiator review."));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Failed to submit delivery summary."));
    } finally {
      setLoading(false);
    }
  };

  const handleSaveRule = async () => {
    if (!ruleName.trim()) {
      setError(t("Rule name is required."));
      return;
    }
    setLoading(true);
    setError(null);
    try {
      await client.upsertAutoAcceptRule({
        name: ruleName.trim(),
        allowedSenderUserIds: parseCommaList(ruleSenders),
        allowedProjectIds: parseCommaList(ruleProjects),
        maxRiskLevel: "low",
        enabled: ruleEnabled,
      });
      setRuleName("");
      setRuleSenders("");
      setRuleProjects("");
      await loadRules();
      setNotice(t("Low-risk auto-accept rule saved."));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Failed to save auto-accept rule."));
    } finally {
      setLoading(false);
    }
  };

  const handleToggleRule = async (rule: EnterpriseAutoAcceptRuleView) => {
    setLoading(true);
    setError(null);
    try {
      await client.upsertAutoAcceptRule({
        id: rule.id,
        name: rule.name,
        allowedSenderUserIds: rule.allowedSenderUserIds,
        allowedProjectIds: rule.allowedProjectIds,
        maxRiskLevel: "low",
        executorBotId: rule.executorBotId,
        enabled: !rule.enabled,
        expiresAt: rule.expiresAt,
      });
      await loadRules();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Failed to update auto-accept rule."));
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="flex flex-col gap-4 text-sm" data-enterprise-collab-hub="true">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
        <div className="flex items-center gap-2">
          <Building2 className="size-4 text-primary" />
          <div>
            <h3 className="font-semibold text-foreground">{t("Enterprise collaboration")}</h3>
            <p className="text-xs text-foreground-secondary">
              {enterpriseName ? `${enterpriseName} · ` : ""}
              {t("Colleague directory, authorized delegations, and enterprise channels")}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {(
            [
              ["directory", t("Directory"), UserCheck],
              ["delegations", t("Delegations"), ArrowRightLeft],
              ["channels", t("Enterprise channels"), Hash],
              ["rules", t("Auto-accept rules"), SlidersHorizontal],
            ] as const
          ).map(([id, label, Icon]) => (
            <Button
              key={id}
              onClick={() => setTab(id)}
              size="sm"
              type="button"
              variant={tab === id ? "default" : "outline"}
            >
              <Icon className="mr-1.5 size-3.5" />
              {label}
            </Button>
          ))}
        </div>
      </div>

      {notice && (
        <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-200">
          {notice}
        </div>
      )}
      {error && (
        <div
          className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
          role="alert"
        >
          {error}
        </div>
      )}

      {tab === "directory" && (
        <div className="space-y-4">
          <div className="flex flex-wrap gap-2">
            <Input
              className="min-w-[180px] flex-1"
              onChange={(e) => setDirectoryQuery(e.target.value)}
              placeholder={t("Search colleagues by name or department")}
              value={directoryQuery}
            />
            <Input
              className="w-44"
              onChange={(e) => setDirectoryProjectId(e.target.value)}
              placeholder={t("Project ID (optional)")}
              value={directoryProjectId}
            />
            <Button disabled={loading} onClick={() => void loadDirectory()} size="sm" type="button">
              <Search className="mr-1.5 size-3.5" />
              {t("Search")}
            </Button>
          </div>

          <p className="text-xs text-foreground-secondary">
            {t("Directory shows enterprise colleagues only. Direct control of another employee's Bot is never exposed.")}
          </p>

          <div className="grid gap-2">
            {directoryEntries.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-foreground-secondary">
                {loading ? t("Loading…") : t("No visible colleagues found.")}
              </div>
            ) : (
              directoryEntries.map((entry) => (
                <div
                  key={entry.userId}
                  className="flex items-center justify-between gap-3 rounded-lg border border-border p-3"
                  data-directory-entry={entry.userId}
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-foreground">{entry.displayName}</span>
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-foreground-secondary">
                        {entry.role}
                      </span>
                    </div>
                    <p className="text-xs text-foreground-secondary">
                      {[entry.department, entry.title].filter(Boolean).join(" · ") || entry.userId}
                    </p>
                  </div>
                  <Button
                    disabled={!entry.delegatable}
                    onClick={() => {
                      setSelectedAssignee(entry);
                      setCostCenterOrProject(entry.projectIds?.[0] ?? directoryProjectId);
                    }}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    {entry.delegatable ? t("Delegate work") : t("Delegation unavailable")}
                  </Button>
                </div>
              ))
            )}
          </div>

          {selectedAssignee && (
            <div
              className="space-y-3 rounded-xl border border-primary/30 bg-muted/30 p-4"
              data-delegation-create-form="true"
            >
              <div className="flex items-center justify-between">
                <h4 className="font-semibold text-foreground">
                  {t("Create cross-employee delegation for {name}", {
                    name: selectedAssignee.displayName,
                  })}
                </h4>
                <Button
                  onClick={() => setSelectedAssignee(null)}
                  size="icon-sm"
                  type="button"
                  variant="ghost"
                >
                  <X className="size-4" />
                </Button>
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <Input
                  onChange={(e) => setPurpose(e.target.value)}
                  placeholder={t("Delegation purpose")}
                  value={purpose}
                />
                <Input
                  onChange={(e) => setCostCenterOrProject(e.target.value)}
                  placeholder={t("Cost center or project")}
                  value={costCenterOrProject}
                />
                <Input
                  onChange={(e) => setAllowedResources(e.target.value)}
                  placeholder={t("Allowed scope resources (comma-separated)")}
                  value={allowedResources}
                />
                <Input
                  onChange={(e) => setDueAt(e.target.value)}
                  placeholder={t("Due date (ISO 8601, e.g. 2026-12-20T12:00:00Z)")}
                  value={dueAt}
                />
              </div>
              <Input
                onChange={(e) => setExpectedDeliverable(e.target.value)}
                placeholder={t("Expected deliverable")}
                value={expectedDeliverable}
              />
              <textarea
                className="min-h-[72px] w-full rounded-md border border-input bg-background px-3 py-2 text-xs text-foreground"
                onChange={(e) => setCriteriaText(e.target.value)}
                placeholder={t("Acceptance criteria (one statement per line)")}
                value={criteriaText}
              />
              <label className="flex items-start gap-2 rounded-lg border border-border bg-background p-2.5 text-xs">
                <input
                  checked={manifestConfirmed}
                  className="mt-0.5"
                  onChange={(e) => setManifestConfirmed(e.target.checked)}
                  type="checkbox"
                />
                <span>
                  {t("Confirm minimal business handover manifest sync (goal summary, acceptance criteria, and allow-listed evidence only; excludes private chats and personal memory).")}
                </span>
              </label>
              <div className="flex justify-end gap-2">
                <Button
                  onClick={() => setSelectedAssignee(null)}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {t("Cancel")}
                </Button>
                <Button
                  disabled={loading || !manifestConfirmed}
                  onClick={() => void handleCreateDelegation()}
                  size="sm"
                  type="button"
                >
                  {t("Send delegation")}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {tab === "delegations" && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-foreground-secondary">
              {t("Pending inbound decisions")} ({inboundPending.length})
            </h4>
            <Button
              disabled={loading}
              onClick={() => void loadDelegations()}
              size="sm"
              type="button"
              variant="ghost"
            >
              <RefreshCw className="mr-1.5 size-3.5" />
              {t("Refresh")}
            </Button>
          </div>

          {inboundPending.map((delegation) => (
            <div
              key={delegation.id}
              className="space-y-3 rounded-xl border border-border bg-muted/20 p-4"
              data-inbound-decision-card={delegation.id}
            >
              <div>
                <div className="font-semibold text-foreground">{delegation.purpose}</div>
                <div className="text-xs text-foreground-secondary">
                  {t("From")}: {delegation.senderUserId} · {t("Origin initiator")}:{" "}
                  {delegation.originInitiatorUserId} · {t("Project")}: {delegation.costCenterOrProject}
                </div>
                <div className="mt-1 text-xs text-foreground-secondary">
                  {t("Allowed scope")}: {delegation.scope.allowedResources.join(", ")}
                </div>
              </div>

              <div className="grid gap-2 sm:grid-cols-2">
                <Input
                  onChange={(e) =>
                    setNarrowResourcesById((prev) => ({ ...prev, [delegation.id]: e.target.value }))
                  }
                  placeholder={t("Narrowed scope resources (optional)")}
                  value={
                    narrowResourcesById[delegation.id] ?? delegation.scope.allowedResources.join(", ")
                  }
                />
                <Input
                  onChange={(e) =>
                    setRejectReasonById((prev) => ({ ...prev, [delegation.id]: e.target.value }))
                  }
                  placeholder={t("Rejection reason (if declining)")}
                  value={rejectReasonById[delegation.id] ?? ""}
                />
              </div>

              {ownedBotIds.length > 0 && (
                <label className="flex items-center gap-2 text-xs text-foreground-secondary">
                  <span>{t("My executor Bot")}:</span>
                  <select
                    className="rounded border border-input bg-background px-2 py-1 text-xs text-foreground"
                    onChange={(e) =>
                      setExecutorBotById((prev) => ({ ...prev, [delegation.id]: e.target.value }))
                    }
                    value={executorBotById[delegation.id] ?? ""}
                  >
                    <option value="">{t("Handle personally / assign later")}</option>
                    {ownedBotIds.map((bot) => (
                      <option key={bot.id} value={bot.id}>
                        {bot.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              <div className="flex flex-wrap gap-2">
                <Button
                  disabled={loading}
                  onClick={() => void handleDecision(delegation, "accept")}
                  size="sm"
                  type="button"
                >
                  <Check className="mr-1.5 size-3.5" />
                  {t("Accept")}
                </Button>
                <Button
                  disabled={loading}
                  onClick={() => void handleDecision(delegation, "accept_narrowed")}
                  size="sm"
                  type="button"
                  variant="secondary"
                >
                  <ShieldCheck className="mr-1.5 size-3.5" />
                  {t("Accept narrowed scope")}
                </Button>
                <Button
                  disabled={loading}
                  onClick={() => void handleDecision(delegation, "reject")}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  <X className="mr-1.5 size-3.5" />
                  {t("Reject")}
                </Button>
                {delegation.scope.allowForwarding !== false && (
                  <Button
                    disabled={loading}
                    onClick={() => {
                      setForwardingId(forwardingId === delegation.id ? null : delegation.id);
                      setForwardResources(delegation.scope.allowedResources.join(", "));
                    }}
                    size="sm"
                    type="button"
                    variant="ghost"
                  >
                    <Forward className="mr-1.5 size-3.5" />
                    {t("Forward with origin")}
                  </Button>
                )}
              </div>

              {forwardingId === delegation.id && (
                <div
                  className="space-y-2 rounded-lg border border-dashed border-border bg-background p-3"
                  data-forward-delegation-card={delegation.id}
                >
                  <div className="text-xs font-medium text-foreground">
                    {t("Origin-preserving forward (immutable origin: {origin})", {
                      origin: delegation.originInitiatorUserId,
                    })}
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <Input
                      onChange={(e) => setForwardAssignee(e.target.value)}
                      placeholder={t("Forward to colleague user ID")}
                      value={forwardAssignee}
                    />
                    <Input
                      onChange={(e) => setForwardPurpose(e.target.value)}
                      placeholder={t("Sub-delegation purpose")}
                      value={forwardPurpose}
                    />
                    <Input
                      onChange={(e) => setForwardResources(e.target.value)}
                      placeholder={t("Subset of allowed scope resources")}
                      value={forwardResources}
                    />
                    <Input
                      onChange={(e) => setForwardDueAt(e.target.value)}
                      placeholder={t("Due date (optional)")}
                      value={forwardDueAt}
                    />
                  </div>
                  <Input
                    onChange={(e) => setForwardDeliverable(e.target.value)}
                    placeholder={t("Expected sub-deliverable")}
                    value={forwardDeliverable}
                  />
                  <Button
                    disabled={loading}
                    onClick={() => void handleForward(delegation)}
                    size="sm"
                    type="button"
                  >
                    {t("Submit origin-preserving forward")}
                  </Button>
                </div>
              )}
            </div>
          ))}

          {inboundActive.length > 0 && (
            <div className="space-y-3 pt-2">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-foreground-secondary">
                {t("Active accepted delegations")} ({inboundActive.length})
              </h4>
              {inboundActive.map((delegation) => (
                <div
                  key={delegation.id}
                  className="space-y-3 rounded-xl border border-border bg-muted/20 p-4"
                  data-inbound-active-card={delegation.id}
                >
                  <div>
                    <div className="font-semibold text-foreground">{delegation.purpose}</div>
                    <div className="text-xs text-foreground-secondary">
                      {t("Origin initiator")}: {delegation.originInitiatorUserId} · {t("Project")}:{" "}
                      {delegation.costCenterOrProject} · {delegation.status}
                    </div>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <Input
                      onChange={(e) =>
                        setDeliverySummaryById((prev) => ({
                          ...prev,
                          [delegation.id]: e.target.value,
                        }))
                      }
                      placeholder={t("Sanitized delivery summary (allow-listed only)")}
                      value={deliverySummaryById[delegation.id] ?? ""}
                    />
                    <Input
                      onChange={(e) =>
                        setDeliveryGapsById((prev) => ({
                          ...prev,
                          [delegation.id]: e.target.value,
                        }))
                      }
                      placeholder={t("Uncovered gaps (optional, comma-separated)")}
                      value={deliveryGapsById[delegation.id] ?? ""}
                    />
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      disabled={loading}
                      onClick={() => void handleSubmitDelivery(delegation)}
                      size="sm"
                      type="button"
                    >
                      <Check className="mr-1.5 size-3.5" />
                      {t("Submit sanitized delivery")}
                    </Button>
                    {delegation.scope.allowForwarding !== false && (
                      <Button
                        disabled={loading}
                        onClick={() => {
                          setForwardingId(forwardingId === delegation.id ? null : delegation.id);
                          setForwardResources(delegation.scope.allowedResources.join(", "));
                        }}
                        size="sm"
                        type="button"
                        variant="outline"
                      >
                        <Forward className="mr-1.5 size-3.5" />
                        {t("Forward with origin")}
                      </Button>
                    )}
                  </div>
                  {forwardingId === delegation.id && (
                    <div
                      className="space-y-2 rounded-lg border border-dashed border-border bg-background p-3"
                      data-forward-delegation-card={delegation.id}
                    >
                      <div className="text-xs font-medium text-foreground">
                        {t("Origin-preserving forward (immutable origin: {origin})", {
                          origin: delegation.originInitiatorUserId,
                        })}
                      </div>
                      <div className="grid gap-2 sm:grid-cols-2">
                        <Input
                          onChange={(e) => setForwardAssignee(e.target.value)}
                          placeholder={t("Forward to colleague user ID")}
                          value={forwardAssignee}
                        />
                        <Input
                          onChange={(e) => setForwardPurpose(e.target.value)}
                          placeholder={t("Sub-delegation purpose")}
                          value={forwardPurpose}
                        />
                        <Input
                          onChange={(e) => setForwardResources(e.target.value)}
                          placeholder={t("Subset of allowed scope resources")}
                          value={forwardResources}
                        />
                        <Input
                          onChange={(e) => setForwardDueAt(e.target.value)}
                          placeholder={t("Due date (optional)")}
                          value={forwardDueAt}
                        />
                      </div>
                      <Input
                        onChange={(e) => setForwardDeliverable(e.target.value)}
                        placeholder={t("Expected sub-deliverable")}
                        value={forwardDeliverable}
                      />
                      <Button
                        disabled={loading}
                        onClick={() => void handleForward(delegation)}
                        size="sm"
                        type="button"
                      >
                        {t("Submit origin-preserving forward")}
                      </Button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          <div className="space-y-3 pt-2">
            <h4 className="text-xs font-semibold uppercase tracking-wide text-foreground-secondary">
              {t("Delegation review & handover status")} ({reviewableDelegations.length})
            </h4>
            {reviewableDelegations.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-foreground-secondary">
                {t("No outbound or delivered delegations to review.")}
              </div>
            ) : (
              reviewableDelegations.map((delegation) => (
                <EnterpriseDelegationReviewCard
                  key={delegation.id}
                  client={client}
                  delegation={delegation}
                  onUpdated={(updated) =>
                    setDelegations((prev) =>
                      prev.map((row) => (row.id === updated.id ? updated : row))
                    )
                  }
                  spaceKind={spaceKind}
                />
              ))
            )}
          </div>
        </div>
      )}

      {tab === "channels" && (
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <p className="text-xs text-foreground-secondary">
              {t("Enterprise channels sync by cursor without waking other employees' Bots.")}
            </p>
            <Button
              disabled={loading}
              onClick={() => void loadChannels()}
              size="sm"
              type="button"
              variant="outline"
            >
              <RefreshCw className="mr-1.5 size-3.5" />
              {t("Refresh channels")}
            </Button>
          </div>
          {channels.length === 0 ? (
            <div className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-foreground-secondary">
              {t("No enterprise channels projected yet.")}
            </div>
          ) : (
            channels.map((channel) => (
              <div
                key={channel.hubChannelId}
                className="flex items-center justify-between gap-3 rounded-lg border border-border p-3"
                data-enterprise-channel-row={channel.hubChannelId}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-medium text-foreground">{channel.name}</span>
                    <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[11px] font-medium text-primary">
                      {t("Enterprise channel")}
                    </span>
                    <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-foreground-secondary">
                      {channel.memberRole}
                    </span>
                  </div>
                  <p className="text-xs text-foreground-secondary">
                    {t("Cursor #{seq} · Visible from #{from}", {
                      seq: channel.lastSyncedSequence,
                      from: channel.historyVisibleFromSeq,
                    })}
                    {channel.revoked ? ` · ${t("Revoked")}` : ""}
                  </p>
                </div>
                <Button
                  disabled={loading || channel.revoked}
                  onClick={() =>
                    void client.syncChannel(channel.hubChannelId).then(() => loadChannels())
                  }
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {t("Sync now")}
                </Button>
              </div>
            ))
          )}
        </div>
      )}

      {tab === "rules" && (
        <div className="space-y-4">
          <div className="space-y-2 rounded-xl border border-border p-4">
            <h4 className="font-semibold text-foreground">{t("Low-risk auto-accept rules")}</h4>
            <p className="text-xs text-foreground-secondary">
              {t("Only low-risk delegations matching both your sender and project allow-lists can auto-accept.")}
            </p>
            <div className="grid gap-2 sm:grid-cols-3">
              <Input
                onChange={(e) => setRuleName(e.target.value)}
                placeholder={t("Rule name")}
                value={ruleName}
              />
              <Input
                onChange={(e) => setRuleSenders(e.target.value)}
                placeholder={t("Allowed sender user IDs")}
                value={ruleSenders}
              />
              <Input
                onChange={(e) => setRuleProjects(e.target.value)}
                placeholder={t("Allowed project IDs")}
                value={ruleProjects}
              />
            </div>
            <div className="flex items-center justify-between">
              <label className="flex items-center gap-2 text-xs">
                <input
                  checked={ruleEnabled}
                  onChange={(e) => setRuleEnabled(e.target.checked)}
                  type="checkbox"
                />
                {t("Enable rule immediately")}
              </label>
              <Button disabled={loading} onClick={() => void handleSaveRule()} size="sm" type="button">
                {t("Save rule")}
              </Button>
            </div>
          </div>

          <div className="space-y-2">
            {rules.map((rule) => (
              <div
                key={rule.id}
                className="flex items-center justify-between gap-2 rounded-lg border border-border p-3"
              >
                <div className="min-w-0">
                  <div className="font-medium text-foreground">{rule.name}</div>
                  <p className="text-xs text-foreground-secondary">
                    {t("Senders")}: {rule.allowedSenderUserIds.join(", ") || "-"} · {t("Projects")}:{" "}
                    {rule.allowedProjectIds.join(", ") || "-"}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <Button
                    disabled={loading}
                    onClick={() => void handleToggleRule(rule)}
                    size="sm"
                    type="button"
                    variant={rule.enabled ? "secondary" : "outline"}
                  >
                    {rule.enabled ? t("Enabled") : t("Disabled")}
                  </Button>
                  <Button
                    disabled={loading}
                    onClick={() => void client.deleteAutoAcceptRule(rule.id).then(() => loadRules())}
                    size="icon-sm"
                    type="button"
                    variant="ghost"
                  >
                    <Trash2 className="size-4" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
