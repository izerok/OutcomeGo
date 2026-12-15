import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES,
  validateSanitizedBotHandoverBundle,
  type BotHandoverAuthorityView,
  type BotOwnershipReconcileResponse,
} from "@outcomego/contracts";
import { createPrismaClient } from "@outcomego/db";
import {
  AgentDataStore,
  cleanupRetiredAgent,
  MemoryCurationService,
  RoutineService,
} from "@outcomego/messaging";
import { Effect } from "effect";
import { BotAgentStore } from "../../computer/src/bot-agent-store";
import { BoxStoreSync } from "../../computer/src/box-store-sync";
import { BrowserBroker } from "../../computer/src/browser/broker";
import { BrowserProfileAuthority } from "../../computer/src/browser/profile-authority";
import { TranscriptMirror } from "../../computer/src/transcript-mirror";
import { assertEnterpriseClientCapabilities } from "../src/api-auth";
import { errorResponse } from "../src/http";
import { botRoutes } from "../src/routes/bot";
import { channelRoutes } from "../src/routes/channel";
import { clientRoutes } from "../src/routes/client";
import { run, type RouteContext } from "../src/routes/context";
import { conversationRoutes } from "../src/routes/conversation";
import { internalHandoverRoutes } from "../src/routes/internal-handover";
import { outcomeOwner, requireOutcomeOwner } from "../src/routes/outcome-owner";
import { routineRoutes } from "../src/routes/routine";
import { voiceRoutes } from "../src/routes/voice";
import { BotHandoverExporter, computeHandoverBundleSha256 } from "../src/services/bot-handover-exporter";
import { BotHandoverImporter } from "../src/services/bot-handover-importer";
import { BotIdentityService } from "../src/services/bot-identity";
import {
  assertBotOwnership,
  ownershipActorFromRouteContext,
} from "../src/services/bot-ownership-guard";
import { BotRevocationService } from "../src/services/bot-revocation-service";
import { BotService } from "../src/services/bot-service";
import { OutcomeReviewService } from "../src/services/outcome-review-service";
import { OutcomeService } from "../src/services/outcome-service";
import { processEnvironment, storeProcessSecret } from "../src/services/process-secrets";
import { SearchService } from "../src/services/search-service";
import { OwnershipReconciler } from "../src/services/startup-recovery";
import { systemVersionEndpointPayload } from "../src/system-version";

const databaseUrl = process.env.OUTCOMEGO_TEST_DATABASE_URL;

const ENV_KEYS = [
  "OUTCOMEGO_SERVER_KIND",
  "OUTCOMEGO_ENTERPRISE_ID",
  "OUTCOMEGO_ENTERPRISE_NAME",
  "OUTCOMEGO_HUB_URL",
  "OUTCOMEGO_INSTANCE_ID",
  "OUTCOMEGO_HUB_INSTANCE_TOKEN",
  "OUTCOMEGO_ENTERPRISE_OWNER_USER_ID",
] as const;

const savedEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) savedEnv[key] = process.env[key];

const restoreEnv = () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
};

const setEnterpriseEnv = (ownerUserId = "user_lisi", enterpriseId = "ent_acme_01") => {
  restoreEnv();
  process.env.OUTCOMEGO_SERVER_KIND = "enterprise_employee_instance";
  process.env.OUTCOMEGO_ENTERPRISE_ID = enterpriseId;
  process.env.OUTCOMEGO_ENTERPRISE_NAME = "Acme Corp";
  process.env.OUTCOMEGO_HUB_URL = "https://hub.acme.example";
  process.env.OUTCOMEGO_INSTANCE_ID = `inst_${ownerUserId}`;
  process.env.OUTCOMEGO_HUB_INSTANCE_TOKEN = "hub-secret-token";
  process.env.OUTCOMEGO_ENTERPRISE_OWNER_USER_ID = ownerUserId;
};

const setPersonalEnv = () => {
  restoreEnv();
  delete process.env.OUTCOMEGO_SERVER_KIND;
  delete process.env.OUTCOMEGO_ENTERPRISE_ID;
  delete process.env.OUTCOMEGO_HUB_URL;
  delete process.env.OUTCOMEGO_ENTERPRISE_OWNER_USER_ID;
};

afterEach(() => {
  restoreEnv();
});

