# 设计

## §1 Win 打包与 shell
Electron 既有 NSIS 目标；新增 windows runner workflow 出未签名包+SHA256SUMS+prerelease，更新源指 fork。host shell 按平台分流：win32 用 powershell.exe -NoProfile -NonInteractive -Command，环境捕获在 Win 安全降级；darwin/linux 保持 bash。

## §2 能力模型
能力键 shell/files/browser/desktopControl/imessage/contacts/chromeImport。enroll/heartbeat 的 identity 带 report{platform,shellKind,appVersion,capabilities}，HostMachine 落库（platform/shellKind/appVersion/capabilities/capabilitiesUpdatedAt/revokedAt）。

## §3 派活拦截
工具→所需能力映射在 contracts；server 内部 relay bridge 转发前与 callCapability 校验，能力为 false 回 409 capability_mismatch（details 含缺失能力与 alternatives），写 mismatch 审计供设备页改派/取消。能力未知时 shell/files/browser 放行，消息类按 messages 状态判。

## §4 设备页数据面
GET /api/server-settings/devices 聚合 center/nodes/clients/mismatches（HostMachine+Session+NotificationPresence+PushDevice+队列当前任务）。改名 PATCH machines/:id，吊销 POST machines/:id/revoke，踢客户端 POST devices/clients/:sessionId/kick，改派/取消 POST devices/mismatches/:id/redispatch|dismiss。审计 DeviceAuditLog，不存凭据与命令全文。

## §5 离线队列
HostMachineJob：idempotencyKey 唯一、expiresAt=+24h、status queued/dispatched/completed/failed/expired/unknown。离线派活回 202 明示排队；heartbeat/connect 后按序下发；过期 sweep；中断线 unknown 不重跑。
