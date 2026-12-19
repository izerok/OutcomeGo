import type { PrismaClient, Prisma } from "@outcomego/db";
import { nextMessageAddress, PRIORITY, runHasOpenWork, type AgentMessaging } from "@outcomego/messaging";
import { Effect } from "effect";
import type { RunService } from "./run-service";
import type { LiveVoiceBackend } from "./live-voice-coordinator";
import { buildLiveVoiceSeedContext } from "./live-voice-context";
import { appendEvent } from "./service-utils";

interface Target {
  id: string;
  botId: string;
  channelId: string;
  language?: string;
}

const dedupePersona = (name?: string | null, description?: string | null, instructions?: string | null): string => {
  const cleanName = (name ?? "").trim();
  const cleanDesc = (description ?? "").trim();
  const cleanInst = (instructions ?? "").trim();
  const parts: string[] = [];
  if (cleanName) parts.push(`Bot name: ${cleanName}`);
  if (cleanInst) {
    parts.push(cleanInst);
    if (cleanDesc && !cleanInst.includes(cleanDesc)) parts.push(cleanDesc);
  } else if (cleanDesc) {
    parts.push(cleanDesc);
  }
  return parts.join("\n");
};

const DEFAULT_DISPATCH_TIMEOUT_MS = 15 * 60_000;

export interface LiveBackendOptions {
  dispatchTimeoutMs?: number;
  engine?: "gemini_live" | "cascaded_llm";
}

const formatCapabilitiesSummary = (
  connections: ReadonlyArray<{ name: string; alias: string; connectorKey: string }>,
  privateSkills: ReadonlyArray<{ name: string }>
): string => {
  const parts: string[] = [];
  if (connections.length > 0) {
    const names = [
      ...new Set(
        connections
          .map((connection) => {
            const label = (connection.name || connection.connectorKey).trim();
            if (!label) return "";
            const alias = connection.alias && connection.alias !== "default" ? ` (${connection.alias})` : "";
            return label + alias;
          })
          .filter(Boolean)
      ),
    ];
    if (names.length > 0) parts.push(`Connected services: ${names.join(", ")}`);
  }
  if (privateSkills.length > 0) {
    const skills = [...new Set(privateSkills.map((skill) => skill.name.trim()).filter(Boolean))];
    if (skills.length > 0) parts.push(`Skills: ${skills.join(", ")}`);
  }
  if (parts.length === 0) return "";
  return `Background agent (dispatch_background_task) has workspace files, shell, web search, memory, and: ${parts.join("; ")}.`;
};

