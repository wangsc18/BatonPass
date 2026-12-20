# BatonPass — 完整系统现状、实测效果与下一阶段审阅包（Review Pack v2）

> **目的**：本文件面向 **Codex 独立架构/安全/创新评审** 与项目合作者，完整汇总 **BatonPass** 截至 `HEAD = 847bf12`（`2026-12-20`）的全部工程实现、安全边界、实机验证结果、代码规模、已知局限，并提出 **7 个定向评审问题**，用于指导下一阶段的核心创新点构思、架构重构与开源发布路线图。
>
> **前序文档参考**：
> - 初版架构审批与 4 项 P0 结论：[docs/engineering/PHASE_1_REVIEW.md](./docs/engineering/PHASE_1_REVIEW.md)
> - 早期研究总纲（UIST 方向草案）：[PERMEABLE_GLASS_UIST2027_MASTER_PLAN.md](./PERMEABLE_GLASS_UIST2027_MASTER_PLAN.md)
> - 项目使用文档：[README.md](./README.md)

---

## 1. 项目定位与现状总览

### 1.1 一句话定位
**BatonPass** 是一个面向 macOS（Apple Silicon 优先、架构尽量解耦）的**极低内存/存储占用、人机实时并行协作、可随时零丢帧接管与倒带的通用桌面 Agent 容器**。它对外部任意 MCP Agent 与视觉 GUI Agent / CUA（OpenAI CUA、Anthropic Computer Use、UI-TARS、Qwen-VL 及虚拟机内黑盒 App）同时提供两类隔离座席：
1. **隔离 Web 座席（Electron 45 `WebContentsView` + 非激活毛玻璃 `NSPanel`）**：内存级隔离会话、不抢宿主机焦点与剪贴板、点击玻璃膜瞬间接管、交还自动同步精确 DOM 表单增量、独立进程 L4/L7 双层气闸与 Stage A 点击前可信审批卡。
2. **隔离虚拟 macOS 座席（Apple 原生 `Virtualization.framework` Swift 宿主 + `AF_VSOCK` Guest Agent）**：零第三方虚拟机软件、一键自适应本机硬件下载安装官方 IPSW、宿主机 60fps 透明光标叠加层（零污染截屏）、穿玻璃直点接管、悬停软刹车、聚光灯微审批、玻璃层空间圈画指挥与可视化电子围栏、双向穿玻璃文件半透膜与活文件防撞协编、统一语义操作轨迹引擎（1-Shot 人类示范 + 黑盒 CUA 被动捕获）、以及文件真实变化驱动的 APFS `<2ms` 时间轴与防脑裂同步记忆倒带。

### 1.2 代码与产物实测基线（Facts Only）

| 维度 | 实测数据（`HEAD = 847bf12`） |
| --- | --- |
| Git 提交数（`main`） | 23 commits（均已推送至 `origin/main`） |
| 生产源码 + 脚本 + Python SDK | **67,990 行**（TypeScript / Swift / C / Python / Trusted UI） |
| 自动化测试代码 | **16,805 行**（零 mock 逃避：含真实 APFS `clonefile(2)`、真实 Swift 编译产物自测、真实 GPT 恢复分区尾迁、真实 LibreSSL 证书校验） |
| 自动化测试通过率 | **183 项全绿**：`@batonpass/policy` **30/30**、`@batonpass/core` **60/60**、`@batonpass/app` **65/65**、`@batonpass/macos-vm` **16/16**、`sdk/python` **12/12**（+1 项真实 UDS 回路在宿主机运行通过、沙箱内跳过） |
| 原生二进制体积 | `batonpass-clone` **51 KB**；`batonpass-vmhost` **933 KB**；`batonpass-guest-agent` **458 KB** |
| 官方 MCP 工具总数 | 严格锁定 **15 个**（10 个 Web 座席工具 + 5 个虚拟 macOS 座席工具；**0 个**审批/文件夹授权/围栏写/文件投喂/拖出/倒带写工具） |
| 真机联调环境 | Apple Silicon Mac + 宿主机 macOS 26.6.2 + Electron `45.8.2`（Chromium `156.0.8078.159`）+ 真实隔离 macOS `26.6.2` 虚拟机 |

### 1.3 对 Codex `PHASE_1_REVIEW.md` 四项 P0 发现的闭环核对

