import { createHash } from "node:crypto";
import {
  ApiError,
  type EnterprisePluginGovernanceSummaryView,
  type PluginInstallEnterpriseGovernanceView,
} from "@outcomego/contracts";
import { parsePluginDefinition, type PluginDefinition } from "@outcomego/plugin-sdk";
import { importPackageArchive } from "@outcomego/plugin-sdk/archive";
import { getServerSpaceConfig, type ServerSpaceConfig } from "../space-mode";

export interface EnterprisePluginActorContext {
  actorUserId?: string | null;
  bearerToken?: string | null;
}

export interface HubEnterpriseMcpConfig {
  endpoint: string;
  transport: "http";
  auth: "none" | "token" | "oauth";
  headers?: Record<string, string>;
  setupTitle?: string;
  setupDescription?: string;
  documentationUrl?: string;
  oauthClientId?: string;
  oauthScopes?: string[];
}

export interface HubEffectivePluginItem {
  pluginKey: string;
  name: string;
  nameZh: string;
  description?: string;
  descriptionZh?: string;
  category?: string;
  components?: string[];
  publisher?: string;
  version?: string;
  sourceOrigin?: "builtin_catalog" | "instance_sync" | "enterprise_custom" | "enterprise_mcp";
  riskLevel: "low" | "medium" | "high";
  usageGuidelines: string;
  grantSource: "ENTERPRISE" | "DIRECT_DEPARTMENT" | "INHERITED_PARENT_DEPARTMENT" | "NONE";
  packageSha256?: string | null;
  packageSizeBytes?: number | null;
  packageDownloadPath?: string | null;
  mcpConfig?: HubEnterpriseMcpConfig | null;
}

export interface EffectiveEnterprisePluginPolicy {
  managed: boolean;
  policyStatus: "synced" | "unavailable";
  policyVersion: number | null;
  allowCustomMcp: boolean;
  allowCustomPluginSources: boolean;
  allowedPluginKeys: Set<string>;
  allowedPluginsByKey: Map<string, HubEffectivePluginItem>;
  message?: string;
  fetchedAtMs: number;
}

export interface EnterprisePluginPolicyServiceDeps {
  resolveEnv?: () => NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  onPolicyInvalidated?: (policy: EffectiveEnterprisePluginPolicy) => Promise<void> | void;
}

