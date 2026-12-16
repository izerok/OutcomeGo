import { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  Ban,
  Bot,
  CheckCircle2,
  FileWarning,
  Layers,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Upload,
  Workflow,
} from "lucide-react";
import {
  validateWorkflowReauthInput,
  type EnterpriseTemplateCatalogItem,
  type EnterpriseTemplateClient,
  type EnterpriseTemplateExportPreviewResult,
  type EnterpriseTemplateKind,
  type EnterpriseTemplatePoliciesResponse,
} from "@outcomego/client-core/enterprise-template-client";
import type { SpaceKind } from "@outcomego/contracts/space-access";
import type {
  RoleSlotSpec,
  WorkflowReauthInput,
  WorkflowRoleAssignmentInput,
} from "@outcomego/contracts/workflow-template";
import { useI18n } from "../../../lib/i18n";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";

export interface EnterpriseTemplateCenterProps {
  spaceKind: SpaceKind;
  enterpriseName?: string | null;
  currentUserId?: string;
  client: EnterpriseTemplateClient;
}

type TemplateTab = "catalog" | "export";

export const buildInitialWorkflowReauth = (
  ownerId: string,
  slots: readonly RoleSlotSpec[] = [],
  requiredPlugins: ReadonlyArray<{ pluginId: string }> = []
): WorkflowReauthInput => ({
  ownerId,
  roleAssignments: slots.map((slot) => ({
    slotKey: slot.slotKey,
    assigneeType: slot.collaborationMode === "cross_employee_delegation" ? "colleague_delegation" : "self_human",
    botId: null,
    userId: slot.collaborationMode === "cross_employee_delegation" ? "" : ownerId,
  })),
  pluginGrants: requiredPlugins.map((plugin) => ({
    pluginId: plugin.pluginId,
    approved: false,
  })),
  environmentId: "",
  chargebackProjectId: "",
  approvalConfirmed: false,
  recurrence: null,
});

/**
 * Enterprise role & Outcome workflow template center (Spec 017.7 Task 3.1).
 * Strictly hidden in personal spaces; contains ZERO model selectors, provider names, prices, or budgets.
 */
