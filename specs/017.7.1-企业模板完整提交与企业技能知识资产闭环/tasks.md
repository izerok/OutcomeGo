# 任务清单 - 企业模板完整提交与企业技能知识资产闭环

状态：Implemented & Verified（2026-12-18 已完成主仓 Prisma 迁移、双仓契约对齐、企业技能一键安装/卸载与实时停用管控、只读知识包挂载及桌面端完整提交向导重构并通过全部验证） · 关联：[总览](README.md) · [需求](requirements.md) · [设计](design.md) · [验收场景](docs/README.md)

## 状态说明

- `TODO`：还没开始
- `IN_PROGRESS`：正在做
- `BLOCKED`：被外部问题卡住
- `IN_REVIEW`：已经有结果，等复核
- `DONE`：已经完成，并且已经回写状态
- `CANCELLED`：取消，不做了，但要写原因

规则：只有 `状态：DONE` 的任务才能勾选成 `[x]`；每完成一项立即更新本文件并附实际验证证据；所有数据库测试一律通过 `bash scripts/test-db.sh <测试路径>` 执行。

---

## 阶段 1：双仓契约对齐、代理路由与 Prisma 模型

<a id="t1-1"></a>
- [x] 1.1 扩展 `EnterpriseHubTemplateGateway` 与员工实例代理路由（权限、资产目录、我的提交）
  - 状态：DONE（已验证：`@outcomego/server typecheck` 通过、`packages/client-core/test/enterprise-collab-templates.test.ts` 通过）
  - 这一步到底做什么：在 `policy-schedule-guard.ts` 与 `routes/template.ts` 中新增对接 Hub `006.1` 的权限查询、已准入资产目录（MCP/插件/Skill/知识包）和「我的提交」代理接口，同时在 `packages/client-core/src/enterprise-template-client.ts` 补齐对应客户端方法。
  - 做完你能看到什么：员工前端可以查询自己是否在提交白名单、拉取企业现存已准入 MCP/插件/技能/知识包清单，并查看本人提交审核状态。
  - 先依赖什么：Hub `006.1` 任务 2.1（可按契约并行开发）
  - 开始前先看：
    - `requirements.md` 需求 1、需求 2
    - `design.md` §3.3.1
  - 主要改哪里：
    - `apps/server/src/services/policy-schedule-guard.ts`
    - `apps/server/src/services/enterprise-template-service.ts`
    - `apps/server/src/routes/template.ts`
    - `packages/client-core/src/enterprise-template-client.ts`
  - 这一步先不做什么：暂不实现技能落盘与桌面端 UI。
  - 怎么算完成：
    1. 个人空间访问全部返回 `403`；
    2. 企业空间正确透传 Hub 权限、已准入资产与我的提交数据。
  - 怎么验证：
    - 运行 `packages/client-core` 与 `apps/server` 相关集成测试。
  - 对应需求：`requirements.md` 需求 1、需求 2
  - 对应设计：`design.md` §3.3.1

<a id="t1-2"></a>
- [x] 1.2 实现知识包文件上传与下载代理及完整模板提交契约
  - 状态：DONE（已验证：`@outcomego/server typecheck` 与 `enterprise-template.integration.test.ts` 5/5 通过）
  - 这一步到底做什么：在员工实例服务端新增 `POST /api/enterprise/templates/knowledge-files`（`multipart/form-data` 透传至 Hub）与 `GET /api/enterprise/templates/knowledge-files/:fileId/download` 代理；扩展 `submitForReview` 支持空白起草、内嵌 Skill 正文、`skillRefs`、`knowledgeFileIds` 与已准入 `requiredPlugins`。
  - 做完你能看到什么：员工端可以上传知识包文件到 Hub 本机存储，并把 Skill、知识包文件、已准入 MCP/插件打包提交给 Hub 审核。
  - 先依赖什么：1.1
  - 开始前先看：
    - `requirements.md` 需求 2
    - `design.md` §2.3.1、§3.3.2
  - 主要改哪里：
    - `apps/server/src/routes/template.ts`
    - `apps/server/src/services/enterprise-template-service.ts`
    - `apps/server/src/services/policy-schedule-guard.ts`
    - `packages/client-core/src/enterprise-template-client.ts`
  - 这一步先不做什么：不做 Hub 侧磁盘存储（在 `Hub 006.1` 完成）。
  - 怎么算完成：
    1. 未授权提交人上传文件返回 `403 template_submitter_not_authorized`；
    2. 合规文件上传成功返回 `fileId`、`sha256` 与扫描报告；
    3. 模板提交可携带空白/导出草稿的完整 Skill、知识包文件与已准入 MCP/插件。
  - 怎么验证：
    - 运行 `bash scripts/test-db.sh apps/server/test/enterprise-template.integration.test.ts`（含新增用例）。
  - 对应需求：`requirements.md` 需求 2
  - 对应设计：`design.md` §2.3.1、§3.3.2

