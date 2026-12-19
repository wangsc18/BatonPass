# M0 实测报告：穿玻璃接管 · 多窗口 LoD 与冻结 · DOM/AX 增量 Diff · Phase 1 汇总

> 作者：`shell-arch`（swarm）· 2026-12-18（经 `linux-seat` #23 独立复核后修订）  
> 环境：macOS 26.6.2 (25G83, Apple Silicon M1 Pro, 16 GB RAM) · Electron **40.10.3**（Chromium **144.0.7559.236**，Node **24.15.0**）  
> 内存口径：`/usr/bin/footprint -f bytes --noCategories` 统计整棵 Electron 进程树的 `phys_footprint`（排除采样辅助进程 `ps`/`footprint` 本身）  
> 复现脚本：[`bench/m0/shell/`](../../../bench/m0/shell/)（入口 [`run.mjs`](../../../bench/m0/shell/run.mjs)，零外部依赖，临时 `userData` 目录退出自清理）；原始 JSON 输出：[`bench/m0/shell/results/`](../../../bench/m0/shell/results/)

---

## 0. 一页结论与 4 个关键工程发现

三项前端核心 M0 实测全部通过，叠加 Coordinator 已完成的 V1/V1c/V2/P2/V5 验证，**Phase 1 宿主机玻璃壳与 Web 座席的交互、性能、内存与焦点边界全部闭环**。同时挖出 **4 个不实测必踩的工程坑**：

| # | 实测结论 / 踩坑 | 实测证据 | Phase 1 硬规范 |
| :--- | :--- | :--- | :--- |
| **1** | **覆膜 `WebContentsView` 默认 `backgroundThrottling: true` 会在非激活面板下静默丢弃 DOM 输入** | `type:'panel', focusable:false` 下，覆膜视图虽在主进程触发了 `input-event`（`mouseDown`），但 `backgroundThrottling: true` 时渲染器 DOM 收到 **0 个** `pointerdown`/`mousedown`；设为 `backgroundThrottling: false` 后 100% 稳定到达（IPC 中位 **0.45 ms**） | 所有覆膜与活跃座席 `WebContentsView` 一律设 `backgroundThrottling: false`；可选在主进程 `input-event` 同步兜底 |
| **2** | **`Emulation.setFocusEmulationEnabled(true)` 会让 `Page.setWebLifecycleState('frozen')` 静默失效** | 开启焦点仿真（AGENT 态默认）时调 `frozen` 虽返回 `ok: true`，但 `freeze` 事件为 **0**、3 s 内 `setInterval`/`rAF` 照常跑了 **132 / 795 次**；先调 `setFocusEmulationEnabled(false)` 后，`frozen` 真正生效（`frozenEvents: 2`、冻结期间 `timer/rAF` 停转） | LoD0 冻结前必须先关 `Emulation.setFocusEmulationEnabled(false)`，解冻恢复后再重新打开 |
| **3** | **单纯 `frozen` 只省 GPU/缓存约 17–19 MiB，要真正省内存必须“两级 LoD0”** | 2 个真实站点座席（GitHub + HN）从 LoD1 切 LoD0：仅 `frozen` 省 **16.5 MiB**；`GC + critical pressure + frozen` 省 **58.0 MiB**（唤醒 **9–10 ms**，SPA 活态全保留，但压出的主要是共享 GPU 缓存）；`snapshot + webContents.close()`（保留内存 `partition`）省 **208.0 MiB**（100% 回收渲染器 + GPU 份额，恢复 **0.9–1.5 s**） | LoD0 采用两级回收：**热冻结**（0–5 min，先关焦点仿真 + `frozen` + 限频 GC/压力，省 ~25–30 MiB/席、10 ms 唤醒）→ **冷销毁**（>5 min 或超预算，关视图保 partition，省 ~80–105 MiB/席、0.1–1.5 s 重载；有未落盘活态 SPA 标记为 Pin 豁免） |
| **4** | **`Accessibility.getFullAXTree()` 在中大页面必超 50 ms `HANDOFF_BACK` 预算** | `getFullAXTree` 耗时与 AX 节点数线性增长（约 **12.5 ms / 1,000 AX 节点**）：GitHub（2,728 AX 节点）已达 **38.5 ms / p95 45.2 ms**（1.32 MiB JSON）；2,500 DOM 密表页达 **74.0 ms**；10,000 DOM 页达 **303.1 ms / 9.3 MiB**。改用 **表单/ARIA/视口文本提取 + 接管期 `MutationObserver`** 后，10,000 DOM 页也仅 **3.47 ms（p95 6.07 ms，0.80 KiB）** | `HANDOFF_BACK` 同步路径严禁调 `getFullAXTree()`，一律走加固后的 **Pipeline B（<5 ms，补齐 Shadow DOM / iframe / 环形缓冲 / 分层采样）**；全量 AX 树只在 Agent 显式调 `observe(want:["ax"])` 时按需拉取 |

