# 设计文档 - 全双工实时语音与实时语音控屏

状态：Draft
父设计：`specs/021-本机屏幕控制/design.md`
相关设计：`specs/002-实时语音对话/design.md`、`specs/002.2-本地语音对话与交互优化/design.md`

## 1. 概述

### 1.1 目标

- 将**普通实时语音对话**与**实时语音控屏**统一升级到以 **Gemini Live (`BidiGenerateContent`)** 为首发引擎的原生多模态全双工直连架构，彻底将 `pi-agent` 移出实时交互主路径。
- 完整实现三大核心协作机制：
  1. **按字符上限分预算的建连上下文预热**（身份/记忆 + 近期对话，`turnComplete: false`）；
  2. **`NON_BLOCKING` 后台异步委派 `pi-agent`**（不阻塞通话与控屏，完成时 `WHEN_IDLE` 口播或挂断回落文字聊天）；
  3. **通话结束与每 10 分钟静默消化写回 `pi-agent`**（工具层 + 投递层双保险杜绝二次回复）。
- 在实时语音控屏场景下，将 Spec 021 的变化门控帧流（≤ 1 fps）与新增的 **精简 AX 控件表（`axList`）** 直接送给 Gemini Live，并把 `host_screen` 工具调用直连 `MachineRelay → ScreenController`，完整保留所有安全闸门。

### 1.2 覆盖需求

- `requirements.md` 需求 1：统一全双工实时语音会话、字符上限上下文预热、Barge-in 与回退兼容
- `requirements.md` 需求 2：长会话压缩（`contextWindowCompression`）、续传（`sessionResumption`）与双向转写落库
- `requirements.md` 需求 3：`NON_BLOCKING` 后台异步委派 `pi-agent` 与 `WHEN_IDLE` 汇报 / 挂断回落
- `requirements.md` 需求 4：`voice-digest-silent` 静默消化与 10 分钟增量 checkpoint
- `requirements.md` 需求 5：实时语音控屏开关、≤ 1 fps 帧流保活、精简 AX 控件表与 `host_screen` 直调
- `requirements.md` 需求 6：免模型急停词、高频即时指令快路径与多通道安全仲裁
- `requirements.md` 需求 7：隐私白名单日志、密码框隔离与资源回收
- `requirements.md` 需求 8：阶段 3 `RealtimeVoiceBrain` 多供应商抽象
- `requirements.md` 非功能需求 1、2、3

### 1.3 技术约束

- **服务端（`apps/server`）**：Bun + TypeScript；现有语音会话位于 `apps/server/src/services/voice-service.ts`、`voice-session.ts`、`voice-turn-controller.ts`；现有 Gemini Live WebSocket 骨架位于 `apps/server/src/services/voice-providers/gemini.ts`；本机帧流与中继位于 `screen-frame-stream-service.ts`、`machine-service.ts`、`machine-relay.ts`。
- **桌面端（`apps/desktop`）**：Electron 43 + React + macOS 原生 Swift 辅助程序 `apps/desktop/native/screen-input.swift`；实时语音 UI 位于 `apps/desktop/src/renderer/hooks/use-live-voice.ts`；屏幕控制位于 `apps/desktop/src/main/host/screen/`。
- **机器人侧（`apps/computer`）**：Bun + pi-coding-agent 运行时；`apps/computer/src/runtime.ts`（`isDeliveryOwed` 约 123 行、`directTextReply` 约 687 行）与 `apps/computer/src/runtime/tools.ts`（改动需按 `AGENTS.md` 同步并重建远端 `computer` 容器）。
- **契约包（`packages/contracts`）**：`packages/contracts/src/voice.ts`、`packages/contracts/src/host-screen.ts`、`packages/contracts/src/service-protocol.ts`。
- **空间与安全约束**：
  - 实时语音控屏仅个人空间 macOS 开放，企业空间隐藏入口且服务端拒绝（`screen_space_unsupported`）。
  - 企业空间不开放个人 Gemini API Key 配置（遵守“企业空间只用 Hub 统一提供的模型”规则）。

## 2. 架构

### 2.1 系统结构

