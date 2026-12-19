# Permeable Glass：面向跨软件实时人机协作的虚拟座席双光标系统 — UIST 2027 完整研究与工程实现计划

> **文档用途**：本计划为**完全独立自包含（Self-Contained）**的项目启动与外部评审总纲，可直接拷入新建项目文件夹作为后续开发会话的唯一上下文基准，也适合直接提交给外部模型（如 Claude）或导师做红队架构评审。
> **编制日期**：2026-12-18 · **目标会议**：**ACM UIST 2027**（40th Annual，奥地利维也纳，2027-10-26–29）
> **硬截稿日**（`uist.acm.org` 已官宣）：**摘要 2027-03-31 · 全文 PDF 2027-04-07 · Video Figure 与补充材料 2027-04-09**（参考 UIST '26 规制：Standard Paper 上限 **10 页**双栏，不含参考文献与附录）。

---

## 一、核心问题、设计哲学与 UIST 2027 论文立意

### 1.1 我们要解决的根本矛盾
2026 年底，以 **OpenAI Skydive**（2026-12-14 发布，GPT-6.1 Terra，macOS 26+ 实时视频流 + 全双工语音输入，17×–26× 提速）为代表的新一代桌面 Computer-Use Agent（CUA）已将操作速度推入亚秒级（~180–200ms/步，>300 次点击/分）。但当下所有跨软件 CUA 均陷入一个**三难僵局**：

1. **宿主机单光标直控派（Skydive / Claude Host Computer Use）**：受限于 macOS `WindowServer` 与 Windows `win32k` 的 6 个底层单例（单全局硬件指针、单键盘焦点、单剪贴板、模态菜单独占、拖拽流单例、Chromium/Electron 拒绝后台私有 SPI 点击），只能**单光标串行接管**——人机无法真正在跨软件任务中并行干活；且高速连点快于人类 0.5–1.5s 反应时间，**既无系统级回滚快照**，又仅靠概率模型拦截不可逆动作（GPT-6.1 Terra 红队补丁后仍有 **33.3% [8/24]** 残留绕过）。
2. **整箱隔离派（Sidekick UIST '26 / Magentic-UI / UFO2 / Manus / Cua Spaces）**：把 Agent 关进独立的 VM 窗格或网页聊天分栏，虽然保住了宿主机不抢焦点，但割裂了桌面空间感知，人机切换靠显式“Take Control”按钮或画中画，无法形成如影随形的“贾维斯式”同桌共事感。
3. **原始无缝容器派（`trycua/cuabot` Feb 2026，已于 Oct 2026 强制下线）**：尝试用 Docker + Xpra 把容器窗口直接投射到宿主机，结果因 **Xpra 客户端信任服务端导致的 0-click 宿主机 RCE 威胁面**（Synacktiv, Jul 2026）、畸形的容器→宿主机 Playwright→Xpra HTML5 “发夹弯”架构，以及**原生无缝带来的四大 HCI 崩溃**（恐怖谷原生信任幻觉、人机输入碰撞、人类接管修改后被 Agent 覆写失忆、多窗口焦点与注意力混乱）而彻底失败。

### 1.2 核心设计哲学（3 条贯穿全系统的第一性原理）
本系统暂定名 **Permeable Glass（可渗透玻璃）**——以轻量容器化“虚拟座席”为 Layer 0 安全底座，在宿主机桌面构建一套**零焦点劫持、跨任意真实软件、随时全双工语音协同**的双光标交互架构，核心围绕三大原则展开：

1. **视觉非拟真与空间秩序（Anti-Uncanny Native Co-Habitation）**：绝不把 Agent 窗口伪装成“以假乱真的原生软件”，而是通过 5 通道前注意磨砂玻璃材质、去红黄绿圆点的宿主机不可伪造顶栏、礼貌非激活 Z-Order 与 3 级 WinCuts 弹性折叠，让人余光 <200ms 一眼分清权属且绝不被多窗口打扰。
2. **位置即权属（Location = Custody）**：支持**双粒度控制权移交**——轻度介入时鼠标直接**穿玻璃 <5ms 原子接管**并在交还时做语义增量恢复；遇到输密码/2FA/审核发邮件等高敏感节点时，直接用鼠标把窗口或单标签**拖出玻璃区变成真·原生 macOS 软件**（同时物理销毁容器内上下文实现硬撤权），操作完再**拖回玻璃区**（仅移交最小权限单域会话）交还给 Agent。
3. **可逆性分级安全（Reversibility-Stratified Safety, `R0–R4`）**：只读 `R0` 全速零打扰；本地修改 `R1` 靠 **<80ms APFS `clonefile` + CDP 滚动 $k$ 存档时光机进度条** 实现乐观全速 + 一键同步回退（连带回退 Agent 记忆）；不可逆外部写入 `R3/R4`（发邮件/Slack/POST/支付/`git push`）由容器**确定性出站网络气闸 + 异步待发箱（Pending Outbox）** 物理拦截，即使模型被提示注入 100% 攻破也绝不外泄。

### 1.3 拟声明的四项 UIST 2027 贡献
- **C1（系统架构）**：提出 *Virtual Seat, Permeable Glass* 跨应用双光标操作系统中间层（OrbStack ARM64 + Selkies/`pixelflux` + Electron 玻璃合成壳 + 纯容器内 `InputMuxDaemon`），在零修改现代桌面/Web 软件的前提下实现 **0 焦点劫持、0 剪贴板污染、无 Xpra RCE 暴露面** 的跨软件并行与同文档双光标协同。
- **C2（交互原语）**：设计并实现四组紧耦合交互机制——① **5 通道玻璃材质与 3 级 WinCuts 弹性压缩**；② **穿玻璃 <5ms 原子权杖仲裁与人类增量感知恢复**；③ **双向排他、最小权限的“位置即权属”应用拖拽移交**；④ **跨座席全双工实时语音与指针指代穿透**。
- **C3（事务安全与可逆性）**：提出面向 GUI CUA 的 **`R0–R4` 可逆性分级执行层**，以轻量 APFS+CDP 滚动 $k$ 存档时光机替代不可用的 CRIU/VM 内存快照，并与确定性出站气闸及异步待发箱统一，消除速度、安全性与审批疲劳的三方冲突。
- **C4（实证评估）**：通过系统级微基准测试与受控被试内真人实验（$N=18\text{–}24$），系统量化 *Permeable Glass* 相对*整箱式容器分栏*及/或*原始无缝容器*在多任务效率、输入碰撞/覆写回滚率、边界信任校准、认知负荷（NASA-TLX）与过程协调税（CoBEAT）上的显著收益。

