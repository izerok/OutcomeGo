# 设计文档 - 企业版应用插件中心 Hub 权限联动与运行时拦截

状态：Draft · 关联：[总览](README.md) · [需求](requirements.md) · [任务清单](tasks.md) · [验收场景](docs/README.md)

<a id="s1"></a>
## 1. 概述

### 1.1 目标

- 在 OutcomeGo 员工实例中引入统一的 `EnterprisePluginPolicyService`，将企业模式下的应用插件中心完全切换为 **Hub 权威白名单（Default-Deny / Fail-Closed）** 驱动；
- 全链路收口插件目录展示、安装校验、连接/认证/配置写操作、Bot 内部插件管理动作、Bot MCP 工具调用与插件技能缓存投影，消除所有绕过路径；
- 接入 `policy-schedule-guard.ts` 消费 Hub `APP_PLUGIN_POLICY_CHANGED` 指令，实现撤权后秒级停运受影响进程、剔除技能缓存并保留本地历史凭据供员工解绑；
- 在 `packages/contracts` 以向后兼容的可选字段扩展 `PluginSettingsView` 与 `PluginInstallView`，并升级桌面端应用插件中心 UI。

### 1.2 覆盖需求

- `requirements.md` 需求 1（启动目录同步与 Fail-Closed 策略客户端）
- `requirements.md` 需求 2（目录与全部发现入口过滤）
- `requirements.md` 需求 3（安装/连接/配置/自定义插件权威鉴权）
- `requirements.md` 需求 4（撤权实时阻断与本地凭据保留）
- `requirements.md` 需求 5（桌面端 UI 适配与多端向后兼容）
- `requirements.md` 需求 6（权限恢复与调岗/交接衔接）

### 1.3 技术约束

- 服务端：Bun + TypeScript + Effect + Prisma（`apps/server/src/services/` 与 `apps/server/src/routes/`）
- 契约包：`packages/contracts/src/index.ts`（保持向后兼容，所有新增企业治理字段均为可选属性）
- 桌面端：React + TypeScript（`apps/desktop/src/renderer/components/outcomego/plugin-settings.tsx`、`plugins/marketplace-browse.tsx`、`plugin-detail-view.tsx`）
- 个人空间隔离：严格以 `getServerSpaceConfig().spaceMode === "enterprise"`（或 `isEnterpriseModelManaged()`）为开关；个人空间零外部请求、零行为变化。

<a id="s2"></a>
## 2. 架构

<a id="s2-1"></a>
### 2.1 系统结构

```mermaid
flowchart TB
    subgraph Clients["员工端 (Desktop / iOS / Android)"]
        C1["应用插件中心 UI"]
    end

    subgraph Server["OutcomeGo 员工实例服务端 (apps/server)"]
        R1["plugin-query.ts / plugin-mutation.ts / plugin-management.ts"]
        P1["EnterprisePluginPolicyService (短TTL缓存 + Fail-Closed)"]
        P2["PolicyScheduleGuard (消费 APP_PLUGIN_POLICY_CHANGED)"]
        S1["PluginQueries (目录过滤 + 撤权标注)"]
        S2["PluginService / PluginInstallations (安装校验 + syncPluginSkillCache过滤)"]
        S3["PluginInvocations / PluginConnectors (Bot 运行时调用拦截)"]
        S4["InternalToolService (Bot GetPlugin/InstallPlugin 拦截)"]
    end

    subgraph Hub["OutcomeGo Hub (006.2)"]
        H1["POST /api/v1/internal/app-plugins/catalog-sync"]
        H2["GET /api/v1/app-plugins/policy"]
        H3["POST /api/v1/app-plugins/:key/install-check"]
        H4["GET /api/v1/templates/policy-directives"]
    end

    C1 --> R1
    R1 --> P1 & S1 & S2
    S1 & S2 & S3 & S4 --> P1
    P2 -->|失效缓存 + 停运进程 + 重建技能缓存| P1 & S2
    P1 --> H1 & H2 & H3
    P2 --> H4
```

<a id="s2-2"></a>
### 2.2 模块职责

