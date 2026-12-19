import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  scryptSync,
  sign as cryptoSign,
} from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { SQL } from "bun";
import {
  startMockAcpStub,
  startMockComputerStub,
  startMockLlmUpstreamStub,
  type MockAcpStub,
  type MockComputerStub,
  type MockLlmUpstreamStub,
} from "./stubs";
import type { HttpResponse } from "./types";

export const FULL_CLIENT_CAPABILITIES = [
  "space_isolation_v1",
  "hide_model_settings_v1",
  "enterprise_disconnect_fail_closed_v1",
  "bot_ownership_guard_v1",
  "enterprise_exit_notice_v1",
  "enterprise_models_v1",
  "enterprise_resources_v1",
  "enterprise_collab_v1",
  "enterprise_templates_v1",
  "enterprise_handover_v1",
  "collab.delegation_origin_chain",
  "collab.minimal_outbound_sanitizer",
  "collab.revocation_abort",
  "collab.handover_manifest_sync",
  "enterprise_bot_handover",
  "multi_computer_routing",
  "isolation_tier_enforcement",
  "reclaim_preservation_gate",
  "acp_enterprise_admission",
  "enterprise_template_reauth_v1",
] as const;

export const FULL_INSTANCE_CAPABILITIES = [
  "enterprise_model_lock_v1",
  "enterprise_disconnect_fail_closed_v1",
  "bot_ownership_guard_v1",
  "bot_privacy_isolation_v1",
  "enterprise_models_v1",
  "enterprise_resources_v1",
  "enterprise_collab_v1",
  "enterprise_templates_v1",
  "enterprise_handover_v1",
  "enterprise_exit_notice_v1",
  "collab.delegation_origin_chain",
  "collab.minimal_outbound_sanitizer",
  "collab.revocation_abort",
  "collab.handover_manifest_sync",
] as const;

export interface Ed25519KeyPair {
  privateKeyPem: string;
  publicKeyPem: string;
}

export interface SeededEnterprise {
  enterpriseId: string;
  slug: string;
  displayName: string;
  ownerMemberId: string;
  ownerUsername: string;
  ownerPassword: string;
  coOwnerMemberId: string;
  coOwnerUsername: string;
  coOwnerPassword: string;
  adminMemberId: string;
  adminUsername: string;
  adminPassword: string;
  members: Record<string, { memberId: string; username: string; password: string; displayName: string }>;
}

export interface SpawnedProcess {
  name: string;
  proc: ReturnType<typeof Bun.spawn>;
  url: string;
  port: number;
  logs: string[];
  env: Record<string, string>;
  cmd: string[];
  cwd: string;
  healthPath: string;
}

export interface E2EHarness {
  runId: string;
  tmpRoot: string;
  mainRepoDir: string;
  hubRepoDir: string;
  pgContainerId: string;
  pgPort: number;
  dbUrls: Record<
    "hub_corp_a" | "hub_corp_b" | "personal_server" | "emp_zhangsan" | "emp_lisi" | "emp_wangwu",
    string
  >;
  controlToken: string;
  hubInternalToken: string;
  hubAKeys: Ed25519KeyPair;
  hubBKeys: Ed25519KeyPair;
  corpA: SeededEnterprise;
  corpB: SeededEnterprise;
  stubs: {
    computer: MockComputerStub;
    llm: MockLlmUpstreamStub;
    acp: MockAcpStub;
  };
  procs: {
    hubA: SpawnedProcess;
    hubB: SpawnedProcess;
    personal: SpawnedProcess;
    empZhangsan: SpawnedProcess;
    empLisi: SpawnedProcess;
    empWangwu: SpawnedProcess;
  };
  personalCredentials: { username: string; password: string };
  empCredentials: Record<"zhangsan" | "lisi" | "wangwu", { username: string; password: string; userId: string }>;
  stopProcess(name: keyof E2EHarness["procs"]): Promise<void>;
  startProcess(name: keyof E2EHarness["procs"]): Promise<void>;
  queryDb<T extends Record<string, unknown> = Record<string, unknown>>(
    dbKey: keyof E2EHarness["dbUrls"],
    sql: string,
    params?: unknown[]
  ): Promise<T[]>;
  signHubAPayload(payload: unknown): string;
  cleanup(): Promise<void>;
}

export function hashHubPassword(password: string): string {
  const salt = randomBytes(16);
  const N = 16384;
  const r = 8;
  const p = 1;
  const derived = scryptSync(password, salt, 64, { N, r, p });
  return `scrypt$${N}$${r}$${p}$${salt.toString("hex")}$${derived.toString("hex")}`;
}

export function generateEd25519KeyPair(): Ed25519KeyPair {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return {
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalizeJson(obj[key])}`).join(",")}}`;
}

