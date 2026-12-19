# 任务清单 - 机器人所有权、数据隔离与离职交接（017.4）

新增文件的建议位置见[模块与目录对照表](design.md#planned-modules)。

状态：Implemented & Verified（2026-12-15 已完成双仓全量实现、独立终审清零与 14/14 跨仓黑盒联合验收；远端调试机同步/实体真机安装/真实商业支付与法务定稿属外部未授权范围）

[概述](README.md) · [需求](requirements.md) · [设计](design.md) · [验收场景](docs/README.md) · [父级任务 2.1 / 2.3](../017-企业空间接入与协作/tasks.md#t2-1)

## 状态说明

- `TODO`：未开始 · `IN_PROGRESS`：进行中 · `BLOCKED`：被阻塞（须写明原因） · `IN_REVIEW`：待复核 · `DONE`：已完成并验证 · `CANCELLED`：取消（须写明原因）
- 仅 `状态：DONE` 的任务可勾选 `[x]`；本清单按父级总纲阶段 2 的交付顺序组织（阶段 1 为 `017.4` 基线，阶段 2–3 为完整离职直接交接与独立验收闭环）。

---

## 阶段 1：Bot 单一所有权、世代校验与撤权冻结基线

<a id="t1-1"></a>
- [x] 1.1 扩展 Bot 所有权数据模型与单一所有者世代守卫
  - 状态：DONE
  - 对应需求：需求 1（[`requirements.md` 需求 1](requirements.md#r1)）
  - 对应设计：`design.md` §3.2、§3.3（[`design.md` §3.2](design.md#s3-2)）
  - 依赖：无（本子规格起点；企业空间标识契约衔接 `017.1` 与 `Hub 002`/`Hub 008`）
  - 目标位置：
    - `packages/db/prisma/schema.prisma`（扩展 `Bot`、`RetiredAgent`，新增 `BotHandoverRecord`）
    - `packages/db/prisma/migrations/`（新增向后兼容迁移，默认 `spaceType = personal`、`ownershipEpoch = 1`）
    - `bot-ownership.ts`（新增所有权、世代与错误码契约）
    - `bot-ownership-guard.ts`（新增统一所有权与世代守卫）
    - `apps/server/src/api-auth.ts`、`apps/server/src/routes/bot.ts`、`apps/server/src/services/bot-service.ts`
  - 任务说明与边界：为 `Bot` 增加唯一所有者、企业空间标识、世代号与生命周期状态字段，并在 API/路由/服务层强制校验企业 Bot 仅允许当前唯一所有者操作；保持个人空间 `spaceType = personal` 零侵入兼容；本任务不实现跨实例导出导入。
  - 验证方式：运行 `bash scripts/test-db.sh packages/db/test/fresh-schema.integration.test.ts` 与新增所有权守卫单测/集成测试，并对照 [`docs/README.md` 场景 S4.1](docs/README.md#s4-1) 验证管理员/同事/访客均被拦截且个人空间 Bot 不受影响。

<a id="t1-2"></a>
- [x] 1.2 实现撤权冻结、在途运行中止与凭据审批即时失效
  - 状态：DONE
  - 对应需求：需求 2（[`requirements.md` 需求 2](requirements.md#r2)）
  - 对应设计：`design.md` §2.3.1、§4.1（[`design.md` §4.1](design.md#s4-1)）
  - 依赖：1.1
  - 目标位置：
    - `bot-revocation-service.ts`（新增撤权冻结服务，复用 `packages/messaging/src/agent-lifecycle.ts` 的 `lockAgentLifecycle`）
    - `apps/server/src/services/run-service.ts`、`apps/worker/src/worker.ts`、`packages/messaging/src/routines.ts`
    - `apps/server/src/services/external-draft-service.ts`、`apps/server/src/services/process-secrets.ts`
    - `packages/messaging/src/memory-curation.ts`
  - 任务说明与边界：处理调岗/临时停权/移出项目与离职触发的 `frozen` 锁定；非离职变更严禁改动 `ownerUserId`/`ownershipEpoch`；冻结生效时同步取消活跃 turn、停后台 shell、断屏幕流、暂停 `Routine` 与 `ExternalMessagingBinding` 轮询，并立即吊销未消费 `BitwardenReadApproval` 与 `ComputerNetworkPolicyApproval` 租约。
  - 验证方式：编写数据库与运行态集成测试并运行 `bash scripts/test-db.sh`，结合 [`docs/README.md` 场景 S4.1、S4.3](docs/README.md#s4-3) 验证调岗/临时停权不改归属、突然停权即时中止在途执行且审批租约失效。

<a id="t1-3"></a>
- [x] 1.3 阶段 1 基线检查点（解除 `017.3` 与 `017.5` 前置阻塞）
  - 状态：DONE
  - 对应需求：需求 1、需求 2（[`requirements.md` 需求 1](requirements.md#r1)、[需求 2](requirements.md#r2)）
  - 对应设计：`design.md` §2.2、§3.2、§4.1（[`design.md` §4.1](design.md#s4-1)）
  - 依赖：1.1、1.2
  - 目标位置：阶段 1 涉及的 Schema、契约、守卫与冻结服务测试集合
  - 任务说明与边界：确认单一所有权校验、`ownershipEpoch` 与 `active`/`frozen` 状态机已站稳，个人空间原有测试零回归，为后续协作委派与完整离职交接提供可靠基线；不扩展新范围。
  - 验证方式：执行 `bash scripts/test-db.sh` 验证受影响数据库测试套件全绿，并完成 [`docs/README.md` S4.1](docs/README.md#s4-1) 走查记录。

---

## 阶段 2：隐私分层、脱私交接包与原子直接交接

<a id="t2-1"></a>
- [x] 2.1 落实记忆、快照与身份修订的隐私分级及世代隔离
  - 状态：DONE
  - 对应需求：需求 3（[`requirements.md` 需求 3](requirements.md#r3)）
  - 对应设计：`design.md` §3.2、§4.2（[`design.md` §4.2](design.md#s4-2)）
  - 依赖：1.3
  - 目标位置：
    - `packages/db/prisma/schema.prisma`（`MemoryFact`、`BotMemorySnapshot`、`BotIdentityRevision` 补充 `visibilityClass`、`ownershipEpoch`、`actorUserId`）
    - `packages/messaging/src/memory-curation.ts`、`packages/messaging/src/agent-data.ts`
    - `apps/server/src/services/bot-identity.ts`
  - 任务说明与边界：对企业 Bot 记忆默认标记 `personal_private`（仅显式获准者标记 `business_approved`）；所有记忆检索、提示词投影、整理修订与 `BotMemorySnapshot` 回滚强制按当前 `Bot.ownershipEpoch` 过滤，杜绝跨世代访问前任记忆或旧快照；个人空间保持既有默认行为。
  - 验证方式：运行 `bash scripts/test-db.sh packages/messaging/test/memory-corrections.integration.test.ts` 及新增跨世代记忆/快照隔离集成测试，验证旧世代快照不可列举也不可回滚。

<a id="t2-2"></a>
- [x] 2.2 实现源侧脱私交接包导出与目标侧原子接管导入
  - 状态：DONE
  - 对应需求：需求 3、需求 4（[`requirements.md` 需求 3](requirements.md#r3)、[需求 4](requirements.md#r4)）
  - 对应设计：`design.md` §2.3.2、§3.3、§4.2（[`design.md` §2.3.2](design.md#s2-3)）
  - 依赖：2.1
  - 目标位置：
    - `bot-ownership.ts`（定义 `SanitizedBotHandoverBundle` 与交接回执 Schema）
    - `bot-handover-exporter.ts`（新增脱私扫描与导出服务）
    - `bot-handover-importer.ts`（新增目标实例暂存导入与确权激活服务）
    - `apps/server/src/services/bot-service.ts`、`apps/computer/src/bot-agent-store.ts`、`apps/computer/src/browser/profile-authority.ts`
  - 任务说明与边界：源侧在撤权排空后校验隐私可干净分离并打包原 `Bot.id`、业务指令、获准 `SavedSkill`、获准业务记忆与暂停态 `Routine`，强制剔除私聊、`BotMemorySnapshot`、`ProcessSecret`、外部绑定、免审发信白名单与全部模型覆盖字段；目标侧校验 `bundleSha256` 与 `handoverId` 幂等写入同 `Bot.id`、`targetEpoch`、新建空会话/空 `BotAgentStore`/基线快照，并在获 `Hub 008` 确权前保持 `handover_pending` 不可用；确保不继承前任浏览器权威快照与证书。
  - 验证方式：运行双实例模拟集成测试与 `bash scripts/test-db.sh`，按 [`docs/README.md` 场景 S4.2、S4.4](docs/README.md#s4-2) 验证原 `Bot.id` 保留、零共同控制期、隐私零可达、定时任务默认暂停及企业模型红线未被绕过。

<a id="t2-3"></a>
- [x] 2.3 实现源侧终态清场、失败保全回退、外部副作用待核实与防复活校验
  - 状态：DONE
  - 对应需求：需求 5（[`requirements.md` 需求 5](requirements.md#r5)）
  - 对应设计：`design.md` §4.1、§5.1（[`design.md` §5.1](design.md#s5)）
  - 依赖：2.2
  - 目标位置：
    - `packages/messaging/src/retired-agent-cleanup.ts`（扩展支持 `reason = "transferred"` 的源侧清场与重试）
    - `apps/server/src/services/startup-recovery.ts`（新增 `OwnershipReconciler` 启动与重连权威核验）
    - `bot-handover-exporter.ts`、`bot-handover-importer.ts`
    - `apps/worker/src/worker.ts`
  - 任务说明与边界：实现无人接任/接任人失效/隐私分离不确定/传输中断时的 `frozen` 保全与目标暂存清理；确权后源侧置 `transferred` 写入墓碑并耐用重试清场运行态与 `BotAgentStore`；检测并挂起 `uncertain` 外部出站副作用为待核实；在启动恢复与请求前核对 `Hub 008` 权威所有权，彻底阻断旧客户端、旧令牌与旧实例备份复活前任控制权。
  - 验证方式：运行失败注入与旧备份恢复模拟测试（`bash scripts/test-db.sh`），按 [`docs/README.md` 场景 S4.5、S4.6](docs/README.md#s4-6) 验证故障保全、幂等重试、未知副作用不重放及旧备份复活拦截。

---

## 阶段 3：任务验收解耦、版本兼容与全量验收

<a id="t3-1"></a>
- [x] 3.1 解耦 Bot 交接与 Outcome 任务归属/验收并完善责任分段审计
  - 状态：DONE
  - 对应需求：需求 4（[`requirements.md` 需求 4](requirements.md#r4)）
  - 对应设计：`design.md` §2.3.3、§3.2（[`design.md` §2.3.3](design.md#s2-3)）
  - 依赖：2.2（并与 `017.3` / `Hub 005` 最小交接记录契约对齐）
  - 目标位置：
    - `packages/db/prisma/schema.prisma`（将 `Outcome.botId` 外键调整为 `onDelete: SetNull`，补充企业归属与追溯字段）
    - `apps/server/src/services/outcome-service.ts`、`apps/server/src/services/outcome-review-service.ts`
    - `apps/server/src/services/service-utils.ts`（确保 `Event` 审计负载携带 `actorUserId` 与 `ownershipEpoch` 且不含私聊/凭据正文）
  - 任务说明与边界：保证源侧 Bot 置 `transferred` 或清场时不级联删除历史 `Outcome`/证据/验收记录；确保 Bot 接任人可与任务接任人分离，获得原 Bot 不自动继承前任验收签字权；支持按世代与责任人独立追溯交接前后操作。
  - 验证方式：运行 `bash scripts/test-db.sh packages/db/test/outcomes.integration.test.ts` 与新增解耦审计集成测试，对照 [`docs/README.md` 场景 S4.5](docs/README.md#s4-5) 验证 Bot/任务接任人分离与历史验收保全。

<a id="t3-2"></a>
- [x] 3.2 接入三方版本强制能力门禁与个人空间回归验证
  - 状态：DONE
  - 对应需求：需求 1、需求 5（[`requirements.md` 需求 1](requirements.md#r1)、[需求 5](requirements.md#r5)）
  - 对应设计：`design.md` §5.2、§7（[`design.md` §5.2](design.md#s5)）
  - 依赖：2.3、3.1
  - 目标位置：
    - `packages/contracts/src/version-compatibility.ts`（新增 `bot_ownership_guard_v1` 与 `enterprise_bot_handover` 能力声明与判定）
    - `packages/client-core/src/auth.ts`（或能力协商入口）、`apps/server/src/routes/bot.ts`
  - 任务说明与边界：在能力协商中落定强制门禁，拒绝缺失所有权世代保护能力的旧客户端进入企业空间；当实例缺交接能力时保持 `frozen` 保全；完整回归独立个人服务器创建、对话、记忆快照与模型配置路径。
  - 验证方式：运行 `packages/contracts` 单测与个人空间回归测试，对照 [`docs/README.md` 场景 S4.6](docs/README.md#s4-6) 验证新旧端组合与个人空间无回归。

<a id="t3-3"></a>
- [x] 3.3 `017.4` 最终一致性与全场景验收检查点
  - 状态：DONE
  - 对应需求：需求 1–需求 5（[`requirements.md` 全部需求](requirements.md)）
  - 对应设计：`design.md` §1–§8（[`design.md` §6.2](design.md#s6)）
  - 依赖：3.1、3.2
  - 目标位置：本子规格全部文档及新增单元测试、数据库集成测试与回放测试
  - 任务说明与边界：逐项核对 `requirements.md`、`design.md`、`tasks.md` 与 `docs/README.md` 的双向追溯，核查 `S4.1`–`S4.6` 全部验收证据、未决项状态及与父级 `017`、双仓协作规范的一致性；不新增超出范围的需求。
  - 验证方式：执行全部相关单测与 `bash scripts/test-db.sh`，逐条勾选并记录 [`docs/README.md` S4.1–S4.6](docs/README.md#s4-1) 实测结果。
