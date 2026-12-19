# 状态与安全层调研：时光机回滚 · 出站气闸/待发箱 · 会话移交

> 作者：safety-state（swarm）· 2026-12-18 · 对应主计划原语 3、原语 4、第三章
> 标注约定：**【实测】** = 本机 M1 Pro / 16 GB / macOS 26.6.2 / APFS Data 卷（占用 86–89%）实跑；**【推测】** = 依据文档/经验推断，需第一周验证。
> 实测脚本：`~/.gemini/antigravity/brain/037bd3b7-.../scratch/bench_clone.py`、`bench_git_journal.py`、`airlock_proto.js`（测试数据已删除）。

## 0. 一页结论

| 子系统 | 推荐方案 | 常驻内存 | 磁盘（k=20） | 相对主计划的改动 |
| :--- | :--- | :--- | :--- | :--- |
| R1 文件时光机 | **Clone Journal**：会话开始 1 次带排除规则的 APFS 克隆基线 + 每档只 `clonefile` 被改文件（FSEvents 给出列表）+ 逐文件 `clone→rename` 恢复 | ≈0（在宿主壳进程里跑 FSEvents 监听，不单独起守护进程） | 元数据 ≈0.4 KB/被改文件 + 真实改动量；典型 <5 MB | 否决“每档整目录 clonefile”：2 万文件时每档 0.5 s、约 7 MB 元数据【实测】 |
| R1 Web 状态 | CDP 语义快照：URL + 滚动位置 + 表单草稿 + sessionStorage + localStorage 差异；不存 IndexedDB | 0 | 2–30 KB/档【推测】 | 缩略图改为懒生成 |
| 出站气闸 A 类（Web 座席） | **进程内明文拦截**（Electron `session.webRequest` / CDP `Fetch`）+ `session.setProxy` 指向宿主 L4 闸门 + `--host-resolver-rules` 禁本地 DNS | 0（同进程） | 0 | 删除 mitmproxy；Web 座席**不需要 TLS MITM，也不用装 CA** |
| 出站气闸 B 类（VM） | **VM 不配网卡**，只有 vsock → 宿主小代理（默认拒绝 CONNECT 白名单）；凭据只放在代理里，只对需要注入凭据的域做选择性 MITM | 10–40 MB【推测】 | 单个 Go 二进制约 8 MB，或复用 Node 运行时 | DNS 外泄在物理上不可能 |
| 待发箱 | 暂存**意图**而不是原始请求：用户正在看时就地挂起 ≤30 s；超时后让请求失败并入队，批准后由 Agent 重新执行一次 UI 动作，并凭一次性批准令牌放行 | 0 | KB 级 | 原始请求重放只用于无状态的 CLI 请求 |
| 会话移交 | MV3 扩展按站点申请可选权限 + Native Messaging → 座席用**非持久 partition** 导入（CDP `Network.setCookies` 支持 partitionKey）；拖回时用**快进式合并**，有冲突时改开无痕窗口 | 0 | 0（内存 partition） | 新增“快进/冲突”规则；明确禁止服务端登出 |

---

## 1. R1 时光机

### 1.1 APFS clonefile 实测数据【实测】

测试目录在 `/tmp` 下（与用户数据同一个 APFS 卷），文件内容为随机数据（不可压缩），每项跑 3 次。空间增量用 `statvfs` 前后差值计算，因系统后台写盘有约 ±2 MB 噪声（还出现过一次 −5 GB 的离群值，是系统回收可清除空间造成的，已剔除）。

| 场景 | 整目录 `clonefile()` 耗时 | 每次克隆的空间增量 | `cp -c -R`（用户态逐文件克隆） |
| :--- | :--- | :--- | :--- |
| 500 文件 / 4.4 MB | 7.6–11.9 ms | 在噪声内（<2 MB） | 102 ms |
| 5 000 文件 / 52 MB | 44–65 ms | 1.6–2.5 MB | 742 ms |
| 20 000 文件 / 130 MB | 446–551 ms | ≈6.9 MB（约 0.35 KB/文件） | 3.8 s |
| 500 文件 + 1 GB 大文件 | 4.8–10.2 ms | 在噪声内 | 97 ms |

