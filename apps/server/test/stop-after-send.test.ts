import { expect, test } from "bun:test";
import { Effect } from "effect";
import { RunService, backgroundWorkPendingFromItems } from "../src/services/run-service";

function fixture(computerFetch: (path: string, init: RequestInit) => Promise<Response>) {
  const runs: Record<string, any> = {
    running: { id: "running", botId: "bot", status: "running", backgroundWorkPending: false },
    queued: { id: "queued", botId: "bot", status: "queued", backgroundWorkPending: false },
    done: { id: "done", botId: "bot", status: "completed", backgroundWorkPending: true },
  };
  const inbox: Record<string, any> = {
    running: { runId: "running", status: "processing" },
    queued: { runId: "queued", status: "pending" },
  };
  const events: any[] = [];
  const items: Record<string, any[]> = { running: [], queued: [], done: [] };
  const matches = (row: any, where: any) =>
    Object.entries(where).every(([key, value]: any) =>
      value && typeof value === "object" && "in" in value
        ? value.in.includes(row[key])
        : row[key] === value
    );
  const db: any = {
    $executeRaw: async () => 1,
    run: {
      findUnique: async ({ where }: any) => (runs[where.id] ? { ...runs[where.id] } : null),
      updateMany: async ({ where, data }: any) => {
        const rows = Object.values(runs).filter((row) => matches(row, where));
        for (const row of rows) Object.assign(row, data);
        return { count: rows.length };
      },
    },
    runItem: {
      findMany: async ({ where }: any) => items[where.runId] ?? [],
    },
    inboxEvent: {
      updateMany: async ({ where, data }: any) => {
        const row = inbox[where.runId];
        if (!row || !matches(row, where)) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    },
    event: { create: async ({ data }: any) => events.push(data) },
  };
  db.$transaction = async (fn: any) => fn(db);
  const service = new RunService(db, computerFetch as never);
  return { service, runs, inbox, events, items };
}

const notActive = async () => new Response("Run is not actively executing", { status: 400 });

test("cancelling a running run the computer never accepted lands the cancelled fence", async () => {
  const calls: string[] = [];
  const f = fixture(async (path) => {
    calls.push(path);
    return notActive();
  });
  const result = await Effect.runPromise(f.service.cancel("running"));
  expect(result).toEqual({ ok: true, status: "cancelled", backgroundWorkPending: false });
  expect(f.runs.running.status).toBe("cancelled");
  expect(f.runs.running.error.code).toBe("cancelled_by_user");
  expect(f.inbox.running.status).toBe("completed");
  expect(f.events.map((event) => event.topic)).toEqual(["run.cancelled"]);
  expect(f.events[0].payload).toMatchObject({ stoppedByUser: true, beforeDispatch: true });
  // One retry after the fence covers a dispatch that raced ahead of it.
  expect(calls).toHaveLength(2);
});

test("the 409 run_not_dispatched answer fences the same way", async () => {
  const f = fixture(async () =>
    Response.json({ ok: false, error: "run_not_dispatched" }, { status: 409 })
  );
  const result = await Effect.runPromise(f.service.cancel("running"));
  expect(result.status).toBe("cancelled");
  expect(f.runs.running.status).toBe("cancelled");
});

test("cancel is idempotent once the fence has landed", async () => {
  let calls = 0;
  const f = fixture(async () => {
    calls += 1;
    return notActive();
  });
  await Effect.runPromise(f.service.cancel("running"));
  const again = await Effect.runPromise(f.service.cancel("running"));
  expect(again).toEqual({ ok: true, status: "cancelled", backgroundWorkPending: false });
  expect(calls).toBe(2);
  expect(f.events).toHaveLength(1);
});

test("a transport failure still fails instead of fencing a live turn", async () => {
  const f = fixture(async () => {
    throw new Error("computer unreachable");
  });
  await expect(Effect.runPromise(f.service.cancel("running"))).rejects.toThrow(
    "computer unreachable"
  );
  expect(f.runs.running.status).toBe("running");
  expect(f.events).toHaveLength(0);
});

test("cancelling a queued run reports no background work", async () => {
  const f = fixture(async () => {
    throw new Error("must not dispatch");
  });
  const result = await Effect.runPromise(f.service.cancel("queued"));
  expect(result).toEqual({ ok: true, status: "cancelled", backgroundWorkPending: false });
  expect(f.inbox.queued.status).toBe("completed");
});

test("stopping a finished run surfaces its pending background work", async () => {
  const f = fixture(async () => {
    throw new Error("must not dispatch");
  });
  const result = await Effect.runPromise(f.service.cancel("done"));
  expect(result).toEqual({ ok: true, status: "completed", backgroundWorkPending: true });
});

test("a live stop reports background shells that have not reported back", async () => {
  const f = fixture(async () => Response.json({ ok: true }));
  f.items.running = [
    {
      content: {
        type: "commandExecution",
        shellKind: "background",
        result: { details: { status: "running", shell_id: "7" } },
      },
    },
  ];
  const result = await Effect.runPromise(f.service.cancel("running"));
  expect(result).toEqual({ ok: true, status: "cancelled", backgroundWorkPending: true });
  expect(f.events.map((event) => event.topic)).toEqual(["run.cancel_requested"]);
  // The worker still owns inbox settlement for a live turn.
  expect(f.inbox.running.status).toBe("processing");
});

test("backgroundWorkPendingFromItems nets awaited shells against started ones", () => {
  const started = (shellId: string) => ({
    content: {
      type: "commandExecution",
      shellKind: "background",
      result: { details: { status: "running", shell_id: shellId } },
    },
  });
  const awaited = (shellId: string, status: string) => ({
    content: {
      type: "dynamicToolCall",
      tool: "AwaitShell",
      arguments: { shell_id: shellId },
      result: { details: { status } },
    },
  });
  expect(backgroundWorkPendingFromItems([])).toBe(false);
  expect(backgroundWorkPendingFromItems([started("1")])).toBe(true);
  expect(backgroundWorkPendingFromItems([started("1"), awaited("1", "completed")])).toBe(false);
  expect(backgroundWorkPendingFromItems([started("1"), awaited("1", "running")])).toBe(true);
  expect(backgroundWorkPendingFromItems([started("1"), started("2"), awaited("1", "failed")])).toBe(
    true
  );
  expect(
    backgroundWorkPendingFromItems([
      {
        content: {
          type: "commandExecution",
          shellKind: "foreground",
          result: { details: { status: "completed", shell_id: "3" } },
        },
      },
    ])
  ).toBe(false);
});
