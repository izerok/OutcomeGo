# 需求文档 - 实时语音控屏（Live Screen Control）

状态：Draft
父规格：`specs/021-本机屏幕控制/requirements.md`

## 简介

在 Spec 021（本机屏幕控制）和 Spec 002 系列（实时语音对话）分别落地并真机验证的基础上，用户希望在个人空间中获得类似 GPT Skydive 与 freefall Live 的“实时语音操控电脑”体验：打开一次语音通话并开启屏幕共享控制后，机器人持续看到屏幕最新变化，用户张口就能让它点击、滚动、填表、切换页面，中途插话或喊“停”即可立刻中止，整个过程像有人坐在旁边听你指挥一样连贯。

- **当前痛点**：
  1. Spec 021 目前依赖普通对话轮次委派 `computerUse` worker，每轮都要重新截图并等待完整推理，交互停顿感强。
  2. 语音通话（`VoiceService`）与本机帧流（`ScreenFrameStreamService`）未打通，用户语音打断（Barge-in）不会中止正在执行的 `HostScreen` 动作。
  3. 高频短操作（如“往下滚”“停”“撤销”）也要走大模型推理，延迟和成本过高。
- **目标用户**：在 macOS 个人空间使用 OutcomeGo 桌面端、已开启本机屏幕控制（Spec 021）和实时语音功能（Spec 002）的个人用户。
- **核心收益**：将高频指令压缩到百毫秒级响应，将常规视觉操控从“多轮异步等待”升级为“边看、边说、边做、随时打断”的连续体验。

## 术语表

- **System**：OutcomeGo 个人空间系统，包含桌面端（`apps/desktop`）、服务端（`apps/server`）、机器人运行时（`apps/computer`）与契约包（`packages/contracts`）。
- **实时语音控屏（Live Screen Control）**：在实时语音通话（`outcomego-voice.v1`）期间，显式开启的本机屏幕帧流共享与语音操控模式。
- **免模型即时指令（Instant Voice Command）**：语义确定、无需视觉定位的高频短指令（如“停”“往下滚”“撤销”），由服务端或桌面端直接路由到 `HostScreen` 执行，不经过大语言模型推理。
- **语音急停（Voice Stop / Barge-in Abort）**：用户在机器人操作屏幕期间说出急停词或在确认插话（Barge-in）时，立即中止当前进行中的 `HostScreen` 动作并释放按键。
- **最新帧缓存（Cached Screen Frame）**：Spec 021 阶段 3 的 `ScreenFrameStreamService` 在服务端内存中维护的每台 Mac 最新一帧（1280 宽 JPEG，像素差分门控 ≤2 fps）。
- **原生多模态实时会话（Realtime Multimodal Session）**：阶段 3 可选能力，将音频流与低帧率屏幕帧直连到支持实时音视频输入输出的模型 WebSocket（如 Gemini Live / OpenAI Realtime）。

## 范围说明

### In Scope

- 在现有实时语音通话界面（macOS 桌面端个人空间）提供显式的“开启/关闭实时语音控屏”切换控件与状态指示。
- 扩展 `outcomego-voice.v1` 协议能力协商（`VoiceFeature` 新增 `screenControl`），保持对现有纯语音客户端（iOS/Android/旧桌面端）完全向后兼容。
- 语音控屏开启期间自动绑定目标 Mac 的 `HostScreenFrameStream`，使语音指令直接消费服务端内存最新帧。
- 免模型即时语音指令快路径（滚动、撤销、回车、返回、暂停/停止等可配置白名单）与转写中途（`partial transcript`）急停词识别。
- 语音 Barge-in 联动中止进行中的 `HostScreen` 动作与规划任务。
- 面向实时语音的流式动作派发与语音播报（复用 `voice-narration.ts` / `voice-stream.ts` 与 `SaidLog`），优先使用 Background Accessibility 模式（含 Electron/Chromium 支持）。
- 阶段 3：可插拔的原生多模态实时模型后端（音频 + 1 fps 帧流 + `HostScreen` 工具调用），支持无缝回退到默认 STT + 视觉规划 + TTS 链路。

### Out of Scope

