# 设计文档 - 跨员工协作与 Outcome 委派（017.3）

状态：Draft

[总览](README.md) · [需求](requirements.md) · [任务清单](tasks.md) · [验收场景](docs/README.md)

## 1. 概述

### 1.1 目标

1. 在不破坏个人独立部署和既有 Outcome/频道能力的前提下，为主仓补齐对接 `Hub 005` 的跨员工目录发现、企业频道同步、授权委派与保源转派、进度回传、发起方验收及离线最小业务交接清单能力。
2. 严守双仓边界：主仓不复制 Hub 组织目录和权限裁决引擎，仅通过版本化契约消费 `Hub 005`（及 `Hub 002`/`Hub 008` 事件语义），所有私人上下文、私聊、私人记忆与本地原始文件留在各自企业员工实例内。
3. 严守企业红线：Bot 单一所有权不可借目录或频道绕过；企业空间全链路强制 Hub 统一模型且隐藏模型设置；异常与撤权场景一律安全暂停（Fail-Closed）。

### 1.2 覆盖需求

- [需求 1：企业目录发现与跨员工企业频道协作](requirements.md#r1)
- [需求 2：授权 Outcome 委派与保留原发起人的转派](requirements.md#r2)
- [需求 3：跨实例进度同步、隐私隔离交付与幂等防重](requirements.md#r3)
- [需求 4：发起方验收、返工与迟到回执保护](requirements.md#r4)
- [需求 5：撤权实时中断、离线交接与最小业务清单同步](requirements.md#r5)

### 1.3 现有代码复用与改造差距基线

| 区域 | 真实代码路径（可复用部分） | 实际差距与改造点 |
| --- | --- | --- |
| 数据模型 | `packages/db/prisma/schema.prisma`：`Outcome`、`OutcomeContractRevision`、`OutcomeAcceptanceCriterion`、`OutcomeWorkItem`、`OutcomeOutput`、`OutcomeEvidence`、`OutcomeReview`、`OutcomeDecision`、`OutcomeHumanActionCard`、`OutcomeHumanReceipt`、`Channel`、`ChannelMember`、`ChannelMessage`、`ChannelReadState`、`GroupTask` | `Outcome.ownerId` 默认 `"local"`；`OutcomeWorkItemExecutorType` 仅含 `agent`/`human`；`ChannelKind` 仅含 `bot_dm`/`agent_dm`/`group`/`external_dm` 且 `ChannelMember` 仅绑定本地 `botId`。需扩展跨员工委派记录、转派溯源链、幂等收件表、验收锁定版本、企业频道绑定/游标及最小业务清单同步表 |
| Outcome 业务与验收 | `apps/server/src/services/outcome-service.ts`、`outcome-plan-service.ts`、`outcome-review-service.ts`、`outcome-task-review-service.ts`、`outcome-evidence-consumer.ts`、`outcome-inbox-service.ts`、`outcome-brief-service.ts`、`apps/server/src/routes/outcome.ts`、`outcome-owner.ts`、`outcome-inbox.ts` | `outcome-owner.ts` 仅校验本实例用户，不识别远端委派角色与只读访客上限；`outcome-review-service.ts` 尚无跨员工交付版本锁与迟到回执拦截；缺少首次委派即触发最小业务清单构建的领域钩子 |
| 人工协作与频道 | `apps/server/src/services/human-work-service.ts`、`human-receipt-service.ts`、`channel-service.ts`、`apps/server/src/services/channel/delivery.ts`、`group-administration.ts`、`apps/server/src/routes/channel.ts`、`human-work.ts` | `channel-service.ts` 面向本实例 Bot 轮询投递（`ChannelRound`/`ChannelDelivery`），缺少对接 `Hub 005` 企业频道的消息收发、游标补齐、成员角色展示以及“禁止远程触发他人 Bot”的隔离守卫 |
| 后台调度与事件流 | `apps/worker/src/worker.ts`、`queue-dispatch.ts`、`runtime-dispatch.ts`、`apps/server/src/event-stream.ts` | 缺少撤权/移出项目/停权事件的即时取消钩子、外部副作用待核实中止态、以及最小业务清单/委派事件的持久化重试出站投递器 |
| 共享契约 | `packages/contracts/src/outcomes.ts`、`outcome-state.ts`、`outcome-view.ts`、`outcome-inbox.ts`、`human-work.ts`、`event-protocol.ts`、`version-compatibility.ts` | 缺少企业目录、企业频道同步、跨员工委派/转派/进度/交付/验收/撤权/最小业务清单的 Zod/TS 契约与 `version-compatibility.ts` 协作能力位 |
| 多端客户端 | `packages/client-core/src/client.ts`、`sync.ts`、`events.ts`；`apps/desktop/src/renderer/client/outcome-api.ts`、`apps/desktop/src/renderer/components/outcomego/outcomes/`、`chat-pane.tsx`、`sidebar.tsx`；`mobile/shared/src/commonMain/kotlin/com/outcomego/mobile/core/Outcomes.kt`、`OutcomeInbox.kt`、`Models.kt` | 缺少企业目录选择器、委派审批/缩窄/转派表单、企业频道标识与离线补齐提示、跨员工验收/返工卡片、迟到回执只读提示及最小业务清单确认入口 |

---

<a id="s2"></a>
## 2. 架构与双仓责任

<a id="s2-1"></a>
### 2.1 系统结构与核心数据流

```mermaid
flowchart LR
    subgraph InstA["发起方企业员工实例（OutcomeGo）"]
        OA["Outcome 规划 / 验收 / 最小清单构建"]
        ChA["企业频道本地投影与游标"]
        OutA["出站裁剪器与持久化 Outbox"]
        OA --> OutA
    end

    subgraph Hub["OutcomeGo Hub（Hub 005 / Hub 002 / Hub 008）"]
        Dir["企业目录与可见性"]
        Authz["权限交集裁决与撤权广播"]
        Ledger["委派账本 / 企业频道消息流 / 离线交接清单"]
    end

    subgraph InstB["接收方企业员工实例（OutcomeGo）"]
        InB["幂等入站网关与权限校验"]
        InboxB["待办收件箱（承接 / 缩窄 / 拒绝 / 转派）"]
        ExecB["本地受控 Bot 执行（仅 Hub 统一模型）"]
        SanB["交付摘要裁剪器（禁私聊/记忆/原件）"]
        InB --> InboxB --> ExecB --> SanB
    end

    subgraph InstC["第三人 / 业务接任人实例（OutcomeGo）"]
        InC["保源转派承接 / 离线最小清单拉取续办"]
    end

    OutA <-->|版本化契约：委派 / 验收 / 最小清单| Ledger
    ChA <-->|增量游标同步| Ledger
    InstA -->|目录查询| Dir
    Ledger <--> Authz
    Ledger <-->|投递 / 撤权中断 / 进度摘要| InB
    SanB -->|授权摘要 + 证据引用 + 缺口| Ledger
    Ledger <-->|保源转派 / 离线交接清单| InC
```

### 2.2 双仓职责分工

| 协作环节 | OutcomeGo 主仓职责（本 Spec 覆盖） | Hub 职责（按编号引用） |
| --- | --- | --- |
| 目录与身份可见性 | 缓存/展示 `Hub 005` 返回的可见目录条目，禁止将目录条目标记为可控本地 Bot | 维护组织目录、项目归属、成员可见性及访客身份上限（`Hub 005`、`Hub 002`） |
| 跨员工企业频道 | 本地投影企业频道与消息序列、断线游标补齐、发送文本/协作摘要卡片、隐藏模型设置 | 频道创建与成员管理、全局消息定序、离线存贮、跨实例路由与审计（`Hub 005`） |
| 委派与保源转派 | 组装结构化委派单、接收方人工裁决（承接/缩窄/拒绝）、转派强制透传 `originChain`、本地受控执行 | 校验“原始发起人 ∩ 转派方 ∩ 目标人 ∩ 企业策略”权限交集、生成全局委派 ID、路由投递（`Hub 005`、`Hub 002`） |
| 进度、交付与验收 | 裁剪出站内容仅含授权摘要/证据引用/缺口、幂等去重、发起方审阅验收/返工、验收版本锁拦截迟到回执 | 维护协作状态账本、转发交付与验收事件、防止非发起方代为验收（`Hub 005`） |
| 撤权中断与离线交接 | 接收撤权事件即刻取消本地排队/在途任务、标记未知副作用待核实、持续上报最小业务交接清单、接任人拉取清单续办 | 广播成员停权/移出项目/离职事件、托管最小业务清单、统筹离职任务与原 Bot 交接编排（`Hub 005`、`Hub 002`、`Hub 008`） |

### 2.3 主仓模块职责

| 模块（拟新增/扩展位置） | 职责 | 输入 | 输出 |
| --- | --- | --- | --- |
| 协作契约模块（`enterprise-collaboration.ts`） | 定义目录、企业频道、委派/转派、进度/交付、验收、撤权、最小清单数据结构与能力位 | JSON 载荷 | 强类型校验对象与错误码 |
| Hub 协作同步网关（`enterprise-hub-collab-client.ts`） | 封装与 `Hub 005` 的版本化 HTTP/事件通信、能力协商、游标增量拉取与出站重试 | 本地业务动作 / Hub 事件 | 持久化入站事件 / 出站确认 |
| 企业频道适配层（`enterprise-channel-service.ts`，协同 `channel-service.ts`） | 管理企业频道本地投影、成员角色映射、断线游标补齐、禁触发他人 Bot 守卫 | Hub 频道事件 / 用户消息 | 本地 `Channel`/`ChannelMessage` 投影与 SSE 广播 |
| 委派与转派编排服务（`outcome-delegation-service.ts`） | 处理委派创建、幂等入站、接收方承接/缩窄/拒绝、保源转派校验、本地 `OutcomeWorkItem` 联动 | 委派指令 / 接收方裁决 / 撤权通知 | 委派状态迁移、本地执行任务或安全中断 |
| 隐私裁剪与最小清单服务（`outcome-handover-manifest-service.ts`） | 裁剪交付摘要并过滤私密字段；首次委派起组装并增量同步最小业务交接清单 | `Outcome`、`OutcomeReview`、`OutcomeEvidence`、委派子项 | 脱敏交付包、最小业务清单 Outbox 记录 |
| 执行中断守卫（`apps/worker/src/queue-dispatch.ts`、`runtime-dispatch.ts`） | 派发前与运行中复核委派权限水位与 Bot 状态，撤权时立即取消排队与在途运行并检测未知外部副作用 | `Run` / `OutcomeWorkItem` / 撤权信号 | 取消执行或置为 `needs_verification` |

---

<a id="s3"></a>
## 3. 核心组件、数据模型与关键数据流

<a id="s3-1"></a>
### 3.1 企业目录与跨员工企业频道（覆盖需求 1）

- **数据结构扩展**：
  - `ChannelKind` 扩展 `enterprise_channel`（或通过独立的 `EnterpriseChannelBinding` 关联 `Channel`，保持个人空间既有 `bot_dm`/`agent_dm`/`group`/`external_dm` 行为零变化）。
  - 新增 `EnterpriseChannelBinding`：`channelId`、`hubChannelId`（唯一）、`projectId`、`lastSyncedSequence`（BigInt 游标）、`memberRole`（`member` / `project_owner` / `guest`）、`permissions`（JSON，例如 `canDelegate`、`canForward`）。
  - 企业频道内消息写入 `ChannelMessage` 时，在 `metadata` 记录 `hubMessageId`、`senderUserId`、`senderDisplayName`、`hubSequence`，并以 `(channelId, clientId)` 复用现有唯一索引实现幂等去重；**绝不**将远端同事映射为本地 `Bot`，也不为企业频道自动创建 `ChannelRound` 去触发他人机器人。
- **关键数据流**：
  1. 客户端打开目录或频道时，通过员工实例代理向 `Hub 005` 拉取当前用户可见目录/频道，客户端不直连内部跨实例地址。
  2. 断线重连后，`enterprise-channel-service.ts` 携带 `lastSyncedSequence` 向 `Hub 005` 拉取增量消息与成员变更，按序入库并通过 `apps/server/src/event-stream.ts` 推送到客户端。
  3. 访客角色在服务端依据 `EnterpriseChannelBinding.permissions` 强制校验，拦截目录广域查询和转委派 API。

<a id="s3-2"></a>
### 3.2 委派发起、接收方裁决与保源转派（覆盖需求 2）

- **数据模型设计（`packages/db/prisma/schema.prisma` 新增）**：
  - `EnterpriseDelegation`（同时支持作为发起方出站委派记录 `direction = outbound` 与接收方入站承接记录 `direction = inbound`）：

| 字段 | 类型 | 必填 | 说明与约束 |
| --- | --- | --- | --- |
| `id` | UUID | 是 | 本地主键 |
| `hubDelegationId` | String | 是 | Hub 全局唯一委派 ID，`(direction, hubDelegationId)` 唯一 |
| `direction` | Enum (`outbound` / `inbound`) | 是 | 发起方视角或接收方视角 |
| `outcomeId` | UUID | 否 | 发起方关联的本地 `Outcome.id`；接收方承接后关联本地影子/承接 `Outcome.id` |
| `workItemId` | UUID | 否 | 发起方关联的 `OutcomeWorkItem.id`（新增 `executorType = remote_delegation` 或挂载关联记录） |
| `contractRevisionId` | UUID | 否 | 发起方创建委派时锁定的 `OutcomeContractRevision.id` |
| `originInitiatorUserId` | String | 是 | **原始发起人 ID**，创建后不可变 |
| `originOutcomeRef` | String | 是 | 原始企业目标全局引用，创建后不可变 |
| `originScopeCeiling` | Json | 是 | 原始授权范围上限（项目/资料范围/禁止项），转派仅可收缩不可放大 |
| `parentDelegationId` | String | 否 | 若为转派，指向上游 `hubDelegationId` |
| `senderUserId` | String | 是 | 当前这一跳的委派发送方 |
| `assigneeUserId` | String | 是 | 当前这一跳的接收方 |
| `costCenterOrProject` | String | 是 | 承担部门/项目标识（不含模型单价或预算） |
| `purpose` / `scope` / `expectedDeliverable` / `acceptanceCriteria` | Json/String | 是 | 委派用途、当前有效交集范围、预期成果、验收标准 |
| `dueAt` | DateTime | 否 | 期望截止期限 |
| `status` | Enum | 是 | 状态机见下文 |
| `acceptanceLockVersion` | Int | 是 | 默认 `0`；发起方验收通过后递增并锁定，阻断迟到回执覆写 |
| `idempotencyKey` | String | 是 | 唯一幂等键，防重复创建 |
| `revocationReason` | String | 否 | 撤权/移出项目/停权中断原因 |

- **委派状态流转**：

| 状态 | 含义 | 进入条件 | 退出条件 |
| --- | --- | --- | --- |
| `pending_acceptance` | 已投递接收方，待裁决 | Hub 校验权限交集并投递入站 | 接收方确认承接、缩窄承接、拒绝，或发起方取消/撤权 |
| `accepted` | 接收方已确认范围，尚未开始执行 | 接收方手动承接、缩窄承接，或满足 Hub 005 核验的低风险自动接受规则 | 本地启动受控执行、发起保源转派，或撤权中断 |
| `in_progress` | 接收方在自身受控环境执行中 | 接收方选定自有 Bot 启动本地执行 | 提交交付、阻塞暂停、撤权中断、或待核实中断 |
| `paused_policy` | 因模型不可用/Hub 失联暂停 | Hub 失联、企业策略不可确认或模型预算暂停 | 策略恢复后人工继续，或取消/撤权 |
| `delivered` | 已提交脱敏交付，待发起方验收 | 接收方确认裁剪后的摘要与证据引用上送 | 发起方验收通过进入 `verified_accepted`，或退回进入 `rework_requested` |
| `rework_requested` | 发起方要求返工 | 发起方审阅不通过并给出返工理由 | 接收方再次确认并进入 `in_progress`，或取消/撤权 |
| `verified_accepted` | 发起方已验收锁定（终态） | 发起方确认验收通过，`acceptanceLockVersion + 1` | 终态（迟到回执仅记录只读提示，不可回退或覆写） |
| `rejected` / `cancelled` | 拒绝或主动取消（终态） | 接收方拒绝或发起方验收前取消 | 终态 |
| `revoked_aborted` | 撤权/停权/移出项目强制中断 | 收到 Hub 撤权通知或本地校验权限失效 | 终态（若含未知外部副作用则同步标示 `needs_verification`） |

- **转派保源规则**：接收方在 `accepted`/`in_progress` 状态下发起转派时，服务端强制从上游入站记录拷贝 `originInitiatorUserId`、`originOutcomeRef` 与 `originScopeCeiling`，拒绝客户端覆盖；子转派的 `scope` 必须为上游 `scope` 的子集，最终由 `Hub 005` 做四方权限交集裁决并返回批准结果，否则拒绝创建。

<a id="s3-3"></a>
### 3.3 进度同步、隐私裁剪交付与幂等去重（覆盖需求 3）

- **本地隔离执行**：接收方承接后，仅在接收方实例内创建本地执行工作项并指定**接收方本人名下处于 `active` 状态的自有 Bot**执行；该执行自动继承 `017.2` 企业模型策略（全链路走 Hub 统一模型，不透出模型名或费用，仅计入接收方本人在当前企业的只读 Token 用量）。
- **出站隐私裁剪器（Outbound Sanitizer）**：
  - 允许出站字段白名单：`delegationId`、`deliveryVersion`、`summaryText`（接收方确认的成果摘要）、`authorizedEvidenceRefs`（经显式勾选授权的证据引用与哈希，不含本地磁盘私有路径）、`uncoveredGaps`（未覆盖项与缺口说明）、`progressMilestone`。
  - 强制禁止出站：任何 `Conversation`/`Message` 私聊内容、`MemoryFact` 私人记忆、`ProcessSecret`、`BitwardenReadApproval`、浏览器登录态、未获显式授权的本地原件以及模型原始思维链。
- **幂等收件表（`EnterpriseCollabInboxEvent`）**：以 `hubEventId`（唯一索引）记录已处理的委派投递、进度心跳、交付回执、验收结论与撤权指令；重复事件直接返回成功确认，不再触发状态机迁移或创建重复 `OutcomeWorkItem`。

<a id="s3-4"></a>
### 3.4 发起方验收、返工与迟到回执保护（覆盖需求 4）

- **复用现有验收主干**：交付到达发起方实例后，写入关联 `OutcomeOutput`（`dedupeKey = "delegation:<hubDelegationId>:v<deliveryVersion>"`）与 `OutcomeEvidence`（`sourceType = "enterprise_delegation"`、`credibility` 保持客观分级，不伪装成确定性核验），并通过 `apps/server/src/services/outcome-review-service.ts` 与 `outcome-inbox-service.ts` 触发发起方审阅。
- **验收主体校验**：仅当前企业 Outcome 的有效发起方（或经 `Hub 005` 正式确认的业务接任人）可调用验收/返工接口；接收方、转派方及频道成员均被拦截。
- **返工闭环**：发起方点击“需返工”时，追加一条 `OutcomeReview`（`result = FAIL`，含返工说明）并递增 `reworkRound`，向 `Hub 005` 发出返工指令，历史交付版本与证据保持只读不可删改。
- **迟到回执版本守卫**：发起方验收通过时，在数据库事务内将 `EnterpriseDelegation.status` 置为 `verified_accepted` 并递增 `acceptanceLockVersion`；此后任何到达的旧版本进度/交付回执，因 `status === verified_accepted` 或版本号落后，一律拒绝更新交付结果与 `OutcomeReview`，仅写入只读 `late_receipt_notice` 供发起方知悉。

<a id="s3-5"></a>
### 3.5 撤权实时中断与最小业务交接清单同步（覆盖需求 5）

- **撤权实时中断**：
  - `enterprise-hub-collab-client.ts` 订阅或轮询 `Hub 005` / `Hub 002` 的成员撤权、移出项目、停权与离职事件，同时在 `apps/worker/src/queue-dispatch.ts` 和 `runtime-dispatch.ts` 派发每个企业协作子任务前校验本地权限与委派有效状态。
  - 一旦命中撤权：事务性将关联委派标记为 `revoked_aborted`，立刻取消排队任务并向正在运行的 `apps/computer` 任务下发中止信号；若该任务存在未确认外部副作用记录（如外发草稿/外部写入状态未决），标记 `needsVerification = true`，禁止自动重放并写入待核实清单。
- **最小业务交接清单（`OutcomeHandoverManifest` + 持久化 Outbox）**：
  - **触发时机**：当某企业 Outcome **首次建立跨员工委派**时激活清单同步，此后在委派范围确认、交付提交、返工、阻塞/待核实中断、验收锁定或负责人变更时增量更新。
  - **排除边界**：处于草稿态或从未发起企业委派的纯个人目标**不生成、不上送**清单；清单正文严格仅含 `outcomeRef`、`title`、`goalSummary`、`acceptanceCriteriaSnapshot`、`openWorkItems`、`activeDelegations`（含各跳责任人与状态）、`authorizedEvidenceRefs`、`materialGaps` 与 `pendingVerificationItems`，严禁包含私聊、私人记忆、凭据或个人模型信息。
  - **离线与离职续办**：原负责人或执行人离职/实例离线时，新业务接任人经 `Hub 005` 鉴权后，在其自身企业员工实例拉取该最小业务清单，自动创建“承接视图/续办 Outcome”（保留原始目标引用与历史责任人标注），无须原实例在线即可继续协调未完子委派与验收。

---

<a id="s4"></a>
## 4. 兼容性与隔离设计

### 4.1 个人空间零侵入

- 通过 `017.1` 提供的空间模式标识（`spaceMode === "personal"` vs `"enterprise"`）做顶层开关：个人空间不注册企业目录/频道路由、不启动 Hub 协作同步循环、数据库新增表与可选字段全部保持默认空值且向后兼容现有 `Outcome`/`Channel` 查询。

<a id="s4-2"></a>
### 4.2 三方版本兼容与能力门禁

扩展 `packages/contracts/src/version-compatibility.ts` 的能力声明集合，新增 `017.3` 强制协作能力位：
- `collab.delegation_origin_chain`（转派保留原始发起人与权限上限）
- `collab.minimal_outbound_sanitizer`（隐私裁剪与最小摘要交付）
- `collab.revocation_abort`（撤权实时中断与迟到回执版本守卫）
- `collab.handover_manifest_sync`（首次委派即同步最小业务清单）

三方兼容处理原则：
- **旧客户端 + 新实例/Hub**：若客户端缺失 `017.2` 模型隐藏能力，已在 `017.1` 门禁被拒入企业空间；若仅缺少 `017.3` 新卡片渲染能力，限制发起新委派/转派，保留只读查看与个人空间兼容。
- **旧员工实例 + 新 Hub**：缺少任一强制安全能力位（如 `collab.delegation_origin_chain` 或 `collab.revocation_abort`）时，Hub 与实例侧均拒绝开放跨员工委派与转派，避免绕过权限交集或撤权中断。
- **新员工实例 + 旧 Hub**：未检测到 `Hub 005` 声明对应协作契约版本时，隐藏企业委派与清单同步入口，不报错阻断其他已兼容企业能力。

<a id="s4-3"></a>
### 4.3 与企业模型锁定及 Bot 离职交接的边界协同

- **与 `017.2`（模型统一供给）协同**：协作委派的本地执行、预审阅及摘要辅助全部走 `017.2` 受控 Hub 模型链路；委派单中的 `costCenterOrProject` 仅表达业务承担归属，绝不暴露模型名称、供应商、单价、企业预算或他人 Token 用量。
- **与 `017.4` / `Hub 008`（Bot 单一所有权与离职直接交接）协同**：
  - 协作委派只面向“企业用户/业务职责”，不直接绑定或暴露对方 Bot 私有控制通道。
  - 员工离职时，`Hub 008` 可将原企业机器人直接移交给指定用户 A（由 `017.4` 剥离前任私聊、私人记忆、凭据与登录态并重置全新会话），同时 `Hub 005` 可将原员工负责的跨人协作任务移交给同一用户 A 或另一业务负责人 B；两条交接链路通过 `outcomeRef` 与最小业务清单衔接，均不读取前任私人上下文，且交接前后审计责任人严格分段追溯。

---

<a id="s5"></a>
## 5. 失败处理与安全恢复

<a id="s5-1"></a>
### 5.1 失败恢复矩阵

| 失败或异常场景 | 安全恢复策略（Fail-Closed） | 禁止行为 |
| --- | --- | --- |
| Hub 不可达或同步令牌过期 | 暂停发出新委派、转派、验收确认及受影响在途协作；本地 Outbox 持久保留待确认事件，恢复后按幂等键续传 | 本地自行放行转派、静默切回个人服务器或使用个人模型 |
| 转派范围试图超越原始发起人上限 | 拦截并提示冲突范围，要求缩窄至有效交集内再提交 | 清空/替换原始发起人或借高权限同事透传敏感原件 |
| 重复投递委派、进度或交付事件 | 依 `EnterpriseCollabInboxEvent.hubEventId` 与 `idempotencyKey` 幂等去重，返回已处理确认 | 生成重复本地工作项、重复消息或重复审阅记录 |
| 验收通过后收到迟到进度/交付回执 | 比对 `acceptanceLockVersion` 与 `verified_accepted` 终态，拒绝修改已验收结果与证据，仅发只读提示 | 覆盖已验收结论、回退 Outcome 状态 |
| 撤权、移出项目或员工停权/离职 | 立即将关联委派置为 `revoked_aborted`，取消排队与在途运行，拒收新交付与验收 | 沿用旧令牌跑完排队任务或允许已撤权成员完成验收 |
| 中断时外部副作用结果未知（如外发邮件/写外部系统） | 标记 `needsVerification = true`，暂停自动重放并在最小清单中显式提示待核实 | 自动重放外部动作或默认判定交付成功 |
| 最小业务清单同步失败（网络抖动） | 写入本地持久化 Outbox 退避重试，并在 UI 标示“清单待同步”提示负责人 | 静默丢弃更新或把个人草稿/私聊拼入清单 |
| 原负责人实例彻底离线导致无法实时响应 | 新接任人凭 `Hub 005` 托管的最小业务清单直接建档续办，未确认外部动作保持待核实 | 阻塞整个项目等待离线实例恢复，或尝试恢复前任旧备份获取控制权 |

### 5.2 错误响应约定

服务端协作相关 API 延续 `packages/contracts` 的 `ApiError` 结构，统一提供稳定错误码（如 `enterprise_collab_disabled`、`delegation_scope_exceeded`、`delegation_origin_mismatch`、`delegation_already_accepted`、`delegation_revoked`、`guest_action_forbidden`、`hub_unreachable_fail_closed`），客户端按错误码呈现可执行的中文纠错提示。

---

<a id="s6"></a>
## 6. 正确性不变量与追溯验证映射

### 6.1 核心不变量

1. **单主独占不可越界**：*对于任何*企业目录条目或企业频道成员，系统绝不提供跨用户控制他人 Bot 或读取他人私聊/私人记忆的接口（验证 [需求 1](requirements.md#r1)、[需求 3](requirements.md#r3)）。
2. **原始发起人不可篡改与交集单调收缩**：*对于任何*经过 $k \ge 1$ 跳的转派链，`originInitiatorUserId` 恒等于第 1 跳发起人，且任意一跳的有效范围均为上一跳范围与当前参与方权限的子集（验证 [需求 2](requirements.md#r2)）。
3. **隐私裁剪与模型单源**：*对于任何*离开员工实例的交付或最小清单载荷，均不包含私聊、私人记忆、凭据、未授权原件或个人模型信息，且执行全程仅使用 Hub 统一模型（验证 [需求 1](requirements.md#r1)、[需求 3](requirements.md#r3)、[需求 5](requirements.md#r5)）。
4. **验收单调锁定与撤权优先**：*对于任何*已进入 `verified_accepted` 的委派，迟到回执永不改变验收结果；*对于任何*已触发撤权的委派，排队与在途执行必被阻断且未知副作用不自动重放（验证 [需求 4](requirements.md#r4)、[需求 5](requirements.md#r5)）。

### 6.2 追溯验证映射

| 需求 | 设计章节 | 对应任务 | 验收场景 |
| --- | --- | --- | --- |
| [需求 1](requirements.md#r1) | [§2.1](#s2-1)、[§3.1](#s3-1)、[§4.2](#s4-2) | [1.1](tasks.md#t1-1)、[2.1](tasks.md#t2-1)、[3.1](tasks.md#t3-1) | [S3.1](docs/README.md#s3-1) |
| [需求 2](requirements.md#r2) | [§3.2](#s3-2)、[§4.2](#s4-2)、[§5.1](#s5-1) | [1.2](tasks.md#t1-2)、[2.2](tasks.md#t2-2)、[3.1](tasks.md#t3-1) | [S3.1](docs/README.md#s3-1)、[S3.2](docs/README.md#s3-2) |
| [需求 3](requirements.md#r3) | [§3.3](#s3-3)、[§4.3](#s4-3)、[§5.1](#s5-1) | [1.2](tasks.md#t1-2)、[2.3](tasks.md#t2-3) | [S3.3](docs/README.md#s3-3) |
| [需求 4](requirements.md#r4) | [§3.4](#s3-4)、[§5.1](#s5-1) | [2.4](tasks.md#t2-4)、[3.2](tasks.md#t3-2) | [S3.4](docs/README.md#s3-4) |
| [需求 5](requirements.md#r5) | [§3.5](#s3-5)、[§4.3](#s4-3)、[§5.1](#s5-1) | [2.5](tasks.md#t2-5)、[3.2](tasks.md#t3-2)、[3.3](tasks.md#t3-3) | [S3.5](docs/README.md#s3-5)、[S3.6](docs/README.md#s3-6) |

---

<a id="s7"></a>
## 7. 风险与未决项

### 7.1 主要风险

- **单部署默认假设渗透面广**：`apps/server/src/routes/outcome-owner.ts`、`outcome-service.ts` 与 `channel-service.ts` 中多处假设“单用户 + 全本地 Bot”，改造时需避免企业频道误触发本地 `ChannelRound` 或把远端交付混入个人私有库。
- **并发状态竞争**：发起方验收锁定与接收方交付回执、撤权广播与本地任务启动之间存在天然并发窗口，必须在数据库事务与 Worker 派发前双重加锁校验。
- **隐私泄露隐蔽通道**：除文本正文外，附件路径、工具调用错误堆栈和日志摘要也可能泄露本地私密信息，出站裁剪器需采用白名单建模而非黑名单过滤。

### 7.2 未决项（待双仓与业务联合确认，本规格不擅定）

1. **多跳转派深度上限与审批策略**：是否限制最大转派跳数（如 2 跳或 3 跳）及特定敏感部门转派是否需额外上级审批（由 `Hub 005` / `Hub 002` 策略定义）。
2. **授权证据引用的存储与访问期限**：大附件/脱敏文件摘要是采用短时签名引用还是由 Hub 统一托管，及其归档留存周期（待 `Hub 005` / `Hub 004` 对齐）。
3. **访客细粒度可见范围**：外部访客在项目频道与 Outcome 验收视图中的可见历史回溯起点与评论权限细则（待 `Hub 002` / `Hub 005` 确认）。
4. **最小业务清单的人工确认频次**：除首次建立委派必须经负责人确认外，后续状态推进是默认按脱敏白名单自动增量同步，还是在敏感范围变更时再次弹窗确认（待产品与 `Hub 005` 联审确定）。
5. **频道历史在员工离职后的追溯展示口径**：离职成员在既有企业频道中的历史发言与委派记录展示标识（真实姓名/已离职标记/脱敏别名）及保留时长（待 `Hub 005` / `Hub 008` 确定）。

<a id="planned-modules"></a>
## 拟新增模块与现有目录

下表区分工作树中已有的目录与本规格建议新增的文件。实际划分可在实现时调整，任务清单按文件名引用。

| 已有目录 | 拟新增文件 |
| --- | --- |
| `apps/server/src/services` | `enterprise-channel-service.ts` |
| `apps/server/src/services` | `enterprise-hub-collab-client.ts` |
| `apps/server/src/services` | `outcome-delegation-service.ts` |
| `apps/server/src/services` | `outcome-handover-manifest-service.ts` |
| `packages/contracts/src` | `enterprise-collaboration.ts` |
