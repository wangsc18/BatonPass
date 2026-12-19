# 跨平台分层方案（shell-arch，第二轮）

> 目标：核心功能放在可移植层，平台相关代码压到最薄。当前只交付 macOS + Apple Silicon，但每块都写明了在 Windows/Linux 上怎么做、做不到什么。标【实测】的来自本机（M1 Pro / macOS 26.6.2），【文档】指可核对的公开文档或库说明，【推测】是推断、未验证。本机没有装 Rust 工具链，第二轮只做文档调研和一项 Node 微基准。

## 0. 结论

1. **语言收敛为 TS + Rust，Swift 降为可选**。
   - TS（Electron）承担约 70% 的功能：仲裁、玻璃 UI、Web 座席、策略、待发箱、MCP Seat API、帧渲染。
   - Rust 写一个可移植的 `seatd`，负责闸门代理、Clone Journal、文件监视、帧协议/RFB、guest 通道、VM 后端抽象、Native Messaging host。
   - 平台差异压进两类薄适配：① 一个 napi-rs addon（macOS 用 objc2，Windows 用 `windows` crate，Linux 用 x11rb）；② `VmBackend` 的各平台实现。
   - macOS 的 VZ 可以直接用 `objc2-virtualization` 在 Rust 里调用，不一定需要 Swift【文档】。只有坚持复用 apple/containerization（Swift 库）时才需要保留约 200 行的 Swift shim。
2. **帧呈现默认走可移植路径**：seatd 经 loopback WebSocket（带 token）发送 LZ4 脏矩形，玻璃 renderer 用 WASM 解压，再用 WebGL2 `texSubImage2D` 上屏。实测 2880×1800 BGRA 整帧内存拷贝 0.56 ms，128×64 的打字脏矩形 6.4 µs【实测】，多一次拷贝的代价可以忽略。macOS IOSurface→CALayer、Windows DComp 共享纹理这两条零拷贝路径降为**可选优化**，M0 测出 CPU/功耗确有必要时再做。这修正了我在 #6 给 linux-seat 的建议。另一个原因是 HTML 叠加层（Agent 准星、聚光灯压暗、提交卡）必须盖在帧上面，原生图层夹在两层 WebContentsView 之间更难处理。
3. **Electron 非激活窗口的可行性**：
   - macOS：已实测可行。
   - Windows：`focusable:false`（即 WS_EX_NOACTIVATE）+ `showInactive` 可行【文档】，但透明和亚克力互相冲突，二选一。
   - Linux X11：可行，结果取决于窗口管理器。
   - Linux 原生 Wayland：**不可行**。不能自定位，没有全局光标，置顶不可靠，焦点由合成器决定。Linux 版先强制用 `--ozone-platform=x11`（XWayland），以后再接 layer-shell。
   - **关键事实**：Agent 输入走 CDP 或 guest 内注入，从不经过宿主操作系统的输入系统。所以“不抢焦点和鼠标”在三个平台上都是由构造保证的，平台差异只体现在玻璃窗本身的显示和接管时的焦点切换。
4. **Seat API 分两种接入**：
   - **Driven**：外部 Agent 通过 MCP 调 `observe/act`。
   - **Resident**：Agent App（ChatGPT/Skydive、Claude 桌面版）在座席内自己操作，我们只做呈现、仲裁、气闸和时光机。黑盒 Agent 的仲裁靠“**按来源丢弃注入输入**”，这个原语在三平台都有对应机制：macOS 用 CGEventTap 读来源 PID，X11 禁用 XTEST 设备，Windows 用低级钩子的 `LLMHF_INJECTED` 标志。
   - 无论哪种模式，**R3/R4 的批准权只属于人类**，Agent 侧没有 approve 工具。

## 1. 分层

