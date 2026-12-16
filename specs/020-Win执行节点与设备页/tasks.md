# 任务与验证

- T1 Win workflow 出 NSIS 包+SHA+prerelease（SmartScreen 引导）。验证：Actions windows run 成功、artifact exe 与 SHA 核对、app-update.yml owner=izerok。
- T2 Win shell PowerShell 分流+能力上报。验证：桌面单测分流选择与 report 组装。
- T3 能力落库（schema+迁移+enroll/heartbeat）。验证：服务端测试落库与旧端兼容。
- T4 派活拦截+改派。验证：测试不匹配不下发、details alternatives、改派入队、取消。
- T5 设备页三端。验证：devices 聚合测试、组件三态测试、真渲染截图逐面目检（桌面/移动/空/离线/不匹配/深色）、Android QA 与 iOS 构建绿。
- T6 离线队列。验证：测试幂等、24h 过期、按序下发、unknown。
- T7 独立对抗 review 后修复，CI 全绿，分支推送。Win 真机未验如实标注，好用等用户确认。
