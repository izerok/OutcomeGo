# 技术设计 · 002.2 本地语音对话与交互优化

状态：草案。对应[需求 1～11](requirements.md)和[实施任务](tasks.md)。下文中的扩展字段、服务与事件均为拟新增内容。

## 1. 概述

### 1.1 已有能力与问题

[VoiceService](../../apps/server/src/services/voice-service.ts) 管理会话、转写提交、群聊及播报。[VoiceVad](../../apps/server/src/services/voice-vad.ts) 在同一帧可同时产生 started 和 barge_in。当前处理先创建回合，随后重置 VAD，导致检测器忘记发言而识别流仍打开。模拟 400 ms 发言后静音缺 ended，620 ms 会再次 started。只验证过合成帧事件序列，完整通话需补测。

另一个缺口是 onHello 的同名参数遮蔽外层 echoCancellation。即使客户端报告 false，检测器仍可能读到 true。即便仅修正参数，当前检测器也只抑制 barge_in，仍可产生 started。需在送入检测器之前处理播放期输入。

[语音契约](../../packages/contracts/src/voice.ts) 和[提供商注册表](../../apps/server/src/services/voice-provider-registry.ts) 将两种能力绑定。providerId 对未知值回退火山引擎，当前 finish 异常被折叠为空结果。把本地模型名称直接写入旧枚举会同时破坏路由、数据库约束和旧端表单。

### 1.2 保持的边界

沿用票据、Origin、所有者、会话租期、已有认证会话最多三路、最多六名指定参与者、outcomego-voice.v1 和 18 字节帧头。保持 20 ms 单声道 Opus，输入 48 kHz，输出 24 kHz。旧语音笔记走独立批量转写接口。002 的确定抢话语义不变，002.2 在确定前增加可恢复阶段。

## 2. 架构

### 2.1 数据流

```text
桌面 / 浏览器 / 手机 ──票据和 Opus──► OutcomeGo Server
    ▲                                  │ 解码、16 kHz PCM、VAD、按轮收音
    │                                  ▼
    │                             STT ──► 最终文字
    │                                      │ acceptTranscript
    │                                      ▼
    │                               私聊或群聊 → 原 Agent
    │                                      │ 可见消息、已有旁白
    └──字幕和 Opus ◄── 代次队列 ◄── TTS ◄── 分句与音色选择

STT 和 TTS 各自选择：已有云适配器 / 用户兼容地址 / voice-local
```

### 2.2 职责

| 模块 | 输入和输出 | 约束 |
| --- | --- | --- |
| VoiceSettingsService | 设置 → 已验证的会话配置 | 只在创建时解析，密钥不进返回值 |
| VoiceSessionConnection | 帧、控制事件 → 有序音频输入及播放确认 | 控制消息不排在慢推理后面 |
| VoiceService | 每轮音频 → 最终文字、消息、可听回复 | 保留一份回合状态和一份输出代次 |
| 识别、合成适配器 | PCM 或文本 → 转写或统一 PCM | 封装协议、重采样、取消和错误 |
| 可选 voice-local | 内网推理与模型管理请求 → 结果、状态 | 只管理模型，无权访问聊天库或 Agent 工作区 |

### 2.3 落地顺序

独立修复输入生命周期后，按 §3.1～3.3 开放外部兼容服务。再用相同音频接口连接 §3.4 受管理的模型服务。§4 的队列不依赖具体模型。任务依赖见[实施清单](tasks.md)。

## 3. 组件和接口

### 3.1 设置、数据模型与兼容性

覆盖需求 4、6、9。下列自定义配置仅适用于个人服务器。若接入企业空间，依服务端可信空间上下文统一提供语音与旁白模型，员工设置响应不含模型详情。设置写入、探测、模型管理、会话覆盖均拒绝员工自定义参数。无法确认企业授权时暂停受影响能力，不回落到个人配置。本期用模拟空间上下文验证，不新增 Hub 接口。

沿用对外 GET/PUT /api/v0/server-settings/voice，内部[路由](../../apps/server/src/routes/voice.ts)为 /api/server-settings/voice。以下为新端在旧字段外发送的扩展示例，地址指向用户配置的兼容服务。

