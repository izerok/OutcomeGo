# 任务清单 - 全双工实时语音与实时语音控屏（人话版）

状态：Draft
父规格：`specs/021-本机屏幕控制/tasks.md`

## 这份文档是干什么的

这份任务清单按“先打通统一全双工实时大脑，再叠加实时控屏”的顺序拆解，彻底绕开主链路里的 `pi-agent`：
- **阶段 0**：先用真实 Gemini Live API 跑一次协议冒烟，实锤模型 ID、上下文预热、非阻塞工具与压缩/续传行为；
- **阶段 1（普通实时语音全面升级）**：上线 Gemini Live 全双工直连 + 按字符上限（`3500 + 4500`）注入人设和近期对话 + `NON_BLOCKING` 后台异步委派 `pi-agent` + 挂断/10 分钟静默消化写回记忆（零二次回复）；
- **阶段 2（实时语音控屏，对标 GPT Skydive / freefall Live）**：给 `screen-input.swift` 加上 `axList` 精简控件表，打通桌面端通话栏控屏开关、≤ 1 fps 变化帧流直喂 Gemini Live、`host_screen` 直调 `MachineRelay`、以及免模型语音急停；
- **阶段 3（可选多供应商扩展）**：抽象并接入 OpenAI Realtime / 企业 Hub 实时透传。

## 状态说明

- `TODO`：还没开始
- `IN_PROGRESS`：正在做
- `BLOCKED`：被外部问题卡住
- `IN_REVIEW`：已经有结果，等复核
- `DONE`：已经完成，并且已经回写状态
- `CANCELLED`：取消，不做了，但要写原因

规则：
- 只有 `状态：DONE` 的任务才能勾选成 `[x]`
- `BLOCKED` 必须写清楚卡在哪里
- `CANCELLED` 必须写清楚为什么不做
- 每做完一个任务，必须立刻更新这里

---

## 阶段 0：Gemini Live 全双工协议冒烟与基线实测

- [ ] 0.1 Gemini Live 全双工协议真机冒烟验证
  - 状态：TODO
  - 这一步到底做什么：写一个独立探测脚本（不改业务代码），用真实 Gemini API Key 验证目标 Live 模型的 6 个关键能力：`setup(systemInstruction + AUDIO)`、`clientContent(turns, turnComplete: false)` 不抢答、`inputAudioTranscription`/`outputAudioTranscription` 中文转写、`NON_BLOCKING` 工具调用 + `scheduling: "WHEN_IDLE"`、图片帧（JPEG）与音频混传、`contextWindowCompression` + `sessionResumption`。
  - 做完你能看到什么：一份带真实毫秒数（首包音频延迟、工具触发延迟）和锁定模型 ID 的协议核实报告，避免阶段 1/2 踩模型版本差异坑。
  - 先依赖什么：有效的个人空间 Gemini API Key
  - 开始前先看：
    - `requirements.md` 需求 1、2、3
    - `design.md` §3.3.2、§8.1、§8.2
    - `apps/server/src/services/voice-providers/gemini.ts`
  - 主要改哪里：`docs/20261217-GeminiLive协议冒烟实测.md`（新建实测记录）与 `design.md` §8.2 回写结论
  - 这一步先不做什么：不改服务端与桌面端业务代码。
  - 怎么算完成：
    1. 6 项协议能力逐项有真实报文与延迟数据
    2. 明确“控屏开关中途开启时是否需重连或预注册 `host_screen` 工具”的决策结论
  - 怎么验证：运行独立探测脚本并人工核对音频输出与 JSON 事件流
  - 对应需求：`requirements.md` 需求 1、2、3、非功能需求 1
  - 对应设计：`design.md` §3.3.2、§8.1、§8.2

---

## 阶段 1：统一全双工实时语音（Gemini Live + 异步后台 `pi-agent` + 静默消化）

