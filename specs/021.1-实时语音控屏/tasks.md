# 任务清单 - 实时语音控屏（人话版）

状态：Draft
父规格：`specs/021-本机屏幕控制/tasks.md`

## 这份文档是干什么的

这份任务清单把“像 GPT Skydive / freefall Live 一样用实时语音操控 Mac”拆成可逐步落地、每一步都能真机验收的阶段：
- 阶段 0：先量清楚当前语音 + 控屏每一跳到底慢在哪里，定好规划路径；
- 阶段 1：先把“语音开关 + 帧流保活 + 语音喊停/插话打断 + 免模型即时指令（滚动/撤销/回车/返回）”跑通，立刻获得百毫秒级实时控屏手感；
- 阶段 2：把服务端缓存的最新屏幕帧直接喂给低延迟视觉规划与流式播报，做到“边看、边说、边点”；
- 阶段 3：接入可选的原生多模态实时模型（Gemini Live / OpenAI Realtime），实现亚秒级音视频直连操控。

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

## 阶段 0：延迟基线与架构决策（先量瓶颈，再写代码）

- [ ] 0.1 语音控屏端到端延迟拆解与路径选型
  - 状态：TODO
  - 这一步到底做什么：在当前个人空间环境里，实测现有纯语音对话（VAD 结束 → STT 终稿 → 机器人首动作 → TTS 首包）以及普通 `HostScreen` 委派轮次的各段耗时，量化“主机器人委派 `computerUse`”与“语音轮次直连视觉规划”的耗时差，同时验证 `partial transcript` 吐出“停”字的延迟。
  - 做完你能看到什么：一份带真实毫秒数的瓶颈拆解表，明确阶段 2 是否需要跳过主 Agent 委派层、以及 `fast`（500 ms）断句档位的实际体感。
  - 先依赖什么：Spec 021 阶段 1–3 已真机验证（已完成）
  - 开始前先看：
    - `requirements.md` 非功能需求 1
    - `design.md` §2.3.3、§8.2
    - `apps/server/src/services/voice-service.ts`、`apps/server/src/services/voice-turn-controller.ts`
  - 主要改哪里：`docs/20261217-语音控屏延迟拆解实测.md`（新建实测文档，不改业务代码）
  - 这一步先不做什么：不写产品代码，不接入阶段 3 实时模型。
  - 怎么算完成：
    1. 拿到 VAD/STT/委派/截屏/规划/动作/TTS 各跳真实耗时
    2. 给出阶段 2 规划路径的明确结论并回写 `design.md` §8.2
  - 怎么验证：在个人空间桌面端跑真实语音样本并记录日志时间线
  - 对应需求：`requirements.md` 非功能需求 1
  - 对应设计：`design.md` §2.3.3、§3.2.3、§8.2

---

## 阶段 1：语音控屏开关、帧流联动、语音急停与免模型即时指令

- [ ] 1.1 契约扩展：语音协议新增 `screenControl` 特性与控制消息
  - 状态：TODO
  - 这一步到底做什么：在 `packages/contracts/src/voice.ts` 的 `VoiceFeature` 中新增 `"screenControl"`，定义 `screen_control.set`、`screen_control.state`、`screen_control.action` 控制消息 Schema 与校验函数，并保持旧版本客户端（不含该特性）100% 兼容。
  - 做完你能看到什么：契约包能解析和校验所有语音控屏控制消息，且旧语音协议单元测试全部不受影响。
  - 先依赖什么：无
  - 开始前先看：
    - `requirements.md` 需求 1、需求 6.1、非功能需求 2.1
    - `design.md` §3.2.1
    - `packages/contracts/src/voice.ts`
  - 主要改哪里：
    - `packages/contracts/src/voice.ts`
    - `packages/contracts/test/voice.test.ts`（或新增语音控屏契约单测）
  - 这一步先不做什么：不改音频二进制帧格式，不改 `HOST_SCREEN_TOOL` 动作参数。
  - 怎么算完成：
    1. `screenControl` 协商与 3 类控制消息有完整 Schema 与单测
    2. 现有语音契约测试全部通过
  - 怎么验证：`bun test packages/contracts`；`bun run --cwd packages/contracts typecheck`
  - 对应需求：`requirements.md` 需求 1.2、1.3、非功能需求 2.1
  - 对应设计：`design.md` §3.2.1

