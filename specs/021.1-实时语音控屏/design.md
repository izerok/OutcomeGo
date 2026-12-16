# 设计文档 - 实时语音控屏（Live Screen Control）

状态：Draft
父设计：`specs/021-本机屏幕控制/design.md`
相关设计：`specs/002-实时语音对话/design.md`、`specs/002.2-本地语音对话与交互优化/design.md`

## 1. 概述

### 1.1 目标

- 复用现有 `outcomego-voice.v1` 全双工语音通道（Spec 002 系列）与 `HostScreen` / `ScreenFrameStreamService`（Spec 021），在不新建平行传输体系的前提下实现实时语音控屏。
- 用“双路径执行引擎”（免模型即时指令快路径 + 缓存帧视觉规划流式路径）显著压缩端到端操作延迟，并把语音急停/插话（Barge-in）直接连到桌面端 `ScreenController`。
- 为阶段 3 原生多模态实时模型（Gemini Live / OpenAI Realtime）预留干净的 `LiveScreenBrain` 适配边界，默认架构不强绑定任何单一供应商。
- 严格继承 Spec 021 的个人空间边界、隐私脱敏与安全闸门，确保任何语音路径都不能绕过本机确认窗与急停机制。

### 1.2 覆盖需求

- `requirements.md` 需求 1：会话启用、协议协商、企业空间拒绝与生命周期联动
- `requirements.md` 需求 2：缓存最新帧直连、坐标几何同步与 Background 优先规划
- `requirements.md` 需求 3：免模型即时语音指令快路径与安全边界
- `requirements.md` 需求 4：语音急停（`partial transcript`）、Barge-in 中止与多通道安全仲裁
- `requirements.md` 需求 5：流式动作执行与 `voice-narration.ts` 播报集成
- `requirements.md` 需求 6：隐私日志白名单、播报器隔离与资源清理
- `requirements.md` 需求 7：阶段 3 可选原生多模态实时模型直连与优雅降级
- `requirements.md` 非功能需求 1、2、3

### 1.3 技术约束

- **服务端（`apps/server`）**：Bun + TypeScript；语音会话位于 `apps/server/src/services/voice-service.ts`、`voice-session.ts`、`voice-turn-controller.ts`；帧流服务位于 `apps/server/src/services/screen-frame-stream-service.ts`；设备中继位于 `apps/server/src/services/machine-service.ts` 与 `machine-relay.ts`。
- **桌面端（`apps/desktop`）**：Electron 43 + React + macOS 原生 Swift 辅助程序 `apps/desktop/native/screen-input.swift`；实时语音 UI 与音频管线位于 `apps/desktop/src/renderer/hooks/use-live-voice.ts`、`live-voice-transport.ts`、`live-voice-audio.ts`；本机屏幕控制位于 `apps/desktop/src/main/host/screen/`。
- **机器人侧（`apps/computer`）**：Bun + pi-coding-agent 运行时；工具与播报位于 `apps/computer/src/runtime/tools.ts`、`voice-narration.ts`、`voice-stream.ts`、`host-screen-privacy.ts`（改动需按 `AGENTS.md` 同步并重建远端 `computer` 容器）。
- **契约包（`packages/contracts`）**：Effect Schema；语音协议位于 `packages/contracts/src/voice.ts`，屏幕工具位于 `packages/contracts/src/host-screen.ts`。
- **空间策略**：仅个人空间开放；企业空间（`isEnterpriseMode()` / `isEnterpriseSpace()`）在前端隐藏开关、服务端返回 `screen_space_unsupported`。

## 2. 架构

### 2.1 系统结构

