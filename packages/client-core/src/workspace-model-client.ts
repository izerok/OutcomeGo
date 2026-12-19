import {
  PAUSE_VERIFICATION_DECISIONS,
  parsePersonalTokenUsageDetailsView,
  sanitizePersonalEnterpriseTokenUsageView,
  type PauseVerificationDecision,
  type PersonalEnterpriseTokenUsageView,
  type PersonalTokenUsageDetailsView,
  type PersonalUsagePeriod,
  type WorkspaceModelPolicyView,
} from "@outcomego/contracts/model-governance";
import { OutcomeGoClientError, type createJsonTransport } from "./http";

type Transport = ReturnType<typeof createJsonTransport>;

export interface GetPersonalTokenUsageOptions {
  window?: string;
  signal?: AbortSignal;
}

export interface GetPersonalTokenUsageDetailsOptions {
  period?: PersonalUsagePeriod;
  tzOffsetMinutes?: number;
  signal?: AbortSignal;
}

export interface ResolvePausedRunVerificationOptions {
  note?: string;
  signal?: AbortSignal;
}

export interface ResolvePausedRunVerificationResult {
  runId: string;
  decision: PauseVerificationDecision;
  status: string;
  resumed?: boolean;
  resolvedAt?: string | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const isPauseVerificationDecision = (value: unknown): value is PauseVerificationDecision =>
  typeof value === "string" && (PAUSE_VERIFICATION_DECISIONS as readonly string[]).includes(value);

/**
 * Workspace model governance & personal read-only token usage API client.
 * Applies a mandatory client-side allow-list scrub on `/api/workspace/token-usage`
 * so leaked provider/model/account/cost/budget/other-user fields can never reach UI layers.
 */
export const createWorkspaceModelClient = (transport: Transport) => ({
  getWorkspaceModelPolicy: (signal?: AbortSignal): Promise<WorkspaceModelPolicyView> =>
    transport.request<WorkspaceModelPolicyView>("/api/workspace/model-policy", { signal }),

  getPersonalTokenUsage: async (
    options?: GetPersonalTokenUsageOptions | AbortSignal
  ): Promise<PersonalEnterpriseTokenUsageView> => {
    const resolvedOptions: GetPersonalTokenUsageOptions =
      options && typeof (options as AbortSignal).aborted === "boolean"
        ? { signal: options as AbortSignal }
        : ((options as GetPersonalTokenUsageOptions | undefined) ?? {});
    const query = resolvedOptions.window?.trim()
      ? `?${new URLSearchParams({ window: resolvedOptions.window.trim() }).toString()}`
      : "";
    const raw = await transport.request<unknown>(`/api/workspace/token-usage${query}`, {
      signal: resolvedOptions.signal,
    });
    if (!isRecord(raw)) {
      throw new OutcomeGoClientError(
        "OutcomeGo returned an invalid token usage response",
        "invalid_response"
      );
    }
    return sanitizePersonalEnterpriseTokenUsageView(raw);
  },

  getPersonalTokenUsageDetails: async (
    options?: GetPersonalTokenUsageDetailsOptions | AbortSignal
  ): Promise<PersonalTokenUsageDetailsView> => {
    const resolvedOptions: GetPersonalTokenUsageDetailsOptions =
      options && typeof (options as AbortSignal).aborted === "boolean"
        ? { signal: options as AbortSignal }
        : ((options as GetPersonalTokenUsageDetailsOptions | undefined) ?? {});
    const params = new URLSearchParams();
    if (resolvedOptions.period) params.set("period", resolvedOptions.period);
    if (typeof resolvedOptions.tzOffsetMinutes === "number" && Number.isFinite(resolvedOptions.tzOffsetMinutes)) {
      params.set("tzOffsetMinutes", String(Math.trunc(resolvedOptions.tzOffsetMinutes)));
    }
    const query = params.toString() ? `?${params.toString()}` : "";
    const raw = await transport.request<unknown>(`/api/workspace/token-usage/details${query}`, {
      signal: resolvedOptions.signal,
    });
    if (!isRecord(raw)) {
      throw new OutcomeGoClientError(
        "OutcomeGo returned an invalid personal token usage details response",
        "invalid_response"
      );
    }
    return parsePersonalTokenUsageDetailsView(raw);
  },

  resolvePausedRunVerification: (
    runId: string,
    decision: PauseVerificationDecision,
    options?: ResolvePausedRunVerificationOptions
  ): Promise<ResolvePausedRunVerificationResult> => {
    const normalizedRunId = runId.trim();
    if (!normalizedRunId) {
      throw new OutcomeGoClientError("Run ID is required", "invalid_request");
    }
    if (!isPauseVerificationDecision(decision)) {
      throw new OutcomeGoClientError(
        `Unsupported pause verification decision: ${String(decision)}`,
        "invalid_request"
      );
    }
    const note = options?.note?.trim();
    return transport.request<ResolvePausedRunVerificationResult>(
      `/api/v0/runs/${encodeURIComponent(normalizedRunId)}/verification`,
      {
        method: "POST",
        signal: options?.signal,
        body: JSON.stringify({
          decision,
          ...(note ? { note } : {}),
        }),
      }
    );
  },
});

export type WorkspaceModelClient = ReturnType<typeof createWorkspaceModelClient>;
