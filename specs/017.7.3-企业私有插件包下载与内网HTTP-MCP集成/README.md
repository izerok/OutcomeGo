# Spec 017.7.3：企业私有插件包下载与内网 HTTP MCP 集成

## 1. 规格定位

- **父规格**：[Spec 017.7.2 企业版应用插件中心 Hub 权限联动与运行时拦截](../017.7.2-企业版应用插件中心Hub权限联动与运行时拦截/README.md)
- **协同规格（Hub 仓）**：`006.3-企业私有插件包托管与内网HTTP-MCP管控`
- **目标**：在企业空间员工实例中，无缝消费 Hub 授权下发的两类企业内部专用插件：
  1. **途径 3（Hub 托管企业私有 `.zip` 插件包）**：从 Hub 受控下载接口拉取 `.zip`，强制执行 SHA-256 摘要校验（Fail-Closed），通过 `@outcomego/plugin-sdk/archive` 解析并按 `(pluginKey, sha256)` 缓存后并入标准插件目录。
  2. **途径 4（Hub 登记企业内网 HTTP/SSE MCP）**：根据策略接口返回的 `mcpConfig`，动态合成标准 `PluginDefinition`（`transport: "http"`，按需生成个人 `token` 输入字段或 `oauth` / `none` 配置），并入标准插件目录。

## 2. 文档索引

- [需求规格 requirements.md](requirements.md)
- [设计方案 design.md](design.md)
- [实施任务与验证记录 tasks.md](tasks.md)
- [补充资料 docs/README.md](docs/README.md)
