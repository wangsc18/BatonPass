'use strict';

const http = require('http');
const { execFileSync } = require('child_process');

function nowMs() {
  return Number(process.hrtime.bigint()) / 1e6;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function round(n, digits = 2) {
  const f = Math.pow(10, digits);
  return Math.round(n * f) / f;
}

function stats(arr) {
  if (!arr.length) return { n: 0 };
  const s = [...arr].sort((a, b) => a - b);
  const n = s.length;
  const median = n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
  const p95 = s[Math.min(n - 1, Math.ceil(n * 0.95) - 1)];
  const mean = s.reduce((a, b) => a + b, 0) / n;
  return {
    n,
    min: round(s[0]),
    median: round(median),
    p95: round(p95),
    max: round(s[n - 1]),
    mean: round(mean),
  };
}

function frontApp() {
  try {
    const asn = execFileSync('lsappinfo', ['front'], { encoding: 'utf8', timeout: 3000 }).trim();
    const info = execFileSync('lsappinfo', ['info', '-only', 'name', asn], { encoding: 'utf8', timeout: 3000 }).trim();
    const m = info.match(/"LSDisplayName"="([^"]*)"/);
    return m ? m[1] : info;
  } catch (e) {
    return `ERR:${e.message}`;
  }
}

function measureMemory(rootPid) {
  const psOut = execFileSync('ps', ['-axo', 'pid=,ppid=,rss=,command='], {
    encoding: 'utf8',
    timeout: 5000,
    maxBuffer: 10 * 1024 * 1024,
  });
  const rows = [];
  for (const line of psOut.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
    if (m) {
      rows.push({
        pid: Number(m[1]),
        ppid: Number(m[2]),
        rssKiB: Number(m[3]),
        cmd: m[4],
      });
    }
  }
  const kids = new Map();
  for (const r of rows) {
    if (!kids.has(r.ppid)) kids.set(r.ppid, []);
    kids.get(r.ppid).push(r.pid);
  }
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const pids = [];
  const stack = [rootPid];
  while (stack.length) {
    const p = stack.pop();
    const row = byPid.get(p);
    if (!row) continue;
    // Exclude ephemeral measurement helper binaries if present
    if (/^\s*(ps|footprint)\b/.test(row.cmd)) continue;
    pids.push(p);
    const ch = kids.get(p);
    if (ch) stack.push(...ch);
  }

  const args = ['-f', 'bytes', '--noCategories'];
  for (const p of pids) args.push('-p', String(p));
  const fpOut = execFileSync('/usr/bin/footprint', args, {
    encoding: 'utf8',
    timeout: 15000,
    maxBuffer: 10 * 1024 * 1024,
  });

  const perPid = new Map();
  for (const line of fpOut.split('\n')) {
    const m = line.match(/\[(\d+)\].*?Footprint:\s*(\d+)\s*B/);
    if (m) perPid.set(Number(m[1]), Number(m[2]));
  }
  const totMatch = fpOut.match(/Total Footprint:\s*(\d+)\s*B/);
  let totalBytes = 0;
  if (totMatch) {
    totalBytes = Number(totMatch[1]);
  } else {
    for (const v of perPid.values()) totalBytes += v;
  }

  const processes = [];
  let rssSumKiB = 0;
  const byType = {};
  for (const p of pids) {
    const row = byPid.get(p);
    const fpMiB = (perPid.get(p) || 0) / 1048576;
    const rssMiB = row.rssKiB / 1024;
    rssSumKiB += row.rssKiB;
    const tm = row.cmd.match(/--type=([\w-]+)/);
    const type = tm ? tm[1] : 'browser';
    byType[type] = (byType[type] || 0) + 1;
    processes.push({ pid: p, type, fpMiB: round(fpMiB, 1), rssMiB: round(rssMiB, 1) });
  }

  return {
    totalMiB: round(totalBytes / 1048576, 1),
    rssSumMiB: round(rssSumKiB / 1024, 1),
    nproc: pids.length,
    byType,
    processes,
  };
}

