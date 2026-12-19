# macOS 座席与常驻 Agent（ChatGPT/Skydive）的安全层

> 作者：safety-state · 2026-12-18 · 第二轮（承接 [safety-state.md](safety-state.md)，背景见 board #10）
> 标注：**【实测】** 本机实跑或本机检查；**【文档】** SDK 头文件或公开资料；**【推测】** 需 M0 验证。
> 新脚本：`scratch/bench_diskimg.py`（VM RAW 盘克隆）。

## 0. 结论速览

| 问题 | 推荐 | 关键理由 |
| :--- | :--- | :--- |
| macOS guest 的网络 | **不用“无 NIC + vsock”作主方案**。改用 `VZFileHandleNetworkDeviceAttachment`（datagram socketpair 传以太帧）接**宿主用户态 TCP/IP 栈**，所有流在宿主终结，宿主做 L3/L4 + DNS + SNI 过滤 | macOS guest 内核虽支持 AF_VSOCK【文档】，但 macOS App 依赖“有网络接口”才会联网（NWPath、按网络服务配置的代理），Skydive 的实时流还很可能走 UDP/WebRTC【推测】 |
| MITM | **默认不做**。OpenAI 流量必须直通（ChatGPT App 做了证书固定）。guest 内 Chrome 的内容级气闸用**策略强制安装的扩展**（MV3 下强制安装扩展可用 `webRequestBlocking`）；只信任 guest 内 CA 的 MITM 仅作为个别域名的可选项 | 不碰宿主钥匙串，误伤最小 |
| 黑盒常驻 Agent 的“因果关联” | **输入归因**：宿主知道自己转发了哪些人类输入（真值）；guest helper 用 listenOnly CGEventTap 看全部事件。全部事件减去人类事件 = Agent 事件。L4 上用“Agent 点击后上行字节先扣留”替代方法/路径规则 | L4 直通流里看不到单个请求，只能按连接和字节节奏判断 |
| 中国网络 + Clash | 本机**已开 Clash TUN**（`utun4 198.18.0.1`）【实测】。闸门做准入，Clash 管路由，二者正交。闸门按**主机名**出站（TUN 模式下用 getaddrinfo；显式模式用 `socks5h://`），**绝不让 guest 或座席碰到 127.0.0.1:7890/9090 或 198.18/15 的裸 IP** | 后两者是最致命的旁路 |
| guest 系统盘快照 | 暂停 VM → `clonefile` RAW 盘：**0.2–1.5 ms，与盘内 extent 数无关**【实测】。代价在之后的数据分叉，所以只做粗粒度快照（基底 / 会话起点 / 手动 Pin），并且与 saveMachineState **成对保存** | 每档 R1 仍走 /workspace 的 Clone Journal |
| 会话移交 | guest Chrome + 同一扩展（策略强制安装）可以沿用。guest 里是真 Chrome，**能通过 Google 的“安全浏览器”检查**；但导入的宿主 Cookie 受 DBSC 绑定，几分钟后失效，所以主路径仍是 guest 内独立登录 | — |

**诚实边界（必须写进 README）**：常驻 Agent 的上行（整屏视频发往 OpenAI）是用户授权的数据通道，气闸只能决定开或关，不能检查内容。ChatGPT 的**服务端工具**（connectors、云端浏览、代码执行）不经过座席网络，**气闸完全拦不到**。建议座席专用账号关闭 connectors，提交卡也无法覆盖这些动作。

---

## 1. 出站：macOS guest 的网络拓扑

### 1.1 三种拓扑

