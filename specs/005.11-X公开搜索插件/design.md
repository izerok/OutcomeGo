# 设计文档 - X 公开搜索插件

状态：Implemented

## 1. 概述

### 1.1 目标

- 提供零开发者后台门槛的合法 X 公开信息插件 `x-search`：无 Key 时可用官方免费 `oEmbed` 读单帖，填入 `XAI_API_KEY` 后启用 xAI 官方 `x_search` 实时搜索与热点聚合。
- 在连接器内建确定性的**关键词/排除词/账号/热度过滤**与**基于 `OPENTEAM_PLUGIN_STATE_DIR` 的持久化监控规则和已读去重**。
- 与 OutcomeGo 平台原生 `UpdateRoutine` 定时任务无缝衔接，实现固定周期拉取新帖并总结推送。

### 1.2 覆盖需求

- `requirements.md` 需求 1（零配置 `oEmbed` + 低门槛 `XAI_API_KEY` 配置）
- `requirements.md` 需求 2（关键词与热度过滤的公开搜索及热点查看）
- `requirements.md` 需求 3（持久化过滤规则与定期增量拉取去重）
- `requirements.md` 非功能需求 1、2、3

### 1.3 技术约束

- 运行时：Bun + TypeScript（`connector/server.ts` 经 `packages/plugins/scripts/generate.ts` 打包为独立 ESM `connector/server.mjs`）。
- 协议：`@modelcontextprotocol/sdk` StdioServerTransport + `@outcomego/plugin-sdk/json-schema` 参数校验。
- 持久化：在 `plugin.json` 中声明 `persistentState: true`，宿主自动为每个插件账号注入环境变量 `OPENTEAM_PLUGIN_STATE_DIR`（独立测试或便携启动时允许通过环境变量指定或退化为内存/自定义路径）。
- 外部依赖：仅依赖运行时内置 `fetch`，不新增任何第三方 npm 依赖。
  - X 官方 oEmbed：`https://publish.twitter.com/oembed`
  - xAI Responses API：`POST {XAI_BASE_URL}/responses`（默认 `https://api.x.ai/v1/responses`）

## 2. 架构

### 2.1 系统结构

```text
用户 / OutcomeGo Bot (含 UpdateRoutine 定时唤醒)
        │  MCP stdio (JSON-RPC)
        ▼
packages/plugins/x-search/connector/server.ts
  ├── config.ts        (读取环境变量、校验 Base URL、脱敏状态)
  ├── oembed.ts        (解析 X 帖子 URL/ID、调用官方免费 oEmbed、HTML 文本提取)
  ├── xai-client.ts    (调用 xAI /responses + x_search + Structured Outputs + 引用解析)
  ├── filtering.ts     (关键词/排除词/账号/热度阈值确定性过滤、帖子去重与排序)
  ├── state-store.ts   (OPENTEAM_PLUGIN_STATE_DIR/state.json 原子持久化：WatchRule + seenPostIds)
  └── server.ts        (注册 8 个 MCP 工具、JSON Schema 校验、统一错误响应)
        │
        ├──► https://publish.twitter.com/oembed        (免费免鉴权单帖读取)
        └──► https://api.x.ai/v1/responses (x_search)  (实时搜 X / 热点 / 定时增量检查)
```

### 2.2 模块职责

