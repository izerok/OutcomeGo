# 设计文档 - 普通实时语音与默认 LLM 流式控屏

状态：Done
父设计：[specs/021.1-实时语音控屏/design.md](../021.1-实时语音控屏/design.md)
相关设计：[specs/021-本机屏幕控制/design.md](../021-本机屏幕控制/design.md)、[specs/002.2-本地语音对话与交互优化/design.md](../002.2-本地语音对话与交互优化/design.md)

## 1. 概述

### 1.1 目标

- 通过新增 `CascadedVoiceBrain`（实现既有 `RealtimeVoiceBrain` 接口），让普通实时语音（Volcengine / Deepgram / Compatible / Local Managed STT+TTS）与当前默认 LLM 无缝接入 Spec 021.1 的 `LiveVoiceCoordinator` 与 `LiveVoiceScreen`。
- 在 `apps/computer` 提供轻量、低延迟的多模态流式推理接口 `POST /v1/infer/stream`，直接调用底层 `modelRuntime.streamSimple` 并关闭/降级 reasoning。
- 借鉴 Freefall 机制，通过 `CascadedStreamParser` 实现“逐行流式解析 + 边生成边播报/边执行 + 有界 Observe-Plan-Act 续步循环”，最大程度隐藏级联架构的响应延迟。

### 1.2 覆盖需求

- `requirements.md` 需求 1：轻量多模态流式推理接口（`apps/computer`）
- `requirements.md` 需求 2：逐行流式动作与口播解析（Freefall 风格）
- `requirements.md` 需求 3：`CascadedVoiceBrain` 与 Observe-Plan-Act 控屏闭环
- `requirements.md` 需求 4：模式路由、向后兼容与隐私边界
- `requirements.md` 需求 5：设置页与能力展示（`apps/desktop`）
- `requirements.md` 需求 6：隐私与安全不变量
- `requirements.md` 非功能需求 1、2、3

### 1.3 技术约束

- **契约层（`packages/contracts`）**：`service-protocol.ts`（`COMPUTER_API_PATHS.inferenceStream` 与解析器）、`voice.ts`（`VoiceRealtimeMode` 扩展 `"cascaded"`）。
- **推理运行时（`apps/computer`）**：Bun + `@earendil-works/pi-ai`，`runtime.ts` 的 `modelRuntime.streamSimple`、`inferenceReasoningOptions`、`resolveAccountSlotCredential` 与 `main.ts` HTTP 路由。
- **服务端（`apps/server`）**：复用 `VoiceTurnController`、`WarmTtsPool`、`LiveVoiceCoordinator`、`LiveVoiceScreen`、`LiveVoicePlayback`、`ScreenFrameStreamService` 与 `VoiceService`。
- **桌面端（`apps/desktop`）**：React + TypeScript，复用现有 `use-live-voice.ts` 控屏开关，仅扩展 `settings/realtime-voice.tsx` 与 `i18n-catalog.ts` 的模式选项。
- **兼容性与安全**：企业空间禁用本机屏幕控制且仅走 Hub 托管语音与模型；`localOnly` 严格禁止任何云端语音请求；所有既有 `gemini-live-session.test.ts`、`voice-session.integration.test.ts`、`voice-routing-and-privacy.test.ts` 必须保持通过。

## 2. 架构

### 2.1 系统结构

```mermaid
flowchart LR
  subgraph Client["macOS 桌面端（apps/desktop）"]
    Audio["48kHz Opus 麦克风 / 24kHz 扬声器"]
    SC["ScreenController + axList\n(Escx2 / 接管 / 高风险确认窗)"]
    FS["HostScreenFrameStream (变化门控)"]
  end

  subgraph Server["OutcomeGo Server（apps/server）"]
    VSC["VoiceSessionConnection\noutcomego-voice.v1"]
    Coord["LiveVoiceCoordinator\n(转写 / 急停词 / 后台委派 / 静默消化)"]
    LVS["LiveVoiceScreen\n(帧节流 / axList / 动作队列 / 安全仲裁)"]
    subgraph Cascaded["CascadedVoiceBrain (implements RealtimeVoiceBrain)"]
      VTC["VoiceTurnController\n(Silero/Energy VAD + 流式 STT)"]
      Loop["Observe-Plan-Act 循环\n(最新单帧 + AX + 滑动历史)"]
      Parser["CascadedStreamParser\n(逐行解析 SAY / ACT)"]
      TTS["WarmTtsPool (24kHz PCM)"]
    end
  end

  subgraph Computer["默认 LLM 推理（apps/computer）"]
    StreamAPI["POST /v1/infer/stream\n(NDJSON 流式, reasoning=off)"]
    PiAI["modelRuntime.streamSimple\n(任意默认多模态/文本模型)"]
  end

  Audio <--> VSC
  VSC <--> Coord
  Coord <--> LVS
  FS --> LVS
  LVS <--> SC
  Coord <--> Cascaded
  VTC -->|"partial -> 急停词\nfinal -> 触发规划"| Loop
  Loop -->|"最新帧 + AX + 对话"| StreamAPI
  StreamAPI <--> PiAI
  StreamAPI -->|"NDJSON text_delta"| Parser
  Parser -->|"SAY 分句"| TTS
  TTS -->|"24kHz PCM"| Coord
  Parser -->|"ACT 行 (即刻派发)"| Coord
```

