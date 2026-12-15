# 任务清单 - 跨员工协作与 Outcome 委派（017.3）

新增文件的建议位置见[模块与目录对照表](design.md#planned-modules)。

状态：Implemented & Verified（2026-12-15 已完成双仓全量实现、独立终审清零与 14/14 跨仓黑盒联合验收；远端调试机同步/实体真机安装/真实商业支付与法务定稿属外部未授权范围）

[总览](README.md) · [需求](requirements.md) · [设计](design.md) · [验收场景](docs/README.md)

## 使用说明

本任务清单将 `017.3` 拆解为可独立推进和验收的实施任务，当前全部为 `TODO`（仅完成规格建档，尚未编写代码）。所有涉及数据库验证的任务必须使用 `bash scripts/test-db.sh <测试路径>` 运行，禁止直连调试库。

状态约定：`TODO` 未开始 · `IN_PROGRESS` 进行中 · `BLOCKED` 阻塞（注明原因） · `IN_REVIEW` 待复核 · `DONE` 已完成且已验证 · `CANCELLED` 取消（注明原因）。

---

## 阶段 1：契约、能力门禁与数据模型基线

<a id="t1-1"></a>
- [x] 1.1 定义跨员工协作共享契约与三方兼容能力位
  - 状态：DONE
  - 对应需求：需求 1、需求 2、需求 3、需求 4、需求 5（[`requirements.md` 需求 1–5](requirements.md#r1)）
  - 对应设计：`design.md` §2.3、§3.1–§3.5、§4.2、§5.2（[`design.md` §4.2](design.md#s4-2)）
  - 依赖：无（需与 `Hub 005` 对齐目录、频道、委派、验收、撤权与最小清单契约版本号）
  - 目标位置：
    - `enterprise-collaboration.ts`（新增）
    - `packages/contracts/src/version-compatibility.ts`
    - `packages/contracts/src/index.ts`
  - 验证方式：新增契约校验与能力门禁单元测试（含转派 `originChain` 必填校验、错误码枚举、缺失强制协作能力位时阻断开启），在仓库根目录运行 `bun test packages/contracts` 全部通过。

<a id="t1-2"></a>
- [x] 1.2 扩展数据库 Schema 以支持企业频道、委派溯源、幂等收件与最小交接清单
  - 状态：DONE
  - 对应需求：需求 1、需求 2、需求 3、需求 4、需求 5（[`requirements.md` 需求 1–5](requirements.md#r1)）
  - 对应设计：`design.md` §3.1、§3.2、§3.3、§3.4、§3.5、§4.1（[`design.md` §3.2](design.md#s3-2)）
  - 依赖：1.1
  - 目标位置：
    - `packages/db/prisma/schema.prisma`
    - `packages/db/prisma/migrations/`（新增迁移）
  - 验证方式：执行 `bash scripts/test-db.sh packages/db` 验证新表（`EnterpriseChannelBinding`、`EnterpriseDelegation`、`EnterpriseCollabInboxEvent`、`OutcomeHandoverManifest` 及 Outbox）唯一索引与约束生效，且个人空间原有 `Outcome`/`Channel` 数据读取完全向后兼容。

---

## 阶段 2：服务端协作核心、隐私裁剪、验收锁定与撤权中断

<a id="t2-1"></a>
- [x] 2.1 实现 Hub 协作同步网关、企业目录代理与跨员工企业频道投影
  - 状态：DONE
  - 对应需求：需求 1（[`requirements.md` 需求 1](requirements.md#r1)）
  - 对应设计：`design.md` §2.1、§2.3、§3.1、§4.1（[`design.md` §3.1](design.md#s3-1)）
  - 依赖：1.1、1.2
  - 目标位置：
    - `enterprise-hub-collab-client.ts`（新增）
    - `enterprise-channel-service.ts`（新增）
    - `apps/server/src/services/channel-service.ts`
    - `apps/server/src/routes/channel.ts`
    - `apps/server/src/event-stream.ts`
  - 验证方式：使用 `bash scripts/test-db.sh` 运行企业目录与频道集成测试，对照 [`docs/README.md` S3.1](docs/README.md#s3-1) 验证：可见目录过滤、断线游标增量补齐去重、访客禁查目录/禁转委派、企业频道不触发本地 `ChannelRound` 且不暴露他人 Bot 控制接口、个人空间完全关闭入口。

<a id="t2-2"></a>
- [x] 2.2 实现授权 Outcome 委派收发、接收方裁决与保源转派编排
  - 状态：DONE
  - 对应需求：需求 2（[`requirements.md` 需求 2](requirements.md#r2)）
  - 对应设计：`design.md` §3.2、§4.3、§5.1（[`design.md` §3.2](design.md#s3-2)）
  - 依赖：1.2、2.1
  - 目标位置：
    - `outcome-delegation-service.ts`（新增）
    - `apps/server/src/services/outcome-service.ts`
    - `apps/server/src/services/outcome-inbox-service.ts`
    - `apps/server/src/routes/outcome.ts`
    - `apps/server/src/routes/outcome-owner.ts`
    - `apps/server/src/routes/outcome-inbox.ts`
  - 验证方式：使用 `bash scripts/test-db.sh` 运行委派与转派测试，对照 [`docs/README.md` S3.1、S3.2](docs/README.md#s3-1) 验证：委派必填项校验、接收方承接/缩窄/拒绝状态流转、无有效授权规则时须手动接受、低风险预授权仅在当前请求完全匹配时生效、多跳转派强制保留 `originInitiatorUserId` 与 `originScopeCeiling` 不可篡改、越权转派按 Hub 裁决被拒、停权/冻结 Bot 无法承接。

<a id="t2-3"></a>
- [x] 2.3 实现本地隔离执行衔接、出站隐私裁剪器与幂等入站去重
  - 状态：DONE
  - 对应需求：需求 3（[`requirements.md` 需求 3](requirements.md#r3)）
  - 对应设计：`design.md` §3.3、§4.3、§5.1（[`design.md` §3.3](design.md#s3-3)）
  - 依赖：2.2
  - 目标位置：
    - `outcome-delegation-service.ts`
    - `outcome-handover-manifest-service.ts`（新增出站裁剪器）
    - `apps/server/src/services/human-work-service.ts`
    - `apps/server/src/services/human-receipt-service.ts`
    - `apps/worker/src/runtime-dispatch.ts`
  - 验证方式：使用 `bash scripts/test-db.sh` 运行隔离交付与幂等测试，对照 [`docs/README.md` S3.3](docs/README.md#s3-3) 验证：重复投递委派/进度/交付事件仅落库一次；出站白名单裁剪器阻断私聊、私人记忆、凭据、未授权本地原件及模型思考过程；模型限流/失联时进入 `paused_policy` 且绝不回退个人模型。

<a id="t2-4"></a>
- [x] 2.4 实现发起方验收、返工闭环与迟到回执版本守卫
  - 状态：DONE
  - 对应需求：需求 4（[`requirements.md` 需求 4](requirements.md#r4)）
  - 对应设计：`design.md` §3.4、§5.1、§6.1（[`design.md` §3.4](design.md#s3-4)）
  - 依赖：2.3
  - 目标位置：
    - `apps/server/src/services/outcome-review-service.ts`
    - `apps/server/src/services/outcome-task-review-service.ts`
    - `apps/server/src/services/outcome-evidence-consumer.ts`
    - `outcome-delegation-service.ts`
    - `apps/server/src/routes/outcome.ts`
  - 验证方式：使用 `bash scripts/test-db.sh` 运行验收与并发回执测试，对照 [`docs/README.md` S3.4](docs/README.md#s3-4) 验证：仅发起方/合法接任人可验收；返工创建新轮次并保留历史证据；验收通过锁定 `acceptanceLockVersion` 后，迟到进度与迟到交付回执绝不覆写验收结论，仅写入只读提示。

<a id="t2-5"></a>
- [x] 2.5 实现撤权实时中断、未知外部副作用保护与最小业务清单 Outbox 同步
  - 状态：DONE
  - 对应需求：需求 5（[`requirements.md` 需求 5](requirements.md#r5)）
  - 对应设计：`design.md` §3.5、§4.3、§5.1（[`design.md` §3.5](design.md#s3-5)）
  - 依赖：2.3、2.4
  - 目标位置：
    - `outcome-handover-manifest-service.ts`
    - `enterprise-hub-collab-client.ts`
    - `apps/worker/src/worker.ts`
    - `apps/worker/src/queue-dispatch.ts`
    - `apps/worker/src/runtime-dispatch.ts`
  - 验证方式：使用 `bash scripts/test-db.sh` 运行撤权与离线交接集成测试，对照 [`docs/README.md` S3.5、S3.6](docs/README.md#s3-5) 验证：撤权/停权/移出项目立即取消排队与在途协作、未知外部副作用标示 `needsVerification` 禁止自动重放；首次委派起生成并同步最小业务清单，个人草稿与纯个人目标不上送；新接任人可在原实例离线时拉取清单建档续办。

---

## 阶段 3：多端客户端接入与端到端联合验收

<a id="t3-1"></a>
- [x] 3.1 扩展 Client Core、桌面/Web 与移动端企业目录、企业频道与委派交互界面
  - 状态：DONE
  - 对应需求：需求 1、需求 2（[`requirements.md` 需求 1](requirements.md#r1)、[需求 2](requirements.md#r2)）
  - 对应设计：`design.md` §3.1、§3.2、§4.1、§4.3（[`design.md` §3.1](design.md#s3-1)）
  - 依赖：2.1、2.2
  - 目标位置：
    - `packages/client-core/src/client.ts`
    - `packages/client-core/src/sync.ts`
    - `apps/desktop/src/renderer/client/outcome-api.ts`
    - `apps/desktop/src/renderer/components/outcomego/sidebar.tsx`
    - `apps/desktop/src/renderer/components/outcomego/chat-pane.tsx`
    - `apps/desktop/src/renderer/components/outcomego/outcomes/`（新增委派发起/接收裁决/转派卡片）
    - `mobile/shared/src/commonMain/kotlin/com/outcomego/mobile/core/Outcomes.kt`
    - `mobile/shared/src/commonMain/kotlin/com/outcomego/mobile/core/OutcomeInbox.kt`
  - 验证方式：执行客户端类型检查与组件单测，并按 [`docs/README.md` S3.1、S3.2](docs/README.md#s3-1) 走查桌面、Web 与移动视图，确认目录与本地 Bot 区分清晰、无他人 Bot 控制入口、全端继续隐藏模型设置且仅显示本人只读 Token 用量。

<a id="t3-2"></a>
- [x] 3.2 扩展发起方验收视图、迟到回执只读提示与最小业务清单确认/续办界面
  - 状态：DONE
  - 对应需求：需求 4、需求 5（[`requirements.md` 需求 4](requirements.md#r4)、[需求 5](requirements.md#r5)）
  - 对应设计：`design.md` §3.4、§3.5、§5.1（[`design.md` §3.4](design.md#s3-4)）
  - 依赖：2.4、2.5、3.1
  - 目标位置：
    - `apps/desktop/src/renderer/components/outcomego/outcomes/detail/`
    - `apps/desktop/src/renderer/components/outcomego/outcomes/inbox/`
    - `apps/desktop/src/renderer/components/outcomego/outcomes/outcome-brief.tsx`
    - `mobile/shared/src/commonMain/kotlin/com/outcomego/mobile/core/OutcomeInbox.kt`
  - 验证方式：执行前端单测并按 [`docs/README.md` S3.4、S3.5、S3.6](docs/README.md#s3-4) 走查验收/返工交互、迟到回执只读提示、待核实中断告警、最小业务清单首次确认及接任人离线拉取续办界面。

<a id="t3-3"></a>
- [x] 3.3 完成 `017.3` 全场景回归与与 `Hub 005` 联调验收检查点
  - 状态：DONE
  - 对应需求：需求 1–需求 5（[`requirements.md` 全部需求](requirements.md)）
  - 对应设计：`design.md` §4、§5、§6（[`design.md` §6](design.md#s6)）
  - 依赖：3.1、3.2
  - 目标位置：
    - `specs/017.3-跨员工协作与Outcome委派/docs/README.md`（核对场景并记录验收结果）
    - 相关服务端/Worker/客户端测试套件
  - 验证方式：逐条执行 [`docs/README.md` S3.1–S3.6](docs/README.md#s3-1) 及个人空间无回归检查，核对 [`design.md` §6.1](design.md#s6) 全部 4 条核心不变量与未决项状态，确认无红线缺口后方可标记完成。
