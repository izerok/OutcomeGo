# 需求文档 - 机器人所有权、数据隔离与离职交接（017.4）

状态：Draft

[概述](README.md) · [设计](design.md) · [任务清单](tasks.md) · [验收场景](docs/README.md) · [父级总纲 017](../017-企业空间接入与协作/requirements.md#r4)

## 简介

OutcomeGo 当前面向单部署、单所有者运行，`packages/db/prisma/schema.prisma` 中的 `Bot`、`Conversation`、`BotMemorySnapshot`、`MemoryFact`、`ProcessSecret`、`Routine` 与 `Outcome`（`ownerId @default("local")`）均未区分企业空间多所有权世代、未区分“可随 Bot 保留的业务知识”与“前任私人内容”，也缺少跨企业员工实例的原 Bot 直接交接与防复活能力。

在企业空间中，员工平时独占自己的企业机器人；离职时企业需要平滑承接其企业机器人以保障业务连续性，同时必须严格保护离职员工的个人隐私、阻止前任通过旧客户端或旧备份复活控制权，并确保企业任务交付与验收不因机器人停权或转交而失真。本规格承接主仓总纲 [017 需求 4](../017-企业空间接入与协作/requirements.md#r4)，聚焦主仓在 `Hub 008`（离职交接）与 `Hub 005`（协作与任务交接联动）配合下的完整可验收需求。

## 术语表

- **System**：运行在企业员工实例与通用客户端中的 OutcomeGo 主仓系统（涵盖 `apps/server`、`apps/worker`、`apps/computer`、`packages/db`、`packages/messaging`、`packages/contracts` 及客户端）。
- **Bot 所有者（Owner）**：同一时间唯一有权查看私聊、配置、触发执行与控制某企业 Bot 的企业成员。
- **所有权世代号（`ownershipEpoch`）**：与单个 `Bot.id` 绑定的单调递增整数版本号；初始为 `1`，每次经 `Hub 008` 确认的合法所有权交接递增 `1`，用于隔离旧会话、旧快照、旧令牌与旧备份。
- **获准业务知识**：经分类标记且获准随企业 Bot 保留给接任人的角色指令（脱私后）、业务规范、`SavedSkill` 及业务域 `MemoryFact`。
- **前任私人上下文**：属于前任员工个人的私聊记录（`Conversation`/`Message`）、运行态上下文（`ContextSession` 与 `BotAgentStore` SQLite 会话库）、旧世代 `BotMemorySnapshot`、私人记忆/偏好、进程密钥（`ProcessSecret`）、Bitwarden/网络策略审批、外部消息通道绑定、浏览器登录态与个人设备/证书状态。
- **脱私交接包（Sanitized Handover Bundle）**：源实例在撤权冻结并完成隐私剥离后生成、经校验摘要保护的可迁移业务载荷，用于在不重建 Bot 的前提下将原 `Bot.id` 迁移至接任人企业员工实例。
- **Hub 编号引用**：本规格仅以 `Hub 001`、`Hub 002`、`Hub 005`、`Hub 008` 指代 Hub 侧业务边界，不引用 Hub 私有路径或内部表结构。

## 范围说明

### In Scope

- 主仓企业空间下 Bot 单一所有权归属、`ownershipEpoch` 校验与 `active`/`frozen`/`handover_pending`/`transferred` 生命周期状态机。
- 调岗、临时停权、移出项目与离职触发后的撤权冻结、在途运行中止与凭据即时失效。
- 前任会话、运行态文件、记忆快照、私人记忆、密钥、审批、外部消息绑定与浏览器登录态的分层与彻底隔离，以及交接时对模型覆盖字段的清洗（遵守企业统一模型与只读 Token 红线）。
- 正常离职预指定与突然停权确认离职场景下，保留原 `Bot.id` 的跨员工实例原子交接流程与失败保全机制。
- Bot 交接与 `Hub 005` Outcome 任务归属/验收的独立解耦、审计责任人分段追溯，以及防旧客户端/旧令牌/旧实例备份复活校验。

### Out of Scope

- Hub 管理后台界面、组织架构与员工离职审批流、管理员角色授权管理与权威账本存储（归 `Hub 002`、`Hub 008`）。
- 跨员工协作目录发现与委派路由协议本身（归 `017.3` 与 `Hub 005`，本规格仅定义交接时与任务验收的解耦衔接）。
- 多云电脑池调度与底层虚拟化环境回收编排（归 `017.5` 与 `Hub 004`）。
- 个人独立部署 OutcomeGo Server 中的 Bot 交接、企业商业条款或数据留存法务政策定案。

---

## 需求

<a id="r1"></a>
### 需求 1：Bot 单一所有权、世代校验与个人空间边界

**用户故事：** 作为企业员工，我希望我在企业空间创建的每个机器人平时始终由我一人独占控制，且我在个人服务器中的机器人完全不受企业管理，以便安心积累工作与个人协作体验而不必担心被他人代控或越界回收。

- **代码复用与差距**：
  - *可复用*：`packages/db/prisma/schema.prisma` 中 `Bot` 独立 UUID、`apps/server/src/services/bot-service.ts` 的 Bot 生命周期管理、`packages/messaging/src/agent-lifecycle.ts` 的 `lockAgentLifecycle` 串行锁。
  - *差距*：`Bot` 缺少 `ownerUserId`、`spaceType`/`enterpriseId`、`ownershipEpoch` 与企业生命周期状态字段；`apps/server/src/api-auth.ts` 与 `apps/server/src/routes/bot.ts` 基于单实例假设，未校验调用主体与 `Bot.ownerUserId`、`ownershipEpoch` 的一致性。
- **对应 Hub**：`Hub 002`（成员身份）、`Hub 008`（所有权权威账本）、`Hub 001`。

#### 验收标准

1. WHEN 企业空间内创建或访问任意 Bot（含读写配置、发送私聊、查看屏幕、触发运行或管理技能/定时任务） THEN System SHALL 校验请求主体与该 Bot 的唯一 `ownerUserId` 及当前 `ownershipEpoch` 一致；同一员工可拥有多个 Bot，企业管理员、同部门同事、协作者及外部访客均不得共享、查看私聊或代控他人 Bot。
2. WHEN 同一 Bot 经由合法离职交接变更所有者 THEN System SHALL 将该 Bot 的 `ownershipEpoch` 单调递增并绑定唯一新 `ownerUserId`，确保任意时刻至多一个 `(ownerUserId, ownershipEpoch)` 对处于 `active` 态。
3. WHEN 用户使用个人独立服务器（个人空间）中的任意 Bot（即使与企业 Bot 同名） THEN System SHALL 保持其原有单部署读写与归属行为，不要求 Hub 所有权校验，且严禁将个人空间 Bot 纳入任何企业冻结、交接或回收列表。
4. WHEN 员工在企业空间访问任意 Bot 设置或交接后的新 Bot 详情 THEN System SHALL 继续隐藏全部模型设置入口，员工端仅可见本人在当前企业的只读 Token 用量，不得因所有权校验或交接流程暴露模型配置或他人用量。

[设计 §2.2、§3.2](design.md#s3-2) · [任务 1.1](tasks.md#t1-1) · [验收场景 S4.1](docs/README.md#s4-1)

---

<a id="r2"></a>
### 需求 2：撤权冻结与非离职权限变更保护

**用户故事：** 作为企业员工与安全合规负责人，我希望调岗或临时停权仅冻结我的机器人而不擅自移交归属，而在离职或突然停权发生时系统立即撤销前任控制权并中止在途执行，以便防止越权续跑并保证交接前后零共同控制期。

- **代码复用与差距**：
  - *可复用*：`apps/server/src/services/run-service.ts` 运行停止控制、`packages/messaging/src/retired-agent-cleanup.ts` 中止 turn/后台命令/屏幕连接的能力、`packages/messaging/src/routines.ts` 与 `apps/worker/src/worker.ts` 任务调度入口。
  - *差距*：`BotStatus` 仅有 `provisioning | active | archived | failed`，缺少 `frozen` 与 `handover_pending` 企业冻结态；`worker.ts`、`external-draft-service.ts`、`ExternalMessagingBinding` 轮询与 `BitwardenReadApproval` 租约缺少按 Bot 冻结态与撤权事件的即时熔断拦截。
- **对应 Hub**：`Hub 002`（停权/调岗/移出项目事件）、`Hub 008`（冻结与交接指令）。

#### 验收标准

1. WHEN `Hub 002` 通知员工发生调岗、临时停权或移出项目（非确认离职） THEN System SHALL 立即收窄对应权限或将受影响的企业 Bot 置为 `frozen` 状态并暂停执行，不得变更 `ownerUserId` 或递增 `ownershipEpoch`。
2. WHEN 企业 Bot 进入 `frozen` 或 `handover_pending` 状态 THEN System SHALL 立即拒绝前任一切客户端/API/Webhook/外部消息入口的写操作与对话请求，中止该 Bot 正在运行的推理 turn、后台 shell、屏幕控制会话与记忆整理任务，并暂停全部关联 `Routine` 触发与 `ExternalMessagingBinding` 入站投递。
3. WHEN 企业 Bot 因停权或离职被撤销访问 THEN System SHALL 立即使该 Bot 关联的未消费 `BitwardenReadApproval`（含 `leaseTokenHash`）、`ComputerNetworkPolicyApproval` 与运行期访问令牌失效，确保撤权生效后不再产生新的外部受控调用。
4. WHEN 离职直接交接流程启动（无论正常离职到期生效还是突然停权后确认离职） THEN System SHALL 先完成前任撤权与 `frozen`/`handover_pending` 锁定并确认在途运行已排空或中止，再允许向接任人实例交付，严格保证前任与接任人之间零共同控制期。

[设计 §2.3.1、§4.1](design.md#s4-1) · [任务 1.2](tasks.md#t1-2) · [验收场景 S4.1、S4.3](docs/README.md#s4-3)

---

<a id="r3"></a>
### 需求 3：前任会话、记忆快照与凭据的隐私分层与彻底隔离

**用户故事：** 作为即将离职的员工与接手机器人的接任同事，我希望原机器人移交后只保留获准的业务角色配置与业务知识，彻底隔离我的私聊历史、记忆快照、私人偏好、个人密钥与浏览器登录态，以便保护前任个人隐私并让接任人在干净安全的新会话中开展工作。

- **代码复用与差距**：
  - *可复用*：`MemoryFact`（现有 `namespace`/`scope`/`tier`）、`BotMemorySnapshot`、`BotIdentityRevision`、`SavedSkill`、`apps/server/src/services/process-secrets.ts`、`apps/computer/src/bot-agent-store.ts`、`apps/computer/src/browser/profile-authority.ts`。
  - *差距*：`MemoryFact` 未强制区分“获准随 Bot 移交的业务知识”与“前任私人记忆/偏好”；`BotMemorySnapshot` 将所有记忆打成整包 JSON 快照且无 `ownershipEpoch`，恢复快照会泄漏前任记忆；`Bot.pendingMemoryExchanges`、`BotIdentityRevision`、`Conversation`/`Message`、`ContextSession` 与 `BotAgentStore` SQLite 文件均未按世代隔离；`ProcessSecret`（`personal` 与 `bot:<id>`）和 `BrowserProfileAuthority`（计算机级共享 Chromium 配置与 `~/.pki/nssdb`）默认可被 Bot 进程继承；`Bot` 与 `Routine` 存在 `inferenceProvider`/`inferenceModel`/`inferenceReasoning` 遗留字段。
- **对应 Hub**：`Hub 008`（隐私分离边界与交接验收）。

#### 验收标准

1. WHEN 企业空间内写入或整理 `MemoryFact` 与 `BotIdentityRevision` THEN System SHALL 显式标记归属世代（`ownershipEpoch`）及隐私分级（至少区分 `business_approved` 获准业务知识与 `personal_private` 私人记忆/偏好，未明确确认归属业务类的记忆默认视为 `personal_private` 不随交接迁移）。
2. WHEN 源实例为离职交接生成脱私交接包 THEN System SHALL 仅包含原 `Bot.id`、基础档案（名称/头衔/简介/头像标记）、经分离确认的业务角色指令、获准 `SavedSkill` 与 `business_approved` 业务记忆，并强制剥离以下全部前任私人内容：
   - 全部 `Conversation`、`Message`、`ContextSession`、`BotAgentStore` SQLite 会话与提示词快照、`Bot.pendingMemoryExchanges`；
   - 全部旧世代 `BotMemorySnapshot`、`personal_private` 或未确认分类的 `MemoryFact`、前任私人 `BotIdentityRevision` 历史；
   - 全部 `ProcessSecret`（含 `personal` 与 `bot:<id>`）、`BitwardenReadApproval`、`ComputerNetworkPolicyApproval`、`ExternalMessagingBinding`、`ExternalChannelMapping`、浏览器配置文件/Cookie/登录态（`BrowserProfileAuthority`）与个人客户端证书；
   - 全部 `Bot` 与 `Routine` 中的个人模型覆盖字段（`inferenceProvider`/`inferenceModel`/`inferenceReasoning`）与 `draftAllowedRecipients` 自动免审发信白名单。
3. WHEN 接任人在自身企业员工实例启用接手后的原 Bot THEN System SHALL 为该 Bot 创建全新 `Conversation`、全新 `bot_dm` 频道、全新 `ContextSession` 与空 `BotAgentStore` 会话库，并基于获准业务知识重建新世代基线 `BotMemorySnapshot`；接任人通过对话、搜索、工具调用或快照回滚均不可读取、不可检索、不可间接注入前任私聊、私人记忆、旧快照或凭据。
4. WHEN 原 Bot 携带业务 `Routine` 随交接迁入目标实例 THEN System SHALL 将全部迁入的 `Routine` 默认置为暂停（`enabled = false`、`pausedAt` 非空、`inferenceProvider/Model/Reasoning = null`），并要求新所有者重新核对触发条件、目标资源与权限后方可启用。

[设计 §3.2、§4.2](design.md#s4-2) · [任务 2.1、2.2](tasks.md#t2-1) · [验收场景 S4.4](docs/README.md#s4-4)

---

<a id="r4"></a>
### 需求 4：离职原 Bot 原子直接交接与任务验收独立

**用户故事：** 作为接任同事与业务目标负责人，我希望离职同事的企业机器人能够以原身份直接交付到我的企业实例中持续工作，且业务目标（Outcome）的交接与验收独立于机器人所有权变更，以便业务不中断、责任边界清晰可追溯。

- **代码复用与差距**：
  - *可复用*：`Bot.id` UUID 主键、`IdempotencyRecord` 幂等记录、`Event` 事件日志、`apps/server/src/services/bot-service.ts`、`apps/server/src/services/outcome-service.ts` 与 `Outcome`/`OutcomeReview`/`OutcomeEvidence` 验收模型。
  - *差距*：主仓缺少跨员工实例的“原 Bot 导出 → 传输校验 → 目标实例导入 → Hub 确权 → 源侧终态清场”原子编排服务；`Outcome.botId` 当前外键为 `onDelete: Cascade` 且 `Outcome.ownerId @default("local")`，导致源侧若清理或移除 Bot 会破坏历史 Outcome 验收记录，且未区分 Bot 接任人与 Outcome 任务接任人。
- **对应 Hub**：`Hub 008`（离职交接指令与确权）、`Hub 005`（协作目标最小交接记录与独立验收）。

#### 验收标准

1. WHEN 获授权管理员经 `Hub 008` 触发正常离职预指定交接（到期生效）或突然停权后确认离职直接交接 THEN System SHALL 在离职生效前禁止接任人提前控制原 Bot；在生效并完成前任撤权后，无需前任在线或恢复前任账号，即可将脱私交接包原子导入接任人的企业员工实例，保留原 `Bot.id` 并以递增后的 `ownershipEpoch` 激活，无需按模板新建不同 ID 的 Bot。
2. WHEN 源实例存在已关联该 Bot 的历史或进行中 `Outcome`（含验收标准、证据与 `OutcomeReview`） THEN System SHALL 保持任务归属与验收流程独立于 Bot 所有权交接：
   - 源实例清理或终态化已转交 Bot（`transferred`）时，不得级联删除或篡改历史 `Outcome`、证据与验收记录；
   - 允许 `Hub 008`/`Hub 005` 将原 Bot 交接给用户 A，同时将未完 `Outcome` 业务任务交接给用户 B（或由业务负责人凭 `Hub 005` 最小交接记录续办），二者互不强绑定；
   - 接任人获得原 Bot 不自动继承前任的 `Outcome` 验收签字权或未完外部审批权，须由 `Hub 005` 重新确认任务责任人。
3. WHEN 交接完成前后的用户或系统对同一 `Bot.id` 执行配置、对话、记忆更新或交付操作 THEN System SHALL 在事件日志（`Event`）与审计负载中记录当时的 `actorUserId` 与 `ownershipEpoch`，保证交接前操作可独立追溯至前任责任人、交接后操作可独立追溯至新所有者。

[设计 §2.3.2、§2.3.3、§3.3](design.md#s2-3) · [任务 2.2、3.1](tasks.md#t2-2) · [验收场景 S4.2、S4.5](docs/README.md#s4-2)

---

<a id="r5"></a>
### 需求 5：交接失败保全、幂等恢复与防旧端/旧备份复活

**用户故事：** 作为企业管理员与系统运维人员，我希望当交接缺少有效接任人、隐私无法干净分离、传输中途失败或外部动作状态不明时系统安全暂停并保全资产，并在交接完成后彻底阻断旧客户端、旧令牌与旧实例备份复活前任控制权，以便杜绝数据损坏、越权复活或重复外部副作用。

- **代码复用与差距**：
  - *可复用*：`IdempotencyRecord`、`RetiredAgent` 耐用墓碑表与 `cleanupRetiredAgent` 的 Worker 定期重试机制、`packages/contracts/src/version-compatibility.ts` 版本兼容检查。
  - *差距*：缺少 `handover_pending` 半提交失败回退至 `frozen` 的事务补偿机制；缺少“无法干净分离私人内容即阻断导出”的校验门禁；缺少外部副作用结果未知（如 `ExternalOutboundDelivery.status = "uncertain"` 或在途外发邮件/工单）的暂停待核实标记；缺少针对源实例备份还原后连接 Hub 时的权威所有权/世代比对拦截与强制失效机制。
- **对应 Hub**：`Hub 008`（交接失败状态、权威所有权查询）、`Hub 002`（令牌失效）、`Hub 001`（D4 兼容门禁）。

#### 验收标准

1. WHEN 离职交接未指定接任人、指定接任人已停权/离职/无权、源实例暂不可达，或隐私分离扫描检测到无法可靠剥离前任私人内容 THEN System SHALL 将该 Bot 保持或回退至 `frozen` 状态并保全源侧待交接资产、上报结构化阻断原因给 `Hub 008`，严禁默认交给管理员、恢复前任权限或通过复制同名新 Bot 副本冒充交接完成。
2. WHEN 同一员工名下多个 Bot 分别处于“有效指定接任人”与“无人接任/分离失败”状态 THEN System SHALL 按单 Bot 粒度独立推进交接，失败或冻结的 Bot B 不得阻塞有效指定的 Bot A 完成交接。
3. WHEN 交接流程在导出、传输、目标导入或 Hub 确权任一阶段发生网络超时、进程崩溃或指令重复下发 THEN System SHALL 基于 `handoverId` 实现幂等重试与确定性状态收敛：未获 Hub 确权前目标实例不得向用户开放该 Bot；若超时且提交结果不明，保留不可见的暂存数据并向 Hub 查询。仅在确认取消且未提交后清理暂存，源侧回退 `frozen` 保全；已确权后重复到达的指令返回幂等成功，不生成重复 Bot。
4. WHEN 撤权冻结或交接启动时检测到该 Bot 存在结果不明的外部副作用（如外部消息/邮件外发状态为 `uncertain` 或未收到外部确认） THEN System SHALL 停止自动重试或交接后自动续发，将其标记为待有权人员核实状态并随交接摘要提示，绝不静默重放。
5. WHEN 交接完成后前任重开旧客户端、重放旧会话令牌，或运维恢复了交接前的源实例数据库/磁盘备份并重新接入企业空间 THEN System SHALL 在启动恢复与请求鉴权前向 `Hub 008` 核验该 `Bot.id` 的权威 `(ownerUserId, ownershipEpoch, lifecycleStatus)`；凡本地世代落后或状态冲突者一律拒绝前任控制、自动置为本地 `transferred` 终态并触发源侧运行态清场；缺少所有权世代校验能力的旧客户端或旧实例不得进入企业空间。

[设计 §4.1、§5.1、§5.2](design.md#s5) · [任务 2.3、3.2](tasks.md#t2-3) · [验收场景 S4.5、S4.6](docs/README.md#s4-6)

---

## 非功能需求

### 非功能需求 1：隔离与向后兼容

1. WHEN 主仓运行于独立个人服务器模式 THEN System SHALL 无需连接 Hub 即可创建、运行和升级个人 Bot，既有个人数据模型与功能完全向后兼容。
2. WHEN 客户端、企业员工实例或 Hub 独立升级或回退 THEN System SHALL 通过能力协商强制检查 `bot_ownership_guard_v1` 与 `enterprise_bot_handover` 能力，任何兼容降级均不得放宽单一所有权、隐私剥离或企业模型锁定红线。

### 非功能需求 2：可靠性与幂等

1. WHEN Hub 失联导致无法核验权威所有权或交接确权结果 THEN System SHALL 采用 Fail-Closed 策略暂停受影响的企业 Bot 操作或交接激活，不凭本地缓存放行高风险控制权。
2. WHEN 源侧运行态清场（`cleanupRetiredAgent` 扩展路径）遇到计算机瞬时不可达 THEN System SHALL 通过 `RetiredAgent` / 交接清场队列持久重试直至彻底销毁前任会话文件与运行态，且清场失败不得回滚已确权的新所有者控制权。

### 非功能需求 3：可观测性与隐私安全

1. WHEN 发生所有权拒绝访问、撤权冻结、隐私扫描拦截、交接导出/导入、确权完成或旧备份防复活拦截 THEN System SHALL 写入结构化 `Event` 审计事件（含 `botId`、`handoverId`、`ownershipEpoch`、`actorUserId`、状态迁移与错误码），严禁在日志或事件负载中记录私聊正文、私人记忆文本或任何明文凭据。

## 成功定义

- 企业空间内任意 Bot 在任意时刻仅有一位所有者，且调岗/临时停权不改归属、离职交接零共同控制期。
- 离职后原 Bot 可保留原 `Bot.id` 直接移交指定有效接任人，且 100% 隔离前任私聊、旧记忆快照、私人记忆、凭据、外部绑定与浏览器登录态，同时严格维持企业模型统一供给与只读个人 Token 红线。
- Bot 交接与 Outcome 任务验收完全解耦，失败场景可靠保全于 `frozen` 态，旧客户端/旧令牌/旧备份复活测试 100% 被拦截。
