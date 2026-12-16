# 任务清单 - Bot活动状态面板（人话版）

状态：实现中。需求见 [requirements.md](requirements.md)，设计见 [design.md](design.md)。

## 状态说明

- `TODO`：还没开始
- `IN_PROGRESS`：正在做
- `BLOCKED`：被外部问题卡住
- `IN_REVIEW`：已经有结果，等复核
- `DONE`：已经完成，并且已经回写状态
- `CANCELLED`：取消，不做了，但要写原因

## 任务

### 任务 1：契约与服务端面板（需求 1、2、5；设计 2.1–2.3）

- 状态：IN_PROGRESS
- 做什么：`packages/contracts/src/activity-panel.ts` 契约、`ActivityPanelService` 投影与打码、四条面板路由、批准端口接线。
- 主要文件：`packages/contracts/`、`apps/server/src/services/activity-panel.ts`、`apps/server/src/routes/activity.ts`、`apps/server/src/services/activity-service.ts`、`apps/server/src/app-service.ts`。
- 怎么验证：`apps/server/test/activity-panel.test.ts` 单测（打码、标题状态、排序分组、投影对账、路由鉴权）+ CI 全量。

### 任务 2：批准决定与所有权校验（需求 3、4；设计 2.4、2.5）

- 状态：IN_PROGRESS
- 做什么：四类事项批准/拒绝/undo 语义；决定与读取前用 `assertBotOwnership` 校验当前账号是否为该 Bot 所有者；总览过滤非本人企业 Bot。
- 主要文件：`apps/server/src/services/activity-panel.ts`、`apps/server/src/routes/activity.ts`。
- 怎么验证：单测覆盖非所有者 403 且记录不动、所有者可批、代次过期拒绝、总览剔除、Bot 面板/任务详情 403；集成测试 `apps/server/test/activity-panel-approval.integration.test.ts` 在真数据库上经真实路由验证所有者批准成功、非所有者被拒（CI 提供一次性 PostgreSQL，本地无库时跳过并明示）。

### 任务 3：桌面端面板（需求 1、3；设计 2.6 第 2 层）

- 状态：TODO
- 做什么：`apps/desktop` 右侧面板三段（活动/待批准/目标）、任务详情弹窗、批准确认层。
- 怎么验证：桌面单测 + CI；界面逐项目检。

### 任务 4：iOS 面板（需求 1、3；设计 2.6 第 3 层）

- 状态：TODO
- 做什么：`apps/ios` 面板视图、任务详情、批准操作。
- 怎么验证：iOS 单独构建 + CoreTests；真机未验明示。

### 任务 5：Android 面板（需求 1、3；设计 2.6 第 4 层）

- 状态：TODO
- 做什么：`apps/android` 面板界面、任务详情、批准操作。
- 怎么验证：Android QA + 单元测试；真机未验明示。
