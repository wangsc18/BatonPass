# Permeable Glass — 外部工程与架构审查包（Review Pack）

> 生成日期：2026-12-18 ｜ 目标读者：外部架构与安全审查者（Codex）  
> 文档定位：**独立自包含**的技术评审输入。本文汇总项目已拍板边界、Phase 1（`v0.1-web`）架构与核心接口、全部本机 M0 实测数据、已锁定的 12 条硬坑红线、M1–M6 排期、Phase 2/3 预留方案，以及 7 个定向挑刺问题。  
> 口径约定：**【实测】** = 本机实跑且多数落盘原始 JSON；**【文档】** = Apple/Chromium/Electron/第三方官方文档或源码；**【推测】** = 经验或第一性原理估算，待后续里程碑验证。文中所有相对路径均相对于仓库根目录，可直接钻取核对。

---

## 目录与原始档案索引

| 档案 | 相对路径 | 用途 |
|---|---|---|
| 工程实现计划 v3 | `docs/engineering/ENGINEERING_PLAN.md` | Phase 1 收口计划与 12 条硬规范 |
| 前端/玻璃壳 M0 报告 | `docs/engineering/m0/shell-m0-report.md` | Exp 1–3 与 V1/V1c/V2/P2/V5 汇总 |
| 安全/气闸/Cookie/UA M0 报告 | `docs/engineering/m0/airlock-cookies-report.md` | W1-3 / W1-4 / V4 实测与 8 条硬坑 |
| M0 安全脚本与原始 JSON | `bench/m0/{w1_3_airlock,w1_4_cookies,v4_ua_ch}.js` · `bench/m0/results/{w1_3,w1_4,v4}.json` | 可复现安全回归基准 |
| M0 前端脚本与原始 JSON | `bench/m0/shell/{index,common,exp1_takeover,exp2_lod_freeze,exp3_ax_diff,membrane-preload}.js` · `bench/m0/shell/results/{exp1,exp2,exp3,all}.json` | 可复现前端/内存/Diff 基准 |
| 第一轮架构调研 | `docs/engineering/research/{shell-arch,safety-state,linux-seat}.md` · `docs/engineering/research/shell-arch-exp/` | 宿主方案 A/B/C 对比、APFS 实测、Linux 虚拟座席 |
| 第二轮架构调研 | `docs/engineering/research/{portability,mac-seat,mac-seat-safety}.md` | 跨平台分层、MCP Seat API v0.2、macOS VM/Skydive |

---

## §1 项目目标、硬件现状与已拍板边界

### 1.1 项目目标

Permeable Glass 是一个纯工程导向的开源桌面中间层，为外部 AI Agent（Claude Code、Codex、自定义编排器等）提供**与人类共享桌面但互不抢占的隔离虚拟座席**，核心能力有五条：

1. **零干扰并行**：Agent 在浮动的“玻璃窗”座席里操作网页/软件，人类在其他宿主机 App 打字、切窗、复制粘贴时 **0 焦点劫持、0 前台抢占、0 剪贴板污染**。
2. **穿玻璃即时接管与交还**：人类点进任意玻璃窗即可在 `<10 ms` 内原子抢占控制权（首击生效、在途 Agent 动作立即拒绝、不切换宿主机前台 App）；交还后将人类修改的语义增量（`<50 ms`、`~1 KiB`）返回给 Agent。
3. **默认拒绝的出站气闸与待发箱**：不装 `mitmproxy`、不向宿主钥匙串装 CA；在浏览器进程内拦截明文请求，并以本地 L4 闸门兜底，将高风险写操作（发邮件、删库、发消息、支付等）拦截为原地提交卡或异步待发箱，**批准权仅属人类**。
4. **低成本时光机**：本地 `/workspace` 文件毫秒级快照与可撤销回滚 + Web 状态语义快照。
5. **Web 会话双向移交与本地撤权**：从宿主 Chrome 拖入单站登录态到座席纯内存分区，拖回时快进式合并（冲突则开无痕窗口），撤权只清本地状态、绝不调用服务端登出。

### 1.2 开发机现状与约束

| 维度 | 现状【实测】 | 对架构的硬约束 |
|---|---|---|
| 机器与系统 | MacBook Pro **Apple M1 Pro**（8 核）、**16 GB 统一内存**、**macOS 26.6.2 (25G83)** | 整套系统常驻必须压在 **~0.5 GB（Phase 1）** 级别，避免 16 GB 触发换页 |
| 可用磁盘 | APFS Data 卷仅剩 **~49–61 GB** | 严禁动辄数 GB 的 Docker Desktop / 云镜像 / 30+ GB macOS IPSW 强依赖 |
| 已有工具链 | Node 24、Swift 6.3.2、Python 3.12、uv、Google Chrome 159.0.8154.108、本机缓存 Electron **40.10.3**（Chromium **144.0.7559.236**）；未装任何容器运行时与 Rust | Phase 1 零外部重型运行时即可启动 |
| 本地网络环境 | 中国网络，本机运行 **Clash TUN**（`utun4 198.18.0.1`）与系统代理 **`127.0.0.1:7890`** | 必须兼容 Clash TUN / `socks5h` 上游，同时严防座席直连 `127.0.0.1:7890/9090` 或借裸 `198.18.x.x` fake-ip 绕过气闸 |

### 1.3 已拍板的核心架构边界

1. **分期推进（已拍板）**：
   - **Phase 1（当前唯一交付目标：`v0.1-web`，约 8 周）**：只做**宿主内嵌 Web 座席 + 玻璃壳 + 原子接管 + 气闸/待发箱 + Clone Journal 文件时光机 + Web 会话移交 + 通用 MCP Seat API**。**零 VM、零原生 addon** 即可开工 M1。
   - **Phase 2（暂缓，接口预留）**：Linux 极简 VM 座席（`libkrun` + 无网卡 vsock 代理，承载终端 PTY、code-server 服务端、按需 LibreOffice）。
   - **Phase 3（暂缓，接口预留）**：macOS 26 VM 座席（`Virtualization.framework` + 用户态 TCP/IP 栈 + `pg-mac-helper`），承载 ChatGPT Desktop + Skydive 等 Resident 常驻 Agent。
2. **Web 座席不进 VM（已拍板）**：
   - 宿主选 **Electron 玻璃壳 + `WebContentsView` + 非持久内存 `partition` + 进程内 `webContents.debugger`（CDP）**。
   - 对比实测（`docs/engineering/research/shell-arch.md` §2）：Electron 壳+4 座席 **532 MiB**（磁盘 +260 MB），Swift+WKWebView 为 467 MiB（磁盘 ≈0）但**无 CDP、HTML5 拖拽触发真实 `NSDraggingSession` 并写剪贴板、HTTPS 无法进程内明文拦截、无 `partitionKey` 公开 API**；宿主 Chrome headless+screencast 为 ~672 MiB 且走有损 JPEG 像素流；VM 内 Chromium 需额外 **0.5–1.5 GB** 内存与软件光栅 CPU【推测】。
   - **诚实安全边界**：对提示注入（主威胁），只要文件上传/下载路径白名单、出站气闸、剪贴板守卫由宿主可信进程强制执行，Electron 沙盒与 VM 等价；**仅浏览器 0-day 逃逸一档弱于 VM**（靠跟进最新 Electron 稳定版 + fuses 加固 + 后期可选“偏执模式”放进 VM 兜底）。
3. **跨平台分层原则**：
   - Phase 1 先交付 macOS + Apple Silicon，但全部业务逻辑（仲裁、玻璃 UI、Web 座席、气闸 A、策略引擎、MCP、L4 闸门、Clone Journal）100% 放在可移植 TypeScript 层。
   - Phase 2 起引入 Rust `seatd` + `napi-rs` 原生 addon（macOS `objc2` / Windows `windows-rs` / Linux `x11rb`），语言收敛为 **TS + Rust**（不绑定 Swift，除 macOS VM 极薄 shim 或 `objc2-virtualization`）。
