# 需求文档 - 多 Agent 运行时与 ACP 接入（017.6）

状态：Draft

[总览](README.md) · [设计文档](design.md) · [任务清单](tasks.md) · [验收场景](docs/README.md) · [父规格 017 需求 6](../017-企业空间接入与协作/requirements.md#r6)

## 简介

OutcomeGo 当前以 Pi（`@earendil-works/pi-coding-agent`）作为唯一内置 Agent 运行时，在个人与企业通用任务中已形成稳定的会话、工具网关、上下文压缩与中断恢复链路。但在编码、专项分析与专业自动化等场景下，用户和企业需要通过 ACP（Agent Client Protocol）接入外部专业 Agent 运行时。

若直接以非受控方式接入外部 Agent，在企业空间会带来四类核心风险：绕过 Hub 统一模型供给（例如要求员工登录个人账号或直连个人 API Key）、突破 Bot 单一所有权与工作区权限边界、产生缺失或失真的 Token 用量数据破坏预算控制、以及在异常中断后因外部进度不明而重复触发外部副作用。本规格定义主仓在不破坏 Pi 默认体验和个人独立部署的前提下，落地受控的多运行时抽象与 ACP 接入能力，并支持在单台受控电脑上独立完成验证。

## 术语表

- **System**：OutcomeGo 主仓侧多端客户端、服务端（`apps/server`）、调度器（`apps/worker`）与受控电脑运行时（`apps/computer`）的整体实现。
- **Pi 运行时**：OutcomeGo 内置默认 Agent 运行时（`runtimeEngine = "pi"`），个人空间与未显式启用 ACP 的企业任务默认使用。
- **ACP 运行时**：通过标准 ACP 客户端协议接入的外部 Agent 运行时（`runtimeEngine = "acp"`），作为受控子进程或受控会话在目标电脑上运行。
- **模型来源受控**：该 ACP 运行时在企业空间执行期间，所有模型推理调用均经由 OutcomeGo 与 `Hub 003` 统一提供的受控网关或临时代理凭据路由，不依赖员工个人登录态、个人订阅、自定义 Key 或本机未受控模型。
- **外部副作用**：对受控沙箱之外系统产生的不可幂等影响（如发送邮件/消息、外部系统写入、代码推送、发起外部工单或支付/审批动作）。
- **Hub 编号引用**：本文档跨仓仅引用 `Hub 003`（模型供给、ACP 准入、用量与硬预算）、`Hub 004`（多机与运行时资源治理）、`Hub 001`（方向总纲），不依赖 Hub 私有仓库路径。

## 范围说明

### In Scope

- 保留 Pi 为默认运行时，扩展主仓 `RuntimeEngine` 契约与 `apps/computer`/`apps/worker` 多运行时调度抽象。
- 实现 ACP 客户端协议适配层，在单台受控电脑内完成生命周期管理、事件映射、工具网关代理与安全取消。
- 落实企业空间 ACP 准入检查：对接 `Hub 003` 白名单与模型来源受控校验，拦截模板、插件、配置与外部会话绕过路径。
- 落实执行授权收口、Bot 单一所有者约束以及停权/离职直接交接同一企业 Bot 时的 ACP 进程终止与前任隐私隔离。
- 实现 ACP 用量幂等上报 `Hub 003`、员工端只读 Token 视图中的“未知/不适用”表达（绝不填零）以及硬预算无法保证时的自动暂停。
- 实现异常中断后的外部副作用登记与人工核实暂停流程，不盲目重放。

### Out of Scope

- Hub 管理后台的 ACP 白名单配置界面、企业模型多账号池调度、费用账本与预算报表（归 `Hub 003`）。
- 多台受控云电脑的池化调度、隔离等级路由与换机排空实现（归 `017.5` 与 `Hub 004`；本规格仅预留目标电脑上下文契约，并在单机独立验证之外定义多机联调验收点）。
- 预设或绑定特定商业第三方 ACP Agent 供应商名单；本规格面向标准 ACP 协议与可配置准入元数据。

## 现有代码复用与缺口基线

| 领域 | 现有可复用代码（真实路径） | 当前核心缺口 |
| --- | --- | --- |
| 运行时枚举与协议 | `packages/contracts/src/inference.ts`（`PI_RUNTIME_ENGINE`、`RUNTIME_ENGINES`、`isRuntimeEngine`）；`packages/contracts/src/service-protocol.ts`（`COMPUTER_API_PATHS.turns`、`turnCancel`、`parseComputerEvent`）；`packages/contracts/src/index.ts`（`ComputerTurnRequest`、`ComputerEvent`）；`packages/db/prisma/schema.prisma`（`Bot.runtimeEngine @default("pi")`） | `RUNTIME_ENGINES` 仅含 `"pi"`；`ComputerTurnRequest` 缺少运行时准入策略与模型路由约束字段；`ComputerEvent` 缺少幂等计量事件及“待人工核实/硬预算暂停”终态语义。 |
| 电脑运行时与进程管理 | `apps/computer/src/runtime.ts`（`ComputerRuntime`）；`apps/computer/src/agent-process.ts`（`spawnAgentProcess`、`signalAgentProcess`、`agentProcessGroupSignaler`、`sanitizedAgentEnvironment`）；`apps/computer/src/main.ts`（`/v1/turns` 与 `/v1/turns/:runId/cancel`） | `ComputerRuntime` 直接耦合 `@earendil-works/pi-coding-agent` 且在 `runtime.ts` 与 `runtime/events.ts` 硬编码 `runtimeEngine: "pi"`；尚无 `AgentRuntimeAdapter` 抽象与 ACP 客户端适配层。 |
| 工具权限与指标采集 | `apps/computer/src/dynamic-tool-gateway.ts`；`apps/computer/src/runtime/tools.ts`；`apps/computer/src/runtime/access-mode.ts`；`apps/computer/src/runtime/inference-metrics.ts`（无正文泄露的 Token/耗时指标） | `inference-metrics.ts` 仅挂载 Pi 扩展事件且仅打印日志，未形成面向 Server/`Hub 003` 的幂等用量上报通道；ACP 工具调用尚未接入 `dynamic-tool-gateway` 与 `access-mode` 权限收口。 |
| Worker 调度与投影 | `apps/worker/src/runtime-dispatch.ts`（`dispatchComputerTurn` 事务围栏）；`apps/worker/src/projection.ts`（`session.attached` 引擎一致性校验）；`apps/worker/src/inference-selection.ts`；`apps/worker/src/interrupted-progress.ts` | `projection.ts` 强假设本地 Pi JSONL `sessionPath`；`inference-selection.ts` 未在企业态屏蔽 Bot/Routine/Role 自定义覆盖；异常中断仅做通用 `finalizeInterruptedItems`，缺少外部副作用待核实暂停态。 |
| 外部会话插件参考 | `packages/plugins/codex-host`（stdio MCP 桥接与事件唤醒）；`packages/plugins/dsh-web`（Remote MCP、Webhook 与同步中断标记“状态未知”） | 两者依赖外部宿主自身模型与登录态，不能直接满足企业模型单源红线；在企业空间须纳入统一准入与拦截，防止成为绕过通道。 |

---

## 需求

<a id="r1"></a>
### 需求 1：默认 Pi 运行时保留与多运行时统一抽象

**用户故事：** 作为个人用户与企业员工，我希望未启用 ACP 的任务继续默认使用 Pi 运行时且体验完全不变，同时系统具备清晰的多运行时调度抽象，以便在单台受控电脑上安全引入 ACP 而不影响既有稳定性。

#### 验收标准

1. WHEN 个人空间或企业空间创建 Bot 或发起任务且未显式启用 ACP 运行时 THEN System SHALL 默认使用 Pi 运行时（`runtimeEngine = "pi"`），既有会话续接、工具调用、上下文压缩、取消与中断恢复行为保持向后兼容。
2. WHEN 系统通过统一运行时调度接口启动或取消任意已注册运行时（Pi 或 ACP）的回合 THEN System SHALL 复用统一的回合请求、事件流（`session.attached`、`item.*`、`agent.delta`、`turn.completed`）与取消协议，不要求客户端感知底层引擎实现细节。
3. WHEN 在单台受控电脑环境执行本规格的全部核心功能（Pi 默认运行、ACP 启动、准入拦截、计量上报与中断暂停） THEN System SHALL 无需部署多台云电脑或依赖 `017.5` 即可独立完成运行与验证，同时保留目标电脑上下文字段以便后续与 `017.5` 联调。
4. WHEN 个人空间独立部署运行且未连接任何 Hub THEN System SHALL 保持完全离线于 Hub 的独立运行能力；若个人用户本地显式配置 ACP 运行时，不强依赖企业准入策略。

[设计 §2](design.md#s2) · [设计 §3.1](design.md#s3-1) · [任务 1.1–1.2](tasks.md#t1-1) · [验收场景 S6.1](docs/README.md#s6-1)

---

<a id="r2"></a>
### 需求 2：企业空间 ACP 准入与模型来源强制管控

**用户故事：** 作为企业员工与平台治理方，我希望在企业空间只能启动经 `Hub 003` 准入且模型来源完全受 Hub 管控的 ACP Agent，以便确保企业任务绝不误用个人账号、自定义模型或本机模型。

#### 验收标准

1. WHEN 企业空间尝试启动 ACP 运行时 THEN System SHALL 在服务端与受控电脑启动前双重校验该运行时是否处于 `Hub 003` 当前有效的企业准入清单中，且其模型调用链路是否强制指向 Hub 统一提供的模型网关。
2. WHEN 任意 ACP Agent 需要员工另行登录个人模型账号、读取员工个人 API Key/OAuth 凭据、直连第三方模型端点或调用本机自建模型 THEN System SHALL 强制拒绝其承接企业任务并向用户展示明确拒入原因，即使该 Agent 声称可完整统计 Token 用量也不得豁免。
3. WHEN 历史 Bot 配置、导入的角色/工作流模板、插件（含外部会话桥接类插件）、命令行参数或环境变量试图在企业空间指定未准入 ACP 运行时或覆盖个人模型来源 THEN System SHALL 一律拦截或忽略模型覆盖项，严禁静默降级至个人空间或个人模型。
4. WHEN Hub 失联、准入策略缓存过期无法确认或 `Hub 003` 动态撤回某 ACP 运行时准入 THEN System SHALL 采取安全失败（Fail-Closed）策略，拒绝新回合启动并暂停受影响的在途 ACP 任务。
5. WHEN 员工在企业空间查看任意端（桌面、移动、Web）设置或 ACP 任务信息 THEN System SHALL 继续隐藏全部模型名称、供应商、账号、密钥、推理档位与自定义模型入口，仅保留符合 `017.2` 约定的只读个人 Token 用量入口。

[设计 §2.2](design.md#s2-2) · [设计 §3.2](design.md#s3-2) · [任务 2.2](tasks.md#t2-2) · [验收场景 S6.2](docs/README.md#s6-2)

---

<a id="r3"></a>
### 需求 3：受控执行授权、单一所有者隔离与离职交接保护

**用户故事：** 作为企业 Bot 所有者与接任员工，我希望 ACP 子进程只能在我的 Bot 授权范围与工作目录内执行工具，并且在我停权或离职将原企业机器人直接交接给指定同事时，系统彻底终止旧 ACP 会话并隔离我的私人上下文与凭据，以便保障安全与隐私边界。

#### 验收标准

1. WHEN 获准 ACP 运行时在受控电脑启动 THEN System SHALL 以非特权受控进程方式启动并清洗敏感宿主环境变量（复用 `agent-process.ts` 的最小环境策略），仅注入当次受控运行所需的最小短期路由句柄，严禁暴露宿主数据库凭据、长期主密钥或其他 Bot 的环境信息。
2. WHEN ACP 运行时请求执行文件、终端、浏览器、MCP 或外部连接器工具 THEN System SHALL 将其权限校验统一收口至 OutcomeGo 工具网关与当前回合访问模式（`access-mode`），任何超出当前 Bot 与任务授权范围的调用均被拒绝并记录无内容泄露的审计事件。
3. WHEN 企业空间任意 Bot 处于正常运行态 THEN System SHALL 校验请求方为该 Bot 当前唯一所有者及有效所有权世代号，禁止管理员、同事或协作者借 ACP 通道共享或代控他人 Bot。
4. WHEN 员工发生临时停权、撤权或离职直接交接同一企业 Bot 给指定接任人 THEN System SHALL 立即向关联 ACP 进程组发送终止信号、撤销其受控路由句柄，并剥离前任的 ACP 外部会话标识、会话日志、私聊上下文与个人凭据；接任人启用该原 Bot 时须以全新会话启动，不可读取或恢复前任私人内容或会话状态。

[设计 §3.3](design.md#s3-3) · [设计 §4.3](design.md#s4-3) · [任务 2.1、2.3](tasks.md#t2-1) · [验收场景 S6.3、S6.6](docs/README.md#s6-3)

---

<a id="r4"></a>
### 需求 4：ACP 用量计量、未知状态表达与硬预算暂停

**用户故事：** 作为企业员工与企业预算管理方，我希望经准入的 ACP 任务按实际调用准确上报用量给 `Hub 003`，在员工端仅展示本人当前企业的只读 Token 信息且如实标注缺失状态，并在无法保证企业硬预算时自动暂停，以便兼顾账务真实性与费用可控。

#### 验收标准

1. WHEN 经企业准入且模型来源受控的 ACP 运行时产生可核对的模型调用用量 THEN System SHALL 生成带幂等事件键（`invocationId`）的结构化计量事件并回传 `Hub 003`，网络重试重复上报不得导致重复计费或重复累加。
2. WHEN 员工在企业空间查看本人只读“Token 用量” THEN System SHALL 仅展示本人在当前企业的只读汇总信息，不展示模型名、供应商、账号、密钥、采购成本、企业预算或他人用量；当 ACP 存在统计延迟、部分步骤计量缺失或采用席位/不可拆分计量模式时，须明确标示“未知”或“不适用”，绝不以 `0` 填补或借用其他空间数据。
3. WHEN `Hub 003` 对当前企业、项目或任务配置了硬预算限制，且 ACP 运行时因计量缺失或延迟无法保证硬预算，或额度已耗尽 THEN System SHALL 在安全点暂停该 ACP 任务并向员工提示原因（不泄露企业预算金额），等待授权处理，严禁继续放行或回退个人模型。
4. WHEN 计量上报链路短时不可达但任务尚未触及硬预算暂停条件 THEN System SHALL 在本地保留待补传的幂等计量队列并在恢复后补报，同时在员工端对应区间诚实显示“统计延迟/未知”而非虚假零值。

[设计 §3.4](design.md#s3-4) · [设计 §4.2](design.md#s4-2) · [任务 3.1](tasks.md#t3-1) · [验收场景 S6.4](docs/README.md#s6-4)

---

<a id="r5"></a>
### 需求 5：ACP 异常中断处理与外部副作用人工核实

**用户故事：** 作为企业任务负责人，我希望在 ACP 任务遭遇模型切换、进程崩溃、超时、取消或网络断连时，系统能够区分安全只读步骤与可能已产生外部副作用的步骤，对无法证明结果的步骤暂停并交我核实，以便避免重复发信、重复写入或静默漏做。

#### 验收标准

1. WHEN 用户主动取消、撤权中断或系统超时终止正在运行的 ACP 回合 THEN System SHALL 先通过 ACP 协议发起协作取消，超时未退出则终止整个受控进程组并清理临时句柄，确保不残留孤儿进程继续对外产生调用。
2. WHEN ACP 回合在执行过程中因企业模型切换、ACP 进程意外退出、连接断开或宿主重启而中止，且本次回合中存在已发起但未收到确定终态回执的外部副作用动作（或无法证明外部动作是否完成） THEN System SHALL 将任务置为“待人工核实（`paused_needs_verification`）”暂停态，展示已记录的动作摘要与中断边界，交由负责人核实后手动选择继续、标记已完成或终止。
3. WHEN 任务处于外部进度不可证明的中断状态 THEN System SHALL 严禁承诺无缝自动接力、严禁自动整段重放历史步骤、严禁假设动作已成功并自动推进验收。
4. WHEN ACP 在尚未触发任何外部副作用的纯只读/分析阶段发生可恢复异常且仍在 `Hub 003` 授权范围内 THEN System SHALL 按有限重试与清晰状态提示处理，且客户端、员工实例与 `Hub 003` 不得叠加放大重试。

[设计 §3.5](design.md#s3-5) · [设计 §4.1](design.md#s4-1) · [任务 3.2](tasks.md#t3-2) · [验收场景 S6.5](docs/README.md#s6-5)

---

## 非功能需求

### 非功能需求 1：隔离与兼容

1. WHEN 既有个人部署或企业默认 Pi 任务升级至包含本规格的版本 THEN System SHALL 无需数据迁移破坏或人工重配即可继续正常使用 Pi，且不引入对 ACP 二进制或 Hub 的启动强依赖。
2. WHEN 客户端、企业员工实例或 `Hub 003` 存在版本差异 THEN System SHALL 通过能力协商决定是否开放 ACP；缺少准入校验或模型隐藏能力的旧端或旧实例不得在企业空间启用 ACP。

### 非功能需求 2：可靠性与安全失败

1. WHEN ACP 子进程崩溃、协议输出畸形、内存超限或失联 THEN System SHALL 将故障隔离在当前回合内，不影响同台受控电脑上的默认 Pi 运行时或其他正常任务。
2. WHEN 出现策略不可确认、计量不满足硬预算或外部进度不可证明等任一高风险边界 THEN System SHALL 严格执行 Fail-Closed 暂停，并保证取消与用量上报具备幂等性。

### 非功能需求 3：可观测性与隐私保护

1. WHEN 发生 ACP 准入拒绝、工具越权拦截、硬预算暂停、异常中断核实或离职交接清理 THEN System SHALL 输出不含私聊正文、提示词正文、原始密钥或模型敏感配置的结构化事件，便于定位问题与追溯责任人。

## 成功定义

- 个人与企业默认 Pi 路径零回归，全部现有 `apps/computer`、`apps/worker` 与 `packages/contracts` 围绕 Pi 的核心测试继续通过。
- 在单台受控电脑上可独立完成 S6.1–S6.6 全部验收场景的闭环验证（含不可控来源 ACP 100% 拦阻、缺失计量不填零、硬预算暂停、外部副作用中断不重放、离职交接彻底清理 ACP 运行态）。
- 预留的多机上下文契约清晰无冲突，后续与 `017.5` 联调时无需重写 ACP 适配层或计量/核实协议。
