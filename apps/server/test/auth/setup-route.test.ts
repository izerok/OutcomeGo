import { describe, expect, test } from "bun:test";
import {
  createSetupOwnerHandler,
  normalizeSetupToken,
  OwnerAlreadyExistsError,
  OwnerCredentialValidationError,
  type SetupOwnerHandler,
  type SetupOwnerInput,
} from "../../src/setup-route";

const TOKEN = "ABCD-EFGH-JKMN-PQRS";
const ORIGIN = "http://192.168.1.50:8787";

const setupRequest = (
  body: Record<string, unknown>,
  headers: Record<string, string> = {}
): Request =>
  new Request(`${ORIGIN}/api/auth/setup-owner`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, ...headers },
    body: JSON.stringify(body),
  });

const context = (clientIp = "192.168.1.20") => ({ clientIp, effectiveOrigin: ORIGIN });

const handlerWith = (
  setupOwner: (input: SetupOwnerInput) => Promise<{ username: string }>,
  extra: Partial<Parameters<typeof createSetupOwnerHandler>[0]> = {}
): SetupOwnerHandler => {
  const handler = createSetupOwnerHandler({ token: TOKEN, setupOwner, ...extra });
  if (!handler) throw new Error("handler should exist when a token is provisioned");
  return handler;
};

describe("first-boot owner setup route", () => {
  test("does not exist without a provisioned setup token", () => {
    const setupOwner = async () => ({ username: "owner" });
    expect(createSetupOwnerHandler({ token: undefined, setupOwner })).toBeNull();
    expect(createSetupOwnerHandler({ token: "", setupOwner })).toBeNull();
    expect(createSetupOwnerHandler({ token: "  -  ", setupOwner })).toBeNull();
  });

  test("creates the owner when the code matches, ignoring case and dashes", async () => {
    const seen: SetupOwnerInput[] = [];
    const handler = handlerWith(async (input) => {
      seen.push(input);
      return { username: input.username.toLowerCase() };
    });
    const response = await handler(
      setupRequest({
        username: "Owner",
        password: "correct horse battery",
        setupToken: "abcd efghjkmnpqrs",
      }),
      context()
    );
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ username: "owner" });
    expect(seen).toEqual([{ username: "Owner", password: "correct horse battery" }]);
  });

  test("rejects a wrong setup code without touching account creation", async () => {
    let calls = 0;
    const handler = handlerWith(async () => {
      calls += 1;
      return { username: "owner" };
    });
    const response = await handler(
      setupRequest({ username: "owner", password: "long-enough", setupToken: "ZZZZ-ZZZZ" }),
      context()
    );
    expect(response.status).toBe(401);
    expect((await response.json()).error.code).toBe("invalid_setup_token");
    expect(calls).toBe(0);
  });

  test("answers 409 once an owner already exists", async () => {
    const handler = handlerWith(async () => {
      throw new OwnerAlreadyExistsError();
    });
    const response = await handler(
      setupRequest({ username: "owner", password: "long-enough", setupToken: TOKEN }),
      context()
    );
    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe("setup_already_completed");
  });

  test("concurrent attempts produce exactly one created owner", async () => {
    // Mirrors setupOwnerIfNone's contract: the first caller wins, the rest
    // see OwnerAlreadyExistsError (the database lock enforces this for real).
    let created = false;
    const handler = handlerWith(async (input) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (created) throw new OwnerAlreadyExistsError();
      created = true;
      return { username: input.username };
    });
    const attempt = (username: string) =>
      handler(
        setupRequest({ username, password: "long-enough", setupToken: TOKEN }),
        context()
      );
    const responses = await Promise.all([attempt("first"), attempt("second")]);
    expect(responses.map((response) => response.status).sort()).toEqual([201, 409]);
  });

  test("rejects cross-origin posts like sign-in does", async () => {
    const handler = handlerWith(async () => ({ username: "owner" }));
    const response = await handler(
      setupRequest(
        { username: "owner", password: "long-enough", setupToken: TOKEN },
        { origin: "http://evil.example.test" }
      ),
      context()
    );
    expect(response.status).toBe(403);
  });

  test("rate-limits failed codes per client IP and recovers after the window", async () => {
    let at = 1_000_000;
    const handler = handlerWith(async () => ({ username: "owner" }), { now: () => at });
    const wrong = (clientIp: string) =>
      handler(
        setupRequest({ username: "owner", password: "long-enough", setupToken: "NOPE-NOPE" }),
        context(clientIp)
      );
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await wrong("192.168.1.20")).status).toBe(401);
    }
    const limited = await wrong("192.168.1.20");
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    // Even the right code is refused while limited, other IPs are not.
    const rightButLimited = await handler(
      setupRequest({ username: "owner", password: "long-enough", setupToken: TOKEN }),
      context("192.168.1.20")
    );
    expect(rightButLimited.status).toBe(429);
    expect((await wrong("192.168.1.21")).status).toBe(401);
    at += 10 * 60_000 + 1;
    const recovered = await handler(
      setupRequest({ username: "owner", password: "long-enough", setupToken: TOKEN }),
      context("192.168.1.20")
    );
    expect(recovered.status).toBe(201);
  });

  test("surfaces username/password validation as 400 and other failures as 500", async () => {
    const invalid = handlerWith(async () => {
      throw new OwnerCredentialValidationError("Password must be between 8 and 128 characters");
    });
    const invalidResponse = await invalid(
      setupRequest({ username: "owner", password: "short", setupToken: TOKEN }),
      context()
    );
    expect(invalidResponse.status).toBe(400);
    expect((await invalidResponse.json()).error.message).toContain("between 8 and 128");

    const broken = handlerWith(async () => {
      throw new Error("database connection string with secrets");
    });
    const brokenResponse = await broken(
      setupRequest({ username: "owner", password: "long-enough", setupToken: TOKEN }),
      context()
    );
    expect(brokenResponse.status).toBe(500);
    expect(JSON.stringify(await brokenResponse.json())).not.toContain("secrets");
  });

  test("rejects non-POST and malformed bodies", async () => {
    const handler = handlerWith(async () => ({ username: "owner" }));
    const get = await handler(
      new Request(`${ORIGIN}/api/auth/setup-owner`, { headers: { origin: ORIGIN } }),
      context()
    );
    expect(get.status).toBe(405);
    const malformed = await handler(
      new Request(`${ORIGIN}/api/auth/setup-owner`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: "{not json",
      }),
      context()
    );
    expect(malformed.status).toBe(400);
  });

  test("normalizes setup codes for comparison", () => {
    expect(normalizeSetupToken(" ab-cd_ef ")).toBe("ABCDEF");
  });
});