### 2.2 模块职责

| 模块 | 位置 | 职责 | 输入 | 输出 |
| --- | --- | --- | --- | --- |
| 契约扩展 | `packages/contracts/src/service-protocol.ts`、`voice.ts` | 定义 `/v1/infer/stream` 路径、请求/事件类型、校验器与 `VoiceRealtimeMode: "cascaded"` | 原始 JSON / 配置 | 强类型校验对象 |
| 轻量流式推理接口 | `apps/computer/src/runtime.ts`、`main.ts` | 基于默认模型与 `streamSimple` 提供 NDJSON 流式多模态推理，支持取消、低延迟 reasoning 与视觉不支持检测 | `ComputerStreamInferenceRequest` | NDJSON (`delta` / `done` / `error`) |
| 逐行流式解析器 | `apps/server/src/services/voice-providers/cascaded-stream-parser.ts` | 将 LLM 流式文本增量解析为即时口播分句（`onSpeak`）与工具指令（`onAction`），容错围栏与非协议文本 | `delta: string` | `onSpeak(sentence)`、`onAction(toolCall)` |
| 级联实时语音大脑 | `apps/server/src/services/voice-providers/cascaded-voice-brain.ts` | 实现 `RealtimeVoiceBrain`：串联 `VoiceTurnController`（STT/VAD）、流式 LLM、逐行解析、Observe-Plan-Act 续步与 `WarmTtsPool`（24kHz PCM） | 16k PCM、最新屏幕帧、AX 控件表、工具回执 | 24k PCM、双向字幕、工具调用、打断事件 |
| 语音路由与装配 | `apps/server/src/services/voice-service.ts`、`voice-settings.ts`、`app-service.ts` | 注入 `streamInfer` 适配器，根据 `realtimeMode` 与可用路由选择 Gemini Live / Cascaded / Classic，并更新 `capabilities.screenControl` | 会话创建参数与配置 | `LiveVoiceCoordinator` 或 Classic `VoiceTurnController` |
| 前端设置页 | `apps/desktop/src/renderer/components/outcomego/settings/realtime-voice.tsx`、`i18n-catalog.ts` | 展示并保存 `cascaded` 模式，保持非 Gemini 用户可开启语音控屏 | `VoiceSettingsView` | `VoiceSettingsInput` |

### 2.3 关键流程

#### 2.3.1 语音引擎选择与能力协商

1. `VoiceSettingsService.view()` 在个人空间计算 `capabilities.screenControl`：
   - 当 `settings.realtimeMode === "classic"` 时固定为 `false`。
   - 当 `!resolved.localOnly && !!settings.geminiApiKey` 时为 `true`（Gemini Live 可用）。
   - 否则当服务端已注入 `cascadedAvailable()` 且 `resolved.effectiveRoute.stt.available && resolved.effectiveRoute.tts.available` 时为 `true`（Cascaded 默认 LLM 可用）。
   - 企业空间固定隐藏且拒绝（`screen_space_unsupported`）。
