# 设计文档 - 日历双向同步与移动端订阅管理

状态：Draft

## 1. 概述

### 1.1 目标

- 在服务端新增一套 **CalDAV 子集**（RFC 4791 核心，加 RFC 6764 的 `/.well-known/caldav`），让标准日历应用读写 OutcomeGo 的安排。
- 回写**复用 OutcomeGo 现有写入路径**（改期、截止日、待办动作），不新增旁路，不绕过任何既有校验和副作用。
- 第三方日历**永远不能触发 bot 执行**：新建事件只会成为所有者自己的待办。
- 同步账号与现有 ICS 订阅并存，互不影响；订阅与同步账号的管理扩展到 Android 和 iOS。

### 1.2 覆盖需求

- `requirements.md` 需求 1：同步账号管理
- `requirements.md` 需求 2：CalDAV 发现与只读同步
- `requirements.md` 需求 3、4、5、6：改时间、改标题、新建、删除与完成
- `requirements.md` 需求 7：冲突、一致性与防回环
- `requirements.md` 需求 8：安全与隐私
- `requirements.md` 需求 9、10、11：桌面端、Android、iOS 管理
- `requirements.md` 需求 12：兼容与对 004.10 的修订

### 1.3 技术约束

- 后端：`apps/server`（Bun，TypeScript），与现有 `calendar-feed`、`icalendar` 同层；契约放 `packages/contracts/src/task-overview.ts`。
- 数据存储：PostgreSQL，经 Prisma；迁移放 `packages/db/prisma/migrations/<时间戳>_add_calendar_sync/`，只加表和索引。
- 认证：CalDAV 路径用 HTTP Basic（同步账号凭据），不使用会话 Cookie；管理接口沿用现有会话认证（`authMode`）。
- 客户端：桌面端 Electron renderer（React），Android（Kotlin，`apps/android`），iOS（SwiftUI，`apps/ios`）。
- 外部依赖：无第三方日历服务；需要新增 XML 与 iCalendar 解析，任务 1.1 决定自写（当前 `apps/server/package.json` 没有此类依赖，请求形态固定且小）。
- 部署：改动在 `apps/server`、`packages/db`、`packages/contracts`、三端客户端。`packages/contracts` 会被远端 computer 镜像复制，但本规格只新增类型，不改变 computer 行为，不要求重建 computer；如实现中改变了共享运行时逻辑，再按 `AGENTS.md` 的远端调试流程处理。

## 2. 架构

### 2.1 系统结构

```
日历应用（Apple 日历 / Thunderbird / DAVx5）
        │  HTTPS + Basic 认证，PROPFIND / REPORT / GET / PUT / DELETE
        ▼
 main.ts 公共路由  /.well-known/caldav、/caldav/**   （先于 /api，不经会话认证）
        ▼
 CalDavRoutes ──► CalDavAuth（同步账号校验、限流）
        ▼
 CalDavService
   ├─ 读：ScheduleService.collect  →  renderCalendarComponent（VEVENT / VTODO）  → ETag / CTag
   └─ 写：parseCalendarComponent  →  CalendarWriteBack（映射表）
                                         ├─ OutcomeScheduleService.setWorkItemSchedule / setOutcomeDue
                                         ├─ OutcomeService.act（complete / cancel / restore …）
                                         ├─ OutcomeService.create（新建待办）
                                         └─ OutcomeService.update（标题与时间）
        ▼
 PostgreSQL：CalendarSyncAccount、CalendarSyncResource、现有 Outcome / WorkItem 表
```

管理面：

```
桌面 / Android / iOS ──► /api/calendar/feeds        （现有，ICS 订阅）
                     └─► /api/calendar/sync-accounts （新增，同步账号）
```

### 2.2 模块职责

| 模块 | 职责 | 输入 | 输出 |
| --- | --- | --- | --- |
| `routes/caldav.ts` | 识别 CalDAV 路径、方法分发、XML 请求读取与多状态响应 | HTTP 请求 | HTTP 响应 |
| `services/caldav-auth.ts` | 解析 Basic 凭据、哈希比对、限流、等耗时失败 | `Authorization` 头 | 同步账号或 401/429 |
| `services/caldav-service.ts` | 发现属性、集合与资源读取、ETag 与 CTag、写入编排 | 账号、路径、请求体 | 资源列表、写入结果 |
| `services/calendar-sync-account-service.ts` | 账号创建、列表、轮换、撤销、设置修改 | 所有者、输入 | 账号视图、一次性凭据 |
| `services/icalendar.ts`（扩展） | 在现有渲染基础上增加 `VTODO` 渲染、解析、客户端附属属性回放 | `TimeItem`、ICS 文本 | ICS 文本、规范化结构 |
| `services/calendar-write-back.ts` | 回写映射表、字段差异计算、调用既有写入路径、审计事件 | 当前 `TimeItem`、规范化结构 | 写入结果、被忽略字段 |
| `routes/calendar-sync-accounts.ts` | 管理接口 | 会话请求 | JSON |
| 桌面、Android、iOS 设置页 | 管理 UI | 管理接口 | 界面 |

### 2.3 关键流程

#### 2.3.1 添加账号与首次读取

