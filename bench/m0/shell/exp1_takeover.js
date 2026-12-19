'use strict';

const path = require('path');
const { app, BrowserWindow, WebContentsView, ipcMain } = require('electron');
const { nowMs, sleep, round, stats, frontApp, startFixtureServer } = require('./common');

class FloorPreemptedError extends Error {
  constructor(actionEpoch, currentEpoch) {
    super(`FloorPreempted: action epoch=${actionEpoch}, current=${currentEpoch}`);
    this.name = 'FloorPreemptedError';
    this.actionEpoch = actionEpoch;
    this.currentEpoch = currentEpoch;
  }
}

async function runExp1() {
  const fixture = await startFixtureServer();
  const frontInitial = frontApp();
  const frontViolations = [];
  const checkFront = (stage) => {
    const cur = frontApp();
    if (cur !== frontInitial) {
      frontViolations.push({ stage, expected: frontInitial, got: cur });
    }
    return cur;
  };

  const win = new BrowserWindow({
    type: 'panel',
    show: false,
    width: 900,
    height: 700,
    x: 1050,
    y: 120,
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
  win.setAlwaysOnTop(true, 'floating');
  await win.loadURL(`${fixture.baseUrl}/glass.html`);
  win.showInactive();
  await sleep(300);

  const seatBounds = { x: 4, y: 34, width: 892, height: 662 };
  const seatView = new WebContentsView({
    webPreferences: {
      partition: 'seat-takeover',
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      disableDialogs: true,
      backgroundThrottling: false,
    },
  });
  win.contentView.addChildView(seatView);
  seatView.setBounds(seatBounds);
  await seatView.webContents.loadURL(`${fixture.baseUrl}/takeover-target.html`);

  const membraneView = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'membrane-preload.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  membraneView.setBackgroundColor('#00000000');
  membraneView.webContents.on('preload-error', (_e, p, err) => console.error('[membrane preload-error]', p, err));
  win.contentView.addChildView(membraneView);
  membraneView.setBounds(seatBounds);
  await membraneView.webContents.loadURL(`${fixture.baseUrl}/membrane.html`);
  await membraneView.webContents.executeJavaScript('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
  await sleep(500);
  const memReady = await membraneView.webContents.executeJavaScript('({hasBridge: !!window.__membrane, w: innerWidth, h: innerHeight})');
  const membraneInputEvents = [];
  membraneView.webContents.on('input-event', (_e, ie) => {
    if (ie.type === 'mouseDown') membraneInputEvents.push({ type: ie.type, x: ie.x, y: ie.y, ts: nowMs() });
  });

  // Probe how membraneView receives simulated human input (sendInputEvent vs CDP Input.dispatchMouseEvent)
  let inputDriver = 'sendInputEvent';
  membraneView.webContents.sendInputEvent({ type: 'mouseMove', x: 10, y: 10 });
  membraneView.webContents.sendInputEvent({ type: 'mouseDown', x: 10, y: 10, button: 'left', clickCount: 1 });
  membraneView.webContents.sendInputEvent({ type: 'mouseUp', x: 10, y: 10, button: 'left', clickCount: 1 });
  await sleep(150);
  const probeSendEv = await membraneView.webContents.executeJavaScript('window.__mEvents.splice(0)');
  let probeCdpEv = null;
  let memDbg = null;
  if (probeSendEv.length === 0) {
    memDbg = membraneView.webContents.debugger;
    memDbg.attach('1.3');
    await memDbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: 10, y: 10, button: 'left', clickCount: 1 });
    await memDbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 10, y: 10, button: 'left', clickCount: 1 });
    await sleep(150);
    probeCdpEv = await membraneView.webContents.executeJavaScript('window.__mEvents.splice(0)');
    inputDriver = 'cdp';
  }

  const dbg = seatView.webContents.debugger;
  dbg.attach('1.3');
  const cdp = (method, params = {}) => dbg.sendCommand(method, params);
  const evalSeat = async (expr) => {
    const r = await cdp('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    return r.result ? r.result.value : undefined;
  };

  await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
  const initialState = {
    frontInitial,
    frontAfterShow: checkFront('after_show'),
    winFocused: win.isFocused(),
    seatFocused: seatView.webContents.isFocused(),
    domHasFocus: await evalSeat('document.hasFocus()'),
    glassPid: win.webContents.getOSProcessId(),
    membranePid: membraneView.webContents.getOSProcessId(),
    seatPid: seatView.webContents.getOSProcessId(),
    glassAndMembraneShareRenderer: win.webContents.getOSProcessId() === membraneView.webContents.getOSProcessId(),
    seatHasIsolatedRenderer: seatView.webContents.getOSProcessId() !== win.webContents.getOSProcessId(),
  };

  // Query element center coordinates inside seatView
  const coords = JSON.parse(
    await evalSeat(`JSON.stringify(['btn','agent-btn','q','chk'].reduce((acc, id) => {
      const r = document.getElementById(id).getBoundingClientRect();
      acc[id] = { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      return acc;
    }, {}))`)
  );

  // FloorArbiter implementation
  const arbiter = {
    owner: 'AGENT',
    epoch: 1,
    agentButtonDown: false,
    pendingQueue: [],
    preemptedTotal: 0,
    leakedAfterPreempt: 0,

    assertAgent(actionEpoch) {
      if (this.owner !== 'AGENT' || actionEpoch !== this.epoch) {
        this.preemptedTotal++;
        throw new FloorPreemptedError(actionEpoch, this.epoch);
      }
    },

    // Multi-step Agent action with epoch re-check before every CDP dispatch
    async agentClick(actionEpoch, pt, delayBetweenStepsMs = 0) {
      this.assertAgent(actionEpoch);
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y });
      if (delayBetweenStepsMs > 0) {
        await new Promise((resolve, reject) => {
          const entry = {
            epoch: actionEpoch,
            timer: null,
            reject,
            resolve,
          };
          entry.timer = setTimeout(() => {
            this.pendingQueue = this.pendingQueue.filter((e) => e !== entry);
            resolve();
          }, delayBetweenStepsMs);
          this.pendingQueue.push(entry);
        });
      }
      this.assertAgent(actionEpoch);
      this.agentButtonDown = true;
      await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
      if (this.owner !== 'AGENT' || actionEpoch !== this.epoch) {
        this.leakedAfterPreempt++;
        throw new FloorPreemptedError(actionEpoch, this.epoch);
      }
      await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
      this.agentButtonDown = false;
    },

    // Queued Agent action waiting for scheduler turn
    enqueueAgentClick(actionEpoch, pt, delayMs = 10) {
      const p = new Promise((resolve, reject) => {
        if (this.owner !== 'AGENT' || actionEpoch !== this.epoch) {
          this.preemptedTotal++;
          return reject(new FloorPreemptedError(actionEpoch, this.epoch));
        }
        const entry = { epoch: actionEpoch, resolve, reject, timer: null };
        entry.timer = setTimeout(async () => {
          this.pendingQueue = this.pendingQueue.filter((e) => e !== entry);
          try {
            await this.agentClick(actionEpoch, pt, 0);
            resolve('ok');
          } catch (err) {
            reject(err);
          }
        }, delayMs);
        this.pendingQueue.push(entry);
      });
      // Prevent noisy Node UnhandledPromiseRejectionWarning before Promise.allSettled collects it
      p.catch(() => {});
      return p;
    },

    preemptToHuman() {
      const oldEpoch = this.epoch;
      this.epoch += 1;
      this.owner = 'HUMAN';
      // Synchronously reject all pending/queued actions with stale epoch
      const q = this.pendingQueue.splice(0);
      let rejectedNow = 0;
      for (const item of q) {
        clearTimeout(item.timer);
        if (item.epoch <= oldEpoch) {
          this.preemptedTotal++;
          rejectedNow++;
          item.reject(new FloorPreemptedError(item.epoch, this.epoch));
        }
      }
      return { oldEpoch, newEpoch: this.epoch, rejectedNow };
    },
  };

  // Verify Agent works in AGENT_ACTIVE before any takeover
  const preAgentBefore = await evalSeat('window.__state.agentBtnClicks');
  await arbiter.agentClick(arbiter.epoch, coords['agent-btn']);
  const preAgentAfter = await evalSeat('window.__state.agentBtnClicks');

  // Trials: 10 E2E takeovers + handoff-backs
  const TRIALS = 10;
  const records = [];

  for (let i = 0; i < TRIALS; i++) {
    const isInputTrial = i % 2 === 1;
    const targetKey = isInputTrial ? 'q' : 'btn';
    const pt = coords[targetKey];

    // Snapshot counts before trial
    const beforeClicks = await evalSeat('({h: window.__state.humanBtnClicks, a: window.__state.agentBtnClicks, q: document.getElementById("q").value})');
    const trialEpoch = arbiter.epoch;

    // Start 1 mid-flight multi-step Agent action + 3 queued Agent actions tagged with trialEpoch
    const midFlight = arbiter.agentClick(trialEpoch, coords['agent-btn'], 25);
    midFlight.catch(() => {});
    const stalePromises = [
      midFlight,
      arbiter.enqueueAgentClick(trialEpoch, coords['agent-btn'], 12),
      arbiter.enqueueAgentClick(trialEpoch, coords['agent-btn'], 15),
      arbiter.enqueueAgentClick(trialEpoch, coords['agent-btn'], 20),
    ];

    // Wait for membrane IPC handler to complete takeover
    const takeoverDone = new Promise((resolve, reject) => {
      const guard = setTimeout(async () => {
        let diag = '';
        try {
          diag = JSON.stringify(await membraneView.webContents.executeJavaScript('({mEvents: window.__mEvents, hasBridge: !!window.__membrane, vis: document.visibilityState})'));
        } catch (e) { diag = e.message; }
        reject(new Error(`Trial ${i} timed out waiting for membrane IPC; diag=${diag}`));
      }, 5000);
      ipcMain.once('membrane:pointerdown', async (_ev, payload) => {
        clearTimeout(guard);
        const tMain = nowMs();

        // 1. Atomic epoch++ & reject in-flight/queued Agent actions
        const preemptInfo = arbiter.preemptToHuman();
        // State sanitizer if agent left button down
        if (arbiter.agentButtonDown) {
          await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 0, y: 0, button: 'left', clickCount: 1 });
          arbiter.agentButtonDown = false;
        }
        const tPreempt = nowMs();

        // 2. Remove/hide membrane
        membraneView.setVisible(false);
        const tUnmem = nowMs();

        // 3. Make glass panel key & focus child WebContentsView (non-activating)
        win.setFocusable(true);
        win.focus();
        seatView.webContents.focus();
        const winFocusedImmediate = win.isFocused();
        const seatFocusedImmediate = seatView.webContents.isFocused();
        const tFocus = nowMs();

        // 4. Replay human's first click into seatView via CDP
        await cdp('Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x: payload.x,
          y: payload.y,
          button: 'left',
          clickCount: 1,
        });
        await cdp('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: payload.x,
          y: payload.y,
          button: 'left',
          clickCount: 1,
        });
        const tReplay = nowMs();

        resolve({
          payload,
          preemptInfo,
          winFocusedImmediate,
          seatFocusedImmediate,
          tMain,
          tPreempt,
          tUnmem,
          tFocus,
          tReplay,
        });
      });
    });

    // Give mid-flight agent action 2ms to enter its in-flight wait, then simulate human click on membrane
    await sleep(2);
    const tSend = nowMs();
    if (inputDriver === 'sendInputEvent') {
      membraneView.webContents.sendInputEvent({ type: 'mouseMove', x: pt.x, y: pt.y });
      membraneView.webContents.sendInputEvent({ type: 'mouseDown', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
      membraneView.webContents.sendInputEvent({ type: 'mouseUp', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
    } else {
      memDbg.sendCommand('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 })
        .then(() => memDbg.sendCommand('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 }))
        .catch(() => {});
    }
    const res = await takeoverDone;
    const tDomCheckStart = nowMs();

    // Settle stale agent promises: all 4 MUST reject with FloorPreemptedError
    const settled = await Promise.allSettled(stalePromises);
    const staleRejected = settled.filter((s) => s.status === 'rejected' && s.reason instanceof FloorPreemptedError).length;
    const staleSucceeded = settled.filter((s) => s.status === 'fulfilled').length;

    // Verify first click effect
    const afterTakeover = await evalSeat(`({
      h: window.__state.humanBtnClicks,
      a: window.__state.agentBtnClicks,
      activeId: document.activeElement ? document.activeElement.id : '',
      lastEv: window.__state.events[window.__state.events.length - 1] || null,
      q: document.getElementById('q').value
    })`);
    const tDomConfirmed = nowMs();

    // On input trials, verify subsequent human keystroke enters seatView cleanly
    let keystrokeOk = null;
    if (isInputTrial) {
      const expectedChar = String.fromCharCode(65 + (i % 26));
      seatView.webContents.sendInputEvent({ type: 'keyDown', keyCode: expectedChar });
      seatView.webContents.sendInputEvent({ type: 'char', keyCode: expectedChar });
      seatView.webContents.sendInputEvent({ type: 'keyUp', keyCode: expectedChar });
      await sleep(30);
      const qAfter = await evalSeat('document.getElementById("q").value');
      keystrokeOk = qAfter === beforeClicks.q + expectedChar;
    }

    const frontDuringTakeover = checkFront(`trial_${i}_takeover`);
    const winFocusedDuringTakeover = win.isFocused();
    const seatFocusedDuringTakeover = seatView.webContents.isFocused();

    const firstClickWorked = isInputTrial
      ? afterTakeover.activeId === 'q' && keystrokeOk === true
      : afterTakeover.h === beforeClicks.h + 1 && afterTakeover.lastEv?.trusted === true;

    const zeroLeakedAgentClicks = afterTakeover.a === beforeClicks.a && staleSucceeded === 0;

    // Handoff back to AGENT
    const tHb0 = nowMs();
    membraneView.setVisible(true);
    win.setFocusable(false);
    win.blur();
    arbiter.epoch += 1;
    arbiter.owner = 'AGENT';
    const tHbWindow = nowMs();
    await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
    const tHb1 = nowMs();
    await sleep(40);

    const frontAfterHandoff = checkFront(`trial_${i}_handoff`);
    const winFocusedAfterHandoff = win.isFocused();

    // Verify Agent regains control on new epoch
    const aBeforeResume = await evalSeat('window.__state.agentBtnClicks');
    await arbiter.agentClick(arbiter.epoch, coords['agent-btn']);
    const aAfterResume = await evalSeat('window.__state.agentBtnClicks');
    const agentResumedOk = aAfterResume === aBeforeResume + 1;

    records.push({
      trial: i,
      target: targetKey,
      send_to_main_ms: round(res.tMain - tSend),
      preempt_ms: round(res.tPreempt - res.tMain, 3),
      unmembrane_ms: round(res.tUnmem - res.tPreempt, 3),
      focus_ms: round(res.tFocus - res.tUnmem, 3),
      cdp_replay_ms: round(res.tReplay - res.tFocus, 3),
      main_to_replay_ms: round(res.tReplay - res.tMain),
      e2e_send_to_replay_ms: round(res.tReplay - tSend),
      e2e_with_dom_confirm_ms: round(tDomConfirmed - tSend),
      handoff_window_ms: round(tHbWindow - tHb0),
      handoff_cdp_focus_emu_ms: round(tHb1 - tHbWindow),
      handoff_back_switch_ms: round(tHb1 - tHb0),
      staleRejected,
      staleTotal: stalePromises.length,
      zeroLeakedAgentClicks,
      firstClickWorked,
      keystrokeOk,
      winFocusedImmediate: res.winFocusedImmediate,
      seatFocusedImmediate: res.seatFocusedImmediate,
      winFocusedDuringTakeover,
      seatFocusedDuringTakeover,
      winFocusedAfterHandoff,
      frontDuringTakeover,
      frontAfterHandoff,
      agentResumedOk,
    });
  }

  // Sub-check: compare setVisible(false/true) vs removeChildView/addChildView latency
  const setVisTimes = [];
  const removeAddTimes = [];
  for (let k = 0; k < 10; k++) {
    let t0 = nowMs();
    membraneView.setVisible(false);
    setVisTimes.push(nowMs() - t0);
    membraneView.setVisible(true);

    t0 = nowMs();
    win.contentView.removeChildView(membraneView);
    removeAddTimes.push(nowMs() - t0);
    win.contentView.addChildView(membraneView);
    membraneView.setBounds(seatBounds);
  }

  // Sub-check 2: measure direct main-process `input-event` interception latency (zero renderer IPC)
  const mainInputTimes = [];
  for (let k = 0; k < 5; k++) {
    const pt = coords.btn;
    const p = new Promise((resolve) => {
      const handler = async (_e, ie) => {
        if (ie.type !== 'mouseDown') return;
        membraneView.webContents.removeListener('input-event', handler);
        const t0 = nowMs();
        arbiter.preemptToHuman();
        membraneView.setVisible(false);
        win.setFocusable(true);
        win.focus();
        seatView.webContents.focus();
        await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: ie.x, y: ie.y, button: 'left', clickCount: 1 });
        await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: ie.x, y: ie.y, button: 'left', clickCount: 1 });
        const t1 = nowMs();
        resolve({ t0, t1 });
      };
      membraneView.webContents.on('input-event', handler);
    });
    const tSendDirect = nowMs();
    membraneView.webContents.sendInputEvent({ type: 'mouseDown', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
    membraneView.webContents.sendInputEvent({ type: 'mouseUp', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
    const d = await p;
    mainInputTimes.push(round(d.t1 - tSendDirect));
    // Reset back to AGENT
    membraneView.setVisible(true);
    win.setFocusable(false);
    win.blur();
    arbiter.epoch += 1;
    arbiter.owner = 'AGENT';
    await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
    await sleep(30);
  }

  const summary = {
    inputDriver,
    probe: { probeSendEv, probeCdpEv, inputEventsSeen: membraneInputEvents.length },
    initialState,
    directMainInputEventE2eMs: stats(mainInputTimes),
    preAgentBaselineOk: preAgentAfter === preAgentBefore + 1,
    trials: TRIALS,
    allFirstClicksWorked: records.every((r) => r.firstClickWorked),
    allStaleRejected: records.every((r) => r.staleRejected === r.staleTotal && r.zeroLeakedAgentClicks),
    allWinFocusedOnTakeover: records.every((r) => r.winFocusedDuringTakeover),
    allSeatFocusedOnTakeover: records.every((r) => r.seatFocusedDuringTakeover),
    allWinBlurredOnHandoff: records.every((r) => !r.winFocusedAfterHandoff),
    allAgentResumedOk: records.every((r) => r.agentResumedOk),
    frontAppUnchangedEveryStep: frontViolations.length === 0,
    frontViolations,
    latencyMs: {
      send_to_main: stats(records.map((r) => r.send_to_main_ms)),
      preempt: stats(records.map((r) => r.preempt_ms)),
      unmembrane_setVisible: stats(records.map((r) => r.unmembrane_ms)),
      focus_setFocusable_and_focus: stats(records.map((r) => r.focus_ms)),
      cdp_replay: stats(records.map((r) => r.cdp_replay_ms)),
      main_to_replay_total: stats(records.map((r) => r.main_to_replay_ms)),
      e2e_send_to_replay_total: stats(records.map((r) => r.e2e_send_to_replay_ms)),
      handoff_window: stats(records.map((r) => r.handoff_window_ms)),
      handoff_cdp_focus_emu: stats(records.map((r) => r.handoff_cdp_focus_emu_ms)),
      handoff_back_switch: stats(records.map((r) => r.handoff_back_switch_ms)),
    },
    membraneHideCompareMs: {
      setVisibleFalse: stats(setVisTimes),
      removeChildView: stats(removeAddTimes),
    },
    perTrial: records,
  };

  try { dbg.detach(); } catch {}
  try { if (memDbg) memDbg.detach(); } catch {}
  win.destroy();
  await fixture.close();
  return summary;
}

module.exports = { runExp1 };
