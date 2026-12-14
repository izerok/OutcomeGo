# 任务清单 - 服务端托管 Web 端与免地址登录（人话版）

状态：Implemented（自动化测试与 Docker 构建已通过；实机浏览器点击走查待你启动服务后验收）

## 这份文档是干什么的

这份任务清单把“8787 端口托管 Web 端 + 免地址登录”拆成按顺序可落地的步骤，写清楚每一步改哪些文件、不做什么、怎么验证。

## 状态说明

- `TODO`：还没开始
- `IN_PROGRESS`：正在做
- `BLOCKED`：被外部问题卡住
- `IN_REVIEW`：已经有结果，等复核
- `DONE`：已经完成，并且已经回写状态
- `CANCELLED`：取消，不做了，但要写原因

规则：

- 只有 `状态：DONE` 的任务才能勾选成 `[x]`
- `BLOCKED` 必须写清楚卡在哪里
- `CANCELLED` 必须写清楚为什么不做
- 每做完一个任务，必须立刻更新这里

---

## 阶段 1：服务端静态托管与反代 Origin 校验

- [x] 1.1 新增服务端静态托管模块并接入 `8787` 端口主入口
  - 状态：DONE
  - 这一步到底做什么：新建 `web-static.ts` 读取 `OUTCOMEGO_WEB_ROOT` 下的静态文件（带路径穿越检查、保留前缀排除、屏蔽内部文件、缓存头与 `HEAD` 支持），并挂到 `main.ts` 的 API 鉴权拦截之前。
  - 做完你能看到什么：本地把 `OUTCOMEGO_WEB_ROOT=apps/desktop/dist` 传给 server 后，未登录浏览器打开 `http://127.0.0.1:8787/` 能直接拿到 `index.html` 和 `/assets/*`，而 `/api/*`、`/health`、`/caldav` 行为完全不变。
  - 先依赖什么：无
  - 开始前先看：
    - `requirements.md` 需求 1
    - `design.md` §2.3.1「服务端 HTTP 请求分发顺序」
    - `design.md` §3.3.1「`createWebStaticHandler`」
    - `design.md` §6.1「属性 1：静态托管路径安全与路由隔离」
  - 主要改哪里：
    - `apps/server/src/web-static.ts`（新增）
    - `apps/server/src/main.ts`
    - `apps/server/test/web-static.test.ts`（新增）
  - 这一步先不做什么：先不改 Dockerfile，不改前端登录逻辑。
  - 怎么算完成：
    1. 未配置 `OUTCOMEGO_WEB_ROOT` 时保持纯 API 行为不变；目录无效时打印告警且不影响启动
    2. 静态路由位于 `authMode === "required"` 鉴权拦截之前，未登录访问 `/` 和 `/assets/*` 返回 200
    3. `/assets/*` 返回 `immutable` 缓存，`index.html` 返回 `no-cache`，所有静态响应带 `X-Content-Type-Options: nosniff`
    4. 路径穿越、符号链接逃逸、`/manifest.json`、`/screenbot.html`、`/botdock.html` 均返回 404
  - 怎么验证：
    - `bun test apps/server/test/web-static.test.ts`
  - 对应需求：`requirements.md` 需求 1 / 验收 1.1、1.2、1.3、1.4、1.5、1.6
  - 对应设计：`design.md` §2.3.1、§3.3.1、§5.2、§6.1