- [ ] 1.2 服务端：免模型即时指令解析器与急停词匹配器
  - 状态：TODO
  - 这一步到底做什么：新增纯函数模块 `live-screen-instant-commands.ts`，实现中英文免模型即时指令（`scroll_down`、`scroll_up`、`undo`、`enter`、`back`、`stop`）白名单匹配与 `partial transcript` 急停词匹配，严格排除包含复杂意图的复合句。
  - 做完你能看到什么：输入“往下滚”秒级产出 `{ action: "scroll", dy: 5 }`；输入“往下滚找到提交按钮点一下”返回 `null` 交给视觉规划；输入“停”立刻命中急停。
  - 先依赖什么：1.1
  - 开始前先看：
    - `requirements.md` 需求 3、需求 4.1
    - `design.md` §2.3.2、§3.2.2
  - 主要改哪里：
    - `apps/server/src/services/live-screen-instant-commands.ts`（新增）
    - `apps/server/test/live-screen-instant-commands.test.ts`（新增）
  - 这一步先不做什么：不做模糊语义大模型分类，不把点击/输入正文放进免模型路径。
  - 怎么算完成：
    1. 正向匹配与复合句负向防误判测试各覆盖 ≥ 20 条中英文样本
    2. 急停词匹配具备长度与尾部约束，避免常规聊天话术误触发
  - 怎么验证：`bun test apps/server/test/live-screen-instant-commands.test.ts`
  - 对应需求：`requirements.md` 需求 3.1、3.2、需求 4.1
  - 对应设计：`design.md` §2.3.2、§3.2.2

- [ ] 1.3 桌面端：语音控屏保活、缓存帧几何同步与通话栏开关 UI
  - 状态：TODO
  - 这一步到底做什么：
    1. 扩展 `ScreenController` 与本地桥接，支持 `POST /v1/screen/voice-session`（开启/关闭语音保活以防 30 秒空闲误停帧流，以及接收语音急停进入 `stopped` 态）和 `POST /v1/screen/sync-frame`（校验 `frameSeq` 并同步参考帧几何，若期间发生接管或显示器变化返回 `frame_stale`）。
    2. 在桌面端实时语音通话控制栏（`use-live-voice.ts` 及通话组件）增加个人空间 macOS 专属的“语音控屏”切换开关与状态胶囊（企业空间不渲染）。
  - 做完你能看到什么：在桌面端语音通话里可以一键开启/关闭语音控屏，开启后顶部提示条出现且帧流持续保活，关闭或挂断通话后 1 秒内自动停流。
  - 先依赖什么：1.1
  - 开始前先看：
    - `requirements.md` 需求 1、需求 2.4、需求 4.3
    - `design.md` §2.3.1、§3.1、§3.3.1、§4.2
    - `apps/desktop/src/main/host/screen/controller.ts`、`apps/desktop/src/renderer/hooks/use-live-voice.ts`
  - 主要改哪里：
    - `apps/desktop/src/main/host/screen/controller.ts`、`frame-stream.ts`、`capabilities.ts`
    - `apps/desktop/src/main/index.ts`、`apps/desktop/src/preload/index.ts`、`apps/desktop/src/renderer/env.d.ts`
    - `apps/desktop/src/renderer/hooks/use-live-voice.ts` 及语音通话栏组件、`apps/desktop/src/renderer/lib/i18n-catalog.ts`
    - `apps/desktop/test/host/screen-controller.test.ts`
  - 这一步先不做什么：不做自定义即时指令配置页面，不改 `screen-input.swift` 的急停与确认窗安全逻辑。
  - 怎么算完成：
    1. 语音保活期间帧流不因 30 秒无工具调用中断，挂断或关闭开关 1 秒内停流
    2. `sync-frame` 在正常时同步几何、在 `user_took_over`/`display_changed` 后拒绝并返回 `frame_stale`
    3. 企业空间隐藏语音控屏开关
  - 怎么验证：`bun test apps/desktop/test/host`；`bun run --cwd apps/desktop typecheck`
  - 对应需求：`requirements.md` 需求 1.1–1.4、需求 2.4、需求 4.3
  - 对应设计：`design.md` §2.3.1、§3.1、§3.3.1、§4.2