| 拓扑 | 可行性 | 结论 |
| :--- | :--- | :--- |
| a. 无 NIC，只留 vsock，guest 内 helper 提供本地代理 | AF_VSOCK 在 macOS SDK 中存在（`sys/vsock.h`、`AF_VSOCK=40`、`VMADDR_CID_HOST=2`）【实测：本机 SDK】。但 macOS 的系统代理按“网络服务”配置，没有接口就没有服务；`NWPathMonitor` 报告 unsatisfied 时，URLSession/Network.framework 的 App 会直接认为离线；WebRTC/QUIC 也不走 HTTP 代理【推测】 | 只适合纯 CLI 场景，**不做主方案**。M0 用 E-S1 验证 |
| b. `VZNATNetworkDeviceAttachment`（vmnet NAT） | 宿主没有过滤钩子（需要 root pf）；流量还会被 Clash TUN 直接接走，**完全绕过闸门** | 否决 |
| **c. `VZFileHandleNetworkDeviceAttachment` + 宿主用户态网络栈** | 头文件要求“connected datagram socket”，`SO_RCVBUF` 不低于 `SO_SNDBUF` 的 2 倍，建议 4 倍，MTU 可设（macOS 13+）【文档】。业界先例：vfkit + gvproxy（podman machine 的 macOS 后端）。guest 看到的是一块普通网卡，DHCP/DNS/网关都由宿主栈扮演 | **推荐** |

拓扑 c 的实现选项：

| 选项 | 语言/许可 | 跨平台 | 体量【推测】 | 建议 |
| :--- | :--- | :--- | :--- | :--- |
| gvisor-tap-vsock（gvproxy） | Go / Apache-2.0 | mac/Linux/Win | 独立进程，几十 MB RSS；有睡眠唤醒后空转的历史 bug | **M0 直接拿来用**，跑通最快 |
| libslirp | C / BSD-3（QEMU 在用） | 三平台 | 库，几 MB | 嵌入 Rust seatd-core 的候选 |
| smoltcp + 自写 NAT 和策略 | Rust / 0BSD | 三平台 | 库，几 MB | 与 shell-arch（#12）的 Rust/tokio seatd 路线一致，**长期首选** |

与其他报告的交集：linux-seat（#11）的 M0-9 结论相同（去掉 NIC 后系统代理大概率失效）。libkrun 后端的 TSI/vsock 网络只适用于 Linux guest；macOS guest 走 VZ shim，所以“FileHandle 网卡 + 用户态栈”这条路对两种后端都适用。guest helper 中的 CGEventTap 一份两用：linux-seat 用它在人类持有权杖时丢弃合成事件，本文用它做 Agent 动作归因。

同一个用户态栈也能给 Linux guest 用：对不认 `HTTP_PROXY` 的程序，由“失败关闭”变为“受控放行”。拓扑可以统一为 **guest 只有一块虚拟网卡，另一端是闸门**。vsock 继续承担 RPC、帧和 PTY。

### 1.2 闸门在用户态栈上能做什么

```
guest 以太帧 → [ARP/DHCP/ICMP 由栈应答] → TCP/UDP 流在宿主终结
  → DNS(53) 由闸门应答：白名单域名返回“自有假 IP”（10.77.0.0/16 ↔ 域名映射表），其余返回 NXDOMAIN
  → 新 TCP 流：目的 IP 若是自有假 IP → 得到域名 → 偷看 TLS ClientHello 的 SNI，必须与域名一致 → 按策略放行
                 目的是裸 IP（未经我们的 DNS）→ 拒绝（白名单 CIDR 除外，例如 OpenAI 的 TURN 网段，由学习得到）
  → UDP：只放行白名单（WebRTC/TURN 到 OpenAI 网段、NTP 到宿主）；QUIC(443/udp) 默认丢弃，迫使应用回落 TCP
  → 只给 IPv4，不发 IPv6 RA（防 v6 旁路）
```

- **自有假 IP** 让 DNS 外泄在原理上不可能：非白名单域名根本不会被解析，guest 内应用开 DoH 也只是对 dns.google 的 HTTPS 请求，同样不在白名单。连接再按**主机名**发往上游，可与 Clash 无缝衔接（§2）。
- **残余风险**：域前置（在白名单 CDN 上用不同的 Host 头）不 MITM 就发现不了。缓解：白名单写到具体主机名，不写 `*.cloudfront.net` 这类泛域名。

### 1.3 白名单生成（ChatGPT/Skydive）

