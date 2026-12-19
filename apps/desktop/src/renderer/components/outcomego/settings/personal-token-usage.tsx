import type {
  PersonalTokenUsageDetailsView,
  PersonalUsageBotItem,
  PersonalUsageModelItem,
  PersonalUsagePeriod,
  PersonalUsagePeriodBucket,
  PersonalUsageTaskTypeItem,
  UsageTaskType,
} from "@outcomego/contracts/model-governance";
import {
  BarChart3,
  Bot,
  Clock,
  Cpu,
  MessageSquare,
  Monitor,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../../../client/outcomego-api";
import { OutcomeGoClientError } from "@outcomego/client-core";
import { useI18n } from "../../../lib/i18n";
import { providerName } from "../../../lib/provider-names";
import { requestErrorMessage, withDeadline } from "../../../lib/request-errors";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "../../ui/dialog";
import { LoadingOrb } from "../../ui/loading-orb";
import { Select, SelectItem, SelectTrigger, SelectValue } from "../../ui/select";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../../ui/tooltip";
import { BotAvatar } from "../avatar";
import { SettingsSelectContent } from "./select-content";
import { SettingsGroup, settingsSecondaryButton, settingsSelect } from "./ui";

export type PersonalUsageDetailTab = "period" | "model" | "bot" | "taskType";

export const PERSONAL_USAGE_PERIOD_OPTIONS: ReadonlyArray<{
  value: PersonalUsagePeriod;
  labelKey: string;
}> = [
  { value: "today", labelKey: "Today" },
  { value: "7d", labelKey: "Last 7 days" },
  { value: "30d", labelKey: "Last 30 days" },
  { value: "current_month", labelKey: "This month" },
  { value: "all", labelKey: "All time" },
];

export const TASK_TYPE_LABEL_KEYS: Record<UsageTaskType, string> = {
  chat: "Chat",
  routine: "Routine",
  cloud_computer: "Cloud computer",
  other: "Other / Background",
};

export interface FormattedPersonalUsageSummary {
  totalLabel: string;
  totalExactTitle: string | undefined;
  inputLabel: string;
  inputExactTitle: string | undefined;
  cachedInputLabel: string | null;
  cacheHitBadge: string | null;
  cacheHitTooltip: string | null;
  outputLabel: string;
  outputExactTitle: string | undefined;
  reasoningLabel: string | null;
  reasoningBadge: string | null;
  reasoningTooltip: string | null;
  invocationsLabel: string;
  invocationsExactTitle: string | undefined;
  statusNote: string | null;
  isEmpty: boolean;
}

const trimTrailingZeros = (fixed: string): string =>
  fixed.replace(/\.0+$/, "").replace(/(\.\d*[1-9])0+$/, "$1");

/**
 * Formats token counts with automatic K / M / B suffix for large numbers (>= 10,000),
 * keeping exact integers for smaller values. Never coerces null/NaN to 0.
 */
export const formatTokenNumber = (
  value: number | null | undefined,
  locale = "en-US",
  t: (key: string) => string = (key) => key
): string => {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return t("Unknown");
  }
  const n = Math.trunc(value);
  const abs = Math.abs(n);
  if (abs >= 1_000_000_000) {
    return `${trimTrailingZeros((n / 1_000_000_000).toFixed(2))}B`;
  }
  if (abs >= 1_000_000) {
    return `${trimTrailingZeros((n / 1_000_000).toFixed(2))}M`;
  }
  if (abs >= 10_000) {
    return `${trimTrailingZeros((n / 1_000).toFixed(1))}K`;
  }
  return new Intl.NumberFormat(locale).format(n);
};

export const formatExactTokenNumber = (
  value: number | null | undefined,
  locale = "en-US"
): string | undefined => {
  if (value === null || value === undefined || !Number.isFinite(value)) return undefined;
  return new Intl.NumberFormat(locale).format(Math.trunc(value));
};

export const computeRatioPercent = (
  part: number | null | undefined,
  whole: number | null | undefined
): number | null => {
  if (
    part === null ||
    part === undefined ||
    whole === null ||
    whole === undefined ||
    !Number.isFinite(part) ||
    !Number.isFinite(whole) ||
    whole <= 0 ||
    part < 0
  ) {
    return null;
  }
  return Math.max(0, Math.min(100, Math.round((part / whole) * 1000) / 10));
};