2. `VoiceService.create()` 对个人空间 `bot_dm` 会话决定引擎快照（`SessionSnapshot`）：
   - `realtimeMode === "classic"`：不启用 `live` 也不启用 `cascaded`，走 Classic 链路。
   - `realtimeMode === "live"`：若 `!localOnly && geminiApiKey` 启用 `live`（Gemini Live）。
   - `realtimeMode === "cascaded"`：若 `cascadedInference` 已注入且 STT/TTS 可用，启用 `cascaded`。
   - `realtimeMode === "auto"`（默认）：
     - 若 `!localOnly && geminiApiKey` → 启用 `live`（保持现有优先顺序）；
     - 否则若 `cascadedInference` 已注入且 STT/TTS 可用 → 启用 `cascaded`；
     - 否则 → Classic 链路。
3. `VoiceService.upgrade()` 建连时：
   - 若 `snapshot.live` 或 `snapshot.cascaded` 命中，均实例化统一的 `LiveVoiceCoordinator`（并传入 `bridge` 给 macOS `screenControl` 特性）。
   - 建连失败或中途 `unavailable()` 时，自动回退 `classic()`，并撤回 `screenControl` 能力。
   - `CascadedVoiceBrain` 支持 PTT（Push-to-Talk）模式切换与 `vadMode` / `output.hold` / `output.resume` 协商。

#### 2.3.2 逐行流式控屏与 Observe-Plan-Act 闭环

1. 用户开口说话，`VoiceTurnController` 的流式 STT 实时产出 `partial` 转写：
   - 立刻上报 `events.input(delta, true, false)`；
   - `LiveVoiceCoordinator` 将片段喂给 `LiveVoiceScreen.hear()`；若命中急停词（“停/别动/stop”），`< 200 ms` 内直接触发 `interrupt()` + 桌面急停，完全不经过 LLM。
2. `VoiceTurnController` 产出 `final` 转写后，触发 `CascadedVoiceBrain.handleUserUtterance(text)`：
   - 若命中本地高频即时指令（`LiveVoiceScreen` 同步已处理），`LiveVoiceScreen.tool()` 已有防重复保护，同时静默状态会告知模型无需重复执行。
   - 组装请求消息：系统提示词（`seed.systemInstruction` + 逐行流式协议说明 + 当前可用工具列表）+ 滑动窗口对话历史 + 当前用户话轮（若控屏已开启，附带 `latestScreenFrame` 单张 JPEG 与 `latestControls` AX JSON）。
3. 调用 `streamInfer(...)` 获取 NDJSON 文本流，逐 token 送入 `CascadedStreamParser`：
   - **`SAY:` 行或普通口语文本**：按标点（`。！？!?；;\n`）或长度阈值切分短句，立即送入 `WarmTtsPool` 合成 24kHz PCM 并回调 `events.output(sentence)` + `events.audio(pcm24k)`；
   - **`ACT:` 行**：收到换行即解析 JSON 并回调 `events.tool({ id, name, args })`，由 `LiveVoiceCoordinator` 立即执行 `LiveVoiceScreen.tool(...)` 或后台任务工具；
   - **`DONE` 行**：显式标记本轮结束，不再续步。
4. 工具回执与 Observe-Plan-Act 续步：
   - 本步流结束后，若派发了同步工具（`host_screen` / `enable_screen_control` / `refresh_screen_controls` / `check_background_task` / `cancel_background_task`），等待它们全部收到 `sendToolResponse`；
   - 若任一工具返回 `awaiting_user_confirmation_on_mac`，立即口头提示“请在屏幕上确认或取消”并结束本轮，**绝不自动重试**；
   - 若任一工具返回 `user_stopped` / `user_took_over` / `screen_off` / `permission_missing`，告知用户并结束本轮；
   - 若工具正常完成且尚未达到 `MAX_AUTONOMOUS_STEPS`（默认 `6` 步）且未收到 `DONE` 且本轮未被用户打断：将工具返回（含 `LiveVoiceScreen` 附带的最新 `controlsContext`）与最新屏幕帧拼成下一条内部观察消息，自动发起下一次流式推理，直到任务完成或模型只输出 `SAY:` / `DONE`；
   - 若推理返回 `vision_unsupported`（默认模型不支持图片输入）：自动标记 `visionDisabled = true`，去掉图片仅保留 `axList` 控件表重试当前步，并在系统上下文告知模型当前为无图 AX 模式。
5. 打断（Barge-in）与资源清理：
   - 一旦触发 `interrupt()`、新语音 Barge-in 或 `close()`，立即 `abort()` 当前 LLM HTTP 流、取消在途 TTS、通知 `events.cancel(inFlightToolIds)` 取消在途控屏操作，并重置续步循环。