| Codex Phase 1 发现 | 当前实现状态 | 代码落点 |
| --- | --- | --- |
| **P0-1**：Node `cp/copyFile` 无法触发 APFS `clonefile` 且丢 xattr/解引用 symlink | ✅ **已闭环**：编写 51 KB 原生 C 助手 `batonpass-clone` 直接调用 `clonefile(2)` + `CLONE_NOFOLLOW`，并在 `ApfsFolderTimeMachine` 中严格不跟随 symlink、100% 保护 `.git/` | [packages/macos-vm/Sources/batonpass-clone/main.c](./packages/macos-vm/Sources/batonpass-clone/main.c)、[packages/core/src/apfs-clone.ts](./packages/core/src/apfs-clone.ts) |
| **P0-2**：Electron 40 过时 | ✅ **已闭环**：升级至 Electron `45.8.2`（Chromium `156`）并重写受信任 `batonpass://ui` 协议与 `WebContentsView` 管线 | [package.json](./package.json)、[apps/batonpass/src/main/protocol-scheme.ts](./apps/batonpass/src/main/protocol-scheme.ts) |
| **P0-3**：接管状态机需补过渡态与确认交还，DOM Diff 缺删除与同名字段区分 | ✅ **已闭环**：`FloorArbiter` 严格 5 状态（`Agent → TakingOver → Human → Reconciling → Agent`，含 `Paused`）；必须 `floor.ack_delta` 确认增量后才恢复写入；`form-diff.ts` 通过结构 `domPath` + 序号消歧补齐增删改与敏感字段过滤 | [packages/core/src/floor-arbiter.ts](./packages/core/src/floor-arbiter.ts)、[packages/core/src/form-diff.ts](./packages/core/src/form-diff.ts) |
| **P0-4**：收紧气闸承诺（接管取消旧 HOLD、禁 SimHash 自动放行、接管期观察致盲、独立 L4 进程、明确外置工具不在气闸内） | ✅ **已闭环**：L4 代理运行于独立 `utilityProcess`；接管即时取消所有在途 `HOLD` 并全面致盲截屏/DOM/AX/轨迹；禁用 SimHash 自动审批；`README.md` 与协议明确安全边界声明 | [packages/core/src/l4-gate-worker.ts](./packages/core/src/l4-gate-worker.ts)、[packages/core/src/approval-manager.ts](./packages/core/src/approval-manager.ts)、[README.md](./README.md) |

---

## 2. 系统总体架构与安全边界

### 2.1 分层架构图

```text
External Agents:
  ├── MCP Clients (Claude / Cursor / Codex / CLI)
  │     └── @batonpass/core/mcp-stdio-bridge (auto-discovers ~/.batonpass/live.json, 0600, zero hardcoded token)
  └── Visual CUA / GUI Agents (OpenAI CUA / Anthropic Computer Use / UI-TARS / Qwen-VL)
        └── sdk/python/batonpass_cua.py (100% Python stdlib, auto-reconnect, typed exceptions)
              │
              ▼  Authenticated AF_UNIX UDS (0600, Bearer Token)
┌──────────────────────────────────────────────────────────────────────────────────────┐
│ BatonPass.app (Electron 45.8.2 Main Process — Trusted Host Control Plane)           │
│  ├── SeatManager + TabWindowCoordinator + GlassWindowHost (batonpass://ui/* CSP)     │
│  │     ├── Web Seats: isolated in-memory partitions + SeatCdpDriver + L4 utilityProc │
│  │     └── Docked macOS Tab: 4-button slim topbar + native Menu.popup (level 101)    │
│  ├── VmAgentController (FloorArbiter + ApprovalManager + Policy + TrajectoryStore)   │
│  ├── VmManager (ApfsFolderTimeMachine + SharedFolderChangeRadar + CoEditTracker)     │
│  └── Floating modal-panel (level 8): CommitCard / VM Studio / Scrubbable Timeline    │
└───────────────────────────────────────┬──────────────────────────────────────────────┘
                                        │ Authenticated UDS + NDJSON
                                        ▼
┌──────────────────────────────────────────────────────────────────────────────────────┐
│ batonpass-vmhost (Native Swift, Apple Virtualization.framework, 933 KB)              │
│  ├── NonActivatingVmPanel (`GlassPanel.swift`): 60fps Metal VZVirtualMachineView     │
│  ├── Host Transparent Overlays (ZERO Guest ScreenCaptureKit pollution):              │
│  │     ├── AgentOverlayView (cursor, trail, 200ms ghost preview, spotlight, brake)   │
│  │     └── SpatialOverlayView (Option+drag Sketch-to-Steer, Green/Red Geofences)     │
│  ├── Permeable Membrane: NSDraggingDestination (Drop-In) + NSFilePromiseProvider     │
│  └── VsockBridge (VZVirtioSocketListener, port 52910 — ZERO TCP / ZERO SSH)          │
└───────────────────┬───────────────────────────────────────┬──────────────────────────┘
                    │ VirtioFS (Boot RW + RO Tools)         │ AF_VSOCK :52910 (Framed JSON-RPC)
                    ▼                                       ▼
┌──────────────────────────────────────────────────────────────────────────────────────┐
│ Isolated Virtual macOS Guest (Apple Silicon VM, e.g. macOS 26.6.2)                   │
│  ├── /Volumes/My Shared Files/                                                       │
│  │     ├── BatonPass Tools (RO): batonpass-guest-agent + BatonPassLocalDev.cer       │
│  │     ├── BatonPass Inbox (RW, ~/Library/Caches/BatonPass/membrane-inbox/<vmId>)    │
│  │     └── User Authorized Folders (RW/RO, e.g. shared_files)                        │
│  └── batonpass-guest-agent (LaunchAgent, persistent cert signed, 458 KB)             │
│        ├── ScreenAndAx (ScreenCaptureKit + 50ms AX probe, zero password kAXValue)    │
│        ├── InputDriver (6-step smooth pointer glide + CGEvent key/scroll/drag)       │
│        ├── TrajectoryRecorder (.listenOnly CGEventTap, zero-length password blind)   │
│        ├── FileExportBridge (O_NOFOLLOW + 2 MiB chunked streaming, 128 MiB cap)      │
│        └── ShellRunner + ClipboardBridge (human-only push)                           │
└──────────────────────────────────────────────────────────────────────────────────────┘
```

