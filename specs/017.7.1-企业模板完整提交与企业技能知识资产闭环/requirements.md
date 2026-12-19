# 需求文档 - 企业模板完整提交与企业技能知识资产闭环

状态：Draft · 关联：[总览](README.md) · [设计](design.md) · [任务清单](tasks.md) · [验收场景](docs/README.md)

## 简介

`017.7` 完成了主仓企业模板中心的基础骨架，但在真实企业业务使用中存在以下明显断点：

1. **提交流程不完整且操作门槛高**：员工端「脱敏导出」要求手填 `Bot ID` / `Outcome ID`，扫描后无法预览或编辑草稿，也无法在提交时装配 Skill 正文、手动上传知识包文件，或从企业已准入列表勾选 MCP 与插件；
2. **缺少提交权限感知与审核反馈**：所有员工都能看到提交界面却无法提前知道自己是否在 Hub 提交人白名单内，提交后也看不到审核状态与退回原因；
3. **双仓契约存在字段断层**：主仓 `policy-schedule-guard.ts` 与 Hub `instantiation-check` 存在响应字段不对齐，且角色模板导入时缺少知识包文件下载落地；
4. **企业技能安装与调用链路未闭环**：员工无法从企业资产目录单独一键安装/卸载企业技能；管理员在 Hub 停用某企业技能后，员工实例不会自动移除磁盘 `SKILL.md` 并实时阻断 Agent 调用。

本规格面向企业空间内的 **获授权模板提交人** 与 **普通企业员工**，在保持个人空间零侵入的前提下，补齐 OutcomeGo 主仓服务端、运行时（`AgentDataStore`）与桌面端前端（`apps/desktop`）的完整闭环。

## 术语表

- **员工实例服务端**：运行于企业员工隔离工作空间内的 OutcomeGo Server（`apps/server`）。
- **受管企业技能（Managed Enterprise Skill）**：员工从 Hub 企业资产目录一键安装到本地工作空间或指定 Bot 的技能，记录于 `EnterpriseSkillInstallation` 与 `SavedSkill`（带企业资产溯源），不可由员工或 Bot 通过 `UpdateSkill` 篡改内容，且受 Hub 停用策略实时管控。
- **企业只读知识目录**：随企业模板导入或知识包挂载时，经 Hub 受控下载校验 `sha256` 后落盘至受控只读目录的业务文档，供指定 Bot 按授权检索读取，且受 `KNOWLEDGE_SUSPENDED` 策略实时管控。

## 范围说明

### In Scope

- 主仓代理路由与 `EnterpriseHubTemplateGateway` 扩展：对接 Hub `006.1` 的权限查询、已准入资产目录（MCP/插件/Skill/知识包）、知识包文件上传/下载、我的提交、技能 `install-check` 与策略指令拉取，并修复 `instantiation-check` 双仓契约对齐；
- 员工端桌面 UI（`EnterpriseTemplateCenter.tsx` 及拆分组件）完整重构：模板目录（含详情预览与下拉化重授权向导）、提交企业模板向导（权限门禁 + 下拉选源/空白起草 + Skill/知识包文件上传/已准入 MCP 与插件装配 + 草稿与脱敏预览）、我的提交、企业技能目录（一键安装/卸载与停用状态警示）；
- 主仓 Prisma 数据模型扩展（`EnterpriseSkillInstallation`、`EnterpriseKnowledgeMount`）与 `AgentDataStore` 运行时集成：企业技能隔离落盘、Agent 技能目录投影、Bot 禁止编辑受管技能、收到 Hub 停用策略后立即删除/隔离磁盘 `SKILL.md` 并刷新运行时目录阻断调用；
- 随角色模板导入自动落地隔离 Skill 与下载只读知识包文件，纳入只读检索范围并受停用策略管控。

### Out of Scope

- Hub 管理后台 UI、Hub 数据库与 Hub 本机知识包文件存储（由 `Hub 006.1` 负责）；
- 移动端（iOS/Android）新增模板提交编辑器（本期以桌面端与共享 `client-core` 契约为交付主体，保持移动端既有只读目录兼容）；
- 个人空间模板或本地私有技能库的既有行为变更。

## 需求

<a id="r1"></a>
### 需求 1：提交权限门禁与“我的提交”追踪

**用户故事：** 作为企业员工，我希望打开企业模板中心时就能明确知道自己是否有权提交企业模板，并能在提交后持续查看 Hub 管理员的审核状态与退回原因，以便及时修改重提。