- [x] 1.1 契约扩展：实时模式配置、语音控屏特性与静默消化来源
  - 状态：DONE
  - 这一步到底做什么：
    1. `packages/contracts/src/voice.ts`：`VoiceFeature` 新增 `"screenControl"`；新增 `VoiceRealtimeMode`（`"auto" | "live" | "classic"`，默认 `"auto"`）；新增 `screen_control.set`、`screen_control.state`、`voice.background_task` 控制消息 Schema。
    2. `packages/contracts/src/service-protocol.ts`：`ComputerTurnRequest["requestSource"]` 新增 `"voice-digest-silent"`。
  - 做完你能看到什么：契约包支持全双工模式配置、控屏协商和静默消化轮次类型，旧客户端与既有语音单测 100% 兼容。
  - 先依赖什么：无
  - 开始前先看：
    - `requirements.md` 需求 1、3、4、5、非功能需求 2.1
    - `design.md` §3.2.2
    - `packages/contracts/src/voice.ts`、`packages/contracts/src/service-protocol.ts`
  - 主要改哪里：
    - `packages/contracts/src/voice.ts`
    - `packages/contracts/src/service-protocol.ts`
    - 对应单元测试
  - 这一步先不做什么：不改音频二进制帧格式，不改 `HOST_SCREEN_TOOL`。
  - 怎么算完成：新增 Schema 与兼容断言单测全部通过，contracts typecheck 通过。
  - 怎么验证：`bun test packages/contracts`；`bun run --cwd packages/contracts typecheck`
  - 对应需求：`requirements.md` 需求 1.4、需求 4.1、需求 5.1、非功能需求 2.1
  - 对应设计：`design.md` §3.2.2

- [x] 1.2 服务端：字符预算上下文构建器（`LiveVoiceContextBuilder`）
  - 状态：DONE
  - 这一步到底做什么：新增 `live-voice-context.ts`，按最佳实践字符上限组装建连上下文：`systemInstruction ≤ 3,500` 字符（身份人设 ≤ 1200 + 长期记忆摘要 ≤ 1500 + 实时规范 ≤ 800），`clientContent.turns ≤ 4,500` 字符（最多 20 条、单条 > 600 字头尾截断、清洗 base64/工具 JSON/超长代码块、合并相邻同角色、固定 `turnComplete: false`）。
  - 做完你能看到什么：无论聊天历史多长、含多少代码或图片，建连上下文始终精准控制在 ~8000 字符内，既保留“刚聊到哪儿”又不拖慢建连或撑爆窗口。
  - 先依赖什么：1.1
  - 开始前先看：
    - `requirements.md` 需求 1.2
    - `design.md` §2.3.1、§3.2.1、§6.2
  - 主要改哪里：
    - `apps/server/src/services/live-voice-context.ts`（新增）
    - `apps/server/test/live-voice-context.test.ts`（新增）
  - 这一步先不做什么：不改数据库表结构，不调用外部 LLM 做前置总结。
  - 怎么算完成：边界与裁剪单测覆盖超长人设、超长历史、单条 1 万字代码块、含 base64 图片、空历史等全部场景。
  - 怎么验证：`bun test apps/server/test/live-voice-context.test.ts`
  - 对应需求：`requirements.md` 需求 1.2
  - 对应设计：`design.md` §2.3.1、§3.2.1、§6.2