| 模块 | 职责 | 输入 | 输出 |
| --- | --- | --- | --- |
| `config.ts` | 解析并校验 `XAI_API_KEY`、`XAI_BASE_URL`、`XAI_MODEL`、`X_SEARCH_DEFAULT_TIMEZONE`、`OPENTEAM_PLUGIN_STATE_DIR` | `NodeJS.ProcessEnv` | `XSearchConfig`（区分 `full` / `oembed_only` 模式） |
| `oembed.ts` | 解析各类 X/Twitter URL 或纯数字状态 ID，请求官方 oEmbed 并安全提取纯文本 | 帖子 URL / ID、`Fetcher` | `PublicPostOEmbed` |
| `xai-client.ts` | 构造带 `x_search` 工具与严格 `json_schema` 的 Responses API 请求；解析输出文本、`response.citations` 与 `url_citation` 注释并做来源对齐 | 搜索/热点请求参数、`XSearchConfig` | `XSearchRawResult`（结构化帖子/话题、引用列表、Token/工具用量） |
| `filtering.ts` | 规范化帖子 ID 与 handle；执行关键词（`any`/`all`）、排除词、账号、热度阈值与已读去重过滤 | 原始帖子列表、过滤条件、`seenPostIds` | 过滤后帖子列表 + `FilterStats` + 警告信息 |
| `state-store.ts` | 读写 `state.json`，管理 `WatchRule` 的增删改查以及 `lastCheckedAt` / `seenPostIds`（有界 500 条）的原子更新 | 规则变更/检查结果 | 持久化后的 `PluginState` / `WatchRule` |
| `server.ts` | 暴露 8 个 MCP 工具，参数校验、编排各模块、屏蔽敏感信息并输出结构化 JSON | MCP Tool Call | MCP `CallToolResult` |

### 2.3 关键流程

#### 2.3.1 单帖公开读取流程（`read_public_post`）

1. 解析输入 `urlOrId`（支持 `x.com/{user}/status/{id}`、`twitter.com/.../status/{id}`、`mobile.twitter.com/...`、`fxtwitter.com/...` 或纯数字状态 ID），归一化为标准链接 `https://x.com/i/status/{id}`。
2. 调用 `https://publish.twitter.com/oembed?url=...&omit_script=true&dnt=true` 获取作者名、作者主页与嵌入 HTML，剥离标签并解码 HTML 实体得到干净正文。
3. 若 `includeContext: true` 且处于 `full` 模式，再追加一次定向 `x_search`（限定该帖子链接/作者）补充讨论上下文与配图/引用说明；若未配 Key 则直接返回 oEmbed 结果并提示 `contextSkipped`。

#### 2.3.2 关键词与热度过滤搜索流程（`search_x_posts`）

1. 校验处于 `full` 模式，规范化过滤条件（`keywords`、`excludeKeywords`、`allowedHandles`、`excludedHandles`、热度条件、`fromDate`、`toDate`）。
2. 构造 xAI Responses API 请求：
   - `tools: [{ type: "x_search", allowed_x_handles?, excluded_x_handles?, from_date?, to_date?, enable_image_understanding?, enable_video_understanding? }]`
   - `text.format: { type: "json_schema", name: "x_posts_result", strict: true, schema: ... }`
   - 提示词明确要求：优先检索符合关键词与热度要求的真实 X 帖子，仅填写真实观测到的互动数值（未观测到必须填 `null`，禁止编造），必须返回完整 `https://x.com/.../status/...` 链接。
3. 从响应提取 `output_text` JSON、`citations` 与 `output[].content[].annotations`（`url_citation`），对齐每条帖子的 `id`、`url` 与 `grounded` 标志。
4. 调用 `filtering.ts` 进行**确定性二次过滤**：
   - 去重同批次重复帖子 ID；
   - 校验关键词（`any` 至少命中一个，`all` 全部命中，不区分大小写，匹配 `text` + `summary`）与排除词；
   - 校验 `allowedHandles` / `excludedHandles`；
   - 校验热度阈值：任何已返回数值低于 `minLikes` / `minReposts` / `minReplies` / `minViews` 的帖子直接剔除；对数值为 `null` 的帖子标记 `metricStatus: "unverified"`，若 `strictPopularityMetrics: true` 则剔除，否则保留并在 `warnings` 中透明提示。
5. 按热度优先级（已验证互动数降序，其次发布时间降序）截断至 `maxResults` 返回。

#### 2.3.3 定期增量拉取与推送流程（`check_watch_rules` + `UpdateRoutine`）