## 3. 组件和接口

### 3.1 核心组件

覆盖需求：1、2、3、4、5、6

- **`POST /v1/infer/stream`（`apps/computer`）**：复用 `runtime.ts` 的 `resolveModel`、`resolveAccountSlotCredential`、`inferenceReasoningOptions` 与 `modelRuntime.streamSimple`，新增 `streamInferPersonal` 生成 `AsyncIterable<ComputerStreamInferenceEvent>`。
- **`CascadedStreamParser`（`apps/server/src/services/voice-providers/cascaded-stream-parser.ts`）**：纯函数式/轻量状态机，零 IO 依赖，便于高覆盖率单元测试。
- **`CascadedVoiceBrain`（`apps/server/src/services/voice-providers/cascaded-voice-brain.ts`）**：实现 `RealtimeVoiceBrain`（并暴露可选 VAD/PTT 桥接方法），将普通 STT/TTS 与流式默认 LLM 接入 `LiveVoiceCoordinator`。

### 3.2 数据结构

覆盖需求：1、2、3、4

#### 3.2.1 `ComputerStreamInferenceRequest`

| 字段 | 类型 | 必填 | 说明 | 约束 |
| --- | --- | --- | --- | --- |
| `instructions` | `string` | 是 | 系统提示词 | 非空，≤ `20_000` 字符 |
| `messages` | `ComputerStreamInferenceMessage[]` | 是 | 多轮对话历史 | `1..40` 条；总文本 ≤ `200_000` 字符 |
| `messages[].role` | `"user" \| "assistant"` | 是 | 角色 | — |
| `messages[].text` | `string` | 是 | 消息文本 | 可为空（当带图片时） |
| `messages[].images` | `Array<{ mimeType: string; data: string }>` | 否 | 内联图片（如屏幕最新帧） | 仅允许 `image/jpeg`/`image/png`/`image/webp`，单次请求最多 2 张，单张 base64 ≤ `4_000_000` 字符 |
| `model` | `string` | 否 | `providerId/modelId` | 省略时使用 `apps/computer` 当前默认推理模型 |
| `reasoning` | `PiReasoningLevel` | 否 | 思考档位 | 默认 `"off"` |
| `maxTokens` | `number` | 否 | 最大输出 token | `64..8192`，默认 `1024` |
| `timeoutMs` | `number` | 否 | 单步超时（ms） | `1000..90000`，默认 `30000` |

#### 3.2.2 `ComputerStreamInferenceEvent`（NDJSON 每行一条）

| `type` | 字段 | 说明 |
| --- | --- | --- |
| `"delta"` | `text: string` | 模型新增文本片段（`text_delta`） |
| `"done"` | `text: string`, `providerId?: string \| null`, `modelId?: string \| null`, `usage?: ComputerInferenceUsage` | 流式生成完成 |
| `"error"` | `code?: string`, `message: string` | 错误事件（如 `vision_unsupported`、`model_unconfigured`、`timeout`、`aborted`、`inference_failed`） |

#### 3.2.3 逐行流式指令协议（LLM 输出格式）

- `SAY: <简短口语文本>`：向用户播报的文字（支持流式按句送 TTS；普通非指令文本也作为口播兜底）。
- `ACT: <单行 JSON>`：工具调用，格式为 `{"tool":"host_screen","action":"click","controlIdx":5,"controlVersion":2}`；若省略 `"tool"` 且含 `"action"` 则默认为 `"host_screen"`。
- `DONE`：可选显式结束标记，指示完成当前话轮，无需继续 Observe-Plan-Act 续步。

### 3.3 接口契约

覆盖需求：1、2、3、4

#### 3.3.1 `POST /v1/infer/stream`

- 类型：HTTP Streaming（`application/x-ndjson; charset=utf-8`）
- 路径：`COMPUTER_API_PATHS.inferenceStream` = `"/v1/infer/stream"`
- 鉴权：复用现有 `controlToken` Bearer 校验（与 `/v1/infer` 一致）
- 错误：参数非法返回 HTTP 400 JSON；企业模式或未授权请求拒绝并返回 403/400；流开始后错误以 NDJSON `{ type: "error", code, message }` 发送并结束流。

#### 3.3.2 `VoiceRealtimeMode` 扩展

