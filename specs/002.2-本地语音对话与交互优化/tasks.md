# 002.2 实施任务清单

状态：主体开发与确定性验证已完成，独立复核 22 项问题已全部修复并重验；真机声学与大模型权重硬件实测待用户授权后执行（见任务 3.2 与 4.1）。按[需求](requirements.md)、[设计](design.md)、[验收矩阵](docs/20261215-语音验收与追踪矩阵.md)与[开发验收报告](docs/20261215-本地语音开发与验收报告.md)追踪。

状态依次使用 TODO、IN_PROGRESS、DONE，受阻用 BLOCKED 并记录原因。开始任务时更新状态，完成后勾选并附日期、测试环境、命令和证据。下列同目录文件沿用前一个完整路径的目录。每阶段最后一个任务包含阶段检查。

## 阶段 1 · 稳定输入和插话

- [x] 1.1 复现并修复短插话的回合悬空
  - 状态：DONE
  - 先依赖什么：无
  - 开始前先看：[需求 1](requirements.md)、[设计 §4.1](design.md)、[验收 V1](docs/20261215-语音验收与追踪矩阵.md)
  - 主要改哪里：apps/server/src/services/voice-service.ts、voice-session.ts、voice-vad.ts、voice-turn-controller.ts
  - 这一步做什么：先记录旧事件序列，再隔离每轮识别、计时与取消。延迟上一轮回调验证下一轮不串音。
  - 范围边界：不改模型和打断策略。
  - 怎么算完成：每轮恰好一个终态，重复回调不重复入库。
  - 怎么验证：播报中输入达到起句条件的 300、400、620 ms 语音并静音，每组只开一轮、结束一次、最多提交一次。按 V1 执行其余边界和回归检查，记录实际结果。
  - 完成证据（2026-12-15，macOS / Bun 1.4.4）：
    - 修改 `voice-vad.ts`（每轮最多发一次 `barge_in`、结束与超限完整复位）、`voice-session.ts`（按连接串行输入队列上限 50 帧超限报 `voice_input_overflow`+1013，`playback.ack`/`ping`/`stop`/`cancel_turn` 走快速通道）、新增 `voice-turn-controller.ts`（每轮独立 `sttPromise`/`finalText`/`timing`/`ended`/`aborted`，优先使用 `finish()` 累积结果避免 Deepgram 多分句丢失，支持 1 收音+1 等待按起句顺序提交，不吞 STT 异常，关闭取消全量 STT）并接入 `voice-service.ts`（修复 `acceptTranscript` 的 `sessionId` 归属校验与 `P2002` 唯一键竞态重读）。
    - 验证命令：`bun test apps/server/test/voice-turn-lifecycle.test.ts apps/server/test/voice-input-gate.test.ts apps/server/test/voice-media.test.ts apps/server/test/voice-generation.test.ts apps/server/test/voice-group-stream.test.ts` -> 63 pass, 0 fail；`bun run typecheck` -> 15/15 包通过。
  - 对应需求：`requirements.md` 需求 1 / 验收 1.1、1.2、1.3
  - 对应设计：`design.md` §4.1、§7

- [x] 1.2 使停顿和按住说话可配置
  - 状态：DONE
  - 先依赖什么：1.1
  - 开始前先看：[需求 2](requirements.md)、[设计 §4.2](design.md)、[验收 V2](docs/20261215-语音验收与追踪矩阵.md)
  - 主要改哪里：packages/contracts/src/voice.ts、apps/server/src/services/voice-settings.ts、voice-turn-controller.ts、voice-service.ts、packages/db/prisma/schema.prisma、三端通话控制（桌面/Web、Android/KMP、iOS）
  - 这一步做什么：新增 interaction 持久化和输入协商，分别测试阈值边缘、按键失焦及 60 秒封口。
  - 范围边界：不改变现有默认断句。
  - 怎么算完成：旧端照常通话，长停顿和按住模式只提交预期轮次。
  - 怎么验证：未配置仍按 650 ms 断句。允许 300～5000 ms 整数，超界拒绝保存。按 V2 执行其余边界和回归检查，记录实际结果。
  - 完成证据（2026-12-15，macOS / Bun 1.4.4 / JDK 21 / Xcode）：
    - 契约与数据库新增 `interaction`（默认 650 ms、300～5000 整数校验、预设 500/900/1500/2500、省略保留、`null` 复位），服务端与三端完成 `features` 协商、`input.mode`/`input.mode_ack`、`ptt.start`/`ptt.end`/`ptt.cancel`、去重防重入、滑出/Esc/失焦/切后台自动取消、60 秒封口与本地偏好持久化。
    - 验证命令：`bun test apps/server/test/voice-interaction.test.ts apps/desktop/test/live-voice-0022.test.ts`（26 pass, 0 fail）、`bash scripts/test-db.sh apps/server/test/voice-session.integration.test.ts`（pass）、`bash scripts/android/qa.sh unit`（247 pass）、`xcrun swift test --package-path apps/ios --filter LiveVoice`（22 pass）。
  - 对应需求：`requirements.md` 需求 2 / 验收 2.1、2.2、2.3
  - 对应设计：`design.md` §4.2、§7、§3.6