```mermaid
flowchart LR
  subgraph Client["客户端（macOS 桌面端 / 移动端）"]
    Mic["Opus 麦克风/扬声器 + AEC\nuse-live-voice.ts"]
    SC["macOS ScreenController\n+ screen-input.swift (含 axList)\n(Escx2 / 接管 / 高风险确认窗)"]
    FS["HostScreenFrameStream\n(像素差分, 控屏时 ≤1fps)"]
  end

  subgraph Server["OutcomeGo Server（apps/server）"]
    VSC["VoiceSessionConnection\noutcomego-voice.v1 WS"]
    Coord["LiveVoiceBrainCoordinator\n(上下文预热 / 急停词 / 异步任务 / 静默消化)"]
    GL["GeminiLiveSession\n(BidiGenerateContent WS\n压缩 + 续传 + 双向转写)"]
    SFS["ScreenFrameStreamService\n(内存最新帧缓存)"]
    MR["MachineRelay\n(双向中继 ~75ms)"]
  end

  subgraph Bg["后台深度执行与记忆（apps/computer）"]
    PiBg["异步后台 pi-agent\n(重任务: Shell/代码/插件/检索)"]
    PiDigest["静默消化 pi-agent\n(requestSource: voice-digest-silent\n仅记忆工具, 禁止发消息)"]
  end

  Mic <-->|"Opus 音频 + 控制消息"| VSC
  VSC <--> Coord
  Coord <-->|"16kHz PCM 上行 / 24kHz PCM 下行\n+ ≤1fps 帧 + AX 控件表"| GL
  FS -->|"screen-stream WS"| SFS
  SFS -->|"变化帧 (≤1fps)"| Coord
  Coord -->|"host_screen / axList / 急停"| MR
  MR <--> SC
  Coord -->|"NON_BLOCKING 重任务"| PiBg
  PiBg -->|"完成摘要 (WHEN_IDLE) / 挂断回落聊天"| Coord
  Coord -->|"挂断 / 每10分钟摘要"| PiDigest
```

### 2.2 模块职责

| 模块 | 位置 | 职责 | 输入 | 输出 |
| --- | --- | --- | --- | --- |
| 语音与协议契约 | `packages/contracts/src/voice.ts`、`service-protocol.ts` | 新增 `VoiceFeature: "screenControl"`、`realtimeMode: "auto" \| "live" \| "classic"`、控屏控制消息、`requestSource: "voice-digest-silent"` | 配置与协议消息 | 强类型校验结构 |
| 建连上下文构建器 | `apps/server/src/services/live-voice-context.ts`（新增） | 按字符预算上限组装 `systemInstruction`（≤ 3500 字）与 `clientContent.turns`（≤ 4500 字），裁剪超长代码块与工具噪声 | Bot 设定、记忆摘要、近期聊天消息 | 规范化 `LiveSeedContext` |
| 全双工实时引擎 | `apps/server/src/services/voice-providers/gemini-live-session.ts`（新增，复用 `gemini.ts` 常量） | 管理 Gemini Live `BidiGenerateContent` 全双工 WS：PCM 重采样（客户端 48k Opus ↔ 16k/24k PCM）、`setup`、历史预热、帧推流、双向转写、`NON_BLOCKING` 工具收发、`contextWindowCompression`、`sessionResumption` 无感重连 | 音频帧、屏幕帧、工具结果 | 下行音频帧、字幕、工具调用、连接事件 |
| 实时语音与控屏协调器 | `apps/server/src/services/live-voice-coordinator.ts`（新增） | 编排单次通话生命周期：路由 `host_screen` 到 `MachineRelay`、维护免模型急停与高频即时指令、派发异步后台 `pi-agent` 任务并在完成时按通话存活与否回传或回落文字聊天、触发 10 分钟/挂断静默消化 | 客户端音频/控制、Gemini 事件、帧流、后台结果 | 音频播放、中继调用、后台任务、静默消化任务 |
| 后台异步任务与静默消化 | `apps/computer/src/runtime.ts`、`runtime/tools.ts`、`apps/server/src/services/live-voice-digest.ts` | `apps/computer` 落地 `voice-digest-silent`（移除发消息与控屏工具、`isDeliveryOwed=false`）；服务端生成通话结构化摘要并做游标去重 | 通话转写与工具事件、后台任务指令 | 记忆更新（零用户回复）、异步任务结果摘要 |
| 原生精简 AX 控件表 | `apps/desktop/native/screen-input.swift`、`apps/desktop/src/main/host/screen/` | 新增 `axList` 命令导出当前窗口 ≤ 40 个可交互控件元数据（含 Electron/Chromium `AXWebArea`，跳过密码框值）；`ScreenController` 支持语音帧流保活与 `sync-frame` | 窗口/应用目标、帧几何 | 精简控件 JSON、桌面动作执行结果 |
| 桌面端通话栏控屏开关 | `apps/desktop/src/renderer/hooks/use-live-voice.ts`、通话 UI 组件 | 个人空间 macOS 通话栏显示“语音控屏”开关、实时状态胶囊与一键关闭 | 用户操作、服务端 `screen_control.state` | `screen_control.set`、本地帧流启停 |

