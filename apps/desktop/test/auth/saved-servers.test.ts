import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { desktopVerifyBootstrap } from "../../src/main/auth-client";
import { DesktopAuthTokenStore } from "../../src/main/auth-token-store";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});
const fixture = () => {
  const directory = mkdtempSync(join(tmpdir(), "outcomego-servers-"));
  directories.push(directory);
  const path = join(directory, "profile", "auth-session.json");
  return { path, store: new DesktopAuthTokenStore(path) };
};

const home = { baseUrl: "http://192.168.1.20:8787", username: "sam", userId: "u1" };
const cloud = { baseUrl: "https://go.example.com", username: "sam", userId: "u2" };

describe("saved servers", () => {
  test("sign-in saves the server and switching swaps the active token", async () => {
    const { path, store } = fixture();
    await store.write("home-token", home);
    await store.write("cloud-token", cloud);
    expect((await store.read()).token).toBe("cloud-token");

    const list = await store.listServers();
    expect(list).toHaveLength(2);
    expect(list.find((server) => server.baseUrl === home.baseUrl)).toMatchObject({
      name: "192.168.1.20:8787",
      hasToken: true,
      active: false,
    });
    // Tokens never appear in the renderer-facing view.
    expect(JSON.stringify(list)).not.toContain("home-token");
    expect(statSync(path).mode & 0o777).toBe(0o600);

    const homeId = list.find((server) => server.baseUrl === home.baseUrl)!.id;
    await store.activateServer(homeId);
    expect((await new DesktopAuthTokenStore(path).read()).token).toBe("home-token");
  });

  test("sign-out drops only the active token and keeps entries for re-login", async () => {
    const { store } = fixture();
    await store.write("home-token", home);
    await store.write("cloud-token", cloud);
    await store.clear();
    expect((await store.read()).token).toBeNull();
    const list = await store.listServers();
    expect(list.find((server) => server.baseUrl === cloud.baseUrl)).toMatchObject({
      hasToken: false,
      username: "sam",
    });
    expect(list.find((server) => server.baseUrl === home.baseUrl)?.hasToken).toBe(true);
  });

  test("rename survives re-login; remove deletes the entry", async () => {
    const { store } = fixture();
    await store.write("home-token", home);
    const [entry] = await store.listServers();
    await store.renameServer(entry.id, "家里 PVE");
    await store.write("home-token-2", home);
    expect((await store.listServers())[0].name).toBe("家里 PVE");
    expect(await store.removeServer(entry.id)).toEqual([]);
    expect((await store.read()).token).toBeNull();
  });

  test("legacy single-token file migrates to the configured server", async () => {
    const { path, store } = fixture();
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: 1, token: "legacy-token" }));
    expect((await store.read()).token).toBe("legacy-token");
    const list = await store.listServers(home);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ baseUrl: home.baseUrl, hasToken: true, active: true });
    expect((await new DesktopAuthTokenStore(path).read()).token).toBe("legacy-token");
  });

  test("auth-disabled servers are remembered without a token", async () => {
    const { store } = fixture();
    const list = await store.rememberServer({
      baseUrl: "http://127.0.0.1:8787",
      mode: "disabled",
    });
    expect(list[0]).toMatchObject({ mode: "disabled", hasToken: false, active: true });
  });

  test("base URL spellings normalize and dedupe to one entry", async () => {
    const { store } = fixture();
    await store.write("token-1", {
      baseUrl: "https://EXAMPLE.com:443/",
      username: "sam",
      userId: "u1",
    });
    await store.write("token-2", {
      baseUrl: "https://example.com",
      username: "sam",
      userId: "u1",
    });
    await store.write("token-3", {
      baseUrl: "http://NAS.local:80/outcomego/",
      username: "sam",
      userId: "u1",
    });
    const list = await store.listServers();
    expect(list).toHaveLength(2);
    expect(list.map((server) => server.baseUrl).sort()).toEqual([
      "http://nas.local/outcomego",
      "https://example.com",
    ]);
    const cloudEntry = list.find((server) => server.baseUrl === "https://example.com")!;
    await store.activateServer(cloudEntry.id);
    expect((await store.read()).token).toBe("token-2");
  });

  test("invalid base URLs are rejected and never stored", async () => {
    const { store } = fixture();
    for (const baseUrl of [
      "ftp://example.com",
      "https://user:secret@example.com",
      "https://example.com/?token=1",
      "not a url",
      "",
    ]) {
      await expect(store.rememberServer({ baseUrl, mode: "disabled" })).rejects.toThrow();
      await expect(store.write("token", { baseUrl, userId: "u1" })).rejects.toThrow();
    }
    expect(await store.listServers()).toEqual([]);
    expect((await store.read()).token).toBeNull();
  });

  test("disabled remember drops legacy token and carries no old account", async () => {
    const { path, store } = fixture();
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: 1, token: "legacy-token" }));
    const list = await store.rememberServer({
      baseUrl: "http://127.0.0.1:8787",
      username: "sam",
      userId: "u1",
      mode: "disabled",
    });
    expect(list[0]).toMatchObject({
      mode: "disabled",
      username: "",
      userId: "",
      hasToken: false,
      active: true,
    });
    // The legacy token must not become the disabled server's sign-in.
    expect((await store.read()).token).toBeNull();
    expect((await new DesktopAuthTokenStore(path).read()).token).toBeNull();
  });

  test("legacy token never falls back once saved servers exist", async () => {
    const { path, store } = fixture();
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify({
        version: 2,
        activeServerId: null,
        legacyToken: "legacy-token",
        servers: [
          {
            id: `${home.baseUrl}\n${home.userId}`,
            name: "home",
            ...home,
            mode: "required",
            token: "home-token",
            lastUsedAt: 1,
          },
        ],
      })
    );
    expect((await store.read()).token).toBeNull();
    // Listing with a current base must not attribute the legacy token to it.
    const list = await store.listServers(cloud);
    expect(list).toHaveLength(1);
    expect(list[0].baseUrl).toBe(home.baseUrl);
  });

  test("two accounts on one server stay separate entries", async () => {
    const { store } = fixture();
    await store.write("token-a", { baseUrl: home.baseUrl, username: "ann", userId: "ua" });
    await store.write("token-b", { baseUrl: home.baseUrl, username: "bob", userId: "ub" });
    const list = await store.listServers();
    expect(list).toHaveLength(2);
    const ann = list.find((server) => server.userId === "ua")!;
    const bob = list.find((server) => server.userId === "ub")!;
    expect(bob.active).toBe(true);
    expect(ann.active).toBe(false);
    await store.activateServer(ann.id);
    expect((await store.read()).token).toBe("token-a");
    const afterRemove = await store.removeServer(bob.id);
    expect(afterRemove).toHaveLength(1);
    expect((await store.read()).token).toBe("token-a");
  });

  test("only 401 marks a saved sign-in expired; 403 keeps the token", async () => {
    const { store } = fixture();
    await store.write("home-token", home);
    const respond = (status: number) => async () => new Response(null, { status });
    const forbidden = await desktopVerifyBootstrap(
      home.baseUrl,
      "home-token",
      respond(403) as typeof fetch
    );
    expect(forbidden).toMatchObject({ ok: false, expired: false });
    // The activate handler expires only on `expired`, so the token survives.
    expect((await store.read()).token).toBe("home-token");
    const unauthorized = await desktopVerifyBootstrap(
      home.baseUrl,
      "home-token",
      respond(401) as typeof fetch
    );
    expect(unauthorized).toMatchObject({ ok: false, expired: true });
  });
});