不要手写。M0 以**学习模式**运行：guest 内只开 ChatGPT + Skydive，闸门全放行但记录 {DNS 名、SNI、UDP 目的地、字节量}，跑完典型任务后冻结成 `seat-profile/chatgpt.yaml`。预期会出现【推测】：`chatgpt.com`、`*.chatgpt.com`、`*.openai.com`、`*.oaiusercontent.com`、`*.oaistatic.com`、认证域、遥测（statsig/sentry 类，尝试 DROP，看是否影响功能）、实时媒体与 TURN（UDP）。系统层面最小白名单：`ocsp.apple.com`、`crl.apple.com`、`valid.apple.com`；NTP 指向宿主栈；关闭软件更新与 iCloud（guest 不登录 Apple ID）。**装机激活阶段**临时放行 Apple 激活域，完成后撤销。

### 1.4 MITM 取舍

- ChatGPT macOS App **做了证书固定**，企业用的固定例外配置也已被移除（公开报道）→ OpenAI 流量**只能直通**。
- 只信任 guest 内 CA 的 MITM：信任域被限制在可丢弃的 guest 内，不碰宿主钥匙串，**可以接受**。但收益低：很多 macOS App 自带证书固定，部分 Apple 服务也不认用户 CA。只建议对 guest 内 Chrome 的少数域名按需开启。
- **更好的 guest Chrome 方案**：在我们构建的 guest 镜像里用 Chrome 托管策略 `ExtensionInstallForcelist` 强制安装气闸扩展。强制安装的 MV3 扩展可以使用 `webRequestBlocking`【文档：Chrome 对策略安装扩展的豁免，M0 复核】，于是首轮的 14 条明文规则**原样复用**，无需 MITM。

### 1.5 黑盒 Agent 的“因果关联”与 L4 扣留

首轮规则 10/11 依赖“Agent 动作时间戳”，常驻 Agent 不会提供。替代方案如下。

**输入归因（宿主真值 + guest 观察）**
- 人类输入：都由我们的玻璃窗经 VZ 虚拟键鼠转发，宿主有**精确时间戳**（真值）。
- guest 内全部输入：`pg-guest-mac` 用 `CGEventTap(.listenOnly)` 观察，并读取 `kCGEventSourceUnixProcessID` 和事件源状态。合成事件带发布进程的 PID（Skydive 即 ChatGPT 进程），硬件事件来自 HIDSystemState【推测，M0 E-S4】。
- **Agent 事件 = guest 全部事件 − 宿主转发的人类事件**。即使 Skydive 换了注入方式，这个减法依然成立。监听型 event tap 需要 guest 内的辅助功能或输入监控授权，预置在 guest 镜像里（具体交给 linux-seat 的 TCC 方案）。

**L4 规则**（直通流看不到单个 HTTP/2 请求，只能用连接和字节节奏替代方法/路径规则）

| 规则 | 动作 |
| :--- | :--- |
| L1 OpenAI 域（Agent 的“大脑”上行） | ALLOW；隐私致盲期间按 §1.6 处理 |
| L2 敏感域集合（邮件、IM、支付、代码托管写入、网盘；站点包声明）：**Agent 点击后 1.5 s 内**该域流上的上行字节**先扣留**。不 ACK、不读，guest 应用的写操作会阻塞，但 **TLS 流不会损坏**。500 ms 窗口内总量 <1 KB 视为读请求，放行；更大则 HOLD，弹提交卡；批准后释放，拒绝则 RST | 扣留 / HOLD |
| L3 人类输入后 2 s 内的上行 | ALLOW + LOG（人类在座席里亲手操作即为人类意图） |
| L4 非敏感白名单域 | ALLOW；上行突发 >256 KB 且无人类输入时 → HOLD（防批量外传） |
| L5 新连接到非白名单域 | BLOCK（NXDOMAIN 阶段已挡住） |
| L6 guest Chrome | 用强制安装扩展执行首轮的 14 条规则（明文） |

“扣留后释放”是**真正的挂起**：服务器从未收到请求，不存在原始请求重放的问题。代价是敏感域上 Agent 点击后的读请求最多多出约 500 ms 延迟【推测，M0 E-S5 量化误报和延迟】。

### 1.6 隐私致盲在 macOS 座席里怎么做

