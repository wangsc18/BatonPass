# Linux 虚拟座席（非 Web 应用）最轻实现方案调研

> 作者：linux-seat ｜ 日期：2026-12-18 ｜ 机器：M1 Pro / 16 GB / macOS 26.6.2 / 磁盘剩余约 49–61 GB
> 标注约定：**[实测]** 在本机测过；**[文档]** 出自官方文档/源码说明；**[推测]** 依据社区数据或第一性原理估算，第一周要验证。
> 本机没有装任何容器运行时，run_command 也没有网络，所以运行时相关数字都是 [文档]/[推测]，帧传输开销是 [实测]。

---

## 0. 结论先行（TL;DR）

1. **运行时**：不用 OrbStack（闭源，商用要付费，开源项目不能把它当硬依赖），也不用 Lima/Colima（完整发行版 VM，空载 0.3–0.6 GB，启动要 10 秒以上）。推荐在宿主 Swift 进程里**直接嵌入 `apple/containerization` Swift 包**（Apache-2.0，基于 Virtualization.framework，自带极简内核、Swift 写的 `vminitd`（PID 1，走 vsock gRPC）、OCI→ext4 和 APFS clone），自己掌管 VM 生命周期和 vsock。不用 `container` CLI。后端抽象出一层，**libkrun** 作为第二后端（它支持 free page reporting，vsock 端口可以直接映射成宿主 unix socket）。
2. **拓扑**：**1 个常驻“核心 VM”**（终端/代码执行、code-server 服务端、Agent 工具）+ **每个重型 GUI 应用一个“应用 VM”，应用关了 VM 就销毁**（LibreOffice、任意 GUI 应用）。原因：VZ 只部分支持 balloon，guest 里释放的页**不会还给 macOS**（官方 technical-overview 原话），要拿回内存，最可靠的办法是销毁 VM。每多一个 VM 固定多花约 80–150 MB [推测]，换来“关应用即全额还内存”和应用之间的隔离。如果第一周实验证明 balloon 能把内存还给宿主，就退回“单 VM + balloon 控制器”。
3. **少跑像素流**：**终端**和 **code-server** 都不走像素流。终端由宿主渲染（SwiftTerm 或 xterm.js），通过 vsock 接 guest 的 PTY；code-server 的 UI 跑在宿主 Web 座席里（shell-arch 的方案），只有服务端在 VM 里。这样 IME、剪贴板隔离、Retina 都由宿主原生处理。**只有 LibreOffice 和任意 X11 应用**才需要像素管线。
4. **像素管线**：**不用 Selkies/pixelflux**。它为浏览器加网络传输设计，JPEG/H.264 编码加上 Python/GStreamer 栈在本机回环上是纯浪费。v0 用 **TigerVNC `Xvnc`（每个应用一个 display）+ 宿主上自写的极简 Swift RFB 客户端（只用 Raw/ZRLE 编码，关闭剪贴板）**，guest 端零自研代码。v1 换成**单个 Xvfb + XComposite/XDamage 按窗口取像素的自研小守护进程 `glassd`**（相当于去掉 Xpra 那一大坨的 rootless 模式），**脏矩形 + LZ4、不用有损编码**，走 **vsock**。实测：2880×1800 的全帧 LZ4 单核 7 ms，打字产生的脏矩形 0.03 ms。
5. **镜像**：基底用 **Debian trixie-slim（glibc）**，不用 Alpine。Alpine 总共只省大约 70–150 MB，但会让 code-server 的 glibc tarball、manylinux wheel、“任意 Linux GUI 应用”这三样都出兼容问题。应用做成**只读 erofs/squashfs 包，按需下载**，guest 从 virtiofs 上 loop 挂载。可写层用稀疏 ext4 + APFS clone。
6. **典型负载估算**（终端 + code-server + 可选 LibreOffice）：**Linux 侧常驻约 0.6 GB（不含 LO）/ 约 1.1–1.3 GB（含 LO）；磁盘约 0.6 GB / 约 1.1 GB（LO 用 erofs 压缩后约 0.85 GB）** [推测]。原计划（OrbStack + linuxserver 镜像 + Selkies，VM 里还跑 Chromium）大约要 1.9–3.2 GB 内存、3 GB 以上磁盘。

