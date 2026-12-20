# BatonPass

> **隔离、可随时接管、带可信审批边界的 macOS Agent 浏览器座席（Glass Seat）**

BatonPass 为外部 AI Agent（通过标准 MCP 协议）提供一组轻量级、内存级隔离的 Web 座席，以非激活毛玻璃浮窗（`NSPanel`）运行在 macOS 桌面上：**Agent 后台操作不抢你当前窗口焦点与剪贴板，你可以随时一键点入接管、编辑并交还（自动同步精确表单增量给 Agent），而高危点击与外部写入则由宿主机可信审批卡（Commit Card）与独立进程 L4/L7 双层气闸把关。**

---

## 核心特性

- **非激活玻璃座席 & 零闪烁多标签**：基于 Electron `type: 'panel'` + `showInactive()` + 独立内存分区（`session.fromPartition(..., { cache: false })`），Agent 后台执行不抢前台焦点、不触碰系统剪贴板、不读取你本机 Chrome/Safari 个人配置。
- **即时人类接管与精确增量同步**：单点玻璃膜即可原子抢占控制权（`Agent → TakingOver → Human`），自动清洗 Agent 残留按键并重放你的第一次点击/滚轮；编辑完点【交还】进入 `Reconciling` 态，在隔离世界中提取脱敏表单增量（`HumanDelta`），Agent 确认（`floor.ack_delta`）后继续协作。
- **后台持续运行 + 腾讯会议式 Mini-HUD 迷你浮窗（PiP）**：支持 `full` / `mini` / `hidden` 三态切换。收起为 `344×248` 迷你浮窗或隐藏到后台时，Agent 租约、全尺寸视口bounds 与后台渲染均保持活跃（零重排、零坐标漂移）；迷你浮窗实时微缩预览页面并叠加青色 Agent 光标，一键【接管】或【展开】，触发审批卡时自动展开完整玻璃窗。
- **Open-Web 默认模式 + Strict Airlock 双档气闸**：
  - **Open-Web（默认）**：任意公网 HTTP(S) 站点开箱即用；独立 `utilityProcess` L4 代理（强制公网 DNS 443/80，拦截所有 IP 字面量、私网/回环、云元数据、`198.18/15`、本地代理端口与 `deniedHosts`）+ L7 跨站写/WebSocket/高熵 GET 外泄拦截 + **Stage A 通用点击前审批**（覆盖 `click`/`click_selector`/`drag`/`press_key` 与反 TOCTOU 复探针）+ 站点包精细 HOLD（GitHub / Notion / Figma）。
  - **Strict Airlock（严格白名单）**：仅放行白名单站点及经人类在顶部可信栏显式授权的会话域名，可通过菜单栏一键切换并安全重启。
