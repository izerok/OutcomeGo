# Spec 017.5 · 多云电脑管理与机器人执行环境分配

状态：Draft（子规格规划，尚未实现） · 2026-12-15

> 上级总纲：[Spec 017 企业空间接入与协作](../017-企业空间接入与协作/README.md)（[需求 5](../017-企业空间接入与协作/requirements.md#r5) · [设计 §3.5](../017-企业空间接入与协作/design.md#s3-5) · [场景 S5](../017-企业空间接入与协作/docs/README.md#s5)）  
> 协作基线：[OutcomeGo 与 Hub 双仓协作规范](../../docs/development/20261215-OutcomeGo与Hub双仓协作规范.md)  
> 对应 Hub：`Hub 004`（核心：资源与云电脑分配/回收/隔离政策），联动 `Hub 008`（离职交接与回收保全）、`Hub 003`（企业模型统一供给与只读 Token）、`Hub 001`（方向总纲）

## 1. 定位与目标

本子规格定义 OutcomeGo 主仓如何从当前的单一 `Computer` 运行时模型（固定指向单一 `OUTCOMEGO_COMPUTER_URL` 且多 Bot 共用目录与浏览器配置）演进为面向企业空间的**多云电脑目标管理与机器人执行环境分配**能力，承接 `Hub 004` 下发的环境分配、隔离等级与回收指令，并保证个人独立部署完全向后兼容。

### 核心范围

1. **多机设备绑定与隔离**：为同一企业员工实例维护多台获准云电脑（默认日常机、敏感专属机、临时机）逻辑路由表；实现工作目录、浏览器配置、凭据与网络策略按隔离等级与电脑维度独立管控；纯问答任务免占图形桌面。
2. **专属、临时与受控本机**：支持 Bot 或任务绑定专属高隔离环境、临时按需环境及用户显式授权的受控本机（限定范围且随时可撤回），不因共享默认机而打破 Bot 单一所有权。
3. **故障不降级（Fail-Closed）**：敏感或专属云电脑离线、故障或策略不可确认时，在安全点暂停受影响任务并通知负责人决定等待或改配，严禁自动回退至通用低隔离电脑、未授权本机或个人服务器。
4. **换机排空与停权保全**：换机、维护或环境回收前先排空在途任务并吊销旧机控制权，未确认外部操作标记待核实不盲目重放；停权与离职回收前强制保全待交接/已转交企业 Bot 资产，并彻底清除前任私人内容与登录态。

### 产品红线与双仓边界

- **双仓分工**：OutcomeGo 主仓负责多电脑逻辑路由、隔离等级门禁、桌面接管、受控本机范围校验、换机排空与离职资产保全；`Hub 004` 负责底层云电脑池创建、调度、网络与隔离政策治理、容量监控与物理回收，主仓不复制底层编排能力，不预设具体虚拟化或托管技术栈。
- **企业模型统一供给**：所有多云电脑与纯问答任务在企业空间均强制仅使用 Hub 统一提供的模型，员工端隐藏全部模型设置，仅展示本人在当前企业的只读 Token 用量（关联 `017.2`、`Hub 003`）。
- **机器人单一所有者与离职直接交接**：每个 Bot 同一时间只有一位所有者，不可因共享云电脑导致跨人共享或代控；离职后原企业 Bot 可经 Hub 授权直接交接给本企业指定唯一有效用户，交接后由新所有者独占并彻底隔离前任私聊、私人记忆、凭据与浏览器登录态（关联 `017.4`、`Hub 008`）。
- **个人版零侵入**：个人独立部署无需连接 Hub，沿用单主 `Computer` 与本机中继默认行为，不受企业多机策略约束。

## 2. 现有代码复用与核心差距摘要

| 维度 | 主仓现有可复用资产 | 面向 017.5 的主要差距 |
| --- | --- | --- |
| 云电脑注册与健康 | `packages/db/prisma/schema.prisma`（`Computer`）、`apps/server/src/services/snapshot/runtime-health.ts` | `app-service.ts` 与 `worker.ts` 硬编码单一 `OUTCOMEGO_COMPUTER_URL`；`Computer` 缺端点、角色类型、隔离等级、归属与生命周期状态 |
| 多本机登记与吊销 | `HostMachine`、`apps/server/src/services/machine-service.ts`、`apps/server/src/machine-relay.ts` | 面向单主个人部署，缺企业任务级授权范围、能力白名单与防出口扩散控制 |
| 桌面与浏览器隔离 | `apps/server/src/services/screen-service.ts`、`apps/computer/src/screen-broker.ts`、`apps/computer/src/browser/profile-authority.ts` | `bot-service.ts` 全部写入同一 `defaultDirectory`；`screen-broker.ts` 固定 `shared-profiles` 且未支持纯问答免开桌面 |
| 网络与出口治理 | `ComputerNetworkPolicy`、`BrowserNetworkSettings`、`apps/server/src/services/computer-network-policy-service.ts`、`apps/server/src/services/browser-network-service.ts` | 配置主键均硬编码 `"global"`，无法按云电脑实例与隔离等级独立执行网络策略 |
| 任务派发与退役清理 | `apps/worker/src/worker.ts`、`apps/server/src/services/run-service.ts`、`packages/messaging/src/retired-agent-cleanup.ts` | 无集中式多机路由器、换机排空与旧机吊销状态机，无回收前待交接/已转交 Bot 保全校验 |

## 3. 前置依赖与交付定位

- **主仓前置依赖**：依赖 `017.1`（企业空间识别、分服隔离与能力门禁）、`017.2`（企业模型统一供给与只读 Token 约束）以及 `017.4`（Bot 单一所有权、停权冻结与离职交接状态机）。
- **对应 Hub 依赖**：依赖 `Hub 004`（环境分配清单、隔离等级声明、换机/回收指令契约）与 `Hub 008`（离职交接与待交接保全状态确认）。
- **交付阶段**：按总纲归属**阶段 4（扩展）**，与 `017.6`（ACP）解耦，待单机基础与归属交接闭环后再行联调多机 ACP。

## 4. 文档导航

- [需求文档（`requirements.md`）](requirements.md)：5 组用户故事、可验收标准（需求 1–需求 5）、代码复用与缺口、非功能需求与成功定义。
- [设计文档（`design.md`）](design.md)：双仓责任边界、总体架构与核心数据流、数据与状态模型、接口契约、兼容性、Fail-Closed 失败处理与未决项。
- [任务清单（`tasks.md`）](tasks.md)：按阶段拆解的实现任务（全部 `TODO`），逐项追溯需求、设计章节、依赖、目标代码位置与验证方式。
- [验收场景目录（`docs/README.md`）](docs/README.md)：对应 `S5` 细化的 6 组可执行验收场景（AC-1 至 AC-6）与回归基线。
- 子规格 [Spec 017.5.1 · 个人多云电脑管理与定制镜像基线](../017.5.1-个人多云电脑管理与定制镜像基线/README.md)：个人模式多云电脑管理与机器人分机绑定、企业客户端镜像自主更新入口、以及标准云电脑衍生镜像离线打包与校验规范。
