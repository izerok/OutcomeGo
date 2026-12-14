# Spec 005.11 - X 公开搜索插件（xAI x_search + 免费 oEmbed）

状态：Implemented

## 目录说明

- [requirements.md](./requirements.md)：业务背景、范围边界、功能需求与非功能需求
- [design.md](./design.md)：插件架构、数据结构、MCP 工具契约、过滤与增量去重设计、错误处理与测试策略
- [tasks.md](./tasks.md)：分阶段可追踪的任务清单与验证标准
- [docs/README.md](./docs/README.md)：补充文档索引

## 核心目标

面向**自部署平台普通用户**提供一套**合法合规、低门槛**的 X（Twitter）公开信息接入插件（`packages/plugins/x-search/`）：

1. **零配置免费读公开帖**：无需任何 Key 即可通过 X 官方 `oEmbed` 接口读取公开帖子正文与作者信息。
2. **低门槛实时搜 X 与看热点**：仅需配置 1 个 `XAI_API_KEY`（免 X 账号、免 X 开发者后台、免 OAuth 回调），通过 xAI 官方 Responses API `x_search` 工具搜索公开帖子与热点趋势。
3. **关键词 + 热度过滤规则**：支持按关键词（任意/全部匹配）、排除词、账号白名单/黑名单及热度阈值（点赞/转发/回复/浏览及热度档位）进行筛选，并将规则持久化到账号专属状态目录。
4. **定期增量拉取与总结推送**：通过持久化已读帖子 ID 集合与检查时间游标，配合平台原生 `UpdateRoutine` 定时任务实现固定周期增量拉取、去重与总结推送。
