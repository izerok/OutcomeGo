# 设计文档 - Bot活动状态面板

状态：实现中。需求见 [requirements.md](requirements.md)，任务与验证见 [tasks.md](tasks.md)。

## 1. 概述

### 1.1 目标

- 把 Run / RunItem / Routine / 待批准记录 / Outcome 投影成三层面板（需求 1）。
- 一切下发文本服务端统一打码（需求 2）。
- 面板内批准/拒绝落真实记录、幂等、拒绝唤醒（需求 3）。
- 批准与读取都过 Bot 所有权守卫（需求 4）。
- 路由挂既有活动路由组、同一鉴权（需求 5）。

### 1.2 覆盖需求

`requirements.md` 需求 1–5。

### 1.3 技术约束

- 后端：`apps/server`（Bun + Prisma），不新增表。
- 契约：`packages/contracts/src/activity-panel.ts`，经 `package.json` 子路径导出。
- 认证授权：既有 owner 会话鉴权 + `apps/server/src/services/bot-ownership-guard.ts`。

## 2. 架构

### 2.1 系统结构

- 契约层：`@outcomego/contracts/activity-panel` 定义 `PanelOverviewResponse`、`PanelBotResponse`、`PanelTaskDetailResponse`、`PanelApprovalDecisionResponse` 等类型，三端共用。
- 服务层：`apps/server/src/services/activity-panel.ts` 的 `ActivityPanelService` 做投影、打码与批准决定；由 `ActivityService.panel` 持有，批准端口（卡片应答/丢弃、目标批准、草稿变更、拒绝唤醒）在 `app-service.ts` 接到既有机制。
- 路由层：`apps/server/src/routes/activity.ts` 新增四条面板路由，与既有活动路由同一鉴权段。

### 2.2 路由

| 路由 | 说明 |
| --- | --- |
| `GET /api/activity/panel` | 总览（全局计数 + 各 Bot 标题状态） |
| `GET /api/activity/panel/bots/:botId` | 单个 Bot 面板 |
| `GET /api/activity/panel/tasks/:taskId` | 单个任务详情（打码操作记录） |
| `POST /api/activity/panel/approvals/:id/(approve\|reject\|undo)` | 批准决定 |

### 2.3 打码契约（需求 2）

- `maskSecrets` 是唯一出口：已登记密钥（进程密钥、插件连接凭据与敏感配置叶子）按原文、URL 编码、base64 形态精确抹除；再叠加模式层（Authorization/Bearer、敏感键值、URL 查询参数与 webhook 路径、连接串密码、已知令牌形态、PEM 块等）。
- 掩码固定为 `********`，与原文长度无关；标题与详情再经 `maskLine` / `maskBlock` 限长。
- 操作记录左侧标题是模板文案（不回显内部工具名），命令与输出打码后下发。
- 已知缺口：从未登记过的密钥（Bot 临时编造的令牌、保险库条目密码）只有模式层覆盖，规格与代码注释均明示。

### 2.4 批准决定（需求 3）

- 四类事项各走既有机制：凭据读取与网络策略应答/丢弃原卡片；目标合同走 `OutcomeService.approve`（确定性 `clientRequestId` 保证重复批准幂等）；外发草稿走草稿变更（发送/丢弃）。
- 终态语义：重复同一决定返回终态且 `idempotent: true`；反向决定 409 `approval_already_decided`；过期 409 并落过期态；需在卡片上选择/核对的事项 409 明示去卡片处理；undo 无机制可复用，501 `approval_undo_unsupported`。
- 拒绝唤醒：卡片丢弃与草稿丢弃本身不唤醒 Bot，面板拒绝额外入队唤醒，以批准 id 为幂等键，重复拒绝不重复唤醒。

### 2.5 所有权校验方案（需求 4）

- 路由层用既有 `ownershipActorFromRouteContext(context)` 从请求上下文取 actor（已认证用户 id、所有权代次、企业 id），与 Bot 路由同一来源。
- 服务层 `ActivityPanelService.assertOwned(botId, actor, operation)` 调用既有 `assertBotOwnership(prisma, botId, actor, { operation })`：
  - 批准决定：先按 id 解析四类记录，确定其背后的 Bot（凭据/网络的 `botId`、目标的 `botId`、草稿的 `senderBotId`），校验通过才决定；非所有者得守卫的 403（`bot_ownership_forbidden` / `ownership_epoch_stale` / `bot_frozen` / `bot_transferred`），记录不动，拒绝审计由守卫落账。
  - Bot 面板：Bot 存在且活跃后校验，非所有者 403；不存在仍 404。
  - 任务详情：先取任务行拿到 `botId` 再校验，校验通过才读操作记录。
  - 总览：按与守卫相同的企业规则（唯一所有者、同企业、活跃生命周期、当前代次）过滤 Bot 列表，非本人所有的企业 Bot 整行剔除，计数随之不泄漏；单 Bot 读取与决定仍走守卫本体（含审计）。
- 个人 Bot 经守卫直通，行为与既有活动路由一致；actor 缺失时企业 Bot 失败关闭（403）。
- 目标合同额外保留既有 `ownerId` 校验：他人目标与未知 id 同为 404。

### 2.6 拆分顺序

1. 契约 + 服务端（本层）：`packages/contracts`、`apps/server` 面板路由/服务/打码/单测、本规格。
2. 桌面端：`apps/desktop` 面板界面。
3. iOS：`apps/ios` 面板界面，单独构建验证。
4. Android：`apps/android` 面板界面，Android QA 验证。

后层包含前层提交，评审时只看本层 diff。
