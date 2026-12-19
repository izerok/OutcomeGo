import {
  ApiError,
  isComputerLifecycleState,
  isComputerRole,
  type BrowserProfileMode,
  type CloudComputerOsFamily,
  type CloudComputerOsInfo,
  type CloudComputerResourceUsage,
  type CloudComputerTelemetryItem,
  type ComputerLifecycleState,
  type ComputerRole,
  type CreatePersonalComputerInput,
  type DeletePersonalComputerResult,
  type EnvironmentAllocationDescriptor,
  type PersonalComputerTestResult,
  type UpdatePersonalComputerInput,
} from "@outcomego/contracts";
import type { Computer, Prisma, PrismaClient } from "@outcomego/db";
import { getServerSpaceConfig } from "../../space-mode";
import { appendSegmentedAuditEvent, metadataRecord, toJson } from "../service-utils";

export const DEFAULT_PERSONAL_COMPUTER_ID = "00000000-0000-0000-0000-000000000001";
export const DEFAULT_HEALTH_FRESHNESS_MS = 60_000;

const activeUserBotWhere = (): Prisma.BotWhereInput => ({
  status: { not: "archived" },
  subagentIdentity: { is: null },
  libraryTrashedAt: null,
  NOT: {
    spaceType: "enterprise",
    enterpriseLifecycleStatus: { in: ["handover_pending", "transferred"] },
  },
});

export const CONTROL_EPOCH_HEADER = "x-outcomego-control-epoch";
export const BROWSER_PROFILE_MODE_HEADER = "x-outcomego-browser-profile-mode";
export const DIRECTORY_SCOPE_HEADER = "x-outcomego-directory-scope";

const EXTRA_SENSITIVE_AUDIT_KEYS = new Set([
  "endpointUrl",
  "viewerHost",
  "password",
  "secret",
  "token",
  "controlToken",
  "_controlToken",
  "cookie",
  "cookies",
  "messageText",
  "privateMemory",
  "rawContent",
  "prompt",
  "prompts",
  "authorization",
]);

export const sanitizeExecutionAuditPayload = (
  payload: Record<string, unknown>
): Record<string, unknown> => {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (EXTRA_SENSITIVE_AUDIT_KEYS.has(key)) continue;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      result[key] = sanitizeExecutionAuditPayload(value as Record<string, unknown>);
    } else {
      result[key] = value;
    }
  }
  return result;
};

export interface PublicComputerView {
  id: string;
  name: string;
  hubAllocationId: string | null;
  role: ComputerRole;
  isDefault: boolean;
  isolationTier: string;
  isolationRank: number;
  lifecycleState: ComputerLifecycleState;
  status: Computer["status"];
  controlTokenEpoch: number;
  allocationRevision: number;
  policyRevision: number;
  browserProfileMode: BrowserProfileMode;
  hasControlToken: boolean;
  boundBotCount: number;
  notes: string | null;
  /** Exposed only in personal space; omitted in enterprise space. */
  endpointUrl?: string;
  expiresAt: string | null;
  lastSeenAt: string | null;
  capabilities: Record<string, unknown>;
}

export interface SyncEnvironmentAllocationsInput {
  allocationRevision: number;
  enterpriseId?: string | null;
  ownerUserId?: string | null;
  allocations: EnvironmentAllocationDescriptor[];
  actorUserId?: string | null;
}

export interface SyncEnvironmentAllocationsResult {
  accepted: boolean;
  idempotentReplay: boolean;
  allocationRevision: number;
  syncedCount: number;
  computers: PublicComputerView[];
}

export interface ComputerHealthProbeResult {
  computerId: string;
  healthy: boolean;
  status: Computer["status"];
  lifecycleState: ComputerLifecycleState;
  inferenceReady: boolean;
  inferenceAuthenticated: boolean;
  appliedPolicyRevision: number | null;
  policyState: string | null;
  error: string | null;
}

export interface ComputerRegistryOptions {
  defaultComputerUrl?: string;
  defaultViewerHost?: string;
  controlToken?: string;
  fetcher?: typeof fetch;
  healthFreshnessMs?: number;
  env?: () => NodeJS.ProcessEnv;
}

const normalizeEndpointUrl = (value: string): string => value.trim().replace(/\/+$/, "");

const isValidHttpUrl = (value: string): boolean => {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
};

const statusForLifecycleState = (state: ComputerLifecycleState): Computer["status"] => {
  switch (state) {
    case "ready":
      return "ready";
    case "provisioning":
      return "starting";
    case "degraded":
    case "draining":
      return "degraded";
    case "frozen":
    case "revoked":
    case "reclaimed":
      return "unavailable";
  }
};

const NON_HEALTH_OVERRIDABLE_STATES = new Set<ComputerLifecycleState>([
  "draining",
  "frozen",
  "revoked",
  "reclaimed",
]);

export class ComputerRegistry {
  private readonly defaultComputerUrl: string;
  private readonly defaultViewerHost: string;
  private readonly controlToken: string;
  private readonly fetcher: typeof fetch;
  readonly healthFreshnessMs: number;
  private readonly getEnv: () => NodeJS.ProcessEnv;

  constructor(
    private readonly prisma: PrismaClient,
    options: ComputerRegistryOptions = {}
  ) {
    this.defaultComputerUrl = normalizeEndpointUrl(
      options.defaultComputerUrl ?? process.env.OUTCOMEGO_COMPUTER_URL ?? "http://127.0.0.1:8790"
    );
    this.defaultViewerHost =
      options.defaultViewerHost ?? process.env.OUTCOMEGO_SCREEN_VIEWER_HOST ?? "127.0.0.1";
    this.controlToken =
      options.controlToken ?? process.env.OUTCOMEGO_CONTROL_TOKEN ?? "local-compose-only-change-me";
    this.fetcher = options.fetcher ?? fetch;
    this.healthFreshnessMs = options.healthFreshnessMs ?? DEFAULT_HEALTH_FRESHNESS_MS;
    this.getEnv = options.env ?? (() => process.env);
  }