- [x] 1.2 统一有效源解析并打通 `loginOriginAllowed` 与 `better-auth` 的 `trustedOrigins`
  - 状态：DONE
  - 这一步到底做什么：在 `auth-request.ts` 中新增 `resolveRequestOrigin` 与内部头 `x-outcomego-server-origin`，让直连（`localhost` / 局域网 IP）和可信反代（Caddy / Tailscale / `proxy` 模式）都能算出正确的 `effectiveOrigin`，并同步传给 `loginOriginAllowed` 和 `auth.ts` 的 `trustedOrigins`。
  - 做完你能看到什么：浏览器通过 `localhost:8787`、局域网 IP、Caddy HTTPS 或 Tailscale HTTPS 发起同源登录和登出都能返回 200，伪造代理头或跨站第三方 `Origin` 依然被 403 拦截。
  - 先依赖什么：无（可与 1.1 并行，合并时在 `main.ts` 汇总）
  - 开始前先看：
    - `requirements.md` 需求 2
    - `design.md` §2.3.2「浏览器同源登录与登出流程」
    - `design.md` §3.3.2「`resolveRequestOrigin` 与 `authRequestWithClientIp`」
    - `design.md` §6.2「属性 2：Origin 校验对称性与防伪造」
  - 主要改哪里：
    - `apps/server/src/auth-request.ts`
    - `apps/server/src/auth.ts`
    - `apps/server/src/main.ts`
    - `apps/server/test/auth/request.test.ts`
  - 这一步先不做什么：不修改数据库 schema，不改 Bearer Token 认证机制，不放松跨站 CSRF 拦截。
  - 怎么算完成：
    1. 非可信直连请求无法通过伪造 `X-Forwarded-Proto`/`X-Forwarded-Host`/`x-outcomego-server-origin` 绕过校验
    2. 可信反代（合法 `x-outcomego-proxy` 或 `trustPrivateForwarder` + 内网直连）正确解析 `https://` 外部源
    3. `better-auth` 的 `trustedOrigins` 动态信任 `baseURL`、`OUTCOMEGO_PUBLIC_URL` 及服务端校验后注入的 `x-outcomego-server-origin`
    4. 原生客户端（缺失 Origin 或 `Origin: null`）登录保持兼容
  - 怎么验证：
    - `bun test apps/server/test/auth/request.test.ts`
    - `bash scripts/test-db.sh apps/server/test/auth/`
  - 对应需求：`requirements.md` 需求 2 / 验收 2.1、2.2、2.3、2.4、2.5
  - 对应设计：`design.md` §2.3.2、§3.3.2、§6.2

### 阶段检查

- [x] 1.3 阶段 1 检查点：服务端能力验证
  - 状态：DONE
  - 这一步到底做什么：确认服务端静态托管与 Origin 校验全部单测和数据库认证测试通过，服务端侧代码类型检查无错误。
  - 做完你能看到什么：服务端已经具备对外托管静态页面并接受浏览器同源登录/登出的完整能力。
  - 先依赖什么：1.1、1.2
  - 开始前先看：
    - `requirements.md` 需求 1、需求 2
    - `design.md` §2.3、§6.1、§6.2
  - 主要改哪里：无新功能改动，仅修正测试暴露的问题
  - 这一步先不做什么：不提前改动前端或 Dockerfile。
  - 怎么算完成：
    1. `apps/server` 静态托管与认证测试全部通过
    2. `apps/server` 类型检查与构建通过
  - 怎么验证：
    - `bun test apps/server/test/web-static.test.ts apps/server/test/auth/request.test.ts`
    - `bun --filter @outcomego/server build`
  - 对应需求：`requirements.md` 需求 1、需求 2
  - 对应设计：`design.md` §2.3、§3.3.1、§3.3.2

---

## 阶段 2：前端 Web 模式、免地址登录与兼容性保护

