# Spec 016：服务端托管 Web 端与免地址登录

状态：Implemented

## 概述

本 Spec 定义了在 OutcomeGo Server 默认 `8787` 端口进程中托管 Desktop Renderer 静态构建产物、实现浏览器直接访问（Web 端）并免输入服务器地址登录的完整方案。

核心解决四个问题：

1. **服务端同源静态托管**：通过 `OUTCOMEGO_WEB_ROOT` 可选启用静态托管，在 Docker `server` 镜像中一并构建并打包前端静态产物，做到客户端与服务端版本天然一致。
2. **反代与浏览器 Origin 校验兼容**：在直连（`localhost` / 局域网 IP）与可信反代（Caddy / Tailscale HTTPS）场景下，同时打通服务端 `loginOriginAllowed` 与 `better-auth` 的 `trustedOrigins` 校验，既允许同源 Web 登录/登出，又不削弱跨站 CSRF 防护。
3. **Web 模式免地址登录与会话持久化**：在浏览器模式下锁定同源 `API_BASE`，登录页直接进入用户名/密码步骤，隐藏切换服务器与本地部署入口，并将 Bearer token 持久化到 `localStorage` 以支持刷新保持登录态。
4. **浏览器运行环境保护与 Electron 能力降级**：提供非安全上下文下的 `crypto.randomUUID` 兜底，消除 `"0.0.0"` 版本误报，并收敛设置页中仅 Electron 可用的入口。

## 文档导航

- [requirements.md](./requirements.md)：需求规格、范围边界、验收标准与非功能要求
- [design.md](./design.md)：系统架构、路由顺序、Origin 信任模型、Web 认证状态流转、降级矩阵与测试策略
- [tasks.md](./tasks.md)：分阶段可独立执行的任务清单、改动文件清单与验证方式
- [docs/README.md](./docs/README.md)：补充文档目录说明
