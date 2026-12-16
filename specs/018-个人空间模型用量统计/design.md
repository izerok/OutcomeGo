# 设计文档 - 个人空间模型用量统计（018）

状态：Implemented & Verified

[总览](README.md) · [需求](requirements.md) · [任务清单](tasks.md) · [验收场景](docs/README.md)

<a id="s1"></a>
## 1. 概述

### 1.1 目标

- 复用既有 `ModelUsageRecord` 计量表与 `usage.reported` 事件管线，以最小增量扩展支持个人空间按 **周期 / 模型 / Bot / 任务类型（对话、例程、云电脑、其他后台）** 四个维度的精确统计。
- 补齐个人模式下主推理、ACP、例程、云电脑及后台辅助推理（`outcome-inference.ts`）的模型与任务分类采集。
- 在桌面 / Web、iOS、Android 三端的个人“模型”设置页统一提供**用量汇总卡片**与**四维详细统计视图**。
- 与 `017.2` 企业空间管控保持严格隔离：企业空间继续仅开放只读总计白名单，详细统计接口在企业态强制拒绝。

### 1.2 覆盖需求

- `requirements.md` [需求 1](requirements.md#r1)：全链路采集模型维度与任务类型
- `requirements.md` [需求 2](requirements.md#r2)：按周期聚合与四维拆分统计接口
- `requirements.md` [需求 3](requirements.md#r3)：桌面 / Web 端“模型”页用量汇总卡片与详细统计
- `requirements.md` [需求 4](requirements.md#r4)：iOS 与 Android 端同步实现汇总卡片与详细统计

### 1.3 技术约束

- **后端与执行端**：TypeScript / Bun（`apps/computer`、`apps/worker`、`apps/server`、`packages/contracts`、`packages/db`、`packages/client-core`）。
- **数据库**：PostgreSQL + Prisma（复用 `outcomego_model_usage_record` 表并新增向后兼容的可空字段与索引；数据库测试统一使用 `bash scripts/test-db.sh`）。
- **前端**：
  - 桌面 / 托管与非托管 Web：React + TypeScript + Tailwind（`apps/desktop`）；
  - iOS：SwiftUI（`apps/ios`）；
  - Android：Kotlin + Jetpack Compose + KMP 共享核心（`mobile/shared`、`apps/android`，调试包统一使用 `bash scripts/android/package-debug.sh`）。
- **远端调试机注意**：`apps/computer` 与 `packages/contracts` 的改动需同步并重建远端调试机 `openteam-debug` 的 `computer`（及 `computer-memory-init`）后才会在实机对话中采集新字段。
- **双仓隔离**：本 Spec 全部改动均位于 OutcomeGo 主仓，不依赖也不触碰 OutcomeGo Hub 私有仓库。

---

<a id="s2"></a>
## 2. 架构

<a id="s2-1"></a>
### 2.1 系统结构

```mermaid
flowchart LR
    subgraph Collect["采集层（个人与企业复用，企业上报走白名单裁剪）"]
        Pi["apps/computer · Pi / ACP Runtime\ninference-metrics.ts / acp-adapter.ts"]
        BgInfer["apps/computer · /inference\napps/server · outcome-inference.ts"]
        Worker["apps/worker · projection.ts\n按 Run + 事件归一化 taskType"]
    end

    subgraph Storage["存储层（PostgreSQL）"]
        DB[("outcomego_model_usage_record\n+ providerId / modelId / taskType")]
        Meta[("Bot / Run 表\n用于名称关联与历史回填")]
    end

    subgraph Api["服务端聚合层（apps/server）"]
        EntApi["GET /api/workspace/token-usage\n企业白名单 + CLI（保持不变）"]
        PersonalApi["GET /api/workspace/token-usage/details\n个人空间专用（企业态 403）"]
        Meter["UsageMeterService\n周期过滤 + 四维聚合 + 部分未知容错"]
    end

    subgraph Clients["客户端个人“模型”设置页"]
        Desktop["Desktop / Web\nmodel.tsx + personal-token-usage.tsx"]
        iOS["iOS\nModelSetupViews.swift + PersonalTokenUsageViews.swift"]
        Android["Android + KMP\nSpaceAccess.kt + SettingsScreens.kt"]
    end

    Pi -->|"usage.reported"| Worker
    Worker --> DB
    BgInfer -->|"recordUsage"| DB
    DB --> Meter
    Meta --> Meter
    Meter --> EntApi
    Meter --> PersonalApi
    PersonalApi --> Desktop
    PersonalApi --> iOS
    PersonalApi --> Android
```

<a id="s2-2"></a>
### 2.2 模块职责

| 模块 | 职责 | 输入 | 输出 |
| --- | --- | --- | --- |
| `packages/contracts/src/model-governance.ts` & `index.ts` | 定义 `UsageTaskType`、`PersonalUsagePeriod`、`PersonalTokenUsageDetailsView` 契约、共享分类函数 `classifyUsageTaskType` 及 `usage.reported` 可选扩展字段 | 事件/接口 JSON | 强类型契约与归一化函数 |
| `packages/db/prisma/schema.prisma` | 在 `ModelUsageRecord` 新增 `providerId`、`modelId`、`taskType` 可空字段及查询索引 | Prisma Migration | 数据库表结构与 Prisma Client |
| `apps/computer/src/runtime/inference-metrics.ts` & `acp-adapter.ts` | 在 `usage.reported` 中补充实际命中的 `providerId`、`modelId` 与 `usedCloudComputerTool` 标记（绝不记录正文/参数） | Pi / ACP 消息元数据 | `usage.reported` 事件 |
| `apps/computer/src/main.ts`（`/inference`）& `apps/server/src/services/outcome-inference.ts` | 个人模式后台辅助推理返回实际模型与 Token，服务端落库 `ModelUsageRecord`（`taskType = "other"`） | 后台推理请求 | `ComputerInferenceResponse` + 本地计量记录 |
| `apps/worker/src/projection.ts` | 消费 `usage.reported`，结合 `Run` 与事件字段计算 `providerId`、`modelId`、`capability`、`taskType` 并幂等落库 | `usage.reported`、`Run`、`Bot` | `ModelUsageRecord` 持久化行 |
| `apps/server/src/services/model-governance/usage-meter-service.ts` | 实现 `getPersonalTokenUsageDetails`，按周期与时区过滤、关联 Bot/模型展示名并计算四维拆分 | `period`、`tzOffsetMinutes` | `PersonalTokenUsageDetailsView` |
| `apps/server/src/routes/workspace-model.ts` | 注册 `GET /api/workspace/token-usage/details`，在企业空间直接返回 `403` | HTTP 请求 | JSON 响应 |
| `packages/client-core/src/workspace-model-client.ts` | 暴露 `getPersonalTokenUsageDetails` 客户端方法 | 查询选项 | `PersonalTokenUsageDetailsView` |
| `apps/desktop/src/renderer/components/outcomego/settings/` | 在 `PersonalModelSettings` 顶部渲染汇总卡片并提供四维详细统计抽屉/弹窗 | `api.getPersonalTokenUsageDetails` | 桌面/Web 交互界面 |
| `apps/ios/Sources/` | 在 `Core/SpaceAccess.swift`、`Core/API.swift` 建模与请求，在 `ModelSetupViews.swift` 增加汇总卡片并跳转 `PersonalTokenUsageDetailView` | HTTP JSON | iOS 原生界面 |
| `mobile/shared` & `apps/android` | 在 KMP `SpaceAccess.kt` 定义数据模型与解析，在 `LiveFeatureGateway.kt` 请求，在 `SettingsScreens.kt` & `OutcomeGoApp.kt` 渲染卡片与详情页 | HTTP JSON | Android Compose 界面 |

<a id="s2-3"></a>
### 2.3 关键流程

#### 2.3.1 任务类型分类规则（`classifyUsageTaskType`）

为保证总计与四维拆分严格一致，每条计量记录通过单一纯函数 `classifyUsageTaskType(input)` 归入且仅归入以下 4 类之一（按优先级从高到低匹配）：

1. **`routine`（例程）**：
   - `runOrigin === "routine" || runOrigin === "event"`，或 `capability === "routine"`。
   - 说明：即使用户的定时例程内部操作了云电脑或浏览器，其业务归属仍记为“例程”，避免例程消耗被拆分丢失。
2. **`cloud_computer`（云电脑）**：
   - 满足任一条件：
     - `usedCloudComputerTool === true`（本次推理回合调用了云电脑桌面/屏幕/浏览器操作工具，工具名前缀命中 `screen_` / `desktop_` / `browser_` / `computer_` 或精确命中内置桌面/浏览器工具名）；
     - `desktopRequired === true`（本次 `Run` 显式要求云电脑图形桌面）；
     - `hasDedicatedComputerTarget === true`（`Run.targetComputerId` 非空且该调用属于定向云电脑任务，而非默认无头纯文本对话）。
3. **`chat`（对话）**：
   - `runOrigin` 属于常规交互对话来源：`user`、`group`、`agent`、`connector`、`broadcast`、`handoff_resume`、`background_revival`；
   - 或无 `runOrigin` 但 `capability` 为 `chat`、`image_generation`、`realtime_voice`、`transcription`。
4. **`other`（其他 / 后台）**：
   - 其余所有场景：目标规划与执行（`runOrigin === "outcome" || runOrigin === "outcome_thread"`、`capability === "planning"`）、初始化引导（`runOrigin === "bootstrap"`）、后台辅助推理（`capability === "utility"`、`summary`、`compaction`、`narration`）及其他系统后台任务。

#### 2.3.2 历史记录兼容推导

对于本次迁移前已写入数据库的旧 `ModelUsageRecord`（`providerId`、`modelId`、`taskType` 均为 `null`）：

- **模型回填**：查询时通过 `LEFT JOIN Run` 读取 `run.inferenceProvider` 与 `run.inferenceModel` 作为回退；若仍为空，则归入 `providerId: null, modelId: null, displayName: "未知模型"`。
- **任务类型回填**：若 `record.taskType` 为空，按 `classifyUsageTaskType({ runOrigin: run?.origin, desktopRequired: run?.desktopRequired, capability: record.capability })` 即时推导，无需破坏性大表数据迁移。

#### 2.3.3 后台辅助推理采集（个人模式）

1. `apps/computer` 的 `POST /internal/inference`（`COMPUTER_API_PATHS.inference`）在完成单次模型补全时，除 `text` 外一并返回可选字段 `providerId`、`modelId` 与 `usage`（`status`、`inputTokens`、`cachedInputTokens`、`outputTokens`、`reasoningTokens`）。
2. `apps/server/src/services/outcome-inference.ts` 在个人模式调用成功后，解析实际使用的 `providerId`/`modelId`（优先响应返回值，回退本次请求选择的 `utilityRef` 或 `globalRef`），调用 `governance.usageMeter.recordUsage(...)` 写入 `ModelUsageRecord`（`spaceMode: "personal"`、`spaceId: "personal"`、`capability: capabilityForOutcomeKind(input.kind)`、`taskType: "other"`）。
3. 写入失败仅记录结构化警告日志，绝不阻塞主业务推理返回。

---

<a id="s3"></a>
## 3. 组件和接口

<a id="s3-1"></a>
### 3.1 核心组件

覆盖需求：1、2、3、4

- **后端聚合组件**：`UsageMeterService.getPersonalTokenUsageDetails`（[usage-meter-service.ts](file:///Volumes/MacData/Users/jackson/Code/openteam/apps/server/src/services/model-governance/usage-meter-service.ts)）
- **桌面 / Web 组件**：
  - `PersonalTokenUsageCard`（新增 `apps/desktop/src/renderer/components/outcomego/settings/personal-token-usage.tsx`）：嵌入 [model.tsx](file:///Volumes/MacData/Users/jackson/Code/openteam/apps/desktop/src/renderer/components/outcomego/settings/model.tsx) `PersonalModelSettings` 顶部；
  - `PersonalTokenUsageDetailDialog`（同模块导出）：承载按周期 / 模型 / Bot / 任务类型四维切换与明细展示。
- **iOS 组件**：
  - `PersonalTokenUsageCardSection` 与 `PersonalTokenUsageDetailView`（新增 `apps/ios/Sources/App/PersonalTokenUsageViews.swift`）：嵌入 [ModelSetupViews.swift](file:///Volumes/MacData/Users/jackson/Code/openteam/apps/ios/Sources/App/ModelSetupViews.swift) `ModelSettingsForm` 顶部并通过 `NavigationLink` 跳转详情页。
- **Android 组件**：
  - `PersonalTokenUsageCard` 与 `PersonalTokenUsageDetailScreen`（新增/集成于 [SettingsScreens.kt](file:///Volumes/MacData/Users/jackson/Code/openteam/apps/android/app/src/main/kotlin/com/outcomego/features/SettingsScreens.kt) 与 [OutcomeGoApp.kt](file:///Volumes/MacData/Users/jackson/Code/openteam/apps/android/app/src/main/java/com/outcomego/android/ui/OutcomeGoApp.kt)）：嵌入个人 AI 模型设置页顶部并支持导航至详情页。

<a id="s3-2"></a>
### 3.2 数据结构

覆盖需求：1、2

#### 3.2.1 `ModelUsageRecord` 表扩展（`packages/db/prisma/schema.prisma`）

| 新增字段 | Prisma 类型 | 可空 | 说明 | 约束 / 索引 |
| --- | --- | --- | --- | --- |
| `providerId` | `String?` | 是 | 实际命中的服务商 ID（如 `magpie01`、`openai`） | 不写入密钥/地址，仅存标识 |
| `modelId` | `String?` | 是 | 实际命中的模型 ID（如 `deepseek-v4.1-flash-1214`） | 仅个人模式统计使用，绝不下发企业客户端或 Hub 白名单 |
| `taskType` | `String?` | 是 | 归一化任务类型：`chat` \| `routine` \| `cloud_computer` \| `other` | 配合 `occurredAt` 建索引 |

新增索引：
- `@@index([spaceMode, spaceId, occurredAt], map: "outcomego_model_usage_space_occurred_idx")`
- `@@index([spaceMode, spaceId, taskType, occurredAt], map: "outcomego_model_usage_space_task_occurred_idx")`

#### 3.2.2 `usage.reported` 事件扩展（`packages/contracts/src/index.ts`）

在现有 `usage.reported` 联合分支中追加三个向后兼容的可选字段：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `providerId` | `string \| null` | 否 | 实际调用服务商 ID |
| `modelId` | `string \| null` | 否 | 实际调用模型 ID |
| `usedCloudComputerTool` | `boolean` | 否 | 本轮是否调用了桌面/屏幕/浏览器等云电脑工具 |

#### 3.2.3 `PersonalTokenUsageDetailsView` 响应模型（`packages/contracts/src/model-governance.ts`）

```ts
export type PersonalUsagePeriod = "today" | "7d" | "30d" | "current_month" | "all";
export type UsageTaskType = "chat" | "routine" | "cloud_computer" | "other";
export type PersonalUsageSummaryStatus = "ready" | "partial" | "empty" | "unknown";

export interface TokenUsageMetrics {
  totalTokens: number | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  invocationCount: number;
  knownInvocationCount: number;
  unknownInvocationCount: number;
  notApplicableInvocationCount: number;
}

export interface PersonalUsagePeriodBucket extends TokenUsageMetrics {
  bucketKey: string;   // e.g. "2026-12-16 09:00" | "2026-12-16" | "2026-12"
  label: string;       // e.g. "09:00" | "12-16" | "2026-12"
  startAt: string;     // ISO 8601
  endAt: string;       // ISO 8601
}

export interface PersonalUsageModelItem extends TokenUsageMetrics {
  key: string;         // `${providerId ?? "unknown"}::${modelId ?? "unknown"}`
  providerId: string | null;
  providerName: string | null;
  modelId: string | null;
  modelName: string | null;
  sharePercent: number; // 0-100, based on summary known totalTokens
}

export interface PersonalUsageBotItem extends TokenUsageMetrics {
  key: string;         // botId | "__system__"
  botId: string | null;
  botName: string | null;
  deleted: boolean;
  system: boolean;
  sharePercent: number;
}

export interface PersonalUsageTaskTypeItem extends TokenUsageMetrics {
  taskType: UsageTaskType;
  sharePercent: number;
}

export interface PersonalTokenUsageDetailsView {
  spaceMode: "personal";
  period: PersonalUsagePeriod;
  bucketGranularity: "hour" | "day" | "month";
  rangeStartAt: string | null;
  rangeEndAt: string;
  status: PersonalUsageSummaryStatus;
  summary: TokenUsageMetrics;
  byPeriod: PersonalUsagePeriodBucket[];
  byModel: PersonalUsageModelItem[];
  byBot: PersonalUsageBotItem[];
  byTaskType: PersonalUsageTaskTypeItem[];
  updatedAt: string | null;
}
```

<a id="s3-3"></a>
### 3.3 接口契约

覆盖需求：2、3、4

#### 3.3.1 获取个人空间详细模型用量

- **类型**：HTTP `GET`
- **路径**：`/api/workspace/token-usage/details`
- **认证**：沿用既有工作区路由认证中间件（已登录个人会话 Bearer Token / Cookie）。
- **查询参数**：
  - `period`（可选）：`today` | `7d` | `30d` | `current_month` | `all`，默认 `30d`。
  - `tzOffsetMinutes`（可选）：整数，范围 `[-840, 840]`，与 JS `Date.prototype.getTimezoneOffset()` 一致（如东八区为 `-480`），默认 `0`（UTC）。
- **输出**：HTTP `200`，响应头 `cache-control: no-store`，响应体为 `PersonalTokenUsageDetailsView`。
- **校验与排序**：
  - 非法 `period` 返回 HTTP `400`（`invalid_usage_period`）；非法 `tzOffsetMinutes` 截断或回退 `0` 并校验数字合法性。
  - `byPeriod` 按时间升序排列并补齐所选周期内的空时间桶（`today` 补 0–23 时，`7d` 补最近 7 天，`30d` 补最近 30 天，`current_month` 补本月 1 日至今，`all` 按有记录的首月至当月）。
  - `byModel`、`byBot` 按 `totalTokens` 降序（同值按 `invocationCount` 降序）。
  - `byTaskType` 固定输出 4 项，顺序为 `chat`、`routine`、`cloud_computer`、`other`（无调用的分类 `invocationCount = 0`、`totalTokens = 0`、`sharePercent = 0`；当整体 `status === "unknown"` 时 `totalTokens = null`）。
- **企业态阻断**：
  - 若当前服务端处于企业空间（`spaceKind === "enterprise"`），立即返回 HTTP `403`，错误码 `enterprise_model_managed_by_hub`，绝不查询或返回明细。

#### 3.3.2 既有接口兼容性

- `GET /api/workspace/token-usage` 与 `GET /api/internal/workspace/token-usage` 保持原路径、原契约与原企业白名单行为不变。

<a id="s3-4"></a>
### 3.4 三端 UI 交互设计

覆盖需求：3、4

1. **桌面 / Web 端（`apps/desktop`）**：
   - 在 [model.tsx](file:///Volumes/MacData/Users/jackson/Code/openteam/apps/desktop/src/renderer/components/outcomego/settings/model.tsx) `PersonalModelSettings` 顶部（`SettingsIntro` 下方、主服务商 `SettingsGroup` 上方）新增 **用量汇总卡片**：
     - 头部：标题“Token 用量” + 周期切换下拉/分段（今日 / 近 7 天 / 近 30 天 / 本月 / 全部）+ 刷新按钮 + “查看详情”按钮；
     - 主体：4 宫格/紧凑指标行——总 Token、输入 Token（副文展示缓存命中 Token）、输出 Token（副文展示推理 Token）、调用次数；
     - 若 `status === "partial"`，在卡片底部展示柔和琥珀色提示条：“另有 N 次调用上游未返回 Token 数据，未计入合计”。
   - 点击“查看详情”打开 `PersonalTokenUsageDetailDialog`（支持 Esc 关闭与滚动）：
     - 顶部保留同步的周期切换与总览数字；
     - 4 个 Tab：**按周期** | **按模型** | **按 Bot** | **按任务类型**；
     - **按周期**：轻量柱状趋势图（纯 CSS/SVG 实现，无需引入重型图表依赖）+ 下方明细列表；
     - **按模型 / 按 Bot / 按任务类型**：每行展示名称/标签（任务类型配语义图标与中文标签）、总 Token、输入/输出细分、调用次数、百分比进度条。
2. **iOS 端（`apps/ios`）**：
   - 在 `ModelSettingsForm`（[ModelSetupViews.swift](file:///Volumes/MacData/Users/jackson/Code/openteam/apps/ios/Sources/App/ModelSetupViews.swift)）顶部增加 `PersonalTokenUsageCardSection`，采用原生 `Section` + 周期 `Menu`/`Picker` + 汇总指标网格 + `NavigationLink("查看详细统计") { PersonalTokenUsageDetailView(...) }`。
   - `PersonalTokenUsageDetailView` 使用原生分段控制器 `Picker(..., style: .segmented)` 切换四个维度，采用 SwiftUI 原生水平进度条与柱状条渲染占比和趋势。
3. **Android 端（`mobile/shared` + `apps/android`）**：
   - 在 `mobile/shared/src/commonMain/kotlin/com/outcomego/mobile/core/SpaceAccess.kt` 新增 `PersonalTokenUsageDetailsView` 及其解析器（带单测）；
   - 在 `LiveFeatureGateway.kt` 与 `AppViewModel.kt` 增加 `personalTokenUsageDetails` 状态与按周期加载动作；
   - 在个人 AI 模型设置页顶部新增 `PersonalTokenUsageCard`，点击“查看详细统计”进入路由 `personal-token-usage-detail` 渲染 `PersonalTokenUsageDetailScreen`，使用 `SettingsSegmented` 切换四个维度，支持 Material/Spatial 极简风格占比条与趋势条，并完整支持中英文切换。

---

<a id="s4"></a>
## 4. 数据与状态模型

<a id="s4-1"></a>
### 4.1 数据关系

- `ModelUsageRecord.botId` → `Bot.id`（`ON DELETE SET NULL`）：Bot 删除后用量记录保留，聚合时 `botId` 为空但若曾经归属已删 Bot 或无法匹配现有 `Bot` 表记录时，按以下规则展示：
  - `botId != null` 且在 `Bot` 表找到 → 显示 `bot.name`；
  - `botId != null` 但在 `Bot` 表未找到 → 显示“已删除的机器人”；
  - `botId == null` 且 `runId == null` → 归入“系统 / 后台任务”；
  - `botId == null` 且 `runId != null`（原 Bot 被删除导致 `SET NULL`）→ 归入“已删除的机器人”。
- `ModelUsageRecord.runId` → `Run.id`（`ON DELETE SET NULL`）：用于历史记录的 `inferenceProvider`/`inferenceModel`/`origin`/`desktopRequired` 回退推导。

<a id="s4-2"></a>
### 4.2 汇总状态流转

| 状态（`status`） | 含义 | 进入条件 | UI 展示策略 |
| --- | --- | --- | --- |
| `empty` | 所选周期内无任何调用记录 | `totalInvocationCount === 0` | 展示空态引导（“该周期内暂无模型调用记录”），明细区显示空态 |
| `ready` | 全部记录均可计量或为非 Token 媒体调用且存在已知 Token | `knownInvocationCount > 0 && unknownInvocationCount === 0` | 正常展示总计、输入/输出、占比条与趋势图 |
| `partial` | 既有已知 Token 记录，又有上游未返回 Token 的记录 | `knownInvocationCount > 0 && unknownInvocationCount > 0` | 正常展示已知记录合计与拆分，同时展示醒目提示条标注 `unknownInvocationCount` |
| `unknown` | 存在调用记录，但全部未返回有效 Token | `knownInvocationCount === 0 && totalInvocationCount > 0` | Token 数值显示“未知”（绝不显示 `0`），照常展示调用次数与状态说明 |

---

<a id="s5"></a>
## 5. 错误处理

<a id="s5-1"></a>
### 5.1 错误类型

- `enterprise_model_managed_by_hub`（HTTP `403`）：在企业空间调用 `/api/workspace/token-usage/details`。
- `invalid_usage_period`（HTTP `400`）：传入不在枚举范围内的 `period`。
- `not_found`（HTTP `404`）：新版客户端连接未升级的旧版个人服务器时触发。
- 网络超时 / 服务不可达：客户端请求超时（沿用 `withDeadline` 15 秒上限）或离线。

<a id="s5-2"></a>
### 5.2 错误响应格式

沿用服务端现有 `ApiError` / `json` 统一格式：

```json
{
  "error": {
    "code": "enterprise_model_managed_by_hub",
    "message": "Detailed model usage breakdown is only available in personal workspaces."
  }
}
```

<a id="s5-3"></a>
### 5.3 处理策略

1. **输入验证错误**：服务端拒绝非法 `period` 并返回 `400`；`tzOffsetMinutes` 越界时返回 `400`。
2. **企业空间误调用**：服务端强硬拦截返回 `403`，前端在 `isEnterpriseSpace()` 下从不发出该请求。
3. **旧版服务端兼容（`404`）**：三端客户端捕获 `404` 时在汇总卡片内显示温和提示（“当前服务端版本暂不支持详细用量统计，升级服务端后即可查看”），不报红色报错也不影响下方模型配置。
4. **网络失败**：保留上一次成功加载的数据（若有），展示错误提示与“重试”按钮。

---

<a id="s6"></a>
## 6. 正确性属性

### 6.1 属性 1：汇总与四维拆分守恒

*对于任何* 个人空间查询响应，当 `status` 为 `ready` 或 `partial` 时，`summary.totalTokens` 必须严格等于 `sum(byPeriod.totalTokens)`、`sum(byModel.totalTokens)`、`sum(byBot.totalTokens)` 与 `sum(byTaskType.totalTokens)`，且四组 `invocationCount` 之和均等于 `summary.invocationCount`。

**验证需求：** 需求 1、需求 2

### 6.2 属性 2：未知不伪造为零

*对于任何* `usageStatus === "unknown"` 的记录，其 Token 字段在数据库与计算过程中均不得被视作真实 `0` 混入完整态；当选定周期全部记录均未知时，返回 `totalTokens = null` 且 `status = "unknown"`。

**验证需求：** 需求 2、需求 3、需求 4

### 6.3 属性 3：企业空间零泄露不变量

*对于任何* 企业空间实例（`spaceKind === "enterprise"`），`GET /api/workspace/token-usage/details` 恒返回 `403`，`GET /api/workspace/token-usage` 与 Hub 003 上报负载恒不包含 `providerId`、`modelId`、`taskType` 或 Bot 明细，三端企业设置页恒不出现个人用量卡片或模型配置入口。

**验证需求：** 需求 2、需求 3、需求 4

---

<a id="s7"></a>
## 7. 测试策略

### 7.1 单元测试

- `packages/contracts/test/model-governance.test.ts`：`classifyUsageTaskType` 全分支覆盖、边界优先级（例程+云电脑工具→例程；普通对话+云电脑工具→云电脑；后台→其他）及契约解析测试。
- `apps/computer/test/`：`inferenceMetricsExtension` 与 `acp-adapter` 在 `usage.reported` 中正确输出 `providerId`、`modelId` 与 `usedCloudComputerTool`，且零内容泄露。
- `apps/worker/test/`：`projection.ts` 正确持久化新字段并兼容旧事件。
- `apps/desktop/test/`：汇总卡片与四维详细统计展示格式化、空态/部分未知/企业态隔离测试。
- `mobile/shared` Kotlin 单测 + `apps/android` Compose/Gateway 单测 + `apps/ios` Swift `CoreTests`：契约反序列化、占比展示、中英文与企业隔离测试。

### 7.2 集成测试

- 使用 `bash scripts/test-db.sh` 运行数据库集成测试（新增 `apps/server/test/personal-token-usage.integration.test.ts` 并回归 `enterprise-space-and-model.integration.test.ts`），验证真实 PostgreSQL 下的 Prisma 迁移、周期边界（含时区偏移）、四维守恒、历史 `null` 记录回填、已删除 Bot 标注及企业态 `403` 隔离。

### 7.3 端到端与构建验证

- 桌面/Web：`bun run --filter @outcomego/desktop build` 及对应单元测试；
- 服务端/Worker/Computer：类型检查与测试套件；
- Android：`bash scripts/android/package-debug.sh`（严格按项目规范）；
- iOS：Swift CoreTests / 编译校验（在当前 macOS 环境可用工具链下执行）。

### 7.4 验证映射

| 需求 | 设计章节 | 验证方式 |
| --- | --- | --- |
| `requirements.md` 需求 1 | `design.md` §2.3、§3.2 | `contracts` / `computer` / `worker` 单元与 DB 集成测试（场景 S1） |
| `requirements.md` 需求 2 | `design.md` §3.3、§4.2、§5 | `bash scripts/test-db.sh` 集成测试与企业态 `403` 回归（场景 S2） |
| `requirements.md` 需求 3 | `design.md` §3.1、§3.4 | 桌面/Web 单元测试与构建检查（场景 S3） |
| `requirements.md` 需求 4 | `design.md` §3.1、§3.4 | iOS `CoreTests`、KMP/Android 单测与 Debug APK 打包验证（场景 S4） |

---

<a id="s8"></a>
## 8. 风险与待确认项

### 8.1 风险

1. **历史数据缺少精确模型名**：本次迁移前落库的 `ModelUsageRecord` 若未关联 `Run` 或发生过自动回退，仅靠 `Run.inferenceModel` 回填可能存在近似或显示“未知模型”，属于不可逆历史事实，需在 UI 上清晰标示。
2. **远端调试机同步**：若在远端调试机 `ubuntu@10.255.0.45` 上联调实机对话，需先经用户确认后同步并重建 `openteam-debug` 的 `computer` 与 `computer-memory-init`，否则远端运行中的旧 `computer` 仍不会上报新字段（但后端具备优雅降级能力）。
3. **大时间跨度查询性能**：`period = all` 时若历史记录极多，应在服务端优先用数据库条件过滤并在后续需要时升级为 SQL `GROUP BY` 聚合，避免一次性拉取超大结果集。

### 8.2 待确认项

- 当前核心设计均已与需求方确认（先走 Spec、覆盖桌面/Web + iOS + Android、任务类型分为对话/例程/云电脑/其他后台）。
- 待用户审阅本 Spec 文档（`requirements.md`、`design.md`、`tasks.md`）确认无异议后，即按 `tasks.md` 顺序进入分阶段实现。