1. 所有者在任一客户端创建同步账号，得到服务地址、用户名、密码（一次性）。
2. 日历应用访问 `/.well-known/caldav`，被重定向到 `/caldav/`。
3. 应用用 Basic 认证对 `/caldav/` 做 `PROPFIND`，发现主体 `/caldav/principals/<账号 ID>/` 和日历主目录 `/caldav/calendars/<账号 ID>/`。
4. 应用列出主目录，得到日程集合 `events/`，以及启用时的待办集合 `tasks/`。
5. 应用对集合执行 `REPORT calendar-query`，取得窗口内条目和 ETag，之后用 CTag 判断是否需要重新拉取。

#### 2.3.2 改时间

1. 应用 `PUT /caldav/calendars/<账号 ID>/events/<资源名>.ics`，带 `If-Match: <ETag>`。
2. 服务端校验账号可写，解析 ICS，读取该资源当前的 `TimeItem`。
3. 比较提交与当前的 `start`、`end`、`allDay`，得到变化字段；按 §3.3.3 查映射表，不可改的变化记入“忽略”。
4. 在一个事务里调用既有写入路径（`setWorkItemSchedule`、`setOutcomeDue`、待办更新），写入 `outcome.schedule.changed`（来源 `calendar_sync`）。
5. 重新计算该条目的规范化 ICS；与提交内容一致则返回 `204` 并带新 `ETag`，不一致则返回 `204` 且不带 `ETag`（需求 7.4）。

#### 2.3.3 新建事件

1. 应用 `PUT .../events/<新 UID>.ics`（`If-None-Match: *`）。
2. 服务端检查：账号可写、条目类型选择包含待办、内容不含 `RRULE`、`ATTENDEE`、`ORGANIZER`。
3. 调用既有创建待办路径，类型固定为所有者自己的待办，标题取 `SUMMARY`，时间按 §3.3.4 映射，请求幂等键取 `caldav:<账号 ID>:<UID>`。
4. 写入 `CalendarSyncResource`：`clientUid = <UID>`、`itemId = <新待办对应的 TimeItem ID>`，之后该资源在此账号下沿用客户端 UID 与路径。
5. 返回 `201`；与规范化内容不一致时不带 `ETag`。

#### 2.3.4 删除与完成

1. 删除：`DELETE`，按 §3.3.3 的“删除”列处理：待办取消、单次安排取消、目标截止日清除；其余返回 `403`。
2. 完成：应用对待办集合里的 `VTODO` `PUT`，`STATUS:COMPLETED` 触发所有者待办的完成动作；其余类型忽略完成状态。
3. 所有处理写入审计事件；被忽略或拒绝的情况记录结构化日志。

#### 2.3.5 冲突与回环

1. `If-Match` 不符返回 `412`。
2. 回写成功后 ETag 与 CTag 随真实数据变化，不另设“同步中”状态，因此不产生回环写入：服务端不主动向客户端推送，客户端下一次读取看到的就是权威内容。
3. 客户端把权威内容再写回时，因为内容与当前一致，差异为空，不产生任何写入也不产生事件。

## 3. 组件和接口

### 3.1 核心组件

覆盖需求：1、2、3、4、5、6、7、8

- `CalendarSyncAccountService`：账号生命周期，凭据只存哈希。
- `CalDavAuth`：Basic 认证、限流、等耗时失败、日志脱敏。
- `CalDavService`：协议无关的读写编排。
- `CalDavRoutes`：协议层，负责 XML 与多状态响应。
- `CalendarWriteBack`：回写映射表与字段差异。
- `icalendar.ts` 扩展：渲染 `VEVENT`/`VTODO`、解析、附属属性保留。

### 3.2 数据结构

覆盖需求：1、5、7

#### 3.2.1 `CalendarSyncAccount`（新）

| 字段 | 类型 | 必填 | 说明 | 约束 |
| --- | --- | --- | --- | --- |
| `id` | `uuid` | 是 | 主键，同时用于路径 | — |
| `userId` | `string?` | 否 | 所有者；认证关闭模式为 `null` | 关联 `User`，级联删除 |
| `name` | `string` | 是 | 名称 | 1 至 80 字符 |
| `username` | `string` | 是 | CalDAV 用户名 | 唯一；16 字节随机值的 base64url |
| `secretHash` | `string` | 是 | 密码的 SHA-256 | 32 字节随机密码，明文不入库 |
| `kinds` | `string[]` | 是 | 包含的条目类型 | 取自 `CALENDAR_FEED_KINDS`，不含 `external_event` |
| `includeTasks` | `boolean` | 是 | 是否启用待办集合 | 默认 `false` |
| `writable` | `boolean` | 是 | 是否允许回写 | 默认 `false` |
| `includeLinks` | `boolean` | 是 | 是否写入应用链接 | 默认 `false` |
| `createdAt`、`lastUsedAt`、`revokedAt` | `DateTime` | — | 生命周期 | `revokedAt` 非空即失效 |

索引：`(userId, revokedAt)`；`username` 唯一。每位所有者未撤销账号不超过 20 个。

#### 3.2.2 `CalendarSyncResource`（新）