---

## 1. 实验 1：穿玻璃接管端到端链路（`exp1_takeover.js`）

### 1.1 测试设计

- 窗口结构：`BrowserWindow({ type:'panel', frame:false, transparent:true, vibrancy:'hud', focusable:false })` + `showInactive()`；内容区先挂 `seatView`（独立内存分区 `partition:'seat-takeover'`、`disableDialogs:true`、`backgroundThrottling:false`），上方同位置叠挂透明覆膜 `membraneView`（默认分区、`setBackgroundColor('#00000000')`、`preload: membrane-preload.js`、`backgroundThrottling:false`）。
- 进程布局实测：`--process-per-site` 下玻璃外框与覆膜共享同一渲染进程（`glassPid === membranePid = 57103`），座席处于独立渲染进程（`seatPid = 57104`）。
- 每轮实验（共 **10 轮**，偶数轮点按钮 `#btn`，奇数轮点输入框 `#q` 并紧接键入字符）：
  1. 在 `AGENT_ACTIVE (epoch = k)` 下先验证 Agent 正常点击 `#agent-btn` 成功；
  2. 同时发起 **4 个旧 epoch 动作**（1 个在途多步点击 + 3 个排队点击，全部绑定 `epoch = k`）；
  3. 向 `membraneView` 注入点击事件模拟人类点进玻璃，触发 `pointerdown → IPC → FloorArbiter`：
     - `epoch++`、`owner = 'HUMAN'`，同步以 `FloorPreemptedError` 拒绝全部在途/排队旧动作；
     - `membraneView.setVisible(false)` 摘覆膜；
     - `win.setFocusable(true); win.focus(); seatView.webContents.focus();` 切为 key 窗并聚焦子视图；
     - CDP `Input.dispatchMouseEvent` 重放人类首击；
  4. 核验首击生效（按钮计数 +1 / 输入框获焦且后续键入上屏）、旧 epoch 动作 0 泄露、`lsappinfo front` 未变；
  5. 执行 `HANDOFF_BACK`（恢复覆膜、`setFocusable(false)`、`win.blur()`、`epoch++`、重新确保 `Emulation.setFocusEmulationEnabled(true)`），核验窗口失焦、前台未变且 Agent 在新 epoch 恢复操作。

### 1.2 实测结果（N = 10 轮，[`results/exp1.json`](../../../bench/m0/shell/results/exp1.json)）

#### 正确性断言（全部 100% 通过）

| 断言项 | 结果 | 详情 |
| :--- | :--- | :--- |
| 首击生效（零“死首击”） | **10 / 10 ✅** | 5/5 按钮点击 `isTrusted: true`；5/5 输入框获焦且后续经 `sendInputEvent` 注入的按键全部进入 `#q` |
| 在途/排队旧 epoch 拒绝 | **40 / 40 ✅** | 全部抛出 `FloorPreemptedError`，抢占后 Agent 漏点击数为 **0** |
| 接管态窗口与座席聚焦 | **10 / 10 ✅** | `win.isFocused() === true` 且 `seatView.webContents.isFocused() === true` |
| 原前台 App 零抢占 | **10 / 10 ✅** | 每轮接管态与交还态 `lsappinfo front` 始终为 `Antigravity`（0 次违例） |
| 交还态失焦与 Agent 恢复 | **10 / 10 ✅** | 交还后 `win.isFocused() === false`，新 epoch 下 Agent 点击 10/10 恢复成功 |

#### 端到端延迟拆解（单位：ms）