### 2.3 关键流程

#### 2.3.1 建连上下文预热（按字符上限截断）

1. 客户端（桌面端或移动端）通过 `outcomego-voice.v1` 建立语音通话，服务端判断是否满足全双工条件（个人空间 + Gemini Key 可用 + `realtimeMode !== "classic"`）。
2. `live-voice-context.ts` 读取目标 Bot 的名称/描述/系统人设、精简记忆摘要与当前频道最近消息（从数据库按时间倒序取最多 30 条候选，跳过空消息与纯系统事件）：
   - **`systemInstruction` 预算 ≤ 3,500 字符**：
     - 身份与人设段落 ≤ `1,200` 字符（超出保留头部并加省略标记）；
     - 精简长期记忆摘要 ≤ `1,500` 字符；
     - 实时通话与工具行为约束 ≤ `800` 字符（口语简洁、重任务必须调用 `dispatch_background_task`、控屏开启时优先使用精简 AX 控件表与 Background 动作、绝不替用户口头确认高风险弹窗）。
   - **`clientContent.turns` 预算 ≤ 4,500 字符（最多 20 条）**：
     - 对每条候选消息先做噪声清洗：剥离工具原始 JSON/base64 图片（替换为 `[图片]`/`[文件]` 占位），压缩超过 120 字符的代码块为 `[代码片段已省略]`；单条净文本超过 `600` 字符时保留前 `400` 字符 + `…` + 后 `180` 字符；
     - 从最新消息往前累加，累计字符数将超 `4,500` 时停止，反转回时间正序拼装为 `turns`（`user` / `model` 交替合并相邻同角色消息）。
3. `GeminiLiveSession` 建立 WebSocket 后立即发送 `setup`（带 `systemInstruction`、`responseModalities: ["AUDIO"]`、`contextWindowCompression`、`sessionResumption`、`inputAudioTranscription`、`outputAudioTranscription`、`tools`）。
4. 收到 `setupComplete` 后，若有历史 `turns`，立刻发送 `{ clientContent: { turns, turnComplete: false } }`；随后才开启客户端音频流推送，并在首次连接时用一次极短问候提示或等用户直接开口。

#### 2.3.2 后台异步重任务委派（`NON_BLOCKING` + `WHEN_IDLE`）

1. 通话过程中（无论是否开启控屏），用户提出耗时或需要完整工具链的重任务（如“帮我把刚才那份日志拉下来分析原因，整理成 Markdown 发我”）。
2. Gemini Live 触发 `toolCall: { id, name: "dispatch_background_task", args: { goal, contextSummary } }`（该工具声明为 `behavior: "NON_BLOCKING"`，音频流完全不中断）。
3. `LiveVoiceBrainCoordinator` 收到调用后在 `< 50 ms` 内：
   - 生成 `taskId`，向现有后台 `Worker`/`ComputerRuntime` 提交异步任务（附带该频道 ID、Bot ID 及当前通话的简短上下文，且在语音通话期间抑制该任务直接往聊天刷中间噪音，只汇报关键节点/最终结果）；
   - 立即把 `{ accepted: true, taskId, status: "running", note: "已交由后台处理，完成后会通知你" }` 作为初始状态告知模型（或若该模型版本要求一次 `toolResponse` 完结该 `callId`，则立即回传 `accepted` 并将最终完成通知通过后续 `clientContent` / `WHEN_IDLE` 注入；具体按阶段 0 实测的模型协议行为固化）。
