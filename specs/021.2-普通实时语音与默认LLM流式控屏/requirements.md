# 需求文档 - 普通实时语音与默认 LLM 流式控屏

状态：Done

## 简介

当前 OutcomeGo 的实时语音控屏（Spec 021.1）仅在配置了 Gemini API Key 且运行 Gemini Live 引擎时可用。大量个人空间用户使用火山引擎、Deepgram、自定义兼容接口或纯本地语音（SenseVoice + Kokoro），并已经配置了自己的默认 LLM（如 Claude、GPT、Gemini、DeepSeek、Qwen 或自定义多模态模型），却无法在实时语音通话中实时控屏。

本 Spec 旨在实现“普通实时语音（STT + TTS）+ 当前默认 LLM”的 Freefall 式流式实时控屏链路：
- 复用已有 `RealtimeVoiceBrain`、`LiveVoiceCoordinator`、`LiveVoiceScreen`、`ScreenFrameStreamService`、`VoiceTurnController` 与 `WarmTtsPool`，避免引入重复状态机；
- 在 `apps/computer` 新增轻量多模态流式推理接口，绕过完整 PiAgent 队列与重型上下文开销，并强制关闭/降级思考（reasoning）以压低首字延迟；
- 采用逐行流式指令协议（`SAY:` 边生成边按句播报、`ACT:` 每收到完整一行立即派发执行），配合有界 Observe-Plan-Act 续步循环、免模型急停词与既有全部 macOS 安全闸门。

## 术语表

- **System**：OutcomeGo（含 `packages/contracts`、`apps/computer`、`apps/server`、`apps/desktop`）
- **CascadedVoiceBrain**：基于“VAD + 流式 STT → 默认 LLM 多模态流式推理 → 逐行流式动作/口播解析 → 流式 TTS”的 `RealtimeVoiceBrain` 实现
- **逐行流式协议（Line-by-Line Streaming Protocol）**：借鉴 Freefall，让 LLM 逐行输出 `SAY:`（口播文本）、`ACT:`（单步/批量工具 JSON）等指令，解析器边收流边触发 TTS 与控屏执行
- **Observe-Plan-Act 循环**：执行屏幕动作后，获取最新的变化帧与 AX 控件表，在步数上限内自动发起下一步视觉决策，直到任务完成、触发确认窗或被用户打断
- **Classic 模式**：Spec 002 原有的“STT → 常规 PiAgent 对话轮次 → TTS”链路，保留完全向后兼容

## 范围说明

### In Scope

- `packages/contracts`：扩展 `COMPUTER_API_PATHS.inferenceStream`、流式多模态推理契约（请求解析与 NDJSON 事件）及 `VoiceRealtimeMode` 新增 `"cascaded"` 选项
- `apps/computer`：实现 `POST /v1/infer/stream` 轻量多模态流式推理端点（默认解析当前服务器默认模型、强制低延迟 reasoning、支持内联图片与取消中断、支持视觉能力回退）
- `apps/server`：
  - 实现 `CascadedStreamParser`（逐行流式拆分口播文本与 `ACT:` 工具指令，支持按标点流式切句送 TTS）
  - 实现 `CascadedVoiceBrain`（复用 `VoiceTurnController`、`WarmTtsPool`、`LiveVoiceCoordinator`、`LiveVoiceScreen`、`LiveVoiceDigestService`）
  - 在 `VoiceService`、`VoiceSettingsService` 与 `AppService` 中完成模式路由、能力协商（`capabilities.screenControl`）及自动/显式选择逻辑
- `apps/desktop`：在实时语音设置页支持 `"cascaded"`（默认 LLM + 实时语音）模式选择，不破坏既有 Gemini Live / Classic 与企业空间隐藏逻辑
- 完整的单元测试与端到端链路测试

### Out of Scope

- 不向企业空间开放本机屏幕控制或个人自定义模型配置（严格遵守双仓协作与企业空间隔离规则）
- 不修改 macOS 原生 Swift 控屏执行器与 `ScreenController` 安全闸门语义（完全复用 Spec 021 / 021.1）
- 不实现群聊实时语音控屏（仅个人空间 1v1 机器人单聊 `bot_dm`）
- 不额外引入独立的第二套“Fast Decision Model”配置项（首版通过免模型急停/本地即时指令 + 默认模型关闭 reasoning 压低延迟）

## 需求

### 需求 1：轻量多模态流式推理接口（`apps/computer`）

**用户故事：** 作为个人空间实时语音控屏用户，我希望服务端可以直接用我已配置的默认 LLM 流式推理屏幕画面与语音转写，以便无需重新配置模型且首字响应足够快。

#### 验收标准

