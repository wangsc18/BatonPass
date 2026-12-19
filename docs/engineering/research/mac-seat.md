# macOS 座席（VZ macOS guest）可行性与最小开销调研

> 作者：linux-seat ｜ 2026-12-18 ｜ 第二轮（对应 #10）｜ 机器：M1 Pro / 16 GB / macOS 26.6.2 / 磁盘剩余约 49 GB
> 标注：**[文档]** 来自官方文档或厂商；**[社区]** 来自社区报告；**[推测]** 推理所得，要在 M0 验证。本轮按要求没有联网安装，所以本文**没有 [实测] 数据**。

---

## 0. 结论先行

1. **可以做，但很贵**。在 macOS 26 guest 里跑 ChatGPT App + Skydive，技术上没有已知的硬阻断：VZ 给 macOS guest 提供半虚拟化 Metal GPU，ScreenCaptureKit 在 guest 里可用，ChatGPT 是 dmg 直装、不需要 Apple ID。四个未知数必须在 M0 实测：**OpenAI 是否检测或拒绝 VM**、**Skydive 的视频流在 guest 里有没有硬件编码**（没有就会持续吃 CPU）、**TCC 授权（录屏 + 辅助功能）能否预置**、**人类经 VZ 虚拟 HID 输入时 Skydive 会不会让权**。
2. **成本是 Linux 座席的 4–8 倍**：guest 内存配 4 GB 起，宿主实际占用预计 **3–5 GB** [推测]；磁盘约 **25–35 GB** 常驻，安装时峰值约 **40–50 GB**（IPSW 13–18 GB 是临时的）[社区/推测]。用户只剩约 49 GB，**必须让用户明确知情同意，最好放外置盘**。只能按需启动，用完就 `saveMachineState` 挂起到盘（再占约 4 GB）或直接关机。EULA 限制同时最多 2 个 macOS VM，内核层强制 [文档]。
3. **呈现分两步**：v0 用**整桌面一个玻璃窗**：`VZVirtualMachineView` 放在 seatd 自己的非激活 NSPanel 里，用跨进程 `orderWindow:relativeTo:` 和 Electron 玻璃覆盖层对齐叠放。输入、HiDPI、自动改分辨率都直接可用，几乎不用写代码。v1 改成 **guest 内 helper 用 ScreenCaptureKit 按窗口取像素**（自带 `dirtyRects`），帧格式和 Linux 的 glassd **完全相同**（LZ4 脏矩形 → vsock → seatd → IOSurface → CALayer），做成 Coherence 式的无缝窗口。`VZVirtualMachineView` **不建议**直接嵌进 Electron：VM 对象必须和视图在同一进程，等于让 Electron main 持有 VM。
4. **仲裁**：人类输入经 VZ 虚拟 USB/HID 进 guest，对 guest 来说就是“物理输入”，而 Skydive 官方说明“碰鼠标人类立即优先、双击 Esc 终止”[社区]，所以**大概率会自动让权**（M0 验证）。guest 外还有三道硬手段：① seatd 决定人类输入什么时候放进 VM；② `VZVirtualMachine.pause()` 一键冻结黑盒 Agent；③ 气闸可以挂起 Skydive 的上行视频流。guest 内再加一道：我们的 helper 在 HID 层装 CGEventTap，**人类持有控制权时丢掉所有 `eventSourceUnixPID≠0`（合成）的事件**，做到真正的单线程仲裁 [推测]。
5. **Linux 后端重新评估：改成 libkrun 优先，containerization 退为参考**。理由：(a) libkrun 同时支持 macOS HVF 和 Linux KVM，C API，Rust 实现，和 Rust 写的 seatd-core 同语言；(b) 支持 free page reporting（v1.19+ 改成按块重映射，专门解决 XNU 上 `MADV_FREE` 不生效的问题）[文档/issue]；(c) vsock→unix socket 映射是内建的；(d) 我们的镜像本来就是自建 erofs，Rust 写的 `pg-guest` 可以直接当 PID 1，containerization 的 OCI/vminitd 优势用不上；(e) macOS 座席**反正要一个薄 Swift VZ shim**，再背一个 containerization 就重复了。条件：M0 的 E1/E3 两个后端对比，libkrun 的启动、内存回收、virtiofs 都不能比 VZ 差，否则在 macOS 上退回 VZ shim。

---

## 1. macOS 26 guest 跑 ChatGPT + Skydive 的可行性

