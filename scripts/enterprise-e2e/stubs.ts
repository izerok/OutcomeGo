export interface VirtualComputerState {
  id: string;
  label: string;
  online: boolean;
  controlTokenEpoch: number;
  drainedCount: number;
  wipedCount: number;
  wipedBotIds: string[];
  deletedStores: string[];
  agentStores: Map<string, Record<string, unknown>>;
  lastEpochHeader: string | null;
}

export interface MockComputerStub {
  server: ReturnType<typeof Bun.serve>;
  baseUrl: string;
  normalUrl: string;
  financeUrl: string;
  financeReplacementUrl: string;
  computers: Record<string, VirtualComputerState>;
  setOnline(key: string, online: boolean): void;
  close(): void;
}

/**
 * Local controllable Mock Computer HTTP server supporting multiple logical computers
 * via path prefixes (`/computers/normal`, `/computers/finance`, `/computers/finance-v2`)
 * as well as root paths mapped to the normal computer.
 */
export function startMockComputerStub(controlToken: string): MockComputerStub {
  const makeState = (id: string, label: string): VirtualComputerState => ({
    id,
    label,
    online: true,
    controlTokenEpoch: 1,
    drainedCount: 0,
    wipedCount: 0,
    wipedBotIds: [],
    deletedStores: [],
    agentStores: new Map(),
    lastEpochHeader: null,
  });

  const computers: Record<string, VirtualComputerState> = {
    normal: makeState("comp-normal", "Default Cloud Computer"),
    finance: makeState("comp-finance", "Finance Dedicated Computer"),
    "finance-v2": makeState("comp-finance-v2", "Finance Dedicated Computer V2"),
  };

  const resolveComputerAndSubpath = (
    pathname: string
  ): { state: VirtualComputerState; subpath: string } => {
    const prefixed = pathname.match(/^\/computers\/([^/]+)(\/.*)?$/);
    if (prefixed?.[1] && computers[prefixed[1]]) {
      return {
        state: computers[prefixed[1]]!,
        subpath: prefixed[2] || "/",
      };
    }
    return { state: computers.normal!, subpath: pathname };
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const { state, subpath } = resolveComputerAndSubpath(url.pathname);

      if (!state.online) {
        return Response.json(
          { error: { code: "computer_offline", message: `${state.label} is offline` } },
          { status: 503 }
        );
      }

      if (subpath === "/health" && request.method === "GET") {
        return Response.json({
          status: "ready",
          computerId: state.id,
          inferenceReady: true,
          inferenceAuthenticated: true,
          controlTokenEpoch: state.controlTokenEpoch,
        });
      }

      const authHeader = request.headers.get("authorization") ?? "";
      const token = authHeader.replace(/^Bearer\s+/i, "").trim();
      if (controlToken && token && token !== controlToken) {
        return Response.json({ error: { code: "unauthorized" } }, { status: 401 });
      }

      const epochHeader = request.headers.get("x-outcomego-control-epoch");
      if (epochHeader !== null) {
        state.lastEpochHeader = epochHeader;
        const parsedEpoch = Number(epochHeader);
        if (Number.isInteger(parsedEpoch) && parsedEpoch < state.controlTokenEpoch) {
          return Response.json(
            {
              error: {
                code: "control_epoch_stale",
                message: `Stale controlTokenEpoch ${parsedEpoch} < ${state.controlTokenEpoch}`,
              },
            },
            { status: 409 }
          );
        }
      }

      if (subpath === "/v1/inference/providers" && request.method === "GET") {
        return Response.json({
          providers: [
            {
              id: "mock-openai",
              name: "Mock Personal OpenAI",
              authTypes: ["api_key"],
              authenticated: true,
              models: [
                {
                  id: "mock-personal-gpt",
                  name: "Mock Personal GPT",
                  reasoningLevels: ["low", "medium", "high"],
                },
              ],
            },
          ],
          models: [
            {
              providerId: "mock-openai",
              id: "mock-personal-gpt",
              name: "Mock Personal GPT",
              reasoningLevels: ["low", "medium", "high"],
            },
          ],
          presets: [
            {
              id: "mock-preset",
              name: "Mock Preset",
              baseUrl: "http://127.0.0.1/mock",
            },
          ],
        });
      }

      if (subpath === "/v1/inference/settings/verify" && request.method === "POST") {
        return Response.json({ ok: true, valid: true });
      }

      if (subpath === "/v1/image-generation/providers" && request.method === "GET") {
        return Response.json({ providers: [] });
      }

      if (subpath === "/v1/agent-stores" && request.method === "GET") {
        return Response.json({
          agents: [...state.agentStores.values()],
          revision: `rev-${state.agentStores.size}`,
        });
      }

      if (subpath === "/v1/agent-stores/reconcile" && request.method === "POST") {
        const body = (await request.json().catch(() => ({}))) as {
          agents?: Array<Record<string, unknown>>;
        };
        for (const agent of body.agents ?? []) {
          if (typeof agent.id === "string") {
            state.agentStores.set(agent.id, { ...agent, hasStore: true });
          }
        }
        return Response.json({
          agents: [...state.agentStores.values()],
          revision: `rev-${state.agentStores.size}`,
        });
      }

      const storeMatch = subpath.match(/^\/v1\/agent-stores\/([^/]+)$/);
      if (storeMatch?.[1]) {
        const botId = decodeURIComponent(storeMatch[1]);
        if (request.method === "PUT" || request.method === "POST") {
          const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
          state.agentStores.set(botId, { id: botId, ...body, hasStore: true });
          return Response.json({ ok: true, id: botId, hasStore: true });
        }
        if (request.method === "DELETE") {
          state.agentStores.delete(botId);
          state.deletedStores.push(botId);
          return Response.json({ ok: true, deleted: true, id: botId });
        }
        if (request.method === "GET") {
          const existing = state.agentStores.get(botId);
          if (!existing) return Response.json({ error: "not_found" }, { status: 404 });
          return Response.json(existing);
        }
      }

      if (subpath === "/v1/runtime/drain" && request.method === "POST") {
        const body = (await request.json().catch(() => ({}))) as {
          controlTokenEpoch?: number;
        };
        state.drainedCount += 1;
        if (typeof body.controlTokenEpoch === "number" && body.controlTokenEpoch > state.controlTokenEpoch) {
          state.controlTokenEpoch = body.controlTokenEpoch;
        }
        return Response.json({
          status: "drained",
          controlTokenEpoch: state.controlTokenEpoch,
          cancelledRunIds: [],
          pendingVerificationRunIds: [],
          releasedScreenSessions: 1,
        });
      }

      if (subpath === "/v1/runtime/wipe-user-state" && request.method === "POST") {
        const body = (await request.json().catch(() => ({}))) as {
          controlTokenEpoch?: number;
          botIds?: string[];
          mode?: string;
        };
        state.wipedCount += 1;
        if (typeof body.controlTokenEpoch === "number" && body.controlTokenEpoch > state.controlTokenEpoch) {
          state.controlTokenEpoch = body.controlTokenEpoch;
        }
        const cleared = Array.isArray(body.botIds)
          ? body.botIds
          : [...state.agentStores.keys()];
        for (const id of cleared) {
          state.agentStores.delete(id);
          state.wipedBotIds.push(id);
        }
        return Response.json({
          wiped: true,
          controlTokenEpoch: state.controlTokenEpoch,
          clearedBotIds: cleared,
          clearedBrowserProfiles: true,
        });
      }

      if (subpath.startsWith("/v1/turns/") && subpath.endsWith("/cancel") && request.method === "POST") {
        return Response.json({ cancelled: true });
      }

      if (subpath.startsWith("/v1/bots/") && subpath.includes("/background-shells/stop")) {
        return Response.json({ stopped: true });
      }

      return Response.json({ ok: true, subpath, computerId: state.id });
    },
  });

  const baseUrl = `http://127.0.0.1:${server.port}`;
  return {
    server,
    baseUrl,
    normalUrl: `${baseUrl}/computers/normal`,
    financeUrl: `${baseUrl}/computers/finance`,
    financeReplacementUrl: `${baseUrl}/computers/finance-v2`,
    computers,
    setOnline(key: string, online: boolean) {
      if (computers[key]) {
        computers[key]!.online = online;
      }
    },
    close() {
      server.stop(true);
    },
  };
}

