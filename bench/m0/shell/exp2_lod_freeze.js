'use strict';

const { BrowserWindow, WebContentsView } = require('electron');
const { nowMs, sleep, round, measureMemory, startFixtureServer } = require('./common');

function cdpCall(dbg, method, params = {}, timeoutMs = 6000) {
  return Promise.race([
    dbg.sendCommand(method, params),
    sleep(timeoutMs).then(() => {
      throw new Error(`CDP timeout (${timeoutMs}ms): ${method}`);
    }),
  ]);
}

async function evalSeat(dbg, expr, timeoutMs = 6000) {
  const r = await cdpCall(dbg, 'Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true }, timeoutMs);
  return r.result ? r.result.value : undefined;
}

const LOD2_WIN = { width: 900, height: 700 };
const LOD2_VIEW = { x: 4, y: 34, width: 892, height: 662 };
const LOD1_WIN = { width: 320, height: 110 };
const LOD1_VIEW = { x: -310, y: -315, width: 892, height: 662 };
const LOD0_WIN = { width: 220, height: 44 };

async function createGlassWindow(baseUrl, x, y) {
  const win = new BrowserWindow({
    type: 'panel',
    show: false,
    width: LOD2_WIN.width,
    height: LOD2_WIN.height,
    x,
    y,
    frame: false,
    transparent: true,
    vibrancy: 'hud',
    visualEffectState: 'active',
    focusable: false,
    hasShadow: false,
    alwaysOnTop: true,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  await win.loadURL(`${baseUrl}/glass.html`);
  win.showInactive();
  return win;
}

async function attachSeat(win, partition, url, bounds, loadTimeoutMs = 15000) {
  const view = new WebContentsView({
    webPreferences: {
      partition,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      disableDialogs: true,
      backgroundThrottling: false,
    },
  });
  win.contentView.addChildView(view);
  view.setBounds(bounds);
  await Promise.race([
    view.webContents.loadURL(url),
    sleep(loadTimeoutMs).then(() => {
      throw new Error(`loadURL timeout (${loadTimeoutMs}ms): ${url}`);
    }),
  ]);
  const dbg = view.webContents.debugger;
  dbg.attach('1.3');
  await cdpCall(dbg, 'Page.enable');
  await cdpCall(dbg, 'Emulation.setFocusEmulationEnabled', { enabled: true });
  return { view, dbg, partition, url };
}

async function runScenario(label, urls, fixtureBaseUrl, isRealSites = false) {
  const wins = [];
  const seats = [];
  const pid = process.pid;
  const parkingWin = new BrowserWindow({
    show: false,
    width: 900,
    height: 700,
    x: -3000,
    y: -3000,
    frame: false,
    focusable: false,
    webPreferences: { sandbox: true, contextIsolation: true },
  });

  try {
    // 1. Open 3 glass windows first (verify --process-per-site coalescing)
    for (let i = 0; i < 3; i++) {
      wins.push(await createGlassWindow(fixtureBaseUrl, 1020 + i * 24, 90 + i * 130));
    }
    await sleep(600);
    const glassPids = wins.map((w) => w.webContents.getOSProcessId());
    const uniqueGlassRenderers = new Set(glassPids).size;
    const memGlassOnly = measureMemory(pid);

    // 2. Attach 3 seats in isolated memory partitions at LoD2
    for (let i = 0; i < 3; i++) {
      const part = `${label}-seat-${i + 1}`;
      const s = await attachSeat(wins[i], part, urls[i], LOD2_VIEW, isRealSites ? 15000 : 8000);
      seats.push(s);
    }
    await sleep(isRealSites ? 3000 : 1500);
    const seatPids = seats.map((s) => s.view.webContents.getOSProcessId());
    const uniqueSeatRenderers = new Set(seatPids).size;
    const mem3Lod2 = measureMemory(pid);

    // 3. Transition seats 2 & 3 -> LoD1 (320x110 negative-offset clipping)
    const lod1SwitchMs = [];
    for (const idx of [1, 2]) {
      const t0 = nowMs();
      wins[idx].setSize(LOD1_WIN.width, LOD1_WIN.height, false);
      seats[idx].view.setBounds(LOD1_VIEW);
      lod1SwitchMs.push(round(nowMs() - t0));
    }
    await sleep(1200);
    const mem1Lod2_2Lod1 = measureMemory(pid);

    // Verify LoD1 invariants on seat 2 (no resize, full inner dims, CDP click works)
    let lod1Check = null;
    if (!isRealSites) {
      const pre = await evalSeat(seats[1].dbg, '({w:innerWidth,h:innerHeight,resizes:window.__seat.resizes,clicks:window.__seat.clicks,raf0:window.__seat.rafCount})');
      await cdpCall(seats[1].dbg, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: 480, y: 350, button: 'left', clickCount: 1 });
      await cdpCall(seats[1].dbg, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: 480, y: 350, button: 'left', clickCount: 1 });
      await sleep(300);
      const post = await evalSeat(seats[1].dbg, '({resizes:window.__seat.resizes,clicks:window.__seat.clicks,raf1:window.__seat.rafCount})');
      lod1Check = {
        innerWidth: pre.w,
        innerHeight: pre.h,
        resizes: post.resizes,
        cdpClickWorkedAtOriginalCoords: post.clicks === pre.clicks + 1,
        rafDelta300ms: post.raf1 - pre.raf0,
      };
      // Mutate form input on seats 2 & 3 to verify state survival across freeze & destroy/recreate
      for (const idx of [1, 2]) {
        await evalSeat(seats[idx].dbg, `document.getElementById('search').value = 'edited-by-agent-${idx + 1}'; window.scrollTo(0, 320); true`);
      }
    }

    // 4. Strategy A: Transition seats 2 & 3 -> LoD0 + CDP Page.setWebLifecycleState('frozen')
    const freezeProbe = [];
    const hideModes = ['none', 'none', 'none'];
    const preFreezeCounters = {};
    // Step 4a: Probe freeze-while-visible & setVisible(false)/removeChildView, then park both in parkingWin
    for (const idx of [1, 2]) {
      const notes = {};
      let freezeWhileVisible = null;
      try {
        await cdpCall(seats[idx].dbg, 'Page.setWebLifecycleState', { state: 'frozen' }, 3000);
        freezeWhileVisible = { ok: true };
        await cdpCall(seats[idx].dbg, 'Page.setWebLifecycleState', { state: 'active' }, 3000);
      } catch (e) {
        freezeWhileVisible = { ok: false, error: e.message };
      }
      notes.freezeWhileVisible = freezeWhileVisible;

      // Crucial: disable focus emulation so Chromium allows visibilityState -> 'hidden'
      await cdpCall(seats[idx].dbg, 'Emulation.setFocusEmulationEnabled', { enabled: false }, 3000);
      seats[idx].view.webContents.setBackgroundThrottling(true);
      seats[idx].view.setVisible(false);
      wins[idx].setSize(LOD0_WIN.width, LOD0_WIN.height, false);
      await sleep(120);
      notes.visAfterSetVisibleFalse = await evalSeat(seats[idx].dbg, 'document.visibilityState');

      hideModes[idx] = 'hidden_in_win';
      if (notes.visAfterSetVisibleFalse !== 'hidden') {
        wins[idx].contentView.removeChildView(seats[idx].view);
        hideModes[idx] = 'detached';
        await sleep(120);
        notes.visAfterRemoveChildView = await evalSeat(seats[idx].dbg, 'document.visibilityState');
      }
      if (notes.visAfterSetVisibleFalse !== 'hidden' && notes.visAfterRemoveChildView !== 'hidden') {
        parkingWin.showInactive();
        parkingWin.contentView.addChildView(seats[idx].view);
        seats[idx].view.setBounds(LOD2_VIEW);
        seats[idx].view.setVisible(true);
        hideModes[idx] = 'parked_hidden_win';
      }
      freezeProbe.push({ seat: idx + 1, ...notes, mode: hideModes[idx] });
    }
    // Step 4b: Hide parkingWin once for all parked seats so Chromium emits WasHidden()
    if (hideModes.includes('parked_hidden_win')) {
      await sleep(100);
      parkingWin.hide();
      await sleep(220);
      for (const p of freezeProbe) {
        if (p.mode === 'parked_hidden_win') {
          p.visAfterParkingHiddenWin = await evalSeat(seats[p.seat - 1].dbg, 'document.visibilityState');
        }
      }
    }
    // Step 4c: Capture pre-freeze counters and freeze both hidden seats
    for (const p of freezeProbe) {
      const idx = p.seat - 1;
      if (!isRealSites) {
        preFreezeCounters[idx] = await evalSeat(seats[idx].dbg, '({raf:window.__seat.rafCount,timer:window.__seat.timerCount})');
      }
      const t0 = nowMs();
      try {
        await cdpCall(seats[idx].dbg, 'Page.setWebLifecycleState', { state: 'frozen' }, 4000);
        p.freezeResult = { ok: true };
      } catch (e) {
        p.freezeResult = { ok: false, error: e.message };
      }
      p.freezeCallMs = round(nowMs() - t0);
    }
    await sleep(3000);
    const memLod0Frozen = measureMemory(pid);

    // 5. Strategy A+: Active -> GC + Critical Memory Pressure -> Freeze
    const gcPressureNotes = [];
    for (const idx of [1, 2]) {
      const t0 = nowMs();
      try {
        await cdpCall(seats[idx].dbg, 'Page.setWebLifecycleState', { state: 'active' }, 4000);
        await cdpCall(seats[idx].dbg, 'HeapProfiler.collectGarbage', {}, 4000);
        await cdpCall(seats[idx].dbg, 'Memory.simulatePressureNotification', { level: 'critical' }, 4000);
        await sleep(300);
        await cdpCall(seats[idx].dbg, 'Page.setWebLifecycleState', { state: 'frozen' }, 4000);
        gcPressureNotes.push({ seat: idx + 1, ok: true, ms: round(nowMs() - t0) });
      } catch (e) {
        gcPressureNotes.push({ seat: idx + 1, ok: false, error: e.message });
      }
    }
    await sleep(2500);
    const memLod0FrozenPressure = measureMemory(pid);

    // 6. Unfreeze seats 2 & 3 back to LoD1 and measure restore latency + state integrity
    const unfreezeResults = [];
    for (const idx of [1, 2]) {
      const t0 = nowMs();
      await cdpCall(seats[idx].dbg, 'Page.setWebLifecycleState', { state: 'active' }, 4000);
      wins[idx].setSize(LOD1_WIN.width, LOD1_WIN.height, false);
      if (hideModes[idx] === 'parked_hidden_win') {
        winRemoveSafe(parkingWin, seats[idx].view);
        wins[idx].contentView.addChildView(seats[idx].view);
      } else if (hideModes[idx] === 'detached') {
        wins[idx].contentView.addChildView(seats[idx].view);
      }
      seats[idx].view.setBounds(LOD1_VIEW);
      seats[idx].view.setVisible(true);
      seats[idx].view.webContents.setBackgroundThrottling(false);
      await cdpCall(seats[idx].dbg, 'Emulation.setFocusEmulationEnabled', { enabled: true }, 3000);
      // Confirm JS responsive + next frame painted
      const checkExpr = isRealSites
        ? 'new Promise(r => requestAnimationFrame(() => r({title: document.title, vis: document.visibilityState})))'
        : `new Promise(r => requestAnimationFrame(() => r({
            val: document.getElementById('search').value,
            scrollY: window.scrollY,
            raf: window.__seat.rafCount,
            timer: window.__seat.timerCount,
            frozenEvents: window.__seat.frozenEvents,
            resumedEvents: window.__seat.resumedEvents,
            vis: document.visibilityState
          })))`;
      const state = await evalSeat(seats[idx].dbg, checkExpr, 5000);
      const restoreMs = round(nowMs() - t0);
      unfreezeResults.push({
        seat: idx + 1,
        restoreMs,
        state,
        timerDeltaDuringFreeze: !isRealSites ? state.timer - preFreezeCounters[idx].timer : null,
        rafDeltaDuringFreeze: !isRealSites ? state.raf - preFreezeCounters[idx].raf : null,
        timersPausedWhileFrozen: !isRealSites
          ? (state.timer - preFreezeCounters[idx].timer) < 15 // ~5.5s total sleep would be ~110 ticks if not frozen
          : null,
      });
    }
    await sleep(800);
    const memAfterUnfreeze = measureMemory(pid);

    // 7. Strategy B: Destroy seats 2 & 3 (keep memory partitions) -> measure memory -> Recreate
    const savedSnapshots = {};
    const snapshotTimesMs = [];
    for (const idx of [1, 2]) {
      const t0 = nowMs();
      const snap = await evalSeat(
        seats[idx].dbg,
        `({
          url: location.href,
          scrollX: window.scrollX,
          scrollY: window.scrollY,
          forms: [...document.querySelectorAll('input[id],select[id],textarea[id]')].slice(0, 50).map(el => ({id: el.id, val: el.value}))
        })`
      );
      snapshotTimesMs.push(round(nowMs() - t0));
      savedSnapshots[idx] = snap;

      try { seats[idx].dbg.detach(); } catch {}
      winRemoveSafe(wins[idx], seats[idx].view);
      seats[idx].view.webContents.close();
      wins[idx].setSize(LOD0_WIN.width, LOD0_WIN.height, false);
    }
    await sleep(2500);
    const memLod0Destroyed = measureMemory(pid);

    // 8. Recreate seats 2 & 3 in SAME memory partitions -> restore scroll & forms -> verify cookie survived
    const recreateResults = [];
    for (const idx of [1, 2]) {
      const snap = savedSnapshots[idx];
      const part = seats[idx].partition;
      const t0 = nowMs();
      wins[idx].setSize(LOD1_WIN.width, LOD1_WIN.height, false);
      const restored = await attachSeat(wins[idx], part, snap.url, LOD1_VIEW, isRealSites ? 15000 : 8000);
      seats[idx] = restored;
      // Restore scroll + form values
      await evalSeat(
        restored.dbg,
        `(() => {
          const forms = ${JSON.stringify(snap.forms)};
          for (const f of forms) { const el = document.getElementById(f.id); if (el) el.value = f.val; }
          window.scrollTo(${snap.scrollX}, ${snap.scrollY});
          return true;
        })()`
      );
      const restoreMs = round(nowMs() - t0);
      const verify = await evalSeat(
        restored.dbg,
        isRealSites
          ? '({title: document.title, scrollY: window.scrollY})'
          : `({
              val: document.getElementById('search').value,
              scrollY: window.scrollY,
              cookieKept: document.cookie.includes('seat_cookie=seat_${idx + 1}_ok')
            })`
      );
      recreateResults.push({ seat: idx + 1, restoreMs, verify });
    }
    await sleep(1200);
    const memAfterRecreate = measureMemory(pid);

    return {
      label,
      urls,
      glassRendererSharing: { glassPids, uniqueGlassRenderers, seatPids, uniqueSeatRenderers },
      lod1SwitchMs,
      lod1Check,
      freezeProbe,
      gcPressureNotes,
      unfreezeResults,
      snapshotTimesMs,
      recreateResults,
      memoryMiB: {
        glassOnly3Wins: memGlassOnly,
        all3Lod2: mem3Lod2,
        oneLod2_twoLod1: mem1Lod2_2Lod1,
        lod0_frozen: memLod0Frozen,
        lod0_frozen_gc_pressure: memLod0FrozenPressure,
        after_unfreeze: memAfterUnfreeze,
        lod0_destroyed: memLod0Destroyed,
        after_recreate: memAfterRecreate,
      },
      deltasMiB: {
        lod2_to_lod1_2seats: round(mem1Lod2_2Lod1.totalMiB - mem3Lod2.totalMiB, 1),
        lod1_to_frozen_2seats: round(memLod0Frozen.totalMiB - mem1Lod2_2Lod1.totalMiB, 1),
        lod1_to_frozen_pressure_2seats: round(memLod0FrozenPressure.totalMiB - mem1Lod2_2Lod1.totalMiB, 1),
        lod1_to_destroyed_2seats: round(memLod0Destroyed.totalMiB - mem1Lod2_2Lod1.totalMiB, 1),
      },
    };
  } finally {
    for (const s of seats) {
      try { s.dbg.detach(); } catch {}
      try { s.view.webContents.close(); } catch {}
    }
    for (const w of wins) {
      try { w.destroy(); } catch {}
    }
    try { parkingWin.destroy(); } catch {}
    await sleep(800);
  }
}

function winRemoveSafe(win, view) {
  try { win.contentView.removeChildView(view); } catch {}
}

async function runExp2() {
  const fixture = await startFixtureServer();
  try {
    const localUrls = [
      `${fixture.baseUrl}/seat-app.html?id=1&size=medium`,
      `${fixture.baseUrl}/seat-app.html?id=2&size=medium`,
      `${fixture.baseUrl}/seat-app.html?id=3&size=medium`,
    ];
    const localResult = await runScenario('local', localUrls, fixture.baseUrl, false);

    let realResult = null;
    try {
      const realUrls = [
        'https://en.wikipedia.org/wiki/Macintosh',
        'https://github.com/electron/electron',
        'https://news.ycombinator.com',
      ];
      realResult = await runScenario('real', realUrls, fixture.baseUrl, true);
    } catch (e) {
      realResult = { skipped: true, reason: e.message };
    }

    return { local: localResult, real: realResult };
  } finally {
    await fixture.close();
  }
}

module.exports = { runExp2 };
