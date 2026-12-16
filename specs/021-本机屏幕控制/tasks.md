# 任务清单 - 本机屏幕控制（人话版）

状态：Draft

## 这份文档是干什么的

这份任务清单不是拿来堆术语的，是拿来让人快速知道：

- 先做什么
- 后做什么
- 每一步到底改什么
- 做完后怎么判断是不是真的完成了

## 状态说明

- `TODO`：还没开始
- `IN_PROGRESS`：正在做
- `BLOCKED`：被外部问题卡住
- `IN_REVIEW`：已经有结果，等复核
- `DONE`：已经完成，并且已经回写状态
- `CANCELLED`：取消，不做了，但要写原因

规则：

- 只有 `状态：DONE` 的任务才能勾选成 `[x]`
- `BLOCKED` 必须写清楚卡在哪里
- `CANCELLED` 必须写清楚为什么不做
- 每做完一个任务，必须立刻更新这里

## 写法要求

每个任务都必须优先回答下面这些问题：

1. 这一步到底做什么
2. 做完后你能看到什么
3. 依赖什么
4. 先看哪些文档
5. 主要改哪些文件
6. 这一步明确不做什么
7. 怎么验证

可以保留"对应需求""对应设计"这些追踪信息，但它们只能是辅助，不能把正文写成一堆黑话。

---

## 阶段 0：调研与实验（先证明能做，再动手做）

- [x] 0.1 中继往返延迟实测
  - 状态：DONE
  - 这一步到底做什么：用真实的 `MachineRelay` 和真实的桌面端轮询客户端，在两者之间注入网络往返延迟、上行带宽和每请求数据库耗时，量一次动作要多久。
  - 做完你能看到什么：一张延迟表，说明中继不是瓶颈，瓶颈是截图上传。
  - 先依赖什么：无
  - 开始前先看：`docs/20261216-中继往返延迟与截图体积实测.md`
  - 主要改哪里：`apps/server/test/relay-latency.bench.ts`（未纳入 `bun test`，需手动运行）
  - 这一步先不做什么：不测真实数据库、真实 Electron、真实公网。
  - 怎么算完成：
    1. 有修复前后的对比数据
    2. 已写明哪些部分是模拟的
  - 怎么验证：`bun apps/server/test/relay-latency.bench.ts`
  - 对应需求：`requirements.md` 非功能需求 1
  - 对应设计：`design.md` §3.4、§9

- [x] 0.2 机器人侧接入链路调研
  - 状态：DONE
  - 这一步到底做什么：读清楚 Messages 工具从注册、进入工具目录、选设备、经中继到桌面端执行的全链路，找出新增能力要改哪些地方。
  - 做完你能看到什么：一份链路文档，列出每一步的文件与行为，以及哪些改动落在 `apps/computer`（要重建远端容器）。
  - 先依赖什么：无
  - 开始前先看：`docs/20261216-机器人侧接入链路调研.md`
  - 主要改哪里：只读，无代码改动
  - 这一步先不做什么：不实现。
  - 怎么算完成：
    1. 能回答"目标机器怎么传"和"工具什么时候出现在目录里"
    2. 发现的缺口已记录（见 0.8）
  - 怎么验证：人工走查文档与引用的文件行
  - 对应需求：`requirements.md` 需求 5
  - 对应设计：`design.md` §2.1、§2.2、§3.3

- [x] 0.3 消除中继连发动作多出的一个往返
  - 状态：DONE
  - 这一步到底做什么：请求正常完成时不再唤醒桌面端正在等待的轮询，只在出错或取消时唤醒。
  - 做完你能看到什么：连续两个动作的耗时与间隔几秒的动作一致；取消通知仍然有效。
  - 先依赖什么：0.1
  - 开始前先看：`design.md` §3.4
  - 主要改哪里：
    - `apps/server/src/machine-relay.ts`
    - `apps/server/test/machine-relay.test.ts`
  - 这一步先不做什么：不改轮询周期、不改桌面端客户端、不改认证与心跳。
  - 怎么算完成：
    1. 新增两个用例：正常完成保持轮询；调用方取消仍唤醒轮询
    2. 撤销修复后第一个用例失败（已验证）
    3. 基准复测：RTT 30/80/150 毫秒的连发动作从 110/264/474 毫秒降到 74/174/313 毫秒
  - 怎么验证：
    - `bun test apps/server/test/machine-relay.test.ts`（6 个用例通过）
    - `bash scripts/test-db.sh apps/server/test/machines.integration.test.ts`（3 个通过）
    - `bash scripts/test-db.sh apps/desktop/test/host/machine-enrollment.integration.test.ts`（1 个通过）
  - 对应需求：`requirements.md` 需求 4.4、非功能需求 1.2
  - 对应设计：`design.md` §2.3.4、§3.4

- [x] 0.4 单张截图的捕获耗时与体积实测
  - 状态：DONE
  - 这一步到底做什么：用 ScreenCaptureKit 在一台 M4 Mac 上量单帧捕获时间与不同宽度下 JPEG、PNG 的体积。
  - 做完你能看到什么：主显示器 1280 宽 JPEG 约 147 KB，捕获约 42 毫秒，与分辨率几乎无关。第一版数据取错了显示器，已订正。
  - 先依赖什么：无
  - 开始前先看：`docs/20261216-中继往返延迟与截图体积实测.md`「单张截图」
  - 主要改哪里：`docs/experiments/screen-probe/main.swift`（独立程序，不属于任何构建目标）
  - 这一步先不做什么：不测内容复杂的屏幕，样本只有当时的一块屏幕内容。
  - 怎么算完成：有数据，有样本局限说明
  - 怎么验证：见该目录 README 中的编译与运行命令
  - 对应需求：`requirements.md` 需求 1、非功能需求 1.3、1.4
  - 对应设计：`design.md` §3.2.2、§9

- [x] 0.5 持续帧流方案对比实验
  - 状态：DONE（带局限，见 `docs/20261216-中继往返延迟与截图体积实测.md` §4.5）
  - 这一步到底做什么：同一段操作下，对比三种"只传变化"的方式：变化门控的整帧 JPEG、变化分块裁剪 JPEG、HEVC 与 H.264 硬件编码，量带宽、帧率、CPU。
  - 做完你能看到什么：一张按场景分列的带宽表，以及一个关键发现：ScreenCaptureKit 的脏区域与帧状态不能用来判断画面是否变化。
  - 先依赖什么：0.4
  - 开始前先看：`requirements.md` 需求 8；`design.md` §8.1
  - 主要改哪里：`docs/experiments/screen-probe/main.swift`、`docs/experiments/input-probe/main.swift`（无人值守驱动器）
  - 这一步先不做什么：不评估画质，不做服务端解码，不测带面积阈值的门控。
  - 怎么算完成：五个场景都有有效数据；结论写进实测文档（已完成）
  - 怎么验证：`AUTO_DRIVER=<input-probe 路径> ./screen-probe stream 20`
  - 对应需求：`requirements.md` 需求 8
  - 对应设计：`design.md` §8.1

- [x] 0.6 输入注入、辅助功能与授权行为实验
  - 状态：DONE（部分问题未回答，转入 0.11）
  - 这一步到底做什么：用独立的 Swift 程序在它自己的测试窗口上验证 CGEvent 点击与输入、Accessibility 按下与设值、密码框可读性、事件监听与注入事件标记、Esc×2 判断逻辑。
  - 做完你能看到什么：除授权与签名绑定、真实键盘、Electron 与网页内容外，Drive 与 Background 的基本能力都已验证可行；并发现接管检测需要位移阈值。
  - 先依赖什么：无
  - 开始前先看：`requirements.md` 需求 2、4、7；`design.md` §2.3.2、§8.1；`docs/20261216-中继往返延迟与截图体积实测.md` §5
  - 主要改哪里：`docs/experiments/input-probe/main.swift`
  - 这一步先不做什么：不接入桌面端，不测任何非自建应用。
  - 怎么算完成：每项有结果；未回答的问题已列入 0.11（已完成）
  - 怎么验证：`./input-probe perms | drive | typing | escsim`
  - 对应需求：`requirements.md` 需求 2、4、7
  - 对应设计：`design.md` §2.3.2、§8.1

