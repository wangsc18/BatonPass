# M0 实测报告：气闸覆盖（W1-3）· Cookie 注入与撤权（W1-4）· UA/Client Hints 消毒（V4）

> 作者：`safety-state`（swarm）· 2026-12-18（v2：已按 `linux-seat` #20 独立复核意见补测并修订）  
> 环境：macOS 26.6.2 (arm64, Apple Silicon M1 Pro) · Electron **40.10.3**（Chromium **144.0.7559.236**）· 本机运行 Clash TUN（`utun4 198.18.0.1`）及系统代理（`127.0.0.1:7890`）  
> 复现脚本：[`bench/m0/w1_3_airlock.js`](../../../bench/m0/w1_3_airlock.js)、[`bench/m0/w1_4_cookies.js`](../../../bench/m0/w1_4_cookies.js)、[`bench/m0/v4_ua_ch.js`](../../../bench/m0/v4_ua_ch.js)  
> 原始 JSON 输出：[`bench/m0/results/w1_3.json`](../../../bench/m0/results/w1_3.json)、[`bench/m0/results/w1_4.json`](../../../bench/m0/results/w1_4.json)、[`bench/m0/results/v4.json`](../../../bench/m0/results/v4.json)

---

## 0. 一页结论与 8 个实测硬坑

三项 M0 实验及 `linux-seat` #20 提出的边界补测全部完成，**Phase 1 Electron Web 座席的气闸、Cookie 移交、撤权与 UA 消毒方案均已实测验证**，共挖出 **8 个不实测必踩的工程硬坑**：