| 阶段 | min | **median** | p95 / max | mean | 说明 |
| :--- | ---: | ---: | ---: | ---: | :--- |
| 1. `send_to_main`（覆膜 DOM → preload IPC → main） | 0.38 | **0.45** | 0.69 | 0.49 | 极低，IPC 本身不是瓶颈 |
| 2. `preempt`（`epoch++` + 同步拒 4 个旧动作） | 0.02 | **0.03** | 0.09 | 0.04 | 远低于 `<5 ms` 仲裁预算 |
| 3. `unmembrane`（`membraneView.setVisible(false)`） | 0.11 | **0.14** | 0.18 | 0.14 | 裸微基准对比：`setVisible(false)` 中位 **0.02 ms** vs `removeChildView` 中位 **0.10 ms** |
| 4. `focus`（`setFocusable(true)` + `win.focus()` + `seat.focus()`） | 1.59 | **2.13** | 5.36 | 2.85 | 主要开销在 AppKit 切 key window |
| 5. `cdp_replay`（CDP `mousePressed` + `mouseReleased`） | 0.66 | **2.14** | 2.89 | 2.00 | 含进程内 debugger 往返 |
| **主进程入口 → 首击重放完成 (`main_to_replay`)** | 2.62 | **4.37** | 7.71 | 5.03 | — |
| **全链路端到端 (`e2e_send_to_replay`)** | 3.06 | **4.77** | 8.40 | 5.52 | **中位 4.77 ms，达成 `<5 ms` 目标** |
| 对照：主进程 `input-event` 直截（N=5，零 IPC） | 4.05 | **4.87** | 8.37 | 5.60 | 与 IPC 路径几乎一致（IPC 仅 0.45 ms） |
| 交还窗口切换（`handoff_window` + `cdp_focus_emu`） | 5.11 | **10.35** | **441.67** | 53.70 | 见下方尾延迟说明 |

### 1.3 发现的边界、脚本竞态与 Phase 1 硬规范

1. **必须给 `membraneView` 设 `backgroundThrottling: false`**（坑 #1）：未设时在非激活面板下渲染器 DOM 收不到点击事件，必须显式关闭节流。
2. **复核暴露的 `FloorArbiter` 竞态与状态清洗未覆盖**：
   - 在 `exp1.json` 中第 4/5/7/9 轮的 `e2e_with_dom_confirm_ms` 跳到 **33.8–38.6 ms**（比 `e2e_send_to_replay_ms` 多出 ~28–30 ms）。根因在 `exp1_takeover.js:159-174`：在途动作 `agentClick` 的 `await cdp('Input.dispatchMouseEvent', {type:'mouseMoved'})` 尚未返回时发生抢占，返回后**未复查 epoch** 又进了 25 ms 的 `setTimeout`，导致 `Promise.allSettled(stalePromises)` 多等 25 ms 才拒绝。
   - 同时因为 `mousePressed` 尚未发出，10 轮中 `agentButtonDown` 从未为 `true`，**按下/拖拽中途的状态清洗路径（补发 `mouseReleased` / `Escape` / 清修饰键）本次未实际触发**。
   - **Phase 1 硬规范**：生产 `FloorArbiter` 必须在**每一次 `await` 前后均校验 `epoch`**，并用单席串行队列/互斥锁串行化 CDP 输入派发，杜绝在途 `mousePressed` 晚于状态清洗落地；M1 补专门的“按下中/拖拽中抢占清洗”自动化用例。
3. **`HANDOFF_BACK` 的偶发 433 ms 尾延迟**：拆解显示 `handoff_window`（`setVisible(true) + setFocusable(false) + win.blur()`）中位仅 **6.21 ms**，但在第 2 轮出现一次 **433.21 ms** 尖峰（两次独立运行中出现频率约 10%–20%），根因是 `win.blur()` 触发 AppKit WindowServer 同步等待。**对策**：M1 验证仅调 `setFocusable(false)` 不调 `win.blur()` 是否已自动 resign key，并避免让失焦调用阻塞 Agent 恢复。
4. **测试边界与未测面诚实说明**：
   - **输入注入方式**：覆膜点击与接管后键入均用 `webContents.sendInputEvent` 模拟，其中 `seatView.webContents.sendInputEvent` 绕过了 AppKit key-window 键盘路由；真实物理鼠标与物理键盘（含原生中文 IME）需在 M1 手工实测。
   - **点击并拖拽接管**：macOS Cocoa 下物理 `mouseDown` 落在 `membraneView` 后，AppKit 会将本次按下周期的 `mouseDragged/mouseUp` 继续路由给原 `NSView`，M1 需实测覆膜是维持到 `pointerup` 再隐藏并转发拖拽，还是仅对单击立即摘膜。
   - **重放事件类型**：本脚本重放硬编码了左键单击（`button:'left', clickCount:1`）；M1 需完整透传 `button`（右/中键）、`clickCount`（双/三击）、修饰键（`Cmd/Shift/Alt+Click`）以及 `wheel` 滚轮接管。
   - **多玻璃窗焦点切换**：本实验只开 1 个玻璃窗；M1 需明确并实测“接管窗 A 后直接点进窗 B”时自动触发窗 A `HANDOFF_BACK`（全局最多 1 个玻璃窗处于 `HUMAN_TAKEOVER` / `focusable:true`）。

