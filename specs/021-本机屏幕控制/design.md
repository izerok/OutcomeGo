# 设计文档 - 本机屏幕控制

状态：Draft

## 1. 概述

### 1.1 目标

- 机器人通过新增的 `HostScreen` 工具查看并操作用户 Mac 的屏幕，调用链复用 Messages 工具已经验证过的"桌面端宿主能力"通道。
- 动作定义复用云电脑 `Computer` 工具的 `ComputerUseInput` / `ComputerUseActionInput`，返回方式也与它一致（每次调用返回结果画面），机器人侧不需要学习新的动作语义。
- 授权用设备级开关；仅个人空间，企业空间不启用，不接入 `017.5` 的受控本机框架。
- 平台相关的部分（捕获、输入、急停监听）限制在桌面端一个很薄的平台层里，便于以后补 Windows 与 Linux。

### 1.2 覆盖需求

- `requirements.md` 需求 1 至 8
- `requirements.md` 非功能需求 1 至 3

### 1.3 技术约束

- 通道：`MachineRelay`（`apps/server/src/machine-relay.ts`）与 `DesktopMachineEnrollment`（`apps/desktop/src/main/host/machine-enrollment.ts`），桌面端只发起出站连接。路径白名单为 `packages/contracts/src/service-protocol.ts` 的 `HOST_BRIDGE_PATHS`，本 Spec 复用 `HOST_BRIDGE_PATHS.capabilities`（`/v1/capabilities`），不新增路径。
- 响应体大小：已核实整条响应路径没有较小的上限——桌面端 `bridge.ts` 的 `MAX_CAPABILITY_BODY_BYTES` 只限制请求体，响应用 `json()` 直接写出；`MachineRelay.respond` 流式转发；`apps/computer` 的 `hostFetch` 用 `response.json()` 读取。250 KB 的截图无需改动任何上限。
- 桌面端：Electron 主进程加一个 Swift 原生辅助程序，构建与打包参照 `apps/desktop/native/screenbot-keys.swift` 与 `apps/desktop/scripts/build-screenbot-keys.ts`（由 `package.json` 的 `build:native` 调用）。
- 机器人运行时：`apps/computer`。这里以及 `packages/contracts` 的改动需要同步并重建远端 computer 容器，见 `AGENTS.md`「Remote Debug Computer」。
- 数据存储：`packages/db/prisma/schema.prisma` 的 `HostMachine` 增加 `screenEnabled Boolean @default(false)` 与 `screenPermissions Json?` 两列（与 `messagesEnabled`、`messagesPermissions` 对称），迁移放在 `packages/db/prisma/migrations/` 下新目录。
- 模型：机器人现有模型通道。图形化 worker 只在云电脑图形桌面可用时存在（`packages/contracts/src/task-configuration.ts` 的 `selectTaskConfiguration` 要求 `desktopAvailable && boxAvailable`），标准的 Linux computer 容器满足。
- 适用范围：仅个人空间；企业空间不启用（需求 3.4）。
- 应用签名：`apps/desktop/package.json` 的 `mac.identity` 为 `"-"`（ad-hoc 签名）、`hardenedRuntime: false`。macOS 的隐私授权与签名绑定，ad-hoc 签名每次构建可能被视为新应用而丢失授权，这是任务 0.11 要回答的问题。

## 2. 架构

### 2.1 系统结构

```text
主机器人（computer 容器）
  └─ 当轮有可用本机屏幕时，委派说明里提示可委派 computerUse worker 操作用户的 Mac（需求 5.5）
computerUse 图形化 worker
  └─ HostScreen 工具（runtime/tools.ts 的图形化工具组，仅当 active.screenAvailable 为真）
       └─ NativeToolExecutor.desktopCapability
            ├─ MachineDirectory.screenMachine ──► 服务端 GET /api/internal/machines/screen
            │     （选设备；企业空间返回 screen_space_unsupported）
            └─ hostFetch(/v1/capabilities, { tool: "HostScreen", botId, callId, machineId, arguments })
                 └─ 服务端 /api/v0/internal/machines/:id/bridge/v1/capabilities
                      ├─ assertRoutable（既有通用检查：设备启用、relay、会话有效）
                      └─ MachineRelay.forward ──► 桌面端 DesktopMachineEnrollment（长轮询取走）
                           └─ 本机桥接 bridge.ts ──► HostCapabilities.handle
                                └─ ScreenController（本 Spec 新增，apps/desktop/src/main/host/screen/）
                                     ├─ 捕获：Electron desktopCapturer（第一阶段）
                                     └─ 输入与急停：screen-input Swift 辅助程序（CGEvent、事件监听；第二阶段加 Accessibility）
```

企业空间的拒绝点是服务端设备选择接口与设备清单（§3.3.3），不是 `assertRoutable`：`assertRoutable` 不知道请求体里的工具名。链路中除 `ScreenController`、`screen-input` 辅助程序、`HostScreen` 工具定义与设备选择接口外，其余都已存在，调研见 `docs/20261216-机器人侧接入链路调研.md`。

### 2.2 模块职责