| 后续写入与恢复 | 结果 |
| :--- | :--- |
| 克隆后覆写 1 GB 文件中的 10 MB | 新增 10.3 MB（块级写时复制，粒度很细） |
| 恢复 A：`renamex_np(RENAME_SWAP)` 原子交换整个目录 | 9.5 ms；**所有文件的 inode 都变了** |
| 恢复 B：逐字节写回原文件（保留 inode） | 929 ms（整个 1 GB 被重写，克隆共享也随之失效）→ **不要用** |
| 恢复 C：只对被改文件做 `clonefile(快照→临时文件)` + `rename` 覆盖 | **1.5 ms**（3 个文件，含 1 GB 文件）；仍持有旧 fd 的进程看到的是已被 unlink 的旧 inode（nlink=0） |

**结论**
1. 主计划的“5–30 ms、初始 0 B”只在不到 1 000 个文件时成立。整目录克隆的耗时和元数据量都随**文件数**线性增长（约 25 µs/文件、0.35–0.5 KB/文件），与文件大小无关。如果把 node_modules（常见 2–10 万文件）放进来，每档会变成秒级，而且约 20–40 MB 元数据，k=20 时达到百 MB 级。
2. `man clonefile` 明确写着“strongly discouraged”用它克隆目录，建议改用 `copyfile(3)`（`COPYFILE_CLONE|COPYFILE_RECURSIVE`）。`copyfile` 的回调可以对目录返回 `COPYFILE_SKIP`，**排除规则可以原生实现**。
3. 大文件不是问题，**文件数量才是问题**。

### 1.2 替代方案对比【实测】

测试对象是 5 000 文件 / 52 MB 的目录，每档改 20 个文件。

| 方案 | 首次 | 每档（改 20 个文件） | 恢复 | 磁盘 | 评价 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 每档整目录 clonefile | — | 44–65 ms，约 2 MB 元数据 | 9.5 ms（交换） | k=20 时约 40 MB 纯元数据 | 简单，但随文件数线性变差 |
| git 影子仓库（`GIT_DIR` 放在外部，`add -A && commit`） | **5.3 s、55 MB**（相当于完整存一份 zlib 副本；文本可压缩 3–4 倍，但仍是完整副本） | 125–138 ms | 88 ms（`read-tree -u --reset`） | 存的是改动的压缩副本 | 首档代价高；要读入和哈希被改文件的内容；好处是 diff 能力免费、天然支持 .gitignore |
| **Clone Journal（推荐）** | 1 次带排除的克隆基线（≈每文件 25 µs） | **3.3–4.6 ms** | 逐文件 clone+rename，约 0.5 ms/文件 | 元数据 ≈0.4 KB/被改文件 + 真实改动 | 耗时与磁盘都只跟“被改文件数”成正比 |
| 内容寻址去重（restic/kopia 式） | 要对全量做哈希 | 读入并哈希被改文件 | 解包重写 | 跨档去重 | 在 APFS 上多此一举：克隆本身已经共享数据块 |
| FSEvents 驱动的写时日志 | — | — | — | — | 只能记录事后状态，拿不到前像。因此必须配合基线，也就是 Clone Journal 的做法 |

全量 stat 扫描作为 FSEvents 丢事件（`MustScanSubDirs`）时的兜底：5 000 文件耗时 68 ms【实测】。

### 1.3 推荐设计：Clone Journal

```
.pg-ckpt/<session>/            # 放在宿主 APFS 上、共享目录之外（VM 看不到）
  base/                        # copyfile(CLONE|RECURSIVE) + 排除回调；会话开始时 1 次
  c0007/<relpath>              # 这一档相对上一档被改文件的克隆（档末状态）
  c0007.json                   # {ts, turn_id, verb, changed:[...], deleted:[...], created:[...], web:{...}}
```

- **建档**（检测到净变更时）：取出 FSEvents（`kFSEventStreamCreateFlagFileEvents`，latency 50 ms）累积的路径集合，经排除规则过滤后逐个 `clonefile` 到 `cN/`。VM 经 VirtioFS 的写入最终都是宿主进程对 APFS 的写入，所以 FSEvents 会触发【推测，高置信】。
- **恢复到 cj**：对 cj 之后被改过的每个路径，取“≤j 的最新一档里的版本，没有就取 base”，再做 `clonefile` 到同目录下的临时名 + `rename` 覆盖；cj 之后新建的文件直接删除。**恢复前先自动建一档**，让回滚本身也可以撤销。
- **环形淘汰**：淘汰最老一档时，把它的文件 `rename` 覆盖进 base，只需 O(该档文件数)。手动固定（Pin）的档不参与淘汰。
- **常驻内存**：FSEvents 回调加路径集合，放在宿主壳主进程里（Node 的 `fs.watch(recursive)` 或 Swift 都能做），约 1–3 MB【推测】。不需要独立守护进程，manifest 全部落盘。

