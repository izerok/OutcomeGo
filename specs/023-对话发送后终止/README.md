# 023-对话发送后终止

状态：已实现待验收（分支 `pr/stop-after-send`，关联 issue #50）

对话发送后 bot 运行中，用户可在输入框直接停止：单聊点停止即停当前回复；群聊点停止弹出两个选项——「停止当前机器人」只停正在发言的成员这一轮，队列中其它内容不动、后续成员继续接力；「停止全部」整轮终止、不再有下一位接力。桌面/Web、iOS、Android 三端一致，中英双语，停止后在聊天内留下「已由你停止」痕迹。

- 需求：[requirements.md](requirements.md)
- 设计：[design.md](design.md)
- 任务：[tasks.md](tasks.md)
