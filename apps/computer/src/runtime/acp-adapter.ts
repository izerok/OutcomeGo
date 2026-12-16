import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACP_RUNTIME_ENGINE,
  type ComputerEvent,
  type ComputerTurnRequest,
  type RunSideEffectSummary,
  type SideEffectClassification,
  type UsageStatus,
} from "@outcomego/contracts";
import {
  agentProcessGroupSignaler,
  sanitizedAgentEnvironment,
  signalAgentProcess,
  spawnAgentProcess,
} from "../agent-process";
import { ComputerEventQueue } from "../computer-event-queue";
import type { DynamicNamespaceDefinition } from "../dynamic-tool-gateway";
import {
  isEnterpriseComputerMode,
  ModelExecutionGateway,
  parseEnterprisePolicyEnvelope,
  type AcpAdmissionPolicyEnvelope,
  type AcpMeteringMode,
  type EnterpriseHubRoute,
  type ExtendedEnterprisePolicyEnvelope,
} from "../model-execution-gateway";
import type {
  ActiveTurnHandle,
  AgentRuntimeAdapter,
  CancelTurnOptions,
  CancelTurnResult,
  RuntimePolicyContext,
} from "./adapter";
import {
  AcpToolBridge,
  type AcpToolExecutor,
} from "./acp-tool-bridge";
import { toolItem } from "./content";
import { buildAcpUsageReportedEvent } from "./inference-metrics";

export const ACP_ENTERPRISE_ADMISSION_CAPABILITIES = [
  "acp_enterprise_admission",
  "acp_enterprise_admission_v1",
] as const;

export interface AcpAdapterDescriptor {
  adapterId: string;
  displayName?: string;
  version: string;
  command: string;
  args?: readonly string[];
  meteringMode: AcpMeteringMode;
  modelSourceMode: "hub_managed" | "personal";
  supportsHubGateway?: boolean;
  supportsUsageReporting?: boolean;
  requiresPersonalLogin?: boolean;
  usesPersonalApiKey?: boolean;
  directThirdPartyModel?: boolean;
  usesLocalModel?: boolean;
}

export interface AcpAdmissionValidationResult {
  allowed: boolean;
  reasonCode?: string;
  message?: string;
  adapter?: AcpAdapterDescriptor;
  admission?: AcpAdmissionPolicyEnvelope;
  route?: EnterpriseHubRoute;
  meteringMode?: AcpMeteringMode;
  hardBudgetEnforced?: boolean;
  allowUnderHardBudget?: boolean;
}

export interface AcpHandleRevocationContext {
  runId: string;
  botId: string;
  computerId: string;
  adapterId: string;
  reason: string;
}

export interface AcpRuntimeAdapterOptions {
  modelGateway?: ModelExecutionGateway;
  adapters?: readonly AcpAdapterDescriptor[];
  computerId?: string;
  workspaceRoot?: string;
  tempRoot?: string;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  cancelGraceMs?: number;
  killGraceMs?: number;
  turnTimeoutMs?: number;
  resolveDynamicCatalog?: (request: ComputerTurnRequest) => readonly DynamicNamespaceDefinition[];
  executeTool?: AcpToolExecutor;
  onAuditEvent?: (event: Record<string, unknown>) => void;
  onRevokeHandle?: (handle: string, context: AcpHandleRevocationContext) => void | Promise<void>;
}

/**
 * Extended `turn.completed` payload preserving full compatibility with `parseComputerEvent`
 * and `apps/worker/src/projection.ts` while carrying structured Spec 017.6 pause metadata.
 */
export type AcpTurnCompletedEvent = Extract<ComputerEvent, { type: "turn.completed" }> & {
  pauseReasonCode?: string;
  externalSideEffectState?: "none" | "pending_verify" | "confirmed";
  pendingSideEffects?: RunSideEffectSummary[];
  computerId?: string;
};

interface ActiveAcpTurn {
  runId: string;
  botId: string;
  contextSessionId: string;
  computerId: string;
  adapterId: string;
  turnId: string;
  child: ChildProcess;
  groupSignaler: (signal: NodeJS.Signals) => boolean;
  isolatedDir: string;
  queue: ComputerEventQueue;
  toolBridge: AcpToolBridge;
  routeHandle: string | null;
  enterpriseMode: boolean;
  meteringMode: AcpMeteringMode;
  hardBudgetEnforced: boolean;
  allowUnderHardBudget: boolean;
  sessionAttached: boolean;
  startedItems: Set<string>;
  assistantOrdinal: number;
  receivedCompleted: boolean;
  externalProgressUnknown: boolean;
  budgetPaused: boolean;
  budgetPauseMessage: string | null;
  cancelled: boolean;
  cancelReason: string | null;
  revocationTriggered: boolean;
  handleRevoked: boolean;
  settled: boolean;
  terminating: Promise<void> | null;
  closedPromise: Promise<void>;
  resolveClosed: () => void;
  turnTimer?: ReturnType<typeof setTimeout>;
}

const DEFAULT_CANCEL_GRACE_MS = 1_500;
const DEFAULT_KILL_GRACE_MS = 1_500;
const DEFAULT_TURN_TIMEOUT_MS = 10 * 60_000;

const EXTRA_STRIPPED_ENV_PREFIXES = [
  "OPENAI_",
  "ANTHROPIC_",
  "GOOGLE_",
  "GEMINI_",
  "OPENROUTER_",
  "GITHUB_",
  "GH_",
  "CODEX_",
  "PI_",
  "NPM_CONFIG_",
  "CLAUDE_",
  "CURSOR_",
  "AWS_",
  "AZURE_",
] as const;

const EXTRA_STRIPPED_ENV_KEYS = new Set([
  "OUTCOMEGO_AGENT_DATA_ROOT",
  "OUTCOMEGO_CONTROL_TOKEN",
  "OUTCOMEGO_HUB_INSTANCE_TOKEN",
  "OUTCOMEGO_HUB_ROUTE_HANDLE",
  "OUTCOMEGO_HUB_INVOCATION_TOKEN",
  "OUTCOMEGO_HUB_GATEWAY_URL",
  "OUTCOMEGO_HUB_URL",
  "SSH_AUTH_SOCK",
  "SSH_AGENT_PID",
  "XDG_CONFIG_DIRS",
  "XDG_DATA_DIRS",
]);

const sanitizePathSegment = (value: string): string =>
  value.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "default";