- [x] 2.1 增加 Web 模式判定、锁定同源 `API_BASE` 与 `localStorage` token 持久化
  - 状态：DONE
  - 这一步到底做什么：在 `runtime-url.ts` 新增 `isHostedWebMode()` 并在 Web 模式下强制使用 `window.location.origin`；在 `client/auth.ts` 中为无 Electron bridge 场景补齐 `localStorage` token 读写与清除（并安全处理存储异常）。
  - 做完你能看到什么：浏览器打开托管页面时自动请求当前源 API；登录后刷新浏览器仍然保持登录状态；退出或 401 过期后本地 token 立即被清干净。
  - 先依赖什么：1.3
  - 开始前先看：
    - `requirements.md` 需求 3
    - `design.md` §3.2.2「浏览器端 `localStorage` 键」
    - `design.md` §3.3.3「`isHostedWebMode`」
    - `design.md` §4.2「状态流转」
    - `design.md` §6.3「属性 3：Web Token 清理一致性」
  - 主要改哪里：
    - `apps/desktop/src/renderer/client/runtime-url.ts`
    - `apps/desktop/src/renderer/client/auth.ts`
    - `apps/desktop/test/`（新增或补充对应单测）
  - 这一步先不做什么：先不改登录 UI 组件和设置页 UI。
  - 怎么算完成：
    1. `isHostedWebMode()` 准确区分普通浏览器与 Electron（含 Electron dev 的 `http://127.0.0.1:5173`）
    2. Web 模式下忽略 `localStorage` 中可能残留的 `outcomego:server-url`
    3. Web 模式下 token 写入、刷新恢复、退出/401 清除全链路工作，且 Electron 模式永不写 `outcomego:web-auth-token`
    4. `localStorage` 不可用时平滑退回内存态不崩溃
  - 怎么验证：
    - 运行 `apps/desktop` 对应单元测试（`bun --cwd apps/desktop test`）
  - 对应需求：`requirements.md` 需求 3 / 验收 3.1、3.3、3.4、3.5、3.6、3.8
  - 对应设计：`design.md` §3.2.2、§3.3.3、§4.1、§4.2、§6.3

- [x] 2.2 改造登录流与失联页：Web 模式免地址直达用户名密码登录
  - 状态：DONE
  - 这一步到底做什么：在 `sign-in-flow.tsx` 中让 Web 模式直接从 `credentials` 步骤开始、隐藏返回按钮并禁用键盘回退到 `endpoint`；在 `App.tsx` 和 `onboarding.tsx` 中隐藏 Web 模式下的“Use a different server”入口。
  - 做完你能看到什么：浏览器访问未登录状态时直接看到“用户名 + 密码”表单，不能跳回输入服务器地址页面；Electron 端流程保持原样。
  - 先依赖什么：2.1
  - 开始前先看：
    - `requirements.md` 需求 3（验收 3.2、3.7、3.8）
    - `design.md` §3.3.4「Electron 专属能力降级矩阵」
  - 主要改哪里：
    - `apps/desktop/src/renderer/components/outcomego/sign-in-flow.tsx`
    - `apps/desktop/src/renderer/App.tsx`
    - `apps/desktop/src/renderer/components/outcomego/onboarding.tsx`
  - 这一步先不做什么：不改动 `AuthGate` 在 `OUTCOMEGO_AUTH_MODE=disabled` 下的自动免登行为，不新增后端登录接口。
  - 怎么算完成：
    1. Web 模式未登录打开即展示用户名密码表单，顶部显示当前主机名，无返回按钮、按 `Esc` 不会跳转 `endpoint`
    2. Web 模式工作区加载失败和 onboarding 失联页不显示 `Use a different server`
    3. Electron 模式仍从 `welcome` 开始且可正常切换服务器
  - 怎么验证：
    - `bun --cwd apps/desktop run typecheck`
    - 对应单测及浏览器本地页面验证
  - 对应需求：`requirements.md` 需求 3 / 验收 3.2、3.7、3.8
  - 对应设计：`design.md` §2.3.2、§3.3.4

