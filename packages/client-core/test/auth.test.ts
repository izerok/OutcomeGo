import { describe, expect, test } from "bun:test";
import {
  assessOutcomeGoAuthSession,
  authHeadersForUrl,
  createAuthSnapshotStore,
  createOutcomeGoAuthClient,
  parseAuthUser,
} from "../src/auth";

describe("shared authentication protocol", () => {
  test("signs in with the canonical request and parses the owner", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const client = createOutcomeGoAuthClient({
      baseUrl: "https://outcomego.test/",
      fetch: async (input, init) => {
        requests.push({ url: String(input), init });
        return Response.json(
          {
            user: {
              id: "owner-1",
              name: " Owner ",
              email: "owner@openteam.invalid",
              username: " owner ",
              image: null,
            },
          },
          { headers: { "set-auth-token": "session-token" } }
        );
      },
    });

    const result = await client.signIn("  owner  ", "secret");

    const request = requests[0];
    expect(request?.url).toBe("https://outcomego.test/api/auth/login");
    expect(request?.init?.method).toBe("POST");
    expect(new Headers(request?.init?.headers).get("content-type")).toBe("application/json");
    expect(JSON.parse(String(request?.init?.body))).toEqual({
      username: "owner",
      password: "secret",
      rememberMe: true,
    });
    expect(result).toEqual({
      token: "session-token",
      user: {
        id: "owner-1",
        name: "Owner",
        email: "owner@openteam.invalid",
        username: "owner",
        image: null,
      },
    });
  });

  test("fails closed for unknown auth modes and rejects invalid sessions", async () => {
    const responses = [
      Response.json({ mode: "off" }),
      Response.json({ session: { id: "session" }, user: { id: "missing-name" } }),
    ];
    const client = createOutcomeGoAuthClient({
      baseUrl: "https://outcomego.test",
      fetch: async () => responses.shift() as Response,
    });

    expect(await client.discoverMode()).toBe("required");
    expect(await client.getSession("session-token")).toBeNull();
  });

  test("rejects a reachable website that does not expose the OutcomeGo auth protocol", async () => {
    const client = createOutcomeGoAuthClient({
      baseUrl: "https://example.test",
      fetch: async () => new Response("Not found", { status: 404 }),
    });

    await expect(client.validateServer()).rejects.toMatchObject({
      code: "invalid_server",
      status: 404,
    });
  });

  test("treats a development proxy upstream failure as an unavailable server", async () => {
    const client = createOutcomeGoAuthClient({
      baseUrl: "http://127.0.0.1:5173",
      fetch: async () => new Response("Proxy upstream unavailable", { status: 500 }),
    });

    await expect(client.validateServer()).rejects.toMatchObject({
      code: "offline",
      status: 500,
    });
  });

  test("reports an answer cut off partway as a dropped connection, not a different server", async () => {
    const cutOff = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"mode":"requ'));
            controller.error(new TypeError("network error"));
          },
        })
      );
    const client = createOutcomeGoAuthClient({
      baseUrl: "https://outcomego.test",
      fetch: async () => cutOff(),
    });

    await expect(client.validateServer()).rejects.toMatchObject({
      code: "offline",
      message: "The connection dropped while checking this server. Try again.",
    });
    // Discovery keeps failing closed instead of throwing.
    expect(await client.discoverMode()).toBe("required");
  });

  test("still rejects a server whose complete answer isn't OutcomeGo's", async () => {
    const client = createOutcomeGoAuthClient({
      baseUrl: "https://example.test",
      fetch: async () => new Response("<html>Welcome</html>"),
    });

    await expect(client.validateServer()).rejects.toMatchObject({ code: "invalid_server" });
  });

  test("surfaces the server's nested authentication error", async () => {
    const client = createOutcomeGoAuthClient({
      baseUrl: "https://outcomego.test",
      fetch: async () =>
        Response.json({ error: { message: "Wrong username or password" } }, { status: 401 }),
    });

    await expect(client.signIn("owner", "wrong")).rejects.toThrow("Wrong username or password");
  });

  test("only attaches a bearer to same-origin API resources", () => {
    expect(authHeadersForUrl("https://outcomego.test", "token", "/api/v0/assets/1")).toEqual({
      authorization: "Bearer token",
    });
    expect(
      authHeadersForUrl("https://outcomego.test", "token", "https://evil.test/api/v0/assets/1")
    ).toBeUndefined();
    expect(authHeadersForUrl("https://outcomego.test", "token", "/public/file")).toBeUndefined();
  });

  test("shares one observable auth snapshot vocabulary across platforms", () => {
    const store = createAuthSnapshotStore({
      status: "checking",
      mode: "required",
      connection: "unknown",
      error: null,
      user: null,
    });
    let changes = 0;
    const unsubscribe = store.subscribe(() => {
      changes += 1;
    });
    store.publish({
      status: "signed-out",
      mode: "required",
      connection: "offline",
      error: null,
      user: null,
    });
    unsubscribe();
    expect(changes).toBe(1);
    expect(store.getSnapshot().connection).toBe("offline");
    expect(parseAuthUser(null)).toBeNull();
  });

  test("accepts username-only accounts without an email or display name", () => {
    expect(parseAuthUser({ id: "owner", username: " raghav " })).toEqual({
      id: "owner",
      username: "raghav",
      name: "raghav",
      email: "",
      image: null,
    });
  });

  test("shares required-session validation and secure-storage outcomes", async () => {
    const client = createOutcomeGoAuthClient({
      baseUrl: "https://outcomego.test",
      fetch: async (input) =>
        String(input).endsWith("/api/auth/config")
          ? Response.json({ mode: "required" })
          : Response.json({
              session: { id: "session-1" },
              user: {
                id: "owner-1",
                name: "Owner",
                email: "owner@openteam.invalid",
              },
            }),
    });

    const assessment = await assessOutcomeGoAuthSession({
      client,
      loadToken: async () => "session-token",
    });

    expect(assessment).toMatchObject({
      status: "authenticated",
      mode: "required",
      connection: "online",
      observedMode: "required",
      clearCredentials: false,
    });
    expect(assessment.user?.id).toBe("owner-1");
  });

  test("keeps the credential when session lookup hits a server or proxy error", async () => {
    for (const status of [500, 502, 503, 504]) {
      const client = createOutcomeGoAuthClient({
        baseUrl: "https://outcomego.test",
        fetch: async (input) =>
          String(input).endsWith("/api/auth/config")
            ? Response.json({ mode: "required" })
            : new Response("Bad gateway", { status }),
      });

      await expect(client.getSession("session-token")).rejects.toMatchObject({
        code: "offline",
        status,
      });
      const assessment = await assessOutcomeGoAuthSession({
        client,
        loadToken: async () => "session-token",
      });
      expect(assessment).toMatchObject({
        status: "authenticated",
        connection: "offline",
        clearCredentials: false,
      });
    }
  });

  test("clears the credential when the server rejects the session", async () => {
    const client = createOutcomeGoAuthClient({
      baseUrl: "https://outcomego.test",
      fetch: async (input) =>
        String(input).endsWith("/api/auth/config")
          ? Response.json({ mode: "required" })
          : new Response("Unauthorized", { status: 401 }),
    });

    expect(await client.getSession("session-token")).toBeNull();
    expect(
      await assessOutcomeGoAuthSession({ client, loadToken: async () => "session-token" })
    ).toMatchObject({ status: "signed-out", clearCredentials: true });
  });

  test("only trusts an explicitly cached disabled mode during offline discovery", async () => {
    const client = createOutcomeGoAuthClient({
      baseUrl: "https://outcomego.test",
      fetch: async () => {
        throw new Error("offline");
      },
    });
    let tokenReads = 0;
    const assessment = await assessOutcomeGoAuthSession({
      client,
      loadCachedMode: async () => "disabled",
      loadToken: async () => {
        tokenReads += 1;
        return "stale-token";
      },
    });

    expect(assessment).toMatchObject({
      status: "authenticated",
      mode: "disabled",
      connection: "offline",
      clearCredentials: true,
    });
    expect(tokenReads).toBe(0);
  });

  test("reads first-boot setup state from the auth config", async () => {
    const fresh = createOutcomeGoAuthClient({
      baseUrl: "https://outcomego.test",
      fetch: async () => Response.json({ mode: "required", setupRequired: true }),
    });
    expect(await fresh.discoverConfig()).toMatchObject({ mode: "required", setupRequired: true });
    expect(await fresh.validateServerConfig()).toEqual({
      mode: "required",
      setupRequired: true,
    });

    // Older servers omit setupRequired; that must read as "no setup offered".
    const legacy = createOutcomeGoAuthClient({
      baseUrl: "https://outcomego.test",
      fetch: async () => Response.json({ mode: "required" }),
    });
    expect(await legacy.discoverConfig()).toMatchObject({ mode: "required", setupRequired: false });
    expect(await legacy.discoverMode()).toBe("required");
  });

  test("creates the owner with the console setup code", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const client = createOutcomeGoAuthClient({
      baseUrl: "https://outcomego.test/",
      fetch: async (input, init) => {
        requests.push({ url: String(input), init });
        return Response.json({ username: "owner" }, { status: 201 });
      },
    });

    expect(await client.setupOwner("  Owner  ", "long-enough", "ABCD-EFGH")).toEqual({
      username: "owner",
    });
    expect(requests[0]?.url).toBe("https://outcomego.test/api/auth/setup-owner");
    expect(requests[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({
      username: "Owner",
      password: "long-enough",
      setupToken: "ABCD-EFGH",
    });
  });

  test("keeps the server error code when setup is already completed", async () => {
    const client = createOutcomeGoAuthClient({
      baseUrl: "https://outcomego.test",
      fetch: async () =>
        Response.json(
          {
            error: {
              code: "setup_already_completed",
              message: "OutcomeGo owner account has already been created",
            },
          },
          { status: 409 }
        ),
    });
    await expect(client.setupOwner("owner", "long-enough", "ABCD-EFGH")).rejects.toMatchObject({
      code: "setup_already_completed",
      status: 409,
    });
  });

  test("returns spaceContext and policyState on enterprise sign-in and normalizes Hub login errors", async () => {
    const client = createOutcomeGoAuthClient({
      baseUrl: "https://hub.corp.test",
      fetch: async () =>
        Response.json(
          {
            user: { id: "emp-1", name: "Alice", email: "alice@corp.test", username: "alice" },
            spaceContext: {
              spaceKind: "enterprise",
              enterpriseId: "ent-1",
              enterpriseName: "Corp A",
              serverDisplayUrl: "https://hub.corp.test",
              userDisplayName: "Alice",
              policyState: "active",
              grantedCapabilities: ["space_isolation_v1", "hide_model_settings_v1"],
            },
            policyState: "active",
          },
          { headers: { "set-auth-token": "ent-token" } }
        ),
    });

    const signedIn = await client.signIn("alice", "secret");
    expect(signedIn.token).toBe("ent-token");
    expect(signedIn.policyState).toBe("active");
    expect(signedIn.spaceContext).toMatchObject({
      spaceKind: "enterprise",
      enterpriseId: "ent-1",
      enterpriseName: "Corp A",
      policyState: "active",
    });

    const blockedClient = createOutcomeGoAuthClient({
      baseUrl: "https://hub.corp.test",
      fetch: async () =>
        Response.json(
          {
            error: {
              code: "MEMBER_ACCESS_BLOCKED",
              message: "Your enterprise account is suspended.",
              details: { actionHint: "contact_admin" },
            },
          },
          { status: 403 }
        ),
    });
    await expect(blockedClient.signIn("alice", "secret")).rejects.toMatchObject({
      code: "enterprise_member_blocked",
      status: 403,
      message: "Your enterprise account is suspended.",
    });
  });

  test("fails closed to enterprise_paused_offline on network errors, timeouts, and 5xx in enterprise space", async () => {
    const hubConfigResponse = () =>
      Response.json({
        mode: "required",
        serverKind: "enterprise_hub",
        space: { spaceKind: "enterprise", enterpriseId: "ent-1", enterpriseName: "Corp A" },
        compatibility: {
          mandatoryClientCapabilities: [
            "space_isolation_v1",
            "hide_model_settings_v1",
            "enterprise_disconnect_fail_closed_v1",
            "bot_ownership_guard_v1",
          ],
        },
      });

    // 1. Network outage during /api/auth/config
    const offlineConfigClient = createOutcomeGoAuthClient({
      baseUrl: "https://hub.corp.test",
      fetch: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    const offlineConfigAssessment = await assessOutcomeGoAuthSession({
      client: offlineConfigClient,
      spaceKind: "enterprise",
      loadToken: async () => "ent-token",
    });
    expect(offlineConfigAssessment).toMatchObject({
      status: "enterprise_paused_offline",
      connection: "offline",
      clearCredentials: false,
      errorCode: "enterprise_policy_unverified",
      policyState: "paused_unverified",
    });

    // 2. 5xx error during /api/auth/get-session
    for (const status of [500, 502, 503, 504]) {
      const serverErrClient = createOutcomeGoAuthClient({
        baseUrl: "https://hub.corp.test",
        fetch: async (input) =>
          String(input).endsWith("/api/auth/config")
            ? hubConfigResponse()
            : new Response("Service unavailable", { status }),
      });
      const assessment = await assessOutcomeGoAuthSession({
        client: serverErrClient,
        spaceKind: "enterprise",
        loadToken: async () => "ent-token",
      });
      expect(assessment.status).toBe("enterprise_paused_offline");
      expect(assessment.clearCredentials).toBe(false);
    }

    // 3. Timeout during /api/auth/get-session
    const timeoutClient = createOutcomeGoAuthClient({
      baseUrl: "https://hub.corp.test",
      timeoutMs: 15,
      fetch: async (input) =>
        String(input).endsWith("/api/auth/config")
          ? hubConfigResponse()
          : new Promise<Response>(() => {}),
    });
    const timeoutAssessment = await assessOutcomeGoAuthSession({
      client: timeoutClient,
      spaceKind: "enterprise",
      loadToken: async () => "ent-token",
    });
    expect(timeoutAssessment).toMatchObject({
      status: "enterprise_paused_offline",
      connection: "offline",
      clearCredentials: false,
    });
  });

  test("returns revoked and triggers credential cleanup on 401/403 enterprise revocation", async () => {
    const hubConfigResponse = () =>
      Response.json({
        mode: "required",
        serverKind: "enterprise_hub",
        space: { spaceKind: "enterprise", enterpriseId: "ent-1", enterpriseName: "Corp A" },
      });

    const cases = [
      {
        name: "canonical enterprise_session_revoked (401)",
        response: () =>
          Response.json(
            { error: { code: "enterprise_session_revoked", message: "Session revoked" } },
            { status: 401 }
          ),
        expectedCode: "enterprise_session_revoked",
      },
      {
        name: "Hub uppercase MEMBER_ACCESS_BLOCKED (403)",
        response: () =>
          Response.json(
            { error: { code: "MEMBER_ACCESS_BLOCKED", message: "Member suspended" } },
            { status: 403 }
          ),
        expectedCode: "enterprise_member_blocked",
      },
      {
        name: "plain 401 unauthorized",
        response: () => new Response("Unauthorized", { status: 401 }),
        expectedCode: "enterprise_session_revoked",
      },
    ];

    for (const scenario of cases) {
      let cleared = 0;
      const client = createOutcomeGoAuthClient({
        baseUrl: "https://hub.corp.test",
        fetch: async (input) =>
          String(input).endsWith("/api/auth/config") ? hubConfigResponse() : scenario.response(),
      });
      const assessment = await assessOutcomeGoAuthSession({
        client,
        spaceKind: "enterprise",
        loadToken: async () => "ent-token",
        onClearCredentials: () => {
          cleared += 1;
        },
      });
      expect(assessment).toMatchObject({
        status: "revoked",
        clearCredentials: true,
        errorCode: scenario.expectedCode,
        policyState: "revoked",
      });
      expect(cleared).toBe(1);
    }
  });

  test("returns capability_blocked with missingCapabilities on 426/403 capability rejection", async () => {
    const hubConfigResponse = () =>
      Response.json({
        mode: "required",
        serverKind: "enterprise_hub",
        space: { spaceKind: "enterprise", enterpriseId: "ent-1", enterpriseName: "Corp A" },
      });

    const scenarios = [
      Response.json(
        {
          error: {
            code: "enterprise_capability_missing",
            message: "Upgrade required",
            details: { missingCapabilities: ["hide_model_settings_v1"] },
          },
        },
        { status: 426 }
      ),
      Response.json(
        {
          error: {
            code: "CLIENT_INCOMPATIBLE_MANDATORY",
            message: "Missing mandatory client capabilities",
            details: { missingCapabilities: ["space_isolation_v1", "hide_model_settings_v1"] },
          },
        },
        { status: 403 }
      ),
    ];

    for (const rejection of scenarios) {
      let cleared = 0;
      const client = createOutcomeGoAuthClient({
        baseUrl: "https://hub.corp.test",
        fetch: async (input) =>
          String(input).endsWith("/api/auth/config") ? hubConfigResponse() : rejection.clone(),
      });
      const assessment = await assessOutcomeGoAuthSession({
        client,
        spaceKind: "enterprise",
        loadToken: async () => "ent-token",
        onClearCredentials: () => {
          cleared += 1;
        },
      });
      expect(assessment.status).toBe("capability_blocked");
      expect(assessment.clearCredentials).toBe(false);
      expect(assessment.errorCode).toBe("enterprise_capability_missing");
      expect(assessment.missingCapabilities).toContain("hide_model_settings_v1");
      expect(cleared).toBe(0);
    }
  });

  test("enforces enterprise_exit_notice_v1 during exiting policy state when clientInfo is supplied", async () => {
    const client = createOutcomeGoAuthClient({
      baseUrl: "https://hub.corp.test",
      fetch: async (input) =>
        String(input).endsWith("/api/auth/config")
          ? Response.json({
              mode: "required",
              serverKind: "enterprise_hub",
              space: { spaceKind: "enterprise", enterpriseId: "ent-1", enterpriseName: "Corp A" },
            })
          : Response.json({
              session: { id: "s-1" },
              user: { id: "emp-1", name: "Alice", email: "alice@corp.test" },
              policyState: "exiting",
            }),
    });

    const blocked = await assessOutcomeGoAuthSession({
      client,
      spaceKind: "enterprise",
      loadToken: async () => "ent-token",
      clientInfo: {
        version: "0.2.0",
        capabilities: [
          "space_isolation_v1",
          "hide_model_settings_v1",
          "enterprise_disconnect_fail_closed_v1",
          "bot_ownership_guard_v1",
        ],
      },
    });
    expect(blocked).toMatchObject({
      status: "capability_blocked",
      errorCode: "enterprise_capability_missing",
      missingCapabilities: ["enterprise_exit_notice_v1"],
      policyState: "exiting",
    });

    const allowed = await assessOutcomeGoAuthSession({
      client,
      spaceKind: "enterprise",
      loadToken: async () => "ent-token",
      clientInfo: {
        version: "0.2.0",
        capabilities: [
          "space_isolation_v1",
          "hide_model_settings_v1",
          "enterprise_disconnect_fail_closed_v1",
          "bot_ownership_guard_v1",
          "enterprise_exit_notice_v1",
        ],
      },
    });
    expect(allowed).toMatchObject({
      status: "authenticated",
      policyState: "exiting",
      spaceKind: "enterprise",
    });
  });
});