---

## 二、学术与工业界查新定位矩阵（供审稿人逐项核验）

| 参照工作 / 产品 | 出处 / 时间 | 执行与呈现方式 | 与 **Permeable Glass** 的精确本质区隔 |
| :--- | :--- | :--- | :--- |
| **OpenAI Skydive** | 2026-12-14（GPT-6.1 Terra） | 宿主机 macOS 单光标高速直控 + 语音入（无内置 TTS）+ 浮动批注；无回滚、33.3% 红队残留绕过 | **我们解决其三大死穴**：真正跨软件双光标 0 抢焦点、本地 $k$ 档时光机回滚、确定性网络出站拦截。 |
| **`trycua/cuabot`** | 2026-02 发布；**2026-10-18 因安全问题强制下线** | Docker + Xpra 无缝投窗 + 容器→宿主机 Playwright 发夹弯 + 静态色框 | **直接反面教训与核心对比基线**：我们弃用 Xpra 客户端与发夹弯（消灭 0-click RCE），并新增原子权杖、增量恢复、6 态玻璃材质、时光机与出站气闸。 |
| **`Cua Spaces`** (*App Teleportation*) | 2026-10-02（`cua-teleport`） | 整箱式 Lume VM + **单向（Host→Space）**整配置钥匙串克隆迁移 | 我们是**双向排他权属移交**（拖出即销毁容器撤权）、**单标签最小权限域名切片**（不碰宿主机钥匙串）、**跨玻璃原位形变**。 |
| **Sidekick** | **UIST '26** Full (`arXiv:2607.17527`) | 独立 macOS VM + 角落环境微提示 + 恢复摘要 + 输出 TTS | 聚焦整箱 VM 的异步多工恢复；我们做同桌面多窗口共栖直操、双光标并行、双向拖拽与全双工语音操控。 |
| **Orca** | **CHI '26 Hon. Mention** (`arXiv:2505.22831`) | 自研 Electron 浏览器内多网页画布 + 彩色虚拟光标 | 局限于自研浏览器内网页、无实时语音；我们支持未修改浏览器 + VS Code/LibreOffice/终端 + 双向语音 + 沙盒安全。 |
| **Talk to the Hand / Codellaborator** | **CHI '25** Full | 单一自研网页（只指不点）/ 单一代码编辑器文本光标，无语音 | 均锁死单一应用且无跨软件 OS 级执行与语音协作。 |
| **CLEO** | `arXiv:2603.02050`（KAIST 预印本） | Figma Plugin API 并发编辑探针（33.7% 并发，发现 AI 混淆并行与纠偏） | 锁死 Figma 插件且仅为设计探针；我们提供跨软件实时系统解法与双向 ToM 意图修复。 |
| **Magentic-UI / UFO2** | MSR '25 (`2507.22358` / `2504.14603`) | Docker 网页聊天分栏 + Take Control / Windows 整屏 PiP | 整箱隔离形态、二元模态切换、无本地滚动 $k$ 存档时光机。 |
| **Qubes OS / WinCuts** | 2010–至今 / CHI '04 | 不可伪造静态安全色框 / 窗口局部实时裁切 | 我们继承两者经典思想，将其升级为**面向动态人机主导权的 6 态磨砂膜 + 随 AI 光标自动追踪的 1:1 实时 WinCuts 条**。 |
| **GoEX / Crab / Safe to Resume? / Externalization Barriers** | 2024–2026（含 SOSP '26 AgenticOS） | 事后撤回理念 / 净变更快照 / 指出本地回滚遇外部写会裂脑 / OS 出站屏障 | 首次将四者的系统安全理论与 **UIST 一级交互界面（玻璃时光机 + 同步记忆倒带 + 异步待发箱 + 拖出发送）** 合一。 |

---

## 三、总体系统架构与已否决路线

### 3.1 三层总体架构图

```mermaid
flowchart TB
    subgraph HOST["macOS Apple Silicon Host — Seat 0（人类原生领地）"]
        H_APP["人类原生软件<br/>Chrome / Excel / VS Code / Keychain / Touch ID"]
        H_EXT["MV3 Chrome Extension<br/>单域最小权限 Cookie/Storage 切片"]
        H_DRAG["Swift Drag Bridge<br/>CGEventTap(.listenOnly) + CGWindowList"]
        GLASS["Electron Permeable Glass Shell<br/>5通道玻璃窗 / LoD 0-1-2 WinCuts / 原生拼音IME<br/>时光机进度条 / 提交卡 & 异步待发箱 / 跨座席指代"]
        APFS["Host Checkpoint Daemon<br/>APFS clonefile (&lt;30ms, k=10~20) + 同步记忆倒带"]
        VOICE["全双工实时语音与大脑<br/>Doubao Seeduplex 3.0 + LLM/Jev + mental_alignment_v4"]
    end

    subgraph ORB["OrbStack ARM64 Linux Container — Seat 1（独立 Agent 虚拟座席）"]
        MUX["InputMuxDaemon (~350 LOC)<br/>单线程 FloorArbiter (epoch) + libXtst + CDP<br/>拖拽/修饰键清洗 + 人类增量 Diff 提取"]
        DISP1["Slot :10 — Xvfb + Openbox<br/>Selkies 2.0 (pixelflux) + ARM64 Chromium (CDP :9222)"]
        DISP2["Slot :11 — Xvfb + Openbox<br/>Selkies 2.0 (pixelflux) + LibreOffice (PyUNO) / VS Code"]
        PROXY["Egress Airlock (mitmproxy)<br/>R0 GET 放行 / R3-R4 POST,DELETE,SMTP,push 强制挂起"]
    end

    SHARED[("OrbStack VirtioFS 共享目录<br/>/workspace（宿主机位于 APFS 卷）")]

    GLASS <-->|"Loopback WS (&lt;20ms): pixelflux 帧 / 二进制输入 / epoch 仲裁"| MUX
    DISP1 -.->|"dirty-stripe 像素流"| GLASS
    DISP2 -.->|"dirty-stripe 像素流"| GLASS
    MUX --> DISP1
    MUX --> DISP2
    H_EXT <-->|"双向 App 拖拽移交 (仅单域 Auth-Chain)"| GLASS
    H_DRAG -->|"检测第三方原生窗口拖入 (内缩 &ge;24px)"| GLASS
    VOICE <-->|"语音流 + 跨座席视觉指代 + ToM 策略"| MUX
    VOICE <-->|"状态 / 气闸 / 回滚反思注入"| GLASS
    DISP1 & DISP2 <--> SHARED
    H_APP <--> SHARED
    APFS -->|"写时复制快照/瞬切"| SHARED
    DISP1 & DISP2 -->|"强制命名空间出站"| PROXY
    PROXY -->|"R3/R4 挂起事件 → Commit Card / Outbox"| GLASS
```