| 字段 | 类型 | 必填 | 说明 | 约束 |
| --- | --- | --- | --- | --- |
| `id` | `uuid` | 是 | 主键 | — |
| `accountId` | `uuid` | 是 | 所属同步账号 | 级联删除 |
| `itemId` | `string` | 是 | 对应的 `TimeItem.id` | — |
| `clientUid` | `string?` | 否 | 客户端新建时提供的 UID | 同账号内唯一；为空表示由服务端生成 |
| `clientExtras` | `Json` | 是 | 客户端附属属性原文 | 默认 `{}`；单条不超过 16 KB |
| `updatedAt` | `DateTime` | 是 | 更新时间 | — |

唯一约束：`(accountId, itemId)`、`(accountId, clientUid)`。该表是需求 7.7 的存放处，也是需求 5.3“沿用客户端 UID”的依据。账号撤销时随之删除，条目被删除或取消后的残留行由后台清理（任务 4.4）。

#### 3.2.3 契约类型（`packages/contracts/src/task-overview.ts`）

| 类型 | 字段 | 说明 |
| --- | --- | --- |
| `CreateCalendarSyncAccountInput` | `name`、`kinds`、`includeTasks?`、`writable?`、`includeLinks?` | 创建 |
| `UpdateCalendarSyncAccountInput` | `name?`、`kinds?`、`includeTasks?`、`writable?`、`includeLinks?` | 修改设置，不改凭据 |
| `CalendarSyncAccountView` | `id`、`name`、`kinds`、`includeTasks`、`writable`、`includeLinks`、`createdAt`、`lastUsedAt` | 列表项，不含凭据 |
| `CreatedCalendarSyncAccount` | 继承 `CalendarSyncAccountView`，加 `serverUrl`、`username`、`password`、`insecureTransport` | 仅创建与轮换时返回 |
| `CalendarSyncCapabilities` | `feeds: boolean`、`syncAccounts: boolean`、`writeBackKinds: CalendarFeedKind[]` | 供移动端判断降级 |

`TimeItem.id` 的稳定性沿用 004.10：`<kind>:<来源 ID>[:<序号>]`。事件 `outcome.schedule.changed` 的 `source` 枚举新增 `calendar_sync`，并带 `accountName`。

### 3.3 接口契约

覆盖需求：1、2、3、4、5、6、7、8

#### 3.3.1 同步账号管理接口

- 类型：HTTP（会话认证，与 `/api/calendar/feeds` 同风格）
- 路径：
  - `GET /api/calendar/sync-accounts` 列表
  - `POST /api/calendar/sync-accounts` 创建，返回 `201` 与 `CreatedCalendarSyncAccount`
  - `PATCH /api/calendar/sync-accounts/<id>` 修改设置
  - `POST /api/calendar/sync-accounts/<id>/rotate` 轮换，返回 `201`
  - `DELETE /api/calendar/sync-accounts/<id>` 撤销，返回 `204`
  - `GET /api/calendar/capabilities` 返回 `CalendarSyncCapabilities`
- 校验：名称 1 至 80；`kinds` 非空且均在允许集合内；账号数量不超过 20；ID 为 UUID。
- 错误：`400 invalid_request`、`401 unauthorized`、`404 calendar_sync_account_not_found`、`409 calendar_sync_account_limit`。
- 说明：`serverUrl` 复用 ICS 订阅已有的 `publicOrigin(request, url)`（`apps/server/src/routes/calendar-feed.ts`：优先取反向代理的 `x-forwarded-host` 与 `x-forwarded-proto`，否则取 `url.origin`）；`insecureTransport` 在地址为 `http` 且不是本机或私有网络时为 `true`（需求 8.2、12.5）。ICS 订阅的地址来源不在本规格内改动。

#### 3.3.2 CalDAV 端点

- 类型：HTTP（WebDAV 方法），在 `main.ts` 中先于 `/api` 分发，类似 `/calendar/feed/`。
- 路径：

| 路径 | 说明 | 方法 |
| --- | --- | --- |
| `/.well-known/caldav` | 重定向到 `/caldav/` | `GET`、`PROPFIND`（`301`） |
| `/caldav/` | 根，发现当前用户主体 | `OPTIONS`、`PROPFIND` |
| `/caldav/principals/<账号 ID>/` | 主体，给出日历主目录 | `PROPFIND` |
| `/caldav/calendars/<账号 ID>/` | 日历主目录，列出集合 | `PROPFIND` |
| `/caldav/calendars/<账号 ID>/events/` | 日程集合（`VEVENT`） | `PROPFIND`、`REPORT` |
| `/caldav/calendars/<账号 ID>/tasks/` | 待办集合（`VTODO`，启用时存在） | `PROPFIND`、`REPORT` |
| `<集合>/<资源名>.ics` | 单个条目 | `GET`、`PUT`、`DELETE` |