| 模块 | 职责 | 输入 | 输出 |
| --- | --- | --- | --- |
| `apps/server/src/services/enterprise-plugin-policy-service.ts`（新增） | 对接 Hub 应用插件策略 API；启动异步同步内置插件元数据；维护短 TTL 缓存；实现 Fail-Closed 判定；暴露 `getEffectivePolicy`、`assertPluginAllowed`、`assertPluginInstallAllowed`、`handlePolicyDirective` | 企业/成员上下文、`pluginKey`、Hub 响应 | `EffectiveEnterprisePluginPolicy`、放行/拒绝异常 |
| `apps/server/src/services/policy-schedule-guard.ts`（扩展） | 消费 `APP_PLUGIN_POLICY_CHANGED` 指令，回调 `EnterprisePluginPolicyService.handlePolicyDirective` 触发缓存失效与存量撤权处置 | Hub `PolicyDirective` | 缓存清理与撤权处理结果 |
| `apps/server/src/services/plugin/queries.ts`（扩展） | 在企业模式下按 `allowedPluginKeys` 过滤 `settings()` 的 `catalog`、`composer()` 的可选列表，并为 `installs[]` 标注 `enterpriseGovernance` 及顶部 `enterprisePluginGovernance` | 本地安装、内置目录、有效策略 | 过滤与标注后的 `PluginSettingsView` |
| `apps/server/src/services/plugin-service.ts`（扩展） | 1) 安装前实时调用 `assertPluginInstallAllowed`；2) `syncPluginSkillCache()` 过滤已撤权插件技能；3) 提供 `enforceRevokedPlugins(allowedKeys)` 停运已撤权插件 MCP 进程并刷新技能缓存；4) 拦截 Bot 内部 `GetPlugin` / `InstallPlugin` | `pluginKey`、有效白名单 | 严格受控的插件安装、缓存同步与运行时状态 |
| `apps/server/src/services/plugin/invocations.ts` & `connectors.ts`（扩展） | 在 `invoke()`、`deliverConnectedChannel()`、`storeConnectorSecret()` 入口校验目标连接所属 `pluginKey` 仍被允许，否则抛出 `enterprise_plugin_revoked` | `connectionId`、`pluginKey` | 放行执行或阻断异常 |
| `apps/server/src/routes/plugin-mutation.ts` & `plugin-management.ts`（扩展） | 将静态 `assertEnterprisePluginAllowed` 升级为异步调用 `app.enterprisePluginPolicy.assertPluginAllowed(...)` / `assertPluginInstallAllowed(...)`，明确放行 `DELETE /api/plugins/:key`、`disconnect`、`DELETE .../account`、`DELETE .../messaging` | HTTP 请求 | 403/409/503 或正常响应 |
| `apps/desktop/src/renderer/components/outcomego/plugin-settings.tsx` 等（扩展） | 渲染企业托管空状态、Hub 不可达提示、隐藏自定义 MCP/插件源入口、展示已撤权插件横幅并禁用除卸载/断开/移除账号外的所有操作 | `PluginSettingsView` | 企业合规应用插件中心 UI |

<a id="s2-3"></a>
### 2.3 关键流程

<a id="s2-3-1"></a>
#### 2.3.1 启动元数据同步流程
1. 员工实例启动并初始化 `PluginService` 后，若处于 `enterprise` 模式且配置了 `OUTCOMEGO_HUB_BASE_URL` + `OUTCOMEGO_HUB_INTERNAL_TOKEN` + `OUTCOMEGO_ENTERPRISE_ID`；
2. 从 `packages/plugins` 内存目录提取全部内置插件的轻量元数据（含从 `locales/zh-CN.json` 解析出的中文名/描述），异步 `POST /api/v1/internal/app-plugins/catalog-sync`（带 5s 超时，失败最多退避重试 2 次）；
3. 严禁上传任何脚本正文、二进制图标或本地凭据。