### 2.2 严格 15 个官方 MCP 工具与零暴露红线

- **10 个 Web 座席工具**：`seat.list`、`seat.open`、`seat.close`、`observe`、`act`、`floor.status`、`floor.wait`、`floor.ack_delta`、`outbox.list`、`outbox.get`。
- **5 个虚拟 macOS 座席工具**：`vm.status`、`vm.observe`、`vm.act`、`vm.exec`、`vm.floor.ack_delta`。
- **绝不暴露给 MCP 的宿主机专有能力（均已单测强校验）**：
  - 审批决策（`approve`/`reject` 仅由人类点击受信任 `CommitCard` 完成，含一次性 `nonce` + `timingSafeEqual`）；
  - 任何宿主机真实路径 `hostPath`（MCP 仅见 `/Volumes/My Shared Files/<mountName>`）；
  - 宿主机剪贴板读取、共享文件夹增删/模式切换、VM 安装/启停/扩容/快照/删除；
  - 电子围栏与空间指引写入（MCP 仅只读与 `ackDirectiveIds`）；
  - 穿玻璃文件投喂与反向拖出（`guest.get_selected_files` / `guest.read_file_chunk` 物理锁死在 Swift `VsockBridge.hostInternalOnlyMethods`，连 UDS `vm.guest_rpc` 都拒调）；
  - 时间轴检查点写入、倒带发起、录制开关、JSONL 导出（MCP 仅只读 `timeline` 与 `ackRewindId`）。

---

## 3. 已实现核心功能矩阵与实机验证状态

