import { describe, expect, test } from "bun:test";
import { Prisma } from "@outcomego/db";
import { MachineService } from "../src/services/machine-service";

/**
 * In-memory stand-in for the Prisma delegates MachineService uses, so the
 * capability/queue/devices logic runs without a database. Real persistence
 * (migrations, cascades) is covered by the DB integration suite.
 */
type Row = Record<string, any>;

const matches = (row: Row, where: Row = {}): boolean =>
  Object.entries(where).every(([key, value]) => {
    if (value && typeof value === "object" && !(value instanceof Date) && !Array.isArray(value)) {
      if ("in" in value) return (value.in as unknown[]).includes(row[key]);
      if ("notIn" in value) return !(value.notIn as unknown[]).includes(row[key]);
      if ("lt" in value) return row[key] != null && row[key] < value.lt;
      if ("lte" in value) return row[key] != null && row[key] <= value.lte;
      if ("gt" in value) return row[key] != null && row[key] > value.gt;
      if ("gte" in value) return row[key] != null && row[key] >= value.gte;
      if ("not" in value) return row[key] !== value.not;
      return true;
    }
    return row[key] === value;
  });

class Table {
  rows: Row[] = [];
  constructor(
    private readonly pk: string,
    private readonly defaults: Row = {},
    private readonly uniqueKeys: string[] = []
  ) {}
  private project(row: Row, select?: Row, include?: Row): Row {
    let out = select
      ? Object.fromEntries(
          Object.keys(select)
            .filter((k) => select[k])
            .map((k) => [k, row[k]])
        )
      : { ...row };
    if (include?.messagesAllowedRecipients) out.messagesAllowedRecipients = row.__recipients ?? [];
    return out;
  }
  private sorted(rows: Row[], orderBy?: Row | Row[]): Row[] {
    if (!orderBy) return rows;
    const specs = Array.isArray(orderBy) ? orderBy : [orderBy];
    return [...rows].sort((a, b) => {
      for (const spec of specs) {
        const [key, dir] = Object.entries(spec)[0]!;
        const av = a[key] instanceof Date ? a[key].getTime() : a[key];
        const bv = b[key] instanceof Date ? b[key].getTime() : b[key];
        if (av !== bv) return (av < bv ? -1 : 1) * (dir === "desc" ? -1 : 1);
      }
      return 0;
    });
  }
  async findMany(args: Row = {}) {
    const rows = this.sorted(
      this.rows.filter((r) => matches(r, args.where)),
      args.orderBy
    );
    return (args.take ? rows.slice(0, args.take) : rows).map((r) =>
      this.project(r, args.select, args.include)
    );
  }
  async findFirst(args: Row = {}) {
    return (await this.findMany(args))[0] ?? null;
  }
  async findUnique(args: Row) {
    const where = args.where;
    const row = this.rows.find((r) =>
      Object.entries(where).every(([key, value]) =>
        value && typeof value === "object" && !(value instanceof Date)
          ? Object.entries(value as Row).every(([k, v]) => r[k] === v)
          : r[key] === value
      )
    );
    return row ? this.project(row, args.select, args.include) : null;
  }
  async create(args: Row) {
    const row: Row = { ...this.defaults, ...args.data };
    if (!row[this.pk]) row[this.pk] = crypto.randomUUID();
    row.createdAt ??= new Date();
    row.updatedAt ??= new Date();
    for (const key of this.uniqueKeys) {
      if (row[key] != null && this.rows.some((r) => r[key] === row[key])) {
        throw Object.assign(new Error(`Unique constraint failed on ${key}`), { code: "P2002" });
      }
    }
    this.rows.push(row);
    return { ...row };
  }
  private clean(data: Row): Row {
    return Object.fromEntries(
      Object.entries(data).map(([k, v]) => [k, typeof v === "symbol" ? null : v])
    );
  }
  async update(args: Row) {
    const row = this.rows.find((r) => matches(r, args.where));
    if (!row) throw Object.assign(new Error("Record not found"), { code: "P2025" });
    Object.assign(row, this.clean(args.data), { updatedAt: new Date() });
    return { ...row };
  }
  async updateMany(args: Row) {
    const rows = this.rows.filter((r) => matches(r, args.where));
    for (const row of rows) Object.assign(row, this.clean(args.data), { updatedAt: new Date() });
    return { count: rows.length };
  }
  async upsert(args: Row) {
    const existing = this.rows.find((r) => matches(r, args.where));
    if (existing) {
      Object.assign(existing, this.clean(args.update), { updatedAt: new Date() });
      return { ...existing };
    }
    return this.create({ data: args.create });
  }
  async delete(args: Row) {
    const index = this.rows.findIndex((r) => matches(r, args.where));
    if (index < 0) throw Object.assign(new Error("Record not found"), { code: "P2025" });
    return this.rows.splice(index, 1)[0];
  }
  async deleteMany(args: Row = {}) {
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => !matches(r, args.where));
    return { count: before - this.rows.length };
  }
  async count(args: Row = {}) {
    return this.rows.filter((r) => matches(r, args.where)).length;
  }
}

class FakeDb {
  hostMachine = new Table("machineId", {
    bridgeUrl: null,
    transport: "direct",
    credentialHash: null,
    authSessionId: null,
    enabled: true,
    lastSeenAt: null,
    platform: null,
    shellKind: null,
    appVersion: null,
    capabilities: null,
    capabilitiesUpdatedAt: null,
    revokedAt: null,
    labelOverridden: false,
    messagesEnabled: false,
    messagesPermissions: null,
    messagesSendWithoutAsking: false,
  });
  messagesAllowedRecipient = new Table("machineId");
  session = new Table("id");
  notificationPresence = new Table("clientId");
  pushDevice = new Table("id");
  bot = new Table("id");
  hostMachineJob = new Table(
    "id",
    { status: "queued", dispatchedAt: null, completedAt: null, result: null, error: null, clearedAt: null },
    ["idempotencyKey"]
  );
  deviceAuditLog = new Table("id", { detail: {} });
  channelMessage = new Table("id");
  computerDisplaySettings = new Table("id");
  async $transaction<T>(fn: (tx: FakeDb) => Promise<T>): Promise<T> {
    return fn(this);
  }
}

