# 需求文档 - 日历双向同步与移动端订阅管理

状态：Draft

## 简介

OutcomeGo 的日历（Spec 004.10）目前只能通过 ICS 订阅在第三方日历里只读显示。所有者在 Apple 日历等应用里拖动、改名或新建事件，改动不会回到 OutcomeGo，只能回到 OutcomeGo 里再改一遍。同时，ICS 订阅的创建和撤销只在桌面端，手机上没有入口。

本规格补两件事：

1. 提供 **CalDAV 同步账号**，让标准日历应用读写 OutcomeGo 的安排，改动按固定规则落回 OutcomeGo 的真实数据。
2. 在 **Android 和 iOS** 上提供订阅与同步账号的管理。

服务对象是 OutcomeGo 的所有者（单个用户）。成功后，所有者可以在自己习惯的日历应用里直接改安排，不用再回 OutcomeGo 重复操作。

## 术语表

- **System**：OutcomeGo 服务端及其桌面端、Android、iOS 客户端。
- **所有者**：登录 OutcomeGo 的用户；认证关闭模式（`authMode = disabled`）下为本机唯一用户（`userId = null`）。
- **TimeItem**：时间线、日历和订阅共用的只读投影，定义在 `packages/contracts/src/task-overview.ts`（Spec 004.10）。
- **ICS 订阅**：现有的只读订阅地址 `/calendar/feed/<令牌>.ics`，由 `CalendarFeedToken` 支撑。
- **同步账号（CalDAV 账号）**：本规格新增，一组用户名加密码，供日历应用以 HTTP Basic 认证访问 CalDAV 端点。
- **连接**：ICS 订阅与同步账号的统称。三端界面里用同一个表单创建、同一个列表管理，创建时选择“订阅链接（ICS）”或“同步账号（CalDAV）”；服务端仍是两组独立的接口和数据表（需求 9.7、10.9、11.1）。
- **日程集合**：同步账号下的 CalDAV 日历集合，内容为 `VEVENT`。
- **待办集合**：同步账号下可选的 CalDAV 日历集合，内容为 `VTODO`，只含所有者自己的待办。
- **回写**：客户端通过 `PUT` 或 `DELETE` 提交的改动，经服务端映射后写入 OutcomeGo 的目标、任务、待办等真实记录。
- **ETag**：资源当前内容的校验值；客户端用 `If-Match` 表明改动基于哪个版本。
- **CTag**：集合当前内容的校验值；集合内任一资源变化它就变化。
- **客户端附属属性**：日历应用自己添加、OutcomeGo 不理解的内容，例如 `VALARM`、`LOCATION`、`DESCRIPTION`。

## 范围说明

### In Scope

- 同步账号的创建、查看、轮换、撤销和可写开关（服务端接口）。
- CalDAV 发现与读取：`/.well-known/caldav`、主体、日历主目录、集合、资源的 `PROPFIND`、`REPORT`、`GET`。
- 回写：改时间/时长、改标题、新建事件、删除、完成。
- 冲突处理、防回环、客户端附属属性保留、审计事件。
- 桌面端同步账号管理；Android 和 iOS 的 ICS 订阅与同步账号管理。
- 订阅地址和同步地址使用服务端配置的公开地址。

### Out of Scope

- Google 日历 OAuth 双向同步；Google 日历无法添加第三方 CalDAV 源，见 [设计 §8.1](design.md)。
- 第三方日历新建事件触发 bot 执行、创建目标或创建 bot 任务。
- 重复事件、邀请与参与者、空闲/忙碌查询、`sync-collection`、`MKCALENDAR`、`MOVE`、`COPY`、`LOCK`、`ACL`。
- 外部日历叠加（004.10 C12）的写入、分发和移动端选择界面。
- 通过 `.mobileconfig` 一键配置 iOS 日历账号（可作为后续增强）。

## 需求

### 需求 1：同步账号管理

**用户故事：** 作为所有者，我希望为每台设备或每个日历应用单独创建同步账号，以便可以随时撤销其中一个而不影响其他。

