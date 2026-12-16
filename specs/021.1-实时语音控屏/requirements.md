# 需求文档 - 全双工实时语音与实时语音控屏

状态：Draft
父规格：`specs/021-本机屏幕控制/requirements.md`

## 简介

OutcomeGo 已经具备实时语音传输通道（Spec 002 系列）与真机验证通过的本机屏幕控制能力（Spec 021），但当前语音对话仍串联在 `STT → Worker → pi-agent → TTS` 的重链路中，每轮交互停顿 4–10 秒，既拖慢普通实时语音聊天，也无法胜任实时语音操控电脑。

本 Spec 引入以 **Gemini Live 原生多模态全双工直连**为首发的统一实时大脑，将**普通实时语音对话**与**实时语音控屏**整合到同一低延迟架构中，彻底旁路主链路里的 `pi-agent`，同时保留 `pi-agent` 作为后台重任务执行器与长期记忆沉淀核心：

- **普通实时语音对话**：配置 Gemini Live 后默认走全双工直连，亚秒级开口、随时自然插话打断、开场即带机器人人设与近期上下文、复杂任务异步甩给后台 `pi-agent`、挂断后静默消化对话摘要。
- **实时语音控屏（个人空间 macOS 显式开启）**：在同一全双工会话中叠加变化门控屏幕帧流（≤ 1 fps）与当前窗口精简 AX 控件表，实现类似 GPT Skydive 与 freefall Live 的“边看、边说、边点、随时喊停”体验，同时严格继承 Spec 021 的所有安全与隐私红线。

## 术语表

- **System**：OutcomeGo 系统，含桌面端（`apps/desktop`）、移动端（复用现有 `outcomego-voice.v1` 协议）、服务端（`apps/server`）、机器人运行时（`apps/computer`）与契约包（`packages/contracts`）。
- **全双工实时大脑（Realtime Voice Brain）**：直接承接实时音频（及可选屏幕帧流）与工具调用的原生多模态实时会话，首发实现为 **Gemini Live (`BidiGenerateContent`)**。
- **经典语音链路（Classic Voice Pipeline）**：Spec 002 原有的 `VAD → STT → pi-agent → TTS` 链路，在未配置 Gemini Live、用户切换经典模式或企业空间无实时模型时作为自动回退。
- **上下文预热（Context Seeding）**：实时会话建连时，按字符预算上限将机器人身份/记忆摘要注入 `systemInstruction`、将近期对话注入 `clientContent(turnComplete: false)`。
- **后台异步委派（Non-Blocking Delegation）**：全双工模型通过 `behavior: "NON_BLOCKING"` 工具将重任务异步提交给后台 `pi-agent`，不阻塞当前语音对话或控屏，完成后以 `scheduling: "WHEN_IDLE"` 回传口播。
- **静默消化（Silent Digest）**：通话结束或定期 checkpoint 时，将双向转写与结构化摘要投递给 `pi-agent` 的专用静默轮次（`requestSource: "voice-digest-silent"`），只更新记忆与上下文，绝不向用户发送二次回复。
- **精简 AX 控件表（Compact AX Control List）**：桌面端 `screen-input` 从当前前台/目标窗口提取的有限个可交互控件元数据（序号、角色、标题/标识、1280 帧中心坐标，绝不含密码框内容），用于提升实时模型操作准确率与 Background 模式命中率。

## 范围说明

### In Scope