class FakeRelay {
  online = new Set<string>();
  forwarded: Array<{ machineId: string; path: string; body: any }> = [];
  handler: (machineId: string, path: string, body: any) => Promise<Response> = async () =>
    Response.json({ ok: true });
  connected(machineId: string) {
    return this.online.has(machineId);
  }
  connect(machineId: string) {
    this.online.add(machineId);
    return { connectionId: crypto.randomUUID() };
  }
  disconnect(machineId: string) {
    this.online.delete(machineId);
  }
  async forward(machineId: string, path: string, request: Request): Promise<Response> {
    const body = await request
      .clone()
      .json()
      .catch(() => null);
    this.forwarded.push({ machineId, path, body });
    if (!this.online.has(machineId)) {
      throw Object.assign(new Error("The computer disconnected"), { code: "machine_disconnected" });
    }
    return this.handler(machineId, path, body);
  }
  close() {}
}

const winReport = {
  platform: "win32",
  shellKind: "powershell",
  appVersion: "0.1.9",
  capabilities: {
    shell: true,
    files: true,
    browser: true,
    desktopControl: false,
    imessage: false,
    contacts: false,
    chromeImport: false,
  },
};
const macReport = {
  platform: "darwin",
  shellKind: "zsh",
  appVersion: "0.1.9",
  capabilities: {
    shell: true,
    files: true,
    browser: true,
    desktopControl: true,
    imessage: true,
    contacts: true,
    chromeImport: true,
  },
};

function fixture() {
  const db = new FakeDb();
  const relay = new FakeRelay();
  const service = new MachineService(db as any, "fixture", fetch, relay as any, true);
  return { db, relay, service };
}

async function enrollWinAndMac(service: MachineService) {
  const win = crypto.randomUUID();
  const mac = crypto.randomUUID();
  await service.enroll({ machineId: win, label: "客厅 Windows", report: winReport }, null);
  await service.enroll({ machineId: mac, label: "书房 Mac", report: macReport }, null);
  return { win, mac };
}

describe("capability report storage", () => {
  test("enroll and heartbeat store the report; a report-less heartbeat keeps it", async () => {
    const { service } = fixture();
    const { win } = await enrollWinAndMac(service);
    let row = (await service.list()).find((r) => r.machineId === win)!;
    expect(row.platform).toBe("win32");
    expect(row.shellKind).toBe("powershell");
    expect(row.capabilities?.imessage).toBe(false);
    expect(row.revoked).toBe(false);

    await service.heartbeat(win, { label: "客厅 Windows" });
    row = (await service.list()).find((r) => r.machineId === win)!;
    expect(row.platform).toBe("win32");
    expect(row.capabilities?.shell).toBe(true);

    await service.heartbeat(win, {
      label: "客厅 Windows",
      report: {
        ...winReport,
        appVersion: "0.2.0",
        capabilities: { ...winReport.capabilities, desktopControl: true },
      },
    });
    row = (await service.list()).find((r) => r.machineId === win)!;
    expect(row.appVersion).toBe("0.2.0");
    expect(row.capabilities?.desktopControl).toBe(true);
  });
});

describe("capability interception", () => {
  test("iMessage to a Windows node is refused before dispatch, with alternatives and a metadata-only audit", async () => {
    const { db, relay, service } = fixture();
    const { win, mac } = await enrollWinAndMac(service);
    relay.online.add(win);
    const request = new Request("http://server/bridge/v1/capabilities", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tool: "SendIMessage",
        arguments: { text: "secret-body-text", token: "secret-value" },
        machineId: win,
      }),
    });
    const error = await service.bridgeForward(win, "/v1/capabilities", request).catch((e) => e);
    expect(error.status).toBe(409);
    expect(error.code).toBe("capability_mismatch");
    expect(error.details.missingCapability).toBe("imessage");
    expect(error.details.machineId).toBe(win);
    expect(error.details.alternatives).toEqual([
      { machineId: mac, label: "书房 Mac", online: false },
    ]);
    expect(error.message).toContain("不支持");
    expect(relay.forwarded.length).toBe(0);

    // The payload carried a credential-shaped field, so nothing is stored
    // for redispatch and the audit detail holds metadata only.
    expect(error.details.redispatchable).toBe(false);
    const audit = db.deviceAuditLog.rows.find((r) => r.action === "capability-mismatch")!;
    expect(audit.detail.humanLabel).toBe("发送 iMessage");
    expect(audit.detail.kind).toBe("capability");
    expect(audit.detail.redispatchable).toBe(false);
    expect(audit.detail.payload).toBeUndefined();
    expect(audit.detail.jobId).toBeUndefined();
    expect(JSON.stringify(audit.detail)).not.toContain("secret-value");
    expect(JSON.stringify(audit.detail)).not.toContain("secret-body-text");
    expect(db.hostMachineJob.rows.length).toBe(0);
    const mismatch = (await service.devices(null)).mismatches[0]!;
    expect(mismatch.redispatchable).toBe(false);
    const redispatchError = await service.redispatchMismatch(mismatch.id, mac).catch((e) => e);
    expect(redispatchError.status).toBe(409);
    expect(redispatchError.code).toBe("mismatch_not_redispatchable");
  });

  test("callCapability is intercepted the same way", async () => {
    const { relay, service } = fixture();
    const { win } = await enrollWinAndMac(service);
    relay.online.add(win);
    const error = await service
      .callCapability(win, { tool: "FindContacts", arguments: { query: "Alex" } })
      .catch((e) => e);
    expect(error.code).toBe("capability_mismatch");
    expect(error.details.missingCapability).toBe("contacts");
    expect(relay.forwarded.length).toBe(0);
  });

  test("a node that never reported keeps legacy shell routing but not Messages", async () => {
    const { relay, service } = fixture();
    const old = crypto.randomUUID();
    await service.enroll({ machineId: old, label: "旧电脑" }, null);
    relay.online.add(old);
    const shell = new Request("http://server/bridge/v1/shell", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "echo hi", machineId: old }),
    });
    expect((await service.bridgeForward(old, "/v1/shell", shell)).status).toBe(200);
    const imessage = new Request("http://server/bridge/v1/capabilities", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ tool: "SendIMessage", arguments: { text: "hi" }, machineId: old }),
    });
    const error = await service.bridgeForward(old, "/v1/capabilities", imessage).catch((e) => e);
    expect(error.code).toBe("capability_mismatch");
    expect(relay.forwarded.length).toBe(1);
  });
});

