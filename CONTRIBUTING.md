# Contributing to BatonPass

欢迎参与 BatonPass 的开发与安全加固！提交代码前请先阅读以下工作区结构、校验命令与核心安全不变量。

## 工作区结构

本仓库使用 npm Workspaces 管理 4 个子包：

- `packages/protocol`（`@batonpass/protocol`）：共享类型、MCP 工具参数与 Zod schema（零运行时副作用）。
- `packages/policy`（`@batonpass/policy`）：`PolicyEngine`（`open-web` / `strict` 模式）、站点策略包、主机/路径防绕过匹配器与 Stage A 点击前风险分类器。
- `packages/core`（`@batonpass/core`）：`FloorArbiter` 五态机、`ApprovalManager` 单胜者事务锁、表单增量 Diff、`L4GateServer`、`~/.batonpass/live.json` 安全状态管理与 MCP stdio 桥接。
- `apps/batonpass`（`@batonpass/app`）：Electron 主进程宿主壳、玻璃窗/审批膜/Commit Card/Mini-HUD/Tray、图标生成与热联 `.app` 打包脚本。

## 构建与测试命令

```bash
# 首次拉取仓库（下载 Electron 45 二进制）
npm install
npm run setup:electron

# 全仓构建与类型检查
npm run build
npm run typecheck

# 沙盒安全的全仓单元测试（core + policy + app）
npm test

# 宿主机真实 UDS / L4 代理 Socket 集成测试（需要本地 bind 权限）
npm run test:sockets

# 重新生成图标 & 安装/验证热联 .app（测试时可加 -- --target /tmp/test-BatonPass.app --no-sign）
npm run icons:gen
npm run app:install
```

## 核心安全不变量（红线）

任何 PR 或重构**严禁破坏**以下不变量：

1. **零 `approve` MCP 工具**：MCP 表面严格限定在 10 个观测/操作/移交工具，绝不向外部 Agent 暴露审批放行接口或 `trustedUiNonce`；Mini-HUD 等精简视图同样不提供审批按钮。
2. **Guardrails-First 初始化**：每个座席必须使用独立内存分区（无 `persist:`），在创建 `WebContentsView` 与加载任意 URL 前完成 L4 授权、权限全拒、下载全拒、`setProxy(fixed_servers + <-loopback>)`、`webRequest` 拦截与 CDP 剪贴板隔离。
3. **非激活 `NSPanel` 零 `window.blur()`**：严禁对 macOS `type: 'panel'` 玻璃窗调用 `window.blur()`（会导致 z-order 闪烁与焦点卡顿）；退焦统一使用 `setFocusable(false)` 与显式前台宿主恢复。
4. **绝不读取或修改用户个人浏览器配置**：严禁接触用户本机 Chrome / Safari / Edge 的 Profile、Cookie 或密码库。
5. **租约与精确审批绑定**：`observe` 与 `act` 在每个 `await` 前后必须复验 `(epoch, docGen, seatInstanceId)`；Commit Card 放行必须校验精确 `businessFields`、`policyVersion`、`target` 与 `trustedUiNonce`，且 Stage A HOLD 超时须严格小于 MCP IPC 客户端超时。
6. **私有状态文件防符号链接与过宽权限**：`~/.batonpass` 强制 `0o700`，`live.json` / `config.json` 与 UDS socket 强制 `0o600` + `O_NOFOLLOW` + 属主校验；错误日志与 `--app` stdout 绝不泄露 bearer token。
7. **禁止提交个人绝对路径**：仓库中不得包含本地用户绝对路径或私钥/临时状态文件。
