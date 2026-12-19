import { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import type {
  EnterpriseMySubmissionItem,
  EnterpriseTemplateClient,
} from "@outcomego/client-core/enterprise-template-client";
import { Button } from "../../ui/button";

export interface MySubmissionsTabProps {
  client: EnterpriseTemplateClient;
  onError: (msg: string | null) => void;
}

const STATE_BADGE: Record<string, { label: string; cls: string }> = {
  IN_REVIEW: {
    label: "待审核",
    cls: "bg-amber-500/15 text-amber-800 dark:text-amber-200",
  },
  PUBLISHED: {
    label: "已发布",
    cls: "bg-emerald-500/15 text-emerald-800 dark:text-emerald-200",
  },
  REJECTED: {
    label: "已退回",
    cls: "bg-destructive/15 text-destructive",
  },
  REVOKED: {
    label: "已撤回",
    cls: "bg-destructive/15 text-destructive",
  },
  DRAFT: {
    label: "草稿",
    cls: "bg-muted text-foreground-secondary",
  },
};

export function MySubmissionsTab({ client, onError }: MySubmissionsTabProps) {
  const [items, setItems] = useState<EnterpriseMySubmissionItem[]>([]);
  const [loading, setLoading] = useState(false);

  const loadMine = useCallback(async () => {
    setLoading(true);
    onError(null);
    try {
      const res = await client.listMySubmissions();
      setItems(res.items ?? []);
    } catch (err) {
      onError(err instanceof Error ? err.message : "加载我的提交记录失败");
    } finally {
      setLoading(false);
    }
  }, [client, onError]);

  useEffect(() => {
    void loadMine();
  }, [loadMine]);

  return (
    <div className="space-y-3 text-xs" data-my-submissions-tab="true">
      <div className="flex items-center justify-between">
        <span className="text-foreground-secondary">
          查看您提交到企业 Hub 的模板审核进度、审核意见与退回原因。
        </span>
        <Button disabled={loading} onClick={() => void loadMine()} size="sm" type="button" variant="ghost">
          <RefreshCw className={`mr-1 size-3.5 ${loading ? "animate-spin" : ""}`} />
          刷新
        </Button>
      </div>

      {items.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border p-6 text-center text-foreground-secondary">
          {loading ? "正在加载提交记录…" : "暂无提交记录。"}
        </div>
      ) : (
        <div className="space-y-2.5">
          {items.map((item) => {
            const st = STATE_BADGE[item.state] ?? STATE_BADGE.DRAFT!;
            return (
              <div
                key={item.versionId}
                className="space-y-1.5 rounded-xl border border-border p-3.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-foreground">{item.name}</span>
                    <span className="rounded bg-muted px-1.5 py-0.5 text-[11px] text-foreground-secondary">
                      {item.templateType === "role_bot" ? "角色模板" : "工作流模板"} · v{item.version}
                    </span>
                    <span className={`rounded px-1.5 py-0.5 text-[11px] ${st.cls}`}>
                      {st.label}
                    </span>
                  </div>
                  <span className="text-[11px] text-foreground-secondary">
                    提交于 {new Date(item.submittedAt).toLocaleString()}
                  </span>
                </div>
                {item.description && (
                  <p className="text-foreground-secondary">{item.description}</p>
                )}
                {item.reviewComment && (
                  <div className="rounded-md bg-muted/40 px-2.5 py-1.5">
                    <strong>审核意见：</strong>
                    {item.reviewComment}
                  </div>
                )}
                {item.revokedReason && (
                  <div className="rounded-md bg-destructive/10 px-2.5 py-1.5 text-destructive">
                    <strong>撤回原因：</strong>
                    {item.revokedReason}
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
