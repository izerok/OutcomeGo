import { afterEach, describe, expect, test } from "bun:test";
import { createPrismaClient } from "@outcomego/db";
import { Effect } from "effect";
import { createActivityRoutes } from "../src/routes/activity";
import type { RouteContext } from "../src/routes/context";
import { ActivityService } from "../src/services/activity-service";
import { OutcomeService } from "../src/services/outcome-service";

// Specs/022: panel approval decisions end to end over a real database —
// real route handler, real panel service, real bot ownership guard, and
// the goal approval wired to the real OutcomeService exactly as AppService
// wires it. Only the card ports and the rejection wake are recorders: the
// card mechanism itself is covered by the widget tests, and the wake only
// enqueues a bot turn. Needs a disposable PostgreSQL database; skipped
// without OUTCOMEGO_TEST_DATABASE_URL (CI provides one).
const url = process.env.OUTCOMEGO_TEST_DATABASE_URL;

const ENV_KEYS = [
  "OUTCOMEGO_SERVER_KIND",
  "OUTCOMEGO_ENTERPRISE_ID",
  "OUTCOMEGO_ENTERPRISE_OWNER_USER_ID",
] as const;
const savedEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe.skipIf(!url)("panel approval ownership (specs/022)", () => {
  test("owner approves, non-owner is rejected, records stay untouched", async () => {
    process.env.OUTCOMEGO_SERVER_KIND = "enterprise_employee_instance";
    process.env.OUTCOMEGO_ENTERPRISE_ID = "ent_panel_e2e";
    process.env.OUTCOMEGO_ENTERPRISE_OWNER_USER_ID = "user_panel_owner";

    const prisma = createPrismaClient(url!);
    const wakes: unknown[] = [];
    const outcomes = new OutcomeService(prisma);
    const activity = new ActivityService(prisma, undefined, undefined, undefined, undefined, {
      respondToWidget: async () => ({ accepted: true }),
      dismissWidget: async () => ({ accepted: true }),
      approveOutcome: (outcomeId, revisionNumber, input, actor) =>
        Effect.runPromise(outcomes.approve(outcomeId, revisionNumber, input, actor)),
      mutateExternalDraft: async () => ({ accepted: true }),
      wakeAfterRejection: async (input) => {
        wakes.push(input);
      },
    });
    const route = createActivityRoutes(activity, outcomes);
    const call = async (method: string, path: string, userId: string) => {
      const request = new Request(`http://localhost${path}`, { method });
      const context = {
        app: { prisma },
        request,
        url: new URL(request.url),
        path,
        authMode: "disabled",
        authenticatedSessionId: null,
        authenticatedUserId: userId,
      } as unknown as RouteContext;
      try {
        const response = await route(context);
        return { status: response?.status ?? 404, body: await response?.json() };
      } catch (error) {
        const apiError = error as { status?: number; code?: string };
        return { status: apiError.status ?? 500, body: { code: apiError.code } };
      }
    };

    const bot = await prisma.bot.create({
      data: {
        name: "Panel E2E Bot",
        defaultDirectory: "/tmp",
        status: "active",
        spaceType: "enterprise",
        enterpriseId: "ent_panel_e2e",
        ownerUserId: "user_panel_owner",
        ownershipEpoch: 1,
        enterpriseLifecycleStatus: "active",
        conversation: { create: {} },
      },
      include: { conversation: true },
    });
    try {
      const channel = await prisma.channel.create({
        data: {
          kind: "bot_dm",
          name: "Panel E2E",
          directKey: `bot:${bot.id}`,
          members: { create: { botId: bot.id, ordinal: 0 } },
        },
      });
      const message = await prisma.message.create({
        data: {
          botId: bot.id,
          conversationId: bot.conversation!.id,
          role: "user",
          content: "panel e2e",
          status: "completed",
        },
      });
      const run = await prisma.run.create({
        data: {
          botId: bot.id,
          conversationId: bot.conversation!.id,
          userMessageId: message.id,
          status: "running",
          channelId: channel.id,
        },
      });
      const credential = await prisma.bitwardenReadApproval.create({
        data: {
          botId: bot.id,
          channelId: channel.id,
          sourceRunId: run.id,
          title: "邮箱",
          hostname: "mail.example.com",
          status: "pending",
          expiresAt: new Date(Date.now() + 3_600_000),
        },
      });
      const outcome = await prisma.outcome.create({
        data: {
          botId: bot.id,
          ownerId: "local",
          title: "Panel E2E goal",
          status: "pending_approval",
        },
      });
      const revision = await prisma.outcomeContractRevision.create({
        data: {
          outcomeId: outcome.id,
          revision: 1,
          status: "pending_approval",
          goal: ["Panel E2E"],
          boundaries: {},
          executionBotId: bot.id,
          contentHash: "panel-e2e",
          createdBy: "owner:local",
          criteria: {
            create: {
              ordinal: 1,
              statement: "Done",
              required: true,
              verificationMethod: "human_review",
            },
          },
        },
      });
      await prisma.outcome.update({
        where: { id: outcome.id },
        data: { currentRevisionId: revision.id },
      });

      // Non-owner: goal approve and credential reject both 403, nothing moves.
      const strangerApprove = await call(
        "POST",
        `/api/activity/panel/approvals/${outcome.id}/approve`,
        "user_panel_stranger"
      );
      expect(strangerApprove.status).toBe(403);
      expect(strangerApprove.body.code).toBe("bot_ownership_forbidden");
      const strangerReject = await call(
        "POST",
        `/api/activity/panel/approvals/${credential.id}/reject`,
        "user_panel_stranger"
      );
      expect(strangerReject.status).toBe(403);
      expect(
        (await prisma.outcome.findUnique({ where: { id: outcome.id } }))?.status
      ).toBe("pending_approval");
      expect(
        (await prisma.bitwardenReadApproval.findUnique({ where: { id: credential.id } }))
          ?.status
      ).toBe("pending");
      expect(wakes).toEqual([]);

      // Non-owner reads: bot panel 403, overview omits the bot.
      expect(
        (await call("GET", `/api/activity/panel/bots/${bot.id}`, "user_panel_stranger")).status
      ).toBe(403);
      const strangerOverview = await call("GET", "/api/activity/panel", "user_panel_stranger");
      expect(strangerOverview.status).toBe(200);
      expect(
        (strangerOverview.body.bots as Array<{ botId: string }>).some(
          (row) => row.botId === bot.id
        )
      ).toBe(false);

      // Owner: goal approve lands through the real OutcomeService.
      const ownerApprove = await call(
        "POST",
        `/api/activity/panel/approvals/${outcome.id}/approve`,
        "user_panel_owner"
      );
      expect(ownerApprove.status).toBe(200);
      expect(ownerApprove.body).toMatchObject({ pending: false });
      expect(
        (await prisma.outcome.findUnique({ where: { id: outcome.id } }))?.status
      ).not.toBe("pending_approval");

      // Owner repeat is idempotent, not a second approval.
      const ownerRepeat = await call(
        "POST",
        `/api/activity/panel/approvals/${outcome.id}/approve`,
        "user_panel_owner"
      );
      expect(ownerRepeat.status).toBe(200);
      expect(ownerRepeat.body).toMatchObject({ idempotent: true });

      // Owner credential reject settles the row and wakes the bot once.
      const ownerReject = await call(
        "POST",
        `/api/activity/panel/approvals/${credential.id}/reject`,
        "user_panel_owner"
      );
      expect(ownerReject.status).toBe(200);
      expect(ownerReject.body).toMatchObject({ status: "denied", pending: false });
      expect(
        (await prisma.bitwardenReadApproval.findUnique({ where: { id: credential.id } }))
          ?.status
      ).toBe("denied");
      expect(wakes).toHaveLength(1);

      // Owner reads see the bot.
      expect(
        (await call("GET", `/api/activity/panel/bots/${bot.id}`, "user_panel_owner")).status
      ).toBe(200);
      const ownerOverview = await call("GET", "/api/activity/panel", "user_panel_owner");
      expect(
        (ownerOverview.body.bots as Array<{ botId: string }>).some((row) => row.botId === bot.id)
      ).toBe(true);
    } finally {
      await prisma.outcome.deleteMany({ where: { botId: bot.id } });
      await prisma.bot.delete({ where: { id: bot.id } }).catch(() => undefined);
      await prisma.channel
        .deleteMany({ where: { directKey: `bot:${bot.id}` } })
        .catch(() => undefined);
      await prisma.$disconnect();
    }
  });
});
