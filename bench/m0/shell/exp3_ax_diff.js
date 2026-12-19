'use strict';

const { BrowserWindow, WebContentsView } = require('electron');
const { nowMs, sleep, round, stats, startFixtureServer } = require('./common');

function cdpCall(dbg, method, params = {}, timeoutMs = 15000) {
  return Promise.race([
    dbg.sendCommand(method, params),
    sleep(timeoutMs).then(() => {
      throw new Error(`CDP timeout (${timeoutMs}ms): ${method}`);
    }),
  ]);
}

const EXTRACT_FORM_VIEWPORT_JS = `(() => {
  const vh = window.innerHeight || 700;
  const vw = window.innerWidth || 900;
  const forms = [];
  const els = document.querySelectorAll('input, textarea, select, [contenteditable="true"], [role="textbox"], [role="combobox"], [role="checkbox"], [role="switch"]');
  for (let i = 0; i < els.length; i++) {
    const el = els[i];
    const tag = el.tagName;
    const key = el.id || el.name || (tag + ':' + i);
    let value;
    if (tag === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
      value = !!el.checked;
    } else if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      value = el.value;
    } else {
      value = (el.textContent || '').slice(0, 300);
    }
    forms.push({
      k: key,
      tag,
      type: el.type || el.getAttribute('role') || '',
      v: value,
      aria: el.getAttribute('aria-checked') || el.getAttribute('aria-expanded') || null,
    });
  }
  // Visible viewport text & status regions (bounded to keep diff fast and concise)
  const visibleBlocks = [];
  const candidates = document.querySelectorAll('h1,h2,h3,[role="status"],[role="alert"],button,a,td,p,article');
  const step = candidates.length > 400 ? Math.ceil(candidates.length / 400) : 1;
  for (let i = 0; i < candidates.length && visibleBlocks.length < 80; i += step) {
    const el = candidates[i];
    const r = el.getBoundingClientRect();
    if (r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw && r.width > 0 && r.height > 0) {
      const txt = (el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 120);
      if (txt) visibleBlocks.push((el.id || el.tagName) + ':' + txt);
    }
  }
  const ae = document.activeElement;
  return {
    url: location.href,
    title: document.title,
    scrollX: Math.round(window.scrollX),
    scrollY: Math.round(window.scrollY),
    active: ae ? (ae.id || ae.name || ae.tagName) : null,
    forms,
    visibleBlocks,
  };
})()`;

const INSTALL_OBSERVER_JS = `(() => {
  if (window.__pgObs) { try { window.__pgObs.disconnect(); } catch {} }
  window.__pgMut = [];
  const push = (entry) => {
    if (window.__pgMut.length < 64) window.__pgMut.push(entry);
  };
  const desc = (el) => {
    if (!el || el.nodeType !== 1) return el && el.parentElement ? desc(el.parentElement) : 'doc';
    return (el.tagName || '') + (el.id ? '#' + el.id : '') + (el.getAttribute('role') ? '[' + el.getAttribute('role') + ']' : '');
  };
  window.__pgObs = new MutationObserver((list) => {
    for (const m of list) {
      if (m.type === 'characterData') {
        push({ t: 'text', el: desc(m.target), v: (m.target.data || '').slice(0, 120) });
      } else if (m.type === 'attributes') {
        push({ t: 'attr', el: desc(m.target), a: m.attributeName, v: m.target.getAttribute(m.attributeName) });
      } else if (m.type === 'childList') {
        push({ t: 'child', el: desc(m.target), add: m.addedNodes.length, rem: m.removedNodes.length, txt: (m.target.textContent || '').trim().slice(0, 120) });
      }
    }
  });
  window.__pgObs.observe(document.body || document.documentElement, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['aria-checked', 'aria-expanded', 'aria-selected', 'aria-pressed', 'value', 'disabled', 'class'],
  });
  return true;
})()`;

const DRAIN_OBSERVER_JS = `(() => {
  const muts = window.__pgMut ? window.__pgMut.splice(0) : [];
  if (window.__pgObs) { try { window.__pgObs.disconnect(); } catch {} window.__pgObs = null; }
  return muts;
})()`;

function summarizeAxNode(n) {
  if (n.ignored) return null;
  const role = n.role && n.role.value;
  if (!role || role === 'none' || role === 'generic' || role === 'InlineTextBox') return null;
  const name = n.name && n.name.value !== undefined ? String(n.name.value).slice(0, 120) : '';
  const val = n.value && n.value.value !== undefined ? String(n.value.value).slice(0, 200) : '';
  let props = '';
  if (n.properties && n.properties.length) {
    for (const p of n.properties) {
      if (p.name === 'checked' || p.name === 'selected' || p.name === 'expanded' || p.name === 'focused') {
        props += `${p.name}=${p.value && p.value.value};`;
      }
    }
  }
  return {
    key: n.backendDOMNodeId ? `b:${n.backendDOMNodeId}` : `n:${n.nodeId}`,
    sig: `${role}|${name}|${val}|${props}`,
    role,
    name,
    val,
    props,
  };
}