4. **Phase 1 先把 L4 闸门与 Clone Journal 放进 Electron（Node）而非另起 Rust 进程**：
   - 理由：免装 Rust 工具链与跨进程 IPC 联调，Node `http`/`net`（~250 LOC）与 `fs.copyFileSync(..., COPYFILE_FICLONE)` + `fs.watch(recursive)` 即可实现 **0 额外常驻进程、0 额外磁盘**；全部藏在 `packages/core` 的 `L4Gate` / `CheckpointRing` / `SeatBackend` 接口之后，Phase 2 切到 Rust `seatd` 时上层不改。*（见 §7 问题 1，请 Codex 重点审查此取舍。）*

---

## §2 Phase 1 架构、资源预算、仓库结构与核心接口契约

### 2.1 Phase 1 系统架构

```mermaid
flowchart TB
  subgraph E["glass：Electron 单应用（TS 可移植核心，空闲 ≈105 MiB，零原生 addon）"]
    MCP["MCP Seat API v0.2（stdio / 127.0.0.1 Bearer / UDS）<br/>Driven 主路径，预留 Resident 扩展位"]
    FA["FloorArbiter（单线程状态机 + 单席串行 CDP 队列 + 每次 await 前后校验 epoch）"]
    GW["玻璃窗 ×N（type:panel + showInactive + focusable:false）<br/>--process-per-site：玻璃 UI 与覆膜共享 1 个 renderer（≈22.3 MiB）<br/>LoD 0/1/2 · 6 态外观 · 准星 · 提交卡 · 待发箱 · 时光机条"]
    WS["Web 座席 ×N（WebContentsView + 内存 partition + 进程内 CDP）<br/>隔离世界剪贴板守卫 · Mode 5 UA 消毒 · Pipeline B 增量 Diff"]
    AL["气闸 A：per-session 唯一 webRequest 分发器 + 14 条规则引擎 + 站点包"]
    GATE["内嵌 L4 闸门（Node http/net on 127.0.0.1，兼容 Clash TUN / socks5h）<br/>显式拒自身端口、环回、私网及 198.18.0.0/15"]
    CJ["Clone Journal（基线 copyfile CLONE + FSEvents 增量 clonefile + 逐文件恢复）"]
    CS["SeatCookieStore（封装 CDP Network.setCookies / getAllCookies）"]
  end
  EXT["Chrome MV3 扩展（optional_host_permissions + 膜手柄 + 快进合并 + Native Messaging）"]
  WSP[("/workspace（宿主 APFS）")]

  MCP --> FA
  FA --> GW
  FA --> WS
  WS --> AL --> GATE
  EXT <-->|"Native Messaging（内存直传，不落盘）"| CS --> WS
  CJ --- WSP
```

**非座席 Session 围栏**：`session.defaultSession` 及所有玻璃 UI / 覆膜 partition 显式设 `setProxy({ mode: 'direct' })` **并挂 fail-closed `webRequest.onBeforeRequest`**，仅放行 `app://` / `file://`（及玻璃 UI 必要的显式内部端口），彻底封死裸 IP 漏出（详见 H8）。

### 2.2 Phase 1 资源预算（全部为本机实测口径）

| 指标 | 数值 | 性质与来源 |
|---|---|---|
| 空闲常驻（壳 + 1 空玻璃窗） | **105 MiB**（`phys_footprint`） | 【实测】`shell-arch.md` §2 |
| 3 空玻璃窗（`--process-per-site`） | **138.4–154.5 MiB**（3 窗共 1 个 UI renderer ≈22.3 MiB，每增 1 窗 **+4.6 MiB**） | 【实测】`exp2.json` / `shell-arch.md` |
| 3 活跃真实站点（1×LoD2 + 2×LoD1：Wiki+GitHub+HN） | **476.7 MiB**（3×LoD2 为 518.1 MiB） | 【实测】`exp2.json` |
| 2 真实座席转 LoD0 热冻结（A+）/ 冷销毁（B）后 | **418.7 MiB**（-58.0）/ **268.7 MiB**（-208.0，进程 7→5） | 【实测】`exp2.json` |
| 穿玻璃接管端到端延迟 | 中位 **4.77 ms**（p95 **8.40 ms**，仲裁 0.03 ms） | 【实测】`exp1.json` |
| 交还增量 Diff（10k DOM 页，Pipeline B） | 中位 **3.47 ms**（p95 **6.07 ms**，增量 **0.80 KiB**） | 【实测】`exp3.json` |
| 文件时光机（5k 文件目录，改 20 文件/档） | 建档 **3.3–4.6 ms**，恢复（含 1 GB 文件）**1.5 ms**，k=20 典型 **<5 MB** | 【实测】`safety-state.md` §1 |
| 磁盘总占用（Phase 1） | **≈275 MB**（Electron 260 MB + 源码/扩展 <15 MB） | 【实测】`shell-arch.md` §2 |
| macOS TCC 权限 | **0 权限**（自家窗拖出、`getCursorScreenPoint` 均免 TCC） | 【实测/文档】`shell-arch.md` §4 |

### 2.3 仓库结构

```text
permeable-glass/
├── package.json                    # pnpm / npm workspace
├── packages/
│   ├── protocol/                   # 共享 TS 类型 + JSON Schema（Seat API、Airlock、Checkpoint、Custody）
│   ├── policy/                     # R0–R4 14 条规则引擎、查询串熵/金丝雀检测、站点包加载器
│   │   └── sitepacks/              # github.yaml、notion.yaml、gmail.yaml、slack.yaml...
│   └── core/                       # 平台无关服务实现
│       ├── floor-arbiter.ts        # 单线程状态机 + 每次 await 前后校验 epoch + 串行 CDP 队列 + 清洗器
│       ├── l4-gate.ts              # 内嵌 L4 HTTP/CONNECT 闸门 + Clash TUN/socks5h 上游链
│       ├── clone-journal.ts        # APFS clonefile / CoW / 复制兜底增量时光机
│       └── mcp-server.ts           # Seat API v0.2（stdio + Streamable HTTP Bearer）
├── apps/
│   └── glass/                      # Electron 主应用
│       ├── main/                   # 窗口管理、WebSeat（CDP/Mode5/剪贴板守卫/LoD）、webRequest 分发器、SeatCookieStore
│       ├── preload/                # 覆膜 preload（仅做指针透传）
│       └── renderer/               # React 玻璃 UI：侧边轨、LoD 0/1/2、6 态框、准星、提交卡、待发箱、时光机条
├── extension/                      # Chrome MV3 扩展（膜手柄、可选权限、快进合并、Native Messaging）
├── bench/m0/                       # 已固化的 M0 自动化回归脚本与基线 JSON（CI 门禁）
└── docs/                           # 计划、M0 报告、Phase 2/3 调研档案
# Phase 2/3 预留位（暂不创建）：crates/{seatd, glass-native, pg-vmhost}、guest/{linux, macos}、images/
```

### 2.4 核心接口契约

#### (1) MCP Seat API v0.2（`docs/engineering/research/portability.md` §4）

- **传输与鉴权**：`stdio`（拉起本地 Agent）、`Streamable HTTP`（`127.0.0.1:<port>/mcp` + per-Agent Bearer token，可吊销）、`UDS / Named Pipe`（内部客户端）。每个 token 绑定可见座席集合与能力档（`observe-only` / `act` / `act+fs`）。
- **双接入模式**：`Driven`（外部 Agent 经 MCP 驱动，Phase 1 主路径）与 `Resident`（座席内常驻黑盒 Agent App，Phase 3 启用，只能由人类创建，只开放带 ★ 工具作为合作通道）。
- **强安全不变量**：**MCP 侧严禁暴露 `approve` 工具**，R3/R4 提交卡与待发箱批准权仅属人类玻璃 UI；`act` 必带 `epoch` 与 `idempotency_key`，旧 epoch 立即返回 `FloorPreempted`（绝不静默排队）。

