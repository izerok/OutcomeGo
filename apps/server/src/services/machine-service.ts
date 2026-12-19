import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { ApiError } from "@outcomego/contracts";
import { HOST_BRIDGE_PATHS, parseHostMachinesResponse } from "@outcomego/contracts/service-protocol";
import { Prisma, type PrismaClient } from "@outcomego/db";
import { MachineRelay } from "../machine-relay";
import type { HostMachineGrantService } from "./execution-environment";

export interface MachineRouteScopeContext {
  ownerUserId?: string | null;
  scopeType?: "task" | "bot" | null;
  scopeId?: string | null;
  capability?: string | null;
}

export type MachineDeviceKind = "desktop" | "mobile";
export type MachineCleanupMode = "offline" | "duplicates";

const parseDeviceKind = (value: unknown): MachineDeviceKind | undefined => {
  if (value === undefined || value === null) return undefined;
  if (value === "desktop" || value === "mobile") return value;
  throw new ApiError(400, "machine_identity_invalid", "Invalid device kind");
};

const parseHardwareFingerprint = (value: unknown): string | undefined => {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") {
    throw new ApiError(400, "machine_identity_invalid", "Invalid hardware fingerprint");
  }
  const normalized = value.trim().toLowerCase();
  if (!/^[a-z0-9:_-]{16,128}$/i.test(normalized)) {
    throw new ApiError(400, "machine_identity_invalid", "Invalid hardware fingerprint");
  }
  return normalized;
};

const normalizeDeviceKind = (value: string | null | undefined): MachineDeviceKind =>
  value === "mobile" ? "mobile" : "desktop";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
/** Allowed recipients match the exact handle a send names; emails ignore case. */
export const messagesRecipientKey = (recipient: string) => recipient.includes("@") ? recipient.trim().toLowerCase() : recipient.trim();

export type MachineMessagesState = "ready" | "needs_permission" | "off" | "unavailable";
/** What tools and clients may see of a Mac's Messages state. */
const messagesView = (row: { messagesEnabled: boolean; messagesPermissions: unknown }) => {
  const permissions = row.messagesPermissions as { fullDiskAccess?: boolean; automation?: string; contacts?: string } | null;
  const messages: MachineMessagesState = !permissions ? "unavailable" : !row.messagesEnabled ? "off" : permissions.fullDiskAccess ? "ready" : "needs_permission";
  return { messages, messagesPermissions: permissions ? { fullDiskAccess: !!permissions.fullDiskAccess, automation: permissions.automation ?? "unknown", contacts: permissions.contacts ?? "unknown" } : null };
};
export type MachineScreenState = MachineMessagesState;
/** What tools and clients may see of a Mac's screen control state; enterprise spaces never offer it. */
const screenView = (row: { screenEnabled: boolean; screenPermissions: unknown }, enterprise: boolean) => {
  const permissions = enterprise ? null : row.screenPermissions as { screenRecording?: boolean; accessibility?: boolean } | null;
  // Without accessibility a Mac can still take screenshots; the desktop refuses input actions itself.
  const screen: MachineScreenState = !permissions ? "unavailable" : !row.screenEnabled ? "off" : permissions.screenRecording ? "ready" : "needs_permission";
  return { screen, screenPermissions: permissions ? { screenRecording: !!permissions.screenRecording, accessibility: !!permissions.accessibility } : null };
};

type MachineRow = Awaited<ReturnType<MachineService["list"]>>[number];
/** How one desktop capability names its state, error codes and model-facing errors when picking a Mac. */
interface MachinePick {
  code: "messages" | "screen";
  state: (machine: MachineRow) => MachineMessagesState;
  rosterState: (machine: MachineRow) => string;
  disabled: (label: string, roster: string) => string;
  offline: (label: string, roster: string) => string;
  unsupported: (label: string, roster: string) => string;
  off: (label: string, roster: string) => string;
  ambiguous: (roster: string) => string;
  allOff: (roster: string) => string;
  noneConnected: (roster: string) => string;
}

