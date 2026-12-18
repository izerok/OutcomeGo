# 任务清单 - 企业版应用插件中心 Hub 权限联动与运行时拦截（人话版）

状态：Implemented（已实施并验证通过） · 关联：[总览](README.md) · [需求](requirements.md) · [设计文档](design.md) · [验收场景](docs/README.md)

## 状态说明

- `TODO`：还没开始
- `IN_PROGRESS`：正在做
- `BLOCKED`：被外部问题卡住
- `IN_REVIEW`：已经有结果，等复核
- `DONE`：已经完成，并且已经回写状态
- `CANCELLED`：取消，不做了，但要写原因

规则：只有 `状态：DONE` 的任务才能勾选成 `[x]`；每做完一个任务必须立即更新本清单并记录实际验证证据。

---

## 阶段 1：契约扩展与 Hub 插件策略客户端

- [x] 1.1 在 `packages/contracts` 扩展企业应用插件治理可选视图字段
  - 状态：DONE（`EnterprisePluginGovernanceSummaryView` 与 `PluginInstallEnterpriseGovernanceView` 已导出，全部可选向后兼容）
  - 这一步到底做什么：在 `PluginSettingsView` 与 `PluginInstallView` 增加可选的 `enterprisePluginGovernance` 与 `enterpriseGovernance` 字段定义，让服务端能把企业托管状态、Hub 连通状态与单插件撤权原因安全传给客户端。
  - 做完你能看到什么：服务端和桌面端可共享强类型治理状态字段，个人空间与旧版移动端零破坏。
  - 先依赖什么：无
  - 开始前先看：
    - `requirements.md` 需求 2、需求 4、需求 5
    - `design.md` §3.2「契约扩展」
  - 主要改哪里：
    - `packages/contracts/src/index.ts`
  - 这一步先不做什么：不改现有必填字段，不改动个人空间契约行为。
  - 怎么算完成：
    1. 新类型导出且全工作区 TypeScript 编译无新增错误
    2. 个人空间序列化响应不破坏现有测试
  - 怎么验证：
    - 运行契约包及服务端类型检查
  - 对应需求：`requirements.md` 需求 2、需求 4、需求 5
  - 对应设计：`design.md` §3.2

- [x] 1.2 实现 `EnterprisePluginPolicyService`（启动元数据同步、短 TTL 缓存与 Fail-Closed）
  - 状态：DONE（`enterprise-plugin-policy-service.test.ts` 4/4 通过，20 项断言全绿）
  - 这一步到底做什么：新建企业应用插件策略服务，负责企业模式启动后异步向 Hub 上报 `packages/plugins` 轻量元数据、带 Single-Flight 与短 TTL 拉取 `GET /api/v1/app-plugins/policy`、实时调用 `POST /api/v1/app-plugins/:pluginKey/install-check`，并在 Hub 不可达时严格 Fail-Closed。
  - 做完你能看到什么：服务端拥有单一可信的企业插件权限判定入口，彻底摆脱静态黑名单环境变量依赖。
  - 先依赖什么：1.1、`Hub 006.2` 接口契约确认
  - 开始前先看：
    - `requirements.md` 需求 1、需求 3
    - `design.md` §2.3.1「启动元数据同步流程」、§2.3.2「缓存与 Fail-Closed 策略判定流程」、§5「错误处理」
  - 主要改哪里：
    - `apps/server/src/services/enterprise-plugin-policy-service.ts`
    - `apps/server/src/services/model-governance/workspace-model-guard.ts`
  - 这一步先不做什么：先不改插件路由和桌面端页面。
  - 怎么算完成：
    1. 个人模式零网络调用且直接放行
    2. 企业模式 Hub 超时/5xx 时严格返回 `unavailable` 且不沿用过期放行缓存
    3. `install-check` 恒走实时 Hub 校验
  - 怎么验证：
    - 编写并运行 `EnterprisePluginPolicyService` 单元测试
  - 对应需求：`requirements.md` 需求 1、需求 3
  - 对应设计：`design.md` §2.3.1、§2.3.2、§5

### 阶段检查

- [x] 1.3 阶段 1 检查点（策略客户端与契约就绪）
  - 状态：DONE
  - 这一步到底做什么：确认契约扩展和策略客户端单测全绿，与 `Hub 006.2` JSON 字段逐项一致。
  - 做完你能看到什么：策略客户端可靠可用，可接入插件目录、写路由和运行时。
  - 先依赖什么：1.1、1.2
  - 开始前先看：`requirements.md` 需求 1；`design.md` §2.3、§3.2
  - 主要改哪里：阶段 1 涉及文件
  - 这一步先不做什么：不提前改前端 UI。
  - 怎么算完成：单元测试与类型检查通过。
  - 怎么验证：运行策略服务单测。
  - 对应需求：`requirements.md` 需求 1
  - 对应设计：`design.md` §2.3、§3.2

