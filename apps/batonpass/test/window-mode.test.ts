import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  clampMiniHudPosition,
  computeDefaultMiniHudPosition,
  computeDisplayModeTransition,
  MINI_HUD_HEIGHT,
  MINI_HUD_MARGIN_PX,
  MINI_HUD_WIDTH,
  normalizeCursorRatio,
} from '../src/main/window-mode.js';
import { deriveTrayDisplay } from '../src/main/tray-state.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, '..');

test('computeDefaultMiniHudPosition docks Mini-HUD top-right with 18px margin inside primary & secondary workAreas (#100 #1)', () => {
  const primary = { x: 0, y: 25, width: 1512, height: 957 };
  const pos = computeDefaultMiniHudPosition(primary);
  assert.deepEqual(pos, {
    x: 1512 - MINI_HUD_WIDTH - MINI_HUD_MARGIN_PX,
    y: 25 + MINI_HUD_MARGIN_PX,
  });

  // Secondary display positioned to the left of primary (negative x)
  const secondary = { x: -1920, y: 0, width: 1920, height: 1080 };
  assert.deepEqual(computeDefaultMiniHudPosition(secondary), {
    x: -MINI_HUD_WIDTH - MINI_HUD_MARGIN_PX,
    y: MINI_HUD_MARGIN_PX,
  });

  // Tiny display smaller than HUD clamps safely to origin
  assert.deepEqual(computeDefaultMiniHudPosition({ x: 10, y: 20, width: 200, height: 150 }), {
    x: 10,
    y: 20,
  });
});

test('clampMiniHudPosition keeps dragged Mini-HUD strictly inside visible workArea and recovers from non-finite values', () => {
  const wa = { x: 0, y: 25, width: 1440, height: 875 };

  // Inside bounds stays intact
  assert.deepEqual(clampMiniHudPosition({ x: 400, y: 300 }, wa), { x: 400, y: 300 });

  // Off top-left clamps to workArea origin
  assert.deepEqual(clampMiniHudPosition({ x: -500, y: -100 }, wa), { x: 0, y: 25 });

  // Off bottom-right clamps so entire 344x248 panel stays visible
  assert.deepEqual(clampMiniHudPosition({ x: 5000, y: 5000 }, wa), {
    x: 1440 - MINI_HUD_WIDTH,
    y: 25 + 875 - MINI_HUD_HEIGHT,
  });

  // Non-finite input falls back cleanly to default top-right dock
  assert.deepEqual(clampMiniHudPosition({ x: Number.NaN, y: Number.POSITIVE_INFINITY }, wa), {
    x: 1440 - MINI_HUD_WIDTH - MINI_HUD_MARGIN_PX,
    y: 25 + MINI_HUD_MARGIN_PX,
  });
});

test('computeDisplayModeTransition enforces 3-state transitions, 0-seat hidden invariant, and HOLD auto-expand (#100 #1-2)', () => {
  // 1. full -> mini: park main glass invisibly, pause Human, show Mini-HUD
  const fullToMini = computeDisplayModeTransition('full', 'mini', {
    hasSeats: true,
    hasActiveHold: false,
  });
  assert.deepEqual(fullToMini, {
    from: 'full',
    to: 'mini',
    changed: true,
    parkMainGlass: true,
    revealMainGlass: false,
    showMiniHud: true,
    hideMiniHud: false,
    shouldPauseHuman: true,
  });

  // 2. mini -> hidden: keep main glass parked invisibly, hide Mini-HUD
  const miniToHidden = computeDisplayModeTransition('mini', 'hidden', {
    hasSeats: true,
    hasActiveHold: false,
  });
  assert.deepEqual(miniToHidden, {
    from: 'mini',
    to: 'hidden',
    changed: true,
    parkMainGlass: true,
    revealMainGlass: false,
    showMiniHud: false,
    hideMiniHud: true,
    shouldPauseHuman: true,
  });

  // 3. hidden -> full: reveal main glass, hide Mini-HUD, do not pause Human
  const hiddenToFull = computeDisplayModeTransition('hidden', 'full', {
    hasSeats: true,
    hasActiveHold: false,
  });
  assert.deepEqual(hiddenToFull, {
    from: 'hidden',
    to: 'full',
    changed: true,
    parkMainGlass: false,
    revealMainGlass: true,
    showMiniHud: false,
    hideMiniHud: true,
    shouldPauseHuman: false,
  });

  // 4. Active Commit Card HOLD ALWAYS forces 'full' (cannot shrink to mini or hide!)
  for (const requested of ['mini', 'hidden'] as const) {
    const forced = computeDisplayModeTransition('mini', requested, {
      hasSeats: true,
      hasActiveHold: true,
    });
    assert.equal(forced.to, 'full', `Active HOLD must force full when requesting ${requested}`);
    assert.equal(forced.revealMainGlass, true);
    assert.equal(forced.showMiniHud, false);
    assert.equal(forced.hideMiniHud, true);
  }

  // 5. Zero seats ALWAYS resolves to 'hidden'
  for (const requested of ['full', 'mini', 'hidden'] as const) {
    const empty = computeDisplayModeTransition('full', requested, {
      hasSeats: false,
      hasActiveHold: false,
    });
    assert.equal(empty.to, 'hidden');
    assert.equal(empty.showMiniHud, false);
    assert.equal(empty.revealMainGlass, false);
  }
});