const MESSAGES_PICK: MachinePick = {
  code: "messages",
  state: machine => machine.messages,
  rosterState: machine => `messages ${machine.messages}`,
  disabled: (label, roster) => `${label} is disabled in Settings → Computer, so Messages can't be used there.${roster}`,
  offline: (label, roster) => `${label} is offline: its OutcomeGo desktop app must be open and the Mac awake.${roster}`,
  unsupported: label => `${label} can't use Messages: it isn't a Mac, or its OutcomeGo app needs an update.`,
  off: label => `Messages is turned off on ${label}. Only the user can turn it on, in that Mac's OutcomeGo Settings → Computer → Messages. Do not retry while it stays off.`,
  ambiguous: roster => `Messages is on for more than one connected Mac. Pass machineId to choose one, or ask the user which Mac to use.${roster}`,
  allOff: roster => `Messages is turned off on every connected Mac. Only the user can turn it on, in that Mac's OutcomeGo Settings → Computer → Messages. Do not retry while it stays off.${roster}`,
  noneConnected: roster => `No Mac with Messages turned on is connected: the OutcomeGo desktop app must be open on a Mac that is awake and online.${roster}`,
};

const SCREEN_PICK: MachinePick = {
  code: "screen",
  state: machine => machine.screen,
  rosterState: machine => `screen ${machine.screen}`,
  disabled: (label, roster) => `${label} is disabled in Settings → Computer, so its screen can't be used.${roster}`,
  offline: (label, roster) => `${label} is offline: its OutcomeGo desktop app must be open and the Mac awake.${roster}`,
  unsupported: (label, roster) => `${label} can't share its screen: it isn't a Mac, or its OutcomeGo app needs an update.${roster}`,
  off: (label, roster) => `Screen control is turned off on ${label}. Only the user can turn it on, in that Mac's OutcomeGo Settings → Computer. Do not retry while it stays off.${roster}`,
  ambiguous: roster => `Screen control is on for more than one connected Mac. Pass machineId to choose one, or ask the user which Mac to use.${roster}`,
  allOff: roster => `Screen control is turned off on every connected Mac. Only the user can turn it on, in that Mac's OutcomeGo Settings → Computer. Do not retry while it stays off.${roster}`,
  noneConnected: roster => `No Mac with screen control turned on is connected: the OutcomeGo desktop app must be open on a Mac that is awake and online.${roster}`,
};

export class MachineService {
  onNetworkRevoke: (machineId: string) => void = () => {};
  onScreenRevoke: (machineId: string) => void = () => {};
  private grantGuard?: HostMachineGrantService;
  constructor(private readonly db: PrismaClient, private readonly token: string, private readonly fetcher: typeof fetch = fetch, readonly relay = new MachineRelay(), private readonly authDisabled = false) {}

  isEnterpriseMode(): boolean {
    return this.grantGuard?.isEnterpriseMode() ?? false;
  }

  setGrantGuard(guard: HostMachineGrantService) {
    this.grantGuard = guard;
    const prevOnRevoke = guard.onRevoke;
    guard.onRevoke = (machineId) => {
      prevOnRevoke(machineId);
      this.relay.disconnect(machineId);
      this.onNetworkRevoke(machineId);
      this.onScreenRevoke(machineId);
    };
  }

  isEnterpriseHostMachineEnabled(): boolean {
    return this.grantGuard ? this.grantGuard.isEnterpriseHostMachineEnabled() : true;
  }

  async list(probe = false) {
    const rows = await this.db.hostMachine.findMany({ orderBy: { createdAt: "asc" } });
    const enterprise = this.grantGuard?.isEnterpriseMode() ?? false;
    return Promise.all(rows.map(async row => {
      let connected = row.transport === "relay" ? this.relay.connected(row.machineId) && await this.sessionValid(row.authSessionId) : false;
      if (row.enabled && row.transport === "direct" && probe && row.bridgeUrl) try {
        const machine = await this.probe(row.bridgeUrl);
        connected = machine.machineId === row.machineId;
        if (connected) Object.assign(row, await this.db.hostMachine.update({ where: { machineId: row.machineId }, data: { label: machine.label, lastSeenAt: new Date() } }));
      } catch { /* Offline machines remain in the roster. */ }
      else if (row.transport === "direct" && !probe) connected = !!(row.lastSeenAt && Date.now() - row.lastSeenAt.getTime() < 60_000);
      // Never return enrollment credentials, hardware fingerprints or session identifiers to clients/tools.
      return { machineId: row.machineId, label: row.label, deviceKind: normalizeDeviceKind(row.deviceKind), bridgeUrl: row.bridgeUrl, transport: row.transport, enabled: row.enabled, lastSeenAt: row.lastSeenAt, connected: row.enabled && connected, ...messagesView(row), ...screenView(row, enterprise) };
    }));
  }

