import {
  ApiError,
  type EnterpriseChannelMemberRole,
  type EnterpriseDirectoryEntry,
} from "@outcomego/contracts";
import type { Prisma, PrismaClient } from "@outcomego/db";
import { getServerSpaceConfig } from "../space-mode";
import {
  type EnterpriseHubCollabGateway,
  type HubChannelMessageItem,
  type HubChannelPermissions,
  type HubEnterpriseChannelSummary,
  sanitizeDirectoryEntry,
} from "./enterprise-hub-collab-client";
import { appendEvent, metadataRecord, toJson } from "./service-utils";

export interface EnterpriseCollabActor {
  userId: string;
  role?: EnterpriseChannelMemberRole | string | null;
  bearerToken?: string | null;
}

export interface EnterpriseChannelProjectionView {
  channelId: string;
  hubChannelId: string;
  enterpriseId: string;
  projectId: string | null;
  name: string;
  description: string;
  memberRole: EnterpriseChannelMemberRole;
  permissions: HubChannelPermissions;
  lastSyncedSequence: string;
  historyVisibleFromSeq: string;
  archivedAt: string | null;
  revoked: boolean;
}

export interface EnterpriseChannelSyncResult {
  channel: EnterpriseChannelProjectionView;
  syncedCount: number;
  skippedDuplicateCount: number;
  skippedHistoryFloorCount: number;
  lastSyncedSequence: string;
  revoked: boolean;
  revokedReason: string | null;
}

const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

const parseSequence = (value: string | number | bigint | null | undefined): bigint => {
  if (typeof value === "bigint") return value >= 0n ? value : 0n;
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return BigInt(Math.trunc(value));
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return BigInt(value.trim());
  }
  return 0n;
};

const normalizePermissions = (value: unknown): HubChannelPermissions => {
  const record = metadataRecord(value);
  return {
    ...record,
    canPost: record.canPost === undefined ? true : Boolean(record.canPost),
    canDelegate: record.canDelegate === undefined ? true : Boolean(record.canDelegate),
    canForward: record.canForward === undefined ? true : Boolean(record.canForward),
    revoked: Boolean(record.revoked),
    revokedReason: typeof record.revokedReason === "string" ? record.revokedReason : null,
  };
};

const normalizeRole = (value: string | null | undefined): EnterpriseChannelMemberRole =>
  value === "project_owner" || value === "guest" ? value : "member";

const toProjectionView = (
  channel: { id: string; name: string; description: string; archivedAt: Date | null },
  binding: {
    hubChannelId: string;
    enterpriseId: string;
    projectId: string | null;
    memberRole: string;
    permissions: Prisma.JsonValue;
    lastSyncedSequence: bigint;
    historyVisibleFromSeq: bigint;
  }
): EnterpriseChannelProjectionView => {
  const permissions = normalizePermissions(binding.permissions);
  return {
    channelId: channel.id,
    hubChannelId: binding.hubChannelId,
    enterpriseId: binding.enterpriseId,
    projectId: binding.projectId,
    name: channel.name,
    description: channel.description,
    memberRole: normalizeRole(binding.memberRole),
    permissions,
    lastSyncedSequence: binding.lastSyncedSequence.toString(),
    historyVisibleFromSeq: binding.historyVisibleFromSeq.toString(),
    archivedAt: channel.archivedAt ? channel.archivedAt.toISOString() : null,
    revoked: Boolean(permissions.revoked) || channel.archivedAt !== null,
  };
};

const sanitizeChannelMessageMetadata = (
  raw: Record<string, unknown> | undefined
): Record<string, unknown> => {
  if (!raw) return {};
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    const lower = key.toLowerCase();
    // Never expose remote bot IDs, direct-DM targets, or private credentials in channel metadata.
    if (
      lower.includes("botid") ||
      lower.includes("dmchannel") ||
      lower.includes("conversationid") ||
      lower.includes("secret") ||
      lower.includes("password") ||
      lower.includes("token")
    ) {
      continue;
    }
    result[key] = value;
  }
  return result;
};

/**
 * Manages enterprise directory proxying and local `enterprise_channel` projections.
 * Strictly disabled in personal mode; never creates `ChannelRound` or triggers remote bots.
 */
