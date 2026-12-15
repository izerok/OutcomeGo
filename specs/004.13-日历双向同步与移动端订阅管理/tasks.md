# 任务清单 - 日历双向同步与移动端订阅管理（人话版）

状态：In Progress

## 这份文档是干什么的

这份任务清单不是拿来堆术语的，是拿来让人快速知道：

- 先做什么
- 后做什么
- 每一步到底改什么
- 做完后怎么判断是不是真的完成了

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

## 通用约束

- 提交信息用中文，格式 `前端：xxx` 或 `修复：xxx`，不得使用其他前缀。
- 需要数据库的测试一律用 `bash scripts/test-db.sh <测试路径>`，不得把测试库指向调试库。
- Android 打包只用 `bash scripts/android/package-debug.sh`，不直接运行 `./gradlew`。
- 本规格不改 `apps/computer`，因此不需要重建远端 computer；若 `packages/contracts` 的改动影响运行时行为，先停下来按 `AGENTS.md` 的远端调试流程征得同意。

---

## 阶段 1：核实现状与建立基础

- [x] 1.1 核实待办写入路径与技术选型
  - 状态：DONE（结论见 `docs/20261210-回写入口核实结论.md`）
  - 这一步到底做什么：把设计里标为“任务 1.1 核实”的几件事逐一查清并写进记录，不写业务代码。
  - 做完你能看到什么：一份核实记录，明确待办改时间、改标题、完成、取消、恢复各自走哪个现有入口，新建待办的初始状态，目标截止日在日历里的表示，以及是否引入解析依赖。
  - 先依赖什么：无
  - 开始前先看：
    - `requirements.md` 需求 3、4、5、6
    - `design.md` §3.3.3「回写映射表」
    - `design.md` §8.2「待确认项」
    - `docs/20261210-现状核实记录.md`
  - 主要改哪里：
    - `docs/20261210-回写入口核实结论.md`（新建）
    - 只读：`apps/server/src/services/outcome-service.ts`、`apps/server/src/services/outcome-schedule-service.ts`、`apps/server/src/services/schedule-service.ts`、`apps/server/src/routes/outcome.ts`
  - 这一步先不做什么：不新增任何接口，不改任何业务代码，不安装依赖。
  - 怎么算完成：
    1. 映射表每一行的“来源记录”和“写入入口”都有代码位置。
    2. 若没有待办或单次安排的标题更新入口，已写明补入口的方案或把“改标题”缩小的方案，并回写 `design.md` §3.3.3。
    3. 新建待办的初始状态已确认；若会变成 `suggested`，已写明用什么授权路径让它直接生效。
    4. XML 与 iCalendar 解析器的选型结论已写明：自写还是引入依赖，引入时列出依赖名和许可，并提请所有者确认。
  - 怎么验证：
    - 人工走查核实记录与代码位置是否对得上。
  - 对应需求：`requirements.md` 需求 3、4、5、6
  - 对应设计：`design.md` §3.3.3、§8.2

- [x] 1.2 契约类型与数据库迁移
  - 状态：DONE（迁移 `202612100001_add_calendar_sync`；`bash scripts/test-db.sh packages/db/test/calendar-sync-migration.integration.test.ts` 通过）
  - 这一步到底做什么：新增同步账号的契约类型、数据库两张表、事件来源取值。
  - 做完你能看到什么：类型检查通过，迁移能在空库和现有库上执行，旧数据不受影响。
  - 先依赖什么：1.1
  - 开始前先看：
    - `requirements.md` 需求 1、7、12
    - `design.md` §3.2「数据结构」
    - `packages/db/prisma/migrations/202611250300_add_calendar_feed_token/migration.sql`（参照写法）
  - 主要改哪里：
    - `packages/contracts/src/task-overview.ts`
    - `packages/contracts/src/outcomes.ts`（`outcome.schedule.changed` 的 `source` 新增 `calendar_sync`，同步事件主题与载荷映射）
    - `apps/server/src/services/outcome-event-retention.ts`（核对归类）
    - `packages/db/prisma/schema.prisma`
    - `packages/db/prisma/migrations/<时间戳>_add_calendar_sync/migration.sql`
    - `packages/db/test/`（迁移测试，参照 `calendar-feed-migration.integration.test.ts`）
  - 这一步先不做什么：不写服务和路由；不改 `CalendarFeedToken`。
  - 怎么算完成：
    1. 迁移只加表和索引，不改旧表。
    2. `CalendarSyncAccount`、`CalendarSyncResource` 的约束与设计一致（用户名唯一、账号内资源唯一、级联删除）。
    3. 契约类型含创建、修改、视图、一次性凭据、能力探测。
  - 怎么验证：
    - `bash scripts/test-db.sh packages/db/test/calendar-sync-migration.integration.test.ts`
    - 仓库根目录运行类型检查。
  - 对应需求：`requirements.md` 需求 1、7、12
  - 对应设计：`design.md` §3.2

### 阶段检查

- [x] 1.3 阶段 1 检查点
  - 状态：DONE
  - 这一步到底做什么：只检查基础是否站稳，不再扩范围。
  - 做完你能看到什么：可以安全进入解析器和服务端开发。
  - 先依赖什么：1.1、1.2
  - 开始前先看：
    - `requirements.md`
    - `design.md`
    - `tasks.md`
  - 主要改哪里：本阶段全部相关文件
  - 这一步先不做什么：不加新需求。
  - 怎么算完成：
    1. 核实记录里没有遗留的“待确认”会阻塞阶段 2 至 4。
    2. 迁移和契约已合入且现有测试没有新增失败。
  - 怎么验证：
    - 人工走查；`bash scripts/test-db.sh` 针对 `packages/db` 与 `apps/server` 的日历相关测试。
  - 对应需求：`requirements.md` 需求 1、12
  - 对应设计：`design.md` §3.2、§8.2

