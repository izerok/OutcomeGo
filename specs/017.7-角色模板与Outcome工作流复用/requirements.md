# 需求文档 - 角色模板与 Outcome 工作流复用（017.7）

状态：Draft

[总览](README.md) · [设计](design.md) · [任务清单](tasks.md) · [验收场景](docs/README.md) · [父级总纲 需求 7](../017-企业空间接入与协作/requirements.md#r7)

## 简介

OutcomeGo 个人版已具备 `BotRecipe` 配方结构、bot 私聊频道卡片分享（`SharedTemplateService`）、客户端 JSON 导出以及 Outcome 契约修订/任务计划/周期调度能力，但仍面向单部署、单所有者场景：脱敏高度依赖提示词自觉、缺少 Outcome 工作流模板契约、导入后无法对接企业目录治理与模型强制收敛，也缺少版本撤回、企业强制策略变更及周期运行前的持续授权校验。

在企业空间对接 `Hub 006` 后，业务负责人与普通员工需要把验证有效的角色设定与已验收 Outcome 沉淀为企业级可复用模板，同时严守以下产品红线：

- **企业模型统一供给**：企业空间仅使用 Hub 统一提供的模型；员工端隐藏全部模型设置，模型信息仅显示本人在当前企业的只读 Token 用量，不向员工展示模型名称、供应商、账号、密钥、采购价格或企业预算。
- **机器人单一所有者与离职直接交接**：模板共享不等于共享机器人；导入模板为每位员工创建独立 Bot，模板发布者不获管理权；员工离职后其企业机器人由 Hub 直接交接给指定有效用户，并彻底隔离前任私聊、私人记忆、偏好与凭据。
- **不破坏个人空间**：个人独立 OutcomeGo Server 的既有 `BotRecipe` 分享与导入保持独立兼容，个人空间模板绝不自动同步至企业空间。

## 术语表

- **System**：OutcomeGo 主仓（包含桌面/移动/Web 客户端、企业员工实例 Server/Worker 与本地协议契约）。
- **角色模板（Enterprise Bot Template）**：在既有 `BotRecipe` 基础上扩展企业元信息与脱敏校验后的可复用 Bot 设定（含角色定位、获准业务规范记忆、技能、例程草案与插件声明，不含私密信息、模型绑定与运行态凭据）。
- **Outcome 工作流模板（Outcome Workflow Template）**：从已验收 Outcome 脱敏提取的可复用目标蓝图（含目标模板、验收标准模板、任务 DAG 与角色槽位、人工审批节点与周期配置建议，不含历史审批结论、执行产物、具体人员/设备/模型绑定）。
- **脱敏重授权（Sanitization & Re-authorization）**：导出前确定性剥离或阻断私人/敏感/环境绑定字段，导入时强制使用者重新指定负责人、参与人、数据与插件授权、执行环境、承担部门/项目与审批状态。
- **企业强制策略（Enterprise Mandatory Policy）**：由 `Hub 006`（联动 `Hub 003`/`Hub 005`）下发的强约束变更（如禁用特定插件、收紧外部数据出口、更新必经审批节点或合规红线），可触发对受影响在途任务的强制暂停与复核。

## 范围说明

### In Scope

- 复用并扩展 `BotRecipe`（`packages/contracts/src/bot-recipe.ts`）以支持企业角色模板脱敏校验、企业目录提交与版本溯源。
- 新增 Outcome 工作流模板契约、已验收 Outcome 脱敏提取、企业目录导入与强制重授权实例化（含一次目标与周期运行配置）。
- 企业空间导入全链路忽略个人模型绑定并按 Hub 能力重匹配，配合 `017.2` 维持全端隐藏模型入口与只读本人 Token 用量边界。
- 处理来自 `Hub 006` 的模板新版本通知、模板撤回拦截与企业强制策略变更暂停逻辑。
- 周期运行模板触发前的持续授权、责任人有效性、撤回状态与强制策略核验，以及离职/撤权时的安全暂停与交接衔接。

### Out of Scope

- Hub 侧模板目录存储、审核工作流后台、受众组织树管理、发布审批配置与企业计费预算账本（归 `Hub 006`、`Hub 002`、`Hub 003`）。
- 模板跨企业/跨租户公开市场分发、直接共享他人运行中的 Bot 实例或跳过审核将个人模板自动同步至企业空间。
- 企业模型定价、部门预算审批规则、模板审核责任人归属等尚未敲定的企业管理政策（见 [设计 §7.2](design.md#s7-2)）。

---

## 现有代码复用与缺口概览

| 领域 | 现有真实路径与可复用能力 | 当前缺口 |
| --- | --- | --- |
| 角色配方契约 | `packages/contracts/src/bot-recipe.ts`（`BotRecipe`、`parseBotRecipe`） | 仅过滤 `[note]`/`[episode]`、`---` 与 `{`/`[` 前缀，无确定性凭据/路径/客户名/模型绑定/设备绑定脱敏校验，缺少企业模板 ID/版本/策略版本元数据 |
| 模板分享服务 | `apps/server/src/services/shared-template-service.ts`、`apps/server/src/routes/channel.ts`、`apps/server/src/services/internal-tool-service.ts` | 模板寄生于单部署 `ChannelMessage` 元数据，仅支持本机频道草稿/发布/下架，未对接 `Hub 006` 目录、审核、受众、撤回与强制策略 |
| Bot 实例化 | `apps/server/src/services/bot-service.ts`、`packages/messaging/src/agent-data.ts`（`initializeBot`）、`packages/db/prisma/schema.prisma`（`Bot`、`Routine`） | `BotService.create` 已生成独立 Bot UUID 与独立会话，且 `initializeBot` 已将例程落盘为未启用草案；但未记录模板来源与版本，导入技能写入全局 `SavedSkill` 缺溯源隔离，且 `Bot`/`Routine` 存在 `inferenceProvider`/`inferenceModel`/`inferenceReasoning` 字段待在企业态强制忽略 |
| Outcome 计划与调度 | `apps/server/src/services/outcome-service.ts`、`outcome-plan-service.ts`、`outcome-role-service.ts`、`outcome-schedule-service.ts`、`schedule-service.ts`、`apps/worker/src/worker.ts` | 尚无 Outcome 工作流模板契约与已验收 Outcome 脱敏提取流程；`OutcomeContractRevision` 绑定具体 `executionBotId`/`approvedBy`/`approvalProof`/`budget`；`Routine` 与定时调度触发前缺少持续授权、人员在职与强制策略检查 |
| 客户端交互 | `packages/client-core/src/client.ts`、`apps/desktop/src/renderer/lib/bot-template.ts`、`apps/desktop/src/renderer/components/outcomego/shared-template-card.tsx`、`template-details.tsx`、`apps/ios/Sources/Core/BotTemplateExport.swift` | 仅有本地 JSON 导出与频道卡片展示，缺少企业目录浏览、导出脱敏确认、Outcome 重授权向导、版本撤回与强制策略暂停提示 |

---

## 需求

<a id="r1"></a>
### 需求 1：角色模板与 Outcome 工作流模板脱敏导出

**用户故事：** 作为企业业务负责人或员工，我希望将验证有效的私人角色设定或已验收通过的 Outcome 经脱敏校验后申请导出为企业模板，以便向团队沉淀可复用经验而不泄露私人信息、客户隐私、凭据或个人配置。

#### 验收标准

1. WHEN 员工申请将 Bot 角色草稿或已验收通过的 Outcome（`acceptedAt != null`）导出为企业模板 THEN System SHALL 提取标准化的角色模板或工作流模板草案（包含角色能力/技能/例程草案，或目标结构/角色槽位/任务依赖/人工审批节点/验收口径），并展示逐项脱敏清单供发起人人工确认后提交至 `Hub 006`。
2. WHEN System 执行导出前脱敏扫描 THEN System SHALL 自动移除私聊历史、私人记忆（含 `[note]`/`[episode]` 与用户私人偏好）、历史执行产出与证据原件、历史审批记录（`approvedBy`/`approvalProof`）、个人模型绑定（`inferenceProvider`/`inferenceModel`/`inferenceReasoning`）、模型账号/订阅信息、具体人员与 `Bot` ID、具体设备/云电脑绑定，并对残留的凭据/密钥模式、敏感本地路径、疑似客户敏感标识进行拦截或强制替换后方可提交。
3. WHEN 员工尝试导出尚未验收的 Outcome 草稿、未通过脱敏阻断检查的内容、或个人空间中的模板 THEN System SHALL 拒绝直接作为企业已验证模板提交（个人空间模板绝不自动同步至企业空间），并明确指出阻断项与修正建议。
4. WHEN 用户在个人独立 OutcomeGo Server 执行 `BotRecipe` 本地分享或导出 THEN System SHALL 保持既有行为向后兼容，不要求连接 Hub。

[设计 §2.3.1](design.md#s2-3-1) · [设计 §3.1–§3.2](design.md#s3-1) · [任务 1.1–1.2、2.1](tasks.md#t1-1) · [验收场景 S7-1](docs/README.md#s7-1)

---

<a id="r2"></a>
### 需求 2：企业角色模板独立实例化与模型/所有权隔离

**用户故事：** 作为企业员工，我希望从企业模板目录导入获准角色模板并生成完全属于我自己的独立机器人，同时无需且不能配置任何个人模型，以便快速获得标准化岗位助手并守住企业模型与机器人归属红线。

#### 验收标准

1. WHEN 多名员工从企业目录导入同一已批准的角色模板 THEN System SHALL 在各自的企业员工实例中创建全新的独立 `Bot`（独立 `Bot` ID、独立 `Conversation`、独立 `bot_dm` 频道与独立记忆空间），彼此会话、记忆与偏好完全隔离；模板发布者不因发布模板获得任何导入 Bot 的访问权或管理权。
2. WHEN 导入的角色模板（或历史导出文件）中包含任何个人模型字段、供应商名称、API Key、自定义模型地址或例程级模型覆盖 THEN System SHALL 在服务端与实例化链路一律忽略并剥离，改由 Hub 统一提供的企业模型能力匹配执行；员工端不得通过导入、编辑模板或修改 Bot 配置指定模型，且设置页继续仅显示本人在当前企业的只读 Token 用量。
3. WHEN 角色模板声明了所需插件、连接器或例程草案 THEN System SHALL 仅将插件列为待授权依赖、将例程落地为未启用草案，绝不继承模板发布者的插件凭据、OAuth 登录态、密钥审批或定时授权。
4. WHEN 员工使用与同一请求 ID 重复提交模板导入请求 THEN System SHALL 按幂等语义返回已创建的同一 Bot 结果，不生成重复 Bot 实例。

[设计 §2.3.2](design.md#s2-3-2) · [设计 §3.2–§3.3](design.md#s3-2) · [任务 1.3、2.2](tasks.md#t1-3) · [验收场景 S7-2](docs/README.md#s7-2)

---

<a id="r3"></a>
### 需求 3：Outcome 工作流模板复用与强制重授权

**用户故事：** 作为企业目标负责人，我希望复用企业目录中的 Outcome 工作流模板发起新的单次目标或周期目标，并在创建前显式重新指定参与人、授权范围、执行环境与承担项目，以便在合规授权下高效复用标准流程。

#### 验收标准

1. WHEN 员工在企业空间选择已批准的 Outcome 工作流模板创建新目标 THEN System SHALL 引导并强制重新确认本次目标的负责人、角色槽位对应的实际参与人/本人 Bot、所需数据与插件授权、目标执行环境（获准云电脑/受控环境）、承担部门/项目与人工审批节点状态，未完成全部必填重授权确认前禁止进入执行态。
2. WHEN 工作流模板包含历史模型绑定、费用字段或预算字段 THEN System SHALL 自动忽略模型绑定并按 `Hub 003` 统一能力匹配；员工端界面仅展示与核对承担部门/项目及审批状态，绝不向员工展示模型名称、供应商、采购价格、企业预算或他人用量。
3. WHEN 复用工作流模板涉及跨员工协作角色槽位 THEN System SHALL 按 `017.3` 与 `Hub 005` 协作边界以全新委派请求发起确认，绝不自动获得他人 Bot 控制权或复用历史已批复的委派授权。
4. WHEN 员工在重授权确认后启动该 Outcome THEN System SHALL 生成独立的 `Outcome` 与初始 `OutcomeContractRevision`（记录来源模板 ID、版本号与策略版本），历史模板实例的产出、证据与审批证明不被带入新目标。

[设计 §2.3.2](design.md#s2-3-2) · [设计 §3.2–§3.3](design.md#s3-2) · [任务 2.2、3.1](tasks.md#t2-2) · [验收场景 S7-3](docs/README.md#s7-3)

---

<a id="r4"></a>
### 需求 4：版本升级、模板撤回与企业强制策略暂停

**用户故事：** 作为企业员工与业务负责人，我希望模板发布新版本或被撤回时不会悄悄破坏我正在执行的计划、个人记忆和已交付成果，同时在企业强制合规策略变化时能及时暂停受影响任务等待复核，以便兼顾稳定性与合规可控。

#### 验收标准

1. WHEN `Hub 006` 发布某角色模板或工作流模板的新版本 THEN System SHALL 默认仅将新版本用于新建 Bot 或新建目标，并向关联实例展示可选升级提示；绝不静默覆盖已确认的在途 `OutcomeContractRevision`、在途任务计划、员工个人记忆或已验收交付成果。
2. WHEN `Hub 006` 撤回某模板或模板版本 THEN System SHALL 立即阻止通过目录、深链或缓存再次导入该已撤回模板并说明撤回原因，同时保留此前已基于该模板交付的成果与合规审计溯源。
3. WHEN `Hub 006` 下发企业强制策略变更（如禁用高危工具/插件、更新强制审批门禁或合规规则）且命中当前在途任务或模板衍生 Bot/工作流 THEN System SHALL 立即在安全点暂停受影响的在途任务并提示负责人按新策略复核（不静默自动放行，也不覆盖或删除个人记忆与已交付成果）。
4. WHEN 企业网络中断或 Hub 暂时不可达导致无法确认模板有效性与强制策略状态 THEN System SHALL 拒绝基于未知状态新导入企业模板，并对依赖最新强制策略确认的受控步骤采取安全暂停（fail-closed），绝不降级至个人空间或使用本地旧缓存绕过撤回与策略限制。

[设计 §2.3.3](design.md#s2-3-3) · [设计 §4.2](design.md#s4-2) · [设计 §5](design.md#s5) · [任务 2.3](tasks.md#t2-3) · [验收场景 S7-4](docs/README.md#s7-4)

---

<a id="r5"></a>
### 需求 5：周期模板运行前核验与离职/撤权联动

**用户故事：** 作为周期性业务目标的负责人或接任同事，我希望由模板创建的周期任务在每次触发前自动核实授权、人员有效性与模板策略状态，并在原责任人离职或被撤权时安全暂停并衔接交接，以便杜绝沿用失效身份或旧授权持续运行。

#### 验收标准

1. WHEN 基于模板创建的周期目标或例程到达触发时间 THEN System SHALL 在派发执行前核验四项条件：当前所有者/负责人仍在职且具项目权限、所依赖数据与插件授权持续有效、来源模板未被标记为禁止运行的强制撤回态、且满足最新企业强制策略版本；任一项不满足或 Hub 无法确认时立即暂停本次触发并通知相关责任人。
2. WHEN 周期模板关联的责任人或协作者被撤权、移出项目或临时停权 THEN System SHALL 立即暂停后续周期触发与在途排队执行，不得沿用缓存凭据或旧授权继续跑完。
3. WHEN 拥有基于模板创建之企业 Bot 或周期目标的员工离职，并经 `Hub 008` 与 `017.4` 触发原企业机器人直接交接给指定有效用户 THEN System SHALL 保持周期任务与未确认外部操作为暂停态，交接完成后彻底隔离前任私聊、私人记忆、偏好与凭据，仅保留原 Bot 角色设定与获准业务模板溯源，待新所有者重新核对授权、参与人与执行环境后方可恢复运行。
4. WHEN 员工主动切换回个人服务器 THEN System SHALL 不将企业模板目录、企业周期任务或企业凭据带入个人空间。

[设计 §2.3.3](design.md#s2-3-3) · [设计 §4.2](design.md#s4-2) · [任务 2.3、3.2](tasks.md#t2-3) · [验收场景 S7-5](docs/README.md#s7-5)

---

## 非功能需求

### 非功能需求 1：隔离与向后兼容

1. WHEN 主仓运行于个人独立服务器模式 THEN System SHALL 完全保留既有 `BotRecipe` 解析、`SharedTemplateService` 频道卡片分享与本地 JSON 导出功能，不依赖 Hub 可用性。
2. WHEN 客户端、企业员工实例或 Hub 单独升级 THEN System SHALL 基于能力协商判断模板功能可用范围；旧端若不支持忽略模型绑定或强制重授权向导，不得在企业空间导入或发布模板。

### 非功能需求 2：确定性安全与幂等性

1. WHEN 导出脱敏规则存在误漏风险 THEN System SHALL 以服务端确定性规则扫描作为最终阻断门槛，不得仅依赖大语言模型提示词（如现有 `export-bot-template` skill）的自觉过滤。
2. WHEN 网络重试导致模板导出提交、目录导入或强制策略暂停事件重复送达 THEN System SHALL 通过幂等键与版本单调校验保证至多生效一次，不产生重复 Bot、重复 Outcome 或状态回退。

### 非功能需求 3：可观测性与隐私边界

1. WHEN 发生模板导出阻断、导入实例化、撤回拦截、强制策略暂停或周期触发前撤权拦截 THEN System SHALL 记录不含私聊正文、原始凭据与客户敏感明细的结构化审计事件（含操作人、模板 ID、版本、策略版本与原因码）。

## 成功定义

- 角色模板与 Outcome 工作流模板均具备标准化契约、服务端确定性脱敏阻断器与端到端企业目录导入重授权流程。
- 任意导入路径均无法绕过企业统一模型供给或向员工暴露模型配置/价格/企业预算，且同一模板导入生成的 Bot 在多员工间完全独立。
- 模板升级、撤回、企业强制策略变更与周期运行前撤权/离职联动均满足 fail-closed 要求并通过 [验收场景 S7-1 至 S7-6](docs/README.md) 全部核验。
