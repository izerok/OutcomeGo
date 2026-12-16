# 任务文档 - 对话发送后终止

需求见 [requirements.md](requirements.md)，设计见 [design.md](design.md)。

## 任务

- [x] T1 服务端：整轮停止 API、409 死角围栏、停当前投递结算与接力（R3/R4/R5，design D3/D4）。单测 `apps/server/test/group-round-stop.test.ts`、`stop-after-send.test.ts`、`round-stop-route.test.ts`；DB 集成 `group-round-stop.integration.test.ts` 需 `bash scripts/test-db.sh` 环境。
- [x] T2 桌面/Web：输入框第三态、群聊停止选项菜单、痕迹与提示、中英 i18n（R1/R2/R3/R6）。单测 `apps/desktop/test/stop-after-send.test.tsx`（含真渲染菜单点选两选项分发）。
- [x] T3 iOS：Core `plan(...)` 分发、confirmationDialog 两选项、xcstrings 中英（R1/R2/R3/R6）。单测 `apps/ios/Tests/CoreTests/StopGenerationTests.swift`。
- [x] T4 Android：`GroupStopChoice` 分发、DropdownMenu 两选项、strings 中英、会话 epoch 隔离（R1/R2/R3/R6）。单测 `StopGenerationTest.kt`、`LiveFeatureGatewayTest.kt`。
- [x] T5 规格文档与 PR 正文核对（本目录）。

## 验证记录

- 桌面单测本地真跑通过（停止相关全量，含菜单点选）；i18n 目录检查通过。
- 服务端/Android/iOS 以 fork CI、Android QA、iOS 构建为准（PR 正文附 run 链接）；本地无 Prisma 生成物与 Android SDK，服务端与 Android 单测未在本地跑。
- 视觉核验：桌面/Web 真渲染截图逐项（停止键、群聊选项弹窗、停止中、已停痕迹、小屏）；移动端无真机/模拟器渲染条件，标未核验。
- 未验：真机、真栈停止延迟、痕迹跨设备一致性、群聊 DB 集成测试（需 Docker/Postgres）。
