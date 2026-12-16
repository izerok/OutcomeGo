# 需求文档 - 个人空间模型用量统计（018）

状态：Implemented & Verified

[总览](README.md) · [设计](design.md) · [任务清单](tasks.md) · [验收场景](docs/README.md)

## 简介

个人独立部署 OutcomeGo 的用户需要自行承担上游模型服务商的 API Key 费用或订阅额度消耗，但目前在桌面/Web、iOS 和 Android 客户端的“模型”设置页中，用户只能配置服务商与模型，无法直观看到自己的 Token 消耗规模，也无法定位究竟是哪个模型、哪个 Bot 还是哪类任务（日常对话、定时例程、云电脑桌面/浏览器操作、后台摘要规划等）消耗了最多 Token。

同时，底层虽然在 `017.2` 中建立了 `ModelUsageRecord` 表，但仍存在三项缺口：
1. `ModelUsageRecord` 未落库实际命中的 `providerId` / `modelId` 与细粒度 `taskType`；
2. 个人模式下的后台辅助推理（如 `outcome-inference.ts`）尚未向 `ModelUsageRecord` 写入计量记录；
3. 本地聚合接口未支持时间周期过滤、部分未知容错以及多维度分组拆分，且客户端图形界面仅在企业空间开放了只读用量视图。

本规格面向使用**个人空间**的桌面/Web、iOS 与 Android 用户，补齐从采集、存储、聚合接口到三端 UI 的完整闭环，同时保证与企业空间 `017.2` 管控红线彻底隔离。

## 术语表

- **System**：OutcomeGo 主仓系统（含 `packages/db`、`packages/contracts`、`packages/client-core`、`mobile/shared`、`apps/computer`、`apps/worker`、`apps/server`、`apps/desktop`、`apps/ios`、`apps/android`）。
- **个人空间（Personal Space）**：客户端直连独立 OutcomeGo Server 的运行模式（`spaceKind === "personal"`）。
- **企业空间（Enterprise Space）**：经“连接到企业”接入 OutcomeGo Hub 的运行模式（`spaceKind === "enterprise"`），受 `017.2` 红线约束。
- **统计周期（Period）**：用户选择的时间范围，包括 `today`（今日）、`7d`（近 7 天）、`30d`（近 30 天）、`current_month`（本月）与 `all`（全部），按客户端本地时区切分自然日/月边界。
- **任务类型（Task Type）**：个人空间用量统计的互斥业务分类，固定分为四类：`chat`（对话）、`routine`（例程）、`cloud_computer`（云电脑）、`other`（其他/后台）。
- **部分未知状态（Partial Usage）**：在选定周期内既有成功上报 Token 的记录（`usageStatus = "known"`），又存在上游未返回 Token 字段的记录（`usageStatus = "unknown"`）时的诚实展示态——展示已知合计，并明确标注未计入的调用次数，绝不将未知强行算作 `0` 或整页隐藏已知数字。

## 范围说明

### In Scope

- 扩展 `ModelUsageRecord` 与 `usage.reported` 采集协议，持久化记录实际命中的 `providerId`、`modelId` 与归一化 `taskType`。
- 补齐个人模式下主推理、ACP 运行时、例程、云电脑操作及服务端后台辅助推理（`outcome-inference.ts`）的本地计量写入。
- 新增个人空间专用多维用量聚合服务与接口 `GET /api/workspace/token-usage/details`，支持按周期筛选以及按**周期趋势 / 模型 / Bot / 任务类型**四个维度拆分统计。
- 在**桌面 / Web、iOS、Android**三端个人模式的“模型”设置页增加**用量汇总卡片**，并提供进入/展开**详细统计视图**的交互（支持切换统计周期和四个拆分维度）。
- 保证历史数据向后兼容（对升级前无 `providerId`/`modelId`/`taskType` 的旧记录优雅回退或标注未知）以及企业空间 `017.2` 红线零回归。

### Out of Scope

