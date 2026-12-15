# 需求文档 - 多云电脑管理与机器人执行环境分配（017.5）

状态：Draft（规划与评审基线，尚未实现）

[总览](README.md) · [设计](design.md) · [任务清单](tasks.md) · [验收场景](docs/README.md) · [上级总纲 017 需求 5](../017-企业空间接入与协作/requirements.md#r5)

## 简介

当前 OutcomeGo 主仓以单部署单用户为前提，`apps/server/src/app-service.ts` 与 `apps/worker/src/worker.ts` 全局仅维护唯一一个 `OUTCOMEGO_COMPUTER_URL`，新建机器人共享同一个 `defaultDirectory` 与 `shared-profiles` 浏览器会话，`ComputerNetworkPolicy` 和 `BrowserNetworkSettings` 也采用 `"global"` 单例配置。该模型无法满足企业空间下“同一员工同时使用日常默认电脑、敏感岗位专属高隔离电脑、临时电脑及限定授权本机”的执行隔离需求，也无法在专属机故障、换机维护或员工停权离职时保证不降级、不丢交接资产且不残留前任隐私。

本子规格服务于企业普通员工、敏感岗位负责人（如财务/法务/运维）以及接任离职同事企业机器人的员工，承接 [Spec 017 需求 5](../017-企业空间接入与协作/requirements.md#r5) 并对接 `Hub 004`（资源分配与回收）和 `Hub 008`（离职交接保全），在保持个人版单机部署完全兼容的前提下，建立多云电脑路由、设备绑定隔离、故障不降级与生命周期保全能力。

## 术语表

- **System**：OutcomeGo 主仓服务端（`apps/server`）、工作进程（`apps/worker`）、云电脑运行时（`apps/computer`）与客户端能力层。
- **执行环境 / 目标云电脑**：由 `Hub 004` 分配给当前企业员工实例的一台受控 `Computer` 运行时节点，具备唯一标识、角色类型与隔离等级。
- **环境角色类型**：区分 `default`（员工默认日常云电脑）、`dedicated`（绑定特定敏感 Bot/岗位的专属云电脑）与 `ephemeral`（按任务或会话临时分配、用完回收的临时云电脑）。
- **隔离等级（Isolation Tier）**：由 `Hub 004` 声明并下发的环境安全级别标签（主仓按声明的有序等级或显式标签匹配执行校验，不硬编码具体虚拟化实现）。
- **受控本机（Authorized HostMachine）**：经企业策略允许且由员工主动授权参与限定任务或能力的物理设备（复用 `HostMachine` 与 `MachineRelay` 通道）。
- **安全点（Safe Point）**：任务尚未发起不可逆外部副作用，或已将当前执行状态持久化并可等待人工核实/改配的中断边界。
- **Hub 编号引用**：本文仅以 `Hub 001`、`Hub 003`、`Hub 004`、`Hub 008` 指代跨仓业务边界，不引用 Hub 私有路径或内部表结构。

## 范围说明

### In Scope

- 主仓从单一 `OUTCOMEGO_COMPUTER_URL` 扩展为多云电脑目标注册表、健康感知与统一环境路由器（覆盖 Server、Worker、Screen/VNC 与网络策略下发）。
- Bot 级与任务级执行环境绑定（默认/专属/临时）、按隔离等级隔离工作目录/浏览器配置/凭据，以及纯问答任务免占图形桌面。
- 专属或高隔离云电脑故障、离线、策略不合规时的 Fail-Closed 安全暂停与禁降级校验。
- 受控本机按任务/能力限定授权、防扩散与即时撤回。
- 换机排空、旧机控制令牌吊销、未确认外部操作待核实保护，以及停权/离职回收前的待交接与已转交 Bot 资产保全和前任隐私彻底清理。

### Out of Scope

- 云电脑底层虚拟机/容器池编排、镜像分发、容量调度、计费与企业级网络防火墙控制台（归 `Hub 004`）。
- 员工身份认证、模型目录与企业预算账本（归 `Hub 002`、`Hub 003` 及主仓 `017.1`、`017.2`）。
- 离职审批流程与原 Bot 跨实例迁移包完整协议（归 `Hub 008` 及主仓 `017.4`；本规格仅定义计算环境侧的保全与清理协作接口）。
- ACP 外部运行时适配（归 `017.6`，后续在多机路由之上复用）。

---

## 现有代码复用与缺口基线

- **可复用**：
  - `packages/db/prisma/schema.prisma`：`Computer`、`HostMachine`、`ComputerDisplaySettings`、`ComputerNetworkPolicy`、`BrowserNetworkSettings`、`BotRunLease`。
  - `apps/server/src/services/machine-service.ts`、`apps/server/src/machine-relay.ts`、`apps/server/src/machine-http.ts`：多物理机登记、中继转发与 `enabled=false` 即时吊销。
  - `apps/server/src/services/screen-service.ts`、`apps/computer/src/screen-broker.ts`、`apps/computer/src/browser/profile-authority.ts`：桌面接管、人机控制租约与浏览器上下文治理。
  - `apps/server/src/services/computer-network-policy-service.ts`、`apps/server/src/services/browser-network-service.ts`、`apps/server/src/services/snapshot/runtime-health.ts`：网络策略校验与健康探测。
  - `packages/messaging/src/retired-agent-cleanup.ts`、`apps/computer/src/bot-agent-store.ts`：在途回合取消、上下文释放与运行态清理。
- **核心缺口**：
  1. `apps/server/src/app-service.ts`（`this.computerUrl`）与 `apps/worker/src/worker.ts`（`this.computerUrl`）全局单机硬编码，无按 `computerId` 寻址的客户端与路由层。
  2. `Computer` 表缺少端点连接信息、Hub 分配 ID、环境类型（`default`/`dedicated`/`ephemeral`）、隔离等级、状态机与凭据代际字段；`Bot`/`Run`/`OutcomeWorkItem`/`Routine` 缺少环境绑定与所需隔离等级字段。
  3. `ComputerDisplaySettings`、`ComputerNetworkPolicy`、`BrowserNetworkSettings` 均以 `"global"` 单行存储，无法按云电脑实例独立配置。
  4. `apps/server/src/services/bot-service.ts` 为全部 Bot 分配同一 `defaultDirectory`，`apps/computer/src/screen-broker.ts` 固定 `browserProfileScope: "computer"` / `shared-profiles`，缺乏按 Bot/隔离等级独立目录与浏览器配置的隔离，也无纯问答任务免启桌面的执行路径。
  5. 缺少换机排空与旧机吊销流程、外部副作用未确认时的防重放护栏，以及回收前核查待交接/已转交 Bot 资产的保全门禁。

---

## 需求

<a id="r1"></a>
### 需求 1：多云电脑目标注册、隔离与按需路由

**用户故事：** 作为在企业空间拥有多个机器人的员工，我希望系统能识别 Hub 为我分配的默认日常云电脑、专属云电脑和临时云电脑，按机器人绑定与任务需要自动路由执行，并在不同隔离环境间严格隔离目录、浏览器登录态和凭据，同时让纯问答任务不必占用图形桌面，以便高效且安全地并行工作。

#### 验收标准

1. WHEN `Hub 004` 向企业员工实例下发或更新多台获准云电脑清单（含 `default`、`dedicated`、`ephemeral` 类型与隔离等级声明） THEN System SHALL 在本地路由表同步维护各目标电脑的连接元信息、隔离等级、健康状态与能力集，且仅接受归属当前企业与当前员工的有效分配。
2. WHEN 同一员工在默认日常云电脑下运行多个普通 Bot THEN System SHALL 允许这些普通 Bot 在本人获准默认环境内按策略运行，同时保证每个 Bot 保持单一所有者归属，不因环境复用向其他员工暴露工作目录、私聊、浏览器登录态或凭据。
3. WHEN 敏感 Bot 绑定专属云电脑或任务请求临时云电脑 THEN System SHALL 将该 Bot 或任务的回合执行、桌面接管（VNC/Screen）、文件操作与网络策略严格路由至对应的专属或临时云电脑，并为其分配独立工作目录与隔离浏览器配置，不与默认云电脑共享浏览器登录态或工作目录。
4. WHEN 员工发起纯问答或无需图形界面的推理任务 THEN System SHALL 跳过图形桌面（Screen/VNC/Browser）分配与启动，直接完成受控推理并返回结果，不抢占或唤醒闲置图形桌面资源。
5. WHEN 任意云电脑或纯问答任务在企业空间发起模型调用 THEN System SHALL 严格沿用 Hub 统一提供的企业模型，不在电脑配置或任务设置中暴露模型选择入口，员工端模型信息仅展示本人在当前企业的只读 Token 用量。

[设计 §2](design.md#s2) · [设计 §3.1–§3.2](design.md#s3-1) · [任务 1.1–2.1](tasks.md#t1-1) · [验收场景 AC-1](docs/README.md#ac-1)

---

<a id="r2"></a>
### 需求 2：专属环境强校验与故障不降级

**用户故事：** 作为负责财务、人事或敏感系统的岗位负责人，我希望敏感机器人和敏感任务强绑定高隔离专属云电脑；一旦专属云电脑离线、故障或安全策略不可确认，系统必须在安全点立即暂停并通知我处理，绝不自动降级到默认通用电脑或未授权本机，以便守住企业数据安全红线。

#### 验收标准

1. WHEN 任务或 Bot 声明了专属云电脑绑定（`dedicated`）或最低隔离等级要求 THEN System SHALL 在派发执行、打开桌面、恢复定时任务或拉起子任务前执行强校验，仅当目标电脑归属本人、处于 `ready` 状态、隔离等级满足要求且网络/安全策略校验通过时才允许执行。
2. WHEN 敏感专属云电脑离线、健康检查失败、连接中断、网络策略同步失败或被 Hub 标记不可用 THEN System SHALL 在安全点暂停受影响任务与关联定时执行，向负责人展示明确原因与“等待恢复 / 申请改配”处理选项，严禁自动路由至默认日常云电脑、更低隔离等级电脑、未授权本机或个人服务器。
3. WHEN Hub 失联导致无法确认当前目标电脑的授权有效性或隔离等级 THEN System SHALL 按 Fail-Closed 策略阻断新敏感任务派发并暂停依赖策略确认的在途操作，不得沿用过期缓存降级执行。
4. WHEN 用户尝试通过前端界面、历史 Bot 配置、导入模板或直接调用 API 将敏感任务强制指向低隔离电脑或绕过绑定校验 THEN System SHALL 在服务端与 Worker 派发层统一拒绝并返回结构化错误码，同时记录不含私聊正文的安全审计事件。

[设计 §3.3](design.md#s3-3) · [设计 §5.1](design.md#s5-1) · [任务 2.2](tasks.md#t2-2) · [验收场景 AC-2](docs/README.md#ac-2)

---

<a id="r3"></a>
### 需求 3：受控本机限定授权与即时撤回

**用户故事：** 作为偶尔需要借助个人工作电脑完成特定本地操作的企业员工，我希望在企业策略允许时仅对指定本机授予限定任务与能力范围的临时使用权，并能随时一键撤回，且授权不会自动扩散到我的其他设备或企业网络出口，以便可控地利用本机能力。

#### 验收标准

1. WHEN 企业策略允许使用受控本机且员工为指定 `HostMachine` 授予任务级或能力级使用权 THEN System SHALL 显式记录授权范围（目标设备 ID、允许能力白名单、作用任务/Bot 范围及有效期），仅允许匹配该范围的调用经由 `MachineRelay` 路由到该本机。
2. WHEN 未被授权的 Bot、超出白名单的能力、或其他已登记本机尝试借用该授权，或本机连接触发默认浏览器网络出口切换 THEN System SHALL 拒绝执行并禁止将授权自动扩散至其他设备、其他 Bot 或未显式批准的网络出口。
3. WHEN 员工主动撤回某台本机授权、禁用该设备、或企业策略禁止本机接入/员工被停权 THEN System SHALL 在毫秒级至秒级内吊销中继会话与凭据、拒绝所有后续调用，并中断依赖该本机的排队任务，不得凭旧连接继续执行。
4. WHEN 企业策略禁止使用受控本机 THEN System SHALL 隐藏或禁用企业空间的本机授权入口并在服务端拒绝本机路由请求，同时不影响用户切回个人空间后对个人本机的正常使用。

[设计 §3.2](design.md#s3-2) · [设计 §3.3](design.md#s3-3) · [任务 2.3](tasks.md#t2-3) · [验收场景 AC-3](docs/README.md#ac-3)

---

<a id="r4"></a>
### 需求 4：换机排空、旧机撤权与未确认外部操作保护

**用户故事：** 作为使用企业云电脑的员工，我希望在系统因维护、升级、扩容或临时机到期为我更换云电脑时，正在运行的任务能平稳排空或安全暂停，旧电脑立刻失去控制权，且已经触发但结果未知的外部写操作不会被盲目重放，以便业务不中断也不引发重复副作用。

#### 验收标准

1. WHEN `Hub 004` 下发换机、维护排空或临时云电脑到期回收指令 THEN System SHALL 先将旧目标电脑置为 `draining` 状态，停止向其派发新回合与新桌面会话，等待正在运行的可短时收尾任务到达安全点或触发安全暂停，并强制释放人机桌面接管租约与后台 Shell。
2. WHEN 旧云电脑完成排空或超过排空上限进入 `revoked` 状态 THEN System SHALL 立即吊销旧云电脑的控制令牌与回调权限；旧机任何迟到的回调、结果上报或控制请求均被拒绝，不得覆盖新电脑产生的结果。
3. WHEN 换机或中断发生时，旧电脑上存在已触发外部副作用（如发邮件、写入外部系统、提交表单）且执行结果无法确认的步骤 THEN System SHALL 将该任务标记为待核实暂停状态并提示负责人确认，严禁在新电脑上自动整段重放该步骤。
4. WHEN 新目标云电脑完成健康探测、网络策略同步与隔离目录就绪 THEN System SHALL 原子切换 Bot/任务路由指向新电脑并恢复可执行状态；若新电脑暂未就绪或隔离等级不匹配，保持安全暂停而非降级回旧机或其他低隔离机。

[设计 §3.4](design.md#s3-4) · [设计 §4.2](design.md#s4-2) · [任务 3.1](tasks.md#t3-1) · [验收场景 AC-4](docs/README.md#ac-4)

---

<a id="r5"></a>
### 需求 5：停权冻结、离职交接保全与回收防残留

**用户故事：** 作为企业管理者与接任离职同事机器人的新所有者，我希望员工停权或离职回收云电脑时，系统先冻结访问并保全所有待交接与已转交的企业机器人资产不被误删，同时彻底清除前任的私聊、私人记忆、本地文件、凭据和浏览器登录态，以便业务顺利交接且严格保护前任隐私。

#### 验收标准

1. WHEN 员工发生临时停权或确认离职 THEN System SHALL 立即冻结其全部获准云电脑与受控本机的执行访问、撤销所有活跃控制会话与桌面接管权、暂停旧定时任务，且在未确认离职前不变更任何 Bot 的唯一所有者归属。
2. WHEN `Hub 004` 请求回收离职员工的云电脑实例或释放底层环境 THEN System SHALL 先核对关联 Bot 的生命周期状态（协同 `017.4` 与 `Hub 008`）：对处于待交接冻结态（`frozen`/`handover_pending`）或正在转交的企业 Bot，必须完成原 Bot 标识、角色配置与经分离确认的获准业务知识保全后再允许释放计算环境；对已转交（`transferred`）至新所有者实例的企业 Bot，严禁回收流程反向误删其资产。
3. WHEN 云电脑被回收重用或离职原 Bot 在新所有者的获准云电脑上启用 THEN System SHALL 彻底擦除旧环境中的前任工作文件、缓存、本地凭据（含 `ProcessSecret`、审批记录）、代理状态与浏览器登录态，确保新使用者或接任人无法读取、检索或复用前任的任何私聊、私人记忆、偏好与登录会话。
4. WHEN 员工仅退出企业或离职回收企业云电脑 THEN System SHALL 严格限定操作范围在当前企业空间的受控环境内，绝不影响该员工在独立个人服务器中的个人 Bot、个人云电脑或个人物理机配置。

[设计 §3.4](design.md#s3-4) · [设计 §4.2](design.md#s4-2) · [任务 3.2](tasks.md#t3-2) · [验收场景 AC-5](docs/README.md#ac-5)

---

<a id="nfr"></a>
## 非功能需求

### 非功能需求 1：个人版兼容与三方演进

1. WHEN 主仓运行于个人空间（独立 OutcomeGo Server，无 Hub 连接） THEN System SHALL 自动沿用单一 `OUTCOMEGO_COMPUTER_URL` 默认路由与现有 `HostMachine` 行为，无需额外配置或数据迁移破坏，既有个人功能与升级路径保持完全兼容。
2. WHEN 客户端、员工实例（Server/Worker/Computer）与 `Hub 004` 版本不完全同步 THEN System SHALL 通过能力协商判断多机支持范围：不支持多机隔离等级校验的旧实例不得承接标记高隔离/专属要求的企业任务。

### 非功能需求 2：可靠性与幂等性

1. WHEN `Hub 004` 重复下发环境分配、换机排空或回收指令 THEN System SHALL 按分配版本号与幂等键安全去重，不重复触发排空、不误删已切换至新机的运行态。
2. WHEN 任意单台云电脑宕机或网络抖动 THEN System SHALL 仅影响路由到该电脑的 Bot/任务，不得阻塞同一员工实例下路由到其他健康云电脑或纯问答链路的正常运行。

### 非功能需求 3：可观测性与安全审计

1. WHEN 发生多机路由选择、专属机故障暂停、降级拦截、本机撤权、换机排空或回收保全校验 THEN System SHALL 记录包含 `computerId`、隔离等级、原因码、操作代际与责任人标识的结构化事件，且严禁记录私聊正文、提示词、密钥或浏览器 Cookie。

## 成功定义

- 主仓 Server 与 Worker 彻底解除单一 `OUTCOMEGO_COMPUTER_URL` 硬编码，所有电脑调用均经由统一多机路由器按隔离等级与归属校验后派发。
- `requirements.md` 需求 1–5 对应的全部 6 组验收场景（[docs/README.md](docs/README.md)）均有清晰可执行验证步骤，且个人独立部署回归零破坏。
- 敏感专属机故障禁降级、受控本机撤权即生效、换机防重放、停权离职保全待交接/已转交 Bot 与清除前任登录态五项安全红线全部可验证闭环。