---

## 阶段 2：iCalendar 读写能力

- [x] 2.1 渲染：日程 `VEVENT`、待办 `VTODO`、附属属性回放
  - 状态：DONE（`bun test apps/server/test/icalendar-parse.test.ts apps/server/test/calendar-feed.test.ts` 通过，订阅输出不变）
  - 这一步到底做什么：在现有渲染基础上，支持输出 `VTODO`，并把某账号保存的附属属性合并回输出，同时抽出与 ICS 订阅共用的转义与折行函数。
  - 做完你能看到什么：同一份 `TimeItem` 能渲染成订阅用的 ICS，也能渲染成带 `VTODO` 与附属属性的 CalDAV 资源，ICS 订阅输出与改动前逐字节一致。
  - 先依赖什么：1.3
  - 开始前先看：
    - `requirements.md` 需求 2、7（7.7）、12（12.1）
    - `design.md` §3.3.4「iCalendar 映射」
    - `apps/server/src/services/icalendar.ts`
  - 主要改哪里：
    - `apps/server/src/services/icalendar.ts`
    - `apps/server/test/calendar-feed.test.ts`（回归）
    - `apps/server/test/icalendar-render.test.ts`（新建）
  - 这一步先不做什么：不做解析；不改 ICS 订阅的任何输出。
  - 怎么算完成：
    1. 现有 `calendar-feed` 测试全部通过，且订阅输出快照不变。
    2. `VTODO` 的 `STATUS`、`DUE`、`COMPLETED` 按设计输出。
    3. 附属属性只在传入时输出，不传入时不出现。
  - 怎么验证：
    - `bun test apps/server/test/calendar-feed.test.ts apps/server/test/icalendar-render.test.ts`（在仓库根目录运行）
  - 对应需求：`requirements.md` 需求 2、7、12
  - 对应设计：`design.md` §3.3.4

- [x] 2.2 解析与时间映射
  - 状态：DONE（`apps/server/src/services/icalendar-parse.ts`，往返与畸形输入测试在 `icalendar-parse.test.ts`）
  - 这一步到底做什么：解析客户端提交的 ICS，得出规范化结构，包含时区换算、全天与带时间互转、被拒绝的属性、被保留的附属属性。
  - 做完你能看到什么：给一段 ICS 能得到“标题、开始、结束、全天、状态、附属属性”，不支持的内容得到明确的拒绝原因。
  - 先依赖什么：2.1
  - 开始前先看：
    - `requirements.md` 需求 3（3.4、3.5、3.6）、4（4.4）、5（5.5）
    - `design.md` §3.3.4「解析（写）」「时间映射」「字段对应」
    - `apps/server/src/services/schedule-service.ts`（正向投影，反向映射要与之互逆）
  - 主要改哪里：
    - `apps/server/src/services/icalendar.ts` 或新增 `apps/server/src/services/icalendar-parse.ts`
    - `apps/server/test/icalendar-parse.test.ts`（新建）
  - 这一步先不做什么：不写入数据库，不调用任何领域服务。
  - 怎么算完成：
    1. 覆盖 UTC、`TZID`、浮动时间、全天、`DTEND` 不含当天、`DURATION`。
    2. `RRULE`、`ATTENDEE`、`ORGANIZER`、同 UID 多组件被拒绝并带原因。
    3. 夏令时切换日和跨日全天的日期不漂移。
    4. 往返测试：`render(parse(render(x))) == render(x)`。
  - 怎么验证：
    - `bun test apps/server/test/icalendar-parse.test.ts`
  - 对应需求：`requirements.md` 需求 3、4、5、非功能需求 2（3）、3（3）
  - 对应设计：`design.md` §3.3.4、§6.3、§6.7

### 阶段检查

- [x] 2.3 阶段 2 检查点
  - 状态：DONE（与 `schedule-service` 投影的“投影、回写、再投影”一致性在任务 4.1 的映射测试里对每种类型再验证）
  - 这一步到底做什么：确认解析与渲染稳定，再让协议层使用它。
  - 做完你能看到什么：渲染和解析互逆，且 ICS 订阅行为没有变化。
  - 先依赖什么：2.1、2.2
  - 开始前先看：
    - `requirements.md`
    - `design.md`
    - `tasks.md`
  - 主要改哪里：本阶段全部相关文件
  - 这一步先不做什么：不加新范围。
  - 怎么算完成：
    1. 全部相关单元测试通过。
    2. 每个可回写类型都有“投影、回写、再投影”一致的用例。
  - 怎么验证：
    - 人工走查；`bun test apps/server/test` 中日历相关文件。
  - 对应需求：`requirements.md` 需求 3、4、12
  - 对应设计：`design.md` §3.3.4、§6.3、§6.7

---

## 阶段 3：同步账号与 CalDAV 只读

