import { readFileSync } from "node:fs";
import type { CliOptions } from "./arguments";
import { installationCommand, renderSummary } from "./command-ui";
import { installationExists, parseEnvironment, type InstallationPaths } from "./config";
import { CLI_VERSION } from "./constants";
import {
  assertPersonalInstallationForModelMutation,
  detectInstallationSpaceMode,
  spaceModeLabel,
  type CliSpaceMode,
} from "./enterprise-guard";
import { healthUrl } from "./health";
import { cliTranslate } from "./localization";
import { providerConnectionCommand } from "./provider-connection";
import { SystemCommandRunner } from "./process";
import { CliError, errorMessage } from "./errors";
import { runInteractiveSession } from "./interactive-session";
import { ModelSession } from "./model-session";
import { createModelSettingsAPI } from "./model-settings";
import { printMessage } from "./terminal";

export interface CliTokenUsageView {
  spaceMode: CliSpaceMode;
  spaceId: string | null;
  status: "ready" | "unknown" | "updating";
  totalTokens: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  windowLabel: string;
  updatedAt: string | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const optionalTokenCount = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;

/**
 * Strictly allowlist personal read-only token usage fields (017.2 PersonalEnterpriseTokenUsageView).
 * Never retains providerId, modelId, accountId, cost, budget, quotaLimit, or other members' fields.
 */
export const sanitizeTokenUsageView = (
  raw: unknown,
  fallbackSpaceMode: CliSpaceMode
): CliTokenUsageView => {
  if (!isRecord(raw)) {
    return {
      spaceMode: fallbackSpaceMode,
      spaceId: null,
      status: "unknown",
      totalTokens: null,
      inputTokens: null,
      outputTokens: null,
      windowLabel: cliTranslate("Current window"),
      updatedAt: null,
    };
  }
  const status: CliTokenUsageView["status"] =
    raw.status === "ready" || raw.status === "updating" || raw.status === "unknown"
      ? raw.status
      : "unknown";
  const spaceMode: CliSpaceMode =
    raw.spaceMode === "enterprise" || raw.spaceMode === "personal"
      ? raw.spaceMode
      : fallbackSpaceMode;
  const spaceId =
    typeof raw.spaceId === "string" && raw.spaceId.trim() ? raw.spaceId.trim() : null;
  const windowLabel =
    typeof raw.windowLabel === "string" && raw.windowLabel.trim()
      ? raw.windowLabel.trim()
      : cliTranslate("Current window");
  const updatedAt =
    typeof raw.updatedAt === "string" && raw.updatedAt.trim() ? raw.updatedAt.trim() : null;
  return {
    spaceMode,
    spaceId,
    status,
    totalTokens: status === "ready" ? optionalTokenCount(raw.totalTokens) : null,
    inputTokens: status === "ready" ? optionalTokenCount(raw.inputTokens) : null,
    outputTokens: status === "ready" ? optionalTokenCount(raw.outputTokens) : null,
    windowLabel,
    updatedAt,
  };
};

const formatTokenMetric = (
  value: number | null,
  status: CliTokenUsageView["status"]
): string => {
  if (status === "updating") return cliTranslate("Updating");
  if (value === null) return cliTranslate("Unknown");
  return value.toLocaleString("en-US");
};

export const readModelUsage = async (
  paths: InstallationPaths,
  fetchImpl: typeof fetch = fetch
): Promise<{ usage: CliTokenUsageView; note?: string }> => {
  if (!installationExists(paths)) {
    throw new CliError(
      `OutcomeGo is not installed at ${paths.directory}. Run outcomego install first, or select an installation with --dir.`
    );
  }
  const spaceMode = detectInstallationSpaceMode(paths);
  const unavailable = (note: string): { usage: CliTokenUsageView; note: string } => ({
    usage: {
      spaceMode,
      spaceId: null,
      status: "unknown",
      totalTokens: null,
      inputTokens: null,
      outputTokens: null,
      windowLabel: cliTranslate("Current window"),
      updatedAt: null,
    },
    note,
  });
  const unavailableNote =
    spaceMode === "enterprise"
      ? cliTranslate(
          "Enterprise workspace models are managed centrally by OutcomeGo Hub. Open Settings → Token Usage in the OutcomeGo app to view your personal read-only token usage."
        )
      : cliTranslate(
          "Token usage summary is unavailable from the server right now. Check Settings → Token Usage in the OutcomeGo app or ensure the server is running."
        );
  try {
    const env = parseEnvironment(readFileSync(paths.environment, "utf8"));
    const token = env.get("OUTCOMEGO_CONTROL_TOKEN")?.trim() || undefined;
    const base = healthUrl(paths);
    const requestUsage = (pathname: string) =>
      fetchImpl(new URL(pathname, base), {
        headers: token ? { authorization: `Bearer ${token}` } : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
      });
    let response = await requestUsage(
      token ? "/api/internal/workspace/token-usage" : "/api/workspace/token-usage"
    );
    if (token && response.status === 404) {
      response = await requestUsage("/api/workspace/token-usage");
    }
    if (!response.ok) return unavailable(unavailableNote);
    const body = await response.json().catch(() => null);
    if (!isRecord(body)) return unavailable(unavailableNote);
    const usage = sanitizeTokenUsageView(body, spaceMode);
    return {
      usage,
      ...(usage.status !== "ready"
        ? {
            note:
              spaceMode === "enterprise"
                ? cliTranslate(
                    "Personal enterprise token usage is read-only and managed by OutcomeGo Hub."
                  )
                : undefined,
          }
        : {}),
    };
  } catch {
    return unavailable(unavailableNote);
  }
};

export const modelUsageCommand = async (
  paths: InstallationPaths,
  options: Pick<CliOptions, "json"> = {},
  fetchImpl: typeof fetch = fetch
): Promise<CliTokenUsageView> => {
  const { usage, note } = await readModelUsage(paths, fetchImpl);
  if (options.json) {
    console.log(JSON.stringify(usage));
    return usage;
  }
  const statusLabel =
    usage.status === "ready"
      ? cliTranslate("Ready")
      : usage.status === "updating"
        ? cliTranslate("Updating")
        : cliTranslate("Unknown");
  const rows: Array<{ label: string; value: string }> = [
    { label: cliTranslate("Space"), value: spaceModeLabel(usage.spaceMode) },
    { label: cliTranslate("Status"), value: statusLabel },
    { label: cliTranslate("Window"), value: usage.windowLabel },
    { label: cliTranslate("Total tokens"), value: formatTokenMetric(usage.totalTokens, usage.status) },
  ];
  if (usage.inputTokens !== null) {
    rows.push({
      label: cliTranslate("Input tokens"),
      value: formatTokenMetric(usage.inputTokens, usage.status),
    });
  }
  if (usage.outputTokens !== null) {
    rows.push({
      label: cliTranslate("Output tokens"),
      value: formatTokenMetric(usage.outputTokens, usage.status),
    });
  }
  if (usage.updatedAt) {
    rows.push({ label: cliTranslate("Updated at"), value: usage.updatedAt });
  }
  const notes: Array<{ text: string; tone?: "info" | "muted" | "warning" | "success" | "error" }> = [];
  if (note) notes.push({ text: note, tone: "info" });
  else if (usage.spaceMode === "enterprise") {
    notes.push({
      text: cliTranslate("Personal enterprise token usage is read-only and managed by OutcomeGo Hub."),
      tone: "muted",
    });
  }
  console.log(renderSummary("model", cliTranslate("TOKEN USAGE"), rows, notes));
  return usage;
};

export const modelCommand = async (paths: InstallationPaths): Promise<void> => {
  assertPersonalInstallationForModelMutation(paths, "model");
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    throw new CliError(
      "outcomego model needs an interactive terminal. Use outcomego model list or outcomego model use <provider> <model> for scripts; use outcomego model --help for details."
    );
  if (process.env.TERM === "dumb")
    throw new CliError(
      "The model editor needs a terminal with cursor support. Open a regular terminal, or use outcomego model list and outcomego model use <provider> <model>."
    );
  if (!installationExists(paths))
    throw new CliError(
      `OutcomeGo is not installed at ${paths.directory}. Run outcomego install first, or select an installation with --dir.`
    );
  const session = new ModelSession(createModelSettingsAPI(paths), CLI_VERSION, (provider) =>
    installationCommand(paths, `provider login ${provider}`)
  );
  printMessage("Loading inference and transcription settings…");
  await session.load();
  for (;;) {
    const outcome = await runInteractiveSession(
      session,
      "Model selection cancelled. Unsaved edits were discarded."
    );
    if (!outcome || outcome === true) break;
    let error: string | undefined;
    let cancelled = false;
    try {
      const result = await providerConnectionCommand(
        paths,
        new SystemCommandRunner(),
        outcome.connectProvider,
        outcome.authType ??
          (outcome.connectProvider === "openai-codex" ||
          outcome.connectProvider === "google-ai-ultra"
            ? "oauth"
            : "api_key")
      );
      cancelled = result === "cancelled";
    } catch (cause) {
      error = errorMessage(cause);
    }
    await session.providerConnected(
      error,
      cancelled ? undefined : outcome.connectProvider,
      cancelled
    );
  }
  console.log(
    renderSummary(
      "model",
      "SAVED SETTINGS",
      [
        {
          label: "Inference",
          value: session.savedInference?.modelId
            ? `${session.savedInference.providerId}/${session.savedInference.modelId}`
            : session.savedInference
              ? "No model selected"
              : "Could not load",
        },
        { label: "Thinking", value: session.savedInference?.reasoning ?? "Unknown" },
        {
          label: "Transcription",
          value: session.savedTranscription
            ? session.savedTranscription.enabled
              ? session.savedTranscription.model
              : "Disabled"
            : "Could not load",
        },
      ],
      [{ text: "Only changes confirmed with Save were applied.", tone: "muted" }]
    )
  );
};