```mermaid
flowchart LR
  subgraph Mac["用户 Mac（apps/desktop）"]
    Mic["麦克风 / 扬声器\nuse-live-voice.ts"]
    SC["ScreenController\n+ screen-input.swift\n(Drive / Background / Escx2 / 确认窗)"]
    FS["HostScreenFrameStream\n(1280px 像素差分 ≤2fps)"]
  end

  subgraph Server["OutcomeGo Server（apps/server）"]
    VS["VoiceService + VoiceTurnController\n(Silero VAD / 流式 STT / Barge-in / TTS)"]
    LSC["LiveScreenVoiceCoordinator\n(会话绑定 / 急停词 / 即时指令 / 仲裁)"]
    SFS["ScreenFrameStreamService\n(内存最新帧缓存)"]
    MR["MachineRelay\n(双向控制中继)"]
  end

  subgraph Brain["规划与执行层"]
    Fast["免模型即时指令路由\n(~75-150ms)"]
    Comp["Computer Runtime（apps/computer）\n缓存帧视觉规划 + 流式动作 + voice-narration"]
    RT["阶段 3 可选：Realtime Multimodal Adapter\n(Gemini Live / OpenAI Realtime WS)"]
  end

  Mic <-->|"outcomego-voice.v1 WS\n(Opus 音频 + JSON 控制)"| VS
  FS -->|"screen-stream WS"| SFS
  VS <--> LSC
  LSC -->|"读取最新帧 (<1ms)"| SFS
  LSC -->|"快路径直发 / 急停 abort"| MR
  LSC -->|"常规指令 + 缓存帧"| Comp
  LSC -.->|"阶段 3 可选引擎"| RT
  Comp -->|"HostScreen 调用"| MR
  RT -.->|"HostScreen 工具调用"| MR
  MR <-->|"长轮询桥接"| SC
```

### 2.2 模块职责

| 模块 | 位置 | 职责 | 输入 | 输出 |
| --- | --- | --- | --- | --- |
| 语音协议契约扩展 | `packages/contracts/src/voice.ts` | 新增 `screenControl` 特性、控屏切换/状态控制消息与错误码 | 客户端/服务端消息 | 强类型校验结构 |
| 桌面端实时语音控屏控制 | `apps/desktop/src/renderer/hooks/use-live-voice.ts`、`apps/desktop/src/main/index.ts`、`apps/desktop/src/main/host/screen/controller.ts` | 通话界面控屏开关、绑定 `machineId`、随控屏开关启停 `HostScreenFrameStream`、接收语音会话急停与同步 `stopped/takeover` 状态 | 用户点击、IPC、桥接调用 | 控制消息、帧流、提示条/确认窗状态 |
| 服务端实时语音控屏协调器 | `apps/server/src/services/live-screen-voice.ts`（新增） | 管理语音会话与 `machineId` 绑定；监听 `onPartialTranscript` 急停词、`onBargeIn` 中止；执行免模型即时指令匹配；读取 `ScreenFrameStreamService` 最新帧并注入视觉规划；转发桌面 `stopped/off` 状态回语音端 | 转写流、Barge-in、最新帧、设备状态 | `MachineRelay` 动作/中止、规划请求、TTS 短播报、控制事件 |
| 即时指令解析器 | `apps/server/src/services/live-screen-instant-commands.ts`（新增） | 确定性白名单规则匹配中英文高频短指令（滚动/撤销/回车/返回/停止），严格排斥复合句 | 归一化转写文本 | `InstantScreenCommand \| null` |
| 缓存帧注入与流式规划 | `apps/computer/src/runtime/`（`tools.ts`、`voice-narration.ts`、`live-screen-turn.ts`） | 接收服务端随语音轮次下发的缓存最新帧并同步到桌面帧几何；支持逐步流式派发 `HostScreen` 动作；补齐 `voice-narration.ts` 的 `HostScreen` 标签 | 语音文本 + 缓存帧 + `machineId` | 逐步 `HostScreen` 调用、流式口播文本 |
| 阶段 3 原生多模态适配器 | `apps/server/src/services/live-screen-realtime-brain.ts`（新增） | 实现 `LiveScreenBrain` 接口，桥接 Gemini Live / OpenAI Realtime WebSocket（音频流 + 1 fps 屏幕帧 + 工具调用） | PCM/Opus 音频 + JPEG 帧 | 实时语音音频 + `HostScreen` 工具调用 |

### 2.3 关键流程

#### 2.3.1 开启语音控屏与帧流预热