**默认排除规则**（`.pgignore` 可覆盖）：
- 可再生的依赖与产物：`node_modules/ .venv/ venv/ __pycache__/ target/ dist/ build/ .next/ .cache/ .gradle/ *.o *.pyc`
- 锁文件和临时文件：`.~lock.*# ~$* *.swp .DS_Store`
- `.git/`：**只快照可变的小文件**（`HEAD index packed-refs config refs/**`），排除 `objects/`。对象库只追加、按内容寻址，回滚后留下的不可达对象没有害处。这样 Agent 执行 `git commit/reset` 也能回滚。
- 被排除目录如果发生变化，在时光机上标注“依赖目录未回滚 → 建议重新 `install`”（比对锁文件的 diff）。

### 1.4 快照/恢复时 VM 内已打开的文件与应用【部分推测】

**规则：绝不交换共享根目录本身。** VZ 的 VirtioFS 共享在启动时绑定到目录对象，交换根目录后，guest 很可能继续看到旧目录（也就是快照）。恢复一律在根目录内部逐文件进行。

| 问题 | 处理 |
| :--- | :--- |
| guest 中持有旧 fd 的进程 | 宿主 rename 之后，旧 fd 指向已 unlink 的旧 inode（宿主侧已【实测】）。必须让应用重新打开文件 |
| guest 的 dentry/attr/页缓存过期 | 恢复后，由座席内 helper 执行 `sync; echo 2 > /proc/sys/vm/drop_caches`（只丢 dentry/inode），迫使 guest 重新 lookup。Apple VZ 下 virtiofs 的 entry/attr 超时由宿主端决定且未公开，**W1 实验：测量宿主恢复后 guest `cat` 看到新内容的延迟** |
| guest 侧 inotify 不会因宿主改动而触发（virtiofs 没有远端通知） | 应用重载必须显式触发：code-server 用薄插件执行 `workbench.action.files.revert`；LibreOffice 先 PyUNO `close(True)` 再按原视图位置 `loadComponentFromURL`；终端只做提示（dev server 由用户或 Agent 决定是否重启） |
| 恢复时应用正在写 | 恢复流程：抢占权杖 → 冻结 Agent → 对受影响文档“关闭不保存” → 宿主恢复 → guest 丢缓存 → 重开 → 倒带 Agent 记忆 |

OrbStack/Apple `container` 的共享目录实现不同，需要按 linux-seat 的结论各跑一遍上述 W1 实验。

### 1.5 Web 状态快照（CDP 最小集合）【推测】

| 项 | CDP 调用 | 体积 |
| :--- | :--- | :--- |
| URL + 历史索引 | `Page.getNavigationHistory`（只存当前条目） | <1 KB |
| 滚动位置 | `Runtime.evaluate` 取 `[scrollX, scrollY]` + 主滚动容器 | <0.1 KB |
| 表单草稿 | `Runtime.evaluate` 收集器：input（排除 password/hidden/file）、textarea、select、contenteditable 根节点 innerText（≤64 KB），用 id/name/aria-label/路径作稳定键 | 0.5–20 KB |
| sessionStorage / localStorage | `DOMStorage.getDOMStorageItems`（只取顶层源；localStorage 只存差异，≤256 KB） | 0–50 KB |
| Cookie | `Storage.getCookies` 过滤到顶层站点，只存哈希，变化时才存值 | <2 KB |
| 缩略图 | `Page.captureScreenshot` WebP q50 × 0.25；**只在悬停时间轴时懒生成** | 5–15 KB |
| 不存 | IndexedDB / Cache Storage / SW 状态（太大）→ 恢复时在 UI 上提示“应用本地数据库未回滚” | — |

