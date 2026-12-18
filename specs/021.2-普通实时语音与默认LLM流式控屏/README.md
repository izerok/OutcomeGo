# Spec 021.2：普通实时语音与默认 LLM 流式控屏

状态：Done
父规格：[Spec 021-本机屏幕控制](../021-本机屏幕控制/README.md)、[Spec 021.1-实时语音控屏](../021.1-实时语音控屏/README.md)
相关规格：[Spec 002-实时语音对话](../002-实时语音对话/README.md)、[Spec 002.2-本地语音对话与交互优化](../002.2-本地语音对话与交互优化/README.md)

## 简介

Spec 021.1 实现了基于 Gemini Live 的原生全双工实时语音与实时控屏，但当前强绑定 Google Gemini API Key，未配置 Gemini 或使用火山引擎 / Deepgram / 自定义兼容 / 本地语音（SenseVoice + Kokoro）的用户无法在实时语音通话中使用实时控屏。

本 Spec 在不破坏既有 Gemini Live 与 Classic 语音链路的前提下，借鉴 Freefall 的“变化门控帧流 + 逐行流式动作解析 + 边说边做 + Observe-Plan-Act 循环”机制，基于现有 `RealtimeVoiceBrain` 抽象实现 **级联式流式语音大脑（`CascadedVoiceBrain`）**，将普通实时语音（STT + TTS）与当前默认 LLM（经 `apps/computer` 轻量多模态流式推理接口）接入既有 `LiveVoiceCoordinator` 与 `LiveVoiceScreen`，让任意支持视觉或 AX 控件表的默认 LLM 都能支持实时语音控屏。

## 文档索引

- [requirements.md](./requirements.md)：需求与验收标准（需求 1–6 + 非功能需求 1–3）
- [design.md](./design.md)：架构设计、协议扩展、流式解析器、安全不变量与测试映射
- [tasks.md](./tasks.md)：分阶段可追踪任务清单与验收方式
- [docs/README.md](./docs/README.md)：补充文档与验收记录目录
