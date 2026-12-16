import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { ApiError } from "@outcomego/contracts";
import {
  MACHINE_CAPABILITY_LABELS,
  MACHINE_JOB_KINDS,
  findSensitivePayloadKey,
  humanLabelForTool,
  isMachineCapabilityKey,
  parseMachineCapabilities,
  parseMachineReport,
  redactSensitivePayload,
  requiredCapabilityForBridgePath,
  requiredCapabilityForTool,
  type CapabilityAlternative,
  type CapabilityMismatchDetails,
  type DeviceClientPlatform,
  type DeviceClientView,
  type DeviceMismatchView,
  type DevicesView,
  type MachineCapabilityKey,
  type MachineJobKind,
  type MachineJobStatus,
  type MachineJobView,
  type MachineReport,
} from "@outcomego/contracts/machine-capabilities";
import {
  HOST_BRIDGE_PATHS,
  parseHostMachinesResponse,
} from "@outcomego/contracts/service-protocol";
import { Prisma, type PrismaClient } from "@outcomego/db";
import { MachineRelay } from "../machine-relay";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
/** Allowed recipients match the exact handle a send names; emails ignore case. */
export const messagesRecipientKey = (recipient: string) =>
  recipient.includes("@") ? recipient.trim().toLowerCase() : recipient.trim();

export type MachineMessagesState = "ready" | "needs_permission" | "off" | "unavailable";
/** What tools and clients may see of a Mac's Messages state. */
const messagesView = (row: { messagesEnabled: boolean; messagesPermissions: unknown }) => {
  const permissions = row.messagesPermissions as {
    fullDiskAccess?: boolean;
    automation?: string;
    contacts?: string;
  } | null;
  const messages: MachineMessagesState = !permissions
    ? "unavailable"
    : !row.messagesEnabled
      ? "off"
      : permissions.fullDiskAccess
        ? "ready"
        : "needs_permission";
  return {
    messages,
    messagesPermissions: permissions
      ? {
          fullDiskAccess: !!permissions.fullDiskAccess,
          automation: permissions.automation ?? "unknown",
          contacts: permissions.contacts ?? "unknown",
        }
      : null,
  };
};

/** Queued work for an offline node expires instead of waiting forever. */
export const MACHINE_JOB_TTL_MS = 24 * 60 * 60 * 1000;
/** A capability mismatch stays actionable on the devices page for a day. */
export const MACHINE_MISMATCH_TTL_MS = MACHINE_JOB_TTL_MS;
/** A dispatched job with no completion after this long is reclaimed as unknown. */
export const MACHINE_JOB_DISPATCH_TIMEOUT_MS = 30 * 60 * 1000;
/** Bridge bodies larger than this are refused before they are buffered/queued. */
export const MACHINE_BRIDGE_BODY_MAX_BYTES = 1024 * 1024;

const JOB_PATHS: Record<MachineJobKind, string> = {
  shell: HOST_BRIDGE_PATHS.shell,
  read: HOST_BRIDGE_PATHS.read,
  capability: HOST_BRIDGE_PATHS.capabilities,
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Columns a capability report writes; absent report keeps the stored values. */
const reportData = (raw: unknown) => {
  const report: MachineReport | null = parseMachineReport(raw);
  if (!report) return {};
  return {
    platform: report.platform,
    shellKind: report.shellKind,
    appVersion: report.appVersion,
    capabilities: report.capabilities as unknown as Prisma.InputJsonValue,
    capabilitiesUpdatedAt: new Date(),
  };
};

interface MismatchContext {
  kind: MachineJobKind;
  payload: Record<string, unknown>;
  humanLabel: string;
  botId?: string;
  /**
   * False for calls that cannot be replayed later (await-shell, transfers,
   * non-POST): the mismatch is recorded for cancel only, with no stored
   * payload. Defaults to true; a payload with credential-shaped fields is
   * forced non-redispatchable regardless.
   */
  redispatchable?: boolean;
}

/** Stable digest of a job payload, for idempotency-key conflict checks. */
const payloadDigest = (value: unknown): string => {
  const stable = (entry: unknown): unknown => {
    if (Array.isArray(entry)) return entry.map(stable);
    if (isRecord(entry))
      return Object.fromEntries(
        Object.keys(entry)
          .sort()
          .map((key) => [key, stable(entry[key])])
      );
    return entry;
  };
  return hash(JSON.stringify(stable(value)) ?? "null");
};

const isUuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value);

/**
 * Reads a bridge request body from a clone, refusing anything over the cap
 * before it is buffered whole (content-length first, then while streaming).
 */
const readBridgeBody = async (request: Request): Promise<string> => {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MACHINE_BRIDGE_BODY_MAX_BYTES)
    throw new ApiError(
      413,
      "machine_request_large",
      "请求体过大，超过 1MiB 上限，未下发也未排队。"
    );
  const body = request.clone().body;
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > MACHINE_BRIDGE_BODY_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        throw new ApiError(
          413,
          "machine_request_large",
          "请求体过大，超过 1MiB 上限，未下发也未排队。"
        );
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
};

/** The audit-safe subset of a mismatch detail: metadata only, never payload. */
const mismatchDetailMetadata = (detail: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    [
      "machineId",
      "machineLabel",
      "missingCapability",
      "humanLabel",
      "kind",
      "redispatchable",
      "jobId",
      "botId",
      "lastSeenAt",
    ]
      .filter((key) => detail[key] !== undefined)
      .map((key) => [key, detail[key]])
  );

const jobMessage = (status: MachineJobStatus, humanLabel: string): string => {
  switch (status) {
    case "queued":
      return `节点离线，任务「${humanLabel}」已排队，等节点上线后执行；24 小时内未上线则过期不执行。`;
    case "dispatched":
      return `任务「${humanLabel}」已下发到节点，正在执行。`;
    case "completed":
      return `任务「${humanLabel}」已执行完成。`;
    case "failed":
      return `任务「${humanLabel}」执行失败。`;
    case "expired":
      return `任务「${humanLabel}」已过期，未执行。节点 24 小时内未上线，如仍需要请重新派发。`;
    case "unknown":
      return `任务「${humanLabel}」下发后节点断线，结果未知，可能已经执行；不会自动重跑，请先核对再决定是否重派。`;
    case "blocked":
      return `任务「${humanLabel}」因节点不支持所需能力被拦截，未执行；可在设备页改派到有能力的节点或取消，24 小时内未处理将过期。`;
  }
};

export class MachineService {
  onNetworkRevoke: (machineId: string) => void = () => {};
  private readonly dispatching = new Set<string>();
  constructor(
    private readonly db: PrismaClient,
    private readonly token: string,
    private readonly fetcher: typeof fetch = fetch,
    readonly relay = new MachineRelay(),
    private readonly authDisabled = false
  ) {}

  private async audit(
    action: string,
    targetKind: string,
    targetId: string,
    detail: Record<string, unknown>
  ) {
    return this.db.deviceAuditLog.create({
      data: {
        action,
        targetKind,
        targetId,
        detail: redactSensitivePayload(detail) as Prisma.InputJsonValue,
      },
    });
  }

  async list(probe = false) {
    await this.expireJobs();
    const rows = await this.db.hostMachine.findMany({ orderBy: { createdAt: "asc" } });
    return Promise.all(
      rows.map(async (row) => {
        let connected =
          row.transport === "relay"
            ? this.relay.connected(row.machineId) && (await this.sessionValid(row.authSessionId))
            : false;
        if (row.enabled && row.transport === "direct" && probe && row.bridgeUrl)
          try {
            const machine = await this.probe(row.bridgeUrl);
            connected = machine.machineId === row.machineId;
            if (connected)
              Object.assign(
                row,
                await this.db.hostMachine.update({
                  where: { machineId: row.machineId },
                  // An owner's rename is never overwritten by a probe report.
                  data: {
                    ...(row.labelOverridden ? {} : { label: machine.label }),
                    lastSeenAt: new Date(),
                  },
                })
              );
          } catch {
            /* Offline machines remain in the roster. */
          }
        else if (row.transport === "direct" && !probe)
          connected = !!(row.lastSeenAt && Date.now() - row.lastSeenAt.getTime() < 60_000);
        // Never return enrollment credentials or session identifiers to clients/tools.
        return {
          machineId: row.machineId,
          label: row.label,
          bridgeUrl: row.bridgeUrl,
          transport: row.transport,
          enabled: row.enabled,
          revoked: !!row.revokedAt,
          lastSeenAt: row.lastSeenAt,
          connected: row.enabled && connected,
          platform: row.platform,
          shellKind: row.shellKind,
          appVersion: row.appVersion,
          capabilities: parseMachineCapabilities(row.capabilities),
          ...messagesView(row),
        };
      })
    );
  }