- [ ] 1.3 服务端：`GeminiLiveSession` 全双工引擎与 `VoiceService` 接入
  - 状态：代码与自动化测试完成，待 0.1 真实 Gemini 联调与真机验收
  - 这一步到底做什么：基于现有 `voice-providers/gemini.ts` 新增 `gemini-live-session.ts` 与抽象接口 `realtime-voice-brain.ts`，实现完整全双工会话：48k Opus ↔ 16k/24k PCM 桥接、上下文预热注入、实时音频双向透传与 Barge-in 打断、`inputAudioTranscription`/`outputAudioTranscription` 实时字幕与聊天落库、`contextWindowCompression`、`sessionResumption`（`goAway` 无感续传）；并接入 `voice-service.ts`（个人空间 `auto/live` 模式走全双工，无密钥/企业空间/`classic` 模式/建连失败自动回退现有经典链路）。
  - 做完你能看到什么：普通实时语音对话直接进入 Gemini Live 亚秒级全双工通话，开场即记得人设和刚才的聊天，随时插话不卡顿，且 10 分钟连接轮换无感不断线。
  - 先依赖什么：0.1、1.1、1.2
  - 开始前先看：
    - `requirements.md` 需求 1、需求 2、非功能需求 1、2
    - `design.md` §2.1、§2.3.1、§3.1、§3.3.2、§5.1
    - `apps/server/src/services/voice-service.ts`、`voice-session.ts`、`voice-providers/gemini.ts`
  - 主要改哪里：
    - `apps/server/src/services/realtime-voice-brain.ts`（新增）
    - `apps/server/src/services/voice-providers/gemini-live-session.ts`（新增）
    - `apps/server/src/services/voice-service.ts`
    - `apps/server/test/gemini-live-session.test.ts`（新增）
  - 这一步先不做什么：不接控屏帧流与 `host_screen`（留给阶段 2）。
  - 怎么算完成：
    1. Mock WebSocket 集成单测覆盖建连预热、音频双向流、Barge-in、`goAway` 续传与失败自动回退经典链路
    2. 既有 `apps/server/test` 语音测试零回归
  - 怎么验证：`bun test apps/server/test/gemini-live-session.test.ts`；`bun run --cwd apps/server typecheck`
  - 对应需求：`requirements.md` 需求 1、需求 2、非功能需求 1、2
  - 对应设计：`design.md` §2.3.1、§3.1、§3.3.2、§5.1

- [ ] 1.4 异步后台 `pi-agent` 委派 + `voice-digest-silent` 静默消化闭环
  - 状态：代码与自动化测试完成，待 0.1 真实 Gemini 联调与真机验收
  - 这一步到底做什么：
    1. 服务端新增 `live-voice-coordinator.ts` 与 `live-voice-digest.ts`：注册 `dispatch_background_task`/`check_background_task`/`cancel_background_task`（`NON_BLOCKING`），把重任务异步派给后台 `Worker`/`pi-agent`；任务完成时若通话仍在线则以 `WHEN_IDLE` 注入结果口播，若已挂断则直接发回普通聊天窗口。
    2. 通话结束（及每 10 分钟增量 checkpoint）生成结构化摘要，以游标去重投递 `requestSource: "voice-digest-silent"` 轮次给 `pi-agent`。
    3. `apps/computer`（`runtime.ts`、`runtime/tools.ts`）支持 `voice-digest-silent`：`isDeliveryOwed` 为 `false`、`directTextReply` 为 `false`，工具目录仅保留记忆工具（移除 `SendToUser`、`ReactToMessage`、`HostScreen`、`Computer`、`Shell`、`Task`）。
  - 做完你能看到什么：通话中随口布置的深度任务立刻在后台异步跑、完全不卡语音，跑完自动找空档口头汇报；挂断电话后机器人静默吸收整场通话记忆，绝对不会再多发一条重复回复。
  - 先依赖什么：1.1、1.3
  - 开始前先看：
    - `requirements.md` 需求 3、需求 4、需求 7.1
    - `design.md` §2.3.2、§2.3.3、§3.2.3、§6.1
    - `apps/computer/src/runtime.ts`（123 行、687 行）、`apps/computer/src/runtime/tools.ts`
  - 主要改哪里：
    - `apps/server/src/services/live-voice-coordinator.ts`（新增）
    - `apps/server/src/services/live-voice-digest.ts`（新增）
    - `apps/computer/src/runtime.ts`、`apps/computer/src/runtime/tools.ts`
    - `apps/server/test/live-voice-coordinator.test.ts`（新增）、`apps/computer/test/runtime/voice-digest-silent.test.ts`（新增）
  - 这一步先不做什么：不改普通文本对话的记忆与回复逻辑。
  - 怎么算完成：
    1. 异步委派在线口播与挂断回落文字聊天均有单测覆盖
    2. `voice-digest-silent` 断言工具列表不含 `SendToUser` 且零外发消息，10 分钟游标去重生效
    3. 改动 `apps/computer` 后按 `AGENTS.md` 征得用户同意同步并重建远端 `computer` 容器
  - 怎么验证：`bun test apps/server/test/live-voice-coordinator.test.ts apps/computer/test/runtime/voice-digest-silent.test.ts`；重建远端后跑 `scripts/dev/debug.sh check`
  - 对应需求：`requirements.md` 需求 3、需求 4、需求 7.1
  - 对应设计：`design.md` §2.3.2、§2.3.3、§3.2.3、§6.1