- [ ] 1.4 服务端：`LiveScreenVoiceCoordinator` 接入 `VoiceService`（急停 + Barge-in + 即时指令）
  - 状态：TODO
  - 这一步到底做什么：新增 `LiveScreenVoiceCoordinator` 并接入 `voice-service.ts`：处理 `screen_control.set` 协商与企业空间拒绝；在 `onPartialTranscript` 挂载急停词中止；在 `onBargeIn` 挂载在途动作取消；在 `onAcceptTranscript` 优先路由免模型即时指令经 `MachineRelay` 执行，并记录 `LiveScreenTurnMetrics` 白名单元数据日志。
  - 做完你能看到什么：语音通话开启控屏后，说“往下滚”“撤销”百毫秒内直接生效；操作中喊“停”或插话立刻中止并释放按键；挂断后自动通知桌面停流并清帧缓存。
  - 先依赖什么：1.1、1.2、1.3
  - 开始前先看：
    - `requirements.md` 需求 1、需求 3、需求 4、需求 6
    - `design.md` §2.2、§2.3.1–§2.3.3、§3.2.3、§5、§6
    - `apps/server/src/services/voice-service.ts`、`apps/server/src/services/screen-frame-stream-service.ts`
  - 主要改哪里：
    - `apps/server/src/services/live-screen-voice.ts`（新增）
    - `apps/server/src/services/voice-service.ts`
    - `apps/server/test/live-screen-voice.test.ts`（新增）
  - 这一步先不做什么：不改常规视觉规划链路（留到阶段 2），不接原生多模态实时模型（留到阶段 3）。
  - 怎么算完成：
    1. 即时指令、急停词、Barge-in、企业空间拒绝、通话挂断停流清缓存全部有集成单测
    2. 日志隐私断言：不含截图 base64、输入文字、控件正文
    3. 现有 `apps/server/test` 语音相关测试零回归
  - 怎么验证：`bun test apps/server/test/live-screen-voice.test.ts apps/server/test/live-screen-instant-commands.test.ts`；`bun run --cwd apps/server typecheck`
  - 对应需求：`requirements.md` 需求 1、3、4、6、非功能需求 1、2、3
  - 对应设计：`design.md` §2.3、§3.2.3、§4.2、§5、§6

### 阶段检查

- [ ] 1.5 阶段 1 真机验证与检查点
  - 状态：TODO
  - 这一步到底做什么：在个人空间真机 Mac 上跑通“开语音 → 开控屏 → 说往下滚/撤销 → 喊停/插话 → 触发高风险确认窗验证语音不绕过 → 挂断停流”，记录实际耗时。
  - 做完你能看到什么：阶段 1 真机实测数据（急停 < 200 ms、即时指令 < 300 ms、静止带宽近零）以及是否进入阶段 2 的确认结论。
  - 先依赖什么：0.1、1.1–1.4
  - 开始前先看：`requirements.md` 需求 1、3、4、6；`design.md` §7.3
  - 主要改哪里：`docs/20261217-阶段1真机验收记录.md`（新建）与本文件状态
  - 这一步先不做什么：不引入新需求。
  - 怎么算完成：阶段 1 清单全部通过，回声防误触和延迟达标。
  - 怎么验证：真机人工验证 + 计时日志核对
  - 对应需求：`requirements.md` 需求 1、3、4、6、非功能需求 1
  - 对应设计：`design.md` §7.3、§8.1

---

## 阶段 2：缓存帧直连视觉规划、流式执行与实时语音播报

