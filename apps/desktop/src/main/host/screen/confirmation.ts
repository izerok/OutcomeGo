import type { HighRiskCategory } from "./risk-guard";

export type ScreenConfirmationDecision = "confirm" | "cancel" | "timeout";

export interface ScreenConfirmationRequest {
  requestId: string;
  category: HighRiskCategory;
  action: string;
  matchedRule: string;
  /** Sanitized app/control label for the user; never contains typed secrets. */
  targetSummary: string;
  timeoutMs: number;
}

export interface ScreenConfirmationWindowPayload {
  requestId: string;
  category: HighRiskCategory;
  action: string;
  targetSummary: string;
  timeoutMs: number;
  deadlineAt: number;
  locale: "en-US" | "zh-CN";
}

export interface ScreenActionConfirmer {
  confirm(
    request: ScreenConfirmationRequest,
    signal?: AbortSignal
  ): Promise<ScreenConfirmationDecision>;
  dispose?(): void;
}

/**
 * Pure countdown enforcement helper shared by tests and the Electron confirmation window.
 * Guarantees that expiry always resolves `"timeout"` (treated as cancel per Requirement 7.3)
 * and aborting `signal` always resolves `"cancel"`.
 */
export function awaitConfirmationWithTimeout(
  timeoutMs: number,
  waitForUserDecision: (
    resolveDecision: (decision: "confirm" | "cancel") => void
  ) => () => void,
  signal?: AbortSignal
): Promise<ScreenConfirmationDecision> {
  if (signal?.aborted) {
    return Promise.resolve("cancel");
  }
  const effectiveTimeoutMs = Math.max(1, Math.round(timeoutMs));

  return new Promise<ScreenConfirmationDecision>((resolve) => {
    let settled = false;
    let cleanupUserWait: (() => void) | undefined;

    const finish = (decision: ScreenConfirmationDecision) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      cleanupUserWait?.();
      resolve(decision);
    };

    const onAbort = () => finish("cancel");
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      finish("timeout");
    }, effectiveTimeoutMs);

    cleanupUserWait = waitForUserDecision((decision) => finish(decision));
  });
}
