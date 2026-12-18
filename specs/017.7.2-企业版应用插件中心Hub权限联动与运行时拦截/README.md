# Spec 017.7.2 · 企业版应用插件中心 Hub 权限联动与运行时拦截

状态：Draft（规划完成，待评审确认后实施） · 2026-12-18

## 1. 定位与目标

本规格是 [Spec 017.7 · 角色模板与 Outcome 工作流复用](../017.7-角色模板与Outcome工作流复用/README.md) 的演进子规格，对接 Hub 侧 `Hub 006.2`（企业应用插件中心部门权限管控），严格遵守 [OutcomeGo 与 Hub 双仓协作规范](../../docs/development/20261215-OutcomeGo与Hub双仓协作规范.md)。

本规格聚焦改造 OutcomeGo 主仓（员工实例服务端、Bot 工具与技能运行时投影、共享契约以及桌面端/移动端应用插件中心展示），实现企业版应用插件中心受 Hub 严格管控的端到端闭环：

1. **目录元数据自动同步**：企业模式启动后，员工实例自动向 Hub 上报当前内置 `packages/plugins` 插件元数据（仅元数据，永不自动开启任何插件权限）。
2. **默认全拒绝的目录过滤**：在企业模式下，`GET /api/plugins`、`GET /api/plugin-management`、`GET /api/plugins/composer` 以及 Bot 内部插件搜索/查看工具全部严格按 Hub 返回的有效白名单（`allowedPluginKeys`）过滤；未在 Hub 为当前员工所属部门（含父部门继承）配置的插件，员工完全不可见。
3. **安装、连接、配置与运行时调用全链路拦截**：安装前实时调用 Hub `install-check`；连接、OAuth 认证、配置、测试、环境变量修改、更新/回滚、Bot MCP 工具调用（`PluginInvocations.invoke`）、外部渠道投递（`deliverConnectedChannel`）与插件技能缓存投影（`syncPluginSkillCache`）全部受 Hub 动态策略约束，彻底取代旧版静态黑名单环境变量。
4. **权限收回后的温和阻断与安全解绑体验**：管理员在 Hub 停用插件或移出部门授权后，员工实例通过策略指令实时感知，立即从应用中心隐藏该插件、停止受影响 MCP 运行时进程并从 Bot 技能缓存剔除，阻断一切新操作与工具调用；同时**保留本地已保存的历史凭据与安装记录状态**，在 UI 清晰提示“权限已被企业管理员收回”，并允许员工随时执行断开连接、移除账号或卸载插件。

## 2. 前置与关联关系

| 维度 | 说明 |
| --- | --- |
| 所属父规格 | [Spec 017.7](../017.7-角色模板与Outcome工作流复用/README.md) · 总纲 [Spec 017](../017-企业空间接入与协作/README.md) |
| 对应 Hub 规格 | `Hub 006.2`（企业应用插件目录、部门树继承授权、`GET /api/v1/app-plugins/policy`、`POST /api/v1/app-plugins/:pluginKey/install-check` 与 `APP_PLUGIN_POLICY_CHANGED` 指令） |
| 个人空间兼容性 | 个人独立服务器（`spaceMode === "personal"`）**零改动、零回归**：继续展示全部内置插件、支持自定义 MCP 与插件源，不受任何企业策略影响 |
| 产品红线 | 默认全拒绝（Fail-Closed，Hub 不可达时不放行）；不暴露模型配置、单价与预算；不共享机器人也不托管/删除员工本地历史凭据；保留用户自主解绑与卸载能力 |

## 3. 文档导航

- [requirements.md](requirements.md)：6 组功能需求、EARS 验收标准、非功能需求与成功定义
- [design.md](design.md)：主仓服务架构、`EnterprisePluginPolicyService` 缓存与 Fail-Closed 策略、目录/写接口/Bot 工具与技能缓存全链路改造、桌面端与移动端兼容方案及验证映射
- [tasks.md](tasks.md)：分阶段实现与验收任务清单（全部 `TODO`）
- [docs/README.md](docs/README.md)：端到端验收场景与双仓联调核对清单
