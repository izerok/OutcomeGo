import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
});
