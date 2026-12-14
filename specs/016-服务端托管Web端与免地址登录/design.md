# 设计文档 - 服务端托管 Web 端与免地址登录

状态：Draft

## 1. 概述

### 1.1 目标

- 在 `apps/server` 现有 `Bun.serve`（默认 `8787` 端口）进程内，通过最小侵入方式增加可配置的静态文件托管能力。
- 打通浏览器同源直连与可信反向代理（Caddy / Tailscale / 外部反代）场景下的登录、登出 Origin 校验，兼顾可用性与 CSRF 防护。
- 在 `apps/desktop` renderer 中引入统一的 Web 模式判定，实现免输服务器地址登录、`localStorage` token 持久化、非安全上下文 UUID 兜底与 Electron 专属 UI 收敛。
- 在 `docker/app.Dockerfile` 中构建并打包前端静态产物，使生产与开发 `server` 镜像开箱即支持 Web 访问。

### 1.2 覆盖需求

- `requirements.md` 需求 1：服务端默认端口托管前端静态文件
- `requirements.md` 需求 2：同源直连与可信反代场景下的认证 Origin 校验
- `requirements.md` 需求 3：Web 模式免地址登录与登录态持久化
- `requirements.md` 需求 4：浏览器兼容性保护与 Electron 专属能力优雅降级

### 1.3 技术约束

- 后端：Bun (`Bun.serve`, `Bun.file`)、TypeScript、`better-auth@1.7.2`（`username` + `bearer` 插件）。
- 前端：React 19、Vite 8（`base: "./"`）、TypeScript、`@outcomego/client-core`。
- 认证授权：沿用现有 Bearer Token（`set-auth-token` 响应头 + `Authorization: Bearer <token>` 请求头），不改变数据库 schema 与移动端/桌面端鉴权协议。
- 路由特征：`apps/desktop` renderer 无 HTML5 History path 路由（仅使用 hash 如 `#outcomego-setup-frame`），因此服务端静态托管无需 SPA 通配回退到 `index.html`，仅需明确映射 `/` → `index.html` 与目录内存在的静态文件，减少误吞无效路径的风险。
- 容器构建：`docker/app.Dockerfile` 使用 `oven/bun:1.4.2`，构建前端时需设 `ELECTRON_SKIP_BINARY_DOWNLOAD=1` 跳过 Electron 预编译包下载。

## 2. 架构

### 2.1 系统结构

```mermaid
flowchart LR
  Browser["浏览器 Web 客户端"] -->|"HTTPS / HTTP"| Proxy["可选反代 (Caddy / Tailscale / 外部 Proxy)"]
  Proxy -->|"HTTP + X-Forwarded-* + 可选 X-outcomeGo-Proxy"| Server["apps/server (:8787)"]
  Browser -->|"直连 HTTP (localhost / LAN)"| Server
  Electron["Electron Desktop / Mobile"] -->|"API 请求 (Origin 缺失或 null)"| Server

  subgraph ServerProcess["apps/server (Bun.serve)"]
    Static["静态托管模块 web-static.ts\n(位于 API 鉴权之前)"]
    Origin["有效源解析 auth-request.ts\n+ better-auth trustedOrigins"]
    API["既有 /api/* 与 WebSocket 路由"]
  end

  Server --> Static
  Server --> Origin --> API
  Static -->|"OUTCOMEGO_WEB_ROOT=/app/web"| Dist["apps/desktop/dist 静态产物"]
```

核心设计原则：

1. **静态层前置且边界严格**：静态托管位于 `apps/server/src/main.ts` 的 API 鉴权检查（`authMode === "required"`）之前，且仅处理非保留前缀的 `GET`/`HEAD` 请求，保证未登录浏览器能正常获取页面和 JS/CSS，同时 API、健康检查、CalDAV 路由行为零变化。
2. **有效源单一真相**：`apps/server/src/auth-request.ts` 统一计算请求的有效源 `effectiveOrigin`，同时供给 `loginOriginAllowed` 与 `better-auth` 的 `trustedOrigins`，消除“外层通过、内层 403”的双重校验割裂。
3. **Web 模式单一入口判定**：前端通过 `isHostedWebMode()` 统一判定浏览器托管模式，避免散落多处条件判断。

### 2.2 模块职责