1. 个人空间 macOS 桌面端建立语音会话并在 `hello.features` 中声明 `"screenControl"`（若本机总开关未开或非个人空间则不声明，或前端置灰引导）。
2. 用户在通话栏点击“开启控屏”，桌面端主进程校验开关与权限通过后，先触发 `ScreenController.setVoiceStreamKeepAlive(sessionId, true)` 启动 `HostScreenFrameStream` 推送首帧，同时通过语音 WS 发送 `{ type: "screen_control.set", enabled: true, machineId }`。
3. 服务端 `LiveScreenVoiceCoordinator` 校验非企业空间、设备在线且 `screenEnabled === true`，回复 `{ type: "screen_control.state", enabled: true, state: "active", machineId }`。
4. 桌面端收到确认后展示置顶提示条（提示“语音控屏进行中 · 连按两次 Esc 或说‘停’可立即中止”）。

#### 2.3.2 语音急停（Partial Transcript）与 Barge-in 中止

1. 机器人正在执行 `HostScreen` 动作（即时指令或规划轮次）时，服务端持有当前在途调用的 `AbortController`。
2. **急停词路径**：`VoiceTurnController.onPartialTranscript` 每收到增量转写，调用 `matchEmergencyStopPhrase(text)`（精确/尾部匹配“停”“停止”“别动”“停一下”“stop”且总字数 ≤ 6 字，降低正文误触）。一旦命中：
   - 立即 `abort()` 服务端在途规划与 `MachineRelay` 调用；
   - 向桌面端发 `screen_control.stop`（等价于 `ScreenController.stop("user_stopped")`，释放按键并锁入 `stopped` 态）；
   - 调用 `connection.stopOutputGeneration()` 停掉当前 TTS，播报极短确认“已停止”。
3. **Barge-in 路径**：`VoiceTurnController.onBargeIn` 触发时，立即取消当前未执行完的规划轮次与后续排队动作，保留当前屏幕会话活跃以便紧接着执行用户的新指令。

#### 2.3.3 免模型即时指令快路径 vs 缓存帧视觉规划路径

1. `VoiceTurnController.onAcceptTranscript` 收到终稿 `text`：
   - 若控屏未开启，完全走原有 Spec 002 纯语音对话流程。
   - 若桌面端处于 `stopped` 态，直接语音回复“屏幕控制已暂停，请在屏幕顶部点击恢复后再试”。
2. 若启用了免模型即时指令且 `parseInstantScreenCommand(text)` 命中（例如“往下滚”“往上滚一点”“撤销”“回车”“返回”）：
   - 直接经 `MachineRelay` 调用绑定 Mac 的 `HostScreen`（无坐标依赖动作直接执行，无需等待大模型）；
   - 若触发高风险确认（如回车落在发送框），保持正常确认窗等待并语音提示“请在屏幕上确认或取消”；
   - 完成后播报极短反馈（可配置静默/简短播报，如“已向下滚动”）。
3. 未命中即时指令（常规视觉操控）：
   - 协调器从 `ScreenFrameStreamService.latestFrameJson(machineId)` 读取最新帧；若帧龄 ≤ 3000 ms，则将该帧（及 `display`、`width`、`height`、`capturedAt`）直接附带进语音轮次上下文，并通知桌面端将该帧几何注册为当前 `botId` 的有效参考帧（解决未调 `screenshot` 直接坐标点击时的 `screenshot_required`）；
   - 若无有效缓存帧，则先发一次 `screenshot` 取最新帧；
   - 机器人运行时以“低延迟控屏模式”执行规划：优先 Background Accessibility 动作，每完成一步即按需短播报，遇需用户决策或高风险确认时直接开口询问。

## 3. 组件和接口

### 3.1 核心组件

覆盖需求：1、2、3、4、5、6、7

- **`LiveScreenVoiceCoordinator`**（服务端）：每个开启控屏的语音会话对应一个协调器实例，负责状态机、急停仲裁、即时指令分发、缓存帧注入与分阶段耗时打点。
- **`LiveScreenBrain` 抽象接口**（服务端/运行时边界）：统一封装“输入（音频/转写 + 最新屏幕帧）→ 输出（流式语音回复 + 屏幕动作回调）”，阶段 1–2 的默认实现为 `SttPlannerTtsBrain`，阶段 3 的可选实现为 `RealtimeMultimodalBrain`。
- **`ScreenController` 语音会话保活与参考帧同步**（桌面端）：扩展现有 `ScreenController`，新增 `setVoiceKeepAlive(active)`（通话控屏期间保持帧流不因 30 秒无工具调用而停流）与 `syncFrameGeometryFromStream(botId, frameMeta)`（让缓存帧的坐标几何可直接用于后续坐标动作，同时保持 `display_changed` / `user_took_over` 失效保护）。

