import { ApiError, type HostMachineGrantView } from "@outcomego/contracts";
import type { HostMachineGrant, PrismaClient } from "@outcomego/db";
import { getServerSpaceConfig } from "../../space-mode";
import { appendSegmentedAuditEvent } from "../service-utils";
import { sanitizeExecutionAuditPayload } from "./computer-registry";

export interface CreateHostMachineGrantInput {
  machineId: string;
  ownerUserId?: string | null;
  scopeType: "task" | "bot";
  scopeId: string;
  allowedCapabilities: string[];
  allowBrowserEgress?: boolean;
  expiresAt?: Date | string | null;
  actorUserId?: string | null;
}

export interface AssertHostMachineAuthorizedInput {
  machineId: string;
  ownerUserId?: string | null;
  scopeType?: "task" | "bot" | null;
  scopeId?: string | null;
  capability: string;
  now?: Date;
}

export interface HostMachineGrantServiceOptions {
  onRevoke?: (machineId: string) => void;
  env?: () => NodeJS.ProcessEnv;
}

const VALID_SCOPE_TYPES = new Set(["task", "bot"]);

const toGrantView = (row: HostMachineGrant): HostMachineGrantView => ({
  id: row.id,
  machineId: row.machineId,
  ownerUserId: row.ownerUserId,
  scopeType: row.scopeType === "task" ? "task" : "bot",
  scopeId: row.scopeId,
  allowedCapabilities: [...row.allowedCapabilities],
  allowBrowserEgress: row.allowBrowserEgress,
  expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
  revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
  createdAt: row.createdAt.toISOString(),
});

export class HostMachineGrantService {
  private readonly getEnv: () => NodeJS.ProcessEnv;
  private enterprisePolicyOverride: boolean | null = null;
  onRevoke: (machineId: string) => void;

  constructor(
    private readonly prisma: PrismaClient,
    options: HostMachineGrantServiceOptions = {}
  ) {
    this.getEnv = options.env ?? (() => process.env);
    this.onRevoke = options.onRevoke ?? (() => {});
  }

  isEnterpriseMode(): boolean {
    return getServerSpaceConfig(this.getEnv()).spaceKind === "enterprise";
  }

  /**
   * Checks whether enterprise policy allows controlled HostMachine usage.
   * In personal mode, always returns `true` (existing personal behavior unchanged).
   */
  isEnterpriseHostMachineEnabled(): boolean {
    if (!this.isEnterpriseMode()) return true;
    if (this.enterprisePolicyOverride !== null) return this.enterprisePolicyOverride;
    const raw = this.getEnv().OUTCOMEGO_ENTERPRISE_ALLOW_HOST_MACHINE?.trim().toLowerCase();
    if (raw === "false" || raw === "0" || raw === "no" || raw === "off") return false;
    return true;
  }

  /**
   * Programmatically updates the enterprise HostMachine policy toggle (e.g. from Hub 004/002 policy sync).
   * Disabling immediately disconnects all active HostMachine relay sessions.
   */
  async setEnterpriseHostMachinePolicy(enabled: boolean | null, actorUserId?: string | null): Promise<void> {
    this.enterprisePolicyOverride = enabled;
    if (enabled === false && this.isEnterpriseMode()) {
      const machines = await this.prisma.hostMachine.findMany({ select: { machineId: true } });
      for (const machine of machines) {
        this.onRevoke(machine.machineId);
      }
      await this.prisma
        .$transaction((tx) =>
          appendSegmentedAuditEvent(
            tx,
            "env.host_machine_policy_disabled",
            null,
            sanitizeExecutionAuditPayload({
              reasonCode: "env_host_machine_unauthorized",
              disconnectedMachineCount: machines.length,
            }),
            { actorUserId: actorUserId ?? getServerSpaceConfig(this.getEnv()).enterpriseOwnerUserId }
          )
        )
        .catch(() => undefined);
    }
  }