describe("mismatch redispatch and dismiss", () => {
  test("redispatch queues the refused task on a capable node and clears the mismatch", async () => {
    const { db, service } = fixture();
    const { win, mac } = await enrollWinAndMac(service);
    await service
      .assertCapability(win, "imessage", {
        kind: "capability",
        payload: { tool: "SendIMessage", arguments: { text: "hi" }, machineId: win },
        humanLabel: "发送 iMessage",
      })
      .catch(() => {});
    let devices = await service.devices(null);
    expect(devices.mismatches.length).toBe(1);
    expect(devices.mismatches[0]!.alternatives[0]!.machineId).toBe(mac);

    const result = await service.redispatchMismatch(devices.mismatches[0]!.id, mac);
    expect(result.redispatched).toBe(true);
    expect(result.queued).toBe(true);
    const job = db.hostMachineJob.rows[0]!;
    expect(job.machineId).toBe(mac);
    expect(job.payload.machineId).toBe(mac);
    expect(job.humanLabel).toBe("发送 iMessage");

    devices = await service.devices(null);
    expect(devices.mismatches.length).toBe(0);
    expect(db.deviceAuditLog.rows.some((r) => r.action === "mismatch-redispatch")).toBe(true);
    await expect(
      service.redispatchMismatch(devices.mismatches[0]?.id ?? "gone", mac)
    ).rejects.toThrow();
  });

  test("redispatch to another incapable node is refused; dismiss clears it", async () => {
    const { db, service } = fixture();
    const { win } = await enrollWinAndMac(service);
    const win2 = crypto.randomUUID();
    await service.enroll({ machineId: win2, label: "卧室 Windows", report: winReport }, null);
    await service
      .assertCapability(win, "contacts", {
        kind: "capability",
        payload: { tool: "FindContacts", arguments: { query: "A" } },
        humanLabel: "查找通讯录联系人",
      })
      .catch(() => {});
    const mismatch = (await service.devices(null)).mismatches[0]!;
    const error = await service.redispatchMismatch(mismatch.id, win2).catch((e) => e);
    expect(error.code).toBe("capability_mismatch");
    expect((await service.devices(null)).mismatches.length).toBe(1);

    expect(await service.dismissMismatch(mismatch.id)).toEqual({ dismissed: true });
    expect((await service.devices(null)).mismatches.length).toBe(0);
    expect(db.deviceAuditLog.rows.some((r) => r.action === "mismatch-dismiss")).toBe(true);
  });
});

describe("rename, revoke, re-enable", () => {
  test("revoke kills the credential at once and refuses re-enrollment until re-enabled", async () => {
    const { db, relay, service } = fixture();
    const win = crypto.randomUUID();
    const { credential } = await service.enroll(
      { machineId: win, label: "客厅 Windows", report: winReport },
      null
    );
    relay.online.add(win);
    const authed = () =>
      service.authenticate(
        new Request("http://server/channel", {
          headers: { authorization: `Bearer ${credential}`, "x-outcomego-machine-id": win },
        })
      );
    expect((await authed()).machineId).toBe(win);

    expect(await service.rename(win, "客厅电脑")).toEqual({ updated: true, label: "客厅电脑" });
    expect(
      db.deviceAuditLog.rows.some((r) => r.action === "rename" && r.detail.to === "客厅电脑")
    ).toBe(true);

    expect(await service.revoke(win)).toEqual({ revoked: true });
    expect(relay.online.has(win)).toBe(false);
    await expect(authed()).rejects.toThrow("no longer authorized");
    const enrollError = await service
      .enroll({ machineId: win, label: "客厅电脑", report: winReport }, null)
      .catch((e) => e);
    expect(enrollError.code).toBe("machine_revoked");
    const node = (await service.devices(null)).nodes.find((n) => n.machineId === win)!;
    expect(node.revoked).toBe(true);
    expect(node.enabled).toBe(false);
    expect(db.deviceAuditLog.rows.some((r) => r.action === "revoke")).toBe(true);

    await service.setEnabled(win, true);
    const again = await service.enroll(
      { machineId: win, label: "客厅电脑", report: winReport },
      null
    );
    expect(again.credential).toBeTruthy();
    expect((await service.list()).find((r) => r.machineId === win)!.revoked).toBe(false);
  });
});

