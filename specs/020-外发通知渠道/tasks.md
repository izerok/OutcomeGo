# 020-外发通知渠道 任务

需求见 [requirements.md](requirements.md)，设计见 [design.md](design.md)。

## 任务

- [x] 共享层扩展：`headers`、`successOnHttpOk`、`retryAfterSeconds`、`parseNotificationServerUrl`、`createDeliveryRateLimiter`；Bark 改用共享服务器 URL 解析（行为不变）。
- [x] 8 个插件包：ntfy / telegram / wecom / gotify / pushplus / serverchan / discord / smtp（plugin.json、connector、locales、图标、SOURCES、upstream）。
- [x] 登记面同步：translations.ts、iOS PluginTranslations.json、iOS imageset ×8、marketplace 计数 34→42。
- [x] 单测 `packages/plugins/test/notify-channels.test.ts`：每渠道请求构造/成功码/失败路径/密钥不回显/打包登记。
- [x] mock 验证：本地 mock server 捕获 7 个 webhook 渠道的路径/头/体；本地 SMTP 对话服务器捕获邮件。
- [x] 真实错误路径：Discord 无效 webhook（10015）、Telegram 无效 token（401，经代理）。
- [ ] ntfy.sh 真发：沙箱出口代理拦截 ntfy.sh（CONNECT 403），未真发；mock 已覆盖请求构造，待有出口环境补验。
- [ ] PushPlus/Server酱/企业微信/Gotify/SMTP 真发：需真实 key/服务器，未真发；mock 已覆盖。
- [x] 视觉 harness：每渠道连接表单 zh/en/小屏截图逐项目检（等值 harness，非真应用）。
- [ ] fork CI 全绿后准备上游 PR（后续阶段，含独立 review）。