---

## 1. 运行时对比

| 运行时 | 架构 | 空载内存 | 每容器/VM 增量 | 磁盘占用 | 启动 | 内存回收 | 宿主共享目录 | 许可 | 结论 |
|---|---|---|---|---|---|---|---|---|---|
| **apple/containerization（Swift 库，嵌入）** | 每个容器一个轻量 VM（VZ），极简内核 + `vminitd`（Swift static musl） | **0**，没有常驻 daemon VM [文档] | 内核加 init 约 40–80 MB，再加应用本身 [推测] | 内核约 15–30 MB + init 镜像几 MB；每个镜像解包成一次 ext4，每个容器的 rootfs 是 APFS clone，接近零增量 [文档] | 亚秒级（Alpine 约 0.4–0.7 s）[文档/社区] | ❌ VZ balloon 只部分支持，guest 里释放的页**在 VM 停止前不还给宿主**；没有 free page reporting [文档: technical-overview “Releasing container memory to macOS”] | virtiofs（VZ 原生）；元数据密集的 IO 慢 | Apache-2.0 | **首选后端** |
| apple/container（CLI） | 同上，外加 launchd 下的 apiserver/helper 服务 | 服务进程几十 MB [推测] | 同上；默认上限 1 GB / 4 vCPU [文档] | 同上 | 同上 | 同上 | virtiofs；可以用 `--publish-socket` 转发 unix socket | Apache-2.0 | 原型可以用；正式产品用库，自己掌管 vsock |
| OrbStack | 单个共享 VM（自研优化） | 约 0.15–0.45 GB [厂商/社区] | 只多进程 RSS | App 加稀疏数据盘，约 1 GB 起 [推测] | 约 2 s | ✅ 动态还内存（厂商声称；页缓存/构建缓存仍会留着） | 自研高性能共享 | **闭源**；个人免费，商用 $8/人/月 | ❌ 不能当开源项目的硬依赖，最多作为可选后端 |
| Lima / Colima（vz） | 完整发行版 VM（Ubuntu + systemd + cloud-init + containerd） | 0.3–0.6 GB [推测] | 容器进程 | 云镜像约 0.6 GB 下载，用起来 2–3 GB [推测] | 10–30 s | ❌ 同样受 VZ 限制 | virtiofs / reverse-sshfs | Apache-2.0 / MIT | ❌ 太重 |
| Lima（krunkit）/ libkrun | 极简 VMM 库（HVF），内核打包在 libkrunfw | 很小，VMM 本身几 MB [推测] | 内核加应用 | libkrunfw 约 20–30 MB [推测] | < 1 s | ⚠️ 协商 free page reporting（v1.19+ 有 `krun_set_balloon_free_page_reporting_mode`），但 macOS 上 hv 映射内存的 `MADV_FREE` 可能等于空操作，**实际还不还要实测** [文档/issue] | 自研 virtio-fs；vsock 端口→宿主 unix socket | Apache-2.0；libkrunfw 是 LGPL-2.1 + GPL-2 内核 | **第二后端**，留作内存回收的备选 |
| 手写 VZ 极简 VM（Swift） | 自己写内核/initramfs/设备配置 | 0 | 同 Containerization | 同上 | 同上 | 同 VZ | 同 VZ | 自定 | ≈ 重写一遍 Containerization，**不值得**，直接用它的库 |

