# 任务清单 - 统一模型用量管理与自动回退（017.2）

状态：Implemented & Verified（2026-12-15 已完成双仓全量实现、独立终审清零与 14/14 跨仓黑盒联合验收；远端调试机同步/实体真机安装/真实商业支付与法务定稿属外部未授权范围）

[总览](README.md) · [需求](requirements.md) · [设计](design.md) · [验收场景](docs/README.md) · [父总纲 017 任务 1.3](../017-企业空间接入与协作/tasks.md#t1-3)

## 使用说明

本清单按依赖顺序将 `017.2` 拆分为 4 个实现阶段，所有条目当前均为 `TODO`。仅当实现完成并通过对应验证后方可改为 `DONE` 并勾选 `[x]`。前置空间识别与强制能力门禁底座依赖 `017.1` 与 `Hub 003` 契约冻结。

状态约定：`TODO` 未开始 · `IN_PROGRESS` 进行中 · `BLOCKED` 阻塞（须注明原因） · `IN_REVIEW` 待复核 · `DONE` 已完成且已验证 · `CANCELLED` 取消（须注明原因）。

---

## 阶段 1：契约、计量存储与策略模型基线

<a id="t1-1"></a>
- [x] 1.1 定义多账号槽位、错误分类、单层重试预算与只读用量共享契约
  - 状态：DONE
  - 对应需求：需求 1、需求 2、需求 3、需求 5（[`requirements.md` 需求 1](requirements.md#r1)、[需求 2](requirements.md#r2)、[需求 3](requirements.md#r3)、[需求 5](requirements.md#r5)）
  - 对应设计：`design.md` §2、§4.1、§4.3、§5.1、§6.2（[`design.md` §4](design.md#s4)）
  - 依赖：无（主仓内起点，需与 `Hub 003` 对齐受管错误码与只读 Token 响应字段）
  - 目标位置：`packages/contracts/src/inference.ts`、`packages/contracts/src/version-compatibility.ts`、`packages/contracts/src/image-generation.ts`、`packages/contracts/src/voice.ts`、`packages/contracts/src/transcription.ts`（及新增共享用量/策略契约文件）
  - 验证方式：运行 `packages/contracts` 单元测试与类型检查，验证 `PersonalEnterpriseTokenUsageView` 结构裁剪不含模型名/供应商/账号/成本/预算字段、`hide_model_settings_v1` 能力位协商正常、且存量契约向后兼容。

<a id="t1-2"></a>
- [x] 1.2 建立统一幂等计量表、采集服务与单所有者归属快照
  - 状态：DONE
  - 对应需求：需求 3（[`requirements.md` 需求 3](requirements.md#r3)）
  - 对应设计：`design.md` §3.4、§4.1、§4.3（[`design.md` §3.4](design.md#s3-4)）
  - 依赖：1.1
  - 目标位置：`packages/db/prisma/schema.prisma`、`apps/computer/src/runtime/inference-metrics.ts`、`apps/computer/src/runtime.ts`、`apps/server/src/services/`（新增统一计量收集与 Hub 幂等上报缓冲服务）
  - 验证方式：使用 `bash scripts/test-db.sh` 验证 `ModelUsageRecord` 写入与按 `invocationId` 幂等去重、缺失字段保持 `usageStatus = "unknown"` 不填零、以及 `(ownerUserId, ownershipEpoch)` 隔离查询符合 [`docs/README.md` 场景 S2.3](docs/README.md#s2-3)。

---

## 阶段 2：个人多账号池、安全接力与防重试放大

<a id="t2-1"></a>
- [x] 2.1 实现个人空间多账号槽位管理与存量单账号兼容迁移
  - 状态：DONE
  - 对应需求：需求 1（[`requirements.md` 需求 1](requirements.md#r1)）
  - 对应设计：`design.md` §3.1、§4.1、§4.3、§6.1（[`design.md` §3.1](design.md#s3-1)）
  - 依赖：1.1
  - 目标位置：`apps/computer/src/models-config.ts`、`apps/computer/src/model-runtime.ts`、`apps/computer/src/inference-providers.ts`、`apps/server/src/routes/settings.ts`、`apps/server/src/services/settings-service.ts`、`packages/messaging/src/agent-data.ts`
  - 验证方式：通过单元测试与集成测试验证同供应商多槽位（API Key + OAuth）增删改排序、优先级持久化、存量单账号自动映射默认槽位且行为无回归，对照 [`docs/README.md` 场景 S2.1](docs/README.md#s2-1)。

<a id="t2-2"></a>
- [x] 2.2 实现错误分类、冷却表、能力过滤与安全接力协调器
  - 状态：DONE
  - 对应需求：需求 1、需求 5（[`requirements.md` 需求 1](requirements.md#r1)、[需求 5](requirements.md#r5)）
  - 对应设计：`design.md` §3.1、§4.2、§5.1、§5.3（[`design.md` §5](design.md#s5)）
  - 依赖：1.2、2.1
  - 目标位置：`apps/computer/src/inference-error.ts`、`apps/computer/src/inference-models.ts`、`apps/worker/src/inference-selection.ts`、`apps/server/src/services/outcome-inference.ts`、`packages/messaging/src/automation-retry.ts`（抽离共享 `SideEffectGuard`）
  - 验证方式：通过故障注入单测验证额度耗尽（`402`/`insufficient_quota`）立即冷却并切换下一健康槽位、视觉任务不降级至无图像输入模型、已触发外部副作用（含 `PluginInvocation`/`ExternalOutboundDelivery`）时转 `paused_needs_verification` 且绝不重放，对照 [`docs/README.md` 场景 S2.1、S2.6](docs/README.md#s2-1)。

<a id="t2-3"></a>
- [x] 2.3 收口主仓四层重试并落地单层重试预算（防重试放大）
  - 状态：DONE
  - 对应需求：需求 5（[`requirements.md` 需求 5](requirements.md#r5)）
  - 对应设计：`design.md` §2.3、§5.2（[`design.md` §5.2](design.md#s5-2)）
  - 依赖：2.2
  - 目标位置：`apps/computer/src/runtime.ts`、`apps/computer/src/runtime/stream-deadlines.ts`、`apps/worker/src/worker.ts`、`packages/messaging/src/automation-retry.ts`
  - 验证方式：编写限流（`429` + `Retry-After`）、首包卡死与 `503` 模拟测试，断言企业态下 Pi 不再叠加 `maxRetries: 3`、Worker 与自动化队列不对模型业务错误执行乘数级重放，总上游请求次数严格不超过单层预算，对照 [`docs/README.md` 场景 S2.5](docs/README.md#s2-5)。

---

## 阶段 3：企业全链路强制锁定与生图/语音/转写收口

<a id="t3-1"></a>
- [x] 3.1 落地服务端与执行层企业模型守卫及遗留覆盖强制忽略
  - 状态：DONE
  - 对应需求：需求 2（[`requirements.md` 需求 2](requirements.md#r2)）
  - 对应设计：`design.md` §3.2、§4.3、§6.2（[`design.md` §3.2](design.md#s3-2)）
  - 依赖：1.1、2.3（并对接 `017.1` 空间模式上下文与 `Hub 003` 受管推理路由）
  - 目标位置：`apps/server/src/routes/settings.ts`、`apps/server/src/routes/bot.ts`、`apps/server/src/routes/routine.ts`、`apps/server/src/services/settings-service.ts`、`apps/server/src/services/bot-service.ts`、`apps/server/src/services/inference-validation.ts`、`apps/worker/src/inference-selection.ts`、`apps/computer/src/runtime.ts`、`apps/cli/src/model-command.ts`、`apps/computer/src/provider-cli.ts`
  - 验证方式：接口与执行集成测试验证企业态下所有模型写接口返回 `403 enterprise_model_managed_by_hub`，历史配置、旧 Bot/Routine 字段、导入模板与 CLI 命令均被忽略或拦截，强制路由至 `Hub 003`，对照 [`docs/README.md` 场景 S2.2、S2.4](docs/README.md#s2-2)。

<a id="t3-2"></a>
- [x] 3.2 收口生图/修图、实时语音、语音笔记转写与后台辅助统一路由及计量
  - 状态：DONE
  - 对应需求：需求 3、需求 4（[`requirements.md` 需求 3](requirements.md#r3)、[需求 4](requirements.md#r4)）
  - 对应设计：`design.md` §3.3、§3.4（[`design.md` §3.3](design.md#s3-3)）
  - 依赖：1.2、3.1
  - 目标位置：`apps/server/src/services/image-generation-settings.ts`、`apps/computer/src/image-generation/providers.ts`、`apps/computer/src/image-generation/service.ts`、`apps/server/src/routes/voice.ts`、`apps/server/src/services/voice-settings.ts`、`apps/server/src/services/voice-provider-registry.ts`、`apps/computer/src/runtime/voice-narration.ts`、`apps/server/src/routes/transcription.ts`、`apps/server/src/transcription/service.ts`、`apps/server/src/transcription/store.ts`
  - 验证方式：逐链路集成测试验证企业态下禁用个人密钥/自填地址/未授权本机语音模式、统一经 `Hub 003` 或企业受控路由执行并上报幂等计量，未授权能力返回明确暂停提示不降级个人模型，对照 [`docs/README.md` 场景 S2.4](docs/README.md#s2-4)。

<a id="t3-3"></a>
- [x] 3.3 实现企业预算耗尽/Hub 失联/离职撤权 Fail-Closed 安全暂停与恢复校验
  - 状态：DONE
  - 对应需求：需求 2、需求 3、需求 5（[`requirements.md` 需求 2](requirements.md#r2)、[需求 3](requirements.md#r3)、[需求 5](requirements.md#r5)）
  - 对应设计：`design.md` §3.4、§4.2、§5.1、§5.3（[`design.md` §4.2](design.md#s4-2)）
  - 依赖：3.1、3.2
  - 目标位置：`apps/worker/src/worker.ts`、`apps/server/src/services/`（任务状态与策略守卫）、`packages/db/prisma/schema.prisma`
  - 验证方式：模拟 `Hub 003` 返回预算耗尽、无可用企业模型、Hub 断连与离职撤权事件，验证在途及排队任务立即转入 `paused_safe` 或终止，绝不退回个人空间或以失效身份恢复执行，对照 [`docs/README.md` 场景 S2.5、S2.6](docs/README.md#s2-5)。

---

## 阶段 4：全端 UI 收敛、只读 Token 视图与验收检查点

<a id="t4-1"></a>
- [x] 4.1 落地桌面/Web、iOS、Android 与 CLI 全端企业模型入口隐藏与能力声明
  - 状态：DONE
  - 对应需求：需求 2（[`requirements.md` 需求 2](requirements.md#r2)）
  - 对应设计：`design.md` §2.3、§3.2、§6.2（[`design.md` §3.2](design.md#s3-2)）
  - 依赖：3.1
  - 目标位置：桌面/Web（`apps/desktop/src/renderer/components/outcomego/settings/navigation.ts`、`model.tsx`、`providers.tsx`、`image-generation.tsx`、`realtime-voice.tsx`、`transcription.tsx`、`model-override-select.tsx`、`bot-image-generation-setting.tsx`、`onboarding.tsx`、`inspector.tsx`、`routine-panel.tsx`）；iOS（`apps/ios/Sources/App/SettingsView.swift`、`ProvidersSettingsView.swift`、`BotModelSettingsView.swift`、`ImageGenerationSettingsView.swift`、`RealtimeVoiceSettingsView.swift`、`VoiceNotesSettingsView.swift`、`ModelSetupViews.swift`）；Android（`apps/android/app/src/main/kotlin/com/outcomego/features/SettingsScreens.kt`、`apps/android/app/src/main/java/com/outcomego/android/ui/screens/details/BotAndConversationScreens.kt`）；CLI（`apps/cli/src/model-command.ts`、`provider-connection.ts`）
  - 验证方式：逐端检查桌面、托管/非托管 Web、iOS、Android、CLI 的首次引导、设置页、聊天页、Bot/Routine 设置、生图、语音/转写与快捷入口，确认企业态下零模型写入口、旧端无能力位被门禁拦截，切回个人空间完整恢复原设置，对照 [`docs/README.md` 场景 S2.2](docs/README.md#s2-2)。

<a id="t4-2"></a>
- [x] 4.2 实现全端只读个人“Token 用量”视图与个人多账号设置 UI
  - 状态：DONE
  - 对应需求：需求 1、需求 3（[`requirements.md` 需求 1](requirements.md#r1)、[需求 3](requirements.md#r3)）
  - 对应设计：`design.md` §3.1、§3.4、§4.1（[`design.md` §3.4](design.md#s3-4)）
  - 依赖：1.2、2.1、4.1
  - 目标位置：`apps/server/src/routes/settings.ts`（或工作区用量路由）、桌面/Web 设置页组件、iOS `SettingsView.swift` 新增只读用量视图、Android `SettingsScreens.kt` 新增只读用量页面与多账号管理页面
  - 验证方式：验证企业态仅展示本人当前企业只读 Token 用量、无模型名/供应商/账号/成本/预算/他人数据、接口缺失或同步中显示“未知”不填零；个人态可正常管理多账号槽位与主备顺序，对照 [`docs/README.md` 场景 S2.1、S2.3](docs/README.md#s2-1)。

<a id="t4-3"></a>
- [x] 4.3 `017.2` 全链路联合验收与回归检查点
  - 状态：DONE
  - 对应需求：需求 1–需求 5（[`requirements.md` 全部需求](requirements.md)）
  - 对应设计：`design.md` §1–§7（[`design.md` §6.4](design.md#s6-3)）
  - 依赖：2.3、3.3、4.2
  - 目标位置：`specs/017.2-统一模型用量管理与自动回退/` 全部验收项及对应客户端/服务端/执行端测试套件
  - 验证方式：按 [`docs/README.md` 场景 S2.1–S2.6](docs/README.md) 逐项完成端到端回放（含个人独立部署无回归、企业五端隐藏、生图/语音/转写锁定、限流不放大重试、外部副作用待核实与离职交接用量隔离），确认全部红线通过且未决项结论已记录。
