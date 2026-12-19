# Spec 021.1 - 全双工实时语音与实时语音控屏（Gemini Live 主架构）

状态：Draft
父规格：[Spec 021 - 本机屏幕控制](../021-本机屏幕控制/README.md)
相关前置规格：[Spec 002 - 实时语音对话](../002-实时语音对话/README.md)、[Spec 002.2 - 本地语音对话与交互优化](../002.2-本地语音对话与交互优化/README.md)

## 1. 这份 Spec 解决什么问题

仓库现有的实时语音链路（`Mic → VAD/STT → DB/Worker → pi-agent → TTS`）虽然完整，但每一句都要经过 `pi-agent` 的重提示词、全量历史与多步工具循环，端到端通常需要 **4–10 秒**，既无法让普通实时语音对话达到自然流畅的通话手感，更无法实现 GPT Skydive 或 freefall Live 那种**“边看、边说、边点、随时喊停”**的实时控屏体验。

本子规格 `021.1` 对**普通实时语音对话**与**实时语音控屏**采用同一套全新的全双工实时架构：

- **原生多模态实时模型直连为主（首发 Gemini Live）**：彻底旁路主链路中的 `pi-agent`、消息队列与独立 STT/TTS 拼接，由 `apps/server` 的全双工 `GeminiLiveSession` 直接承接音频流与（开启控屏时的）变化门控屏幕帧流，首包语音回应压缩到 **0.3–0.6 秒**，控屏动作压缩到 **0.6–1.5 秒**。
- **带身份与近期对话上下文开场**：建连即通过 `systemInstruction` 注入机器人人设与精简记忆，通过 `clientContent(turnComplete: false)` 按字符上限截断注入近期对话历史，让全双工模型一开口就“认识你、记得刚聊过什么”。
- **重任务异步甩给后台 `pi-agent`（不阻塞对话与控屏）**：注册 `NON_BLOCKING` 异步后台委派工具；复杂代码、长文档、多工具检索等重活异步交给 `pi-agent` 在后台跑，实时大脑继续陪你聊天或操作屏幕，后台完成后以 `scheduling: "WHEN_IDLE"` 自然插空口播汇报（若已挂断则自动投递回普通文字聊天，任务不丢失）。
- **通话记录静默回写消化（绝不二次回复）**：通过双向音频转写收集完整对话，挂断（及长通话每 10 分钟 checkpoint）后生成结构化摘要，投递 `requestSource: "voice-digest-silent"` 静默轮次给 `pi-agent`（工具层移除 `SendToUser`/`HostScreen` 等外发与操控工具，投递层 `isDeliveryOwed = false`），沉淀记忆但物理上不可能再给用户发重复回复。
- **控屏精准度与安全底线**：叠加 Spec 021 帧流（≤ 1 fps 变化推帧）+ 新增精简 AX 控件表（支持原生 App、Electron、Edge/Chrome `AXWebArea`，不读密码框值）+ 免模型急停词，完整经过桌面端 `ScreenController` 全部安全闸门（个人空间专用、`Esc×2`、鼠标接管、高风险确认窗不可语音绕过）。

## 2. 文档导航

- [requirements.md](requirements.md)：用户故事、8 项功能需求与 3 项非功能需求（覆盖统一全双工语音、上下文注入、后台异步 `pi-agent`、静默消化、实时控屏与安全边界）
- [design.md](design.md)：Gemini Live 全双工协议架构、字符上限上下文裁剪策略、非阻塞工具与静默消化设计、精简 AX 控件表与测试映射
- [tasks.md](tasks.md)：分阶段 0（Gemini Live 协议与延迟基线）、阶段 1（普通实时语音全双工 + 异步后台 + 静默消化）、阶段 2（实时语音控屏 + 精简 AX 控件表 + 免模型急停）、阶段 3（多供应商扩展）的可执行任务清单
- [docs/README.md](docs/README.md)：后续实测基准与真机验收记录目录
