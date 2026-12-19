'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { app } = require('electron');

// Parse CLI flags: --exp=1|2|3 --out=/path/to/result.json
const argv = process.argv.slice(2);
const getArg = (prefix, def = '') => {
  const found = argv.find((a) => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : def;
};
const expId = getArg('--exp=', '1');
const outPath = getArg('--out=', '');

// Isolate userData into a temporary directory
const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), `pg-shell-m0-exp${expId}-`));
app.setPath('userData', tmpUserData);
app.commandLine.appendSwitch('process-per-site');
app.dock?.hide();
app.on('window-all-closed', (e) => e.preventDefault());

// Hard safety timeout to prevent hangs
const killTimer = setTimeout(() => {
  console.error(`[exp${expId}] HARD TIMEOUT after 120s`);
  cleanup();
  app.exit(2);
}, 120000);
killTimer.unref();

function cleanup() {
  try {
    fs.rmSync(tmpUserData, { recursive: true, force: true });
  } catch {}
}

const { runExp1 } = require('./exp1_takeover');
const { runExp2 } = require('./exp2_lod_freeze');
const { runExp3 } = require('./exp3_ax_diff');

app.whenReady().then(async () => {
  try {
    const meta = {
      exp: expId,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      timestamp: new Date().toISOString(),
    };
    let data;
    if (expId === '1') data = await runExp1();
    else if (expId === '2') data = await runExp2();
    else if (expId === '3') data = await runExp3();
    else throw new Error(`Unknown --exp=${expId}`);

    const payload = { meta, data };
    if (outPath) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, JSON.stringify(payload, null, 2));
    } else {
      console.log(JSON.stringify(payload, null, 2));
    }
    clearTimeout(killTimer);
    cleanup();
    app.exit(0);
  } catch (err) {
    console.error(`[exp${expId}] FAILED:`, err && err.stack ? err.stack : err);
    clearTimeout(killTimer);
    cleanup();
    app.exit(1);
  }
});
