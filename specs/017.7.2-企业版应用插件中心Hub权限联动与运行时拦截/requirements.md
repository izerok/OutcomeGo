# 需求文档 - 企业版应用插件中心 Hub 权限联动与运行时拦截

状态：Draft · 关联：[总览](README.md) · [设计文档](design.md) · [任务清单](tasks.md) · [验收场景](docs/README.md)

## 简介

目前 OutcomeGo 员工实例在企业模式下虽然具备少量基于环境变量 `OUTCOMEGO_ENTERPRISE_ALLOWED_PLUGINS` 的静态黑名单检查（`workspace-model-guard.ts`），但仍存在四个核心问题：

1. **应用插件中心全量暴露**：`GET /api/plugins` 直接返回本地 `packages/plugins` 全部 41+ 个内置插件，员工可以看到并尝试安装未获企业授权的插件。
2. **未对接 Hub 部门级动态权限**：无法按员工所属部门（含父子部门继承）动态过滤可见列表与校验安装权限，且管理员在 Hub 修改权限后无法实时生效。
3. **存在 Bot 侧与运行时绕过路径**：Bot 可通过内置插件搜索/安装动作（`GetPlugin`、`InstallPlugin`）、MCP 工具调用（`PluginInvocations.invoke`）以及插件技能缓存（`syncPluginSkillCache`）绕过 HTTP 路由层检查。
4. **撤权后存量插件缺少明确状态反馈与温和解绑通道**：当管理员收回某部门插件权限后，员工端需要立即阻断继续使用，但不应粗暴抹除员工本地历史凭据，应清晰提示并保留断开/解绑/卸载能力。

本规格面向 **企业空间员工（桌面端/移动端）**、**企业员工实例服务端** 与 **Bot 运行时**，与 `Hub 006.2` 协同实现“未在 Hub 配置一律不可见、不可安装；配置后按部门精准可见可用；收回后即时拦截且可安全解绑”的完整体验。

## 术语表

- **System**：OutcomeGo 员工实例服务端（`apps/server`）、共享契约包（`packages/contracts`）以及桌面端/移动端客户端（`apps/desktop`、`apps/ios`、`apps/android`）。
- **企业应用插件策略（Enterprise App Plugin Policy）**：员工实例从 Hub `GET /api/v1/app-plugins/policy` 拉取的当前成员有效白名单（`allowedPluginKeys`）、策略版本（`policyVersion`）及自定义 MCP/插件源开关。
- **Fail-Closed（失败关闭）**：在企业模式下，若 Hub 不可达、返回鉴权错误或策略缓存已过期且刷新失败，系统默认拒绝展示未验证插件、拒绝新安装/连接/配置与工具调用，绝不回退为“放行全部内置插件”。
- **撤权插件（Revoked Installed Plugin）**：员工此前曾安装，但当前已不在 Hub 下发的 `allowedPluginKeys` 中的插件（如管理员禁用该插件、移出所属部门授权或员工调岗至无权部门）。

## 范围说明

### In Scope

- 企业模式启动时异步向 Hub 上报内置 `packages/plugins` 轻量元数据（`POST /api/v1/internal/app-plugins/catalog-sync`）。
- 新增 `EnterprisePluginPolicyService`，负责对接 Hub `GET /api/v1/app-plugins/policy` 与 `POST /api/v1/app-plugins/:pluginKey/install-check`，维护短 TTL 缓存并响应 `APP_PLUGIN_POLICY_CHANGED` 指令实时失效。
- 按 Hub 白名单严格过滤 `GET /api/plugins`、`GET /api/plugin-management`、`GET /api/plugins/composer` 及 Bot 内部插件发现/查看工具。
- 对安装、连接、认证、配置、环境变量、更新/回滚、MCP 工具调用、外部渠道投递及 Bot 插件技能缓存投影实施全链路动态鉴权。
- 撤权后停止对应 MCP 进程、剔除 Bot 技能缓存、标注 `enterpriseGovernance.state = "revoked"`，同时保留本地历史凭据并放行卸载/断开连接/移除账号操作。
- 桌面端应用插件中心 UI 适配（空状态提示、Hub 不可达提示、隐藏自定义 MCP/插件源入口、撤权提示横幅与禁用操作/保留解绑按钮），以及共享契约向后兼容保障（iOS/Android 自动生效服务端目录过滤）。

