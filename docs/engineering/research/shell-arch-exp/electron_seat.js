// Experiment A: Electron glass shell. Inactive panel window + WebContentsView in in-memory partition,
// driven via webContents.debugger (CDP). Checks focus theft, event delivery, memory.
const { app, BrowserWindow, WebContentsView, session } = require('electron');
const { execFileSync } = require('child_process');
const os = require('os');
const S = process.env.SCRATCH_DIR || os.tmpdir();
const PAGE = 'file://' + S + '/page.html';
const REAL = ['https://en.wikipedia.org/wiki/Macintosh','https://github.com/electron/electron','https://news.ycombinator.com'];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const front = () => { try { const asn = execFileSync('lsappinfo', ['front']).toString().trim(); return execFileSync('lsappinfo', ['info', '-only', 'name', asn]).toString().trim(); } catch (e) { return 'ERR ' + e.message; } };
const mem = label => { const o = execFileSync('python3', [S + '/mem.py', String(process.pid)]).toString(); console.log(`[mem] ${label}: ${o.trim().split('\n').pop()}`); return o; };
const metrics = () => app.getAppMetrics().map(m => `${m.type}:${(m.memory.workingSetSize / 1024).toFixed(0)}MB`).join(' ');
app.dock?.hide(); // accessory-like: no Dock icon
app.whenReady().then(async () => {
  console.log('electron', process.versions.electron, 'chrome', process.versions.chrome);
  console.log('front before:', front());
  const win = new BrowserWindow({ type: 'panel', show: false, width: 900, height: 700, x: process.env.SMALL ? 1100 : 60, y: process.env.SMALL ? 500 : 60, frame: false, transparent: true,
    vibrancy: 'hud', visualEffectState: 'active', focusable: process.env.FOCUSABLE !== '0', hasShadow: false, alwaysOnTop: true, webPreferences: { sandbox: true, contextIsolation: true } });
  win.loadURL('data:text/html,<body style="margin:0;border:4px solid rgba(14,165,233,.6);height:100vh;box-sizing:border-box;background:transparent"></body>');
  win.setAlwaysOnTop(true, 'floating'); win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.showInactive();
  await sleep(800);
  console.log('front after showInactive:', front(), 'win.isFocused=', win.isFocused(), 'isVisible=', win.isVisible());
  mem('shell only (glass window, no seat)');
  const mk = async (url, part) => {
    const v = new WebContentsView({ webPreferences: { partition: part, disableDialogs: !!process.env.NODIALOG, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    win.contentView.addChildView(v); v.setBounds({ x: 4, y: 34, width: 892, height: 662 });
    await v.webContents.loadURL(url); return v;
  };
  const v = await mk(PAGE, 'seat-1'); // no "persist:" => in-memory session
  await sleep(1000);
  console.log('front after load:', front(), 'win.isFocused=', win.isFocused());
  mem('+1 seat test page');
  const wc = v.webContents, dbg = wc.debugger; dbg.attach('1.3');
  const send = (m, p = {}) => dbg.sendCommand(m, p);
  const ev = async e => (await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true })).result.value;
  const R = JSON.parse(await ev(`JSON.stringify(['t','b','f','drag','drop','c'].reduce((o,k)=>{const r=document.getElementById(k).getBoundingClientRect();o[k]=[r.x+r.width/2,r.y+r.height/2];return o},{}))`));
  const click = async ([x, y]) => { for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }); };
  await ev(`window.__log.push('--- CDP phase ---')`);
  await click(R.t);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', text: 'a', windowsVirtualKeyCode: 65 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 });
  await send('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 });
  await send('Input.insertText', { text: '你好' });
  await click(R.c);
  console.log('front after click+type+ime:', front());
  await send('Input.setInterceptDrags', { enabled: true });
  let dragData = null, fc = null, dlg = null;
  dbg.on('message', (_e, method, params) => {
    if (method === 'Input.dragIntercepted') dragData = params.data;
    if (method === 'Page.fileChooserOpened') fc = params;
    if (method === 'Page.javascriptDialogOpening') { dlg = params; send('Page.handleJavaScriptDialog', { accept: true }); }
  });
  await send('Page.enable');
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: R.drag[0], y: R.drag[1], button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: R.drag[0] + 10, y: R.drag[1] + 10, button: 'left', buttons: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: R.drop[0], y: R.drop[1], button: 'left', buttons: 1 });
  await sleep(300);
  if (dragData) for (const type of ['dragEnter', 'dragOver', 'drop']) await send('Input.dispatchDragEvent', { type, x: R.drop[0], y: R.drop[1], data: dragData });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: R.drop[0], y: R.drop[1], button: 'left', clickCount: 1 });
  await send('Input.setInterceptDrags', { enabled: false });
  console.log('front after drag:', front());
  await send('Page.setInterceptFileChooserDialog', { enabled: true });
  await click(R.f); await sleep(500);
  if (fc) { await send('DOM.enable'); await send('DOM.setFileInputFiles', { files: [S + '/page.html'], backendNodeId: fc.backendNodeId }); }
  await sleep(300); console.log('front after filechooser:', front());
  if (process.env.NOALERT) await ev(`window.alert=window.confirm=window.prompt=()=>{window.__log.push('alert overridden')}`);
  for (let k = 0; k < 3; k++) { await ev(`setTimeout(()=>{alert('hi');window.__log.push('alert returned')},10)`); await sleep(800); console.log('front after alert#'+k+':', front(), 'win.isFocused=', win.isFocused()); }
  console.log('front after alert:', front());
  console.log('dragIntercepted=', !!dragData, 'fileChooserOpened=', !!fc, 'dialog=', dlg && dlg.type);
  // sendInputEvent path (Electron API, no CDP)
  await ev(`window.__log.push('--- sendInputEvent phase ---')`);
  for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, x: Math.round(R.b[0]), y: Math.round(R.b[1]), button: 'left', clickCount: 1 });
  wc.sendInputEvent({ type: 'keyDown', keyCode: 'B' }); wc.sendInputEvent({ type: 'char', keyCode: 'B' }); wc.sendInputEvent({ type: 'keyUp', keyCode: 'B' });
  await sleep(500);
  console.log('front after all input:', front(), 'win.isFocused=', win.isFocused(), 'wc.isFocused=', wc.isFocused());
  console.log('PAGE LOG:\n' + await ev(`window.__log.join('\\n')`));
  console.log('input value=', await ev(`document.getElementById('t').value`), ' visibility=', await ev('document.visibilityState'), ' hasFocus=', await ev('document.hasFocus()'));
  // rAF / screencast-equivalent check: capturePage for LoD1 crop
  const t0 = Date.now(); const img = await wc.capturePage({ x: 0, y: 0, width: 320, height: 110 }); console.log('capturePage 320x110 ms=', Date.now() - t0, 'size=', img.getSize());
  mem('after input');
  for (let i = 0; i < (process.env.NOREAL ? 0 : 3); i++) { await mk(REAL[i], 'seat-h' + i); await sleep(4000); mem(`+${i + 2} seats (${REAL[i]})`); }
  console.log('metrics:', metrics());
  // hidden-window throttle check
  console.log('raf/s while visible:', await ev(`new Promise(r=>{const a=window.__raf;setTimeout(()=>r(window.__raf-a),1000)})`));
  win.hide(); await sleep(1200);
  console.log('raf/s while window hidden (backgroundThrottling:false):', await ev(`new Promise(r=>{let n=0;const s=performance.now();const f=()=>{n++;if(performance.now()-s<1000)requestAnimationFrame(f);else r(n)};requestAnimationFrame(f);setTimeout(()=>r('timeout n='+n),1500)})`));
  console.log('front at end:', front());
  app.quit();
});