```json
{
  "interaction": { "endSilenceMs": 1200, "vad": "energy", "allowInterrupt": true, "recoverNoise": true },
  "routing": {
    "localOnly": false,
    "stt": { "kind": "compatible", "baseUrl": "http://asr:8000/v1", "model": "whisper", "language": "zh" },
    "tts": { "kind": "volcengine", "model": "", "voice": "zh_female_vv_uranus_bigtts", "language": "zh-CN" }
  }
}
```

| 位置 | 拟新增字段 | 约定 |
| --- | --- | --- |
| VoiceSettings 全局行 | interaction、routing 可空 JSON | 校验后存储，无密钥。空路由从旧字段派生两侧，无须批量改写 |
| 同一行 | encryptedSttKey、encryptedTtsKey 可空字符串 | 只保存兼容地址的独立密文，云端复用原密钥 |
| VoiceSession | routeSummary 可空 JSON | 保存非敏感的两侧类型、模型标识和交互参数，供查询和诊断，不存地址与密钥 |
| VoiceTurn | 复用 providerMetadata | 写实际两侧类型、时长和安全错误分类，旧行仍可读 |
| 设置响应 | capabilities、interaction、routing、effectiveRoute | capabilities 声明 splitSpeech、pauseOutput、pushToTalk、managedModels；effectiveRoute 只读，返回实际两侧及可用性 |

- 保留原 enabled、defaultProvider、providers 两个键及旧云端字段。VoiceSettings.provider、VoiceSession.provider 和旧消息 provider 都保留合法旧值，仅作兼容投影。实际调用只读已解析路由。保持 [raw-schema.sql](../../packages/db/prisma/sql/raw-schema.sql) 的旧 CHECK，新增列走 [Prisma](../../packages/db/prisma/schema.prisma) 与增量 SQL，核对 [部署程序](../../packages/db/scripts/deploy-schema.ts) 新库和升级两条路径。
- kind 取 volcengine、deepgram、compatible、managed。云端读取原服务地址和凭据，扩展中模型为空使用该侧自己的默认值。compatible 要求 baseUrl 和 model，TTS 提供 voice 和 format（pcm 默认、wav 可选）。managed 仅接受清单中的 model 和 voice，不接受自定义地址。未知值报错，删除未知值自动选云的路径。
- 扩展块和密钥的解析须保留字段存在性，不经把 null 变为空串的 optionalString。interaction 为 null 恢复默认值。扩展块省略时保留，传入时整块校验并原子替换。routing 为 null 表示明确恢复旧组合并删除兼容密钥。旧端 PUT 更新旧字段与总开关，保留扩展和密钥，不能更改有效的独立选择。扩展启用校验按有效两侧执行，不要求无关旧云密钥。未设置独立路由时允许创建请求的旧 provider 覆盖默认值；有独立路由时拒绝冲突覆盖，报 voice_route_conflict。
- 从 [VoiceProvider](../../apps/server/src/services/voice-provider.ts) 分离 stt 与 tts 工厂，沿用 StreamingStt、StreamingTts。原两家实现可同时满足两接口。能力标记 partial、warmable、format 由适配器给出，不由用户猜测。
- 创建时解析并检查可用性，将含密钥的快照按会话 ID 仅存服务端内存，重连复用，关闭或过期清理。重启失去快照时结束活动语音并要求重新拨入，已提交的消息及执行继续。新配置通常下次生效；切换仅本地、撤密钥、禁用服务时立即关闭受影响的旧语音连接、预热池和在途请求，吊销票据，禁止旧快照再次使用。

### 3.2 兼容服务与音频格式

覆盖需求 5、7。baseUrl 含版本前缀，去末尾斜线再拼路径。由服务端访问，容器的 localhost 指向本容器。管理端测试已保存配置，沿用同一认证与端点策略。

| 请求 | 输入 | 返回与限制 |
| --- | --- | --- |
| POST {baseUrl}/audio/transcriptions | multipart 的 file 为 16 kHz 单声道 PCM16 WAV，model 必填，language 按需传递 | 读取 JSON text，空文本清空暂存字幕，非预期结构报错 |
| POST {baseUrl}/audio/speech | JSON 的 model、input、voice、response_format | 读取分块或整段 PCM/WAV。拒绝未协商压缩格式，不能把文件头当音频 |
| POST /api/v0/server-settings/voice/check | stage 为 stt 或 tts，可选 preview | 固定短样本，无用户录音。普通响应含 stage、ok、latencyMs、code，试听成功返回 audio/wav。无会话、消息或 run |

