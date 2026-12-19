# BatonPass：通用 Agent 座席 · 工程实现计划（v4 · 评审收口与 M1 实施版）

> 更新：2026-12-18 ｜ 项目正式定名：**BatonPass**（源自 Persona 5 换手；包域 `@batonpass/*`，应用目录 `apps/batonpass`，自定义协议 `batonpass://`，运行/临时目录 `.bp-*`）。  
> **v4 全面采纳外部工程评审（[PHASE_1_REVIEW.md](PHASE_1_REVIEW.md) 与 [phase-1-review-checks.md](m0/phase-1-review-checks.md)）的全部 P0 与 Q1–Q7 决策**：
> - **Phase 1（当前交付，8 周）**：在 macOS Apple Silicon 上交付**可验证、默认拒绝的 Web 协作闭环**（零 VM、零必须原生 UI addon 起步）。Week 1 北极星闭环：**Agent 填报价单 → 人类切入改金额 → 交还并显式确认增量 → Agent 保留改动并点击提交 → 可信审批卡拦截并经人类确认后源站恰收 1 条记录**，全程保证原前台 App 焦点、输入与宿主剪贴板不被干扰。
> - **运行时与安全重排**：Electron 40 已于 2026-07-01 EOL，仅留作 M0 历史对照；正式切至 **Electron 45.8.2（Chromium 156.0.8078.159 / 内置 Node 24.24.0 / libuv 1.52.1，已安装实测）**。**Day 1 即默认拒绝**联网、弹窗、下载、文件选择与外部协议，并将原 M3 提前至第 3–4 周，在接入任何外部站点前先把受控审批与出站围栏打牢。
> - **Phase 2 / Phase 3（暂缓，接口预留）**：Linux 极简 VM 座席（`libkrun` + `pg-guest`/`glassd`）与 macOS 26 VM 座席（`VZ` + `pg-vmhost` + ChatGPT/Skydive）。
>
> **证据与档案索引**：
> - 外部评审与新增复核：[PHASE_1_REVIEW.md](PHASE_1_REVIEW.md) · [phase-1-review-checks.md](m0/phase-1-review-checks.md)
> - M0 历史实测（Electron 40.10.3 基线）：[shell-m0-report.md](m0/shell-m0-report.md) · [airlock-cookies-report.md](m0/airlock-cookies-report.md) · [`bench/m0/`](../../bench/m0/)
> - 架构调研档案：[shell-arch](research/shell-arch.md) · [safety-state](research/safety-state.md) · [portability](research/portability.md) · [linux-seat](research/linux-seat.md) · [mac-seat](research/mac-seat.md) · [mac-seat-safety](research/mac-seat-safety.md)

---

## 0. 安全边界声明与 M0/评审核心红线

### 0.1 诚实安全边界声明（取代旧版所有夸大表述）

> **系统管理经授权的 Web 座席操作、网络请求和向客户端输出的数据。用户主机上其他进程、独立工具和服务端行为不在控制范围内。**

- 严禁在文档或 README 中出现“与 VM 等价”“仅差浏览器逃逸”“全局零泄露”“所有数据零落盘”等未经证实的宣称。
- 外部 Agent 自带的终端、联网与云端工具不经过 BatonPass 气闸；外部客户端应使用独立受限权限。
- 接管期间同步停止观察、取消订阅并丢弃晚到结果；恢复前只发送用户允许共享的字段，未授权画面整帧不发。

### 0.2 已锁定的 12 条 M0 与评审工程红线（v4 修订版）

以下红线结合本机 M0 实测（Electron 40.10.3 历史基线）与评审新增实测固化，升至 Electron 45.x 后每项均须在 M1/M3 重跑回归并按版本单独存证：

