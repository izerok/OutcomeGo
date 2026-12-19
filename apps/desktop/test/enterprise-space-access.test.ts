import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverServerConfig, validateServerForIntent } from "@outcomego/client-core";
import {
  MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES,
  canonicalizeSpacePartitionKey,
  hashSpacePartitionKey,
} from "@outcomego/contracts/space-access";
import { DesktopAuthTokenStore } from "../src/main/auth-token-store";
import { desktopTestServerConnection } from "../src/main/auth-client";
import { enterprisePolicyNoticeFor } from "../src/renderer/components/outcomego/auth-gate";
import { canShowServerLocationSwitcher } from "../src/renderer/components/outcomego/settings/server-location";
import { parseOutcomeGoDeepLink } from "../src/renderer/lib/app-deep-links";
import {
  DESKTOP_ENTERPRISE_CLIENT_CAPABILITIES,
  buildActiveSpaceDescriptor,
  findSavedSpaceCustomName,
  getSpaceDisplayName,
  migrateLegacyPersonalStorage,
  readActiveSpace,
  readPartitionedStorageItem,
  readSavedSpaces,
  removeSavedSpaceRecord,
  renameSavedSpace,
  spaceStorageKey,
  upsertSavedSpace,
  writeActiveSpace,
  writePartitionedStorageItem,
} from "../src/renderer/lib/space-partition";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const createMemoryStorage = (): Storage => {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => {
      map.delete(key);
    },
    setItem: (key, value) => {
      map.set(key, value);
    },
  };
};

describe("017.1 Desktop multi-partition token store & v1 migration", () => {
  test("migrates v1 auth-session.json into personal partition and isolates multiple spaces", async () => {
    const dir = mkdtempSync(join(tmpdir(), "outcomego-mp-token-"));
    tempDirs.push(dir);
    const path = join(dir, "profile", "auth-session.json");
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: 1, token: "legacy-personal-token" }));

    const store = new DesktopAuthTokenStore(path);
    expect((await store.read()).token).toBe("legacy-personal-token");
    expect((await store.read("personal")).token).toBe("legacy-personal-token");

    const migratedDisk = JSON.parse(readFileSync(path, "utf8")) as {
      version: number;
      activePartitionKey: string;
      partitions: Record<string, { token: string }>;
    };
    expect(migratedDisk.version).toBe(2);
    expect(migratedDisk.activePartitionKey).toBe("personal");
    expect(migratedDisk.partitions.personal?.token).toBe("legacy-personal-token");
    expect(statSync(path).mode & 0o777).toBe(0o600);

    const entA = hashSpacePartitionKey({
      spaceKind: "enterprise",
      serverUrl: "https://hub-a.example.com",
      enterpriseId: "ent-a",
      userId: "user-1",
    });
    const entB = hashSpacePartitionKey({
      spaceKind: "enterprise",
      serverUrl: "https://hub-b.example.com",
      enterpriseId: "ent-b",
      userId: "user-1",
    });

    await store.write("token-ent-a", entA, {
      spaceKind: "enterprise",
      serverUrl: "https://hub-a.example.com",
      enterpriseId: "ent-a",
      userId: "user-1",
    });
    await store.write("token-ent-b", entB, {
      spaceKind: "enterprise",
      serverUrl: "https://hub-b.example.com",
      enterpriseId: "ent-b",
      userId: "user-1",
    });

    // Reload from disk to verify isolation and active pointer persistence.
    const reloaded = new DesktopAuthTokenStore(path);
    expect((await reloaded.read("personal")).token).toBe("legacy-personal-token");
    expect((await reloaded.read(entA)).token).toBe("token-ent-a");
    expect((await reloaded.read(entB)).token).toBe("token-ent-b");
    expect((await reloaded.read()).token).toBe("token-ent-b");

    // Switching active partition preserves all other partitions' credentials.
    await reloaded.setActivePartition(entA);
    expect((await reloaded.read()).token).toBe("token-ent-a");
    expect((await reloaded.read(entB)).token).toBe("token-ent-b");

    // Clearing Enterprise A removes only Enterprise A; personal & Enterprise B stay intact.
    await reloaded.clear(entA);
    expect((await reloaded.read(entA)).token).toBeNull();
    expect((await reloaded.read("personal")).token).toBe("legacy-personal-token");
    expect((await reloaded.read(entB)).token).toBe("token-ent-b");
  });

  test("rejects traversal and prototype-pollution partition keys", async () => {
    const dir = mkdtempSync(join(tmpdir(), "outcomego-mp-reject-"));
    tempDirs.push(dir);
    const store = new DesktopAuthTokenStore(join(dir, "auth-session.json"));
    for (const bad of ["../escape", "__proto__", "constructor", "a/b", ""]) {
      await expect(store.write("tok", bad)).rejects.toThrow("partition key");
      await expect(store.read(bad)).rejects.toThrow("partition key");
    }
  });
});