4. 后台 `pi-agent` 执行完毕后：
   - **通话仍在线**：协调器将结果提炼为 ≤ 400 字的口播摘要，注入 `GeminiLiveSession`（`scheduling: "WHEN_IDLE"`），模型在下一个说话空档自然口头告知用户，同时完整报告/产物文件已静默归档到聊天记录；
   - **通话已挂断**：直接由正常聊天链路将完整结果发送给用户，任务零丢失。

#### 2.3.3 静默回写消化（通话结束 + 每 10 分钟 checkpoint）

1. 通话期间，协调器在内存中维护有序的转写与动作时间线 `LiveTranscriptBuffer`（按轮次追加 `user` / `assistant` 转写文本 + 脱敏后的动作/后台任务事件，同时把用户与助手转写增量持久化为频道聊天消息）。
2. 当满足以下任一条件时触发 `LiveVoiceDigestService.flush(sessionId, { final: boolean })`：
   - 通话挂断或异常关闭（`final: true`）；
   - 通话持续运行每满 `10` 分钟且距上次 checkpoint 存在新增轮次（`final: false`）。
3. 消化流程：
   - 读取自上次 `lastDigestedCursor` 以来的新增记录，生成结构化摘要（≤ 2,000 字符：讨论主题、新获知的用户信息与偏好、已执行的本机操作、后台任务编号与状态、未完待办）；
   - 向 `apps/computer` 提交一个 `requestSource: "voice-digest-silent"` 轮次：
     - `isDeliveryOwed("voice-digest-silent")` 为 `false`；
     - `directTextReply` 强制为 `false`；
     - `RuntimeTools` 仅向该轮次注册 `RecallMemory` 与 `UpdateMemory`（移除 `SendToUser`、`ReactToMessage`、`HostScreen`、`Computer`、`Shell`、`Task` 等全部外发与执行工具）；
     - 轮次提示词声明“这是刚结束（或进行中）的实时语音通话摘要，用户已听过全部内容，请仅吸收上下文并按需更新记忆，不要回复用户”。
   - 成功后推进 `lastDigestedCursor`（防重复消化）。

#### 2.3.4 实时语音控屏（帧流 + 精简 AX 控件表 + 免模型急停）

1. 用户在个人空间 macOS 通话界面打开“语音控屏”开关：
   - 桌面端开启 `HostScreenFrameStream` 语音保活（`POST /v1/screen/voice-session`）并显示置顶提示条；
   - 服务端校验个人空间与设备状态后，给当前 `GeminiLiveSession` 附加视觉流与 `host_screen` 工具能力（若 Gemini Live 协议不支持中途动态改 `tools`，则在开启控屏时使用 `sessionResumption` 或平滑重连切换为带 `host_screen` 工具的会话，并在阶段 0 实测确认）。
2. **低频变化推帧 + 精简 AX 控件表**：
   - 服务端订阅 `ScreenFrameStreamService` 的该设备变化帧，按 `≤ 1 fps` 节流以 `realtimeInput.mediaChunks`（`image/jpeg`）发送给 Gemini Live（画面静止时 `0 fps`，不耗 token）；
   - 在开启控屏首帧及每次窗口变化/动作完成时，向桌面端拉取一次 `axList`（≤ 40 个可交互控件的精简 JSON，约 1–2 KB 文本），作为静默上下文注入给模型，让模型优先按 `ax_press` / `ax_focus` / `ax_insert_text`（Background 模式不抢鼠标）或控件中心坐标精准操作。
3. **免模型急停与高频即时指令**：
   - `inputAudioTranscription` 流式产出文本时，服务端实时运行 `matchEmergencyStopPhrase(text)`（“停”“停止”“别动”“stop”，总长 ≤ 6 字）：一旦命中，**不等模型回应**，立刻 `abort()` 在途 `HostScreen` 调用、向桌面发 `screen_control.stop`（释放按键 + 锁入 `stopped` 态）、切停当前 TTS/音频播放代次；
   - 对确定性高频短指令（“往下滚”“往上滚”“撤销”“回车”“返回上一页”），可选在转写终稿命中时经本地快路径直接调 `MachineRelay`（`~75–150 ms`），并以 `SILENT` 状态注回 Gemini Live 避免模型重复执行。