#### 验收标准

1. WHEN 企业员工打开企业模板中心 THEN 客户端 SHALL 通过员工实例代理（`GET /api/enterprise/templates/permissions`）向 Hub 查询当前成员提交权限；若 `canSubmitTemplate === false`，前端 SHALL 隐藏或禁用提交向导并展示清晰引导（联系企业管理员在 Hub 提交白名单中授权）。
2. WHEN 未在白名单内的员工绕过前端直接调用员工实例的模板提交或知识包文件上传接口 THEN 员工实例服务端 SHALL 透传 Hub 返回的 `403 template_submitter_not_authorized`，不得本地缓存或静默放行。
3. WHEN 获授权提交人切换到「我的提交」视图 THEN 客户端 SHALL 展示其提交过的模板版本列表，包含模板名称、类型、版本号、状态（审核中/已发布/已退回/已撤回）、提交时间、审核意见或退回原因。
4. WHEN 某条提交被管理员退回 THEN 提交人 SHALL 可在界面上清晰看到退回原因，并基于该记录重新进入编辑提交新版本。

[设计 §2.1](design.md#s2-1) · [设计 §3.3.1](design.md#s3-3-1) · [设计 §3.5](design.md#s3-5) · [任务 1.1](tasks.md#t1-1) · [任务 3.1](tasks.md#t3-1)

<a id="r2"></a>
### 需求 2：完整的企业模板提交前端流程（Skill、知识包文件、已准入 MCP 与插件）

**用户故事：** 作为获授权的企业模板提交人，我希望在前端直观地从现有 Bot/Outcome 导入或空白起草企业模板，完整配置 Skill、手动上传知识包允许文件，并直接从企业现有允许使用的 MCP/插件列表中勾选依赖，经过预览与脱敏确认后提交给 Hub 管理员审核。

#### 验收标准

1. WHEN 提交人进入「提交企业模板」向导 THEN 前端 SHALL 支持选择模板类型（角色模板 / 工作流模板），并支持两种起草模式：(a) 从下拉列表选择本人名下的企业 Bot 或已验收 Outcome 自动填充初稿（无需手动输入 UUID）；(b) 从空白表单直接起草。
2. WHEN 提交人配置模板中的 **MCP 与插件** THEN 前端 SHALL 从员工实例代理（`GET /api/enterprise/templates/assets?kind=mcp,plugin`）拉取 Hub 当前企业已准入（`APPROVED`）的 MCP 与插件列表供勾选，禁止自由输入未准入的外部 MCP/插件，并在界面明确提示“目录准入不等于后端业务数据授权”。
3. WHEN 提交人配置模板中的 **Skill** THEN 前端 SHALL 支持：(a) 从本实例已有技能下拉带入并编辑其名称、描述与 `SKILL.md` 正文；(b) 手动新增内嵌 Skill；(c) 勾选引用企业资产目录中已准入的企业技能。
4. WHEN 提交人配置模板中的 **知识包** THEN 前端 SHALL 支持：(a) 勾选引用企业已准入知识包；(b) **手动选择/拖拽上传允许格式的文件**（经 `POST /api/enterprise/templates/knowledge-files` 上传至 Hub 本机存储并实时展示上传进度、SHA-256、格式/大小限制与脱敏扫描结果；支持移除与重传）。
5. WHEN 提交人点击“脱敏预览与提交” THEN 前端 SHALL 展示完整待提交草稿预览（基础信息、指令/工作流节点、Skill 列表、知识包文件列表、已选 MCP/插件、建议受众与变更说明）以及确定性脱敏报告；无阻断项且逐项确认警告与承诺声明后方可提交至 Hub 进入审核队列。

[设计 §2.3.1](design.md#s2-3-1) · [设计 §3.3.2](design.md#s3-3-2) · [设计 §3.5](design.md#s3-5) · [任务 1.2](tasks.md#t1-2) · [任务 3.2](tasks.md#t3-2)

<a id="r3"></a>
### 需求 3：双仓契约对齐、模板详情预览与导入落地（含知识包与工作流选择器）

**用户故事：** 作为企业员工，我希望在模板目录中先预览模板包含的指令、技能、知识包和所需插件，再一键导入独立 Bot 或通过下拉选择器完成工作流重授权，且导入后的技能和知识包文件能真实落盘可用。

#### 验收标准

1. WHEN 员工实例通过 `EnterpriseHubTemplateGateway` 调用 Hub `POST /api/v1/templates/:id/versions/:v/instantiation-check` THEN 网关层 SHALL 完整适配 Hub 响应结构（`decision`、`templateType`、`professionalCapabilityLayer`、`requiredPlugins`、`knowledgeRefs`、`knowledgeFiles`、`mandatoryPolicyVersion`），消除双仓字段不匹配。
2. WHEN 员工浏览模板目录 THEN 前端 SHALL 支持展开/打开模板详情预览（查看职责说明、包含的 Skill 列表、知识包文件清单、所需 MCP/插件及版本变更提示），不包含任何模型配置项、单价或预算余额。
3. WHEN 员工导入角色模板创建独立 Bot THEN 员工实例 SHALL 将模板内嵌的 `skills` 隔离落盘至该 Bot 的 `template-skills/` 与 `SavedSkill` 表，并将模板关联的已由 Hub 转换为 `.md`/`.csv`/`.json`/`.yaml` 格式的 `knowledgeFiles` 经 Hub 受控下载校验 `sha256` 后落盘至该 Bot 只读目录 `<botDir>/enterprise-knowledge/`，直接纳入只读知识检索与 Agent `Read` 调用范围。
4. WHEN 员工基于工作流模板配置重授权向导 THEN 前端 SHALL 提供下拉/搜索选择器来选择负责人、归属部门/项目、执行环境、本人 Bot 与协作同事（保留手填回退仅作兜底），严禁静默跳过任何必选重授权项。

[设计 §2.3.2](design.md#s2-3-2) · [设计 §3.2.2](design.md#s3-2-2) · [设计 §3.4.2](design.md#s3-4-2) · [任务 1.3](tasks.md#t1-3) · [任务 2.3](tasks.md#t2-3) · [任务 3.3](tasks.md#t3-3)

<a id="r4"></a>
### 需求 4：员工从企业资产目录独立一键安装与卸载企业技能

**用户故事：** 作为企业员工，我希望在企业资产目录中浏览企业已准入的技能（Skill），按需一键安装到我的工作空间或指定 Bot 并立即在对话/任务中调用，也可以随时一键卸载，且不影响我自己的私有技能。

#### 验收标准

1. WHEN 员工打开企业模板中心的「企业技能」Tab THEN 客户端 SHALL 展示受众可见的企业已准入技能列表（名称、描述、版本、风险等级、已安装范围/状态、是否已停用及原因）以及技能正文预览。
2. WHEN 员工对某企业技能点击「一键安装」（可选安装范围：当前企业工作空间全部 Bot 或指定某个企业 Bot）THEN 员工实例服务端（`POST /api/enterprise/skills/:assetId/install`）SHALL 先向 Hub 发起 `install-check` 原子校验；通过后校验 `contentSha256`、将 `SKILL.md` 及支持文件写入独立受管目录（`enterprise-skills/`），写入 `EnterpriseSkillInstallation` 与受管 `SavedSkill` 记录，并刷新 Bot 的 `agent_skills` 投影，使 Bot 在下次唤醒/对话中即可直接发现并调用该技能。
3. WHEN 员工对已安装的企业技能点击「一键卸载」（`DELETE /api/enterprise/skills/:assetId/install`）THEN 员工实例服务端 SHALL 删除本地受管 `SKILL.md` 与支持文件、移除受管 `SavedSkill` 记录、更新安装状态为 `uninstalled` 并刷新 Bot 投影，立即从 Agent 调用目录消失，且不误删员工自有同名技能。
4. WHEN Bot 或用户尝试通过 `UpdateSkill` 或本地技能管理接口修改/删除受管企业技能 THEN 员工实例 SHALL 拒绝篡改并返回明确提示（受管企业技能仅可通过企业技能目录升级或卸载）。
5. WHEN Hub 不可达或 `install-check` 返回拒绝 THEN 员工实例 SHALL 按 fail-closed 原则拒绝安装并展示 Hub 返回原因，不得降级加载本地旧缓存。

[设计 §2.3.3](design.md#s2-3-3) · [设计 §3.2.1](design.md#s3-2-1) · [设计 §3.3.3](design.md#s3-3-3) · [设计 §3.4.1](design.md#s3-4-1) · [任务 2.1](tasks.md#t2-1) · [任务 3.4](tasks.md#t3-4)

<a id="r5"></a>
### 需求 5：企业技能与知识包停用策略实时管控与调用阻断闭环

**用户故事：** 作为企业员工和合规治理方，我希望当 Hub 管理员停用某个企业技能或知识包时，我的员工实例能实时感知并立即停止该技能/知识包的调用与读取，确保企业安全策略即时生效且保留可追溯记录。

#### 验收标准

1. WHEN 员工实例通过定时策略同步、前端打开刷新或关键执行前检查拉取到 Hub 的 `PolicyDirective`（`TOOL_SUSPENDED` / `KNOWLEDGE_SUSPENDED`）THEN 员工实例 SHALL 精确匹配 `assetIds` 与 `assetKeys`，立即将受影响的 `EnterpriseSkillInstallation` / `EnterpriseKnowledgeMount` 状态更新为 `suspended_by_policy` 并记录停用原因与策略版本。
2. WHEN 某已安装企业技能进入 `suspended_by_policy` 状态 THEN 员工实例 SHALL 立即：(a) 从 `AgentDataStore.renderSkills(botId)` 过滤排除该技能；(b) 将磁盘上对应的 `enterprise-skills/<slug>/` 目录物理删除/隔离；(c) 触发相关 Bot 投影刷新，确保 Agent 既无法在 `agent_skills` 列表中发现它，也无法通过 `Read` 读取旧路径文件。
3. WHEN Bot 唤醒或周期任务预检（`preflight`）前检测到策略同步已过期超过安全窗口或依赖技能已停用 THEN 员工实例 SHALL 按 fail-closed 原则先同步最新策略；同步失败或命中停用时阻断受影响调用并展示停用原因。
4. WHEN 某企业知识包进入 `suspended_by_policy` 状态 THEN 员工实例 SHALL 立即将该知识包挂载标记为不可读并从 `enterprise-knowledge/` 隔离移除，`knowledge-file-provider` 不再返回其检索结果。
5. WHEN Hub 管理员后续恢复该企业技能为 `APPROVED` 且员工实例同步到最新状态 THEN 员工可在「企业技能」目录看到状态恢复并重新一键安装/启用，重新走完 `install-check` 校验。

[设计 §2.3.4](design.md#s2-3-4) · [设计 §3.4](design.md#s3-4) · [设计 §4.2](design.md#s4-2) · [任务 2.2](tasks.md#t2-2) · [任务 2.3](tasks.md#t2-3)

## 非功能需求

### 非功能需求 1：隔离与安全

1. WHEN 处于个人空间（`spaceKind === "personal"`）THEN 所有新增企业路由（`/api/enterprise/templates/*`、`/api/enterprise/skills/*`）SHALL 统一返回 `403`，零 Hub 网络请求，个人既有技能库与知识检索行为零变化。
2. WHEN 下载知识包文件或写入企业技能文件 THEN 员工实例 SHALL 严格校验 `sha256`、阻止路径穿越、禁止覆盖用户自有 `workflows/` 下的技能。

### 非功能需求 2：可靠性与实时性

1. WHEN Hub 下发停用策略指令 THEN 员工实例后台策略同步周期默认 ≤ 30 秒，且在前端进入模板/技能中心、安装操作及关键任务执行前主动触发即时拉取，确保近实时生效。
2. WHEN 本地落盘成功但数据库提交失败（或反之）THEN 员工实例 SHALL 具备幂等补偿与启动对账能力，避免“数据库已停用但磁盘仍残留 `SKILL.md`”。

### 非功能需求 3：可维护性

1. WHEN 重构 `EnterpriseTemplateCenter.tsx` THEN 前端 SHALL 按职责拆分为清晰子组件（目录、提交向导、企业技能中心、我的提交、重授权向导），避免单文件膨胀失控。

## 成功定义

- 需求 1–5 全部完成并通过主仓单元测试、数据库集成测试（`bash scripts/test-db.sh`）与桌面端类型检查/构建；
- 与 `Hub 006.1` 完成端到端联调验收：管理端白名单控制提交入口 → 员工端完整提交 Skill + 上传知识包文件 + 选择已准入 MCP/插件 → Hub 管理员详情审核发布 → 员工端一键安装/调用企业技能 → 管理员停用技能后员工实例实时删除 `SKILL.md` 并阻断调用；
- 个人空间回归测试全部通过，无模型设置或费用暴露。