- 资源名：`encodeURIComponent(TimeItem.id) + ".ics"`（条目 ID 含冒号）；客户端新建的资源沿用客户端提供的 `UID` 作为资源名。
- 认证：Basic；账号 ID 必须与凭据一致，否则 `404`。
- `OPTIONS` 响应头：`DAV: 1, calendar-access`；`Allow` 只列出实际支持的方法。
- 支持的 `REPORT`：`calendar-query`（时间范围过滤与组件类型过滤）、`calendar-multiget`。其他报告返回 `403` 与 `supported-report` 前置条件。
- 不支持：`MKCALENDAR`、`MKCOL`、`PROPPATCH`（除忽略的显示名与颜色属性）、`MOVE`、`COPY`、`LOCK`、`ACL`，返回 `405` 或 `403`。
- 响应：`207 Multi-Status` XML，命名空间 `DAV:`、`urn:ietf:params:xml:ns:caldav`、`http://calendarserver.org/ns/`（`getctag`）。
- 错误：`401`（带 `WWW-Authenticate: Basic realm="OutcomeGo"`）、`403`（带前置条件元素与文本说明）、`404`、`412`、`415`（非 `text/calendar`）、`429`、`507` 不使用。

#### 3.3.3 回写映射表

依据见 [回写入口核实结论](docs/20261210-回写入口核实结论.md)。一条记录可对应多个 `TimeItem`，**条目 ID 的后缀决定对应哪个字段**；一个条目能不能被回写，以 `ScheduleService` 产出的 `TimeItem.editable` 为总闸，`editable = false` 时时间变化一律按“状态不允许”处理（`409`）。

“可改”表示接受该字段的变化；“忽略”表示不改并在响应里省略 `ETag`；“拒绝”表示整个请求返回 `403`。

| 条目 ID | 集合 | 写入入口 | 改时间/时长 | 改标题 | 删除 | 完成 |
| --- | --- | --- | --- | --- | --- | --- |
| `goal_due:<id>` | 日程 | `setOutcomeDue` | 可改 `dueAt` | 忽略 | 清除截止日（不取消目标） | 不适用 |
| `work_item:<id>`（bot 任务排期） | 日程 | `setWorkItemSchedule` | 可改 `scheduledAt`，时长对应 `estimateMinutes` | 忽略 | 拒绝 | 忽略 |
| `work_item:<id>:due`（bot 任务截止） | 日程 | — | 忽略（`editable` 恒为假） | 忽略 | 拒绝 | 忽略 |
| `human_task:<id>`、`human_task:<id>:due` | 日程 | `setWorkItemSchedule` | 可改 `scheduledAt`/`estimateMinutes`/`dueAt` | 忽略 | 拒绝 | 忽略 |
| `todo:<id>`（排期） | 日程与待办 | `update` | 可改 `scheduledAt` | 可改 | 取消整个待办（`cancel`） | 仅待办集合：`complete` |
| `todo:<id>:due`（截止） | 日程与待办 | `update` | 可改 `dueAt` | 可改 | 取消整个待办 | 仅待办集合：`complete` |
| `scheduled_once:<id>` | 日程 | `update` | 可改 `scheduledAt`（须晚于当前） | 可改 | 取消（`cancel`） | 忽略 |
| `work_item:<id>:actual`、`follow_up:*`、`routine_run:*`、`note:*` | 日程 | — | 忽略 | 忽略 | 拒绝 | 忽略 |
| `group_task:*` | — | 不暴露 | — | — | — | — |
| `external_event:*` | — | 永不暴露 | — | — | — | — |

规则：

1. “拒绝”的资源在下一次读取里会原样恢复；“忽略”的变化同理。
2. 新建事件只创建所有者自己的待办（需求 5）；除此以外任何类型都不能经 CalDAV 创建。
3. 一个资源里同时有“可改”和“忽略”的变化时，只应用“可改”的部分（需求 7.3）。
4. 映射表是单一事实来源；新增类型只增加一行并补测试（非功能需求 3.1）。
5. 已取消的待办不在 `ScheduleService` 的投影里，取消后该资源在下一次读取时消失；恢复受 `todo.restoreRetentionDays` 限制。
6. 一个待办同时有排期和截止时会有两个资源，删除其中任一个都会取消整个待办。
7. `todo`、`scheduled_once` 走 `update` 时使用资源读取时的 `revision` 作为 `expectedRevision`；`409 outcome_revision_conflict` 映射为 `412`。

#### 3.3.4 iCalendar 映射

**渲染（读）：**

- 日程集合：沿用 `renderCalendarFeed` 的逐条 `VEVENT` 规则（稳定 UID、`DTSTAMP`、`LAST-MODIFIED`、UTC 时间、全天用 `VALUE=DATE`、`SUMMARY`），默认不写 `DESCRIPTION`，开启链接时写 `URL`。
- 待办集合：所有者待办渲染为 `VTODO`：`DTSTART`（有排期时）、`DUE`（有截止时）、`STATUS`（`NEEDS-ACTION`、`COMPLETED`、`CANCELLED`）、`COMPLETED`（已完成时）。
- 待办集合的 `VTODO` 每个待办一条，`UID` 取 `todo:<待办 ID>@calendar.outcomego.local`，两个日期（`DTSTART`、`DUE`）直接取自待办记录，不依赖日历条目的窗口，所以只有一个日期落在窗口内时另一个日期也不会丢。`DUE` 必须与 `DTSTART` 同类型，二者都有时 `DUE` 总是时间点，只有 `DUE` 时才用日期（全天）。待办集合默认关闭，避免与日程集合双显示（需求 1.2）。
- `DTSTAMP` 取条目自身的更新时间而不是当前时钟，使同样的数据总是渲染出同样的字节，ETag 才只随数据变化。ICS 订阅仍用生成时间，输出不变。
- 客户端附属属性：从 `CalendarSyncResource.clientExtras` 按账号合并回输出（`VALARM`、`LOCATION`、`DESCRIPTION`、`CATEGORIES`、`TRANSP`），只对该账号生效。