| 编号 | 风险与实测依据 | v4 强制工程红线 |
|---|---|---|
| **H1** | 顶层 preload 剪贴板守卫被 `iframe srcdoc` 绕过；仅测写覆盖未证防读取 | 剪贴板走 CDP 隔离世界 `Page.addScriptToEvaluateOnNewDocument(worldName)` + 权限全拒（读写均拒）；**须双向验证读、写、粘贴快捷键、子帧与切焦点**；默认拒绝宿主读写，**禁靠事后写回旧剪贴板补救**（防覆盖人类新复制内容） |
| **H2** | 覆膜 `WebContentsView` 默认 `backgroundThrottling:true` 在非激活面板下丢 DOM 输入 | 所有覆膜与活跃座席视图必设 `backgroundThrottling: false`；多窗经**单一主进程 IPC 入口 + 校验 `event.senderFrame`** 路由到唯一座席（禁 `ipcMain.once` 全局竞争） |
| **H3** | `FloorArbiter` 竞态、交还尾延迟（最大 441.67 ms，混合多项窗口操作尚不能单归因于 `blur()`）与 `<select>` 兼容 | 实现 5 态状态机（§1.2）：同步撤销写租约与观察权、递增 `epoch` 与 `globalFocusSeq`、**接管即取消旧 HOLD**；每次 `await` 前后校验 `seatInstanceId / epoch / docGen / globalFocusSeq`；`<select>` 走 native setter + `input/change`；交还必须经 `ackDelta` 才恢复写权 |
| **H4** | `capturePage` 首次 231 ms；LoD 1 负偏移裁剪本地页仅 1.11 ms、0 resize、120 fps（真实页待复测） | LoD 1 固定采用 live 视图负偏移裁剪并保持视图宽高恒定，严禁定时 `capturePage` |
| **H5** | 焦点仿真阻塞 `frozen`；临界内存压力 58 MiB 中 44.1 MiB 来自共享 `gpu-process`；同名内存 `Session` 复用会保留状态 | 冻结前必先关 `Emulation.setFocusEmulationEnabled(false)`；**默认不调用 `Memory.simulatePressureNotification('critical')`**；**池化窗口与并发名额，身份分区按任务新建（首版禁止跨任务复用 partition）**；无未保存草稿方可冷销毁，否则自动 Pin，超预算拒绝新建座席 |
| **H6** | `getFullAXTree()` 万节点页 303 ms / 9.3 MiB；原 `diffFormViewport` 在 4 组最小反例中错 3 组（删除/同名未改/同名首项改值）且读入 `password`/`hidden` | `HANDOFF_BACK` 走加固 Pipeline B：稳定控件身份（`framePath + formKey + domPath + kind + name + id`）、显式 `changed/deleted/added` 与 `coverage:'complete'\|'partial'`；**采集前先过滤敏感字段**（`password`/`hidden`/`autocomplete=cc-*` 等不进返回、快照与日志）；递归 open Shadow DOM/同源 iframe；不可判定时返回 `partial` 要求重看；全量 AX 仅 `observe(want:["ax"])` 按需拉 |
| **H7** | 不加 `proxyBypassRules:'<-loopback>'` 时 `127.0.0.1:7890`、`[::1]` 等绕过 L4 闸门 | 所有座席 `setProxy` 必带 `proxyBypassRules: '<-loopback>'`；L4 代理放独立 `utilityProcess`，按**每席独立可撤销令牌（`Proxy-Authorization`）**绑定，显式拒自身端口、环回、私网及 `198.18.0.0/15`；**子进程异常退出即停用出站，严禁退回直连** |
| **H8** | 新建 partition 继承宿主机 Clash `127.0.0.1:7890`；仅 `mode:'direct'` + `--host-resolver-rules` 仍漏裸 IP（实测 `200`） | **Day 1 默认拒绝**：`defaultSession` 与非座席 session 必挂 fail-closed `webRequest`（**仅放行 `batonpass://`，去掉泛 `file://`**）；座席须先配代理与 `webRequest`、确认策略就绪后再创建视图；`setWindowOpenHandler`、下载、文件选择与外部协议默认拒绝；`--ignore-certificate-errors` 不进产品 |
| **H9** | SW 走 `session.webRequest` 但 `webContentsId` 为空，页面级 CDP `Fetch` 漏检；`getBlobData` 一次分配整个 Buffer；启发式放行与 SimHash 审批不成立 | 按 partition 注册唯一 `webRequest` 分发器，`async (d,cb)` 全包 `try/finally` + 超时 fail-closed；限制请求体早于分配（不信任来源且无法预限大小时不在 main 全量读）；**禁止启发式（时间/熵/体积/`operationName`）自动放行未知写，删除 SimHash 与 60 s 通用重做许可**；每笔审批绑定单事务与精确业务字段，单完成入口原子消费 |
| **H10** | Dedicated Worker WS（`webContentsId:4`）绕过主世界 WS 垫片；Chromium 含 `WebSocketStream`/`WebTransport`/未补丁同步空 iframe | 不把主世界 WS 垫片当安全边界；污染态覆盖**存量连接**（停旧租约、断旧隧道与连接）与派生数据；未验证实时通道默认关闭；`webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')` 须配 U5 实包收发验证 |
| **H11** | `session.cookies.set` 静默丢 `partitionKey`；`Storage.getCookies` 串读 `defaultSession`；`Network.getAllCookies` 虽在 Electron 41/42/45 仍有声明但已 `@deprecated`；主 Chrome 哈希比较非原子且受刷新令牌轮换破坏（RFC 9700 §4.14） | **首版采用座席内独立登录 + 经审阅链接/草稿移交，关闭主 Chrome profile 自动写回与共享认证状态**；不为迁移开 Browser 级调试管道；保留窄适配器 `SeatCookieStore`（无面向业务层的 `exportAll`），每次升级验证分区与 CHIPS，不符即禁用迁移；撤权只撤本地能力并分项报告清理结果（存储/连接/任务数据），绝不调服务端登出 |
| **H12** | V4 Mode 5 仅证明 12 个指定标记不含 `Electron` 字样，不能证明站点可登录性或安全性 | **降级为可选兼容性实验**，不作安全或身份承诺；保留最小兼容性配置，严格风控站点由用户在座席或真浏览器自行处理 |

