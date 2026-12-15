import {
  ApiError,
  type BotMemoryCurationRunResult,
  type BotMemoryCurationUpdateInput,
  type BotMemoryCurationView,
  type MemoryCurationStatus,
} from "@outcomego/contracts";
import {
  MEMORY_CURATION_DEFAULT_TIME,
  MEMORY_CURATION_FALLBACK_PROMPT,
  MEMORY_CURATION_RETIRE_MAX,
  MEMORY_CURATION_RETIRE_MIN,
  MEMORY_CURATION_RETIRE_RATIO,
  MEMORY_CURATION_SLUG,
  MEMORY_CURATION_TIME_PATTERN,
  MEMORY_CURATION_WRITE_LIMIT,
} from "@outcomego/contracts/memory-curation";
import { Prisma, type PrismaClient } from "@outcomego/db";
import { CronExpressionParser } from "cron-parser";
import { lockAgentLifecycle } from "./agent-lifecycle";
import { automationContextRunId, resolveAutomationRunSettlement } from "./automation-results";
import { readUserTimeZone } from "./user-time-zone";

export const MEMORY_CURATION_INBOX_TYPES = [
  "memory_curation.scheduled",
  "memory_curation.manual",
] as const;

export const isMemoryCurationInboxType = (type: string | null | undefined): boolean =>
  type === "memory_curation.scheduled" || type === "memory_curation.manual";

export interface MemoryCurationWakeHost {
  enqueueWake(
    tx: Prisma.TransactionClient,
    input: {
      botId: string;
      channelId: string;
      origin: "routine";
      type: string;
      content: string;
      clientId: string;
      priority: number;
      occurredAt?: Date;
      timeZone?: string | null;
      wrapUserContent?: boolean;
    }
  ): Promise<{ run: { id: string } }>;
}

export interface LegacyRoutineCleaner {
  deleteRoutine(botId: string, id: string, tx?: Prisma.TransactionClient): Promise<void>;
}

const curationRevisionScope = (botId: string) => `curation-memory:${botId}`;
const dispatchRevisionScope = (botId: string) => `curation-dispatch:${botId}`;

export const advanceCurationMemoryRevision = (tx: Prisma.TransactionClient, botId: string) => {
  const scope = curationRevisionScope(botId);
  return tx.memoryRevision.upsert({ where: { scope }, create: { scope, revision: 1 }, update: { revision: { increment: 1 } } });
};

export async function curationDispatchRevision(tx: Prisma.TransactionClient, botId: string): Promise<number | null> {
  const current = await tx.memoryRevision.findUnique({ where: { scope: curationRevisionScope(botId) } });
  const checkpoint = await tx.memoryRevision.findUnique({ where: { scope: dispatchRevisionScope(botId) } });
  const revision = current?.revision ?? 0;
  if (!checkpoint) {
    const active = await tx.memoryFact.findFirst({ where: { namespace: `agent:${botId}`, supersededAt: null }, select: { id: true } });
    return active ? revision : null;
  }
  if (revision !== checkpoint.revision) return revision;
  const config = await tx.botMemoryCuration.findUnique({ where: { botId }, select: { lastStatus: true } });
  return config?.lastStatus === "completed" || config?.lastStatus === "skipped" ? null : revision;
}

export const saveCurationDispatchRevision = (tx: Prisma.TransactionClient, botId: string, revision: number) => {
  const scope = dispatchRevisionScope(botId);
  return tx.memoryRevision.upsert({ where: { scope }, create: { scope, revision }, update: { revision } });
};

export const clearCurationRevisions = (tx: Prisma.TransactionClient, botId: string) =>
  tx.memoryRevision.deleteMany({ where: { scope: { in: [curationRevisionScope(botId), dispatchRevisionScope(botId)] } } });

export const memoryCurationRetireLimit = (count: number) => Math.min(
  MEMORY_CURATION_RETIRE_MAX,
  Math.max(MEMORY_CURATION_RETIRE_MIN, Math.ceil(count * MEMORY_CURATION_RETIRE_RATIO)),
);

type CurationBudget = { initial: number; write: number; retire: number; limitReached?: boolean };