test('normalizeCursorRatio scales Agent pointer coordinates into [0, 1] and rejects invalid viewports', () => {
  assert.deepEqual(normalizeCursorRatio(500, 300, { width: 1000, height: 600 }), {
    rx: 0.5,
    ry: 0.5,
  });
  assert.deepEqual(normalizeCursorRatio(-50, 9999, { width: 1000, height: 600 }), {
    rx: 0,
    ry: 1,
  });
  assert.equal(normalizeCursorRatio(10, 10, { width: 0, height: 600 }), null);
  assert.equal(normalizeCursorRatio(Number.NaN, 10, { width: 800, height: 600 }), null);
});

test('Mini-HUD & invisible background parking enforce strict security, IPC, and zero-blur invariants (#100 #2-3)', () => {
  const miniPreloadSrc = fs.readFileSync(
    path.join(appRoot, 'src', 'main', 'preload', 'mini-hud-preload.cts'),
    'utf8',
  );
  const miniPreloadCode = miniPreloadSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.ok(!/approve|reject|commit/i.test(miniPreloadCode), 'Mini-HUD preload must expose ZERO approval actions');

  const miniHostSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'mini-hud-host.ts'), 'utf8');
  const miniHostCode = miniHostSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.ok(!/\.blur\(\)/.test(miniHostCode), 'MiniHudHost must never call window.blur() on NSPanel');
  assert.match(miniHostCode, /focusable:\s*false/);
  assert.match(miniHostCode, /type:\s*'panel'/);
  assert.match(miniHostCode, /showInactive\(\)/);

  const miniJsSrc = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'mini-hud.js'), 'utf8');
  assert.ok(!/innerHTML/i.test(miniJsSrc), 'mini-hud.js must never use innerHTML');
  assert.match(miniJsSrc, /data:image\/jpeg;base64,/);

  const mgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'seat-manager.ts'), 'utf8');
  const mgrCode = mgrSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.ok(!/\.window\.blur\(\)/.test(mgrCode), 'seat-manager.ts must never call window.blur()');
  // Invisible compositor parking uses opacity=0 + ignoreMouseEvents(true) + alwaysOnTop(false) + focusable(false)
  assert.match(mgrCode, /setIgnoreMouseEvents\(true\)/);
  assert.match(mgrCode, /setOpacity\(0\)/);
  assert.match(mgrCode, /setIgnoreMouseEvents\(false\)/);
  assert.match(mgrCode, /setOpacity\(1\)/);
  // Strict IPC verification on mini-hud channel and mode-gating on membrane/glass/commit
  assert.match(mgrCode, /ipcMain\.on\('batonpass:mini:action'/);
  assert.match(mgrCode, /this\.miniHud\.window\.webContents\.mainFrame/);
  assert.match(mgrCode, /\/mini-hud\.html/);
  assert.match(mgrCode, /if \(this\.displayMode !== 'full'\) return;/);
  assert.match(mgrCode, /miniPreviewInFlight/);
  // Rollback guard if MiniHudHost.create() fails (#103 #2)
  assert.match(mgrCode, /rolling back to full mode/);

  // protocol-scheme.ts ALLOWED_FILES must whitelist all Mini-HUD trusted UI assets (#103 #1)
  const protoSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'protocol-scheme.ts'), 'utf8');
  for (const asset of ['/mini-hud.html', '/mini-hud.css', '/mini-hud.js']) {
    assert.ok(protoSrc.includes(`'${asset}'`), `protocol-scheme.ts ALLOWED_FILES missing ${asset}`);
    assert.ok(
      fs.existsSync(path.join(appRoot, 'dist', 'ui', asset.slice(1))),
      `dist/ui missing compiled ${asset.slice(1)}`,
    );
  }

  // glass.js disables Mini/Hide buttons while Commit Card HOLD is active (#103 #3)
  const glassJsSrc = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.js'), 'utf8');
  assert.match(glassJsSrc, /btnMini\.disabled = hasHold/);
  assert.match(glassJsSrc, /btnHide\.disabled = hasHold/);
});