1. 用户在对话中说明关注的关键词、热度门槛与推送周期（例如“每天早 9 点把点赞过百的 AI Agent 新帖总结发给我”）。
2. Bot 调用 `upsert_watch_rule` 持久化规则，并调用平台原生 `UpdateRoutine` 创建定时任务。
3. 每次定时触发时，Bot 调用 `check_watch_rules`（指定 `ruleId` 或检查所有 `enabled: true` 规则）：
   - 自动计算时间窗：若规则已有 `lastCheckedAt`，取 `lastCheckedAt - 1 day` 作为 `fromDate`（抵消 `YYYY-MM-DD` 按天截断与时区边界误差，避免漏帖）；若首次运行则取 `today - lookbackDays`。
   - 调用与 `search_x_posts` 相同的检索与本地过滤流水线，再过滤掉所有存在于 `rule.seenPostIds` 中的旧帖 ID。
   - 若 `dryRun !== true` 且本条规则执行成功，更新 `lastCheckedAt = now`，将本批所有命中的新帖 ID（及过滤后的新帖 ID）合并写入 `seenPostIds`（保留最近 500 条），原子落盘 `state.json`。
4. Bot 收到 `newPosts` 后生成按主题归类、附原帖链接与热度说明的精炼摘要推送给用户；若 `newPosts` 为空则按用户偏好静默跳过或简短回报。

## 3. 组件和接口

### 3.1 核心组件

覆盖需求：1、2、3

- `packages/plugins/x-search/plugin.json`：声明插件元数据、4 个可选配置项、`persistentState: true`、本地 stdio 连接器与 `x-search` Skill。
- `packages/plugins/x-search/connector/`：`config.ts`、`types.ts`、`oembed.ts`、`xai-client.ts`、`filtering.ts`、`state-store.ts`、`server.ts`。
- `packages/plugins/x-search/skills/x-search/SKILL.md`：面向 Bot 的调用策略、成本意识、过滤规则设置与 Routine 定时推送操作手册。
- `packages/plugins/x-search/locales/zh-CN.json` 及 `packages/plugins/src/translations.ts`：完整中文本地化。

### 3.2 数据结构

覆盖需求：1、2、3

#### 3.2.1 `XPostItem`（规范化公开帖子）

| 字段 | 类型 | 必填 | 说明 | 约束 |
| --- | --- | --- | --- | --- |
| `id` | `string` | 是 | X 帖子数字 ID | `/^\d{1,30}$/` |
| `url` | `string` | 是 | 规范化帖子链接 | `https://x.com/.../status/{id}` |
| `authorHandle` | `string` | 否 | 作者 handle（不含 `@`） | 长度 ≤ 32 |
| `authorName` | `string` | 否 | 作者显示名称 | 长度 ≤ 120 |
| `publishedAt` | `string \| null` | 否 | 发布时间（ISO-8601 或日期字符串） | 允许 `null` |
| `text` | `string` | 是 | 帖子正文或摘录 | 不可信外部文本 |
| `summary` | `string` | 否 | 简短中文/英文要点 | 长度 ≤ 500 |
| `metrics` | `{ likes: number \| null; reposts: number \| null; replies: number \| null; views: number \| null }` | 是 | 观测到的互动指标 | 未观测到填 `null`，非负整数 |
| `metricStatus` | `"verified" \| "unverified"` | 是 | 是否包含具体观测数值 | 有任意非空指标为 `"verified"` |
| `popularitySignal` | `"high" \| "medium" \| "low" \| "unknown"` | 是 | 热度定性信号 | 辅助排序与展示 |
| `matchedKeywords` | `string[]` | 是 | 命中的关键词列表 | 去重 |
| `grounded` | `boolean` | 是 | URL/ID 是否在 xAI `citations` 中出现 | 引用溯源标志 |

#### 3.2.2 `WatchRule`（持久化监控规则）