---

## 2. 实验 2：多窗口 LoD 与冻结内存（`exp2_lod_freeze.js`）

### 2.1 测试设计

- 启动加 `--process-per-site`，先开 **3 个空玻璃窗** 采样基线；再在 3 个独立内存 `partition` 下加载 3 个座席：
  - **本地可控 SPA 组**（`seat-app.html`，每席 ~2,000 DOM 节点 + 16 MiB 常驻 TypedArray + 2D Canvas 动画 + 50 ms `setInterval` + 120 fps `rAF` + 内存 Cookie）；
  - **真实站点组**（席 1：`en.wikipedia.org/wiki/Macintosh`；席 2：`github.com/electron/electron`；席 3：`news.ycombinator.com`）。
- 依次测量：**3×LoD2**（`900×700` 窗 / `892×662` 视图）→ **1×LoD2 + 2×LoD1**（席 2/3 窗缩至 `320×110`，视图用负偏移 `{x:-310, y:-315, width:892, height:662}` 裁剪）→ 席 2/3 切 **LoD0** 的三种回收策略与恢复耗时。

### 2.2 实测结果（[`results/exp2.json`](../../../bench/m0/shell/results/exp2.json)）

#### 进程共享与 LoD1 不变量

- **渲染进程共享**：两组实验 3 个玻璃外框全部复用 **1 个**共享 UI 渲染进程（`22.3–22.5 MiB`），3 个座席严格隔离在 **3 个**独立渲染进程（`uniqueGlassRenderers: 1, uniqueSeatRenderers: 3`）。
- **LoD1 负偏移裁剪**：切换耗时 **0.47–1.36 ms**；保持视图宽高恒定（`892×662`）时 **`resizes: 0`**（若 LoD2 与 LoD1 视图尺寸写不同值则会触发 1 次 resize）；CDP 点击原坐标 `(480, 350)` 生效；rAF 保持 ~127 fps（300 ms 内 38 帧）。

#### 总内存（`phys_footprint`，MiB）与恢复耗时对比

| 状态（3 个玻璃窗 + 3 个内存分区座席） | 本地 SPA 组总内存（vs `1×LoD2+2×LoD1`） | 真实站点组总内存（vs `1×LoD2+2×LoD1`） | 进程数 | 席 2/3 恢复耗时 | 状态保真度 |
| :--- | ---: | ---: | ---: | :--- | :--- |
| 3 个空玻璃窗（0 座席） | 138.4 MiB（GPU 68.1, UI 22.3） | 154.5 MiB（GPU 75.6, UI 22.5） | 4 | — | — |
| 3 × LoD2 | 358.1 MiB（GPU 133.0） | 518.1 MiB（GPU 173.5） | 7 | — | 全活 |
| **1 × LoD2 + 2 × LoD1（负偏移裁剪）** | **360.3 MiB**（+2.2） | **476.7 MiB**（**-41.4**，GPU 降 42.5） | 7 | 切 LoD1：0.5–1.4 ms | **0 resize**，120 fps，CDP 原坐标有效 |
| **LoD0 策略 A：真冻结**（关焦点仿真 + 隐藏 + `frozen`） | **341.3 MiB**（**-19.0**） | **460.2 MiB**（**-16.5**） | 7 | **7.8–24.0 ms**（本地）<br>**8.9–10.0 ms**（真实） | `frozenEvents=2`，`timer/rAF` 停转（CPU≈0），SPA 活态 100% 保留 |
| **LoD0 策略 A+：GC + 临界内存压力 + 真冻结** | **305.4 MiB**（**-54.9**，GPU 降 51.3） | **418.7 MiB**（**-58.0**，GPU 降 44.1、GitHub 降 14.4） | 7 | **7.8–24.0 ms**（本地）<br>**8.9–10.0 ms**（真实） | 同上，额外压出 V8 垃圾与共享 GPU 纹理缓存（见 §2.3 限频约束） |
| **LoD0 策略 B：销毁视图 + 保留内存 `partition`** | **202.8 MiB**（**-157.5**，GPU 降 59.0） | **268.7 MiB**（**-208.0**，GPU 降 64.8、GitHub+HN 全回收） | **5** | **109–122 ms**（本地）<br>**901 ms（HN）/ 1,502 ms（GitHub）** | 快照 0.5–5.0 ms；**本地组**实测 Cookie（`cookieKept:true`）、滚动与表单还原；真实组仅验 URL/标题重载 |