### 阶段检查

- [ ] 1.5 阶段 1 真机验收（普通实时语音全双工闭环）
  - 状态：TODO
  - 这一步到底做什么：在个人空间真机拨通普通实时语音，逐项验证：带身份与近期聊天开场不抢答、亚秒级回应与自然打断、通话中甩一个后台重任务给 `pi-agent` 继续聊并等它完成汇报、挂断后验证机器人记忆更新且零二次回复、未配 Gemini Key 时正常回退经典链路。
  - 做完你能看到什么：一份阶段 1 真机实测报告，确认普通实时语音体验站稳，再进入阶段 2 控屏叠加。
  - 先依赖什么：1.1–1.4
  - 开始前先看：`requirements.md` 需求 1–4；`design.md` §7.2
  - 主要改哪里：`docs/20261217-阶段1全双工语音真机验收.md`（新建）与本文件状态
  - 这一步先不做什么：不提前测控屏。
  - 怎么算完成：5 项真机场景全部通过并记录真实延迟。
  - 怎么验证：真机通话实测 + 计时日志核对
  - 对应需求：`requirements.md` 需求 1–4、非功能需求 1、2
  - 对应设计：`design.md` §7.2

---

## 阶段 2：实时语音控屏（帧流直连 + 精简 AX 控件表 + 免模型急停）

- [ ] 2.1 桌面端原生 `screen-input.swift` 新增 `axList` 精简控件表导出
  - 状态：代码与自动化测试完成，待 0.1 真实 Gemini 联调与真机验收
  - 这一步到底做什么：在 `apps/desktop/native/screen-input.swift` 新增 `axList` JSON 行命令，复用已验证的 `ensureEnhancedAccessibility`，从当前前台或指定窗口提取至多 `40` 个可交互控件元数据（序号、角色、标题/标识、1280 帧中心坐标，跳过屏外/零宽高元素，`AXSecureTextField` 仅标 `secure: true` 绝不读值），并在桌面端桥接暴露 `POST /v1/screen/ax-list`。
  - 做完你能看到什么：一条 `< 50 ms` 的命令即可拿到当前原生 App、Electron 或 Edge/Chrome 网页的可交互按钮/输入框清单，且密码框零泄露。
  - 先依赖什么：Spec 021 任务 2.1 已完成
  - 开始前先看：
    - `requirements.md` 需求 5.3、需求 7.2
    - `design.md` §3.1、§3.3.1、§6.4
    - `apps/desktop/native/screen-input.swift`
  - 主要改哪里：
    - `apps/desktop/native/screen-input.swift`
    - `apps/desktop/src/main/host/screen/native-input.ts`、`backend.ts`、`electron-capture.ts`、`controller.ts`
    - `apps/desktop/test/host/screen-ax-list.test.ts`（新增）
  - 这一步先不做什么：不传完整 DOM HTML，不传控件文本值。
  - 怎么算完成：`build:native` 编译通过、单测与真机对 Finder/Electron/Edge/密码框的只读 `axList` 复验通过。
  - 怎么验证：`bun run --cwd apps/desktop build:native`；`bun test apps/desktop/test/host`
  - 对应需求：`requirements.md` 需求 5.3、需求 7.2
  - 对应设计：`design.md` §3.1、§3.3.1、§6.4

