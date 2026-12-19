import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deriveMachineIdFromFingerprint,
  hashHardwareIdentifier,
  loadMachineIdentity,
  parseMacPlatformUuid,
  parseWindowsMachineGuid,
  resolveDesktopMachineIdentity,
} from "../../src/main/host/machine-identity";

test("desktop identities persist, remain distinct, and survive concurrent startup", async () => {
  const root = await mkdtemp(join(tmpdir(), "machine-identity-"));
  try {
    const path = join(root, "one", "machine-id");
    const ids = await Promise.all(Array.from({ length: 8 }, () => loadMachineIdentity(path)));
    expect(new Set(ids).size).toBe(1);
    expect(await loadMachineIdentity(path)).toBe(ids[0]!);
    expect(await loadMachineIdentity(join(root, "two", "machine-id"))).not.toBe(ids[0]!);
    await writeFile(path, "invalid");
    await expect(loadMachineIdentity(path)).rejects.toThrow("invalid");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("hardware identifier parsers and deterministic UUID derivation work across platforms", () => {
  expect(
    parseMacPlatformUuid('  |   "IOPlatformUUID" = "A1B2C3D4-E5F6-4789-ABCD-0123456789AB"\n')
  ).toBe("A1B2C3D4-E5F6-4789-ABCD-0123456789AB");
  expect(
    parseWindowsMachineGuid(
      "\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography\r\n    MachineGuid    REG_SZ    11223344-5566-7788-99aa-bbccddeeff00\r\n"
    )
  ).toBe("11223344-5566-7788-99aa-bbccddeeff00");

  const fpA = hashHardwareIdentifier("darwin", "A1B2C3D4-E5F6-4789-ABCD-0123456789AB");
  const fpB = hashHardwareIdentifier("darwin", " a1b2c3d4-e5f6-4789-abcd-0123456789ab ");
  expect(fpA).toBe(fpB);
  expect(fpA).toMatch(/^[a-f0-9]{64}$/);

  const derived = deriveMachineIdFromFingerprint(fpA);
  expect(derived).toMatch(/^[\da-f]{8}-[\da-f]{4}-5[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
  expect(deriveMachineIdFromFingerprint(fpB)).toBe(derived);
});

test("dev and packaged builds share one machine identity and recreate the same UUID from hardware fingerprint", async () => {
  const root = await mkdtemp(join(tmpdir(), "machine-identity-shared-"));
  const appDataPath = join(root, "Application Support");
  const devUserData = join(appDataPath, "@outcomego", "desktop");
  const packagedUserData = join(appDataPath, "OutcomeGo");
  const fingerprint = hashHardwareIdentifier("darwin", "hardware-uuid-fixture");
  try {
    const fromDev = await resolveDesktopMachineIdentity({
      userDataPath: devUserData,
      appDataPath,
      argv: ["electron", "."],
      readFingerprint: async () => fingerprint,
    });
    const fromPackaged = await resolveDesktopMachineIdentity({
      userDataPath: packagedUserData,
      appDataPath,
      argv: ["OutcomeGo"],
      readFingerprint: async () => fingerprint,
    });

    expect(fromDev.machineId).toBe(deriveMachineIdFromFingerprint(fingerprint));
    expect(fromPackaged.machineId).toBe(fromDev.machineId);
    expect(fromDev.identityPath).toBe(join(packagedUserData, "machine-id"));
    expect(fromPackaged.hardwareFingerprint).toBe(fingerprint);

    // Wiping Application Support/OutcomeGo still produces the exact same deterministic machineId.
    await rm(packagedUserData, { recursive: true, force: true });
    const afterWipe = await resolveDesktopMachineIdentity({
      userDataPath: packagedUserData,
      appDataPath,
      argv: ["OutcomeGo"],
      readFingerprint: async () => fingerprint,
    });
    expect(afterWipe.machineId).toBe(fromDev.machineId);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("existing OutcomeGo machine-id is preserved and isolated profiles stay separate", async () => {
  const root = await mkdtemp(join(tmpdir(), "machine-identity-compat-"));
  const appDataPath = join(root, "Application Support");
  const packagedUserData = join(appDataPath, "OutcomeGo");
  const devUserData = join(appDataPath, "@outcomego", "desktop");
  const isolatedUserData = join(root, "isolated-profile");
  const existingId = "11111111-2222-4333-8444-555555555555";
  const fingerprint = hashHardwareIdentifier("darwin", "another-hardware-uuid");
  try {
    await mkdir(packagedUserData, { recursive: true });
    await writeFile(join(packagedUserData, "machine-id"), `${existingId}\n`);

    const resolved = await resolveDesktopMachineIdentity({
      userDataPath: devUserData,
      appDataPath,
      argv: ["electron", "."],
      readFingerprint: async () => fingerprint,
    });
    expect(resolved.machineId).toBe(existingId);
    expect(resolved.hardwareFingerprint).toBe(fingerprint);

    const isolatedOutside = await resolveDesktopMachineIdentity({
      userDataPath: isolatedUserData,
      appDataPath,
      argv: ["electron", "."],
      readFingerprint: async () => fingerprint,
    });
    expect(isolatedOutside.machineId).not.toBe(existingId);
    expect(isolatedOutside.hardwareFingerprint).toBeNull();
    expect(isolatedOutside.identityPath).toBe(join(isolatedUserData, "machine-id"));

    const isolatedByFlag = await resolveDesktopMachineIdentity({
      userDataPath: devUserData,
      appDataPath,
      argv: ["electron", ".", `--user-data-dir=${devUserData}`],
      readFingerprint: async () => fingerprint,
    });
    expect(isolatedByFlag.machineId).not.toBe(existingId);
    expect(isolatedByFlag.hardwareFingerprint).toBeNull();
    expect(isolatedByFlag.identityPath).toBe(join(devUserData, "machine-id"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