### 2.3 冻结机制实测踩坑与 Phase 1 边界约束

1. **焦点仿真阻塞冻结（坑 #2，已实测证实）**：先期运行在保持 `Emulation.setFocusEmulationEnabled(true)` 时调 `Page.setWebLifecycleState({state:'frozen'})`，CDP 返回成功但页面完全没冻结（`frozenEvents: 0`、5.5 s 内 `timer` 跑了 132 次、`rAF` 跑了 795 次）。先调 `Emulation.setFocusEmulationEnabled(false)` 后，`frozenEvents: 2` 触发、`timer/rAF` 立即停转（整个冻结周期仅在解冻做 GC 的 300 ms 间隙跳动 1 次）。
2. **`visibilityState` 与 `parkingWin` 的诚实界定**：在 `exp2.json` 两组实测中，`setVisible(false)`、`removeChildView()` 以及移入 `parkingWin` 隐藏后，**`visAfterParkingHiddenWin` 均为 `"visible"`**，但关掉焦点仿真后 `Page.setWebLifecycleState('frozen')` 依然成功触发 `freeze` 事件并停表。由于 `exp2_lod_freeze.js` 先把视图移入了 `parkingWin` 再调 `frozen`，**尚未隔离验证“完全不建 `parkingWin`，仅 `setFocusEmulationEnabled(false)` + `setVisible(false)` + `frozen`”是否已等效**。M1 首周先测此 10 行隔离探针，若等效则**严禁引入多余的离屏停泊窗**。
3. **策略 A+ 临界内存压力的全局副作用**：`Memory.simulatePressureNotification({level:'critical'})` 是**进程/全局级信号**，A+ 省下的 ~44–51 MiB 大头来自共享 `gpu-process`（`134.4 → 83.1` / `131.0 → 86.9`），会连带清掉当前活跃 LoD2/LoD1 座席的 GPU 缓存，可能引发一次短暂重绘。**Phase 1 规范**：对 `simulatePressureNotification` 做节流/限频（例如至少间隔 60 s 或总内存越过软水位线时才触发），切勿每次切 LoD0 都无条件触发。
4. **策略 B（冷销毁重建）的三条边界**：
   - 本实验仅在 `local` 组实测了内存分区 Cookie（`cookieKept:true`）、滚动位与表单还原，`real` 组未测已登录态与滚动表单恢复。
   - `exp2_lod_freeze.js` 用 `el.value = ...` 直接赋值，对 React/Vue 等受控组件无效；Phase 1 必须同 V2 一样走原生 prototype setter（`HTMLInputElement.prototype` 等）并派发 `input`/`change` 事件；对含不可序列化活态（WebSocket 长连、Canvas/富文本编辑器未保存草稿）的座席打 Pin 标记，保留在热冻结 A+ 而不进冷销毁 B。
   - **内存 `Session` 不随 `webContents.close()` 自动回收**：Electron 的 `session.fromPartition(name)` 实例在关闭所有视图后仍常驻主进程与网络服务进程。长期开合大量座席必须**池化复用固定数量的 `partition` 槽位**（如 `seat-pool-0..N`），并在座席彻底关闭时执行 `clearStorageData() + clearCache() + clearAuthCache()`（详见 `safety-state` W1-4 规范）。

---

## 3. 实验 3：DOM/AX 增量 Diff 成本（`exp3_ax_diff.js`）

### 3.1 测试设计