- [x] 3.1 同步账号服务与管理接口
  - 状态：DONE（`bash scripts/test-db.sh apps/server/test/calendar-sync-account.integration.test.ts` 通过）
  - 这一步到底做什么：实现账号的创建、列表、修改、轮换、撤销、数量上限，以及能力探测接口，并让订阅与同步地址优先使用公开地址配置。
  - 做完你能看到什么：用会话认证可以管理同步账号，密码只在创建和轮换时返回一次，旧服务端没有这些接口时客户端可探测出来。
  - 先依赖什么：2.3
  - 开始前先看：
    - `requirements.md` 需求 1、8（8.2）、12（12.5）
    - `design.md` §3.3.1「同步账号管理接口」、§3.3.6
    - `apps/server/src/services/calendar-feed-service.ts`、`apps/server/src/routes/calendar-feed.ts`（同风格）
    - `apps/server/src/routes/calendar-feed.ts`（`publicOrigin`）
  - 主要改哪里：
    - `apps/server/src/services/calendar-sync-account-service.ts`（新建）
    - `apps/server/src/routes/calendar-sync-accounts.ts`（新建）
    - `apps/server/src/app-service.ts`、`apps/server/src/main.ts`（装配）
    - `apps/server/test/calendar-sync-account.integration.test.ts`（新建）
  - 这一步先不做什么：不实现任何 CalDAV 协议。
  - 怎么算完成：
    1. 密码只存哈希；创建和轮换响应含明文，其余接口不含。
    2. 第 21 个账号被拒绝；轮换和撤销后旧密码立即失效。
    3. 同步地址使用 `publicOrigin`；ICS 订阅的创建结果与改动前一致。
    4. `insecureTransport` 在公网 `http` 地址上为 `true`。
  - 怎么验证：
    - `bash scripts/test-db.sh apps/server/test/calendar-sync-account.integration.test.ts`
    - `bash scripts/test-db.sh apps/server/test/calendar-feed.integration.test.ts`（回归）
  - 对应需求：`requirements.md` 需求 1、8、12
  - 对应设计：`design.md` §3.3.1、§3.3.6、§4.2

- [x] 3.2 CalDAV 认证与限流
  - 状态：DONE（`bun test apps/server/test/caldav-auth.test.ts` 通过）
  - 这一步到底做什么：实现 Basic 认证、常量时间比对、等耗时失败、按账号和按来源的限流、日志脱敏。
  - 做完你能看到什么：任何 CalDAV 请求都先过这一关，失败响应不泄露账号是否存在。
  - 先依赖什么：3.1
  - 开始前先看：
    - `requirements.md` 需求 8
    - `design.md` §3.3.6、§6.6
  - 主要改哪里：
    - `apps/server/src/services/caldav-auth.ts`（新建）
    - `apps/server/test/caldav-auth.test.ts`（新建）
  - 这一步先不做什么：不处理 XML、不读条目。
  - 怎么算完成：
    1. 无效用户名、无效密码、已撤销账号响应一致。
    2. 失败限流与成功限流分开计数，返回 `429` 与 `Retry-After`。
    3. 日志与错误里不出现 `Authorization` 头内容。
  - 怎么验证：
    - `bun test apps/server/test/caldav-auth.test.ts`
  - 对应需求：`requirements.md` 需求 8
  - 对应设计：`design.md` §3.3.6、§6.6

- [x] 3.3 CalDAV 发现与 `PROPFIND`
  - 状态：DONE（`caldav-read.integration.test.ts` 的发现用例通过）
  - 这一步到底做什么：实现 `/.well-known/caldav`、根、主体、日历主目录、集合的发现与 `PROPFIND`，包括 `OPTIONS` 响应头和权限集合。
  - 做完你能看到什么：用 `curl` 或日历应用能走完“发现、列出集合”，可写开关会反映为权限。
  - 先依赖什么：3.2
  - 开始前先看：
    - `requirements.md` 需求 2（2.1、2.2、2.7）
    - `design.md` §2.3.1、§3.3.2「CalDAV 端点」
  - 主要改哪里：
    - `apps/server/src/routes/caldav.ts`（新建）
    - `apps/server/src/services/caldav-service.ts`（新建，协议无关部分）
    - `apps/server/src/main.ts`（在 `/calendar/feed/` 之后、`OPTIONS` 之前挂载）
    - `apps/server/test/caldav-discovery.test.ts`（新建）
  - 这一步先不做什么：不实现 `REPORT`、`GET`、`PUT`、`DELETE`。
  - 怎么算完成：
    1. `OPTIONS` 返回 `DAV: 1, calendar-access`，`Allow` 只含已实现方法。
    2. 启用待办集合时才出现 `tasks/`，支持的组件类型对应变化。
    3. 账号 ID 与凭据不一致时返回 `404`。
    4. 不支持的方法返回 `405` 或 `403`，不抛出未处理异常。
  - 怎么验证：
    - `bun test apps/server/test/caldav-discovery.test.ts`
    - 本机 `curl -X PROPFIND` 手工走一遍（不涉及远端 computer）。
  - 对应需求：`requirements.md` 需求 2
  - 对应设计：`design.md` §2.3.1、§3.3.2

- [x] 3.4 `REPORT`、`GET`、ETag 与 CTag
  - 状态：DONE（`bash scripts/test-db.sh apps/server/test/caldav-read.integration.test.ts` 9 项通过）
  - 这一步到底做什么：实现 `calendar-query`、`calendar-multiget`、单资源 `GET`，ETag、CTag，窗口与 1000 条上限，以及同账号 5 秒窗口复用。
  - 做完你能看到什么：日历应用能列出窗口内所有可见条目，内容没变就不会重复下载。
  - 先依赖什么：3.3
  - 开始前先看：
    - `requirements.md` 需求 2（2.3 至 2.8）、非功能需求 1、2
    - `design.md` §3.3.4、§3.3.5
    - `apps/server/src/services/calendar-feed-service.ts`（窗口与收集方式）
  - 主要改哪里：
    - `apps/server/src/routes/caldav.ts`
    - `apps/server/src/services/caldav-service.ts`
    - `apps/server/test/caldav-report.integration.test.ts`（新建）
  - 这一步先不做什么：不实现 `PUT`、`DELETE`、`sync-collection`。
  - 怎么算完成：
    1. 条目 UID 与同时刻 ICS 订阅里同一条目相同。
    2. 外部日历事件、`group_task` 永不出现。
    3. 条目不变则 ETag 不变，任一条目变化则 CTag 变化。
    4. 超过 1000 个条目时带 `X-OutcomeGo-Truncated: true`。
    5. 某来源失败只让该来源缺失。
  - 怎么验证：
    - `bash scripts/test-db.sh apps/server/test/caldav-report.integration.test.ts`
  - 对应需求：`requirements.md` 需求 2、非功能需求 1、2
  - 对应设计：`design.md` §3.3.4、§3.3.5