| 模块 / Wave | 核心功能与技术实现 | 关键文件 | 真机验证状态 |
| --- | --- | --- | --- |
| **Web 隔离座席** | 非激活毛玻璃 `NSPanel`、零闪烁两阶段多标签、内存隔离分区、5 状态 `FloorArbiter` + DOM `form-diff`、独立进程 L4 代理（Open-Web / Strict Airlock + Clash/HTTP/SOCKS5H 自动探测）、Stage A 点击前审批、Mini-HUD PiP 三态、热联 `/Applications/BatonPass.app`（Dock + 顶栏双入口） | [seat-manager.ts](./apps/batonpass/src/main/seat-manager.ts)、[seat-factory.ts](./apps/batonpass/src/main/seat-factory.ts)、[l4-gate-worker.ts](./packages/core/src/l4-gate-worker.ts)、[policy-engine.ts](./packages/policy/src/policy-engine.ts) | ✅ 实机通过（报价单、GitHub / Notion / Figma） |
| **虚拟 macOS 基座** | Apple `Virtualization.framework` 原生宿主；硬件自适应规划与官方 IPSW 断点续传一键部署（支持外置 APFS 盘与 24–512 GB 自定义稀疏盘）；开机即挂 RW VirtioFS；无损在线扩容稀疏盘 + **UEFI GPT `Apple_APFS_Recovery` 尾迁修复（解决 `-69519`）**；`AF_VSOCK:52910` 零网卡/零 SSH 通道；Docker/VM 一体化嵌合为玻璃窗 `🖥 macOS` 标签页 | [Installer.swift](./packages/macos-vm/Sources/batonpass-vmhost/Installer.swift)、[VmRunner.swift](./packages/macos-vm/Sources/batonpass-vmhost/VmRunner.swift)、[VsockBridge.swift](./packages/macos-vm/Sources/batonpass-vmhost/VsockBridge.swift)、[gpt-relocate.ts](./apps/batonpass/src/main/gpt-relocate.ts)、[vm-planner.ts](./packages/core/src/vm-planner.ts) | ✅ 实机通过（macOS 26.6.2 VM 安装、扩盘、嵌合、休眠挂起） |
| **方案 B：持久代码签名** | `npm run setup:codesign` 在本机登录钥匙串创建 10 年 `"BatonPass Local Dev"` 自签代码签名证书（私钥仅 `0o700` 临时目录短暂存在，导入后全字节清零）；自动签 3 个原生二进制与 `BatonPass.app`（无证书自动回退 `ad-hoc`）；仅导出 1.2 KB 公钥 `.cer` 给虚拟机，识别自签 `certificate root` DR，跨重编 1 秒热更新不再掉 TCC 辅助功能/录屏权限 | [setup-codesign.mjs](./packages/macos-vm/scripts/setup-codesign.mjs)、[build-vmhost.mjs](./packages/macos-vm/scripts/build-vmhost.mjs)、[install-macos-app.mjs](./apps/batonpass/scripts/install-macos-app.mjs) | ✅ 实机通过（真机验签 `certificate root`、第二次重编 0 弹窗、虚拟机内签名完整保留） |
| **Wave 1：实时视觉协作与安全轨** | 宿主机 60fps 透明 `AgentOverlayView`（青色光标、160ms 平滑滑行、拖尾、点击波纹、拖拽虚线、实时活动胶囊，`hitTest -> nil` 零污染 Guest 截屏）；穿玻璃直点同步接管（首击零丢失）；**悬停软刹车**（滑入暂停、移出 500ms 自动恢复）；**200ms 点击前幽灵预告**；原生 macOS Stage A `<5ms` `guest.probe_point` + **聚光灯挖空微审批卡（含 `✋ 我来操作`）**；语义级 `VmHumanDelta`（`textChanges` + `pinnedHumanEdits`）。*(注：`1:1 焦点放大条` 实测不顺手已于 `a8c79c3` 干净删除)* | [AgentOverlayView.swift](./packages/macos-vm/Sources/batonpass-vmhost/AgentOverlayView.swift)、[ScreenAndAx.swift](./packages/macos-vm/Sources/batonpass-guest-agent/ScreenAndAx.swift)、[vm-gui-policy.ts](./packages/policy/src/vm-gui-policy.ts)、[vm-agent-controller.ts](./apps/batonpass/src/main/vm-agent-controller.ts) | ✅ 实机通过（Calculator `7×6=42` 自纠闭环、零污染截屏、悬停软刹车、聚光灯审批、Finder 语义 Delta） |
| **Wave 2：空间圈画指挥 & 可视化电子围栏** | 顶栏 `🎯 指引` 或 **`Option (⌥) + 拖拽/点击`** 在玻璃层画框并就地输入批注，`guest.probe_region` 返回框内 ≤24 个脱敏原生 `AX` 控件作为高优先级 Steering 注入 Agent；绘制 **`🚧 绿区`（仅限操作）** 与 **`⛔ 红区`（禁触区）** 持久渲染在宿主机玻璃层（0 污染截屏），宿主机在 `AF_VSOCK` 前以 **Liang-Barsky 线段-矩形相交** 确定性拦截越界点击与横穿红区拖拽（红优先于绿、反 TOCTOU 双检、瞬闪红色盾牌波纹 `⛔ 电子围栏拦截`） | [vm-spatial-policy.ts](./packages/policy/src/vm-spatial-policy.ts)、[GlassPanel.swift](./packages/macos-vm/Sources/batonpass-vmhost/GlassPanel.swift)、[AgentOverlayView.swift](./packages/macos-vm/Sources/batonpass-vmhost/AgentOverlayView.swift) | ✅ 实机通过（12 轮交互巡游：用户圈框发 `"come here"`、画红区 6/6 硬拦截 `(722, 444)`） |
| **Wave 3 & 3.5：双向文件半透膜 & 极简 4 主键顶栏** | **宿主机拖入**：拖文件到玻璃窗亮起翡翠绿投放缝，经 `batonpass-clone` `<2ms` APFS CoW 写入 `~/Library/Caches/BatonPass/membrane-inbox/<vmId>`（宿主机原件 0 风险，严拒 symlink/`.env`/`~/.ssh`）；**反向穿玻璃拖出**：虚拟机内拖文件越过玻璃窗边缘 ≥12pt，宿主机经 `AF_VSOCK` 2 MiB 分块流 + 原生 `NSFilePromiseProvider` 无缝接力至宿主机桌面/访达/微信（100% 人类手势触发、0 MCP 暴露、`O_NOFOLLOW` + 128 MiB 上限）；**活文件防撞协编**：识别 Office/LibreOffice/Vim/Emacs 锁文件与保存窗口，在 `AF_VSOCK` 前拦截覆盖（`COEDIT_CONFLICT`）并推送脱敏行级 Diff；**极简 4 主键顶栏**：顶栏精简为 `🎯 指引` · `⋯` · `接管` · `交还`，次级功能收进原生 `NSPopUpMenuWindowLevel=101` 菜单 | [file-membrane.ts](./packages/core/src/file-membrane.ts)、[coedit-membrane.ts](./packages/core/src/coedit-membrane.ts)、[FileExportBridge.swift](./packages/macos-vm/Sources/batonpass-guest-agent/FileExportBridge.swift)、[glass.html](./apps/batonpass/src/ui/glass.html) | ✅ 实机通过（开机 RW VirtioFS、双向穿玻璃拖入/拖出、4 主键顶栏 + 原生 `⋯` 菜单） |
| **Wave 4：统一语义轨迹 + 文件变化驱动时间轴 & 同步记忆倒带** | Guest 端独立后台线程 `.listenOnly` `CGEventTap` + `<3ms` `AX` 控件归因；**铁壁零密码长度致盲**（普通打字仅 `charCount` 零明文；敏感 App / `AXSecureTextField` 连 `charCount` 也清零、消除 `SecurityAgent` 激活竞态、`focusCache` 60ms fail-closed TTL）；人类交还自动将 ≤24 步脱敏 `demonstration` 注入 `VmHumanDelta`（1-Shot 示范）；被动归因黑盒 CUA（`external_cua`）与脱敏 JSONL 导出；有界环形缓冲（`MAX_STEPS=200` / `MAX_CHECKPOINTS=16` / MCP 24 步）；**文件真实变化驱动（Content-Dirty）APFS 检查点**（FSEvents 3s 防抖 + APFS diff 脏检查，过滤 `.DS_Store`/`.git`/锁文件，只读命令 0 冗余打点，自动覆盖 Skydive GUI 改文件，保护活跃检查点不被 `N=5` 误删）；独立 `modal-panel` 浮动时间轴窗口（level 8）+ **同步记忆倒带**（`rewindInProgress` 全程写锁 + APFS 还原保 `.git/` + `REWIND_DIRECTIVE_PENDING` 硬锁外部 Agent 直到 `ackRewindId` 确认新思路） | [TrajectoryRecorder.swift](./packages/macos-vm/Sources/batonpass-guest-agent/TrajectoryRecorder.swift)、[trajectory-store.ts](./packages/core/src/trajectory-store.ts)、[vm-manager.ts](./apps/batonpass/src/main/vm-manager.ts)、[timeline.html](./apps/batonpass/src/ui/timeline.html)、[timeline.js](./apps/batonpass/src/ui/timeline.js) | ✅ 核心闭环实机通过（捕获 7 步真实人类示范；`wrong_draft.json` → 倒带瞬间消失 → `REWIND_DIRECTIVE_PENDING` 硬拦截 → `ackRewindId` 解锁并按新思路生成 `summary.md`）；*注：Content-Dirty 升级刚于 `847bf12` 完成单测，待重启 App 实机验证* |
| **Python CUA SDK** | 零外部依赖（100% stdlib）直连 SDK + 交互巡游脚本，完整支持 Web/VM、接管等待、Wave 1–4 全部类型与异常（`HumanTakeoverError`、`SpatialFenceBlockedError`、`CoEditConflictError`、`RewindDirectiveError`） | [sdk/python/batonpass_cua.py](./sdk/python/batonpass_cua.py)、[sdk/python/examples/demo_visual_cua.py](./sdk/python/examples/demo_visual_cua.py) | ✅ 实机通过（多轮 `--interactive-tour` 与单测） |

