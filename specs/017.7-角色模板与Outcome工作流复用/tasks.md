# 任务清单 - 角色模板与 Outcome 工作流复用（017.7）

新增文件的建议位置见[模块与目录对照表](design.md#planned-modules)。

状态：Implemented & Verified（2026-12-15 已完成双仓全量实现、独立终审清零与 14/14 跨仓黑盒联合验收；远端调试机同步/实体真机安装/真实商业支付与法务定稿属外部未授权范围）

[总览](README.md) · [需求](requirements.md) · [设计](design.md) · [验收场景](docs/README.md) · [父级总纲 任务 3.1](../017-企业空间接入与协作/tasks.md#t3-1)

## 状态与执行规则

- `TODO`：未开始；`IN_PROGRESS`：进行中；`BLOCKED`：受外部依赖阻塞（须写明阻塞项）；`IN_REVIEW`：待复核；`DONE`：已完成并验证通过（仅 `DONE` 可勾选 `[x]`）；`CANCELLED`：取消（须写明原因）。
- 所有涉及数据库的测试一律通过 `bash scripts/test-db.sh <测试路径>` 运行；任务实施严格不修改 Hub 私有仓库，仅对接公开契约（`Hub 006`、`Hub 003`、`Hub 005`、`Hub 008`）。

---

## 阶段 1：契约、数据溯源与确定性脱敏基础

<a id="t1-1"></a>
- [x] 1.1 定义 Outcome 工作流模板契约与企业 BotRecipe 扩展
  - 状态：DONE
  - 对应需求：[需求 1](requirements.md#r1)、[需求 2](requirements.md#r2)、[需求 3](requirements.md#r3)
  - 对应设计：`design.md` §3.1、§3.2、§4.2
  - 依赖：无（主仓契约层前置；需对齐 `017.1` 空间标识与 `017.2` 模型禁用错误语义）
  - 目标位置：
    - `packages/contracts/src/bot-recipe.ts`
    - `workflow-template.ts`（新增）
    - `packages/contracts/src/index.ts`
  - 范围与边界：保留个人版 `BotRecipe` 完全兼容；新增 `OutcomeWorkflowTemplate`、`TemplateSanitizationReport`、`WorkflowReauthInput` 与模型绑定剥离校验函数；不写服务端或 Hub 存储逻辑。
  - 验证方式：运行契约包单元测试（`bun test packages/contracts/test/`），覆盖合法工作流模板解析、环依赖拒绝、含模型/预算字段被自动忽略与旧个人 `BotRecipe` 回归测试。

<a id="t1-2"></a>
- [x] 1.2 实现确定性脱敏扫描器与已验收 Outcome 蓝图提取
  - 状态：DONE
  - 对应需求：[需求 1](requirements.md#r1)
  - 对应设计：`design.md` §2.3.1、§3.1、§5
  - 依赖：1.1
  - 目标位置：
    - `template-sanitizer.ts`（新增）
    - `apps/server/src/services/outcome-plan-service.ts`
    - `apps/server/src/services/outcome-service.ts`
  - 范围与边界：实现从 Bot 配置与已验收 Outcome（`acceptedAt != null`）提取脱敏草案；确定性移除私聊、私人记忆、历史产物/证据/审批证明、模型绑定、个人账号与设备绑定，阻断凭据、敏感本地路径与未验收目标；不替代 `Hub 006` 审核流程。
  - 验证方式：运行 `bash scripts/test-db.sh apps/server/test/` 新增脱敏用例，验证未验收 Outcome 被拒、密钥/本地路径/历史审批/模型绑定全部被剥离或阻断。

<a id="t1-3"></a>
- [x] 1.3 补齐模板溯源模型与 Bot 独立实例化隔离
  - 状态：DONE
  - 对应需求：[需求 2](requirements.md#r2)、[需求 4](requirements.md#r4)
  - 对应设计：`design.md` §2.3.2、§3.1、§3.2.2、§4.1
  - 依赖：1.1
  - 目标位置：
    - `packages/db/prisma/schema.prisma`
    - `apps/server/src/services/bot-service.ts`
    - `packages/messaging/src/agent-data.ts`
  - 范围与边界：新增 `TemplateProvenance` 表结构；企业态 `BotService.create` 强制忽略模型字段并写入溯源；`AgentDataStore.initializeBot` 隔离导入技能的来源溯源，保持例程默认未启用草案与插件零继承授权；不影响个人空间既有建 Bot 行为。
  - 验证方式：运行 `bash scripts/test-db.sh apps/server/test/` 与 `packages/messaging` 实例化测试，确认多员工导入同一模板生成完全独立的 Bot/会话/记忆，且 `Bot.inferenceProvider`/`inferenceModel`/`inferenceReasoning` 与 `Routine` 模型字段为空。

---

## 阶段 2：企业目录适配、重授权实例化与强制策略/周期守卫

<a id="t2-1"></a>
- [x] 2.1 实现企业模板导出提交与 `Hub 006` 目录对接服务
  - 状态：DONE
  - 对应需求：[需求 1](requirements.md#r1)、[需求 4](requirements.md#r4)
  - 对应设计：`design.md` §2.1–§2.3、§3.3、§5
  - 依赖：1.2、1.3（并依赖 `017.1` 企业空间认证上下文与 `Hub 006` 契约）
  - 目标位置：
    - `enterprise-template-service.ts`（新增）
    - `template.ts`（新增）
    - `apps/server/src/app-service.ts`
  - 范围与边界：提供导出预览、二次脱敏复验后的幂等提交审核、企业模板目录拉取与实时撤回/受众检查；个人空间继续走 `apps/server/src/services/shared-template-service.ts` 与 `apps/server/src/routes/channel.ts`，禁止个人模板自动外发企业。
  - 验证方式：运行 `bash scripts/test-db.sh apps/server/test/` 集成测试（以可控 Mock 模拟 `Hub 006`），覆盖导出预览阻断、幂等提交、已撤回模板拒入与 Hub 不可达 fail-closed 拦截。

<a id="t2-2"></a>
- [x] 2.2 实现角色模板与 Outcome 工作流模板的重授权实例化
  - 状态：DONE
  - 对应需求：[需求 2](requirements.md#r2)、[需求 3](requirements.md#r3)
  - 对应设计：`design.md` §2.3.2、§3.2、§3.3、§5
  - 依赖：2.1（并依赖 `017.2` 企业模型锁定与 `017.3` 跨员工委派接口）
  - 目标位置：
    - `enterprise-template-service.ts`
    - `apps/server/src/services/outcome-service.ts`
    - `apps/server/src/services/outcome-role-service.ts`
    - `template.ts`
  - 范围与边界：导入角色模板创建独立 Bot；导入 Outcome 工作流模板强制校验负责人、参与人/角色槽位、数据与插件授权、执行环境、承担部门/项目与审批状态，忽略全部模型绑定与价格/预算字段，跨员工槽位经 `017.3` 生成待确认委派；不向员工暴露任何模型名称或预算金额。
  - 验证方式：运行 `bash scripts/test-db.sh apps/server/test/`，验证缺任一重授权项返回 `422`、残留模型绑定被忽略、跨员工槽位不自动代控对方 Bot、幂等重放不重复建单。

<a id="t2-3"></a>
- [x] 2.3 实现版本升级提示、强制策略暂停与周期运行前四项核验
  - 状态：DONE
  - 对应需求：[需求 4](requirements.md#r4)、[需求 5](requirements.md#r5)
  - 对应设计：`design.md` §2.3.3、§4.1、§5
  - 依赖：2.2（并依赖 `017.4` Bot 离职交接与冻结状态契约）
  - 目标位置：
    - `policy-schedule-guard.ts`（新增）
    - `apps/server/src/services/outcome-schedule-service.ts`
    - `apps/server/src/services/schedule-service.ts`
    - `apps/worker/src/worker.ts`
  - 范围与边界：消费 `Hub 006` 新版本/撤回/强制策略事件与 `Hub 005`/`Hub 008` 撤权/离职事件；确保新版与撤回不静默修改已确认在途计划、个人记忆与已交付成果；在 `routine-dispatch` 与周期 Outcome 触发前强制执行四项核验，任一失败或 Hub 不可达立即暂停，离职交接后待新所有者重授权再恢复。
  - 验证方式：运行 `bash scripts/test-db.sh apps/server/test/` 与 `apps/worker` 调度测试，覆盖新版不影响在途、强制策略暂停在途任务、撤权/离职拦截周期触发及交接后隔离前任隐私并保持暂停态。

---

## 阶段 3：客户端交互与端到端场景验收

<a id="t3-1"></a>
- [x] 3.1 实现客户端企业模板目录、脱敏确认与重授权向导
  - 状态：DONE
  - 对应需求：[需求 1](requirements.md#r1)、[需求 2](requirements.md#r2)、[需求 3](requirements.md#r3)
  - 对应设计：`design.md` §2.2、§2.3、§3.1、§4.2
  - 依赖：2.1、2.2
  - 目标位置：
    - `packages/client-core/src/client.ts`
    - `apps/desktop/src/renderer/lib/bot-template.ts`
    - `apps/desktop/src/renderer/components/outcomego/shared-template-card.tsx`
    - `apps/desktop/src/renderer/components/outcomego/template-details.tsx`
    - `apps/ios/Sources/Core/BotTemplateExport.swift`
  - 范围与边界：封装客户端企业模板 API；在桌面、Web 与移动端提供导出脱敏清单确认、企业目录浏览、Outcome 重授权表单（承担项目/部门、参与人、数据/插件授权、执行环境、审批状态）及版本/撤回/策略暂停横幅；全端严禁出现模型选择器、模型价格或企业预算展示，仅保留 `017.2` 规定的本人只读 Token 用量视图。
  - 验证方式：运行前端类型检查、单测与界面走查（覆盖桌面/移动/Web 企业态与个人态切换），确认个人空间原有分享卡片不受影响、企业态无任何模型配置或预算泄漏。

<a id="t3-2"></a>
- [x] 3.2 完成 S7 全量场景联调与兼容性验收
  - 状态：DONE
  - 对应需求：[需求 1](requirements.md#r1)、[需求 2](requirements.md#r2)、[需求 3](requirements.md#r3)、[需求 4](requirements.md#r4)、[需求 5](requirements.md#r5)
  - 对应设计：`design.md` §4.2、§5、§6
  - 依赖：2.3、3.1
  - 目标位置：
    - `specs/017.7-角色模板与Outcome工作流复用/docs/README.md`（按场景回填实测记录）
    - `apps/server/test/`（端到端场景测试）
  - 范围与边界：逐项执行 `docs/README.md` 中的 S7-1 至 S7-6 验收场景，核对三方版本兼容门禁、fail-closed 异常行为、个人版零回退以及与 `017.2`/`017.3`/`017.4` 边界一致性；不新增未评审需求。
  - 验证方式：执行完整契约测试与 `bash scripts/test-db.sh` 相关套件，并按 [验收场景目录](docs/README.md) 逐条记录通过证据与已知未决项状态。
