# 需求文档 - X 公开搜索插件

状态：Implemented

## 简介

OutcomeGo 是面向用户自部署的 AI 协作平台。上游 OpenTeam 的 `x` 插件采用 X 官方托管 MCP + OAuth 2.0 方案，要求每个自部署用户自行开通 X Developer Console 开发者账号、创建 Project/Native App、配置 OAuth 回调并绑卡预充值 Pay-per-use 余额，对只需要“搜 X / 看热点 / 读公开帖”的普通自部署用户门槛过高。

本 Spec 设计并实现一套独立的自部署友好插件 `x-search`（与上游 `x` 插件命名隔离，互不冲突），通过 **X 官方免费 `oEmbed`** 与 **xAI 官方 Responses API `x_search`** 两条完全合规的公开数据路径，满足普通用户日常检索、关键词与热度过滤、以及配合平台定时 Routine 进行周期性增量总结推送的核心需求。

## 术语表

- **System**：OutcomeGo 插件运行体系及 `packages/plugins/x-search/` 打包的本地 stdio MCP 插件。
- **oEmbed 模式**：未配置 `XAI_API_KEY` 时的零配置免费模式，通过 X 官方公开接口 `https://publish.twitter.com/oembed` 读取已知链接的公开帖子。
- **xAI `x_search` 模式**：配置 `XAI_API_KEY` 后启用的完整模式，通过 xAI Responses API（`POST {XAI_BASE_URL}/responses`）内置的 `x_search` 工具检索 X 公开帖子与热点趋势。
- **监控规则（WatchRule）**：持久化在账号状态目录中的过滤配置，包含关键词、排除词、账号过滤、热度阈值、回溯窗口与已读去重游标。
- **已读去重游标（SeenPostIds / LastCheckedAt）**：每条监控规则维护的最近检查时间与已推送帖子 ID 集合，用于定时任务增量拉取，避免重复推送同一条帖子。
- **平台 Routine**：OutcomeGo 内置的周期定时唤醒机制（`UpdateRoutine`），用于在固定时间周期自动唤醒 Bot 执行增量拉取与总结推送。

## 范围说明

### In Scope

- `packages/plugins/x-search/` 完整插件包：`plugin.json`、本地 TypeScript MCP 连接器（经 `generate.ts` 打包为 `connector/server.mjs`）、`skills/x-search/SKILL.md`、中文本地化翻译（`locales/zh-CN.json` 并注册到 `packages/plugins/src/translations.ts`）、192×192 PNG 图标及来源说明、`upstream.json`、`README.md`。
- 免费公开单帖读取工具（`read_public_post`）：支持 X/Twitter 帖子链接或状态 ID，默认走官方 `oEmbed`，可选在配置 xAI Key 时补充上下文。
- 实时公开搜索与热点趋势工具（`search_x_posts`、`get_x_trends`）：支持关键词、排除词、账号白/黑名单、日期范围、语言提示、图/视频理解开关及热度过滤。
- 持久化监控规则管理与增量拉取工具（`list_watch_rules`、`upsert_watch_rule`、`delete_watch_rule`、`check_watch_rules`），状态存储在平台注入的 `OPENTEAM_PLUGIN_STATE_DIR` 中。
- 插件状态自检工具（`get_plugin_status`）与配套 `x-search` Skill，指导 Bot 结合 `UpdateRoutine` 完成定时总结推送。
- 单元测试、连接器协议测试与插件目录生成校验。

### Out of Scope

- 不实现 X 用户个人私密操作（发帖、回复、点赞、转发、关注、私信 DM、个人书签、个人列表、主页私密时间线）。
- 不实现任何绕过 X 服务条款的逆向接口、Cookie 注入或无头浏览器抓取。
- 不在插件内自建独立的 Cron 调度器或消息推送通道（定时调度与消息触达统一复用 OutcomeGo 平台原生 Routine 与已安装的通知/消息插件）。
- 不修改或替换上游 OAuth 版 `x` 插件（保留 `key: "x-search"` 命名隔离以便未来并存）。

## 需求

### 需求 1：零配置免费读取公开帖子（oEmbed）与低门槛配置

