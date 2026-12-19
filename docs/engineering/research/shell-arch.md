# 宿主机玻璃壳 + Agent Web 座席：技术选型调研（shell-arch）

> 机器：MacBook Pro M1 Pro / 16 GB / macOS 26.6.2 (25G83)，磁盘剩余约 49 GB。日期：2026-12-18。
> 实测脚本和原始日志在 [shell-arch-exp/](shell-arch-exp/)。标【实测】的数字都出自这些脚本；标【推测】的是按文档或经验推断，没有在本机验证。

## 0. 结论先行

1. **Web 任务不要再走“VM 内 Xvfb+Chromium → 像素流 → 宿主壳”**。下面三种宿主内嵌方案都能让页面直接在宿主窗口里原生渲染，Agent 输入是 `isTrusted=true`，并且不抢焦点【实测】。对比之下，VM 方案要额外花 0.5–1.5 GB 内存（参考 linux-seat 的估算），还要承担软件光栅、编码、IME 和剪贴板桥接的复杂度，却换不来任何 Web 能力。
2. **推荐方案 A**：用 **Electron 当宿主主壳**，玻璃窗为 `type:'panel'` + `showInactive()` + 默认 `focusable:false`。每个 Web 座席是一个 `WebContentsView`，配独立的内存 `partition`，通过 `webContents.debugger`（进程内 CDP）驱动。再配一个小的 **Swift sidecar `seatd`**，负责 VM（Containerization）、CGEventTap/AX 拖拽桥、IOSurface 帧和 clone journal。Linux 应用的帧由一个 ObjC++ N-API addon 挂成 `CALayer(contents=IOSurface)`，零拷贝。
3. 选 A 而不选 B 的理由：**B（Swift + WKWebView）最省资源**，常驻少约 70 MB、磁盘少 260 MB【实测】，但它没有 CDP。于是 HTML5 拖拽会坏，https 也做不了进程内明文拦截，进程内气闸做不成；焦点仿真、AX 树和带 partitionKey 的 Cookie 注入也都拿不到，跟宿主 Chrome 之间的会话移交保真度也更低。在构想要求的“出站气闸硬保证”和“拖出到 Chrome”上，A 明显胜出。多出的约 70–90 MB 常驻，在 16 GB 上可以接受（单个真实网页就要 100–200 MB）。B 保留为 `SeatEngine` 接口后的“Lite 后端”。
4. **C（宿主 Chrome headless + screencast）不推荐当主路径**：基线最高（191 MiB【实测】，再加壳），而且要走 JPEG 像素流，Retina 下文字会糊，原生弹出层也拿不到。它的价值在于零额外磁盘、Chrome 自动更新，适合当“必须用真 Chrome”站点的备选。
5. 必须处理的坑（都有对策）：
   - Electron 原生 JS 对话框会**激活 App、抢走前台**【实测 3/3】，用 `disableDialogs:true` 解决（CDP 仍能收到对话框事件）【实测】。
   - 窗口设成 `focusable:true` 时，`showInactive()` 之后 `isFocused()` 返回 true【实测】，所以 Agent 态必须用 `focusable:false`。
   - Swift 程序必须打成 `LSUIElement` bundle：裸二进制会被激活并成为 key 窗口【实测】。
   - `<select>` 原生菜单和页面写剪贴板这两项还**没验证**（权限请求超时），列为第一优先的验证项。

---

## 1. 实测方法

- **内存口径**：用 `/usr/bin/footprint -p <pid>...` 取 **phys_footprint 之和**（Activity Monitor 的“内存”列用的也是它，共享页不会重复计）。RSS 之和只作参考，它会把共享框架重复计算 2–4 倍。进程集合 = 根进程的所有子进程；WKWebView 方案另外加上新出现的 `com.apple.WebKit.*` XPC 进程（它们是 launchd 的子进程）。脚本见 [mem.py](shell-arch-exp/mem.py)。
- **前台判定**：每一步后执行 `lsappinfo front`（Electron），或读 `NSWorkspace.frontmostApplication` + `NSApp.isActive` + `isKeyWindow`（Swift），比较前后是否一致。
- **事件判定**：测试页 [page.html](shell-arch-exp/page.html) 在捕获阶段记录每个事件的 `isTrusted`、`document.hasFocus()` 和 `visibilityState`，以及输入框的最终值。
- **真实页面**：依次打开 en.wikipedia.org/wiki/Macintosh、github.com/electron/electron、news.ycombinator.com，每页加载后等 4–5 s 再采样。每个座席用独立的 context/partition/data store。
- **版本**：Google Chrome 159.0.8154.108（本机已装）；Electron 40.10.3 / Chromium 144（来自本机 `~/Library/Caches/electron` 里缓存的 zip，没有联网下载）；系统 WebKit（macOS 26.6.2）。
- **局限**：每种配置只跑了 1–3 次，真实页面的增量受 GC 时机、广告和网络影响，波动约 ±30%。表中数字只说明量级。