| 模块 | 职责 | 输入 | 输出 |
| --- | --- | --- | --- |
| `packages/contracts/src/desktop-capability-names.ts`、`desktop-capabilities.ts`、新增 `host-screen.ts` | 定义 `HOST_SCREEN_TOOL`（名称、描述、输入模式 = `COMPUTER_USE_TOOL.inputSchema` 加 `machineId`、`display`）、结果类型、解析函数 `parseHostScreenInput`（基于 `ComputerUseInput`）。**`HostScreen` 不放进 `DESKTOP_CAPABILITY_TOOLS` 数组**，否则主机器人的工具目录会通过 `runtime/tools.ts` 约 2360 行的循环拿到它 | 动作 JSON | 校验后的动作 |
| `apps/computer/src/runtime.ts`、`runtime/types.ts` | 每轮开始时为 `computerUse` worker（非 `research_readonly`）计算 `active.screenAvailable`；为主机器人计算同一值，用于委派说明 | 轮次上下文 | `screenAvailable` |
| `apps/computer/src/runtime/tools.ts` | 在图形化工具组（约 932 行 `if (graphical)`）中按 `screenAvailable` 加入 `HostScreen`；把结果转成模型可见的图片；主机器人的委派说明 | 轮次上下文 | 工具目录、工具结果 |
| `apps/computer/src/runtime/image-input.ts` | `repairImageHistory` 的保持坐标名单加入 `HostScreen` | 历史消息 | 不缩放的历史图片 |
| `apps/computer/src/native-tool-executor.ts`、`machine-directory.ts` | `screenAvailable`、`screenMachine`，转发到桥接 | 工具调用 | 桥接请求 |
| `apps/server/src/services/machine-service.ts`、`apps/server/src/main.ts` | 设备选择（与 `messagesMachine` 共用选择函数）、屏幕状态存储与上报、设备清单带 `screen` 状态、企业空间拒绝 | 心跳、选择请求 | 设备、状态 |
| `apps/server/src/machine-relay.ts` | 转发、取消通知（已优化，见 §3.4） | 请求 | 响应 |
| `apps/desktop/src/main/host/capabilities.ts` | 在 Messages 平台检查之前分派 `HostScreen` 给 `ScreenController`，像 `messagesGate` 一样通过构造参数注入 `screenGate` | 桥接请求 | 结果 |
| `apps/desktop/src/main/host/screen/*`（新增） | `ScreenController`、`ScreenBackend` 接口与假实现、Electron 捕获、帧几何与坐标换算、串行队列、急停与接管状态、元数据日志 | 动作 | 帧 |
| `apps/desktop/native/screen-input.swift`（新增）与 `apps/desktop/scripts/build-screen-input.ts`（新增） | CGEvent 注入、事件监听（Esc×2、用户输入检测）、第二阶段 Accessibility | stdin JSON 行 | stdout JSON 行 |
| `apps/desktop/src/main/computer-settings.ts`、`apps/desktop/src/main/index.ts`、`apps/desktop/src/preload/index.ts`、`apps/desktop/src/renderer/env.d.ts` | 新设置项 `screenControlEnabled`、IPC `outcomego:computer:update` 接受该字段、心跳 `getIdentity` 上报 `screen`、构造 `HostCapabilities` 时注入 `screenGate` | 用户操作 | 设置与状态 |
| `apps/desktop/src/renderer/components/outcomego/settings/screen-control.tsx`（新增）与 `computer.tsx` | 开关、权限引导与状态显示；企业空间（`isEnterpriseSpace()`）不渲染 | 用户操作 | 界面 |

### 2.3 关键流程

#### 2.3.1 截图加点击闭环

1. 主机器人当轮看到"可以委派 `computerUse` worker 操作用户的 Mac"的提示（需求 5.5），把本机图形任务委派给 `computerUse` worker；worker 的工具目录中有 `HostScreen`。worker 调用 `HostScreen { action: "screenshot" }`。
2. `NativeToolExecutor` 向服务端请求设备选择，得到 `machineId`；服务端在企业空间直接拒绝。
3. 请求经中继到达桌面端；`HostCapabilities` 检查本机开关与屏幕录制授权，`ScreenController` 捕获一帧，缩放到 1280 宽，编码 JPEG，按 `botId` 记录该帧的显示器几何。
4. 结果以图片回到机器人侧，经 `boundToolImage(bytes, mimeType, true)`（保持尺寸，只降质不缩放）后进入对话。机器人侧不把截图写成文件。
5. worker 调用 `HostScreen { action: "click", x, y }`，坐标是帧像素坐标。`ScreenController` 校验该 `botId` 有帧、显示器配置未变、帧之后没有发生用户接管，换算为全局点坐标，经 Swift 辅助程序注入事件。
6. 执行期间急停监听常开。动作结束后等待约 500 毫秒（最后一个动作是 `wait` 时不等待），捕获并返回结果画面（与 `apps/computer/src/screen-broker.ts` 的 `actComputerUse` 同样的节奏），worker 无需再单独截图。

#### 2.3.2 紧急停止与用户接管

1. 辅助程序在屏幕会话期间监听全局输入事件（仅监听，不拦截），通过 `eventSourceUserData` 标记区分"自己注入的事件"与"真实用户事件"。会话外不监听，避免用户平时按 Esc 被误判。
2. 1 秒内两次真实 Esc，或点击提示上的停止入口：`ScreenController` 终止当前动作，释放所有按住的按键与鼠标键，向机器人返回 `user_stopped`，进入 `stopped` 状态（§4.2）。
3. 执行 Drive 动作期间出现真实点击、真实键盘输入，或真实鼠标累计位移超过阈值（初值 24 点，真机验证时调整）：停止注入，返回 `user_took_over`，并把所有机器人的最近一帧标记为失效。
4. 监听无法安装时，拒绝进入 Drive 模式（需求 4.3），截图仍可用。

#### 2.3.3 撤回授权与取消

既有机制已经覆盖，`ScreenController` 只需遵守传入 `HostCapabilities.handle(value, signal)` 的 `AbortSignal`：

