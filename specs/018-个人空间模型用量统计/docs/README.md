# 验收场景与补充说明 - 个人空间模型用量统计（018）

本目录存放 `018-个人空间模型用量统计` 的端到端验收场景与联调检查清单，供开发、自测与终审逐项核对。

---

<a id="s1"></a>
## 场景 S1：多链路采集与任务分类准确性

- **对应需求**：`requirements.md` [需求 1](../requirements.md#r1)
- **验证步骤**：
  1. 在个人空间发起一次普通 Bot 私聊对话 → 检查 `outcomego_model_usage_record` 新增记录包含实际 `providerId`、`modelId`、`taskType = "chat"` 与正确 Token 数。
  2. 触发一次定时/事件例程（`Run.origin = "routine"`）→ 检查记录 `capability = "routine"`、`taskType = "routine"`，即使例程内部调用了浏览器/云电脑工具也归类为 `routine`。
  3. 发起一次触发桌面/浏览器工具（`screen_*` / `browser_*` / `desktop_*`）或 `desktopRequired = true` 的云电脑操作对话 → 检查记录 `taskType = "cloud_computer"`，且数据库中不包含任何提示词或工具参数正文。
  4. 触发一次后台辅助推理（如目标简报/审阅/摘要 `outcome-inference.ts`）→ 检查记录 `spaceMode = "personal"`、`taskType = "other"` 且记录了实际使用的 `utilityModel` 或全局模型。
  5. 插入一条模拟历史数据（`providerId = null, modelId = null, taskType = null`，关联或未关联 `Run`）→ 查询明细不报错，优先从 `Run` 回填，否则归入“未知模型”并按 `capability` 合理归类。

<a id="s2"></a>
## 场景 S2：周期过滤、四维拆分与边界状态

- **对应需求**：`requirements.md` [需求 2](../requirements.md#r2)
- **验证步骤**：
  1. 准备跨今日、近 7 天、近 30 天、本月与更早时间的测试记录，覆盖至少 2 个模型、2 个 Bot（含 1 个已删除 Bot 与 1 条 `botId = null` 后台记录）以及全部 4 种 `taskType`。
  2. 分别以 `period=today|7d|30d|current_month|all` 和 `tzOffsetMinutes=-480` 请求 `GET /api/workspace/token-usage/details`：
     - 断言 `summary.totalTokens` 等于 `byPeriod`、`byModel`、`byBot`、`byTaskType` 各自所有项 `totalTokens` 之和；
     - 断言各分桶粒度正确（`today` 按小时、`7d`/`30d`/`current_month` 按天、`all` 按月）。
  3. 混入 1 条 `usageStatus = "unknown"` 记录 → 断言返回 `status = "partial"`、`summary.unknownInvocationCount = 1`，且已知记录的汇总与拆分照常返回。
  4. 查询无记录时间段 → 返回 `status = "empty"`、`totalInvocationCount = 0`。
  5. 切换服务端环境为企业空间（`OUTCOMEGO_SPACE_MODE=enterprise`）并请求 `GET /api/workspace/token-usage/details` → 严格返回 HTTP `403`（`enterprise_model_managed_by_hub`）；同时验证 `GET /api/workspace/token-usage` 仍严格遵守 `017.2` 白名单。

<a id="s3"></a>
## 场景 S3：桌面 / Web 端模型页卡片与详细统计

- **对应需求**：`requirements.md` [需求 3](../requirements.md#r3)
- **验证步骤**：
  1. 个人空间打开“设置 → 模型”：顶部展示用量汇总卡片，下方原有服务商、模型、推理强度、专用模型、图片生成配置全部完整可用。
  2. 切换周期（今日 / 近 7 天 / 近 30 天 / 本月 / 全部），卡片数值与调用次数实时更新。
  3. 点击“查看详细统计”，依次切换“按周期 / 按模型 / 按 Bot / 按任务类型”四个视图，核对数字、占比条、空状态、部分未知提示条与手动刷新按钮。
  4. 切换中/英文语言，确认无硬编码未翻译文本。
  5. 切入企业空间，确认模型设置页仍只展示 `EnterpriseTokenUsageSettings`，不出现个人详细统计入口。

<a id="s4"></a>
## 场景 S4：iOS 与 Android 端同步验收

- **对应需求**：`requirements.md` [需求 4](../requirements.md#r4)
- **验证步骤**：
  1. iOS 端进入 `Settings → Model`，验证顶部用量汇总卡片与 `PersonalTokenUsageDetailView` 四个维度切换、周期切换、加载/空/部分未知/错误重试状态正常。
  2. Android 端进入“设置 → AI 模型”页面，验证顶部用量汇总卡片与 `PersonalTokenUsageDetailScreen` 四个维度切换、周期切换、中英文切换正常，且 `bash scripts/android/package-debug.sh` 构建通过。
  3. iOS 与 Android 切入企业空间后，确认仍然仅显示既有企业只读 Token 用量页，无任何模型配置或个人拆分泄露。