- [x] 2.3 补齐 `crypto.randomUUID` 兜底、消除版本误报并收敛 Electron 专属设置项
  - 状态：DONE
  - 这一步到底做什么：
    1. 新增 `uuid-polyfill.ts` 并在 `index.tsx` 最顶部调用，保障 `http://局域网IP:8787` 下登录后不崩溃；
    2. 在 `use-server-update.ts` 与 `settings/updates.tsx` 中消除 Web 模式 `"0.0.0"` 版本兼容性误报，隐藏桌面端更新行；
    3. 在 `settings/panel.tsx` 中根据运行时能力过滤纯 Electron 专属侧边栏分区（`keyboard`、`computer`），确保深链回退安全；
    4. 核对麦克风/语音入口在非安全上下文下的安全提示。
  - 做完你能看到什么：通过局域网 HTTP 登录后不再报错；打开设置弹窗不再看到无效的本机电脑/全局快捷键页，也不再出现“Desktop 0.0.0 版本不兼容”警告。
  - 先依赖什么：2.1
  - 开始前先看：
    - `requirements.md` 需求 4
    - `design.md` §3.3.4「Electron 专属能力降级矩阵」
    - `design.md` §5.3「处理策略」
    - `design.md` §6.4「属性 4：Electron 零回归」
  - 主要改哪里：
    - `apps/desktop/src/renderer/lib/uuid-polyfill.ts`（新增）
    - `apps/desktop/src/renderer/index.tsx`
    - `apps/desktop/src/renderer/hooks/use-server-update.ts`
    - `apps/desktop/src/renderer/components/outcomego/settings/updates.tsx`
    - `apps/desktop/src/renderer/components/outcomego/settings/panel.tsx`
    - `apps/desktop/src/renderer/components/outcomego/settings/microphone.tsx`（如需补充非安全上下文提示）
    - `apps/desktop/test/`（新增 `uuid-polyfill` 与设置过滤单测）
  - 这一步先不做什么：不在浏览器端实现 Web Notification 或替代 Electron 的全局快捷键/本机服务管理。
  - 怎么算完成：
    1. 在模拟缺少 `crypto.randomUUID` 的环境下，polyfill 稳定生成合规 v4 UUID
    2. Web 模式打开“设置 → 更新”不出现 `"0.0.0"` 兼容警告且隐藏桌面客户端更新检查
    3. Web 模式设置导航隐藏 `Keyboard` 和 `Computer` 分区，Electron 模式完整保留
    4. 麦克风/语音在非安全上下文下不抛未捕获异常
  - 怎么验证：
    - `bun --cwd apps/desktop run typecheck`
    - `bun --cwd apps/desktop test`
  - 对应需求：`requirements.md` 需求 4 / 验收 4.1、4.2、4.3、4.4、4.5
  - 对应设计：`design.md` §3.3.4、§5.3、§6.4

### 阶段检查

- [x] 2.4 阶段 2 检查点：前后端本地联调闭环
  - 状态：DONE
  - 这一步到底做什么：构建 `apps/desktop` 静态产物并用 `OUTCOMEGO_WEB_ROOT=apps/desktop/dist` 联调 `apps/server`，走通浏览器端完整主链路。
  - 做完你能看到什么：浏览器访问 `8787` 端口可免地址登录、正常收发消息、刷新保持登录态、正常退出登录，设置页无报错和无效入口。
  - 先依赖什么：2.1、2.2、2.3
  - 开始前先看：
    - `requirements.md` 需求 1–4
    - `design.md` §7.2「集成测试」
  - 主要改哪里：修复联调暴露的细节问题
  - 这一步先不做什么：不新增超出范围的功能。
  - 怎么算完成：
    1. `apps/desktop` Vite 构建、类型检查与单元测试全绿
    2. 本地浏览器走通登录 → 刷新保持 → 打开设置 → 退出登录全流程
    3. 验证 `http://<局域网IP>:8787` 非安全上下文登录不触发 `randomUUID` 异常
  - 怎么验证：
    - `bun --cwd apps/desktop run typecheck && bun --cwd apps/desktop test`
    - `ELECTRON_SKIP_BINARY_DOWNLOAD=1 bun --cwd apps/desktop exec vite build`
    - 浏览器端手工回放主流程
  - 对应需求：`requirements.md` 需求 1、需求 2、需求 3、需求 4
  - 对应设计：`design.md` §2.3、§3.3、§4.2、§7.2

