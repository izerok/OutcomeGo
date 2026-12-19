# 设计文档 - 企业模板完整提交与企业技能知识资产闭环

状态：Draft · 关联：[总览](README.md) · [需求](requirements.md) · [任务清单](tasks.md) · [验收场景](docs/README.md)

<a id="s1"></a>
## 1. 概述

### 1.1 目标

- 对齐 `Hub 006.1` 全部新增与演进契约，彻底消除主仓与 Hub 在模板实例化校验、技能正文流转与知识包文件分发上的断层；
- 在主仓服务端与 `AgentDataStore` 中建立完整的**受管企业技能（Managed Enterprise Skill）**与**受管企业只读知识挂载（Enterprise Knowledge Mount）**生命周期，实现一键安装、运行时调用、一键卸载以及 Hub 停用指令驱动的实时物理隔离与阻断；
- 将桌面端 `EnterpriseTemplateCenter` 从“手填 UUID 表单”重构为面向真实企业员工的完整业务流程界面。

### 1.2 覆盖需求

- `requirements.md` 需求 1（提交权限门禁与我的提交）
- `requirements.md` 需求 2（完整提交向导：Skill + 知识包手动上传 + 已准入 MCP/插件）
- `requirements.md` 需求 3（双仓契约对齐、模板详情预览、导入落地与下拉化重授权向导）
- `requirements.md` 需求 4（企业技能独立一键安装与卸载）
- `requirements.md` 需求 5（企业技能与知识包停用策略实时管控与调用阻断）

### 1.3 技术约束

- 服务端：`apps/server`（Bun + TypeScript + Prisma）
- 共享客户端与运行时：`packages/client-core`、`packages/contracts`、`packages/db`、`packages/messaging`（`AgentDataStore`）
- 桌面端：`apps/desktop/src/renderer/components/outcomego/enterprise/`（React + TypeScript + Tailwind）
- 严禁依赖 Hub 私有内部包或直连 Hub 数据库；所有跨仓通信均通过 Hub `006.1` 公开 HTTP 契约完成

<a id="s2"></a>
## 2. 架构

<a id="s2-1"></a>
### 2.1 系统结构

```mermaid
flowchart TB
    subgraph DesktopUI["桌面端 UI (apps/desktop)"]
        U1[模板目录 + 详情 + 下拉重授权向导]
        U2[企业模板完整提交向导]
        U3[企业技能目录 一键安装/卸载]
        U4[我的提交 状态与退回追踪]
    end

    subgraph ClientCore["packages/client-core"]
        C1[EnterpriseTemplateClient 扩展]
    end

    subgraph EmployeeServer["员工实例服务端 (apps/server)"]
        R1[routes/template.ts & enterprise-skills]
        S1[EnterpriseTemplateService 对齐与导入落地]
        S2[EnterpriseSkillService 安装/卸载/对账]
        S3[PolicyScheduleGuard 定时+即时指令同步]
        G1[EnterpriseHubTemplateGateway 契约适配]
    end

    subgraph Runtime["运行时存储与投影"]
        DB[(Employee PostgreSQL / Prisma)]
        AD[AgentDataStore: enterprise-skills/ & enterprise-knowledge/]
        KP[ProjectFileKnowledgeStore 只读知识检索]
    end

    DesktopUI --> ClientCore --> R1
    R1 --> S1 & S2 & S3
    S1 & S2 & S3 --> G1 --> Hub[(OutcomeGo Hub 006.1)]
    S1 & S2 & S3 --> DB
    S2 & S3 --> AD
    AD --> KP
```

### 2.2 模块职责