interface CacheEntry {
  policy: EffectiveEnterprisePluginPolicy;
  expiresAtMs: number;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_TTL_MS = 30_000;
const MIN_TTL_MS = 5_000;
const MAX_TTL_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 5_000;

function normalizePluginKey(raw: string): string {
  return raw.trim().toLowerCase();
}

function resolveTtlMs(env: NodeJS.ProcessEnv): number {
  const raw = Number(env.OUTCOMEGO_ENTERPRISE_PLUGIN_POLICY_TTL_MS);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_TTL_MS;
  return Math.max(MIN_TTL_MS, Math.min(MAX_TTL_MS, Math.trunc(raw)));
}

function extractZhLocaleMap(plugin: PluginDefinition): Record<string, string> {
  const files = (plugin as { files?: Record<string, string> }).files;
  const raw = files?.["locales/zh-CN.json"];
  if (!raw || typeof raw !== "string") return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

export function buildCatalogSyncPayload(plugins: readonly PluginDefinition[]) {
  return plugins.map((plugin) => {
    const zh = extractZhLocaleMap(plugin);
    return {
      pluginKey: normalizePluginKey(plugin.key),
      name: plugin.name,
      nameZh: zh[plugin.name] || plugin.name,
      description: plugin.description ?? "",
      descriptionZh: zh[plugin.description ?? ""] || "",
      category: plugin.category || "Productivity",
      components: Array.isArray(plugin.components) ? [...plugin.components] : [],
      publisher: plugin.publisher || "OutcomeGo",
      version: plugin.version || "0.0.0",
    };
  });
}

/**
 * Spec 017.7.2: Authoritative Hub-driven Enterprise App Plugin Policy client & fail-closed guard.
 *
 * - Personal space (`spaceKind !== "enterprise"`): completely bypassed (zero network calls, zero regressions).
 * - Enterprise space (`spaceKind === "enterprise"`): strict Hub allowlist (Default-Deny / Fail-Closed).
 *   - Unconfigured plugins are invisible and blocked.
 *   - Hub unreachable / timeout / 5xx -> fail-closed (never reuses expired allow cache).
 *   - Install always executes a live Hub `/api/v1/app-plugins/:pluginKey/install-check`.
 */
export class EnterprisePluginPolicyService {
  private readonly resolveEnv: () => NodeJS.ProcessEnv;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<EffectiveEnterprisePluginPolicy>>();
  private readonly packageDefinitionCache = new Map<string, PluginDefinition>();
  private onPolicyInvalidated?: (policy: EffectiveEnterprisePluginPolicy) => Promise<void> | void;

  constructor(deps: EnterprisePluginPolicyServiceDeps = {}) {
    this.resolveEnv = deps.resolveEnv ?? (() => process.env);
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.now = deps.now ?? (() => Date.now());
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.onPolicyInvalidated = deps.onPolicyInvalidated;
  }

  setOnPolicyInvalidated(
    handler: ((policy: EffectiveEnterprisePluginPolicy) => Promise<void> | void) | undefined
  ): void {
    this.onPolicyInvalidated = handler;
  }

  getSpaceConfig(): ServerSpaceConfig {
    return getServerSpaceConfig(this.resolveEnv());
  }

  isEnterpriseManaged(): boolean {
    return this.getSpaceConfig().spaceKind === "enterprise";
  }

  private buildHeaders(
    space: ServerSpaceConfig,
    actor?: EnterprisePluginActorContext
  ): { headers: Record<string, string>; memberId: string | null } {
    const headers: Record<string, string> = {
      accept: "application/json",
    };
    if (space.enterpriseId) {
      headers["x-outcomego-enterprise-id"] = space.enterpriseId;
    }
    if (space.instanceId) {
      headers["x-outcomego-instance-id"] = space.instanceId;
    }

    const rawUser = actor?.actorUserId?.trim() || null;
    const ownerMember = space.enterpriseOwnerUserId?.trim() || null;
    const resolvedMemberId =
      rawUser && UUID_PATTERN.test(rawUser)
        ? rawUser
        : ownerMember && UUID_PATTERN.test(ownerMember)
          ? ownerMember
          : null;
    if (resolvedMemberId) {
      headers["x-outcomego-member-id"] = resolvedMemberId;
    }
    if (rawUser) {
      headers["x-outcomego-actor-user-id"] = rawUser;
    }

    const userBearer = actor?.bearerToken?.trim() || null;
    const internalToken = space.hubInstanceToken?.trim() || null;
    const token = userBearer || internalToken;
    if (token) {
      headers.authorization = `Bearer ${token}`;
    }
    if (internalToken) {
      headers["x-hub-internal-token"] = internalToken;
    }
    return { headers, memberId: resolvedMemberId };
  }

  private cacheKey(space: ServerSpaceConfig, memberId: string | null): string {
    return `${space.enterpriseId ?? ""}:${memberId ?? "anonymous"}`;
  }

  private makeUnavailablePolicy(message: string): EffectiveEnterprisePluginPolicy {
    return {
      managed: true,
      policyStatus: "unavailable",
      policyVersion: null,
      allowCustomMcp: false,
      allowCustomPluginSources: false,
      allowedPluginKeys: new Set<string>(),
      allowedPluginsByKey: new Map<string, HubEffectivePluginItem>(),
      message,
      fetchedAtMs: this.now(),
    };
  }

  /**
   * Best-effort startup metadata sync to Hub `/api/v1/internal/app-plugins/catalog-sync`.
   * Never sends executable scripts, icons, or credentials, and never blocks startup on failure.
   */
  async syncBuiltinCatalogToHub(
    plugins: readonly PluginDefinition[]
  ): Promise<{ synced: boolean; inserted?: number; updated?: number; total?: number }> {
    const space = this.getSpaceConfig();
    if (space.spaceKind !== "enterprise") {
      return { synced: false };
    }
    if (!space.hubUrl || !space.enterpriseId || !space.hubInstanceToken) {
      return { synced: false };
    }

    const items = buildCatalogSyncPayload(plugins);
    if (items.length === 0) {
      return { synced: false };
    }

    const { headers } = this.buildHeaders(space);
    headers["content-type"] = "application/json";

    const maxAttempts = 2;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await this.fetchImpl(`${space.hubUrl}/api/v1/internal/app-plugins/catalog-sync`, {
          method: "POST",
          headers,
          body: JSON.stringify({ items, sourceOrigin: "instance_sync" }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (res.ok) {
          const data = (await res.json().catch(() => ({}))) as {
            inserted?: number;
            updated?: number;
            total?: number;
          };
          return { synced: true, ...data };
        }
      } catch {
        // Best-effort non-blocking startup sync
      }
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 300 * attempt));
      }
    }
    return { synced: false };
  }

