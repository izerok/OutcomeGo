# 设计文档 - 自定义 MCP JSON 输入

状态：Draft。需求见 [requirements.md](requirements.md)，任务见 [tasks.md](tasks.md)。

## 落点

- 解析层：`packages/plugin-sdk/src/mcp-json.ts` 纯函数，无 UI/DB 依赖，单测在 `packages/plugin-sdk/test/mcp-json.test.ts`。
  - `parseMcpServersJson(text, existingNames)` → `{ servers, errors }`；每个 server 含名称、传输、url/command/args/cwd、env、headers、auth 推断、密钥键名、警告、冲突标记、默认勾选。
  - `maskMcpServersJson(servers)` → 打码后的 `mcpServers` JSON 文本。
- UI：桌面端 `CustomMcpView`（plugin-detail-view.tsx）加「表单 / 粘贴 JSON」模式切换；JSON 模式粘贴后实时预览，确认后逐个调用现有 `addCustomMcp`（onSubmit 改为数组入参，表单模式传单元素数组）。
- 服务端零改动：env/headers 沿用现有 credentials 存储，manifest 不含密钥。

## 关键决策

- 密钥不进插件 definition：与现有自定义 MCP 一致，落 connection credentials，预览与导出打码。
- 部分失败：逐个导入，前序成功保留，错误明示失败 server 名（不回显密钥）。
- `type: sse` 按 http 传输导入并警告（运行时 Streamable HTTP + SSE 均支持）；`envFile` 警告不支持、忽略该字段。