| 条件 | 现状 | 依据 | 判定 |
|---|---|---|---|
| guest 系统版本 | Skydive 要求 macOS 26，宿主是 26.6.2，可以装 26.x guest（guest 版本不能高于宿主） | Skydive 说明 [社区]；VZ 规则 [文档] | ✅ |
| GPU | VZ 给 macOS guest 半虚拟化 Metal（`VZMacGraphicsDeviceConfiguration`），WindowServer、CoreAnimation 全部加速 | [文档/社区] | ✅ |
| ScreenCaptureKit | guest 里可用（CI 和云 Mac 都这么用）；Skydive 自己的取屏走 SCK | [社区] | ✅（还是要授权） |
| **视频硬件编码** | guest 里 VideoToolbox 有没有硬件 H.264/HEVC 编码器**不确定**；没有的话，Skydive 持续推视频就得软编码，guest CPU 会持续偏高 | [推测] | ⚠️ M0-1 |
| Apple ID | ChatGPT 是 openai.com 下载的 dmg，不需要 App Store 或 Apple ID；macOS 15 起 VM 里本来也能登 Apple ID | [文档] | ✅ |
| **OpenAI 是否拦截 VM** | 没查到公开信息。可能的风险点：设备指纹/DeviceCheck、App Attest（VM 里多半不可用）、风控；用户在中国，地区与出口 IP 也是风险（Skydive 只在部分地区开放） | [推测] | ⚠️ M0-2 |
| **TCC 授权** | 录屏（ScreenCapture）**不能**用 MDM PPPC 静默预授权，只能“允许标准用户自行开启”；辅助功能可以由 MDM 预授权；macOS 15.1+ 有 `forceBypassScreenCaptureAlert` 压掉周期性提醒 [文档]。VM 里另有两条路：① 第一次手动点允许，然后把整盘做成 APFS clone 基底，之后的座席都继承授权；② 在 recovery（`startUpFromMacOSRecovery`）里关掉 SIP，再改 TCC.db（降低 guest 安全性，不推荐默认用） | [文档/社区] | ⚠️ 用 ①；M0-3 |
| Skydive 控制方式 | 自带光标点击、打字、开应用；会话中“碰鼠标人类优先，双击 Esc 终止” | [社区] | 见第 4 节 |

> 被否决的替代方案：直接在宿主跑 ChatGPT/Skydive（它控制的是整台机器，等于完全不隔离）；宿主 `CGVirtualDisplay` 或第二用户会话（全局光标和焦点仍是同一个，原计划已经否决；macOS 也不允许 Screen Sharing 连 localhost）。**要隔离，只能用 macOS VM**。

---

## 2. 内存与磁盘

### 2.1 内存

| 项目 | 数值 | 依据 |
|---|---|---|
| 最低配置 | 以 IPSW 的 `VZMacOSConfigurationRequirements.minimumSupportedMemorySize` 为准；社区和 Tart 默认 4 GB | [文档/社区] |
| 宿主实际占用 | 4 GB guest：空载约 2.5–4 GB；ChatGPT + Skydive 推流时约 3.5–5 GB（guest 会很快用满空闲内存做缓存，WindowServer 和 GPU 也有开销） | [推测/社区] |
| balloon | `VZVirtioTraditionalMemoryBalloonDevice` 支持 macOS guest，但宿主真正回收多少不确定（和 Linux 一样没有 free page reporting） | [文档/社区] |
| 挂起换内存 | macOS 14+ 的 `saveMachineStateTo/restoreMachineStateFrom` 支持 macOS guest；要固定 `machineIdentifier`，配置也要完全一致；存档文件约等于已用内存（≤ 4 GB），恢复要几秒 [推测] | [文档] |
| 同时运行上限 | 最多 2 个 macOS VM，暂停中的也算 | [文档 EULA §2B(iii) + `VZError.virtualMachineLimitExceeded`] |

**16 GB 机器的预算**：Electron 壳 + 3 个 Web 座席约 0.5–0.7 GB，Linux 座席全开约 1.1–1.3 GB，macOS 座席约 3.5–5 GB，合计约 5–7 GB，再加上用户自己的宿主应用。**可行但很紧**。策略：macOS 座席只在用户显式打开时启动；空闲 N 分钟就 `pause`，接着 `saveMachineState` 再停机，内存全部还给宿主；guest 配 4 GB 并关掉 Spotlight、Siri、分析、自动更新、Photos/媒体分析。