| 字段 | 类型 | 必填 | 说明 | 约束 |
| --- | --- | --- | --- | --- |
| `id` | `string` | 是 | 规则唯一标识 | `^[a-z0-9][a-z0-9_-]{0,63}$` |
| `name` | `string` | 是 | 人类可读规则名 | 1–80 字符 |
| `enabled` | `boolean` | 是 | 是否参与批量增量检查 | 默认 `true` |
| `query` | `string` | 是 | 主题查询描述 | 1–300 字符 |
| `keywords` | `string[]` | 是 | 必含/匹配关键词 | 0–30 项 |
| `keywordMatchMode` | `"any" \| "all"` | 是 | 多关键词逻辑 | 默认 `"any"` |
| `excludeKeywords` | `string[]` | 是 | 排除关键词 | 0–30 项 |
| `allowedHandles` | `string[]` | 是 | 仅看这些账号（不含 `@`） | 0–20 项（xAI 硬限制） |
| `excludedHandles` | `string[]` | 是 | 排除这些账号（不含 `@`） | 0–20 项（xAI 硬限制） |
| `language` | `string \| null` | 否 | 语言偏好（如 `zh`、`en`） | 可选 |
| `minLikes` | `number \| null` | 否 | 最低点赞数门槛 | `>= 0` 整数 |
| `minReposts` | `number \| null` | 否 | 最低转发数门槛 | `>= 0` 整数 |
| `minReplies` | `number \| null` | 否 | 最低回复数门槛 | `>= 0` 整数 |
| `minViews` | `number \| null` | 否 | 最低浏览数门槛 | `>= 0` 整数 |
| `popularityLevel` | `"any" \| "notable" \| "viral"` | 是 | 热度档位 | 默认 `"any"` |
| `strictPopularityMetrics` | `boolean` | 是 | 指标缺失时是否严格剔除 | 默认 `false` |
| `enableImageUnderstanding` | `boolean` | 是 | 是否启用帖子图片理解 | 默认 `false` |
| `enableVideoUnderstanding` | `boolean` | 是 | 是否启用帖子视频理解 | 默认 `false` |
| `lookbackDays` | `number` | 是 | 首次或兜底回溯天数 | 整数 `1..30`，默认 `2` |
| `maxResults` | `number` | 是 | 每次检查最多返回新帖数 | 整数 `1..30`，默认 `10` |
| `createdAt` | `string` | 是 | 创建时间 ISO-8601 | 系统生成 |
| `updatedAt` | `string` | 是 | 更新时间 ISO-8601 | 系统更新 |
| `lastCheckedAt` | `string \| null` | 是 | 最近一次成功增量检查时间 | 初始 `null` |
| `seenPostIds` | `string[]` | 是 | 已读帖子 ID 列表 | 有界最多 500 条 |

#### 3.2.3 `plugin.json` 配置字段

| 字段 Key | 必填 | 敏感 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `XAI_API_KEY` | 是 | 是 | 无 | 连接必填项，xAI API Key（安装后自动展开配置表单，避免未配 Key 就显示已连接） |
| `XAI_BASE_URL` | 否 | 否 | `https://api.x.ai/v1` | xAI Responses API 基础地址 |
| `XAI_MODEL` | 否 | 否 | `grok-4-1-fast` | 执行 `x_search` 的 Grok 模型名 |
| `X_SEARCH_DEFAULT_TIMEZONE` | 否 | 否 | `UTC` | 默认时区（如 `Asia/Shanghai`），用于日期窗口格式化 |

### 3.3 接口契约（MCP 工具集）

覆盖需求：1、2、3

#### 3.3.1 `get_plugin_status`
- 类型：MCP Tool（只读，免费）
- 输入：`{}`
- 输出：`{ mode: "full" | "oembed_only", hasXaiApiKey: boolean, baseUrl: string, model: string, timezone: string, persistentStateEnabled: boolean, watchRuleCount: number, enabledRuleCount: number, capabilities: string[] }`

#### 3.3.2 `read_public_post`
- 类型：MCP Tool（只读；默认免费 `oEmbed`）
- 输入：`{ urlOrId: string, includeContext?: boolean }`
- 输出：`{ id, url, authorName, authorHandle, authorUrl, text, html, source: "oembed" | "oembed+x_search", contextSummary?, relatedCitations?, warning? }`
- 校验：必须能解析出合法纯数字状态 ID；禁止 SSRF（仅请求固定官方域名 `https://publish.twitter.com/oembed`）。

