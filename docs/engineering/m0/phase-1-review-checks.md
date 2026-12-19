# Phase 1 评审复核记录

2026-12-18 · 对应[工程评审](../PHASE_1_REVIEW.md)。从项目根目录运行。以下片段用于复核本次评审中引用的事实，不会启动浏览器图形界面或改写基准 JSON。实验只使用合成数据，最后两项在当前目录创建并清理独立临时目录，便于在同一卷比较。

## A. 静态语法与归档数据

仅需本机 Node 24。语法检查覆盖 10 个实验脚本。数据核对读入两组现有结果，共 7 份 JSON。断言针对这版存档，后续基准应按运行版本分别保留。

```sh
node - <<'NODE'
const fs = require('node:fs')
const {execFileSync} = require('node:child_process')
const paths = fs.readdirSync('bench/m0',{recursive:true}).filter(f=>/\.m?js$/.test(f))
if (paths.length === 0) throw new Error('No scripts found')
for (const f of paths) execFileSync(process.execPath, ['--check','bench/m0/'+f], {stdio:'inherit'})
console.log('Scripts parsed:', paths.length)
NODE
```

```sh
node - <<'NODE'
const assert = require('node:assert/strict')
const run = require('./bench/m0/shell/results/all.json')
for (const key of ['exp1','exp2','exp3']) {
  assert.deepEqual(run[key], require('./bench/m0/shell/results/'+key+'.json'))
}
const t = run.exp1.data.perTrial
const replay = t.map(x => x.e2e_send_to_replay_ms).sort((a,b) => a-b)
assert.equal(t.length,10)
assert.ok(t.every(x => x.firstClickWorked && x.zeroLeakedAgentClicks && x.staleRejected === 4))
console.log('replay median, max', ((replay[4]+replay[5])/2).toFixed(2), replay[9])
console.log('combined over 10ms', t.filter(x => x.e2e_with_dom_confirm_ms>10).map(x=>x.trial))
console.log('handoff max', Math.max(...t.map(x=>x.handoff_back_switch_ms)))
const real = run.exp2.data.real
console.log('MiB', Object.values(real.memoryMiB).map(x => x.totalMiB))
const large = run.exp3.data.pages.find(x => x.label === 'large_10000')
console.log('B', large.latencyMs.pipelineB_form_plus_observer_ms,
  'last KiB', large.sizes.formDiffSummary.jsonKiB + large.sizes.observerJsonKiB)
const net = require('./bench/m0/results/w1_3.json')
const group = net.loopbackBypass.withMinusLoopback
assert.equal(group.newDirectHitsTotal,0)
assert.equal(group.newProxyHitsTotal,7)
assert.ok(Object.values(group.probes).every(x=>x.fetchResult.status === 403))
assert.equal(net.matrix.asyncHoldReject.originSeen,0)
assert.equal(net.matrix.serviceWorker.autonomousBlockedByWebRequest.originSeen,0)
const cookies = require('./bench/m0/results/w1_4.json')
assert.equal(cookies.part3CdpNetworkSetCookies.countsBefore.networkGetAllCookies,6)
assert.equal(cookies.part4RevocationAndZeroDisk.countsAfterClearStorageData.networkGetAllCookies,0)
const ua = require('./bench/m0/results/v4.json').modes.mode5_appFallback_plus_4b.leakSummary
const flags = Object.entries(ua).filter(([k])=>k.endsWith('LeaksElectron'))
assert.equal(flags.length,12)
assert.ok(flags.every(([,v])=>v === false))
console.log('Archived observations checked')
NODE
```

本次归档重算得到重放中位 4.77 ms、最大 8.40 ms。包含等待旧动作结束和 DOM 查询的计时在编号 4、5、7、9 超出 10 ms，交还切换最大 441.67 ms。万节点 B 方案中位 3.47 ms，记录的最后一轮两个摘要合计 0.80 KiB。

## B. 现有表单差异函数的最小反例