---

## 1. Phase 1 架构与核心设计（BatonPass）

### 1.1 进程拓扑与模块职责（Q1 裁决落地）

```mermaid
flowchart TB
  AGENT["外部 MCP Agent（Claude Code / Codex / 自定义）"]
  BRIDGE["mcp-stdio-bridge（Agent 按官方 stdio 规范拉起）<br/>带 Bearer token 经本地 UDS JSON-RPC 访问运行中应用"]

  subgraph APP["apps/batonpass：Electron 45.x 主应用"]
    subgraph MAIN["Main Process（仅窗口、权限、仲裁、单监听器、有界决策）"]
      IPC["鉴权本地 UDS 服务端 + 校验 senderFrame 的单 IPC 分发器"]
      FA["FloorArbiter（5 态状态机 + epoch / globalFocusSeq / docGen）"]
      SF["SeatFactory（每任务新内存分区：先挂护栏与策略就绪，再建视图）"]
      AM["ApprovalManager（单完成入口事务锁 + 精确业务字段核对）"]
      UI["玻璃窗 ×N（panel + showInactive + focusable:false）<br/>batonpass:// 受控 UI · 覆膜 · 可信审批卡 · 手动[接管]/[交还]"]
      WS["Web 座席 ×N（WebContentsView + 内存 partition + 进程内 CDP）<br/>隔离世界剪贴板守卫 · Pipeline B 脱敏 Diff"]
    end
    subgraph WORKER["Electron utilityProcess（独立进程，异常退出即停用出站）"]
      L4["l4-gate-worker（HTTP/CONNECT 代理）<br/>每席 Proxy-Authorization 令牌 · 拒自身端口/环回/私网/198.18.0.0/15"]
    end
    FSHELPER["按需文件克隆辅助（M4：极薄原生 macOS clonefile 辅助程序，限独占目录）"]
  end

  AGENT <-->|"MCP stdio"| BRIDGE
  BRIDGE <-->|"UDS JSON-RPC + Bearer"| IPC
  IPC --> FA
  FA --> SF --> WS
  FA --> UI
  WS -->|"webRequest（单分发器）"| AM
  WS -->|"setProxy(fixed_servers + <-loopback> + 席令牌)"| L4
  AM -->|"可信审批卡（batonpass:// 主 frame）"| UI
  MAIN -.->|"M4 按需触发"| FSHELPER
```