  /** The Mac a Messages tool runs on: the one named, else the user's latest source Mac, else the only ready one. */
  messagesMachine(botId: string, channelId?: string, requested?: string) {
    return this.pickMachine(MESSAGES_PICK, botId, channelId, requested);
  }

  /** The Mac whose screen HostScreen controls, chosen like messagesMachine. Enterprise spaces never offer it. */
  async screenMachine(botId: string, channelId?: string, requested?: string, voice = false) {
    if (this.grantGuard?.isEnterpriseMode()) throw new ApiError(403, "screen_space_unsupported", "Screen control of the user's Mac is not available in an enterprise space. Do not retry; tell the user it is only available in a personal space.");
    try {
      return await this.pickMachine(SCREEN_PICK, botId, channelId, requested);
    } catch (error) {
      if (voice && error instanceof ApiError && error.code === "screen_machine_off")
        throw new ApiError(409, "screen_off", "Screen control is disabled.");
      throw error;
    }
  }

  private async pickMachine(pick: MachinePick, botId: string, channelId?: string, requested?: string) {
    if (requested !== undefined && (typeof requested !== "string" || requested.length > 128)) throw new ApiError(400, "machine_context_invalid", "Invalid machineId");
    const machines = (await this.list()).filter(machine => machine.transport === "relay" && machine.deviceKind !== "mobile");
    const usable = machines.filter(machine => machine.connected && pick.state(machine) !== "off" && pick.state(machine) !== "unavailable");
    const roster = () => machines.length
      ? ` Computers: ${machines.map(machine => `${machine.label} (${machine.machineId}): ${machine.connected ? pick.rosterState(machine) : machine.enabled ? "offline" : "disabled"}`).join("; ")}.`
      : "";
    if (requested) {
      const machine = machines.find(row => row.machineId === requested);
      if (!machine) throw new ApiError(404, `${pick.code}_machine_unknown`, `No computer has machineId ${requested}. Call ListMachines and use one of its machine IDs.${roster()}`);
      if (!machine.enabled) throw new ApiError(409, `${pick.code}_machine_disabled`, pick.disabled(machine.label, roster()));
      if (!machine.connected) throw new ApiError(409, `${pick.code}_machine_offline`, pick.offline(machine.label, roster()));
      if (pick.state(machine) === "unavailable") throw new ApiError(409, `${pick.code}_machine_unsupported`, pick.unsupported(machine.label, roster()));
      if (pick.state(machine) === "off") throw new ApiError(409, `${pick.code}_machine_off`, pick.off(machine.label, roster()));
      return { machineId: machine.machineId, label: machine.label };
    }
    const { machineId: preferred } = await this.preferred(botId, channelId);
    const chosen = usable.find(machine => machine.machineId === preferred) ?? (usable.length === 1 ? usable[0] : undefined);
    if (chosen) return { machineId: chosen.machineId, label: chosen.label };
    if (usable.length > 1) throw new ApiError(409, `${pick.code}_machine_ambiguous`, pick.ambiguous(roster()));
    if (machines.some(machine => machine.connected && pick.state(machine) === "off")) throw new ApiError(409, `${pick.code}_machine_off`, pick.allOff(roster()));
    throw new ApiError(409, `${pick.code}_machine_offline`, pick.noneConnected(roster()));
  }

  /** Grants a Mac reports; turning Messages on or off there withdraws every send permission. */
  private async reportMessages(machineId: string, raw: unknown) {
    const input = raw as Record<string, unknown> | undefined;
    const permissions = input && typeof input === "object" && !Array.isArray(input) && typeof input.enabled === "boolean"
      ? {
          fullDiskAccess: input.fullDiskAccess === true,
          automation: ["granted", "denied", "notAsked"].includes(input.automation as string) ? input.automation as string : "unknown",
          contacts: ["granted", "denied", "notAsked"].includes(input.contacts as string) ? input.contacts as string : "unknown",
        }
      : null;
    const enabled = permissions ? (input as { enabled: boolean }).enabled : false;
    await this.db.$transaction(async tx => {
      const row = await tx.hostMachine.findUnique({ where: { machineId }, select: { messagesEnabled: true } });
      if (!row) return;
      if (row.messagesEnabled !== enabled) {
        await tx.messagesAllowedRecipient.deleteMany({ where: { machineId } });
        await tx.hostMachine.update({ where: { machineId }, data: { messagesSendWithoutAsking: false } });
      }
      await tx.hostMachine.update({ where: { machineId }, data: { messagesEnabled: enabled, messagesPermissions: permissions ?? Prisma.DbNull } });
    });
  }