function glassHtml() {
  return `<!doctype html><meta charset="utf-8"><title>GlassFrame</title>
<style>
  html,body{margin:0;height:100%;overflow:hidden;background:transparent;font:12px/1.2 -apple-system,system-ui}
  .shell{box-sizing:border-box;width:100vw;height:100vh;border:4px solid rgba(14,165,233,.65);border-radius:10px;display:flex;flex-direction:column}
  .bar{height:30px;padding:0 10px;display:flex;align-items:center;gap:8px;color:#e0f2fe;background:rgba(15,23,42,.55);-webkit-app-region:drag}
  .pill{padding:2px 8px;border-radius:10px;background:#0ea5e9;color:#fff;font-weight:600}
</style>
<div class="shell"><div class="bar"><span>⬡ SANDBOX · Web</span><span class="pill" id="st">● AGENT</span><span id="meta" style="margin-left:auto"></span></div></div>`;
}

function membraneHtml() {
  return `<!doctype html><meta charset="utf-8"><title>Membrane</title>
<style>
  html,body{margin:0;width:100vw;height:100vh;overflow:hidden;background:rgba(14,165,233,0.03);cursor:pointer;user-select:none}
</style>
<body>
<script>
  window.__mEvents = [];
  let gotPointer = false;
  document.addEventListener('pointerdown', (e) => {
    gotPointer = true;
    window.__mEvents.push('pd:' + e.clientX + ',' + e.clientY + ':b=' + !!window.__membrane);
    e.preventDefault();
    e.stopPropagation();
    window.__membrane?.pointerDown({
      x: Math.round(e.clientX),
      y: Math.round(e.clientY),
      button: e.button,
      clientTs: performance.now(),
      via: 'pointerdown',
    });
  }, true);
  document.addEventListener('mousedown', (e) => {
    window.__mEvents.push('md:' + e.clientX + ',' + e.clientY + ':gp=' + gotPointer);
    if (!gotPointer) {
      e.preventDefault();
      e.stopPropagation();
      window.__membrane?.pointerDown({
        x: Math.round(e.clientX),
        y: Math.round(e.clientY),
        button: e.button,
        clientTs: performance.now(),
        via: 'mousedown',
      });
    }
    gotPointer = false;
  }, true);
</script>
</body>`;
}

function takeoverTargetHtml() {
  return `<!doctype html><meta charset="utf-8"><title>TakeoverTarget</title>
<style>
  body{font:14px -apple-system,system-ui;margin:24px;background:#fff;color:#111}
  .row{display:flex;gap:16px;align-items:center;margin-bottom:16px}
  button{padding:10px 20px;font-size:15px}
  input[type=text]{padding:8px 12px;width:280px;font-size:15px}
</style>
<div class="row">
  <button id="btn">Human Target Button</button>
  <button id="agent-btn">Agent Work Button</button>
</div>
<div class="row">
  <input id="q" type="text" placeholder="Click to focus and type">
  <label><input id="chk" type="checkbox"> Confirm toggle</label>
</div>
<pre id="out"></pre>
<script>
  window.__state = {
    humanBtnClicks: 0,
    agentBtnClicks: 0,
    events: [],
    lastClickTs: 0,
  };
  const log = (ev) => {
    window.__state.events.push(ev);
    if (window.__state.events.length > 80) window.__state.events.shift();
  };
  document.getElementById('btn').addEventListener('click', (e) => {
    window.__state.humanBtnClicks++;
    window.__state.lastClickTs = performance.now();
    log({ type: 'btn.click', trusted: e.isTrusted, hasFocus: document.hasFocus(), x: e.clientX, y: e.clientY });
  });
  document.getElementById('agent-btn').addEventListener('click', (e) => {
    window.__state.agentBtnClicks++;
    log({ type: 'agent-btn.click', trusted: e.isTrusted, hasFocus: document.hasFocus() });
  });
  const q = document.getElementById('q');
  ['focus', 'mousedown', 'click', 'keydown', 'input'].forEach((t) => {
    q.addEventListener(t, (e) => {
      log({ type: 'q.' + t, trusted: e.isTrusted, hasFocus: document.hasFocus(), key: e.key || null, val: q.value });
    });
  });
</script>`;
}