### 阶段检查

- [ ] 3.5 阶段 3 检查点
  - 状态：IN_REVIEW（协议级自动化测试已通过；真实客户端（Apple 日历、DAVx5）添加账号需要所有者的设备，合并到任务 6.1 一并验收）
  - 这一步到底做什么：确认只读同步已经能在真实客户端里用，再开放写入。
  - 做完你能看到什么：在 Apple 日历或 DAVx5 里添加账号，能看到条目、按预期刷新。
  - 先依赖什么：3.1、3.2、3.3、3.4
  - 开始前先看：
    - `requirements.md`
    - `design.md`
    - `tasks.md`
  - 主要改哪里：本阶段全部相关文件；验收记录放 `docs/`
  - 这一步先不做什么：不开放写入，不加新范围。
  - 怎么算完成：
    1. 至少一个真实客户端完成添加账号和只读同步，并留下记录。
    2. 现有 ICS 订阅测试保持通过。
  - 怎么验证：
    - 人工走查；在本机启动服务端（`scripts/dev/debug.sh up` 只启动服务端与 worker），用真实客户端添加账号。
  - 对应需求：`requirements.md` 需求 2、8、12
  - 对应设计：`design.md` §2.3.1、§3.3.2、§3.3.5

---

## 阶段 4：回写

- [x] 4.1 回写映射表、改时间与改标题
  - 状态：DONE（`bash scripts/test-db.sh apps/server/test/calendar-write-back.integration.test.ts` 通过）
  - 这一步到底做什么：实现映射表和字段差异计算，把改时间、改标题落到既有写入路径，写入审计事件，区分接受、忽略、拒绝。
  - 做完你能看到什么：在日历里拖动待办或单次安排，OutcomeGo 里的时间随之变化；拖动 bot 任务只在允许状态下生效；目标标题被忽略。
  - 先依赖什么：3.5
  - 开始前先看：
    - `requirements.md` 需求 3、4、7（7.3、7.4）
    - `design.md` §2.3.2、§3.3.3、§4.2、§6.1、§6.4
    - `docs/20261210-回写入口核实结论.md`（任务 1.1 产出）
  - 主要改哪里：
    - `apps/server/src/services/calendar-write-back.ts`（新建）
    - `apps/server/src/services/caldav-service.ts`、`apps/server/src/routes/caldav.ts`（`PUT` 分支）
    - `apps/server/src/services/outcome-schedule-service.ts`（仅在需要放行 `calendar_sync` 来源时）
    - `apps/server/test/calendar-write-back.integration.test.ts`（新建）
  - 这一步先不做什么：不做新建、删除、完成；不做附属属性保存。
  - 怎么算完成：
    1. 映射表每一行都有测试：可改、忽略、拒绝、状态不允许各一条。
    2. 回写走既有写入路径，副作用与界面改期一致（重新入队、放行尝试、关闭错过计划决策）。
    3. 部分接受时响应不带 `ETag`；被忽略的字段数据库无变化。
    4. `outcome.schedule.changed` 事件带 `calendar_sync` 来源和账号名称。
  - 怎么验证：
    - `bash scripts/test-db.sh apps/server/test/calendar-write-back.integration.test.ts`
  - 对应需求：`requirements.md` 需求 3、4、7
  - 对应设计：`design.md` §2.3.2、§3.3.3、§6.1、§6.4

- [x] 4.2 新建事件
  - 状态：DONE（`bash scripts/test-db.sh apps/server/test/calendar-write-back.integration.test.ts` 通过）
  - 这一步到底做什么：处理 `UID` 不存在的 `PUT`，创建所有者自己的待办，记录客户端 UID 与资源的对应关系，保证幂等。
  - 做完你能看到什么：在日历里新建事件，OutcomeGo 里出现待办，之后读取沿用客户端的 UID 和路径；重复提交不会重复创建。
  - 先依赖什么：4.1
  - 开始前先看：
    - `requirements.md` 需求 5
    - `design.md` §2.3.3、§3.2.2、§6.2
  - 主要改哪里：
    - `apps/server/src/services/calendar-write-back.ts`
    - `apps/server/src/services/caldav-service.ts`
    - `apps/server/test/calendar-create.integration.test.ts`（新建）
  - 这一步先不做什么：不创建目标、bot 任务、例程、单次安排。
  - 怎么算完成：
    1. 新建只产生待办，且不触发任何 bot 回合（断言没有新的运行或队列）。
    2. 相同 UID 重试不重复创建。
    3. 含 `RRULE`、`ATTENDEE`、`ORGANIZER` 时返回 `403` 且无任何记录。
    4. 账号条目类型不含待办时拒绝新建。
  - 怎么验证：
    - `bash scripts/test-db.sh apps/server/test/calendar-create.integration.test.ts`
  - 对应需求：`requirements.md` 需求 5
  - 对应设计：`design.md` §2.3.3、§3.2.2、§6.2