#### 验收标准

1. WHEN 所有者创建同步账号并填写名称 THEN System SHALL 生成用户名和 32 字节随机密码，只保存密码的哈希，并在响应里一次性返回 CalDAV 服务地址、用户名和密码明文。
2. WHEN 创建同步账号 THEN System SHALL 允许选择包含的条目类型（范围同 ICS 订阅，不含 `external_event`）、是否启用待办集合、是否允许回写（默认关闭）、是否写入 OutcomeGo 应用链接（默认关闭）。
3. WHEN 所有者查看同步账号列表 THEN System SHALL 返回名称、条目类型、可写开关、创建时间、最近使用时间，不返回密码。
4. WHEN 所有者轮换同步账号 THEN System SHALL 使旧密码立即失效，保留名称和设置，并一次性返回新密码。
5. WHEN 所有者撤销同步账号 THEN System SHALL 使其立即无法访问；已存在的客户端附属属性随账号一并删除。
6. WHEN 所有者修改同步账号的可写开关 THEN System SHALL 在下一次请求起生效，不要求重新生成密码。
7. WHEN 账号数量超过上限（每位所有者 20 个） THEN System SHALL 拒绝创建并返回明确错误。

### 需求 2：CalDAV 发现与只读同步

**用户故事：** 作为所有者，我希望在日历应用里只填服务器地址、用户名和密码就能添加账号，以便不用手动拼接路径。

#### 验收标准

1. WHEN 客户端请求 `/.well-known/caldav` THEN System SHALL 重定向到 CalDAV 根路径。
2. WHEN 客户端携带有效凭据对根路径、主体、日历主目录、集合执行 `PROPFIND` THEN System SHALL 返回客户端发现所需的属性，包括当前用户主体、日历主目录、集合名称、支持的组件类型（`VEVENT`，启用待办集合时再加 `VTODO`）、CTag。
3. WHEN 客户端对集合执行 `REPORT`（`calendar-query` 或 `calendar-multiget`） THEN System SHALL 返回窗口内条目的 iCalendar 与 ETag，窗口为今天前 30 天到后 180 天，与 ICS 订阅一致。
4. WHEN 生成条目 THEN System SHALL 使用稳定的 `UID` 和资源路径，时间点用 UTC，全天条目用日期，且与同一时刻 ICS 订阅里同一条目的 UID 相同。
5. WHEN 条目内容未变化 THEN System SHALL 返回相同 ETag；集合内任一条目变化 THEN System SHALL 使 CTag 变化。
6. WHEN 内容包含外部日历叠加的事件 THEN System SHALL 排除它们。
7. WHEN 账号未启用回写 THEN System SHALL 对 `PUT`、`DELETE` 返回 403，并通过 `DAV` 响应头和 `current-user-privilege-set` 把集合标为只读。
8. WHEN 窗口内条目超过 1000 个 THEN System SHALL 只返回前 1000 个，并在响应头 `X-OutcomeGo-Truncated: true` 标出。

### 需求 3：回写——改时间与时长

**用户故事：** 作为所有者，我希望在日历应用里拖动事件或改时长，OutcomeGo 里对应的任务和待办也随之改期，以便不用再改第二遍。

#### 验收标准