  /** The Mac a Messages tool runs on: the one named, else the user's latest source Mac, else the only ready one. */
  async messagesMachine(botId: string, channelId?: string, requested?: string) {
    if (requested !== undefined && (typeof requested !== "string" || requested.length > 128))
      throw new ApiError(400, "machine_context_invalid", "Invalid machineId");
    const machines = (await this.list()).filter((machine) => machine.transport === "relay");
    const usable = machines.filter(
      (machine) =>
        machine.connected && machine.messages !== "off" && machine.messages !== "unavailable"
    );
    const roster = () =>
      machines.length
        ? ` Computers: ${machines.map((machine) => `${machine.label} (${machine.machineId}): ${machine.connected ? `messages ${machine.messages}` : machine.enabled ? "offline" : "disabled"}`).join("; ")}.`
        : "";
    if (requested) {
      const machine = machines.find((row) => row.machineId === requested);
      if (!machine)
        throw new ApiError(
          404,
          "messages_machine_unknown",
          `No computer has machineId ${requested}. Call ListMachines and use one of its machine IDs.${roster()}`
        );
      if (!machine.enabled)
        throw new ApiError(
          409,
          "messages_machine_disabled",
          `${machine.label} is disabled in Settings → Computer, so Messages can't be used there.${roster()}`
        );
      if (!machine.connected)
        throw new ApiError(
          409,
          "messages_machine_offline",
          `${machine.label} is offline: its OutcomeGo desktop app must be open and the Mac awake.${roster()}`
        );
      if (machine.messages === "unavailable")
        throw new ApiError(
          409,
          "messages_machine_unsupported",
          `${machine.label} can't use Messages: it isn't a Mac, or its OutcomeGo app needs an update.`
        );
      if (machine.messages === "off")
        throw new ApiError(
          409,
          "messages_machine_off",
          `Messages is turned off on ${machine.label}. Only the user can turn it on, in that Mac's OutcomeGo Settings → Computer → Messages. Do not retry while it stays off.`
        );
      return { machineId: machine.machineId, label: machine.label };
    }
    const { machineId: preferred } = await this.preferred(botId, channelId);
    const chosen =
      usable.find((machine) => machine.machineId === preferred) ??
      (usable.length === 1 ? usable[0] : undefined);
    if (chosen) return { machineId: chosen.machineId, label: chosen.label };
    if (usable.length > 1)
      throw new ApiError(
        409,
        "messages_machine_ambiguous",
        `Messages is on for more than one connected Mac. Pass machineId to choose one, or ask the user which Mac to use.${roster()}`
      );
    if (machines.some((machine) => machine.connected && machine.messages === "off"))
      throw new ApiError(
        409,
        "messages_machine_off",
        `Messages is turned off on every connected Mac. Only the user can turn it on, in that Mac's OutcomeGo Settings → Computer → Messages. Do not retry while it stays off.${roster()}`
      );
    throw new ApiError(
      409,
      "messages_machine_offline",
      `No Mac with Messages turned on is connected: the OutcomeGo desktop app must be open on a Mac that is awake and online.${roster()}`
    );
  }

  /** Grants a Mac reports; turning Messages on or off there withdraws every send permission. */
  private async reportMessages(machineId: string, raw: unknown) {
    const input = raw as Record<string, unknown> | undefined;
    const permissions =
      input &&
      typeof input === "object" &&
      !Array.isArray(input) &&
      typeof input.enabled === "boolean"
        ? {
            fullDiskAccess: input.fullDiskAccess === true,
            automation: ["granted", "denied", "notAsked"].includes(input.automation as string)
              ? (input.automation as string)
              : "unknown",
            contacts: ["granted", "denied", "notAsked"].includes(input.contacts as string)
              ? (input.contacts as string)
              : "unknown",
          }
        : null;
    const enabled = permissions ? (input as { enabled: boolean }).enabled : false;
    await this.db.$transaction(async (tx) => {
      const row = await tx.hostMachine.findUnique({
        where: { machineId },
        select: { messagesEnabled: true },
      });
      if (!row) return;
      if (row.messagesEnabled !== enabled) {
        await tx.messagesAllowedRecipient.deleteMany({ where: { machineId } });
        await tx.hostMachine.update({
          where: { machineId },
          data: { messagesSendWithoutAsking: false },
        });
      }
      await tx.hostMachine.update({
        where: { machineId },
        data: { messagesEnabled: enabled, messagesPermissions: permissions ?? Prisma.DbNull },
      });
    });
  }

  async messagesSettings(machineId: string) {
    const row = await this.db.hostMachine.findUnique({
      where: { machineId },
      include: { messagesAllowedRecipients: { orderBy: { createdAt: "asc" } } },
    });
    if (!row) throw new ApiError(404, "machine_not_found", "Computer not found");
    return {
      machineId,
      sendWithoutAsking: row.messagesSendWithoutAsking,
      allowedRecipients: row.messagesAllowedRecipients.map(({ recipient, recipientName }) => ({
        recipient,
        recipientName,
      })),
    };
  }

  async updateMessagesSettings(machineId: string, raw: unknown) {
    const input = raw as { sendWithoutAsking?: unknown; removeRecipient?: unknown };
    if (!input || typeof input !== "object")
      throw new ApiError(400, "messages_settings_invalid", "Invalid Messages settings");
    const row = await this.db.hostMachine.findUnique({
      where: { machineId },
      select: { messagesEnabled: true },
    });
    if (!row) throw new ApiError(404, "machine_not_found", "Computer not found");
    if (typeof input.sendWithoutAsking === "boolean") {
      if (input.sendWithoutAsking && !row.messagesEnabled)
        throw new ApiError(409, "messages_off", "Turn on Messages on this Mac first");
      await this.db.hostMachine.update({
        where: { machineId },
        data: { messagesSendWithoutAsking: input.sendWithoutAsking },
      });
    }
    if (typeof input.removeRecipient === "string")
      await this.db.messagesAllowedRecipient.deleteMany({
        where: { machineId, recipient: input.removeRecipient },
      });
    return this.messagesSettings(machineId);
  }

  /** Whether a node is known to have a capability, known to lack it, or never reported. */
  private capabilityState(
    row: {
      capabilities: unknown;
      messagesEnabled: boolean;
      messagesPermissions: unknown;
      platform?: string | null;
    },
    required: MachineCapabilityKey
  ): "yes" | "no" | "unknown" {
    // Defence in depth with the report clamp: rows stored before the clamp
    // (or written by another path) still cannot claim macOS-only abilities
    // on a non-darwin platform.
    if (
      row.platform &&
      row.platform !== "darwin" &&
      (required === "imessage" || required === "contacts" || required === "chromeImport")
    )
      return "no";
    const capabilities = parseMachineCapabilities(row.capabilities);
    if (capabilities) return capabilities[required] ? "yes" : "no";
    // Older apps never report. Shell/files/browser keep their legacy behaviour;
    // Messages-shaped capabilities follow the reported Messages state.
    if (required === "shell" || required === "files" || required === "browser") return "yes";
    return messagesView(row).messages === "unavailable" ? "no" : "yes";
  }

  private async alternativesFor(
    machineId: string,
    required: MachineCapabilityKey
  ): Promise<CapabilityAlternative[]> {
    // Redispatch only ever travels the relay queue, so direct-transport nodes
    // (and nodes whose sign-in session died) are never offered as targets.
    const rows = await this.db.hostMachine.findMany({
      where: { enabled: true, revokedAt: null, transport: "relay" },
      orderBy: { createdAt: "asc" },
    });
    const alternatives: CapabilityAlternative[] = [];
    for (const row of rows) {
      if (row.machineId === machineId) continue;
      if (this.capabilityState(row, required) !== "yes") continue;
      if (!(await this.sessionValid(row.authSessionId))) continue;
      // A node that never reported only counts for Messages-shaped work when
      // Messages is actually on there; capabilityState already encodes that.
      const online = this.relay.connected(row.machineId);
      alternatives.push({ machineId: row.machineId, label: row.label, online });
    }
    return alternatives;
  }