**挂起/恢复**：VZ 从 macOS 14 起有 `saveMachineStateTo/restoreMachineStateFrom`，但有限制：配置必须完全一致、`machineIdentifier` 要固定，virtiofs 共享目录在挂起期间改动后，恢复时 guest 缓存会不一致 [文档/社区]。**不建议拿 VM 快照做“时光机”**。回滚交给 safety-state 的宿主 APFS 方案，VM 只做冷启动（亚秒级）+ 应用重开。

### 1.1 一个共享 VM 跑多个 app vs 每个 app 一个 VM

| 维度 | 单个共享 VM | 每个 app 一个 VM | **推荐：核心 VM + 重型应用按需 VM** |
|---|---|---|---|
| 固定开销 | 1 份内核/X/缓存 | N 份（每份约 80–150 MB [推测]：内核约 30 + init 约 5 + Xvfb 约 10–35 + GTK/字体库页缓存约 50–100） | 1 + 重型应用数 |
| 关闭应用后还内存 | ❌ VZ 下不还，峰值一直占着，只能靠 macOS 压缩/换出 | ✅ 销毁 VM，全额归还 | ✅ 重型应用关掉就还；核心 VM 本身小且稳定 |
| 隔离与爆炸半径 | 同一个内核 | 强 | 强 |
| 不同发行版/依赖冲突 | 只能一种 | 每个 app 可以不同 | 可以不同 |
| 复杂度 | 低 | 中（多个 vsock、多份镜像） | 中 |

页缓存双缓冲：宿主 APFS 的页缓存和 guest 的页缓存会各存一份。只读 rootfs 的块设备用 `VZDiskImageCachingMode.uncached`，避免宿主再缓存一份 [推测：VZ 不支持 virtio-fs DAX，没法彻底消除]。

---

## 2. 最小 Linux 用户态镜像

| 组件 | Alpine（musl） | Debian trixie-slim（glibc） | 备注 |
|---|---|---|---|
| 基底 | 约 8 MB 解包 | 约 75–80 MB 解包 | [文档] |
| LibreOffice（Writer + Calc，含 common） | common 310.6 MiB + writer 11.4 + calc 23.4 ≈ **345 MiB**，加上依赖（icu、boost、poppler…）约 450 MB [文档: pkgs.alpinelinux.org] | `--no-install-recommends` 的 writer + calc 镜像总共约 400–500 MB [社区] | 两边差不多 |
| code-server | ❌ 官方 tarball 要求 glibc ≥ 2.28，Alpine 得用 gcompat 或者 VS Code 的 alpine-arm64 server | ✅ 官方 arm64 tarball（自带 node）[文档]；解包约 0.35–0.5 GB [推测] | MIT |
| Xvfb/Xvnc + 字体 | 约 30–50 MB | 约 40–60 MB | [推测] |
| Python wheels / 任意 GUI 应用 | musllinux wheel 少；AppImage、.deb 基本不能用 | manylinux、.deb、AppImage 都能用 | 兼容性决定选 Debian |

**按需加载与复用**：
- 基底镜像（Debian slim + Xvnc/glassd + 字体）解包成一次 ext4，每个 VM 的可写层用 **APFS `clonefile`** 克隆（Containerization 本来就是这么做的）[文档]，盘本身是稀疏文件。
- 应用包：`libreoffice-<ver>.erofs`（lz4hc 压缩后约 150–200 MB [推测]），**第一次打开 LO 时才下载**，放到宿主 `~/Library/Application Support/<proj>/apps/`，通过只读 virtiofs 共享进 guest，再在 guest 里 `mount -o loop,ro` 加 overlayfs。不需要块设备热插拔（VZ 基本不支持热插拔）。
- 内核需要开 `erofs`/`squashfs`、`overlayfs`、`loop`、`virtio_balloon`（含 `PAGE_REPORTING`）、`vsock`、`virtiofs`。Containerization 自带的内核配置有没有这些要核对，必要时用它的 kernel 构建目录重新编一个（第一周实验 E2）。

---

## 3. 窗口画面输出与输入注入

