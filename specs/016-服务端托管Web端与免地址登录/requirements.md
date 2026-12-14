# 需求文档 - 服务端托管 Web 端与免地址登录

状态：Draft

## 简介

目前 OutcomeGo 的桌面端前端（`apps/desktop` renderer）虽然基于标准 Web 技术栈（React + Vite），且在本地开发时可通过浏览器访问，但生产部署中服务端（`apps/server`，默认监听 `8787` 端口）仅提供 API 服务，不托管静态页面。用户必须安装 Electron 桌面客户端或移动端 App，并在首次使用时手动输入服务器地址才能登录。

本功能旨在让用户直接通过浏览器打开 OutcomeGo 服务器地址（例如 `http://localhost:8787`、Tailscale HTTPS 地址或 Caddy 反代域名）即可使用核心对话、机器人、任务与设置能力，且无需填写服务器地址，只需输入用户名和密码即可完成登录。

核心收益：

- **零安装开箱即用**：在任何带有现代浏览器的电脑（含临时设备、Linux 桌面、受限办公机）上可直接访问自托管实例。
- **版本天然一致**：前端静态文件随 `server` 镜像同批次构建和发布，Web 端不会出现客户端与服务端协议版本不匹配的问题。
- **简化登录体验**：页面与 API 同源，自动绑定当前服务器，省去输入服务器地址与连通性测试步骤。

## 术语表

- **System**：OutcomeGo 系统（包含 `apps/server` 服务端、`apps/desktop` 前端渲染层及 Docker 构建部署链路）。
- **Web 托管模式**：服务端配置了 `OUTCOMEGO_WEB_ROOT` 且该目录存在有效前端构建产物时，在默认端口（`8787`）同时提供静态页面与 API 服务的运行模式。
- **Web 模式（前端）**：`apps/desktop` 的 renderer 在普通浏览器中运行的状态，判定条件为不存在 Electron preload bridge（`window.outcomego` 为 `undefined`）且页面协议为 `http:` 或 `https:`。
- **Electron 模式**：`apps/desktop` 在 Electron 容器中运行的状态（存在 `window.outcomego` bridge），包括打包后的 `file://` 模式与本地 Electron 开发模式。
- **有效源（Effective Origin）**：服务端结合请求本身与可信反向代理转发头计算出的浏览器实际访问源（`<scheme>://<host>[:<port>]`）。
- **安全上下文（Secure Context）**：浏览器定义的 `https://` 或 `http://localhost` / `http://127.0.0.1` 环境，决定了 `getUserMedia`、剪贴板等浏览器 API 是否可用。

## 范围说明

### In Scope

- 在 `apps/server` 的默认 HTTP 服务（`8787` 端口）中增加基于 `OUTCOMEGO_WEB_ROOT` 的静态资源托管能力、路径穿越防护与缓存头策略。
- 在 `docker/app.Dockerfile` 中增加独立的前端静态构建阶段，将 Vite 产物打包入 `server` 镜像并默认启用 Web 托管。
- 修复 `apps/server` 在直连（`localhost` / 局域网 IP）及可信反代（Caddy / Tailscale / `OUTCOMEGO_ACCESS_MODE=proxy|tailscale`）下的 Origin 解析与 `better-auth` `trustedOrigins` 校验，确保浏览器同源登录与登出成功，跨站请求仍被拦截。
- 在 `apps/desktop` renderer 中增加 Web 模式判定：锁定 `API_BASE` 为 `window.location.origin`，登录流直达用户名/密码界面，隐藏切换服务器和本地部署入口。
- 为 Web 模式实现 Bearer token 的 `localStorage` 持久化、刷新恢复、过期清理与登出清除。
- 为非安全 HTTP 上下文补齐 `crypto.randomUUID` polyfill，避免登录后崩溃；屏蔽 Web 模式下的桌面客户端版本误报并收敛纯 Electron 专属设置入口。

### Out of Scope

- 将认证机制从 Bearer Token 整体重构为 `httpOnly` Cookie 会话体系。
- 在浏览器端复刻 Electron 原生能力：本机一键部署/Docker 引擎管理、系统托盘、Bot Dock、ScreenBot 全局悬浮窗、桌面端自动更新、本地 Tailscale CLI 管理、本机文件原生打开与持久化本地发送队列。
- 为浏览器端新增独立 Web Notification 推送、PWA 离线安装或移动端 H5 专用重构布局。
- 修改 `docker-compose.yml` 默认仅绑定 `127.0.0.1:8787` 的端口暴露安全策略。

## 需求

### 需求 1：服务端默认端口托管前端静态文件

**用户故事：** 作为自托管用户，我希望直接用浏览器打开 OutcomeGo 服务端地址就能加载前端界面，而无需额外搭建静态文件服务器或安装桌面端。

#### 验收标准