恢复顺序：用 `Fetch.fulfillRequest` 给目标源返回一个空白页 → 写入 storage → 导航到真实 URL → 回填表单（派发 `input`/`change` 事件）→ 滚动。Electron 下用 `webContents.debugger.attach()`，不开端口。**云端状态（R2）回滚不了**，只能借助文档自带的版本历史书签。

### 1.6 接口草案

```ts
interface CheckpointRing {
  create(o: { seatId: string; verb: string; agentTurnId: string; web?: WebSnapshot }): Promise<CkptId>; // 目标 <10 ms + 每被改文件 0.2 ms
  list(): Promise<CkptMeta[]>;                      // 包含 changed/created/deleted 计数、是否 pinned
  diff(id: CkptId): Promise<FileDiff[]>;            // 悬停预览：文本走 unified diff，二进制只给大小
  restore(id: CkptId): Promise<{ undoCkpt: CkptId; restored: string[]; reopen: AppReopen[];
                                 rewindToTurn: string; reflection: string }>;
  pin(id: CkptId, on: boolean): void;
}
type WebSnapshot = { url: string; scroll: [number, number]; forms: Record<string, string>;
                     session: Record<string, string>; localDelta: Record<string, string | null>; cookieHash: string };
```

---

## 2. 出站气闸与待发箱

### 2.1 总体：三道围栏，且不用 mitmproxy

```mermaid
flowchart LR
  subgraph A["A 类 Web 座席（同一进程）"]
    W["webRequest / CDP Fetch<br/>明文 URL + 方法 + 请求体"] --> P["策略引擎 (TS)"]
  end
  subgraph B["B 类 Linux VM（没有网卡）"]
    V["guest 进程<br/>HTTP(S)_PROXY=vsock 转发"]
  end
  P -->|放行| G["宿主 L4 闸门<br/>CONNECT 白名单 + 自行解析 DNS"]
  V -->|vsock| G
  G -->|可选：只对凭据域 MITM| CRED["凭据代理<br/>注入 token / 拦截 git-receive-pack"]
  P -->|HOLD| OB["提交卡 / 待发箱"]
  G -->|HOLD| OB
```

**A 类（Electron WebContentsView / 宿主 Chrome 独立 profile）**
- 第 1 道，进程内明文拦截：Electron `session.webRequest.onBeforeRequest(filter, (d, cb) => …)` 的回调**可以异步调用**，因此能挂起请求；`d.uploadData` 能拿到 POST 请求体。宿主 Chrome 座席则用 CDP `Fetch.enable({patterns:[{requestStage:'Request', resourceType: XHR/Fetch/Document/Ping/WebSocket/EventSource/Other}]})`，跳过 Image/Script/Font 以减少往返。`Fetch.requestPaused` 可以无限期挂起，之后用 `continueRequest / failRequest / fulfillRequest` 处理。**完全不需要 TLS MITM 和 CA 证书**，这是相对 mitmproxy 最大的简化。
- 第 2 道，网络围栏：`session.setProxy({proxyRules:'http://127.0.0.1:<闸门>'})` 加 `app.commandLine.appendSwitch('host-resolver-rules','MAP * ~NOTFOUND, EXCLUDE 127.0.0.1')`，本进程不再做任何 DNS 解析（主机名原样交给代理），所以 DNS 预取和预连接都外泄不出去；通过 HTTP 代理时 QUIC 自动不可用；每个 webContents 设置 `webRTCIPHandlingPolicy:'disable_non_proxied_udp'`。闸门作为兜底，防止 webRequest 漏掉 Service Worker 等请求（Electron 对 SW 请求的覆盖度需 W1 验证）。
- 更强的可选方案：`protocol.handle('https', …)` 可以拿到完整的 Request/Response，并能伪造响应，但对流式请求和 SW 有坑，暂不作为默认。
- **给 shell-arch 的接口提示**：WKWebView 无法拦截 http/https（`WKURLSchemeHandler` 不接管这两个协议），只能用 `WKWebsiteDataStore.proxyConfigurations`（macOS 14+）把流量交给代理。要检查请求内容就只能 MITM，而 WKWebView 只信任系统钥匙串，装 CA 会影响整台宿主机。**单从气闸角度看，Chromium 系方案明显更好。**