### 3.2 数据结构

覆盖需求：1、2、3、6

#### 3.2.1 `VoiceFeature` 与控制消息扩展（`packages/contracts/src/voice.ts`）

| 字段/消息 | 方向 | 说明 | 约束 |
| --- | --- | --- | --- |
| `VoiceFeature` 新增 `"screenControl"` | 双向协商 | `hello.features` 与 `ready.features` 协商是否支持语音控屏 | 企业空间服务端不回传该特性 |
| `{ type: "screen_control.set", enabled: boolean, machineId?: string, instantCommands?: boolean }` | 客户端 → 服务端 | 开启或关闭当前语音会话的本机控屏 | 仅个人空间 macOS 可开启 |
| `{ type: "screen_control.state", enabled: boolean, state: "off" \| "active" \| "stopped" \| "degraded", machineId?: string, reasonCode?: string }` | 服务端 → 客户端 | 同步控屏状态（如帧流降级、用户按 `Esc×2` 停止、设备离线） | 仅含枚举状态与原因码 |
| `{ type: "screen_control.action", turnId: string, phase: "started" \| "completed" \| "aborted" \| "awaiting_confirmation", route: "instant" \| "planner" \| "realtime", action: string, reasonCode?: string }` | 服务端 → 客户端 | 用于通话界面展示轻量化操作胶囊状态（不含敏感参数） | 仅白名单字段 |

#### 3.2.2 免模型即时指令定义（`InstantScreenCommand`）

| 指令类别 | 中文/英文示例触发词 | 映射的 `HostScreen` 动作 | 说明 |
| --- | --- | --- | --- |
| `stop` | 停、停止、别动、停一下、stop | 立即触发 `ScreenController.stop("user_stopped")` | 同时在 `partial transcript` 生效 |
| `scroll_down` | 往下滚、向下滚动、下翻、scroll down | `{ action: "scroll", dy: 5 }`（不带坐标，在当前指针处滚动） | 支持“多滚一点”映射更大步长 |
| `scroll_up` | 往上滚、向上滚动、上翻、scroll up | `{ action: "scroll", dy: -5 }` | 同上 |
| `undo` | 撤销、撤回一步、undo | `{ action: "key", key: "meta+z" }` | 仅精准短句匹配 |
| `enter` | 回车、确认输入、press enter | `{ action: "key", key: "Return" }` | 仍经过 `risk-guard` 校验 |
| `back` | 返回上一页、后退、go back | `{ action: "key", key: "meta+[" }` | 浏览器与常见桌面 App 通用 |

#### 3.2.3 分阶段延迟观测元数据（`LiveScreenTurnMetrics`）

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `sessionId` | `string` | 是 | 语音会话 ID |
| `turnId` | `string` | 是 | 当前语音轮次 ID |
| `machineId` | `string` | 是 | 绑定的 Mac 设备 ID |
| `route` | `"instant" \| "planner" \| "realtime"` | 是 | 实际命中的执行路径 |
| `frameSource` | `"cache" \| "relay_shot" \| "none"` | 是 | 画面来源（是否命中帧流缓存） |
| `frameAgeMs` | `number \| null` | 否 | 缓存帧年龄（毫秒） |
| `vadEndToActionMs` | `number \| null` | 否 | 说话结束到首个动作开始耗时 |
| `actionDurationMs` | `number \| null` | 否 | 桌面动作执行耗时 |
| `vadEndToFirstAudioMs` | `number \| null` | 否 | 说话结束到首帧 TTS 发出耗时 |
| `result` | `"ok" \| "aborted" \| "error"` | 是 | 轮次结果 |
| `reasonCode` | `string \| undefined` | 否 | 白名单原因码（绝不含正文/图片） |

### 3.3 接口契约

覆盖需求：1、2、3、4、7