describe("017.1 Renderer space partitioning & legacy personal migration", () => {
  test("computes canonical partition hashes, migrates legacy personal keys once, and keeps global preferences unpartitioned", () => {
    const storage = createMemoryStorage();
    const serverUrl = "https://personal.example.test";
    const personalSpace = buildActiveSpaceDescriptor({
      spaceKind: "personal",
      serverUrl,
    });
    const expectedKey = canonicalizeSpacePartitionKey({
      spaceKind: "personal",
      serverUrl,
    });
    expect(personalSpace.partitionKey).toBe(expectedKey);
    expect(personalSpace.partitionHash).toBe(hashSpacePartitionKey(expectedKey));

    // Seed legacy personal keys and global preferences.
    storage.setItem("outcomego:theme", "dark");
    storage.setItem("outcomego:auth-user", JSON.stringify({ id: "u1", name: "Alice", email: "a@test" }));
    storage.setItem("outcomego:web-auth-token", "legacy-web-tok");
    storage.setItem(`outcomego:selected-channel:${serverUrl}`, "chan-personal");
    storage.setItem(`outcomego:onboarding-finished:${serverUrl}`, "1");

    migrateLegacyPersonalStorage(storage, serverUrl, personalSpace.partitionHash);

    // Migrated into personal partition bucket.
    expect(storage.getItem(spaceStorageKey(personalSpace.partitionHash, "web-auth-token"))).toBe(
      "legacy-web-tok"
    );
    expect(storage.getItem(spaceStorageKey(personalSpace.partitionHash, "selected-channel"))).toBe(
      "chan-personal"
    );
    expect(
      storage.getItem(spaceStorageKey(personalSpace.partitionHash, "onboarding-finished"))
    ).toBe("1");
    expect(storage.getItem("outcomego:web-auth-token")).toBeNull();
    // Global preference remains unpartitioned.
    expect(storage.getItem("outcomego:theme")).toBe("dark");

    // Enterprise partition cannot read personal data even with legacy keys present.
    const entSpace = buildActiveSpaceDescriptor({
      spaceKind: "enterprise",
      serverUrl: "https://hub.corp.example",
      enterpriseId: "corp-1",
      enterpriseName: "Acme Corp",
      userId: "emp-42",
    });
    expect(
      readPartitionedStorageItem(
        storage,
        entSpace.partitionHash,
        "selected-channel",
        `outcomego:selected-channel:${serverUrl}`,
        false
      )
    ).toBeNull();

    writePartitionedStorageItem(storage, entSpace.partitionHash, "selected-channel", "chan-ent");
    expect(storage.getItem(spaceStorageKey(personalSpace.partitionHash, "selected-channel"))).toBe(
      "chan-personal"
    );
    expect(storage.getItem(spaceStorageKey(entSpace.partitionHash, "selected-channel"))).toBe(
      "chan-ent"
    );

    // Active & saved spaces management.
    writeActiveSpace(storage, entSpace);
    expect(readActiveSpace(storage, entSpace.serverUrl).partitionHash).toBe(entSpace.partitionHash);
    upsertSavedSpace(storage, { ...personalSpace, userDisplayName: "Alice" });
    upsertSavedSpace(storage, { ...entSpace, userDisplayName: "Alice (Acme)" });
    expect(readSavedSpaces(storage)).toHaveLength(2);
    removeSavedSpaceRecord(storage, entSpace.partitionHash);
    expect(readSavedSpaces(storage).map((s) => s.partitionHash)).toEqual([
      personalSpace.partitionHash,
    ]);
  });

  test("declares all mandatory enterprise client capabilities including hide_model_settings_v1 and enterprise_exit_notice_v1", () => {
    for (const cap of MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES) {
      expect(DESKTOP_ENTERPRISE_CLIENT_CAPABILITIES).toContain(cap);
    }
    expect(DESKTOP_ENTERPRISE_CLIENT_CAPABILITIES).toContain("hide_model_settings_v1");
    expect(DESKTOP_ENTERPRISE_CLIENT_CAPABILITIES).toContain("enterprise_exit_notice_v1");
  });

  test("resolves policy notice banners for restricted_expired and exiting states and shows server location only when local services are installed", () => {
    expect(enterprisePolicyNoticeFor("active")).toBeNull();
    expect(enterprisePolicyNoticeFor("restricted_expired")?.policyState).toBe("restricted_expired");
    expect(enterprisePolicyNoticeFor("exiting")?.policyState).toBe("exiting");

    expect(canShowServerLocationSwitcher(false, true, "running")).toBe(true);
    expect(canShowServerLocationSwitcher(false, true, "stopped")).toBe(true);
    expect(canShowServerLocationSwitcher(false, true, "not-installed")).toBe(false);
    expect(canShowServerLocationSwitcher(false, true, undefined)).toBe(false);
    expect(canShowServerLocationSwitcher(false, false, "running")).toBe(false);
    expect(canShowServerLocationSwitcher(true, true, "running")).toBe(false);
  });

  test("persists custom personal space names without changing partitionHash and falls back cleanly when cleared", () => {
    const storage = createMemoryStorage();
    const homeSpace = buildActiveSpaceDescriptor({
      spaceKind: "personal",
      serverUrl: "http://10.255.0.83:8788",
    });
    const originalHash = homeSpace.partitionHash;

    upsertSavedSpace(storage, { ...homeSpace, userDisplayName: "Jackson" });
    expect(getSpaceDisplayName(homeSpace)).toBe("Personal space");

    renameSavedSpace(storage, homeSpace, "  Home NAS  ");
    const renamed = readSavedSpaces(storage)[0]!;
    expect(renamed.partitionHash).toBe(originalHash);
    expect(renamed.customName).toBe("Home NAS");
    expect(renamed.userDisplayName).toBe("Jackson");
    expect(getSpaceDisplayName(renamed)).toBe("Home NAS");
    expect(findSavedSpaceCustomName(storage, homeSpace)).toBe("Home NAS");

    // Re-upserting without customName preserves the saved custom name.
    upsertSavedSpace(storage, {
      spaceKind: homeSpace.spaceKind,
      serverUrl: homeSpace.serverUrl,
      enterpriseId: homeSpace.enterpriseId,
      enterpriseName: homeSpace.enterpriseName,
      userId: homeSpace.userId,
      partitionKey: homeSpace.partitionKey,
      partitionHash: homeSpace.partitionHash,
      userDisplayName: "Jackson",
    });
    expect(readSavedSpaces(storage)[0]?.customName).toBe("Home NAS");

    // Fallback readActiveSpace picks up the saved customName for the same server.
    expect(readActiveSpace(storage, homeSpace.serverUrl).customName).toBe("Home NAS");

    // Clearing the name falls back to the default Personal space label.
    renameSavedSpace(storage, homeSpace, "   ");
    expect(readSavedSpaces(storage)[0]?.customName).toBeNull();
    expect(getSpaceDisplayName(readSavedSpaces(storage)[0]!)).toBe("Personal space");
  });
});

