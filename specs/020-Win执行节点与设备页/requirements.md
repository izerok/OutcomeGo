# 需求

- R1 Win 节点：NSIS 未签名包（fork CI windows runner 出包，附 SHA 与 SmartScreen 引导），登录后自动 enroll 成为执行节点；shell 走 PowerShell，文件/浏览器可用；iMessage/通讯录/Chrome 导入/桌面键鼠无（darwin 门控事实）。设计 design.md §1，任务 tasks.md T1/T2。
- R2 能力声明：节点 enroll/心跳上报平台、shell 类型、版本与 7 项能力布尔，中心落库，设备页展示为能力标签。design §2，T3。
- R3 派活拦截：派活前按目标节点能力校验，不匹配不下发，回结构化错误（含缺失能力与可改派节点）；用户界面出浅绿提示条可改派/取消，不静默降级。design §3，T4。
- R4 设备页：设置一级入口+左栏状态点；中心/执行节点/界面客户端三组；在线点/平台/能力标签/当前任务/最后活跃；改名/踢下线（吊销凭据或 Session，审计）；桌面+iOS+Android；深浅主题；空/离线/不匹配三态。design §4，T5。
- R5 离线排队：节点离线派活入队明示等待，24h 过期标失败，幂等键防重放，重连按序下发，执行中断线标结果未知不自动重跑。design §5，T6。
- 不做：配对码、Win Chrome 导入、Win 桌面键鼠、目录白名单 UI。