- [x] 1.3 实现候选暂停和人声检测
  - 状态：DONE
  - 先依赖什么：1.2
  - 开始前先看：[需求 3](requirements.md)、[设计 §4.3](design.md)、[验收 V3](docs/20261215-语音验收与追踪矩阵.md)
  - 主要改哪里：apps/server/src/services/voice-media.ts、voice-session.ts、voice-service.ts、voice-vad.ts、voice-silero-vad.ts、voice-silero-worker.ts、三端播放器与通话界面
  - 这一步做什么：修正握手参数遮蔽、清理 echoes，禁止无 AEC 播放期起句和写预录。用可控时钟验证误判恢复、超时、迟到事件、无 AEC 和检测降级。
  - 范围边界：不替代系统回声消除。
  - 怎么算完成：假噪声不丢输出，确认打断不可逆。通过 V1～V3 后结束阶段一。
  - 怎么验证：支持暂缓的客户端在疑似插话时暂停，误判恢复同一代次和播放位置，连续无效噪声最多暂缓两秒。按 V3 执行其余边界和回归检查，记录实际结果。
  - 完成证据（2026-12-15，macOS / Bun 1.4.4 / JDK 21 / Xcode）：
    - 修复 `onHello` 参数遮蔽与无效 `echoes` 映射；落实无 AEC/禁用打断播放期零 `turn.started`、零预录回声及播报前等待活动收音结束；实现服务端 `output.hold`/`output.resume`、2 秒虚拟时钟超时、ack 边界钳位与 `waitForPlayback` 计时冻结，确认打断严格先于 `transcript.final`；实现工作线程 `SileroVadEngine`（16 kHz 512 样本窗口、0.5 阈值、连续 3 窗）及模型缺失/损坏/运行故障自动降级回 `energy`；三端（桌面/Web、Android、iOS）均已实现无损播放暂停/恢复、过时代次 `reply.message`/`audio.started` 过滤及显式“停止播报”（`cancel_turn`）按钮。
    - 验证命令：`bun test apps/server/test/voice-interaction.test.ts apps/server/test/voice-turn-lifecycle.test.ts apps/desktop/test/live-voice-0022.test.ts`、`bash scripts/android/qa.sh unit`（247 pass）、`xcrun swift test --package-path apps/ios --filter LiveVoice`（22 pass）。
  - 对应需求：`requirements.md` 需求 3 / 验收 3.1、3.2、3.3
  - 对应设计：`design.md` §4.3、§7、§3.6、§4.4

## 阶段 2 · 独立语音服务