1. WHEN 客户端 `PUT` 的 `DTSTART`、`DTEND` 与当前条目不同，且条目类型属于 [设计 §3.3.3](design.md) 的“可改时间”类型 THEN System SHALL 按该表映射为对应字段，并调用与 OutcomeGo 自身界面相同的写入路径，不得绕过校验。
2. WHEN 条目是 bot 任务或人工任务 THEN System SHALL 仅在 004.10 §5.5 允许改期的状态下接受（agent 任务为 `queued` 且无活跃运行；人工任务未提交），否则返回 409 并保持原值。
3. WHEN 目标任务被改期 THEN System SHALL 沿用 004.10 §5.5 的副作用：重新入队、触发放行尝试、关闭对应“错过计划”决策。
4. WHEN 客户端提交的时间带 `TZID` THEN System SHALL 按 IANA 时区名换算为 UTC；`TZID` 无法识别 THEN System SHALL 返回 403 并说明原因；没有时区的浮动时间 SHALL 按所有者的时区解释。
5. WHEN 条目由带时间改为全天，或全天改为带时间 THEN System SHALL 按 [设计 §3.3.4](design.md) 的规则同步字段，日期不得漂移。
6. WHEN 改后的时间对该类型无效（例如结束早于开始、超出范围） THEN System SHALL 返回 403 并保持原值。
7. WHEN 回写成功 THEN System SHALL 写入 `outcome.schedule.changed` 事件，来源标为日历同步，记录同步账号名称、旧值和新值。

### 需求 4：回写——改标题

**用户故事：** 作为所有者，我希望在日历应用里改事件标题就能改掉 OutcomeGo 里的名字，以便保持一致。

#### 验收标准

1. WHEN 客户端 `PUT` 的 `SUMMARY` 与当前条目不同，且条目类型属于“可改标题”类型 THEN System SHALL 更新对应记录的标题。
2. WHEN 条目类型不可改标题（目标截止日、bot 任务、人工任务、跟进、例程、备注） THEN System SHALL 忽略 `SUMMARY` 的变化，其余可改字段照常处理，并在响应里省略 `ETag`，使客户端重新读取到权威标题。
3. WHEN 新标题为空、超长或仅含空白 THEN System SHALL 返回 403 并保持原值。
4. WHEN 标题含不可见控制字符 THEN System SHALL 先按 ICS 订阅输出的同一规则清理再保存。

### 需求 5：回写——新建事件

**用户故事：** 作为所有者，我希望在日历应用里新建事件，就在 OutcomeGo 里得到一个待办，以便随手记下的安排不会丢。

#### 验收标准

1. WHEN 启用回写的账号向日程集合或待办集合 `PUT` 一个 `UID` 不存在的新资源 THEN System SHALL 创建一个所有者自己的待办，标题取 `SUMMARY`，时间按 [设计 §3.3.4](design.md) 映射。
2. WHEN 新建事件 THEN System SHALL 永不创建目标、bot 任务、例程或单次安排，也不触发任何 bot 回合。
3. WHEN 新建成功 THEN System SHALL 返回 201，并让该资源在之后的读取中保持客户端提供的 `UID` 和资源路径不变。
4. WHEN 客户端用相同 `UID` 重试 THEN System SHALL 幂等：不重复创建，返回现有资源。
5. WHEN 新建事件含 `RRULE`、`ATTENDEE`、`ORGANIZER` 等不支持的内容 THEN System SHALL 返回 403 并说明不支持的原因，不创建任何记录。
6. WHEN 账号的条目类型选择不含待办 THEN System SHALL 拒绝新建，返回 403。

### 需求 6：回写——删除与完成

**用户故事：** 作为所有者，我希望在日历应用里删除或勾选完成事件，OutcomeGo 里对应的待办或安排也跟着处理，以便不用来回切换。

#### 验收标准

1. WHEN 客户端 `DELETE` 一个所有者自己的待办 THEN System SHALL 将其置为取消，而不是物理删除，所有者之后可在 OutcomeGo 里恢复。
2. WHEN 客户端 `DELETE` 一个未开始的单次安排 THEN System SHALL 将其取消。
3. WHEN 客户端 `DELETE` 一个目标截止日条目 THEN System SHALL 清除该目标的截止日，不取消目标。
4. WHEN 客户端 `DELETE` bot 任务、人工任务、跟进、例程、备注、外部事件类条目 THEN System SHALL 返回 403 并保持原样；日历应用下一次同步会把该条目恢复。
5. WHEN 客户端在待办集合里把 `VTODO` 标为 `STATUS:COMPLETED`（或带 `COMPLETED`、`PERCENT-COMPLETE:100`） THEN System SHALL 对所有者自己的待办执行“完成”动作。
6. WHEN 对非待办类型提交完成状态 THEN System SHALL 忽略完成状态，并在响应里省略 `ETag`。
7. WHEN 客户端把已完成的 `VTODO` 改回未完成 THEN System SHALL 忽略该变化，不重新打开待办。
8. WHEN 回写删除或完成成功 THEN System SHALL 写入审计事件，记录同步账号、条目、动作。

