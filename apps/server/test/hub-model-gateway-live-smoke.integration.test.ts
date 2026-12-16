import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { Pool } from "pg";
import { HubModelClient } from "../src/services/model-governance/hub-model-client";
import {
  CompatibleVoiceSttFactory,
  CompatibleVoiceTtsFactory,
} from "../src/services/voice-providers/compatible";
import {
  EnterpriseHubModelResolutionStrategy,
  fetchEnterpriseWorkspaceImagePolicy,
} from "../../../apps/worker/src/inference-selection";
import { flushPendingReportsToHub } from "../../../apps/worker/src/projection";
import { ModelExecutionGateway } from "../../../apps/computer/src/model-execution-gateway";

const HUB_ROOT = resolve(import.meta.dir, "../../../data/outcomego-hub");
const HUB_APP_PATH = resolve(HUB_ROOT, "apps/server/src/app.ts");
const HUB_DB_PATH = resolve(HUB_ROOT, "apps/server/src/core/db.ts");
const HUB_MODELS_PATH = resolve(HUB_ROOT, "apps/server/src/modules/models/index.ts");
const HUB_BOOTSTRAP_PATH = resolve(HUB_ROOT, "apps/server/src/modules/org-auth/bootstrap.ts");

const HUB_TEST_DB_URL = process.env.HUB_TEST_DATABASE_URL?.trim() || "";
const CAN_RUN_LIVE_HUB_SMOKE = Boolean(HUB_TEST_DB_URL && existsSync(HUB_APP_PATH));
const INTERNAL_TOKEN = process.env.HUB_INTERNAL_SERVICE_TOKEN || "hub-test-internal-token";
const CURRENT_MONTH = new Date().toISOString().slice(0, 7);