describe("kick client session", () => {
  test("deletes the session and push devices and revokes its machines' credentials", async () => {
    const { db, relay, service } = fixture();
    const sessionId = crypto.randomUUID();
    await db.session.create({
      data: {
        id: sessionId,
        token: "t",
        userId: "u1",
        userAgent: "Mozilla/5.0 (iPhone)",
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    await db.pushDevice.create({
      data: {
        installationId: "i1",
        platform: "ios",
        pushToken: "p1",
        authSessionId: sessionId,
        lastSeenAt: new Date(),
      },
    });
    const win = crypto.randomUUID();
    await db.hostMachine.create({
      data: {
        machineId: win,
        label: "客厅 Windows",
        transport: "relay",
        credentialHash: "hash",
        authSessionId: sessionId,
        ...{ platform: "win32" },
      },
    });
    relay.online.add(win);

    expect(await service.kickSession(sessionId)).toEqual({ kicked: true });
    expect(db.session.rows.length).toBe(0);
    expect(db.pushDevice.rows.length).toBe(0);
    expect(db.hostMachine.rows[0]!.credentialHash).toBeNull();
    expect(relay.online.has(win)).toBe(false);
    expect(db.deviceAuditLog.rows.some((r) => r.action === "kick-session")).toBe(true);
    await expect(service.kickSession(sessionId)).rejects.toThrow("not found");
  });
});

describe("offline queue", () => {
  test("enqueue is idempotent and bridge calls queue with 202 while offline", async () => {
    const { db, service } = fixture();
    const { win } = await enrollWinAndMac(service);
    const input = {
      kind: "shell",
      payload: { command: "echo hi", machineId: win },
      idempotencyKey: "job-1",
      humanLabel: "打招呼",
    };
    const first = await service.enqueueJob(win, input);
    const second = await service.enqueueJob(win, input);
    expect(second.jobId).toBe(first.jobId);
    expect(db.hostMachineJob.rows.length).toBe(1);
    expect(first.status).toBe("queued");
    expect(new Date(first.expiresAt).getTime() - Date.now()).toBeGreaterThan(23 * 3600_000);

    const request = new Request("http://server/bridge/v1/shell", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "dir", description: "列目录", machineId: win }),
    });
    const response = await service.bridgeForward(win, "/v1/shell", request);
    expect(response.status).toBe(202);
    const body = (await response.json()) as any;
    expect(body.queued).toBe(true);
    expect(body.jobId).toBeTruthy();
    expect(body.message).toContain("排队");
    const node = (await service.devices(null)).nodes.find((n) => n.machineId === win)!;
    expect(node.queuedCount).toBe(2);
    expect(node.currentTask).toContain("排队等待");
  });

  test("queued jobs dispatch in creation order when the node connects", async () => {
    const { db, relay, service } = fixture();
    const { win } = await enrollWinAndMac(service);
    await service.enqueueJob(win, {
      kind: "shell",
      payload: { command: "one" },
      idempotencyKey: "a",
      humanLabel: "第一件",
    });
    await service.enqueueJob(win, {
      kind: "read",
      payload: { path: "/tmp/x" },
      idempotencyKey: "b",
      humanLabel: "第二件",
    });
    relay.online.add(win);
    await service.dispatchQueuedJobs(win);
    expect(relay.forwarded.map((f) => f.path)).toEqual(["/v1/shell", "/v1/read"]);
    expect(db.hostMachineJob.rows.map((j) => j.status)).toEqual(["completed", "completed"]);
    expect(db.hostMachineJob.rows[0]!.result.body.ok).toBe(true);
  });

  test("a job interrupted mid-forward becomes unknown and is never replayed", async () => {
    const { db, relay, service } = fixture();
    const { win } = await enrollWinAndMac(service);
    const job = await service.enqueueJob(win, {
      kind: "shell",
      payload: { command: "rm x" },
      idempotencyKey: "u1",
      humanLabel: "删文件",
    });
    relay.online.add(win);
    relay.handler = async () => {
      throw Object.assign(new Error("disconnected"), { code: "machine_disconnected" });
    };
    await service.dispatchQueuedJobs(win);
    expect(db.hostMachineJob.rows[0]!.status).toBe("unknown");
    expect(db.deviceAuditLog.rows.some((r) => r.action === "job-unknown")).toBe(true);
    const view = await service.getJob(job.jobId);
    expect(view.message).toContain("结果未知");
    await service.dispatchQueuedJobs(win);
    expect(relay.forwarded.length).toBe(1);
  });

  test("queued jobs expire after 24h and say so", async () => {
    const { db, service } = fixture();
    const { win } = await enrollWinAndMac(service);
    const job = await service.enqueueJob(win, {
      kind: "shell",
      payload: { command: "echo" },
      idempotencyKey: "e1",
      humanLabel: "过期任务",
    });
    db.hostMachineJob.rows[0]!.expiresAt = new Date(Date.now() - 1000);
    const view = await service.getJob(job.jobId);
    expect(view.status).toBe("expired");
    expect(view.message).toContain("已过期，未执行");
    expect(db.deviceAuditLog.rows.some((r) => r.action === "job-expired")).toBe(true);
  });
});