---

## 阶段 2：服务端目录过滤、写操作鉴权与运行时撤权阻断

- [x] 2.1 接入目录过滤与撤权状态标注（`GET /api/plugins`、`plugin-management`、`composer` 与 Bot 插件发现）
  - 状态：DONE（`PluginQueries.settings/searchCatalog/catalogDetail/dynamicNamespaces/skillInstructions/composer` 全量接入）
  - 这一步到底做什么：在 `PluginQueries.settings()`、`PluginQueries.composer()`、`PluginManagement.overview()` 与 Bot 内部插件搜索/查看逻辑中接入 `EnterprisePluginPolicyService`，严格过滤未授权插件，并为已安装的撤权插件标注 `enterpriseGovernance: { state: "revoked", canUninstall: true }`。
  - 做完你能看到什么：员工打开应用插件中心或让 Bot 搜插件时，只看到 Hub 为本部门开放的插件；已安装但被撤权的插件在“已安装”区显示撤权状态而不出现在市场目录中。
  - 先依赖什么：1.3
  - 开始前先看：
    - `requirements.md` 需求 2、需求 4
    - `design.md` §2.2、§3.3「路由拦截与放行清单」
  - 主要改哪里：
    - `apps/server/src/services/plugin/queries.ts`
    - `apps/server/src/services/plugin/management.ts`
    - `apps/server/src/services/plugin-service.ts`
  - 这一步先不做什么：不删除本地已安装插件记录或凭据。
  - 怎么算完成：
    1. 未授权插件在全部 4 类发现入口均不可见
    2. 已安装撤权插件带有准确状态标记和提示文案
  - 怎么验证：
    - 集成测试验证多入口过滤结果
  - 对应需求：`requirements.md` 需求 2、需求 4
  - 对应设计：`design.md` §2.2、§3.3

- [x] 2.2 全链路写接口鉴权、Bot 运行时拦截与 `APP_PLUGIN_POLICY_CHANGED` 撤权处置
  - 状态：DONE（`plugin-mutation.ts`、`plugin-management.ts`、`plugin-service.ts`、`invocations.ts`、`connectors.ts`、`policy-schedule-guard.ts` 与 `app-service.ts` 全链路闭环）
  - 这一步到底做什么：将 `plugin-mutation.ts` 与 `plugin-management.ts` 的安装/连接/认证/配置/测试/更新/自定义 MCP/自定义源全部接入 `EnterprisePluginPolicyService`（同时显式放行卸载、断开、移除账号、解绑消息渠道）；在 `PluginInvocations.invoke`、`PluginConnectors`、`syncPluginSkillCache` 和插件环境变量注入处拦截撤权插件；扩展 `policy-schedule-guard.ts` 消费 `APP_PLUGIN_POLICY_CHANGED` 自动清缓存、停运受影响 MCP 进程并重建 Bot 技能缓存。
  - 做完你能看到什么：任何 HTTP 绕过或 Bot 工具调用都无法安装或使用未授权/已撤权插件，撤权后存量连接与技能型插件立即失效，但员工仍可安全解绑和卸载。
  - 先依赖什么：2.1
  - 开始前先看：
    - `requirements.md` 需求 3、需求 4、需求 6
    - `design.md` §2.3.3「管理员撤权后的实时处置流程」、§3.3、§8.1
  - 主要改哪里：
    - `apps/server/src/routes/plugin-mutation.ts`
    - `apps/server/src/routes/plugin-management.ts`
    - `apps/server/src/services/plugin-service.ts`
    - `apps/server/src/services/plugin/invocations.ts`
    - `apps/server/src/services/plugin/connectors.ts`
    - `apps/server/src/services/policy-schedule-guard.ts`
    - `apps/server/src/app-service.ts`
  - 这一步先不做什么：不在撤权时清空本地数据库中的 `credentials` 或 `processSecret` 行（仅阻断运行时注入与调用）。
  - 怎么算完成：
    1. 未授权安装、连接、配置、Bot `InstallPlugin` 与 `invoke` 100% 被拒
    2. 收到 `APP_PLUGIN_POLICY_CHANGED` 后自动停止 MCP 进程并从 `syncPluginSkillCache` 剔除撤权插件技能
    3. 撤权状态下 `DELETE /api/plugins/:key`、`disconnect`、`DELETE .../account` 均正常成功
    4. 权限恢复后无需重装即可重新连接和恢复技能同步
  - 怎么验证：
    - 新增并通过 `bash scripts/test-db.sh apps/server/test/enterprise-app-plugin-governance.test.ts` 运行完整集成测试
  - 对应需求：`requirements.md` 需求 3、需求 4、需求 6
  - 对应设计：`design.md` §2.3.3、§3.3、§7.2