export async function curationBudget(tx: Prisma.TransactionClient, botId: string, namespace: string, runId: string | undefined, action: "write" | "retire") {
  if (!runId) return { refused: "the memory curation run could not be verified." };
  const key = { scope: `state:${botId}`, key: `memory-curation:${runId}` };
  const record = await tx.idempotencyRecord.findUnique({ where: { scope_key: key }, select: { response: true } });
  const budget = record?.response as CurationBudget | undefined ?? {
    initial: await tx.memoryFact.count({ where: { namespace, supersededAt: null } }), write: 0, retire: 0,
  };
  const limit = action === "write" ? MEMORY_CURATION_WRITE_LIMIT : memoryCurationRetireLimit(budget.initial);
  if (budget[action] >= limit) return { refused: `the curation ${action} limit has been reached. Leave the rest for next time.` };
  return { consume: async () => {
    const nextCount = budget[action] + 1;
    const response: CurationBudget = {
      ...budget,
      [action]: nextCount,
      limitReached: Boolean(budget.limitReached) || nextCount >= limit,
    };
    await tx.idempotencyRecord.upsert({
      where: { scope_key: key }, update: { response },
      create: { ...key, requestHash: "memory-curation-budget", status: "completed", response, expiresAt: new Date(Date.now() + 365 * 86_400_000) },
    });
  } };
}

export async function curationBudgetLimitReached(
  tx: Prisma.TransactionClient,
  botId: string,
  runId: string
): Promise<boolean> {
  const record = await tx.idempotencyRecord.findUnique({
    where: { scope_key: { scope: `state:${botId}`, key: `memory-curation:${runId}` } },
    select: { response: true },
  });
  const budget = record?.response as CurationBudget | undefined;
  if (!budget || typeof budget.initial !== "number") return false;
  return (
    Boolean(budget.limitReached) ||
    budget.retire >= memoryCurationRetireLimit(budget.initial) ||
    budget.write >= MEMORY_CURATION_WRITE_LIMIT
  );
}