const delay = (ms: number): Promise<void> =>
  new Promise((resolveDelay) => {
    const timer = setTimeout(resolveDelay, ms);
    timer.unref?.();
  });

const isChildAlive = (child: ChildProcess): boolean =>
  Boolean(child.pid) && child.exitCode === null && child.signalCode === null;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * Builds a strictly isolated environment for an ACP child process:
 * - Reuses `sanitizedAgentEnvironment` to strip all host secrets, tokens, and `DATABASE_URL` / `OUTCOMEGO_PI_AGENT_DIR`.
 * - Strips third-party provider keys and personal config pointers.
 * - Forces isolated temporary `HOME` and `XDG_CONFIG_HOME` directories so the subprocess cannot read `~/.config`.
 * - Injects only minimal short-lived controlled handles in enterprise mode.
 */
export function buildIsolatedAcpEnvironment(input: {
  baseEnv: NodeJS.ProcessEnv;
  isolatedHomeDir: string;
  isolatedXdgConfigDir: string;
  isolatedXdgCacheDir: string;
  isolatedXdgDataDir: string;
  isolatedTmpDir: string;
  runId: string;
  botId: string;
  computerId: string;
  adapterId: string;
  enterpriseMode: boolean;
  route?: EnterpriseHubRoute;
}): NodeJS.ProcessEnv {
  const sanitized = sanitizedAgentEnvironment(input.baseEnv);
  for (const key of Object.keys(sanitized)) {
    if (
      EXTRA_STRIPPED_ENV_KEYS.has(key) ||
      EXTRA_STRIPPED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))
    ) {
      delete sanitized[key];
    }
  }

  return {
    ...sanitized,
    HOME: input.isolatedHomeDir,
    XDG_CONFIG_HOME: input.isolatedXdgConfigDir,
    XDG_CACHE_HOME: input.isolatedXdgCacheDir,
    XDG_DATA_HOME: input.isolatedXdgDataDir,
    TMPDIR: input.isolatedTmpDir,
    OUTCOMEGO_ACP_RUN_ID: input.runId,
    OUTCOMEGO_ACP_BOT_ID: input.botId,
    OUTCOMEGO_ACP_COMPUTER_ID: input.computerId,
    OUTCOMEGO_ACP_ADAPTER_ID: input.adapterId,
    OUTCOMEGO_ACP_SPACE_MODE: input.enterpriseMode ? "enterprise" : "personal",
    ...(input.enterpriseMode && input.route
      ? {
          OUTCOMEGO_ACP_MODEL_SOURCE: "hub_managed",
          OUTCOMEGO_ACP_DISABLE_PERSONAL_LOGIN: "1",
          OUTCOMEGO_HUB_GATEWAY_URL: input.route.gatewayUrl,
          OUTCOMEGO_ACP_ROUTE_HANDLE: input.route.routeHandle,
        }
      : {}),
  };
}

/**
 * Performs the mandatory Computer-side dual admission check before spawning any ACP subprocess
 * in enterprise mode (Spec 017.6 §3.2 & §4.2).
 */
export function validateAcpEnterpriseAdmission(input: {
  policy: ExtendedEnterprisePolicyEnvelope | null;
  requestedAdapterId?: string | null;
  adapters: ReadonlyMap<string, AcpAdapterDescriptor>;
  modelGateway: ModelExecutionGateway;
  now?: number;
}): AcpAdmissionValidationResult {
  const now = input.now ?? Date.now();
  const policy = input.policy;
  if (!policy || !policy.acpAdmission) {
    return {
      allowed: false,
      reasonCode: "acp_admission_missing",
      message: "Enterprise ACP admission policy is missing (Fail-Closed).",
    };
  }

  const admission = policy.acpAdmission;
  if (admission.policyConfirmed === false || admission.revoked === true) {
    return {
      allowed: false,
      reasonCode: admission.revoked ? "acp_admission_revoked" : "policy_unconfirmed",
      message: admission.revoked
        ? "Enterprise ACP admission has been revoked by Hub policy."
        : "Enterprise ACP admission policy cannot be confirmed (Fail-Closed).",
    };
  }

  const expiresMs = admission.expiresAt ? Date.parse(admission.expiresAt) : Number.NaN;
  if (!Number.isFinite(expiresMs) || expiresMs <= now) {
    return {
      allowed: false,
      reasonCode: "acp_admission_expired",
      message: "Enterprise ACP admission token is missing or expired (Fail-Closed).",
    };
  }

  const adapterId =
    input.requestedAdapterId?.trim() ||
    policy.acpAdapterId?.trim() ||
    admission.adapterId.trim();
  if (!adapterId || !admission.adapterId || adapterId !== admission.adapterId) {
    return {
      allowed: false,
      reasonCode: "acp_adapter_not_whitelisted",
      message: `ACP adapter "${adapterId || "unspecified"}" is not admitted by Hub enterprise policy.`,
    };
  }

  const adapter = input.adapters.get(adapterId);
  if (!adapter) {
    return {
      allowed: false,
      reasonCode: "acp_adapter_not_registered",
      message: `ACP adapter "${adapterId}" is not registered on this computer.`,
    };
  }

  if (
    admission.allowedVersions &&
    admission.allowedVersions.length > 0 &&
    !admission.allowedVersions.includes(adapter.version)
  ) {
    return {
      allowed: false,
      reasonCode: "acp_version_not_allowed",
      message: `ACP adapter "${adapterId}" version "${adapter.version}" is outside the admitted versions.`,
    };
  }

  // Strictly reject any personal-login, personal-key, third-party-direct, or local-model ACP,
  // even when it claims exact token metering or full usage reporting.
  if (adapter.requiresPersonalLogin || admission.requiresPersonalLogin) {
    return {
      allowed: false,
      reasonCode: "acp_personal_login_forbidden",
      message: "Enterprise ACP adapter cannot require personal account login.",
    };
  }
  if (adapter.usesPersonalApiKey || admission.usesPersonalApiKey) {
    return {
      allowed: false,
      reasonCode: "acp_personal_api_key_forbidden",
      message: "Enterprise ACP adapter cannot use personal API keys.",
    };
  }
  if (adapter.directThirdPartyModel || admission.directThirdPartyModel) {
    return {
      allowed: false,
      reasonCode: "acp_third_party_model_forbidden",
      message: "Enterprise ACP adapter cannot connect directly to third-party model endpoints.",
    };
  }
  if (adapter.usesLocalModel || admission.usesLocalModel) {
    return {
      allowed: false,
      reasonCode: "acp_local_model_forbidden",
      message: "Enterprise ACP adapter cannot execute against local unmanaged models.",
    };
  }

  if (
    policy.modelSourceMode !== "hub_managed" ||
    admission.modelSourceMode !== "hub_managed" ||
    adapter.modelSourceMode !== "hub_managed" ||
    adapter.supportsHubGateway === false
  ) {
    return {
      allowed: false,
      reasonCode: "acp_uncontrolled_model_source",
      message: "Enterprise ACP requires modelSourceMode === \"hub_managed\" exclusively.",
    };
  }

  if (
    policy.costBearer &&
    typeof policy.costBearer.enterpriseId === "string" &&
    !policy.costBearer.enterpriseId.trim()
  ) {
    return {
      allowed: false,
      reasonCode: "cost_bearer_unknown",
      message: "Enterprise ACP cost bearer enterpriseId is invalid.",
    };
  }

  let route: EnterpriseHubRoute;
  try {
    route = input.modelGateway.resolveEnterpriseHubRoute(policy);
  } catch {
    return {
      allowed: false,
      reasonCode: "acp_missing_hub_route_handle",
      message: "Enterprise ACP requires a valid short-lived Hub 003 route handle.",
    };
  }

  const meteringMode: AcpMeteringMode =
    admission.meteringMode ??
    (admission.seatBasedBilling ? "seat_based" : undefined) ??
    adapter.meteringMode;
  const hardBudgetEnforced =
    policy.hardBudgetGuard === true ||
    admission.hardBudgetEnforced === true ||
    admission.requiresHardBudgetGuard === true;
  const allowUnderHardBudget = admission.allowUnderHardBudget === true;

  return {
    allowed: true,
    adapter,
    admission,
    route,
    meteringMode,
    hardBudgetEnforced,
    allowUnderHardBudget,
  };
}

