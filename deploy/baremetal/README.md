# OutcomeGo 裸机安装（Debian 13 VM，无 Docker）

把官方 Docker Compose 部署拆成 VM 内的原生 systemd 服务。VM 提供隔离，
里面不装 Docker。适用于 PVE 里一台 Debian 13 VM（建议 4 vCPU / 12 GB / 40 GB）。

## 安装

```sh
# 在 VM 里以 root 执行（把本目录拷进去）
./install.sh                 # 自动探测 VM 的 LAN IP
./install.sh --host=192.168.1.50   # 或指定 App 连接用的地址
./install.sh --with-office   # 可选：officekit + Python 办公库（deck 技能用）
```

脚本幂等：重跑即升级，密钥、数据库、bot 数据都保留。首次运行会在最后
交互创建 owner 账号（用户名 + 密码），之后 App 连 `http://<VM IP>:8787` 登录。

升级到新版：`OUTCOMEGO_VERSION=<新版本> ./install.sh`（须是上游存在的
release tag；构建失败时旧版服务不受影响，`current` 软链只在构建成功后切换）。

改账号：`./install.sh --reset-account`。

## 形态

| 组件 | 进程 | 端口 |
|---|---|---|
| server | `bun /opt/outcomego/current/server/main.js`（用户 box） | 8787（0.0.0.0） |
| worker | `node /opt/outcomego/current/worker/main.js`（用户 box） | 无监听 |
| computer | `bun .../apps/computer/dist/main.js`（root 监督，bot 进程降到 uid 1000） | 8790（内部）、6200–6299 noVNC、5900+ VNC（仅 localhost）、9300+ CDP（仅 localhost） |
| PostgreSQL | Debian 自带 17，库/角色 `outcomego` | 127.0.0.1:5432 |

目录布局复刻上游硬编码路径：`/home/box`（含 `sand-data`、`agent-data` 软链、
`.pi/agent`）、`/workspace`、`/box-store`、`/asset-store`、
`/usr/lib/outcomego/bin`（bun/node/google-chrome 等）、
`/usr/share/outcomego-desktop`。配置与密钥在 `/etc/outcomego/outcomego.env`
（0600，安装时随机生成，不入仓）。

常用命令：

```sh
systemctl status outcomego-computer outcomego-server outcomego-worker
journalctl -u outcomego-server -f
curl http://127.0.0.1:8787/api/v0/health
curl http://127.0.0.1:8790/health
```

## 与官方 Docker 版的差异

- **无容器隔离**：bot 有免密 sudo（与上游一致），VM 内没有安全边界，
  边界就是 VM 本身。不要把这台 VM 和其他重要服务混部。
- **每桌面内存限额关**：上游靠容器内 memory-init 辅助进程建 cgroup 子树，
  裸机未复刻；改用 systemd `MemoryMax=10G` 限整个 computer 服务
  （`systemd/outcomego-computer.service`，按 VM 内存调）。
- **浏览器网络隔离未启用**：上游 `OUTCOMEGO_COMPUTER_NETWORK=1` + tun2socks/
  nftables 那套没搬，bot 浏览器直连 VM 网络。
- **/usr/bin/chromium 是真浏览器**，不是上游的 screen-launch 包装；
  桌面图标和 computer 工具走 `google-chrome` + 独立 profile 不受影响，
  但 bot 在 shell 里直接敲 `chromium` 不会进分配给它的屏幕 profile。
- **apt 包回放**：bot 用 sudo apt 装的包直接进 VM 系统，升级/重装脚本
  不会清掉（上游靠 /usr/local 卷 + installs-cli replay，裸机天然持久）。
- **无 Caddy/自动 HTTPS**：8787 与 6200–6299 只放 LAN/Tailscale，
  不要公网端口转发；要公网访问自己在前面加反代 + HTTPS，
  并把 env 里 `OUTCOMEGO_PUBLIC_URL`/`OUTCOMEGO_AUTH_URL` 改成 https 地址。
- **office 工具链可选**：默认不装 officekit/Python 办公库/uv，
  deck 相关技能会缺件；`--with-office` 装一部分（uv 仍未装）。
- 官方 CLI（`outcomego setup/update/doctor`）不适用，运维走 systemd + 本脚本。

## 已知缺口

- 未在真实 Debian 13 VM 上全链路验证（见 LEDGER.md 验证记录）。
- 上游升级若改 env 名、硬编码路径或构建方式，本脚本需跟着改。