- 法币账单核算、单价表维护、余额抓取或预算熔断（不猜算上游真实账单金额）。
- 企业空间员工端展示模型名、服务商、Bot 拆分或任务拆分（企业空间严格维持 `017.2` 的只读总计白名单）。
- CSV/Excel 导出或跨服务器多实例合并统计。
- 修改 `apps/cli` 现有 `outcomego model usage` 契约（保持向后兼容即可）。

---

## 需求

<a id="r1"></a>
### 需求 1：全链路采集模型维度与任务类型

**用户故事：** 作为个人空间用户，我希望系统在每次模型调用完成时准确记录实际使用的服务商、模型、归属 Bot 以及所属任务类型（对话、例程、云电脑、其他后台），以便后续统计真实反映各场景的消耗。

#### 验收标准

1. WHEN 个人空间执行一次主推理或 ACP 会话推理并产生 `usage.reported` 事件 THEN System SHALL 在事件与 `ModelUsageRecord` 中记录实际命中的 `providerId`、`modelId`（若运行时未显式提供则回退到对应 `Run` 的 `inferenceProvider`/`inferenceModel`）以及 `taskType`，并沿用 `invocationId` 幂等去重。
2. WHEN 系统根据运行上下文归类 `taskType` THEN System SHALL 按确定且互斥的优先级将每条记录归入唯一分类：
   - 触发源为例程/事件（`Run.origin` 为 `routine` 或 `event`，或 `capability === "routine"`）→ `routine`（例程）；
   - 否则若本次运行显式要求桌面环境（`Run.desktopRequired === true`）、或本次调用使用了云电脑/桌面/浏览器操作工具（`usedCloudComputerTool === true`）、或定向运行在独立云电脑桌面任务上 → `cloud_computer`（云电脑）；
   - 否则若触发源为私聊/群聊等常规对话交互（`Run.origin` 为 `user`/`group`/`agent`/`connector`/`broadcast`/`handoff_resume`/`background_revival`）→ `chat`（对话）；
   - 其余场景（目标规划 `outcome`/`outcome_thread`、`bootstrap`、后台辅助 `utility`、摘要压缩、记忆提取、系统级后台调用等）→ `other`（其他/后台）。
3. WHEN 个人空间触发后台辅助推理（`outcome-inference.ts` 中的目标简报、审阅、摘要或 `utilityModel` 调用） THEN System SHALL 从 `/inference` 响应提取实际模型与 Token 用量，并写入 `ModelUsageRecord`（`spaceMode = "personal"`、`taskType = "other"`），严禁记录提示词或回复正文。
4. WHEN 读取升级前已存在的历史 `ModelUsageRecord` 记录（`providerId`、`modelId` 或 `taskType` 为 `null`） THEN System SHALL 优先通过关联的 `Run` 字段推导模型与任务类型；无法推导时归类为“未知模型”或按 `capability` 回退分类，不得报错或丢弃记录。