在 4 个量级的页面上（3 个可控语义页 `300 / 2,500 / 10,000` DOM 节点，含 `15 / 80 / 200` 个表单控件 + `contenteditable` + 状态徽章 + 表格；以及 1 个真实生产页 `github.com/electron/electron`），每页预热 1 轮 + 实测 **5 轮**人类接管编辑（改 2 个输入框、切 checkbox、改 `<select>`、改 `contenteditable`、点状态切换按钮、滚动 240 px），对比两条 `HANDOFF_BACK` 管线：

- **Pipeline A（全量 AX + 表单 + Diff）**：`Accessibility.getFullAXTree()` + `diffAxTrees()` + 表单提取与 Diff。
- **Pipeline B（表单/ARIA/视口文本 + 接管期 `MutationObserver` + Diff）**：仅在 `HUMAN_TAKEOVER` 期间开启轻量 `MutationObserver`（交还时 `disconnect` 零常驻开销），交还时单次 `Runtime.evaluate` 提取 URL/标题/滚动/焦点/表单值/ARIA 状态/视口可见文本块 + 排空变更记录，在主进程做 Diff。

### 3.2 实测结果（N = 5 轮中位 / p95，[`results/exp3.json`](../../../bench/m0/shell/results/exp3.json)）

| 页面 | DOM 节点 / 表单数 | AX 全量节点 / 原始 JSON | `getFullAXTree` CDP 耗时 | `getFullAXTree(depth=6)` 耗时 / JSON | **Pipeline A 总耗时**（vs 50 ms） | **Pipeline B 总耗时**（表单+视口+Observer+Diff） | Pipeline B 快照 / Diff 体积 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `small_300` | 294 / 15 | 679 / 268.3 KiB | 9.34 / p95 9.77 ms | 4.94 ms / 137.7 KiB | **10.73 / p95 10.84 ms** ✅ | **0.97 / p95 1.18 ms** ✅ | 2.17 / **0.87 KiB** |
| `real_github` | 2,944 / 1 | 2,728 / 1,317.4 KiB | 38.47 / p95 45.22 ms | 4.87 ms / 124.4 KiB | **41.13 / p95 48.39 ms** ⚠️ | **1.96 / p95 2.11 ms** ✅ | 2.10 / **0.20 KiB** |
| `medium_2500` | 2,495 / 80 | 5,950 / 2,316.6 KiB | 74.03 / p95 75.59 ms | 35.17 ms / 1,086.6 KiB | **79.73 / p95 83.78 ms** ❌ | **1.87 / p95 1.98 ms** ✅ | 5.65 / **0.82 KiB** |
| `large_10000` | 9,997 / 200 | 24,032 / **9,304.4 KiB** | 303.06 / p95 312.19 ms | 134.69 ms / 4,251.6 KiB | **315.78 / p95 328.33 ms** ❌ | **3.47 / p95 6.07 ms** ✅ | 13.88 / **0.80 KiB** |

### 3.3 结论与 Phase 1 Pipeline B 加固设计

