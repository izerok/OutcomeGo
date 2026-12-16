import {
  ApiError,
  type BotEnvironmentMode,
  type BrowserProfileMode,
  type ExecutionEnvironmentErrorCode,
  type TargetComputerContext,
} from "@outcomego/contracts";
import type { Bot, Computer, PrismaClient } from "@outcomego/db";
import { getServerSpaceConfig } from "../../space-mode";
import { appendSegmentedAuditEvent, metadataRecord } from "../service-utils";
import type { ComputerClientPool } from "./computer-client-pool";
import {
  ComputerRegistry,
  sanitizeExecutionAuditPayload,
} from "./computer-registry";

export type BotExecutionSnapshot = Pick<
  Bot,
  | "id"
  | "spaceType"
  | "enterpriseId"
  | "ownerUserId"
  | "ownershipEpoch"
  | "enterpriseLifecycleStatus"
  | "assignedComputerId"
  | "requiredIsolationTier"
  | "requiredIsolationRank"
  | "environmentMode"
  | "directoryScope"
  | "defaultDirectory"
>;

export interface HostMachineAuthorizationRequest {
  machineId: string;
  ownerUserId?: string | null;
  scopeType: "task" | "bot";
  scopeId: string;
  capability: string;
}

export interface HostMachineAuthorizer {
  assertAuthorized(input: HostMachineAuthorizationRequest): Promise<unknown>;
}

export interface ResolveEnvironmentContext {
  botId?: string | null;
  bot?: BotExecutionSnapshot | null;
  taskRequiredIsolationRank?: number;
  requestedComputerId?: string | null;
  desktopRequired?: boolean;
  requiresTools?: boolean;
  hubReachable?: boolean;
  employeeSuspended?: boolean;
  livePolicyCheck?: boolean;
  hostMachineRequest?: HostMachineAuthorizationRequest;
  actorUserId?: string | null;
  now?: Date;
}

export type EnvironmentRemediationOption =
  | "wait_for_recovery"
  | "request_reallocation"
  | "contact_admin";

export type EnvironmentRouteDecision =
  | {
      allowed: true;
      mode: "headless";
      targetComputer: null;
      computer: null;
      desktopSkipped: true;
      modelSource: "hub_managed" | "personal";
      effectiveIsolationRank: number;
      directoryScope: string | null;
      reasonCode: "headless_qa";
    }
  | {
      allowed: true;
      mode: "computer";
      computer: Computer;
      targetComputer: Computer;
      targetContext: TargetComputerContext;
      desktopSkipped: false;
      modelSource: "hub_managed" | "personal";
      effectiveIsolationRank: number;
      directoryScope: string;
      browserProfileMode: BrowserProfileMode;
      endpointUrl: string;
      viewerHost: string;
    }
  | {
      allowed: false;
      pause: true;
      errorCode: ExecutionEnvironmentErrorCode;
      httpStatus: number;
      message: string;
      computerId: string | null;
      isolationTier: string | null;
      requiredIsolationRank: number;
      remediationOptions: EnvironmentRemediationOption[];
    };

export interface BotEnvironmentMutationInput {
  assignedComputerId?: string | null;
  requiredIsolationRank?: number;
  requiredIsolationTier?: string | null;
  environmentMode?: BotEnvironmentMode;
  directoryScope?: string | null;
}

export interface ExecutionEnvironmentRouterOptions {
  clientPool?: ComputerClientPool;
  hostMachineAuthorizer?: HostMachineAuthorizer;
  healthFreshnessMs?: number;
  isHubVerified?: () => boolean;
  env?: () => NodeJS.ProcessEnv;
}

const FROZEN_BOT_STATES = new Set(["frozen", "handover_pending", "transferred"]);

export const computeDirectoryScope = (
  computerId: string,
  botId: string | null | undefined,
  browserProfileMode: BrowserProfileMode,
  existingScope?: string | null
): string => {
  if (existingScope && existingScope.trim().length > 0) return existingScope.trim();
  if (browserProfileMode === "isolated" && botId) {
    return `isolated:${computerId}:${botId}`;
  }
  return `default:${computerId}`;
};