export function EnterpriseTemplateCenter({
  spaceKind,
  enterpriseName,
  currentUserId = "",
  client,
}: EnterpriseTemplateCenterProps) {
  const { t } = useI18n();
  const [tab, setTab] = useState<TemplateTab>("catalog");
  const [kindFilter, setKindFilter] = useState<"all" | EnterpriseTemplateKind>("all");
  const [query, setQuery] = useState("");
  const [templates, setTemplates] = useState<EnterpriseTemplateCatalogItem[]>([]);
  const [policies, setPolicies] = useState<EnterpriseTemplatePoliciesResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Bot import state
  const [botNameOverrides, setBotNameOverrides] = useState<Record<string, string>>({});

  // Outcome workflow reauthorization wizard state
  const [reauthTemplate, setReauthTemplate] = useState<EnterpriseTemplateCatalogItem | null>(null);
  const [reauth, setReauth] = useState<WorkflowReauthInput>(() =>
    buildInitialWorkflowReauth(currentUserId)
  );

  // Export & deterministic sanitization state
  const [exportSourceType, setExportSourceType] = useState<"bot" | "outcome">("bot");
  const [exportSourceId, setExportSourceId] = useState("");
  const [audienceHint, setAudienceHint] = useState("");
  const [preview, setPreview] = useState<EnterpriseTemplateExportPreviewResult | null>(null);
  const [acknowledgedItems, setAcknowledgedItems] = useState<Record<string, boolean>>({});
  const [exportConfirmed, setExportConfirmed] = useState(false);

  const loadCatalog = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [catalogRes, policiesRes] = await Promise.all([
        client.listCatalog({
          kind: kindFilter === "all" ? undefined : kindFilter,
          query: query.trim() || undefined,
        }),
        client.listPolicyDirectives().catch(() => null),
      ]);
      setTemplates(catalogRes.templates);
      setPolicies(policiesRes);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Could not load enterprise template catalog."));
    } finally {
      setLoading(false);
    }
  }, [client, kindFilter, query, t]);

  useEffect(() => {
    if (spaceKind !== "enterprise") return;
    if (tab === "catalog") void loadCatalog();
  }, [loadCatalog, spaceKind, tab]);

  const reauthValidation = useMemo(() => {
    if (!reauthTemplate) return { valid: false, missingFields: [] as string[] };
    return validateWorkflowReauthInput(
      reauth,
      reauthTemplate.roleSlots ?? [],
      (reauthTemplate.requiredPlugins ?? []).map((plugin) => plugin.pluginId)
    );
  }, [reauth, reauthTemplate]);

  const pausedEntities = useMemo(
    () =>
      (policies?.affectedEntities ?? []).filter(
        (entity) =>
          entity.policyStatus === "paused_by_policy" || entity.policyStatus === "paused_by_auth"
      ),
    [policies]
  );

  if (spaceKind !== "enterprise") return null;

  const openReauthWizard = (item: EnterpriseTemplateCatalogItem) => {
    setReauthTemplate(item);
    setReauth(buildInitialWorkflowReauth(currentUserId, item.roleSlots, item.requiredPlugins));
    setError(null);
    setNotice(null);
  };

  const handleImportBot = async (item: EnterpriseTemplateCatalogItem) => {
    if (item.status === "revoked") return;
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      const result = await client.importBotTemplate(item.templateId, {
        clientRequestId: crypto.randomUUID(),
        templateVersion: item.latestVersion,
        botNameOverride: botNameOverrides[item.templateId]?.trim() || undefined,
      });
      setNotice(
        t("Imported independent Bot ({botId}). Personal model bindings were stripped automatically.", {
          botId: result.botId,
        })
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Failed to import enterprise Bot template."));
    } finally {
      setLoading(false);
    }
  };

  const handleInstantiateWorkflow = async () => {
    if (!reauthTemplate) return;
    if (!reauthValidation.valid) {
      setError(
        t("Complete all required reauthorization fields before instantiating: {fields}", {
          fields: reauthValidation.missingFields.join(", "),
        })
      );
      return;
    }
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      const result = await client.instantiateOutcomeTemplate(reauthTemplate.templateId, {
        clientRequestId: crypto.randomUUID(),
        templateVersion: reauthTemplate.latestVersion,
        reauthorization: reauth,
      });
      setNotice(
        t("Created new Outcome ({outcomeId}) with {count} pending cross-employee delegations.", {
          outcomeId: result.outcomeId,
          count: result.pendingDelegations.length,
        })
      );
      setReauthTemplate(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Failed to instantiate workflow template."));
    } finally {
      setLoading(false);
    }
  };

  const handlePreviewExport = async () => {
    if (!exportSourceId.trim()) {
      setError(t("Enter a Bot or accepted Outcome ID to preview export."));
      return;
    }
    setLoading(true);
    setError(null);
    setNotice(null);
    try {
      const result = await client.previewExport({
        sourceType: exportSourceType,
        sourceId: exportSourceId.trim(),
      });
      setPreview(result);
      setAcknowledgedItems({});
      setExportConfirmed(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Export sanitization preview failed."));
    } finally {
      setLoading(false);
    }
  };

  const allWarningsAcknowledged =
    !preview ||
    preview.sanitizationReport.warnings.every(
      (issue) => acknowledgedItems[`${issue.code}:${issue.fieldPath}`]
    );
  const canSubmitExport = Boolean(
    preview &&
      preview.draft &&
      preview.canSubmit &&
      preview.sanitizationReport.blockers.length === 0 &&
      allWarningsAcknowledged &&
      exportConfirmed
  );

  const handleSubmitExport = async () => {
    if (!preview || !preview.draft || !canSubmitExport) return;
    setLoading(true);
    setError(null);
    try {
      const res = await client.submitForReview({
        clientRequestId: crypto.randomUUID(),
        sourceType: exportSourceType,
        sourceId: exportSourceId.trim(),
        confirmedDraft: preview.draft,
        audienceHint: audienceHint.trim() || undefined,
      });
      setNotice(
        t("Submitted template for enterprise review ({submissionId}).", {
          submissionId: res.submissionId,
        })
      );
      setPreview(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("Failed to submit template for review."));
    } finally {
      setLoading(false);
    }
  };

  const updateSlotAssignment = (
    slotKey: string,
    patch: Partial<WorkflowRoleAssignmentInput>
  ) => {
    setReauth((prev) => ({
      ...prev,
      roleAssignments: prev.roleAssignments.map((entry) =>
        entry.slotKey === slotKey ? { ...entry, ...patch } : entry
      ),
    }));
  };

  return (
    <div className="flex flex-col gap-4 text-sm" data-enterprise-template-center="true">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
        <div className="flex items-center gap-2">
          <Layers className="size-4 text-primary" />
          <div>
            <h3 className="font-semibold text-foreground">{t("Enterprise templates")}</h3>
            <p className="text-xs text-foreground-secondary">
              {enterpriseName ? `${enterpriseName} · ` : ""}
              {t("Role templates and Outcome workflow reuse managed by enterprise Hub")}
            </p>
          </div>
        </div>
        <div className="flex gap-1.5">
          <Button
            onClick={() => setTab("catalog")}
            size="sm"
            type="button"
            variant={tab === "catalog" ? "default" : "outline"}
          >
            <Workflow className="mr-1.5 size-3.5" />
            {t("Template catalog")}
          </Button>
          <Button
            onClick={() => setTab("export")}
            size="sm"
            type="button"
            variant={tab === "export" ? "default" : "outline"}
          >
            <Upload className="mr-1.5 size-3.5" />
            {t("Sanitized export")}
          </Button>
        </div>
      </div>

      {pausedEntities.length > 0 && (
        <div
          className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-900 dark:text-amber-200"
          data-mandatory-policy-banner="true"
          role="alert"
        >
          <ShieldAlert className="mt-0.5 size-4 shrink-0" />
          <div className="space-y-1">
            <div className="font-semibold">
              {t("Mandatory enterprise policy update paused {count} template-derived item(s)", {
                count: pausedEntities.length,
              })}
            </div>
            <p>
              {t("Active plans and personal memory were preserved. Complete policy review and reauthorization before resuming.")}
            </p>
          </div>
        </div>
      )}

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

      {tab === "catalog" && (
        <div className="space-y-4">
          <div className="flex flex-wrap gap-2">
            <Input
              className="min-w-[180px] flex-1"
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t("Search approved enterprise templates")}
              value={query}
            />
            {(
              [
                ["all", t("All")],
                ["enterprise_bot", t("Role templates")],
                ["outcome_workflow", t("Workflow templates")],
              ] as const
            ).map(([value, label]) => (
              <Button
                key={value}
                onClick={() => setKindFilter(value)}
                size="sm"
                type="button"
                variant={kindFilter === value ? "secondary" : "outline"}
              >
                {label}
              </Button>
            ))}
            <Button disabled={loading} onClick={() => void loadCatalog()} size="sm" type="button" variant="ghost">
              <RefreshCw className="size-3.5" />
            </Button>
          </div>

          <div className="space-y-3">
            {templates.length === 0 ? (
              <div className="rounded-lg border border-dashed border-border p-4 text-center text-xs text-foreground-secondary">
                {loading ? t("Loading…") : t("No approved enterprise templates available.")}
              </div>
            ) : (
              templates.map((item) => {
                const revoked = item.status === "revoked";
                return (
                  <div
                    key={item.templateId}
                    className="space-y-2.5 rounded-xl border border-border p-4"
                    data-enterprise-template-card={item.templateId}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-2">
                          {item.templateKind === "enterprise_bot" ? (
                            <Bot className="size-4 text-primary" />
                          ) : (
                            <Workflow className="size-4 text-primary" />
                          )}
                          <span className="font-semibold text-foreground">{item.title}</span>
                          <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-foreground-secondary">
                            v{item.latestVersion}
                          </span>
                          {item.audienceLabel && (
                            <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[11px] text-primary">
                              {item.audienceLabel}
                            </span>
                          )}
                        </div>
                        <p className="mt-1 text-xs text-foreground-secondary">{item.summary}</p>
                      </div>
                    </div>

                    {item.hasNewerVersion && !revoked && (
                      <div
                        className="flex items-center gap-1.5 rounded-md bg-sky-500/10 px-2.5 py-1.5 text-xs text-sky-900 dark:text-sky-200"
                        data-template-update-banner="true"
                      >
                        <Sparkles className="size-3.5 shrink-0" />
                        {t("New version available for new creations only; active plans and personal memory stay unchanged.")}
                      </div>
                    )}

                    {revoked && (
                      <div
                        className="flex items-center gap-1.5 rounded-md bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
                        data-template-revoked-banner="true"
                      >
                        <Ban className="size-3.5 shrink-0" />
                        {t("This template has been revoked by enterprise policy and cannot be imported.")}
                        {item.revokedReason ? ` (${item.revokedReason})` : ""}
                      </div>
                    )}

                    {item.capabilityHints.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {item.capabilityHints.map((hint) => (
                          <span
                            key={hint}
                            className="rounded-full bg-muted px-2 py-0.5 text-[11px] text-foreground-secondary"
                          >
                            {hint}
                          </span>
                        ))}
                      </div>
                    )}

                    {item.templateKind === "enterprise_bot" ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <Input
                          className="max-w-xs"
                          disabled={revoked}
                          onChange={(e) =>
                            setBotNameOverrides((prev) => ({
                              ...prev,
                              [item.templateId]: e.target.value,
                            }))
                          }
                          placeholder={t("Custom Bot name (optional)")}
                          value={botNameOverrides[item.templateId] ?? ""}
                        />
                        <Button
                          disabled={loading || revoked}
                          onClick={() => void handleImportBot(item)}
                          size="sm"
                          type="button"
                        >
                          {t("Import independent Bot")}
                        </Button>
                      </div>
                    ) : (
                      <Button
                        disabled={loading || revoked}
                        onClick={() => openReauthWizard(item)}
                        size="sm"
                        type="button"
                      >
                        {t("Configure reauthorization & create Outcome")}
                      </Button>
                    )}
                  </div>
                );
              })
            )}
          </div>

          {reauthTemplate && (
            <div
              className="space-y-3 rounded-xl border border-primary/40 bg-muted/20 p-4"
              data-workflow-reauth-wizard="true"
            >
              <div>
                <h4 className="font-semibold text-foreground">
                  {t("Outcome workflow reauthorization wizard")}: {reauthTemplate.title}
                </h4>
                <p className="text-xs text-foreground-secondary">
                  {t("Confirm owner, role slots, plugin/data grants, execution environment, chargeback project, and approvals. Enterprise model routing is managed centrally by Hub.")}
                </p>
              </div>

              <div className="grid gap-2 sm:grid-cols-3">
                <Input
                  onChange={(e) => setReauth((prev) => ({ ...prev, ownerId: e.target.value }))}
                  placeholder={t("Outcome owner ID")}
                  value={reauth.ownerId}
                />
                <Input
                  onChange={(e) =>
                    setReauth((prev) => ({ ...prev, chargebackProjectId: e.target.value }))
                  }
                  placeholder={t("Chargeback department or project")}
                  value={reauth.chargebackProjectId}
                />
                <Input
                  onChange={(e) =>
                    setReauth((prev) => ({ ...prev, environmentId: e.target.value }))
                  }
                  placeholder={t("Approved execution environment ID")}
                  value={reauth.environmentId}
                />
              </div>

              {(reauthTemplate.roleSlots ?? []).length > 0 && (
                <div className="space-y-2">
                  <div className="text-xs font-medium text-foreground">{t("Role slots")}</div>
                  {(reauthTemplate.roleSlots ?? []).map((slot) => {
                    const current = reauth.roleAssignments.find((a) => a.slotKey === slot.slotKey);
                    return (
                      <div
                        key={slot.slotKey}
                        className="grid gap-2 rounded-lg border border-border bg-background p-2.5 sm:grid-cols-3"
                      >
                        <div className="text-xs">
                          <div className="font-medium text-foreground">{slot.roleName}</div>
                          <div className="text-foreground-secondary">{slot.slotKey}</div>
                        </div>
                        <select
                          className="rounded border border-input bg-background px-2 py-1 text-xs"
                          onChange={(e) =>
                            updateSlotAssignment(slot.slotKey, {
                              assigneeType: e.target.value as WorkflowRoleAssignmentInput["assigneeType"],
                            })
                          }
                          value={current?.assigneeType ?? "self_human"}
                        >
                          <option value="self_human">{t("Handle myself")}</option>
                          <option value="self_bot">{t("My enterprise Bot")}</option>
                          <option value="colleague_delegation">
                            {t("Cross-employee delegation (requires confirmation)")}
                          </option>
                        </select>
                        <Input
                          onChange={(e) =>
                            updateSlotAssignment(
                              slot.slotKey,
                              current?.assigneeType === "self_bot"
                                ? { botId: e.target.value }
                                : { userId: e.target.value }
                            )
                          }
                          placeholder={
                            current?.assigneeType === "self_bot"
                              ? t("Your Bot ID")
                              : t("Participant user ID")
                          }
                          value={
                            current?.assigneeType === "self_bot"
                              ? (current?.botId ?? "")
                              : (current?.userId ?? "")
                          }
                        />
                      </div>
                    );
                  })}
                </div>
              )}

              {(reauthTemplate.requiredPlugins ?? []).length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-foreground">
                    {t("Data & plugin grants (no inherited authorization)")}
                  </div>
                  {(reauthTemplate.requiredPlugins ?? []).map((plugin) => {
                    const grant = reauth.pluginGrants.find((g) => g.pluginId === plugin.pluginId);
                    return (
                      <label
                        key={plugin.pluginId}
                        className="flex items-center gap-2 rounded border border-border bg-background px-2.5 py-1.5 text-xs"
                      >
                        <input
                          checked={Boolean(grant?.approved)}
                          onChange={(e) =>
                            setReauth((prev) => ({
                              ...prev,
                              pluginGrants: prev.pluginGrants.map((item) =>
                                item.pluginId === plugin.pluginId
                                  ? { ...item, approved: e.target.checked }
                                  : item
                              ),
                            }))
                          }
                          type="checkbox"
                        />
                        <span>
                          {plugin.pluginId}
                          {plugin.scopeHint ? ` — ${plugin.scopeHint}` : ""}
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}

              <label className="flex items-start gap-2 rounded-lg border border-border bg-background p-2.5 text-xs">
                <input
                  checked={reauth.approvalConfirmed}
                  className="mt-0.5"
                  onChange={(e) =>
                    setReauth((prev) => ({ ...prev, approvalConfirmed: e.target.checked }))
                  }
                  type="checkbox"
                />
                <span>
                  {t("I confirm all approval gates will be re-evaluated for this new Outcome without inheriting historical approvals.")}
                </span>
              </label>

              {!reauthValidation.valid && (
                <div
                  className="rounded-md bg-amber-500/10 px-2.5 py-1.5 text-xs text-amber-900 dark:text-amber-200"
                  data-reauth-missing={reauthValidation.missingFields.join(",")}
                >
                  {t("Missing required reauthorization items")}:{" "}
                  {reauthValidation.missingFields.join(", ")}
                </div>
              )}

              <div className="flex justify-end gap-2">
                <Button
                  onClick={() => setReauthTemplate(null)}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {t("Cancel")}
                </Button>
                <Button
                  disabled={loading || !reauthValidation.valid}
                  onClick={() => void handleInstantiateWorkflow()}
                  size="sm"
                  type="button"
                >
                  <CheckCircle2 className="mr-1.5 size-3.5" />
                  {t("Create Outcome from template")}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {tab === "export" && (
        <div className="space-y-4">
          <div className="flex flex-wrap gap-2">
            <select
              className="rounded-md border border-input bg-background px-2.5 py-1.5 text-xs"
              onChange={(e) => setExportSourceType(e.target.value as "bot" | "outcome")}
              value={exportSourceType}
            >
              <option value="bot">{t("Enterprise Bot")}</option>
              <option value="outcome">{t("Accepted Outcome")}</option>
            </select>
            <Input
              className="min-w-[200px] flex-1"
              onChange={(e) => setExportSourceId(e.target.value)}
              placeholder={t("Source Bot ID or accepted Outcome ID")}
              value={exportSourceId}
            />
            <Input
              className="w-44"
              onChange={(e) => setAudienceHint(e.target.value)}
              placeholder={t("Target audience (optional)")}
              value={audienceHint}
            />
            <Button disabled={loading} onClick={() => void handlePreviewExport()} size="sm" type="button">
              {t("Run sanitization scan")}
            </Button>
          </div>

          {preview && (
            <div className="space-y-3 rounded-xl border border-border p-4" data-sanitization-report="true">
              <div className="flex items-center justify-between">
                <h4 className="font-semibold text-foreground">{t("Deterministic sanitization report")}</h4>
                <span className="text-xs text-foreground-secondary">
                  {preview.canSubmit ? t("Ready after confirmation") : t("Blocked by findings")}
                </span>
              </div>

              {preview.sanitizationReport.strippedFields.length > 0 && (
                <div className="rounded-lg bg-muted/40 p-2.5 text-xs">
                  <div className="font-medium text-foreground">{t("Automatically stripped fields")}</div>
                  <p className="mt-1 text-foreground-secondary">
                    {preview.sanitizationReport.strippedFields.join(", ")}
                  </p>
                </div>
              )}

              {preview.sanitizationReport.blockers.length > 0 && (
                <div
                  className="space-y-1.5 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive"
                  data-sanitization-blockers="true"
                >
                  <div className="flex items-center gap-1.5 font-semibold">
                    <FileWarning className="size-4" />
                    {t("Blocking findings — must resolve before submitting")}
                  </div>
                  <ul className="list-disc pl-4">
                    {preview.sanitizationReport.blockers.map((issue) => (
                      <li key={`${issue.code}:${issue.fieldPath}`}>
                        {issue.fieldPath}: {issue.message}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {preview.sanitizationReport.warnings.length > 0 && (
                <div className="space-y-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs">
                  <div className="flex items-center gap-1.5 font-semibold text-amber-900 dark:text-amber-200">
                    <AlertTriangle className="size-3.5" />
                    {t("Confirm each warning before submitting")}
                  </div>
                  {preview.sanitizationReport.warnings.map((issue) => {
                    const key = `${issue.code}:${issue.fieldPath}`;
                    return (
                      <label key={key} className="flex items-start gap-2">
                        <input
                          checked={Boolean(acknowledgedItems[key])}
                          className="mt-0.5"
                          onChange={(e) =>
                            setAcknowledgedItems((prev) => ({
                              ...prev,
                              [key]: e.target.checked,
                            }))
                          }
                          type="checkbox"
                        />
                        <span>
                          {issue.fieldPath}: {issue.message}
                        </span>
                      </label>
                    );
                  })}
                </div>
              )}

              <label className="flex items-start gap-2 rounded-lg border border-border p-2.5 text-xs">
                <input
                  checked={exportConfirmed}
                  className="mt-0.5"
                  onChange={(e) => setExportConfirmed(e.target.checked)}
                  type="checkbox"
                />
                <span>
                  {t("I reviewed the sanitized draft and confirm no private chats, credentials, or confidential client identifiers remain.")}
                </span>
              </label>

              <div className="flex justify-end">
                <Button
                  disabled={loading || !canSubmitExport}
                  onClick={() => void handleSubmitExport()}
                  size="sm"
                  type="button"
                >
                  {t("Submit to enterprise Hub review")}
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