```mermaid
flowchart TB
  subgraph L1["L1 可移植 TS（Electron）"]
    FA["FloorArbiter / SeatManager"]
    WEB["Web 座席：WebContentsView + CDP（三平台同一份代码）"]
    POL["策略引擎 R0–R4 / 待发箱 / 气闸 A（webRequest+Fetch）"]
    UI["玻璃 UI（React）+ 帧渲染（WASM LZ4 + WebGL2）+ Linux 座席 IME（隐藏 textarea）"]
    MCP["MCP Seat API server"]
  end
  subgraph L2["L2 可移植 Rust：seatd"]
    GATE["闸门 L4 代理 + 上游代理链（tokio/hyper）"]
    CJ["Clone Journal 引擎 + notify 文件监视"]
    FR["帧协议 / RFB 客户端 / LZ4"]
    CH["GuestChannel：vsock 抽象"]
    VMB["VmBackend trait"]
    NM["Native Messaging host（同一二进制的子命令）"]
  end
  subgraph L3["L3 平台适配（越薄越好）"]
    ADD["glass-native addon（napi-rs）<br/>mac: objc2 / win: windows-rs / linux: x11rb"]
    VMI["VmBackend 实现<br/>mac: libkrun(HVF) · VZ(objc2-virtualization)<br/>linux: libkrun(KVM) · bubblewrap<br/>win: WSL2/HCS"]
    CLN["FsCloner 实现<br/>clonefile · FICLONE · 块克隆 · 复制兜底"]
    DRG["第三方窗口拖入（后期）<br/>CGEventTap+AX · SetWinEventHook · X11"]
  end
  P[("protocol/：消息 schema → 生成 TS + Rust 类型")]
  L1 <--> |"JSON-RPC（UDS / Named Pipe）+ 二进制帧（loopback WS）"| L2
  L2 --> L3
  L1 --> ADD
  P -.-> L1
  P -.-> L2
```

### 1.1 各模块归属与平台差异

| 模块 | 层 | macOS | Windows | Linux | 备注 |
|---|---|---|---|---|---|
| FloorArbiter、epoch、状态清洗 | TS | 同一份 | 同一份 | 同一份 | 纯逻辑 |
| Web 座席（WebContentsView + 内存 partition + CDP） | TS | ✅【实测】 | ✅ CDP 与平台无关【推测】 | ✅【推测】 | `<select>` 弹出层：mac 是原生 NSMenu（V2 风险），Win/Linux 由 Chromium 自绘【推测】 |
| 气闸 A（`session.webRequest` / `Fetch` / `setProxy`） | TS | ✅ | ✅ | ✅ | Electron API 跨平台 |
| 闸门 L4 代理 + 上游代理链（ClashX 等） | Rust | ✅ | ✅ | ✅ | tokio + hyper；对上游走 HTTP CONNECT 或 SOCKS5 |
| Clone Journal 引擎 | Rust | `clonefile`/`copyfile(COPYFILE_CLONE)` | ReFS/Dev Drive：`FSCTL_DUPLICATE_EXTENTS_TO_FILE`，24H2 起 `CopyFile` 在 Dev Drive 上自动块克隆【文档】；NTFS：复制兜底 | btrfs/XFS/bcachefs：`ioctl(FICLONE)`；ext4：复制兜底 | 没有 CoW 时，基线代价约等于工作区大小，需要设阈值并提示（细节归 safety-state） |
| 文件变更监视 | Rust | FSEvents | ReadDirectoryChangesW | inotify/fanotify | 都用 `notify` crate |
| 帧协议、RFB、LZ4 | Rust + TS | 同一份 | 同一份 | 同一份 | 默认可移植 WebGL 路径 |
| guest 通道（GuestChannel） | Rust | VZ virtio-socket；libkrun 把 vsock 映射到宿主 UDS【文档】 | Hyper-V socket（AF_HYPERV）/ WSL2 互操作 | AF_VSOCK（vhost-vsock）；libkrun 同样映射到 UDS | 对上层统一成“按端口拿双工流” |
| VM 后端 | Rust trait + 平台实现 | libkrun(HVF)、VZ | WSL2（复用系统常驻 VM）或 HCS；libkrun 的 Windows(WHP) 支持还在路上【文档】 | libkrun(KVM)；Linux GUI 应用可直接用 bubblewrap 命名空间，不必起 VM | macOS guest 只能用 VZ（EULA 限 2 个，归 linux-seat 的 mac-seat 报告） |
| Native Messaging host | Rust（`seatd nm-host`） | `~/Library/Application Support/Google/Chrome/NativeMessagingHosts` | 注册表 `HKCU\Software\Google\Chrome\NativeMessagingHosts` | `~/.config/google-chrome/NativeMessagingHosts` | 扩展本身跨平台 |
| 非激活玻璃窗、接管时 makeKey | TS + addon | `type:'panel'` + addon 调 `makeKeyWindow` | `focusable:false` → WS_EX_NOACTIVATE；接管时 `setFocusable(true)` + `focus()` | X11：WM_HINTS input=False；Wayland：见 §3 | |
| 磨砂 | addon / Electron | `vibrancy`，或 addon 挂 NSVisualEffectView / Liquid Glass | `backgroundMaterial:'acrylic'|'mica'`（不能和 `transparent:true` 同时用） | KWin：`_KDE_NET_WM_BLUR_BEHIND_REGION`；GNOME 没有，退回 CSS 半透明 | 视觉降级可以接受 |
| 剪贴板守卫 | TS + addon | `NSPasteboard.changeCount` | `GetClipboardSequenceNumber` | X11 XFixes selection 事件；Wayland 只能在获得焦点时读 | |
| 全局指针遥测 | TS | `screen.getCursorScreenPoint()`，不需要 TCC | 同左（GetCursorPos） | X11 ✅；Wayland ❌ | |
| 第三方窗口拖入检测（后期） | addon / Rust | CGEventTap(listenOnly) + AX，需要 TCC | `SetWinEventHook(EVENT_SYSTEM_MOVESIZESTART/END)`，不需要权限【文档】 | X11 `_NET_CLIENT_LIST` + ConfigureNotify；Wayland ❌ | |
| 宿主原生 OS 座席 | — | macOS guest（VZ） | Windows Sandbox / Hyper-V VM【推测】 | 不需要 | Seat API 统一为 `kind:"desktop-vm"` 加 `os` 字段 |

