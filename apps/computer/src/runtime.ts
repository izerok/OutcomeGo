import { logTurnEnd } from "./runtime/turn-end";
import { createModelRuntime } from "./model-runtime";
import { isOpenCodeUrl, type OpenCodeRequestOptions, runOpenCodeStream } from "./opencode-zen";
import { runPiToolWireStream } from "./runtime/pi-tool-wire";
import { providerIdleFetch } from "./runtime/provider-idle-fetch";
import { prepareCompactionHistory, recoverStagedPiCompaction } from "./runtime/compaction-history";
import type {
  ComputerEnterprisePolicyEnvelope,
  ComputerInferenceRequest,
  ComputerStreamInferenceEvent,
  ComputerStreamInferenceRequest,
} from "@outcomego/contracts/service-protocol";
import { prepareUserImages } from "./runtime/image-input";
import { clampThinkingLevel, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { taskProgressBaseInstructions } from "@outcomego/contracts/task-progress";
import {
  type AgentSession,
  type AgentSessionEvent,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionFactory,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  ACP_RUNTIME_ENGINE,
  type ComputerEvent,
  type ComputerTurnRequest,
  DEFAULT_RUNTIME_ENGINE,
  defaultServerInferenceSettings,
  formatPiModelRef,
  type ModelCapabilitySlot,
  parsePiModelRef,
  type PiModelRef,
  type RetryBudget,
  type RuntimeEngine,
  serverInferenceSettings,
  type PiReasoningLevel,
  SEND_TO_USER_REPLY_NUDGE_PROMPT,
  SEND_TO_USER_UNSENT_TEXT_NUDGE_PROMPT,
  type ServerInferenceSettings,
} from "@outcomego/contracts";
import type { BrowserProfileMode } from "@outcomego/contracts/execution-environment";
import { mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolveDirectoryScopeRoot, resolveScopedWorkspacePath } from "./paths";
import type { BotAgentStore } from "./bot-agent-store";
import {
  BotCompactionArchiveStore,
  BotCompactionCoordinator,
  type BotMessage,
  botPiPersistReserve,
  type BotSummaryRequest,
  type BotSummaryResult,
  botUserInfoMessage,
  RESUME_RECORDED_INPUT_PROMPT,
} from "./bot-compaction";
import { ComputerEventQueue } from "./computer-event-queue";
import { InferenceProviderService } from "./inference-providers";
import type { ImageGenerationTestInput } from "@outcomego/contracts/image-generation";
import { ImageGenerationService } from "./image-generation/service";
import { assertGraphicalModel, requireInferenceModel } from "./inference-models";
import { decodeInlineImages, loadAttachmentImages } from "./runtime/attachments";
import {
  compactionExtension,
  compactionObservation,
  inferCompaction,
  publishCompaction,
} from "./runtime/compaction";
import { textFromContent } from "./runtime/content";
import { graphicalFinalReport } from "./runtime/graphical-completion";
import { attachSession, routeEvent, startAgentMessage } from "./runtime/events";
import { inferenceReasoningOptions, reasoningExtension } from "./runtime/reasoning";
import { withAgentOutputBudget, type AgentContextBudgetOptions } from "./runtime/output-budget";
import { withProviderCacheCompat } from "./runtime/provider-cache-compat";
import { inferenceMetricsExtension } from "./runtime/inference-metrics";
import { IdleProviderConnections, InferenceProviderConnections } from "./runtime/provider-connections";
import { untrustedResultsExtension } from "./runtime/untrusted-results";
import { retryFirstOutputStalls, streamDeadlines, type StreamTimers } from "./runtime/stream-deadlines";
import { directDynamicToolsExtension } from "./runtime/direct-dynamic-tools";
import { closesAfterDeliveredReport, endsWithUnsentText, enrichUserInfo, outputLimitReminder, owesOutputLimitReminder } from "./runtime/prompt-context";
import { endTurnHoldExtension } from "./runtime/end-turn-hold";
import { backgroundWorkPending } from "./runtime/background-shells";
import { VoiceNarrator, voiceNarrationExtension } from "./runtime/voice-narration";
import { SendToUserSpeech, sendToUserSpeechExtension } from "./runtime/voice-stream";
import { ReplyPreviewPublisher } from "./runtime/reply-preview";
import { prepareDynamicToolCatalog } from "./runtime/catalog-snapshot";
import { pinUserInfo } from "./runtime/user-info-snapshot";
import { DiskPressureMonitor, reminderStepPersisted } from "./runtime/disk-pressure";
import { INSTALL_NOTICE_TYPE, InstallNotice } from "./runtime/install-notice";
import { PROCESS_NOTICE_TYPE, ProcessNotice } from "./runtime/process-notice";

import { defaultTaskConfiguration, parseTaskConfiguration } from "@outcomego/contracts/task-configuration";
import { assertSessionPath, existingContextSessionPath, resolvedDisposableSessionPath } from "./runtime/session-path";
import { RuntimeTools } from "./runtime/tools";
import { pluginComponentsExtension } from "./runtime/plugin-components";
import type { ActiveTurn, RuntimeImage, TurnStatus } from "./runtime/types";
import { RuntimeRegistry, type RuntimePolicyContext } from "./runtime/adapter";
import {
  ACP_ENTERPRISE_ADMISSION_CAPABILITIES,
  AcpRuntimeAdapter,
} from "./runtime/acp-adapter";
import { PiRuntimeAdapter, resolvePiRetrySettings } from "./runtime/pi-adapter";
import {
  resolveAccountSlotCredential,
  type AccountSlot,
  type ResolvedAccountSlotCredential,
} from "./account-pool";
import {
  ModelExecutionGateway,
  parseEnterprisePolicyEnvelope,
  parseRetryBudget,
  type GatewayTextUsage,
} from "./model-execution-gateway";
import { ScreenBroker } from "./screen-broker";

export const REPLY_NUDGE_PROMPT = SEND_TO_USER_REPLY_NUDGE_PROMPT;
export const UNSENT_TEXT_NUDGE_PROMPT = SEND_TO_USER_UNSENT_TEXT_NUDGE_PROMPT;

/** Reply nudges a turn that delivered nothing gets before it settles anyway. */
export const MAX_REPLY_NUDGES = 3;

export const isDeliveryOwed = (
  requestSource: NonNullable<ComputerTurnRequest["requestSource"]>
): boolean => ["turn", "handoff-resume", "broadcast", "connector"].includes(requestSource);

export class ComputerRuntime {
  private readonly tools: RuntimeTools;
  get userForms() { return this.tools.userForms; }
  stopBackgroundShells(botId: string, runIds?: readonly string[]) { return this.tools.stopBackgroundShells(botId, runIds); }
  stopAllBackgroundShells(botIds?: readonly string[]) { return this.tools.stopAllBackgroundShells(botIds); }

  private readonly activeByRun = new Map<string, ActiveTurn>();
  private readonly activeByContext = new Map<string, ActiveTurn>();
  private readonly providerConnections = new IdleProviderConnections();
  private readonly inferenceConnections = new InferenceProviderConnections();
  private readonly serverUrl = process.env.OUTCOMEGO_SERVER_URL ?? "http://127.0.0.1:8787";
  private readonly controlToken =
    process.env.OUTCOMEGO_CONTROL_TOKEN ?? "local-compose-only-change-me";
  private readonly agentDir = resolve(process.env.OUTCOMEGO_PI_AGENT_DIR ?? "/home/box/.pi/agent");
  private readonly sessionsDir = join(this.agentDir, "sessions", "outcomego");
  private readonly contextSessionsDir = join(this.agentDir, "context-sessions");
  private readonly settingsPath = join(
    process.env.OUTCOMEGO_AGENT_DATA_ROOT ?? "/home/box/agent-data",
    "settings.json"
  );
  private inferenceSettings = defaultServerInferenceSettings();
  private readonly workspaceRoot = resolve(process.env.OUTCOMEGO_WORKSPACE_ROOT ?? "/workspace");
  // The reference watches its workspace, data and temp volumes and keeps its ledger in its data root.
  private readonly diskPressure = new DiskPressureMonitor([this.workspaceRoot, this.agentDir, tmpdir()], join(this.agentDir, "disk-pressure-reminders.json"));
  private readonly installNotice = new InstallNotice(join(this.agentDir, "install-reminders.json"));
  private readonly processNotice = new ProcessNotice(join(this.agentDir, "terminals"), join(this.agentDir, "stopped-processes.json"));

  private modelRuntime: ModelRuntime | null = null;
  readonly modelGateway = new ModelExecutionGateway();
  readonly runtimeRegistry = new RuntimeRegistry();
  readonly acpAdapter: AcpRuntimeAdapter;
  private readonly authPath = join(this.agentDir, "auth.json");
  private readonly accountPoolPath = join(this.agentDir, "account-pool.json");
  private getModelGateway(): ModelExecutionGateway {
    return this.modelGateway ?? new ModelExecutionGateway();
  }
  private getRuntimeRegistry(): RuntimeRegistry {
    if (this.runtimeRegistry) return this.runtimeRegistry;
    return new RuntimeRegistry([
      new PiRuntimeAdapter({
        startPiTurn: (request, policyContext) => this.runPiTurn(request, policyContext),
        cancelPiTurn: (runId, options) =>
          this.cancelPiTurn(runId, options?.reason, {
            recovery: options?.recovery,
            source: options?.source,
          }),
        disposePiBotSessions: (botId) => this.disposePiBotSessions(botId),
      }),
      ...(this.acpAdapter ? [this.acpAdapter] : []),
    ]);
  }
  private readonly inferenceProviders = new InferenceProviderService(
    () => this.requireModelRuntime(),
    join(this.agentDir, "models.json")
  );
  private readonly imageGeneration = new ImageGenerationService(
    () => this.requireModelRuntime(),
    join(this.agentDir, "models.json"),
    undefined,
    this.modelGateway
  );
  private readonly compactionArchive = new BotCompactionArchiveStore(this.contextSessionsDir);
  private readonly compaction = new BotCompactionCoordinator(this.compactionArchive);
  private authenticated = false;
  private authentication: { type: "api_key" | "oauth"; source?: string } | undefined;
  private started = false;
  /** Model stream deadline clock; tests replace it. */
  private readonly streamTimers?: StreamTimers;

  constructor(
    private readonly screens = new ScreenBroker(),
    private readonly botStore?: BotAgentStore,
    private readonly onTurnEnd?: (dirty: {
      botId: string;
      screenBotId: string;
      cwd: string;
      sessionPath: string | null;
    }) => void
  ) {
    this.tools = new RuntimeTools(
      screens,
      this.serverUrl,
      this.controlToken,
      this.agentDir,
      this.workspaceRoot,
      (botId, channelId) => ![...this.activeByRun.values()].some(turn => turn.botId === botId && (!channelId || turn.channelId === channelId)),
      (scope, excludingRunId) => [...this.activeByRun.values()].some((turn) =>
        turn.runId !== excludingRunId &&
        (turn.credentialScopeId ?? turn.runId) === scope
      ),
      this.imageGeneration,
    );
    this.acpAdapter = new AcpRuntimeAdapter({
      modelGateway: this.modelGateway,
      workspaceRoot: this.workspaceRoot,
    });
    this.runtimeRegistry.register(
      new PiRuntimeAdapter({
        startPiTurn: (request, policyContext) => this.runPiTurn(request, policyContext),
        cancelPiTurn: (runId, options) =>
          this.cancelPiTurn(runId, options?.reason, {
            recovery: options?.recovery,
            source: options?.source,
          }),
        disposePiBotSessions: (botId, _reason) => this.disposePiBotSessions(botId),
      })
    );
    this.runtimeRegistry.register(this.acpAdapter);
  }

  async start(): Promise<void> {
    if (!this.started) {
      await mkdir(this.sessionsDir, { recursive: true });
      await mkdir(this.contextSessionsDir, { recursive: true });
      if (this.getModelGateway().isEnterpriseMode()) {
        // Enterprise spaces strictly forbid reading local auth.json / models.json / models-store.json.
        this.modelRuntime = await ModelRuntime.create({
          credentials: new InMemoryCredentialStore(),
          modelsPath: null,
          refreshOnCreate: false,
        });
        await this.ensureEnterpriseHubManagedProvider(
          this.modelRuntime,
          `${(process.env.OUTCOMEGO_HUB_URL ?? "http://og-hub-server:8785").replace(/\/+$/, "")}/api/v1/models/gateway/v1`
        );
        this.started = true;
        this.authenticated = true;
        this.authentication = undefined;
        return;
      }
      this.modelRuntime = await createModelRuntime({
        authPath: this.authPath,
        modelsPath: join(this.agentDir, "models.json"),
        modelsStorePath: join(this.agentDir, "models-store.json"),
        allowModelNetwork: false,
      });
      await this.getModelGateway().accountPool.mergeFromFile(this.accountPoolPath, this.authPath);
      this.started = true;
      // Saved windows predating the provider's published input cap pick it up in the background.
      void this.inferenceProviders.refreshPromptCaps().catch(() => {});
    }
    if (!this.getModelGateway().isEnterpriseMode()) {
      await this.refreshAuthentication();
    }
  }

  acpHealth() {
    const registry = this.getRuntimeRegistry();
    return {
      status: "ready" as const,
      defaultEngine: registry.defaultEngine,
      registeredEngines: registry.registeredEngines(),
      capabilities: [...ACP_ENTERPRISE_ADMISSION_CAPABILITIES],
      enterpriseMode: this.getModelGateway().isEnterpriseMode(),
      acp: this.acpAdapter.healthSnapshot(),
    };
  }

  async disposeAllAcpSessions(reason = "shutdown"): Promise<void> {
    await this.acpAdapter?.disposeAll(reason);
  }

  activeRuns(botIds?: readonly string[]): Array<{
    runId: string;
    botId: string;
    engine: RuntimeEngine;
    hasPendingExternalSideEffects?: boolean;
  }> {
    const filter = botIds && botIds.length > 0 ? new Set(botIds) : null;
    const runs: Array<{
      runId: string;
      botId: string;
      engine: RuntimeEngine;
      hasPendingExternalSideEffects?: boolean;
    }> = [];
    for (const active of this.activeByRun.values()) {
      if (filter && !filter.has(active.botId)) continue;
      runs.push({
        runId: active.runId,
        botId: active.botId,
        engine: active.runtimeEngine ?? DEFAULT_RUNTIME_ENGINE,
      });
    }
    for (const active of this.acpAdapter?.activeRuns(botIds) ?? []) {
      runs.push({
        runId: active.runId,
        botId: active.botId,
        engine: ACP_RUNTIME_ENGINE,
        hasPendingExternalSideEffects: active.hasPendingExternalSideEffects,
      });
    }
    return runs;
  }

  /**
   * Cancels active Pi/ACP turns (all or filtered by `botIds`), stops background shells,
   * and closes cached browser sessions. Idempotent when no turns are running.
   */
  async drainRuns(
    options: { botIds?: readonly string[]; reason?: string } = {}
  ): Promise<{
    cancelledRunIds: string[];
    pendingVerificationRunIds: string[];
    stoppedBackgroundShells: number;
  }> {
    const runs = this.activeRuns(options.botIds);
    const cancelledRunIds: string[] = [];
    const pendingVerificationRunIds: string[] = [];

    for (const run of runs) {
      if (run.hasPendingExternalSideEffects) {
        pendingVerificationRunIds.push(run.runId);
      }
      try {
        const cancelled = await this.cancel(run.runId, "stop", { recovery: true });
        if (cancelled) cancelledRunIds.push(run.runId);
      } catch {
        // Run may have already finished between snapshot and cancel.
      }
    }

    if (options.botIds && options.botIds.length > 0) {
      for (const botId of options.botIds) {
        await this.disposeBotSessions(botId, options.reason ?? "drain").catch(() => undefined);
      }
    } else {
      await this.disposeAllAcpSessions(options.reason ?? "drain").catch(() => undefined);
    }

    const stoppedBackgroundShells = this.stopAllBackgroundShells(options.botIds);
    await this.tools.closeBrowserSessions(options.botIds).catch(() => undefined);

    return {
      cancelledRunIds,
      pendingVerificationRunIds,
      stoppedBackgroundShells,
    };
  }

  /**
   * Cleans Pi/ACP runtime state files and in-memory provider/browser connections.
   * Throws on filesystem errors so wipe callers never silently report success.
   */
  async wipeRuntimeState(options: { botIds?: readonly string[] } = {}): Promise<void> {
    if (options.botIds && options.botIds.length > 0) {
      for (const botId of options.botIds) {
        await this.disposeBotSessions(botId, "wipe").catch(() => undefined);
      }
      await this.tools.closeBrowserSessions(options.botIds);
      return;
    }
    this.closeIdleProviderConnections();
    await this.disposeAllAcpSessions("wipe");
    await this.tools.closeBrowserSessions();
    await Promise.all([
      rm(this.sessionsDir, { recursive: true, force: true }),
      rm(this.contextSessionsDir, { recursive: true, force: true }),
      rm(join(this.agentDir, "terminals"), { recursive: true, force: true }),
      rm(join(this.agentDir, "disk-pressure-reminders.json"), { force: true }),
      rm(join(this.agentDir, "install-reminders.json"), { force: true }),
      rm(join(this.agentDir, "stopped-processes.json"), { force: true }),
    ]);
  }

  get diagnostics() {
    return {
      ready: this.started && this.modelRuntime !== null,
      runtimeEngine: "pi",
      inferenceProvider: this.inferenceSettings.providerId,
      model: this.inferenceSettings.modelId,
      qualifiedModel: this.inferenceSettings.modelId ? formatPiModelRef(this.inferenceSettings) : "",
      authenticated: this.authenticated,
      authType: this.authentication?.type ?? null,
      authSource: this.authentication?.source ?? null,
      subscription:
        this.authenticated &&
        Boolean(this.modelRuntime?.isUsingSubscription(this.inferenceSettings.providerId)),
      sessionScope: "transcript",
      activeTurns: this.activeByRun.size,
    };
  }

  async inferenceDiagnostics(model?: string) {
    await this.start();
    if (this.getModelGateway().isEnterpriseMode()) {
      return {
        ready: true,
        runtimeEngine: DEFAULT_RUNTIME_ENGINE,
        inferenceProvider: "hub-managed",
        model: "hub-managed",
        qualifiedModel: "hub-managed/chat",
        authenticated: true,
        authType: null,
        authSource: "hub",
        subscription: false,
        reasoning: this.inferenceSettings.reasoning,
        sessionScope: "transcript",
        activeTurns: this.activeByRun.size,
      };
    }
    const modelRef = model
      ? parsePiModelRef(model)
      : this.inferenceSettings;
    if (!modelRef.modelId) {
      // The computer can serve setup before inference has a saved model.
      return {
        ...this.diagnostics,
        authenticated: false,
        reasoning: this.inferenceSettings.reasoning,
      };
    }
    let selectedModel;
    try {
      selectedModel = this.resolveModel(modelRef);
    } catch (error) {
      // The saved choice names a model the registry no longer has (its provider was removed or
      // re-added). Bots can't reply until one is chosen, but the computer itself is healthy.
      if (model) throw error;
      return {
        ...this.diagnostics,
        ready: false,
        authenticated: false,
        reasoning: this.inferenceSettings.reasoning,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    const authentication = await this.requireModelRuntime().checkAuth(modelRef.providerId);
    return {
      ready: true,
      runtimeEngine: "pi",
      inferenceProvider: modelRef.providerId,
      model: modelRef.modelId,
      qualifiedModel: formatPiModelRef(modelRef),
      authenticated: Boolean(authentication),
      authType: authentication?.type ?? null,
      authSource: authentication?.source ?? null,
      subscription:
        Boolean(authentication) &&
        this.requireModelRuntime().isUsingSubscription(modelRef.providerId),
      reasoning: clampThinkingLevel(selectedModel, this.inferenceSettings.reasoning),
      sessionScope: "transcript",
      activeTurns: this.activeByRun.size,
    };
  }

  async addCustomInferenceProvider(input: unknown) {
    await this.start();
    return this.inferenceProviders.addCustom(input);
  }

  async removeCustomInferenceProvider(providerId: string): Promise<void> {
    await this.start();
    // Re-read the saved choice: the server writes it, not this process.
    await this.refreshAuthentication();
    if (this.inferenceSettings.providerId === providerId && this.inferenceSettings.modelId) {
      throw new Error(
        `Provider ${providerId} is the one bots use now. Choose a model from another provider first, then remove it.`
      );
    }
    this.inferenceConnections.clear();
    await this.inferenceProviders.removeCustom(providerId);
  }

  async providerCatalog(providerId?: string) {
    await this.start();
    return this.inferenceProviders.catalog(providerId);
  }

  async imageGenerationProviders(signal: AbortSignal) {
    await this.start();
    return { providers: await this.imageGeneration.providers(signal) };
  }

  async verifyImageProvider(providerId: string, signal: AbortSignal) {
    await this.start();
    await this.imageGeneration.verify(providerId, signal);
  }

  async testImageGeneration(input: ImageGenerationTestInput, signal: AbortSignal) {
    await this.start();
    return this.imageGeneration.test(input, signal);
  }

  async verifyInferenceSettings(settings: ServerInferenceSettings): Promise<void> {
    await this.start();
    await this.inferenceProviders.verify(settings);
  }

  async disconnectInferenceProvider(providerId: string): Promise<void> {
    await this.start();
    this.providerConnections.clear();
    this.inferenceConnections.clear();
    await this.inferenceProviders.disconnect(providerId);
  }

  /** At shutdown: note the programs bots left running, which this stop ends. */
  recordLeftRunningProcesses(): Promise<void> {
    return this.processNotice.record();
  }

  closeIdleProviderConnections(): void {
    this.providerConnections.close();
    this.inferenceConnections.close();
  }

  async startInferenceProviderAuth(providerId: string, authType: "api_key" | "oauth") {
    await this.start();
    this.inferenceConnections.clear();
    return this.inferenceProviders.startAuthSession(providerId, authType);
  }

  async inferenceProviderAuthSession(sessionId: string) {
    await this.start();
    return this.inferenceProviders.authSession(sessionId);
  }

  async respondToInferenceProviderAuth(sessionId: string, promptId: string, value: string) {
    await this.start();
    return this.inferenceProviders.respond(sessionId, promptId, value);
  }

  async cancelInferenceProviderAuth(sessionId: string): Promise<void> {
    await this.start();
    this.inferenceProviders.cancel(sessionId);
  }

  async run(
    request: ComputerTurnRequest,
    signal?: AbortSignal,
    options?: {
      desktopRequired?: boolean;
      browserProfileMode?: BrowserProfileMode;
      directoryScope?: string;
    }
  ): Promise<AsyncIterable<ComputerEvent>> {
    signal?.throwIfAborted();
    const enterprisePolicy = parseEnterprisePolicyEnvelope(request.enterprisePolicy);
    const retryBudget = parseRetryBudget(request.retryBudget);
    const baseContext =
      request.targetComputerContext &&
      typeof request.targetComputerContext === "object" &&
      !Array.isArray(request.targetComputerContext)
        ? (request.targetComputerContext as NonNullable<RuntimePolicyContext["targetComputerContext"]>)
        : null;
    const effectiveDirectoryScope = options?.directoryScope ?? baseContext?.directoryScope;
    const effectiveBrowserProfileMode = options?.browserProfileMode ?? baseContext?.browserProfileMode;
    const targetComputerContext =
      baseContext || effectiveDirectoryScope || effectiveBrowserProfileMode
        ? {
            computerId: baseContext?.computerId ?? "local",
            role: baseContext?.role ?? "default",
            isolationTier: baseContext?.isolationTier ?? "standard",
            isolationRank: baseContext?.isolationRank ?? 0,
            browserProfileMode: effectiveBrowserProfileMode ?? "shared",
            controlTokenEpoch: baseContext?.controlTokenEpoch ?? 1,
            ...(effectiveDirectoryScope ? { directoryScope: effectiveDirectoryScope } : {}),
          }
        : null;
    if (effectiveDirectoryScope) {
      resolveScopedWorkspacePath(request.cwd, this.workspaceRoot, effectiveDirectoryScope);
    }
    const rawDesktopRequired =
      options?.desktopRequired ??
      (baseContext &&
      typeof (baseContext as unknown as Record<string, unknown>).desktopRequired === "boolean"
        ? ((baseContext as unknown as Record<string, unknown>).desktopRequired as boolean)
        : undefined);
    const engine = request.runtimeEngine ?? DEFAULT_RUNTIME_ENGINE;
    if ((request.requestSource === "voice-digest-silent" || request.disableHostScreen) && engine !== "pi")
      throw new Error("Restricted voice turns require Pi");
    const adapter = this.getRuntimeRegistry().resolve(engine);
    const handle = await adapter.startTurn(request, {
      enterprisePolicy,
      retryBudget,
      targetComputerContext,
      desktopRequired: rawDesktopRequired,
      signal,
    });
    return handle.events;
  }

  private async runPiTurn(
    request: ComputerTurnRequest,
    policyContext: RuntimePolicyContext
  ): Promise<AsyncIterable<ComputerEvent>> {
    const signal = policyContext.signal;
    const enterprisePolicy = policyContext.enterprisePolicy ?? null;
    const retryBudget = policyContext.retryBudget ?? null;
    const gateway = this.getModelGateway();
    const enterpriseMode = gateway.isEnterpriseMode(enterprisePolicy);
    const startedAt = performance.now();
    signal?.throwIfAborted();
    await this.start();
    // Startup can outlive the caller's dispatch deadline. Never admit an expired request after
    // deletion has already observed that no runtime turn exists and completed its cleanup.
    signal?.throwIfAborted();
    const modelRef = enterpriseMode
      ? {
          providerId: "hub-managed",
          modelId: request.subagentType === "computerUse" ? "automation" : "chat",
        }
      : parsePiModelRef(request.model);
    if (this.activeByRun.has(request.runId)) {
      throw new Error(`Run ${request.runId} is already active`);
    }
    if (this.activeByContext.has(request.contextSessionId)) {
      throw new Error(`Context ${request.contextSessionId} already has an active Pi turn`);
    }

    const queue = new ComputerEventQueue();
    let resolveContextReleased!: () => void;
    const contextReleased = new Promise<void>(resolve => { resolveContextReleased = resolve; });
    const targetComputerContext = policyContext.targetComputerContext ?? null;
    const directoryScope = targetComputerContext?.directoryScope
      ? resolveDirectoryScopeRoot(targetComputerContext.directoryScope, this.workspaceRoot)
      : undefined;
    if (directoryScope) {
      resolveScopedWorkspacePath(request.cwd, this.workspaceRoot, directoryScope);
    }
    const silentDigest = request.requestSource === "voice-digest-silent";
    const active: ActiveTurn = {
      contextReleased,
      resolveContextReleased,
      taskConfiguration: request.taskConfiguration === undefined ? defaultTaskConfiguration() : parseTaskConfiguration(request.taskConfiguration),
      runId: request.runId,
      credentialScopeId: request.credentialScopeId ?? request.runId,
      botId: request.botId,
      contextSessionId: request.contextSessionId,
      screenBotId: request.screenBotId ?? request.botId,
      conversationId: request.conversationId,
      channelId: request.channelId,
      deliveryId: request.deliveryId,
      runtimeProfile: request.runtimeProfile ?? "agent",
      subagentType: request.subagentType ?? null,
      turnStartedAt: Date.now(),
      runtimeEngine: request.runtimeEngine ?? DEFAULT_RUNTIME_ENGINE,
      enterprisePolicy,
      retryBudget,
      targetComputerContext,
      browserProfileMode: targetComputerContext?.browserProfileMode ?? "shared",
      ...(directoryScope ? { directoryScope } : {}),
      ...(policyContext.desktopRequired !== undefined ? { desktopRequired: policyContext.desktopRequired } : {}),
      modelRef,
      reasoning: request.reasoning,
      ...(request.contextWindowLimit !== undefined
        ? { contextWindowLimit: request.contextWindowLimit }
        : {}),
      ...(request.compactionThresholdPercent !== undefined
        ? { compactionRatio: request.compactionThresholdPercent / 100 }
        : {}),
      cwd: request.cwd,
      // Keep the session's instructions intact so silent voice digests do not rewrite the system prompt
      // or bust the prompt cache between live voice calls and subsequent text turns.
      instructions: request.instructions,
      connectorInstructions: request.connectorInstructions,
      userInfoMessage: request.userInfo
        ? botUserInfoMessage(request.userInfo, request.userInfoEpoch ?? 0)
        : null,
      todoUpdate: request.todoUpdate ?? null,
      resetSelfSummaryCount: request.resetSelfSummaryCount !== false,
      requestSource: request.requestSource ?? "turn",
      disableHostScreen: silentDigest || request.disableHostScreen === true,
      outcomeThread: request.outcomeThread,
      goalThread: request.goalThread,
      outcomesEnabled: request.outcomesEnabled === true,
      groupTasksEnabled: request.groupTasksEnabled === true,
      groupCoordinationEnabled: request.groupCoordinationEnabled === true,
      isGroupCoordinator: request.isGroupCoordinator === true,
      groupTurn: request.groupTurn === true,
      directTextReply: !silentDigest && request.directTextReply === true && (request.runtimeProfile ?? "agent") === "agent" &&
        !request.subagentType && request.accessMode === "full" && !request.groupTurn && request.requestSource !== "automation",
      turnId: request.runId,
      session: null,
      sessionPath: null,
      sessionAttached: false,
      queue,
      unsubscribe: null,
      assistantOrdinal: 0,
      currentAssistantId: null,
      currentReasoningId: null,
      startedItems: new Set(),
      toolArgs: new Map(),
      lastStopReason: null,
      lastErrorMessage: null,
      sentMessageCount: 0,
      initialUserStarted: false,
      initialUserClientId: request.clientMessageId,
      pluginNamespaces: silentDigest ? [] : request.dynamicNamespaces ?? [],
      pluginRuntimePackages: silentDigest ? undefined : request.pluginRuntimePackages as import("@outcomego/plugin-sdk").PluginRuntimePackage[] | undefined,
      pluginAbortController: new AbortController(),
      accessMode: request.accessMode,
      borrowedBotId: request.borrowedBotId,
      attachmentTempDirectories: [],
      attachmentOwnerBotId: request.attachmentOwnerBotId,
      imageGeneration: request.imageGeneration,
      imageGenerationCalls: 0,
    };
    if (!silentDigest && request.replyPreviewAttempt !== undefined) {
      const attempt = request.replyPreviewAttempt;
      let firstPreviewPublished = false;
      active.replyPreview = new ReplyPreviewPublisher(
        async (callId, content) => {
          const publishingAt = performance.now();
          const published = await this.tools.publishReplyPreview(active, attempt, callId, content);
          if (!published || !content || firstPreviewPublished) return;
          firstPreviewPublished = true;
          const publishedAt = performance.now();
          console.info(JSON.stringify({
            event: "reply_preview.first_published",
            runId: active.runId,
            elapsedMs: Math.round(publishedAt - startedAt),
            contentReadyMs: Math.round(publishingAt - startedAt),
            publishMs: Math.round(publishedAt - publishingAt),
            ...(active.firstReplyTextAt === undefined ? {} : {
              firstTextToPublishMs: Math.round(publishedAt - active.firstReplyTextAt),
            }),
          }));
        }
      );
    }
    // Only the user-facing parent of a realtime voice call narrates.
    if (!silentDigest && request.voiceNarration && !active.subagentType && active.requestSource !== "automation") {
      active.narrator = new VoiceNarrator(
        active,
        { model: request.voiceNarration.model, reasoning: request.voiceNarration.reasoning, userRequest: request.content },
        { infer: (narration) => this.infer(narration), deliver: (text) => this.tools.narrate(active, text) }
      );
      active.speech = new SendToUserSpeech(async (callId, text) => {
        await this.tools.speakChunk(active, callId, text);
        active.narrator?.spoke("agent", text);
      });
    } else if (!silentDigest && request.voiceSpeech && !active.subagentType && active.requestSource !== "automation") {
      // A room turn in a voice call: no narrator, but the room message is still spoken as it is written.
      active.speech = new SendToUserSpeech(
        (callId, text) => this.tools.speakChunk(active, callId, text),
        { toRoom: true }
      );
    }
    this.activeByRun.set(active.runId, active);
    this.activeByContext.set(active.contextSessionId, active);
    const abortSetup = () => { void this.cancel(active.runId, "stop", { source: "setup_aborted" }).catch(() => {}); };
    signal?.addEventListener("abort", abortSetup, { once: true });

    try {
      signal?.throwIfAborted();
      if (enterpriseMode) {
        // Fail-Closed validation: enterprise mode must have a Hub 003 route handle and never touches local auth.json.
        gateway.resolveEnterpriseHubRoute(enterprisePolicy);
      } else {
        this.resolveModel(modelRef);
        const personalSlot = gateway.accountPool.selectSlot(modelRef.providerId, {
          capability: active.subagentType === "computerUse" ? "automation" : "chat",
          requiresImageInput: active.subagentType === "computerUse",
        });
        const resolvedSlotCred = await resolveAccountSlotCredential(personalSlot, {
          agentDir: this.agentDir,
          authPath: this.authPath,
        });
        const hasSlotCredential = Boolean(
          resolvedSlotCred &&
            resolvedSlotCred.source !== "legacy_default" &&
            (resolvedSlotCred.apiKey || resolvedSlotCred.headers)
        );
        if (!hasSlotCredential) {
          const authentication = await this.modelRuntime?.checkAuth(modelRef.providerId);
          signal?.throwIfAborted();
          if (!authentication) {
            throw new Error(`Pi inference provider ${modelRef.providerId} is not configured`);
          }
        }
      }
      // Routine runs can't message the user, so they neither own forms nor use up the low-disk reminder.
      if (!active.subagentType && active.requestSource !== "automation" && active.requestSource !== "voice-digest-silent") {
        const [messagesAvailable, screenAvailable] = await Promise.all([
          this.tools.messagesAvailable(),
          !active.disableHostScreen && this.tools.screenAvailable ? this.tools.screenAvailable() : Promise.resolve(false),
        ]);
        active.messagesAvailable = messagesAvailable;
        active.screenAvailable = screenAvailable;
        await this.tools.userForms.beginTurn(active.botId, active.runId);
        active.diskPressureEpisode = await this.diskPressure.claim(active.botId).catch(() => null);
        active.installNotice = await this.installNotice.claim(active.botId).catch(() => null);
        active.processNotice = await this.processNotice.claim(active.botId).catch(() => null);
      } else if (active.subagentType === "computerUse" && active.accessMode !== "research_readonly") {
        active.screenAvailable = !active.disableHostScreen && this.tools.screenAvailable ? await this.tools.screenAvailable() : false;
      }
      await this.botStore?.openForWake(active.botId);
      await this.botStore?.recordRequestId(active.botId, active.runId);
      await this.botStore?.appendConversationEnvelope(active.botId, {
        role: "system",
        content: active.instructions,
        contextSessionId: active.contextSessionId,
        turnId: active.turnId,
      });
      if (request.agentProfileSnapshot) {
        await this.botStore?.setPromptSnapshot(
          active.botId,
          "agentProfilePromptSnapshot",
          request.agentProfileSnapshot
        );
      }
      await this.botStore?.appendConversationEnvelope(active.botId, {
        role: "user",
        content: request.content,
        images: request.images?.length ?? 0,
        contextSessionId: active.contextSessionId,
        turnId: active.turnId,
      });
      // Reserve the run/context before the first asynchronous setup operation.
      // Otherwise two requests can both pass the checks above and open the same
      // append-only Pi session concurrently.
      // A turn sent right after a cancelled first turn can arrive before the server
      // recorded that turn's session; it continues the file rather than starting a second.
      const sessionPath = request.sessionPath
        ? assertSessionPath(this.sessionsDir, request.sessionPath)
        : await existingContextSessionPath(this.sessionsDir, active.contextSessionId);
      const contextState = await this.contextState(active.contextSessionId);
      await this.compactionArchive.enforceSizeLimit(active.contextSessionId, sessionPath);
      const uploaded = await prepareUserImages(decodeInlineImages(request.images ?? []));
      const attachments = await loadAttachmentImages(request.cwd, request.fileAttachments ?? [], request.attachmentOwnerBotId ?? request.botId);
      active.attachmentTempDirectories = attachments.tempDirectories;
      const session = await this.createSession({ ...request, sessionPath }, active);
      const openedSessionPath = session.sessionFile;
      if (!openedSessionPath) {
        session.dispose();
        throw new Error("Pi did not create a durable session file");
      }
      assertSessionPath(this.sessionsDir, openedSessionPath);
      active.session = session;
      this.bindTurnStop(active, session);
      active.sessionPath = openedSessionPath;
      if (!silentDigest && request.userInfo) {
        // Workers do not receive a server-side epoch; use the durable local one
        // so their opening snapshot also refreshes after a summary.
        const userInfoEpoch = request.userInfoEpoch ?? contextState.epoch;
        const pinned = prepareDynamicToolCatalog(
          session.sessionManager,
          userInfoEpoch,
          this.tools.contextCatalog(active)
        );
        const userInfo = pinUserInfo(
          session.sessionManager,
          userInfoEpoch,
          enrichUserInfo(request.userInfo, {
            cwd: active.cwd,
            catalog: null,
            taskConfiguration: active.taskConfiguration,
            subagent: Boolean(active.subagentType),
          }),
          pinned.catalog
        );
        active.userInfoMessage = botUserInfoMessage(userInfo.content, userInfoEpoch);
        if (userInfo.update) {
          await session.sendCustomMessage({
            customType: "openteam-user-info-update",
            content: userInfo.update,
            display: false,
            details: { origin: "host" },
          }, { triggerTurn: false });
          userInfo.acknowledge();
        }
        if (pinned.update) {
          await session.sendCustomMessage({
            customType: "openteam-catalog-update",
            content: pinned.update,
            display: false,
            details: { origin: "host" },
          }, { triggerTurn: false });
          pinned.acknowledge();
        }
      }
      active.unsubscribe = session.subscribe((event) => this.routeEvent(active, event));
      const recordedInputIds = new Set(session.sessionManager.getEntries().flatMap((entry) => entry.type === "custom" && entry.customType === "outcomego-input-receipt" && typeof (entry.data as { messageId?: unknown })?.messageId === "string" ? [(entry.data as { messageId: string }).messageId] : []));
      for (const message of request.prependMessages ?? []) {
        if (recordedInputIds.has(message.id)) continue;
        const present = session.messages.some((entry) =>
          entry.role === "custom" &&
          (entry.details as { messageId?: string } | undefined)?.messageId === message.id
        );
        const ambient = await prepareUserImages(decodeInlineImages(message.images ?? []));
        const ambientText = [message.content, ambient.notice].filter(Boolean).join("\n");
        if (!present) await session.sendCustomMessage({
          customType: "outcomego-ambient",
          content: ambient.images.length ? [{ type: "text", text: ambientText }, ...ambient.images] : ambientText,
          display: false,
          details: { messageId: message.id, origin: "host" },
        }, { triggerTurn: false });
        if (message.id.startsWith("input:")) session.sessionManager.appendCustomEntry("outcomego-input-receipt", { messageId: message.id });
      }
      if (!silentDigest) await this.tools.recoverFormOutcomes(active);
      await this.compactionArchive.enforceSizeLimit(active.contextSessionId, active.sessionPath);
      active.pluginAbortController?.signal.throwIfAborted();
      if (sessionPath) attachSession(active);
      queue.push(contextState);
      queue.push({ type: "turn.started", turnId: active.turnId });
      const images = [...uploaded.images, ...attachments.images];
      const baseContent = recordedInputIds.has(`input:${request.clientMessageId}`) ? RESUME_RECORDED_INPUT_PROMPT : request.content;
      const content = silentDigest
        ? [
            "<system_reminder>",
            "Silent voice digest of YOUR OWN recent live voice call with the user. Absorb it as your own conversation context, call RecallMemory/UpdateMemory only if durable facts should be saved, never reply to the user, and output only NO_REPLY.",
            "</system_reminder>",
            baseContent,
          ].join("\n")
        : baseContent;
      active.narrator?.begin();
      void this.execute(active, [content, uploaded.notice].filter(Boolean).join("\n"), images);
      return queue;
    } catch (error) {
      await this.cleanup(active);
      await Promise.allSettled(
        active.attachmentTempDirectories.map((directory) =>
          rm(directory, { recursive: true, force: true })
        )
      );
      throw error;
    } finally {
      signal?.removeEventListener("abort", abortSetup);
    }
  }

  async contextState(
    contextSessionId: string
  ): Promise<Extract<ComputerEvent, { type: "context.state" }>> {
    await mkdir(this.contextSessionsDir, { recursive: true });
    await this.recoverStagedCompaction(contextSessionId);
    const manifest = await this.compactionArchive.manifest(contextSessionId);
    return {
      type: "context.state",
      contextSessionId,
      epoch: manifest.epoch,
      archives: manifest.archives.map((archive) => ({
        id: archive.id,
        sequence: archive.sequence,
        reason: archive.reason,
        prefixDigest: archive.prefixDigest,
        summaryDigest: archive.summaryDigest,
        tokensBefore: archive.tokensBefore,
        tokensAfter: archive.tokensAfter,
        imageCount: archive.imageCount,
        turnCount: archive.turnCount,
        startedAt: archive.startedAt,
        completedAt: archive.completedAt,
      })),
    };
  }

  private async recoverStagedCompaction(contextSessionId: string): Promise<void> {
    // Startup may recover before constructing its reader. Once a live reader
    // exists, a separate manager must not adopt a different coordinate system.
    const hasLiveHistory = () => {
      const active = this.activeByContext.get(contextSessionId);
      return Boolean(active?.session || active?.compactionReadPiMessages);
    };
    if (hasLiveHistory()) return;
    const stagedId = await this.compaction.stagedId(contextSessionId);
    if (!stagedId || hasLiveHistory()) return;
    const sessionPath = await existingContextSessionPath(this.sessionsDir, contextSessionId);
    if (hasLiveHistory()) return;
    if (!sessionPath) {
      await this.compaction.recoverStaged(contextSessionId, 0, []);
      return;
    }
    const manager = SessionManager.open(sessionPath, this.sessionsDir);
    await recoverStagedPiCompaction(this.compaction, manager, contextSessionId);
  }

  /**
   * A typed message supersedes only a run whose input has reached the model, as in the
   * reference; an undispatched run goes on and the message queues behind it, unless the
   * message carries the run's plain-text input for recovery. Returns whether it cancelled.
   */
  async cancel(
    runId: string,
    reason?: "user_message" | "parent_message" | "stop",
    options: { recovery?: boolean; source?: "client_disconnected" | "setup_aborted" } = {}
  ): Promise<boolean> {
    const active = this.activeByRun.get(runId);
    const engine =
      active?.runtimeEngine ??
      (this.acpAdapter?.hasActiveRun(runId) ? ACP_RUNTIME_ENGINE : undefined);
    const adapter = this.getRuntimeRegistry().resolve(engine);
    const result = await adapter.cancelTurn(runId, {
      reason,
      recovery: options.recovery,
      source: options.source,
    });
    return result.cancelled;
  }

  private async cancelPiTurn(
    runId: string,
    reason?: "user_message" | "parent_message" | "stop",
    options: { recovery?: boolean; source?: "client_disconnected" | "setup_aborted" } = {}
  ): Promise<boolean> {
    const active = this.activeByRun.get(runId);
    if (!active) throw new Error("Run is not actively executing");
    if (reason === "user_message" && !active.initialUserStarted && !options.recovery) return false;
    // The reference words every call a stop or a newer message cuts off as interrupted by the user.
    if (reason === "stop") active.stopped = true;
    if (reason) active.interruptedByUserAt ??= Date.now();
    active.cancelSource ??= options.source ?? reason ?? "unspecified";
    active.endTurnRequested = true;
    active.replyPreview?.stop(true);
    active.pluginAbortController?.abort();
    await active.session?.abort();
    if (options.recovery) await active.contextReleased;
    return true;
  }

  async disposeBotSessions(botId: string, reason?: string): Promise<void> {
    const registry = this.getRuntimeRegistry();
    for (const engine of registry.registeredEngines()) {
      await registry.resolve(engine).disposeBotSessions(botId, reason);
    }
  }

  private async disposePiBotSessions(botId: string): Promise<void> {
    const matching = [...this.activeByRun.values()].filter((turn) => turn.botId === botId);
    await Promise.allSettled(
      matching.map((turn) => this.cancelPiTurn(turn.runId, "stop", { recovery: true }))
    );
    this.stopBackgroundShells(botId);
  }

  async deleteContextSession(contextSessionId: string, sessionPath?: string): Promise<void> {
    if (this.activeByContext.has(contextSessionId)) {
      throw new Error("Cannot delete an active context session");
    }
    this.providerConnections.dispose(contextSessionId);
    await this.compaction.remove(contextSessionId);
    const recordedPath = sessionPath ?? await existingContextSessionPath(this.sessionsDir, contextSessionId);
    if (!recordedPath) return;
    const removable = await resolvedDisposableSessionPath(this.sessionsDir, recordedPath);
    if (!removable) {
      // A recorded path outside the session root is stale bookkeeping, not a reason to keep the
      // chat undeletable; the caller removes the database row either way.
      console.warn(
        `context session ${contextSessionId} records an unavailable path or one outside the session root; leaving ${recordedPath} untouched`
      );
      return;
    }
    await rm(removable, { force: true });
  }

  private bindTurnStop(active: ActiveTurn, session: AgentSession): void {
    const previousFinish = session.agent.finishTurn;
    session.agent.finishTurn = (turn, signal) => {
      if (active.endTurnRequested) {
        // Pi's post-run loop otherwise drains queued host follow-ups even after
        // its inner loop stops, which would run the model again after delivery.
        session.clearQueue();
        return { action: "end" };
      }
      return previousFinish?.(turn, signal);
    };
  }

  async infer(request: {
    kind?: ComputerInferenceRequest["kind"];
    capability?: ModelCapabilitySlot;
    images?: RuntimeImage[];
    instructions: string;
    prompt: string;
    cwd: string;
    timeoutMs: number;
    model: string;
    reasoning: PiReasoningLevel;
    maxTokens?: number;
    enterprisePolicy?: ComputerEnterprisePolicyEnvelope | null;
    retryBudget?: RetryBudget | null;
    signal?: AbortSignal;
  }): Promise<string> {
    const result = await this.inferWithMetrics(request);
    return result.text;
  }

  async inferWithMetrics(request: {
    kind?: ComputerInferenceRequest["kind"];
    capability?: ModelCapabilitySlot;
    images?: RuntimeImage[];
    instructions: string;
    prompt: string;
    cwd: string;
    timeoutMs: number;
    model: string;
    reasoning: PiReasoningLevel;
    maxTokens?: number;
    enterprisePolicy?: ComputerEnterprisePolicyEnvelope | null;
    retryBudget?: RetryBudget | null;
    signal?: AbortSignal;
  }): Promise<{
    text: string;
    providerId?: string | null;
    modelId?: string | null;
    usage?: {
      status: "known" | "unknown" | "not_applicable";
      inputTokens?: number | null;
      cachedInputTokens?: number | null;
      outputTokens?: number | null;
      reasoningTokens?: number | null;
    };
  }> {
    if (request.signal?.aborted) throw new Error("Memory inference canceled");
    const capability: ModelCapabilitySlot =
      request.capability ??
      (request.kind === "planning"
        ? "planning"
        : request.kind === "verification" || request.kind === "prereview"
          ? "review"
          : "background");
    const gateway = this.getModelGateway();
    if (gateway.isEnterpriseMode(request.enterprisePolicy)) {
      const result = await gateway.executeText({
        kind: request.kind,
        capability,
        instructions: request.instructions,
        prompt: request.prompt,
        images: request.images,
        maxTokens: request.maxTokens,
        timeoutMs: request.timeoutMs,
        enterprisePolicy: request.enterprisePolicy,
        retryBudget: request.retryBudget,
        signal: request.signal,
        personalExecute: async () => {
          throw new Error("Enterprise inference cannot use personal execution");
        },
      });
      return { text: result.text };
    }
    await this.start();
    const modelRef = parsePiModelRef(request.model);
    const gatewayResult = await gateway.executeText({
      kind: request.kind,
      capability,
      providerId: modelRef.providerId,
      modelId: modelRef.modelId,
      instructions: request.instructions,
      prompt: request.prompt,
      images: request.images,
      maxTokens: request.maxTokens,
      timeoutMs: request.timeoutMs,
      requiresImageInput: Boolean(request.images?.length),
      retryBudget: request.retryBudget,
      signal: request.signal,
      personalExecute: async (slot) => this.inferPersonal(request, modelRef, slot),
    });
    return {
      text: gatewayResult.text,
      providerId: modelRef.providerId,
      modelId: modelRef.modelId,
      ...(gatewayResult.usage
        ? {
            usage: {
              status: gatewayResult.usage.usageStatus,
              inputTokens: gatewayResult.usage.inputTokens,
              cachedInputTokens: gatewayResult.usage.cachedInputTokens,
              outputTokens: gatewayResult.usage.outputTokens,
              reasoningTokens: gatewayResult.usage.reasoningTokens,
            },
          }
        : {}),
    };
  }

  private async inferPersonal(
    request: {
      kind?: ComputerInferenceRequest["kind"];
      images?: RuntimeImage[];
      instructions: string;
      prompt: string;
      cwd: string;
      timeoutMs: number;
      model: string;
      reasoning: PiReasoningLevel;
      maxTokens?: number;
      signal?: AbortSignal;
    },
    modelRef: PiModelRef,
    slot?: AccountSlot | null
  ): Promise<{ text: string; usage?: Partial<GatewayTextUsage> }> {
    const modelRuntime = this.requireModelRuntime();
    const slotCredential: ResolvedAccountSlotCredential | null =
      await resolveAccountSlotCredential(slot, {
        agentDir: this.agentDir,
        authPath: this.authPath,
      });
    const hasSlotCredential = Boolean(
      slotCredential &&
        slotCredential.source !== "legacy_default" &&
        (slotCredential.apiKey || slotCredential.headers)
    );
    if (!hasSlotCredential && !(await modelRuntime.checkAuth(modelRef.providerId))) {
      throw new Error(`Pi inference provider ${modelRef.providerId} is not configured`);
    }
    const baseModel = this.resolveModel(modelRef);
    const model =
      slotCredential?.baseUrl ? { ...baseModel, baseUrl: slotCredential.baseUrl } : baseModel;
    if (request.images?.length && !model.input?.includes("image")) {
      throw new Error("Selected inference model cannot review visual evidence");
    }
    const controller = new AbortController();
    const signal = request.signal
      ? AbortSignal.any([controller.signal, request.signal])
      : controller.signal;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, request.timeoutMs);
    timer.unref();
    // Pi partitions cached sockets by account ID. Our leases additionally
    // separate models/endpoints and prevent concurrent use of one session key.
    const connection = model.api === "openai-codex-responses"
      ? this.inferenceConnections.acquire(
          JSON.stringify([modelRef.providerId, slot?.profileId ?? "default", model.id, model.baseUrl])
        )
      : undefined;
    let reusable = false;
    const inferenceStartedAt = performance.now();
    let outcome = "error";
    let firstDeltaMs: number | null = null;
    let firstTextDeltaMs: number | null = null;
    let usage: { inputTokens?: number; cachedInputTokens?: number; outputTokens?: number; reasoningTokens?: number } = {};
    try {
      signal.throwIfAborted();
      const streamOpts = {
        signal,
        ...inferenceReasoningOptions(model, request.reasoning),
        ...(hasSlotCredential && slotCredential?.apiKey ? { apiKey: slotCredential.apiKey } : {}),
        ...(hasSlotCredential && slotCredential?.headers ? { headers: slotCredential.headers } : {}),
        ...(request.maxTokens ? { maxTokens: request.maxTokens } : {}),
        ...(model.provider === "opencode" || isOpenCodeUrl(model.baseUrl)
          ? ({ opencodeCwd: request.cwd } satisfies OpenCodeRequestOptions)
          : {}),
        ...(connection?.sessionId ? {
          sessionId: connection.sessionId,
          // Reuse only the transport. "websocket" sends full input every time
          // (unlike websocket-cached); Pi retains its normal SSE fallback.
          transport: "websocket" as const,
        } : {}),
      };
      const context = {
        systemPrompt: request.instructions,
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: request.prompt }, ...(request.images ?? [])],
            timestamp: Date.now(),
          },
        ] as never,
        tools: [],
      };
      const stream =
        model.provider !== "opencode" && isOpenCodeUrl(model.baseUrl)
          ? runOpenCodeStream(
              (adaptedModel, adaptedContext, adaptedOptions) =>
                modelRuntime.streamSimple(adaptedModel, adaptedContext, adaptedOptions),
              model,
              context,
              streamOpts
            )
          : modelRuntime.streamSimple(model, context, streamOpts);
      // completeSimple uses this same stream and result. Observe only timings;
      // start/content-block events do not establish that any output arrived.
      for await (const event of stream) {
        if ((event.type === "text_delta" || event.type === "thinking_delta" || event.type === "toolcall_delta")
          && event.delta.length > 0) {
          const elapsed = Math.round(performance.now() - inferenceStartedAt);
          firstDeltaMs ??= elapsed;
          if (event.type === "text_delta") firstTextDeltaMs ??= elapsed;
        }
      }
      const result = await stream.result();
      usage = {
        inputTokens: result.usage?.input,
        cachedInputTokens: result.usage?.cacheRead,
        outputTokens: result.usage?.output,
        reasoningTokens: result.usage?.reasoning,
      };
      signal.throwIfAborted();
      if (result.stopReason === "error" || result.stopReason === "aborted") {
        throw new Error(result.errorMessage || `Memory inference ${result.stopReason}`);
      }
      const assistantText = textFromContent(result.content);
      if (!assistantText.trim()) throw new Error("Memory inference returned no assistant text");
      reusable = true;
      outcome = "success";
      return { text: assistantText, usage };
    } catch (error) {
      if (timedOut) throw new Error("Memory inference timed out", { cause: error });
      if (request.signal?.aborted) throw new Error("Memory inference canceled", { cause: error });
      throw error;
    } finally {
      clearTimeout(timer);
      connection?.release(reusable && !signal.aborted);
      // Metadata only: never emit prompts, responses, errors, paths or credentials.
      console.info(JSON.stringify({
        event: "utility_inference.metrics",
        firstDeltaMs,
        firstTextDeltaMs,
        kind: request.kind ?? "unspecified",
        provider: modelRef.providerId,
        model: modelRef.modelId,
        reasoning: request.reasoning,
        durationMs: Math.round(performance.now() - inferenceStartedAt),
        timeoutMs: request.timeoutMs,
        outcome: timedOut ? "timeout" : request.signal?.aborted ? "canceled" : outcome,
        ...usage,
      }));
    }
  }

  async *streamInfer(
    request: ComputerStreamInferenceRequest & { cwd: string; signal?: AbortSignal }
  ): AsyncGenerator<ComputerStreamInferenceEvent, void, void> {
    if (request.signal?.aborted) {
      yield { type: "error", code: "aborted", message: "Stream inference canceled" };
      return;
    }
    const gateway = this.getModelGateway();
    if (gateway.isEnterpriseMode()) {
      yield {
        type: "error",
        code: "enterprise_stream_unsupported",
        message: "Personal stream inference is unavailable in enterprise mode",
      };
      return;
    }
    await this.start();
    if (!request.model) {
      await this.refreshAuthentication().catch(() => undefined);
    }
    const modelRef: PiModelRef = request.model
      ? parsePiModelRef(request.model)
      : this.inferenceSettings;
    if (!modelRef.modelId) {
      yield {
        type: "error",
        code: "model_unconfigured",
        message: "Default inference model is not configured",
      };
      return;
    }
    const modelRuntime = this.requireModelRuntime();
    const hasImages = request.messages.some((message) => (message.images?.length ?? 0) > 0);
    const slot = gateway.accountPool.selectSlot(modelRef.providerId, {
      capability: "chat",
      requiresImageInput: hasImages,
    });
    const slotCredential: ResolvedAccountSlotCredential | null =
      await resolveAccountSlotCredential(slot, {
        agentDir: this.agentDir,
        authPath: this.authPath,
      });
    const hasSlotCredential = Boolean(
      slotCredential &&
        slotCredential.source !== "legacy_default" &&
        (slotCredential.apiKey || slotCredential.headers)
    );
    if (!hasSlotCredential && !(await modelRuntime.checkAuth(modelRef.providerId))) {
      yield {
        type: "error",
        code: "model_unconfigured",
        message: `Pi inference provider ${modelRef.providerId} is not configured`,
      };
      return;
    }
    let baseModel;
    try {
      baseModel = this.resolveModel(modelRef);
    } catch (error) {
      yield {
        type: "error",
        code: "model_unconfigured",
        message: error instanceof Error ? error.message : String(error),
      };
      return;
    }
    const model = slotCredential?.baseUrl ? { ...baseModel, baseUrl: slotCredential.baseUrl } : baseModel;
    if (hasImages && !model.input?.includes("image")) {
      yield {
        type: "error",
        code: "vision_unsupported",
        message: "Selected inference model does not support image input",
      };
      return;
    }
    const controller = new AbortController();
    const signal = request.signal
      ? AbortSignal.any([controller.signal, request.signal])
      : controller.signal;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, request.timeoutMs);
    timer.unref();
    const connection =
      model.api === "openai-codex-responses"
        ? this.inferenceConnections.acquire(
            JSON.stringify([modelRef.providerId, slot?.profileId ?? "default", model.id, model.baseUrl])
          )
        : undefined;
    let reusable = false;
    const startedAt = performance.now();
    let outcome = "error";
    let firstTextDeltaMs: number | null = null;
    let usage: {
      inputTokens?: number;
      cachedInputTokens?: number;
      outputTokens?: number;
      reasoningTokens?: number;
    } = {};
    try {
      signal.throwIfAborted();
      const streamOpts = {
        signal,
        ...inferenceReasoningOptions(model, request.reasoning),
        ...(hasSlotCredential && slotCredential?.apiKey ? { apiKey: slotCredential.apiKey } : {}),
        ...(hasSlotCredential && slotCredential?.headers ? { headers: slotCredential.headers } : {}),
        ...(request.maxTokens ? { maxTokens: request.maxTokens } : {}),
        ...(model.provider === "opencode" || isOpenCodeUrl(model.baseUrl)
          ? ({ opencodeCwd: request.cwd } satisfies OpenCodeRequestOptions)
          : {}),
        ...(connection?.sessionId
          ? {
              sessionId: connection.sessionId,
              transport: "websocket" as const,
            }
          : {}),
      };
      const now = Date.now();
      const context = {
        systemPrompt: request.instructions,
        messages: request.messages.map((message, index) =>
          message.role === "user"
            ? {
                role: "user" as const,
                content: [
                  ...(message.text ? [{ type: "text" as const, text: message.text }] : []),
                  ...(message.images ?? []).map((image) => ({
                    type: "image" as const,
                    data: image.data,
                    mimeType: image.mimeType,
                  })),
                ],
                timestamp: now + index,
              }
            : {
                role: "assistant" as const,
                content: [{ type: "text" as const, text: message.text }],
                api: model.api,
                provider: model.provider,
                model: model.id,
                usage: {
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  totalTokens: 0,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
                stopReason: "stop" as const,
                timestamp: now + index,
              }
        ) as never,
        tools: [],
      };
      const stream =
        model.provider !== "opencode" && isOpenCodeUrl(model.baseUrl)
          ? runOpenCodeStream(
              (adaptedModel, adaptedContext, adaptedOptions) =>
                modelRuntime.streamSimple(adaptedModel, adaptedContext, adaptedOptions),
              model,
              context,
              streamOpts
            )
          : modelRuntime.streamSimple(model, context, streamOpts);
      let assembled = "";
      for await (const event of stream) {
        if (signal.aborted) break;
        if (event.type === "text_delta" && event.delta.length > 0) {
          firstTextDeltaMs ??= Math.round(performance.now() - startedAt);
          assembled += event.delta;
          yield { type: "delta", text: event.delta };
        }
      }
      const result = await stream.result();
      usage = {
        inputTokens: result.usage?.input,
        cachedInputTokens: result.usage?.cacheRead,
        outputTokens: result.usage?.output,
        reasoningTokens: result.usage?.reasoning,
      };
      if (signal.aborted) {
        yield {
          type: "error",
          code: timedOut ? "timeout" : "aborted",
          message: timedOut ? "Stream inference timed out" : "Stream inference canceled",
        };
        return;
      }
      if (result.stopReason === "error" || result.stopReason === "aborted") {
        yield {
          type: "error",
          code: "inference_failed",
          message: result.errorMessage || `Stream inference ${result.stopReason}`,
        };
        return;
      }
      const finalText = assembled || textFromContent(result.content);
      reusable = true;
      outcome = "success";
      yield {
        type: "done",
        text: finalText,
        providerId: modelRef.providerId,
        modelId: modelRef.modelId,
        usage: {
          status:
            typeof usage.inputTokens === "number" || typeof usage.outputTokens === "number"
              ? "known"
              : "unknown",
          inputTokens: usage.inputTokens ?? null,
          cachedInputTokens: usage.cachedInputTokens ?? null,
          outputTokens: usage.outputTokens ?? null,
          reasoningTokens: usage.reasoningTokens ?? null,
        },
      };
    } catch (error) {
      yield {
        type: "error",
        code: timedOut ? "timeout" : request.signal?.aborted ? "aborted" : "inference_failed",
        message: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearTimeout(timer);
      connection?.release(reusable && !signal.aborted);
      // Metadata only: never emit prompts, images, responses, or credentials.
      console.info(
        JSON.stringify({
          event: "voice_stream_inference.metrics",
          firstTextDeltaMs,
          provider: modelRef.providerId,
          model: modelRef.modelId,
          reasoning: request.reasoning,
          hasImages,
          durationMs: Math.round(performance.now() - startedAt),
          outcome: timedOut ? "timeout" : request.signal?.aborted ? "canceled" : outcome,
          ...usage,
        })
      );
    }
  }

  private async refreshAuthentication(): Promise<void> {
    let settings;
    try {
      settings = JSON.parse(await readFile(this.settingsPath, "utf8")).inference;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    this.inferenceSettings = settings?.modelId
      ? serverInferenceSettings(settings.providerId, settings.modelId, settings.reasoning)
      : defaultServerInferenceSettings(settings?.providerId, settings?.reasoning);
    this.authentication = await this.modelRuntime?.checkAuth(this.inferenceSettings.providerId);
    this.authenticated = Boolean(this.authentication);
  }

  private resolveModel(ref: PiModelRef, budget?: AgentContextBudgetOptions) {
    const modelRuntime = this.modelRuntime;
    if (!modelRuntime) throw new Error("Pi model runtime is not initialized");
    return withAgentOutputBudget(withProviderCacheCompat(requireInferenceModel(modelRuntime, ref)), budget);
  }

  private requireModelRuntime(): ModelRuntime {
    if (!this.modelRuntime) throw new Error("Pi model runtime is not initialized");
    return this.modelRuntime;
  }

  private async createSession(
    request: ComputerTurnRequest,
    active: ActiveTurn
  ): Promise<AgentSession> {
    const manager = request.sessionPath
      ? SessionManager.open(request.sessionPath, this.sessionsDir, request.cwd)
      : SessionManager.create(request.cwd, this.sessionsDir, {
          id: request.contextSessionId,
        });
    // An idle timer must never close a connection while the next turn is using it.
    if (active.modelRef.providerId === "openai-codex") {
      this.providerConnections.acquire(manager.getSessionId());
    } else {
      this.providerConnections.dispose(manager.getSessionId());
    }
    return this.createStandaloneSession(
      request.cwd,
      active.instructions,
      manager,
      active,
      active.modelRef
    );
  }

  private async ensureEnterpriseHubManagedProvider(
    modelRuntime: ModelRuntime,
    baseUrl: string
  ): Promise<void> {
    const cleanBaseUrl = baseUrl.trim().replace(/\/+$/, "");
    modelRuntime.registerProvider("hub-managed", {
      baseUrl: cleanBaseUrl,
      apiKey: "hub-managed-session-lease",
      api: "openai-completions",
      models: [
        {
          id: "chat",
          name: "Hub Managed (chat)",
          reasoning: true,
          input: ["text", "image"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 200_000,
          maxTokens: 16_384,
        },
        {
          id: "automation",
          name: "Hub Managed (automation)",
          reasoning: true,
          input: ["text", "image"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 200_000,
          maxTokens: 16_384,
        },
      ],
    });
    await modelRuntime.setRuntimeApiKey("hub-managed", "hub-managed-session-lease");
  }

  private async createStandaloneSession(
    cwd: string,
    instructions: string,
    sessionManager: SessionManager,
    active: ActiveTurn,
    modelRef: PiModelRef
  ): Promise<AgentSession> {
    const modelRuntime = this.modelRuntime;
    if (!modelRuntime) throw new Error("Pi model runtime is not initialized");
    const compactionHistory = await prepareCompactionHistory(
      this.compaction, this.compactionArchive, sessionManager, active.contextSessionId
    );
    active.compactionReadPiMessages = compactionHistory.read;
    active.compactionReadPiBoundary = compactionHistory.boundary;
    active.compactionUsageInvalidated = compactionHistory.hasUnmeasuredRecovery;
    const gateway = this.getModelGateway();
    const enterpriseMode = gateway.isEnterpriseMode(active.enterprisePolicy);
    const personalSlot =
      !enterpriseMode && modelRef?.providerId
        ? gateway.accountPool.selectSlot(modelRef.providerId, {
            capability: active.subagentType === "computerUse" ? "automation" : "chat",
            requiresImageInput: active.subagentType === "computerUse",
          })
        : null;
    const personalSlotCredential = !enterpriseMode
      ? await resolveAccountSlotCredential(personalSlot, {
          agentDir: this.agentDir,
          authPath: this.authPath,
        })
      : null;
    const hasPersonalSlotCredential = Boolean(
      personalSlotCredential &&
        personalSlotCredential.source !== "legacy_default" &&
        (personalSlotCredential.apiKey || personalSlotCredential.headers)
    );
    const contextBudget: AgentContextBudgetOptions = {
      contextWindowLimit: active.contextWindowLimit,
      compactionRatio: active.compactionRatio,
    };
    const enterpriseCapability: ModelCapabilitySlot =
      active.subagentType === "computerUse" ? "automation" : "chat";
    const enterprisePiModel = enterpriseMode
      ? gateway.buildEnterprisePiModel(active.enterprisePolicy, enterpriseCapability)
      : null;
    if (enterpriseMode && enterprisePiModel) {
      await this.ensureEnterpriseHubManagedProvider(
        modelRuntime,
        enterprisePiModel.model.baseUrl
      );
    }
    let model = enterprisePiModel
      ? withAgentOutputBudget(enterprisePiModel.model)
      : this.resolveModel(modelRef, contextBudget);
    if (!enterpriseMode && personalSlotCredential?.baseUrl) {
      model = { ...model, baseUrl: personalSlotCredential.baseUrl };
    }
    if (!enterpriseMode && active.subagentType === "computerUse" && !model.input.includes("image")) {
      // Refresh stale saved capabilities before rejecting a graphical task.
      await this.inferenceProviders.verify({ ...modelRef, reasoning: active.reasoning });
      model = this.resolveModel(modelRef, contextBudget);
    }
    assertGraphicalModel(model, active.subagentType);
    const thinkingLevel = clampThinkingLevel(model, active.reasoning);
    const persistReserve = botPiPersistReserve(model.contextWindow ?? 0, active.compactionRatio);
    const retry = resolvePiRetrySettings(active.enterprisePolicy, active.retryBudget);
    const settingsManager = SettingsManager.inMemory({
      defaultProvider: model.provider,
      defaultModel: model.id,
      defaultThinkingLevel: thinkingLevel,
      compaction: {
        enabled: true,
        reserveTokens: persistReserve,
        keepRecentTokens: 1,
      },
      retry,
      cacheWarming: "off",
      steeringMode: "all",
      followUpMode: "one-at-a-time",
    });
    let enterpriseStepIndex = 0;
    let activeEnterpriseInvocationId: string | null = enterprisePiModel?.route.invocationId ?? null;
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir: this.agentDir,
      settingsManager,
      noExtensions: true,
      noPromptTemplates: true,
      noThemes: true,
      systemPrompt: taskProgressBaseInstructions(instructions),
      extensionFactories: [
        this.compactionExtension(sessionManager, active, compactionHistory),
        reasoningExtension(model, active.reasoning),
        inferenceMetricsExtension(active.runId, {
          turnId: active.turnId,
          runtimeEngine: active.runtimeEngine ?? DEFAULT_RUNTIME_ENGINE,
          adapterId: active.enterprisePolicy?.acpAdapterId ?? null,
          resolveInvocationId: enterprisePiModel ? () => activeEnterpriseInvocationId : undefined,
          onUsageReported: (usageEvent) => active.queue.push(usageEvent),
        }),
        pluginComponentsExtension(active),
        untrustedResultsExtension(),
        endTurnHoldExtension(active),
        ...(active.narrator ? [voiceNarrationExtension(active.narrator, active)] : []),
        ...(active.speech ? [sendToUserSpeechExtension(active.speech)] : []),
        directDynamicToolsExtension({
          registered: () => active.session?.getActiveToolNames() ?? this.tools.directToolNames(active),
          cursor: () => this.tools.cursorToolNames(active),
        }),
      ],
    });
    await resourceLoader.reload();
    const customTools = this.customTools(active);
    const { session } = await createAgentSession({
      cwd,
      agentDir: this.agentDir,
      modelRuntime,
      model,
      thinkingLevel,
      noTools: "builtin",
      tools: customTools.map((tool) => tool.name),
      customTools,
      resourceLoader,
      sessionManager,
      settingsManager,
    });
    // Pi's request timeout covers headers. Its CLI also installs a body-idle
    // dispatcher, but embedded sessions need their own response-body guard.
    const stream = session.agent.streamFunction;
    const deadlineOptions = {
      retryBudget: active.retryBudget,
      enterpriseMode,
    };
    const deadlines = streamDeadlines(this.streamTimers, deadlineOptions);
    const serverUrl = this.serverUrl.replace(/\/+$/, "");
    const controlToken = this.controlToken;
    const wrapEnterpriseStepLeaseFetch = (baseFetch: typeof fetch): typeof fetch => {
      if (!enterprisePiModel) return baseFetch;
      const route = enterprisePiModel.route;
      return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const currentStep = enterpriseStepIndex++;
        if (currentStep === 0) {
          activeEnterpriseInvocationId = route.invocationId ?? null;
          return baseFetch(input, init);
        }
        activeEnterpriseInvocationId = null;
        const authRes = await fetch(`${serverUrl}/api/internal/models/authorize-step`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${controlToken}`,
            "x-outcomego-control-token": controlToken,
          },
          body: JSON.stringify({
            botId: active.botId,
            runId: active.runId,
            stepIndex: currentStep + 1,
            capability: enterpriseCapability,
            ownershipEpoch: route.ownershipEpoch,
          }),
          signal: init?.signal ?? AbortSignal.timeout(10_000),
        });
        const authBody = (await authRes.json().catch(() => null)) as Record<string, unknown> | null;
        const freshLeaseId =
          typeof authBody?.executionLeaseId === "string" ? authBody.executionLeaseId.trim() : "";
        const freshInvocationId =
          typeof authBody?.invocationId === "string" ? authBody.invocationId.trim() : "";
        if (freshInvocationId) {
          activeEnterpriseInvocationId = freshInvocationId;
        }
        if (!authRes.ok || authBody?.allowed === false || !freshLeaseId) {
          return new Response(
            JSON.stringify(
              authBody ?? {
                error: {
                  code: "enterprise_step_authorization_failed",
                  message: `Enterprise Hub rejected step ${currentStep + 1} authorization (HTTP ${authRes.status}).`,
                },
              }
            ),
            {
              status: authRes.ok ? 403 : authRes.status,
              headers: { "content-type": "application/json; charset=utf-8" },
            }
          );
        }
        const nextHeaders = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        nextHeaders.set("authorization", `Bearer ${freshLeaseId}`);
        nextHeaders.set("X-Hub-Execution-Lease", freshLeaseId);
        if (freshInvocationId) {
          nextHeaders.set("X-OutcomeGo-Invocation-Id", freshInvocationId);
        }
        return baseFetch(input, { ...init, headers: nextHeaders });
      }) as typeof fetch;
    };
    session.agent.streamFunction = deadlines.wrap((model, context, options) => {
      const baseOpenAiFetch =
        model.api === "openai-completions"
          ? providerIdleFetch(options?.fetch ?? fetch, settingsManager.getHttpIdleTimeoutMs())
          : undefined;
      const nextOptions = {
        ...options,
        ...(enterprisePiModel
          ? { apiKey: enterprisePiModel.route.invocationToken }
          : hasPersonalSlotCredential && personalSlotCredential?.apiKey
            ? { apiKey: personalSlotCredential.apiKey }
            : {}),
        ...(hasPersonalSlotCredential && personalSlotCredential?.headers
          ? {
              headers: {
                ...(options?.headers ?? {}),
                ...personalSlotCredential.headers,
              },
            }
          : {}),
        ...(baseOpenAiFetch
          ? { fetch: wrapEnterpriseStepLeaseFetch(baseOpenAiFetch) }
          : {}),
        ...(model.provider === "opencode" || isOpenCodeUrl(model.baseUrl)
          ? ({ opencodeCwd: cwd } satisfies OpenCodeRequestOptions)
          : {}),
      };
      if (model.provider !== "opencode" && isOpenCodeUrl(model.baseUrl)) {
        return runOpenCodeStream(
          (adaptedModel, adaptedContext, adaptedOptions) =>
            runPiToolWireStream(stream, adaptedModel, adaptedContext, adaptedOptions),
          model,
          context,
          nextOptions
        );
      }
      return runPiToolWireStream(stream, model, context, nextOptions);
    });
    session.subscribe((event) => deadlines.observe(event));
    retryFirstOutputStalls(session, {
      ...deadlineOptions,
      canRetryStall: () => deadlines.canRetryStall(),
    });
    return session;
  }

  private compactionExtension(
    sessionManager: SessionManager,
    active: ActiveTurn,
    history: import("./runtime/compaction-history").CompactionHistory
  ): { name: string; hidden: boolean; factory: ExtensionFactory } {
    return compactionExtension(
      this.compaction,
      (...args) => this.inferCompaction(...args),
      sessionManager,
      active,
      (messages) => this.tools.acknowledgeToolOutcomes(active, messages),
      history
    );
  }

  private async inferCompaction(
    active: ActiveTurn,
    request: BotSummaryRequest,
    signal: AbortSignal
  ): Promise<BotSummaryResult> {
    return inferCompaction(
      this.modelRuntime,
      (ref) =>
        this.resolveModel(ref, {
          contextWindowLimit: active.contextWindowLimit,
          compactionRatio: active.compactionRatio,
        }),
      (turn) => this.customTools(turn),
      active,
      request,
      signal,
      this.getModelGateway()
    );
  }

  private customTools(active: ActiveTurn) {
    return this.tools.customTools(active);
  }

  private async execute(
    active: ActiveTurn,
    content: string,
    images: RuntimeImage[]
  ): Promise<void> {
    let status: TurnStatus = "completed";
    let error: unknown;
    try {
      const session = active.session;
      if (!session) throw new Error("Pi session is not attached");
      await this.compaction.beginUserQuery(active.contextSessionId, active.resetSelfSummaryCount);
      await active.session?.prompt(content, { source: "rpc", images });
      await active.directTextDelivery;
      // A reply cut off at the output limit (or the turn's first wall-clock cut) ends the loop; continue it once.
      if (owesOutputLimitReminder(session.messages as BotMessage[], active) && !active.endTurnRequested &&
          !active.pluginAbortController?.signal.aborted) {
        active.outputLimitReminded = true;
        await session.prompt(outputLimitReminder(active), { source: "rpc", expandPromptTemplates: false });
        await active.directTextDelivery;
      }
      const graphicalReport = graphicalFinalReport(active, active.compactionReadPiMessages?.() ?? (session.messages as BotMessage[]));
      if (graphicalReport) {
        startAgentMessage(active, graphicalReport.id);
        active.queue.push({
          type: "item.completed",
          turnId: active.turnId,
          item: { type: "agentMessage", id: graphicalReport.id, text: graphicalReport.text, status: "completed" },
        });
      }
      // Nudge a turn that sent nothing, up to three times. As in the reference, a turn that
      // acknowledged the user and then only dispatched work or saved a memory gets no closing
      // nudge: the worker's result arrives in a later turn.
      const settledNormally = () => !active.endTurnRequested && !active.pluginAbortController?.signal.aborted &&
        !["aborted", "error"].includes(active.lastStopReason ?? "");
      if (isDeliveryOwed(active.requestSource)) {
        for (let attempt = 0; attempt < MAX_REPLY_NUDGES && active.sentMessageCount === 0 &&
          !active.directTextDeliveryUncertain && settledNormally(); attempt++) {
          await session.prompt(active.directTextReply
            ? "The user is still waiting for your reply. Write the answer or a necessary question directly as assistant text now. Use the rich message tool only when the reply requires it."
            : REPLY_NUDGE_PROMPT, {
            source: "rpc",
            expandPromptTemplates: false,
          });
          await active.directTextDelivery;
        }
      }
      // The loop above only catches a turn that sent nothing, so an acknowledgement hid a lost answer,
      // and a background result wake is never owed a reply. Plain text is not shown to the user, so a
      // turn that still ends on it gets one chance to send it; the model may decline when it is stale.
      // Not after a reply that already reported the work: small models resend it instead of declining.
      if ((isDeliveryOwed(active.requestSource) && active.sentMessageCount > 0 || active.requestSource === "background-revival") &&
          !active.directTextReply && !active.directTextDeliveryUncertain && !graphicalReport && settledNormally() &&
          endsWithUnsentText(session.messages as BotMessage[]) &&
          !closesAfterDeliveredReport(session.messages as BotMessage[])) {
        await session.prompt(UNSENT_TEXT_NUDGE_PROMPT, { source: "rpc", expandPromptTemplates: false });
        await active.directTextDelivery;
      }
      if (!active.pluginAbortController?.signal.aborted && active.lastStopReason !== "aborted" && active.lastStopReason !== "error") {
        const adopted = await this.compaction.settleAtTurnEnd({
          ...compactionObservation(active),
          infer: (request, signal) => this.inferCompaction(active, request, signal),
        });
        if (adopted) publishCompaction(active, adopted);
      }
      if (active.pluginAbortController?.signal.aborted || active.lastStopReason === "aborted") status = "interrupted";
      else if (active.lastStopReason === "error") {
        status = "failed";
        error = { message: active.lastErrorMessage ?? "Pi turn failed" };
      }
    } catch (caught) {
      if (active.pluginAbortController?.signal.aborted) {
        status = "interrupted";
      } else {
        status = "failed";
        error = {
          message: caught instanceof Error ? caught.message : String(caught),
        };
        active.queue.push({
          type: "runtime.error",
          turnId: active.turnId,
          message: (error as { message: string }).message,
          retrying: false,
        });
      }
    } finally {
      // A stop settles as cancelled, so the run it ends is never read as cut off and redone.
      if (active.stopped && status === "interrupted") status = "cancelled";
      logTurnEnd(active, status, error as { message?: string } | undefined);
      if (active.diskPressureReminded && active.diskPressureEpisode != null && active.session &&
        reminderStepPersisted(active.session.messages as Array<{ role: string }>))
        await this.diskPressure.commit(active.botId, active.diskPressureEpisode);
      if (active.installReminded && active.installNotice && active.session &&
        reminderStepPersisted(active.session.messages as Array<{ role: string }>, INSTALL_NOTICE_TYPE))
        await this.installNotice.commit(active.botId, active.installNotice.episode);
      if (active.processReminded && active.processNotice && active.session &&
        reminderStepPersisted(active.session.messages as Array<{ role: string }>, PROCESS_NOTICE_TYPE))
        await this.processNotice.commit(active.botId, active.processNotice.keys);
      this.compaction.parkBackground(active.contextSessionId);
      attachSession(active);
      if (this.botStore) {
        await this.botStore
          .recordTurnSettlement(active.botId, {
            turnId: active.turnId,
            status,
            ...(error === undefined ? {} : { error }),
          })
          .catch((settlementError) => console.warn("turn settlement persistence", settlementError));
      }
      // Release context ownership before publishing completion: the worker may
      // immediately dispatch the next queued user message on this event.
      await this.cleanup(active, status === "completed" && !active.pluginAbortController?.signal.aborted);
      active.queue.push({
        type: "turn.completed",
        turnId: active.turnId,
        status,
        error,
        ...(backgroundWorkPending(active) ? { backgroundWorkPending: true } : {}),
      });
      await Promise.allSettled(
        active.attachmentTempDirectories.map((directory) =>
          rm(directory, { recursive: true, force: true })
        )
      );
      this.onTurnEnd?.({
        botId: active.botId,
        screenBotId: active.screenBotId,
        cwd: active.cwd,
        sessionPath: active.sessionPath,
      });
      active.queue.end();
    }
  }

  private routeEvent(active: ActiveTurn, event: AgentSessionEvent): void {
    return routeEvent(
      this.botStore,
      active,
      event,
      (callId, content, endTurn) => this.tools.deliverAssistantText(active, callId, content, endTurn)
    );
  }

  private async cleanup(active: ActiveTurn, preserveConnection = false): Promise<void> {
    if (!active.subagentType && active.requestSource !== "automation" && active.requestSource !== "voice-digest-silent") {
      // A storage failure must not retain the active turn or mask its original error.
      // beginTurn also discards holds belonging to an interrupted previous turn.
      await this.tools.userForms.endTurn(active.botId, active.runId).catch(() => console.warn("Form hold cleanup failed"));
    }
    await active.closePluginSession?.().catch(()=>console.warn("Plugin session cleanup failed"));
    active.pluginAbortController?.abort();
    active.narrator?.stop();
    active.replyPreview?.stop(!preserveConnection);
    this.tools.clearBitwardenSecrets?.(active);
    this.activeByRun.delete(active.runId);
    this.activeByContext.delete(active.contextSessionId);
    active.unsubscribe?.();
    active.unsubscribe = null;
    try {
      const session = active.session;
      if (session) {
        const preserveProviderResources = preserveConnection && active.modelRef.providerId === "openai-codex";
        session.dispose({ preserveProviderResources });
        if (preserveProviderResources) this.providerConnections.retain(session.sessionId);
      } else {
        this.providerConnections.dispose(active.contextSessionId);
      }
    } finally {
      active.session = null;
      active.resolveContextReleased?.();
    }
  }
}

export { decodeInlineImages } from "./runtime/attachments";

export { modelVisibleSummaryTools } from "./runtime/compaction";