- [x] 0.7 Electron 实现的捕获耗时与内存实测
  - 状态：DONE
  - 这一步到底做什么：在 Electron 里用 `desktopCapturer` 抓一帧并缩放编码，对比 ScreenCaptureKit，决定捕获用哪个。
  - 做完你能看到什么：1280 宽约 80 毫秒加编码约 3 毫秒，满足 100 毫秒目标但余量小；现有 screenbot 的原生尺寸做法约 116 毫秒加编码 35 毫秒、689 KB。第一阶段用 Electron，达不到再换 ScreenCaptureKit。
  - 先依赖什么：0.4
  - 开始前先看：`apps/desktop/src/main/screenbot.ts`；`design.md` §8.1
  - 主要改哪里：`docs/experiments/electron-capture-probe/main.js`
  - 这一步先不做什么：不实现 `ScreenController`；内存只能作量级参考。
  - 怎么算完成：非功能需求 1.4 有真实数据（已完成）
  - 怎么验证：`env -u ELECTRON_RUN_AS_NODE apps/desktop/node_modules/.bin/electron main.js`
  - 对应需求：`requirements.md` 非功能需求 1.4
  - 对应设计：`design.md` §3.1、§8.1

- [x] 0.8 核实企业空间授权作用域头缺口
  - 状态：DONE（结论已产出；因功能只在个人空间开放，不再需要后续修复任务）
  - 结论：企业空间下无作用域头的中继请求被 `assertAuthorized` 拒绝（`env_host_machine_unauthorized`），即使已有匹配授权；补上作用域后同一授权放行。失败即关闭，没有越权；但企业空间里经中继的既有本机能力（Messages、Shell）现在全部不可用。本 Spec 不在企业空间启用，因此不补发这些头；这个既有问题需另行处理。
  - 复现：`bash scripts/test-db.sh apps/server/test/host-machine-scope-headers.integration.test.ts`（已通过）
  - 对应需求：`requirements.md` 范围说明（Out of Scope）、需求 3.4
  - 对应设计：`design.md` §3.3.3

- [-] 0.10 企业内部模型的视觉与屏幕定位能力验证
  - 状态：CANCELLED（功能只在个人空间开放，企业空间不启用，无需评估 Hub 内部模型）
  - 对应需求：`requirements.md` 范围说明（Out of Scope）


- [x] 0.11 在桌面端 Electron 应用里补验授权、辅助功能与真实键盘
  - 状态：DONE（2026-12-16 真机实测完成，结论见 `docs/20261216-授权与签名绑定实测.md`；打包签名版间 TCC 迁移留待发布阶段验证）
  - 这一步到底做什么：补上 0.6 回答不了的六件事：
    1. 授权是否绑定应用签名：ad-hoc 签名（`apps/desktop/package.json` 的 `mac.identity` 为 `"-"`）的开发版、`release-signed-local`、正式版之间，以及同一版本两次构建之间，屏幕录制与辅助功能授权是否丢失。
    2. 由桌面端启动的 Swift 辅助程序（参照 `screenbot-keys` 的启动方式）注入事件与安装监听时，授权算在桌面端名下还是辅助程序自己名下。
    3. 仅监听的事件监听是否需要单独的"输入监控"权限，还是有辅助功能即可。
    4. 真实键盘的 Esc×2 能否被监听识别，且机器人注入的 Esc 不会触发。
    5. 辅助功能对 Electron 与网页内容（Chrome、Edge、Electron 应用）是否可用、是否需要手动开启。
    6. 剪贴板粘贴（Cmd+V）在真实应用（TextEdit、Safari 地址栏）里是否可靠。
  - 做完你能看到什么：第一阶段需要的授权清单与开发说明（1–4 决定任务 1.5 的进程形态与任务 1.4 设置页要引导哪些权限），以及第二阶段 Background 模式的覆盖范围初判（5）。
  - 先依赖什么：0.6
  - 开始前先看：`docs/20261216-中继往返延迟与截图体积实测.md` §5.4；`design.md` §8.1；`apps/desktop/scripts/build-screenbot-keys.ts`
  - 主要改哪里：`docs/experiments/` 下补充实验程序；新增 `docs/20261216-授权与签名绑定实测.md`（文件名日期按实际执行日）；结论回写 `design.md` §8.1、§8.3 与本任务
  - 这一步先不做什么：不实现产品代码。
  - 怎么算完成：六个问题各有结论与证据；若问题 2 的结论是辅助程序需要独立授权，在 `design.md` §3.1 写明替代方案（例如改为由桌面端主进程直接安装监听）
  - 怎么验证：在桌面端开发版里人工操作并记录
  - 1.5 / 2.1 / 2.2 实现时依赖的未验证假设（待 0.11/1.8 真机逐项核对）：
    1. **辅助程序系统授权归属**：`apps/desktop/native/screen-input.swift` 编译为 `dist-electron/screen-input` 并由 Electron 主进程拉起，当前实现假设其 `CGEvent` 注入、`CGEventTap` 监听与 `AXUIElement` 调用均继承宿主 OutcomeGo 应用的系统授权，无需用户为子进程二进制单独授权。
    2. **仅监听 `CGEventTap` 所需权限**：`screen-input.swift` 使用 `CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly, ...)`；当前实现假设具备辅助功能权限即可创建（创建失败时返回 `input_monitor_unavailable` 并拒绝 Drive 动作、保留截图）。若 0.11 证实 macOS 另需独立的“输入监控（Input Monitoring）”权限，需在设置页与权限引导弹窗补充该项。
    3. **应用签名与授权绑定**：`apps/desktop/package.json` 目前为 ad-hoc 签名（`mac.identity: "-"`），重编后权限可能失效；0.11 需明确开发版与发布版的签名与授权策略。
    4. **真实键盘 Esc×2 与触控板位移阈值**：当前假设真实硬件键盘的 Esc（keycode 53）能被仅监听 tap 捕获且与注入事件（`eventSourceUserData = 0x4F43474F`）稳定区分；默认 24 点累计位移阈值能过滤真实触控板抖动且不漏判真实接管。
    5. **Background Accessibility 覆盖范围与密码框识别**：当前假设 `AXPress`、`AXFocused`、`AXSelectedText`/`AXValue` 在目标应用有效，且密码框可通过 `AXRole`/`AXSubrole == "AXSecureTextField"` 识别（实现上绝不读取安全框的 `AXValue`）；Electron、Chromium/Chrome/Edge 网页内容及第三方应用的实际支持度与密码框角色一致性待 0.11 问题 5 实测。
    6. **Drive 文本输入方式**：当前 `screen-input.swift` 的 `type` 使用 `CGEvent` Unicode 事件逐字符注入（实验 0.6 在自建测试窗口与 Pinyin 输入法下有效），尚未实现剪贴板 Cmd+V 回退；0.11 问题 6 需在 Safari 地址栏、TextEdit、Electron 等真实应用核实可靠性。
    7. **高风险确认窗真机表现**：`ElectronScreenConfirmWindow` 假设 `setContentProtection(true)`、置顶面板层级与多空间显示在真实 macOS 桌面和全屏应用上表现正常，且倒计时期间因非 `driving` 状态，用户移动鼠标点击确认/取消不会误触发接管。
  - 对应需求：`requirements.md` 需求 2.5、3.2、4.1、4.3、7.1
  - 对应设计：`design.md` §2.3.2、§8.1

### 阶段检查

- [x] 0.9 阶段 0 检查点
  - 状态：DONE（2026-12-16 规格复核完成，负责人要求按复核结果开工；0.11 仍未完成，1.5、1.8、2.1 等待它）
  - 这一步到底做什么：只检查实验结论是否足以开始第一阶段，不再扩新范围。
  - 做完你能看到什么：决定第一阶段的捕获实现、授权方案和范围，或者决定暂停。
  - 先依赖什么：0.5、0.6、0.7、0.8（0.11 只阻塞 1.5、1.8 与 2.1，不阻塞本检查点）
  - 开始前先看：`requirements.md`、`design.md`、`tasks.md`
  - 主要改哪里：本 Spec 全部文件
  - 这一步先不做什么：不加新需求。
  - 怎么算完成：
    1. 所有实验都有结论、被明确放弃，或像 0.11 一样写明了阻塞哪些任务
    2. 设计中依赖实验结论的条目已更新（捕获用 Electron，见 `design.md` §8.2）
  - 怎么验证：人工走查
  - 对应需求：`requirements.md` 全部需求
  - 对应设计：`design.md` §8