describe("Cross-repo live smoke: OutcomeGo (server/worker/computer) <-> real local OutcomeGo Hub HTTP server", () => {
  let pool: Pool | null = null;
  let hubServer: ReturnType<typeof Bun.serve> | null = null;
  let upstreamServer: ReturnType<typeof Bun.serve> | null = null;
  let hubBaseUrl = "";
  let upstreamBaseUrl = "";

  const upstreamRequests: Array<{ path: string; auth: string | null; model: string | null }> = [];

  beforeAll(async () => {
    if (!CAN_RUN_LIVE_HUB_SMOKE) return;

    // 1. Local mock UPSTREAM LLM server (Hub itself is 100% real HTTP + real PostgreSQL!)
    upstreamServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        const auth = req.headers.get("authorization");

        if (url.pathname === "/v1/chat/completions") {
          const body = (await req.json()) as {
            model?: string;
            stream?: boolean;
            messages?: Array<{ role: string; content: unknown }>;
          };
          upstreamRequests.push({ path: url.pathname, auth, model: body.model ?? null });

          if (body.stream) {
            const encoder = new TextEncoder();
            const chunks = [
              `data: ${JSON.stringify({
                id: "chatcmpl-live-sse",
                object: "chat.completion.chunk",
                model: body.model,
                choices: [{ index: 0, delta: { content: "Live " }, finish_reason: null }],
              })}\n\n`,
              `data: ${JSON.stringify({
                id: "chatcmpl-live-sse",
                object: "chat.completion.chunk",
                model: body.model,
                choices: [{ index: 0, delta: { content: "Hub SSE!" }, finish_reason: "stop" }],
              })}\n\n`,
              `data: ${JSON.stringify({
                id: "chatcmpl-live-sse",
                object: "chat.completion.chunk",
                model: body.model,
                choices: [],
                usage: { prompt_tokens: 150, completion_tokens: 50, total_tokens: 200 },
              })}\n\n`,
              `data: [DONE]\n\n`,
            ];
            return new Response(
              new ReadableStream({
                start(controller) {
                  for (const line of chunks) controller.enqueue(encoder.encode(line));
                  controller.close();
                },
              }),
              { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } },
            );
          }

          return Response.json({
            id: "chatcmpl-live-json",
            object: "chat.completion",
            model: body.model,
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "Verified enterprise inference via real Hub" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 80, completion_tokens: 40, total_tokens: 120 },
          });
        }

        if (url.pathname === "/v1/images/generations") {
          const body = (await req.json()) as { model?: string; prompt?: string };
          upstreamRequests.push({ path: url.pathname, auth, model: body.model ?? null });
          if (body.prompt?.includes("[RETURN_URL]")) {
            return Response.json({
              created: Math.floor(Date.now() / 1000),
              data: [{ url: `${upstreamBaseUrl}/generated/sample.png` }],
            });
          }
          return Response.json({
            created: Math.floor(Date.now() / 1000),
            output_format: "png",
            data: [{ b64_json: Buffer.from("live-hub-png-bytes").toString("base64") }],
          });
        }

        if (url.pathname === "/generated/sample.png") {
          return new Response(Buffer.from("downloaded-url-png-bytes"), {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }

        if (url.pathname === "/v1/images/edits") {
          const form = await req.formData();
          const model = form.get("model");
          const img = form.get("image") ?? form.get("image[]");
          upstreamRequests.push({
            path: url.pathname,
            auth,
            model: typeof model === "string" ? model : null,
          });
          if (!img) {
            return Response.json({ error: { message: "missing image" } }, { status: 400 });
          }
          return Response.json({
            created: Math.floor(Date.now() / 1000),
            output_format: "png",
            data: [{ b64_json: Buffer.from("live-edited-png-bytes").toString("base64") }],
          });
        }

        if (url.pathname === "/v1/audio/transcriptions") {
          const form = await req.formData();
          const model = form.get("model");
          upstreamRequests.push({
            path: url.pathname,
            auth,
            model: typeof model === "string" ? model : null,
          });
          return Response.json({
            text: "Transcribed via live Hub gateway",
            duration: 3.2,
          });
        }

        if (url.pathname === "/v1/audio/speech") {
          const body = (await req.json()) as { model?: string; input?: string };
          upstreamRequests.push({ path: url.pathname, auth, model: body.model ?? null });
          // Return valid 24kHz PCM16 mono samples (even byte length)
          const pcm = new Uint8Array(480);
          pcm.fill(0x22);
          return new Response(pcm, {
            status: 200,
            headers: { "content-type": "audio/pcm" },
          });
        }

        if (url.pathname === "/v1/messages") {
          const body = (await req.json()) as { model?: string };
          upstreamRequests.push({
            path: url.pathname,
            auth: req.headers.get("x-api-key"),
            model: body.model ?? null,
          });
          return Response.json({
            id: "msg_live_ant",
            type: "message",
            role: "assistant",
            model: body.model,
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Hello from Native Anthropic via Hub" }],
            usage: { input_tokens: 60, output_tokens: 25 },
          });
        }

        if (url.pathname.includes(":generateContent")) {
          const modelMatch = /\/models\/([^:]+):generateContent/.exec(url.pathname);
          upstreamRequests.push({
            path: url.pathname,
            auth: req.headers.get("x-goog-api-key"),
            model: modelMatch?.[1] ?? null,
          });
          return Response.json({
            candidates: [
              {
                content: {
                  role: "model",
                  parts: [{ text: "Hello from Native Gemini via Hub" }],
                },
                finishReason: "STOP",
              },
            ],
            usageMetadata: {
              promptTokenCount: 45,
              candidatesTokenCount: 15,
              totalTokenCount: 60,
            },
          });
        }

        return new Response("Not Found", { status: 404 });
      },
    });
    upstreamBaseUrl = `http://127.0.0.1:${upstreamServer.port}`;

    // 2. Real local OutcomeGo Hub HTTP server backed by ephemeral PostgreSQL
    const [{ createHubApp }, { createDbPool }, { createModelGatewayPort, createModelsModule }] =
      await Promise.all([
        import(HUB_APP_PATH),
        import(HUB_DB_PATH),
        import(HUB_MODELS_PATH),
      ]);

    pool = createDbPool(HUB_TEST_DB_URL);
    const hubInstance = createHubApp({
      pool,
      config: {
        internalServiceToken: INTERNAL_TOKEN,
      },
      ports: {
        modelGateway: createModelGatewayPort({ pool }),
        proxyFetch: fetch,
      },
      extraModules: [createModelsModule()],
    });

    hubServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: hubInstance.app.fetch,
    });
    hubBaseUrl = `http://127.0.0.1:${hubServer.port}`;
  });

  afterAll(async () => {
    hubServer?.stop(true);
    upstreamServer?.stop(true);
    if (pool) {
      await pool.end();
    }
  });

  test.skipIf(!CAN_RUN_LIVE_HUB_SMOKE)(
    "runs full real-HTTP enterprise model flow across HubModelClient, Worker strategy, Computer gateway, budget exhaustion, and idempotent usage flush without mocking Hub",
    async () => {
      const { seedEnterpriseWithOwner, createSeededMember } = await import(HUB_BOOTSTRAP_PATH);
      const { MANDATORY_CLIENT_CAPABILITIES } = await import(
        resolve(HUB_ROOT, "packages/contracts/src/index.ts")
      );

      // Seed real enterprise + admin + employee in Hub DB
      const slug = `live-smoke-${Date.now()}`;
      const seeded = await seedEnterpriseWithOwner(pool!, {
        slug,
        displayName: "Live Smoke Corp",
        entryDomains: [`${slug}.hub.test`],
        ownerUsername: "admin_live",
        ownerPassword: "AdminPassword123!",
      });
      const emp = await createSeededMember(pool!, {
        enterpriseId: seeded.enterpriseId,
        username: "emp_live",
        displayName: "Employee Live",
        password: "EmpPassword123!",
      });

      // Login admin via real HTTP to configure provider, account, pricing, routes, and budget
      const loginRes = await fetch(`${hubBaseUrl}/api/auth/login`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-OutcomeGo-Client-Version": "1.2.0",
          "X-OutcomeGo-Client-Capabilities": [...MANDATORY_CLIENT_CAPABILITIES, "enterprise_collab_v1"].join(","),
        },
        body: JSON.stringify({
          enterpriseId: seeded.enterpriseId,
          username: "admin_live",
          password: "AdminPassword123!",
        }),
      });
      expect(loginRes.status).toBe(200);
      const adminToken = loginRes.headers.get("set-auth-token")!;
      expect(adminToken).toBeTruthy();

      const adminFetch = async (method: string, path: string, body?: unknown) => {
        const res = await fetch(`${hubBaseUrl}${path}`, {
          method,
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${adminToken}`,
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        const data = await res.json();
        return { res, data };
      };

      const prov = await adminFetch("POST", "/api/v1/admin/models/providers", {
        code: "live-upstream",
        displayName: "Live Upstream",
        providerType: "OPENAI_COMPATIBLE",
        baseUrl: upstreamBaseUrl,
        dataDestination: "ENTERPRISE_MANAGED",
        supportedCapabilities: [
          "chat",
          "image_gen",
          "image_edit",
          "transcription",
          "realtime_stt",
          "realtime_tts",
        ],
      });
      expect(prov.res.status).toBe(201);
      const providerId = (prov.data as { provider: { providerId: string } }).provider.providerId;

      const acc = await adminFetch("POST", "/api/v1/admin/models/accounts", {
        providerId,
        label: "Live GPU Key",
        apiKey: "sk-live-upstream-secret",
        quotaStatus: "NOT_APPLICABLE",
        allowedCapabilities: [
          "chat",
          "image_gen",
          "image_edit",
          "transcription",
          "realtime_stt",
          "realtime_tts",
        ],
        allowedDataDestinations: ["ENTERPRISE_MANAGED"],
      });
      expect(acc.res.status).toBe(201);
      const accountId = (acc.data as { account: { accountId: string } }).account.accountId;

      // Native Anthropic provider for `planning` + Native Google Gemini provider for `review`
      const antProv = await adminFetch("POST", "/api/v1/admin/models/providers", {
        code: "live-anthropic",
        displayName: "Live Native Anthropic",
        providerType: "ANTHROPIC",
        baseUrl: upstreamBaseUrl,
        dataDestination: "ENTERPRISE_MANAGED",
        supportedCapabilities: ["planning"],
      });
      expect(antProv.res.status).toBe(201);
      const antProvId = (antProv.data as { provider: { providerId: string } }).provider.providerId;
      const antAcc = await adminFetch("POST", "/api/v1/admin/models/accounts", {
        providerId: antProvId,
        label: "Live Anthropic Key",
        apiKey: "sk-live-ant-secret",
        quotaStatus: "NOT_APPLICABLE",
        allowedCapabilities: ["planning"],
        allowedDataDestinations: ["ENTERPRISE_MANAGED"],
      });
      expect(antAcc.res.status).toBe(201);
      const antAccountId = (antAcc.data as { account: { accountId: string } }).account.accountId;

      const googProv = await adminFetch("POST", "/api/v1/admin/models/providers", {
        code: "live-google",
        displayName: "Live Native Google",
        providerType: "GOOGLE",
        baseUrl: upstreamBaseUrl,
        dataDestination: "ENTERPRISE_MANAGED",
        supportedCapabilities: ["review"],
      });
      expect(googProv.res.status).toBe(201);
      const googProvId = (googProv.data as { provider: { providerId: string } }).provider.providerId;
      const googAcc = await adminFetch("POST", "/api/v1/admin/models/accounts", {
        providerId: googProvId,
        label: "Live Google Key",
        apiKey: "sk-live-goog-secret",
        quotaStatus: "NOT_APPLICABLE",
        allowedCapabilities: ["review"],
        allowedDataDestinations: ["ENTERPRISE_MANAGED"],
      });
      expect(googAcc.res.status).toBe(201);
      const googAccountId = (googAcc.data as { account: { accountId: string } }).account.accountId;

      // Pricing rate so Hub computes exact non-zero costMicros on settlement
      const pricing = await adminFetch("POST", "/api/v1/admin/models/pricing", {
        providerId,
        modelName: "gpt-4o-live",
        inputCostPer1mTokensMicros: 1_000_000,
        outputCostPer1mTokensMicros: 2_000_000,
        flatCostPerRequestMicros: 0,
        currency: "USD_MICROS",
      });
      expect(pricing.res.status).toBe(201);

      const imgPricing = await adminFetch("POST", "/api/v1/admin/models/pricing", {
        providerId,
        modelName: "gpt-image-live",
        inputCostPer1mTokensMicros: 0,
        outputCostPer1mTokensMicros: 0,
        flatCostPerRequestMicros: 4000,
        currency: "USD_MICROS",
      });
      expect(imgPricing.res.status).toBe(201);

      // Configure routes across all modalities & cross-protocol upstreams
      expect(
        (
          await adminFetch("PUT", "/api/v1/admin/models/routes/chat", {
            primaryAccountId: accountId,
            primaryModelName: "gpt-4o-live",
            enabled: true,
          })
        ).res.status,
      ).toBe(200);
      expect(
        (
          await adminFetch("PUT", "/api/v1/admin/models/routes/planning", {
            primaryAccountId: antAccountId,
            primaryModelName: "claude-sonnet-4-live",
            enabled: true,
          })
        ).res.status,
      ).toBe(200);
      expect(
        (
          await adminFetch("PUT", "/api/v1/admin/models/routes/review", {
            primaryAccountId: googAccountId,
            primaryModelName: "gemini-2.5-live",
            enabled: true,
          })
        ).res.status,
      ).toBe(200);
      expect(
        (
          await adminFetch("PUT", "/api/v1/admin/models/routes/image_gen", {
            primaryAccountId: accountId,
            primaryModelName: "gpt-image-live",
            enabled: true,
          })
        ).res.status,
      ).toBe(200);
      expect(
        (
          await adminFetch("PUT", "/api/v1/admin/models/routes/transcription", {
            primaryAccountId: accountId,
            primaryModelName: "whisper-live",
            enabled: true,
          })
        ).res.status,
      ).toBe(200);
      expect(
        (
          await adminFetch("PUT", "/api/v1/admin/models/routes/realtime_tts", {
            primaryAccountId: accountId,
            primaryModelName: "tts-1-live",
            enabled: true,
          })
        ).res.status,
      ).toBe(200);

      // Enterprise budget (generous for first phase)
      const entBudget = await adminFetch("POST", "/api/v1/admin/models/budgets", {
        scopeType: "ENTERPRISE",
        scopeId: seeded.enterpriseId,
        periodType: "MONTHLY",
        periodKey: CURRENT_MONTH,
        hardLimitMicros: 1_000_000,
        currency: "USD_MICROS",
      });
      expect(entBudget.res.status).toBe(201);

      const liveEnv: NodeJS.ProcessEnv = {
        OUTCOMEGO_SERVER_KIND: "enterprise_employee_instance",
        OUTCOMEGO_SPACE_MODE: "enterprise",
        OUTCOMEGO_ENTERPRISE_ID: seeded.enterpriseId,
        OUTCOMEGO_ENTERPRISE_OWNER_USER_ID: emp.memberId,
        OUTCOMEGO_HUB_URL: hubBaseUrl,
        OUTCOMEGO_HUB_INSTANCE_TOKEN: INTERNAL_TOKEN,
        OUTCOMEGO_INSTANCE_ID: "inst-live-smoke-1",
      };

      // ======================================================================
      // 1. Server HubModelClient.getWorkspacePolicy() -> REAL Hub HTTP
      // ======================================================================
      const hubClient = new HubModelClient({ env: () => liveEnv, fetchImpl: fetch });
      const serverPolicy = await hubClient.getWorkspacePolicy({ ownerUserId: emp.memberId });
      expect(serverPolicy.policyConfirmed).toBe(true);
      expect(serverPolicy.allowModelConfiguration).toBe(false);
      expect(serverPolicy.hideModelSettings).toBe(true);
      expect(serverPolicy.enabledCapabilities).toContain("chat");
      expect(serverPolicy.enabledCapabilities).toContain("background"); // inherited from chat!
      expect(serverPolicy.enabledCapabilities).toContain("image_gen");
      expect(serverPolicy.enabledCapabilities).toContain("transcription");

      // ======================================================================
      // 2. Worker fetchEnterpriseWorkspaceImagePolicy() -> REAL Hub HTTP
      // ======================================================================
      const workerImgPolicy = await fetchEnterpriseWorkspaceImagePolicy({
        enterpriseId: seeded.enterpriseId,
        ownerUserId: emp.memberId,
        env: liveEnv,
        fetchImpl: fetch,
      });
      expect(workerImgPolicy.policyConfirmed).toBe(true);
      expect(workerImgPolicy.enabledCapabilities).toContain("image_gen");

      // ======================================================================
      // 3. Worker authorize -> Computer Pi SSE streaming (lease-only auth, NO internal token!)
      // ======================================================================
      const workerStrategy = new EnterpriseHubModelResolutionStrategy(liveEnv, { fetchImpl: fetch });
      const runPlan = await workerStrategy.resolveRun(
        {
          globalInference: { providerId: "openai", modelId: "gpt-5", reasoning: "medium" },
          checkAvailability: async () => {
            throw new Error("Must never check personal availability in enterprise mode");
          },
        },
        {
          spaceId: seeded.enterpriseId,
          enterpriseId: seeded.enterpriseId,
          ownerUserId: emp.memberId,
          botId: "bot-live-1",
          ownershipEpoch: 1,
          runId: "run-live-1",
        },
      );
      expect(runPlan.mode).toBe("enterprise");
      expect(runPlan.enterprisePolicy.invocationHandle).toMatch(/^lease_/);

      // Computer sandbox has NO OUTCOMEGO_HUB_INSTANCE_TOKEN; uses only the scoped lease!
      const computerGateway = new ModelExecutionGateway({
        env: { OUTCOMEGO_SPACE_MODE: "enterprise" },
        fetchImpl: fetch,
      });
      const piDescriptor = computerGateway.buildEnterprisePiModel(runPlan.enterprisePolicy, "chat");
      expect(piDescriptor.model.baseUrl).toBe(`${hubBaseUrl}/api/v1/models/gateway/v1`);

      const sseRes = await fetch(`${piDescriptor.model.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(piDescriptor.model.headers ?? {}),
        },
        body: JSON.stringify({
          model: piDescriptor.model.id,
          stream: true,
          messages: [{ role: "user", content: "Say hello via live Hub SSE" }],
        }),
      });
      expect(sseRes.status).toBe(200);
      const sseText = await sseRes.text();
      expect(sseText).toContain("Live ");
      expect(sseText).toContain("Hub SSE!");
      expect(sseText).toContain("enterprise:chat");
      expect(sseText).not.toContain("gpt-4o-live");

      // Verify Hub Postgres ledger settled exact tokens & computed costMicros = (150*1000 + 50*2000)/1000 = 250
      const piLedger = await pool!.query<{
        usage_status: string;
        ledger_state: string;
        input_tokens: string;
        output_tokens: string;
        cost_micros: string;
      }>(
        `SELECT usage_status, ledger_state, input_tokens, output_tokens, cost_micros
         FROM usage_ledger_entries
         WHERE enterprise_id = $1 AND invocation_id = $2`,
        [seeded.enterpriseId, runPlan.invocationEnvelope.invocationId],
      );
      expect(piLedger.rows).toHaveLength(1);
      expect(piLedger.rows[0]).toMatchObject({
        usage_status: "known",
        ledger_state: "VERIFIED",
        input_tokens: "150",
        output_tokens: "50",
        cost_micros: "250",
      });

      // ======================================================================
      // 4. Server HubModelClient non-streaming inference (inherited `background` slot)
      // ======================================================================
      const bgAuth = await hubClient.authorizeInvocation({
        invocationId: `inv-bg-${Date.now()}`,
        spaceMode: "enterprise",
        spaceId: seeded.enterpriseId,
        ownerUserId: emp.memberId,
        botId: null,
        ownershipEpoch: 0,
        runId: null,
        capability: "background",
        runtimeEngine: "pi",
        costBearer: { enterpriseId: seeded.enterpriseId },
        sideEffectPending: false,
        modelSourceMode: "hub_managed",
      });
      const bgResult = await hubClient.executeAuthorizedInference(bgAuth, {
        kind: "summary",
        instructions: "Summarize concisely",
        prompt: "Enterprise live smoke test",
      });
      expect(bgResult.text).toBe("Verified enterprise inference via real Hub");
      expect(bgResult.usage).toMatchObject({
        status: "known",
        inputTokens: 80,
        outputTokens: 40,
      });

      // ======================================================================
      // 5. Computer ModelExecutionGateway.executeImageGeneration() -> REAL Hub `/v1/images/generations`
      // ======================================================================
      const imgAuth = await hubClient.authorizeInvocation({
        invocationId: `inv-img-${Date.now()}`,
        spaceMode: "enterprise",
        spaceId: seeded.enterpriseId,
        ownerUserId: emp.memberId,
        botId: null,
        ownershipEpoch: 0,
        runId: null,
        capability: "image_gen",
        runtimeEngine: "pi",
        costBearer: { enterpriseId: seeded.enterpriseId },
        sideEffectPending: false,
        modelSourceMode: "hub_managed",
      });
      const imgResult = await computerGateway.executeImageGeneration({
        invocationId: imgAuth.invocationId,
        mode: "generate",
        prompt: "A minimal blueprint icon",
        enterprisePolicy: {
          spaceMode: "enterprise",
          spaceId: seeded.enterpriseId,
          enterpriseId: seeded.enterpriseId,
          ownerUserId: emp.memberId,
          ownershipEpoch: 1,
          modelSourceMode: "hub_managed",
          hubGatewayUrl: imgAuth.gatewayUrl,
          hubRouteHandle: imgAuth.handle,
          invocationHandle: imgAuth.handle,
          invocationToken: imgAuth.invocationToken,
          invocationId: imgAuth.invocationId,
          costBearer: { enterpriseId: seeded.enterpriseId },
        },
        personalExecute: async () => {
          throw new Error("Must never run personal image generation in enterprise mode");
        },
      });
      expect(imgResult.mimeType).toBe("image/png");
      expect(Buffer.from(imgResult.bytes).toString("utf8")).toBe("live-hub-png-bytes");

      // 5b. Computer ModelExecutionGateway image_edit multipart -> REAL Hub `/v1/images/edits` (inherits image_gen route!)
      const imgEditAuth = await hubClient.authorizeInvocation({
        invocationId: `inv-img-edit-${Date.now()}`,
        spaceMode: "enterprise",
        spaceId: seeded.enterpriseId,
        ownerUserId: emp.memberId,
        botId: null,
        ownershipEpoch: 0,
        runId: null,
        capability: "image_edit",
        runtimeEngine: "pi",
        costBearer: { enterpriseId: seeded.enterpriseId },
        sideEffectPending: false,
        modelSourceMode: "hub_managed",
      });
      const imgEditResult = await computerGateway.executeImageGeneration({
        invocationId: imgEditAuth.invocationId,
        mode: "edit",
        prompt: "Add soft sunset lighting",
        images: [{ bytes: new Uint8Array([9, 8, 7]), mimeType: "image/png" }],
        enterprisePolicy: {
          spaceMode: "enterprise",
          spaceId: seeded.enterpriseId,
          enterpriseId: seeded.enterpriseId,
          ownerUserId: emp.memberId,
          ownershipEpoch: 1,
          modelSourceMode: "hub_managed",
          hubGatewayUrl: imgEditAuth.gatewayUrl,
          hubRouteHandle: imgEditAuth.handle,
          invocationHandle: imgEditAuth.handle,
          invocationToken: imgEditAuth.invocationToken,
          invocationId: imgEditAuth.invocationId,
          costBearer: { enterpriseId: seeded.enterpriseId },
        },
        personalExecute: async () => {
          throw new Error("never");
        },
      });
      expect(imgEditResult.mimeType).toBe("image/png");
      expect(Buffer.from(imgEditResult.bytes).toString("utf8")).toBe("live-edited-png-bytes");

      // 5c. Computer ModelExecutionGateway image_gen URL fallback (when upstream returns data[0].url)
      const imgUrlAuth = await hubClient.authorizeInvocation({
        invocationId: `inv-img-url-${Date.now()}`,
        spaceMode: "enterprise",
        spaceId: seeded.enterpriseId,
        ownerUserId: emp.memberId,
        botId: null,
        ownershipEpoch: 0,
        runId: null,
        capability: "image_gen",
        runtimeEngine: "pi",
        costBearer: { enterpriseId: seeded.enterpriseId },
        sideEffectPending: false,
        modelSourceMode: "hub_managed",
      });
      const imgUrlResult = await computerGateway.executeImageGeneration({
        invocationId: imgUrlAuth.invocationId,
        mode: "generate",
        prompt: "[RETURN_URL] Generate icon",
        enterprisePolicy: {
          spaceMode: "enterprise",
          spaceId: seeded.enterpriseId,
          enterpriseId: seeded.enterpriseId,
          ownerUserId: emp.memberId,
          ownershipEpoch: 1,
          modelSourceMode: "hub_managed",
          hubGatewayUrl: imgUrlAuth.gatewayUrl,
          hubRouteHandle: imgUrlAuth.handle,
          invocationHandle: imgUrlAuth.handle,
          invocationToken: imgUrlAuth.invocationToken,
          invocationId: imgUrlAuth.invocationId,
          costBearer: { enterpriseId: seeded.enterpriseId },
        },
        personalExecute: async () => {
          throw new Error("never");
        },
      });
      expect(Buffer.from(imgUrlResult.bytes).toString("utf8")).toBe("downloaded-url-png-bytes");

      // 5d. Cross-protocol Hub translation: HubModelClient -> Native Anthropic (`planning`) & Native Google Gemini (`review`)
      const antAuth = await hubClient.authorizeInvocation({
        invocationId: `inv-ant-${Date.now()}`,
        spaceMode: "enterprise",
        spaceId: seeded.enterpriseId,
        ownerUserId: emp.memberId,
        botId: null,
        ownershipEpoch: 0,
        runId: null,
        capability: "planning",
        runtimeEngine: "pi",
        costBearer: { enterpriseId: seeded.enterpriseId },
        sideEffectPending: false,
        modelSourceMode: "hub_managed",
      });
      const antRes = await hubClient.executeAuthorizedInference(antAuth, {
        kind: "planning",
        instructions: "Plan steps",
        prompt: "Build roadmap",
      });
      expect(antRes.text).toBe("Hello from Native Anthropic via Hub");
      expect(antRes.usage).toMatchObject({ status: "known", inputTokens: 60, outputTokens: 25 });

      const googAuth = await hubClient.authorizeInvocation({
        invocationId: `inv-goog-${Date.now()}`,
        spaceMode: "enterprise",
        spaceId: seeded.enterpriseId,
        ownerUserId: emp.memberId,
        botId: null,
        ownershipEpoch: 0,
        runId: null,
        capability: "review",
        runtimeEngine: "pi",
        costBearer: { enterpriseId: seeded.enterpriseId },
        sideEffectPending: false,
        modelSourceMode: "hub_managed",
      });
      const googRes = await hubClient.executeAuthorizedInference(googAuth, {
        kind: "review",
        instructions: "Review carefully",
        prompt: "Check draft",
      });
      expect(googRes.text).toBe("Hello from Native Gemini via Hub");
      expect(googRes.usage).toMatchObject({ status: "known", inputTokens: 45, outputTokens: 15 });

      // 6b. Multi-turn Realtime Voice (2 STT turns + 2-sentence TTS) -> REAL Hub `/v1/audio/*` with per-turn lease minting
      const mintVoiceHeaders = async (capability: "realtime_stt" | "realtime_tts", signal?: AbortSignal) => {
        const auth = await hubClient.authorizeInvocation(
          {
            invocationId: `inv-${capability}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            spaceMode: "enterprise",
            spaceId: seeded.enterpriseId,
            ownerUserId: emp.memberId,
            botId: "bot-live-1",
            ownershipEpoch: 1,
            runId: null,
            capability,
            runtimeEngine: "pi",
            costBearer: { enterpriseId: seeded.enterpriseId },
            sideEffectPending: false,
            modelSourceMode: "hub_managed",
          },
          { signal },
        );
        return {
          Authorization: `Bearer ${auth.invocationToken}`,
          "X-Hub-Execution-Lease": auth.handle,
          "X-OutcomeGo-Capability-Slot": capability,
          "X-OutcomeGo-Invocation-Id": auth.invocationId,
          "X-OutcomeGo-Enterprise-Id": seeded.enterpriseId,
          "X-OutcomeGo-Member-Id": emp.memberId,
        };
      };

      const sttFactory = new CompatibleVoiceSttFactory({
        kind: "compatible",
        baseUrl: `${hubBaseUrl}/api/v1/models/gateway/v1`,
        model: "realtime_stt",
        language: "zh-CN",
        fetchImpl: fetch,
        resolveRequestHeaders: (sig) => mintVoiceHeaders("realtime_stt", sig),
      });
      // Two consecutive utterances in the same call — both must mint fresh leases and succeed!
      for (let turn = 1; turn <= 2; turn++) {
        const stt = await sttFactory.open({ language: "zh-CN" });
        await stt.pushPcm(new Int16Array(320));
        const sttRes = await stt.finish();
        expect(sttRes?.text).toBe("Transcribed via live Hub gateway");
      }

      const ttsFactory = new CompatibleVoiceTtsFactory({
        kind: "compatible",
        baseUrl: `${hubBaseUrl}/api/v1/models/gateway/v1`,
        model: "realtime_tts",
        voice: "default",
        format: "pcm",
        fetchImpl: fetch,
        resolveRequestHeaders: (sig) => mintVoiceHeaders("realtime_tts", sig),
      });
      const tts = await ttsFactory.open({ language: "zh-CN", voice: "default" });
      await tts.writeText("First sentence. Second sentence.");
      await tts.end();
      let totalPcmBytes = 0;
      for await (const chunk of tts.audio) {
        totalPcmBytes += chunk.byteLength;
      }
      expect(totalPcmBytes).toBe(960); // 2 sentences * 480 bytes PCM each!

      // ======================================================================
      // 6. Server HubModelClient.executeAuthorizedTranscription() -> REAL Hub `/v1/audio/transcriptions`
      // ======================================================================
      const sttAuth = await hubClient.authorizeInvocation({
        invocationId: `inv-transcribe-${Date.now()}`,
        spaceMode: "enterprise",
        spaceId: seeded.enterpriseId,
        ownerUserId: emp.memberId,
        botId: null,
        ownershipEpoch: 0,
        runId: null,
        capability: "transcription",
        runtimeEngine: "pi",
        costBearer: { enterpriseId: seeded.enterpriseId },
        sideEffectPending: false,
        modelSourceMode: "hub_managed",
      });
      const transcript = await hubClient.executeAuthorizedTranscription(sttAuth, {
        audioBytes: new Uint8Array([1, 2, 3, 4]),
        mimeType: "audio/mpeg",
        extension: "mp3",
      });
      expect(transcript).toEqual({
        text: "Transcribed via live Hub gateway",
        audioSeconds: 3.2,
      });

      // ======================================================================
      // 7. Worker flushPendingReportsToHub() for already-settled invocation -> idempotent, preserves Hub costMicros
      // ======================================================================
      let markedCount = 0;
      const flushResult = await flushPendingReportsToHub(
        {
          modelUsageRecord: {
            findMany: async () => [
              {
                invocationId: runPlan.invocationEnvelope.invocationId,
                spaceMode: "enterprise",
                spaceId: seeded.enterpriseId,
                ownerUserId: emp.memberId,
                botId: "bot-live-1",
                ownershipEpoch: 1,
                runId: "run-live-1",
                capability: "chat",
                runtimeEngine: "pi",
                adapterId: null,
                usageStatus: "known",
                inputTokens: 150,
                cachedInputTokens: 0,
                outputTokens: 50,
                reasoningTokens: 0,
                mediaUnits: null,
                costBearer: { enterpriseId: seeded.enterpriseId },
                sideEffectPending: false,
                occurredAt: new Date(),
              },
            ],
            updateMany: async () => {
              markedCount += 1;
              return { count: 1 };
            },
          },
        } as never,
        { env: liveEnv, fetchImpl: fetch },
      );
      expect(flushResult).toEqual({ attempted: 1, reported: 1 });
      expect(markedCount).toBe(1);

      const piLedgerAfterFlush = await pool!.query<{ cost_micros: string }>(
        `SELECT cost_micros FROM usage_ledger_entries
         WHERE enterprise_id = $1 AND invocation_id = $2`,
        [seeded.enterpriseId, runPlan.invocationEnvelope.invocationId],
      );
      expect(piLedgerAfterFlush.rows[0]?.cost_micros).toBe("250");

      // ======================================================================
      // 8. Real Budget Exhaustion -> BOTH Server & Worker classify exact `budget_exhausted`
      // ======================================================================
      const exhaustedMemberBudget = await adminFetch("POST", "/api/v1/admin/models/budgets", {
        scopeType: "MEMBER",
        scopeId: emp.memberId,
        periodType: "MONTHLY",
        periodKey: CURRENT_MONTH,
        hardLimitMicros: 100, // already below estimatedCostMicros (default 1000 / min 1)
        currency: "USD_MICROS",
      });
      expect(exhaustedMemberBudget.res.status).toBe(201);
      await pool!.query(
        `UPDATE budget_policies SET spent_micros = 100
         WHERE enterprise_id = $1 AND scope_type = 'MEMBER' AND scope_id = $2`,
        [seeded.enterpriseId, emp.memberId],
      );

      await expect(
        hubClient.authorizeInvocation({
          invocationId: `inv-budget-denied-srv-${Date.now()}`,
          spaceMode: "enterprise",
          spaceId: seeded.enterpriseId,
          ownerUserId: emp.memberId,
          botId: null,
          ownershipEpoch: 0,
          runId: null,
          capability: "chat",
          runtimeEngine: "pi",
          costBearer: { enterpriseId: seeded.enterpriseId },
          sideEffectPending: false,
          modelSourceMode: "hub_managed",
        }),
      ).rejects.toMatchObject({ status: 402, code: "budget_exhausted" });

      await expect(
        workerStrategy.resolveRun(
          {
            globalInference: { providerId: "openai", modelId: "gpt-5", reasoning: "medium" },
            checkAvailability: async () => ({ available: true }),
          },
          {
            spaceId: seeded.enterpriseId,
            enterpriseId: seeded.enterpriseId,
            ownerUserId: emp.memberId,
            botId: "bot-live-1",
            ownershipEpoch: 1,
            runId: "run-budget-denied",
          },
        ),
      ).rejects.toMatchObject({ code: "budget_exhausted", status: 402 });

      // Confirm upstream received real Hub-decrypted API keys and real model names across all protocols
      expect(upstreamRequests.map((r) => `${r.path}:${r.model}:${r.auth}`)).toEqual([
        "/v1/chat/completions:gpt-4o-live:Bearer sk-live-upstream-secret",
        "/v1/chat/completions:gpt-4o-live:Bearer sk-live-upstream-secret",
        "/v1/images/generations:gpt-image-live:Bearer sk-live-upstream-secret",
        "/v1/images/edits:gpt-image-live:Bearer sk-live-upstream-secret",
        "/v1/images/generations:gpt-image-live:Bearer sk-live-upstream-secret",
        "/v1/messages:claude-sonnet-4-live:sk-live-ant-secret",
        "/v1beta/models/gemini-2.5-live:generateContent:gemini-2.5-live:sk-live-goog-secret",
        "/v1/audio/transcriptions:whisper-live:Bearer sk-live-upstream-secret",
        "/v1/audio/transcriptions:whisper-live:Bearer sk-live-upstream-secret",
        "/v1/audio/speech:tts-1-live:Bearer sk-live-upstream-secret",
        "/v1/audio/speech:tts-1-live:Bearer sk-live-upstream-secret",
        "/v1/audio/transcriptions:whisper-live:Bearer sk-live-upstream-secret",
      ]);
    },
  );
});