<a id="s2-3-2"></a>
#### 2.3.2 缓存与 Fail-Closed 策略判定流程
1. `EnterprisePluginPolicyService.getEffectivePolicy(actor?)`：
   - 个人模式直接返回 `{ managed: false, allowAll: true }`；
   - 企业模式下根据 `(enterpriseId, memberId)` 查询内存缓存（默认 `TTL = 30_000ms`，可通过 `OUTCOMEGO_ENTERPRISE_PLUGIN_POLICY_TTL_MS` 配置，范围 `5_000–60_000ms`）；
   - 缓存命中且未过期 → 返回缓存的 `allowedPluginKeys`、`policyVersion`、`allowCustomMcp`、`allowCustomPluginSources`；
   - 缓存未命中或已过期 → 请求 Hub `GET /api/v1/app-plugins/policy`（5s 超时，单飞去重 in-flight coalescing 防止并发风暴）；
   - 若 Hub 请求失败（网络异常 / 5xx / 超时）→ **严禁复用过期放行缓存**，返回 `{ managed: true, policyStatus: "unavailable", allowedPluginKeys: new Set(), allowCustomMcp: false, allowCustomPluginSources: false }`；
   - 若 Hub 返回 `403 MEMBER_ACCESS_BLOCKED` → 返回停权状态并抛错阻断访问。
2. `assertPluginInstallAllowed(pluginKey, actor?)`：
   - 个人模式直接放行；
   - 企业模式下 **绕过缓存，直接实时调用** Hub `POST /api/v1/app-plugins/:pluginKey/install-check`；
   - Hub 返回 `200 ALLOW` → 放行，并若 `policyVersion` 变化则触发刷新本地策略缓存；
   - Hub 返回 `403` / `409` → 映射为 `ApiError(403, "enterprise_plugin_not_authorized", ...)` 或 `ApiError(409, "enterprise_plugin_disabled", ...)`；
   - Hub 不可达 → 抛出 `ApiError(503, "enterprise_plugin_policy_unavailable", ...)`。

<a id="s2-3-3"></a>
#### 2.3.3 管理员撤权后的实时处置流程
1. 管理员在 Hub 禁用插件 `github` 或将某部门从 `github` 移出，Hub 递增 `mandatory_policy_version` 并写入 `APP_PLUGIN_POLICY_CHANGED` 指令；
2. 员工实例 `policy-schedule-guard.ts` 轮询拉取到新指令（或用户刷新页面触发缓存过期重载）：
   - 立即清空 `EnterprisePluginPolicyService` 内存缓存并拉取最新有效策略；
   - 调用 `PluginService.enforceRevokedPlugins(newAllowedKeys)`：
     a. 查询本地所有 `status = 'installed'` 且 `pluginKey NOT IN newAllowedKeys` 的插件安装及其全部连接；
     b. 对每个受影响连接调用 `this.stopRuntime(connection.id, connection.transport)` 立即关闭运行中的 MCP 进程/HTTP 会话；
     c. **不修改** `credentials`、**不删除** `pluginInstallation`（保留历史凭据）；
     d. 调用 `this.syncFileCaches()`（内部调用 `syncPluginSkillCache`），仅将命中 `newAllowedKeys` 的插件技能投影至 Bot 技能目录，已撤权插件技能立即从运行时移除；
3. 此后：
   - 员工刷新插件中心：`github` 从 `catalog` 消失；在「已安装」中仍可见，但带 `enterpriseGovernance: { state: "revoked", canUninstall: true }`；
   - Bot 尝试调用 `github` 工具：`PluginInvocations.invoke()` 拦截并报错 `enterprise_plugin_revoked`；
   - 员工点击「断开连接」「移除账号」或「卸载插件」：路由层显式放行，顺利完成清理。

<a id="s3"></a>
## 3. 组件和接口

### 3.1 核心组件

覆盖需求：1、2、3、4、5、6