function seatAppHtml(id, size) {
  const cards = size === 'large' ? 600 : size === 'small' ? 80 : 280;
  const heapMiB = size === 'large' ? 28 : size === 'small' ? 4 : 16;
  return `<!doctype html><meta charset="utf-8"><title>SeatApp-${id}</title>
<style>
  body{margin:0;font:13px -apple-system,system-ui;background:#f8fafc;color:#0f172a}
  header{position:sticky;top:0;background:#0f172a;color:#fff;padding:10px 16px;display:flex;gap:12px;align-items:center}
  .grid{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;padding:12px}
  .card{background:#fff;border:1px solid #e2e8f0;border-radius:8px;padding:10px}
  #action-btn{position:fixed;left:420px;top:330px;width:120px;height:40px;z-index:50;background:#0ea5e9;color:#fff;border:0;border-radius:6px}
</style>
<header>
  <strong>Workspace Seat #${id}</strong>
  <input id="search" type="text" value="initial-seat-${id}" style="width:200px">
  <select id="filter"><option value="all">All</option><option value="open">Open</option><option value="done">Done</option></select>
  <span id="counter">clicks: 0</span>
</header>
<button id="action-btn">Center Action</button>
<canvas id="chart" width="880" height="220" style="display:block;margin:8px auto;background:#fff;border:1px solid #cbd5e1"></canvas>
<div class="grid" id="grid"></div>
<script>
  document.cookie = 'seat_cookie=seat_${id}_ok; path=/';
  try { sessionStorage.setItem('seat_id', '${id}'); } catch {}
  window.__seat = { id: '${id}', clicks: 0, resizes: 0, rafCount: 0, timerCount: 0, frozenEvents: 0, resumedEvents: 0 };
  window.addEventListener('resize', () => { window.__seat.resizes++; });
  document.addEventListener('freeze', () => { window.__seat.frozenEvents++; });
  document.addEventListener('resume', () => { window.__seat.resumedEvents++; });
  document.getElementById('action-btn').addEventListener('click', (e) => {
    window.__seat.clicks++;
    document.getElementById('counter').textContent = 'clicks: ' + window.__seat.clicks;
  });

  // Allocate realistic SPA DOM + Canvas backing store + JS heap (live + transient)
  const grid = document.getElementById('grid');
  const frag = document.createDocumentFragment();
  for (let i = 0; i < ${cards}; i++) {
    const c = document.createElement('article');
    c.className = 'card';
    c.innerHTML = '<h4>Task #' + i + ' (Seat ${id})</h4>' +
      '<p>Synthetic SPA item body text for layout and memory baseline.</p>' +
      '<div><input type="text" data-idx="' + i + '" value="val-' + i + '"><button>Edit</button></div>';
    frag.appendChild(c);
  }
  grid.appendChild(frag);

  // Retained JS heap + paint canvas (forces real dirty pages)
  const retained = new Uint8Array(${heapMiB} * 1024 * 1024);
  for (let i = 0; i < retained.length; i += 4096) retained[i] = (i ^ ${Number(id) || 1}) & 255;
  window.__retained = retained;
  // Also allocate some short-lived cache arrays that GC/memory pressure can reclaim
  window.__cache = [];
  for (let k = 0; k < 4; k++) {
    const b = new Uint8Array(2 * 1024 * 1024);
    for (let i = 0; i < b.length; i += 4096) b[i] = k + 1;
    window.__cache.push(b);
  }
  // Drop strong ref to half of cache so GC has something realistic to reclaim
  window.__cache.length = 2;

  const ctx = document.getElementById('chart').getContext('2d');
  let phase = 0;
  function draw() {
    window.__seat.rafCount++;
    phase = (phase + 2) % 880;
    ctx.fillStyle = '#f8fafc';
    ctx.fillRect(0, 0, 880, 220);
    ctx.fillStyle = '#0ea5e9';
    ctx.fillRect(phase, 40, 60, 120);
    requestAnimationFrame(draw);
  }
  requestAnimationFrame(draw);
  setInterval(() => { window.__seat.timerCount++; }, 50);
</script>`;
}

