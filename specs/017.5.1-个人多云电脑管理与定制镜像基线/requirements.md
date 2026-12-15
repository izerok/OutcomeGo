# 需求文档 - 个人多云电脑管理与定制镜像基线

状态：Draft · 关联：[总览](README.md) · [设计](design.md) · [任务](tasks.md) · [验收场景](docs/README.md)

## 简介与术语

- **个人空间云电脑**：个人独立部署 OutcomeGo Server 下，由用户自行维护并注册的多台 `apps/computer` 运行环境（可位于同一宿主机不同容器、局域网其他主机或远程云主机）。
- **衍生定制镜像**：在主仓标准发布镜像 `outcomego-computer:<version>` 之上叠加岗位工具层（如研发、财务、设计软件）生成的企业专用云电脑镜像，在外部独立打包后导入 Hub。

## 范围

- **In Scope**：
  - 个人模式多云电脑 CRUD 与连通探活 API；
  - 客户端（Desktop/Web 优先，移动端共享 API 契约）个人空间「云电脑管理」设置页与机器人「执行环境/云电脑」选择器；
  - 企业空间客户端“云电脑镜像可用更新提示与自主触发升级”视图（对接 `Hub 004.1`）；
  - 云电脑衍生镜像示例模板 Dockerfile、打包导出脚本（`.tar.gz` + `.sha256`）与基线校验脚本。
- **Out of Scope**：
  - 不在主仓内实现 Hub 侧镜像仓库托管或全企业灰度发布（由 `Hub 004.1` 承担）；
  - 不改变个人模式下默认单机一键部署（`outcomego setup`）的开箱体验。

---

## 需求

<a id="r1"></a>
### 需求 1：个人模式多台云电脑的添加、探活、默认切换与删除

**用户故事：** 作为个人版用户，我希望能在同一套 OutcomeGo Server 中添加多台云电脑（例如一台日常办公机、一台装满开发工具的机器或另一台 NAS/云主机上的云电脑），测试连通状态并随时管理。

#### 验收标准

1. WHEN 处于个人空间（`spaceKind === "personal"`） THEN System SHALL 开放个人云电脑管理 API（列表、新增、更新、连通探活测试、设为默认与删除），允许用户配置名称、`endpointUrl`、`controlToken`、`browserProfileMode`（共享或独立浏览器配置）及可选备注。
2. WHEN 用户添加或修改云电脑 THEN System SHALL 校验 `endpointUrl` 合法性（HTTP/HTTPS）、校验名称与地址不与现有记录冲突，并提供一键连通探活测试（验证 `/health` 与控制令牌有效性），绝不向前端回传明文 `controlToken`。
3. WHEN 用户删除某台云电脑 THEN System SHALL 禁止删除当前唯一默认云电脑；若该电脑仍被一个或多个机器人绑定，System SHALL 返回受影响机器人清单并要求先改绑或确认解绑回默认机后再删除。
4. WHEN 处于企业空间（`spaceKind === "enterprise"`） THEN System SHALL 拒绝所有个人云电脑增删改接口（返回 `403`），继续严格仅接受 Hub 内部同步下发的云电脑清单。