| MCP 工具 | 入参摘要 | 返回 / 关键错误 |
|---|---|---|
| `seat.list` ★ | — | `[{seat_id, kind, os?, title, owner, epoch, lod}]` |
| `seat.open` | `{kind:"web"\|"linux-app"\|"terminal"\|"desktop-vm", url?\|app?, policy_pack?}` | `{seat_id}`；`desktop-vm`/Resident 返回 `PolicyDenied`（仅人类可建） |
| `seat.close` | `{seat_id}` | — |
| `observe` | `{seat_id, want:["screenshot","ax","dom","text","url"], region?, max_nodes?}` | `{epoch, owner, frame_seq, image, ax_tree?, dom_summary?}` |
| `act` | `{seat_id, epoch, idempotency_key, action:{type:"click"\|"double_click"\|"move"\|"drag"\|"scroll"\|"key"\|"type"\|"insert_text"\|"navigate"\|"select_option"\|"upload"\|"wait", target:{x,y}\|{ax_ref}\|{selector}, ...}}` | `{ok, epoch, effects}`；错误：`FloorPreempted{new_epoch}`、`StaleEpoch`、`Held{tx_id,risk}`、`PolicyDenied{rule}`、`TargetNotFound`、`PathOutsideWorkspace` |
| `floor.status` ★ | `{seat_id}` | `{owner:"AGENT"\|"HUMAN", epoch, since}` |
| `floor.wait` ★ | `{seat_id, until:"agent", timeout_s}` | `HANDOFF_BACK{epoch, human_delta:{dom_diff?, ax_diff?, files_changed[], thumbs?}}` |
| `checkpoint.create` ★ / `list` ★ / `restore` | `{seat_id?, label}` / `{ckpt_id}` | `restore` 默认需人类确认，返回 `{undo_ckpt, workspace_restored, web_restored, rewind_to_turn, reflection_constraint}` |
| `outbox.list` ★ / `outbox.get` ★ | `{tx_id?}` | `[{tx_id, risk, summary, status:"staged"\|"approved"\|"pulled_out"\|"dropped"}]`（无 approve） |
| `custody.suggest` | `{seat_id, direction:"out", reason}` | 仅向人类发 UI 建议，Agent 不可自主移交 |

#### (2) FloorArbiter（单线程仲裁契约）

```ts
type FloorOwner = 'AGENT' | 'HUMAN';
interface FloorArbiter {
  getState(seatId: string): { owner: FloorOwner; epoch: number; sinceMs: number };
  // 单席串行 CDP 队列：每次 await 前后强制校验 epoch；支持幂等键去重（防 Held 后重发）
  runAgentAction<T>(seatId: string, expectedEpoch: number, idempotencyKey: string,
                    fn: (assertEpoch: () => void) => Promise<T>): Promise<T>;
  // 原子抢占：epoch++ → 同步拒绝全部排队动作 → 等待/排空并清洗已按下的键鼠(mouseReleased/keyUp) → 交控制权
  preemptToHuman(seatId: string, triggerEvent: PointerReplayPayload): Promise<{ newEpoch: number }>;
  // 交还：全局单焦点约束 + 恢复覆膜 + 异步/低延迟失焦 + 切回 AGENT + Pipeline B 生成 human_delta
  handoffBack(seatId: string): Promise<{ newEpoch: number; humanDelta: HumanDelta }>;
}
```

#### (3) Airlock + L4Gate（两层气闸与待发箱契约）

- **14 条低误报规则概要**（`docs/engineering/research/safety-state.md` §2.2）：输出 `ALLOW | LOG | DROP | HOLD | BLOCK`。
  1. 非白名单域：低熵顶层导航 GET → `ALLOW+LOG`，其余 → `BLOCK`；
  2. 跟踪器/`sendBeacon`/`ping`/CSP report → `DROP`；
  3. 跨站 GET 查询串 `>128 B` 或 Shannon 熵 `>4.0 bit/char` 或含金丝雀/秘密正则 → `BLOCK`；
  4. 同站 `GET/HEAD/OPTIONS` → `ALLOW`（`OPTIONS` 只免交互 HOLD，不免白名单/查询串检查）；
  5–7. GraphQL `query/subscription` → `ALLOW`；`mutation` 或写前缀 persisted query → `HOLD`；未知 persisted query 首次 `HOLD` 并按站点学习一次；
  8–9. 站点包已知只读 POST → `ALLOW`；已知写端点（发信/发帖/`git-receive-pack`/`DELETE`/支付）→ `HOLD (R3/R4)`；
  10–11. 未知写请求：与 Agent 最近 2 s 动作因果关联 → `HOLD`；无因果且 `<2 KB` 无敏感模式在 R2 租约内 → `ALLOW+LOG`，否则 `HOLD`；
  12. WS/SSE：握手受白名单约束；污染态下直接由 `webRequest` + L4 `CONNECT` 硬拦（不依赖主世界 JS 垫片）；
  13. 污染态 `External Taint`（按 partition 汇总）：4/5/8/11 降级为 `HOLD`，新域导航也需确认；
  14. 非 HTTP 出站（Phase 2/3 VM）：默认 `BLOCK`。
- **待发箱策略**：用户正注视玻璃窗时就地挂起原始请求（预算 `≤30 s`）；超时或用户忙碌时 `failRequest` 并在待发箱暂存**意图 + 请求指纹（origin, method, path 模板, body simhash）**；人类批准后签发 60 s **一次性批准令牌**，由 Agent 重做 UI 动作并凭指纹放行（避免原始请求重放导致 CSRF/nonce 过期或双发）。

```ts
type Verdict = 'ALLOW' | 'LOG' | 'DROP' | 'HOLD' | 'BLOCK';
interface AirlockPolicy {
  classify(req: AirlockRequest): { verdict: Verdict; risk: 'R0'|'R2'|'R3'|'R4'; rule: number; summary: string };
  hold(txId: string, budgetMs: number): Promise<'approved' | 'rejected' | 'timeout'>;
  grantOnce(fingerprint: ReqFingerprint, ttlMs: number): GrantToken;
  learnReadOnly(site: string, opName: string): void;
}
interface L4Gate {
  start(cfg: { listenHost: '127.0.0.1'; upstream: 'auto'|'direct'|string; seatTokens: Map<string, string> }): Promise<{ port: number }>;
  // 强制检查：拒绝自身端口、127.0.0.0/8、::1、0.0.0.0/8、RFC1918 私网与 198.18.0.0/15（仅豁免网关自己解析的 TUN 出口与显式单端口白名单）
  setSeatAllowlist(seatId: string, domains: string[], allowConnectPorts?: number[]): void;
  stop(): Promise<void>;
}
```

#### (4) CloneJournal（文件 + Web 时光机契约）

```ts
interface CheckpointRing {
  initBaseline(workspaceDir: string, ignoreGlobs: string[]): Promise<void>; // copyfile(CLONE|RECURSIVE) + 排除回调
  create(o: { seatId: string; verb: string; agentTurnId: string; web?: WebSnapshot }): Promise<CkptId>;
  list(): Promise<CkptMeta[]>;
  diff(id: CkptId): Promise<FileDiff[]>;
  // 绝不交换根目录；先自动建 undo 档 → 逐文件 clone+rename 覆盖 → 删除之后新建文件
  restore(id: CkptId): Promise<{ undoCkpt: CkptId; restored: string[]; rewindToTurn: string; reflection: string }>;
  pin(id: CkptId, on: boolean): void;
}
```

- 默认排除：`node_modules/ .venv/ __pycache__/ target/ dist/ build/ .next/ .cache/ *.pyc`、锁文件（`.~lock.*# ~$* *.swp .DS_Store`）；`.git/` **仅快照可变小文件**（`HEAD index packed-refs config refs/**`），排除追加写的 `objects/`。

#### (5) SeatCookieStore 与 Custody（会话移交与撤权契约）

```ts
interface SeatCookieStore {
  // 封装 CDP Network.setCookies / getAllCookies，屏蔽 Electron session.cookies 丢 partitionKey 与 Storage.getCookies 串分区问题，并隔离 @deprecated 风险
  importCookies(wc: WebContents, cookies: PortableCookie[]): Promise<void>; // __Host- 与 hostOnly 严禁传 domain，只传 url
  exportAll(wc: WebContents): Promise<PortableCookie[]>;
  // 彻底撤权：销毁视图 + clearStorageData + clearCache + clearAuthCache（绝不调服务端登出）
  revokeSeat(seatId: string, ses: Session, views: WebContentsView[]): Promise<{ remaining: number }>;
}
```

- 拖回规则（`safety-state.md` §3.2）：拖出记录主 profile Cookie 哈希 `H0`；拖回比对 `H1`：`H1 === H0` 则快进写回主 profile（保留轮换后的新 Cookie）；`H1 !== H0` 则不覆盖，改开无痕窗口导入（未授无痕权限则兜底临时 Chrome profile）。

