# 任务清单 - 多 Agent 运行时与 ACP 接入（017.6）

新增文件的建议位置见[模块与目录对照表](design.md#planned-modules)。

状态：Implemented & Verified（2026-12-15 已完成双仓全量实现、独立终审清零与 14/14 跨仓黑盒联合验收；远端调试机同步/实体真机安装/真实商业支付与法务定稿属外部未授权范围）

[总览](README.md) · [需求文档](requirements.md) · [设计文档](design.md) · [验收场景](docs/README.md) · [父规格 017 任务 4.2](../017-企业空间接入与协作/tasks.md#t4-2)

## 使用说明

本清单按“契约抽象 → ACP 准入与隔离 → 计量与中断闭环 → 单机验收”拆解主仓实现与验证步骤。所有任务均可在**单台受控电脑**独立验证，仅任务 3.3 的多机联调扩展项依赖 `017.5`。当前全部任务均为 `TODO`，仅在代码实现并完成对应验证后才可更新为 `DONE`。

---

## 阶段 1：契约扩展与多运行时抽象

<a id="t1-1"></a>
- [x] 1.1 扩展多运行时、准入信封、计量与中断核实共享契约
  - 状态：DONE
  - 对应需求：需求 1、需求 2、需求 4、需求 5（[`requirements.md` 需求 1](requirements.md#r1)、[需求 2](requirements.md#r2)、[需求 4](requirements.md#r4)、[需求 5](requirements.md#r5)）
  - 对应设计：`design.md` §2.3、§3.1、§3.4、§4.1（[`design.md` §3.1](design.md#s3-1)）
  - 依赖：无（本子规格起点；需与 `017.2` 对齐只读 Token 用量结构，与 `Hub 003` 对齐准入与计量字段语义）
  - 目标位置：
    - `packages/contracts/src/inference.ts`
    - `packages/contracts/src/service-protocol.ts`
    - `packages/contracts/src/index.ts`
    - `packages/contracts/src/version-compatibility.ts`
    - `packages/db/prisma/schema.prisma`
  - 验证方式：运行 `packages/contracts` 单元测试，确认 `isRuntimeEngine("pi")` 与 `isRuntimeEngine("acp")` 均通过、未知引擎被拒绝、`parseComputerEvent` 正确校验 `usage.reported` / `side_effect.recorded` / 暂停态载荷，且既有 `"pi"` 契约测试零回归。

<a id="t1-2"></a>
- [x] 1.2 拆分 Pi 默认适配器并建立 `RuntimeRegistry` 统一调度抽象
  - 状态：DONE
  - 对应需求：需求 1（[`requirements.md` 需求 1](requirements.md#r1)）
  - 对应设计：`design.md` §2.1、§2.3、§3.1（[`design.md` §3.1](design.md#s3-1)）
  - 依赖：1.1
  - 目标位置：
    - `apps/computer/src/runtime.ts`
    - `apps/computer/src/runtime/events.ts`
    - `apps/computer/src/runtime/types.ts`
    - `apps/worker/src/projection.ts`
  - 验证方式：在单台受控电脑运行现有 `apps/computer` 与 `apps/worker` 集成测试（如 `lifecycle`、`input-delivery`、`task-continuation`），并对照 [`docs/README.md` 场景 S6.1](docs/README.md#s6-1) 验证未启用 ACP 时默认走 Pi 且无行为变化。

---

## 阶段 2：ACP 接入、企业准入与授权隔离

<a id="t2-1"></a>
- [x] 2.1 实现 ACP 客户端适配层、受控子进程管理与工具网关收口
  - 状态：DONE
  - 对应需求：需求 1、需求 3（[`requirements.md` 需求 1](requirements.md#r1)、[需求 3](requirements.md#r3)）
  - 对应设计：`design.md` §2.2、§3.1、§3.3（[`design.md` §3.3](design.md#s3-3)）
  - 依赖：1.2
  - 目标位置：
    - `acp-adapter.ts`（新增）
    - `acp-tool-bridge.ts`（新增）
    - `apps/computer/src/agent-process.ts`
    - `apps/computer/src/dynamic-tool-gateway.ts`
    - `apps/computer/src/runtime/access-mode.ts`
    - `apps/computer/src/main.ts`
  - 验证方式：使用本地受控测试用 ACP 桩进程编写集成测试，对照 [`docs/README.md` 场景 S6.1、S6.3](docs/README.md#s6-3) 验证会话启动、事件流映射、敏感宿主环境变量剥离、越权工具拒绝与 `SIGTERM -> SIGKILL` 进程组取消。

<a id="t2-2"></a>
- [x] 2.2 实现企业空间 ACP 双重准入校验与绕过入口拦截
  - 状态：DONE
  - 对应需求：需求 2（[`requirements.md` 需求 2](requirements.md#r2)）
  - 对应设计：`design.md` §2.2、§3.2、§4.2（[`design.md` §3.2](design.md#s3-2)）
  - 依赖：1.1、2.1（以及 `017.2` 企业空间识别与模型入口隐藏基线）
  - 目标位置：
    - `apps/server/src/services/bot-service.ts`
    - `apps/server/src/routes/bot.ts`
    - `apps/server/src/routes/plugin-mutation.ts`
    - `apps/worker/src/inference-selection.ts`
    - `apps/worker/src/runtime-dispatch.ts`
    - `acp-adapter.ts`
  - 验证方式：对照 [`docs/README.md` 场景 S6.2](docs/README.md#s6-2) 执行自动化与走查测试，确认未在 `Hub 003` 白名单内、需员工个人登录、自带 Key 或经模板/插件（如非受控外部会话桥接）发起的 ACP 启动 100% 拦截，且 Hub 失联时按 Fail-Closed 拒绝。

<a id="t2-3"></a>
- [x] 2.3 落实 Bot 单一所有者校验与停权/离职直接交接 ACP 清理
  - 状态：DONE
  - 对应需求：需求 3（[`requirements.md` 需求 3](requirements.md#r3)）
  - 对应设计：`design.md` §3.3、§4.3（[`design.md` §4.3](design.md#s4-3)）
  - 依赖：2.1、2.2（对齐 `017.4` 单一所有权与交接事件契约）
  - 目标位置：
    - `apps/server/src/services/bot-service.ts`
    - `apps/computer/src/runtime.ts`
    - `acp-adapter.ts`
    - `apps/worker/src/projection.ts`
  - 验证方式：对照 [`docs/README.md` 场景 S6.3、S6.6](docs/README.md#s6-6) 验证非所有者被拒、停权与离职交接同一企业 Bot 后前任 ACP 进程组立停且前任会话/私人上下文/凭据彻底剥离、接任人开启全新会话无残留。

---

## 阶段 3：计量上报、中断核实与验收闭环

<a id="t3-1"></a>
- [x] 3.1 实现 ACP 用量幂等上报、“未知/不适用”透传与硬预算暂停
  - 状态：DONE
  - 对应需求：需求 4（[`requirements.md` 需求 4](requirements.md#r4)）
  - 对应设计：`design.md` §3.4、§4.2（[`design.md` §3.4](design.md#s3-4)）
  - 依赖：2.1、2.2（对齐 `017.2` 只读 Token 视图与 `Hub 003` 计量接口）
  - 目标位置：
    - `apps/computer/src/runtime/inference-metrics.ts`
    - `acp-adapter.ts`
    - `apps/worker/src/projection.ts`
    - `apps/server/src/routes/settings.ts`
  - 验证方式：对照 [`docs/README.md` 场景 S6.4](docs/README.md#s6-4) 测试重复投递幂等性、延迟/缺失/席位制标示“未知”或“不适用”且绝不填零、员工端零泄露模型与预算字段，以及 `Hub 003` 硬预算触发后进入 `paused_budget`。

<a id="t3-2"></a>
- [x] 3.2 实现外部副作用登记、异常中断安全暂停与人工核实闭环
  - 状态：DONE
  - 对应需求：需求 5（[`requirements.md` 需求 5](requirements.md#r5)）
  - 对应设计：`design.md` §3.5、§4.1、§4.2（[`design.md` §3.5](design.md#s3-5)）
  - 依赖：2.1、2.3
  - 目标位置：
    - `acp-tool-bridge.ts`
    - `acp-adapter.ts`
    - `apps/worker/src/interrupted-progress.ts`
    - `apps/worker/src/projection.ts`
    - `apps/server/src/services/human-work-service.ts`
    - `apps/server/src/routes/human-work.ts`
  - 验证方式：对照 [`docs/README.md` 场景 S6.5](docs/README.md#s6-5) 注入外部写操作后进程崩溃、模型切换中止与网络中断故障，验证任务进入 `paused_needs_verification` 且绝不自动重放，仅 Bot 唯一所有者核实后可继续或终止。

<a id="t3-3"></a>
- [x] 3.3 单台受控电脑端到端验收与 `017.5` 多机接口检查点
  - 状态：DONE
  - 对应需求：需求 1–需求 5（[`requirements.md` 全部需求](requirements.md)）
  - 对应设计：`design.md` §5.1、§5.2、§5.3、§6（[`design.md` §5.2](design.md#s5-2)）
  - 依赖：2.3、3.1、3.2（其中多机联调验证项额外依赖 `017.5` 与 `Hub 004`）
  - 目标位置：
    - `specs/017.6-多Agent运行时与ACP接入/docs/README.md`
    - `apps/computer/test/`（新增 ACP 单机集成测试）
    - `apps/worker/test/`（新增 ACP 准入/计量/中断集成测试）
  - 验证方式：在单台受控电脑上逐项执行 [`docs/README.md` 场景 S6.1–S6.6](docs/README.md)，输出全通过记录与三方兼容核对结果；待 `017.5` 就绪后补充执行场景 S6.7 多机联调验收。
