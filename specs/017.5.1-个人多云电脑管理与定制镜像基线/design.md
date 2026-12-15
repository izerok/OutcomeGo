# 设计文档 - 个人多云电脑管理与定制镜像基线

状态：Draft · 关联：[总览](README.md) · [需求](requirements.md) · [任务](tasks.md) · [验收场景](docs/README.md)

<a id="s1"></a>
## 1. 概述与复用策略

本设计完全复用 `017.5` 已在主仓落地的 `Computer` 数据表、`ComputerRegistry`、`EnvironmentRouter`、`ComputerClientPool`、`ScreenService` 与 `Worker` 多机派发链路，避免重复建设任何路由或存储抽象：

- **个人模式**：在 `apps/server` 开放受个人空间守卫保护的 CRUD 与探活接口，由用户自主管理多台云电脑并通过 `PATCH /api/bots/:id` 绑定到不同机器人；
- **企业模式**：继续严格锁定只读，仅在客户端增量支持“云电脑镜像版本只读展示与授权自主更新”（对接 `Hub 004.1`）；
- **镜像打包**：在 `docker/` 与 `scripts/release/` 补充衍生镜像模板与离线打包校验脚本，不触碰原有 `docker/computer.Dockerfile` 主构建流程。

<a id="s2"></a>
## 2. 个人模式多云电脑服务端接口设计

在 [apps/server/src/routes/execution-environment.ts](../../apps/server/src/routes/execution-environment.ts) 中扩展个人模式路由（严格校验 `getServerSpaceConfig().spaceKind === "personal"`，企业模式直接返回 `403 enterprise_managed_read_only`）：

| 路由 | 方法 | 功能与关键约束 |
| --- | --- | --- |
| `/api/execution-environments` | `GET` | 个人模式也返回完整列表（脱敏：不返回明文 `controlToken`，返回 `hasControlToken: boolean`、`boundBotCount`、`isDefault`、`healthStatus`、`browserProfileMode`）；个人模式可展示 `endpointUrl` 方便用户管理 |
| `/api/execution-environments` | `POST` | 新增云电脑：`{ displayName, endpointUrl, controlToken?, browserProfileMode?, isDefault?, notes? }`；校验 URL 格式与唯一性，默认 `role = "dedicated"`（或设为默认时切 `role = "default"`） |
| `/api/execution-environments/:id` | `PATCH` | 更新名称、`endpointUrl`、`controlToken`（留空则保持原令牌）、`browserProfileMode`、是否设为默认机 |
| `/api/execution-environments/:id/test` | `POST` | 主动探测目标云电脑 `/health` 并校验控制令牌，返回延迟、版本与健康结论 |
| `/api/execution-environments/:id` | `DELETE` | 禁止删除最后一台/当前默认云电脑；若存在已绑定 Bot，默认返回 `409 computer_in_use` 及受影响 `boundBots`，携带 `?reassignToDefault=true` 时先原子解绑（`assignedComputerId = null`）再删除 |

### 路由与离线行为一致性
- `EnvironmentRouter` 在个人模式下，当 `bot.assignedComputerId` 非空时直接解析该目标云电脑；若该云电脑不可达，返回明确错误 `assigned_computer_unavailable`（携带电脑名称），不静默漂移到其他电脑；
- 当 `bot.assignedComputerId === null` 时自动走当前 `isDefault` 云电脑（无额外记录时保持兼容 `OUTCOMEGO_COMPUTER_URL`）。

<a id="s3"></a>
## 3. 客户端（Desktop / Web）个人多云电脑 UI 设计

1. **设置 → 云电脑管理（个人空间可见，企业空间只读展示）**：
   - 展示云电脑卡片列表：名称、地址（仅个人空间可见）、默认标识、在线状态点、已绑定机器人数、浏览器隔离模式；
   - 操作按钮：「添加云电脑」「测试连接」「设为默认」「编辑」「删除」（删除前若存在绑定 Bot 则弹窗列出受影响机器人并确认切回默认云电脑）。
2. **机器人设置 → 云电脑（执行环境）**：
   - 在个人空间的机器人详情/设置面板中增加「运行云电脑」下拉选择项：
     - `跟随默认云电脑（当前：<默认机名>）`
     - 各台已添加的云电脑（附在线状态徽章）
   - 保存即调用已有 `PATCH /api/bots/:id` 更新 `assignedComputerId`；保存后桌面预览与下次对话立即生效。