| 模块 | 职责 | 输入 | 输出 |
| --- | --- | --- | --- |
| `EnterpriseHubTemplateGateway`（`policy-schedule-guard.ts`） | 封装与 Hub `006.1` 全部 HTTP 交互并完成字段适配（含 `instantiation-check`、`permissions`、`assets`、`knowledge-files`、`submissions/mine`、`install-check`） | 员工身份/Bearer/内部 Token + 请求参数 | 强类型主仓 DTO |
| `EnterpriseTemplateService` | 模板权限代理、资产目录代理、知识包文件流式透传上传/下载、完整提交校验、导入 Bot 时落地 `template-skills` 与 `enterprise-knowledge` | 提交草稿、导入请求、下载请求 | 创建的独立 Bot / Outcome、知识挂载记录 |
| `EnterpriseSkillService`（新增） | 企业技能一键安装（校验 → 写 `enterprise-skills/` → 写 DB → 刷新 Bot 投影）、一键卸载、停用策略实时隔离清理、启动对账 | `assetId`、`scopeType`、`botId?`、`PolicyDirective` | `EnterpriseSkillInstallationView` |
| `PolicyScheduleGuard`（扩展） | 后台周期（默认 30s）与按需拉取 Hub `PolicyDirective`，联动暂停受影响模板实体并调用 `EnterpriseSkillService` 实时隔离停用技能/知识包 | `enterpriseId`、`afterPolicyVersion` | 受影响清单与即时生效拦截 |
| `AgentDataStore`（`packages/messaging`） | 将 `active` 受管企业技能投影进 `renderSkills(botId)`；排除 `suspended_by_policy` 技能；拒绝 `UpdateSkill` / 私有技能管理接口篡改受管技能 | `botId`、安装状态 | Bot 可调用的 `agent_skills` 目录与隔离磁盘文件 |
| `EnterpriseTemplateCenter`（拆分重构） | 提供 4 个业务 Tab：模板目录、企业技能、提交模板、我的提交，全面用选择器替换手填 ID | `EnterpriseTemplateClient` + 现有 Bot/Outcome/目录 API | 完整用户操作流 |

<a id="s2-3"></a>
### 2.3 关键流程

<a id="s2-3-1"></a>
#### 2.3.1 企业模板完整提交流程
1. 员工打开模板中心 → 前端调用 `GET /api/enterprise/templates/permissions`；无提交权时仅展示只读提示；
2. 获授权提交人进入「提交模板」向导：
   - 可选从本人企业 Bot / 已验收 Outcome 下拉导入初稿，或空白起草；
   - **MCP / 插件**：前端调用 `GET /api/enterprise/templates/assets?kind=mcp,plugin` 拉取企业现存已准入清单，用户直接勾选；
   - **Skill**：可从本实例技能列表选入并编辑正文、手写新 Skill，或从 `GET /api/enterprise/templates/assets?kind=skill` 勾选企业目录技能；
   - **知识包**：可勾选企业已有准入知识包，并通过文件上传组件将本地允许文档经 `POST /api/enterprise/templates/knowledge-files` 上传至 Hub 本机存储，实时展示扫描结果与 `fileId`；
3. 进入预览确认页：审阅完整草稿与脱敏报告 → 逐项勾选警告与确认声明 → 提交至 Hub 审核；
4. 自动跳转或切换到「我的提交」查看审核状态与管理员退回意见。

<a id="s2-3-2"></a>
#### 2.3.2 角色模板导入与知识包文件落盘流程
1. 员工在「模板目录」打开详情抽屉查看内容后点击导入角色模板；
2. 员工实例调用 Hub `instantiation-check`（适配 `decision === "ALLOW"` 并提取 `professionalCapabilityLayer`、`requiredPlugins`、`knowledgeRefs`、`knowledgeFiles`）；
3. 创建独立单一所有者 Bot，清空模型字段，写入 `templateRecipe` 并将内嵌 `skills` 隔离落盘至 `<botDir>/template-skills/<slug>/SKILL.md`；
4. 若存在 `knowledgeFiles`（或引用的知识包关联文件），员工实例通过 Hub 受控下载接口拉取文件、校验 `sha256`、原子写入 `<botDir>/enterprise-knowledge/<assetOrTplKey>/<safeName>` 并写入 `EnterpriseKnowledgeMount`（状态 `active`），纳入 `ProjectFileKnowledgeStore` 只读检索范围。

