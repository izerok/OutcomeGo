# 任务清单 - X 公开搜索插件（人话版）

状态：Done

## 状态说明

- `TODO`：还没开始
- `IN_PROGRESS`：正在做
- `BLOCKED`：被外部问题卡住
- `IN_REVIEW`：已经有结果，等复核
- `DONE`：已经完成，并且已经回写状态
- `CANCELLED`：取消，不做了，但要写原因

---

## 阶段 1：搭好 Spec 与插件包骨架

- [x] 1.1 起草 Spec 005.11 需求、设计与任务文档
  - 状态：DONE
  - 这一步到底做什么：按模板在 `specs/005.11-X公开搜索插件/` 下写清需求、架构、MCP 工具契约、过滤与去重规则以及验收方式。
  - 做完你能看到什么：完整的 `README.md`、`requirements.md`、`design.md`、`tasks.md` 和 `docs/README.md`。
  - 先依赖什么：无
  - 开始前先看：
    - `specs/000-Spec规范/Spec模板/`
    - `packages/plugins/amap/plugin.json`、`packages/plugins/home-assistant/plugin.json`
  - 主要改哪里：
    - `specs/005.11-X公开搜索插件/README.md`
    - `specs/005.11-X公开搜索插件/requirements.md`
    - `specs/005.11-X公开搜索插件/design.md`
    - `specs/005.11-X公开搜索插件/tasks.md`
    - `specs/005.11-X公开搜索插件/docs/README.md`
  - 这一步先不做什么：不写业务代码。
  - 怎么算完成：
    1. 需求、设计章节、任务与验证映射一一对应
    2. 全中文编写且覆盖用户两项核心场景（周期增量推送 + 关键词与热度过滤）
  - 怎么验证：
    - 人工核对模板要求与项目规则
  - 对应需求：`requirements.md` 全部需求
  - 对应设计：`design.md` 全文

- [x] 1.2 创建 `packages/plugins/x-search/` 插件清单、图标与中文翻译
  - 状态：DONE
  - 这一步到底做什么：建好插件目录、`plugin.json`（含 `persistentState: true` 与 4 个可选配置项）、192×192 PNG 图标与 `SOURCES.md`、`upstream.json`、`README.md` 以及中文本地化并在 `packages/plugins/src/translations.ts` 注册。
  - 做完你能看到什么：插件元数据、图标、中文译文全部就位，可被目录校验识别。
  - 先依赖什么：1.1
  - 开始前先看：
    - `requirements.md` 需求 1、非功能需求 3
    - `design.md` §3.1、§3.2.3
    - `packages/plugins/test/catalog.test.ts`、`packages/plugins/test/upstream.test.ts`
  - 主要改哪里：
    - `packages/plugins/x-search/plugin.json`
    - `packages/plugins/x-search/upstream.json`
    - `packages/plugins/x-search/README.md`
    - `packages/plugins/x-search/assets/icon.svg`
    - `packages/plugins/x-search/assets/icon.png`
    - `packages/plugins/x-search/assets/SOURCES.md`
    - `packages/plugins/x-search/locales/zh-CN.json`
    - `packages/plugins/src/translations.ts`
  - 这一步先不做什么：不写连接器业务逻辑。
  - 怎么算完成：
    1. `assets/icon.png` 为有效 192×192 PNG 且有 `assets/SOURCES.md`
    2. `upstream.json` 声明 `"origin": "openteam"`
    3. `plugin.json` 声明 `persistentState: true` 与全可选配置项
  - 怎么验证：
    - 后续由 `bun run generate` 与 `catalog.test.ts`、`upstream.test.ts` 自动验证
  - 对应需求：`requirements.md` 需求 1、非功能需求 3
  - 对应设计：`design.md` §3.1、§3.2.3

---

## 阶段 2：实现 MCP 连接器核心能力与 Skill

- [x] 2.1 实现配置解析、免费 `oEmbed` 读取与 xAI `x_search` 客户端
  - 状态：DONE
  - 这一步到底做什么：编写 `types.ts`、`config.ts`、`oembed.ts`、`xai-client.ts`，打通官方免费 oEmbed 单帖解析以及 xAI Responses API 的 `x_search` 结构化查询和引用校验。
  - 做完你能看到什么：能安全解析帖子链接并拉取 oEmbed，也能向 xAI 发起带日期/账号/图视频参数的 `x_search` 请求并解析结构化帖子、热点与 citations。
  - 先依赖什么：1.2
  - 开始前先看：
    - `requirements.md` 需求 1、需求 2、非功能需求 1、2
    - `design.md` §2.2、§2.3.1、§2.3.2、§3.2.1、§5
  - 主要改哪里：
    - `packages/plugins/x-search/connector/types.ts`
    - `packages/plugins/x-search/connector/config.ts`
    - `packages/plugins/x-search/connector/oembed.ts`
    - `packages/plugins/x-search/connector/xai-client.ts`
  - 这一步先不做什么：不写持久化状态文件与 MCP 入口分发。
  - 怎么算完成：
    1. 支持无 Key 的 `oembed_only` 模式与完整 `full` 模式
    2. 严禁泄露 `XAI_API_KEY`，校验自定义 Base URL 安全边界
    3. 正确解析 `citations` / `url_citation` 并做结构化帖子对齐
  - 怎么验证：
    - TypeScript 编译无错误 + 阶段 3 单元测试覆盖
  - 对应需求：`requirements.md` 需求 1、需求 2、非功能需求 1、2
  - 对应设计：`design.md` §2.2、§2.3.1、§2.3.2、§3.2.1、§5