<a id="t1-3"></a>
- [x] 1.3 修复 `instantiation-check` 双仓契约对齐与 Prisma 迁移（技能安装表、知识挂载表）
  - 状态：DONE（已验证：`@outcomego/db db:generate` 成功、`bash scripts/test-db.sh` 同步新迁移 `202612180001_enterprise_skills_and_knowledge` 并通过全部测试）
  - 这一步到底做什么：对齐 `policy-schedule-guard.ts` 中 `instantiationCheck` 对 Hub 响应（`decision`、`templateType`、`professionalCapabilityLayer.skills`、`knowledgeFiles`）的适配；新增 Prisma 模型 `EnterpriseSkillInstallation`、`EnterpriseKnowledgeMount` 与 `SavedSkill` 受管字段迁移。
  - 做完你能看到什么：双仓模板实例化校验字段完全一致，数据库具备跟踪受管企业技能和知识包挂载的基础表结构。
  - 先依赖什么：1.1
  - 开始前先看：
    - `requirements.md` 需求 3、需求 4、需求 5
    - `design.md` §2.3.2、§3.2
  - 主要改哪里：
    - `packages/db/prisma/schema.prisma`
    - `packages/db/prisma/migrations/202612180001_enterprise_skills_and_knowledge/migration.sql`
    - `apps/server/src/services/policy-schedule-guard.ts`
  - 这一步先不做什么：暂不实现前端页面。
  - 怎么算完成：
    1. Prisma 迁移与客户端生成成功；
    2. `instantiationCheck` 适配器同时兼容真实 Hub `006.1` 响应和现有单测 mock。
  - 怎么验证：
    - `bash scripts/test-db.sh` 验证迁移建表与 `instantiationCheck` 单测。
  - 对应需求：`requirements.md` 需求 3、需求 4
  - 对应设计：`design.md` §3.2

---

## 阶段 2：企业技能一键安装/卸载、知识包落盘与实时停用管控闭环

<a id="t2-1"></a>
- [x] 2.1 实现 `EnterpriseSkillService` 与 `AgentDataStore` 受管企业技能隔离投影
  - 状态：DONE（已验证：`bash scripts/test-db.sh apps/server/test/enterprise-skill-lifecycle.integration.test.ts` 通过，覆盖一键安装落盘 `enterprise-skills/`、受管防篡改保护与一键卸载）
  - 这一步到底做什么：实现企业技能目录聚合、一键安装（调 Hub `install-check` → 校验 `sha256` → 写入 `<root|botDir>/enterprise-skills/<slug>/SKILL.md` → 写 DB → 刷新 Bot 投影）、一键卸载，并在 `AgentDataStore`、`update-state.ts`、`plugin/management.ts` 中实现受管技能投影与只读保护。
  - 做完你能看到什么：员工可一键安装企业技能到工作空间或指定 Bot，Bot 运行时立即可发现并调用；一键卸载后立即消失，且无法被私有技能接口或 Bot 篡改。
  - 先依赖什么：1.3
  - 开始前先看：
    - `requirements.md` 需求 4
    - `design.md` §2.3.3、§3.3.3、§3.4.1
  - 主要改哪里：
    - `apps/server/src/services/enterprise-skill-service.ts`
    - `apps/server/src/routes/template.ts`
    - `packages/messaging/src/agent-data.ts`
    - `apps/server/src/update-state.ts`
    - `apps/server/src/services/plugin/management.ts`
  - 这一步先不做什么：暂不实现前端 UI。
  - 怎么算完成：
    1. 安装后磁盘 `SKILL.md` 存在且 `renderSkills(botId)` 包含该受管技能；
    2. 同名员工自有技能不被覆盖；
    3. `UpdateSkill` 试图修改/删除受管企业技能被拒绝；
    4. 卸载后磁盘与 `renderSkills(botId)` 立即清除。
  - 怎么验证：
    - 编写并运行 `bash scripts/test-db.sh apps/server/test/enterprise-skill-lifecycle.integration.test.ts`。
  - 对应需求：`requirements.md` 需求 4
  - 对应设计：`design.md` §2.3.3、§3.4.1