  /**
   * Refuses work a node cannot run, before anything is dispatched. The refusal
   * names the missing capability and the nodes that have it, and is recorded
   * so the devices page can offer redispatch/cancel. The redispatchable
   * payload is held on a blocked HostMachineJob row; the audit detail keeps
   * metadata only (jobId included), never the payload/command/text/path.
   * Repeat refusals for the same machine+capability+task refresh the one
   * open mismatch instead of stacking duplicates.
   */
  async assertCapability(
    machineId: string,
    required: MachineCapabilityKey | null,
    context: MismatchContext
  ) {
    if (!required) return;
    const row = await this.db.hostMachine.findUnique({ where: { machineId } });
    if (!row) return; // Routability checks own the unknown-machine refusal.
    if (this.capabilityState(row, required) === "yes") return;
    const alternatives = await this.alternativesFor(machineId, required);
    // A payload with credential-shaped fields is never stored: redispatching
    // a redacted copy would execute "[redacted]" as the real value.
    const redispatchable =
      context.redispatchable !== false && !findSensitivePayloadKey(context.payload);
    const now = new Date();
    const detail: Record<string, unknown> = {
      machineId,
      machineLabel: row.label,
      missingCapability: required,
      humanLabel: context.humanLabel,
      kind: context.kind,
      redispatchable,
      ...(context.botId ? { botId: context.botId } : {}),
      lastSeenAt: now.toISOString(),
    };
    const existing = (await this.unresolvedMismatches(new Date(), 500)).find(
      ({ detail: open }) =>
        open.machineId === machineId &&
        open.missingCapability === required &&
        open.humanLabel === context.humanLabel
    );
    if (existing) {
      const previousJobId =
        typeof existing.detail.jobId === "string" ? existing.detail.jobId : null;
      let jobId: string | null = null;
      if (redispatchable) {
        const refreshed =
          previousJobId &&
          (await this.db.hostMachineJob.updateMany({
            where: { id: previousJobId, status: "blocked", clearedAt: null },
            data: {
              kind: context.kind,
              payload: context.payload as Prisma.InputJsonValue,
              requiredCapability: required,
              humanLabel: context.humanLabel,
              botId: isUuid(context.botId) ? context.botId : null,
              expiresAt: new Date(now.getTime() + MACHINE_JOB_TTL_MS),
            },
          }));
        if (refreshed && refreshed.count) jobId = previousJobId;
        else jobId = (await this.createBlockedJob(machineId, required, context, now)).id;
      } else if (previousJobId) {
        // The newest refusal cannot be replayed; drop the stored copy too.
        await this.clearBlockedJob(previousJobId, "任务不可改派，存储的副本已清除，未执行。");
      }
      await this.db.deviceAuditLog.update({
        where: { id: existing.log.id },
        data: {
          // Refreshing createdAt is what extends the mismatch TTL.
          createdAt: now,
          detail: { ...detail, ...(jobId ? { jobId } : {}) } as Prisma.InputJsonValue,
        },
      });
    } else {
      const job = redispatchable
        ? await this.createBlockedJob(machineId, required, context, now)
        : null;
      await this.audit("capability-mismatch", "machine", machineId, {
        ...detail,
        ...(job ? { jobId: job.id } : {}),
      });
    }
    const details: CapabilityMismatchDetails = {
      missingCapability: required,
      machineId,
      alternatives,
      redispatchable,
    };
    const where = alternatives.length
      ? `可以改派到：${alternatives.map((alternative) => `${alternative.label}${alternative.online ? "" : "（离线）"}`).join("、")}。`
      : "暂无其他节点具备该能力。";
    throw new ApiError(
      409,
      "capability_mismatch",
      `${row.label} 不支持${MACHINE_CAPABILITY_LABELS[required]}（缺少 ${required} 能力），任务未下发。${where}`,
      details
    );
  }

  /** Holds a refused task's payload for devices-page redispatch (24h). */
  private createBlockedJob(
    machineId: string,
    required: MachineCapabilityKey,
    context: MismatchContext,
    now: Date
  ) {
    return this.db.hostMachineJob.create({
      data: {
        machineId,
        botId: isUuid(context.botId) ? context.botId : null,
        kind: context.kind,
        payload: context.payload as Prisma.InputJsonValue,
        requiredCapability: required,
        idempotencyKey: `mismatch:${randomUUID()}`,
        status: "blocked",
        humanLabel: context.humanLabel,
        expiresAt: new Date(now.getTime() + MACHINE_JOB_TTL_MS),
      },
    });
  }

  /** Atomically retires a blocked job and empties its stored payload. */
  private async clearBlockedJob(jobId: string, error: string): Promise<boolean> {
    const now = new Date();
    const updated = await this.db.hostMachineJob.updateMany({
      where: { id: jobId, status: "blocked" },
      data: {
        status: "expired",
        payload: {} as Prisma.InputJsonValue,
        result: Prisma.DbNull,
        clearedAt: now,
        completedAt: now,
        error,
      },
    });
    return updated.count > 0;
  }