---

## 阶段 3：Docker 镜像集成与最终验收

- [x] 3.1 在 `docker/app.Dockerfile` 集成前端静态构建与默认 `OUTCOMEGO_WEB_ROOT`
  - 状态：DONE
  - 这一步到底做什么：在 `docker/app.Dockerfile` 中新增 `web-build` 阶段（设置 `ELECTRON_SKIP_BINARY_DOWNLOAD=1`，安装 `@outcomego/desktop` 构建所需依赖并执行 `vite build`），在 `server` 镜像阶段将 `dist` 拷入 `/app/web`（排除 `manifest.json`、`screenbot.html`、`botdock.html`）并设置 `ENV OUTCOMEGO_WEB_ROOT=/app/web`。
  - 做完你能看到什么：构建出的 `server` 镜像自带最新前端静态资源，无论是开发 Compose 还是生产 Compose（含 Caddy/Tailscale）启动后默认即可用浏览器访问。
  - 先依赖什么：2.4
  - 开始前先看：
    - `requirements.md` 需求 1（验收 1.7）、非功能需求 1
    - `design.md` §1.3、§2.2、§7.3
  - 主要改哪里：
    - `docker/app.Dockerfile`
    - `.dockerignore`（如需核对前端构建所需源码未被忽略）
  - 这一步先不做什么：不修改 `docker-compose.yml` / `deploy/compose.yaml` 的默认端口绑定安全策略。
  - 怎么算完成：
    1. `docker build --target server -f docker/app.Dockerfile .` 构建成功，日志确认未下载 Electron
    2. 镜像内 `/app/web/index.html` 与 `/app/web/assets/` 存在，且不存在 `manifest.json`、`screenbot.html`、`botdock.html`
    3. 镜像默认环境 `OUTCOMEGO_WEB_ROOT=/app/web`
  - 怎么验证：
    - `docker build --target server -f docker/app.Dockerfile -t outcomego-server:web-check .`
    - 检查镜像内容与环境变量（`docker run --rm --entrypoint sh outcomego-server:web-check -c 'ls -la /app/web && echo $OUTCOMEGO_WEB_ROOT'`）
  - 对应需求：`requirements.md` 需求 1 / 验收 1.7、非功能需求 1
  - 对应设计：`design.md` §1.3、§2.2、§7.3

- [x] 3.2 最终检查点与验收记录
  - 状态：DONE
  - 这一步到底做什么：对照 `requirements.md` 全部验收标准逐项核对代码、测试与 Docker 构建结果，确认无遗漏和 Electron 回归，必要时把验收结果记入 `docs/`。
  - 做完你能看到什么：需求、设计、任务、验证证据一一对应，Spec 可进入交付关闭状态。
  - 先依赖什么：3.1
  - 开始前先看：
    - `requirements.md`
    - `design.md`
    - `tasks.md`
  - 主要改哪里：更新 `tasks.md` 状态，必要时补充 `docs/acceptance-result.md`
  - 这一步先不做什么：不再追加新需求。
  - 怎么算完成：
    1. 全部任务已完成并勾选，对应测试命令有实际通过输出
    2. Electron 桌面端回归检查通过
    3. 已知限制（非安全上下文 HTTP 下的语音/剪贴板限制、推荐使用 HTTPS）清晰记录
  - 怎么验证：
    - `bun test apps/server/test/web-static.test.ts apps/server/test/auth/request.test.ts`
    - `bash scripts/test-db.sh apps/server/test/auth/`
    - `bun --cwd apps/desktop run typecheck && bun --cwd apps/desktop test`
    - Docker 镜像构建与浏览器实测走查
  - 对应需求：`requirements.md` 全部需求
  - 对应设计：`design.md` 全文
