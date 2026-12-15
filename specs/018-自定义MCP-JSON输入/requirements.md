# 需求文档 - 自定义 MCP JSON 输入

状态：Draft

## 简介

OutcomeGo 已有自定义 MCP（桌面端「添加自定义 MCP」单 server 表单，服务端 `addCustomMcp`），env/headers 以 JSON 片段填写；但不支持粘贴完整的标准 `mcpServers` 配置。用户从其他客户端复制配置时须逐项拆填，多 server 须重复多次。

## 范围说明

### In Scope

- 桌面端「添加自定义 MCP」新增 JSON 输入模式：粘贴 → 预览 → 确认导入。
- 标准 `{"mcpServers": {"name": {command,args,env,cwd} | {url,headers,type}}}` 多 server 一次导入。
- 兼容变体：单 server 对象、server 数组、VS Code `servers` 键、`type: http/sse/stdio/streamable-http`。
- 复用现有 `addCustomMcp` 逐个落库，env/headers 进现有 credentials 存储，不新造明文存储。

### Out of Scope

- 移动端 JSON 导入；插件包（PackageStudio）导入路径不变。
- `envFile`、`${workspaceFolder}` 等编辑器变量展开（明示警告，不静默吞）。
- 已安装 server 的凭据导出（服务端不回显 credentials）；仅支持导入预览的打码导出。

## 需求

### 需求 1：解析与校验

- JSON 语法错误给出位置（行/列）；字段类型错误定位到 server 与字段。
- `command` 与 `url` 互斥且必填其一；未知字段警告不阻断；`disabled: true` 默认不勾选并明示。
- 重名（与已安装同名或 JSON 内重复）默认跳过，预览明示，可改名后导入。

### 需求 2：密钥保护

- env/headers 值在预览中打码，只显示键名；日志与错误信息不回显值。
- 打码导出 JSON 时密钥值替换为 `********`。

### 需求 3：导入体验

- 预览列出每个 server 的名称、传输、命令或 URL、密钥键名、冲突与警告，可逐个勾选、改名。
- 含 stdio server 时明示本地命令执行风险，须二次确认才可导入。
- 中英双语文案；导入后在已安装列表连接并以 tools/list 探活（现有连接流程）。

## 验收标准

- 解析变体/校验/冲突/脱敏单测全过；相关 typecheck 与 fork CI 绿。
- 真 MCP 实连：公开免 key 远程 MCP 与本地 stdio 样例各跑通 initialize + tools/list。
- UI 视觉核验：JSON 模式、预览、错误态、小屏逐项目检。