1. 设备被禁用或登录会话失效：服务端 `setEnabled` / `revokeSession` 调用 `relay.disconnect`，它唤醒长轮询并以 `machine_disconnected`（"操作可能已执行，先看结果再决定"）结束进行中的请求；桌面端轮询失败后在 `machine-enrollment.ts` 的 `finally` 中中止所有 `active` 请求，`signal` 被触发，`ScreenController` 立即停止注入并释放按键。
2. 调用方取消或超时：服务端 `pending.finish(error)` 唤醒轮询，轮询返回 `cancelled` 列表，桌面端对相应请求 `abort()`（§3.4 保留了这个行为）。
3. 用户关闭桌面端开关：`ScreenController` 立即终止当前动作；`outcomego:computer:update` 处理器随后调用 `machineEnrollment.report()`，服务端把状态更新为 `off`。
4. Mac 休眠：主进程监听 `powerMonitor` 的 `suspend` 事件，终止当前动作；桌面端退出时辅助程序的标准输入关闭，辅助程序释放按键后退出（非功能需求 2.2）。

## 3. 组件和接口

### 3.1 核心组件

覆盖需求：1、2、3、4、5

- `HostScreen` 工具：与 `Computer` 工具共用动作字段，增加 `machineId` 和 `display`。
- `ScreenController`：桌面端的唯一入口，持有一个串行队列（一次只执行一个调用，后到者等待，`signal` 取消时退出队列）、按 `botId` 保存的最近一帧几何、会话计时器、`stopped` 标志。
- `ScreenBackend` 接口：`displays() → Display[]`、`capture(displayId, width) → Frame`、`inject(action, signal) → void`、`releaseAll()`、`onUserInput(handler)`、`onEscapeTwice(handler)`、`permissions() → { screenRecording, accessibility }`。真实实现：捕获用 Electron `desktopCapturer`，注入与监听用 `screen-input` 辅助程序，权限用 `systemPreferences.getMediaAccessStatus("screen")` 与 `systemPreferences.isTrustedAccessibilityClient(false)`（两者在 `screenbot.ts`、`index.ts` 中已有用法）。测试用假实现，保证自动化测试不会截取真实屏幕或移动真实指针。
- `screen-input` 辅助程序：把 CGEvent 与监听封装成 stdin/stdout 的 JSON 行协议，命令至少包括 `click`、`move`、`drag`、`type`、`key`、`scroll`、`releaseAll`、`watch`（开始/停止监听），事件包括 `userInput`、`escapeTwice`、`error`。

### 3.2 数据结构

覆盖需求：1、2、5

#### 3.2.1 `HostScreen` 输入

在 `ComputerUseInput`（`packages/contracts/src/index.ts`）的字段基础上增加：

| 字段 | 类型 | 必填 | 说明 | 约束 |
| --- | --- | --- | --- | --- |
| `action` | `screenshot` / `click` / `move` / `drag` / `type` / `key` / `scroll` / `wait` | 是 | 与 `ComputerUseActionName` 一致 | 与云电脑工具相同的字段校验（`validComputerUseAction`） |
| `machineId` | `string` | 否 | 目标设备 | 长度 1 至 128，规则见需求 5 |
| `display` | `integer` | 否 | 显示器编号（`displays()` 返回的序号），默认主显示器 | 仅 `screenshot` 使用；坐标类动作使用该机器人最近一帧所属显示器 |
| `then` | 动作数组 | 否 | 同一调用里的后续动作 | 1 至 9 个，不得包含 `screenshot`，沿用 `ComputerUseInput` 的限制 |

机器人侧在校验前沿用 `Computer` 工具的别名改写（`computerArgumentsWithAliases`）。

#### 3.2.2 `HostScreen` 结果

每次成功调用都返回结果画面（需求 2.6）。桥接响应体：

| 字段 | 类型 | 必填 | 说明 | 约束 |
| --- | --- | --- | --- | --- |
| `kind` | `"image"` | 是 | 与 `HostReadResponse` 的图片形状一致 | |
| `data` / `mimeType` | `string` | 是 | base64 JPEG，`image/jpeg` | 不超过 250 KB，超出则依次降低质量（70→55→40），再不够才缩小宽度 |
| `frame` | 对象 | 是 | `{ display, width, height, displays }`，`width`/`height` 是图片像素尺寸，`displays` 是显示器数量 | 机器人侧只展示给模型，不改写 |
| `actions` | `string[]` | 是 | 已执行的动作名 | |
| `machineId`、`label` | `string` | 是 | 实际执行的设备 | |
| `stable` | `boolean` | 否 | 阶段 3 新增：动作结束后画面是否已达到像素稳定（向后兼容增量字段） | 稳定为 `true`，等待超时仍变化为 `false` |
| `stabilityNote` | `string` | 否 | 阶段 3 新增：当 `stable` 为 `false` 时的未稳定说明 | 仅超时未稳定时返回 |

机器人侧给模型的内容：一段文字（设备名、动作、帧尺寸，说明"坐标使用此图片的像素坐标"）加一张图片。错误沿用桥接的 `{ error: string }`。

#### 3.2.3 设备屏幕能力状态

`HostMachine.screenEnabled` 与 `HostMachine.screenPermissions`（`{ screenRecording: boolean, accessibility: boolean }`）由心跳写入；对外视图 `screen` 与 Messages 的四个取值同构：

| 状态 | 判定 |
| --- | --- |
| `unavailable` | `screenPermissions` 为空（不是 macOS、桌面端版本过旧），或服务端处于企业空间 |
| `off` | `screenEnabled` 为假 |
| `needs_permission` | 已开启，但 `screenRecording` 为假（只缺辅助功能时仍可截图，状态为 `ready`，输入动作由桌面端单独拒绝） |
| `ready` | 可用 |

