# 设计

## 数据模型（packages/db/prisma/schema.prisma）

- `Channel` 新增：`groupMode GroupMode @default(relay)`（枚举 relay/coordinated）、`coordinatorBotId String?`、`wakePolicy String @default("chief_first")`（chief_first/all_turns）、`coordinationMemory String @default("")`。
- 新表 `GroupGoal`：channelId 唯一、title、criteria、status（drafting/active/paused/complete/stopped）、stages Json（[{title,status,evidence,reworkReason}]）、revision、时间戳。
- `GroupTask` 新增：`evidence String?`、`summaryWokenAt DateTime?`（栅栏汇总单次唤醒标记，父任务用）。
- migration 留档一份；schema.prisma 为事实源（db push 落地）。

## 契约（packages/contracts）

- `GroupMode`、`GroupWakePolicy` 字面量类型；`ChannelView` 加 `groupMode/coordinatorBotId/wakePolicy`。
- `CreateGroupInput` 加可选 `groupMode/coordinatorBotId/wakePolicy`，botIds 上限 24（服务端按模式校验：relay≤6、coordinated≤24）。
- `SetChannelMembersInput` botIds 上限 24（服务端按群模式校验；移除管理员须同时改派或拒绝）。
- `UpdateGroupCoordinationInput`：groupMode?/coordinatorBotId?（可 null）/wakePolicy?/goalTitle?/goalCriteria?/goalStatus?/clientId。
- `GroupGoalView` 与工具入参放 `src/group-coordination.ts`：DelegateGroupWork、ReportGroupWork、SetGroupGoal、ReviewGroupStage、UpdateGroupMemory 的 INPUTS+描述+TOOLS（仿 group-tasks.ts）。
- `GroupTaskBoard` 加 `goal: GroupGoalView | null`。
- 新枚举登记 scripts/check/contract-enum-parity.ts。

## 路由与唤醒（packages/messaging）

- `group-routing.ts`：`COORDINATED_GROUP_MAX_MEMBERS=24`；纯函数 `resolveCoordinatedResponderIds(members, coordinatorBotId, wakePolicy, text)`：@all→全员，@成员→被点名，无 @→chief_first 仅管理员 / all_turns 全员。
- `createGroupRound`：coordinated 且触发为用户消息时用上函数；显式 responderIds 不变。
- `advanceRound` 轮末：coordinated 不自动开新轮（visible 不唤醒）；relay 行为不变。上限常量保留兜底。
- 派活：`GroupCoordinationService.delegate` 建父任务+子任务（assignee=成员），为每成员建独立 round（responderIds=[成员]，trigger 为系统派活消息，metadata 带 taskId/batchId）并 advance，实现并行。
- 回报：`report` 校验回报者为 assignee（或管理员代报），写 status/evidence/note；栅栏检查：父任务全部子任务终态且 summaryWokenAt 为空→原子标记并建系统汇总消息+管理员 round（单次）。成员 run 结束未回报时，delivery 完成钩子把其子任务置 blocked（note=未回报）再查栅栏，避免栅栏永久卡死——如实可见而非冒充完成。
- Goal：`setGoal/reviewStage`，pass 无 evidence 拒绝、rework 无原因拒绝；阶段全 pass→goal complete。
- prompt：platformPrompt ambient 注入统筹段（模式、管理员是谁、Goal 与阶段、共享记忆、visible/委派/回报规则）；flag `groupCoordinationEnabled` + `isGroupCoordinator` 控制工具可见性（管理员工具仅管理员可见，ReportGroupWork 成员可见）。

## 服务端（apps/server）

- group-administration：createGroup/setGroupMembers 按模式校验上限与 coordinator∈members；新 `updateGroupCoordination`（幂等、锁、goal upsert）。
- 路由 `PATCH /api/channels/:id/coordination`；view-mappers 与 snapshot/views 两处映射新字段。
- internal-tool-service：分发五个新工具，权限门（coordinated 群内、管理员工具仅 coordinator、子 agent 禁用）；工作类 claim 门对派活/回报/Goal 工具豁免（它们本身就是任务账）。
- bot 建群工具（administration-service）保持 relay 上限 6，不扩（占位说明）。

## 客户端与 UI

- client-core：`updateGroupCoordination(channelId, input)`；createGroup 入参透传新字段。
- 桌面/Web：NewBotScreen 建群加模式分段+管理员选择+唤醒策略（统筹时成员上限 24）；Inspector GroupSettings 加模式/管理员/策略/Goal 编辑；Members 上限随模式+管理员徽标；侧栏/头部统筹徽标；任务板顶部 Goal 阶段展示。i18n-catalog 补中文。
- iOS/Android 本轮不改（占位：可看统筹群消息，建统筹群走桌面/Web）。

## 作用域与占位

- 成员上限放开、Chief、Goal、三态、栅栏、共享记忆仅统筹群；relay 全不变。
- 全局 Chief 权限（建改 bot 等）不在本轮，群内分层先行。
- per-bot 模型已有（Bot.inferenceModel），群分档天然可用。