  /**
   * Returns the effective app plugin policy for the current member.
   * Uses short-TTL in-memory cache with Single-Flight coalescing and strict Fail-Closed fallback.
   */
  async getEffectivePolicy(
    actor?: EnterprisePluginActorContext,
    options?: { forceRefresh?: boolean }
  ): Promise<EffectiveEnterprisePluginPolicy> {
    const space = this.getSpaceConfig();
    if (space.spaceKind !== "enterprise") {
      return {
        managed: false,
        policyStatus: "synced",
        policyVersion: null,
        allowCustomMcp: true,
        allowCustomPluginSources: true,
        allowedPluginKeys: new Set<string>(),
        allowedPluginsByKey: new Map<string, HubEffectivePluginItem>(),
        fetchedAtMs: this.now(),
      };
    }

    if (!space.hubUrl || !space.enterpriseId) {
      return this.makeUnavailablePolicy(
        "暂时无法连接企业 Hub 获取应用插件权限策略（未配置 Hub 地址或企业标识）。"
      );
    }

    const { headers, memberId } = this.buildHeaders(space, actor);
    const key = this.cacheKey(space, memberId);
    const nowMs = this.now();

    if (!options?.forceRefresh) {
      const cached = this.cache.get(key);
      if (cached && cached.expiresAtMs > nowMs) {
        return cached.policy;
      }
      const pending = this.inflight.get(key);
      if (pending) {
        return pending;
      }
    }

    const ttlMs = resolveTtlMs(this.resolveEnv());
    const promise = (async (): Promise<EffectiveEnterprisePluginPolicy> => {
      try {
        const res = await this.fetchImpl(`${space.hubUrl}/api/v1/app-plugins/policy`, {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(this.timeoutMs),
        });

        if (res.status === 403) {
          const errBody = (await res.json().catch(() => null)) as {
            error?: { code?: string; message?: string };
          } | null;
          this.cache.delete(key);
          return this.makeUnavailablePolicy(
            errBody?.error?.message || "当前企业账号状态异常或无权访问应用插件中心。"
          );
        }

        if (!res.ok) {
          this.cache.delete(key);
          return this.makeUnavailablePolicy(
            `暂时无法连接企业 Hub 获取应用插件权限策略（HTTP ${res.status}）。`
          );
        }

        const body = (await res.json()) as {
          policyVersion?: number;
          allowCustomMcp?: boolean;
          allowCustomPluginSources?: boolean;
          allowedPluginKeys?: string[];
          allowedPlugins?: HubEffectivePluginItem[];
        };

        const allowedKeys = new Set<string>(
          (body.allowedPluginKeys ?? []).map((k) => normalizePluginKey(k)).filter(Boolean)
        );
        const byKey = new Map<string, HubEffectivePluginItem>();
        for (const item of body.allowedPlugins ?? []) {
          const nk = normalizePluginKey(item.pluginKey);
          if (nk) {
            allowedKeys.add(nk);
            byKey.set(nk, { ...item, pluginKey: nk });
          }
        }

        const policy: EffectiveEnterprisePluginPolicy = {
          managed: true,
          policyStatus: "synced",
          policyVersion: typeof body.policyVersion === "number" ? body.policyVersion : 1,
          allowCustomMcp: body.allowCustomMcp === true,
          allowCustomPluginSources: body.allowCustomPluginSources === true,
          allowedPluginKeys: allowedKeys,
          allowedPluginsByKey: byKey,
          fetchedAtMs: this.now(),
        };
        this.cache.set(key, { policy, expiresAtMs: this.now() + ttlMs });
        return policy;
      } catch {
        // Strict Fail-Closed: delete any expired entry and never fall back to stale allow cache
        this.cache.delete(key);
        return this.makeUnavailablePolicy(
          "暂时无法连接企业 Hub 获取应用插件权限策略，请稍后重试或联系企业管理员。"
        );
      } finally {
        this.inflight.delete(key);
      }
    })();

    this.inflight.set(key, promise);
    return promise;
  }