#### 3.3.1 桌面端本地桥接新增语音控屏生命周期路由

- **类型**：HTTP（复用现有本机中继桥接 `/api/v0/internal/machines/:id/bridge/v1/...`）
- **路径**：
  - `POST /v1/screen/voice-session`：通知桌面端开启/关闭某个 `voiceSessionId` 的帧流保活、或在语音急停时触发 `ScreenController.stop("user_stopped")`
  - `POST /v1/screen/sync-frame`：将服务端刚消费的缓存帧元数据（`botId`、`frameSeq`、`display`、`width`、`height`）与桌面端当前帧流校验对齐，避免无前置 `screenshot` 调用时被 `screenshot_required` 误拒（若桌面端期间发生 `user_took_over` 或 `display_changed`，桌面端拒绝同步并返回 `frame_stale`，服务端回退重截）
- **错误**：`screen_off`、`screen_space_unsupported`、`user_stopped`、`frame_stale`、`permission_missing`

#### 3.3.2 `LiveScreenBrain` 统一接口（阶段 1–3 共用）

- **类型**：TypeScript 内部服务接口（`apps/server/src/services/live-screen-brain.ts`）
- **方法**：
  - `start(ctx: LiveScreenBrainContext): Promise<void>`
  - `pushAudioFrame?(pcmOrOpus: Uint8Array): void`（阶段 3 原生实时模型使用）
  - `pushScreenFrame?(frame: CachedScreenFrame): void`（阶段 3 上限 1 fps 推送）
  - `handleTranscript?(turn: { turnId: string; text: string; frame: CachedScreenFrame | null }): Promise<void>`（阶段 1–2 使用）
  - `interrupt(reason: "barge_in" | "voice_stop" | "user_stopped" | "session_closed"): Promise<void>`
  - `close(): Promise<void>`

## 4. 数据与状态模型

### 4.1 数据关系

- 一个 `VoiceSession` 最多绑定一台在线个人空间 Mac（`machineId`）；同一台 Mac 的 `ScreenController` 仍保持全局串行执行队列，防止多个语音会话或普通聊天机器人并发抢屏。
- `ScreenFrameStreamService` 的最新帧缓存归属 `machineId`，`LiveScreenVoiceCoordinator` 只读消费，不复制落盘、不写入数据库。

### 4.2 状态流转

| 状态 | 含义 | 进入条件 | 退出条件 |
| --- | --- | --- | --- |
| `off` | 语音通话中未开启控屏（默认） | 建立纯语音通话；用户关闭控屏；通话结束 | 用户点击开启控屏且校验通过 → `active` |
| `active` | 帧流在线，语音指令可直接控屏 | 开启控屏且帧流就绪 | 帧流断线 → `degraded`；`Esc×2`/语音喊停/提示条停止 → `stopped`；关闭控屏/挂断 → `off` |
| `degraded` | 帧流暂时断开，自动回退为按需中继截图 | `active` 期间帧流 WS 断线超过 3 秒 | 帧流重连并推来新帧 → `active`；急停 → `stopped`；关闭 → `off` |
| `stopped` | 用户主动急停锁定，拒绝一切控屏动作 | 语音急停词、`Esc×2`、提示条点击“停止” | 用户在 Mac 顶部提示条或设置页点击“恢复” → `active`；关闭控屏/挂断 → `off` |

## 5. 错误处理

### 5.1 错误类型

- `screen_space_unsupported`：企业空间尝试启用语音控屏。
- `screen_off` / `permission_missing`：本机开关关闭或系统权限缺失。
- `user_stopped`：用户通过语音急停词、`Esc×2` 或提示条停止了控屏。
- `user_took_over`：用户移动鼠标或键盘接管，当前动作中断。
- `confirmation_cancelled` / `confirmation_timeout`：高风险确认窗被取消或超时。
- `frame_stale`：缓存帧已过时或期间发生显示器变化/用户接管，触发回退重截。
- `realtime_brain_unavailable`：阶段 3 原生多模态实时模型不可用，自动回退到默认链路。

### 5.2 错误处理策略