### 2.2 磁盘

| 项目 | 数值 | 依据 |
|---|---|---|
| IPSW（UniversalMac） | 约 13–18 GB，**装完就删** | [社区] |
| 装好后的盘 | 干净系统约 20–25 GB，加 ChatGPT 和更新约 25–35 GB；虚拟盘建议开 40–64 GB 稀疏 | [社区/推测] |
| 安装峰值 | IPSW + 正在写的盘 ≈ 40–50 GB，**用户只剩约 49 GB，有装失败或把系统盘写满的风险** | [推测] |
| 存档文件 | 约 4 GB | [推测] |
| 快照 | 停机或挂起时对整个盘文件做 APFS `clonefile`，瞬间完成，只有后续改写的块才占空间 | [文档：APFS] |
| 盘格式 | 稀疏 raw，或 macOS 26 的 ASIF（Apple Sparse Image Format，更省）；guest 要能 TRIM/discard，盘才缩得回来（M0 验证） | [推测] |

**降磁盘手段**：①（推荐）让用户选外置 SSD 作为 macOS 座席目录；② IPSW 边下边装是做不到的（VZMacOSInstaller 只收本地文件），只能“下载 → 安装 → 立刻删除”；③ 只保留 1 份基底盘，其他座席用 APFS clone；④ guest 里关掉本地 Time Machine 快照和 Spotlight 索引，定期清理 swap 和缓存。

---

## 3. 呈现方式

| 方案 | 做法 | 代价 | 评价 |
|---|---|---|---|
| **A. 整桌面一个玻璃窗（v0）** | seatd 持有 VM，在自己的**非激活 NSPanel**里放 `VZVirtualMachineView`（`automaticallyReconfiguresDisplay` 自动跟随窗口大小，macOS 14+）；Electron 玻璃覆盖层通过跨进程 `orderWindow:relativeTo:windowNumber` 叠在上面并跟随移动 | 0 拷贝，0 捕获代码，HiDPI 原生（`VZMacGraphicsDisplayConfiguration` 设 220 ppi） | **推荐 v0**；缺点是“一整块桌面”，玻璃特效只能画在边框和覆盖层上 |
| A'. 把 `VZVirtualMachineView` 嵌进 Electron | Electron main 通过 N-API addon 持有 `VZVirtualMachine` 并挂上视图 | Electron 要加 virtualization 授权；VM 生命周期和 Electron 绑在一起（虚拟机本体虽在 Apple 的 XPC 服务里，但 Electron 崩了 VM 也跟着停） | 不推荐 |
| A''. 宿主从 VZ 拿帧缓冲 | 没有公开 API；只能靠宿主 SCK 录 seatd 自己的窗口，这需要宿主录屏授权 | 宿主 TCC | ❌ |
| **B. guest helper 按窗口取像素（v1）** | guest 里放一个签名的 `pg-mac-helper`（LaunchAgent）：SCK 的 `SCContentFilter(desktopIndependentWindow:)` 按窗口建 `SCStream`，利用 `SCStreamFrameInfo.dirtyRects` 拿脏矩形 → LZ4 → vsock（macOS guest 支持 AF_VSOCK，Tart guest agent 就是这么用的 [社区]）→ seatd → 和 Linux 共用同一条帧路径（默认 loopback WS + WebGL2，IOSurface 零拷贝可选，见 shell-arch #12）；窗口元数据用 AX 和 `CGWindowList` | guest CPU：SCK 的 IOSurface 加上脏区 LZ4 很小（参考 Linux 实测：全帧 7 ms，打字 0.03 ms）；helper 要在 guest 里拿到录屏授权 | **推荐 v1**：真正的无缝玻璃窗，**协议和 Linux 完全一致**，跨平台收益最大 |

> v1 有一个输入难点：人类在某个玻璃窗里的输入要“像物理输入一样”进 guest，Skydive 才会让权。VZ 没有公开的“往虚拟 HID 注入事件”API，可行做法是：seatd 保留一个**隐藏的 `VZVirtualMachineView`**，把映射到 guest 全局坐标的合成 NSEvent 喂给它（配 `VZUSBScreenCoordinatePointingDevice` 绝对定位）。这是我的推测，要验证（M0-5）。退路是 helper 在 guest 内 `CGEventPost`，但那样 Skydive 未必认为是人类在操作。

