'use strict';

(() => {
  const pillEl = document.getElementById('hud-pill');
  const tabsEl = document.getElementById('hud-tabs');
  const tabIndexEl = document.getElementById('hud-tab-index');
  const btnPrevTab = document.getElementById('btn-prev-tab');
  const btnNextTab = document.getElementById('btn-next-tab');
  const btnExpandTop = document.getElementById('btn-expand-top');
  const btnHideTop = document.getElementById('btn-hide-top');
  const previewStage = document.getElementById('hud-preview-stage');
  const previewImg = document.getElementById('hud-preview-img');
  const placeholderEl = document.getElementById('hud-placeholder');
  const placeholderTextEl = document.getElementById('hud-placeholder-text');
  const cursorEl = document.getElementById('hud-cursor');
  const cursorPulseEl = document.getElementById('hud-cursor-pulse');
  const titleEl = document.getElementById('hud-title');
  const subEl = document.getElementById('hud-sub');
  const btnTakeover = document.getElementById('btn-takeover');
  const btnExpand = document.getElementById('btn-expand');

  const PILL_LABELS = {
    Agent: '● AGENT',
    Reconciling: '⟳ SYNC',
    Paused: '⏸ PAUSED',
    Human: '○ YOU',
    TakingOver: '◐ TAKING',
  };

  let activeSeatId = null;
  let lastImgW = 0;
  let lastImgH = 0;
  let lastCursor = null;

  function renderCursorPosition() {
    if (!cursorEl || !previewStage) return;
    if (!lastCursor || !lastCursor.visible) {
      cursorEl.classList.add('hidden');
      return;
    }
    const stageW = previewStage.clientWidth || 328;
    const stageH = previewStage.clientHeight || 154;
    let drawW = stageW;
    let drawH = stageH;
    let offsetX = 0;
    let offsetY = 0;
    if (lastImgW > 0 && lastImgH > 0) {
      const scale = Math.min(stageW / lastImgW, stageH / lastImgH);
      drawW = lastImgW * scale;
      drawH = lastImgH * scale;
      offsetX = (stageW - drawW) / 2;
      offsetY = (stageH - drawH) / 2;
    }
    const px = offsetX + Math.max(0, Math.min(1, lastCursor.rx)) * drawW;
    const py = offsetY + Math.max(0, Math.min(1, lastCursor.ry)) * drawH;
    cursorEl.style.left = `${Math.round(px)}px`;
    cursorEl.style.top = `${Math.round(py)}px`;
    cursorEl.classList.remove('hidden');

    if (lastCursor.pulse && cursorPulseEl) {
      cursorPulseEl.classList.remove('active');
      void cursorPulseEl.offsetWidth;
      cursorPulseEl.classList.add('active');
    }
  }

  function renderState(state) {
    if (!state || typeof state !== 'object') return;
    const seatSwitched = state.seatId && state.seatId !== activeSeatId;
    activeSeatId = state.seatId || null;

    const st = state.state || 'Agent';
    const hasHold = Boolean(state.hasActiveHold);
    document.body.dataset.state = st;
    document.body.dataset.hold = hasHold ? 'true' : 'false';

    if (pillEl) {
      pillEl.textContent = hasHold ? '⛨ 待审批' : (PILL_LABELS[st] || st);
    }

    const tabCount = typeof state.tabCount === 'number' ? state.tabCount : 1;
    const tabPos = typeof state.tabIndex === 'number' ? state.tabIndex + 1 : 1;
    if (tabsEl && tabIndexEl) {
      if (tabCount > 1) {
        tabsEl.classList.remove('hidden');
        tabIndexEl.textContent = `${tabPos}/${tabCount}`;
      } else {
        tabsEl.classList.add('hidden');
      }
    }

    if (titleEl) {
      titleEl.textContent = state.title || '隔离座席';
    }
    if (subEl) {
      if (state.agentActionText) {
        subEl.textContent = `Agent · ${state.agentActionText}`;
      } else if (state.hostLabel) {
        subEl.textContent = state.hostLabel;
      } else if (st === 'Paused') {
        subEl.textContent = '座席已暂停 — 点【展开】或【接管】恢复';
      } else if (st === 'Reconciling') {
        subEl.textContent = '等待 Agent 同步你的改动…';
      } else {
        subEl.textContent = 'Agent 后台运行中（实时监控）';
      }
    }

    if (seatSwitched) {
      lastCursor = null;
      renderCursorPosition();
      if (placeholderTextEl) {
        placeholderTextEl.textContent = state.hostLabel ? `加载 ${state.hostLabel} 画面…` : '正在同步座席画面…';
      }
    }
  }

  function renderPreview(frame) {
    if (!frame || typeof frame !== 'object') return;
    if (frame.seatId && activeSeatId && frame.seatId !== activeSeatId) return;
    if (typeof frame.dataUrl !== 'string' || !frame.dataUrl.startsWith('data:image/jpeg;base64,')) return;
    if (previewImg) {
      previewImg.src = frame.dataUrl;
      previewImg.classList.remove('hidden');
    }
    if (placeholderEl) {
      placeholderEl.classList.add('hidden');
    }
    if (typeof frame.width === 'number' && typeof frame.height === 'number') {
      lastImgW = frame.width;
      lastImgH = frame.height;
      renderCursorPosition();
    }
  }

  function renderCursor(cursor) {
    if (!cursor || typeof cursor !== 'object' || cursor.visible === false) {
      lastCursor = null;
      renderCursorPosition();
      return;
    }
    if (typeof cursor.rx === 'number' && typeof cursor.ry === 'number') {
      lastCursor = { visible: true, rx: cursor.rx, ry: cursor.ry, pulse: Boolean(cursor.pulse) };
      renderCursorPosition();
    }
  }

  btnPrevTab?.addEventListener('click', () => window.__batonpassMini?.cycleTab(-1));
  btnNextTab?.addEventListener('click', () => window.__batonpassMini?.cycleTab(1));
  btnExpandTop?.addEventListener('click', () => window.__batonpassMini?.expand());
  btnHideTop?.addEventListener('click', () => window.__batonpassMini?.hide());
  btnExpand?.addEventListener('click', () => window.__batonpassMini?.expand());
  btnTakeover?.addEventListener('click', () => window.__batonpassMini?.takeover());
  previewStage?.addEventListener('click', () => window.__batonpassMini?.expand());
  previewStage?.addEventListener('dblclick', () => window.__batonpassMini?.expand());
  previewStage?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      window.__batonpassMini?.expand();
    }
  });

  window.__batonpassMini?.onState(renderState);
  window.__batonpassMini?.onPreview(renderPreview);
  window.__batonpassMini?.onCursor(renderCursor);
})();