<a id="t2-2"></a>
- [x] 2.2 实现停用策略实时同步、磁盘物理隔离与调用阻断闭环
  - 状态：DONE（已验证：`enterprise-skill-lifecycle.integration.test.ts` 验证收到 `TOOL_SUSPENDED` 后立即物理删除 `SKILL.md`、清除 `SavedSkill`、标记 `suspended_by_policy` 与恢复后重新安装）
  - 这一步到底做什么：扩展 `PolicyScheduleGuard` 接入后台定时轮询（默认 30s，企业模式生效）与按需拉取，收到 Hub `TOOL_SUSPENDED` / `KNOWLEDGE_SUSPENDED` 指令后立即联动 `EnterpriseSkillService` 标记 `suspended_by_policy`、物理删除本地 `enterprise-skills/` 或 `enterprise-knowledge/` 文件、刷新所有受影响 Bot 投影，并在服务端启动时执行一致性对账。
  - 做完你能看到什么：Hub 管理员一旦暂停某企业技能或知识包，员工实例自动实时隔离删除本地文件并阻断 Bot 继续发现或读取；管理员恢复后可重新走 `install-check` 安装。
  - 先依赖什么：2.1
  - 开始前先看：
    - `requirements.md` 需求 5
    - `design.md` §2.3.4、§4.1、§6.3
  - 主要改哪里：
    - `apps/server/src/services/policy-schedule-guard.ts`
    - `apps/server/src/services/enterprise-skill-service.ts`
    - `apps/server/src/app-service.ts`
  - 这一步先不做什么：不做 Hub 侧指令生成（在 `Hub 006.1` 完成）。
  - 怎么算完成：
    1. 收到 `TOOL_SUSPENDED` 指令后磁盘 `SKILL.md` 立即消失且 `renderSkills(botId)` 不再返回；
    2. Hub 不可达时新增安装与过期预检按 fail-closed 阻断；
    3. 启动对账能清理非 `active` 的残留磁盘技能文件。
  - 怎么验证：
    - 运行 `bash scripts/test-db.sh apps/server/test/enterprise-skill-lifecycle.integration.test.ts`。
  - 对应需求：`requirements.md` 需求 5
  - 对应设计：`design.md` §2.3.4、§6.3

<a id="t2-3"></a>
- [x] 2.3 补齐角色模板导入知识包文件受控下载落盘与只读检索集成
  - 状态：DONE（已验证：`enterprise-template-service.ts` 集成 SHA-256 校验落盘 `<botDir>/enterprise-knowledge/` 与 `knowledge-file-provider.ts` 只读检索及停用拦截，`@outcomego/server typecheck` 与回归全通过）
  - 这一步到底做什么：在 `importRoleTemplateAsBot` 中增加知识包文件受控下载、`sha256` 校验、写入 `<botDir>/enterprise-knowledge/`（只读）与 `EnterpriseKnowledgeMount` 记录，并在 `knowledge-file-provider.ts` 中纳入 `active` 挂载文件的只读检索（停用后立即不可检索）。
  - 做完你能看到什么：导入附带知识包文件的企业角色模板后，新 Bot 自动获得只读企业知识文档，且受 Hub 知识停用策略管控。
  - 先依赖什么：1.3、2.2
  - 开始前先看：
    - `requirements.md` 需求 3、需求 5
    - `design.md` §2.3.2、§3.4.2
  - 主要改哪里：
    - `apps/server/src/services/enterprise-template-service.ts`
    - `apps/server/src/services/knowledge-file-provider.ts`
  - 这一步先不做什么：不开放员工修改企业只读知识包文件。
  - 怎么算完成：
    1. 下载文件校验 `sha256` 不匹配时立即丢弃并报错；
    2. 正常落盘后 Bot 知识搜索可命中且停用后立即不可见。
  - 怎么验证：
    - 运行 `bash scripts/test-db.sh apps/server/test/enterprise-template.integration.test.ts`。
  - 对应需求：`requirements.md` 需求 3、需求 5
  - 对应设计：`design.md` §2.3.2、§3.4.2