### 3.1 先砍掉不需要像素流的应用

| 应用 | 推荐呈现方式 | 理由 |
|---|---|---|
| 终端 / 代码执行 | 宿主原生终端渲染（SwiftTerm 或宿主 webview 里的 xterm.js）↔ vsock ↔ guest PTY（`vminitd` 本身支持带 TTY 的 exec） | 0 像素、原生 IME、原生 Retina、内存几 MB |
| VS Code | code-server 服务端放在核心 VM（约 250–500 MB RSS [推测]），UI 由宿主 Web 座席打开 vsock 转发出来的端口 | 不在 VM 里跑 Electron/Chromium；VS Code 桌面版放进 VM 等于再塞一个 Chromium（见 3.6） |
| LibreOffice、任意 GUI 应用 | 像素管线（3.2） | 没有替代方案 |

### 3.2 像素管线方案对比

| 方案 | guest 组件与内存 | 脏区域 | 编码/CPU | 按窗口 | 成熟度 | 结论 |
|---|---|---|---|---|---|---|
| Selkies + pixelflux（原计划） | Python + pixelflux（Rust），每个 display 一套，RSS 约 100 MB 以上 [推测] | xxh3 条带哈希 | JPEG/H.264 条带（x264 软件编码） | ❌ 每个 display 一套 | 高，但面向浏览器 | ❌ 本机回环用不上有损编码，栈太重 |
| **Xvnc（TigerVNC）每 app 一个 display** | 一个进程同时是 X server 和 RFB 服务端，约 20–40 MB + 帧缓冲 [推测] | X 内部的 damage | Raw/ZRLE（本机），几乎不花 CPU | ❌（app 等于 display） | 很高；支持 `SetDesktopSize`，宿主改窗口大小就能跟着改分辨率 | **v0 推荐**：guest 端零自研代码 |
| Xvfb + 自研捕获（MIT-SHM + XDamage，整个 root） | Xvfb 约 10 MB + 帧缓冲 + 守护进程 5 MB | XDamage 矩形 | LZ4 | ❌ | 自研少量代码 | 是 v1 的子集 |
| **Xvfb + XComposite/XDamage 按窗口（rootless，`glassd`）** | 一个 Xvfb（root 帧缓冲）+ 每个窗口的 backing pixmap + 守护进程 | 按窗口 XDamage | LZ4（无损） | ✅ 包括 override-redirect 弹窗/菜单，作为子玻璃窗 | Xpra 已证明可行；自研约 2–4k LOC [推测] | **v1 推荐**：多窗口、弹窗、改大小都对 |
| Weston / cage headless + wlr-screencopy / ext-image-copy-capture | wlroots/weston + pixman + Xwayland（X11 应用还得靠它） | 有 | 自己定 | cage ❌；自研合成器配 `ext-foreign-toplevel-image-capture-source` ✅ | 中，ARM headless 实践少 | v2 研究：text-input-v3 做 IME 最干净，参考 WSLg 的 Weston RAIL/VAIL |
| Xpra 服务端 + 自写客户端 | Python，RSS 100–200 MB [推测] | 按窗口 | 多种 | ✅ | 高 | ❌ 太重；客户端协议也复杂 |

### 3.3 实测：不编码时的帧传输代价 [实测]

脚本：本地实验微基准 `frame_bench.py`。合成的 IDE 风格画面（Menlo 抗锯齿彩色文字），2880×1800（1440×900 逻辑像素 @2x），4 Bpp，M1 Pro 单核。VZ/HVF 下 guest 的 CPU 接近原生。