1. **全量 `getFullAXTree` 不能放进 50 ms 同步交还路径**：实测每 1,000 个 AX 节点耗时约 **12.5 ms**、序列化 JSON 约 **0.39 MiB**。真实 GitHub 仓库页已贴近 50 ms 红线（p95 48.4 ms），中大型表单/表格页直接超标 1.6×–6.3×；连 `depth: 6` 在万节点宽表页也要 135 ms / 4.25 MiB。
2. **Pipeline B 在速度与体积上均远优于 50 ms 预算**：在 10,000 节点 / 200 表单页上中位仅 **3.47 ms（p95 6.07 ms）**，比 Pipeline A 快 **91×**，输出的 `HANDOFF_BACK` 增量 JSON 稳定在 **< 1 KiB**。
3. **原型脚本 4 处已知盲区与 Phase 1 必改项**（采纳复核意见 #23）：
   - **Shadow DOM 与 `<iframe>` 穿透**：原型 `querySelectorAll` 与顶层 `MutationObserver` 穿不透 Shadow DOM（GitHub 现代 Web Components、Linear/Gmail 等）和 `<iframe>`。Phase 1 需：① 递归遍历 open `shadowRoot`（设深度/节点上限）与同源 `iframe.contentDocument`；② 跨源 OOPIF 按 `Page.getFrameTree` 分 frame 并行在各自执行上下文提取；③ 对 closed Shadow DOM 与 Canvas/WebGL 编辑器（Google Docs / Figma 等）降级为**前后关键区缩略图视觉 Diff + 局部 `Accessibility.getPartialAXTree`**。
   - **取消对高优语义节点的步长抽样**：原型 `exp3_ax_diff.js:43` 的 `step = Math.ceil(len / 400)` 在万节点页步长为 21，会跳过 `#status-badge`、`h1–h3`、`[role="alert"]` 等关键元素。Phase 1 改为**两级查询**：高优语义节点（`h1,h2,h3,[role="status"],[role="alert"],[aria-live],dialog,[role="dialog"]`，上限 ~60）**100% 全扫不抽样**，仅对低优正文/表格（`p,td,article`）单独限额采样。
   - **消除 `MutationObserver` 溢出与噪声**：原型 64 条硬上限且监听 `'class'`，现代 SPA 悬停/动画数秒即刷满并丢弃后续真实编辑。Phase 1 改为**按元素去重合并 + 环形缓冲**，并从 `attributeFilter` 中**去掉 `'class'`**（仅保留语义属性 `aria-checked/expanded/selected/pressed/valuenow`、`disabled`、`open`）。
   - **隔离世界注入与 `formBefore` 抓取时机**：注意原型 `exp3` 在主世界跑，未单独测隔离世界开销；Phase 1 须改由 CDP 隔离世界注入（与 V1c 同世界，避免污染页面全局对象）。另**严禁在接管首击关键路径上同步抓 `formBefore`**（否则会给 4.77 ms 接管加 1–3.5 ms）：应在每次 Agent `act` 完成后更新基线，或于接管首击重放后异步补抓，确保零拖累穿玻璃延迟。
   - **整页导航补盲**：若 `urlChanged !== null` 或 Agent 需要精确控件定位，交还先在 `<5 ms` 内返回 Pipeline B 增量，随后由 Agent 按需调 `observe(want:["ax"])` 拉取 AX 树。

---

## 4. Phase 1 前端核心 M0 结论总表（汇总 Coordinator + `shell-arch`）

> 下表汇总本轮全部前端/玻璃壳/座席核心验证项（来源区分 Coordinator #17 与本文 Exp 1–3，编号使用 `SH-1..SH-3` 避开 `ENGINEERING_PLAN` 中 `safety-state` 的 `E-S1..E-S8`；气闸/Cookie/UA 专项结论见 [`airlock-cookies-report.md`](airlock-cookies-report.md)）。