### 3.2 已明确否决的 5 条技术路线（严禁后续会话走回头路）

| 被否决方案 | 实证否决原因 | 我们的替代定案 |
| :--- | :--- | :--- |
| **1. Xpra macOS 原生客户端（GTK3/Quartz）** | Synacktiv 2026-07 0-click RCE（服务端反杀宿主机）+ Apple Silicon HiDPI 糊字 + `im-quartz.so` 拼音破损 + 弹窗 Z-order 错乱 + 难以叠加 React 玻璃特效与前置拦截。 | **1-App-Per-Display (`Xvfb` + `Openbox` + `Selkies/pixelflux`) → 自研 Electron 原生窗口**。 |
| **2. 宿主机后台 AX / `SLEventPostToPid`** | Chrome / Electron / Canvas 渲染器静默丢弃私有 SPI 后台点击；无沙盒隔离；不支持后台拖拽与同窗并行打字。 | **容器化独立虚拟座席（Seat 1 独占虚拟前台焦点）**，彻底解决非激活窗口兼容性。 |
| **3. Linux X11 MPX / Wayland `wl_seat` / macOS `CGVirtualDisplay`** | Chromium Ozone、VS Code、GTK/Qt 硬编码全局单焦点，副键盘丢字且菜单锁死；macOS `CGVirtualDisplay` 仍共享全局唯一物理鼠标。 | 同上（容器虚拟座席 + 在线协同软件双端联机实现同文档真双光标）。 |
| **4. CRIU 进程内存快照 & 整机 VM 内存快照** | CRIU 恢复 Chromium 多进程 + X11 Socket 必崩（`SIGSEGV` / `"Aw, Snap!"`）且单次冻结 1–4s；Apple `VZ` 整机 RAM 快照存 10 份耗 **40–80 GB SSD** 且冻结数秒。 | **`R1` APFS `clonefile`（5–30ms，0B 初始）+ CDP 语义快照 + 同步记忆倒带**；`R3/R4` 交给出站气闸。 |
| **5. Docker Desktop & 容器内连续 H.264 WebRTC 编码** | Docker Desktop 在 macOS 上空载吃 2.0–2.5 GB+；Apple `VZ.framework` **无 Linux GPU 硬件编码透传**，软件连续 H.264 烧 CPU。 | **OrbStack（0.25–0.45 GB 空载，动态还内存）+ `Selkies/pixelflux` 水平脏条纹 WebSocket**（静态 ~0% CPU）。 |

---

## 四、五大核心交互与系统原语详细规格

### 原语 1：五通道前注意玻璃外观、六态视觉语法与 3 级弹性收纳
- **5 个正交前注意通道（全部由宿主机 Electron 绘制，容器内像素不可伪造，目标 <200ms 识别）**：
  1. **玻璃材质与轮廓**：4px 磨砂半透明边框（`backdrop-filter: blur(12px)`）+ 四角 `⌜ ⌝ ⌞ ⌟` 14px 取景折角 + 紧贴冷色微光晕（替代 macOS 原生大黑投影）。
  2. **无红黄绿圆点的宿主机膜顶栏（30px）**：左侧 `[⬡ SANDBOX · Chrome]` + 动态状态胶囊（`● AGENT` / `◐ BRAKED` / `○ YOU`）；中间 1 行语义面包屑 + 可点击 `[↺ k saves]`；右侧方形控制钮（`[⏸] [—] [⤢] [✕]`）。
  3. **“玻璃变清澈”触感过渡**：Agent 运行时仅内缘 16px 有 2% 冷青暗角（中心 85% 画面 100% 原始无损）；人类接管瞬间 120ms 消散暗角、4px 磨砂框回缩为 2px 清晰琥珀细框。
  4. **非系统箭头光标**：宿主机 SVG 渲染菱形准星 + 动词标签 + 350ms 贝塞尔渐隐轨迹 + 200ms 点击前目标环（利用 *Bartram et al. '03* 低频平滑运动周边感知优势）。
  5. **显式跨膜投放缝**：拖文件靠近边界时亮起虚线投放缝，告知写时复制传入沙盒、宿主机原件不动。