| 模块 | 职责 | 输入 | 输出 |
| --- | --- | --- | --- |
| `apps/server/src/web-static.ts`（新增） | 解析 `OUTCOMEGO_WEB_ROOT`，校验路径边界、过滤保留路径与屏蔽清单、读取静态文件并附加缓存/安全响应头 | `Request`、`URL`、已解析的 `webRoot` | 静态文件 `Response`、`404 Response` 或 `null`（交由后续路由） |
| `apps/server/src/main.ts` | 启动时初始化静态托管器；在鉴权拦截前挂载静态分支；在登录与 auth 路由接入 `effectiveOrigin` | HTTP 请求与环境变量 | HTTP 响应 |
| `apps/server/src/auth-request.ts` | 计算可信反代或直连下的 `effectiveOrigin`；剥离不可信代理头；注入内部可信头 `x-outcomego-server-origin` 与 `x-outcomego-client-ip` | `Request`、`RequestIpSource`、`proxySecret`、`trustPrivateForwarder` | `effectiveOrigin` 与清洗后的 `Request` |
| `apps/server/src/auth.ts` | 配置 `better-auth` 的动态 `trustedOrigins(request)`，信任 `baseURL`、`OUTCOMEGO_PUBLIC_URL` 与内部注入的 `x-outcomego-server-origin` | `Request` | 可信 Origin 列表 |
| `docker/app.Dockerfile` | 新增 `web-build` 阶段执行 `vite build`，并将精选产物拷入 `server` 阶段的 `/app/web` | 仓库源码 | 含 `/app/web` 的 `server` 镜像 |
| `apps/desktop/src/renderer/lib/uuid-polyfill.ts`（新增） | 在非安全上下文缺少 `crypto.randomUUID` 时基于 `crypto.getRandomValues` 补齐标准 v4 UUID | `globalThis.crypto` | 挂载 `crypto.randomUUID` |
| `apps/desktop/src/renderer/client/runtime-url.ts` | 提供 `isHostedWebMode()`；在 Web 模式下锁定 `resolveRendererApiBase()` 为 `window.location.origin` | `window.location`、`window.outcomego`、`localStorage` | 运行模式与 `API_BASE` |
| `apps/desktop/src/renderer/client/auth.ts` | 无 Electron bridge 时将 token 读写/清理持久化到 `localStorage` | 登录结果、退出/过期事件 | 内存与 `localStorage` 同步的 token |
| `apps/desktop/src/renderer/components/outcomego/sign-in-flow.tsx` 等 | Web 模式直达 `credentials` 登录页，隐藏返回与切换服务器入口；收敛纯 Electron 设置项与版本误报 | 运行模式、认证状态 | 适配浏览器的 UI |

### 2.3 关键流程

#### 2.3.1 服务端 HTTP 请求分发顺序

在 `apps/server/src/main.ts` 的 `fetch` 处理函数中，精确的分发顺序如下：

1. `/calendar/feed/*` 公开日历订阅。
2. `/.well-known/caldav`、`/caldav`、`/caldav/*` CalDAV 协议。
3. `OPTIONS` 预检请求（返回 `204` + `corsHeaders`）。
4. **静态 Web 托管分支（新增）**：若已启用 `webStatic` 且 `request.method` 为 `GET` 或 `HEAD`，且 `url.pathname` **不属于**保留前缀（`/api`、`/api/*`、`/health`、`/caldav`、`/caldav/*`、`/calendar/feed/*`、`/.well-known/*`），则交由 `webStatic.serve(request, url)` 处理并直接返回（命中返回 `200`，未命中或非法路径直接返回 `404`，不进入后续 API 鉴权）。
5. 既有公开/内部 API 路由（`/api/machines/...`、`/api/auth/*`、`/health`、`/api/health` 等）。
6. `authMode === "required"` 全局 API 会话校验（第 346 行）。
7. 既有需鉴权的业务 API 路由与最终 API 404。

> 说明：将静态分支放在第 4 步（紧随 `OPTIONS` 之后、远在 `boundedRequest` 与第 346 行鉴权拦截之前），有三个直接好处：
> - 未登录浏览器加载首页与前端 JS/CSS 不会被 401 拦截；
> - 浏览器自动探测 `/favicon.ico`、`/robots.txt` 或无效路径时直接返回 404，不触发 `auth.api.getSession` 数据库查询；
> - API 路由（`/api/*`、`/health` 等）完全不受影响。