| 编号 | 验证项 | 来源 | 核心实测数据 | 判定 | Phase 1 固化方案 |
| :--- | :--- | :--- | :--- | :---: | :--- |
| **V1 / V1c** | 剪贴板零覆盖（含 `iframe srcdoc`） | Coordinator #17 | 无守卫时 `execCommand('copy')` 与 `clipboard.writeText` 均致 `NSPasteboard.changeCount +1`；仅顶层 preload 被 `iframe srcdoc` 绕过；改用 **CDP `Page.addScriptToEvaluateOnNewDocument(worldName)` + 权限拒绝** 后顶层与 iframe 均 `changeCount` **+0** | ✅ 通过 | 座席初始化即通过 CDP 隔离世界注入剪贴板拦截 + `setPermissionCheckHandler/RequestHandler` 拒绝剪贴板写；仅人类接管按 `Cmd+C/V` 时定向放行 |
| **V2** | `<select>` 弹出层与焦点仿真 | Coordinator #17 | `focusable:false` 面板上 `Emulation.setFocusEmulationEnabled({enabled:true})` 使 `document.hasFocus()=true`；CDP 点击 `<select>` 不阻塞、不抢前台；macOS 下 `ArrowDown` 不改值，DOM setter + 派发 `input`/`change` 生效 | ✅ 通过 | Agent `select_option` 原语固定走 DOM setter + 派发事件；AGENT 态默认开焦点仿真 |
| **P2** | 非激活面板 `makeKeyWindow` 与 Liquid Glass | Coordinator #17 | Electron `type:'panel'` 自带 `ElectronNSPanel`（`NSWindowStyleMaskNonactivatingPanel`, `styleMask:143`）；`setFocusable(true)` 后 `makeKeyWindow` 与 `win.focus()` 均成 key 窗且 `lsappinfo front` 不变；macOS 26.6.2 存在 `NSGlassEffectView` | ✅ 通过 | **Phase 1 零原生 addon 即可落地接管聚焦**（直接用 `setFocusable(true) + win.focus()`）；`NSGlassEffectView` 留作后期视觉增强 addon |
| **V5** | LoD1 负偏移局部视口裁剪（单窗） | Coordinator #17 | `900×700` 缩到 `320×110` 窗 + `setBounds({x:-310,y:-315,width:900,height:700})`：切换 **1.11 ms**、**0 resize**、**120 fps**、CDP 原坐标有效、内存 `117.8 → 101.9 MiB` | ✅ 通过 | LoD1 WinCuts 直接用负偏移裁剪 live `WebContentsView`，弃用 `capturePage` |
| **SH-1（Exp 1）** | 穿玻璃接管与交还端到端链路 | 本文 §1 | 10/10 首击生效、40/40 旧 epoch 拒绝（0 泄露）、10/10 `lsappinfo front` 不变；E2E 中位 **4.77 ms**（p95 8.40 ms，preempt 0.03 ms）；`setVisible(false)` 0.02 ms；发现覆膜必开 `backgroundThrottling:false` | ✅ 通过 | 覆膜 `WebContentsView`（`backgroundThrottling:false`，共享 UI 渲染器）+ 串行化 `FloorArbiter`（每次 `await` 前后检 epoch）+ `setVisible(false)` + `setFocusable(true)/win.focus()/seat.focus()` + 全事件类型 CDP 重放 |
| **SH-2（Exp 2）** | 多窗口 `--process-per-site` + LoD + LoD0 冻结/销毁 | 本文 §2 | 3 玻璃窗共享 **1** 个 UI 渲染器（22.3 MiB），3 座席严格 3 隔离进程；`1×LoD2+2×LoD1`（Wiki+GitHub+HN）总内存 **476.7 MiB**（0 resize）；发现焦点仿真阻塞 `frozen`；2 席 LoD0：热冻结+压力省 **58 MiB**（唤醒 9–10 ms），冷销毁保分区省 **208 MiB**（本地 Cookie 留存，重载 0.9–1.5 s） | ✅ 通过 | 必开 `--process-per-site`；LoD2↔LoD1 保持视图宽高恒定；LoD0 采用“热冻结（关焦点仿真 + `frozen` + 限频压力）→ 冷销毁保分区（受控组件 setter 还原 + 池化 partition）”两级策略 |
| **SH-3（Exp 3）** | `HANDOFF_BACK` DOM/AX 增量 Diff 成本 | 本文 §3 | 全量 `getFullAXTree` 在 GitHub 需 **38.5 ms**、万节点页 **303.1 ms / 9.3 MiB**（超 50 ms）；Pipeline B（表单/视口 + 接管期 `MutationObserver` + Diff）万节点页仅 **3.47 ms（p95 6.07 ms，0.80 KiB）** | ✅ 通过 | `HANDOFF_BACK` 同步路径固定走加固后的 Pipeline B（<5 ms，含 Shadow DOM / iframe / 环形缓冲 / 分层采样 / 隔离世界）；全量 AX 树仅在 `observe(want:["ax"])` 按需调用 |

---

## 5. 进入 Phase 1（M1）前的剩余验证清单

1. **物理鼠标/键盘真人实测**（M1 首周手工验证）：验证真实物理键盘（含原生中文 IME）经 AppKit 路由进 `ElectronNSPanel` 后的键入表现，以及物理鼠标“点进并拖动选字/滑块”时覆膜是延至 `pointerup` 隐藏还是立即摘膜。
2. **多玻璃窗焦点切换与全事件重放**：验证接管窗 A 后直接点进窗 B 自动交还窗 A；重放覆盖右键/双击/修饰键点击/滚轮，并补“按下中/拖拽中抢占状态清洗”自动化测试。
3. **`win.blur()` 尾延迟与无 `parkingWin` 冻结隔离验证**：分别用 10 行探针确认 ① 仅调 `setFocusable(false)` 不调 `win.blur()` 是否可消除 433 ms 尾延迟；② 不建 `parkingWin`、仅 `setFocusEmulationEnabled(false)` + `setVisible(false)` + `frozen` 是否已等效停表。
4. **跨窗口 `window.open` / 认证弹窗**：新弹窗在 `setWindowOpenHandler` 中收归同一内存 `partition` 的新玻璃窗（默认 `showInactive` + 覆膜），并在 M1 与 `safety-state` 联调气闸绑定顺序（先 `setProxy(fixed_servers, '<-loopback>')` + `session.webRequest`，再挂载视图）。