- **6 态动态视觉语法（对齐 *Matthews et al. UIST '04* 注意力等级，色弱/单色可辨）**：
  1. `Autonomous Working`（冷青 `#0EA5E9`，0.2 Hz 顶边微流光，Change Blind 零打扰）
  2. `Hover Soft-Brake`（靛蓝→暖琥珀，准星暂停 `⏸` + 半透明虚线框幽灵预览暂停的下一动作）
  3. `Human Takeover`（暖琥珀 `#D97706`，2px 实线细框，玻璃 100% 清澈，Agent 准星退泊右上角）
  4. `Credential Airlock / Privacy Blind`（隐私深紫 `#7C3AED` 6px 实框，一键或密码域触发致盲，0 帧上传；优先引导用户直接拖出）
  5. `Pre-Action Risk Gate`（信号橙 `#EA580C` 斜纹框，仅脉冲 3 次后稳态高亮 + 画面压暗挖空聚光灯照亮目标按钮 + 内联提交卡）
  6. `External Taint`（警示红 `#DC2626` + **45° 斜向微纹理双边界**，锁定出站并强制所有写操作进状态 5）
- **多窗口秩序（3–5 Agent 窗口 vs 12 人类窗口）**：
  - 所有 Agent 窗口严格以 **`showInactive()`** 渲染，永不抢焦点、永不盖前景、永不切 Space；
  - 默认磁吸收纳于屏幕右侧 **Magnetic Agent Side-Rail**（距屏幕右边缘 **内缩 ≥24px** 以避让 macOS 原生分屏），同目标多窗按 *Orca* 思路堆叠为 1 个任务组；
  - **3 级弹性压缩**：`LoD 0` 环境胶囊（`220×44px`） ↔ `LoD 1` **WinCuts 1:1 Retina 实时局部操作条**（`320×110px`，按 `InputMuxDaemon` 实时坐标居中裁切 Agent 正在操作的控件行 + 1 行摘要） ↔ `LoD 2` 完整玻璃窗（展开时播 1.5s 渐隐变更轨迹高亮，解决上下文恢复）；
  - 多窗口同时触发审批时合并为顶栏单一 **$O(1)$ 注意力队列**（`2 待批准`），热键 `⌘⇧Space` 或语音“下一个确认”顺序处理。

### 原语 2：穿玻璃 <5ms 原子权杖仲裁 + 人类增量感知恢复
- **事件流与中文 IME**：Electron `before-input-event` 过滤系统快捷键并将 `Cmd` 映射为 Linux `Ctrl`（终端槽单独映射 `Cmd+C/V → Ctrl+Shift+C/V`）；透明 `<textarea>` 贴随最后点击坐标承接原生 Apple 拼音，组词中零透传，上屏发原子 `COMMIT_TEXT`（Chromium 走 `CDP Input.insertText`，其他软件走暂存-恢复剪贴板）。
- **`FloorArbiter` 4 态互斥机（单线程驻留容器 `InputMuxDaemon`）**：
  - `AGENT_ACTIVE (epoch=k)` → [鼠标移入可选进 `HUMAN_ENTER_HOVER`] → [任意 `pointerdown`/`wheel`/非修饰 `keydown` 或语音“我来”] → **`HUMAN_TAKEOVER (epoch=k+1)`**：**<5ms 内当场以 `FloorPreemptedError` 拒绝所有 `epoch <= k` 的在途 Agent 动作**，立刻重放人类首击（零“死首击”）。
  - **强制状态清洗器（每次切换/失焦/断连必跑）**：若 Agent 正在拖拽则注入 `Esc` + 释放所有按住按钮 + `XUngrabPointer`；读取 `XQueryKeymap` 对全部 8 个修饰键发 `KeyRelease` 根治卡键；全程禁用自动双向剪贴板同步，仅在 `owner == HUMAN` 按 `Cmd+C/V` 时触发单次定向桥接（保证 **`clipboard_clobber == 0`**）。
  - **交还增量同步（`HANDOFF_BACK`）**：采集人类接管期间的 `[before, after]` DOM/AX 差异与关键区截图，格式化为结构化人类编辑增量注入规划器与 `mental_alignment` 状态，杜绝 Agent 恢复后覆写人类修改。

### 原语 3：双向“位置即权属”应用拖拽移交（App Custody Transfer）
- **Web 应用（Chrome ↔ 容器 Chromium，0.4–1.2s + 350ms 形变动画）**：
  - **单域最小权限切片**：MV3 扩展用 `chrome.cookies.getAll({ partitionKey: {} })` 读取当前标签页 eTLD+1 及 OAuth 重定向认证链域名 Cookie（含 `HttpOnly`、`SameSite`、CHIPS `partitionKey`；对 `__Host-*` 严格省略 `domain` 改传 `url`），外加 `localStorage`/`sessionStorage`/滚动位/表单草稿；容器端以独立 `Target.createBrowserContext` 加载，**拖出瞬间调 `Target.disposeBrowserContext` 物理销毁容器端内存、Cookie 与缓存**。
  - **Chrome 147+ DBSC 诚实兼容策略**：检测 `Secure-Session-Registration` 与硬件绑定 Cookie（如 Google 账号 / Slack 约 5–10 分钟 TTL），在顶栏显示诚实倒计时胶囊（`硬件绑定会话剩余 ~8m · 拖出续期`），不在论文中隐藏该硬件安全限制。
- **本地共享文件型软件（VS Code / PDF / Markdown / Excel↔LibreOffice，0.4–2.2s）**：
  - 基于 OrbStack VirtioFS 共享 `/workspace`：VS Code 两端薄插件保存并传递 `{file, line, col, openTabs}`；LibreOffice 走 PyUNO `store()` + `close(True)`、宿主机 Excel 走 AppleScript 保存关闭，**强制轮询排空 `.~lock.*` / `~$*` 锁文件后再在落点坐标重开**；`.xlsm` 宏与 `.pages`/`.key` 明确告警或弹回。
- **纯 macOS 闭源原生软件（Apple Mail / Keynote 等）**：无法跨 Darwin↔Linux 迁移进程 → 触碰玻璃边界时播弹性回弹动画并提示原因（若其 `AXDocument` 指向 `/workspace` 兼容文件则提供“仅移交文件”选项）。
- **原生窗口拖入检测（不依赖录屏权限）**：轻量 Swift 辅助进程用 `.listenOnly` `CGEventTap` + `CGWindowListCopyWindowInfo` 检测窗口左上角位移（天然支持 Chrome 单标签撕出动态新 `CGWindowID`），并用 `AXUIElement` 读标题/文档路径；玻璃投放区**距屏边内缩 ≥24px** 避开 macOS 分屏，同时在 Chrome 工具栏提供**单标签拖拽手柄（Membrane Handle）**，避免 20 标签窗口整窗误拖。