| 操作 | 耗时 | 输出 |
|---|---|---|
| 原始全帧大小 | – | 20.7 MB |
| memcpy 全帧 | 2.2 ms | – |
| 64 行条带比较（找脏条带，numpy） | 1.2 ms | – |
| **LZ4 全帧**（Apple libcompression） | **7.0 ms** | 0.61 MB（34×） |
| zlib-1 全帧 | 35.8 ms | 0.56 MB |
| LZFSE 全帧 | 61.3 ms | 0.38 MB |
| JPEG q85 全帧（libjpeg-turbo） | 9.6 ms | 0.43 MB（有损，文字会糊） |
| **LZ4 一个脏条带**（2880×64） | 0.16 ms | 26 KB |
| **LZ4 打字产生的脏矩形**（200×60） | **0.03 ms** | 0.33 KB |

结论：**本机回环用“XDamage 矩形 + LZ4”就够了**，无损、文字锐利，CPU 和 JPEG 差不多，但比 H.264 便宜一个数量级，而且 guest 里不用装 x264/GStreamer。合成画面压缩率偏乐观，真实 UI 估计 10–20×；即使 60 fps 全屏重绘也只有约 60–120 MB/s，在 vsock 的承受范围内。连续视频才需要 H.264，那种情况可以在宿主用 VideoToolbox 硬件编码，只给录屏用。

### 3.4 传输：vsock，不用 TCP/WebSocket

- **vsock**：不走 IP 栈，也不暴露端口；即使 VM 网络被气闸锁到只能连代理，控制通道依然可用。Containerization 里宿主进程直接持有 `VZVirtioSocketDevice`；libkrun 能把 vsock 端口映射成宿主 unix socket。吞吐是几 Gbps 量级 [推测]。要注意 credit 流控，大块写入、调大 SO_SNDBUF，macOS 侧有非阻塞写的坑 [社区]。
- 宿主不需要 WebSocket。如果 shell-arch 选 Electron，帧最好由**持有 VM 的 Swift 进程直接画到原生 NSWindow/CALayer（IOSurface）**，Electron 只负责玻璃特效覆盖层；退而求其次是共享内存 + 渲染进程里 WebGL `texSubImage2D`（多一次 CPU 拷贝）。
- **更新（shell-arch #12）**：帧默认改走可移植路径：seatd → loopback WS → 渲染进程 WASM LZ4 解压 + WebGL2 上传（实测整帧拷贝 0.56 ms，打字脏矩形 6.4 µs，多一次拷贝可以忽略）。下面的 IOSurface 零拷贝降为可选优化。
- **原方案（#6，现在是可选优化）**：持有 VM 的 Swift sidecar 把各窗口解码到 IOSurface，通过 `IOSurfaceCreateMachPort` 交给 Electron 的 ObjC++ N-API addon，addon 在玻璃窗 NSView 上挂 `CALayer(contents=IOSurface)`，全程零拷贝。sidecar 对外暴露 `{surface_port, dirty_rects[], cursor, seq}`。v0 兜底：vsock→unix socket 传 LZ4 脏矩形，渲染进程用 canvas 画。
- 帧协议草案（guest→sidecar）：`{win_id, seq, x, y, w, h, stride, fmt=BGRA, codec=raw|lz4, bytes}`，另有 `WIN_CREATE{win_id, parent, override_redirect, title, wm_class, rect}`、`WIN_CONFIGURE`、`WIN_DESTROY`、`CURSOR{image, hotspot}`。

### 3.5 Retina 2x 与 display 策略

- 2x 渲染：`GDK_SCALE=2`、`Xft.dpi=192`、`QT_SCALE_FACTOR=2`；LibreOffice 的 gtk3 VCL 遵守 GDK_SCALE [推测，要验证]。代价是像素数 ×4：帧缓冲/pixmap 内存 ×4（1440×900 逻辑窗口 = 20.7 MB），捕获/LZ4 的 CPU ×4，不过见 3.3，绝对值很小。1x 渲染再放大会糊字（Xpra 被诟病的就是这个），不采用。
- 每 app 一个 display（v0）：N × (Xvnc 约 15 MB + 帧缓冲 21 MB)。单 display 按窗口裁切（v1）：1 份 root 帧缓冲 + 各窗口 pixmap，内存大致相同，但多窗口、弹窗、对话框、改大小都正确。
- 同一个 Xvnc/Xvfb 里，被遮挡的窗口靠 composite redirect 保留像素；**输入**前要先把目标窗口 raise，或者让各窗口在虚拟大屏上平铺不重叠，避免 XTest 坐标打到别的窗口上。