- 位置：`packages/contracts/src/voice.ts`
- 类型：`Schema.Literal("auto", "live", "cascaded", "classic")`
- 默认值：保持 `"auto"` 不变。

#### 3.3.3 `VoiceServiceOptions` 扩展

- 新增可选 `streamInfer?: CascadedInferenceClient`（单方法 `stream(request, signal) => AsyncIterable<ComputerStreamInferenceEvent>`）。
- 新增可选 `settingsOptions.cascadedAvailable?: () => boolean`（`AppService` 在个人空间传入 `() => true`）。
- 未注入 `streamInfer` 时（如既有单测），完全不触发级联分支，保持 100% 向后兼容。

## 4. 数据与状态模型

### 4.1 数据关系

- `VoiceSession` 与 `VoiceTurn` 表结构无需数据库迁移；`LiveVoiceBackend.persist()` 可记录 `engine: "cascaded_llm"`（或按协调器传入的 `engine` 标识记录在 `providerMetadata` 中）。
- `CascadedVoiceBrain` 在内存中维护滑动对话窗口（最多 `16` 条消息、字符预算 `≤ 12_000` 字）及单一 `latestScreenFrame`（绝不把旧帧塞进历史消息）。

### 4.2 状态流转

| 状态 | 含义 | 进入条件 | 退出条件 |
| --- | --- | --- | --- |
| `idle` | 等待用户说话或空闲播报 | 建连完成 / 话轮结束 / 打断完成 | 收到用户 `final` 转写或空闲通知 → `streaming` |
| `streaming` | 正在拉取默认 LLM 流式输出并实时解析 `SAY`/`ACT` | 发起流式推理 | 流结束且有同步工具在途 → `awaiting_tools`；无工具 → `idle`；打断/急停 → `idle` |
| `awaiting_tools` | 等待本步派发的同步工具回执 | 流结束且存在未完成同步工具 | 全部回执到达且满足续步条件 → `streaming`（步数 +1）；达到上限/终止状态/打断 → `idle` |
| `closed` | 会话已关闭 | `close()` 或不可恢复故障 | 终态 |

## 5. 错误处理

### 5.1 错误类型

- `vision_unsupported`：默认模型不支持图片输入 → 自动关闭图片附带、降级为纯 AX 控件表模式并重试当前步（最多一次）。
- `model_unconfigured` / 鉴权缺失：服务端无可用默认模型 → 建连检查或首轮失败时提示用户或触发 `unavailable()` 回退 Classic。
- `awaiting_user_confirmation_on_mac`：桌面弹出高风险确认窗 → 立即播报提醒并终止续步循环。
- `user_stopped` / `user_took_over`：用户急停或接管鼠标 → 立即终止流与续步循环。
- `tts_failed` / `stt_failed`：捕获并上报可恢复错误，不让未捕获异常杀死进程。

### 5.2 处理策略

1. 输入校验错误：在 `parseComputerStreamInferenceRequest` 严格拒绝超长文本、非法 MIME、超过图片张数限制的请求。
2. 流中止与超时：每步流推理使用 `AbortSignal.any([turnAbort.signal, sessionAbort.signal, AbortSignal.timeout(timeoutMs)])`，确保挂断或 Barge-in 瞬间终止上游连接。
3. 降级策略：任意一步流式推理异常仅终止当前话轮并播报简短错误提示，保持 WebSocket 与 VAD 存活。

## 6. 正确性属性

### 6.1 属性 1：单帧视觉有界不变量

*对于任何*长度的级联控屏通话，每次发往 `POST /v1/infer/stream` 的请求中，历史消息绝不携带旧截图 base64，仅最新一条观察消息可附带最多 1 张最新屏幕帧。

**验证需求：** 需求 3.1、非功能需求 1.3

### 6.2 属性 2：边生成边执行与流式口播不变量

*对于任何*包含 `SAY:` 与 `ACT:` 的流式响应，一旦某条 `SAY:` 分句或 `ACT:` 完整行到达，`CascadedStreamParser` 必须在其后续文本尚未到达前即刻回调对应处理器。

**验证需求：** 需求 2.1、2.2

### 6.3 属性 3：安全闸门与急停优先不变量

*对于任何*通过 `CascadedVoiceBrain` 触发的控屏操作，均必须经由 `LiveVoiceScreen → ScreenController`；一旦命中急停词、触发高风险确认窗或用户打断，必须立刻中止在途 LLM 流并停止自主续步循环。