  async createGrant(input: CreateHostMachineGrantInput): Promise<HostMachineGrantView> {
    const space = getServerSpaceConfig(this.getEnv());
    if (space.spaceKind === "enterprise" && !this.isEnterpriseHostMachineEnabled()) {
      throw new ApiError(
        403,
        "env_host_machine_unauthorized",
        "Enterprise policy disables controlled host machine access"
      );
    }

    if (!input.machineId || typeof input.machineId !== "string") {
      throw new ApiError(400, "invalid_request", "machineId is required");
    }
    if (!VALID_SCOPE_TYPES.has(input.scopeType)) {
      throw new ApiError(400, "invalid_request", "scopeType must be 'task' or 'bot'");
    }
    if (!input.scopeId || typeof input.scopeId !== "string" || !input.scopeId.trim()) {
      throw new ApiError(400, "invalid_request", "scopeId is required");
    }
    const capabilities = Array.isArray(input.allowedCapabilities)
      ? [...new Set(input.allowedCapabilities.map((c) => c.trim()).filter(Boolean))]
      : [];
    if (capabilities.length === 0) {
      throw new ApiError(
        400,
        "invalid_request",
        "allowedCapabilities must contain at least one explicit capability"
      );
    }

    const ownerUserId =
      input.ownerUserId?.trim() ||
      (space.spaceKind === "enterprise" ? space.enterpriseOwnerUserId : null) ||
      "local";

    if (
      space.spaceKind === "enterprise" &&
      space.enterpriseOwnerUserId &&
      ownerUserId !== space.enterpriseOwnerUserId
    ) {
      throw new ApiError(
        403,
        "env_host_machine_unauthorized",
        "Host machine grant owner does not match current enterprise employee"
      );
    }

    const machine = await this.prisma.hostMachine.findUnique({
      where: { machineId: input.machineId },
    });
    if (!machine || !machine.enabled) {
      throw new ApiError(
        403,
        "env_host_machine_unauthorized",
        "Host machine is missing or disabled"
      );
    }

    const expiresAt =
      input.expiresAt === undefined || input.expiresAt === null
        ? null
        : input.expiresAt instanceof Date
          ? input.expiresAt
          : new Date(input.expiresAt);
    if (expiresAt && Number.isNaN(expiresAt.getTime())) {
      throw new ApiError(400, "invalid_request", "Invalid expiresAt timestamp");
    }

    const created = await this.prisma.$transaction(async (tx) => {
      const grant = await tx.hostMachineGrant.create({
        data: {
          machineId: input.machineId,
          ownerUserId,
          scopeType: input.scopeType,
          scopeId: input.scopeId.trim(),
          allowedCapabilities: capabilities,
          allowBrowserEgress: input.allowBrowserEgress === true,
          expiresAt,
        },
      });
      await appendSegmentedAuditEvent(
        tx,
        "env.host_machine_grant_created",
        grant.id,
        sanitizeExecutionAuditPayload({
          grantId: grant.id,
          machineId: grant.machineId,
          scopeType: grant.scopeType,
          scopeId: grant.scopeId,
          allowedCapabilities: grant.allowedCapabilities,
          allowBrowserEgress: grant.allowBrowserEgress,
          expiresAt: grant.expiresAt ? grant.expiresAt.toISOString() : null,
        }),
        { actorUserId: input.actorUserId ?? ownerUserId }
      );
      return grant;
    });

    return toGrantView(created);
  }

  async listGrants(
    filter: { machineId?: string; ownerUserId?: string; includeRevoked?: boolean } = {}
  ): Promise<HostMachineGrantView[]> {
    const space = getServerSpaceConfig(this.getEnv());
    const effectiveOwner =
      filter.ownerUserId ??
      (space.spaceKind === "enterprise" ? space.enterpriseOwnerUserId ?? undefined : undefined);

    const rows = await this.prisma.hostMachineGrant.findMany({
      where: {
        ...(filter.machineId ? { machineId: filter.machineId } : {}),
        ...(effectiveOwner ? { ownerUserId: effectiveOwner } : {}),
        ...(filter.includeRevoked ? {} : { revokedAt: null }),
      },
      orderBy: { createdAt: "desc" },
    });
    return rows.map(toGrantView);
  }

