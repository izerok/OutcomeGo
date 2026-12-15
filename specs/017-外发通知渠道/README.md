# 017-外发通知渠道

状态：已实现待验收（分支 `feat/notify-channels`）

在已有钉钉群机器人、飞书群机器人、Bark 三个外发通知渠道之外，新增 8 个单向外发通知渠道：ntfy、Telegram（仅外发）、企业微信群机器人、Gotify、PushPlus、Server酱、Discord Webhook、SMTP 邮件通知。全部复用插件通知订阅面（分类 action/result/todo/message、重试限流、投递账），不做 IM 双向对话。

- 需求：[requirements.md](requirements.md)
- 设计：[design.md](design.md)
- 任务：[tasks.md](tasks.md)