批量 STT 的 pushPcm 只缓冲，finish 只上传一次。60 秒包含送入模型的预录，最多 1,920,000 字节裸音频。到上限时封口，不裁掉已发言内容。云端继续流式推送。TTS 按句请求，裸 PCM 固定 24 kHz 单声道 s16le，WAV 按块解析 fmt 和 data，支持 16 位单/双声道 8～48 kHz，混为单声道后连续重采样。跨块保留奇数字节与重采样相位，960 字节一帧，最后一帧不足补零，截断样本报错。

每轮持有独立取消信号。识别请求 15 秒、合成首包 10 秒、分块空闲 10 秒超时；单段合成最多 30 秒和 16 MiB，超过限制终止并保留文字。按句优先在标点处分割，过长按 160 个 Unicode 码点拆分。失败不向另一家重发，取消中止网络读取和等待中的合成。探测超时 10 秒，冷加载由模型状态单独表示。

### 3.3 数据去向和凭据

覆盖需求 6。复用 [voice-settings.ts](../../apps/server/src/services/voice-settings.ts) 的密钥加密与脱敏。请求中各侧 apiKey 省略保留、null 删除、非空替换，响应仅给 configured 及最多末四位，短密钥完全遮蔽。地址或类型改变必须清除旧密钥或显式换新，禁止重定向，拒绝嵌入凭据、查询参数和片段。支持管理员配置的内网 HTTP，跨不可信网络提示使用 HTTPS。

localOnly=true 时保存、会话创建、连接测试、试听、预热、旁白合成和重试共用同一解析函数，两侧必须 managed。固定使用部署内网服务，禁用外部转发，不能凭 URL 名称认定为本地。设置 PUT 从直接调用 settings.save 改经 VoiceService.saveSettings 协调。校验通过后串行保存，切换期间阻止受影响旧路由签票、升级和发起新请求。写库失败保留原配置；成功后发布新快照，清除旧 tickets，关闭对应 connections，通过 onClose 释放 ttsPool 和识别、合成资源，取消进行中的测试与预热。清理后才确认成功；若清理失败，保持旧路由禁用并明确报错，不得自动恢复旧路由。模型下载由用户单独触发，下载请求不含会话数据。推理进程不记录或持久化音频、请求正文，禁止把端点、令牌与识别文字写到错误日志。外部兼容服务的数据保留由其运营者决定。

### 3.4 可选本地模型服务

覆盖需求 7、8。拟在 docker-compose.yml 增加 voice-local 服务及同名 profile。默认关闭，不加入 server 的必需依赖，不暴露宿主端口。与 server 共用内网，独立命名卷只存模型和校验清单。使用宿主机自建服务时文档说明 Linux host-gateway 的可选配置，不默认修改网络。无需 Docker socket。仅服务端持有内部管理凭据。

初版以 CPU、sherpa-onnx 独立进程为验证对象，先验证 Linux amd64，再验证 arm64。固定运行时版本和镜像摘要。内部 /v1 复用 §3.2 音频接口。管理操作经同一服务端设置鉴权，转发到受管理服务，客户端不得直连。

| 拟新增外部接口 | 行为 |
| --- | --- |
| GET /api/v0/server-settings/voice/models | 返回服务健康、目录版本、模型标识、用途、语言、音色、大小、已收字节、状态、错误及当前占用 |
| POST /api/v0/server-settings/voice/models/actions | 输入 modelId 和 download、cancel、warm、unload 之一。按模型合并重复操作，返回 202 和当前状态，活动使用时卸载返回 409 |
| 内部 GET /health、GET /models、POST /models/actions | 探活区分进程存活与模型就绪；外部不可设置下载地址或本机路径 |

模型目录固定版本、来源、许可、平台、文件大小与 SHA-256。只展示已验证的组合。下载前检查空间，临时目录下载，60 秒无数据失败，校验全部通过后原子切换，失败或取消只清临时文件。磁盘状态为未安装、下载中、校验中、已安装或失败；内存状态为未加载、加载中、就绪或失败。服务重启重新核对磁盘，缓存不随主数据库备份，恢复后按清单重新获取。禁网部署可预置同一目录并离线校验。主镜像不带权重。