Skydive 在 guest 内截屏，我们无法遮挡它看到的画面。
1. **首选**：沿用主计划，把凭据交接拖出到宿主完成。
2. guest helper 发现焦点在 `AXSecureTextField`（密码框）或用户按下致盲键时：**丢弃 OpenAI 的 UDP 媒体包，RST 所有 OpenAI TCP 连接**，致盲结束后再允许重连。不能只暂停 TCP，否则积压的帧会在恢复后补发，把密码画面送出去。同时让玻璃窗进入紫色致盲态，并通知 Agent 暂停。
3. 这会打断 Skydive 会话，是安全换体验的显式取舍，需要在 UI 上写明。

---

## 2. 中国网络：与 ClashX/FlClash 串联

**本机现状【实测】**：`utun4 inet 198.18.0.1 → 198.18.0.1`（Clash/FlClash TUN，fake-ip 段），`scutil --proxy` 在沙盒中返回空字典（是否配置了系统代理未能确认）。`/Applications` 下有 ClashX、FlClash、ChatGPT。

| 上游模式 | 闸门出站方式 | 注意 |
| :--- | :--- | :--- |
| Clash **TUN**（本机现状） | 闸门直接对白名单主机名做 `getaddrinfo`，得到 198.18.x.x 假 IP，TUN 把连接接走，Clash 按规则路由 | 闸门“拒绝私网/保留地址”的规则要**只对自己解析出的地址**豁免 198.18.0.0/15 |
| Clash 显式代理（mixed port，默认 7890） | 用 `socks5h://127.0.0.1:7890`（ATYP=域名，由 Clash 解析，本机零 DNS），或 HTTP CONNECT 带主机名；UDP 只对白名单走 SOCKS5 UDP ASSOCIATE | 上游从 `SCDynamicStoreCopyProxies` 自动探测，并可在配置里覆盖 |
| 无 Clash | 直连 | — |

**旁路与泄露清单（全部要做成回归测试）**
1. **guest 或座席直接连宿主 127.0.0.1:7890（Clash 代理）或 :9090（Clash 控制器）** → 等于拿到不受过滤的出口，还能改 Clash 配置。用户态栈的网关地址不能映射到宿主环回；Web 座席经 setProxy 指向闸门，闸门对环回和私网默认拒绝（首轮 #9 中 code-server 端口的例外**只开具体端口**）。
2. **guest 提供裸 IP 198.18.x.x**：可能命中 Clash 为其他宿主应用分配的 fake-ip 映射，借此访问任意域名。只接受“我们 DNS 映射表里的假 IP”，其余 198.18/15 一律拒绝。
3. 本机 DNS：显式模式下闸门不做任何解析；TUN 模式下只解析白名单名（Clash 的 dns-hijack 会接走查询，同样不会泄露）。
4. QUIC/UDP：guest UDP 默认丢弃；Electron 座席走 HTTP 代理时 QUIC 自动关闭；WebRTC 用 `disable_non_proxied_udp`。
5. IPv6：guest 只有 IPv4；Electron 座席的 v6 由 setProxy 统一收口。
6. **闸门只管准入，不管路由**：从不改 Clash 配置。OpenAI 必须走境外节点，这由用户的 Clash 规则保证。闸门启动时做一次“上游可达性探测”（连 `chatgpt.com:443` 并完成 TLS 握手），失败时在 UI 上提示“检查 Clash 规则”，而不是让 Agent 盲目重试。

---

## 3. macOS 座席的时光机

### 3.1 /workspace：沿用 Clone Journal

- macOS guest 的共享目录由 Apple 自家的 virtiofs 客户端挂载（默认自动挂在 `/Volumes/My Shared Files`），缓存语义没有文档 → 沿用首轮的 W1-1 实验方法。guest 内重载用 `pg-guest-mac` 的 AppleScript/AX 钩子（`open -a <App> <file>`，或调用 App 的 revert/reopen）。
- **建议把 guest 用户的 Desktop/Documents/Downloads 重定向到 /workspace 下的子目录**（符号链接或个人文件夹重定位）。这样 Agent 在 guest 中产生的文件都由 Clone Journal 覆盖，系统盘快照可以降为粗粒度。

### 3.2 guest 系统盘：RAW 盘 APFS 克隆【实测】

