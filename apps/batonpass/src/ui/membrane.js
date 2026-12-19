'use strict';

(() => {
  let seq = 0;
  let handledPointerDown = false;
  let prevPos = null;
  const cursorEl = document.getElementById('agent-cursor');
  const pulseEl = document.getElementById('cursor-pulse');
  const badgeEl = document.getElementById('cursor-badge');
  const trails = [
    document.getElementById('cursor-trail-1'),
    document.getElementById('cursor-trail-2'),
    document.getElementById('cursor-trail-3'),
  ];

  function hideTrails() {
    for (let i = 0; i < trails.length; i++) {
      const t = trails[i];
      if (!t) continue;
      t.classList.remove('fade-1', 'fade-2', 'fade-3');
    }
  }

  function showTrail(from, to) {
    const dist = Math.hypot(to.x - from.x, to.y - from.y);
    if (dist < 18) return;
    const fractions = [0.24, 0.52, 0.78];
    for (let i = 0; i < trails.length; i++) {
      const t = trails[i];
      if (!t) continue;
      const f = fractions[i];
      const tx = Math.round(from.x + (to.x - from.x) * f);
      const ty = Math.round(from.y + (to.y - from.y) * f);
      t.style.transform = `translate3d(${tx}px, ${ty}px, 0)`;
      t.classList.remove('fade-1', 'fade-2', 'fade-3');
      void t.offsetWidth;
      t.classList.add(`fade-${i + 1}`);
    }
  }

  function updateAgentCursor(ev) {
    if (!cursorEl) return;
    if (!ev || ev.visible === false || typeof ev.x !== 'number' || typeof ev.y !== 'number') {
      cursorEl.classList.add('hidden');
      hideTrails();
      prevPos = null;
      return;
    }
    const x = Math.max(6, Math.min(window.innerWidth - 6, Math.round(ev.x)));
    const y = Math.max(6, Math.min(window.innerHeight - 6, Math.round(ev.y)));
    if (prevPos) {
      showTrail(prevPos, { x, y });
    }
    prevPos = { x, y };
    cursorEl.style.transform = `translate3d(${x}px, ${y}px, 0)`;
    cursorEl.classList.toggle('flip-left', x > window.innerWidth - 80);
    cursorEl.classList.toggle('flip-up', y > window.innerHeight - 44);
    if (badgeEl) {
      badgeEl.textContent = typeof ev.badge === 'string' && ev.badge.trim() ? ev.badge.trim() : 'Agent';
    }
    cursorEl.classList.remove('hidden');
    if (ev.pulse && pulseEl) {
      pulseEl.classList.remove('ping');
      void pulseEl.offsetWidth;
      pulseEl.classList.add('ping');
    }
  }

  window.__batonpassMembrane?.onAgentCursor?.(updateAgentCursor);

  function modifiersFrom(e) {
    const mods = [];
    if (e.shiftKey) mods.push('shift');
    if (e.ctrlKey) mods.push('control');
    if (e.altKey) mods.push('alt');
    if (e.metaKey) mods.push('meta');
    return mods;
  }

  function buttonName(btn) {
    if (btn === 2) return 'right';
    if (btn === 1) return 'middle';
    return 'left';
  }

  function emitPointerDown(e) {
    seq += 1;
    window.__batonpassMembrane?.sendInput({
      kind: 'pointerdown',
      seq,
      x: Math.round(e.clientX),
      y: Math.round(e.clientY),
      button: buttonName(e.button),
      clickCount: Math.max(1, e.detail || 1),
      modifiers: modifiersFrom(e),
      clientTs: performance.now(),
    });
  }

  document.addEventListener('pointerdown', (e) => {
    handledPointerDown = true;
    e.preventDefault();
    e.stopPropagation();
    emitPointerDown(e);
  }, true);

  document.addEventListener('mousedown', (e) => {
    if (!handledPointerDown) {
      e.preventDefault();
      e.stopPropagation();
      emitPointerDown(e);
    }
    handledPointerDown = false;
  }, true);

  document.addEventListener('wheel', (e) => {
    e.preventDefault();
    e.stopPropagation();
    seq += 1;
    window.__batonpassMembrane?.sendInput({
      kind: 'wheel',
      seq,
      x: Math.round(e.clientX),
      y: Math.round(e.clientY),
      deltaX: Math.round(e.deltaX),
      deltaY: Math.round(e.deltaY),
      modifiers: modifiersFrom(e),
      clientTs: performance.now(),
    });
  }, { capture: true, passive: false });
})();