**B 类（Linux VM）**
- VM **不配 NIC**，只保留 `VZVirtioSocketDevice`。guest 里起一个约 100 行的 vsock↔TCP 转发器，监听 `127.0.0.1:3128`，并设置 `HTTP(S)_PROXY`、`ALL_PROXY`。不认代理的程序直接连不上，也就是失败关闭。DNS 由宿主代理解析，且只解析白名单内的域名，**DNS 隧道在物理上不存在**。（linux-seat 在板上 #5 已确认：选定的 apple/containerization 和 libkrun 后端都能做到“无 NIC、只留 vsock”；OrbStack 已被排除。）
- **凭据代理**：VM 内不放任何 token 或 SSH key。对 github.com、npm publish 等需要凭据的域，代理用一张**只装在 VM 内**的本地 CA 做选择性 MITM：读请求（`git-upload-pack`、GET）自动注入凭据；写请求（`git-receive-pack`、`PUT /-/package`、POST）则挂起，转入提交卡。其余 HTTPS 只按 CONNECT 主机名查白名单，不解密。这样即使模型被完全攻破，也拿不到可外带的凭据。
- 实现：推荐单个 Go 静态二进制（goproxy 体量，约 1–2k LOC），约 8 MB 磁盘、10–20 MB RSS【推测】。Node 版：裸 Node 进程 RSS 实测 **38 MB**【实测】（本机沙盒禁止回环连接，代理原型的吞吐没有跑成）。如果宿主壳本身是 Electron，可以放进 `utilityProcess`，不额外引入运行时。

### 2.2 低误报分级规则

判定 = f(目的地类别, 方法/语义, 因果关联, 污染状态)，输出 `ALLOW | LOG | DROP(静默) | HOLD(提交卡/待发箱) | BLOCK`。

| # | 规则 | 结果 | 理由 |
| :--- | :--- | :--- | :--- |
| 1 | 目的地不在白名单（任务白名单 = 用户授权的站点 + 站点包声明的认证链/CDN） | 顶层导航 GET 且查询串低熵 → ALLOW+LOG；其余 → BLOCK | 默认拒绝，同时允许 Agent 浏览新站点 |
| 2 | 跟踪器/信标（EasyPrivacy 式列表、`sendBeacon`、`ping`、CSP report） | DROP | 零误报，丢掉对页面几乎没有影响 |
| 3 | 跨站子资源 GET，查询串长度 >128 B 或 Shannon 熵 >4.0 bit/char，或包含金丝雀/秘密模式（token 正则、已导入 Cookie 值、工作区内标记为敏感的字符串） | BLOCK + 告警 | 堵住 GET 外泄 |
| 4 | 同站 GET / HEAD / OPTIONS | ALLOW | R0 |
| 5 | GraphQL：请求体或 `?query=` 能解析，`operation` 为 `query`/`subscription` | ALLOW | 只读 |
| 6 | GraphQL `mutation`；或 persisted query（只有哈希）且 `operationName` 匹配 `/^(create\|update\|delete\|remove\|send\|post\|publish\|submit\|add\|invite\|share\|transfer\|pay)/i` | HOLD | 写操作 |
| 7 | persisted query 的 operationName 未知 | 首次 HOLD，用户标记“只读”后按站点记住 | 学一次，之后零误报 |
| 8 | 站点包已知的只读 POST（搜索、自动补全、遥测、`/batchexecute` 中的只读 rpcid、OAuth token 刷新） | ALLOW | 消除大头误报 |
| 9 | 站点包已知的写端点（Gmail send、Slack `chat.postMessage`、GitHub `git-receive-pack`、`DELETE` 等） | HOLD（R3）；支付或权限类为 R4 | 精确命中 |
| 10 | 未知 POST/PUT/PATCH/DELETE，**与 Agent 最近 2 s 内的 UI 动作有因果关联** | HOLD | Stage A 与 Stage B 关联 |
| 11 | 未知写请求，无因果关联（心跳、自动保存），请求体 <2 KB 且不含规则 3 的敏感模式 | 座席处于 R2 写租约内 → ALLOW+LOG；否则 HOLD | 后台噪声 |
| 12 | WebSocket / EventSource：握手只允许去白名单域；页面受污染时，WS 上行帧通过注入的 `WebSocket.prototype.send` 垫片送检（CDP `Network.webSocketFrameSent` 只能观察，不能阻断） | 握手按规则 1；帧异常 → 关闭连接 | 堵住 WS 外泄 |
| 13 | 污染态 `External Taint`（加载过不可信内容，或检测到提示注入） | 规则 4/5/8/11 降一级（ALLOW → HOLD），规则 1 的导航也需确认 | 收紧 |
| 14 | 非 HTTP 出站（SMTP、SSH、原始 TCP、UDP） | B 类 BLOCK；`git+ssh` 改写为 HTTPS 走凭据代理 | — |

