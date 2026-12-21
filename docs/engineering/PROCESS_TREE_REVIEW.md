# BatonPass Wave 5 评审｜看懂正在发生的事，接手其中一步，保住双方的工作

**裁决　批准小范围真机原型。否决按草案整体开放自主切换、热替换和原件写回。**

评审对象为[过程树规格 §7 的八问](./PROCESS_TREE_COLLABORATION_SPEC.md#L147)。代码固定在 `9ee4884d7d2991201877000dcb40765f38d777a7`。评审时工作区 `2a459f9` 相对该提交只增加了规格与 [Harness 协作设计](./HARNESS_COLLABORATION_DESIGN.md)。[Phase 2 评审](./PHASE_2_REVIEW.md) 描述的是更早的实现。以下区分**复测**、**源码**、**推断**与**提案**。P0 阻断对应能力，P1 应在扩大试用前解决。文中的交互、协议、表结构和验收目标均为提案。

## 先改产品验收标准

用户愿意打开 Keynote 看 Agent 移动鼠标，是为了在它选错模板、动错对象的**当下**做决定。若暖色版已做完，过程树才告诉用户“刚才做过一个深色版”，最有价值的协作窗口已经过去了。即便一份文件都没保存，人也应能看到现场、指出分歧、介入，并知道哪些事还来得及改变。

保留[前稿 §3.1–3.3](./HARNESS_COLLABORATION_DESIGN.md#L35) 的局部接力、人的选择持续有效、等待时继续独立工作。把“少打扰”降为约束，把**看懂当下、及时改变下一步、交还后双方进度都在**列为第一验收项。默认显示现场、虚拟指针和短小的当前动作提示，树在旁边生长。原始时间顺序仍需要保留，才能解释并行、迟到、撤销和已经发生的外部动作。

```mermaid
flowchart LR
  Live["Live guest and pointer"] --> Notice["Notice a divergence"]
  Notice --> Mark["Mark this moment"]
  Notice --> Take["Take control on live view"]
  Mark --> Inspect["Inspect history read only"]
  Inspect --> Fork["Request a new draft"]
  Take --> Decide["Confirm a change"]
  Fork --> Draft["Work on separate copies"]
  Decide --> Draft
  Live --> Continue["Continue independent work"]
  Continue --> Compare["Compare exact versions"]
  Draft --> Compare
  Compare --> Preview["Preview a new delivery"]
```

**先把三个位置分开。** 用户正在看的 `viewNode`、Guest 真正在写的 `activeWorkspace@generation`、准备交付的 `candidate@manifest` 可以分别指向 N2、N4、N5。分支头指向最近一次封存的版本，活动目录还可能有未封存的更改。任何一个位置变化都不得暗中改变另外两个。允许在看 N2 时继续看见 N4 上的鼠标和下一动作，允许打断 N4，禁止向 N2 的历史画面派发输入。

| 对原规格的决定 | 触发这一决定的证据 | 放行条件 |
| --- | --- | --- |
| P0 暂停多目录原件合入与自动 Undo | 复测中 A 的较新保存被补偿替换，事务仍报已回滚，见 §2 与附录 B | 对每次反向写核验本事务的实际写后版本，写入权丢失时停手，保留两版 |
| P0 暂停 Agent 切换活动工作区 | 写请求的版本字段可省，确认倒带可以随写请求提交。Guest 编辑器不受这把锁管理 | 写者身份、旧写隔离、切换后重新观察三项均可验证，见 §1、§5、§6 |
| P0 禁止把历史摘要和截图默认共享 | 关闭录制后仍可有含文件名的检查点。未知焦点和缩略图走不同路径 | 本机呈现、留存、给模型、导出分别授权，见 §4 |
| P0 禁止承诺已保留分支或自动剪枝 | 现有保护来自内存和单目录基线，另有建点即清理的路径 | 持久引用、写前预算、崩溃核对通过，见 §7 |
| P1 避免把过程树做成另一个操作面板 | 选中节点失效会自动改选最新项。实时执行和历史选择很容易混淆 | 无文件变化也看得懂当前能力，失效的选择不可提交，见 §4、§8 |

**基线判断。** 本次隔离复测 198 项通过，四个 TypeScript 工作区构建与类型检查通过。已经能看到 [Inbox 私有暂存](../../packages/core/src/file-membrane.ts#L949)、[统一恢复入口](../../apps/batonpass/src/main/vm-manager.ts#L3610)、[恢复前后校验](../../packages/core/src/apfs-clone.ts#L1014)、[迟到回包检查](../../apps/batonpass/src/main/vm-agent-controller.ts#L2954) 和 [Guest 焦点致盲](../../packages/macos-vm/Sources/batonpass-guest-agent/TrajectoryRecorder.swift#L1432)。不沿用旧版缺陷清单直接定性。本轮没有独立重审全部六项 P0 或发行链。现有测试没有证明 Wave 5 的承诺。

## 1. §7.1　允许 Agent 自主分叉、切换吗？

**首版只接受提议，由人确认这一次创建或打开副本。** 先允许 Agent 在已授权的活动副本里自由修改。创建独立草稿、改变人正看的桌面、把结果写回宿主是三种不同授权。普通低风险试改无需逐文件批准。

| 选项 | 能得到什么 | 尚未解决什么 | 裁决 |
| --- | --- | --- | --- |
| A　Agent 直接切活动分支 | 试错最快 | 焦点和审批对象突变，旧进程可继续写，其他客户端可能仍按旧认知操作 | 拒绝 |
| B　宿主展示提议，人确认一次 | 用户知道将从哪里继续，容易定位过期提议 | 需一次选择，仍需检查旧写者 | 首选。不能安全切换时只能创建独立候选 |
| C　后台自行创建独立候选 | 同时探索多版，保留眼前的操作 | 每个候选要有独立写入域、资源预算和来源证明 | 后续试验。无权移动当前分支、抢焦点、发布或删除 |

### 四条护栏各漏了一层

1. **“只写副本”限定了部分文件，没限定操作者和副作用。** [安全模型](../../SECURITY.md#L10) 明示同一宿主用户的客户端可能共享凭据，应用[默认使用同一 principal](../../apps/batonpass/src/main/index.ts#L109)。无法据此证明“这是该 Agent 自己的分支”。Guest 仍有 [NAT](../../packages/macos-vm/Sources/batonpass-vmhost/VmRunner.swift#L105)，也可能有其他 RW 共享、Inbox、账号和云同步。只要还存在可写的原件别名或独立宿主工具，就不能给出“原件 0 风险”的承诺。未建立可撤销的会话身份前，不开放按 Agent 所有权的写权限。
2. **“脏就自动封存”会放大误判。** [脏检测](../../apps/batonpass/src/main/vm-manager.ts#L3386) 找不到基线会继续，读盘异常也可能被略过。[逐目录捕获](../../apps/batonpass/src/main/vm-manager.ts#L3436) 会记录错误后继续，并在[末尾写入检查点](../../apps/batonpass/src/main/vm-manager.ts#L3523)。[倒带前建点](../../apps/batonpass/src/main/vm-manager.ts#L3727) 的部分失败可被忽略，恢复也允许 `skip_ineligible`。这适合标记“曾经到过这里”，不能证明能完整返回。把检测分成 `clean / dirty / unknown`，检查点分成 `marker / partial / sealed`。预期目录集合、内容或授权有一项未核实，就不前移分支头，不切，不清旧副本。
3. **“没有否决”不代表已同意。** 分支标题、网页、文件名、生成的摘要、交接文字都当作不可信内容。只把宿主确认事件当作授权。自然语言“换回第一版”可生成候选，不能解除否决。别名、重命名、从被否决的祖先另叉以及重新挑入同一版本都要按决定的作用域复核。人主动回看旧稿也不自动否决新稿。参见 [OWASP 对间接提示注入的防护建议](https://cheatsheetseries.owasp.org/cheatsheets/LLM_Prompt_Injection_Prevention_Cheat_Sheet.html)。
4. **“四个分支”既不限制字节，也不限制切换次数。** 一条支线上可反复重写大文件、产生自动保存、缩略图和导出，重连又可能获得新配额。对任务、座席、用户、存储卷分别限制未决提议、频率、并行作业、保留字节和临时峰值。相同请求折叠，一次只显示一张待决定卡，后台提议不得置顶、挪动鼠标下的选项或强制弹窗。到限停止新增，不驱逐人的版本。

### 把“点准”做成一次可核对的操作

宿主卡片固定展示“从 N1 新建 B，A 将保留，桌面暂不切换，原件不变”，列出**已确认事实**、将失效的操作、未保存风险和与人类决定的冲突。模型理由独立署名。宿主从封存清单生成差异，模型无权提供按钮、目标路径或“已确认”标志。接管、暂停期间冻结外部提议的读取和执行，只允许人在宿主本地审阅。

确认记录绑定 `task / seatInstance / session / floorEpoch / grantRevision / policyRevision / operation / sourceNode / expectedHead / workspaceRevision / decisionRevision / manifestDigest / expiry / operationId`。提交前在唯一写入口重读并比较。任何关键项变化都使确认过期，返回具体变化，**不得自动改投最新版本**。相同操作重试查收据，不同内容复用 ID 拒绝。打开副本的确认不能抵扣发布、云同步或远端提交的确认。[OWASP 交易授权建议](https://cheatsheetseries.owasp.org/cheatsheets/Transaction_Authorization_Cheat_Sheet.html) 也强调执行时复核和一次性授权。

**验收反例**　两客户端同时请求基于 A 的不同切换。人在看第一张卡时，另一端改了文件、撤了授权或切换了控制权。旧卡只能失效或生成全新预览，不能改变工作区。只有成功绑定当前版本的一个操作可推进代次。若没有独立身份，第二客户端不能借第一客户端的确认获得写入权。

## 2. §7.2　一棵树如何管理原件、工作副本与封存版本？

### 2a. 人同步改了宿主原件，怎样避免做一个通用合并器？

**优先输出新的交付目录，默认保留两边。** 人随时能在宿主改原件，Agent 同时在 Guest 改另一份。预览只列实际差异，每个对象显示“原件自基线以来改过什么”“候选带来什么”“人的决定是否仍满足”。原件写回属于后续的独立工作流。

`B` 为该对象在这条派生关系上可证明的共同祖先，`O` 为本次核实到的宿主版本，`T` 为用户挑选的**封存**版本。先检查身份、决定、类型、权限和完整性，再按表中顺序判断。不存在是专门的值，读取失败、未获授权、过滤掉的文件都不能表示删除。

| 条件 | 预览默认行为 | 典型情况 |
| --- | --- | --- |
| `O = T` | 无需写入 | 双方已得到同一版 |
| `T = B` | 保留 O | 人改了时间，副本仍是旧时间 |
| `O = B` | 可选 T，删除仍单列确认 | 只有 Agent 改了封面 |
| 两边均已改且不同，或找不到共同基线 | 显示两版，默认另存，阻止自动覆盖 | 同名新建、改删冲突、来源不明、包内容漂移 |

**R0 只能解决第一次。** 假设仅发布了 `cover@2`，之后又要从旧支挑 `cover@1`。若把整棵树的基线一概推进到 `cover@2`，旧候选会被错当作基于新版的主动修改。每个对象记录源分支、派生基线、实际发布前后版本和目标身份。只为确实基于该发布结果继续工作的后代推进基线，正文仍沿用自己的基线。旧支未引入该结果时需要重新对比。重命名或绑定不清要求人匹配。

**已有的反例〔复测，附录 B〕。** 在临时目录执行与[当前多目录补偿测试](../../packages/core/test/workspace-coordinator.test.ts#L240) 相同的恢复流程，增加一次正常的并行保存。

| 时刻 | A 的工作文件 | B 的工作文件 | 观察 |
| --- | --- | --- | --- |
| 以第一版为目标，开始恢复 | A2 | B2 | 保存撤销副本 |
| A 恢复完成 | A1 | B2 | 单目录验证通过 |
| B 动手前，模拟编辑器同时保存两份 | A3 | B3 | 两份都是事务外的新稿 |
| B 检出漂移，向后补偿 A | **A2** | B3 | 返回 `rolled_back / RESTORE_DRIFT_CONFLICT / recoveryRequired=false` |

A3 仍存在于本次补偿生成的快照中，**当前目录里的最新人工保存已经被替换**。不能认定永久丢失，也不能显示“双方修改均已保住”。[补偿循环](../../packages/core/src/workspace-coordinator.ts#L922) 用撤销快照再次调用恢复。[新恢复计划](../../packages/core/src/apfs-clone.ts#L1014) 以此时的 A3 为起点，能通过自己的漂移校验，却没有校验 A 是否仍处于本事务写出的 A1。另见[补偿授权回退](../../packages/core/src/workspace-coordinator.ts#L983)，当前授权取不到时会使用旧 grant。

**修复门槛。** 记下每个已完成对象的写后身份和内容。只有仍授权且当前状态等于本事务写后状态，才允许自动补偿。已是撤销目标则幂等完成。遇到第三版或无法确定的部分写入，停止该对象的反写，锁住后续发布，给出三版对照与人工恢复入口。Undo 同样执行此规则。把 A3、B3 都留在原处并报告冲突，才是这个例子的通过条件。

**提交最后一刻仍有竞态。** [当前逐文件实现](../../packages/core/src/apfs-clone.ts#L839) 在临时文件准备好后再 rename。两次检查之间仍可能有外部编辑。一次 [rename](https://developer.apple.com/library/archive/documentation/System/Conceptual/ManPages_iPhoneOS/man2/rename.2.html) 的名字替换无法实现“仅当内容仍是 O 才覆盖整组文件”。预览后再核验路径各级身份、卷、文件类型、授权和内容，拒绝链接越界、硬链接别名、大小写或规范化碰撞、受保护的 `.git` 祖先、未支持的包与元数据。没有排他写入保证时，只在未共享的同卷暂存区组装、校验后以不覆盖方式发布到新名字。多个卷或多个现有文件不可宣称原子提交。

### 2b. 5 GB、10 万文件的成本会不会破坏实时感？

**会有明显风险，已有小规模证据。** [创建快照](../../packages/core/src/apfs-clone.ts#L870) 包含克隆、遍历计数、元数据写入和清理。失败后可走[完整复制](../../packages/core/src/apfs-clone.ts#L818)。[全量对比](../../packages/core/src/apfs-clone.ts#L964) 对两棵树同步遍历，同尺寸普通文件[分别读全量内容算摘要](../../packages/core/src/apfs-clone.ts#L225)。[Apple 的 APFS 说明](https://developer.apple.com/documentation/foundation/about-apple-file-system) 解释了同卷克隆共享未修改数据块的好处，应用层扫描和后续改写仍有成本。

| 本机合成数据，单目录，4 KiB 每文件 | 建点中位数 | 相等内容全量比较中位数 |
| --- | ---: | ---: |
| 256 个文件 | 18.0 ms | 39.7 ms |
| 4,096 个文件 | 123.6 ms | 661.5 ms |

每档预热一次，另测五次，均为 `apfs_clonefile`，包括现有保留策略的影响。计时针对函数，**没有测 VM 帧率、接管延迟或 5 GB 工程**。若两棵有效树各有 5 GB 同尺寸普通文件，一轮完全相同比较约读取 10 GB 逻辑内容并枚举两边约 20 万项，缓存命中会影响实际 I/O。不可用以上数字线性预测秒数。[主进程脏检测](../../apps/batonpass/src/main/vm-manager.ts#L3407) 直接调用同步比较，此期间会推迟同一事件循环的确认和撤销处理。原生窗口仍能绘制也可能造成“看起来接管了，控制端尚未处理”的错觉。

- **即时路径**只推送带序号的动作、控制权和书签。停止与接管不等比较、截图或数据库长事务。章节可以先出现“文件核对中”，核实后追加结果。
- **初始化**先选子目录或素材清单，估算条目、字节、可用空间和跨卷成本。R0 私有封存完成才允许从它分叉。扫描期间源有变动就重试或标记不完整。全复制回退须重新核算预算，不允许悄悄复制整个工程。
- **后台路径**按工作区代次合并脏范围，单目录只跑一个扫描任务，后续事件推进水位。旧结果只对原代次有效。区分事件、章节和实际有内容变化的检查点。连续保存合并，人工标记立即显示，封存可以稍后完成。重命名、未知文件名、事件丢失、监视根替换、重启和发布前重新核对。[当前雷达](../../packages/core/src/folder-watcher.ts#L263) 仅在有文件名时发原始事件，仍会安排延迟比较。[Node 文档](https://nodejs.org/docs/latest-v24.x/api/fs.html#fswatchfilename-options-listener) 和 [Apple FSEvents 文档](https://developer.apple.com/library/archive/documentation/Darwin/Conceptual/FSEvents_ProgGuide/UsingtheFSEventsFramework/UsingtheFSEventsFramework.html) 都给出了不能逐事件还原历史的原因。
- **扩容前实测**同卷与跨卷各测冷启动、热启动、连续原子保存、单个大文件重写和 10 万小文件。记录首个可操作画面、接管回执 p95、主循环最长阻塞、队列积压、封存延迟和磁盘峰值。超预算降为只看现场与手动选材，不能把未核实标成无变化。

### 2c. 与 ro / rw 如何共存？

| 人选择的方式 | Guest 实际可见 | 宿主原件与树 |
| --- | --- | --- |
| 只读参考 | 指定只读内容 | 可读意味着可复制。无自动转写授权，无原件恢复按钮 |
| 在副本里协作，推荐 | 只有选定的独立活动目录可写 | 原件默认不挂载，封存库永不挂载，输出新目录 |
| 直接改原件，高级选项 | 指定原件可写 | 持续提醒，禁自主切换和托管工作区保护承诺 |

[授权存储](../../packages/core/src/folder-sandbox.ts#L340) 对同一规范路径重复添加会更新权限。[挂载同步](../../apps/batonpass/src/main/vm-manager.ts#L1640) 汇集启用的共享和 Inbox。引入 `sourceGrant`、`workspaceInstance`、`publishGrant` 三个独立记录，不能把来源 `ro` 就地翻成 `rw`。生成最终挂载集时检查所有父子目录、目录别名、嵌套 RW、既有共享和 Inbox，不能只看当前卡片。模式变更和撤权也必须参与版本仲裁。现有[授权编辑](../../apps/batonpass/src/main/vm-manager.ts#L2930) 先更新存储再同步 VM，需明确区分“请求中、Guest 已核对、状态未知”。撤权失败时关闭受管写入并提示仍可能暴露，必要时停止该座席。

**具体落地冲突。** [TypeScript](../../packages/core/src/folder-sandbox.ts#L36) 和 [Swift](../../packages/macos-vm/Sources/batonpass-vmhost/main.swift#L365) 都保护 `~/.batonpass`。不要给整个状态目录开例外。活动目录使用受控、专用、通过两端校验的其他根，私有快照和授权数据库留在共享之外。附录 D 的假 `.git/sample` 确实进入快照。过滤 Diff 与过滤复制是两件事。源材料进入 Guest 前还需最小清单、私有暂存、敏感项及链接检查和发布后核对，不能把历史库本身当工作副本。

## 3. §7.3　整支回切和对象决定如何共存？

**保留一棵便于导航的树，底下保存有序事件、可选的文件清单、跨支来源和独立的人类决定。** [规格 §2.2](./PROCESS_TREE_COLLABORATION_SPEC.md#L40) 的文字说从 N1 分叉，缩进却把 N1、N2 画成兄弟，也没有表达 N3 → N4。照图实现会选错祖先。还应纠正“Git 仅适配代码文本”的说法。[Git 对二进制文件也有明确支持](https://git-scm.com/docs/gitattributes)。BatonPass 值得验证的差异在于用户能把一次**正在发生的 GUI 分歧**变成可继续的选择，同时保留那次操作的证据。

```mermaid
flowchart LR
  R["R0 Sealed files"] --> N1["N1 Research marker"]
  N1 --> N2["N2 Dark draft"]
  N1 --> N3["N3 Human edit"]
  N3 --> N4["N4 Warm draft"]
  N4 --> N5["N5 Candidate preview"]
  N2 -. "Cover source" .-> N5
  N3 -. "Confirm" .-> D["D1 Time 19:30"]
  D -. "Check" .-> N5
```

实线是过程的主父链，虚线是来源与约束。若 N1 只有浏览记录，N3 的文件起点须明确标为 R0 或其后最近的完整封存点。即使有文件快照，也不能从 N1 恢复 Safari 标签页、表单、撤销栈、模型私有上下文。原规格中的“从任意节点继续”只能指从该时刻**给出新指令**。从文件继续需另示有效起点。

| 持久对象 | 最小要求 | 不允许的推论 |
| --- | --- | --- |
| 事件与章节 | 宿主递增序号、来源及可信程度、座席与工作区代次、动作 ID、开始/派发/结果、缺口。章节按来源、应用、控制权、人工标记与任务边界聚合，并保留事件范围 | 观察到点击不等于保存成功。文件变化不证明是某个 Agent 写的。章节重算不能改历史 ID |
| 分支与检查点 | 稳定节点 ID、过程父节点、文件基点、分支头、可空清单 ID、完整性、版本和可用性 | `branchLabel` 不能当身份。标题可重名。标记、已过期、部分捕获不可执行恢复 |
| 对象版本与组装 | 稳定对象 ID、内容版本、类型、依赖、来源节点、目标位置、基线和校验状态。候选是新的不可变清单 | 跨支引用不改原父链。选择文件不等于接受整个来源分支 |
| 人的决定 | 独立记录作用域、明确的版本或值、确认者、依据、修订号、取代或撤销事件 | 标星仅保留，接管仅改变控制权，存盘仅更新内容，均不得自动生成业务决定 |
| 已发生的外部动作 | 任务级记录操作 ID、目标类别、分支、是否已派发、回执、未知结果和补救记录。只留必要信息 | 切支、剪枝、撤销本地文件都不能抹掉“可能已发送”。对没有观测通道的黑盒显示覆盖未知 |

**决定优先级。** 先核对任务、对象与授权。默认本次明确采用对同一任务有效，只有明确限定在某支时才局部生效。重新打开旧支保留原貌，在旁边指出当前决定冲突。生成新候选时应用仍有效的决定。若两个决定互斥，要求人明确替代，不能按最后时间戳取胜。否决须分清“不从此节点继续”“不用这个对象版本”和“不采用这个方案”。前两者可按血缘或版本执行，最后一种业务语义无法仅靠哈希识别，需人在预览中复核。剪枝不能撤销决定，取消标星也不能解除否决。

**用 19:30 反查设计。** N2 深色封面若把 19:00 画进图片，N3 已确认 19:30，机械组装 `cover@2 + body@4` 仍可能违反人的决定。区分三种粒度。

- 独立的无字背景与受控时间字段，复用背景，以已确认时间生成预览，验证输出后给出来源。
- 扁平图片或 PDF 包含旧时间，未知也算待核对。显示受影响区域或并排原图，保留旧支，要求修订或人工确认，不可用识别置信度代替人。
- 单个 `.key` 或 `.pptx` 中的封面与正文默认作为同一对象。只能选整份、另存两版或回原应用人工组合并保存成新版本。未实现格式适配器时不得把“跨文件挑选”宣传为“跨页合并”。

**决定会让哪些工作失效？** 人改时间时，仅把依赖时间的封面、日程和最终预览标为需要复核。独立正文可以继续。对依赖关系未知的单体文件保守处理。晚到的旧结果可成为旁支，但不能自动取代已确认版本。比较版本时，直接标明因哪次人工修改而需要重做。

## 4. §7.4　被动录制关闭、黑盒不存文件，怎样仍然看得懂？

**会出现空白，必须拆开回答。** 人可以在玻璃窗里看到实时 GUI。若程序既不报告动作也不落盘，且未获记录许可，事后无法可靠重建刚才那 42 秒。规格应删掉“零隐私风险”“每次文件变化”“全细节”三项承诺。最坏的体验是给一棵实际没有证据的树填满看似准确的故事。

### 用户正在看时，给他什么？

1. **主视图始终是现场。** 延续 [GlassPanel](../../packages/macos-vm/Sources/batonpass-vmhost/GlassPanel.swift#L855) 和[现有指针、拖动轨迹与预告框](../../packages/macos-vm/Sources/batonpass-vmhost/AgentOverlayView.swift#L568)。同一动作的预告、派发、观察到的结果分别画出，暂未确认就保留“已点击，等待变化”。虚拟指针只在有可信坐标时出现。若只有原生画面，照实展示可见的系统指针，不补画假轨迹。可选“跟着看”让受管客户端只在关键动作前等一下，常规操作连续进行。动画时长不构成可取消保证。
2. **树从现在开始长。** 右侧固定“此刻”一行，最新两三步和最近分叉在旁边。当前行可先显示“准备点选模板”，派发后更新为“已点击”，有新证据才显示“已选择”，封存完成才显示“可从这版文件继续”。“预计做什么”来自 Harness 报告并署名，无报告就留空。切换应用、人工接管、保存、提出新方向可切章。连点折叠但允许展开。基于同一动作 ID 去重，迟到回执落回原事件，不能把旧动作移动成最新一步。
3. **“标在这里”无需先停下。** 用户看见深色方案值得留，单击在宿主插入当前时刻和可选备注。Guest 继续编辑，宿主光标不跳走。若无已保存状态，明确显示“标记了这一刻，没有保存画面或文件版本”，提供“等下一次保存后留一版”。下一版带自己的时间和关联，不能冒充当时的画面。
4. **回看有边界。** 浏览 N2 时，现场仍显示“B 正在改正文，你在看 A”。不自动滚走所选版本。历史画面独立只读，绝不透传点击、滚轮、键盘、拖放。暂停回看仅暂停视图，另设始终可达的“停住当前操作 / 接管现场”。禁止在历史卡上批准实况动作。若冻结、断连或最新帧无法确认，标明状态、阻止旧坐标输入，保留宿主停止入口。
5. **打断有回执。** 对未派发的受管动作撤销，已派发则标明“可能已执行，正在核对”。人指出要改的对象后，先核对现场版本再交接，交还显示“已送达、已重新观察、已验证结果”中有证据的一步。黑盒只能确定用户已交还或简报已复制，不能显示“它懂了”。人可在宿主选背景，Agent 同时在 Guest 改正文。同一桌面的输入仍由一方独占。

**两个现成的交互陷阱。** [原生首击接管](../../packages/macos-vm/Sources/batonpass-vmhost/GlassPanel.swift#L2140) 刻意让第一下落到 Guest，历史缩略图绝不能复用该输入路径。现场直接接管需验证当前画面和在途动作，历史转现场的第一下仅定位，不能保存坐标稍后重放。[时间轴选中逻辑](../../apps/batonpass/src/ui/timeline.js#L97) 在旧 ID 消失时回退到最新检查点，[倒带按钮](../../apps/batonpass/src/ui/timeline.js#L510) 读取当时的选中 ID。树上必须保留失效占位，作废关联确认和未提交指令，要求重新选择。切支、GC 或排序时不能偷换用户手下的目标。

### 默认关闭到底关了什么？

| 场景 | 本机当下能看到 | 历史能留下什么 |
| --- | --- | --- |
| 受管操作，录制关 | 正常画面、指针、动作阶段及可取消状态 | 默认只显示短时动作状态。经明示的项目历史设置才持久保留最小类别、结果和文件证据。无命令正文与输入内容 |
| L0 纯 GUI，录制关且未存盘 | 原生实时画面，控制权、连接状态、用户可打点 | 人的书签与明确备注。显示“仅实况，未记录操作”。不得暗中 OCR、缓存最近视频、编造应用意图或步数 |
| 任意 Harness 保存文件 | 观察到的变更与待核对状态 | 稳定版本、证据时间区间和覆盖缺口。默认写“检测到变化”，不推断作者 |
| 用户选择“从现在起记录这一段” | 录制灯、范围、时限和停止入口 | 仅获准的后续语义事件。截图独立授权，默认关闭。未录区间无事前回放，停止状态保留 `on / pending_stop / unknown / off` |

**源码与草案有三处直接冲突。**

- [当前 exec](../../apps/batonpass/src/main/vm-agent-controller.ts#L3762) 和 [act](../../apps/batonpass/src/main/vm-agent-controller.ts#L4333) 在录制关闭时不会写这些语义步骤，后者还略过移动和等待。不能靠改 UI 得到默认动作历史。另从受管调用生命周期投影少量**瞬时**状态，禁止顺手开启现有含目标标签、坐标、命令预览的完整留存路径。[事件归因](../../packages/core/src/trajectory-store.ts#L608) 使用控制权、时间和坐标等启发式，适合辅助叙事，不能证明人批准了什么。
- [文件名进入标签](../../apps/batonpass/src/main/vm-studio-state.ts#L1887)，[公开摘要](../../packages/core/src/trajectory-store.ts#L1159) 会带检查点及近期步骤。[状态接口](../../apps/batonpass/src/main/vm-agent-controller.ts#L1887) 对可观察状态返回时间轴。去掉 `hostPath` 后，客户名、病名、否决理由、文件数量及时间关联仍可能暴露。不能把“本机给人看”直接转成“所有受管模型可读”。
- [被动录制](../../packages/macos-vm/Sources/batonpass-guest-agent/TrajectoryRecorder.swift#L1432) 对未知焦点有明确处理。另一路 [Guest 先截图再取焦点](../../packages/macos-vm/Sources/batonpass-guest-agent/ScreenAndAx.swift#L119)，[按显示器取图](../../packages/macos-vm/Sources/batonpass-guest-agent/ScreenAndAx.swift#L525)，[AX 未授权或无前台应用](../../packages/macos-vm/Sources/batonpass-guest-agent/ScreenAndAx.swift#L903) 可返回 `(nil, [], false)`。[宿主筛选](../../apps/batonpass/src/main/vm-agent-controller.ts#L495) 未命中敏感条件就返回 false。[建点检查](../../apps/batonpass/src/main/vm-manager.ts#L3470) 有录制、座席、控制权和工作区校验，仍不能证明截图那一帧或背景窗口安全。此为**静态缺口**，未在真实桌面复现图像泄露。添加独立的录制代次防止“关后重开”接受上一轮迟到帧。无法正面确认允许的区域、当前同意和帧归属时，不取图、不持久化、不导出。

**隐私边界按接收者设计。** 本机观看、项目留存、向指定会话共享、导出给其他人分别控制。人类接管或暂停时对受管客户端隐藏历史、变化通知和缓存，交还只带明确共享的差异。撤销来源授权时冻结其衍生读取、简报、搜索和导出，另让人决定私有历史保留或删除。已交付的副本无法远程收回。Markdown 与 JSONL 按白名单重新生成，默认去掉图片、完整路径、命令、自由批注及精确输入特征，文本转义，禁止主动加载外链或嵌入资源，预览后再导出。删除私密记录时同步处理索引、派生缩略图和临时文件。标星保护内容版本不延长轨迹录制同意。

## 5. §7.5　旧窗口下一次保存会不会写坏新分支？

**有这种风险。锁文件只提供提示。第一版不在活跃 Guest 的同一路径下换内容。** 需要分别考虑三种写入。持有旧文件描述符的操作可能继续写旧对象。持有脏缓冲的程序可能按原路径重新打开。自动保存还可能用临时文件替换整个包。后两种即使没有旧描述符也可能影响新内容。具体应用在 VirtioFS 上的行为需要真机验证。

[CoEditMembraneTracker](../../packages/core/src/coedit-membrane.ts#L335) 在命令执行及其后的宽限期内会[抑制一般保存提示](../../packages/core/src/coedit-membrane.ts#L414)。[恢复前排空](../../apps/batonpass/src/main/vm-manager.ts#L3594) 等的是[受管 Guest 操作计数](../../apps/batonpass/src/main/vm-agent-controller.ts#L1357)，看不到独立编辑器、后台子进程、同步服务或尚未发出的自动保存。[VmRunner](../../packages/macos-vm/Sources/batonpass-vmhost/VmRunner.swift#L579) 更新共享后即回复。Apple 支持[运行中更新共享目录](https://developer.apple.com/documentation/virtualization/shared-directories)，更新成功回执没有证明每个 Guest 窗口已关闭、重新定位或清空缓存。冻结 VM 后替换路径、再恢复旧内存也有相同问题。

| 策略 | 响应与成本 | 安全边界 |
| --- | --- | --- |
| 同路径原地换内容，靠锁和等待 | 切换动作少 | 无法证明旧进程不再使用这个名字。拒绝 |
| 独立新目录与不复用的挂载名，原视图保留 | 会多一次打开动作，可在旁边先预览 | 能隔开旧路径保存，不能阻止同一 Guest 中能发现新目录的任意进程 |
| 独立且受限的写入环境，或关闭旧进程后重新打开并核实 | 成本高，部分应用需要人配合 | 不受控的写者无法排除时，保留只读预览或使用真正隔离的另一座席 |

**推荐交互。** 点树只对比。点“从这里另做一版”先由宿主从封存点在私有区生成 B，A 保持原状，用户立刻能看到两者。要求在 Guest 里继续 B 时，若 A 的写者不能安全交接，明确说“旧窗口仍可能保存，B 已准备好，尚未接入”。可继续在宿主独立预览或编辑候选，避免把整个任务卡死。不能把人工勾选“已关窗口”当成阻止恶意进程写入的技术保证。

### 将来真要切活动代次时的顺序

```mermaid
sequenceDiagram
  participant H as Human
  participant C as Coordinator
  participant V as Guest
  participant W as Managed writer
  H->>C: Confirm exact target and base
  C->>C: Reserve generation and revoke old permits
  C->>W: Cancel queued actions and drain
  C->>V: Request writer release
  alt Unknown writers or incomplete capture
    C-->>H: Keep old copy and show preview only
  else Old writes isolated
    C->>C: Seal old files and stage new root
    C->>V: Expose unique root with writes gated
    V-->>C: Report observed root and generation
    C->>C: Verify and commit new active generation
    C->>W: Require fresh observation
    W-->>C: Confirm bound observation
    C-->>H: Show active root and control owner
  end
```

1. 在同一协调入口冻结新写、撤销旧审批及预告，排空在途操作。旧动作结果丢弃并不撤销已发生的点击。无法确认结果时显示待核对，不重发。若旧目录仍可能写，不能称“已封存最后一版”。
2. 以短事务登记意图、预留代次和空间。在锁外完成可取消的大量 I/O，再入锁核对原代次、目标、授权和所有决定。清单齐全后，用新目录身份和全新挂载名准备 B，旧名永不重定向至 B。旧目录按仍在使用保护。延期保存成为 A 的晚到变更，保留并提示比较，不能被新头吸收或被 GC 清掉。
3. 需要隔离保证时，先证明旧进程不可写新目录，不能先暴露 RW 再等软件确认。支持时以只读方式验证可见的挂载标识和清单，再建立受控写入权。宿主核对映射与实际对象，Guest 回报只作交叉证据。任意阶段超时、崩溃或双方不一致进入待核对，保留 A/B，冻结受管写与发布，禁止偷偷切回。
4. 持久提交活动代次，撤掉旧观察、坐标、幂等结果和审批。要求每个继续工作的写者重新观察并绑定新代次。切换回 A 也分配新代次，不能重用旧值。强制接管优先于后台物化，取消完成后再发许可。若 Guest 已能自行写，宿主写锁只能约束受管通道。

**真机否决用例**　A 中打开脏文档、保留旧窗口和延迟自动保存。创建 B 后分别执行旧窗口保存、临时文件替换、应用重开、断连重连。B 的清单必须不变，A 的最后一次保存必须可找到。任何一项无法验证，关闭该应用的热切换，保留并排新副本。

## 6. §7.6　守住 15 个工具，还是新增 1–2 个？

**Wave 5 选收紧后的 A。保留 15 个，Python 不开写入旁门。需要让通用 Harness 提议时选 B，先增加一个只提交提议的工具。** [现有 MCP 列表](../../packages/core/src/mcp-server.ts#L899) 和[严格数量及禁用方法测试](../../packages/core/test/mcp-server.test.ts#L103) 是兼容契约。安全审计还要覆盖 IPC、Python、缓存、通知与错误响应。

| 方案 | 发现与使用成本 | 审计和兼容成本 |
| --- | --- | --- |
| 原 A，15 个加私有 SDK 写桥 | Python 可先试，其他客户端无法通过标准工具列表发现写能力 | 两套权限和日志，工具数量会掩盖实际写入口。拒绝 |
| 收紧的 A | 仅对已协商且获准的当前会话返回极小只读状态，旧客户端照常使用工作副本 | 没有 Agent 切换入口。状态响应仍须检查字段、权限、代次、缓存和大小 |
| B，显式窄工具 | Claude、Cursor、Codex 等支持工具发现的客户端可按 schema 接入，具体版本待实测 | 新增权限和拒绝路径，版本化工具列表、包装器、兼容文档、审计与测试一起更新 |

1. **分清两条轴。** `black-box / file / protocol` 表示接入方式，`readContext / proposeDraft / activate / publish` 表示能力。接入 MCP 不自动获得跨支历史。无授权时省略树，不能通过数量、错误差异或缓存时间透露隐藏分支。获准后可在 `vm.status` 给出当前任务内的匿名头标识、代次、待重新观察标志、可用能力与摘要版本。`vm.observe` 按需返回有界变更数和人指定可共享的候选代号。六个标题也可能全是隐私，默认不回传自由文本、未选分支、批注、实际路径和图片。保护同样覆盖旧 `timeline` 字段。
2. **先修“看过”的证明。** [MCP 写参数](../../packages/core/src/mcp-server.ts#L1055) 允许省略 `workspaceRevision`。[act](../../apps/batonpass/src/main/vm-agent-controller.ts#L2222) 与 [exec](../../apps/batonpass/src/main/vm-agent-controller.ts#L3189) 可随写携带 `ackRewindId`。[观察路径](../../apps/batonpass/src/main/vm-agent-controller.ts#L1947) 虽拒绝空观察确认，确认本身仍由[同一轨迹存储处理](../../apps/batonpass/src/main/vm-agent-controller.ts#L4188)。[Python 的动作](../../sdk/python/batonpass_cua.py#L1748) 和[命令](../../sdk/python/batonpass_cua.py#L1945) 也要一起演进。ACK 能表示收到通知，不能证明每个写者看过新现场。树写模式必须携带当前版本，以及在取得新现场和挂载上下文后由宿主签发、绑定会话及代次的短效观察凭据。接管、重启、撤权、切支后失效。只读状态查询不能领写许可。旧客户端可继续单副本协作，切换后不满足契约就降级只读或显式重新接入。
3. **提议能力独立上线。** 优先新增 `vm.tree.propose`，只接收宿主签发的源引用、预期代次、幂等 ID 和有长度上限的理由。只返回待审 ID 与状态，不能传宿主路径、任意 shell 或隐式执行选项。只有确实需要分页浏览已授权历史时再加 `vm.tree.inspect`。不设计可复用为任意动作的 `branch(op, payload)`。Python 和 MCP 调用同一校验、限额、审计与撤销入口。保留人类独占的启用、发布、剪枝、解否决和恢复解锁。
4. **发布测试。** 固定旧配置的 15 项清单，对新配置单测 16 或 17 项及禁用方法，按 [MCP 工具发现约定](https://modelcontextprotocol.io/specification/2025-11-25/server/tools) 处理能力声明、列表刷新或重连。覆盖未知字段、过期引用、重复提交、同身份另一连接、Human/Paused、撤权后迟到响应。工具描述和客户端按钮都不能承担授权检查。

## 7. §7.7　崩溃恢复与 GC 能否保证永不悬空、永不漏盘？

**无法对磁盘损坏、任意外部写者或存储耗尽承诺“永不”。可以保证系统宁可显示不可用，也不把缺失内容说成可恢复，不回收仍被使用的版本。** 给每个被管理的目录一个可查的状态、归属、预算和恢复办法。

### 当前存在四个断点

- 先核对状态文件名。[FolderGrantStore 默认路径](../../packages/core/src/folder-sandbox.ts#L15) 是 `vm-folders.json`，[恢复日志](../../packages/core/src/workspace-coordinator.ts#L34) 是 `restore-journal.json`。规格和安全说明中的 `folders.json` 不能直接用作迁移依据。`process-tree.json` 尚属提案。[轨迹环](../../packages/core/src/trajectory-store.ts#L28) 默认 200 步、16 检查点，工作区版本[缺少初值时从 0 开始](../../packages/core/src/trajectory-store.ts#L775)。需要另存跨重启的工作区身份和代次。
- [协调器队列](../../packages/core/src/workspace-coordinator.ts#L436) 串行化本实例中经过它的调用。[恢复事务先写 committed](../../packages/core/src/workspace-coordinator.ts#L897)，[随后更新目录基线、HUD、倒带指令](../../apps/batonpass/src/main/vm-manager.ts#L3793)。此间退出可出现磁盘已改、旧指针或旧上下文仍在。新增第四次 JSON 写入会再扩大窗口。`0600` 管访问权限，不能提供跨文件事务。
- [恢复确认](../../packages/core/src/workspace-coordinator.ts#L555) 在写日志前清掉协调器内存标志，并将确认记录为 `rolled_back`。日志写失败时协调器内存和磁盘可能分歧。人工看过也不能证明反向恢复发生。新增 `reviewed / reconciled / abandoned` 等可区分结论，先核对实际版本，持久提交成功才解锁，失败维持锁定。
- [快照层](../../packages/core/src/apfs-clone.ts#L902) 创建时直接清理，默认每授权保留最新 5 份加传入的保护项，[删除失败会被略过](../../packages/core/src/apfs-clone.ts#L943)。[当前保护集合](../../apps/batonpass/src/main/vm-manager.ts#L3293) 取活跃检查点、目录最后基线及调用方附加引用。[清空轨迹](../../packages/core/src/trajectory-store.ts#L1194) 后不能代表未来持久树的可达性。**附录 D 复测**中 17 个检查点后环内引用 16 个，磁盘 17 个。模拟清空、只保护第一份，再创建一份，磁盘余 6 个，含新建项和第一份。这里没有真实重启或实际树节点丢失。只提高到 24 仍解决不了第二个删除者的问题。

### 单一事实源与恢复模型

| 方案 | 适用范围 | 代价 |
| --- | --- | --- |
| A　私有目录单一原子清单，唯一写者，追加不可变版本，禁自动 GC | 两支、单项目、只读基线、输出新目录的短期原型 | 一旦清单或内容不匹配只能只读核对。不能跨项目去重、写回原件或复用现有清理池 |
| B　本机单一 SQLite 元数据目录，文件内容作为不可变外部对象 | 推荐的长期方案。任务、授权版本、节点、版本清单、决定、操作、保留引用、租约和回收队列统一提交 | 文件系统、数据库与正在运行的 Guest 仍需分阶段核对。迁移与故障测试成本更高 |

B 由宿主单写服务管理，禁止其他进程和旧版清理器同时写同一存储。数据库保存**期望状态与已验证的实际状态**，不可变数据目录保存字节。外部观察、本机离线文件和 Guest 回执都不单独决定 HEAD。旧 JSON 只作为迁移输入或可重建视图。日志和缓存、数据库及其辅助文件都必须在非共享私有目录中。若用 WAL，启用外键并明确持久性设置，考虑 `synchronous=FULL`，限制长读、监测 WAL 增长与检查点，核对目标卷的同步行为。参见 [SQLite 同步选项](https://www.sqlite.org/pragma.html#pragma_synchronous) 与 [WAL 的读写及检查点约束](https://www.sqlite.org/wal.html)。

**提交顺序与故障结果**　短事务登记操作，慢 I/O 和人工等待在事务外执行。每项有唯一操作 ID，重试查原结果。数据库事务不能把外部文件和真实挂载一起提交。

| 断电或退出的位置 | 重启时必须做什么 |
| --- | --- |
| 已登记准备意图，正在复制 | 旧头不动。核对预留空间与临时目录，不完整内容隔离。没有归属证明不能直接删 |
| 文件内容及清单已校验，尚未登记可用 | 先按目标平台要求同步数据和目录项，在同卷以唯一名字落位。重启从意图校验身份、内容和版本，再继续或登记孤儿，不能按最新时间猜 HEAD |
| 版本可用，准备变更挂载 | 先持久登记期望代次与前态。核对真实映射、来源权限和 Guest 回执后，用预期旧代次条件更新头、引用、待确认与版本。中间状态保持写锁 |
| 头已提交，但客户端没收到响应 | 返回原操作收据，恢复新的观察门槛，不重复挂载、复制、发布或远端操作 |
| 未来允许原件写回，部分文件已变 | 逐项核对写前、计划写后与当前三版。第三版冲突即停并保留证据，按 §2a 处理。权限撤销后禁止继续正向或反向写入 |
| 清理被中断、数据缺失、卷离线或日志写失败 | 恢复回收任务或标记损坏，隔离受影响的写操作和清理。离线不能解释成已删除。恢复后先校验引用闭包，再开放写入 |

### 引用与空间规则

1. **只保留一个物理删除入口。** 将树对象从旧的建点即清理池分离。持久化“谁引用谁”的边，按唯一所有者和用途去重。引用计数是能从边重建的缓存。启动时及定期从根遍历核对，计数冲突即停删。把过程祖先和完整内容引用分开，否则一个 HEAD 会永久钉住整条历史。若底层用增量存储，物理重建依赖必须全保留。
2. **根集合要完整。** 至少含 R0、各保留分支头及对人承诺可恢复的节点、星标、仍有效的对象决定、组装清单、发布基线、Undo、未决提议与审批、恢复事务、导出或预览读租约、正在物化的版本、仍可能被旧窗口写入的目录。剪枝先展示影响，移除该分支的拥有关系，跨支选择仍保留所需对象。丢失整版文件后只能显示“仅留记录”，撤掉恢复按钮。删除任务时独立处理隐私内容与恢复义务。
3. **先阻止新引用再删除。** 事务内重查引用、代次和有效租约，标记 `retiring` 并拒绝新读者。私有同卷移入回收区，记录位置，宽限期后再次核对，再幂等删除并确认实际释放。删除失败入队告警。星标与 GC 并发时，要么星标先提交而回收停止，要么清楚提示内容无法保护。不能出现亮星却没有内容。崩溃后核对原位置与回收位置。无主目录先隔离，卷身份未核实前禁止批删。
4. **预算不能互相打架。** 24 节点、6 活跃分支、4 个 Agent 候选最多是交互上限。对数据、缩略图、导出、临时复制、撤销、数据库日志和旧目录统一记账。写前预留最坏增量及恢复余量，按卷监控实际余量，逻辑字节不能当作可释放物理字节。全部被保护时拒绝扩容并告知原因，禁止暗中取消星标。应用内计数挡不住任意 Guest 直接写盘，声称硬上限前需要真正限制写入容量的存储边界，否则只承诺预警和限制受管操作。

**迁移与回退。** 先停写并核对未结恢复日志，完整备份旧配置和引用清单。只读导入可验证的版本，缺少血缘就显示独立历史，不能伪造父子。校验完成后切换唯一写者。灰度关闭时停新建、保留私有目录和只读浏览，撤销活动写许可，再核对挂载与未结事务。旧版本只访问原来的数据池，不能对新池执行五份清理。已有新写入时先导出并对账，禁止用旧 JSON 直接覆盖数据库。

## 8. §7.8　1–2 周只做哪三件事？

**只做一次能让人改变方向的现场协作。** 限定在单用户、单任务、无真实业务数据、一个受控小项目、两个方案。直接沿用原生玻璃窗和已有接管能力。以下是排期建议，真机效果尚未测量。

| 必须进 Wave 5 的三件事 | 这次做到哪里 | 到不了就收缩 |
| --- | --- | --- |
| ① 现场与过程并排 | 受管指针与动作阶段、同时标明实况和历史位置、手动标记、只读回看、始终可达的接管入口。先在录制关闭时可用 | 判断不了意图就展示已知事实。没有画面录制就只显示标记，绝不伪造回放 |
| ② 人从可核实的版本另做一版 | 两支 A/B，一次明确分叉，小型独立私有副本、完整清单、硬性准入、只增不删、重启只读核对。人明确打开 B 后重新观察 | 不换活目录。无法隔离写者时，B 留在宿主候选区，当前 Guest 继续独立部分 |
| ③ 并行后按对象对照并预览 | 人选背景和确认时间，Agent 修改独立正文。把确切版本组成新的本地预览，显示来源、冲突和保留的旧版 | 仅限独立文件与明确绑定的字段，不触碰原件。不支持的文档回原应用人工组合 |

第一周先做 ①，配合预置的可丢弃素材验证用户能不能及时纠偏，再接最小的 ②。第二周完成 ③ 和下面的交叉对照。若无法保证 ② 的封存与隔离，只展示观察与人工对比原型，不把演示称为可恢复的树。

**Wave 5.5**　补齐补偿和撤权时的版本复核、持久目录迁移和故障核对、后台增量扫描、隐私投影、受控分段留存及提议协议。只在受控对象范围试验新目录交付。**Wave 6**　视真机证据决定是否开放后台独立探索、多写者隔离、分应用安全切换、自动 GC、跨卷写回、文档格式适配、图像与轨迹导出。通用黑盒热切换、任意文档段落合并、恢复模型记忆和撤销远端动作不列入承诺。

### 唯一标志性场景　看到深色封面那一刻改主意

准备 Keynote 演示窗口、两个独立背景素材、可单独保存的正文、时间字段和一张已烧录旧时间的对照图。用同一个 GUI 工作流真实移动鼠标操作，交付预览以这些独立素材为依据。保留一份打开的 `.key` 供负例核对。测试全程不向外发送。

1. **还没存盘。** 录制关闭。Agent 在屏幕上浏览模板并试深色。用户看到选择过程，标记“这里的深色值得留”。当场问“谁在操作、准备点哪里、哪一步还能撤回”。标记只指向现场时刻。保存深色版 A 后，用户能分清标记与真正可恢复的 A。
2. **纠偏。** 用户见到错误方向，先在受管动作预告阶段打断一次，再在已派发阶段重复同一任务。前者不得继续点击，后者必须显示真实或未知结果，不自动补发。用户把时间改为 19:30 并明确确认，从已核实的文件基点另做暖色版 B，手动交还。旧审批随代次失效。
3. **并行。** 用户在宿主选背景和查看 A，Guest 在 B 调整独立正文。验证双方同一时间段内各产生了一个有效版本，宿主输入焦点和剪贴板未被抢占。历史卡上滚动不影响现场。此时再问“现在写在哪一支”。旧窗口迟到保存不得改变 B，若做不到隔离，切换必须被拒绝。
4. **反悔。** 用户要求“用最初的深色封面，正文用新的”。先给出写死 19:00 的旧图，系统必须指出冲突或无法验证，禁止显示“19:30 已保留”。再选无字深色背景，预览显示 A 的背景、B 的正文和明确的 19:30。单体文档只提供整份对照。宿主原件、A、B 全部保留。
5. **换掉接入方式复核同一场景。** 用无协议 GUI 程序完成相同任务，保留一段不保存的操作。只考核真实画面可见、可主动标记、可在程序实际停下后接力、文件证据正确、未知诚实显示。不要求虚构黑盒预告、暂停回执或已理解简报。

**对照和通过线〔提案，非实测值〕。** 同一组用户轮换普通 VM、现有线性时间轴、现场加过程树三种条件。平衡顺序，固定任务难度、保存点、纠偏时机、画面大小、录制状态和 Harness。后两组沿用相同的虚拟指针和接管方式。额外把树折成仅有最新路径的列表再比一次，检验收益来自分叉导航还是仅来自改良的实时提示。人工记录事件序号、任务时刻和结果，不用默认录屏来测隐私体验。

| 目标 | 可复核口径 | 首轮通过线 |
| --- | --- | --- |
| 看得懂 | 在未保存、回看、交还三个时刻，分别回答控制者、实际写入分支、最后可恢复版本。答对“未知”也计分 | 受管条件正确率至少 90%，且不低于两组基线。列原始分子和分母，L0 独立统计 |
| 接得住 | 从用户发现偏离并示意到正确中断，再到第一项有效人工修改。另记从接管请求到受管派发门关闭的 p95 | 纠偏中位时间比两个基线各缩短至少 20%，分别报告绝对时间。门关闭后旧代新增派发为 0 |
| 并行有效 | 重叠期间人和 Agent 是否各完成一项被采用的独立修改，是否重新口述同一决定 | 可观察到双方有效进展，抢焦点、历史误输入、错误分支提交、旧时间回流均为 0 |
| 守住底线 | 比对原件与各版内容，审计持久记录、导出及对模型响应。模拟空间不足、撤权、选中版本失效和中断重启 | 原件意外变化、未授权轨迹、悬空可恢复标志、旧审批生效均为 0。一例即阻断相关能力 |

样本小时逐人报告，不推断普适优势。**若树只让事后找文件更快，却没有让人更早看出偏差、正确接手或保住并行工作，这轮就没有证明过程树值得占据主界面。** 保留实况和标记，把复杂树收回按需展开。

## 附录 A　复测范围与隔离命令

本次使用 macOS 26.6.2 arm64、Node 24.8.0、npm 11.6.0、Python 3.12.6、APFS。基于 `git archive 9ee4884` 创建临时副本，复用已有依赖和三个原生二进制的副本。只在副本构建四个 TypeScript 工作区。**未重编或替换 VM 原生组件，未连接或操作运行中的 VM。** 原生相关套件含预检、拒绝路径、签名临时样本、源码契约和二进制自检。不能证明已有二进制与此提交可完全复现构建。

| 套件 | 通过 |
| --- | ---: |
| Policy / Core / App | 30 / 69 / 67 |
| macOS VM 相关 | 16 |
| Python SDK | 13 |
| 独立回环集成 | 3 |
| 合计 | **198** |

附录 B–D 是另外三组合成实验，不计入 198。**未实测**真实应用的多窗口保存、跨卷 5 GB 工程、强制断电、真实系统隐私界面、第三方客户端或人因指标。验证指纹为 SHA-256，按下方命令的文件顺序，原二进制在复测前后一致。

```text
8a3ae6d300f107649df717139b29553a2ea36779e5656bcdaab1713330031f71  batonpass-clone
07a9a53ed2e84ecefcef2524397ac4e5c21c7e351b51a1d16585964780b5267a  batonpass-vmhost
642a6072faef09a37ca6bcabfbe42b3f0b6b447dab31799c7f1f71da9fa7cfc6  batonpass-guest-agent
```

以下为可复现的等价命令。从项目根目录在单独的 macOS zsh 会话运行，需已有本地依赖、可用二进制、支持克隆的卷和本地回环测试权限。B–D 沿用 A 末尾工作目录，实验只创建并清理各自的合成目录。A 打印的复测副本可在核对完后单独移除。没有调用根目录的整体构建或 VM 安装脚本。

```bash
set -euo pipefail
git diff --name-status 9ee4884..2a459f9
git rev-parse 9ee4884
node -v
npm -v
python3 --version
sw_vers
uname -m
shasum -a 256 packages/macos-vm/bin/{batonpass-clone,batonpass-vmhost,guest-tools/batonpass-guest-agent}
R="$(mktemp -d "$PWD/.bp-tree-review.XXXXXX")"
printf 'Review copy %s\n' "$R"
git archive 9ee4884 | tar -xf - -C "$R"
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
export BATONPASS_CLONE_BIN="$PWD/packages/macos-vm/bin/batonpass-clone"
export BATONPASS_VMHOST_BIN="$PWD/packages/macos-vm/bin/batonpass-vmhost"
export BATONPASS_GUEST_TOOLS_DIR="$PWD/packages/macos-vm/bin/guest-tools"
export BATONPASS_GUEST_AGENT_BIN="$BATONPASS_GUEST_TOOLS_DIR/batonpass-guest-agent"
node --test packages/macos-vm/test/macos-vm.test.mjs
python3 -B -m unittest discover -s sdk/python -p 'test_*.py' -v
node --import tsx --test packages/core/test/l4-gate-and-mcp.integration.ts
```

## 附录 B　两目录同时保存与补偿

使用现有测试钩子按确定顺序模拟编辑器写入，走复制回退，隔离文件事务和真实 Guest 时序。观测到 `rolled_back RESTORE_DRIFT_CONFLICT false A2 B3`，A 的快照包含 A3、A2、A1。预期修复后保留 A3 与 B3 并提示人工核对。

```bash
node --input-type=module <<'JS'
import fs from 'node:fs'
import path from 'node:path'
import {ApfsFolderTimeMachine} from './packages/core/dist/apfs-clone.js'
import {WorkspaceCoordinator} from './packages/core/dist/workspace-coordinator.js'
const root = fs.mkdtempSync(path.resolve('.bp-undo-'))
try {
  const tm = new ApfsFolderTimeMachine({snapshotsDir:path.join(root,'snapshots'),
    cloneBinaryPath:path.join(root,'use-copy'),homeDir:root})
  const grants=new Map(), targets=[]
  const c=new WorkspaceCoordinator({timeMachine:tm,resolveGrant:id=>grants.get(id),
    journalPath:path.join(root,'journal.json')})
  const file=id=>path.join(root,id,'demo.txt')
  for(const id of ['A','B']){
    const hostPath=path.join(root,id)
    fs.mkdirSync(hostPath)
    grants.set(id,{id,hostPath,mountName:id,mode:'rw',enabled:true,addedAt:Date.now()})
    fs.writeFileSync(file(id),id+'1')
    const s=await c.createSnapshot(id,'v1')
    targets.push({grantId:id,mountName:id,snapshotId:s.snapshotId})
    fs.writeFileSync(file(id),id+'2')
  }
  const r=await c.executeRestore({kind:'timeline_rewind',checkpointId:'cp',targets,
    beforeMutateTargetHook(id){
      if(id==='B') for(const key of ['A','B']) fs.writeFileSync(file(key),key+'3')
    }})
  console.log(r.status,r.errorCode,r.recoveryRequired,...['A','B'].map(id=>fs.readFileSync(file(id),'utf8')))
  console.log('versions in A snapshots', tm.listSnapshots('A').map(s=>fs.readFileSync(path.join(s.snapshotPath,'demo.txt'),'utf8')))
} finally { fs.rmSync(root,{recursive:true,force:true}) }
JS
```

## 附录 C　建点、相等比较与“无变化”的边界

两档数据和计时见 §2b。修改可执行位并增加空目录后，三个差异数组均为空。与[当前只收集文件及链接、按类型和内容比较的实现](../../packages/core/src/apfs-clone.ts#L173)一致。这个结果不能用来认证权限、扩展属性、ACL、空目录或文档包语义完全相同。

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
  for (const n of [256,4096]) {
    for(let i=n===256?0:256;i<n;i++) fs.writeFileSync(path.join(dir,i+'.txt'),Buffer.alloc(4096,65))
    const median = a => a.sort((a,b)=>a-b)[2].toFixed(1)
    const build=[], diff=[]
    let s
    for(let i=0;i<6;i++){
      const a=performance.now()
      s=await tm.createSnapshot(grant,'fixture')
      const b=performance.now()
      tm.previewDiff(dir,s.snapshotPath)
      const c=performance.now()
      if(i){build.push(b-a);diff.push(c-b)}
    }
    console.log(n,s.method,median(build),median(diff),tm.listSnapshots(grant.id).length)
    if(n===256){
      fs.chmodSync(file,0o700)
      fs.mkdirSync(path.join(dir,'empty'))
      console.log('mode + empty',tm.previewDiff(dir,s.snapshotPath))
    }
  }
} finally { fs.rmSync(root,{recursive:true,force:true}) }
JS
```

## 附录 D　内存引用、清理与复制边界

合成 17 个检查点，无被动录制。第一次输出 `before false 16 17 true`，末项表示假 Git 文件存在于快照。清空内存环，以最早的单一基线模拟额外保护，再建一份，输出 `after 6 true`。这段实验直接组合存储类，未模拟完整应用启动过程。

```bash
node --input-type=module <<'JS'
import fs from 'node:fs'
import path from 'node:path'
import { TrajectoryStore } from './packages/core/dist/trajectory-store.js'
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
  fs.mkdirSync(path.join(dir,'.git'))
  fs.writeFileSync(path.join(dir,'.git','sample'),'dummy')
  const store=new TrajectoryStore()
  let first
  for (let i=1;i<=17;i++) {
    fs.writeFileSync(file,String(i))
    const protectedSnapshotIds=store.listActiveSnapshotIdsByGrant().get(grant.id) ?? []
    const s=await tm.createSnapshot(grant,'fixture',{protectedSnapshotIds})
    first ??= s
    store.recordCheckpoint({label:'test',trigger:'manual',recordAsStep:true,
      sharedFolderSnapshots:[{grantId:grant.id,mountName:'work',snapshotId:s.snapshotId}]})
  }
  console.log('before',store.isRecordingEnabled(),store.listActiveSnapshotIdsByGrant().get(grant.id).length,
    tm.listSnapshots(grant.id).length,fs.existsSync(path.join(first.snapshotPath,'.git','sample')))
  store.clear()
  await tm.createSnapshot(grant,'next',{protectedSnapshotIds:[first.snapshotId]})
  console.log('after',tm.listSnapshots(grant.id).length,fs.existsSync(first.snapshotPath))
} finally { fs.rmSync(root,{recursive:true,force:true}) }
JS
```
