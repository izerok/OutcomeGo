import { agentNotificationPresentation, type ComputerEvent } from "@outcomego/contracts";
import type { Prisma, PrismaClient, RunItemKind, RunItemStatus } from "@outcomego/db";
import {
  type AgentDataStore,
  saveSilentAutomationResult,
  publishChannelNotification,
  publishMessageNotification,
  markSettlementMessage,
  runHasOpenWork,
} from "@outcomego/messaging";
import { postgresJson } from "./postgres-json";
import { lockWakeAttempt, ownsWakeAttempt, type WakeAttempt } from "./wake-attempt";

const json = (value: unknown): Prisma.InputJsonValue =>
  postgresJson(value) as Prisma.InputJsonValue;

const itemType = (item: Record<string, unknown>): RunItemKind => {
  switch (item.type) {
    case "agentMessage":
      return "agent_message";
    case "reasoning":
    case "plan":
      return "reasoning";
    case "commandExecution":
      return "command";
    case "fileChange":
      return "file_change";
    case "contextCompaction":
      return "compaction";
    default:
      return "tool";
  }
};

const itemStatus = (item: Record<string, unknown>, completed: boolean): RunItemStatus => {
  if (completed) {
    const status = String(item.status ?? "completed").toLowerCase();
    if (status.includes("fail")) return "failed";
    if (status.includes("cancel") || status.includes("declin")) return "cancelled";
    return "completed";
  }
  return "running";
};

