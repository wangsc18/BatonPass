// Experiment A3: risks — native <select> popup (NSMenu) and clipboard clobber, focus emulation.
const { app, BrowserWindow, WebContentsView, clipboard } = require('electron');
const { execFileSync } = require('child_process');
const os = require('os');
const S = process.env.SCRATCH_DIR || os.tmpdir();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const front = () => { const asn = execFileSync('lsappinfo', ['front']).toString().trim(); return execFileSync('lsappinfo', ['info', '-only', 'name', asn]).toString().trim(); };
const withTimeout = (p, ms) => Promise.race([p.then(() => 'returned'), sleep(ms).then(() => 'TIMEOUT(blocked)')]);
app.dock?.hide();
app.whenReady().then(async () => {
  const win = new BrowserWindow({ type: 'panel', show: false, focusable: false, width: 420, height: 300, x: 1100, y: 500, frame: false, transparent: true, vibrancy: 'hud' });
  win.showInactive();
  const v = new WebContentsView({ webPreferences: { partition: 'risk', sandbox: true, disableDialogs: true } });
  v.webContents.session.setPermissionRequestHandler((wc, perm, cb) => { console.log('permission request:', perm); cb(false); });
  v.webContents.session.setPermissionCheckHandler((wc, perm) => { if (perm.startsWith('clipboard')) console.log('permission check:', perm); return false; });
  win.contentView.addChildView(v); v.setBounds({ x: 0, y: 0, width: 420, height: 300 });
  await v.webContents.loadFile(S + '/risk.html');
  const dbg = v.webContents.debugger; dbg.attach('1.3'); const send = (m, p = {}) => dbg.sendCommand(m, p);
  const ev = async e => (await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true })).result.value;
  const R = JSON.parse(await ev(`JSON.stringify(['s','cp'].reduce((o,k)=>{const r=document.getElementById(k).getBoundingClientRect();o[k]=[r.x+r.width/2,r.y+r.height/2];return o},{}))`));
  console.log('hasFocus default:', await ev('document.hasFocus()'));
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  console.log('hasFocus with Emulation.setFocusEmulationEnabled:', await ev('document.hasFocus()'));
  // clipboard clobber test
  const orig = clipboard.readText(); const fmts = clipboard.availableFormats(); const cc0 = execFileSync('osascript', ['-l', 'JavaScript', '-e', 'ObjC.import("AppKit");$.NSPasteboard.generalPasteboard.changeCount']).toString().trim();
  for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: R.cp[0], y: R.cp[1], button: 'left', clickCount: 1 });
  await sleep(500);
  const cc1 = execFileSync('osascript', ['-l', 'JavaScript', '-e', 'ObjC.import("AppKit");$.NSPasteboard.generalPasteboard.changeCount']).toString().trim();
  console.log('clipboard after agent-click copy:', JSON.stringify(clipboard.readText()), 'changeCount', cc0, '->', cc1);
  // native select popup test
  console.log('front before select:', front());
  const r1 = await withTimeout((async () => { for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x: R.s[0], y: R.s[1], button: 'left', clickCount: 1 }); })(), 3000);
  await sleep(500);
  console.log('select click via CDP:', r1, ' front now:', front());
  const r2 = await withTimeout(send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }), 2000);
  console.log('escape:', r2);
  // keyboard path that avoids the popup: focus + ArrowDown
  await ev(`document.getElementById('s').focus()`);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 });
  await sleep(300);
  console.log('after focus+ArrowDown value=', await ev(`document.getElementById('s').value`), 'front:', front());
  console.log('PAGE LOG:', await ev(`window.__log.join(' | ')`));
  if (clipboard.readText() !== orig) { console.log('restoring user clipboard (formats were', fmts, ')'); clipboard.writeText(orig); } app.quit();
});