export function formatPersonalTokenUsageSummary(
  view: PersonalTokenUsageDetailsView,
  locale = "en-US",
  t: (key: string, params?: Record<string, string | number>) => string = (key) => key
): FormattedPersonalUsageSummary {
  const { summary, status } = view;
  const invocationsLabel = formatTokenNumber(summary.invocationCount, locale, t);
  const invocationsExactTitle = formatExactTokenNumber(summary.invocationCount, locale);

  if (status === "empty") {
    return {
      totalLabel: "0",
      totalExactTitle: "0",
      inputLabel: "0",
      inputExactTitle: "0",
      cachedInputLabel: null,
      cacheHitBadge: null,
      cacheHitTooltip: null,
      outputLabel: "0",
      outputExactTitle: "0",
      reasoningLabel: null,
      reasoningBadge: null,
      reasoningTooltip: null,
      invocationsLabel: "0",
      invocationsExactTitle: "0",
      statusNote: t("No model calls recorded in this period."),
      isEmpty: true,
    };
  }

  const totalLabel = formatTokenNumber(summary.totalTokens, locale, t);
  const inputLabel = formatTokenNumber(summary.inputTokens, locale, t);
  const outputLabel = formatTokenNumber(summary.outputTokens, locale, t);
  const cacheHitRate = computeRatioPercent(summary.cachedInputTokens, summary.inputTokens);
  const formattedCacheRate =
    cacheHitRate !== null ? trimTrailingZeros(cacheHitRate.toFixed(1)) : null;
  const cachedInputLabel =
    summary.cachedInputTokens && summary.cachedInputTokens > 0
      ? t("Cached {count}", {
          count: formatTokenNumber(summary.cachedInputTokens, locale, t),
        })
      : null;
  const cacheHitBadge = formattedCacheRate !== null ? `${formattedCacheRate}%` : null;
  const cacheHitTooltip =
    formattedCacheRate !== null
      ? t("Cache hit rate: {rate}%", { rate: formattedCacheRate })
      : null;

  const reasoningRate = computeRatioPercent(summary.reasoningTokens, summary.outputTokens);
  const formattedReasoningRate =
    reasoningRate !== null && summary.reasoningTokens && summary.reasoningTokens > 0
      ? trimTrailingZeros(reasoningRate.toFixed(1))
      : null;
  const reasoningLabel =
    summary.reasoningTokens && summary.reasoningTokens > 0
      ? t("Reasoning {count}", {
          count: formatTokenNumber(summary.reasoningTokens, locale, t),
        })
      : null;
  const reasoningBadge = formattedReasoningRate !== null ? `${formattedReasoningRate}%` : null;
  const reasoningTooltip =
    formattedReasoningRate !== null
      ? t("Reasoning share: {rate}%", { rate: formattedReasoningRate })
      : null;

  const statusNote =
    status === "partial"
      ? t(
          "Some calls ({count}) did not report token counts and are excluded from totals.",
          { count: summary.unknownInvocationCount }
        )
      : status === "unknown"
        ? t("Upstream providers did not return token counts for calls in this period.")
        : null;

  return {
    totalLabel,
    totalExactTitle: formatExactTokenNumber(summary.totalTokens, locale),
    inputLabel,
    inputExactTitle: formatExactTokenNumber(summary.inputTokens, locale),
    cachedInputLabel,
    cacheHitBadge,
    cacheHitTooltip,
    outputLabel,
    outputExactTitle: formatExactTokenNumber(summary.outputTokens, locale),
    reasoningLabel,
    reasoningBadge,
    reasoningTooltip,
    invocationsLabel,
    invocationsExactTitle,
    statusNote,
    isEmpty: false,
  };
}