- `packages/contracts/src/index.ts`：扩展 `PluginSettingsView` 与 `PluginInstallView` 可选治理字段
- `apps/server/src/services/enterprise-plugin-policy-service.ts`：新增企业插件策略服务
- `apps/server/src/services/model-governance/workspace-model-guard.ts`：收敛旧版静态插件白名单函数，标记为仅在无 Hub 配置的测试/离线兜底使用，避免与 Hub 策略冲突
- `apps/server/src/services/policy-schedule-guard.ts`：扩展消费 `APP_PLUGIN_POLICY_CHANGED` 指令
- `apps/server/src/services/plugin/queries.ts`：过滤 `settings()` 与 `composer()`
- `apps/server/src/services/plugin/management.ts`：过滤 `overview()` 中插件市场条目
- `apps/server/src/services/plugin-service.ts`：启动同步、安装校验、`syncPluginSkillCache` 过滤、`enforceRevokedPlugins`、Bot 内置插件动作过滤/拦截
- `apps/server/src/services/plugin/invocations.ts` & `connectors.ts`：Bot 运行时工具调用与外部渠道投递拦截
- `apps/server/src/routes/plugin-mutation.ts` & `plugin-management.ts`：统一接入异步 `EnterprisePluginPolicyService` 门禁，显式放行解绑/卸载路由
- `apps/desktop/src/renderer/components/outcomego/plugin-settings.tsx`、`plugins/marketplace-browse.tsx`、`plugin-detail-view.tsx`：企业托管 UI 适配

<a id="s3-2"></a>
### 3.2 契约扩展（`packages/contracts/src/index.ts`，向后兼容）

覆盖需求：2、4、5

```ts
export interface EnterprisePluginGovernanceSummaryView {
  managed: boolean;
  enforcementMode: "hub_allowlist_default_deny";
  policyStatus: "synced" | "unavailable";
  policyVersion: number | null;
  allowCustomMcp: boolean;
  allowCustomPluginSources: boolean;
  message?: string;
}

export interface PluginInstallEnterpriseGovernanceView {
  state: "allowed" | "revoked" | "policy_unavailable";
  reason?: string;
  usageGuidelines?: string;
  canUninstall: boolean;
}
```

- 在 `PluginSettingsView` 新增可选字段：`enterprisePluginGovernance?: EnterprisePluginGovernanceSummaryView;`
- 在 `PluginInstallView` 新增可选字段：`enterpriseGovernance?: PluginInstallEnterpriseGovernanceView;`
- 所有字段均为可选，个人空间不返回或返回 `managed: false`，旧版 iOS/Android 客户端无任何解析破坏。

<a id="s3-3"></a>
### 3.3 路由拦截与放行清单

覆盖需求：2、3、4

| 路由 / 动作 | 企业模式策略要求 | 撤权插件行为 |
| --- | --- | --- |
| `GET /api/plugins` | 拉取有效策略过滤 `catalog`，保留并标注 `installs[]` | 从 `catalog` 隐藏；`installs[]` 标注 `revoked` |
| `GET /api/plugin-management` | 按 `allowedPluginKeys` 过滤可安装列表 | 隐藏未授权目录与自定义源入口 |
| `GET /api/plugins/composer` | 仅返回已安装且仍在 `allowedPluginKeys` 的插件 | 从 Bot 编排器隐藏 |
| `POST /api/plugins/install` | **实时**调用 Hub `install-check` | 拦截（`403`/`409`/`503`） |
| `POST /api/plugin-connections/:id/{connect,authenticate,authenticate/callback,authenticate/manual,accounts,configure,restart,test,dsh-pair}` | 核验连接所属 `pluginKey` 在有效白名单内 | 拦截（`403`/`409`/`503`） |
| `PUT /api/plugin-connections/:id/configuration` | 核验连接所属 `pluginKey` 在有效白名单内 | 拦截 |
| `PUT /api/plugins/:key/environment`、`POST /api/plugins/:key/{update,rollback}` | 核验 `pluginKey` 在有效白名单内 | 拦截 |
| `POST /api/plugins/custom-mcp`、`/api/plugin-drafts/*`、`/api/plugin-sources/*` | 校验 `allowCustomMcp` / `allowCustomPluginSources` | 默认一律拦截（`403`） |
| `PluginInvocations.invoke` / `deliverConnectedChannel` / `storeConnectorSecret` | 核验连接所属 `pluginKey` 在有效白名单内 | 拦截（`enterprise_plugin_revoked`） |
| Bot `ListPlugins` / `SearchPlugins` / `GetPlugin` / `InstallPlugin` | 仅可见白名单内插件；安装走实时 `install-check` | 不可发现、不可安装 |
| `DELETE /api/plugins/:key`（卸载） | **显式放行** | 允许卸载并清理本地配置/凭据 |
| `POST /api/plugin-connections/:id/disconnect` | **显式放行** | 允许断开 |
| `DELETE /api/plugin-connections/:id/account` | **显式放行** | 允许移除账号与凭据 |
| `DELETE /api/plugin-connections/:id/messaging` | **显式放行** | 允许解绑外部消息渠道 |

