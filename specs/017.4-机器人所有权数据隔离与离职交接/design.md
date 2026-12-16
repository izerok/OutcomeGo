# 设计文档 - 机器人所有权、数据隔离与离职交接（017.4）

状态：Draft

[概述](README.md) · [需求](requirements.md) · [任务清单](tasks.md) · [验收场景](docs/README.md) · [父级设计 §3.4](../017-企业空间接入与协作/design.md#s3-4)

## 1. 概述

### 1.1 目标

1. 在不破坏个人独立部署体验的前提下，为主仓企业员工实例建立可强校验的 Bot 单一所有权与世代号（`ownershipEpoch`）机制。
2. 设计支持“正常离职预指定”与“突然停权后确认离职”的原 Bot 跨员工实例原子直接交接方案，保留原 `Bot.id`、角色配置与获准业务知识，零共同控制期。
3. 建立覆盖 PostgreSQL、`BotAgentStore`（SQLite）、浏览器权威快照（`BrowserProfileAuthority`）及进程密钥的纵深隐私隔离与清场链路，确保前任私人内容不可达、不可检索、不可通过旧端或旧备份复活。
4. 将 Bot 所有权交接与 `Hub 005` 协作/Outcome 任务验收解耦，确保失败可保全、重试可幂等、历史责任可独立追溯。

### 1.2 覆盖需求

- [需求 1：Bot 单一所有权、世代校验与个人空间边界](requirements.md#r1)
- [需求 2：撤权冻结与非离职权限变更保护](requirements.md#r2)
- [需求 3：前任会话、记忆快照与凭据的隐私分层与彻底隔离](requirements.md#r3)
- [需求 4：离职原 Bot 原子直接交接与任务验收独立](requirements.md#r4)
- [需求 5：交接失败保全、幂等恢复与防旧端/旧备份复活](requirements.md#r5)

### 1.3 技术约束与代码复用盘点

- **技术栈**：PostgreSQL + Prisma（`packages/db`）、Bun + Effect/HTTP 服务（`apps/server`、`apps/worker`）、Computer 运行时与 SQLite `BotAgentStore`（`apps/computer`）、共享契约与消息编排（`packages/contracts`、`packages/messaging`）。
- **双仓边界**：仅通过公开、版本化业务契约与 `Hub 008`、`Hub 005`、`Hub 002` 对接；不直连 Hub 数据库，不引入 Hub 私有包，不暴露企业模型配置能力给员工端。
- **主仓现有代码复用与差距基线**：

| 领域 | 现有可复用代码（真实路径） | 现状差距（本规格需补齐） |
| --- | --- | --- |
| Bot 身份与生命周期 | `packages/db/prisma/schema.prisma`（`Bot`、`BotIdentityRevision`、`RetiredAgent`）、`apps/server/src/services/bot-service.ts`、`apps/server/src/services/bot-identity.ts`、`packages/messaging/src/agent-lifecycle.ts`（`lockAgentLifecycle`） | 缺少 `ownerUserId`、`spaceType`/`enterpriseId`、`ownershipEpoch`、`enterpriseLifecycleStatus`；缺少 `frozen`/`handover_pending`/`transferred` 状态机与 `BotHandoverRecord`；`BotIdentityRevision` 无责任人与世代标记 |
| 鉴权与执行入口 | `apps/server/src/api-auth.ts`、`apps/server/src/routes/bot.ts`、`apps/server/src/services/run-service.ts`、`apps/worker/src/worker.ts`、`packages/messaging/src/routines.ts` | 单部署信任假设，未按 `ownerUserId + ownershipEpoch + lifecycleStatus` 校验；冻结态未统一熔断 API、Worker 调度与 `Routine` |
| 记忆与快照 | `packages/db/prisma/schema.prisma`（`MemoryFact`、`BotMemorySnapshot`、`BotMemoryCuration`）、`packages/messaging/src/memory-curation.ts`、`packages/messaging/src/agent-data.ts` | `MemoryFact` 仅有 `scope(agent/user)` 与 `tier`，未强制区分获准业务知识与前任私人记忆；`BotMemorySnapshot` 整包保存无世代隔离，旧快照回滚会泄漏前任记忆 |
| 会话与运行态 | `apps/computer/src/bot-agent-store.ts`、`apps/computer/src/agent-process.ts`、`apps/computer/src/runtime/session-path.ts`、`packages/messaging/src/retired-agent-cleanup.ts`（`cleanupRetiredAgent`） | `cleanupRetiredAgent` 仅用于删除/归档 Bot，需扩展支持交接冻结中止与 `transferred` 后源侧运行态清场而不删历史审计/Outcome |
| 凭据与外部绑定 | `apps/server/src/services/process-secrets.ts`、`packages/db/prisma/schema.prisma`（`ProcessSecret`、`BitwardenReadApproval`、`ComputerNetworkPolicyApproval`、`ExternalMessagingBinding`、`ExternalOutboundDelivery`）、`apps/computer/src/browser/profile-authority.ts` | `processEnvironment` 默认混入 `personal`/`plugin:*`/`bot:<id>` 密钥；`BrowserProfileAuthority` 与 `~/.pki/nssdb` 为计算机级共享；撤权未批量吊销审批租约与外发绑定；缺少 `uncertain` 外部副作用交接挂起机制 |
| 任务与验收 | `packages/db/prisma/schema.prisma`（`Outcome`、`OutcomeWorkItem`、`OutcomeReview`、`OutcomeEvidence`、`Event`、`IdempotencyRecord`）、`apps/server/src/services/outcome-service.ts` | `Outcome.botId` 为 `onDelete: Cascade` 且 `ownerId @default("local")`，与 Bot 生命周期耦合过紧；缺少按世代与责任人分段追溯 |
| 协议与版本兼容 | `packages/contracts/src/version-compatibility.ts`、`packages/contracts/src/service-protocol.ts`、`packages/contracts/src/bot-recipe.ts` | 缺少交接包 Schema、权威所有权校验协议及企业强制能力标识（防旧端绕过归属校验） |

---

<a id="s2"></a>
## 2. 架构与双仓职责

### 2.1 系统拓扑与核心数据流

```mermaid
flowchart TB
    Hub["OutcomeGo Hub（Hub 002 停权 / Hub 008 交接权威账本 / Hub 005 协作与任务交接）"]

    subgraph SrcInst["前任员工企业实例（源实例）"]
        SrcGuard["OwnershipGuard & LifecycleLock"]
        SrcSanitize["PrivacyClassifier & HandoverExporter"]
        SrcCleanup["SourceRevoker & RuntimeCleaner"]
        SrcDB["PostgreSQL（Bot / Memory / Outcome / Event）"]
        SrcComp["Computer（BotAgentStore / Browser / Shell）"]
    end

    subgraph DstInst["接任员工企业实例（目标实例）"]
        DstGuard["OwnershipGuard & CapabilityGate"]
        DstImport["HandoverImporter & FreshSessionInit"]
        DstDB["PostgreSQL（同 Bot.id, epoch+1）"]
        DstComp["Computer（隔离运行态 & 新会话）"]
    end

    Hub -->|1. 停权/撤权 & 交接指令 handoverId| SrcGuard
    SrcGuard --> SrcCleanup
    SrcCleanup -->|中止 Turn/Shell/审批/外部绑定| SrcComp
    SrcGuard --> SrcSanitize
    SrcSanitize -->|读取脱私业务数据| SrcDB
    SrcSanitize -->|2. 加密脱私交接包 + 摘要 + 未核实副作用清单| Hub
    Hub -->|3. 投递交接包 + 预期新 epoch| DstImport
    DstImport -->|写入暂存并建全新会话/基线快照| DstDB
    DstImport -->|初始化空 AgentStore| DstComp
    DstImport -->|4. 目标就绪回执| Hub
    Hub -->|5. 权威确权 epoch+1 落账| DstGuard
    Hub -->|6. 源侧终态通知 transferred| SrcCleanup
    SrcCleanup -->|置 transferred + 墓碑防复活 + 清理源运行态| SrcDB
    SrcDB -.->|独立保留历史 Outcome 与审计，关联 Hub 005| Hub
```

### 2.2 双仓职责矩阵

| 职责项 | OutcomeGo 主仓（本规格） | Hub 侧（仅按编号引用） |
| --- | --- | --- |
| 日常所有权与停权执行 | 校验 `ownerUserId` 与 `ownershipEpoch`；执行 `frozen` 锁定、中止运行、吊销本地审批与暂停定时任务 | 维护组织成员状态、触发调岗/临时停权/离职事件（`Hub 002`） |
| 交接裁决与权威账本 | 执行本地脱私导出、目标实例原子导入、源侧终态化与防复活拦截 | 管理员指定唯一有效接任人、校验接任人资格、维护权威 `(botId, ownerUserId, ownershipEpoch, status)` 与交接审计（`Hub 008`） |
| 业务任务与验收衔接 | 保留源侧历史 `Outcome`/验收记录不被 Bot 清理级联破坏；新 Bot 不自动继承旧验收权；同步未核实外部副作用提示 | 托管跨员工协作最小交接记录、独立指定任务接任人与验收责任人（`Hub 005`、`Hub 008`） |
| 模型与用量红线 | 交接清洗个人模型覆盖字段；全链路走 Hub 统一模型；员工端仅展示本人当前企业只读 Token 用量 | 企业模型统一供给与按实际所有者计账（`Hub 003`、`Hub 001`） |

<a id="s2-3"></a>
### 2.3 关键流程

#### 2.3.1 调岗/临时停权与撤权冻结流

1. 源实例收到 `Hub 002`/`Hub 008` 停权或权限收窄事件后，通过 `lockAgentLifecycle(tx, botId)` 串行锁定目标 Bot。
2. 若为调岗/临时停权/移出项目：按范围收窄授权或将 `enterpriseLifecycleStatus` 置为 `frozen`，**保持 `ownerUserId` 与 `ownershipEpoch` 不变**。
3. 同步执行本地撤权动作：取消活跃运行 turn、停止后台 shell、断开屏幕流、暂停全部关联 `Routine`、停用 `ExternalMessagingBinding`、撤销未消费的 `BitwardenReadApproval` 与 `ComputerNetworkPolicyApproval`，并将 `uncertain` 外部出站交付标记为待核实。
4. 个人空间 Bot（`spaceType = "personal"`）不接收、不响应任何企业冻结或交接事件。

#### 2.3.2 离职原 Bot 原子直接交接流（正常离职预指定 / 突然停权确认离职）

1. **离职前/预指定阶段**：管理员在 `Hub 008` 预指定接任人期间，主仓源实例仍保持前任独占，接任人实例无权访问或提前拉取该 Bot。
2. **撤权与进入 `handover_pending`**：离职生效（或突然停权后确认离职）时，`Hub 008` 下发带唯一 `handoverId`、目标接任人 ID 与预期 `targetEpoch = sourceEpoch + 1` 的交接指令。源实例先完成 §2.3.1 撤权排空（若已因突然停权处于 `frozen`，直接校验已撤权排空，无需前任在线），再在事务内切换为 `handover_pending`。
3. **隐私分级校验与脱私导出**：`HandoverExporter` 扫描业务配置、技能与记忆；若检测到无法可靠剥离的私人内容混合（如未分级且强制策略要求人工裁决，或扫描异常），立即中止导出、回退 `frozen` 并回报 `Hub 008` 原因。通过后生成带 SHA-256 校验和的脱私交接包（剔除全部前任私人上下文与个人模型覆盖字段）。
4. **目标实例暂存导入（未激活）**：接任人实例校验 `handoverId` 幂等键、目标用户为本实例有效所有者及企业模型强制策略后，以相同 `Bot.id`、`status = "provisioning"`、`enterpriseLifecycleStatus = "handover_pending"`、`ownershipEpoch = targetEpoch` 写入业务档案、`SavedSkill`、脱私业务 `MemoryFact`（重打 `ownershipEpoch = targetEpoch`）、暂停态 `Routine`、全新 `Conversation`/`bot_dm` 频道与新基线 `BotMemorySnapshot`，并初始化空 `BotAgentStore`。此时目标端尚不对接任人可见或可对话。
5. **Hub 权威确权与双侧收敛**：目标实例上报“导入就绪”回执。冻结撤权不递增所有权版本。Hub 重新核对尝试标识、原所有者、源版本和接任资格。已取消的尝试不得重用，改派须换用新的 `handoverId`。核对通过后，`Hub 008` 原子切换权威归属为 `(targetOwnerUserId, targetEpoch)` 并回发确权凭证。
   - 目标实例凭确权凭证将 Bot 激活为 `active`，接任人在全新会话中独占使用原 Bot。
   - 源实例收到确权通知后将原 Bot 永久置为 `transferred`，写入防复活墓碑记录，并经异步耐用队列彻底清场源侧运行态与 `BotAgentStore`（保留脱敏审计与独立 `Outcome` 记录）。

#### 2.3.3 与 Outcome 任务验收的解耦流

1. 源实例历史或进行中的 `Outcome` 通过稳定主体标识（`ownerUserId`、`enterpriseId`）管理，解除 `Outcome.botId` 删除级联对历史任务与验收证据的破坏风险。
2. `Hub 008` 触发 Bot 交接时，源实例仅上报该 Bot 关联的未完工作项引用与未核实外部副作用清单给 `Hub 005`/`Hub 008`；是否将对应 `Outcome` 移交给 Bot 接任人或另一业务接任人，由 `Hub 005` 独立决策。
3. 接任人获得原 Bot 后，若其未被 `Hub 005` 授权为原 `Outcome` 负责人或验收人，不得直接对前任遗留 `Outcome` 执行验收签字；若其被授权承接，则通过 `Hub 005` 最小交接记录新建或绑定本实例承接项。

---

<a id="s3"></a>
## 3. 组件、数据结构与接口契约

### 3.1 核心组件

覆盖需求：1、2、3、4、5

- **所有权与能力守卫（`OwnershipGuard`）**：落位于 `bot-ownership-guard.ts` 与 `apps/server/src/api-auth.ts`，统一拦截 API、WebSocket、Worker 与外部消息回调，核验 `spaceType`、`ownerUserId`、`ownershipEpoch` 及非冻结态。
- **撤权与运行态清场器（`BotRevocationService`）**：落位于 `bot-revocation-service.ts` 并复用 `packages/messaging/src/retired-agent-cleanup.ts`，负责停权/交接前立即中止运行、吊销审批、暂停定时任务与外部绑定，以及确权后源侧异步彻底清场。
- **隐私分级与脱私导出器（`BotHandoverExporter`）**：落位于 `bot-handover-exporter.ts`，结合 `packages/messaging/src/memory-curation.ts` 与 `packages/messaging/src/agent-data.ts` 执行记忆分级过滤、凭据/模型覆盖清洗、未核实外部副作用检测与脱私交接包打包。
- **目标侧原子导入器（`BotHandoverImporter`）**：落位于 `bot-handover-importer.ts`，校验包完整性与 `handoverId` 幂等性，保持原 `Bot.id` 写入目标实例、新建会话与基线记忆快照，并在确权前保持隔离不可用。
- **防复活启动校验器（`OwnershipReconciler`）**：落位于 `apps/server/src/services/startup-recovery.ts` 扩展模块，在实例启动、重连 Hub 或检测到数据库还原信号时，核对本地全部企业 Bot 与 `Hub 008` 权威归属，自动失效落后世代 Bot。

<a id="s3-2"></a>
### 3.2 数据结构增量

覆盖需求：1、2、3、4、5

#### 3.2.1 `Bot` 模型增量（`packages/db/prisma/schema.prisma`）

| 字段 | 类型 | 必填 | 说明 | 约束 |
| --- | --- | --- | --- | --- |
| `spaceType` | `WorkspaceSpaceType` (`personal` \| `enterprise`) | 是 | 标识个人空间或企业空间 Bot | 默认 `personal`，兼容历史个人数据 |
| `enterpriseId` | `String?` | 否 | 所属企业标识 | `spaceType = enterprise` 时必填 |
| `ownerUserId` | `String?` | 否 | 当前唯一所有者企业用户 ID | 企业态必填；任意时刻单一值 |
| `ownershipEpoch` | `Int` | 是 | 所有权世代号，每次合法交接递增 `1` | 默认 `1`，单调递增 |
| `enterpriseLifecycleStatus` | `EnterpriseBotLifecycleStatus` | 是 | `active` \| `frozen` \| `handover_pending` \| `transferred` | 默认 `active` |
| `frozenReason` | `String?` | 否 | 冻结/保全原因码（如 `suspended`、`no_assignee`、`privacy_separation_failed`） | `frozen` 时记录 |
| `activeHandoverId` | `String?` (`@db.Uuid`) | 否 | 当前进行中的交接指令 ID | `handover_pending` 时必填 |
| `transferredAt` | `DateTime?` | 否 | 源侧交接终态时间 | `transferred` 时只写一次 |

#### 3.2.2 隐私分级与世代字段增量

| 模型 | 新增/调整字段 | 说明与约束 |
| --- | --- | --- |
| `MemoryFact` | `visibilityClass` (`personal_private` \| `business_approved`)、`ownershipEpoch Int @default(1)`、`ownerUserId String?` | 默认 `personal_private`（保守默认不随交接迁出）；检索与提示词组装严格按 `Bot.ownershipEpoch` 过滤 |
| `BotMemorySnapshot` | `ownershipEpoch Int @default(1)`、`actorUserId String?` | 快照列表与回滚仅允许访问等于当前 `Bot.ownershipEpoch` 的快照，阻断跨世代回滚 |
| `BotIdentityRevision` | `ownershipEpoch Int @default(1)`、`actorUserId String?` | 交接仅迁出确认后的当前业务指令基线，不迁出前任修订历史；审计追溯保留原 `actorUserId` |
| `BotHandoverRecord`（新增） | `handoverId @id`、`botId`、`direction(export\|import)`、`sourceOwnerUserId`、`targetOwnerUserId`、`sourceEpoch`、`targetEpoch`、`status`、`bundleSha256`、`uncertainSideEffects Json`、`failureReason`、`createdAt`、`completedAt` | 持久化交接状态机、幂等追踪与失败回退依据 |
| `RetiredAgent`（扩展） | `reason` (`archived` \| `transferred`)、`transferredEpoch Int?` | 复用耐用墓碑表，确权后即使本地事件日志截断也可阻止源侧复活与重复激活 |
| `Outcome`（调整） | `botId` 外键改为 `onDelete: SetNull`；补充 `ownerUserId`、`enterpriseId`、`handoverAuditRef` | 解除 Bot 清理对历史 Outcome/验收记录的级联删除，保留独立任务归属与追溯 |

<a id="s3-3"></a>
### 3.3 接口契约（主仓与 Hub 逻辑边界）

覆盖需求：1、2、3、4、5（仅定义主仓契约模型，具体传输路径由 `packages/contracts` 统一版本化）

#### 3.3.1 权威所有权与冻结校验契约（`Hub 008` / `Hub 002`）

- 类型：RPC / HTTP + 推送事件（`bot-ownership.ts` 新增）
- 输入：`{ enterpriseId, instanceId, bots: [{ botId, localOwnerUserId, localEpoch, localLifecycleStatus }] }`
- 输出：`{ authoritative: [{ botId, ownerUserId, ownershipEpoch, lifecycleStatus, revocationRequired, reasonCode }], serverTime }`
- 校验：缺失或网络不可达时返回 `authority_unverified`，主仓对高风险企业操作执行 Fail-Closed 暂停。
- 错误：`authority_unverified`、`ownership_epoch_stale`、`bot_frozen`、`bot_transferred`。

#### 3.3.2 离职交接指令与脱私交接包契约（`Hub 008`）

- 交接指令输入：`{ handoverId, enterpriseId, botId, triggerType: "scheduled_offboarding" | "post_suspension_offboarding", sourceOwnerUserId, targetOwnerUserId, expectedSourceEpoch, targetEpoch, idempotencyKey }`
- 脱私交接包结构（`SanitizedBotHandoverBundle`）：
  - `schemaVersion`、`handoverId`、`botId`（原 UUID）、`targetEpoch`、`bundleSha256`；
  - `profile`：`{ name, title, description, voice, icon, color, namedBy, notificationsEnabled, imageGenerationEnabled, runtimeEngine }`（强制剔除 `inferenceProvider`/`inferenceModel`/`inferenceReasoning`、`draftAllowedRecipients` 与 `defaultDirectory` 本地绝对路径）；
  - `businessInstructions`（经脱私校验的业务角色指令）与 `savedSkills[]`；
  - `businessMemories[]`（仅 `visibilityClass = "business_approved"` 且非 `supersededAt` 的事实）；
  - `pausedRoutines[]`（剔除模型覆盖与旧频道绑定，强制 `enabled: false`）；
  - `uncertainSideEffects[]`（待核实外部副作用摘要，仅含动作类型、时间、外部引用与状态，不含私聊与明文凭据）。
- 校验：导入前强校验 `bundleSha256`、`botId` 一致性、禁含任何私聊/快照/凭据字段、目标实例所属用户等于 `targetOwnerUserId`；任一不符即拒收并回传结构化错误码。

---

<a id="s4"></a>
## 4. 状态机与数据隔离模型

<a id="s4-1"></a>
### 4.1 企业 Bot 生命周期状态机

| 状态 | 含义 | 允许进入来源 | 允许退出去向 | 运行与访问约束 |
| --- | --- | --- | --- | --- |
| `active` | 唯一所有者正常独占 | 创建完成；`frozen` 恢复在职；目标实例 `handover_pending` 获 Hub 确权 | `frozen`、`handover_pending`（仅源侧经撤权锁） | 仅 `(ownerUserId, ownershipEpoch)` 可读写与运行 |
| `frozen` | 暂停执行与访问，归属不变 | `active` 遇临时停权/调岗限权/离职待指定；`handover_pending` 遇分离失败、接任人失效或导出/传输异常回退 | `active`（仅非离职恢复）；`handover_pending`（收到有效交接指令） | 拒绝所有前任控制与自动执行；保全资产不删除、不改 `ownerUserId` |
| `handover_pending` | 源侧已撤权导出中，或目标侧已暂存待 Hub 确权 | 源侧：`active`/`frozen` 收到有效 `handoverId`；目标侧：收到校验通过的交接包 | 源侧：`transferred`（Hub 确权）或 `frozen`（失败回退）；目标侧：`active`（Hub 确权）或清理暂存（失败中止） | 源侧与目标侧均禁止用户对话与执行，保证零共同控制期 |
| `transferred` | 源实例侧交接完成并永久失效 | 源侧 `handover_pending` 收到 Hub 确权，或旧备份恢复校验发现世代落后 | 终态（永不可逆回 `active`） | 永久拒绝访问，触发耐用运行态清场；历史审计与独立 `Outcome` 只读保留 |

<a id="s4-2"></a>
### 4.2 资产分类与隔离处置矩阵

| 资产/存储位置 | 真实代码/表位置 | 交接处置方式 | 目标实例初始化与隔离保证 |
| --- | --- | --- | --- |
| Bot 核心标识与基础档案 | `Bot`（`id`/`name`/`title`/`description`/`icon`/`color`/`voice`） | **保留迁移**（保留原 `Bot.id`） | 写入新 `ownerUserId`、`ownershipEpoch + 1`、`defaultDirectory` 重绑目标实例安全目录 |
| 业务角色指令与技能 | `Bot.instructions`（脱私基线）、`SavedSkill` | **校验后迁移** | 生成目标实例首条新世代 `BotIdentityRevision`（`source = "handover_baseline"`），不迁前任修订历史 |
| 业务记忆 vs 私人记忆 | `MemoryFact`（`visibilityClass`） | **仅迁 `business_approved`** | 剥离全部 `personal_private` 与未分级记忆；迁入事实重置 `ownershipEpoch` 并脱离前任 `turnId` |
| 记忆快照与待提取队列 | `BotMemorySnapshot`、`Bot.pendingMemoryExchanges`、`BotMemoryCuration` | **严禁迁移，源侧清场** | 目标实例基于迁入的业务记忆新建 `seq = 1` 的新世代基线快照，阻断旧快照回滚 |
| 私聊会话与运行上下文 | `Conversation`、`Message`、`ContextSession`、`Channel(bot_dm)`、`BotAgentStore`（`apps/computer/src/bot-agent-store.ts`） | **严禁迁移，源侧清场** | 目标实例新建空白 `Conversation`、`bot_dm`、`ContextSession` 与空 SQLite `BotAgentStore` |
| 进程密钥与审批租约 | `ProcessSecret`（`personal`/`bot:<id>`）、`BitwardenReadApproval`、`ComputerNetworkPolicyApproval` | **严禁迁移，源侧即时失效** | 目标实例零继承；`processEnvironment` 严格禁止读取跨所有者或遗留密钥 |
| 外部消息与自动发信白名单 | `ExternalMessagingBinding`、`ExternalChannelMapping`、`Bot.draftAllowedRecipients`、`Bot.draftingDisabled` | **严禁迁移，源侧停用** | 目标实例清空免审白名单并恢复安全审阅默认；不继承前任外部账号通道 |
| 浏览器登录态与证书 | `BrowserProfileAuthority`（`apps/computer/src/browser/profile-authority.ts`）、`~/.pki/nssdb` | **严禁迁移，物理/实例隔离** | 目标实例运行在接任人独立企业员工实例，严禁复用前任浏览器权威快照或客户端证书 |
| 定时任务 | `Routine` | **脱模后暂停迁移** | 清除模型覆盖与旧频道绑定，强制 `enabled = false`、`pausedAt = now()`，待接任人重授权启用 |
| 模型配置与用量 | `Bot.inferenceProvider/Model/Reasoning`、`Routine.inference*` | **强制清空** | 企业态全链路仅走 Hub 统一模型，员工端仅展示接任人本人在当前企业的只读 Token 用量 |
| 协作目标与验收记录 | `Outcome`、`OutcomeWorkItem`、`OutcomeReview`、`OutcomeEvidence`、`Event` | **独立保全，不随 Bot 迁移** | 源侧取消 `Outcome.botId` 级联删除；任务续办与验收由 `Hub 005` 独立指派，历史审计按 `actorUserId` 分段可查 |

---

<a id="s5"></a>
## 5. 失败处理与兼容性设计

### 5.1 失败恢复矩阵（Fail-Closed）

| 异常/失败场景 | 错误码 | 安全处理与恢复策略 | 禁止行为 |
| --- | --- | --- | --- |
| 无人接任或指定接任人已失效/停权 | `handover_assignee_invalid` | 源侧保持 `frozen` 并保全资产，回报 `Hub 008`；同员工其他有效指定的 Bot 照常推进 | 默认交给管理员、恢复前任权限、复制同名副本冒充 |
| 隐私分离扫描发现未确认混杂内容或扫描失败 | `privacy_separation_uncertain` | 中止导出并回退 `frozen`，保留待交接资产与阻断详情供合规复核 | 放行未脱私内容、降级忽略过滤继续导出 |
| 导出/传输/目标导入超时或进程崩溃 | `handover_transfer_interrupted` | 按 `handoverId` 查询 Hub。结果不明时保留不可见暂存并暂停，不根据超时判定失败。已确权则核验并激活。仅在确认取消且未提交时清理暂存，源侧保持 `frozen` | 在未获 Hub 确权前激活目标 Bot、产生重复 Bot |
| Hub 确权后重复收到相同 `handoverId` 指令 | `handover_already_completed` | 凭 `BotHandoverRecord` 与 `IdempotencyRecord` 返回幂等成功 | 重置新所有者会话、重复递增 `ownershipEpoch` |
| 撤权或交接时存在外部副作用结果不明 | `external_side_effect_uncertain` | 冻结出站重试，标记待有权人员核实并在交接摘要中显式提示 | 交接后自动重发邮件/外部消息或假设成功 |
| 源侧确权后清场失败（Computer 离线） | `source_cleanup_retry_pending` | 保持源侧 DB 为 `transferred`（立即拦截前任访问），通过 `RetiredAgent` 队列后台重试清场直至成功 | 因清场暂未完成而回滚目标侧已确权的新所有者控制权 |
| 交接后前任重开旧客户端、重放旧令牌或恢复旧实例备份 | `ownership_epoch_stale` | 启动恢复与请求前核验 `Hub 008` 权威状态，立即拒绝旧请求并记录审计。只有 Hub 确认归属已转给他人，才将原所有者的旧实例标为 `transferred` 并清理。当前实例收到过期令牌不得清理现有机器人 | 凭本地旧状态恢复前任控制权或允许离线续跑企业 Bot |

### 5.2 三方版本兼容与个人空间兼容矩阵

基于 `packages/contracts/src/version-compatibility.ts` 扩展两项企业强制能力标识：`bot_ownership_guard_v1`（单一所有权与世代校验）和 `enterprise_bot_handover`（脱私离职直接交接）。

| 版本/运行组合 | 兼容处理策略 |
| --- | --- |
| 个人独立部署（无 Hub） | `spaceType = personal` 走既有逻辑，不触发 Hub 权威校验与交接流程，100% 向后兼容 |
| 旧客户端（缺 `bot_ownership_guard_v1`）+ 企业空间 | 拒绝进入企业空间并提示升级（与 `017.1` 准入门禁一致），防止旧端绕过归属或模型隐藏红线 |
| 旧员工实例（支持归属校验但缺 `enterprise_bot_handover`）+ 新 Hub | 日常独占与停权冻结可用；收到离职直接交接指令时明确拒绝并保持 `frozen` 保全，待实例升级后再执行交接 |
| 新员工实例 + 旧 Hub（暂不支持原 Bot 直接交接） | 日常独占与冻结基线照常生效；交接能力关闭，策略无法确认时安全暂停 |

---

<a id="s6"></a>
## 6. 正确性属性与验证映射

### 6.1 核心不变量

1. **单一所有权与零共同控制期**：任意时刻对任意企业 `Bot.id`，至多存在一个 `(ownerUserId, ownershipEpoch)` 处于 `active` 状态；在源侧完成撤权排空并进入 `handover_pending` 前，目标侧绝不可激活。（验证 [需求 1](requirements.md#r1)、[需求 2](requirements.md#r2)、[需求 4](requirements.md#r4)）
2. **前任隐私零可达**：目标实例激活原 Bot 后，任何会话读取、记忆检索、快照回滚、环境变量注入或浏览器启动路径均无法触达前任私聊、私人记忆、旧快照或凭据。（验证 [需求 3](requirements.md#r3)）
3. **非离职与个人空间零误伤**：调岗/临时停权不改变 `ownerUserId`；个人空间 Bot 永不受企业冻结或交接影响。（验证 [需求 1](requirements.md#r1)、[需求 2](requirements.md#r2)）
4. **任务验收独立与责任可分段追溯**：源侧 Bot 转交终态化不删除历史 `Outcome` 验收记录，且交接前后每条审计事件均可准确追溯到当时责任人。（验证 [需求 4](requirements.md#r4)）
5. **不可复活与幂等收敛**：任何旧客户端、旧令牌、旧备份恢复或网络重放均无法恢复前任控制权或生成重复 Bot。（验证 [需求 5](requirements.md#r5)）

### 6.2 需求-设计-任务-场景追溯矩阵

| 需求 | 设计章节 | 对应任务 | 验收场景 |
| --- | --- | --- | --- |
| [需求 1](requirements.md#r1) | [§2.2](#s2)、[§3.2](#s3-2)、[§5.2](#s5) | [1.1](tasks.md#t1-1)、[3.2](tasks.md#t3-2) | [S4.1](docs/README.md#s4-1) |
| [需求 2](requirements.md#r2) | [§2.3.1](#s2-3)、[§4.1](#s4-1) | [1.2](tasks.md#t1-2)、[1.3](tasks.md#t1-3) | [S4.1](docs/README.md#s4-1)、[S4.3](docs/README.md#s4-3) |
| [需求 3](requirements.md#r3) | [§3.2](#s3-2)、[§4.2](#s4-2) | [2.1](tasks.md#t2-1)、[2.2](tasks.md#t2-2) | [S4.4](docs/README.md#s4-4) |
| [需求 4](requirements.md#r4) | [§2.3.2](#s2-3)、[§2.3.3](#s2-3)、[§3.3](#s3-3) | [2.2](tasks.md#t2-2)、[3.1](tasks.md#t3-1) | [S4.2](docs/README.md#s4-2)、[S4.5](docs/README.md#s4-5) |
| [需求 5](requirements.md#r5) | [§4.1](#s4-1)、[§5.1](#s5)、[§5.2](#s5) | [2.3](tasks.md#t2-3)、[3.2](tasks.md#t3-2) | [S4.5](docs/README.md#s4-5)、[S4.6](docs/README.md#s4-6) |

---

<a id="s7"></a>
## 7. 测试策略

- **单元测试**：覆盖所有权状态机合法/非法迁移、隐私分级默认保守过滤、`SanitizedBotHandoverBundle` 剥离规则与校验和验证、模型覆盖字段清洗及能力门禁判定。
- **数据库集成测试（使用 `bash scripts/test-db.sh` 运行如 `packages/db/test/fresh-schema.integration.test.ts` 与 `packages/db/test/outcomes.integration.test.ts`）**：验证 Prisma 迁移兼容历史个人数据、`lockAgentLifecycle` 并发冻结与交接事务竞争、跨世代 `BotMemorySnapshot` 隔离、`Outcome` 外键解耦不级联删除，以及 `BotHandoverRecord` 幂等重放。
- **跨实例与故障回放测试**：模拟源/目标双实例与 Mock `Hub 008`/`Hub 005` 联调，回放正常离职、突然停权、隐私混杂阻断、传输中断回退、Computer 离线清场重试、旧备份恢复防复活及 `uncertain` 外部副作用待核实流程。

---

<a id="s8"></a>
## 8. 风险与未决事项

### 8.1 主要风险

- **遗漏单部署隐式共享路径**：除主表外，磁盘投影（`packages/messaging/src/agent-data.ts`）、`BotAgentStore` 与 `BrowserProfileAuthority` 均可能残留前任上下文，需在任务 2.1–2.3 做全路径清单核验。
- **离线恢复窗口的时钟与网络依赖**：当源实例旧备份在断网环境下启动时，必须默认拒绝执行企业 Bot 直至连上 Hub 完成权威校验，避免“离线空窗期复活”。
- **历史 `MemoryFact` 分类成本**：既有企业试点或迁移 Bot 的存量记忆缺乏显式分类时，按安全默认（不随交接迁出）可能减少初期迁入的业务知识量，需要配合后续产品引导完善显式业务记忆标记。

### 8.2 未决事项（保留待业务与双仓联合确认，本规格不擅定）

1. **获准业务记忆的细分判定细则与人工复核入口**：在默认仅迁移显式标记为 `business_approved` 的基础上，是否允许离职前由本人或合规审阅者批量确认候选业务记忆（关联 `Hub 008`）。
2. **`frozen` 态待交接资产的留存期限与超时归档策略**：无人接任或隐私分离受阻的 Bot 在源实例或归档存储中保留多久（关联 `Hub 008`、`Hub 004`）。
3. **跨员工频道历史消息的接任人可见范围**：原 Bot 在企业频道中的历史发言是否按 `Hub 005` 频道成员权限独立控制（关联 `017.3`、`Hub 005`）。
4. **单次交接包大小上限与大附件/技能体量传输通道**：业务知识或技能包超出单次同步请求体量时的分片/对象存储中转约定（关联 `Hub 008`）。

<a id="planned-modules"></a>
## 拟新增模块与现有目录

下表区分工作树中已有的目录与本规格建议新增的文件。实际划分可在实现时调整，任务清单按文件名引用。

| 已有目录 | 拟新增文件 |
| --- | --- |
| `apps/server/src/services` | `bot-handover-exporter.ts` |
| `apps/server/src/services` | `bot-handover-importer.ts` |
| `apps/server/src/services` | `bot-ownership-guard.ts` |
| `apps/server/src/services` | `bot-revocation-service.ts` |
| `packages/contracts/src` | `bot-ownership.ts` |