---

## 4. 代码目录与模块规模清单

```text
AgentContainer/
├── packages/
│   ├── protocol/src/       ( 7 files,  1,484 lines)  MCP/Floor/Policy/Approval/VM/Trajectory 类型契约
│   ├── policy/src/         ( 8 files,  5,486 lines)  L7 策略、站点包、Stage A Web/GUI/Shell/Spatial 策略引擎
│   ├── policy/test/        ( 3 files,  2,255 lines)  30 tests PASS
│   ├── core/src/           (17 files, 11,009 lines)  FloorArbiter/Approval/FormDiff/L4Gate/APFS/FolderRadar/Membrane/CoEdit/TrajectoryStore/MCP
│   ├── core/test/          (14 files,  4,702 lines)  60 tests PASS
│   ├── macos-vm/
│   │   ├── Sources/
│   │   │   ├── batonpass-clone/        (main.c — 51 KB native APFS clonefile(2) helper)
│   │   │   ├── batonpass-vmhost/       (8 Swift files — 933 KB VZ host + overlays + VSOCK + drag-out)
│   │   │   └── batonpass-guest-agent/  (8 Swift files — 458 KB VSOCK guest + AX + TrajectoryRecorder + export)
│   │   ├── scripts/        ( 3 files,  1,395 lines)  build-vmhost.mjs / setup-codesign.mjs / vm-setup-cli.mjs
│   │   └── test/           ( 1 file,   1,442 lines)  16 tests PASS (含真实 Swift 编译产物验证)
├── apps/batonpass/
│   ├── src/main/           (19 TS/CTS files, ~21k lines) Electron 宿主壳、Seat/VM/Controller/Studio/Timeline/Tray
│   ├── src/ui/             (18 HTML/CSS/JS,  ~6k lines)  batonpass://ui/* 受信任界面（严格 CSP、0 innerHTML）
│   ├── scripts/            ( 3 files,    937 lines)  install-macos-app.mjs / uninstall / icon gen
│   └── test/               ( 6 files,  8,406 lines)  65 tests PASS
├── sdk/python/             ( 3 files,  4,034 lines)  零依赖 Python CUA SDK + demo + 12/13 unit tests
└── docs/engineering/       工程方案、M0 基准数据、Phase 1 Codex 审批报告与调研文档
```