- [ ] 2.1 机器人侧：缓存帧注入、Background 优先提示与 `voice-narration.ts` 覆盖 `HostScreen`
  - 状态：TODO
  - 这一步到底做什么：
    1. 按 0.1 的路径结论，在语音控屏轮次中直接将服务端 `ScreenFrameStreamService` 提供的最新帧注入规划上下文，并通过 `POST /v1/screen/sync-frame` 对齐桌面端帧几何（遇 `frame_stale` 自动补截一帧）。
    2. 为语音控屏模式补充专用提示词：优先使用 Background Accessibility（`ax_press`/`ax_focus`/`ax_insert_text`）不抢鼠标，单步/小步流式推进，每次只做必要动作并简短口语反馈。
    3. 在 `apps/computer/src/runtime/voice-narration.ts` 的 `LABELS` 补充 `HostScreen` 的安全播报短语，确保播报器绝不接触截图、坐标或输入内容。
  - 做完你能看到什么：语音说出“点开浏览器里的设置”时，机器人不再多跑一次前置截屏，直接基于当前画面用无障碍或点击执行，并自然口播进度。
  - 先依赖什么：0.1、1.5
  - 开始前先看：
    - `requirements.md` 需求 2、需求 5、需求 6.2
    - `design.md` §2.3.3、§3.1、§3.3.1
    - `apps/computer/src/runtime/voice-narration.ts`、`apps/computer/src/runtime/tools.ts`、`apps/computer/src/runtime.ts`
  - 主要改哪里：
    - `apps/computer/src/runtime/voice-narration.ts`
    - `apps/computer/src/runtime/tools.ts`、`apps/computer/src/runtime.ts`（及新增 `live-screen-turn.ts`）
    - `apps/server/src/services/live-screen-voice.ts`
    - 对应单元测试
  - 这一步先不做什么：不改普通文本聊天的 `HostScreen` 委派行为；不接阶段 3 原生实时模型。
  - 怎么算完成：
    1. 缓存帧命中时单测断言零前置 `screenshot` 调用；过期/接管后自动回退补截
    2. `voice-narration` 覆盖 `HostScreen` 且隐私断言通过
    3. 改动 `apps/computer` 后按 `AGENTS.md` 经用户同意同步并重建远端 `computer` 容器
  - 怎么验证：`bun test apps/computer apps/server`；同步重建远端 `computer` 后运行 `scripts/dev/debug.sh check`
  - 对应需求：`requirements.md` 需求 2、需求 5、需求 6.2
  - 对应设计：`design.md` §2.3.3、§3.1、§3.3.1

- [ ] 2.2 流式动作执行与插话/高风险确认的语音协同
  - 状态：TODO
  - 这一步到底做什么：支持多步语音操控任务逐步派发 `HostScreen` 动作（每步间检查 `AbortSignal` 响应语音急停与 Barge-in）；当桌面端弹出高风险确认窗时，服务端立刻向语音端播报“这个操作需要你在屏幕上确认或取消”，且明确忽略用户口头“确认”以防绕过。
  - 做完你能看到什么：多步操作中途喊停或插话能在当前步骤后毫秒级刹车；遇到发送/删除/付款时机器人先语音提醒你在屏幕点确认，取消后立刻口头告知已取消。
  - 先依赖什么：2.1
  - 开始前先看：
    - `requirements.md` 需求 4.2、4.4、需求 5.1、5.3
    - `design.md` §2.3.2、§5.2、§6.1、§6.2
  - 主要改哪里：
    - `apps/server/src/services/live-screen-voice.ts`
    - `apps/computer/src/runtime/` 相关流式派发与取消逻辑
    - 集成测试
  - 这一步先不做什么：不支持口头声纹确认放行高风险动作。
  - 怎么算完成：
    1. 多步任务中途触发 Barge-in 或急停，后续步骤 0 执行且无卡键
    2. 高风险确认窗弹出期间口说“确认”不会放行动作
  - 怎么验证：`bun test apps/server apps/computer apps/desktop/test/host`
  - 对应需求：`requirements.md` 需求 4.2、4.4、需求 5.1、5.3
  - 对应设计：`design.md` §2.3.2、§5.2、§6.1、§6.2

### 阶段检查