- 将个人空间配置了 Gemini API Key 的**普通实时语音对话**与**实时语音控屏**统一升级至 Gemini Live 全双工直连引擎（提供语音模式切换开关 `auto | live | classic`，默认 `auto` 自动优先全双工，无密钥或异常时自动回退经典链路）。
- 建连上下文预热：按字符上限截断注入机器人身份认知、精简记忆摘要与近期对话历史（不触发旧消息抢答）。
- 长会话稳定性：开启 `contextWindowCompression`（滑动窗口压缩）与 `sessionResumption`（WebSocket 10 分钟轮换无感续传），以及 `inputAudioTranscription` / `outputAudioTranscription` 双向转写落库。
- 后台异步重任务委派：`NON_BLOCKING` 工具调用将复杂任务异步甩给 `pi-agent`，不阻塞当前语音/控屏，完成后 `WHEN_IDLE` 插空汇报；挂断通话后后台任务继续完成并将结果发到普通聊天窗口。
- 通话静默消化闭环：通话结束（及超长通话每 10 分钟 checkpoint）回写摘要给 `pi-agent` 静默消化，硬性禁用发消息与控屏工具，确保零二次回复。
- 实时语音控屏（仅个人空间 macOS 显式开启）：变化门控帧流（≤ 1 fps）+ 精简 AX 控件表（含 Electron/Chromium `AXWebArea`）+ `host_screen` 工具直调 `MachineRelay` → `ScreenController` + 基于实时转写的免模型急停与高频即时指令快路径。

### Out of Scope

- **企业空间不启用控屏与个人密钥**：企业空间严格隐藏控屏入口、服务端返回 `screen_space_unsupported`，且禁止员工配置个人 Gemini API Key（企业空间实时语音走现有 Hub 统一通道；未来 Hub 支持透传实时多模态模型时可复用统一适配层）。
- **Windows / Linux 本机屏幕控制**：控屏部分仅支持 macOS（普通实时语音的全双工对话能力对桌面端与移动端均生效，无需改客户端音频协议）。
- **语音绕过高风险确认**：发送、删除、付款、输入凭据等高风险动作必须由用户在 Mac 确认窗点击确认，绝不允许口头“确认”绕过。
- **系统级常驻唤醒词**：仅在用户主动发起实时语音通话后工作，不做后台静默监听。

## 需求

### 需求 1：统一全双工实时语音会话与上下文预热

**用户故事：** 作为实时语音用户，我希望拨通机器人实时语音后能像真人电话一样亚秒级开口、随时插话，并且机器人一开口就知道自己的身份以及我们刚在聊天里讨论过的内容。

#### 验收标准

1. WHEN 个人空间用户已配置 Gemini API Key 且实时语音模式为 `auto` 或 `live` 发起普通实时语音通话 THEN System SHALL 通过服务端建立 `GeminiLiveSession` 全双工 WebSocket，直接桥接 `outcomego-voice.v1` 音频流，不再经由 `pi-agent` 处理常规口头问答。
2. WHEN `GeminiLiveSession` 初始化建连 THEN System SHALL 按字符上限截断策略构造上下文：
   - `systemInstruction` 总长不超过 `3,500` 字符（依次包含：机器人身份/人设/风格 ≤ `1,200` 字符、精简长期记忆摘要 ≤ `1,500` 字符、实时语音与工具调用规范 ≤ `800` 字符）；
   - `clientContent.turns` 按总长不超过 `4,500` 字符（最多最近 `20` 条、单条超过 `600` 字符头尾截断，过滤工具原始 JSON、图片 base64 与超长代码块）按时间正序注入，且必须设置 `turnComplete: false`，确保模型不抢答历史旧消息。
3. WHEN 用户在模型说话中途开口插话（Barge-in） THEN System SHALL 立即中断客户端当前音频播放代次（`stopOutputGeneration`），并透传实时音频流让 Gemini Live 原生打断当前回复，无须等待上一句播完。
4. WHEN 未配置 Gemini API Key、用户手动选择 `classic` 模式、处于企业空间、或 Gemini Live 建连失败 THEN System SHALL 自动回退到现有经典语音链路（Spec 002），对 iOS、Android 及现有桌面端客户端保持 100% 向后兼容。

### 需求 2：长会话连续性与双向转写落库

**用户故事：** 作为长时间语音聊天或控屏的用户，我希望通话聊满十几分钟甚至半小时也不会突然断线，而且聊过的内容能在聊天窗口里留下清晰文字记录。

#### 验收标准

