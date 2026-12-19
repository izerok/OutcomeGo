import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  FileText,
  FileWarning,
  Lock,
  Plus,
  RefreshCw,
  Trash2,
  Upload,
} from "lucide-react";
import type {
  EnterpriseAssetCatalogItem,
  EnterpriseKnowledgeFileRef,
  EnterpriseTemplateClient,
  EnterpriseTemplateExportPreviewResult,
  EnterpriseTemplatePermissionsView,
} from "@outcomego/client-core/enterprise-template-client";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import type { OwnedBotOption } from "./EnterpriseSkillsTab";

export interface LocalSkillOption {
  id: string;
  slug: string;
  name: string;
  description: string;
  body: string;
  files?: Record<string, string>;
}

export interface TemplateSubmissionWizardTabProps {
  client: EnterpriseTemplateClient;
  permissions: EnterpriseTemplatePermissionsView | null;
  ownedBots?: readonly OwnedBotOption[];
  listLocalSkills?: () => Promise<LocalSkillOption[]>;
  onNotice: (msg: string | null) => void;
  onError: (msg: string | null) => void;
  onSubmitted?: () => void;
}

interface EmbeddedSkillDraft {
  sourceLocalSlug?: string;
  slug?: string;
  name: string;
  description: string;
  body: string;
  supportingFiles?: Record<string, string>;
}