**关键架构决定**：
1. **Electron 45.x 升级**：锁定 `electron@^45`（实测已装版本与 Chromium 版本见 §1.5）。
2. **三类负载隔离（Q1）**：
   - `Main`：仅做窗口/焦点、权限裁决、`FloorArbiter`、每 Session 每类事件唯一监听器及有界事务决策；严禁在主线程做重型目录扫描、大请求体全量分配或无界解析。
   - `utilityProcess`（`l4-gate-worker`）：承载 L4 HTTP/CONNECT 代理、连接配额、背压与断连；子进程崩溃或失联时立刻阻断座席出站，**绝不退回直连**。
   - 文件克隆（M4）：Codex 实测系统 Node 24.8.0 与 Electron 40 内置 Node 24.15.0（libuv 1.51.0）下 `fs.copyFileSync(..., COPYFILE_FICLONE_FORCE)` 均报 `ENOSYS`，普通 `COPYFILE_FICLONE` 退回复制且解引用符号链接、丢失 xattr；而原生 `clonefile(2)` 返回 0 并保留 0640 权限与 xattr。因此 M4 采用**极薄原生 macOS `clonefile` 辅助程序 + 按需 worker**（无原生克隆平台提供限额异步复制，超额关闭并告知用户），首版仅接管应用独占测试目录的普通文件，**关闭 `.git` 自动恢复**。
3. **MCP 传输方向修正（Q7）**：遵循官方 MCP stdio 规范——外部 Agent 启动 `@batonpass/core` 提供的轻量 `mcp-stdio-bridge`，桥接进程通过带 Bearer token 的本地 UDS JSON-RPC 连接到正在运行的 BatonPass 实例，每次调用校验主体、座席归属与能力档。若后续开放本地 HTTP，另须校验 `Origin`、`Host` 与会话归属。

### 1.2 升级版 `FloorArbiter` 状态机与并发契约（Q2）

```mermaid
stateDiagram-v2
    [*] --> Agent
    Agent --> TakingOver: 收到可信人类输入（同步撤销写租约与观察权、epoch++、取消旧 HOLD）
    TakingOver --> Human: 覆膜摘除、焦点与输入状态确认完成
    TakingOver --> Paused: 超时、目标失效、冻结或 CDP 断开（保留覆膜）
    Human --> Paused: 焦点切往另一座席窗（先撤本窗焦点资格，保持暂停）
    Human --> Reconciling: 显式交还（固定 deltaVersion、生成脱敏 Diff）
    Paused --> Reconciling: 人类显式恢复
    Reconciling --> Agent: Agent 显式调用 floor.ack_delta(deltaVersion)
    Reconciling --> Paused: 冲突、覆盖不全或上下文失效
    Reconciling --> TakingOver: 人类再次输入
```

- **同步撤销资格**：收到可信人类输入（覆膜经校验 `senderFrame` 的单一主进程 IPC，或手动 `[接管]` 按钮）时，主线程**同步**递增 `epoch` 和 `globalFocusSeq`，立刻撤销写租约、停止观察并取消所有仍在 HOLD 的旧审批事务（仅保留脱敏意图；切换焦点绝不等于同意外发）。该步不等待 CDP、网络或文件 I/O。
- **异步复核与现场确认**：每个异步续步均核对 `(seatId, seatInstanceId, epoch, docGen)`，涉及焦点另核对 `globalFocusSeq`；已发出的 CDP 命令可能仍在渲染器生效，单席 CDP 队列串行化派发并记录按下/释放状态；超时或断连时进入 `Paused` 并保留覆膜，绝不盲目补点或在新目标重放。
- **交还必须显式确认**：`Human → Reconciling` 计算并锁定 `deltaVersion`；**在 Agent 调用 `floor.ack_delta(seatId, deltaVersion)` 之前，即使拿到新 `epoch` 或调了 `floor.status`，所有 `act` 一律拒绝**。
- **分开报告延迟指标**：主进程收到事件到旧权限失效目标 `<5 ms`；正常可响应页面首击重放目标 `p95 <10 ms`；单独报告混合耗时、DOM 生效、交还到可继续写、超时率与暂停率（严禁剔除超时样本）。

### 1.3 可信审批与事务契约（Q3）

