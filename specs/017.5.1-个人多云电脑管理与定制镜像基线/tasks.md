# 任务清单 - 个人多云电脑管理与定制镜像基线

状态：Completed（全部 5 项任务已完成并通过自动化验收 · 2026-12-15）

## 阶段 1：个人模式多云电脑服务端与客户端

<a id="t1"></a>
- [x] 1.1 实现个人模式多云电脑 CRUD、探活测试与安全删除接口
  - 状态：DONE
  - 依赖：无（复用 `017.5` 既有 `Computer` 表与 `ComputerRegistry`）
  - 内容：在 [packages/contracts/src/execution-environment.ts](../../packages/contracts/src/execution-environment.ts)、[apps/server/src/services/execution-environment/computer-registry.ts](../../apps/server/src/services/execution-environment/computer-registry.ts)、[computer-client-pool.ts](../../apps/server/src/services/execution-environment/computer-client-pool.ts)、[environment-router.ts](../../apps/server/src/services/execution-environment/environment-router.ts)、[apps/server/src/routes/execution-environment.ts](../../apps/server/src/routes/execution-environment.ts) 与 [apps/worker/src/execution-environment.ts](../../apps/worker/src/execution-environment.ts) 实现个人模式 `GET/POST/PATCH/DELETE /api/execution-environments` 与 `POST /api/execution-environments/:id/test`，企业模式写接口一律返回 `403 enterprise_managed_read_only`；`controlToken` 仅存服务端且永不回传前端或审计日志；删除前检查绑定 Bot 返回 `409 computer_in_use` 并支持 `?reassignToDefault=true` 解绑回默认机，禁删默认机；个人模式绑定电脑离线返回 `assigned_computer_unavailable`（携带电脑名）不静默漂移。
  - 验证方式 & 实测证据：`bash scripts/test-db.sh apps/server/test/personal-multi-computer.integration.test.ts apps/server/test/multi-computer-routing.integration.test.ts apps/server/test/environment-drain-reclaim.integration.test.ts apps/worker/test/multi-computer-dispatch.test.ts` → **12/12 PASS（421 断言，0 失败）**，AC-1 与既有 017.5 零回归通过。
  - 对应需求：需求 1（[requirements.md#r1](requirements.md#r1)）
  - 对应设计：`design.md` §2（[design.md#s2](design.md#s2)）

<a id="t2"></a>
- [x] 1.2 实现客户端「云电脑管理」设置页与机器人分机绑定选择器
  - 状态：DONE
  - 依赖：1.1
  - 内容：在 [packages/client-core/src/execution-environment-client.ts](../../packages/client-core/src/execution-environment-client.ts) 与 `createOutcomeGoClient` 新增个人多云电脑 CRUD/探活方法；在 [apps/desktop/src/renderer/components/outcomego/settings/cloud-computers.tsx](../../apps/desktop/src/renderer/components/outcomego/settings/cloud-computers.tsx)、[bot-computer-select.tsx](../../apps/desktop/src/renderer/components/outcomego/settings/bot-computer-select.tsx)、[navigation.ts](../../apps/desktop/src/renderer/components/outcomego/settings/navigation.ts)、[panel.tsx](../../apps/desktop/src/renderer/components/outcomego/settings/panel.tsx) 与 [inspector.tsx](../../apps/desktop/src/renderer/components/outcomego/inspector.tsx) 落地个人空间「设置 → 云电脑管理」（同步兼容托管 Web）及机器人设置「运行云电脑」下拉绑定，并补齐 [i18n-catalog.ts](../../apps/desktop/src/renderer/lib/i18n-catalog.ts) 中英文词条。
  - 验证方式 & 实测证据：`bun run check:architecture` 通过（3423 词条一致、边界合规）；`bun test apps/desktop/test/cloud-computers.test.ts apps/desktop/test/settings-navigation.test.ts apps/desktop/test/enterprise-model-governance.test.ts` → **13/13 PASS（102 断言）**；AC-2 服务端与 Worker 路由隔离及离线阻断验证通过。
  - 对应需求：需求 2（[requirements.md#r2](requirements.md#r2)）
  - 对应设计：`design.md` §2、§3（[design.md#s2](design.md#s2)、[design.md#s3](design.md#s3)）

## 阶段 2：企业客户端云电脑镜像自主更新与衍生镜像工具

<a id="t3"></a>
- [x] 2.1 实现企业空间客户端云电脑镜像版本展示与员工自主更新交互
  - 状态：DONE
  - 依赖：无（契约对齐 `Hub 004.1`）
  - 内容：在 [packages/client-core/src/execution-environment-client.ts](../../packages/client-core/src/execution-environment-client.ts) 对接 `GET /api/v1/me/computers/image-updates`（含白名单字段清洗，剔除一切内网地址/密钥/宿主机路径）与 `POST /api/v1/me/computers/:bindingId/upgrade`；在 `cloud-computers.tsx` 与 `bot-computer-select.tsx` 按 `USER_OPT_IN` / `MANDATORY_MIN_VERSION` / `ADMIN_ONLY` 策略展示或隐藏「更新云电脑镜像」按钮，展示更新说明、保留工作区数据确认提示及排空/切换/回滚状态。
  - 验证方式 & 实测证据：`bun test apps/desktop/test/cloud-computers.test.ts` 覆盖 AC-3（`USER_OPT_IN` 展示自主更新、`ADMIN_ONLY` 隐藏自主更新按钮、敏感字段清洗、回滚态提示）全部通过。
  - 对应需求：需求 3（[requirements.md#r3](requirements.md#r3)）
  - 对应设计：`design.md` §4（[design.md#s4](design.md#s4)）

<a id="t4"></a>
- [x] 2.2 提供云电脑衍生镜像 Dockerfile 模板与全量/OCI 增量校验打包脚本
  - 状态：DONE
  - 依赖：无
  - 内容：新增 [docker/computer-custom.Dockerfile.example](../../docker/computer-custom.Dockerfile.example) 与可执行脚本 [scripts/release/package-custom-computer-image.sh](../../scripts/release/package-custom-computer-image.sh)，实现 5 项静态基线校验（`/app/apps/computer/dist/main.js`、`outcomego-computer-entrypoint`、`apt-baseline`、`build-id`、`/usr/local` 空目录与 `org.outcomego.computer.base-version` 标签）、临时容器 `/health` 200 冒烟，以及 `--push-registry` 直推、全量 OCI 导出和基于 `--base-layers <base-layers.json>` 的 **OCI 增量层包（`-delta.tar.gz`）** 导出。
  - 验证方式 & 实测证据：`bun test scripts/release/package-custom-computer-image.test.ts` → **1/1 PASS（16 断言，5.89s）**，本地真实 Docker 构建合法衍生镜像通过静态检查与 `/health` 冒烟，增量包体积显著小于全量包（< 1/5）且准确记录 `requiredParentLayerDigests` / `includedLayerDigests`；向 `/usr/local/bin` 写入文件的违规镜像被脚本以非零状态拦截（`FORBIDDEN_USR_LOCAL`）。
  - 对应需求：需求 4（[requirements.md#r4](requirements.md#r4)）
  - 对应设计：`design.md` §5（[design.md#s5](design.md#s5)）

## 阶段 3：跨仓联调与回归验收

<a id="t5"></a>
- [x] 3.1 执行个人多机与企业镜像更新回归验收
  - 状态：DONE
  - 依赖：1.2、2.1、2.2
  - 内容：完成 AC-1 至 AC-4 全部自动化集成与回归验证，覆盖个人多机、单机默认兼容、企业只读锁死、员工自主升级镜像 UI 与衍生镜像打包导出全流程。
  - 验证方式 & 实测证据：
    - `bun run check:architecture`：PASS（Workspace 边界、枚举一致、i18n 3423 词条无缺失/无重复）
    - `bun run typecheck`：PASS（15/15 workspace 包 0 错误）
    - `bun scripts/release/version.ts check`：PASS（全仓 `0.2.0` 一致）
    - `bash scripts/test-db.sh apps/server/test/personal-multi-computer.integration.test.ts apps/server/test/multi-computer-routing.integration.test.ts apps/server/test/environment-drain-reclaim.integration.test.ts apps/worker/test/multi-computer-dispatch.test.ts`：12/12 PASS（421 断言）
    - `bun test apps/desktop/test/cloud-computers.test.ts apps/desktop/test/settings-navigation.test.ts apps/desktop/test/enterprise-model-governance.test.ts`：13/13 PASS（102 断言）
    - `bun test scripts/release/package-custom-computer-image.test.ts`：1/1 PASS（16 断言）
  - 对应需求：需求 1–4（[requirements.md](requirements.md)）
  - 对应设计：`design.md` §1–§5（[design.md](design.md)）