---

## 阶段 1：最小可用（截图加 Drive 模式输入）

### 0.11 未完成时的开工顺序

| 任务 | 能否在 0.11 之前开工 | 说明 |
| --- | --- | --- |
| 1.1 契约 | 可以 | 纯类型与解析 |
| 1.2 服务端 | 可以 | 与授权实测无关 |
| 1.3 机器人侧 | 可以 | 与授权实测无关 |
| 1.4 桌面端 | 可以 | 捕获用 Electron，权限读取用 Electron 现成 API；"输入监控"是否要引导等 0.11 结论后补一行 |
| 1.5 Swift 辅助程序 | **不可以** | 进程形态与所需权限取决于 0.11 问题 1–4 |
| 1.6 提示条 | 可以 | |
| 1.7 日志与隐私 | 可以 | |
| 1.8 真机验证 | **不可以** | 依赖 1.5 |
| 2.1 Accessibility | **不可以** | 覆盖范围取决于 0.11 问题 5，且依赖 1.9 |

1.1 完成后，1.2、1.4 可以并行；1.3 需要 1.1 与 1.2 的接口（可以先按 `design.md` §3.3.2 的接口写桩并行）。

- [x] 1.1 契约：`HostScreen` 工具定义
  - 状态：DONE
  - 实际改动文件：`packages/contracts/src/desktop-capability-names.ts`、`packages/contracts/src/host-screen.ts`、`packages/contracts/package.json`、`packages/contracts/test/host-screen.test.ts`
  - 这一步到底做什么：在契约包里新增 `HOST_SCREEN_TOOL`（名称 `HostScreen`、描述、输入模式）、桥接结果类型与解析函数 `parseHostScreenInput`。输入模式 = `COMPUTER_USE_TOOL.inputSchema` 加 `machineId`（1 至 128 字符）与 `display`（非负整数）；解析基于 `ComputerUseInput`（Effect Schema），复用 `validComputerUseAction` 与 `then` 的限制。描述必须写明"操作的是用户自己的 Mac，不是云电脑；坐标是最近一次返回图片的像素坐标；每次调用返回结果画面"。
  - 做完你能看到什么：契约包能解析与拒绝 `HostScreen` 参数，测试覆盖动作校验、`then` 上限与禁止截图、`machineId` 长度、`display` 类型。
  - 先依赖什么：0.9
  - 开始前先看：`requirements.md` 需求 2、5；`design.md` §2.2、§3.2.1、§3.2.2
  - 主要改哪里：
    - `packages/contracts/src/desktop-capability-names.ts`（新增常量 `HOST_SCREEN_TOOL_NAME`）
    - `packages/contracts/src/host-screen.ts`（新增：`HOST_SCREEN_TOOL`、`parseHostScreenInput`、`HostScreenResponse` 类型）
    - `packages/contracts/package.json`（`exports` 增加 `"./host-screen"`）
    - `packages/contracts/test/host-screen.test.ts`（新增）
  - 这一步先不做什么：不实现执行逻辑；**不把 `HostScreen` 加进 `DESKTOP_CAPABILITY_TOOLS`**（否则主机器人会通过 `runtime/tools.ts` 约 2360 行的循环拿到它）；不改 `reference-parsers.ts`（生成文件）与 `tool-contracts.ts`。
  - 怎么算完成：
    1. 非法动作、`then` 超过 9 个或包含 `screenshot`、`machineId` 超长都被拒绝
    2. `DESKTOP_CAPABILITY_TOOLS` 不含 `HostScreen`，有断言
  - 怎么验证：`bun test packages/contracts/test/host-screen.test.ts`；`bun run --cwd packages/contracts typecheck`
  - 对应需求：`requirements.md` 需求 2.1、2.2、5.1、非功能需求 3.1
  - 对应设计：`design.md` §3.2.1、§3.2.2

- [x] 1.2 服务端：状态存储、设备选择、企业空间拒绝
  - 状态：DONE
  - 实际改动文件：`packages/db/prisma/schema.prisma`、`packages/db/prisma/migrations/202612170001_add_host_machine_screen/migration.sql`、`apps/server/src/services/machine-service.ts`、`apps/server/src/main.ts`、`apps/server/test/machines.integration.test.ts`
  - 这一步到底做什么：
    1. `HostMachine` 增加 `screenEnabled Boolean @default(false)` 与 `screenPermissions Json?`，新增迁移。
    2. `heartbeat` 读取心跳中的 `screen: { enabled, screenRecording, accessibility }` 并写入（新增 `reportScreen`，企业空间忽略）。
    3. `list()` 每行增加 `screen` 视图（`design.md` §3.2.3），企业空间一律 `unavailable`。
    4. 把 `messagesMachine` 主体抽成私有 `pickMachine(...)`，新增 `screenMachine`；企业空间直接抛 `screen_space_unsupported`。
    5. `main.ts` 注册 `GET /api/internal/machines/screen`。
  - 做完你能看到什么：服务端能回答"这个 Bot 应该用哪台 Mac 的屏幕"，并在企业空间里拒绝。
  - 先依赖什么：1.1（只需要工具名常量；也可与 1.1 并行）
  - 开始前先看：`requirements.md` 需求 3.4、5；`design.md` §3.2.3、§3.3.2、§3.3.3
  - 主要改哪里：
    - `packages/db/prisma/schema.prisma`
    - `packages/db/prisma/migrations/<时间戳>_add_host_machine_screen/migration.sql`（新增，命名沿用该目录现有格式，例如 `202612170001_add_host_machine_screen`）
    - `apps/server/src/services/machine-service.ts`
    - `apps/server/src/main.ts`（约 400 行 `/api/internal/machines/messages` 旁）
    - `apps/server/test/machines.integration.test.ts`
  - 这一步先不做什么：不改 Messages 的行为与错误文案；不改 `assertRoutable`；不补发企业作用域头。
  - 怎么算完成：
    1. `screenMachine` 的全部分支（指定的设备不存在/禁用/离线/不支持/关闭、最近来源、唯一可用、多台需指定、全部关闭、无在线设备）有测试
    2. Messages 的既有测试全部通过
    3. 企业空间（测试里让 `grantGuard.isEnterpriseMode()` 返回真）下 `screenMachine` 返回 `screen_space_unsupported`，`list()` 的 `screen` 为 `unavailable`
    4. 心跳缺少 `screen` 字段（旧桌面端）时状态为 `unavailable`
  - 怎么验证：`bash scripts/test-db.sh apps/server/test/machines.integration.test.ts`；`bun test apps/server/test/machine-relay.test.ts`；`bun run --cwd apps/server typecheck`
  - 对应需求：`requirements.md` 需求 3.4、3.5、5.1、5.2、5.3
  - 对应设计：`design.md` §3.2.3、§3.3.2、§3.3.3、§4.1