export class Projection {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly agentData?: AgentDataStore
  ) {}

  async apply(runId: string, conversationId: string, botId: string, event: ComputerEvent, attempt?: WakeAttempt): Promise<boolean> {
    event = postgresJson(event) as ComputerEvent;
    if (!attempt) {
      await this.project(this.prisma, (work) => this.prisma.$transaction(work), runId, conversationId, botId, event);
      return true;
    }
    return this.prisma.$transaction(async (tx) => {
      await lockWakeAttempt(tx, attempt);
      if (!(await ownsWakeAttempt(tx, attempt))) return false;
      await this.project(tx, (work) => work(tx), runId, conversationId, botId, event);
      return true;
    });
  }

  private async project(
    db: Prisma.TransactionClient,
    transaction: <T>(work: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>,
    runId: string, conversationId: string, botId: string, event: ComputerEvent
  ): Promise<void> {
    switch (event.type) {
      case "session.attached":
        await transaction(async (tx) => {
          const bot = await tx.bot.findUniqueOrThrow({
            where: { id: botId },
          });
          const contextSession = await tx.contextSession.findUniqueOrThrow({
            where: { id: event.contextSessionId },
          });
          if (contextSession.botId !== botId) {
            throw new Error("Runtime attempted to attach another bot's context session");
          }
          if (bot.runtimeEngine !== event.runtimeEngine) {
            throw new Error("Runtime attempted to replace the bot's immutable engine");
          }
          if (
            contextSession.runtimeSessionPath &&
            contextSession.runtimeSessionPath !== event.sessionPath
          ) {
            throw new Error("Runtime attempted to replace an immutable context session");
          }
          if (
            contextSession.runtimeSessionId &&
            contextSession.runtimeSessionId !== event.sessionId
          ) {
            throw new Error("Runtime attempted to replace an immutable context session ID");
          }
          await tx.contextSession.update({
            where: { id: contextSession.id },
            data: {
              runtimeSessionId: event.sessionId,
              runtimeSessionPath: event.sessionPath,
              inferenceProvider: event.inferenceProvider,
              inferenceModel: event.model,
            },
          });
          await tx.run.update({
            where: { id: runId },
            data: {
              inferenceProvider: event.inferenceProvider,
              inferenceModel: event.model,
            },
          });
          if (contextSession.scope === "home") {
            if (bot.runtimeSessionPath && bot.runtimeSessionPath !== event.sessionPath) {
              throw new Error("Runtime attempted to replace the bot's immutable home Pi session");
            }
            if (bot.runtimeSessionId && bot.runtimeSessionId !== event.sessionId) {
              throw new Error(
                "Runtime attempted to replace the bot's immutable home Pi session ID"
              );
            }
            await tx.bot.update({
              where: { id: botId },
              data: {
                runtimeEngine: event.runtimeEngine,
                inferenceProvider: event.inferenceProvider,
                inferenceModel: event.model,
                runtimeSessionId: event.sessionId,
                runtimeSessionPath: event.sessionPath,
              },
            });
          }
          await tx.conversation.update({
            where: { id: conversationId },
            data: { continuity: "attached" },
          });
          await this.event(tx, "bot.session.attached", botId, event);
        });
        break;
      case "context.state":
        await transaction(async (tx) => {
          const contextSession = await tx.contextSession.findUniqueOrThrow({
            where: { id: event.contextSessionId },
          });
          if (contextSession.botId !== botId) {
            throw new Error("Runtime reported another bot's context state");
          }
          if (
            event.epoch !== event.archives.length ||
            event.archives.some((archive, index) => archive.sequence !== index + 1)
          ) {
            throw new Error("Runtime reported a non-contiguous compaction manifest");
          }
          for (const archive of event.archives) {
            const existing = await tx.contextCompaction.findUnique({
              where: { id: archive.id },
              select: { contextSessionId: true, sequence: true },
            });
            if (
              existing &&
              (existing.contextSessionId !== contextSession.id ||
                existing.sequence !== archive.sequence)
            ) {
              throw new Error("Runtime reused a compaction ID for another archive");
            }
            await tx.contextCompaction.upsert({
              where: { id: archive.id },
              create: {
                id: archive.id,
                contextSessionId: contextSession.id,
                sequence: archive.sequence,
                reason: archive.reason,
                prefixDigest: archive.prefixDigest,
                summaryDigest: archive.summaryDigest,
                tokensBefore: archive.tokensBefore,
                tokensAfter: archive.tokensAfter,
                imageCount: archive.imageCount,
                turnCount: archive.turnCount,
                startedAt: new Date(archive.startedAt),
                completedAt: new Date(archive.completedAt),
              },
              update: {
                status: "adopted",
                reason: archive.reason,
                prefixDigest: archive.prefixDigest,
                summaryDigest: archive.summaryDigest,
                tokensBefore: archive.tokensBefore,
                tokensAfter: archive.tokensAfter,
                imageCount: archive.imageCount,
                turnCount: archive.turnCount,
                completedAt: new Date(archive.completedAt),
              },
            });
          }
          await tx.contextCompaction.updateMany({
            where: {
              contextSessionId: contextSession.id,
              sequence: { gt: event.epoch },
            },
            data: { status: "stale" },
          });
          await tx.contextSession.update({
            where: { id: contextSession.id },
            data: {
              compactionEpoch: event.epoch,
              lastArchiveId: event.archives.at(-1)?.id ?? null,
            },
          });
          if (contextSession.scope === "home") {
            await tx.conversation.update({
              where: { id: contextSession.scopeId },
              data: { compactionEpoch: event.epoch },
            });
          }
        });
        break;
      case "turn.started":
        await transaction(async (tx) => {
          const started = await tx.run.updateMany({
            where: {
              id: runId,
              status: { in: ["queued", "running"] },
            },
            data: {
              runtimeTurnId: event.turnId,
              status: "running",
              startedAt: new Date(),
            },
          });
          if (started.count > 0) {
            await this.event(tx, "run.started", runId, {
              runId,
              turnId: event.turnId,
            });
          }
        });
        break;
      case "agent.delta":
        // item.started already created the RunItem. The delta itself remains one
        // atomic upsert inside the attempt gate, without re-upserting that item.
        await db.$executeRaw`
          INSERT INTO "outcomego_message" AS "message" (
            "id", "botId", "conversationId", "runId", "upstreamItemId",
            "role", "content", "status", "createdAt", "updatedAt"
          ) VALUES (
            ${crypto.randomUUID()}::uuid,
            ${botId}::uuid,
            ${conversationId}::uuid,
            ${runId}::uuid,
            ${event.itemId},
            'assistant'::"outcomego_message_role",
            ${event.delta},
            'streaming'::"outcomego_message_status",
            CURRENT_TIMESTAMP,
            CURRENT_TIMESTAMP
          )
          ON CONFLICT ("conversationId", "upstreamItemId") DO UPDATE SET
            "content" = "message"."content" || EXCLUDED."content",
            "status" = 'streaming'::"outcomego_message_status",
            "updatedAt" = CURRENT_TIMESTAMP
          WHERE "message"."status" <> 'completed'::"outcomego_message_status"
        `;
        // Product clients refresh on durable item/run boundaries. A global
        // Event row for every fragment would only create write amplification.
        break;
      case "item.started":
      case "item.completed": {
        const item = event.item as Record<string, unknown>;
        const upstreamItemId = String(item.id ?? crypto.randomUUID());
        const completed = event.type === "item.completed";
        await transaction(async (tx) => {
          await tx.runItem.upsert({
            where: { runId_upstreamItemId: { runId, upstreamItemId } },
            create: {
              runId,
              upstreamItemId,
              kind: itemType(item),
              status: itemStatus(item, completed),
              title:
                typeof item.command === "string"
                  ? item.command.slice(0, 160)
                  : typeof item.tool === "string"
                    ? item.tool
                    : String(item.type ?? "Activity"),
              content: json(item),
              startedAt: new Date(),
              completedAt: completed ? new Date() : null,
            },
            update: {
              kind: itemType(item),
              status: itemStatus(item, completed),
              content: json(item),
              completedAt: completed ? new Date() : undefined,
            },
          });
          if (item.type === "agentMessage" && typeof item.text === "string") {
            await tx.message.upsert({
              where: {
                conversationId_upstreamItemId: {
                  conversationId,
                  upstreamItemId,
                },
              },
              create: {
                botId,
                conversationId,
                runId,
                upstreamItemId,
                role: "assistant",
                content: item.text,
                status: completed ? "completed" : "streaming",
              },
              // Replayed starts must neither erase accumulated deltas nor reopen
              // a completed message. Only completion replaces its full text.
              update: completed ? { content: item.text, status: "completed" } : {},
            });
          }
          await this.event(tx, completed ? "run_item.completed" : "run_item.started", runId, {
            runId,
            upstreamItemId,
            item,
          });
        });
        if (completed && item.type === "commandExecution" && typeof item.command === "string") {
          await this.agentData?.appendAudit(botId, {
            eventId: upstreamItemId,
            turnId: event.turnId,
            type: "shell_command",
            command: item.command,
            shellKind: typeof item.shellKind === "string" ? item.shellKind : "unknown",
            target: "box",
          });
        }
        break;
      }
      case "compaction":
        await transaction(async (tx) => {
          const contextSession = await tx.contextSession.findUniqueOrThrow({
            where: { id: event.contextSessionId },
          });
          if (contextSession.botId !== botId) {
            throw new Error("Runtime reported another bot's compaction");
          }
          const existing = await tx.contextCompaction.findUnique({
            where: { id: event.compactionId },
          });
          if (
            existing &&
            (existing.contextSessionId !== contextSession.id || existing.sequence !== event.epoch)
          ) {
            throw new Error("Runtime reused a compaction ID for another archive");
          }
          await tx.contextCompaction.upsert({
            where: { id: event.compactionId },
            create: {
              id: event.compactionId,
              contextSessionId: contextSession.id,
              sequence: event.epoch,
              reason: event.reason,
              prefixDigest: event.prefixDigest,
              summaryDigest: event.summaryDigest,
              tokensBefore: event.tokensBefore,
              tokensAfter: event.tokensAfter,
              imageCount: event.imageCount,
              turnCount: event.turnCount,
              startedAt: new Date(event.startedAt),
              completedAt: new Date(event.completedAt),
            },
            update: { status: "adopted", completedAt: new Date(event.completedAt) },
          });
          if (contextSession.compactionEpoch < event.epoch) {
            await tx.contextSession.update({
              where: { id: contextSession.id },
              data: { compactionEpoch: event.epoch, lastArchiveId: event.compactionId },
            });
            if (contextSession.scope === "home") {
              await tx.conversation.update({
                where: { id: contextSession.scopeId },
                data: { compactionEpoch: event.epoch },
              });
            }
          }
          if (!existing) await this.event(tx, "conversation.compacted", conversationId, event);
        });
        break;
      case "runtime.error":
        await transaction(async (tx) => {
          await tx.runItem.create({
            data: {
              runId,
              kind: "error",
              status: event.retrying ? "running" : "failed",
              title: "Runtime error",
              content: json(event),
              completedAt: event.retrying ? null : new Date(),
            },
          });
          await this.event(tx, "runtime.error", runId, event);
        });
        break;
      case "turn.completed": {
        const status =
          event.status === "completed"
            ? "completed"
            : event.status === "interrupted"
              ? "interrupted"
              : event.status === "cancelled"
                ? "cancelled"
              : event.status === "failed"
                ? "failed"
                : "interrupted";
        await transaction(async (tx) => {
          // A completion may have been buffered before deletion cancelled this turn. Serialize
          // the read and final write with cancellation so its stale snapshot cannot undo it.
          await tx.$executeRaw`SELECT id FROM "outcomego_run" WHERE id = ${runId}::uuid FOR NO KEY UPDATE`;
          const current = await tx.run.findUniqueOrThrow({
            where: { id: runId },
          });
          const finalStatus = current.status === "cancelled" ? "cancelled" : status;
          const finalItemStatus =
            finalStatus === "completed"
              ? "completed"
              : finalStatus === "cancelled"
                ? "cancelled"
                : "failed";
          await tx.run.update({
            where: { id: runId },
            data: {
              status: finalStatus,
              completedAt: new Date(),
              // Settlement of this turn's last message waits for the command results it still owes.
              backgroundWorkPending:
                (finalStatus === "completed" || finalStatus === "cancelled") &&
                event.backgroundWorkPending === true,
              error: current.status === "cancelled" ? undefined : event.error ? json(event.error) : undefined,
            },
          });
          await tx.runItem.updateMany({
            where: {
              runId,
              status: { in: ["pending", "running"] },
            },
            data: { status: finalItemStatus, completedAt: new Date() },
          });
          await tx.message.updateMany({
            where: { runId, status: "streaming" },
            data: {
              status: finalStatus === "completed" ? "completed" : "failed",
            },
          });
          if (current.origin === "routine" && finalStatus === "completed") {
            await saveSilentAutomationResult(tx, runId);
          }
          await this.event(tx, "run.completed", runId, {
            ...event,
            runId,
            status: finalStatus,
          });
          if (finalStatus === "completed") await this.markSettlement(tx, runId);
          const target = await this.notificationTarget(tx, runId);
          if (target) {
            const lastMessage = await tx.channelMessage.findFirst({
              where: {
                channelId: target.channel.id,
                sourceRunId: runId,
                sender: "agent",
                senderBotId: target.bot.id,
              },
              orderBy: { sequence: "desc" },
            });
            if (lastMessage) {
              await publishMessageNotification(tx, lastMessage);
            }
          }
        });
        break;
      }
    }
  }

  /**
   * A completed turn's last visible message in the Bot's own chat is its settlement, unless a worker
   * still owes the result. Narration is spoken aloud and never counts as the reply.
   */
  private async markSettlement(tx: Prisma.TransactionClient, runId: string) {
    // Filter in code: a JSON-path NOT drops rows that have no `type` at all.
    const recent = await tx.channelMessage.findMany({
      where: { sourceRunId: runId, sender: "agent", channel: { kind: "bot_dm" } },
      orderBy: { sequence: "desc" },
      take: 5,
      select: { id: true, metadata: true },
    });
    const last = recent.find(
      (message) => (message.metadata as { type?: unknown } | null)?.type !== "voice-narration"
    );
    if (!last || (await runHasOpenWork(tx, runId))) return;
    await markSettlementMessage(tx, last.id);
  }

  private async notificationTarget(tx: Prisma.TransactionClient, runId: string) {
    const run = await tx.run.findUnique({
      where: { id: runId },
      select: {
        bot: {
          select: {
            id: true,
            name: true,
            notificationsEnabled: true,
            hiddenFromSidebar: true,
          },
        },
      },
    });
    if (!run || !run.bot.notificationsEnabled || run.bot.hiddenFromSidebar) {
      return null;
    }
    const channel = await tx.channel.findFirst({
      where: {
        kind: "bot_dm",
        archivedAt: null,
        members: { some: { botId: run.bot.id } },
      },
      select: { id: true, kind: true, archivedAt: true },
    });
    return channel ? { bot: run.bot, channel } : null;
  }

  private event(tx: Prisma.TransactionClient, topic: string, entityId: string, payload: unknown) {
    return tx.event.create({
      data: { topic, entityId, payload: json(payload) },
    });
  }
}