## 2. 对比总表

| 维度 | **A. Electron 壳 + WebContentsView + CDP** | **B. Swift NSPanel + WKWebView** | **C. Swift 壳 + 宿主 Chrome headless + screencast** | 原计划：VM 内 Xvfb+Chromium+像素流 |
|---|---|---|---|---|
| 常驻（壳 + 1 个空玻璃窗） | **105 MiB**【实测】（6 进程：browser/GPU/utility/1 个 UI renderer） | **33 MiB**【实测】（App 17 + WebKit GPU/Network/WebContent） | 壳约 20 MiB【推测，按 B 的 App 部分】+ Chrome 基线 **191 MiB**【实测】 | VM 基线 + Xvfb + Chromium ≈ 0.6–1.5 GB【推测，引用 linux-seat】 |
| 壳 + 1 个测试页座席 | 137 MiB【实测】 | 75–80 MiB【实测】 | 约 20 + 290 MiB【实测 Chrome 部分】 | — |
| 壳 + 4 个座席（测试页 + 3 个真实站点） | **532 MiB**【实测】 | **467 MiB**【实测】 | 约 20 + **652 MiB**【实测】 | 约 1.5–3 GB【推测】 |
| 每个真实页面增量 | 约 30–200 MiB，Chromium 与 WebKit 同量级（wiki/github/HN：A ≈ 100/198/27，B ≈ 115/270/2，C ≈ 168/113/78）【实测，波动大】 | 同左 | 同左 | 同左 + VM 内存不归还（见 linux-seat） |
| 每多 1 个玻璃窗（只有玻璃 UI） | +23 MiB；加 `--process-per-site` 后 **+4.6 MiB**【实测】 | 约 0–2 MiB（原生 CALayer）【推测】 | 同 B | 同 A/B |
| 额外磁盘 | **+260 MB**（Electron.app 解压后；zip 114 MB）【实测】 | **≈0**（二进制 136 KB）【实测】 | ≈0（复用已装 Chrome 1.5 GB）；用 chrome-headless-shell 则约 +250 MB【推测】 | 镜像 0.6–1.2 GB + Chromium【推测】 |
| 不抢焦点 | ✅ `panel`+`showInactive`+CDP，点击/打字/IME/拖拽/文件框全过程前台不变【实测】；⚠️ 原生 alert 会激活 App，改 `disableDialogs:true` 后 ✅【实测】 | ✅ 前提是 LSUIElement bundle、`canBecomeKey=false`【实测】 | ✅ headless 本来就没有窗口【实测】 | ✅ |
| 事件 `isTrusted` | ✅ CDP `Input.*` 与 `sendInputEvent` 都是 true【实测】 | ✅ 合成 NSEvent 发给**非 key** panel 也是 true（包括 `setMarkedText`/`insertText` 组字）【实测】 | ✅【实测】 | ✅（XTest） |
| `document.hasFocus()` | 窗口失焦时为 false，可用 `Emulation.setFocusEmulationEnabled` 仿真为 true【推测：API 存在，没跑上】 | **false**，没有公开 API 可改【实测】 | true（headless 自带仿真）【实测】 | true |
| HTML5 拖拽 | ✅ `Input.setInterceptDrags`+`dispatchDragEvent`，dragstart/drop 都是 trusted【实测】 | ❌ 合成 mouseDragged 会触发 dragstart，随后 WebKit 起**真实 NSDraggingSession**，跟物理鼠标绑定，没有 drop，还写了拖拽剪贴板【实测】 | ✅【实测】 | ✅ |
| IME / 中文 | Agent：`imeSetComposition`+`insertText` ✅【实测】；人类接管：页面原生接收系统输入法，不再需要隐藏 textarea | Agent：`setMarkedText`+`insertText` ✅【实测】；人类：原生 | Agent ✅；人类要经像素流 + 隐藏 textarea 转发 | 隐藏 textarea + commit 文本 |
| 文件选择框 | ✅ `Page.setInterceptFileChooserDialog` → `DOM.setFileInputFiles`【实测】 | ✅ `WKUIDelegate runOpenPanel` 由宿主决定文件【实测】 | ✅【实测】 | 容器内处理 |
| JS 对话框 | ✅ 配合 `disableDialogs`；CDP 仍发 `javascriptDialogOpening`（confirm 默认返回 false）【实测】 | ✅ `WKUIDelegate` 拦截【实测】 | ✅ `handleJavaScriptDialog`【实测】 | 容器内 |
| 网络气闸（进程内明文） | ✅ `session.webRequest` / CDP `Fetch`，可挂起后放行；`setProxy` | ❌ https 拿不到明文；只能在 `WKWebsiteDataStore.proxyConfigurations` 做 L4/CONNECT 级拦截，内容级需要 MITM 加系统信任 CA（见 safety-state #4） | ✅ CDP `Fetch` | mitmproxy（重） |
| 快照 / 语义观察 | CDP DOM/AX 树/截图都齐 | JS 注入（`WKContentWorld`）；截图 `takeSnapshot` 只要 0–1 ms【实测】 | CDP 齐 | CDP 齐 |
| 与宿主 Chrome 移交 | 同属 Chromium，Cookie 语义一致（partitionKey/CHIPS/`__Host-`） | 引擎不同，partitioned cookie 没有公开 API【推测】 | 同属 Chromium | 同属 Chromium |
| 画面路径 | 原生合成，Retina 清晰，没有编码 | 原生合成 | JPEG screencast：54–56 fps、约 56 KiB/帧（800×600 q70）【实测】；Retina 下 ×4，文字有损 | 像素流 |
| 隔离强度 | 见 §5 | 见 §5 | 见 §5 | 最强（hypervisor） |
| 实现复杂度 | 中（JS/TS + 1 个小 addon + Swift sidecar） | 中（全 Swift，但自动化要自己造） | 高（帧管线 + 输入映射 + 弹出层缺失） | 高 |