- [x] 2.1 分开识别与合成路由
  - 状态：DONE
  - 先依赖什么：1.3
  - 开始前先看：[需求 4](requirements.md)、[设计 §3.1](design.md)、[验收 V4](docs/20261215-语音验收与追踪矩阵.md)
  - 主要改哪里：packages/contracts/src/voice.ts、packages/db/prisma/schema.prisma、packages/db/prisma/migrations/202612150001_add_voice_local_and_interaction/migration.sql、apps/server/src/services/voice-provider.ts、voice-provider-registry.ts、voice-settings.ts、apps/server/src/routes/voice.ts
  - 这一步做什么：区分省略、空值和结构错误，增加独立工厂、可空扩展列和会话快照，测试旧行、旧 PUT 与交叉组合。
  - 范围边界：不扩展旧 provider 枚举。
  - 怎么算完成：旧云配置无损，重连保持原配置。
  - 怎么验证：原有两家云端组合继续工作。识别与合成可分别选择云端、兼容地址或托管在本实例的模型服务。按 V4 执行其余边界和回归检查，记录实际结果。
  - 完成证据（2026-12-15，macOS / Bun 1.4.4）：
    - 新增可空列 `VoiceSettings.(interaction, routing, encryptedSttKey, encryptedTtsKey)` 和 `VoiceSession.routeSummary`（保留旧 `provider` CHECK 约束）；拆分 `VoiceSttFactory`/`VoiceTtsFactory` 遍历全部 4×4 组合；实现严格省略/`null`/对象解析、未知枚举拒绝、`409 voice_route_conflict` 冲突拒绝与会话内存快照（普通路由变更不影响合规进行中会话重连）。
    - 验证命令：`bun test packages/contracts/test/voice.test.ts apps/server/test/voice-routing-and-privacy.test.ts apps/server/test/voice-settings.test.ts apps/server/test/voice-route.test.ts` -> 全量通过。
  - 对应需求：`requirements.md` 需求 4 / 验收 4.1、4.2、4.3
  - 对应设计：`design.md` §3.1、§7

- [x] 2.2 接入兼容语音接口并测试连接
  - 状态：DONE
  - 先依赖什么：2.1
  - 开始前先看：[需求 5](requirements.md)、[设计 §3.2](design.md)、[验收 V5](docs/20261215-语音验收与追踪矩阵.md)
  - 主要改哪里：apps/server/src/services/voice-providers/compatible.ts、apps/server/src/services/voice-service.ts、apps/server/src/routes/voice.ts
  - 这一步做什么：实现单次上传、分块解码、取消和分侧探测，用固定请求检查格式与错误。
  - 范围边界：不推测 MP3 或其他压缩格式。
  - 怎么算完成：无密钥本地模拟成功，超时和错误分侧显示。
  - 怎么验证：整轮识别仅在结束时提交一次 WAV，无中间结果也可正常转写。原有流式识别仍显示部分结果。按 V5 执行其余边界和回归检查，记录实际结果。
  - 完成证据（2026-12-15，macOS / Bun 1.4.4）：
    - 实现 `CompatibleVoiceSttFactory`（60 秒/1,920,000 字节上限、结束时封装单次 16 kHz WAV 上传、15 秒超时、无虚假 partial）、`CompatibleVoiceTtsFactory` 与 `StreamingTtsAudioNormalizer`（24 kHz 裸 PCM 与含 `LIST`/`JUNK` 附加块的 8～48 kHz 单/双声道 WAV 流式解码、任意奇数分块连续相位重采样、2 字节小分块魔数防护拒绝 MP3/OGG 等压缩格式报 `voice_format_unsupported`、160 码点分句、有界 96 KB 队列背压与取消中止），以及 `POST /api/server-settings/voice/check`（分侧固定样本探测与 `preview: true` 返回 `audio/wav`，不产生聊天记录）。
    - 验证命令：`bun test apps/server/test/voice-routing-and-privacy.test.ts apps/server/test/voice-route.test.ts` -> 全量通过。
  - 对应需求：`requirements.md` 需求 5 / 验收 5.1、5.2、5.3
  - 对应设计：`design.md` §3.2、§7

- [x] 2.3 隔离本地语音与云端凭据
  - 状态：DONE
  - 先依赖什么：2.2
  - 开始前先看：[需求 6](requirements.md)、[设计 §3.3](design.md)、[验收 V6](docs/20261215-语音验收与追踪矩阵.md)
  - 主要改哪里：apps/server/src/services/voice-settings.ts、voice-service.ts、voice-tts-warm.ts、apps/server/src/routes/voice.ts
  - 这一步做什么：通过 VoiceService 协调配置失效和票据回收。对保存、连接、探测和预热使用同一路由判断，以假托管服务和计数器验证。
  - 范围边界：不限制用户正常选择对话模型。
  - 怎么算完成：隐私切换及时生效，V4～V6 全通过才交付兼容接入。
  - 怎么验证：仅本地语音开启时，两侧只允许受管理的本地推理。不可用、重试、测试或旧客户端指定云端均不得产生云语音请求。按 V6 执行其余边界和回归检查，记录实际结果。
  - 完成证据（2026-12-15，macOS / Bun 1.4.4）：
    - 统一由 `VoiceSettingsService.resolveEffectiveRoute` 解析有效路由；`localOnly=true` 强制两侧仅走内部受管 `voice-local` 且零云端外发；换 `baseUrl`/`kind` 自动清除旧密钥，禁止重定向及嵌入凭据/查询参数；`PUT /api/server-settings/voice` 改经 `VoiceService.saveSettings` 串行协调（写库失败保留旧配置与既有吊销状态，成功后仅吊销受影响旧票据与关闭受影响连接并回收预热池与在途探测）；同步落实企业空间隔离边界（隐藏配置、拒绝覆盖并在重连/升级复验授权）。
    - 验证命令：`bun test apps/server/test/voice-routing-and-privacy.test.ts` + `bash scripts/test-db.sh apps/server/test/voice-session.integration.test.ts` -> 全量通过。
  - 对应需求：`requirements.md` 需求 6 / 验收 6.1、6.2、6.3
  - 对应设计：`design.md` §3.3、§7