- **企业空间不启用**：继承 Spec 021 约束，企业空间语音通话中不显示控屏开关，服务端直接拒绝控屏协商与调用。
- **Windows / Linux 本机屏幕控制**：本子规格仅覆盖 macOS，待 Spec 021 跨平台能力落地后再另行扩展。
- **语音绕过高风险确认**：发送、删除、付款、输入凭据等高风险动作在任何语音模式下都不允许仅凭口头“确认”自动跳过 Mac 本机确认窗。
- **后台常驻唤醒词（如“Hey OutcomeGo”）**：仅在用户主动进入实时语音通话并开启控屏后生效，不做系统级常驻录音。
- **云电脑屏幕语音控制**：本子规格聚焦用户本机 Mac（`HostScreen`），不改动云电脑 VNC/Computer 链路（但架构保持接口清晰，不阻塞后续复用）。

## 需求

### 需求 1：实时语音控屏的显式启用与生命周期管理

**用户故事：** 作为个人空间 macOS 桌面端用户，我希望在实时语音通话中可以一键开启或关闭“本机屏幕控制”，以便完全掌控何时让机器人看我的屏幕并执行操作。

#### 验收标准

1. WHEN 用户在个人空间 macOS 桌面端发起或处于实时语音通话中，且已开启本机屏幕控制总开关（Spec 021）并具备系统权限 THEN System SHALL 在通话控制栏提供显式的“语音控屏”开关（默认关闭，需用户主动开启）。
2. WHEN 用户开启“语音控屏” THEN System SHALL 通过 `outcomego-voice.v1` 控制消息与服务端协商启用 `screenControl` 能力、绑定当前 Mac 的 `machineId`，并在桌面端启动变化门控帧流（`HostScreenFrameStream`）向服务端推流。
3. WHEN 处于企业空间、非 macOS 客户端、或本机屏幕控制总开关关闭/缺权限 THEN System SHALL 不显示或禁用“语音控屏”开关；若客户端强行请求启用 `screenControl`，服务端 SHALL 拒绝该能力（返回 `screen_space_unsupported` / `screen_off` / `permission_missing`）而不影响纯语音通话本身。
4. WHEN 语音通话结束、连接断开、用户手动关闭“语音控屏”开关或触发 `Esc×2` 急停 THEN System SHALL 在 1 秒内停止本机帧流捕获、清空服务端该设备的最新帧缓存，并中止所有由该语音会话发起的在途屏幕动作。

### 需求 2：语音直连最新屏幕帧与低延迟视觉规划

**用户故事：** 作为正在语音指挥电脑的用户，我希望机器人听完我的话就能直接基于当前画面采取动作，而不是每说一句都先等一轮重新截屏和冗长委派。

#### 验收标准

1. WHEN 用户在开启“语音控屏”状态下说完一条需要看屏幕的指令 THEN System SHALL 优先从 `ScreenFrameStreamService` 读取该 Mac 内存中已缓存的最新一帧（若缓存帧年龄 ≤ 3 秒），直接作为视觉上下文送入规划轮次，不再额外触发前置 `screenshot` 调用。
2. WHEN 服务端没有有效缓存帧或缓存帧过期（> 3 秒） THEN System SHALL 自动回退为经中继捕获一帧最新截图后再进入视觉规划，并向用户保持平滑的语音衔接。
3. WHEN 规划模型决定操作桌面控件 THEN System SHALL 引导其在目标应用支持无障碍树（原生 AppKit、Electron、Chromium 网页）时优先使用 Background 模式（`ax_press`/`ax_focus`/`ax_insert_text`）以减少抢占鼠标；仅在需要坐标点击、拖拽或无障碍不支持时使用 Drive 模式。
4. WHEN 传入模型的截图坐标用于后续 `HostScreen` 动作 THEN System SHALL 保持帧几何与像素尺寸一致（不二次缩放），并确保该帧对应的 `display` 和尺寸已同步到桌面端 `ScreenController`（避免误报 `screenshot_required`）。

### 需求 3：免模型即时语音指令快路径

**用户故事：** 作为正在浏览网页或编辑文档的用户，我希望说出“往下滚”“往上滚”“撤销”“回车”“停止”这类简单指令时电脑能立刻响应，不必等大模型思考几秒。

#### 验收标准

1. WHEN 语音控屏处于活跃状态且用户语音转写命中免模型即时指令白名单（首批至少包含：向下/向上滚动、撤销 `meta+z`、回车 `Return`、返回/后退 `meta+[`、停止） THEN System SHALL 绕过大模型推理，直接通过 `MachineRelay` 向绑定 Mac 派发对应 `HostScreen` 动作，并在完成后播报极短语音确认（或静默轻提示）。
2. WHEN 用户话语包含复杂上下文、复合意图或超出白名单精确匹配（例如“往下滚找到设置按钮然后点开”） THEN System SHALL 不误判为即时指令，必须交由视觉规划路径处理。
3. WHEN 免模型即时指令触发高风险上下文（例如按回车可能提交表单或发送消息） THEN System SHALL 仍走桌面端 `ScreenController` 的 `risk-guard` 规则检查，不得绕过高风险确认窗。
4. WHEN 用户在桌面端设置中关闭“免模型即时指令”开关 THEN System SHALL 将所有非急停语音指令交由视觉规划模型处理。