#### 2.3.2 浏览器同源登录与登出流程（含反代场景）

1. 浏览器访问 `https://team.example.com/`（或 `http://localhost:8787/`），加载 `index.html` 与 `/assets/*`。
2. `index.tsx` 启动时执行 `installRandomUuidPolyfill()`，确保非安全上下文下 `crypto.randomUUID` 可用。
3. `AuthGate` 调用 `refreshAuthSession()`：
   - 请求 `GET /api/auth/config` 获取 `mode`（`required` 或 `disabled`）；
   - 若 `mode === "disabled"`，直接进入已认证状态；
   - 若 `mode === "required"`，从 `localStorage` 读取已保存的 Web token，若有则调用 `GET /api/auth/get-session` 校验；校验失败则清空本地 token 并标记 `signed-out`。
4. 未登录时渲染 `SignInFlow`，Web 模式直接停留在 `credentials` 阶段，展示当前域名/主机名与用户名、密码输入框。
5. 用户提交表单，前端发起同源 `POST /api/auth/login`（浏览器自动携带 `Origin` 与 `Sec-Fetch-Site: same-origin`）。
6. 服务端处理 `POST /api/auth/login`：
   - 调用 `resolveRequestOrigin` 得到 `effectiveOrigin`（反代可信时取 `X-Forwarded-Proto` + `X-Forwarded-Host`/`Host`，否则取 `url.origin`）；
   - 调用 `loginOriginAllowed(request, effectiveOrigin)`，校验通过；
   - 调用 `authRequestWithClientIp` 剥离不可信代理头与客户端伪造的 `x-outcomego-server-origin`，写入可信的 `x-outcomego-server-origin: <effectiveOrigin>` 与 `x-outcomego-client-ip`，并转发给 `auth.handler`（目标 `/api/auth/sign-in/username`）；
   - `better-auth` 的 `formCsrfMiddleware` 调用 `trustedOrigins(request)`，返回包含 `effectiveOrigin` 的列表，校验通过；
   - 服务端返回 `200` 及响应头 `set-auth-token`。
7. 前端 `client/auth.ts` 将 token 写入内存和 `localStorage`，调用 `refreshAuthSession()` 确认会话后进入工作区。
8. 退出登录时，前端立即清除内存与 `localStorage` 中的 token，同时携带 `Authorization: Bearer <token>` 发起 `POST /api/auth/sign-out`；服务端同样经 `authRequestWithClientIp` 注入 `x-outcomego-server-origin`，`better-auth` 通过 Origin 校验并撤销数据库会话。

## 3. 组件和接口

### 3.1 核心组件

覆盖需求：1、2、3、4

- `apps/server/src/web-static.ts`：静态托管处理器工厂 `createWebStaticHandler(rootDir: string | undefined)`。
- `apps/server/src/auth-request.ts`：扩展导出 `resolveRequestOrigin` 与内部头常量 `SERVER_ORIGIN_HEADER = "x-outcomego-server-origin"`。
- `apps/server/src/auth.ts`：为 `betterAuth` 增加动态 `trustedOrigins` 回调。
- `apps/desktop/src/renderer/lib/uuid-polyfill.ts`：非安全上下文 `crypto.randomUUID` 兜底工具。
- `apps/desktop/src/renderer/client/runtime-url.ts`：新增 `isHostedWebMode()` 并在 `resolveRendererApiBase()` 中生效。
- `apps/desktop/src/renderer/client/auth.ts`：新增 Web token `localStorage` 读写/清除适配层。

### 3.2 数据结构

覆盖需求：1、2、3

#### 3.2.1 服务端环境变量配置

| 变量名 | 类型 | 必填 | 默认值 | 说明 | 约束 |
| --- | --- | --- | --- | --- | --- |
| `OUTCOMEGO_WEB_ROOT` | `string` | 否 | 源码运行为空；Docker `server` 镜像设为 `/app/web` | 前端静态构建产物目录 | 目录不存在或缺少 `index.html` 时仅打印告警并关闭静态托管 |
| `OUTCOMEGO_ACCESS_MODE` | `string` | 否 | `local` | 已有变量，`proxy` 或 `tailscale` 时信任内网反代转发头 | 保持现有语义不变 |
| `OUTCOMEGO_PROXY_SECRET` | `string` | 否 | 空 | 已有变量，长度 `>= 32` 时用于校验内置 Caddy `X-outcomeGo-Proxy` | 保持现有语义不变 |
| `OUTCOMEGO_PUBLIC_URL` | `string` | 否 | 空 | 已有变量，外部访问 URL | 若为合法 URL，同步纳入 `better-auth` `trustedOrigins` |

