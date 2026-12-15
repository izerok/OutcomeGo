# 019-外发通知渠道 设计

需求见 [requirements.md](requirements.md)，任务与验证见 [tasks.md](tasks.md)。

## 同构模式

每渠道插件包与 Bark 一致：`plugin.json` 声明一个 stdio 连接，`notifications: { deliverTool: "deliver_notification", platform, maxTextChars }`；connector 只做渠道适配（配置校验、请求构造、错误码映射），投递、限流、超时、重定向拒绝、脱敏全部在共享层。服务端订阅面零改动。

## 共享层扩展（`_shared/notification-webhook.ts`）

为容纳 8 个渠道的差异，共享层新增四个可选配置面，既有三渠道行为不变：

1. `headers(secret, notification)`：Gotify 的 `X-Gotify-Key`、ntfy 的 `Authorization: Bearer`。
2. `successOnHttpOk`：平台以裸 HTTP 成功确认投递（Discord 204、Gotify/ntfy 返回创建的消息对象）；错误体仍走 `responseCode`/`responseFailure`。
3. `retryAfterSeconds(body)`：从响应体读取平台给出的重试延迟（Telegram `parameters.retry_after`、Discord `retry_after`）；HTTP 429 时先读体再分类。
4. `parseNotificationServerUrl(value, { defaultUrl, pathSuffix })` 与 `isLocalNotificationHost`：从 Bark 抽出「官方默认/自建、公网 HTTPS、局域网 HTTP」规则，Bark/ntfy/Gotify 共用；`createDeliveryRateLimiter` 抽出滚动窗口限流，SMTP 复用。

## 各渠道适配要点

- **ntfy**：JSON 发布到服务器根路径 `{topic,title,message,priority}`，`action` 优先级 4、其余 3；topic 即公共服务器上的凭据，按 secret 处理并校验字符集；错误体 `code` 按 401xx/403xx/400xx 分类。
- **Telegram**：`POST /bot<token>/sendMessage`，`disable_web_page_preview`；chat ID 支持数字（群聊负数）与 `@频道名`；代理经 Bun fetch 的 `proxy` 选项透传；限流 1 条/秒 + 20 条/分钟；401/400 chat not found/403 分别给修复指引。
- **企业微信**：`POST /cgi-bin/webhook/send?key=`，文本消息；`errcode` 93000 为 key 无效，45009 为限流；20 条/分钟。
- **Gotify**：`POST {server}/message`，`X-Gotify-Key` 头；`action` 优先级 8、其余 5；服务器必填。
- **PushPlus**：`POST /send`，`template: "txt"`，成功码 200。
- **Server酱**：`POST /{SendKey}.send`，`{title,desp}`，成功码 0。
- **Discord**：只接受官方 webhook URL（discord.com/discordapp.com 及 canary/ptb 子域，`/api/webhooks/<id>/<token>`，无 query）；`content` 加粗标题并截断 2000 字符；204 为成功，10015 为 webhook 不存在。
- **SMTP**：nodemailer 传输（与 email 插件同一依赖与配置形态：`secure`/`requireTLS`/超时）；加密方式 `starttls`（默认，587）/`ssl`（465）/`none`；错误按 `EAUTH`/`EENVELOPE`/连接类/`4xx` 分类，原始传输错误不回显（可能含用户名）。

## 登记面

新增插件须同步五处（Bark 曾漏三处致 CI 红三轮）：插件包本身、`packages/plugins/src/translations.ts`、iOS `PluginTranslations.json`（由 `apps/ios/scripts/export-plugin-translations.ts` 生成）、iOS `Plugin-<key>.imageset`、marketplace 测试计数与 key 清单。catalog 由 `packages/plugins/scripts/generate.ts` 自动发现，无需手工登记。