describe("017.1 Server mismatch blocking, capability gating, hosted web fail-closed & invite links", () => {
  test("blocks all 3 mis-selection cases without auto-switching mode", async () => {
    // 1. Personal mode (unchecked) connecting to enterprise_hub -> blocked.
    const res1 = await desktopTestServerConnection("https://hub.corp.example", {
      expectedSpace: "personal",
      fetch: async () =>
        Response.json({
          mode: "required",
          serverKind: "enterprise_hub",
          space: { spaceKind: "enterprise", enterpriseId: "ent-1", enterpriseName: "Acme" },
        }),
    });
    expect(res1.ok).toBe(false);
    if (!res1.ok) {
      expect(res1.code).toBe("space_kind_mismatch");
      expect(res1.actionHint).toBe("enable_enterprise_mode");
    }

    // 2a. Enterprise mode (checked) connecting to personal server -> blocked.
    const res2a = await desktopTestServerConnection("https://home.example", {
      expectedSpace: "enterprise",
      fetch: async () =>
        Response.json({
          mode: "required",
          serverKind: "personal",
          space: { spaceKind: "personal" },
        }),
    });
    expect(res2a.ok).toBe(false);
    if (!res2a.ok) {
      expect(res2a.code).toBe("space_kind_mismatch");
      expect(res2a.actionHint).toBe("disable_enterprise_mode_or_check_url");
    }

    // 2b. Enterprise mode (checked) connecting to legacy personal server (no serverKind) -> blocked.
    const res2b = await desktopTestServerConnection("https://legacy.example", {
      expectedSpace: "enterprise",
      fetch: async () => Response.json({ mode: "required" }),
    });
    expect(res2b.ok).toBe(false);
    if (!res2b.ok) {
      expect(res2b.code).toBe("space_kind_mismatch");
    }

    // 3. Any mode connecting directly to enterprise_employee_instance -> blocked.
    for (const expectedSpace of ["personal", "enterprise"] as const) {
      const res3 = await desktopTestServerConnection("https://emp-01.internal.example", {
        expectedSpace,
        fetch: async () =>
          Response.json({
            mode: "required",
            serverKind: "enterprise_employee_instance",
          }),
      });
      expect(res3.ok).toBe(false);
      if (!res3.ok) {
        expect(res3.code).toBe("space_kind_mismatch");
        expect(res3.actionHint).toBe("use_enterprise_hub");
      }
    }
  });

  test("hard-blocks enterprise connection when client lacks mandatory capability or minimum version", async () => {
    const missingCap = await desktopTestServerConnection("https://hub.corp.example", {
      expectedSpace: "enterprise",
      clientVersion: "0.1.9",
      clientMetadata: {
        clientType: "desktop",
        clientVersion: "0.1.9",
        clientCapabilities: ["space_isolation_v1"], // missing hide_model_settings_v1 etc.
      },
      fetch: async () =>
        Response.json({
          mode: "required",
          serverKind: "enterprise_hub",
          space: { spaceKind: "enterprise", enterpriseId: "ent-1", enterpriseName: "Acme" },
          compatibility: {
            minimumClientVersion: "0.1.9",
            mandatoryClientCapabilities: [...MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES],
          },
        }),
    });
    expect(missingCap.ok).toBe(false);
    if (!missingCap.ok) {
      expect(missingCap.code).toBe("enterprise_capability_missing");
      expect(missingCap.missingCapabilities).toContain("hide_model_settings_v1");
    }

    const oldVersion = await desktopTestServerConnection("https://hub.corp.example", {
      expectedSpace: "enterprise",
      clientVersion: "0.1.0",
      fetch: async () =>
        Response.json({
          mode: "required",
          serverKind: "enterprise_hub",
          space: { spaceKind: "enterprise", enterpriseId: "ent-1", enterpriseName: "Acme" },
          compatibility: {
            minimumClientVersion: "0.2.0",
            mandatoryClientCapabilities: [...MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES],
          },
        }),
    });
    expect(oldVersion.ok).toBe(false);
    if (!oldVersion.ok) {
      expect(oldVersion.code).toBe("enterprise_client_upgrade_required");
    }

    const restrictedAllowed = await desktopTestServerConnection("https://hub.corp.example", {
      expectedSpace: "enterprise",
      clientVersion: "0.1.9",
      fetch: async () =>
        Response.json({
          mode: "required",
          serverKind: "enterprise_hub",
          space: { spaceKind: "enterprise", enterpriseId: "ent-1", enterpriseName: "Acme" },
          compatibility: {
            minimumClientVersion: "0.1.9",
            mandatoryClientCapabilities: [...MANDATORY_ENTERPRISE_CLIENT_CAPABILITIES],
            policyState: "restricted_expired",
          },
        }),
    });
    expect(restrictedAllowed.ok).toBe(true);
  });

  test("hosted web fails closed with hosted_space_unknown on missing serverKind or probe error", async () => {
    await expect(
      discoverServerConfig("https://hosted.example.test", {
        intent: "auto",
        fetch: async () => Response.json({ mode: "required" }),
      })
    ).rejects.toMatchObject({ code: "hosted_space_unknown" });

    await expect(
      discoverServerConfig("https://hosted.example.test", {
        intent: "auto",
        fetch: async () => new Response("bad gateway", { status: 502 }),
      })
    ).rejects.toMatchObject({ code: "hosted_space_unknown" });

    const invalid = validateServerForIntent({ mode: "required" }, "auto");
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.code).toBe("hosted_space_unknown");
    }
  });

  test("parses enterprise invite deep links and web links", () => {
    expect(
      parseOutcomeGoDeepLink(
        "outcomego://app/v1/enterprise/join?hub=https%3A%2F%2Fhub.corp.example&invite=inv-123"
      )
    ).toEqual({
      kind: "enterprise-join",
      target: {
        hubUrl: "https://hub.corp.example",
        inviteToken: "inv-123",
        source: "deep_link",
      },
    });
    expect(
      parseOutcomeGoDeepLink("https://hub.corp.example/enterprise/join?invite=inv-456")
    ).toEqual({
      kind: "enterprise-join",
      target: {
        hubUrl: "https://hub.corp.example",
        inviteToken: "inv-456",
        source: "web_link",
      },
    });
  });
});