**解析（写）：**

- 只接受单个 `VEVENT` 或 `VTODO`，加可选的 `VTIMEZONE`；`VTIMEZONE` 内容忽略，只用 `TZID` 的 IANA 名称，经 `Intl` 换算。
- 提取：`UID`、`SUMMARY`、`DTSTART`、`DTEND`、`DUE`、`DURATION`、`STATUS`、`COMPLETED`、`PERCENT-COMPLETE`、`SEQUENCE`。
- 拒绝：`RRULE`、`RDATE`、`EXDATE`、`RECURRENCE-ID`、`ATTENDEE`、`ORGANIZER`；包含多个同 UID 组件。
- 保留为附属属性：`VALARM` 子组件、`LOCATION`、`DESCRIPTION`、`CATEGORIES`、`TRANSP`、`X-*` 中以 `X-APPLE-` 开头的。其余未知属性丢弃。
- 反斜杠、换行、分号、逗号的转义和 75 字节折行规则与现有渲染共用同一组函数。

**时间映射：**

| 提交 | 含义 |
| --- | --- |
| `DTSTART:...Z`（UTC） | 带时间，直接取 UTC |
| `DTSTART;TZID=Asia/Shanghai:...` | 按 IANA 时区换算为 UTC；未知时区拒绝 |
| `DTSTART:...`（浮动） | 按所有者时区解释 |
| `DTSTART;VALUE=DATE:...` | 全天；`DTEND` 为不含当天的结束日（RFC 5545），写入时换算为所有者时区的日期区间 |
| 有 `DTSTART` 无 `DTEND`/`DURATION` | 单点；对待办映射为 `scheduledAt` 或 `dueAt`（见下） |
| 带时间改全天，或全天改带时间 | 改写 `allDay`，并按目标类型换算；日期用所有者时区的本地日期，不得漂移（需求 3.5） |

**字段对应（每类的反向映射必须是 `schedule-service` 正向投影的逆运算）：**

| 条目 | `DTSTART` 对应 | `DTEND` 对应 | 全天处理 |
| --- | --- | --- | --- |
| `todo:<id>`、`scheduled_once:<id>` | `scheduledAt` | 不保存（无结束概念） | 改成全天按所有者时区本地午夜的带时间排期保存，响应不带 `ETag` |
| `work_item:<id>`、`human_task:<id>` | `scheduledAt` | `DTEND - DTSTART` 取整为 `estimateMinutes`（1 至 10080） | 同上 |
| `*:due`、`goal_due:<id>` | `dueAt` | 忽略 | `VALUE=DATE` 写成所有者时区本地午夜（与 `deadline()` 的全天判定互逆）；带时间的写成该时间点 |

`deadline()` 的判定：`dueAt` 恰为所有者时区本地午夜时条目为全天，否则为时间点。因此往返保持不变，且全天日期不漂移（需求 3.5）。

新建事件（`UID` 不存在）：带时间的 `VEVENT` → `scheduledAt`；`VALUE=DATE` 的 `VEVENT` → `dueAt`（本地午夜）；`VTODO` 的 `DUE` → `dueAt`，`DTSTART` → `scheduledAt`，二者都有时两者都设；`DTEND` 不保存，因此新建响应不带 `ETag`。

#### 3.3.5 ETag 与 CTag

- 条目 ETag：对规范化后的 ICS 文本（含该账号的附属属性）取 SHA-256 的前 16 字节，十六进制，包在引号里。
- 集合 CTag：对集合内所有 `(资源路径, ETag)` 按路径排序后取 SHA-256。窗口外条目不参与。
- 不支持 `sync-collection`。理由：需要持久的变更日志和已删除条目的墓碑；窗口不超过 1000 个条目，用 CTag 加 ETag 比对的成本可接受。如实测某客户端在无 `sync-collection` 时不可用，再作为后续规格补充。
- 计算复用：同一账号 5 秒内复用一次窗口计算结果，写入成功后立即作废（非功能需求 1.3）。

#### 3.3.6 同步账号认证

- 密码为 32 字节随机值（base64url），SHA-256 存储即可，不需要慢哈希（随机高熵值，与 `CalendarFeedToken` 做法一致）。
- 比对使用常量时间；无效用户名、无效密码、已撤销都返回同一 `401`，并对不存在的用户名也执行一次等价的哈希比较，使耗时一致（需求 8.1）。
- 限流：成功请求按账号，每分钟 600 次（日历应用会并发拉取）；失败请求按来源地址每分钟 20 次、按用户名每分钟 10 次，超过返回 `429`。
- 日志：路径里的账号 ID 可记录，`Authorization` 头与请求体绝不记录。

### 3.4 桌面端

覆盖需求：9