1. WHEN `apps/server` 向 `apps/computer` 发送 `POST /v1/infer/stream` 请求（含 `instructions`、多轮 `messages`、可选内联 `images` 及 `reasoning: "off"`）THEN System SHALL 使用当前默认模型（或显式指定模型）调用 `modelRuntime.streamSimple` 并以 NDJSON（`application/x-ndjson`）实时流式推送 `delta`、`done` 或 `error` 事件
2. WHEN 请求未显式传 `model` 字段 THEN System SHALL 自动解析 `apps/computer` 当前已配置的默认服务器推理模型；若未配置或鉴权缺失，则返回明确错误码而非崩溃
3. WHEN 请求携带图片但当前默认模型不支持图像输入（`!model.input?.includes("image")`）THEN System SHALL 返回明确的可识别错误码（如 `vision_unsupported`）或按请求标记允许无图降级，不得静默丢弃报错或阻塞流
4. WHEN 调用方中止请求（`AbortSignal` 触发，例如用户打断或语音急停）THEN System SHALL 立刻中止底层 `streamSimple` 请求并释放连接资源
5. WHEN 企业空间策略生效时 THEN System SHALL 拒绝将个人推理流用于控屏或越权使用个人模型凭证

### 需求 2：逐行流式动作与口播解析（Freefall 风格）

**用户故事：** 作为实时语音控屏用户，我希望模型在生成回复的同时就能边说话边点击屏幕，而不是等整段思考写完才开始执行，以便获得接近实时的交互手感。

#### 验收标准

1. WHEN LLM 流式输出 `SAY: ...` 行（或非指令的普通口语文本）THEN System SHALL 在收到完整分句（标点或换行）时立即送入流式 TTS 播放并同步输出字幕，无需等待整轮生成结束
2. WHEN LLM 流式输出完整一行 `ACT: {...}` 指令 THEN System SHALL 在该行换行到达时立即解析并派发工具调用（支持 `host_screen`、`enable_screen_control`、`refresh_screen_controls`、`dispatch_background_task`、`check_background_task`、`cancel_background_task`，省略 `tool` 但包含 `action` 时默认路由至 `host_screen`），无需等待后续行输出完成
3. WHEN LLM 输出包含 Markdown 代码围栏、多余空白或单行非法 JSON THEN System SHALL 容错忽略非协议装饰或仅拒绝该非法行，不得导致整个通话会话崩溃
4. WHEN 同一轮输出包含连续多条 `ACT:` 指令 THEN System SHALL 按出现顺序依次派发给 `LiveVoiceCoordinator` / `LiveVoiceScreen` 串行队列执行

### 需求 3：`CascadedVoiceBrain` 与 Observe-Plan-Act 控屏闭环

**用户故事：** 作为使用火山引擎、Deepgram、自定义兼容或本地语音的 macOS 个人空间用户，我希望在 1v1 实时语音通话中开启“语音控屏”，让默认 LLM 看到我的屏幕和 AX 控件表并连续完成多步操作。

#### 验收标准

1. WHEN 用户在 `CascadedVoiceBrain` 会话中说话 THEN System SHALL 通过 `VoiceTurnController`（VAD + 流式 STT）将部分转写实时上报给 `LiveVoiceCoordinator.input(..., interim=true)`，并在转写终稿到达时携带精简历史、最新变化帧（仅保留最新 1 帧，不累积历史大图）和最新 `axList` 控件表调用流式 LLM
2. WHEN 本轮 LLM 调用了 `enable_screen_control`、`refresh_screen_controls` 或 `host_screen` 且工具返回正常完成结果 THEN System SHALL 自动将工具结果、最新屏幕帧与最新 `axList` 送入下一轮 Observe-Plan-Act 决策（受限于单次话轮最大步数上限，防止无限循环）
3. WHEN 某一步控屏触发高风险确认窗（`awaiting_user_confirmation_on_mac`）或用户急停/接管（`user_stopped` / `user_took_over`）THEN System SHALL 立即终止自主循环；若为确认窗，则立即口头提醒“请在屏幕上确认或取消”，严禁自动重试或接受口头放行
4. WHEN 用户在模型说话或执行控屏期间打断（VAD Barge-in、`cancel_turn` 或命中免模型急停词“停/停止/别动/stop”）THEN System SHALL 在 `< 200 ms` 内中止在途 LLM 流、取消在途 TTS 与未完成工具调用，并停止桌面动作
5. WHEN 默认 LLM 判定某项工作属于重型后台任务（文件/代码/网页检索/连接器等）并输出 `dispatch_background_task` THEN System SHALL 复用 `LiveVoiceCoordinator` 的异步后台 `pi-agent` 委派与空闲口播（`announceWhenIdle`），并在通话结束或每 10 分钟通过 `LiveVoiceDigestService` 静默回写记忆
6. WHEN 当前默认 LLM 不支持视觉输入 THEN System SHALL 在控屏开启时自动降级为“仅 AX 控件表（无截图）”模式并在系统提示中告知模型，保证原生 App / 浏览器控件仍可操作且不因传图报错中断通话

### 需求 4：模式路由、向后兼容与隐私边界

**用户故事：** 作为 OutcomeGo 用户，我希望在不配置 Gemini API Key 时默认就能用普通实时语音 + 默认 LLM 控屏，同时保留手动切换 Gemini Live、默认 LLM + 实时语音、或 Classic 经典模式的能力。

#### 验收标准