## 3. 各方案细节与发现

### 3.1 A：Electron WebContentsView + `webContents.debugger`

【实测】结果：
- 玻璃窗配置为 `type:'panel', frame:false, transparent:true, vibrancy:'hud', focusable:false`，调用 `showInactive()`。Agent 点击、打字、组字、拖拽、文件框，**前 5 步每一步后的前台 App 都没变**。
- **原生 JS 对话框会抢前台**：Electron 默认的 `alert()` 会调 `showMessageBox`，3 次 alert 后 `lsappinfo front` 变成 "Electron"，而且 `Page.handleJavaScriptDialog` 救不回来。改用 `webPreferences.disableDialogs:true` 后连续 3 次 alert 前台都不变，CDP 仍收到 `Page.javascriptDialogOpening`（`type=alert`）。代价是 `confirm()` 一律返回 false。处理办法：把对话框事件转成 Commit Card；人类批准后，注入一次性的 `confirm=()=>true`，再重放 Agent 的动作。
- `focusable:true` 时，`showInactive()` 之后 `win.isFocused()` 返回 true（前台 App 没变）。不确定此时物理键盘会不会进玻璃窗，所以 **Agent 态固定用 `focusable:false`**。人类按下指针时再 `setFocusable(true)` 并让面板成为 key；这一步要验证不会激活 App（V2）。
- `backgroundThrottling:false` 时，即使窗口隐藏，页面 rAF 仍是 120/s，Agent 可以在收纳态（LoD0）继续工作。
- `capturePage` 裁 320×110 首次要 231 ms，不适合做 LoD1 实时条。LoD1 改成把**同一个 live WebContentsView 以负偏移放进 320×110 的小窗**，由窗口裁剪，零额外渲染【推测，待验证 V5】。
- 玻璃 UI 的 renderer 默认每窗约 +23 MiB；加 `app.commandLine.appendSwitch('process-per-site')` 后，同源玻璃 UI 共用一个 renderer，每窗 **+4.6 MiB**。不同 partition 的座席永远不会共进程，隔离不受影响。

