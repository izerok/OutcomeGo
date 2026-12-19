# 任务清单 - 普通实时语音与默认 LLM 流式控屏（人话版）

状态：Done

## 状态说明

- `TODO`：还没开始
- `IN_PROGRESS`：正在做
- `BLOCKED`：被外部问题卡住
- `IN_REVIEW`：已经有结果，等复核
- `DONE`：已经完成，并且已经回写状态
- `CANCELLED`：取消，不做了，但要写原因

---

## 阶段 1：契约与 `apps/computer` 轻量流式多模态推理

- [x] 1.1 扩展共享契约（流式推理接口与 `cascaded` 语音模式）
  - 状态：DONE
  - 这一步到底做什么：在 `packages/contracts` 新增 `/v1/infer/stream` 路径、请求解析器与 NDJSON 事件类型，并给 `VoiceRealtimeMode` 增加 `"cascaded"` 选项。
  - 做完你能看到什么：`apps/computer`、`apps/server`、`apps/desktop` 共享同一套强类型流式推理与语音模式契约。
  - 先依赖什么：无
  - 开始前先看：
    - `requirements.md` 需求 1、需求 4
    - `design.md` §3.2、§3.3
  - 主要改哪里：
    - `packages/contracts/src/service-protocol.ts`
    - `packages/contracts/src/voice.ts`
    - `packages/contracts/test/voice.test.ts`
  - 这一步先不做什么：不改具体推理逻辑，不改前端界面。
  - 怎么算完成：
    1. `COMPUTER_API_PATHS.inferenceStream` 与 `parseComputerStreamInferenceRequest` 可用并校验边界（消息数、图片数、MIME、文本上限）
    2. `VoiceRealtimeMode` 支持 `"auto" | "live" | "cascaded" | "classic"` 且向后兼容
  - 怎么验证：
    - `bun test packages/contracts/test/voice.test.ts`
  - 对应需求：`requirements.md` 需求 1、需求 4
  - 对应设计：`design.md` §3.2、§3.3

- [x] 1.2 在 `apps/computer` 实现 `POST /v1/infer/stream` 多模态流式推理
  - 状态：DONE
  - 这一步到底做什么：复用 `PiComputerRuntime` 的模型解析与 `modelRuntime.streamSimple`，新增 `streamInfer` 方法和 HTTP NDJSON 路由，支持默认模型自动解析、强制低延迟 reasoning、内联屏幕图片和随时中断。
  - 做完你能看到什么：向 `apps/computer` 发一个流式请求，就能实时逐 token 收到 NDJSON 文本增量；模型不支持图片时会返回 `vision_unsupported`。
  - 先依赖什么：1.1
  - 开始前先看：
    - `requirements.md` 需求 1、需求 6
    - `design.md` §3.1、§3.3.1、§5.1
  - 主要改哪里：
    - `apps/computer/src/runtime.ts`
    - `apps/computer/src/main.ts`
    - `apps/computer/test/inference-stream.test.ts`
  - 这一步先不做什么：不改完整 PiAgent 对话轮次流程，不修改企业空间推理策略。
  - 怎么算完成：
    1. `POST /v1/infer/stream` 正确流式输出 `delta` / `done` / `error` NDJSON 行
    2. 未传 `model` 时自动使用当前已配置默认模型；不支持图像时返回 `vision_unsupported`；`AbortSignal` 立即中止上游流
    3. 单元测试覆盖成功流、取消、默认模型缺失、视觉不支持与企业模式拦截
  - 怎么验证：
    - `bun test apps/computer/test/inference-stream.test.ts`
  - 对应需求：`requirements.md` 需求 1 / 验收 1.1–1.5
  - 对应设计：`design.md` §3.1、§3.3.1、§5.1

---

## 阶段 2：Freefall 风格逐行流式解析与 `CascadedVoiceBrain`