---

## 5. 可复现的自动化复核命令（供 Codex 直接验证）

> ⚠️ **安全提示**：如果宿主机当前有正在运行的虚拟 macOS（`pgrep -fl batonpass-vmhost` 非空），**切勿**运行根目录 `npm run build` 或覆盖 `packages/macos-vm/bin/`；验证 Swift 请务必使用 `--out-dir` 独立临时目录。

```bash
# 1. 全量 TypeScript 构建与类型检查（不触碰原生 bin/）
npm run build -w @batonpass/protocol && npm run build -w @batonpass/policy && npm run build -w @batonpass/core && npm run build -w @batonpass/app
npm run typecheck -w @batonpass/protocol && npm run typecheck -w @batonpass/policy && npm run typecheck -w @batonpass/core && npm run typecheck -w @batonpass/app

# 2. 全量 TypeScript 单元测试（预期 30 + 60 + 65 = 155 PASS）
npm test -w @batonpass/policy
npm test -w @batonpass/core
npm test -w @batonpass/app

# 3. 独立临时目录编译并验证原生 Swift/C 套件（预期 16/16 PASS）
TMP_VM_OUT="$(mktemp -d /tmp/bp-codex-verify.XXXXXX)"
node packages/macos-vm/scripts/build-vmhost.mjs --force --out-dir "${TMP_VM_OUT}"
BATONPASS_CLONE_BIN="${TMP_VM_OUT}/batonpass-clone" \
BATONPASS_VMHOST_BIN="${TMP_VM_OUT}/batonpass-vmhost" \
BATONPASS_GUEST_TOOLS_DIR="${TMP_VM_OUT}/guest-tools" \
BATONPASS_GUEST_AGENT_BIN="${TMP_VM_OUT}/guest-tools/batonpass-guest-agent" \
  node --test packages/macos-vm/test/macos-vm.test.mjs
rm -rf "${TMP_VM_OUT}"

# 4. Python CUA SDK 单测（宿主机运行预期 13/13 PASS；沙箱内 12/12 + 1 skipped）
python3 -B -m unittest discover -s sdk/python -p 'test_*.py' -v

# 5. 校验官方 MCP 工具数量严格为 15（0 approve/写围栏/写倒带工具）
node -e "const fs=require('node:fs');const m=[...fs.readFileSync('packages/core/src/mcp-server.ts','utf8').matchAll(/server\.tool\(\s*'([^']+)'/g)].map(x=>x[1]);console.log('count='+m.length,m);"

# 6. 校验无个人路径或硬编码敏感信息泄漏
git grep -n "Users/" packages/ apps/ sdk/ README.md || true
```

---

## 6. 坦诚暴露的已知局限、工程债与开放难题

为了避免评审流于表扬，以下主动列出我们目前看到的 **6 个核心短板与未解难题**：