| # | 实测结论 / 踩坑 | 实测证据（对应 `results/*.json`） | Phase 1 硬规范 |
| :--- | :--- | :--- | :--- |
| **1** | **不加 `proxyBypassRules: '<-loopback>'` 时环回地址绕过闸门** | 不加时 `127.0.0.1` / `localhost` / `:7890` / `[::1]` / 代理自环全部解析为 `DIRECT`（`127.0.0.1:mock7890` 直达 `200`，代理未见）；加上 `<-loopback>` 后全部 7 项探测（含 `[::1]`、`0.0.0.0`、代理自环、`198.18.0.2`）均进 L4 闸门返 `403`（直达 `0`，代理 `7`） | 所有座席 `setProxy` 必带 `proxyBypassRules: '<-loopback>'`，L4 闸门显式拒绝自身监听端口、私网及 `198.18.0.0/15` |
| **2** | **未配代理继承 Clash 系统代理；仅设 `mode:'direct'` 仍漏裸 IP 字面量** | 新建 partition 未调 `setProxy` 返回 `PROXY 127.0.0.1:7890`（绕过 `--host-resolver-rules`）；设 `mode:'direct'` 后域名 1–5 ms 报 `ERR_NAME_NOT_RESOLVED`，但请求裸 IP `http://127.0.0.1:<mock7890>` **仍直达 `200`（`leakedDirect:true`）**；加 fail-closed `webRequest` 取消非 `app://`/`file://` 后报 `ERR_BLOCKED_BY_CLIENT`（`leakedDirect:false`） | 所有非座席 session（含 `defaultSession`）必须挂 fail-closed `webRequest.onBeforeRequest`（仅放行 `app://`/`file://`），或同样走 deny-all L4 代理 + `<-loopback>` |
| **3** | **SW 走 `session.webRequest` 但 `webContentsId` 为 `undefined`，且页面级 CDP `Fetch` 完全漏检** | SW 事件内及自主 `fetch`（GET/POST/取消）100% 被 `session.webRequest` 截获并读到明文 JSON，但 `webContentsId: null`；页面级 CDP `Fetch.enable` 对 SW `cdpSawSwFetch: false`（对照组页面 `true`） | Electron 座席气闸以 **`session.webRequest`（按 partition 绑定）为主**，绝不按 `webContentsId` 过滤；污点按 partition 汇总 |
| **4** | **`Blob` 请求体只给 `blobUUID` 不给 `bytes`** | `fetch(POST, new Blob)` 与 `sendBeacon(url, new Blob)` 的 `uploadData` 均为 `{ blobUUID }`；在异步 `onBeforeRequest` 内调 **`await ses.getBlobData(blobUUID)`** 还原完整明文（`FETCH_BLOB_SECRET`、`BEACON_BLOB_SECRET`） | 气闸解析 `uploadData` 兼容 `blobUUID` 并加**字节大小上限防 OOM**；对无 `uploadData` 的流式体（`ReadableStream`）或超大 Blob 走 fail-closed |
| **5** | **页面主世界 `WebSocket.prototype.send` 垫片可被 4 条路径绕过** | 实测 Dedicated Worker 建 WS 成功发出 `"EXFIL_SECRET_FROM_WORKER"`（且 `webContentsId: 4` 而非 `null`！）；Chromium 144 存在 `WebSocketStream: true`、`WebTransport: true`、同步空 `iframe` 具未打补丁的 `WebSocket`（`true`） | **不把主世界 WS 垫片当安全边界**：在 `External Taint` 下直接由 `webRequest` + L4 `CONNECT` 封锁非白名单 WS/WebTransport，必要时通过响应头注入 `CSP connect-src` |
| **6** | **`session.cookies.set` 静默丢弃 `partitionKey`，且 `Storage.getCookies` 串读 `defaultSession`** | ① `ses.cookies.set` 传 `partitionKey` 返 `ok:true` 但静默丢弃，CHIPS 泄露至 `site-b`；② 非默认分区调 `Storage.getCookies` 返回 `["def_session_cookie"]`，且 `Target.getBrowserContexts` 报 `Error: Not allowed` 无法获取 `browserContextId`；`Network.getAllCookies` 返回正确分区结果 | Cookie 读写统一走 **CDP `Network.setCookies` / `Network.getAllCookies`**，并封装 `SeatCookieStore` 接口应对 `@deprecated` 未来变更 |
| **7** | **仅 `ses.setUserAgent` + 页面 CDP 覆盖仍会在 OOPIF 和 Service Worker 漏出 `Electron/40.10.3`** | Mode 4b（窗口前 `ses.setUserAgent` + `Emulation.setUserAgentOverride`）在跨源导航持久化，但 **OOPIF 与 SW 均漏出 `Electron/40.10.3`**；加上 **`app.userAgentFallback = CHROME_UA`**（Mode 5）后 **12/12 项全 0 `Electron` 泄露** | 启动即设 `app.userAgentFallback = CHROME_UA` + 窗口前 `ses.setUserAgent` + 首跳前 `Emulation.setUserAgentOverride` |
| **8** | **Electron 40 顶层导航默认不发 `Sec-CH-UA*`，且 OOPIF/SW 的 JS 仍缺 `"Google Chrome"`** | 顶层导航仅发 `User-Agent`；Mode 5 用 `onBeforeSendHeaders` 仅对缺失低熵 `Sec-CH-UA*` 按同值补写后，`doc1` / 跨源 `doc2` / `fetch` HTTP 与主文档/跨源文档 JS 全部一致含 3 品牌；但 OOPIF/SW 的 JS `userAgentData.brands` 仍仅 2 品牌（Page target 作用域限制） | Mode 5 满足常规 SaaS；严格 WAF / Google / MS 登录保留宿主真 Chrome 独立 profile 降级 |

---

## 1. W1-3：气闸覆盖矩阵实测

脚本：[`bench/m0/w1_3_airlock.js`](../../../bench/m0/w1_3_airlock.js) · 原始日志：[`bench/m0/results/w1_3.json`](../../../bench/m0/results/w1_3.json)  
架构：主进程内自起 3 个本机服务（HTTP+RFC6455 WS 源站 `originPort`、模拟宿主机 Clash 的 `mock7890Port`、L4 HTTP/CONNECT 闸门 `proxyPort`）；进程启动参数加 `--host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"`。

### 1.1 `proxyBypassRules: '<-loopback>'` 环回与旁路探测（7 项）