export function resolveModelItemDisplay(
  item: PersonalUsageModelItem,
  providers: ReadonlyArray<{ id: string; name?: string }> = [],
  models: ReadonlyArray<{ modelId: string; name?: string }> = [],
  t: (key: string) => string = (key) => key
): { primary: string; secondary: string | null } {
  const matchedProvider = item.providerId
    ? providers.find((p) => p.id === item.providerId)
    : undefined;
  const resolvedProvider = item.providerId
    ? providerName(item.providerId, matchedProvider?.name ?? item.providerName ?? undefined)
    : null;
  const matchedModel = item.modelId
    ? models.find((m) => m.modelId === item.modelId)
    : undefined;
  const resolvedModel = matchedModel?.name ?? item.modelName ?? item.modelId;

  if (!resolvedModel && !resolvedProvider) {
    return { primary: t("Unknown model"), secondary: null };
  }
  return {
    primary: resolvedModel ?? t("Unknown model"),
    secondary: resolvedProvider,
  };
}

export function resolveBotItemDisplay(
  item: PersonalUsageBotItem,
  t: (key: string) => string = (key) => key
): string {
  if (item.system) return t("System / Background");
  if (item.deleted || !item.botName) return t("Deleted bot");
  return item.botName;
}

const isNotFoundError = (cause: unknown): boolean =>
  cause instanceof OutcomeGoClientError && cause.status === 404;

function TaskTypeIcon({ taskType }: { taskType: UsageTaskType }) {
  switch (taskType) {
    case "chat":
      return <MessageSquare aria-hidden className="size-3.5 text-foreground-secondary" />;
    case "routine":
      return <Clock aria-hidden className="size-3.5 text-foreground-secondary" />;
    case "cloud_computer":
      return <Monitor aria-hidden className="size-3.5 text-foreground-secondary" />;
    case "other":
      return <Sparkles aria-hidden className="size-3.5 text-foreground-secondary" />;
  }
}

export interface PersonalTokenUsageCardProps {
  client?: Pick<typeof api, "getPersonalTokenUsageDetails">;
  providers?: ReadonlyArray<{ id: string; name?: string }>;
  models?: ReadonlyArray<{ modelId: string; name?: string }>;
}