export class EnterpriseChannelService {
  private readonly getEnv: () => NodeJS.ProcessEnv;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly hubClient: EnterpriseHubCollabGateway | null,
    options: { env?: () => NodeJS.ProcessEnv } = {}
  ) {
    this.getEnv = options.env ?? (() => process.env);
  }

  private requireEnterprise(): { enterpriseId: string; hubClient: EnterpriseHubCollabGateway } {
    const config = getServerSpaceConfig(this.getEnv());
    if (config.spaceKind !== "enterprise") {
      throw new ApiError(
        403,
        "enterprise_collab_disabled",
        "Enterprise directory and channels are disabled in personal space"
      );
    }
    if (!config.enterpriseId || !this.hubClient) {
      throw new ApiError(
        503,
        "hub_unreachable_fail_closed",
        "Enterprise Hub collaboration gateway is unavailable"
      );
    }
    return { enterpriseId: config.enterpriseId, hubClient: this.hubClient };
  }

  /**
   * Proxies Hub 005 visible enterprise directory.
   * - Never exposes remote `botId` or direct-DM control channels (`controllableBot: false`).
   * - Blocks guest full-directory search with `403 guest_action_forbidden`.
   */
  async listDirectory(
    actor: EnterpriseCollabActor,
    query: { projectId?: string | null; query?: string | null } = {}
  ): Promise<{ entries: EnterpriseDirectoryEntry[]; policyState?: string }> {
    const { hubClient } = this.requireEnterprise();
    if (!actor.userId?.trim()) {
      throw new ApiError(401, "unauthorized", "Enterprise user identity is required");
    }

    const projectId = query.projectId?.trim() || null;
    const isGuest = await this.isGuestActor(actor, projectId);
    if (isGuest && !projectId) {
      throw new ApiError(
        403,
        "guest_action_forbidden",
        "External guests cannot search the full enterprise directory"
      );
    }

    const response = await hubClient.listDirectory(
      { projectId, query: query.query?.trim() || null },
      {
        actorUserId: actor.userId,
        actorRole: isGuest ? "guest" : actor.role ?? null,
        bearerToken: actor.bearerToken,
      }
    );

    const entries = response.entries.map((entry) => {
      const sanitized = sanitizeDirectoryEntry(entry as unknown as Record<string, unknown>);
      return isGuest ? { ...sanitized, delegatable: false, controllableBot: false as const } : sanitized;
    });
    return { entries, policyState: response.policyState };
  }

  /** Lists locally projected enterprise channels (optionally refreshing metadata from Hub). */
  async listChannels(
    actor: EnterpriseCollabActor,
    options: { projectId?: string | null; refresh?: boolean } = {}
  ): Promise<EnterpriseChannelProjectionView[]> {
    const { enterpriseId, hubClient } = this.requireEnterprise();
    if (!actor.userId?.trim()) {
      throw new ApiError(401, "unauthorized", "Enterprise user identity is required");
    }

    if (options.refresh) {
      const remote = await hubClient.listChannels(
        { projectId: options.projectId ?? null },
        { actorUserId: actor.userId, actorRole: actor.role ?? null, bearerToken: actor.bearerToken }
      );
      for (const summary of remote.channels) {
        await this.upsertChannelProjection(enterpriseId, summary);
      }
    }

    const bindings = await this.prisma.enterpriseChannelBinding.findMany({
      where: {
        enterpriseId,
        ...(options.projectId ? { projectId: options.projectId } : {}),
      },
      include: {
        channel: {
          select: { id: true, name: true, description: true, archivedAt: true },
        },
      },
      orderBy: { updatedAt: "desc" },
    });

    return bindings.map((binding) => toProjectionView(binding.channel, binding));
  }

  /**
   * Synchronizes an enterprise channel incrementally using `lastSyncedSequence`.
   * - Inserts messages idempotently via `@@unique([channelId, clientId])` (`hubmsg:<hubMessageId>`).
   * - Respects `historyVisibleFromSeq` floor.
   * - Never creates `ChannelMember`, `ChannelRound`, or wakes any Bot.
   * - Truncates/seals the channel immediately on membership removal or revocation.
   */
  async syncChannel(
    hubChannelId: string,
    actor: EnterpriseCollabActor,
    options: { limit?: number } = {}
  ): Promise<EnterpriseChannelSyncResult> {
    const { enterpriseId, hubClient } = this.requireEnterprise();
    const normalizedHubChannelId = hubChannelId.trim();
    if (!normalizedHubChannelId) {
      throw new ApiError(400, "invalid_request", "hubChannelId is required");
    }

    const existingBinding = await this.prisma.enterpriseChannelBinding.findUnique({
      where: { hubChannelId: normalizedHubChannelId },
      include: { channel: true },
    });

    if (existingBinding) {
      const perms = normalizePermissions(existingBinding.permissions);
      if (perms.revoked || existingBinding.channel.archivedAt) {
        return {
          channel: toProjectionView(existingBinding.channel, existingBinding),
          syncedCount: 0,
          skippedDuplicateCount: 0,
          skippedHistoryFloorCount: 0,
          lastSyncedSequence: existingBinding.lastSyncedSequence.toString(),
          revoked: true,
          revokedReason: perms.revokedReason ?? "membership_revoked",
        };
      }
    }

    const afterSequence = existingBinding ? existingBinding.lastSyncedSequence.toString() : "0";
    let syncResponse;
    try {
      syncResponse = await hubClient.syncChannelMessages(
        {
          hubChannelId: normalizedHubChannelId,
          afterSequence,
          limit: options.limit,
        },
        {
          actorUserId: actor.userId,
          actorRole: actor.role ?? null,
          bearerToken: actor.bearerToken,
        }
      );
    } catch (error) {
      if (error instanceof ApiError && error.code === "delegation_revoked") {
        if (existingBinding) {
          const truncated = await this.truncateBinding(
            normalizedHubChannelId,
            "membership_revoked",
            actor.userId
          );
          if (truncated) {
            return {
              channel: truncated,
              syncedCount: 0,
              skippedDuplicateCount: 0,
              skippedHistoryFloorCount: 0,
              lastSyncedSequence: truncated.lastSyncedSequence,
              revoked: true,
              revokedReason: "membership_revoked",
            };
          }
        }
      }
      throw error;
    }

    // Immediate truncation on leave or revocation reported by Hub.
    if (!syncResponse.membershipActive || syncResponse.channel.membershipActive === false) {
      const reason = syncResponse.revokedReason ?? syncResponse.channel.revokedReason ?? "membership_revoked";
      const truncated = await this.truncateBinding(
        normalizedHubChannelId,
        reason,
        actor.userId,
        syncResponse.channel
      );
      return {
        channel: truncated!,
        syncedCount: 0,
        skippedDuplicateCount: 0,
        skippedHistoryFloorCount: 0,
        lastSyncedSequence: truncated!.lastSyncedSequence,
        revoked: true,
        revokedReason: reason,
      };
    }

    return this.prisma.$transaction(async (tx) => {
      const projected = await this.upsertChannelProjectionInTx(tx, enterpriseId, syncResponse.channel);
      const historyFloor =
        projected.binding.historyVisibleFromSeq > parseSequence(syncResponse.channel.historyVisibleFromSeq)
          ? projected.binding.historyVisibleFromSeq
          : parseSequence(syncResponse.channel.historyVisibleFromSeq);

      let maxSeq = projected.binding.lastSyncedSequence;
      let syncedCount = 0;
      let skippedDuplicateCount = 0;
      let skippedHistoryFloorCount = 0;

      const sortedMessages = [...syncResponse.messages].sort((a, b) => {
        const diff = parseSequence(a.hubSequence) - parseSequence(b.hubSequence);
        return diff < 0n ? -1 : diff > 0n ? 1 : 0;
      });

      for (const msg of sortedMessages) {
        const msgSeq = parseSequence(msg.hubSequence);
        if (msgSeq < historyFloor) {
          skippedHistoryFloorCount += 1;
          if (msgSeq > maxSeq) maxSeq = msgSeq;
          continue;
        }
        const inserted = await this.insertProjectedMessageInTx(tx, projected.channel.id, msg);
        if (inserted) syncedCount += 1;
        else skippedDuplicateCount += 1;
        if (msgSeq > maxSeq) maxSeq = msgSeq;
      }

      const remoteNext = parseSequence(syncResponse.nextSequence);
      if (remoteNext > maxSeq) maxSeq = remoteNext;

      const updatedBinding = await tx.enterpriseChannelBinding.update({
        where: { id: projected.binding.id },
        data: {
          lastSyncedSequence: maxSeq,
          historyVisibleFromSeq: historyFloor,
          memberRole: normalizeRole(syncResponse.channel.memberRole),
          permissions: toJson(normalizePermissions(syncResponse.channel.permissions)),
        },
      });

      if (syncedCount > 0) {
        await tx.channel.update({
          where: { id: projected.channel.id },
          data: { updatedAt: new Date() },
        });
        await appendEvent(tx, "enterprise.channel.synced", projected.channel.id, {
          channelId: projected.channel.id,
          hubChannelId: normalizedHubChannelId,
          syncedCount,
          lastSyncedSequence: maxSeq.toString(),
        });
      }

      return {
        channel: toProjectionView(projected.channel, updatedBinding),
        syncedCount,
        skippedDuplicateCount,
        skippedHistoryFloorCount,
        lastSyncedSequence: maxSeq.toString(),
        revoked: false,
        revokedReason: null,
      };
    });
  }

  /**
   * Sends a message into a projected enterprise channel via Hub 005.
   * Strictly forbids creating local `ChannelRound` or triggering any remote Bot.
   */
  async postMessage(
    channelIdOrHubId: string,
    input: { clientId: string; content: string; metadata?: Record<string, unknown> },
    actor: EnterpriseCollabActor
  ): Promise<{
    channelId: string;
    hubChannelId: string;
    messageId: string;
    hubMessageId: string;
    hubSequence: string;
  }> {
    const { enterpriseId, hubClient } = this.requireEnterprise();
    if (!actor.userId?.trim()) {
      throw new ApiError(401, "unauthorized", "Enterprise user identity is required");
    }
    const content = input.content?.trim() ?? "";
    const clientId = input.clientId?.trim() ?? "";
    if (!content) {
      throw new ApiError(400, "invalid_request", "Message content is required");
    }
    if (clientId.length < 4 || clientId.length > 120) {
      throw new ApiError(400, "invalid_request", "Valid clientId is required");
    }

    const binding = await this.findBinding(enterpriseId, channelIdOrHubId);
    if (!binding) {
      throw new ApiError(404, "channel_not_found", "Enterprise channel binding not found");
    }
    const permissions = normalizePermissions(binding.permissions);
    if (permissions.revoked || binding.channel.archivedAt) {
      throw new ApiError(
        403,
        "delegation_revoked",
        "Enterprise channel membership has been revoked or archived"
      );
    }
    if (
      (normalizeRole(binding.memberRole) === "guest" || actor.role === "guest") &&
      permissions.canPost === false
    ) {
      throw new ApiError(
        403,
        "guest_action_forbidden",
        "Guest members do not have permission to post in this enterprise channel"
      );
    }

    const hubMessage = await hubClient.postChannelMessage(
      {
        hubChannelId: binding.hubChannelId,
        clientId,
        content,
        metadata: sanitizeChannelMessageMetadata(input.metadata),
      },
      {
        actorUserId: actor.userId,
        actorRole: binding.memberRole,
        bearerToken: actor.bearerToken,
      }
    );

    return this.prisma.$transaction(async (tx) => {
      const msg = await this.upsertProjectedMessageInTx(tx, binding.channelId, hubMessage);
      const seq = parseSequence(hubMessage.hubSequence);
      if (seq > binding.lastSyncedSequence) {
        await tx.enterpriseChannelBinding.update({
          where: { id: binding.id },
          data: { lastSyncedSequence: seq },
        });
      }
      await tx.channel.update({
        where: { id: binding.channelId },
        data: { updatedAt: new Date() },
      });
      await appendEvent(tx, "channel.message.accepted", msg.id, {
        channelId: binding.channelId,
        messageId: msg.id,
        hubChannelId: binding.hubChannelId,
        hubMessageId: hubMessage.hubMessageId,
        enterpriseChannel: true,
      });
      return {
        channelId: binding.channelId,
        hubChannelId: binding.hubChannelId,
        messageId: msg.id,
        hubMessageId: hubMessage.hubMessageId,
        hubSequence: seq.toString(),
      };
    });
  }

  /** Immediately truncates and archives an enterprise channel binding upon leave or revocation. */
  async truncateBinding(
    hubChannelId: string,
    reason: string,
    actorUserId?: string | null,
    summary?: HubEnterpriseChannelSummary
  ): Promise<EnterpriseChannelProjectionView | null> {
    const config = getServerSpaceConfig(this.getEnv());
    if (config.spaceKind !== "enterprise" || !config.enterpriseId) return null;

    return this.prisma.$transaction(async (tx) => {
      let existing = await tx.enterpriseChannelBinding.findUnique({
        where: { hubChannelId },
        include: { channel: true },
      });
      if (!existing && summary) {
        const created = await this.upsertChannelProjectionInTx(tx, config.enterpriseId!, summary);
        existing = { ...created.binding, channel: created.channel };
      }
      if (!existing) return null;

      const now = new Date();
      const updatedChannel = await tx.channel.update({
        where: { id: existing.channelId },
        data: { archivedAt: existing.channel.archivedAt ?? now },
      });
      const updatedBinding = await tx.enterpriseChannelBinding.update({
        where: { id: existing.id },
        data: {
          permissions: toJson({
            canPost: false,
            canDelegate: false,
            canForward: false,
            revoked: true,
            revokedReason: reason,
          }),
        },
      });
      await appendEvent(tx, "enterprise.channel.revoked", existing.channelId, {
        channelId: existing.channelId,
        hubChannelId,
        reason,
        actorUserId: actorUserId ?? null,
      });
      return toProjectionView(updatedChannel, updatedBinding);
    });
  }

  /** Truncates all projected channels belonging to a project when a member is removed. */
  async truncateProjectChannels(
    enterpriseId: string,
    projectId: string,
    reason: string,
    actorUserId?: string | null
  ): Promise<string[]> {
    const bindings = await this.prisma.enterpriseChannelBinding.findMany({
      where: { enterpriseId, projectId },
      select: { hubChannelId: true },
    });
    const truncatedIds: string[] = [];
    for (const binding of bindings) {
      const result = await this.truncateBinding(binding.hubChannelId, reason, actorUserId);
      if (result) truncatedIds.push(binding.hubChannelId);
    }
    return truncatedIds;
  }

  private async isGuestActor(
    actor: EnterpriseCollabActor,
    projectId: string | null
  ): Promise<boolean> {
    if (actor.role === "guest") return true;
    const config = getServerSpaceConfig(this.getEnv());
    if (!config.enterpriseId) return false;
    const bindings = await this.prisma.enterpriseChannelBinding.findMany({
      where: {
        enterpriseId: config.enterpriseId,
        ...(projectId ? { projectId } : {}),
      },
      select: { memberRole: true },
    });
    return bindings.length > 0 && bindings.every((b) => b.memberRole === "guest");
  }

  private async findBinding(enterpriseId: string, channelIdOrHubId: string) {
    if (UUID_PATTERN.test(channelIdOrHubId)) {
      const byChannelId = await this.prisma.enterpriseChannelBinding.findUnique({
        where: { channelId: channelIdOrHubId },
        include: { channel: true },
      });
      if (byChannelId && byChannelId.enterpriseId === enterpriseId) return byChannelId;
    }
    const byHubId = await this.prisma.enterpriseChannelBinding.findUnique({
      where: { hubChannelId: channelIdOrHubId },
      include: { channel: true },
    });
    if (byHubId && byHubId.enterpriseId === enterpriseId) return byHubId;
    return null;
  }

  private async upsertChannelProjection(
    enterpriseId: string,
    summary: HubEnterpriseChannelSummary
  ) {
    return this.prisma.$transaction((tx) =>
      this.upsertChannelProjectionInTx(tx, enterpriseId, summary)
    );
  }

  private async upsertChannelProjectionInTx(
    tx: Prisma.TransactionClient,
    enterpriseId: string,
    summary: HubEnterpriseChannelSummary
  ) {
    const existing = await tx.enterpriseChannelBinding.findUnique({
      where: { hubChannelId: summary.hubChannelId },
      include: { channel: true },
    });
    const historyFloor = parseSequence(summary.historyVisibleFromSeq);
    const permissions = normalizePermissions(summary.permissions);
    const memberRole = normalizeRole(summary.memberRole);

    if (existing) {
      const channel = await tx.channel.update({
        where: { id: existing.channelId },
        data: {
          name: summary.name || existing.channel.name,
          description: summary.description ?? existing.channel.description,
        },
      });
      const binding = await tx.enterpriseChannelBinding.update({
        where: { id: existing.id },
        data: {
          projectId: summary.projectId ?? existing.projectId,
          memberRole,
          permissions: toJson(permissions),
          historyVisibleFromSeq:
            historyFloor > existing.historyVisibleFromSeq
              ? historyFloor
              : existing.historyVisibleFromSeq,
        },
      });
      return { channel, binding };
    }

    const directKey = `enterprise_channel:${summary.hubChannelId}`;
    const channel = await tx.channel.create({
      data: {
        kind: "enterprise_channel",
        name: summary.name || summary.hubChannelId,
        description: summary.description ?? "",
        directKey,
      },
    });
    const binding = await tx.enterpriseChannelBinding.create({
      data: {
        channelId: channel.id,
        enterpriseId,
        hubChannelId: summary.hubChannelId,
        projectId: summary.projectId ?? null,
        lastSyncedSequence: 0n,
        historyVisibleFromSeq: historyFloor,
        memberRole,
        permissions: toJson(permissions),
      },
    });
    return { channel, binding };
  }

  private async insertProjectedMessageInTx(
    tx: Prisma.TransactionClient,
    channelId: string,
    msg: HubChannelMessageItem
  ): Promise<boolean> {
    const clientId = `hubmsg:${msg.hubMessageId}`;
    const existing = await tx.channelMessage.findUnique({
      where: { channelId_clientId: { channelId, clientId } },
      select: { id: true },
    });
    if (existing) return false;

    const seq = parseSequence(msg.hubSequence);
    await tx.channelMessage.create({
      data: {
        channelId,
        clientId,
        sender: msg.senderKind === "system" ? "system" : "user",
        senderBotId: null,
        content: msg.content,
        metadata: toJson({
          type: "enterprise_channel_message",
          hubMessageId: msg.hubMessageId,
          hubSequence: seq.toString(),
          senderUserId: msg.senderUserId,
          senderDisplayName: msg.senderDisplayName,
          ...sanitizeChannelMessageMetadata(msg.metadata),
        }),
        ...(msg.createdAt && Number.isFinite(Date.parse(msg.createdAt))
          ? { createdAt: new Date(msg.createdAt) }
          : {}),
      },
    });
    return true;
  }

  private async upsertProjectedMessageInTx(
    tx: Prisma.TransactionClient,
    channelId: string,
    msg: HubChannelMessageItem
  ) {
    const clientId = `hubmsg:${msg.hubMessageId}`;
    const existing = await tx.channelMessage.findUnique({
      where: { channelId_clientId: { channelId, clientId } },
    });
    if (existing) return existing;

    const seq = parseSequence(msg.hubSequence);
    return tx.channelMessage.create({
      data: {
        channelId,
        clientId,
        sender: msg.senderKind === "system" ? "system" : "user",
        senderBotId: null,
        content: msg.content,
        metadata: toJson({
          type: "enterprise_channel_message",
          hubMessageId: msg.hubMessageId,
          hubSequence: seq.toString(),
          senderUserId: msg.senderUserId,
          senderDisplayName: msg.senderDisplayName,
          ...sanitizeChannelMessageMetadata(msg.metadata),
        }),
        ...(msg.createdAt && Number.isFinite(Date.parse(msg.createdAt))
          ? { createdAt: new Date(msg.createdAt) }
          : {}),
      },
    });
  }
}