4. **安全闸门不可旁路**：
   - Gemini Live 发出的所有 `host_screen` 调用全部经由 `MachineRelay → ScreenController`，完整接受总开关、`Esc×2`、鼠标接管（`user_took_over`）与高风险确认窗（`send`/`delete`/`payment`/`credentials`）约束；
   - 触发确认窗时，协调器立刻把 `{ status: "awaiting_user_confirmation_on_mac", category }` 告知模型，由模型口头提醒用户在屏幕上点确认或取消，**严禁接受口头“确认”放行**。

## 3. 组件和接口

### 3.1 核心组件

覆盖需求：1–8

- **`RealtimeVoiceBrain` 统一接口**（`apps/server/src/services/realtime-voice-brain.ts`）：抽象建连、上下文预热、音频双向流、可选视觉帧推流、工具调用回调、中断、静默上下文注入与连接续传，阶段 1–2 由 `GeminiLiveSession` 实现，阶段 3 可扩展 OpenAI Realtime / Hub 网关。
- **`LiveVoiceContextBuilder`**（`apps/server/src/services/live-voice-context.ts`）：确定性字符预算裁剪器（`3500 + 4500`），附带完整单元测试。
- **`LiveVoiceDigestService`**（`apps/server/src/services/live-voice-digest.ts`）：维护每通话游标、10 分钟定时 checkpoint 与挂断最终静默消化投递。
- **`CompactAxList`（`screen-input.swift` `axList` 命令）**：广度优先遍历当前前台（或指定）窗口的可交互元素（`AXButton`、`AXLink`、`AXTextField`、`AXTextArea`、`AXSearchField`、`AXComboBox`、`AXCheckBox`、`AXPopUpButton`、`AXTab`、`AXMenuItem`），自动复用已修复的 `ensureEnhancedAccessibility`，过滤屏幕外/零宽高元素，最多输出 `40` 条并按屏幕位置排序，对 `AXSecureTextField` 仅标 `secure: true` 绝不读值。

### 3.2 数据结构

覆盖需求：1、2、3、4、5、6、7

#### 3.2.1 上下文预热预算常量（`LIVE_CONTEXT_BUDGET`）

| 预算项 | 默认上限 | 裁剪规则 |
| --- | --- | --- |
| `systemInstruction` 总上限 | `3,500` 字符 | 身份/人设 ≤ `1,200` + 长期记忆摘要 ≤ `1,500` + 实时/控屏规范 ≤ `800` |
| `clientContent.turns` 总上限 | `4,500` 字符 | 最多最近 `20` 条；从最新往前累加至达上限；单条超 `600` 字符保留前 `400` + `…` + 后 `180` |
| 代码块与媒体清洗 | 单块 ≤ `120` 字符 | 超长代码块缩略为 `[代码片段已省略]`，图片/附件转为 `[图片]`/`[文件]`，不传 base64 |
| `axList` 控件上限 | `40` 条 | 单条标题截断至 `60` 字符，不含 `AXValue` |

#### 3.2.2 契约扩展（`packages/contracts/src/voice.ts` & `service-protocol.ts`）

| 扩展项 | 类型 / 值 | 说明 |
| --- | --- | --- |
| `VoiceFeature` | 新增 `"screenControl"` | 协商实时语音控屏能力，企业空间不回传 |
| `VoiceRealtimeMode` | `"auto" \| "live" \| "classic"` | 语音设置项，默认 `"auto"`（个人空间有 Gemini Key 即优先全双工） |
| 控制消息（C→S） | `{ type: "screen_control.set", enabled: boolean, machineId?: string, instantCommands?: boolean }` | 通话中动态开关语音控屏 |
| 控制消息（S→C） | `{ type: "screen_control.state", enabled: boolean, state: "off" \| "active" \| "stopped" \| "degraded", machineId?: string, reasonCode?: string }` | 同步控屏状态与急停/降级原因码 |
| 控制消息（S→C） | `{ type: "voice.background_task", taskId: string, status: "running" \| "completed" \| "failed", summary?: string }` | 向客户端展示后台异步 `pi-agent` 任务胶囊状态 |
| `ComputerTurnRequest.requestSource` | 新增 `"voice-digest-silent"` | 标识静默记忆消化轮次，禁用外发工具与回复催促 |