**验证需求：** 需求 3.3、3.4、需求 6.1

### 6.4 属性 4：隐私零泄露与向后兼容不变量

*对于任何*运行中的 `localOnly: true` 级联会话，不发起任何云端语音请求；所有新增日志仅包含元数据，不含图像 base64、音频字节或密码框正文；未启用级联模式或处于企业空间时既有行为零变化。

**验证需求：** 需求 4.2、4.3、4.4、需求 6.2

## 7. 测试策略

### 7.1 单元测试

- `packages/contracts/test/voice.test.ts` & `service-protocol` 测试：覆盖 `VoiceRealtimeMode: "cascaded"` 与 `parseComputerStreamInferenceRequest`。
- `apps/computer/test/inference-stream.test.ts`：覆盖 `/v1/infer/stream` NDJSON 流式推送、默认模型解析、强制 `reasoning: "off"`、视觉不支持返回 `vision_unsupported`、请求中止清理。
- `apps/server/test/cascaded-stream-parser.test.ts`：覆盖 `SAY:` 流式分句、`ACT:` 逐行即时触发、默认 `host_screen` 补全、代码围栏容错、非法行隔离。
- `apps/server/test/cascaded-voice-brain.test.ts`：覆盖完整 STT → 流式 LLM → TTS 24k PCM 链路、Observe-Plan-Act 多步循环、单帧不累积、视觉降级纯 AX、免模型急停词与打断中止流、高风险确认窗中止续步、异步后台任务 `announceWhenIdle`。

### 7.2 集成测试

- `apps/server/test/voice-cascaded.integration.test.ts`：端到端验证 `VoiceService` 在无 Gemini Key 的 `"auto"` 模式和 `"cascaded"` 模式下自动使用 `CascadedVoiceBrain` + `LiveVoiceCoordinator` + `LiveVoiceScreen`，协商返回 `"screenControl"`，执行真实 Opus 收发与控屏指令；并验证 `"classic"` / 企业空间 / Gemini 优先顺序不受影响。
- `apps/desktop/test/live-voice-0022.test.ts`：覆盖 `cascaded` 模式的草稿与保存载荷、以及非 Gemini 场景下 `capabilities.screenControl` 打开控屏能力。

### 7.3 验证映射

| 需求 | 设计章节 | 验证方式 |
| --- | --- | --- |
| `requirements.md` 需求 1 | `design.md` §3.2.1、§3.2.2、§3.3.1 | `apps/computer/test/inference-stream.test.ts` + 契约测试 |
| `requirements.md` 需求 2 | `design.md` §2.3.2、§3.2.3 | `apps/server/test/cascaded-stream-parser.test.ts` |
| `requirements.md` 需求 3 | `design.md` §2.3.2、§4.2、§6.1、§6.3 | `apps/server/test/cascaded-voice-brain.test.ts` |
| `requirements.md` 需求 4 | `design.md` §2.3.1、§3.3.2、§3.3.3 | `apps/server/test/voice-cascaded.integration.test.ts` + 既有 `gemini-live-session.test.ts` / `voice-routing-and-privacy.test.ts` |
| `requirements.md` 需求 5 | `design.md` §2.2 | `apps/desktop/test/live-voice-0022.test.ts` + 桌面端构建/类型检查 |
| `requirements.md` 需求 6 | `design.md` §6.3、§6.4 | `cascaded-voice-brain.test.ts` + 安全不变量走查 |

## 8. 风险与待确认项

### 8.1 风险

- **不同默认 LLM 对逐行协议的遵循度差异**：部分模型可能偶尔输出普通自然语言或 Markdown 代码块包裹 `ACT:`。缓解：`CascadedStreamParser` 将普通非指令行兜底当作口播文本，并自动剥离三反引号代码围栏与行首空白。
- **远端调试 `computer` 容器同步**：按 `AGENTS.md`，`apps/computer` 与 `packages/contracts` 的改动在远端调试机上需同步并重建 `computer` + `computer-memory-init` 容器后才对真机生效（本地全部单测与构建可直接验证，远端重建需先经用户确认）。

### 8.2 待确认项

- 后续如需要进一步压低多步判断延迟，可在二期引入独立的轻量 `fastModel` 选项；首版先用默认 LLM + `reasoning: "off"` + 免模型急停/本地即时指令保持配置零负担。