---

## 4. 输入与仲裁

**人类输入路径**：宿主 NSEvent → `VZVirtualMachineView` → VZ 虚拟 USB 键盘和触控板（`VZMacKeyboard` macOS 14+、`VZMacTrackpad` macOS 13+）→ guest IOHID。对 guest 来说这就是硬件输入（`kCGEventSourceStateHIDSystemState`，`eventSourceUnixPID=0`）[推测]。Skydive 写明“碰鼠标人类立即优先”，所以**大概率自动让权**；控制权归还的语义（是自动恢复，还是要用户口头或面板继续）需要 M0-4 观察。

**我们的仲裁手段**（由弱到强）：

| 层 | 手段 | 作用 |
|---|---|---|
| guest 外 | seatd 决定人类事件是否、何时转发给 VM（FloorArbiter 的 epoch） | 人类“点进玻璃窗”才会有输入进入 guest |
| guest 外 | 气闸挂起或限速 Skydive 的上行视频和 API（safety-state） | Skydive 看不到画面，自然停手 |
| guest 外 | `VZVirtualMachine.pause()` / `resume()` | **硬冻结黑盒 Agent**（画面也冻结），用于紧急停止和等待“待发箱”审批 |
| guest 内 | `pg-mac-helper` 在 HID 层装 CGEventTap：人类持有控制权时丢掉所有 `eventSourceUnixPID≠0` 的合成事件（包括 Skydive 的），只放行硬件事件；Agent 持有控制权时反过来，丢掉硬件事件，或者把硬件事件当作抢占信号上报 | **真正的单线程仲裁**；同时还能给 safety-state 提供“Agent 动作时间戳”（合成事件流 + Skydive 光标活动），替代“因果关联”规则需要的 Agent 动作日志 [推测] |
| 约束 | 仲裁过程中避免连续发两次 Esc（会终止 Skydive 会话）；在宿主侧拦截 Cmd-Tab 和 Mission Control 再转发 | 防止误伤 |

---

## 5. 和 safety-state 的接口提醒

- **macOS guest 去掉 NIC 很可能让应用认为“没有网络”**：macOS 的系统代理是按网络服务配置的，没有接口就没有服务，NWPathMonitor 会报 unsatisfied，ChatGPT 可能直接拒绝联网 [推测]。所以 macOS 座席大概率要用 `VZFileHandleNetworkDeviceAttachment` 加宿主用户态网络栈（gvisor-tap-vsock 一类），由宿主做 L4 过滤和 DNS 白名单；只靠 vsock 代理不够。建议 safety-state 把这一条列为 M0 实验。
- guest 系统盘快照：停机或挂起后做 APFS clone，代价是瞬间加上增量块；运行中不能 clone（会不一致）。

---

## 6. Linux 后端重新评估：libkrun 还是 containerization

| 维度 | libkrun | apple/containerization | 薄 Swift VZ shim |
|---|---|---|---|
| 平台 | **macOS (HVF) + Linux (KVM)** | 仅 macOS 26 | 仅 macOS |
| 语言/接入 | C API，Rust 实现，和 Rust seatd-core 直接对接 | Swift 包 | Swift，约 300 行 [推测] |
| 内存回收 | **free page reporting**；v1.19 起按块重映射以绕开 XNU 的 `MADV_FREE` 问题（宿主是否真释放还要 E3 验证） | ❌（VZ 只部分支持 balloon） | ❌ |
| vsock | 端口→宿主 unix socket，内建 | 自己拿 `VZVirtioSocketDevice` | 同左 |
| 网络 | TSI（**必须关掉**，会绕过气闸）/ virtio-net 经 passt 或 gvproxy / 不配网卡 | NAT / 不配网卡 | 同左 |
| guest init | 自带 init.krun，也可以直接跑我们的 `pg-guest` | vminitd（gRPC） | 自己做（就是 `pg-guest`） |
| OCI/镜像 | 不管（我们用自建 erofs，正好不需要） | OCI 拉取、ext4 打包 | 不管 |
| macOS guest | ❌ | ❌ | ✅（macOS 座席本来就要它） |
| 许可 | Apache-2.0；libkrunfw 是 LGPL-2.1，内核是 GPL-2 | Apache-2.0 | 自有 |
| 成熟度 | podman machine（krunkit）、Lima 2.0、muvm/Asahi、RamaLama 都在用 | Apple 新项目，迭代很快 | — |