## 阶段 3 · 本地模型与跨端体验

- [x] 3.1 交付独立模型服务与可恢复下载
  - 状态：DONE
  - 先依赖什么：2.3
  - 开始前先看：[需求 7](requirements.md)、[设计 §3.4](design.md)、[验收 V7](docs/20261215-语音验收与追踪矩阵.md)
  - 主要改哪里：docker-compose.yml、docker/voice-local.Dockerfile、docker/voice-local/、apps/server/src/services/voice-local-client.ts、apps/server/src/routes/voice.ts
  - 这一步做什么：实现可选镜像、模型目录、管理接口和离线校验。注入断网、磁盘满和进程退出。
  - 范围边界：不接管宿主 Docker 或自动下载权重。
  - 怎么算完成：缺少可选服务仍能正常使用其他功能。
  - 怎么验证：默认部署不拉取语音镜像或权重。启用可选服务后，所有支持实时语音的客户端共用同一套模型。按 V7 执行其余边界和回归检查，记录实际结果。
  - 完成证据（2026-12-15，macOS / Python 3 & Docker Compose）：
    - 新增可选服务 `docker/voice-local/`（`catalog.py`、`manager.py`、`runtime.py`、`server.py`、`requirements.txt`、`test_voice_local.py`）与 `docker/voice-local.Dockerfile`（amd64/arm64 CPU 镜像、非 root、无内置权重、无宿主端口暴露），并在 `docker-compose.yml` 加入 `profiles: ["voice-local"]`、独立卷 `outcomego_voice_models` 及 `server` 只读挂载用于 Silero VAD 模型读取；服务端新增 `voice-local-client.ts` 与 `GET /models`、`POST /models/actions` 代理接口。
    - 验证命令：`python3 -m unittest discover -s docker/voice-local -p 'test_*.py' -v`（19 pass, 0 fail）；`docker compose config --services`（默认不含 `voice-local`）；`docker compose --profile voice-local config -q`（通过）。
  - 对应需求：`requirements.md` 需求 7 / 验收 7.1、7.2、7.3
  - 对应设计：`design.md` §3.4、§7

- [ ] 3.2 验证中文模型并优化预热
  - 状态：BLOCKED
  - 先依赖什么：3.1
  - 开始前先看：[需求 8](requirements.md)、[设计 §3.5](design.md)、[验收 V8](docs/20261215-语音验收与追踪矩阵.md)
  - 主要改哪里：docker/voice-local/、apps/server/src/services/voice-local-client.ts、voice-service.ts、voice-providers/compatible.ts
  - 这一步做什么：比较同一批语料，测量首句与常驻成本，检查并发租用、空闲释放与背压。
  - 范围边界：不将模型评测目标当作实测值。
  - 怎么算完成：提供候选对照表及可复测配置，只有通过验证的组合才能列为可用。
  - 怎么验证：仅在需要时预热，支持会话结束释放、空闲五分钟释放和常驻。并发使用时不卸载正在工作的模型。按 V8 执行其余边界和回归检查，记录实际结果。
  - 进展与阻塞原因（2026-12-15）：
    - **已完成并验证**：拨入预热 STT（等待就绪并报告 `model.status`）、开口预热 TTS、会话级模型租约（`/leases` 防止 `release` 策略按句卸载及防止并发使用时卸载，409 `voice_model_in_use`）、三种驻留策略（`release`/`balanced` 300s/`resident`）及 `saveSettings` 同步 `/retention`、单槽+最多 2 排队+2 秒超载报 503 `voice_model_busy`、OOM 优先释放空闲模型、96 KB TTS 队列背压与扩展 `voice.turn_latency` 埋点（`test_voice_local.py` 19/19 通过）。
    - **阻塞项**：按开发约束第十条，未经用户明确授权不得下载大体积模型权重及启动本地/远程推理容器，因此尚未在真实 Linux amd64/arm64 硬件上下载 `SenseVoice Small int8`、`Whisper large-v3 turbo`、`Kokoro-multi-lang-v1_1`、`Silero VAD v5` 权重并执行真实中文语料 WER/RTF/冷热首句延迟实测，目录中全部模型均如实标记 `verified: false`、`recommended: false` 且在线下载 SHA-256 摘要待权重实测固化。
  - 对应需求：`requirements.md` 需求 8 / 验收 8.1、8.2、8.3
  - 对应设计：`design.md` §3.5、§7