还要注意：
- Electron 的 UA 带 `Electron/x`，要用 `session.setUserAgent` 改成同版本 Chrome 的 UA（含 UA-CH）。**Google/Microsoft 登录会识别嵌入式浏览器并拦截**（safety-state 估计成功率 10–40%）。这类站点走“拖出到真 Chrome”，或从宿主 Chrome 导入 Cookie。
- 本机缓存的 Electron 40 是 Chromium 144，比本机 Chrome 159 落后很多。项目要锁定**最新稳定版 Electron** 并跟进安全更新（Electron 只维护最近 3 个大版本）。

### 3.2 B：Swift 非激活 NSPanel + WKWebView（`.nonPersistent()`）

【实测】结果：
- **LSUIElement bundle** + `.nonactivatingPanel` + `canBecomeKey=false` + `orderFrontRegardless()`：前台 App 不变，`panel.isKey=false`，`NSApp.isActive=false`。
- **裸二进制的反例**：没有 bundle 时进程会被激活（`NSApp.isActive=true`、`panel.isKey=true`）。打包时必须带 Info.plist 的 `LSUIElement`。
- 对**非 key** panel 调 `sendEvent(NSEvent.mouseEvent…)` 触发点击，对 webView 调 `keyDown(with:)` 打字，用 `setMarkedText`（ObjC 动态调用）加 `insertText` 组字：全部 `isTrusted=true`，输入框得到 `a你好`。这与网上常见的“NSEvent 合成事件不可信”说法相反。
- `document.hasFocus()=false`。依赖焦点的站点（例如自动暂停、光标不闪、输入法候选位置）可能表现不同，WebKit 没有公开的焦点仿真。
- **HTML5 拖拽不可用而且有危险**：合成 `leftMouseDragged` 会触发 dragstart，随后 WebKit 启动真实的 `NSDraggingSession`。这个会话跟物理光标绑定，没有 drop，后面的事件也被吞掉，日志里还出现了 `CFPasteboardSetExpirationDate`（拖拽剪贴板被写入）。
- 内存最低（壳 33 MiB，+1 座席约 75–80 MiB），WebKit 的安全补丁随系统更新。
- 隐私数据存储有 `.nonPersistent()`。macOS 14+ 支持按 data store 设代理（`proxyConfigurations`），可以做 L4 级的气闸，但做不到内容级。

### 3.3 C：宿主 Chrome（独立 profile）headless + CDP over pipe

【实测】结果：
- 用 `--headless=new --user-data-dir=/tmp/… --remote-debugging-pipe`，**不开 TCP 端口**，在 sandbox 中也不需要端口绑定权限。
- 基线 191 MiB：browser 50、GPU 24.5、2 个 utility 17、6 个 renderer 约 100（含 spare renderer），可以用 flag 再压一些【推测】。
- 每个座席用 `Target.createBrowserContext` 隔离。`disposeBrowserContext` 后回收 58 MiB。
- 输入、拖拽、文件框、对话框都通过；页面 `hasFocus=true`。
- screencast：162–168 帧/3 s，约 56 KiB/帧（默认 800×600 视口，JPEG q70）。到 2× Retina 时，带宽和编解码大约 ×4，文字压缩痕迹明显。headless 的 `<select>`、autofill 等弹出层不在 screencast 里【推测】。
- 优点：零额外磁盘；Chrome 自动更新，补丁最快；UA 是真 Chrome。缺点：多一整个浏览器的基线，要走像素流，宿主壳要自己合成画面和映射输入。C 不能“一拖就变成宿主原生 Chrome 窗口”，headless 进程转不成有界面的进程，所以仍要做 Cookie 移交，没有省事。

### 3.4 D：其他候选