### 需求 7：冲突、一致性与防回环

**用户故事：** 作为所有者，我希望两边同时改时不会悄悄丢数据，以便相信同步的结果。

#### 验收标准

1. WHEN `PUT` 或 `DELETE` 带 `If-Match` 且与当前 ETag 不符 THEN System SHALL 返回 412，不做任何改动，客户端按协议重新读取。
2. WHEN `PUT` 或 `DELETE` 不带 `If-Match` 且目标已存在 THEN System SHALL 按“最后写入为准”处理，同样经过全部校验。
3. WHEN 回写只改了部分可改字段，其余字段被忽略 THEN System SHALL 只应用被接受的字段，不因被忽略的字段而整体失败。
4. WHEN 提交内容与服务端规范化后的内容不完全一致 THEN System SHALL 在响应里省略 `ETag`，符合 RFC 4791 §5.3.4。
5. WHEN 回写使 OutcomeGo 记录更新 THEN System SHALL 使该条目 ETag 与集合 CTag 随之变化，且不产生再次推送给同一账号的回环写入。
6. WHEN 同一资源并发写入 THEN System SHALL 通过行锁或事务串行化，后到者按需求 7.1 判断。
7. WHEN 客户端附属属性（`VALARM`、`LOCATION`、`DESCRIPTION` 等）随 `PUT` 提交 THEN System SHALL 仅在该同步账号范围内保存，并在之后该账号读取同一条目时原样返回；不得写入 OutcomeGo 的目标、任务或待办记录，也不得出现在其他账号或 ICS 订阅里。
8. WHEN 回写触发 OutcomeGo 内部副作用失败（例如放行尝试失败） THEN System SHALL 不回滚已成功的写入，错误按现有机制记录，不让客户端重试造成重复。

### 需求 8：安全与隐私

**用户故事：** 作为所有者，我希望同步通道不会让陌生人读到或改动我的安排，以便放心开启回写。

#### 验收标准

1. WHEN 客户端访问 CalDAV 端点 THEN System SHALL 要求 HTTP Basic 认证；缺失或无效凭据 SHALL 返回 401，且无效用户名、无效密码、已撤销账号的响应与耗时一致。
2. WHEN 服务地址不是 HTTPS 且不是本机或私有网络地址 THEN System SHALL 在创建账号的响应里标出风险提示，客户端须向所有者显示。
3. WHEN 同一账号请求过于频繁 THEN System SHALL 限流并返回 429 与 `Retry-After`；连续认证失败 SHALL 按来源地址和用户名分别限流。
4. WHEN 凭据出现在日志或错误信息中 THEN System SHALL 脱敏；密码明文只在创建和轮换响应里出现一次。
5. WHEN 同步账号读取 THEN System SHALL 只返回该所有者的条目；默认只含标题和时间，不含描述，不含外部日历事件，不含应用链接（除非开启）。
6. WHEN 请求目标不属于该所有者或不在该账号选择的类型内 THEN System SHALL 返回 404，不泄露其存在。
7. WHEN 所有者在认证关闭模式下使用 THEN System SHALL 仍要求同步账号凭据，不因认证关闭而开放无凭据的 CalDAV 端点。
8. WHEN 回写发生 THEN System SHALL 在审计事件里记录同步账号名称和资源标识，不记录密码和完整请求体。

### 需求 9：桌面端同步账号管理

**用户故事：** 作为所有者，我希望在桌面端设置的日历页里同时管理 ICS 订阅和同步账号，以便在同一处完成配置。

#### 验收标准