误报控制的核心：**站点包（规则 8/9）+ 学一次（规则 7）+ 因果关联（规则 10/11）**。没有站点包时，一个 SPA 每分钟约有 0–3 次 HOLD【推测】，之后会快速收敛。

### 2.3 待发箱：挂起请求，还是暂存后重放？

| 方式 | 优点 | 问题 |
| :--- | :--- | :--- |
| 挂起请求、页面等待（webRequest 延迟回调 / `Fetch.requestPaused` 不放行） | 语义完美，页面最终拿到真实响应 | 应用层超时（XHR timeout、乐观 UI 先显示“已发送”、重试导致重复）；不能挂几小时 |
| 原始请求暂存后重放 | 页面可以继续 | CSRF token 和 nonce 会过期，Cookie 会轮换，请求签名有时效（SigV4 为 15 min），DBSC 也会失效；页面永远拿不到结果；可能出现双发 |
| **暂存意图 + 一次性批准令牌（推荐）** | 不会双发，与应用语义一致 | 需要 Agent 重新执行一次 UI 动作 |

推荐流程：
1. 用户正在看该窗口：挂起原始请求，就地弹出提交卡，**预算 30 s**。批准 → `continueRequest`；拒绝 → `failRequest('BlockedByClient')`。
2. 超时，或用户正在忙别的事：`failRequest`（页面显示“发送失败”，这是真实状态）→ 待发箱记录 `{意图摘要, 原始请求指纹 (origin, method, path 模板, 请求体 simhash)}`，Agent 继续做后续工作。
3. 用户批准某条待发项：签发一次性令牌（60 s 内有效，只能匹配一个请求指纹）→ Agent 在座席里重新执行该 UI 动作 → 气闸按指纹放行。
4. CLI 场景（B 类：curl、git push）：代理直接挂起连接即可。curl 默认不超时；git push 需要设置 `http.lowSpeedTime`，挂起期间可用 `100-continue` 保活。这时原始请求直接放行是安全的。
5. “拖出到桌面审核并发送”：把草稿当作会话移交给宿主（见 §3），由人类在自己的浏览器里亲手点发送。

### 2.4 接口草案

```ts
type Verdict = 'ALLOW' | 'LOG' | 'DROP' | 'HOLD' | 'BLOCK';
interface AirlockRequest { seatId: string; kind: 'web' | 'vm'; url?: string; host: string; method: string;
  resourceType?: string; body?: Uint8Array; initiator?: string; agentActionAt?: number; tainted: boolean }
interface Airlock {
  classify(r: AirlockRequest): { verdict: Verdict; risk: 'R0' | 'R2' | 'R3' | 'R4'; rule: number; summary: Preview };
  hold(txId: string, budgetMs: number): Promise<'approved' | 'rejected' | 'timeout'>;
  grant(fingerprint: ReqFingerprint, ttlMs: number): GrantToken;  // 一次性
  learn(site: string, op: string, cls: 'read' | 'write'): void;   // 规则 7
}
// 沿用主计划的 Egress Airlock Event，status 增加 'awaiting_replay'
```

---

## 3. 会话移交（拖出/拖回）

### 3.1 拖出：宿主 Chrome → Agent 座席