- [x] 4.3 删除与完成
  - 状态：DONE（`bash scripts/test-db.sh apps/server/test/calendar-write-back.integration.test.ts` 通过）
  - 这一步到底做什么：实现 `DELETE` 的取消、清除截止日、拒绝，以及待办集合里 `VTODO` 的完成。
  - 做完你能看到什么：在日历里删除待办，OutcomeGo 里被取消且可恢复；在待办集合里勾选完成，OutcomeGo 里待办被完成；不允许的类型被拒绝并在下次同步恢复。
  - 先依赖什么：4.1
  - 开始前先看：
    - `requirements.md` 需求 6
    - `design.md` §2.3.4、§3.3.3、§6.4
  - 主要改哪里：
    - `apps/server/src/services/calendar-write-back.ts`
    - `apps/server/src/routes/caldav.ts`（`DELETE` 分支）
    - `apps/server/test/calendar-delete-complete.integration.test.ts`（新建）
  - 这一步先不做什么：不做“取消完成”（改回未完成被忽略）。
  - 怎么算完成：
    1. 待办与单次安排取消，目标只清除截止日，其余类型 `403`。
    2. 取消的待办能用既有的恢复动作恢复。
    3. 完成状态只对所有者待办生效，其余类型忽略并省略 `ETag`。
    4. 每次成功写入审计事件，含账号与资源标识，不含密码和请求体。
  - 怎么验证：
    - `bash scripts/test-db.sh apps/server/test/calendar-delete-complete.integration.test.ts`
  - 对应需求：`requirements.md` 需求 6、8（8.8）
  - 对应设计：`design.md` §2.3.4、§3.3.3、§6.4

- [x] 4.4 冲突、并发、附属属性与清理
  - 状态：DONE（并发、附属属性隔离、撤销清理、往返不变、残留行清理均在 `calendar-write-back.integration.test.ts`，未另建 `calendar-conflict.integration.test.ts`；残留清理为 `CalendarSyncAccountService.pruneResources`，每 6 小时随资源清理定时器运行）
  - 这一步到底做什么：实现 `If-Match`、行锁串行化、客户端附属属性保存与隔离，以及残留资源行的后台清理。
  - 做完你能看到什么：两个客户端同时改同一条目只有一个成功；日历里添加的提醒和备注不会丢，也不会泄露到别处。
  - 先依赖什么：4.2、4.3
  - 开始前先看：
    - `requirements.md` 需求 7、8（8.5）
    - `design.md` §2.3.5、§3.2.2、§6.3、§6.5
  - 主要改哪里：
    - `apps/server/src/services/caldav-service.ts`
    - `apps/server/src/services/calendar-sync-account-service.ts`（撤销时删除附属属性）
    - `apps/server/src/services/`（清理任务，沿用现有后台任务的注册方式）
    - `apps/server/test/calendar-conflict.integration.test.ts`（新建）
  - 这一步先不做什么：不做 `sync-collection`。
  - 怎么算完成：
    1. 同一 ETag 并发写入只有一个成功，另一个 `412`。
    2. 附属属性只出现在提交它的账号的读取里；其他账号、ICS 订阅、领域记录、事件载荷里都没有。
    3. 账号撤销后附属属性被删除；残留行被清理。
    4. 读写往返不产生改动、不产生事件，ETag 不变。
  - 怎么验证：
    - `bash scripts/test-db.sh apps/server/test/calendar-conflict.integration.test.ts`
  - 对应需求：`requirements.md` 需求 7、8
  - 对应设计：`design.md` §2.3.5、§3.2.2、§6.3、§6.5

### 阶段检查

- [ ] 4.5 阶段 4 检查点
  - 状态：IN_REVIEW（服务端自动化测试全部通过；Apple 日历 / DAVx5 真实客户端走查需要所有者的设备，合并到任务 6.1 验收）
  - 这一步到底做什么：用真实客户端把整条回写链路走通，再进入客户端开发。
  - 做完你能看到什么：Apple 日历（或 DAVx5）里改时间、改标题、新建、删除、完成，都能在 OutcomeGo 里看到预期结果。
  - 先依赖什么：4.1、4.2、4.3、4.4
  - 开始前先看：
    - `requirements.md`
    - `design.md`
    - `tasks.md`
  - 主要改哪里：本阶段全部相关文件；验收记录放 `docs/`
  - 这一步先不做什么：不加新范围。
  - 怎么算完成：
    1. 成功定义里前三条在真实客户端上都已验证并记录。
    2. 被忽略和被拒绝的改动在下次同步后被恢复。
  - 怎么验证：
    - 人工走查；真实客户端按 `design.md` §7.3 的步骤逐项执行。
  - 对应需求：`requirements.md` 需求 3 至 8
  - 对应设计：`design.md` §2.3.2 至 §2.3.5、§6

---

## 阶段 5：客户端管理界面

