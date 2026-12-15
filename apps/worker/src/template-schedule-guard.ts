import type {
  TemplateEntityType,
  TemplatePolicyDirective,
  TemplatePolicyStatus,
} from "@outcomego/contracts";
import type { PrismaClient } from "@outcomego/db";

const KNOWN_MANDATORY_POLICY_TYPES: ReadonlySet<string> = new Set([
  "plugin_disabled",
  "plugin_suspended",
  "asset_suspended",
  "approval_gate_required",
  "external_egress_restricted",
  "template_force_revoked",
  "reauth_required",
  "compliance_rule_updated",
]);

const DEFAULT_TIMEOUT_MS = 10_000;

interface HubTemplatePreflightResponse {
  allowed: boolean;
  ownerAndProjectAuthorized: boolean;
  pluginAndDataGrantsValid: boolean;
  templateNotForceRevoked: boolean;
  policyVersionCurrent: boolean;
  latestMandatoryPolicyVersion?: string | null;
  latestTemplateVersion?: string | null;
  blockingReasons?: string[];
  mandatoryPolicies?: TemplatePolicyDirective[];
  unknownMandatoryPolicies?: string[];
  recommendedPolicyStatus?: TemplatePolicyStatus;
}

const findUnknownMandatoryPolicies = (
  directives?: readonly TemplatePolicyDirective[] | null
): string[] => {
  if (!Array.isArray(directives) || directives.length === 0) return [];
  const unknown: string[] = [];
  for (const directive of directives) {
    if (!directive || typeof directive !== "object") continue;
    if (directive.enforcement !== "mandatory") continue;
    const type = typeof directive.policyType === "string" ? directive.policyType.trim() : "";
    if (!type || !KNOWN_MANDATORY_POLICY_TYPES.has(type)) {
      unknown.push(type || "unknown_policy");
    }
  }
  return [...new Set(unknown)];
};

const comparePolicyVersions = (a: string, b: string): number => {
  const partsA = a.trim().replace(/^v/i, "").split(".");
  const partsB = b.trim().replace(/^v/i, "").split(".");
  const length = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < length; i += 1) {
    const rawA = partsA[i] ?? "0";
    const rawB = partsB[i] ?? "0";
    const numA = /^\d+$/.test(rawA) ? Number.parseInt(rawA, 10) : Number.NaN;
    const numB = /^\d+$/.test(rawB) ? Number.parseInt(rawB, 10) : Number.NaN;
    if (!Number.isNaN(numA) && !Number.isNaN(numB)) {
      if (numA !== numB) return numA - numB;
    } else if (rawA !== rawB) {
      return rawA.localeCompare(rawB);
    }
  }
  return 0;
};

const metadataRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

const extractStringArray = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];