- **Tauri 2**：在 macOS 上就是 WKWebView + Rust。能力上限等于 B，NSPanel 等窗口控制又不如直接写 AppKit。对只做 macOS 的项目没有额外收益，排除。
- **CEF（Swift + CEF 窗口模式子 NSView）**：能把 Chromium 原生嵌进 Swift 窗口，带进程内 DevTools 消息和请求拦截，相当于“B 的壳 + A 的引擎”。但 framework 约 250–300 MB【推测】，内存只比 Electron 少 Node 那一份（约 10–20 MB【推测】）；还要 C++ 桥接，macOS 上要维护 5 个 helper bundle 和签名，复杂度明显更高。只有在必须把壳全部做成 Swift 时才值得，目前不推荐。
- **Electron 离屏渲染（OSR）+ 共享纹理给 Swift 窗口**：IOSurface 句柄只在进程内有效，跨进程要自己转 mach port，复杂而且增益小，排除。

## 4. 宿主玻璃窗本身：Electron vs 原生 Swift

| 项 | Electron | Swift/AppKit |
|---|---|---|
| 内存 | 首窗约 105 MiB；后续每窗 +4.6 MiB（加 process-per-site）【实测】 | 进程约 17–21 MiB，每窗几乎为零【实测 / 推测】 |
| 磁盘 | +260 MB | <1 MB |
| 非激活 | `type:'panel'` + `showInactive()` + `focusable:false` ✅【实测】 | `.nonactivatingPanel` + LSUIElement + `canBecomeKey` 开关 ✅【实测】 |
| 接管（成为 key 但不激活 App） | `setFocusable(true)` 后是否需要调用会激活 App 的 `focus()` **待验证（V2）**；不行就用 addon 调 `makeKeyWindow` | `allowKey=true; makeKey()`，这是 NSPanel 的标准行为【推测，高置信】 |
| 层级策略 | `setAlwaysOnTop(level)`、`setVisibleOnAllWorkspaces`、`moveTop/moveAbove`。构想要求“永不盖前景”，侧栏默认普通层级，审批卡用 floating | `level`、`collectionBehavior`、`order(.below, relativeTo:)`，粒度更细 |
| 透明 / 磨砂 | 整窗 `vibrancy`；CSS `backdrop-filter` 只能模糊自己窗口里的内容，模糊不了桌面 | 每个区域都可以放 `NSVisualEffectView`；macOS 26 还有 Liquid Glass（`NSGlassEffectView`）【推测：API 名需核对】。Electron 要用就得靠 addon |
| Linux 帧 | addon 挂 `CALayer(IOSurface)` 零拷贝；v0 用 canvas | 直接上 CALayer |
| 拖出检测（自家窗口） | `will-move`/`move` 事件 + `screen.getCursorScreenPoint()`（不需要 TCC） | `windowDidMove` + `NSEvent.mouseLocation`（不需要 TCC） |
| 全局指针遥测 | `getCursorScreenPoint` 轮询，不需要 TCC | `NSEvent.mouseLocation` 轮询或鼠标类 `addGlobalMonitorForEvents`：鼠标事件不需要 TCC【推测，文档说只有按键事件要辅助功能权限】 |
| 第三方窗口拖入检测 | 交给 seatd | `CGWindowListCopyWindowInfo` 拿 bounds 不需要权限，拿窗口标题要“录屏”权限；`CGEventTap(.listenOnly)` 要“输入监控”；`AXUIElement` 拿文档路径要“辅助功能” |
| 人类输入过滤 | `before-input-event`（键盘）。鼠标靠座席上方的透明“膜”覆盖层：在 AGENT 态拦住人类的 hover/click，pointerdown 时原子接管并用 CDP 重放首击 | 用覆盖层 NSView 的 `hitTest`，加本地事件监视 |

**TCC 最小集**：第一阶段（只做 Web 座席 + 自家窗口拖出）**不需要任何 TCC 权限**。要做“第三方原生窗口拖入”时，加“辅助功能”（AX，读标题/路径），或者“输入监控”（listenOnly tap），二选一即可。“录屏”只在需要窗口缩略图时才申请。

## 5. 隔离：被提示注入的页面能碰到什么

威胁分两档：① **提示注入**，攻击者只控制页面内容，诱导 Agent 做事，这是主威胁；② **浏览器 0-day**，renderer RCE 加沙盒逃逸，罕见但存在。