export default function PersonalTokenUsageCard({
  client = api,
  providers = [],
  models = [],
}: PersonalTokenUsageCardProps) {
  const { locale, t } = useI18n();
  const [period, setPeriod] = useState<PersonalUsagePeriod>("30d");
  const [data, setData] = useState<PersonalTokenUsageDetailsView | null>(null);
  const [loading, setLoading] = useState(true);
  const [unsupported, setUnsupported] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);

  const tzOffsetMinutes = useMemo(() => new Date().getTimezoneOffset(), []);

  const load = useCallback(
    async (targetPeriod: PersonalUsagePeriod = period) => {
      setLoading(true);
      setError(null);
      setUnsupported(false);
      try {
        const result = await withDeadline((signal) =>
          client.getPersonalTokenUsageDetails({
            period: targetPeriod,
            tzOffsetMinutes,
            signal,
          })
        );
        setData(result);
      } catch (cause) {
        if (isNotFoundError(cause)) {
          setUnsupported(true);
          setData(null);
        } else {
          setError(
            requestErrorMessage(cause, t("Could not load token usage statistics. Try again."))
          );
        }
      } finally {
        setLoading(false);
      }
    },
    [client, period, tzOffsetMinutes, t]
  );

  useEffect(() => {
    void load(period);
  }, [load, period]);

  const formatted = useMemo(
    () => (data ? formatPersonalTokenUsageSummary(data, locale, t) : null),
    [data, locale, t]
  );

  return (
    <div className="mb-6" data-personal-token-usage="">
      <SettingsGroup>
        <div className="px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <BarChart3 aria-hidden className="size-4 shrink-0 text-foreground-secondary" />
              <div className="min-w-0">
                <div className="text-[13.5px] font-medium text-foreground">
                  {t("Token usage")}
                </div>
                <div className="text-[12px] text-foreground-secondary">
                  {t("Local statistics across models, bots, and task types.")}
                </div>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Select
                disabled={loading}
                onValueChange={(value) => setPeriod(value as PersonalUsagePeriod)}
                value={period}
              >
                <SelectTrigger
                  aria-label={t("Reporting window")}
                  className={`${settingsSelect} h-7 w-[112px] text-[12px]`}
                >
                  <SelectValue />
                </SelectTrigger>
                <SettingsSelectContent>
                  {PERSONAL_USAGE_PERIOD_OPTIONS.map((option) => (
                    <SelectItem key={option.value} value={option.value}>
                      {t(option.labelKey)}
                    </SelectItem>
                  ))}
                </SettingsSelectContent>
              </Select>
              <button
                aria-label={t("Refresh")}
                className={`${settingsSecondaryButton} h-7 px-2`}
                disabled={loading}
                onClick={() => void load(period)}
                type="button"
              >
                <RefreshCw aria-hidden className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
              </button>
              <button
                className={`${settingsSecondaryButton} h-7 px-2.5 text-[12px]`}
                disabled={unsupported || (!data && loading)}
                onClick={() => setDetailOpen(true)}
                type="button"
              >
                {t("View details")}
              </button>
            </div>
          </div>

          {unsupported ? (
            <p className="mt-3 text-[12px] text-foreground-secondary">
              {t("This server version does not support detailed token usage statistics yet.")}
            </p>
          ) : loading && !data ? (
            <div
              className="mt-3 flex items-center gap-2 py-2 text-[12.5px] text-foreground-secondary"
              role="status"
            >
              <LoadingOrb aria-hidden size={14} />
              {t("Loading token usage…")}
            </div>
          ) : error && !data ? (
            <div
              className="mt-3 flex items-center justify-between gap-2 text-[12.5px] text-destructive"
              role="alert"
            >
              <span className="min-w-0 flex-1">{error}</span>
              <button
                className={settingsSecondaryButton}
                onClick={() => void load(period)}
                type="button"
              >
                {t("Try again")}
              </button>
            </div>
          ) : formatted && data ? (
            <>
              <TooltipProvider delayDuration={150}>
                <div className="mt-3.5 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                  <MetricTile
                    label={t("Total tokens")}
                    value={formatted.totalLabel}
                    valueTitle={formatted.totalExactTitle}
                    testId="personal-usage-total"
                  />
                  <MetricTile
                    badge={formatted.cacheHitBadge}
                    badgeTooltip={formatted.cacheHitTooltip}
                    label={t("Input tokens")}
                    value={formatted.inputLabel}
                    valueTitle={formatted.inputExactTitle}
                    sublabel={formatted.cachedInputLabel}
                    sublabelTitle={formatExactTokenNumber(data.summary.cachedInputTokens, locale)}
                    testId="personal-usage-input"
                  />
                  <MetricTile
                    badge={formatted.reasoningBadge}
                    badgeTooltip={formatted.reasoningTooltip}
                    label={t("Output tokens")}
                    value={formatted.outputLabel}
                    valueTitle={formatted.outputExactTitle}
                    sublabel={formatted.reasoningLabel}
                    sublabelTitle={formatExactTokenNumber(data.summary.reasoningTokens, locale)}
                    testId="personal-usage-output"
                  />
                  <MetricTile
                    label={t("Invocations")}
                    value={formatted.invocationsLabel}
                    valueTitle={formatted.invocationsExactTitle}
                    testId="personal-usage-invocations"
                  />
                </div>
              </TooltipProvider>
              {formatted.statusNote ? (
                <p
                  className={`mt-3 rounded-lg px-3 py-2 text-[12px] ${
                    formatted.isEmpty
                      ? "bg-black/[0.03] text-foreground-secondary dark:bg-white/[0.05]"
                      : "border border-amber-500/25 bg-amber-500/8 text-amber-800 dark:text-amber-300"
                  }`}
                  role="status"
                >
                  {formatted.statusNote}
                </p>
              ) : null}
            </>
          ) : null}
        </div>
      </SettingsGroup>

      <PersonalTokenUsageDetailDialog
        data={data}
        loading={loading}
        models={models}
        onOpenChange={setDetailOpen}
        onPeriodChange={setPeriod}
        onRefresh={() => void load(period)}
        open={detailOpen}
        period={period}
        providers={providers}
      />
    </div>
  );
}