- **底部 Dock + 顶部菜单栏双入口 & 零配置 MCP 自动发现**：打包为热联版 `/Applications/BatonPass.app`（底部 Dock 图标与顶部菜单栏并存，点 Dock 图标即可唤回玻璃窗，待审批时菜单栏显示 `⛨` 角标）；暴露标准 **15 工具** MCP stdio 桥接（10 个 Web 座席工具 + 5 个隔离 macOS 座席 `vm.*` 工具），自动发现 `~/.batonpass/live.json`（`0600` + 非 symlink/属主/UDS 校验），重启 App 后外部 Agent 无需重连。
- **隔离虚拟 macOS 座席 + 可视化 GUI Agent / CUA 协作 + 悬停软刹车 & 聚光灯微审批**：基于 Apple 原生 `Virtualization.framework`（零第三方虚拟机软件、本机自动编译签名），提供**面向任意 Apple Silicon Mac 的一键自动检测与部署**（自动适配本机芯片/macOS 版本/CPU/内存/本机或外置 APFS 盘，自动断点续传官方匹配 IPSW 并在安装后删除临时镜像）；控制通道使用原生 **`AF_VSOCK`（端口 `52910`，不依赖 SSH/TCP 控制端口）+ 独立 Swift Guest Agent**（通过只读 VirtioFS `BatonPass Tools` 一键双击安装），让外部 MCP Agent 与 CUA / GUI Agent（OpenAI CUA / Anthropic Computer Use / UI-TARS / Qwen-VL 等）安全截屏、读脱敏 `AX` 树、平滑操控键鼠、打开应用与执行命令：
  - **60fps 透明视觉叠加层 + 悬停软刹车 + 穿玻璃直点接管**：在宿主机透明层绘制青色 Agent 光标、拖尾、点击波纹、拖拽虚线与 200ms 点击前虚线幽灵预告（不进入 Guest `ScreenCaptureKit` 截屏，零视觉模型污染）；**鼠标滑入虚拟画面自动触发靛蓝悬停软刹车**（移开 0.5s 自动继续），**直接点击或滚动画面首击零丢失同步抢权接管**；
  - **原生 macOS Stage A 点击门控 + 聚光灯微审批 + 语义级交还增量**：点击前 `<5ms` 通过 `guest.probe_point` 探测原生 `AX` 控件，命中「发送 / 付款 / 删除 / 授权 / 密码域 / 系统安全弹窗」自动用聚光灯挖空照亮目标按钮并弹出带 **`✋ 我来操作`** 的可信审批卡；交还时自动生成脱敏语义 `textChanges` 与 `pinnedHumanEdits` 防覆盖提示；
  - **玻璃层空间圈画指挥（Sketch-to-Steer）& 可视化电子围栏（Visual Geofence）**：无需抢焦点，在虚拟 macOS 画面上点击顶栏 **`🎯 指引`** 或直接**按住 `Option (⌥)` + 拖拽/点击**即可画框并就地输入短批注，将精确坐标 + 框内脱敏原生 `AX` 控件列表 + 人类指示作为高优先级 Steering 信号注入运行中的 CUA / MCP Agent；一键绘制 **`🚧 绿区`（仅限此区操作）** 或 **`⛔ 红区`（禁触区）** 持久渲染在宿主机玻璃层（0 污染截屏），由宿主机主进程在 `AF_VSOCK` 前确定性硬拦截越界点击与横穿红区拖拽（瞬闪红色盾牌波纹 `⛔ 电子围栏拦截`），100% 仅人类可画可清、零 MCP 写暴露；
  - **可渗透半透膜（双向穿玻璃文件流 + 活文件防撞协编）**：直接将宿主机桌面/访达里的文件或文件夹拖到虚拟 macOS 玻璃窗上（或经顶栏原生 **`⋯`** 二级菜单点 **`📥 投喂`**）→ 边缘亮起翡翠绿虚线投放缝，松手在同卷未挂载的私有暂存区完成 APFS `clonefile(2)` 写时复制 + fail-closed 敏感项清洗与复核（严拒 `~/.ssh`/`.env`/密钥/symlink，宿主机原件 0 风险），全检通过后才原子发布至 `BatonPass Inbox`（`/Volumes/My Shared Files/BatonPass Inbox`，0 宿主机路径泄漏）；**反向穿玻璃拖出**：在虚拟 macOS 访达/桌面按住拖着文件一越过玻璃窗边缘，宿主机即经 `AF_VSOCK` + 原生 `NSFilePromiseProvider` 无缝接力成宿主机原生拖拽流，一路直拖至宿主机桌面、访达、微信或 Chrome 松手落盘（100% 人类手势触发、0 MCP 暴露、`O_NOFOLLOW` + 128 MiB 上限）；你在宿主机原生 VS Code / Word / Excel 编辑共享目录文件时，系统实时识别编辑器锁文件（`~$*`/`.~lock.*`/`.swp`）与保存窗口并亮出 **`✏️ 协编避让`**，在 `AF_VSOCK` 前拦截受管 Agent 覆盖（`COEDIT_CONFLICT`），保存后推送脱敏行级 Diff；
  - **统一语义操作轨迹引擎（默认关闭、显式开启）与文件变化驱动时间轴 / 同步恢复指令**：Guest 端独立线程挂 `.listenOnly` 被动事件观察器 + AX 控件语义归因（**默认关闭**，显式开启后采用 `allowed / sensitive / unknown` 三态 fail-closed 致盲——普通打字零明文，敏感 App / 密码框 / 未知 AX 焦点一律归零 `charCount` 且零快捷键/零 `kAXValue`；停录校验 Guest 回执并诚实报告状态；有界环形缓冲 `200` 步 / `16` 检查点），支持人类交还 1-Shot 脱敏示范注入 `VmHumanDelta` 与 JSONL 导出；**自动检查点由共享目录真实文件内容增删改驱动**（自动过滤 `.DS_Store`/编辑器锁文件，只读命令 0 冗余打点，覆盖黑盒 GUI 改文件），经顶栏 **`⋯`** 打开独立浮动 **`🕒 操作时间轴与倒带`** 窗口，通过统一 `WorkspaceCoordinator` 事务日志调用 APFS `clonefile(2)` 写时复制快照还原授权共享目录文件内容（实测 256 个小文件完整建点中位数 ~24 ms、内容比对 ~36 ms；自动保留 `.git/`、遇并发漂移 fail-closed、多目录失败自动逆序补偿），并向受管外部 Agent 发出 `REWIND_DIRECTIVE_PENDING` 锁定写入直至其重新观察并通过 `ackRewindId` 确认新工作区代次与人类新思路；
  - **轻量迷你全览浮窗与运行时运维**：支持一键收起为 `380×240` 迷你全览浮窗监控进展，支持运行中**零重启热增删共享文件夹**、无损扩容与 UEFI GPT 恢复分区尾迁、以及原生 APFS CoW 目录快照。