- **单完成入口事务锁（`ApprovalManager`）**：每条待审请求对应唯一 `ApprovalTransaction`，其终态入口唯一——`approved` / `rejected` / `timeout` / `cancelled`（接管、关窗、导航、撤权、异常）仅一者胜出，胜出后立即清理定时器与监听器，迟到批准一律作废。
- **精确业务内容绑定（禁用 SimHash）**：事务绑定 `{txId, principal, seatId, seatInstanceId, epoch, docGen, policyVersion, target, businessFields, expiresAt}`。可信审批卡由 `batonpass://` 主 frame 渲染，展示精确目标与业务字段（客户、品项、金额、备注/收件人/附件等），只接受受信窗口主 frame 触发（不以 `isTrusted` 证明人在场）。放行前原子核对并消费，字段变化必须重审。
- **区分批准、发出与成功**：同一主体与座席内，幂等键相同且动作内容完全一致返回原状态，**内容不同直接拒绝**；放行后无回执记 `unknown`，阻止自动重发，要求查证结果。
- **禁止启发式自动放行**：未知写入、未知域导航、混合批量操作、未验证持久查询均不自动放行；时间/熵/体积/`operationName` 仅作审计提示，不赋予写权。

### 1.4 表单 Diff 与隐私采集契约（Q4）

- **修复全部 4 组原型反例**（见 `m0/phase-1-review-checks.md` §B）：
  - 放弃 `id || name || index` 与单向遍历；采用稳定控件身份键（`framePath + formKey + domPath + kind + name + id`）；
  - 显式输出 `changed[]`、`deleted[]`、`added[]` 与 `coverage: 'complete' | 'partial'`，确保正常改值=1、删除唯一字段=1、同名未改=0、同名首项改值=1。
- **采集前置脱敏**：在页面采集函数内部先按白名单过滤，直接排除 `password`、`hidden`、`autocomplete=cc-*`、令牌、验证码及敏感存储，使其**永不进入返回结构、MCP、快照或日志**。
- **可判定性**：同源 iframe 与 open Shadow DOM 按预算递归；遇到溢出、导航、虚拟列表或 Canvas 等不可判定区域时标记 `coverage: 'partial'`，要求 Agent 重新观察或人类确认。

### 1.5 仓库结构与实测依赖版本

```text
batonpass-monorepo/
├── package.json                    # npm workspaces: ["packages/*", "apps/*"]
├── tsconfig.base.json              # NodeNext / ES2022 strict
├── .gitignore                      # 排除 node_modules/、dist/、.bp-*、*.log
├── packages/
│   ├── protocol/                   # @batonpass/protocol：SeatState、FloorSnapshot、HumanDelta、ApprovalTransaction、MCP M1 类型
│   ├── policy/                     # @batonpass/policy：默认拒绝规则、受控站点策略与精确业务字段校验
│   └── core/                       # @batonpass/core：FloorArbiter、form-diff、ApprovalManager、l4-gate-worker、mcp-server、mcp-stdio-bridge
├── apps/
│   └── batonpass/                  # @batonpass/app：Electron 45.x 玻璃壳、SeatFactory、batonpass:// UI、可信审批卡、Week 1 报价单闭环演示
├── bench/m0/                       # M0 历史基线（Electron 40.10.3 对照）
└── docs/engineering/               # 计划 v4、Codex 评审、M0 报告、Phase 2/3 调研档案
```

- **已锁定并实测安装的 M1 依赖版本**（`package.json` + `package-lock.json`）：
  - `electron`: **`45.8.2`**（Chromium **`156.0.8078.159`**，内置 Node **`24.24.0`**，libuv **`1.52.1`**，二进制位于 `node_modules/electron/dist/Electron.app/Contents/MacOS/Electron`）
  - `typescript`: `5.9.3` · `tsx`: `4.23.16` · `zod`: `3.25.76` · `@modelcontextprotocol/sdk`: `1.32.3` · `@types/node`: `24.19.5`
  - 注：Electron 45 移除自动 postinstall 下载，已显式运行 `node node_modules/electron/install.js` 下载并核验 arm64 二进制；CI/新环境拉仓后需执行 `npx install-electron`（或 `node node_modules/electron/install.js`）。

---

## 2. 资源预算与性能口径（v4 校准版）

吸收 Codex §2 对 M0 历史数据的校准意见（不再把历史本地样本外推为绝对硬承诺，拆分进程新增开销）：

