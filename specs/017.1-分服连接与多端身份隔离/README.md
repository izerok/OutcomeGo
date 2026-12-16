# Spec 017.1 · 分服连接与多端身份隔离

状态：Draft（尚未实现） · 2026-12-15

## 1. 定位与范围

本规格是主仓总纲 [Spec 017 · 企业空间接入与协作](../017-企业空间接入与协作/README.md) 的第 1 号子规格（交付阶段 1 首顺位），承接父级 [需求 1](../017-企业空间接入与协作/requirements.md#r1)、[设计 §3.1](../017-企业空间接入与协作/design.md#s3-1)、[兼容 §4.2](../017-企业空间接入与协作/design.md#s4-2) 及验收场景 [S1](../017-企业空间接入与协作/docs/README.md#s1) / [S8](../017-企业空间接入与协作/docs/README.md#s8)，并遵守 [OutcomeGo 与 Hub 双仓协作规范](../../docs/development/20261215-OutcomeGo与Hub双仓协作规范.md)。

- **覆盖范围**：桌面端、移动端（Android / iOS）与 Web 端（含同源托管 Web）的个人/企业分服连接（服务器地址页“连接到企业”选项）、企业认证接入与空间识别、邀请链接安全引导、多空间本地身份/数据/凭据/缓存隔离、企业断连安全暂停（Fail-Closed）与切回个人服保护，以及“客户端 + 企业员工实例 + Hub”三方版本兼容与强制准入门禁。
- **对应 Hub 编号**：`Hub 002`（企业身份、认证、成员生命周期与空间归属）、`Hub 004`（企业员工实例关联与版本治理），方向遵循 `Hub 001`。本规格不依赖 Hub 私有路径或内部实现，也不依赖尚未建档的其他子规格文件。

## 2. 产品红线与边界

1. **个人与企业分服**：个人空间默认直连独立 OutcomeGo Server；仅在地址页显式勾选“连接到企业”并完成企业认证后连接 OutcomeGo Hub，由 Hub 关联本人企业员工实例，无需用户手填内部实例地址。切换项目不切换服务器。
2. **模型统一供给门禁**：企业空间仅使用 Hub 统一提供的模型，员工端隐藏全部模型设置且仅见本人在当前企业的只读 Token 用量。模型界面裁剪与调用约束由后续 `017.2` 细化实现，但本规格负责建立**强制准入门禁**：无法隐藏模型设置的旧版客户端严禁进入企业空间。
3. **单一所有权与离职隔离衔接**：每个机器人同一时间只有一位所有者；员工离职后其企业机器人可直接交接给本企业指定有效用户并隔离前任私人内容（完整交接流程归 `017.4`）。本规格负责客户端与实例接入层的会话隔离、撤权失效及所有权校验能力声明，防止旧端缓存或旧令牌跨身份复用或复活前任访问。
4. **断连不降级、切换不串用**：企业连接中断或授权不可确认时必须安全暂停受影响企业操作，严禁自动回退到个人服务器；主动切回个人服务器仅恢复原个人配置，不得带走企业任务、凭据或费用。

## 3. 现有代码复用与核心差距摘要

| 领域 | 现有可复用代码 | 关键差距 |
| --- | --- | --- |
| 认证与端点探测 | `packages/client-core/src/auth.ts`、`apps/server/src/main.ts`（`/api/auth/config`）、`apps/desktop/src/main/auth-client.ts` | `/api/auth/config` 仅返回 `mode`，缺少空间类型（个人/企业 Hub/员工实例）、企业标识与强制能力集；客户端缺少“勾选态 vs 端点类型”防误选与企业断连暂停策略 |
| 多端地址页与托管 Web | `apps/desktop/src/renderer/components/outcomego/sign-in-flow.tsx`、`apps/desktop/src/renderer/client/runtime-url.ts`、`apps/server/src/web-static.ts`、`apps/android/app/src/main/java/com/outcomego/android/ui/screens/auth/SignInScreen.kt`、`apps/ios/Sources/App/SignInView.swift` | 各端地址页缺少“连接到企业”选项与纠错提示；托管 Web 仅免填地址但未按服务声明区分个人/企业空间；缺少企业邀请链接目标核对与独立认证拦截 |
| 本地多空间隔离 | `mobile/shared/src/commonMain/kotlin/com/outcomego/mobile/core/PlatformServices.kt`（`accountKey` 抽象）、`apps/ios/Sources/Core/SessionRecord.swift`（`ownershipID`） | 桌面 `apps/desktop/src/main/auth-token-store.ts` 与 `renderer/client/auth.ts` 仅单槽/扁平键存储；iOS `SecureSession.swift` 仅存单条 `"current"`；Android `DraftStore`/`OutboxStore`/`AttachmentCache` 未统一按空间分区隔离 |
| 三方版本兼容 | `packages/contracts/src/version-compatibility.ts`、`apps/server/src/system-version.ts`、`apps/desktop/src/renderer/components/outcomego/version-mismatch-banner.tsx` | 仅覆盖双端 SemVer 窗口且桌面端为非阻塞 Toast（托管 Web 返回 `null`），缺少客户端/员工实例/Hub 三方能力协商与企业强制能力阻断门禁 |

## 4. 文档导航

- [需求文档](requirements.md)：5 组用户故事、基于主仓现状的复用/差距说明、可验收标准与非功能要求。
- [设计文档](design.md)：双仓与主仓模块职责、核心数据流、数据结构与接口契约、三方兼容矩阵、失败恢复与未决事项。
- [任务清单](tasks.md)：分阶段可追踪的实施任务（全部 `TODO`），逐项关联需求、设计章节、依赖、真实文件路径与验证方式。
- [验收场景](docs/README.md)：围绕地址页分服、托管 Web 与邀请链接、多空间隔离、断连暂停与三方版本门禁的具体验收场景。