### 3.5 性能和选型

覆盖需求 8。先对 SenseVoice Small、Qwen3-ASR 0.6B、Whisper large-v3 turbo 及 Kokoro 普通话音色做同语料对比。识别验证数字归一化、标点、中英混说；合成验证中文前处理、多音字、人名、金额和音色切换。Supertonic 仅评估已验证语种。若无合格中文合成，不启用该组合，继续允许用户显式选兼容服务。模型及依赖的分发条件逐项记录，独立实现，不复制参考产品源码。

托管模型在拨入时准备识别、用户开口时预热合成，预热只加载模型，不调用 Agent 或生成多余内容。每个模型共享一次加载，活动引用归零后按 release、balanced（默认 300 秒）、resident 执行。设置字段 retention 随 routing 保存，仅对托管模型有效。资源不足先释放空闲模型，仍不足报忙。默认每模型一个推理槽、最多两项排队，排队超过 2 秒返回忙。开始录音前报告加载状态，模型就绪后再接通。

云端保留 [WarmTtsPool](../../apps/server/src/services/voice-tts-warm.ts)，HTTP 不建立空合成请求。首句优先，最多提前准备一句，尊重 §4.4 播放背压。只有首段尚未产出音频的失效预热连接可在同一路由重连一次。首句减少推理步数须先对对应模型做听感验证。
### 3.6 界面和能力协商

覆盖需求 2、3、9。桌面和托管 Web 复用[实时语音设置](../../apps/desktop/src/renderer/components/outcomego/settings/realtime-voice.tsx)。Android 更新 [LiveFeatureGateway](../../apps/android/app/src/main/kotlin/com/outcomego/features/LiveFeatureGateway.kt)、设置页和 [KMP 状态](../../mobile/shared/src/commonMain/kotlin/com/outcomego/mobile/core/LiveVoice.kt)。iOS 同步[设置](../../apps/ios/Sources/App/RealtimeVoiceSettingsView.swift)及[会话](../../apps/ios/Sources/Core/LiveVoiceSession.swift)。

企业员工端隐藏模型、地址、密钥、音色配置、试听、模型管理和 narrationModel，无法隐藏入口的旧端不得进入企业空间。托管 Web 沿用当前无桌面桥时的 macos 兼容取值，不增加旧服务端不识别的 web 枚举；真机验收单独记录浏览器环境。个人空间界面从上到下显示总开关、实际数据去向、两侧服务和测试、模型管理、交互、诊断。切换仅本地时提示会结束不符合要求的通话。编辑后清除旧测试结果，保存后才能测试；失败保留输入，提供重试。机器人音色表单读取实际 TTS。托管 Web 依据安全上下文和实际麦克风能力显隐，不能用平台字符串推断。无权限时显示系统设置指引，HTTP 无能力时提示 HTTPS 或 localhost。

GET 设置无 capabilities 时沿用旧表单和旧 hello，不发送扩展。支持时在 hello 增加 features 字符串数组，ready 返回交集。只向双方声明的能力发送新控制消息。保留原 version、sessionId、sequence，按连接递增；新增 output.hold、output.resume 携带 generation、turnId，ptt.start、ptt.end、ptt.cancel 携带同一次按下的 pressId。切换输入模式用 input.mode（open 或 hold），服务端以 input.mode_ack 确认，未确认继续旧模式。仅空闲时切换，忙时提示稍后再试。旧端保持开放麦克风。

## 4. 数据与状态模型

### 4.1 回合和并发

覆盖需求 1。当前 [WebSocket 回调](../../apps/server/src/services/voice-session.ts) 异步分发。按连接串行处理解码、检测及输入控制，输入队列最多 50 帧，超限明确报错并结束连接。播放确认、挂断和取消不等慢请求。STT 建连按轮共享同一 Promise，帧按序发送。每轮对象持有 ID、STT、部分和最终文本、计时、终止标记。关闭输入时先分离当前轮再异步 finish，最多一轮收音、一轮等待结果；提交按起句顺序，满载拒绝新轮并清晰提示，禁止合并音频。