<a id="s2-3-3"></a>
#### 2.3.3 企业技能独立一键安装与卸载流程
1. 员工在「企业技能」Tab 浏览 `GET /api/enterprise/skills/catalog`（聚合 Hub 已准入技能列表 + 本地 `EnterpriseSkillInstallation` 安装态与停用态）；
2. 点击「一键安装」并选择作用范围（当前企业工作空间 / 指定企业 Bot）→ 调用 `POST /api/enterprise/skills/:assetId/install`；
3. `EnterpriseSkillService` 调用 Hub `POST /api/v1/templates/assets/:assetId/install-check`；校验 `ALLOW` 与 `contentSha256` 后：
   - 生成隔离目录路径：工作空间级 `<root>/enterprise-skills/<slug>/SKILL.md` 或 Bot 级 `<botDir>/enterprise-skills/<slug>/SKILL.md`；
   - 原子写入 `SKILL.md` 及合法支持文件；
   - 事务写入 `EnterpriseSkillInstallation`（`policyStatus = 'active'`）与受管 `SavedSkill`（`enterpriseAssetId`、`managedByEnterprise = true`）；
   - 调用 `agentData.projectBot` 刷新受影响 Bot 的运行时技能目录；
4. Bot 下次运行时，`renderSkills(botId)` 自动包含该技能路径，Agent 可直接按标准 Skill 机制读取和执行；
5. 点击「一键卸载」→ `DELETE /api/enterprise/skills/:assetId/install`：删除磁盘目录、删除受管 `SavedSkill`、标记安装记录 `uninstalled`、刷新 Bot 投影。

<a id="s2-3-4"></a>
#### 2.3.4 停用策略实时管控与调用阻断流程
1. 后台定时轮询器（默认每 30 秒，仅在 `spaceKind === 'enterprise'` 启动）以及关键入口（打开企业模板/技能中心、执行安装、Bot/周期任务执行前检查）调用 `policyGuard.pullAndApplyDirectives()`；
2. 收到 Hub `PolicyDirective`（`policyType === 'TOOL_SUSPENDED'` 或 `'KNOWLEDGE_SUSPENDED'`）：
   - 对匹配 `assetIds` / `assetKeys` 的所有 `EnterpriseSkillInstallation`：
     1. 数据库事务将 `policyStatus` 更新为 `suspended_by_policy`，写入 `suspendedReason` 与 `lastPolicyVersion`；
     2. 更新关联受管 `SavedSkill` 为不可用（或直接从 `SavedSkill` 移除并在 `EnterpriseSkillInstallation` 保留停用记录）；
     3. 立即物理删除磁盘上 `<root|botDir>/enterprise-skills/<slug>/` 目录；
     4. 对所有受影响企业 Bot 调用 `agentData.projectBot`，使其 `agent_skills` 列表瞬间移除该技能；
   - 对匹配的 `EnterpriseKnowledgeMount`：同样置为 `suspended_by_policy` 并立即物理删除 `<botDir>/enterprise-knowledge/...` 文件，阻断后续检索；
3. 启动对账（`reconcileEnterpriseAssets`）：服务端启动时扫描本地 `enterprise-skills/` 目录，清除任何数据库非 `active` 的残留文件，保证重启后同样 fail-closed。

<a id="s3"></a>
## 3. 组件和接口

### 3.1 核心组件

覆盖需求：1、2、3、4、5