#### 3.3.3 `search_x_posts`
- 类型：MCP Tool（只读，消耗 xAI `x_search`）
- 输入：`{ query: string, keywords?: string[], keywordMatchMode?: "any" | "all", excludeKeywords?: string[], allowedHandles?: string[], excludedHandles?: string[], fromDate?: string, toDate?: string, language?: string, minLikes?: number, minReposts?: number, minReplies?: number, minViews?: number, popularityLevel?: "any" | "notable" | "viral", strictPopularityMetrics?: boolean, enableImageUnderstanding?: boolean, enableVideoUnderstanding?: boolean, maxResults?: number }`
- 输出：`{ query, dateRange: { fromDate, toDate }, summary, posts: XPostItem[], filterStats, citations, usage, warnings }`
- 校验：`fromDate`/`toDate` 符合 `YYYY-MM-DD` 且 `fromDate <= toDate`；`allowedHandles`/`excludedHandles` 各 ≤ 20 且不能同时传递（xAI 限制或互斥校验：若两者都传，仅下发 `allowed_x_handles` 给 xAI 并在本地同时执行 `excludedHandles` 过滤，避免上游 400）；`maxResults` 为 1–30。

#### 3.3.4 `get_x_trends`
- 类型：MCP Tool（只读，消耗 xAI `x_search`）
- 输入：`{ topic?: string, region?: string, timeWindow?: "24h" | "3d" | "7d", keywords?: string[], minLikes?: number, maxTopics?: number }`
- 输出：`{ topic, region, timeWindow, dateRange, summary, trends: Array<{ title, whyTrending, sentiment, representativePosts: XPostItem[] }>, citations, usage, warnings }`

#### 3.3.5 `list_watch_rules`
- 类型：MCP Tool（只读，免费）
- 输入：`{ includeDisabled?: boolean }`
- 输出：`{ persistentStateEnabled: boolean, rules: Array<Omit<WatchRule, "seenPostIds"> & { seenCount: number }> }`

#### 3.3.6 `upsert_watch_rule`
- 类型：MCP Tool（写本地状态，免费）
- 输入：`{ id?: string, name: string, query: string, keywords?: string[], keywordMatchMode?: "any" | "all", excludeKeywords?: string[], allowedHandles?: string[], excludedHandles?: string[], language?: string, minLikes?: number | null, minReposts?: number | null, minReplies?: number | null, minViews?: number | null, popularityLevel?: "any" | "notable" | "viral", strictPopularityMetrics?: boolean, enableImageUnderstanding?: boolean, enableVideoUnderstanding?: boolean, lookbackDays?: number, maxResults?: number, enabled?: boolean, resetSeen?: boolean }`
- 输出：`{ created: boolean, rule: Omit<WatchRule, "seenPostIds"> & { seenCount: number } }`

#### 3.3.7 `delete_watch_rule`
- 类型：MCP Tool（写本地状态，免费）
- 输入：`{ id: string }`
- 输出：`{ deleted: boolean, id: string }`

#### 3.3.8 `check_watch_rules`
- 类型：MCP Tool（增量拉取并更新本地游标，消耗 xAI `x_search`）
- 输入：`{ ruleId?: string, dryRun?: boolean, overrideLookbackDays?: number }`
- 输出：`{ checkedAt: string, dryRun: boolean, totalNewPosts: number, results: Array<{ ruleId, ruleName, status: "ok" | "error", dateRange?, summary?, newPosts: XPostItem[], skippedDuplicateCount: number, filterStats?, warnings?, error? }> }`

## 4. 数据与状态模型

### 4.1 数据关系

- 每个 OutcomeGo 插件账号拥有独立的 `OPENTEAM_PLUGIN_STATE_DIR`，对应唯一文件 `state.json`。
- `PluginState` 持有多个 `WatchRule`；每条 `WatchRule` 独占自己的 `lastCheckedAt` 和 `seenPostIds` 环形缓冲（最大 500 条，超出时淘汰最早 ID）。
- 账号删除时由 OutcomeGo 宿主自动清理 `OPENTEAM_PLUGIN_STATE_DIR`，无残留数据。

