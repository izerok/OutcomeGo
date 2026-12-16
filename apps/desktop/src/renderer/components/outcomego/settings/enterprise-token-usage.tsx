import type { PersonalEnterpriseTokenUsageView } from "@outcomego/contracts/model-governance";
import { useCallback, useEffect, useState } from "react";
import { api } from "../../../client/outcomego-api";
import { useI18n } from "../../../lib/i18n";
import { requestErrorMessage, withDeadline } from "../../../lib/request-errors";
import { LoadingOrb } from "../../ui/loading-orb";
import { SettingsGroup, SettingsIntro, SettingsRow, settingsSecondaryButton } from "./ui";

export interface FormattedEnterpriseTokenUsage {
  totalLabel: string;
  inputLabel: string;
  outputLabel: string;
  windowLabel: string;
  hasIncompleteRecords: boolean;
  statusNote: string | null;
}

const nonNegativeInt = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : null;

const formatCount = (
  value: number | null | undefined,
  status: PersonalEnterpriseTokenUsageView["status"],
  locale: string,
  t: (key: string) => string
): string => {
  if (status === "updating") return t("Updating…");
  if (status === "not_applicable") return t("Not applicable");
  if (status !== "ready" || value === null || value === undefined || !Number.isFinite(value)) {
    return t("Unknown");
  }
  return new Intl.NumberFormat(locale).format(value);
};

const WINDOW_LABELS: Record<string, string> = {
  current_period: "Current period",
  current_month: "Current period",
  today: "Today",
  last_7_days: "Last 7 days",
  last_30_days: "Last 30 days",
};

export function formatEnterpriseTokenUsageDisplay(
  raw: PersonalEnterpriseTokenUsageView,
  locale = "en-US",
  t: (key: string) => string = (key) => key
): FormattedEnterpriseTokenUsage {
  const statusCandidate = raw.status;
  const rawStatus: PersonalEnterpriseTokenUsageView["status"] =
    statusCandidate === "ready" ||
    statusCandidate === "unknown" ||
    statusCandidate === "updating" ||
    statusCandidate === "not_applicable"
      ? statusCandidate
      : "unknown";
  const total = rawStatus === "ready" ? nonNegativeInt(raw.totalTokens) : null;
  const status = rawStatus === "ready" && total === null ? "unknown" : rawStatus;
  const input = status === "ready" ? nonNegativeInt(raw.inputTokens) : null;
  const output = status === "ready" ? nonNegativeInt(raw.outputTokens) : null;

  const hasMissingBreakdown =
    status === "ready" &&
    ((raw.inputTokens !== undefined && input === null) ||
      (raw.outputTokens !== undefined && output === null));
  const hasIncompleteRecords = status === "unknown" || status === "updating" || hasMissingBreakdown;

  const statusNote =
    status === "updating"
      ? t("Usage statistics are currently updating. Some recent records may not be included yet.")
      : status === "unknown"
        ? t("Some usage records are unavailable or incomplete, so totals are shown as Unknown.")
        : status === "not_applicable"
          ? t("Token metering is not applicable for this enterprise workspace.")
          : hasMissingBreakdown
            ? t("Some input or output token details are incomplete and shown as Unknown.")
            : null;

  return {
    totalLabel: formatCount(total, status, locale, t),
    inputLabel: formatCount(input, status, locale, t),
    outputLabel: formatCount(output, status, locale, t),
    windowLabel: WINDOW_LABELS[raw.windowLabel] ? t(WINDOW_LABELS[raw.windowLabel]!) : raw.windowLabel,
    hasIncompleteRecords,
    statusNote,
  };
}

export default function EnterpriseTokenUsageSettings({
  client = api,
}: {
  client?: Pick<typeof api, "getPersonalTokenUsage">;
}) {
  const { locale, t } = useI18n();
  const [usage, setUsage] = useState<PersonalEnterpriseTokenUsageView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setUsage(await withDeadline((signal) => client.getPersonalTokenUsage({ signal })));
    } catch (cause) {
      setError(requestErrorMessage(cause, t("Could not load your enterprise token usage. Try again.")));
    } finally {
      setLoading(false);
    }
  }, [client, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const formatted = usage ? formatEnterpriseTokenUsageDisplay(usage, locale, t) : null;

  return (
    <div className="space-y-4" data-enterprise-token-usage="">
      <SettingsIntro>
        {t("Models in this enterprise space are managed centrally by your administrator. Only your own read-only token usage is shown here.")}
      </SettingsIntro>
      {loading && !usage ? (
        <SettingsGroup>
          <div className="flex min-h-[72px] items-center gap-2 py-4 text-[13px] text-foreground-secondary" role="status">
            <LoadingOrb aria-hidden size={16} />
            {t("Loading token usage…")}
          </div>
        </SettingsGroup>
      ) : error && !usage ? (
        <SettingsGroup>
          <div className="flex min-h-[72px] items-center gap-3 py-4 text-[13px] text-destructive" role="alert">
            <span className="flex-1">{error}</span>
            <button className={settingsSecondaryButton} onClick={() => void load()} type="button">
              {t("Try again")}
            </button>
          </div>
        </SettingsGroup>
      ) : formatted && usage ? (
        <>
          <SettingsGroup>
            <SettingsRow
              title={t("Total tokens")}
              description={t("Read-only usage for your account in the current enterprise space.")}
              control={<span className="font-mono text-[13px] font-medium" data-usage-total="">{formatted.totalLabel}</span>}
            />
            {usage.inputTokens !== undefined ? (
              <SettingsRow
                title={t("Input tokens")}
                control={<span className="font-mono text-[13px] text-foreground-secondary" data-usage-input="">{formatted.inputLabel}</span>}
              />
            ) : null}
            {usage.outputTokens !== undefined ? (
              <SettingsRow
                title={t("Output tokens")}
                control={<span className="font-mono text-[13px] text-foreground-secondary" data-usage-output="">{formatted.outputLabel}</span>}
              />
            ) : null}
            <SettingsRow
              title={t("Reporting window")}
              control={<span className="text-[13px] text-foreground-secondary" data-usage-window="">{formatted.windowLabel}</span>}
            />
            <SettingsRow
              title={t("Last updated")}
              control={
                <span className="text-[12px] text-foreground-secondary">
                  {usage.updatedAt ? new Date(usage.updatedAt).toLocaleString(locale) : t("Unknown")}
                </span>
              }
            />
          </SettingsGroup>
          {formatted.statusNote ? (
            <p className="rounded-xl border border-amber-500/25 bg-amber-500/8 px-3.5 py-2.5 text-[12px] text-amber-800 dark:text-amber-300" data-usage-incomplete="" role="status">
              {formatted.statusNote}
            </p>
          ) : null}
          <div className="flex justify-end">
            <button className={settingsSecondaryButton} disabled={loading} onClick={() => void load()} type="button">
              {t("Refresh")}
            </button>
          </div>
        </>
      ) : null}
    </div>
  );
}
