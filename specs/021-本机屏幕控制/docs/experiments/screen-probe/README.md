# screen-probe

独立的 Swift 探测程序，用来量屏幕捕获与"只传变化"的几种做法的开销。**不属于任何构建目标，不被仓库的任何代码引用。**

## 隐私

画面只在内存里计算体积，不落盘、不上传，只打印尺寸与耗时。运行需要给终端应用授予"屏幕录制"权限，授权后需要重开终端。

## 编译

需要 macOS 与命令行工具里的 Swift（调研时为 6.2.4）：

```bash
swiftc -swift-version 5 -O main.swift -o screen-probe \
  -framework ScreenCaptureKit -framework VideoToolbox -framework CoreMedia -framework ImageIO
```

## 运行

```bash
./screen-probe shot          # 主显示器单帧捕获耗时与 JPEG/PNG 体积
./screen-probe diag 8        # 静止诊断：对比系统报告的脏区域与真实像素变化
./screen-probe stream 20     # 帧流对比，每个阶段 20 秒
```

`stream` 有两种方式：

- 人工：不设环境变量，用系统语音提示你做静止、打字、滚动、切换窗口、播放视频。
- 无人值守：`AUTO_DRIVER=<input-probe 的路径> ./screen-probe stream 20`，由 `../input-probe/main.swift` 的 `act` 驱动器在 TextEdit 里打字、在 Safari 里滚动并播放合成动画、用 Cmd+Tab 切窗口，结束后自动关闭它们并切回原来的应用。它会移动真实鼠标并发送真实按键，运行期间不要操作电脑。

`EXCLUDE_APP="应用名"` 可以把某个应用的窗口排除出捕获。

比较三种策略：

- A：变化门控的整帧 JPEG，最多每 500 毫秒一帧，只在真实像素有变化时发送
- B：只编码真实变化分块的外接矩形
- C：HEVC（2 Mbps）与 H.264（3 Mbps）硬件编码每一个送达的帧

变化判定用真实像素：128×72 的采样点，按 40×40 像素分块，亮度差大于 6 视为变化。**不使用 ScreenCaptureKit 的脏区域**，实验证明它不可信。CPU 是整个程序的合计。画质未评估。

## 状态

- `shot`、`diag`、`stream`：已跑通，结果见 `../../20261216-中继往返延迟与截图体积实测.md`。
- 默认抓主显示器（`CGMainDisplayID()`）。