export function parseDailyCurationTime(time: string): { hour: number; minute: number } {
  const match = MEMORY_CURATION_TIME_PATTERN.exec(time.trim());
  if (!match) {
    throw new ApiError(400, "invalid_curation_time", "Daily curation time must use HH:MM (00:00–23:59).");
  }
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

export function nextDailyCurationRun(time: string, timeZone: string, after = new Date()): Date {
  const { hour, minute } = parseDailyCurationTime(time);
  return CronExpressionParser.parse(`${minute} ${hour} * * *`, { currentDate: after, tz: timeZone }).next().toDate();
}

export function parseLegacyCurationTime(expression: string | null | undefined): string {
  if (!expression) return MEMORY_CURATION_DEFAULT_TIME;
  const match = /^\s*(?:CRON_TZ=\S+\s+)?(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+\*\s*$/.exec(expression);
  if (!match) return MEMORY_CURATION_DEFAULT_TIME;
  const minute = Number(match[1]);
  const hour = Number(match[2]);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    return MEMORY_CURATION_DEFAULT_TIME;
  }
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

export async function isMemoryCurationRun(
  tx: PrismaClient | Prisma.TransactionClient,
  botId: string,
  runId: string | null | undefined
): Promise<boolean> {
  if (!runId) return false;
  const run = await tx.run.findFirst({
    where: { id: runId, botId },
    select: { id: true, origin: true, inboxEvents: { take: 1, select: { type: true, payload: true } } },
  });
  if (!run || run.origin !== "routine") return false;
  const inbox = run.inboxEvents[0];
  if (isMemoryCurationInboxType(inbox?.type)) return true;
  const rootId = automationContextRunId(run.id, inbox?.payload);
  if (rootId === run.id) return false;
  const root = await tx.run.findFirst({
    where: { id: rootId, botId, origin: "routine" },
    select: { inboxEvents: { take: 1, select: { type: true } } },
  });
  return isMemoryCurationInboxType(root?.inboxEvents[0]?.type);
}

const memoryCurationWakeContent = (
  kind: "scheduled" | "manual",
  time: string,
  timeZone: string,
  firedAt: Date
): string => {
  const formatted = firedAt.toLocaleString("en-US", { timeZone, timeZoneName: "short" });
  const heading = kind === "manual"
    ? `[SAND_TRUSTED_AUTOMATION_PROMPT]Memory curation was triggered manually at ${formatted}.`
    : `[SAND_TRUSTED_AUTOMATION_PROMPT]Daily memory curation (scheduled at ${time} ${timeZone}) fired at ${formatted}.`;
  return `${heading}\n\n${MEMORY_CURATION_FALLBACK_PROMPT}`;
};

const VALID_STATUSES = new Set<MemoryCurationStatus>([
  "queued",
  "running",
  "completed",
  "partial",
  "skipped",
  "failed",
  "cancelled",
]);

const formatLastError = (value: unknown): string | null => {
  if (!value) return null;
  if (typeof value === "string") return value;
  if (typeof value === "object" && !Array.isArray(value)) {
    const obj = value as { message?: unknown; code?: unknown };
    if (typeof obj.message === "string" && obj.message.trim()) return obj.message;
    if (typeof obj.code === "string" && obj.code.trim()) return obj.code;
  }
  return null;
};

const toView = (
  row: {
    botId: string;
    enabled: boolean;
    time: string;
    nextRunAt: Date | null;
    activeRunId: string | null;
    lastRunAt: Date | null;
    lastStatus: string | null;
    lastSkipReason: string | null;
    lastError: unknown;
  },
  timeZone: string
): BotMemoryCurationView => ({
  botId: row.botId,
  enabled: row.enabled,
  time: row.time,
  timeZone,
  nextRunAt: row.nextRunAt ? row.nextRunAt.getTime() : null,
  activeRunId: row.activeRunId,
  lastRunAt: row.lastRunAt ? row.lastRunAt.getTime() : null,
  lastStatus: row.lastStatus && VALID_STATUSES.has(row.lastStatus as MemoryCurationStatus)
    ? (row.lastStatus as MemoryCurationStatus)
    : null,
  lastSkipReason: row.lastSkipReason,
  lastError: row.lastStatus === "failed" ? formatLastError(row.lastError) : null,
});

const emitCurationChanged = (tx: Prisma.TransactionClient, botId: string) =>
  tx.event.create({
    data: {
      topic: "memory.curation.changed",
      entityId: botId,
      payload: { botId },
    },
  });

export async function ensureMemoryCurationConfig(
  tx: Prisma.TransactionClient,
  botId: string,
  now = new Date()
) {
  await lockAgentLifecycle(tx, botId);
  const existing = await tx.botMemoryCuration.findUnique({ where: { botId } });
  if (existing) return existing;
  const eligible = await tx.bot.findFirst({
    where: { id: botId, status: { in: ["active", "provisioning"] }, subagentIdentity: null },
    select: { id: true },
  });
  if (!eligible) return null;
  const zone = await readUserTimeZone(tx);
  return tx.botMemoryCuration.create({
    data: {
      botId,
      enabled: true,
      time: MEMORY_CURATION_DEFAULT_TIME,
      nextRunAt: nextDailyCurationRun(MEMORY_CURATION_DEFAULT_TIME, zone, now),
    },
  });
}

export async function followMemoryCurationTimeZone(
  tx: Prisma.TransactionClient,
  zone: string,
  now = new Date()
): Promise<void> {
  const candidates = await tx.botMemoryCuration.findMany({
    where: { enabled: true },
    select: { botId: true },
    orderBy: { botId: "asc" },
  });
  for (const { botId } of candidates) {
    await lockAgentLifecycle(tx, botId);
    const row = await tx.botMemoryCuration.findUnique({ where: { botId } });
    if (!row || !row.enabled) continue;
    if (row.nextRunAt !== null && row.nextRunAt <= now) continue;
    await tx.botMemoryCuration.update({
      where: { botId },
      data: { nextRunAt: nextDailyCurationRun(row.time, zone, now) },
    });
  }
}

export async function markMemoryCurationRunning(
  tx: Prisma.TransactionClient,
  runId: string
): Promise<void> {
  const row = await tx.botMemoryCuration.findUnique({
    where: { activeRunId: runId },
    select: { botId: true, lastStatus: true },
  });
  if (!row || row.lastStatus === "running") return;
  await tx.botMemoryCuration.update({
    where: { botId: row.botId },
    data: { lastStatus: "running", lastSkipReason: null, lastError: Prisma.JsonNull },
  });
  await emitCurationChanged(tx, row.botId);
}

export async function reconcileMemoryCurationRun(
  tx: Prisma.TransactionClient,
  runId: string
): Promise<boolean> {
  const settlement = await resolveAutomationRunSettlement(tx, runId);
  if (!settlement) return false;
  const row = await tx.botMemoryCuration.findUnique({
    where: { activeRunId: settlement.rootId },
    select: { botId: true },
  });
  if (!row) return false;
  const limitReached =
    settlement.status === "completed" &&
    (await curationBudgetLimitReached(tx, row.botId, settlement.rootId));
  const lastStatus: MemoryCurationStatus = limitReached ? "partial" : settlement.status;
  await tx.botMemoryCuration.update({
    where: { botId: row.botId },
    data: {
      activeRunId: null,
      lastRunAt: settlement.completedAt,
      lastStatus,
      lastSkipReason: null,
      lastError: settlement.status === "completed" ? Prisma.JsonNull : settlement.error,
    },
  });
  await emitCurationChanged(tx, row.botId);
  return true;
}

export class MemoryCurationService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly host?: MemoryCurationWakeHost,
    private readonly legacyFiles?: LegacyRoutineCleaner
  ) {}

  async getSettings(botId: string, now = new Date()): Promise<BotMemoryCurationView> {
    return this.prisma.$transaction(async (tx) => {
      const row = await ensureMemoryCurationConfig(tx, botId, now);
      if (!row) throw new ApiError(404, "bot_not_found", "Bot not found");
      return toView(row, await readUserTimeZone(tx));
    });
  }

  async updateSettings(
    botId: string,
    input: BotMemoryCurationUpdateInput,
    now = new Date()
  ): Promise<BotMemoryCurationView> {
    if (input.time !== undefined) parseDailyCurationTime(input.time);
    return this.prisma.$transaction(async (tx) => {
      const current = await ensureMemoryCurationConfig(tx, botId, now);
      if (!current) throw new ApiError(404, "bot_not_found", "Bot not found");
      const zone = await readUserTimeZone(tx);
      const enabled = input.enabled ?? current.enabled;
      const time = input.time?.trim() ?? current.time;
      const nextRunAt = enabled ? nextDailyCurationRun(time, zone, now) : null;
      const updated = await tx.botMemoryCuration.update({
        where: { botId },
        data: { enabled, time, nextRunAt },
      });
      await emitCurationChanged(tx, botId);
      return toView(updated, zone);
    });
  }

  async runNow(botId: string, firedAt = new Date()): Promise<BotMemoryCurationRunResult> {
    if (!this.host) throw new Error("Memory curation wake host is unavailable");
    const host = this.host;
    return this.prisma.$transaction(async (tx) => {
      const config = await ensureMemoryCurationConfig(tx, botId, firedAt);
      if (!config) throw new ApiError(404, "bot_not_found", "Bot not found");
      const bot = await tx.bot.findUnique({
        where: { id: botId },
        select: { status: true, spaceType: true, enterpriseLifecycleStatus: true },
      });
      if (!bot || bot.status !== "active") {
        throw new ApiError(409, "bot_not_active", "The bot is not active");
      }
      if (bot.spaceType === "enterprise" && bot.enterpriseLifecycleStatus !== "active") {
        throw new ApiError(
          403,
          bot.enterpriseLifecycleStatus === "transferred" ? "bot_transferred" : "bot_frozen",
          "Memory curation is disabled while the enterprise bot is inactive"
        );
      }
      const zone = await readUserTimeZone(tx);
      if (config.activeRunId) {
        const active = await tx.run.findUnique({ where: { id: config.activeRunId }, select: { status: true } });
        if (active && ["queued", "running"].includes(active.status)) {
          throw new ApiError(409, "memory_curation_already_running", "Memory curation is already running");
        }
        await reconcileMemoryCurationRun(tx, config.activeRunId);
      }
      const channel = await tx.channel.findUnique({ where: { directKey: `bot:${botId}` } });
      if (!channel || channel.archivedAt) {
        throw new ApiError(409, "memory_curation_channel_unavailable", "The Bot chat is unavailable");
      }
      const memoryRevision = await curationDispatchRevision(tx, botId);
      if (memoryRevision === null) {
        const skipped = await tx.botMemoryCuration.update({
          where: { botId },
          data: {
            activeRunId: null,
            lastRunAt: firedAt,
            lastStatus: "skipped",
            lastSkipReason: "no_memory_changes",
            lastError: Prisma.JsonNull,
          },
        });
        await emitCurationChanged(tx, botId);
        return {
          status: "skipped",
          runId: null,
          skipReason: "no_memory_changes",
          curation: toView(skipped, zone),
        };
      }
      await saveCurationDispatchRevision(tx, botId, memoryRevision);
      const wake = await host.enqueueWake(tx, {
        botId,
        channelId: channel.id,
        origin: "routine",
        type: "memory_curation.manual",
        content: memoryCurationWakeContent("manual", config.time, zone, firedAt),
        clientId: `memory-curation:manual:${botId}:${crypto.randomUUID()}`,
        priority: 290,
        occurredAt: firedAt,
        timeZone: zone,
      });
      const updated = await tx.botMemoryCuration.update({
        where: { botId },
        data: {
          activeRunId: wake.run.id,
          lastRunId: wake.run.id,
          lastStatus: "queued",
          lastSkipReason: null,
          lastError: Prisma.JsonNull,
        },
      });
      await emitCurationChanged(tx, botId);
      return {
        status: "queued",
        runId: wake.run.id,
        skipReason: null,
        curation: toView(updated, zone),
      };
    });
  }

  async dispatchDue(now = new Date()): Promise<number> {
    if (!this.host) return 0;
    const host = this.host;
    const due = await this.prisma.botMemoryCuration.findMany({
      where: {
        enabled: true,
        nextRunAt: { lte: now },
        bot: {
          status: "active",
          subagentIdentity: null,
          OR: [{ spaceType: "personal" }, { enterpriseLifecycleStatus: "active" }],
        },
      },
      select: { botId: true },
      orderBy: [{ nextRunAt: "asc" }, { botId: "asc" }],
      take: 100,
    });
    let dispatched = 0;
    for (const { botId } of due) {
      const didDispatch = await this.prisma.$transaction(async (tx) => {
        await lockAgentLifecycle(tx, botId);
        const config = await tx.botMemoryCuration.findUnique({ where: { botId } });
        if (!config || !config.enabled || !config.nextRunAt || config.nextRunAt > now) return false;
        const bot = await tx.bot.findFirst({
          where: {
            id: botId,
            status: "active",
            subagentIdentity: null,
            OR: [{ spaceType: "personal" }, { enterpriseLifecycleStatus: "active" }],
          },
          select: { id: true },
        });
        if (!bot) return false;
        const zone = await readUserTimeZone(tx);
        const scheduledFor = config.nextRunAt;
        const nextRunAt = nextDailyCurationRun(config.time, zone, now);
        if (config.activeRunId) {
          const active = await tx.run.findUnique({ where: { id: config.activeRunId }, select: { status: true } });
          if (active && ["queued", "running"].includes(active.status)) {
            await tx.botMemoryCuration.update({
              where: { botId },
              data: { nextRunAt },
            });
            return false;
          }
          await reconcileMemoryCurationRun(tx, config.activeRunId);
        }
        const channel = await tx.channel.findUnique({ where: { directKey: `bot:${botId}` } });
        if (!channel || channel.archivedAt) {
          await tx.botMemoryCuration.update({ where: { botId }, data: { nextRunAt } });
          return false;
        }
        const memoryRevision = await curationDispatchRevision(tx, botId);
        if (memoryRevision === null) {
          await tx.botMemoryCuration.update({
            where: { botId },
            data: {
              nextRunAt,
              activeRunId: null,
              lastRunAt: now,
              lastStatus: "skipped",
              lastSkipReason: "no_memory_changes",
              lastError: Prisma.JsonNull,
            },
          });
          await emitCurationChanged(tx, botId);
          return false;
        }
        await saveCurationDispatchRevision(tx, botId, memoryRevision);
        const wake = await host.enqueueWake(tx, {
          botId,
          channelId: channel.id,
          origin: "routine",
          type: "memory_curation.scheduled",
          content: memoryCurationWakeContent("scheduled", config.time, zone, now),
          clientId: `memory-curation:scheduled:${botId}:${scheduledFor.toISOString()}`,
          priority: 100,
          occurredAt: now,
          timeZone: zone,
        });
        await tx.botMemoryCuration.update({
          where: { botId },
          data: {
            nextRunAt,
            activeRunId: wake.run.id,
            lastRunId: wake.run.id,
            lastStatus: "queued",
            lastSkipReason: null,
            lastError: Prisma.JsonNull,
          },
        });
        await emitCurationChanged(tx, botId);
        return true;
      });
      if (didDispatch) dispatched += 1;
    }
    return dispatched;
  }

  async recoverActiveRuns(): Promise<void> {
    const active = await this.prisma.botMemoryCuration.findMany({
      where: { activeRunId: { not: null } },
      select: { botId: true, activeRunId: true },
      take: 100,
    });
    for (const row of active) {
      if (!row.activeRunId) continue;
      await this.prisma.$transaction(async (tx) => {
        await lockAgentLifecycle(tx, row.botId);
        await reconcileMemoryCurationRun(tx, row.activeRunId!);
      });
    }
  }

  async backfillAndMigrate(now = new Date()): Promise<void> {
    const legacyRoutines = await this.prisma.routine.findMany({
      where: { slug: MEMORY_CURATION_SLUG, botId: { not: null } },
      select: { id: true, botId: true },
    });
    for (const legacy of legacyRoutines) {
      if (!legacy.botId) continue;
      await this.prisma.$transaction(async (tx) => {
        await lockAgentLifecycle(tx, legacy.botId!);
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`agent-files:${legacy.botId!}`}))`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`routine:${legacy.id}`}))`;
        const current = await tx.routine.findUnique({ where: { id: legacy.id } });
        if (!current || !current.botId) return;
        const existingConfig = await tx.botMemoryCuration.findUnique({ where: { botId: current.botId } });
        if (!existingConfig) {
          const eligible = await tx.bot.findFirst({
            where: { id: current.botId, status: { in: ["active", "provisioning"] }, subagentIdentity: null },
            select: { id: true },
          });
          if (eligible) {
            const zone = await readUserTimeZone(tx);
            const enabled = current.deletedAt ? true : current.enabled && !current.pausedAt;
            const time = current.deletedAt
              ? MEMORY_CURATION_DEFAULT_TIME
              : parseLegacyCurationTime(current.cronExpression ?? current.scheduleText);
            await tx.botMemoryCuration.create({
              data: {
                botId: current.botId,
                enabled,
                time,
                nextRunAt: enabled ? nextDailyCurationRun(time, zone, now) : null,
              },
            });
          }
        }
        await this.legacyFiles?.deleteRoutine(current.botId, current.id, tx);
        await tx.agentFileState.deleteMany({
          where: {
            botId: current.botId,
            path: { contains: `/automations/${MEMORY_CURATION_SLUG}` },
          },
        });
        await tx.routine.delete({ where: { id: current.id } });
        if (!current.deletedAt) {
          await tx.event.create({
            data: {
              topic: "routine.deleted",
              entityId: current.id,
              payload: {
                routineId: current.id,
                ownerId: current.botId,
                ownerKind: "bot",
                botId: current.botId,
              },
            },
          });
        }
      });
    }
    const bots = await this.prisma.bot.findMany({
      where: { status: "active", subagentIdentity: null, memoryCuration: null },
      select: { id: true },
    });
    for (const { id } of bots) {
      await this.prisma.$transaction((tx) => ensureMemoryCurationConfig(tx, id, now));
    }
  }
}