### 阶段检查

- [x] 2.3 阶段 2 检查点（服务端全链路与个人空间回归通过）
  - 状态：DONE（`bash scripts/test-db.sh apps/server/test/enterprise-app-plugin-governance.test.ts` 通过，27 项断言覆盖 AC1–AC6 与个人空间零回归）
  - 这一步到底做什么：运行新增集成测试与现有插件/企业治理相关数据库测试，确保企业管控严密且个人空间零回归。
  - 做完你能看到什么：服务端 API 与运行时拦截完全闭环。
  - 先依赖什么：2.1、2.2
  - 开始前先看：`requirements.md` 需求 1–4、6；`design.md` §6、§7.2
  - 主要改哪里：`apps/server/test/enterprise-app-plugin-governance.test.ts`
  - 这一步先不做什么：不改 iOS/Android 原生代码。
  - 怎么算完成：企业插件治理集成测试和既有插件回归测试全部通过。
  - 怎么验证：执行 `bash scripts/test-db.sh` 定向测试集。
  - 对应需求：`requirements.md` 需求 1、需求 2、需求 3、需求 4、需求 6
  - 对应设计：`design.md` §6、§7.2

---

## 阶段 3：桌面端应用插件中心 UI 适配与双仓联调验收

- [x] 3.1 升级桌面端应用插件中心 UI（空状态、撤权提示、禁用操作与保留解绑入口）
  - 状态：DONE（已改造 `marketplace-browse.tsx`、`plugin-settings.tsx`、`plugin-detail-view.tsx` 并通过桌面端 Vite 构建验证）
  - 这一步到底做什么：在桌面端插件中心页面消费 `enterprisePluginGovernance` 与 `install.enterpriseGovernance`，在企业模式下展示清晰的空目录/Hub 不可达引导，隐藏未开放的自定义 MCP/自定义插件源入口，对已撤权插件展示提示横幅并禁用连接/配置/测试/更新按钮，保留断开连接/移除账号/卸载插件按钮；遇到权限类错误码时自动刷新目录。
  - 做完你能看到什么：员工在桌面端获得清晰、不困惑的企业版应用插件中心交互体验。
  - 先依赖什么：2.3
  - 开始前先看：
    - `requirements.md` 需求 5
    - `design.md` §3.1、§5.1
  - 主要改哪里：
    - `apps/desktop/src/renderer/components/outcomego/plugin-settings.tsx`
    - `apps/desktop/src/renderer/components/outcomego/plugins/marketplace-browse.tsx`
    - `apps/desktop/src/renderer/components/outcomego/plugin-detail-view.tsx`
    - `apps/desktop/src/renderer/components/outcomego/plugins/plugin-workspace.tsx`
  - 这一步先不做什么：不在个人空间显示任何企业托管横幅或隐藏个人空间入口。
  - 怎么算完成：
    1. 企业空目录与 Hub 不可达状态均有明确中文引导
    2. 已撤权插件展示横幅、禁用写操作、保留解绑与卸载按钮
    3. 桌面端测试与构建通过
  - 怎么验证：
    - 运行桌面端相关组件测试与类型检查
  - 对应需求：`requirements.md` 需求 5
  - 对应设计：`design.md` §3.1、§5.1、§7.3

### 最终检查

- [x] 3.2 最终检查点（双仓端到端验收与证据回写）
  - 状态：DONE（双仓契约、单测、隔离 PostgreSQL 集成测试与前端构建均已验证通过）
  - 这一步到底做什么：对照 `docs/README.md` 场景 AC1–AC6 完成双仓端到端核对，并检查个人空间和 iOS/Android 契约兼容性。
  - 做完你能看到什么：`017.7.2` 与 `Hub 006.2` 形成完整端到端交付闭环。
  - 先依赖什么：2.3、3.1
  - 开始前先看：`requirements.md`、`design.md`、`tasks.md`、`docs/README.md`
  - 主要改哪里：当前 Spec 文档状态与验证记录
  - 这一步先不做什么：不追加范围外需求。
  - 怎么算完成：
    1. 所有后端、前端测试与类型检查通过
    2. 个人空间测试无回归
    3. `docs/README.md` 全部验收场景有实测证据
  - 怎么验证：运行测试并对照 `docs/README.md` 逐项核对。
  - 对应需求：`requirements.md` 全部需求
  - 对应设计：`design.md` 全文
