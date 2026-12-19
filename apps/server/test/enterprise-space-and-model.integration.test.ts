import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR,
  MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES,
  MANDATORY_ENTERPRISE_INSTANCE_CAPABILITIES,
  PERSONAL_ENTERPRISE_TOKEN_USAGE_ALLOWED_KEYS,
  type BotRecipe,
} from "@outcomego/contracts";
import { createPrismaClient } from "@outcomego/db";
import { AgentDataStore, updateFeatureSettings } from "@outcomego/messaging";
import { Effect } from "effect";
import { assertEnterpriseClientCapabilities } from "../src/api-auth";
import { errorResponse } from "../src/http";
import { buildAuthConfigResponse, buildSpaceContextView } from "../src/space-mode";
import { systemVersion } from "../src/system-version";
import type { RouteContext } from "../src/routes/context";
import { clientRoutes } from "../src/routes/client";
import { conversationRoutes } from "../src/routes/conversation";
import { pluginMutationRoutes } from "../src/routes/plugin-mutation";
import { routineRoutes } from "../src/routes/routine";
import { settingsRoutes } from "../src/routes/settings";
import { transcriptionRoutes } from "../src/routes/transcription";
import { voiceRoutes } from "../src/routes/voice";
import { internalWorkspaceModelRoutes, workspaceModelRoutes } from "../src/routes/workspace-model";
import { BotService } from "../src/services/bot-service";
import { ImageGenerationSettingsService } from "../src/services/image-generation-settings";
import {
  assertEnterprisePluginSourceAllowed,
  HubModelClient,
  UsageMeterService,
  WorkspaceModelGovernanceService,
  createHubModelClientIfEnterprise,
} from "../src/services/model-governance";
import { outcomeInference } from "../src/services/outcome-inference";
import { outcomeThreadTurnView } from "../src/services/outcome-thread-service";
import { SettingsService } from "../src/services/settings-service";
import { SharedTemplateService } from "../src/services/shared-template-service";
import { toBotView } from "../src/services/view-mappers";
import { VoiceService } from "../src/services/voice-service";
import { TranscriptionService } from "../src/transcription/service";
import { TranscriptionStore } from "../src/transcription/store";

const databaseUrl = process.env.OUTCOMEGO_TEST_DATABASE_URL;
const VOICE_SECRET = "0123456789abcdef0123456789abcdef";

const ENV_KEYS = [
  "OUTCOMEGO_SERVER_KIND",
  "OUTCOMEGO_WORKSPACE_MODE",
  "OUTCOMEGO_ENTERPRISE_ID",
  "OUTCOMEGO_ENTERPRISE_NAME",
  "OUTCOMEGO_HUB_URL",
  "OUTCOMEGO_INSTANCE_ID",
  "OUTCOMEGO_HUB_INSTANCE_TOKEN",
  "OUTCOMEGO_ENTERPRISE_OWNER_USER_ID",
  "OUTCOMEGO_PUBLIC_URL",
  "OUTCOMEGO_ENTERPRISE_VOICE_AUTHORIZED",
  "OUTCOMEGO_ENTERPRISE_ALLOWED_PLUGINS",
  "OUTCOMEGO_ENTERPRISE_ALLOW_CUSTOM_MCP",
  "OUTCOMEGO_ENTERPRISE_ALLOWED_PLUGIN_SOURCES",
] as const;

const savedEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) savedEnv[key] = process.env[key];

const restoreEnv = () => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
};

const setEnterpriseEnv = (overrides: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {}) => {
  restoreEnv();
  process.env.OUTCOMEGO_SERVER_KIND = "enterprise_employee_instance";
  process.env.OUTCOMEGO_ENTERPRISE_ID = "ent_acme_01";
  process.env.OUTCOMEGO_ENTERPRISE_NAME = "Acme Corp";
  process.env.OUTCOMEGO_HUB_URL = "https://hub.acme.example";
  process.env.OUTCOMEGO_INSTANCE_ID = "inst_emp_01";
  process.env.OUTCOMEGO_HUB_INSTANCE_TOKEN = "hub-instance-secret-token";
  process.env.OUTCOMEGO_ENTERPRISE_OWNER_USER_ID = "user_alice";
  process.env.OUTCOMEGO_PUBLIC_URL = "https://emp-01.acme.example";
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
};

const setPersonalEnv = () => {
  restoreEnv();
  delete process.env.OUTCOMEGO_SERVER_KIND;
  delete process.env.OUTCOMEGO_WORKSPACE_MODE;
  delete process.env.OUTCOMEGO_HUB_URL;
  delete process.env.OUTCOMEGO_ENTERPRISE_ID;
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
    authenticatedUserName?: string | null;
    rawBody?: BodyInit;
    omitCapabilitiesHeader?: boolean;
  } = {}
): RouteContext => {
  const url = new URL(`http://localhost${path}`);
  const headers = new Headers(options.headers);
  if (
    process.env.OUTCOMEGO_SERVER_KIND === "enterprise_employee_instance" &&
    !options.omitCapabilitiesHeader &&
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
    ...(options.rawBody !== undefined
      ? { body: options.rawBody }
      : options.body !== undefined
        ? { body: JSON.stringify(options.body) }
        : {}),
  });
  return {
    app: app as RouteContext["app"],
    request,
    url,
    path: url.pathname,
    authMode: "disabled",
    authenticatedSessionId: null,
    authenticatedUserId: options.authenticatedUserId ?? null,
    authenticatedUserName: options.authenticatedUserName ?? null,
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

const makeSilentWav = (durationSeconds = 1): Uint8Array => {
  const sampleRate = 16_000;
  const numSamples = sampleRate * durationSeconds;
  const dataBytes = numSamples * 2;
  const buffer = new Uint8Array(44 + dataBytes);
  const view = new DataView(buffer.buffer);
  const writeStr = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i += 1) buffer[offset + i] = value.charCodeAt(i);
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);
  return buffer;
};

describe("017.1 space mode declarations & personal space compatibility", () => {
  test("personal mode defaults preserve zero-Hub compatibility and 002.2 voice routing", async () => {
    setPersonalEnv();

    const authConfig = buildAuthConfigResponse("required");
    expect(authConfig).toEqual({
      mode: "required",
      serverKind: "personal",
      space: { spaceKind: "personal" },
    });

    const version = systemVersion({ OUTCOMEGO_VERSION: "1.5.0" });
    expect(version.serverKind).toBe("personal");
    expect(version.instanceCapabilities).toEqual([]);

    expect(createHubModelClientIfEnterprise()).toBeNull();

    const bootstrapRes = await invokeRoute(
      clientRoutes,
      makeContext(
        {
          clientBootstrap: () =>
            Effect.succeed({
              cursor: "10",
              workspace: { root: "/workspace", sharedDirectory: "/workspace/shared", botsDirectory: "/workspace/bots" },
              bots: [],
              channels: [],
              latestMessages: [],
              activeRuns: [],
              channelRounds: [],
              subagents: [],
              runtime: {
                server: "ready",
                database: "ready",
                queue: "ready",
                computer: "ready",
                inference: "ready",
                transcription: "missing",
              },
              capabilities: {} as never,
              spaceContext: buildSpaceContextView(),
            }),
        },
        "GET",
        "/api/client-bootstrap"
      )
    );
    expect(bootstrapRes.status).toBe(200);
    expect(bootstrapRes.body.spaceContext).toMatchObject({
      spaceKind: "personal",
      policyState: "active",
      grantedCapabilities: [],
    });

    // Verify 002.2 personal voice localOnly settings work unmodified in personal space.
    let savedVoice: Record<string, unknown> | null = null;
    const voicePrisma = {
      voiceSettings: {
        findUnique: async () => savedVoice,
        upsert: async ({ create }: { create: Record<string, unknown> }) => {
          savedVoice = { ...create };
          return savedVoice;
        },
      },
    } as never;
    const voiceService = new VoiceService(voicePrisma, {} as never, {} as never, {
      settingsOptions: { secret: () => VOICE_SECRET },
      localClientOptions: { baseUrl: () => "http://voice-local:8795" },
    });
    const saved = await voiceService.saveSettings({
      enabled: true,
      defaultProvider: "volcengine",
      routing: {
        localOnly: true,
        retention: "balanced",
        stt: { kind: "managed", model: "sensevoice-small-int8" },
        tts: { kind: "managed", model: "kokoro-multi-lang-v1_1", voice: "zf_001" },
      },
    });
    expect(saved.workspaceScope).toBe("personal");
    expect(saved.capabilities?.managedModels).toBe(true);
    expect(saved.routing?.localOnly).toBe(true);
    expect(saved.defaultProvider).toBe("volcengine");
  });

  test("enterprise mode declares serverKind, mandatory capabilities, and bootstrap spaceContext", async () => {
    setEnterpriseEnv();

    const authConfig = buildAuthConfigResponse("required");
    expect(authConfig).toEqual({
      mode: "required",
      serverKind: "enterprise_employee_instance",
      space: {
        spaceKind: "enterprise",
        enterpriseId: "ent_acme_01",
        enterpriseName: "Acme Corp",
      },
      compatibility: {
        mandatoryClientCapabilities: [...MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES],
        mandatoryInstanceCapabilities: [...MANDATORY_ENTERPRISE_INSTANCE_CAPABILITIES],
        policyState: "active",
      },
    });

    const version = systemVersion();
    expect(version.serverKind).toBe("enterprise_employee_instance");
    expect(version.instanceCapabilities).toEqual([...MANDATORY_ENTERPRISE_INSTANCE_CAPABILITIES]);

    const bootstrapRes = await invokeRoute(
      clientRoutes,
      makeContext(
        {
          clientBootstrap: () =>
            Effect.succeed({
              cursor: "42",
              workspace: { root: "/workspace", sharedDirectory: "/workspace/shared", botsDirectory: "/workspace/bots" },
              bots: [],
              channels: [],
              latestMessages: [],
              activeRuns: [],
              channelRounds: [],
              subagents: [],
              runtime: {
                server: "ready",
                database: "ready",
                queue: "ready",
                computer: "ready",
                inference: "ready",
                transcription: "configured",
              },
              capabilities: {} as never,
              spaceContext: buildSpaceContextView(),
            }),
        },
        "GET",
        "/api/client-bootstrap",
        { authenticatedUserName: "Alice" }
      )
    );
    expect(bootstrapRes.status).toBe(200);
    expect(bootstrapRes.body.spaceContext).toEqual({
      spaceKind: "enterprise",
      enterpriseId: "ent_acme_01",
      enterpriseName: "Acme Corp",
      serverDisplayUrl: "https://emp-01.acme.example",
      userDisplayName: "Alice",
      policyState: "active",
      grantedCapabilities: [...MANDATORY_ENTERPRISE_INSTANCE_CAPABILITIES],
    });
  });
});

