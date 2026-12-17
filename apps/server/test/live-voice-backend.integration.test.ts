import { expect, test } from "bun:test";
import { createPrismaClient } from "@outcomego/db";
import { AgentDataStore, AgentMessaging } from "@outcomego/messaging";
import { liveBackend, liveSeed } from "../src/services/live-voice-backend";

const url = process.env.OUTCOMEGO_TEST_DATABASE_URL;

test.skipIf(!url)(
  "live DM persists ordered captions without waking the bot and queues distinct task and silent wakes",
  async () => {
    const db = createPrismaClient(url!);
    try {
      const messaging = new AgentMessaging(
        db,
        { send: async () => null, sendDebounced: async () => null } as never,
        new AgentDataStore(db, { root: "/tmp/voice-" + crypto.randomUUID(), workspaceRoot: "/tmp" })
      );
      const bot = await db.bot.create({
        data: {
          name: "Ada",
          status: "active",
          defaultDirectory: "/tmp",
          conversation: { create: {} },
        },
        include: { conversation: true },
      });
      const channel = await db.channel.create({
        data: {
          kind: "bot_dm",
          directKey: "bot:" + bot.id,
          name: "DM",
          members: { create: [{ botId: bot.id, ordinal: 0 }] },
        },
      });
      const session = await db.voiceSession.create({
        data: {
          botId: bot.id,
          channelId: channel.id,
          conversationId: bot.conversation!.id,
          clientPlatform: "macos",
          clientInstanceId: "instance",
          provider: "deepgram",
          voice: "",
          expiresAt: new Date(Date.now() + 60000),
        },
      });
      const backend = liveBackend(db, messaging, {} as never, session);
      await backend.persist({
        id: crypto.randomUUID(),
        user: "hello",
        assistant: "hi",
        messageId: crypto.randomUUID(),
        generation: 0,
        interrupted: false,
      });
      expect(await db.voiceTurn.count({ where: { sessionId: session.id } })).toBe(1);
      expect(await db.run.count({ where: { botId: bot.id } })).toBe(0);
      expect((await liveSeed(db, session)).turns.map((turn) => turn.parts[0]?.text)).toEqual([
        "hello",
        "hi",
      ]);
      const request = {
        requestSource: "voice-digest-silent",
        clientId: crypto.randomUUID(),
        summary: "summary",
        transcript: "transcript",
        final: true,
      } as const;
      await backend.digest(request);
      await backend.digest(request);
      const disconnected = AbortSignal.abort();
      await expect(
        backend.dispatch("task", "report", new AbortController().signal, disconnected)
      ).rejects.toThrow();
      const wakes = await db.inboxEvent.findMany({
        where: { botId: bot.id },
        include: { run: true },
      });
      expect(wakes).toHaveLength(2);
      expect(wakes.find((row) => row.type === request.requestSource)?.run?.origin).toBe("event");
      expect(wakes.find(row => row.type === "voice.background_task")?.payload).toMatchObject({ disableHostScreen: true });
      expect(wakes.find((row) => row.type === "voice.background_task")?.run?.status).toBe("queued");
      expect(await db.channelMessage.count({ where: { channelId: channel.id } })).toBe(2);

      let done = false;
      const result = backend.dispatch("second", "report", new AbortController().signal, new AbortController().signal)
        .finally(() => { done = true; });
      const key = "voice-task:" + session.id + ":second";
      for (let n = 0; n < 50 && !await db.inboxEvent.findUnique({ where: { idempotencyKey: key } }); n++)
        await Bun.sleep(10);
      const second = await db.inboxEvent.findUniqueOrThrow({ where: { idempotencyKey: key } });
      const id = second.runId!;
      await db.run.update({ where: { id }, data: { status: "completed", backgroundWorkPending: true } });
      const delivery = await db.channelMessage.create({ data: {
        sender: "agent", senderBotId: bot.id, sourceRunId: id, channelId: channel.id,
        content: "正在处理", clientId: crypto.randomUUID(), metadata: { settled: false },
      } });
      await Bun.sleep(600);
      expect(done).toBe(false);
      await db.$transaction([
        db.channelMessage.update({ where: { id: delivery.id }, data: { content: "Report delivered", metadata: { settled: true } } }),
        db.run.update({ where: { id }, data: { backgroundWorkPending: false } }),
      ]);
      expect(await result).toBe("Report delivered");
    } finally {
      await db.$disconnect();
    }
  }
);