`MachineService.list()` 的每行增加 `screen` 字段；`apps/computer/src/machine-directory.ts` 的 `RegisteredMachine` 同步增加 `screen?`；`ListMachines` 的输出带上该状态。

### 3.3 接口契约

覆盖需求：1、2、3、5

#### 3.3.1 桥接调用 `HostScreen`

- 类型：HTTP，复用 `HOST_BRIDGE_PATHS.capabilities`
- 请求体：`{ tool: "HostScreen", botId, callId, machineId, arguments }`，`arguments` 已去掉 `machineId`
- 输出：见 §3.2.2
- 校验：桌面端 `HostCapabilities.execute` 在现有的 Messages 平台检查之前识别 `HostScreen`，用 `parseHostScreenInput` 解析，再检查 `screenGate.enabled()`、`stopped` 状态与系统授权，最后交给 `ScreenController`
- 错误：写给模型看的英文说明，风格沿用 `messagesMachine` 的 `roster()`，包含各设备状态

#### 3.3.2 服务端设备选择

- 类型：HTTP（内部），`GET /api/internal/machines/screen?botId&channelId&machineId`，在 `apps/server/src/main.ts` 约 400 行 `/api/internal/machines/messages` 旁边注册。
- 规则：指定则校验；否则取 `preferred`（最近用户消息的来源设备，`MachineService.preferred`）；否则唯一可用；多台可用返回需要指定的错误。实现方式：把 `MachineService.messagesMachine`（约 61 行）的主体抽成私有函数 `pickMachine(capability, view, codes, copy)`，`messagesMachine` 与新增的 `screenMachine` 都调用它；Messages 的错误码与文案保持不变。
- 错误码：`screen_machine_unknown`、`screen_machine_disabled`、`screen_machine_offline`、`screen_machine_unsupported`、`screen_machine_off`、`screen_machine_ambiguous`、`screen_space_unsupported`
- 机器人侧：`NativeToolExecutor.desktopCapability` 对 `HostScreen` 走与 Messages 相同的分支，但调用 `MachineDirectory.screenMachine`；`MachineDirectory.screenAvailable` = 存在 `transport === "relay"`、已连接、`screen` 为 `ready` 或 `needs_permission` 的设备。

#### 3.3.3 企业空间不启用

- 唯一的权威判断在服务端：`MachineService` 通过 `this.grantGuard?.isEnterpriseMode()`（内部即 `getServerSpaceConfig(env).spaceKind === "enterprise"`）判断。企业空间下 `list()` 的 `screen` 一律为 `unavailable`，`screenMachine` 直接返回 `screen_space_unsupported`，心跳中的 `screen` 字段被忽略。
- 机器人侧不另做企业判断：`screenAvailable` 由设备清单推出，企业空间下自然为假，工具目录不含 `HostScreen`。
- 桌面端只做界面层面的隐藏：设置页在 `isEnterpriseSpace()` 为真时不渲染开关。即使本地设置残留为开启，服务端也不会路由。
- 不接入受控本机授权，也不需要补发作用域头。任务 0.8 的核实结果保留作背景：`apps/computer` 的 `hostFetch` 不发 `x-outcomego-owner-user-id`、`x-outcomego-grant-scope-*`、`x-outcomego-machine-capability`，企业空间里经中继的既有本机能力（Messages、Shell）因此被 `assertAuthorized` 一律拒绝（失败即关闭，不是越权；测试 `apps/server/test/host-machine-scope-headers.integration.test.ts`）。这是既有功能的问题，不在本 Spec 范围内，需另行处理。

### 3.4 中继改动（已完成，尚未提交）

`apps/server/src/machine-relay.ts` 的 `pending.finish()` 原来无论成功与否都会唤醒桌面端正在等待的轮询，唤醒后桌面端必须重新发起轮询，若下一个请求恰好在这段空档到达，会多等一个往返。现改为只在出错或取消时唤醒：

- 正常完成：不唤醒，轮询保持等待，下一个请求入队时再唤醒。
- 失败、调用方取消、超时：仍然唤醒，使桌面端收到 `cancelled` 并中止本机操作（需求 4.4）。

效果见 `docs/20261216-中继往返延迟与截图体积实测.md`。回归测试在 `apps/server/test/machine-relay.test.ts` 末尾的两个用例，其中第一个用例在撤销修复后会失败。2026-12-16 复核时 `bun test apps/server/test/machine-relay.test.ts` 6 个用例通过。这些改动目前在工作树中未提交。

### 3.5 模型

覆盖需求：5.4、5.5、6.3、6.4

- 图形化 worker 沿用机器人现有模型通道。`apps/computer/src/runtime.ts` 约 1416 行在每个 `computerUse` 轮次开始时调用 `assertGraphicalModel(model, active.subagentType)`（定义在 `apps/computer/src/inference-models.ts`），模型未声明图片输入就报错。这个检查与工具无关，`HostScreen` 直接受益，不需要新增代码或专门测试。
- `HostScreen` 只给 `computerUse` worker（需求 5.4）。主机器人看不到它，但在当轮 `screenAvailable` 为真时，主机器人的委派说明中加一句提示（需求 5.5）。
- 截图进入上下文：第一版沿用 `Computer` 工具的现状（每次调用一张图，靠现有压缩机制），不额外裁剪历史截图；任务 1.8 真机验证时记录长任务的上下文消耗，若成为问题再在第一阶段检查点（1.9）决定裁剪策略。
- 坐标保真：截图必须以保持尺寸模式进入对话，历史重校验也要保持尺寸（需求 6.3）。`image-input.ts` 的默认上限是 1024 像素长边，`repairImageHistory` 只对 `Computer`、`Screenshot`、`browser_*` 保持尺寸，必须把 `HostScreen` 加进去。