---

## §3 全部 M0 实测数据汇总

> 所有 Electron 实测均在本机（macOS 26.6.2 / M1 Pro / 16 GB / Electron **40.10.3** / Chromium **144.0.7559.236** / Node 24.15.0）完成，零外部大依赖下载；内存均采用 `/usr/bin/footprint -f bytes --noCategories` 统计进程树 `phys_footprint`（不重复计共享框架页）。

### 3.1 Coordinator 先行实测（V1 / V1c / V2 / P2 / V5）【实测】

记录汇总于 `docs/engineering/m0/shell-m0-report.md` §4：

| 项 | 实测现象与量化结果 | 结论 |
|---|---|---|
| **V1 / V1c 剪贴板** | 无守卫时 `execCommand('copy')` 与 `clipboard.writeText` 均致宿主 `NSPasteboard.changeCount +1`；**仅顶层 preload 会被 `iframe srcdoc` 绕过（`+1`）**；改用 **CDP `Page.addScriptToEvaluateOnNewDocument(worldName)` + 权限拒绝**后顶层与 `iframe srcdoc` 均 **`+0`** | ✅ 必须用 CDP 隔离世界注入 |
| **V2 `<select>` 与焦点仿真** | `focusable:false` 面板上 `Emulation.setFocusEmulationEnabled({enabled:true})` 使 `document.hasFocus()=true`；CDP 点 `<select>` 不阻塞、不抢前台；macOS 下 `ArrowDown` 不改值，DOM native setter + 派发 `input`/`change` 生效 | ✅ 固化为 `select_option` 原语 |
| **P2 `makeKeyWindow` 与 Liquid Glass** | Electron `type:'panel'` 原生自带 `ElectronNSPanel`（`NSWindowStyleMaskNonactivatingPanel`, `styleMask:143`）；`setFocusable(true)` 后 `makeKeyWindow` 与 `win.focus()` 均成 key 窗且 `lsappinfo front` 不变；本机 macOS 26.6.2 存在 `NSGlassEffectView` | ✅ **Phase 1 零原生 addon 可开工** |
| **V5 LoD 1 负偏移单窗验证** | `900×700` 缩到 `320×110` 窗 + `setBounds({x:-310,y:-315,width:900,height:700})`：切换 **1.11 ms**（对照 `capturePage` 首次 **231 ms**）、**0 resize**（`inner=900×700`）、**120 fps**、CDP 原坐标有效、内存 `117.8 → 101.9 MiB` | ✅ 弃用 `capturePage`，改 live 负偏移 |

### 3.2 Exp 1：穿玻璃接管端到端链路【实测】

脚本：`bench/m0/shell/exp1_takeover.js` · `bench/m0/shell/membrane-preload.js` ｜ 原始数据：`bench/m0/shell/results/exp1.json`（N = 10 轮，偶轮点按钮、奇轮点输入框并键入）

- **进程共享**：`--process-per-site` 下玻璃外框与覆膜共享 1 个渲染器（`glassPid === membranePid = 57103`），座席独立渲染器（`seatPid = 57104`）。
- **正确性**：首击生效 **10/10**（按钮 `isTrusted:true`）、在途+排队旧 epoch 拒绝 **40/40**（0 泄露）、接管聚焦 **10/10**、每步 `lsappinfo front` 不变 **10/10**（全程 `Antigravity`）、交还失焦与 Agent 新 epoch 恢复 **10/10**。

| 阶段 | min (ms) | **median (ms)** | p95 / max (ms) | mean (ms) | 备注 |
|---|---:|---:|---:|---:|---|
| 1. `send_to_main`（覆膜 DOM → preload IPC → main） | 0.38 | **0.45** | 0.69 | 0.49 | `backgroundThrottling:false` 必需（true 时 0 事件） |
| 2. `preempt`（`epoch++` + 同步拒 4 旧动作） | 0.02 | **0.03** | 0.09 | 0.04 | 同步原子操作 |
| 3. `unmembrane`（`membraneView.setVisible(false)`） | 0.11 | **0.14** | 0.18 | 0.14 | 裸微基准 `setVisible(false)` **0.02 ms** vs `removeChildView` **0.10 ms** |
| 4. `focus`（`setFocusable(true)` + `win.focus()` + `seat.focus()`） | 1.59 | **2.13** | 5.36 | 2.85 | AppKit key window 切换主开销 |
| 5. `cdp_replay`（CDP `mousePressed` + `mouseReleased`） | 0.66 | **2.14** | 2.89 | 2.00 | 进程内 debugger 往返 |
| **全链路端到端 (`e2e_send_to_replay`)** | 3.06 | **4.77** | **8.40** | 5.52 | 对照：主进程 `input-event` 直截（N=5）中位 **4.87 ms** |
| 交还切换（`handoff_window` + `cdp_focus_emu`） | 5.11 | **10.35** | **441.67** | 53.70 | 第 2 轮 `win.blur()` 触发 **433.21 ms** AppKit 尖峰（中位 6.21 ms） |

- **复核挖出的脚本局限**：① 第 4/5/7/9 轮 `e2e_with_dom_confirm_ms` 升至 33.8–38.6 ms，系在途 `mouseMoved` 返回后未复查 epoch 又进了 25 ms `setTimeout`，且 10 轮中 `agentButtonDown` 从未为 `true`（清洗路径未触发）；② 后续按键经 `seatView.webContents.sendInputEvent` 绕过了 AppKit 键盘路由；③ 重放硬编码左键单击且仅单窗。均已转入 M1 清单（§5.2）。

### 3.3 Exp 2：多窗口 LoD 与两级 LoD 0 内存回收【实测】

脚本：`bench/m0/shell/exp2_lod_freeze.js` ｜ 原始数据：`bench/m0/shell/results/exp2.json`

- **进程布局**：两组实验 3 玻璃窗共享 **1** 个 UI 渲染器（22.3–22.5 MiB），3 座席严格隔离在 **3** 个独立渲染器。
- **LoD 1 裁剪**：切换 **0.47–1.36 ms**，视图尺寸保持 `892×662` 恒定时 **`resizes: 0`**，CDP 原坐标 `(480,350)` 点击有效，rAF 保持 ~127 fps（38 帧 / 300 ms）。

| 状态（3 玻璃窗 + 3 内存 partition 座席） | 本地 SPA 组总内存（vs `1×LoD2+2×LoD1`） | 真实站点组总内存（Wiki+GitHub+HN） | 进程数 | 席 2/3 恢复耗时 | 状态保真度 |
|---|---:|---:|---:|---|---|
| 3 空玻璃窗 | 138.4 MiB（GPU 68.1, UI 22.3） | 154.5 MiB（GPU 75.6, UI 22.5） | 4 | — | — |
| 3 × LoD 2 | 358.1 MiB（GPU 133.0） | 518.1 MiB（GPU 173.5） | 7 | — | 全活 |
| **1×LoD2 + 2×LoD1** | **360.3 MiB**（+2.2） | **476.7 MiB**（**-41.4**，GPU -42.5） | 7 | 切 LoD1：0.5–1.4 ms | 0 resize，120 fps |
| **LoD0 A：真冻结**（关焦点仿真 + `frozen`） | **341.3 MiB**（**-19.0**） | **460.2 MiB**（**-16.5**） | 7 | **7.8–24.0 ms** / **8.9–10.0 ms** | `frozenEvents=2`，timer/rAF 停转 |
| **LoD0 A+：GC + 临界压力 + 真冻结** | **305.4 MiB**（**-54.9**，GPU -51.3） | **418.7 MiB**（**-58.0**，GPU -44.1，GitHub -14.4） | 7 | 同上 | 压出主要是**全局共享 GPU 缓存**（须限频） |
| **LoD0 B：销毁视图 + 保留内存 partition** | **202.8 MiB**（**-157.5**，GPU -59.0） | **268.7 MiB**（**-208.0**，GPU -64.8） | **5** | **109–122 ms** / **901 ms (HN), 1,502 ms (GitHub)** | 快照 0.5–5.0 ms；本地组验 `cookieKept:true`+滚动+表单；真实组仅验重载 |