- [x] 2.1 实现 `CascadedStreamParser`（逐行流式解析口播与控屏指令）
  - 状态：DONE
  - 这一步到底做什么：编写轻量增量解析器，在收到 LLM token 流的过程中，遇到口播分句就立刻回调送 TTS，遇到完整 `ACT: {...}` 行就立刻解析并回调派发工具。
  - 做完你能看到什么：LLM 还没写完回复，第一句话就开始出声、第一个点击动作就已经发出。
  - 先依赖什么：1.1
  - 开始前先看：
    - `requirements.md` 需求 2
    - `design.md` §2.3.2、§3.2.3、§6.2
  - 主要改哪里：
    - `apps/server/src/services/voice-providers/cascaded-stream-parser.ts`
    - `apps/server/test/cascaded-stream-parser.test.ts`
  - 这一步先不做什么：不耦合任何网络、TTS 或桌面桥接调用。
  - 怎么算完成：
    1. 正确识别 `SAY:`、`ACT:`、`DONE`、默认 `host_screen` 省略 `tool` 简写及普通口播兜底
    2. 容错 Markdown 代码围栏与单行非法 JSON，绝不抛出未捕获异常
    3. 单元测试覆盖流式拆片（逐字符 / 随机分块）下的即时触发属性
  - 怎么验证：
    - `bun test apps/server/test/cascaded-stream-parser.test.ts`
  - 对应需求：`requirements.md` 需求 2 / 验收 2.1–2.4
  - 对应设计：`design.md` §2.3.2、§3.2.3、§6.2

- [x] 2.2 实现 `CascadedVoiceBrain` 与 Observe-Plan-Act 闭环
  - 状态：DONE
  - 这一步到底做什么：实现 `RealtimeVoiceBrain` 接口，串联 `VoiceTurnController`（VAD + 流式 STT）、流式默认 LLM、`CascadedStreamParser`、`WarmTtsPool`（24kHz PCM）以及有界多步控屏观察循环。
  - 做完你能看到什么：普通 STT/TTS + 默认 LLM 能够完全像 Gemini Live 一样接入 `LiveVoiceCoordinator` 与 `LiveVoiceScreen`，支持边说边控屏、免模型急停、高风险确认提醒、无图 AX 降级、异步后台委派与静默记忆消化。
  - 先依赖什么：1.2、2.1
  - 开始前先看：
    - `requirements.md` 需求 3、需求 6
    - `design.md` §2.1、§2.3.2、§4.2、§6.1、§6.3
  - 主要改哪里：
    - `apps/server/src/services/voice-providers/cascaded-voice-brain.ts`
    - `apps/server/src/services/live-voice-coordinator.ts`（如需支持动态 `engine` 指标与 `providerMetadata`）
    - `apps/server/src/services/live-voice-backend.ts`（同上）
    - `apps/server/test/cascaded-voice-brain.test.ts`
  - 这一步先不做什么：不改 `GeminiLiveSession` 协议行为，不改桌面端安全闸门。
  - 怎么算完成：
    1. 支持 Open Mic 与 Push-to-Talk、partial 转写触发急停词、final 转写驱动流式推理
    2. 每次推理只带最新单帧，支持最多 `N` 步 Observe-Plan-Act 自动续步，确认窗/急停/打断立即终止
    3. 遇到 `vision_unsupported` 自动切换纯 AX 模式重试；后台任务完成后经 `announceWhenIdle` 空闲播报
  - 怎么验证：
    - `bun test apps/server/test/cascaded-voice-brain.test.ts`
  - 对应需求：`requirements.md` 需求 3 / 验收 3.1–3.6、需求 6
  - 对应设计：`design.md` §2.1、§2.3.2、§4.2、§6.1、§6.3

---

## 阶段 3：服务端路由装配、前端设置页与全面回归验收