### 3.6 阶段 3：变化门控帧流与画面稳定判断

覆盖需求：需求 2.6、需求 8.1、8.2、8.3

#### 3.6.1 文件清单

| 文件 | 职责 |
| --- | --- |
| `packages/contracts/src/host-screen.ts` | 增量扩展 `HostScreenResponse`（可选 `stable`、`stabilityNote`）；定义帧流 WebSocket 子协议常量 `HOST_SCREEN_STREAM_PROTOCOL`、最大帧率与体积上限、消息类型与校验函数 `parseHostScreenStreamDeviceMessage` |
| `apps/desktop/src/main/host/screen/pixel-diff.ts` | 真实像素比较与变化门控：128×72 灰度采样、32×18（每块 40 像素、4×4 采样点）分块比较、亮度差阈值 6、`ChangeGatedFrameFilter`（最小变化面积阈值、防抖、每秒 2 帧限速） |
| `apps/desktop/src/main/host/screen/frame-stream.ts` | `HostScreenFrameStream`（屏幕会话期间持续采样，仅对通过门控的帧编码并推送，会话结束/关闭开关/急停/休眠/撤回即立即停止）与 `DesktopScreenStreamClient`（桌面端出站 WebSocket 推流客户端） |
| `apps/desktop/src/main/host/screen/stability.ts` | `waitForStableScreen`：复用 `pixel-diff.ts` 的像素比较替换固定 500 毫秒等待，等待画面连续静止一段静默窗口后返回最新帧，超过超时上限则返回当前帧并标明 `stable: false` 与未稳定说明 |
| `apps/desktop/src/main/host/screen/backend.ts`、`electron-capture.ts`、`fake-backend.ts`、`controller.ts`、`apps/desktop/src/main/index.ts` | 为帧结果附带可选 128×72 灰度采样（Electron 支持懒编码 `captureRaw`，静止帧零 JPEG 编码），在 `ScreenController` 中接入稳定等待与帧流生命周期，并在桌面端主进程连接已登记服务端的帧流通道 |
| `apps/server/src/services/screen-frame-stream-service.ts` | 服务端 `ScreenFrameStreamService`：参照 `BrowserNetworkService.upgrade` 提供设备推流与观看 WebSocket 升级、校验设备鉴权与企业空间拒绝、在内存中按 `machineId` 仅保留最新一帧、不落盘不记录图片日志，并在断开/撤回/停用/关闭开关时立即释放 |
| `apps/server/src/services/machine-service.ts`、`apps/server/src/main.ts` | `MachineService` 在关闭屏幕开关、禁用设备、撤回登录会话、重连或删除设备时触发帧流撤回；`main.ts` 局部注册 `/api/machines/channel/screen-stream`、`/api/internal/machines/screen-stream`、`/api/internal/machines/:id/screen-frame` 与 `/api/machines/:id/screen-stream` |

#### 3.6.2 真实像素比较与变化门控

- **采样与分块**：将捕获图像采样为 128×72 的灰度亮度网格（共 9,216 点，亮度取 RGB 均值），划分为 32×18 个分块（共 576 块，在 1280×720 帧上每块 40×40 像素、对应 4×4 采样点），任一采样点亮度差绝对值 `> 6` 即记该分块发生变化。不依赖任何操作系统脏区域或帧状态字段。
- **最小面积阈值与防抖**：默认至少 `3` 个分块变化（约占画面 0.52%）才视为有效变化，过滤菜单栏时钟跳动、光标闪烁等小面积抖动；有效变化需持续超过防抖窗口（默认 `150 ms`）后才触发发送，单帧闪动回退到上一已发基线时自动取消，静止与小抖动场景近零流量。
- **限速与编码**：始终与上一已发送帧的采样基线比较；大面积或连续视频式变化受最小发送间隔 `500 ms`（上限 2 帧/秒）限制，每次仅发送最新缩小 JPEG 帧（遵循 250 KB 上限），不做视频编码或服务端解码。

#### 3.6.3 服务端 WebSocket 通道与最新帧存储

- **设备推流通道**：`GET /api/machines/channel/screen-stream`（对外经 `/api/v0` 前缀），要求无 `Origin` 头、子协议 `sec-websocket-protocol: outcomego-screen-stream-v1`，沿用 `machines.authenticate(request)` 与 `x-outcomego-connection-id` 中继连接校验；企业空间直接返回 `403 screen_space_unsupported`；本机开关未开启返回 `409 screen_off`。
- **最新帧与观看**：服务端为每台设备在内存中只保留最新一帧（`HostScreenLatestFrame`），不做持久化、不进日志；可通过 `GET /api/internal/machines/:id/screen-frame` 读取最新帧，或通过 WebSocket（`/api/machines/:id/screen-stream` 与 `/api/internal/machines/screen-stream`）实时订阅最新帧，慢消费者仅保留最新帧不堆积。
- **即时停止与撤回**：桌面端在会话进入 `idle`、用户 `stop()`（Esc×2 或停止按钮）、关闭开关（`screen_off`）、系统休眠（`system_suspend`）、退出或中继连接断开时立即停止采样、发送 `session_end` 并关闭 WebSocket；服务端收到 `session_end`、连接关闭或设备被撤回/禁用/关闭开关时立即关闭相关连接并清空该设备最新帧。