- [ ] 2.2 桌面端：语音帧流保活、参考帧同步与通话栏“语音控屏”开关
  - 状态：代码与自动化测试完成，待 0.1 真实 Gemini 联调与真机验收
  - 这一步到底做什么：
    1. `ScreenController` 与本地桥接新增 `POST /v1/screen/voice-session`（开启/关闭语音帧流保活、接收语音急停进入 `stopped` 态）和 `POST /v1/screen/sync-frame`（校验 `frameSeq` 并同步帧几何，若期间发生 `user_took_over`/`display_changed` 返回 `frame_stale`）。
    2. 桌面端实时语音通话栏（`use-live-voice.ts` 与通话 UI）新增个人空间 macOS 专属“语音控屏”开关与状态胶囊（含后台任务胶囊），企业空间不渲染。
  - 做完你能看到什么：通话中点一下“语音控屏”即启动帧流保活与顶部提示条，再点关闭或挂断通话 1 秒内自动停流。
  - 先依赖什么：1.1、2.1
  - 开始前先看：
    - `requirements.md` 需求 5.1、5.2、需求 7.3
    - `design.md` §3.3.1、§4.2
    - `apps/desktop/src/main/host/screen/controller.ts`、`apps/desktop/src/renderer/hooks/use-live-voice.ts`
  - 主要改哪里：
    - `apps/desktop/src/main/host/screen/controller.ts`、`frame-stream.ts`、`capabilities.ts`
    - `apps/desktop/src/main/index.ts`、`apps/desktop/src/preload/index.ts`、`apps/desktop/src/renderer/env.d.ts`
    - `apps/desktop/src/renderer/hooks/use-live-voice.ts`、通话 UI 组件、`apps/desktop/src/renderer/lib/i18n-catalog.ts`
    - `apps/desktop/test/host/screen-controller.test.ts`
  - 这一步先不做什么：不改 `screen-input.swift` 的急停与确认窗核心安全机制。
  - 怎么算完成：保活、停流、`sync-frame` 过期拒绝与企业空间隐藏 UI 全部单测通过。
  - 怎么验证：`bun test apps/desktop/test/host`；`bun run --cwd apps/desktop typecheck`
  - 对应需求：`requirements.md` 需求 5.1、5.2、需求 7.3
  - 对应设计：`design.md` §3.3.1、§4.2

- [ ] 2.3 服务端：控屏帧流直喂 Gemini Live + `host_screen` 直调 + 免模型急停与快路径
  - 状态：代码与自动化测试完成，待 0.1 真实 Gemini 联调与真机验收
  - 这一步到底做什么：
    1. 扩展 `LiveVoiceCoordinator`：处理 `screen_control.set`（企业空间拒绝 `screen_space_unsupported`）；订阅 `ScreenFrameStreamService` 按 `≤ 1 fps`（静止 `0 fps`）向 `GeminiLiveSession` 推变化帧，并在窗口变化/动作后附送 `axList` 精简控件表。
    2. 为开启控屏的会话启用 `host_screen` / `refresh_screen_controls` 工具，直接经 `MachineRelay` 路由到桌面端 `ScreenController`（自动 `sync-frame`，保留 `Esc×2`/接管/高风险确认窗，确认窗弹出时口播提醒且绝不接受口头“确认”绕过）。
    3. 新增 `live-screen-instant-commands.ts`：监听 `inputAudioTranscription` 实时匹配急停词（“停/停止/别动/stop”）`< 200 ms` 直发 `emergency_stop` 并停播；匹配高频短指令（滚屏/撤销/回车/返回）直调中继并以 `SILENT` 同步上下文。
  - 做完你能看到什么：开启语音控屏后，Gemini Live 边看画面和控件表、边聊边操作你的 Mac，说“停”立刻刹车，高风险操作必须屏幕确认。
  - 先依赖什么：1.4、2.1、2.2
  - 开始前先看：
    - `requirements.md` 需求 5、需求 6、需求 7
    - `design.md` §2.3.4、§3.2.3、§4.2、§6.3、§6.4
  - 主要改哪里：
    - `apps/server/src/services/live-screen-instant-commands.ts`（新增）
    - `apps/server/src/services/live-voice-coordinator.ts`
    - `apps/server/src/services/voice-providers/gemini-live-session.ts`
    - `apps/server/test/live-screen-instant-commands.test.ts`（新增）、`apps/server/test/live-voice-coordinator.test.ts`
  - 这一步先不做什么：不绕过 `ScreenController` 任何安全校验；不把截图字节或密码写入日志。
  - 怎么算完成：急停、高频即时指令、≤ 1 fps 帧流节流、企业空间拒绝、高风险不可语音绕过与隐私日志断言全部通过。
  - 怎么验证：`bun test apps/server/test/live-screen-instant-commands.test.ts apps/server/test/live-voice-coordinator.test.ts`；`bun run --cwd apps/server typecheck`
  - 对应需求：`requirements.md` 需求 5、6、7、非功能需求 1
  - 对应设计：`design.md` §2.3.4、§3.2.3、§4.2、§6.3、§6.4