1. WHEN 服务端配置了环境变量 `OUTCOMEGO_WEB_ROOT` 且指向包含 `index.html` 的目录，未登录浏览器请求 `GET /` 或 `GET /assets/*` THEN System SHALL 在不触发 API 401 鉴权拦截的前提下返回对应静态文件与正确的 `Content-Type`。
2. WHEN 浏览器请求 `HEAD /` 或 `HEAD /assets/*` THEN System SHALL 返回与 `GET` 一致的状态码和响应头，且响应体为空。
3. WHEN 浏览器请求 `/assets/*` 下的构建哈希资源 THEN System SHALL 返回长缓存头（`Cache-Control: public, max-age=31536000, immutable`）；WHEN 浏览器请求 `/` 或 `index.html` THEN System SHALL 返回协商缓存头（`Cache-Control: no-cache`）；且静态响应不得继承 API 的 `no-store` 策略。
4. WHEN 请求路径以 `/api`、`/api/`、`/health`、`/caldav`、`/calendar/feed/` 或 `/.well-known/` 开头 THEN System SHALL 保持既有服务端路由与鉴权逻辑完全不变，不落入静态文件托管。
5. WHEN 请求包含路径穿越（如 `../`、`%2e%2e`、空字节或指向根目录外的符号链接）、或请求非对外构建清单（如 `/manifest.json`）或不存在的静态路径 THEN System SHALL 拒绝访问并返回 `404`（不返回敏感文件内容，也不触发 401 鉴权）。
6. WHEN 未设置 `OUTCOMEGO_WEB_ROOT`（或值为空字符串）THEN System SHALL 不启用静态文件托管，保持现有纯 API 服务端行为不变。
7. WHEN 使用 `docker/app.Dockerfile` 构建 `server` 镜像 THEN System SHALL 在独立构建阶段通过 `ELECTRON_SKIP_BINARY_DOWNLOAD=1` 仅执行前端 Vite 构建并将产物打入 `/app/web` 且默认配置 `OUTCOMEGO_WEB_ROOT=/app/web`，构建过程不下载 Electron 二进制文件。

### 需求 2：同源直连与可信反代场景下的认证 Origin 校验

**用户故事：** 作为通过本机、局域网、Tailscale HTTPS 或 Caddy 域名反代访问 Web 端的用户，我希望登录和登出请求在所有合法部署方式下都能正常通过，同时系统仍能阻止第三方网站的跨站请求。

#### 验收标准

1. WHEN 浏览器通过 `http://localhost:8787`、`http://127.0.0.1:8787` 或 `http://<局域网IP>:8787` 同源发起 `POST /api/auth/login` 或 `POST /api/auth/sign-out` THEN System SHALL 识别该请求与服务端有效源同源并放行，即使 `OUTCOMEGO_AUTH_URL` 保持默认值 `http://127.0.0.1:8787`。
2. WHEN 请求经由携带合法 `X-outcomeGo-Proxy` 的反代（如内置 Caddy）或 `OUTCOMEGO_ACCESS_MODE` 为 `proxy`/`tailscale` 时的内网反代转发，并携带 `X-Forwarded-Proto: https` 与 `X-Forwarded-Host`（或 `Host`）THEN System SHALL 解析出 `https://<外部主机>` 作为有效源，并使同源 `POST /api/auth/login` 与 `POST /api/auth/sign-out` 正常成功。
3. WHEN 非可信直连客户端伪造 `X-Forwarded-Proto`、`X-Forwarded-Host` 或内部头 `X-OutcomeGo-Server-Origin` THEN System SHALL 忽略并剥离伪造头，仅基于真实请求 URL 计算有效源。
4. WHEN 浏览器携带与有效源不匹配的第三方 `Origin`（如 `https://evil.example`）发起 `POST /api/auth/login` 或带 Cookie 的 `POST /api/auth/sign-out` THEN System SHALL 拒绝请求并返回 `403`。
5. WHEN Electron 桌面端或移动端客户端以缺失 `Origin` 或 `Origin: null` 发起登录请求 THEN System SHALL 保持既有兼容行为不变。

### 需求 3：Web 模式免地址登录与登录态持久化

**用户故事：** 作为 Web 端用户，我希望打开网页后无需填写服务器地址即可直接输入用户名和密码登录，并且刷新浏览器页面后保持已登录状态。

#### 验收标准

1. WHEN 用户在普通浏览器中通过 `http://` 或 `https://` 打开页面（无 `window.outcomego`）THEN System SHALL 判定为 Web 模式，并将 `API_BASE` 固定解析为当前页面的 `window.location.origin`，不受 `localStorage` 中历史 `outcomego:server-url` 残留值影响。
2. WHEN Web 模式用户处于未登录状态且服务端 `OUTCOMEGO_AUTH_MODE=required` THEN System SHALL 直接展示用户名与密码登录表单，跳过欢迎页、服务器地址输入页和本地部署引导页，且不显示“返回修改服务器”按钮或键盘 `Esc` 返回地址页行为。
3. WHEN Web 模式用户在登录表单输入正确凭据并提交 THEN System SHALL 向同源 `/api/auth/login` 发起登录、将返回的 Bearer token 持久化到 `localStorage`，并进入主工作区。
4. WHEN Web 模式用户已登录后刷新页面或重新打开同源标签页 THEN System SHALL 自动从 `localStorage` 恢复 Bearer token 并向服务端校验会话，校验通过则直接进入工作区，无需重新输入密码。
5. WHEN Web 模式用户主动点击退出登录，或服务端返回 401（会话过期/被吊销）THEN System SHALL 立即清除内存与 `localStorage` 中的 token 及用户信息缓存，并回到用户名密码登录界面（被服务端吊销时显示已退出提示）。
6. WHEN 服务端配置为 `OUTCOMEGO_AUTH_MODE=disabled` THEN Web 模式用户打开页面 SHALL 在首屏会话探测后直接进入工作区，不展示登录表单。
7. WHEN Web 模式进入引导失联页或工作区连接失败页 THEN System SHALL 不展示“使用其他服务器（Use a different server）”按钮，仅保留重试或重新登录操作。
8. WHEN 用户在 Electron 模式下运行（存在 `window.outcomego`）THEN System SHALL 完全保留既有欢迎页、服务器地址输入、本地部署与系统安全存储 token 行为，无回归。