### 需求 4：语音急停、插话打断与多通道安全仲裁

**用户故事：** 作为把电脑交由语音机器人操作的用户，我希望只要喊一声“停”或者一开口插话，机器人就能立刻松开鼠标和键盘，同时键盘 `Esc×2` 和动鼠标仍然随时管用。

#### 验收标准

1. WHEN 语音控屏正在执行动作，且流式转写 `onPartialTranscript` 或 `onFinalTranscript` 识别到明确急停词（如“停”“停止”“别动”“stop”） THEN System SHALL 在不等待本轮语音结束的情况下，立即中止正在运行的 `HostScreen` 调用、调用 `releaseAll()` 释放按键并进入 `stopped` 状态，同时停止当前 TTS 播报并向用户反馈“已停止”。
2. WHEN 语音控屏正在执行 Drive 动作或视觉规划，且 `VoiceTurnController` 触发确认插话（`onBargeIn`） THEN System SHALL 立即取消当前在途的视觉规划与尚未执行的后续 `HostScreen` 动作，避免新旧两条语音指令互相打架。
3. WHEN 用户在 Mac 上按下硬件 `Esc×2`、明显移动鼠标触发 `user_took_over`、点击提示条“停止”或关闭屏幕控制开关 THEN System SHALL 同步通知语音会话状态变更（语音播报简短提示，如“已暂停控制，需要继续时请在屏幕顶部点恢复”），且在用户手动恢复前拒绝后续一切控屏指令。
4. WHEN 任意语音触发的动作命中高风险规则（发送、删除、付款、输入凭据） THEN System SHALL 在 Mac 屏幕弹出 Spec 021 的倒计时确认窗，并通过语音提示“请在屏幕上确认或取消”；即使用户口头说“确认”，System SHALL 在第一阶段也绝不绕过本机确认窗直接放行。

### 需求 5：流式动作执行与实时语音播报

**用户故事：** 作为语音控屏用户，我希望机器人在多步操作时“做一步说一句”，不要沉默十几秒憋到最后才汇报，也不要像念日志一样啰嗦。

#### 验收标准

1. WHEN 视觉规划任务需要执行多步屏幕动作 THEN System SHALL 支持按子步骤流式派发与执行（每步完成后即可观测最新画面并决定下一步或提前终止），而不是强制等待所有步骤静态规划完毕。
2. WHEN 语音控屏正在执行 `HostScreen` 动作且距上次播报超过静默阈值 THEN System SHALL 复用 `voice-narration.ts` 与 `SaidLog` 输出一句简短自然的中文/英文口语进展（例如“我正在帮你向下滚动”），且 `LABELS` 完整覆盖 `HostScreen` 而绝不暴露坐标、输入文字、控件敏感文本或原始错误堆栈。
3. WHEN 机器人完成操作或需要用户决策（如遇到多个同名按钮、登录页或高风险确认） THEN System SHALL 立即通过流式 TTS 告知结果或提出清晰简短的口头问题，并等待用户下一句语音。

### 需求 6：隐私、权限与观测边界

**用户故事：** 作为个人 Mac 用户，我希望实时语音控屏不会把我的屏幕画面、输入的文字或密码写进语音日志或发给不相关的旁路模型。

#### 验收标准

1. WHEN 语音控屏发生帧流推送、即时指令、视觉规划或播报 THEN System SHALL 保证服务端与桌面端日志仅记录结构化元数据（`sessionId`、`machineId`、`turnId`、`routeKind`: `instant|planner|realtime`、`action`、各阶段耗时毫秒、结果状态与归一化 `reasonCode`），严禁写入截图 base64、输入文字、密码框内容或网页正文。
2. WHEN 播报器（`voice-narration.ts`）生成进度口播 THEN System SHALL 只接收白名单动作类别（如 `HostScreen`），严禁将截图、控件文字或用户键入内容传入播报模型。
3. WHEN 语音会话关闭、异常断开或桌面端退出 THEN System SHALL 在 2 秒内确保本机麦克风采集、屏幕帧流采集、辅助进程监听全部停止，服务端内存最新帧立即清除。