  /**
   * Authoritative live pre-install gate calling Hub `POST /api/v1/app-plugins/:pluginKey/install-check`.
   * Never uses stale local cache.
   */
  async assertPluginInstallAllowed(
    pluginKey: string,
    actor?: EnterprisePluginActorContext
  ): Promise<void> {
    const space = this.getSpaceConfig();
    if (space.spaceKind !== "enterprise") {
      return;
    }

    const normalized = normalizePluginKey(pluginKey);
    if (!normalized) {
      throw new ApiError(400, "invalid_plugin_key", "Plugin key is required");
    }

    if (!space.hubUrl || !space.enterpriseId) {
      throw new ApiError(
        503,
        "enterprise_plugin_policy_unavailable",
        "无法连接企业 Hub 校验插件安装权限，为保障合规已暂停安装，请稍后重试。"
      );
    }

    const { headers, memberId } = this.buildHeaders(space, actor);
    headers["content-type"] = "application/json";

    let res: Response;
    try {
      res = await this.fetchImpl(
        `${space.hubUrl}/api/v1/app-plugins/${encodeURIComponent(normalized)}/install-check`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({ action: "install" }),
          signal: AbortSignal.timeout(this.timeoutMs),
        }
      );
    } catch {
      throw new ApiError(
        503,
        "enterprise_plugin_policy_unavailable",
        "无法连接企业 Hub 校验插件安装权限，为保障合规已暂停安装，请稍后重试。"
      );
    }

    if (res.ok) {
      const body = (await res.json().catch(() => null)) as {
        decision?: string;
        policyVersion?: number;
      } | null;
      if (body?.decision === "ALLOW") {
        // Refresh cached policy if version changed
        const key = this.cacheKey(space, memberId);
        const cached = this.cache.get(key);
        if (
          cached &&
          typeof body.policyVersion === "number" &&
          cached.policy.policyVersion !== body.policyVersion
        ) {
          this.cache.delete(key);
        }
        return;
      }
      throw new ApiError(
        403,
        "enterprise_plugin_not_authorized",
        "当前部门未被企业管理员授权安装该插件，请联系管理员在 Hub 应用插件中心配置。"
      );
    }

    const errBody = (await res.json().catch(() => null)) as {
      error?: { code?: string; message?: string };
    } | null;
    const hubCode = errBody?.error?.code;
    const hubMsg = errBody?.error?.message;

    if (res.status === 409 || hubCode === "app_plugin_disabled") {
      throw new ApiError(
        409,
        "enterprise_plugin_disabled",
        hubMsg || "该插件已被企业管理员在 Hub 中停用。",
        { pluginKey: normalized }
      );
    }
    if (res.status === 403) {
      throw new ApiError(
        403,
        "enterprise_plugin_not_authorized",
        hubMsg || "当前部门未被企业管理员授权安装该插件，请联系管理员在 Hub 应用插件中心配置。",
        { pluginKey: normalized, hubErrorCode: hubCode }
      );
    }

