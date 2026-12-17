import { afterAll, describe, expect, test } from "bun:test";

const originalFetch = globalThis.fetch;
const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");

const values = new Map<string, string>();
let failStorageWrites = false;
const storage: Storage = {
  clear: () => values.clear(),
  getItem: (key) => values.get(key) ?? null,
  key: (index) => [...values.keys()][index] ?? null,
  get length() {
    return values.size;
  },
  removeItem: (key) => {
    if (failStorageWrites) throw new Error("storage blocked");
    values.delete(key);
  },
  setItem: (key, value) => {
    if (failStorageWrites) throw new Error("storage blocked");
    values.set(key, value);
  },
};

Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
Object.defineProperty(globalThis, "window", {
  configurable: true,
  value: {
    dispatchEvent: () => true,
    location: { href: "https://team.example.test/", reload: () => undefined },
  },
});

const user = {
  email: "owner@openteam.invalid",
  id: "owner-web-1",
  image: null,
  name: "owner",
  username: "owner",
};

const calls: Array<{ method: string; url: string; auth: string | null }> = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const method = init?.method ?? "GET";
  const headers = new Headers(init?.headers);
  const authHeader = headers.get("authorization");
  calls.push({ method, url, auth: authHeader });
  if (url === "https://team.example.test/api/auth/login") {
    return Response.json({ user }, { headers: { "set-auth-token": "web-bearer-token" } });
  }
  if (url === "https://team.example.test/api/auth/config") {
    return Response.json({
      mode: "required",
      serverKind: "personal",
      space: { spaceKind: "personal" },
    });
  }
  if (url === "https://team.example.test/api/auth/get-session") {
    if (authHeader === "Bearer web-bearer-token" || authHeader === "Bearer persisted-before-reload") {
      return Response.json({ session: { id: "web-session-1" }, user });
    }
    return Response.json({ session: null, user: null }, { status: 401 });
  }
  if (url === "https://dead.example.test/api/auth/config") {
    return Response.json({
      mode: "required",
      serverKind: "personal",
      space: { spaceKind: "personal" },
    });
  }
  if (url === "https://dead.example.test/api/auth/get-session") {
    return Response.json({ session: null, user: null }, { status: 401 });
  }
  if (url === "https://team.example.test/api/auth/sign-out") {
    return new Response(null, { status: 204 });
  }
  return new Response(null, { status: 404 });
}) as typeof fetch;

values.set("outcomego:server-url", "https://stale.example.test");
values.set("outcomego:web-auth-token", "persisted-before-reload");

const auth = await import("../../src/renderer/client/auth");
const { buildActiveSpaceDescriptor, upsertSavedSpace } = await import(
  "../../src/renderer/lib/space-partition"
);

afterAll(() => {
  globalThis.fetch = originalFetch;
  if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
  else Reflect.deleteProperty(globalThis, "localStorage");
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else Reflect.deleteProperty(globalThis, "window");
});

describe("hosted web authenticated session", () => {
  test("restores persisted token from localStorage on same-origin page load", async () => {
    const restored = await auth.refreshAuthSession();
    expect(restored.status).toBe("authenticated");
    expect(auth.getAuthToken()).toBe("persisted-before-reload");
    expect(calls.some((call) => call.url === "https://team.example.test/api/auth/get-session")).toBe(
      true
    );
  });

  test("persists bearer token on sign-in and clears it on sign-out and expiry", async () => {
    await auth.signOut();
    expect(auth.getAuthToken()).toBeNull();
    const tokenKey = () =>
      `outcomego:sp:${auth.getActivePartitionHash()}:web-auth-token`;
    expect(values.get(tokenKey())).toBeUndefined();
    expect(values.get(auth.WEB_AUTH_TOKEN_KEY)).toBeUndefined();

    const signedIn = await auth.signIn("owner", "secret");
    expect(signedIn.status).toBe("authenticated");
    expect(auth.getAuthToken()).toBe("web-bearer-token");
    expect(values.get(tokenKey())).toBe("web-bearer-token");

    auth.expireAuthToken("web-bearer-token");
    expect(auth.getAuthToken()).toBeNull();
    expect(values.get(tokenKey())).toBeUndefined();
    expect(auth.getServerSignOut()).toEqual({ username: "owner" });
  });

  test("401 expiry keeps the saved entry and username for prefilled re-login", async () => {
    const signedIn = await auth.signIn("owner", "secret");
    expect(signedIn.status).toBe("authenticated");
    const activeHash = auth.getActivePartitionHash();
    expect(auth.getSavedSpaces().some((space) => space.partitionHash === activeHash)).toBe(true);

    auth.expireAuthToken("web-bearer-token");
    expect(auth.getAuthToken()).toBeNull();
    expect(auth.getServerSignOut()).toEqual({ username: "owner" });
    expect(auth.getSavedSpaces().some((space) => space.partitionHash === activeHash)).toBe(true);
  });

  test("switching to a dead saved space is refused and keeps the current session", async () => {
    const signedIn = await auth.signIn("owner", "secret");
    expect(signedIn.status).toBe("authenticated");
    const activeHash = auth.getActivePartitionHash();

    const dead = buildActiveSpaceDescriptor({
      spaceKind: "personal",
      serverUrl: "https://dead.example.test",
      userId: "owner-dead-1",
    });
    upsertSavedSpace(storage, { ...dead, userDisplayName: "owner" });
    const deadTokenKey = `outcomego:sp:${dead.partitionHash}:web-auth-token`;
    values.set(deadTokenKey, "dead-token");

    await expect(auth.switchToSpace(dead)).rejects.toThrow("expired");
    // Current session and active space are untouched; the dead entry is kept
    // without its token so re-login can be prefilled.
    expect(auth.getActivePartitionHash()).toBe(activeHash);
    expect(auth.getAuthToken()).toBe("web-bearer-token");
    expect(values.get(deadTokenKey)).toBeUndefined();
    expect(auth.getSavedSpaces().some((space) => space.partitionHash === dead.partitionHash)).toBe(
      true
    );
  });

  test("falls back to in-memory session when localStorage throws", async () => {
    failStorageWrites = true;
    try {
      const signedIn = await auth.signIn("owner", "secret");
      expect(signedIn.status).toBe("authenticated");
      expect(auth.getAuthToken()).toBe("web-bearer-token");
      auth.clearAuthToken("web-bearer-token");
      expect(auth.getAuthToken()).toBeNull();
    } finally {
      failStorageWrites = false;
    }
  });
});