### 需求 4：浏览器兼容性保护与 Electron 专属能力优雅降级

**用户故事：** 作为 Web 端用户，我希望无论通过 HTTPS 还是局域网 HTTP 打开页面，核心对话与管理功能都能稳定运行，不会因缺少 Electron API 或浏览器安全上下文限制而崩溃或出现误导性提示。

#### 验收标准

1. WHEN 用户在非安全上下文（例如 `http://192.168.x.x:8787`）中打开页面并完成登录、发消息、操作界面 THEN System SHALL 通过基于 `crypto.getRandomValues` 的 `crypto.randomUUID` polyfill 正常工作，不抛出 `crypto.randomUUID is not a function` 异常。
2. WHEN 用户在 Web 模式下打开“设置 → 更新”页面或停留在主界面 THEN System SHALL 不因缺少 `window.outcomego.versions.app` 而将客户端版本误判为 `"0.0.0"`，不展示“桌面客户端版本不兼容”误报横幅，且隐藏桌面应用客户端更新检查项。
3. WHEN 用户在 Web 模式下打开“设置”弹窗 THEN System SHALL 隐藏仅依赖 Electron bridge 的侧边栏分区（`Keyboard` 快捷键设置、`Computer` 本机电脑绑定设置），并确保通过深链或默认视图打开设置时不会落入空页面或报错。
4. WHEN Web 模式用户在非安全上下文访问依赖浏览器安全上下文的硬件能力（如麦克风/语音录制）THEN System SHALL 优雅降级并展示清晰不可用提示，不引发页面白屏或未捕获异常。
5. WHEN Web 模式用户执行附件上传、附件下载或插件 OAuth 授权 THEN System SHALL 沿用现有无 Electron bridge 回退路径正常工作。

## 非功能需求

### 非功能需求 1：性能与构建体积

1. WHEN 浏览器首次加载静态资源与二次刷新 THEN 哈希静态资源（`/assets/*`）在浏览器端命中 `immutable` 缓存，`index.html` 通过 `no-cache` 确保服务端升级后立即加载最新前端版本。
2. WHEN `docker/app.Dockerfile` 构建 `server` 镜像 THEN 静态构建阶段不下载 Electron 发行包，增量镜像体积增加控制在静态产物本身范围内（约 20MB 左右）。

### 非功能需求 2：安全性与可靠性

1. WHEN 静态托管处理任意客户端路径 THEN System SHALL 严格校验解析后的真实路径必须位于 `OUTCOMEGO_WEB_ROOT` 目录边界之内，并对静态文件返回 `X-Content-Type-Options: nosniff`。
2. WHEN 浏览器端 `localStorage` 因隐私模式或配额限制不可读写 THEN System SHALL 捕获存储异常并优雅回退为内存态 token，保证当前会话内仍可正常登录与使用。
3. WHEN `OUTCOMEGO_WEB_ROOT` 配置的目录不存在或不可读 THEN System SHALL 在启动日志中打印清晰告警并回退为纯 API 模式，不影响 API 服务正常启动。

### 非功能需求 3：可维护性

1. WHEN 后续新增 Web 模式与 Electron 模式的差异处理 THEN System SHALL 通过统一的运行时判断函数（`isHostedWebMode()`）集中判定，避免在业务组件中散落不一致的 `typeof window.outcomego` 与 `location.protocol` 重复判断。
2. WHEN 排查反代登录 403 问题 THEN 服务端 Origin 解析与 `authRequestWithClientIp` 的信任逻辑集中在 `apps/server/src/auth-request.ts` 并具备完整单元测试覆盖。

## 成功定义

- 通过 `docker/app.Dockerfile` 构建出的 `server` 镜像在启动后，浏览器直接访问 `http://127.0.0.1:8787`（以及经由 Caddy/Tailscale 反代的 HTTPS 地址）可加载完整 OutcomeGo Web 界面。
- Web 端跳过服务器地址步骤，直接输入用户名密码即可登录成功；刷新页面保持登录态；退出登录后清除本地 token 并返回登录表单。
- 通过局域网 HTTP（非安全上下文）访问 Web 端完成登录与基础对话不发生 `crypto.randomUUID` 报错。
- Electron 桌面端现有认证、服务器切换、本地部署与设置功能全部保持兼容，相关单元测试全部通过。