#### 3.6.4 画面已稳定判断

- 动作批次执行完成后，若最后一个动作不是 `wait` 或 `screenshot`（且未显式禁用等待），不再固定等待 500 毫秒，改为调用 `waitForStableScreen`：以 `pollIntervalMs`（默认 `80 ms`）持续采样，将当前帧与当前静默基线帧做 3.1 同款像素比较（阈值 6、最小面积 3 分块）。
- 当连续静默时长达到 `stableDurationMs`（默认 `240 ms`）时立即返回最新帧及 `stable: true`；若在 `timeoutMs`（默认 `2,000 ms`）上限内画面持续变化未能稳定，则返回当前最新帧、`stable: false` 以及可读的 `stabilityNote`。
- 等待期间遵守 `AbortSignal` 与急停/接管/关闭开关中断。

## 4. 数据与状态模型

### 4.1 数据关系

- 一台 `HostMachine` 对应一个桌面端安装；本机屏幕能力状态属于设备。
- 帧与几何只存在于桌面端内存，按 `botId` 保留最近一帧的几何，不落盘。

### 4.2 状态流转

| 状态 | 含义 | 进入条件 | 退出条件 |
| --- | --- | --- | --- |
| `idle` | 不在屏幕会话中 | 默认；最近一次调用结束 30 秒后无新调用；用户点"恢复" | 收到 `HostScreen` 请求 |
| `active` | 屏幕会话中，提示可见，Esc×2 监听开启 | 收到 `HostScreen` 请求 | 30 秒无调用回到 `idle`；Esc×2 或停止入口进入 `stopped` |
| `stopped` | 用户已中止，拒绝所有调用（`user_stopped`） | Esc×2 或提示上的停止入口 | 用户在提示或设置页点"恢复"；桌面端重启 |

用户接管不是独立状态：它让当前调用以 `user_took_over` 结束，并使所有最近一帧失效；下一次截图后即可继续。`active` 期间在屏幕上显示可见提示（需求 3.3）。

## 5. 错误处理

### 5.1 错误类型

- `screen_off`：本机开关关闭。
- `permission_missing`：缺屏幕录制（拒绝全部动作）或辅助功能（只拒绝输入动作）授权，同时在该 Mac 上弹出授权引导。
- `screenshot_required`：该机器人还没有帧，或最近一帧之后发生过用户接管。
- `display_changed`：显示器配置在帧之后变化。
- `user_took_over`：用户接管。
- `user_stopped`：用户 Esc×2 或点了停止，直到恢复前都返回此错误。
- `input_monitor_unavailable`：无法安装输入监听，拒绝 Drive 动作。
- `screen_machine_*`：设备选择类错误，见 §3.3.2。
- `screen_space_unsupported`：企业空间不启用本功能。
- `machine_disconnected`：中继断开，进行中的动作"可能已执行"（既有错误码）。

### 5.2 错误响应格式

沿用桥接现有的 `{ error: string }`，错误文本以原因码开头、面向模型，说明该做什么（例如"请让用户在系统设置里授予屏幕录制权限"），并明确"不要重试"还是"先看屏幕再决定"。

### 5.3 处理策略

1. 输入验证错误：`parseHostScreenInput` 拒绝，不进入桌面端的执行队列。
2. 业务规则错误（开关关闭、授权缺失、显示器变化、已停止）：不执行任何动作，返回可读原因。
3. 外部依赖错误（中继断开）：不重放，明确提示可能已部分执行。
4. 批量动作中途失败：停止并说明已完成数量，沿用 `performComputerUseBatch` 的文案语义。

## 6. 正确性属性

### 6.1 属性 1：没有授权就没有动作

*对于任何* `HostScreen` 请求，只要本机开关为关闭、处于 `stopped`，或服务端为企业空间，桌面端就不会产生任何截图或输入事件。

**验证需求：** 需求 3

### 6.2 属性 2：用户永远能打断

*对于任何* 正在执行的 Drive 动作，真实用户输入、Esc×2 或调用取消都会使后续注入立即停止，并释放所有已按下的按键与鼠标键。

**验证需求：** 需求 4

### 6.3 属性 3：不会操作错误的设备或错误的坐标系

*对于任何* 坐标类动作，它使用的显示器几何必须来自同一台设备上同一个机器人最近一次返回的帧，且显示器配置未变、其间无用户接管；模型看到的图片像素尺寸等于帧尺寸；多台设备可用而未指定时必须报错而不是猜测。

**验证需求：** 需求 2.3、5.2、6.3

### 6.4 属性 4：敏感内容不进日志

*对于任何* 日志、审计与运行时遥测事件，都不包含截图内容、输入文字、被点击控件文字；密码框内容不被读取。

**验证需求：** 需求 6.1、6.2

### 6.5 属性 5：不重放

*对于任何* 因断线而结果不确定的动作，系统不会自动重试。

**验证需求：** 非功能需求 2.1

## 7. 测试策略

### 7.1 单元测试

- 契约：`parseHostScreenInput` 的动作校验、`then` 上限与禁止截图、`machineId` 长度、`display` 类型（`packages/contracts/test/host-screen.test.ts`）。
- 坐标换算：帧像素到全局点坐标，覆盖 Retina 缩放、多显示器偏移、竖屏、主显示器不在枚举首位。
- 批量动作语义：失败即停、报告已完成数量、结束后返回结果画面、最后一个动作为 `wait` 时不等待。
- 急停状态机：Esc×2 的 1 秒窗口、会话外不监听、`stopped` 拒绝与恢复、用户接管使帧失效、注入事件标记不被误判、位移阈值。
- 串行队列：两个调用排队执行，取消时退出队列。
- 工具目录门控：`screenAvailable` 为假、主机器人、其他子 Agent、`research_readonly`、自动化任务时不提供工具；`computerUse` worker 且有设备时提供；主机器人在有设备时看到委派提示。
- 图片保真：`HostScreen` 结果与历史重校验都不改变图片像素尺寸。