export function signEd25519Canonical(payload: unknown, privateKeyPem: string): string {
  const canonical = canonicalizeJson(payload);
  const key = createPrivateKey(privateKeyPem);
  return cryptoSign(null, Buffer.from(canonical, "utf8"), key).toString("base64url");
}

export function computeSpacePartitionKey(
  spaceKind: "personal" | "enterprise",
  serverOrigin: string,
  enterpriseIdOrPersonal: string,
  userId: string
): string {
  const normalizedOrigin = new URL(serverOrigin).origin.toLowerCase();
  return createHash("sha256")
    .update(`${spaceKind}|${normalizedOrigin}|${enterpriseIdOrPersonal}|${userId}`)
    .digest("hex");
}

async function allocateFreePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      if (!address || typeof address === "string") {
        srv.close(() => rejectPort(new Error("Failed to allocate free TCP port")));
        return;
      }
      const { port } = address;
      srv.close(() => resolvePort(port));
    });
  });
}

function buildCleanBaseEnv(extra: Record<string, string>): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env.HOME ?? "/tmp",
    TMPDIR: "/tmp",
    NODE_ENV: "development",
    ...extra,
  };
}

async function runCmd(
  cmd: string[],
  options: { cwd?: string; env?: Record<string, string>; stdinText?: string } = {}
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn(cmd, {
    cwd: options.cwd,
    env: options.env,
    stdin: options.stdinText !== undefined ? new TextEncoder().encode(options.stdinText) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

async function waitForPostgres(port: number, timeoutMs = 25_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const url = `postgresql://outcomego:outcomego@127.0.0.1:${port}/postgres`;
  while (Date.now() < deadline) {
    const db = new SQL(url);
    try {
      await db.unsafe("SELECT 1");
      await db.close();
      return;
    } catch {
      await db.close().catch(() => {});
      await Bun.sleep(250);
    }
  }
  throw new Error(`Disposable PostgreSQL on port ${port} did not become ready in ${timeoutMs}ms`);
}

async function waitForHttpReady(
  url: string,
  healthPath: string,
  proc: ReturnType<typeof Bun.spawn>,
  logs: string[],
  timeoutMs = 30_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(
        `Process exited prematurely (code=${proc.exitCode}) before ${url}${healthPath} became ready.\nLogs:\n${logs.slice(-30).join("")}`
      );
    }
    try {
      const res = await fetch(`${url}${healthPath}`, { signal: AbortSignal.timeout(1500) });
      if (res.ok || res.status === 503) {
        if (res.ok) return;
      }
    } catch {
      // Wait and retry
    }
    await Bun.sleep(250);
  }
  throw new Error(
    `Service ${url}${healthPath} did not become ready within ${timeoutMs}ms.\nLogs:\n${logs.slice(-30).join("")}`
  );
}

function attachLogDrain(stream: ReadableStream<Uint8Array> | null, logs: string[]): void {
  if (!stream) return;
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        logs.push(text);
        if (logs.length > 200) logs.splice(0, logs.length - 200);
      }
    } catch {
      // ignore closed stream
    }
  })();
}

async function spawnManagedService(spec: {
  name: string;
  cmd: string[];
  cwd: string;
  env: Record<string, string>;
  port: number;
  healthPath: string;
}): Promise<SpawnedProcess> {
  const logs: string[] = [];
  const proc = Bun.spawn(spec.cmd, {
    cwd: spec.cwd,
    env: spec.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  attachLogDrain(proc.stdout, logs);
  attachLogDrain(proc.stderr, logs);

  const url = `http://127.0.0.1:${spec.port}`;
  try {
    await waitForHttpReady(url, spec.healthPath, proc, logs);
  } catch (err) {
    await terminateProcess(proc);
    throw err;
  }
  return {
    name: spec.name,
    proc,
    url,
    port: spec.port,
    logs,
    env: spec.env,
    cmd: spec.cmd,
    cwd: spec.cwd,
    healthPath: spec.healthPath,
  };
}

async function terminateProcess(proc: ReturnType<typeof Bun.spawn>): Promise<void> {
  if (proc.exitCode !== null) return;
  try {
    proc.kill("SIGTERM");
  } catch {
    return;
  }
  const exited = await Promise.race([
    proc.exited.then(() => true),
    Bun.sleep(3000).then(() => false),
  ]);
  if (!exited && proc.exitCode === null) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore
    }
    await proc.exited.catch(() => {});
  }
}