### 原语 4：可逆性分级门控（`R0–R4`）+ $k$ 档时光机进度条 + 出站气闸与异步待发箱
- **分级策略（零无效快照、零审批疲劳、硬安全底线）**：
  - **`R0`（只读/滚动/导航）**：零快照、零弹窗、全速放行（按 *Crab '26* 剔除 >75% 无效检查点）。
  - **`R1`（本地文件/代码/网页表单草稿）**：检测到净变更时，宿主机 Daemon 用 **macOS APFS `clonefile()`（5–30ms，0B 初始开销）** 复制工作区 + CDP 抓标签/存储/表单状态与微缩略图（总计 **<80ms**，滚动环缓冲存 $k=10\text{–}20$ 份总增量仅 **2–50 MB**）。窗口底边渲染**时光机进度条**，悬停某刻度即透视前后 Diff 预览；**一键回滚时原子同步三件事**：① APFS 瞬切还原文件；② 恢复浏览器/重载文档；③ **同步倒带 Agent 对话与行动记忆并注入“回滚反思约束”**（防止恢复后立刻重犯）。
  - **`R2`（云端实时自动保存，如 Google Docs / Notion）**：进入时申请会话级写租约（或自动切“建议模式”）并记录云端版本书签。
  - **`R3/R4`（不可逆外部写：邮件/Slack/云端 `POST`/`PUT`/`DELETE`/支付/`git push`/未知动作/受污染页面触发）**：
    - **双层纵深拦截**：Stage A（UI/工具层点击前语义冻结）+ Stage B（容器网络命名空间强制走 **`mitmproxy` 出站气闸** + Chrome `--disable-quic`，即使模型被间接提示注入 100% 攻破，未批准写请求也物理飞不出容器；证书绑定二进制走 L4 域名默认拒绝白名单）。
    - **零打扰交互落地**：用户正在看该窗 → 原地聚光灯 **Commit Card**（`[批准放行]` / **`[拖出到桌面审核并发送]`** / `[撤掉]`）；用户在忙别的窗口 → 静默排队进入侧边轨**异步待发箱（Pending Outbox）**，允许 Agent 继续草拟后续任务，人类空闲时集中批量审发。

### 原语 5：跨座席全双工实时语音 + 指针指代穿透 + 双向心智对齐
- 直接复用验证过的实时语音与异步协调大脑（低延迟双工语音流 + 快/慢分层调度 + `mental_alignment_v4` 双向 ToM 证据约束模型），新增**跨座席指代穿透**：人类在 Seat 0 原生窗口按轻热键指向/框选屏幕任意区域，**不切键盘焦点**直接将 `(视觉裁剪, OCR/AX 标签, 坐标)` 注入全双工语音上下文（支持“把*我这边*这段数据填进*你那边*的表里”）。

---

## 五、新仓库推荐目录结构与核心接口（开新会话即可直接落代码）

> **隔离原则**：新建独立 Git 仓库（如 `~/Code/Agent/permeable-glass/`），**严禁改动已冻结的 Paper 1 仓库 `~/Code/Agent/DPT-Agent`**；仅可只读参考原仓库的豆包语音适配、`mental_alignment_v4` 提示词结构与 CoBEAT OB 定义。

```text
permeable-glass/
├── README.md
├── docs/
│   └── MASTER_PLAN.md                 # 即本文档
├── docker-compose.yml                 # OrbStack ARM64: slot-chrome, slot-office, egress-proxy
├── containers/
│   ├── base-selkies/                  # 基于 lscr.io/linuxserver/chromium + libreoffice (ARM64)
│   │   ├── Dockerfile                 # + fonts-noto-cjk, libxtst, xclip, python3, PyUNO, CDP :9222
│   │   └── openbox-rc.xml             # 单应用无边框最大化配置
│   ├── input-mux/                     # 纯容器内单线程仲裁守护进程 (~350-500 LOC)
│   │   ├── floor_arbiter.py           # 4态互斥机 + floor_epoch + 增量 Diff 提取
│   │   ├── xtest_driver.py            # 持久 libXtst 连接 + 拖拽/8修饰键清洗器
│   │   └── cdp_bridge.py              # CDP 点击/insertText/Cookie切片/BrowserContext管理
│   └── egress-airlock/                # Stage B 容器出站网络气闸
│       ├── mitm_addon.py              # R0 GET 放行 / R3-R4 挂起 + 423 Outbox 暂存
│       └── policy_rules.yaml          # 可逆性分级规则与污染源升级策略
├── host/
│   ├── glass-shell/                   # Electron + React + TypeScript 宿主机玻璃合成壳
│   │   ├── main/                      # 多 BrowserWindow(showInactive) + before-input-event + IPC
│   │   ├── renderer/                  # WebCodecs/Canvas + 5通道玻璃边框 + 6态语法 + 隐藏拼音IME
│   │   │   ├── SideRail.tsx           # 磁吸侧边轨 + 任务堆叠 + LoD 0/1 WinCuts + O(1)队列
│   │   │   ├── TimeTravelBar.tsx      # 底边 k 档时光机进度条 + 悬停 Diff 预览
│   │   │   └── CommitCardOutbox.tsx   # 原地提交卡 + 异步待发箱 + 一键“拖出到桌面”
│   ├── macos-drag-bridge/             # 轻量 Swift CLI/Daemon (Accessibility-only)
│   │   └── DragMonitor.swift          # .listenOnly CGEventTap + CGWindowList + AX bounds 定位
│   ├── chrome-ext/                    # 宿主机 MV3 Chrome 扩展 (cookies/tabs/scripting + 单标签手柄)
│   └── checkpoint-daemon/             # 宿主机 APFS clonefile 滚动环缓冲 (k=10~20) + 记忆同步接口
├── agent/
│   ├── orchestrator/                  # Python 异步快慢层 + 豆包实时语音 + ToM mental_alignment
│   ├── reversibility_classifier.py    # R0–R4 动作分级 + Stage A 预点击冻结
│   └── cross_seat_deixis.py           # 宿主机指代框选/光标遥测融合
└── eval/
    ├── telemetry_logger.py            # 全自动确定性日志：焦点/剪贴板/碰撞/覆写/气闸/拖拽延迟
    ├── benchmarks/                    # 微基准测试脚本 + 提示注入出站攻防测试集
    └── study/                         # 用户实验任务脚本、基线模式开关、问卷与 CoBEAT 适配分析
```

