# Spec 017.5.1 · 个人多云电脑管理与定制镜像基线

状态：Draft（子规格规划，待排期实现） · 2026-12-15

> 上级规格：[Spec 017.5 多云电脑管理与机器人执行环境分配](../017.5-多云电脑管理与机器人执行环境分配/README.md)  
> 协作基线：[OutcomeGo 与 Hub 双仓协作规范](../../docs/development/20261215-OutcomeGo与Hub双仓协作规范.md)  
> 对应 Hub：`Hub 004.1`（基础设施编排、定制云电脑镜像导入与管理员/员工双通道镜像版本更新；跨仓仅用编号与公开协议对齐，不依赖私有路径）

## 1. 定位与目标

本子规格在主仓已落地的 `017.5` 多云电脑数据模型与路由引擎基础上，补齐三项直接面向个人用户与企业定制交付的能力：

1. **个人模式多云电脑管理与机器人分机绑定**：复用 `outcomego_computer` 表、`EnvironmentRouter`、`ScreenService` 与 `Worker` 多机分发能力，在个人空间开放云电脑增删改查、连通探活、默认机切换，以及在机器人设置中为不同机器人绑定不同云电脑（企业空间继续保持只读锁死，由 Hub 统一分配）。
2. **企业空间员工端云电脑镜像自主更新入口**：在企业空间策略允许（`USER_OPT_IN` 或 `MANDATORY_MIN_VERSION`）时，在客户端机器人执行环境卡片展示云电脑镜像更新提示、当前/目标版本与更新说明，支持员工一键触发安全原地升级（不暴露镜像仓库密钥或内网地址）。
3. **云电脑衍生定制镜像构建规范与打包校验工具**：基于主仓 [docker/computer.Dockerfile](../../docker/computer.Dockerfile) 发布的标准 `outcomego-computer:<version>` 镜像，提供标准衍生 Dockerfile 模板与离线打包校验脚本（`tar.gz` + `sha256`），确保企业按岗位定制的云电脑镜像可无损继承主仓运行时与协议能力并安全导入 Hub。

## 2. 产品红线

- **个人模式零 Hub 依赖**：个人模式添加/管理多台云电脑与绑定机器人完全在独立 OutcomeGo Server 本地完成，无需连接 Hub；未添加额外电脑时默认行为与原单主 `OUTCOMEGO_COMPUTER_URL` 100% 兼容。
- **企业模式防越权**：企业空间下严禁通过个人 CRUD 接口新增、修改或删除云电脑，所有云电脑仍仅由 Hub 同步下发；员工自主升级镜像必须经 Hub 授权与归属核验。
- **衍生镜像不破坏运行时基线**：定制衍生镜像禁止覆盖 `/app/apps/computer` 与入口脚本、禁止向 `/usr/local` 写入文件、安装 apt 包后必须刷新 `/usr/share/outcomego/apt-baseline` 与 `/usr/lib/outcomego/build-id`。

## 3. 文档导航

- [requirements.md](requirements.md)：4 组可验证需求（个人多云电脑 CRUD、个人机器人分机绑定、企业客户端镜像自主更新、衍生镜像打包与校验基线）
- [design.md](design.md)：API 契约、客户端 UI 设计、企业镜像更新联动与衍生镜像规范
- [tasks.md](tasks.md)：5 项分阶段实现与验收任务（全部 `TODO`）
- [docs/README.md](docs/README.md)：4 组端到端验收场景（`AC-1`–`AC-4`）
