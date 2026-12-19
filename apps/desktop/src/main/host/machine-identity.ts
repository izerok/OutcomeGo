import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const UUID_PATTERN = /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i;
const FINGERPRINT_NAMESPACE = "outcomego:host-machine:fingerprint:v1";
const MACHINE_ID_NAMESPACE = "outcomego:host-machine:id:v1";
const SHARED_IDENTITY_DIRECTORY = "OutcomeGo";

export interface DesktopMachineIdentity {
  machineId: string;
  hardwareFingerprint: string | null;
  identityPath: string;
}

export interface ResolveDesktopMachineIdentityOptions {
  userDataPath: string;
  appDataPath?: string;
  argv?: string[];
  readFingerprint?: () => Promise<string | null>;
}

export function hashHardwareIdentifier(platform: string, rawId: string): string {
  const normalized = rawId.trim().toLowerCase();
  return createHash("sha256")
    .update(`${FINGERPRINT_NAMESPACE}:${platform}:${normalized}`)
    .digest("hex");
}

export function deriveMachineIdFromFingerprint(fingerprint: string): string {
  const bytes = createHash("sha256")
    .update(`${MACHINE_ID_NAMESPACE}:${fingerprint.trim().toLowerCase()}`)
    .digest()
    .subarray(0, 16);
  // Format as RFC 4122 version 5, variant 1 UUID.
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function parseMacPlatformUuid(output: string): string | null {
  const match = output.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/i);
  const value = match?.[1]?.trim();
  return value ? value : null;
}

export function parseWindowsMachineGuid(output: string): string | null {
  const match = output.match(/MachineGuid\s+REG_\w+\s+([^\r\n]+)/i);
  const value = match?.[1]?.trim();
  return value ? value : null;
}

export async function readHardwareFingerprint(
  platform: NodeJS.Platform = process.platform
): Promise<string | null> {
  try {
    if (platform === "darwin") {
      const { stdout } = await execFileAsync(
        "ioreg",
        ["-rd1", "-c", "IOPlatformExpertDevice"],
        { timeout: 2_000, windowsHide: true }
      );
      const raw = parseMacPlatformUuid(stdout);
      return raw ? hashHardwareIdentifier(platform, raw) : null;
    }
    if (platform === "linux") {
      for (const candidate of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
        try {
          const raw = (await readFile(candidate, "utf8")).trim();
          if (raw) return hashHardwareIdentifier(platform, raw);
        } catch {
          // Try next standard Linux machine-id location.
        }
      }
      return null;
    }
    if (platform === "win32") {
      const { stdout } = await execFileAsync(
        "reg",
        ["query", "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"],
        { timeout: 2_000, windowsHide: true }
      );
      const raw = parseWindowsMachineGuid(stdout);
      return raw ? hashHardwareIdentifier(platform, raw) : null;
    }
  } catch {
    // Hardware ID lookup is best-effort; fallback cleanly to persisted identity.
  }
  return null;
}

export function hasExplicitUserDataDirArg(argv: string[] = process.argv): boolean {
  return argv.some((arg) => arg === "--user-data-dir" || arg.startsWith("--user-data-dir="));
}

export function isUserDataInsideAppData(userDataPath: string, appDataPath: string): boolean {
  const rel = relative(resolve(appDataPath), resolve(userDataPath));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

async function readExistingMachineIdentity(path: string): Promise<string | null> {
  try {
    const id = (await readFile(path, "utf8")).trim();
    if (!UUID_PATTERN.test(id)) {
      throw new Error("Desktop machine identity is invalid; restore its identity file before enrolling");
    }
    return id;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function loadMachineIdentity(path: string, initialId?: string): Promise<string> {
  const existing = await readExistingMachineIdentity(path);
  if (existing) return existing;
  if (initialId !== undefined && !UUID_PATTERN.test(initialId)) {
    throw new Error("Initial desktop machine identity must be a valid UUID");
  }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const id = initialId ?? randomUUID();
  const temporary = `${path}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${id}\n`, { flag: "wx", mode: 0o600 });
  // Publish a complete file atomically, without replacing another startup's ID.
  try {
    await link(temporary, path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return loadMachineIdentity(path);
    throw error;
  } finally {
    await unlink(temporary).catch(() => {});
  }
  return id;
}

/**
 * Resolves a machine-scoped desktop identity.
 *
 * Normal launches (both packaged `OutcomeGo` and unpackaged dev `@outcomego/desktop`) share
 * `<appData>/OutcomeGo/machine-id`, and derive a deterministic UUID from the OS hardware ID
 * when no identity file exists yet. Isolated launches (`--user-data-dir` or paths outside
 * `appData`, such as automated test profiles) stay scoped to their own `userData` directory.
 */
export async function resolveDesktopMachineIdentity(
  options: ResolveDesktopMachineIdentityOptions
): Promise<DesktopMachineIdentity> {
  const { userDataPath, appDataPath, argv = process.argv } = options;
  const useSharedIdentity =
    Boolean(appDataPath) &&
    !hasExplicitUserDataDirArg(argv) &&
    isUserDataInsideAppData(userDataPath, appDataPath!);

  if (!useSharedIdentity) {
    const identityPath = join(userDataPath, "machine-id");
    const machineId = await loadMachineIdentity(identityPath);
    return { machineId, hardwareFingerprint: null, identityPath };
  }

  const sharedPath = join(appDataPath!, SHARED_IDENTITY_DIRECTORY, "machine-id");
  const hardwareFingerprint = await (options.readFingerprint ?? (() => readHardwareFingerprint()))();
  const existingShared = await readExistingMachineIdentity(sharedPath);
  if (existingShared) {
    return { machineId: existingShared, hardwareFingerprint, identityPath: sharedPath };
  }

  let initialId: string | undefined;
  if (hardwareFingerprint) {
    initialId = deriveMachineIdFromFingerprint(hardwareFingerprint);
  } else {
    const legacyPath = join(userDataPath, "machine-id");
    if (resolve(legacyPath) !== resolve(sharedPath)) {
      initialId = (await readExistingMachineIdentity(legacyPath).catch(() => null)) ?? undefined;
    }
  }

  const machineId = await loadMachineIdentity(sharedPath, initialId);
  return { machineId, hardwareFingerprint, identityPath: sharedPath };
}