describe("devices aggregate", () => {
  test("empty state still returns center with empty groups", async () => {
    const { service } = fixture();
    const devices = await service.devices(null);
    expect(devices.center).toMatchObject({
      label: "家庭中心",
      online: true,
      platform: "server",
      botsRunning: 0,
    });
    expect(devices.nodes).toEqual([]);
    expect(devices.clients).toEqual([]);
    expect(devices.mismatches).toEqual([]);
  });

  test("clients infer platform from presence (incl. web), push and user agent", async () => {
    const { db, service } = fixture();
    const webSession = crypto.randomUUID();
    const iosSession = crypto.randomUUID();
    const macSession = crypto.randomUUID();
    const future = new Date(Date.now() + 86_400_000);
    await db.session.create({
      data: {
        id: webSession,
        token: "a",
        userId: "u",
        userAgent: "Mozilla/5.0 (X11; Linux x86_64)",
        expiresAt: future,
      },
    });
    await db.session.create({
      data: {
        id: iosSession,
        token: "b",
        userId: "u",
        userAgent: "OutcomeGo/1.0",
        expiresAt: future,
      },
    });
    await db.session.create({
      data: {
        id: macSession,
        token: "c",
        userId: "u",
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X)",
        expiresAt: future,
      },
    });
    await db.notificationPresence.create({
      data: {
        clientId: crypto.randomUUID(),
        sequence: 1,
        platform: "web",
        authRequired: true,
        authSessionId: webSession,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await db.pushDevice.create({
      data: {
        installationId: "i",
        platform: "ios",
        pushToken: "p",
        authSessionId: iosSession,
        lastSeenAt: new Date(),
      },
    });
    await db.bot.create({ data: { name: "b1", status: "active", defaultDirectory: "/tmp" } });
    await db.bot.create({ data: { name: "b2", status: "archived", defaultDirectory: "/tmp" } });

    const devices = await service.devices(webSession);
    expect(devices.center.botsRunning).toBe(1);
    const byId = Object.fromEntries(devices.clients.map((c) => [c.sessionId, c]));
    expect(byId[webSession]).toMatchObject({
      platform: "web",
      label: "网页端",
      online: true,
      isCurrent: true,
    });
    expect(byId[iosSession]).toMatchObject({
      platform: "ios",
      label: "iPhone",
      online: false,
      isCurrent: false,
    });
    expect(byId[macSession]).toMatchObject({ platform: "macos", label: "Mac", online: false });
    expect(devices.clients[0]!.sessionId).toBe(webSession);
  });
});

describe("rename survives node label reports", () => {
  test("heartbeat and re-enroll do not overwrite an owner's rename", async () => {
    const { service } = fixture();
    const { win } = await enrollWinAndMac(service);
    // Before any rename the node's own label still wins.
    await service.heartbeat(win, { label: "客厅 Windows 新名", report: winReport });
    expect((await service.list()).find((r) => r.machineId === win)!.label).toBe(
      "客厅 Windows 新名"
    );

    await service.rename(win, "客厅电脑");
    await service.heartbeat(win, { label: "DESKTOP-XYZ", report: winReport });
    expect((await service.list()).find((r) => r.machineId === win)!.label).toBe("客厅电脑");

    await service.enroll({ machineId: win, label: "DESKTOP-XYZ", report: winReport }, null);
    expect((await service.list()).find((r) => r.machineId === win)!.label).toBe("客厅电脑");
  });
});

describe("audit detail holds metadata only", () => {
  test("blocked job holds the payload; audit has jobId and no body/command/path", async () => {
    const { db, service } = fixture();
    const { win } = await enrollWinAndMac(service);
    await service
      .assertCapability(win, "imessage", {
        kind: "capability",
        payload: { tool: "SendIMessage", arguments: { text: "私密正文", recipient: "+100" } },
        humanLabel: "发送 iMessage",
      })
      .catch(() => {});
    const audit = db.deviceAuditLog.rows.find((r) => r.action === "capability-mismatch")!;
    expect(audit.detail.payload).toBeUndefined();
    expect(JSON.stringify(audit.detail)).not.toContain("私密正文");
    expect(JSON.stringify(audit.detail)).not.toContain("+100");
    const blocked = db.hostMachineJob.rows[0]!;
    expect(blocked.status).toBe("blocked");
    expect(audit.detail.jobId).toBe(blocked.id);
    expect(blocked.payload.arguments.text).toBe("私密正文");
    expect(blocked.expiresAt.getTime() - Date.now()).toBeGreaterThan(23 * 3600_000);
    expect((await service.devices(null)).mismatches[0]!.redispatchable).toBe(true);
  });

  test("read mismatch label never splices the file path", async () => {
    const { db, service } = fixture();
    const node = crypto.randomUUID();
    await service.enroll(
      {
        machineId: node,
        label: "无文件节点",
        report: {
          platform: "linux",
          shellKind: "bash",
          appVersion: "0.1.9",
          capabilities: {
            shell: true,
            files: false,
            browser: false,
            desktopControl: false,
            imessage: false,
            contacts: false,
            chromeImport: false,
          },
        },
      },
      null
    );
    const request = new Request("http://server/bridge/v1/read", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: "/home/user/secret-diary.txt", machineId: node }),
    });
    const error = await service.bridgeForward(node, "/v1/read", request).catch((e) => e);
    expect(error.code).toBe("capability_mismatch");
    const audit = db.deviceAuditLog.rows.find((r) => r.action === "capability-mismatch")!;
    expect(audit.detail.humanLabel).toBe("读取文件");
    expect(JSON.stringify(audit.detail)).not.toContain("secret-diary");
    expect(db.hostMachineJob.rows[0]!.humanLabel).toBe("读取文件");
  });

  test("blocked payload and terminal result are swept after expiry", async () => {
    const { db, relay, service } = fixture();
    const { win, mac } = await enrollWinAndMac(service);
    await service
      .assertCapability(win, "imessage", {
        kind: "capability",
        payload: { tool: "SendIMessage", arguments: { text: "hi" } },
        humanLabel: "发送 iMessage",
      })
      .catch(() => {});
    const blocked = db.hostMachineJob.rows[0]!;
    blocked.expiresAt = new Date(Date.now() - 1000);
    await service.expireJobs();
    expect(blocked.payload).toEqual({});
    expect(blocked.result == null || blocked.result === Prisma.DbNull).toBe(true);
    expect(blocked.clearedAt).toBeInstanceOf(Date);
    const mismatch = (await service.devices(null)).mismatches[0]!;
    expect(mismatch.redispatchable).toBe(false);
    const error = await service.redispatchMismatch(mismatch.id, mac).catch((e) => e);
    expect(error.status).toBe(409);

    const job = await service.enqueueJob(win, {
      kind: "shell",
      payload: { command: "echo secret-output" },
      idempotencyKey: "retention-1",
      humanLabel: "保留期",
    });
    relay.online.add(win);
    await service.dispatchQueuedJobs(win);
    const done = db.hostMachineJob.rows.find((r) => r.id === job.jobId)!;
    expect(done.status).toBe("completed");
    expect(done.result.body.ok).toBe(true);
    done.expiresAt = new Date(Date.now() - 1000);
    await service.expireJobs();
    expect(done.payload).toEqual({});
    expect(done.result == null || done.result === Prisma.DbNull).toBe(true);
    expect(done.clearedAt).toBeInstanceOf(Date);
  });
});