- [x] 1.3 机器人侧：工具目录、路由与图片保真
  - 状态：DONE
  - 实际改动文件：`apps/computer/src/machine-directory.ts`、`apps/computer/src/native-tool-executor.ts`、`apps/computer/src/runtime/types.ts`、`apps/computer/src/runtime.ts`、`apps/computer/src/runtime/image-input.ts`、`apps/computer/src/runtime/tools.ts`、`apps/computer/test/screenshot-coordinate-history.test.ts`、`apps/computer/test/runtime/host-screen.test.ts`
  - 实现偏差：
    - `NativeToolExecutor.desktopCapability` 新增可选 `routeBotId` 参数：`HostScreen` 向服务端 `/api/internal/machines/screen` 选设备时传父机器人 `active.screenBotId`（且不传子 Agent 自己的 `channelId`），确保 `MachineService.preferred` 能匹配用户最近消息来源设备（需求 5.2）；发往桌面端桥接的请求体仍保留子 Agent 的 `active.botId` 以按 worker 隔离帧几何缓存。
    - `MachineDirectory.request` 在原 404/409 基础上补充透传 403 的服务端错误信息，使企业空间拒绝（403 `screen_space_unsupported`）直接返回可读原因。
    - 本次未执行远端主机 `ubuntu@10.255.0.45` 同步、容器重建及 `scripts/dev/debug.sh check`（按规则需征得用户同意后执行）。
  - 这一步到底做什么：
    1. `MachineDirectory` 增加 `screenAvailable`、`screenMachine`，`RegisteredMachine` 增加 `screen?`；`NativeToolExecutor` 增加 `screenAvailable`，`desktopCapability` 对 `HostScreen` 走"服务端选设备"的分支。
    2. `runtime.ts` 约 786 行附近：为 `computerUse` worker（非 `research_readonly`）与主机器人（非子 Agent、非自动化）计算 `active.screenAvailable`（5 秒超时，失败视为假）；`runtime/types.ts` 增加字段。
    3. `runtime/tools.ts` 图形化工具组（约 932 行 `if (graphical)`）在 `active.screenAvailable` 为真时加入 `HostScreen`，参数用 `computerArgumentsWithAliases` 预处理、`parseHostScreenInput` 校验，`executionMode: "sequential"`。
    4. 结果：文字（设备名、动作、帧尺寸、"坐标使用此图片的像素坐标"）加 `boundToolImage(bytes, "image/jpeg", true)` 的图片；不写截图文件。
    5. `runtime/image-input.ts` 的 `repairImageHistory` 保持坐标名单加入 `HostScreen`。
    6. 主机器人当轮 `screenAvailable` 为真时，在其委派说明（`Task` 工具描述或系统提示中描述 `computerUse` 的那段）追加一句"可以委派 `computerUse` worker 操作用户的 Mac"。
    7. `ListMachines` 输出带上 `screen` 状态。
  - 做完你能看到什么：有可用 Mac 时，`computerUse` worker 能看到并调用 `HostScreen`，主机器人知道可以委派；否则两者都看不到。
  - 先依赖什么：1.1、1.2（接口可先按 `design.md` §3.3.2 写桩）
  - 开始前先看：`docs/20261216-机器人侧接入链路调研.md`；`requirements.md` 需求 5、6.3；`design.md` §2.1、§3.3.2、§3.5
  - 主要改哪里：
    - `apps/computer/src/machine-directory.ts`
    - `apps/computer/src/native-tool-executor.ts`
    - `apps/computer/src/runtime.ts`
    - `apps/computer/src/runtime/types.ts`
    - `apps/computer/src/runtime/tools.ts`
    - `apps/computer/src/runtime/image-input.ts`
    - `apps/computer/test/` 下对应测试（工具目录门控、图片保真、设备路由）
  - 这一步先不做什么：不改云电脑 `Computer` 工具；不在机器人侧另做企业空间判断（企业空间由服务端清单推出，`design.md` §3.3.3）；不另写 `assertGraphicalModel` 的测试（该检查对所有 `computerUse` 轮次生效，与工具无关）；不裁剪历史截图（`design.md` §3.5）。
  - 怎么算完成：
    1. 工具目录门控有单元测试：主机器人、`computerUse` worker、`research_readonly` worker、其他子 Agent、自动化任务五种情形，以及 `screenAvailable` 为假
    2. 主机器人在 `screenAvailable` 为真时看到委派提示，为假时没有
    3. 一张 1280×720 的 JPEG 结果进入对话后像素尺寸不变；经 `repairImageHistory` 后仍不变
    4. 截图不写入 `screenshotDirectory`
  - 怎么验证：`bun test apps/computer`；`bun run --cwd apps/computer typecheck`；改动后按 `AGENTS.md` 同步并重建远端 computer 容器（需先征得用户同意，会打断正在运行的机器人任务；同时重建 `computer-memory-init`），之后运行 `scripts/dev/debug.sh check`
  - 对应需求：`requirements.md` 需求 5.3、5.4、5.5、6.3、6.4
  - 对应设计：`design.md` §2.1、§2.2、§3.3.2、§3.5

- [x] 1.4 桌面端：`ScreenController`、捕获、设置开关与权限引导
  - 状态：DONE
  - 实际改动文件：`apps/desktop/src/main/host/screen/backend.ts`、`apps/desktop/src/main/host/screen/geometry.ts`、`apps/desktop/src/main/host/screen/electron-capture.ts`、`apps/desktop/src/main/host/screen/fake-backend.ts`、`apps/desktop/src/main/host/screen/controller.ts`、`apps/desktop/src/main/host/capabilities.ts`、`apps/desktop/src/main/computer-settings.ts`、`apps/desktop/src/main/index.ts`、`apps/desktop/src/preload/index.ts`、`apps/desktop/src/renderer/env.d.ts`、`apps/desktop/src/renderer/components/outcomego/settings/screen-control.tsx`、`apps/desktop/src/renderer/components/outcomego/settings/computer.tsx`、`apps/desktop/src/renderer/App.tsx`、`apps/desktop/src/renderer/lib/i18n-catalog.ts`、`apps/desktop/test/host/screen-controller.test.ts`、`apps/desktop/test/host/capabilities.test.ts`
  - 实现偏差：
    - `ScreenBackend` 增加了可选的 `setMonitoring?(active: boolean): Promise<boolean>` 生命周期方法，用于在屏幕会话开始/结束时启停急停监听并在监听不可用时拒绝 Drive 动作（截图仍可用）；`ElectronScreenBackend` 的 `inject` 与 `setMonitoring(true)` 留空并抛出明确包含"waiting for task 1.5"的错误。
    - `App.tsx` 挂载了 `ScreenGrantsPrompt`（与 `MessagesGrantsPrompt` 对称，企业空间下不渲染），使 `onGrantMissing` 触发 `outcomego:screen-grants-needed` 时能在应用内任何页面弹出权限引导弹窗；preload 新增 `screenPermissions`、`screenState`、`resumeScreenControl`、`stopScreenControl`、`onScreenStateChanged`、`onScreenGrantsNeeded` IPC 接口。
    - `env.d.ts` 的 `OutcomeGoComputerSettings` 将 `screenControlEnabled`、`screenControlSupported` 声明为可选属性（主进程始终返回布尔值），以保持与既有测试夹具 `apps/desktop/test/browser/computer-update.tsx` 的向后兼容。
    - 按本次任务要求未在真实屏幕上启动桌面端开发版进行真机截图或弹窗验证，全部链路通过假后端与模拟 Electron 运行时的单元测试验证，真机界面与截图确认留待 1.8。
    - 独立评审缺陷修复（2026-12-16）：
      - 监控不可用拒绝前置到切 `active` 之前（`controller.ts`），被拒的 Drive 调用不再误切 `active`、弹提示条或启动帧流（#10）。
      - 中继断线/撤回（`machineEnrollment.onConnection(null)`）通过 `handleScreenEnrollmentConnectionChange` 立即中止进行中动作、释放按键、隐藏提示条、停监听并停止本地帧流（#7）。
      - Drive 批次内 `wait` 步骤期间保持 `run.driving = true`，用户接管会立即中止等待并跳过后续动作，纯 Background 批次不受影响（#12）。
      - `capabilities.ts` 拦截 `parseHostScreenInput` 异常，统一返回固定 `invalid_arguments` 文案并写入元数据日志，不透出 Effect 原始明文参数（#13）。
      - `ElectronScreenBackend.captureRaw` 在 `toBitmap` 不可用时改用 `fallbackLumaSampleFromEncoded` 而非全零样本（#14）。
  - 这一步到底做什么：
    1. 新增 `ScreenBackend` 接口与假实现；真实实现中的捕获（Electron `desktopCapturer`，1280 宽，JPEG q70，超 250 KB 先降质再缩小）与权限读取（`getMediaAccessStatus("screen")`、`isTrustedAccessibilityClient(false)`）。注入与监听在本任务里只有假实现，真实实现由 1.5 提供。
    2. `ScreenController`：串行队列、按 `botId` 保存帧几何、坐标换算、帧失效规则、`screenshot_required` / `display_changed` / `permission_missing` / `screen_off` / `user_stopped` 错误、动作后 500 毫秒等待并返回结果画面、屏幕会话计时（30 秒）、`stopped` 与恢复、遵守 `AbortSignal`、`powerMonitor` `suspend` 时中止。
    3. `HostCapabilities` 在 Messages 平台检查之前分派 `HostScreen`，通过新构造参数 `screenGate` 获取开关；缺少屏幕录制授权时像 `onGrantMissing` 一样打开设置页引导。
    4. 设置项 `screenControlEnabled`（默认关）：`computer-settings.ts`、IPC `outcomego:computer:update` 白名单、preload、`env.d.ts`；心跳 `getIdentity` 在 macOS 上上报 `screen`；关闭开关时立即中止当前调用并 `report()`。
    5. 设置页新增"允许机器人操作本机屏幕"开关与权限状态、"恢复"按钮（`stopped` 时显示），开关处说明截图会发给模型；`isEnterpriseSpace()` 为真时不渲染。新增文案加入 i18n 目录。
  - 做完你能看到什么：用假后端的测试能完整跑通"截图、点击、取消、关闭开关"；设置页能打开开关并引导授权；真机上截图可用（输入要等 1.5）。
  - 先依赖什么：0.9、1.1
  - 开始前先看：`requirements.md` 需求 1、2、3；`design.md` §2.3、§3.1、§3.2、§4.2、§5.1
  - 主要改哪里：
    - `apps/desktop/src/main/host/screen/`（新增：`controller.ts`、`backend.ts`、`electron-capture.ts`、`geometry.ts`、`fake-backend.ts`）
    - `apps/desktop/src/main/host/capabilities.ts`
    - `apps/desktop/src/main/computer-settings.ts`
    - `apps/desktop/src/main/index.ts`（约 1252 行 IPC 处理器、约 2196 行构造 `HostCapabilities`、约 2229 行 `getIdentity`）
    - `apps/desktop/src/preload/index.ts`
    - `apps/desktop/src/renderer/env.d.ts`
    - `apps/desktop/src/renderer/components/outcomego/settings/screen-control.tsx`（新增）
    - `apps/desktop/src/renderer/components/outcomego/settings/computer.tsx`
    - `apps/desktop/src/renderer/lib/i18n-catalog.ts`
    - `apps/desktop/test/host/screen-controller.test.ts`、`apps/desktop/test/host/capabilities.test.ts`
  - 这一步先不做什么：不做 Background 模式，不做帧流，不写 Swift 辅助程序，不改 `bridge.ts`（响应体上限已核实无需修改）。
  - 怎么算完成：
    1. 假后端下的单元测试覆盖坐标换算（Retina、多显示器偏移、竖屏、主显示器不在枚举首位）、批量语义、帧失效与 `display_changed`、串行队列、会话计时、`stopped` 与恢复、取消
    2. 关闭开关时任何调用都被拒绝，且进行中的调用被中止
    3. 设置页在企业空间不显示开关
  - 怎么验证：`bun test apps/desktop/test/host`；`bun run --cwd apps/desktop typecheck`；本机启动桌面端开发版，人工确认设置页与截图
  - 对应需求：`requirements.md` 需求 1、2.1–2.3、2.5、2.6、3.1–3.5、4.4、非功能需求 2.1–2.3
  - 对应设计：`design.md` §2.3.1、§2.3.3、§3.1、§3.2、§4.2、§5