- 位置：`apps/desktop/src/renderer/components/outcomego/settings/calendar-connections.tsx`（订阅与同步账号合并后的表单和列表），由 `calendar-settings.tsx` 与外部日历叠加一起渲染；纯逻辑（条目类型、列表行合并、地址提示）在 `calendar-sync-model.ts`；`apps/desktop/src/renderer/client/outcomego-api.ts` 的 `calendarSync` 与 `calendarFeeds` 保持两组独立接口。
- 合并原则：订阅链接与同步账号在“给日历应用看什么”上相同，只在“日历应用怎么连”上不同，所以界面合并，接口和数据表不合并（原因见下）。
- 表单：名称与“创建”按钮一行；服务端支持同步账号时显示“连接方式”单选（订阅链接 ICS、同步账号 CalDAV），各带一句适用客户端说明（Google 日历只能用订阅链接）；条目类型（7 种，两种方式相同）；“包含 OutcomeGo 链接”（两种方式都有）；仅选同步账号时再出现“同时发布任务列表”“允许日历应用修改”，勾选回写时显示说明（取自 §3.3.3）。
- 列表：订阅链接在前、同步账号在后，每条带类型标记（ICS、CalDAV）、轮换、撤销；同步账号另有回写开关。轮换与撤销按类型使用各自的二次确认文案。
- 创建结果：订阅链接显示一条地址；同步账号显示服务地址、用户名、密码，各带复制，并保留 http 与本机地址提示。结果只放组件状态，不写 `localStorage`；现有组件已用 `localStorage` 保存外部日历选择，本规格不改这部分。
- 降级：服务端没有同步账号能力时，不显示“连接方式”，表单只创建订阅链接，行为与合并前相同。
- 为什么不合并接口和数据表：Google 日历、Outlook 只接受一条订阅链接，不能添加 CalDAV 账号，所以订阅链接必须保留；回写和任务集合只有 CalDAV 能提供，所以同步账号也必须保留。两者的凭据（令牌 URL 与用户名密码）、轮换语义（订阅轮换换新记录，同步账号轮换保留账号和客户端附属属性）、撤销范围都不同，合成一张表只会让撤销其中一个时误伤另一个。

### 3.5 Android

覆盖需求：10

- 位置：`apps/android/app/src/main/kotlin/com/outcomego/features/SettingsScreens.kt` 新增 `CalendarSettingsScreen`，从设置首页进入；网关接口扩展 `FeatureContracts.kt`，实现放 `LiveFeatureGateway.kt`，解析放现有 `FeatureResponseParser.kt` 一类的位置。
- 布局：一个列表，订阅链接在前、同步账号在后，每条带类型标记，列表末尾是“新建连接”；同步账号条目带回写开关；创建走底部弹层，弹层里先选连接方式（服务端支持同步账号时才显示），再填名称、条目类型、应用链接，选同步账号时再出现待办集合与回写开关；结果页显示地址、用户名、密码，各一个复制按钮，另有系统分享。网关接口仍是订阅、同步账号两组，只有界面合并（见 §3.4）。
- 状态：结果页的明文只放 `remember` 的内存状态；使用 `FLAG_SECURE`（或等效手段）避免截屏缓存，离开页面即清空。
- 降级：先请求 `GET /api/calendar/capabilities`；404 视为旧服务端，再探测 `GET /api/calendar/feeds`；两者都不可用则隐藏入口。
- 测试：沿用 `OutcomeCalendarTest.kt` 同目录的 JVM 单元测试，覆盖响应解析、降级判定、合并后的列表顺序和统一的条目类型；UI 走真机验收。

### 3.6 iOS

覆盖需求：11

- 位置：`apps/ios/Sources/App/` 新增 `CalendarSettingsView.swift`，在 `SettingsView.swift` 增加入口（新增 `SettingsRoute` 取值）；网络与模型放 `Sources/Core`，沿用现有 `AppStore` 的请求封装。
- 布局与需求 10 对齐：一个列表加“新建连接”，新建弹层里用单选列表选择连接方式（服务端支持同步账号时才显示）；订阅创建后提供“添加到日历”，把 `https://` 地址换成 `webcal://` 交给系统打开；同步账号结果页给出系统添加 CalDAV 账户的步骤。`Sources/Core/CalendarSettings.swift` 的 `CalendarConnection` 与 `CalendarSettingsState.connections` 提供合并后的列表。
- 状态：结果明文只放 `@State`，离开页面清空；不写 `@AppStorage`、不写日志。
- 文案：更新 `Sources/Localizable.xcstrings`（中英文）；关键控件设置 `accessibilityIdentifier`，并新增 UI 测试，风格参照 `Tests/UITests/` 下现有用例。
- 降级：与 Android 同一判定顺序。

## 4. 数据与状态模型

### 4.1 数据关系

- `CalendarSyncAccount` 属于所有者；`CalendarSyncResource` 属于账号。
- `CalendarSyncResource.itemId` 指向 `TimeItem.id`，不外键约束（`TimeItem` 是投影，不是表）。条目被删除或不再出现在窗口内时，行保留至清理任务处理。
- 回写不新增领域表：所有真实改动落在 `Outcome`、`OutcomeWorkItem` 和既有事件上。
- `CalendarFeedToken` 不变。

### 4.2 状态流转

同步账号：

