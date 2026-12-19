# 需求规格：企业私有插件包下载与内网 HTTP MCP 集成（Spec 017.7.3）

## R1. 消费 Hub 托管企业私有插件包（途径 3）

- **R1.1**：当 Hub `GET /api/v1/app-plugins/policy` 返回 `sourceOrigin === "enterprise_custom"` 且带有 `packageDownloadPath` 和 `packageSha256` 的已授权条目时，员工实例通过 `EnterprisePluginPolicyService` 携带企业内部身份头从 Hub 下载 `.zip`。
- **R1.2**：必须执行严格 SHA-256 校验（Fail-Closed）：若下载内容摘要与 Hub 策略声明的 `packageSha256` 不一致、响应非 2xx 或包结构解析失败，必须拒绝进入插件目录。
- **R1.3**：校验通过后使用 `@outcomego/plugin-sdk/archive` 的 `importPackageArchive` 解析并注入 Hub 配置的中文名称/简介映射，以 `(pluginKey, sha256)` 键缓存，避免重复下载。

## R2. 动态合成企业内网 HTTP/SSE MCP（途径 4）

- **R2.1**：当 Hub 策略返回 `sourceOrigin === "enterprise_mcp"` 且包含 `mcpConfig` 时，动态合成标准 `PluginDefinition`（`components: ["mcp"]`、`connections[0].transport = "http"`、`endpoint = mcpConfig.endpoint`、`auth = mcpConfig.auth`）。
- **R2.2**：当 `auth === "token"` 时，必须自动在 `setup.fields` 中生成 `key: "token"`、`secret: true`、`required: true` 的个人令牌字段，确保员工在各自实例中填写个人凭据而非共享凭据。
- **R2.3**：透传管理员配置的非敏感静态请求头（`configuration.headers`）、OAuth Scopes 与连接指引，并通过 `parsePluginDefinition` 校验。

## R3. 统一目录融合、安装与收回联动

- **R3.1**：`PluginService.catalog()` 将本地内置目录与 `enterprisePluginPolicy.resolveEnterpriseCatalogDefinitions()` 合并，使途径 3 与途径 4 自动复用到 `GET /api/plugins`、搜索、详情、安装前 `install-check`、Skill 投影与 Bot 运行时链路。
- **R3.2**：当管理员在 Hub 收回部门权限或删除插件并触发 `APP_PLUGIN_POLICY_CHANGED` 时，已安装的私有插件 Skill 自动从 Bot 缓存剥离、MCP 运行时停止、目录中隐藏，且保留本地历史凭据并允许员工卸载。
- **R3.3**：个人空间（`spaceKind !== "enterprise"`）零回归，不发起任何 Hub 请求。