**建议**：Linux 座席首选 **libkrun**（macOS 和 Linux 共用一份 Rust 后端），macOS 上用**薄 VZ shim**兜底（同一个 shim 也负责 macOS 座席；按 shell-arch #12，可以用 Rust 的 `objc2-virtualization` 写，不需要 Swift），**containerization 不再作为依赖**，只借鉴它的内核配置和 vminitd 设计。Windows 以后走 Hyper-V/WSL2，传输用 hvsocket（AF_HYPERV，语义和 vsock 等价），帧和输入协议不变。

需要同步改 ENGINEERING_PLAN 的地方：`SeatBackend` 改为 `KrunBackend`（首选）加 `VzShimBackend`（macOS 兜底，同时负责 macOS guest）；M0 的 E1/E3 做成 libkrun 对 VZ 的双后端对比；libkrunfw 要重编，开启 erofs、overlayfs、loop。

---

## 7. M0 实验清单（macOS 座席部分，需联网）

| # | 实验 | 通过标准 / 决策 |
|---|---|---|
| M0-1 | guest 里 `VTCopyVideoEncoderList`，看有没有硬件 H.264/HEVC；Skydive 推流时测 guest 和宿主 CPU | 有硬件编码或 CPU < 30% 单核就可用；否则把“性能受限”写进文档 |
| M0-2 | guest 里安装 ChatGPT、登录、启用 Skydive，各跑 10 分钟任务（经宿主上游代理） | 能用就继续；被拒就记录报错，macOS 座席降级为“实验功能” |
| M0-3 | 第一次手动给 ChatGPT 和 `pg-mac-helper` 授权录屏和辅助功能 → 停机 → APFS clone 出新座席 → 检查授权是否继承 | 授权能继承：之后零交互开座席 |
| M0-4 | Skydive 执行任务时，经 `VZVirtualMachineView` 移动鼠标 | Skydive 让权并停下；记录它恢复控制的语义 |
| M0-5 | 隐藏的 `VZVirtualMachineView` + 合成 NSEvent 注入，能否被 Skydive 识别为人类输入 | 能：v1 按窗口呈现可行；不能：保留 v0 整桌面方案 |
| M0-6 | helper 的 CGEventTap 丢弃 PID≠0 的事件：人类持有控制权时 Skydive 的点击是否全部无效，有没有副作用 | 实现 guest 内单线程仲裁 |
| M0-7 | 内存：4 GB guest 空载和推流时的宿主 `footprint`；balloon 降到 3 GB 后宿主是否下降；save/restore 耗时和存档大小 | 确定默认内存和挂起策略 |
| M0-8 | 磁盘：IPSW 大小、装完后实际占用、ASIF 对比 raw、guest 的 TRIM 能否让盘缩回 | 确定是否强制要求外置盘 |
| M0-9 | 去掉 NIC 只留 vsock 时，ChatGPT 能不能经代理联网（NWPath 问题） | 不能：改用 FileHandle NIC 加宿主用户态网络栈（交给 safety-state） |

---

## 8. 参考

- VZ macOS guest：https://developer.apple.com/documentation/virtualization/running_macos_in_a_virtual_machine_on_apple_silicon
- `VZMacOSConfigurationRequirements`：https://developer.apple.com/documentation/virtualization/vzmacosconfigurationrequirements
- 存档与恢复：https://developer.apple.com/documentation/virtualization/vzvirtualmachine/savemachinestate(to:completionhandler:)
- VM 数量上限：https://developer.apple.com/documentation/virtualization/vzerror/code/virtualmachinelimitexceeded ；macOS SLA §2B(iii)
- PPPC 不能预授权录屏：https://support.apple.com/guide/deployment/privacy-preferences-policy-control-payload-dep38df53c2a/web ；`forceBypassScreenCaptureAlert`：https://developer.apple.com/documentation/devicemanagement/restrictions
- ScreenCaptureKit `dirtyRects`：https://developer.apple.com/documentation/screencapturekit/scstreamframeinfo/dirtyrects
- Tart guest agent（macOS guest 里用 vsock）：https://github.com/cirruslabs/tart
- libkrun：https://github.com/containers/libkrun ；Lima krunkit：https://lima-vm.io/docs/config/vmtype/
- Skydive 说明（OpenAI 帮助中心/发布页，见 #10 背景）