1. **核心文件膨胀（工程可维护性债）**
   - 快速迭代 Waves 1–4 后，4 个核心文件已明显过长：
     - `apps/batonpass/src/main/vm-agent-controller.ts`（**4,129 行**）
     - `apps/batonpass/src/main/vm-manager.ts`（**3,823 行**）
     - `packages/macos-vm/Sources/batonpass-vmhost/GlassPanel.swift`（**2,790 行**）
     - `apps/batonpass/src/main/seat-manager.ts`（**2,612 行**）
   - 后续再叠加新特性前，有必要在不破坏不变量的前提下拆分子模块（如将 Timeline/Membrane/Spatial/Studio IPC 从 `vm-manager.ts` 与 `vm-agent-controller.ts` 拆出）。

2. **「虚拟机内完全黑盒 Agent（如 ChatGPT Skydive）」的治理盲区（最关键的技术难题！）**
   - 当外部 Agent 通过 BatonPass MCP / Python CUA SDK 驱动虚拟机时，我们的全部安全轨（悬停软刹车、聚光灯微审批、红/绿电子围栏、协编防撞、倒带 `REWIND_DIRECTIVE_PENDING` 防脑裂）均为 **100% 确定性硬拦截**。
   - **但是**，如果用户直接在虚拟 macOS **内部**启动一个黑盒计算机操控应用（例如 ChatGPT App / Skydive、Claude Cowork 或第三方本地 GUI Agent，它们直接在 Guest 内部调用 macOS `CGEvent` 操作屏幕，而不经过宿主机 `vm.act`）：
     - 目前 Wave 4 的被动 `TrajectoryRecorder`（`.listenOnly`）与 Content-Dirty APFS 检查点已经能**观察、录制并倒带它们改坏的文件**；
     - **但有两大硬缺口**：
       1. **电子围栏与悬停软刹车无法物理拦住 Guest 内部的黑盒点击**（因为黑盒点击不走宿主机 `vm.act`，而 Guest 端 `CGEventTap` 目前是只读 `.listenOnly`）；
       2. **同步倒带无法向黑盒 App 的私有对话上下文注入 `REWIND_DIRECTIVE_PENDING`**（文件倒带回去了，但黑盒 App 自己并不知道）。

3. **倒带作用域的固有边界**
   - 当前 APFS `clonefile(2)` 倒带还原的是**共享工作区文件 + 外部 Agent 记忆**，不回滚虚拟 macOS 内部 32GB+ 系统盘、App 进程内存（如未保存文档窗口、浏览器已提交表单）或远端网络副作用。这换来了 `<2ms` 延迟与近 0 磁盘开销，但在「纯 GUI 非文件任务」（例如填表/设计稿/日历排期）中倒带价值有限。

4. **真实长程任务压测与黑盒实测尚不充分**
   - 目前的实机验证覆盖了单点与短闭环（Calculator、Finder、12 轮围栏巡游、`wrong_draft.json` → 倒带 → `summary.md`），**尚未**在虚拟 macOS 内跑过真实复杂的 10–30 分钟端到端任务（如让 Skydive / Claude Code / 视觉 CUA 在虚拟机内连续改代码/做 PPT/整理文档并经历多次中途接管、围栏约束与倒带）。

5. **Web 座席与虚拟 macOS 座席的“双栈分裂”**
   - 目前 Web 座席（Electron `WebContentsView` + CDP + L4/L7）与虚拟 macOS 座席（Swift `Virtualization.framework` + `AF_VSOCK`）各自维护一套截然不同的观察/执行/审批/接管管线。虽然体验已在同一个玻璃窗标签页里统一，但底层概念（如 Web `HumanDelta` vs VM `VmHumanDelta`、Web 无电子围栏/时间轴、VM 无 L4/L7 细粒度网络气闸）尚未对齐，增加了认知与维护负担。

6. **定量评估与跨平台抽象缺失**
   - 缺少当前版本（Wave 4）的系统性基准数据（内存 RSS、空闲 CPU、截屏/探针/倒带延迟 P50/P95/P99、vs 传统 VM/Docker 对比）；
   - 目前深度绑定 macOS Apple Silicon（`Virtualization.framework`、`APFS clonefile`、`CGEventTap`、`AXUIElement`），虽为有意取舍，但尚未提炼出平台无关的 `SeatRuntime` / `SnapshotDriver` 接口，限制了 Linux/Windows 社区贡献者参与。

---

## 7. 请 Codex 重点审阅的 7 个定向问题

请 Codex 直接以本仓库代码（`HEAD = 847bf12`）为事实依据，不留情面地逐项给出判断与建议：