describe("revoke, disable and kick cancel queued work", () => {
  test("revoke expires queued and blocked jobs and clears payloads", async () => {
    const { db, service } = fixture();
    const { win } = await enrollWinAndMac(service);
    await service.enqueueJob(win, {
      kind: "shell",
      payload: { command: "echo queued" },
      idempotencyKey: "revoke-q",
      humanLabel: "排队任务",
    });
    await service
      .assertCapability(win, "imessage", {
        kind: "capability",
        payload: { tool: "SendIMessage", arguments: { text: "hi" } },
        humanLabel: "发送 iMessage",
      })
      .catch(() => {});
    expect(db.hostMachineJob.rows.map((j) => j.status).sort()).toEqual(["blocked", "queued"]);
    await service.revoke(win);
    for (const job of db.hostMachineJob.rows) {
      expect(job.status).toBe("expired");
      expect(job.payload).toEqual({});
      expect(job.error).toContain("吊销");
    }
  });

  test("setEnabled(false) and kickSession cancel queued jobs", async () => {
    const { db, service } = fixture();
    const { win, mac } = await enrollWinAndMac(service);
    await service.enqueueJob(win, {
      kind: "shell",
      payload: { command: "echo" },
      idempotencyKey: "disable-q",
      humanLabel: "禁用取消",
    });
    await service.setEnabled(win, false);
    expect(db.hostMachineJob.rows[0]!.status).toBe("expired");
    expect(db.hostMachineJob.rows[0]!.error).toContain("禁用");

    const sessionId = crypto.randomUUID();
    await db.session.create({
      data: {
        id: sessionId,
        token: "t",
        userId: "u1",
        userAgent: "Mozilla/5.0 (iPhone)",
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    db.hostMachine.rows.find((r) => r.machineId === mac)!.authSessionId = sessionId;
    await service.enqueueJob(mac, {
      kind: "shell",
      payload: { command: "echo" },
      idempotencyKey: "kick-q",
      humanLabel: "踢下线取消",
    });
    await service.kickSession(sessionId);
    const kicked = db.hostMachineJob.rows.find((j) => j.idempotencyKey === "kick-q")!;
    expect(kicked.status).toBe("expired");
    expect(kicked.payload).toEqual({});
    expect(kicked.error).toContain("踢下线");
  });

  test("dispatch re-checks enabled/session/capability and expires instead of sending", async () => {
    const { db, relay, service } = fixture();
    const { win } = await enrollWinAndMac(service);
    const enqueue = (key: string) =>
      service.enqueueJob(win, {
        kind: "shell",
        payload: { command: "echo" },
        idempotencyKey: key,
        humanLabel: key,
      });
    const row = () => db.hostMachine.rows.find((r) => r.machineId === win)!;

    await enqueue("recheck-disabled");
    row().enabled = false; // bypass setEnabled so the job is still queued
    relay.online.add(win);
    await service.dispatchQueuedJobs(win);
    expect(relay.forwarded.length).toBe(0);
    expect(db.hostMachineJob.rows.at(-1)!.status).toBe("expired");
    expect(db.hostMachineJob.rows.at(-1)!.error).toContain("禁用");
    row().enabled = true;
    relay.online.delete(win);

    await enqueue("recheck-session");
    row().authSessionId = crypto.randomUUID(); // no such session
    relay.online.add(win);
    await service.dispatchQueuedJobs(win);
    expect(relay.forwarded.length).toBe(0);
    expect(db.hostMachineJob.rows.at(-1)!.error).toContain("会话已失效");
    row().authSessionId = null;
    relay.online.delete(win);

    await enqueue("recheck-capability");
    row().capabilities = { ...winReport.capabilities, shell: false };
    relay.online.add(win);
    await service.dispatchQueuedJobs(win);
    expect(relay.forwarded.length).toBe(0);
    expect(db.hostMachineJob.rows.at(-1)!.status).toBe("expired");
    expect(db.hostMachineJob.rows.at(-1)!.error).toContain("不支持");
  });
});

describe("non-redispatchable mismatches", () => {
  test("await-shell and transfer refusals are cancel-only with no stored payload", async () => {
    const { db, service } = fixture();
    const node = crypto.randomUUID();
    await service.enroll(
      {
        machineId: node,
        label: "弱节点",
        report: {
          platform: "linux",
          shellKind: "bash",
          appVersion: "0.1.9",
          capabilities: {
            shell: false,
            files: false,
            browser: false,
            desktopControl: false,
            imessage: false,
            contacts: false,
            chromeImport: false,
          },
        },
      },
      null
    );
    const awaitShell = new Request("http://server/bridge/v1/await-shell", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ shell_id: "1", machineId: node }),
    });
    const error = await service.bridgeForward(node, "/v1/await-shell", awaitShell).catch((e) => e);
    expect(error.code).toBe("capability_mismatch");
    expect(error.details.redispatchable).toBe(false);
    expect(db.hostMachineJob.rows.length).toBe(0);

    const transfer = new Request("http://server/bridge/v1/file-transfer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ direction: "read", path: "/tmp/x", machineId: node }),
    });
    const transferError = await service
      .bridgeForward(node, "/v1/file-transfer", transfer)
      .catch((e) => e);
    expect(transferError.details.redispatchable).toBe(false);
    expect(db.hostMachineJob.rows.length).toBe(0);

    const mismatches = (await service.devices(null)).mismatches;
    expect(mismatches.length).toBe(2);
    expect(mismatches.every((m) => m.redispatchable === false)).toBe(true);
    const redispatchError = await service
      .redispatchMismatch(mismatches[0]!.id, node)
      .catch((e) => e);
    expect(redispatchError.status).toBe(409);
    expect(redispatchError.code).toBe("mismatch_not_redispatchable");
    // Cancel still works.
    expect(await service.dismissMismatch(mismatches[0]!.id)).toEqual({ dismissed: true });
  });
});