### 需求 7（阶段 3）：可选原生多模态实时模型直连

**用户故事：** 作为拥有 Gemini Live 或 OpenAI Realtime 等原生多模态实时模型权限的用户，我希望可以切换为原生实时音视频直连模式，获得接近 GPT Skydive 的亚秒级连续交互体验。

#### 验收标准

1. WHEN 用户在个人空间配置了支持原生多模态实时协议的模型（如 Gemini Live / OpenAI Realtime）并启用“原生实时控屏引擎” THEN System SHALL 通过统一适配层建立模型侧实时 WebSocket，持续推送用户语音流与变化门控屏幕帧（上限 1 fps），并通过实时工具调用（Function Calling）直接驱动 `HostScreen`。
2. WHEN 原生实时模型不可用、连接中断或用户未配置此类模型 THEN System SHALL 无缝使用阶段 1–2 的默认链路（STT + 缓存帧视觉规划 + TTS），对外交互协议与安全边界完全一致。
3. WHEN 原生实时模型发出 `HostScreen` 工具调用 THEN System SHALL 同样经过桌面端 `ScreenController` 全部安全闸门（总开关、急停、用户接管、高风险确认窗与隐私过滤），不得出现旁路通道。

## 非功能需求

### 非功能需求 1：性能与实时性

1. WHEN 用户说出急停词（`partial transcript` 命中） THEN System SHALL 在 `200 ms` 内向桌面端发出中止指令（本地局域网/同城 RTT ≤ 30 ms 场景）。
2. WHEN 用户说出免模型即时指令（如“往下滚”） THEN System SHALL 在 STT 终稿确认后 `300 ms` 内完成桌面动作注入（RTT ≤ 30 ms 场景，不含动作后画面稳定等待）。
3. WHEN 用户说出常规视觉操控指令（缓存帧命中） THEN System SHALL 相比 Spec 021 普通对话轮次消除前置截图往返（节省 `150–450 ms`）与主/子 Agent 二次委派开销，并将首句语音反馈（开场或播报）控制在 `1.5 s` 内。
4. WHEN 语音控屏连续开启 10 分钟（静止与间歇操作交替） THEN 桌面端帧流上行带宽在静止时 SHALL 接近 `0 kbps`、大面积变化时严格受控在 `≤ 2 fps`（`≤ 3 Mbps`），且不引起语音音频卡顿或丢帧。

### 非功能需求 2：可靠性与向后兼容

1. WHEN 不支持 `screenControl` 特性的客户端（如 iOS、Android 或未开启控屏的桌面端）连接 `outcomego-voice.v1` THEN System SHALL 100% 保持现有实时语音对话行为不变。
2. WHEN 帧流 WebSocket 短暂断线而语音 WebSocket 仍在线 THEN System SHALL 自动降级为按需中继截屏模式继续工作，并在帧流重连后自动恢复缓存帧直连，同时在 UI 展示非阻塞提示。
3. WHEN 任一语音控屏动作因网络超时、Barge-in 或急停中断 THEN 桌面端 `screen-input` SHALL 保证释放全部按住的鼠标键、修饰键与普通键，不留下卡键状态。

### 非功能需求 3：可维护性与可观测性

1. WHEN 新增免模型即时指令或扩展新的多模态实时模型适配器 THEN System SHALL 通过声明式指令表与统一的 `LiveScreenBrain` 接口扩展，无需修改 `VoiceSessionConnection` 底层传输协议。
2. WHEN 排查延迟问题 THEN System SHALL 为每轮语音控屏记录分阶段计时元数据（`vadEndAt`、`sttFinalAt`、`frameReadyAt`、`firstActionAt`、`actionDoneAt`、`firstAudioAt`），便于量化优化每一跳瓶颈。

## 成功定义

- 在个人空间 macOS 桌面端，用户可一键开启实时语音控屏并流畅完成连续多步网页/桌面操作。
- 免模型即时指令（滚动/撤销/回车/停止）在真实 Mac 上实现 `< 300 ms` 动作响应；语音喊“停”在 `< 200 ms` 内中止进行中的操作。
- 全程满足 Spec 021 全部安全与隐私不变量（企业空间禁用、高风险确认不可语音绕过、零敏感日志泄露、`Esc×2`/移鼠接管随时生效）。
- 阶段 1–2 的 STT + 缓存帧规划 + TTS 链路可独立交付并达到可用体验；阶段 3 的原生多模态实时模型作为可插拔升级无缝接入。
