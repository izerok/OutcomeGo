import {
  ApiError,
  ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR,
  MODEL_CAPABILITY_SLOTS,
  type ModelCapabilitySlot,
  type PauseVerificationDecision,
  type PersonalEnterpriseTokenUsageView,
  type PersonalTokenUsageDetailsView,
  type PersonalUsagePeriod,
  type WorkspaceModelPolicyView,
} from "@outcomego/contracts";
import type { PrismaClient } from "@outcomego/db";
import { getServerSpaceConfig } from "../../space-mode";
import { appendEvent, toJson } from "../service-utils";
import {
  createHubModelClientIfEnterprise,
  HubModelClient,
  type HubAuthorizeInvocationResult,
  type HubModelClientOptions,
} from "./hub-model-client";
import {
  UsageMeterService,
  type PersonalLocalTokenUsageView,
} from "./usage-meter-service";

export * from "./workspace-model-guard";
export * from "./hub-model-client";
export * from "./usage-meter-service";

export type VerificationDecisionInput =
  | PauseVerificationDecision
  | "mark_verified_and_continue"
  | "confirm_no_effect_and_retry";

export const normalizeVerificationDecision = (
  raw: unknown
): PauseVerificationDecision | null => {
  if (raw === "verified_continue" || raw === "mark_verified_and_continue") {
    return "verified_continue";
  }
  if (raw === "no_effect_retry" || raw === "confirm_no_effect_and_retry") {
    return "no_effect_retry";
  }
  if (raw === "terminate") return "terminate";
  return null;
};

export interface VerificationDecisionResult {
  ok: true;
  runId: string;
  decision: PauseVerificationDecision;
  runStatus: string;
  externalSideEffectState: "none" | "pending_verify" | "confirmed";
  updatedSideEffects: number;
}

export interface WorkspaceModelGovernanceOptions {
  env?: () => NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  hubClient?: HubModelClient | null;
}

/**
 * Coordinates enterprise model policy, Hub 003 invocation authorization, idempotent usage metering,
 * and sole-owner `paused_needs_verification` decisions while remaining zero-overhead in personal mode.
 */
export class WorkspaceModelGovernanceService {
  private readonly getEnv: () => NodeJS.ProcessEnv;
  private readonly fetchImpl?: typeof fetch;
  private readonly injectedHubClient?: HubModelClient | null;
  private cachedEnterprisePolicy: { expiresAt: number; policy: WorkspaceModelPolicyView } | null = null;
  readonly usageMeter: UsageMeterService;

  constructor(
    private readonly prisma: PrismaClient,
    options: WorkspaceModelGovernanceOptions = {}
  ) {
    this.getEnv = options.env ?? (() => process.env);
    this.fetchImpl = options.fetchImpl;
    this.injectedHubClient = options.hubClient;
    this.usageMeter = new UsageMeterService(prisma, () => this.hubClient());
  }

  spaceConfig() {
    return getServerSpaceConfig(this.getEnv());
  }

  isEnterprise(): boolean {
    return this.spaceConfig().spaceKind === "enterprise";
  }

  /** Returns a `HubModelClient` only in enterprise mode when Hub URL is configured; never in personal mode. */
  hubClient(): HubModelClient | null {
    if (!this.isEnterprise()) return null;
    if (this.injectedHubClient !== undefined) return this.injectedHubClient;
    const config = this.spaceConfig();
    if (!config.hubUrl) return null;
    const clientOptions: HubModelClientOptions = {
      env: this.getEnv,
      ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
    };
    return createHubModelClientIfEnterprise(clientOptions);
  }

  /** Returns `WorkspaceModelPolicyView` for personal or enterprise space (Fail-Closed on Hub outage). */
  async getWorkspaceModelPolicy(options?: {
    ownerUserId?: string | null;
    bearerToken?: string | null;
    bypassCache?: boolean;
  }): Promise<WorkspaceModelPolicyView> {
    const config = this.spaceConfig();
    if (config.spaceKind === "personal") {
      return {
        spaceMode: "personal",
        spaceId: "personal",
        allowModelConfiguration: true,
        hideModelSettings: false,
        modelSourceMode: "personal",
        enabledCapabilities: [...MODEL_CAPABILITY_SLOTS],
        acpEnabled: true,
        policyConfirmed: true,
        updatedAt: null,
      };
    }

    const spaceId = config.enterpriseId ?? "enterprise_unconfigured";
    const client = this.hubClient();
    if (!client) {
      return {
        spaceMode: "enterprise",
        spaceId,
        allowModelConfiguration: false,
        hideModelSettings: true,
        modelSourceMode: "hub_managed",
        enabledCapabilities: [],
        acpEnabled: false,
        policyConfirmed: false,
        updatedAt: null,
      };
    }

    if (
      !options?.bypassCache &&
      this.cachedEnterprisePolicy &&
      this.cachedEnterprisePolicy.expiresAt > Date.now() &&
      this.cachedEnterprisePolicy.policy.spaceId === spaceId
    ) {
      return this.cachedEnterprisePolicy.policy;
    }

    try {
      const policy = await client.getWorkspacePolicy({
        ownerUserId: options?.ownerUserId ?? config.enterpriseOwnerUserId,
        bearerToken: options?.bearerToken,
      });
      this.cachedEnterprisePolicy = { expiresAt: Date.now() + 15_000, policy };
      return policy;
    } catch {
      this.cachedEnterprisePolicy = null;
      return {
        spaceMode: "enterprise",
        spaceId,
        allowModelConfiguration: false,
        hideModelSettings: true,
        modelSourceMode: "hub_managed",
        enabledCapabilities: [],
        acpEnabled: false,
        policyConfirmed: false,
        updatedAt: null,
      };
    }
  }