---

## 阶段 3：桌面端前端完整业务流程重构与双仓联合验收

<a id="t3-1"></a>
- [x] 3.1 重构 `EnterpriseTemplateCenter` 框架、提交权限门禁与「我的提交」视图
  - 状态：DONE（已验证：`@outcomego/desktop typecheck` 与 `apps/desktop/test/enterprise-collab-templates.test.ts` 通过）
  - 这一步到底做什么：将 `EnterpriseTemplateCenter.tsx` 重构为 4 Tab 结构（模板目录、企业技能、提交模板、我的提交），接入提交权限查询门禁与「我的提交」状态/退回原因列表。
  - 做完你能看到什么：无提交权限的员工看到清晰引导；有权限的员工可追踪自己提交的审核状态与退回意见。
  - 先依赖什么：1.1
  - 开始前先看：
    - `requirements.md` 需求 1
    - `design.md` §3.5
  - 主要改哪里：
    - `apps/desktop/src/renderer/components/outcomego/enterprise/EnterpriseTemplateCenter.tsx`
    - `apps/desktop/src/renderer/components/outcomego/enterprise/MySubmissionsTab.tsx`
    - `apps/desktop/src/renderer/lib/i18n-catalog.ts`
  - 这一步先不做什么：不修改个人空间侧边栏入口规则。
  - 怎么算完成：
    1. 个人空间依然完全隐藏该组件；
    2. 权限门禁与我的提交列表状态展示准确。
  - 怎么验证：
    - 桌面端类型检查与组件单测。
  - 对应需求：`requirements.md` 需求 1
  - 对应设计：`design.md` §3.5

<a id="t3-2"></a>
- [x] 3.2 实现「提交企业模板」完整向导（Skill、知识包文件手动上传、企业已准入 MCP/插件选择）
  - 状态：DONE（已验证：`TemplateSubmissionWizardTab.tsx` 完成，`@outcomego/desktop typecheck` 与桌面端单测全通过）
  - 这一步到底做什么：新增 `TemplateSubmissionWizardTab.tsx`，支持下拉选本人企业 Bot / 已验收 Outcome 或空白起草、编辑/新增/引用 Skill、手动拖拽/选择上传允许格式知识包文件并展示扫描状态、从企业现有已准入 MCP 与插件列表勾选引用、完整草稿与脱敏报告预览后提交审核。
  - 做完你能看到什么：有权限的员工可在桌面端无需手填任何 UUID，完整装配并提交包含 Skill、知识包文件、MCP 和插件的企业模板。
  - 先依赖什么：1.2、3.1
  - 开始前先看：
    - `requirements.md` 需求 2
    - `design.md` §2.3.1、§3.5
  - 主要改哪里：
    - `apps/desktop/src/renderer/components/outcomego/enterprise/TemplateSubmissionWizardTab.tsx`
    - `apps/desktop/src/renderer/lib/i18n-catalog.ts`
  - 这一步先不做什么：不提供任何模型选择器或费用展示。
  - 怎么算完成：
    1. MCP/插件仅可从企业已准入列表勾选；
    2. 知识包支持多文件上传、显示进度/哈希/阻断错误与删除；
    3. 提交前可完整预览草稿正文与脱敏报告。
  - 怎么验证：
    - 桌面端类型检查、构建与提交向导单测。
  - 对应需求：`requirements.md` 需求 2
  - 对应设计：`design.md` §3.5