#### 3.2.2 浏览器端 `localStorage` 键

| Key | 类型 | 读写方 | 生命周期 | 说明 |
| --- | --- | --- | --- | --- |
| `outcomego:web-auth-token` | `string` | `apps/desktop/src/renderer/client/auth.ts` | 登录成功写入；登出、401 过期、凭据清理时删除 | 仅在无 `window.outcomego?.auth` 时使用；Electron 模式永不写入 |
| `outcomego:auth-user` | JSON 字符串 | `apps/desktop/src/renderer/client/auth.ts` | 已有键，保持不变 | 缓存当前登录用户展示信息 |
| `outcomego:server-url` | `string` | `apps/desktop/src/renderer/client/runtime-url.ts` | 已有键 | Web 模式下忽略此键，始终使用 `window.location.origin` |

### 3.3 接口契约

覆盖需求：1、2、3、4

#### 3.3.1 `createWebStaticHandler`（服务端内部接口）

- 类型：Function（`apps/server/src/web-static.ts`）
- 签名：`createWebStaticHandler(rootDir: string | undefined): { serve(request: Request, url: URL): Promise<Response | null> } | null`
- 规则：
  1. `rootDir` 为空时直接返回 `null`。
  2. 通过 `realpathSync` 校验 `rootDir` 存在且 `index.html` 可读；不可用时打印 `console.warn` 并返回 `null`。
  3. `serve(request, url)` 逻辑：
     - 仅处理 `GET` 与 `HEAD`，其余方法返回 `null`。
     - 若 `url.pathname` 命中保留前缀（`/api`、`/api/...`、`/health`、`/caldav`、`/caldav/...`、`/calendar/feed/...`、`/.well-known/...`），返回 `null`。
     - 对 `url.pathname` 执行 `decodeURIComponent`（解码失败直接返回 `404`）；拒绝包含 `\0` 或反斜杠 `\` 的路径。
     - 将 `/` 映射为 `/index.html`。
     - 禁止直接访问构建内部文件或 Electron 专属窗口页：`/manifest.json`、`/screenbot.html`、`/botdock.html`（直接返回 `404`）。
     - 通过 `path.resolve(resolvedRoot, "." + normalizedPath)` 计算目标路径，并使用 `realpath` 验证真实路径严格等于 `resolvedRoot` 或以 `resolvedRoot + path.sep` 开头，且目标必须是普通文件（`isFile()`）；任何越界、目录或不存在均返回 `404`。
     - 响应头：
       - `Content-Type`：来自 `Bun.file(realFilePath).type`（兜底 `application/octet-stream`）；
       - `X-Content-Type-Options: nosniff`；
       - `Cache-Control`：`/assets/` 前缀设为 `public, max-age=31536000, immutable`；`.html` 文件设为 `no-cache`；其他静态文件（如图标）设为 `public, max-age=3600`；
       - `HEAD` 请求返回空 body（保留 `Content-Type`、`Content-Length`、`Cache-Control`）。

#### 3.3.2 `resolveRequestOrigin` 与 `authRequestWithClientIp`（服务端内部接口）

- 类型：Function（`apps/server/src/auth-request.ts`）
- 签名：
  ```ts
  export const SERVER_ORIGIN_HEADER = "x-outcomego-server-origin";

  export const resolveRequestOrigin = (
    request: Request,
    requestServer: RequestIpSource,
    proxySecret: string,
    options: { trustPrivateForwarder?: boolean } = {}
  ): string
  ```
- 校验规则：
  - 判断 `trustedForwarder = proxyAuthenticated || (Boolean(options.trustPrivateForwarder) && isPrivateAddress(direct))`。
  - 非可信转发器：直接返回 `new URL(request.url).origin`。
  - 可信转发器：
    - `proto` 取 `request.headers.get("x-forwarded-proto")?.split(",").at(-1)?.trim().toLowerCase()`；仅接受 `"http"` 或 `"https"`，否则回退 `new URL(request.url).protocol.replace(/:$/, "")`。
    - `host` 取 `request.headers.get("x-forwarded-host")?.split(",").at(-1)?.trim()`，为空则回退 `request.headers.get("host")?.trim()` 或 `new URL(request.url).host`。
    - 校验 `host` 不包含空白、`/`、`@` 或控制字符，通过 `new URL(`${proto}://${host}`).origin` 解析；解析失败回退 `new URL(request.url).origin`。
  - `authRequestWithClientIp` 始终先 `headers.delete(SERVER_ORIGIN_HEADER)`，再写入 `headers.set(SERVER_ORIGIN_HEADER, effectiveOrigin)`；当 `origin` 缺失或为 `"null"` 且提供 `fallbackOrigin` 时，将其设为 `effectiveOrigin`。

#### 3.3.3 `isHostedWebMode`（前端内部接口）

- 类型：Function（`apps/desktop/src/renderer/client/runtime-url.ts`）
- 签名：
  ```ts
  export function isHostedWebMode(
    pageUrl: string = globalThis.window?.location?.href ?? "",
    hasElectronBridge: boolean = Boolean(globalThis.window?.outcomego)
  ): boolean
  ```
- 规则：仅当 `!hasElectronBridge` 且 `pageUrl` 可解析为 `http:` 或 `https:` 时返回 `true`；否则返回 `false`。
- `resolveRendererApiBase()` 行为：当 `isHostedWebMode()` 为 `true` 时，跳过 `localStorage.getItem(CONFIGURED_API_BASE_KEY)` 与 `VITE_OUTCOMEGO_API_URL`（仅当 `VITE_OUTCOMEGO_API_URL` 未显式覆盖或固定以 `page.origin` 为准？设计上：若 `VITE_OUTCOMEGO_API_URL` 为空则返回 `page.origin`；生产构建不包含 `VITE_OUTCOMEGO_API_URL`，故始终为 `page.origin`）。

#### 3.3.4 Electron 专属能力降级矩阵

覆盖需求：4

| 功能 / 页面 | 位置 | Web 模式行为 | 实现方式 |
| --- | --- | --- | --- |
| 登录欢迎页 / 服务器地址页 / 本地部署页 | `components/outcomego/sign-in-flow.tsx` | 跳过，直接展示 `credentials` 登录页，隐藏返回按钮 | 根据 `isHostedWebMode()` 初始化 `stage = "credentials"` 并禁用 `onBack` |
| 切换服务器按钮（`Use a different server`） | `App.tsx`、`onboarding.tsx` | 隐藏，仅保留重试加载 | `isHostedWebMode()` 守卫 |
| 本地服务器位置与容器管理 | `settings/server-location.tsx` | 隐藏 | 已有 `!bridge?.status` 返回 `null` |
| Bot Dock 胶囊设置 | `settings/general.tsx` | 隐藏 | 已有 `window.outcomego?.botDock` 守卫 |
| ScreenBot 全局悬浮窗与桥接 | `index.tsx` | 不启动 | 已有 `window.outcomego?.screenbot` 守卫 |
| 桌面端自动更新弹窗 | `desktop-update-dialog.tsx` | 不弹出 | 已有 `window.outcomego?.updates` 守卫 |
| 设置 → 更新（桌面客户端版本行与兼容性横幅） | `hooks/use-server-update.ts`、`settings/updates.tsx` | 不报 `"0.0.0"` 版本不兼容，隐藏桌面端更新行，保留服务端更新渠道与服务端更新状态 | `isHostedWebMode()` 下 `clientVersion` 使用 `server?.currentVersion ?? null` 且跳过桌面端兼容性警告 |
| 设置 → 快捷键（`Keyboard`） | `settings/navigation.ts`、`settings/panel.tsx` | 隐藏导航项 | 无 `window.outcomego?.shortcuts` 时过滤 |
| 设置 → 本机电脑（`Computer`） | `settings/navigation.ts`、`settings/panel.tsx` | 隐藏导航项 | 无 `window.outcomego?.computer` 时过滤 |
| 设置 → 服务器 → Tailscale HTTPS | `settings/tailscale.tsx` | 保留只读说明（提示在服务器宿主机执行命令） | 已有无 bridge 回退分支 |
| 附件发送 / 下载 / 插件 OAuth | `renderer/client/*` | 内存暂存附件 / 浏览器 fetch 下载 / 服务端 OAuth 回调 | 已有无 bridge 回退分支 |
| 非安全上下文 `crypto.randomUUID` | `lib/uuid-polyfill.ts` + `index.tsx` | 自动使用 `crypto.getRandomValues` polyfill | 新增启动期 polyfill |
| 非安全上下文麦克风 / 语音录制 | `settings/microphone.tsx` 等 | 浏览器无 `navigator.mediaDevices?.getUserMedia` 时降级提示需要 HTTPS 或 `localhost` | 补充安全上下文检测与友好提示 |

## 4. 数据与状态模型

### 4.1 数据关系

- **Token 存储归属**：
  - Electron 模式：由主进程安全存储（`window.outcomego.auth` IPC）拥有，`localStorage` 不存储 token。
  - Web 模式：由 `apps/desktop/src/renderer/client/auth.ts` 统一拥有，内存变量 `token` 为热缓存，`localStorage["outcomego:web-auth-token"]` 为持久层，二者通过 `persistAuthToken` / `clearAuthToken` 严格同步。
- **服务端零新增持久化数据**：完全复用现有的 Better Auth Session 表与 Bearer Token 签发机制。

### 4.2 状态流转

Web 模式前端认证状态机：

| 状态 | 含义 | 进入条件 | 退出条件 |
| --- | --- | --- | --- |
| `checking` | 启动或登录后的会话探测中 | 页面加载或触发 `refreshAuthSession()` | 探测返回 `authenticated` 或 `signed-out` |
| `signed-out` | 未登录或会话已失效 | `mode=required` 且无 token、token 校验 401、主动登出 | 表单提交 `signIn` 成功 → `checking` → `authenticated` |
| `authenticated` | 已鉴权可访问工作区 | `mode=disabled`，或 `mode=required` 且 token 经 `/api/auth/get-session` 校验有效 | 主动 `signOut` 或任一 API 返回 401 触发 `expireAuthToken` → 清空 `localStorage` → `signed-out` |

## 5. 错误处理

### 5.1 错误类型

- `WEB_ROOT_UNAVAILABLE`：`OUTCOMEGO_WEB_ROOT` 指向的目录不存在或缺少 `index.html`。
- `STATIC_NOT_FOUND_OR_FORBIDDEN`：静态文件不存在、路径非法、路径穿越或命中受限内部文件。
- `INVALID_ORIGIN`：跨域第三方请求尝试访问 `/api/auth/login` 或带 Cookie 的 `/api/auth/sign-out`。
- `WEB_STORAGE_UNAVAILABLE`：浏览器禁用或写满 `localStorage`。
- `INSECURE_CONTEXT_MEDIA_UNAVAILABLE`：非安全上下文 HTTP 页面尝试调用麦克风或语音录制。

### 5.2 错误响应格式

- 静态文件未命中或非法路径：返回简洁文本 `Not Found`（HTTP `404`，`Content-Type: text/plain; charset=utf-8`，`Cache-Control: no-store`）。
- API 错误继续沿用现有 JSON 格式：
  ```json
  {
    "error": {
      "code": "invalid_origin",
      "message": "Origin does not match this server"
    }
  }
  ```

### 5.3 处理策略

1. **启动配置容错**：`OUTCOMEGO_WEB_ROOT` 目录缺失时打印明确日志警告并跳过静态托管，保证服务端 API 正常启动。
2. **输入路径防御**：任何解码异常、控制字符、路径穿越、符号链接出界均直接返回 `404`，不泄露文件系统结构。
3. **浏览器存储容错**：对 `localStorage.getItem/setItem/removeItem` 统一 `try/catch`，失败时静默降级为内存态 token。
4. **安全上下文提示**：麦克风/语音入口在 `!window.isSecureContext || !navigator.mediaDevices?.getUserMedia` 时禁用或提示需通过 HTTPS 或 `localhost` 访问，不抛未捕获异常。

## 6. 正确性属性

### 6.1 属性 1：静态托管路径安全与路由隔离

*对于任何*进入 `apps/server` 的 HTTP 请求，系统都应该满足：
1. 路径以 `/api`、`/health`、`/caldav`、`/calendar/feed/`、`/.well-known/` 开头的请求永远不会由静态托管返回；
2. 静态托管返回的文件真实路径（经 `realpath` 解析后）必定位于 `OUTCOMEGO_WEB_ROOT` 目录之内，且不包含 `/manifest.json`、`/screenbot.html`、`/botdock.html`。

**验证需求：** 需求 1（验收 1.1、1.4、1.5）

### 6.2 属性 2：Origin 校验对称性与防伪造

*对于任何*登录或登出请求，系统都应该满足：
1. 客户端伪造的 `x-outcomego-server-origin` 或非可信来源的 `x-forwarded-proto` / `x-forwarded-host` 永远不会被采信；
2. 当且仅当请求的 `Origin` 缺失、为 `"null"` 或严格等于可信计算出的 `effectiveOrigin`（或配置的 `OUTCOMEGO_AUTH_URL` / `OUTCOMEGO_PUBLIC_URL`）时，才允许通过 Origin 校验。

**验证需求：** 需求 2（验收 2.1、2.2、2.3、2.4、2.5）

### 6.3 属性 3：Web Token 清理一致性

*对于任何*Web 模式下的登出（`signOut`）或服务端 401 失效（`expireAuthToken` / `clearAuthToken`），在状态发布为 `signed-out` 之前，内存 `token` 与 `localStorage["outcomego:web-auth-token"]` 必须均已被清空，避免刷新后重新加载失效凭据。

**验证需求：** 需求 3（验收 3.4、3.5）

### 6.4 属性 4：Electron 零回归

*对于任何*存在 `window.outcomego` bridge 的环境，`isHostedWebMode()` 必返回 `false`，服务器地址配置流程、系统安全存储 token 流程和桌面端设置项均与改造前保持一致。

**验证需求：** 需求 3（验收 3.8）、需求 4（验收 4.2、4.3）

## 7. 测试策略

### 7.1 单元测试

- **服务端静态托管测试**（`apps/server/test/web-static.test.ts`）：
  - `/` 映射 `index.html` 且带 `Cache-Control: no-cache`；
  - `/assets/*.js` 带 `Cache-Control: public, max-age=31536000, immutable` 与 `X-Content-Type-Options: nosniff`；
  - `HEAD` 请求无响应体；
  - 保留路径（`/api/health`、`/api/v0/bots`、`/health`、`/caldav`、`/.well-known/caldav`）返回 `null`；
  - 路径穿越（`/../secret`、`/%2e%2e/secret`、符号链接指向外部文件）与 `/manifest.json`、`/screenbot.html`、`/botdock.html` 返回 `404`；
  - 目录不存在时工厂返回 `null` 而不抛错。
- **服务端 Origin 与反代测试**（扩展 `apps/server/test/auth/request.test.ts`）：
  - 直连 `localhost:8787` / 局域网 IP 时的 `resolveRequestOrigin` 与 `x-outcomego-server-origin` 注入；
  - 内置 Caddy（合法 `x-outcomego-proxy`）与外部反代（`trustPrivateForwarder: true` + 私网 IP）下 `X-Forwarded-Proto: https` + `X-Forwarded-Host` 解析；
  - 非可信客户端伪造 `X-Forwarded-Proto`、`X-Forwarded-Host`、`x-outcomego-server-origin` 被忽略/剥离；
  - `loginOriginAllowed` 与 `effectiveOrigin` 配合放行同源、拒绝跨站。
- **前端 Web 模式测试**（`apps/desktop/test/`）：
  - `runtime-url.test.ts`：`isHostedWebMode()` 在浏览器 http/https、Electron dev (`http://127.0.0.1:5173` + `window.outcomego`)、Electron packaged (`file://` + `window.outcomego`) 下的返回值；Web 模式下忽略 `localStorage["outcomego:server-url"]`；
  - `uuid-polyfill.test.ts`：缺少 `crypto.randomUUID` 时生成的 UUID 符合 RFC 4122 v4 格式且唯一；
  - `auth` Web token 持久化测试：无 bridge 时登录写入 `localStorage`、重启加载恢复、登出与过期彻底清除；
  - `SignInFlow` / 设置过滤测试：Web 模式默认阶段为 `credentials`、无返回按钮、Electron 专属设置项被过滤。

### 7.2 集成测试

- 使用 `bash scripts/test-db.sh` 运行服务端认证集成测试，验证 `better-auth` 在不同 `Origin`（`http://localhost:8787`、反代 `https://team.example.test`、非法跨站 `https://evil.test`）下对 `POST /api/auth/login` 与 `POST /api/auth/sign-out` 的真实状态码（200 vs 403）。
- 本地启动构建后的前端 + `OUTCOMEGO_WEB_ROOT=apps/desktop/dist` 验证完整未登录加载 → 登录 → 刷新保持 → 退出登录闭环。

### 7.3 端到端与构建验证

- 执行 `docker build --target server -f docker/app.Dockerfile .` 验证 `web-build` 阶段不下载 Electron、镜像包含 `/app/web/index.html` 且环境变量 `OUTCOMEGO_WEB_ROOT=/app/web` 生效。
- 在浏览器通过 `http://127.0.0.1:8787` 及局域网 HTTP 地址（如 `http://<本机局域网IP>:8787`）实测页面加载、免地址登录、发送消息、打开设置页与刷新保持登录态。

### 7.4 验证映射

| 需求 | 设计章节 | 验证方式 |
| --- | --- | --- |
| `requirements.md` 需求 1 | `design.md` §2.3.1、§3.3.1、§6.1 | `apps/server/test/web-static.test.ts` + Docker `server` 镜像构建检查 |
| `requirements.md` 需求 2 | `design.md` §2.3.2、§3.3.2、§6.2 | `apps/server/test/auth/request.test.ts` + `bash scripts/test-db.sh` 认证集成测试 |
| `requirements.md` 需求 3 | `design.md` §2.3.2、§3.2.2、§3.3.3、§4.2、§6.3 | `apps/desktop/test/` 单元测试 + 浏览器手工回归（登录/刷新/登出/auth disabled） |
| `requirements.md` 需求 4 | `design.md` §3.3.4、§5.3、§6.4 | `uuid-polyfill` 单测 + 局域网 HTTP 实测 + 设置页/更新页走查 + Electron 回归 |

## 8. 风险与待确认项

### 8.1 风险

- **XSS 场景下 `localStorage` token 暴露风险**：由于沿用现有 Bearer Token 方案，`localStorage` 中的 token 在出现 XSS 漏洞时可被脚本读取。缓解措施：`apps/desktop/index.html` 已设置严格 CSP（`default-src 'self'; script-src 'self' 'wasm-unsafe-eval'`），且静态资源同源托管、加 `X-Content-Type-Options: nosniff`。若未来需要更高等级防护，可在独立 Spec 中将 Web 端升级为 `httpOnly` Cookie 模式。
- **非安全上下文 HTTP 的浏览器硬件限制**：`crypto.randomUUID` polyfill 可以保证登录和核心文本交互在 `http://局域网IP:8787` 正常运行，但浏览器规范强制 `getUserMedia`（语音输入/实时语音）与部分剪贴板写入仅在 HTTPS 或 `localhost` 下开放。需要通过界面提示和文档明确建议远程访问使用 Caddy HTTPS 或 Tailscale Serve。
- **多标签页登出同步**：若用户同时打开两个 Web 标签页并在其中一个登出，另一个标签页的内存 `token` 在下次 API 返回 401 时会被清除；如需即时跨标签页同步，可监听 `window` 的 `storage` 事件作为后续增强或顺手实现。
- **`vite.config.ts` 中的 `build.target: "chrome140"`**：当前 desktop 产物面向 Chromium 140（Electron 43）。现代 Chrome / Edge / Safari 18+ / Firefox 最新版均良好支持 ES 特性，但老旧浏览器可能存在语法兼容问题；建议在实现阶段实测 Safari/Chrome 确认是否需要放宽 `build.target`（如 `es2022`）。

### 8.2 待确认项

- **浏览器兼容性目标**：当前 `apps/desktop/vite.config.ts` 的 `build.target` 为 `"chrome140"`。是否需要同步评估在 Safari / Firefox 常规版本上的兼容性（必要时调整为如 `["chrome120", "safari17", "firefox128"]` 或保持现状先针对现代 Chromium/Safari 实测）？
- **生产部署端口暴露**：`deploy/compose.yaml` 与 `docker-compose.yml` 默认绑定 `127.0.0.1:8787`，公网/远程访问仍走现有 `OUTCOMEGO_ACCESS_MODE`（`caddy` / `tailscale` / `private`），本 Spec 默认不改动端口暴露策略。
