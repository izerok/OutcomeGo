# 设计方案：企业私有插件包下载与内网 HTTP MCP 集成（Spec 017.7.3）

## D1. 策略服务扩展（`enterprise-plugin-policy-service.ts`）

- 扩展 `HubEffectivePluginItem`：增加 `sourceOrigin`、`packageSha256`、`packageSizeBytes`、`packageDownloadPath` 与 `mcpConfig`（`HubEnterpriseMcpConfig`）。
- 新增 `synthesizeEnterpriseMcpDefinition(item)`：构造符合 `parsePluginDefinition` 规范的 HTTP MCP `PluginDefinition`；针对 `auth === "token"` 自动声明 `token` 密钥字段，针对中文名称/简介写入 `locales/zh-CN.json`。
- 新增 `fetchEnterprisePackageDefinition(item, actor)`：检查内存缓存 `packageDefinitionCache`（key: `${pluginKey}@${packageSha256}`），未命中时请求 Hub 下载端点，校验 `sha256(bytes) === item.packageSha256`，调用 `importPackageArchive(bytes)` 与 `parsePluginDefinition(...)`。
- 新增 `resolveEnterpriseCatalogDefinitions(actor)`：仅在企业空间且策略 `synced` 时遍历 `policy.allowedPluginsByKey`，解析并返回所有已授权的企业私有包与内网 MCP 定义。

对应需求：R1、R2、R3.3。

## D2. 目录融合（`plugin-service.ts`）

- 更新 `PluginService.catalog()`：先取 `this.management.catalog()`，再追加 `await this.enterprisePluginPolicy.resolveEnterpriseCatalogDefinitions()`（按 `key` 去重，企业下发定义不重复覆盖同名键，且保留目录统一消费接口）。
- 下游 `PluginQueries.settings()`、`searchCatalog()`、`catalogDetail()`、`PluginService.install()`、`syncFileCaches()` 与 `enforceRevokedPlugins()` 无需分叉即可原生支持途径 3 与途径 4 的展示、安装、Skill 缓存同步与收回拦截。

对应需求：R3.1、R3.2。