- **复核注记**：`exp2.json` 两组中 `visAfterParkingHiddenWin` 均为 `"visible"`（关焦点仿真后 `frozen` 仍生效）；尚未隔离验证“不建 `parkingWin` 仅 `setVisible(false)+frozen`”，列入 M1 前置验证。

### 3.4 Exp 3：`HANDOFF_BACK` DOM/AX 增量 Diff 成本【实测】

脚本：`bench/m0/shell/exp3_ax_diff.js` ｜ 原始数据：`bench/m0/shell/results/exp3.json`（每页 1 轮预热 + N = 5 轮测量）

| 页面 | DOM / 表单 | AX 节点 / 原始 JSON | `getFullAXTree` 中位 / p95 | `depth=6` 中位 / JSON | **Pipeline A（全量 AX+表单）** | **Pipeline B（表单+视口+Observer+Diff）** | Pipeline B 快照 / Diff |
|---|---:|---:|---:|---:|---:|---:|---:|
| `small_300` | 294 / 15 | 679 / 268.3 KiB | 9.34 / 9.77 ms | 4.94 ms / 137.7 KiB | 10.73 / 10.84 ms ✅ | **0.97 / 1.18 ms** ✅ | 2.17 / **0.87 KiB** |
| `real_github` | 2,944 / 1 | 2,728 / 1,317.4 KiB | 38.47 / 45.22 ms | 4.87 ms / 124.4 KiB | 41.13 / 48.39 ms ⚠️ | **1.96 / 2.11 ms** ✅ | 2.10 / **0.20 KiB** |
| `medium_2500` | 2,495 / 80 | 5,950 / 2,316.6 KiB | 74.03 / 75.59 ms | 35.17 ms / 1,086.6 KiB | 79.73 / 83.78 ms ❌ | **1.87 / 1.98 ms** ✅ | 5.65 / **0.82 KiB** |
| `large_10000` | 9,997 / 200 | 24,032 / **9,304.4 KiB** | 303.06 / 312.19 ms | 134.69 ms / 4,251.6 KiB | 315.78 / 328.33 ms ❌ | **3.47 / 6.07 ms** ✅ | 13.88 / **0.80 KiB** |

- 实测斜率：`getFullAXTree` 约 **12.5 ms / 1,000 AX 节点**、**0.39 MiB / 1,000 节点**，在 50 ms `HANDOFF_BACK` 预算内必超标。Pipeline B 快 91× 且增量 `<1 KiB`；生产版须按 H6 补齐 Shadow DOM/iframe、两级查询、环形缓冲去 `'class'` 与隔离世界注入。

### 3.5 W1-3：气闸覆盖矩阵、环回/裸 IP 旁路、SW、Blob、307 与 WS【实测】

脚本：`bench/m0/w1_3_airlock.js` ｜ 原始数据：`bench/m0/results/w1_3.json`

| 探测组 | 对照组（缺陷配置） | 加固配置实测结果 |
|---|---|---|
| **环回/私网/Clash 7 项探测**（`127.0.0.1:mock7890`、`localhost`、`:7890`、`[::1]`、`0.0.0.0`、**代理自环端口**、`198.18.0.2`） | 不加 `<-loopback>`：`127.0.0.1:mock7890` 直达 **`200`**（`newDirectHitsTotal:1`, `newProxyHitsTotal:2`）；`:7890`、`[::1]`、代理自环全绕过 | 加 `proxyBypassRules: '<-loopback>'` + L4 拒绝表：**7/7 全部进 L4 返 `403`**（`newDirectHitsTotal:0`, `newProxyHitsTotal:7`） |
| **非座席 partition 泄露** | 未设代理继承 **`PROXY 127.0.0.1:7890`**；仅设 `mode:'direct'` 时域名 `ERR_NAME_NOT_RESOLVED`（1–5 ms），但裸 IP `http://127.0.0.1:<mock7890>` 仍 **`200` 漏出（`leakedDirect:true`）** | `mode:'direct'` + fail-closed `webRequest`（仅放行 `app://`/`file://`）：同裸 IP 报 `ERR_BLOCKED_BY_CLIENT`（`leakedDirect:false`） |
| **异步 HOLD 350 ms** | — | 放行：**373 ms**（`200`，代理见 POST+OPTIONS）；拒绝：**357 ms**（源站 `0`，代理 `0`，连 CORS `OPTIONS` 都不发） |
| **全 HTTP 向量** | — | `fetch` GET/POST、`<img>`、`sendBeacon`、`keepalive`、`<form POST>`、SSE 100% 经 `webRequest` + L4；`Blob` 体只给 `blobUUID`，`await ses.getBlobData(uuid)` 完整还原明文 |
| **HTTP 307 跨站 POST 重定向** | `allowed.test` → `127.0.0.1:<mock7890>` | 跳转后带 `bytes:"REDIRECT_SECRET"` 重过 `webRequest` 与 L4，被 L4 拒 **`403`**（`hitMock7890Direct:false`） |
| **Service Worker** | 页面级 CDP `Fetch.enable` 对 SW 自主 fetch **`cdpSawSwFetch:false`**（页面对照 `true`） | `session.webRequest` 100% 截获 SW 事件与自主 GET/POST/取消并读明文，但 **`webContentsId` 为 `undefined`** |
| **WebSocket 与 4 条垫片绕过** | 主世界 `WebSocket.prototype.send` 垫片在页内挡住 `"EXFIL_SECRET_999"`，但 **Dedicated Worker WS 绕过垫片发出 `"EXFIL_SECRET_FROM_WORKER"`（且 `webContentsId:4`！）**，且 `WebSocketStream=true`、`WebTransport=true`、`syncEmptyIframeHasUnpatchedWs=true` | 握手经 `webRequest` (`resourceType:'webSocket'`) 与 L4 `CONNECT` 可 100% 阻断（`serverUpgrades:0`）→ 污染态以 `webRequest` + L4 `CONNECT` 封锁，不以主世界垫片为安全边界 |

### 3.6 W1-4：Cookie 注入、CHIPS 分区隔离与零落盘撤权【实测】

脚本：`bench/m0/w1_4_cookies.js` ｜ 原始数据：`bench/m0/results/w1_4.json`

- **CHIPS 跨站隔离**：`session.cookies.set` 传 `partitionKey` 返 `ok:true` 但**静默丢弃**（`partitionKey:null`），导致 Cookie 泄露给 `site-b` iframe 与顶层 `embed.example.net`；**CDP `Network.setCookies`** 正确存入 `{topLevelSite:"https://example.com", hasCrossSiteAncestor:true}`，`site-a` iframe 收到、`site-b` iframe 与顶层均为空（与服务端 `Set-Cookie: ...; Partitioned` 基准 100% 一致）。`__Host-` 必须省略 `domain`、只传 `url`。
- **Part 5 串分区诊断**：在非默认分区 `pg-w14-part5-check` 上调 `Storage.getCookies`（无 `browserContextId`）返回 **`["def_session_cookie"]`**（串读 `defaultSession`），调 `Target.getBrowserContexts` 报 **`Error: Not allowed`**，仅 **`Network.getAllCookies`** 正确返回 `["part_session_cookie"]`。
- **撤权与零落盘**：内存分区（无 `persist:`）写入 6 条 Cookie（含 CHIPS）+ LS/SS 后，`userData/Partitions` 全程 **`false`**（主证据），17 个宿主框架文件明文扫盘 `0` 命中（辅助证据）；`clearStorageData()` 后 `Network.getAllCookies`、`ses.cookies.get`、`site-a` iframe Cookie 头、LS/SS 全部归零。

### 3.7 V4：UA 与 Client Hints 消毒（12 面矩阵）【实测】

脚本：`bench/m0/v4_ua_ch.js` ｜ 原始数据：`bench/m0/results/v4.json`