---

## 架构总览

```text
External MCP Client (Claude / Cursor / Codex / CLI)
        │  stdio (zero-secret auto-discovery: ~/.batonpass/live.json)
        ▼
@batonpass/core/mcp-stdio-bridge ── UDS (0600, Bearer Token) ──► BatonPass.app (Electron Main)
                                                                   ├── FloorArbiter (5-state lease & HumanDelta)
                                                                   ├── ApprovalManager (single-winner Commit Card lock)
                                                                   ├── PolicyEngine (@batonpass/policy: Open-Web / Strict + Stage A)
                                                                   ├── GlassWindowHost + MiniHudHost + TrayHost (trusted batonpass://ui)
                                                                   ├── SeatCdpDriver (serialized CDP + isolated-world observer/guard)
                                                                   └── L4GateServer (isolated utilityProcess proxy, upstream HTTP/SOCKS5H/Clash TUN)
```

### 目录说明

| 路径 | 职责 |
| --- | --- |
| `packages/protocol` | MCP 工具契约、Zod schema、状态机与审批事务类型（`@batonpass/protocol`） |
| `packages/policy` | L7 策略引擎（Open-Web / Strict）、GitHub/Notion/Figma 站点包与 Stage A 点击前风险分类器（`@batonpass/policy`） |
| `packages/core` | `FloorArbiter`、`ApprovalManager`、表单增量 Diff、独立进程 `L4GateServer`、文件夹沙箱与 APFS 时光机、硬件自适应规划器、`live.json` 与 MCP stdio 桥接（`@batonpass/core`） |
| `packages/macos-vm` | 原生 Swift Apple `Virtualization.framework` 隔离 macOS 宿主（`batonpass-vmhost` + 宿主机透明 Agent 视觉叠加层 + 穿玻璃接管）、独立 `AF_VSOCK` Guest Agent（`batonpass-guest-agent`）、原生 C POSIX `clonefile(2)` 助手（`batonpass-clone`）与一键自动部署 CLI（`@batonpass/macos-vm`） |
| `sdk/python` | 零外部依赖 Python CUA / GUI Agent SDK（`batonpass_cua.py`，自动对接 `~/.batonpass/live.json`、原生处理人类接管等待与 `HumanDelta` 交还续跑）及可视化演示脚本（`examples/demo_visual_cua.py`） |
| `apps/batonpass` | Electron 宿主壳、玻璃窗 / 审批膜 / 可信审批卡 / Mini-HUD 浮窗 / 隔离 macOS 与文件夹控制台、macOS 菜单栏 Tray、图标生成与热联 `.app` 安装脚本（`@batonpass/app`） |
| `bench/m0` | M0 架构选型与 Electron 壳层/气闸微基准测试及基线结果 |
| `docs/engineering` | 工程总方案、Phase 1 评审、M0 实测报告与各模块调研文档 |

