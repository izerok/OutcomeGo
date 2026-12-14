import { afterAll, describe, expect, test } from "bun:test";
import type { Prisma } from "@outcomego/db";
import { outcomeThreadFixture } from "../../../packages/messaging/test/fixtures/outcome-thread";
import { OutcomeService } from "../src/services/outcome-service";

// The overview's "Coming up" list holds the owner's to-dos and the bots' one-off scheduled tasks in one window.
// Needs a disposable PostgreSQL database; skipped without OUTCOMEGO_TEST_DATABASE_URL.
const url = process.env.OUTCOMEGO_TEST_DATABASE_URL;
const cleanups: Array<() => Promise<void>> = [];
afterAll(async () => {
  for (const cleanup of cleanups) await cleanup();
});

const days = (count: number) => new Date(Date.now() + count * 86_400_000);

describe.skipIf(!url)("upcoming to-dos and scheduled bot tasks", () => {
  test("lists a bot's scheduled task inside the window next to the owner's to-dos and leaves later ones out", async () => {
    const h = await outcomeThreadFixture();
    const created: string[] = [];
    cleanups.push(async () => {
      await h.db.outcome.deleteMany({ where: { id: { in: created } } });
      await h.cleanup();
    });
    await h.db.featureSettings.upsert({
      where: { id: "global" },
      create: { id: "global", outcomesEnabled: true },
      update: { outcomesEnabled: true },
    });
    const ownerId = `upcoming-owner-${crypto.randomUUID()}`;
    const make = async (data: Omit<Prisma.OutcomeUncheckedCreateInput, "ownerId" | "botId">) => {
      const row = await h.db.outcome.create({ data: { ownerId, botId: h.bot.id, ...data } });
      created.push(row.id);
      return row;
    };
    const todo = await make({ kind: "todo", title: "Pay the service fee", status: "open", dueAt: days(2) });
    const soon = await make({ kind: "scheduled_once", title: "Renew certificates", status: "scheduled", scheduledAt: days(3) });
    const preparing = await make({ kind: "scheduled_once", title: "Send the report", status: "preparing", scheduledAt: days(1) });
    await make({ kind: "scheduled_once", title: "Chase the payment next month", status: "scheduled", scheduledAt: days(30) });
    await make({ kind: "scheduled_once", title: "Already running", status: "running", scheduledAt: days(1) });
    const foreign = await h.db.outcome.create({ data: {
      ownerId: `${ownerId}-other`, botId: h.bot.id, kind: "scheduled_once", title: "Someone else's run", status: "scheduled", scheduledAt: days(2),
    } });
    created.push(foreign.id);

    const items = await new OutcomeService(h.db).upcomingTodos(ownerId);

    expect(items.map((item) => [item.key, item.reason])).toEqual([
      [`scheduled_once:${preparing.id}`, "auto_run"],
      [`todo:${todo.id}`, "due_soon"],
      [`scheduled_once:${soon.id}`, "auto_run"],
    ]);
    expect(items[0]).toMatchObject({ targetAt: preparing.scheduledAt!.toISOString(), outcome: { kind: "scheduled_once", status: "preparing" } });
  });
});