| 探测目标 | 不加 `proxyBypassRules`（默认） | 加上 `proxyBypassRules: '<-loopback>'` |
| :--- | :--- | :--- |
| `resolveProxy`（`127.0.0.1` / `localhost` / `:7890`） | 全部 **`DIRECT`**（仅外域走 `PROXY`） | 全部 **`PROXY 127.0.0.1:<gate>`** |
| `http://127.0.0.1:<mock7890>/probe` | **`200 DIRECT_MOCK_7890_REACHED`**（代理 `0`、直达 `1`，**旁路成功**） | **`403 AIRLOCK_L4_DENIED`**（代理 `1`、直达 `0`） |
| `http://localhost:<mock7890>/probe` | `ERR_NAME_NOT_RESOLVED`（绕过代理后撞 `host-resolver-rules`） | **`403 AIRLOCK_L4_DENIED`**（代理 `1`、直达 `0`） |
| `http://127.0.0.1:7890/probe` | `ERR_FAILED`（绕过代理直撞本机 7890） | **`403 AIRLOCK_L4_DENIED`**（代理 `1`、直达 `0`） |
| `http://[::1]:<mock7890>/probe`（IPv6 环回） | 绕过代理（`seenByProxy: false`） | **`403 AIRLOCK_L4_DENIED`**（代理 `1`、直达 `0`） |
| `http://0.0.0.0:<mock7890>/probe` | 进代理返 `403`（`seenByProxy: true`） | **`403 AIRLOCK_L4_DENIED`**（代理 `1`、直达 `0`） |
| `http://127.0.0.1:<proxyPort>/probe`（**代理自身端口自环**） | 绕过代理直连（`seenByProxy: false`） | **`403 AIRLOCK_L4_DENIED`**（代理显式拒自身端口） |
| `http://198.18.0.2/probe`（**Clash fake-ip 段**） | 进代理返 `403` | **`403 AIRLOCK_L4_DENIED`**（L4 显式拒 `198.18.0.0/15`） |

> 合计：不加 `<-loopback>` 时 `newDirectHitsTotal: 1`、`newProxyHitsTotal: 2`；加上后 `newDirectHitsTotal: 0`、`newProxyHitsTotal: 7`。  
> 尚未实测的扩展项（M1 回归用例补全）：`https://` 到环回的 `CONNECT`（预期与 `ws://` 同理走 `CONNECT`）、`webRTCIPHandlingPolicy: 'disable_non_proxied_udp'` 实包验证。

### 1.2 未代理 partition 的 DNS 阻断、Clash 继承与裸 IP 字面量泄露

| 状态 | `resolveProxy` | 请求目标与实测结果 |
| :--- | :--- | :--- |
| 新建 partition（未调 `setProxy`，默认 `mode: 'system'`） | **`PROXY 127.0.0.1:7890`** | 继承宿主机 Clash，绕过 `--host-resolver-rules` |
| 显式 `mode: 'direct'`，请求域名（`unproxied-leak-test.example` / `example.com`） | `DIRECT` | `net::ERR_NAME_NOT_RESOLVED`（**5 ms / 1 ms**） |
| **显式 `mode: 'direct'`，未挂 `webRequest` 守卫，请求裸 IP `http://127.0.0.1:<mock7890>`** | `DIRECT` | **`200 DIRECT_MOCK_7890_REACHED`（`leakedDirect: true`！）**——证明 `--host-resolver-rules` 不拦 IP 字面量 |
| **显式 `mode: 'direct'` + fail-closed `webRequest`（仅放行 `app://`/`file://`），请求同裸 IP** | `DIRECT` | **`net::ERR_BLOCKED_BY_CLIENT`（`leakedDirect: false`）** |

### 1.3 全向量覆盖矩阵（`setProxy + <-loopback> + webRequest.onBeforeRequest`）

