# OutcomeGo 单一 Docker 容器（all-in-one）

> **先读风险**：bot 桌面主管进程需要与上游 computer 服务相同的特权等级
> （`cap_add: ALL`、seccomp/apparmor unconfined、`/dev/net/tun`），这是
> 桌面 cgroup 限额、网络隔离和 bot sudo 的前提，去掉就起不来。单容器形态下
> 数据库和 server 密钥与 bot 桌面同处一个容器，bot 在桌面里 sudo 后可读到
> 全部数据；能访问 8787 端口并登录的人即拥有完整 owner 权限。
> **只适合单用户自托管**；需要多租户隔离请用
> `deploy/compose.yaml` 的四容器形态。公网暴露请走反向代理加 HTTPS，
> 不要裸奔。

server、worker、computer（bot 虚拟桌面）和 PostgreSQL 全部装进一个镜像、
跑在一个容器里：**1 个镜像 + 1 个容器 + 1 个数据卷 `/data` + 1 个发布端口
8787**。宿主机上不装 CLI、不留常驻服务、不建托管虚拟机，删掉容器、卷和镜像
即卸载干净。

本镜像基于 **fork 同步基线**构建：上游头 `d1068ae`（v0.2.2 正式版）（v0.2.1 之上含
#66/#67 Safari 修复、#64 Bark、#69 移动 Web 布局、#70 workspace
符号链接校验）+ fork 独有功能（多服务器切换、首启 setup 码建 owner、
通知渠道）。旧数据卷原地升级：首启自动备份并跑 schema 迁移。
镜像：`ghcr.io/izerok/outcomego-all-in-one:v0.2.2-fork-d1068ae`
（旧 tag `upstream-v0.2.1` 含 workspace 符号链接缺陷不要再用；
`upstream-v0.2.1-safari`/`-safari-mobile` 为纯上游基线、无 fork 功能）。
五路径 bind mount 保留：上游 #70 已修符号链接校验（冒烟含 canonical
路径探针），但 bind mount 同时保证 /home/box、/usr/local 等硬编码路径
为真实目录且旧卷零迁移，退役收益小于风险。

## 快速开始

```bash
docker compose -f deploy/all-in-one/compose.yaml up -d
docker logs outcomego
```

首启自动完成：生成全部密钥（存 `/data/etc/outcomego.env`，0600，不烤进
镜像）、初始化 PostgreSQL、建库、跑 schema 迁移、拉起四个进程
（supervisord 守护，日志全在 `docker logs`）。

创建 owner 账号（二选一）：

```bash
# 方式一：交互建号
docker exec -it outcomego outcomego-create-account

# 方式二：首启前在 compose 环境变量里设 OUTCOMEGO_OWNER_USERNAME /
# OUTCOMEGO_OWNER_PASSWORD 自动建号；建完后删掉这两个变量并重建容器
# （密码在变量存在期间可从 docker inspect 看到）。
```

首启日志还会打印一次性 setup 码（`OUTCOMEGO_SETUP_TOKEN`），fork
server 识别该码，可在浏览器用 setup 码建 owner；也可使用上面的命令。

然后把 App 连到 `http://<宿主地址>:8787`。compose 示例默认只绑
`127.0.0.1`；局域网访问把 `OUTCOMEGO_BIND_HOST` 设为 `0.0.0.0`，并建议
同时设 `OUTCOMEGO_PUBLIC_URL` / `OUTCOMEGO_AUTH_URL` 为实际访问地址。

## 屏幕查看（noVNC）

bot 桌面屏幕是 6200 起的独立端口（每桌面一个），默认**不发布**，此时看屏
仅限同机或隧道。局域网看屏：取消 compose 里 `6200-6299` 端口注释，并把
`OUTCOMEGO_SCREEN_VIEWER_HOST` 设为宿主局域网 IP。

## 数据布局（单卷 /data）

| 路径 | 内容 |
|---|---|
| `/data/postgres` | PostgreSQL 数据目录 |
| `/data/etc/outcomego.env` | 全部密钥（0600，首启生成） |
| `/data/home` | bot 主目录（映射到 `/home/box`，含 agent-data） |
| `/data/workspace` | 工作区（映射到 `/workspace`） |
| `/data/asset-store`、`/data/box-store` | 资产与 box 存储 |
| `/data/local` | bot 自装软件（映射到 `/usr/local`） |
| `/data/backups` | pg_dump 备份 |