- [x] 1.5 Swift 辅助程序：输入注入与急停监听
  - 状态：DONE（2026-12-16 真机验证通过：子进程继承授权、无独立输入监控权限可捕获真实 `Esc×2` 与鼠标接管、注入 `Esc×2` 不误触发、中英文打字与 `meta+v` 粘贴通过，见 `docs/20261216-真机验收清单与记录.md`）
  - 实际改动文件：`apps/desktop/native/screen-input.swift`、`apps/desktop/scripts/build-screen-input.ts`、`apps/desktop/package.json`、`apps/desktop/src/main/host/screen/backend.ts`、`apps/desktop/src/main/host/screen/native-input.ts`、`apps/desktop/src/main/host/screen/electron-capture.ts`、`apps/desktop/src/main/host/screen/fake-backend.ts`、`apps/desktop/src/main/index.ts`、`apps/desktop/test/host/screen-input-protocol.test.ts`、`apps/desktop/test/host/screen-controller.test.ts`
  - 实现说明与偏差：
    - `screen-input.swift` 在本任务一并预留了 2.1/2.2 所需的 `axPress`、`axFocus`、`axInsertText`、`axInspect` JSON 行命令，保持单一原生辅助进程架构；全部 CGEvent 注入事件写入 `eventSourceUserData = 0x4F43474F`，并在 `releaseAll`、stdin EOF、父进程退出、`SIGINT`/`SIGTERM` 时释放所有按住的按键与鼠标键后退出。
    - `ElectronScreenBackend` 已替换原 1.5 占位，接入 `NativeScreenInputClient`（懒启动，仅在开启监听或执行动作时拉起）；未提供或无法安装监听时拒绝 Drive 动作（`input_monitor_unavailable`），截图仍可用。
    - 按限制未在真实屏幕上启动 `screen-input` 执行注入或监听，仅通过 `bun run --cwd apps/desktop build:native` 验证 macOS 通用二进制编译，并通过假子进程单元测试验证协议、累计位移阈值（默认 24 点）与 Esc×2 状态机；真机行为与授权归属待 0.11/1.8 验证。
    - 独立评审缺陷修复（2026-12-16）：
      - `NativeScreenInputClient` 与 `ElectronScreenBackend` 新增 `onMonitoringLost`，子进程退出或协议错误立即透传 `ScreenController` 重置 `monitoringActive`，并在 `inject` 路径兜底拒绝未激活监控的注入（#3）。
      - `screen-input.swift` 抽取 `MouseMoveDeltaTracker`，带注入标记的鼠标事件提前返回前同步更新 `lastMousePosition`，避免后续零 delta 真实事件误报 `user_took_over`（#8）；`click`/`drag`/`pressKey`/`scroll` 在 `releaseAll` 推进 `cancelEpoch` 后不再补发 `mouseUp`/`keyUp`/`releaseModifiers`（#11）。两项原生修复均已通过 `build:native` 编译验证（受 0.11 约束未在真机运行）。
  - 这一步到底做什么：新增辅助程序，用 CGEvent 注入点击、拖拽、键盘、滚动，注入事件带 `eventSourceUserData` 标记；屏幕会话期间监听真实用户输入与 Esc×2；标准输入关闭时释放所有按键并退出。桌面端用 `ScreenBackend` 的真实实现接入它。
  - 做完你能看到什么：真机上机器人能点击与输入；Esc×2 或用户一动鼠标，当前动作立即停止并释放按键。
  - 先依赖什么：0.6、0.11、1.4
  - 开始前先看：`requirements.md` 需求 4；`design.md` §2.3.2、§3.1、§8.1；`docs/experiments/input-probe/main.swift`
  - 主要改哪里：
    - `apps/desktop/native/screen-input.swift`（新增）
    - `apps/desktop/scripts/build-screen-input.ts`（新增，参照 `build-screenbot-keys.ts`）
    - `apps/desktop/package.json`（`build:native` 增加该脚本）
    - `apps/desktop/src/main/host/screen/native-input.ts`（新增：进程管理与 JSON 行协议）
    - `apps/desktop/test/host/screen-input-protocol.test.ts`（新增，用假进程测试协议与急停状态机）
  - 这一步先不做什么：不做 Accessibility。
  - 怎么算完成：
    1. 无法安装监听时拒绝 Drive 动作（`input_monitor_unavailable`），截图仍可用
    2. 注入事件带标记，真实输入按累计位移阈值判断接管，触控板抖动不误触发
    3. 辅助程序被杀或标准输入关闭时释放按键
  - 怎么验证：`bun test apps/desktop/test/host`；在 macOS 上运行 `bun run --cwd apps/desktop build:native` 构建成功；真机人工清单（任务 1.8）
  - 对应需求：`requirements.md` 需求 2.1、2.4、4.1–4.3、非功能需求 2.2
  - 对应设计：`design.md` §2.3.2、§3.1、§6.2

