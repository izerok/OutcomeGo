# 019-外发通知渠道 需求

设计见 [design.md](design.md)，任务与验证见 [tasks.md](tasks.md)。

## 背景

已有外发通知渠道为钉钉群机器人、飞书群机器人、Bark（iOS）。安卓推送、Telegram、企业微信、微信（经第三方转发）、Discord、邮件等触达面缺失。本规格一次补齐净值大于 0 的 8 个渠道，全部为单向外发，不做 IM 双向。

## 渠道与配置字段

| 渠道 | 插件 key | 配置字段（secret 标 *） | 服务器 |
|---|---|---|---|
| ntfy | `ntfy-notify` | topic*、服务器地址（可选）、访问令牌*（可选） | 留空官方 ntfy.sh，可自建 |
| Telegram | `telegram-notify` | bot token*、chat ID、代理地址*（可选） | 官方 Bot API，仅外发 |
| 企业微信群机器人 | `wecom-notify` | webhook key* | 官方 |
| Gotify | `gotify-notify` | 服务器地址、应用令牌* | 必须自建 |
| PushPlus | `pushplus-notify` | token* | 官方（第三方转发到微信） |
| Server酱 | `serverchan-notify` | SendKey* | 官方（第三方转发到微信） |
| Discord | `discord-notify` | webhook URL* | 官方 |
| SMTP 邮件 | `smtp-notify` | 主机、端口（可选）、加密方式（可选）、用户名（可选）、密码*（可选）、发件人、收件人 | 用户邮件服务商 |

## 功能需求

1. 每渠道为独立插件包，与钉钉/飞书/Bark 同构：`plugin.json`（setup 字段/secret、`notifications.deliverTool`）、`connector/server.ts`、`locales/zh-CN.json`、原创图标与 `assets/SOURCES.md`、`upstream.json`。
2. 投递逻辑复用共享层 `_shared/notification-webhook.ts`（`deliver_notification` 工具、URL 校验、成功码、脱敏、限流、重试分类）；渠道差异（请求体、请求头、成功判定、错误码映射）以配置形式进入共享层，不复制投递逻辑。SMTP 非 HTTP，复用共享层的限流器与结果类型，发送能力复用 email 插件已用的 nodemailer 传输。
3. 密钥字段 `secret: true` 不回显；错误消息不得回显密钥、webhook URL 或通知正文。
4. 自建服务器（ntfy/Gotify）公网必须 HTTPS，明文 HTTP 只接受局域网地址（沿 Bark 规则）。
5. Telegram 只外发：不长轮询、不读消息；支持可选代理出站（http/https/socks5）。
6. PushPlus/Server酱 为第三方转发，安装步骤须明示通知文本经过第三方服务器。
7. 中英双语：`plugin.json` 英文源文案 + `locales/zh-CN.json` 全覆盖，并同步 `packages/plugins/src/translations.ts`、iOS `PluginTranslations.json`、iOS 图标 imageset、marketplace 插件计数。
8. 通知分类映射：`action` 类在 ntfy/Gotify 提升优先级，其余渠道标题+正文直达；Discord 正文加粗标题且总长不超过 2000 字符。

## 非目标

- IM 双向（入站驱动 bot、审批卡回调）不在本规格内。
- QQ 渠道不做。
- 不改服务端 `plugin-notifications/` 订阅/分类/重试逻辑。
