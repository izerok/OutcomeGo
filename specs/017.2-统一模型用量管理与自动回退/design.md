# 设计文档 - 统一模型用量管理与自动回退（017.2）

状态：Draft（尚未实现）

[总览](README.md) · [需求](requirements.md) · [任务清单](tasks.md) · [验收场景](docs/README.md) · [父总纲 017 设计 §3.2](../017-企业空间接入与协作/design.md#s3-2)

## 1. 概述

### 1.1 设计目标

1. 在 OutcomeGo 主仓构建统一的**模型策略与执行路由层**，同一套抽象同时服务“个人空间多账号安全接力”与“企业空间 `Hub 003` 统一供给锁定”，避免在各业务链路散落 `if (enterprise)` 补丁。
2. 全链路纳管文本推理、规划/审阅、摘要压缩、后台辅助、定时任务、生图/修图、实时语音（STT/TTS/播报）与语音笔记转写，并在桌面、托管/非托管 Web、iOS、Android、CLI 全端落实企业态模型入口收敛与只读个人 Token 用量展示。
3. 建立**单层重试预算与防重试放大协同机制**，收口主仓现有四层独立重试（Pi 会话、流超时守卫、Worker 队列、自动化重排）并与 `Hub 003` 明确分工。
4. 落实外部副作用检查点、单所有者计量归属与离职直接交接隔离，严格遵守 Fail-Closed 原则与双仓边界。

### 1.2 覆盖需求

- [需求 1：个人空间多账号池与额度耗尽后安全接力](requirements.md#r1)
- [需求 2：企业空间全端模型隐藏与全链路强制 Hub 供给](requirements.md#r2)
- [需求 3：统一 Token 计量、只读个人用量视图与单所有者归属隔离](requirements.md#r3)
- [需求 4：全链路生图、语音与转写模型统一纳管](requirements.md#r4)
- [需求 5：安全暂停、外部副作用防重放与避免多层重试放大](requirements.md#r5)

### 1.3 设计约束

- **双仓边界**：仅以 `Hub 003`（及关联 `Hub 001`/`002`/`007`/`008`）编号表达跨仓契约，不引用 Hub 私有仓库路径、不直连 Hub 数据库、不复制 Hub 预算与账单管理界面。
- **个人版零侵入**：个人空间运行不依赖 Hub，存量 `models.json`、单账号配置与本地数据库升级自动兼容。
- **无内容泄露**：计量、诊断与错误上报遵循现有无内容原则，禁止包含提示词、输出正文、工具参数或凭据。

---

<a id="s2"></a>
## 2. 架构、职责边界与现有代码复用/差距盘点

### 2.1 总体架构与核心数据流

```mermaid
flowchart TB
    subgraph Clients["全端客户端（Desktop / Web / iOS / Android / CLI）"]
        CapGate["能力声明与空间模式识别（来自 017.1）"]
        PersonalUI["个人态：多账号池 + 模型/生图/语音/转写设置"]
        EntUI["企业态：隐藏全部模型设置，仅显只读个人 Token 用量"]
    end

    subgraph Server["apps/server + apps/worker（策略守卫、路由与计量缓冲）"]
        Guard["模型策略守卫（企业态拒绝写配置并忽略本地覆盖）"]
        Coord["统一路由与重试预算协调器（单层预算 + 副作用检查点）"]
        Meter["幂等计量收集器（invocationId 去重 + 本地缓冲）"]
    end

    subgraph Computer["apps/computer（统一执行与媒体适配器）"]
        PiRun["Pi 会话与推理（runtime.ts / stream-deadlines.ts）"]
        ImgRun["生图/修图（image-generation/*）"]
        VoiceRun["实时语音与转写（voice-* / transcription）"]
    end

    subgraph Targets["模型供给目标"]
        PersonalPool["个人多账号池（models.json + 多槽位凭据 + 冷却表）"]
        Hub003["OutcomeGo Hub · Hub 003（统一模型网关 + 预算裁决 + 个人只读用量汇总）"]
    end

    CapGate -->|个人空间| PersonalUI
    CapGate -->|企业空间| EntUI
    PersonalUI --> Guard
    EntUI -->|只读拉取本人用量| Meter
    Guard --> Coord
    Coord --> PiRun
    Coord --> ImgRun
    Coord --> VoiceRun
    PiRun -->|个人态：主仓接力| PersonalPool
    ImgRun -->|个人态：主仓接力| PersonalPool
    VoiceRun -->|个人态：独立路由| PersonalPool
    PiRun -->|企业态：强制单源| Hub003
    ImgRun -->|企业态：强制单源| Hub003
    VoiceRun -->|企业态：强制单源/受控| Hub003
    PiRun --> Meter
    ImgRun --> Meter
    VoiceRun --> Meter
    Meter -->|企业态幂等上报/只读查询| Hub003
```

### 2.2 双仓与主仓模块职责

| 归属层 | 职责范围 | 明确不负责 |
| --- | --- | --- |
| `Hub 003`（外部协同） | 企业模型目录、多账号池与上游密钥、同次调用内上游切换/退避、项目与企业预算裁决、费用账本与员工本人只读 Token 汇总查询 | 不侵入个人服务器、不读取员工私聊正文 |
| `packages/contracts` | 空间模型能力声明、多账号槽位契约、统一错误分类、重试预算头、只读 Token 用量视图、幂等计量事件契约 | 不含运行时状态与存储细节 |
| `apps/server` | 企业空间写入口全封堵、忽略历史/Bot/Routine/模板模型覆盖、语音与转写路由守卫、幂等计量聚合/上报与员工只读用量代理 | 不缓存企业采购成本/预算/他人用量 |
| `apps/worker` | 运行前模型解析收口（企业态跳过个人覆盖链）、队列重试与安全接力协调、外部副作用核验与安全暂停态落库 | 不在限流/预算耗尽时叠加盲目队列重放 |
| `apps/computer` | 个人多账号槽位解析与冷却调度、Pi/生图/语音播报调用执行、按单层重试预算配置 Pi `retry` 与流看门狗、全链路 Token/媒体指标采集 | 不在企业态读取个人 `models.json`/OAuth/本机模型 |
| 全端客户端（Desktop/Web/iOS/Android/CLI） | 声明强制能力标志、企业态彻底隐藏所有模型设置入口、呈现只读“Token 用量”（未知不填零）、个人态提供多账号池与备选顺序管理 | 不在客户端直连第三方模型或暴露底层模型名/供应商 |

### 2.3 现有代码真实复用与差距盘点

基于当前主仓代码核验，各模块复用基础与具体改造差距如下：

| 域 | 可直接复用的真实代码路径 | 现有差距（需在本规格补齐） |
| --- | --- | --- |
| 模型契约与配置存储 | `packages/contracts/src/inference.ts`、`packages/contracts/src/task-configuration.ts`、`packages/contracts/src/image-generation.ts`、`packages/contracts/src/voice.ts`、`packages/contracts/src/transcription.ts`、`packages/messaging/src/agent-data.ts` | 仅表达单供应商单凭据模型选择，缺少多账号槽位结构、统一能力模式（个人/企业受管）、只读个人 Token 视图、统一错误码与重试预算契约；`packages/db/prisma/schema.prisma` 缺少计量事件表、账号健康/冷却状态及运行安全暂停原因字段 |
| 服务端设置与校验 | `apps/server/src/routes/settings.ts`、`apps/server/src/routes/transcription.ts`、`apps/server/src/routes/voice.ts`、`apps/server/src/services/settings-service.ts`、`apps/server/src/services/inference-validation.ts`、`apps/server/src/services/bot-service.ts`、`apps/server/src/services/outcome-inference.ts` | `settings.ts`、`transcription.ts`、`voice.ts`、`bot.ts`、`routine.ts` 尚无企业空间统一写拦截守卫；`outcome-inference.ts` 仅做 `utilityModel -> globalSettings` 简单异常回退，未区分错误类型与副作用，且未切入 Hub 统一路由 |
| 语音与生图链路 | `apps/server/src/services/voice-settings.ts`（已存在 `workspaceMode` 与 `enterpriseVoiceAuthorized` 雏形钩子）、`apps/server/src/services/image-generation-settings.ts`、`apps/server/src/transcription/service.ts`、`apps/server/src/transcription/store.ts`、`apps/computer/src/image-generation/providers.ts` | `voice-settings.ts` 仅靠环境变量判断 `workspaceMode`，尚未对接真实企业空间上下文与 `Hub 003` 统一语音路由，也未拦截自填 `volcengine`/`deepgram`/`compatible` 密钥或未授权 `localOnly`；`image-generation-settings.ts` 与 `transcription/store.ts` 完全缺乏企业态锁定与计量上报 |
| 运行时路由、重试与指标 | `apps/worker/src/inference-selection.ts`、`apps/worker/src/worker.ts`、`packages/messaging/src/automation-retry.ts`（已具备基于 `runItem`/`channelMessage`/`pluginInvocation`/`externalOutboundDelivery` 的外部副作用守卫）、`apps/computer/src/runtime.ts`、`apps/computer/src/runtime/stream-deadlines.ts`、`apps/computer/src/inference-error.ts`、`apps/computer/src/runtime/inference-metrics.ts`、`apps/computer/src/model-runtime.ts`、`apps/computer/src/models-config.ts` | 1. **重试放大隐患**：`runtime.ts:913` 硬编码 `retry: { enabled: true, maxRetries: 3 }`，`stream-deadlines.ts` 另行对首包超时触发重试，`worker.ts` 存在 `retryLimit: 5`/`8`，`automation-retry.ts` 另行 3 次延时重排，缺乏跨层单预算协调；<br>2. **错误分类不足**：`inference-error.ts` 未将额度耗尽（`402`/`insufficient_quota`）与凭据失效从普通 `502`/`422` 中独立成可接力语义；<br>3. **指标未持久化上报**：`inference-metrics.ts` 仅打 `console.info` 日志，未形成带 `invocationId` 的幂等计量事件，且生图/语音/转写未统一入账；<br>4. **单账号限制**：`model-runtime.ts` 与 `models-config.ts` 按 `providerId` 单凭据索引，不支持同供应商多账号槽位；<br>5. **副作用守卫覆盖不全**：`automation-retry.ts` 的 `acted` 检查仅覆盖自动化重排，未覆盖交互运行与安全接力 |
| 全端 UI 与 CLI 入口 | 桌面/Web：`apps/desktop/src/renderer/components/outcomego/settings/navigation.ts`、`model.tsx`、`providers.tsx`、`add-provider-dialog.tsx`、`image-generation.tsx`、`realtime-voice.tsx`、`transcription.tsx`、`model-override-select.tsx`、`bot-image-generation-setting.tsx`、`onboarding.tsx`、`inspector.tsx`、`routine-panel.tsx`；<br>iOS：`apps/ios/Sources/App/SettingsView.swift`、`ProvidersSettingsView.swift`、`BotModelSettingsView.swift`、`ImageGenerationSettingsView.swift`、`RealtimeVoiceSettingsView.swift`、`VoiceNotesSettingsView.swift`、`ModelSetupViews.swift`；<br>Android：`apps/android/app/src/main/kotlin/com/outcomego/features/SettingsScreens.kt`、`apps/android/app/src/main/java/com/outcomego/android/ui/screens/details/BotAndConversationScreens.kt`；<br>CLI：`apps/cli/src/model-command.ts`、`model-settings.ts`、`provider-connection.ts`、`apps/computer/src/provider-cli.ts` | 全部五端均按个人空间设计，缺少按空间模式一键隐藏模型/供应商/生图模型/语音模型/转写模型/Bot 与 Routine 覆盖/首次引导模型页的统一门控；缺少替代模型设置页的只读“Token 用量”组件与“未知不填零”展示；桌面/Web 需同时覆盖托管与非托管 Web 模式；缺少向 Hub 声明“已具备企业模型入口隐藏能力”的版本能力位 |

---

<a id="s3"></a>
## 3. 核心数据流与统一路由设计

<a id="s3-1"></a>
### 3.1 个人空间多账号池与安全接力流

1. **账号池模型**：在个人空间内，每个 `providerId` 可关联 1..N 个 `AccountProfile`（含 `profileId`、名称、认证类型 `api_key | oauth`、优先级 `priority`、启用态与本地安全凭据引用），并支持配置有序的备选模型链（`fallbackChain`）。存量单账号部署自动映射为 `priority = 0` 的默认槽位，无需人工迁移。
2. **选路与能力过滤**：发起调用前，路由协调器按所需能力（文本推理 / 视觉 `computerUse` / 生图 / 修图 / STT / TTS / 转写）过滤候选槽位与备选模型，跳过处于冷却期（`cooldownUntil > now`）或已标记凭据失效的槽位。
3. **运行期安全接力**：
   - 收到明确额度耗尽（`quota_exhausted`）或凭据失效（`auth_invalid`）时，立刻将当前槽位写入冷却/失效表（额度耗尽进入可配冷却窗，凭据失效保持禁用直至用户重新认证），**不再重试当前槽位**。
   - 在执行外部副作用检查点（见 [§5.3](#s5-3)）确认“无未决外部副作用且未取消”后，切换到下一个健康槽位或同能力备选模型继续执行，并记录结构化接力事件（不含敏感凭据）。
   - 收到短时限流（`rate_limited`）时：若同供应商存在其他健康槽位，优先切换槽位；否则在单次调用重试预算内按 `Retry-After` 退避等待一次至上限。

<a id="s3-2"></a>
### 3.2 企业空间统一模型锁定与全端 UI 裁剪流

1. **三层纵深拦截（防绕过）**：
   - **客户端入口层**：全端基于 `017.1` 下发的空间元信息（`spaceContext.spaceKind === "enterprise"`）与服务端策略快照，统一隐藏模型、供应商、首次引导模型步、Bot/Routine/任务档位模型覆盖、生图模型选择与测试、实时语音与转写供应商/密钥/本机路由配置；设置导航中“模型”位置替换为只读“Token 用量”。旧客户端未声明 `hide_model_settings_v1` 时拒绝进入企业空间。实例未声明 `enterprise_model_lock_v1` 时阻断模型调用，界面能力不能代替实际调用限制。
   - **服务端 API 守卫层**：企业态下，所有模型与媒体配置写接口（`/api/server-settings/inference`、`/api/inference-providers*`、`/api/inference-custom-providers*`、`/api/server-settings/image-generation` PUT/test、`/api/server-settings/voice` 模型/密钥变更、`/api/server-settings/transcription` PUT/check、`Bot`/`Routine`/`TaskConfiguration` 中的模型字段变更）一律返回明确错误 `403 enterprise_model_managed_by_hub`；读接口不再向前端下发个人供应商列表、模型名称或密钥后缀。
   - **执行层强制忽略**：`apps/worker/src/inference-selection.ts`、`apps/server/src/services/outcome-inference.ts`、`apps/computer/src/runtime.ts`、`apps/computer/src/image-generation/providers.ts`、`apps/server/src/services/voice-settings.ts` 与 `apps/server/src/transcription/service.ts` 在企业态下彻底跳过 `Bot`/`Routine`/模板/历史库记录中的个人 `providerId`/`modelId` 与 `models.json`/OAuth/本机模型，统一构造 `Hub 003` 受管路由请求（仅携带逻辑能力意图与上下文元信息，如 `capability: "chat" | "planning" | "utility" | "computer_use" | "image_generate" | "image_edit" | "stt" | "tts" | "transcription"`）。
2. **切回个人空间**：切换回个人服务器时，客户端切回个人空间存储分区，重新加载个人服务器配置，原有个人多账号与模型配置完整恢复，不携带任何企业任务或企业凭据。

<a id="s3-3"></a>
### 3.3 全链路模型收口（生图、语音、转写与后台任务）

| 业务链路 | 现有真实入口 | 个人空间策略 | 企业空间策略 |
| --- | --- | --- | --- |
| 主会话 / Bot / 子任务推理 | `apps/worker/src/inference-selection.ts`、`apps/computer/src/runtime.ts` | 沿用优先级链，叠加多账号槽位选择与安全接力 | 忽略个人/Bot/Routine/历史覆盖，统一走 `Hub 003` 受管推理入口 |
| 规划 / 审阅 / 摘要 / 记忆 / 后台辅助 | `apps/server/src/services/outcome-inference.ts`、`apps/computer/src/compaction/coordinator.ts`、`apps/worker/src/inference-selection.ts` (`resolveUtilityInference`) | 复用统一路由协调器，`utilityModel` 不可用时按能力接力 | 统一向 `Hub 003` 请求 `planning` / `utility` / `compaction` 能力 |
| 生图 / 修图 | `apps/server/src/services/image-generation-settings.ts`、`apps/computer/src/image-generation/providers.ts`、`service.ts` | 支持绑定多账号槽位与备选生图模型 | 封闭个人生图设置，统一经 `Hub 003` 图像能力调用；未授权则提示不可用 |
| 实时语音（STT / TTS / 播报） | `apps/server/src/routes/voice.ts`、`apps/server/src/services/voice-settings.ts`、`voice-provider-registry.ts`、`apps/computer/src/runtime/voice-narration.ts` | 保留独立语音路由与多密钥/备选回退 | `workspaceMode` 由真实企业空间上下文驱动，禁用自填密钥与未授权本机模式，仅通过 `Hub 003` 统一鉴权、预留预算并路由至获准语音服务；未授权直接禁用 |
| 语音笔记转写 | `apps/server/src/routes/transcription.ts`、`apps/server/src/transcription/service.ts`、`store.ts` | 保留个人转写配置，支持备选槽位接力 | 封闭个人转写设置，由 `Hub 003` 鉴权、预留预算、路由和计量 |
| 未来 ACP 运行时（接口预留） | `Bot.runtimeEngine`（`017.6` 承接） | 默认 Pi 保持不变 | 本规格在路由与计量契约中预留 `runtimeKind` 与 `usageCompleteness: "complete" | "partial" | "unknown"`，供 `017.6` 复用 |

<a id="s3-4"></a>
### 3.4 统一 Token 计量、只读视图与单所有者/离职隔离

1. **统一采集与幂等上报**：
   - 将 `apps/computer/src/runtime/inference-metrics.ts` 与 `apps/computer/src/runtime.ts` 的 `message_end` 统计，以及 `outcome-inference.ts`、压缩摘要、生图、语音/转写执行结果全部接入 `UsageMeterService`。
   - 每次逻辑调用前生成全局唯一 `invocationId`（UUID v7），绑定不可变归属快照：`spaceId`、`ownerUserId`（调用发起瞬间权威 Bot 所有者）、`botId`、`ownershipEpoch`、`runId`、`capability`、`usageStatus`（`known | unknown | not_applicable`）及 Token/媒体计数（`inputTokens`、`cachedInputTokens`、`outputTokens`、`reasoningTokens`、`mediaUnits`）。
   - 企业态通过持久化本地出站队列异步、批量、幂等上报至 `Hub 003`；网络中断时保留本地待传队列并在恢复后补传，重放相同 `invocationId` 由 `Hub 003` 幂等去重。
2. **员工只读 Token 用量视图**：
   - 员工客户端请求 `GET /api/workspace/token-usage`（经 `apps/server` 代理查询 `Hub 003` 当前企业本人汇总，个人空间则读取本地汇总）。
   - 响应契约**严格白名单裁剪**：仅包含当前空间标识、统计周期与只读 Token 数值及状态（`known | unknown | updating`），**结构上就不包含**模型名、供应商、账号、密钥、单价、金额、企业预算、项目配额或他人数据。
   - 若 `Hub 003` 不可达、汇总超时或存在未对齐的缺失计量，前端明确渲染“未知”（或“统计更新中”），绝不回落为 `0`，也绝不读取其他空间的缓存。
3. **单所有者与离职交接归属隔离**：
   - 计量记录绑定调用发生时的 `(ownerUserId, ownershipEpoch)`。
   - 离职直接交接发生时（联动 `017.4` 与 `Hub 008`），前任会话令牌立即吊销并中止在途模型调用；交接后新所有者使用同一 Bot 产生的新计量记在新 `ownerUserId` 与新 `ownershipEpoch` 下。
   - 员工只读用量查询强制按 `(enterpriseSpaceId, currentUserId)` 过滤，确保新所有者看不到前任私人用量明细与私聊，前任也无法再查看或消耗该 Bot 的企业额度。

---

<a id="s4"></a>
## 4. 数据模型、状态机与契约边界

<a id="s4-1"></a>
### 4.1 核心数据结构（主仓扩展）

#### `ModelAccountProfile`（个人空间多账号槽位，存于个人服务端/Computer 加密凭据配置）

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `profileId` | `string` (UUID) | 是 | 账号槽位唯一标识（存量默认槽位可确定性迁移） |
| `providerId` | `string` | 是 | 供应商标识 |
| `label` | `string` | 是 | 用户可辨识标签（如“主力 Key”“备用订阅”） |
| `authType` | `"api_key" \| "oauth"` | 是 | 凭据类型 |
| `priority` | `number` | 是 | 同供应商内接力优先级（升序） |
| `enabled` | `boolean` | 是 | 是否参与自动选路与接力 |
| `healthState` | `"healthy" \| "rate_limited" \| "quota_exhausted" \| "auth_invalid"` | 是 | 运行期健康态（仅内存+轻量状态缓存） |
| `cooldownUntil` | `Date \| null` | 否 | 冷却截止时间，到期后自动恢复候选 |

#### `ModelUsageRecord`（`packages/db/prisma/schema.prisma` 新增持久化表）

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `invocationId` | `string` (UUID, PK/Unique) | 是 | 幂等计量唯一键 |
| `spaceMode` | `"personal" \| "enterprise"` | 是 | 所属空间模式 |
| `spaceId` | `string` | 是 | 个人服务器标识或企业标识 |
| `ownerUserId` | `string` | 是 | 调用发生时唯一所有者 ID（离职追溯不可篡改） |
| `botId` | `string \| null` | 否 | 关联 Bot ID（系统/转写调用可为空） |
| `ownershipEpoch` | `number` | 是 | 有 Bot 时按权威归属版本校验，无 Bot 时才允许 `0` |
| `costBearer` | `object` | 企业必填 | 调用时的授权费用归属，见 §4.3 |
| `sideEffectPending` | `boolean` | 是 | 结果未核实期间不得自动重放 |
| `runId` | `string \| null` | 否 | 关联执行 Run ID |
| `capability` | `string` | 是 | `chat \| planning \| utility \| compaction \| computer_use \| image_generate \| image_edit \| stt \| tts \| transcription` |
| `usageStatus` | `"known" \| "unknown" \| "not_applicable"` | 是 | 计量完整性状态，缺失严禁填零 |
| `inputTokens` / `cachedInputTokens` / `outputTokens` / `reasoningTokens` | `number \| null` | 否 | Token 计数（`usageStatus !== "known"` 时可为 `null`） |
| `mediaUnits` | `Json \| null` | 否 | 非 Token 媒体计量（如图片张数、音频秒数） |
| `reportedToHubAt` | `Date \| null` | 否 | 企业态成功幂等上报 `Hub 003` 的时间戳 |
| `createdAt` | `Date` | 是 | 记录时间 |

#### `PersonalEnterpriseTokenUsageView`（员工只读用量响应契约，存于 `packages/contracts`）

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `spaceMode` | `"enterprise"` | 是 | 固定企业空间标识 |
| `spaceId` | `string` | 是 | 当前企业空间标识 |
| `status` | `"ready" \| "unknown" \| "updating"` | 是 | 汇总状态；非 `ready` 时 UI 展示“未知/统计更新中” |
| `totalTokens` | `number \| null` | 否 | 本人在当前企业统计窗口内的只读 Token 总量（缺失为 `null`） |
| `inputTokens` / `outputTokens` | `number \| null` | 否 | 可选细分（待 [§7.2 未决项 1](#s7-2) 确认展示维度） |
| `windowLabel` | `string` | 是 | 统计周期说明（由 `Hub 003` 统一口径提供） |
| `updatedAt` | `string \| null` | 否 | 最近同步时间 |

> 约束：本结构严格禁止包含 `providerId`、`modelId`、`accountId`、`cost`、`budget`、`quotaLimit` 及其他成员字段。

<a id="s4-2"></a>
### 4.2 单次运行与安全接力状态流转

| 状态 | 含义 | 进入条件 | 退出条件 |
| --- | --- | --- | --- |
| `routing` | 解析策略、能力与候选通道 | 发起推理/生图/语音/转写调用 | 选定健康通道进入 `executing`；策略/授权不可确认或无候选直接转 `paused_safe` |
| `executing` | 正在执行模型请求 | 已获取单层重试预算与路由通道 | 成功完成进入 `completed`；遇错进入错误分类与副作用核验 |
| `waiting_backoff` | 瞬时限流有限等待 | 收到 `rate_limited` 且剩余单层重试预算 > 0、无未决副作用 | 退避结束进入 `executing`；用户取消或预算耗尽转 `paused_safe` / `failed` |
| `relaying` | 安全切换候选账号/模型 | 收到 `quota_exhausted`/`auth_invalid`（个人态）或 `Hub 003` 返回授权接力指示，且外部副作用检查通过 | 选定新候选进入 `executing`；无更多候选转 `paused_safe` |
| `paused_safe` | Fail-Closed 安全暂停 | 预算耗尽、无可用企业模型、Hub 失联、策略不明、权限失效或等待业务恢复 | 权限与策略重新确认后由授权用户/策略恢复；或用户取消转 `cancelled` |
| `paused_needs_verification` | 外部副作用结果未知，暂停待核实 | 运行中已存在外部副作用记录且结果不可证明，此时遭遇故障/中断 | 仅可由当前有权所有者核实外部结果后手动继续或终止，禁止自动接力 |
| `completed` / `failed` / `cancelled` | 终态 | 执行结束、不可恢复失败或用户取消/撤权终止 | 落账幂等计量记录后终结 |

<a id="s4-3"></a>
### 4.3 关键接口契约边界

#### 企业模型调用与回执约定

017.2 与 Hub 003 使用同一组对外字段。Pi、ACP、图片、实时语音与转写均在调用前由 Hub 校验身份、模型来源和费用归属并预留预算。企业内网服务只能作为 Hub 管理的上游，员工实例不得直连。企业模型设置、账号、成本和预算均不得出现在员工端响应中。

| 字段 | 处理约定 |
| --- | --- |
| `invocationId` | 每次逻辑模型调用开始前生成，网络重传和用量补报沿用同一值。Hub 内部的 `invocation_id` 对应该值。一次调用的多次上游尝试分别核对实耗，保留各次证据，汇总后只结算一次 |
| `spaceId`、`ownerUserId`、`botId`、`ownershipEpoch` | 按调用时的企业、责任人、机器人和归属版本核验。无 Bot 的员工请求按本人授权核验。历史用量补报按原归属入账，不授予新调用权 |
| `costBearer` | 企业必填。含企业标识、适用的部门或项目及委派标识。Hub 依据成员和委派记录复核，承担方不明时暂停，不由调用方自行指定任意预算 |
| `sideEffectPending` | 外部操作结果未确认时为真。返回 `paused_needs_verification`，暂停自动接续，不因切换账号或运行时重做外部操作 |
| `usageStatus` | `known`、`unknown`、`not_applicable`。延迟回执先记未知，补报后更新原记录，不重复扣费。未能确认硬预算时立即暂停后续调用 |



1. **主仓服务端对外接口（`apps/server`）**：
   - `GET /api/workspace/model-policy`：返回当前空间模式、客户端 UI 裁剪指令、是否允许模型配置、已启用媒体能力开关（不含企业底层模型与账号）。
   - `GET /api/workspace/token-usage`：企业态返回 `PersonalEnterpriseTokenUsageView`（严格只读本人当前企业）；个人态返回个人本地 Token 用量汇总。
   - `GET/POST/PATCH/DELETE /api/inference-providers/:providerId/profiles`（仅个人空间可用）：管理同一供应商下多账号槽位与优先级；企业空间固定返回 `403 enterprise_model_managed_by_hub`。
   - 既有写接口（`PATCH /api/server-settings/inference`、`POST /api/inference-providers`、`PUT /api/server-settings/image-generation`、`PUT /api/server-settings/voice`、`PUT /api/server-settings/transcription`、`PATCH /api/bots/:id` 模型字段等）：个人空间保持兼容；企业空间统一拒绝模型/凭据修改。
2. **主仓与 `Hub 003` 协同契约（逻辑边界，不耦合底层传输实现）**：
   - **受管能力调用**：主仓传递 `invocationId`、空间与用户身份令牌、`botId`、`runId`、`ownershipEpoch`、`costBearer`、`sideEffectPending`、能力类型 `capability` 与重试预算上限；`Hub 003` 负责模型选择、账号池切换、预算校验与上游退避，并返回统一结果、计量字段（或显式缺失标记）及标准化错误码（`rate_limited`、`budget_exhausted`、`no_available_model`、`capability_disabled`、`auth_revoked`）。
   - **幂等用量上报**：主仓按 `invocationId` 批量上送结构化 `ModelUsageRecord`（面向执行层直采或补充计量场景），`Hub 003` 按 `invocationId` 幂等落账。
   - **本人只读用量拉取**：主仓凭员工当前企业会话向 `Hub 003` 拉取本人只读 Token 汇总，不传递也不请求其他用户或预算金额字段。

---

<a id="s5"></a>
## 5. 失败处理、防副作用重放与避免重试放大

<a id="s5-1"></a>
### 5.1 统一错误分类矩阵

扩展 `apps/computer/src/inference-error.ts` 与 `packages/contracts`，将模糊的 `502`/`422` 拆分为可驱动路由决策的规范错误类别：

| 错误类别 | 典型触发特征 | 个人空间动作 | 企业空间动作 |
| --- | --- | --- | --- |
| `rate_limited` | HTTP `429`（非配额耗尽）、`Retry-After` | 优先切换同供应商健康槽位；否则在单层预算内有限退避 | 交由 `Hub 003` 在网关层处理退避/换号；主仓仅在明确指示可重试且未超预算时执行最多 1 次轻量续步 |
| `quota_exhausted` | HTTP `402`、`insufficient_quota`、账单/额度明确耗尽 | 立即冷却该槽位，通过副作用检查后接力至下一槽位/备选模型 | 由 `Hub 003` 在授权模型池内接力；若 `Hub 003` 返回无备选则进入 `paused_safe` |
| `auth_invalid` | HTTP `401`/`403`（凭据过期或吊销） | 标记槽位失效并尝试接力至下一健康槽位 | 立即中止并校验身份/企业授权，严禁自动重试或退回个人凭据 |
| `budget_exhausted` / `no_available_model` / `capability_disabled` | `Hub 003` 返回预算耗尽、无可用模型或能力未授权 | 不适用（或全部备选耗尽时暂停/报错） | 立即进入 `paused_safe` 并给业务友好提示，绝不回退个人模型 |
| `hub_unreachable` / `policy_unconfirmed` | 企业网络中断、Hub 超时或无法确认授权策略 | 不适用 | 立即 Fail-Closed 进入 `paused_safe`，绝不切回个人服务器 |
| `transient_stream_stall` | 首包超时（`stream-deadlines.ts`）或上游 `503` 瞬时过载 | 消耗统一重试预算（不含额度耗尽）并检查无副作用后重试或切槽 | 仅在无外部副作用且剩余单层预算内重试，禁止叠加多层重放 |
| `cancelled` / `owner_revoked` | 用户手动取消、停权或 Bot 离职转交生效 | 立即终止并清理资源 | 立即终止并撤销在途调用，禁止任何接力与重排 |

<a id="s5-2"></a>
### 5.2 避免多层重试放大协同机制

主仓现有四处独立重试若不统一收口，与 `Hub 003` 叠加后可能产生乘数级放大（例如 `Worker 5次 × Automation 3次 × Pi 3次 × Hub 网关 N次`）。本规格通过**单层重试预算（`RetryBudget`）**彻底消除放大：

1. **预算所有权分级**：
   - **企业空间**：上游瞬时限流与账号池切换的重试权归属 `Hub 003`。主仓在 `apps/computer/src/runtime.ts` 创建企业态 Pi 会话时，将 `SettingsManager` 的 `retry` 收敛为 `{ enabled: false, maxRetries: 0 }`（或严格受协调器控制的 `maxRetries: 1` 仅限纯传输断链），避免 Pi 自行对 `429`/`503` 再做 3 次退避；同时 `stream-deadlines.ts` 对首包超时触发的重试必须扣减同一份 `RetryBudget`。
   - **个人空间**：统一由主仓协调器持有 `RetryBudget`（默认单次模型步骤总尝试上限受控，例如单槽位瞬时重试 ≤ 2 次、跨槽位/备选接力 ≤ 候选池上限且总计 ≤ 4 次、严格遵守 `Retry-After` 上限），关闭底层各环节的重复退避。
2. **禁止向上层传播放大型重试**：
   - `apps/worker/src/worker.ts` 队列任务仅针对**基础设施级进程崩溃/锁竞争**重排；凡已归类为 `rate_limited`、`quota_exhausted`、`budget_exhausted`、`hub_unreachable`、`paused_needs_verification` 的模型错误，标记为 `nonRetryableByQueue`，禁止 pg-boss 再执行 5–8 次整任务重放。
   - `packages/messaging/src/automation-retry.ts` 收到 `budget_exhausted`、`hub_unreachable`、`owner_revoked`、`paused_needs_verification` 时直接终止重排并转入暂停/待核实，不再执行 `[30s, 120s, 300s]` 重试。
3. **跨层透传预算与熔断**：
   - 每次调用携带 `attemptNo`、`maxAttempts` 与 `retryOwner: "hub" | "main_coordinator"`，所有层在日志中记录 `invocationId` 与尝试序号，任何单次调用达到预算上限立即停止并转为安全暂停或明确失败。

<a id="s5-3"></a>
### 5.3 外部副作用检查点与 Fail-Closed 保护

将 `packages/messaging/src/automation-retry.ts` 现有的 `acted` 判定抽离为共享模块 `SideEffectGuard`，覆盖**交互式运行、后台任务、定时任务、生图写文件与外部工具调用**：

1. **副作用判定来源**：检查本次运行当前步骤之后是否存在已提交或状态不明的 `RunItem`（`command` / `file_change` / `tool` 且非只读查询工具）、`ChannelMessage`（`sender: "agent"`）、`PluginInvocation`、`ExternalOutboundDelivery` 或未确认回执的外部连接器调用。
2. **判定规则**：
   - **无外部副作用**：允许在预算内完成安全接力（个人多账号/备选模型或 Hub 授权内切换）。
   - **已触发外部副作用且结果未知**：立即停止一切自动接力与重试，将运行状态转为 `paused_needs_verification`，展示已触发动作摘要并交由当前唯一所有者人工核实后再决定继续或终止。
   - **身份失效 / 取消 / 交接发生**：无论是否存在副作用，均立即中止，绝不重放。

---

<a id="s6"></a>
## 6. 兼容性设计与正确性不变量

<a id="s6-1"></a>
### 6.1 个人版向后兼容

- 个人独立服务器默认运行于 `personal` 模式，无需连接 Hub，无需新增外部依赖。
- 既有 `models.json`、单账号 OAuth/API Key、`ImageGenerationSettings`、`VoiceSettings`、`TranscriptionSettings` 以及 Bot/Routine 级模型覆盖在个人空间全部自动兼容并升级为默认单槽位。

<a id="s6-2"></a>
### 6.2 三方版本兼容门禁

沿用 `packages/contracts/src/version-compatibility.ts` 的能力协商机制：

| 组合 | 处理策略 |
| --- | --- |
| 旧客户端（无 `hide_model_settings_v1` 能力）+ 企业空间 | **拒绝进入企业空间**并提示升级客户端；旧客户端连接个人服务器不受影响 |
| 新客户端 + 旧个人 Server（无多账号/新用量接口） | 客户端优雅降级为既有单账号模型设置 UI，不报错崩溃 |
| 旧企业员工实例 + 新 `Hub 003` | 若员工实例缺少强制模型锁定或幂等上报能力，Hub/实例门禁暂停受影响企业任务，防止绕过供给 |
| 新企业员工实例 + 旧 `Hub 003` | 未协商的新计量细分维度保持关闭或展示“未知”，不回退个人模型 |

<a id="s6-3"></a>
### 6.3 核心正确性不变量

1. **企业单源不变量**：*对于任何*企业空间下的推理、后台、定时、生图、语音或转写调用，系统绝不读取本地个人凭据、个人 `models.json` 或未授权本机模型（验证 [需求 2](requirements.md#r2)、[需求 4](requirements.md#r4)）。
2. **只读用量零泄露不变量**：*对于任何*企业员工端的只读用量响应与 UI 渲染，响应体永不包含模型名、供应商、账号、密钥、成本、预算或他人用量，且缺失统计永不以 `0` 替代（验证 [需求 3](requirements.md#r3)）。
3. **无副作用才接力不变量**：*对于任何*存在未决外部副作用、已取消或归属失效的运行，系统绝不执行自动接力或整段重放（验证 [需求 1](requirements.md#r1)、[需求 5](requirements.md#r5)）。
4. **单层重试有界不变量**：*对于任何*单次模型调用，主仓各层与 `Hub 003` 之间遵循单一重试归属与封顶预算，不会因多层默认配置叠加放大请求量（验证 [需求 5](requirements.md#r5)）。
5. **交接前后归属隔离不变量**：*对于任何*离职直接交接后的企业 Bot，交接前后用量按各自 `(ownerUserId, ownershipEpoch)` 独立追溯，新所有者不可见前任私聊与个人用量，前任不可继续消耗额度（验证 [需求 3](requirements.md#r3)）。

### 6.4 追溯验证映射

| 需求 | 设计章节 | 实现任务 | 验收场景 |
| --- | --- | --- | --- |
| [需求 1](requirements.md#r1) | [§3.1](#s3-1)、[§4.1](#s4-1)、[§6.1](#s6-1) | [1.1](tasks.md#t1-1)、[2.1](tasks.md#t2-1)、[2.2](tasks.md#t2-2) | [S2.1](docs/README.md#s2-1) |
| [需求 2](requirements.md#r2) | [§3.2](#s3-2)、[§4.3](#s4-3)、[§6.2](#s6-2) | [1.1](tasks.md#t1-1)、[3.1](tasks.md#t3-1)、[4.1](tasks.md#t4-1) | [S2.2](docs/README.md#s2-2) |
| [需求 3](requirements.md#r3) | [§3.4](#s3-4)、[§4.1](#s4-1)、[§4.3](#s4-3) | [1.2](tasks.md#t1-2)、[4.2](tasks.md#t4-2) | [S2.3](docs/README.md#s2-3) |
| [需求 4](requirements.md#r4) | [§3.3](#s3-3)、[§4.3](#s4-3) | [3.2](tasks.md#t3-2) | [S2.4](docs/README.md#s2-4) |
| [需求 5](requirements.md#r5) | [§4.2](#s4-2)、[§5.1](#s5-1)–[§5.3](#s5-3) | [2.2](tasks.md#t2-2)、[2.3](tasks.md#t2-3)、[3.3](tasks.md#t3-3) | [S2.5](docs/README.md#s2-5)、[S2.6](docs/README.md#s2-6) |

---

<a id="s7"></a>
## 7. 风险与未决事项

### 7.1 主要风险

1. **隐蔽覆盖入口遗漏**：模型覆盖分散在 `Bot`、`Routine`、`TaskConfiguration`、导入模板（`BotRecipe`）、`outcome-inference`、语音 `narrationModel` 与 CLI 命令中；若仅靠前端隐藏而不落实服务端与执行层强制忽略，可能被旧配置或直调接口绕过。
2. **第三方 SDK 内部隐式重试**：Pi 运行时底层 `pi-ai` 或供应商 SDK 可能存在默认 HTTP 重试，实现阶段须核验并显式传参禁用或对齐 `RetryBudget`，避免出现“框架层看不见的二次放大”。
3. **非 Token 媒体计量口径差异**：生图（按张/分辨率）与语音/转写（按音频时长/字符）与文本 Token 单位不同，上报与前端展示需避免错误折算或误显为 `0`。

<a id="s7-2"></a>
### 7.2 未决事项（保留待双仓与业务联合确认，本设计不擅定）

1. **员工端只读 Token 用量展示维度**：当前明确仅展示本人在当前企业的只读 Token 用量且缺失显“未知”，但具体按今日/本月/按本人 Bot 拆分以及媒体能力（生图张数、语音时长）是否同屏展示，待与 `Hub 003` 联审冻结。
2. **企业受控语音部署形态**：企业空间实时语音与转写必须经 `Hub 003` 供给，是否允许企业管理员在 `Hub 003` 白名单授权受控内网语音实例及对应计量方式，待双仓联合确认。
3. **个人多账号冷却时长默认值**：针对不同供应商（如按分钟/按日重置配额）的默认冷却时长及手动提前解锁交互细节，留待实现阶段结合实测调优。
4. **计量本地缓冲留存与补传窗口**：企业断连期间本地 `ModelUsageRecord` 缓冲队列的最大留存天数与上限裁剪策略，待与 `Hub 003` 账本对账窗口对齐。