- [x] 3.3 对齐桌面、Web 和移动设置
  - 状态：DONE
  - 先依赖什么：3.2（运行时契约与管理接口已就绪）
  - 开始前先看：[需求 9](requirements.md)、[设计 §3.6](design.md)、[验收 V9](docs/20261215-语音验收与追踪矩阵.md)
  - 主要改哪里：apps/desktop/src/renderer/components/outcomego/settings/realtime-voice.tsx、volcengine-voice-select.tsx、inspector.tsx、apps/desktop/src/renderer/lib/i18n-catalog.ts、apps/ios/Sources/App/RealtimeVoiceSettingsView.swift、LiveVoiceView.swift、apps/android/app/src/main/kotlin/com/outcomego/features/SettingsScreens.kt、LiveVoiceView.kt、LiveFeatureGateway.kt、mobile/shared/src/commonMain/kotlin/com/outcomego/mobile/core/LiveVoice.kt
  - 这一步做什么：实现有效路由、音色、试听、保留旧值和模型状态。按新旧组合测试权限和保存。用模拟企业空间检查全端模型入口隐藏与服务端覆盖拒绝。
  - 范围边界：不新增设备端推理包。
  - 怎么算完成：新旧设置互通，错误不丢草稿，能看清数据去向。
  - 怎么验证：桌面、托管 Web、iOS、Android 能查看和编辑独立配置，区分已保存、未测试、可用和错误。按 V9 执行其余边界和回归检查，记录实际结果。
  - 完成证据（2026-12-15，macOS / Bun 1.4.4 / JDK 21 / Xcode）：
    - 全部五端（macOS/Windows 桌面、托管 Web、Android/KMP、iOS）均已完整实现：总开关、数据去向与隐私声明（明确本地语音不代表对话 LLM 离线）、`localOnly` 开关、独立 STT/TTS 选择与分侧探测/WAV 试听（修改清除旧测试结果、失败保留草稿含 API Key）、本地模型管理（状态/进度/下载/取消/预热/卸载/驻留策略）、交互设置（停顿预设+自定义、VAD 模式、允许打断、误打断恢复、按住说话）、Bot 音色表单按实际生效 TTS 渲染、托管 Web 安全上下文与麦克风权限指引、旧服务端隐藏新项并兼容旧 PUT、企业空间全端隐藏模型/音色/密钥/旁白入口。
    - 验证命令：`bun test apps/desktop/test/live-voice-0022.test.ts`（17 pass）、`bun run check:i18n`（通过）、`bun run typecheck`（15/15 包通过）、`bash scripts/android/qa.sh unit`（247 pass）、`:mobile:shared:testDebugUnitTest`（58 pass）、`xcrun swift test --package-path apps/ios --filter LiveVoice`（22 pass）、`xcodebuild ... -destination 'generic/platform=iOS Simulator' build`（BUILD SUCCEEDED）。
  - 对应需求：`requirements.md` 需求 9 / 验收 9.1、9.2、9.3
  - 对应设计：`design.md` §3.6、§7