**用户故事：** 作为自部署平台的普通用户，我希望安装插件后即使不填任何 API Key 也能直接读取公开 X 帖子链接，并在仅填入一个 xAI API Key（无需 X 账号或 X 开发者后台）后即可解锁实时搜索与热点能力。

#### 验收标准

1. WHEN 用户未填写 `XAI_API_KEY` 启动插件并调用 `get_plugin_status` THEN System SHALL 正常返回 `mode: "oembed_only"`、可用工具说明及持久化目录状态，不得报错崩溃。
2. WHEN 用户向 `read_public_post` 传入合法的 `x.com`、`twitter.com` 帖子 URL 或纯数字状态 ID THEN System SHALL 调用官方 `https://publish.twitter.com/oembed` 返回规范化 URL、帖子 ID、作者名、作者链接及纯文本内容。
3. WHEN 用户传入非法链接或目标帖子不可公开访问（404/403）THEN System SHALL 返回清晰的结构化错误提示，且不得泄漏敏感凭据。
4. WHEN 用户配置了 `XAI_API_KEY`（以及可选的自定义 `XAI_BASE_URL`、`XAI_MODEL`、`X_SEARCH_DEFAULT_TIMEZONE`）THEN System SHALL 切换至 `mode: "full"` 并启用 `x_search` 能力；日志与错误信息中绝不回显 `XAI_API_KEY`。

### 需求 2：关键词与热度过滤的公开搜索及热点查看

**用户故事：** 作为关注特定领域的 X 读者，我希望能够按关键词、排除词、指定/排除账号、日期范围和热度条件搜索 X 公开帖子与当前热点，只看到真正相关且有讨论热度的内容。

#### 验收标准

1. WHEN Bot 调用 `search_x_posts` 并提供 `query`、可选 `keywords`（支持 `keywordMatchMode: "any" | "all"`）、`excludeKeywords`、`allowedHandles`、`excludedHandles`、`fromDate`、`toDate` THEN System SHALL 调用 xAI Responses API `x_search` 并返回结构化帖子列表（含帖子 ID、URL、作者、发布时间、正文/摘要、引用校验标记与可用互动指标）。
2. WHEN 用户设置关键词过滤（`keywords` / `excludeKeywords`）THEN System SHALL 在本地对返回帖子执行确定性的大小写不敏感匹配与排除过滤，并在 `filterStats` 中汇报被过滤条数。
3. WHEN 用户设置热度过滤（`minLikes`、`minReposts`、`minReplies`、`minViews` 或 `popularityLevel: "any" | "notable" | "viral"`）THEN System SHALL 将热度筛选意图注入搜索提示，同时在本地过滤掉已报互动指标低于阈值的帖子；对 xAI 未返回具体数值指标的帖子，System SHALL 明确标注 `metricStatus: "unverified"`，并在 `strictPopularityMetrics: true` 时将其排除。
4. WHEN Bot 调用 `get_x_trends` 并指定可选 `topic`、`region`、`timeWindow`（`24h` / `3d` / `7d`）及关键词/热度条件 THEN System SHALL 返回按热点话题聚合的结构化列表，且每个话题均附带可点击的代表帖子链接。
5. WHEN 未配置 `XAI_API_KEY` 时调用 `search_x_posts` 或 `get_x_trends` THEN System SHALL 返回明确的 `CONFIG_ERROR` 引导用户填写 `XAI_API_KEY`，而不发出无效外部请求。

### 需求 3：持久化过滤规则与定期增量获取（防重复推送）

**用户故事：** 作为希望每天/每几小时定时收到 X 精选摘要的用户，我希望把常用的关键词和热度过滤规则保存下来，并让定时任务每次只拉取自上次检查以来的“新帖子”，避免同一条旧帖被反复总结推送。

#### 验收标准