| 状态 | 事件 | 动作 |
| --- | --- | --- |
| 空闲 | 起句 | 分配 turnId，先送 600 ms 预录，再送当前帧且只送一次 |
| 收音 | 同帧出现抢话 | 仅改变输出状态，不重置检测器或替换当前轮 |
| 收音 | 静音达标、时限或松开 | 封口一次，解绑输入，结束检测，异步等待最终结果 |
| 等结果 | 有效文字 | 通过 acceptTranscript 提交；使用既有 voice:sessionId:turnId 结构的幂等键 |
| 等结果 | 空白、语气词或失败 | 清除对应暂存字幕，失败另报分类错误，不产生空消息 |
| 任意 | 断开、显式取消、关闭 | 中止未接受的识别、定时器和待播输出；忽略旧连接或已终止回调 |

按 sessionId 校验 turnId 归属。重复结果共用一次提交，唯一键冲突重新读取本会话原结果，提交失败不能误报成功。下一轮使用独立缓冲，不能用共享 finalSttText 或计时对象覆盖上一轮。

### 4.2 断句与按住说话

覆盖需求 2。endSilenceMs 预设 500、900、1500、2500 和自定义，默认 650。以解码样本计时，达到参数的首个完整帧结束。保留能量模式的 RMS 1400、起句累计 300 ms、音节容差 100 ms。短于起句门槛的发言可使用按住说话。

按住模式只在按下至松开间上送，服务端按序处理开始、音频、结束；不取按下前预录，不根据静音提前切句，明确取消、指针移出取消区域、失焦或系统中断丢弃未提交轮。重复按下、迟到松开、过期 pressId 不开新轮。60 秒封口并提示，须再次按下。按下时可显式暂停播报，无 AEC 时先由用户停止播放再开麦。设备本地记住偏好，能力缺失时提示且不自动开放原本仅按住录音的麦克风。

### 4.3 候选插话与确认

覆盖需求 3。会话输入与输出状态独立。interaction.vad 默认 energy，可选 silero。Silero VAD v5 作为服务端本机可选检测器，独立工作线程按连接保留模型状态，16 kHz 分窗，初始以 512 样本、概率 0.5、连续三窗为试验参数，保留预录并按真实样本时间断句。避免静音以外的低音量被 RMS 先行拒绝。模型需单独校验与加载，失败退回 energy 并在 ready 标记实际模式和原因，不上传额外音频。检测器故障在轮间切换，当前轮保留末尾与时限。

- 默认允许打断和误判恢复。onHello 接收完整握手消息并写入连接唯一的 AEC 状态，移除未读取的 echoes 映射。无 AEC 或禁用自动打断时，在空闲输入进入播放阶段清空预录并跳过检测和预录写入；已有收音轮结束后才开始外放。播放期间不以麦克风输入触发新轮，不把播放尾音放进预录。显式停止始终有效。
- 首次候选记录当前代次与 turnId。支持 pauseOutput 且恢复开启时发送 output.hold，客户端冻结播放游标、保留未播帧，服务端暂停派发、冻结播放等待计时并阻塞合成读取，控制通道仍可用。候选期间不发 barge_in 或 audio.stopped。旧端或关闭恢复时继续播放直至确认。
- 有效 partial（沿用 isMeaningfulTranscript）或有效最终结果确认打断。仅最终结果可以提交消息。整轮模型没有 partial，暂缓最多两秒，到时无有效文字先恢复，仍继续收音，最终有效时再停止仍属该候选的输出。候选每轮仅一次，噪声不得循环暂停。无效终态提前恢复。已确认打断后若最终无效，遵守 002，旧执行继续、后续仅展示文字。
- 恢复只针对同连接、同候选、同代次，从未播放处继续并恢复计时。确认时取消该代次的合成与预取，调用 stopOutputGeneration 一次，发送携带**被停止的旧代次**的 barge_in 与 audio.stopped。客户端去重并丢弃旧帧。旧候选永不影响新代次。断线、手动停止、挂断清除候选和定时器，禁止迟到恢复。

### 4.4 群聊、字幕和断线