  isEnterprise(): boolean {
    return getServerSpaceConfig(this.getEnv()).spaceKind === "enterprise";
  }

  resolveEndpointUrl(computer: Pick<Computer, "endpointUrl"> | null | undefined): string {
    const raw = computer?.endpointUrl?.trim();
    return raw ? normalizeEndpointUrl(raw) : this.defaultComputerUrl;
  }

  resolveViewerHost(computer: Pick<Computer, "viewerHost"> | null | undefined): string {
    const raw = computer?.viewerHost?.trim();
    return raw || this.defaultViewerHost;
  }

  resolveControlToken(computer: Pick<Computer, "capabilities"> | null | undefined): string {
    const rawCaps = metadataRecord(computer?.capabilities);
    const custom = typeof rawCaps._controlToken === "string" ? rawCaps._controlToken.trim() : "";
    return custom || this.controlToken;
  }

  private assertPersonalWritable(): void {
    if (this.isEnterprise()) {
      throw new ApiError(
        403,
        "enterprise_managed_read_only",
        "Cloud computers are managed by OutcomeGo Hub in enterprise space and cannot be modified here"
      );
    }
  }

  toPublicView(computer: Computer, boundBotCount = 0): PublicComputerView {
    const rawCaps = metadataRecord(computer.capabilities);
    // Strip secrets and internal connection details before exposing to clients.
    const {
      endpointUrl: _u,
      viewerHost: _v,
      _controlToken: rawControlToken,
      controlToken: _ct,
      notes: rawNotes,
      ...safeCaps
    } = rawCaps;
    const isPersonal = !this.isEnterprise();
    const hasCustomToken = typeof rawControlToken === "string" && rawControlToken.trim().length > 0;
    return {
      id: computer.id,
      name: computer.name,
      hubAllocationId: computer.hubAllocationId,
      role: computer.role,
      isDefault: computer.role === "default",
      isolationTier: computer.isolationTier,
      isolationRank: computer.isolationRank,
      lifecycleState: computer.lifecycleState,
      status: computer.status,
      controlTokenEpoch: computer.controlTokenEpoch,
      allocationRevision: computer.allocationRevision,
      policyRevision: computer.policyRevision,
      browserProfileMode: computer.browserProfileMode,
      hasControlToken: hasCustomToken || Boolean(this.controlToken),
      boundBotCount,
      notes: typeof rawNotes === "string" && rawNotes.trim().length > 0 ? rawNotes.trim() : null,
      ...(isPersonal ? { endpointUrl: this.resolveEndpointUrl(computer) } : {}),
      expiresAt: computer.expiresAt ? computer.expiresAt.toISOString() : null,
      lastSeenAt: computer.lastSeenAt ? computer.lastSeenAt.toISOString() : null,
      capabilities: safeCaps,
    };
  }

  /**
   * Ensures standalone personal deployments have a default Computer record pointing
   * to `OUTCOMEGO_COMPUTER_URL` so legacy single-computer behavior and `"global"` settings stay intact.
   * Respects user-customized personal computers once created or promoted to default.
   */
  async ensurePersonalDefaultComputer(): Promise<Computer> {
    const existingDefault = await this.prisma.computer.findFirst({
      where: {
        role: "default",
        lifecycleState: { notIn: ["revoked", "reclaimed"] },
      },
      orderBy: [{ createdAt: "asc" }],
    });
    if (existingDefault) {
      const caps = metadataRecord(existingDefault.capabilities);
      if (existingDefault.id === DEFAULT_PERSONAL_COMPUTER_ID && caps.userConfigured !== true) {
        if (
          existingDefault.endpointUrl !== this.defaultComputerUrl ||
          existingDefault.viewerHost !== this.defaultViewerHost
        ) {
          return this.prisma.computer.update({
            where: { id: existingDefault.id },
            data: {
              endpointUrl: this.defaultComputerUrl,
              viewerHost: this.defaultViewerHost,
            },
          });
        }
      }
      return existingDefault;
    }

    const existingSeed = await this.prisma.computer.findUnique({
      where: { id: DEFAULT_PERSONAL_COMPUTER_ID },
    });
    if (existingSeed) {
      return this.prisma.computer.update({
        where: { id: existingSeed.id },
        data: { role: "default" },
      });
    }

    const defaultCapabilities = {
      headless: false,
      graphical: true,
      browser: "chromium",
      fileManager: "thunar",
    };
    return this.prisma.computer.upsert({
      where: { id: DEFAULT_PERSONAL_COMPUTER_ID },
      create: {
        id: DEFAULT_PERSONAL_COMPUTER_ID,
        name: "OutcomeGo computer",
        status: "starting",
        endpointUrl: this.defaultComputerUrl,
        viewerHost: this.defaultViewerHost,
        role: "default",
        isolationTier: "standard",
        isolationRank: 0,
        lifecycleState: "ready",
        controlTokenEpoch: 1,
        allocationRevision: 0,
        policyRevision: 1,
        browserProfileMode: "shared",
        capabilities: defaultCapabilities,
      },
      update: {
        role: "default",
      },
    });
  }

  async ensureInitialized(): Promise<void> {
    if (!this.isEnterprise()) {
      await this.ensurePersonalDefaultComputer();
    }
  }

  async getComputer(computerId: string): Promise<Computer | null> {
    const found = await this.prisma.computer.findUnique({ where: { id: computerId } });
    if (found) return found;
    if (!this.isEnterprise() && computerId === DEFAULT_PERSONAL_COMPUTER_ID) {
      return this.ensurePersonalDefaultComputer();
    }
    return null;
  }

  async getByHubAllocationId(hubAllocationId: string): Promise<Computer | null> {
    return this.prisma.computer.findUnique({ where: { hubAllocationId } });
  }