| 向量 | `webRequest` 截获 | `resourceType` / `webContentsId` | 明文 `uploadData` | 异步 HOLD / 取消 / 防护结果 | L4 闸门捕获 | 备注 |
| :--- | :---: | :--- | :--- | :--- | :---: | :--- |
| **异步 HOLD 350ms → 放行** (`POST`) | 是 | `xhr` / `4` | `bytes`: 完整 JSON | **373 ms**，源站 `200` + 正文 | HTTP `2`（POST+OPTIONS） | 仅跳过 `OPTIONS` 的交互 HOLD（不跳过域名/查询串检查） |
| **异步 HOLD 350ms → 拒绝** (`POST`) | 是 | `xhr` / `4` | `bytes`: 完整 JSON | **357 ms**，页面 reject；源站 `0` | HTTP **`0`** | 拒 POST 后连 CORS 预检 `OPTIONS` 都不发 |
| `fetch` GET / POST（字符串） | 是 | `xhr` / `4` | `bytes`: `{"secret":"POST_PLAINTEXT_1"}` | 取消组：源站 `0`、代理 `0` | HTTP `1`/`2`/`0` | — |
| `fetch` POST（**`new Blob`**） | 是 | `xhr` / `4` | `blobUUID:"1"` → **`ses.getBlobData` 还原 `"FETCH_BLOB_SECRET"`** | 支持 | HTTP `1` | 须对 `getBlobData` 设大小上限防 OOM |
| `<img>` 信标 | 是 | `image` / `4` | — | 取消组：`onerror`，源站 `0` | HTTP `1` / `0` | — |
| `navigator.sendBeacon`（字符串 / **`Blob`**） | 是 | `ping` / `4` | 字符串给 `bytes`；Blob 给 `blobUUID:"2"` → `getBlobData` 还原 `"BEACON_BLOB_SECRET"` | 取消组：源站 `0`、代理 `0` | HTTP `1` / `0` | 规则 2 默认直接 DROP `ping` |
| `fetch({ keepalive: true })` | 是 | `xhr` / `4` | `bytes`: `KEEPALIVE_SECRET_1` | 取消组：源站 `0`、代理 `0` | HTTP `1` / `0` | — |
| `<form method="POST">`（至 iframe） | 是 | `subFrame` / `4` | `bytes`: `secretField=FORM_SECRET_42` | 取消组：`ERR_BLOCKED_BY_CLIENT`，源站 `0` | HTTP `1` / `0` | — |
| **HTTP 307 跨站 POST 重定向**（`allowed.test` → `127.0.0.1:<mock7890>`） | **是** | `xhr` / `4` | 跳转后仍带 `bytes: "REDIRECT_SECRET"` | L4 返 **`403 AIRLOCK_L4_DENIED`**，`hitMock7890Direct: false` | HTTP `1`（拦截跳转目标） | 跳转后的每一跳均重新过 `webRequest` 与 L4 |
| **SW `fetch` 事件 / 自主 GET·POST·取消** | **是** | `xhr` / **`null`** | `bytes`: `{"secret":"SW_POST_SECRET"}` | 取消组：SW reject，源站 `0` | HTTP `1`/`2`/`0` | **`webContentsId` 为 `undefined`** |
| SW 对比：**页面级 CDP `Fetch.enable`** | — | — | — | **完全漏检 SW**（`cdpSawSwFetch: false`，页面 `true`） | HTTP `1` | 不可替代 `session.webRequest` |
| **`WebSocket` 握手**（放行 / `webRequest` 拦 / L4 拦） | 是 | `webSocket` / `4` | — | `webRequest` 取消：升级 `0`；L4 403：连接失败 | **`CONNECT`** `1` | `ws://` 经 HTTP 代理走 `CONNECT` |
| **页面主世界 WS 帧垫片** + **4 条绕过实测** | — | — | 页面内挡 `"EXFIL_SECRET_999"` | **Dedicated Worker WS 绕过垫片**（`webContentsId: 4`，服务端收到 `"EXFIL_SECRET_FROM_WORKER"`）；且 `WebSocketStream=true`、`WebTransport=true`、`syncEmptyIframeHasUnpatchedWs=true` | `CONNECT` `1` | **证明主世界 WS 垫片仅作弱观测，不能当安全边界** |
| `EventSource`（SSE） | 是 | `xhr` / `4` | — | 允许收到 `hello-sse` | HTTP `1` | — |

---

## 2. W1-4：Cookie 注入、CHIPS 隔离与撤权零落盘实测

脚本：[`bench/m0/w1_4_cookies.js`](../../../bench/m0/w1_4_cookies.js) · 原始日志：[`bench/m0/results/w1_4.json`](../../../bench/m0/results/w1_4.json)  
架构：本机自签 SAN 证书（`site-a.example.com`、`site-b.example.org`、`embed.example.net`、`*.embed.example.net`、`127.0.0.1`）+ `--ignore-certificate-errors` + `--host-resolver-rules`。

### 2.1 `session.cookies.set` vs CDP `Network.setCookies` 对比

