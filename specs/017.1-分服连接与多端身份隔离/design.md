# 设计文档 - 分服连接与多端身份隔离（017.1）

状态：Draft（尚未实现）

[概览](README.md) · [需求](requirements.md) · [任务清单](tasks.md) · [验收场景](docs/README.md) · [父级 017 设计 §3.1](../017-企业空间接入与协作/design.md#s3-1)

## 1. 概述

### 1.1 目标

1. 为 OutcomeGo 主仓全端（桌面 Electron、同源托管 Web、Android、iOS）建立统一的分服连接、空间识别与多空间本地隔离模型。
2. 在不破坏独立个人 Server 部署与 Spec 016 托管 Web 体验的前提下，以清晰契约对接 `Hub 002`（企业身份与认证）与 `Hub 004`（员工实例关联与版本治理）。
3. 将现有双端版本兼容检查升级为“客户端 + 企业员工实例 + Hub”三方能力协商与强制门禁，保证缺少核心治理能力（如隐藏模型设置、空间隔离、所有权校验）的旧端无法进入企业空间。

### 1.2 覆盖需求

- [`requirements.md` 需求 1](requirements.md#r1)：服务器地址页“连接到企业”分服入口与端点一致性校验
- [`requirements.md` 需求 2](requirements.md#r2)：托管 Web 免地址空间识别与企业邀请链接安全引导
- [`requirements.md` 需求 3](requirements.md#r3)：多空间本地身份、数据、凭据与缓存严格隔离
- [`requirements.md` 需求 4](requirements.md#r4)：企业连接中断安全暂停（Fail-Closed）与可控恢复
- [`requirements.md` 需求 5](requirements.md#r5)：三方版本兼容评估与企业强制能力准入门禁

### 1.3 现有代码基线与改造约束

- **共享契约与核心**：复用 `packages/contracts/src/version-compatibility.ts` 与 `packages/client-core/src/auth.ts`，新增空间元信息、分区键与三方能力协商契约，保证桌面/Web/移动端语义一致。
- **服务端接入层**：复用 `apps/server/src/main.ts`（`GET /api/auth/config`、`GET /api/system/version`）、`apps/server/src/auth.ts`、`apps/server/src/system-version.ts` 与 `apps/server/src/web-static.ts`，通过向后兼容的 JSON 字段扩展暴露空间模式与能力声明，旧版个人客户端忽略新字段即可继续运行。
- **多端实现边界**：桌面与 Web 共享 `apps/desktop/src/renderer/`（通过 `apps/desktop/src/renderer/client/runtime-url.ts` 区分 Electron 与托管 Web），Android 复用 `mobile/shared` KMP 抽象与 `apps/android`，iOS 改造 `apps/ios/Sources/`。所有端严格禁止硬编码 Hub 私有路径或复制 Hub 身份数据库。

---

<a id="s2"></a>
## 2. 架构与责任边界

### 2.1 双仓责任边界（主仓 vs Hub 002 / Hub 004）

| 职责项 | OutcomeGo 主仓（本规格负责） | OutcomeGo Hub（仅按编号引用） |
| --- | --- | --- |
| 分服入口与防误选 | 地址页“连接到企业”选项、端点探测、勾选态与端点类型一致性校验、错误提示 | 暴露 Hub 端点空间声明与企业标识（`Hub 002`） |
| 认证与实例关联 | 按端点声明执行登录交互、保存当前空间会话、不向用户暴露内部实例地址 | 执行企业身份源认证、签发/吊销企业会话、校验成员状态并关联/路由该员工专属实例（`Hub 002`、`Hub 004`） |
| 托管 Web 与邀请链接 | 按同源端点声明区分个人/企业 Web；解析邀请链接、展示目标企业并强制独立认证 | 托管企业 Web 入口、签发并校验企业邀请上下文（`Hub 002`） |
| 多空间本地隔离与断连 | 按 `serverOrigin + spaceKind + enterpriseId + userId` 隔离本地凭据/缓存/草稿/发件箱；断连即 Fail-Closed 暂停企业操作 | 返回会话失效、停权、离职或策略变更状态（`Hub 002`） |
| 三方版本兼容门禁 | 上报客户端能力集与版本、解析三方兼容裁决、对缺失强制能力的旧客户端硬拦截 | 维护企业推荐/最低版本与强制能力清单、评估 Hub 与员工实例组合兼容策略（`Hub 004`、`Hub 002`） |

### 2.2 主仓内部模块职责与复用/差距盘点

| 模块（真实路径） | 现有可复用能力 | 本规格需补齐的差距与职责 |
| --- | --- | --- |
| `packages/contracts/src/version-compatibility.ts` | SemVer 解析比较、`OUTCOMEGO_API_PROTOCOL_VERSION = 2`、双端兼容窗口 | 扩展三方兼容输入/结果结构、定义 `EnterpriseCapability` 枚举与强制门禁判定纯函数 |
| `packages/client-core/src/auth.ts` | `/api/auth/config` 探测、`validateServer`、`assessOutcomeGoAuthSession`、`authHeadersForUrl` | 解析扩展的空间声明与能力集；新增勾选态防误选校验、邀请目标校验及企业态断连 Fail-Closed 评估策略 |
| `apps/server/src/main.ts`、`apps/server/src/system-version.ts`、`apps/server/src/web-static.ts` | `/api/auth/config`、`/api/system/version`、同源静态托管与 Origin 校验 | 在 `/api/auth/config` 与 `/api/system/version` 增补空间模式（默认 `personal`）、企业关联元信息与员工实例能力声明 |
| `apps/desktop/src/main/auth-client.ts`、`apps/desktop/src/main/auth-token-store.ts` | 主进程连接探测（`redirect: "error"`）、单文件原子写入令牌 | `DesktopAuthTokenStore` 从单槽升级为按 `spacePartitionKey` 分区的安全索引存储，支持兼容迁移旧单槽令牌至默认个人分区 |
| `apps/desktop/src/renderer/components/outcomego/sign-in-flow.tsx`、`apps/desktop/src/renderer/components/outcomego/auth-gate.tsx`、`apps/desktop/src/renderer/components/outcomego/version-mismatch-banner.tsx`、`apps/desktop/src/renderer/client/auth.ts`、`apps/desktop/src/renderer/client/runtime-url.ts`、`apps/desktop/src/renderer/lib/app-deep-links.ts`、`apps/desktop/src/renderer/lib/bootstrap-snapshot.ts` | 欢迎/地址/登录三步流程、`isHostedWebMode`、ScreenBot 作用域失效、深链解析、版本 Toast | 地址页新增“连接到企业”复选框与校验；托管 Web 按空间声明渲染个人/企业态；扁平 `localStorage` 键迁移为分桶键；版本门禁在企业态改为阻塞拦截；深链支持企业邀请引导 |
| `mobile/shared/src/commonMain/kotlin/com/outcomego/mobile/core/PlatformServices.kt`、`apps/android/app/src/main/java/com/outcomego/android/data/AndroidCoreAdapters.kt`、`DraftStore.kt`、`OutboxStore.kt`、`AttachmentCache.kt`、`ui/screens/auth/SignInScreen.kt`、`navigation/DeepLinkRouter.kt`、`platform/ServerUpdates.kt` | `SecureSessionStore`/`MobileStateStore` 已含 `accountKey`、`EncryptedSharedPreferences`、三步登录页与深链路由 | 规范 `accountKey` 为完整空间分区键；改造 `DraftStore`/`OutboxStore`/`AttachmentCache` 分桶；登录页新增“连接到企业”与误选校验；深链与版本门禁接入企业规则 |
| `apps/ios/Sources/App/SignInView.swift`、`AppStore.swift`、`SecureSession.swift`、`Core/SessionRecord.swift`、`Core/ServerUpdates.swift` | 三步导航登录、`SessionRecord.ownershipID`、Keychain 持久化、版本检查 | `SecureSession` 从单键 `"current"` 改为按空间分区键分条目存储 + 活动分区索引；`SessionRecord` 增加空间/企业元信息；登录页与版本检查接入企业规则 |

<a id="s2-3"></a>
### 2.3 关键数据流

```mermaid
flowchart TD
    Start["用户输入地址 / 打开托管 Web / 点击邀请链接"] --> Probe["1. 探测目标端点 /api/auth/config 与 /api/system/version"]
    Probe --> KindCheck{"2. 空间类型与入口意图一致?"}
    KindCheck -->|不一致或无法确认| BlockMismatch["阻断并提示核对地址与“连接到企业”选项\n（禁止自动改连/降级）"]
    KindCheck -->|一致: 个人空间| PersonalAuth["3a. 既有个人认证与双端兼容检查"]
    KindCheck -->|一致: 企业空间| GateCheck{"3b. 三方版本与强制企业能力门禁通过?"}
    GateCheck -->|缺少强制能力| BlockUpgrade["硬阻断进入企业空间并提示升级\n（不影响个人空间）"]
    GateCheck -->|通过| EntAuth["4. 经 Hub 认证并关联本人企业员工实例\n（不暴露内部实例地址）"]
    EntAuth --> Partition["5. 按 spacePartitionKey 隔离加载本地存储与工作界面\n（展示服务器/企业空间/身份）"]
    PersonalAuth --> Partition
```

<a id="s2-3-1"></a>
#### 2.3.1 分服地址页连接与认证流（覆盖需求 1）

1. **输入与选项**：桌面、Android、iOS 与非托管 Web 在地址页展示地址输入框与默认未勾选的“连接到企业”选项。
2. **端点预检**：客户端规范化 URL（复用 `normalizeBaseUrl` / `serverAddressProblem`），在认证前调用目标端点的 `GET /api/auth/config`（带 15 秒超时与 `redirect: "error"`），获取 `serverKind`（缺失时按旧版独立个人 Server 处理，即 `personal`）。
3. **一致性拦截**：
   - 未勾选“连接到企业” + 返回 `enterprise_hub` → 阻断并提示“该地址是企业 Hub，请勾选‘连接到企业’后再继续”。
   - 勾选“连接到企业” + 返回 `personal`（或旧版无 `serverKind` 字段的个人服） → 阻断并提示“该地址是个人服务器，请核对企业 Hub 地址或取消勾选”。
   - 勾选“连接到企业” + 返回 `enterprise_employee_instance`（直连内部实例） → 阻断并提示通过企业 Hub 地址接入，防止绕过 Hub 鉴权与治理。
4. **认证与实例关联**：校验通过后按 Hub 声明的认证入口完成登录（具体身份源协议由 `Hub 002` 定义，客户端经统一认证契约承接），成功后由 Hub 返回逻辑会话与当前企业空间上下文（由 Hub 代理或下发受控连接会话至本人员工实例），界面全程展示 Hub/企业名与本人身份，不向用户索要内部实例地址。

<a id="s2-3-2"></a>
#### 2.3.2 托管 Web 免地址识别与邀请链接引导流（覆盖需求 2）

1. **托管 Web**：浏览器访问时 `isHostedWebMode()` 为真，锁定同源 `window.location.origin` 且隐藏服务器地址编辑步骤。页面加载后先请求同源 `/api/auth/config`：
   - 声明 `personal` → 渲染个人空间登录（与 Spec 016 保持一致）；
   - 声明 `enterprise_hub` → 渲染企业空间登录（展示企业名称与企业空间标记，执行三方能力校验）；
   - 请求失败或字段非法 → 停留在阻断错误页，拒绝默认按个人或企业猜测放行。
2. **企业邀请链接**：支持桌面深链（扩展 `outcomego://app/v1/enterprise/join?...`）、移动端深链（`DeepLinkRouter.kt` / iOS Universal Link & URL Scheme）与 Web 邀请路径。客户端仅从链接提取 `hubUrl`、可选邀请凭证（`inviteHint`）与展示用企业提示，必须先向 `hubUrl` 探测验证其确为 `enterprise_hub` 并展示真实企业标识让用户确认，随后要求用户走该企业的完整认证流程；不得自动附带其他空间的 Bearer 令牌。

<a id="s2-3-3"></a>
#### 2.3.3 空间切换与本地清理流（覆盖需求 3）

1. 用户显式触发“切换服务器 / 切换空间”或认证态因撤权/停权失效时，客户端执行原子清理序列：
   - 递增凭证世代号（延续 `credentialGeneration` / `ownershipID`），使所有旧在途请求回调自动丢弃；
   - 终止 SSE / WebSocket / 实时语音 / 桌面 VNC 订阅与后台同步轮询；
   - 桌面端立即清空 `screenBotAccountScope` 并广播 `AUTH_CREDENTIALS_CHANGED_EVENT`；
   - 清空内存中的 `ClientSnapshot`、频道消息窗口与未提交状态。
2. 仅加载目标 `spacePartitionKey` 对应的持久化分区（令牌、用户摘要、草稿、待发队列、附件缓存目录与同步游标）；原空间持久化分区保持独立或按登出策略定向清除，绝不跨分区读写。

---

<a id="s3"></a>
## 3. 核心数据结构与接口契约

<a id="s3-1"></a>
### 3.1 端点空间声明与认证配置扩展（`GET /api/auth/config`）

向后兼容扩展 `apps/server/src/main.ts` 返回结构（旧个人服仅含 `mode`，新客户端缺省按 `serverKind = "personal"` 解析）：

| 字段 | 类型 | 必填 | 说明 | 约束 |
| --- | --- | --- | --- | --- |
| `mode` | `"required" \| "disabled"` | 是 | 既有认证开关 | 个人服兼容保留；企业空间恒为 `"required"` |
| `serverKind` | `"personal" \| "enterprise_hub" \| "enterprise_employee_instance"` | 否（默认 `"personal"`） | 端点角色声明 | 决定分服校验与托管 Web 空间识别 |
| `space` | `SpaceDescriptor \| null` | 否 | 空间展示信息（`spaceKind`、`enterpriseId`、`enterpriseName`、`authMethods`） | `enterprise_hub` 必填且 `enterpriseId` 非空 |
| `compatibility` | `EnterpriseCompatibilityRequirement \| null` | 否 | 企业强制能力清单与最低客户端版本要求 | `enterprise_hub` 必填，用于认证前/主界面前门禁 |

<a id="s3-2"></a>
### 3.2 客户端空间分区键与多空间会话记录

覆盖需求：3、4。各端统一采用确定性规范化格式生成本地隔离键（底层文件名或 Keychain/Keystore 键可使用 SHA-256 摘要，避免特殊字符与路径穿越）：

```text
spacePartitionKey = "<spaceKind>|<normalizedServerOrigin>|<enterpriseIdOrPersonal>|<userId>"
```

- **个人空间**：`personal|https://home.example:8787|__personal__|<userId>`（无认证 `disabled` 模式以 `__local__` 占位）。
- **企业空间**：`enterprise|https://hub.corp-a.example|<enterpriseId>|<enterpriseUserId>`。
- **持久化分桶对象**（桌面 `DesktopAuthTokenStore` + Renderer 存储、Android `EncryptedSharedPreferences` + `DraftStore`/`OutboxStore`/`AttachmentCache`、iOS `SecureSession` Keychain 条目与缓存目录）：
  - 凭据与会话记录（含 `spaceKind`、`serverOrigin`、`enterpriseId`、`enterpriseName`、`userId`、`ownershipID`、`grantedCapabilities`）；
  - 活动空间指针（独立键保存当前选中的 `activePartitionKey`，切换空间仅改指针并重载上下文，不覆盖其他分区凭据）；
  - 同步游标、消息草稿、待发队列与本地附件缓存子目录均挂在各自 `partitionHash` 下。
- **平滑迁移**：老版本升级首次读取时，若检测到旧单槽桌面令牌文件、扁平 `localStorage` 键或 iOS `"current"` Keychain 项，将其一次性归档至对应 `personal|<serverOrigin>|__personal__|<userId>` 分区，不向企业分区迁移。

<a id="s3-3"></a>
### 3.3 邀请链接与受控会话上下文契约

覆盖需求：2、3、4。

- **邀请链接解析结构**：`EnterpriseInviteTarget { hubUrl: string; inviteToken?: string; expectedEnterpriseName?: string }`。
  - 校验规则：`hubUrl` 必须为合法 `http(s)`（生产推荐 `https`），不含内嵌用户名密码，且经实时探测确认 `serverKind === "enterprise_hub"`；链接中自带的名称仅作提示，以 Hub 探测返回的真实 `enterpriseName` 为准。
- **员工实例运行态上下文（`apps/server` → 客户端 `/api/client-bootstrap`）**：
  - 在 `ClientBootstrapView` 扩展只读 `spaceContext` 字段：`{ spaceKind: "personal" | "enterprise"; enterpriseId?: string; enterpriseName?: string; serverDisplayUrl: string; userDisplayName: string; policyState: "active" | "paused_unverified" | "revoked" | "restricted_expired" | "exiting"; grantedCapabilities: EnterpriseCapability[]; }`。
  - 该字段同时为 `017.2`（按 `spaceKind === "enterprise"` 强制隐藏全部模型设置、切换为只读 Token 用量视图）与 `017.4`（展示归属/停权态）提供权威空间标识。

---

<a id="s4"></a>
## 4. 三方版本兼容与状态流转

<a id="s4-1"></a>
### 4.1 三方版本兼容与强制能力门禁（覆盖需求 5）

扩展 `packages/contracts/src/version-compatibility.ts`，在保留既有 `outcomeGoCompatibility`（双端个人空间兼容）不变的基础上，新增三方企业评估函数 `evaluateEnterpriseCompatibility(client, employeeInstance, hub)`：

- **核心强制能力枚举（`EnterpriseCapability`）**：
  - `space_isolation_v1`：具备按空间分区隔离凭据、缓存、草稿与断连不回退个人服能力；
  - `hide_model_settings_v1`：具备在企业空间隐藏全部模型设置入口并仅展示只读 Token 用量入口的能力（由 `017.2` 落地后客户端方可声明，未实现前默认不声明，确保红线不被绕过）；
  - `enterprise_disconnect_fail_closed_v1`：具备企业断连或策略不可确认时暂停企业操作的能力；
  - `bot_ownership_guard_v1`：具备响应所有权世代校验与停权/交接撤权立即失效本地会话的能力（与 `017.4` 衔接）。
  - `enterprise_model_lock_v1`：员工实例只经 Hub 调用企业模型，拒绝个人凭据和历史绑定。客户端隐藏入口不能替代这项执行检查。
  - `enterprise_exit_notice_v1`：支持到期与退出状态提示。只在适用该策略的企业连接中要求。

客户端应具备分区、隐藏模型设置、断连保护和归属校验四项能力。实例应具备统一模型执行、断连保护和归属校验三项能力。Hub 002 与这里使用相同标识。对同一用户，先核对当前授权，再判断商业状态。Hub 007 的 `Restricted` 映射为 `restricted_expired`，`Exiting` 映射为 `exiting`。显示到期或退出原因并只开放获准操作，不自动取得导出权。成员已撤权时始终返回 `revoked`。未能验证策略时暂停，不能沿用缓存权限。无法识别当前强制状态的旧端不得接入该企业。

- **三方评估决策矩阵**：

| 组合场景 | 判定结果 | 系统行为 |
| --- | --- | --- |
| 旧客户端缺少任一 `hub.mandatoryClientCapabilities`（如缺少 `hide_model_settings_v1`） | `enterprise-blocked-client-upgrade-required` | **硬阻断进入企业空间**，全端（含托管 Web 异常缓存场景）展示不可关闭的升级门禁页；旧客户端连接个人服务器不受影响 |
| 旧员工实例缺少 Hub 强制治理能力（如模型锁定或撤权拦截） | `enterprise-blocked-instance-upgrade-required` | 暂停受影响的企业任务并提示联系企业管理员维护员工实例，严禁降级至个人空间 |
| 新客户端 + 旧 Hub（双方均满足强制能力，但 Hub 未开放新增量能力） | `compatible-degraded` | 允许进入企业空间，仅启用 `client ∩ instance ∩ hub` 交集能力，新增个人能力不自动透入企业空间 |
| 三方协议与强制能力均满足 | `compatible` / `update-recommended` | 正常进入企业空间；若有推荐更新仅在合适位置温和提示，不打断正常办公 |
| 个人空间独立连接 | 走既有 `outcomeGoCompatibility` | 与 Hub 版本完全解耦，保持社区版独立升级能力 |

<a id="s4-2"></a>
### 4.2 企业连接与断连状态流转（覆盖需求 4）

| 状态 | 含义 | 进入条件 | 允许动作 / 退出条件 |
| --- | --- | --- | --- |
| `signed_out` | 未登录当前分区 | 首次启动、主动登出或停权撤权 | 发起地址探测与认证，或切换至其他已保存分区 |
| `probing_and_gating` | 端点空间校验与三方兼容门禁检查中 | 提交地址、打开托管 Web 或点击邀请链接 | 校验通过进入 `authenticating`；误选或版本不合规进入 `blocked` |
| `blocked` | 端点类型不匹配、未分配实例或版本门禁阻断 | 探测/门禁失败 | 修正地址/勾选态、升级客户端或联系管理员；严禁自动回退 |
| `enterprise_online` | 企业空间正常在线且策略已确认 | 认证通过 + 实例关联成功 + 门禁通过 | 正常使用获准企业能力；网络中断进入 `enterprise_paused_offline`；401/403 撤权进入 `signed_out` |
| `enterprise_paused_offline` | 企业断连或无法确认企业策略（Fail-Closed） | Hub/实例不可达、超时或策略校验失败 | 暂停新受控企业操作并提示重试；允许用户**显式**切换回个人空间；恢复重验通过回到 `enterprise_online`，重验发现停权/失效则清凭据进入 `signed_out` |

---

<a id="s5"></a>
## 5. 失败处理与安全恢复策略

| 异常场景 | 错误码建议 | 处理策略（Fail-Closed） | 明确禁止行为 |
| --- | --- | --- | --- |
| 勾选“连接到企业”却填个人 Server，或反向误填 | `space_kind_mismatch` | 立即阻断并给出明确纠错操作指引 | 自动切换勾选态、静默改连其他地址 |
| 企业账号停权 / 离职 / 令牌被吊销（401/403） | `enterprise_session_revoked` | 立刻清除该企业分区本地令牌与内存态，回退企业登录页并提示原因 | 凭离线缓存继续放行、影响其他空间登录态 |
| Hub 认证成功但未分配企业员工实例 | `employee_instance_unassigned` | 停留在引导页提示联系企业管理员分配实例并提供重试/登出 | 让用户手填内部实例地址或回退个人服 |
| 企业网络中断 / Hub 不可达 / 策略不可确认 | `enterprise_policy_unverified` | 置为 `enterprise_paused_offline`，暂停受控企业操作，待恢复后重验 | 自动切回个人服务器、将待发队列提交到个人服 |
| 托管 Web 探测失败或无法识别空间类型 | `hosted_space_unknown` | 阻断登录并提示核对访问地址与服务状态 | 默认按个人空间或企业空间放行 |
| 邀请链接目标不可验证或来源异常 | `invite_target_unverified` | 拒绝继续并提示向企业管理员核对链接来源 | 跳过确认自动登录、复用已有其他空间令牌 |
| 旧客户端缺少企业强制能力 | `enterprise_capability_missing` | 阻塞级门禁拒绝进入企业空间，提供升级入口 | 仅弹可忽略 Toast 后放行进入企业主界面 |

---

<a id="s6"></a>
## 6. 正确性属性与测试验证映射

### 6.1 核心正确性不变量

1. **分服不混淆**：任意连接路径（地址页、托管 Web、邀请链接）在未确认端点 `serverKind` 与用户意图一致前，不得发起登录提交（验证需求 1、2）。
2. **分区零串用**：任意时刻内存态与持久层读写均受当前 `spacePartitionKey` 约束，跨空间切换前后不存在共享令牌、草稿、Outbox 或附件缓存（验证需求 3）。
3. **断连不回退**：企业空间在任何网络错误、超时或授权不确定状态下，目标请求源绝不自动变更为个人服务器（验证需求 4）。
4. **红线不降级**：缺少 `hide_model_settings_v1`、`space_isolation_v1` 等强制企业能力的客户端绝不可进入企业空间主界面（验证需求 5）。

### 6.2 追溯验证映射

| 需求 | 设计章节 | 关联任务 | 验证方式与场景 |
| --- | --- | --- | --- |
| [需求 1](requirements.md#r1) | §2.3.1、§3.1、§5 | `1.1`、`1.2`、`2.1` | 契约单测 + 多端地址页交互测试 + [场景 S1.1](docs/README.md#s1-1) |
| [需求 2](requirements.md#r2) | §2.3.2、§3.1、§3.3 | `1.2`、`2.2` | 托管 Web 同源探测测试 + 深链/邀请链接单测 + [场景 S1.2](docs/README.md#s1-2) |
| [需求 3](requirements.md#r3) | §2.3.3、§3.2 | `2.3`、`2.4` | 桌面/Android/iOS 存储分区单测与迁移测试 + [场景 S1.3](docs/README.md#s1-3) |
| [需求 4](requirements.md#r4) | §4.2、§5 | `1.3`、`2.3` | `client-core` 断连状态机单测 + 断网/切回回归 + [场景 S1.4](docs/README.md#s1-4) |
| [需求 5](requirements.md#r5) | §4.1、§5 | `1.1`、`3.1`、`3.2` | 三方兼容矩阵单测 + 旧端拒入联调走查 + [场景 S1.5](docs/README.md#s1-5) |

---

<a id="s7"></a>
## 7. 风险与未决事项

### 7.1 风险

- **客户端缓存遗漏点**：桌面端除 `auth-token-store.ts` 与 `client/auth.ts` 外，渲染进程可能存在其他零散 `localStorage` / IndexedDB 键（如草稿、UI 折叠偏好、更新缓存）；实施阶段 2.3 需全面清点并区分“全局 UI 偏好（如语言/主题）”与“空间敏感数据”。
- **旧版移动端升级兼容**：Android `EncryptedSharedPreferences` 与 iOS Keychain 若迁移失败可能导致老用户意外登出，必须先通过只读探测与幂等迁移测试验证。
- **017.1 与 017.2 门禁衔接**：在 `017.2` 完成全端隐藏模型入口前，客户端不应提前宣称具备 `hide_model_settings_v1` 能力，避免在开发测试之外误放行进入生产企业空间。

### 7.2 未决事项（待与 Hub 002 / Hub 004 联合确认，本规格不擅定）

1. **企业认证具体协议形态**：`Hub 002` 最终支持的企业身份源方式（如账号密码、OIDC/SAML 浏览器跳转、扫码或设备码）将在联调前确认；本规格通过 `space.authMethods` 预留扩展点，不绑死单一身份源实现。
2. **员工实例接入网络形态**：客户端登录 Hub 后，后续业务流量是由 Hub 统一反代路由至员工实例，还是下发受控短效会话令牌直连受管网关，需与 `Hub 004` 最终拍板（对用户侧均保持“不手填内部实例地址”的统一体验）。
3. **企业离线可只读查看范围**：企业断连进入 `enterprise_paused_offline` 后，是否允许只读查看当前屏幕已加载的历史文本，或是否按企业安全等级立即锁屏遮罩，待与 `Hub 002` 安全策略联合确认（无论何种策略，均严禁新操作与自动回退个人服）。
4. **三方版本兼容窗口与支持周期**：企业最低版本窗口长度、宽限期及停服公告策略待与 `Hub 004` / `Hub 007` 共同确认。