1. WHEN 打开桌面端“设置 → 日历” THEN System SHALL 在同一个列表里列出 ICS 订阅与同步账号，每条标明类型（ICS 或 CalDAV）、名称、最近使用时间，同步账号另显示可写状态。
2. WHEN 创建同步账号 THEN System SHALL 显示服务地址、用户名、密码一次，并提供复制按钮和“密码不会再次显示”的提示。
3. WHEN 轮换或撤销 THEN System SHALL 先二次确认，说明已配置的日历应用会停止同步。
4. WHEN 开启回写 THEN System SHALL 明确说明哪些改动会写回 OutcomeGo，哪些会被忽略。
5. WHEN 服务地址取自请求来源而非公开地址配置 THEN System SHALL 提示所有者核对地址能被日历应用访问。
6. WHEN 设置页文案新增 THEN System SHALL 同步更新桌面端中英文资源。
7. WHEN 所有者创建连接 THEN System SHALL 用同一个表单：先选连接方式（订阅链接 ICS、同步账号 CalDAV），再填名称、选条目类型、选是否含应用链接；待办集合与“允许日历应用修改”只在选同步账号时出现。两种连接方式的条目类型可选范围相同（与需求 1.2 一致），“含应用链接”两种都提供。
8. WHEN 服务端不支持同步账号 THEN System SHALL 隐藏连接方式选项，表单只创建订阅链接，列表只含订阅。

### 需求 10：Android 订阅与同步账号管理

**用户故事：** 作为所有者，我希望在手机上直接创建订阅链接和同步账号，以便不用回到电脑。

#### 验收标准

1. WHEN 打开 Android 设置 THEN System SHALL 提供“日历”入口，进入后在一个列表里显示订阅链接与同步账号，每条标明类型，列表末尾有“新建连接”入口。
2. WHEN 创建 ICS 订阅 THEN System SHALL 支持填写名称、选择条目类型、选择是否含应用链接，创建后一次性显示地址并提供复制和系统分享。
3. WHEN 轮换或撤销订阅 THEN System SHALL 先确认，再调用现有 `/api/calendar/feeds` 接口并刷新列表。
4. WHEN 创建同步账号 THEN System SHALL 支持与需求 1.2 相同的选项，创建后一次性显示服务地址、用户名、密码，并提供分别复制。
5. WHEN 服务端版本不支持同步账号接口 THEN System SHALL 隐藏同步账号：列表只含订阅链接，新建时没有连接方式选项；订阅接口也不存在时隐藏整个“日历”入口。
6. WHEN 网络失败或接口返回错误 THEN System SHALL 显示可理解的原因，并不丢失已填写的内容。
7. WHEN 用户离开创建结果页 THEN System SHALL 清除内存里的地址和密码，不写入本地存储、日志或截图缓存。
8. WHEN 新增 UI 文案 THEN System SHALL 提供中英文，并沿用现有设置页风格。
9. WHEN 所有者点“新建连接” THEN System SHALL 在同一个底部弹层里先选连接方式（订阅链接 ICS、同步账号 CalDAV），再填名称、选条目类型、选是否含应用链接；待办集合与回写开关只在选同步账号时出现。两种连接方式的条目类型可选范围相同（与需求 1.2 一致）。

### 需求 11：iOS 订阅与同步账号管理

**用户故事：** 作为 iPhone 用户，我希望在 OutcomeGo 设置里直接把订阅加到系统日历，以便一步完成。

#### 验收标准

