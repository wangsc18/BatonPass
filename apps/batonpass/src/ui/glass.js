'use strict';

(() => {
  const tabStrip = document.getElementById('tab-strip');
  const modeBadgeEl = document.getElementById('mode-badge');
  const btnNewTab = document.getElementById('btn-new-tab');
  const pill = document.getElementById('status-pill');
  const addressBar = document.getElementById('address-bar');
  const epochEl = document.getElementById('epoch-badge');
  const guidebarEl = document.getElementById('guidebar');
  const guideTextEl = document.getElementById('guide-text');
  const btnAllowHost = document.getElementById('btn-allow-host');
  const quickSitesEl = document.getElementById('quick-sites');
  const btnBack = document.getElementById('btn-back');
  const btnForward = document.getElementById('btn-forward');
  const btnReload = document.getElementById('btn-reload');
  const btnTakeover = document.getElementById('btn-takeover');
  const btnHandoff = document.getElementById('btn-handoff');
  const btnPin = document.getElementById('btn-pin');
  const btnVmStudio = document.getElementById('btn-vm-studio');
  const btnMini = document.getElementById('btn-mini');
  const btnHide = document.getElementById('btn-hide');
  const btnClose = document.getElementById('btn-close');

  const LABELS = {
    Agent: '● AGENT',
    TakingOver: '◐ TAKING OVER',
    Human: '○ YOU',
    Reconciling: '⟳ SYNCING',
    Paused: '⏸ PAUSED',
  };

  const TAB_DOTS = {
    Agent: '●',
    TakingOver: '◐',
    Human: '○',
    Reconciling: '⟳',
    Paused: '⏸',
  };

  let currentState = 'Agent';
  let currentSeatId = null;
  let pendingBlockedHost = null;
  let lastNotice = null;
  let noticeTimer = null;

  function buildGuideText(snapshot, st, hasHold) {
    if (lastNotice) {
      return lastNotice;
    }
    if (snapshot.blockedHost && snapshot.blockedHost.host) {
      return snapshot.policyMode === 'open-web'
        ? `⛔ 气闸拦截了 ${snapshot.blockedHost.host}（安全策略拒绝）`
        : `⛔ 气闸拦截了 ${snapshot.blockedHost.host}（不在当前白名单）`;
    }
    if (hasHold) {
      return '提交已被气闸拦截 — 请核对审批卡中的精确业务字段，点击【批准提交】或【拒绝】';
    }
    if (st === 'TakingOver') {
      return '正在原子移交控制权给你 — 已暂停 Agent 并重放你的点击…';
    }
    if (st === 'Human') {
      const isOpenWeb = snapshot.policyMode === 'open-web';
      if (snapshot.isBlankTab) {
        return isOpenWeb
          ? '新隔离座席已就绪 — 点击右侧快捷站点，或在地址栏输入任意公网网址回车跳转'
          : '新隔离座席已就绪 — 点击右侧快捷站点，或在地址栏输入白名单网址回车跳转';
      }
      return isOpenWeb
        ? '已由你接管 — 可自由浏览/独立登录任意公网站点，或在地址栏输入网址回车；改完点【交还】'
        : '已由你接管 — 可在页面操作/独立登录，或在顶栏地址栏输入白名单网址回车跳转；改完点【交还】';
    }
    if (st === 'Reconciling') {
      const diff = snapshot.deltaSummary ? `（${snapshot.deltaSummary}）` : '';
      return `已同步你的改动给 Agent${diff} — 等待 Agent 确认并保留修改…`;
    }
    if (st === 'Paused') {
      return '座席已暂停 — 点击右上角【接管】手动编辑，或点【交还】恢复协作';
    }
    if (snapshot.lastAckedDeltaSummary) {
      const suffix = snapshot.agentActionText ? ` · ${snapshot.agentActionText}` : '，正在保留修改继续操作…';
      return `Agent 已同步你的改动（${snapshot.lastAckedDeltaSummary}）${suffix}`;
    }
    if (snapshot.agentActionText) {
      return `Agent · ${snapshot.agentActionText} — 随时鼠标直接点玻璃接管`;
    }
    return 'Agent 正在后台操作（不抢你前台焦点）— 随时鼠标直接点击玻璃窗接管';
  }

  function renderTabs(tabs, activeSeatId) {
    if (!tabStrip || !Array.isArray(tabs)) return;
    tabStrip.textContent = '';
    for (const tab of tabs) {
      const btn = document.createElement('div');
      btn.className = 'tab-item' + (tab.seatId === activeSeatId ? ' active' : '');
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', tab.seatId === activeSeatId ? 'true' : 'false');
      btn.title = `${tab.title} (${tab.hasActiveHold ? 'HOLD' : tab.state})`;

      const dot = document.createElement('span');
      dot.className = 'tab-dot';
      dot.dataset.state = tab.state || 'Agent';
      dot.dataset.hold = tab.hasActiveHold ? 'true' : 'false';
      dot.textContent = tab.hasActiveHold ? '⛨' : (TAB_DOTS[tab.state] || '●');

      const title = document.createElement('span');
      title.className = 'tab-title';
      title.textContent = tab.title || tab.seatId;

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'tab-close';
      closeBtn.title = '关闭此隔离标签';
      closeBtn.textContent = '×';
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        window.__batonpassGlass?.closeTab(tab.seatId);
      });

      btn.addEventListener('click', () => {
        if (tab.seatId !== activeSeatId) {
          window.__batonpassGlass?.switchTab(tab.seatId);
        }
      });

      btn.append(dot, title, closeBtn);
      tabStrip.appendChild(btn);
    }
  }

  function renderQuickSites(quickSites, show) {
    if (!quickSitesEl) return;
    quickSitesEl.textContent = '';
    if (!show || !Array.isArray(quickSites) || quickSites.length === 0) return;
    for (const site of quickSites) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'quick-site-btn';
      b.textContent = site.label;
      b.title = site.url;
      b.addEventListener('click', () => {
        window.__batonpassGlass?.navigate(site.url);
      });
      quickSitesEl.appendChild(b);
    }
  }

  function render(snapshot) {
    if (!snapshot) return;
    const st = snapshot.state || 'Agent';
    const seatSwitched = snapshot.seatId && snapshot.seatId !== currentSeatId;
    currentState = st;
    currentSeatId = snapshot.seatId || null;
    const hasHold = Boolean(snapshot.hasActiveHold);
    const isHuman = st === 'Human';

    if (snapshot.navNotice) {
      lastNotice = snapshot.navNotice;
      if (noticeTimer) clearTimeout(noticeTimer);
      noticeTimer = setTimeout(() => {
        lastNotice = null;
        if (guideTextEl) guideTextEl.textContent = buildGuideText(snapshot, currentState, hasHold);
      }, 4500);
    } else if (seatSwitched) {
      lastNotice = null;
    }

    document.body.dataset.state = st;
    document.body.dataset.hold = hasHold ? 'true' : 'false';
    const policyMode = snapshot.policyMode === 'open-web' ? 'open-web' : 'strict';
    if (modeBadgeEl) {
      modeBadgeEl.dataset.mode = policyMode;
      modeBadgeEl.textContent = policyMode === 'open-web' ? '🌐 Open' : '🔒 Strict';
      modeBadgeEl.title =
        policyMode === 'open-web'
          ? 'Open-Web 模式：任意公网网站可用，跨站外泄拦截 + 高危点击前审批'
          : 'Strict Airlock 模式：仅允许策略白名单站点';
    }
    if (pill) pill.textContent = hasHold ? '⛨ HOLD · 待审批' : (LABELS[st] || st);
    if (addressBar) {
      addressBar.readOnly = !isHuman;
      if (seatSwitched || document.activeElement !== addressBar) {
        addressBar.value = snapshot.isBlankTab ? '' : (snapshot.url || 'about:blank');
        addressBar.placeholder = snapshot.isBlankTab
          ? (policyMode === 'open-web'
            ? '输入任意公网网址并回车，或点右下角快捷站点…'
            : '输入白名单网址并回车，或点右下角快捷站点…')
          : '';
      }
      if (snapshot.focusAddressBar && isHuman) {
        addressBar.focus();
        addressBar.select();
      }
    }
    if (epochEl) epochEl.textContent = `ep ${snapshot.epoch}`;
    if (guideTextEl) guideTextEl.textContent = buildGuideText(snapshot, st, hasHold);
    const blocked = snapshot.blockedHost;
    pendingBlockedHost = blocked && blocked.canAllowForSession && blocked.host ? blocked.host : null;
    if (guidebarEl) {
      guidebarEl.classList.toggle('blocked-alert', Boolean(blocked && blocked.host));
    }
    if (btnAllowHost) {
      if (pendingBlockedHost) {
        btnAllowHost.textContent = `放行 ${pendingBlockedHost}`;
        btnAllowHost.disabled = false;
        btnAllowHost.classList.remove('hidden');
      } else {
        btnAllowHost.classList.add('hidden');
      }
    }
    if (btnBack) btnBack.disabled = !isHuman || !snapshot.canGoBack;
    if (btnForward) btnForward.disabled = !isHuman || !snapshot.canGoForward;
    if (btnReload) btnReload.disabled = !isHuman;
    if (btnTakeover) btnTakeover.disabled = st === 'Human' || st === 'TakingOver';
    if (btnHandoff) btnHandoff.disabled = st !== 'Human' && st !== 'Paused';
    if (btnPin) {
      const pinned = snapshot.pinnedOnTop !== false;
      btnPin.classList.toggle('pinned', pinned);
      btnPin.setAttribute('aria-pressed', pinned ? 'true' : 'false');
      btnPin.title = pinned ? '已置顶，点击取消置顶' : '未置顶，点击恢复置顶';
    }
    if (btnVmStudio) {
      const changed =
        typeof snapshot.vmFolderChangedCount === 'number' && snapshot.vmFolderChangedCount > 0
          ? Math.floor(snapshot.vmFolderChangedCount)
          : 0;
      btnVmStudio.textContent = changed > 0 ? `🖥 macOS · ${changed}` : '🖥 macOS';
      btnVmStudio.classList.toggle('has-changes', changed > 0);
      btnVmStudio.title =
        changed > 0
          ? `共享文件夹有 ${changed} 处改动 — 点击打开隔离 macOS 控制台查看与还原`
          : '打开隔离 macOS 与文件夹授权控制台';
    }
    if (btnMini) btnMini.disabled = hasHold;
    if (btnHide) btnHide.disabled = hasHold;

    renderTabs(snapshot.tabs, snapshot.activeSeatId || snapshot.seatId);
    renderQuickSites(snapshot.quickSites, isHuman && Boolean(snapshot.isBlankTab));
  }

  btnAllowHost?.addEventListener('click', () => {
    if (!pendingBlockedHost) return;
    btnAllowHost.disabled = true;
    window.__batonpassGlass?.allowHostForSession(pendingBlockedHost);
  });
  btnNewTab?.addEventListener('click', () => window.__batonpassGlass?.newTab());
  btnBack?.addEventListener('click', () => window.__batonpassGlass?.history('back'));
  btnForward?.addEventListener('click', () => window.__batonpassGlass?.history('forward'));
  btnReload?.addEventListener('click', () => window.__batonpassGlass?.history('reload'));
  btnTakeover?.addEventListener('click', () => window.__batonpassGlass?.requestTakeover());
  btnHandoff?.addEventListener('click', () => window.__batonpassGlass?.requestHandoff());
  btnPin?.addEventListener('click', () => window.__batonpassGlass?.togglePin());
  btnVmStudio?.addEventListener('click', () => window.__batonpassGlass?.openVmStudio());
  btnMini?.addEventListener('click', () => window.__batonpassGlass?.enterMini());
  btnHide?.addEventListener('click', () => window.__batonpassGlass?.hideWindow());
  btnClose?.addEventListener('click', () => window.__batonpassGlass?.requestClose());

  addressBar?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || currentState !== 'Human') return;
    e.preventDefault();
    const raw = (addressBar.value || '').trim();
    if (!raw) return;
    const normalized = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) ? raw : `https://${raw}`;
    window.__batonpassGlass?.navigate(normalized);
    addressBar.blur();
  });

  window.__batonpassGlass?.onState(render);
})();
