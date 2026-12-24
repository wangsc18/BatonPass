# Security Model & Policy — BatonPass

本文档说明 **BatonPass** 的威胁模型、真实安全边界、隐私数据生命周期以及安全漏洞报告方式。

---

## 1. 信任边界与威胁模型

| 组件 / 边界 | 信任假设 | 实际提供的保证 | 明确不提供的保证 |
| --- | --- | --- | --- |
| **本机 MCP / SDK 客户端 → Electron 宿主** | 同宿主机用户下受信任的外部 Agent 客户端 | `~/.batonpass`（`0o700`）与 `live.json`/UDS（`0o600` + 非 symlink + 属主校验）；标准 MCP 表面仅暴露 **15 个**工具（10 Web + 5 VM），零 `approve`/文件夹授权/围栏写/投喂/拖出/倒带写工具 | 同一宿主机用户下的任意进程若能读 `live.json` 则共享客户端权限；不提供宿主机多租户隔离 |
| **隔离 Web 座席** | 网页内容、第三方脚本与模型输出均不可信 | 独立内存分区（不读用户 Chrome/Safari Profile）、独立 `utilityProcess` L4 代理（禁 IP/私网/云元数据/本地代理端口）、L7 跨站写/外泄拦截、Stage A 点击前审批 | Web 座席 ≠ 完整 OS 虚拟机隔离；跨域 `<iframe>` 内部控件无法由顶层 Stage A 探针穿透 |
| **隔离虚拟 macOS 座席（VM）** | 模型输出、Guest 内文档、文件名与网页不可信；宿主内核与受信任 UI 可信 | 控制通信经 `AF_VSOCK:52910`（不依赖 SSH/TCP）；宿主文件投喂在同卷未挂载私有 `.staging` 完成 fail-closed 清洗与复核后再原子发布；反向拖出物理限定于 Swift 宿主内部手势（`hostInternalOnlyMethods`，0 MCP 暴露） | VM 默认挂载 Apple `VZNATNetworkDeviceAttachment` 提供访客网络，**Web L4/L7 气闸不拦截 VM 内部出站网络**；若 Guest 系统被完全攻陷，强边界仅来自宿主机授权目录与资源隔离 |
| **接管、录制与倒带** | 人与受管 Agent 协作 | `Human`/`Paused` 态禁止受管观察并隐藏活跃锁/围栏/轨迹；接管或倒带后迟到的旧代命令输出会被丢弃且不入缓存；被动轨迹录制与过程树节点桌面缩略图（像素留存）**默认全部关闭**（新装与升级后均默认关，关闭时现场直播观看正常，开启需人工显式操作；截屏在途若发生快速接管再交还导致 `floorEpoch` / `thumbnailGeneration` 变化或焦点敏感/未知即丢弃旧帧，Guest 焦点为敏感或未知（AX 失败/超时）时 fail-closed 致盲（`charCount=0`））；恢复通过统一 `WorkspaceCoordinator` 持久化事务日志与逆序补偿，还原前复核并发漂移、还原后核验终态并保留 `.git/` | 倒带仅恢复已授权的可写共享目录文件内容并向受管客户端发出 `REWIND_DIRECTIVE_PENDING`，**不回滚**虚拟 macOS 系统盘、App 进程内存、已发远端网络副作用或黑盒模型私有上下文；受管客户端之外的虚拟机内黑盒 App 不受宿主机 `vm.act` 指针围栏硬拦截 |
| **外部 Agent 自带工具** | 宿主机配置由用户负责 | — | 若你同时给同一 LLM 挂载宿主机 Shell/文件/网络工具，它们绕过 BatonPass 所有策略 |

---

## 2. 隐私与本地数据生命周期

- **运行态与配置**：`~/.batonpass/`（`0o700`）存放 `live.json`、`config.json`、`folders.json`、`restore-journal.json`（均 `0o600`）与 APFS 目录快照 `snapshots/`。卸载时可通过 `npm run app:uninstall -- --purge-data` 清理。
- **隔离投喂区**：`~/Library/Caches/BatonPass/membrane-inbox/<vmId>`（`0o700`），私有暂存目录 `.staging/` 在同卷但绝不挂载进虚拟机，批次完成后自动清理。
- **虚拟 macOS 磁盘**：默认位于 `~/Library/Application Support/BatonPass/vms/`（或在 VM Studio 中指定的外置 APFS 卷），严格禁止作为共享文件夹挂载给 Guest。
- **被动轨迹录制与桌面缩略图（像素留存）**：**新装与升级后均默认关闭**（关闭时玻璃窗实时画面观看完全正常，文件检查点与协作事实不受影响）；仅在你显式开启后才启动 Guest 端 `.listenOnly` 采集或宿主机本地 320px 节点缩略图采集；缩略图仅存于宿主机本地并受 `floorEpoch` / `thumbnailGeneration` / `seatInstanceId` / `workspaceRevision` / 未知焦点 fail-closed 保护（快速接管再交还时的在途旧帧绝不被采纳），且绝不暴露给外部 MCP、Guest `bp.*` 或 JSONL 导出；关闭录制时等待 Guest 回执并如实区分「已停 / 待确认 / 状态未知」；导出 JSONL 前剔除缩略图、`hostPath` 与常见密钥格式。
- **本地开发代码签名**：`npm run setup:codesign` 仅用于开发者减少重编 Guest Agent 后的重复 TCC 授权，不用于公开发行软件分发；生产分发应使用独立 Apple Developer 签名与公证（Notarization）。

---

## 3. 安全漏洞报告

如果你在 BatonPass 中发现安全边界绕过、隐私泄漏或文件完整性缺陷：
1. 请勿在公开 Issue 中直接披露未修复的利用细节；
2. 请通过仓库 GitHub Security Advisory（或直接联系维护者）私下提交复现步骤、影响范围与环境版本（macOS / Electron / Node 版本）；
3. 我们会在确认后优先修复并补充可复现自动化回归测试。