- [ ] 2.3 阶段 2 真机端到端验收与检查点
  - 状态：TODO
  - 这一步到底做什么：在个人空间真机 Mac 上完整体验多轮“边看边说边点”任务（覆盖原生 App、Electron、Edge/Safari 网页、高风险确认、中途插话打断与 10 分钟稳定性），记录各阶段耗时与用户体验结论。
  - 做完你能看到什么：默认链路（STT + 缓存帧视觉规划 + TTS）达到日常可用的实时语音控屏交付标准，并决定是否推进阶段 3 原生实时模型。
  - 先依赖什么：2.1、2.2
  - 开始前先看：`requirements.md` 需求 1–6；`design.md` §7.3
  - 主要改哪里：`docs/20261217-阶段2真机端到端验收记录.md`（新建）与本文件状态
  - 这一步先不做什么：不新增超出需求的功能。
  - 怎么算完成：全部真机场景通过并有量化耗时对比（对比 Spec 021 普通对话轮次）。
  - 怎么验证：真机实测与计时日志统计
  - 对应需求：`requirements.md` 需求 1–6、非功能需求 1–3
  - 对应设计：`design.md` §7.3、§7.4

---

## 阶段 3（可选升级）：原生多模态实时模型直连

- [ ] 3.1 抽象 `LiveScreenBrain` 并实现首个原生多模态实时适配器（如 Gemini Live / OpenAI Realtime）
  - 状态：TODO
  - 这一步到底做什么：将阶段 1–2 的默认实现收敛为 `SttPlannerTtsBrain`，新增可插拔的 `RealtimeMultimodalBrain`：将用户实时音频流与变化门控屏幕帧（上限 1 fps）直连至实时多模态模型 WebSocket，接收模型的实时语音输出并把工具调用统一路由至桌面端 `ScreenController`（完整经过安全闸门）；异常或未配置时无缝回退默认引擎。
  - 做完你能看到什么：配置了原生实时模型的用户可一键切换为亚秒级“边看边聊边操控”体验，体验对标 GPT Skydive / freefall Live。
  - 先依赖什么：2.3
  - 开始前先看：
    - `requirements.md` 需求 7
    - `design.md` §2.1、§3.3.2、§5.2、§8.1、§8.2
  - 主要改哪里：
    - `apps/server/src/services/live-screen-brain.ts`（新增）
    - `apps/server/src/services/live-screen-realtime-brain.ts`（新增）
    - `apps/server/src/services/live-screen-voice.ts`
    - 对应单测与降级测试
  - 这一步先不做什么：不强迫所有用户使用实时模型；不绕过桌面端 `ScreenController` 任何安全检查。
  - 怎么算完成：
    1. 实时模型工具调用全部经过 `ScreenController` 急停/接管/高风险确认
    2. 实时模型断连或不可用时自动降级回 `SttPlannerTtsBrain`
    3. 帧率严格限制 ≤ 1 fps 且静音/挂断立刻断开上游 WS
  - 怎么验证：`bun test apps/server/test/live-screen-realtime-brain.test.ts` + 真机延迟对比测试
  - 对应需求：`requirements.md` 需求 7.1–7.3
  - 对应设计：`design.md` §2.1、§3.3.2、§5.2

### 最终检查

- [ ] 3.2 Spec 021.1 最终检查点
  - 状态：TODO
  - 这一步到底做什么：逐项核对需求、设计、任务、自动化测试与真机验收记录，确认无遗留缺口、隐私不变量成立、企业空间隔离与旧语音客户端兼容性无回归。
  - 做完你能看到什么：可交付、可追踪的完整 Spec 021.1 闭环。
  - 先依赖什么：1.5、2.3（阶段 3 按需完成或明确标注延期）
  - 开始前先看：`README.md`、`requirements.md`、`design.md`、`tasks.md`、`docs/`
  - 主要改哪里：本 Spec 全部文档状态更新
  - 这一步先不做什么：不再追加新需求。
  - 怎么算完成：
    1. 需求—设计—任务—测试追踪矩阵闭环
    2. 已知风险、回声控制策略与延期项已清晰记录
  - 怎么验证：人工走查 + 全量相关单测与真机验收复核
  - 对应需求：`requirements.md` 全部需求
  - 对应设计：`design.md` 全文