### Out of Scope

- Hub 控制面数据库、策略配置 API 与 Hub 管理后台 UI（由 `Hub 006.2` 承接）。
- 个人独立空间（`spaceMode === "personal"`）的任何插件中心行为变更。
- 自动删除员工本地已保存的第三方 OAuth Token 或 API Key 凭据（需由员工或管理员通过显式断开/移除账号/卸载触发）。

## 需求

<a id="r1"></a>
### 需求 1：启动目录同步与 Hub 动态白名单策略客户端（Fail-Closed）

**用户故事：** 作为企业运维管理员，我希望员工实例在企业模式下自动把内置插件元数据同步给 Hub，并以 Hub 策略作为唯一权限来源且在 Hub 不可达时严格失败关闭，以便企业权限体系始终一致且不可被本地配置绕过。

#### 验收标准

1. WHEN 员工实例以企业空间模式（`spaceMode === "enterprise"`）启动且已配置 Hub 连接信息 THEN System SHALL 在后台异步调用 Hub `POST /api/v1/internal/app-plugins/catalog-sync`，上报本地 `packages/plugins` 全部内置插件的轻量元数据（`pluginKey`、`name`、`nameZh`、`description`、`descriptionZh`、`category`、`components`、`publisher`、`version`）；若同步失败则记录警告日志但不阻塞实例启动。
2. WHEN 员工实例需要判定某成员的应用插件权限 THEN System SHALL 调用 Hub `GET /api/v1/app-plugins/policy` 获取并缓存该成员的有效策略（默认短 TTL ≤ 30 秒），不得使用静态环境变量 `OUTCOMEGO_ENTERPRISE_ALLOWED_PLUGINS` 扩大 Hub 授权范围。
3. WHEN Hub 不可达、超时或返回 `5xx` 且无未过期有效策略缓存 THEN System SHALL 进入 `fail-closed` 态：目录查询返回空 `catalog` 并标注 `enterprisePluginGovernance.policyStatus = "unavailable"`，所有安装、连接、配置与工具调用请求一律返回 `503 enterprise_plugin_policy_unavailable`。
4. WHEN 员工实例在个人空间模式（`spaceMode === "personal"`）运行 THEN System SHALL 完全跳过 Hub 插件策略同步与拦截，保持 100% 原有个人版插件市场行为。

<a id="r2"></a>
### 需求 2：应用插件中心与全部发现入口的可见性过滤

**用户故事：** 作为企业员工，我希望在企业空间打开应用插件中心或让 Bot 查找可用插件时，只看到企业管理员已为我所在部门开放的插件，而不看到无法安装的未授权插件。

#### 验收标准

1. WHEN 企业空间员工请求 `GET /api/plugins` THEN System SHALL 仅在 `catalog` 中返回 `pluginKey` 命中当前成员 `allowedPluginKeys` 的插件；未在 Hub 配置或当前部门无权的插件不得出现在 `catalog` 中。
2. WHEN 企业空间尚未为该员工所在部门开放任何插件 THEN System SHALL 返回 `catalog = []` 以及 `enterprisePluginGovernance = { managed: true, enforcementMode: "hub_allowlist_default_deny", policyStatus: "synced", ... }`。
3. WHEN 企业空间员工请求 `GET /api/plugin-management` 或 `GET /api/plugins/composer?botId=...` THEN System SHALL 按同一有效白名单过滤可浏览/可绑定插件列表，已撤权插件不得出现在 Bot 新建/编排器可选插件列表中。
4. WHEN Bot 在企业空间调用内部插件检索/详情工具（如 `ListPlugins` / `SearchPlugins` / `GetPlugin`）THEN System SHALL 仅返回命中 `allowedPluginKeys` 的插件；查询未授权插件时返回明确受限提示，不泄露未授权插件安装指引。

<a id="r3"></a>
### 需求 3：安装、连接、配置与自定义插件入口的权威鉴权

**用户故事：** 作为企业安全管理员，我希望员工即使直接构造 HTTP 请求或通过 Bot 发起插件安装、连接、配置或添加自定义 MCP/插件包，都会被服务端按 Hub 实时策略拦截。

