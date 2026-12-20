# BatonPass Phase 2 架构、安全与创新评审

**评审日期** 2026-12-20 · **源码基线** `847bf12` · **评审包提交** `2be03ba` · **结论** 有条件批准研发，暂缓以“安全隔离、随时接管、可靠倒带”为承诺的公开发布。

依据 [Review Pack §7](../../BATONPASS_REVIEW_PACK.md#7-请-codex-重点审阅的-7-个定向问题)、[Phase 1 评审](PHASE_1_REVIEW.md)、[README](../../README.md) 和下列源码。当前 HEAD 相对指定基线只增加评审包。本文仅记录评审意见，未合入任何修复。所有优先级、阈值和路线安排均为评审建议。

## 决策摘要

**建议把“人接手纠偏后，Agent 从可核对的新状态继续”作为下一阶段的核心目标。** 优先让所有工作区恢复操作共用一套带日志的写入流程，再做可验证的恢复交接。暂缓根据输入来源识别人类的通用拦截方案。

| 发布对象 | 结论 | 理由 |
| --- | --- | --- |
| 自用和小范围研究，合成数据、可丢弃工作副本 | 有条件通过 | 已有可运行的接管、交还、轨迹、快照原型。明确标注 NAT、录制、共享目录及恢复范围，避开真实秘密和不可逆业务 |
| 外部开发者默认安装并挂载真实 RW 目录 | 暂缓 | 文件发布先于清洗、恢复缺少统一事务、异步回包跨过接管、录制和升级失败时状态不可信 |
| “任意黑盒物理硬拦截”“零隐私泄漏”“同步恢复模型记忆” | 否决这些表述 | 当前能控制的是受管请求和部分文件。Guest 内执行、模型私有上下文、远端副作用分属不同控制面 |

**证据等级**　「复测」指附录中执行过的隔离测试或合成实验。「静态」指可定位的代码行为。「推断」指必须满足特定并发、环境或权限条件的后果，未在真实 VM 上制造故障。「待测」指评审包自述或下一轮假设。P0 阻断对应危险能力的默认开放，P1 必须在扩大使用前解决。严重度按影响和默认可达性排序，不代表已发生安全事故。

**复核概况**　四个 TypeScript 工作区构建、类型检查通过。155 项 TS、16 项原生相关、13 项 Python 加 3 项独立回环集成测试均通过，合计 **187 项**。评审包的 183 项加上其另列的 Python UDS 1 项、独立套件 3 项即为本次口径。原生相关测试复用现有二进制副本。测试覆盖了真实文件系统、部分二进制自检、源码匹配及模拟 Guest，不能据此给出端到端安全认证。附录另有两组不计入总数的反例和微测。

**最影响决策的三条证据**　附录 B 在模拟交接中复现了旧命令结果跨代交付。第 1.2 节定位到 Inbox 先发布后清洗，以及多目录恢复失败后仍解除忙状态的路径。附录 C 用 256 个小文件测得创建快照中位数 23.96 ms。第 7 节据此把前两周留给安全与一致性修复。

## 1. §7.1 工程与安全深审

### 1.1 先界定谁有权做什么

`A` 表示 [apps/batonpass/src/main](../../apps/batonpass/src/main)，`C` 表示 [packages/core/src](../../packages/core/src)，`P` 表示 [packages/policy/src](../../packages/policy/src)，`H` 表示 [Swift VM Host](../../packages/macos-vm/Sources/batonpass-vmhost)，`G` 表示 [Swift Guest Agent](../../packages/macos-vm/Sources/batonpass-guest-agent)，`S` 表示 [原生构建脚本](../../packages/macos-vm/scripts)。下文文件名与行号均以 `847bf12` 为准。

```mermaid
flowchart LR
  Client["MCP or SDK client"] --> UDS["Local bearer and UDS"]
  UDS --> Web["Web floor and policy"]
  UDS --> VM["VM floor and policy"]
  Web --> Browser["Chromium seat"]
  Browser --> Gate["Web L4 and L7"]
  VM --> Host["Swift VM host"]
  Host --> Bridge["VSOCK"]
  Bridge --> Guest["Guest agent"]
  Guest --> Desktop["Guest desktop"]
  BlackBox["Other guest apps"] --> Desktop
  Desktop --> NAT["Guest NAT"]
  Desktop --> Share["Mounted RW folders"]
  Human["Host editor"] --> Share
  Studio["Studio and timeline"] --> Restore["Host snapshot and restore"]
  Restore --> Share
```

| 边界 | 本版有的保证 | 不应外推的保证 |
| --- | --- | --- |
| 本机客户端 → Electron | 默认单一 principal，UDS 和受限权限的发现文件，正式 MCP 工具 15 个，工具表无审批、授权目录、拖出或发起倒带 | 能读同一发现文件的同用户客户端共享权限。多客户端并发时，确认者未必是下一条写入的发起者。`A/index.ts:101–109,265–269,456–475`、`C/live-state.ts`、`C/mcp-server.ts:1028–1071` |
| Electron → Swift → Guest | 控制 UDS 有令牌。文件拖出 RPC 限定为 Swift 内部调用，`H/VmRunner.swift:185–202,932–954` | VSOCK 的会话编号和方法白名单无法证明对端进程的签名身份。新连接替换旧连接，连上即设 connected，随后接收 hello 和权限自报。`H/VsockBridge.swift:134–176,305–361`。若 Guest 被视为不可信，应把其响应当输入数据 |
| Guest → 宿主及网络 | Tools 只读，其他目录按授权模式挂载，控制通道不依赖 SSH/TCP | VM 配有 NAT 网卡，Web 气闸不在这条路径。`H/VmRunner.swift:105–142`。评审包 §3 “零网卡”只能用于描述控制通信。参见 [Apple NAT 说明](https://developer.apple.com/documentation/virtualization/vznatnetworkdeviceattachment) |
| 接管与时间轴 | Floor 在受管入口检查写权限，交还需 ack，已有待决审批取消、快照引用保护、恢复前 undo | 命令发出后可能还在运行。恢复对象仅为选中的授权文件，排除正常路径下的 `.git`。不恢复已发请求、窗口缓冲、Guest 系统盘或模型记忆 |

**对评审包 §1.3 的复核**　认可原生克隆助手、五态 Floor、DOM 差量和独立 Web 代理的工程进展。不同意把四项“已闭环”整体外推到当前版本。普通静态树测试不能覆盖并发恢复，Web 观察致盲也不能证明 VM 输出、锁元数据和缩略图都受到同一约束。Electron 依赖版本单独不能证明运行时全部安全属性。本次未回归整个 Electron GUI。

**威胁模型建议**　信任宿主内核、用户主动操作的受信界面及经过验证的发行包。默认把模型输出、网页、Guest 回包、文档内容、文件名和导入轨迹视作不可信。区分普通误操作、并发编辑、不合作的应用和已被完全控制的 Guest。最后一类只能依靠宿主侧资源边界。若同一宿主用户本身不可信，当前部署不提供多租户隔离。

### 1.2 P0 发布阻断项

#### P0-1　宿主目录先进入已共享的 Inbox，再处理敏感项〔静态，暴露窗口待测〕

- **证据**　`A/vm-manager.ts:1256–1262,1605–1620` 开机及热更新挂载 Inbox。`C/file-membrane.ts:695–725,745–760` 在已挂载目录选择最终名字，直接克隆到该路径，之后才调用 `scrubClonedDirAndMeasure`。`:456–511` 对读取、删除、改权限的部分错误继续执行。复制回退也从最终名字开始写。`:355–363` 未循环处理短写。
- **影响**　消费者可能先看见未清洗或未完成的结果，清洗失败还可能被当成成功。即使所有最终目录断言都通过，也不能证明中间状态不可见。失败时按候选路径递归清理，与并发同名投放的所有权也可能不一致。该问题发生在数据发布顺序，增加文件名黑名单无法消除。
- **处理**　先停用目录直接投喂。将每批数据放到同卷、未映射给 Guest 的宿主私有临时目录，仅允许常规文件和真实目录。两条路径都要有条目、字节、深度和时间配额，读写完整、清洗和复核全部成功后才一次性无覆盖发布。清理只针对本次持有的对象。不能证明隔离或跨卷时拒绝，或在目标卷重新准备。建议 Inbox 改成每次会话独立的只读输入与独立输出区。
- **验收**　用无敏感内容的标记文件，在准备、清洗、发布各阶段安排并发读者和同名投递，模拟权限错误、短写、满盘及取消。读者只能看到缺席或完整合格的结果，任何失败都不删除已有文件。

#### P0-2　恢复入口分裂，多目录失败可能解锁，跳过目录仍可能提示成功〔静态〕

- **证据**　[VmManager](../../apps/batonpass/src/main/vm-manager.ts#L2968) `:2968–3000` 的 Studio 单目录 `restore_snapshot` 直接调用时间机器和更新基线，未经过 `setRewindInProgress` 或 `commitRewind`。`:3498–3565` 时间轴路径会锁住新请求，但只根据条件排入倒带前检查点，异常被忽略。它对缺失或已转 RO 的授权直接跳过，对仍为 RW 但已禁用的授权不查 `enabled`。`requireRwGrant` 在 `:3740–3748` 也只查存在和模式。禁用共享和允许宿主主动恢复应拆成两项明示授权。
- **失败序列**　若 A 恢复成功、B 失败，A 的磁盘和基线已改变，统一指令还未提交，`finally` 仍会解除忙状态。若目录全部被跳过，仍可能产生已倒带的提示。创建检查点时 `:3345–3374,3421–3436` 逐目录吞错并推进部分基线，结果可能缺目录或只有缩略图。`checkpointQueue` 在 `:3443–3488` 串行化采集，未覆盖整个恢复、手动建快照、授权变化或 VM 生命周期。
- **处理**　两个入口共用一套恢复事务。固定会话、目录对象身份、授权版本和快照清单，明确完整、部分、仅标记三种状态。预检全部目标并固定 undo 引用，再写可恢复日志。逐目录校验并记录进度，全部成功后统一切换基线和恢复代次。部分失败按逆序补偿，补偿未完成就保持只读和 `RecoveryRequired`，重启先读日志。临时止损可限定为停机、单目录、恢复到新位置、人工选用。不可承诺跨卷原子替换。
- **验收**　给第二个目录注入失败，在每一步模拟断电重启、撤销授权、模式变化、手动快照和重入。磁盘、基线、UI 和 Agent 指令必须一致。未完成的恢复不能恢复写权。仅标记允许查看，不能显示文件恢复成功。

#### P0-3　预览与落盘之间缺少一致性保护，可能覆盖新编辑〔静态，竞态后果为推断〕

[ApfsFolderTimeMachine](../../packages/core/src/apfs-clone.ts#L505) `:513–535` 校验目录、快照位置与 ID 后先算 diff，再异步创建 undo。`:537–591` 按旧 diff 删除、逐项还原，部分删除异常被忽略，缺少终态核对。`:263–290,558–584` 路径分段检查和后续按路径写入并非同一操作。普通符号链接保护、`CLONE_NOFOLLOW` 和 undo 都有用，但无法冻结宿主编辑器、已打开的文件和 Guest 写入。还需核对下面两项恢复语义。

1. `collectNonGitEntries` 排除 `.git`，目录没有单独条目。文件与目录发生类型冲突时，清除目标可能递归处理整个目录。应拒绝覆盖包含受保护子树的祖先，并覆盖嵌套仓库、大小写及 Unicode 文件名语义。整树克隆仍可能保存 `.git` 数据，恢复跳过与备份排除是两项策略。
2. `:113–169,345–366,470–490` 比较普通文件内容和链接文本，回退复制不具有原生克隆的全部元数据语义。附录 C 复测证明等长改写可识别，仅权限和空目录变化未列出。明确承诺“文件内容历史”，若承诺工程目录复原，再补空目录、执行位、扩展属性等测试。

**处理及验收**　先用不可变计划记录文件身份与基线摘要，在工作副本恢复。提交前复核根目录及每个将被改动的对象，优先使用以已打开目录为锚点的受限文件操作，发现漂移转冲突，保留双方版本。若无法排除活跃写者，输出到独立目录供人工合并。测试应覆盖同时保存、类型变化、部分写入、权限错误、保留子树、同卷与跨卷回退。成功必须附逐项校验结果。

#### P0-4　进入 Human 后，旧命令输出仍会交付，倒带也没有排空已派发动作〔复测 + 静态〕

- **复测**　附录 B 使用真实控制器、内存中的 Guest 替身。只读请求在 epoch 1 发出，切换到 Human 后回包。得到 `observed=2, ok=true, hasOutput=true`。这证明旧请求结果跨代交付，未证明实际采到了人的隐私数据。同一测试中 `canAgentObserve=false` 时，`vm.status` 仍含一项有路径的协编锁。
- **根因**　[控制器](../../apps/batonpass/src/main/vm-agent-controller.ts#L1881) `:1881–1895` 的 `vmObserve` 会复查 epoch 和实例。`:2687–2725,3203–3292` 的动作和命令完成后用最新快照包装旧结果、更新轨迹及幂等表。`:1219–1238,1771–1788` 在不可观察时仍下发活跃锁和围栏。`:1302–1335` 设忙、取消 HOLD、清缓存，未等待已发出的动作结束。`G/VsockClient.swift:29–30,239–246` 并发处理，`G/InputDriver.swift:226–253` 拖动由多个事件组成。关掉入口不会撤回已提交事件。
- **处理**　每次请求绑定客户端、实例、epoch、工作区代次和动作 ID。准入、实际派发、结果发放、缓存写入四处复核。接管立即停止受管派发，丢弃迟到的内容、元数据及普通成功回执，保留最小化的“状态未知”记录。对已执行的操作禁止自动重试。恢复前需等待写者停止并确认，超时转只读或隔离副本。Human/Paused 状态只发必要状态位，隐藏锁路径、标签、窗口和可推测活动的明细。
- **验收**　人工控制 RPC 返回顺序，交叉覆盖接管、暂停、断联、快速交还、倒带后再确认、重启。旧代载荷及缓存写入为零，迟到结果不能把旧操作标为新代成功。对持续运行的 Guest 任务明确显示“已禁止新动作，仍有在途任务”。

#### P0-5　“录制已停”和“密码长度零泄漏”缺少端到端依据〔静态〕

| 观察面 | 证据与风险 | 修复及验收 |
| --- | --- | --- |
| 停录 | `G/main.swift:199`、[TrajectoryRecorder](../../packages/macos-vm/Sources/batonpass-guest-agent/TrajectoryRecorder.swift#L678) `:678,698–719` 和 `C/trajectory-store.ts:756` 默认启用。`A/vm-manager.ts:1327–1332,3568–3597` 先更新本地开关，连接缺失、旧版或 RPC 失败仍可返回本地结果。`apps/batonpass/src/ui/timeline.js:334,402` 显示已停 | 启动默认关闭，显式同意后用短时录制许可。区分本地停止接收、Guest 已清空、状态未知。断联到期自动关，重连需核对版本和序号。旧版不得显示确认已停 |
| 焦点与侧信道 | `G/TrajectoryRecorder.swift:89–145,408–418,1014–1025,1081–1096,1302–1387` 不读取普通键入明文，识别为敏感时不计数。但按键后异步取焦点，按 PID 缓存 60/150 ms，缺失 AX 焦点时可能回退为非敏感。即便长度归零，时间、上下文和前后事件仍可能暴露操作节奏 | 采用敏感、明确允许、未知三态。未知不记录计数、快捷键、目标标签或精细时间。默认只记“发生编辑”。对焦点跳变、AX 超时、输入法、权限撤销、应用切换做合成回放，用不同长度假输入比较导出、展示和 MCP 输出 |
| 像素与摘要 | `G/ScreenAndAx.swift:119–160,529–569` 截图与 AX 脱敏分离。`A/vm-agent-controller.ts:1914–1956` 返回原图和窗口列表。`A/vm-manager.ts:3379–3432` 采集缩略图只看前后可观察状态，未比对同一 epoch、实例，也不依赖轨迹录制开关。`:3599–3609` JSONL 排除缩略图是正确的，但命令预览、文件名及标签仍可能含业务内容 | 录制、示范交还、截图、缩略图、文件历史分别征得同意。默认关持久图像和自由文本，敏感或不确定时不发图。截图先后跨代直接丢弃。导出前预览字段与保留期。验证同屏背景窗口、通知、非焦点敏感文字和快速接管再交还 |

**边界声明**　接管期禁止 Agent 主动观察，与 Guest 仍为示范收集数据是两个不同承诺。授权一次接管不应自动授权将这次操作示范交给任意客户端。现有合成脱敏自检没有覆盖真实 AX 时序。

#### P0-6　方案 B 将授权延续和软件来源验证混为一谈〔静态，阻断二进制分发〕

- **保留**　[setup-codesign.mjs](../../packages/macos-vm/scripts/setup-codesign.mjs#L454) `:213–267,454–548,575–582` 限制公钥 PEM、临时目录权限、口令传递方式和私钥导入范围。Guest Tools 只读。开发者自签可减少反复授权。
- **问题**　`:327–353,550–562` 擦写是尽力而为，导入后还允许按同名身份回退，`verified=false` 也能返回 `ok=true`。不能承诺临时密钥所有物理副本被清零。更严重的是 [build-vmhost.mjs](../../packages/macos-vm/scripts/build-vmhost.mjs#L121) 生成的 Guest 安装器从同一来源获取证书和程序，先信任证书，通过 DR 文本片段判定持久签名，`:197–208` 先替换再验证，失败仅警告，另一路允许临时重签。`:236–251` 仍会尝试启动和迁移授权。只读挂载限制 Guest 改动，不能独立证明宿主发行物可信。
- **取舍**　保留显式开发模式，展示身份、有效期和撤销方法。发行模式禁止静默降级。预先选定独立可信的发布身份，先校验暂存副本的签名、标识符、指定要求、版本和发布清单，再切换并自检，失败保留上版。首次自签必须由用户在独立可信界面核对。无需把通用开发根信任作为消费者首启条件。身份连续性和系统最终是否保留 TCC 分开检测。参见 [Apple TN3127](https://developer.apple.com/documentation/technotes/tn3127-inside-code-signing-requirements/) 与 [Apple 软件公证](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution/)。
- **验收**　临时测试身份覆盖同名不同证书、身份缺失、签名不符、旧版升级、证书轮换及启动失败。失败时旧程序、信任设置和授权均不应被自动替换。本次未修改钥匙串、TCC 或安装任何组件。

### 1.3 P1 高优先级缺口

以下为静态证据，列明升级为 P0 的条件。若继续宣传“确定性硬拦截”，前四项也必须阻断发布。

| 项目 | 实现证据和实际边界 | 最小修改与验证 |
| --- | --- | --- |
| 1. 审批绑定 | `A/vm-agent-controller.ts:2310–2364,2512–2688,3603–3617` 只对 click/double_click 作一次语义探针。旧 Guest 不支持、未命中返回 null，可继续派发。HOLD 后复核租约、围栏和待办，未证明新焦点仍是审批时的控件 | 严格模式下未知即暂停。审批绑定 app、窗口、角色、控件身份、归一化范围、显示配置版本和短时效。提交前在 Guest 再核对，变化或不确定重新审批。覆盖弹窗替换、缩放、热插显示变化，保留 AX 检查与点击之间仍有竞态的说明 |
| 2. 围栏和协编 | `P/vm-spatial-policy.ts:172–188,240–331` 红区检查拖动线段，绿区只查两端，两个分离绿区中间可能不在许可内。键盘、启动应用等无指针动作不受几何限制。`C/coedit-membrane.ts:336–348,414–419,772–861` 是路径与命令判定，执行期间及宽限期抑制普通保存事件。`A/vm-agent-controller.ts:2908–2939,3116–3151` 有审批前后复查 | 明示“指针围栏”和“保存冲突提示”。若承诺全路径，求线段与绿区并集的覆盖区间。保存归因改按文件版本，未知来源显示冲突。测试不相交绿区、输入焦点漂移、人工保存与长命令重叠。真正保护靠只读源和提交前版本核对 |
| 3. 拖出完整性 | [FileExportBridge.swift](../../packages/macos-vm/Sources/batonpass-guest-agent/FileExportBridge.swift#L130) `:130–233,256–310` 每块重新按路径打开，单次有 `O_NOFOLLOW`、真实路径、类型、限额和 `defer close`。`H/GlassPanel.swift:1540–1655` 有 0600 临时文件和原子改名，但未绑定选中时的同一版本，未核对累计长度等于初始长度，信任 EOF，忽略同步错误且允许替换普通目标 | 用户选择绑定短期导出票据、会话、预期版本和总长。优先冻结只读副本，单一 FD 仍无法防止原地修改。每块检查偏移及总量，末尾校验完整性，默认无覆盖，替换须明确授权。模拟等长改写、提前结束、断联、取消、满盘及目标重名。临时文件和票据均归零 |
| 4. ACK 与重连 | `A/vm-agent-controller.ts:1324–1335,1828–1845,2050–2074,2853–2877,3677–3685` 允许空观察确认或写请求携带确认，清缓存且未提升 floor epoch。`C/trajectory-store.ts:986–1076` 写入指令和历史步骤，未切换模型上下文。`sdk/python/batonpass_cua.py:1484–1488` 提供空观察 ACK。附录 B 验证确认前后 epoch 相同 | 写请求必须带 `workspaceRevision`，确认绑定会话、代次与已观察的恢复摘要。旧请求即使后来发生过有效 ACK 也失效。保留旧操作结局，区分“已收到”“已重新观察”“新计划已确认”。跨重启先恢复日志，再决定是否恢复写权 |
| 5. Guest 身份和共享变更 | `H/VsockBridge.swift:134–176,335–361` 在握手完成前替换连接。`A/vm-manager.ts:2898–2932,1605–1620` 先更改授权库再热同步。RPC 失败时，期望模式与生效模式可能不同 | 先完成会话配对与能力协商，再淘汰旧连接。失联立即失效旧票据，按修订号核对实际挂载。撤权未证实就显示失败并停写，必要时暂停 VM。普通配对无法抵御完全失陷的 Guest。若对外承诺撤权立即生效，此项为 P0 |
| 6. 录制归因 | `C/trajectory-store.ts:599–624,795–818` 交还窗口优先归为 human，其他事件以时间和距离估算。`A/vm-manager.ts:3691–3729` 先清取缓冲再检查状态，`A/vm-agent-controller.ts:1559–1569,1641–1659,3700–3736` 另有接管和交还两条清取路径。中途换代可丢批次，黑盒同时活动可能被归成人类 | 单一消费者带会话序号读取，成功接收再确认，记录丢失数和未知来源。展示置信度，未经人审的示范禁止自动转成规则。覆盖时钟偏差、超时、重复批次和交还同时轮询 |

**协议兼容与重连**　重连也要遵守写入约束。`sdk/python/batonpass_cua.py:1251–1276,1427–1439` 对动态发现的部分连接错误重试，正常会尽量沿用缓存的实例 ID。`C/mcp-server.ts:301–320` 的写请求允许省略实例 ID，`C/floor-arbiter.ts:453–479` 仅在提供时校验。新会话与旧会话可能具有相同的数字 epoch。建议新协议强制写请求携带实例和工作区代次，连接中断后先查询操作结局。旧客户端通过能力协商保留只读兼容，避免把未确认的写入自动发到新会话。

**资源与性能判断**　尚无长期 RSS 或 FD 数据，不能给出“已确认永久泄漏”或“零泄漏”结论。优先解决以下有明确生命周期风险的路径。

- `G/ShellRunner.swift:130–182` 有输出限长、进程组超时和异步读管道。等待读任务两秒后可返回，读端仍由阻塞读取结束后关闭。若写端被长期持有，读任务及 FD 可滞留。`G/FileExportBridge.swift:622–680` 也有短等待读取。建议使用可取消 I/O、绝对截止时间及唯一关闭责任方。测试取消和退出后管道、线程及子进程是否归零。
- `G/TrajectoryRecorder.swift:22,676,791–800,1014–1025` 的 160 条上限约束已处理事件，不限制投递到串行队列的积压。`H/VsockBridge.swift:209–260` 有超时清理，发送排队时间和回包等待仍需合并计算。`A/vm-agent-controller.ts:89–94,327–335,3284–3292` 幂等表仅淘汰已完成项。按 1,000 个完整双流结果、每流 64 KiB 估算，光输出约 125 MiB，未计对象和临时副本。此值是容量估计，没有实测 RSS。
- 设置全局及每座席并发上限、按字节及时间淘汰结果、合并高频事件，拒绝新负载要有明确原因。在隔离实验机上做至少 30 分钟持续输入与 100 次取消、重连、拖出。记录分进程 RSS、FD、线程、积压、丢事件、临时文件和尾延迟。空闲恢复后未结事务、孤立文件和未关闭句柄应归零，RSS 用同负载多轮趋势判断。

### 1.4 Content-Dirty 专项裁决

**保留按内容建立历史的方向。不得把文件通知当成不漏记的日志，也不宜给整条时间轴标注 `<2 ms`。** 本版已有等长内容比较、噪声过滤、串行采集、检查点引用保护和 undo，尚缺可证明的完整性与时延上界。

| 观察 | 证据 | 改进 |
| --- | --- | --- |
| 事件是提示，未必产生检查点 | `C/folder-watcher.ts:110–119,263–305` 只监听已有基线的启用 RW 授权，文件名缺失不转发原始事件，watcher 出错会关闭。`A/vm-manager.ts:330–351,3271–3292` 重置 3 秒计时，倒带期间及之后 2.5 秒抑制。持续写入可不断推迟采集，抑制期唯一一次真实保存没有保证补扫 | 每个授权标记 dirty generation。最大等待与静默期并行，出错或文件名缺失做全量复核。授权新增立即建立基线。抑制结束必复扫，只过滤已确认的自身变更。参见 [Apple FSEvents 丢事件处理](https://developer.apple.com/library/archive/documentation/Darwin/Conceptual/FSEvents_ProgGuide/UsingtheFSEventsFramework/UsingtheFSEventsFramework.html) |
| 未知可能被归为干净 | `A/vm-manager.ts:3307–3336` 查不到基线直接跳过，扫描异常被忽略。`A/vm-studio-state.ts:1829–1856` 按后缀排除临时文件。`C/apfs-clone.ts:113–143` 部分读取失败会跳项。噪声过滤只影响触发，整树复制仍可能保存这些文件 | 返回 `clean / dirty / unknown` 和覆盖清单。unknown 不能给出“无变化”，重试、告警或重建基线。临时文件若是业务成果，允许显式纳入。测试丢基线、文件匿名事件、持久错误与噪声混写 |
| 两套基线，计数与回滚点可能错位 | `A/vm-manager.ts:3308–3309,3355–3359` 时间轴推进内存基线，雷达使用授权的 `lastSnapshotId`。`:2324–2347` 先完成交还，再尝试检查点。检查和实际克隆之间仍可能有写入 | 保留两种语义，UI 分别标“自上次交接”“自上次检查点”。给每个 delta 绑定制品清单和对应代次，交还确认前明确快照是否完整。采集前后检测版本变化，漂移则重试或标不一致 |
| 成本随树和内容增长 | `C/apfs-clone.ts:148–169,382–402,470–490,572–583` 逐文件同步读取等长内容，克隆后遍历计量，恢复可逐文件拉助手。`A/vm-manager.ts:3345–3355,3393–3401` 逐授权串行，缩略图另有 RPC 等待。附录 C 的 256 文件实验中，创建中位 **23.96 ms**，全量无变化 diff **35.72 ms** | 在 worker 中计算增量清单，候选路径优先，再定期全量核验。缩略图独立限时，阻塞不得占用接管主线程。分别报告 debounce、等待、扫描、克隆、持久化、缩略图及用户可见耗时 |
| 历史占用不等于五份上限 | `C/apfs-clone.ts:429–451` 会跳过受保护项。`A/vm-manager.ts:3250–3261` 和 `C/trajectory-store.ts:915–926,1117–1122` 保护依赖内存时间轴和授权最后快照，进程重启后引用集合可能变化 | 持久化清单与引用计数，保护当前、待恢复和 undo。按所有者、磁盘预算和保留期治理，低空间先停自动采集。报告逻辑字节、实际新增占用及回退复制比例。参见 [Apple APFS 的克隆与写时复制](https://support.apple.com/en-nz/guide/security/seca6147599e/web) |

### 1.5 四个大文件的拆分次序

两种做法都可行。一次重写为统一多平台运行时能尽早清理重复，但会同时改变 Electron、Swift、IPC 与权限时序，最难定位回归。**建议逐条提取已有行为，先补观察性测试，再用独立变更修语义**。以下顺序按减少数据损失与泄露排序，行数为本次核对值。

| 顺序 | 首个拆分点 | 必须留在原所有者的责任 | 合并门槛 |
| --- | --- | --- | --- |
| 1. `VmManager` 3,823 行 | 提取目录接口与 `WorkspaceCoordinator`，收拢单目录、时间轴、手动、交还、裁剪和恢复日志 | VM 进程、窗口和生命周期事件。调用方不得再直接写快照基线 | 可在无 Electron、无 VZ 下演练多目录故障和重启恢复 |
| 2. `VmAgentController` 4,129 行 | 先抽取结果隐私过滤和请求上下文，再合并 act/exec 共用的租约、派发许可、幂等与终态。最后拆分空间策略和录制排空 | Floor 的唯一所有者、审批事务所有者保持不变。GUI 与命令风险判定仍分开 | 同一套有序测试覆盖派发前后接管、撤销、迟到、ACK 与重复请求 |
| 3. `GlassPanel.swift` 2,790 行 | 从 `:1022–1700` 提取纯文件名与元数据校验、流写入及拖出会话。为传输注入读取器和时钟 | AppKit 视图、手势与主线程回调。保留 delegate 生命周期 | 空文件、分块变更、取消、超时、重复完成及 panel 关闭都只结束一次 |
| 4. `SeatManager` 2,612 行 | 先抽取 HUD、菜单及焦点恢复，再提取 `:1750–1915` 的交还编排与 DOM 快照转换 | 浏览器生命周期、CDP 和文档代次校验留在 Web 适配层 | 跨导航、连续接管、HOLD 取消、多标签交还和窗口关闭无回归 |

每刀独立提交，先对只读决策做新旧结果对照，禁止双写。发生回归时可切回旧显示或只读路径，不能重新启用已认定不安全的写入。

## 2. §7.2 差异化究竟成立在哪里

**没有证据证明某个单点不可替代。** 目前值得保护的是两条已经有实现的组合能力。对比依据是本次查阅的公开文档，未做同机竞品测试。未在竞品文档看到的特性，不据此判定其不存在。

| 参照 | 已有能力与重叠 | BatonPass 应接受的检验 |
| --- | --- | --- |
| [Anthropic Computer Use](https://platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool) 和 [Cowork](https://support.claude.com/en/articles/14128542-let-claude-use-your-computer-in-cowork) | 有图形工具循环、隔离参考环境和桌面交互产品 | 换模型后，同一套接管、复核和权限边界是否仍然工作。不要另造模型动作循环 |
| [OpenAI Operator](https://openai.com/index/introducing-operator/) 和 [Skydive](https://openai.com/index/meet-skydive/) | Operator 已展示浏览器接管和确认。Skydive 支持实时桌面引导、改向及停止 | “能插手”已经常见。检验插手后谁知道状态变了，旧动作是否失效。公开说明不能证实其内部事件 API 或私有上下文接口 |
| [trycua/cua](https://github.com/trycua/cua)、[Lume](https://cua.ai/docs/lume)、[Cua Driver](https://cua.ai/docs/cua-driver/guides/operate) | 覆盖本地 macOS VM、共享目录、克隆、MCP、动作与截图录制，最接近的工程替代品 | 用同一任务比较“Cua 加人工暂停、文件比较”与 BatonPass。仅证明能拉起 VM、录制和回放没有竞争力 |
| [OSWorld](https://os-world.github.io/) | 提供可复现任务初始化和按结果评分的真实桌面评测 | 借用其结果判定方式，增加干预时刻、误写和纠偏成本。不要把运行环境与基准排行混为一谈 |
| [OrbStack](https://docs.orbstack.dev/machines/)、[UTM](https://docs.getutm.app/guest-support/macos/)、[Parallels](https://kb.parallels.com/en/128867) | 分别覆盖轻量 Linux 与宿主文件互通、macOS 虚拟化共享、Apple Silicon 上的 macOS 快照等 | 以普通 VM 加共享文件夹为基线。主动避开通用虚拟化功能和无同机数据的低内存排名 |
| [Browser Use](https://docs.browser-use.com/cloud/browser/sticky-identity) | 已有实时浏览器人工介入和会话延续 | 比较交还后重复输入、错提交与人类补充提示次数。Web 座席必须靠交还质量和策略解释性取胜 |
| [Claude Code 检查点](https://code.claude.com/docs/en/checkpointing) | 已能选择恢复代码、对话或二者。仅由 Bash 修改且未被其编辑工具跟踪的文件存在覆盖边界 | 做跨编辑者、跨应用的工作区观测，并诚实表明 BatonPass 缺少对私有模型上下文的控制 |

**值得保护的两条组合能力**

1. **可确认的交还。** Web 有 DOM 差量，VM 有控件、文件变化和短示范，二者都能在交还后阻止受管客户端直接继续写。`A/seat-manager.ts:1750–1915`、`A/vm-agent-controller.ts:1543–1765,3332–3380`、`C/form-diff.ts`。关键指标是人接手一次之后，Agent 能否以更少的解释正确完成下一步。入口通用性胜过光标动画。
2. **按工作区实际结果纠偏。** 由宿主比较文件，写入可来自编辑器、终端或黑盒 GUI。用户能选择历史版本，给受管客户端新的任务方向。`A/vm-manager.ts:3307–3565`。产品价值是把文件事实、人的意图和后续写权关联起来。当前仍需修复第 1 节的一致性缺口。

**保留为交互手段**　空间批注、红区、Host overlay 和有意的双向文件交接能降低表达成本。把它们作为上述两条流程的输入，单独做消融实验后再判断是否构成第三项优势。

**停止追加**　不恢复 1:1 放大镜，不再加一层 HUD、更多光标动效或第二套拖拽入口。保留可取消预览，时长交给实测。冻结自制 VM 运维、签名助手和命令关键字库的功能扩张，只做可靠性及兼容修复。15 是本版攻击面清单，工具数量本身不构成安全指标。

## 3. §7.3 黑盒 Agent 能治理到什么程度

### 3.1 对过滤型事件 Tap 的裁决

**技术上可过滤部分输入，产品上不批准“通用物理硬拦截”。** 若团队仍要验证，给一轮独立实验的预算，默认关闭，不纳入安全承诺。

- Apple 区分 [主动过滤回调](https://developer.apple.com/documentation/coregraphics/cgeventtapcallback?language=objc) 与 [defaultTap](https://developer.apple.com/documentation/coregraphics/cgeventtapoptions/defaulttap)。主动回调可以丢弃到达该位置的事件。现有 `G/TrajectoryRecorder.swift:869–930` 是被动观察，返回空值不会改变事件流。
- [创建事件 Tap](https://developer.apple.com/documentation/coregraphics/cgevent/tapcreate%28tap%3Aplace%3Aoptions%3Aeventsofinterest%3Acallback%3Auserinfo%3A%29?language=objc) 受位置和权限限制。HID 入口有 root 限制，不建议为此提权。Guest 内按系统版本分别验证 [输入监控](https://support.apple.com/guide/mac-help/control-access-to-input-monitoring-on-mac-mchl4cedafb6/mac) 与 [辅助功能](https://support.apple.com/guide/mac-help/allow-accessibility-apps-to-access-your-mac-mh43185/mac)。录屏、监听、修改输入和 AX 读取要独立报告。检查实际收到的事件类别，拒权或不完整就显示降级。
- `H/VmRunner.swift:96–99` 配置虚拟键盘和触控板，宿主人类输入在 Guest 已经过虚拟设备。[eventSourceUnixProcessID](https://developer.apple.com/documentation/coregraphics/cgeventfield/eventsourceunixprocessid) 是线索，[userData](https://developer.apple.com/documentation/coregraphics/cgeventsource/userdata) 可由事件来源设置。没有可据以证明“某人此刻在宿主操作”的来源契约。远程操控、辅助技术、输入法、虚拟设备均要保留 unknown 类。不要把来源猜测用于授权。当前 `classifyGuestEventSource` 只适合展示推断。
- 屏幕点位不等于业务对象，动作还可能来自 AX、应用命令、系统服务、文件写入或网络。过滤鼠标无法证明没有提交。公开资料也不足以断言 Skydive、Cowork 的所有版本只通过 `CGEvent` 工作。

| 方案 | 能提供的效果 | 代价与裁决 |
| --- | --- | --- |
| A. 受管写入通道 | 在派发前检查租约、当前目标、审批和版本，交还后重新观察 | 客户端需配合。优先做，给出可测试的明确保证 |
| B. 独立可选的 Guest 过滤器 | 对能观察到的指针事件做区域提示或否决，及时发现失效 | 错杀正常人类输入、事件遗漏、权限支持和版本维护成本高。只做窗口内的辅助实验 |
| C. 宿主控制资源 | 只读源、隔离输出、默认离线或受控网络、人工批准合入。紧急情况请求 [VZ 暂停整台 VM](https://developer.apple.com/documentation/virtualization/vzvirtualmachine/pause%28%29) 并等待完成 | 业务兼容性和即时接管体验有代价。黑盒优先采用。暂停时人也不能操作，恢复 VM 会同时恢复其中进程，不能据此宣布黑盒已停止 |

**死锁与失效设计。** 过滤回调必须独立于录制富化队列，只读不可变、带版本的本地策略快照，在固定时间内完成判断。回调里不做 AX、磁盘、日志阻塞、主线程同步、VSOCK 往返或等待人工审批。否则 UI 等待输入处理，输入处理又等待 UI，产生循环等待。悬停应触发状态变化和显式重试，禁止事后自动重放旧点击。处理按下、拖动、抬起及修饰键配对，保留 Guest 外部可用的宿主急停。

[Apple 说明事件 Tap 可能因不响应或用户操作而被禁用](https://developer.apple.com/documentation/coregraphics/cgevent/tapenable%28tap%3Aenable%3A%29)。现有 `G/TrajectoryRecorder.swift:951–960` 对两种原因均尝试重新启用。主动模式需区分主动退出与故障，用户关闭后不自动重开。丢心跳立即将覆盖显示为“未知”，保留人工输入通路，宿主拒绝新的受管提交并依靠预先配置的隔离边界。不能在 Tap 已失效时宣称黑盒仍被拦住。

**实验停止条件。** 先只观察，不过滤，不采集键值和真实业务。用带真值标记的合成任务交叉覆盖宿主直控、受管自动化、授权的 Guest 测试应用、辅助输入、分辨率变化、休眠、重连和撤权。分别给出来源混淆矩阵、未知占比、人工误拦、漏拦、卡键、Tap 失效时长及回调 P99。建议 P99 低于 1 ms，任一人工失控、卡键或系统降级未告知即停止过滤实验。再多成功样本也无法把来源字段提升为身份凭证。

### 3.2 黑盒倒带后的“一键提醒”

推荐在时间轴上加一个**生成恢复说明**动作，由人预览后选择交给哪个应用。它同时解决用户不想重新解释、旧编辑器仍可能覆盖文件两个问题。

```mermaid
flowchart TD
  Stop["Stop managed dispatch"] --> Stable{"Writers quiescent?"}
  Stable -->|No or unknown| Fork["Restore into private copy"]
  Stable -->|Yes| Check["Verify grants and undo data"]
  Check --> Restore["Restore and verify manifest"]
  Restore -->|Failure| Locked["Recovery required"]
  Restore -->|Success| Note["Review recovery brief"]
  Fork --> Note
  Note --> Kind{"Client supports protocol?"}
  Kind -->|Yes| Observe["Observe new revision and confirm plan"]
  Kind -->|No| Share["User shares brief and reopens files"]
  Share --> Review["User checks workspace and next action"]
  Review --> Limited["Continue in isolated copy"]
  Observe --> Permit["Issue revision bound lease"]
```

1. **先确定恢复范围。** 有可协作的黑盒停止按钮就由用户结束旧任务。不能证明停止时，让旧应用留在旧副本，新任务使用独立、旧应用不可写的新副本。若新老目录同时以 RW 挂给同一个 Guest，隔离尚未成立。必要时改为离线查看或另开隔离环境。提示未保存窗口需关闭或重载，远程提交需单独核对。
2. **由宿主生成最小说明。** 包含任务和新代次、目标版本、已还原与未还原清单、人工纠正、下一步及禁止重做项。只给相对路径和经审阅的差异摘要。文件内容单列为不可信材料，不能被自动提升为策略。去除绝对路径、凭据、原始截图和默认全文。支持取消、过期与撤销。
3. **有协议走确认，黑盒走显式分享。** 受管客户端重新读取工作区并返回对应代次的计划摘要。黑盒通过产品正式支持的附件或分享入口接收只读说明，否则由用户点选复制并粘贴到新任务。禁止后台抢焦点、模拟发送、读写私有对话库或默认改剪贴板。没有接收证明时 UI 只说“说明已生成/已交付”，继续要求用户复核。
4. **验收看第一笔写入。** 错稿回退后，观察是否重开正确文件、是否重复已撤销动作、是否产生未批准的新外部副作用。对未知状态保留旧副本和差异，禁止自动合入原件。

## 4. §7.4 下一阶段创新原语

**选四个候选中的 B 的收缩版，加上新的“可验证恢复交接”。** 两者共用一个工作区清单，可独立消融。A 只留下研究假设，C 不进入主线，D 的最小离线选项属于安全基础。

| 原语 | 最小可交付及失败语义 | 可证伪的研究问题 |
| --- | --- | --- |
| ① 可验证恢复交接 | 将已验证的文件清单、人工纠正、未回滚副作用、客户端和新代次绑定。新计划只对该代次有效。无新观察、版本漂移、错误客户端一律保持暂停。黑盒只提供可核对的说明 | 相同文件回退下，加入结构化说明与确认，是否比只回退、或人手写解释更能减少重复错写，同时缩短恢复时间 |
| ② 单分支试改与选择性合入 | 先做“原件只读 + 一个可弃试验副本”。保存基线，展示文件新增、修改、删除及冲突。提交时三方比较基线、当前原件和候选，人工逐项选用。二进制和包目录整件选，冲突默认不覆盖。先不做多 VM 分叉、内存克隆和自动语义合并 | 相比普通共享 RW 加 undo、普通复制目录或代码任务的 Git worktree，同一结果下能否降低误覆盖和人工比较成本。APFS 只是实现后端，不能成为唯一研究变量 |

**为什么先不做其他方向**

- **A 示范到规则。** [SUGILITE](https://www.cs.cmu.edu/~NatProg/papers/p6038-li-Sugilite-CHI2017.pdf) 已展示从示范生成自动化。单次轨迹没有反例，且本版 human 归因存在歧义。下一步只允许生成有范围和过期时间的“建议先问我”草稿，用历史反例离线回放，人审后才能收紧策略，不从示范自动新增授权。
- **B 完整平行分支。** [并行 worktree](https://code.claude.com/docs/en/how-claude-code-works) 已能覆盖大量代码任务。优先验证非 Git 文件、桌面应用和恢复后继续工作。若用户不愿审阅差异，增加候选只会加重负担。
- **C 通用黑盒治理。** 输入异常的监测价值值得验证。来源归因和执行权限的证据不足以支撑“任意 App 可硬控”的论文或发布主张。
- **D 统一网络。** 先给 VM 明确的离线启动和显式 NAT 模式，离线任务提示模型联网依赖。[VZFileHandleNetworkDeviceAttachment](https://developer.apple.com/documentation/virtualization/vzfilehandlenetworkdeviceattachment) 连接数据报套接字，后面还需要网络转发、协议兼容、策略执行与失效处理。L4/DNS 不能表达加密连接中的业务写入意图。暂缓自建完整网络栈与透明解密。

**建议实验设计**　先冻结同一任务包、模型版本、工具权限、初始状态和错误注入时刻。选代码修复、文档整理、表格报表三类每类四题，加入纯 GUI 模拟提交作为负对照。每题都有独立验收脚本、原件保护断言和模拟远端收据，不接真实服务。做“普通恢复 / 结构化交接”乘以“原位工作副本 / 隔离候选”的 2×2 对照，原位也只用可丢弃样本。先用 12 题 × 4 条件 × 3 次重复做工程预试，黑盒与受管分层报告，不把同一题的重复当独立受试者。

主指标是恢复后首次有效动作正确率，辅以重复错误率、恢复到首次正确写入的时长、解释字数、人工介入时长、未授权改动、最终任务成功率和冲突漏报。报告失败案例、配对差值与按任务聚类的区间。建议继续投入的预试门槛为重复错误相对下降至少 30%，任务成功率下降不超过 5 个百分点，且样本中无未授权原件改写或跨代交付。低基数时直接报次数。效果不稳定则保留可审阅说明，暂停自动化扩张。正式人因实验另做样本量设计、知情同意、条件顺序平衡与隐私审查。

## 5. §7.5 Web 与虚拟 macOS 如何收敛

| 策略 | 收益 | 成本和决定 |
| --- | --- | --- |
| 双主角、持续追求功能对称 | 用户入口直观 | 每加一种操作都要维护两套审批、回归与解释。不同强度的保证容易被同一 UI 隐藏。放弃 |
| Web 优先 | 首启快，适合展示和跨平台试用 | 优势主要落在拥挤的浏览器控制领域，无法充分验证桌面文件纠偏。保留为安装入口 |
| **VM 优先，Web 快速体验** | 研究问题和桌面应用价值集中，浏览器仍能独立交付 | 接受 Apple Silicon 限定，披露下载、内存、磁盘与 TCC 成本。推荐 |

**典型流程**　Web 座席从受控的本地报价页收集候选，用户选中要分享的字段和表格，看到来源、目标、网络模式及权限。宿主生成只读输入副本，VM 在独立输出目录整理表格。人接管修正一项业务规则，交还后 Agent 读取差量并确认。用户审阅文件差异和结果，再回到 Web 单独确认提交。远端提供模拟回执，时间轴明确标明哪一步不可撤销。

**两条禁止跨越的边界。** 不自动迁移 Cookie、登录态、剪贴板、令牌或整个共享目录。不把 Web 批准的读取权限转成 VM 联网、宿主写入或最终提交权限。`A/index.ts:84–87`、`A/seat-factory.ts:367` 和 `P/policy-engine.ts:1309–1349,1411–1434` 显示真实 Web 默认为 open-web，允许部分同站写入，跨站请求有独立规则。首个受控演示应选严格配置。切换到 VM 时若无法等价执行来源策略，拒绝传输或另行征得明确授权。

**提取小接口，保留两种运行时。** 暂不引入新 MCP 工具。以下为建议契约，不表示已经实现。

| 抽象 | 共同不变量 | 保留差异 |
| --- | --- | --- |
| `SeatRuntime` | `capabilities / observe / propose / dispatch / interrupt / reconcile`。每项声明支持、部分支持或不可用，写操作绑定 principal、实例、epoch 和资源版本。未知能力默认拒绝需要该能力的动作 | Web 持有 docGen、CDP、表单快照与网络策略。VM 持有显示版本、Guest 连接、应用焦点和挂载清单 |
| `SnapshotDriver` | `capture / diff / prepareRestore / verify / commit / abort`。返回覆盖范围、清单、受保护引用、错误及恢复进度 | APFS、普通复制暴露不同保真能力。Web 仅有差量时明确 `restore=unsupported`，不能假装能撤销 HTTP |
| 交还记录 | 公共头含来源、目标、版本、脱敏状态、未同步影响与确认状态。策略变更与转移要独立授权 | DOM、AX、文件、演示分别有类型和可见范围，未知来源的内容不得作为高优先级指令 |

## 6. §7.6 开源发布准备度

**当前适合作为附有明确风险说明的内部研究原型。暂缓按“一键安全接入任意 Agent”推广。** 源码公开、研究预览、签名应用分发是三个独立决定。以下为建议验收清单。

| 优先级 | 已有证据与缺口 | 发布前完成定义 |
| --- | --- | --- |
| P0 文档与默认配置 | [README](../../README.md#安全边界声明) 已说明 Web、外置工具和审批限制，但未充分覆盖 VM NAT、同用户客户端、录制、共享写入和恢复局限。[CONTRIBUTING](../../CONTRIBUTING.md) 仍写四个工作区和十个工具，实际五个工作区、十五个工具。未见受版本控制的 `SECURITY.md` | 一页威胁模型、支持版本、私下报告渠道、修复政策和数据生命周期。撤下绝对化声明，补齐禁用、撤权、导出和删除说明。预览默认无真实 RW、被动录制关、外联明示、shell 最小授权 |
| P0 首启与诊断 | 有 preflight、部署 CLI、工具清单与 Guest 权限状态。`README.md:58–101,135–155` 的安装和开发流程包含原生构建 | 首屏先提供无需 VM 的本地示例。部署前展示下载、剩余空间、APFS 回退、签名模式及已有运行实例。逐步区分权限、连接、版本、挂载、策略和磁盘失败。诊断只导出版本、错误码、能力状态和耗时，默认不收令牌、完整路径、命令、截图或原始轨迹，用户预览后保存 |
| P0 供应链 | 有 MIT、锁文件和原生自检。没有本次可核对的发布构建出处证明。`.gitignore` 排除原生 bin。复制旧产物通过测试无法证明与源码同源 | 独立干净构建机锁定 macOS、SDK、依赖及提交，生成产物摘要和来源记录。区分开发签名与发行签名。验证升级失败可回到旧版本。核对依赖许可，不打包个人证书、Guest 数据、用户样本或本地运行状态 |
| P0 持续集成 | 本基线未见 `.github/workflows`、统一 lint 或独立秘密扫描脚本。`apps/batonpass/test/vm-studio.test.ts:1500–1521,1613–1701` 部分靠匹配源码字符串，`vm-agent.test.ts:2921–2949` 只手动设置忙标记。`packages/macos-vm/test/macos-vm.test.mjs:822–862,1250` 等混合文本契约和二进制检查 | PR 跑锁文件安装、TS 类型及单测、Python、真实回环、秘密与依赖审查。隔离 Apple Silicon 执行器跑原生构建与自检。另设可丢弃 VM 做端到端，绝不依赖开发者运行实例。未支持的平台明确跳过并汇总，不能将源码正则算作行为验证 |
| P1 标准演示 | 有 `apps/batonpass/src/demo`、Python 示例和 M0 数据，缺当前版本的可复核长任务包 | 随仓提供离线样例、初态、预期文件、校验器、回放说明和失败样本。三分钟展示接管、交还、错稿恢复和首个正确动作。另做 10–30 分钟持续编辑、多次接管、撤权和重连任务 |
| P1 基准 | `bench/m0` 早于当前 VM 路径。发布包中的 60 fps、零丢帧、极低内存、探针和克隆延迟缺少同口径数据 | 锁定机器、OS、屏幕缩放、前后台、冷暖缓存、联网、VM 配额和文件集。把 Electron、vmhost、Guest、磁盘逻辑与实际增量分开记。分别报告空闲 CPU、RSS、截屏、AX、从接管到最后旧事件、观察关闭、首个正确动作、创建和恢复的 P50/P95/P99、失败率与样本量。样本不足不报高分位 |

**基准对照**　Web 与原生浏览器任务对比，VM 与同配置普通虚拟机加文件夹共享对比。Docker 只跑等价的文件处理子任务，不能拿无桌面的容器去论证桌面运行成本。每次给出版本、原始分布和失败数。丢帧测量应分别记录输入事件、呈现帧与实际应用响应，不能从刷新率推导接管无损。

**最需要补的五组自动化测试**　将下列合并为可重复的行为测试。断言检查最终可见结果及不应发生的调用，避免仅检查源码中出现某个标记。

1. 可控 RPC 时钟，接管前后翻转 observe、exec、act 及缩略图回包顺序，断言无迟到内容交付、无旧代缓存复活。
2. 目录 A 成功、B 失败，覆盖两个恢复入口、授权撤销、补偿失败和重新启动，断言有日志、有可用 undo、无误解锁。
3. 投喂读者仅可见完整结果，拖出同名竞争及流截断拒绝发布，失败清理不触及已有对象。
4. 暂停录制时断联，AX 焦点未知，接管中黑盒仍活动，断言 UI 不虚报、示范不错误归人、导出无未授权字段。
5. 文件监听丢失、持续写入、抑制期唯一一次保存、大目录扫描时接管，断言最终清单可收敛、主进程仍响应。把签名迁移和回退另放在一次性测试环境。

## 7. §7.7 接下来四周怎么排

**先修 P0，最多两个 P1。** 下表按依赖排序，不假设已有足够人力并行完成。任一阻断项未过，砍掉后续试验，保留只读或禁用状态。第四周是重新评审点，不预承诺发布。

| 周次 | 优先级和工作包 | 可交付与通过条件 | 失败时退路 |
| --- | --- | --- | --- |
| 第 1 周 | P0，缩小默认权限和敏感数据流。先停目录直接投喂、活跃原件覆盖、默认被动录制及未验证升级。修复返回路径的跨代交付 | 威胁模型和能力矩阵。附录 B 中接管后的输出与锁详情消失。合成焦点与断联测试通过。签名失败不替换旧版 | 仅提供 Web 离线演示与 VM 只读样例，关闭无法证实的录制和自动升级 |
| 第 2 周 | P0，完成隔离投喂、导出完整性校验、统一恢复协调器和写入代次。处理授权不同步及故障恢复 | 两条恢复路径同一套测试。多目录失败、重启、超时、撤权、重复 ACK 和保存冲突均无静默覆盖或误报成功。完成 CI 基线 | 保留恢复到独立目录，暂停多目录原位恢复及直接共享写入 |
| 第 3 周 | P1 ①，仅在上周通过后实施恢复说明、再观察和重新授权。并完成 Content-Dirty 丢事件补偿、扫描隔离及资源观测 | 一条受管任务和一条真实可用的黑盒任务，均能留下可人工核对的恢复证据。缺少可用黑盒时只能标为模拟。执行 30 分钟资源测试 | 保留人审说明和文件差异，禁止自动恢复运行 |
| 第 4 周 | P1 ②，单副本试改与选择性合入。运行预试、首启和发布演练 | 在原件同时发生修改时零静默覆盖。公开原始统计、失败样本、能力边界和回退方式。按第 4、6 节检查后决定是否放行研究预览 | 如果预试无法验证收益，发布最小交接流程的评测结果，候选分支留在实验模式 |

**P2 / Non-goals**　通用黑盒输入来源硬判定、自动注入第三方私有对话、示范自动放权、完整多分支 VM 和内存回滚、TLS 解密代理、Web/VM 全功能对齐、Linux/Windows 重写、焦点放大镜和新增装饰层。将“VM 可明确离线”与“实现统一网络策略引擎”分别排期。

**回退原则**　先撤销写许可、保留事务日志和已固定的回退副本，再切回上一版受验证组件。旧版不认识新状态时只读打开，不自动降级写入。未核对的文件恢复到新目录，对账后由用户确认替换。已提交的远端操作单独补偿。本文未变更运行配置，不需要对现有 VM 执行回退。

## 附录 A　复测账本与无原生重编译命令

**环境**　macOS 26.6.2（25G83）arm64，Node 24.8.0，npm 11.6.0，Python 3.12.6。源码提交 `847bf12245f7e705784ed09484ff41850dc97245`。本轮使用本机已有依赖和已构建原生产物的副本。未执行根构建、原生重编译、实际安装或重新签名，未连接运行中的 VM、访问用户共享目录、开机或重启。没有在另一台全新机器进行安装验证。

| 范围 | 最终结果 | 证据边界 |
| --- | --- | --- |
| protocol / policy / core / app | 各 build、typecheck 通过 | 只构建隔离副本内 TS 和静态 UI |
| policy / core / app | 30/30、60/60、65/65 | 含策略、真实文件系统及模拟控制器 |
| macos-vm | 16/16 | 复制的现有助手、CLI 预检、自检与静态断言。未从本次源码重建 Swift/C |
| Python SDK | 13/13 | 包含真实临时 UDS 用例 |
| 额外 socket 集成 | 3/3 | 本机回环与测试端点，独立于常规 155 项 |
| MCP 及路径 | 注册 15 个，路径模式命中 8 个文件 | 正式工具为 10 Web + 5 VM。命中属测试数据、注释或策略通配符。字符串检查无法证明无泄密，未完成全历史秘密扫描和供应链审计 |

**失败也保留记录。** 第一次将副本放在 `/private/tmp`，受限环境中 core 56/60，原生相关 13/16，Python 12 通过、1 跳过。日志包含受保护路径拒绝、UDS 监听 EPERM、文件通知超时和虚拟化支持检查失败。把已构建的隔离副本复制到项目内独立临时目录，在允许本机回环与能力探测的环境复测后得到上表。路径和执行权限一同改变，未对每次失败做单变量归因。严格验签在受限环境报 `CSSMERR_TP_NOT_TRUSTED`，在宿主正常信任上下文下三份副本均通过。该结果不代表其他机器也信任本地证书。

**原生 SHA-256**　核对过原件与测试副本。摘要用于识别实验对象，不构成源码到制品的构建证明。

| 二进制 | SHA-256 |
| --- | --- |
| batonpass-clone | `890146b2c2795aeed9914e1ffb574b2a27d5f240da1cdb22d41c19a43b0ca2ce` |
| batonpass-vmhost | `07371bd1cd10f0fb528e3a7a909d991882a103783ae044efcb0631a42a71c065` |
| batonpass-guest-agent | `ef296a102db8161a2c9473b09d9f2cd2c926e83b4f3fb3043fbde665772382f9` |

**复现方法**　以下将分批执行的步骤合并为一个可复制流程。运行时需要 `git`、`rg`、Node、npm、Python 与 macOS 命令行工具。使用 Apple Silicon Mac、同卷 APFS 和常规用户权限，先在项目根目录运行 A，B、C 紧接着在同一终端的隔离目录运行。前提是本机已经有与基线匹配的 `node_modules` 及 `packages/macos-vm/bin`。缺产物时停止，改在独立构建机取得制品。测试使用临时套接字和合成输入，不读运行中 VM 的控制端点。`S/vm-setup-cli.mjs:22,123–128` 的预检从包内 bin 寻找助手，因此这里复制整套目录，仅设置环境变量不够。

```bash
set -euo pipefail
git diff --name-status 847bf12..HEAD
git grep -l 'Users/' 847bf12 -- packages/ apps/ sdk/ README.md || true
node -v
npm -v
python3 --version
sw_vers
uname -m
R="$(mktemp -d "$PWD/.bp-review.XXXXXX")"
printf 'Review copy %s\n' "$R"
git archive 847bf12 | tar -xf - -C "$R"
cp -cR node_modules "$R/"
cp -cR packages/macos-vm/bin "$R/packages/macos-vm/"
cd "$R"
unset BATONPASS_VM_TOKEN BATONPASS_IPC_TOKEN BATONPASS_LIVE_STATE BATONPASS_MCP_TOKEN
for w in protocol policy core app; do
  npm run build -w "@batonpass/$w"
  npm run typecheck -w "@batonpass/$w"
done
for suite in packages/policy packages/core apps/batonpass; do
  node --import tsx --test "$suite"/test/*.test.ts
done
node --import tsx --test packages/core/test/l4-gate-and-mcp.integration.ts
export BATONPASS_CLONE_BIN="$PWD/packages/macos-vm/bin/batonpass-clone"
export BATONPASS_VMHOST_BIN="$PWD/packages/macos-vm/bin/batonpass-vmhost"
export BATONPASS_GUEST_TOOLS_DIR="$PWD/packages/macos-vm/bin/guest-tools"
export BATONPASS_GUEST_AGENT_BIN="$BATONPASS_GUEST_TOOLS_DIR/batonpass-guest-agent"
node --test packages/macos-vm/test/macos-vm.test.mjs
python3 -B -m unittest discover -s sdk/python -p 'test_*.py' -v
for file in "$BATONPASS_CLONE_BIN" "$BATONPASS_VMHOST_BIN" "$BATONPASS_GUEST_AGENT_BIN"; do
  shasum -a 256 "$file"
  /usr/bin/codesign --verify --strict "$file"
done
node --input-type=module <<'JS'
import fs from 'node:fs'
const src = fs.readFileSync('packages/core/src/mcp-server.ts','utf8')
const tools = [...src.matchAll(/server\.tool\(\s*'([^']+)'/g)].map(m=>m[1])
console.log(tools.length, tools)
JS
```

根脚本会遍历工作区，`packages/macos-vm/package.json` 的 build 会进入原生编译。为遵守本轮限制，未照抄评审包 §5 第 3 步。原生测试中有无效路径的参数拒绝测试，预期在实际构建、安装与开机之前返回。仓库没有统一 lint 脚本，静态检查以现有 TS 类型检查和下列源码定位为准。未把工具注册数和源码正则测试当成授权证明。

```bash
rg -n 'restore_snapshot|rewindToCheckpoint|checkpointQueue|lastCheckpointSnapshotByGrant|suppressAutoFileCheckpointUntil' apps/batonpass/src/main/vm-manager.ts
rg -n 'checkObserveLease|commitRewind|ackRewindById|postSnap|execIdem.record' apps/batonpass/src/main/vm-agent-controller.ts
rg -n 'scrubClonedDirAndMeasure|execFilePromise|dstPath' packages/core/src/file-membrane.ts
rg -n 'previewDiff|restoreSnapshot|undoSnapshot|rmSync|hashFileSha256' packages/core/src/apfs-clone.ts
rg -n 'recordingEnabled|focusCache|isSensitive: false|enrichQueue.async' packages/macos-vm/Sources/batonpass-guest-agent/TrajectoryRecorder.swift
rg -n 'open\(|fstat|totalSize|offset|eof' packages/macos-vm/Sources/batonpass-guest-agent/FileExportBridge.swift
rg -n 'add-trusted-cert|codesign --verify|mv -f|launchctl|verified:|zeroizeAndUnlinkFile' packages/macos-vm/scripts/{build-vmhost,setup-codesign}.mjs
```

## 附录 B　接管、ACK 和可见性最小回归样例

只调用隔离副本中的控制器。`callGuest` 是内存替身，命令字符串不会交给系统执行。模拟的是正常只读任务延迟完成，手工组织时序使结果可重复。

```bash
node --import tsx --input-type=module <<'JS'
import { VmAgentController } from './apps/batonpass/src/main/vm-agent-controller.ts'
const started = Promise.withResolvers(), result = Promise.withResolvers()
const c = new VmAgentController({
  principalId:'fixture', getVmState:()=>'running',
  getEnabledFolders:()=>[], getFolderChanges:()=>[],
  callGuest:async method=>{
    if(method==='guest.exec'){ started.resolve(); return result.promise }
    return {events:[]}
  }
})
c.onVmStartedFresh()
c.handleGuestAgentEvent({connected:true,permissions:{accessibility:true,screenRecording:true}})
const before = c.getFloorSnapshot()
const dir = c.commitRewind({targetCheckpointId:'cp1',targetSeq:0,targetLabel:'Draft',restoredMountNames:['work']})
const ack = await c.vmObserve('fixture',{want:[],ackRewindId:dir.rewindId})
console.log('ack',before.epoch,ack.epoch,ack.timeline.pendingRewind)
const epoch = c.getFloorSnapshot().epoch
const p = c.vmExec('fixture',{epoch,idempotencyKey:'read1',command:'ls -la'})
await started.promise
const floor = c.beginHumanTakeover()
c.updateCoEditState({activeLocks:[{id:'l1',relativePath:'sample.txt',guestPath:'/work/sample.txt',mountName:'work',reason:'editor_lock',lockedAt:Date.now(),expiresAt:Date.now()+5000}],recentDiffs:[]})
const status = await c.vmStatus('fixture')
console.log('lock',status.floor.canAgentObserve,status.membrane.activeLocks.length)
result.resolve({exitCode:0, stdout:'fixture',stderr:''})
const r = await p
console.log({epoch, floor:floor.state, observed:r.epoch, ok:r.ok, hasOutput:r.stdout==='fixture'})
JS
```

本次观测为 `ack 1 1 null`、`lock false 1`、`{ epoch: 1, floor: 'Human', observed: 2, ok: true, hasOutput: true }`。第一行说明恢复指令可在空观察中确认，floor epoch 未更新。这里直接提交了一条合成指令，没有调用文件恢复流程。若以后引入独立工作区代次，floor epoch 也可以不变，但旧写请求必须失效。第二行确认不可观察时仍能看到一条活跃锁。末行确认旧输出以新 epoch 返回。修复后的测试应要求 Human 看不到锁明细和命令正文，返回值明确标注旧操作的交付状态。

## 附录 C　合成文件实验

调用真实 `ApfsFolderTimeMachine` 及复制的克隆助手，在独立临时目录建立 256 × 4 KiB 普通文件，首轮预热，后十轮顺序测量创建和无变化 diff。创建包含助手启动、树计量、元数据落盘及按默认策略裁剪。没有模拟真实 UI、VSOCK、文件监听延时或缩略图，也没有测单次 `clonefile(2)` 调用。复现时只清理本次 `mkdtempSync` 创建的合成样本。

```bash
node --input-type=module <<'JS'
import fs from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { ApfsFolderTimeMachine } from './packages/core/dist/apfs-clone.js'
const root = fs.mkdtempSync(path.resolve('.bp-fixture-'))
const dir = path.join(root,'work')
const file = path.join(dir,'0.txt')
const grant = {id:'fixture',hostPath:dir,mountName:'work',mode:'rw',enabled:true,addedAt:Date.now()}
const tm = new ApfsFolderTimeMachine({
  snapshotsDir:path.join(root,'snapshots'),
  cloneBinaryPath:path.resolve('packages/macos-vm/bin/batonpass-clone')
})
try {
  fs.mkdirSync(dir)
  for(let i=0;i<256;i++) fs.writeFileSync(path.join(dir,i+'.txt'),Buffer.alloc(4096,65))
  const times = [[],[]]
  let snap
  for(let i=0;i<11;i++){
    const t=performance.now()
    snap=await tm.createSnapshot(grant,'fixture')
    const u=performance.now()
    tm.previewDiff(dir,snap.snapshotPath)
    if(i){times[0].push(u-t);times[1].push(performance.now()-u)}
  }
  console.log(snap.method, times.map(a=>a.sort((a,b)=>a-b).map(x=>+x.toFixed(2))))
  fs.chmodSync(file,0o700)
  fs.mkdirSync(path.join(dir,'empty'))
  console.log('mode + empty dir',tm.previewDiff(dir,snap.snapshotPath))
  fs.writeFileSync(file,Buffer.alloc(4096,66))
  console.log('same size edit',tm.previewDiff(dir,snap.snapshotPath))
} finally { fs.rmSync(root,{recursive:true,force:true}) }
JS
```

本次返回 `apfs_clonefile`。以下单位均为毫秒，两组各自排序，中位数取第 5 和第 6 个值的平均，基于显示的两位小数。

| 指标 | 10 个实测样本 | 中位数 |
| --- | --- | --- |
| createSnapshot | 15.23, 16.17, 17.16, 17.29, 23.40, 24.51, 26.69, 30.77, 34.06, 34.58 | 23.96 |
| previewDiff | 27.27, 30.52, 32.45, 33.95, 34.81, 36.63, 36.66, 41.53, 46.67, 47.37 | 35.72 |

仅变化权限并增加空目录时三类列表都为空。把 `0.txt` 改为同长度不同内容后，`modified` 仅含该文件。这足以区分“内容检测”和“完整目录恢复”，同时否定对完整检查点操作普遍适用的 `<2 ms` 说法。两列中位数不能相加当作端到端分位数。该微测不能推断整机性能、极端延迟或长任务资源泄漏。

**最终批准条件**　每次用户交出写权，都能回答谁可以写、写的是哪一版、谁能看结果、失败后原件在哪里。四项中任何一项答不清，就停止该能力的自动提交并保留人工审阅。