describe("017.2 enterprise model lock across all 10 bypass surfaces, Hub metering & verification", () => {
  test.skipIf(!databaseUrl)(
    "blocks or sanitizes all 10 model/provider/feature/bot/routine/image/voice/transcription/plugin/template bypass surfaces in enterprise mode",
    async () => {
      setEnterpriseEnv();
      const prisma = createPrismaClient(databaseUrl!);
      const tempRoot = await mkdtemp(join(tmpdir(), "enterprise-gov-"));
      const agentData = new AgentDataStore(prisma, {
        root: join(tempRoot, "agent-data"),
        workspaceRoot: tempRoot,
      });

      const hubRequests: Array<{ url: string; method: string; body?: unknown }> = [];
      const mockHubFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        let parsedBody: unknown;
        if (typeof init?.body === "string") {
          try {
            parsedBody = JSON.parse(init.body);
          } catch {
            parsedBody = init.body;
          }
        }
        hubRequests.push({ url, method, body: parsedBody });

        if (url.endsWith("/api/v1/models/workspace-policy")) {
          return Response.json({
            enterpriseId: "ent_acme_01",
            capabilities: {
              chat: true,
              planning: true,
              background: true,
              image_gen: true,
              realtime_stt: true,
              realtime_tts: true,
              transcription: true,
            },
            acpAllowed: false,
            updatedAt: "2026-12-15T10:00:00.000Z",
          });
        }
        if (url.endsWith("/api/v1/models/authorize-invocation")) {
          const payload = (parsedBody ?? {}) as Record<string, unknown>;
          return Response.json({
            allowed: true,
            decision: "allow",
            reasonCode: "OK",
            invocationId: payload.invocationId ?? crypto.randomUUID(),
            executionLeaseId: `lease_${String(payload.capabilitySlot ?? "chat")}`,
            gatewayUrl: "https://hub.acme.example/api/v1/models/gateway",
          });
        }
        if (url.endsWith("/api/v1/models/gateway/v1/chat/completions")) {
          return Response.json({
            id: "chatcmpl-plan",
            choices: [{ index: 0, message: { role: "assistant", content: "hub-managed-plan-result" } }],
            usage: { prompt_tokens: 120, completion_tokens: 80 },
          });
        }
        if (url.endsWith("/api/v1/models/gateway/v1/audio/transcriptions")) {
          return Response.json({
            text: "enterprise transcribed note",
            duration: 4.5,
          });
        }
        if (url.endsWith("/api/v1/models/usage-reports")) {
          const payload = (parsedBody ?? {}) as { events?: unknown[] };
          return Response.json({ acceptedCount: payload.events?.length ?? 0, results: [] });
        }
        return Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 });
      }) as typeof fetch;

      const governance = new WorkspaceModelGovernanceService(prisma, { fetchImpl: mockHubFetch });
      const createdBotIds: string[] = [];
      const createdRequestIds: string[] = [];

      try {
        // 1. Settings & Inference + TaskSettings executorProfiles
        let computerCalled = 0;
        const settingsService = new SettingsService(agentData, async () => {
          computerCalled += 1;
          return {} as never;
        });
        const settingsApp = {
          serverSettings: settingsService.serverSettings,
          updateInferenceSettings: settingsService.updateInferenceSettings,
          testInference: settingsService.testInference,
          addInferenceProvider: settingsService.addInferenceProvider,
          removeInferenceProvider: settingsService.removeInferenceProvider,
          disconnectInferenceProvider: settingsService.disconnectInferenceProvider,
          startInferenceProviderAuth: settingsService.startInferenceProviderAuth,
          inferenceProviderAuthSession: settingsService.inferenceProviderAuthSession,
          respondToInferenceProviderAuth: settingsService.respondToInferenceProviderAuth,
          cancelInferenceProviderAuth: settingsService.cancelInferenceProviderAuth,
          taskSettings: settingsService.taskSettings,
          updateTaskSettings: settingsService.updateTaskSettings,
          imageGeneration: new ImageGenerationSettingsService(
            prisma,
            async () => {
              computerCalled += 1;
              return Response.json({});
            },
            governance
          ),
        };

        for (const [method, path, body] of [
          ["PATCH", "/api/server-settings/inference", { providerId: "openai", modelId: "gpt-4o", reasoning: "medium" }],
          ["POST", "/api/server-settings/inference/test", { providerId: "openai", modelId: "gpt-4o", reasoning: "medium" }],
          ["POST", "/api/inference-providers", { name: "My Key", api: "openai-completions", baseUrl: "https://api.example.com/v1" }],
          ["POST", "/api/inference-providers/openai/auth-sessions", { authType: "api_key" }],
          ["POST", "/api/inference-provider-auth-sessions/sess-1/respond", { promptId: "p1", value: "sk-secret" }],
          ["DELETE", "/api/inference-providers/openai", undefined],
          ["DELETE", "/api/inference-custom-providers/custom-1", undefined],
          [
            "PATCH",
            "/api/server-settings/tasks",
            {
              executorProfiles: [
                { name: "fast", description: "Fast", providerId: "openai", modelId: "gpt-4o", reasoning: "low" },
              ],
            },
          ],
        ] as const) {
          const res = await invokeRoute(settingsRoutes, makeContext(settingsApp, method, path, { body }));
          expect(res.status).toBe(403);
          expect(res.body.error.code).toBe(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR);
        }

        const serverSettingsRes = await invokeRoute(settingsRoutes, makeContext(settingsApp, "GET", "/api/server-settings"));
        expect(serverSettingsRes.status).toBe(200);
        expect(serverSettingsRes.body).toEqual({
          inference: { providerId: "hub-managed", modelId: "", reasoning: "medium" },
          providers: [],
          models: [],
          modelProviderId: "",
        });
        expect(computerCalled).toBe(0);

        // 2. FeatureSettings: reject model overrides, allow non-model switches, strip models on GET
        await updateFeatureSettings(prisma, {
          outcomesEnabled: false,
          plannerModel: { providerId: "openai", modelId: "o3" },
          reviewerModel: { providerId: "anthropic", modelId: "claude-sonnet" },
          utilityModel: { providerId: "openai", modelId: "gpt-4o-mini" },
          routineModel: { providerId: "openai", modelId: "gpt-4o-mini" },
        });
        const featureApp = {
          featureSettings: () => import("@outcomego/messaging").then((m) => m.readFeatureSettings(prisma)),
          updateFeatureSettings: async (input: Record<string, unknown>) =>
            updateFeatureSettings(prisma, input as never),
        };
        for (const field of ["plannerModel", "reviewerModel", "utilityModel", "routineModel"] as const) {
          const res = await invokeRoute(
            clientRoutes,
            makeContext(featureApp, "PATCH", "/api/feature-settings", {
              body: { [field]: { providerId: "openai", modelId: "gpt-4o" } },
            })
          );
          expect(res.status).toBe(403);
          expect(res.body.error.code).toBe(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR);
        }
        const allowFlagRes = await invokeRoute(
          clientRoutes,
          makeContext(featureApp, "PATCH", "/api/feature-settings", {
            body: { outcomesEnabled: true },
          })
        );
        expect(allowFlagRes.status).toBe(200);
        expect(allowFlagRes.body.outcomesEnabled).toBe(true);
        expect(allowFlagRes.body.plannerModel).toBeUndefined();
        expect(allowFlagRes.body.reviewerModel).toBeUndefined();
        expect(allowFlagRes.body.utilityModel).toBeUndefined();
        expect(allowFlagRes.body.routineModel).toBeUndefined();

        const getFeatureRes = await invokeRoute(clientRoutes, makeContext(featureApp, "GET", "/api/feature-settings"));
        expect(getFeatureRes.status).toBe(200);
        expect(getFeatureRes.body).not.toHaveProperty("plannerModel");
        expect(getFeatureRes.body).not.toHaveProperty("reviewerModel");
        expect(getFeatureRes.body).not.toHaveProperty("utilityModel");
        expect(getFeatureRes.body).not.toHaveProperty("routineModel");

        // 3. Bot: reject PATCH model, clear model override on create, strip model/effectiveModel/inferenceFallback in toBotView
        const botService = new BotService(
          prisma,
          { send: async () => crypto.randomUUID() } as never,
          tempRoot,
          async () => Response.json({ ok: true }),
          agentData
        );
        const botReqId = crypto.randomUUID();
        createdRequestIds.push(botReqId);
        const createdBot = await Effect.runPromise(
          botService.create({ clientRequestId: botReqId, name: "Enterprise Bot" })
        );
        createdBotIds.push(createdBot.id);
        expect(createdBot).not.toHaveProperty("model");
        expect(createdBot).not.toHaveProperty("effectiveModel");
        expect(createdBot).not.toHaveProperty("inferenceFallback");

        const dbBot = await prisma.bot.findUniqueOrThrow({ where: { id: createdBot.id } });
        expect(dbBot.spaceType).toBe("enterprise");
        expect(dbBot.enterpriseId).toBe("ent_acme_01");
        expect(dbBot.ownerUserId).toBe("user_alice");
        expect(dbBot.inferenceProvider).toBeNull();
        expect(dbBot.inferenceModel).toBeNull();

        // Even if a legacy DB row has inferenceModel populated, toBotView strips all model fields in enterprise mode.
        await prisma.bot.update({
          where: { id: createdBot.id },
          data: { inferenceProvider: "openai", inferenceModel: "gpt-4o" },
        });
        const hydratedBot = await prisma.bot.findUniqueOrThrow({
          where: { id: createdBot.id },
          include: { conversation: true, channelMemberships: { include: { channel: true } } },
        });
        const sanitizedView = toBotView(hydratedBot, {
          providerId: "openai",
          modelId: "gpt-4o",
          reasoning: "medium",
        });
        expect(sanitizedView).not.toHaveProperty("model");
        expect(sanitizedView).not.toHaveProperty("effectiveModel");
        expect(sanitizedView).not.toHaveProperty("inferenceFallback");

        const patchBotModelRes = await invokeRoute(
          conversationRoutes,
          makeContext({ updateBot: botService.update }, "PATCH", `/api/bots/${createdBot.id}`, {
            body: { model: { providerId: "openai", modelId: "gpt-4o" } },
          })
        );
        expect(patchBotModelRes.status).toBe(403);
        expect(patchBotModelRes.body.error.code).toBe(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR);

        // 4. Routine: reject model override on create/patch, strip model from views
        const routineStubApp = {
          createRoutine: () =>
            Effect.succeed({
              id: "r1",
              name: "Daily",
              model: { providerId: "openai", modelId: "gpt-4o" },
            } as never),
          updateRoutine: () =>
            Effect.succeed({
              id: "r1",
              name: "Daily",
              model: { providerId: "openai", modelId: "gpt-4o" },
            } as never),
        };
        const createRoutineModelRes = await invokeRoute(
          routineRoutes,
          makeContext(routineStubApp, "POST", `/api/bots/${createdBot.id}/routines`, {
            body: {
              name: "Daily",
              prompt: "Summarize",
              schedule: "every day at 9am",
              model: { providerId: "openai", modelId: "gpt-4o" },
            },
          })
        );
        expect(createRoutineModelRes.status).toBe(403);
        expect(createRoutineModelRes.body.error.code).toBe(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR);

        const patchRoutineModelRes = await invokeRoute(
          routineRoutes,
          makeContext(routineStubApp, "PATCH", "/api/routines/r1", {
            body: { model: { providerId: "anthropic", modelId: "claude-sonnet" } },
          })
        );
        expect(patchRoutineModelRes.status).toBe(403);
        expect(patchRoutineModelRes.body.error.code).toBe(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR);

        const cleanRoutineRes = await invokeRoute(
          routineRoutes,
          makeContext(routineStubApp, "POST", `/api/bots/${createdBot.id}/routines`, {
            body: { name: "Daily", prompt: "Summarize", schedule: "every day at 9am" },
          })
        );
        expect(cleanRoutineRes.status).toBe(201);
        expect(cleanRoutineRes.body).not.toHaveProperty("model");

        // 5. OutcomeInference & OutcomeThreadTurnView
        let personalInferenceRead = 0;
        const infer = outcomeInference(
          {
            loadInferenceSettings: async () => {
              personalInferenceRead += 1;
              return { providerId: "openai", modelId: "gpt-4o", reasoning: "medium" };
            },
          },
          async () => {
            throw new Error("computerJson must not be called in enterprise mode");
          },
          async () => {
            personalInferenceRead += 1;
            return { providerId: "openai", modelId: "gpt-4o-mini" };
          },
          governance
        );
        const inferred = await infer({
          kind: "planning",
          instructions: "Plan this goal",
          prompt: "Deliver Q4 report",
        });
        expect(inferred.text).toBe("hub-managed-plan-result");
        expect(personalInferenceRead).toBe(0);
        expect(
          hubRequests.some(
            (req) =>
              req.url.endsWith("/api/v1/models/authorize-invocation") &&
              (req.body as Record<string, unknown>)?.capabilitySlot === "planning"
          )
        ).toBe(true);

        const turnView = outcomeThreadTurnView({
          id: "turn-1",
          purpose: "plan",
          trigger: "user",
          status: "completed",
          reply: "Done",
          error: null,
          runId: null,
          model: { providerId: "openai", modelId: "o3", reasoning: "high" },
          createdAt: new Date(),
          updatedAt: new Date(),
        });
        expect(turnView).not.toHaveProperty("model");

        // 6. ImageGeneration: block PUT & POST /test; GET returns capability-only view
        const imgPut = await invokeRoute(
          settingsRoutes,
          makeContext(settingsApp, "PUT", "/api/server-settings/image-generation", {
            body: { model: { providerId: "openai", modelId: "gpt-image-1" }, editModel: null, maxCallsPerTurn: 2 },
          })
        );
        expect(imgPut.status).toBe(403);
        expect(imgPut.body.error.code).toBe(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR);

        const imgTest = await invokeRoute(
          settingsRoutes,
          makeContext(settingsApp, "POST", "/api/server-settings/image-generation/test", {
            body: { providerId: "openai", modelId: "gpt-image-1", mode: "generate" },
          })
        );
        expect(imgTest.status).toBe(403);
        expect(imgTest.body.error.code).toBe(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR);

        const imgGet = await invokeRoute(
          settingsRoutes,
          makeContext(settingsApp, "GET", "/api/server-settings/image-generation")
        );
        expect(imgGet.status).toBe(200);
        expect(imgGet.body).toMatchObject({
          model: null,
          editModel: null,
          effectiveEditModel: null,
          providers: [],
          enterpriseManaged: true,
          imageGenerateEnabled: true,
          imageEditEnabled: false,
        });

        // 7. Voice: enterprise view strips defaultProvider, blocks writes, routes session create via Hub 003
        const dmChannel = hydratedBot.channelMemberships.find((m) => m.channel.kind === "bot_dm")!.channel;
        const voiceService = new VoiceService(prisma, {} as never, {} as never, {
          settingsOptions: {
            secret: () => VOICE_SECRET,
            workspaceMode: () => "enterprise",
            enterpriseVoiceAuthorized: () => true,
          },
          authorizeEnterpriseVoice: async ({ botId }) => {
            const [sttAuth, ttsAuth] = await Promise.all([
              governance.authorizeEnterpriseCapability({ capability: "realtime_stt", botId }),
              governance.authorizeEnterpriseCapability({ capability: "realtime_tts", botId }),
            ]);
            return {
              sttGatewayUrl: sttAuth.gatewayUrl,
              sttToken: sttAuth.invocationToken,
              ttsGatewayUrl: ttsAuth.gatewayUrl,
              ttsToken: ttsAuth.invocationToken,
            };
          },
        });
        const voiceGet = await invokeRoute(
          voiceRoutes,
          makeContext({ voice: voiceService }, "GET", "/api/server-settings/voice")
        );
        expect(voiceGet.status).toBe(200);
        expect(voiceGet.body.workspaceScope).toBe("enterprise");
        expect(voiceGet.body).not.toHaveProperty("defaultProvider");
        expect(voiceGet.body.routing).toBeNull();
        expect(voiceGet.body.sttModel).toBe("");
        expect(voiceGet.body.ttsModel).toBe("");

        const voicePut = await invokeRoute(
          voiceRoutes,
          makeContext({ voice: voiceService }, "PUT", "/api/server-settings/voice", {
            body: { enabled: true, defaultProvider: "volcengine" },
          })
        );
        expect(voicePut.status).toBe(403);
        expect(voicePut.body.error.code).toBe(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR);

        const voiceSession = await voiceService.create(
          {
            botId: createdBot.id,
            channelId: dmChannel.id,
            clientPlatform: "macos",
            clientInstanceId: "client-ent-12345",
          },
          null,
          null
        );
        expect(voiceSession.provider as string).toBe("hub-managed");
        expect(voiceSession.routeSummary).toBeDefined();
        expect(voiceSession.routeSummary).not.toHaveProperty("sttKind");
        expect(voiceSession.routeSummary).not.toHaveProperty("sttModel");
        expect(voiceSession.routeSummary).not.toHaveProperty("ttsKind");
        expect(voiceSession.routeSummary).not.toHaveProperty("ttsModel");
        expect(
          hubRequests.some(
            (req) =>
              req.url.endsWith("/api/v1/models/authorize-invocation") &&
              (req.body as Record<string, unknown>)?.capabilitySlot === "realtime_stt"
          )
        ).toBe(true);
        expect(
          hubRequests.some(
            (req) =>
              req.url.endsWith("/api/v1/models/authorize-invocation") &&
              (req.body as Record<string, unknown>)?.capabilitySlot === "realtime_tts"
          )
        ).toBe(true);

        // 8. Transcription: block PUT/models/check, strip GET view, route POST /api/transcriptions to Hub + meter audioSeconds
        const transcriptionStore = new TranscriptionStore(join(tempRoot, "transcription.json"));
        const transcriptionService = new TranscriptionService(transcriptionStore, mockHubFetch, governance);
        const transcriptionApp = { transcription: transcriptionService };

        for (const [method, path, body] of [
          ["PUT", "/api/server-settings/transcription", { enabled: true, provider: "openai", baseUrl: "https://api.openai.com/v1", model: "whisper-1", language: "en" }],
          ["POST", "/api/server-settings/transcription/models", { provider: "openai", baseUrl: "https://api.openai.com/v1", model: "whisper-1", language: "en" }],
          ["POST", "/api/server-settings/transcription/check", undefined],
        ] as const) {
          const res = await invokeRoute(
            transcriptionRoutes,
            makeContext(transcriptionApp, method, path, { body })
          );
          expect(res.status).toBe(403);
          expect(res.body.error.code).toBe(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR);
        }

        const transGet = await invokeRoute(
          transcriptionRoutes,
          makeContext(transcriptionApp, "GET", "/api/server-settings/transcription")
        );
        expect(transGet.status).toBe(200);
        expect(transGet.body).toMatchObject({
          enabled: true,
          configured: true,
          baseUrl: "",
          model: "",
          hasApiKey: false,
          apiKeySuffix: null,
        });

        const transPost = await invokeRoute(
          transcriptionRoutes,
          makeContext(transcriptionApp, "POST", "/api/transcriptions", {
            headers: { "content-type": "audio/wav" },
            rawBody: makeSilentWav(2) as Uint8Array<ArrayBuffer>,
          })
        );
        expect(transPost.status).toBe(200);
        expect(transPost.body).toEqual({ text: "enterprise transcribed note" });

        const transUsageRow = await prisma.modelUsageRecord.findFirst({
          where: { spaceId: "ent_acme_01", capability: "transcription" },
          orderBy: { createdAt: "desc" },
        });
        expect(transUsageRow).not.toBeNull();
        expect(transUsageRow?.usageStatus).toBe("not_applicable");
        expect(transUsageRow?.inputTokens).toBeNull();
        expect(transUsageRow?.mediaUnits).toEqual({ audioSeconds: 4.5 });
        expect(transUsageRow?.reportedToHubAt).not.toBeNull();

        // 9. Plugins: block codex-host, dsh-web, t3-code, x-search, custom-mcp, unadmitted sources
        const pluginApp = {
          installPlugin: () => Effect.succeed({ ok: true } as never),
          addCustomMcp: () => Effect.succeed({ ok: true } as never),
          plugins: {
            pairDsh: () => Effect.succeed({ ok: true } as never),
            management: {
              addSource: () => Effect.succeed({ ok: true } as never),
              importUrl: () => Effect.succeed({ ok: true } as never),
            },
          } as never,
        };
        for (const blockedKey of ["codex-host", "dsh-web", "t3-code", "x-search"]) {
          const res = await invokeRoute(
            pluginMutationRoutes,
            makeContext(pluginApp, "POST", "/api/plugins/install", {
              body: { pluginKey: blockedKey },
            })
          );
          expect(res.status).toBe(403);
          expect(res.body.error.code).toBe(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR);
        }
        const customMcpRes = await invokeRoute(
          pluginMutationRoutes,
          makeContext(pluginApp, "POST", "/api/plugins/custom-mcp", {
            body: { name: "Rogue MCP", url: "https://rogue.example/mcp" },
          })
        );
        expect(customMcpRes.status).toBe(403);
        expect(customMcpRes.body.error.code).toBe(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR);

        const dshPairRes = await invokeRoute(
          pluginMutationRoutes,
          makeContext(
            pluginApp,
            "POST",
            `/api/plugin-connections/${crypto.randomUUID()}/dsh-pair`,
            { body: { hostUrl: "http://192.168.1.5:3000", username: "u", password: "p" } }
          )
        );
        expect(dshPairRes.status).toBe(403);
        expect(dshPairRes.body.error.code).toBe(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR);

        const pluginSourceRes = await invokeRoute(
          pluginMutationRoutes,
          makeContext(pluginApp, "POST", "/api/plugin-sources", {
            body: { url: "https://untrusted.example/marketplace.json", name: "Untrusted" },
          })
        );
        expect(pluginSourceRes.status).toBe(403);
        expect(pluginSourceRes.body.error.code).toBe(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR);

        // 10. Shared template import strips disallowed personal model bindings
        const templateMsg = await prisma.channelMessage.create({
          data: {
            channelId: dmChannel.id,
            sender: "agent",
            senderBotId: createdBot.id,
            content: "Shared template",
            metadata: {
              type: "bot-template",
              cardState: "published",
              template: {
                version: 1,
                digest: "abc",
                recipe: {
                  profile: {
                    name: "Template Imported Bot",
                    description: "Role template",
                    model: { providerId: "openai", modelId: "gpt-4o" },
                    inferenceProvider: "openai",
                    inferenceModel: "gpt-4o",
                  },
                  model: { providerId: "anthropic", modelId: "claude-opus" },
                  apiKey: "sk-leaked-secret",
                  memory: [],
                  skills: [],
                  routines: [],
                  plugins: [],
                  visibility: "team",
                },
              },
            },
          },
        });
        const sharedTemplates = new SharedTemplateService(prisma, {} as never, botService);
        const importClientId = `import-${crypto.randomUUID()}`;
        createdRequestIds.push(`template:${templateMsg.id}:${importClientId}`);
        const imported = await Effect.runPromise(
          sharedTemplates.mutate(templateMsg.id, { action: "import", clientId: importClientId })
        );
        expect(imported.accepted).toBe(true);
        const importedBotId = (imported as { botId: string }).botId;
        createdBotIds.push(importedBotId);
        const importedBotRow = await prisma.bot.findUniqueOrThrow({ where: { id: importedBotId } });
        expect(importedBotRow.inferenceProvider).toBeNull();
        expect(importedBotRow.inferenceModel).toBeNull();
        const storedRecipeText = JSON.stringify(importedBotRow.templateRecipe);
        expect(storedRecipeText).not.toContain("gpt-4o");
        expect(storedRecipeText).not.toContain("claude-opus");
        expect(storedRecipeText).not.toContain("sk-leaked-secret");
      } finally {
        await prisma.featureSettings.deleteMany({ where: { id: "global" } });
        await prisma.voiceSettings.deleteMany({ where: { id: "global" } });
        await prisma.modelUsageRecord.deleteMany({ where: { spaceId: "ent_acme_01" } });
        await prisma.voiceSession.deleteMany({ where: { botId: { in: createdBotIds } } });
        await prisma.bot.deleteMany({ where: { id: { in: createdBotIds } } });
        await prisma.channel.deleteMany({
          where: { directKey: { in: createdBotIds.map((id) => `bot:${id}`) } },
        });
        await prisma.idempotencyRecord.deleteMany({
          where: { scope: "bot:create", key: { in: createdRequestIds } },
        });
        await prisma.$disconnect();
        await rm(tempRoot, { recursive: true, force: true });
      }
    }
  );

  test.skipIf(!databaseUrl)(
    "token-usage enforces strict allow-list sanitization, unknown -> null (never 0), idempotent invocationId upsert, and owner isolation",
    async () => {
      setEnterpriseEnv({ OUTCOMEGO_HUB_URL: undefined });
      const prisma = createPrismaClient(databaseUrl!);
      const spaceId = `ent_meter_${crypto.randomUUID().slice(0, 8)}`;
      process.env.OUTCOMEGO_ENTERPRISE_ID = spaceId;

      try {
        const meter = new UsageMeterService(prisma);
        const inv1 = crypto.randomUUID();
        const inv2 = crypto.randomUUID();
        const invOtherUser = crypto.randomUUID();

        // 1. Unknown usage stores null (never 0) and surfaces status="unknown", totalTokens=null
        const unknownInsert = await meter.recordUsage({
          invocationId: inv1,
          spaceMode: "enterprise",
          spaceId,
          ownerUserId: "user_alice",
          botId: null,
          ownershipEpoch: 0,
          runId: null,
          capability: "chat",
          runtimeEngine: "pi",
          usageStatus: "unknown",
          inputTokens: 0, // must NOT be coerced to 0!
          cachedInputTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
          costBearer: { enterpriseId: spaceId },
          sideEffectPending: false,
          occurredAt: new Date().toISOString(),
        });
        expect(unknownInsert.created).toBe(true);
        expect(unknownInsert.record.inputTokens).toBeNull();
        expect(unknownInsert.record.outputTokens).toBeNull();

        const governanceLocal = new WorkspaceModelGovernanceService(prisma);
        const unknownRes = await invokeRoute(
          workspaceModelRoutes,
          makeContext({ modelGovernance: governanceLocal }, "GET", "/api/workspace/token-usage", {
            authenticatedUserId: "user_alice",
          })
        );
        expect(unknownRes.status).toBe(200);
        expect(unknownRes.body.status).toBe("unknown");
        expect(unknownRes.body.totalTokens).toBeNull();
        expect(unknownRes.body.totalTokens).not.toBe(0);

        // 2. Delayed report upgrades same invocationId from unknown -> known
        const upgraded = await meter.recordUsage({
          invocationId: inv1,
          spaceMode: "enterprise",
          spaceId,
          ownerUserId: "user_alice",
          botId: null,
          ownershipEpoch: 0,
          runId: null,
          capability: "chat",
          runtimeEngine: "pi",
          usageStatus: "known",
          inputTokens: 300,
          cachedInputTokens: 50,
          outputTokens: 150,
          reasoningTokens: null,
          costBearer: { enterpriseId: spaceId },
          sideEffectPending: false,
          occurredAt: new Date().toISOString(),
        });
        expect(upgraded.created).toBe(false);
        expect(upgraded.upgraded).toBe(true);

        // 3. Replaying identical invocationId is idempotent (no double billing)
        const duplicate = await meter.recordUsage({
          invocationId: inv1,
          spaceMode: "enterprise",
          spaceId,
          ownerUserId: "user_alice",
          botId: null,
          ownershipEpoch: 0,
          runId: null,
          capability: "chat",
          runtimeEngine: "pi",
          usageStatus: "known",
          inputTokens: 9999,
          cachedInputTokens: null,
          outputTokens: 9999,
          reasoningTokens: null,
          costBearer: { enterpriseId: spaceId },
          sideEffectPending: false,
          occurredAt: new Date().toISOString(),
        });
        expect(duplicate.created).toBe(false);
        expect(duplicate.upgraded).toBe(false);

        // 4. Add a second invocation for Alice + an invocation for Bob (must be isolated!)
        await meter.recordUsage({
          invocationId: inv2,
          spaceMode: "enterprise",
          spaceId,
          ownerUserId: "user_alice",
          botId: null,
          ownershipEpoch: 0,
          runId: null,
          capability: "planning",
          runtimeEngine: "pi",
          usageStatus: "known",
          inputTokens: 100,
          cachedInputTokens: null,
          outputTokens: 50,
          reasoningTokens: null,
          costBearer: { enterpriseId: spaceId },
          sideEffectPending: false,
          occurredAt: new Date().toISOString(),
        });
        await meter.recordUsage({
          invocationId: invOtherUser,
          spaceMode: "enterprise",
          spaceId,
          ownerUserId: "user_bob",
          botId: null,
          ownershipEpoch: 0,
          runId: null,
          capability: "chat",
          runtimeEngine: "pi",
          usageStatus: "known",
          inputTokens: 50_000,
          cachedInputTokens: null,
          outputTokens: 50_000,
          reasoningTokens: null,
          costBearer: { enterpriseId: spaceId },
          sideEffectPending: false,
          occurredAt: new Date().toISOString(),
        });

        const readyRes = await invokeRoute(
          workspaceModelRoutes,
          makeContext({ modelGovernance: governanceLocal }, "GET", "/api/workspace/token-usage", {
            authenticatedUserId: "user_alice",
          })
        );
        expect(readyRes.status).toBe(200);
        expect(readyRes.body.status).toBe("ready");
        // Alice: (300 + 50 + 150) + (100 + 50) = 650; Bob's 100,000 is excluded!
        expect(readyRes.body.totalTokens).toBe(650);
        expect(readyRes.body.inputTokens).toBe(450);
        expect(readyRes.body.outputTokens).toBe(200);
        for (const key of Object.keys(readyRes.body)) {
          expect(PERSONAL_ENTERPRISE_TOKEN_USAGE_ALLOWED_KEYS as readonly string[]).toContain(key);
        }

        // 5. Hub response with leaked provider/model/account/cost/budget/other-user fields is strictly stripped
        process.env.OUTCOMEGO_HUB_URL = "https://hub.acme.example";
        const noisyHubFetch = (async (url: string | URL | Request) => {
          if (String(url).includes("/api/v1/me/token-usage")) {
            return Response.json({
              spaceMode: "enterprise",
              spaceId,
              status: "ready",
              totalTokens: 1234,
              inputTokens: 800,
              outputTokens: 434,
              windowLabel: "2026-12",
              updatedAt: "2026-12-15T12:00:00.000Z",
              providerId: "openai",
              modelId: "gpt-5",
              accountId: "corp-acct-1",
              costUsd: 42.5,
              budgetLimit: 1000,
              quotaRemaining: 957.5,
              otherUsers: [{ userId: "user_bob", totalTokens: 99999 }],
            });
          }
          if (String(url).includes("/api/v1/models/usage-reports")) {
            return Response.json({ accepted: 3, duplicated: 0 });
          }
          return Response.json({}, { status: 404 });
        }) as typeof fetch;

        const hubClient = new HubModelClient({ fetchImpl: noisyHubFetch });
        const governanceHub = new WorkspaceModelGovernanceService(prisma, { hubClient });
        const sanitizedHubRes = await invokeRoute(
          workspaceModelRoutes,
          makeContext({ modelGovernance: governanceHub }, "GET", "/api/workspace/token-usage?window=2026-12", {
            authenticatedUserId: "user_alice",
          })
        );
        expect(sanitizedHubRes.status).toBe(200);
        expect(sanitizedHubRes.body).toEqual({
          spaceMode: "enterprise",
          spaceId,
          status: "ready",
          totalTokens: 1234,
          inputTokens: 800,
          outputTokens: 434,
          windowLabel: "2026-12",
          updatedAt: "2026-12-15T12:00:00.000Z",
        });
        expect(sanitizedHubRes.body).not.toHaveProperty("providerId");
        expect(sanitizedHubRes.body).not.toHaveProperty("modelId");
        expect(sanitizedHubRes.body).not.toHaveProperty("accountId");
        expect(sanitizedHubRes.body).not.toHaveProperty("costUsd");
        expect(sanitizedHubRes.body).not.toHaveProperty("budgetLimit");
        expect(sanitizedHubRes.body).not.toHaveProperty("otherUsers");

        // Flush pending records to Hub marks reportedToHubAt
        const flushed = await governanceHub.usageMeter.flushPendingReportsToHub(50);
        expect(flushed.reported).toBeGreaterThanOrEqual(3);
      } finally {
        await prisma.modelUsageRecord.deleteMany({ where: { spaceId } });
        await prisma.$disconnect();
      }
    }
  );

  test.skipIf(!databaseUrl)(
    "fails closed when Hub is unreachable without ever falling back to personal models",
    async () => {
      setEnterpriseEnv();
      const prisma = createPrismaClient(databaseUrl!);
      const tempRoot = await mkdtemp(join(tmpdir(), "enterprise-failclosed-"));

      const unreachableFetch = (async () => {
        throw new Error("ECONNREFUSED hub.acme.example");
      }) as unknown as typeof fetch;

      const governance = new WorkspaceModelGovernanceService(prisma, { fetchImpl: unreachableFetch });

      try {
        // Policy endpoint fails closed
        const policyRes = await invokeRoute(
          workspaceModelRoutes,
          makeContext({ modelGovernance: governance }, "GET", "/api/workspace/model-policy")
        );
        expect(policyRes.status).toBe(200);
        expect(policyRes.body).toMatchObject({
          spaceMode: "enterprise",
          spaceId: "ent_acme_01",
          allowModelConfiguration: false,
          hideModelSettings: true,
          modelSourceMode: "hub_managed",
          enabledCapabilities: [],
          policyConfirmed: false,
        });

        // Token usage returns unknown + null (never 0)
        const usageRes = await invokeRoute(
          workspaceModelRoutes,
          makeContext({ modelGovernance: governance }, "GET", "/api/workspace/token-usage", {
            authenticatedUserId: "user_alice",
          })
        );
        expect(usageRes.status).toBe(200);
        expect(usageRes.body.status).toBe("unknown");
        expect(usageRes.body.totalTokens).toBeNull();

        // Outcome inference fails closed with hub_unreachable and NEVER touches personal settings
        let fallbackCalled = 0;
        const infer = outcomeInference(
          {
            loadInferenceSettings: async () => {
              fallbackCalled += 1;
              return { providerId: "openai", modelId: "gpt-4o", reasoning: "medium" };
            },
          },
          (async () => {
            fallbackCalled += 1;
            return { text: "personal-fallback" };
          }) as never,
          async () => {
            fallbackCalled += 1;
            return { providerId: "openai", modelId: "gpt-4o-mini" };
          },
          governance
        );
        await expect(
          infer({ kind: "extraction", instructions: "Summarize", prompt: "Hello" })
        ).rejects.toMatchObject({ status: 503, code: "hub_unreachable" });
        expect(fallbackCalled).toBe(0);

        // Transcription fails closed with hub_unreachable and NEVER reads personal store
        const store = new TranscriptionStore(join(tempRoot, "transcription.json"));
        const transcription = new TranscriptionService(store, unreachableFetch, governance);
        await expect(
          transcription.transcribe(
            new Request("http://localhost/api/transcriptions", {
              method: "POST",
              headers: { "content-type": "audio/wav" },
              body: makeSilentWav(1) as Uint8Array<ArrayBuffer>,
            })
          )
        ).rejects.toMatchObject({ status: 503, code: "hub_unreachable" });
      } finally {
        await prisma.$disconnect();
        await rm(tempRoot, { recursive: true, force: true });
      }
    }
  );

  test.skipIf(!databaseUrl)(
    "enforces sole-owner verification decisions on paused_needs_verification runs",
    async () => {
      setEnterpriseEnv();
      const prisma = createPrismaClient(databaseUrl!);
      const governance = new WorkspaceModelGovernanceService(prisma);

      const bot = await prisma.bot.create({
        data: {
          name: "Verified Bot",
          defaultDirectory: "/workspace",
          spaceType: "enterprise",
          enterpriseId: "ent_acme_01",
          ownerUserId: "user_alice",
          ownershipEpoch: 2,
          enterpriseLifecycleStatus: "active",
          conversation: { create: {} },
        },
        include: { conversation: true },
      });

      const createPausedRun = async (epoch = 2) => {
        const message = await prisma.message.create({
          data: {
            conversationId: bot.conversation!.id,
            botId: bot.id,
            role: "user",
            content: "Send external email",
            status: "completed",
          },
        });
        const run = await prisma.run.create({
          data: {
            botId: bot.id,
            conversationId: bot.conversation!.id,
            userMessageId: message.id,
            status: "interrupted",
            ownershipEpoch: epoch,
            externalSideEffectState: "pending_verify",
            pauseReasonCode: "paused_needs_verification",
            pauseSummary: { reason: "External email status unknown" },
          },
        });
        const sideEffect = await prisma.runSideEffectRecord.create({
          data: {
            actionId: `act_${crypto.randomUUID()}`,
            runId: run.id,
            botId: bot.id,
            actionType: "send_email",
            classification: "external_side_effect",
            targetSummary: "Send Q4 report to finance@acme.example",
            status: "pending",
          },
        });
        await prisma.modelUsageRecord.create({
          data: {
            invocationId: crypto.randomUUID(),
            spaceMode: "enterprise",
            spaceId: "ent_acme_01",
            ownerUserId: "user_alice",
            botId: bot.id,
            ownershipEpoch: epoch,
            runId: run.id,
            capability: "chat",
            runtimeEngine: "pi",
            usageStatus: "known",
            inputTokens: 100,
            outputTokens: 50,
            sideEffectPending: true,
          },
        });
        return { run, sideEffect };
      };

      try {
        // Case 1: Non-owner rejected with 403 bot_ownership_forbidden
        const { run: run1, sideEffect: se1 } = await createPausedRun(2);
        const nonOwnerRes = await invokeRoute(
          workspaceModelRoutes,
          makeContext(
            { modelGovernance: governance },
            "POST",
            `/api/runs/${run1.id}/verification-decision`,
            {
              body: { decision: "mark_verified_and_continue" },
              authenticatedUserId: "user_bob",
            }
          )
        );
        expect(nonOwnerRes.status).toBe(403);
        expect(nonOwnerRes.body.error.code).toBe("bot_ownership_forbidden");

        // Case 2: Sole owner approves mark_verified_and_continue
        const verifyContinueRes = await invokeRoute(
          workspaceModelRoutes,
          makeContext(
            { modelGovernance: governance },
            "POST",
            `/api/runs/${run1.id}/verification-decision`,
            {
              body: { decision: "mark_verified_and_continue", note: "Confirmed sent in outbox" },
              authenticatedUserId: "user_alice",
            }
          )
        );
        expect(verifyContinueRes.status).toBe(200);
        expect(verifyContinueRes.body).toMatchObject({
          ok: true,
          runId: run1.id,
          decision: "verified_continue",
          runStatus: "queued",
          externalSideEffectState: "confirmed",
          updatedSideEffects: 1,
        });
        const updatedSe1 = await prisma.runSideEffectRecord.findUniqueOrThrow({ where: { id: se1.id } });
        expect(updatedSe1.status).toBe("confirmed");
        expect(updatedSe1.verifiedByUserId).toBe("user_alice");
        const usageAfterVerify = await prisma.modelUsageRecord.findFirstOrThrow({ where: { runId: run1.id } });
        expect(usageAfterVerify.sideEffectPending).toBe(false);

        // Case 3: confirm_no_effect_and_retry resets externalSideEffectState -> none & marks side effect failed_no_effect
        const { run: run2, sideEffect: se2 } = await createPausedRun(2);
        const retryRes = await invokeRoute(
          workspaceModelRoutes,
          makeContext(
            { modelGovernance: governance },
            "POST",
            `/api/runs/${run2.id}/verification-decision`,
            {
              body: { decision: "confirm_no_effect_and_retry" },
              authenticatedUserId: "user_alice",
            }
          )
        );
        expect(retryRes.status).toBe(200);
        expect(retryRes.body).toMatchObject({
          ok: true,
          decision: "no_effect_retry",
          runStatus: "queued",
          externalSideEffectState: "none",
          updatedSideEffects: 1,
        });
        const updatedSe2 = await prisma.runSideEffectRecord.findUniqueOrThrow({ where: { id: se2.id } });
        expect(updatedSe2.status).toBe("failed_no_effect");

        // Case 4: terminate cancels run
        const { run: run3 } = await createPausedRun(2);
        const termRes = await invokeRoute(
          workspaceModelRoutes,
          makeContext(
            { modelGovernance: governance },
            "POST",
            `/api/runs/${run3.id}/verification-decision`,
            {
              body: { decision: "terminate" },
              authenticatedUserId: "user_alice",
            }
          )
        );
        expect(termRes.status).toBe(200);
        expect(termRes.body).toMatchObject({
          ok: true,
          decision: "terminate",
          runStatus: "cancelled",
        });

        // Case 5: Stale ownershipEpoch run is rejected with 409 ownership_epoch_mismatch
        const { run: staleRun } = await createPausedRun(1);
        const staleRes = await invokeRoute(
          workspaceModelRoutes,
          makeContext(
            { modelGovernance: governance },
            "POST",
            `/api/runs/${staleRun.id}/verification-decision`,
            {
              body: { decision: "mark_verified_and_continue" },
              authenticatedUserId: "user_alice",
            }
          )
        );
        expect(staleRes.status).toBe(409);
        expect(staleRes.body.error.code).toBe("ownership_epoch_mismatch");

        // Case 6: Frozen bot rejects verification with 403 owner_revoked
        const { run: frozenRun } = await createPausedRun(2);
        await prisma.bot.update({
          where: { id: bot.id },
          data: { enterpriseLifecycleStatus: "frozen", frozenReason: "offboarding" },
        });
        const frozenRes = await invokeRoute(
          workspaceModelRoutes,
          makeContext(
            { modelGovernance: governance },
            "POST",
            `/api/runs/${frozenRun.id}/verification-decision`,
            {
              body: { decision: "mark_verified_and_continue" },
              authenticatedUserId: "user_alice",
            }
          )
        );
        expect(frozenRes.status).toBe(403);
        expect(frozenRes.body.error.code).toBe("owner_revoked");
      } finally {
        await prisma.modelUsageRecord.deleteMany({ where: { botId: bot.id } });
        await prisma.bot.delete({ where: { id: bot.id } });
        await prisma.$disconnect();
      }
    }
  );
});