- [x] 5.1 桌面端同步账号管理
  - 状态：DONE（`bun test apps/desktop/test/calendar-sync-accounts.test.ts` 与 `bun run typecheck` 通过；设置页人工走查随 6.1 一并进行；新增 `calendar-sync-accounts.tsx`、`calendar-sync-model.ts`、`client/calendar-sync-api.ts`。界面布局已被任务 5.5 取代：`calendar-sync-accounts.tsx` 改名为 `calendar-connections.tsx`，订阅与同步账号合并为一个表单和列表）
  - 这一步到底做什么：在桌面端日历设置里增加同步账号区。
  - 做完你能看到什么：能创建、查看、修改可写开关、轮换、撤销同步账号，创建结果一次性显示并可复制。
  - 先依赖什么：3.1
  - 开始前先看：
    - `requirements.md` 需求 9
    - `design.md` §3.4「桌面端」、§3.3.3（回写说明文案）
    - `apps/desktop/src/renderer/components/outcomego/settings/calendar-settings.tsx`
  - 主要改哪里：
    - `apps/desktop/src/renderer/components/outcomego/settings/calendar-settings.tsx`
    - `apps/desktop/src/renderer/client/outcomego-api.ts`
    - 桌面端中英文资源文件
    - `apps/desktop/test/`（组件或逻辑测试，风格参照 `outcome-calendar.test.ts`）
  - 这一步先不做什么：不改外部日历叠加的选择逻辑和 `localStorage` 存储。
  - 怎么算完成：
    1. 创建结果只在组件状态里，刷新后不再出现。
    2. 轮换和撤销有二次确认。
    3. 开启回写时有说明；公开地址未配置时有提示。
    4. 新增文案有中英文。
  - 怎么验证：
    - 桌面端测试命令（参照 `apps/desktop` 现有脚本）；人工走查设置页。
  - 对应需求：`requirements.md` 需求 9
  - 对应设计：`design.md` §3.4

- [x] 5.2 Android 订阅与同步账号管理
  - 状态：DONE（`bash scripts/android/package-debug.sh --test` 通过，新增 `CalendarSettingsTest` 8 项；APK `apps/android/app/build/outputs/apk/debug/androidApp-debug.apk`，SHA-256 `9925e3dbd7ac34b780b293fca7dcb5d92dc38345564115bebd1c70506d67e7af`；新增 `CalendarSettings.kt`，入口接入 `SettingsScreens.kt`/`OutcomeGoApp.kt`/`AppViewModel.kt`；真机验收由所有者安排，合并到 6.1。“只读订阅”“同步账号”两区的布局已被任务 5.5 取代）
  - 这一步到底做什么：在 Android 设置里新增“日历”页，管理 ICS 订阅与同步账号。
  - 做完你能看到什么：手机上能创建、复制、分享、轮换、撤销订阅和同步账号，旧服务端上入口自动隐藏。
  - 先依赖什么：3.1
  - 开始前先看：
    - `requirements.md` 需求 10、12（12.3、12.4）
    - `design.md` §3.5「Android」
    - `apps/android/app/src/main/kotlin/com/outcomego/features/SettingsScreens.kt`、`FeatureContracts.kt`、`LiveFeatureGateway.kt`
  - 主要改哪里：
    - `apps/android/app/src/main/kotlin/com/outcomego/features/SettingsScreens.kt`
    - `apps/android/app/src/main/kotlin/com/outcomego/features/FeatureContracts.kt`
    - `apps/android/app/src/main/kotlin/com/outcomego/features/LiveFeatureGateway.kt`
    - `apps/android/app/src/test/kotlin/com/outcomego/features/`（响应解析与降级判定）
  - 这一步先不做什么：不做外部日历叠加选择；不把地址或密码写入本地存储或日志。
  - 怎么算完成：
    1. 能力探测按“能力接口、订阅接口”的顺序判定，404 时正确降级。
    2. 创建结果离开页面即清除；有防截屏缓存处理。
    3. 错误时保留已填内容并显示可理解的原因。
    4. 中英文文案齐全，风格沿用现有设置页。
  - 怎么验证：
    - JVM 单元测试；用 `bash scripts/android/package-debug.sh` 打包并报告 APK 路径与 SHA-256；真机验收由所有者安排（`scripts/android/run-xiaomi.sh` 是单独动作）。
  - 对应需求：`requirements.md` 需求 10、12
  - 对应设计：`design.md` §3.5

- [ ] 5.3 iOS 订阅与同步账号管理
  - 状态：IN_REVIEW（`swift test -c release --filter CalendarSettingsTests` 9 项通过；`CalendarSettingsView.swift` 单文件类型检查通过，`check-native-config.py` 通过。整包 xcodebuild 因本机缺少 Metal Toolchain 无法完成，UI 测试与真机验收尚未执行，合并到 6.1；`Tests/UITests` 的创建与降级用例待补。两区布局已被任务 5.5 取代）
  - 这一步到底做什么：在 iOS 设置里新增“日历”页，功能与 Android 对齐，并支持把订阅一键交给系统日历。
  - 做完你能看到什么：能创建订阅并点“添加到日历”，能创建同步账号并看到系统里添加 CalDAV 账户的步骤。
  - 先依赖什么：3.1
  - 开始前先看：
    - `requirements.md` 需求 11、12（12.3、12.4）
    - `design.md` §3.6「iOS」
    - `apps/ios/Sources/App/SettingsView.swift`、`AppStore.swift`
  - 主要改哪里：
    - `apps/ios/Sources/App/CalendarSettingsView.swift`（新建）
    - `apps/ios/Sources/App/SettingsView.swift`
    - `apps/ios/Sources/Core/`（模型与请求）
    - `apps/ios/Sources/Localizable.xcstrings`
    - `apps/ios/Tests/`（单元与 UI 测试）
  - 这一步先不做什么：不做 `.mobileconfig` 一键配置；不把地址或密码写入 `@AppStorage` 或日志。
  - 怎么算完成：
    1. “添加到日历”使用 `webcal://` 并保留复制地址。
    2. 降级判定与 Android 一致。
    3. 创建结果离开页面即清除。
    4. 文案中英文齐全，关键控件有无障碍标识，UI 测试覆盖创建与降级。
  - 怎么验证：
    - 本机 Xcode 单元测试与 UI 测试；真机验收。
  - 对应需求：`requirements.md` 需求 11、12
  - 对应设计：`design.md` §3.6