export class ExecutionEnvironmentRouter {
  private readonly getEnv: () => NodeJS.ProcessEnv;
  private readonly healthFreshnessMs: number;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly registry: ComputerRegistry,
    private readonly options: ExecutionEnvironmentRouterOptions = {}
  ) {
    this.getEnv = options.env ?? (() => process.env);
    this.healthFreshnessMs = options.healthFreshnessMs ?? registry.healthFreshnessMs;
  }

  private async auditBlockedRoute(
    bot: BotExecutionSnapshot | null,
    computer: Computer | null,
    errorCode: ExecutionEnvironmentErrorCode,
    effectiveIsolationRank: number,
    actorUserId?: string | null,
    extra: Record<string, unknown> = {}
  ): Promise<void> {
    const space = getServerSpaceConfig(this.getEnv());
    await this.prisma
      .$transaction((tx) =>
        appendSegmentedAuditEvent(
          tx,
          "env.route_blocked",
          computer?.id ?? bot?.id ?? null,
          sanitizeExecutionAuditPayload({
            botId: bot?.id ?? null,
            computerId: computer?.id ?? null,
            hubAllocationId: computer?.hubAllocationId ?? null,
            isolationTier: computer?.isolationTier ?? bot?.requiredIsolationTier ?? null,
            isolationRank: computer?.isolationRank ?? null,
            requiredIsolationRank: effectiveIsolationRank,
            lifecycleState: computer?.lifecycleState ?? null,
            controlTokenEpoch: computer?.controlTokenEpoch ?? null,
            reasonCode: errorCode,
            ...extra,
          }),
          {
            actorUserId: actorUserId ?? bot?.ownerUserId ?? space.enterpriseOwnerUserId,
            ownershipEpoch: bot?.ownershipEpoch ?? null,
          }
        )
      )
      .catch(() => undefined);
  }

  private async failClosed(
    bot: BotExecutionSnapshot | null,
    computer: Computer | null,
    errorCode: ExecutionEnvironmentErrorCode,
    httpStatus: number,
    message: string,
    effectiveIsolationRank: number,
    remediationOptions: EnvironmentRemediationOption[],
    actorUserId?: string | null,
    extra: Record<string, unknown> = {}
  ): Promise<Extract<EnvironmentRouteDecision, { allowed: false }>> {
    await this.auditBlockedRoute(
      bot,
      computer,
      errorCode,
      effectiveIsolationRank,
      actorUserId,
      extra
    );
    return {
      allowed: false,
      pause: true,
      errorCode,
      httpStatus,
      message,
      computerId: computer?.id ?? null,
      isolationTier: computer?.isolationTier ?? bot?.requiredIsolationTier ?? null,
      requiredIsolationRank: effectiveIsolationRank,
      remediationOptions,
    };
  }

  /**
   * Resolves the execution environment strictly following Design §3.3 four-step order:
   * - Step A: Identity & lifecycle freeze check
   * - Step B: Pure Q&A headless bypass (never touches `/v1/screens/*`; Hub 003 model still enforced)
   * - Step C: Hard binding & isolation tier enforcement — NEVER downgrades on failure
   * - Step D: Scoped HostMachine authorization check when requested
   */
  async resolve(context: ResolveEnvironmentContext): Promise<EnvironmentRouteDecision> {
    const space = getServerSpaceConfig(this.getEnv());
    const now = context.now ?? new Date();

    const bot: BotExecutionSnapshot | null =
      context.bot ??
      (context.botId
        ? await this.prisma.bot.findUnique({
            where: { id: context.botId },
            select: {
              id: true,
              spaceType: true,
              enterpriseId: true,
              ownerUserId: true,
              ownershipEpoch: true,
              enterpriseLifecycleStatus: true,
              assignedComputerId: true,
              requiredIsolationTier: true,
              requiredIsolationRank: true,
              environmentMode: true,
              directoryScope: true,
              defaultDirectory: true,
            },
          })
        : null);

    const isEnterpriseContext = space.spaceKind === "enterprise" || bot?.spaceType === "enterprise";
    const effectiveIsolationRank = Math.max(
      bot?.requiredIsolationRank ?? 0,
      context.taskRequiredIsolationRank ?? 0
    );

    // Personal mode: support multi-computer assignment while preserving zero-config default compatibility.
    if (!isEnterpriseContext) {
      if (
        context.desktopRequired === false &&
        (bot?.environmentMode === "headless_only" || context.requiresTools !== true)
      ) {
        return {
          allowed: true,
          mode: "headless",
          targetComputer: null,
          computer: null,
          desktopSkipped: true,
          modelSource: "personal",
          effectiveIsolationRank: 0,
          directoryScope: bot?.directoryScope ?? null,
          reasonCode: "headless_qa",
        };
      }
      const boundId = context.requestedComputerId ?? bot?.assignedComputerId ?? null;
      let target: Computer | null = null;
      if (boundId) {
        target = await this.registry.getComputer(boundId);
        if (!target) {
          return this.failClosed(
            bot,
            null,
            "assigned_computer_unavailable",
            503,
            `Bound cloud computer (${boundId}) was not found or has been removed`,
            0,
            ["wait_for_recovery", "request_reallocation"],
            context.actorUserId,
            { requestedComputerId: boundId }
          );
        }
        const isOffline =
          target.lifecycleState !== "ready" ||
          target.status === "degraded" ||
          target.status === "unavailable";
        if (isOffline) {
          return this.failClosed(
            bot,
            target,
            "assigned_computer_unavailable",
            503,
            `Bound cloud computer "${target.name}" is offline (${target.status}); refusing silent fallback to another computer`,
            0,
            ["wait_for_recovery", "request_reallocation"],
            context.actorUserId,
            { computerName: target.name, computerStatus: target.status }
          );
        }
      } else {
        target = await this.registry.ensurePersonalDefaultComputer();
      }
      const browserProfileMode: BrowserProfileMode = target.browserProfileMode ?? "shared";
      const directoryScope = computeDirectoryScope(
        target.id,
        bot?.id,
        browserProfileMode,
        bot?.directoryScope
      );
      return {
        allowed: true,
        mode: "computer",
        computer: target,
        targetComputer: target,
        targetContext: {
          computerId: target.id,
          role: target.role,
          isolationTier: target.isolationTier,
          isolationRank: target.isolationRank,
          browserProfileMode,
          controlTokenEpoch: target.controlTokenEpoch,
          directoryScope,
        },
        desktopSkipped: false,
        modelSource: "personal",
        effectiveIsolationRank: 0,
        directoryScope,
        browserProfileMode,
        endpointUrl: this.registry.resolveEndpointUrl(target),
        viewerHost: this.registry.resolveViewerHost(target),
      };
    }

    // -------------------------------------------------------------------------
    // Step A: Identity & Lifecycle Freeze Check (Fail-Closed)
    // -------------------------------------------------------------------------
    if (context.employeeSuspended) {
      return this.failClosed(
        bot,
        null,
        "env_frozen_by_lifecycle",
        403,
        "Employee access is suspended or offboarded; execution environments are frozen",
        effectiveIsolationRank,
        ["contact_admin"],
        context.actorUserId
      );
    }

    if (bot) {
      if (FROZEN_BOT_STATES.has(bot.enterpriseLifecycleStatus)) {
        return this.failClosed(
          bot,
          null,
          "env_frozen_by_lifecycle",
          403,
          `Enterprise bot is ${bot.enterpriseLifecycleStatus} and cannot execute tasks`,
          effectiveIsolationRank,
          ["contact_admin"],
          context.actorUserId
        );
      }
      if (
        space.enterpriseId &&
        bot.enterpriseId &&
        bot.enterpriseId !== space.enterpriseId
      ) {
        return this.failClosed(
          bot,
          null,
          "env_frozen_by_lifecycle",
          403,
          "Bot enterprise identity does not match current enterprise instance",
          effectiveIsolationRank,
          ["contact_admin"],
          context.actorUserId
        );
      }
      if (
        space.enterpriseOwnerUserId &&
        bot.ownerUserId &&
        bot.ownerUserId !== space.enterpriseOwnerUserId
      ) {
        return this.failClosed(
          bot,
          null,
          "env_frozen_by_lifecycle",
          403,
          "Bot owner does not match current employee instance",
          effectiveIsolationRank,
          ["contact_admin"],
          context.actorUserId
        );
      }
    }

    // Check if employee's entire environment fleet is frozen (e.g. temporary suspension).
    const allEnterpriseComputers = await this.prisma.computer.findMany({
      where: { hubAllocationId: { not: null } },
      select: { id: true, lifecycleState: true },
    });
    if (
      allEnterpriseComputers.length > 0 &&
      allEnterpriseComputers.every((c) => c.lifecycleState === "frozen")
    ) {
      return this.failClosed(
        bot,
        null,
        "env_frozen_by_lifecycle",
        403,
        "All enterprise execution environments for this employee are frozen",
        effectiveIsolationRank,
        ["contact_admin"],
        context.actorUserId
      );
    }

    // -------------------------------------------------------------------------
    // Step B: Pure Q&A Headless Bypass (never allocates/touches graphical screen)
    // -------------------------------------------------------------------------
    const isDedicatedOrHighIsolation =
      effectiveIsolationRank > 0 ||
      bot?.environmentMode === "dedicated_isolated" ||
      Boolean(bot?.assignedComputerId) ||
      Boolean(context.requestedComputerId);

    const wantsHeadlessByMode =
      bot?.environmentMode === "headless_only" && context.desktopRequired !== true;
    const wantsHeadlessPureQa =
      context.desktopRequired === false &&
      context.requiresTools !== true &&
      !isDedicatedOrHighIsolation;

    if (wantsHeadlessByMode || wantsHeadlessPureQa) {
      if (context.hubReachable === false) {
        return this.failClosed(
          bot,
          null,
          "env_isolation_policy_unverified",
          503,
          "Hub is unreachable; cannot verify enterprise policy for execution",
          effectiveIsolationRank,
          ["wait_for_recovery"],
          context.actorUserId
        );
      }
      // Step D still applies if a host machine capability was explicitly requested.
      if (context.hostMachineRequest) {
        if (!this.options.hostMachineAuthorizer) {
          return this.failClosed(
            bot,
            null,
            "env_host_machine_unauthorized",
            403,
            "Host machine authorization guard is not configured",
            effectiveIsolationRank,
            ["contact_admin"],
            context.actorUserId
          );
        }
        try {
          await this.options.hostMachineAuthorizer.assertAuthorized(context.hostMachineRequest);
        } catch (error) {
          return this.failClosed(
            bot,
            null,
            "env_host_machine_unauthorized",
            403,
            error instanceof Error ? error.message : "Host machine request unauthorized",
            effectiveIsolationRank,
            ["contact_admin"],
            context.actorUserId
          );
        }
      }
      return {
        allowed: true,
        mode: "headless",
        targetComputer: null,
        computer: null,
        desktopSkipped: true,
        modelSource: "hub_managed",
        effectiveIsolationRank,
        directoryScope: bot?.directoryScope ?? null,
        reasonCode: "headless_qa",
      };
    }

    // -------------------------------------------------------------------------
    // Step C: Hard Binding & Isolation Tier Verification (NO DOWNGRADE!)
    // -------------------------------------------------------------------------
    const defaultComputer = await this.registry.getDefaultComputer();
    const requiresDedicatedOrHigher =
      bot?.environmentMode === "dedicated_isolated" ||
      Boolean(bot?.assignedComputerId) ||
      effectiveIsolationRank > (defaultComputer?.isolationRank ?? 0);

    // Hub unreachability -> Fail-Closed for sensitive / policy-verified tasks.
    const hubUnverified =
      context.hubReachable === false ||
      (this.options.isHubVerified ? !this.options.isHubVerified() : false) ||
      !space.hubUrl ||
      !space.enterpriseId;

    if (hubUnverified && (requiresDedicatedOrHigher || context.hubReachable === false)) {
      return this.failClosed(
        bot,
        null,
        "env_isolation_policy_unverified",
        503,
        "Cannot confirm enterprise environment authorization or isolation policy while Hub is unreachable",
        effectiveIsolationRank,
        ["wait_for_recovery"],
        context.actorUserId,
        { hubReachable: false }
      );
    }

    let target: Computer | null = null;

    if (context.requestedComputerId) {
      const requested = await this.registry.getComputer(context.requestedComputerId);
      if (!requested) {
        return this.failClosed(
          bot,
          null,
          "env_dedicated_unavailable",
          503,
          `Requested computer ${context.requestedComputerId} does not exist`,
          effectiveIsolationRank,
          ["wait_for_recovery", "request_reallocation"],
          context.actorUserId
        );
      }
      // A dedicated bot cannot silently bypass its assigned computer to a lower-rank or default computer.
      if (
        bot?.assignedComputerId &&
        bot.assignedComputerId !== requested.id &&
        (requested.role !== "ephemeral" || requested.isolationRank < effectiveIsolationRank)
      ) {
        return this.failClosed(
          bot,
          requested,
          "env_isolation_policy_unverified",
          403,
          "Cannot override dedicated bot computer binding with an unauthorized or lower-isolation computer",
          effectiveIsolationRank,
          ["request_reallocation"],
          context.actorUserId
        );
      }
      target = requested;
    } else if (bot?.assignedComputerId) {
      target = await this.registry.getComputer(bot.assignedComputerId);
      if (!target) {
        return this.failClosed(
          bot,
          null,
          "env_dedicated_unavailable",
          503,
          "Assigned dedicated computer is missing; refusing fallback to default computer",
          effectiveIsolationRank,
          ["wait_for_recovery", "request_reallocation"],
          context.actorUserId
        );
      }
    } else if (bot?.environmentMode === "ephemeral_per_task") {
      target = await this.prisma.computer.findFirst({
        where: {
          role: "ephemeral",
          lifecycleState: "ready",
          status: "ready",
          isolationRank: { gte: effectiveIsolationRank },
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        },
        orderBy: [{ isolationRank: "asc" }, { createdAt: "desc" }],
      });
      if (!target) {
        return this.failClosed(
          bot,
          null,
          "env_dedicated_unavailable",
          503,
          "No ready ephemeral computer meets required isolation rank; refusing fallback to default computer",
          effectiveIsolationRank,
          ["wait_for_recovery", "request_reallocation"],
          context.actorUserId
        );
      }
    } else if (requiresDedicatedOrHigher) {
      target = await this.prisma.computer.findFirst({
        where: {
          role: { in: ["dedicated", "ephemeral"] },
          lifecycleState: "ready",
          status: "ready",
          isolationRank: { gte: effectiveIsolationRank },
          OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        },
        orderBy: [{ role: "asc" }, { isolationRank: "asc" }],
      });
      if (!target) {
        return this.failClosed(
          bot,
          null,
          "env_dedicated_unavailable",
          503,
          "No ready dedicated computer meets required isolation rank; refusing downgrade to default computer",
          effectiveIsolationRank,
          ["wait_for_recovery", "request_reallocation"],
          context.actorUserId
        );
      }
    } else {
      target = defaultComputer;
      if (!target) {
        return this.failClosed(
          bot,
          null,
          "env_dedicated_unavailable",
          503,
          "No default enterprise computer is allocated for this employee",
          effectiveIsolationRank,
          ["wait_for_recovery", "request_reallocation"],
          context.actorUserId
        );
      }
    }

    // Verify isolation rank strictly (no downgrade).
    if (target.isolationRank < effectiveIsolationRank) {
      return this.failClosed(
        bot,
        target,
        "env_isolation_policy_unverified",
        403,
        `Target computer isolation rank (${target.isolationRank}) is lower than required (${effectiveIsolationRank}); downgrade is forbidden`,
        effectiveIsolationRank,
        ["request_reallocation"],
        context.actorUserId
      );
    }

    if (
      bot?.environmentMode === "dedicated_isolated" &&
      target.role === "default" &&
      target.isolationRank < Math.max(1, effectiveIsolationRank)
    ) {
      return this.failClosed(
        bot,
        target,
        "env_isolation_policy_unverified",
        403,
        "Dedicated isolated bot cannot execute on the default shared computer",
        effectiveIsolationRank,
        ["request_reallocation"],
        context.actorUserId
      );
    }

    // Verify lifecycle state.
    if (target.lifecycleState === "frozen") {
      return this.failClosed(
        bot,
        target,
        "env_frozen_by_lifecycle",
        403,
        `Target computer ${target.id} is frozen`,
        effectiveIsolationRank,
        ["contact_admin"],
        context.actorUserId
      );
    }
    if (target.lifecycleState !== "ready" || target.status !== "ready") {
      return this.failClosed(
        bot,
        target,
        "env_dedicated_unavailable",
        503,
        `Target computer ${target.id} is ${target.lifecycleState} (status: ${target.status}); task paused safely without downgrade`,
        effectiveIsolationRank,
        ["wait_for_recovery", "request_reallocation"],
        context.actorUserId
      );
    }

    // Verify expiration (especially for ephemeral computers).
    if (target.expiresAt && target.expiresAt.getTime() <= now.getTime()) {
      return this.failClosed(
        bot,
        target,
        "env_dedicated_unavailable",
        503,
        `Target computer ${target.id} has expired at ${target.expiresAt.toISOString()}`,
        effectiveIsolationRank,
        ["request_reallocation"],
        context.actorUserId
      );
    }

    // Verify health probe freshness.
    if (
      !target.lastSeenAt ||
      now.getTime() - target.lastSeenAt.getTime() > this.healthFreshnessMs
    ) {
      return this.failClosed(
        bot,
        target,
        "env_dedicated_unavailable",
        503,
        `Target computer ${target.id} health probe is stale or missing`,
        effectiveIsolationRank,
        ["wait_for_recovery", "request_reallocation"],
        context.actorUserId
      );
    }

    // Verify network policy revision alignment.
    const policyRow = await this.prisma.computerNetworkPolicy.findUnique({
      where: { computerId: target.id },
      select: { revision: true, mode: true },
    });
    const caps = metadataRecord(target.capabilities);
    const expectedFromCaps =
      typeof caps.expectedPolicyRevision === "number" ? caps.expectedPolicyRevision : 0;
    const expectedRevision = Math.max(
      target.policyRevision,
      policyRow?.revision ?? 0,
      expectedFromCaps
    );

    if (policyRow && target.policyRevision < policyRow.revision) {
      return this.failClosed(
        bot,
        target,
        "env_isolation_policy_unverified",
        503,
        `Target computer ${target.id} policyRevision (${target.policyRevision}) lags behind expected policy revision (${policyRow.revision})`,
        effectiveIsolationRank,
        ["wait_for_recovery", "request_reallocation"],
        context.actorUserId,
        { appliedPolicyRevision: target.policyRevision, expectedPolicyRevision: policyRow.revision }
      );
    }

    const cachedAppliedRevision =
      typeof caps.appliedPolicyRevision === "number" ? caps.appliedPolicyRevision : null;
    const cachedPolicyState = typeof caps.policyState === "string" ? caps.policyState : null;
    if (
      (cachedAppliedRevision !== null && cachedAppliedRevision < expectedRevision) ||
      (cachedPolicyState !== null &&
        cachedPolicyState !== "applied" &&
        cachedPolicyState !== "unknown")
    ) {
      return this.failClosed(
        bot,
        target,
        "env_isolation_policy_unverified",
        503,
        `Target computer ${target.id} network policy is unverified or drifted (applied: ${String(
          cachedAppliedRevision
        )}, expected: ${expectedRevision}, state: ${String(cachedPolicyState)})`,
        effectiveIsolationRank,
        ["wait_for_recovery", "request_reallocation"],
        context.actorUserId,
        {
          appliedPolicyRevision: cachedAppliedRevision,
          expectedPolicyRevision: expectedRevision,
          policyState: cachedPolicyState,
        }
      );
    }

    if (context.livePolicyCheck && this.options.clientPool) {
      const liveStatus = await this.options.clientPool.getNetworkPolicyStatus(target.id);
      if (
        !liveStatus ||
        liveStatus.state !== "applied" ||
        liveStatus.appliedRevision === null ||
        liveStatus.appliedRevision < expectedRevision
      ) {
        return this.failClosed(
          bot,
          target,
          "env_isolation_policy_unverified",
          503,
          `Live network policy check failed for computer ${target.id}`,
          effectiveIsolationRank,
          ["wait_for_recovery", "request_reallocation"],
          context.actorUserId,
          {
            appliedPolicyRevision: liveStatus?.appliedRevision ?? null,
            expectedPolicyRevision: expectedRevision,
            policyState: liveStatus?.state ?? "unreachable",
          }
        );
      }
    }

    // -------------------------------------------------------------------------
    // Step D: Scoped HostMachine Authorization Check (if requested)
    // -------------------------------------------------------------------------
    if (context.hostMachineRequest) {
      if (!this.options.hostMachineAuthorizer) {
        return this.failClosed(
          bot,
          target,
          "env_host_machine_unauthorized",
          403,
          "Host machine authorization guard is not configured",
          effectiveIsolationRank,
          ["contact_admin"],
          context.actorUserId
        );
      }
      try {
        await this.options.hostMachineAuthorizer.assertAuthorized(context.hostMachineRequest);
      } catch (error) {
        return this.failClosed(
          bot,
          target,
          "env_host_machine_unauthorized",
          403,
          error instanceof Error ? error.message : "Host machine request unauthorized",
          effectiveIsolationRank,
          ["contact_admin"],
          context.actorUserId
        );
      }
    }

    const browserProfileMode: BrowserProfileMode =
      target.role === "dedicated" ||
      target.isolationRank > 0 ||
      bot?.environmentMode === "dedicated_isolated"
        ? "isolated"
        : target.browserProfileMode;

    const directoryScope = computeDirectoryScope(
      target.id,
      bot?.id,
      browserProfileMode,
      bot?.directoryScope
    );

    const targetContext: TargetComputerContext = {
      computerId: target.id,
      role: target.role,
      isolationTier: target.isolationTier,
      isolationRank: target.isolationRank,
      browserProfileMode,
      controlTokenEpoch: target.controlTokenEpoch,
      directoryScope,
    };

    return {
      allowed: true,
      mode: "computer",
      computer: target,
      targetComputer: target,
      targetContext,
      desktopSkipped: false,
      modelSource: "hub_managed",
      effectiveIsolationRank,
      directoryScope,
      browserProfileMode,
      endpointUrl: this.registry.resolveEndpointUrl(target),
      viewerHost: this.registry.resolveViewerHost(target),
    };
  }

  /**
   * Guards `PATCH /api/bots/:id` and direct BotService updates against unauthorized
   * rebinding of sensitive/dedicated bots to lower-isolation or default computers.
   */
  async validateBotEnvironmentMutation(
    botId: string,
    mutation: BotEnvironmentMutationInput,
    actorUserId?: string | null
  ): Promise<void> {
    const hasMutation =
      mutation.assignedComputerId !== undefined ||
      mutation.requiredIsolationRank !== undefined ||
      mutation.requiredIsolationTier !== undefined ||
      mutation.environmentMode !== undefined ||
      mutation.directoryScope !== undefined;
    if (!hasMutation) return;

    const bot = await this.prisma.bot.findUnique({
      where: { id: botId },
      select: {
        id: true,
        spaceType: true,
        ownerUserId: true,
        ownershipEpoch: true,
        enterpriseLifecycleStatus: true,
        assignedComputerId: true,
        requiredIsolationRank: true,
        requiredIsolationTier: true,
        environmentMode: true,
      },
    });
    if (!bot) throw new ApiError(404, "bot_not_found", "Bot not found");

    const space = getServerSpaceConfig(this.getEnv());
    if (space.spaceKind !== "enterprise" && bot.spaceType !== "enterprise") {
      if (mutation.assignedComputerId !== undefined && mutation.assignedComputerId !== null) {
        const target = await this.prisma.computer.findUnique({
          where: { id: mutation.assignedComputerId },
        });
        if (!target || ["revoked", "reclaimed"].includes(target.lifecycleState)) {
          throw new ApiError(
            422,
            "assigned_computer_unavailable",
            `Target cloud computer ${mutation.assignedComputerId} does not exist`
          );
        }
      }
      return;
    }

    const reject = async (
      status: 403 | 422,
      code: ExecutionEnvironmentErrorCode,
      message: string,
      details: Record<string, unknown> = {}
    ): Promise<never> => {
      await this.prisma
        .$transaction((tx) =>
          appendSegmentedAuditEvent(
            tx,
            "env.bot_rebind_rejected",
            bot.id,
            sanitizeExecutionAuditPayload({
              botId: bot.id,
              currentAssignedComputerId: bot.assignedComputerId,
              currentRequiredIsolationRank: bot.requiredIsolationRank,
              currentEnvironmentMode: bot.environmentMode,
              attemptedAssignedComputerId: mutation.assignedComputerId ?? null,
              attemptedRequiredIsolationRank: mutation.requiredIsolationRank ?? null,
              attemptedEnvironmentMode: mutation.environmentMode ?? null,
              reasonCode: code,
              ...details,
            }),
            {
              actorUserId: actorUserId ?? bot.ownerUserId ?? space.enterpriseOwnerUserId,
              ownershipEpoch: bot.ownershipEpoch,
            }
          )
        )
        .catch(() => undefined);
      throw new ApiError(status, code, message, details);
    };

    if (FROZEN_BOT_STATES.has(bot.enterpriseLifecycleStatus)) {
      await reject(
        403,
        "env_frozen_by_lifecycle",
        `Cannot modify execution environment of ${bot.enterpriseLifecycleStatus} bot`
      );
    }

    if (
      mutation.requiredIsolationRank !== undefined &&
      mutation.requiredIsolationRank < bot.requiredIsolationRank
    ) {
      await reject(
        403,
        "env_isolation_policy_unverified",
        `Cannot downgrade bot requiredIsolationRank from ${bot.requiredIsolationRank} to ${mutation.requiredIsolationRank}`
      );
    }

    if (
      bot.environmentMode === "dedicated_isolated" &&
      mutation.environmentMode !== undefined &&
      mutation.environmentMode !== "dedicated_isolated"
    ) {
      await reject(
        403,
        "env_isolation_policy_unverified",
        `Cannot downgrade dedicated_isolated bot to ${mutation.environmentMode}`
      );
    }

    const effectiveRank = Math.max(
      bot.requiredIsolationRank,
      mutation.requiredIsolationRank ?? 0
    );

    if (mutation.assignedComputerId === null) {
      if (bot.environmentMode === "dedicated_isolated" || effectiveRank > 0) {
        await reject(
          403,
          "env_isolation_policy_unverified",
          "Cannot unbind a sensitive or dedicated bot from its isolated computer"
        );
      }
      return;
    }

    if (mutation.assignedComputerId !== undefined) {
      const target = await this.prisma.computer.findUnique({
        where: { id: mutation.assignedComputerId },
      });
      if (!target) {
        await reject(
          422,
          "env_dedicated_unavailable",
          `Target computer ${mutation.assignedComputerId} does not exist`
        );
      }
      if (target!.isolationRank < effectiveRank) {
        await reject(
          403,
          "env_isolation_policy_unverified",
          `Cannot rebind bot requiring isolation rank ${effectiveRank} to computer with rank ${target!.isolationRank}`,
          { targetComputerId: target!.id, targetIsolationRank: target!.isolationRank }
        );
      }
      if (
        (bot.environmentMode === "dedicated_isolated" ||
          mutation.environmentMode === "dedicated_isolated") &&
        target!.role === "default" &&
        target!.isolationRank < Math.max(1, effectiveRank)
      ) {
        await reject(
          403,
          "env_isolation_policy_unverified",
          "Cannot rebind a dedicated isolated bot to the default shared computer",
          { targetComputerId: target!.id, targetRole: target!.role }
        );
      }
      if (["revoked", "reclaimed", "frozen"].includes(target!.lifecycleState)) {
        await reject(
          422,
          "env_dedicated_unavailable",
          `Cannot bind bot to computer in ${target!.lifecycleState} state`,
          { targetComputerId: target!.id, lifecycleState: target!.lifecycleState }
        );
      }
    }
  }
}