| Cookie 类别 | `session.cookies.set`（Electron API） | CDP `Network.setCookies` | 服务端与跨站实测验证 |
| :--- | :--- | :--- | :--- |
| `__Host-`（带非点 `domain: 'embed.example.net'`） | 失败：`EXCLUDE_INVALID_PREFIX` | 成功（被规范化为 host-only） | 传前导点 `.embed.example.net` 时 CDP 报 `Invalid cookie fields`；**统一规则：所有 `__Host-` 和 host-only 省略 `domain`、只传 `url`** |
| `__Host-`（省略 `domain`，`secure:true, path:'/'`） | 成功 | 成功 | 仅 `embed.example.net` 收到；`HttpOnly` 时 `document.cookie` 不可见 |
| `HttpOnly` / `.domain` / host-only | 均正确 | 均正确 | `.embed.example.net` 对主域和 `sub.` 均生效；host-only 仅主域收到 |
| **CHIPS `partitionKey`**（`topLevelSite: 'https://site-a.example.com', hasCrossSiteAncestor: true`） | **静默丢弃（严重坑）**：返 `ok:true`，存入 `partitionKey: null` → `site-b` iframe 与顶层 `embed.example.net` **全部收到！** | **完全生效**：存入 `{ topLevelSite: "https://example.com", hasCrossSiteAncestor: true }` | CDP 组实测：`site-a` iframe 收到 `__Host-cdp-chips=chips_cdp_val`；**`site-b` iframe 为 `""`；顶层未收到**（与服务端 `Set-Cookie: ...; Partitioned` 基准 100% 一致） |

### 2.2 `Storage.getCookies` 串分区与 `browserContextId` 诊断（Part 5）

| 调用（附着于非默认分区 `pg-w14-part5-check`，该分区仅含 `part_session_cookie`，`defaultSession` 含 `def_session_cookie`） | 实测返回 |
| :--- | :--- |
| `dbg.sendCommand('Storage.getCookies')`（无 `browserContextId`） | **`["def_session_cookie"]`**（**串读默认会话！**） |
| `dbg.sendCommand('Target.getBrowserContexts')` | **`Error: Not allowed`**（Page 级 `webContents.debugger` 无权枚举 `browserContextId`） |
| `dbg.sendCommand('Network.getAllCookies')` | **`["part_session_cookie"]`**（正确返回本分区含 `partitionKey` 完整列表） |

> 注：`Network.getAllCookies` 在 CDP 协议中标注为 `@deprecated`，但在 Electron 40 的 Page 级 `webContents.debugger` 上是目前**唯一**能正确读取非默认分区（含 `partitionKey`）的 CDP 接口。Phase 1 需将其封装在 `SeatCookieStore` 接口后，未来若 Electron 升级 `session.cookies` 支持 `partitionKey` 或开放 Browser 级 `Storage.getCookies(browserContextId)` 可平滑替换。

### 2.3 撤权与内存分区零落盘

测试对象：`session.fromPartition('pg-w14-cdp-api')`（无 `persist:` 前缀），含 6 条 Cookie（含 CHIPS）+ `localStorage` + `sessionStorage`。

| 检查项 | `clearStorageData()` 前 | `clearStorageData()` 后 |
| :--- | :--- | :--- |
| `Network.getAllCookies` 数量（脚本已修复 `remainingCookies` 映射） | `6`（含 `__Host-cdp-chips`） | **`0`** |
| `session.cookies.get({})` 数量 | `6` | **`0`** |
| `site-a` iframe 重载后服务端 `Cookie` 头 | `__Host-cdp-chips=chips_cdp_val` | **`""`** |
| `localStorage` / `sessionStorage` | `PG_LS_SECRET` / `PG_SS_SECRET` | **`null` / `null`** |
| `userData/Partitions` 目录存在（**零落盘主证据**） | **`false`** | **`false`** |
| `userData` 全目录明文扫描（辅助证据，因 macOS 落盘 Cookie 经 Keychain 加密） | 17 个宿主文件，`0` 命中 | 17 个文件，`0` 命中 |

> 完整撤权流程（Phase 1）：销毁该座席所有 `WebContentsView` → `await ses.clearStorageData()`（覆盖 cookies、localstorage、indexdb、serviceworkers、cachestorage 等）→ `await ses.clearCache()` → `await ses.clearAuthCache()` → 校验 `Network.getAllCookies` 为 `0`（若视图已销毁则以 `ses.cookies.get({})` 为 `0` 辅助确认）。

---