只对本次已审阅的 [diffFormViewport](../../../bench/m0/shell/exp3_ax_diff.js#L152-L172) 提取纯函数并运行，避免加载 Electron 和启动页面。函数或代码边界变动时请先复核片段。后续应将该纯函数独立导出，直接做单元测试。

```sh
node - <<'NODE'
const fs = require('node:fs')
const vm = require('node:vm')
const src = fs.readFileSync('bench/m0/shell/exp3_ax_diff.js','utf8')
const fn = src.slice(src.indexOf('function diffFormViewport('), src.indexOf('async function benchPage('))
const diff = vm.runInNewContext('('+fn+')', {}, {timeout:250})
const snap = values => ({
  forms: values.map(v=>({k:'same',v,aria:null})), visibleBlocks:[],
  url:'', scrollX:0, scrollY:0, active:null
})
for (const [before,after] of [[['x'],['y']], [['x'],[]], [['x','y'],['x','y']], [['x','y'],['y','y']]]) {
  console.log(before, after, diff(snap(before),snap(after)).formChanges.length)
}
NODE
```

四行依次为正常改值、删除、同名且未改、同名且只改第一项。期望变更条数依次为 `1, 1, 0, 1`，本次实际为 `1, 0, 1, 0`。这些输入从已抽取字段开始，不覆盖 DOM 采集、浏览器事件或整个交还过程。

## C. Node 与 Electron 的文件复制语义

只在 macOS 的 APFS 测试目录使用。默认未设置 `ELECTRON_BIN` 时运行系统 Node。若要比较 Electron，请将该变量指向来源已验证且支持 Node 模式的开发用 Electron 可执行文件，不能指向正式应用。应用打包时应按最小权限关闭不需要的开发能力。

```sh
ELECTRON_RUN_AS_NODE=1 "${ELECTRON_BIN:-node}" - <<'NODE'
const fs = require('node:fs')
const {execFileSync} = require('node:child_process')
const path = require('node:path')
const dir = fs.mkdtempSync(path.join(process.cwd(), '.pg-review-'))
const src = path.join(dir,'source')
const link = path.join(dir,'link')
const results = []
try {
  fs.writeFileSync(src, Buffer.alloc(1024*1024, 0x55), {mode:0o640,flag:'wx'})
  fs.symlinkSync('source', link)
  const key = 'org.permeableglass.review'
  const attr = (...xs) => execFileSync('/usr/bin/xattr',xs,{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
  attr('-w',key,'test',src)
  for (const from of [src,link]) for (const flag of ['COPYFILE_FICLONE_FORCE','COPYFILE_FICLONE']) {
    const to = path.join(dir, path.basename(from)+'-'+flag)
    const row = {from:path.basename(from),flag}
    try {
      fs.copyFileSync(from,to,fs.constants[flag]|fs.constants.COPYFILE_EXCL)
      const st=fs.lstatSync(to)
      Object.assign(row,{result:'OK',mode:(st.mode&0o777).toString(8),symlink:st.isSymbolicLink(),xattr:attr(to).split('\n').includes(key),equal:fs.readFileSync(to).equals(fs.readFileSync(src))})
    } catch (e) {row.result=e.code || e.message}
    results.push(row)
  }
  console.log(process.platform,process.arch,process.version,process.versions.uv,attr('-p',key,src))
  console.table(results)
} finally {
  for (const name of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir,name))
  fs.rmdirSync(dir)
}
NODE
```

本次用系统 Node 24.8.0 和 Electron 40.10.3 的 Node 24.15.0 各做一次。两次均为 darwin / arm64 / libuv 1.51.0。强制模式在普通文件和链接源上均返回 `ENOSYS`。普通模式得到内容相同的 0640 文件，源链接被解引用，测试 xattr 未保留。未计时，也没有直接测块共享比例。系统 Node 与 Electron 的结果不可直接外推到其他构建或其他文件系统。

Electron 使用临时解压的原缓存，核对了 [40.10.3 发布记录](https://releases.electronjs.org/release/v40.10.3) 与[官方校验清单](https://github.com/electron/electron/releases/download/v40.10.3/SHASUMS256.txt)。本地 arm64 压缩包 SHA-256 为 `dfb6a853acdc547b6eedc97fa4a30693dba0bd310ab673e436b08b890772b529`。完整 bundle 严格签名验证未通过，包显示为 ad-hoc 签名。Node 模式启动时额外输出系统 `task_name_for_pid` 诊断，进程正常结束。没有更改签名、系统权限或缓存。

## D. 同卷原生克隆对照

仅用系统原生接口处理本实验新建的普通文件。此段需要 Python 3 和 macOS 自带的 `xattr`。它回答“同一卷的原生克隆调用能否成功”，不测试整棵目录一致性或完整的恢复日志。

```sh
python3 - <<'PY'
import ctypes, os, pathlib, subprocess, tempfile
with tempfile.TemporaryDirectory(prefix=".pg-review-", dir=".") as td:
    src, dst = (pathlib.Path(td) / p for p in ("source", "clone"))
    src.write_bytes(b"U" * 1048576)
    src.chmod(0o640)
    label = "org.permeableglass.review"
    subprocess.check_call(["/usr/bin/xattr", "-w", label, "test", src])
    clone = ctypes.CDLL(None, use_errno=True).clonefile
    clone.argtypes = (ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint32)
    clone.restype = ctypes.c_int
    outcome = clone(os.fsencode(src), os.fsencode(dst), 0)
    if outcome != 0:
        raise OSError(ctypes.get_errno(), "clonefile")
    print("clonefile", outcome, "equal", src.read_bytes() == dst.read_bytes(),
          "mode", oct(dst.stat().st_mode & 0o777), "xattr", subprocess.check_output(["/usr/bin/xattr", "-p", label, dst]).strip() == b"test")
PY
```

本次返回 `clonefile 0 equal True mode 0o640 xattr True`。不据此断言 ACL、硬链接、稀疏文件、文件冲突与断电后恢复均已解决。

## E. 发布前静态检查提示

```sh
rg -l '/Users/|\.gemini/antigravity/brain|/private/var/folders/|/var/folders/' bench docs/engineering/research PERMEABLE_GLASS_UIST2027_MASTER_PLAN.md
```

本次在启动器、研究脚本及部分材料中发现个人绝对路径或临时工作路径。该命令仅列出候选文件，不能代替密钥、依赖、运行时安全和打包签名检查。项目尚无配置好的 lint、依赖审计及正式安全扫描任务。
