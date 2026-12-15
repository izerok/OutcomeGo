# 任务清单 - 多云电脑管理与机器人执行环境分配（017.5）

状态：Implemented & Verified（2026-12-15 已完成双仓全量实现、独立终审清零与 14/14 跨仓黑盒联合验收；远端调试机同步/实体真机安装/真实商业支付与法务定稿属外部未授权范围）

[总览](README.md) · [需求](requirements.md) · [设计](design.md) · [验收场景](docs/README.md) · [上级总纲 017 任务 4.1](../017-企业空间接入与协作/tasks.md#t4-1)

## 使用说明

本清单将 `017.5` 的多云电脑管理与机器人执行环境分配能力拆解为可独立推进的实现与验证任务。所有条目当前状态均为 `TODO`，仅在完成实现并通过对应验证方式后方可更新为 `DONE` 并勾选 `[x]`。状态枚举：`TODO` / `IN_PROGRESS` / `BLOCKED` / `IN_REVIEW` / `DONE` / `CANCELLED`。

---

## 阶段 1：多机数据模型、契约与注册表基础

<a id="t1-1"></a>
- [x] 1.1 扩展多云电脑与执行环境绑定数据模型及跨进程契约
  - 状态：DONE
  - 对应需求：需求 1（[`requirements.md` 需求 1](requirements.md#r1)）、需求 2（[需求 2](requirements.md#r2)）、需求 3（[需求 3](requirements.md#r3)）
  - 对应设计：`design.md` §3.1、§3.2、§4.1（[设计 §3.2](design.md#s3-2)、[§4.1](design.md#s4)）
  - 依赖：主仓 `017.1` 空间标识模型、`017.4` Bot 所有权与生命周期状态基线；与 `Hub 004` 对齐分配清单字段
  - 目标位置：`packages/db/prisma/schema.prisma`、`packages/contracts/src/service-protocol.ts`、`packages/contracts/src/computer-network-policy.ts`
  - 验证方式：执行 Prisma schema 校验与迁移测试（`bash scripts/test-db.sh`），核实新增字段与分机配置表对个人空间 `"global"` 既有数据零破坏，且跨进程契约类型检查通过

<a id="t1-2"></a>
- [x] 1.2 实现 `ComputerRegistry` 多机注册表、分机健康探测与 `ComputerClientPool`
  - 状态：DONE
  - 对应需求：需求 1（[`requirements.md` 需求 1](requirements.md#r1)）、非功能需求 1–2（[非功能需求](requirements.md#nfr)）
  - 对应设计：`design.md` §2.2、§3.1、§3.4、§5.2（[设计 §2.2](design.md#s2-2)、[§5.2](design.md#s5-2)）
  - 依赖：1.1
  - 目标位置：`apps/server/src/app-service.ts`、`apps/worker/src/worker.ts`、`apps/server/src/services/snapshot/runtime-health.ts`、新增多机注册与客户端池模块（`apps/server/src/services/`）
  - 验证方式：运行单元测试与 `bash scripts/test-db.sh` 集成测试，验证 `Hub 004` 分配清单幂等同步、按 `computerId` 独立健康探测与单机故障不阻塞其他健康机，且个人空间默认回退单一 `OUTCOMEGO_COMPUTER_URL` 兼容通过

---

## 阶段 2：隔离路由、故障不降级与受控本机门禁

<a id="t2-1"></a>
- [x] 2.1 改造全链路执行环境路由、隔离工作目录/浏览器配置与纯问答免桌面分流
  - 状态：DONE
  - 对应需求：需求 1（[`requirements.md` 需求 1](requirements.md#r1)）
  - 对应设计：`design.md` §2.2、§3.1、§3.3（[设计 §3.1](design.md#s3-1)、[§3.3](design.md#s3-3)）
  - 依赖：1.2（并遵守 `017.2` 企业统一模型供给与只读 Token 约束）
  - 目标位置：`apps/server/src/services/bot-service.ts`、`apps/server/src/services/screen-service.ts`、`apps/server/src/screen-vnc.ts`、`apps/server/src/services/run-service.ts`、`apps/server/src/services/subagent/service.ts`、`apps/server/src/services/plugin-service.ts`、`apps/server/src/services/external-messaging/media-exchange.ts`、`apps/worker/src/worker.ts`、`apps/computer/src/screen-broker.ts`、`apps/computer/src/browser/profile-authority.ts`
  - 验证方式：对照 [`docs/README.md` AC-1](docs/README.md#ac-1) 执行多机路由测试，确认普通 Bot 走默认机、敏感 Bot 走专属机且目录与浏览器 Profile 独立、纯问答任务不触发 `/v1/screens/*` 创建桌面、全链路无个人模型绕过路径

<a id="t2-2"></a>
- [x] 2.2 实现隔离等级强校验、分机网络策略同步与专属机故障禁降级暂停
  - 状态：DONE
  - 对应需求：需求 2（[`requirements.md` 需求 2](requirements.md#r2)）
  - 对应设计：`design.md` §3.3、§5.1、§6（[设计 §3.3](design.md#s3-3)、[§5.1](design.md#s5-1)）
  - 依赖：2.1
  - 目标位置：`apps/server/src/services/computer-network-policy-service.ts`、`apps/server/src/services/browser-network-service.ts`、`apps/computer/src/computer-network-policy.ts`、`apps/worker/src/worker.ts`、`apps/server/src/routes/bot.ts`
  - 验证方式：对照 [`docs/README.md` AC-2](docs/README.md#ac-2) 模拟专属机离线、网络策略失同步、Hub 失联与越权改绑低隔离机请求，验证全部进入安全暂停或被拒且绝不降级至默认机/本机/个人服务器

<a id="t2-3"></a>
- [x] 2.3 实现受控本机任务/能力级范围授权、防扩散校验与即时撤回
  - 状态：DONE
  - 对应需求：需求 3（[`requirements.md` 需求 3](requirements.md#r3)）
  - 对应设计：`design.md` §3.2、§3.3、§5.1（[设计 §3.2](design.md#s3-2)、[§3.3](design.md#s3-3)）
  - 依赖：1.1、2.2
  - 目标位置：`apps/server/src/services/machine-service.ts`、`apps/server/src/machine-relay.ts`、`apps/server/src/machine-http.ts`、`apps/server/src/services/browser-network-service.ts`
  - 验证方式：对照 [`docs/README.md` AC-3](docs/README.md#ac-3) 验证仅授权范围内的设备与能力可调用、超范围与其他本机被拒、不自动扩散为高隔离电脑网络出口、撤权或企业关闭开关后中继立即失效

---

## 阶段 3：换机排空、停权保全与回收防残留

<a id="t3-1"></a>
- [x] 3.1 实现换机排空状态机、旧机控制令牌吊销与未知外部副作用待核实保护
  - 状态：DONE
  - 对应需求：需求 4（[`requirements.md` 需求 4](requirements.md#r4)）
  - 对应设计：`design.md` §3.4、§4.2、§5.1（[设计 §3.4](design.md#s3-4)、[§4.2](design.md#s4-2)）
  - 依赖：2.1、2.2
  - 目标位置：`apps/server/src/services/run-service.ts`、`apps/server/src/services/screen-service.ts`、`apps/worker/src/worker.ts`、`apps/computer/src/screen-broker.ts`、`apps/computer/src/runtime.ts`
  - 验证方式：对照 [`docs/README.md` AC-4](docs/README.md#ac-4) 演练维护换机与临时机到期，确认 `draining` 拒收新任务、释放桌面租约、`controlTokenEpoch` 递增后拒绝旧机迟到回调、`pending_verify` 外部写操作暂停待核实不自动重放

<a id="t3-2"></a>
- [x] 3.2 实现停权冻结、离职交接资产保全门禁与回收环境彻底擦除
  - 状态：DONE
  - 对应需求：需求 5（[`requirements.md` 需求 5](requirements.md#r5)）
  - 对应设计：`design.md` §3.4、§4.2、§5.1、§6（[设计 §3.4](design.md#s3-4)、[§5.1](design.md#s5-1)）
  - 依赖：3.1、主仓 `017.4` 冻结与离职交接状态机（联动 `Hub 008`、`Hub 004`）
  - 目标位置：`packages/messaging/src/retired-agent-cleanup.ts`、`apps/computer/src/bot-agent-store.ts`、`apps/computer/src/screen-broker.ts`、`apps/computer/src/browser/profile-authority.ts`、`apps/server/src/services/bot-service.ts`
  - 验证方式：对照 [`docs/README.md` AC-5](docs/README.md#ac-5) 演练停权与离职回收，验证待交接 Bot 未保全前阻塞回收、已转交 Bot 资产不被误删、回收擦除后旧环境无前任私聊/私人记忆/文件/凭据/浏览器登录态残留，且个人空间 Bot 与设备零受影响

---

## 阶段 4：兼容门禁、审计观测与综合验收

<a id="t4-1"></a>
- [x] 4.1 接入三方能力协商门禁、脱敏安全审计事件与个人版回归测试
  - 状态：DONE
  - 对应需求：非功能需求 1–3（[`requirements.md` 非功能需求](requirements.md#nfr)）
  - 对应设计：`design.md` §5.2、§6、§7（[设计 §5.2](design.md#s5-2)、[§7](design.md#s7)）
  - 依赖：2.3、3.2
  - 目标位置：`packages/contracts/src/version-compatibility.ts`、`apps/server/src/app-service.ts`、`apps/server/src/routes/settings.ts`
  - 验证方式：对照 [`docs/README.md` AC-6](docs/README.md#ac-6) 执行旧版兼容拦截测试、审计日志脱敏检查（不含私聊正文/密钥/Cookie）及个人独立部署完整回归测试

<a id="t4-2"></a>
- [x] 4.2 `017.5` 多云电脑联调与全场景验收收口
  - 状态：DONE
  - 对应需求：需求 1–需求 5（[`requirements.md` 全部需求](requirements.md)）
  - 对应设计：`design.md` §1–§8（[`design.md`](design.md)）
  - 依赖：4.1（并需 `Hub 004`、`Hub 008` 测试联调环境就绪）
  - 目标位置：`specs/017.5-多云电脑管理与机器人执行环境分配/docs/README.md` 及本 Spec 关联测试套件
  - 验证方式：在多机联调环境逐条回放 [`docs/README.md` AC-1 至 AC-6](docs/README.md) 与 [总纲 S5](../017-企业空间接入与协作/docs/README.md#s5)，输出完整验收结论并确认未决项均已闭环或显式登记