  /** Screen control state a Mac reports. A heartbeat without it (an older app, not a Mac) clears it. */
  private async reportScreen(machineId: string, raw: unknown) {
    if (this.grantGuard?.isEnterpriseMode()) return;
    const input = raw as Record<string, unknown> | undefined;
    const reported = !!input && typeof input === "object" && !Array.isArray(input) && typeof input.enabled === "boolean";
    const enabled = reported ? (input.enabled as boolean) : false;
    await this.db.hostMachine.updateMany({
      where: { machineId },
      data: reported
        ? { screenEnabled: enabled, screenPermissions: { screenRecording: input.screenRecording === true, accessibility: input.accessibility === true } }
        : { screenEnabled: false, screenPermissions: Prisma.DbNull },
    });
    if (!enabled) {
      this.onScreenRevoke(machineId);
    }
  }

  async messagesSettings(machineId: string) {
    const row = await this.db.hostMachine.findUnique({ where: { machineId }, include: { messagesAllowedRecipients: { orderBy: { createdAt: "asc" } } } });
    if (!row) throw new ApiError(404, "machine_not_found", "Computer not found");
    return {
      machineId,
      sendWithoutAsking: row.messagesSendWithoutAsking,
      allowedRecipients: row.messagesAllowedRecipients.map(({ recipient, recipientName }) => ({ recipient, recipientName })),
    };
  }

  async updateMessagesSettings(machineId: string, raw: unknown) {
    const input = raw as { sendWithoutAsking?: unknown; removeRecipient?: unknown };
    if (!input || typeof input !== "object") throw new ApiError(400, "messages_settings_invalid", "Invalid Messages settings");
    const row = await this.db.hostMachine.findUnique({ where: { machineId }, select: { messagesEnabled: true } });
    if (!row) throw new ApiError(404, "machine_not_found", "Computer not found");
    if (typeof input.sendWithoutAsking === "boolean") {
      if (input.sendWithoutAsking && !row.messagesEnabled) throw new ApiError(409, "messages_off", "Turn on Messages on this Mac first");
      await this.db.hostMachine.update({ where: { machineId }, data: { messagesSendWithoutAsking: input.sendWithoutAsking } });
    }
    if (typeof input.removeRecipient === "string") await this.db.messagesAllowedRecipient.deleteMany({ where: { machineId, recipient: input.removeRecipient } });
    return this.messagesSettings(machineId);
  }