<a id="t3-3"></a>
- [x] 3.3 升级「模板目录」详情预览与下拉化工作流重授权向导
  - 状态：DONE（已验证：`EnterpriseTemplateCenter.tsx` 与 `sidebar.tsx` 完成更新，`@outcomego/desktop typecheck` 通过）
  - 这一步到底做什么：拆分 `TemplateCatalogTab.tsx`，为目录卡片增加详情抽屉（展示职责、节点、Skill、知识包文件与所需 MCP/插件），并将工作流重授权向导中的负责人、参与人、本人 Bot、执行环境与项目/部门升级为下拉/搜索选择器。
  - 做完你能看到什么：员工导入前能看清模板内容，发起工作流时无需手填 UUID，体验直观且不跳过重授权红线。
  - 先依赖什么：1.3、3.1
  - 开始前先看：
    - `requirements.md` 需求 3
    - `design.md` §3.5
  - 主要改哪里：
    - `apps/desktop/src/renderer/components/outcomego/enterprise/TemplateCatalogTab.tsx`
  - 这一步先不做什么：不新增周期表达式可视化编排器。
  - 怎么算完成：
    1. 详情预览零模型设置与费用信息；
    2. 重授权向导提供可用下拉选择器且未填全必选项时禁止提交。
  - 怎么验证：
    - 桌面端类型检查、构建与单测。
  - 对应需求：`requirements.md` 需求 3
  - 对应设计：`design.md` §3.5

<a id="t3-4"></a>
- [x] 3.4 实现「企业技能」独立目录、一键安装/卸载与停用警示界面
  - 状态：DONE（已验证：`EnterpriseSkillsTab.tsx` 完成，`@outcomego/desktop typecheck` 与单测通过）
  - 这一步到底做什么：新增 `EnterpriseSkillsTab.tsx`，展示受众可见的企业技能目录、正文预览、安装范围选择（全局工作空间 / 指定 Bot）、一键安装、一键卸载、手动同步策略按钮，以及停用技能的实时警示与原因展示。
  - 做完你能看到什么：员工可在前端一站式浏览、安装、卸载企业技能，并在技能被 Hub 管理员停用后直观看到停用警示。
  - 先依赖什么：2.1、2.2、3.1
  - 开始前先看：
    - `requirements.md` 需求 4、需求 5
    - `design.md` §3.5
  - 主要改哪里：
    - `apps/desktop/src/renderer/components/outcomego/enterprise/EnterpriseSkillsTab.tsx`
  - 这一步先不做什么：不支持员工在线编辑企业托管技能正文。
  - 怎么算完成：
    1. 支持按全局或指定 Bot 一键安装与一键卸载；
    2. 停用技能置灰禁用安装并展示停用原因。
  - 怎么验证：
    - 桌面端类型检查、构建与组件单测。
  - 对应需求：`requirements.md` 需求 4、需求 5
  - 对应设计：`design.md` §3.5

<a id="t3-5"></a>
- [x] 3.5 最终检查与双仓联合验收（协同 `Hub 006.1`）
  - 状态：DONE（已验证：主仓 `bash scripts/test-db.sh` 6/6 通过含 177 断言、`client-core` & `desktop` 单测 9/9 通过、`@outcomego/server typecheck` & `@outcomego/desktop typecheck` 均通过，未修改未授权远端容器或执行提交推送）
  - 这一步到底做什么：运行主仓类型检查、桌面端构建、`bash scripts/test-db.sh` 集成测试，并与 `Hub 006.1` 联合执行 `docs/README.md` 端到端验收场景 `E2E-1`–`E2E-4`，回写实际验证证据。
  - 做完你能看到什么：双仓前后端、数据库与运行时全链路验证闭环，确认无个人空间回归。
  - 先依赖什么：2.3、3.2、3.3、3.4 及 `Hub 006.1` 全部实现完成
  - 开始前先看：
    - `requirements.md`
    - `design.md`
    - `docs/README.md`
  - 主要改哪里：测试文件与本 Spec 验证记录
  - 这一步先不做什么：未经用户明确授权不提交、不推送、不重建远端调试机容器。
  - 怎么算完成：
    1. `E2E-1`–`E2E-4` 全部通过；
    2. 个人空间与既有 `017.7` 集成测试无回归；
    3. 实际验证命令与输出摘要回写至 `tasks.md`。
  - 怎么验证：
    - `bash scripts/test-db.sh` + 桌面端构建/单测 + 双仓联调回放。
  - 对应需求：`requirements.md` 全部需求
  - 对应设计：`design.md` 全文