export function TemplateSubmissionWizardTab({
  client,
  permissions,
  ownedBots = [],
  listLocalSkills,
  onNotice,
  onError,
  onSubmitted,
}: TemplateSubmissionWizardTabProps) {
  const [templateType, setTemplateType] = useState<"bot" | "outcome">("bot");
  const [sourceMode, setSourceMode] = useState<"blank" | "existing">("existing");
  const [sourceId, setSourceId] = useState("");
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [instructions, setInstructions] = useState("");
  const [audienceScopeType, setAudienceScopeType] = useState<"ENTERPRISE" | "DEPARTMENT" | "PROJECT">("ENTERPRISE");
  const [changeSummary, setChangeSummary] = useState("");

  // Assets from Hub (strictly admitted MCP/plugins, skills, knowledge) & local created skills
  const [admittedAssets, setAdmittedAssets] = useState<EnterpriseAssetCatalogItem[]>([]);
  const [localSkills, setLocalSkills] = useState<LocalSkillOption[]>([]);
  const [loadingLocalSkills, setLoadingLocalSkills] = useState(false);
  const [selectedPluginKeys, setSelectedPluginKeys] = useState<string[]>([]);
  const [selectedSkillRefKeys, setSelectedSkillRefKeys] = useState<string[]>([]);
  const [selectedKnowledgeRefKeys, setSelectedKnowledgeRefKeys] = useState<string[]>([]);
  const [embeddedSkills, setEmbeddedSkills] = useState<EmbeddedSkillDraft[]>([]);
  const [uploadedFiles, setUploadedFiles] = useState<EnterpriseKnowledgeFileRef[]>([]);

  // Export preview & confirm
  const [preview, setPreview] = useState<EnterpriseTemplateExportPreviewResult | null>(null);
  const [acknowledgedWarnings, setAcknowledgedWarnings] = useState<Record<string, boolean>>({});
  const [confirmedDeclaration, setConfirmedDeclaration] = useState(false);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);

  const loadAssets = useCallback(async () => {
    try {
      const res = await client.listAssets({});
      setAdmittedAssets(res.items ?? []);
    } catch {
      /* Ignore asset preload errors; user can retry or see notice on submit. */
    }
  }, [client]);

  const loadLocalSkills = useCallback(async () => {
    if (!listLocalSkills) return;
    setLoadingLocalSkills(true);
    try {
      const items = await listLocalSkills();
      setLocalSkills(items ?? []);
    } catch {
      /* Ignore local skill preload errors. */
    } finally {
      setLoadingLocalSkills(false);
    }
  }, [listLocalSkills]);

  useEffect(() => {
    if (permissions?.canSubmitTemplate) {
      void loadAssets();
      void loadLocalSkills();
    }
  }, [loadAssets, loadLocalSkills, permissions?.canSubmitTemplate]);

  if (permissions && !permissions.canSubmitTemplate) {
    return (
      <div
        className="flex flex-col items-center gap-2 rounded-xl border border-border bg-muted/20 p-6 text-center text-xs"
        data-submit-permission-blocked="true"
      >
        <Lock className="size-6 text-foreground-secondary" />
        <div className="font-semibold text-foreground">当前账号未开通企业模板提交权限</div>
        <p className="max-w-md text-foreground-secondary">
          {permissions.reason ||
            "请联系企业 Hub 管理员在「模板与知识资产 → 提交权限」中将您加入企业模板提交白名单。"}
        </p>
      </div>
    );
  }

  const mcpAndPlugins = admittedAssets.filter((a) => a.kind === "mcp" || a.kind === "plugin");
  const enterpriseSkills = admittedAssets.filter((a) => a.kind === "skill");
  const enterpriseKnowledge = admittedAssets.filter((a) => a.kind === "knowledge");

  const toggleKey = (list: string[], key: string, setter: (v: string[]) => void) => {
    setter(list.includes(key) ? list.filter((k) => k !== key) : [...list, key]);
  };

  const handleLoadFromExisting = async () => {
    if (!sourceId.trim()) {
      onError("请先选择一个企业机器人或输入已验收的 Outcome ID。");
      return;
    }
    setBusy(true);
    onError(null);
    onNotice(null);
    try {
      const res = await client.previewExport({
        sourceType: templateType,
        sourceId: sourceId.trim(),
      });
      setPreview(res);
      setAcknowledgedWarnings({});
      setConfirmedDeclaration(false);
      if (res.draft) {
        const draftRec = res.draft as unknown as Record<string, unknown>;
        const profile = (draftRec.profile as Record<string, unknown> | undefined) ?? {};
        setTitle(
          String(draftRec.title ?? profile.name ?? title ?? "").trim()
        );
        setSummary(
          String(draftRec.summary ?? profile.description ?? summary ?? "").trim()
        );
        if (typeof draftRec.instructions === "string") {
          setInstructions(draftRec.instructions);
        }
        if (Array.isArray(draftRec.skills)) {
          setEmbeddedSkills(
            draftRec.skills.map((s) => {
              const sr = s as Record<string, unknown>;
              return {
                name: String(sr.name ?? ""),
                description: String(sr.description ?? ""),
                body: String(sr.body ?? sr.content ?? ""),
              };
            })
          );
        }
      }
      onNotice("已导入脱敏初稿，您可以继续编辑指令、Skill、上传知识包文件或勾选企业允许的 MCP/插件。");
    } catch (err) {
      onError(err instanceof Error ? err.message : "脱敏扫描预览失败");
    } finally {
      setBusy(false);
    }
  };

  const handleUploadFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setUploading(true);
    onError(null);
    onNotice(null);
    try {
      const added: EnterpriseKnowledgeFileRef[] = [];
      for (const file of Array.from(fileList)) {
        const res = await client.uploadKnowledgeFile(file);
        added.push(res.file);
      }
      setUploadedFiles((prev) => [...prev, ...added]);
      onNotice(
        `已上传并转换为 Agent 友好格式：${added.map((f) => `${f.normalizedFilename} (${f.conversionMethod})`).join("、")}`
      );
    } catch (err) {
      onError(err instanceof Error ? err.message : "知识包文件上传失败");
    } finally {
      setUploading(false);
    }
  };

  const allWarningsAcked =
    !preview ||
    preview.sanitizationReport.warnings.every(
      (issue) => acknowledgedWarnings[`${issue.code}:${issue.fieldPath}`]
    );
  const hasBlockers = Boolean(preview && preview.sanitizationReport.blockers.length > 0);
  const hasValidEmbeddedSkill = embeddedSkills.some(
    (s) => s.name.trim().length > 0 && s.body.trim().length > 0
  );
  const hasTemplateContent = Boolean(
    instructions.trim().length > 0 ||
      summary.trim().length > 0 ||
      hasValidEmbeddedSkill ||
      selectedSkillRefKeys.length > 0 ||
      uploadedFiles.length > 0 ||
      selectedKnowledgeRefKeys.length > 0
  );
  const submitBlockReasons: string[] = [];
  if (title.trim().length === 0) submitBlockReasons.push("请填写「模板名称」");
  if (!hasTemplateContent) {
    submitBlockReasons.push("请填写岗位指令/说明，或至少配置 1 个 Skill / 知识包");
  }
  if (hasBlockers) submitBlockReasons.push("存在未解决的脱敏阻断项");
  if (!allWarningsAcked) submitBlockReasons.push("请先勾选确认脱敏初检中的全部提示");
  if (!confirmedDeclaration) submitBlockReasons.push("请勾选下方提交前确认声明");

  const canSubmit = Boolean(submitBlockReasons.length === 0 && !busy && !uploading);

  const handleSubmit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    onError(null);
    onNotice(null);
    try {
      const selectedPluginPayloads = selectedPluginKeys.map((key) => {
        const asset = mcpAndPlugins.find((a) => a.assetKey === key);
        return {
          ...(asset?.assetId ? { assetId: asset.assetId } : {}),
          assetKey: key,
          pluginId: key,
          kind: asset?.kind === "mcp" ? "mcp" : "plugin",
          required: true,
        };
      });

      const baseDraft = (preview?.draft as unknown as Record<string, unknown> | null) ?? {};
      const confirmedDraft: Record<string, unknown> = {
        ...baseDraft,
        schemaVersion: "1",
        templateKind: templateType === "bot" ? "enterprise_bot" : "outcome_workflow",
        title: title.trim(),
        summary: summary.trim() || title.trim(),
        profile: {
          name: title.trim(),
          title: title.trim(),
          description: summary.trim() || title.trim(),
        },
        instructions: instructions.trim() || summary.trim() || title.trim(),
        systemInstructions: instructions.trim() || summary.trim() || title.trim(),
        changeSummary: changeSummary.trim(),
        skills: embeddedSkills
          .filter((s) => s.name.trim() && s.body.trim())
          .map((s) => ({
            ...(s.slug ? { slug: s.slug } : {}),
            name: s.name.trim(),
            description: s.description.trim(),
            body: s.body.trim(),
            content: s.body.trim(),
            ...(s.supportingFiles && Object.keys(s.supportingFiles).length > 0
              ? { supportingFiles: s.supportingFiles }
              : {}),
          })),
        skillRefs: selectedSkillRefKeys.map((assetKey) => ({ assetKey, required: true })),
        requiredPlugins: selectedPluginPayloads,
        knowledgeRefs: selectedKnowledgeRefKeys.map((assetKey) => ({ assetKey, required: true })),
        knowledgeFileIds: uploadedFiles.map((f) => f.fileId),
      };

      const res = await client.submitForReview({
        clientRequestId: crypto.randomUUID(),
        sourceType: templateType,
        ...(sourceMode === "existing" && sourceId.trim() ? { sourceId: sourceId.trim() } : {}),
        confirmedDraft,
        audienceHint: { audienceScopeType },
      });

      onNotice(`已提交至企业 Hub 等待管理员审核（提交编号：${res.submissionId}）。`);
      setPreview(null);
      setUploadedFiles([]);
      setConfirmedDeclaration(false);
      onSubmitted?.();
    } catch (err) {
      onError(err instanceof Error ? err.message : "提交企业模板失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4 text-xs" data-template-submission-wizard="true">
      {/* Step 1: Source & basic info */}
      <div className="space-y-3 rounded-xl border border-border p-4">
        <div className="font-semibold text-foreground">1. 模板类型与起草来源</div>
        <div className="flex flex-wrap gap-2">
          <select
            className="rounded-md border border-input bg-background px-2.5 py-1.5"
            onChange={(e) => setTemplateType(e.target.value as "bot" | "outcome")}
            value={templateType}
          >
            <option value="bot">角色模板（创建独立机器人）</option>
            <option value="outcome">工作流模板（发起可复用 Outcome）</option>
          </select>
          <select
            className="rounded-md border border-input bg-background px-2.5 py-1.5"
            onChange={(e) => setSourceMode(e.target.value as "blank" | "existing")}
            value={sourceMode}
          >
            <option value="existing">从已有机器人 / 已验收 Outcome 导入初稿</option>
            <option value="blank">从空白表单直接起草</option>
          </select>
          <select
            className="rounded-md border border-input bg-background px-2.5 py-1.5"
            onChange={(e) =>
              setAudienceScopeType(e.target.value as "ENTERPRISE" | "DEPARTMENT" | "PROJECT")
            }
            value={audienceScopeType}
          >
            <option value="ENTERPRISE">建议范围：全企业</option>
            <option value="DEPARTMENT">建议范围：指定部门（由管理员审核确认）</option>
            <option value="PROJECT">建议范围：指定项目（由管理员审核确认）</option>
          </select>
        </div>

        {sourceMode === "existing" && (
          <div className="flex flex-wrap items-center gap-2">
            {templateType === "bot" && ownedBots.length > 0 ? (
              <select
                className="min-w-[220px] flex-1 rounded-md border border-input bg-background px-2.5 py-1.5"
                onChange={(e) => setSourceId(e.target.value)}
                value={sourceId}
              >
                <option value="">请选择要导出的企业机器人…</option>
                {ownedBots.map((bot) => (
                  <option key={bot.id} value={bot.id}>
                    {bot.name}
                  </option>
                ))}
              </select>
            ) : (
              <Input
                className="min-w-[220px] flex-1"
                onChange={(e) => setSourceId(e.target.value)}
                placeholder={
                  templateType === "bot" ? "输入企业机器人 ID" : "输入已验收的 Outcome ID"
                }
                value={sourceId}
              />
            )}
            <Button
              disabled={busy}
              onClick={() => void handleLoadFromExisting()}
              size="sm"
              type="button"
              variant="outline"
            >
              拉取并执行脱敏初检
            </Button>
          </div>
        )}

        <div className="grid gap-2 sm:grid-cols-2">
          <Input
            onChange={(e) => setTitle(e.target.value)}
            placeholder="模板名称（必填），例如：财务月度成本助理"
            value={title}
          />
          <Input
            onChange={(e) => setSummary(e.target.value)}
            placeholder="一句话用途说明"
            value={summary}
          />
        </div>
        <textarea
          className="w-full rounded-md border border-input bg-background p-2.5 text-xs"
          onChange={(e) => setInstructions(e.target.value)}
          placeholder="填写岗位职责、系统指令或工作流规范（可选；若已选择 Skill 或填写说明可直接提交，禁止包含客户明细、私聊、密钥或个人模型配置）"
          rows={4}
          value={instructions}
        />
        <Input
          onChange={(e) => setChangeSummary(e.target.value)}
          placeholder="版本变更说明（可选）"
          value={changeSummary}
        />
      </div>

      {/* Step 2: Skills */}
      <div className="space-y-3 rounded-xl border border-border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="font-semibold text-foreground">2. 技能配置（Skill）</div>
          <div className="flex items-center gap-1.5">
            {listLocalSkills && (
              <Button
                disabled={loadingLocalSkills}
                onClick={() => void loadLocalSkills()}
                size="sm"
                type="button"
                variant="ghost"
              >
                <RefreshCw
                  className={`mr-1 size-3.5 ${loadingLocalSkills ? "animate-spin" : ""}`}
                />
                刷新已有技能
              </Button>
            )}
            <Button
              onClick={() =>
                setEmbeddedSkills((prev) => [...prev, { name: "", description: "", body: "" }])
              }
              size="sm"
              type="button"
              variant="outline"
            >
              <Plus className="mr-1 size-3.5" /> 手动新增 Skill
            </Button>
          </div>
        </div>

        {listLocalSkills && (
          <div className="space-y-1.5" data-local-created-skills-picker="true">
            <div className="text-foreground-secondary">
              选择当前工作空间已创建的技能（勾选后自动带入下方，可继续编辑脱敏）：
            </div>
            {localSkills.length === 0 ? (
              <div className="rounded-md bg-muted/30 px-2.5 py-2 text-foreground-secondary">
                {loadingLocalSkills
                  ? "正在加载当前已创建的技能…"
                  : "当前工作空间暂无已创建的本地技能，可直接点击右上角「手动新增 Skill」。"}
              </div>
            ) : (
              <div className="flex flex-wrap gap-2">
                {localSkills.map((sk) => {
                  const isPicked = embeddedSkills.some(
                    (item) => item.sourceLocalSlug === sk.slug
                  );
                  return (
                    <label
                      key={sk.id}
                      className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1.5 ${
                        isPicked
                          ? "border-primary bg-primary/10 text-foreground"
                          : "border-border bg-background text-foreground"
                      }`}
                    >
                      <input
                        checked={isPicked}
                        onChange={(e) => {
                          if (e.target.checked) {
                            setEmbeddedSkills((prev) => [
                              ...prev,
                              {
                                sourceLocalSlug: sk.slug,
                                slug: sk.slug,
                                name: sk.name,
                                description: sk.description,
                                body: sk.body,
                                supportingFiles: sk.files ?? {},
                              },
                            ]);
                          } else {
                            setEmbeddedSkills((prev) =>
                              prev.filter((item) => item.sourceLocalSlug !== sk.slug)
                            );
                          }
                        }}
                        type="checkbox"
                      />
                      <span className="font-medium">{sk.name}</span>
                      {sk.description && (
                        <span className="max-w-[180px] truncate text-foreground-secondary">
                          · {sk.description}
                        </span>
                      )}
                    </label>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {enterpriseSkills.length > 0 && (
          <div className="space-y-1.5">
            <div className="text-foreground-secondary">引用企业已准入技能目录：</div>
            <div className="flex flex-wrap gap-2">
              {enterpriseSkills.map((sk) => (
                <label
                  key={sk.assetId}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1"
                >
                  <input
                    checked={selectedSkillRefKeys.includes(sk.assetKey)}
                    onChange={() =>
                      toggleKey(selectedSkillRefKeys, sk.assetKey, setSelectedSkillRefKeys)
                    }
                    type="checkbox"
                  />
                  <span>
                    {sk.name} ({sk.assetKey})
                  </span>
                </label>
              ))}
            </div>
          </div>
        )}

        {embeddedSkills.map((sk, idx) => (
          <div key={idx} className="space-y-2 rounded-lg border border-border bg-muted/20 p-3">
            <div className="flex items-center gap-2">
              <Input
                onChange={(e) =>
                  setEmbeddedSkills((prev) =>
                    prev.map((item, i) => (i === idx ? { ...item, name: e.target.value } : item))
                  )
                }
                placeholder="Skill 名称"
                value={sk.name}
              />
              <Input
                onChange={(e) =>
                  setEmbeddedSkills((prev) =>
                    prev.map((item, i) =>
                      i === idx ? { ...item, description: e.target.value } : item
                    )
                  )
                }
                placeholder="Skill 简述"
                value={sk.description}
              />
              <Button
                onClick={() => setEmbeddedSkills((prev) => prev.filter((_, i) => i !== idx))}
                size="sm"
                type="button"
                variant="ghost"
              >
                <Trash2 className="size-3.5 text-destructive" />
              </Button>
            </div>
            <textarea
              className="w-full rounded-md border border-input bg-background p-2 text-xs"
              onChange={(e) =>
                setEmbeddedSkills((prev) =>
                  prev.map((item, i) => (i === idx ? { ...item, body: e.target.value } : item))
                )
              }
              placeholder="编写 SKILL.md 执行正文…"
              rows={3}
              value={sk.body}
            />
          </div>
        ))}
      </div>

      {/* Step 3: Knowledge Pack (manual upload + admitted references) */}
      <div className="space-y-3 rounded-xl border border-border p-4">
        <div className="font-semibold text-foreground">
          3. 知识包配置（手动上传允许文件，Hub 自动转为 md / csv / json / yaml）
        </div>

        <label className="flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed border-primary/50 bg-primary/5 px-4 py-3 text-primary hover:bg-primary/10">
          <Upload className="size-4" />
          <span>
            {uploading
              ? "正在上传、格式转换与脱敏扫描…"
              : "点击选择要上传的知识包文档（支持 .md / .txt / .csv / .json / .yaml / .docx / .xlsx / .pptx / 文本型 .pdf）"}
          </span>
          <input
            accept=".md,.markdown,.txt,.csv,.json,.yaml,.yml,.docx,.xlsx,.pptx,.pdf"
            className="hidden"
            disabled={uploading}
            multiple
            onChange={(e) => void handleUploadFiles(e.target.files)}
            type="file"
          />
        </label>

        {uploadedFiles.length > 0 && (
          <div className="space-y-1.5" data-uploaded-knowledge-files="true">
            {uploadedFiles.map((f) => (
              <div
                key={f.fileId}
                className="flex items-center justify-between rounded-md border border-border bg-muted/20 px-3 py-1.5"
              >
                <div className="flex items-center gap-2">
                  <FileText className="size-3.5 text-primary" />
                  <span className="font-medium text-foreground">{f.normalizedFilename}</span>
                  <span className="text-foreground-secondary">
                    （原：{f.originalFilename} · {f.conversionMethod} ·{" "}
                    {(f.sizeBytes / 1024).toFixed(1)} KB）
                  </span>
                </div>
                <button
                  className="text-destructive hover:underline"
                  onClick={() =>
                    setUploadedFiles((prev) => prev.filter((item) => item.fileId !== f.fileId))
                  }
                  type="button"
                >
                  移除
                </button>
              </div>
            ))}
          </div>
        )}

        {enterpriseKnowledge.length > 0 && (
          <div className="space-y-1.5">
            <div className="text-foreground-secondary">或同时引用企业已有知识包：</div>
            <div className="flex flex-wrap gap-2">
              {enterpriseKnowledge.map((kn) => (
                <label
                  key={kn.assetId}
                  className="inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1"
                >
                  <input
                    checked={selectedKnowledgeRefKeys.includes(kn.assetKey)}
                    onChange={() =>
                      toggleKey(
                        selectedKnowledgeRefKeys,
                        kn.assetKey,
                        setSelectedKnowledgeRefKeys
                      )
                    }
                    type="checkbox"
                  />
                  <span>
                    {kn.name} ({kn.assetKey})
                  </span>
                </label>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Step 4: Admitted MCP & Plugins */}
      <div className="space-y-2.5 rounded-xl border border-border p-4">
        <div className="font-semibold text-foreground">
          4. MCP 与插件（仅可选用企业现有已准入清单）
        </div>
        <p className="text-foreground-secondary">
          目录准入不授予业务系统账户或密钥，导入模板后每位员工仍需独立获得对应系统授权。
        </p>
        {mcpAndPlugins.length === 0 ? (
          <div className="rounded-md bg-muted/30 p-2.5 text-foreground-secondary">
            企业当前暂无已准入的 MCP 或插件（管理员可在 Hub 后台「知识与插件准入」登记）。
          </div>
        ) : (
          <div className="flex flex-wrap gap-2" data-admitted-mcp-plugins="true">
            {mcpAndPlugins.map((asset) => (
              <label
                key={asset.assetId}
                className="inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5"
              >
                <input
                  checked={selectedPluginKeys.includes(asset.assetKey)}
                  onChange={() =>
                    toggleKey(selectedPluginKeys, asset.assetKey, setSelectedPluginKeys)
                  }
                  type="checkbox"
                />
                <span>
                  [{asset.kind.toUpperCase()}] {asset.name} ({asset.assetKey})
                </span>
              </label>
            ))}
          </div>
        )}
      </div>

      {/* Sanitization report from existing source if present */}
      {preview && (
        <div className="space-y-2.5 rounded-xl border border-border p-4" data-sanitization-report="true">
          <div className="font-semibold text-foreground">脱敏初检报告</div>
          {preview.sanitizationReport.strippedFields.length > 0 && (
            <div className="rounded bg-muted/40 p-2 text-foreground-secondary">
              已自动剥离字段：{preview.sanitizationReport.strippedFields.join(", ")}
            </div>
          )}
          {preview.sanitizationReport.blockers.length > 0 && (
            <div
              className="space-y-1 rounded-lg border border-destructive/40 bg-destructive/10 p-2.5 text-destructive"
              data-sanitization-blockers="true"
            >
              <div className="flex items-center gap-1.5 font-semibold">
                <FileWarning className="size-4" /> 存在阻断项，请清理后重试：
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
            <div className="space-y-1 rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5">
              <div className="flex items-center gap-1.5 font-semibold text-amber-900 dark:text-amber-200">
                <AlertTriangle className="size-3.5" /> 请逐项确认以下提示：
              </div>
              {preview.sanitizationReport.warnings.map((issue) => {
                const key = `${issue.code}:${issue.fieldPath}`;
                return (
                  <label key={key} className="flex items-start gap-2">
                    <input
                      checked={Boolean(acknowledgedWarnings[key])}
                      className="mt-0.5"
                      onChange={(e) =>
                        setAcknowledgedWarnings((prev) => ({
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
        </div>
      )}

      {/* Confirmation & Submit */}
      <label className="flex items-start gap-2 rounded-lg border border-border p-3">
        <input
          checked={confirmedDeclaration}
          className="mt-0.5"
          onChange={(e) => setConfirmedDeclaration(e.target.checked)}
          type="checkbox"
        />
        <span>
          我已审阅上述模板指令、Skill 正文、知识包文件及 MCP/插件清单，确认不含私聊记录、个人凭据、客户敏感明细或个人模型绑定，提交 Hub 管理员审核发布。
        </span>
      </label>

      <div className="flex flex-wrap items-center justify-end gap-3">
        {submitBlockReasons.length > 0 && (
          <span className="text-xs text-amber-700 dark:text-amber-300" data-submit-block-reasons="true">
            暂不可提交：{submitBlockReasons.join("；")}
          </span>
        )}
        <Button disabled={!canSubmit} onClick={() => void handleSubmit()} size="sm" type="button">
          {busy ? "正在提交…" : "提交至企业 Hub 审核"}
        </Button>
      </div>
    </div>
  );
}