export interface MockLlmUpstreamStub {
  server: ReturnType<typeof Bun.serve>;
  baseUrl: string;
  mode: "ok" | "rate_limited" | "exhausted";
  callCount: number;
  setMode(mode: "ok" | "rate_limited" | "exhausted"): void;
  close(): void;
}

export function startMockLlmUpstreamStub(): MockLlmUpstreamStub {
  const stub: Omit<MockLlmUpstreamStub, "server" | "baseUrl"> = {
    mode: "ok",
    callCount: 0,
    setMode(mode) {
      this.mode = mode;
    },
    close() {
      server.stop(true);
    },
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/health") {
        return Response.json({ status: "ok", mode: stub.mode });
      }
      stub.callCount += 1;
      if (stub.mode === "rate_limited") {
        return Response.json(
          { error: { code: "rate_limit_exceeded", message: "Upstream rate limit" } },
          { status: 429, headers: { "retry-after": "1" } }
        );
      }
      if (stub.mode === "exhausted") {
        return Response.json(
          { error: { code: "insufficient_quota", message: "Upstream account quota exhausted" } },
          { status: 402 }
        );
      }
      return Response.json({
        id: `cmpl-mock-${stub.callCount}`,
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content: "Mock enterprise response" } }],
        usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
      });
    },
  });

  return {
    ...stub,
    server,
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
  };
}

export interface MockAcpStub {
  server: ReturnType<typeof Bun.serve>;
  baseUrl: string;
  close(): void;
}

export function startMockAcpStub(): MockAcpStub {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/acp/class-a/info") {
        return Response.json({
          runtimeId: "acp-personal-sub-a",
          modelSourceMode: "personal_subscription",
          requiresPersonalLogin: true,
          meterable: true,
        });
      }
      if (url.pathname === "/acp/class-b/info") {
        return Response.json({
          runtimeId: "acp-enterprise-managed-b",
          modelSourceMode: "hub_managed",
          requiresPersonalLogin: false,
          meterable: true,
        });
      }
      return Response.json({ ok: true });
    },
  });

  return {
    server,
    baseUrl: `http://127.0.0.1:${server.port}`,
    close() {
      server.stop(true);
    },
  };
}