  /** Returns cached enterprise capability check synchronously (strictly Fail-Closed when unconfirmed). */
  isCapabilityEnabledSync(capability: ModelCapabilitySlot): boolean {
    if (!this.isEnterprise()) return true;
    const config = this.spaceConfig();
    if (!config.hubUrl || !config.enterpriseId) return false;
    if (
      this.cachedEnterprisePolicy &&
      this.cachedEnterprisePolicy.expiresAt > Date.now() &&
      this.cachedEnterprisePolicy.policy.spaceId === config.enterpriseId
    ) {
      return (
        this.cachedEnterprisePolicy.policy.policyConfirmed &&
        this.cachedEnterprisePolicy.policy.enabledCapabilities.includes(capability)
      );
    }
    return false;
  }

  /** Authorizes an enterprise capability invocation with Hub 003 (strictly Fail-Closed). */
  async authorizeEnterpriseCapability(input: {
    capability: ModelCapabilitySlot;
    invocationId?: string;
    ownerUserId?: string | null;
    botId?: string | null;
    ownershipEpoch?: number;
    runId?: string | null;
    sideEffectPending?: boolean;
    bearerToken?: string | null;
    signal?: AbortSignal;
  }): Promise<HubAuthorizeInvocationResult> {
    const config = this.spaceConfig();
    if (config.spaceKind !== "enterprise") {
      throw new ApiError(500, "policy_unconfirmed", "Enterprise authorization requested outside enterprise space.");
    }
    const client = this.hubClient();
    if (!client || !config.enterpriseId) {
      throw new ApiError(
        503,
        "policy_unconfirmed",
        "Enterprise Hub is not configured; refusing to fall back to personal models."
      );
    }
    const ownerUserId = input.ownerUserId?.trim() || config.enterpriseOwnerUserId || "enterprise_owner";
    return client.authorizeInvocation(
      {
        invocationId: input.invocationId ?? crypto.randomUUID(),
        spaceMode: "enterprise",
        spaceId: config.enterpriseId,
        ownerUserId,
        botId: input.botId ?? null,
        ownershipEpoch: input.botId ? (input.ownershipEpoch ?? 1) : 0,
        runId: input.runId ?? null,
        capability: input.capability,
        runtimeEngine: "pi",
        costBearer: { enterpriseId: config.enterpriseId },
        sideEffectPending: input.sideEffectPending === true,
        retryBudget: {
          retryOwner: "hub",
          attemptNo: 1,
          maxAttempts: 1,
          allowPiInternalRetries: false,
          allowQueueReplay: false,
        },
        modelSourceMode: "hub_managed",
      },
      { bearerToken: input.bearerToken, signal: input.signal }
    );
  }

  /** Returns read-only Token usage for the current space and user. */
  async getTokenUsage(input?: {
    ownerUserId?: string | null;
    windowLabel?: string;
    bearerToken?: string | null;
  }): Promise<PersonalEnterpriseTokenUsageView | PersonalLocalTokenUsageView> {
    const config = this.spaceConfig();
    if (config.spaceKind === "enterprise") {
      const spaceId = config.enterpriseId ?? "enterprise_unconfigured";
      const ownerUserId =
        input?.ownerUserId?.trim() || config.enterpriseOwnerUserId || "enterprise_owner";
      return this.usageMeter.getEnterpriseTokenUsage({
        spaceId,
        ownerUserId,
        windowLabel: input?.windowLabel,
        bearerToken: input?.bearerToken,
      });
    }
    return this.usageMeter.getPersonalTokenUsage({
      spaceId: "personal",
      ownerUserId: input?.ownerUserId?.trim() || undefined,
      windowLabel: input?.windowLabel,
    });
  }

  /**
   * Returns personal workspace detailed token usage breakdown by period, model, bot, and task type.
   * Strictly forbidden in enterprise workspaces (`403 enterprise_model_managed_by_hub`).
   */
  async getPersonalTokenUsageDetails(input?: {
    period?: PersonalUsagePeriod;
    tzOffsetMinutes?: number;
    now?: Date;
  }): Promise<PersonalTokenUsageDetailsView> {
    if (this.isEnterprise()) {
      throw new ApiError(
        403,
        ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR,
        "Detailed model usage breakdown is only available in personal workspaces."
      );
    }
    return this.usageMeter.getPersonalTokenUsageDetails({
      spaceId: "personal",
      period: input?.period,
      tzOffsetMinutes: input?.tzOffsetMinutes,
      now: input?.now,
    });
  }