<a id="s4"></a>
## 4. 企业空间客户端云电脑镜像自主更新联动

对接 `Hub 004.1` 公开接口（所有敏感信息与调度均在 Hub 完成，主仓客户端仅做展示与触发）：
1. 企业空间机器人执行环境面板新增「云电脑镜像版本」只读栏，展示 `imageProfileName` 与 `currentImageVersion`（例如 `研发专用云电脑 · v1.0.0`）；
2. 当 Hub `GET /api/v1/me/computers/image-updates` 返回存在可用升级且策略允许（`USER_OPT_IN` 或 `MANDATORY_MIN_VERSION`）时，展示温和升级提示条（目标版本号 + 更新摘要 + 「更新云电脑镜像」按钮）；
3. 点击后弹出确认说明（“升级期间将暂停该云电脑上的新任务，工作区文件与浏览器登录态自动保留”），确认后调用 `POST /api/v1/me/computers/:bindingId/upgrade`，并轮询状态直至就绪或失败回滚提示。

<a id="s5"></a>
## 5. 云电脑衍生定制镜像打包与校验基线

### 5.1 衍生镜像分层模板（`docker/computer-custom.Dockerfile.example`）

```dockerfile
ARG BASE_COMPUTER_IMAGE=ghcr.io/outcomego/outcomego-computer:0.2.0
FROM ${BASE_COMPUTER_IMAGE}

# 1. 在系统目录或 /opt 安装岗位工具（严禁写入 /usr/local）
USER root
RUN apt-get update \
  && apt-get install -y --no-install-recommends <custom-packages> \
  && rm -rf /var/lib/apt/lists/*

# 2. 强制刷新 apt-baseline、build-id，并声明自定义衍生元数据标签
ARG CUSTOM_PROFILE_SLUG=custom-computer
ARG CUSTOM_IMAGE_VERSION=1.0.0
ARG BASE_COMPUTER_VERSION=0.2.0
LABEL org.outcomego.computer.base-version="${BASE_COMPUTER_VERSION}" \
      org.outcomego.computer.profile="${CUSTOM_PROFILE_SLUG}" \
      org.outcomego.computer.custom-version="${CUSTOM_IMAGE_VERSION}"

RUN dpkg-query -W -f='${Package}\n' | sort > /usr/share/outcomego/apt-baseline \
  && if find /usr/local -mindepth 1 ! -type d ! -path /usr/local/man | grep .; then \
       echo "custom image must not ship files in /usr/local" >&2; exit 1; \
     fi \
  && cat /proc/sys/kernel/random/uuid > /usr/lib/outcomego/build-id
```

### 5.2 离线校验与全量/增量导出脚本（`scripts/release/package-custom-computer-image.sh`）

输入：`--image <local-tag> --profile <slug> --version <semver> --out <dir> [--base-layers <base-layers.json>] [--push-registry <hub-registry-host>]`
执行步骤：
1. 静态检查镜像层：验证 `/app/apps/computer/dist/main.js`、`/usr/lib/outcomego/bin/outcomego-computer-entrypoint`、`/usr/share/outcomego/apt-baseline`、`/usr/lib/outcomego/build-id` 存在，且 `/usr/local` 为空，且 `org.outcomego.computer.base-version` 标签有效；
2. 临时启动容器执行冒烟检查，确认 `GET /health` 返回 200 后销毁临时容器；
3. 按模式输出：
   - **私有 Registry 直推模式（`--push-registry`）**：推送到 Hub 伴生 Registry，自动复用已存在重底座层并输出最终不可变 `@sha256:` 摘要；
   - **OCI 增量层包模式（`--base-layers <base-layers.json>`）**：以标准 OCI Image Layout 导出镜像，自动剔除 `base-layers.json` 中已存在的 `blobs/sha256/*`，仅打包新增层与新 Manifest 为 `<out>/<profile>-<version>-delta.tar.gz`（并在 `.manifest.json` 显式列出 `requiredParentLayerDigests` 与 `includedLayerDigests`）；
   - **首次基线全量包模式（默认）**：导出 `<out>/<profile>-<version>.tar.gz`、`.sha256` 与 `.manifest.json`（含 `profile`、`version`、`baseVersion`、`buildId`、`imageDigest`、`layerDigests`、`archiveSha256`），可直接交付管理员导入 `Hub 004.1` 伴生 Registry。