1. WHEN 个人空间已配置普通实时语音（STT + TTS 可用）且 `realtimeMode` 为 `"auto"`（无 Gemini Key 或 `localOnly=true`）或 `"cascaded"`，且服务端已接入默认 LLM 流式推理能力 THEN System SHALL 在 1v1 单聊（`bot_dm`）使用 `CascadedVoiceBrain` + `LiveVoiceCoordinator`，并在 macOS 客户端协商开放 `"screenControl"` 特性
2. WHEN 个人空间配置了 `geminiApiKey`、`!localOnly` 且 `realtimeMode` 为 `"auto"` 或 `"live"` THEN System SHALL 保持既有行为，优先使用 `GeminiLiveSession`
3. WHEN `realtimeMode` 为 `"classic"`，或处于群聊（`group`），或处于企业空间，或服务端未注入流式推理能力时 THEN System SHALL 严格保持既有 Classic 链路与拒绝控屏行为，不破坏任何既有测试与用户习惯
4. WHEN `localOnly: true`（纯本地语音）启用 `CascadedVoiceBrain` 时 THEN System SHALL 保证全部音频 STT/TTS 仅走本地托管服务，不发起任何云端语音 API 请求
5. WHEN 实时模式设为 `"cascaded"` 或在 `"auto"` 下使用级联模式且语音设置保存时 THEN System SHALL 校验所选 STT 与 TTS 路由已配置可用

### 需求 5：设置页与能力展示（`apps/desktop`）

**用户故事：** 作为桌面端用户，我希望在实时语音设置中清晰看到并切换实时语音模式（自动 / Gemini Live / 默认 LLM + 实时语音 / 经典），并在不配置 Gemini Key 时也能在通话栏看到“语音控屏”开关。

#### 验收标准

1. WHEN 个人空间服务端返回 `capabilities.screenControl === true`（无论后端是 Gemini Live 还是 Cascaded 默认 LLM）THEN 桌面端 macOS 通话栏 SHALL 正常显示“语音控屏”开关与状态提示
2. WHEN 用户打开实时语音设置页（个人空间、非旧版服务端）THEN System SHALL 展示实时语音模式选择器，包含 `Automatic`（自动）、`Gemini Live`（配置支持且非 `localOnly` 时）、`Default LLM + Voice`（默认 LLM + 实时语音）与 `Classic`（经典）选项
3. WHEN 企业空间打开设置页或通话栏 THEN System SHALL 继续完全隐藏屏幕控制与个人模型/语音模式设置

### 需求 6：隐私与安全不变量

**用户故事：** 作为本机屏幕控制用户，我希望级联模式与 Gemini Live 模式具备完全一致的安全闸门和隐私保护标准。

#### 验收标准

1. WHEN `CascadedVoiceBrain` 执行任何控屏动作 THEN System SHALL 全部经由 `LiveVoiceScreen → MachineRelay → ScreenController`，不得旁路总开关、`Esc×2`、鼠标接管检测与高风险确认窗
2. WHEN 写入服务端或 `apps/computer` 日志 THEN System SHALL 仅记录元数据（会话 ID、步数、延迟、状态码），绝不打印截图 base64、音频字节、用户输入正文或 `AXSecureTextField` 密码值

## 非功能需求

### 非功能需求 1：性能

1. WHEN 流式 LLM 输出首句 `SAY:` 文本 THEN System SHALL 在收到首句标点/换行后立即推送至 `WarmTtsPool` 合成播放，避免等待全量生成
2. WHEN 用户发出免模型急停词（“停/别动/stop”）THEN System SHALL 在 `< 200 ms` 内触发本地急停与在途流中止
3. WHEN 多轮连续控屏对话进行时 THEN System SHALL 将历史消息裁剪在有界预算内且每次推理最多附带 1 张最新屏幕帧，防止 Token 线性膨胀

### 非功能需求 2：可靠性

1. WHEN `CascadedVoiceBrain` 建连失败或默认 LLM 未配置/不可用 THEN System SHALL 自动回退至 Classic 经典语音链路并向客户端通知 `screenControl` 关闭，不得断开纯语音通话
2. WHEN 单步流式推理发生网络错误或超时 THEN System SHALL 结束当前话轮并向用户播报简短失败提示，保持通话存活可继续下一轮对话

### 非功能需求 3：可维护性

1. WHEN 扩展新的实时语音引擎 THEN System SHALL 统一实现 `RealtimeVoiceBrain` 接口，复用 `LiveVoiceCoordinator` 与 `LiveVoiceScreen`，不复制控屏编排逻辑
2. WHEN 排查级联控屏延迟或异常 THEN System SHALL 输出结构化元数据指标（`engine: "cascaded_llm"`、首句延迟、步数、工具结果状态与降级原因）

## 成功定义

- 个人空间 macOS 用户在未配置 Gemini API Key（如使用火山引擎、Deepgram、兼容接口或本地语音）时，可正常开启实时语音控屏并由默认 LLM 边说边操作屏幕
- 所有新增与既有契约测试、服务端测试、`apps/computer` 测试、桌面端测试及类型检查全部通过
- 既有 Gemini Live、Classic 语音、群聊语音、企业空间隔离与纯本地语音隐私约束零回归