1. **纯语音不连坐**：任何屏幕侧错误（开关关闭、权限不足、帧流断线、辅助程序异常）只降级或关闭控屏状态，并给出一句简短口头说明，**绝不断开语音通话本身**。
2. **高风险不重试不绕过**：收到 `confirmation_cancelled` / `confirmation_timeout` 后，机器人只用语音告知“操作已取消”，严禁自动重试，严禁通过语音回复直接放行。
3. **帧过期自动补偿**：`sync-frame` 返回 `frame_stale` 时，协调器自动补抓一帧再重试规划（最多 1 次），对用户透明。
4. **断线兜底释放**：语音 WS 关闭、服务器重启或桌面端掉线时，均立即触发 `releaseAll()` 与停流，防止卡键或后台持续录屏。

## 6. 正确性属性

### 6.1 属性 1：安全闸门不可旁路性

*对于任何*语音触发的动作（无论是免模型即时指令、视觉规划还是阶段 3 原生多模态实时模型），系统都必须经由桌面端 `ScreenController` 执行，确保总开关、企业空间拒绝、`Esc×2`、`user_took_over` 与高风险确认窗始终生效。

**验证需求：** 需求 1.3、需求 3.3、需求 4.3、需求 4.4、需求 7.3

### 6.2 属性 2：急停优先与按键安全释放

*对于任何*正在执行的语音控屏动作，一旦触发语音急停词、Barge-in、`Esc×2` 或通话挂断，系统都必须在中止动作的同时确保所有按住的鼠标键/键盘修饰键被释放，且不再执行该轮次的后续队列动作。

**验证需求：** 需求 1.4、需求 4.1、需求 4.2、非功能需求 2.3

### 6.3 属性 3：隐私零泄露

*对于任何*语音控屏轮次，服务端与桌面端结构化日志、语音播报器提示词与控制事件中都不得出现截图 base64、用户输入文本、密码框内容或网页正文。

**验证需求：** 需求 5.2、需求 6.1、需求 6.2

### 6.4 属性 4：帧流生命周期严格有界

*对于任何*语音控屏会话，当用户关闭控屏开关、挂断语音通话或触发 `Esc×2` 后，本机帧流采集必须在 2 秒内停止，且服务端不再保留该设备的最新帧。

**验证需求：** 需求 1.4、需求 6.3

## 7. 测试策略

### 7.1 单元测试

- `packages/contracts/test/voice.test.ts`：覆盖 `screenControl` 特性协商与新增控制消息 schema 校验及旧客户端向后兼容。
- `apps/server/test/live-screen-instant-commands.test.ts`：覆盖免模型即时指令白名单正向用例与复合句防误判用例（至少各 20 条中英文样本）、急停词 `partial transcript` 匹配规则。
- `apps/server/test/live-screen-voice.test.ts`：用假 `MachineRelay` 与假 `ScreenFrameStreamService` 验证缓存帧命中/过期回退、急停中止、Barge-in 取消、企业空间拒绝、高风险确认期间语音口头“确认”不绕过。
- `apps/desktop/test/host/screen-controller.test.ts`：覆盖语音保活期间帧流不超时停流、`syncFrameGeometryFromStream` 成功与 `user_took_over` 后返回 `frame_stale`。
- `apps/computer/test/runtime/voice-narration.test.ts`：覆盖 `HostScreen` 播报标签及隐私断言（不含坐标、输入文字、base64）。

### 7.2 集成测试

- 语音 WebSocket + `ScreenFrameStreamService` + 假桌面端桥接端到端联调：验证开启控屏 → 推帧 → 说“往下滚”快路径执行 → 说“停”立即中止 → 挂断后帧缓存清空。
- 隐私日志拦截测试：捕获整轮 stdout/logger 输出，断言无 base64、无测试输入文本、无密码样本。

### 7.3 端到端与真机测试