### 7.2 集成测试

- 服务端数据库集成测试，一律用 `bash scripts/test-db.sh <路径>`：设备选择全部分支、状态上报、`list()` 的 `screen` 字段、企业空间拒绝、Messages 既有用例不变（`apps/server/test/machines.integration.test.ts`）。
- 中继：已有 `apps/server/test/machine-relay.test.ts`，新增两个用例已通过；`apps/desktop/test/host/machine-enrollment.integration.test.ts` 已在数据库环境下通过。
- 桌面端用 `ScreenBackend` 假实现跑完整的"截图、点击、取消、关闭开关"链路，不触碰真实屏幕（`apps/desktop/test/host/screen-controller.test.ts`）。

### 7.3 端到端测试

- 在真实 Mac 上的人工清单：首次授权引导、截图、点击、输入、Esc×2、用户接管、多显示器、休眠唤醒、关闭开关、禁用设备。该清单由任务 1.8 产出，执行时需要用户在场。

### 7.4 验证映射

| 需求 | 设计章节 | 验证方式 |
| --- | --- | --- |
| 需求 1 | §2.3.1、§3.2.2、§3.3.1、§3.5 | 单元测试加人工清单 |
| 需求 2 | §2.3.1、§3.1、§3.2.1、§6.3 | 单元测试（坐标、批量、帧失效）加人工清单 |
| 需求 3 | §2.3.3、§3.2.3、§3.3.3、§4.2、§6.1 | 数据库集成测试、桌面端单元测试加人工清单 |
| 需求 4 | §2.3.2、§2.3.3、§4.2、§6.2 | 急停状态机单元测试加人工清单 |
| 需求 5 | §2.1、§3.3.2、§3.5、§6.3 | 数据库集成测试、工具目录单元测试 |
| 需求 6 | §3.5、§6.4 | 日志断言测试、图片保真测试 |
| 需求 7 | §3.1、§8.1 | 第二阶段新增 |
| 需求 8 | §3.6、§8.1 | 合成帧与本地 WebSocket 单元测试；带宽与 CPU 待真机验证 |
| 非功能需求 1 | §3.4、§9 | 基准脚本复测；Electron 捕获已实测（任务 0.7）；真机复测（任务 1.8） |
| 非功能需求 2 | §2.3.3、§3.1、§5.3、§6.5 | 中继单元测试、串行队列单元测试、人工清单 |
| 非功能需求 3 | §2.2、§3.1 | 代码评审 |

## 8. 风险与待确认项

### 8.1 风险

- **授权与应用签名绑定（0.11 已实测，剩余发布版迁移待测）**：开发版 `Electron.app` 与 `dist-electron/screen-input` 均为 `adhoc,linker-signed`（无 `TeamIdentifier`）；通过 `scripts/dev/debug.sh desktop` 启动时，macOS 将权限归属在启动负责进程（实测为 `osascript`）名下，`screen-input` 子进程自动继承，无需单独授权。正式发布版必须使用稳定的 Developer ID 签名（非 `"-"`），否则每次打包更新都会令 TCC 失效。
- **急停监听的权限（0.11 已关闭）**：实测仅授予“屏幕录制 + 辅助功能”（未授予独立“输入监控”）即可成功创建 `.listenOnly` `CGEventTap` 并捕获真实硬件键盘 `Esc×2` 与鼠标移动。设置页无需增加“输入监控”引导。
- **辅助功能对各应用的支持差异与 Electron/Chromium 启用条件（0.11 已实测，2.1 已补齐）**：原生 AppKit（Finder、备忘录）开箱可见完整 AX 树；Electron（OutcomeGo、DeepSeek Harness）与 Chromium（Microsoft Edge）默认不含网页内容，分别设置 `AXManualAccessibility=true` / `AXEnhancedUserInterface=true` 并等待异步建树（约 0.5–1 秒）后即可暴露 `AXWebArea` 及页面控件。`apps/desktop/native/screen-input.swift` 已补齐按需启用这两个属性与短轮询重试（并将搜索深度/节点上限提升至 `24 / 3000`），通过 OutcomeGo、DeepSeek Harness 与 Edge 的只读 `axInspect` 真机复验；不支持的控件仍坚持返回 `ax_unsupported`，不静默降级为 Drive（需求 7.2）。
- **帧流的变化判定不能依赖系统**：实测中 ScreenCaptureKit 在画面静止时仍每帧报告一块 61.8% 的区域为脏，而真实像素变化为 0.00%；帧状态也不区分有无变化。必须自己比较像素，并设面积阈值与防抖，否则近静止的屏幕也会以每秒 2 帧全速发送（实测约 1.8 Mbps）。真实 Electron `ws` 帧流已在真机验证通过（≥500 ms 限速、30 秒空闲自动停流清缓存）。
- **接管检测需要阈值（已真机验证）**：实测 24 点累计位移阈值可过滤轻微触控板触碰，明显移鼠立即返回 `user_took_over`，且 `eventSourceUserData` 标记可可靠区分注入事件。
- **多显示器（已真机验证）**：主屏 `2560×1440` 与副屏竖屏 `1080×1920`（负偏移 `(-1080, -193)`）实测指针坐标换算误差均为 0 点。注意副屏竖屏按宽度 1280 缩放为 `1280×2276`（约 191 KB）。
- **捕获实现的取舍**：Electron `desktopCapturer` 1280 宽真机端到端往返约 123–203 毫秒（约 89 KB JPEG），满足阶段 1 目标；暂无需换 ScreenCaptureKit。
- **截图上传带宽**：1.2 MB 的截图在 20 Mbps 上行下约 480 毫秒；方案依赖把截图压到 250 KB 以内，内容复杂时可能超出，按 §3.2.2 先降质再缩小。
- **提示条是否被截入（1.6 已真机关闭）**：实测 `setContentProtection(true)` 在当前 macOS 上生效，用户肉眼可见顶部提示条，截屏画面中完全不可见。
- **本地双实例端口冲突（实测发现）**：同时运行已安装版 OutcomeGo（占 `127.0.0.1:8791`）与开发版（监听 `*:8791`）会导致桥接 `401 unauthorized`，开发调试需退出正式版或设置 `OUTCOMEGO_HOST_BRIDGE_PORT=8792`。
- **隐私**：整屏截图会发给模型并进入对话历史。开关处必须明确告知，并保证会话结束后停止捕获（30 秒自动停流已真机验证）。
- **GUI 坐标定位准确率**：4K 屏幕缩到 1280 宽后小控件更难命中，准确率取决于用户所选模型，真实模型对话闭环与长任务上下文消耗仍待实测。