- `packages/db/prisma/schema.prisma` + 新迁移 `202612180001_enterprise_skills_and_knowledge`
- `packages/messaging/src/agent-data.ts`：支持 `enterprise-skills/` 目录投影、受管技能只读保护、停用过滤与目录清理
- `apps/server/src/services/policy-schedule-guard.ts`：扩展 `EnterpriseHubTemplateGateway` 契约适配与后台策略轮询联动
- `apps/server/src/services/enterprise-skill-service.ts`（新增）：企业技能安装、卸载、停用隔离与启动对账
- `apps/server/src/services/enterprise-template-service.ts`：补齐权限代理、知识包上传/下载代理、我的提交、完整提交与导入知识包落盘
- `apps/server/src/routes/template.ts`：挂载新增代理路由与 `/api/enterprise/skills/*` 路由
- `packages/client-core/src/enterprise-template-client.ts`：扩展前端 SDK 方法与类型
- `apps/desktop/src/renderer/components/outcomego/enterprise/`：重构 `EnterpriseTemplateCenter.tsx` 及拆分业务子组件

<a id="s3-2"></a>
### 3.2 数据结构（Prisma 增量模型）

<a id="s3-2-1"></a>
#### 3.2.1 `EnterpriseSkillInstallation`（新增表）

| 字段 | 类型 | 必填 | 说明 | 约束 |
| --- | --- | --- | --- | --- |
| `id` | `String @id @default(uuid())` | 是 | 安装记录 ID | 主键 |
| `enterpriseId` | `String` | 是 | 企业 ID | 索引 |
| `ownerUserId` | `String` | 是 | 当前员工 ID | 索引 |
| `assetId` | `String` | 是 | Hub 资产 ID | 组合唯一 |
| `assetKey` | `String` | 是 | Hub 资产 Key | 索引（供停用指令按 key 匹配） |
| `assetName` | `String` | 是 | 技能名称 | 非空 |
| `assetVersion` | `String` | 是 | 已安装版本号 | 非空 |
| `scopeType` | `String` | 是 | `workspace` \| `bot` | 组合唯一 |
| `botId` | `String?` | 否 | `scopeType='bot'` 时的目标 Bot ID | 可空 |
| `savedSkillSlug` | `String` | 是 | 对应受管 `SavedSkill.slug` | 唯一 |
| `contentSha256` | `String` | 是 | 已安装正文 SHA-256 | 非空 |
| `policyStatus` | `String` | 是 | `active` \| `suspended_by_policy` \| `uninstalled` | 索引 |
| `suspendedReason` | `String?` | 否 | 停用原因 | 可空 |
| `lastPolicyVersion` | `String` | 是 | 最近核验策略版本 | 默认 `"1"` |
| `installedAt` | `DateTime` | 是 | 安装时间 | 默认 `now()` |
| `updatedAt` | `DateTime` | 是 | 更新时间 | `@updatedAt` |

同时在现有 `SavedSkill` 模型增加可选字段：
- `enterpriseAssetId String?`（标识来源于 Hub 企业技能目录）
- `managedByEnterprise Boolean @default(false)`（为 `true` 时禁止 `UpdateSkill` 和私有技能管理 API 覆盖/删除）

<a id="s3-2-2"></a>
#### 3.2.2 `EnterpriseKnowledgeMount`（新增表）

| 字段 | 类型 | 必填 | 说明 | 约束 |
| --- | --- | --- | --- | --- |
| `id` | `String @id @default(uuid())` | 是 | 挂载记录 ID | 主键 |
| `enterpriseId` | `String` | 是 | 企业 ID | 索引 |
| `botId` | `String` | 是 | 所属企业 Bot ID | 索引 |
| `assetId` | `String?` | 否 | Hub 知识包资产 ID | 索引 |
| `assetKey` | `String?` | 否 | Hub 知识包 Key | 索引 |
| `fileId` | `String` | 是 | Hub `knowledge_pack_files.file_id` | 非空 |
| `originalFilename` | `String` | 是 | 原始文件名 | 非空 |
| `localRelPath` | `String` | 是 | Bot 目录下相对路径 | 非空 |
| `sha256` | `String` | 是 | 下载校验哈希 | 非空 |
| `policyStatus` | `String` | 是 | `active` \| `suspended_by_policy` | 默认 `"active"` |
| `suspendedReason` | `String?` | 否 | 停用原因 | 可空 |
| `createdAt` | `DateTime` | 是 | 挂载时间 | 默认 `now()` |