1. WHEN 建立 `GeminiLiveSession` THEN System SHALL 在 `setup` 中启用 `contextWindowCompression`（滑动窗口压缩）、`sessionResumption`（会话续传）以及 `inputAudioTranscription` 与 `outputAudioTranscription`（双向转写）。
2. WHEN Gemini Live 发送 `sessionResumptionUpdate` 句柄或 `goAway` 即将轮换连接的预告 THEN System SHALL 缓存最新句柄并在后台无缝建立新 WebSocket 续传逻辑会话，客户端语音通话不中断、不丢失当前上下文。
3. WHEN 收到用户输入转写与模型输出转写 THEN System SHALL 实时向客户端推送字幕事件（兼容现有 `transcript.partial` / `transcript.final` / `reply.message` 协议）并按轮次持久化到聊天记录中，保持图文与语音时间线统一。

### 需求 3：重任务后台异步委派给 `pi-agent`（非阻塞）

**用户故事：** 作为正在与机器人语音聊天或操控电脑的用户，当我顺口安排一个复杂任务（如查资料、跑脚本、整理文件、调用外部插件）时，我希望机器人立刻把它甩到后台去做，自己不卡壳，继续陪我聊或继续操作电脑，干完后再自然告诉我。

#### 验收标准

1. WHEN 建立 `GeminiLiveSession` THEN System SHALL 在 `setup.tools` 中声明 `dispatch_background_task`（以及 `check_background_task`、`cancel_background_task`），并显式设置 `behavior: "NON_BLOCKING"`。
2. WHEN Gemini Live 发出 `dispatch_background_task` 工具调用 THEN System SHALL 在 `100 ms` 内校验并异步提交一个后台 `pi-agent` 任务（保留 `pi-agent` 全部工具、文件、插件与技能能力），同时保持实时音频流与控屏完全不阻塞。
3. WHEN 后台 `pi-agent` 任务完成、失败或需要用户拍板，且原语音会话仍在线 THEN System SHALL 将精简结果摘要通过 `toolResponse` 或 `clientContent` 回送给 `GeminiLiveSession` 并指定 `scheduling: "WHEN_IDLE"`，让实时模型在当前话语空档自然口播汇报。
4. WHEN 后台 `pi-agent` 任务完成时用户已经挂断语音通话 THEN System SHALL 将完整结果直接投递到该机器人的普通文字聊天窗口，确保后台工作绝不因挂断电话而丢失。

### 需求 4：通话记录静默回写消化（绝不二次回复）

**用户故事：** 作为同时使用文字聊天和实时语音的用户，我希望挂断电话后机器人能真正记住刚才语音聊过的所有决定和偏好，但绝不要在我挂断后突然再弹一堆重复回复。

#### 验收标准

1. WHEN 实时语音通话结束（正常挂断、异常断开或超时关闭），且期间至少产生 1 轮有效对话或屏幕/后台操作 THEN System SHALL 生成一份结构化通话摘要（讨论要点、新事实/偏好、已完成屏幕操作、后台任务状态、待跟进承诺）连同精简转写记录，投递给 `pi-agent` 执行一次静默消化轮次（`requestSource: "voice-digest-silent"`）。
2. WHEN 一次实时语音通话持续超过 `10` 分钟 THEN System SHALL 每 `10` 分钟增量执行一次静默 checkpoint 消化（带游标去重），避免异常崩溃导致长通话记忆全部丢失。
3. WHEN `pi-agent` 执行 `voice-digest-silent` 静默消化轮次 THEN System SHALL 同时满足三项硬约束：
   - 工具目录仅开放记忆读写工具（如 `RecallMemory`、`UpdateMemory`），**硬性移除** `SendToUser`、`ReactToMessage`、`HostScreen`、`Computer`、`Shell` 等外发与副作用工具；
   - `isDeliveryOwed("voice-digest-silent")` 返回 `false` 且禁用 `directTextReply`；
   - 系统提示明确要求仅消化上下文与按需更新长期记忆，不得向用户输出任何回复消息。

### 需求 5：实时语音控屏启用、帧流直连与精简 AX 控件表

**用户故事：** 作为个人空间 macOS 桌面端用户，我希望在实时语音通话中一键开启“语音控屏”，让 Gemini Live 实时看见我的屏幕和可交互控件，像 GPT Skydive / freefall Live 一样边聊边精准帮我操作电脑。