#### 3.2.3 Gemini Live 注册工具清单

| 工具名 | 行为模式 | 可用时机 | 说明 |
| --- | --- | --- | --- |
| `dispatch_background_task` | `NON_BLOCKING` | 普通语音 & 控屏 | 将复杂工作异步甩给后台 `pi-agent`，不阻塞实时对话 |
| `check_background_task` | `NON_BLOCKING` | 普通语音 & 控屏 | 查询已派发后台任务进度 |
| `cancel_background_task` | `NON_BLOCKING` | 普通语音 & 控屏 | 取消正在运行的后台任务 |
| `host_screen` | `NON_BLOCKING` | 仅个人空间开启控屏时 | 执行单步/短步 `HostScreen`（优先 `ax_press`/`ax_focus`/`ax_insert_text`，支持 `click`/`type`/`key`/`scroll`/`drag`） |
| `refresh_screen_controls` | `NON_BLOCKING` | 仅个人空间开启控屏时 | 主动拉取一帧最新画面与当前窗口精简 AX 控件表 |

### 3.3 接口契约

覆盖需求：1、3、4、5、6

#### 3.3.1 桌面端本地桥接新增路由

- `POST /v1/screen/voice-session`：
  - 输入：`{ voiceSessionId: string, action: "start" | "stop" | "emergency_stop" }`
  - 行为：`start` 开启帧流语音保活与提示条；`stop` 释放保活并停流；`emergency_stop` 立即调用 `ScreenController.stop("user_stopped")` 并释放全部按键。
- `POST /v1/screen/sync-frame`：
  - 输入：`{ botId: string, frameSeq: number, display: number, width: number, height: number }`
  - 行为：校验期间未发生 `user_took_over` / `display_changed`，将帧流最新几何写入该 `botId` 的参考帧；过期则返回 `409 frame_stale`。
- `POST /v1/screen/ax-list`：
  - 输入：`{ app?: string, bundleId?: string, pid?: number, maxItems?: number }`（`maxItems` 默认 40，上限 40）
  - 输出：`{ appName, bundleId, pid, frame: { width, height }, items: Array<{ idx, role, title?, identifier?, x, y, width, height, secure }> }`

#### 3.3.2 `GeminiLiveSession` 核心协议配置

- Endpoint：`wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent`（复用 `voice-providers/gemini.ts` 认证头 `x-goog-api-key`）
- 音频格式桥接：客户端 `outcomego-voice.v1` 保持现有 48kHz Opus 上行 / 24kHz Opus 下行不变；服务端使用已有 `NativeOpusCodec` + 轻量重采样转换为 Gemini Live 要求的 `audio/pcm;rate=16000` 上行与 `24000 Hz PCM` 下行，**零客户端音频协议改动**。
- 长会话开关：`contextWindowCompression: { slidingWindow: { targetTokens: ... } }`、`sessionResumption: { handle?: lastHandle }`、`inputAudioTranscription: {}`、`outputAudioTranscription: {}`。

## 4. 数据与状态模型

### 4.1 数据关系

- `VoiceSession`（现有表）记录实时通话会话；每条通话在服务端内存关联一个 `LiveVoiceBrainCoordinator`（含 `sessionResumptionHandle`、`LiveTranscriptBuffer`、`lastDigestedCursor`、绑定 `machineId` 及在途 `backgroundTaskIds`）。
- 后台异步 `pi-agent` 任务复用现有 Bot Turn / Worker 执行体系，与语音连接生命周期解耦。

### 4.2 控屏状态流转

| 状态 | 含义 | 进入条件 | 退出条件 |
| --- | --- | --- | --- |
| `off` | 纯全双工实时语音（默认） | 建连默认态；用户关闭控屏；通话结束 | 个人空间 macOS 点击开启控屏且权限校验通过 → `active` |
| `active` | 帧流 ≤ 1 fps + AX 控件表 + `host_screen` 可用 | 开启控屏且帧流就绪 | 帧流断线 > 3s → `degraded`；语音喊停/`Esc×2`/提示条停止 → `stopped`；关闭/挂断 → `off` |
| `degraded` | 帧流暂断，按需走中继单帧截图继续控屏 | `active` 期间帧流 WS 断线 | 帧流重连 → `active`；急停 → `stopped`；关闭/挂断 → `off` |
| `stopped` | 急停锁定态，拒绝全部控屏动作但保持纯语音对话 | 语音急停词、`Esc×2`、提示条点击“停止” | 用户在 Mac 顶部提示条或设置页点“恢复” → `active`；关闭/挂断 → `off` |