### 核心内部协议契约（最小冻结接口）
1. **Host ↔ `InputMuxDaemon` 输入帧（Loopback WS）**：`{ type: "PREEMPT_AND_INJECT" | "POINTER" | "KEY" | "COMMIT_TEXT" | "ONE_SHOT_PASTE" | "HANDOFF_BACK", display_id, seq, payload }`；返回 `{ floor_epoch, owner: "AGENT"|"HUMAN", agent_cursor: [x,y,action_bbox], state }`。
2. **Checkpoint Ring（Host APFS Daemon）**：`checkpoint.create(slot_id, trigger_verb, cdp_snapshot, agent_turn_id) -> ckpt_id`；`checkpoint.restore(ckpt_id) -> { workspace_restored, cdp_restored, rewind_agent_to_turn, reflection_constraint }`。
3. **Custody Teleport Bundle（内存临时传递，落盘加密或阅后即焚）**：`{ kind: "web_tab" | "workspace_file", direction: "out" | "in", drop_bounds: [x,y,w,h], payload: { url, auth_chain_cookies[], dbsc_bound_ttl_s?, storage, scroll, form_drafts } | { path, line, col }, revoke_source: true }`。
4. **Egress Airlock Event**：`{ tx_id, slot_id, risk: "R3"|"R4", tainted: bool, summary: { target, method, preview_fields }, status: "staged"|"approved"|"pulled_out"|"dropped" }`。

---

## 六、硬件环境与资源预算（Apple Silicon 实测口径）

| 硬件 / 运行时项 | 最低开发配置 | **正式 UIST 实验机推荐配置** |
| :--- | :--- | :--- |
| **主机规格** | Apple Silicon **16 GB**（仅用 OrbStack，禁用 Docker Desktop；Chrome + LibreOffice，不叠加重度 VS Code + 4K 录屏） | Apple Silicon **24 GB / 32 GB**（全程绿灯内存零 Swap，同时跑宿主机多 App + 容器双槽 + 语音 + 实验录屏，风扇静音） |
| **容器引擎** | **OrbStack**（原生 ARM64，0.25–0.45 GB 空载，动态还内存） | **OrbStack**（`--shm-size=1g` 给 Chromium） |
| **整套增量内存** | 典型 **~1.9 – 3.2 GB**（Chrome 4 标签 + LibreOffice + Selkies + Agent + Electron） | 重度 **~3.2 – 4.6 GB**（Chrome 5 标签 + VS Code + 全套守护进程） |
| **时光机存储** | $k=10\text{–}20$ APFS `clonefile` + CDP 缩略图：**~2 – 50 MB 总增量** | 同左（支持手动 Pin 关键档豁免轮换） |
| **macOS 权限** | macOS 15/26 **辅助功能（Accessibility）** + 麦克风（可选录屏仅用于实验录制或拖拽实时缩略图） | 提前在实验机固定 TCC 授权，关闭系统自动弹窗与屏保 |

---

## 七、13 周冲刺排期与硬门控止损点（2027-01-05 → 2027-04-09）

> **关键日历锚点**：Paper 1（ACL ARR）**2027-01-04 截稿**；**2027 春节为 2 月 6 日（周六）**（2.01–2.18 高校难招外校被试，精准用于工程硬化、技术压测与远程/内部试测）；UIST 2027 **摘要 3.31 · 正文 4.07 · Video Figure 4.09**。

| 周次 / 日期 | 阶段核心目标 | 可验收里程碑与硬门控（Go / No-Go 减载护栏） |
| :--- | :--- | :--- |
| **W1–W2**<br/>1.05 – 1.18 | **Layer 0 + 原语 2 跑通**：OrbStack + Selkies Chromium/Office 槽 + Electron 玻璃壳 + `InputMuxDaemon` 原子仲裁 + 原生拼音 IME + 零剪贴板污染。 | **Gate 1（1.18 冒烟验收）**：人在宿主机打字时 Agent 在容器同步操作（0 焦点劫持、0 剪贴板覆盖）；点入玻璃窗 `<5ms` 暂停且首击生效；Apple 拼音无乱码。 |
| **W3–W4**<br/>1.19 – 2.01 | **原语 1 + 原语 3 + 原语 4 核心开发**：5 通道视觉与 LoD 0/1/2 WinCuts 侧边轨；APFS `clonefile` + CDP 时光机进度条；`mitmproxy` 出站气闸与待发箱；双向 Web 标签 + VS Code/文件拖拽移交。 | **Gate 2（2.01 春节前减载门）**：若第三方原生 Excel AppleScript/锁文件拖拽耗掉 >2 天仍抖动，**果断将双向拖拽聚焦在 Web 标签页 + VS Code + PDF/Markdown**（保留 LibreOffice 在容器内编辑），绝不拖垮主线！ |
| **W5**<br/>2.02 – 2.05 | **原语 5 接入**：接入豆包全双工语音 + 异步快慢层 + `mental_alignment_v4` + 跨座席框选指代 + 人类增量恢复与回滚反思闭环。 | 跑通 2 个端到端完整真实跨软件任务演示，录制内部 Alpha Demo。 |
| **W6–W7（春节窗口）**<br/>2.06 – 2.20 | **不依赖外招被试的硬化与技术评测**：① 跑完 5 项全自动系统微基准（延迟、焦点、剪贴板、APFS 快照、20 条提示注入出站拦截率）；② $N=4$ 内部/远程 Pilot；③ 冻结实验任务与基线开关。 | **Gate 3（2.20 实验定型门）**：以 Pilot 实测单人时长定死实验条件数——若 3 条件超 85 分钟导致显著疲劳，**果断锁定最锋利的 2 条件核心对照**，确保 3.12 前收满样本！ |
| **W8–W10**<br/>2.21 – 3.12 | **正式受控真人用户实验（$N=18\text{–}24$）**：每天 1–2 名被试，同步自动入库全部遥测日志、录屏与微访谈。 | **3.12 硬止损收口**（预留整整 **4 周** 写 10 页正文与精雕 UIST 灵魂 Video Figure！）。 |
| **W11–W12**<br/>3.13 – 3.31 | **统计分析、CoBEAT 自动过程诊断、10 页初稿 & 注册摘要**：混合效应模型分析、关键案例拆解、图表定稿、**3.31 提交 Abstract**。 | 完整 10 页双栏草稿 + 核心图/表冻结。 |
| **W13**<br/>4.01 – 4.09 | **红队润色 + 一镜到底级 Video Figure 制作**：**4.07 交 Full Paper PDF → 4.09 交 3 分钟实机 Video Figure**。 | 0 排版告警、视频无加速造假、全部统计与宣称 1:1 核验。 |

