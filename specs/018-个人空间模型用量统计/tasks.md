# 任务清单 - 个人空间模型用量统计（018）

状态：Implemented & Verified（2026-12-16 全部 3 个阶段已完成并验证）

[总览](README.md) · [需求](requirements.md) · [设计](design.md) · [验收场景](docs/README.md)

## 使用说明

本清单按依赖顺序将 `018-个人空间模型用量统计` 拆分为 3 个阶段。每完成一项任务并验证通过后，立即将状态更新为 `DONE` 并勾选 `[x]`。

状态约定：`TODO` 未开始 · `IN_PROGRESS` 进行中 · `BLOCKED` 阻塞（须注明原因） · `IN_REVIEW` 待复核 · `DONE` 已完成且已验证 · `CANCELLED` 取消（须注明原因）。

---

## 阶段 1：契约、数据库扩展与全链路采集

<a id="t1-1"></a>
- [x] 1.1 扩展共享契约、事件结构与任务类型分类函数
  - 状态：DONE
  - 这一步到底做什么：在 `packages/contracts` 中定义个人详细用量的共享类型（`PersonalUsagePeriod`、`UsageTaskType`、`PersonalTokenUsageDetailsView`）、统一任务分类纯函数 `classifyUsageTaskType`（含云电脑工具名判定），并在 `usage.reported` 事件协议中追加可选字段 `providerId`、`modelId`、`usedCloudComputerTool`。
  - 做完你能看到什么：前后端和执行端有一份唯一权威的契约类型和分类逻辑，且完全兼容未升级的旧事件结构。
  - 先依赖什么：无
  - 开始前先看：
    - `requirements.md` [需求 1](requirements.md#r1)、[需求 2](requirements.md#r2)
    - `design.md` [§2.3.1](design.md#s2-3)、[§3.2.2](design.md#s3-2)、[§3.2.3](design.md#s3-2)
  - 主要改哪里：
    - `packages/contracts/src/model-governance.ts`
    - `packages/contracts/src/index.ts`
    - `packages/contracts/src/service-protocol.ts`
    - `packages/contracts/test/model-governance.test.ts`
  - 这一步先不做什么：不修改数据库表结构，不改动企业态 `PersonalEnterpriseTokenUsageView` 白名单。
  - 怎么算完成：
    1. `classifyUsageTaskType` 覆盖例程、云电脑、对话、其他后台全部优先级分支；
    2. `service-protocol.ts` 解析 `usage.reported` 时兼容新旧字段；
    3. `PersonalEnterpriseTokenUsageView` 既有单元测试全部通过无回归。
  - 怎么验证：
    - 运行 `bun test packages/contracts/test/model-governance.test.ts`
  - 对应需求：`requirements.md` [需求 1](requirements.md#r1)、[需求 2](requirements.md#r2)
  - 对应设计：`design.md` [§2.3](design.md#s2-3)、[§3.2](design.md#s3-2)

<a id="t1-2"></a>
- [x] 1.2 扩展 `ModelUsageRecord` 数据库表结构与索引
  - 状态：DONE
  - 这一步到底做什么：在 `packages/db/prisma/schema.prisma` 的 `ModelUsageRecord` 模型新增可空字段 `providerId`、`modelId`、`taskType` 以及个人空间时间范围/任务类型查询索引，并生成对应 Prisma Migration 与重新生成 Prisma Client。
  - 做完你能看到什么：数据库支持保存每次调用的实际服务商、模型与任务类型，并具备支撑周期查询的索引，旧数据无缝兼容。
  - 先依赖什么：1.1
  - 开始前先看：
    - `requirements.md` [需求 1](requirements.md#r1)
    - `design.md` [§3.2.1](design.md#s3-2)、[§4.1](design.md#s4-1)
  - 主要改哪里：
    - `packages/db/prisma/schema.prisma`
    - `packages/db/prisma/migrations/`（新增迁移文件）
  - 这一步先不做什么：不对历史表做耗时的数据回填脚本（采用查询时回退推导）。
  - 怎么算完成：
    1. 迁移 SQL 仅包含向后兼容的 `ADD COLUMN`（可空）与 `CREATE INDEX`；
    2. Prisma Client 成功生成，无类型报错。
  - 怎么验证：
    - 运行 `bash scripts/test-db.sh apps/server/test/enterprise-space-and-model.integration.test.ts` 确认建表与企业既有回归全过
  - 对应需求：`requirements.md` [需求 1](requirements.md#r1)
  - 对应设计：`design.md` [§3.2.1](design.md#s3-2)、[§4.1](design.md#s4-1)

<a id="t1-3"></a>
- [x] 1.3 补齐 `computer`、`worker` 与个人后台推理的全链路采集落库
  - 状态：DONE
  - 这一步到底做什么：
    1. 在 `apps/computer` 的 `inference-metrics.ts` 与 `acp-adapter.ts` 中，在 `usage.reported` 事件里带上实际命中的 `providerId`、`modelId` 与 `usedCloudComputerTool`；
    2. 在 `apps/computer` 的 `/inference` 接口返回 `providerId`、`modelId` 与 `usage`，并在 `apps/server/src/services/outcome-inference.ts` 个人模式分支调用 `usageMeter.recordUsage()` 写入 `taskType = "other"`；
    3. 在 `apps/worker/src/projection.ts` 中落库 `providerId`、`modelId`（空时回退 `Run`）、修正 `routine` 的 `capability`，并用 `classifyUsageTaskType` 写入 `taskType`；同步更新 `UsageMeterService.recordUsage` 支持写入新字段。
  - 做完你能看到什么：个人空间下无论是私聊/群聊、定时例程、云电脑操作还是后台辅助推理，都会自动落库模型名与准确任务分类，且零正文泄露。
  - 先依赖什么：1.1、1.2
  - 开始前先看：
    - `requirements.md` [需求 1](requirements.md#r1)
    - `design.md` [§2.3](design.md#s2-3)、[§3.2](design.md#s3-2)
  - 主要改哪里：
    - `apps/computer/src/runtime/inference-metrics.ts`
    - `apps/computer/src/runtime/acp-adapter.ts`
    - `apps/computer/src/main.ts`（`/inference` 响应补充模型与用量）
    - `apps/worker/src/projection.ts`
    - `apps/server/src/services/outcome-inference.ts`
    - `apps/server/src/services/model-governance/usage-meter-service.ts`
  - 这一步先不做什么：不修改向 Hub 003 上报的 `UsageReportEvent` 白名单字段，不在企业上报中附带模型或任务类型。
  - 怎么算完成：
    1. 对话、例程、云电脑工具调用、后台辅助推理 4 类场景均落库正确字段；
    2. 重复 `invocationId` 依然幂等不翻倍；
    3. 绝不落库任何提示词、输出文本或工具参数。
  - 怎么验证：
    - 运行 `bun test apps/computer/test/enterprise-model-gateway.test.ts apps/computer/test/acp-runtime-adapter.test.ts apps/worker/test/enterprise-inference-selection.test.ts`
  - 对应需求：`requirements.md` [需求 1](requirements.md#r1)
  - 对应设计：`design.md` [§2.3](design.md#s2-3)、[§3.2](design.md#s3-2)

### 阶段检查

<a id="t1-4"></a>
- [x] 1.4 阶段 1 检查点（采集与存储基线验证）
  - 状态：DONE
  - 这一步到底做什么：确认契约、迁移、采集与落库链路已站稳，且未对 `017.2` 企业逻辑造成任何回归。
  - 做完你能看到什么：所有阶段 1 单元测试与数据库迁移测试全绿，可安全进入聚合接口开发。
  - 先依赖什么：1.1、1.2、1.3
  - 开始前先看：
    - `docs/README.md` [场景 S1](docs/README.md#s1)
  - 主要改哪里：本阶段相关文件与测试
  - 这一步先不做什么：不提前写 UI 代码。
  - 怎么算完成：
    1. 场景 S1 覆盖的采集与历史回退逻辑全部有测试断言；
    2. `contracts`、`computer`、`worker` 类型检查无错误。
  - 怎么验证：
    - 运行本阶段全部单测与类型检查
  - 对应需求：`requirements.md` [需求 1](requirements.md#r1)
  - 对应设计：`design.md` [§2.3](design.md#s2-3)、[§3.2](design.md#s3-2)

---

## 阶段 2：服务端按周期聚合与四维拆分接口

<a id="t2-1"></a>
- [x] 2.1 实现个人空间按周期聚合与四维拆分服务
  - 状态：DONE
  - 这一步到底做什么：在 `UsageMeterService` 新增 `getPersonalTokenUsageDetails`，实现按 `period` + `tzOffsetMinutes` 计算时间范围与空桶补齐、关联 `Bot` 名称与模型目录展示名、回填历史空字段、计算 `byPeriod` / `byModel` / `byBot` / `byTaskType` 四个维度的 Token 与占比，并正确输出 `empty` / `ready` / `partial` / `unknown` 四种状态。
  - 做完你能看到什么：服务端核心聚合逻辑完成，任意周期与四个维度的统计守恒且不再因单条 `unknown` 记录而抹掉全部已知统计。
  - 先依赖什么：1.4
  - 开始前先看：
    - `requirements.md` [需求 2](requirements.md#r2)
    - `design.md` [§3.2.3](design.md#s3-2)、[§3.3](design.md#s3-3)、[§4.1](design.md#s4-1)、[§4.2](design.md#s4-2)
  - 主要改哪里：
    - `apps/server/src/services/model-governance/usage-meter-service.ts`
    - `apps/server/src/services/model-governance/index.ts`
  - 这一步先不做什么：不改变既有 `getEnterpriseTokenUsage()` 的企业汇总语义。
  - 怎么算完成：
    1. 5 个周期（`today`、`7d`、`30d`、`current_month`、`all`）及本地时区偏移切分准确；
    2. 四维拆分的已知 Token 与调用次数之和严格等于 `summary`；
    3. `partial`、`empty`、`unknown` 边界状态准确且绝不将未知伪造为 `0`。
  - 怎么验证：
    - 编写并在阶段 2.3 中以 `bash scripts/test-db.sh` 运行集成测试
  - 对应需求：`requirements.md` [需求 2](requirements.md#r2)
  - 对应设计：`design.md` [§3.3](design.md#s3-3)、[§4.1](design.md#s4-1)、[§4.2](design.md#s4-2)、[§6.1](design.md#s6)

<a id="t2-2"></a>
- [x] 2.2 注册个人详细用量 HTTP 接口与 `client-core` 客户端方法
  - 状态：DONE
  - 这一步到底做什么：在 `apps/server/src/routes/workspace-model.ts` 注册 `GET /api/workspace/token-usage/details`（含参数校验与企业空间 `403 enterprise_model_managed_by_hub` 强拦截），并在 `packages/client-core/src/workspace-model-client.ts` 与 `client.ts` 暴露 `getPersonalTokenUsageDetails`。
  - 做完你能看到什么：桌面/Web 与所有 TS 客户端可直接调用类型安全的 `api.getPersonalTokenUsageDetails()`；企业空间请求会被服务端直接拒绝。
  - 先依赖什么：2.1
  - 开始前先看：
    - `requirements.md` [需求 2](requirements.md#r2)
    - `design.md` [§3.3](design.md#s3-3)、[§5](design.md#s5)
  - 主要改哪里：
    - `apps/server/src/routes/workspace-model.ts`
    - `packages/client-core/src/workspace-model-client.ts`
    - `packages/client-core/src/client.ts`
    - `packages/client-core/test/space-access.test.ts`
  - 这一步先不做什么：不修改 `GET /api/workspace/token-usage` 现有行为。
  - 怎么算完成：
    1. 个人空间合法参数返回 `200` 及 `PersonalTokenUsageDetailsView`；
    2. 非法 `period` 或越界 `tzOffsetMinutes` 返回 `400`；
    3. 企业空间调用返回 `403 enterprise_model_managed_by_hub`。
  - 怎么验证：
    - 运行 `bun test packages/client-core/test/space-access.test.ts`
  - 对应需求：`requirements.md` [需求 2](requirements.md#r2)
  - 对应设计：`design.md` [§3.3](design.md#s3-3)、[§5](design.md#s5)

### 阶段检查

<a id="t2-3"></a>
- [x] 2.3 阶段 2 检查点（数据库集成测试与企业隔离回归）
  - 状态：DONE
  - 这一步到底做什么：新增 `apps/server/test/personal-token-usage.integration.test.ts`，在真实一次性 PostgreSQL 容器中端到端验证周期过滤、四维守恒、历史空字段回填、已删除 Bot 归类、部分未知状态及企业态 `403` 隔离，并回归既有企业空间测试。
  - 做完你能看到什么：后端与共享客户端契约完全就绪并经真实数据库验证通过。
  - 先依赖什么：2.1、2.2
  - 开始前先看：
    - `docs/README.md` [场景 S2](docs/README.md#s2)
  - 主要改哪里：
    - `apps/server/test/personal-token-usage.integration.test.ts`
  - 这一步先不做什么：不跳过真实 DB 测试，禁止连接本地调试库。
  - 怎么算完成：
    1. 新增集成测试全部通过；
    2. `enterprise-space-and-model.integration.test.ts` 零回归通过。
  - 怎么验证：
    - 运行 `bash scripts/test-db.sh apps/server/test/personal-token-usage.integration.test.ts`
    - 运行 `bash scripts/test-db.sh apps/server/test/enterprise-space-and-model.integration.test.ts`
  - 对应需求：`requirements.md` [需求 1](requirements.md#r1)、[需求 2](requirements.md#r2)
  - 对应设计：`design.md` [§3.3](design.md#s3-3)、[§4](design.md#s4)、[§6](design.md#s6)

---

## 阶段 3：桌面 / Web、iOS 与 Android 三端 UI 实现与整体验收

<a id="t3-1"></a>
- [x] 3.1 桌面 / Web 端：在“模型”设置页增加用量汇总卡片与四维详细统计
  - 状态：DONE
  - 这一步到底做什么：新建 `personal-token-usage.tsx` 组件（汇总卡片 + 详细统计弹窗，支持 5 个周期切换、按周期趋势柱状图、按模型/Bot/任务类型列表与占比条、空态/部分未知/404 降级/错误重试），将其接入 `PersonalModelSettings` 顶部，并补齐中英文 i18n 文案与单元测试。
  - 做完你能看到什么：在桌面端和 Web 端个人模式的“设置 → 模型”页顶部直接看到用量汇总卡片，点击“查看详情”即可按周期/模型/Bot/任务类型查看完整统计，企业模式不受任何影响。
  - 先依赖什么：2.3
  - 开始前先看：
    - `requirements.md` [需求 3](requirements.md#r3)
    - `design.md` [§3.1](design.md#s3-1)、[§3.4](design.md#s3-4)
  - 主要改哪里：
    - `apps/desktop/src/renderer/components/outcomego/settings/personal-token-usage.tsx`（新增）
    - `apps/desktop/src/renderer/components/outcomego/settings/model.tsx`
    - `apps/desktop/src/renderer/lib/i18n/`（补齐中英文文案）
    - `apps/desktop/test/enterprise-model-governance.test.ts` 及新增个人用量组件单测
  - 这一步先不做什么：不引入第三方重型图表库，不改动企业模式 `EnterpriseTokenUsageSettings`。
  - 怎么算完成：
    1. 个人模式下汇总卡片异步加载，不阻塞模型配置；
    2. 四个维度与五个周期切换流畅、中英文完整；
    3. 企业模式测试 100% 通过。
  - 怎么验证：
    - 运行桌面端单测及前端构建验证（`bun test apps/desktop/test/...`、`bun run --filter @outcomego/desktop build`）
  - 对应需求：`requirements.md` [需求 3](requirements.md#r3)
  - 对应设计：`design.md` [§3.1](design.md#s3-1)、[§3.4](design.md#s3-4)

<a id="t3-2"></a>
- [x] 3.2 iOS 端：补齐 Core 契约/API，并在 `ModelSettingsView` 增加汇总卡片与详情页
  - 状态：DONE
  - 这一步到底做什么：在 `apps/ios/Sources/Core/SpaceAccess.swift` 与 `API.swift` 新增 `PersonalTokenUsageDetailsView` 结构体解析与 `/api/workspace/token-usage/details` 请求方法；在 `AppStore.swift` 封装加载接口；新建 `apps/ios/Sources/App/PersonalTokenUsageViews.swift` 实现汇总卡片 Section 与四维详细统计页，并接入 `ModelSetupViews.swift` 的 `ModelSettingsForm` 顶部与中英文文案。
  - 做完你能看到什么：iOS 个人空间进入 `Settings → Model` 即可在顶部看到原生风格的用量汇总卡片，点进详情页可分段查看按周期/模型/Bot/任务类型的明细；企业模式保持原只读视图不变。
  - 先依赖什么：2.3
  - 开始前先看：
    - `requirements.md` [需求 4](requirements.md#r4)
    - `design.md` [§3.1](design.md#s3-1)、[§3.4](design.md#s3-4)
  - 主要改哪里：
    - `apps/ios/Sources/Core/SpaceAccess.swift`
    - `apps/ios/Sources/Core/API.swift`
    - `apps/ios/Sources/App/AppStore.swift`
    - `apps/ios/Sources/App/PersonalTokenUsageViews.swift`（新增）
    - `apps/ios/Sources/App/ModelSetupViews.swift`
    - `apps/ios/Tests/CoreTests/SpaceAccessTests.swift`
  - 这一步先不做什么：不修改企业态 `EnterpriseTokenUsageView` 与 `SettingsView.swift` 的企业门禁。
  - 怎么算完成：
    1. Core 反序列化与空/部分未知/404 处理单测通过；
    2. SwiftUI 汇总卡片与四维详情页编译通过且企业态隔离完好。
  - 怎么验证：
    - 运行 iOS `CoreTests` 与编译检查
  - 对应需求：`requirements.md` [需求 4](requirements.md#r4)
  - 对应设计：`design.md` [§3.1](design.md#s3-1)、[§3.4](design.md#s3-4)

<a id="t3-3"></a>
- [x] 3.3 Android 端：补齐 KMP 共享模型、Gateway 与 AI 模型页汇总卡片/详情页
  - 状态：DONE
  - 这一步到底做什么：在 `mobile/shared/src/commonMain/kotlin/com/outcomego/mobile/core/SpaceAccess.kt` 定义 `PersonalTokenUsageDetailsView` 模型与解析逻辑并补充单测；在 `FeatureContracts.kt`、`LiveFeatureGateway.kt`、`AppViewModel.kt` 接入拉取与周期切换状态；在 `SettingsScreens.kt` 与 `OutcomeGoApp.kt` 中为个人 AI 模型设置页顶部增加汇总卡片，并新增 `PersonalTokenUsageDetailScreen` 支持四维切换与中英文文案。
  - 做完你能看到什么：Android 个人空间进入“设置 → AI 模型”即可在顶部看到用量汇总卡片，点击进入详细统计页查看按周期/模型/Bot/任务类型拆分；企业模式零回归。
  - 先依赖什么：2.3
  - 开始前先看：
    - `requirements.md` [需求 4](requirements.md#r4)
    - `design.md` [§3.1](design.md#s3-1)、[§3.4](design.md#s3-4)
  - 主要改哪里：
    - `mobile/shared/src/commonMain/kotlin/com/outcomego/mobile/core/SpaceAccess.kt`
    - `mobile/shared/src/commonTest/kotlin/com/outcomego/mobile/core/SpaceAccessTests.kt`
    - `apps/android/app/src/main/kotlin/com/outcomego/features/FeatureContracts.kt`
    - `apps/android/app/src/main/kotlin/com/outcomego/features/LiveFeatureGateway.kt`
    - `apps/android/app/src/main/java/com/outcomego/android/AppViewModel.kt`
    - `apps/android/app/src/main/kotlin/com/outcomego/features/SettingsScreens.kt`
    - `apps/android/app/src/main/java/com/outcomego/android/ui/OutcomeGoApp.kt`
    - `apps/android/app/src/test/kotlin/com/outcomego/features/EnterpriseModelGovernanceTest.kt`（及新增个人用量单测）
  - 这一步先不做什么：不直接运行 `./gradlew` 实验 JDK，严格使用 `bash scripts/android/package-debug.sh` 验证打包。
  - 怎么算完成：
    1. KMP 解析单测与 Android 单元测试全部通过；
    2. `bash scripts/android/package-debug.sh` 构建成功产出 Debug APK 并报告绝对路径与 SHA-256；
    3. 企业态测试零回归。
  - 怎么验证：
    - 运行 KMP/Android 单测与 `bash scripts/android/package-debug.sh`
  - 对应需求：`requirements.md` [需求 4](requirements.md#r4)
  - 对应设计：`design.md` [§3.1](design.md#s3-1)、[§3.4](design.md#s3-4)

### 最终检查

<a id="t3-4"></a>
- [x] 3.4 最终检查点（全链路回归与验收闭环）
  - 状态：DONE
  - 这一步到底做什么：逐项对照 `docs/README.md` 场景 S1–S4 完成全链路测试回归（含 DB 集成、桌面/Web 构建、iOS 测试、Android Debug 打包），更新本 Spec 所有文档状态并记录是否需要同步远端调试机 `openteam-debug`。
  - 做完你能看到什么：需求、设计、代码、测试与多端产物全部对齐闭环。
  - 先依赖什么：3.1、3.2、3.3
  - 开始前先看：
    - `requirements.md`
    - `design.md`
    - `tasks.md`
    - `docs/README.md`
  - 主要改哪里：当前 Spec 文档状态与最终核验记录
  - 这一步先不做什么：不再追加新需求；未经用户确认不重启远端调试机容器，不自动提交 Git。
  - 怎么算完成：
    1. S1–S4 所有验收项均有真实工具输出证据；
    2. 企业空间 `017.2` 红线测试 100% 通过；
    3. 全部任务状态与文档已回写为 `DONE`。
  - 怎么验证：
    - 按 `design.md` [§7.4](design.md#s7) 逐项执行验证命令并核对结果
  - 对应需求：`requirements.md` 全部需求
  - 对应设计：`design.md` 全文