- [x] 5.5 三端合并订阅与同步账号界面
  - 状态：DONE（2026 年 12 月 15 日；`bun test apps/desktop/test/calendar-connections.test.tsx apps/desktop/test/calendar-sync-accounts.test.ts apps/desktop/test/i18n-catalog.test.ts`（新增 `calendar-connections.test.tsx` 6 项交互测试，覆盖合并列表、两种创建请求、按类型轮换与撤销、旧服务端降级）、桌面端全量 `bun run test`（1699 项通过）、`bun run typecheck`、`bun run check:architecture` 通过；iOS `swift test -c release --filter CalendarSettingsTests` 11 项通过，`CalendarSettingsView.swift` 单文件类型检查通过（退出码 0、无警告），`check-native-config.py` 通过；Android `bash scripts/android/package-debug.sh --test` 通过，`CalendarSettingsTest` 10 项通过，APK `apps/android/app/build/outputs/apk/debug/androidApp-debug.apk`，SHA-256 `e1ce3210696e7497bb0db47fb7676e83108ba4eba290cfda1150b240116f4e89`。设置页与弹层的人工走查、iOS UI 测试与真机验收随 6.1 进行）
  - 这一步到底做什么：把三端“创建 ICS 订阅”和“创建同步账号”两个独立表单合并成一个“创建连接”表单，把两个列表合并成一个列表；创建时选连接方式，条目类型和“包含 OutcomeGo 链接”两种方式共用。服务端接口和数据表不变。
  - 做完你能看到什么：桌面端“日历订阅”弹窗里只有一个创建表单和一个列表，列表每条标明 ICS 或 CalDAV；同步账号的条目类型多出“跟进时间”“例程”，表单多出“包含 OutcomeGo 链接”（此前只有订阅有，与需求 1.2 不符）；iOS、Android 的“日历”页同样是一个列表加“新建连接”，弹层里选连接方式；旧服务端上不显示连接方式，只创建订阅链接。
  - 先依赖什么：5.1、5.2、5.3
  - 开始前先看：
    - `requirements.md` 需求 1.2、9.7、9.8、10.9、11.1
    - `design.md` §3.4、§3.5、§3.6
    - `apps/desktop/src/renderer/components/outcomego/settings/calendar-settings.tsx`
    - `apps/ios/Sources/App/CalendarSettingsView.swift`
    - `apps/android/app/src/main/kotlin/com/outcomego/features/CalendarSettings.kt`
  - 主要改哪里：
    - `apps/desktop/src/renderer/components/outcomego/settings/calendar-connections.tsx`（由 `calendar-sync-accounts.tsx` 改名并合并）、`calendar-settings.tsx`、`calendar-sync-model.ts`
    - `apps/desktop/src/renderer/components/outcomego/outcomes/calendar/calendar-subscriptions-dialog.tsx`（说明文字）
    - `apps/desktop/src/renderer/lib/i18n-catalog.ts`
    - `apps/ios/Sources/App/CalendarSettingsView.swift`、`Sources/Core/CalendarSettings.swift`、`Sources/Localizable.xcstrings`
    - `apps/android/app/src/main/kotlin/com/outcomego/features/CalendarSettings.kt`、`FeatureContracts.kt`、`LiveFeatureGateway.kt`
    - 三端对应的单元测试
  - 这一步先不做什么：不合并服务端接口和数据表；不改 CalDAV 回写范围；不加新的条目类型。
  - 怎么算完成：
    1. 三端都是一个列表加一个创建入口，每条标明类型；创建时先选连接方式，旧服务端上不出现连接方式。
    2. 两种连接方式的条目类型可选范围相同，“包含 OutcomeGo 链接”两种方式都能选，且随请求发给服务端。
    3. 待办集合与回写开关只在选同步账号时出现；轮换、撤销仍按类型使用各自的二次确认文案；创建结果仍只放内存。
    4. 新增和改动的文案中英文齐全，旧文案不再残留。
  - 怎么验证：
    - 桌面端：`bun test apps/desktop/test/calendar-connections.test.tsx apps/desktop/test/calendar-sync-accounts.test.ts`、`bun run typecheck`、`bun run check:architecture`。
    - iOS：`swift test -c release --filter CalendarSettingsTests`（`DEVELOPER_DIR` 指向 Xcode）、视图单文件类型检查、`python3 apps/ios/scripts/check-native-config.py`。
    - Android：`bash scripts/android/package-debug.sh --test`，报告 APK 路径与 SHA-256。
    - 人工走查三端的创建与列表；旧服务端组合随 6.1。
  - 对应需求：`requirements.md` 需求 1.2、9、10、11
  - 对应设计：`design.md` §3.4、§3.5、§3.6

### 阶段检查

- [ ] 5.4 阶段 5 检查点
  - 状态：IN_REVIEW（三端代码与单元测试已完成；互相可见与新旧服务端组合需要真机，合并到 6.1）
  - 这一步到底做什么：确认三端管理界面行为一致。
  - 做完你能看到什么：同一服务端上，三端都能管理同一批订阅和账号，互相可见。
  - 先依赖什么：5.1、5.2、5.3、5.5
  - 开始前先看：
    - `requirements.md`
    - `design.md`
    - `tasks.md`
  - 主要改哪里：本阶段全部相关文件
  - 这一步先不做什么：不加新范围。
  - 怎么算完成：
    1. 三端互相能看到彼此创建的订阅和账号，撤销后立即反映。
    2. 新版客户端连旧服务端、旧版客户端连新服务端都没有异常。
  - 怎么验证：
    - 人工走查；新旧组合手工验证。
  - 对应需求：`requirements.md` 需求 9、10、11、12
  - 对应设计：`design.md` §3.4、§3.5、§3.6