#### 验收标准

1. WHEN 企业空间员工或 Bot 发起插件安装（`POST /api/plugins/install` 或 Bot `InstallPlugin` 工具）THEN System SHALL 实时调用 Hub `POST /api/v1/app-plugins/:pluginKey/install-check`（不绕过实时校验）；仅当 Hub 返回 `200 ALLOW` 时继续安装，否则透传阻断错误（`403 enterprise_plugin_not_authorized` 或 `409 enterprise_plugin_disabled` 或 `503 enterprise_plugin_policy_unavailable`）。
2. WHEN 企业空间员工对已安装插件发起连接、OAuth 认证、新增账号、配置修改、连接测试、DSH 配对、环境变量更新、重启、更新或回滚（`/api/plugin-connections/:id/{connect,authenticate,accounts,configure,configuration,test,restart,dsh-pair}`、`/api/plugins/:key/{environment,update,rollback}`）THEN System SHALL 核验该插件仍在当前成员有效白名单内，否则拒绝并返回 `403 enterprise_plugin_not_authorized`（或插件已停用错误）。
3. WHEN 企业空间员工或 Bot 尝试添加自定义 MCP（`POST /api/plugins/custom-mcp`）或导入自定义插件包/插件源（`/api/plugin-drafts/*`、`/api/plugin-sources/*`）且 Hub 策略 `allowCustomMcp = false` / `allowCustomPluginSources = false` THEN System SHALL 严格拦截并返回 `403`。

<a id="r4"></a>
### 需求 4：权限收回后的运行时实时阻断与本地凭据保留

**用户故事：** 作为企业安全管理员与普通员工，我希望当管理员在 Hub 停用某插件或收回某部门权限后，该部门已安装的插件立即停止工具调用与技能生效，但不要擅自抹除我本地的历史账号凭据，并允许我自行断开或卸载。

#### 验收标准

1. WHEN 员工实例策略轮询（`policy-schedule-guard.ts`）收到 Hub `APP_PLUGIN_POLICY_CHANGED` 或 `TOOL_SUSPENDED` 指令 THEN System SHALL 立即使本地插件策略缓存失效、拉取最新有效策略，对不再属于 `allowedPluginKeys` 的已安装插件执行两项即时处置：
   - 停止其正在运行的本地 MCP/stdio/http 进程或连接会话；
   - 重新执行 `syncPluginSkillCache()`，将已撤权插件的技能文件从 Bot 运行时技能缓存中剔除。
2. WHEN Bot 在运行时尝试调用某已撤权插件的 MCP 工具（`PluginInvocations.invoke`）、渠道投递（`PluginConnectors.deliverConnectedChannel`）或写入连接器密钥（`storeConnectorSecret`）THEN System SHALL 实时阻断调用，返回结构化错误码 `enterprise_plugin_revoked` 并告知模型与用户“该插件的企业使用权限已被管理员收回”。
3. WHEN 某已安装插件被收回权限 THEN System SHALL **保留**数据库中的本地安装记录与历史连接凭据（不自动清空 `credentials` 或删除 `pluginInstallation`），并在 `GET /api/plugins` 的 `installs[]` 中为该条目附加 `enterpriseGovernance: { state: "revoked", reason: "...", canUninstall: true }`。
4. WHEN 员工对已撤权插件执行卸载（`DELETE /api/plugins/:key`）、断开连接（`POST /api/plugin-connections/:id/disconnect`）、移除账号（`DELETE /api/plugin-connections/:id/account`）或解绑外部消息渠道（`DELETE /api/plugin-connections/:id/messaging`）THEN System SHALL 允许操作正常完成，确保员工或管理员能够干净清理历史绑定与本地凭据。

<a id="r5"></a>
### 需求 5：桌面端应用插件中心 UI 适配与多端兼容

**用户故事：** 作为企业员工，我希望在桌面端打开应用插件中心时，能够清楚了解当前部门开放了哪些插件、为何列表为空，以及已安装插件被管理员收回权限后能直接看到原因并一键解绑或卸载。

#### 验收标准