覆盖需求 10。保留 [VoiceReplySource](../../apps/server/src/services/voice-reply.ts)、群聊投递和现有旁白逻辑。点名、接力、静默、去 @、边写边读与最终消息差额对账沿用 002.1。选音按发言 Bot 的兼容音色、当前 TTS 默认音色顺序，managed 按清单校验，兼容服务不认识的音色在未发声且明确报音色错误时才回退一次。同一段已发声不重播。speakerBotId、字幕和播放队列一起暂停或作废，按实际可听顺序切换。

[VoiceMediaQueue](../../apps/server/src/services/voice-media.ts) 继续执行 1 秒前瞻、2 秒队列硬上限和确认超时。ack 只接收同代已发序号，不得推进未播放位置。输出满时等待而非无限缓存，超时终止音频并保留文字。重连换票，废弃旧连接回调和未播帧，不重放问候或旧语音。已受理的消息通过既有历史对账，断线不重复创建 run。

## 5. 错误处理与交付

### 5.1 错误分类

沿用 ApiError 和 WS error 的 code、message、retryable，错误文案由客户端本地化。保留原鉴权、票据、并发与过期错误。

| 错误码 | 场景 | 用户恢复 |
| --- | --- | --- |
| invalid_json / invalid_request | 保持 parseBody 的 400 JSON 解析或结构错误 | 指明请求格式有误，不透出原始请求 |
| invalid_voice_settings / voice_route_conflict | 400 语义校验错误或 409 覆盖冲突 | 标记具体字段，重新读取有效路由 |
| voice_model_not_ready / voice_model_busy | 409 未安装或 503 繁忙 | 查看模型状态或稍后重试 |
| voice_stt_failed | 识别超时或上游失败 | 清除本轮，提示重说，禁止自动重复上传 |
| voice_tts_failed / voice_format_unsupported | 合成失败或格式非法 | 继续展示文本，提示检查合成配置 |
| voice_input_overflow | 输入背压耗尽 | 回收连接并提示重新拨入 |

### 5.2 上线顺序和回退

覆盖需求 11。先备份设置及数据库并验证恢复，再增量加列和部署服务端，随后更新客户端，最后按需启用本地服务。默认部署不变。会话先按旧组合回归，再接受显式独立设置。切换配置失败保留上一版本，模型更新失败保持原清单。

优先在当前版本停用异常适配器。仅本地用户停用实时语音，禁止隐式退回旧云端。需要回滚旧二进制时先关闭总开关、结束通话与票据，核验旧版本不会自动启用，不运行会删新列的旧版 schema 同步。保留扩展列、历史和加密密钥。恢复新版后重新校验路由，由用户重新启用。若旧版部署要求旧结构，则使用隔离备份演练恢复，禁止覆盖现网新增消息。

## 6. 正确性属性

1. 任意输入交错，每轮至多一次最终提交，并以接受、丢弃或取消之一结束。对应需求 1、2、10。
2. 已停止的代次永不恢复，候选暂停不改变已播放位置。对应需求 3、10。
3. 所有音频、试听及旁白合成均经过同一有效路由。限制本地时云语音请求计数恒为零。对应需求 4～7。
4. 释放一次会话不卸载其他会话使用的模型，卸载后再次预热不重复下载。对应需求 7、8。

## 7. 测试策略

单测使用虚拟时钟、PCM 帧、可取消的假适配器和固定 HTTP 响应。集成测试覆盖真实 Opus、WS、一次性数据库与可控的 Agent 回复。设备测试覆盖喇叭、耳机、蓝牙、权限、生命周期和新旧端互通。具体命令、样本、阈值和需求映射见[验收矩阵](docs/20261215-语音验收与追踪矩阵.md)。

## 8. 风险与待确认项

| 决策 | 当前基线 | 决策依据与责任 |
| --- | --- | --- |
| 中文模型 | 不预选未经实测的模型 | 任务 3.2 由推理实现负责人记录质量、许可和硬件实测，无法通过则保留外接服务 |
| 缓冲与噪声 | 暂停最长两秒；慢识别可能导致先恢复后停播 | 任务 1.3 和 4.1 由音频负责人记录整轮与流式差异，评估是否调参 |
| 使用范围 | 先做服务器推理 | 端侧协议涉及文本上行、设备资源和重连，见[后续设计](docs/README.md) |