---

## 快速开始（macOS / Apple Silicon）

> **前置要求**：macOS 13+（推荐 Apple Silicon）、Node.js `>= 22.12.0`（推荐 24.x）、npm。

### 1. 一键安装依赖、编译原生组件并装入「应用程序」

> ⚠️ Electron 45 默认不再自动执行 `postinstall` 下载二进制；运行下方 `npm run setup` 会自动补拉 Electron 45、编译全部 TypeScript 包与原生 Swift/C 虚拟化助手（自动按你本机 macOS SDK ad-hoc 签名），并安装 `/Applications/BatonPass.app`。

```bash
npm install
npm run setup
open -a BatonPass
```

*(也可分步执行：`npm run setup:electron && npm run build && npm run app:install`。)*

### 2. 启动与一键部署隔离虚拟 macOS（可选）

启动 `BatonPass.app` 后：
- 底部 Dock 与顶部菜单栏都会出现 BatonPass 图标，并自动弹出一个已就绪的隔离 Web 玻璃窗；
- 可直接在地址栏输入任意公网网址回车，或通过菜单栏切换 **完整玻璃窗 / 迷你浮窗 / 隐藏到后台** 与 **Open-Web / Strict Airlock** 模式；
- **隔离虚拟 macOS 与共享文件夹控制**：点击玻璃窗顶栏 **`🖥 macOS`** 或顶部菜单栏 **`🖥 隔离 macOS 与文件夹授权…`**，界面会自动检测你的 Mac 硬件与可用磁盘/外置 APFS 盘并生成最优配置，点击 **【一键自动下载并部署隔离 macOS】** 即可自动拉取 Apple 官方匹配镜像并完成安装（装完自动清理临时 IPSW）；也支持命令行预览/部署：
  ```bash
  # 仅探测本机配置与推荐方案（不下载镜像）
  npm run vm:setup
  # 确认后自动下载官方匹配 macOS 镜像并完成稀疏盘安装
  npm run vm:setup -- --yes
  ```
- 如需卸载 `/Applications/BatonPass.app`，执行 `npm run app:uninstall`（加 `-- --purge-data` 同时清理 `~/.batonpass`）。

### 3. 快速验证 MCP 调用

```bash
# 查看已连接宿主信息（不输出密钥）
npm run mcp:call -- --info

# 列出 15 个标准 MCP 工具（10 个 Web + 5 个虚拟 macOS，不含 approve）
npm run mcp:call -- --list

# 打开一个新隔离标签页
npm run mcp:call -- seat.open '{"url":"https://github.com/trending","title":"GitHub"}'
```

*(如不想安装 `.app`，也可直接运行 `npm run serve:web` 在终端前台启动实时宿主，或运行 `npm run play:week1` 体验受控报价单交互演示。)*

---

## 外部 Agent 零密钥 MCP 接入

点击顶部菜单栏 **`复制 MCP 配置 JSON`** 即可一键获取本机绝对路径配置，格式如下（零硬编码 Token，自动发现 `~/.batonpass/live.json`，重启 `BatonPass.app` 自动重连）：

```json
{
  "mcpServers": {
    "batonpass": {
      "command": "/opt/homebrew/bin/node",
      "args": [
        "/path/to/AgentContainer/packages/core/dist/mcp-stdio-bridge.js"
      ]
    }
  }
}
```

桥接启动后即可立即响应 MCP `initialize` 与 `tools/list`（即便 `BatonPass.app` 尚未打开）；实际调用工具时若宿主未运行，会返回清晰的启动指引提示。

### Python CUA / GUI Agent 直连 SDK（零依赖）

如果你要接入 OpenAI CUA、Anthropic Computer Use、UI-TARS、Qwen-VL 或自研视觉 Agent，直接引入标准库零依赖的 [sdk/python/batonpass_cua.py](sdk/python/batonpass_cua.py) 即可同时享受「实时青色轨迹叠加层 + 穿玻璃一键人类接管 + 交还增量续跑」闭环（完整模板见 [sdk/python/README.md](sdk/python/README.md)）：