## 5. 错误处理

### 5.1 错误类型

- `live_brain_unavailable`：Gemini Live 建连失败或密钥无效 → 自动回退经典链路（Spec 002）并记录元数据告警。
- `live_session_resuming`：上游 WS 10 分钟轮换触发后台续传 → 期间短暂缓冲音频并无缝切换，对用户无感知；续传失败才提示重连。
- `screen_space_unsupported` / `screen_off` / `permission_missing`：仅拒绝/关闭控屏，**绝不断开纯语音通话**。
- `user_stopped` / `user_took_over` / `confirmation_cancelled` / `confirmation_timeout`：如实回传给 Gemini Live，模型口头告知用户，禁止自动重试或绕过确认。
- `voice_digest_failed`：静默消化轮次失败 → 按指数退避重试最多 2 次，仍失败时保留摘要在本地队列并记录元数据错误（不向用户发异常回复）。

## 6. 正确性属性

### 6.1 属性 1：静默消化零外发不变量

*对于任何* `requestSource === "voice-digest-silent"` 的 `pi-agent` 轮次，系统绝不向用户频道发送任何消息或表情回应，且工具目录中不存在 `SendToUser`、`ReactToMessage`、`HostScreen` 或 `Computer`。

**验证需求：** 需求 4.1、4.2、4.3

### 6.2 属性 2：上下文预热不抢答与预算有界不变量

*对于任何*长度的机器人人设、记忆与频道历史，建连注入的 `systemInstruction` 总长严格 `≤ 3,500` 字符、`clientContent.turns` 总长严格 `≤ 4,500` 字符、且固定 `turnComplete: false`，绝不触发旧消息抢答或爆 128k 窗口。

**验证需求：** 需求 1.2

### 6.3 属性 3：安全闸门与急停优先不变量

*对于任何*由 Gemini Live 或免模型快路径触发的本机屏幕动作，均必须经过桌面端 `ScreenController`（总开关、企业空间拒绝、`Esc×2`、鼠标接管、高风险确认窗不可语音绕过）；一旦触发语音急停词或挂断，必须在中止动作的同时调用 `releaseAll()` 释放全部按键并停止帧流。

**验证需求：** 需求 5.1、5.2、需求 6.1、6.3、6.4、需求 7.3

### 6.4 属性 4：隐私零泄露不变量

*对于任何*实时语音与控屏轮次，日志与 `axList` 输出均不含截图 base64、音频字节、输入正文与 `AXSecureTextField` 密码值。

**验证需求：** 需求 5.3、需求 7.1、7.2

## 7. 测试策略

### 7.1 单元测试

- `apps/server/test/live-voice-context.test.ts`：覆盖 `3500 / 4500` 字符截断、单条 600 字头尾保留、超长代码块与 base64 清洗、相邻同角色合并与 `turnComplete: false`。
- `apps/server/test/gemini-live-session.test.ts`：用本地 Mock WebSocket 服务器覆盖 `setup` 字段、预热历史发送顺序、音频重采样双向流、`NON_BLOCKING` `toolCall`/`toolResponse(WHEN_IDLE)`、`goAway` 触发 `sessionResumption` 无感重连、建连失败回退经典链路。
- `apps/server/test/live-voice-coordinator.test.ts`：覆盖普通语音与控屏双模式、异步 `pi-agent` 委派与挂断回落文字聊天、10 分钟 checkpoint 与挂断静默消化去重、免模型急停词与即时指令、高风险确认期间口头“确认”不放行、企业空间拒绝。
- `apps/computer/test/runtime/voice-digest-silent.test.ts`：断言 `voice-digest-silent` 工具目录不含 `SendToUser`/`HostScreen`/`Shell`、`isDeliveryOwed === false`、`directTextReply === false`，且 `UpdateMemory` 正常执行并零消息外发。
- `apps/desktop/test/host/screen-ax-list.test.ts` & `screen-controller.test.ts`：覆盖 `axList` 上限 40 条、密码框零泄露、语音帧流保活与 `sync-frame` 过期返回 `frame_stale`。

