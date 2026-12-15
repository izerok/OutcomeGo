import {
  ApiError,
  type DrainEnvironmentResult,
  type PreservationCheckResult,
} from "@outcomego/contracts";
import type { Computer, Prisma, PrismaClient } from "@outcomego/db";
import { getServerSpaceConfig } from "../../space-mode";
import { appendSegmentedAuditEvent, hashRequest, metadataRecord, toJson } from "../service-utils";
import type { ComputerClientPool } from "./computer-client-pool";
import {
  ComputerRegistry,
  sanitizeExecutionAuditPayload,
} from "./computer-registry";
import { computeDirectoryScope } from "./environment-router";
import type { HostMachineGrantService } from "./host-machine-grant-service";

export interface DrainAndSwitchInput {
  idempotencyKey: string;
  fromAllocationId?: string | null;
  fromComputerId?: string | null;
  toAllocationId?: string | null;
  toComputerId?: string | null;
  reason?: string;
  drainTimeoutSec?: number;
  actorUserId?: string | null;
}

export interface DrainAndSwitchResult extends DrainEnvironmentResult {
  idempotentReplay: boolean;
  switchedToComputerId: string | null;
  reboundBotIds: string[];
  switchBlockedReason: string | null;
}

export interface FreezeAndPreserveForReclaimInput {
  idempotencyKey: string;
  allocationId?: string | null;
  computerId?: string | null;
  ownerUserId?: string | null;
  reason?: string;
  clearClientCertificates?: boolean;
  preservedBotIds?: string[];
  actorUserId?: string | null;
}

export interface FreezeAndPreserveForReclaimResult extends PreservationCheckResult {
  idempotentReplay: boolean;
  controlTokenEpoch: number;
  lifecycleState: Computer["lifecycleState"];
  failedSteps?: string[];
}

export interface FreezeEmployeeEnvironmentsInput {
  ownerUserId?: string | null;
  reason?: string;
  actorUserId?: string | null;
}

export interface FreezeEmployeeEnvironmentsResult {
  frozenComputerIds: string[];
  revokedHostMachineIds: string[];
  pausedRoutineCount: number;
  cancelledRunIds: string[];
  pendingVerificationRunIds: string[];
}

export interface EnvironmentLifecycleCoordinatorOptions {
  hostMachineGrants?: HostMachineGrantService;
  revokeBotVnc?: (botId: string) => void;
  env?: () => NodeJS.ProcessEnv;
}

const PRESERVED_HANDOVER_STATUSES = new Set(["exported", "preserved", "completed"]);

const UNCERTAIN_SIDE_EFFECT_STATUSES = [
  "pending",
  "unknown",
  "pending_verify",
  "uncertain",
] as const;