### 阶段检查

- [ ] 2.4 阶段 2 真机端到端验收（实时语音控屏闭环）
  - 状态：TODO
  - 这一步到底做什么：在个人空间真机 Mac 上完整实测“语音控屏”场景：原生 App + Electron + Edge 网页边说边点（优先 Background 模式不抢鼠标）、免模型滚屏/撤销、语音喊“停”测量中止耗时（目标 `< 200 ms`）、触发发送/删除确认窗验证口头“确认”不放行、控屏期间顺手甩一个后台重任务给 `pi-agent`、持续 10 分钟以上验证压缩/续传与静止零推帧，以及挂断后 1 秒停流清缓存 + 静默消化无二次回复。
  - 做完你能看到什么：一份对标 GPT Skydive / freefall Live 的完整真机验收记录与量化延迟数据表。
  - 先依赖什么：1.5、2.1–2.3
  - 开始前先看：`requirements.md` 需求 1–7；`design.md` §7.2
  - 主要改哪里：`docs/20261217-阶段2实时语音控屏真机验收.md`（新建）与本文件状态
  - 这一步先不做什么：不新增超出范围的功能。
  - 怎么算完成：全部真机项通过，无隐私泄露与安全绕过。
  - 怎么验证：真机实测与计时日志统计
  - 对应需求：`requirements.md` 需求 1–7、非功能需求 1–3
  - 对应设计：`design.md` §7.2、§7.3

---

## 阶段 3（可选扩展）：多供应商实时引擎适配

- [ ] 3.1 扩展 OpenAI Realtime / 企业 Hub 实时透传适配器
  - 状态：TODO
  - 这一步到底做什么：基于阶段 1 沉淀的 `RealtimeVoiceBrain` 接口，按需新增 `OpenAiRealtimeSession`（及未来企业 Hub 实时模型透传适配），复用全部上下文预热、异步后台 `pi-agent`、静默消化与控屏安全闸门。
  - 做完你能看到什么：不绑定单一供应商，支持多实时模型无缝切换。
  - 先依赖什么：2.4
  - 开始前先看：`requirements.md` 需求 8；`design.md` §3.1
  - 主要改哪里：`apps/server/src/services/voice-providers/openai-realtime-session.ts`（新增）及对应单测
  - 这一步先不做什么：不改动桌面端与移动端语音协议。
  - 怎么算完成：新引擎通过与 `GeminiLiveSession` 相同的契约测试套件。
  - 怎么验证：`bun test apps/server/test/openai-realtime-session.test.ts`
  - 对应需求：`requirements.md` 需求 8.1
  - 对应设计：`design.md` §3.1

### 最终检查

- [ ] 3.2 Spec 021.1 最终检查点
  - 状态：TODO
  - 这一步到底做什么：核对需求、设计、任务与两阶段真机验收报告，确认全部安全与隐私不变量闭环、旧客户端向后兼容、企业空间隔离严格生效。
  - 做完你能看到什么：可交付、可追踪的完整 Spec 021.1 闭环。
  - 先依赖什么：1.5、2.4（3.1 按需完成或标注延期）
  - 开始前先看：`README.md`、`requirements.md`、`design.md`、`tasks.md`、`docs/`
  - 主要改哪里：当前 Spec 全部文档状态更新
  - 这一步先不做什么：不再追加新需求。
  - 怎么算完成：需求—设计—任务—验证映射 100% 闭环。
  - 怎么验证：人工走查 + 全量相关测试通过
  - 对应需求：`requirements.md` 全部需求
  - 对应设计：`design.md` 全文