/**
 * Controlled ACP (Agent Client Protocol) runtime adapter implementing `AgentRuntimeAdapter`.
 * Keeps Pi as default engine while providing enterprise dual admission, process-group & HOME/XDG isolation,
 * `AcpToolBridge` side-effect pre-registration, honest usage reporting, hard-budget pause, and
 * `paused_needs_verification` fail-closed interruption handling.
 */
export class AcpRuntimeAdapter implements AgentRuntimeAdapter {
  readonly engine = ACP_RUNTIME_ENGINE;
  private readonly modelGateway: ModelExecutionGateway;
  private readonly adapters = new Map<string, AcpAdapterDescriptor>();
  private readonly activeByRun = new Map<string, ActiveAcpTurn>();
  private readonly activeByKey = new Map<string, ActiveAcpTurn>();
  private readonly botTempDirs = new Map<string, Set<string>>();
  private readonly revokedHandles = new Set<string>();
  private readonly computerId: string;
  private readonly workspaceRoot?: string;
  private readonly tempRoot: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly cancelGraceMs: number;
  private readonly killGraceMs: number;
  private readonly turnTimeoutMs: number;
  private readonly resolveDynamicCatalog?: AcpRuntimeAdapterOptions["resolveDynamicCatalog"];
  private readonly executeTool?: AcpToolExecutor;
  private readonly onAuditEvent?: AcpRuntimeAdapterOptions["onAuditEvent"];
  private readonly onRevokeHandle?: AcpRuntimeAdapterOptions["onRevokeHandle"];

  constructor(options: AcpRuntimeAdapterOptions = {}) {
    this.modelGateway = options.modelGateway ?? new ModelExecutionGateway({ env: options.env });
    this.computerId =
      options.computerId?.trim() || process.env.OUTCOMEGO_COMPUTER_ID?.trim() || "global";
    this.workspaceRoot = options.workspaceRoot;
    this.tempRoot = options.tempRoot ?? join(tmpdir(), "outcomego-acp-isolated");
    this.env = options.env ?? process.env;
    this.now = options.now ?? Date.now;
    this.cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
    this.killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
    this.turnTimeoutMs = options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    this.resolveDynamicCatalog = options.resolveDynamicCatalog;
    this.executeTool = options.executeTool;
    this.onAuditEvent = options.onAuditEvent;
    this.onRevokeHandle = options.onRevokeHandle;

    for (const adapter of options.adapters ?? []) {
      this.registerAdapter(adapter);
    }
  }

  registerAdapter(descriptor: AcpAdapterDescriptor): void {
    const adapterId = descriptor.adapterId.trim();
    if (!adapterId) throw new Error("ACP adapter requires a non-empty adapterId");
    this.adapters.set(adapterId, { ...descriptor, adapterId });
  }

  unregisterAdapter(adapterId: string): boolean {
    return this.adapters.delete(adapterId.trim());
  }

  getAdapter(adapterId: string): AcpAdapterDescriptor | undefined {
    return this.adapters.get(adapterId.trim());
  }

  listAdapters(): AcpAdapterDescriptor[] {
    return [...this.adapters.values()].map((item) => ({ ...item }));
  }

  hasActiveRun(runId: string): boolean {
    return this.activeByRun.has(runId);
  }

  activeRuns(botIds?: readonly string[]): Array<{
    runId: string;
    botId: string;
    hasPendingExternalSideEffects: boolean;
  }> {
    const filter = botIds && botIds.length > 0 ? new Set(botIds) : null;
    const runs: Array<{ runId: string; botId: string; hasPendingExternalSideEffects: boolean }> = [];
    for (const active of this.activeByRun.values()) {
      if (filter && !filter.has(active.botId)) continue;
      runs.push({
        runId: active.runId,
        botId: active.botId,
        hasPendingExternalSideEffects:
          active.externalProgressUnknown || active.toolBridge.hasPendingExternalSideEffects(),
      });
    }
    return runs;
  }

  isHandleRevoked(handle: string): boolean {
    return this.revokedHandles.has(handle);
  }

  healthSnapshot() {
    return {
      status: "ready" as const,
      engine: this.engine,
      computerId: this.computerId,
      capabilities: [...ACP_ENTERPRISE_ADMISSION_CAPABILITIES],
      registeredAdapters: [...this.adapters.keys()],
      activeRuns: this.activeByRun.size,
      activeRunKeys: [...this.activeByKey.keys()],
    };
  }

