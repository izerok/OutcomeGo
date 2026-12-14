import { localDateOf } from "@outcomego/contracts/task-overview";
import { Prisma } from "@outcomego/db";

export async function todoLocalDay(db: Pick<Prisma.TransactionClient, "$queryRaw">, now: Date, timeZone: string) {
  const localDate = localDateOf(now, timeZone);
  const [day] = await db.$queryRaw<Array<{ start: Date; end: Date }>>`
    SELECT ${localDate}::date::timestamp AT TIME ZONE ${timeZone} AS start,
      (${localDate}::date + 1)::timestamp AT TIME ZONE ${timeZone} AS "end"`;
  return { date: localDate, ...day! };
}

export function liveTodoSuggestionWhere(now: Date): Prisma.OutcomeWhereInput {
  return { kind: "todo", status: "suggested", OR: [
    { kindMeta: { path: ["expiresAt"], equals: Prisma.AnyNull } },
    { kindMeta: { path: ["expiresAt"], gt: now.toISOString() } },
  ] };
}

export async function todoAttentionWhere(db: Pick<Prisma.TransactionClient, "$queryRaw">, ownerId: string, now: Date, timeZone: string,
  day?: Awaited<ReturnType<typeof todoLocalDay>>): Promise<Prisma.OutcomeWhereInput> {
  const { start, end } = day ?? await todoLocalDay(db, now, timeZone);
  const today = { gte: start, lt: end };
  return { ownerId, kind: "todo", AND: [
    { OR: [{ snoozeUntil: null }, { snoozeUntil: { lte: now } }] },
    { OR: [
      liveTodoSuggestionWhere(now),
      { status: { in: ["open", "waiting"] }, OR: [{ dueAt: { lt: now } }, { dueAt: today }, { followUpAt: { lte: now } }] },
      { status: "open", dueAt: null, scheduledAt: { lt: end } },
    ] },
  ] };
}

/** The end (exclusive) of the "Coming up" window: the start of the local day after the last `upcomingDays` day. */
export async function todoUpcomingHorizonEnd(
  db: Pick<Prisma.TransactionClient, "$queryRaw">,
  now: Date,
  timeZone: string,
  upcomingDays: number,
  day?: Awaited<ReturnType<typeof todoLocalDay>>,
): Promise<Date> {
  const { date } = day ?? await todoLocalDay(db, now, timeZone);
  const offsetDays = Math.max(1, Math.floor(upcomingDays)) + 1;
  const [window] = await db.$queryRaw<Array<{ horizonEnd: Date }>>`
    SELECT (${date}::date + ${offsetDays}::integer)::timestamp AT TIME ZONE ${timeZone} AS "horizonEnd"`;
  return window!.horizonEnd;
}

/** A bot's one-off scheduled tasks that have not run yet and start before the end of the "Coming up" window. */
export function scheduledOnceUpcomingWhere(ownerId: string, horizonEnd: Date): Prisma.OutcomeWhereInput {
  return {
    ownerId,
    kind: "scheduled_once",
    status: { in: ["scheduled", "preparing"] },
    scheduledAt: { not: null, lt: horizonEnd },
    bot: { status: "active" },
  };
}

/** The owner's open to-dos with a time inside the "Coming up" window; `deriveOutcomeTodoUpcoming` picks the reason. */
export function todoUpcomingWhere(ownerId: string, now: Date, horizonEnd: Date): Prisma.OutcomeWhereInput {
  return {
    ownerId,
    kind: "todo",
    status: { in: ["open", "waiting"] },
    AND: [
      { OR: [{ snoozeUntil: null }, { snoozeUntil: { lte: now } }] },
      {
        OR: [
          { prepareAt: { lt: horizonEnd } },
          { scheduledAt: { lt: horizonEnd } },
          { dueAt: { gt: now, lt: horizonEnd } },
          { followUpAt: { gt: now, lt: horizonEnd } },
        ],
      },
    ],
  };
}