function diffAxTrees(beforeNodes, afterNodes) {
  const mapBefore = new Map();
  for (let i = 0; i < beforeNodes.length; i++) {
    const s = summarizeAxNode(beforeNodes[i]);
    if (s) mapBefore.set(s.key, s);
  }
  const changed = [];
  const added = [];
  const seen = new Set();
  for (let i = 0; i < afterNodes.length; i++) {
    const s = summarizeAxNode(afterNodes[i]);
    if (!s) continue;
    seen.add(s.key);
    const prev = mapBefore.get(s.key);
    if (!prev) {
      added.push({ key: s.key, role: s.role, name: s.name, val: s.val });
    } else if (prev.sig !== s.sig) {
      changed.push({ key: s.key, role: s.role, name: s.name, before: prev.val || prev.name || prev.props, after: s.val || s.name || s.props });
    }
  }
  const removed = [];
  for (const [k, prev] of mapBefore.entries()) {
    if (!seen.has(k)) removed.push({ key: k, role: prev.role, name: prev.name });
  }
  return { changed, added, removed };
}

function diffFormViewport(before, after) {
  const prevForms = new Map(before.forms.map((f) => [f.k, f]));
  const formChanges = [];
  for (const f of after.forms) {
    const p = prevForms.get(f.k);
    if (!p) {
      formChanges.push({ k: f.k, op: 'added', after: f.v });
    } else if (p.v !== f.v || p.aria !== f.aria) {
      formChanges.push({ k: f.k, op: 'changed', before: p.v, after: f.v, ariaAfter: f.aria });
    }
  }
  const prevBlocks = new Set(before.visibleBlocks);
  const newVisibleBlocks = after.visibleBlocks.filter((b) => !prevBlocks.has(b));
  return {
    urlChanged: before.url !== after.url ? { before: before.url, after: after.url } : null,
    scrollDelta: { dx: after.scrollX - before.scrollX, dy: after.scrollY - before.scrollY },
    activeChanged: before.active !== after.active ? { before: before.active, after: after.active } : null,
    formChanges,
    newVisibleBlocks: newVisibleBlocks.slice(0, 30),
  };
}