### 7.2 真机端到端验收

1. **普通实时语音**：验证带人设与近期对话开场、亚秒级开口、随时打断、后台异步甩重任务给 `pi-agent` 并继续聊、完成后自然插空口播、挂断后确认机器人已记住通话要点且**没有**多发任何二次回复。
2. **实时语音控屏**：验证个人空间 macOS 通话一键开启控屏、原生 App / Electron / Edge 网页的 `axList` + Background 精准操作、语音喊“停” `< 200 ms` 中止、高风险确认窗弹出后口说“确认”不绕过、10 分钟以上长会话压缩与续传不断线。

### 7.3 验证映射

| 需求 | 设计章节 | 验证方式 |
| --- | --- | --- |
| 需求 1 | §2.3.1、§3.2.1、§3.3.2 | `live-voice-context` + `gemini-live-session` 单测 + 真机普通语音实测 |
| 需求 2 | §2.3.1、§3.3.2 | Mock WS `goAway`/续传单测 + 10 分钟真机稳定性实测 |
| 需求 3 | §2.3.2、§3.2.3 | `live-voice-coordinator` 异步委派与挂断回落单测 + 真机实测 |
| 需求 4 | §2.3.3、§6.1 | `voice-digest-silent` 单测（零外发断言）+ 真机挂断验证 |
| 需求 5 | §2.3.4、§3.1、§3.3.1 | `axList`/`sync-frame` 单测 + 真机 Electron/Edge 控屏实测 |
| 需求 6 | §2.3.4、§4.2、§6.3 | 急停词/即时指令/确认窗单测 + 真机口喊“停”与确认窗实测 |
| 需求 7 | §3.1、§6.4 | 隐私日志断言测试 + `axList` 密码框真机复验 |
| 需求 8 | §3.1 | 接口契约走查与阶段 3 适配器单测 |

## 8. 风险与待确认项

### 8.1 风险

- **Gemini Live 具体模型版本的工具与调度支持差异**：不同 Gemini Live 模型版本对 `NON_BLOCKING`、`scheduling: "WHEN_IDLE"`、动态修改 `tools`、以及视频帧与工具调用混用存在细微差异。缓解：阶段 0（任务 0.1）先用真实 Gemini API Key 跑通最小协议冒烟脚本，锁定经过实测验证的模型 ID 与精确报文格式，再进入阶段 1 编码。
- **中途开启控屏是否需要重建上游会话**：Gemini Live `setup` 只允许在建连首包声明 `tools`。缓解：默认在个人空间 macOS 建连时即声明 `host_screen` 工具但在 `systemInstruction` 明确“控屏未开启前禁止调用”（同时服务端硬拒绝），或者在用户点开控屏开关时携带 `sessionResumption` 句柄平滑重建会话——由任务 0.1 实测选出最稳方案。
- **扬声器回声误触发语音急停**：免提时模型播报可能被麦克风回采。缓解：开启 AEC，在模型提示词中避免复述孤立急停词，并在模型正在发声期间收紧免模型急停词匹配条件。
- **后台 `pi-agent` 与实时大脑的记忆竞态**：通话中途若后台 `pi-agent` 也在写记忆，可能与 10 分钟 checkpoint 并发。缓解：复用现有的记忆串行写锁，checkpoint 摘要仅增量传递新增轮次。

### 8.2 待确认项（任务 0.1 实测敲定）

1. 当前可用 Gemini Live 模型 ID（例如 `gemini-2.5-flash-native-audio-preview` 或最新官方 Live 模型）对 `clientContent(turnComplete: false)`、`NON_BLOCKING` + `WHEN_IDLE`、`contextWindowCompression`、`sessionResumption` 及中文双向转写的实测行为。
2. 个人空间默认 `voice` 音色映射（沿用 `packages/contracts/src/voice.ts` 现有 `GEMINI_VOICE_NAMES`）。