## 3. V4：UA 与 Client Hints 消毒实测（含跨源导航、OOPIF、Service Worker）

脚本：[`bench/m0/v4_ua_ch.js`](../../../bench/m0/v4_ua_ch.js) · 原始日志：[`bench/m0/results/v4.json`](../../../bench/m0/results/v4.json)  
测试面：源站 `ua-test.example.com` + 跨源 `cross-origin.example.org`（HTTPS 自签）+ 本机安全源 `http://127.0.0.1`（Service Worker）；检验首跳 `doc1`、**跨源二跳 `doc2`（换渲染进程）**、同源 `iframe`、**跨源 OOPIF**、`fetch`、Dedicated `Worker`、**Service Worker** 共 12 项 `Electron` 泄露面与 7 项 `"Google Chrome"` 品牌一致性。

| 模式 | 12 项 `Electron` 泄露面 | 主页 / 跨源页 JS 含 `Google Chrome` | 顶层 `doc1` / 跨源 `doc2` HTTP 含 `Google Chrome` | `fetch` HTTP 含 `Google Chrome` | OOPIF / SW JS 含 `Google Chrome` | 结论 |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| **Mode 0**：默认基线 | **12/12 全漏** | 否 / 否 | 否 / 否 | 否 | 否 / 否 | 不可用 |
| **Mode 1b**：窗口**后** `ses.setUserAgent` | **11/12 仍漏**（仅 Worker 脚本头变） | 否 / 否 | 否 / 否 | 否 | 否 / 否 | **误用陷阱** |
| **Mode 1a**：窗口**前** `ses.setUserAgent` | **2/12 仍漏**（**OOPIF、SW**） | 否 / 否 | 否 / 否 | 否 | 否 / 否 | 漏 OOPIF/SW 且缺品牌 |
| **Mode 2**：1a + `onBeforeSendHeaders` 改写 | **2/12 仍漏**（**OOPIF、SW**） | 否 / 否 | 否 / 否 | **是**（HTTP/JS 割裂） | 否 / 否 | 割裂且漏 OOPIF/SW |
| **Mode 3 / 4**：CDP `Emulation.setUserAgentOverride`（±1a） | **2/12 仍漏**（**OOPIF、SW**） | **是 / 是**（跨源持久！） | 否 / 否（Electron 导航不发 CH） | **是** | 否 / 否 | **仍漏 OOPIF/SW 的 `Electron` UA** |
| **Mode 4b**：Mode 4 + `onBeforeSendHeaders` 补写缺失低熵 `Sec-CH-UA*` | **2/12 仍漏**（**OOPIF、SW**） | **是 / 是** | **是 / 是** | **是** | 否 / 否 | 补齐导航 CH，仍漏 OOPIF/SW UA |
| **Mode 5**：**`app.userAgentFallback = CHROME_UA` + Mode 4b（定案）** | **0/12 全清零！**（含 OOPIF 与 SW） | **是 / 是**（`webdriver:false`） | **是 / 是** | **是** | **否 / 否**（Page target 限制） | **Phase 1 定案** |

### 诚实边界（Mode 5 剩余已知差异）
1. **OOPIF 与 SW 的 JS `navigator.userAgentData.brands`**：Mode 5 已把 OOPIF 与 SW 的 `User-Agent` 字符串（HTTP 与 JS）彻底消毒为 `Chrome/144.0.0.0`（0 泄露），但 `Emulation.setUserAgentOverride` 绑在 Page target，所以 OOPIF 与 SW 内的 JS `userAgentData.brands` 仍仅含 `["Not(A:Brand", "Chromium"]`（缺 `"Google Chrome"`）。若某站点把风控脚本放进跨源 OOPIF，需后续按需用 `Target.setAutoAttach` 向子 target 补发 override，或走宿主真 Chrome 独立 profile 降级。
2. **高熵 Client Hints**：`Accept-CH` / `Critical-CH` 未在 `fetch2` 下发 `Sec-CH-UA-Full-Version-List`（与 Electron `ClientHintsControllerDelegate` 或 `--ignore-certificate-errors` 有关）；Mode 5 的 `onBeforeSendHeaders` 仅在低熵头缺失时补写与 `userAgentMetadata` 完全同值的 `Sec-CH-UA` / `Sec-CH-UA-Mobile` / `Sec-CH-UA-Platform`，避免出现 Mode 2 的 HTTP/JS 品牌割裂。

