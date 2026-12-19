# 验收场景与双仓联调清单 - Spec 017.7.2

关联：[总览](../README.md) · [需求](../requirements.md) · [设计](../design.md) · [任务](../tasks.md) · Hub 对应规格：`Hub 006.2`

## AC1 · 默认全拒绝：未在 Hub 配置前完全不可见、不可安装（需求 1、需求 2、需求 3、需求 5）

- **前提**：企业模式员工实例已绑定研发部员工 A，Hub 尚未配置任何应用插件权限。
- **步骤与预期**：
  1. 实例启动后向 Hub 上报内置 41 个插件元数据（`catalog-sync` 成功）；
  2. 员工 A 打开桌面端应用插件中心（调用 `GET /api/plugins`）→ `catalog` 为空，界面提示“当前部门暂无已开放的应用插件，请联系企业管理员在 Hub 应用插件中心配置部门权限”，且“添加自定义 MCP / 导入插件包”入口隐藏；
  3. 员工 A 直接调用 `POST /api/plugins/install` 安装 `github` → 服务端实时调用 Hub `install-check`，返回 `403 enterprise_plugin_not_authorized`；
  4. Bot 尝试调用 `SearchPlugins` / `InstallPlugin` 安装 `github` → 返回空搜索结果并阻断安装。

## AC2 · 部门差异化可见与父部门继承（需求 2、需求 3）

- **前提**：Hub 中 `技术中心` → `研发部` → `后端组` 授权了 `github`（授在 `技术中心`），`财务部` 授权了 `ramp`，全企业授权了 `dingtalk-bot`；员工 A 属 `后端组`，员工 B 属 `财务部`。
- **步骤与预期**：
  1. 员工 A 刷新应用插件中心 → `catalog` 仅展示 `dingtalk-bot` 与 `github`，成功安装并连接 `github`；无法看到 `ramp`，强行安装 `ramp` 返回 `403`；
  2. 员工 B 刷新应用插件中心 → `catalog` 仅展示 `dingtalk-bot` 与 `ramp`，无法看到 `github`。

## AC3 · 权限收回后的实时阻断与历史凭据保留/解绑（需求 4、需求 5）

- **前提**：承接 AC2，员工 A 已安装并连接 `github`（含本地保存的 OAuth/Token 凭据）和技能型插件 `1password`（含本地 `OP_SERVICE_ACCOUNT_TOKEN`）。
- **步骤与预期**：
  1. 管理员在 Hub 将 `github` 与 `1password` 从 `技术中心` 移出或关闭启用开关 → Hub 签发 `APP_PLUGIN_POLICY_CHANGED`；
  2. 员工 A 实例消费策略指令后：
     - `github` 运行中的 MCP 进程被立即停止；
     - `1password` 与 `github` 的技能从 Bot 运行时技能缓存（`syncPluginSkillCache`）剔除，Bot 运行时不再注入对应插件环境变量；
     - 员工 A 再次打开应用插件中心：`catalog` 不再显示 `github` 和 `1password`；在「已安装」列表中两者显示“企业权限已收回”警告横幅；
     - 点击连接/配置/测试/更新或 Bot 发起 `PluginInvocations.invoke` → 全部被拒（`enterprise_plugin_revoked` / `enterprise_plugin_not_authorized`）；
     - 核查数据库：本地连接历史凭据未被自动删除；
     - 员工 A 点击「移除账号」或「卸载插件」→ 正常放行并完成清理。

## AC4 · 权限重新恢复后无损复原（需求 6）

- **前提**：承接 AC3（在员工未卸载 `github` 前）。
- **步骤与预期**：
  1. 管理员在 Hub 重新开启 `github` → 员工 A 刷新或等待策略 TTL 过期后，`github` 重新出现在 `catalog`，「已安装」列表移除 `revoked` 标记，技能缓存恢复同步，员工可直接重新连接并继续使用原有配置。

## AC5 · Hub 不可达时严格 Fail-Closed（需求 1、需求 5）

- **步骤与预期**：
  1. 断开员工实例与 Hub 的网络连接且本地缓存已过期；
  2. 员工打开应用插件中心 → `catalog` 返回空列表，`enterprisePluginGovernance.policyStatus = "unavailable"`，桌面端显示无法连接企业 Hub 提示；
  3. 员工尝试安装、连接、配置或 Bot 发起工具调用 → 返回 `503 enterprise_plugin_policy_unavailable`；
  4. 恢复 Hub 连通后，一切按最新授权自动恢复正常。

## AC6 · 个人独立空间零回归（需求 1、需求 5）

- **步骤与预期**：
  1. 在 `spaceMode === "personal"` 模式下启动独立 OutcomeGo Server；
  2. 打开应用插件中心 → 展示全部 41+ 内置插件，可正常安装、添加自定义 MCP 与自定义插件源，无任何 Hub 请求与企业托管提示。