  async revokeGrant(grantId: string, actorUserId?: string | null): Promise<HostMachineGrantView> {
    const existing = await this.prisma.hostMachineGrant.findUnique({
      where: { id: grantId },
    });
    if (!existing) {
      throw new ApiError(404, "host_machine_grant_not_found", "Host machine grant not found");
    }

    const space = getServerSpaceConfig(this.getEnv());
    if (
      space.spaceKind === "enterprise" &&
      space.enterpriseOwnerUserId &&
      existing.ownerUserId !== space.enterpriseOwnerUserId
    ) {
      throw new ApiError(
        403,
        "env_host_machine_unauthorized",
        "Cannot revoke another employee's host machine grant"
      );
    }

    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      const row = existing.revokedAt
        ? existing
        : await tx.hostMachineGrant.update({
            where: { id: grantId },
            data: { revokedAt: now },
          });
      await appendSegmentedAuditEvent(
        tx,
        "env.host_machine_grant_revoked",
        row.id,
        sanitizeExecutionAuditPayload({
          grantId: row.id,
          machineId: row.machineId,
          scopeType: row.scopeType,
          scopeId: row.scopeId,
          reasonCode: "env_host_machine_unauthorized",
        }),
        { actorUserId: actorUserId ?? row.ownerUserId }
      );
      return row;
    });

    // Immediately terminate active relay & browser-network sessions for this machine.
    this.onRevoke(updated.machineId);
    return toGrantView(updated);
  }

  async revokeAllForMachine(
    machineId: string,
    reason = "machine_disabled",
    actorUserId?: string | null
  ): Promise<number> {
    const now = new Date();
    const updated = await this.prisma.$transaction(async (tx) => {
      const result = await tx.hostMachineGrant.updateMany({
        where: { machineId, revokedAt: null },
        data: { revokedAt: now },
      });
      if (result.count > 0) {
        await appendSegmentedAuditEvent(
          tx,
          "env.host_machine_grants_revoked",
          null,
          sanitizeExecutionAuditPayload({
            machineId,
            revokedCount: result.count,
            reason,
            reasonCode: "env_host_machine_unauthorized",
          }),
          { actorUserId: actorUserId ?? getServerSpaceConfig(this.getEnv()).enterpriseOwnerUserId }
        );
      }
      return result.count;
    });
    this.onRevoke(machineId);
    return updated;
  }

  async revokeAllForOwner(
    ownerUserId: string,
    reason = "lifecycle_frozen",
    actorUserId?: string | null
  ): Promise<{ revokedCount: number; machineIds: string[] }> {
    const now = new Date();
    const active = await this.prisma.hostMachineGrant.findMany({
      where: { ownerUserId, revokedAt: null },
      select: { machineId: true },
    });
    const machineIds = [...new Set(active.map((g) => g.machineId))];
    const revokedCount = await this.prisma.$transaction(async (tx) => {
      const result = await tx.hostMachineGrant.updateMany({
        where: { ownerUserId, revokedAt: null },
        data: { revokedAt: now },
      });
      if (result.count > 0) {
        await appendSegmentedAuditEvent(
          tx,
          "env.host_machine_owner_grants_revoked",
          null,
          sanitizeExecutionAuditPayload({
            ownerUserId,
            machineIds,
            revokedCount: result.count,
            reason,
            reasonCode: "env_host_machine_unauthorized",
          }),
          { actorUserId: actorUserId ?? ownerUserId }
        );
      }
      return result.count;
    });
    for (const machineId of machineIds) {
      this.onRevoke(machineId);
    }
    return { revokedCount, machineIds };
  }

  /**
   * Enforces scoped HostMachine authorization in enterprise mode:
   * 1. Enterprise policy must allow HostMachine access.
   * 2. HostMachine must exist and have `enabled === true`.
   * 3. An active, non-expired, non-revoked `HostMachineGrant` must match
   *    `(machineId, ownerUserId, scopeType, scopeId)` and include `capability`.
   * Personal mode is untouched and always returns `{ authorized: true, grant: null }`.
   */
  async assertAuthorized(
    input: AssertHostMachineAuthorizedInput
  ): Promise<{ authorized: true; grant: HostMachineGrantView | null }> {
    const space = getServerSpaceConfig(this.getEnv());
    if (space.spaceKind !== "enterprise") {
      return { authorized: true, grant: null };
    }

    const reject = async (message: string, details: Record<string, unknown> = {}): Promise<never> => {
      await this.prisma
        .$transaction((tx) =>
          appendSegmentedAuditEvent(
            tx,
            "env.host_machine_unauthorized",
            null,
            sanitizeExecutionAuditPayload({
              machineId: input.machineId,
              scopeType: input.scopeType ?? null,
              scopeId: input.scopeId ?? null,
              capability: input.capability,
              reasonCode: "env_host_machine_unauthorized",
              ...details,
            }),
            { actorUserId: input.ownerUserId ?? space.enterpriseOwnerUserId }
          )
        )
        .catch(() => undefined);
      throw new ApiError(403, "env_host_machine_unauthorized", message, details);
    };

    if (!this.isEnterpriseHostMachineEnabled()) {
      await reject("Enterprise policy disables controlled host machine access", {
        policyDisabled: true,
      });
    }

    const machine = await this.prisma.hostMachine.findUnique({
      where: { machineId: input.machineId },
    });
    if (!machine || !machine.enabled) {
      await reject("Host machine is disabled or not registered", {
        machineEnabled: Boolean(machine?.enabled),
      });
    }

    const expectedOwner = space.enterpriseOwnerUserId;
    const effectiveOwner = input.ownerUserId?.trim() || expectedOwner || "";
    if (!effectiveOwner || (expectedOwner && effectiveOwner !== expectedOwner)) {
      await reject("Host machine owner does not match current enterprise employee");
    }

    if (!input.scopeType || !VALID_SCOPE_TYPES.has(input.scopeType) || !input.scopeId?.trim()) {
      await reject(
        "Enterprise host machine invocation requires an explicit scopeType and scopeId grant"
      );
    }

    const now = input.now ?? new Date();
    const matchingGrants = await this.prisma.hostMachineGrant.findMany({
      where: {
        machineId: input.machineId,
        ownerUserId: effectiveOwner,
        scopeType: input.scopeType!,
        scopeId: input.scopeId!.trim(),
        revokedAt: null,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      orderBy: { createdAt: "desc" },
    });

    const grant = matchingGrants.find((candidate) =>
      candidate.allowedCapabilities.includes(input.capability)
    );
    if (!grant) {
      await reject(
        `No active host machine grant authorizes capability '${input.capability}' on machine ${input.machineId} for ${input.scopeType}:${input.scopeId}`
      );
    }

    return { authorized: true, grant: toGrantView(grant!) };
  }

  /**
   * Anti-diffusion guard for BrowserNetworkService:
   * - In personal mode: returns `true` (zero regression).
   * - In enterprise mode:
   *   - ALWAYS returns `false` for high-isolation or dedicated computers (`isolationRank > 0` or `role === "dedicated"`).
   *   - For non-high-isolation computers, returns `true` ONLY if enterprise policy allows host machines
   *     AND there is an active, non-expired, non-revoked `HostMachineGrant` for `machineId` with
   *     `allowBrowserEgress === true`.
   */
  async canUseAsBrowserEgress(
    machineId: string,
    computerId?: string | null
  ): Promise<boolean> {
    const space = getServerSpaceConfig(this.getEnv());
    if (space.spaceKind !== "enterprise") return true;
    if (!this.isEnterpriseHostMachineEnabled()) return false;

    if (computerId) {
      const target = await this.prisma.computer.findUnique({
        where: { id: computerId },
        select: { role: true, isolationRank: true, lifecycleState: true },
      });
      if (!target || target.isolationRank > 0 || target.role === "dedicated") {
        return false;
      }
    }

    const machine = await this.prisma.hostMachine.findUnique({
      where: { machineId },
      select: { enabled: true },
    });
    if (!machine?.enabled) return false;

    const now = new Date();
    const grant = await this.prisma.hostMachineGrant.findFirst({
      where: {
        machineId,
        ...(space.enterpriseOwnerUserId ? { ownerUserId: space.enterpriseOwnerUserId } : {}),
        allowBrowserEgress: true,
        revokedAt: null,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      select: { id: true },
    });
    return Boolean(grant);
  }
}