export async function liveSeed(db: PrismaClient, { botId, channelId, language }: Target) {
  const bot = await db.bot.findUniqueOrThrow({
    where: { id: botId },
    select: {
      name: true,
      description: true,
      instructions: true,
      ownershipEpoch: true,
    },
  });
  const [facts, recent, owner, connections, privateSkills] = await Promise.all([
    db.memoryFact.findMany({
      where: {
        namespace: "agent:" + botId,
        ownershipEpoch: bot.ownershipEpoch,
        supersededAt: null,
        visibilityClass: "personal_private",
        tier: "profile",
      },
      select: { fact: true },
      orderBy: [{ importance: "desc" }, { updatedAt: "desc" }],
      take: 20,
    }),
    db.channelMessage.findMany({
      where: { channelId, OR: [{ sender: "user" }, { sender: "agent", senderBotId: botId }] },
      select: { content: true, sender: true },
      orderBy: { sequence: "desc" },
      take: 30,
    }),
    (db.user?.findFirst?.({ select: { name: true, username: true }, orderBy: { createdAt: "asc" } }) ??
      Promise.resolve(null)
    ).catch(() => null),
    (db.pluginConnection?.findMany?.({
      where: { status: "ready", installation: { status: "installed" } },
      select: { name: true, alias: true, connectorKey: true },
      orderBy: { createdAt: "asc" },
      take: 20,
    }) ?? Promise.resolve([])).catch(() => []),
    (db.pluginPrivateSkill?.findMany?.({
      where: { enabledBotIds: { array_contains: [botId] } },
      select: { name: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: 15,
    }) ?? Promise.resolve([])).catch(() => []),
  ]);
  const userName = owner?.name?.trim() || owner?.username?.trim() || undefined;
  return buildLiveVoiceSeedContext({
    persona: dedupePersona(bot.name, bot.description, bot.instructions),
    userName,
    language,
    memorySummary: facts.map((item) => item.fact).join("\n"),
    capabilitiesSummary: formatCapabilitiesSummary(connections, privateSkills),
    messages: recent
      .reverse()
      .map((row) => ({ role: row.sender === "user" ? "user" : "model", text: row.content })),
  });
}

export function liveBackend(
  db: PrismaClient,
  messaging: AgentMessaging,
  runs: RunService,
  { id: sessionId, botId, channelId }: Target,
  options?: LiveBackendOptions
): LiveVoiceBackend {
  const dispatchTimeoutMs = options?.dispatchTimeoutMs ?? DEFAULT_DISPATCH_TIMEOUT_MS;
  return {
    async persist(turn) {
      await db.$transaction(async (tx) => {
        const voice = { sessionId, turnId: turn.id };
        const save = async (sender: "user" | "agent", content: string, id?: string) => {
          const address = await nextMessageAddress(tx, channelId, sender);
          const message = await tx.channelMessage.create({
            data: {
              id,
              channelId,
              sender,
              senderBotId: sender === "agent" ? botId : null,
              clientId: "voice:" + turn.id + ":" + sender,
              content,
              metadata: { address, type: "text", voice },
            },
          });
          await appendEvent(tx, "channel.message.accepted", message.id, {
            channelId,
            messageId: message.id,
          });
          return message.id;
        };
        const userMessageId = turn.user ? await save("user", turn.user) : null;
        const assistantMessageIds = turn.assistant
          ? [await save("agent", turn.assistant, turn.messageId)]
          : [];
        await tx.voiceTurn.create({
          data: {
            id: turn.id,
            sessionId,
            transcript: turn.user,
            userMessageId,
            assistantMessageIds,
            generation: turn.generation,
            status: turn.interrupted ? "interrupted" : "completed",
            completedAt: new Date(),
            providerMetadata: { engine: options?.engine ?? "gemini_live" },
          },
        });
        await tx.channel.update({ where: { id: channelId }, data: { updatedAt: new Date() } });
        await messaging.scheduleTranscriptProjection(tx, [botId]);
      });
    },
    async digest({ requestSource, clientId, summary, transcript }) {
      await db.$transaction(async (tx) => {
        if (await tx.inboxEvent.findFirst({ where: { botId, idempotencyKey: clientId } })) return;
        const timestamp = new Intl.DateTimeFormat("en-US", {
          weekday: "long",
          month: "short",
          day: "numeric",
          year: "numeric",
          hour: "numeric",
          minute: "2-digit",
          timeZoneName: "short",
        }).format(new Date());
        // The worker must map this inbox type to the memory-only runtime request source.
        await messaging.enqueueWake(tx, {
          botId,
          channelId,
          origin: "event",
          type: requestSource,
          clientId,
          priority: PRIORITY.agent,
          wrapUserContent: false,
          content: [
            `<timestamp>${timestamp}</timestamp>`,
            "<voice_call_record>",
            "This is YOUR OWN live voice conversation directly with the user (you spoke with them in realtime voice mode, NOT another assistant).",
            "In the transcript below, 'assistant:' is YOUR own spoken reply during the call. Remember everything discussed and done here as your own recent conversation with the user so you can continue seamlessly in text or voice.",
            "For this silent digest turn only: absorb this context and call UpdateMemory if any durable fact/preference is worth saving, then output only NO_REPLY. Do not reply to the user or re-execute past requests.",
            summary,
            transcript,
            "</voice_call_record>",
          ].join("\n"),
        });
      });
    },
    async dispatch(taskId, goal, signal, disconnected) {
      signal.throwIfAborted();
      const run = await db.$transaction(async (tx) => {
        const { run, inbox } = await messaging.enqueueWake(tx, {
          botId,
          channelId,
          origin: "user",
          type: "voice.background_task",
          priority: PRIORITY.user,
          clientId: "voice-task:" + sessionId + ":" + taskId,
          content:
            "Delegated during a live call. Deliver the complete result in this chat. Skip progress chatter, and never operate the Mac screen or run local Mac shell commands.\n" +
            goal,
        });
        await tx.inboxEvent.update({
          where: { id: inbox.id },
          data: { payload: { ...(inbox.payload as Prisma.JsonObject), disableHostScreen: true } },
        });
        return run;
      });
      // The run owns delivery. Poll only while a spoken result is needed.
      const startedAt = Date.now();
      while (true) {
        if (signal.aborted) {
          await Effect.runPromise(runs.cancelVoiceTask(botId, run.id));
          signal.throwIfAborted();
        }
        disconnected.throwIfAborted();
        if (Date.now() - startedAt >= dispatchTimeoutMs) {
          throw new Error("Task timed out");
        }
        const row = await db.run.findUniqueOrThrow({
          where: { id: run.id },
          select: { status: true, requestProgress: true, requestStoppedAt: true },
        });
        if (row.requestStoppedAt) throw new Error("Task cancelled");
        if (row.status === "completed") {
          const state = (row.requestProgress as { state?: string } | null)?.state;
          // Only a completed run with no open background work counts as settled delivery.
          const message = await db.channelMessage.findFirst({
            where: {
              sender: "agent", senderBotId: botId, channelId,
              sourceRun: { status: "completed", backgroundWorkPending: false, OR: [
                { id: run.id },
                { inboxEvents: { some: { payload: { path: ["taskContextRunId"], equals: run.id } } } },
              ] },
            },
            orderBy: { sequence: "desc" },
            select: { content: true, sourceRunId: true },
          });
          if ((!state || state === "complete") && message?.sourceRunId &&
              !(await runHasOpenWork(db, message.sourceRunId))) {
            const result = message.content.trim();
            if (!result || /^(?:正在处理|处理中|请稍等|working on it|in progress)[。.!…]*$/i.test(result))
              throw new Error("Missing task delivery");
            if (signal.aborted) continue;
            return result;
          }
          if (!message && (!state || state === "complete") && !(await runHasOpenWork(db, run.id)) &&
              !await db.inboxEvent.findFirst({ where: { botId, payload: { path: ["taskContextRunId"], equals: run.id },
                status: { in: ["pending", "processing"] } } }))
            throw new Error("Missing task delivery");
        } else if (row.status !== "queued" && row.status !== "running") throw new Error("Task failed");
        await Bun.sleep(500);
      }
    },
  };
}