### 3.6 浏览器放进 VM 的代价（对照）

Chromium arm64 在 VM 里：磁盘约 0.3–0.4 GB；RSS 约 300 MB 基础 + 每个标签 50–150 MB；没有 GPU，只能软件光栅（SwiftShader/Skia CPU），2x 下滚动和视频非常吃 CPU；还要 `--shm-size` 约 1 GB；外加一路像素管线 [推测]。改成宿主内嵌后，**省约 0.5–1.5 GB 内存、约 0.4 GB 磁盘和大量 CPU**。VS Code 桌面版（Electron）放进 VM 的代价相同，所以 VS Code 用 code-server。

### 3.7 输入注入

- **XTest**：`XTestFakeMotionEvent`/`ButtonEvent`/`KeyEvent`。在 keysym 层面注入：宿主 NSEvent → keysym；keymap 里没有的 keysym，临时绑到一个空闲 keycode（xdotool 和 TigerVNC 都用这招）。v0 用 Xvnc 时，直接用 RFB 的 KeyEvent/PointerEvent。
- **修饰键清洗**：每个座席维护一个 pressed-set（键加鼠标按钮）；**控制权交接（人↔Agent）、宿主失焦、玻璃窗失焦时，补发所有 release**；Caps/Num 锁状态用 `XkbLockModifiers` 对齐；Cmd→Ctrl、Option→Alt 按应用配置；Cmd-Tab、Mission Control 等系统快捷键在宿主侧拦截，不转发。和 InputMuxDaemon 的单线程仲裁对接：仲裁队列里每次 epoch 切换都自动插入一次“release-all”。
- **IME**：宿主 `NSTextInputClient` 负责组字，预编辑文字由宿主覆盖层画出来；**只有提交的文本**进 guest。两条路：(a) 默认：逐字符用 Unicode keysym（`0x01000000+cp`）+ 临时 keycode 映射，GTK/Qt/LO 都通用，约 1 ms/字；(b) 增强：guest 里放一个**极简 XIM 服务端**（`GTK_IM_MODULE=xim`），它直接 commit 字符串，**而且能拿到应用上报的光标位置（spot location）**，正好用来给宿主定位候选窗 [推测：Qt5/6 已经去掉 XIM，只对 GTK 和 LO-gtk3 有效]。终端和 code-server 走宿主原生，没有这个问题。
- 剪贴板：Xvnc 关掉 cut-text（`-SendCutText=0 -AcceptCutText=0`），符合“0 剪贴板污染”。

---

## 4. 典型负载估算（一句话）

**终端 + code-server + LibreOffice 的整套 Linux 座席：常驻约 1.1–1.3 GB（不开 LO 时约 0.6 GB），磁盘约 1.1 GB（LO 用 erofs 压缩后约 0.85 GB；不装 LO 约 0.6 GB）** [推测]。

| 部分 | 内存 | 磁盘 |
|---|---|---|
| 核心 VM：内核 + vminitd | 40–80 MB | 约 30 MB |
| 核心 VM：shell/工具 + 页缓存 | 100–200 MB | 基底 + 工具 150–250 MB |
| code-server 服务端 + 扩展宿主 | 250–450 MB | 350–500 MB |
| LO 应用 VM：内核 + Xvnc@2x + 页缓存 | 120–200 MB | （共享基底，APFS clone） |
| soffice.bin（打开 1 个文档） | 250–400 MB | 400–500 MB（erofs 约 150–200 MB） |
| 宿主 Swift 座席管理 / VZ 进程开销 | 30–60 MB | 约 10 MB |
| *（code-server UI 在宿主 webview 里，约 150–250 MB，算在 shell-arch 那边）* | | |