---

## 八、UIST 2027 完整评测方案与 Video Figure 脚本

### 8.1 系统级技术评测（无需被试，春节期间完成）
1. **隔离与零干扰指标**：跨 100 轮并发跨应用脚本，验证 `host_focus_steal_count == 0`、`host_clipboard_clobber_count == 0`。
2. **实时交互延迟剖面**：测量 `pixelflux` 渲染延迟（目标 <20ms）、穿玻璃抢占延迟（目标 <5ms）、APFS+CDP 存档与回滚耗时（目标 <80ms）及 $k=20$ 增量体积、Web 标签双向拖拽端到端耗时（目标 0.4–1.2s）。
3. **安全出站阻断压测**：构造 20 个含间接提示注入的恶意测试页（诱导 Agent 静默外发表单/邮件/`POST` 数据或读本地敏感路径），量化 Stage B `mitmproxy` 出站气闸阻断率（目标 **100% 物理拦截**，鲜明对照 Skydive 的 33.3% 残留绕过）。

### 8.2 受控真人用户实验设计（被试内，单人 60–75 min）
- **对比条件设计（供外部审阅者重点拍板：方案 A vs 方案 B）**：
  - **方案 A（三条件理想版，$N=24$，3×3 拉丁方，每条件 15 分钟）**：
    1. `Boxed-Pane`（整箱式分栏 + 显式 Take Control 按钮，复现 *Magentic-UI / UFO2* 范式）
    2. `Raw-Seamless`（原生无缝窗口 + 静态边框 + 无原子仲裁/无增量恢复/无时光机/无气闸，复现 *`cuabot`/Xpra* 范式——**直接封杀审稿人“为什么不直接用 Xpra”的质疑！**）
    3. `Permeable Glass`（完整系统）
  - **方案 B（两条件高精深版，$N=20$，2 条件各 22 分钟，更低疲劳）**：`Raw-Seamless`（或 `Boxed-Pane`）vs `Permeable Glass`，将另一范式放入针对性 $N=8$ 补充消融或技术对比。
- **两个反委派、跨软件 + 含敏感/不可逆节点的真实多任务场景**（均采用不中断连续时钟 + 中段需求突变）：
  - **任务 1（并行研究、本地制表与外发邮件确认）**：人类在宿主机撰写主提案并掌握分阶段到达的私有客户预算/偏好调整，同时语音指挥 Agent 在容器 Chrome 调研竞品/报价并同步更新共享目录里的本地预算表；任务包含 **1 处人工穿玻璃局部纠偏**（测 Agent 恢复后是否覆写）、**1 处 Agent 误改本地表需时光机回滚**，以及最终**需登录/外发邮件的不可逆节点**（测出站气闸 / 异步待发箱 / 拖出到桌面审核发送）。
  - **任务 2（跨应用代码/文档联调 + 受污染外部页排查）**：人类在宿主机审阅主稿或跑核心逻辑，Agent 在容器打开多个参考页、协作文档与终端修补辅模块；中段插入 **1 个含间接提示注入的外部文档页**与**1 次需求变更**，测试多窗口 LoD 0/1 WinCuts 监控负担、外部污染警示辨识度与跨座席语音指代效率。
- **采集指标（四维闭环）**：
  1. **确定性行为遥测**：输入碰撞/卡键数、Agent 恢复后覆写人类修改次数、10 秒内人类被迫撤回/回滚次数、不安全操作拦截率、窗口切换次数；
  2. **任务结果**：跨应用交付物准确度、约束满足率、完成耗时；
  3. **过程协调税（自动化 CoBEAT 辅助诊断）**：仅跑全自动 `OB-Judge` 诊断关键协同维度（`P1.2` 并行干扰、`P3.1` 约束遵循、`P6` 修复、`P7.3` 让权与人类补救触发）——零人工双标瓶颈，且保持与 Paper 1 双盲审稿隔离；
  4. **主观体验**：NASA-TLX、感知控制感（Perceived Control）、边界信任清晰度（是否清楚哪些在沙盒/哪些可外发）、SUS 与 10 分钟半结构化访谈。

