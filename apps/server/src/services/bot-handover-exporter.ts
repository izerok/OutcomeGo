import { createHash } from "node:crypto";
import {
  ApiError,
  type BotHandoverDirective,
  type SanitizedBotHandoverBundle,
  validateSanitizedBotHandoverBundle,
} from "@outcomego/contracts";
import type { Prisma, PrismaClient } from "@outcomego/db";
import { lockAgentLifecycle } from "@outcomego/messaging";
import { scanUncertainExternalSideEffects } from "./bot-revocation-service";
import { appendSegmentedAuditEvent, toJson } from "./service-utils";

const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export type HandoverBundleBody = Omit<SanitizedBotHandoverBundle, "bundleSha256">;

export interface PrivacyScanInput {
  botId: string;
  businessInstructions: string;
  savedSkills: HandoverBundleBody["savedSkills"];
  businessMemories: HandoverBundleBody["businessMemories"];
  pausedRoutines: HandoverBundleBody["pausedRoutines"];
}

export interface PrivacyScanResult {
  separable: boolean;
  reason?: string;
}

export type HandoverPrivacyScanner = (
  input: PrivacyScanInput
) => PrivacyScanResult | Promise<PrivacyScanResult>;

export interface ExportHandoverOptions {
  actorUserId?: string | null;
  privacyScanner?: HandoverPrivacyScanner;
}

export interface ExportHandoverResult {
  handoverId: string;
  botId: string;
  sourceEpoch: number;
  targetEpoch: number;
  bundle: SanitizedBotHandoverBundle;
  alreadyCompleted?: boolean;
}

const canonicalizeValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalizeValue(entry)] as const);
    return Object.fromEntries(entries);
  }
  return value;
};

/** Computes the deterministic 64-char lowercase SHA-256 hex digest of a handover bundle payload. */
export const computeHandoverBundleSha256 = (bundle: HandoverBundleBody): string =>
  createHash("sha256")
    .update(JSON.stringify(canonicalizeValue(bundle)))
    .digest("hex");