---

## 阶段 6：收尾与验收

- [ ] 6.1 真实客户端验收与记录
  - 状态：TODO
  - 这一步到底做什么：按 `design.md` §7.3 在 Apple 日历（macOS 或 iOS）、Thunderbird、Android 的 DAVx5 上完整验收，并记录差异。
  - 做完你能看到什么：一份验收记录，写清每个客户端能做什么、不能做什么，以及需要在文案里说明的差异。
  - 先依赖什么：4.5、5.4
  - 开始前先看：
    - `requirements.md` 成功定义
    - `design.md` §7.3、§8.1
  - 主要改哪里：
    - `docs/20261210-真实客户端验收记录.md`（新建，日期按实际执行日调整）
  - 这一步先不做什么：不为迁就某个客户端而扩大回写范围；有需要的先写进记录再决定。
  - 怎么算完成：
    1. 三个客户端的结果都已记录。
    2. 若发现必须有 `sync-collection` 才能用的客户端，已记录并另提后续任务。
  - 怎么验证：
    - 按验收记录逐项复核。
  - 对应需求：`requirements.md` 需求 2 至 8、成功定义
  - 对应设计：`design.md` §7.3、§8.1、§8.2

- [x] 6.2 修订 004.10 与补文档
  - 状态：DONE（004.10 的 `README.md`、`requirements.md` 已修订并链接本规格；部署与使用说明见 `docs/20261210-部署与使用说明.md` 与 `docs/configuration/remote-access.md` 的 “Calendar apps” 一节）
  - 这一步到底做什么：按需求 12.2 更新 004.10 里的相关描述，补充部署说明和用户说明。
  - 做完你能看到什么：004.10 不再写“移动端不管理订阅”和“订阅只读”这类与现状冲突的话，并指向本规格；部署文档写明反向代理需要透传 WebDAV 方法。
  - 先依赖什么：6.1
  - 开始前先看：
    - `requirements.md` 需求 12
    - `specs/004.10-任务全景视图/requirements.md`（范围说明、C11）
    - `specs/004.10-任务全景视图/design.md`（§5.8）
  - 主要改哪里：
    - `specs/004.10-任务全景视图/requirements.md`、`design.md`、`README.md`
    - 部署或使用说明（位置按现有文档约定，带日期的中文文件名）
  - 这一步先不做什么：不改 C12 外部日历只读的边界。
  - 怎么算完成：
    1. 004.10 中相关描述已更新并链接到本规格。
    2. 文档里写明了 Google 日历不能添加第三方 CalDAV 源，以及订阅与同步账号的区别。
  - 怎么验证：
    - 人工走查文档。
  - 对应需求：`requirements.md` 需求 12
  - 对应设计：`design.md` §8.1

### 最终检查

- [ ] 6.3 最终检查点
  - 状态：IN_REVIEW（自动化部分已完成：服务端 CalDAV/写回/订阅/迁移相关 73 项测试通过，服务端与 contracts 类型检查通过，桌面端测试与 typecheck 通过，Android `--test` 通过，iOS Core 测试通过。**未完成**：6.1 真实客户端验收（Apple 日历、Thunderbird、DAVx5）、iOS UI 测试与整包构建（本机缺 Metal Toolchain）、三端真机走查与新旧服务端组合验证；这些需要所有者的设备，完成前本规格不能标 DONE）
  - 这一步到底做什么：确认本规格达到交付标准，而不是“差一点以后再说”。
  - 做完你能看到什么：需求、设计、任务、验证证据能一一对上。
  - 先依赖什么：6.2
  - 开始前先看：
    - `requirements.md`
    - `design.md`
    - `tasks.md`
    - `docs/`
  - 主要改哪里：当前 Spec 全部文件
  - 这一步先不做什么：不再追加新需求。
  - 怎么算完成：
    1. 每个需求都能追踪到任务、设计章节和验证证据。
    2. 风险、延期项、取消项已写清楚。
    3. 现有 ICS 订阅与外部日历叠加相关测试全部通过。
  - 怎么验证：
    - 按 Spec 验收清单逐项核对；`bash scripts/test-db.sh` 运行相关工作区测试。
  - 对应需求：`requirements.md` 全部需求
  - 对应设计：`design.md` 全文

---

## 追踪总表

| 需求 | 主要任务 | 设计章节 |
| --- | --- | --- |
| 需求 1 | 1.2、3.1、5.5 | §3.2.1、§3.3.1、§3.3.6 |
| 需求 2 | 2.1、3.3、3.4 | §2.3.1、§3.3.2、§3.3.4、§3.3.5 |
| 需求 3 | 2.2、4.1 | §2.3.2、§3.3.3、§3.3.4 |
| 需求 4 | 2.2、4.1 | §3.3.3、§3.3.4 |
| 需求 5 | 2.2、4.2 | §2.3.3、§3.2.2 |
| 需求 6 | 4.3 | §2.3.4、§3.3.3 |
| 需求 7 | 4.1、4.4 | §2.3.5、§3.3.5、§6 |
| 需求 8 | 3.2、4.3、4.4 | §3.3.6、§6.6 |
| 需求 9 | 5.1、5.5 | §3.4 |
| 需求 10 | 5.2、5.5 | §3.5 |
| 需求 11 | 5.3、5.5 | §3.6 |
| 需求 12 | 3.1、5.2、5.3、6.2 | §3.3.1、§8.1 |