async function seedHubEnterprise(
  dbUrl: string,
  spec: {
    slug: string;
    displayName: string;
    entryDomains: string[];
    ownerUsername: string;
    ownerPassword: string;
    coOwnerUsername: string;
    coOwnerPassword: string;
    adminUsername: string;
    adminPassword: string;
    employees: Array<{
      key: string;
      username: string;
      password: string;
      displayName: string;
      memberType?: "EMPLOYEE" | "GUEST";
      roles?: Array<{ roleType: string }>;
    }>;
  }
): Promise<SeededEnterprise> {
  const db = new SQL({ url: dbUrl, max: 1 });
  try {
    return await db.begin(async (tx) => {
      const entRes = await tx.unsafe(
        `INSERT INTO enterprises (slug, display_name, status, entry_domains, auth_provider_ref)
         VALUES ($1, $2, 'ACTIVE', string_to_array($3, ','), 'local_password')
         RETURNING enterprise_id`,
        [spec.slug, spec.displayName, spec.entryDomains.join(",")]
      );
      const enterpriseId = entRes[0]!.enterprise_id as string;

      for (const domain of spec.entryDomains) {
        await tx.unsafe(
          `INSERT INTO enterprise_entry_domains (domain, enterprise_id) VALUES ($1, $2)`,
          [domain.toLowerCase(), enterpriseId]
        );
      }

      const insertMember = async (
        username: string,
        password: string,
        displayName: string,
        memberType: "EMPLOYEE" | "GUEST",
        roleTypes: string[]
      ): Promise<string> => {
        const normUser = username.toLowerCase();
        const extRef = `local:${normUser}`;
        await tx.unsafe(
          `INSERT INTO local_credentials (enterprise_id, username, external_identity_ref, display_name, email, password_hash)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [enterpriseId, normUser, extRef, displayName, `${normUser}@${spec.slug}.invalid`, hashHubPassword(password)]
        );
        const memRes = await tx.unsafe(
          `INSERT INTO members (enterprise_id, external_identity_ref, display_name, email, member_type, status, job_title, expires_at)
           VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6, $7)
           RETURNING member_id`,
          [
            enterpriseId,
            extRef,
            displayName,
            `${normUser}@${spec.slug}.invalid`,
            memberType,
            displayName,
            memberType === "GUEST" ? new Date(Date.now() + 7 * 86_400_000).toISOString() : null,
          ]
        );
        const memberId = memRes[0]!.member_id as string;
        for (const roleType of roleTypes) {
          await tx.unsafe(
            `INSERT INTO role_assignments (enterprise_id, member_id, role_type, scope_type, scope_id, status)
             VALUES ($1, $2, $3, 'ENTERPRISE', $1, 'ACTIVE')
             ON CONFLICT DO NOTHING`,
            [enterpriseId, memberId, roleType]
          );
        }
        return memberId;
      };

      const ownerMemberId = await insertMember(
        spec.ownerUsername,
        spec.ownerPassword,
        `${spec.displayName} Owner`,
        "EMPLOYEE",
        ["ENTERPRISE_OWNER"]
      );
      const coOwnerMemberId = await insertMember(
        spec.coOwnerUsername,
        spec.coOwnerPassword,
        `${spec.displayName} Co-Owner`,
        "EMPLOYEE",
        ["ENTERPRISE_OWNER"]
      );
      const adminMemberId = await insertMember(
        spec.adminUsername,
        spec.adminPassword,
        `${spec.displayName} Admin`,
        "EMPLOYEE",
        ["ENTERPRISE_ADMIN"]
      );

      const members: SeededEnterprise["members"] = {};
      for (const emp of spec.employees) {
        const mType = emp.memberType ?? "EMPLOYEE";
        const roles =
          emp.roles && emp.roles.length > 0
            ? emp.roles.map((r) => r.roleType)
            : [mType === "GUEST" ? "GUEST" : "MEMBER"];
        const memberId = await insertMember(emp.username, emp.password, emp.displayName, mType, roles);
        members[emp.key] = {
          memberId,
          username: emp.username,
          password: emp.password,
          displayName: emp.displayName,
        };
      }

      return {
        enterpriseId,
        slug: spec.slug,
        displayName: spec.displayName,
        ownerMemberId,
        ownerUsername: spec.ownerUsername,
        ownerPassword: spec.ownerPassword,
        coOwnerMemberId,
        coOwnerUsername: spec.coOwnerUsername,
        coOwnerPassword: spec.coOwnerPassword,
        adminMemberId,
        adminUsername: spec.adminUsername,
        adminPassword: spec.adminPassword,
        members,
      };
    });
  } finally {
    await db.close();
  }
}

async function setupMainServerOwnerCredentials(
  mainRepoDir: string,
  dbUrl: string,
  authSecret: string,
  authUrl: string,
  username: string,
  password: string,
  alignUserId?: string
): Promise<string> {
  const res = await runCmd(
    ["bun", "--no-env-file", "apps/server/src/main.ts", "owner-credentials"],
    {
      cwd: mainRepoDir,
      env: buildCleanBaseEnv({
        DATABASE_URL: dbUrl,
        OUTCOMEGO_AUTH_SECRET: authSecret,
        OUTCOMEGO_AUTH_URL: authUrl,
      }),
      stdinText: JSON.stringify({ operation: "setup", username, password }),
    }
  );
  if (res.exitCode !== 0) {
    throw new Error(`owner-credentials setup failed for ${username}: ${res.stderr || res.stdout}`);
  }

  const db = new SQL({ url: dbUrl, max: 1 });
  try {
    const userRes = await db.unsafe(`SELECT id FROM "outcomego_user" LIMIT 1`);
    const currentId = userRes[0]?.id as string | undefined;
    if (!currentId) throw new Error(`No user row created for ${username}`);
    if (alignUserId && alignUserId !== currentId) {
      await db.begin(async (tx) => {
        const accRes = await tx.unsafe(
          `SELECT id, issuer, "providerId", password FROM "outcomego_account" WHERE "userId" = $1`,
          [currentId]
        );
        const userRow = await tx.unsafe(
          `SELECT name, email, "emailVerified", username FROM "outcomego_user" WHERE id = $1`,
          [currentId]
        );
        const u = userRow[0]!;
        await tx.unsafe(`DELETE FROM "outcomego_account" WHERE "userId" = $1`, [currentId]);
        await tx.unsafe(`DELETE FROM "outcomego_user" WHERE id = $1`, [currentId]);
        await tx.unsafe(
          `INSERT INTO "outcomego_user" (id, name, email, "emailVerified", username, "createdAt", "updatedAt")
           VALUES ($1, $2, $3, $4, $5, NOW(), NOW())`,
          [alignUserId, u.name, u.email, u.emailVerified, u.username]
        );
        for (const acc of accRes) {
          await tx.unsafe(
            `INSERT INTO "outcomego_account" (id, issuer, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
             VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())`,
            [acc.id, acc.issuer, alignUserId, acc.providerId, alignUserId, acc.password]
          );
        }
      });
      return alignUserId;
    }
    return currentId;
  } finally {
    await db.close();
  }
}

export async function httpRequest<T = any>(
  baseUrl: string,
  method: string,
  path: string,
  options: {
    token?: string;
    cookie?: string;
    headers?: Record<string, string>;
    body?: unknown;
    timeoutMs?: number;
  } = {}
): Promise<HttpResponse<T>> {
  const headers: Record<string, string> = {
    ...(options.headers ?? {}),
  };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.cookie) headers.Cookie = options.cookie;
  if (options.body !== undefined && !headers["content-type"]) {
    headers["content-type"] = "application/json";
  }

  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
  });
  const rawText = await res.text();
  let data: any = null;
  try {
    data = rawText ? JSON.parse(rawText) : null;
  } catch {
    data = rawText;
  }
  return {
    status: res.status,
    ok: res.ok,
    headers: res.headers,
    data,
    rawText,
  };
}

export async function loginMainServer(
  baseUrl: string,
  username: string,
  password: string
): Promise<{ status: number; token: string | null; cookie: string | null; data: any }> {
  const res = await httpRequest(baseUrl, "POST", "/api/auth/login", {
    headers: {
      origin: baseUrl,
      "content-type": "application/json",
    },
    body: { username, password },
  });
  const token = res.headers.get("set-auth-token");
  const setCookie = res.headers.get("set-cookie");
  const cookie = setCookie ? setCookie.split(";")[0] ?? null : null;
  return { status: res.status, token, cookie, data: res.data };
}

export async function loginHub(
  hubUrl: string,
  params: {
    enterpriseId?: string;
    enterpriseSlug?: string;
    username: string;
    password: string;
    clientVersion?: string;
    clientCapabilities?: readonly string[];
    spaceIntent?: "enterprise" | "personal";
    inviteToken?: string;
    hostHeader?: string;
  }
): Promise<{ status: number; token: string | null; data: any; headers: Headers }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "X-OutcomeGo-Client-Version": params.clientVersion ?? "0.2.0",
    "X-OutcomeGo-Client-Capabilities": (params.clientCapabilities ?? FULL_CLIENT_CAPABILITIES).join(","),
  };
  if (params.spaceIntent) headers["X-OutcomeGo-Space-Intent"] = params.spaceIntent;
  if (params.hostHeader) headers["X-OutcomeGo-Enterprise-Host"] = params.hostHeader;
  const res = await httpRequest(hubUrl, "POST", "/api/auth/login", {
    headers,
    body: {
      ...(params.enterpriseId ? { enterpriseId: params.enterpriseId } : {}),
      ...(params.enterpriseSlug ? { enterpriseSlug: params.enterpriseSlug } : {}),
      username: params.username,
      password: params.password,
      ...(params.inviteToken ? { inviteToken: params.inviteToken } : {}),
      ...(params.spaceIntent ? { spaceIntent: params.spaceIntent } : {}),
    },
  });
  return {
    status: res.status,
    token: res.headers.get("set-auth-token"),
    data: res.data,
    headers: res.headers,
  };
}

export async function bootstrapHarness(): Promise<E2EHarness> {
  const mainRepoDir = resolve(import.meta.dir, "../..");
  const hubRepoDir = resolve(
    process.env.HUB_REPO_DIR ?? join(mainRepoDir, "data", "outcomego-hub")
  );
  const runId = `${Date.now()}-${randomBytes(3).toString("hex")}`;
  const tmpRoot = `/tmp/og-e2e-${runId}`;
  await mkdir(tmpRoot, { recursive: true });

  const controlToken = `e2e-ctrl-${randomBytes(12).toString("hex")}`;
  const hubInternalToken = `e2e-hub-internal-${randomBytes(12).toString("hex")}`;
  const authSecret = `e2e-auth-secret-${randomBytes(24).toString("hex")}`;
  const hubAKeys = generateEd25519KeyPair();
  const hubBKeys = generateEd25519KeyPair();

  let pgContainerId = "";
  const allProcs: SpawnedProcess[] = [];
  let computerStub: MockComputerStub | null = null;
  let llmStub: MockLlmUpstreamStub | null = null;
  let acpStub: MockAcpStub | null = null;
  let cleaned = false;

  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    await Promise.all(allProcs.map((p) => terminateProcess(p.proc).catch(() => {})));
    computerStub?.close();
    llmStub?.close();
    acpStub?.close();
    if (pgContainerId) {
      await runCmd(["docker", "rm", "-f", "-v", pgContainerId]).catch(() => {});
    }
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  };

  const onSignal = (sig: string) => {
    console.error(`\n[e2e] Received ${sig}, cleaning up disposable resources...`);
    void cleanup().finally(() => process.exit(130));
  };
  process.once("SIGINT", () => onSignal("SIGINT"));
  process.once("SIGTERM", () => onSignal("SIGTERM"));

  try {
    console.log(`[e2e] Starting disposable in-memory PostgreSQL container (runId=${runId})...`);
    const dockerRun = await runCmd([
      "docker",
      "run",
      "--rm",
      "-d",
      "--tmpfs",
      "/var/lib/postgresql/data",
      "-p",
      "127.0.0.1:0:5432",
      "-e",
      "POSTGRES_USER=outcomego",
      "-e",
      "POSTGRES_PASSWORD=outcomego",
      "-e",
      "POSTGRES_DB=postgres",
      "--name",
      `og-e2e-pg-${runId}`,
      "postgres:17-alpine",
      "-c",
      "fsync=off",
    ]);
    if (dockerRun.exitCode !== 0) {
      throw new Error(`Failed to start Docker PostgreSQL: ${dockerRun.stderr}`);
    }
    pgContainerId = dockerRun.stdout.trim();

    const portOut = await runCmd(["docker", "port", pgContainerId, "5432/tcp"]);
    const portMatch = portOut.stdout.trim().match(/:(\d+)$/);
    if (!portMatch?.[1]) {
      throw new Error(`Failed to determine PostgreSQL host port: ${portOut.stdout}`);
    }
    const pgPort = Number(portMatch[1]);
    await waitForPostgres(pgPort);

    const dbNames = [
      "hub_corp_a",
      "hub_corp_b",
      "personal_server",
      "emp_zhangsan",
      "emp_lisi",
      "emp_wangwu",
    ] as const;

    const adminDb = new SQL(`postgresql://outcomego:outcomego@127.0.0.1:${pgPort}/postgres`);
    try {
      for (const name of dbNames) {
        await adminDb.unsafe(`CREATE DATABASE "${name}"`);
      }
    } finally {
      await adminDb.close();
    }

    const dbUrls = Object.fromEntries(
      dbNames.map((name) => [name, `postgresql://outcomego:outcomego@127.0.0.1:${pgPort}/${name}`])
    ) as E2EHarness["dbUrls"];

    console.log("[e2e] Running Hub independent migrations (hub_corp_a, hub_corp_b)...");
    for (const hubDb of ["hub_corp_a", "hub_corp_b"] as const) {
      const mig = await runCmd(["bun", "--no-env-file", "db/migrate.ts"], {
        cwd: hubRepoDir,
        env: buildCleanBaseEnv({ DATABASE_URL: dbUrls[hubDb] }),
      });
      if (mig.exitCode !== 0) {
        throw new Error(`Hub migration failed for ${hubDb}: ${mig.stderr || mig.stdout}`);
      }
    }

    console.log("[e2e] Running Main Server schema deploy (personal_server, emp_zhangsan, emp_lisi, emp_wangwu)...");
    for (const mainDb of ["personal_server", "emp_zhangsan", "emp_lisi", "emp_wangwu"] as const) {
      const dep = await runCmd(["bun", "--no-env-file", "packages/db/scripts/deploy-schema.ts"], {
        cwd: mainRepoDir,
        env: buildCleanBaseEnv({ DATABASE_URL: dbUrls[mainDb] }),
      });
      if (dep.exitCode !== 0) {
        throw new Error(`Main schema deploy failed for ${mainDb}: ${dep.stderr || dep.stdout}`);
      }
    }

    // Allocate ports for all 6 black-box servers
    const [hubAPort, hubBPort, personalPort, zhangsanPort, lisiPort, wangwuPort] =
      await Promise.all([
        allocateFreePort(),
        allocateFreePort(),
        allocateFreePort(),
        allocateFreePort(),
        allocateFreePort(),
        allocateFreePort(),
      ]);

    console.log("[e2e] Seeding Hub-A (Corp A) and Hub-B (Corp B) test organizations...");
    const corpA = await seedHubEnterprise(dbUrls.hub_corp_a, {
      slug: "corp-a",
      displayName: "Enterprise Corp A",
      entryDomains: ["corp-a.hub.local", `127.0.0.1:${hubAPort}`, "127.0.0.1"],
      ownerUsername: "owner_a",
      ownerPassword: "OwnerPassword1!",
      coOwnerUsername: "co_owner_a",
      coOwnerPassword: "CoOwnerPassword1!",
      adminUsername: "admin_a",
      adminPassword: "AdminPassword1!",
      employees: [
        { key: "zhangsan", username: "zhangsan", password: "ZhangsanPassword1!", displayName: "Zhang San" },
        { key: "lisi", username: "lisi", password: "LisiPassword1!", displayName: "Li Si" },
        { key: "wangwu", username: "wangwu", password: "WangwuPassword1!", displayName: "Wang Wu" },
        {
          key: "auditor_export",
          username: "auditor_a",
          password: "AuditorPassword1!",
          displayName: "Auditor Export",
          roles: [{ roleType: "AUDITOR" }],
        },
        {
          key: "guest",
          username: "guest_ext",
          password: "GuestPassword1!",
          displayName: "External Guest",
          memberType: "GUEST",
          roles: [{ roleType: "GUEST" }],
        },
      ],
    });

    const corpB = await seedHubEnterprise(dbUrls.hub_corp_b, {
      slug: "corp-b",
      displayName: "Enterprise Corp B",
      entryDomains: ["corp-b.hub.local", `127.0.0.1:${hubBPort}`, "127.0.0.1"],
      ownerUsername: "owner_b",
      ownerPassword: "OwnerPassword1!",
      coOwnerUsername: "co_owner_b",
      coOwnerPassword: "CoOwnerPassword1!",
      adminUsername: "admin_b",
      adminPassword: "AdminPassword1!",
      employees: [
        { key: "zhangsan", username: "zhangsan", password: "ZhangsanCorpB1!", displayName: "Zhang San (Corp B)" },
      ],
    });

    console.log("[e2e] Starting local Mock Computer, Mock LLM, and Mock ACP stubs...");
    computerStub = startMockComputerStub(controlToken);
    llmStub = startMockLlmUpstreamStub();
    acpStub = startMockAcpStub();

    console.log("[e2e] Spawning Hub-A and Hub-B black-box subprocesses...");
    const hubA = await spawnManagedService({
      name: "hubA",
      cmd: ["bun", "--no-env-file", "apps/server/src/index.ts"],
      cwd: hubRepoDir,
      port: hubAPort,
      healthPath: "/healthz",
      env: buildCleanBaseEnv({
        DATABASE_URL: dbUrls.hub_corp_a,
        HUB_HOST: "127.0.0.1",
        HUB_PORT: String(hubAPort),
        HUB_INTERNAL_SERVICE_TOKEN: hubInternalToken,
        HUB_SIGNING_PRIVATE_KEY_PEM: hubAKeys.privateKeyPem,
        HUB_SIGNING_PUBLIC_KEY_PEM: hubAKeys.publicKeyPem,
        HUB_SIGNING_KEY_ID: "hub-a-ed25519-v1",
      }),
    });
    allProcs.push(hubA);

    const hubB = await spawnManagedService({
      name: "hubB",
      cmd: ["bun", "--no-env-file", "apps/server/src/index.ts"],
      cwd: hubRepoDir,
      port: hubBPort,
      healthPath: "/healthz",
      env: buildCleanBaseEnv({
        DATABASE_URL: dbUrls.hub_corp_b,
        HUB_HOST: "127.0.0.1",
        HUB_PORT: String(hubBPort),
        HUB_INTERNAL_SERVICE_TOKEN: hubInternalToken,
        HUB_SIGNING_PRIVATE_KEY_PEM: hubBKeys.privateKeyPem,
        HUB_SIGNING_PUBLIC_KEY_PEM: hubBKeys.publicKeyPem,
        HUB_SIGNING_KEY_ID: "hub-b-ed25519-v1",
      }),
    });
    allProcs.push(hubB);

    console.log("[e2e] Initializing Main Server owner credentials (personal + 3 employee instances)...");
    const personalCredentials = { username: "zhangsan_personal", password: "PersonalPassword1!" };
    await setupMainServerOwnerCredentials(
      mainRepoDir,
      dbUrls.personal_server,
      authSecret,
      `http://127.0.0.1:${personalPort}`,
      personalCredentials.username,
      personalCredentials.password
    );

    const empSpecs = [
      {
        key: "zhangsan" as const,
        dbKey: "emp_zhangsan" as const,
        port: zhangsanPort,
        instanceId: `inst-zhangsan-${runId}`,
        memberId: corpA.members.zhangsan!.memberId,
        username: "zhangsan_emp",
        password: "EmpZhangsan1!",
      },
      {
        key: "lisi" as const,
        dbKey: "emp_lisi" as const,
        port: lisiPort,
        instanceId: `inst-lisi-${runId}`,
        memberId: corpA.members.lisi!.memberId,
        username: "lisi_emp",
        password: "EmpLisiPassword1!",
      },
      {
        key: "wangwu" as const,
        dbKey: "emp_wangwu" as const,
        port: wangwuPort,
        instanceId: `inst-wangwu-${runId}`,
        memberId: corpA.members.wangwu!.memberId,
        username: "wangwu_emp",
        password: "EmpWangwuPassword1!",
      },
    ];

    const empCredentials = {} as E2EHarness["empCredentials"];
    for (const emp of empSpecs) {
      await setupMainServerOwnerCredentials(
        mainRepoDir,
        dbUrls[emp.dbKey],
        authSecret,
        `http://127.0.0.1:${emp.port}`,
        emp.username,
        emp.password,
        emp.memberId
      );
      empCredentials[emp.key] = {
        username: emp.username,
        password: emp.password,
        userId: emp.memberId,
      };
    }

    const prepareDirs = async (sub: string) => {
      const ws = join(tmpRoot, sub, "workspace");
      const ad = join(tmpRoot, sub, "agent-data");
      const as = join(tmpRoot, sub, "assets");
      await Promise.all([
        mkdir(ws, { recursive: true }),
        mkdir(ad, { recursive: true }),
        mkdir(as, { recursive: true }),
      ]);
      return { ws, ad, as };
    };

    console.log("[e2e] Spawning Main Servers (personal_server + emp_zhangsan + emp_lisi + emp_wangwu)...");
    const personalDirs = await prepareDirs("personal");
    const personal = await spawnManagedService({
      name: "personal",
      cmd: ["bun", "--no-env-file", "apps/server/src/main.ts"],
      cwd: mainRepoDir,
      port: personalPort,
      healthPath: "/api/auth/config",
      env: buildCleanBaseEnv({
        DATABASE_URL: dbUrls.personal_server,
        OUTCOMEGO_SERVER_HOST: "127.0.0.1",
        OUTCOMEGO_PORT: String(personalPort),
        OUTCOMEGO_SERVER_KIND: "personal",
        OUTCOMEGO_AUTH_MODE: "required",
        OUTCOMEGO_AUTH_SECRET: authSecret,
        OUTCOMEGO_AUTH_URL: `http://127.0.0.1:${personalPort}`,
        OUTCOMEGO_PUBLIC_URL: `http://127.0.0.1:${personalPort}`,
        OUTCOMEGO_CONTROL_TOKEN: controlToken,
        OUTCOMEGO_COMPUTER_URL: computerStub.normalUrl,
        OUTCOMEGO_WORKSPACE_ROOT: personalDirs.ws,
        OUTCOMEGO_AGENT_DATA_ROOT: personalDirs.ad,
        OUTCOMEGO_ASSET_ROOT: personalDirs.as,
        OUTCOMEGO_MANAGED_SKILLS: "false",
      }),
    });
    allProcs.push(personal);

    const empProcs: Record<"zhangsan" | "lisi" | "wangwu", SpawnedProcess> = {} as any;
    for (const emp of empSpecs) {
      const dirs = await prepareDirs(`emp_${emp.key}`);
      const proc = await spawnManagedService({
        name: `emp_${emp.key}`,
        cmd: ["bun", "--no-env-file", "apps/server/src/main.ts"],
        cwd: mainRepoDir,
        port: emp.port,
        healthPath: "/api/auth/config",
        env: buildCleanBaseEnv({
          DATABASE_URL: dbUrls[emp.dbKey],
          OUTCOMEGO_SERVER_HOST: "127.0.0.1",
          OUTCOMEGO_PORT: String(emp.port),
          OUTCOMEGO_SERVER_KIND: "enterprise_employee_instance",
          OUTCOMEGO_ENTERPRISE_ID: corpA.enterpriseId,
          OUTCOMEGO_ENTERPRISE_NAME: corpA.displayName,
          OUTCOMEGO_HUB_URL: hubA.url,
          OUTCOMEGO_INSTANCE_ID: emp.instanceId,
          OUTCOMEGO_HUB_INSTANCE_TOKEN: hubInternalToken,
          OUTCOMEGO_ENTERPRISE_OWNER_USER_ID: emp.memberId,
          OUTCOMEGO_AUTH_MODE: "required",
          OUTCOMEGO_AUTH_SECRET: authSecret,
          OUTCOMEGO_AUTH_URL: `http://127.0.0.1:${emp.port}`,
          OUTCOMEGO_PUBLIC_URL: `http://127.0.0.1:${emp.port}`,
          OUTCOMEGO_CONTROL_TOKEN: controlToken,
          OUTCOMEGO_COMPUTER_URL: computerStub.normalUrl,
          OUTCOMEGO_WORKSPACE_ROOT: dirs.ws,
          OUTCOMEGO_AGENT_DATA_ROOT: dirs.ad,
          OUTCOMEGO_ASSET_ROOT: dirs.as,
          OUTCOMEGO_MANAGED_SKILLS: "false",
        }),
      });
      allProcs.push(proc);
      empProcs[emp.key] = proc;

      // Sync an initial default cloud computer allocation so enterprise employee instances can provision Bots
      const initSync = await httpRequest(proc.url, "POST", "/api/internal/execution-environments/sync", {
        token: controlToken,
        body: {
          allocationRevision: 1,
          enterpriseId: corpA.enterpriseId,
          ownerUserId: emp.memberId,
          allocations: [
            {
              hubAllocationId: `init-alloc-${emp.key}-${runId}`,
              name: "Default Cloud Computer",
              endpointUrl: computerStub.normalUrl,
              viewerHost: "127.0.0.1",
              role: "default",
              isolationTier: "standard",
              isolationRank: 1,
              lifecycleState: "ready",
              controlTokenEpoch: 1,
              allocationRevision: 1,
              policyRevision: 1,
              browserProfileMode: "default",
            },
          ],
        },
      });
      if (!initSync.ok) {
        throw new Error(`Failed to sync initial default computer for emp_${emp.key}: HTTP ${initSync.status} ${initSync.rawText}`);
      }
    }

    const procs: E2EHarness["procs"] = {
      hubA,
      hubB,
      personal,
      empZhangsan: empProcs.zhangsan,
      empLisi: empProcs.lisi,
      empWangwu: empProcs.wangwu,
    };

    const harness: E2EHarness = {
      runId,
      tmpRoot,
      mainRepoDir,
      hubRepoDir,
      pgContainerId,
      pgPort,
      dbUrls,
      controlToken,
      hubInternalToken,
      hubAKeys,
      hubBKeys,
      corpA,
      corpB,
      stubs: {
        computer: computerStub,
        llm: llmStub,
        acp: acpStub,
      },
      procs,
      personalCredentials,
      empCredentials,
      async stopProcess(name) {
        await terminateProcess(procs[name].proc);
      },
      async startProcess(name) {
        const current = procs[name];
        const restarted = await spawnManagedService({
          name: current.name,
          cmd: current.cmd,
          cwd: current.cwd,
          env: current.env,
          port: current.port,
          healthPath: current.healthPath,
        });
        procs[name] = restarted;
        allProcs.push(restarted);
      },
      async queryDb<T extends Record<string, unknown> = Record<string, unknown>>(
        dbKey: keyof E2EHarness["dbUrls"],
        sql: string,
        params: unknown[] = []
      ): Promise<T[]> {
        const db = new SQL(dbUrls[dbKey]);
        try {
          const rows = await db.unsafe(sql, params);
          return Array.from(rows) as T[];
        } finally {
          await db.close();
        }
      },
      signHubAPayload(payload: unknown): string {
        return signEd25519Canonical(payload, hubAKeys.privateKeyPem);
      },
      cleanup,
    };

    return harness;
  } catch (error) {
    await cleanup();
    throw error;
  }
}