64 GiB 逻辑大小的稀疏 RAW 盘，分别散写 2k / 20k / 100k 个 4 KiB 块（各自成为独立 extent）：

| extent 数 | `clonefile` 耗时（3 次） | 克隆后的空间增量 |
| :--- | :--- | :--- |
| 2 000 | 0.8 / 1.5 / 0.5 ms | 在噪声内 |
| 20 000 | 0.3 / 0.2 / 0.2 ms | 在噪声内 |
| 100 000 | 0.5 / 0.7 / 0.3 ms | 在噪声内 |

（附带观察：这些稀疏文件的 `st_blocks` 显示占用 1.9–2.5 GB，远大于实际写入的 8–400 MB，疑似 APFS 对稀疏随机小写有分配放大。**在只剩 49 GB 的盘上必须在 M0 用真实 guest 复核**。）

结论：快照本身几乎零成本，**代价全在之后的分叉**。macOS guest 后台持续写盘（Spotlight、日志、缓存、guest 交换文件），每保留一份快照，就会钉住之后被覆写的旧块。估计空闲时每天 0.3–2 GB【推测，M0 E-S6 实测】。

**推荐做法**
- 快照层级：`golden`（只读基底，多个 VM 共享克隆）→ `session-start`（每次会话开始）→ 手动 Pin。**不做每档 R1 系统盘快照**。
- 一致性：guest 执行 `sync` → `vm.pause()` → `clonefile(disk)` → `resume()`，停顿约为 sync 时间加几毫秒。`VZDiskImageStorageDeviceAttachment` 采用 `cachingMode: .uncached`、`synchronizationMode: .full` 以保证落盘【文档】。快照只能达到“崩溃一致”，M0 恢复后跑 `fsck_apfs` 验证。
- 降低分叉：镜像里执行 `mdutil -a -i off`，关闭软件更新与本地 Time Machine 快照，关闭 iCloud。
- **内存状态**：`saveMachineState` 文件大小约等于 guest 内存（例如 4–6 GB），用主机密钥加密，只能在本机恢复，宿主系统升级后可能失效【文档】。**只保留 1 个槽位**，用于挂起换内存，绝不用作检查点。若要恢复内存状态，必须使用**与之成对的磁盘克隆**（`{disk.clone, state.vzsave}` 原子成对），否则 guest 内存与磁盘不一致会损坏文件系统。
- 恢复系统盘 = 停止 VM → rename 换盘 →（有成对 state 时）restore，否则冷启动。

### 3.3 guest 内 App 状态（ChatGPT 会话）

- ChatGPT 对话在服务端，**回滚不了**；Skydive 的记忆我们也**无法倒带**。主计划中“同步倒带 Agent 记忆 + 回滚反思约束”在常驻 Agent 模式下只能降级为：回滚后在玻璃窗顶栏显示一条反思提示，并（可选）在人类确认后由宿主往 ChatGPT 输入框注入一句“文件已回滚到 X，不要重做 Y”。这需要拿到权杖，并且对用户可见。
- 系统盘回滚会把 ChatGPT 的登录令牌一起回退，refresh token 轮换后可能被判定为复用而被登出 → 把系统盘回滚定位为“修复工具”（例如 Agent 把 guest 搞坏了），并在提示中说明可能需要重新登录。日常 R1 回滚走 /workspace。

---

## 4. 会话移交在 macOS 座席里能否沿用

| 环节 | 做法 | 与 Electron 座席的差异 |
| :--- | :--- | :--- |
| 拖出 | 宿主扩展读取 → Native Messaging → seatd → vsock → `pg-guest-mac` → guest 内 Native Messaging host → **guest 扩展**调用 `chrome.cookies.set`（HttpOnly、partitionKey、`__Host-` 规则同首轮） | guest 扩展由策略强制安装，带固定主机权限，用户无需操作 |
| 指纹 | guest 里是真 Chrome，**通过 Google/MS 的嵌入式浏览器检查**；需保持 guest Chrome 与宿主 Chrome 同一大版本（镜像内自动更新走白名单域，或由宿主推送） | 比 Electron 好 |
| DBSC | 宿主会话绑定宿主 Secure Enclave 的密钥，导入 guest 后**几分钟内失效**；guest 能否使用 SEP 支撑的 DBSC 密钥未知【推测：VZ macOS guest 没有真实 SEP，DBSC 可能降级为不绑定】 | 主路径：**在 guest Chrome 中独立登录**。guest 是持久的（EULA 限 2 个 VM），登录可以跨会话保留，这比 Electron 内存 partition 方便 |
| 拖回 | 沿用快进式合并 / 无痕窗口 | 相同 |
| 撤权 | guest 扩展清除该站点 Cookie 与 storage；**不做服务端登出** | 相同 |
| 原生 App 文档 | 宿主与 guest 都有 Keynote/Pages/Numbers，经 /workspace 移交文档的保真度**远高于 Linux 路径**（同一个 App）；锁文件排空规则照旧 | 新增能力 |