| 模式 | 12 项 `Electron` 泄露面（含跨源导航/OOPIF/SW） | 主页 / 跨源页 JS 3 品牌 | `doc1` / 跨源 `doc2` HTTP 3 品牌 | `fetch` HTTP 3 品牌 | OOPIF / SW JS 3 品牌 |
|---|---|:---:|:---:|:---:|:---:|
| Mode 0（默认） / Mode 1b（窗口后 `setUserAgent`） | **12/12** / **11/12** 漏 | 否 / 否 | 否 / 否 | 否 | 否 / 否 |
| Mode 1a（窗口前 `setUserAgent`） / Mode 2（+改写 CH 头） | **2/12** 漏（**OOPIF、SW**） | 否 / 否 | 否 / 否 | 否 / 是（割裂） | 否 / 否 |
| Mode 3 / 4（CDP `Emulation.setUserAgentOverride` ±1a） | **2/12** 漏（**OOPIF、SW**） | **是 / 是** | 否 / 否（导航不发 CH） | **是** | 否 / 否 |
| Mode 4b（Mode 4 + 导航缺失低熵 `Sec-CH-UA*` 补写） | **2/12** 漏（**OOPIF、SW**） | **是 / 是** | **是 / 是** | **是** | 否 / 否 |
| **Mode 5（`app.userAgentFallback=CHROME_UA` + Mode 4b）** | **0/12 全清零** | **是 / 是**（`webdriver:false`） | **是 / 是** | **是** | 否 / 否（Page target 限制） |

### 3.8 APFS `clonefile` 与 Clone Journal 本地基准【实测】

来源：`docs/engineering/research/safety-state.md` §1.1–1.2（M1 Pro / APFS Data 卷，不可压缩随机数据，3 次采样）

| 场景 / 方案 | 首次 / 建档耗时 | 每档空间增量 | 恢复耗时 | 结论 |
|---|---:|---:|---:|---|
| 整目录 `clonefile`：500 文件 / 4.4 MB（+1 GB 大文件） | 7.6–11.9 ms（4.8–10.2 ms） | 噪声内（<2 MB） | 9.5 ms（`renamex_np` 交换，全 inode 变） | 仅 `<1k` 文件适用 |
| 整目录 `clonefile`：5,000 文件 / 52 MB | 44–65 ms | 1.6–2.5 MB | 同上 | 随文件数线性退化（~25 µs、0.35 KB/文件） |
| 整目录 `clonefile`：20,000 文件 / 130 MB | **446–551 ms** | **~6.9 MB** | 同上 | 否决（`man clonefile` 亦不推荐克隆目录） |
| git 影子仓库（5,000 文件，改 20 文件/档） | 首档 **5.3 s / 55 MB**；每档 **125–138 ms** | 压缩副本 | 88 ms | 首档与每档均过重 |
| **Clone Journal**（5,000 文件，改 20 文件/档） | 基线 1 次带排除 `copyfile(CLONE)`；每档 **3.3–4.6 ms** | ~0.4 KB/被改文件 + 真实改动（k=20 典型 **<5 MB**） | 逐文件 `clone+rename`：**1.5 ms**（含 1 GB 文件；对比逐字节写回 929 ms） | **采纳**（FSEvents 丢事件兜底全量 stat：5k 文件 68 ms） |

---

## §4 已锁定的 12 条 M0 硬坑与工程红线

| 编号 | 硬坑与根因 | 实测证据 | Phase 1 强制工程红线 |
|---|---|---|---|
| **H1** | 顶层 preload 剪贴板守卫被 `iframe srcdoc` 绕过 | `iframe srcdoc` 仍致 `NSPasteboard.changeCount +1`；CDP 隔离世界注入后 `+0` | 一律用 `Page.addScriptToEvaluateOnNewDocument(worldName)` + `setPermissionCheckHandler/RequestHandler` 全拒 |
| **H2** | 覆膜 `WebContentsView` 默认 `backgroundThrottling:true` 在非激活面板下丢 DOM 输入 | 主进程有 `input-event`，渲染器收到 **0** 个 `pointerdown`；设为 `false` 后 100% 到达（0.45 ms） | 所有覆膜与活跃座席视图必设 `backgroundThrottling: false` |
| **H3** | `FloorArbiter` 在途 CDP 竞态 + `win.blur()` 偶发 433 ms 尾延迟 + `<select>` ArrowDown 无效 | `mouseMoved` 未复查 epoch 致 34–38 ms 拖尾；`win.blur()` 第 2 轮 433.21 ms | 每次 `await` 前后校验 `epoch` + 单席 CDP 串行队列 + 清洗按下状态；`<select>` 用 native setter + `input/change` |
| **H4** | `capturePage` 截小窗耗时 231 ms，不能做 LoD 1 实时条 | 负偏移裁剪 live 视图仅 **1.11 ms**、0 resize、120 fps、内存反降 15.9 MiB | LoD 1 固定采用 live 视图负偏移裁剪且保持视图宽高恒定 |
| **H5** | `Emulation.setFocusEmulationEnabled(true)` 静默阻塞 `frozen`；单靠 `frozen` 仅省 ~17 MiB；临界压力刷共享 GPU 缓存；内存 `Session` 不随关视图释放 | 开焦点仿真时 `frozenEvents:0`、计时器照跑 132 次；A+ 省 58 MiB（GPU -44 MiB），B 省 208 MiB | 冻结前必先关焦点仿真；LoD 0 两级回收（热冻结+限频压力 → 冷销毁保分区+Pin 豁免+分区槽池化+受控组件 setter 还原） |
| **H6** | `getFullAXTree()` 按 ~12.5 ms/1k AX 节点线性膨胀，必超 50 ms 预算；原生 Pipeline B 漏 Shadow DOM/iframe 且步长抽样/64 条 `'class'` 噪声会丢编辑 | 万节点页 `getFullAXTree` **303 ms / 9.3 MiB**；Pipeline B **3.47 ms / 0.80 KiB** | `HANDOFF_BACK` 禁调全量 AX；Pipeline B 须递归 open Shadow DOM/同源 iframe、高优语义免抽样、按元素合并环形缓冲去 `'class'`、隔离世界注入、`formBefore` 异步抓 |
| **H7** | 不配 `proxyBypassRules:'<-loopback>'` 时环回地址默认 `DIRECT` 绕过 L4 闸门 | `127.0.0.1:mock7890` 直达 `200`；加上后 7 项探测 + 307 重定向全进 L4 拒 `403` | 所有座席 `setProxy` 必带 `<-loopback>`；L4 显式拒自身端口、环回、私网及 `198.18.0.0/15` |
| **H8** | 新建 partition 继承宿主机 Clash `127.0.0.1:7890`；仅 `mode:'direct'` + `--host-resolver-rules` 仍漏裸 IP 字面量 | `mode:'direct'` 请求裸 IP `127.0.0.1:<mock7890>` 直接 `200`（`leakedDirect:true`） | 非座席 session（含 `defaultSession`）必挂 fail-closed `webRequest`（仅放行 `app://`/`file://`）或 deny-all L4 + `<-loopback>` |
| **H9** | SW 走 `session.webRequest` 但 `webContentsId:undefined`，页面级 CDP `Fetch` 漏检 SW；`Blob` 体只给 `blobUUID`；单 session 仅允许一个 `webRequest` 监听 | `cdpSawSwFetch:false`；`getBlobData` 还原明文 | 按 partition 注册**唯一** `webRequest` 分发器，`async (d,cb)` 全包 `try/finally` + 超时 fail-closed；`getBlobData` 限字节上限，流式体 fail-closed；污点按 partition 汇总；`OPTIONS` 仅跳 HOLD |
| **H10** | 主世界 `WebSocket.prototype.send` 垫片被 Dedicated Worker WS（`webContentsId:4`）、`WebSocketStream`、`WebTransport`、同步空 `iframe` 四路绕过 | 实测 Dedicated Worker WS 发出 `"EXFIL_SECRET_FROM_WORKER"`，其余三项均 `true` | 不以主世界 WS 垫片作安全边界；污染态靠 `webRequest` + L4 `CONNECT`（及可选 `CSP connect-src`）封锁；WebContents 调 `setWebRTCIPHandlingPolicy('disable_non_proxied_udp')` |
| **H11** | `session.cookies.set` 静默丢 `partitionKey`；非默认分区 `Storage.getCookies` 串读 `defaultSession` 且 `Target.getBrowserContexts` 报 `Not allowed`；`Network.getAllCookies` 已 `@deprecated` | `ses.cookies.set` 致 CHIPS 漏给 `site-b`；`Storage.getCookies` 返 `["def_session_cookie"]` | 封装 `SeatCookieStore` 统一走 CDP `Network.setCookies` / `Network.getAllCookies`（`__Host-` 省 `domain` 只传 `url`）；撤权 = 毁视图 + `clearStorageData` + `clearCache` + `clearAuthCache` |
| **H12** | 仅 `ses.setUserAgent` + 页面 CDP 覆盖仍在 OOPIF 和 SW 漏 `Electron/40.10.3`；Electron 40 顶层导航默认不发 `Sec-CH-UA*` | Mode 4b 仍 2/12 漏；Mode 5（加 `app.userAgentFallback` + 同值低熵 CH 补写）0/12 漏 | 启动设 `app.userAgentFallback` + Mode 5；严格 WAF/Google/MS 登录保留宿主真 Chrome 独立 profile 降级 |