export interface WorkerTemplateScheduleGuardOptions {
  env?: () => NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Worker-local implementation of Spec 017.7 four-condition fail-closed preflight verification
 * before firing scheduled enterprise Routines or scheduled Outcomes.
 * Personal mode is a zero-overhead no-op returning `{ allowed: true }`.
 */
export class WorkerTemplateScheduleGuard {
  private readonly resolveEnv: () => NodeJS.ProcessEnv;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(
    private readonly prisma: PrismaClient,
    options: WorkerTemplateScheduleGuardOptions = {}
  ) {
    this.resolveEnv = options.env ?? (() => process.env);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private enterpriseContext(): {
    enterprise: boolean;
    enterpriseId: string | null;
    hubUrl: string | null;
    hubInstanceToken: string | null;
    instanceId: string | null;
  } {
    const env = this.resolveEnv();
    const enterprise = env.OUTCOMEGO_SERVER_KIND?.trim() === "enterprise_employee_instance";
    const enterpriseId = enterprise ? env.OUTCOMEGO_ENTERPRISE_ID?.trim() || null : null;
    const hubUrl = enterprise
      ? env.OUTCOMEGO_HUB_URL?.trim().replace(/\/+$/, "") || null
      : null;
    const hubInstanceToken = enterprise ? env.OUTCOMEGO_HUB_INSTANCE_TOKEN?.trim() || null : null;
    const instanceId = enterprise ? env.OUTCOMEGO_INSTANCE_ID?.trim() || null : null;
    return { enterprise, enterpriseId, hubUrl, hubInstanceToken, instanceId };
  }

  async checkScheduledEntity(input: {
    entityType: Extract<TemplateEntityType, "routine" | "outcome">;
    entityId: string;
    now: Date;
  }): Promise<{
    allowed: boolean;
    policyStatus?: TemplatePolicyStatus;
    reason?: string;
    blockingReasons?: string[];
  }> {
    const ctx = this.enterpriseContext();
    if (!ctx.enterprise || !ctx.enterpriseId) {
      return { allowed: true, policyStatus: "active" };
    }

    let provenance = await this.prisma.templateProvenance.findUnique({
      where: {
        entityType_entityId: {
          entityType: input.entityType,
          entityId: input.entityId,
        },
      },
    });

    let botId: string | null = null;
    let ownerUserId: string | null = null;
    if (input.entityType === "routine") {
      const routine = await this.prisma.routine.findUnique({
        where: { id: input.entityId },
        select: { id: true, botId: true },
      });
      botId = routine?.botId ?? null;
      if (!provenance && botId) {
        provenance = await this.prisma.templateProvenance.findUnique({
          where: { entityType_entityId: { entityType: "bot", entityId: botId } },
        });
      }
    } else {
      const outcome = await this.prisma.outcome.findUnique({
        where: { id: input.entityId },
        select: { id: true, botId: true, ownerUserId: true, ownerId: true },
      });
      botId = outcome?.botId ?? null;
      ownerUserId =
        outcome?.ownerUserId ?? (outcome?.ownerId !== "local" ? outcome?.ownerId ?? null : null);
    }

    let localBotActive = true;
    const localBlockingReasons: string[] = [];
    if (botId) {
      const bot = await this.prisma.bot.findUnique({
        where: { id: botId },
        select: {
          status: true,
          spaceType: true,
          enterpriseLifecycleStatus: true,
          ownerUserId: true,
        },
      });
      if (!ownerUserId && bot?.ownerUserId) ownerUserId = bot.ownerUserId;
      if (!bot || bot.status !== "active") {
        localBotActive = false;
        localBlockingReasons.push("bot_inactive");
      } else if (bot.spaceType === "enterprise" && bot.enterpriseLifecycleStatus !== "active") {
        localBotActive = false;
        localBlockingReasons.push(`bot_lifecycle_${bot.enterpriseLifecycleStatus}`);
      }
    }

    if (!provenance) {
      if (!localBotActive) {
        return {
          allowed: false,
          policyStatus: "paused_by_auth",
          reason: localBlockingReasons.join(","),
          blockingReasons: localBlockingReasons,
        };
      }
      return { allowed: true, policyStatus: "active" };
    }

    const summary = metadataRecord(provenance.reauthSummary);
    const chargebackProjectId =
      typeof summary.chargebackProjectId === "string" ? summary.chargebackProjectId : null;
    const requiredPluginIds = extractStringArray(summary.approvedPlugins);
    const participantUserIds = extractStringArray(summary.participantUserIds);
    if (!ownerUserId && typeof summary.ownerId === "string") {
      ownerUserId = summary.ownerId;
    }

    if (!ctx.hubUrl) {
      const reasons = [...localBlockingReasons, "hub_unreachable"];
      return {
        allowed: false,
        policyStatus: "paused_by_policy",
        reason: reasons.join(","),
        blockingReasons: reasons,
      };
    }

    let hubResp: HubTemplatePreflightResponse;
    try {
      const response = await this.fetchImpl(`${ctx.hubUrl}/api/v1/templates/preflight-check`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(ctx.hubInstanceToken ? { authorization: `Bearer ${ctx.hubInstanceToken}` } : {}),
          "x-enterprise-id": ctx.enterpriseId,
          ...(ctx.instanceId ? { "x-instance-id": ctx.instanceId } : {}),
        },
        body: JSON.stringify({
          enterpriseId: ctx.enterpriseId,
          entityType: input.entityType,
          entityId: input.entityId,
          templateId: provenance.templateId,
          templateVersion: provenance.templateVersion,
          localPolicyVersion: provenance.policyVersion,
          ownerUserId,
          participantUserIds,
          chargebackProjectId,
          requiredPluginIds,
        }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        const reasons = [...localBlockingReasons, "hub_unreachable"];
        return {
          allowed: false,
          policyStatus: "paused_by_policy",
          reason: reasons.join(","),
          blockingReasons: reasons,
        };
      }
      hubResp = (await response.json()) as HubTemplatePreflightResponse;
    } catch {
      const reasons = [...localBlockingReasons, "hub_unreachable"];
      return {
        allowed: false,
        policyStatus: "paused_by_policy",
        reason: reasons.join(","),
        blockingReasons: reasons,
      };
    }

    const uniqueUnknown = [
      ...new Set([
        ...(hubResp.unknownMandatoryPolicies ?? []),
        ...findUnknownMandatoryPolicies(hubResp.mandatoryPolicies),
      ]),
    ];

    const ownerAndProjectAuthorized = Boolean(hubResp.ownerAndProjectAuthorized) && localBotActive;
    const pluginAndDataGrantsValid = Boolean(hubResp.pluginAndDataGrantsValid);
    const templateNotForceRevoked = Boolean(hubResp.templateNotForceRevoked);
    const versionMatches =
      !hubResp.latestMandatoryPolicyVersion ||
      comparePolicyVersions(provenance.policyVersion, hubResp.latestMandatoryPolicyVersion) >= 0;
    const policyVersionCurrent =
      Boolean(hubResp.policyVersionCurrent) && versionMatches && uniqueUnknown.length === 0;

    const blockingReasons = [...localBlockingReasons, ...(hubResp.blockingReasons ?? [])];
    if (
      !ownerAndProjectAuthorized &&
      !blockingReasons.some((r) => r.includes("owner") || r.includes("bot") || r.includes("project"))
    ) {
      blockingReasons.push("owner_or_project_unauthorized");
    }
    if (
      !pluginAndDataGrantsValid &&
      !blockingReasons.some((r) => r.includes("plugin") || r.includes("grant"))
    ) {
      blockingReasons.push("plugin_or_data_grant_invalid");
    }
    if (!templateNotForceRevoked && !blockingReasons.some((r) => r.includes("revoked"))) {
      blockingReasons.push("template_force_revoked");
    }
    if (!versionMatches && !blockingReasons.some((r) => r.includes("policy_version"))) {
      blockingReasons.push("policy_version_outdated");
    }
    if (uniqueUnknown.length > 0 && !blockingReasons.includes("unknown_mandatory_policy")) {
      blockingReasons.push("unknown_mandatory_policy");
    }

    const alreadyPaused =
      provenance.policyStatus === "paused_by_policy" || provenance.policyStatus === "paused_by_auth";
    if (alreadyPaused) {
      blockingReasons.push(`provenance_${provenance.policyStatus}_requires_reauth`);
    }

    const uniqueReasons = [...new Set(blockingReasons)];
    const allowed =
      Boolean(hubResp.allowed) &&
      ownerAndProjectAuthorized &&
      pluginAndDataGrantsValid &&
      templateNotForceRevoked &&
      policyVersionCurrent &&
      uniqueUnknown.length === 0 &&
      !alreadyPaused;

    const recommendedPolicyStatus: TemplatePolicyStatus = allowed
      ? "active"
      : !templateNotForceRevoked || !policyVersionCurrent || uniqueUnknown.length > 0
        ? "paused_by_policy"
        : alreadyPaused
          ? (provenance.policyStatus as TemplatePolicyStatus)
          : "paused_by_auth";

    if (allowed) {
      await this.prisma.templateProvenance
        .update({
          where: { id: provenance.id },
          data: {
            policyStatus: "active",
            lastCheckedAt: input.now,
          },
        })
        .catch(() => undefined);
    }

    return {
      allowed,
      policyStatus: recommendedPolicyStatus,
      reason: uniqueReasons.join(",") || undefined,
      blockingReasons: uniqueReasons,
    };
  }

  createRoutinePreflightGuard() {
    return (context: {
      routineId: string;
      botId: string | null;
      channelId: string | null;
      scheduledFor: Date;
      now: Date;
    }) =>
      this.checkScheduledEntity({
        entityType: "routine",
        entityId: context.routineId,
        now: context.now,
      });
  }

  createOutcomePreflightGuard() {
    return (context: {
      outcomeId: string;
      botId: string | null;
      ownerId: string;
      ownerUserId: string | null;
      enterpriseId: string | null;
      scheduledAt: Date | null;
      now: Date;
    }) =>
      this.checkScheduledEntity({
        entityType: "outcome",
        entityId: context.outcomeId,
        now: context.now,
      });
  }
}