  /** Runs one desktop capability on a connected Mac through its relay channel. */
  async callCapability(
    machineId: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
    scopeContext?: MachineRouteScopeContext
  ): Promise<Record<string, any>> {
    const inferredCapability =
      scopeContext?.capability ??
      (typeof body.capability === "string"
        ? body.capability
        : typeof body.action === "string"
          ? body.action
          : typeof body.type === "string"
            ? body.type
            : "capability");
    await this.assertRoutable(machineId, { ...scopeContext, capability: inferredCapability });
    const response = await this.relay.forward(machineId, HOST_BRIDGE_PATHS.capabilities, new Request(`http://desktop${HOST_BRIDGE_PATHS.capabilities}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), ...(signal ? { signal } : {}),
    }));
    const value = await response.json().catch(() => ({})) as Record<string, any>;
    if (!response.ok) throw new ApiError(502, "machine_operation_failed", typeof value.error === "string" ? value.error : `The computer rejected the operation (${response.status})`);
    return value;
  }

  /** Whether a send from this Mac to this recipient skips the approval card. */
  async messagesSendAllowed(machineId: string, recipient: string | undefined) {
    const row = await this.db.hostMachine.findUnique({ where: { machineId }, select: { messagesEnabled: true, messagesSendWithoutAsking: true } });
    if (!row?.messagesEnabled) return false;
    if (row.messagesSendWithoutAsking) return true;
    return !!recipient && !!await this.db.messagesAllowedRecipient.findUnique({ where: { machineId_recipient: { machineId, recipient: messagesRecipientKey(recipient) } } });
  }

  async allowMessagesRecipient(machineId: string, recipient: string, recipientName?: string | null) {
    const row = await this.db.hostMachine.findUnique({ where: { machineId }, select: { messagesEnabled: true } });
    if (!row?.messagesEnabled) throw new ApiError(409, "messages_off", "Messages is turned off on this Mac");
    const key = messagesRecipientKey(recipient);
    await this.db.messagesAllowedRecipient.upsert({
      where: { machineId_recipient: { machineId, recipient: key } },
      create: { machineId, recipient: key, recipientName: recipientName ?? null },
      update: { recipientName: recipientName ?? undefined },
    });
  }

  private async sessionValid(id: string | null) {
    if (id === null) return this.authDisabled;
    const session = await this.db.session.findUnique({ where: { id }, select: { expiresAt: true } });
    return !!session && session.expiresAt > new Date();
  }

  private async probe(bridgeUrl: string) {
    const response = await this.fetcher(`${bridgeUrl}${HOST_BRIDGE_PATHS.machines}`, { method: "POST", headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" }, body: "{}", redirect: "error", signal: AbortSignal.timeout(5_000) });
    if (!response.ok) throw new ApiError(409, "machine_unavailable", "The computer did not accept the deployment bridge token. Open its desktop app and check the address.");
    const machines = parseHostMachinesResponse(await response.json()).machines;
    if (machines.length !== 1) throw new ApiError(409, "machine_identity_invalid", "The endpoint must identify one physical computer");
    return machines[0]!;
  }

  async save(raw: unknown) {
    const input = raw as { bridgeUrl?: unknown };
    if (!input || typeof input.bridgeUrl !== "string") throw new ApiError(400, "machine_url_required", "Enter the computer's bridge URL");
    let url: URL; try { url = new URL(input.bridgeUrl); } catch { throw new ApiError(400, "machine_url_invalid", "Use an HTTP or HTTPS bridge URL"); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== "/") throw new ApiError(400, "machine_url_invalid", "Use an HTTP or HTTPS origin without credentials, paths or query parameters");
    const machine = await this.probe(url.origin);
    const existing = await this.db.hostMachine.findUnique({ where: { machineId: machine.machineId } });
    if (existing && (existing.transport === "relay" || existing.bridgeUrl !== url.origin)) throw new ApiError(409, "machine_identity_conflict", "This computer ID already belongs to another connection");
    return this.db.hostMachine.upsert({ where: { machineId: machine.machineId }, create: { machineId: machine.machineId, label: machine.label, bridgeUrl: url.origin, lastSeenAt: new Date() }, update: { label: machine.label, lastSeenAt: new Date(), enabled: true } });
  }

  async enroll(raw: unknown, authSessionId: string | null) {
    const input = raw as { machineId?: unknown; label?: unknown; deviceKind?: unknown; hardwareFingerprint?: unknown };
    if (!input || typeof input.machineId !== "string" || !/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(input.machineId) || typeof input.label !== "string" || !input.label.trim() || input.label.length > 200) throw new ApiError(400, "machine_identity_invalid", "Invalid desktop identity");
    const deviceKind = parseDeviceKind(input.deviceKind);
    const hardwareFingerprint = parseHardwareFingerprint(input.hardwareFingerprint);
    if (!await this.sessionValid(authSessionId)) throw new ApiError(401, "unauthorized", "Sign in again to connect this computer");
    const machineId = input.machineId;
    const label = input.label.trim();
    const credential = randomBytes(32).toString("base64url");
    const replacedIds: string[] = [];
    await this.db.$transaction(async tx => {
      const existing = await tx.hostMachine.findUnique({ where: { machineId } });
      if (existing && (!existing.enabled || existing.transport !== "relay")) throw new ApiError(403, "machine_disabled", "This computer is disabled. Enable it in Connected computers before reconnecting.");

      const duplicates = hardwareFingerprint
        ? await tx.hostMachine.findMany({
            where: {
              hardwareFingerprint,
              transport: "relay",
              machineId: { not: machineId },
            },
            orderBy: [{ updatedAt: "desc" }],
            include: { messagesAllowedRecipients: true },
          })
        : [];
      if (!existing && duplicates.length > 0 && duplicates.every(row => !row.enabled)) {
        throw new ApiError(403, "machine_disabled", "This computer is disabled. Enable it in Connected computers before reconnecting.");
      }

      const inheritedSendWithoutAsking = !existing && duplicates.some(row => row.enabled && row.messagesSendWithoutAsking);
      const inheritedLastSeenAt = existing?.lastSeenAt ?? duplicates.find(row => row.lastSeenAt)?.lastSeenAt ?? null;
      const createData = {
        machineId,
        label,
        deviceKind: deviceKind ?? (duplicates[0]?.deviceKind ? normalizeDeviceKind(duplicates[0].deviceKind) : "desktop"),
        hardwareFingerprint: hardwareFingerprint ?? null,
        transport: "relay",
        credentialHash: hash(credential),
        authSessionId,
        lastSeenAt: inheritedLastSeenAt,
        messagesSendWithoutAsking: inheritedSendWithoutAsking,
      };
      const updateData = {
        label,
        ...(deviceKind ? { deviceKind } : {}),
        ...(hardwareFingerprint ? { hardwareFingerprint } : {}),
        transport: "relay",
        credentialHash: hash(credential),
        authSessionId,
      };
      await tx.hostMachine.upsert({ where: { machineId }, create: createData, update: updateData });

      if (duplicates.length > 0) {
        const duplicateIds = duplicates.map(row => row.machineId);
        replacedIds.push(...duplicateIds);
        for (const duplicate of duplicates) {
          for (const recipient of duplicate.messagesAllowedRecipients) {
            await tx.messagesAllowedRecipient.upsert({
              where: { machineId_recipient: { machineId, recipient: recipient.recipient } },
              create: { machineId, recipient: recipient.recipient, recipientName: recipient.recipientName },
              update: {},
            });
          }
        }
        await tx.hostMachineGrant.updateMany({
          where: { machineId: { in: duplicateIds } },
          data: { machineId },
        });
        const networkRows = await tx.browserNetworkSettings.findMany({
          where: {
            OR: [
              { machineId: { in: duplicateIds } },
              { sourceOrder: { hasSome: duplicateIds } },
            ],
          },
        });
        const duplicateIdSet = new Set(duplicateIds);
        for (const row of networkRows) {
          const nextMachineId = row.machineId && duplicateIdSet.has(row.machineId) ? machineId : row.machineId;
          const nextSourceOrder: string[] = [];
          for (const source of row.sourceOrder) {
            const mapped = duplicateIdSet.has(source) ? machineId : source;
            if (!nextSourceOrder.includes(mapped)) nextSourceOrder.push(mapped);
          }
          await tx.browserNetworkSettings.update({
            where: { id: row.id },
            data: { machineId: nextMachineId, sourceOrder: nextSourceOrder },
          });
        }
        await tx.hostMachine.deleteMany({ where: { machineId: { in: duplicateIds } } });
      }
    });
    for (const id of [machineId, ...replacedIds]) {
      this.relay.disconnect(id);
      this.onNetworkRevoke(id);
      this.onScreenRevoke(id);
    }
    return { machineId, credential };
  }

  async noteConnected(machineId: string) {
    await this.db.hostMachine.updateMany({
      where: { machineId, enabled: true, transport: "relay" },
      data: { lastSeenAt: new Date() },
    });
  }

  async authenticate(request: Request) {
    const machineId = request.headers.get("x-outcomego-machine-id") ?? "";
    const credential = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
    const row = machineId.length <= 128 ? await this.db.hostMachine.findUnique({ where: { machineId } }) : null;
    if (!row?.enabled || row.transport !== "relay" || !row.credentialHash || !credential || !timingSafeEqual(Buffer.from(hash(credential)), Buffer.from(row.credentialHash)) || !await this.sessionValid(row.authSessionId)) {
      throw new ApiError(401, "machine_unauthorized", "Computer enrollment is no longer authorized");
    }
    return row;
  }

  async assertRoutable(machineId: string, scopeContext?: MachineRouteScopeContext) {
    if (this.grantGuard?.isEnterpriseMode()) {
      await this.grantGuard.assertAuthorized({
        machineId,
        ownerUserId: scopeContext?.ownerUserId,
        scopeType: scopeContext?.scopeType,
        scopeId: scopeContext?.scopeId,
        capability: scopeContext?.capability?.trim() || "bridge",
      });
    }
    const row = await this.db.hostMachine.findUnique({ where: { machineId } });
    if (!row?.enabled || row.transport !== "relay" || !await this.sessionValid(row.authSessionId)) throw new ApiError(403, "machine_unavailable", "This computer is not available");
  }

  async preferred(botId: string, channelId?: string) {
    if (!/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(botId) || (channelId && !/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(channelId))) throw new ApiError(400, "machine_context_invalid", "Invalid conversation context");
    const latest = await this.db.channelMessage.findFirst({
      where: { sender: "user", ...(channelId ? { channelId } : {}), channel: { archivedAt: null, members: { some: { botId } } } },
      orderBy: { sequence: "desc" }, select: { metadata: true },
    });
    const metadata = latest?.metadata as Record<string, unknown> | undefined;
    const machineId = typeof metadata?.sourceMachineId === "string" ? metadata.sourceMachineId : undefined;
    // Keep a disabled/offline choice so routing fails explicitly instead of
    // silently moving a private operation onto another computer.
    return { machineId: machineId && await this.db.hostMachine.findUnique({ where: { machineId }, select: { machineId: true } }) ? machineId : null };
  }

  async observe(raw: unknown) {
    const input = raw as { machineId?: unknown; connected?: unknown };
    if (typeof input?.machineId !== "string" || typeof input.connected !== "boolean") throw new ApiError(400, "machine_observation_invalid", "Invalid computer status");
    await this.db.hostMachine.updateMany({ where: { machineId: input.machineId, transport: "direct" }, data: { lastSeenAt: input.connected ? new Date() : null } });
    return { updated: true };
  }

  async heartbeat(machineId: string, raw: unknown) {
    const input = raw as { label?: unknown };
    if (typeof input?.label !== "string" || !input.label.trim() || input.label.length > 200) throw new ApiError(400, "machine_identity_invalid", "Invalid desktop status");
    const updated = await this.db.hostMachine.updateMany({ where: { machineId, enabled: true, transport: "relay" }, data: { label: input.label.trim(), lastSeenAt: new Date() } });
    if (!updated.count) return;
    await this.reportMessages(machineId, (raw as { messages?: unknown }).messages);
    await this.reportScreen(machineId, (raw as { screen?: unknown }).screen);
  }

  async revokeSession(authSessionId: string) {
    const rows = await this.db.hostMachine.findMany({ where: { authSessionId }, select: { machineId: true } });
    await this.db.hostMachine.updateMany({ where: { authSessionId }, data: { credentialHash: null, lastSeenAt: null } });
    for (const row of rows) { this.relay.disconnect(row.machineId); this.onNetworkRevoke(row.machineId); this.onScreenRevoke(row.machineId); }
  }

  async setEnabled(machineId: string, enabled: boolean) {
    await this.db.hostMachine.update({ where: { machineId }, data: { enabled, ...(!enabled ? { credentialHash: null, lastSeenAt: null } : {}) } });
    if (!enabled) {
      this.relay.disconnect(machineId);
      this.onNetworkRevoke(machineId);
      this.onScreenRevoke(machineId);
      if (this.grantGuard) {
        await this.grantGuard.revokeAllForMachine(machineId, "machine_disabled").catch(() => undefined);
      }
    }
    return { updated: true };
  }
  /** Forgets a computer. A desktop app that is still signed in there joins again as new. */
  async remove(machineId: string) {
    await this.db.hostMachine.deleteMany({ where: { machineId } });
    this.relay.disconnect(machineId);
    this.onNetworkRevoke(machineId);
    this.onScreenRevoke(machineId);
    return { removed: true };
  }

  /** Removes stale offline or duplicate offline device rows without touching any online device. */
  async cleanup(raw?: unknown) {
    const input = (raw && typeof raw === "object" ? raw : {}) as { mode?: unknown; excludeMachineId?: unknown };
    const mode: MachineCleanupMode = input.mode === undefined || input.mode === "offline"
      ? "offline"
      : input.mode === "duplicates"
        ? "duplicates"
        : (() => { throw new ApiError(400, "machine_cleanup_invalid", "Invalid cleanup mode"); })();
    const excludeMachineId = typeof input.excludeMachineId === "string" ? input.excludeMachineId : undefined;

    const rows = await this.db.hostMachine.findMany({ orderBy: { createdAt: "asc" } });
    const statusById = new Map((await this.list(false)).map(item => [item.machineId, item]));
    const isProtected = (machineId: string) =>
      machineId === excludeMachineId || Boolean(statusById.get(machineId)?.connected);

    let toRemove: string[] = [];
    if (mode === "offline") {
      toRemove = rows.filter(row => !isProtected(row.machineId)).map(row => row.machineId);
    } else {
      const rank = (row: (typeof rows)[number]) => {
        const connected = Boolean(statusById.get(row.machineId)?.connected);
        const current = row.machineId === excludeMachineId;
        const hasFp = row.hardwareFingerprint ? 1 : 0;
        const seen = row.lastSeenAt?.getTime() ?? 0;
        const created = row.createdAt.getTime();
        return [current ? 1 : 0, connected ? 1 : 0, row.enabled ? 1 : 0, hasFp, seen, created] as const;
      };
      const compareDesc = (a: (typeof rows)[number], b: (typeof rows)[number]) => {
        const ra = rank(a);
        const rb = rank(b);
        for (let i = 0; i < ra.length; i += 1) {
          if (ra[i]! !== rb[i]!) return rb[i]! - ra[i]!;
        }
        return 0;
      };

      const removeSet = new Set<string>();
      // 1. Deduplicate any rows sharing the exact same hardwareFingerprint.
      const byFingerprint = new Map<string, typeof rows>();
      for (const row of rows) {
        if (!row.hardwareFingerprint) continue;
        const list = byFingerprint.get(row.hardwareFingerprint) ?? [];
        list.push(row);
        byFingerprint.set(row.hardwareFingerprint, list);
      }
      for (const group of byFingerprint.values()) {
        if (group.length <= 1) continue;
        for (const candidate of [...group].sort(compareDesc).slice(1)) {
          if (!isProtected(candidate.machineId)) removeSet.add(candidate.machineId);
        }
      }

      // 2. Deduplicate legacy rows (without hardwareFingerprint) against same-kind, same-label records.
      const byLabel = new Map<string, typeof rows>();
      for (const row of rows) {
        if (removeSet.has(row.machineId)) continue;
        const key = `${normalizeDeviceKind(row.deviceKind)}:${row.label.trim().toLowerCase()}`;
        const list = byLabel.get(key) ?? [];
        list.push(row);
        byLabel.set(key, list);
      }
      for (const group of byLabel.values()) {
        if (group.length <= 1) continue;
        const sorted = [...group].sort(compareDesc);
        for (const candidate of sorted.slice(1)) {
          // Never drop a row that has its own distinct hardwareFingerprint.
          if (candidate.hardwareFingerprint) continue;
          if (!isProtected(candidate.machineId)) removeSet.add(candidate.machineId);
        }
      }
      toRemove = [...removeSet];
    }

    if (toRemove.length > 0) {
      await this.db.hostMachine.deleteMany({ where: { machineId: { in: toRemove } } });
      for (const id of toRemove) {
        this.relay.disconnect(id);
        this.onNetworkRevoke(id);
        this.onScreenRevoke(id);
      }
    }
    return { removedCount: toRemove.length, removedMachineIds: toRemove };
  }
  async display(computerId?: string | null) {
    if (computerId) {
      const row = await this.db.computerDisplaySettings.findUnique({ where: { computerId } });
      if (row) return row;
    }
    return await this.db.computerDisplaySettings.findUnique({ where: { id: "global" } }) ?? { width: 1280, height: 800 };
  }
  async saveDisplay(raw: unknown, computerId?: string | null) {
    const value = raw as { width: number; height: number };
    if (!value || !Number.isInteger(value.width) || !Number.isInteger(value.height) || value.width < 640 || value.width > 7680 || value.height < 480 || value.height > 4320) throw new ApiError(400, "invalid_display", "Choose a width of 640–7680 and height of 480–4320 pixels");
    if (computerId) {
      const id = `computer:${computerId}`;
      return this.db.computerDisplaySettings.upsert({
        where: { computerId },
        create: { id, computerId, width: value.width, height: value.height },
        update: { width: value.width, height: value.height },
      });
    }
    return this.db.computerDisplaySettings.upsert({ where: { id: "global" }, create: { id: "global", width: value.width, height: value.height }, update: { width: value.width, height: value.height } });
  }
}