    throw new ApiError(
      503,
      "enterprise_plugin_policy_unavailable",
      hubMsg || "无法连接企业 Hub 校验插件安装权限，请稍后重试。"
    );
  }

  /**
   * Checks whether an already-installed plugin is currently permitted for connect/configure/update/invoke.
   */
  async assertPluginAllowed(
    pluginKey: string,
    options?: {
      actor?: EnterprisePluginActorContext;
      mode?: "runtime" | "manage";
      forceRefresh?: boolean;
    }
  ): Promise<void> {
    if (!this.isEnterpriseManaged()) {
      return;
    }
    const normalized = normalizePluginKey(pluginKey);
    if (!normalized) return;

    const policy = await this.getEffectivePolicy(options?.actor, {
      forceRefresh: options?.forceRefresh,
    });
    if (policy.policyStatus !== "synced") {
      throw new ApiError(
        503,
        "enterprise_plugin_policy_unavailable",
        policy.message || "暂时无法连接企业 Hub 获取应用插件权限策略，为保障合规已暂停该操作。",
        { pluginKey: normalized }
      );
    }
    if (!policy.allowedPluginKeys.has(normalized)) {
      const isRuntime = options?.mode === "runtime";
      throw new ApiError(
        403,
        isRuntime ? "enterprise_plugin_revoked" : "enterprise_plugin_not_authorized",
        isRuntime
          ? `插件「${pluginKey}」的企业使用权限已被管理员收回，已阻断工具调用。`
          : `当前部门无权操作插件「${pluginKey}」（未在 Hub 开放或权限已收回）。`,
        { pluginKey: normalized }
      );
    }
  }

  async assertCustomMcpAllowed(actor?: EnterprisePluginActorContext): Promise<void> {
    if (!this.isEnterpriseManaged()) return;
    const policy = await this.getEffectivePolicy(actor);
    if (policy.policyStatus !== "synced") {
      throw new ApiError(
        503,
        "enterprise_plugin_policy_unavailable",
        "暂时无法连接企业 Hub 获取插件策略，企业空间默认禁止添加自定义 MCP。"
      );
    }
    if (!policy.allowCustomMcp) {
      throw new ApiError(
        403,
        "enterprise_custom_mcp_blocked",
        "企业空间禁止自行添加未准入的自定义 MCP 服务器。"
      );
    }
  }

  async assertCustomPluginSourceAllowed(
    sourceUrl?: string | null,
    actor?: EnterprisePluginActorContext
  ): Promise<void> {
    if (!this.isEnterpriseManaged()) return;
    const policy = await this.getEffectivePolicy(actor);
    if (policy.policyStatus !== "synced") {
      throw new ApiError(
        503,
        "enterprise_plugin_policy_unavailable",
        "暂时无法连接企业 Hub 获取插件策略，企业空间默认禁止导入自定义插件包或插件源。"
      );
    }
    if (!policy.allowCustomPluginSources) {
      throw new ApiError(
        403,
        "enterprise_plugin_source_blocked",
        "企业空间禁止导入未准入的自定义插件包或第三方插件源。",
        sourceUrl ? { sourceUrl } : undefined
      );
    }
  }

  buildSummaryView(
    policy: EffectiveEnterprisePluginPolicy
  ): EnterprisePluginGovernanceSummaryView | undefined {
    if (!policy.managed) return undefined;
    return {
      managed: true,
      enforcementMode: "hub_allowlist_default_deny",
      policyStatus: policy.policyStatus,
      policyVersion: policy.policyVersion,
      allowCustomMcp: policy.allowCustomMcp,
      allowCustomPluginSources: policy.allowCustomPluginSources,
      ...(policy.message ? { message: policy.message } : {}),
    };
  }

  buildInstallGovernanceView(
    pluginKey: string,
    policy: EffectiveEnterprisePluginPolicy
  ): PluginInstallEnterpriseGovernanceView | undefined {
    if (!policy.managed) return undefined;
    const normalized = normalizePluginKey(pluginKey);
    if (policy.policyStatus !== "synced") {
      return {
        state: "policy_unavailable",
        reason:
          policy.message || "暂时无法连接企业 Hub 校验插件权限，已暂停连接与工具调用。",
        canUninstall: true,
      };
    }
    const allowed = policy.allowedPluginsByKey.get(normalized);
    if (policy.allowedPluginKeys.has(normalized)) {
      return {
        state: "allowed",
        ...(allowed?.usageGuidelines ? { usageGuidelines: allowed.usageGuidelines } : {}),
        canUninstall: true,
      };
    }
    return {
      state: "revoked",
      reason:
        "管理员已收回你所在部门对该插件的使用权限，已停止连接与工具调用；本地历史凭据已保留，你可随时断开连接、移除账号或卸载插件。",
      canUninstall: true,
    };
  }

  invalidateCache(): void {
    this.cache.clear();
  }

  /**
   * Synthesizes a valid OutcomeGo PluginDefinition for a Hub-managed internal HTTP MCP server (Pathway 4).
   */
  private synthesizeEnterpriseMcpDefinition(item: HubEffectivePluginItem): PluginDefinition | null {
    const cfg = item.mcpConfig;
    if (!cfg || !cfg.endpoint) return null;
    const headers = cfg.headers && Object.keys(cfg.headers).length > 0 ? cfg.headers : undefined;
    const displayName = item.name || item.pluginKey;
    const displayDesc = item.description || item.descriptionZh || displayName;
    const zhMap: Record<string, string> = {};
    if (item.nameZh) zhMap[displayName] = item.nameZh;
    if (item.descriptionZh) zhMap[displayDesc] = item.descriptionZh;

    const setupKind =
      cfg.auth === "token" ? "token" : cfg.auth === "oauth" ? "oauth" : "none";
    const setupFields =
      setupKind === "token"
        ? [
            {
              key: "token",
              label: "访问令牌（个人凭据）",
              type: "string" as const,
              required: true,
              secret: true,
              placeholder: "请输入您的个人访问 Token",
            },
          ]
        : [];
    const setup =
      setupKind !== "none" || cfg.setupDescription || cfg.documentationUrl
        ? {
            kind: setupKind as "none" | "token" | "oauth",
            connectionKey: "default",
            title: cfg.setupTitle || `连接 ${item.nameZh || displayName}`,
            description:
              cfg.setupDescription ||
              "企业内网托管 MCP 服务。请按企业规范填写本人授权凭据（仅保存在本人工作实例，不与他人共享）。",
            documentationUrl: cfg.documentationUrl ?? null,
            steps: cfg.setupDescription ? [cfg.setupDescription] : [],
            fields: setupFields,
            requiredScopes: cfg.oauthScopes ?? [],
          }
        : undefined;

    try {
      return parsePluginDefinition({
        schemaVersion: 1,
        key: item.pluginKey,
        version: item.version || "1.0.0",
        name: displayName,
        description: displayDesc,
        publisher: item.publisher || "Enterprise",
        category: item.category || "MCP",
        featured: false,
        components: ["mcp"],
        connections: [
          {
            key: "default",
            name: item.nameZh || displayName,
            transport: "http",
            auth: cfg.auth,
            endpoint: cfg.endpoint,
            ...(headers ? { configuration: { headers } } : {}),
            tools: [],
            ...(setup ? { setup } : {}),
          },
        ],
        skills: [],
        ...(setup ? { setup } : {}),
        ...(Object.keys(zhMap).length > 0
          ? { files: { "locales/zh-CN.json": JSON.stringify(zhMap) } }
          : {}),
      });
    } catch {
      return null;
    }
  }

  /**
   * Downloads, SHA-256 verifies, parses, and caches a Hub-hosted enterprise private `.zip` plugin package (Pathway 3).
   * Fail-closed: rejects and skips any package whose SHA-256 does not match Hub's authoritative digest.
   */
  private async fetchEnterprisePackageDefinition(
    item: HubEffectivePluginItem,
    actor?: EnterprisePluginActorContext
  ): Promise<PluginDefinition | null> {
    if (!item.packageDownloadPath || !item.packageSha256) return null;
    const cacheKey = `${item.pluginKey}@${item.packageSha256}`;
    const cached = this.packageDefinitionCache.get(cacheKey);
    if (cached) return cached;

    const space = this.getSpaceConfig();
    if (!space.hubUrl || !space.enterpriseId) return null;
    const { headers } = this.buildHeaders(space, actor);
    const downloadUrl = item.packageDownloadPath.startsWith("http")
      ? item.packageDownloadPath
      : `${space.hubUrl}${item.packageDownloadPath.startsWith("/") ? "" : "/"}${item.packageDownloadPath}`;

    try {
      const res = await this.fetchImpl(downloadUrl, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(Math.max(this.timeoutMs, 15_000)),
      });
      if (!res.ok) return null;
      const bytes = new Uint8Array(await res.arrayBuffer());
      const actualSha = createHash("sha256").update(bytes).digest("hex");
      if (actualSha !== item.packageSha256.toLowerCase()) {
        return null;
      }
      const preview = importPackageArchive(bytes);
      const definition = preview.definition;
      const zhMap: Record<string, string> = {};
      if (definition.files?.["locales/zh-CN.json"]) {
        try {
          Object.assign(zhMap, JSON.parse(definition.files["locales/zh-CN.json"]));
        } catch {
          // Ignore malformed locale inside archive
        }
      }
      if (item.nameZh) zhMap[definition.name] = item.nameZh;
      if (item.descriptionZh && definition.description) {
        zhMap[definition.description] = item.descriptionZh;
      }
      const normalized = parsePluginDefinition({
        ...definition,
        key: item.pluginKey,
        ...(item.category ? { category: item.category } : {}),
        files: {
          ...(definition.files ?? {}),
          ...(Object.keys(zhMap).length > 0
            ? { "locales/zh-CN.json": JSON.stringify(zhMap) }
            : {}),
        },
      });
      this.packageDefinitionCache.set(cacheKey, normalized);
      return normalized;
    } catch {
      return null;
    }
  }

  /**
   * Resolves all Hub-hosted enterprise private plugins (`.zip`) and internal HTTP MCPs
   * currently authorized for the active employee's department.
   */
  async resolveEnterpriseCatalogDefinitions(
    actor?: EnterprisePluginActorContext
  ): Promise<PluginDefinition[]> {
    if (!this.isEnterpriseManaged()) return [];
    const policy = await this.getEffectivePolicy(actor);
    if (!policy.managed || policy.policyStatus !== "synced") return [];

    const results: PluginDefinition[] = [];
    for (const item of policy.allowedPluginsByKey.values()) {
      if (item.sourceOrigin === "enterprise_mcp") {
        const synthesized = this.synthesizeEnterpriseMcpDefinition(item);
        if (synthesized) results.push(synthesized);
      } else if (item.sourceOrigin === "enterprise_custom" && item.packageDownloadPath) {
        const downloaded = await this.fetchEnterprisePackageDefinition(item, actor);
        if (downloaded) results.push(downloaded);
      }
    }
    return results;
  }

  /**
   * Invoked by `PolicyScheduleGuard` when Hub publishes `APP_PLUGIN_POLICY_CHANGED`,
   * `TOOL_SUSPENDED`, or `MEMBER_REVOKED`. Clears cache, fetches fresh policy, and notifies
   * PluginService to stop revoked runtimes and rebuild Bot plugin skill caches.
   */
  async handlePolicyDirective(): Promise<EffectiveEnterprisePluginPolicy | null> {
    if (!this.isEnterpriseManaged()) return null;
    this.invalidateCache();
    const fresh = await this.getEffectivePolicy(undefined, { forceRefresh: true });
    if (this.onPolicyInvalidated) {
      await this.onPolicyInvalidated(fresh);
    }
    return fresh;
  }
}
