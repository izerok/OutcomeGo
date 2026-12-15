# 设计文档 - 多云电脑管理与机器人执行环境分配（017.5）

状态：Draft（架构与接口设计基线，尚未实现）

[总览](README.md) · [需求](requirements.md) · [任务清单](tasks.md) · [验收场景](docs/README.md) · [上级总纲 017 设计 §3.5](../017-企业空间接入与协作/design.md#s3-5)

<a id="s1"></a>
## 1. 概述

### 1.1 目标

1. 将 OutcomeGo 主仓的单一 `Computer` 通信模型（`OUTCOMEGO_COMPUTER_URL`）升级为可管理多台受控云电脑与限定授权本机的统一执行环境路由层。
2. 建立 Bot 级与任务级的设备绑定、隔离等级强校验、工作目录/浏览器/网络策略分机隔离及纯问答免图形桌面执行能力。
3. 以 Fail-Closed 原则落实专属环境故障不降级、受控本机限定授权与即时撤回、换机排空防重放，以及停权离职时的交接资产保全与环境防残留。
4. 保持个人独立部署零侵入、零配置回归，并与 `Hub 004`、`Hub 008`、`Hub 003` 通过版本化契约解耦协作。

### 1.2 覆盖需求

- [需求 1：多云电脑目标注册、隔离与按需路由](requirements.md#r1)
- [需求 2：专属环境强校验与故障不降级](requirements.md#r2)
- [需求 3：受控本机限定授权与即时撤回](requirements.md#r3)
- [需求 4：换机排空、旧机撤权与未确认外部操作保护](requirements.md#r4)
- [需求 5：停权冻结、离职交接保全与回收防残留](requirements.md#r5)

### 1.3 设计与技术约束

- **运行时与存储**：沿用现有 TypeScript/Bun（`apps/server`、`apps/worker`、`apps/computer`、`packages/contracts`）与 PostgreSQL + Prisma（`packages/db/prisma/schema.prisma`）。
- **双仓解耦**：不直连 Hub 数据库，不引用 Hub 私有路径，不复制底层虚机/容器编排；所有来自 `Hub 004` 的环境分配与隔离策略均通过公开、版本化的同步契约进入主仓。
- **不擅定未决选型**：底层云电脑形态（容器/虚机/云桌面）、具体隔离等级命名表、物理擦除介质机制与容量上限由 `Hub 004` 定义，主仓采用可配置等级序/标签匹配模型。
- **既有红线继承**：企业空间内所有环境强制仅走 Hub 统一模型，员工端仅见当前企业本人只读 Token 用量（`017.2` / `Hub 003`）；Bot 始终单一所有者，离职原 Bot 经 Hub 授权直接转交新所有者并彻底隔离前任私人内容（`017.4` / `Hub 008`）。

---

<a id="s2"></a>
## 2. 责任边界与总体架构

### 2.1 双仓职责分工

| 能力领域 | OutcomeGo 主仓负责（本 Spec 覆盖） | Hub 负责（仅按编号引用） |
| --- | --- | --- |
| 云电脑池与生命周期 | 接收并同步本人获准电脑清单、维护本地目标路由表与健康状态、执行排空/冻结/擦除确认 | 创建、调度、扩缩、监控与物理销毁云电脑实例（`Hub 004`） |
| 隔离等级与环境绑定 | 校验 Bot/任务所需隔离等级与目标电脑匹配、隔离工作目录/浏览器配置/网络策略、纯问答跳过桌面 | 定义企业隔离等级体系、敏感岗位绑定规则与网络出口基准政策（`Hub 004`） |
| 受控本机授权 | 维护本机任务/能力级授权范围、经 `MachineRelay` 强制鉴权转发、即时撤权吊销 | 决定企业/部门是否允许本机接入及最大允许能力上限（`Hub 004`、`Hub 002`） |
| 换机与故障恢复 | 排空在途任务、释放接管租约、吊销旧机令牌、标记未知外部副作用待核实、专属机故障安全暂停 | 触发维护换机、提供新目标分配或审批改配请求（`Hub 004`） |
| 停权冻结与离职交接 | 冻结执行访问、核查待交接/已转交 Bot 资产保全门禁、清理前任文件/凭据/登录态 | 成员停权/离职状态裁决、指定唯一有效接任人、协调回收时序（`Hub 008`、`Hub 004`） |
| 模型与计量 | 全环境强制走 Hub 统一模型链路，不开放模型配置入口，仅展示本人只读 Token | 统一提供模型与预算核算（`Hub 003`） |

<a id="s2-2"></a>
### 2.2 系统拓扑与核心数据流

```mermaid
flowchart TB
    subgraph Client["客户端（桌面 / 移动 / Web）"]
        UI["Bot/任务视图与桌面接管（企业态隐藏模型设置，仅显只读 Token）"]
    end

    subgraph Hub["OutcomeGo Hub（外部治理面）"]
        H4["Hub 004：云电脑分配 / 隔离等级 / 换机 / 回收"]
        H8["Hub 008：停权 / 离职直接交接与保全状态"]
        H3["Hub 003：企业统一模型与只读 Token"]
    end

    subgraph Instance["企业员工实例（OutcomeGo Server + Worker）"]
        Reg["ComputerRegistry（多机注册表 + 健康探测）"]
        Router["ExecutionEnvironmentRouter（绑定校验 + 隔离门禁 + 禁降级）"]
        Drain["EnvironmentLifecycleCoordinator（排空 / 撤权 / 停权保全）"]
        Mach["MachineService + ScopeGuard（受控本机限定授权）"]
    end

    subgraph Targets["获准执行环境（单员工独占隔离）"]
        DefC["默认日常云电脑（default）"]
        DedC["敏感专属云电脑（dedicated，独立目录/浏览器/策略）"]
        EphC["临时云电脑（ephemeral，按需启停）"]
        Pure["纯问答无桌面执行链路（免开 Screen/Browser）"]
        Host["受控本机（HostMachine via MachineRelay）"]
    end

    H4 -->|分配/策略/换机/回收指令| Reg
    H8 -->|停权/待交接/已转交状态| Drain
    UI --> Router
    Reg --> Router
    Drain --> Reg
    Router -->|普通任务| DefC
    Router -->|敏感专属强校验| DedC
    Router -->|临时分配| EphC
    Router -->|纯问答直通| Pure
    Router -->|限定范围授权| Mach --> Host
    DefC & DedC & EphC & Pure -.->|统一模型调用| H3
```

**核心数据流：**

1. **同步与注册流**：企业员工实例启动或收到 `Hub 004` 分配变更事件后，由 `ComputerRegistry` 校验分配归属（当前企业 + 当前员工）与分配版本号，幂等更新本地 `Computer` 目标表与分机网络策略，并按目标独立执行 `/health/authenticated` 健康探测。
2. **路由与门禁流**：Server（`ScreenService`、`BotService`、`RunService`）与 Worker（`worker.ts`）不再直接调用全局 `this.computerFetch`，而是先调用 `ExecutionEnvironmentRouter.resolve(context)`：
   - 纯问答且无需图形/本地工具的任务直接进入无桌面推理模式（不调用 `/v1/screens/*`）。
   - 绑定 `dedicated` 或声明高隔离等级的任务必须精准命中归属本人、健康 `ready`、策略已同步且隔离等级满足要求的目标电脑；不满足则 Fail-Closed 返回暂停，**绝不降级**。
3. **本机限定流**：仅当企业策略允许且存在有效 `HostMachineGrant`（匹配设备、Bot/任务、能力白名单与有效期）时，才允许经 `MachineRelay` 转发至指定本机；撤权立即失效并切断会话。
4. **排空与保全流**：收到换机、停权或回收指令时，`EnvironmentLifecycleCoordinator` 先切状态至 `draining`/`frozen`，停止派发并取消或暂停在途任务、核查未知外部副作用、核验 `017.4` 待交接/已转交 Bot 保全清单，完成后才确认可回收并吊销旧机控制令牌。

---

<a id="s3"></a>
## 3. 核心组件、数据模型与接口契约

<a id="s3-1"></a>
### 3.1 现有代码改造映射

| 模块 | 现有文件 | 改造要点 |
| --- | --- | --- |
| 多机数据模型 | `packages/db/prisma/schema.prisma` | 扩展 `Computer`、`Bot`、`Run`、`OutcomeWorkItem`、`Routine`；分机化 `ComputerNetworkPolicy`/`ComputerDisplaySettings`/`BrowserNetworkSettings`；新增本机范围授权与环境操作审计表 |
| 跨进程协议契约 | `packages/contracts/src/service-protocol.ts`、`packages/contracts/src/computer-network-policy.ts` | 扩展环境隔离元信息、排空/擦除控制端点、隔离目录与浏览器 Profile 模式（`shared` vs `isolated`） |
| 多机路由与客户端 | `apps/server/src/app-service.ts`、`apps/worker/src/worker.ts`、`apps/server/src/services/snapshot/runtime-health.ts` | 用 `ComputerClientPool` + `ExecutionEnvironmentRouter` 替代单机 `this.computerUrl`/`this.computerFetch`；个人空间自动注册单默认 `Computer` 保持兼容 |
| 桌面与浏览器隔离 | `apps/server/src/services/screen-service.ts`、`apps/server/src/screen-vnc.ts`、`apps/computer/src/screen-broker.ts`、`apps/computer/src/browser/profile-authority.ts` | 按 `computerId` 寻址 VNC/Screen；按 Bot/隔离模式创建独立目录与独立 Chromium Profile（解除固定 `shared-profiles`）；支持免启桌面执行 |
| 网络策略分机治理 | `apps/server/src/services/computer-network-policy-service.ts`、`apps/server/src/services/browser-network-service.ts`、`apps/computer/src/computer-network-policy.ts` | 解除 `"global"` 单例键，改为按 `computerId` 下发与校验策略版本；禁止未授权本机自动成为高隔离电脑的浏览器出口 |
| 受控本机范围门禁 | `apps/server/src/services/machine-service.ts`、`apps/server/src/machine-relay.ts` | 在 `assertRoutable` 与 `callCapability` 前增加企业开关、任务/能力范围授权校验与撤权实时断链 |
| 排空与保全清理 | `packages/messaging/src/retired-agent-cleanup.ts`、`apps/server/src/services/run-service.ts`、`apps/computer/src/bot-agent-store.ts` | 拆分为“排空暂停”“旧机吊销”“保全核验”“彻底擦除”四阶段，杜绝回收误删待交接/已转交 Bot |

<a id="s3-2"></a>
### 3.2 核心数据结构设计

覆盖需求：[需求 1](requirements.md#r1)、[需求 2](requirements.md#r2)、[需求 3](requirements.md#r3)、[需求 4](requirements.md#r4)、[需求 5](requirements.md#r5)

#### 3.2.1 `Computer` 扩展字段（`outcomego_computer`）

| 字段 | 类型 | 必填 | 说明 | 约束 |
| --- | --- | --- | --- | --- |
| `id` | `UUID` | 是 | 本地主键（兼容既有记录） | 个人空间默认保留单条 `default` 记录 |
| `hubAllocationId` | `String?` | 否 | `Hub 004` 分配唯一标识 | 企业空间必填且唯一；个人空间为空 |
| `endpointUrl` | `String` | 是 | 云电脑控制面地址 | 仅实例内部使用，严禁透传至员工前端 |
| `viewerHost` | `String?` | 否 | 对应 VNC/Screen 代理目标主机 | 取代全局单一 `OUTCOMEGO_SCREEN_VIEWER_HOST` |
| `role` | `Enum` | 是 | `default` / `dedicated` / `ephemeral` | 同一员工实例至多 1 台活跃 `default` |
| `isolationTier` | `String` | 是 | 隔离等级标签（如标准/敏感/高敏，按 Hub 声明映射） | `isolationRank` 仅用于同体系防降级比较 |
| `isolationRank` | `Int` | 是 | 由 `Hub 004` 声明的有序安全级别值（默认 `0`） | 数值越大隔离越强，禁止向下兼容降级 |
| `lifecycleState` | `Enum` | 是 | `provisioning`/`ready`/`degraded`/`draining`/`frozen`/`revoked`/`reclaimed` | 见 [§4.2 状态流转](#s4-2) |
| `controlTokenEpoch` | `Int` | 是 | 控制凭据代际号 | 换机/撤权时递增，旧机凭据立即失效 |
| `allocationRevision` | `Int` | 是 | Hub 分配同步版本号 | 用于幂等去重与防乱序回滚 |
| `policyRevision` | `Int` | 是 | 已确认生效的网络/隔离策略版本 | 敏感机执行前须与期望版本一致 |
| `browserProfileMode` | `Enum` | 是 | `shared` / `isolated` | `dedicated` 与高隔离机强制 `isolated` |
| `expiresAt` | `DateTime?` | 否 | `ephemeral` 临时环境到期时间 | 到期自动触发排空 |

#### 3.2.2 Bot 与任务执行环境绑定字段

- **`Bot` 扩展**：
  - `assignedComputerId`（`UUID?`）：显式绑定的云电脑（`dedicated` 敏感 Bot 必填；普通 Bot 可为空表示随本人 `default` 机）。
  - `requiredIsolationTier`（`String?`）/ `requiredIsolationRank`（`Int @default(0)`）：最低隔离等级硬约束。
  - `environmentMode`（`Enum`：`default_shared` / `dedicated_isolated` / `ephemeral_per_task` / `headless_only`）。
  - `directoryScope`（`String`）：从全局共享 `workspaceRoot` 扩展为按 `computerId + botId`（隔离模式）或本人默认工作区（普通模式）定位。
- **`Run` / `OutcomeWorkItem` / `Routine` 扩展**：
  - `targetComputerId`（`UUID?`）：本次执行锁定的目标电脑。
  - `requiredIsolationRank`（`Int @default(0)`）：任务级敏感要求（取 Bot 与任务两者较高值）。
  - `desktopRequired`（`Boolean @default(false)`）：纯问答为 `false`，跳过图形桌面初始化。
  - `externalSideEffectState`（`Enum`：`none` / `pending_verify` / `confirmed`）：换机/中断时用于阻止未知外部副作用自动重放。
- **分机配置表迁移**：
  - `ComputerNetworkPolicy`、`ComputerDisplaySettings`、`BrowserNetworkSettings` 由单一主键 `id = "global"` 扩展为 `computerId` 维度（保留 `"global"` 作为个人空间默认行向后兼容）。
- **受控本机范围授权表 `HostMachineGrant`**：
  - `id`、`machineId`、`ownerUserId`、`scopeType`（`task` / `bot`）、`scopeId`、`allowedCapabilities`（字符串数组白名单）、`allowBrowserEgress`（默认 `false`，且高隔离任务恒禁止）、`expiresAt`、`revokedAt`。

<a id="s3-3"></a>
### 3.3 核心路由规则与防降级门禁

覆盖需求：[需求 1](requirements.md#r1)、[需求 2](requirements.md#r2)、[需求 3](requirements.md#r3)

1. **目标解析顺序（`ExecutionEnvironmentRouter.resolve`）**：
   - **步骤 A（身份与冻结检查）**：若员工处于停权/离职冻结态，或目标 Bot 处于 `frozen`/`handover_pending`/`transferred`（衔接 `017.4`），直接拒绝执行并返回 `env_frozen_by_lifecycle`。
   - **步骤 B（纯问答免桌面分流）**：若本次请求仅需受控模型问答且不调用桌面、浏览器、本地文件或本机工具（`desktopRequired = false`），路由至无桌面推理链路，不占用任何图形屏幕槽位；模型调用仍强制经由 Hub 统一供给。
   - **步骤 C（绑定与隔离强校验）**：计算有效隔离要求 `effRank = max(bot.requiredIsolationRank, task.requiredIsolationRank)`：
     - 若绑定了专属机或 `effRank > default.isolationRank`，仅允许匹配指定 `dedicated` 或满足 `isolationRank >= effRank` 且获 Hub 授权的电脑。
     - 校验目标电脑同时满足：`lifecycleState === "ready"`、健康探测新鲜、网络策略 `policyRevision` 已对齐、控制令牌代际匹配。
     - 任一条件不满足，**立即返回安全暂停（`env_dedicated_unavailable` / `env_isolation_policy_unverified`）**，禁止回退至 `default` 机、低隔离机、受控本机或个人服务器。
   - **步骤 D（受控本机校验）**：若动作显式请求调用 `HostMachine` 能力，必须同时通过：企业策略开启本机能力 + `HostMachine.enabled === true` + 存在未过期未撤回的 `HostMachineGrant` 匹配 `(machineId, scope, capability)`；不允许隐式自动挑选其他本机或将本机自动加入高隔离电脑的 `BrowserNetworkSettings` 出口序列。

<a id="s3-4"></a>
### 3.4 关键控制契约（Server ↔ Hub 004 / Computer）

覆盖需求：[需求 1](requirements.md#r1)、[需求 4](requirements.md#r4)、[需求 5](requirements.md#r5)

| 契约接口 | 方向 | 输入要点 | 输出与关键约束 |
| --- | --- | --- | --- |
| `SyncEnvironmentAllocations` | `Hub 004` → 员工实例 | `allocationRevision`、电脑列表（`hubAllocationId`、`role`、`isolationTier/Rank`、策略版本、有效期） | 幂等更新 `Computer` 表；拒绝低版本号乱序写入；前端不暴露内部地址 |
| `DrainAndSwitchEnvironment` | `Hub 004` → 员工实例 | `idempotencyKey`、`fromAllocationId`、`toAllocationId?`、`reason`、`drainTimeoutSec` | 旧机置 `draining` → 排空/暂停并释放接管 → 标记未知外部副作用为 `pending_verify` → 递增 `controlTokenEpoch` 吊销旧机 → 新机就绪后原子切换路由 |
| `FreezeAndPreserveForReclaim` | `Hub 004` / `Hub 008` → 员工实例 | `idempotencyKey`、`allocationId`、`ownerUserId`、`reason`（停权/离职/到期） | 先冻结访问与吊销令牌；查询该机关联 Bot 清单：若存在未完成资产保全的 `frozen`/`handover_pending` Bot，返回 `preservation_required` 阻塞物理回收；对 `transferred` Bot 跳过资产删除；保全通过后执行本地擦除并返回 `reclaim_ready` |
| `POST /v1/runtime/drain` & `POST /v1/runtime/wipe-user-state` | 员工实例 → `apps/computer` | `controlTokenEpoch`、`botIds?`、`mode`（`drain` / `wipe_all`） | 停止新会话、终止后台 Shell、撤销 VNC/Screen 租约、销毁隔离浏览器 Profile 与缓存目录、清理本地凭据与临时文件 |

---

<a id="s4"></a>
## 4. 数据关系与状态流转

### 4.1 核心对象关系

- **1 个企业员工实例 ↔ N 台获准 `Computer`**：至多 1 台活跃 `default`，可并存多台 `dedicated` 与 `ephemeral`；个人空间固定退化为 1 台本地 `default`。
- **1 台 `Computer` ↔ 1 套独立运行策略**：独立关联 `ComputerNetworkPolicy`、`ComputerDisplaySettings`、`BrowserNetworkSettings` 与健康探针。
- **1 个 `Bot` ↔ 1 个有效执行环境策略**：同一时刻每个 Bot 仅有一位所有者；普通 Bot 默认指向本人 `default` 机（按 Bot 隔离记忆与会话上下文），敏感 Bot 强绑定 `dedicated` 机（物理/实例级独立目录与独立 Chromium Profile）。
- **1 台 `HostMachine` ↔ N 条 `HostMachineGrant`**：每条授权独立限定范围与能力，撤回单条或禁用设备均即时生效。

<a id="s4-2"></a>
### 4.2 云电脑生命周期状态机

| 状态 | 含义 | 进入条件 | 退出条件 |
| --- | --- | --- | --- |
| `provisioning` | 已收到分配，等待端点与策略就绪 | `Hub 004` 下发新分配 | 健康探测与网络策略同步均通过 → `ready`；超时失败 → `degraded` |
| `ready` | 健康、策略对齐且可承接匹配隔离等级的任务 | 探测与策略校验通过 | 健康失效/策略漂移 → `degraded`；换机/维护/到期 → `draining`；停权/离职 → `frozen` |
| `degraded` | 离线、不可达或策略未确认（拒绝新派发） | 心跳超时、网络策略校验失败或 Hub 失联不可确认 | 恢复健康且重新校验通过 → `ready`；触发换机/回收 → `draining`/`frozen` |
| `draining` | 换机或到期排空中，拒收新任务与新接管 | 收到换机/维护/到期指令 | 排空完成或超时安全暂停且旧令牌吊销 → `revoked` |
| `frozen` | 停权或离职冻结态，访问全部切断并保全资产 | 员工停权、确认离职或交接保全门禁触发 | 恢复在职权限 → `ready`；完成交接保全与擦除 → `revoked` |
| `revoked` | 旧机控制权永久失效，等待底层回收 | 排空/冻结完成且 `controlTokenEpoch` 已吊销 | 擦除确认并通知 `Hub 004` → `reclaimed` |
| `reclaimed` | 已确认无残留且交还 Hub 回收（终态） | `wipe_user_state` 与保全门禁均通过 | 终态（不可恢复复用原分配记录） |

---

<a id="s5"></a>
## 5. 失败处理与兼容性设计

<a id="s5-1"></a>
### 5.1 Fail-Closed 失败处理矩阵

| 失败或异常场景 | 影响范围 | 安全处理策略 | 严禁行为 |
| --- | --- | --- | --- |
| 敏感专属云电脑离线、崩溃或网络策略失同步 | 绑定该机的 Bot/任务 | 状态切为 `degraded`，在安全点暂停任务与定时触发，通知负责人“等待恢复或申请改配” | 自动回退至默认日常云电脑、低隔离电脑、受控本机或个人服务器 |
| 临时云电脑提前中断或配额耗尽 | 使用该临时机的任务 | 安全暂停并保留上下文与原因码；需由 Hub 重新分配满足同隔离等级的替代机后继续 | 静默转入默认机执行敏感临时任务 |
| 换机时存在已触发外部写操作且结果未知 | 正在排空的特定 Run | 标记 `externalSideEffectState = pending_verify` 并暂停待人工核实，其余无副作用步骤正常排空 | 在新电脑上自动整段重放外部操作 |
| 旧电脑在吊销后发送迟到回调或状态上报 | 已 `revoked` 旧机 | 校验 `controlTokenEpoch` 不匹配直接拒收（HTTP 401/409）并记审计日志 | 覆盖新机结果或恢复旧机路由 |
| 受控本机断连、授权过期或被员工撤回 | 依赖本机的调用 | 立即断链并拒绝排队与新调用，返回明确错误提示 | 借用其他已连本机或自动改道未批准网络出口 |
| 离职回收触发时存在待交接 Bot 尚未保全 | 回收指令 | 返回 `preservation_required` 阻断回收释放，保留冻结资产直至 `017.4`/`Hub 008` 确认保全完成 | 直接擦除或删除待交接/已转交企业 Bot 资产 |
| 回收擦除前任文件/浏览器登录态失败 | 回收确认流程 | 保持 `revoked` 告警并拒绝上报 `reclaim_ready`，阻止该环境被标记可重用 | 忽略清理错误直接释放给下一位使用者 |
| Hub 失联无法确认环境授权或策略 | 企业空间新敏感任务与策略变更 | 按 Fail-Closed 暂停需要策略确认的任务，不自动切换个人空间或个人模型 | 放宽隔离限制或退回个人配置继续执行企业任务 |

<a id="s5-2"></a>
### 5.2 兼容性设计

1. **个人空间向后兼容**：当运行模式为个人空间（无 Hub 绑定）时，`ComputerRegistry` 启动时自动以 `OUTCOMEGO_COMPUTER_URL`（默认 `http://127.0.0.1:8790`）映射为本地唯一 `default` `Computer`，`ComputerNetworkPolicy` / `BrowserNetworkSettings` / `ComputerDisplaySettings` 继续读取 `"global"` 记录，既有 API、客户端与 `HostMachine` 行为零破坏。
2. **三方版本兼容门禁（衔接 `packages/contracts/src/version-compatibility.ts`）**：
   - 客户端声明 `multi_computer_routing` 能力前，仅允许在单默认机下以只读兼容方式展示状态，不得绕过服务端隔离校验。
   - 若企业员工实例版本过旧不支持 `isolation_tier_enforcement` 或 `reclaim_preservation_gate`，`Hub 004` 不应向其分配高隔离专属云电脑，且实例自身拒绝承接超出支持范围的任务。

---

<a id="s6"></a>
## 6. 正确性不变量

1. **隔离等级单调不降级**：对任意企业任务，实际执行目标电脑满足 `target.isolationRank >= max(bot.requiredIsolationRank, task.requiredIsolationRank)` 且归属同一企业与员工（验证 [需求 1](requirements.md#r1)、[需求 2](requirements.md#r2)）。
2. **专属与纯问答资源守恒**：纯问答任务（`desktopRequired = false`）不创建也不占用任何图形桌面会话；`dedicated` 专属 Bot 绝不与普通默认 Bot 共享浏览器 Profile 或工作目录（验证 [需求 1](requirements.md#r1)）。
3. **本机授权最小范围与即时失效**：任何 `HostMachine` 调用必存在未过期、未撤回且精确匹配 `(machineId, scope, capability)` 的有效授权；撤权后零新增成功调用（验证 [需求 3](requirements.md#r3)）。
4. **旧机令牌不可复活与副作用不盲目重放**：一旦 `controlTokenEpoch` 递增吊销，旧电脑再无写入或控制权限；`pending_verify` 状态的外部操作未经人工确认永不自动重放（验证 [需求 4](requirements.md#r4)）。
5. **停权离职资产保全与隐私零残留**：待交接/已转交企业 Bot 资产绝不因旧云电脑回收被误删；确认 `reclaimed` 的环境内前任私聊、私人记忆、凭据、工作文件与浏览器登录态全部不可访问（验证 [需求 5](requirements.md#r5)）。

---

<a id="s7"></a>
## 7. 验证策略与追溯映射

- **单元测试**：路由解析与隔离等级防降级判定、纯问答免桌面分流、`HostMachineGrant` 范围匹配与撤权、状态机迁移与 `controlTokenEpoch` 校验、待交接/已转交 Bot 保全门禁。
- **数据库与集成测试（使用 `bash scripts/test-db.sh`）**：多条 `Computer` 注册幂等同步、分机网络策略读写、换机排空事务与旧机迟到回调拦截、个人空间单机 `"global"` 兼容回归。
- **多机联调与端到端走查**：使用至少两台受控 Computer 容器（默认机 + 敏感专属机）与一台受控本机模拟，完整回放 [docs/README.md](docs/README.md) 场景 AC-1 至 AC-6。

| 需求 | 设计章节 | 任务清单 | 验收场景 |
| --- | --- | --- | --- |
| [需求 1](requirements.md#r1) | [§2.2](#s2-2)、[§3.1–§3.2](#s3-1) | [1.1](tasks.md#t1-1)、[1.2](tasks.md#t1-2)、[2.1](tasks.md#t2-1) | [AC-1](docs/README.md#ac-1) |
| [需求 2](requirements.md#r2) | [§3.3](#s3-3)、[§5.1](#s5-1) | [2.2](tasks.md#t2-2) | [AC-2](docs/README.md#ac-2) |
| [需求 3](requirements.md#r3) | [§3.2](#s3-2)、[§3.3](#s3-3) | [2.3](tasks.md#t2-3) | [AC-3](docs/README.md#ac-3) |
| [需求 4](requirements.md#r4) | [§3.4](#s3-4)、[§4.2](#s4-2)、[§5.1](#s5-1) | [3.1](tasks.md#t3-1) | [AC-4](docs/README.md#ac-4) |
| [需求 5](requirements.md#r5) | [§3.4](#s3-4)、[§4.2](#s4-2)、[§5.1](#s5-1) | [3.2](tasks.md#t3-2) | [AC-5](docs/README.md#ac-5) |
| 非功能需求 1–3 | [§5.2](#s5-2)、[§6](#s6) | [4.1](tasks.md#t4-1)、[4.2](tasks.md#t4-2) | [AC-6](docs/README.md#ac-6) |

---

<a id="s8"></a>
## 8. 风险与未决项

### 8.1 主要风险

- **单机假设遗漏点**：除 `app-service.ts` 与 `worker.ts` 外，外部消息媒体交换（`apps/server/src/services/external-messaging/media-exchange.ts`）、子代理（`apps/server/src/services/subagent/service.ts`）、插件传输（`apps/server/src/services/plugin-service.ts`）均注入了全局 `computerFetch`，实施时需统一收口至路由器，避免漏网路径继续直连默认机。
- **排空超时与外部状态不一致**：长耗时桌面/浏览器自动化操作在排空窗口内若无法干净中断，需明确降级为 `pending_verify` 人工核实，而非无限阻塞换机。
- **回收时序竞态**：离职停权后若 `Hub 004` 回收指令早于 `Hub 008` 交接确认到达，必须依赖本地保全门禁阻断误删。

### 8.2 未决项（待与 `Hub 004` / `Hub 008` 联合确认，本规格不擅定）

1. **隔离等级字典与分层粒度**：具体等级名称（如普通/敏感/极密）与策略映射由 `Hub 004` 统一定义，主仓仅依赖声明的等级标签与有序 `isolationRank`。
2. **临时云电脑默认存活时长与空闲回收阈值**：`ephemeral` 环境的预热、保活与自动回收窗口待 `Hub 004` 确定。
3. **排空超时上限与默认动作**：换机排空最长等待时间及超时后是否由负责人触发手动重试，待企业运维基线确认。
4. **物理擦除证明口径**：`apps/computer` 侧逻辑擦除与 `Hub 004` 底层卷销毁/重建的责任切分与审计字段，待双方联调定稿。
5. **停权后保全留存期限**：无人接任处于 `frozen` 状态的 Bot 及其工作资产在回收前的最长保留天数，待 `Hub 008` 政策明确。