  /**
   * Resolves a `paused_needs_verification` run after verifying the caller is the sole owner of the Bot
   * and the run belongs to the Bot's current `ownershipEpoch`.
   */
  async resolveVerificationDecision(input: {
    runId: string;
    decision: unknown;
    actorUserId: string | null;
    note?: string;
  }): Promise<VerificationDecisionResult> {
    const decision = normalizeVerificationDecision(input.decision);
    if (!decision) {
      throw new ApiError(
        400,
        "invalid_verification_decision",
        "decision must be mark_verified_and_continue, confirm_no_effect_and_retry, or terminate"
      );
    }

    const config = this.spaceConfig();
    const resolvedActorId = input.actorUserId?.trim() || config.enterpriseOwnerUserId || null;

    return this.prisma.$transaction(async (tx) => {
      const run = await tx.run.findUnique({
        where: { id: input.runId },
        include: {
          bot: {
            select: {
              id: true,
              spaceType: true,
              enterpriseId: true,
              ownerUserId: true,
              ownershipEpoch: true,
              enterpriseLifecycleStatus: true,
            },
          },
          sideEffectRecords: {
            where: { status: "pending" },
          },
        },
      });
      if (!run) {
        throw new ApiError(404, "run_not_found", "Run not found");
      }

      const requiresOwnershipCheck =
        config.spaceKind === "enterprise" ||
        run.bot.spaceType === "enterprise" ||
        Boolean(run.bot.ownerUserId);

      if (requiresOwnershipCheck) {
        if (run.bot.enterpriseLifecycleStatus !== "active") {
          throw new ApiError(
            403,
            "owner_revoked",
            "This Bot is frozen, pending handover, or transferred and cannot be resumed."
          );
        }
        const expectedOwner = run.bot.ownerUserId ?? config.enterpriseOwnerUserId;
        if (expectedOwner && (!resolvedActorId || resolvedActorId !== expectedOwner)) {
          throw new ApiError(
            403,
            "bot_ownership_forbidden",
            "Only the sole owner of this Bot can submit a verification decision."
          );
        }
        if (run.ownershipEpoch !== null && run.ownershipEpoch !== run.bot.ownershipEpoch) {
          throw new ApiError(
            409,
            "ownership_epoch_mismatch",
            "This run belongs to a previous Bot ownership epoch and cannot be resumed."
          );
        }
      }

      const awaitingVerification =
        run.pauseReasonCode === "paused_needs_verification" ||
        run.externalSideEffectState === "pending_verify";
      if (!awaitingVerification) {
        throw new ApiError(
          409,
          "run_not_awaiting_verification",
          "Run is not paused awaiting external side-effect verification."
        );
      }

      const now = new Date();
      const verifiedByUserId = resolvedActorId ?? "owner";
      const sideEffectStatus =
        decision === "verified_continue"
          ? "confirmed"
          : decision === "no_effect_retry"
            ? "failed_no_effect"
            : "pending";

      const updatedSideEffects = await tx.runSideEffectRecord.updateMany({
        where: { runId: run.id, status: "pending" },
        data: {
          ...(decision === "terminate" ? {} : { status: sideEffectStatus }),
          verificationDecision: decision,
          verifiedByUserId,
          verifiedAt: now,
          resolvedAt: now,
        },
      });

      const nextExternalState =
        decision === "verified_continue"
          ? "confirmed"
          : decision === "no_effect_retry"
            ? "none"
            : run.externalSideEffectState;

      const nextRunStatus = decision === "terminate" ? "cancelled" : "queued";
      const previousSummary =
        run.pauseSummary && typeof run.pauseSummary === "object" && !Array.isArray(run.pauseSummary)
          ? (run.pauseSummary as Record<string, unknown>)
          : {};
      const nextPauseSummary = {
        ...previousSummary,
        verificationDecision: decision,
        verifiedByUserId,
        verifiedAt: now.toISOString(),
        ...(input.note?.trim() ? { note: input.note.trim().slice(0, 1000) } : {}),
      };

      await tx.run.update({
        where: { id: run.id },
        data: {
          status: nextRunStatus,
          externalSideEffectState: nextExternalState,
          pauseReasonCode: null,
          pauseSummary: toJson(nextPauseSummary),
          ...(decision === "terminate"
            ? {
                completedAt: now,
                error: toJson({
                  code: "terminated_after_verification",
                  message: "Run was terminated by its owner during external side-effect verification.",
                }),
              }
            : {
                completedAt: null,
              }),
        },
      });

      if (decision !== "terminate") {
        await tx.modelUsageRecord.updateMany({
          where: { runId: run.id, sideEffectPending: true },
          data: { sideEffectPending: false },
        });
      }

      await appendEvent(tx, "run.verification_decided", run.id, {
        runId: run.id,
        botId: run.botId,
        decision,
        runStatus: nextRunStatus,
        externalSideEffectState: nextExternalState,
        verifiedByUserId,
      });

      return {
        ok: true,
        runId: run.id,
        decision,
        runStatus: nextRunStatus,
        externalSideEffectState: nextExternalState,
        updatedSideEffects: updatedSideEffects.count,
      };
    });
  }
}