### 8.2 已关闭的待确认项

- Electron 与 ScreenCaptureKit 谁更合适：任务 0.7 已实测，第一阶段用 Electron。
- 桥接响应体大小上限：已核实响应路径没有较小上限（§1.3）。
- "画面已稳定"判断：第一阶段沿用 `Computer` 工具的固定 500 毫秒等待（需求 2.6）；第三阶段已切换为基于 3.1 真实像素比较的稳定等待与超时上限（§3.6.4，需求 8.3），真机已验证 `stable: true` 与动画超时 `stable: false`。
- 任务 0.11 的六个核心问题：均已在真机实测并记录于 `docs/20261216-授权与签名绑定实测.md`（子进程继承授权、无需独立输入监控权限、真实 `Esc×2` 生效且注入不误触发、Electron/Edge 需启用无障碍属性、TextEdit 与 Safari 粘贴可靠）。
- 提示条 `setContentProtection(true)` 是否生效：真机实测已确认生效（肉眼可见、截图不可见）。

### 8.3 仍待确认

- 打包签名版（`release-signed-local` 与正式 Developer ID 签名版）之间的 TCC 权限迁移表现。
- 真实对话模型端到端一轮 `HostScreen` 调用闭环、长任务截图上下文消耗、系统休眠唤醒（`suspend`）与后台禁用设备（`enabled=false`）真机复验。
- 企业空间真实环境下的 UI 隐藏与服务端拒绝复验（当前仅由自动化测试覆盖）。

## 9. 实测依据

详见 `docs/20261216-中继往返延迟与截图体积实测.md`、`docs/20261216-授权与签名绑定实测.md` 与 `docs/20261216-真机验收清单与记录.md`，要点：

| 指标 | 结果 |
| --- | --- |
| 中继一次调用 | 约 2 个往返加 10 至 15 毫秒；RTT 30/80/150 毫秒时为 74/174/313 毫秒（修复后） |
| 连发动作 | 修复前多一个往返，修复后与正常节奏一致 |
| 截图捕获（ScreenCaptureKit） | 约 36 至 44 毫秒，与分辨率几乎无关 |
| 带 20 Mbps 上行的截图往返 | 300 KB：RTT 80 毫秒时约 300 毫秒；1.2 MB：约 670 毫秒 |
| 主显示器单帧捕获（ScreenCaptureKit） | 约 42 毫秒；1280 宽 JPEG q70 约 147 KB，编码约 3 毫秒 |
| 主显示器单帧捕获（Electron `desktopCapturer`） | 1280 宽约 80 毫秒加编码约 3 毫秒；真机经中继完整往返 123–203 毫秒（约 89 KB） |
| 副屏竖屏（`1080×1920`，负偏移 `(-1080, -193)`） | 截图 `1280×2276` 约 191 KB（112–174 毫秒）；指针移动误差 0 点 |
| 帧流（真实 Electron `ws` 推流，像素比较 + 限速） | 8 秒内 6 帧约 546 kbps（前台计时器变化 3/576 分块），最小间隔 ≥500 毫秒（≤2 fps）；30 秒空闲自动停流清缓存 |
| 画面稳定判断（3.2 真机） | 静态操作后约 414 毫秒返回 `stable: true`；20 fps 连续动画 2097 毫秒返回 `stable: false` |
| 授权、急停、接管、高风险确认（0.11 / 1.5 / 2.2 真机） | 仅需屏幕录制 + 辅助功能（无需独立输入监控）；子进程继承权限；真实 `Esc×2`、`user_took_over`、确认窗执行/取消/15 秒超时全部通过 |
| Background Accessibility（0.11 / 2.1 真机） | 原生窗口 `ax_press`/`ax_focus`/`ax_insert_text` 零移鼠通过、密码框零泄露；`screen-input.swift` 已补齐自动启用 `AXManualAccessibility`/`AXEnhancedUserInterface`，复验命中 OutcomeGo/DeepSeek Harness/Edge `AXWebArea` |

仍未真机复测：打包签名版 TCC 迁移、真实模型对话端到端闭环、休眠唤醒、后台禁用设备、真实企业空间环境、真实公网抖动。