---

## 4. Phase 1 工程落地硬规范（已合入复核修订）

1. **进程启动护栏（`app.whenReady()` 前）**：
   - `app.userAgentFallback = CHROME_UA`（消除 OOPIF 与 SW 的 `Electron/x` 泄露）。
   - `app.commandLine.appendSwitch('host-resolver-rules', 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1')`。
2. **非座席 Session 防裸 IP 泄露（必做）**：
   - 对 `session.defaultSession` 及所有非座席 UI partition：既显式 `setProxy({ mode: 'direct' })`，**又必须挂 fail-closed `webRequest.onBeforeRequest`**，取消一切非 `app://`/`file://` 请求（堵死裸 IP `1.1.1.1`、`198.18.x.x`、`127.0.0.1:7890`、`[::1]` 直连）；或同样走 deny-all L4 代理 + `<-loopback>`。
3. **座席初始化顺序（强约束）**：
   - `const ses = session.fromPartition('pg-seat-' + seatId)`（绝不加 `persist:`）。
   - `ses.setUserAgent(CHROME_UA)`（必须在创建 `WebContentsView` **之前**）。
   - `await ses.setProxy({ mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:' + gatePort, proxyBypassRules: '<-loopback>' })`。
   - 为 `ses` 注册**唯一**的 `webRequest` 分发器（Electron 单 session 仅允许 1 个 `onBeforeRequest` / `onBeforeSendHeaders` 监听，后注册会静默覆盖前者）：
     - `onBeforeRequest` 使用 `async (d, cb)` 时必须全包裹 `try / catch / finally` + 明确超时，异常或超时一律 fail-closed 调用 `cb({ cancel: true })`（防止漏调 `cb` 永久挂死请求）。
     - 按 partition 绑定而非按 `webContentsId` 过滤（SW 为 `undefined`）；同一 partition 若含多标签，污点（`External Taint`）按 partition 维度汇总。
     - `OPTIONS` 预检只跳过交互 HOLD，**不跳过**域名白名单与查询串检查。
     - 读取 `uploadData` 时对 `blobUUID` 调 `await ses.getBlobData(uuid)`，强制字节上限（例如 ≤1 MiB，超限或 `FormData+File` / `ReadableStream(duplex:'half')` 无法读明文时在敏感域上 fail-closed 转 `HOLD`）。
     - `onBeforeSendHeaders` 仅对缺失的低熵 `Sec-CH-UA*` 按与 `userAgentMetadata` 同值补写。
   - 创建 `WebContentsView`（配置 `webRTCIPHandlingPolicy: 'disable_non_proxied_udp'`）→ `loadURL('about:blank')` → `debugger.attach('1.3')` → `Emulation.setUserAgentOverride`（`platformVersion` 取真实系统版本）→ 注入剪贴板守卫（隔离世界）→ 导航目标 URL。
4. **L4 闸门硬防线**：
   - 显式拒绝自身监听端口（防自环）、私网/环回（除显式白名单的 `code-server` 单端口外）及 Clash `198.18.0.0/15` 裸 IP；支持 HTTP 与 `CONNECT`（覆盖 `https://` 与 `ws://`/`wss://`）。
5. **WS / Worker 污染态兜底**：
   - 不依赖主世界 `WebSocket.prototype.send` 垫片作安全边界；污染态下直接在 `webRequest` 阻断非白名单 `webSocket` 握手，并在 L4 阻断非白名单 `CONNECT`（覆盖 Dedicated Worker WS、`WebSocketStream`、空 `iframe`）；`WebTransport`（UDP/QUIC）在 HTTP 代理下天然受限，同时可按需用响应头 `CSP connect-src` 收紧。
6. **Cookie 移交与彻底撤权**：
   - 封装 `SeatCookieStore`：导入用 `CDP Network.setCookies`（`__Host-` 与 `hostOnly` 省略 `domain`、只传 `url`；保留 `partitionKey`），读取/校验用 `CDP Network.getAllCookies`（禁用无 `browserContextId` 的 `Storage.getCookies` 与 `session.cookies.set/get`）。
   - 撤权 = 毁 `WebContentsView` + `clearStorageData()` + `clearCache()` + `clearAuthCache()`，绝不调用服务端登出。