- [x] 3.4 联调私聊及多机器人播报
  - 状态：DONE
  - 先依赖什么：3.3
  - 开始前先看：[需求 10](requirements.md)、[设计 §4.4](design.md)、[验收 V10](docs/20261215-语音验收与追踪矩阵.md)
  - 主要改哪里：apps/server/src/services/voice-settings.ts、voice-service.ts、apps/server/test/voice-group-stream.test.ts、apps/server/test/voice-session.integration.test.ts
  - 这一步做什么：串联群聊点名、分句、字幕、音色、静默、断线和取回消息。
  - 范围边界：不改变群聊调度策略。
  - 怎么算完成：V7～V10 通过，字幕与声音顺序一致且不重复。
  - 怎么验证：私聊和已支持的群聊沿用原消息、点名、接力、静默和去重路径。语音笔记独立。按 V10 执行其余边界和回归检查，记录实际结果。
  - 完成证据（2026-12-15，macOS / PostgreSQL 17 隔离容器）：
    - 实现 `resolveVoiceForTtsRoute` 与 `speak()` 跨提供商安全音色解析（防止火山引擎/Deepgram 专属音色 ID 透传给不兼容 TTS，支持 DM `bot.voice` 生效及兼容服务 HTTP 400 音色错时同路由单次默认音色回退）；确认私聊/群聊点名、接力、静默、去 `@`、边写边读字幕替换、换票重连不重放问候与语音笔记完全独立无回归。
    - 验证命令：`bun test apps/server/test/voice-group-stream.test.ts packages/messaging/test/group-routing.test.ts apps/worker/test/voice-prompt.test.ts apps/server/test/transcription.test.ts`（66 pass, 0 fail）与 `bash scripts/test-db.sh apps/server/test/voice-session.integration.test.ts`（27 断言全通过）。
  - 对应需求：`requirements.md` 需求 10 / 验收 10.1、10.2、10.3
  - 对应设计：`design.md` §4.4、§7

## 阶段 4 · 最终验收

- [ ] 4.1 执行全链路回归与回退演练
  - 状态：BLOCKED
  - 先依赖什么：3.4
  - 开始前先看：[需求 11](requirements.md)、[设计 §5.2](design.md)、[验收 V11](docs/20261215-语音验收与追踪矩阵.md)
  - 主要改哪里：apps/server/test/voice-session.integration.test.ts、packages/db/test、客户端测试、当前规格的验收记录
  - 这一步做什么：完成票据到播放确认的集成测试，核查现有云配置升级、回退、真机声学和模型性能。
  - 范围边界：不自动执行生产部署或推送。
  - 怎么算完成：V1～V11 逐条附证据，缺失项标阻塞，确认支持清单后才结束规格。
  - 怎么验证：空库和已有云配置升级均可运行，回退保留历史消息和原密钥，不自动切回云端发送。按 V11 执行其余边界和回归检查，记录实际结果。
  - 进展与阻塞原因（2026-12-15）：
    - **已完成并验证**：全部确定性自动化测试（`bun run check:architecture`、`bun run typecheck` 15/15、跨包单测 204/204、隔离 PostgreSQL `fresh-schema` + `voice-session.integration` 4/4 共 91 断言、`voice-local` Python 19/19、Android 247 + KMP 58、iOS LiveVoice 22 + Simulator `xcodebuild`、`spec_check.py` 0 error/0 warning），Android Debug APK 打包已通过 `bash scripts/android/package-debug.sh`（APK：`/Volumes/MacData/Users/jackson/Code/openteam/apps/android/app/build/outputs/apk/debug/androidApp-debug.apk`，SHA-256：`569aaae38acab0ca892e333d083b7e59cedab2efb86f8fa6b784f142b378545c`），以及独立 `spec-review` 审查发现的 22 项代码缺陷全部修复并复验，完整报告已保存至 `docs/20261215-本地语音开发与验收报告.md`。
    - **阻塞项**：
      1. 真实物理设备声学与长稳实测（macOS/Windows/托管 Web/iPhone/Xiaomi 30 秒外放 AEC、100 段真人有效/无效插话误打断率与召回率、30 分钟通话长稳、真机蓝牙/来电/后台切换）受规则限制（禁止启动本地开发服务、禁止同步远程调试机、禁止自动安装启动手机应用），待用户授权并在真机环境执行；
      2. 真实中文模型权重硬件基准（CPU/内存/冷热启动/首句延迟/WER/RTF）待用户授权下载权重与运行 `voice-local` 容器后执行。
  - 对应需求：`requirements.md` 需求 11 / 验收 11.1、11.2、11.3
  - 对应设计：`design.md` §5.2、§7、§5.1、§6、§8