function MetricTile({
  label,
  value,
  valueTitle,
  badge,
  badgeTooltip,
  sublabel,
  sublabelTitle,
  testId,
}: {
  label: string;
  value: string;
  valueTitle?: string;
  badge?: string | null;
  badgeTooltip?: string | null;
  sublabel?: string | null;
  sublabelTitle?: string;
  testId?: string;
}) {
  return (
    <div className="rounded-xl border border-black/[0.06] bg-black/[0.02] px-3 py-2.5 dark:border-white/[0.08] dark:bg-white/[0.03]">
      <div className="flex items-center justify-between gap-1.5">
        <div className="min-w-0 truncate text-[11.5px] text-foreground-secondary">{label}</div>
        {badge ? (
          badgeTooltip ? (
            <Tooltip>
              <TooltipTrigger asChild>
                <span
                  aria-label={badgeTooltip}
                  className="shrink-0 cursor-default rounded-md bg-black/[0.05] px-1.5 py-0.5 font-mono text-[10.5px] font-medium leading-none text-foreground-secondary dark:bg-white/[0.09]"
                  data-testid={testId ? `${testId}-badge` : undefined}
                >
                  {badge}
                </span>
              </TooltipTrigger>
              <TooltipContent side="top">{badgeTooltip}</TooltipContent>
            </Tooltip>
          ) : (
            <span
              className="shrink-0 rounded-md bg-black/[0.05] px-1.5 py-0.5 font-mono text-[10.5px] font-medium leading-none text-foreground-secondary dark:bg-white/[0.09]"
              data-testid={testId ? `${testId}-badge` : undefined}
            >
              {badge}
            </span>
          )
        ) : null}
      </div>
      <div
        className="mt-1 truncate font-mono text-[15px] font-semibold tracking-tight text-foreground"
        data-testid={testId}
        title={valueTitle}
      >
        {value}
      </div>
      {sublabel ? (
        <div
          className="mt-0.5 truncate text-[11px] text-foreground-secondary"
          title={sublabelTitle}
        >
          {sublabel}
        </div>
      ) : null}
    </div>
  );
}