#### 验收标准

1. WHEN 用户在个人空间 macOS 桌面端处于实时语音通话中，且已开启 Spec 021 的本机屏幕控制总开关并具备系统权限 THEN System SHALL 在通话控制栏提供显式的“语音控屏”开关（默认关闭）；处于企业空间、非 macOS 端或开关关闭时隐藏/禁用该入口，服务端强校验拒绝（`screen_space_unsupported` / `screen_off` / `permission_missing`）且不影响纯语音通话。
2. WHEN 用户开启“语音控屏” THEN System SHALL 激活桌面端变化门控帧流保活（`POST /v1/screen/voice-session`），仅在屏幕画面真实像素变化时向 Gemini Live 推送最新 1280 宽 JPEG 帧，严格限速 `≤ 1 fps`（静止时 `0 fps`）；关闭开关、挂断通话或触发 `Esc×2` 后 1 秒内停流并清空服务端帧缓存。
3. WHEN 桌面端执行控屏或在活跃窗口切换/变化时 THEN `screen-input` SHALL 支持 `axList` 命令，提取当前前台或指定窗口至多 `40` 个可交互控件的精简元数据（序号、角色、标题/标识、1280 帧中心坐标，兼容原生 App、Electron 与 Edge/Chrome `AXWebArea`，绝不读取 `AXSecureTextField` 内容），供实时模型按控件 ID 执行 Background 模式（`ax_press`/`ax_focus`/`ax_insert_text`）或精准坐标点击，优先不抢占用户鼠标。
4. WHEN 实时模型调用 `host_screen` 工具执行动作 THEN System SHALL 直接经服务端 `MachineRelay` 路由到绑定 Mac 的 `ScreenController`（不经过 `pi-agent`），自动同步最新帧几何（遇 `frame_stale` 自动补截一帧），并返回动作结果与精简状态供模型继续对话。

### 需求 6：免模型语音急停、高频即时指令与多通道安全仲裁

**用户故事：** 作为把 Mac 交给语音实时模型操控的用户，我希望只要喊一声“停”就能在 200 毫秒内立刻刹车，同时键盘 `Esc×2`、动鼠标接管和高风险确认窗始终拥有绝对否决权。

#### 验收标准

1. WHEN 语音控屏处于活跃状态，且 `inputAudioTranscription`（或本地快捷流式转写）命中急停词（如“停”“停止”“别动”“stop”，长度 ≤ 6 字） THEN System SHALL 绕过模型等待，立即中止在途 `HostScreen` 调用、向桌面端发出 `screen_control.stop` 释放全部按键并锁入 `stopped` 状态，同时中断当前音频输出并简短提示“已停止”。
2. WHEN 语音控屏处于活跃状态，且命中确定性免模型高频短指令（向下/向上滚动、撤销 `meta+z`、回车 `Return`、返回 `meta+[`）且无复杂复合语义 THEN System SHALL 可通过本地快路径直接派发到 `MachineRelay` 执行，并同步以 `SILENT` 上下文告知实时模型已执行该动作（避免模型重复操作）。
3. WHEN 用户在 Mac 上按下 `Esc×2`、移动鼠标触发 `user_took_over`、点击提示条“停止”或关闭总开关 THEN System SHALL 立即中止动作并通知 `GeminiLiveSession` 当前已停止/接管状态，后续控屏工具调用全部拒绝，直到用户手动恢复。
4. WHEN 实时模型发起的任意动作命中 Spec 021 高风险规则（发送、删除、付款、输入凭据） THEN System SHALL 在 Mac 屏幕弹出倒计时确认窗，并以语音提醒“请在屏幕上确认或取消”；用户口头说“确认”绝不绕过本机确认窗。

### 需求 7：隐私与安全边界

**用户故事：** 作为个人 Mac 用户，我希望实时语音与控屏全程守住隐私底线：密码框不读、敏感输入与截图不进日志、挂断后麦克风和屏幕采集立即彻底关闭。

#### 验收标准