### 1.2 进程与语言（替换 ENGINEERING_PLAN §1.1 中的 seatd 一行）

| 组件 | 语言 | 说明 |
|---|---|---|
| `glass`（Electron main + 共享玻璃 renderer） | TS | 不变 |
| `glass-native.node` | Rust（napi-rs） | 一个 crate，按 `cfg(target_os)` 分三份平台代码。Node-API ABI 稳定，**不需要随 Electron 版本重编**，只需按架构编译【文档】 |
| `seatd` | Rust | 取代 Swift 版 seatd。闸门（原计划用 Swift Network.framework，改为 tokio）、Clone Journal、帧、通道、VmBackend、nm-host |
| `vz-shim`（可选） | Swift | 仅当要复用 apple/containerization（EXT4 rootfs 构建、vminitd）时保留，以子进程或静态库形式由 seatd 调用 |
| `pg-guest` / `glassd` | Rust | 不变（linux-seat） |

**Swift 能否完全去掉**：`objc2-virtualization` 是从 Apple SDK 自动生成的绑定，覆盖 `VZVirtualMachine`、`VZMacPlatformConfiguration` 等全部类【文档】。回调用 `block2`，delegate 用 `define_class!`，VM 用 `initWithConfiguration:queue:` 绑到自建串行队列（`dispatch2`），这样 seatd 不需要 AppKit 主线程。签名时要带 `com.apple.security.virtualization` 授权。风险在于样例少、绑定写起来繁琐，所以 M0 加一项：用 objc2 启动一个 Linux VM、打通 vsock（P1）。失败就退回 Swift shim。这个决定还和 linux-seat 的选型联动：如果 libkrun 成为首选 Linux 后端（它本身用 Rust 写，有 C API，同时支持 HVF/KVM 和 free page reporting【文档】），Linux 座席就完全不需要 Swift。

### 1.3 napi-rs addon 的注意点

- AppKit 调用必须在主线程。Electron main 的 JS 线程就是 Cocoa 主线程，同步 napi 调用可以直接拿到 `MainThreadMarker`；异步回调回 JS 用 `ThreadsafeFunction`【文档】。
- **Electron 21 起启用 V8 memory cage**，不能用 `napi_create_external_arraybuffer` 把原生内存包成 ArrayBuffer，只能拷贝【文档】。按 0.56 ms/整帧的实测，这不构成瓶颈；而且默认帧路径根本不经过 main 进程。
- addon 的职责清单（三平台同名接口，不支持的平台返回 `Unsupported`）：`makeKeyNoActivate(win)`、`setGlassMaterial(win, kind)`、`pasteboardSeq()`、`attachSurfaceLayer(win, handle)`（可选的零拷贝）、`watchForeignWindowDrag()`（后期）。

## 2. 帧呈现：可移植默认路径与平台快路径