| 状态 | 含义 | 进入条件 | 退出条件 |
| --- | --- | --- | --- |
| 有效 | `revokedAt` 为空 | 创建或轮换后的新账号 | 撤销或轮换 |
| 已撤销 | `revokedAt` 非空 | 撤销或被轮换替换 | 不可恢复 |

回写处理结果（单次请求）：

| 结果 | 含义 | HTTP |
| --- | --- | --- |
| 全部接受 | 提交内容与规范化一致 | `204`/`201`，带 `ETag` |
| 部分接受 | 有被忽略的字段 | `204`/`201`，不带 `ETag` |
| 拒绝 | 校验失败或类型不允许 | `403`，带前置条件说明 |
| 冲突 | `If-Match` 不符 | `412` |
| 状态不允许 | 例如任务已开始 | `409` |

## 5. 错误处理

### 5.1 错误类型

- 认证失败：缺失或无效的凭据、已撤销账号。
- 限流：账号请求过多，或认证失败过多。
- 协议错误：XML 无法解析、不支持的方法或报告、非 `text/calendar` 请求体。
- 校验拒绝：不支持的组件内容、无法识别的时区、时间范围无效、标题为空或超长。
- 状态冲突：任务已开始不可改期、目标已验收、`If-Match` 不符。
- 内部错误：数据库或写入路径异常。

### 5.2 错误响应格式

CalDAV 路径的错误用协议要求的格式：HTTP 状态加 XML 错误体，前置条件元素放在 `DAV:error` 里，并附一行人可读文本。管理接口沿用现有 JSON 错误格式：

```json
{
  "error": { "code": "calendar_sync_account_not_found", "message": "Calendar sync account not found" }
}
```

### 5.3 处理策略

1. 输入验证错误：CalDAV 返回 `403` 或 `400` 加前置条件；管理接口返回 `400 invalid_request`。
2. 业务规则错误：返回 `409`，保持原值，客户端重新读取即可恢复一致。
3. 外部依赖错误：不涉及外部服务；数据库异常返回 `500`，整个资源写入回滚。
4. 重试、降级或补偿：写入按 `caldav:<账号 ID>:<UID>` 和 ETag 幂等；读取时某来源失败只让该来源缺失（非功能需求 2.1）；bot 放行尝试失败不回滚已写入的改期（需求 7.8）。

## 6. 正确性属性

### 6.1 属性 1：回写不绕过既有校验

*对于任何* 经 CalDAV 提交的改时间、完成、取消，系统都应该满足：结果与在 OutcomeGo 界面里执行同一动作完全一致，包括状态前置条件、副作用和事件，且不存在只有 CalDAV 才能做的写入。

**验证需求：** 3、6

### 6.2 属性 2：第三方日历不能触发执行

*对于任何* CalDAV 请求，系统都应该满足：不创建目标、bot 任务、例程或单次安排，不启动 bot 回合，不改变 bot 任务的执行状态（仅在 004.10 允许的未开始状态下改期）。

**验证需求：** 5

### 6.3 属性 3：读写往返一致

*对于任何* 可回写类型的条目，系统都应该满足：读取得到的规范化 ICS，原样写回后不产生任何改动、不产生事件，ETag 不变。

**验证需求：** 2、7

### 6.4 属性 4：被忽略的改动不留痕

*对于任何* 被映射表判为“忽略”或“拒绝”的变化，系统都应该满足：数据库里除访问时间外没有变化，下次读取内容与变化前相同。

**验证需求：** 3、4、6

### 6.5 属性 5：客户端附属属性不外泄

*对于任何* 客户端附属属性，系统都应该满足：只出现在提交它的同步账号的读取结果里，不出现在其他账号、ICS 订阅、领域记录或事件载荷中。

**验证需求：** 7、8

### 6.6 属性 6：凭据与访问边界

*对于任何* 无效、已撤销或属于其他所有者的凭据或路径，系统都应该满足：不返回任何条目内容，响应与耗时与“不存在”一致，密码明文只在创建和轮换响应里出现一次。

**验证需求：** 1、8

### 6.7 属性 7：时间不漂移

*对于任何* 时区（含夏令时切换日）和全天与带时间互转，系统都应该满足：写入后的时间点正确，全天条目的本地日期不变。

**验证需求：** 3

## 7. 测试策略

### 7.1 单元测试

- iCalendar 解析与渲染：转义、折行、`TZID`、浮动时间、全天与带时间互转、拒绝的属性、附属属性保留。往返测试：`render(parse(render(x))) == render(x)`。
- 回写映射表：每个类型每个动作一条用例，含“忽略”“拒绝”“部分接受”。
- ETag 与 CTag：内容不变则不变，任一条目变化则 CTag 变化。
- `CalDavAuth`：Basic 解析、常量时间比对、限流、失败响应一致。
- XML 请求解析：`PROPFIND` 的 `prop`/`allprop`/`propname`，`REPORT` 的 `calendar-query` 时间范围过滤与 `calendar-multiget`。

### 7.2 集成测试

