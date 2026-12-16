# 019-自定义 MCP JSON 输入

状态：已实现待验收（分支 `feat/custom-mcp-json`）

桌面端「添加自定义 MCP」支持粘贴业界标准 `{"mcpServers": {...}}` JSON，一次导入多个 server，解决现有单 server 表单须逐项拆填、无法直接粘贴 Claude Code / Cursor / VS Code 导出配置的问题。

- 需求：[requirements.md](requirements.md)
- 设计：[design.md](design.md)
- 任务：[tasks.md](tasks.md)