| 路径 | 平台 | 拷贝次数 | 叠加层 | 复杂度 | 结论 |
|---|---|---|---|---|---|
| **seatd → loopback WS（token 认证，二进制 LZ4 脏矩形）→ 玻璃 renderer：WASM 解压 + WebGL2 `texSubImage2D`** | 全部 | 解压 1 次 + 上传 1 次 | HTML 叠加天然在上面 | 低 | **默认** |
| IOSurface（mach port）→ addon 挂 CALayer | macOS | 0 | 要把原生 NSView 夹在两层 WebContentsView 之间 | 中 | 可选优化 |
| 共享 D3D11 纹理（NT handle）→ DirectComposition visual | Windows | 0 | 同上 | 中高 | 可选优化 |
| dmabuf → Wayland subsurface | Linux | 0 | 难 | 高 | 不做 |

- 玻璃 UI 的 partition 要对 seatd 的 loopback 端口单独放行。“环回/私网默认拒绝”只作用于座席 partition（与 safety-state #9 一致），而且 `host-resolver-rules` 是整个 Electron 进程生效，所以玻璃 UI 应直接连 `127.0.0.1:<port>`，不要通过域名。
- 代价估算：2× Retina 下全屏滚动约 20 MiB/帧原始数据，LZ4 后约 3–6 MiB【推测】，30–60 fps 在回环上可以承受；静态画面接近 0。M0 测 CPU 与功耗（P3），超过预算再启用平台快路径。

## 3. Electron 非激活 / 不抢焦点 / 透明玻璃：三平台对照

| 能力 | macOS | Windows 10/11 | Linux X11 | Linux Wayland（Electron 38+ 默认）|
|---|---|---|---|---|
| 显示但不激活 | ✅ `type:'panel'` + `showInactive` + `focusable:false`【实测】 | ✅ `showInactive`(SW_SHOWNOACTIVATE) + `focusable:false`(WS_EX_NOACTIVATE)，并且会自动 `skipTaskbar`【文档】 | ✅ 大多数窗口管理器可行，依赖 `_NET_WM_USER_TIME` 等提示【推测】 | ⚠️ 由合成器决定；客户端无法保证【文档】 |
| 接管时成为焦点 | addon 调 `makeKeyWindow`，不激活 App（V2） | 撤掉 NOACTIVATE 后 `focus()`。前台锁（foreground lock）允许“刚收到输入的进程”切前台，人类刚点过，应能通过【推测】 | `focus()` ✅ | 人类真实点击会让合成器给焦点 ✅；程序主动聚焦 ❌ |
| 自定位 / 侧边轨布局 | ✅ | ✅ | ✅ | ❌ `setPosition` 无效【文档】 |
| 置顶策略 | ✅ level 可选 | ✅ `setAlwaysOnTop(level)` | ✅ `_NET_WM_STATE_ABOVE` | ⚠️ 不可靠 |
| 透明 + 桌面磨砂 | ✅ vibrancy / NSVisualEffectView | ⚠️ 亚克力/云母不能配 `transparent:true`（分层窗口冲突，会黑底或失效）【文档】→ 用不透明窗 + `backgroundMaterial` + CSS 半透明 | ⚠️ 需要合成器；磨砂只有 KWin 支持 | ⚠️ 透明可以；磨砂只有 KWin 协议 |
| 点击穿透 | `setIgnoreMouseEvents(true,{forward:true})` | 同左 | 同左 | 部分支持 |
| 全局光标 / 第三方窗口 | ✅ 光标不需要权限；拖入要 TCC | ✅ 都不需要权限 | ✅ | ❌ |
| JS 对话框抢焦点 | 用 `disableDialogs:true` 解决【实测】 | 同一开关（Win 上 alert 后焦点异常的 bug 也被绕开）【文档】 | 同左 | 同左 |

**Linux 策略**：v1 检测到 Wayland 会话时自动加 `--ozone-platform=x11` 走 XWayland。代价是分数缩放下字体略糊，以及 XWayland 窗口无法获取原生 Wayland 窗口的信息。v2 在 wlroots/KDE 上接 `wlr-layer-shell` 做侧边轨（GNOME 不支持，保留 XWayland）。

**Windows 策略**：玻璃窗 `frame:false` + `backgroundMaterial:'acrylic'`，不设 `transparent:true`；需要异形外框时改为在不透明窗口内用 CSS 画。另外 UIPI 限制普通权限进程注入或观察提权窗口，这只影响后期的“第三方窗口拖入”。

## 4. Seat API（MCP）草案 v0.2

### 4.1 传输与身份