function axBenchHtml(targetNodes, formControls) {
  return `<!doctype html><meta charset="utf-8"><title>AXBench-${targetNodes}</title>
<style>
  body{font:13px -apple-system,system-ui;margin:16px}
  nav{display:flex;gap:12px;margin-bottom:12px}
  .editor{border:1px solid #94a3b8;padding:8px;min-height:40px;margin:8px 0}
  table{border-collapse:collapse;width:100%}
  td,th{border:1px solid #e2e8f0;padding:4px 6px}
</style>
<header>
  <nav aria-label="Main navigation">
    <a href="#home">Home</a><a href="#inbox">Inbox</a><a href="#tasks">Tasks</a><a href="#settings">Settings</a>
  </nav>
  <span id="status-badge" role="status">Draft</span>
  <button id="toggle-status" type="button">Mark Ready</button>
</header>
<main>
  <form id="main-form" aria-label="Primary form">
    <div id="primary-fields">
      <label>Subject <input id="subject" name="subject" type="text" value="Q4 Engineering Sync"></label>
      <label>Recipient <input id="recipient" name="recipient" type="email" value="team@example.com"></label>
      <label>Priority <select id="priority" name="priority"><option value="low">Low</option><option value="med" selected>Medium</option><option value="high">High</option></select></label>
      <label><input id="urgent" name="urgent" type="checkbox"> Urgent</label>
      <div id="rich-note" class="editor" contenteditable="true" role="textbox" aria-label="Meeting notes">Initial agenda draft.</div>
    </div>
    <div id="extra-fields"></div>
  </form>
  <section aria-label="Records">
    <table><thead><tr><th>ID</th><th>Title</th><th>Owner</th><th>Status</th><th>Action</th></tr></thead>
    <tbody id="rows"></tbody></table>
  </section>
</main>
<script>
  const extra = document.getElementById('extra-fields');
  const fFrag = document.createDocumentFragment();
  const extraForms = Math.max(0, ${formControls} - 5);
  for (let i = 0; i < extraForms; i++) {
    const wrap = document.createElement('div');
    const lbl = document.createElement('label');
    lbl.textContent = 'Field ' + i + ' ';
    let ctrl;
    if (i % 5 === 0) {
      ctrl = document.createElement('input'); ctrl.type = 'checkbox'; ctrl.id = 'chk-' + i;
    } else if (i % 5 === 1) {
      ctrl = document.createElement('select'); ctrl.id = 'sel-' + i;
      ['A', 'B', 'C'].forEach((v) => { const o = document.createElement('option'); o.value = v; o.textContent = v; ctrl.appendChild(o); });
    } else {
      ctrl = document.createElement('input'); ctrl.type = 'text'; ctrl.id = 'inp-' + i; ctrl.value = 'seed-' + i;
    }
    ctrl.name = 'f_' + i;
    lbl.appendChild(ctrl);
    wrap.appendChild(lbl);
    fFrag.appendChild(wrap);
  }
  extra.appendChild(fFrag);

  // Fill remaining DOM nodes using semantic table rows (each row = 1 tr + 5 td + 1 button = 7 elements)
  const currentCount = document.querySelectorAll('*').length;
  const rowsNeeded = Math.max(1, Math.floor((${targetNodes} - currentCount) / 7));
  const tbody = document.getElementById('rows');
  const rFrag = document.createDocumentFragment();
  for (let r = 0; r < rowsNeeded; r++) {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td>#' + r + '</td><td>Item ' + r + ' description text</td><td>Alice</td><td>Open</td><td><button type="button" data-row="' + r + '">Open</button></td>';
    rFrag.appendChild(tr);
  }
  tbody.appendChild(rFrag);

  document.getElementById('toggle-status').addEventListener('click', () => {
    const b = document.getElementById('status-badge');
    b.textContent = b.textContent === 'Draft' ? 'Ready for review' : 'Draft';
  });
  window.__domCount = document.querySelectorAll('*').length;
  window.__formCount = document.querySelectorAll('input,textarea,select,[contenteditable="true"]').length;
</script>`;
}

function startFixtureServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      if (u.pathname === '/glass.html') return res.end(glassHtml());
      if (u.pathname === '/membrane.html') return res.end(membraneHtml());
      if (u.pathname === '/takeover-target.html') return res.end(takeoverTargetHtml());
      if (u.pathname === '/seat-app.html') {
        const id = u.searchParams.get('id') || '1';
        const size = u.searchParams.get('size') || 'medium';
        return res.end(seatAppHtml(id, size));
      }
      if (u.pathname === '/ax-bench.html') {
        const nodes = Number(u.searchParams.get('nodes') || '2500');
        const forms = Number(u.searchParams.get('forms') || '80');
        return res.end(axBenchHtml(nodes, forms));
      }
      res.statusCode = 404;
      res.end('not found');
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        server,
        port,
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

module.exports = {
  nowMs,
  sleep,
  round,
  stats,
  frontApp,
  measureMemory,
  startFixtureServer,
};