| 指标 | M0 历史基线（Electron 40.10.3）【实测】 | v4 / M1 口径与校准说明 |
|---|---|---|
| 空闲常驻（壳 + 1 空玻璃窗） | 105 MiB（`phys_footprint`） | 升级 Electron 45.x + 独立 `utilityProcess`（预计 +25–45 MiB【推测】）后须在 M1 重测基线 |
| 3 活跃真实站点（Wiki+GitHub+HN） | 476.7 MiB（1×LoD2+2×LoD1）/ 518.1 MiB（3×LoD2） | 若预算取 500 MB（476.84 MiB）已无余量，且未含正式 UI 与独立代理；M2 按实际并发上限与按需冻结控制 |
| 穿玻璃接管延迟 | 模拟发出→CDP 重放中位 4.77 ms（max 8.40 ms）；含旧动作收敛+DOM 确认 4/10 轮 33.8–38.6 ms | 分开报：① 收到事件→旧权限失效（目标 `<5 ms`）；② 可响应页首击重放（目标 `p95 <10 ms`）；③ DOM 生效与超时/暂停率 |
| 交还 Diff（万节点页） | Pipeline B 中位 3.47 ms、末轮摘要 0.80 KiB（不含基线/脱敏/IPC） | M1 实测包含脱敏、跨帧与 MCP 回传的端到端交还耗时 |
| 磁盘估算（Phase 1） | 约 275 MB【估算】 | 待正式打包 Electron 45.x 后实测 |
| 文件克隆（M4） | 原生 `clonefile` 单文件实测成功（保留 0640/xattr）；Node `COPYFILE_FICLONE_FORCE` 实测 `ENOSYS` | M4 使用原生 `clonefile` 辅助程序，20 文件恢复耗时待原生实现后重测 |

---

## 3. 调整后 8 周排期与验收矩阵（采纳 Codex §4）

按“首次启用风险能力的时间”分配验证，**未通过门控的能力保持关闭**；原 M3 提前至第 3–4 周，在接入任何真实外部站点之前打通默认拒绝与可信审批。

### 3.1 8 周实施节奏

| 周次 | 里程碑与核心交付 | 门控与降级预案 |
|---|---|---|
| **W1–W2** | **M1 受控报价单垂直闭环**：升至 Electron 45.x；建 `@batonpass/{protocol,policy,core}` 与 `apps/batonpass`；Day 1 默认拒绝（`batonpass://`、禁泛 `file://`、禁弹窗/下载/外部协议）；独立 `utilityProcess` L4 代理（每席令牌）；`FloorArbiter` 5 态状态机 + 接管停观察 + 取消旧 HOLD + `ack_delta`；修复版 `form-diff`（4 反例 + 采集前置脱敏）；`ApprovalManager` 单完成入口；官方方向 MCP `stdio` 桥接；受控报价单闭环演示（含手动 `[接管]/[交还]` 兜底）；真人验证 U1–U3；U7 默认拒绝 | 未通过时只保留本地受控演示与显式按钮接管；**绝不接入外部网页** |
| **W3–W4** | **提前 M3（气闸与可信审批加固）**：单受控站点 + 模拟写入 + 可信审批卡 + 接管/批准/超时/关窗交错压测 + 断线与迟到事件；完成 U5（HTTPS 环回 `CONNECT`、WebRTC 实包收发、流式/大 Blob 预限）与 U7 正向受控弹窗；收紧污染态存量连接断开；完成双向剪贴板测试（读/写/粘贴/子帧/切焦点）后方开放限定站点 | 未验证的通道或站点保持关闭，仅允许生成草稿 |
| **W5–W6** | **M2 精简版 + M4 独占目录时光机**：双窗/多窗 A→B→A 快速切换与焦点隔离；U4（无 `parkingWin` 冻结隔离验证）；真实站点与 24h 长稳内存观测（按任务新建分区、默认不触发临界压力、验证无未保存状态才冷销毁）；M4 原生 `clonefile` 辅助程序（仅限应用独占目录普通文件、恢复预览、中断续恢、可撤销、禁 `.git` 自动恢复）；U6 仅合成身份验证 | 内存超限时降并发、禁自动冷销毁；文件功能退到仅预览；账号迁移仅保留独立登录与链接/草稿移交 |
| **W7–W8** | **M6 回归、加固与发布**：Electron fuses、正式打包签名与安装体积实测、静态路径与安全扫描（清除个人路径、锁定依赖与断言退出码）、完整文档与示例 Agent、用户试用（若用于交互对比，同任务同安全策略下对比显式按钮接管与玻璃直接接管） | 未达安全门控仅交付内部原型；多站点、主 Chrome Cookie 写回、跨平台适配与 VM 分开排期 |