- **stdio**：glass 拉起本地 Agent 子进程（例如 Claude Code 的 MCP 配置）。
- **Streamable HTTP**：`127.0.0.1:<port>/mcp` + Bearer token（每个 Agent 一个，可吊销）。用于不能由我们拉起的 Agent。
- **UDS / Named Pipe**：给 seatd 和语音大脑等内部客户端。
- 每个 token 绑定一组座席和一个**能力档**：`observe-only` / `act` / `act+fs`。审计日志按 token 记录（与 safety-state 按 partition 签发闸门 token 的思路一致）。

### 4.2 两种接入模式

| | **Driven（外部驱动）** | **Resident（座席内常驻 Agent）** |
|---|---|---|
| 例子 | Claude Code、Codex、自研 Python 编排器、语音大脑 | ChatGPT 桌面版 + Skydive、Claude 桌面版的 computer use、任何自带 CUA 的 App |
| 谁产生动作 | 我们（CDP / XTest / guest helper）按 MCP `act` 执行 | Agent App 在 guest 内自行注入（CGEventPost / XTest / SendInput） |
| 仲裁执行点 | FloorArbiter 在 `act` 入口校验 epoch；接管时拒绝在途动作 | guest 内 **注入过滤器**：人类接管时按来源丢弃 Agent 注入的事件；必要时冻结 Agent 进程（SIGSTOP/挂起）；人类输入经虚拟 HID/uinput 进入，不受影响 |
| 我们提供 | 呈现、仲裁、观察、气闸、时光机、交还差异 | 呈现、仲裁、气闸（按 App 白名单出站）、时光机、变更轨迹；可选的“合作通道” |
| 交还感知 | `floor.wait` 返回结构化人类增量 | Agent 只能自己看屏；合作型 Agent 可以调 `floor.wait` 拿增量 |
| 谁创建座席 | Agent 或人类 | **只能人类**（在玻璃 UI 里选“在座席中运行 ChatGPT”） |

**按来源丢弃注入输入**（Resident 仲裁的核心，三平台对应关系）【推测，列为 M0 实验 P5】：
- macOS guest：guest helper 安装 active `CGEventTap`（需要 guest 内辅助功能授权，由 mac-seat 方案预置）。读取 `kCGEventSourceUnixProcessID`：等于 Agent App 的 PID，或事件不是 HID 来源时，在 `HUMAN_TAKEOVER` 期间返回 NULL 丢弃。
- Linux/X11 guest：人类输入改由专用 uinput 设备注入；接管时 `XIChangeProperty` 禁用 “Virtual core XTEST pointer/keyboard” 这两个从设备，Agent 的 XTest 注入就失效。
- Windows guest：`WH_MOUSE_LL`/`WH_KEYBOARD_LL` 钩子遇到 `LLMHF_INJECTED`/`LLKHF_INJECTED` 的事件就丢弃；人类输入走虚拟 HID，不带 injected 标志。
- 观察到 Agent 的注入被持续丢弃时，UI 显示“Agent 已暂停”胶囊。交还时恢复放行，并在 guest 内弹一条非模态提示（可选），帮助视觉型 Agent 重新对齐。

### 4.3 工具（Driven 模式；Resident 合作通道只开放带 ★ 的）

| 工具 | 入参（摘要） | 返回 / 错误 |
|---|---|---|
| `seat.list` ★ | — | `[{seat_id, kind, os?, title, owner, epoch, lod}]` |
| `seat.open` | `{kind:"web"|"linux-app"|"terminal"|"desktop-vm", url?|app?, profile?, policy_pack?}` | `{seat_id}`；`desktop-vm` 和 Resident 座席返回 `PolicyDenied`（只能人类创建） |
| `seat.close` | `{seat_id}` | — |
| `observe` | `{seat_id, want:["screenshot","ax","dom","text","url"], region?, max_nodes?}` | `{epoch, owner, frame_seq, image(MCP image content), ax_tree?, dom_summary?}` |
| `act` | `{seat_id, epoch, idempotency_key, action:{type:"click"|"double_click"|"move"|"drag"|"scroll"|"key"|"type"|"insert_text"|"navigate"|"select_option"|"upload"|"wait", target:{x,y}|{ax_ref}|{selector}, …}}` | `{ok, epoch, effects}`；错误：`FloorPreempted{new_epoch}`、`StaleEpoch`、`Held{tx_id, risk}`、`PolicyDenied{rule}`、`TargetNotFound`、`PathOutsideWorkspace`（upload） |
| `floor.status` ★ | `{seat_id}` | `{owner, epoch, since}` |
| `floor.wait` ★ | `{seat_id, until:"agent", timeout_s}` | `HANDOFF_BACK{epoch, human_delta:{dom_diff?, ax_diff?, files_changed[], before/after 缩略图}}` |
| `checkpoint.create` ★ | `{seat_id?, label}` | `{ckpt_id}`（R1 也会由 `act` 自动触发） |
| `checkpoint.list` ★ / `checkpoint.restore` | `{ckpt_id}` | `{workspace_restored, web_restored, rewind_to_turn, reflection_constraint}`；restore 默认需要人类确认（可配置） |
| `outbox.list` ★ / `outbox.get` ★ | `{tx_id?}` | `[{tx_id, risk, summary, status:"staged"|"approved"|"pulled_out"|"dropped"}]`。**没有 approve 工具**，批准只能由人类在玻璃 UI 完成 |
| `custody.suggest` | `{seat_id, direction:"out", reason}` | 在玻璃上提示人类“拖出到桌面处理”（Agent 不能自行移交） |