### 4.2 状态流转

| 状态 | 含义 | 进入条件 | 退出条件 |
| --- | --- | --- | --- |
| `oembed_only` | 免费只读单帖模式 | `XAI_API_KEY` 未配置或为空 | 用户配置有效 `XAI_API_KEY` |
| `full` | 完整搜索与监控模式 | `XAI_API_KEY` 已配置且 `XAI_BASE_URL` 合法 | 用户清空 `XAI_API_KEY` |
| `rule.never_checked` | 规则新建尚未拉取 | `upsert_watch_rule` 创建或 `resetSeen: true` | `check_watch_rules` 成功（非 `dryRun`） |
| `rule.tracking` | 规则持续增量追踪 | 至少成功执行过一次增量拉取 | 规则被禁用、删除或重置 |

## 5. 错误处理

### 5.1 错误类型

- `CONFIG_ERROR`：缺少 `XAI_API_KEY`、非法 `XAI_BASE_URL` 或未启用持久化目录时写规则。
- `INVALID_INPUT`：URL 无法提取状态 ID、日期范围非法、handle 数量超过 20、未知 `ruleId`。
- `AUTH_ERROR`：xAI 返回 401/403（API Key 无效或无权限）。
- `RATE_LIMITED`：xAI 或 oEmbed 返回 429。
- `NOT_FOUND`：oEmbed 返回 404/403（帖子已删除、受保护账号或不存在）。
- `UPSTREAM_ERROR`：xAI 返回 5xx、非预期响应结构或无法解析有效输出。
- `TIMEOUT`：上游请求超时。

### 5.2 错误响应格式

```json
{
  "error": {
    "code": "CONFIG_ERROR",
    "message": "XAI_API_KEY is required for live X search. Add it in plugin account settings, or use read_public_post for free oEmbed lookups.",
    "retryable": false
  }
}
```

### 5.3 处理策略

1. 输入校验错误：由 JSON Schema 校验器与参数规范化函数在发出任何网络请求前直接拦截返回。
2. 凭据脱敏：构造错误消息前替换或避免拼入 `XAI_API_KEY`；不向外部日志输出授权头。
3. 游标保护：`check_watch_rules` 中单条规则报错时绝不推进该规则的 `lastCheckedAt` 与 `seenPostIds`，保证下次 Routine 重试不会漏帖。
4. 批量隔离：`check_watch_rules` 检查多条规则时逐条捕获异常，单条失败不影响其余规则执行与保存。

## 6. 正确性属性

### 6.1 属性 1：增量拉取幂等与不重复推送

*对于任何* 监控规则，在连续两次非 `dryRun` 的 `check_watch_rules` 调用中，若上游返回相同的帖子 ID 集合，第二次调用返回的 `newPosts` 必须为空，且 `skippedDuplicateCount` 等于重复条数。

**验证需求：** 需求 3（验收标准 3.3、3.4）

### 6.2 属性 2：关键词与热度过滤确定性

*对于任何* 帖子集合与过滤规则：
- 包含 `excludeKeywords` 中任意词（不区分大小写）的帖子绝不会出现在结果中；
- `keywordMatchMode === "all"` 时每条保留帖子必须命中全部 `keywords`，`"any"` 时必须至少命中一个；
- 若某帖子的已报告指标（如 `likes`）严格小于 `minLikes`，该帖子绝不会出现在结果中；若 `strictPopularityMetrics === true` 且 `minLikes > 0`，`likes === null` 的帖子绝不会出现在结果中。

**验证需求：** 需求 2（验收标准 2.2、2.3）

### 6.3 属性 3：无 Key 模式降级安全

*对于任何* 未设置 `XAI_API_KEY` 的启动环境，`get_plugin_status` 与 `read_public_post` 必须正常工作，`search_x_posts` / `get_x_trends` / `check_watch_rules` 必须立即返回 `CONFIG_ERROR` 且不发起 xAI 网络请求。