对照原计划：OrbStack 空载 0.25–0.45 GB + Selkies 双槽（含 VM 内 Chromium），典型 1.9–3.2 GB，linuxserver 镜像 3 GB 以上磁盘。

---

## 5. 推荐架构（汇总）

```mermaid
flowchart LR
  subgraph HOST["macOS 宿主"]
    SM["SeatManager (Swift, 嵌入 apple/containerization)"]
    GW["玻璃窗: NSWindow/CALayer 或 Electron 覆盖层"]
    TERM["宿主终端渲染"]
    WEB["宿主 Web 座席: code-server UI"]
    PX["出站代理 (safety-state)"]
  end
  subgraph CORE["核心 VM (常驻, 上限 1.5-2 GB)"]
    PTY["PTY / 代码执行"]
    CS["code-server 服务端"]
  end
  subgraph APP["应用 VM (按需, 关应用即销毁)"]
    X["Xvnc v0 / Xvfb+glassd v1"]
    LO["LibreOffice / 任意 GUI"]
  end
  SM -- vsock --> CORE
  SM -- "vsock: 帧(LZ4 脏矩形)/输入" --> APP
  SM --> GW
  TERM -- vsock --> PTY
  WEB -- "vsock 端口转发" --> CS
  CORE -- "无 NIC: vsock 出站代理" --> PX
  APP -- "无 NIC: vsock 代理或完全断网" --> PX
  WS[("/workspace (宿主 APFS, virtiofs)")] --- CORE
  WS --- APP
```

---

## 6. 风险

| 风险 | 影响 | 缓解 |
|---|---|---|
| VZ 不还内存（没有 free page reporting） | 长会话下核心 VM 一直占着峰值 | 核心 VM 设硬上限（1.5–2 GB）；重型应用放按需 VM；E3 测 balloon 能不能还；空闲时可以热重启核心 VM（亚秒启动，但会话进程要能恢复） |
| Containerization 内核缺 erofs/loop/balloon reporting 等 | 按需应用包挂不上 | 用它的 kernel 配置重新编译（GPL 内核单独发布） |
| virtiofs 元数据性能、缓存一致性 | `node_modules` 慢；safety-state 回滚后 guest 看到旧内容 | 重 IO 目录（依赖、构建产物）放 guest 本地盘；回滚后 guest 端 `drop_caches` 并重开应用（和 safety-state 对接） |
| libkrun 的 TSI 网络 | guest 套接字直接借用宿主网络身份，**绕过气闸** | 用 libkrun 时禁用 TSI 并且不配 virtio-net，只留 vsock 代理 |
| 气闸要求“没有 NIC、只留 vsock”（safety-state #4） | OrbStack/Lima 做不到；Containerization/libkrun 可以 | 选定的后端都满足；guest 端加一个约 100 行的 TCP→vsock 中继（Containerization 已有 vsock socket relay 机制 [推测]） |
| 按窗口 rootless（v1）的窗口管理边角问题（焦点、弹窗定位、模态对话框、改大小协商） | 体验出 bug | 先上 v0（Xvnc 每 app 一个 display），v1 照着 Xpra 的行为表逐项补齐 |
| LO/GTK 在 GDK_SCALE=2 + Xvfb 下的 DPI 或字体问题 | 糊字或布局错乱 | E5 验证；不行就 `SAL_FORCEDPI` 或 Xft.dpi |
| XIM 方案对 Qt 应用无效 | 任意 Qt 应用只能逐字 keysym 输入 | keysym 方案兜底 |
| macOS 26 上 VZ API/授权变化 | 需要 `com.apple.security.virtualization` 授权和签名 | 开源发布要说明自签/ad-hoc 签名流程 |