test('Full glass window exposes controllable always-on-top pin toggle without affecting Mini-HUD (#123 #1)', () => {
  // 1. GlassWindowHost supports initial alwaysOnTop and setPinnedOnTop(pinned)
  const glassHostSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'glass-window-host.ts'), 'utf8');
  assert.match(glassHostSrc, /setPinnedOnTop\(pinned:\s*boolean\)/);
  assert.match(glassHostSrc, /this\.window\.setAlwaysOnTop\(true,\s*'floating'\)/);
  assert.match(glassHostSrc, /this\.window\.setAlwaysOnTop\(false\)/);

  // 2. SeatManager defaults pinnedOnTop=true, respects it in revealGlassWindowSync, and wires toggle_pin IPC
  const mgrSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'seat-manager.ts'), 'utf8');
  assert.match(mgrSrc, /private pinnedOnTop = true;/);
  assert.match(mgrSrc, /setGlassAlwaysOnTop\(pinned:\s*boolean\)/);
  assert.match(mgrSrc, /isGlassAlwaysOnTop\(\):\s*boolean/);
  assert.match(mgrSrc, /host\.setPinnedOnTop\(this\.pinnedOnTop\)/);
  assert.match(mgrSrc, /action === 'toggle_pin'/);
  assert.match(mgrSrc, /pinnedOnTop:\s*this\.pinnedOnTop/);

  // 3. Glass UI & preload expose 📌 pin button next to VM Studio button
  const glassHtml = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.html'), 'utf8');
  assert.match(glassHtml, /id="btn-pin"/);
  const pinPos = glassHtml.indexOf('id="btn-pin"');
  const vmPos = glassHtml.indexOf('id="btn-vm-studio"');
  assert.ok(pinPos > 0 && vmPos > pinPos, '📌 pin button must sit to the left of 🖥 macOS button');

  const glassJs = fs.readFileSync(path.join(appRoot, 'src', 'ui', 'glass.js'), 'utf8');
  assert.match(glassJs, /window\.__batonpassGlass\?\.togglePin\(\)/);
  assert.match(glassJs, /已置顶，点击取消置顶/);
  assert.match(glassJs, /未置顶，点击恢复置顶/);

  const glassPreload = fs.readFileSync(
    path.join(appRoot, 'src', 'main', 'preload', 'glass-preload.cts'),
    'utf8',
  );
  assert.match(glassPreload, /action:\s*'toggle_pin'/);

  // 4. Tray state & host sync checkbox for full glass window pin
  const pinnedTray = deriveTrayDisplay({
    policyMode: 'open-web',
    seatCount: 1,
    pendingHoldCount: 0,
    displayMode: 'full',
    glassPinnedOnTop: true,
    mcpReady: true,
  });
  assert.equal(pinnedTray.glassPinnedChecked, true);

  const unpinnedTray = deriveTrayDisplay({
    policyMode: 'open-web',
    seatCount: 1,
    pendingHoldCount: 0,
    displayMode: 'full',
    glassPinnedOnTop: false,
    mcpReady: true,
  });
  assert.equal(unpinnedTray.glassPinnedChecked, false);

  const trayHostSrc = fs.readFileSync(path.join(appRoot, 'src', 'main', 'tray-host.ts'), 'utf8');
  assert.match(trayHostSrc, /完整玻璃窗始终置顶/);
  assert.match(trayHostSrc, /type:\s*'checkbox'/);
  assert.match(trayHostSrc, /onToggleGlassPinned/);
  assert.match(trayHostSrc, /🖥 显示虚拟 macOS/);

  // 5. SeatManager & GlassWindowHost first-class 🖥 macOS surface switching, dock hooks & VM protection (#154)
  assert.match(mgrSrc, /private activeSurface:\s*GlassSurfaceKind = 'web';/);
  assert.match(mgrSrc, /activateMacosSurface\(/);
  assert.match(mgrSrc, /activateWebSurface\(/);
  assert.match(mgrSrc, /if \(this\.activeSurface === 'macos'\) \{/);
  assert.match(mgrSrc, /if \(this\.activeSurface !== 'web'\) \{/);
  assert.match(mgrSrc, /if \(this\.isVmActiveRunning\(\)\)/);
  assert.match(glassHostSrc, /getViewportScreenBounds\(\)/);
  assert.match(glassHostSrc, /win\.on\('move'/);
});