export class EnvironmentLifecycleCoordinator {
  private readonly getEnv: () => NodeJS.ProcessEnv;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly registry: ComputerRegistry,
    private readonly clientPool: ComputerClientPool,
    private readonly options: EnvironmentLifecycleCoordinatorOptions = {}
  ) {
    this.getEnv = options.env ?? (() => process.env);
  }

  private async resolveTargetComputer(
    allocationId?: string | null,
    computerId?: string | null
  ): Promise<Computer | null> {
    if (allocationId) {
      const byAlloc = await this.prisma.computer.findUnique({
        where: { hubAllocationId: allocationId },
      });
      if (byAlloc) return byAlloc;
    }
    if (computerId) {
      return this.prisma.computer.findUnique({ where: { id: computerId } });
    }
    return null;
  }

  private async findRunIdsWithUncertainSideEffects(
    tx: Prisma.TransactionClient,
    runIds: readonly string[]
  ): Promise<Set<string>> {
    if (runIds.length === 0) return new Set();
    const [sideEffects, deliveries, invocations] = await Promise.all([
      tx.runSideEffectRecord.findMany({
        where: {
          runId: { in: [...runIds] },
          classification: "external_side_effect",
          status: { in: [...UNCERTAIN_SIDE_EFFECT_STATUSES] },
        },
        select: { runId: true },
      }),
      tx.externalOutboundDelivery.findMany({
        where: {
          runId: { in: [...runIds] },
          status: { in: ["sending", "uncertain"] },
        },
        select: { runId: true },
      }),
      tx.pluginInvocation.findMany({
        where: {
          runId: { in: [...runIds] },
          OR: [
            { status: "running" },
            {
              status: "failed",
              error: {
                in: ["external_side_effect_uncertain", "plugin_restart_unknown_outcome"],
              },
            },
          ],
        },
        select: { runId: true },
      }),
    ]);

    const uncertain = new Set<string>();
    for (const row of sideEffects) uncertain.add(row.runId);
    for (const row of deliveries) if (row.runId) uncertain.add(row.runId);
    for (const row of invocations) if (row.runId) uncertain.add(row.runId);
    return uncertain;
  }

  private async drainRunsForComputer(
    tx: Prisma.TransactionClient,
    computerId: string,
    botIds: readonly string[],
    reason: string,
    now: Date
  ): Promise<{ cancelledRunIds: string[]; pendingVerificationRunIds: string[] }> {
    const activeRuns = await tx.run.findMany({
      where: {
        status: { in: ["queued", "running"] },
        OR: [
          { targetComputerId: computerId },
          ...(botIds.length > 0 ? [{ botId: { in: [...botIds] } }] : []),
        ],
      },
      select: {
        id: true,
        botId: true,
        externalSideEffectState: true,
        outcomeWorkItemId: true,
      },
    });

    const activeRunIds = activeRuns.map((r) => r.id);
    const uncertainRunIds = await this.findRunIdsWithUncertainSideEffects(tx, activeRunIds);

    const cancelledRunIds: string[] = [];
    const pendingVerificationRunIds: string[] = [];

    for (const run of activeRuns) {
      const hasUncertainEffect =
        run.externalSideEffectState === "pending_verify" || uncertainRunIds.has(run.id);

      if (hasUncertainEffect) {
        pendingVerificationRunIds.push(run.id);
        await tx.run.update({
          where: { id: run.id },
          data: {
            status: "interrupted",
            externalSideEffectState: "pending_verify",
            pauseReasonCode: "external_side_effect_pending_verify",
            pauseSummary: toJson({
              reason,
              fromComputerId: computerId,
              requiresManualVerification: true,
              autoReplayForbidden: true,
            }),
            completedAt: now,
          },
        });
        await tx.inboxEvent.updateMany({
          where: { runId: run.id, status: { in: ["pending", "processing"] } },
          data: {
            status: "completed",
            completedAt: now,
            error: {
              code: "external_side_effect_pending_verify",
              message: "External side effect requires manual verification before any retry",
            },
          },
        });
        if (run.outcomeWorkItemId) {
          await tx.outcomeWorkItem.updateMany({
            where: { id: run.outcomeWorkItemId },
            data: {
              externalSideEffectState: "pending_verify",
              status: "paused",
              statusReason: "external_side_effect_pending_verify",
            },
          });
        }
      } else {
        cancelledRunIds.push(run.id);
        await tx.run.update({
          where: { id: run.id },
          data: {
            status: "cancelled",
            pauseReasonCode: "env_drained",
            completedAt: now,
            error: { code: "env_drained", message: `Environment drained (${reason})` },
          },
        });
        await tx.inboxEvent.updateMany({
          where: { runId: run.id, status: { in: ["pending", "processing"] } },
          data: {
            status: "completed",
            completedAt: now,
            error: { code: "env_drained", reason },
          },
        });
      }
    }

    if (activeRunIds.length > 0) {
      await tx.botRunLease.deleteMany({
        where: {
          OR: [
            { runId: { in: activeRunIds } },
            ...(botIds.length > 0 ? [{ botId: { in: [...botIds] } }] : []),
          ],
        },
      });
    }

    return { cancelledRunIds, pendingVerificationRunIds };
  }

  /**
   * Executes the Hub 004 Drain & Switch state machine:
   * 1. Deduplicate via `idempotencyKey`.
   * 2. Mark old computer `draining` (immediately rejects new tasks & screen takeovers).
   * 3. Pause runs with unknown external side effects (`pending_verify`, never auto-replayed);
   *    cancel/drain clean runs.
   * 4. Call old computer `POST /v1/runtime/drain` and disconnect VNC sessions.
   * 5. Increment old computer `controlTokenEpoch` and mark `revoked` (late callbacks rejected).
   * 6. If a ready, isolation-compatible `toAllocationId` / `toComputerId` is given, atomically
   *    switch bot bindings to the new computer; otherwise keep safely paused without downgrading.
   */
  async drainAndSwitchEnvironment(input: DrainAndSwitchInput): Promise<DrainAndSwitchResult> {
    if (!input.idempotencyKey || !input.idempotencyKey.trim()) {
      throw new ApiError(400, "invalid_request", "idempotencyKey is required");
    }
    const idempotencyKey = input.idempotencyKey.trim();
    const scope = "env:drain_switch";
    const requestHash = hashRequest({
      fromAllocationId: input.fromAllocationId ?? null,
      fromComputerId: input.fromComputerId ?? null,
      toAllocationId: input.toAllocationId ?? null,
      toComputerId: input.toComputerId ?? null,
      reason: input.reason ?? "maintenance",
    });

    const existingIdem = await this.prisma.idempotencyRecord.findUnique({
      where: { scope_key: { scope, key: idempotencyKey } },
    });
    if (existingIdem) {
      if (existingIdem.requestHash !== requestHash) {
        throw new ApiError(
          409,
          "idempotency_conflict",
          "idempotencyKey was already used for a different drain/switch request"
        );
      }
      if (existingIdem.status === "completed" && existingIdem.response) {
        return {
          ...(existingIdem.response as unknown as DrainAndSwitchResult),
          idempotentReplay: true,
        };
      }
    }

    const fromComputer = await this.resolveTargetComputer(
      input.fromAllocationId,
      input.fromComputerId
    );
    if (!fromComputer) {
      throw new ApiError(404, "computer_not_found", "Source computer for drain not found");
    }
    if (fromComputer.lifecycleState === "reclaimed") {
      throw new ApiError(
        409,
        "computer_already_reclaimed",
        `Computer ${fromComputer.id} is already reclaimed`
      );
    }

    const space = getServerSpaceConfig(this.getEnv());
    const reason = input.reason?.trim() || "maintenance_switch";
    const now = new Date();
    const drainEpoch = fromComputer.controlTokenEpoch;

    // Stage 1 & 2: Mark draining and classify/stop active runs atomically.
    const stage1 = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM "outcomego_computer" WHERE id = ${fromComputer.id}::uuid FOR UPDATE`;

      await tx.idempotencyRecord.upsert({
        where: { scope_key: { scope, key: idempotencyKey } },
        create: {
          scope,
          key: idempotencyKey,
          requestHash,
          status: "processing",
          expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1_000),
        },
        update: {},
      });

      await tx.computer.update({
        where: { id: fromComputer.id },
        data: {
          lifecycleState: "draining",
          status: "degraded",
        },
      });

      const boundBots = await tx.bot.findMany({
        where: {
          assignedComputerId: fromComputer.id,
          enterpriseLifecycleStatus: { not: "transferred" },
        },
        select: {
          id: true,
          requiredIsolationRank: true,
          environmentMode: true,
          directoryScope: true,
          spaceType: true,
        },
      });

      const botIds = boundBots.map((b) => b.id);
      const runDrain = await this.drainRunsForComputer(tx, fromComputer.id, botIds, reason, now);

      return { boundBots, botIds, ...runDrain };
    });

    // Disconnect active VNC sessions on Server immediately.
    for (const botId of stage1.botIds) {
      this.options.revokeBotVnc?.(botId);
    }

    // Stage 3: Call old computer POST /v1/runtime/drain.
    const timeoutMs = Math.max(1_000, Math.min(300_000, (input.drainTimeoutSec ?? 15) * 1_000));
    let runtimeStatus: DrainEnvironmentResult["status"] = "drained";
    let releasedScreenSessions = 0;
    let runtimeError: string | null = null;
    const cancelledRunIds = new Set(stage1.cancelledRunIds);
    const pendingVerificationRunIds = new Set(stage1.pendingVerificationRunIds);

    try {
      const runtimeDrain = await this.clientPool.drainRuntime(
        fromComputer,
        {
          controlTokenEpoch: drainEpoch,
          botIds: stage1.botIds.length > 0 ? stage1.botIds : undefined,
          mode: "drain",
          reason,
          timeoutMs,
        },
        timeoutMs
      );
      releasedScreenSessions = runtimeDrain.releasedScreenSessions;
      for (const id of runtimeDrain.cancelledRunIds) {
        if (!pendingVerificationRunIds.has(id)) cancelledRunIds.add(id);
      }
      for (const id of runtimeDrain.pendingVerificationRunIds) {
        pendingVerificationRunIds.add(id);
        cancelledRunIds.delete(id);
      }
      if (runtimeDrain.status !== "drained") {
        runtimeStatus = runtimeDrain.status === "timed_out_paused" ? "timed_out_paused" : "timed_out_paused";
        runtimeError = runtimeDrain.error ?? "drain_incomplete";
      }
    } catch (error) {
      runtimeStatus = "timed_out_paused";
      runtimeError = error instanceof Error ? error.message : String(error);
    }

    // Stage 4 & 5: Increment controlTokenEpoch -> revoked; atomically switch to target if valid.
    const drainedAt = new Date();
    const finalResult = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM "outcomego_computer" WHERE id = ${fromComputer.id}::uuid FOR UPDATE`;
      const currentFrom = await tx.computer.findUniqueOrThrow({ where: { id: fromComputer.id } });
      const nextEpoch = currentFrom.controlTokenEpoch + 1;

      await tx.computer.update({
        where: { id: fromComputer.id },
        data: {
          controlTokenEpoch: nextEpoch,
          lifecycleState: "revoked",
          status: "unavailable",
        },
      });

      let switchedToComputerId: string | null = null;
      let switchBlockedReason: string | null = null;
      const reboundBotIds: string[] = [];

      if (input.toAllocationId || input.toComputerId) {
        const toComputer = input.toAllocationId
          ? await tx.computer.findUnique({ where: { hubAllocationId: input.toAllocationId } })
          : input.toComputerId
            ? await tx.computer.findUnique({ where: { id: input.toComputerId } })
            : null;

        if (!toComputer) {
          switchBlockedReason = "env_dedicated_unavailable";
        } else if (
          toComputer.lifecycleState !== "ready" ||
          toComputer.status !== "ready" ||
          (toComputer.expiresAt && toComputer.expiresAt.getTime() <= drainedAt.getTime())
        ) {
          switchBlockedReason = "env_dedicated_unavailable";
        } else {
          // Verify policy alignment on target computer.
          const targetPolicyRow = await tx.computerNetworkPolicy.findUnique({
            where: { computerId: toComputer.id },
            select: { revision: true },
          });
          const targetCaps = metadataRecord(toComputer.capabilities);
          const appliedRev =
            typeof targetCaps.appliedPolicyRevision === "number"
              ? targetCaps.appliedPolicyRevision
              : null;
          const expectedRev = Math.max(
            toComputer.policyRevision,
            targetPolicyRow?.revision ?? 0,
            typeof targetCaps.expectedPolicyRevision === "number"
              ? targetCaps.expectedPolicyRevision
              : 0
          );

          const maxRequiredRank = stage1.boundBots.reduce(
            (max, bot) => Math.max(max, bot.requiredIsolationRank),
            0
          );
          const hasDedicatedBot = stage1.boundBots.some(
            (bot) => bot.environmentMode === "dedicated_isolated"
          );

          if (toComputer.isolationRank < maxRequiredRank) {
            switchBlockedReason = "env_isolation_policy_unverified";
          } else if (
            hasDedicatedBot &&
            toComputer.role === "default" &&
            toComputer.isolationRank < Math.max(1, maxRequiredRank)
          ) {
            switchBlockedReason = "env_isolation_policy_unverified";
          } else if (
            (targetPolicyRow && toComputer.policyRevision < targetPolicyRow.revision) ||
            (appliedRev !== null && appliedRev < expectedRev)
          ) {
            switchBlockedReason = "env_isolation_policy_unverified";
          } else {
            // Atomically switch bot and routine bindings to the verified new computer.
            for (const bot of stage1.boundBots) {
              const nextProfileMode =
                toComputer.role === "dedicated" ||
                toComputer.isolationRank > 0 ||
                bot.environmentMode === "dedicated_isolated"
                  ? "isolated"
                  : toComputer.browserProfileMode;
              const nextScope = computeDirectoryScope(
                toComputer.id,
                bot.id,
                nextProfileMode,
                null
              );
              await tx.bot.update({
                where: { id: bot.id },
                data: {
                  assignedComputerId: toComputer.id,
                  directoryScope: nextScope,
                },
              });
              reboundBotIds.push(bot.id);
            }
            await tx.routine.updateMany({
              where: { targetComputerId: fromComputer.id, deletedAt: null },
              data: { targetComputerId: toComputer.id },
            });
            switchedToComputerId = toComputer.id;
          }
        }
      }

      const result: DrainAndSwitchResult = {
        computerId: fromComputer.id,
        hubAllocationId: fromComputer.hubAllocationId,
        status: runtimeStatus,
        controlTokenEpoch: nextEpoch,
        cancelledRunIds: [...cancelledRunIds],
        pendingVerificationRunIds: [...pendingVerificationRunIds],
        releasedScreenSessions,
        drainedAt: drainedAt.toISOString(),
        error: runtimeError,
        idempotentReplay: false,
        switchedToComputerId,
        reboundBotIds,
        switchBlockedReason,
      };

      await appendSegmentedAuditEvent(
        tx,
        "env.drained_and_switched",
        fromComputer.id,
        sanitizeExecutionAuditPayload({
          computerId: fromComputer.id,
          hubAllocationId: fromComputer.hubAllocationId,
          isolationTier: fromComputer.isolationTier,
          isolationRank: fromComputer.isolationRank,
          previousEpoch: drainEpoch,
          controlTokenEpoch: nextEpoch,
          reason,
          status: runtimeStatus,
          cancelledRunCount: cancelledRunIds.size,
          pendingVerificationRunCount: pendingVerificationRunIds.size,
          releasedScreenSessions,
          switchedToComputerId,
          reboundBotIds,
          switchBlockedReason,
        }),
        { actorUserId: input.actorUserId ?? space.enterpriseOwnerUserId }
      );

      await tx.idempotencyRecord.update({
        where: { scope_key: { scope, key: idempotencyKey } },
        data: { status: "completed", response: toJson(result) },
      });

      return result;
    });

    return finalResult;
  }

  /**
   * Executes the Hub 004 / Hub 008 Freeze, Handover Preservation Gate & Reclaim Wipe flow:
   * 1. Freezes computer, revokes active sessions/tokens, stops dispatches & revokes HostMachine grants.
   * 2. Inspects all associated enterprise Bots (never touching personal bots):
   *    - `transferred` bots are skipped (`skippedTransferredBotIds`) and NEVER deleted.
   *    - `frozen` / `handover_pending` bots without verified preservation block reclaim
   *      (`status: "preservation_required"`, `blockingBotIds`).
   * 3. Only when `blockingBotIds` is empty: calls `POST /v1/runtime/wipe-user-state`.
   *    - On failure: remains `revoked` and returns `status: "wipe_failed"` (NEVER `reclaimed`).
   *    - On success: transitions to terminal `reclaimed` and returns `status: "reclaim_ready"`
   *      with a sanitized audit event.
   */
  async freezeAndPreserveForReclaim(
    input: FreezeAndPreserveForReclaimInput
  ): Promise<FreezeAndPreserveForReclaimResult> {
    if (!input.idempotencyKey || !input.idempotencyKey.trim()) {
      throw new ApiError(400, "invalid_request", "idempotencyKey is required");
    }
    const space = getServerSpaceConfig(this.getEnv());
    if (space.spaceKind !== "enterprise") {
      throw new ApiError(
        403,
        "env_enterprise_mode_required",
        "Enterprise reclaim flow cannot operate on personal deployments"
      );
    }

    const idempotencyKey = input.idempotencyKey.trim();
    const scope = "env:freeze_reclaim";
    const requestHash = hashRequest({
      allocationId: input.allocationId ?? null,
      computerId: input.computerId ?? null,
      ownerUserId: input.ownerUserId ?? null,
      reason: input.reason ?? "offboarding",
      clearClientCertificates: input.clearClientCertificates ?? true,
      preservedBotIds: [...(input.preservedBotIds ?? [])].sort(),
    });

    const existingIdem = await this.prisma.idempotencyRecord.findUnique({
      where: { scope_key: { scope, key: idempotencyKey } },
    });
    if (existingIdem) {
      if (existingIdem.requestHash !== requestHash) {
        throw new ApiError(
          409,
          "idempotency_conflict",
          "idempotencyKey was already used for a different reclaim request"
        );
      }
      if (existingIdem.status === "completed" && existingIdem.response) {
        return {
          ...(existingIdem.response as unknown as FreezeAndPreserveForReclaimResult),
          idempotentReplay: true,
        };
      }
    }

    const computer = await this.resolveTargetComputer(input.allocationId, input.computerId);
    if (!computer) {
      throw new ApiError(404, "computer_not_found", "Target computer for reclaim not found");
    }

    const reason = input.reason?.trim() || "offboarding";
    const ownerUserId = input.ownerUserId?.trim() || space.enterpriseOwnerUserId || null;
    const now = new Date();

    if (computer.lifecycleState === "reclaimed") {
      const alreadyReclaimed: FreezeAndPreserveForReclaimResult = {
        computerId: computer.id,
        hubAllocationId: computer.hubAllocationId,
        status: "reclaim_ready",
        blockingBotIds: [],
        skippedTransferredBotIds: [],
        reason: "already_reclaimed",
        checkedAt: now.toISOString(),
        idempotentReplay: false,
        controlTokenEpoch: computer.controlTokenEpoch,
        lifecycleState: "reclaimed",
      };
      await this.prisma.idempotencyRecord.upsert({
        where: { scope_key: { scope, key: idempotencyKey } },
        create: {
          scope,
          key: idempotencyKey,
          requestHash,
          status: "completed",
          response: toJson(alreadyReclaimed),
          expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1_000),
        },
        update: { status: "completed", response: toJson(alreadyReclaimed) },
      });
      return alreadyReclaimed;
    }

    // Step 1 & 2: Freeze computer, stop active work, and evaluate handover preservation gate.
    const gate = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT id FROM "outcomego_computer" WHERE id = ${computer.id}::uuid FOR UPDATE`;
      const current = await tx.computer.findUniqueOrThrow({ where: { id: computer.id } });

      await tx.idempotencyRecord.upsert({
        where: { scope_key: { scope, key: idempotencyKey } },
        create: {
          scope,
          key: idempotencyKey,
          requestHash,
          status: "processing",
          expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1_000),
        },
        update: {},
      });

      const freezeEpoch = current.controlTokenEpoch + 1;
      const nextState: Computer["lifecycleState"] =
        current.lifecycleState === "revoked" ? "revoked" : "frozen";

      await tx.computer.update({
        where: { id: current.id },
        data: {
          lifecycleState: nextState,
          status: "unavailable",
          controlTokenEpoch: freezeEpoch,
        },
      });

      // Strictly query enterprise bots associated with this computer; NEVER touch personal bots.
      const associatedBots = await tx.bot.findMany({
        where: {
          spaceType: "enterprise",
          subagentIdentity: { is: null },
          OR: [
            { assignedComputerId: current.id },
            ...(current.role === "default"
              ? [
                  {
                    assignedComputerId: null,
                    ...(ownerUserId ? { ownerUserId } : {}),
                  },
                ]
              : []),
          ],
        },
        select: {
          id: true,
          enterpriseLifecycleStatus: true,
          ownerUserId: true,
          ownershipEpoch: true,
        },
      });

      const nonTransferredBotIds: string[] = [];
      const skippedTransferredBotIds: string[] = [];
      const blockingBotIds: string[] = [];
      const preservedOverride = new Set(input.preservedBotIds ?? []);

      for (const bot of associatedBots) {
        if (bot.enterpriseLifecycleStatus === "transferred") {
          skippedTransferredBotIds.push(bot.id);
          continue;
        }
        nonTransferredBotIds.push(bot.id);

        // If still active, freeze without altering ownerUserId or ownershipEpoch.
        if (bot.enterpriseLifecycleStatus === "active") {
          await tx.bot.update({
            where: { id: bot.id },
            data: {
              enterpriseLifecycleStatus: "frozen",
              frozenReason: reason,
            },
          });
        }

        // Pause routines for non-transferred bots on this computer.
        await tx.routine.updateMany({
          where: { botId: bot.id, deletedAt: null },
          data: { enabled: false, pausedAt: now, nextRunAt: null },
        });

        // Verify handover preservation completion.
        let preserved = preservedOverride.has(bot.id);
        if (!preserved) {
          const handoverRecord = await tx.botHandoverRecord.findFirst({
            where: {
              botId: bot.id,
              direction: "export",
              status: { in: [...PRESERVED_HANDOVER_STATUSES] },
            },
            select: { handoverId: true, status: true },
          });
          preserved = Boolean(handoverRecord);
        }

        if (!preserved) {
          blockingBotIds.push(bot.id);
        }
      }

      // Stop in-flight runs for this computer (preserving pending_verify markers).
      await this.drainRunsForComputer(tx, current.id, nonTransferredBotIds, reason, now);

      return {
        current,
        nextState,
        freezeEpoch,
        nonTransferredBotIds,
        skippedTransferredBotIds,
        blockingBotIds,
      };
    });

    // Disconnect VNC sessions and revoke owner's HostMachine grants immediately.
    for (const botId of gate.nonTransferredBotIds) {
      this.options.revokeBotVnc?.(botId);
    }
    if (ownerUserId && this.options.hostMachineGrants) {
      await this.options.hostMachineGrants.revokeAllForOwner(
        ownerUserId,
        reason,
        input.actorUserId ?? ownerUserId
      );
    }

    // Best-effort runtime freeze/drain to immediately tear down screen leases & shells.
    try {
      await this.clientPool.drainRuntime(gate.current, {
        controlTokenEpoch: gate.freezeEpoch,
        botIds: gate.nonTransferredBotIds.length > 0 ? gate.nonTransferredBotIds : undefined,
        mode: "freeze",
        reason,
      });
    } catch {
      // Unreachable runtime does not unblock preservation or skip wipe verification below.
    }

    // Gate check: if any unpreserved frozen/handover_pending bots exist, BLOCK reclaim!
    if (gate.blockingBotIds.length > 0) {
      const blockedResult: FreezeAndPreserveForReclaimResult = {
        computerId: computer.id,
        hubAllocationId: computer.hubAllocationId,
        status: "preservation_required",
        blockingBotIds: gate.blockingBotIds,
        skippedTransferredBotIds: gate.skippedTransferredBotIds,
        reason: `Handover asset preservation required for ${gate.blockingBotIds.length} enterprise bot(s) before environment reclaim`,
        checkedAt: new Date().toISOString(),
        idempotentReplay: false,
        controlTokenEpoch: gate.freezeEpoch,
        lifecycleState: gate.nextState,
      };

      await this.prisma.$transaction(async (tx) => {
        await appendSegmentedAuditEvent(
          tx,
          "env.reclaim_blocked_preservation_required",
          computer.id,
          sanitizeExecutionAuditPayload({
            computerId: computer.id,
            hubAllocationId: computer.hubAllocationId,
            isolationTier: computer.isolationTier,
            isolationRank: computer.isolationRank,
            controlTokenEpoch: gate.freezeEpoch,
            blockingBotIds: gate.blockingBotIds,
            skippedTransferredBotIds: gate.skippedTransferredBotIds,
            reasonCode: "preservation_required",
          }),
          { actorUserId: input.actorUserId ?? ownerUserId }
        );
        await tx.idempotencyRecord.update({
          where: { scope_key: { scope, key: idempotencyKey } },
          data: { status: "completed", response: toJson(blockedResult) },
        });
      });

      return blockedResult;
    }

    // Step 3: No blocking bots -> revoke token & execute thorough wipe.
    const revokedEpoch = gate.freezeEpoch + 1;
    await this.prisma.$transaction(async (tx) => {
      await tx.computer.update({
        where: { id: computer.id },
        data: {
          lifecycleState: "revoked",
          status: "unavailable",
          controlTokenEpoch: revokedEpoch,
        },
      });

      // Clean up local secrets and approvals strictly for non-transferred enterprise bots on this computer.
      if (gate.nonTransferredBotIds.length > 0) {
        await tx.processSecret.deleteMany({
          where: {
            OR: [
              { botId: { in: gate.nonTransferredBotIds } },
              { ownerKey: { in: gate.nonTransferredBotIds.map((id) => `bot:${id}`) } },
            ],
          },
        });
        await tx.bitwardenReadApproval.deleteMany({
          where: { botId: { in: gate.nonTransferredBotIds } },
        });
        await tx.computerNetworkPolicyApproval.deleteMany({
          where: {
            OR: [
              { computerId: computer.id },
              { botId: { in: gate.nonTransferredBotIds } },
            ],
          },
        });
      }
    });

    let wipeOutcome: { ok: boolean; error?: string | null; failedSteps?: string[] };
    try {
      wipeOutcome = await this.clientPool.wipeUserState(computer, {
        controlTokenEpoch: revokedEpoch,
        botIds: gate.nonTransferredBotIds.length > 0 ? gate.nonTransferredBotIds : undefined,
        mode: "wipe_all",
        clearClientCertificates: input.clearClientCertificates ?? true,
        reason,
      });
    } catch (error) {
      wipeOutcome = {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        failedSteps: ["runtime_unreachable"],
      };
    }

    if (!wipeOutcome.ok) {
      const failedResult: FreezeAndPreserveForReclaimResult = {
        computerId: computer.id,
        hubAllocationId: computer.hubAllocationId,
        status: "wipe_failed",
        blockingBotIds: [],
        skippedTransferredBotIds: gate.skippedTransferredBotIds,
        reason: wipeOutcome.error ?? "env_wipe_failed",
        checkedAt: new Date().toISOString(),
        idempotentReplay: false,
        controlTokenEpoch: revokedEpoch,
        lifecycleState: "revoked",
        failedSteps: wipeOutcome.failedSteps,
      };

      await this.prisma.$transaction(async (tx) => {
        // Keep computer in revoked state — NEVER mark reclaimed when wipe failed!
        await appendSegmentedAuditEvent(
          tx,
          "env.reclaim_wipe_failed",
          computer.id,
          sanitizeExecutionAuditPayload({
            computerId: computer.id,
            hubAllocationId: computer.hubAllocationId,
            isolationTier: computer.isolationTier,
            isolationRank: computer.isolationRank,
            controlTokenEpoch: revokedEpoch,
            skippedTransferredBotIds: gate.skippedTransferredBotIds,
            failedSteps: wipeOutcome.failedSteps ?? [],
            reasonCode: "env_wipe_failed",
          }),
          { actorUserId: input.actorUserId ?? ownerUserId }
        );
        await tx.idempotencyRecord.update({
          where: { scope_key: { scope, key: idempotencyKey } },
          data: { status: "completed", response: toJson(failedResult) },
        });
      });

      return failedResult;
    }

    // Wipe confirmed -> transition to terminal `reclaimed` state.
    const reclaimedResult: FreezeAndPreserveForReclaimResult = {
      computerId: computer.id,
      hubAllocationId: computer.hubAllocationId,
      status: "reclaim_ready",
      blockingBotIds: [],
      skippedTransferredBotIds: gate.skippedTransferredBotIds,
      reason: null,
      checkedAt: new Date().toISOString(),
      idempotentReplay: false,
      controlTokenEpoch: revokedEpoch,
      lifecycleState: "reclaimed",
    };

    await this.prisma.$transaction(async (tx) => {
      await tx.computer.update({
        where: { id: computer.id },
        data: {
          lifecycleState: "reclaimed",
          status: "unavailable",
          controlTokenEpoch: revokedEpoch,
        },
      });
      await appendSegmentedAuditEvent(
        tx,
        "env.reclaimed",
        computer.id,
        sanitizeExecutionAuditPayload({
          computerId: computer.id,
          hubAllocationId: computer.hubAllocationId,
          isolationTier: computer.isolationTier,
          isolationRank: computer.isolationRank,
          controlTokenEpoch: revokedEpoch,
          skippedTransferredBotIds: gate.skippedTransferredBotIds,
          reasonCode: "reclaim_ready",
        }),
        { actorUserId: input.actorUserId ?? ownerUserId }
      );
      await tx.idempotencyRecord.update({
        where: { scope_key: { scope, key: idempotencyKey } },
        data: { status: "completed", response: toJson(reclaimedResult) },
      });
    });

    return reclaimedResult;
  }

  /**
   * Freezes all enterprise execution environments & controlled host machines for a suspended
   * employee without altering any Bot's `ownerUserId` or `ownershipEpoch`.
   */
  async freezeEmployeeEnvironments(
    input: FreezeEmployeeEnvironmentsInput = {}
  ): Promise<FreezeEmployeeEnvironmentsResult> {
    const space = getServerSpaceConfig(this.getEnv());
    if (space.spaceKind !== "enterprise") {
      throw new ApiError(
        403,
        "env_enterprise_mode_required",
        "Employee environment freeze is only supported in enterprise mode"
      );
    }

    const ownerUserId = input.ownerUserId?.trim() || space.enterpriseOwnerUserId || null;
    const reason = input.reason?.trim() || "suspended";
    const now = new Date();

    const result = await this.prisma.$transaction(async (tx) => {
      const computers = await tx.computer.findMany({
        where: {
          hubAllocationId: { not: null },
          lifecycleState: { notIn: ["revoked", "reclaimed"] },
        },
      });

      const frozenComputerIds: string[] = [];
      const cancelledRunIds: string[] = [];
      const pendingVerificationRunIds: string[] = [];

      const enterpriseBots = await tx.bot.findMany({
        where: {
          spaceType: "enterprise",
          ...(ownerUserId ? { ownerUserId } : {}),
          enterpriseLifecycleStatus: { not: "transferred" },
        },
        select: { id: true },
      });
      const botIds = enterpriseBots.map((b) => b.id);

      // Freeze enterprise bots without altering ownerUserId or ownershipEpoch.
      if (botIds.length > 0) {
        await tx.bot.updateMany({
          where: { id: { in: botIds }, enterpriseLifecycleStatus: "active" },
          data: { enterpriseLifecycleStatus: "frozen", frozenReason: reason },
        });
      }

      const pausedRoutines = await tx.routine.updateMany({
        where: {
          ...(botIds.length > 0 ? { botId: { in: botIds } } : { botId: "__none__" }),
          deletedAt: null,
        },
        data: { enabled: false, pausedAt: now, nextRunAt: null },
      });

      for (const comp of computers) {
        await tx.computer.update({
          where: { id: comp.id },
          data: {
            lifecycleState: "frozen",
            status: "unavailable",
            controlTokenEpoch: comp.controlTokenEpoch + 1,
          },
        });
        frozenComputerIds.push(comp.id);
        const drained = await this.drainRunsForComputer(tx, comp.id, botIds, reason, now);
        cancelledRunIds.push(...drained.cancelledRunIds);
        pendingVerificationRunIds.push(...drained.pendingVerificationRunIds);
      }

      await appendSegmentedAuditEvent(
        tx,
        "env.employee_frozen",
        null,
        sanitizeExecutionAuditPayload({
          ownerUserId,
          frozenComputerIds,
          pausedRoutineCount: pausedRoutines.count,
          cancelledRunCount: cancelledRunIds.length,
          pendingVerificationRunCount: pendingVerificationRunIds.length,
          reason,
          reasonCode: "env_frozen_by_lifecycle",
        }),
        { actorUserId: input.actorUserId ?? ownerUserId }
      );

      return {
        computers,
        botIds,
        frozenComputerIds,
        pausedRoutineCount: pausedRoutines.count,
        cancelledRunIds: [...new Set(cancelledRunIds)],
        pendingVerificationRunIds: [...new Set(pendingVerificationRunIds)],
      };
    });

    for (const botId of result.botIds) {
      this.options.revokeBotVnc?.(botId);
    }

    let revokedHostMachineIds: string[] = [];
    if (ownerUserId && this.options.hostMachineGrants) {
      const revoked = await this.options.hostMachineGrants.revokeAllForOwner(
        ownerUserId,
        reason,
        input.actorUserId ?? ownerUserId
      );
      revokedHostMachineIds = revoked.machineIds;
    }

    await Promise.allSettled(
      result.computers.map((comp) =>
        this.clientPool.drainRuntime(comp, {
          controlTokenEpoch: comp.controlTokenEpoch + 1,
          mode: "freeze",
          reason,
        })
      )
    );

    return {
      frozenComputerIds: result.frozenComputerIds,
      revokedHostMachineIds,
      pausedRoutineCount: result.pausedRoutineCount,
      cancelledRunIds: result.cancelledRunIds,
      pendingVerificationRunIds: result.pendingVerificationRunIds,
    };
  }
}