1. WHEN 打开 iOS 设置 THEN System SHALL 提供“日历”入口，列表、新建连接表单与需求 10.1、10.9 一致，功能与需求 10.2 至 10.7 对齐。
2. WHEN 创建订阅成功 THEN System SHALL 提供“添加到日历”动作，用 `webcal://` 地址交给系统处理，同时保留复制地址。
3. WHEN 创建同步账号成功 THEN System SHALL 显示服务地址、用户名、密码，并给出在系统“设置 → 日历 → 账户 → 添加其他账户 → 添加 CalDAV 账户”里填写的步骤说明。
4. WHEN 服务端版本不支持相应接口 THEN System SHALL 与需求 10.5 一样降级。
5. WHEN 新增 UI 文案 THEN System SHALL 同步更新 `Localizable.xcstrings` 的中英文，并为关键控件设置无障碍标识，供 UI 测试使用。
6. WHEN 在系统日历里修改 OutcomeGo 的事件 THEN System SHALL 不要求 App 在前台，改动由系统日历直接与服务端同步。

### 需求 12：兼容与对 004.10 的修订

**用户故事：** 作为现有用户，我希望已有的订阅不受影响，以便升级后无需重新配置。

#### 验收标准

1. WHEN 升级到本规格实现的版本 THEN System SHALL 保持现有 ICS 订阅地址、令牌、输出格式和限流行为不变。
2. WHEN 本规格实现 THEN System SHALL 把 `specs/004.10-任务全景视图` 中“移动端不管理订阅”的范围边界和 C11 的“只读”描述更新为引用本规格，C12 的“外部日历只读”边界保持不变。
3. WHEN 旧版移动端连接新服务端 THEN System SHALL 保持原有行为，不要求升级。
4. WHEN 新版移动端连接旧服务端 THEN System SHALL 按需求 10.5 降级，不崩溃，不显示无效入口。
5. WHEN 同步地址生成 THEN System SHALL 与 ICS 订阅使用同一个地址来源（`publicOrigin`：反向代理转发头优先，否则取请求来源），并保持现有 ICS 订阅行为不变。

## 非功能需求

### 非功能需求 1：性能

1. WHEN 客户端对集合执行 `PROPFIND` 取 CTag THEN System SHALL 在 1 秒内返回（窗口内不超过 1000 个条目的常规数据量）。
2. WHEN 客户端 `PUT` 或 `DELETE` 单个资源 THEN System SHALL 在 2 秒内完成，不含 bot 放行尝试的异步部分。
3. WHEN 多个日历应用同时轮询 THEN System SHALL 对同一账号在短时间内复用同一次窗口计算结果，复用时间不超过 5 秒，且不得跨账号复用。

### 非功能需求 2：可靠性

1. WHEN 某一来源（例如例程展开）失败 THEN System SHALL 只让该来源缺失，不使整个集合请求失败，与 004.10 的降级原则一致。
2. WHEN 回写过程中服务端重启或事务失败 THEN System SHALL 整体回滚该资源的写入，不留下半个改动。
3. WHEN 夏令时切换 THEN System SHALL 保持时间点正确，全天条目日期不漂移。

### 非功能需求 3：可维护性

1. WHEN 新增可回写的条目类型 THEN System SHALL 只需在回写映射表增加一行并补测试，不改动协议层。
2. WHEN 问题排查 THEN System SHALL 按同步账号 ID 和资源 ID 记录结构化日志（不含凭据和请求体），并区分协议错误、校验拒绝、映射忽略。
3. WHEN 新增 iCalendar 解析 THEN System SHALL 与现有输出代码共享转义与折行规则，并有往返测试。

## 成功定义

- 在 macOS 或 iOS 的系统日历里添加同步账号后，能看到 OutcomeGo 的安排，拖动待办和单次安排后，OutcomeGo 里对应记录的时间随之变化。
- 在系统日历里新建事件，OutcomeGo 里出现对应待办；删除该事件，待办被取消且可恢复。
- 不支持回写的类型（bot 任务、人工任务、目标标题等）被拖动或改名后，日历应用在下次同步时恢复原样，OutcomeGo 里没有任何改动。
- Android 和 iOS 能创建、查看、轮换、撤销 ICS 订阅与同步账号，密码和地址不落盘。
- 现有 ICS 订阅的测试全部保持通过。
- 至少在 Apple 日历（macOS 或 iOS）和一款 Android CalDAV 客户端（DAVx5）上完成真实客户端验收。