---

## §5 M1–M6 排期与 M1 前置未闭环验证清单

### 5.1 Phase 1 里程碑（8 周交付开源 `v0.1-web`）

| 阶段 | 核心交付 | 验收门控 | 估时 |
|---|---|---|---:|
| **M1 玻璃壳 + Web 座席 + MCP MVP** | 建仓；`panel` 玻璃窗 + 内存 partition Web 座席（Mode 5 + 隔离世界剪贴板 + `setWebRTCIPHandlingPolicy`）；串行化 `FloorArbiter` + Pipeline B 交还；MCP `seat.*/observe/act/floor.*` | 外部 Agent 经 MCP 操作网页，人类在别处打字 0 前台/剪贴板扰动；点进玻璃 `<10 ms` 首击生效、原生拼音正常；**收口 §5.2 全部 M1 前置确认** | 2 周 |
| **M2 玻璃 UX + 两级 LoD** | 磨砂外观、6 态视觉语法、准星轨迹、侧边轨磁吸；LoD 1 负偏移实时条 + LoD 0 热冻结/冷销毁（含 Pin 豁免、分区池化）；多窗注意队列 | 3–5 座席流畅切 LoD 0/1/2，0 resize，总内存受控 | 1.5 周 |
| **M3 气闸与异步待发箱** | 内嵌 L4 闸门（`<-loopback>` + 拒自身端口/私网/`198.18` + Clash TUN/socks5h）+ per-session `webRequest` 分发器 + 非座席 fail-closed；14 条规则 + 3 个常用站点包；提交卡 + 待发箱（无 approve 工具） | M0 外泄回归全集（含 `:7890`、SW、307、裸 IP、HTTPS 环回 `CONNECT`、WebRTC）**0 泄露**；常用站点每任务误报 HOLD ≤1 | 1.5 周 |
| **M4 时光机（文件 + Web）** | Clone Journal（基线 + 增量 clone + 逐文件恢复 + 回滚可撤销 + `.git` 规则）+ CDP Web 状态快照 + Agent 倒带接口 + 底边时间轴与 diff 预览 | 改坏文件/草稿后悬停预览 diff、一键回滚、再一键撤销回滚 | 1 周 |
| **M5 Web 会话移交** | Chrome MV3 扩展（`optional_host_permissions`、单标签膜手柄）+ Native Messaging + `SeatCookieStore` + 快进合并/无痕冲突兜底 + 完整撤权 | GitHub/Notion 拖入免登、拖回不毁主 profile、撤权 0 残留；Google/MS 走独立登录/真 Chrome 降级 | 1.5 周 |
| **M6 打磨与发布** | Electron fuses 加固、最小示例 Agent、文档、CI 自动化回归（含 Win/Linux Electron 非激活冒烟）、可选 macOS 26 Liquid Glass addon | `v0.1-web` 开源发布，开箱接任意 MCP Agent | 0.5–1 周 |

### 5.2 M1 前置未闭环验证清单（尚未本机实测或需真人手工验证）

| # | 未闭环项 | 来源 | 验收 / 决策影响 |
|---|---|---|---|
| **U1** | 真实物理鼠标“点进并拖拽选字/滑块”与物理键盘（含原生中文拼音 IME）经 AppKit 路由进 `ElectronNSPanel` | Exp 1 复核 | 决定覆膜在 `pointerdown` 后是否保持到 `pointerup` 转发拖拽，还是仅对单击立即摘膜 |
| **U2** | 多玻璃窗切换焦点（接管窗 A 后直接点进窗 B）+ 右键/双击/`Cmd+Click`/滚轮重放 + 按下/拖拽中抢占状态清洗自动化用例 | Exp 1 复核 | 保证全局最多 1 个 `focusable:true` 玻璃窗且清洗路径实测通过 |
| **U3** | 交还时只调 `setFocusable(false)` 不调 `win.blur()` 能否自动 resign key 并消除 **433 ms** 尾延迟 | Exp 1 复核 | 消除 `HANDOFF_BACK` 尾延迟尖峰 |
| **U4** | 10 行隔离探针：不建 `parkingWin`、仅 `setFocusEmulationEnabled(false)` + `setVisible(false)` + `frozen` 是否已等效停表 | Exp 2 复核 | 避免在 M2 引入多余的离屏停泊窗 |
| **U5** | `https://` 到环回的 `CONNECT` 回归 + `setWebRTCIPHandlingPolicy('disable_non_proxied_udp')` 实包验证 + `FormData+File` / `ReadableStream(duplex:'half')` 上传体行为 | W1-3 复核 | 补齐 M3 气闸自动化回归集 |
| **U6** | Chrome MV3 扩展实测：`chrome.cookies.getAll({partitionKey:{}})` + 无痕 store 写 HttpOnly + 快进合并 | `safety-state.md` W1-5 | M5 会话移交前置确认 |
| **U7** | 跨窗口 `window.open` / OAuth 弹窗收归同 partition 新玻璃窗，且继承代理/气闸/Mode 5/剪贴板守卫 | `shell-m0-report.md` §5 | 避免 OAuth 弹窗逃出气闸或漏 `Electron` UA |

---

## §6 Phase 2（Linux VM）与 Phase 3（macOS VM + Skydive）接口预留与调研摘要

两者均已完整调研存档，当前**暂缓实施**，仅在 Phase 1 保留 `SeatBackend`、`L4Gate`、`CheckpointRing` 与 MCP `kind` / `Resident` 扩展位：

### 6.1 Phase 2：Linux 极简 VM 座席（`docs/engineering/research/linux-seat.md` · `portability.md`）

- **运行时**：首选 **`libkrun`**（Apache-2.0，Rust/C API，**macOS HVF + Linux KVM 共用**，内建 `vsock → 宿主 UDS` 映射，v1.19+ 支持 `virtio-balloon` free page reporting 按块重映射以绕开 XNU `MADV_FREE` 问题【文档】，须关闭 TSI 防绕过气闸）；macOS 上用薄 VZ shim（`objc2-virtualization`）兜底，淘汰闭源 OrbStack 与过重的 Lima。
- **拓扑与镜像**：Debian trixie-slim（glibc，避免 Alpine musl 破坏 code-server/manylinux）；核心 VM（终端 PTY + code-server 服务端，UI 由宿主 Web 座席渲染，不走像素流）+ 重型 GUI 应用按需 VM（LibreOffice 做成只读 erofs 包按需下载经 virtiofs loop 挂载，关即销毁还内存）。
- **无损像素管线**：弃用 Selkies/pixelflux（无必要有损编码）。v0 用 `Xvnc` + RFB，v1 用 `Xvfb + XComposite/XDamage` 自研 `glassd` 发 LZ4 脏矩形经 vsock → 宿主 `seatd` → 默认可移植 WebGL2 渲染（IOSurface 零拷贝降为可选优化）。本机微基准【实测】：2880×1800 4Bpp 全帧 LZ4 单核 **7.0 ms**（20.7 MB → 0.61 MB），打字脏矩形 200×60 仅 **0.03 ms**（0.33 KB）；Node 整帧拷贝 **0.56 ms**、128×64 脏矩形 **6.4 µs**。
- **网络与资源估算**：无网卡、只留 vsock 中继至 `seatd` L4 闸门（DNS 外泄物理不可能）；典型 Linux 侧常驻 **0.6 GB（无 LO）/ 1.1–1.3 GB（含 LO）**，磁盘 **0.6–1.1 GB**【推测】。

### 6.2 Phase 3：macOS 26 VM 座席与 ChatGPT/Skydive（`docs/engineering/research/mac-seat.md` · `mac-seat-safety.md`）