1. **权限**：MV3 扩展清单声明 `cookies`、`storage`、`scripting`、`nativeMessaging`，主机权限放在 `optional_host_permissions: ["https://*/*"]`。**每个站点第一次拖出时**，在用户点击膜手柄（扩展 UI 内的用户手势）时调用 `chrome.permissions.request({origins:[site]})`，之后记住。不申请 `<all_urls>` 常驻权限。
2. **读取**：`chrome.cookies.getAll({domain: eTLD+1, partitionKey: {}})`。`{}` 表示返回所有分区，Chrome 119+；Chrome 130+ 的 partitionKey 为 `{topLevelSite, hasCrossSiteAncestor}`。HttpOnly Cookie 对扩展可见。认证链域名（如 `accounts.example.com`、SSO IdP）由站点包声明，或通过 `webNavigation.getAllFrames` 收集；storage 用 `scripting.executeScript` 在顶层帧读取 `sessionStorage`/`localStorage`、滚动位置和表单草稿。
3. **传输**：通过 **Native Messaging**（Chrome 用 `allowed_origins` 校验扩展 ID，不开端口）交给宿主壳。数据包**只在内存里**，不落盘，传完即焚。
4. **导入 A 类**：Electron `session.fromPartition('pg-handoff-<uuid>')`。**不带 `persist:` 前缀，即纯内存分区**，零磁盘，进程退出后自动消失。Cookie 通过 `webContents.debugger` 调 CDP `Network.setCookies` 写入：需要分区的 Cookie 传 `partitionKey`，`__Host-*` 只传 `url`（不传 domain，path=/，secure），host-only Cookie 不传 domain，域 Cookie 传 `.domain`，并带上 `sourceScheme: Secure`。Electron 的 `session.cookies.set` 能否设置分区 Cookie 未确认【推测：不支持】，所以统一走 CDP。storage 用 §1.5 的空白页技巧注入。宿主 Chrome 独立 profile 座席则用 `Target.createBrowserContext` + `Storage.setCookies({browserContextId})`。
5. **UA 与 Client Hints 对齐**：座席 UA、`Sec-CH-UA*` 必须与宿主 Chrome 的大版本一致，并去掉 `Electron/x`（`session.setUserAgent` + 在 `onBeforeSendHeaders` 改写 CH）。TLS 指纹（BoringSSL）在同一大版本下基本一致。

### 3.2 拖回：Agent 座席 → 宿主

**快进式合并（类似 git fast-forward）**：
- 拖出时，扩展记录主 profile 中该站点 Cookie 的哈希 `H0`。
- 拖回时读取主 profile 当前哈希 `H1`：
  - `H1 == H0`（用户这段时间没动过）→ 把座席里**轮换后的** Cookie 用 `chrome.cookies.set` 写回主 profile（扩展可以写 HttpOnly Cookie），再用 `tabs.create` 打开页面并注入 storage。这是最常见、体验最好的路径。
  - `H1 != H0`（冲突：用户重新登录过或切换了账号）→ **不覆盖**。改开**无痕窗口**：扩展设 `"incognito":"spanning"` 并由用户允许在无痕模式运行，然后 `chrome.cookies.set({storeId: 无痕 store})` + `windows.create({incognito:true})`。零磁盘，与主 profile 的 Cookie 互相隔离。
  - 用户没开启无痕权限时，兜底为临时 profile：`open -na "Google Chrome" --args --user-data-dir=$TMPDIR/pg-xxx --remote-debugging-pipe`，再用 CDP 导入，关闭后删除目录。代价约 1 s 启动、150–250 MB 内存、30–60 MB 磁盘【推测】。

**撤权与销毁**：
- 拖出时可选择“暂时冻结宿主标签”，避免两端同时写入。
- 拖回或撤销时：`ses.clearStorageData()` 并释放 partition（Chrome 座席用 `Target.disposeBrowserContext`），扩展调用 `permissions.remove`（可选），记一条审计日志。
- **严禁在座席里点击“登出”或调用服务端撤销**：两端共用同一个会话 token，服务端登出会把用户本人也踢下线。

### 3.3 失败概率与降级【推测】