- [x] 3.1 在 `VoiceService`、`VoiceSettingsService`、`AppService` 中接入级联模式路由与能力协商
  - 状态：DONE
  - 这一步到底做什么：把 `apps/computer` 的 `/v1/infer/stream` 适配并注入 `VoiceService`；更新 `capabilities.screenControl` 计算与 `auto / live / cascaded / classic` 路由；确保无 Gemini Key 时 `auto` 与 `cascaded` 自动启用 `CascadedVoiceBrain` 并向 macOS 客户端开放 `screenControl`。
  - 做完你能看到什么：不配置 Gemini API Key，用火山引擎 / Deepgram / 兼容接口 / 本地语音发起 1v1 通话时，服务端直接启用级联实时大脑并允许开启语音控屏。
  - 先依赖什么：2.2
  - 开始前先看：
    - `requirements.md` 需求 4
    - `design.md` §2.3.1、§3.3.3、§6.4
  - 主要改哪里：
    - `apps/server/src/services/voice-settings.ts`
    - `apps/server/src/services/voice-service.ts`
    - `apps/server/src/app-service.ts`
    - `apps/server/test/voice-cascaded.integration.test.ts`
  - 这一步先不做什么：不破坏企业空间禁用、不破坏群聊 Classic、不破坏既有单测默认行为。
  - 怎么算完成：
    1. `auto`（无 Gemini Key 或 `localOnly`）与 `cascaded` 模式启用 `CascadedVoiceBrain` + `screenControl`
    2. `auto`（有 Gemini Key 且非 `localOnly`）与 `live` 模式保持 Gemini Live 优先
    3. `classic`、群聊、企业空间及未注入 `streamInfer` 的测试保持原行为零回归
  - 怎么验证：
    - `bun test apps/server/test/voice-cascaded.integration.test.ts apps/server/test/gemini-live-session.test.ts apps/server/test/voice-settings.test.ts apps/server/test/voice-routing-and-privacy.test.ts`
  - 对应需求：`requirements.md` 需求 4 / 验收 4.1–4.5
  - 对应设计：`design.md` §2.3.1、§3.3.3、§6.4

- [x] 3.2 更新桌面端实时语音设置页与国际化文案
  - 状态：DONE
  - 这一步到底做什么：在实时语音设置页支持展示与保存 `"cascaded"`（默认 LLM + 实时语音）模式，并调整实时模式下拉框的显示条件，让非 Gemini / 本地语音用户也能自由选择 `Automatic / Default LLM + Voice / Classic`。
  - 做完你能看到什么：桌面端设置页可以选择“默认 LLM + 实时语音”，且非 Gemini 个人空间 macOS 通话栏正常显示“语音控屏”开关。
  - 先依赖什么：3.1
  - 开始前先看：
    - `requirements.md` 需求 5
    - `design.md` §2.2
  - 主要改哪里：
    - `apps/desktop/src/renderer/components/outcomego/settings/realtime-voice.tsx`
    - `apps/desktop/src/renderer/hooks/use-live-voice.ts`
    - `apps/desktop/src/renderer/lib/i18n-catalog.ts`
    - `apps/desktop/test/live-voice-0022.test.ts`
  - 这一步先不做什么：不修改企业空间隐藏规则，不改动原生控屏弹窗与提示条 UI。
  - 怎么算完成：
    1. 实时模式支持 `"auto" | "live" | "cascaded" | "classic"` 渲染与保存
    2. 中英文文案完整，通用断线提示不再硬编码“Gemini Live”
    3. 桌面端测试全部通过
  - 怎么验证：
    - `bun test apps/desktop/test/live-voice-0022.test.ts`
  - 对应需求：`requirements.md` 需求 5 / 验收 5.1–5.3
  - 对应设计：`design.md` §2.2

- [x] 3.3 最终检查点：全量相关测试、类型检查与文档状态回写
  - 状态：DONE
  - 这一步到底做什么：运行全部相关包和应用的单元测试、类型检查，并将 `tasks.md`、`README.md`、`requirements.md`、`design.md` 状态更新为已完成。
  - 做完你能看到什么：所有测试和类型检查绿灯，Spec 021.2 文档与代码实现 100% 对齐。
  - 先依赖什么：3.1、3.2
  - 开始前先看：
    - `requirements.md`
    - `design.md`
    - `tasks.md`
  - 主要改哪里：当前 Spec 全部文件
  - 这一步先不做什么：不擅自重建远端调试机 `computer` 容器（如需真机生效再请用户确认）。
  - 怎么算完成：
    1. 全部新增和既有语音/控屏/契约/推理测试通过
    2. TypeScript 类型检查通过
    3. 所有任务状态已回写 `DONE`
  - 怎么验证：
    - 运行各包测试与 `typecheck` 命令
  - 对应需求：`requirements.md` 全部需求
  - 对应设计：`design.md` 全文
