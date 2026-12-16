# Spec 017.3 · 跨员工协作与 Outcome 委派

状态：Draft（尚未实现） · 2026-12-15

## 1. 定位与目标

本子规格隶属主仓总纲 [Spec 017 · 企业空间接入与协作](../017-企业空间接入与协作/README.md)，细化总纲 [需求 3](../017-企业空间接入与协作/requirements.md#r3)、[设计 §3.3](../017-企业空间接入与协作/design.md#s3-3) 与 [验收场景 S3](../017-企业空间接入与协作/docs/README.md#s3)，对应企业平台侧 **`Hub 005`**（协作与频道），并按公开协作边界衔接 `Hub 002`（身份与项目权限）、`Hub 008`（离职交接）与 `Hub 001`（方向总纲）。

本规格聚焦 OutcomeGo 主仓（企业员工实例与多端客户端）在跨员工协作中的实现职责：
- **企业目录与频道**：按 Hub 返回的可见范围发现同事/协作入口，接入跨员工企业频道并支持离线消息补齐。
- **委派与转派**：在 Outcome 规划与执行中发起授权委派，接收方独立决定承接、缩窄范围或拒绝；转派强制保留原始发起人与权限范围上限。
- **进度与最小授权交付**：跨实例同步受控进度与获准摘要/证据引用，严禁默认外发私聊、私人记忆、凭据或原始文件；具备幂等去重能力。
- **发起方验收**：由发起方按既定验收标准审阅、验收或要求返工；验收通过后锁定版本，迟到回执不得覆盖已验收结论。
- **离线交接与最小业务清单**：首次企业委派建立起即向 Hub 同步经负责人确认的最小业务交接清单，撤权/停权立即中断排队与在途协作，支持原实例离线或员工离职后由接任人续办业务而不依赖前任私人上下文。

遵守主仓协作约定：[OutcomeGo 与 Hub 双仓协作规范](../../docs/development/20261215-OutcomeGo与Hub双仓协作规范.md)。

## 2. 必须遵守的产品红线

1. **机器人单一所有者**：每个机器人同一时间只有一位所有者；可共享角色模板、跨员工委派工作，不可共享机器人。看到企业目录或加入同一企业频道，绝不授予指挥他人 Bot 或查看他人私聊的权限。
2. **离职直接交接与隐私隔离**：员工离职后，其企业空间原机器人可直接交接给本企业指定有效用户独占使用，同时彻底隔离前任私聊、私人记忆、偏好、凭据与登录态；协作委派层面的任务责任人交接与机器人所有权交接解耦，且双方均不得读取前任私人内容。
3. **企业模型统一供给与只读 Token**：协作委派、频道互动与验收审阅在企业空间触发的全部模型调用仅使用 Hub 统一提供的模型；员工端隐藏全部模型设置，模型信息仅展示本人在当前企业的只读 Token 用量，禁止添加、选择或回退至自定义/个人模型。
4. **个人空间零侵入与双仓解耦**：个人独立 OutcomeGo Server 不依赖 Hub 协作能力；主仓不复制 Hub 目录权限中心或审批后台，不直连 Hub 私有存储，仅通过版本化协作契约与 `Hub 005` 交互。

## 3. 现有代码复用与改造缺口（摘要）

| 维度 | 现有可复用基础（真实路径） | 关键缺口 |
| --- | --- | --- |
| Outcome 契约与验收 | `packages/db/prisma/schema.prisma`（`Outcome`、`OutcomeContractRevision`、`OutcomeAcceptanceCriterion`、`OutcomeWorkItem`、`OutcomeOutput`、`OutcomeEvidence`、`OutcomeReview`、`OutcomeDecision`）、`apps/server/src/services/outcome-service.ts`、`outcome-review-service.ts`、`outcome-task-review-service.ts`、`outcome-inbox-service.ts` | `Outcome.ownerId` 默认 `"local"`（`apps/server/src/routes/outcome-owner.ts`）；`OutcomeWorkItemExecutorType` 仅支持本机 `agent`/`human`，缺少远端跨员工委派单、转派溯源链、幂等键与验收版本锁定守卫 |
| 人工动作与回执 | `apps/server/src/services/human-work-service.ts`、`human-receipt-service.ts`、`packages/contracts/src/human-work.ts` | 仅服务单部署内部人工卡，缺少跨员工实例的授权范围确认、缩窄回执与最小摘要裁剪器 |
| 频道与群任务 | `apps/server/src/services/channel-service.ts`、`apps/server/src/services/channel/delivery.ts`、`apps/server/src/services/group-task-overview.ts` | `ChannelKind` 无跨员工企业频道类型，`ChannelMember` 仅绑定本地 `botId`，缺少 Hub 频道映射、成员映射与断线游标补齐 |
| 执行调度与事件流 | `apps/worker/src/queue-dispatch.ts`、`runtime-dispatch.ts`、`apps/server/src/event-stream.ts` | 缺少来自 `Hub 005`/`Hub 002` 的撤权/移出项目实时中断钩子，以及向 Hub 异步可靠投递最小业务清单的出站队列 |
| 客户端与契约 | `packages/contracts/src/outcomes.ts`、`version-compatibility.ts`、`packages/client-core/src/client.ts`、`apps/desktop/src/renderer/components/outcomego/outcomes/`、`mobile/shared/src/commonMain/kotlin/com/outcomego/mobile/core/Outcomes.kt` | 缺少企业目录选择器、委派/转派/缩窄审批卡片、企业频道离线补齐态、跨员工交付验收视图及最小业务清单确认界面 |

## 4. 前置依赖与交付位置

- **主仓前置依赖**：`017.1`（企业空间接入、身份隔离与三方能力门禁）、`017.2`（全链路 Hub 模型锁定与员工端只读 Token 用量）、`017.4` 归属基线（Bot 单一所有者与停权冻结状态）。
- **对应 Hub 依赖**：`Hub 005`（企业目录、跨员工频道、委派账本、权限交集校验与离线交接清单托管）、`Hub 002`（成员状态、项目权限与撤权通知）、`Hub 008`（离职交接联动）。

## 5. 文档导航

- [需求文档](requirements.md)：5 组用户故事、可验收标准（EARS 格式）、非功能需求与成功定义。
- [设计文档](design.md)：双仓责任分工、代码复用与差距详情、数据模型与核心数据流、兼容性、失败恢复矩阵、不变量及未决项。
- [任务清单](tasks.md)：按阶段拆解的实现与验证任务（全部 `TODO`），逐项追踪需求、设计与真实代码路径。
- [验收场景目录](docs/README.md)：围绕总纲 S3 展开的 6 组可执行验收场景（`S3.1`–`S3.6`）。