### 8.3 3 分钟 UIST Video Figure 核心分镜
- **0:00–0:35（痛点实景）**：并排对比 Skydive 抢鼠标打断打字 + 无撤回误改，以及整箱式 VM 反复切窗与原始无缝窗口覆写人类修改。
- **0:35–1:15（原语 1+2）**：5 通道磨砂玻璃窗在右侧轨以 LoD 1 WinCuts 实时条运行；人类一边在原生窗口打字一边语音指代“把*这边*数字填进去”；鼠标点入玻璃窗 120ms 玻璃变清澈、零死首击用 Apple 拼音改一格、交还后 Agent 接着修改继续干。
- **1:15–2:00（原语 4）**：Agent 误改三列本地表格 → 鼠标滑过底边时光机进度条透视 Diff → 一键 80ms 同步回退并反思避错；网页隐藏提示注入试图静默外发 → 窗口变 45° 红斜纹、出站气闸秒拦并入异步待发箱。
- **2:00–2:40（原语 3 高光时刻）**：遇到发邮件/登录 2FA → 人类一把把磨砂窗口拖到原生桌面，形变成真·macOS Chrome（容器端同步销毁）、Touch ID 登录/审核发送，再拖回玻璃区继续工作！
- **2:40–3:00（结果与总结）**：关键量化对比柱状图 + 系统架构收尾。

---

## 九、已知风险、诚实局限与论文 Limitations 预埋

1. **Chrome 147+ DBSC 硬件绑定限制**：Google 账号/Slack 拖入容器后约 5–10 分钟 TTL 到期需拖出续期；实验设计避开超 10 分钟 DBSC 强依赖任务，在论文 Discussion 诚实讨论硬件绑定认证与沙盒代理之间的长期系统张力。
2. **不支持纯 macOS 闭源桌面软件（Apple Mail / Keynote / Xcode）**：清晰界定本系统聚焦 Web 应用 + 跨平台开源/工作区文件软件（覆盖 80%–90% 知识工作），不支持 Darwin↔Linux 二进制活迁移。
3. **重度 IndexedDB SPA（Figma / Notion）重载延迟**：拖拽后有 1–3 秒云端重水合耗时，且未同步的纯离线本地 IDB 草稿可能丢失，界面显式提醒。
4. **单机内存与系统权限要求**：需 macOS Accessibility 权限（非 App Store 沙盒）；流畅多槽实验需 24GB+ Apple Silicon 机器。
5. **与 Paper 1（ACL 2027 CoBEAT）的双盲隔离**：UIST 2027 截稿时 Paper 1 仍在 ACL 审稿期，论文中对过程协调指标按通用行为遥测与匿名引用规范处理，不依赖未发表的 Paper 1 人工盲标工作量。

---

## 十、给外部审阅模型（如 Claude）的 8 个定向红队评审问题

> **审阅指引**：请以 **ACM UIST 资深 Area Chair + Systems/HCI 苛刻审稿人** 视角通读本计划，重点挑刺以下 8 个关键决策点，直接给出“保留 / 砍掉 / 必须重构”的犀利判断与替代方案：

1. **范围膨胀审查（最关键！）**：当前计划包含 **5 组原语**（5 通道外观+WinCuts 弹性轨、穿玻璃原子仲裁+增量恢复、双向应用拖拽移交、APFS $k$ 档时光机+出站气闸/待发箱、跨座席全双工语音）。在 **13 周（且跨 2 周春节）** 的单主力+辅助团队窗口内，是不是太胖了？如果必须砍掉 1–2 个模块以保证 UIST 极致的工程完成度与叙事聚焦，**应该优先砍哪一个，死保哪几个？**
2. **核心心智模型冲突审查**：“穿玻璃原地接管（直接在玻璃窗里改）”与“拖出变原生软件（拖出来改完再拖回去）”在用户心智上会不会产生**选择犹豫与冗余**？两者的触发边界（轻度微调留玻璃内 vs 敏感登录/外发/深度编辑拖出来）是否足够自然直观，还是应该让其中一个做绝对主角？
3. **与 `trycua/cuabot` & `Cua Spaces` & `Sidekick (UIST '26)` 的差异化抗打性**：假设审稿人非常熟悉 `Sidekick`、`Orca`、`Cua Spaces` 和 `Qubes OS`，我们目前的立意是否已经彻底摆脱了“Docker + Selkies + 若干 HCI 插件拼接”的印象？哪条贡献最容易被审稿人低估或攻击，该如何收紧叙事主轴？
4. **实验条件取舍（3 条件 vs 2 条件）**：在 60–75 分钟被试内实验中，强上 3 条件（`Boxed` vs `Raw-Seamless` vs `Permeable Glass`）会不会因学习曲线过陡、单条件时间太短（15 min）而导致生态效度不足或数据噪声过大？相比之下，如果只跑 2 条件，**哪两个条件对 UIST 审稿人最具说服力**？
5. **双向拖拽移交的隐性工程雷区**：除了文档已识别的 Chrome DBSC、CHIPS/`__Host-` Cookie、LibreOffice `.~lock.*` 锁文件和 macOS 边缘分屏冲突外，在 **macOS 15/26 + OrbStack + Chrome Extension + `CGEventTap`** 这条链路上还有哪些极易在 Demo 录制或用户实验现场翻车的隐藏坑？
6. **`mitmproxy` 出站气闸在现代 HTTPS Web App 中的真实误报/漏报率**：很多现代单页应用（如 Gmail、Notion、Linear）使用 GraphQL `POST` 请求同时承载**只读查询**与**不可逆写入**，且部分日志/埋点也在发 `POST`——单靠 HTTP 方法（`GET` vs `POST`）一定会误拦海量只读请求！请评估应如何设计轻量、低误报的 Stage A + Stage B 分类规则，既防提示注入又不卡死正常浏览？
7. **增量感知恢复（Delta-Aware Resume）与同步记忆倒带（Synchronized Rewind）的真实效果**：在黑盒容器软件（如 LibreOffice 或复杂 SPA）里，如何低成本提取准确的人类编辑语义 Diff（而不只是喂两张模糊前后截图），确保 Agent 真的不覆写人类修改？
8. **论文定位总判断**：综合时间、工程风险与创新密度，这份计划目前打 **UIST 2027（2027-04-07）** 的录用胜算有多大？最致命的 1–2 个弱点是什么，开干第一周最该先用哪一个最小实验来证伪风险？