---

## 7. 第一周验证实验（需要联网装依赖时，先在板上请示 coordinator）

| # | 实验 | 通过标准 |
|---|---|---|
| E1 | 用 `swift build` 编出 Containerization 示例（`cctl`），用 Debian slim 镜像启动一个 VM | 冷启动 < 1 s；空载 VM 进程 `phys_footprint` < 100 MB；磁盘增量 < 50 MB |
| E2 | 核对或重编内核：erofs/squashfs、loop、overlayfs、virtio_balloon + PAGE_REPORTING、vsock、virtiofs | 能挂上 `libreoffice.erofs`（从 virtiofs loop 挂载） |
| E3 | **内存回收**：VM 里分配 1 GB 再释放 → 看宿主 `footprint`；再试 `targetVirtualMachineMemorySize` balloon 充气；libkrun（krunkit）做同样对照 | 决定拓扑：如果 balloon 能还，就选单 VM + balloon 控制器，否则选核心 + 按需 VM |
| E4 | Xvnc@2880×1800 + LO（gtk3，GDK_SCALE=2）+ 宿主 200 行 Swift RFB 客户端（Raw/ZRLE、经 vsock） | 打字到上屏延迟 < 20 ms；静止时 CPU 约 0%；文字锐利 |
| E5 | 输入：Unicode keysym 提交中文；交接时 release-all；Cmd→Ctrl 映射 | LO 中拼音提交 100 字无乱码；交接后没有粘住的修饰键 |
| E6 | 测量典型负载：终端 PTY + code-server（宿主 webview）+ LO 应用 VM | 验证第 4 节的估算（Linux 侧 ≤ 1.3 GB） |
| E7 | vsock 吞吐/延迟微基准（64 KB–1 MB 块） | > 1 GB/s，RTT < 100 µs |
| E8 | （应 safety-state #4 的要求）宿主 clone 恢复后，guest 经 virtiofs 多久能看到新内容；对比做和不做 `drop_caches` | 列出延迟分布，判断是否必须在 guest 端主动失效缓存 |
| E9 | 去掉 NIC 只留 vsock：Containerization 配置里 `interfaces` 留空（VZ 允许没有网卡）；guest 端 `HTTP(S)_PROXY=127.0.0.1:3128`，由 vminitd 侧的 vsock 中继转发到宿主代理 | `pip install`、`git clone` 走代理成功；直连 TCP/DNS 一律失败 |

---

## 8. 参考

- apple/containerization: https://github.com/apple/containerization （vminitd、内核配置、ext4/APFS clone）
- apple/container: https://github.com/apple/container ，`docs/technical-overview.md`（“Releasing container memory to macOS”：VZ balloon 部分支持，guest 释放的页不还给宿主）
- VZ balloon: https://developer.apple.com/documentation/virtualization/vzvirtiotraditionalmemoryballoondevice
- libkrun: https://github.com/containers/libkrun （free page reporting、TSI、vsock→unix socket）；libkrunfw: https://github.com/containers/libkrunfw
- Lima krunkit 驱动: https://lima-vm.io/docs/config/vmtype/
- OrbStack 定价/许可: https://orbstack.dev/pricing
- Alpine 包大小: https://pkgs.alpinelinux.org/package/edge/community/aarch64/libreoffice-common
- code-server 安装要求: https://coder.com/docs/code-server/requirements
- pixelflux / Selkies: https://github.com/linuxserver/pixelflux ，https://selkies-project.github.io/selkies/
- Xpra 按窗口 composite 模型: https://github.com/Xpra-org/xpra/tree/master/docs
- WSLg（Weston RDP RAIL/VAIL 按窗口远程）: https://github.com/microsoft/wslg
- Wayland 按 toplevel 捕获: https://wayland.app/protocols/ext-image-copy-capture-v1
- TigerVNC Xvnc: https://tigervnc.org/doc/Xvnc.html
