# 任务文档 - 多服务器保存与切换

与 [requirements.md](requirements.md)、[design.md](design.md) 逐项对应。

- [ ] T1 iOS：`SavedServer` 模型 + `SecureSession` 多条目（设计 §1–2，需求 1）
- [ ] T2 iOS：`AppStore` 切换/删除/重命名/登录自动保存（设计 §2，需求 1–2）
- [ ] T3 iOS：账号/设置页服务器列表 UI + 双语文案（设计 §2、§5，需求 3）
- [ ] T4 桌面：main 存储与 IPC + 旧 token 迁移（设计 §1、§3，需求 1）
- [ ] T5 桌面：renderer 服务器列表 UI + 切换（设计 §3、§5，需求 2–3）
- [ ] T6 Android：评估与最小版或缺口记录（设计 §4）
- [ ] T7 验证：桌面 typecheck/测试、iOS 分支 workflow 构建（设计 §6）
- [ ] T8 提交推 fork 分支 `feat/server-switching`（不合默认分支，等用户验收）

## 用户验收清单

1. 登录服务器 A，确认列表出现 A 且标为当前。
2. 添加服务器 B 登录，列表两条，当前为 B。
3. 点 A 一键切换，无需输密码，数据为 A 的 bot/聊天。
4. 重启 App，列表仍在，当前服务器正确。
5. 重命名、删除一条，删除后 token 与缓存清除。