1. WHEN 桌面端在企业空间渲染应用插件中心且 `catalog` 为空 THEN System SHALL 根据 `enterprisePluginGovernance.policyStatus` 显示明确引导：
   - `synced`：显示“当前部门暂无已开放的应用插件，请联系企业管理员在 Hub 应用插件中心配置部门权限”；
   - `unavailable`：显示“暂时无法连接企业 Hub 获取应用插件权限策略，请稍后重试或联系管理员”。
2. WHEN 桌面端在企业空间渲染应用插件中心且 `allowCustomMcp === false` / `allowCustomPluginSources === false` THEN System SHALL 隐藏“添加自定义 MCP”、“导入自定义插件包”与“添加插件源”等未开放入口。
3. WHEN 桌面端展示 `enterpriseGovernance.state === "revoked"` 的已安装插件卡片或详情页 THEN System SHALL 显示醒目的“企业权限已收回”状态标签与提示横幅，禁用连接、授权、重新配置、测试与更新按钮，并保持「断开连接」「移除账号」「卸载插件」按钮可点击。
4. WHEN iOS / Android 移动端在企业空间拉取 `GET /api/plugins` THEN System SHALL 依靠服务端过滤自然只展示已授权插件目录，新增的 `enterprisePluginGovernance` 与 `enterpriseGovernance` 字段全部保持可选向后兼容，不导致旧版移动端解析异常。

<a id="r6"></a>
### 需求 6：权限恢复与离职/调岗衔接

**用户故事：** 作为企业员工与 IT 管理员，我希望管理员重新开放权限后员工端可立即恢复查看与使用（无需重装或重配凭据），而员工调岗或机器人离职交接后严格按新部门权限生效。

#### 验收标准

1. WHEN 管理员在 Hub 重新启用此前被关闭的插件或重新授权该员工所在部门 THEN System SHALL 在下次策略刷新（≤ 30s 或手动刷新页面）后自动将插件恢复至 `catalog`，解除 `revoked` 标记，重新同步该插件技能到 Bot 缓存，并允许员工基于保留的本地配置重新连接或恢复调用。
2. WHEN 企业员工发生调岗（`Hub 002`）或机器人离职交接给另一部门员工（`Hub 008 / 017.4`）THEN System SHALL 按当前有效成员身份向 Hub 查询最新插件权限，原部门专属插件自动转入不可见与阻断态，新部门已授权插件自动可用。

## 非功能需求

### 非功能需求 1：性能

1. WHEN 员工频繁打开应用插件中心或 Bot 连续发起多次工具调用 THEN System SHALL 借助进程内短 TTL（默认 30 秒）策略缓存避免每次调用都产生跨网 RTT，确保常态额外延迟 ≤ 2ms；仅安装（`POST /api/plugins/install`）与缓存失效后请求实时访问 Hub。

### 非功能需求 2：可靠性与安全性

1. WHEN 策略缓存超时且刷新 Hub 失败 THEN System SHALL 严格执行 Fail-Closed，不得无限期沿用过期放行缓存。
2. WHEN 向 Hub 同步目录元数据或查询策略 THEN System SHALL 绝不发送任何员工第三方插件凭据、OAuth Token、私有环境变量或聊天记录，仅传输插件静态元数据与成员身份上下文。

### 非功能需求 3：可维护性

1. WHEN 未来新增新的插件操作路由或 Bot 工具调用入口 THEN System SHALL 通过统一的 `EnterprisePluginPolicyService` 门禁函数（`assertPluginAllowed`、`assertPluginInstallAllowed`、`filterAllowedPlugins`）收口，避免散落的环境变量判断逻辑。

## 成功定义

- 企业模式下未在 Hub 配置任何插件时，员工打开桌面端/移动端应用插件中心 `catalog` 为空并显示清晰提示，直接调用 `POST /api/plugins/install` 返回 `403`。
- 同一企业内不同部门员工（研发部 vs 财务部）打开应用插件中心看到的插件列表严格不同，且子部门员工自动继承父部门开放的插件。
- 管理员在 Hub 停用插件或移出部门后，员工端在策略同步后立即隐藏该插件、停止 MCP 进程、剔除 Bot 技能并阻断工具调用，同时本地凭据保留且可正常卸载/解绑。
- 个人空间回归测试 100% 通过，无任何功能退化。