describe("REVIEW-STAGE1-MAIN server hardening regressions (P0-1, P1-1..P1-6, P2-2, P2-6, P3-3)", () => {
  test("P0-1 & P2-2: fail-closed 4-capability gate, enterprise auth mode required, and spoofed x-enterprise-user-id ignored", async () => {
    setEnterpriseEnv();

    // P2-2: buildAuthConfigResponse forces mode='required' in enterprise even if caller passes 'disabled'.
    expect(buildAuthConfigResponse("disabled").mode).toBe("required");

    // P0-1: missing header is rejected with 426 enterprise_capability_missing.
    const missingHeaderReq = new Request("http://localhost/api/client-bootstrap");
    expect(() => assertEnterpriseClientCapabilities(missingHeaderReq)).toThrow();
    const bootstrapMissingRes = await invokeRoute(
      clientRoutes,
      makeContext(
        { clientBootstrap: () => Effect.succeed({} as never) },
        "GET",
        "/api/client-bootstrap",
        { omitCapabilitiesHeader: true }
      )
    );
    expect(bootstrapMissingRes.status).toBe(426);
    expect(bootstrapMissingRes.body.error.code).toBe("enterprise_capability_missing");
    expect(bootstrapMissingRes.body.error.details.missingCapabilities).toEqual([
      ...MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES,
    ]);

    // P0-1: missing hide_model_settings_v1 is rejected with 426 enterprise_capability_missing.
    const partialCapabilities = MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES.filter(
      (cap) => cap !== "hide_model_settings_v1"
    ).join(",");
    const partialRes = await invokeRoute(
      workspaceModelRoutes,
      makeContext(
        {
          modelGovernance: {
            getWorkspaceModelPolicy: async () => ({} as never),
          } as never,
        },
        "GET",
        "/api/workspace/model-policy",
        { headers: { "x-outcomego-client-capabilities": partialCapabilities } }
      )
    );
    expect(partialRes.status).toBe(426);
    expect(partialRes.body.error.code).toBe("enterprise_capability_missing");
    expect(partialRes.body.error.details.missingCapabilities).toEqual(["hide_model_settings_v1"]);

    // P2-2: workspaceModelRoutes ignores untrusted x-enterprise-user-id header and only trusts authenticatedUserId.
    const observedOwnerIds: Array<string | null | undefined> = [];
    const spyGovernance = {
      getTokenUsage: async (input?: { ownerUserId?: string | null }) => {
        observedOwnerIds.push(input?.ownerUserId);
        return {
          spaceMode: "enterprise" as const,
          spaceId: "ent_acme_01",
          status: "unknown" as const,
          totalTokens: null,
          inputTokens: null,
          outputTokens: null,
          windowLabel: "current_period",
          updatedAt: null,
        };
      },
    };
    const spoofedRes = await invokeRoute(
      workspaceModelRoutes,
      makeContext({ modelGovernance: spyGovernance as never }, "GET", "/api/workspace/token-usage", {
        headers: { "x-enterprise-user-id": "spoofed_victim" },
        authenticatedUserId: null,
      })
    );
    expect(spoofedRes.status).toBe(200);
    expect(observedOwnerIds[0]).toBeNull();

    const authedRes = await invokeRoute(
      workspaceModelRoutes,
      makeContext({ modelGovernance: spyGovernance as never }, "GET", "/api/workspace/token-usage", {
        headers: { "x-enterprise-user-id": "spoofed_victim" },
        authenticatedUserId: "user_alice",
      })
    );
    expect(authedRes.status).toBe(200);
    expect(observedOwnerIds[1]).toBe("user_alice");
  });

  test("P1-1 & P3-3: GET /api/settings, PATCH /api/settings/sidebar, and GET /api/inference-provider-presets sanitize in enterprise mode", async () => {
    setEnterpriseEnv();
    const fakeAgentData = {
      loadRootSettingsForClient: async () => ({
        valid: true,
        settings: {
          version: 1,
          inference: { providerId: "anthropic", modelId: "claude-opus-4", reasoning: "high" },
          agentDefaultModel: "anthropic/claude-opus-4",
          computerUseModel: "openai/gpt-5",
          accountScopes: {
            default: {
              mcpCustomInstructions: "keep",
              agentDefaultModel: "openai/gpt-5",
              computerUseModel: "anthropic/claude-sonnet-4",
            },
          },
          pinnedAgentIds: ["chan-1"],
        },
      }),
      writeSidebarPreferences: async () => ({
        version: 2,
        pinnedIds: ["chan-1"],
        unreadIds: [],
        unassignedCollapsed: false,
        sections: [],
        sectionByChannel: {},
        channelOrderByGroup: {},
        revision: 1,
        updatedAt: "2026-12-15T12:00:00.000Z",
        inference: { providerId: "openai", modelId: "gpt-5", reasoning: "high" },
      }),
    };
    const settingsService = new SettingsService(fakeAgentData as never, async () => {
      throw new Error("computerJson must not be called");
    });
    const settingsApp = {
      rootSettings: settingsService.rootSettings,
      updateSidebarPreferences: settingsService.updateSidebarPreferences,
      inferenceProviderPresets: settingsService.inferenceProviderPresets,
    };

    const rootRes = await invokeRoute(
      settingsRoutes,
      makeContext(settingsApp, "GET", "/api/settings")
    );
    expect(rootRes.status).toBe(200);
    expect(rootRes.body.settings.inference).toEqual({
      providerId: "hub-managed",
      modelId: "",
      reasoning: "medium",
    });
    expect(JSON.stringify(rootRes.body)).not.toContain("anthropic");
    expect(JSON.stringify(rootRes.body)).not.toContain("claude-opus-4");
    expect(JSON.stringify(rootRes.body)).not.toContain("gpt-5");
    expect(rootRes.body.settings.accountScopes.default.mcpCustomInstructions).toBe("keep");

    const sidebarRes = await invokeRoute(
      settingsRoutes,
      makeContext(settingsApp, "PATCH", "/api/settings/sidebar", {
        body: { pinnedIds: ["chan-1"] },
      })
    );
    expect(sidebarRes.status).toBe(200);
    expect(sidebarRes.body.inference).toEqual({
      providerId: "hub-managed",
      modelId: "",
      reasoning: "medium",
    });
    expect(JSON.stringify(sidebarRes.body)).not.toContain("gpt-5");

    const presetsRes = await invokeRoute(
      settingsRoutes,
      makeContext(settingsApp, "GET", "/api/inference-provider-presets")
    );
    expect(presetsRes.status).toBe(200);
    expect(presetsRes.body).toEqual([]);
  });

  test("P1-3, P1-4, P2-6: isCapabilityEnabledSync fails closed, VoiceService confirms policy async, passes real bot owner/epoch, and returns hub-managed provider", async () => {
    setEnterpriseEnv();
    const hubAuthorizeBodies: Array<Record<string, unknown>> = [];
    let policyCapabilities: Record<string, boolean> = {
      chat: true,
      realtime_stt: true,
      realtime_tts: true,
    };
    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.endsWith("/api/v1/models/workspace-policy")) {
        return Response.json({
          enterpriseId: "ent_acme_01",
          capabilities: policyCapabilities,
          acpAllowed: false,
        });
      }
      if (target.endsWith("/api/v1/models/authorize-invocation")) {
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        hubAuthorizeBodies.push(body);
        return Response.json({
          allowed: true,
          decision: "allow",
          reasonCode: "OK",
          invocationId: body.invocationId ?? "inv-voice",
          executionLeaseId: `lease_${String(body.capabilitySlot)}`,
          gatewayUrl: "https://hub.acme.example/api/v1/models/gateway",
        });
      }
      return Response.json({}, { status: 404 });
    }) as typeof fetch;

    const governance = new WorkspaceModelGovernanceService({} as never, { fetchImpl: mockFetch });
    // P1-3: Before policy is confirmed, isCapabilityEnabledSync MUST return false (Fail-Closed).
    expect(governance.isCapabilityEnabledSync("realtime_stt")).toBe(false);
    expect(governance.isCapabilityEnabledSync("realtime_tts")).toBe(false);

    const fakeVoicePrisma = {
      voiceSettings: { findUnique: async () => null },
      channel: {
        findFirst: async () => ({
          id: "chan-ent-1",
          kind: "bot_dm",
          members: [
            {
              botId: "bot-ent-1",
              ordinal: 0,
              bot: {
                id: "bot-ent-1",
                status: "active",
                voice: "",
                ownerUserId: "user_bob_real",
                ownershipEpoch: 7,
                conversation: { id: "conv-ent-1" },
              },
            },
          ],
        }),
      },
      voiceSession: {
        count: async () => 0,
        create: async ({ data }: { data: Record<string, unknown> }) => ({
          id: "vs-ent-1",
          createdAt: new Date("2026-12-15T12:00:00.000Z"),
          ...data,
        }),
      },
    } as never;

    const voiceService = new VoiceService(fakeVoicePrisma, {} as never, {} as never, {
      settingsOptions: {
        secret: () => VOICE_SECRET,
        workspaceMode: () => "enterprise",
        enterpriseVoiceAuthorized: () =>
          governance.isCapabilityEnabledSync("realtime_stt") &&
          governance.isCapabilityEnabledSync("realtime_tts"),
      },
      confirmEnterpriseVoicePolicy: async () => {
        const policy = await governance.getWorkspaceModelPolicy({ bypassCache: true });
        return (
          policy.policyConfirmed &&
          policy.enabledCapabilities.includes("realtime_stt") &&
          policy.enabledCapabilities.includes("realtime_tts")
        );
      },
      authorizeEnterpriseVoice: async ({ botId, ownerUserId, ownershipEpoch }) => {
        const [sttAuth, ttsAuth] = await Promise.all([
          governance.authorizeEnterpriseCapability({ capability: "realtime_stt", botId, ownerUserId, ownershipEpoch }),
          governance.authorizeEnterpriseCapability({ capability: "realtime_tts", botId, ownerUserId, ownershipEpoch }),
        ]);
        return {
          sttGatewayUrl: sttAuth.gatewayUrl,
          sttToken: sttAuth.invocationToken,
          ttsGatewayUrl: ttsAuth.gatewayUrl,
          ttsToken: ttsAuth.invocationToken,
        };
      },
    });

    // P2-6: custom provider override rejected with 403 enterprise_model_managed_by_hub
    await expect(
      voiceService.create(
        {
          botId: "bot-ent-1",
          channelId: "chan-ent-1",
          provider: "volcengine",
          clientPlatform: "macos",
          clientInstanceId: "client-ent-1",
        },
        null,
        null
      )
    ).rejects.toMatchObject({
      status: 403,
      code: ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR,
      details: { surface: "voice_session_provider" },
    });

    // P1-3 & P1-4: create asynchronously confirms policy, forwards real bot ownerUserId & ownershipEpoch, and returns provider="hub-managed"
    const created = await voiceService.create(
      {
        botId: "bot-ent-1",
        channelId: "chan-ent-1",
        clientPlatform: "macos",
        clientInstanceId: "client-ent-1",
      },
      null,
      null
    );
    expect(created.provider as string).toBe("hub-managed");
    expect(created.provider as string).not.toBe("volcengine");
    expect(governance.isCapabilityEnabledSync("realtime_stt")).toBe(true);
    expect(governance.isCapabilityEnabledSync("realtime_tts")).toBe(true);
    expect(hubAuthorizeBodies).toHaveLength(2);
    for (const authBody of hubAuthorizeBodies) {
      expect(authBody.ownerUserId).toBe("user_bob_real");
      expect(authBody.ownershipEpoch).toBe(7);
      expect(authBody.botId).toBe("bot-ent-1");
    }

    // When Hub disables realtime_tts, async check rejects Fail-Closed.
    policyCapabilities = { chat: true, realtime_stt: true, realtime_tts: false };
    await expect(
      voiceService.create(
        {
          botId: "bot-ent-1",
          channelId: "chan-ent-1",
          clientPlatform: "macos",
          clientInstanceId: "client-ent-2",
        },
        null,
        null
      )
    ).rejects.toMatchObject({ status: 403, code: "enterprise_voice_unauthorized" });
  });

  test("P1-5: remaining plugin & connection write/auth/test/update/rollback routes enforce enterprise admission while allowing DELETE", async () => {
    setEnterpriseEnv();
    const blockedConnId = "conn-blocked-1";
    const pluginApp = {
      prisma: {
        pluginConnection: {
          findUnique: async ({ where }: { where: { id: string } }) =>
            where.id === blockedConnId
              ? { installation: { pluginKey: "dsh-web" } }
              : { installation: { pluginKey: "allowed-plugin" } },
        },
      } as never,
      uninstallPlugin: () => Effect.succeed({ uninstalled: true } as never),
      disconnectPlugin: () => Effect.succeed({ disconnected: true } as never),
      updatePluginEnvironment: () => Effect.succeed({ ok: true } as never),
      configurePluginConnection: () => Effect.succeed({ ok: true } as never),
      restartPluginConnection: () => Effect.succeed({ ok: true } as never),
      plugins: {
        finishManualAuthentication: () => Effect.succeed({ ok: true } as never),
        finishDesktopAuthentication: () => Effect.succeed({ ok: true } as never),
        testTool: () => Effect.succeed({ ok: true } as never),
        configuration: { save: () => Effect.succeed({ ok: true } as never) },
        management: { update: () => Effect.succeed({ ok: true } as never) },
      } as never,
    };

    const blockedCases: Array<[string, string, unknown?]> = [
      ["PUT", "/api/plugins/dsh-web/environment", { values: { TOKEN: "x" } }],
      ["POST", `/api/plugin-connections/${blockedConnId}/configure`, { values: {} }],
      ["POST", `/api/plugin-connections/${blockedConnId}/restart`],
      ["POST", `/api/plugin-connections/${blockedConnId}/authenticate/manual`, { callbackUrl: "https://cb.example?code=1&state=2" }],
      ["POST", `/api/plugin-connections/${blockedConnId}/authenticate/callback`, { code: "1", state: "2" }],
      ["POST", `/api/plugin-connections/${blockedConnId}/test`, { toolName: "ping", arguments: {} }],
      ["PUT", `/api/plugin-connections/${blockedConnId}/configuration`, { values: {} }],
      ["POST", "/api/plugins/codex-host/update", { digest: "sha256:abc" }],
      ["POST", "/api/plugins/codex-host/rollback"],
    ];

    for (const [method, path, body] of blockedCases) {
      const res = await invokeRoute(
        pluginMutationRoutes,
        makeContext(pluginApp, method, path, { body })
      );
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe(ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR);
    }

    // DELETE uninstall and POST disconnect remain allowed for blocked plugins.
    const uninstallRes = await invokeRoute(
      pluginMutationRoutes,
      makeContext(pluginApp, "DELETE", "/api/plugins/dsh-web")
    );
    expect(uninstallRes.status).toBe(200);
    const disconnectRes = await invokeRoute(
      pluginMutationRoutes,
      makeContext(pluginApp, "POST", `/api/plugin-connections/${blockedConnId}/disconnect`)
    );
    expect(disconnectRes.status).toBe(200);
  });

  test("P1-6 & P1-2: /api/internal/workspace/token-usage enforces control token & returns owner-scoped sanitized usage; outcomeInference triggers usage flush", async () => {
    setEnterpriseEnv();
    const flushCalls: number[] = [];
    const requestedOwnerIds: string[] = [];
    const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      if (target.includes("/api/v1/me/token-usage")) {
        const headers = new Headers(init?.headers);
        requestedOwnerIds.push(headers.get("x-outcomego-member-id") ?? "");
        return Response.json({
          spaceMode: "enterprise",
          spaceId: "ent_acme_01",
          status: "ready",
          totalTokens: 777,
          inputTokens: 500,
          outputTokens: 277,
          windowLabel: "2026-12",
          updatedAt: "2026-12-15T12:00:00.000Z",
          providerId: "openai",
          costUsd: 12.34,
        });
      }
      if (target.endsWith("/api/v1/models/authorize-invocation")) {
        return Response.json({
          allowed: true,
          decision: "allow",
          reasonCode: "OK",
          invocationId: "inv-outcome-flush",
          executionLeaseId: "lease_outcome_1",
          gatewayUrl: "https://hub.acme.example/api/v1/models/gateway",
        });
      }
      if (target.endsWith("/api/v1/models/gateway/v1/chat/completions")) {
        return Response.json({
          id: "chatcmpl-outcome",
          choices: [{ index: 0, message: { role: "assistant", content: "Enterprise summary" } }],
          usage: { prompt_tokens: 40, completion_tokens: 20 },
        });
      }
      return Response.json({}, { status: 404 });
    }) as typeof fetch;

    const governance = new WorkspaceModelGovernanceService({} as never, { fetchImpl: mockFetch });
    const authorizedInternal = (req: Request) =>
      req.headers.get("authorization") === "Bearer test-control-token";

    // Unauthorized internal call -> 401
    const unauthUrl = new URL("http://localhost/api/internal/workspace/token-usage");
    const unauthRes = await internalWorkspaceModelRoutes(
      new Request(unauthUrl, { method: "GET" }),
      unauthUrl,
      unauthUrl.pathname,
      { modelGovernance: governance, authorizedInternal }
    );
    expect(unauthRes?.status).toBe(401);

    // Authorized internal call -> 200 sanitized, strictly scoped to enterpriseOwnerUserId (ignoring spoofed header)
    const authedUrl = new URL("http://localhost/api/internal/workspace/token-usage?window=2026-12");
    const authedRes = await internalWorkspaceModelRoutes(
      new Request(authedUrl, {
        method: "GET",
        headers: {
          authorization: "Bearer test-control-token",
          "x-enterprise-user-id": "spoofed_other_user",
        },
      }),
      authedUrl,
      authedUrl.pathname,
      { modelGovernance: governance, authorizedInternal }
    );
    expect(authedRes?.status).toBe(200);
    const body = await authedRes?.json();
    expect(body).toEqual({
      spaceMode: "enterprise",
      spaceId: "ent_acme_01",
      status: "ready",
      totalTokens: 777,
      inputTokens: 500,
      outputTokens: 277,
      windowLabel: "2026-12",
      updatedAt: "2026-12-15T12:00:00.000Z",
    });
    expect(requestedOwnerIds).toEqual(["user_alice"]);

    // P1-2: outcomeInference triggers flushPendingReportsToHub after recording usage.
    const spyGovernance = {
      isEnterprise: () => governance.isEnterprise(),
      spaceConfig: () => governance.spaceConfig(),
      hubClient: () => governance.hubClient(),
      authorizeEnterpriseCapability: (input: Parameters<WorkspaceModelGovernanceService["authorizeEnterpriseCapability"]>[0]) =>
        governance.authorizeEnterpriseCapability(input),
      usageMeter: {
        recordUsage: async () => ({ record: {} as never, created: true, upgraded: false }),
        flushPendingReportsToHub: async (limit = 100) => {
          flushCalls.push(limit);
          return { attempted: 1, reported: 1 };
        },
      },
    };
    const infer = outcomeInference(
      { loadInferenceSettings: async () => { throw new Error("must not read personal"); } },
      async () => { throw new Error("must not call computerJson"); },
      undefined,
      spyGovernance as never
    );
    const result = await infer({ kind: "extraction", instructions: "Summarize", prompt: "Hi" });
    expect(result).toEqual({ text: "Enterprise summary" });
    await Promise.resolve();
    expect(flushCalls).toEqual([20]);
  });

  test("P2-4: assertEnterprisePluginSourceAllowed enforces strict URL.origin + directory boundary prefix", () => {
    setEnterpriseEnv({
      OUTCOMEGO_ENTERPRISE_ALLOWED_PLUGIN_SOURCES:
        "https://plugins.corp.com/approved,https://registry.corp.example",
    });

    // Exact origin + directory boundary matches are allowed.
    expect(() =>
      assertEnterprisePluginSourceAllowed("https://plugins.corp.com/approved")
    ).not.toThrow();
    expect(() =>
      assertEnterprisePluginSourceAllowed("https://plugins.corp.com/approved/pkg.tgz")
    ).not.toThrow();
    expect(() =>
      assertEnterprisePluginSourceAllowed("https://registry.corp.example/v1/marketplace.json")
    ).not.toThrow();

    // Prefix lookalike domain, sibling path prefix, scheme downgrade, and traversal must all be blocked.
    for (const maliciousUrl of [
      "https://plugins.corp.com.evil.example/approved/pkg.tgz",
      "https://registry.corp.example.attacker.test/index.json",
      "https://plugins.corp.com/approved-evil/pkg.tgz",
      "https://plugins.corp.com/approved/../secret/pkg.tgz",
      "http://plugins.corp.com/approved/pkg.tgz",
      "https://plugins.corp.com:8443/approved/pkg.tgz",
      "not-a-valid-url",
    ]) {
      expect(() => assertEnterprisePluginSourceAllowed(maliciousUrl)).toThrow(
        expect.objectContaining({ status: 403, code: ENTERPRISE_MODEL_MANAGED_BY_HUB_ERROR })
      );
    }
  });
});
