import {
  ACP_RUNTIME_ENGINE,
  DEFAULT_RUNTIME_ENGINE,
  isRuntimeEngine,
  PI_RUNTIME_ENGINE,
  type ComputerEvent,
  type ComputerTurnRequest,
  type RetryBudget,
  type RuntimeEngine,
} from "@outcomego/contracts";
import type { TargetComputerContext } from "@outcomego/contracts/execution-environment";
import type { ComputerEnterprisePolicyEnvelope } from "@outcomego/contracts/service-protocol";

export interface RuntimePolicyContext {
  enterprisePolicy?: ComputerEnterprisePolicyEnvelope | null;
  retryBudget?: RetryBudget | null;
  targetComputerContext?: TargetComputerContext | null;
  desktopRequired?: boolean;
  signal?: AbortSignal;
}

export interface ActiveTurnHandle {
  runId: string;
  botId: string;
  contextSessionId: string;
  engine: RuntimeEngine;
  events: AsyncIterable<ComputerEvent>;
}

export interface CancelTurnOptions {
  reason?: "user_message" | "parent_message" | "stop";
  recovery?: boolean;
  source?: "client_disconnected" | "setup_aborted";
}

export interface CancelTurnResult {
  cancelled: boolean;
}

/**
 * Unified agent runtime execution contract.
 * Default engine is `"pi"`, with `"acp"` reserved for enterprise-admitted ACP adapters.
 */
export interface AgentRuntimeAdapter {
  readonly engine: RuntimeEngine;
  startTurn(
    request: ComputerTurnRequest,
    policyContext: RuntimePolicyContext
  ): Promise<ActiveTurnHandle>;
  cancelTurn(runId: string, options?: CancelTurnOptions): Promise<CancelTurnResult>;
  disposeBotSessions(botId: string, reason?: string): Promise<void>;
}

/**
 * Registry mapping `RuntimeEngine` (`"pi"` default, `"acp"` reserved) to concrete adapters.
 */
export class RuntimeRegistry {
  readonly defaultEngine: RuntimeEngine = DEFAULT_RUNTIME_ENGINE;
  readonly reservedEngines: readonly RuntimeEngine[] = [PI_RUNTIME_ENGINE, ACP_RUNTIME_ENGINE];
  private readonly adapters = new Map<RuntimeEngine, AgentRuntimeAdapter>();

  constructor(initialAdapters: readonly AgentRuntimeAdapter[] = []) {
    for (const adapter of initialAdapters) {
      this.register(adapter);
    }
  }

  register(adapter: AgentRuntimeAdapter): void {
    if (!isRuntimeEngine(adapter.engine)) {
      throw new Error(`Unsupported runtime engine: ${String(adapter.engine)}`);
    }
    this.adapters.set(adapter.engine, adapter);
  }

  unregister(engine: RuntimeEngine): boolean {
    return this.adapters.delete(engine);
  }

  has(engine: RuntimeEngine): boolean {
    return this.adapters.has(engine);
  }

  get(engine?: RuntimeEngine | null): AgentRuntimeAdapter | undefined {
    const target = engine ?? this.defaultEngine;
    if (!isRuntimeEngine(target)) return undefined;
    return this.adapters.get(target);
  }

  resolve(engine?: unknown): AgentRuntimeAdapter {
    const requested = engine === undefined || engine === null ? this.defaultEngine : engine;
    if (!isRuntimeEngine(requested)) {
      throw new Error(`Unsupported runtime engine: ${String(requested)}`);
    }
    const adapter = this.adapters.get(requested);
    if (!adapter) {
      throw new Error(`Runtime engine "${requested}" is not registered`);
    }
    return adapter;
  }

  registeredEngines(): RuntimeEngine[] {
    return [...this.adapters.keys()];
  }
}