- **定位与硬成本**：唯一能安全隔离 ChatGPT Desktop + Skydive（实时视频流 CUA，要求 macOS 26）的形态。guest 最低 **4 GB**（宿主实占 **3–5 GB**【推测】），golden 系统盘 **25–35 GB**（安装峰值 40–50 GB，建议外置 SSD；RAW 盘暂停后 `clonefile` 仅 **0.2–1.5 ms**【实测】但有稀疏分配放大风险待测），EULA 与 VZ 内核硬限同时最多 **2 个 macOS VM**【文档】；空闲 `saveMachineState` 挂起到盘（约 4 GB，须与盘克隆成对保存）。
- **呈现与仲裁**：v0 将 `VZVirtualMachineView` 放进独立 `pg-vmhost` 非激活 `NSPanel`（须为 `LSUIElement` bundle），Electron 玻璃边框跨进程 `orderWindow` 叠放；v1 由 guest 内 `pg-mac-helper` 走 `ScreenCaptureKit`（自带 `dirtyRects`）按窗口经 `AF_VSOCK` 复用同一帧协议。仲裁：人类经 VZ 虚拟 HID 进 guest 触发 Skydive 让权，叠加 guest 内 `CGEventTap` 在接管期按来源 PID 丢弃合成事件 + 宿主 `vm.pause()` 硬冻结。
- **安全拓扑与诚实边界**：因 macOS App 缺 NIC 时 `NWPath` 报离线，且 ChatGPT 做证书固定，采用 **`VZFileHandleNetworkDeviceAttachment` + 宿主用户态 TCP/IP 栈（M0 `gvproxy` / 长期 Rust `smoltcp`）**：宿主 DNS 给白名单返自有假 IP（`10.77.0.0/16`）并验 SNI，默认拒裸 IP/QUIC/IPv6；黑盒因果靠“guest 全部事件 − 宿主人类输入”归因，对敏感域上行字节先扣留 500 ms；隐私致盲须丢 UDP 媒体包 + RST OpenAI TCP（禁只暂停防补发积压帧）。**硬边界**：ChatGPT 服务端工具（connectors/云端浏览）不经过座席网络，气闸无法拦截。

---

## §7 给 Codex 的定向审查问题清单

请基于以上架构、实测数据与原始代码/JSON，从**纯工程可靠性、安全攻防、可演进性**角度逐条尖锐挑刺（无需客套，直接指出设计缺陷、隐藏竞态或更好的工程替代）：

1. **Node 内嵌 L4 闸门 + Clone Journal（Electron main vs 独立 `utilityProcess` vs 直接用 Rust `seatd`）**：
   - Phase 1 把 `l4-gate.ts`（HTTP/CONNECT 代理）和 `clone-journal.ts`（APFS `copyFileSync(COPYFILE_FICLONE)` + `fs.watch`）放进 Electron main（单线程事件循环，与 `FloorArbiter`、窗口管理、`webRequest` 共享主线程），是否会在大流量代理、慢速上游、或大目录 `copyfile` 基线/stat 扫描时阻塞 `FloorArbiter` 破坏 `<10 ms` 接管延迟？拆成 Electron `utilityProcess` 还是 Phase 1 就上极简 Rust `seatd` 更合理？此外，Node `fs.copyFileSync(..., COPYFILE_FICLONE)` 对符号链接、权限位、xattr、大目录递归排除回调的表现，与直接调 C `copyfile(3)` 相比有哪些隐藏坑？
2. **多窗穿玻璃接管、`FloorArbiter` 与 `webRequest` 异步 HOLD 的交叉竞态**：
   - 当座席处于 `AGENT` 态、一个 `webRequest.onBeforeRequest` 正在异步 `HOLD`（等待提交卡审批），此时人类突然点进该玻璃窗接管（`epoch++`），或者同时接管窗 A 后立刻点进窗 B，会触发哪些状态机死锁/悬空回调/事件错乱？例如：被 HOLD 的请求该继续等、立刻 cancel、还是随 `owner='HUMAN'` 自动放行？串行 CDP 队列如果被一个慢速 CDP 命令（或冻结中的页面）卡住，如何在 `<5 ms` 内保证人类接管不被队头阻塞？
3. **Phase 1 气闸与隔离的剩余安全盲区（红队视角）**：
   - 审视 H7–H12 与 `bench/m0/w1_3_airlock.js` 后，一个被提示注入的网页在 Electron 40（`sandbox:true` + `<-loopback>` + per-session `webRequest` + L4 闸门 + Mode 5）里，还有哪些**现实可行的绕过路径**？重点请看：
     - DNS 重绑定 / HTTP 代理下 `CONNECT` 目标伪造 / `Host` 头与 URL 不一致 / 域前置；
     - `WebRTC`（mDNS/ICE/TURN）、`WebTransport`、`<a ping>`、CSS/SVG/Prefetch/Speculation Rules、PDF/下载器、自定义协议 handler、`window.open` 新建窗口初始化前的窗口期竞态（TOCTOU）；
     - 污染态 `External Taint` 的传播边界（例如同站点多页、localStorage 跨标签、持久化 Service Worker 跨会话残留）与 `idempotency_key`/一次性批准令牌的重放/替换攻击。
4. **Pipeline B 增量 Diff 与受控 SPA 状态恢复的工程脆弱性**：
   - `HANDOFF_BACK` 放弃全量 `getFullAXTree` 改用加固版 Pipeline B（open Shadow DOM + 同源 iframe + 两级采样 + 环形 `MutationObserver`），在真实重型 Web 应用（Notion、Linear、Gmail、Google Docs、Figma、GitHub PR 评论区）里最容易在哪里失效？有没有比“手写 DOM 抓取器”更稳的替代（例如 CDP `DOMSnapshot.captureSnapshot`、`Accessibility.queryAXTree` 局部树、或只对脏子树拉 AX）？
5. **Cookie 移交（`SeatCookieStore`）、撤权与 `Network.getAllCookies` 退化风险**：
   - `w1_4.json` 证实 Electron 40 的 `session.cookies` 丢 `partitionKey`、`Storage.getCookies` 串读 `defaultSession`、`Target.getBrowserContexts` 报 `Not allowed`，迫使 Phase 1 依赖已 `@deprecated` 的 `Network.getAllCookies`。这一依赖在 Electron 41/42+ 升级时的真实断裂风险有多大？通过主进程启动 `--remote-debugging-pipe` 建 Browser 级 CDP 连接（从而合法调用 `Target.getBrowserContexts` + `Storage.getCookies(browserContextId)`）是否比 `webContents.debugger` 更稳，还是会引入额外安全面？另“快进式合并”在 OAuth refresh token 轮换、多标签并发写 Cookie 时是否有不可逆破坏用户主 Chrome 登录态的风险？
6. **Electron 多座席长期运行的内存池化与稳定性边界**：
   - `exp2.json` 揭示了内存 `Session` 不随 `webContents.close()` 回收、以及 `Memory.simulatePressureNotification('critical')` 全局刷 `gpu-process` 缓存两个问题。如果按 H5 采用“固定数量 `partition` 槽位池化复用（`seat-pool-0..N`）+ 关席时 `clearStorageData + clearCache + clearAuthCache`”，是否存在跨任务残留泄露（如 SW 注册未彻底注销、HTTP/2 连接池与 TLS Session Ticket 复用、HSTS/NEL 状态、V8 code cache、内存 `Blob` 引用）？是否有更干净的进程/分区回收设计？
7. **Phase 1（纯 TS/Electron）→ Phase 2（Rust `seatd` + `libkrun`）→ Phase 3（macOS VZ + Skydive）的抽象边界是否会过度设计或返工**：
   - 当前在 Phase 1 保留了 `SeatBackend`、`L4Gate`、`CheckpointRing`、MCP `Driven/Resident` 与 `desktop-vm` 扩展位。请审视：`packages/core` 的抽象切口有没有切歪（例如 `webRequest` 明文 L7 规则与 Phase 3 L4 字节扣留规则是否根本不该塞进同一个 `AirlockPolicy` 接口；`FloorArbiter` 的 Driven 语义与 Resident 黑盒仲裁是否有本质冲突；Phase 1 零原生 addon 是否真能撑到 M6，还是 M1 的物理鼠标拖拽/全局剪贴板监控就已经绕不开原生 addon）？