映射方式是入口脚本在容器启动时做的 **bind mount**（不是符号链接）：
应用的路径越界校验是纯词法的，建 bot 工作区时先词法校验
`/workspace/bots/<id>`、再拿 `realpath` 复检；若 `/workspace` 是指向
`/data/workspace` 的符号链接，realpath 落在 `/data/...`，会被误判
「Path escapes the shared workspace root」而建不了工作区。bind mount 让
词法路径与 realpath 一致，与上游四容器形态把真实卷挂在规范路径上等价。
数据布局不变，旧 `/data` 卷直接升级、不用迁移。bind mount 需要
`CAP_SYS_ADMIN`（compose 的 `cap_add: ALL` 已含，AppArmor 宿主还要
compose 里整套 `security_opt` unconfined，缺一可能仍被拒）；拿不到时
入口脚本会大声警告并退回符号链接，此时容器能起、但建 bot 工作区可能
报上面的错，容器健康状态也会如实显示 unhealthy（健康检查含规范路径
非符号链接断言）。rootless/Podman 未验证。

## 备份、升级、回滚

```bash
docker exec outcomego outcomego-backup   # pg_dump 到 /data/backups/<时间戳>/
```

整卷备份：停容器后打包 `/data` 卷。升级：拉新镜像 tag 重建容器，`/data`
不动；同一 tag 原地更新时要显式 `docker compose pull`（或
`docker pull ghcr.io/izerok/outcomego-all-in-one:v0.2.2-fork-d1068ae`），
直接 `up -d` 不会拿到新镜像。启动时若镜像版本变化会先自动 pg_dump 一份
`pre-upgrade-<旧>-to-<新>-<时间戳>.dump`，再跑 schema 迁移。回滚：换回旧
tag 重建；若新版迁移已改 schema 且旧版不兼容，用 pre-upgrade dump 恢复：

```bash
docker exec -it outcomego sh -c 'set -a; . /data/etc/outcomego.env; \
  PGPASSWORD="$OUTCOMEGO_POSTGRES_PASSWORD" pg_restore -h 127.0.0.1 \
  -U outcomego -d outcomego --clean /data/backups/<文件>.dump'
```

PostgreSQL 大版本升级（17→18）不自动做，走 dump/restore 手工路径。

## 与其他形态互迁

env 变量名与上游 compose 形态一致。迁移 = pg_dump/pg_restore + 目录映射 +
抄密钥：compose 的卷分别对应 `/data/postgres`（走 dump，不要直接拷数据
文件）、`/data/home`、`/data/local`、`/data/home/sand-data`（agent_data）、
`/data/asset-store`、`/data/workspace`、`/data/box-store`；密钥抄同名字段
进 `/data/etc/outcomego.env`，不抄则客户端需重连、provider 凭据需重录。

## 自行构建

```bash
OUTCOMEGO_VERSION=0.2.1 docker buildx bake -f deploy/all-in-one/docker-bake.hcl
```

bake 会先用未修改的上游 `docker/computer.Dockerfile` 与
`docker/app.Dockerfile` 构建 computer/server/worker/migrate 四个 target，
再把它们作为命名 context 喂给本目录的 Dockerfile。直接 `docker build`
本目录的 Dockerfile 不行（context 只存在于 bake）。

## 已知限制

- 特权等效运行，隔离弱于四容器形态（见顶部风险）。
- 每桌面 cgroup 内存限额关闭，容器 `mem_limit` 是总上限。
- 镜像只发 linux/amd64；arm64 待 CI 矩阵验证。
- 单点：四进程同容器，容器级故障全停；单进程崩溃由 supervisord 拉起。
- 不给 `CAP_SYS_ADMIN` 时规范路径退回符号链接，建 bot 工作区可能被
  应用的词法路径校验误拒（见数据布局一节）；按 compose 示例给
  `cap_add: ALL` 即无此问题。