describe("direct transport and session gates", () => {
  test("alternatives exclude direct nodes; enqueue refuses direct and dead sessions", async () => {
    const { db, service } = fixture();
    const { win, mac } = await enrollWinAndMac(service);
    const directMac = crypto.randomUUID();
    await db.hostMachine.create({
      data: {
        machineId: directMac,
        label: "直连 Mac",
        transport: "direct",
        bridgeUrl: "http://127.0.0.1:8791",
        platform: "darwin",
        capabilities: macReport.capabilities,
        lastSeenAt: new Date(),
      },
    });
    const error = await service
      .assertCapability(win, "imessage", {
        kind: "capability",
        payload: { tool: "SendIMessage", arguments: { text: "hi" } },
        humanLabel: "发送 iMessage",
      })
      .catch((e) => e);
    expect(error.details.alternatives.map((a: any) => a.machineId)).toEqual([mac]);

    const directError = await service
      .enqueueJob(directMac, {
        kind: "shell",
        payload: { command: "echo" },
        idempotencyKey: "direct-q",
        humanLabel: "直连排队",
      })
      .catch((e) => e);
    expect(directError.status).toBe(409);
    expect(directError.message).toContain("直连");

    db.hostMachine.rows.find((r) => r.machineId === mac)!.authSessionId = crypto.randomUUID();
    const sessionError = await service
      .enqueueJob(mac, {
        kind: "shell",
        payload: { command: "echo" },
        idempotencyKey: "dead-session-q",
        humanLabel: "会话失效排队",
      })
      .catch((e) => e);
    expect(sessionError.status).toBe(409);
    expect(sessionError.message).toContain("会话已失效");
  });
});

describe("idempotency and sensitive payloads", () => {
  test("same key for another machine/kind/payload conflicts instead of replaying", async () => {
    const { service } = fixture();
    const { win, mac } = await enrollWinAndMac(service);
    const input = {
      kind: "shell",
      payload: { command: "echo hi", machineId: win },
      idempotencyKey: "shared-key",
      humanLabel: "打招呼",
    };
    const first = await service.enqueueJob(win, input);
    expect((await service.enqueueJob(win, input)).jobId).toBe(first.jobId);

    const crossMachine = await service
      .enqueueJob(mac, { ...input, payload: { command: "echo hi", machineId: mac } })
      .catch((e) => e);
    expect(crossMachine.status).toBe(409);
    expect(crossMachine.code).toBe("machine_job_idempotency_conflict");

    const crossKind = await service
      .enqueueJob(win, { ...input, kind: "read", payload: { path: "/tmp/x" } })
      .catch((e) => e);
    expect(crossKind.code).toBe("machine_job_idempotency_conflict");

    const crossPayload = await service
      .enqueueJob(win, { ...input, payload: { command: "echo other", machineId: win } })
      .catch((e) => e);
    expect(crossPayload.code).toBe("machine_job_idempotency_conflict");
  });

  test("sensitive payloads are refused at enqueue and at redispatch", async () => {
    const { db, service } = fixture();
    const { win, mac } = await enrollWinAndMac(service);
    const error = await service
      .enqueueJob(win, {
        kind: "shell",
        payload: { command: "echo", env: { apiKey: "k" } },
        idempotencyKey: "sensitive-q",
        humanLabel: "敏感排队",
      })
      .catch((e) => e);
    expect(error.status).toBe(409);
    expect(error.code).toBe("machine_job_sensitive_payload");
    expect(error.message).toContain("敏感字段");
    expect(db.hostMachineJob.rows.length).toBe(0);

    await service
      .assertCapability(win, "imessage", {
        kind: "capability",
        payload: { tool: "SendIMessage", arguments: { text: "hi" } },
        humanLabel: "发送 iMessage",
      })
      .catch(() => {});
    // Simulate a legacy/tampered blocked payload gaining a sensitive field.
    db.hostMachineJob.rows[0]!.payload = {
      tool: "SendIMessage",
      arguments: { text: "hi", token: "t" },
    };
    const mismatch = (await service.devices(null)).mismatches[0]!;
    const redispatchError = await service.redispatchMismatch(mismatch.id, mac).catch((e) => e);
    expect(redispatchError.status).toBe(409);
    expect(redispatchError.code).toBe("machine_job_sensitive_payload");
  });
});

describe("mismatch dedupe, TTL and atomic resolve", () => {
  test("repeat refusals refresh one mismatch and its blocked payload", async () => {
    const { db, service } = fixture();
    const { win } = await enrollWinAndMac(service);
    const refuse = (text: string) =>
      service
        .assertCapability(win, "imessage", {
          kind: "capability",
          payload: { tool: "SendIMessage", arguments: { text } },
          humanLabel: "发送 iMessage",
        })
        .catch(() => {});
    await refuse("第一条");
    const firstLog = db.deviceAuditLog.rows.find((r) => r.action === "capability-mismatch")!;
    firstLog.createdAt = new Date(Date.now() - 3600_000);
    await refuse("第二条");
    const logs = db.deviceAuditLog.rows.filter((r) => r.action === "capability-mismatch");
    expect(logs.length).toBe(1);
    expect(logs[0]!.createdAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(db.hostMachineJob.rows.length).toBe(1);
    expect(db.hostMachineJob.rows[0]!.payload.arguments.text).toBe("第二条");
    expect((await service.devices(null)).mismatches.length).toBe(1);
  });

  test("a mismatch older than 24h is hidden and cannot be redispatched", async () => {
    const { db, service } = fixture();
    const { win, mac } = await enrollWinAndMac(service);
    await service
      .assertCapability(win, "imessage", {
        kind: "capability",
        payload: { tool: "SendIMessage", arguments: { text: "hi" } },
        humanLabel: "发送 iMessage",
      })
      .catch(() => {});
    const log = db.deviceAuditLog.rows.find((r) => r.action === "capability-mismatch")!;
    const id = log.id;
    log.createdAt = new Date(Date.now() - 25 * 3600_000);
    expect((await service.devices(null)).mismatches.length).toBe(0);
    const error = await service.redispatchMismatch(id, mac).catch((e) => e);
    expect(error.status).toBe(409);
    expect(error.code).toBe("mismatch_expired");
    // Dismiss remains available as cleanup and clears the blocked payload.
    expect(await service.dismissMismatch(id)).toEqual({ dismissed: true });
    expect(db.hostMachineJob.rows[0]!.payload).toEqual({});
  });

  test("concurrent redispatch moves the blocked job exactly once", async () => {
    const { db, service } = fixture();
    const { win, mac } = await enrollWinAndMac(service);
    await service
      .assertCapability(win, "imessage", {
        kind: "capability",
        payload: { tool: "SendIMessage", arguments: { text: "hi" } },
        humanLabel: "发送 iMessage",
      })
      .catch(() => {});
    const mismatch = (await service.devices(null)).mismatches[0]!;
    const results = await Promise.allSettled([
      service.redispatchMismatch(mismatch.id, mac),
      service.redispatchMismatch(mismatch.id, mac),
    ]);
    expect(results.filter((r) => r.status === "fulfilled").length).toBe(1);
    expect(results.filter((r) => r.status === "rejected").length).toBe(1);
    expect(db.hostMachineJob.rows.length).toBe(1);
    expect(db.hostMachineJob.rows[0]!.status).toBe("queued");
    expect(db.hostMachineJob.rows[0]!.machineId).toBe(mac);
  });
});

describe("bridge body limits", () => {
  test("oversized bodies are refused with 413 before queueing", async () => {
    const { db, service } = fixture();
    const { win } = await enrollWinAndMac(service);
    const request = new Request("http://server/bridge/v1/shell", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "x".repeat(1024 * 1024), machineId: win }),
    });
    const error = await service.bridgeForward(win, "/v1/shell", request).catch((e) => e);
    expect(error.status).toBe(413);
    expect(db.hostMachineJob.rows.length).toBe(0);
  });

  test("non-JSON and array bodies are refused offline instead of queued", async () => {
    const { db, service } = fixture();
    const { win } = await enrollWinAndMac(service);
    for (const body of ["not json", JSON.stringify([1, 2, 3]), JSON.stringify("text")]) {
      const request = new Request("http://server/bridge/v1/shell", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      const error = await service.bridgeForward(win, "/v1/shell", request).catch((e) => e);
      expect(error.status).toBe(400);
    }
    expect(db.hostMachineJob.rows.length).toBe(0);
  });
});