- 在真实 macOS 桌面端个人空间实测：
  1. 语音通话一键开启控屏，核对提示条与帧流带宽（静止近零、滑动 ≤2 fps、语音不卡顿）。
  2. 真实口说“往下滚”“往上滚”“撤销”，测量 STT 终稿到动作完成耗时（目标 < 300 ms）。
  3. 真实口说视觉指令（如“帮我点开浏览器里的设置”），对比开启缓存帧直连前后的端到端耗时与 Background 模式表现。
  4. 正在执行动作时真实开口喊“停”与直接插话，测量中止响应耗时（目标 < 200 ms）并确认无卡键。
  5. 语音触发“发送/删除”按钮，验证弹出本机确认窗、口说“确认”不放行、手动点确认/取消正常生效。
  6. 阶段 3（若配置 Gemini Live / OpenAI Realtime）：真机对比默认链路与原生实时链路的连续对话延迟和稳定性。

### 7.4 验证映射

| 需求 | 设计章节 | 验证方式 |
| --- | --- | --- |
| 需求 1 | §2.3.1、§3.2.1、§3.3.1、§4.2 | 契约单测 + 服务端集成测试 + 桌面端 UI/真机验证 |
| 需求 2 | §2.3.3、§3.1、§3.3.1 | 缓存帧命中/过期单测 + 桌面端帧同步单测 + 真机延迟实测 |
| 需求 3 | §2.3.3、§3.2.2 | 即时指令正负样本单测 + 真机耗时实测 |
| 需求 4 | §2.3.2、§5.2、§6.1、§6.2 | 急停/Barge-in 集成测试 + 真机口喊“停”/确认窗实测 |
| 需求 5 | §2.2、§2.3.3 | `voice-narration` 单测 + 流式动作集成测试 + 真机体验验证 |
| 需求 6 | §3.2.3、§6.3、§6.4 | 隐私日志断言测试 + 挂断清缓存测试 |
| 需求 7 | §2.2、§3.3.2、§5.2 | 阶段 3 适配器单测 + 降级测试 + 真机实测 |
| 非功能需求 1–3 | §3.2.3、§5.2、§7.3 | 真机计时指标汇总 + 向后兼容回归测试 |

## 8. 风险与待确认项

### 8.1 风险

- **扬声器回声误触发急停或 Barge-in**：免提环境下 TTS 播报“正在操作，说停可以中止”可能被麦克风回采并被 STT 识别出“停”字，造成自我急停。缓解：严格依赖 AEC（回声消除），并在播报话术中避开孤立急停词，同时在无 AEC 模式下走 `VoiceTurnController` 现有播放门控。
- **缓存帧与屏幕实际状态的时间差**：像素差分帧流有 150 ms 防抖与 500 ms 限速，用户刚切完窗口立刻开口时缓存帧可能落后 0.5 秒。缓解：在 `sync-frame` 校验 `frameSeq`/时间戳，对年龄 > 1500 ms 或桌面端已标记刚发生用户输入的帧自动补抓一帧。
- **中文流式 STT 断句延迟**：即便免模型即时指令本身只要 100 ms，如果 VAD `endSilenceMs` 设为 900 ms，用户体感仍是 ~1 秒。缓解：语音控屏模式默认建议使用 `fast` 断句档位（500 ms，已有 `VOICE_END_SILENCE_PRESETS.fast`），且急停词直接挂在 `partial transcript` 上不等 VAD 静音结束。
- **阶段 3 原生多模态实时模型的坐标精度**：部分实时音频模型虽然支持视觉输入，但 GUI 像素坐标定位精度可能不如专门的视觉模型。缓解：阶段 3 优先用实时模型做“听懂意图 + 决定目标控件（Background Accessibility）+ 口头交流”，必要时可把精确坐标定位委托给视觉子模型，或随时一键回退默认链路。

### 8.2 待确认项

- 阶段 1 免模型即时指令是否需要内置“滚动幅度”区分（如“滚一点”=3、“多滚一点/翻一页”=10）以及是否需要默认开启极短语音确认或仅播放轻提示音。
- 阶段 2 流式动作执行时，是直接扩展现有 `computerUse` worker 的流式回调，还是为语音控屏在 `apps/computer` 增加专用的轻量规划循环（跳过主 Agent 委派层以再省 1–2 秒）：需在任务 0.1 延迟拆解实验中实测确定。
- 阶段 3 原生多模态实时模型的首个目标供应商优先选 Gemini Live 还是 OpenAI Realtime（当前仓库 `packages/contracts/src/voice.ts` 已有 `gemini` 语音路由基础，可优先评估 Gemini Live）。
