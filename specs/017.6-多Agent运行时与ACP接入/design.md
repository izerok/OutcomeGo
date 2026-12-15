# 设计文档 - 多 Agent 运行时与 ACP 接入（017.6）

状态：Draft

[总览](README.md) · [需求文档](requirements.md) · [任务清单](tasks.md) · [验收场景](docs/README.md) · [父规格 017 设计 §3.6](../017-企业空间接入与协作/design.md#s3-6)

<a id="s1"></a>
## 1. 概述

### 1.1 目标

1. 将 OutcomeGo 现有单引擎 Pi 运行时演进为**Pi 默认、ACP 可选**的多运行时架构，保持个人空间独立部署与默认 Pi 链路零回归。
2. 在企业空间落地严格的 ACP 准入、模型来源单一受控（对齐 `Hub 003`）、工具权限收口、Bot 单一所有者隔离以及离职直接交接清理机制。
3. 建立诚实的 ACP 用量计量与“未知/不适用”透传链路，支持在无法保证 `Hub 003` 硬预算时自动暂停。
4. 建立异常中断时的外部副作用登记与人工核实暂停流程，消除盲目重放风险。
5. 确保全部核心设计在**单台受控电脑**即可独立实现与验收，同时为 `017.5` 多云电脑联调保留稳定接口。

### 1.2 覆盖需求

- [`requirements.md` 需求 1](requirements.md#r1)：默认 Pi 运行时保留与多运行时统一抽象
- [`requirements.md` 需求 2](requirements.md#r2)：企业空间 ACP 准入与模型来源强制管控
- [`requirements.md` 需求 3](requirements.md#r3)：受控执行授权、单一所有者隔离与离职交接保护
- [`requirements.md` 需求 4](requirements.md#r4)：ACP 用量计量、未知状态表达与硬预算暂停
- [`requirements.md` 需求 5](requirements.md#r5)：ACP 异常中断处理与外部副作用人工核实

### 1.3 设计约束与双仓边界

- **只用 Hub 编号引用**：跨仓契约仅引用 `Hub 003`（模型供给、ACP 准入、用量与硬预算）、`Hub 004`（资源与多机治理）、`Hub 001`（方向总纲），不依赖 Hub 私有路径或内部数据库。
- **产品红线不可放宽**：企业空间仅使用 `Hub 003` 统一提供的模型，员工端隐藏全部模型设置且只见本人在当前企业的只读 Token 用量；每个 Bot 同一时间仅有一位所有者，离职交接保留同一企业 Bot 给指定用户并彻底隔离前任私人内容。
- **Fail-Closed 原则**：凡准入不可确认、模型来源不可证明受控、硬预算无法保障、或外部副作用完成态无法证明，一律拒绝启动或安全暂停，不静默降级至个人模型或盲目重放。

---

<a id="s2"></a>
## 2. 架构与职责划分

<a id="s2-1"></a>
### 2.1 系统拓扑与数据流总览

```mermaid
flowchart TB
    subgraph Client["OutcomeGo 客户端（桌面 / 移动 / Web）"]
        UI["对话 / Outcome / 人工核实卡片\n（企业态隐藏全部模型设置，仅显只读本人 Token 用量）"]
    end

    subgraph Instance["企业员工实例（apps/server + apps/worker）"]
        Gate["准入与所有权守卫\n（空间态 / Bot 单一所有者 / Hub 003 准入策略）"]
        Disp["回合调度与状态投影\n（runtime-dispatch / projection）"]
        Meter["幂等计量聚合与待核实管理\n（invocationId / unknown / paused_needs_verification）"]
    end

    subgraph Comp["单台受控电脑（apps/computer，预留 017.5 目标机上下文）"]
        Router["RuntimeRegistry\n（默认 PiAdapter / 可选 AcpAdapter）"]
        Pi["PiAdapter（默认保留）"]
        Acp["AcpAdapter（受控子进程 + 环境清洗 + 短期路由句柄）"]
        ToolGW["DynamicToolGateway + AccessMode + 副作用登记器"]
    end

    Hub["OutcomeGo Hub（Hub 003：白名单 / 统一模型网关 / 用量与硬预算策略）"]

    UI <--> Instance
    Gate <-->|准入清单 / 能力协商 / 模型路由凭证| Hub
    Meter -->|幂等用量与未知状态上报| Hub
    Disp <-->|POST /v1/turns & cancel & NDJSON 事件流| Router
    Router --> Pi
    Router --> Acp
    Pi --> ToolGW
    Acp --> ToolGW
    Pi -->|企业态仅走受控网关| Hub
    Acp -->|企业态强制仅走受控网关| Hub
```

<a id="s2-2"></a>
### 2.2 双仓与主仓模块职责

| 层级 / 模块 | 职责范围 | 明确不负责 |
| --- | --- | --- |
| **`Hub 003`（外部对端）** | 维护企业允许的 ACP 运行时白名单、统一模型供给网关、预算/硬预算阈值与费用核算、返回准入策略与本人只读 Token 汇总 | 不直接管理员工电脑子进程、不读取员工私聊或私人记忆 |
| **`packages/contracts`** | 定义 `RuntimeEngine`（`"pi" \| "acp"`）、ACP 准入策略信封、计量事件与状态枚举（`known`/`unknown`/`not_applicable`）、外部副作用与中断核实事件契约 | 不含运行时具体实现或供应商私有协议细节 |
| **`apps/server`** | 同步并校验 `Hub 003` 准入策略；封堵 Bot/模板/插件/API 绕过入口；校验 Bot 单一所有者与世代号；承接用量只读查询（脱敏隐藏模型/预算）与中断人工核实指令；在停权/离职交接时下发 ACP 终止与剥离命令 | 不展示模型名/供应商/账号/密钥/费用/企业预算/他人用量 |
| **`apps/worker`** | 在 `dispatchComputerTurn` 围栏内下发带策略信封的回合请求；投影 Pi 与 ACP 统一事件；转发幂等计量事件；在硬预算暂停或外部副作用未明时进入暂停态且禁止自动重放 | 不在外部进度不明时做盲目重试或自动验收 |
| **`apps/computer`** | 通过 `RuntimeRegistry` 保持 `PiAdapter` 默认行为，实现 `AcpAdapter` 受控子进程拉起、环境变量清洗、模型网关强绑定、工具网关代理、副作用记录与进程组级强制取消 | 不允许子进程直接访问宿主私密环境变量或个人模型凭据 |

<a id="s2-3"></a>
### 2.3 现有代码复用与差距盘点（真实路径）

| 真实代码路径 | 现有能力（直接复用） | 本规格改造点（填补差距） |
| --- | --- | --- |
| `packages/contracts/src/inference.ts` | `PI_RUNTIME_ENGINE = "pi"`、`RUNTIME_ENGINES`、`isRuntimeEngine` | 扩展 `ACP_RUNTIME_ENGINE = "acp"` 并新增 `AcpRuntimeDescriptor`、`RuntimeAdmissionPolicy`、`RuntimeUsageReport` 等类型，默认仍为 `"pi"`。 |
| `packages/contracts/src/service-protocol.ts` 与 `packages/contracts/src/index.ts` | `COMPUTER_API_PATHS.turns`、`turnCancel`、`ComputerTurnRequest`、`ComputerEvent`、`parseComputerEvent` | 为 `ComputerTurnRequest` 增加可选 `runtime` 与 `enterprisePolicy` 信封；为 `ComputerEvent` 增加 `usage.reported`、`side_effect.recorded` 及 `turn.completed` 暂停核实/硬预算状态载荷。 |
| `packages/db/prisma/schema.prisma` | `Bot.runtimeEngine String @default("pi")`、`ContextSession`、`Run` 模型 | 补充运行时适配器/配置标识、回合暂停核实原因与动作摘要字段、待补传计量表/字段（不改变现有 Pi 默认值）。 |
| `apps/computer/src/runtime.ts` 与 `apps/computer/src/runtime/events.ts`、`types.ts` | `ComputerRuntime` 回合调度、事件队列、`ActiveTurn`、`cancel()` | 抽取 `AgentRuntimeAdapter` 接口，将现有 Pi 逻辑封装为默认 `PiRuntimeAdapter`，新增 `AcpRuntimeAdapter`；消除 `runtimeEngine: "pi"` 硬编码，扩展 `TurnStatus` 覆盖暂停态。 |
| `apps/computer/src/agent-process.ts` | `spawnAgentProcess`、`signalAgentProcess`、`agentProcessGroupSignaler`、`sanitizedAgentEnvironment` | 直接复用于 ACP 子进程组启动、非特权降权、宿主密钥环境变量剥离与超时 `SIGTERM -> SIGKILL` 进程组强杀。 |
| `apps/computer/src/dynamic-tool-gateway.ts`、`apps/computer/src/runtime/tools.ts`、`access-mode.ts` | 第一方与 MCP 工具发现、参数校验、回合访问模式控制 | 为 ACP 工具回调提供统一代理层与副作用等级标注（只读 vs 外部写操作），拒绝越权工具调用。 |
| `apps/computer/src/runtime/inference-metrics.ts` | 无正文泄露的 Token 计数与时延指标框架 | 保留 Pi 扩展采集并新增统一 `UsageMeterSink`，将 Pi 与 ACP 的计量或“未知/不适用”状态转为结构化 `usage.reported` 事件。 |
| `apps/worker/src/projection.ts`、`runtime-dispatch.ts`、`inference-selection.ts`、`interrupted-progress.ts` | 事务派发围栏、引擎一致性检查、推理选择链、中断项收尾 | `projection.ts` 兼容 ACP 不透明会话句柄（不强求本地 Pi JSONL 路径）；`inference-selection.ts` 在企业态屏蔽个人/Bot/模板模型覆盖；中断收尾支持识别外部副作用并落入 `paused_needs_verification`。 |
| `packages/plugins/codex-host`、`packages/plugins/dsh-web` | 外部会话事件桥接、活动视图同步与断连标“状态未知”的交互经验 | 作为企业空间绕过风险重点纳管：企业态下若插件指向未受控外部模型或个人宿主登录态，由服务端策略守卫统一拦截禁止承接企业任务。 |

---

<a id="s3"></a>
## 3. 核心数据流与契约设计

<a id="s3-1"></a>
### 3.1 多运行时抽象与 Pi 默认保留

- 在 `apps/computer/src/runtime/` 下定义统一 `AgentRuntimeAdapter` 契约：
  - `engine: RuntimeEngine`（`"pi"` | `"acp"`）
  - `startTurn(request, policyContext, emit): Promise<ActiveTurnHandle>`
  - `cancelTurn(runId, reason): Promise<CancelResult>`
  - `disposeBotSessions(botId, reason): Promise<void>`（用于停权/离职交接彻底清理）
- `ComputerRuntime` 维护 `RuntimeRegistry`：未指定 `runtimeEngine` 或值为 `"pi"` 时始终路由至 `PiRuntimeAdapter`；个人空间独立部署不启动任何 ACP 校验或 Hub 调用。
- 预留 `targetComputerContext`（包含 `computerId`、隔离等级标签，单机默认绑定当前单台受控电脑），确保本规格在单台受控电脑独立验证通过后，与 `017.5` 多机路由器平滑对接。

<a id="s3-2"></a>
### 3.2 企业空间准入与模型来源强制校验流

1. **服务端预检（`apps/server` / `apps/worker`）**：
   - 识别当前空间为企业空间时，读取 `Hub 003` 下发的有效准入策略（含允许的 `acpAdapterId` 清单、允许版本范围、受控模型网关路由句柄与硬预算策略标志）。
   - 若 Bot 配置、导入模板、插件或外部会话尝试请求未在白名单内的 ACP 运行时，或声明需要员工个人账号/自备 Key/本机模型，直接以 `ACP_ADMISSION_DENIED` 拒绝。
   - 若 `Hub 003` 不可达且无未过期有效策略，按 Fail-Closed 拒绝新任务启动。
2. **受控电脑二次校验与强绑定（`apps/computer`）**：
   - `AcpRuntimeAdapter` 启动子进程前再次核对 `enterprisePolicy.modelSourceMode === "hub_managed"` 及短期模型路由句柄；若缺失或校验不通过，拒绝 `spawn`。
   - 通过 `sanitizedAgentEnvironment` 剥离全部本地与宿主敏感环境变量，仅注入指向受控本地/Hub 代理的短期路由配置，并禁止 ACP 运行时在企业态触发 OAuth 个人登录交互或读取个人模型配置文件。
   - 若企业态下 `codex-host`、`dsh-web` 等外部桥接插件无法证明其背后模型由 `Hub 003` 统一供给，由 `apps/server` 插件执行守卫拦截其承接企业任务（即使其返回用量字段也不予豁免）。

<a id="s3-3"></a>
### 3.3 受控执行授权、工具收口与所有者边界

- **进程与目录隔离**：复用 `agent-process.ts` 的 `spawnAgentProcess(..., { detached: true })` 创建独立进程组，限制工作目录为当前 Bot 获准目录，并绑定当前回合 `credentialScopeId`。
- **工具代理收口**：ACP 发出的工具执行请求不直接绕过宿主，而是经由 `AcpToolBridge` 转发至 `DynamicToolGateway` 与 `access-mode` 校验器；每个工具调用必须携带权限判定结果与副作用分类（`read_only` | `local_write` | `external_side_effect`）。
- **单一所有者校验**：每次发起 ACP 回合、恢复暂停回合或响应人工核实操作前，`apps/server` 校验操作者必须等于该 Bot 当前唯一所有者且匹配最新所有权世代号（对接 `017.4` 归属基线）；非所有者（含管理员、同事、访客）一律拒绝。

<a id="s3-4"></a>
### 3.4 计量上报、“未知/不适用”表达与硬预算暂停流

- **幂等计量事件（`usage.reported`）**：
  - ACP 每次模型调用沿用 [017.2 §4.3](../017.2-统一模型用量管理与自动回退/design.md) 的请求和回执约定。回执为 `{ invocationId, runId, botId, spaceId, ownerUserId, ownershipEpoch, costBearer, sideEffectPending, runtimeEngine: "acp", adapterId, usageStatus, inputTokens, outputTokens, cachedInputTokens, reasoningTokens, reportedAt }`。
  - `usageStatus` 使用 `known`、`unknown`、`not_applicable`。适配器的原始 `exact` 转为 `known`，`delayed` 转为 `unknown` 并等待补传。
  - `invocationId` 在调用前由 017.2 分配，同一请求重传或补报时复用。每次请求都携带当前归属版本、承担方与外部结果核实状态。
- **员工端只读视图规则**：
  - 严格对齐 `017.2`：客户端只展示当前企业本人的只读 Token 汇总，接口响应不得包含模型名、供应商、账号、密钥、单价/总费用、企业预算或他人用量。
  - 当区间内包含 `unknown` / `not_applicable` 记录时，前端明确渲染对应状态说明，**绝不将缺失值按 `0` 参与展示或伪造完整汇总**。
- **硬预算暂停判定**：
  - 当 `Hub 003` 返回 `budgetAction = "pause"`（额度耗尽、项目预算耗尽或无法保证硬预算），`apps/worker` 立即向 `apps/computer` 发送取消/暂停信号，并将任务置为 `paused_budget`，向员工提示“当前企业额度或计量策略受限，任务已暂停”且不泄露具体预算数值。

<a id="s3-5"></a>
### 3.5 外部副作用登记与异常中断核实流

1. **副作用预登记**：当工具网关检测到 `external_side_effect` 类调用（如对外发邮件、消息投递、外部系统写入、远端仓库推送）时，在调用发出前写入 `pending` 副作用记录（含 `actionId`、动作类型、脱敏目标摘要、发起时间），收到确定回执后更新为 `confirmed` 或 `failed_no_effect`。
2. **中断判定**：当回合遭遇进程意外退出、模型切换中止、网络断连、超时或宿主重启时，检查当前回合副作用表：
   - 若存在任意状态为 `pending` 或 ACP 自身报告外部动作结果不明的记录，进入 `paused_needs_verification`，禁止自动重放与自动接力。
   - 若确认无任何外部副作用且处于只读/本地可幂等阶段，可按 `Hub 003` 策略进行有限等待或由用户决定重试（单侧控流，禁止客户端/实例/Hub 叠加重试）。
3. **人工核实闭环**：员工端展示本次中断的动作清单摘要（不含私密正文），仅允许当前 Bot 唯一所有者选择“已核实完成并继续”、“未发生副作用，重试当前步”或“终止任务”，并在恢复前重新校验企业准入与所有权有效性。

---

<a id="s4"></a>
## 4. 状态模型与失败处理

<a id="s4-1"></a>
### 4.1 ACP 回合状态流转

| 状态 | 含义 | 进入条件 | 退出条件 |
| --- | --- | --- | --- |
| `pending_admission` | 等待准入与所有权校验 | 收到 ACP 回合请求 | 校验通过进入 `running`；失败进入 `rejected_policy` |
| `running` | 受控子进程正常执行中 | 双重准入与短期路由句柄校验通过 | 正常完成（`completed`）、用户取消（`cancelled`）、预算/策略暂停（`paused_budget`）、中断待核实（`paused_needs_verification`）或安全失败（`failed`） |
| `rejected_policy` | 企业准入或模型来源校验拦截 | 未在白名单、来源不可控、Hub 不可确认策略或越权调用 | 终态（仅提示原因，不降级） |
| `paused_budget` | 硬预算或计量不可保障暂停 | `Hub 003` 硬预算触发或计量不足以保证硬预算 | `Hub 003` 解除限制且所有者确认恢复，或终止 |
| `paused_needs_verification` | 外部副作用结果不明，等待人工核实 | 异常中断时存在 `pending` 或不可证明外部动作 | Bot 唯一所有者核实后手动选择续办、重试或终止 |
| `cancelled` / `failed` / `completed` | 终态 | 协作取消/进程组强杀完成、确定性失败或正常交付 | 终态（`completed` 不可被迟到事件覆盖） |

<a id="s4-2"></a>
### 4.2 Fail-Closed 失败处理矩阵

| 失败 / 异常场景 | 影响范围 | 安全处理策略 | 严格禁止行为 |
| --- | --- | --- | --- |
| ACP 需要个人登录、自带 Key 或直连第三方/本机模型 | 企业任务启动 | 直接 `rejected_policy`，返回清晰原因并记录无正文审计事件 | 凭“可计量”豁免、提示员工填写个人 Key、静默转个人空间 |
| `Hub 003` 失联或准入策略过期无法确认 | 企业新回合 / 在途回合 | 拒绝新 ACP 启动，暂停依赖策略的在途 ACP 任务 | 放行未确认策略的 ACP 运行、自动切回个人模型 |
| 计量延迟、缺失或席位模式 | 用量展示与预算控制 | 员工端显“未知/不适用”；无法保证硬预算时立即暂停（`paused_budget`） | 将未知计量按 `0` 记账、向员工展示企业预算或模型成本 |
| 模型切换/进程崩溃/断连且外部写操作结果不明 | 在途 ACP 回合 | 落入 `paused_needs_verification`，展示动作摘要待负责人核实 | 盲目承诺无缝接力、整段重放历史步骤、假设成功自动验收 |
| ACP 子进程不响应协议取消 | 取消 / 撤权 / 超时 | 宽限超时后经 `agentProcessGroupSignaler` 对进程组发 `SIGTERM -> SIGKILL` 并吊销短期路由句柄 | 留存孤儿进程继续消耗企业模型或执行外部写操作 |
| 员工临时停权、撤权或离职直接交接同一企业 Bot | 该员工全部关联 ACP 会话 | 立即强杀进程组、撤销路由句柄、剥离前任 ACP 会话 ID/日志/凭据；接任人仅以全新会话启动 | 让前任旧会话继续运行、向接任人暴露前任私聊/私人记忆/ACP 会话态 |

<a id="s4-3"></a>
### 4.3 停权与离职交接清理边界

与 `017.4` 协同的 ACP 清理清单：
1. **即时断流**：收到停权或离职转交前冻结指令后，调用 `ComputerRuntime.disposeBotSessions(botId, reason)` 终止所有关联 ACP 进程组并吊销路由句柄。
2. **状态剥离**：清除该 Bot 在受控电脑上落盘的 ACP 外部会话句柄、临时工作缓冲、会话诊断缓存与绑定凭据；保留经 `017.4` 确认可随 Bot 迁移的角色配置与获准业务知识（不包含前任私聊、私人记忆、个人偏好与旧 ACP 历史）。
3. **全新接管**：交接至本企业指定有效接任人后，同一企业 Bot 若再次启用已准入 ACP，必须新建全新 `contextSessionId` 与 ACP 会话，且校验新所有者世代号后方可启动。

---

<a id="s5"></a>
## 5. 兼容性与验证策略

<a id="s5-1"></a>
### 5.1 Pi 兼容与三方版本门禁

- **个人空间零侵入**：未连接 Hub 时，`Bot.runtimeEngine` 默认 `"pi"`，所有现有配置、接口与本地存储格式保持不变。
- **三方版本与能力协商**（复用 `packages/contracts/src/version-compatibility.ts`）：
  - 旧客户端（无法隐藏模型设置或无法渲染“未知/不适用”与人工核实卡片）：禁止进入企业空间或禁止触发 ACP 任务。
  - 旧员工实例（缺少 `acp_enterprise_admission` 能力声明）配新 Hub：禁止启用企业 ACP，默认 Pi 能力按 `017.2` 策略受控运行。
  - 新员工实例配旧 Hub（未下发 ACP 准入白名单）：企业空间 ACP 入口保持关闭，仅运行默认 Pi。

<a id="s5-2"></a>
### 5.2 单机独立验证与 `017.5` 多机联调衔接

- **单台受控电脑独立验证**：使用单台受控电脑 + 模拟/测试用 `Hub 003` 准入与计量桩，即可完整验证默认 Pi 回归、A 类不可控来源 ACP 拦截、B 类受控 ACP 执行、工具权限收口、计量未知/硬预算暂停、进程崩溃外部副作用核实以及离职交接清理。
- **多机联调接口（对接 `017.5` 与 `Hub 004`）**：`ComputerTurnRequest` 仅透传 `targetComputerContext`（目标电脑标识与隔离等级），`AcpRuntimeAdapter` 进程生命周期与暂停核实状态均绑定 `(runId, computerId)`；待 `017.5` 上线后，仅需补充跨机路由与专属机离线禁降级的联合验证（见 [`docs/README.md` S6.7](docs/README.md#s6-7)）。

<a id="s5-3"></a>
### 5.3 追溯验证映射

| 需求 | 设计章节 | 对应任务 | 验收场景 |
| --- | --- | --- | --- |
| [需求 1](requirements.md#r1) | [§2](#s2)、[§3.1](#s3-1)、[§5.1](#s5-1) | [1.1–1.2](tasks.md#t1-1) | [S6.1](docs/README.md#s6-1) |
| [需求 2](requirements.md#r2) | [§2.2](#s2-2)、[§3.2](#s3-2)、[§4.2](#s4-2) | [2.2](tasks.md#t2-2) | [S6.2](docs/README.md#s6-2) |
| [需求 3](requirements.md#r3) | [§3.3](#s3-3)、[§4.3](#s4-3) | [2.1、2.3](tasks.md#t2-1) | [S6.3](docs/README.md#s6-3)、[S6.6](docs/README.md#s6-6) |
| [需求 4](requirements.md#r4) | [§3.4](#s3-4)、[§4.2](#s4-2) | [3.1](tasks.md#t3-1) | [S6.4](docs/README.md#s6-4) |
| [需求 5](requirements.md#r5) | [§3.5](#s3-5)、[§4.1](#s4-1)、[§4.2](#s4-2) | [3.2](tasks.md#t3-2) | [S6.5](docs/README.md#s6-5) |
| 单机独立与多机衔接 | [§5.2](#s5-2) | [3.3](tasks.md#t3-3) | [S6.1–S6.7](docs/README.md) |

---

<a id="s6"></a>
## 6. 风险与未决事项

### 6.1 主要风险

1. **隐式模型绕过通道**：外部 ACP 二进制可能尝试读取默认家目录配置文件（如 `~/.config/...`）或通过内置终端/网络直连外部模型 API；需在 `AcpRuntimeAdapter` 中结合环境隔离、受控工作目录与 `computer-network-policy-service.ts` 出口规则联动防护。
2. **第三方插件成为后门**：现有 `codex-host`、`dsh-web` 等 MCP 插件可触发宿主侧外部会话，若不纳入企业准入守卫，易绕过模型单源约束。
3. **ACP 协议版本差异**：不同 ACP 实现对取消信号、工具权限回调与 Token 用量字段的上报精细度存在差异，必须以“不完整即标未知、不可证明即待核实”兜底。

### 6.2 未决事项（待与业务及 `Hub 003`/`Hub 004` 联合确认，本草案不擅定）

1. **延迟回执的核对周期**由 Hub 003 决定。无法保证硬预算时立即暂停，不等待对账周期。
2. **席位制/不可拆分计量的员工端展示文案**：当企业准入某类按席位结算的受控 ACP 运行时，员工端只读 Token 视图中“不适用”的最终展示维度与归类方式（关联 `017.2`、`Hub 003`）。
3. **受控网络出口强制白名单粒度**：是否要求在受控电脑网络层对 ACP 进程级阻断一切非 Hub 网关模型域名直连，还是由容器级统一代理强制拦截（关联 `017.5`、`Hub 004`）。
4. **个人空间 ACP 开放节奏**：个人独立部署是否与企业空间同步开放本地 ACP 配置界面，或先仅作为受控实验开关提供。

<a id="planned-modules"></a>
## 拟新增模块与现有目录

下表区分工作树中已有的目录与本规格建议新增的文件。实际划分可在实现时调整，任务清单按文件名引用。

| 已有目录 | 拟新增文件 |
| --- | --- |
| `apps/computer/src/runtime` | `acp-adapter.ts` |
| `apps/computer/src/runtime` | `acp-tool-bridge.ts` |