const makeContext = (
  app: Partial<RouteContext["app"]>,
  method: string,
  path: string,
  options: {
    body?: unknown;
    headers?: Record<string, string>;
    authenticatedUserId?: string | null;
    authMode?: "required" | "disabled";
  } = {}
): RouteContext => {
  const url = new URL(`http://localhost${path}`);
  const headers = new Headers(options.headers);
  if (
    process.env.OUTCOMEGO_SERVER_KIND === "enterprise_employee_instance" &&
    !headers.has("x-outcomego-client-capabilities")
  ) {
    headers.set("x-outcomego-client-capabilities", MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES.join(","));
  }
  if (options.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const request = new Request(url, {
    method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  return {
    app: app as RouteContext["app"],
    request,
    url,
    path: url.pathname,
    authMode: options.authMode ?? "required",
    authenticatedSessionId: options.authenticatedUserId ? "sess_test" : null,
    authenticatedUserId: options.authenticatedUserId ?? null,
    authenticatedUserName: options.authenticatedUserId ?? null,
  };
};

const invokeRoute = async (
  handler: (context: RouteContext) => Promise<Response | undefined>,
  context: RouteContext
) => {
  try {
    const response = await handler(context);
    if (!response) throw new Error(`Route did not match ${context.request.method} ${context.path}`);
    return { status: response.status, body: await response.json() };
  } catch (error) {
    const response = errorResponse(error);
    return { status: response.status, body: await response.json() };
  }
};

async function createTestBot(
  prisma: ReturnType<typeof createPrismaClient>,
  options: {
    id?: string;
    name: string;
    spaceType: "personal" | "enterprise";
    enterpriseId?: string | null;
    ownerUserId?: string | null;
    ownershipEpoch?: number;
    instructions?: string;
    inferenceProvider?: string | null;
    inferenceModel?: string | null;
    draftAllowedRecipients?: string[];
  }
) {
  const botId = options.id ?? crypto.randomUUID();
  const conversationId = crypto.randomUUID();
  const channelId = crypto.randomUUID();
  await prisma.bot.create({
    data: {
      id: botId,
      name: options.name,
      instructions: options.instructions ?? "Quarterly finance reporting assistant",
      defaultDirectory: "/workspace",
      status: "active",
      onboardingStatus: "completed",
      spaceType: options.spaceType,
      enterpriseId: options.spaceType === "enterprise" ? (options.enterpriseId ?? "ent_acme_01") : null,
      ownerUserId: options.spaceType === "enterprise" ? (options.ownerUserId ?? "user_lisi") : null,
      ownershipEpoch: options.ownershipEpoch ?? 1,
      enterpriseLifecycleStatus: "active",
      inferenceProvider: options.inferenceProvider ?? null,
      inferenceModel: options.inferenceModel ?? null,
      draftAllowedRecipients: options.draftAllowedRecipients ?? [],
      conversation: { create: { id: conversationId } },
    },
  });
  await prisma.channel.create({
    data: {
      id: channelId,
      kind: "bot_dm",
      name: options.name,
      directKey: `bot:${botId}`,
      members: { create: { botId, ordinal: 0 } },
    },
  });
  return { botId, conversationId, channelId };
}

describe("017.4 capabilities & computer-side cleanup primitives", () => {
  test("declares enterprise_bot_handover_v1 on /api/system/version only in enterprise mode and enforces bot_ownership_guard_v1", () => {
    setEnterpriseEnv("user_lisi");
    const enterprisePayload = systemVersionEndpointPayload(process.env, "stable");
    expect(enterprisePayload.serverKind).toBe("enterprise_employee_instance");
    expect(enterprisePayload.instanceCapabilities).toContain("bot_ownership_guard_v1");
    expect(enterprisePayload.instanceCapabilities).toContain("enterprise_bot_handover");
    expect(enterprisePayload.instanceCapabilities).toContain("enterprise_bot_handover_v1");

    // Missing capability header is fail-closed rejected in enterprise mode.
    const noHeaderReq = new Request("http://localhost/api/bots");
    expect(() => assertEnterpriseClientCapabilities(noHeaderReq)).toThrow(/enterprise capabilities/);

    // Old client lacking bot_ownership_guard_v1 is rejected in enterprise mode.
    const oldClientReq = new Request("http://localhost/api/bots", {
      headers: { "x-outcomego-client-capabilities": "space_isolation_v1,hide_model_settings_v1" },
    });
    expect(() => assertEnterpriseClientCapabilities(oldClientReq)).toThrow(/bot_ownership_guard_v1/);

    // Client lacking hide_model_settings_v1 is also rejected in enterprise mode.
    const missingHideModelReq = new Request("http://localhost/api/bots", {
      headers: {
        "x-outcomego-client-capabilities":
          "space_isolation_v1,enterprise_disconnect_fail_closed_v1,bot_ownership_guard_v1",
      },
    });
    expect(() => assertEnterpriseClientCapabilities(missingHideModelReq)).toThrow(/hide_model_settings_v1/);

    const modernClientReq = new Request("http://localhost/api/bots", {
      headers: {
        "x-outcomego-client-capabilities": MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES.join(","),
      },
    });
    expect(() => assertEnterpriseClientCapabilities(modernClientReq)).not.toThrow();

    // Personal mode declares no enterprise capabilities and never rejects older clients.
    setPersonalEnv();
    const personalPayload = systemVersionEndpointPayload(process.env, "stable");
    expect(personalPayload.serverKind).toBe("personal");
    expect(personalPayload.instanceCapabilities).toEqual([]);
    expect(() => assertEnterpriseClientCapabilities(noHeaderReq)).not.toThrow();
    expect(() => assertEnterpriseClientCapabilities(oldClientReq)).not.toThrow();
  });

  test("purges BotAgentStore, TranscriptMirror, BoxStoreSync agent prefix, BrowserProfileAuthority and BrowserBroker state", async () => {
    const tempHome = await mkdtemp(join(tmpdir(), "handover-comp-cleanup-"));
    try {
      const botId = crypto.randomUUID();
      const agentDataRoot = join(tempHome, "agent-data");
      const sandRoot = join(tempHome, "sand-data");
      const storeRoot = join(tempHome, "box-store");
      const workspaceRoot = join(tempHome, "workspace");
      await mkdir(join(sandRoot, "agents", botId), { recursive: true });
      await writeFile(join(sandRoot, "agents", botId, "state.json"), JSON.stringify({ private: true }));
      await mkdir(workspaceRoot, { recursive: true });

      const agentStore = new BotAgentStore(agentDataRoot);
      await agentStore.initializeAgent(botId);
      await agentStore.appendTranscriptEntry(botId, "evt-1", { content: "Lisi private chat" });

      const mirror = new TranscriptMirror(tempHome);
      await mirror.replace({
        botId,
        generatedAt: new Date().toISOString(),
        events: [{ id: "evt-1", type: "visible_message", at: new Date().toISOString(), content: "Lisi secret" } as never],
      });

      const boxStore = new BoxStoreSync({
        storeRoot,
        home: tempHome,
        sandRoot,
        workspaceRoot,
      });
      await boxStore.start();
      const beforeManifest = await boxStore.snapshotOut({ all: true });
      expect(beforeManifest.files.some((f) => f.path.includes(botId))).toBe(true);

      const profileDir = join(tempHome, "chrome-profile");
      await mkdir(join(profileDir, "Default"), { recursive: true });
      await writeFile(join(profileDir, "Local State"), "{}");
      await writeFile(join(profileDir, "Default", "Preferences"), "{}");
      const authority = new BrowserProfileAuthority(tempHome);
      await authority.publish(profileDir);

      const broker = new BrowserBroker(tempHome);
      await mkdir(join(tempHome, ".outcomego"), { recursive: true });
      await writeFile(join(tempHome, ".outcomego", "browser-authority.json.enc"), "encrypted");

      // Execute all computer-side cleanup primitives.
      expect(await agentStore.deleteAgent(botId)).toBe(true);
      expect(await mirror.delete(botId)).toBe(true);
      const purged = await boxStore.purgeAgentPrefix(botId);
      expect(purged.removedFiles).toBeGreaterThan(0);
      await authority.clear({ clearClientCertificates: true });
      await broker.clearBotState(botId, { wipeAuthority: true });

      // Verify none of the agent/transcript/browser artifacts survive.
      expect(await stat(agentStore.agentDirectory(botId)).catch(() => null)).toBeNull();
      expect(await stat(join(mirror.root, botId)).catch(() => null)).toBeNull();
      expect(await stat(join(tempHome, ".outcomego", "browser-profile-authority")).catch(() => null)).toBeNull();
      expect(await stat(join(tempHome, ".outcomego", "browser-authority.json.enc")).catch(() => null)).toBeNull();
    } finally {
      await rm(tempHome, { recursive: true, force: true });
    }
  });
});

describe("017.4 end-to-end DB integration: S4.1–S4.6", () => {
  test.skipIf(!databaseUrl)(
    "S4.1: enforces single ownership (blocks admin/colleague/collaborator/guest), freeze/unfreeze preserves owner & epoch, and personal space is untouched",
    async () => {
      const prisma = createPrismaClient(databaseUrl!);
      const tempRoot = await mkdtemp(join(tmpdir(), "handover-s41-"));
      const agentData = new AgentDataStore(prisma, {
        root: join(tempRoot, "agent-data"),
        workspaceRoot: tempRoot,
      });
      const createdBotIds: string[] = [];

      try {
        setEnterpriseEnv("user_lisi");
        const entBot = await createTestBot(prisma, {
          name: "Bot A",
          spaceType: "enterprise",
          ownerUserId: "user_lisi",
        });
        createdBotIds.push(entBot.botId);

        const personalBot = await createTestBot(prisma, {
          name: "Bot A",
          spaceType: "personal",
          inferenceProvider: "openai",
          inferenceModel: "gpt-4o",
        });
        createdBotIds.push(personalBot.botId);

        const botService = new BotService(
          prisma,
          { send: async () => crypto.randomUUID() } as never,
          tempRoot,
          async () => Response.json({ ok: true }),
          agentData
        );
        const searchService = new SearchService(prisma);
        const revocation = new BotRevocationService(prisma, async () => Response.json({ ok: true }), agentData);

        const routeApp = {
          prisma,
          updateBot: botService.update,
          botTranscript: () => Effect.succeed({ botId: entBot.botId, generatedAt: new Date().toISOString(), events: [] } as never),
          listRoutines: () => Effect.succeed([] as never),
          listBotMemories: (id: string) => Effect.promise(() => agentData.listBotMemories(id)),
          sendChannelMessage: () => Effect.succeed({ ok: true } as never),
          voice: { create: async () => ({ id: "vs-1" }) } as never,
          search: searchService.search,
        };

        // Non-owners (enterprise admin, colleague Wang Wu, collaborator Zhang San, external guest) are ALL blocked.
        for (const intruder of [
          { userId: "user_admin", role: "enterprise_admin" },
          { userId: "user_wangwu", role: "colleague" },
          { userId: "user_zhangsan", role: "collaborator" },
          { userId: "user_guest", role: "guest" },
        ]) {
          const headers = { "x-outcomego-actor-role": intruder.role };
          const patchRes = await invokeRoute(
            conversationRoutes,
            makeContext(routeApp, "PATCH", `/api/bots/${entBot.botId}`, {
              authenticatedUserId: intruder.userId,
              headers,
              body: { title: "Hijacked" },
            })
          );
          expect(patchRes.status).toBe(403);
          expect(patchRes.body.error.code).toBe("bot_ownership_forbidden");

          const dmRes = await invokeRoute(
            channelRoutes,
            makeContext(routeApp, "POST", `/api/channels/${entBot.channelId}/messages`, {
              authenticatedUserId: intruder.userId,
              headers,
              body: { content: "Steal chat", clientRequestId: crypto.randomUUID() },
            })
          );
          expect(dmRes.status).toBe(403);
          expect(dmRes.body.error.code).toBe("bot_ownership_forbidden");

          const routineRes = await invokeRoute(
            routineRoutes,
            makeContext(routeApp, "GET", `/api/bots/${entBot.botId}/routines`, {
              authenticatedUserId: intruder.userId,
              headers,
            })
          );
          expect(routineRes.status).toBe(403);
          expect(routineRes.body.error.code).toBe("bot_ownership_forbidden");

          const voiceRes = await invokeRoute(
            voiceRoutes,
            makeContext(routeApp, "POST", "/api/voice/sessions", {
              authenticatedUserId: intruder.userId,
              headers,
              body: {
                botId: entBot.botId,
                channelId: entBot.channelId,
                clientPlatform: "macos",
                clientInstanceId: "client-intruder",
              },
            })
          );
          expect(voiceRes.status).toBe(403);
          expect(voiceRes.body.error.code).toBe("bot_ownership_forbidden");
        }

        // Sole owner Lisi succeeds with matching epoch.
        const ownerPatch = await invokeRoute(
          conversationRoutes,
          makeContext(routeApp, "PATCH", `/api/bots/${entBot.botId}`, {
            authenticatedUserId: "user_lisi",
            headers: { "x-outcomego-ownership-epoch": "1" },
            body: { title: "Finance Lead Assistant" },
          })
        );
        expect(ownerPatch.status).toBe(200);

        // Stale epoch header returns 403 ownership_epoch_stale.
        const staleEpochRes = await invokeRoute(
          botRoutes,
          makeContext(routeApp, "GET", `/api/bots/${entBot.botId}/transcript`, {
            authenticatedUserId: "user_lisi",
            headers: { "x-outcomego-ownership-epoch": "99" },
          })
        );
        expect(staleEpochRes.status).toBe(403);
        expect(staleEpochRes.body.error.code).toBe("ownership_epoch_stale");

        // Job transfer / temporary suspension freezes Bot A WITHOUT changing ownerUserId or ownershipEpoch.
        const frozen = await revocation.freezeBot(entBot.botId, "temporary_suspension", {
          actorUserId: "user_admin",
        });
        expect(frozen.lifecycleStatus).toBe("frozen");
        expect(frozen.ownerUserId).toBe("user_lisi");
        expect(frozen.ownershipEpoch).toBe(1);

        // Even Lisi is blocked while frozen, including processEnvironment and memory curation.
        await expect(
          assertBotOwnership(prisma, entBot.botId, { userId: "user_lisi", requestedEpoch: 1 })
        ).rejects.toMatchObject({ status: 403, code: "bot_frozen" });
        await expect(processEnvironment(prisma, entBot.botId)).rejects.toMatchObject({
          status: 403,
          code: "bot_frozen",
        });

        const curation = new MemoryCurationService(prisma, {
          enqueueWake: async () => ({ run: { id: crypto.randomUUID() } }),
        });
        await expect(curation.runNow(entBot.botId)).rejects.toMatchObject({
          status: 403,
          code: "bot_frozen",
        });

        // Lifting temporary suspension restores active state with unchanged owner & epoch.
        const unfrozen = await revocation.unfreezeBot(entBot.botId, { actorUserId: "user_admin" });
        expect(unfrozen).toMatchObject({
          botId: entBot.botId,
          ownerUserId: "user_lisi",
          ownershipEpoch: 1,
          lifecycleStatus: "active",
        });

        // Personal bot with identical name "Bot A" is strictly excluded from enterprise freeze/export and keeps personal secrets.
        await expect(revocation.freezeBot(personalBot.botId, "suspended")).rejects.toMatchObject({
          status: 403,
          code: "personal_bot_enterprise_action_forbidden",
        });
        await storeProcessSecret(prisma, personalBot.botId, personalBot.channelId, "PERSONAL_API_KEY", "pk_123", "personal");
        const personalEnv = await processEnvironment(prisma, personalBot.botId);
        expect(personalEnv.PERSONAL_API_KEY).toBe("pk_123");
      } finally {
        await prisma.processSecret.deleteMany({ where: { ownerKey: "personal", name: "PERSONAL_API_KEY" } }).catch(() => undefined);
        await prisma.channel.deleteMany({ where: { directKey: { in: createdBotIds.map((id) => `bot:${id}`) } } }).catch(() => undefined);
        await prisma.bot.deleteMany({ where: { id: { in: createdBotIds } } }).catch(() => undefined);
        await prisma.$disconnect();
        await rm(tempRoot, { recursive: true, force: true });
      }
    }
  );

  test.skipIf(!databaseUrl)(
    "S4.2, S4.3, S4.4: 8-step handover with revocation abort, uncertain side effects, strict privacy/epoch isolation, paused routines, and zero predecessor leakage",
    async () => {
      const prisma = createPrismaClient(databaseUrl!);
      const tempRoot = await mkdtemp(join(tmpdir(), "handover-s42-"));
      const agentData = new AgentDataStore(prisma, {
        root: join(tempRoot, "agent-data"),
        workspaceRoot: tempRoot,
      });
      const runtimeCalls: Array<{ method: string; path: string }> = [];
      const mockComputerFetch = async (path: string, init: RequestInit) => {
        runtimeCalls.push({ method: init.method ?? "GET", path });
        return Response.json({ ok: true });
      };
      const createdBotIds: string[] = [];
      const createdPluginIds: string[] = [];
      const createdHandoverIds: string[] = [];

      try {
        setEnterpriseEnv("user_lisi");
        const botA = await createTestBot(prisma, {
          name: "Finance Bot A",
          spaceType: "enterprise",
          ownerUserId: "user_lisi",
          instructions: "Follow quarterly accounting cutoff SOP",
          inferenceProvider: "openai",
          inferenceModel: "gpt-4o",
          draftAllowedRecipients: ["finance-director@acme.example"],
        });
        createdBotIds.push(botA.botId);

        // Populate predecessor data:
        // 1. Approved business memory M1, private memory M2, unclassified memory M3 (defaults personal_private)
        await agentData.ownerAddMemory(botA.botId, {
          kind: "profile",
          content: "M1: Quarterly report cutoff is T+3 business days",
          visibilityClass: "business_approved",
        });
        await agentData.ownerAddMemory(botA.botId, {
          kind: "profile",
          content: "M2: Lisi prefers window seat and vegan reimbursement",
          visibilityClass: "personal_private",
        });
        await agentData.ownerAddMemory(botA.botId, {
          kind: "log",
          content: "M3: Unclassified personal weekend schedule note",
        });

        // 2. Identity revision in epoch 1
        const identityService = new BotIdentityService(prisma);
        const epoch1Rev = await prisma.$transaction((tx) =>
          identityService.setIdentity(tx, botA.botId, "Follow quarterly accounting cutoff SOP v2", {
            source: "owner",
            actorUserId: "user_lisi",
          })
        );
        expect(epoch1Rev.updated).toBe(true);

        // 3. Saved skill + active Routine with legacy personal model override + AutomationWebhook
        await prisma.savedSkill.create({
          data: {
            botId: botA.botId,
            slug: `q-report-${botA.botId.slice(0, 8)}`,
            name: "Quarterly Report",
            description: "Generate quarterly statement",
            body: "Check ledger and prepare Q report",
          },
        });
        const routine = await prisma.routine.create({
          data: {
            botId: botA.botId,
            slug: "monthly-close",
            name: "Monthly Close",
            prompt: "Run monthly close checklist",
            scheduleText: "every day at 09:00",
            scheduleKind: "cron",
            cronExpression: "0 9 * * *",
            timezone: "UTC",
            enabled: true,
            nextRunAt: new Date(Date.now() - 60_000),
            inferenceProvider: "openai",
            inferenceModel: "gpt-4o",
            inferenceReasoning: "high",
          },
        });
        await prisma.routineRevision.create({
          data: {
            routineId: routine.id,
            revision: 1,
            name: routine.name,
            prompt: routine.prompt,
            scheduleText: routine.scheduleText,
            scheduleKind: routine.scheduleKind,
            cronExpression: routine.cronExpression,
            timezoneMode: routine.timezoneMode,
            timezone: routine.timezone,
            enabled: true,
            source: "ui",
          },
        });
        const webhook = await prisma.automationWebhook.create({
          data: {
            routineId: routine.id,
            source: "webhook",
            ownerKind: "bot",
            ownerId: botA.botId,
            signingSecret: "whsec_lisi_secret",
            callbackUrl: "https://emp.acme.example/hook/1",
            enabled: true,
            status: "active",
          },
        });

        // 4. Private chat message, active run, Bitwarden approval, network policy approval, external binding & uncertain delivery, process secret
        const dmMsg = await prisma.channelMessage.create({
          data: {
            channelId: botA.channelId,
            sender: "user",
            content: "Lisi confidential salary discussion",
          },
        });
        const userMsg = await prisma.message.create({
          data: {
            botId: botA.botId,
            conversationId: botA.conversationId,
            role: "user",
            status: "completed",
            content: "Run payroll reconciliation",
          },
        });
        const activeRun = await prisma.run.create({
          data: {
            botId: botA.botId,
            conversationId: botA.conversationId,
            channelId: botA.channelId,
            userMessageId: userMsg.id,
            status: "running",
            origin: "user",
          },
        });
        const bwApproval = await prisma.bitwardenReadApproval.create({
          data: {
            botId: botA.botId,
            channelId: botA.channelId,
            sourceRunId: activeRun.id,
            title: "Payroll Vault",
            hostname: "payroll.acme.example",
            status: "approved",
            expiresAt: new Date(Date.now() + 600_000),
            leaseTokenHash: "lease_hash_lisi",
            leaseExpiresAt: new Date(Date.now() + 600_000),
          },
        });
        const netApproval = await prisma.computerNetworkPolicyApproval.create({
          data: {
            botId: botA.botId,
            channelId: botA.channelId,
            sourceRunId: activeRun.id,
            sourceCallId: "call-net-1",
            expectedRevision: 1,
            mode: "allowlist",
            rules: [],
            status: "approved",
            expiresAt: new Date(Date.now() + 600_000),
          },
        });
        const installation = await prisma.pluginInstallation.create({
          data: {
            pluginKey: `test-mail-${botA.botId.slice(0, 8)}`,
            version: "1.0.0",
            name: "Test Mail",
            publisher: "test",
            manifest: {},
          },
        });
        createdPluginIds.push(installation.id);
        const connection = await prisma.pluginConnection.create({
          data: {
            installationId: installation.id,
            connectorKey: "mail",
            name: "Lisi Mail",
            alias: `mail-${botA.botId.slice(0, 8)}`,
            transport: "stdio",
            authType: "none",
            status: "ready",
          },
        });
        const binding = await prisma.externalMessagingBinding.create({
          data: {
            connectionId: connection.id,
            botId: botA.botId,
            enabled: true,
            status: "active",
          },
        });
        await prisma.externalOutboundDelivery.create({
          data: {
            callId: `external-delivery:${crypto.randomUUID()}`,
            connectionId: connection.id,
            botId: botA.botId,
            runId: activeRun.id,
            channelMessageId: dmMsg.id,
            status: "uncertain",
            errorCode: "timeout",
          },
        });
        await prisma.pluginInvocation.create({
          data: {
            callId: `plug-inv-${crypto.randomUUID()}`,
            connectionId: connection.id,
            botId: botA.botId,
            runId: activeRun.id,
            toolName: "mail_send",
            status: "running",
          },
        });
        await storeProcessSecret(prisma, botA.botId, botA.channelId, "LISI_BANK_TOKEN", "secret_lisi_999", "bot");

        const revocation = new BotRevocationService(prisma, mockComputerFetch, agentData);
        const exporter = new BotHandoverExporter(prisma);
        const handoverId = crypto.randomUUID();
        createdHandoverIds.push(handoverId);

        // Precondition: cannot export while bot is still active (zero co-control window).
        await expect(
          exporter.exportForHandover({
            handoverId,
            enterpriseId: "ent_acme_01",
            botId: botA.botId,
            triggerType: "post_suspension_offboarding",
            sourceOwnerUserId: "user_lisi",
            targetOwnerUserId: "user_wangwu",
            expectedSourceEpoch: 1,
            targetEpoch: 2,
            idempotencyKey: `idem-${handoverId}`,
          })
        ).rejects.toMatchObject({ status: 409, code: "bot_not_frozen" });

        // Step 1 (S4.3): Sudden suspension freezes bot, cancels active run, pauses routines, revokes approvals, captures uncertain side effects.
        const freezeResult = await revocation.freezeBot(botA.botId, "sudden_suspension", {
          actorUserId: "user_admin",
        });
        expect(freezeResult.cancelledRunIds).toContain(activeRun.id);
        expect(freezeResult.pausedRoutineCount).toBe(1);
        expect(freezeResult.disabledWebhookCount).toBe(1);
        expect(freezeResult.disabledBindingCount).toBe(1);
        expect(freezeResult.revokedBitwardenApprovalCount).toBe(1);
        expect(freezeResult.revokedNetworkApprovalCount).toBe(1);
        expect(freezeResult.uncertainSideEffects.length).toBeGreaterThanOrEqual(2);
        expect(runtimeCalls.some((c) => c.path.includes(activeRun.id))).toBe(true);

        const refreshedBw = await prisma.bitwardenReadApproval.findUniqueOrThrow({ where: { id: bwApproval.id } });
        expect(refreshedBw.status).toBe("expired");
        expect(refreshedBw.leaseTokenHash).toBeNull();
        const refreshedNet = await prisma.computerNetworkPolicyApproval.findUniqueOrThrow({ where: { id: netApproval.id } });
        expect(refreshedNet.status).toBe("expired");
        const refreshedWebhook = await prisma.automationWebhook.findUniqueOrThrow({ where: { id: webhook.id } });
        expect(refreshedWebhook.enabled).toBe(false);
        const refreshedBinding = await prisma.externalMessagingBinding.findUniqueOrThrow({ where: { id: binding.id } });
        expect(refreshedBinding.enabled).toBe(false);

        // RoutineService.dispatchDue skips frozen enterprise bot.
        const routineService = new RoutineService(prisma, {
          enqueueWake: async () => ({ run: { id: crypto.randomUUID() } }),
        });
        expect(await routineService.dispatchDue()).toBe(0);

        // Step 2: Export sanitized handover bundle without Lisi being online.
        const exported = await exporter.exportForHandover({
          handoverId,
          enterpriseId: "ent_acme_01",
          botId: botA.botId,
          triggerType: "post_suspension_offboarding",
          sourceOwnerUserId: "user_lisi",
          targetOwnerUserId: "user_wangwu",
          expectedSourceEpoch: 1,
          targetEpoch: 2,
          idempotencyKey: `idem-${handoverId}`,
        });
        const bundle = validateSanitizedBotHandoverBundle(exported.bundle);
        expect(bundle.botId).toBe(botA.botId);
        expect(bundle.targetEpoch).toBe(2);
        expect(bundle.businessMemories.map((m) => m.fact)).toEqual([
          "M1: Quarterly report cutoff is T+3 business days",
        ]);
        expect(bundle.pausedRoutines).toHaveLength(1);
        expect(bundle.pausedRoutines[0]!.enabled).toBe(false);
        expect(bundle.uncertainSideEffects.length).toBeGreaterThanOrEqual(2);
        expect("inferenceModel" in bundle.profile).toBe(false);
        expect("draftAllowedRecipients" in bundle.profile).toBe(false);

        // Step 3: Finalize source cleanup (simulating post-commit source side) & verify tombstone + stripped secrets.
        const finalized = await revocation.finalizeSourceTransfer(botA.botId, handoverId, 2, {
          actorUserId: "system:hub-008",
        });
        expect(finalized.lifecycleStatus).toBe("transferred");
        expect(await prisma.processSecret.count({ where: { botId: botA.botId } })).toBe(0);
        expect(await prisma.externalMessagingBinding.count({ where: { botId: botA.botId } })).toBe(0);
        const tombstone = await prisma.retiredAgent.findUniqueOrThrow({ where: { id: botA.botId } });
        expect(tombstone.reason).toBe("transferred");
        expect(tombstone.transferredEpoch).toBe(2);
        expect(runtimeCalls.some((c) => c.method === "DELETE" && c.path === `/v1/transcripts/${botA.botId}`)).toBe(true);
        expect(runtimeCalls.some((c) => c.method === "DELETE" && c.path === `/v1/box-store/agents/${botA.botId}`)).toBe(true);
        expect(runtimeCalls.some((c) => c.method === "DELETE" && c.path === `/v1/browser/state/${botA.botId}`)).toBe(true);

        // Simulate target employee instance (Wang Wu's isolated DB) by clearing source row before staging same Bot.id.
        await prisma.botHandoverRecord.deleteMany({ where: { handoverId } });
        await prisma.channel.deleteMany({ where: { directKey: `bot:${botA.botId}` } });
        await prisma.memoryFact.deleteMany({ where: { namespace: `agent:${botA.botId}` } });
        await prisma.bot.delete({ where: { id: botA.botId } });

        // Step 4: Stage import on Wang Wu's enterprise instance.
        setEnterpriseEnv("user_wangwu");
        const importer = new BotHandoverImporter(prisma, tempRoot, mockComputerFetch);
        const staged = await importer.stageImport({
          bundle,
          sourceOwnerUserId: "user_lisi",
          targetOwnerUserId: "user_wangwu",
          triggerType: "post_suspension_offboarding",
          idempotencyKey: `target-${handoverId}`,
        });
        expect(staged.status).toBe("staged");
        expect(staged.botId).toBe(botA.botId);

        // Zero co-control: while handover_pending, Bot A is invisible in listBots and blocked by ownership guard.
        const targetBotService = new BotService(
          prisma,
          { send: async () => crypto.randomUUID() } as never,
          tempRoot,
          mockComputerFetch,
          agentData
        );
        const visibleWhileStaged = await Effect.runPromise(
          targetBotService.list(false, { userId: "user_wangwu" })
        );
        expect(visibleWhileStaged.some((b) => b.id === botA.botId)).toBe(false);
        await expect(
          assertBotOwnership(prisma, botA.botId, { userId: "user_wangwu", requestedEpoch: 2 })
        ).rejects.toMatchObject({ status: 403, code: "bot_frozen" });

        // Step 5: Hub commits and issues authority receipt -> activate on Wang Wu's instance.
        const authorityReceipt: BotHandoverAuthorityView = {
          handoverId,
          enterpriseId: "ent_acme_01",
          botId: botA.botId,
          status: "committed",
          authoritativeOwnerUserId: "user_wangwu",
          authoritativeEpoch: 2,
          authoritativeLifecycleStatus: "active",
          committedAt: new Date().toISOString(),
          cancelledAt: null,
        };
        const activated = await importer.activateHandover(handoverId, authorityReceipt);
        expect(activated).toMatchObject({
          ok: true,
          alreadyCompleted: false,
          botId: botA.botId,
          ownerUserId: "user_wangwu",
          ownershipEpoch: 2,
          lifecycleStatus: "active",
        });

        // Verify S4.4 on Wang Wu's activated Bot A:
        const targetBot = await prisma.bot.findUniqueOrThrow({ where: { id: botA.botId } });
        expect(targetBot.id).toBe(botA.botId);
        expect(targetBot.ownerUserId).toBe("user_wangwu");
        expect(targetBot.ownershipEpoch).toBe(2);
        expect(targetBot.inferenceProvider).toBeNull();
        expect(targetBot.inferenceModel).toBeNull();
        expect(targetBot.draftAllowedRecipients).toEqual([]);

        // Fresh empty bot_dm channel with zero predecessor messages.
        const targetDm = await prisma.channel.findUniqueOrThrow({ where: { directKey: `bot:${botA.botId}` } });
        expect(await prisma.channelMessage.count({ where: { channelId: targetDm.id } })).toBe(0);

        // Only M1 is accessible; M2 & M3 are completely absent and un-recallable.
        const targetMemories = await agentData.listBotMemories(botA.botId);
        expect(targetMemories.memories.map((m) => m.content)).toEqual([
          "M1: Quarterly report cutoff is T+3 business days",
        ]);
        const recallM2 = await agentData.recallMemory(botA.botId, { query: "reimbursement vegan" });
        expect(recallM2).toContain("No facts");

        // Snapshots: only seq=1 epoch=2 baseline exists; any epoch=1 snapshot cannot be accessed or restored.
        const snapshots = await agentData.listMemorySnapshots(botA.botId);
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0]!.seq).toBe(1);
        const syntheticOldSnapshot = await prisma.botMemorySnapshot.create({
          data: {
            botId: botA.botId,
            seq: 99,
            kind: "rolling",
            source: "owner",
            ownershipEpoch: 1,
            actorUserId: "user_lisi",
            factCount: 1,
            facts: [{ logicalId: "old", tier: "profile", fact: "Lisi secret", origin: "owner", createdAt: Date.now() }],
            changes: [],
          },
        });
        expect((await agentData.listMemorySnapshots(botA.botId)).some((s) => s.id === syntheticOldSnapshot.id)).toBe(false);
        await expect(agentData.restoreMemorySnapshot(botA.botId, syntheticOldSnapshot.id)).rejects.toMatchObject({
          status: 403,
          code: "ownership_epoch_stale",
        });

        // Identity revisions: only epoch=2 handover_baseline visible; epoch=1 revision cannot be read or restored.
        const revisions = await identityService.listRevisions(botA.botId);
        expect(revisions).toHaveLength(1);
        const syntheticOldRevision = await prisma.botIdentityRevision.create({
          data: {
            botId: botA.botId,
            content: "Lisi private prompt",
            source: "owner",
            ownershipEpoch: 1,
            actorUserId: "user_lisi",
          },
        });
        expect((await identityService.listRevisions(botA.botId)).some((r) => r.id === syntheticOldRevision.id)).toBe(false);
        await expect(identityService.getRevision(botA.botId, syntheticOldRevision.id)).rejects.toMatchObject({
          status: 403,
          code: "ownership_epoch_stale",
        });

        // Routines are paused and model-stripped.
        const migratedRoutines = await prisma.routine.findMany({ where: { botId: botA.botId } });
        expect(migratedRoutines).toHaveLength(1);
        expect(migratedRoutines[0]!.enabled).toBe(false);
        expect(migratedRoutines[0]!.pausedAt).not.toBeNull();
        expect(migratedRoutines[0]!.inferenceModel).toBeNull();

        // Process environment has zero predecessor secrets.
        const targetEnv = await processEnvironment(prisma, botA.botId);
        expect(targetEnv.LISI_BANK_TOKEN).toBeUndefined();

        // S4.6 Idempotency: replaying activateHandover does NOT reset Wang Wu's new chat or bump epoch.
        await prisma.channelMessage.create({
          data: { channelId: targetDm.id, sender: "user", content: "Wang Wu first message" },
        });
        const replayActivated = await importer.activateHandover(handoverId, authorityReceipt);
        expect(replayActivated.alreadyCompleted).toBe(true);
        expect(replayActivated.ownershipEpoch).toBe(2);
        expect(await prisma.channelMessage.count({ where: { channelId: targetDm.id } })).toBe(1);

        // Stale token from former owner Lisi (epoch=1) against Wang Wu's active instance returns 403 ownership_epoch_stale
        // AND NEVER clears or modifies Wang Wu's active bot!
        await expect(
          assertBotOwnership(prisma, botA.botId, { userId: "user_lisi", requestedEpoch: 1 })
        ).rejects.toMatchObject({ status: 403, code: "ownership_epoch_stale" });
        const botAfterStaleToken = await prisma.bot.findUniqueOrThrow({ where: { id: botA.botId } });
        expect(botAfterStaleToken.enterpriseLifecycleStatus).toBe("active");
        expect(botAfterStaleToken.ownerUserId).toBe("user_wangwu");
        expect(botAfterStaleToken.ownershipEpoch).toBe(2);
      } finally {
        await prisma.botHandoverRecord.deleteMany({ where: { handoverId: { in: createdHandoverIds } } }).catch(() => undefined);
        await prisma.retiredAgent.deleteMany({ where: { id: { in: createdBotIds } } }).catch(() => undefined);
        await prisma.channel.deleteMany({ where: { directKey: { in: createdBotIds.map((id) => `bot:${id}`) } } }).catch(() => undefined);
        await prisma.memoryFact.deleteMany({ where: { namespace: { in: createdBotIds.map((id) => `agent:${id}`) } } }).catch(() => undefined);
        await prisma.bot.deleteMany({ where: { id: { in: createdBotIds } } }).catch(() => undefined);
        await prisma.pluginInstallation.deleteMany({ where: { id: { in: createdPluginIds } } }).catch(() => undefined);
        await prisma.$disconnect();
        await rm(tempRoot, { recursive: true, force: true });
      }
    }
  );

  test.skipIf(!databaseUrl)(
    "S4.5 & S4.6: privacy scan failure rollback, timeout authority reconciliation, reassignment late-receipt rejection, OwnershipReconciler anti-resurrection, and decoupled Outcome acceptance",
    async () => {
      const prisma = createPrismaClient(databaseUrl!);
      const tempRoot = await mkdtemp(join(tmpdir(), "handover-s45-"));
      const agentData = new AgentDataStore(prisma, {
        root: join(tempRoot, "agent-data"),
        workspaceRoot: tempRoot,
      });
      const createdBotIds: string[] = [];
      const createdOutcomeIds: string[] = [];
      const createdHandoverIds: string[] = [];

      try {
        setEnterpriseEnv("user_lisi");
        const botB = await createTestBot(prisma, {
          name: "Compliance Bot B",
          spaceType: "enterprise",
          ownerUserId: "user_lisi",
          instructions: "Business rule mixed with [PERSONAL_PRIVATE] Lisi diary",
        });
        createdBotIds.push(botB.botId);

        const revocation = new BotRevocationService(prisma, async () => Response.json({ ok: true }), agentData);
        const exporter = new BotHandoverExporter(prisma);
        await revocation.freezeBot(botB.botId, "offboarding");

        // Privacy separation failure rolls Bot B back to frozen(privacy_separation_uncertain) and preserves source assets.
        const failedHandoverId = crypto.randomUUID();
        createdHandoverIds.push(failedHandoverId);
        await expect(
          exporter.exportForHandover({
            handoverId: failedHandoverId,
            enterpriseId: "ent_acme_01",
            botId: botB.botId,
            triggerType: "scheduled_offboarding",
            sourceOwnerUserId: "user_lisi",
            targetOwnerUserId: "user_wangwu",
            expectedSourceEpoch: 1,
            targetEpoch: 2,
            idempotencyKey: `idem-${failedHandoverId}`,
          })
        ).rejects.toMatchObject({ status: 409, code: "privacy_separation_uncertain" });
        const botBAfterFail = await prisma.bot.findUniqueOrThrow({ where: { id: botB.botId } });
        expect(botBAfterFail.enterpriseLifecycleStatus).toBe("frozen");
        expect(botBAfterFail.frozenReason).toBe("privacy_separation_uncertain");
        expect(botBAfterFail.ownerUserId).toBe("user_lisi");

        // Decoupled Outcome acceptance (S4.5):
        // Create Outcome owned by Zhang San, linked to Bot C (owned by Lisi).
        const botC = await createTestBot(prisma, {
          name: "Settlement Bot C",
          spaceType: "enterprise",
          ownerUserId: "user_lisi",
        });
        createdBotIds.push(botC.botId);

        const outcomeId = crypto.randomUUID();
        createdOutcomeIds.push(outcomeId);
        const revisionId = crypto.randomUUID();
        const criterionId = crypto.randomUUID();
        const workItemId = crypto.randomUUID();
        await prisma.outcome.create({
          data: {
            id: outcomeId,
            ownerId: "user_zhangsan",
            ownerUserId: "user_zhangsan",
            enterpriseId: "ent_acme_01",
            botId: botC.botId,
            title: "Monthly Settlement Q4",
            status: "review_pending",
            createdBy: "user:user_zhangsan",
          },
        });
        await prisma.outcomeContractRevision.create({
          data: {
            id: revisionId,
            outcomeId,
            revision: 1,
            goal: "Complete Q4 monthly settlement",
            boundaries: { included: [], excluded: [] },
            executionBotId: botC.botId,
            contentHash: "hash-rev-1",
            status: "approved",
            approvedAt: new Date(),
            createdBy: "user:user_zhangsan",
            criteria: {
              create: {
                id: criterionId,
                ordinal: 1,
                statement: "Ledger balances match",
                required: true,
                verificationMethod: "human_review",
              },
            },
          },
        });
        await prisma.outcome.update({ where: { id: outcomeId }, data: { currentRevisionId: revisionId } });
        await prisma.outcomeWorkItem.create({
          data: {
            id: workItemId,
            outcomeId,
            contractRevisionId: revisionId,
            botId: botC.botId,
            ordinal: 1,
            title: "Reconcile accounts",
            instructions: "Reconcile",
            executorType: "agent",
            status: "completed",
            completedAt: new Date(),
          },
        });
        await prisma.outcomeEvidence.create({
          data: {
            outcomeId,
            contractRevisionId: revisionId,
            criterionId,
            sourceType: "note",
            sourceRef: "ledger-q4",
            contentSummary: "Balanced to 0.00",
            credibility: "human_confirmed",
            capturedBy: "user:user_zhangsan",
          },
        });

        // Transfer Bot C on source side -> historical Outcome, Evidence, and Reviews are NOT cascade-deleted!
        await revocation.freezeBot(botC.botId, "offboarding");
        const handoverCId = crypto.randomUUID();
        createdHandoverIds.push(handoverCId);
        const exportedC = await exporter.exportForHandover({
          handoverId: handoverCId,
          enterpriseId: "ent_acme_01",
          botId: botC.botId,
          triggerType: "scheduled_offboarding",
          sourceOwnerUserId: "user_lisi",
          targetOwnerUserId: "user_wangwu",
          expectedSourceEpoch: 1,
          targetEpoch: 2,
          idempotencyKey: `idem-${handoverCId}`,
        });
        await revocation.finalizeSourceTransfer(botC.botId, handoverCId, 2);

        const preservedOutcome = await prisma.outcome.findUniqueOrThrow({
          where: { id: outcomeId },
          include: { evidence: true },
        });
        expect(preservedOutcome.id).toBe(outcomeId);
        expect(preservedOutcome.evidence).toHaveLength(1);

        // Even if Wang Wu becomes owner of Bot C, Wang Wu CANNOT accept Zhang San's Outcome!
        const outcomeService = new OutcomeService(prisma);
        const reviewService = new OutcomeReviewService(
          prisma,
          { assets: { metadata: async () => ({}) } } as never,
          async () => ({ text: "{}" }) as never
        );
        await expect(
          run(
            reviewService.decide(
              outcomeId,
              { expectedRevision: 1, decision: "approve", clientRequestId: crypto.randomUUID() },
              "user:user_wangwu"
            )
          )
        ).rejects.toMatchObject({ status: 403, code: "outcome_acceptance_forbidden" });

        // Route-level outcomeOwner / requireOutcomeOwner also rejects Wang Wu.
        const wangwuCtx = makeContext({ prisma }, "POST", `/api/outcomes/${outcomeId}/acceptance`, {
          authMode: "disabled",
          authenticatedUserId: "user_wangwu",
        });
        const ownerRes = await outcomeOwner(wangwuCtx);
        expect(ownerRes.ownerId).toBe("user_wangwu");
        await expect(requireOutcomeOwner(wangwuCtx, outcomeId, ownerRes.ownerId)).rejects.toMatchObject({
          status: 403,
          code: "outcome_acceptance_forbidden",
        });

        // Hub 005 independently reassigns Outcome to Zhao Liu -> Zhao Liu CAN accept and audit event captures actorUserId!
        await Effect.runPromise(
          outcomeService.reassignTaskOwner(
            outcomeId,
            { newOwnerUserId: "user_zhaoliu", handoverAuditRef: "hub005:manifest:1" },
            "user:user_zhangsan"
          )
        );
        const acceptedOutcome = await Effect.runPromise(
          reviewService.decide(
            outcomeId,
            { expectedRevision: 1, decision: "approve", clientRequestId: crypto.randomUUID() },
            "user:user_zhaoliu"
          )
        );
        expect(acceptedOutcome.status).toBe("accepted");
        const acceptEvent = await prisma.event.findFirst({
          where: { topic: "outcome.accepted", entityId: outcomeId },
          orderBy: { sequence: "desc" },
        });
        expect((acceptEvent?.payload as Record<string, unknown>)?.actorUserId).toBe("user_zhaoliu");

        // Timeout reconciliation & late-receipt rejection after cancellation/reassignment (S4.6):
        const botDId = crypto.randomUUID();
        createdBotIds.push(botDId);
        const handoverD1 = crypto.randomUUID();
        const handoverD2 = crypto.randomUUID();
        createdHandoverIds.push(handoverD1, handoverD2);
        // Build a valid bundle for botDId using exportedC's bundle structure via a clean source botD.
        const botD = await createTestBot(prisma, {
          id: botDId,
          name: "Timeout Bot D",
          spaceType: "enterprise",
          ownerUserId: "user_lisi",
        });
        await revocation.freezeBot(botD.botId, "offboarding");
        const exportedD = await exporter.exportForHandover({
          handoverId: handoverD1,
          enterpriseId: "ent_acme_01",
          botId: botD.botId,
          triggerType: "scheduled_offboarding",
          sourceOwnerUserId: "user_lisi",
          targetOwnerUserId: "user_wangwu",
          expectedSourceEpoch: 1,
          targetEpoch: 2,
          idempotencyKey: `idem-${handoverD1}`,
        });
        // Switch to target DB simulation.
        await prisma.botHandoverRecord.deleteMany({ where: { handoverId: handoverD1 } });
        await prisma.channel.deleteMany({ where: { directKey: `bot:${botD.botId}` } });
        await prisma.bot.delete({ where: { id: botD.botId } });

        setEnterpriseEnv("user_wangwu");
        const importer = new BotHandoverImporter(prisma, tempRoot, async () => Response.json({ ok: true }));
        await importer.stageImport({
          bundle: exportedD.bundle,
          sourceOwnerUserId: "user_lisi",
          targetOwnerUserId: "user_wangwu",
        });

        // 1. Timeout when Hub unreachable -> MUST retain staged data (never blindly delete!).
        const pendingResult = await importer.reconcileHandoverTimeout(handoverD1, {
          getHandoverAuthority: async () => {
            throw new Error("network timeout");
          },
        });
        expect(pendingResult.outcome).toBe("pending_retained");
        expect(await prisma.bot.findUnique({ where: { id: botD.botId } })).not.toBeNull();

        // 2. Hub confirms cancelled (e.g., reassigned to another user) -> cleans up staged Bot D and marks handoverD1 cancelled.
        const cancelledResult = await importer.reconcileHandoverTimeout(handoverD1, {
          getHandoverAuthority: async () => ({
            handoverId: handoverD1,
            enterpriseId: "ent_acme_01",
            botId: botD.botId,
            status: "cancelled",
            authoritativeOwnerUserId: "user_lisi",
            authoritativeEpoch: 1,
            authoritativeLifecycleStatus: "frozen",
            committedAt: null,
            cancelledAt: new Date().toISOString(),
            reasonCode: "reassigned",
          }),
        });
        expect(cancelledResult.outcome).toBe("cleaned_up");
        expect(await prisma.bot.findUnique({ where: { id: botD.botId } })).toBeNull();

        // Late committed receipt for cancelled handoverD1 is REJECTED!
        await expect(
          importer.activateHandover(handoverD1, {
            handoverId: handoverD1,
            enterpriseId: "ent_acme_01",
            botId: botD.botId,
            status: "committed",
            authoritativeOwnerUserId: "user_wangwu",
            authoritativeEpoch: 2,
            authoritativeLifecycleStatus: "active",
            committedAt: new Date().toISOString(),
            cancelledAt: null,
          })
        ).rejects.toMatchObject({ status: 409, code: "handover_cancelled" });

        // OwnershipReconciler anti-resurrection on restored backup (S4.6):
        setEnterpriseEnv("user_lisi");
        const restoredBackupBot = await createTestBot(prisma, {
          name: "Restored Backup Bot",
          spaceType: "enterprise",
          ownerUserId: "user_lisi",
          ownershipEpoch: 1,
        });
        createdBotIds.push(restoredBackupBot.botId);

        // Offline startup -> Fail-Closed freezes enterprise bot with authority_unverified.
        const offlineReconciler = new OwnershipReconciler(prisma, revocation, {
          reconcileOwnership: async () => {
            throw new Error("Hub offline");
          },
        });
        const offlineResult = await offlineReconciler.reconcile();
        expect(offlineResult.verified).toBe(false);
        expect(offlineResult.errorCode).toBe("authority_unverified");
        const pausedBot = await prisma.bot.findUniqueOrThrow({ where: { id: restoredBackupBot.botId } });
        expect(pausedBot.enterpriseLifecycleStatus).toBe("frozen");
        expect(pausedBot.frozenReason).toBe("authority_unverified");

        // Reconnect to Hub -> Hub reports Bot already transferred to Wang Wu at epoch=2!
        // Simulate computer offline on first cleanup pass -> RetiredAgent stays cleanupPending=true,
        // then computer recovers and cleanupRetiredAgent completes.
        let computerOnline = false;
        const flakyRevocation = new BotRevocationService(
          prisma,
          async () => {
            if (!computerOnline) throw new Error("computer offline");
            return Response.json({ ok: true });
          },
          agentData
        );
        const hubResponse: BotOwnershipReconcileResponse = {
          authoritative: [
            {
              botId: restoredBackupBot.botId,
              ownerUserId: "user_wangwu",
              ownershipEpoch: 2,
              lifecycleStatus: "active",
              revocationRequired: true,
              reasonCode: "transferred",
            },
          ],
          serverTime: new Date().toISOString(),
        };
        const onlineReconciler = new OwnershipReconciler(prisma, flakyRevocation, {
          reconcileOwnership: async () => hubResponse,
        });
        const reconciled = await onlineReconciler.reconcile();
        expect(reconciled.verified).toBe(true);
        expect(reconciled.transferredBotIds).toContain(restoredBackupBot.botId);
        const retiredBot = await prisma.bot.findUniqueOrThrow({ where: { id: restoredBackupBot.botId } });
        expect(retiredBot.enterpriseLifecycleStatus).toBe("transferred");
        const pendingTombstone = await prisma.retiredAgent.findUniqueOrThrow({
          where: { id: restoredBackupBot.botId },
        });
        expect(pendingTombstone.reason).toBe("transferred");
        expect(pendingTombstone.transferredEpoch).toBe(2);
        expect(pendingTombstone.cleanupPending).toBe(true);

        // Computer comes back online -> Worker retry via cleanupRetiredAgent completes cleanly.
        computerOnline = true;
        const retryWarnings = await cleanupRetiredAgent(
          prisma,
          async () => Response.json({ ok: true }),
          agentData,
          restoredBackupBot.botId
        );
        expect(retryWarnings).toEqual([]);
        const doneTombstone = await prisma.retiredAgent.findUniqueOrThrow({
          where: { id: restoredBackupBot.botId },
        });
        expect(doneTombstone.cleanupPending).toBe(false);

        // Internal handover HTTP route smoke check (auth + freeze).
        const unauthorizedResp = await internalHandoverRoutes(
          new Request("http://localhost/api/internal/handover/freeze", {
            method: "POST",
            body: JSON.stringify({ botId: botB.botId }),
          }),
          "/api/internal/handover/freeze",
          {
            prisma,
            revocation,
            exporter,
            importer,
            authorizedInternal: () => false,
          }
        );
        expect(unauthorizedResp?.status).toBe(401);
        const okReconcileResp = await internalHandoverRoutes(
          new Request("http://localhost/api/internal/handover/reconcile-ownership", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ authoritative: [], serverTime: new Date().toISOString() }),
          }),
          "/api/internal/handover/reconcile-ownership",
          {
            prisma,
            revocation,
            exporter,
            importer,
            authorizedInternal: () => true,
          }
        );
        expect(okReconcileResp?.status).toBe(200);
      } finally {
        await prisma.outcome.deleteMany({ where: { id: { in: createdOutcomeIds } } }).catch(() => undefined);
        await prisma.botHandoverRecord.deleteMany({ where: { handoverId: { in: createdHandoverIds } } }).catch(() => undefined);
        await prisma.retiredAgent.deleteMany({ where: { id: { in: createdBotIds } } }).catch(() => undefined);
        await prisma.channel.deleteMany({ where: { directKey: { in: createdBotIds.map((id) => `bot:${id}`) } } }).catch(() => undefined);
        await prisma.memoryFact.deleteMany({ where: { namespace: { in: createdBotIds.map((id) => `agent:${id}`) } } }).catch(() => undefined);
        await prisma.bot.deleteMany({ where: { id: { in: createdBotIds } } }).catch(() => undefined);
        await prisma.$disconnect();
        await rm(tempRoot, { recursive: true, force: true });
      }
    }
  );

  test.skipIf(!databaseUrl)(
    "FIX-MAIN-FINAL regressions (P1-3, P1-4a, P1-4b, P2-3, P3-2): isolated skill slug on handover, stale stage overwrite, transferred bot re-import at higher epoch, forged enterprise header rejection, and immediate VNC revocation",
    async () => {
      setEnterpriseEnv("user_wangwu", "ent_acme_final");
      const prisma = createPrismaClient(databaseUrl!);
      const tempRoot = await mkdtemp(join(tmpdir(), "handover-final-reg-"));
      const createdBotIds: string[] = [];
      const createdHandoverIds: string[] = [];
      const createdOutcomeIds: string[] = [];
      const createdSkillIds: string[] = [];

      try {
        const importer = new BotHandoverImporter(prisma, tempRoot);
        const revokedVncBotIds: string[] = [];
        const revocation = new BotRevocationService(
          prisma,
          async () => Response.json({ ok: true }),
          undefined,
          (botId) => revokedVncBotIds.push(botId)
        );

        // P2-3: Forged x-outcomego-enterprise-id header must be rejected with 403 bot_ownership_forbidden.
        const forgedCtx = makeContext({}, "GET", "/api/bots", {
          authenticatedUserId: "user_wangwu",
          headers: { "x-outcomego-enterprise-id": "ent_other_spoofed" },
        });
        expect(() => ownershipActorFromRouteContext(forgedCtx)).toThrow(
          expect.objectContaining({ status: 403, code: "bot_ownership_forbidden" })
        );
        const validCtx = makeContext({}, "GET", "/api/bots", {
          authenticatedUserId: "user_wangwu",
          headers: { "x-outcomego-enterprise-id": "ent_acme_final" },
        });
        expect(ownershipActorFromRouteContext(validCtx).enterpriseId).toBe("ent_acme_final");

        // P1-3: Target employee already owns another Bot with SavedSkill slug "monthly-close-shared".
        const targetExistingBot = await prisma.bot.create({
          data: {
            id: crypto.randomUUID(),
            name: "WangWu Existing Bot",
            defaultDirectory: tempRoot,
            status: "active",
            spaceType: "enterprise",
            enterpriseId: "ent_acme_final",
            ownerUserId: "user_wangwu",
            ownershipEpoch: 1,
            enterpriseLifecycleStatus: "active",
            conversation: { create: {} },
          },
        });
        createdBotIds.push(targetExistingBot.id);
        const existingSkillSlug = `monthly-close-${crypto.randomUUID().slice(0, 8)}`;
        const targetExistingSkill = await prisma.savedSkill.create({
          data: {
            botId: targetExistingBot.id,
            slug: existingSkillSlug,
            name: "WangWu Original Skill",
            description: "Must never be overwritten by incoming handover",
            body: "ORIGINAL_BODY_INTACT",
            frontmatter: {},
          },
        });
        createdSkillIds.push(targetExistingSkill.id);

        const handoverBotId = crypto.randomUUID();
        createdBotIds.push(handoverBotId);
        const makeBundle = (handoverId: string, targetEpoch: number, instruction: string) => {
          const body = {
            schemaVersion: 1 as const,
            handoverId,
            enterpriseId: "ent_acme_final",
            botId: handoverBotId,
            sourceOwnerUserId: "user_lisi",
            targetOwnerUserId: "user_wangwu",
            sourceEpoch: targetEpoch - 1,
            targetEpoch,
            exportedAt: new Date().toISOString(),
            profile: {
              name: "Finance Handover Bot",
              title: "Finance Assistant",
              description: "Handles monthly close",
              voice: "",
              icon: "●",
              color: "#4f7cff",
              namedBy: "user",
              notificationsEnabled: true,
              imageGenerationEnabled: false,
              runtimeEngine: "pi",
            },
            businessInstructions: instruction,
            savedSkills: [
              {
                slug: existingSkillSlug,
                name: "Incoming Handover Skill",
                description: "From predecessor bot",
                body: "INCOMING_HANDOVER_BODY",
                frontmatter: {},
              },
            ],
            businessMemories: [
              {
                logicalId: `mem-${targetEpoch}`,
                tier: "profile" as const,
                fact: `Approved ledger policy epoch ${targetEpoch}`,
                importance: 1,
                origin: "handover",
              },
            ],
            pausedRoutines: [],
            uncertainSideEffects: [],
          };
          return {
            ...body,
            bundleSha256: computeHandoverBundleSha256(body),
          };
        };

        // Stage first handover (handover-1) at epoch 2.
        const handoverId1 = crypto.randomUUID();
        createdHandoverIds.push(handoverId1);
        const staged1 = await importer.stageImport({
          bundle: makeBundle(handoverId1, 2, "Epoch 2 first attempt"),
          sourceOwnerUserId: "user_lisi",
          targetOwnerUserId: "user_wangwu",
        });
        expect(staged1.status).toBe("staged");

        // Verify P1-3: Target existing bot's skill was NOT overwritten or stolen!
        const preservedSkill = await prisma.savedSkill.findUniqueOrThrow({
          where: { id: targetExistingSkill.id },
        });
        expect(preservedSkill.botId).toBe(targetExistingBot.id);
        expect(preservedSkill.body).toBe("ORIGINAL_BODY_INTACT");

        const importedBotSkills1 = await prisma.savedSkill.findMany({
          where: { botId: handoverBotId },
        });
        expect(importedBotSkills1).toHaveLength(1);
        expect(importedBotSkills1[0]!.slug).not.toBe(existingSkillSlug);
        expect(importedBotSkills1[0]!.slug).toContain(handoverBotId.slice(0, 8));
        expect(importedBotSkills1[0]!.body).toBe("INCOMING_HANDOVER_BODY");

        // P1-4a: Overwrite stale unactivated handover_pending staging with a new handoverId
        // without hitting directKey P2002 collision or leaving stale memories/skills behind.
        const handoverId2 = crypto.randomUUID();
        createdHandoverIds.push(handoverId2);
        const staged2 = await importer.stageImport({
          bundle: makeBundle(handoverId2, 2, "Epoch 2 second attempt"),
          sourceOwnerUserId: "user_lisi",
          targetOwnerUserId: "user_wangwu",
        });
        expect(staged2.status).toBe("staged");
        const activated2 = await importer.activateHandover(handoverId2, {
          handoverId: handoverId2,
          botId: handoverBotId,
          enterpriseId: "ent_acme_final",
          status: "committed",
          authoritativeOwnerUserId: "user_wangwu",
          authoritativeEpoch: 2,
          authoritativeLifecycleStatus: "active",
          committedAt: new Date().toISOString(),
          cancelledAt: null,
        });
        expect(activated2.lifecycleStatus).toBe("active");

        // Create a historical Outcome bound to this Bot before transferring it away.
        const historicalOutcome = await prisma.outcome.create({
          data: {
            id: crypto.randomUUID(),
            ownerId: "user_wangwu",
            ownerUserId: "user_wangwu",
            enterpriseId: "ent_acme_final",
            kind: "standard",
            botId: handoverBotId,
            title: "Q3 Audit Trail Outcome",
            status: "accepted",
          },
        });
        createdOutcomeIds.push(historicalOutcome.id);

        // P3-2: Freeze and transfer Bot -> revokeBotVnc must be called immediately on both!
        revokedVncBotIds.length = 0;
        await revocation.freezeBot(handoverBotId, "transfer_out_epoch_3", {
          actorUserId: "admin_1",
          enterpriseId: "ent_acme_final",
        });
        expect(revokedVncBotIds).toContain(handoverBotId);

        revokedVncBotIds.length = 0;
        const handoverOutId = crypto.randomUUID();
        createdHandoverIds.push(handoverOutId);
        await revocation.finalizeSourceTransfer(handoverBotId, handoverOutId, 3, {
          actorUserId: "admin_1",
        });
        expect(revokedVncBotIds).toContain(handoverBotId);

        const transferredRow = await prisma.bot.findUniqueOrThrow({ where: { id: handoverBotId } });
        expect(transferredRow.enterpriseLifecycleStatus).toBe("transferred");
        const tombstoneBeforeReturn = await prisma.retiredAgent.findUnique({
          where: { id: handoverBotId },
        });
        expect(tombstoneBeforeReturn).not.toBeNull();

        // P1-4b: Previously transferred Bot returns to this instance at a higher epoch (epoch 4).
        // Must succeed without P2002, remove RetiredAgent tombstone, create fresh bot_dm, and preserve historical Outcome!
        const handoverReturnId = crypto.randomUUID();
        createdHandoverIds.push(handoverReturnId);
        const stagedReturn = await importer.stageImport({
          bundle: makeBundle(handoverReturnId, 4, "Epoch 4 returned to original instance"),
          sourceOwnerUserId: "user_zhaoliu",
          targetOwnerUserId: "user_wangwu",
        });
        expect(stagedReturn.status).toBe("staged");

        const activatedReturn = await importer.activateHandover(handoverReturnId, {
          handoverId: handoverReturnId,
          botId: handoverBotId,
          enterpriseId: "ent_acme_final",
          status: "committed",
          authoritativeOwnerUserId: "user_wangwu",
          authoritativeEpoch: 4,
          authoritativeLifecycleStatus: "active",
          committedAt: new Date().toISOString(),
          cancelledAt: null,
        });
        expect(activatedReturn.lifecycleStatus).toBe("active");
        expect(activatedReturn.ownershipEpoch).toBe(4);

        const tombstoneAfterReturn = await prisma.retiredAgent.findUnique({
          where: { id: handoverBotId },
        });
        expect(tombstoneAfterReturn).toBeNull();

        const preservedOutcome = await prisma.outcome.findUniqueOrThrow({
          where: { id: historicalOutcome.id },
        });
        expect(preservedOutcome.botId).toBe(handoverBotId);

        const activeDmChannel = await prisma.channel.findUnique({
          where: { directKey: `bot:${handoverBotId}` },
        });
        expect(activeDmChannel).not.toBeNull();
        expect(activeDmChannel?.archivedAt).toBeNull();

        // Target existing bot's original skill is STILL completely intact after all handovers!
        const finalPreservedSkill = await prisma.savedSkill.findUniqueOrThrow({
          where: { id: targetExistingSkill.id },
        });
        expect(finalPreservedSkill.botId).toBe(targetExistingBot.id);
        expect(finalPreservedSkill.body).toBe("ORIGINAL_BODY_INTACT");
      } finally {
        await prisma.outcome.deleteMany({ where: { id: { in: createdOutcomeIds } } }).catch(() => undefined);
        await prisma.savedSkill.deleteMany({ where: { botId: { in: createdBotIds } } }).catch(() => undefined);
        await prisma.botHandoverRecord.deleteMany({ where: { handoverId: { in: createdHandoverIds } } }).catch(() => undefined);
        await prisma.retiredAgent.deleteMany({ where: { id: { in: createdBotIds } } }).catch(() => undefined);
        await prisma.channel.deleteMany({ where: { directKey: { startsWith: "bot:" } } }).catch(() => undefined);
        await prisma.memoryFact.deleteMany({ where: { namespace: { in: createdBotIds.map((id) => `agent:${id}`) } } }).catch(() => undefined);
        await prisma.bot.deleteMany({ where: { id: { in: createdBotIds } } }).catch(() => undefined);
        await prisma.$disconnect();
        await rm(tempRoot, { recursive: true, force: true });
      }
    }
  );
});
