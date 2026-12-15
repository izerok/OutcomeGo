# 设计文档 - 角色模板与 Outcome 工作流复用（017.7）

状态：Draft

[总览](README.md) · [需求](requirements.md) · [任务清单](tasks.md) · [验收场景](docs/README.md) · [父级总纲 设计 §3.7](../017-企业空间接入与协作/design.md#s3-7)

## 1. 概述

### 1.1 目标

1. 在复用主仓现有 `BotRecipe`、`SharedTemplateService`、`BotService`、`AgentDataStore` 与 `Outcome` 计划/调度基线的前提下，补齐企业角色模板与 Outcome 工作流模板的脱敏导出、独立实例化、强制重授权及版本/撤回/强制策略治理闭环。
2. 严守企业空间产品红线：企业模型由 Hub 统一供给、员工端隐藏模型设置且仅见本人当前企业只读 Token 用量；机器人单一所有者、模板共享不共享机器人；离职交接直接转移同一企业机器人并彻底隔离前任私人内容。
3. 保持个人独立服务器零侵入、双仓仅通过版本化契约交互（不直连 Hub 存储、不依赖 Hub 私有路径）。

### 1.2 覆盖需求

- [需求 1：角色模板与 Outcome 工作流模板脱敏导出](requirements.md#r1)
- [需求 2：企业角色模板独立实例化与模型/所有权隔离](requirements.md#r2)
- [需求 3：Outcome 工作流模板复用与强制重授权](requirements.md#r3)
- [需求 4：版本升级、模板撤回与企业强制策略暂停](requirements.md#r4)
- [需求 5：周期模板运行前核验与离职/撤权联动](requirements.md#r5)

### 1.3 技术约束与设计边界

- **契约层**：`packages/contracts`（TypeScript，零服务端运行态依赖），扩展 `bot-recipe.ts` 并新增工作流模板与脱敏报告契约。
- **数据层**：`packages/db/prisma/schema.prisma`（PostgreSQL + Prisma），仅存储主仓侧模板引用溯源、重授权快照、本地策略版本与周期前置校验状态；企业目录权威状态由 `Hub 006` 托管。
- **服务与调度层**：`apps/server`、`packages/messaging` 与 `apps/worker`（Effect / pg-boss），服务端执行确定性脱敏阻断、模型绑定剥离、周期运行前核验与强制策略暂停。
- **客户端层**：`packages/client-core`、`apps/desktop`、`mobile/shared` / `apps/android` / `apps/ios`，企业态隐藏全部模型配置与价格/预算，提供脱敏确认与重授权向导。
- **安全失败原则（Fail-Closed）**：企业空间下 Hub 失联、模板撤回状态未知、强制策略版本不可核验或持续授权无法确认时，拒绝新导入并暂停受影响周期/在途任务，严禁回退至个人空间或忽略策略放行。

---

<a id="s2"></a>
## 2. 架构与双仓职责

### 2.1 系统拓扑与双仓边界

```mermaid
flowchart TB
    subgraph Client["OutcomeGo 通用客户端（桌面 / 移动 / Web）"]
        ExpUI["导出脱敏预览与人工确认"]
        CatUI["企业模板目录浏览与重授权向导"]
        NoticeUI["升级提示 / 撤回拦截 / 强制策略暂停卡"]
    end

    subgraph EmpInst["企业员工实例（OutcomeGo 主仓 Server + Worker）"]
        San["TemplateSanitizer（确定性脱敏扫描与剥离）"]
        Inst["EnterpriseTemplateService（目录适配 / Bot 与 Outcome 实例化）"]
        PolicyGuard["PolicyAndScheduleGuard（强制策略暂停 / 周期触发前核验）"]
        LocalDB[("员工实例 DB（Bot / Outcome / Routine + 模板溯源）")]
    end

    subgraph Hub["OutcomeGo Hub（仅按编号引用）"]
        H006["Hub 006：模板目录 / 审核 / 受众 / 版本 / 撤回 / 强制策略"]
        H003["Hub 003：企业模型能力重匹配（不向员工透出模型与成本）"]
        H005["Hub 005：协作目录 / 委派审批 / 撤权事件"]
        H008["Hub 008：离职与 Bot 直接交接状态"]
    end

    ExpUI -->|提交草案与确认| San
    San -->|已脱敏草案提交审核| H006
    CatUI -->|拉取已批准版本| H006
    CatUI -->|提交重授权表单| Inst
    Inst -->|查询能力匹配与合法性| H003
    Inst -->|发起跨员工协作槽位确认| H005
    Inst -->|写入独立 Bot / Outcome / 溯源| LocalDB
    H006 -->|新版 / 撤回 / 强制策略事件| PolicyGuard
    H005 -->|撤权 / 移出项目事件| PolicyGuard
    H008 -->|离职 / 交接事件| PolicyGuard
    PolicyGuard -->|安全暂停并落账| LocalDB
    PolicyGuard -->|展示复核提示| NoticeUI
```

### 2.2 双仓与主仓内部模块职责

| 归属 | 模块 / 编号 | 职责 | 输入 | 输出 |
| --- | --- | --- | --- | --- |
| Hub 侧 | `Hub 006` | 模板审核、发布范围/受众控制、版本号权威分配、版本撤回与强制策略发布 | 主仓提交的已脱敏模板草案、目录查询与状态核验请求 | 模板清单、批准版本载荷、撤回状态、强制策略版本号与影响范围 |
| Hub 侧 | `Hub 003` / `Hub 005` / `Hub 008` | 企业模型统一能力供给与只读个人 Token 统计；协作权限交集与撤权；离职与原 Bot 唯一归属切换 | 模型能力需求标签、协作委派请求、周期运行前核验请求 | 受控能力匹配结果、授权裁决、成员有效性与交接态 |
| 主仓契约 | `packages/contracts` | 定义 `EnterpriseBotTemplate`、`OutcomeWorkflowTemplate`、`TemplateSanitizationReport` 与重授权载荷校验 | 原始 JSON / DTO | 规范化强类型模板与校验结果 |
| 主仓服务端 | `TemplateSanitizer`（新增） | 对角色模板与已验收 Outcome 执行确定性剥离与高风险阻断扫描（替代纯提示词脱敏） | 本地 `Bot` / 已验收 `Outcome` 快照 | 脱敏模板草案 + 剥离/阻断报告 |
| 主仓服务端 | `EnterpriseTemplateService`（新增，复用 `SharedTemplateService`、`BotService`、`OutcomeService`、`OutcomePlanService`） | 对接 `Hub 006` 提交、拉取目录、强制剥离模型绑定、实例化独立 Bot 或重授权新 Outcome | 模板版本载荷 + 员工重授权确认单 | 新独立 `Bot` / 新 `Outcome` + 模板溯源记录 |
| 主仓消息/存储 | `packages/messaging/src/agent-data.ts`、`packages/db` | 落地模板技能/例程草案、隔离导入技能溯源、持久化模板溯源与策略版本号 | `Bot` 初始化上下文、策略更新指令 | 无模型绑定、无继承授权的独立 Bot 运行态 |
| 主仓 Worker | `apps/worker`（扩展 `routine-dispatch` 与事件消费） | 周期触发前四项核验、响应撤回/强制策略/撤权/离职事件并安全暂停受影响任务 | 周期到期任务、Hub 策略/撤权/离职通知 | 允许派发或置入 `paused`（附复核原因） |
| 主仓客户端 | `packages/client-core`、`apps/desktop`、`mobile/` | 导出脱敏确认、企业目录导入、Outcome 重授权向导、版本/撤回/暂停横幅；全端隐藏模型与成本 | 服务端模板与重授权 API | 用户确认动作与清晰状态反馈 |

### 2.3 关键数据流

<a id="s2-3-1"></a>
#### 2.3.1 脱敏导出与提交审核流（覆盖需求 1）

1. **前置门禁**：校验当前处于企业空间且会话有效；导出 Outcome 工作流时校验目标 `Outcome.acceptedAt != null` 且存在已批准的 `OutcomeContractRevision`；个人空间不触发企业导出。
2. **结构提取**：
   - 角色模板：读取 Bot 公开定位、获准业务 `profile`/`log` 记忆、技能正文、例程提示词草案及市场插件 ID（复用 `SharedTemplateService` 对非自定义插件的白名单过滤，并排除 `PluginDraft` 与自定义 MCP 凭据）。
   - Outcome 工作流模板：从最新已批准 `OutcomeContractRevision` 提取目标模板、`OutcomeAcceptanceCriterion`（验收标准与验证方式）、`plan` 任务 DAG（`PlanTask` 依赖、预估工时、执行类型 `agent`/`human`）、抽象角色槽位（非具体 `botId`/`ownerId`）与人工审批节点结构。
3. **确定性脱敏与阻断**：`TemplateSanitizer` 自动剥离私聊、私人记忆、附件/成果/证据/审阅/回执、`approvedBy`/`approvedAt`/`approvalProof`、`budget` 金额与 `inferenceProvider`/`inferenceModel`/`inferenceReasoning`、具体人员/设备/云电脑标识；同时对剩余文本执行密钥/Token 正则、敏感本地路径（如 `/Users/`、`/home/`、`C:\`、内网 IP）与疑似客户/人员标识扫描。命中阻断项时返回定位清单，拒绝提交。
4. **人工确认与幂等提交**：前端展示脱敏摘要与变更对比，经发起人明确确认后，以 `clientRequestId` 幂等提交至 `Hub 006` 进入审核流，本机记录提交回执。

<a id="s2-3-2"></a>
#### 2.3.2 企业导入、独立实例化与重授权流（覆盖需求 2、需求 3）

1. **目录校验**：导入前实时向 `Hub 006` 核验模板版本处于 `published` 且当前员工位于允许受众内；若已撤回或 Hub 不可达，直接阻断并提示。
2. **强制忽略模型绑定**：解析载荷时无条件丢弃任何 `inferenceProvider`/`inferenceModel`/`inferenceReasoning`/自定义模型地址/价格预算字段，仅保留任务能力标签（如文本推理、生图、语音）交由 `Hub 003` 在执行期统一匹配企业模型；同时检查模板声明的运行时引擎符合企业准入（默认 `pi`）。
3. **角色模板实例化**：
   - 调用 `BotService.create`（复用幂等 `IdempotencyRecord`）生成全新 `Bot` UUID、独立 `Conversation`、独立 `bot_dm` 频道，并写入 `TemplateProvenance`（`templateId`、`templateVersion`、`policyVersion`、`sourceSpace: "enterprise"`）。
   - `AgentDataStore.initializeBot` 将例程写为未启用草案（`template-routines/*.md`），插件仅记录为待授权依赖，技能写入时携带来源溯源且不覆盖其他员工/私人已有同名自定义技能；新 Bot 归属当前导入员工独占，模板发布者无任何访问或控制权。
4. **Outcome 工作流模板重授权实例化**：
   - 客户端打开重授权向导，强制填写/确认：本次目标负责人、每个角色槽位对应的实际参与人或本人 Bot、所需数据与插件的显式授权范围、执行环境（获准云电脑/受控环境，不继承历史设备绑定）、承担部门/项目与人工审批节点状态（界面不展示模型价格或企业预算）。
   - 涉及跨员工角色槽位时，按 `017.3` 规则通过 `Hub 005` 发出待确认委派请求，未获对方确认前不得代为执行。
   - 服务端复验全部必填重授权字段完备后，创建全新 `Outcome` 与初始 `OutcomeContractRevision`（绑定新 `TemplateProvenance` 与可选周期规则），不复制历史审批证明或历史产物。

<a id="s2-3-3"></a>
#### 2.3.3 版本变更、撤回、强制策略与周期运行前核验流（覆盖需求 4、需求 5）

1. **新版本发布**：Hub 通知或目录同步发现新版本时，主仓仅在模板目录与关联对象上展示“有新版可用（仅建议用于新建）”提示，绝不自动修改已确认的 `OutcomeContractRevision`、在途 `OutcomeWorkItem`、已导入 Bot 的记忆或已验收成果。
2. **模板撤回**：收到撤回事件或拉取校验发现 `revoked` 时，本地标记目录缓存失效、阻止一切新导入（含深链与离线缓存）；已交付成果保持只读可查。
3. **企业强制策略变更**：收到 `Hub 006` 强制策略升级（`mandatoryPolicyVersion` 递增或命中特定 `templateId`/插件/规则）时，`PolicyAndScheduleGuard` 扫描本地 `TemplateProvenance` 匹配的在途 `Outcome`、活跃周期配置及受影响任务，在安全点置为 `paused`（原因码 `enterprise_policy_changed`），保留个人记忆与已交付成果，并推送复核卡片。
4. **周期触发前四项核验**：`apps/worker` 在 `routine-dispatch` / 周期 Outcome 触发前调用 `PolicyAndScheduleGuard.preflightCheck`，依次核实：（a）当前所有者与责任人在职且具备项目权限；（b）依赖插件/数据授权仍有效；（c）来源模板未处于禁止运行的强制撤回态；（d）本地记录的策略版本不低于 Hub 最新强制策略版本。任一项失败或 Hub 不可达均跳过派发并将该周期配置置为 `paused`；若因离职交接（`Hub 008` / `017.4`）完成原 Bot 移交，周期任务继续保持暂停且前任私聊/私人记忆/凭据已剥离，待新所有者重走重授权确认后方可恢复。

---

<a id="s3"></a>
## 3. 组件、数据结构与契约边界

<a id="s3-1"></a>
### 3.1 真实代码复用与改造点

| 目标路径 | 现有实现 | 改造内容 |
| --- | --- | --- |
| `packages/contracts/src/bot-recipe.ts` | 定义 `BotRecipe` 与 `parseBotRecipe` | 保持个人版 `BotRecipe` 向后兼容；新增企业模板信封字段校验与显式禁止/剥离模型绑定与凭据字段的解析辅助 |
| `workflow-template.ts`（新增） | 无 | 定义 `OutcomeWorkflowTemplate`、`RoleSlotSpec`、`ApprovalGateSpec`、`TemplateSanitizationReport`、`WorkflowReauthInput` 与能力要求枚举 |
| `packages/db/prisma/schema.prisma` | `Bot`、`Outcome`、`Routine` 无模板版本/策略溯源字段 | 新增 `TemplateProvenance`（或轻量关联表 `outcomego_template_provenance`）记录 `entityType`（`bot`/`outcome`/`routine`）、`entityId`、`templateId`、`templateVersion`、`policyVersion`、`reauthSnapshot`、`policyStatus` |
| `template-sanitizer.ts`（新增） | 仅 `packages/messaging/src/prompts/managed-skills.json` 中靠 LLM 提示词过滤 | 实现确定性脱敏提取器与敏感内容扫描阻断器（覆盖 Bot 与已验收 Outcome） |
| `enterprise-template-service.ts`（新增） | `apps/server/src/services/shared-template-service.ts` 仅做本机频道卡片 | 对接 `Hub 006` 客户端适配、导出提交、目录读取、忽略模型绑定导入、Outcome 重授权实例化；保留 `SharedTemplateService` 服务个人空间 |
| `apps/server/src/services/bot-service.ts`、`packages/messaging/src/agent-data.ts` | `create` 写 `templateRecipe`；`initializeBot` 写入全局 `SavedSkill` 且未记溯源 | 企业态导入强制清空模型字段、写入 `TemplateProvenance`、为导入技能增加模板来源标记避免覆盖用户自有技能 |
| `apps/server/src/services/outcome-plan-service.ts`、`outcome-service.ts`、`outcome-schedule-service.ts` | 创建/编辑 Outcome 与计划，不含模板提取或强制策略暂停钩子 | 提供从已验收 Outcome 只读提取蓝图方法、基于重授权载荷创建新 Outcome 方法、强制策略安全暂停方法 |
| `template.ts`（新增）与 `apps/server/src/routes/channel.ts` | `channel.ts` 仅暴露 `/api/channel-messages/:id/bot-template` | 新增企业模板导出预览/提交、目录查询、导入与重授权路由；保持原频道卡片路由在个人空间可用 |
| `apps/worker/src/worker.ts` 与 `apps/server/src/services/schedule-service.ts` | `routine-dispatch` 直接派发到期例程，无企业持续授权与强制策略校验 | 接入 `PolicyAndScheduleGuard.preflightCheck` 与强制策略/撤权暂停消费逻辑 |
| `packages/client-core/src/client.ts`、`apps/desktop/src/renderer/components/outcomego/`、`apps/ios/Sources/Core/BotTemplateExport.swift` | 本地模板导出与频道卡片 UI | 新增企业模板目录、导出脱敏预览确认、Outcome 重授权向导与策略暂停提示；隐藏全部模型配置与价格/预算 |

<a id="s3-2"></a>
### 3.2 核心数据结构

#### 3.2.1 `OutcomeWorkflowTemplate`（契约模型，覆盖需求 1、3）

| 字段 | 类型 | 必填 | 说明 | 约束 |
| --- | --- | --- | --- | --- |
| `schemaVersion` | `"1"` | 是 | 契约版本号 | 用于三方兼容判断 |
| `templateKind` | `"outcome_workflow"` | 是 | 区分角色模板与工作流模板 | 固定枚举 |
| `title` / `summary` | `string` | 是 | 脱敏后的目标标题与说明 | 禁止含客户敏感标识或本地路径 |
| `goalTemplate` | `object` | 是 | 目标范围与交付物结构描述 | 剥离历史附件、成果与人员 ID |
| `criteriaTemplates` | `Array<{ ordinal, statement, required, verificationMethod, evidenceRequired }>` | 是 | 来自 `OutcomeAcceptanceCriterion` 的验收标准模板 | 至少 1 条 |
| `roleSlots` | `Array<{ slotKey, roleName, requiredBotTemplateId?, collaborationMode }>` | 是 | 抽象角色槽位（本人执行 / 跨员工协作） | 禁止包含具体 `userId`、`botId` |
| `taskTemplates` | `Array<{ planKey, title, instructions, roleSlotKey, executorType, dependsOn, covers, estimateMinutes? }>` | 是 | 来自 `PlanTask` 的无环任务 DAG | 校验无环且引用合法 `roleSlotKey` |
| `approvalGates` | `Array<{ gateKey, afterPlanKey?, title, required }>` | 否 | 人工审批节点定义 | 不包含任何历史 `approvedBy`/`approvalProof` |
| `requiredPlugins` | `Array<{ pluginId, scopeHint }>` | 否 | 所需市场插件与最小权限说明 | 禁止含自定义未审核插件、凭据或账号槽位 |
| `capabilityHints` | `Array<"reasoning" \| "image" \| "voice" \| "browser">` | 否 | 抽象能力需求提示 | **严禁包含具体模型名、供应商、价格或预算** |
| `recurrenceSuggestion` | `{ scheduleKind, cronExpression?, intervalSeconds?, timezoneMode }?` | 否 | 可选周期建议 | 导入后默认未启用，须重授权确认生效 |

#### 3.2.2 `TemplateProvenance`（主仓持久化溯源模型，覆盖需求 2、3、4、5）

| 字段 | 类型 | 必填 | 说明 | 约束 |
| --- | --- | --- | --- | --- |
| `id` | `UUID` | 是 | 主键 | — |
| `entityType` | `"bot" \| "outcome" \| "routine"` | 是 | 关联的本地实体类型 | 与 `entityId` 联合唯一 |
| `entityId` | `UUID` | 是 | 本地 `Bot` / `Outcome` / `Routine` ID | — |
| `spaceId` | `string` | 是 | 所属企业空间 ID | 防止跨空间串用 |
| `templateId` | `string` | 是 | `Hub 006` 模板唯一标识 | — |
| `templateVersion` | `string` | 是 | 导入时锁定的模板版本 | 仅记录，不随新版静默变更 |
| `policyVersion` | `string` | 是 | 导入/最近复核通过的企业强制策略版本 | 低于 Hub 最新强制版本时触发暂停 |
| `policyStatus` | `"active" \| "review_required" \| "paused_by_policy" \| "paused_by_auth"` | 是 | 当前合规与授权状态 | 周期触发前强校验 |
| `reauthSummary` | `Json` | 是 | 重授权确认摘要（负责人、承担项目/部门、环境等级、审批状态） | 不含密钥、私聊、模型名与预算金额 |

<a id="s3-3"></a>
### 3.3 接口契约边界

1. **导出预览与脱敏扫描**：`POST /api/v0/enterprise/templates/export-preview`
   - 输入：`{ sourceType: "bot" | "outcome", sourceId: string }`
   - 输出：`{ draft, sanitizationReport: { strippedFields, warnings, blockers }, canSubmit: boolean }`
   - 校验：Outcome 必须已验收；存在 `blockers` 时 `canSubmit = false`。
2. **提交企业模板审核**：`POST /api/v0/enterprise/templates/submissions`
   - 输入：`{ clientRequestId, sourceType, sourceId, confirmedDraft, audienceHint? }`
   - 输出：`{ submissionId, status: "pending_review", digest }`
   - 校验：服务端二次复跑 `TemplateSanitizer`（不信任前端已确认文本），校验幂等后转交 `Hub 006`。
3. **导入角色模板为独立 Bot**：`POST /api/v0/enterprise/templates/:templateId/import-bot`
   - 输入：`{ clientRequestId, templateVersion, botNameOverride? }`
   - 输出：`{ botId, provenance, ignoredFields }`
   - 校验：实时核验 `Hub 006` 版本未撤回且在受众内；强制剥离所有模型字段。
4. **导入工作流模板为新 Outcome（含周期配置）**：`POST /api/v0/enterprise/templates/:templateId/instantiate-outcome`
   - 输入：`{ clientRequestId, templateVersion, reauthorization: { ownerId, roleAssignments, pluginGrants, environmentId, chargebackProjectId, approvalConfirmed, recurrence? } }`
   - 输出：`{ outcomeId, contractRevisionId, provenance, pendingDelegations }`
   - 校验：重授权必填项缺失返回 `422`；跨员工槽位生成待确认委派而非直接启动。
5. **Hub 策略/撤回同步钩子与周期前置核验**：内部契约对接 `Hub 006`/`Hub 005`/`Hub 008`，消费 `template.version_published`、`template.revoked`、`template.mandatory_policy_changed` 与成员撤权/离职事件，以版本号单调递增保证幂等。

---

<a id="s4"></a>
## 4. 状态模型与兼容性设计

<a id="s4-1"></a>
### 4.1 模板关联实体的策略状态流转（覆盖需求 4、5）

| 状态 | 含义 | 进入条件 | 退出条件 |
| --- | --- | --- | --- |
| `active` | 授权与策略有效，允许正常执行与周期触发 | 重授权完成且满足当前强制策略 | 新版本提示不改变状态；命中强制策略变更进入 `paused_by_policy`；撤权/离职进入 `paused_by_auth` |
| `paused_by_policy` | 因企业强制策略变更或禁止运行的强制撤回而暂停 | `Hub 006` 强制策略版本升级命中本实体，或周期核验无法确认策略 | 负责人完成按新策略的复核确认后恢复 `active`，或主动取消/归档 |
| `paused_by_auth` | 因负责人/协作者撤权、离职交接或插件授权失效而暂停 | 周期前核验失败、撤权事件或 `Hub 008` 离职交接触发 | 原责任人恢复权限，或离职交接后新所有者重走重授权确认，恢复 `active` |

<a id="s4-2"></a>
### 4.2 兼容性设计

1. **个人空间零侵入**：
   - `BotRecipe` 原有字段（`profile`、`memory`、`skills`、`routines`、`plugins`、`gettingStarted`、`visibility`）与 `SharedTemplateService` 频道卡片行为全部保留；个人服务器不加载企业目录与强制策略拦截器。
   - 个人空间导出或导入的模板绝不自动同步到企业空间；若用户将个人导出 JSON 手动导入企业空间（经允许入口），必须强制走企业脱敏扫描与模型绑定剥离流程。
2. **客户端 / 企业员工实例 / Hub 三方兼容（延续总纲 §4.2）**：
   - **旧客户端 + 新 Hub/实例**：若客户端未声明支持企业模板重授权向导与模型隐藏能力，禁止进入企业空间或禁止发起企业模板导入/导出（fail-closed），不影响其连接个人服务器。
   - **新客户端 + 旧 Hub**：若 Hub 尚未开放 `Hub 006` 模板目录能力，客户端隐藏企业模板目录入口并仅保留既有已协商能力，不回退到本机频道公开链接绕过企业治理。
   - **新旧模板契约演进**：`OutcomeWorkflowTemplate.schemaVersion` 与能力标签列表支持未知可选字段安全忽略，但若新模板声明了当前实例不认识的强制策略类型（`unknownMandatoryPolicy`），实例必须拒绝导入或安全暂停，不可静默忽略强制约束。

---

<a id="s5"></a>
## 5. 失败处理矩阵（Fail-Closed）

| 异常/失败场景 | 检测点 | 安全处理策略 | 严禁行为 |
| --- | --- | --- | --- |
| 导出草案含密钥、敏感路径、客户敏感标识或未验收 Outcome | `TemplateSanitizer`（预览与提交二次校验） | 阻断提交，返回字段级定位与修正提示，不写入 Hub | 放行提交、仅靠提示词软过滤 |
| 导入模板残留个人模型绑定、价格或预算字段 | `parseBotRecipe` / `EnterpriseTemplateService` | 静默剥离并记入 `ignoredFields` 审计日志，统一由 `Hub 003` 匹配 | 写入 `Bot.inferenceModel` / `Routine.inferenceModel` 或向员工展示价格/预算 |
| 尝试导入已撤回模板或越权受众模板 | `EnterpriseTemplateService` 导入前实时向 `Hub 006` 核验 | 拒绝导入并返回 `409 template_revoked` / `403 template_forbidden` | 使用本地缓存完成导入 |
| 导出/导入请求因网络抖动重复到达 | `IdempotencyRecord` + `clientRequestId` | 相同载荷哈希返回同一结果；不同载荷哈希返回 `409` | 创建重复 Bot 或重复 Outcome |
| Hub 不可达导致无法确认撤回状态、强制策略或周期持续授权 | 目录导入网关 / `PolicyAndScheduleGuard` | 拒绝新导入；周期触发跳过并置为 `paused_by_policy` / `paused_by_auth`，显式提示等待恢复 | 降级至个人空间、沿用旧缓存放行周期执行 |
| 强制策略变更命中正在执行的任务 | `PolicyAndScheduleGuard` 消费策略事件 | 在安全点暂停任务并提示负责人复核；已触发外部动作结果不明时标记待核实 | 静默覆盖已确认计划、删除个人记忆或整段重放外部动作 |
| 周期模板原负责人离职或被撤权 | 撤权事件 / 周期触发前四项核验 / `Hub 008` 交接 | 立即暂停周期触发与排队任务；原 Bot 经 `017.4` 交接并剥离前任私人内容后，待新所有者重授权再恢复 | 沿用前任身份/凭据继续跑完，或交接后保留前任私聊与私人记忆 |

---

<a id="s6"></a>
## 6. 正确性不变量与验证映射

### 6.1 核心不变量

1. **脱敏门槛不可绕过**：任何进入 `Hub 006` 的角色或工作流模板必须通过服务端确定性 `TemplateSanitizer` 检查，绝不包含私聊、私人记忆、凭据、历史审批证明、个人模型绑定与具体设备绑定（验证 [需求 1](requirements.md#r1)）。
2. **模板共享不共享机器人与模型**：同一模板导入生成的多个 Bot 拥有独立所有者与完全隔离的运行态；任意模板均无法在企业空间激活个人模型或向员工暴露模型配置/成本/预算（验证 [需求 2](requirements.md#r2)、[需求 3](requirements.md#r3)）。
3. **非破坏性演化与安全暂停**：新版模板与撤回永不静默覆写已确认在途计划、个人记忆或已交付成果；强制策略变更、撤权、离职或 Hub 不可达时必进入安全暂停态（验证 [需求 4](requirements.md#r4)、[需求 5](requirements.md#r5)）。

### 6.2 验证映射

| 需求 | 设计章节 | 关联任务 | 验收场景 |
| --- | --- | --- | --- |
| [需求 1](requirements.md#r1) | [§2.3.1](#s2-3-1)、[§3.1–§3.3](#s3-1)、[§5](#s5) | [1.1–1.2、2.1](tasks.md#t1-1) | [S7-1](docs/README.md#s7-1) |
| [需求 2](requirements.md#r2) | [§2.3.2](#s2-3-2)、[§3.1–§3.3](#s3-1)、[§4.2](#s4-2) | [1.3、2.2](tasks.md#t1-3) | [S7-2](docs/README.md#s7-2) |
| [需求 3](requirements.md#r3) | [§2.3.2](#s2-3-2)、[§3.2–§3.3](#s3-2)、[§5](#s5) | [1.1、2.2、3.1](tasks.md#t1-1) | [S7-3](docs/README.md#s7-3) |
| [需求 4](requirements.md#r4) | [§2.3.3](#s2-3-3)、[§4.1–§4.2](#s4-1)、[§5](#s5) | [2.3、3.2](tasks.md#t2-3) | [S7-4](docs/README.md#s7-4)、[S7-6](docs/README.md#s7-6) |
| [需求 5](requirements.md#r5) | [§2.3.3](#s2-3-3)、[§4.1](#s4-1)、[§5](#s5) | [2.3、3.2](tasks.md#t2-3) | [S7-5](docs/README.md#s7-5) |

---

<a id="s7"></a>
## 7. 风险与未决项

### 7.1 主要风险

- **技能库全局命名冲突**：现有 `AgentDataStore.initializeBot` 将导入技能直接写入全局 `SavedSkill`（`botId: null`）并按名称去重，企业模板版本演进时容易与员工自有技能或旧版模板技能发生冲突，必须在任务 1.3 中隔离模板技能溯源。
- **敏感文本识别边界**：正则与规则扫描能阻断明显凭据、本地路径和结构化字段，但自然语言中的项目代号或客户简称仍需结合“扫描阻断 + 人工逐项确认 + Hub 审核”三层防线，不能将单一层视为完全充分。
- **与 `017.2`/`017.3`/`017.4` 的契约衔接**：模板导入的模型忽略、跨员工角色槽位委派与离职周期交接均依赖前置子规格的统一错误码与空间标识，需在联调前对齐公共契约字段。

<a id="s7-2"></a>
### 7.2 未决项（保留待业务与双仓联合确认，本设计不擅定）

1. **企业模板审核责任人及分级发布权限**：由部门负责人、业务线管理员还是平台管理员审核不同受众级别的模板，及跨部门发布是否需要二次审批（关联 `Hub 006`、`Hub 002`）。
2. **强制策略变更的适用范围与例外豁免流程**：哪些策略变更必须立刻暂停全部在途任务、哪些允许当前已近验收周期跑完后再切换，以及紧急豁免的审批路径（关联 `Hub 006`）。
3. **脱敏敏感词词典来源**：客户名称、内部代号等组织级敏感词表是否由 `Hub 006` 下发摘要规则供主仓扫描，还是在 Hub 审核阶段二次复检（关联 `Hub 006`）。
4. **模板来源技能的更新策略**：同一员工在多次导入新版角色模板时，已生成的同名技能草案是以版本号并存还是允许单次显式覆盖（默认保守并存，待体验评审确认）。

<a id="planned-modules"></a>
## 拟新增模块与现有目录

下表区分工作树中已有的目录与本规格建议新增的文件。实际划分可在实现时调整，任务清单按文件名引用。

| 已有目录 | 拟新增文件 |
| --- | --- |
| `apps/server/src/routes` | `template.ts` |
| `apps/server/src/services` | `enterprise-template-service.ts` |
| `apps/server/src/services` | `policy-schedule-guard.ts` |
| `apps/server/src/services` | `template-sanitizer.ts` |
| `packages/contracts/src` | `workflow-template.ts` |