### 3.2 强制验收矩阵（Codex §4 新增 6 项 + 北极星指标）

- **首周北极星产品指标**：**“人类纠正后，Agent 第一次有效写入是否保留纠正”**（报价单 `10000 → 8800 → 批准提交 → 源站恰收 1 条 8800`），同步观测恢复时间、误拦次数、重复提交与宿主零干扰。

| 验收场景 | 可判定的通过条件 |
|---|---|
| **A1 多窗切换与异常中断**（A→B→A 快速切窗，叠加 Agent 按键/拖拽/导航/冻结/CDP 断开） | 最多 1 窗可接收人类输入；撤销点后旧代际新增派发为 0，已发动作逐个记账；无双击、卡键、宿主输入或剪贴板被覆盖 |
| **A2 审批与接管交错**（HOLD 与批准、超时、关窗、接管交错，或批准后变更收件人/金额） | 回调只完成一次，无悬挂事务；未获有效批准的写入在源站为 0；单次批准恰有 1 条业务记录；结果未知时记 `unknown` 不重试 |
| **A3 接管期隐私与代际隔离**（人类输入敏感标记，期间并发观察、缩略图、交还与恢复） | 客户端响应、队列、日志与快照均无未授权标记；新任务无法读取旧任务状态；迟到请求不跨代际返回 |
| **A4 Diff 正确性**（同名字段、删除、首击修改、虚拟列表、中文组词、组件重挂载） | 对照真值逐项验证；关键修改被保留或显式返回 `partial` 要求重看；静默漏报与自动覆写均为 0 |
| **A5 文件恢复韧性（M4）**（恢复中断、空间耗尽、外部并发改写、符号链接、删后重建、淘汰固定档） | 恢复与撤销后比对完整清单、内容与约定元数据；工作区外变更为 0；冲突原件可取回；重启可继续恢复或撤销 |
| **A6 压测与透明口径**（1 席/3 席叠加网络负载、目录扫描与慢页面） | 自动化负载 ≥1,000 次，另独立记录真人物理鼠键/IME 样本；公布分母、p50/p95/p99、失败率与超时率，不以零次观测外推绝对保证 |

### 3.3 异常回退顺序（强制约定）

发生运行时异常或安全违例时，必须按以下固定顺序回退：
1. 立即停止新 Agent 动作派发与座席出站；
2. 撤销全部待批准事务并封存最小审计状态；
3. 按故障范围降级禁用迁移、恢复或自动接管，保留草稿转交人工处理；
4. **严禁回退到旧版 EOL 运行时、无代理直连或自动重发**；已发生的云端写入单独人工核对（本地文件恢复无法撤回外发）。

---

## 4. Phase 2 / Phase 3 扩展位与接口预留（暂缓实施）

Phase 1 保持纯 TypeScript 轻量架构，仅预留清晰边界（遵循 Q7 不混同语义）：
- **共同层**：座席标识、实例代际（`seatInstanceId` / `epoch`）、能力声明、审计事件与事务记录。
- **明确拆开的语义**：Driven 本地仲裁 vs Resident 黑盒能力声明（冻结 VM 不能直接等同成功交权）；Web L7 业务审批 vs L4 连接准入；旧授权与幂等记录**永不随检查点倒带**。
- **Phase 2（Linux VM 座席）**：见 [linux-seat.md](research/linux-seat.md) 与 [portability.md](research/portability.md)（Rust `seatd` + `libkrun` HVF/KVM + Debian slim/erofs + 无网卡 vsock 代理 + `Xvnc`/`glassd` LZ4 无损帧）。
- **Phase 3（macOS 26 VM + ChatGPT/Skydive）**：见 [mac-seat.md](research/mac-seat.md) 与 [mac-seat-safety.md](research/mac-seat-safety.md)（`pg-vmhost` VZ macOS guest + `VZFileHandleNetworkDeviceAttachment` 用户态 TCP/IP 栈 + `pg-mac-helper` CGEventTap 归因与注入过滤；需外置盘或 ≥60 GB 磁盘，EULA 限 2 个 macOS VM）。