  private emitAudit(event: Record<string, unknown>): void {
    const sanitized = {
      occurredAt: new Date(this.now()).toISOString(),
      ...event,
    };
    this.onAuditEvent?.(sanitized);
    console.warn(JSON.stringify(sanitized));
  }

  private runKey(runId: string, computerId: string): string {
    return `${computerId}:${runId}`;
  }

  private extractRequestedAdapterId(
    request: ComputerTurnRequest,
    policy: ExtendedEnterprisePolicyEnvelope | null
  ): string {
    const taskConfig = isRecord(request.taskConfiguration) ? request.taskConfiguration : null;
    const fromTaskConfig =
      typeof taskConfig?.acpAdapterId === "string" ? taskConfig.acpAdapterId.trim() : "";
    const fromPolicy = policy?.acpAdapterId?.trim() || "";
    const fromAdmission = policy?.acpAdmission?.adapterId?.trim() || "";
    return fromPolicy || fromTaskConfig || fromAdmission;
  }

  async startTurn(
    request: ComputerTurnRequest,
    policyContext: RuntimePolicyContext
  ): Promise<ActiveTurnHandle> {
    policyContext.signal?.throwIfAborted();
    if (this.activeByRun.has(request.runId)) {
      throw new Error(`ACP run ${request.runId} is already active`);
    }

    const parsedPolicy =
      (policyContext.enterprisePolicy as ExtendedEnterprisePolicyEnvelope | null | undefined) ??
      parseEnterprisePolicyEnvelope(request.enterprisePolicy);
    const enterpriseMode = isEnterpriseComputerMode(parsedPolicy, this.env);
    const computerId =
      policyContext.targetComputerContext?.computerId?.trim() || this.computerId;
    const requestedAdapterId = this.extractRequestedAdapterId(request, parsedPolicy);
    const queue = new ComputerEventQueue();

    let adapter: AcpAdapterDescriptor;
    let route: EnterpriseHubRoute | undefined;
    let meteringMode: AcpMeteringMode;
    let hardBudgetEnforced = false;
    let allowUnderHardBudget = false;

    if (enterpriseMode) {
      const admission = validateAcpEnterpriseAdmission({
        policy: parsedPolicy,
        requestedAdapterId,
        adapters: this.adapters,
        modelGateway: this.modelGateway,
        now: this.now(),
      });
      if (!admission.allowed || !admission.adapter || !admission.route) {
        const reasonCode = admission.reasonCode ?? "acp_admission_denied";
        const message = admission.message ?? "Enterprise ACP admission denied.";
        this.emitAudit({
          event: "acp.admission_rejected",
          runId: request.runId,
          botId: request.botId,
          computerId,
          adapterId: requestedAdapterId || null,
          spaceId: parsedPolicy?.spaceId ?? null,
          ownershipEpoch: parsedPolicy?.ownershipEpoch ?? null,
          reasonCode,
        });
        queue.push({
          type: "runtime.error",
          turnId: request.runId,
          message,
          retrying: false,
        });
        const completed: AcpTurnCompletedEvent = {
          type: "turn.completed",
          turnId: request.runId,
          status: "rejected_policy",
          pauseReason: "rejected_policy",
          pauseReasonCode: "rejected_policy",
          needsVerification: false,
          computerId,
          error: {
            code: "acp_admission_denied",
            state: "rejected_policy",
            reasonCode,
            message,
          },
        };
        queue.push(completed);
        queue.end();
        return {
          runId: request.runId,
          botId: request.botId,
          contextSessionId: request.contextSessionId,
          engine: this.engine,
          events: queue,
        };
      }
      adapter = admission.adapter;
      route = admission.route;
      meteringMode = admission.meteringMode ?? adapter.meteringMode;
      hardBudgetEnforced = admission.hardBudgetEnforced === true;
      allowUnderHardBudget = admission.allowUnderHardBudget === true;

      // Hard budget pre-check: if metering cannot guarantee hard budget, immediately pause.
      if (hardBudgetEnforced && meteringMode !== "exact" && !allowUnderHardBudget) {
        const pauseMessage =
          "Task paused: enterprise hard budget policy cannot be guaranteed under the current ACP metering mode.";
        this.emitAudit({
          event: "acp.hard_budget_paused",
          runId: request.runId,
          botId: request.botId,
          computerId,
          adapterId: adapter.adapterId,
          meteringMode,
          reasonCode: "paused_budget",
        });
        queue.push(
          buildAcpUsageReportedEvent({
            invocationId: route.invocationId ?? `acp-precheck-${request.runId}`,
            turnId: request.runId,
            adapterId: adapter.adapterId,
            meteringMode,
            occurredAt: new Date(this.now()).toISOString(),
          })
        );
        const completed: AcpTurnCompletedEvent = {
          type: "turn.completed",
          turnId: request.runId,
          status: "paused_budget",
          pauseReason: "paused_budget",
          pauseReasonCode: "paused_budget",
          budgetAction: "pause",
          needsVerification: false,
          computerId,
          error: {
            code: "paused_budget",
            pauseReasonCode: "paused_budget",
            message: pauseMessage,
          },
        };
        queue.push(completed);
        queue.end();
        return {
          runId: request.runId,
          botId: request.botId,
          contextSessionId: request.contextSessionId,
          engine: this.engine,
          events: queue,
        };
      }
    } else {
      // Personal space: local ACP is allowed without Hub admission when explicitly registered.
      const resolved = requestedAdapterId
        ? this.adapters.get(requestedAdapterId)
        : this.adapters.values().next().value;
      if (!resolved) {
        throw new Error(
          `Personal ACP adapter "${requestedAdapterId || "(default)"}" is not registered`
        );
      }
      adapter = resolved;
      meteringMode = adapter.meteringMode;
    }

    const isolatedDir = join(
      this.tempRoot,
      `${sanitizePathSegment(computerId)}-${sanitizePathSegment(request.runId)}-${randomUUID().slice(0, 8)}`
    );
    const isolatedHomeDir = join(isolatedDir, "home");
    const isolatedXdgConfigDir = join(isolatedDir, "xdg-config");
    const isolatedXdgCacheDir = join(isolatedDir, "xdg-cache");
    const isolatedXdgDataDir = join(isolatedDir, "xdg-data");
    const isolatedTmpDir = join(isolatedDir, "tmp");

    await Promise.all([
      mkdir(isolatedHomeDir, { recursive: true, mode: 0o700 }),
      mkdir(isolatedXdgConfigDir, { recursive: true, mode: 0o700 }),
      mkdir(isolatedXdgCacheDir, { recursive: true, mode: 0o700 }),
      mkdir(isolatedXdgDataDir, { recursive: true, mode: 0o700 }),
      mkdir(isolatedTmpDir, { recursive: true, mode: 0o700 }),
    ]);

    const botDirs = this.botTempDirs.get(request.botId) ?? new Set<string>();
    botDirs.add(isolatedDir);
    this.botTempDirs.set(request.botId, botDirs);

    const childEnv = buildIsolatedAcpEnvironment({
      baseEnv: this.env,
      isolatedHomeDir,
      isolatedXdgConfigDir,
      isolatedXdgCacheDir,
      isolatedXdgDataDir,
      isolatedTmpDir,
      runId: request.runId,
      botId: request.botId,
      computerId,
      adapterId: adapter.adapterId,
      enterpriseMode,
      route,
    });

    const child = spawnAgentProcess(adapter.command, [...(adapter.args ?? [])], {
      cwd: request.cwd,
      env: childEnv,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const groupSignaler = agentProcessGroupSignaler(child);

    let resolveClosed!: () => void;
    const closedPromise = new Promise<void>((resolveClose) => {
      resolveClosed = resolveClose;
    });

    const toolBridge = new AcpToolBridge({
      runId: request.runId,
      turnId: request.runId,
      botId: request.botId,
      adapterId: adapter.adapterId,
      cwd: request.cwd,
      workspaceRoot: this.workspaceRoot ?? request.cwd,
      accessMode: request.accessMode,
      dynamicCatalog: this.resolveDynamicCatalog?.(request),
      executeTool: this.executeTool,
      emitEvent: (event) => queue.push(event),
      onAuditEvent: this.onAuditEvent,
    });

    const active: ActiveAcpTurn = {
      runId: request.runId,
      botId: request.botId,
      contextSessionId: request.contextSessionId,
      computerId,
      adapterId: adapter.adapterId,
      turnId: request.runId,
      child,
      groupSignaler,
      isolatedDir,
      queue,
      toolBridge,
      routeHandle: route?.routeHandle ?? null,
      enterpriseMode,
      meteringMode,
      hardBudgetEnforced,
      allowUnderHardBudget,
      sessionAttached: false,
      startedItems: new Set(),
      assistantOrdinal: 0,
      receivedCompleted: false,
      externalProgressUnknown: false,
      budgetPaused: false,
      budgetPauseMessage: null,
      cancelled: false,
      cancelReason: null,
      revocationTriggered: false,
      handleRevoked: false,
      settled: false,
      terminating: null,
      closedPromise,
      resolveClosed,
    };

    const key = this.runKey(request.runId, computerId);
    this.activeByRun.set(request.runId, active);
    this.activeByKey.set(key, active);

    const onAbort = () => {
      void this.terminateTurn(active, "setup_aborted", { cancelled: true }).catch(() => {});
    };
    policyContext.signal?.addEventListener("abort", onAbort, { once: true });

    if (this.turnTimeoutMs > 0) {
      active.turnTimer = setTimeout(() => {
        if (active.settled) return;
        this.emitAudit({
          event: "acp.turn_timeout",
          runId: active.runId,
          botId: active.botId,
          computerId: active.computerId,
          adapterId: active.adapterId,
        });
        void this.terminateTurn(active, "timeout", { cancelled: false }).catch(() => {});
      }, this.turnTimeoutMs);
      active.turnTimer.unref?.();
    }

    queue.push({ type: "turn.started", turnId: active.turnId });

    this.attachChildStreams(active, request, policyContext.signal, onAbort);
    this.sendJsonRpc(active, {
      jsonrpc: "2.0",
      id: `start:${request.runId}`,
      method: "session/start",
      params: {
        runId: request.runId,
        botId: request.botId,
        contextSessionId: request.contextSessionId,
        computerId,
        adapterId: adapter.adapterId,
        cwd: request.cwd,
        accessMode: request.accessMode,
        spaceMode: enterpriseMode ? "enterprise" : "personal",
        modelSourceMode: enterpriseMode ? "hub_managed" : adapter.modelSourceMode,
        instructions: request.instructions,
        prompt: request.content,
      },
    });
    queue.push({ type: "prompt.delivered", turnId: active.turnId });

    return {
      runId: request.runId,
      botId: request.botId,
      contextSessionId: request.contextSessionId,
      engine: this.engine,
      events: queue,
    };
  }

  async cancelTurn(runId: string, options?: CancelTurnOptions): Promise<CancelTurnResult> {
    const active = this.activeByRun.get(runId);
    if (!active) return { cancelled: false };
    const reason = options?.source ?? options?.reason ?? "stop";
    await this.terminateTurn(active, reason, { cancelled: true });
    return { cancelled: true };
  }

  async disposeBotSessions(botId: string, reason = "dispose_bot_sessions"): Promise<void> {
    const matching = [...this.activeByRun.values()].filter((turn) => turn.botId === botId);
    const terminatedRunIds = matching.map((turn) => turn.runId);
    await Promise.allSettled(
      matching.map((turn) =>
        this.terminateTurn(turn, reason, { cancelled: true, revoked: true })
      )
    );
    const dirs = this.botTempDirs.get(botId);
    if (dirs) {
      await Promise.allSettled(
        [...dirs].map((dir) => rm(dir, { recursive: true, force: true }))
      );
      this.botTempDirs.delete(botId);
    }
    this.emitAudit({
      event: "acp.bot_sessions_disposed",
      botId,
      computerId: this.computerId,
      terminatedRunIds,
      reason,
    });
  }

  async disposeAll(reason = "shutdown"): Promise<void> {
    const all = [...this.activeByRun.values()];
    await Promise.allSettled(
      all.map((turn) => this.terminateTurn(turn, reason, { cancelled: true, revoked: true }))
    );
    const allDirs: string[] = [];
    for (const dirs of this.botTempDirs.values()) {
      allDirs.push(...dirs);
    }
    this.botTempDirs.clear();
    await Promise.allSettled(allDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  }

  private async revokeHandle(active: ActiveAcpTurn, reason: string): Promise<void> {
    if (active.handleRevoked || !active.routeHandle) return;
    active.handleRevoked = true;
    this.revokedHandles.add(active.routeHandle);
    await Promise.resolve(
      this.onRevokeHandle?.(active.routeHandle, {
        runId: active.runId,
        botId: active.botId,
        computerId: active.computerId,
        adapterId: active.adapterId,
        reason,
      })
    ).catch(() => {});
  }

  private sendJsonRpc(active: ActiveAcpTurn, payload: Record<string, unknown>): void {
    if (!active.child.stdin || active.child.stdin.destroyed || !active.child.stdin.writable) {
      return;
    }
    try {
      active.child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Ignore EPIPE when child already exited.
    }
  }

  private async terminateTurn(
    active: ActiveAcpTurn,
    reason: string,
    flags: { cancelled?: boolean; revoked?: boolean; budgetPaused?: boolean; budgetMessage?: string }
  ): Promise<void> {
    if (flags.cancelled) active.cancelled = true;
    if (flags.revoked) active.revocationTriggered = true;
    if (flags.budgetPaused) {
      active.budgetPaused = true;
      active.budgetPauseMessage =
        flags.budgetMessage ??
        "Task paused due to enterprise hard budget or metering policy constraints.";
    }
    active.cancelReason ??= reason;

    await this.revokeHandle(active, reason);

    if (active.terminating) {
      await active.terminating;
      return;
    }

    active.terminating = (async () => {
      if (!isChildAlive(active.child)) {
        await active.closedPromise;
        return;
      }

      // Step 1: cooperative protocol cancel
      this.sendJsonRpc(active, {
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { runId: active.runId, reason },
      });

      await Promise.race([active.closedPromise, delay(this.cancelGraceMs)]);

      // Step 2: SIGTERM to the entire process group
      if (isChildAlive(active.child)) {
        const signaled = active.groupSignaler("SIGTERM");
        if (!signaled) {
          signalAgentProcess(active.child, "SIGTERM", true);
          signalAgentProcess(active.child, "SIGTERM", false);
        }
        await Promise.race([active.closedPromise, delay(this.killGraceMs)]);
      }

      // Step 3: SIGKILL to the entire process group
      if (isChildAlive(active.child)) {
        const killed = active.groupSignaler("SIGKILL");
        if (!killed) {
          signalAgentProcess(active.child, "SIGKILL", true);
          signalAgentProcess(active.child, "SIGKILL", false);
        }
        await Promise.race([active.closedPromise, delay(500)]);
      }
    })();

    await active.terminating;
  }

  private attachChildStreams(
    active: ActiveAcpTurn,
    request: ComputerTurnRequest,
    signal: AbortSignal | undefined,
    onAbort: () => void
  ): void {
    let stdoutBuffer = "";
    let stderrTail = "";
    let spawnError: Error | null = null;
    const pendingToolCalls = new Set<Promise<void>>();

    active.child.stdout?.setEncoding("utf8");
    active.child.stdout?.on("data", (chunk: string) => {
      stdoutBuffer += chunk;
      let newlineIndex = stdoutBuffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = stdoutBuffer.slice(0, newlineIndex).trim();
        stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
        if (line) {
          const task = this.handleProtocolLine(active, line);
          if (task) {
            pendingToolCalls.add(task);
            void task.finally(() => pendingToolCalls.delete(task));
          }
        }
        newlineIndex = stdoutBuffer.indexOf("\n");
      }
    });

    active.child.stderr?.setEncoding("utf8");
    active.child.stderr?.on("data", (chunk: string) => {
      stderrTail = `${stderrTail}${chunk}`.slice(-1024);
    });

    active.child.once("error", (error) => {
      spawnError = error;
    });

    active.child.once("close", (code, exitSignal) => {
      void (async () => {
        if (stdoutBuffer.trim()) {
          const tailTask = this.handleProtocolLine(active, stdoutBuffer.trim());
          if (tailTask) pendingToolCalls.add(tailTask);
          stdoutBuffer = "";
        }
        if (pendingToolCalls.size > 0) {
          await Promise.race([Promise.allSettled([...pendingToolCalls]), delay(500)]);
        }
        signal?.removeEventListener("abort", onAbort);
        if (active.turnTimer) clearTimeout(active.turnTimer);

        await this.finalizeTurn(active, request, { code, exitSignal, spawnError, stderrTail });
      })();
    });
  }

  private handleProtocolLine(active: ActiveAcpTurn, line: string): Promise<void> | void {
    if (active.settled) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Ignore non-JSON diagnostic noise from child stdout; never leak raw content.
      return;
    }
    if (!isRecord(parsed)) return;

    const method =
      typeof parsed.method === "string"
        ? parsed.method
        : typeof parsed.type === "string"
          ? parsed.type
          : "";
    const params = isRecord(parsed.params) ? parsed.params : parsed;

    switch (method) {
      case "session/attached":
      case "session.attached": {
        this.ensureSessionAttached(
          active,
          typeof params.sessionId === "string" ? params.sessionId : active.contextSessionId,
          typeof params.model === "string" ? params.model : undefined
        );
        return;
      }
      case "agent/delta":
      case "agent.delta": {
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (!delta) return;
        this.ensureSessionAttached(active, active.contextSessionId);
        const itemId =
          typeof params.itemId === "string" && params.itemId
            ? params.itemId
            : `acp-assistant:${active.runId}:${++active.assistantOrdinal}`;
        if (!active.startedItems.has(itemId)) {
          active.startedItems.add(itemId);
          active.queue.push({
            type: "item.started",
            turnId: active.turnId,
            item: { type: "agentMessage", id: itemId, text: "", status: "inProgress" },
          });
        }
        active.queue.push({
          type: "agent.delta",
          turnId: active.turnId,
          itemId,
          delta,
        });
        return;
      }
      case "agent/message":
      case "message.completed": {
        const text = typeof params.text === "string" ? params.text : "";
        this.ensureSessionAttached(active, active.contextSessionId);
        const itemId =
          typeof params.itemId === "string" && params.itemId
            ? params.itemId
            : `acp-assistant:${active.runId}:${++active.assistantOrdinal}`;
        if (!active.startedItems.has(itemId)) {
          active.startedItems.add(itemId);
          active.queue.push({
            type: "item.started",
            turnId: active.turnId,
            item: { type: "agentMessage", id: itemId, text: "", status: "inProgress" },
          });
        }
        active.queue.push({
          type: "item.completed",
          turnId: active.turnId,
          item: { type: "agentMessage", id: itemId, text, status: "completed" },
        });
        return;
      }
      case "side_effect/started": {
        const actionType = typeof params.actionType === "string" ? params.actionType : "external_action";
        const classification: SideEffectClassification =
          params.classification === "read_only" ||
          params.classification === "local_write" ||
          params.classification === "external_side_effect"
            ? params.classification
            : "external_side_effect";
        active.toolBridge.recordSideEffect({
          actionId: typeof params.actionId === "string" ? params.actionId : undefined,
          actionType,
          classification,
          targetSummary: typeof params.targetSummary === "string" ? params.targetSummary : undefined,
          status: "pending",
        });
        return;
      }
      case "side_effect/resolved": {
        const actionType = typeof params.actionType === "string" ? params.actionType : "external_action";
        const status =
          params.status === "failed_no_effect"
            ? "failed_no_effect"
            : params.status === "pending"
              ? "pending"
              : "confirmed";
        active.toolBridge.recordSideEffect({
          actionId: typeof params.actionId === "string" ? params.actionId : undefined,
          actionType,
          classification: "external_side_effect",
          targetSummary: typeof params.targetSummary === "string" ? params.targetSummary : undefined,
          externalRef: typeof params.externalRef === "string" ? params.externalRef : null,
          status,
        });
        return;
      }
      case "tool/call": {
        const rpcId = parsed.id;
        const callId =
          typeof params.callId === "string"
            ? params.callId
            : rpcId !== undefined
              ? String(rpcId)
              : randomUUID();
        const toolName = typeof params.toolName === "string" ? params.toolName : "";
        const namespace = typeof params.namespace === "string" ? params.namespace : null;
        const declaredClassification: SideEffectClassification | undefined =
          params.classification === "read_only" ||
          params.classification === "local_write" ||
          params.classification === "external_side_effect"
            ? params.classification
            : undefined;

        active.queue.push({
          type: "item.started",
          turnId: active.turnId,
          item: toolItem(callId, toolName || "unknown", params.arguments ?? {}, "inProgress"),
        });

        return (async () => {
          const result = await active.toolBridge.invokeTool({
            callId,
            toolName,
            namespace,
            arguments: params.arguments,
            declaredClassification,
            targetSummary: typeof params.targetSummary === "string" ? params.targetSummary : undefined,
            actionId: typeof params.actionId === "string" ? params.actionId : undefined,
          });

          active.queue.push({
            type: "item.completed",
            turnId: active.turnId,
            item: toolItem(
              callId,
              toolName || "unknown",
              params.arguments ?? {},
              result.ok ? "completed" : "failed",
              result.ok ? result.output : { error: result.error, denied: result.denied === true }
            ),
          });

          if (rpcId !== undefined) {
            if (result.ok) {
              this.sendJsonRpc(active, {
                jsonrpc: "2.0",
                id: rpcId,
                result: {
                  ok: true,
                  actionId: result.actionId,
                  classification: result.classification,
                  output: result.output,
                },
              });
            } else {
              this.sendJsonRpc(active, {
                jsonrpc: "2.0",
                id: rpcId,
                error: {
                  code: result.denied ? -32003 : -32000,
                  message: result.error ?? "Tool execution failed",
                  data: {
                    denied: result.denied === true,
                    actionId: result.actionId,
                    classification: result.classification,
                  },
                },
              });
            }
          }
        })();
      }
      case "usage/report":
      case "usage.reported": {
        const reportedMetering: AcpMeteringMode =
          params.meteringMode === "exact" ||
          params.meteringMode === "delayed" ||
          params.meteringMode === "seat_based"
            ? params.meteringMode
            : active.meteringMode;
        const explicitStatus: UsageStatus | undefined =
          params.usageStatus === "known" ||
          params.usageStatus === "unknown" ||
          params.usageStatus === "not_applicable"
            ? params.usageStatus
            : undefined;
        const usageEvent = buildAcpUsageReportedEvent({
          invocationId: typeof params.invocationId === "string" ? params.invocationId : undefined,
          turnId: active.turnId,
          adapterId: active.adapterId,
          ...(!active.enterpriseMode && typeof params.providerId === "string"
            ? { providerId: params.providerId }
            : {}),
          ...(!active.enterpriseMode && typeof params.modelId === "string"
            ? { modelId: params.modelId }
            : {}),
          ...(params.usedCloudComputerTool === true ? { usedCloudComputerTool: true } : {}),
          meteringMode: reportedMetering,
          usageStatus: explicitStatus,
          inputTokens: params.inputTokens,
          cachedInputTokens: params.cachedInputTokens,
          outputTokens: params.outputTokens,
          reasoningTokens: params.reasoningTokens,
          mediaUnits: isRecord(params.mediaUnits)
            ? (params.mediaUnits as Record<string, number | undefined>)
            : undefined,
          occurredAt: typeof params.occurredAt === "string" ? params.occurredAt : undefined,
        });
        active.queue.push(usageEvent);

        if (
          active.enterpriseMode &&
          active.hardBudgetEnforced &&
          !active.allowUnderHardBudget &&
          usageEvent.usageStatus !== "known"
        ) {
          void this.terminateTurn(active, "hard_budget_unmetered", {
            budgetPaused: true,
            budgetMessage:
              "Task paused: enterprise hard budget cannot be guaranteed without exact usage telemetry.",
          });
        }
        return;
      }
      case "budget/pause":
      case "budget_exhausted": {
        void this.terminateTurn(active, "budget_exhausted", {
          budgetPaused: true,
          budgetMessage:
            "Task paused: enterprise budget or metering limit reached.",
        });
        return;
      }
      case "turn/completed":
      case "turn.completed": {
        this.ensureSessionAttached(active, active.contextSessionId);
        active.receivedCompleted = true;
        if (params.externalProgressUnknown === true) {
          active.externalProgressUnknown = true;
        }
        if (Array.isArray(params.pendingActions)) {
          for (const rawAction of params.pendingActions) {
            if (!isRecord(rawAction)) continue;
            active.toolBridge.recordSideEffect({
              actionId: typeof rawAction.actionId === "string" ? rawAction.actionId : undefined,
              actionType:
                typeof rawAction.actionType === "string"
                  ? rawAction.actionType
                  : "external_action",
              classification: "external_side_effect",
              targetSummary:
                typeof rawAction.targetSummary === "string" ? rawAction.targetSummary : undefined,
              status: "pending",
            });
          }
        }
        if (typeof params.text === "string" && params.text) {
          const itemId = `acp-assistant:${active.runId}:${++active.assistantOrdinal}`;
          active.queue.push({
            type: "item.started",
            turnId: active.turnId,
            item: { type: "agentMessage", id: itemId, text: "", status: "inProgress" },
          });
          active.queue.push({
            type: "item.completed",
            turnId: active.turnId,
            item: { type: "agentMessage", id: itemId, text: params.text, status: "completed" },
          });
        }
        // Gracefully close stdin so clean ACP processes exit promptly.
        active.child.stdin?.end();
        return;
      }
      default:
        return;
    }
  }

  private ensureSessionAttached(
    active: ActiveAcpTurn,
    sessionId: string,
    reportedModel?: string
  ): void {
    if (active.sessionAttached) return;
    active.sessionAttached = true;
    active.queue.push({
      type: "session.attached",
      runtimeEngine: this.engine,
      inferenceProvider: active.enterpriseMode ? "hub-managed" : active.adapterId,
      contextSessionId: active.contextSessionId,
      sessionId: sessionId || active.contextSessionId,
      sessionPath: `acp://${active.computerId}/${active.adapterId}/${sessionId || active.contextSessionId}`,
      model: active.enterpriseMode ? "hub-managed" : reportedModel || active.adapterId,
    });
  }

  private async finalizeTurn(
    active: ActiveAcpTurn,
    request: ComputerTurnRequest,
    exit: {
      code: number | null;
      exitSignal: NodeJS.Signals | null;
      spawnError: Error | null;
      stderrTail: string;
    }
  ): Promise<void> {
    if (active.settled) return;
    active.settled = true;

    const key = this.runKey(active.runId, active.computerId);
    this.activeByRun.delete(active.runId);
    this.activeByKey.delete(key);

    await this.revokeHandle(active, active.cancelReason ?? "turn_settled");

    // Clean up isolated per-run temp directory bound to (runId, computerId).
    await rm(active.isolatedDir, { recursive: true, force: true }).catch(() => {});
    this.botTempDirs.get(active.botId)?.delete(active.isolatedDir);

    const pendingSideEffects = active.toolBridge.getPendingExternalSideEffects();
    const abnormalTermination =
      Boolean(exit.spawnError) ||
      !active.receivedCompleted ||
      (exit.code !== null && exit.code !== 0) ||
      Boolean(exit.exitSignal);
    const needsVerification =
      pendingSideEffects.length > 0 ||
      (active.externalProgressUnknown && (abnormalTermination || active.receivedCompleted));

    let completedEvent: AcpTurnCompletedEvent;

    if (needsVerification) {
      const summaryMessage =
        "ACP turn interrupted with unverified external side effects; manual verification is required and automatic replay is disabled.";
      this.emitAudit({
        event: "acp.paused_needs_verification",
        runId: active.runId,
        botId: active.botId,
        computerId: active.computerId,
        adapterId: active.adapterId,
        pendingSideEffectCount: pendingSideEffects.length,
        actions: pendingSideEffects.map((item) => ({
          actionId: item.actionId,
          actionType: item.actionType,
          targetSummary: item.targetSummary,
          status: item.status,
        })),
      });
      completedEvent = {
        type: "turn.completed",
        turnId: active.turnId,
        status: "paused_needs_verification",
        pauseReason: "paused_needs_verification",
        pauseReasonCode: "paused_needs_verification",
        needsVerification: true,
        externalSideEffectState: "pending_verify",
        pendingSideEffects,
        computerId: active.computerId,
        error: {
          code: "paused_needs_verification",
          pauseReasonCode: "paused_needs_verification",
          externalSideEffectState: "pending_verify",
          message: summaryMessage,
          pendingActions: pendingSideEffects,
        },
      };
    } else if (active.budgetPaused) {
      completedEvent = {
        type: "turn.completed",
        turnId: active.turnId,
        status: "paused_budget",
        pauseReason: "paused_budget",
        pauseReasonCode: "paused_budget",
        budgetAction: "pause",
        needsVerification: false,
        externalSideEffectState: "none",
        computerId: active.computerId,
        error: {
          code: "paused_budget",
          pauseReasonCode: "paused_budget",
          message:
            active.budgetPauseMessage ??
            "Task paused due to enterprise hard budget or metering policy constraints.",
        },
      };
    } else if (active.cancelled) {
      completedEvent = {
        type: "turn.completed",
        turnId: active.turnId,
        status: "cancelled",
        needsVerification: false,
        externalSideEffectState: "none",
        computerId: active.computerId,
        ...(active.revocationTriggered
          ? {
              pauseReason: active.cancelReason ?? "owner_revoked",
              pauseReasonCode: active.cancelReason ?? "owner_revoked",
            }
          : {}),
      };
    } else if (abnormalTermination) {
      const reason = exit.spawnError
        ? `ACP process failed to start: ${exit.spawnError.message}`
        : exit.exitSignal
          ? `ACP process terminated by signal ${exit.exitSignal}`
          : `ACP process exited unexpectedly (code ${exit.code ?? "unknown"})`;
      active.queue.push({
        type: "runtime.error",
        turnId: active.turnId,
        message: reason,
        retrying: false,
      });
      completedEvent = {
        type: "turn.completed",
        turnId: active.turnId,
        status: "failed",
        needsVerification: false,
        externalSideEffectState: "none",
        computerId: active.computerId,
        error: {
          code: "acp_process_failed",
          message: reason,
          ...(exit.stderrTail.trim() ? { diagnosticTailLength: exit.stderrTail.trim().length } : {}),
        },
      };
    } else {
      this.ensureSessionAttached(active, request.contextSessionId);
      completedEvent = {
        type: "turn.completed",
        turnId: active.turnId,
        status: "completed",
        needsVerification: false,
        externalSideEffectState: active.toolBridge
          .getAllSideEffects()
          .some((item) => item.classification === "external_side_effect" && item.status === "confirmed")
          ? "confirmed"
          : "none",
        computerId: active.computerId,
      };
    }

    active.queue.push(completedEvent);
    active.queue.end();
    active.resolveClosed();
  }
}