  /** Runs one desktop capability on a connected Mac through its relay channel. */
  async callCapability(
    machineId: string,
    body: Record<string, unknown>,
    signal?: AbortSignal
  ): Promise<Record<string, any>> {
    await this.assertRoutable(machineId);
    await this.assertCapability(machineId, requiredCapabilityForTool(body.tool), {
      kind: "capability",
      payload: body,
      humanLabel: humanLabelForTool(body.tool),
      botId: typeof body.botId === "string" ? body.botId : undefined,
    });
    const response = await this.relay.forward(
      machineId,
      HOST_BRIDGE_PATHS.capabilities,
      new Request(`http://desktop${HOST_BRIDGE_PATHS.capabilities}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      })
    );
    const value = (await response.json().catch(() => ({}))) as Record<string, any>;
    if (!response.ok)
      throw new ApiError(
        502,
        "machine_operation_failed",
        typeof value.error === "string"
          ? value.error
          : `The computer rejected the operation (${response.status})`
      );
    return value;
  }

  /** Whether a send from this Mac to this recipient skips the approval card. */
  async messagesSendAllowed(machineId: string, recipient: string | undefined) {
    const row = await this.db.hostMachine.findUnique({
      where: { machineId },
      select: { messagesEnabled: true, messagesSendWithoutAsking: true },
    });
    if (!row?.messagesEnabled) return false;
    if (row.messagesSendWithoutAsking) return true;
    return (
      !!recipient &&
      !!(await this.db.messagesAllowedRecipient.findUnique({
        where: { machineId_recipient: { machineId, recipient: messagesRecipientKey(recipient) } },
      }))
    );
  }

  async allowMessagesRecipient(
    machineId: string,
    recipient: string,
    recipientName?: string | null
  ) {
    const row = await this.db.hostMachine.findUnique({
      where: { machineId },
      select: { messagesEnabled: true },
    });
    if (!row?.messagesEnabled)
      throw new ApiError(409, "messages_off", "Messages is turned off on this Mac");
    const key = messagesRecipientKey(recipient);
    await this.db.messagesAllowedRecipient.upsert({
      where: { machineId_recipient: { machineId, recipient: key } },
      create: { machineId, recipient: key, recipientName: recipientName ?? null },
      update: { recipientName: recipientName ?? undefined },
    });
  }

  private async sessionValid(id: string | null) {
    if (id === null) return this.authDisabled;
    const session = await this.db.session.findUnique({
      where: { id },
      select: { expiresAt: true },
    });
    return !!session && session.expiresAt > new Date();
  }

  private async probe(bridgeUrl: string) {
    const response = await this.fetcher(`${bridgeUrl}${HOST_BRIDGE_PATHS.machines}`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
      body: "{}",
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok)
      throw new ApiError(
        409,
        "machine_unavailable",
        "The computer did not accept the deployment bridge token. Open its desktop app and check the address."
      );
    const machines = parseHostMachinesResponse(await response.json()).machines;
    if (machines.length !== 1)
      throw new ApiError(
        409,
        "machine_identity_invalid",
        "The endpoint must identify one physical computer"
      );
    return machines[0]!;
  }

  async save(raw: unknown) {
    const input = raw as { bridgeUrl?: unknown };
    if (!input || typeof input.bridgeUrl !== "string")
      throw new ApiError(400, "machine_url_required", "Enter the computer's bridge URL");
    let url: URL;
    try {
      url = new URL(input.bridgeUrl);
    } catch {
      throw new ApiError(400, "machine_url_invalid", "Use an HTTP or HTTPS bridge URL");
    }
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/"
    )
      throw new ApiError(
        400,
        "machine_url_invalid",
        "Use an HTTP or HTTPS origin without credentials, paths or query parameters"
      );
    const machine = await this.probe(url.origin);
    const existing = await this.db.hostMachine.findUnique({
      where: { machineId: machine.machineId },
    });
    if (existing && (existing.transport === "relay" || existing.bridgeUrl !== url.origin))
      throw new ApiError(
        409,
        "machine_identity_conflict",
        "This computer ID already belongs to another connection"
      );
    return this.db.hostMachine.upsert({
      where: { machineId: machine.machineId },
      create: {
        machineId: machine.machineId,
        label: machine.label,
        bridgeUrl: url.origin,
        lastSeenAt: new Date(),
      },
      update: {
        ...(existing?.labelOverridden ? {} : { label: machine.label }),
        lastSeenAt: new Date(),
        enabled: true,
      },
    });
  }

  async enroll(raw: unknown, authSessionId: string | null) {
    const input = raw as { machineId?: unknown; label?: unknown; report?: unknown };
    if (
      !input ||
      typeof input.machineId !== "string" ||
      !/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(input.machineId) ||
      typeof input.label !== "string" ||
      !input.label.trim() ||
      input.label.length > 200
    )
      throw new ApiError(400, "machine_identity_invalid", "Invalid desktop identity");
    if (!(await this.sessionValid(authSessionId)))
      throw new ApiError(401, "unauthorized", "Sign in again to connect this computer");
    const credential = randomBytes(32).toString("base64url");
    await this.db.$transaction(async (tx) => {
      const existing = await tx.hostMachine.findUnique({
        where: { machineId: input.machineId as string },
      });
      if (existing?.revokedAt)
        throw new ApiError(
          403,
          "machine_revoked",
          "This computer was kicked off in Settings → Devices. Enable it there before reconnecting."
        );
      if (existing && (!existing.enabled || existing.transport !== "relay"))
        throw new ApiError(
          403,
          "machine_disabled",
          "This computer is disabled. Enable it in Connected computers before reconnecting."
        );
      const data = {
        transport: "relay",
        credentialHash: hash(credential),
        authSessionId,
        lastSeenAt: null,
        ...reportData(input.report),
      };
      await tx.hostMachine.upsert({
        where: { machineId: input.machineId as string },
        create: { machineId: input.machineId as string, label: (input.label as string).trim(), ...data },
        // An owner's rename survives re-enrollment; only unrenamed nodes
        // follow the label the node reports for itself.
        update: {
          ...(existing?.labelOverridden ? {} : { label: (input.label as string).trim() }),
          ...data,
        },
      });
    });
    this.relay.disconnect(input.machineId);
    this.onNetworkRevoke(input.machineId);
    return { machineId: input.machineId, credential };
  }

  async authenticate(request: Request) {
    const machineId = request.headers.get("x-outcomego-machine-id") ?? "";
    const credential = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
    const row =
      machineId.length <= 128
        ? await this.db.hostMachine.findUnique({ where: { machineId } })
        : null;
    if (
      !row?.enabled ||
      row.revokedAt ||
      row.transport !== "relay" ||
      !row.credentialHash ||
      !credential ||
      !timingSafeEqual(Buffer.from(hash(credential)), Buffer.from(row.credentialHash)) ||
      !(await this.sessionValid(row.authSessionId))
    ) {
      throw new ApiError(
        401,
        "machine_unauthorized",
        "Computer enrollment is no longer authorized"
      );
    }
    return row;
  }

  async assertRoutable(machineId: string) {
    const row = await this.db.hostMachine.findUnique({ where: { machineId } });
    if (
      !row?.enabled ||
      row.revokedAt ||
      row.transport !== "relay" ||
      !(await this.sessionValid(row.authSessionId))
    )
      throw new ApiError(403, "machine_unavailable", "This computer is not available");
  }

  async preferred(botId: string, channelId?: string) {
    if (
      !/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(botId) ||
      (channelId && !/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(channelId))
    )
      throw new ApiError(400, "machine_context_invalid", "Invalid conversation context");
    const latest = await this.db.channelMessage.findFirst({
      where: {
        sender: "user",
        ...(channelId ? { channelId } : {}),
        channel: { archivedAt: null, members: { some: { botId } } },
      },
      orderBy: { sequence: "desc" },
      select: { metadata: true },
    });
    const metadata = latest?.metadata as Record<string, unknown> | undefined;
    const machineId =
      typeof metadata?.sourceMachineId === "string" ? metadata.sourceMachineId : undefined;
    // Keep a disabled/offline choice so routing fails explicitly instead of
    // silently moving a private operation onto another computer.
    return {
      machineId:
        machineId &&
        (await this.db.hostMachine.findUnique({
          where: { machineId },
          select: { machineId: true },
        }))
          ? machineId
          : null,
    };
  }

  async observe(raw: unknown) {
    const input = raw as { machineId?: unknown; connected?: unknown };
    if (typeof input?.machineId !== "string" || typeof input.connected !== "boolean")
      throw new ApiError(400, "machine_observation_invalid", "Invalid computer status");
    await this.db.hostMachine.updateMany({
      where: { machineId: input.machineId, transport: "direct" },
      data: { lastSeenAt: input.connected ? new Date() : null },
    });
    return { updated: true };
  }

  async heartbeat(machineId: string, raw: unknown) {
    const input = raw as { label?: unknown; report?: unknown };
    if (typeof input?.label !== "string" || !input.label.trim() || input.label.length > 200)
      throw new ApiError(400, "machine_identity_invalid", "Invalid desktop status");
    const base = { lastSeenAt: new Date(), ...reportData(input.report) };
    const where = { machineId, enabled: true, revokedAt: null, transport: "relay" };
    // The reported label only lands while the owner has not renamed the node.
    let updated = await this.db.hostMachine.updateMany({
      where: { ...where, labelOverridden: false },
      data: { label: input.label.trim(), ...base },
    });
    if (!updated.count)
      updated = await this.db.hostMachine.updateMany({
        where: { ...where, labelOverridden: true },
        data: base,
      });
    if (updated.count) {
      await this.reportMessages(machineId, (raw as { messages?: unknown }).messages);
      this.kickDispatch(machineId);
    }
  }

  async revokeSession(authSessionId: string) {
    const rows = await this.db.hostMachine.findMany({
      where: { authSessionId },
      select: { machineId: true },
    });
    await this.db.hostMachine.updateMany({
      where: { authSessionId },
      data: { credentialHash: null, lastSeenAt: null },
    });
    for (const row of rows) {
      this.relay.disconnect(row.machineId);
      this.onNetworkRevoke(row.machineId);
    }
  }

  /**
   * Cancels every queued/blocked job for the given machines: a node that was
   * kicked, disabled or session-kicked must not run work queued before the
   * cut, and a blocked payload must not survive to be redispatched later.
   */
  private async cancelQueuedJobs(
    machineIds: string[],
    error: string,
    db: PrismaClient = this.db
  ): Promise<number> {
    if (!machineIds.length) return 0;
    const jobs = await db.hostMachineJob.findMany({
      where: { machineId: { in: machineIds }, status: { in: ["queued", "blocked"] } },
      select: { id: true, machineId: true, humanLabel: true, status: true },
    });
    let cancelled = 0;
    for (const job of jobs) {
      const now = new Date();
      const updated = await db.hostMachineJob.updateMany({
        where: { id: job.id, status: { in: ["queued", "blocked"] } },
        data: {
          status: "expired",
          payload: {} as Prisma.InputJsonValue,
          result: Prisma.DbNull,
          clearedAt: now,
          completedAt: now,
          error,
        },
      });
      if (!updated.count) continue;
      cancelled++;
      await db.deviceAuditLog.create({
        data: {
          action: "job-expired",
          targetKind: "machine",
          targetId: job.machineId,
          detail: {
            jobId: job.id,
            humanLabel: job.humanLabel,
            reason: "cancelled",
          } as Prisma.InputJsonValue,
        },
      });
    }
    return cancelled;
  }

  async setEnabled(machineId: string, enabled: boolean) {
    // Re-enabling is also how a kicked-off node is allowed back in.
    await this.db.hostMachine.update({
      where: { machineId },
      data: {
        enabled,
        ...(enabled ? { revokedAt: null } : { credentialHash: null, lastSeenAt: null }),
      },
    });
    if (!enabled) {
      await this.cancelQueuedJobs(
        [machineId],
        "节点已被禁用，排队任务已取消，未执行。"
      );
      this.relay.disconnect(machineId);
      this.onNetworkRevoke(machineId);
    }
    return { updated: true };
  }

  /** Renames a node from the devices page; the node's own label reports stop winning. */
  async rename(machineId: string, rawLabel: unknown) {
    if (typeof rawLabel !== "string" || !rawLabel.trim() || rawLabel.length > 200)
      throw new ApiError(400, "machine_label_invalid", "Enter a name of at most 200 characters");
    const row = await this.db.hostMachine.findUnique({
      where: { machineId },
      select: { label: true },
    });
    if (!row) throw new ApiError(404, "machine_not_found", "Computer not found");
    const label = rawLabel.trim();
    await this.db.hostMachine.update({
      where: { machineId },
      data: { label, labelOverridden: true },
    });
    await this.audit("rename", "machine", machineId, { from: row.label, to: label });
    return { updated: true, label };
  }

  /** Kicks a node off: its credential dies now and re-enrollment is refused until re-enabled. */
  async revoke(machineId: string) {
    const row = await this.db.hostMachine.findUnique({
      where: { machineId },
      select: { label: true },
    });
    if (!row) throw new ApiError(404, "machine_not_found", "Computer not found");
    await this.db.hostMachine.update({
      where: { machineId },
      data: { enabled: false, revokedAt: new Date(), credentialHash: null, lastSeenAt: null },
    });
    const cancelledJobs = await this.cancelQueuedJobs(
      [machineId],
      "节点已被吊销，排队任务已取消，未执行。"
    );
    this.relay.disconnect(machineId);
    this.onNetworkRevoke(machineId);
    await this.audit("revoke", "machine", machineId, { label: row.label, cancelledJobs });
    return { revoked: true };
  }

  /** Forgets a computer. A desktop app that is still signed in there joins again as new. */
  async remove(machineId: string) {
    await this.db.hostMachine.deleteMany({ where: { machineId } });
    this.relay.disconnect(machineId);
    return { removed: true };
  }

  // ---- Offline job queue ----

  private jobView(row: {
    id: string;
    machineId: string;
    botId: string | null;
    kind: string;
    status: string;
    humanLabel: string;
    requiredCapability: string | null;
    createdAt: Date;
    expiresAt: Date;
    dispatchedAt: Date | null;
    completedAt: Date | null;
    result: unknown;
    error: string | null;
  }): MachineJobView & { queued: boolean } {
    const status = row.status as MachineJobStatus;
    return {
      jobId: row.id,
      machineId: row.machineId,
      botId: row.botId,
      kind: row.kind as MachineJobKind,
      status,
      humanLabel: row.humanLabel,
      requiredCapability: isMachineCapabilityKey(row.requiredCapability)
        ? row.requiredCapability
        : null,
      createdAt: row.createdAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
      dispatchedAt: row.dispatchedAt?.toISOString() ?? null,
      completedAt: row.completedAt?.toISOString() ?? null,
      result: row.result ?? null,
      error: row.error,
      message: jobMessage(status, row.humanLabel),
      queued: status === "queued",
    };
  }

  /**
   * Queue housekeeping, run on list/devices/enqueue/heartbeat paths:
   * queued jobs past their deadline expire; dispatched jobs with no
   * completion for 30 minutes are reclaimed as unknown (never replayed);
   * and every terminal/blocked job past expiresAt has its payload and
   * result emptied (clearedAt stamped) so stored commands, message text
   * and output do not outlive the retention window. Each pass loops in
   * batches until drained.
   */
  async expireJobs(now = new Date()): Promise<number> {
    let expired = 0;
    for (;;) {
      const stale = await this.db.hostMachineJob.findMany({
        where: { status: "queued", expiresAt: { lt: now } },
        orderBy: { createdAt: "asc" },
        take: 100,
        select: { id: true, machineId: true, humanLabel: true },
      });
      if (!stale.length) break;
      let progressed = 0;
      for (const job of stale) {
        const updated = await this.db.hostMachineJob.updateMany({
          where: { id: job.id, status: "queued" },
          data: {
            status: "expired",
            payload: {} as Prisma.InputJsonValue,
            result: Prisma.DbNull,
            clearedAt: now,
            completedAt: now,
            error: "节点 24 小时内未上线，任务已过期，未执行。",
          },
        });
        if (!updated.count) continue;
        progressed++;
        expired++;
        await this.audit("job-expired", "machine", job.machineId, {
          jobId: job.id,
          humanLabel: job.humanLabel,
        });
      }
      if (!progressed) break;
    }
    // Dispatched but never completed: the node may have run it, so the job
    // becomes unknown rather than being sent again.
    for (;;) {
      const stale = await this.db.hostMachineJob.findMany({
        where: {
          status: "dispatched",
          dispatchedAt: { lt: new Date(now.getTime() - MACHINE_JOB_DISPATCH_TIMEOUT_MS) },
        },
        orderBy: { dispatchedAt: "asc" },
        take: 100,
        select: { id: true, machineId: true, humanLabel: true },
      });
      if (!stale.length) break;
      let progressed = 0;
      for (const job of stale) {
        const updated = await this.db.hostMachineJob.updateMany({
          where: { id: job.id, status: "dispatched" },
          data: {
            status: "unknown",
            completedAt: now,
            error: "任务下发后 30 分钟无完成回执，结果未知，可能已经执行；不会自动重跑。",
          },
        });
        if (!updated.count) continue;
        progressed++;
        await this.audit("job-unknown", "machine", job.machineId, {
          jobId: job.id,
          humanLabel: job.humanLabel,
          reason: "dispatch-timeout",
        });
      }
      if (!progressed) break;
    }
    // Retention: terminal and blocked jobs keep payload/result only until
    // expiresAt; after that both are emptied in place.
    for (;;) {
      const stale = await this.db.hostMachineJob.findMany({
        where: {
          status: { in: ["completed", "failed", "expired", "unknown", "blocked"] },
          expiresAt: { lt: now },
          clearedAt: null,
        },
        orderBy: { expiresAt: "asc" },
        take: 100,
        select: { id: true },
      });
      if (!stale.length) break;
      let progressed = 0;
      for (const job of stale) {
        const updated = await this.db.hostMachineJob.updateMany({
          where: { id: job.id, clearedAt: null },
          data: {
            payload: {} as Prisma.InputJsonValue,
            result: Prisma.DbNull,
            clearedAt: now,
          },
        });
        if (updated.count) progressed++;
      }
      if (!progressed) break;
    }
    return expired;
  }

  /**
   * An idempotency key only replays the identical job: same machine, same
   * kind and same payload digest. Reusing a key for anything else is a
   * conflict, never a silent return of someone else's job.
   */
  private idempotentJob(
    existing: {
      machineId: string;
      kind: string;
      payload: unknown;
    } & Parameters<MachineService["jobView"]>[0],
    machineId: string,
    kind: MachineJobKind,
    payload: Record<string, unknown>
  ) {
    if (
      existing.machineId !== machineId ||
      existing.kind !== kind ||
      payloadDigest(existing.payload) !== payloadDigest(payload)
    )
      throw new ApiError(
        409,
        "machine_job_idempotency_conflict",
        "这个 idempotencyKey 已用于另一台节点或另一件任务，不能复用；请换一个新的 key 重新派发。"
      );
    return this.jobView(existing);
  }

  /**
   * Queues work for a node. The same idempotencyKey with the same machine,
   * kind and payload returns the same job, so a retried dispatch never runs
   * twice; the same key for anything else conflicts.
   */
  async enqueueJob(machineId: string, raw: unknown) {
    const input = raw as {
      kind?: unknown;
      payload?: unknown;
      requiredCapability?: unknown;
      idempotencyKey?: unknown;
      humanLabel?: unknown;
      botId?: unknown;
    };
    if (
      !input ||
      !(MACHINE_JOB_KINDS as readonly string[]).includes(input.kind as string) ||
      !isRecord(input.payload) ||
      typeof input.idempotencyKey !== "string" ||
      !input.idempotencyKey ||
      input.idempotencyKey.length > 200
    ) {
      throw new ApiError(
        400,
        "machine_job_invalid",
        "A job needs kind (shell|read|capability), a payload object and an idempotencyKey"
      );
    }
    const kind = input.kind as MachineJobKind;
    const payload = input.payload;
    const requiredCapability = isMachineCapabilityKey(input.requiredCapability)
      ? input.requiredCapability
      : requiredCapabilityForBridgePath(JOB_PATHS[kind], payload);
    const humanLabel =
      typeof input.humanLabel === "string" && input.humanLabel.trim()
        ? input.humanLabel.trim().slice(0, 200)
        : kind === "capability"
          ? humanLabelForTool(payload.tool)
          : kind === "shell"
            ? typeof payload.description === "string" && payload.description.trim()
              ? payload.description.trim().slice(0, 200)
              : "执行命令"
            : "读取文件";
    const botId = isUuid(input.botId)
      ? input.botId
      : isUuid(payload.botId)
        ? payload.botId
        : null;

    // Never queue a payload with credential-shaped fields: the stored copy
    // would either leak the secret or execute "[redacted]" as the value.
    const sensitiveKey = findSensitivePayloadKey(payload);
    if (sensitiveKey)
      throw new ApiError(
        409,
        "machine_job_sensitive_payload",
        `任务包含敏感字段「${sensitiveKey}」，不能排队等待执行；请在节点在线时直接派发，或去掉该字段后重试。`
      );

    await this.expireJobs();
    const existing = await this.db.hostMachineJob.findUnique({
      where: { idempotencyKey: input.idempotencyKey },
    });
    if (existing) return this.idempotentJob(existing, machineId, kind, payload);

    const row = await this.db.hostMachine.findUnique({ where: { machineId } });
    if (!row) throw new ApiError(404, "machine_not_found", "Computer not found");
    if (!row.enabled || row.revokedAt)
      throw new ApiError(
        409,
        "machine_unavailable",
        "This computer is disabled or was kicked off, so work cannot be queued for it"
      );
    if (row.transport !== "relay")
      throw new ApiError(
        409,
        "machine_unavailable",
        `${row.label} 是直连节点，不能排队或改派任务（排队只走 relay 通道）；请在它在线时直接派发。`
      );
    if (!(await this.sessionValid(row.authSessionId)))
      throw new ApiError(
        409,
        "machine_unavailable",
        `${row.label} 的登录会话已失效，不能为它排队任务；请在该电脑上重新登录后再派发。`
      );
    await this.assertCapability(machineId, requiredCapability, {
      kind,
      payload,
      humanLabel,
      botId: botId ?? undefined,
    });

    let job;
    try {
      job = await this.db.hostMachineJob.create({
        data: {
          machineId,
          botId,
          kind,
          payload: payload as Prisma.InputJsonValue,
          requiredCapability,
          idempotencyKey: input.idempotencyKey,
          humanLabel,
          expiresAt: new Date(Date.now() + MACHINE_JOB_TTL_MS),
        },
      });
    } catch (error) {
      // A concurrent submit with the same key won the race; return its job
      // only when it is the same job, otherwise surface the conflict.
      const raced = await this.db.hostMachineJob.findUnique({
        where: { idempotencyKey: input.idempotencyKey },
      });
      if (!raced) throw error;
      return this.idempotentJob(raced, machineId, kind, payload);
    }
    await this.audit("job-enqueue", "machine", machineId, {
      jobId: job.id,
      kind,
      humanLabel,
      requiredCapability,
    });
    if (this.relay.connected(machineId)) this.kickDispatch(machineId);
    return this.jobView(job);
  }

  async getJob(jobId: string) {
    await this.expireJobs();
    const job = await this.db.hostMachineJob.findUnique({ where: { id: jobId } });
    if (!job) throw new ApiError(404, "machine_job_not_found", "Job not found");
    return this.jobView(job);
  }

  /** Fire-and-forget dispatch trigger for heartbeat/connect paths. */
  private kickDispatch(machineId: string) {
    void this.dispatchQueuedJobs(machineId).catch(() => {
      /* Jobs stay queued for the next trigger. */
    });
  }

  /** Called when a node's relay channel connects. */
  onMachineConnected(machineId: string) {
    this.kickDispatch(machineId);
  }

  /**
   * Forwards queued jobs in creation order while the node stays connected.
   * A forward that breaks mid-flight marks the job unknown and stops: it may
   * already have run, so it is never replayed automatically.
   */
  async dispatchQueuedJobs(machineId: string): Promise<void> {
    if (this.dispatching.has(machineId)) return;
    this.dispatching.add(machineId);
    let drained = false;
    try {
      for (;;) {
        await this.expireJobs();
        if (!this.relay.connected(machineId)) break;
        const job = await this.db.hostMachineJob.findFirst({
          where: { machineId, status: "queued" },
          orderBy: { createdAt: "asc" },
        });
        if (!job) {
          drained = true;
          break;
        }
        // Re-check the node right before dispatch: it may have been kicked,
        // disabled, session-expired or lost the capability while the job
        // waited. Such a job expires here instead of being sent.
        const refusal = await this.dispatchRefusal(machineId, job.requiredCapability);
        if (refusal) {
          const now = new Date();
          const updated = await this.db.hostMachineJob.updateMany({
            where: { id: job.id, status: "queued" },
            data: {
              status: "expired",
              payload: {} as Prisma.InputJsonValue,
              result: Prisma.DbNull,
              clearedAt: now,
              completedAt: now,
              error: refusal,
            },
          });
          if (updated.count)
            await this.audit("job-expired", "machine", machineId, {
              jobId: job.id,
              humanLabel: job.humanLabel,
              reason: "dispatch-refused",
            });
          continue;
        }
        const claimed = await this.db.hostMachineJob.updateMany({
          where: { id: job.id, status: "queued" },
          data: { status: "dispatched", dispatchedAt: new Date() },
        });
        if (!claimed.count) continue;
        const payload = isRecord(job.payload) ? { ...job.payload, machineId } : { machineId };
        try {
          const response = await this.relay.forward(
            machineId,
            JOB_PATHS[job.kind as MachineJobKind] ?? HOST_BRIDGE_PATHS.capabilities,
            new Request(
              `http://desktop${JOB_PATHS[job.kind as MachineJobKind] ?? HOST_BRIDGE_PATHS.capabilities}`,
              {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(payload),
              }
            )
          );
          const text = await response.text().catch(() => "");
          let body: unknown = text;
          try {
            body = JSON.parse(text);
          } catch {
            /* Keep the raw text, bounded below. */
          }
          if (typeof body === "string" && body.length > 100_000) body = body.slice(0, 100_000);
          if (response.ok) {
            await this.db.hostMachineJob.update({
              where: { id: job.id },
              data: {
                status: "completed",
                completedAt: new Date(),
                result: { status: response.status, body } as Prisma.InputJsonValue,
              },
            });
          } else {
            const message =
              isRecord(body) && typeof body.error === "string"
                ? body.error
                : isRecord(body) && isRecord(body.error) && typeof body.error.message === "string"
                  ? body.error.message
                  : `节点拒绝了该任务（${response.status}）`;
            await this.db.hostMachineJob.update({
              where: { id: job.id },
              data: {
                status: "failed",
                completedAt: new Date(),
                error: message,
                result: { status: response.status, body } as Prisma.InputJsonValue,
              },
            });
          }
        } catch (error) {
          await this.db.hostMachineJob.update({
            where: { id: job.id },
            data: {
              status: "unknown",
              completedAt: new Date(),
              error: error instanceof Error ? error.message : String(error),
            },
          });
          await this.audit("job-unknown", "machine", machineId, {
            jobId: job.id,
            humanLabel: job.humanLabel,
          });
          break;
        }
      }
    } finally {
      this.dispatching.delete(machineId);
    }
    // A job enqueued between the empty-queue read and releasing the guard
    // saw dispatch as already running and did not trigger its own round;
    // re-check once here so it is not stranded until the next heartbeat.
    if (drained && this.relay.connected(machineId)) {
      const pending = await this.db.hostMachineJob.findFirst({
        where: { machineId, status: "queued" },
        select: { id: true },
      });
      if (pending) this.kickDispatch(machineId);
    }
  }

  /** Why a queued job must not be dispatched to this node right now, or null. */
  private async dispatchRefusal(
    machineId: string,
    requiredCapability: string | null
  ): Promise<string | null> {
    const row = await this.db.hostMachine.findUnique({ where: { machineId } });
    if (!row) return "节点已被移除，排队任务已取消，未执行。";
    if (row.revokedAt) return "节点已被吊销，排队任务已取消，未执行。";
    if (!row.enabled) return "节点已被禁用，排队任务已取消，未执行。";
    if (row.transport !== "relay") return "节点不是 relay 通道，排队任务已取消，未执行。";
    if (!(await this.sessionValid(row.authSessionId)))
      return "节点的登录会话已失效，排队任务已取消，未执行。";
    if (
      isMachineCapabilityKey(requiredCapability) &&
      this.capabilityState(row, requiredCapability) !== "yes"
    )
      return `节点已不支持${MACHINE_CAPABILITY_LABELS[requiredCapability]}，排队任务已取消，未执行。`;
    return null;
  }

  /**
   * The internal relay bridge: capability check first, then forward when the
   * node is online, queue (202) when it is offline and the call is queueable.
   */
  async bridgeForward(machineId: string, path: string, request: Request): Promise<Response> {
    await this.assertRoutable(machineId);
    const queueableKind: MachineJobKind | null =
      path === HOST_BRIDGE_PATHS.shell
        ? "shell"
        : path === HOST_BRIDGE_PATHS.read
          ? "read"
          : path === HOST_BRIDGE_PATHS.capabilities
            ? "capability"
            : null;
    if (request.method !== "POST" || !queueableKind) {
      // Await-shell, transfers and reads of state are not queueable, so a
      // capability refusal for them is cancel-only: no payload is stored
      // (the body may be a stream) and redispatch is never offered. The
      // relay still owns the offline refusal for them.
      await this.assertCapability(machineId, requiredCapabilityForBridgePath(path), {
        kind: path.startsWith(HOST_BRIDGE_PATHS.transfer) ? "read" : "shell",
        payload: {},
        humanLabel: MACHINE_CAPABILITY_LABELS[requiredCapabilityForBridgePath(path) ?? "shell"],
        redispatchable: false,
      });
      return this.relay.forward(machineId, path, request);
    }
    const text = await readBridgeBody(request);
    let payload: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed)) payload = parsed;
    } catch {
      /* Handled below: forwarded as-is online, refused offline. */
    }
    if (!payload) {
      // Nothing queueable can be made of a non-JSON or non-object body.
      if (this.relay.connected(machineId)) return this.relay.forward(machineId, path, request);
      throw new ApiError(
        400,
        "machine_job_invalid",
        "节点离线，且请求不是 JSON 对象，无法排队；请在节点上线后重新派发。"
      );
    }
    const required = requiredCapabilityForBridgePath(path, payload);
    const humanLabel =
      queueableKind === "capability"
        ? humanLabelForTool(payload.tool)
        : queueableKind === "shell"
          ? typeof payload.description === "string" && payload.description.trim()
            ? payload.description.trim().slice(0, 200)
            : "执行命令"
          : // Never splice the file path into a label that lands in audit
            // rows and device-page banners.
            "读取文件";
    await this.assertCapability(machineId, required, {
      kind: queueableKind,
      payload,
      humanLabel,
      botId: typeof payload.botId === "string" ? payload.botId : undefined,
    });
    if (this.relay.connected(machineId)) return this.relay.forward(machineId, path, request);
    const job = await this.enqueueJob(machineId, {
      kind: queueableKind,
      payload,
      requiredCapability: required ?? undefined,
      idempotencyKey: request.headers.get("idempotency-key") ?? `bridge:${randomUUID()}`,
      humanLabel,
      botId: typeof payload.botId === "string" ? payload.botId : undefined,
    });
    return Response.json(
      {
        queued: true,
        jobId: job.jobId,
        expiresAt: job.expiresAt,
        message: "节点离线，任务已排队，等节点上线后执行",
      },
      { status: 202 }
    );
  }

  // ---- Devices page ----

  private async unresolvedMismatches(
    now = new Date(),
    limit = 50
  ): Promise<
    Array<{
      log: { id: string; createdAt: Date; detail: unknown };
      detail: Record<string, unknown>;
    }>
  > {
    // Filter (unresolved, well-formed, inside the 24h TTL) before taking:
    // resolved rows must not crowd open ones out of a fixed-size page.
    // createdAt is refreshed on every repeat refusal, so it is the TTL clock.
    const logs = await this.db.deviceAuditLog.findMany({
      where: {
        action: "capability-mismatch",
        createdAt: { gt: new Date(now.getTime() - MACHINE_MISMATCH_TTL_MS) },
      },
      orderBy: { createdAt: "desc" },
    });
    return logs
      .map((log) => ({ log, detail: isRecord(log.detail) ? log.detail : {} }))
      .filter(
        ({ detail }) =>
          !detail.resolved &&
          typeof detail.machineId === "string" &&
          isMachineCapabilityKey(detail.missingCapability)
      )
      .slice(0, limit);
  }

  async devices(currentSessionId?: string | null): Promise<DevicesView> {
    await this.expireJobs();
    const [machines, botsRunning, sessions, presence, pushDevices, mismatches, activeJobs] =
      await Promise.all([
        this.list(),
        this.db.bot.count({ where: { status: "active" } }),
        this.db.session.findMany({
          where: { expiresAt: { gt: new Date() } },
          orderBy: { updatedAt: "desc" },
          take: 100,
        }),
        this.db.notificationPresence.findMany({ where: { expiresAt: { gt: new Date() } } }),
        this.db.pushDevice.findMany({ orderBy: { lastSeenAt: "desc" }, take: 100 }),
        this.unresolvedMismatches(),
        this.db.hostMachineJob.findMany({
          where: { status: { in: ["queued", "dispatched"] } },
          orderBy: { createdAt: "asc" },
          select: {
            machineId: true,
            status: true,
            humanLabel: true,
            dispatchedAt: true,
            createdAt: true,
          },
        }),
      ]);

    const nodes = machines.map((machine) => {
      const jobs = activeJobs.filter((job) => job.machineId === machine.machineId);
      const dispatched = jobs
        .filter((job) => job.status === "dispatched")
        .sort((a, b) => (b.dispatchedAt?.getTime() ?? 0) - (a.dispatchedAt?.getTime() ?? 0))[0];
      const queued = jobs.filter((job) => job.status === "queued");
      return {
        machineId: machine.machineId,
        label: machine.label,
        platform: machine.platform,
        shellKind: machine.shellKind,
        appVersion: machine.appVersion,
        online: machine.connected,
        enabled: machine.enabled,
        revoked: machine.revoked,
        capabilities: machine.capabilities,
        lastSeenAt: machine.lastSeenAt?.toISOString() ?? null,
        currentTask: dispatched
          ? dispatched.humanLabel
          : queued[0]
            ? `排队等待：${queued[0].humanLabel}`
            : null,
        queuedCount: queued.length,
        messages: machine.messages,
      };
    });

    const clients: DeviceClientView[] = sessions
      .map((session) => {
        const leases = presence.filter((row) => row.authSessionId === session.id);
        const pushes = pushDevices.filter((row) => row.authSessionId === session.id);
        const platform = clientPlatform(
          session.userAgent,
          leases[0]?.platform,
          pushes[0]?.platform
        );
        const lastSeen = Math.max(
          session.updatedAt.getTime(),
          ...leases.map((row) => row.updatedAt.getTime()),
          ...pushes.map((row) => row.lastSeenAt.getTime())
        );
        return {
          sessionId: session.id,
          label: clientLabel(platform, session.userAgent),
          platform,
          online: leases.length > 0,
          lastSeenAt: new Date(lastSeen).toISOString(),
          isCurrent: !!currentSessionId && session.id === currentSessionId,
        };
      })
      .sort(
        (a, b) =>
          Number(b.isCurrent) - Number(a.isCurrent) ||
          Number(b.online) - Number(a.online) ||
          (b.lastSeenAt ?? "").localeCompare(a.lastSeenAt ?? "")
      );

    const mismatchViews: DeviceMismatchView[] = await Promise.all(
      mismatches.map(async ({ log, detail }) => {
        // Redispatchable only while its blocked job still holds the payload.
        const jobId = typeof detail.jobId === "string" ? detail.jobId : null;
        const blocked =
          detail.redispatchable === true && jobId
            ? await this.db.hostMachineJob.findUnique({ where: { id: jobId } })
            : null;
        return {
          id: log.id,
          machineId: detail.machineId as string,
          machineLabel:
            typeof detail.machineLabel === "string"
              ? detail.machineLabel
              : (detail.machineId as string),
          missingCapability: detail.missingCapability as MachineCapabilityKey,
          humanLabel: typeof detail.humanLabel === "string" ? detail.humanLabel : "任务",
          alternatives: await this.alternativesFor(
            detail.machineId as string,
            detail.missingCapability as MachineCapabilityKey
          ),
          redispatchable: Boolean(
            blocked &&
              blocked.status === "blocked" &&
              !blocked.clearedAt &&
              blocked.expiresAt > new Date()
          ),
          createdAt: log.createdAt.toISOString(),
        };
      })
    );

    return {
      center: {
        label: "家庭中心",
        online: true,
        platform: "server",
        botsRunning,
        capabilities: ["任务队列", "记忆", "虚拟桌面"],
      },
      nodes,
      clients,
      mismatches: mismatchViews,
    };
  }

  /** Kicks an interface client: its session dies, and machines it enrolled lose their credentials. */
  async kickSession(sessionId: string) {
    const session = await this.db.session.findUnique({
      where: { id: sessionId },
      select: { id: true },
    });
    if (!session) throw new ApiError(404, "session_not_found", "Client session not found");
    const machines = await this.db.hostMachine.findMany({
      where: { authSessionId: sessionId },
      select: { machineId: true },
    });
    let cancelledJobs = 0;
    await this.db.$transaction(async (tx) => {
      await tx.hostMachine.updateMany({
        where: { authSessionId: sessionId },
        data: { credentialHash: null, lastSeenAt: null },
      });
      // Work queued for machines this session enrolled dies with the kick.
      cancelledJobs = await this.cancelQueuedJobs(
        machines.map((machine) => machine.machineId),
        "客户端会话已被踢下线，排队任务已取消，未执行。",
        tx as unknown as PrismaClient
      );
      // Presence cascades with the session; push registrations only null their
      // session link, so delete them to actually kick the client.
      await tx.pushDevice.deleteMany({ where: { authSessionId: sessionId } });
      await tx.session.delete({ where: { id: sessionId } });
    });
    for (const machine of machines) {
      this.relay.disconnect(machine.machineId);
      this.onNetworkRevoke(machine.machineId);
    }
    await this.audit("kick-session", "session", sessionId, {
      machinesRevoked: machines.map((machine) => machine.machineId),
      cancelledJobs,
    });
    return { kicked: true };
  }

  private async mismatchOrThrow(id: string, options: { allowExpired?: boolean } = {}) {
    const log = await this.db.deviceAuditLog.findUnique({ where: { id } });
    const detail = isRecord(log?.detail) ? log.detail : null;
    if (!log || log.action !== "capability-mismatch" || !detail || detail.resolved) {
      throw new ApiError(404, "mismatch_not_found", "This capability mismatch is no longer open");
    }
    if (
      !options.allowExpired &&
      log.createdAt.getTime() <= Date.now() - MACHINE_MISMATCH_TTL_MS
    )
      throw new ApiError(
        409,
        "mismatch_expired",
        "这条能力不匹配记录已超过 24 小时，任务副本已过期，不能改派；请重新派发任务。"
      );
    return { log, detail };
  }

  /**
   * Marks a mismatch resolved, keeping metadata only: any legacy payload a
   * pre-fix row still carries is purged here rather than copied forward.
   */
  private async resolveMismatch(
    id: string,
    detail: Record<string, unknown>,
    resolution: Record<string, unknown>,
    db: PrismaClient = this.db
  ) {
    await db.deviceAuditLog.update({
      where: { id },
      data: {
        detail: {
          ...mismatchDetailMetadata(detail),
          ...resolution,
        } as Prisma.InputJsonValue,
      },
    });
  }

  /**
   * Moves a refused task to a node that can run it: its blocked job is
   * atomically claimed (blocked → queued on the target), so a double
   * redispatch or a racing dismiss can never move it twice.
   */
  async redispatchMismatch(id: string, rawMachineId: unknown) {
    if (typeof rawMachineId !== "string" || !rawMachineId)
      throw new ApiError(400, "machine_id_required", "Choose the computer to redispatch to");
    const { detail } = await this.mismatchOrThrow(id);
    const jobId = typeof detail.jobId === "string" ? detail.jobId : null;
    if (detail.redispatchable !== true || !jobId)
      throw new ApiError(
        409,
        "mismatch_not_redispatchable",
        "这件任务不能改派（不可排队的调用，或包含敏感字段）；只能取消后重新派发。"
      );
    const blocked = await this.db.hostMachineJob.findUnique({ where: { id: jobId } });
    if (!blocked || blocked.status !== "blocked" || blocked.clearedAt || blocked.expiresAt <= new Date())
      throw new ApiError(
        409,
        "mismatch_expired",
        "这件任务的存储副本已过期或已被处理，不能改派；请重新派发任务。"
      );
    const sensitiveKey = findSensitivePayloadKey(blocked.payload);
    if (sensitiveKey)
      throw new ApiError(
        409,
        "machine_job_sensitive_payload",
        `任务包含敏感字段「${sensitiveKey}」，不能排队改派；请取消后在节点在线时直接派发。`
      );
    const target = await this.db.hostMachine.findUnique({ where: { machineId: rawMachineId } });
    if (!target) throw new ApiError(404, "machine_not_found", "Computer not found");
    if (!target.enabled || target.revokedAt)
      throw new ApiError(
        409,
        "machine_unavailable",
        `${target.label} is disabled or was kicked off`
      );
    if (target.transport !== "relay")
      throw new ApiError(
        409,
        "machine_unavailable",
        `${target.label} 是直连节点，改派只走 relay 队列；请选择 relay 节点。`
      );
    if (!(await this.sessionValid(target.authSessionId)))
      throw new ApiError(
        409,
        "machine_unavailable",
        `${target.label} 的登录会话已失效，不能改派到它；请在该电脑上重新登录。`
      );
    const required = isMachineCapabilityKey(detail.missingCapability)
      ? detail.missingCapability
      : null;
    if (required && this.capabilityState(target, required) !== "yes") {
      throw new ApiError(
        409,
        "capability_mismatch",
        `${target.label} 也不支持${MACHINE_CAPABILITY_LABELS[required]}，请选择其他节点。`,
        {
          missingCapability: required,
          machineId: rawMachineId,
          alternatives: await this.alternativesFor(rawMachineId, required),
          redispatchable: true,
        } satisfies CapabilityMismatchDetails
      );
    }
    const payload = isRecord(blocked.payload)
      ? { ...blocked.payload, machineId: rawMachineId }
      : { machineId: rawMachineId };
    const claimed = await this.db.$transaction(async (tx) => {
      const updated = await tx.hostMachineJob.updateMany({
        where: { id: jobId, status: "blocked", clearedAt: null },
        data: {
          status: "queued",
          machineId: rawMachineId,
          payload: payload as Prisma.InputJsonValue,
          requiredCapability: required,
          expiresAt: new Date(Date.now() + MACHINE_JOB_TTL_MS),
          dispatchedAt: null,
          completedAt: null,
          result: Prisma.DbNull,
          error: null,
        },
      });
      if (!updated.count) return false;
      await this.resolveMismatch(
        id,
        detail,
        { resolved: "redispatched", resolvedMachineId: rawMachineId, jobId },
        tx as unknown as PrismaClient
      );
      return true;
    });
    if (!claimed)
      throw new ApiError(
        409,
        "mismatch_already_resolved",
        "这条能力不匹配记录已被处理（已改派或取消），不能重复改派。"
      );
    await this.audit("mismatch-redispatch", "machine", rawMachineId, {
      mismatchId: id,
      jobId,
      fromMachineId: detail.machineId,
    });
    if (this.relay.connected(rawMachineId)) this.kickDispatch(rawMachineId);
    const job = await this.db.hostMachineJob.findUnique({ where: { id: jobId } });
    const view = job ? this.jobView(job) : null;
    return {
      redispatched: true,
      jobId,
      queued: view?.queued ?? true,
      status: view?.status ?? "queued",
      message: view?.message ?? "任务已改派并排队，等节点上线后执行。",
    };
  }

  async dismissMismatch(id: string) {
    // Dismissing an expired mismatch is still allowed: it is the cleanup.
    const { detail } = await this.mismatchOrThrow(id, { allowExpired: true });
    const jobId = typeof detail.jobId === "string" ? detail.jobId : null;
    if (jobId) {
      const blocked = await this.db.hostMachineJob.findUnique({ where: { id: jobId } });
      if (blocked?.status === "blocked") {
        // Claim the blocked job atomically; losing the claim means a
        // redispatch already moved it.
        const cleared = await this.clearBlockedJob(
          jobId,
          "任务已取消（能力不匹配条目被取消），未执行。"
        );
        if (!cleared)
          throw new ApiError(
            409,
            "mismatch_already_resolved",
            "这条能力不匹配记录已被处理（已改派或取消）。"
          );
      } else if (blocked && blocked.status !== "expired") {
        throw new ApiError(
          409,
          "mismatch_already_resolved",
          "这条能力不匹配记录已被处理（已改派或取消）。"
        );
      }
    }
    await this.resolveMismatch(id, detail, { resolved: "dismissed" });
    await this.audit(
      "mismatch-dismiss",
      "machine",
      typeof detail.machineId === "string" ? detail.machineId : id,
      { mismatchId: id }
    );
    return { dismissed: true };
  }

  async display() {
    return (
      (await this.db.computerDisplaySettings.findUnique({ where: { id: "global" } })) ?? {
        width: 1280,
        height: 800,
      }
    );
  }
  async saveDisplay(raw: unknown) {
    const value = raw as { width: number; height: number };
    if (
      !value ||
      !Number.isInteger(value.width) ||
      !Number.isInteger(value.height) ||
      value.width < 640 ||
      value.width > 7680 ||
      value.height < 480 ||
      value.height > 4320
    )
      throw new ApiError(
        400,
        "invalid_display",
        "Choose a width of 640–7680 and height of 480–4320 pixels"
      );
    return this.db.computerDisplaySettings.upsert({
      where: { id: "global" },
      create: { id: "global", width: value.width, height: value.height },
      update: { width: value.width, height: value.height },
    });
  }
}

/** Presence/push platform wins; the user agent is the fallback for older clients. */
function clientPlatform(
  userAgent: string | null,
  presencePlatform?: string,
  pushPlatform?: string
): DeviceClientPlatform {
  for (const value of [presencePlatform, pushPlatform]) {
    if (
      value === "ios" ||
      value === "android" ||
      value === "macos" ||
      value === "windows" ||
      value === "web"
    )
      return value;
  }
  const ua = userAgent ?? "";
  if (/iPhone|iPad|iPod/i.test(ua)) return "ios";
  if (/Android/i.test(ua)) return "android";
  if (/Windows/i.test(ua)) return "windows";
  if (/Macintosh|Mac OS X/i.test(ua)) return "macos";
  return ua ? "web" : "unknown";
}

function clientLabel(platform: DeviceClientPlatform, userAgent: string | null): string {
  switch (platform) {
    case "ios":
      return /iPad/i.test(userAgent ?? "") ? "iPad" : "iPhone";
    case "android":
      return "Android 设备";
    case "macos":
      return "Mac";
    case "windows":
      return "Windows 电脑";
    case "web":
      return "网页端";
    default:
      return "未知客户端";
  }
}