- [x] 2.2 实现关键词/热度过滤、持久化监控规则存储与 8 个 MCP 工具入口
  - 状态：DONE
  - 这一步到底做什么：编写 `filtering.ts`、`state-store.ts`、`server.ts`，实现关键词/排除词/账号/热度阈值确定性过滤、原子化 `state.json` 持久化、有界 `seenPostIds` 去重，以及全部 8 个 MCP 工具注册和 JSON Schema 校验。
  - 做完你能看到什么：一个可直接被 `bun` 运行且被 `generate.ts` 打包成独立 `server.mjs` 的完整 MCP 连接器。
  - 先依赖什么：2.1
  - 开始前先看：
    - `requirements.md` 需求 2、需求 3
    - `design.md` §2.3.3、§3.2.2、§3.3、§4、§6
  - 主要改哪里：
    - `packages/plugins/x-search/connector/filtering.ts`
    - `packages/plugins/x-search/connector/state-store.ts`
    - `packages/plugins/x-search/connector/server.ts`
  - 这一步先不做什么：不修改服务端或前端无关代码。
  - 怎么算完成：
    1. 8 个 MCP 工具全部注册并通过 JSON Schema 参数校验
    2. `check_watch_rules` 支持 `dryRun`、重叠日期窗、已读去重、失败不推进游标与单条错误隔离
    3. `state.json` 原子写入且每条规则 `seenPostIds` 上限 500
  - 怎么验证：
    - `bun run generate` 成功打包 `connector/server.mjs` + 阶段 3 测试覆盖
  - 对应需求：`requirements.md` 需求 2、需求 3
  - 对应设计：`design.md` §2.3.3、§3.2.2、§3.3、§4、§6

- [x] 2.3 编写 `x-search` Skill 操作手册
  - 状态：DONE
  - 这一步到底做什么：编写 `packages/plugins/x-search/skills/x-search/SKILL.md`，教会 Bot 优先免费读单帖、正确使用关键词/热度参数、诚实说明热度指标可信度，以及如何组合 `upsert_watch_rule` + `UpdateRoutine` 为用户搭建定时总结推送。
  - 做完你能看到什么：Bot 安装插件后具备开箱即用的 X 检索与定时推送编排指南。
  - 先依赖什么：2.2
  - 开始前先看：
    - `requirements.md` 需求 3（验收 3.5）、非功能需求 1
    - `design.md` §2.3.3、§3.1
  - 主要改哪里：
    - `packages/plugins/x-search/skills/x-search/SKILL.md`
  - 这一步先不做什么：不引入冗余参考文件。
  - 怎么算完成：
    1. frontmatter 符合插件 Skill 规范
    2. 明确覆盖单帖免费读取、过滤搜索、热点聚合、定时 Routine 搭建步骤与防提示词注入提示
  - 怎么验证：
    - `bun run generate` 导入校验通过
  - 对应需求：`requirements.md` 需求 3、非功能需求 1
  - 对应设计：`design.md` §2.3.3、§3.1

---

## 阶段 3：测试验证与交付收口

- [x] 3.1 编写完整单元测试与 MCP 端到端集成测试
  - 状态：DONE
  - 这一步到底做什么：在 `packages/plugins/x-search/connector/test/` 和 `packages/plugins/test/` 编写覆盖 oEmbed、过滤与热度阈值、状态原子持久化、xAI 响应解析与错误脱敏、以及 8 个 MCP 工具端到端（含增量去重幂等、无 Key 降级）的自动化测试。
  - 做完你能看到什么：所有核心逻辑与边界条件均有可重复运行的测试守护。
  - 先依赖什么：2.3
  - 开始前先看：
    - `design.md` §6、§7
  - 主要改哪里：
    - `packages/plugins/x-search/connector/test/oembed.test.ts`
    - `packages/plugins/x-search/connector/test/filtering.test.ts`
    - `packages/plugins/x-search/connector/test/server.test.ts`
    - `packages/plugins/test/x-search.test.ts`
  - 这一步先不做什么：测试不发起真实外网请求（全部使用注入 mock fetcher 与临时状态目录）。
  - 怎么算完成：
    1. 覆盖 `design.md` §6 全部正确性属性与 §7 全部验证映射
    2. 所有测试全部通过
  - 怎么验证：
    - 在 `packages/plugins` 运行 `bun run generate`、`bun run typecheck`、`bun test`
  - 对应需求：`requirements.md` 全部需求
  - 对应设计：`design.md` §6、§7

- [x] 3.2 最终检查点与 Spec 状态回写
  - 状态：DONE
  - 这一步到底做什么：确认构建、类型检查、全部插件测试通过，回写 `tasks.md` 状态为 `DONE`，并将需求与设计文档状态更新为 `Implemented`。
  - 做完你能看到什么：Spec 与代码、测试结果完全一致，可直接投入使用。
  - 先依赖什么：3.1
  - 开始前先看：
    - `requirements.md`、`design.md`、`tasks.md`
  - 主要改哪里：
    - `specs/005.11-X公开搜索插件/README.md`
    - `specs/005.11-X公开搜索插件/requirements.md`
    - `specs/005.11-X公开搜索插件/design.md`
    - `specs/005.11-X公开搜索插件/tasks.md`
  - 这一步先不做什么：不再追加新需求。
  - 怎么算完成：
    1. `packages/plugins` 下 `bun run build`、`bun run typecheck`、`bun test` 全部绿色通过
    2. 全部任务勾选并标记 `DONE`
  - 怎么验证：
    - 执行上述验证命令并记录真实输出
  - 对应需求：`requirements.md` 全部需求
  - 对应设计：`design.md` 全文
