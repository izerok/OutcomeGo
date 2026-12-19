import { useCallback, useEffect, useState } from "react";
import {
  CheckCircle2,
  Download,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
} from "lucide-react";
import type {
  EnterpriseSkillCatalogEntry,
  EnterpriseSkillInstallationView,
  EnterpriseTemplateClient,
} from "@outcomego/client-core/enterprise-template-client";
import { Button } from "../../ui/button";

export interface OwnedBotOption {
  id: string;
  name: string;
}

export interface EnterpriseSkillsTabProps {
  client: EnterpriseTemplateClient;
  ownedBots?: readonly OwnedBotOption[];
  onNotice: (msg: string | null) => void;
  onError: (msg: string | null) => void;
}

const RISK_BADGE: Record<string, string> = {
  low: "bg-emerald-500/15 text-emerald-800 dark:text-emerald-200",
  medium: "bg-amber-500/15 text-amber-800 dark:text-amber-200",
  high: "bg-destructive/15 text-destructive",
};

export function EnterpriseSkillsTab({
  client,
  ownedBots = [],
  onNotice,
  onError,
}: EnterpriseSkillsTabProps) {
  const [items, setItems] = useState<EnterpriseSkillCatalogEntry[]>([]);
  const [suspended, setSuspended] = useState<EnterpriseSkillInstallationView[]>([]);
  const [policyVersion, setPolicyVersion] = useState<number>(1);
  const [loading, setLoading] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [scopeChoice, setScopeChoice] = useState<Record<string, string>>({});

  const loadSkills = useCallback(async () => {
    setLoading(true);
    onError(null);
    try {
      const res = await client.listEnterpriseSkills();
      setItems(res.items ?? []);
      setSuspended(res.suspendedInstallations ?? []);
      setPolicyVersion(res.mandatoryPolicyVersion ?? 1);
    } catch (err) {
      onError(err instanceof Error ? err.message : "加载企业技能目录失败");
    } finally {
      setLoading(false);
    }
  }, [client, onError]);

  useEffect(() => {
    void loadSkills();
  }, [loadSkills]);

  const handleSyncPolicy = async () => {
    setSyncing(true);
    onError(null);
    onNotice(null);
    try {
      const res = await client.syncEnterpriseSkillPolicy();
      onNotice(`策略同步完成（已应用 ${res.appliedCount ?? 0} 条指令）。`);
      await loadSkills();
    } catch (err) {
      onError(err instanceof Error ? err.message : "策略同步失败");
    } finally {
      setSyncing(false);
    }
  };

  const handleInstall = async (item: EnterpriseSkillCatalogEntry) => {
    setLoading(true);
    onError(null);
    onNotice(null);
    try {
      const rawChoice = scopeChoice[item.assetId] ?? "workspace";
      const isBot = rawChoice !== "workspace";
      await client.installEnterpriseSkill(item.assetId, {
        scopeType: isBot ? "bot" : "workspace",
        ...(isBot ? { botId: rawChoice } : {}),
      });
      onNotice(
        `已安装企业技能「${item.name}」（v${item.version}），机器人将在下次对话中自动发现并可调用。`
      );
      await loadSkills();
    } catch (err) {
      onError(err instanceof Error ? err.message : "安装企业技能失败");
    } finally {
      setLoading(false);
    }
  };

  const handleUninstall = async (
    item: EnterpriseSkillCatalogEntry,
    inst: EnterpriseSkillInstallationView
  ) => {
    setLoading(true);
    onError(null);
    onNotice(null);
    try {
      await client.uninstallEnterpriseSkill(item.assetId, {
        scopeType: inst.scopeType,
        ...(inst.botId ? { botId: inst.botId } : {}),
      });
      onNotice(`已卸载企业技能「${item.name}」，本地技能文件与运行目录已同步清理。`);
      await loadSkills();
    } catch (err) {
      onError(err instanceof Error ? err.message : "卸载企业技能失败");
    } finally {
      setLoading(false);
    }
  };

  const botNameById = (id: string | null) =>
    id ? (ownedBots.find((b) => b.id === id)?.name ?? id.slice(0, 8)) : "全部企业机器人";

  return (
    <div className="space-y-4" data-enterprise-skills-tab="true">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 px-3 py-2 text-xs">
        <div className="text-foreground-secondary">
          由企业 Hub 统一托管的 Skill，安装后以只读受管模式落盘并实时受停用策略管控（当前策略版本 v{policyVersion}）。
        </div>
        <div className="flex items-center gap-1.5">
          <Button
            disabled={syncing || loading}
            onClick={() => void handleSyncPolicy()}
            size="sm"
            type="button"
            variant="outline"
          >
            <RefreshCw className={`mr-1.5 size-3.5 ${syncing ? "animate-spin" : ""}`} />
            同步停用策略
          </Button>
          <Button
            disabled={loading}
            onClick={() => void loadSkills()}
            size="sm"
            type="button"
            variant="ghost"
          >
            刷新
          </Button>
        </div>
      </div>

      {suspended.length > 0 && (
        <div
          className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive"
          data-suspended-skills-banner="true"
          role="alert"
        >
          <ShieldAlert className="mt-0.5 size-4 shrink-0" />
          <div className="space-y-1">
            <div className="font-semibold">
              {suspended.length} 个已安装企业技能已被管理员停用，本地文件已自动隔离清理
            </div>
            <ul className="list-disc pl-4">
              {suspended.map((s) => (
                <li key={s.id}>
                  {s.assetName}（{botNameById(s.botId)}）：{s.suspendedReason || "企业安全策略暂停"}
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}

      {items.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border p-6 text-center text-xs text-foreground-secondary">
          {loading ? "正在加载企业技能目录…" : "暂无可用的企业技能，请联系企业管理员在 Hub 后台登记准入。"}
        </div>
      ) : (
        <div className="space-y-3">
          {items.map((item) => {
            const isSuspended = item.approvalState !== "APPROVED";
            const activeInstalls = item.installations.filter((i) => i.policyStatus === "active");
            const suspendedInstalls = item.installations.filter(
              (i) => i.policyStatus === "suspended_by_policy"
            );
            const expanded = expandedId === item.assetId;

            return (
              <div
                key={item.assetId}
                className="space-y-2.5 rounded-xl border border-border p-4"
                data-enterprise-skill-card={item.assetKey}
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Sparkles className="size-4 text-primary" />
                      <span className="font-semibold text-foreground">{item.name}</span>
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-foreground-secondary">
                        {item.assetKey} · v{item.version}
                      </span>
                      <span
                        className={`rounded px-1.5 py-0.5 text-[11px] ${RISK_BADGE[item.riskLevel] ?? "bg-muted"}`}
                      >
                        风险：{item.riskLevel}
                      </span>
                      {isSuspended ? (
                        <span className="rounded bg-destructive/15 px-1.5 py-0.5 text-[11px] text-destructive">
                          已停用
                        </span>
                      ) : activeInstalls.length > 0 ? (
                        <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[11px] text-emerald-800 dark:text-emerald-200">
                          <CheckCircle2 className="size-3" /> 已安装
                        </span>
                      ) : null}
                    </div>
                    <p className="mt-1 text-xs text-foreground-secondary">
                      {item.description || "企业标准技能"}
                    </p>
                  </div>
                  {item.skillBodyPreview && (
                    <Button
                      onClick={() => setExpandedId(expanded ? null : item.assetId)}
                      size="sm"
                      type="button"
                      variant="ghost"
                    >
                      {expanded ? "收起正文" : "预览 SKILL.md"}
                    </Button>
                  )}
                </div>

                {expanded && item.skillBodyPreview && (
                  <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap rounded-lg bg-muted/40 p-3 text-xs text-foreground">
                    {item.skillBodyPreview}
                  </pre>
                )}

                {activeInstalls.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    {activeInstalls.map((inst) => (
                      <div
                        key={inst.id}
                        className="inline-flex items-center gap-2 rounded-md border border-border bg-muted/30 px-2.5 py-1"
                      >
                        <span>
                          生效范围：<strong>{botNameById(inst.botId)}</strong>（v{inst.assetVersion}）
                        </span>
                        <button
                          className="inline-flex items-center gap-1 text-destructive hover:underline"
                          disabled={loading}
                          onClick={() => void handleUninstall(item, inst)}
                          type="button"
                        >
                          <Trash2 className="size-3" /> 一键卸载
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {suspendedInstalls.length > 0 && (
                  <div className="rounded-md bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
                    已按策略实时停用并清理本地文件：{suspendedInstalls[0]?.suspendedReason || "管理员暂停使用"}
                  </div>
                )}

                {!isSuspended && (
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <select
                      className="rounded-md border border-input bg-background px-2.5 py-1.5 text-xs"
                      onChange={(e) =>
                        setScopeChoice((prev) => ({ ...prev, [item.assetId]: e.target.value }))
                      }
                      value={scopeChoice[item.assetId] ?? "workspace"}
                    >
                      <option value="workspace">安装到当前企业工作空间（全部机器人可用）</option>
                      {ownedBots.map((bot) => (
                        <option key={bot.id} value={bot.id}>
                          仅安装到机器人：{bot.name}
                        </option>
                      ))}
                    </select>
                    <Button
                      disabled={loading || !item.hasSkillBody}
                      onClick={() => void handleInstall(item)}
                      size="sm"
                      type="button"
                    >
                      <Download className="mr-1.5 size-3.5" />
                      {activeInstalls.length > 0 ? "重新安装 / 更新" : "一键安装"}
                    </Button>
                    {!item.hasSkillBody && (
                      <span className="text-xs text-foreground-secondary">
                        管理员尚未维护 SKILL.md 正文，暂不可安装
                      </span>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
