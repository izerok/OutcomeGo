# 设计文档 - 对话发送后终止

需求见 [requirements.md](requirements.md)，任务与验证见 [tasks.md](tasks.md)。

## D1 总览

三端共用同一语义、各自原生实现：纯函数层做目标选择与分发（可单测），UI 层只负责菜单与状态。

| 端 | 纯函数层 | 选项 UI |
| --- | --- | --- |
| 桌面/Web | `apps/desktop/src/renderer/lib/stop-after-send.ts` | PromptInput 停止键上的 DropdownMenu |
| iOS | `apps/ios/Sources/Core/StopGeneration.swift`（`plan(...)`） | confirmationDialog |
| Android | `apps/android/.../features/StopGeneration.kt` | DropdownMenu |

## D2 单聊与停当前（R2/R3）

两者都走已有 `POST /api/v0/runs/:id/cancel`（`SubagentService.stopRun`）：取消该 run 及其子代理，排队 run 不动。目标选择：频道内最新一条 running 且非 routine 的 run；queued 永不成为目标。群聊停当前选中的就是当前机器人那一条 run，服务端不围栏整轮，队列投递原样保留。

接力路径：活 turn 被取消后 worker 结算其投递（`completeDelivery("failed")`）并 `advanceRound` 推进下一位；未派发就被围栏的 run 没有 worker 结算，由 D4 的服务端补结算推进。

## D3 停全部（R3/R4）

新增 `POST /api/v0/channels/:id/round/stop`（`SubagentService.stopChannelRound`，client-core `stopChannelRound`）：

- 停该频道全部含 running round 的 root 链，并发回复全停；纯 queued 的后续消息保留；routine 自己的 root 链永不成为停止目标（与 supersession 同口径，按根消息的 routineExecution 排除），只跑 routine 时不亮停止键、停全部也不误停它。群聊 routine 成员 run 的 origin 是 `group`，服务端在 RunView 上以 `routine: true` 标记该链，三端据此排除；
- deliveries skipped、run cancelled（`cancelled_by_user`）、turnCancel 按每个成员 run 的目标 computer 路由派发（`RunService.cancelTurnForRun`，非默认 computer/中继成员同样可达，绝不直打默认 computer）、成员子代理连带停（含已回复完成员的遗留子代理）；
- `expectedRunIds` 与当前运行链无交集时返回 `stale: true`，不误停新轮；
- turnCancel 传输失败（含成员 computer 不可达）返回 503 `round_stop_incomplete`，围栏已落盘，重复停止补发 turnCancel 并补停子代理；
- round 状态记 completed，无 DB 迁移；幂等。

## D4 取消死角与停当前结算（R5）

`RunService.cancel`：turnCancel 返回 `run_not_dispatched`（409）或 `Run is not actively executing`（400）时判定为未派发，先落 DB cancelled 围栏并结算 inbox，再补发一次 turnCancel 覆盖派发竞态；派发前复查 run 状态、worker 心跳补发兜底。

`SubagentService.stopRun` 在取消落地后检查：run 已 cancelled 且 inbox 已 completed（即围栏结算、无 worker 善后）且带 `deliveryId` 时，调用 `messaging.completeDelivery(deliveryId, "failed", cancelled_by_user, runId)` 结算投递并推进轮次。活 turn 的 inbox 仍 processing，不在此结算，避免下一位与正在收尾的 turn 重叠。重复停止（首次在围栏与结算之间崩溃）同样命中此路径，`completeDelivery` 本身幂等。

## D5 状态与痕迹（R1/R6）

- 停止中状态按频道隔离，目标 run 离开活跃快照即解锁；30 秒未解锁自动恢复并提示可重试，请求本身 15 秒超时。停全部的解锁目标只含点击时 running 的非 routine 成员：queued 后续消息被服务端保留，不得把停止键卡在「停止中…」或触发虚假超时告警。stale/未落地的停止立即解锁。
- 痕迹只认服务端确认：整轮停看 `stoppedRunIds` 非空且非 stale，单 run 取消看 `status == "cancelled"`。
- cancel 与整轮停响应带 `backgroundWorkPending`（向后兼容新增字段），为真时提示后台任务可能仍在运行。
- Android 会话 epoch：登录/登出/切换空间时递增，旧会话的停止结果与 run 快照不得落到新会话；30 秒超时告警只在原频道仍打开时显示，不串频道。iOS 登出/切空间同样清理停止状态与痕迹，在途结果不落新会话。

## D6 并发与边界

- 并发 root 链下「当前机器人」取最新 running 成员；停全部停全部链。
- 菜单打开期间轮次变化：停当前目标在点选时按最新快照解析，无生成成员则无事发生；停全部靠 `expectedRunIds` 防迟到误停。
- 停止不回滚副作用、不清排队消息、部分输出保留。