<a id="s4"></a>
## 4. 数据与状态模型

本规格**不新增或修改 Prisma 数据库表结构**（零主仓 DB 迁移风险）：
- 权限真相源完全归属 Hub（`Hub 006.2`）；
- 员工实例仅在内存中保存带过期时间的有效策略快照（`EffectiveEnterprisePluginPolicy`），并在收到 `APP_PLUGIN_POLICY_CHANGED` 或安装/连接前按规则刷新；
- 已安装插件的本地数据库记录（`PluginInstallation` / `PluginConnection` / `ProcessSecret`）在撤权时保持原样，确保历史凭据不被静默删除，并可在管理员恢复权限后无损复原。

<a id="s5"></a>
## 5. 错误处理

### 5.1 统一错误码

| HTTP 状态 | `ApiError.code` | 含义与前端展示建议 |
| --- | --- | --- |
| `403` | `enterprise_plugin_not_authorized` | 当前部门未被企业管理员授权使用该插件，请联系管理员在 Hub 应用插件中心配置 |
| `409` | `enterprise_plugin_disabled` | 该插件已被企业管理员在 Hub 中停用（透传 `disabledReason` 如有） |
| `403` | `enterprise_plugin_revoked` | 已安装插件的企业权限已被收回，已停止连接与工具调用；可卸载或移除账号 |
| `503` | `enterprise_plugin_policy_unavailable` | 无法连接企业 Hub 获取应用插件权限策略，为保障合规已暂停该操作，请稍后重试 |
| `403` | `enterprise_custom_mcp_blocked` | 企业空间禁止自行添加未准入的自定义 MCP |
| `403` | `enterprise_plugin_source_blocked` | 企业空间禁止导入未准入的自定义插件包或插件源 |

### 5.2 处理策略

1. **并发刷新防穿透（Single-Flight）**：多个并发请求同时命中过期缓存时，共享同一个发往 Hub 的 HTTP Promise，避免瞬时并发打爆 Hub。
2. **启动同步非阻塞**：启动时的 `catalog-sync` 失败只打结构化日志，不阻塞服务器监听和健康检查。
3. **停止运行时幂等**：撤权停运 MCP 进程时若连接原本已断开或计算机暂不可达，记录日志并继续清理 Bot 技能缓存，不中断策略处理循环。

<a id="s6"></a>
## 6. 正确性属性

### 6.1 属性 1：不可见即不可安装且不可调用
*对于任何* 企业模式成员，若某 `pluginKey` 不在 Hub 返回的 `allowedPluginKeys` 中，则 `GET /api/plugins` 的 `catalog` 必须不包含该插件，且一切安装、连接、配置、Bot 安装与运行时工具调用均必须被拒绝。

**验证需求：** 需求 1、需求 2、需求 3、需求 4

### 6.2 属性 2：Fail-Closed 离线安全不变量
*对于任何* 企业模式下 Hub 不可达且无未过期策略缓存的时刻，系统返回给员工的可见目录必须为空，且禁止放行任何安装、连接或工具调用请求。

**验证需求：** 需求 1

### 6.3 属性 3：撤权保留历史凭据且允许安全解绑
*对于任何* 此前已安装且后来被 Hub 收回权限的插件，系统必须阻断其运行和写配置操作，但数据库中的连接凭据不得被自动抹除，且卸载/断开/移除账号接口必须继续成功执行。

**验证需求：** 需求 4、需求 5

### 6.4 属性 4：个人空间零回归不变量
*对于任何* 运行在个人空间（`spaceMode === "personal"`）的实例，系统不得发起任何 Hub 插件策略请求，且内置 41+ 插件展示、安装与自定义 MCP 能力保持与改造前完全一致。