const PRIVATE_LEAK_PATTERNS: ReadonlyArray<{ pattern: RegExp; label: string }> = [
  { pattern: /\[PERSONAL_PRIVATE\]/i, label: "explicit_personal_private_marker" },
  { pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/, label: "embedded_private_key" },
  { pattern: /\b(?:sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/, label: "embedded_api_secret" },
  { pattern: /(?:^|[\s"'=])(?:\/Users\/[^\s"'/]+|\/home\/[^\s"'/]+\/\.pki|\/home\/[^\s"'/]+\/chrome-profile)/, label: "local_private_path" },
];

/** Default deterministic privacy separation scan that blocks mixed/unseparable private content. */
export const defaultHandoverPrivacyScanner: HandoverPrivacyScanner = (input) => {
  const fields: Array<{ label: string; text: string }> = [
    { label: "instructions", text: input.businessInstructions },
    ...input.savedSkills.map((skill) => ({ label: `skill:${skill.slug}`, text: `${skill.description}\n${skill.body}` })),
    ...input.businessMemories.map((memory) => ({ label: `memory:${memory.logicalId}`, text: memory.fact })),
    ...input.pausedRoutines.map((routine) => ({ label: `routine:${routine.slug}`, text: routine.prompt })),
  ];
  for (const field of fields) {
    for (const rule of PRIVATE_LEAK_PATTERNS) {
      if (rule.pattern.test(field.text)) {
        return {
          separable: false,
          reason: `Unseparable private content (${rule.label}) detected in ${field.label}`,
        };
      }
    }
  }
  return { separable: true };
};

export class BotHandoverExporter {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Exports a strictly sanitized, SHA-256 checksummed handover bundle for a revoked/frozen
   * enterprise bot. Refuses personal bots, active (unfrozen) bots, invalid assignees, or
   * bots whose privacy separation cannot be reliably guaranteed.
   */
  async exportForHandover(
    directive: BotHandoverDirective,
    options: ExportHandoverOptions = {}
  ): Promise<ExportHandoverResult> {
    if (!UUID_PATTERN.test(directive.handoverId) || !UUID_PATTERN.test(directive.botId)) {
      throw new ApiError(400, "handover_bundle_invalid", "Valid UUID handoverId and botId are required");
    }
    if (
      !directive.targetOwnerUserId?.trim() ||
      directive.targetOwnerUserId.trim() === directive.sourceOwnerUserId?.trim()
    ) {
      throw new ApiError(
        400,
        "handover_assignee_invalid",
        "A distinct valid enterprise targetOwnerUserId is required for handover"
      );
    }
    if (
      !Number.isInteger(directive.expectedSourceEpoch) ||
      directive.expectedSourceEpoch < 1 ||
      directive.targetEpoch !== directive.expectedSourceEpoch + 1
    ) {
      throw new ApiError(
        400,
        "ownership_epoch_stale",
        "Handover targetEpoch must equal expectedSourceEpoch + 1"
      );
    }

    const existingRecord = await this.prisma.botHandoverRecord.findUnique({
      where: { handoverId: directive.handoverId },
    });
    if (existingRecord) {
      if (existingRecord.status === "cancelled") {
        throw new ApiError(
          409,
          "handover_cancelled",
          "Cancelled handover attempts cannot be reused; initiate a new handoverId"
        );
      }
      if (existingRecord.status === "completed") {
        throw new ApiError(
          409,
          "handover_already_completed",
          "This handover has already completed on the source instance"
        );
      }
    }

    // Step 1: Lock bot, verify enterprise + frozen preconditions (zero co-control), enter handover_pending.
    const sourceState = await this.prisma.$transaction(async (tx) => {
      await lockAgentLifecycle(tx, directive.botId);
      const bot = await tx.bot.findUnique({
        where: { id: directive.botId },
        include: { subagentIdentity: { select: { id: true } } },
      });
      if (!bot || bot.subagentIdentity) {
        throw new ApiError(404, "bot_not_found", "Bot not found");
      }
      if (bot.spaceType !== "enterprise") {
        throw new ApiError(
          403,
          "personal_bot_enterprise_action_forbidden",
          "Personal space bots cannot be exported for enterprise handover"
        );
      }
      if (bot.enterpriseId !== directive.enterpriseId || bot.ownerUserId !== directive.sourceOwnerUserId) {
        throw new ApiError(
          403,
          "bot_ownership_forbidden",
          "Source bot enterprise or owner does not match handover directive"
        );
      }
      if (bot.enterpriseLifecycleStatus === "transferred") {
        throw new ApiError(409, "bot_transferred", "Bot has already been transferred");
      }
      if (bot.ownershipEpoch !== directive.expectedSourceEpoch) {
        throw new ApiError(409, "ownership_epoch_stale", "Source bot ownershipEpoch does not match directive", {
          expectedSourceEpoch: directive.expectedSourceEpoch,
          currentEpoch: bot.ownershipEpoch,
        });
      }
      if (
        bot.enterpriseLifecycleStatus !== "frozen" &&
        !(
          bot.enterpriseLifecycleStatus === "handover_pending" &&
          bot.activeHandoverId === directive.handoverId
        )
      ) {
        throw new ApiError(
          409,
          "bot_not_frozen",
          "Previous owner access must be revoked and bot frozen before handover export (zero co-control window)"
        );
      }
      const activeRuns = await tx.run.count({
        where: { botId: bot.id, status: { in: ["queued", "running"] } },
      });
      if (activeRuns > 0) {
        throw new ApiError(
          409,
          "bot_runs_not_drained",
          "In-flight bot runs must be cancelled/drained before handover export"
        );
      }

      await tx.bot.update({
        where: { id: bot.id },
        data: {
          enterpriseLifecycleStatus: "handover_pending",
          activeHandoverId: directive.handoverId,
        },
      });

      await tx.botHandoverRecord.upsert({
        where: { handoverId: directive.handoverId },
        create: {
          handoverId: directive.handoverId,
          botId: bot.id,
          enterpriseId: directive.enterpriseId,
          direction: "export",
          triggerType: directive.triggerType,
          sourceOwnerUserId: directive.sourceOwnerUserId,
          targetOwnerUserId: directive.targetOwnerUserId,
          sourceEpoch: directive.expectedSourceEpoch,
          targetEpoch: directive.targetEpoch,
          status: "exporting",
          idempotencyKey: directive.idempotencyKey,
        },
        update: {
          status: "exporting",
          failureReason: null,
        },
      });

      const [savedSkills, businessMemories, routines, uncertainSideEffects] = await Promise.all([
        tx.savedSkill.findMany({
          where: { botId: bot.id },
          orderBy: { slug: "asc" },
          select: { slug: true, name: true, description: true, body: true, frontmatter: true },
        }),
        tx.memoryFact.findMany({
          where: {
            namespace: `agent:${bot.id}`,
            scope: "agent",
            ownershipEpoch: bot.ownershipEpoch,
            visibilityClass: "business_approved",
            supersededAt: null,
          },
          orderBy: [{ createdAt: "asc" }, { sourceOrdinal: "asc" }],
          select: { tier: true, fact: true, logicalId: true, importance: true, origin: true },
        }),
        tx.routine.findMany({
          where: { botId: bot.id, deletedAt: null },
          orderBy: { slug: "asc" },
          select: {
            slug: true,
            name: true,
            prompt: true,
            scheduleText: true,
            scheduleKind: true,
            cronExpression: true,
            intervalSeconds: true,
            timezoneMode: true,
            timezone: true,
          },
        }),
        scanUncertainExternalSideEffects(tx, bot.id),
      ]);

      return { bot, savedSkills, businessMemories, routines, uncertainSideEffects };
    });

    // Step 2: Assemble strictly allow-listed payload (excluding all private context, secrets, and model overrides).
    const bundleBody: HandoverBundleBody = {
      schemaVersion: 1,
      handoverId: directive.handoverId,
      botId: sourceState.bot.id,
      enterpriseId: directive.enterpriseId,
      targetEpoch: directive.targetEpoch,
      profile: {
        name: sourceState.bot.name,
        title: sourceState.bot.title,
        description: sourceState.bot.description,
        voice: sourceState.bot.voice,
        icon: sourceState.bot.icon,
        color: sourceState.bot.color,
        namedBy: sourceState.bot.namedBy,
        notificationsEnabled: sourceState.bot.notificationsEnabled,
        imageGenerationEnabled: sourceState.bot.imageGenerationEnabled,
        runtimeEngine: sourceState.bot.runtimeEngine,
      },
      businessInstructions: sourceState.bot.instructions,
      savedSkills: sourceState.savedSkills.map((skill) => ({
        slug: skill.slug,
        name: skill.name,
        description: skill.description,
        body: skill.body,
        ...(skill.frontmatter && typeof skill.frontmatter === "object" && !Array.isArray(skill.frontmatter)
          ? { frontmatter: skill.frontmatter as Record<string, unknown> }
          : {}),
      })),
      businessMemories: sourceState.businessMemories.map((memory) => ({
        tier: memory.tier,
        fact: memory.fact,
        logicalId: memory.logicalId,
        importance: memory.importance,
        origin: memory.origin,
      })),
      pausedRoutines: sourceState.routines.map((routine) => ({
        slug: routine.slug,
        name: routine.name,
        prompt: routine.prompt,
        scheduleText: routine.scheduleText,
        scheduleKind: routine.scheduleKind,
        cronExpression: routine.cronExpression,
        intervalSeconds: routine.intervalSeconds,
        timezoneMode: routine.timezoneMode,
        timezone: routine.timezone,
        enabled: false as const,
      })),
      uncertainSideEffects: sourceState.uncertainSideEffects,
    };

    // Step 3: Run privacy separation gate; fail-closed back to frozen if uncertain.
    const scanner = options.privacyScanner ?? defaultHandoverPrivacyScanner;
    let scanResult: PrivacyScanResult;
    try {
      scanResult = await scanner({
        botId: sourceState.bot.id,
        businessInstructions: bundleBody.businessInstructions,
        savedSkills: bundleBody.savedSkills,
        businessMemories: bundleBody.businessMemories,
        pausedRoutines: bundleBody.pausedRoutines,
      });
    } catch (error) {
      scanResult = {
        separable: false,
        reason: error instanceof Error ? error.message : "Privacy scanner failed",
      };
    }

    if (!scanResult.separable) {
      await this.rollbackExportToFrozen(
        directive.handoverId,
        directive.botId,
        "privacy_separation_uncertain",
        options.actorUserId ?? directive.sourceOwnerUserId
      );
      throw new ApiError(
        409,
        "privacy_separation_uncertain",
        scanResult.reason || "Unable to reliably separate private content from business knowledge",
        {
          botId: directive.botId,
          handoverId: directive.handoverId,
          lifecycleStatus: "frozen",
          frozenReason: "privacy_separation_uncertain",
        }
      );
    }

    const bundleSha256 = computeHandoverBundleSha256(bundleBody);
    const bundle = validateSanitizedBotHandoverBundle({
      ...bundleBody,
      bundleSha256,
    });

    await this.prisma.$transaction(async (tx) => {
      await tx.botHandoverRecord.update({
        where: { handoverId: directive.handoverId },
        data: {
          status: "exported",
          bundleSha256,
          uncertainSideEffects: toJson(bundle.uncertainSideEffects),
        },
      });
      await appendSegmentedAuditEvent(
        tx,
        "bot.handover.exported",
        directive.botId,
        {
          botId: directive.botId,
          handoverId: directive.handoverId,
          targetOwnerUserId: directive.targetOwnerUserId,
          targetEpoch: directive.targetEpoch,
          bundleSha256,
          savedSkillCount: bundle.savedSkills.length,
          businessMemoryCount: bundle.businessMemories.length,
          pausedRoutineCount: bundle.pausedRoutines.length,
          uncertainSideEffectCount: bundle.uncertainSideEffects.length,
        },
        {
          actorUserId: options.actorUserId ?? directive.sourceOwnerUserId,
          ownershipEpoch: directive.expectedSourceEpoch,
        }
      );
    });

    return {
      handoverId: directive.handoverId,
      botId: directive.botId,
      sourceEpoch: directive.expectedSourceEpoch,
      targetEpoch: directive.targetEpoch,
      bundle,
    };
  }

  /**
   * Reverts a `handover_pending` source bot back to `frozen` preserving all source assets
   * when export fails, assignee becomes invalid, or Hub cancels before commit.
   */
  async rollbackExportToFrozen(
    handoverId: string,
    botId: string,
    reason: string,
    actorUserId?: string | null
  ): Promise<{ botId: string; lifecycleStatus: "frozen"; frozenReason: string }> {
    const normalizedReason = reason.trim() || "handover_cancelled";
    return this.prisma.$transaction(async (tx) => {
      await lockAgentLifecycle(tx, botId);
      const bot = await tx.bot.findUnique({ where: { id: botId } });
      if (!bot) throw new ApiError(404, "bot_not_found", "Bot not found");
      if (bot.enterpriseLifecycleStatus === "transferred") {
        throw new ApiError(409, "handover_already_completed", "Transferred bot cannot be rolled back to frozen");
      }
      await tx.bot.update({
        where: { id: botId },
        data: {
          enterpriseLifecycleStatus: "frozen",
          frozenReason: normalizedReason,
          activeHandoverId: null,
        },
      });
      if (UUID_PATTERN.test(handoverId)) {
        await tx.botHandoverRecord.updateMany({
          where: { handoverId, botId, status: { not: "completed" } },
          data: {
            status: normalizedReason === "privacy_separation_uncertain" ? "failed" : "cancelled",
            failureReason: normalizedReason,
          },
        });
      }
      await appendSegmentedAuditEvent(
        tx,
        "bot.handover.rollback_frozen",
        botId,
        {
          botId,
          handoverId,
          reason: normalizedReason,
        },
        {
          actorUserId: actorUserId ?? bot.ownerUserId,
          ownershipEpoch: bot.ownershipEpoch,
        }
      );
      return { botId, lifecycleStatus: "frozen" as const, frozenReason: normalizedReason };
    });
  }
}
