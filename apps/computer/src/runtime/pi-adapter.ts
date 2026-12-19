import {
  PI_RUNTIME_ENGINE,
  type ComputerEvent,
  type ComputerTurnRequest,
  type RetryBudget,
} from "@outcomego/contracts";
import type { ComputerEnterprisePolicyEnvelope } from "@outcomego/contracts/service-protocol";
import { isEnterpriseComputerMode } from "../model-execution-gateway";
import type {
  ActiveTurnHandle,
  AgentRuntimeAdapter,
  CancelTurnOptions,
  CancelTurnResult,
  RuntimePolicyContext,
} from "./adapter";

export interface PiRetrySettings {
  enabled: boolean;
  maxRetries: number;
}

/**
 * Resolves Pi's internal retry policy.
 *
 * - Enterprise mode (or any Hub-owned / disallowed internal retry budget):
 *   forces `{ enabled: false, maxRetries: 0 }` to eliminate multi-layer retry amplification with Hub 003.
 * - Personal mode: preserves default `{ enabled: true, maxRetries: 3 }` unless bounded by `RetryBudget`.
 */
export function resolvePiRetrySettings(
  enterprisePolicy?: ComputerEnterprisePolicyEnvelope | null,
  retryBudget?: RetryBudget | null,
  env: NodeJS.ProcessEnv = process.env
): PiRetrySettings {
  const enterprise = isEnterpriseComputerMode(enterprisePolicy, env);
  if (
    enterprise ||
    retryBudget?.retryOwner === "hub" ||
    retryBudget?.allowPiInternalRetries === false
  ) {
    return { enabled: false, maxRetries: 0 };
  }
  const boundedRetries =
    typeof retryBudget?.maxTransientRetries === "number" &&
    Number.isFinite(retryBudget.maxTransientRetries)
      ? Math.max(0, Math.trunc(retryBudget.maxTransientRetries))
      : 3;
  return {
    enabled: boundedRetries > 0,
    maxRetries: boundedRetries,
  };
}

export interface PiRuntimeAdapterCallbacks {
  startPiTurn: (
    request: ComputerTurnRequest,
    policyContext: RuntimePolicyContext
  ) => Promise<AsyncIterable<ComputerEvent>>;
  cancelPiTurn: (runId: string, options?: CancelTurnOptions) => Promise<boolean>;
  disposePiBotSessions: (botId: string, reason?: string) => Promise<void>;
}

/**
 * Default Pi runtime adapter implementing `AgentRuntimeAdapter`.
 * Keeps personal-space execution 100% compatible while enforcing single-sided retry rules in enterprise mode.
 */
export class PiRuntimeAdapter implements AgentRuntimeAdapter {
  readonly engine = PI_RUNTIME_ENGINE;

  constructor(private readonly callbacks: PiRuntimeAdapterCallbacks) {}

  async startTurn(
    request: ComputerTurnRequest,
    policyContext: RuntimePolicyContext
  ): Promise<ActiveTurnHandle> {
    const events = await this.callbacks.startPiTurn(request, policyContext);
    return {
      runId: request.runId,
      botId: request.botId,
      contextSessionId: request.contextSessionId,
      engine: this.engine,
      events,
    };
  }

  async cancelTurn(runId: string, options?: CancelTurnOptions): Promise<CancelTurnResult> {
    const cancelled = await this.callbacks.cancelPiTurn(runId, options);
    return { cancelled };
  }

  async disposeBotSessions(botId: string, reason?: string): Promise<void> {
    await this.callbacks.disposePiBotSessions(botId, reason);
  }
}