1. WHEN 实时语音或控屏运行 THEN 服务端与桌面端结构化日志 SHALL 仅记录白名单元数据（`sessionId`、`turnId`、`machineId`、`engine: "gemini_live" | "classic"`、`route`、各阶段耗时、`action`、`result`、`reasonCode`），严禁写入截图 base64、音频原始字节、用户输入正文、密码框内容或网页正文。
2. WHEN `axList` 提取窗口控件表 THEN `screen-input` SHALL 跳过或仅标记 `secure: true` 而不读取任何 `AXSecureTextField` 的 `AXValue`。
3. WHEN 语音会话结束、断开或桌面端退出 THEN System SHALL 在 `2` 秒内确保麦克风采集、屏幕帧流采集、辅助进程监听与上游 Gemini Live WebSocket 全部关闭，服务端内存最新帧立即清除。

### 需求 8（阶段 3）：多供应商实时引擎抽象

**用户故事：** 作为未来希望切换 OpenAI Realtime 或企业 Hub 统一实时多模态网关的用户，我希望实时语音控屏的核心协调逻辑不写死在 Gemini 协议里。

#### 验收标准

1. WHEN 后续接入 OpenAI Realtime 或企业 Hub 实时模型透传 THEN System SHALL 通过统一的 `RealtimeVoiceBrain` 适配器接口接入，复用全部上下文预热、后台异步 `pi-agent` 委派、静默消化、AX 控件表与安全闸门逻辑，无需改动桌面端或客户端语音协议。

## 非功能需求

### 非功能需求 1：性能与实时性

1. **普通实时语音首包回应**：用户说完停顿后到听见 Gemini Live 首包音频，目标 `300–600 ms`（取决于到上游 API 的网络 RTT，不再叠加 STT/pi-agent/TTS 串行延迟）。
2. **语音急停响应**：急停词命中到向桌面端发出中止指令 `< 200 ms`（本地/同城 RTT ≤ 30 ms）。
3. **实时控屏首动作**：模型决定执行 `host_screen` 到动作注入完成，单次动作往返目标 `600–1500 ms`（其中中继 + 桌面注入实测约 `75–150 ms`）。
4. **帧流带宽与 token 控制**：开启控屏后静止画面推帧 `0 fps`（`0 kbps`），变化画面严格 `≤ 1 fps`（`≤ 1.2 Mbps`），不造成音频卡顿，且开启滑动窗口压缩后可稳定持续通话 `≥ 30` 分钟。

### 非功能需求 2：可靠性与向后兼容

1. 保持 `outcomego-voice.v1` 二进制音频帧格式与基础控制消息向后兼容，iOS/Android/旧桌面端无需强制升级即可受益于普通实时语音的 Gemini Live 全双工加速。
2. Gemini Live 上游 WebSocket 10 分钟连接轮换对用户无感；若续传失败或上游故障，向用户清晰播报并允许无缝降级或重连，且保证所有按住的键盘/鼠标键已释放。
3. 后台 `pi-agent` 任务与通话生命周期解耦，通话中断不会杀掉正在进行的后台重任务。

### 非功能需求 3：可维护性与可观测性

1. 上下文字符预算（`3500 + 4500`）、帧率上限（`1 fps`）、`axList` 控件上限（`40`）均为集中配置常量，方便按实测效果微调。
2. 每轮记录分阶段白名单延迟指标（`setupMs`、`seedChars`、`firstAudioMs`、`toolDispatchMs`、`digestDurationMs`、`resumptionCount`），便于量化调优。

## 成功定义

- 个人空间普通实时语音通话实现亚秒级开口、随时自然插话、开场即带机器人人设与近期对话上下文，挂断后静默沉淀记忆且零重复回复。
- 通话中安排的重任务可非阻塞甩给后台 `pi-agent`，不打断当前聊天或控屏，完成后自动插空汇报（挂断则回落文字聊天）。
- 个人空间 macOS 实时语音控屏可边看边说边精准操作原生 App、Electron 与浏览器网页，语音喊“停” < 200 ms 生效，全面满足 Spec 021 安全与隐私红线。