[设计 §2.3](design.md#s2-3) · [设计 §3.2](design.md#s3-2) · [任务 1.1–1.3](tasks.md#t1-1) · [验收场景 S1](docs/README.md#s1)

---

<a id="r2"></a>
### 需求 2：按周期聚合与四维拆分统计接口

**用户故事：** 作为个人空间用户，我希望按常用时间周期（今日、近 7 天、近 30 天、本月、全部）查询我的 Token 用量汇总，并能按周期趋势、模型、Bot、任务类型四个维度查看精确拆分和占比。

#### 验收标准

1. WHEN 客户端调用个人空间详细用量接口 `GET /api/workspace/token-usage/details` 并传入 `period`（`today` | `7d` | `30d` | `current_month` | `all`，默认 `30d`）与可选 `tzOffsetMinutes` THEN System SHALL 严格按对应时间窗口过滤 `ModelUsageRecord.occurredAt` 并返回汇总统计（总 Token、输入 Token、缓存输入 Token、输出 Token、推理 Token、调用次数、未知计量次数、更新时间）。
2. WHEN 接口计算多维明细 THEN System SHALL 返回以下四组结构化拆分数据，且每组已知 Token 之和与汇总 `totalTokens` 严格一致：
   - **按周期趋势（`byPeriod`）**：`today` 按小时分桶，`7d`/`30d`/`current_month` 按自然日分桶，`all` 按自然月分桶；
   - **按模型（`byModel`）**：按 `(providerId, modelId)` 分组并附带友好展示名，按总 Token 降序排列；
   - **按 Bot（`byBot`）**：按 `botId` 分组并关联当前 Bot 名称，`botId = null` 归入“系统 / 后台任务”，已删除 Bot 标注“已删除的机器人”，按总 Token 降序排列；
   - **按任务类型（`byTaskType`）**：固定包含 `chat`（对话）、`routine`（例程）、`cloud_computer`（云电脑）、`other`（其他/后台）四类及其占比。
3. WHEN 选定周期内同时存在 `known` 与 `unknown` 计量记录 THEN System SHALL 返回 `status = "partial"`，照常统计已知记录的精确 Token 总和与各维度拆分，同时返回 `unknownInvocationCount` 以便前端明确提示；WHEN 选定周期内没有任何调用记录 THEN System SHALL 返回 `status = "empty"`；WHEN 存在调用记录但全部为 `unknown` THEN System SHALL 返回 `status = "unknown"` 且 Token 值为 `null`（绝不填 `0`）。
4. WHEN 任何客户端在企业空间（`spaceKind === "enterprise"`）请求 `GET /api/workspace/token-usage/details` THEN System SHALL 立即返回 HTTP `403`（错误码 `enterprise_model_managed_by_hub`），且既有企业接口 `GET /api/workspace/token-usage` 的返回字段与行为保持 100% 不变。

[设计 §3.3](design.md#s3-3) · [设计 §4.2](design.md#s4-2) · [任务 2.1–2.2](tasks.md#t2-1) · [验收场景 S2](docs/README.md#s2)

---

<a id="r3"></a>
### 需求 3：桌面 / Web 端“模型”页用量汇总卡片与详细统计

**用户故事：** 作为桌面端或 Web 端个人空间用户，我希望打开“设置 → 模型”即可在顶部看到简洁的用量汇总卡片，并能一键展开或打开按周期、模型、Bot、任务类型拆分的详细统计，同时不影响原有模型配置体验。

#### 验收标准

1. WHEN 个人空间用户打开桌面端或托管/非托管 Web 端的“设置 → 模型”页面 THEN System SHALL 在模型设置页顶部展示**用量汇总卡片**，包含周期切换器（今日 / 近 7 天 / 近 30 天 / 本月 / 全部）、总 Token、输入/输出 Token（及缓存/推理细分提示）、调用次数、刷新按钮和“查看详细统计”入口。
2. WHEN 用户点击“查看详细统计” THEN System SHALL 展示详细统计视图（支持切换 **按周期 / 按模型 / 按 Bot / 按任务类型** 四个分页），以列表与可视化占比条（按周期维度支持柱状/趋势条）清晰呈现每项的 Token 总量、输入/输出拆分、调用次数与占比；切换统计周期时汇总卡片与详细统计联动更新。
3. WHEN 接口加载中、周期内无记录、存在部分未知记录或请求失败 THEN System SHALL 分别展示加载态、空状态提示、部分未统计说明条或带“重试”按钮的错误提示，且绝不阻塞页面下方的服务商/模型配置操作。
4. WHEN 用户处于企业空间 THEN System SHALL 继续仅展示 `EnterpriseTokenUsageSettings`，不渲染个人模型设置与个人详细统计入口。

[设计 §3.1](design.md#s3-1) · [设计 §3.4](design.md#s3-4) · [任务 3.1](tasks.md#t3-1) · [验收场景 S3](docs/README.md#s3)

---

<a id="r4"></a>
### 需求 4：iOS 与 Android 端同步实现汇总卡片与详细统计

**用户故事：** 作为使用 iOS 或 Android 客户端的个人空间用户，我希望在移动端的“模型”设置页中也能看到与桌面端一致的用量汇总卡片，并可进入原生详细统计页按周期、模型、Bot、任务类型查看消耗明细。

#### 验收标准

1. WHEN 个人空间用户在 iOS 端打开 `Settings → Model`（`ModelSettingsView`） THEN System SHALL 在页面顶部 Section 展示**用量汇总卡片**（周期切换、总 Token、输入/输出 Token、调用次数、部分未知提示）以及进入 `PersonalTokenUsageDetailView` 的导航入口，在详情页内支持分段切换 **按周期 / 按模型 / 按 Bot / 按任务类型** 查看明细与占比。
2. WHEN 个人空间用户在 Android 端打开“设置 → AI 模型”相关设置页 THEN System SHALL 通过 KMP 共享契约（`mobile/shared`）与 `LiveFeatureGateway` 拉取 `/api/workspace/token-usage/details`，在顶部展示**用量汇总卡片**并支持导航进入 `PersonalTokenUsageDetailScreen`，按 **按周期 / 按模型 / 按 Bot / 按任务类型** 四个维度展示拆分与周期切换。
3. WHEN iOS 或 Android 客户端处于企业空间 THEN System SHALL 继续隐藏模型配置及个人多维统计入口，仅保留既有的 `EnterpriseTokenUsageView` / `EnterpriseTokenUsageScreen`。
4. WHEN iOS、Android 或桌面/Web 切换中英文界面语言 THEN System SHALL 完整呈现对应语言的标题、周期名称、任务类型标签（对话 / 例程 / 云电脑 / 其他后台）与状态提示。

[设计 §3.1](design.md#s3-1) · [设计 §3.4](design.md#s3-4) · [任务 3.2–3.3](tasks.md#t3-2) · [验收场景 S4](docs/README.md#s4)

---

## 非功能需求

### 非功能需求 1：性能与查询效率

1. WHEN 个人空间单机累积 10 万条以内的 `ModelUsageRecord` 并查询任意周期明细 THEN System SHALL 借助 `(spaceMode, spaceId, occurredAt)` 索引在数据库层或轻量流式聚合中完成统计，接口 P95 响应时间不超过 500ms。
2. WHEN 用户打开“模型”设置页 THEN System SHALL 异步加载用量汇总卡片，不阻塞服务商和模型列表的首屏渲染。

### 非功能需求 2：兼容性与隐私安全

1. WHEN 服务端或客户端单独升级（例如旧版 `computer` 未上报 `providerId`/`modelId` 或旧版服务器未提供 `/details` 接口） THEN System SHALL 平滑降级，不破坏聊天执行和原有模型设置；若前端遇到旧服务端返回 `404`，汇总卡片应展示温和的“当前服务端版本暂不支持详细用量统计”提示而非崩溃。
2. WHEN 采集或查询任何用量数据 THEN System SHALL 严格遵守无正文泄露原则，不落库、不返回提示词内容、模型输出文本、工具参数正文或 API Key。
3. WHEN 运行在企业空间 THEN System SHALL 确保企业只读白名单、Hub 003 上报格式及全端模型入口隐藏保持 100% 零回归。

### 非功能需求 3：可维护性

1. WHEN 后续新增任务类型或调用链路 THEN System SHALL 通过单一共享分类函数（`classifyUsageTaskType`）与统一契约类型（`PersonalTokenUsageDetailsView`）扩展，避免前后端各自硬编码分类逻辑。

## 成功定义

- 个人空间新产生的对话、例程、云电脑及后台辅助调用均能准确落库 `providerId`、`modelId` 与 `taskType`。
- `GET /api/workspace/token-usage/details` 在 5 个周期与 4 个拆分维度下汇总与分项数值完全自洽，且在企业空间严格返回 `403`。
- 桌面/Web、iOS、Android 三端个人“模型”设置页均上线用量汇总卡片与四维详细统计页面，中英文文案完整，并通过对应单元测试、数据库集成测试及回归验收。