1. **【P0/P1 工程与安全深审】**
   - 重点核查 Wave 2–4、方案 B 与最新 Content-Dirty 检查点（[TrajectoryRecorder.swift](./packages/macos-vm/Sources/batonpass-guest-agent/TrajectoryRecorder.swift)、[FileExportBridge.swift](./packages/macos-vm/Sources/batonpass-guest-agent/FileExportBridge.swift)、[setup-codesign.mjs](./packages/macos-vm/scripts/setup-codesign.mjs)、[vm-agent-controller.ts](./apps/batonpass/src/main/vm-agent-controller.ts)、[vm-manager.ts](./apps/batonpass/src/main/vm-manager.ts)）：是否存在尚未暴露的高危安全漏洞、隐私侧信道、竞态条件（TOCTOU）或内存/FD 泄漏？
   - 对 4 个 2,600–4,100 行的超长文件，应优先拆哪几刀才能收益最大、回归风险最低？

2. **【去滤镜的差异化定位评估】**
   - 把 BatonPass 横向对比当前开源/商业生态（Anthropic Computer Use、OpenAI Operator/Skydive、trycua/cua、OSWorld、OrbStack/UTM/Parallels、Browser-Use）：
     - 我们目前已经做出的能力里，**哪 2–3 个点是真正不可替代的硬差异化**？
     - 哪些能力属于「工程加分项但不值得继续堆复杂度」？有没有像 `1:1 焦点` 一样应当果断做减法的功能？

3. **【核心技术攻坚：如何真正“驯服”虚拟机内的黑盒 Agent（如 Skydive）？】**
   - 针对 §6.2 暴露的黑盒盲区，请评估可行方案的安全性、macOS 权限约束与工程性价比：
     - **围栏下沉**：是否值得在 Guest 端升级一个可选的**过滤型 `CGEventTap`（`.defaultTap`）**，通过事件来源区分人类真实硬件输入（来自宿主机 `VZVirtualMachineView`）与 Guest 内部进程注入的合成 `CGEvent`（`CGEventSource` / `eventSourceUserData` / `pid`），从而让**红/绿电子围栏、悬停软刹车、接管即时冻结**对 ChatGPT Skydive 等黑盒 App 同样具备物理硬拦截能力？这种方案在 macOS 下的技术可行性与死锁风险如何？
     - **黑盒倒带防脑裂**：对于不走 MCP 的黑盒 App，如果文件倒带了，除了人类口头重发提示外，有没有更优雅的「一键把倒带 Diff + 新思路回注/提醒」机制？

4. **【下一阶段核心创新点构思（产品力 + 论文潜力兼得）】**
   - 基于我们现有底座（玻璃膜空间交互 + 双向文件半透膜 + 脱敏语义轨迹 + Content-Dirty APFS 时间轴 + 1-Shot 示范），请你从以下候选方向或其他更锐利的角度，**批判性筛选并提出 2–3 个最值得做的下一代创新原语**：
     - **方向 A（Live Demo → Reusable Policy / Skill Compiler）**：把人类接管产生的 1-Shot 语义示范自动提炼为结构化、可复用的跨步操作 SOP / Guardrail（甚至允许人类把某次示范保存成“今后遇到此弹窗/流程按此执行”的规则）；
     - **方向 B（APFS 分支平行试错 / Speculative Branching Workspace）**：利用 `<2ms` APFS CoW + 时间轴，让人类在某个节点把工作区分叉出 2 条思路（或让 Agent 在分支里试改、人类只看 Diff 合并胜出分支）；
     - **方向 C（Guest-Level Black-Box Governor / 通用黑盒 CUA 物理治理层）**：专门解决任何虚拟机内黑盒 GUI Agent（Skydive / 商业软件内嵌 Agent）的电子围栏、高危点击拦截与人类无缝抢权；
     - **方向 D（跨 Web 座席与虚拟 macOS 座席的统一网络/策略治理）**：给虚拟 macOS 增加宿主机侧轻量 L4/DNS 出站气闸（利用 `VZFileHandleNetworkDeviceAttachment` 或透明代理），打通与 Web 座席一致的外泄防线；
     - 或你认为更有突破性的原语！

5. **【Web 座席 vs 虚拟 macOS 座席的产品收敛策略】**
   - 从打造一个“口碑极佳的开源项目”出发：应该把 **Web 座席 + 虚拟 macOS 座席** 继续作为同等双主角维护，还是收敛成「虚拟 macOS 为主舞台、Web 座席作为轻量快车道（或反之）」？两者最自然的协同闭环是什么？

6. **【开源发布 Readiness 审视】**
   - 如果近期要把 BatonPass 开源发布给外部开发者与研究者，还缺哪些最关键的短板（例如首启引导、失败诊断/日志收集、安全模型文档、标准化 Demo、CI 工作流、性能基准报告）？

7. **【建议的下一阶段 4 周路线图（P0 / P1 / P2）】**
   - 请给出具体的优先级排序：**必须先修的债（P0）**、**最值得投入的 1–2 个创新点（P1）**、**明确暂缓或砍掉的事项（P2 / Non-Goals）**。
