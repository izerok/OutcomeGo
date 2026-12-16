# 任务清单 - 自定义 MCP JSON 输入

需求见 [requirements.md](requirements.md)，设计见 [design.md](design.md)。

- [x] plugin-sdk 解析层 `mcp-json.ts` + 单测（变体/校验/冲突/脱敏）
- [x] CustomMcpView JSON 模式（预览/勾选/改名/stdio 二次确认/打码导出）+ 中英双语
- [x] 相关测试与 typecheck 实跑；推分支 fork CI 绿
- [x] UI 视觉核验截图逐项（JSON 模式/预览/错误态/小屏）
- [x] 真 MCP 实连（远程免 key + 本地 stdio）initialize + tools/list