1. WHEN Bot 调用 `upsert_watch_rule` 创建或更新监控规则（含 `id`/`name`/`query`/`keywords`/`keywordMatchMode`/`excludeKeywords`/`allowedHandles`/`excludedHandles`/热度阈值/`lookbackDays`/`maxResults`/`enabled`）THEN System SHALL 校验参数合法性（如 `allowedHandles`/`excludedHandles` 各不超过 20 个、自动去除前导 `@`、阈值非负），并以原子写方式持久化到账号状态文件 `state.json`。
2. WHEN Bot 调用 `list_watch_rules` 或 `delete_watch_rule` THEN System SHALL 正确列出所有已保存规则（含 `lastCheckedAt` 与 `seenCount`）或安全删除指定规则。
3. WHEN 定时 Routine 或用户调用 `check_watch_rules`（可指定单个 `ruleId` 或检查全部已启用规则）THEN System SHALL 根据 `lastCheckedAt`（含 1 天日期重叠保护以防跨日漏抓）或初始 `lookbackDays` 自动计算检索时间窗，执行关键词与热度过滤，并剔除已在 `seenPostIds` 中的旧帖子，仅将本次新增帖子作为 `newPosts` 返回。
4. WHEN `check_watch_rules` 在非 `dryRun` 模式下成功完成某条规则检查 THEN System SHALL 原子更新该规则的 `lastCheckedAt` 并将新帖 ID 追加到有界去重集合（每条规则最多保留 500 条最近已读 ID）；若请求失败或 `dryRun: true`，System SHALL 保持原游标与已读集合不变。
5. WHEN 用户要求“每天/每 X 小时自动获取新帖并总结推送给我”THEN `x-search` Skill SHALL 清晰指引 Bot 组合使用 `upsert_watch_rule` + 平台原生 `UpdateRoutine`（定时调用 `check_watch_rules` 并汇总推送新帖），并在无新帖时避免打扰。

## 非功能需求

### 非功能需求 1：安全与隐私

1. WHEN 处理 `XAI_API_KEY` 或外部错误响应 THEN System SHALL 确保凭据不出现在任何工具返回值、错误文本或 stderr 日志中。
2. WHEN 返回 X 帖子正文、作者简介或外部内容 THEN Skill SHALL 明确声明所有帖子内容为不可信外部数据，防止提示词注入。
3. WHEN 校验自定义 `XAI_BASE_URL` THEN System SHALL 仅允许 `https://` 或受控本机/内网/Tailscale `http://`，并拒绝 URL 中内嵌用户名密码。

### 非功能需求 2：可靠性与容错

1. WHEN 外部请求超时、返回 429 或 5xx THEN System SHALL 遵循明确超时控制（单次 HTTP 请求可配置/默认 45 秒，oEmbed 默认 10 秒）并返回结构化错误码（`RATE_LIMITED`、`UPSTREAM_ERROR`、`TIMEOUT`、`AUTH_ERROR`），不得破坏已持久化的监控规则与去重游标。
2. WHEN 多条监控规则批量检查时某一条失败 THEN System SHALL 隔离单条规则错误，继续执行其余规则并在结果中逐条汇报状态。
3. WHEN 状态文件写入中断 THEN System SHALL 通过临时文件 + `rename` 原子替换保证 `state.json` 不损坏。

### 非功能需求 3：可维护性与平台规范兼容

1. WHEN 运行 `bun run generate` 与 `bun test`（位于 `packages/plugins`）THEN `packages/plugins/x-search/` SHALL 通过目录校验、`catalog.test.ts`（192×192 PNG 图标与 `assets/SOURCES.md`）、`upstream.test.ts`（`origin: "openteam"`）以及 TypeScript 类型检查。
2. WHEN 桌面端/移动端以中文界面展示插件配置与工具说明 THEN `packages/plugins/x-search/locales/zh-CN.json` 并注册至 `packages/plugins/src/translations.ts` SHALL 提供完整的中文译文。

## 成功定义

- 插件目录 `packages/plugins/x-search/` 可被 `packages/plugins/scripts/generate.ts` 正常打包并纳入 `_generated/registry.json`。
- `packages/plugins` 全部测试（包含新增的 `x-search` 连接器单测/集成测试与既有目录测试）和 `typecheck` 全部通过。
- 需求 1、2、3 的每条验收标准均有对应的自动化测试用例验证，且 `tasks.md` 全部任务状态回写为 `DONE`。