<a id="s3-3"></a>
### 3.3 员工实例服务端接口契约

所有路由严格要求 `spaceKind === "enterprise"`（个人空间返回 `403`）并通过企业客户端能力校验。

<a id="s3-3-1"></a>
#### 3.3.1 权限、资产目录与我的提交代理接口
- `GET /api/enterprise/templates/permissions` → 代理 Hub `GET /api/v1/templates/permissions`
- `GET /api/enterprise/templates/assets?kind=mcp|plugin|skill|knowledge` → 代理 Hub `GET /api/v1/templates/assets`
- `GET /api/enterprise/templates/submissions/mine` → 代理 Hub `GET /api/v1/templates/submissions/mine`

<a id="s3-3-2"></a>
#### 3.3.2 知识包文件上传与下载代理接口
- `POST /api/enterprise/templates/knowledge-files`（`multipart/form-data`）：透传至 Hub `POST /api/v1/templates/knowledge-files` 并返回 `file` 元数据与扫描状态；
- `GET /api/enterprise/templates/knowledge-files/:fileId/download`：透传至 Hub 受控下载接口。

<a id="s3-3-3"></a>
#### 3.3.3 企业技能独立安装/卸载与同步接口
- `GET /api/enterprise/skills/catalog`：合并 Hub 受众可见企业技能（`GET /api/v1/templates/assets?kind=skill`）与本地 `EnterpriseSkillInstallation` 状态（含停用提示）；
- `POST /api/enterprise/skills/:assetId/install`：输入 `{ scopeType: "workspace" | "bot", botId?: string }` → 调 Hub `install-check` → 校验 SHA-256 → 落盘 `enterprise-skills/` → 写 DB → 刷新投影；
- `DELETE /api/enterprise/skills/:assetId/install?scopeType=workspace|bot&botId=...`：卸载并移除磁盘文件、DB 受管记录与 Bot 投影；
- `POST /api/enterprise/skills/sync-policy`：手动触发即时拉取 Hub `PolicyDirective` 并执行本地停用隔离对账。

<a id="s3-4"></a>
### 3.4 运行时集成与调用阻断设计

<a id="s3-4-1"></a>
#### 3.4.1 `AgentDataStore` 企业技能目录与隔离保护
1. `renderSkills(botId)` 路径解析支持 3 种来源：
   - 受管企业技能（`skill.managedByEnterprise === true`）：
     - `botId != null` → `<botDir>/enterprise-skills/<slug>/SKILL.md`
     - `botId == null` → `<root>/enterprise-skills/<slug>/SKILL.md`
   - 模板导入 Bot 技能（`skill.botId != null && !managedByEnterprise`）→ `<botDir>/template-skills/<slug>/SKILL.md`
   - 员工自有共享技能（`skill.botId == null && !managedByEnterprise`）→ `<root>/workflows/<slug>/SKILL.md`
2. 在 `update-state.ts`（`UpdateSkill`）与 `plugin/management.ts`（`saveSkill`/`deleteSkill`）中检查 `managedByEnterprise === true`，拒绝 Bot 或本地私有技能界面直接修改/删除受管企业技能；
3. 当 `EnterpriseSkillService.suspendByPolicy` 触发时，从 `SavedSkill` 移除（或过滤）并物理删除 `enterprise-skills/<slug>/`，调用 `projectBot` 重写 Bot 配置与技能索引文件，确保正在运行的下次工具调用无法找到也无法读取该文件。