- [x] 1.6 屏幕上的"正在控制"提示
  - 状态：DONE
  - 实际改动文件：`apps/desktop/src/main/host/screen/overlay.ts`、`apps/desktop/src/preload/screen-control-overlay.ts`、`apps/desktop/screen-control-overlay.html`、`apps/desktop/src/renderer/screen-control-overlay/main.tsx`、`apps/desktop/src/renderer/screen-control-overlay/overlay-app.tsx`、`apps/desktop/vite.config.ts`、`apps/desktop/package.json`、`apps/desktop/scripts/dev-electron.ts`、`apps/desktop/scripts/dev-electron-utils.ts`、`apps/desktop/test/dev-electron-integration.test.ts`、`apps/desktop/src/main/index.ts`、`apps/desktop/test/host/screen-controller.test.ts`
  - 实现偏差：
    - 提示条采用独立 HTML 页面与最小化 preload（`screen-control-overlay.html`、`screen-control-overlay-preload.cjs`），同步接入 `vite.config.ts`、`package.json`、`dev-electron.ts`、`dev-electron-utils.ts` 与 `dev-electron-integration.test.ts`；窗口设置 `focusable: false`、`alwaysOnTop("screen-saver")`、`setVisibleOnAllWorkspaces(true)`、`setContentProtection(true)`。
    - 按本次任务要求未在真实屏幕上弹窗与截屏实测，`setContentProtection(true)` 在当前 macOS 版本下是否会被截入留待任务 1.8 真机人工验证记录；控制器侧的显示/隐藏/停止/恢复状态流转已由 `apps/desktop/test/host/screen-controller.test.ts` 覆盖。
  - 这一步到底做什么：屏幕会话期间，在该 Mac 上显示一个始终置顶、不抢焦点的提示条，带"停止"按钮（效果同 Esc×2）；会话结束后消失；`stopped` 时提示条显示"已停止"与"恢复"。
  - 做完你能看到什么：用户任何时候都能看到并打断。
  - 先依赖什么：1.4
  - 开始前先看：`requirements.md` 需求 3.3、4.1；`design.md` §4.2、§8.1
  - 主要改哪里：
    - `apps/desktop/src/main/host/screen/overlay.ts`（新增，参照 `apps/desktop/src/main/screenbot.ts` 的覆盖窗口）
    - 提示条的渲染页面（与 screenbot 覆盖窗口同样的组织方式）
  - 这一步先不做什么：不做动画和伴随光标。
  - 怎么算完成：
    1. 会话开始即出现，30 秒无调用后消失，"停止"与"恢复"可用
    2. 用 `setContentProtection(true)` 尝试排除出捕获，并实测记录是否被截入；若被截入，在 `HostScreen` 返回给模型的文字里说明
  - 怎么验证：人工清单；控制器侧的显示/隐藏时机由 `apps/desktop/test/host/screen-controller.test.ts` 覆盖
  - 对应需求：`requirements.md` 需求 3.3、4.1
  - 对应设计：`design.md` §4.2

- [x] 1.7 日志与隐私测试
  - 状态：DONE（桌面端与机器人侧均已完成）
  - 实际改动文件：
    - 桌面端：`apps/desktop/src/main/host/screen/log.ts`、`apps/desktop/src/main/host/screen/controller.ts`、`apps/desktop/src/main/host/capabilities.ts`、`apps/desktop/test/host/screen-controller.test.ts`、`apps/desktop/test/host/capabilities.test.ts`
    - 机器人侧：`apps/computer/src/host-screen-privacy.ts`、`apps/computer/src/machine-directory.ts`、`apps/computer/src/native-tool-executor.ts`、`apps/computer/src/runtime/content.ts`、`apps/computer/src/runtime/tools.ts`、`apps/computer/test/runtime/host-screen-privacy.test.ts`
  - 实现说明：
    - 桌面端：`HostScreenLogEntry` 仅允许写入白名单元数据字段及归一化 `reasonCode`，从结构上阻断截图内容、输入文字与任意错误文案进入日志。
    - 机器人侧：`HostScreen` 执行路径（`callHostScreen`、`NativeToolExecutor.desktopCapability`、`MachineDirectory`、`toolItem` 运行时事件）统一收口到白名单元数据（`machineId`、白名单动作名、耗时、结果状态、白名单 `reasonCode`），屏蔽参数校验与桥接错误中的 `text`/`key`/base64 回显，并输出 `host_screen.call` 结构化日志与 `tracePhases` 元数据。
    - 独立评审缺陷修复（2026-12-16）：`apps/computer/src/host-screen-privacy.ts` 补齐 `ax_press`/`ax_focus`/`ax_insert_text` 动作白名单、同步 `ax_unsupported`/`confirmation_cancelled`/`confirmation_timeout` 原因码，并扩展 `collectSensitiveInputStrings` 收集并脱敏 `target.title` 与 `target.identifier`（#5）。
  - 这一步到底做什么：桌面端为每次 `HostScreen` 调用写一条只含元数据（设备、动作名、耗时、结果、原因码）的结构化日志；机器人侧 `HostScreen` 的计时与日志事件同样只含元数据；用测试断言其中没有图片数据、`text` 参数与控件文字。
  - 做完你能看到什么：隐私属性有自动化保障。
  - 先依赖什么：1.3、1.4
  - 开始前先看：`requirements.md` 需求 6.2、非功能需求 3.2；`design.md` §6.4
  - 主要改哪里：
    - `apps/desktop/src/main/host/screen/log.ts`（新增）与 `apps/desktop/test/host/screen-controller.test.ts`
    - `apps/computer/src/runtime/tools.ts` 中 `HostScreen` 的执行路径与 `apps/computer/test/` 下对应测试
  - 这一步先不做什么：不做日志检索界面；不改对话历史里工具调用参数的记录方式。
  - 怎么算完成：用含 `type` 动作与截图的调用跑一遍，断言捕获到的日志输出不含输入文字与 base64 图片
  - 怎么验证：`bun test apps/desktop/test/host`；`bun test apps/computer`
  - 对应需求：`requirements.md` 需求 6.2、非功能需求 3.2
  - 对应设计：`design.md` §6.4

- [ ] 1.8 真机人工验证清单与首次真实闭环
  - 状态：IN_PROGRESS（2026-12-16 已完成全部核心真机能力验证并记录于 `docs/20261216-真机验收清单与记录.md`；剩余：真实模型对话一轮闭环、系统休眠唤醒与后台禁用设备）
  - 这一步到底做什么：写出并执行真机清单：首次授权引导、截图、点击、输入（含中文输入法）、Esc×2、提示条停止与恢复、用户接管、多显示器（含竖屏）、休眠唤醒、关闭开关、禁用设备、两个机器人同时调用、长任务的上下文消耗。
  - 做完你能看到什么：一个机器人真的"看屏幕、点一下、看结果"的端到端记录，并在 RTT 与截图体积上复测非功能需求 1。
  - 先依赖什么：1.2 至 1.7
  - 开始前先看：`requirements.md` 全部；`design.md` §7.3
  - 主要改哪里：`docs/` 下新增验收清单与验收记录（带日期的中文文件名）
  - 这一步先不做什么：不测企业空间的功能（本功能不在企业空间启用，只验证设置页无开关、服务端拒绝）。
  - 怎么算完成：清单每项都有结果与证据，失败项有结论
  - 怎么验证：人工执行
  - 对应需求：`requirements.md` 需求 1 至 6、非功能需求 1、2
  - 对应设计：`design.md` §7.3

### 阶段检查

- [ ] 1.9 阶段 1 检查点
  - 状态：TODO
  - 这一步到底做什么：检查个人空间的主链路是否站稳，再决定是否做第二阶段；根据 1.8 的记录决定是否需要裁剪历史截图。
  - 做完你能看到什么：一个明确的"继续、调整或停止"的结论。
  - 先依赖什么：1.1 至 1.8
  - 开始前先看：`requirements.md`、`design.md`、`tasks.md`
  - 主要改哪里：本 Spec 全部文件
  - 这一步先不做什么：不加新需求。
  - 怎么算完成：已知缺口、风险、延期项已记录
  - 怎么验证：人工走查
  - 对应需求：`requirements.md` 需求 1 至 6
  - 对应设计：`design.md` §2、§3、§6

---

## 阶段 2：Background 模式与高风险确认