**通知**（MCP notifications / `resources/updated`）：`floor/changed`、`outbox/updated`、`checkpoint/created`、`seat/closed`。**资源**：`seat://{id}/frame`（最新截图）、`seat://{id}/ax`、`seat://{id}/events`（带游标的事件流）。

**语义约定**：
- `act` 必须带当前 epoch。人类接管会让 epoch+1，所有旧 epoch 的动作当场拒绝，**不排队**。
- `idempotency_key` 防止 Agent 重试时重复执行，比如重复点“发送”。
- `Held` 表示动作已经执行到网络层，但被气闸挂起。Agent 应继续做别的事，通过 `outbox/updated` 通知得知结果，不要重试。

### 4.4 和平台无关的部分

Seat API、策略、epoch 语义、错误模型、事件流全部在 TS 层，没有一行平台代码。平台差异只表现为 `seat.open` 支持的 `kind`/`os` 集合不同（例如 Windows 宿主没有 `os:"macos"`），由 `seat.list` 和能力协商告知 Agent。

## 5. 风险与 M0 增补实验

| # | 风险 | 实验 | 通过标准 |
|---|---|---|---|
| P1 | `objc2-virtualization` 绑定是否足以替代 Swift | Rust 启动 Linux VM（kernel+initramfs）、打通 virtio-socket、正常停机 | ≤300 行 Rust 跑通；否则保留 Swift shim |
| P2 | napi-rs addon 在 Electron 里的 makeKey 不激活（即 V2 的实现） | addon 调 `makeKeyWindow`，前后读取 `lsappinfo front` | 前台不变，panel 接收键盘 |
| P3 | 可移植帧路径的 CPU/功耗 | 2× Retina 下 LibreOffice 连续滚动 60 s，测 `powermetrics` 和 glass renderer CPU | 平均 CPU 低于 1 个核的 30%；否则启用 IOSurface 快路径 |
| P4 | Windows / Linux 冒烟（不阻塞 macOS 交付） | CI 用 GitHub Actions 的 windows-latest 和 ubuntu（Xvfb）跑 Electron 非激活、CDP 输入和 `disableDialogs` 测试脚本（复用 shell-arch-exp 的 page.html） | 输入 trusted、`GetForegroundWindow` 或 `_NET_ACTIVE_WINDOW` 不变 |
| P5 | Resident 仲裁的注入过滤 | macOS guest 内 helper 用 CGEventTap 按 PID 过滤，Skydive 操作时由人类接管 | 接管期间 Agent 事件被 100% 丢弃，人类输入 0 丢失；释放后 Agent 继续 |
| P6 | 无 CoW 文件系统下的 Clone Journal 基线代价 | ext4 / NTFS 上 1 GB 工作区建立基线 | 给出阈值策略（细节归 safety-state） |

## 6. 对 ENGINEERING_PLAN 的修改建议

1. §1.1：seatd 从 Swift 改为 **Rust**，闸门用 tokio/hyper 代替 Network.framework；Swift 只作为可选的 `vz-shim`。
2. §1 帧路径：默认走“loopback WS + WASM LZ4 + WebGL2”，IOSurface 降为可选快路径。addon 改用 napi-rs（Rust），不再用 ObjC++。
3. §3.8 Seat API 换成本文 §4：加入 Driven/Resident 两种模式、按 token 的能力档，并去掉 Agent 侧的 approve 能力。
4. 仓库结构：`crates/seatd`、`crates/glass-native`、`crates/protocol`（从 schema 生成 TS 类型），以及可选的 `shims/vz-swift`。