| 资源 | A Electron | B WKWebView | C 宿主 Chrome headless | Linux VM |
|---|---|---|---|---|
| 宿主文件系统 | renderer 受 Chromium Seatbelt 沙盒约束（`sandbox:true`），读不到文件。**真正的风险在 Agent 自己**：被诱导后可能经文件框上传 `~/.ssh`，或往任意路径下载。宿主必须对文件框和下载做 `/workspace` 路径白名单 | WebContent 受 Apple 沙盒约束；文件框和下载同样要在宿主侧限制 | 同 A | 只能碰到共享的 `/workspace` |
| 宿主 Cookie / 登录态 | 内存 partition 与用户 Chrome 完全无关，只有显式导入的单域 Cookie | `.nonPersistent()`，与 Safari 无关 | 独立 `--user-data-dir`，不读主 profile。但 browser 进程和主 Chrome 共用 Keychain 里的“Chrome Safe Storage”密钥，**renderer 拿不到**；browser 进程被攻破后理论上能解密主 profile【推测】 | 无 |
| 网络 | **默认能访问宿主能访问的一切**，包括 127.0.0.1 上的开发服务、seatd 和 LAN。必须：`webRequest` 拒绝私网/环回、`setProxy` 只走气闸、`host-resolver-rules` 防 DNS 重绑定、CDP `Fetch` 挂起 R3/R4 | 同样能全访问；只能做代理级 L4 管控，内容级很弱（只能 JS 注入，页面可以绕过） | 同 A（`--proxy-server`、`Fetch`） | 可以完全不配网卡，只留 vsock，物理上发不出去 |
| 剪贴板 | 页面在有用户激活时可以 `execCommand('copy')`，而 CDP 点击就算用户激活 → **可能覆盖人类剪贴板**【推测，V1】 | 同上，另外拖拽会写拖拽剪贴板【实测】 | headless 有自己的剪贴板实现【推测】 | 隔离 |
| 0-day 逃逸后 | 拿到用户权限（与用户的 Chrome 同级）；Electron 版本滞后会放大风险 | 用户权限；补丁随系统更新 | 用户权限；补丁最快 | 停在 VM 里 |

**补强清单**（A 方案必做，基本不增加内存）：
1. 每个座席一个**内存 partition**（不加 `persist:`）；`setPermissionRequestHandler` 全部拒绝（摄像头、麦克风、地理位置、通知、HID/串口/USB、剪贴板读）。
2. **文件框与下载的路径白名单**限定在 `/workspace/<seat>`，越界交给 Commit Card 人工确认。
3. **出站**：环回和私网全部拒绝，所有流量 `setProxy` 到宿主气闸，再加 `--disable-quic`；进程内 `Fetch` 挂起 R3/R4（与 safety-state 的方案一致）。
4. **Electron fuses**：关掉 `RunAsNode`、`EnableNodeOptionsEnvironmentVariable`、`EnableNodeCliInspectArguments`，打开 `OnlyLoadAppFromAsar` 和 `EmbeddedAsarIntegrityValidation`。座席 renderer 统一 `sandbox:true, contextIsolation:true, nodeIntegration:false`；`setWindowOpenHandler` 把新窗口收进同一 partition 的新玻璃窗；`will-navigate` 禁止 `file://` 和自定义协议。
5. **剪贴板零覆盖**：在座席 partition 里拒绝 `clipboard-sanitized-write`；隔离世界脚本捕获 `copy`/`cut` 并转进“座席私有剪贴板”；宿主再监控 `NSPasteboard.changeCount`，出现非人类写入就记日志并恢复。
6. **偏执模式**（可选）：把 Web 座席的 Chromium 放进 linux-seat 的 VM 跑，内存 +0.5–1.5 GB，换 hypervisor 级隔离。

**和 Linux 容器方案的差距**：对提示注入（主威胁）这一档，只要第 2、3、5 条由**宿主可信进程**强制执行，两者等价，因为攻击者需要的是“让 Agent 发出请求或上传文件”，而这两条路都被宿主卡住了。差距只在浏览器 0-day 链：VM 多一层 hypervisor。这档风险靠“跟进最新 Electron + 偏执模式开关”覆盖。

## 6. 推荐架构（落地形态）

