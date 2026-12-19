// Experiment A2: per-glass-window renderer cost in Electron, with/without --process-per-site.
const { app, BrowserWindow, WebContentsView } = require('electron');
const { execFileSync } = require('child_process');
const os = require('os');
const S = process.env.SCRATCH_DIR || os.tmpdir();
if (process.env.PPS) app.commandLine.appendSwitch('process-per-site');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const mem = label => { const o = execFileSync('python3', [S + '/mem.py', String(process.pid)]).toString(); console.log(`[mem PPS=${!!process.env.PPS}] ${label}: ${o.trim().split('\n').pop()}`); };
app.dock?.hide();
app.whenReady().then(async () => {
  const wins = [];
  for (let i = 0; i < 5; i++) {
    const w = new BrowserWindow({ type: 'panel', show: false, focusable: false, width: 360, height: 240, x: 1000 + i * 30, y: 500 + i * 30, frame: false, transparent: true, vibrancy: 'hud', webPreferences: { sandbox: true } });
    await w.loadFile(S + '/glass.html'); w.showInactive(); wins.push(w);
    await sleep(700); mem(`${i + 1} glass windows (chrome UI only)`);
  }
  // seats: 2 seats in SAME partition same site vs different partitions
  for (let i = 0; i < 2; i++) {
    const v = new WebContentsView({ webPreferences: { partition: 'seatX' + i, sandbox: true } });
    wins[i].contentView.addChildView(v); v.setBounds({ x: 4, y: 30, width: 350, height: 200 });
    await v.webContents.loadFile(S + '/page.html'); await sleep(700); mem(`+seat ${i + 1} (own partition)`);
  }
  console.log(app.getAppMetrics().map(m => m.type + ':' + (m.memory.privateBytes ? (m.memory.privateBytes / 1024).toFixed(0) : (m.memory.workingSetSize / 1024).toFixed(0)) + 'MB').join(' '));
  app.quit();
});
