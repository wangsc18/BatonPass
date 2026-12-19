// Experiment C: host Chrome (installed) headless, isolated profile, CDP over pipe (no TCP port).
// node chrome_exp.mjs
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
const S = process.env.SCRATCH_DIR || os.tmpdir();
const PAGE = 'file://' + S + '/page.html';
const REAL = ['https://en.wikipedia.org/wiki/Macintosh','https://github.com/electron/electron','https://news.ycombinator.com'];
const prof = '/tmp/pg-chrome-prof-' + Date.now();
const headless = process.argv[2] !== 'headful';
const args = [ headless ? '--headless=new' : '--window-position=-3000,-3000', '--user-data-dir=' + prof, '--remote-debugging-pipe',
  '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking',
  '--disable-component-update', '--disable-sync', '--enable-unsafe-swiftshader', 'about:blank'];
const ch = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', args, { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
const wr = ch.stdio[3], rd = ch.stdio[4];
let id = 0, buf = '', pend = new Map(), listeners = [];
rd.on('data', d => { buf += d.toString(); let i; while ((i = buf.indexOf('\0')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
  if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } else listeners.forEach(f => f(m)); } });
const send = (method, params = {}, sessionId) => new Promise(r => { const i = ++id; pend.set(i, r); wr.write(JSON.stringify({ id: i, method, params, sessionId }) + '\0'); });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const mem = (label) => { const o = execFileSync('python3', [S + '/mem.py', String(ch.pid)]).toString(); const t = o.trim().split('\n').pop(); console.log(`[mem] ${label}: ${t}`); return o; };
async function newPage(url, ctx) {
  const p = { url: 'about:blank' }; if (ctx) p.browserContextId = ctx;
  const { result: { targetId } } = await send('Target.createTarget', p);
  const { result: { sessionId } } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Page.enable', {}, sessionId); await send('Runtime.enable', {}, sessionId);
  await send('Page.navigate', { url }, sessionId); await sleep(1500);
  return { targetId, sessionId };
}
const ev = async (expr, s) => (await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, s)).result?.result?.value;
(async () => {
  await sleep(2500);
  const ver = await send('Browser.getVersion'); console.log('version', ver.result.product, 'headless=', headless);
  console.log(mem('baseline about:blank'));
  const ctx1 = (await send('Target.createBrowserContext', { disposeOnDetach: false })).result.browserContextId;
  const { sessionId: s } = await newPage(PAGE, ctx1);
  mem('+1 context test page');
  // input tests
  const rect = await ev(`JSON.stringify(['t','b','f','drag','drop','c'].reduce((o,k)=>{const r=document.getElementById(k).getBoundingClientRect();o[k]=[r.x+r.width/2,r.y+r.height/2];return o},{}))`, s);
  const R = JSON.parse(rect);
  const click = async ([x, y]) => { for (const type of ['mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, s); };
  await click(R.t);
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', code: 'KeyA', text: 'a', windowsVirtualKeyCode: 65 }, s);
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 }, s);
  await send('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 }, s);
  await send('Input.insertText', { text: '你好' }, s);
  await click(R.c);
  // drag via mouse (Input.setInterceptDrags off => native drag in headless?)
  await send('Input.setInterceptDrags', { enabled: true }, s);
  let dragData = null; listeners.push(m => { if (m.method === 'Input.dragIntercepted') dragData = m.params.data; });
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: R.drag[0], y: R.drag[1], button: 'left', clickCount: 1 }, s);
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: R.drag[0] + 10, y: R.drag[1] + 10, button: 'left', buttons: 1 }, s);
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: R.drop[0], y: R.drop[1], button: 'left', buttons: 1 }, s);
  await sleep(300);
  if (dragData) { for (const type of ['dragEnter', 'dragOver', 'drop']) await send('Input.dispatchDragEvent', { type, x: R.drop[0], y: R.drop[1], data: dragData }, s); }
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: R.drop[0], y: R.drop[1], button: 'left', clickCount: 1 }, s);
  // file chooser intercept
  await send('Page.setInterceptFileChooserDialog', { enabled: true }, s);
  let fc = null; listeners.push(m => { if (m.method === 'Page.fileChooserOpened') fc = m.params; });
  await click(R.f); await sleep(500);
  if (fc) { await send('DOM.enable', {}, s); await send('DOM.setFileInputFiles', { files: [S + '/page.html'], backendNodeId: fc.backendNodeId }, s); }
  // JS dialog
  let dlg = null; listeners.push(m => { if (m.method === 'Page.javascriptDialogOpening') { dlg = m.params; send('Page.handleJavaScriptDialog', { accept: true }, s); } });
  await ev(`setTimeout(()=>{alert('hi');window.__log.push('alert returned')},10)`, s); await sleep(800);
  await sleep(500);
  console.log('dragIntercepted=', !!dragData, 'fileChooserOpened=', !!fc, 'dialog=', dlg && dlg.type);
  console.log('PAGE LOG:\n' + (await ev(`window.__log.join('\\n')`, s)));
  console.log('input value=', await ev(`document.getElementById('t').value`, s));
  // screencast fps for a moving page
  await ev(`(()=>{const d=document.createElement('div');d.style.cssText='width:50px;height:50px;background:red;position:fixed;top:0;animation:mv 1s infinite alternate';const st=document.createElement('style');st.textContent='@keyframes mv{from{left:0}to{left:400px}}';document.head.append(st);document.body.append(d)})()`, s);
  let frames = 0, bytes = 0; listeners.push(m => { if (m.method === 'Page.screencastFrame' && m.sessionId === s) { frames++; bytes += m.params.data.length; send('Page.screencastFrameAck', { sessionId: m.params.sessionId }, s); } });
  await send('Page.startScreencast', { format: 'jpeg', quality: 70, everyNthFrame: 1 }, s);
  await sleep(3000); await send('Page.stopScreencast', {}, s);
  console.log(`screencast: ${frames} frames/3s, avg ${(bytes / Math.max(frames, 1) / 1024 * 0.75).toFixed(1)} KiB/frame (jpeg q70, default viewport)`);
  mem('after screencast');
  // incremental: 3 more isolated contexts with heavy page
  for (let i = 0; i < 3; i++) { const c = (await send('Target.createBrowserContext', {})).result.browserContextId; await newPage(REAL[i], c); await sleep(4000); mem(`+${i + 2} contexts (${REAL[i]})`); }
  // dispose one
  await send('Target.disposeBrowserContext', { browserContextId: ctx1 }); await sleep(1500); mem('after disposing ctx1');
  await send('Browser.close'); await sleep(500);
  fs.rmSync(prof, { recursive: true, force: true });
  process.exit(0);
})();