**验证需求：** 需求 1

<a id="s7"></a>
## 7. 测试策略

### 7.1 单元测试
- `EnterprisePluginPolicyService`：缓存命中/过期、并发 Single-Flight、Hub 超时/5xx Fail-Closed、个人模式旁路、错误码映射、`catalog-sync` 载荷裁剪（零凭据）

### 7.2 集成测试（`bash scripts/test-db.sh`）
- 新增 `apps/server/test/enterprise-app-plugin-governance.test.ts`：
  1. 企业模式默认空目录与安装被 Hub `install-check` 拒绝
  2. 不同部门模拟返回不同白名单时，`GET /api/plugins`、`GET /api/plugin-management`、`GET /api/plugins/composer` 过滤准确
  3. 允许安装后，模拟 Hub 发出 `APP_PLUGIN_POLICY_CHANGED` 收回权限：验证停止运行进程、从 Bot 技能缓存移除、`PluginInvocations.invoke` 与 `connect`/`configure` 被拒、本地凭据保留、`DELETE /api/plugins/:key` 和 `DELETE .../account` 仍可成功
  4. Hub 断连时 Fail-Closed 阻断，恢复后重新放行
  5. Bot 内部 `GetPlugin` / `InstallPlugin` 在未授权时被拒
  6. 个人空间模式全量插件与自定义 MCP 回归通过

### 7.3 前端组件测试
- 新增/扩展桌面端测试（`apps/desktop`）：
  - 验证企业空目录提示、Hub 不可达提示、隐藏自定义 MCP/源按钮、撤权插件横幅与禁用/解绑按钮状态。

### 7.4 验证映射

| 需求 | 设计章节 | 验证方式 |
| --- | --- | --- |
| `requirements.md` 需求 1 | `design.md` §2.3.1、§2.3.2 | `enterprise-app-plugin-governance.test.ts` 同步与 Fail-Closed 用例 |
| `requirements.md` 需求 2 | `design.md` §2.2、§3.3 | `enterprise-app-plugin-governance.test.ts` 多入口目录过滤用例 |
| `requirements.md` 需求 3 | `design.md` §2.3.2、§3.3 | `enterprise-app-plugin-governance.test.ts` 安装/连接/配置/自定义 MCP 鉴权用例 |
| `requirements.md` 需求 4 | `design.md` §2.3.3、§3.3、§4 | `enterprise-app-plugin-governance.test.ts` 撤权处置、凭据保留与解绑放行用例 |
| `requirements.md` 需求 5 | `design.md` §3.2、§3.1 | 桌面端插件中心组件测试与契约类型检查 |
| `requirements.md` 需求 6 | `design.md` §2.3.3 | 权限恢复与切换成员/部门集成用例 |

<a id="s8"></a>
## 8. 风险与待确认项

### 8.1 风险
- **技能型内置插件（如 `1password`）无常驻 MCP 进程**：若只拦截 `PluginInvocations.invoke` 而不同步更新 Bot 技能缓存，Bot 仍可能通过本地 shell 执行已投影的 `SKILL.md` 脚本。缓解措施：本设计明确在 `syncPluginSkillCache()` 中按 `allowedPluginKeys` 过滤技能并同步撤销插件对应的进程环境变量注入（仅向 Bot 运行时注入当前获授权插件的 `processSecret`）。
- **员工实例已连接但桌面端停留旧页面**：管理员撤权后，若用户未刷新插件中心页面直接点击连接/配置，前端可能先发出请求。缓解措施：后端全链路拦截返回明确错误码，桌面端收到 `enterprise_plugin_not_authorized` / `enterprise_plugin_disabled` / `enterprise_plugin_revoked` 后自动触发一次 `api.pluginSettings()` 刷新并展示最新撤权横幅。

### 8.2 待确认项
- 移动端（iOS/Android）本期已通过服务端过滤自动生效“只看已授权插件”，是否需要在后续迭代中为 iOS/Android 单独补充“已撤权横幅与原因文案”原生 UI 组件，待桌面端联调完成后视需求排期。
