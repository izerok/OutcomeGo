# 设计文档 - 多服务器保存与切换

状态：Draft，与 [requirements.md](requirements.md) 需求 1–3 对应。

## 1. 模型

`SavedServer`：`id`（地址+用户派生或 UUID）、`name`、`server`（规范化地址）、`username`、`userID`、`mode`、`lastUsedAt`，及登录态 token。token 不进普通偏好存储：iOS 存 Keychain（沿用 `SecureSession` service，按条目 account 分存，`current` 条目保持兼容供通知/意图扩展读取）；桌面存 main 进程 0600 文件（扩展 `auth-token-store` 模式）。

## 2. iOS

- `SecureSession` 扩展多条目读写；`clear()` 语义收窄为清当前会话，删除服务器单独清条目，避免误删全表。
- `AppStore` 新增 `savedServers`、`switchServer(_:)`、`removeServer(_:)`、`renameServer(_:name:)`；切换复用 `completeConnection` 的 bootstrap 验证与推送 retire/bind，验证失败保留原会话。
- 登录成功（`completeConnection`）自动 upsert 条目并更新 `lastUsedAt`。
- 账号/设置页新增「服务器」区块：列表、当前标识、切换、添加、删除、重命名。
- 缓存：沿用现有 ownership/清理策略，切换时明确清理或按服务器隔离，不串台。

## 3. 桌面端

- main 进程保存服务器列表与 token（0600 文件，旧单 token 迁移为第一条）；preload 暴露列表/切换/删除 IPC。
- renderer 设置/账号区新增服务器列表 UI；切换走现有登录态注入与数据重连路径，bootstrap 验证失败保留原会话。
- 本地部署模式与远程服务器在列表中区分标识。

## 4. Android

评估会话存储结构后决定最小版范围，缺口记入 tasks.md。

## 5. 文案

新增 UI 文案走各端现有 L10n/i18n 机制，中英双语。

## 6. 验证

- 桌面：typecheck + 相关测试。
- iOS：推分支后用 `ios-unsigned` workflow 指定 ref 构建验证。
- 真机双服务器切换验收由用户执行，清单见 tasks.md。