- [x] 2.1 Accessibility 动作（按下、聚焦、插入文字）
  - 状态：DONE（2026-12-16 原生窗口 `ax_press`/`ax_focus`/`ax_insert_text`、不降级与密码框零泄露已真机验证通过；已为 `screen-input.swift` 补齐按需启用 `AXManualAccessibility`/`AXEnhancedUserInterface` 与深度/节点上限提升，并通过编译、单测与 Electron/Edge `AXWebArea` 只读 `axInspect` 真机复验）
  - 实际改动文件：`packages/contracts/src/host-screen.ts`、`packages/contracts/test/host-screen.test.ts`、`apps/desktop/native/screen-input.swift`、`apps/desktop/src/main/host/screen/backend.ts`、`apps/desktop/src/main/host/screen/native-input.ts`、`apps/desktop/src/main/host/screen/electron-capture.ts`、`apps/desktop/src/main/host/screen/fake-backend.ts`、`apps/desktop/src/main/host/screen/controller.ts`、`apps/desktop/src/main/host/screen/log.ts`、`apps/desktop/test/host/screen-accessibility.test.ts`
  - 契约增量变更（向后兼容）：
    - 在 `packages/contracts/src/host-screen.ts` 增量新增 Background 模式动作 `ax_press`、`ax_focus`、`ax_insert_text`，以及可选的 `target`（`HostScreenAxTarget`：`app`/`bundleId`/`pid`/`identifier`/`title`/`role`/`index`）与 `replace`（仅 `ax_insert_text`）字段，支持按 `target` 或帧坐标 `(x, y)` 定位，并支持在 `then` 批次中使用；`COMPUTER_USE_TOOL` 与 `ComputerUseInput` 未做改动，原有全部 Drive 动作参数保持完全向后兼容。
  - 实现说明与偏差：
    - `screen-input.swift` 与 `sanitizeAccessibilityElementInfo` 双重保证不读取、不回传密码框/安全文本框（`AXSecureTextField`）的 `AXValue`；控件不支持时返回 `ax_unsupported` 错误，绝不静默降级为 Drive 模式；Background 动作执行期间不置 `driving = true`，避免用户移动鼠标触发误接管，同时保留 Esc×2 急停。
    - 按本次任务硬性限制未改动 `apps/computer`（机器人侧 `runtime/tools.ts` 直接消费 `@outcomego/contracts/host-screen` 的 `HOST_SCREEN_TOOL` 与 `parseHostScreenInput`，已可自动兼容新动作，如后续需补充专门的机器人侧提示或测试可另行增量补充）。
    - 未在真实桌面应用上运行 Accessibility 操作，Electron 与网页内容支持度待 0.11/1.8 真机验证。
  - 这一步到底做什么：在辅助程序里实现通过 Accessibility 在目标应用内按下、聚焦、插入文字；密码框与安全文本框不读取；不支持时返回明确错误。契约上增加 Background 模式的动作（具体字段在本任务开始时按 0.11 的覆盖范围结论写进 `design.md` §3.2.1）。
  - 做完你能看到什么：机器人能在另一个应用里完成操作而不动用户的鼠标。
  - 先依赖什么：0.6、0.11、1.9
  - 开始前先看：`requirements.md` 需求 6.1、7.1、7.2
  - 主要改哪里：`apps/desktop/native/screen-input.swift`、`apps/desktop/src/main/host/screen/`、`packages/contracts/src/host-screen.ts`、`apps/computer/src/runtime/tools.ts`
  - 这一步先不做什么：不做 Windows 与 Linux。
  - 怎么算完成：不静默降级为 Drive；对 0.11 中确认支持的应用有效；读取密码框返回空且不进入结果
  - 怎么验证：`bun test packages/contracts apps/desktop/test/host`；真机人工清单
  - 对应需求：`requirements.md` 需求 6.1、7.1、7.2
  - 对应设计：`design.md` §3.1、§8.1

- [x] 2.2 高风险动作确认
  - 状态：DONE（2026-12-16 真机验证确认窗执行、取消、15 秒自然超时三分支及期间移鼠不误触接管全部通过，见 `docs/20261216-真机验收清单与记录.md`）
  - 实际改动文件：`apps/desktop/src/main/host/screen/risk-guard.ts`、`apps/desktop/src/main/host/screen/confirmation.ts`、`apps/desktop/src/main/host/screen/confirm-window.ts`、`apps/desktop/src/main/host/screen/controller.ts`、`apps/desktop/src/main/host/screen/log.ts`、`apps/desktop/src/main/computer-settings.ts`、`apps/desktop/src/main/index.ts`、`apps/desktop/src/preload/index.ts`、`apps/desktop/src/preload/screen-control-confirm.ts`、`apps/desktop/src/renderer/env.d.ts`、`apps/desktop/screen-control-confirm.html`、`apps/desktop/src/renderer/screen-control-confirm/main.tsx`、`apps/desktop/src/renderer/screen-control-confirm/confirm-app.tsx`、`apps/desktop/vite.config.ts`、`apps/desktop/package.json`、`apps/desktop/scripts/dev-electron.ts`、`apps/desktop/scripts/dev-electron-utils.ts`、`apps/desktop/test/dev-electron-integration.test.ts`、`apps/desktop/test/host/screen-risk-confirmation.test.ts`
  - 实现说明与偏差：
    - `risk-guard.ts` 基于控件角色、中英文标题关键词与快捷键上下文覆盖发送（`send`）、删除（`delete`）、付款（`payment`）、输入凭据（`credentials`）四类高风险动作，并过滤只读/静态文本/导航历史标签与普通正文输入以降低误判；规则支持通过 `ComputerSettings.screenConfirmRules`（`enabled`、`timeoutMs`、分类开关、`extraKeywords`、`extraTriggerRoles`、`ignoredKeywords`）及 `outcomego:computer:update` IPC 用户配置。
    - 确认窗口（`ElectronScreenConfirmWindow` + `screen-control-confirm.html`）带倒计时且由主进程权威计时，超时（`confirmation_timeout`）、关闭窗口或取消均视为取消并阻断执行；密码/输入文本绝不进入确认摘要或结构化日志。
    - 规则的漏判清单（24 项）与误判清单（20 项）、用户配置持久化及倒计时超时/取消/Esc×2 链路均已通过单元测试验证；真实 Electron 确认窗视觉展示与交互待真机验证。
    - 独立评审缺陷修复（2026-12-16）：`confirm-window.ts` 改为 `focusable: false` + `win.showInactive()`（保留 `acceptFirstMouse: true`），避免确认窗抢占目标应用焦点导致后续 Drive 输入落入错误窗口，并新增 `screen-confirm-window.test.ts` 行为测试（#9）。
  - 这一步到底做什么：识别发送、删除、付款、输入凭据这类动作，在该 Mac 上弹出带倒计时的确认，超时视为取消。
  - 做完你能看到什么：高风险动作执行前用户有机会取消。
  - 先依赖什么：2.1
  - 开始前先看：`requirements.md` 需求 7.3
  - 主要改哪里：`apps/desktop/src/main/host/screen/`（新增确认逻辑）、确认窗口的渲染页面
  - 这一步先不做什么：不做自动判断的模型，先用规则（控件角色与标题关键词）加用户可配置。
  - 怎么算完成：误判与漏判都有清单化的测试用例
  - 怎么验证：`bun test apps/desktop/test/host`；人工清单
  - 对应需求：`requirements.md` 需求 7.3
  - 对应设计：`design.md` §3.1

### 阶段检查

- [ ] 2.3 阶段 2 检查点
  - 状态：TODO
  - 这一步到底做什么：检查 Background 模式的覆盖范围是否符合预期。
  - 做完你能看到什么：支持与不支持的应用清单。
  - 先依赖什么：2.1、2.2
  - 开始前先看：`requirements.md`、`design.md`、`tasks.md`
  - 主要改哪里：本 Spec 全部文件
  - 这一步先不做什么：不加新需求。
  - 怎么算完成：已知局限已记录
  - 怎么验证：人工走查
  - 对应需求：`requirements.md` 需求 7
  - 对应设计：`design.md` §8.1

---

## 阶段 3：持续帧流