**验证需求：** 需求 1（验收标准 1.1、1.2）、需求 2（验收标准 2.5）

## 7. 测试策略

### 7.1 单元测试

- `oembed.ts`：各类 URL 格式（`x.com`、`twitter.com`、移动端、带 query 参数、纯数字 ID）、非法 URL 拒绝、HTML 实体解码与标签剥离、404/超时错误处理。
- `filtering.ts`：关键词 `any`/`all`、排除词、handle 规范化与过滤、热度阈值（已知数值低于/高于阈值、未知数值 `strictPopularityMetrics` 开关）、跨批次去重与排序。
- `state-store.ts`：规则创建/更新/删除、handle 数量限制、有界 `seenPostIds` 截断（500 上限）、原子写持久化、重启后重载。
- `xai-client.ts`：请求体构造（`x_search` 参数、结构化输出 schema、`allowed_x_handles` 与 `excluded_x_handles` 互斥安全处理）、响应解析与 `citations` 对齐、401/429/5xx/非法 JSON 容错、Key 脱敏。

### 7.2 集成测试

- 通过 `callTool` 端到端测试全部 8 个 MCP 工具：
  - 无 Key 模式下 `get_plugin_status` + `read_public_post` 成功，`search_x_posts` 返回 `CONFIG_ERROR`；
  - 完整模式下 `search_x_posts`、`get_x_trends`、`upsert_watch_rule` → `check_watch_rules`（含首次拉取、二次去重、`dryRun` 不推进游标、单条报错不破坏游标）全链路验证。
- `packages/plugins` 仓库级校验：`bun run generate`、`catalog.test.ts`、`upstream.test.ts`、`bun run typecheck`。

### 7.3 验证映射

| 需求 | 设计章节 | 验证方式 |
| --- | --- | --- |
| `requirements.md` 需求 1 | `design.md` §2.3.1、§3.2.3、§3.3.1、§3.3.2 | `oembed` & `server` 测试（无 Key / 完整模式） |
| `requirements.md` 需求 2 | `design.md` §2.3.2、§3.2.1、§3.3.3、§3.3.4、§6.2 | `filtering` & `xai-client` & `server` 测试 |
| `requirements.md` 需求 3 | `design.md` §2.3.3、§3.2.2、§3.3.5–3.3.8、§4、§6.1 | `state-store` & `check_watch_rules` 幂等/游标集成测试 |
| `requirements.md` 非功能需求 1–3 | `design.md` §1.3、§5、§7 | 凭据脱敏测试 + `packages/plugins` 全量 `generate`/`typecheck`/`test` |

## 8. 风险与待确认项

### 8.1 风险

- **xAI `x_search` 热度数值并非强保证字段**：xAI 服务端不提供硬性 `min_likes` 参数，互动数值依赖 Grok 在检索上下文中读取并返回。缓解措施：设计中同时提供定性 `popularityLevel` 与定量阈值，本地强制剔除已知低于阈值的帖子，对未知数值帖子透明标注 `metricStatus: "unverified"` 并提供 `strictPopularityMetrics` 开关。
- **跨日 `from_date` 边界**：xAI `x_search` 的 `from_date` 粒度为 `YYYY-MM-DD`。缓解措施：增量检查自动前推 1 天重叠窗口，由 `seenPostIds` 精确按帖子 ID 去重，既不漏帖也不重复推送。
- **中转站兼容性**：部分非官方 OpenAI 兼容中转站可能不支持 xAI `/v1/responses` 的 `x_search` 工具。缓解措施：文档与配置帮助明确说明需使用官方 `https://api.x.ai/v1` 或完整透传 Responses API `x_search` 的代理。

### 8.2 待确认项

- 无阻塞项；后续如用户进一步提出“个人书签/私信/发帖”需求，可独立引入上游 OAuth 版 `packages/plugins/x`，与本插件 `x-search` 共存。