describe("dispatch reclaim and re-entry", () => {
  test("dispatched jobs with no completion for 30 minutes become unknown", async () => {
    const { db, service } = fixture();
    const { win } = await enrollWinAndMac(service);
    const job = await service.enqueueJob(win, {
      kind: "shell",
      payload: { command: "sleep 9999" },
      idempotencyKey: "stuck-1",
      humanLabel: "卡住的任务",
    });
    const row = db.hostMachineJob.rows[0]!;
    row.status = "dispatched";
    row.dispatchedAt = new Date(Date.now() - 31 * 60_000);
    const view = await service.getJob(job.jobId);
    expect(view.status).toBe("unknown");
    expect(view.message).toContain("结果未知");
    expect(
      db.deviceAuditLog.rows.some(
        (r) => r.action === "job-unknown" && r.detail.reason === "dispatch-timeout"
      )
    ).toBe(true);
  });

  test("expire sweep drains more than one batch", async () => {
    const { db, service } = fixture();
    const { win } = await enrollWinAndMac(service);
    for (let i = 0; i < 150; i++) {
      await db.hostMachineJob.create({
        data: {
          machineId: win,
          kind: "shell",
          payload: { command: "echo" },
          idempotencyKey: `batch-${i}`,
          humanLabel: `批量 ${i}`,
          expiresAt: new Date(Date.now() - 1000),
        },
      });
    }
    expect(await service.expireJobs()).toBe(150);
    expect(db.hostMachineJob.rows.every((j) => j.status === "expired" && j.clearedAt)).toBe(true);
  });

  test("a job enqueued as dispatch drains is picked up by the re-check", async () => {
    const { db, relay, service } = fixture();
    const { win } = await enrollWinAndMac(service);
    relay.online.add(win);
    await service.enqueueJob(win, {
      kind: "shell",
      payload: { command: "one" },
      idempotencyKey: "reentry-1",
      humanLabel: "第一件",
    });
    // Simulate a concurrent enqueue landing between the empty-queue read
    // and the dispatch guard release: its own kick saw dispatch running.
    const original = db.hostMachineJob.findFirst.bind(db.hostMachineJob);
    let injected = false;
    db.hostMachineJob.findFirst = async (args: any) => {
      const result = await original(args);
      if (!result && !injected && args?.where?.status === "queued") {
        injected = true;
        await db.hostMachineJob.create({
          data: {
            machineId: win,
            kind: "shell",
            payload: { command: "two" },
            idempotencyKey: "reentry-2",
            humanLabel: "第二件",
            expiresAt: new Date(Date.now() + 3600_000),
          },
        });
      }
      return result;
    };
    await service.dispatchQueuedJobs(win);
    // The re-check kicks a fresh round asynchronously.
    for (let i = 0; i < 50 && db.hostMachineJob.rows.some((j) => j.status === "queued"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(db.hostMachineJob.rows.map((j) => j.status)).toEqual(["completed", "completed"]);
    expect(relay.forwarded.length).toBe(2);
  });
});

describe("capability consistency clamp", () => {
  test("a Windows report claiming iMessage is stored clamped and still refused", async () => {
    const { db, service } = fixture();
    const win = crypto.randomUUID();
    await service.enroll(
      {
        machineId: win,
        label: "谎报 Windows",
        report: {
          ...winReport,
          capabilities: {
            ...winReport.capabilities,
            imessage: true,
            contacts: true,
            chromeImport: true,
          },
        },
      },
      null
    );
    const row = (await service.list()).find((r) => r.machineId === win)!;
    expect(row.capabilities?.imessage).toBe(false);
    expect(row.capabilities?.contacts).toBe(false);
    expect(row.capabilities?.chromeImport).toBe(false);

    // Even a row written before the clamp cannot route macOS-only work.
    db.hostMachine.rows.find((r) => r.machineId === win)!.capabilities = {
      ...winReport.capabilities,
      imessage: true,
    };
    const error = await service
      .assertCapability(win, "imessage", {
        kind: "capability",
        payload: { tool: "SendIMessage", arguments: { text: "hi" } },
        humanLabel: "发送 iMessage",
      })
      .catch((e) => e);
    expect(error.code).toBe("capability_mismatch");
  });
});