function PersonalTokenUsageDetailDialog({
  open,
  onOpenChange,
  period,
  onPeriodChange,
  onRefresh,
  loading,
  data,
  providers,
  models,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  period: PersonalUsagePeriod;
  onPeriodChange: (period: PersonalUsagePeriod) => void;
  onRefresh: () => void;
  loading: boolean;
  data: PersonalTokenUsageDetailsView | null;
  providers: ReadonlyArray<{ id: string; name?: string }>;
  models: ReadonlyArray<{ modelId: string; name?: string }>;
}) {
  const { locale, t } = useI18n();
  const [activeTab, setActiveTab] = useState<PersonalUsageDetailTab>("period");

  const formatted = useMemo(
    () => (data ? formatPersonalTokenUsageSummary(data, locale, t) : null),
    [data, locale, t]
  );

  const tabs: ReadonlyArray<{
    id: PersonalUsageDetailTab;
    label: string;
    icon: typeof BarChart3;
  }> = [
    { id: "period", label: t("By period"), icon: BarChart3 },
    { id: "model", label: t("By model"), icon: Cpu },
    { id: "bot", label: t("By bot"), icon: Bot },
    { id: "taskType", label: t("By task type"), icon: Monitor },
  ];

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent className="flex max-h-[82vh] max-w-2xl flex-col gap-4 overflow-hidden p-5">
        <DialogHeader className="pr-8">
          <DialogTitle className="text-[16px]">{t("Token usage details")}</DialogTitle>
          <DialogDescription className="text-[12.5px]">
            {t("Breakdown by period, model, bot, and task type in your personal space.")}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div
            className="inline-flex rounded-lg bg-black/[0.04] p-0.5 dark:bg-white/[0.07]"
            role="tablist"
          >
            {tabs.map((tab) => {
              const Icon = tab.icon;
              const active = activeTab === tab.id;
              return (
                <button
                  aria-selected={active}
                  className={`flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[12px] font-medium transition-colors ${
                    active
                      ? "bg-background text-foreground shadow-xs"
                      : "text-foreground-secondary hover:text-foreground"
                  }`}
                  key={tab.id}
                  onClick={() => setActiveTab(tab.id)}
                  role="tab"
                  type="button"
                >
                  <Icon aria-hidden className="size-3.5" />
                  {tab.label}
                </button>
              );
            })}
          </div>
          <div className="flex items-center gap-2">
            <Select
              disabled={loading}
              onValueChange={(value) => onPeriodChange(value as PersonalUsagePeriod)}
              value={period}
            >
              <SelectTrigger
                aria-label={t("Reporting window")}
                className={`${settingsSelect} h-7 w-[112px] text-[12px]`}
              >
                <SelectValue />
              </SelectTrigger>
              <SettingsSelectContent>
                {PERSONAL_USAGE_PERIOD_OPTIONS.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {t(option.labelKey)}
                  </SelectItem>
                ))}
              </SettingsSelectContent>
            </Select>
            <button
              aria-label={t("Refresh")}
              className={`${settingsSecondaryButton} h-7 px-2`}
              disabled={loading}
              onClick={onRefresh}
              type="button"
            >
              <RefreshCw aria-hidden className={`size-3.5 ${loading ? "animate-spin" : ""}`} />
            </button>
          </div>
        </div>

        {formatted && data ? (
          <TooltipProvider delayDuration={150}>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <MetricTile
                label={t("Total tokens")}
                value={formatted.totalLabel}
                valueTitle={formatted.totalExactTitle}
              />
              <MetricTile
                badge={formatted.cacheHitBadge}
                badgeTooltip={formatted.cacheHitTooltip}
                label={t("Input tokens")}
                value={formatted.inputLabel}
                valueTitle={formatted.inputExactTitle}
                sublabel={formatted.cachedInputLabel}
                sublabelTitle={formatExactTokenNumber(data.summary.cachedInputTokens, locale)}
              />
              <MetricTile
                badge={formatted.reasoningBadge}
                badgeTooltip={formatted.reasoningTooltip}
                label={t("Output tokens")}
                value={formatted.outputLabel}
                valueTitle={formatted.outputExactTitle}
                sublabel={formatted.reasoningLabel}
                sublabelTitle={formatExactTokenNumber(data.summary.reasoningTokens, locale)}
              />
              <MetricTile
                label={t("Invocations")}
                value={formatted.invocationsLabel}
                valueTitle={formatted.invocationsExactTitle}
              />
            </div>
          </TooltipProvider>
        ) : null}

        <div className="min-h-[220px] flex-1 overflow-y-auto pr-1">
          {!data || loading ? (
            <div className="flex h-[200px] items-center justify-center gap-2 text-[13px] text-foreground-secondary">
              <LoadingOrb aria-hidden size={16} />
              {t("Loading token usage…")}
            </div>
          ) : data.status === "empty" ? (
            <div className="flex h-[200px] items-center justify-center text-[13px] text-foreground-secondary">
              {t("No model calls recorded in this period.")}
            </div>
          ) : activeTab === "period" ? (
            <PeriodBreakdownView buckets={data.byPeriod} locale={locale} t={t} />
          ) : activeTab === "model" ? (
            <ModelBreakdownView
              items={data.byModel}
              locale={locale}
              models={models}
              providers={providers}
              t={t}
            />
          ) : activeTab === "bot" ? (
            <BotBreakdownView items={data.byBot} locale={locale} t={t} />
          ) : (
            <TaskTypeBreakdownView items={data.byTaskType} locale={locale} t={t} />
          )}
        </div>

        {formatted?.statusNote && !formatted.isEmpty ? (
          <p className="rounded-lg border border-amber-500/25 bg-amber-500/8 px-3 py-2 text-[12px] text-amber-800 dark:text-amber-300">
            {formatted.statusNote}
          </p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function PeriodBreakdownView({
  buckets,
  locale,
  t,
}: {
  buckets: ReadonlyArray<PersonalUsagePeriodBucket>;
  locale: string;
  t: (key: string, params?: Record<string, string | number>) => string;
}) {
  const maxTokens = Math.max(1, ...buckets.map((b) => b.totalTokens ?? 0));
  const activeBuckets = buckets.filter((b) => b.invocationCount > 0).reverse();

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-black/[0.06] bg-black/[0.02] p-3 dark:border-white/[0.08] dark:bg-white/[0.03]">
        <div className="flex h-28 items-end gap-1">
          {buckets.map((bucket) => {
            const tokens = bucket.totalTokens ?? 0;
            const heightPct = tokens > 0 ? Math.max(6, Math.round((tokens / maxTokens) * 100)) : 2;
            return (
              <div
                className="group relative flex h-full min-w-0 flex-1 flex-col justify-end"
                key={bucket.bucketKey}
                title={`${bucket.label}: ${formatTokenNumber(bucket.totalTokens, locale, t)} (${bucket.invocationCount})`}
              >
                <div
                  className={`w-full rounded-t transition-all ${
                    tokens > 0
                      ? "bg-foreground/75 group-hover:bg-foreground"
                      : "bg-black/[0.06] dark:bg-white/[0.08]"
                  }`}
                  style={{ height: `${heightPct}%` }}
                />
              </div>
            );
          })}
        </div>
        {buckets.length > 0 ? (
          <div className="mt-1.5 flex justify-between text-[10.5px] font-mono text-foreground-secondary">
            <span>{buckets[0]?.label}</span>
            {buckets.length > 2 ? (
              <span>{buckets[Math.floor(buckets.length / 2)]?.label}</span>
            ) : null}
            <span>{buckets[buckets.length - 1]?.label}</span>
          </div>
        ) : null}
      </div>

      <div className="divide-y divide-black/[0.06] rounded-xl border border-black/[0.06] dark:divide-white/[0.08] dark:border-white/[0.08]">
        {activeBuckets.map((bucket) => (
          <div
            className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-[12.5px]"
            key={bucket.bucketKey}
          >
            <div className="font-mono font-medium text-foreground">{bucket.bucketKey}</div>
            <div className="flex items-center gap-4 text-[12px] text-foreground-secondary">
              <span>
                {t("In")} {formatTokenNumber(bucket.inputTokens, locale, t)}
              </span>
              <span>
                {t("Out")} {formatTokenNumber(bucket.outputTokens, locale, t)}
              </span>
              <span>
                {t("{count} calls", { count: bucket.invocationCount })}
              </span>
              <span className="min-w-[72px] text-right font-mono font-medium text-foreground">
                {formatTokenNumber(bucket.totalTokens, locale, t)}
              </span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function BreakdownRow({
  icon,
  primary,
  secondary,
  totalLabel,
  totalTitle,
  inputLabel,
  outputLabel,
  cacheHitLabel,
  callsLabel,
  sharePercent,
}: {
  icon?: React.ReactNode;
  primary: string;
  secondary?: string | null;
  totalLabel: string;
  totalTitle?: string;
  inputLabel: string;
  outputLabel: string;
  cacheHitLabel?: string | null;
  callsLabel: string;
  sharePercent: number;
}) {
  return (
    <div className="space-y-1.5 px-3.5 py-3">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          {icon ? <span className="shrink-0">{icon}</span> : null}
          <div className="min-w-0">
            <div className="truncate text-[13px] font-medium text-foreground">{primary}</div>
            {secondary ? (
              <div className="truncate text-[11.5px] text-foreground-secondary">{secondary}</div>
            ) : null}
          </div>
        </div>
        <div className="shrink-0 text-right">
          <div
            className="font-mono text-[13px] font-medium text-foreground"
            title={totalTitle}
          >
            {totalLabel}
          </div>
          <div className="text-[11px] text-foreground-secondary">{sharePercent.toFixed(1)}%</div>
        </div>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-black/[0.06] dark:bg-white/[0.08]">
        <div
          className="h-full rounded-full bg-foreground/75 transition-all"
          style={{ width: `${Math.max(sharePercent > 0 ? 2 : 0, Math.min(100, sharePercent))}%` }}
        />
      </div>
      <div className="flex flex-wrap items-center gap-3 text-[11.5px] text-foreground-secondary">
        <span>{inputLabel}</span>
        {cacheHitLabel ? <span>{cacheHitLabel}</span> : null}
        <span>{outputLabel}</span>
        <span className="ml-auto">{callsLabel}</span>
      </div>
    </div>
  );
}

function ModelBreakdownView({
  items,
  providers,
  models,
  locale,
  t,
}: {
  items: ReadonlyArray<PersonalUsageModelItem>;
  providers: ReadonlyArray<{ id: string; name?: string }>;
  models: ReadonlyArray<{ modelId: string; name?: string }>;
  locale: string;
  t: (key: string, params?: Record<string, string | number>) => string;
}) {
  return (
    <div className="divide-y divide-black/[0.06] rounded-xl border border-black/[0.06] dark:divide-white/[0.08] dark:border-white/[0.08]">
      {items.map((item) => {
        const display = resolveModelItemDisplay(item, providers, models, t);
        return (
          <BreakdownRow
            callsLabel={t("{count} calls", { count: item.invocationCount })}
            inputLabel={`${t("Input tokens")}: ${formatTokenNumber(item.inputTokens, locale, t)}`}
            key={item.key}
            outputLabel={`${t("Output tokens")}: ${formatTokenNumber(item.outputTokens, locale, t)}`}
            primary={display.primary}
            secondary={display.secondary}
            sharePercent={item.sharePercent}
            totalLabel={formatTokenNumber(item.totalTokens, locale, t)}
            totalTitle={formatExactTokenNumber(item.totalTokens, locale)}
            cacheHitLabel={formatRowCacheHit(item.cachedInputTokens, item.inputTokens, t)}
          />
        );
      })}
    </div>
  );
}

function formatRowCacheHit(
  cachedInputTokens: number | null | undefined,
  inputTokens: number | null | undefined,
  t: (key: string, params?: Record<string, string | number>) => string
): string | null {
  const rate = computeRatioPercent(cachedInputTokens, inputTokens);
  if (rate === null || !cachedInputTokens || cachedInputTokens <= 0) return null;
  return t("Cache hit {rate}%", { rate: trimTrailingZeros(rate.toFixed(1)) });
}

function BotBreakdownView({
  items,
  locale,
  t,
}: {
  items: ReadonlyArray<PersonalUsageBotItem>;
  locale: string;
  t: (key: string, params?: Record<string, string | number>) => string;
}) {
  return (
    <div className="divide-y divide-black/[0.06] rounded-xl border border-black/[0.06] dark:divide-white/[0.08] dark:border-white/[0.08]">
      {items.map((item) => (
        <BreakdownRow
          callsLabel={t("{count} calls", { count: item.invocationCount })}
          icon={
            !item.system && !item.deleted && item.botId ? (
              <BotAvatar
                bot={{
                  id: item.botId,
                  icon: item.botIcon ?? "chip",
                  color: item.botColor ?? "#4f7cff",
                  hasAvatar: item.hasAvatar ?? false,
                  updatedAt: item.botUpdatedAt ?? undefined,
                }}
                mode="still"
                size="sm"
              />
            ) : item.system ? (
              <Sparkles aria-hidden className="size-4 text-foreground-secondary" />
            ) : (
              <Bot aria-hidden className="size-4 text-foreground-secondary" />
            )
          }
          inputLabel={`${t("Input tokens")}: ${formatTokenNumber(item.inputTokens, locale, t)}`}
          key={item.key}
          outputLabel={`${t("Output tokens")}: ${formatTokenNumber(item.outputTokens, locale, t)}`}
          primary={resolveBotItemDisplay(item, t)}
          sharePercent={item.sharePercent}
          totalLabel={formatTokenNumber(item.totalTokens, locale, t)}
          totalTitle={formatExactTokenNumber(item.totalTokens, locale)}
          cacheHitLabel={formatRowCacheHit(item.cachedInputTokens, item.inputTokens, t)}
        />
      ))}
    </div>
  );
}

function TaskTypeBreakdownView({
  items,
  locale,
  t,
}: {
  items: ReadonlyArray<PersonalUsageTaskTypeItem>;
  locale: string;
  t: (key: string, params?: Record<string, string | number>) => string;
}) {
  return (
    <div className="divide-y divide-black/[0.06] rounded-xl border border-black/[0.06] dark:divide-white/[0.08] dark:border-white/[0.08]">
      {items.map((item) => (
        <BreakdownRow
          callsLabel={t("{count} calls", { count: item.invocationCount })}
          icon={<TaskTypeIcon taskType={item.taskType} />}
          inputLabel={`${t("Input tokens")}: ${formatTokenNumber(item.inputTokens, locale, t)}`}
          key={item.taskType}
          outputLabel={`${t("Output tokens")}: ${formatTokenNumber(item.outputTokens, locale, t)}`}
          primary={t(TASK_TYPE_LABEL_KEYS[item.taskType])}
          sharePercent={item.sharePercent}
          totalLabel={formatTokenNumber(item.totalTokens, locale, t)}
          totalTitle={formatExactTokenNumber(item.totalTokens, locale)}
          cacheHitLabel={formatRowCacheHit(item.cachedInputTokens, item.inputTokens, t)}
        />
      ))}
    </div>
  );
}