- 在隔离 PostgreSQL 里创建待办、单次安排、目标、bot 任务、人工任务，经 CalDAV 读取并回写，再用 `ScheduleService` 与领域接口核对结果。命令用 `bash scripts/test-db.sh <测试路径>`，不得指向调试库。
- 并发 `PUT`：两个客户端用同一 ETag 写同一资源，只有一个成功，另一个 `412`。
- 撤销与轮换：旧凭据立即 `401`；账号撤销后附属属性随之删除。
- 管理接口：创建、列表、修改、轮换、撤销、上限、认证关闭模式。
- 现有 `calendar-feed` 与 `external-calendar` 测试全部保持通过（需求 12.1）。

### 7.3 端到端测试

- 真实客户端验收：macOS 或 iOS 的系统日历、Thunderbird、Android 上的 DAVx5。步骤：添加账号、看到条目、拖动待办、改名待办、新建事件、删除事件、在待办集合勾选完成，并核对 OutcomeGo 里的结果。记录放 `docs/` 下的验收记录。
- 移动端：Android 与 iOS 的设置页创建、复制、轮换、撤销，旧服务端降级，地址和密码不落盘。
- 回归：不允许的改动（拖动 bot 任务、改目标标题、删除人工任务）在下一次同步后被恢复。

### 7.4 验证映射

| 需求 | 设计章节 | 验证方式 |
| --- | --- | --- |
| `requirements.md` 需求 1 | `design.md` §3.2.1、§3.3.1、§3.3.6、§4.2 | 管理接口集成测试；凭据只返回一次的断言 |
| `requirements.md` 需求 2 | `design.md` §2.3.1、§3.3.2、§3.3.5 | XML 与协议单元测试；真实客户端添加账号 |
| `requirements.md` 需求 3 | `design.md` §2.3.2、§3.3.3、§3.3.4、§6.1、§6.7 | 映射表单元测试；时区与夏令时测试；与界面改期对照 |
| `requirements.md` 需求 4 | `design.md` §3.3.3、§3.3.4 | 映射表单元测试；控制字符清理测试 |
| `requirements.md` 需求 5 | `design.md` §2.3.3、§3.2.2、§6.2 | 新建幂等测试；“不触发 bot”断言 |
| `requirements.md` 需求 6 | `design.md` §2.3.4、§3.3.3 | 取消可恢复测试；`VTODO` 完成测试 |
| `requirements.md` 需求 7 | `design.md` §2.3.5、§3.3.5、§6.3、§6.4、§6.5 | 并发写入测试；往返测试；附属属性隔离测试 |
| `requirements.md` 需求 8 | `design.md` §3.3.6、§6.6 | 认证与限流测试；日志脱敏检查 |
| `requirements.md` 需求 9 | `design.md` §3.4 | 桌面端组件测试与人工走查 |
| `requirements.md` 需求 10 | `design.md` §3.5 | Android 单元测试与真机验收（打包用 `scripts/android/package-debug.sh`） |
| `requirements.md` 需求 11 | `design.md` §3.6 | iOS 单元与 UI 测试，真机验收 |
| `requirements.md` 需求 12 | `design.md` §3.3.1、§8.1 | 现有订阅测试回归；新旧版本组合验证 |

## 8. 风险与待确认项

### 8.1 风险

- **Google 日历不支持添加第三方 CalDAV 源**：这是 Google 的限制，不是本实现的缺陷。使用 Google 日历的用户只能继续用 ICS 订阅看，改动回不来。如需 Google 双向同步，要另做规格，复用 `google-calendar` 插件的 OAuth 连接，并处理增量同步与冲突。
- **ICS 订阅在很多客户端里不可编辑**：用户若仍用 ICS 订阅，改不了是预期行为。设置页需要用文案说明两者区别，避免误以为同步坏了。
- **客户端会“恢复”被忽略的改动**：拖动 bot 任务后，日历应用短暂显示新时间，下次同步又恢复。这是“忽略”策略的直接结果。缓解：回写开启说明里写明；对 `409` 与 `403` 带可读文字。
- **反向代理需透传 WebDAV 方法**：部分代理默认不放行 `PROPFIND`、`REPORT`。需要在部署文档里写明；管理页的自检提示可作为后续增强。
- **转发头缺失**：反向代理不带 `x-forwarded-host` 或 `x-forwarded-proto` 时，地址回退到 `url.origin`，可能是内网地址。缓解：需求 12.5 复用 `publicOrigin`，加桌面端提示（需求 9.5）。
- **时区与夏令时**：浮动时间和 `TZID` 的换算是回写最容易出错的部分，属性 7 与单元测试集中覆盖。
- **解析器范围**：自写 iCalendar 与 XML 解析器容易在边角输入上出错；只处理设计规定的固定形态，其余一律拒绝，并用往返和畸形输入测试覆盖。
- **用户名与密码被日历应用明文保存在设备里**：同步账号可单独撤销，且默认只读。

### 8.2 待确认项

任务 1.1 已核实并决定的事项见 [回写入口核实结论](docs/20261210-回写入口核实结论.md)：待办与单次安排的入口、新建待办的初始状态、全天与时间点的表示，以及自写解析器（不引入依赖）。仍待后续确认：

- 是否需要在后续版本提供 `.mobileconfig` 一键添加到 iOS 系统日历。
- 是否需要在后续版本补 `sync-collection`，取决于真实客户端验收结果。