```bash
# 运行可视化 CUA 巡游演示（支持 --interactive-tour 随时点击虚拟屏幕接管并观察自动交还续跑）
python3 sdk/python/examples/demo_visual_cua.py --interactive-tour
```

---

## 开发与 1 秒热更新工作流

`/Applications/BatonPass.app` 内部仅包含极薄的 `Contents/Resources/app/launcher.mjs`，直接动态导入本仓库的 `apps/batonpass/dist/main/index.js`：

```bash
# 1. 可选（推荐开发者一次配置）：在本机登录钥匙串创建持久代码签名证书，今后重编 Guest Agent 不再掉虚拟 macOS 的辅助功能/录屏权限
npm run setup:codesign

# 2. 修改代码后重新编译（不改动 .app 包体，持久或 ad-hoc 签名自动生效）
npm run build

# 3. 在顶部菜单栏点击「重启 BatonPass（加载最新编译）」即可 1 秒生效

# 4. 运行全仓类型检查与单元测试
npm run typecheck
npm test

# 5. 在宿主机运行真实 UDS / L4 Socket 集成测试
npm run test:sockets
```

---

## 安全边界声明

在部署或共享给团队使用时，请明确以下安全边界：

1. **Web 座席 ≠ 完整 VM 隔离**：BatonPass 的浏览器座席基于 Chromium 沙箱 + 独立内存分区 + L4/L7 代理气闸，适合隔离网页交互与人工审批；它不能替代 OS 级虚拟机隔离。
2. **VM 网络与黑盒边界**：虚拟 macOS 控制通道走 `AF_VSOCK`（不依赖 SSH/TCP），但 VM 默认挂载 Apple `VZNATNetworkDeviceAttachment` 以供访客联网，**Web L4/L7 气闸不拦截 VM 内部出站流量**；虚拟机内未走 BatonPass MCP 的黑盒应用也不受宿主机 `vm.act` 指针围栏硬拦截。
3. **倒带与录制范围**：APFS 时间轴倒带仅恢复已授权的可写共享目录文件内容并向受管客户端发出新工作区代次指令，**不回滚**虚拟机系统盘、App 内存、已发远端请求或黑盒模型私有上下文；被动轨迹录制默认关闭，开启后对敏感或未知 AX 焦点执行 fail-closed 致盲。
4. **外部 Agent 自身宿主机工具不受座席气闸限制**：若你为同一个 LLM 同时挂载了宿主机 Shell / 文件系统 / 网络请求工具，这些工具绕过 BatonPass 座席策略；请按最小权限配置外部 Agent 工具集。
5. **零 `approve` MCP 工具**：MCP 协议仅暴露 15 个观测/操控/移交工具（10 个 Web + 5 个虚拟 macOS），审批确认（`batonpass:commit:decision`）只能由人类点击受信任的完整 Commit Card 完成；文件夹授权、宿主机剪贴板、围栏写、文件投喂/拖出、时间轴倒带与 VM 生命周期均 100% 不向 MCP 暴露。详见 [SECURITY.md](SECURITY.md)。

---

## 文档导航

- **安全与评审**：[安全模型与政策 (SECURITY.md)](SECURITY.md) · [Phase 2 深度评审](docs/engineering/PHASE_2_REVIEW.md) · [Phase 1 架构评审](docs/engineering/PHASE_1_REVIEW.md) · [系统现状审阅包](BATONPASS_REVIEW_PACK.md)
- **工程与基准**：[工程实施计划](docs/engineering/ENGINEERING_PLAN.md) · [宿主壳 M0 实测](docs/engineering/m0/shell-m0-report.md) · [气闸与 Cookie 隔离报告](docs/engineering/m0/airlock-cookies-report.md)
- **专题调研**：[宿主机壳与 Web 座席](docs/engineering/research/shell-arch.md) · [安全边界与状态同步](docs/engineering/research/safety-state.md) · [Linux 虚拟座席调研](docs/engineering/research/linux-seat.md) · [macOS 座席安全分析](docs/engineering/research/mac-seat-safety.md) · [跨平台可移植性](docs/engineering/research/portability.md)
- **贡献与许可**：[贡献指南](CONTRIBUTING.md) · [MIT License](LICENSE)