<a id="s3-4-2"></a>
#### 3.4.2 只读知识包挂载与 `ProjectFileKnowledgeStore`
- 下载落盘的文本类企业知识包文件存储于 `<botDir>/enterprise-knowledge/<mountId>/<safeFilename>`（只读权限 `0o444`），在 `ProjectFileKnowledgeStore` 检索与读取时过滤仅 `EnterpriseKnowledgeMount.policyStatus === "active"` 的记录；收到 `KNOWLEDGE_SUSPENDED` 时立即删除磁盘副本并置为 `suspended_by_policy`。

<a id="s3-5"></a>
### 3.5 桌面端 UI 改造（`apps/desktop`）

将 `EnterpriseTemplateCenter.tsx` 重构为 4 个清晰业务 Tab（拆分独立子组件）：
1. **模板目录（`TemplateCatalogTab`）**：
   - 搜索 + 角色/工作流筛选 + 卡片列表；
   - 点击卡片可打开「模板详情预览抽屉」（展示职责/步骤、包含 Skill、知识包文件、所需 MCP/插件，零模型/价格信息）；
   - 角色模板一键导入独立 Bot；工作流模板重授权向导改为下拉选择负责人、参与人、本人 Bot、执行环境、归属部门/项目。
2. **企业技能（`EnterpriseSkillsTab`）**：
   - 顶部停用策略告警横幅 + 一键同步策略按钮；
   - 技能卡片展示名称、版本、风险等级、描述、安装态（未安装 / 已安装全局 / 已安装至指定 Bot / 已被策略停用含原因）；
   - 支持预览 `SKILL.md` 正文、选择范围后「一键安装」、以及「一键卸载」。
3. **提交模板（`TemplateSubmissionWizardTab`）**：
   - 权限门禁：无权提交时展示明确引导；
   - Step 1 起草来源：空白起草 或 下拉选择本人企业 Bot / 已验收 Outcome；
   - Step 2 资产装配：
     - Skill 装配（选本实例技能 / 手写正文 / 选企业目录技能）；
     - 知识包装配（选企业知识包 + **拖拽/手动上传允许使用的文件**，展示上传与脱敏扫描状态、支持移除）；
     - MCP 与插件装配（从企业已准入列表多选勾选，显示风险等级与独立授权提示）；
   - Step 3 完整预览与脱敏提交：审阅草稿全文 + 脱敏报告 + 警告逐项确认 + 提交审核。
4. **我的提交（`MySubmissionsTab`）**：
   - 展示本人提交历史、审核状态徽章、审核意见/退回原因，支持点击「基于此修改重提」带入表单提交新版本。

<a id="s4"></a>
## 4. 数据与状态模型

### 4.1 状态流转

| 对象 | 状态 | 进入条件 | 退出条件 |
| --- | --- | --- | --- |
| `EnterpriseSkillInstallation` | `active` | Hub `install-check` 通过且落盘成功 | 员工卸载 → `uninstalled`；收到 Hub `TOOL_SUSPENDED` → `suspended_by_policy` |
| `EnterpriseSkillInstallation` | `suspended_by_policy` | 收到 Hub 停用指令且物理清理磁盘完成 | 员工卸载 → `uninstalled`；Hub 恢复 `APPROVED` 后员工重新安装 → `active` |
| `EnterpriseSkillInstallation` | `uninstalled` | 员工主动卸载 | 员工再次安装 → `active` |

<a id="s5"></a>
## 5. 错误处理

- **Hub 不可达（`503 hub_unreachable`）**：提交权限查询、资产拉取、上传文件、安装技能均按 fail-closed 阻断并提示重试，不降级个人空间；
- **提交人无权限（`403 template_submitter_not_authorized`）**：前端禁用提交并展示清晰中文说明；
- **SHA-256 校验失败**：下载知识包文件或安装企业技能时若实际内容摘要与 Hub 声明不一致，立即丢弃临时文件并返回 `502 asset_integrity_mismatch`；
- **部分失败补偿**：安装技能若写库失败则清理刚写入的 `enterprise-skills/<slug>/`；停用隔离若磁盘清理异常则记录错误并在下次轮询/启动对账时强制重试。