async function benchPage(win, label, url, isSynthetic, rounds = 5) {
  const view = new WebContentsView({
    webPreferences: {
      partition: `ax-${label}`,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      disableDialogs: true,
      backgroundThrottling: false,
    },
  });
  win.contentView.addChildView(view);
  view.setBounds({ x: 0, y: 0, width: 900, height: 700 });

  try {
    await Promise.race([
      view.webContents.loadURL(url),
      sleep(12000).then(() => {
        throw new Error(`loadURL timeout: ${url}`);
      }),
    ]);
    await sleep(isSynthetic ? 300 : 1500);

    const dbg = view.webContents.debugger;
    dbg.attach('1.3');
    const tEnable0 = nowMs();
    await cdpCall(dbg, 'Accessibility.enable');
    const axEnableMs = round(nowMs() - tEnable0);

    const evalPage = async (expr) => {
      const r = await cdpCall(dbg, 'Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      return r.result ? r.result.value : undefined;
    };

    const meta = await evalPage(`({
      domNodes: document.querySelectorAll('*').length,
      formControls: document.querySelectorAll('input,textarea,select,[contenteditable="true"]').length,
      title: document.title
    })`);

    const metrics = {
      axFullCdpMs: [],
      axFullDiffMs: [],
      axFullTotalMs: [],
      axDepth6CdpMs: [],
      formEvalMs: [],
      formDiffMs: [],
      observerDrainMs: [],
      pipelineA_fullAx_plus_form_ms: [],
      pipelineB_form_plus_observer_ms: [],
    };
    let lastSizes = null;

    // 1 warmup + N measured rounds
    for (let r = 0; r < rounds + 1; r++) {
      const axBeforeRes = await cdpCall(dbg, 'Accessibility.getFullAXTree');
      const formBefore = await evalPage(EXTRACT_FORM_VIEWPORT_JS);
      await evalPage(INSTALL_OBSERVER_JS);

      // Simulate human takeover edits
      if (isSynthetic) {
        await evalPage(`(() => {
          const s = document.getElementById('subject');
          s.value = 'Q4 Engineering Sync — rev ${r}';
          const rec = document.getElementById('recipient');
          rec.value = 'rev${r}@example.com';
          const chk = document.getElementById('urgent');
          chk.checked = ${r % 2 === 0};
          const pri = document.getElementById('priority');
          pri.value = '${r % 2 === 0 ? 'high' : 'low'}';
          document.getElementById('rich-note').textContent = 'Human edited agenda at round ${r}';
          document.getElementById('toggle-status').click();
          window.scrollTo(0, ${(r % 2 === 0) ? 240 : 0});
          s.focus();
          return true;
        })()`);
      } else {
        await evalPage(`(() => {
          window.scrollTo(0, ${(r % 2 === 0) ? 450 : 0});
          const inp = document.querySelector('input[type="text"], input[type="search"]');
          if (inp) { inp.value = 'human-edit-${r}'; inp.focus(); }
          return true;
        })()`);
      }

      // Measure 1: Full AX tree CDP + Diff
      const tAx0 = nowMs();
      const axAfterRes = await cdpCall(dbg, 'Accessibility.getFullAXTree');
      const tAx1 = nowMs();
      const axDelta = diffAxTrees(axBeforeRes.nodes, axAfterRes.nodes);
      const tAx2 = nowMs();

      // Measure 2: Depth-6 AX tree CDP
      const tD60 = nowMs();
      const axD6Res = await cdpCall(dbg, 'Accessibility.getFullAXTree', { depth: 6 });
      const tD61 = nowMs();

      // Measure 3: Form + Viewport extraction + Diff
      const tForm0 = nowMs();
      const formAfter = await evalPage(EXTRACT_FORM_VIEWPORT_JS);
      const tForm1 = nowMs();
      const formDelta = diffFormViewport(formBefore, formAfter);
      const tForm2 = nowMs();

      // Measure 4: Drain MutationObserver
      const tObs0 = nowMs();
      const muts = await evalPage(DRAIN_OBSERVER_JS);
      const tObs1 = nowMs();

      if (r > 0) {
        const axCdp = tAx1 - tAx0;
        const axDiff = tAx2 - tAx1;
        const formEval = tForm1 - tForm0;
        const formDiff = tForm2 - tForm1;
        const obsDrain = tObs1 - tObs0;

        metrics.axFullCdpMs.push(axCdp);
        metrics.axFullDiffMs.push(axDiff);
        metrics.axFullTotalMs.push(axCdp + axDiff);
        metrics.axDepth6CdpMs.push(tD61 - tD60);
        metrics.formEvalMs.push(formEval);
        metrics.formDiffMs.push(formDiff);
        metrics.observerDrainMs.push(obsDrain);
        metrics.pipelineA_fullAx_plus_form_ms.push(axCdp + axDiff + formEval + formDiff);
        metrics.pipelineB_form_plus_observer_ms.push(formEval + formDiff + obsDrain);
      }

      if (r === rounds) {
        const axRawBytes = Buffer.byteLength(JSON.stringify(axAfterRes.nodes));
        const axD6Bytes = Buffer.byteLength(JSON.stringify(axD6Res.nodes));
        const axDeltaBytes = Buffer.byteLength(JSON.stringify(axDelta));
        const formSnapBytes = Buffer.byteLength(JSON.stringify(formAfter));
        const formDeltaBytes = Buffer.byteLength(JSON.stringify(formDelta));
        const mutBytes = Buffer.byteLength(JSON.stringify(muts));
        lastSizes = {
          axFullNodes: axAfterRes.nodes.length,
          axFullJsonKiB: round(axRawBytes / 1024, 1),
          axDepth6Nodes: axD6Res.nodes.length,
          axDepth6JsonKiB: round(axD6Bytes / 1024, 1),
          axDiffSummary: {
            changed: axDelta.changed.length,
            added: axDelta.added.length,
            removed: axDelta.removed.length,
            jsonKiB: round(axDeltaBytes / 1024, 2),
          },
          formSnapJsonKiB: round(formSnapBytes / 1024, 2),
          formDiffSummary: {
            formChanges: formDelta.formChanges.length,
            newVisibleBlocks: formDelta.newVisibleBlocks.length,
            scrollDy: formDelta.scrollDelta.dy,
            jsonKiB: round(formDeltaBytes / 1024, 2),
          },
          observerMutations: muts.length,
          observerJsonKiB: round(mutBytes / 1024, 2),
        };
      }
    }

    try { dbg.detach(); } catch {}
    return {
      label,
      url,
      meta,
      axEnableMs,
      latencyMs: Object.fromEntries(Object.entries(metrics).map(([k, v]) => [k, stats(v)])),
      sizes: lastSizes,
    };
  } finally {
    try { win.contentView.removeChildView(view); } catch {}
    try { view.webContents.close(); } catch {}
  }
}

async function runExp3() {
  const fixture = await startFixtureServer();
  const win = new BrowserWindow({
    type: 'panel',
    show: false,
    width: 900,
    height: 700,
    x: 1050,
    y: 120,
    frame: false,
    focusable: false,
    webPreferences: { sandbox: true, contextIsolation: true },
  });
  await win.loadURL('about:blank');
  win.showInactive();

  const results = [];
  try {
    const scales = [
      { label: 'small_300', url: `${fixture.baseUrl}/ax-bench.html?nodes=300&forms=15`, syn: true },
      { label: 'medium_2500', url: `${fixture.baseUrl}/ax-bench.html?nodes=2500&forms=80`, syn: true },
      { label: 'large_10000', url: `${fixture.baseUrl}/ax-bench.html?nodes=10000&forms=200`, syn: true },
    ];
    for (const s of scales) {
      results.push(await benchPage(win, s.label, s.url, s.syn, 5));
    }
    // Optional real-page spot check
    try {
      results.push(await benchPage(win, 'real_github', 'https://github.com/electron/electron', false, 5));
    } catch (e) {
      results.push({ label: 'real_github', skipped: true, reason: e.message });
    }
    return { pages: results };
  } finally {
    try { win.destroy(); } catch {}
    await fixture.close();
  }
}

module.exports = { runExp3 };
