import type { OutcomeKind, OutcomeSummary } from "@outcomego/contracts/outcome-view";
import type { OutcomeTodoUpcomingReason } from "@outcomego/contracts/task-overview";

export interface OutcomeHierarchyInfo {
  isParent: boolean;
  isChild: boolean;
  childCount: number;
  parentId: string | null;
  parentTitle: string | null;
  parentKind: OutcomeKind | null;
}

/**
 * Resolves parent/child hierarchy display info for an Outcome summary.
 * Uses server-provided `parentOutcome` and `childCount` when present, falling back to loaded siblings for older servers.
 */
export function resolveOutcomeHierarchy(
  outcome: Pick<OutcomeSummary, "id" | "parentOutcomeId" | "parentOutcome" | "childCount">,
  byId?: ReadonlyMap<string, Pick<OutcomeSummary, "id" | "title" | "kind">>,
  childrenByParent?: ReadonlyMap<string, number>,
): OutcomeHierarchyInfo {
  const childCount = outcome.childCount ?? childrenByParent?.get(outcome.id) ?? 0;
  const parentId = outcome.parentOutcomeId ?? null;
  const fallbackParent = parentId ? byId?.get(parentId) ?? null : null;
  const parentTitle = outcome.parentOutcome?.title ?? fallbackParent?.title ?? null;
  const parentKind = outcome.parentOutcome?.kind ?? fallbackParent?.kind ?? null;
  return {
    isParent: childCount > 0,
    isChild: Boolean(parentId),
    childCount,
    parentId,
    parentTitle,
    parentKind,
  };
}

export function buildOutcomeHierarchyIndex(items: readonly OutcomeSummary[]) {
  const byId = new Map<string, OutcomeSummary>();
  const childrenByParent = new Map<string, number>();
  for (const item of items) {
    byId.set(item.id, item);
    if (item.parentOutcomeId) {
      childrenByParent.set(item.parentOutcomeId, (childrenByParent.get(item.parentOutcomeId) ?? 0) + 1);
    }
  }
  return { byId, childrenByParent };
}

export const todoUpcomingReasonLabels: Record<OutcomeTodoUpcomingReason, string> = {
  prepare_now: "Prepare now",
  due_soon: "Due soon",
  follow_up_soon: "Follow-up soon",
  scheduled_soon: "Scheduled soon",
  auto_run: "Runs automatically",
};

export type RelativeDayHint =
  | { key: "Today" }
  | { key: "Tomorrow" }
  | { key: "Day after tomorrow" };

/** Calendar-day hint for today, tomorrow, or the day after tomorrow in local time; returns null for other dates. */
export function relativeDayHint(iso: string, now = new Date()): RelativeDayHint | null {
  const target = new Date(iso);
  if (!Number.isFinite(target.getTime())) return null;
  const startOfDay = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diffDays = Math.round((startOfDay(target) - startOfDay(now)) / 86_400_000);
  if (diffDays === 0) return { key: "Today" };
  if (diffDays === 1) return { key: "Tomorrow" };
  if (diffDays === 2) return { key: "Day after tomorrow" };
  return null;
}

export interface TodoTemplateInput {
  title: string;
  description?: string | null;
  dueAt?: string | null;
  prepareInstruction?: string | null;
  parentOutcome?: { title: string } | null;
}

function formatTemplateMeta(item: TodoTemplateInput, locale: string, zh: boolean): string {
  const parts: string[] = [];
  if (item.parentOutcome?.title) {
    parts.push(zh ? `所属父任务：${item.parentOutcome.title}` : `Parent: ${item.parentOutcome.title}`);
  }
  if (item.dueAt) {
    const formatted = new Date(item.dueAt).toLocaleString(locale, {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
    parts.push(zh ? `截止：${formatted}` : `Due: ${formatted}`);
  }
  if (parts.length === 0) return "";
  return zh ? `（${parts.join("，")}）` : ` (${parts.join(", ")})`;
}

/** Standard read-only preparation brief prompt template for a to-do. */
export function buildTodoBriefTemplate(item: TodoTemplateInput, locale: string): string {
  if (item.prepareInstruction?.trim()) return item.prepareInstruction.trim();
  const zh = locale.toLowerCase().startsWith("zh");
  const meta = formatTemplateMeta(item, locale, zh);
  const desc = item.description?.trim();
  if (zh) {
    return [
      `请围绕待办「${item.title}」${meta}整理一份只读事前准备简报：`,
      ...(desc ? [`背景补充：${desc}`] : []),
      "1. 客户/项目背景与历史进展（结合记忆、工作目录文档与相关对话）",
      "2. 当前关键事实、待核对数据或风险缺口",
      "3. 建议的沟通提纲与准备清单（标出需要我确认的事项）",
    ].join("\n");
  }
  return [
    `Prepare a read-only preparation brief for "${item.title}"${meta}:`,
    ...(desc ? [`Context: ${desc}`] : []),
    "1. Background and recent history (from memory, workspace files, and related conversations)",
    "2. Verified key facts, open items, or risks to watch",
    "3. Recommended talking points and preparation checklist (highlight decisions needed from me)",
  ].join("\n");
}

/** Standard bot delegation instruction template for a to-do. */
export function buildTodoDelegateTemplate(item: TodoTemplateInput, locale: string): string {
  const zh = locale.toLowerCase().startsWith("zh");
  const meta = formatTemplateMeta(item, locale, zh);
  const desc = item.description?.trim();
  if (zh) {
    return [
      `请协助完成待办「${item.title}」${meta}：`,
      `- 任务背景：${desc || "请先结合记忆与工作目录核实上下文"}`,
      "- 执行要求：核实事实后直接推进落地；涉及外部发送、付款或不可逆操作前先向我确认",
      "- 交付结果：完成后汇报关键结论与产出路径，并将此待办标记为已完成",
    ].join("\n");
  }
  return [
    `Please handle to-do "${item.title}"${meta}:`,
    `- Context: ${desc || "Check relevant memory and workspace records first"}`,
    "- Execution: Verify facts and complete the work; confirm with me before external sends or irreversible actions",
    "- Deliverable: Report the key result and output path, then mark this to-do complete",
  ].join("\n");
}