| 站点类别 | 移交成功率 | 主要失败原因 | 降级方案 |
| :--- | :--- | :--- | :--- |
| 普通 Cookie 会话 SaaS（GitHub、Notion、Jira、Linear、多数中文站点） | 85–95% | 部分站点把会话与 UA 绑定 | UA/CH 对齐 |
| token 存在 localStorage 的应用（Slack `xoxc` + `d` Cookie、各类 SPA） | 75–90% | 漏传 storage | 必须连同 storage 一起传 |
| 刷新令牌轮换 + 复用检测（部分 OAuth SPA） | 60–80% | 座席刷新后，宿主手里的旧令牌被判定为复用，**整族令牌可能被吊销** | 拖回时快进写回；有轮换风险的站点在 UI 上提示 |
| Cloudflare `cf_clearance` | 70–85% | 与 UA/IP/TLS 绑定 | 同机同 IP 一般可用；失败时在座席内重新过挑战，**由人类处理，Agent 不得自动处理** |
| Google / Microsoft 账号 | 10–40%（几分钟内可用） | **DBSC**：Chrome 145+ 已在 Windows 上线，macOS 约 147+ 跟进，Google 账号默认启用，绑定 Cookie 只存活几分钟且需硬件私钥续期；另外 Google 会以“此浏览器可能不安全”拦截 Electron 登录 | ①主计划中的诚实倒计时胶囊；②这类站点的 Web 座席改用**宿主真 Chrome 的独立 profile**，由用户在座席里自己登录（建立独立会话：撤销互不影响，有自己的 DBSC 密钥）；③退化为“只移交 URL 和草稿，不移交会话” |
| 银行、支付 | <30% | 设备绑定、风控 | 直接判为 R4，不允许拖出，只能弹回 |

**总体建议**：把“在座席内独立登录”作为一等路径（依赖原语 1 的隐私致盲，人类输入密码时不上传任何帧）。Cookie 搬运只作为“免登录加速”，并且 UI 要如实说明“与你共用同一会话”。

### 3.4 接口草案

```ts
interface CustodyBundle {           // 只在内存中，经 Native Messaging 传输
  kind: 'web_tab'; direction: 'out' | 'in'; site: string; url: string;
  cookies: Array<chrome.cookies.Cookie & { partitionKey?: { topLevelSite: string; hasCrossSiteAncestor?: boolean } }>;
  storage: { session: Record<string, string>; local: Record<string, string> };
  scroll: [number, number]; forms: Record<string, string>;
  baseCookieHash: string;            // H0，用于快进判定
  dbsc?: { boundCookies: string[]; ttlS: number };
}
interface Custody {
  dragOut(tabId: number): Promise<{ seatPartition: string; warnings: string[] }>;
  dragBack(seatPartition: string): Promise<{ mode: 'fast_forward' | 'incognito' | 'temp_profile'; tabId: number }>;
  revoke(seatPartition: string): Promise<void>;   // 只做本地销毁，永不调用服务端登出
}
```

---

## 4. 风险与第一周验证实验

| # | 实验 | 通过标准 |
| :--- | :--- | :--- |
| W1-1 | VZ / OrbStack / Apple `container` 三种共享目录：宿主 clone+rename 恢复后，guest `cat` 和 `stat` 多久看到新内容；`drop_caches` 是否足够 | ≤200 ms，且 guest 不出现 ENOENT 或旧内容 |
| W1-2 | VM 经 VirtioFS 写入时宿主 FSEvents 是否完整触发（`FileEvents` 标志） | 1 000 次写不丢，或丢失时能落到 `MustScanSubDirs` 兜底 |
| W1-3 | Electron webRequest 对 Service Worker 请求、`sendBeacon`、`fetch keepalive` 的覆盖度；webRequest 漏掉的部分 setProxy 闸门能否兜住 | 测试页上的外泄用例全部被拦 |
| W1-4 | CDP `Network.setCookies` 写入 partitionKey 与 `__Host-` Cookie 后，在 GitHub、Notion、Slack 上能否保持登录 | 3/3 |
| W1-5 | 宿主 Chrome 扩展在无痕 store 中 `cookies.set` HttpOnly Cookie + 快进写回 | 主 profile 原有登录不被破坏 |
| W1-6 | 提示注入攻防集（GET 查询串、图片信标、WS、DNS、表单 POST、GraphQL mutation）× A/B 两类座席 | 外泄成功 0 次；在 10 个常用站点上每任务误报 HOLD ≤1 次 |

**主要风险**：
- Apple VirtioFS 的缓存语义没有公开文档。
- 站点包需要持续维护；首版覆盖 10 个站点，社区可贡献 YAML。
- DBSC 普及后 Cookie 搬运会逐步失效（因此把座席内独立登录作为主路径）。
- 整目录 clonefile 只能作为降级方案。
- Electron webRequest 每个事件只能注册一个监听器，与其他模块冲突时需要在内部做统一分发。