  async getDefaultComputer(): Promise<Computer | null> {
    if (!this.isEnterprise()) {
      return this.ensurePersonalDefaultComputer();
    }
    return this.prisma.computer.findFirst({
      where: {
        role: "default",
        lifecycleState: { notIn: ["revoked", "reclaimed"] },
      },
      orderBy: [{ allocationRevision: "desc" }, { updatedAt: "desc" }],
    });
  }

  async listComputers(): Promise<Computer[]> {
    if (!this.isEnterprise()) {
      await this.ensurePersonalDefaultComputer();
      const rows = await this.prisma.computer.findMany({
        where: {
          lifecycleState: { notIn: ["revoked", "reclaimed"] },
        },
        orderBy: [{ createdAt: "asc" }],
      });
      return rows.sort((a, b) => {
        if (a.role === "default" && b.role !== "default") return -1;
        if (b.role === "default" && a.role !== "default") return 1;
        return a.createdAt.getTime() - b.createdAt.getTime();
      });
    }
    return this.prisma.computer.findMany({
      orderBy: [{ role: "asc" }, { isolationRank: "asc" }, { createdAt: "asc" }],
    });
  }

  async listPublicComputers(): Promise<PublicComputerView[]> {
    const computers = await this.listComputers();
    const hasDefault = computers.some((c) => c.role === "default");
    const [counts, unassignedDefaultCount] =
      computers.length > 0
        ? await Promise.all([
            this.prisma.bot.groupBy({
              by: ["assignedComputerId"],
              where: {
                ...activeUserBotWhere(),
                assignedComputerId: { in: computers.map((c) => c.id) },
              },
              _count: { _all: true },
            }),
            hasDefault
              ? this.prisma.bot.count({
                  where: {
                    ...activeUserBotWhere(),
                    assignedComputerId: null,
                    environmentMode: { not: "headless_only" },
                  },
                })
              : Promise.resolve(0),
          ])
        : [[], 0];
    const countMap = new Map<string, number>();
    for (const row of counts) {
      if (row.assignedComputerId) {
        countMap.set(row.assignedComputerId, row._count._all);
      }
    }
    return computers.map((computer) => {
      const explicitCount = countMap.get(computer.id) ?? 0;
      const boundCount =
        computer.role === "default" ? explicitCount + unassignedDefaultCount : explicitCount;
      return this.toPublicView(computer, boundCount);
    });
  }

  async getPublicComputerTelemetry(
    options: { timeoutMs?: number } = {}
  ): Promise<CloudComputerTelemetryItem[]> {
    const computers = await this.listComputers();
    const timeoutMs = options.timeoutMs ?? 2_500;

    const parseOsInfo = (raw: unknown): CloudComputerOsInfo | null => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      const obj = raw as Record<string, unknown>;
      if (typeof obj.name !== "string" || !obj.name.trim()) return null;
      const platform =
        obj.platform === "linux" || obj.platform === "darwin" || obj.platform === "win32"
          ? obj.platform
          : "unknown";
      const validFamilies: readonly CloudComputerOsFamily[] = [
        "debian",
        "ubuntu",
        "alpine",
        "fedora",
        "arch",
        "linux",
        "macos",
        "windows",
        "unknown",
      ];
      const family: CloudComputerOsFamily =
        typeof obj.family === "string" && (validFamilies as readonly string[]).includes(obj.family)
          ? (obj.family as CloudComputerOsFamily)
          : platform === "darwin"
            ? "macos"
            : platform === "win32"
              ? "windows"
              : platform === "linux"
                ? "linux"
                : "unknown";
      return {
        platform,
        name: obj.name.trim(),
        family,
        arch: typeof obj.arch === "string" && obj.arch.trim() ? obj.arch.trim() : null,
        release: typeof obj.release === "string" && obj.release.trim() ? obj.release.trim() : null,
      };
    };

    const parseFiniteNumber = (value: unknown): number | null =>
      typeof value === "number" && Number.isFinite(value) ? value : null;