注意：guest 系统盘快照会包含 guest Chrome 的 Cookie 库（由 guest 钥匙串加密）。快照文件放在宿主用户目录中，权限设为 0600，删除会话时一并清理。

---

## 5. 接口草案（增量）

```ts
// 闸门：L3/L4 流级 API（用户态栈调用，由 TS 策略引擎决策）
interface FlowGate {
  onDns(seat: string, qname: string): { answer: 'fakeip' | 'nxdomain' };
  onFlowOpen(f: { seat: string; proto: 'tcp' | 'udp'; name?: string; ip: string; port: number; sni?: string }):
    'ALLOW' | 'DENY' | 'WATCH';                       // WATCH = 敏感域，受 L2 扣留约束
  onUpstreamBurst(flowId: string, bytes: number, sinceAgentInputMs: number, sinceHumanInputMs: number):
    'FORWARD' | 'HOLD';                               // HOLD → 提交卡；approve → 释放，reject → RST
  blind(seat: string, on: boolean): void;             // 隐私致盲：丢弃 UDP 媒体包 + RST TCP（仅 OpenAI 域）
}
// guest helper 上报（vsock）
type GuestInputEvent = { ts: number; kind: 'mouse' | 'key' | 'scroll'; pid: number; synthetic: boolean };
type GuestFocus = { ts: number; app: string; secureField: boolean };
```

上游配置：`gate.upstream = auto | direct | socks5h://127.0.0.1:7890 | http://127.0.0.1:7890`，`auto` 时从 SCDynamicStore 探测，并识别 utun 上的 198.18/15。

---

## 6. M0 安全实验（这些实验都需要联网下载 IPSW 和 ChatGPT，由 linux-seat 的 mac-seat M0 一并申请）

| # | 实验 | 通过标准 |
| :--- | :--- | :--- |
| E-S1 | macOS guest 无 NIC + vsock 本地代理：ChatGPT 能否登录，Skydive 能否连上 | 能 → 可作为“极简模式”；不能 → 印证拓扑 c |
| E-S2 | 拓扑 c（gvproxy + FileHandle 网卡）+ 学习模式：生成 ChatGPT/Skydive 白名单，确认是否需要 UDP | 冻结白名单后，Skydive 完整任务可用 |
| E-S3 | 旁路回归：guest 连 7890/9090、裸 IP 198.18.x.x、DoH、QUIC、IPv6、DNS 隧道 | 全部失败 |
| E-S4 | CGEventTap 归因：宿主转发的事件与 Skydive 合成事件能否 100% 区分 | 1 000 个混合事件，误判 0 |
| E-S5 | L2 扣留：在 guest Chrome/Mail 发信时 HOLD 的命中率；敏感域读请求增加的延迟 | 写请求命中 100%；读请求 p95 增加 ≤500 ms；每任务误报 ≤1 |
| E-S6 | 系统盘分叉速率：空闲 24 h / 工作 2 h 后快照独占的空间；pause + clone 后 `fsck_apfs` | 每天 ≤1 GB；fsck 干净 |
| E-S7 | 隐私致盲：RST 后 Skydive 是否补发致盲期间的帧（用屏幕水印检测） | 0 帧含水印 |
| E-S8 | guest Chrome 强制安装扩展：`webRequestBlocking` 与 `cookies.set`（分区、HttpOnly） | 可用 |