[设计 §2](design.md#s2) · [任务 1.1](tasks.md#t1) · [场景 AC-1](docs/README.md#ac-1)

---

<a id="r2"></a>
### 需求 2：个人模式机器人绑定不同云电脑与独立执行路由

**用户故事：** 作为个人版用户，我希望为不同机器人指定不同的云电脑（例如编程助手用开发机、日常助手用默认机），发消息、操作终端和查看桌面画面都自动路由到该机器人绑定的云电脑。

#### 验收标准

1. WHEN 用户在个人空间打开机器人设置或创建机器人 THEN System SHALL 提供云电脑选择项（默认「跟随默认云电脑」，或从已添加的云电脑列表中指定某一台），保存后持久化至 `Bot.assignedComputerId`。
2. WHEN 向绑定了指定云电脑的机器人发送任务、触发工具执行或打开桌面预览（VNC/Screen） THEN System SHALL 通过已有 `EnvironmentRouter`、`Worker` 与 `ScreenService` 将全部回合执行、文件与屏幕请求准确路由至该云电脑的 `endpointUrl` 与独立 `controlToken`，并遵循其 `browserProfileMode` 配置。
3. WHEN 某台已绑定机器人的非默认云电脑离线或不可达 THEN System SHALL 向用户明确提示该绑定云电脑离线状态与名称，不静默把该机器人的浏览器/文件操作切到其他云电脑导致状态错乱。
4. WHEN 用户未添加额外云电脑（仅默认单机） THEN System SHALL 完整保留现有单主 `OUTCOMEGO_COMPUTER_URL` 体验，零额外配置成本。

[设计 §2/§3](design.md#s2) · [任务 1.2](tasks.md#t2) · [场景 AC-2](docs/README.md#ac-2)

---

<a id="r3"></a>
### 需求 3：企业空间客户端云电脑镜像版本展示与员工自主更新

**用户故事：** 作为企业员工，当管理员为我使用的数字员工发布了新版定制云电脑镜像且允许自主更新时，我希望在客户端看到版本号和更新说明，并在合适时机自行点击更新，且不丢失我的工作区文件。

#### 验收标准

1. WHEN 员工在企业空间查看本人机器人的执行环境信息 THEN System SHALL 展示脱敏后的当前云电脑镜像名称与语义化版本号（如 `研发专用云电脑 v1.0.0`），不暴露底层内网地址、宿主机路径或镜像仓库凭据。
2. WHEN Hub 报告该云电脑存在可自主升级的新版本（`updatePolicy === "USER_OPT_IN"` 或需响应最低版本要求） THEN System SHALL 在客户端展示温和的更新提示与更新日志，并提供「立即更新」操作按钮；若 `updatePolicy === "ADMIN_ONLY"` 则仅展示当前版本，不显示自主更新按钮。
3. WHEN 员工点击「立即更新」 THEN System SHALL 提示“升级期间将短暂排空当前云电脑任务，工作区文件与浏览器登录态将自动保留”，确认后调用 Hub 升级接口并实时展示升级进度（排空中 / 切换镜像 / 探活就绪 / 失败已回滚）。

[设计 §4](design.md#s4) · [任务 2.1](tasks.md#t3) · [场景 AC-3](docs/README.md#ac-3)

---

<a id="r4"></a>
### 需求 4：云电脑衍生定制镜像封装模板、离线打包与基线校验

**用户故事：** 作为企业基础设施打包人员，我希望基于主仓发布的标准云电脑镜像，使用官方衍生模板快速叠装岗位工具并导出标准离线镜像包（`.tar.gz` + `.sha256`），确保导入 Hub 前就已通过全部运行时完整性检查。

#### 验收标准

1. WHEN 企业运维基于主仓标准镜像构建定制云电脑镜像 THEN System SHALL 提供一份标准衍生 Dockerfile 模板（`FROM outcomego-computer:<version>`）与说明文档，示范按“变更频率从低到高”分层安装系统/Python/Node/行业专用工具而不破坏主仓运行时（高频变动的企业知识与脚本建议通过只读卷或 Hub 资产分发而非打进镜像层）。
2. WHEN 运行主仓提供的衍生镜像校验与导出脚本 THEN System SHALL 自动检查镜像是否满足全部硬约束：① 保留 `/app/apps/computer/dist/main.js` 与 `outcomego-computer-entrypoint`；② `/usr/local` 为空（避免运行时挂载卷遮盖）；③ `/usr/share/outcomego/apt-baseline` 与 `/usr/lib/outcomego/build-id` 已刷新；④ 镜像携带可识别的基线元信息标签（`org.outcomego.computer.base-version` 等）；⑤ 容器冒烟启动 `/health` 正常。
3. WHEN 校验通过后执行导出 THEN System SHALL 同时支持三种交付模式：① 直接 `docker push` 到企业 Hub 伴生私有 OCI Registry（自动跳过已存在底座层）；② 生成首次基线全量离线包（`.tar.gz` + `.sha256` + `.manifest.json`）；③ 传入 Hub 导出的 `base-layers.json` 时生成 **OCI 增量层包（`delta.tar.gz`，自动剔除 Hub 伴生 Registry 已包含的父层 `blobs/sha256/*`，仅保留新增层与新 Manifest）**，大幅降低离线摆渡体积与多版本存储占用。

[设计 §5](design.md#s5) · [任务 2.2](tasks.md#t4) · [场景 AC-4](docs/README.md#ac-4)