    const parseResources = (raw: unknown): CloudComputerResourceUsage | null => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      const obj = raw as Record<string, unknown>;
      return {
        cpuPercent: parseFiniteNumber(obj.cpuPercent),
        memoryPercent: parseFiniteNumber(obj.memoryPercent),
        memoryUsedBytes: parseFiniteNumber(obj.memoryUsedBytes),
        memoryTotalBytes: parseFiniteNumber(obj.memoryTotalBytes),
        diskPercent: parseFiniteNumber(obj.diskPercent),
        diskUsedBytes: parseFiniteNumber(obj.diskUsedBytes),
        diskTotalBytes: parseFiniteNumber(obj.diskTotalBytes),
        sampledAt:
          typeof obj.sampledAt === "string" && obj.sampledAt.trim()
            ? obj.sampledAt
            : new Date().toISOString(),
      };
    };

    return Promise.all(
      computers.map(async (computer): Promise<CloudComputerTelemetryItem> => {
        const endpointUrl = this.resolveEndpointUrl(computer);
        const token = this.resolveControlToken(computer);
        const headers: Record<string, string> = {
          authorization: `Bearer ${token}`,
          [CONTROL_EPOCH_HEADER]: String(computer.controlTokenEpoch),
        };
        try {
          const res = await this.fetcher(
            new URL("/v1/system/telemetry", endpointUrl).toString(),
            {
              method: "GET",
              headers,
              signal: AbortSignal.timeout(timeoutMs),
            }
          );
          if (res.ok) {
            const body = (await res.json().catch(() => null)) as {
              os?: unknown;
              resources?: unknown;
            } | null;
            return {
              computerId: computer.id,
              reachable: true,
              os: parseOsInfo(body?.os),
              resources: parseResources(body?.resources),
              source: "computer",
            };
          }
          return {
            computerId: computer.id,
            reachable: res.status < 500,
            os: null,
            resources: null,
            source: "unavailable",
          };
        } catch {
          return {
            computerId: computer.id,
            reachable: false,
            os: null,
            resources: null,
            source: "unavailable",
          };
        }
      })
    );
  }

  async createPersonalComputer(input: CreatePersonalComputerInput): Promise<PublicComputerView> {
    this.assertPersonalWritable();

    const rawName = (input.displayName ?? input.name ?? "").trim();
    if (!rawName) {
      throw new ApiError(400, "invalid_request", "Computer name is required");
    }
    if (rawName.length > 120) {
      throw new ApiError(400, "invalid_request", "Computer name must be 120 characters or fewer");
    }
    if (typeof input.endpointUrl !== "string" || !isValidHttpUrl(input.endpointUrl.trim())) {
      throw new ApiError(
        400,
        "invalid_endpoint_url",
        "A valid HTTP or HTTPS endpointUrl is required"
      );
    }
    const normalizedEndpoint = normalizeEndpointUrl(input.endpointUrl);
    const browserProfileMode: BrowserProfileMode =
      input.browserProfileMode === "isolated" ? "isolated" : "shared";
    const notes =
      typeof input.notes === "string" && input.notes.trim().length > 0 ? input.notes.trim() : null;
    const customToken =
      typeof input.controlToken === "string" && input.controlToken.trim().length > 0
        ? input.controlToken.trim()
        : null;
    const viewerHost =
      typeof input.viewerHost === "string" && input.viewerHost.trim().length > 0
        ? input.viewerHost.trim()
        : new URL(normalizedEndpoint).hostname;

    await this.ensurePersonalDefaultComputer();

    const created = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.computer.findMany({
        where: { lifecycleState: { notIn: ["revoked", "reclaimed"] } },
      });
      if (existing.some((c) => c.name.trim().toLowerCase() === rawName.toLowerCase())) {
        throw new ApiError(
          409,
          "computer_name_conflict",
          `A cloud computer named "${rawName}" already exists`
        );
      }
      if (
        existing.some(
          (c) => this.resolveEndpointUrl(c).toLowerCase() === normalizedEndpoint.toLowerCase()
        )
      ) {
        throw new ApiError(
          409,
          "computer_endpoint_conflict",
          `A cloud computer with endpoint "${normalizedEndpoint}" already exists`
        );
      }

      const setDefault = input.isDefault === true;
      if (setDefault) {
        await tx.computer.updateMany({
          where: { role: "default", lifecycleState: { notIn: ["revoked", "reclaimed"] } },
          data: { role: "dedicated" },
        });
      }

      const capabilities: Record<string, unknown> = {
        headless: false,
        graphical: true,
        browser: "chromium",
        fileManager: "thunar",
        userConfigured: true,
        ...(notes ? { notes } : {}),
        ...(customToken ? { _controlToken: customToken } : {}),
      };

      return tx.computer.create({
        data: {
          name: rawName,
          endpointUrl: normalizedEndpoint,
          viewerHost,
          role: setDefault ? "default" : "dedicated",
          isolationTier: "standard",
          isolationRank: 0,
          lifecycleState: "ready",
          status: "starting",
          controlTokenEpoch: 1,
          allocationRevision: 0,
          policyRevision: 1,
          browserProfileMode,
          capabilities: toJson(capabilities),
        },
      });
    });

    return this.toPublicView(created, 0);
  }

  async updatePersonalComputer(
    computerId: string,
    input: UpdatePersonalComputerInput
  ): Promise<PublicComputerView> {
    this.assertPersonalWritable();

    const existing = await this.prisma.computer.findUnique({ where: { id: computerId } });
    if (!existing || ["revoked", "reclaimed"].includes(existing.lifecycleState)) {
      throw new ApiError(404, "computer_not_found", `Computer ${computerId} not found`);
    }

    const nextName =
      input.displayName !== undefined || input.name !== undefined
        ? (input.displayName ?? input.name ?? "").trim()
        : existing.name;
    if (!nextName) {
      throw new ApiError(400, "invalid_request", "Computer name cannot be empty");
    }
    if (nextName.length > 120) {
      throw new ApiError(400, "invalid_request", "Computer name must be 120 characters or fewer");
    }

    let nextEndpoint = this.resolveEndpointUrl(existing);
    if (input.endpointUrl !== undefined) {
      if (typeof input.endpointUrl !== "string" || !isValidHttpUrl(input.endpointUrl.trim())) {
        throw new ApiError(
          400,
          "invalid_endpoint_url",
          "A valid HTTP or HTTPS endpointUrl is required"
        );
      }
      nextEndpoint = normalizeEndpointUrl(input.endpointUrl);
    }

    if (input.isDefault === false && existing.role === "default") {
      throw new ApiError(
        400,
        "cannot_unset_sole_default",
        "Promote another cloud computer to default instead of unsetting the current default"
      );
    }

    const nextBrowserProfileMode: BrowserProfileMode =
      input.browserProfileMode === "isolated"
        ? "isolated"
        : input.browserProfileMode === "shared"
          ? "shared"
          : existing.browserProfileMode;

    const existingCaps = metadataRecord(existing.capabilities);
    const nextCaps: Record<string, unknown> = {
      ...existingCaps,
      userConfigured: true,
    };
    if (input.notes !== undefined) {
      if (typeof input.notes === "string" && input.notes.trim().length > 0) {
        nextCaps.notes = input.notes.trim();
      } else {
        delete nextCaps.notes;
      }
    }
    if (typeof input.controlToken === "string" && input.controlToken.trim().length > 0) {
      nextCaps._controlToken = input.controlToken.trim();
    }

    const nextViewerHost =
      input.viewerHost !== undefined
        ? input.viewerHost && input.viewerHost.trim().length > 0
          ? input.viewerHost.trim()
          : new URL(nextEndpoint).hostname
        : input.endpointUrl !== undefined
          ? new URL(nextEndpoint).hostname
          : existing.viewerHost;

    const updated = await this.prisma.$transaction(async (tx) => {
      const peers = await tx.computer.findMany({
        where: {
          id: { not: computerId },
          lifecycleState: { notIn: ["revoked", "reclaimed"] },
        },
      });
      if (peers.some((c) => c.name.trim().toLowerCase() === nextName.toLowerCase())) {
        throw new ApiError(
          409,
          "computer_name_conflict",
          `A cloud computer named "${nextName}" already exists`
        );
      }
      if (
        peers.some((c) => this.resolveEndpointUrl(c).toLowerCase() === nextEndpoint.toLowerCase())
      ) {
        throw new ApiError(
          409,
          "computer_endpoint_conflict",
          `A cloud computer with endpoint "${nextEndpoint}" already exists`
        );
      }

      if (input.isDefault === true && existing.role !== "default") {
        await tx.computer.updateMany({
          where: {
            id: { not: computerId },
            role: "default",
            lifecycleState: { notIn: ["revoked", "reclaimed"] },
          },
          data: { role: "dedicated" },
        });
      }

      return tx.computer.update({
        where: { id: computerId },
        data: {
          name: nextName,
          endpointUrl: nextEndpoint,
          viewerHost: nextViewerHost,
          role: input.isDefault === true ? "default" : existing.role,
          browserProfileMode: nextBrowserProfileMode,
          capabilities: toJson(nextCaps),
        },
      });
    });

    const boundBotCount = await this.prisma.bot.count({
      where:
        updated.role === "default"
          ? {
              ...activeUserBotWhere(),
              OR: [
                { assignedComputerId: computerId },
                { assignedComputerId: null, environmentMode: { not: "headless_only" } },
              ],
            }
          : { ...activeUserBotWhere(), assignedComputerId: computerId },
    });
    return this.toPublicView(updated, boundBotCount);
  }

  async testPersonalComputer(
    computerId: string,
    options: { timeoutMs?: number } = {}
  ): Promise<PersonalComputerTestResult> {
    this.assertPersonalWritable();
    const computer = await this.getComputer(computerId);
    if (!computer || ["revoked", "reclaimed"].includes(computer.lifecycleState)) {
      throw new ApiError(404, "computer_not_found", `Computer ${computerId} not found`);
    }

    const endpointUrl = this.resolveEndpointUrl(computer);
    const token = this.resolveControlToken(computer);
    const timeoutMs = options.timeoutMs ?? 3_500;
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      [CONTROL_EPOCH_HEADER]: String(computer.controlTokenEpoch),
    };

    const startedAt = Date.now();
    let reachable = false;
    let tokenValid = false;
    let healthy = false;
    let version: string | null = null;
    let inferenceReady = false;
    let inferenceAuthenticated = false;
    let error: string | null = null;

    try {
      const authRes = await this.fetcher(new URL("/health/authenticated", endpointUrl).toString(), {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      });
      reachable = true;
      if (authRes.status === 401 || authRes.status === 403) {
        tokenValid = false;
        healthy = false;
        error = `Control token rejected (HTTP ${authRes.status})`;
      } else if (authRes.ok) {
        tokenValid = true;
        const body = (await authRes.json().catch(() => ({}))) as {
          status?: string;
          version?: unknown;
          buildId?: unknown;
          inference?: { ready?: boolean; authenticated?: boolean };
        };
        healthy = body.status === "ready" || body.status === "ok";
        version =
          typeof body.version === "string"
            ? body.version
            : typeof body.buildId === "string"
              ? body.buildId
              : null;
        inferenceReady = body.inference?.ready === true;
        inferenceAuthenticated = body.inference?.authenticated === true;
        if (!healthy) {
          error = `Computer reported status ${String(body.status ?? "unknown")}`;
        }
      } else {
        // Fallback check against /health to differentiate token vs service errors.
        const plainRes = await this.fetcher(new URL("/health", endpointUrl).toString(), {
          method: "GET",
          signal: AbortSignal.timeout(timeoutMs),
        }).catch(() => null);
        if (plainRes?.ok) {
          tokenValid = false;
          error = `Authenticated health check failed with HTTP ${authRes.status}`;
        } else {
          error = `Health check returned HTTP ${authRes.status}`;
        }
      }
    } catch (err) {
      reachable = false;
      tokenValid = false;
      healthy = false;
      error = err instanceof Error ? err.message : String(err);
    }

    const latencyMs = Math.max(0, Date.now() - startedAt);
    const now = new Date();
    const existingCaps = metadataRecord(computer.capabilities);
    const updatedCaps: Record<string, unknown> = {
      ...existingCaps,
      lastHealthProbeAt: now.toISOString(),
      lastHealthError: error,
      ...(version ? { runtimeVersion: version } : {}),
    };

    const nextLifecycleState: ComputerLifecycleState = NON_HEALTH_OVERRIDABLE_STATES.has(
      computer.lifecycleState
    )
      ? computer.lifecycleState
      : healthy
        ? "ready"
        : "degraded";
    const nextStatus: Computer["status"] = NON_HEALTH_OVERRIDABLE_STATES.has(
      computer.lifecycleState
    )
      ? statusForLifecycleState(computer.lifecycleState)
      : healthy
        ? "ready"
        : "degraded";

    await this.prisma.computer.update({
      where: { id: computer.id },
      data: {
        status: nextStatus,
        lifecycleState: nextLifecycleState,
        ...(healthy ? { lastSeenAt: now } : {}),
        capabilities: toJson(updatedCaps),
      },
    });

    return {
      computerId: computer.id,
      healthy,
      reachable,
      tokenValid,
      latencyMs,
      version,
      status: nextStatus,
      lifecycleState: nextLifecycleState,
      inferenceReady,
      inferenceAuthenticated,
      appliedPolicyRevision: null,
      policyState: null,
      error,
    };
  }

  async deletePersonalComputer(
    computerId: string,
    options: { reassignToDefault?: boolean } = {}
  ): Promise<DeletePersonalComputerResult> {
    this.assertPersonalWritable();

    const target = await this.prisma.computer.findUnique({ where: { id: computerId } });
    if (!target || ["revoked", "reclaimed"].includes(target.lifecycleState)) {
      throw new ApiError(404, "computer_not_found", `Computer ${computerId} not found`);
    }

    if (target.role === "default") {
      throw new ApiError(
        409,
        "cannot_delete_default_computer",
        "Cannot delete the active default cloud computer. Set another computer as default first."
      );
    }

    const totalActive = await this.prisma.computer.count({
      where: { lifecycleState: { notIn: ["revoked", "reclaimed"] } },
    });
    if (totalActive <= 1) {
      throw new ApiError(
        409,
        "cannot_delete_default_computer",
        "Cannot delete the last remaining cloud computer"
      );
    }

    const boundBots = await this.prisma.bot.findMany({
      where: {
        ...activeUserBotWhere(),
        assignedComputerId: computerId,
      },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    });

    if (boundBots.length > 0 && !options.reassignToDefault) {
      throw new ApiError(
        409,
        "computer_in_use",
        `Cloud computer "${target.name}" is still bound to ${boundBots.length} bot(s). Rebind or pass reassignToDefault=true to fall back to the default computer.`,
        {
          computerId: target.id,
          computerName: target.name,
          boundBots,
        }
      );
    }

    const reassignedBotCount = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.bot.updateMany({
        where: { assignedComputerId: computerId },
        data: { assignedComputerId: null },
      });
      await tx.computer.delete({ where: { id: computerId } });
      return updated.count;
    });

    return {
      deleted: true,
      computerId,
      reassignedBotCount,
    };
  }

  /**
   * Idempotently syncs Hub 004 environment allocations into local `Computer` records.
   * Rejects out-of-order lower revisions and tenant/owner mismatches fail-closed.
   */
  async syncAllocations(
    input: SyncEnvironmentAllocationsInput
  ): Promise<SyncEnvironmentAllocationsResult> {
    const space = getServerSpaceConfig(this.getEnv());
    if (space.spaceKind !== "enterprise") {
      throw new ApiError(
        403,
        "env_enterprise_mode_required",
        "Multi-computer allocation sync is only supported on enterprise employee instances"
      );
    }

    if (
      !Number.isSafeInteger(input.allocationRevision) ||
      input.allocationRevision < 1
    ) {
      throw new ApiError(
        400,
        "invalid_allocation_revision",
        "allocationRevision must be a positive integer"
      );
    }
    if (!Array.isArray(input.allocations)) {
      throw new ApiError(400, "invalid_allocations", "allocations must be an array");
    }

    // Verify enterprise & owner match.
    if (
      input.enterpriseId !== undefined &&
      input.enterpriseId !== null &&
      space.enterpriseId &&
      input.enterpriseId !== space.enterpriseId
    ) {
      throw new ApiError(
        403,
        "env_tenant_mismatch",
        "Allocation enterpriseId does not match this employee instance"
      );
    }
    if (
      input.ownerUserId !== undefined &&
      input.ownerUserId !== null &&
      space.enterpriseOwnerUserId &&
      input.ownerUserId !== space.enterpriseOwnerUserId
    ) {
      throw new ApiError(
        403,
        "env_owner_mismatch",
        "Allocation ownerUserId does not match this employee instance"
      );
    }

    // Validate all descriptors up front before touching the database.
    const seenAllocationIds = new Set<string>();
    let activeDefaultCount = 0;
    for (const descriptor of input.allocations) {
      if (!descriptor || typeof descriptor.hubAllocationId !== "string" || !descriptor.hubAllocationId.trim()) {
        throw new ApiError(400, "invalid_allocation", "Each allocation requires a hubAllocationId");
      }
      if (seenAllocationIds.has(descriptor.hubAllocationId)) {
        throw new ApiError(
          400,
          "duplicate_allocation_id",
          `Duplicate hubAllocationId in sync batch: ${descriptor.hubAllocationId}`
        );
      }
      seenAllocationIds.add(descriptor.hubAllocationId);
      if (!isComputerRole(descriptor.role)) {
        throw new ApiError(400, "invalid_computer_role", `Invalid computer role: ${String(descriptor.role)}`);
      }
      if (!isComputerLifecycleState(descriptor.lifecycleState)) {
        throw new ApiError(
          400,
          "invalid_lifecycle_state",
          `Invalid lifecycleState: ${String(descriptor.lifecycleState)}`
        );
      }
      if (typeof descriptor.endpointUrl !== "string" || !isValidHttpUrl(descriptor.endpointUrl)) {
        throw new ApiError(
          400,
          "invalid_endpoint_url",
          `Allocation ${descriptor.hubAllocationId} requires a valid HTTP/HTTPS endpointUrl`
        );
      }
      if (!Number.isSafeInteger(descriptor.isolationRank) || descriptor.isolationRank < 0) {
        throw new ApiError(
          400,
          "invalid_isolation_rank",
          `Allocation ${descriptor.hubAllocationId} requires a non-negative integer isolationRank`
        );
      }
      if (!Number.isSafeInteger(descriptor.controlTokenEpoch) || descriptor.controlTokenEpoch < 1) {
        throw new ApiError(
          400,
          "invalid_control_token_epoch",
          `Allocation ${descriptor.hubAllocationId} requires controlTokenEpoch >= 1`
        );
      }
      if (!Number.isSafeInteger(descriptor.policyRevision) || descriptor.policyRevision < 0) {
        throw new ApiError(
          400,
          "invalid_policy_revision",
          `Allocation ${descriptor.hubAllocationId} requires policyRevision >= 0`
        );
      }
      if (
        descriptor.role === "default" &&
        !["revoked", "reclaimed"].includes(descriptor.lifecycleState)
      ) {
        activeDefaultCount += 1;
      }
    }
    if (activeDefaultCount > 1) {
      throw new ApiError(
        400,
        "multiple_default_computers",
        "An employee instance may have at most one active default computer"
      );
    }

    const now = new Date();
    const txResult = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('env:allocations_sync'))`;

      const existingHubComputers = await tx.computer.findMany({
        where: { hubAllocationId: { not: null } },
      });
      const currentMaxRevision = existingHubComputers.reduce(
        (max, item) => Math.max(max, item.allocationRevision),
        0
      );

      if (input.allocationRevision < currentMaxRevision) {
        await appendSegmentedAuditEvent(
          tx,
          "env.allocations_sync_rejected_stale",
          null,
          sanitizeExecutionAuditPayload({
            suppliedRevision: input.allocationRevision,
            currentMaxRevision,
            reasonCode: "env_allocation_revision_stale",
          }),
          { actorUserId: input.actorUserId ?? space.enterpriseOwnerUserId }
        );
        return { rejectedStale: true as const, currentMaxRevision };
      }

      const idempotentReplay =
        currentMaxRevision > 0 && input.allocationRevision === currentMaxRevision;
      const synced: Computer[] = [];

      for (const descriptor of input.allocations) {
        const existing = await tx.computer.findUnique({
          where: { hubAllocationId: descriptor.hubAllocationId },
        });

        // Never resurrect a terminal reclaimed computer.
        if (existing?.lifecycleState === "reclaimed") {
          synced.push(existing);
          continue;
        }

        const effectiveBrowserProfileMode: BrowserProfileMode =
          descriptor.role === "dedicated" || descriptor.isolationRank > 0
            ? "isolated"
            : descriptor.browserProfileMode === "isolated"
              ? "isolated"
              : "shared";

        const nextControlEpoch = existing
          ? Math.max(existing.controlTokenEpoch, descriptor.controlTokenEpoch)
          : descriptor.controlTokenEpoch;

        // Preserve locally enforced draining/revoked/reclaimed transitions on idempotent replay.
        let nextLifecycleState: ComputerLifecycleState = descriptor.lifecycleState;
        if (existing) {
          if (
            existing.lifecycleState === "revoked" &&
            descriptor.lifecycleState !== "reclaimed"
          ) {
            nextLifecycleState = "revoked";
          } else if (
            existing.lifecycleState === "draining" &&
            !["revoked", "reclaimed", "frozen"].includes(descriptor.lifecycleState) &&
            idempotentReplay
          ) {
            nextLifecycleState = "draining";
          }
        }

        const existingCaps = metadataRecord(existing?.capabilities);
        const nextCapabilities: Record<string, unknown> = {
          ...existingCaps,
          headless: false,
          graphical: true,
          browser: "chromium",
          fileManager: "thunar",
          expectedPolicyRevision: descriptor.policyRevision,
          enterpriseId: input.enterpriseId ?? space.enterpriseId,
          ownerUserId: input.ownerUserId ?? space.enterpriseOwnerUserId,
        };

        const expiresAt = descriptor.expiresAt ? new Date(descriptor.expiresAt) : null;
        if (expiresAt && Number.isNaN(expiresAt.getTime())) {
          throw new ApiError(
            400,
            "invalid_expires_at",
            `Invalid expiresAt timestamp for ${descriptor.hubAllocationId}`
          );
        }

        const record = existing
          ? await tx.computer.update({
              where: { id: existing.id },
              data: {
                name: descriptor.name?.trim() || existing.name,
                endpointUrl: normalizeEndpointUrl(descriptor.endpointUrl),
                viewerHost: descriptor.viewerHost ?? existing.viewerHost,
                role: descriptor.role,
                isolationTier: descriptor.isolationTier,
                isolationRank: descriptor.isolationRank,
                lifecycleState: nextLifecycleState,
                status: statusForLifecycleState(nextLifecycleState),
                controlTokenEpoch: nextControlEpoch,
                allocationRevision: Math.max(
                  existing.allocationRevision,
                  descriptor.allocationRevision,
                  input.allocationRevision
                ),
                policyRevision: descriptor.policyRevision,
                browserProfileMode: effectiveBrowserProfileMode,
                expiresAt,
                capabilities: toJson(nextCapabilities),
                ...(nextLifecycleState === "ready" ? { lastSeenAt: now } : {}),
              },
            })
          : await tx.computer.create({
              data: {
                ...(descriptor.computerId ? { id: descriptor.computerId } : {}),
                hubAllocationId: descriptor.hubAllocationId,
                name: descriptor.name?.trim() || `${descriptor.role}-${descriptor.isolationTier}`,
                endpointUrl: normalizeEndpointUrl(descriptor.endpointUrl),
                viewerHost: descriptor.viewerHost ?? null,
                role: descriptor.role,
                isolationTier: descriptor.isolationTier,
                isolationRank: descriptor.isolationRank,
                lifecycleState: nextLifecycleState,
                status: statusForLifecycleState(nextLifecycleState),
                controlTokenEpoch: nextControlEpoch,
                allocationRevision: Math.max(descriptor.allocationRevision, input.allocationRevision),
                policyRevision: descriptor.policyRevision,
                browserProfileMode: effectiveBrowserProfileMode,
                expiresAt,
                capabilities: toJson(nextCapabilities),
                ...(nextLifecycleState === "ready" ? { lastSeenAt: now } : {}),
              },
            });

        synced.push(record);
      }

      await appendSegmentedAuditEvent(
        tx,
        "env.allocations_synced",
        null,
        sanitizeExecutionAuditPayload({
          allocationRevision: input.allocationRevision,
          idempotentReplay,
          syncedCount: synced.length,
          computers: synced.map((c) => ({
            computerId: c.id,
            hubAllocationId: c.hubAllocationId,
            role: c.role,
            isolationTier: c.isolationTier,
            isolationRank: c.isolationRank,
            lifecycleState: c.lifecycleState,
            controlTokenEpoch: c.controlTokenEpoch,
            policyRevision: c.policyRevision,
          })),
        }),
        { actorUserId: input.actorUserId ?? space.enterpriseOwnerUserId }
      );

      return { rejectedStale: false as const, idempotentReplay, synced };
    });

    if (txResult.rejectedStale) {
      throw new ApiError(
        409,
        "env_allocation_revision_stale",
        `Stale allocationRevision ${input.allocationRevision} is lower than persisted revision ${txResult.currentMaxRevision}`,
        {
          suppliedRevision: input.allocationRevision,
          currentMaxRevision: txResult.currentMaxRevision,
        }
      );
    }

    return {
      accepted: true,
      idempotentReplay: txResult.idempotentReplay,
      allocationRevision: input.allocationRevision,
      syncedCount: txResult.synced.length,
      computers: txResult.synced.map((c) => this.toPublicView(c)),
    };
  }

  /**
   * Probes a single computer's `/health/authenticated` (and optionally `/v1/computer-network-policy`)
   * independently. A failure only degrades this specific computer without blocking others.
   */
  async probeHealth(
    computerId: string,
    options: {
      timeoutMs?: number;
      modelRef?: string | null;
      checkPolicy?: boolean;
      signal?: AbortSignal;
    } = {}
  ): Promise<ComputerHealthProbeResult> {
    const computer = await this.getComputer(computerId);
    if (!computer) {
      throw new ApiError(404, "computer_not_found", `Computer ${computerId} not found`);
    }

    const endpointUrl = this.resolveEndpointUrl(computer);
    const timeoutMs = options.timeoutMs ?? 2_500;
    const signal = options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);

    const headers: Record<string, string> = {
      authorization: `Bearer ${this.resolveControlToken(computer)}`,
      [CONTROL_EPOCH_HEADER]: String(computer.controlTokenEpoch),
    };

    const healthUrl = new URL("/health/authenticated", endpointUrl);
    if (options.modelRef) {
      healthUrl.searchParams.set("model", options.modelRef);
    }

    let healthy = false;
    let inferenceReady = false;
    let inferenceAuthenticated = false;
    let error: string | null = null;
    let appliedPolicyRevision: number | null = null;
    let policyState: string | null = null;

    try {
      const response = await this.fetcher(healthUrl.toString(), {
        method: "GET",
        headers,
        signal,
      });
      if (!response.ok) {
        error = `Health check returned HTTP ${response.status}`;
      } else {
        const body = (await response.json().catch(() => ({}))) as {
          status?: string;
          inference?: { ready?: boolean; authenticated?: boolean };
        };
        healthy = body.status === "ready";
        inferenceReady = body.inference?.ready === true;
        inferenceAuthenticated = body.inference?.authenticated === true;
        if (!healthy) {
          error = `Computer reported status ${String(body.status ?? "unknown")}`;
        }
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }

    if (healthy && options.checkPolicy !== false) {
      try {
        const policyUrl = new URL("/v1/computer-network-policy", endpointUrl);
        const policyRes = await this.fetcher(policyUrl.toString(), {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(Math.min(timeoutMs, 2_000)),
        });
        if (policyRes.ok) {
          const policyBody = (await policyRes.json().catch(() => ({}))) as {
            state?: unknown;
            appliedRevision?: unknown;
          };
          policyState = typeof policyBody.state === "string" ? policyBody.state : null;
          appliedPolicyRevision =
            typeof policyBody.appliedRevision === "number" &&
            Number.isSafeInteger(policyBody.appliedRevision)
              ? policyBody.appliedRevision
              : null;
        }
      } catch {
        // Policy endpoint is optional on personal/older runtimes; enterprise router checks alignment.
      }
    }

    const now = new Date();
    const existingCaps = metadataRecord(computer.capabilities);
    const updatedCaps: Record<string, unknown> = {
      ...existingCaps,
      ...(appliedPolicyRevision !== null ? { appliedPolicyRevision } : {}),
      ...(policyState !== null ? { policyState } : {}),
      lastHealthProbeAt: now.toISOString(),
      lastHealthError: error,
    };

    // Never override draining/frozen/revoked/reclaimed from a health probe.
    let nextLifecycleState: ComputerLifecycleState = computer.lifecycleState;
    if (!NON_HEALTH_OVERRIDABLE_STATES.has(computer.lifecycleState)) {
      nextLifecycleState = healthy ? "ready" : "degraded";
    }
    const nextStatus: Computer["status"] = NON_HEALTH_OVERRIDABLE_STATES.has(
      computer.lifecycleState
    )
      ? statusForLifecycleState(computer.lifecycleState)
      : healthy
        ? "ready"
        : "degraded";

    await this.prisma.computer.update({
      where: { id: computer.id },
      data: {
        status: nextStatus,
        lifecycleState: nextLifecycleState,
        ...(healthy ? { lastSeenAt: now } : {}),
        capabilities: toJson(updatedCaps),
      },
    });

    return {
      computerId: computer.id,
      healthy,
      status: nextStatus,
      lifecycleState: nextLifecycleState,
      inferenceReady,
      inferenceAuthenticated,
      appliedPolicyRevision,
      policyState,
      error,
    };
  }

  /**
   * Probes all active (non-revoked, non-reclaimed) computers in parallel so one degraded
   * computer never stalls probes for healthy computers.
   */
  async probeAllActive(options: { timeoutMs?: number; checkPolicy?: boolean } = {}): Promise<
    ComputerHealthProbeResult[]
  > {
    const computers = await this.listComputers();
    const active = computers.filter(
      (c) => !["revoked", "reclaimed"].includes(c.lifecycleState)
    );
    const settled = await Promise.allSettled(
      active.map((c) => this.probeHealth(c.id, options))
    );
    return settled.flatMap((result, index) => {
      if (result.status === "fulfilled") return [result.value];
      const computer = active[index]!;
      return [
        {
          computerId: computer.id,
          healthy: false,
          status: "degraded" as const,
          lifecycleState: computer.lifecycleState,
          inferenceReady: false,
          inferenceAuthenticated: false,
          appliedPolicyRevision: null,
          policyState: null,
          error: result.reason instanceof Error ? result.reason.message : String(result.reason),
        },
      ];
    });
  }
}
