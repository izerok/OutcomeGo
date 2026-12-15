# 任务清单 - 分服连接与多端身份隔离（017.1）

状态：Implemented & Verified（2026-12-15 已完成双仓全量实现、独立终审清零与 14/14 跨仓黑盒联合验收；远端调试机同步/实体真机安装/真实商业支付与法务定稿属外部未授权范围）

[概览](README.md) · [需求](requirements.md) · [设计](design.md) · [验收场景](docs/README.md) · [父级 017 任务 1.1–1.2](../017-企业空间接入与协作/tasks.md#t1-1)

## 状态说明

- `TODO`：未开始 · `IN_PROGRESS`：进行中 · `BLOCKED`：阻塞（需写明原因） · `IN_REVIEW`：待复核 · `DONE`：已完成并验证 · `CANCELLED`：取消（需写明原因）。
- 仅 `状态：DONE` 的任务允许勾选 `[x]`；当前所有任务均为 `TODO`。

---

## 阶段 1：共享契约、服务端空间声明与核心状态机

<a id="t1-1"></a>
- [x] 1.1 扩展共享契约中的空间元信息、分区键与三方版本兼容评估函数
  - 状态：DONE
  - 对应需求：需求 1、需求 3、需求 5（[`requirements.md` 需求 1](requirements.md#r1)、[需求 3](requirements.md#r3)、[需求 5](requirements.md#r5)）
  - 对应设计：`design.md §3.1`、`design.md §3.2`、`design.md §4.1`（[`design.md` §3.1](design.md#s3-1)、[§4.1](design.md#s4-1)）
  - 依赖：无（需与 `Hub 002`、`Hub 004` 对齐端点声明字段与能力枚举命名）
  - 目标位置：
    - `packages/contracts/src/version-compatibility.ts`
    - `packages/contracts/src/index.ts`（导出新增空间与企业兼容契约）
  - 验证方式：运行 `packages/contracts` 单元测试，覆盖个人双端兼容向后回归、三方版本组合裁决、缺失 `hide_model_settings_v1` 等强制能力时返回阻塞错误，以及规范化 `spacePartitionKey` 生成与冲突防护用例。

<a id="t1-2"></a>
- [x] 1.2 扩展服务端 `/api/auth/config`、`/api/system/version` 与 `/api/client-bootstrap` 空间声明
  - 状态：DONE
  - 对应需求：需求 1、需求 2、需求 5（[`requirements.md` 需求 1](requirements.md#r1)、[需求 2](requirements.md#r2)、[需求 5](requirements.md#r5)）
  - 对应设计：`design.md §2.2`、`design.md §3.1`、`design.md §3.3`（[`design.md` §3.1](design.md#s3-1)、[§3.3](design.md#s3-3)）
  - 依赖：1.1
  - 目标位置：
    - `apps/server/src/main.ts`
    - `apps/server/src/system-version.ts`
    - `apps/server/src/routes/client.ts`
    - `apps/server/src/web-static.ts`（核对托管 Web 同源路由与缓存头不破坏空间探测）
  - 验证方式：运行 `apps/server` 路由测试，验证默认个人部署返回 `serverKind: "personal"` 且兼容既有客户端；企业受管实例模式返回正确 `spaceContext` 与实例能力声明；不破坏 Spec 016 托管 Web 登录与 CSRF 校验。

<a id="t1-3"></a>
- [x] 1.3 在 `packages/client-core` 实现分服探测校验、三方门禁与企业断连 Fail-Closed 策略
  - 状态：DONE
  - 对应需求：需求 1、需求 2、需求 4、需求 5（[`requirements.md` 需求 1](requirements.md#r1)、[需求 4](requirements.md#r4)、[需求 5](requirements.md#r5)）
  - 对应设计：`design.md §2.3`、`design.md §4.2`、`design.md §5`（[`design.md` §2.3](design.md#s2-3)、[§4.2](design.md#s4-2)、[§5](design.md#s5)）
  - 依赖：1.1
  - 目标位置：
    - `packages/client-core/src/auth.ts`
    - `packages/client-core/test/auth.test.ts`
  - 验证方式：运行 `packages/client-core` 单元测试，覆盖勾选态与端点类型不匹配拦截、旧个人服无 `serverKind` 向后兼容、企业态断连收敛至 `enterprise_paused_offline` 而不放行受控操作、停权 401/403 立即清凭据，以及三方能力门禁拦截逻辑。

---

## 阶段 2：桌面端、Web 端与移动端分服入口及多空间本地隔离

<a id="t2-1"></a>
- [x] 2.1 改造桌面端、Android、iOS 地址页新增“连接到企业”入口与防误选提示
  - 状态：DONE
  - 对应需求：需求 1（[`requirements.md` 需求 1](requirements.md#r1)）
  - 对应设计：`design.md §2.3.1`、`design.md §5`（[`design.md` §2.3.1](design.md#s2-3-1)、[§5](design.md#s5)）
  - 依赖：1.2、1.3
  - 目标位置：
    - `apps/desktop/src/renderer/components/outcomego/sign-in-flow.tsx`
    - `apps/desktop/src/main/auth-client.ts`
    - `apps/desktop/src/renderer/lib/server-address.ts`
    - `apps/android/app/src/main/java/com/outcomego/android/ui/screens/auth/SignInScreen.kt`
    - `apps/ios/Sources/App/SignInView.swift`
  - 验证方式：执行各端单元测试与界面交互走查（对照 [`docs/README.md` 场景 S1.1](docs/README.md#s1-1)），确认默认不勾选直连个人服、勾选连接 Hub 不需手填实例地址、误选与认证失败明确阻断提示且不自动降级，以及登录后界面清晰展示当前服务器/空间类型/身份。

<a id="t2-2"></a>
- [x] 2.2 实现托管 Web 空间自动识别与全端企业邀请链接安全引导
  - 状态：DONE
  - 对应需求：需求 2（[`requirements.md` 需求 2](requirements.md#r2)）
  - 对应设计：`design.md §2.3.2`、`design.md §3.3`（[`design.md` §2.3.2](design.md#s2-3-2)、[§3.3](design.md#s3-3)）
  - 依赖：1.2、1.3、2.1
  - 目标位置：
    - `apps/desktop/src/renderer/client/runtime-url.ts`
    - `apps/desktop/src/renderer/components/outcomego/auth-gate.tsx`
    - `apps/desktop/src/renderer/lib/app-deep-links.ts`
    - `apps/android/app/src/main/java/com/outcomego/android/navigation/DeepLinkRouter.kt`
    - `apps/ios/Sources/App/AppStore.swift`
  - 验证方式：按 [`docs/README.md` 场景 S1.2](docs/README.md#s1-2) 验证同源个人 Web 与企业 Hub Web 各自准确识别空间且探测失败拒绝猜测；验证企业邀请链接展示真实目标企业、强制独立认证且不复用其他空间令牌。

<a id="t2-3"></a>
- [x] 2.3 实现桌面端与 Web 端按 `spacePartitionKey` 的本地多空间隔离与断连安全暂停
  - 状态：DONE
  - 对应需求：需求 3、需求 4（[`requirements.md` 需求 3](requirements.md#r3)、[需求 4](requirements.md#r4)）
  - 对应设计：`design.md §2.3.3`、`design.md §3.2`、`design.md §4.2`（[`design.md` §2.3.3](design.md#s2-3-3)、[§3.2](design.md#s3-2)、[§4.2](design.md#s4-2)）
  - 依赖：1.3、2.1
  - 目标位置：
    - `apps/desktop/src/main/auth-token-store.ts`
    - `apps/desktop/src/renderer/client/auth.ts`
    - `apps/desktop/src/renderer/lib/bootstrap-snapshot.ts`
  - 验证方式：运行桌面主进程与渲染进程单元测试，验证个人/企业甲/企业乙三空间切换与旧单槽平滑迁移、切换时销毁内存态与 ScreenBot 作用域、企业断连暂停且不回退个人服、主动切回个人服不迁移企业数据与凭据（对照 [`docs/README.md` 场景 S1.3、S1.4](docs/README.md#s1-3)）。

<a id="t2-4"></a>
- [x] 2.4 实现 Android（KMP）与 iOS 多空间本地凭据、草稿、发件箱与附件缓存隔离
  - 状态：DONE
  - 对应需求：需求 3、需求 4（[`requirements.md` 需求 3](requirements.md#r3)、[需求 4](requirements.md#r4)）
  - 对应设计：`design.md §2.3.3`、`design.md §3.2`（[`design.md` §2.3.3](design.md#s2-3-3)、[§3.2](design.md#s3-2)）
  - 依赖：1.1、2.1
  - 目标位置：
    - `mobile/shared/src/commonMain/kotlin/com/outcomego/mobile/core/PlatformServices.kt`
    - `apps/android/app/src/main/java/com/outcomego/android/data/AndroidCoreAdapters.kt`
    - `apps/android/app/src/main/java/com/outcomego/android/data/DraftStore.kt`
    - `apps/android/app/src/main/java/com/outcomego/android/data/OutboxStore.kt`
    - `apps/android/app/src/main/java/com/outcomego/android/data/AttachmentCache.kt`
    - `apps/ios/Sources/App/SecureSession.swift`
    - `apps/ios/Sources/Core/SessionRecord.swift`
    - `apps/ios/Sources/App/AppStore.swift`
  - 验证方式：运行 KMP/Android 单测与 iOS `CoreTests`，验证 `AndroidSecureSessionStore`、草稿/发件箱/附件缓存及 iOS Keychain 多条目分桶隔离、老数据无损迁移至个人分区、A→B→A 切服与企业撤权/断连隔离行为（对照 [`docs/README.md` 场景 S1.3、S1.4](docs/README.md#s1-3)）。

---

## 阶段 3：三方版本兼容门禁落地与全端联合验收

<a id="t3-1"></a>
- [x] 3.1 在桌面、Web、Android 与 iOS 接入企业强制能力阻塞门禁并保持个人兼容不变
  - 状态：DONE
  - 对应需求：需求 5（[`requirements.md` 需求 5](requirements.md#r5)）
  - 对应设计：`design.md §4.1`、`design.md §5`（[`design.md` §4.1](design.md#s4-1)、[§5](design.md#s5)）
  - 依赖：1.1、1.3、2.2、2.3、2.4
  - 目标位置：
    - `apps/desktop/src/renderer/components/outcomego/version-mismatch-banner.tsx`
    - `apps/desktop/src/renderer/components/outcomego/auth-gate.tsx`
    - `apps/android/app/src/main/kotlin/com/outcomego/platform/ServerUpdates.kt`
    - `apps/ios/Sources/Core/ServerUpdates.swift`
  - 验证方式：运行各端版本兼容测试并按 [`docs/README.md` 场景 S1.5](docs/README.md#s1-5) 走查：缺少 `hide_model_settings_v1` 或 `space_isolation_v1` 的旧端进入企业空间时被硬阻断并提示升级，个人空间连接与升级流程保持原样不受影响。

<a id="t3-2"></a>
- [x] 3.2 `017.1` 跨端验收走查与 `017.2` 衔接检查点
  - 状态：DONE
  - 对应需求：需求 1–需求 5（[`requirements.md` 全部需求](requirements.md)）
  - 对应设计：`design.md §6`、`design.md §7`（[`design.md` §6](design.md#s6)、[§7](design.md#s7)）
  - 依赖：2.2、2.3、2.4、3.1
  - 目标位置：
    - `specs/017.1-分服连接与多端身份隔离/docs/README.md`
    - `specs/017.1-分服连接与多端身份隔离/tasks.md`
  - 验证方式：逐项回放 [`docs/README.md` 场景 S1.1–S1.5](docs/README.md#s1-1)，核对双仓协作规范与 `Hub 002`/`Hub 004` 契约一致性，确认未声明 `hide_model_settings_v1` 前不得向生产开放企业空间，为 `017.2` 实施提供稳定空间上下文与门禁基线。