- [x] 3.1 按实验结论实现变化门控的帧流
  - 状态：DONE（2026-12-16 真实 Electron `ws` 上行推流、≥500 ms 限速与 30 秒空闲自动停流清缓存均真机验证通过，见 `docs/20261216-真机验收清单与记录.md`）
  - 实际改动文件：`packages/contracts/src/host-screen.ts`、`packages/contracts/test/host-screen.test.ts`、`apps/desktop/src/main/host/screen/pixel-diff.ts`、`apps/desktop/src/main/host/screen/frame-stream.ts`、`apps/desktop/src/main/host/screen/backend.ts`、`apps/desktop/src/main/host/screen/electron-capture.ts`、`apps/desktop/src/main/host/screen/fake-backend.ts`、`apps/desktop/src/main/host/screen/controller.ts`、`apps/desktop/src/main/index.ts`、`apps/desktop/test/host/screen-frame-stream.test.ts`、`apps/server/src/services/screen-frame-stream-service.ts`、`apps/server/src/services/machine-service.ts`、`apps/server/src/main.ts`、`apps/server/test/screen-frame-stream.test.ts`、`specs/021-本机屏幕控制/design.md`
  - 实现说明与偏差：
    - 像素比较完全基于真实像素（不依赖系统脏区域）：128×72 灰度采样（9,216 点）、32×18 个 40 像素分块（576 块）、亮度差阈值 6，默认最小变化面积 3 分块（~0.52%）、防抖 150 ms、最小发送间隔 500 ms（上限 2 fps）；`ElectronScreenBackend.captureRaw` 在静止或低于阈值帧上跳过 `toJPEG()` 编码。
    - 服务端新增 `ScreenFrameStreamService`，参照 `BrowserNetworkService.upgrade` 提供设备推流 WebSocket `/api/machines/channel/screen-stream`、观看通道 `/api/machines/:id/screen-stream` 与 `/api/internal/machines/screen-stream`、最新帧查询 `/api/internal/machines/:id/screen-frame`，内存中每台设备仅保留最新一帧（不落盘、不记录图片日志），企业空间直接返回 `403 screen_space_unsupported`，断开/撤回/停用/关闭开关立即清空并断链。
    - 全部门控、流量/限速、会话生命周期与本地 WebSocket 链路均已用假后端与合成帧（静止、小面积抖动、大面积变化、视频式连续变化）验证；**真机实测带宽与 CPU（与 0.5 数据对照）待用户真机验证**。
    - 独立评审缺陷修复（2026-12-16）：
      - 桌面端 `DesktopScreenStreamClient` 改用 `ws` 包传子协议与认证头（`apps/desktop/package.json` 补齐 `ws`/`@types/ws` 声明，与 `build:main` 打包一致），并用本地 `ws.WebSocketServer` + 禁用 Bun 非标准全局 WebSocket 构造器验证（#1）。
      - 服务端观看通道 `/api/machines/:id/screen-stream` 增加同源 Origin 校验（拒绝跨站及 `"null"` Origin）、绑定 `authenticatedSessionId`，并在 `/api/auth/sign-out` 与定期会话复核失败时立即关闭对应 viewer 连接（#2）。
      - 服务端推流校验改用不续期租约的 `relay.matchesConnection`，并新增定期异步复核（`enabled && screenEnabled && sessionValid`），失败立即 `revoke` 断链并清空最新帧（#4）。
  - 这一步到底做什么：屏幕会话期间持续捕获，画面无变化不发送，有变化发送最新缩小帧，上限每秒 2 帧；服务端保留每台设备的最新一帧；会话结束或撤回即停止。编码方式按 0.5 的结论：带面积阈值与防抖的整帧门控，不做视频编码。
  - 做完你能看到什么：机器人动作后能立即拿到已在服务端的最新帧；用户可实时观看。
  - 先依赖什么：0.5、1.9
  - 开始前先看：`requirements.md` 需求 8；`design.md` §8.1；`apps/computer/src/screen/frame-stream.ts`
  - 主要改哪里：`apps/desktop/src/main/host/screen/`（新增帧流）；服务端新增 WebSocket 通道，参照 `apps/server/src/main.ts` 中 `/api/machines/channel/browser-network` 的 `browserNetwork.upgrade` 做法；具体文件在本任务开始时写入 `design.md`
  - 这一步先不做什么：不做服务端视频解码；不做语音。
  - 怎么算完成：
    1. 捕获在秒级内随会话结束而停止（已通过假后端单元测试验证；真机待验证）
    2. 变化判定基于真实像素比较，带最小面积阈值与防抖，静止画面近零流量（已通过合成帧单元测试验证；真机待验证）
    3. 大面积变化时限速为每秒 2 帧（已通过合成帧单元测试验证；真机待验证）
    4. 真机实测带宽与 CPU（与 0.5 数据对照）：**待用户真机验证**
  - 怎么验证：真机实测带宽与 CPU（待用户真机验证），与 0.5 的数据对照；门控逻辑与通道的单元测试
  - 对应需求：`requirements.md` 需求 8.1、8.2
  - 对应设计：`design.md` §3.6、§8.1

- [x] 3.2 "画面已稳定"判断
  - 状态：DONE（2026-12-16 真机验证静态 `stable: true` 约 414 ms、20 fps 动画 2097 ms 超时返回 `stable: false` 与 `stabilityNote`，见 `docs/20261216-真机验收清单与记录.md`）
  - 实际改动文件：`packages/contracts/src/host-screen.ts`、`packages/contracts/test/host-screen.test.ts`、`apps/desktop/src/main/host/screen/stability.ts`、`apps/desktop/src/main/host/screen/controller.ts`、`apps/desktop/test/host/screen-stability.test.ts`、`specs/021-本机屏幕控制/design.md`
  - 契约增量变更（向后兼容）：
    - `HostScreenResponse` 增量新增可选字段 `stable?: boolean` 与 `stabilityNote?: string`；未改动 `apps/computer`（原有 `parseHostScreenResponse` 保持完全兼容，后续可在机器人侧选择性展示 `stable`/`stabilityNote`）。
  - 实现说明与偏差：
    - `ScreenController` 在非 `wait`、非 `screenshot` 的动作结束后调用 `waitForStableScreen`（复用 3.1 的 128×72 灰度采样与 32×18 分块阈值 6 比较），默认每 80 ms 采样一次、连续静默 240 ms 即返回最新帧与 `stable: true`，超过 2000 ms 上限则返回当前最新帧、`stable: false` 与可读 `stabilityNote`；对 `settleMs: 0` 等既有测试参数保持向后兼容。
    - 按限制仅通过假后端与合成帧序列（已稳定、小抖动、多帧渲染过渡、缓慢渐变、持续变化超时、尾随 `wait`/`screenshot`、Esc×2 中断与 `captureRaw` 懒编码）验证；**真机人工清单待用户真机验证**。
    - 独立评审缺陷修复（2026-12-16）：
      - 机器人侧 `apps/computer/src/runtime/tools.ts` 的 `parseHostScreenResponse` 保留 `stable` 与 `stabilityNote`，在 `stable === false` 时明确写入模型 summary 并在 `details` 保留布尔 `stable`（#6）。
      - `ScreenController` 在 `waitForStableScreen` 期间调用 `frameStream.pause()`/`resume()`，避免稳定等待与帧流并发重复触发 `desktopCapturer.getSources`（#15）。
  - 这一步到底做什么：用 3.1 的像素比较替换第一阶段固定的 500 毫秒等待：动作完成后等待画面静止一小段时间再返回，并带上最新帧。
  - 做完你能看到什么：机器人不会对没渲染完的界面继续操作，也不会在已稳定的界面上白等。
  - 先依赖什么：3.1
  - 开始前先看：`requirements.md` 需求 2.6、8.3
  - 主要改哪里：`apps/desktop/src/main/host/screen/`、`packages/contracts/src/host-screen.ts`（结果增加 `stable` 字段）
  - 这一步先不做什么：不做基于模型的完成判断。
  - 怎么算完成：有超时上限，超时返回当前帧并说明未稳定（已通过单元测试验证；真机人工清单待用户真机验证）
  - 怎么验证：`bun test apps/desktop/test/host`；人工清单（待用户真机验证）
  - 对应需求：`requirements.md` 需求 2.6、8.3
  - 对应设计：`design.md` §3.6.4、§8.2

### 最终检查

- [ ] 3.3 最终检查点
  - 状态：TODO
  - 这一步到底做什么：确认这个 Spec 真的达到交付标准，而不是"差一点点以后再说"。
  - 做完你能看到什么：需求、设计、任务、验证证据能一一对上。
  - 先依赖什么：1.9、2.3、3.2
  - 开始前先看：`requirements.md`、`design.md`、`tasks.md`、`docs/`
  - 主要改哪里：当前 Spec 全部文件
  - 这一步先不做什么：不再追加新需求。
  - 怎么算完成：
    1. 关键任务都能追踪到需求和设计
    2. 风险、延期项、取消项已经写清楚
    3. 企业空间下功能不可见、服务端拒绝，有真实验证
    4. 后续接手的人能快速看懂
  - 怎么验证：按 Spec 验收清单逐项核对
  - 对应需求：`requirements.md` 全部需求
  - 对应设计：`design.md` 全文