```mermaid
flowchart LR
  subgraph E["Electron 主壳（单进程树，≈105 MiB + 每座席页面）"]
    G["玻璃窗 ×N：type=panel, showInactive, focusable=false<br/>玻璃 UI 共用 1 个 renderer（process-per-site）"]
    W["Web 座席：WebContentsView + 内存 partition<br/>webContents.debugger = FloorArbiter 执行端"]
    AL["气闸 A 类：webRequest / Fetch / setProxy"]
    AD["ObjC++ addon：CALayer(IOSurface)、makeKey 不激活、Liquid Glass"]
  end
  subgraph S["Swift sidecar seatd（≈15–25 MiB，推测）"]
    VM["Containerization VM（linux-seat）"]
    DB["CGEventTap/AX 拖拽桥"]
    CJ["Clone Journal（safety-state）"]
  end
  W --> AL
  S -- "unix socket：控制 / 事件；mach port：IOSurface" --> E
```

- FloorArbiter 放在 Electron main（单线程事件循环天然串行）。Web 座席的 Agent 动作走 CDP，人类动作是真实 OS 事件。接管时摘掉覆盖层，用 CDP 重放首击；交还时对比 DOM/AX 差异，生成 `HANDOFF_BACK`。
- 原计划里的 Cmd→Ctrl 映射、隐藏拼音 textarea、像素流，对 Web 座席**全部不需要**，只有 Linux 应用座席还要。
- 预算估算（Web 部分）：壳 + seatd 约 130 MiB，再加每个活跃页面 30–200 MiB；典型 3 个 Web 座席约 **0.45–0.6 GB**，磁盘 +约 270 MB。

## 7. 关键风险与验证方法（W1 优先）

| # | 风险 | 验证方法 | 通过标准 |
|---|---|---|---|
| V1 | Agent 点击触发页面 `execCommand('copy')` / `clipboard.writeText`，覆盖人类剪贴板 | 运行 [electron_risk_UNRUN.js](shell-arch-exp/electron_risk_UNRUN.js)（本次需要用户授权，超时未跑），比较 `NSPasteboard.changeCount` 前后 | 加上 §5 第 5 条后 changeCount 不变 |
| V2 | `<select>` 原生 NSMenu 弹出时进入模态跟踪，可能**占住物理鼠标**或激活 App；接管时 `setFocusable(true)` 加成为 key 是否会激活 App | 同一脚本：CDP 点击 `<select>`，看命令是否阻塞、前台是否变化；接管路径另做人工测试 | 不阻塞、不激活；否则改为 `focus + ArrowDown`，或用 `DOM` 直接设值，再派发 change |
| V3 | `focusable:true` 窗口在 `showInactive` 后 `isFocused=true`：物理键盘会不会进玻璃窗 | 人工在其他 App 打字，同时观察座席 keydown 日志 | Agent 态固定 `focusable:false`，此项只影响接管态 |
| V4 | Google/MS 登录识别嵌入式 Chromium | 改 UA/UA-CH 后测试 accounts.google.com 登录，以及 Cookie 导入后的会话保持 | 失败时走“拖出到真 Chrome”主路径 |
| V5 | LoD1 用 live view 负偏移裁剪，会不会触发重排或额外 GPU 开销 | 用 footprint + `powermetrics` 对比 | 内存 +<5 MiB，CPU 无明显增长 |
| V6 | 3–5 个玻璃窗 + Space 切换 / 全屏 App 下的层级 | 人工走查（`visibleOnFullScreen`、Mission Control） | 不切 Space，不盖住前台 |
| V7 | 长时间运行后的内存漂移、partition 销毁后是否回收 | 24 h 循环开关座席，用 footprint 采样 | 销毁后回到基线 ±20 MiB |
| V8 | Electron 版本滞后 | CI 跟踪 Electron stable，Chromium 落后不超过 1 个大版本 | — |

## 8. 与其他组的接口

- **linux-seat**：已在板上回复（#6）。seatd 持有 VM，生成 IOSurface，通过 mach port 交给 Electron addon，帧元数据为 `{surface_port, dirty_rects[], cursor, seq}`；v0 走 unix socket 传 LZ4 脏矩形到 canvas。code-server 的 UI 放进 Web 座席（WebContentsView），服务端留在 VM。
- **safety-state**：A 类气闸用 `session.webRequest` / CDP `Fetch`，与本报告的推荐完全一致。safety-state 在 #4 已指出 WKWebView 拦截不了 https，这是我不选 B 的主要原因之一。会话移交用 CDP `Network.setCookies`（支持 partitionKey），撤权用 `session.clearStorageData()` 加丢弃 partition。