<a id="s6"></a>
## 6. 正确性属性

### 6.1 属性 1：双仓契约零丢失不变量
*对于任何* 在 Hub `006.1` 审核发布并附带 Skill 与知识包文件的角色模板，主仓导入时经 `instantiation-check` 适配后均能完整还原并落盘对应的 `template-skills` 与 `enterprise-knowledge` 文件。**验证需求：** 需求 3。

### 6.2 属性 2：受管企业技能隔离与只读不变量
*对于任何* 从企业目录安装的技能，其磁盘路径均隔离于 `enterprise-skills/` 且 `managedByEnterprise = true`，不会覆盖员工 `workflows/` 下自有同名技能，且不能被 `UpdateSkill` 或私有技能接口篡改。**验证需求：** 需求 4。

### 6.3 属性 3：停用策略实时阻断不变量
*对于任何* 已被 Hub 暂停（`TOOL_SUSPENDED`）的企业技能，一旦员工实例完成指令同步，其本地 `SKILL.md` 文件必然已被移除且不出现在任何 Bot 的 `renderSkills(botId)` 结果中。**验证需求：** 需求 5。

<a id="s7"></a>
## 7. 测试策略

- **单元测试**：`EnterpriseHubTemplateGateway` 契约适配、`EnterpriseSkillService` 安装/卸载/停用隔离、`AgentDataStore` 受管技能投影与只读保护；
- **数据库集成测试**（一律使用 `bash scripts/test-db.sh <测试路径>`）：覆盖安装表与受管 `SavedSkill` 事务、知识包挂载落盘、收到 `TOOL_SUSPENDED` / `KNOWLEDGE_SUSPENDED` 后立即清理磁盘与阻断读取、个人空间 `403` 隔离；
- **桌面端单测与构建**：`client-core` 单测 + `apps/desktop` 类型检查与 `EnterpriseTemplateCenter` 交互单测（权限门禁、资产多选、文件上传、技能安装/卸载与停用展示）；
- **双仓联合端到端验收**：连接真实本地 Hub `006.1` 测试实例跑通 `docs/README.md` 全部场景。

### 7.1 验证映射

| 需求 | 设计章节 | 验证方式 |
| --- | --- | --- |
| 需求 1 | §2.3.1、§3.3.1、§3.5 | 权限代理集成测试 + 桌面端门禁与我的提交单测 |
| 需求 2 | §2.3.1、§3.3.2、§3.5 | 提交向导单测 + 文件上传透传与提交集成测试 |
| 需求 3 | §2.3.2、§3.2.2、§3.4.2 | `instantiation-check` 适配与 Bot 导入落盘集成测试 |
| 需求 4 | §2.3.3、§3.2.1、§3.3.3、§3.4.1 | 企业技能一键安装/卸载/只读保护集成测试 |
| 需求 5 | §2.3.4、§3.4、§4.1 | `PolicyDirective` 实时停用清理与调用阻断集成测试 |

<a id="s8"></a>
## 8. 风险与待确认项

### 8.1 风险
- **远端 `computer` 容器同步**：若涉及 `packages/contracts` 或运行在远端 `computer` 内的技能加载路径改动，仅在本地代码修改后并不会自动更新远端调试机，需按主仓 `AGENTS.md` 规范在用户确认后同步并重建远端镜像；
- **当前运行中员工实例的旧镜像**：用户此前截图出现 `Route not found: GET /api/enterprise/templates/catalog`，表明当前运行实例镜像早于 `017.7` 路由挂载，代码完成后需确认是否构建并更新调试实例镜像。

### 8.2 待确认项
- 后台策略同步轮询间隔默认设为 `30s`（支持环境变量 `OUTCOMEGO_ENTERPRISE_POLICY_POLL_MS` 覆盖），是否需要同时在 Hub 建立 SSE/WebSocket 推送通道，可在后续版本按规模演进。
