'use strict';

(() => {
  const tabStrip = document.getElementById('tab-strip');
  const tabMacos = document.getElementById('tab-macos');
  const tabMacosDot = document.getElementById('tab-macos-dot');
  const tabMacosLabel = document.getElementById('tab-macos-label');
  const modeBadgeEl = document.getElementById('mode-badge');
  const btnNewTab = document.getElementById('btn-new-tab');
  const webToolbar = document.getElementById('toolbar');
  const macosToolbar = document.getElementById('macos-toolbar');
  const macosStatusPill = document.getElementById('macos-status-pill');
  const btnMacosGuestAgent = document.getElementById('btn-macos-guest-agent');
  const macosCoEditPill = document.getElementById('macos-coedit-pill');
  const macosFencePill = document.getElementById('macos-fence-pill');
  const btnMacosRewindPill = document.getElementById('btn-macos-rewind-pill');
  const macosSpecLabel = document.getElementById('macos-spec-label');
  const btnMacosProcessTree = document.getElementById('btn-macos-process-tree');
  const btnMacosSpatialSteer = document.getElementById('btn-macos-spatial-steer');
  const btnMacosMore = document.getElementById('btn-macos-more');
  const btnVmTakeover = document.getElementById('btn-vm-takeover');
  const btnVmHandoff = document.getElementById('btn-vm-handoff');
  const viewportSlotEl = document.getElementById('viewport-slot');
  const macosStage = document.getElementById('macos-stage');
  const macosTreeStage = document.getElementById('macos-tree-stage');
  const treeLiveFrameEl = document.getElementById('tree-live-frame');
  const treeLivePlaceholderEl = document.getElementById('tree-live-placeholder');
  const treeLiveStatusTextEl = document.getElementById('tree-live-status-text');
  const btnTreeReturnDesktop = document.getElementById('btn-tree-return-desktop');
  const btnTreeTakeover = document.getElementById('btn-tree-takeover');
  const treeRecoveryBannerEl = document.getElementById('tree-recovery-banner');
  const treeRecoveryTextEl = document.getElementById('tree-recovery-text');
  const btnTreeAckRecovery = document.getElementById('btn-tree-ack-recovery');
  const treeSummaryPillEl = document.getElementById('tree-summary-pill');
  const treeRelayPillEl = document.getElementById('tree-relay-pill');
  const btnTreeMarkHere = document.getElementById('btn-tree-mark-here');
  const btnTreeMore = document.getElementById('btn-tree-more');
  const treeMoreMenuEl = document.getElementById('tree-more-menu');
  const btnTreeSaveCp = document.getElementById('btn-tree-save-cp');
  const btnTreeToggleThumbs = document.getElementById('btn-tree-toggle-thumbs');
  const btnTreeToggleRec = document.getElementById('btn-tree-toggle-rec');
  const btnTreeExportJsonl = document.getElementById('btn-tree-export-jsonl');
  const btnTreeOpenWindow = document.getElementById('btn-tree-open-window');
  const treeSelectedPreviewEl = document.getElementById('tree-selected-preview');
  const treeSelectedPreviewBadgeEl = document.getElementById('tree-selected-preview-badge');
  const treeSelectedPreviewClockEl = document.getElementById('tree-selected-preview-clock');
  const treeSelectedThumbImgEl = document.getElementById('tree-selected-thumb-img');
  const treeSelectedThumbEmptyEl = document.getElementById('tree-selected-thumb-empty');
  const treeSelectedPreviewTitleEl = document.getElementById('tree-selected-preview-title');
  const treeSelectedPreviewSummaryEl = document.getElementById('tree-selected-preview-summary');
  const treeSelectedPreviewFilesEl = document.getElementById('tree-selected-preview-files');
  const treeWorkspaceEl = document.getElementById('tree-workspace');
  const treeGraphScrollEl = document.getElementById('tree-graph-scroll');
  const treeGraphZoomStageEl = document.getElementById('tree-graph-zoom-stage');
  const treeGraphCanvasEl = document.getElementById('tree-graph-canvas');
  const btnTreeZoomOut = document.getElementById('btn-tree-zoom-out');
  const btnTreeZoomReset = document.getElementById('btn-tree-zoom-reset');
  const btnTreeZoomIn = document.getElementById('btn-tree-zoom-in');
  const treeSvgEl = document.getElementById('tree-svg');
  const treeCardsLayerEl = document.getElementById('tree-cards-layer');
  const treeHoverPopoverEl = document.getElementById('tree-hover-popover');
  const treeHoverTitleEl = document.getElementById('tree-hover-title');
  const treeHoverMetaEl = document.getElementById('tree-hover-meta');
  const treeHoverSummaryEl = document.getElementById('tree-hover-summary');
  const treeHoverEventsEl = document.getElementById('tree-hover-events');
  const treeHoverFilesEl = document.getElementById('tree-hover-files');
  const treeActionStatusEl = document.getElementById('tree-action-status');
  const treeActionDiffEl = document.getElementById('tree-action-diff');
  const treeAiInputEl = document.getElementById('tree-ai-instruction');
  const btnTreePrimaryAction = document.getElementById('btn-tree-primary-action');
  const btnTreeNodeMore = document.getElementById('btn-tree-node-more');
  const treeNodeMoreMenuEl = document.getElementById('tree-node-more-menu');
  const btnTreeNodeStar = document.getElementById('btn-tree-node-star');
  const btnTreeNodeReject = document.getElementById('btn-tree-node-reject');
  const macosCardIcon = document.getElementById('macos-card-icon');
  const macosCardTitle = document.getElementById('macos-card-title');
  const macosCardDesc = document.getElementById('macos-card-desc');
  const macosCardProgress = document.getElementById('macos-card-progress');
  const macosProgressFill = document.getElementById('macos-progress-fill');
  const macosProgressText = document.getElementById('macos-progress-text');
  const btnStagePrimary = document.getElementById('btn-stage-primary');
  const btnStageSecondary = document.getElementById('btn-stage-secondary');
  const pill = document.getElementById('status-pill');
  const addressBar = document.getElementById('address-bar');
  const epochEl = document.getElementById('epoch-badge');
  const guidebarEl = document.getElementById('guidebar');
  const macosLivePhaseChip = document.getElementById('macos-live-phase-chip');
  const guideTextEl = document.getElementById('guide-text');
  const btnAllowHost = document.getElementById('btn-allow-host');
  const macosGuideActions = document.getElementById('macos-guide-actions');
  const macosMicPill = document.getElementById('macos-mic-pill');
  const btnGuideActiveAsk = document.getElementById('btn-guide-active-ask');
  const macosRelayPill = document.getElementById('macos-relay-pill');
  const btnGuideMarkHere = document.getElementById('btn-guide-mark-here');
  const btnGuideProcessTree = document.getElementById('btn-guide-process-tree');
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
  let currentSurface = 'web';
  let stagePrimaryAction = 'start_vm';
  let pendingBlockedHost = null;
  let lastNotice = null;
  let noticeTimer = null;
  let latestVm = null;
  let selectedTreeNodeId = null;
  let treeActionBusy = false;
  let treePrimarySpec = { kind: 'return', nodeId: null, branchId: null };
  let treeDiffState = { nodeId: null, gen: 0, loading: false, summary: null, error: null };
  let treeDiffReqSeq = 0;
  let treeToastText = null;
  let treeToastTimer = null;

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const SAFE_BASE64_RE = /^[A-Za-z0-9+/=]+$/;
  const MAX_THUMBNAIL_B64 = 98304;
  const BRANCH_COLORS = ['#38bdf8', '#34d399', '#a78bfa', '#f59e0b', '#fb7185'];
  const TREE_KIND_BADGES = {
    sealed: '📦 已封存',
    marker: '📍 书签',
    partial: '⚠️ 部分',
  };
  const TREE_KIND_ICONS = {
    sealed: '📦',
    marker: '📍',
    partial: '⚠️',
  };
  const TREE_BRANCH_STATUS_LABELS = {
    active: '⚡ 进行中',
    saved: '💾 已保留',
    draft: '🌿 草稿',
    archived: '归档',
  };
  const TREE_OWNER_LABELS = {
    Agent: '● AGENT',
    TakingOver: '◐ 接管中',
    Human: '○ YOU',
    Reconciling: '⟳ 同步中',
    Paused: '⏸ 已暂停',
  };

  function createSvgEl(tag) {
    if (typeof document.createElementNS === 'function') {
      return document.createElementNS(SVG_NS, tag);
    }
    return document.createElement(tag);
  }

  function formatTreeClock(ts) {
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return '--:--:--';
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function formatTreeShortTime(ts) {
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return '--:--';
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function hasValidNodeThumbnail(node) {
    return Boolean(
      node &&
        typeof node.thumbnailBase64 === 'string' &&
        node.thumbnailBase64.length > 0 &&
        node.thumbnailBase64.length <= MAX_THUMBNAIL_B64 &&
        SAFE_BASE64_RE.test(node.thumbnailBase64) &&
        !node.privacyRedacted,
    );
  }

  function setInlineTreeToast(msg) {
    treeToastText = msg || null;
    if (treeToastTimer) clearTimeout(treeToastTimer);
    if (treeToastText) {
      treeToastTimer = setTimeout(() => {
        treeToastText = null;
        if (guideTextEl && currentSurface === 'macos') {
          guideTextEl.textContent = buildMacosGuideText(latestVm);
        }
      }, 6000);
    }
    if (guideTextEl && currentSurface === 'macos') {
      guideTextEl.textContent = treeToastText || buildMacosGuideText(latestVm);
    }
  }

  const TREE_ZOOM_MIN = 0.45;
  const TREE_ZOOM_MAX = 1.8;
  const TREE_ZOOM_STEP = 0.15;
  let treeZoom = 1.0;
  let treeRawCanvasW = 640;
  let treeRawCanvasH = 220;
  let treePanState = null;

  function applyTreeZoomVisual() {
    if (treeGraphCanvasEl && treeGraphCanvasEl.style) {
      treeGraphCanvasEl.style.transformOrigin = '0 0';
      treeGraphCanvasEl.style.transform = treeZoom === 1 ? '' : `scale(${treeZoom})`;
    }
    if (treeGraphZoomStageEl && treeGraphZoomStageEl.style) {
      treeGraphZoomStageEl.style.width = `${Math.max(200, Math.round(treeRawCanvasW * treeZoom))}px`;
      treeGraphZoomStageEl.style.height = `${Math.max(160, Math.round(treeRawCanvasH * treeZoom))}px`;
    }
    if (btnTreeZoomReset) {
      btnTreeZoomReset.textContent = `${Math.round(treeZoom * 100)}%`;
    }
    if (btnTreeZoomOut) {
      btnTreeZoomOut.disabled = treeZoom <= TREE_ZOOM_MIN + 0.005;
    }
    if (btnTreeZoomIn) {
      btnTreeZoomIn.disabled = treeZoom >= TREE_ZOOM_MAX - 0.005;
    }
  }

  function setTreeZoom(nextZoom, anchorClientX, anchorClientY) {
    const clamped = Math.max(TREE_ZOOM_MIN, Math.min(TREE_ZOOM_MAX, Math.round(nextZoom * 1000) / 1000));
    const prevZoom = treeZoom;
    if (Math.abs(clamped - prevZoom) < 0.001) {
      applyTreeZoomVisual();
      return;
    }
    hideTreeHoverPopover();
    let worldX = null;
    let worldY = null;
    let localX = 0;
    let localY = 0;
    if (treeGraphScrollEl && typeof treeGraphScrollEl.getBoundingClientRect === 'function') {
      const rect = treeGraphScrollEl.getBoundingClientRect();
      const padLeft = 16;
      const padTop = 14;
      const cx = typeof anchorClientX === 'number' ? anchorClientX - rect.left : rect.width * 0.5;
      const cy = typeof anchorClientY === 'number' ? anchorClientY - rect.top : rect.height * 0.5;
      localX = cx - padLeft;
      localY = cy - padTop;
      const curScrollLeft = typeof treeGraphScrollEl.scrollLeft === 'number' ? treeGraphScrollEl.scrollLeft : 0;
      const curScrollTop = typeof treeGraphScrollEl.scrollTop === 'number' ? treeGraphScrollEl.scrollTop : 0;
      worldX = (curScrollLeft + localX) / prevZoom;
      worldY = (curScrollTop + localY) / prevZoom;
    }
    treeZoom = clamped;
    applyTreeZoomVisual();
    if (treeGraphScrollEl && worldX !== null && worldY !== null) {
      treeGraphScrollEl.scrollLeft = Math.max(0, Math.round(worldX * treeZoom - localX));
      treeGraphScrollEl.scrollTop = Math.max(0, Math.round(worldY * treeZoom - localY));
    }
  }

  function updateTreeLiveAnchorGeometry() {
    if (!macosTreeStage || !macosTreeStage.style || typeof macosTreeStage.style.setProperty !== 'function') {
      return;
    }
    const slotW =
      viewportSlotEl && typeof viewportSlotEl.clientWidth === 'number' && viewportSlotEl.clientWidth > 0
        ? viewportSlotEl.clientWidth
        : 960;
    const width = Math.max(220, Math.min(312, Math.round(slotW * 0.28)));
    const height = Math.max(140, Math.round(width * 0.625));
    macosTreeStage.style.setProperty('--tree-live-card-w', `${width}px`);
    macosTreeStage.style.setProperty('--tree-live-card-h', `${height}px`);
  }

  function renderTreeSelectedPreview(selectedNode, selBranchLabel, isLiveHead, isStale) {
    if (!treeSelectedPreviewEl) return;
    if (!selectedNode) {
      if (treeSelectedPreviewBadgeEl) {
        treeSelectedPreviewBadgeEl.textContent = isStale ? '⚠️ 卡片已过期' : '选中节点对照';
      }
      if (treeSelectedPreviewClockEl) treeSelectedPreviewClockEl.textContent = '--:--:--';
      if (treeSelectedThumbImgEl) {
        treeSelectedThumbImgEl.classList.add('hidden');
        treeSelectedThumbImgEl.removeAttribute('src');
      }
      if (treeSelectedThumbEmptyEl) {
        treeSelectedThumbEmptyEl.classList.remove('hidden');
        treeSelectedThumbEmptyEl.textContent = isStale
          ? '⚠️ 原选中卡片已过期，请重新点击左侧有效卡片'
          : '点击左侧任意节点卡片，在此与上方实时桌面上下对照';
      }
      if (treeSelectedPreviewTitleEl) treeSelectedPreviewTitleEl.textContent = '';
      if (treeSelectedPreviewSummaryEl) {
        treeSelectedPreviewSummaryEl.textContent = isStale
          ? '请重新点击左侧节点后再查看画面或切换分支'
          : '正在浏览过程树，上方为实时运行中的虚拟桌面';
      }
      if (treeSelectedPreviewFilesEl) {
        treeSelectedPreviewFilesEl.textContent = '';
        treeSelectedPreviewFilesEl.classList.add('hidden');
      }
      return;
    }

    const kindTag = isLiveHead
      ? '● 当前位置'
      : TREE_KIND_BADGES[selectedNode.kind] || selectedNode.kind || '节点';
    const agentTag =
      selectedNode.agent && (selectedNode.agent.label || selectedNode.agent.harness)
        ? ` · 🤖 ${selectedNode.agent.label || selectedNode.agent.harness}`
        : '';
    if (treeSelectedPreviewBadgeEl) {
      treeSelectedPreviewBadgeEl.textContent = `${kindTag} · ${selBranchLabel}${agentTag}`;
    }
    if (treeSelectedPreviewClockEl) {
      treeSelectedPreviewClockEl.textContent = formatTreeClock(selectedNode.timestamp);
    }
    const validThumb = hasValidNodeThumbnail(selectedNode);
    if (treeSelectedThumbImgEl && treeSelectedThumbEmptyEl) {
      if (validThumb) {
        treeSelectedThumbImgEl.src = `data:image/jpeg;base64,${selectedNode.thumbnailBase64}`;
        treeSelectedThumbImgEl.alt = selectedNode.label || selectedNode.nodeId;
        treeSelectedThumbImgEl.classList.remove('hidden');
        treeSelectedThumbEmptyEl.classList.add('hidden');
      } else {
        treeSelectedThumbImgEl.classList.add('hidden');
        treeSelectedThumbImgEl.removeAttribute('src');
        treeSelectedThumbEmptyEl.classList.remove('hidden');
        treeSelectedThumbEmptyEl.textContent = selectedNode.privacyRedacted
          ? '🔒 敏感画面已隐藏（密码框或隐私应用）'
          : '🖥 历史节点（暂未捕获桌面缩略图）';
      }
    }
    if (treeSelectedPreviewTitleEl) {
      treeSelectedPreviewTitleEl.textContent = `#${selectedNode.seq} · ${selectedNode.label || selectedNode.nodeId}`;
    }
    if (treeSelectedPreviewSummaryEl) {
      treeSelectedPreviewSummaryEl.textContent =
        selectedNode.coreEventSummary ||
        selectedNode.note ||
        (selectedNode.kind === 'marker'
          ? '零暂停轻量书签节点（无独立磁盘快照）'
          : `记录于 #${selectedNode.seq}（${Array.isArray(selectedNode.sharedFolderSnapshots) ? selectedNode.sharedFolderSnapshots.length : 0} 个目录快照）`);
    }
    if (treeSelectedPreviewFilesEl) {
      treeSelectedPreviewFilesEl.textContent = '';
      const files = Array.isArray(selectedNode.keyFiles) ? selectedNode.keyFiles.filter(Boolean).slice(0, 4) : [];
      treeSelectedPreviewFilesEl.classList.toggle('hidden', files.length === 0);
      for (const f of files) {
        const chip = document.createElement('span');
        chip.className = 'tree-card-file-chip';
        chip.textContent = String(f);
        treeSelectedPreviewFilesEl.appendChild(chip);
      }
    }
  }

  function closeTreePopovers() {
    treeMoreMenuEl?.classList.add('hidden');
    btnTreeMore?.setAttribute('aria-expanded', 'false');
    treeNodeMoreMenuEl?.classList.add('hidden');
    btnTreeNodeMore?.setAttribute('aria-expanded', 'false');
  }

  function hideTreeHoverPopover() {
    treeHoverPopoverEl?.classList.add('hidden');
  }

  function showTreeHoverPopover(node, branchLabel, anchorX, anchorY) {
    if (!treeHoverPopoverEl || !node) return;
    const kindTag = TREE_KIND_BADGES[node.kind] || node.kind || '节点';
    if (treeHoverTitleEl) {
      treeHoverTitleEl.textContent = `${kindTag} · ${node.label || node.nodeId}`;
    }
    if (treeHoverMetaEl) {
      const agentTag =
        node.agent && (node.agent.label || node.agent.harness)
          ? ` · 🤖 ${node.agent.label || node.agent.harness}`
          : '';
      treeHoverMetaEl.textContent = `${branchLabel}${agentTag} · ${formatTreeClock(node.timestamp)}`;
    }
    if (treeHoverSummaryEl) {
      treeHoverSummaryEl.textContent =
        node.coreEventSummary ||
        node.note ||
        (node.kind === 'marker'
          ? '零暂停轻量书签节点（无独立磁盘快照）'
          : `记录于 seq #${node.seq}（${Array.isArray(node.sharedFolderSnapshots) ? node.sharedFolderSnapshots.length : 0} 个目录快照）`);
    }
    if (treeHoverEventsEl) {
      treeHoverEventsEl.textContent = '';
      const events = Array.isArray(node.coreEvents) ? node.coreEvents.filter(Boolean).slice(0, 3) : [];
      treeHoverEventsEl.classList.toggle('hidden', events.length === 0);
      for (const evText of events) {
        const li = document.createElement('li');
        li.textContent = String(evText);
        treeHoverEventsEl.appendChild(li);
      }
    }
    if (treeHoverFilesEl) {
      treeHoverFilesEl.textContent = '';
      const files = Array.isArray(node.keyFiles) ? node.keyFiles.filter(Boolean).slice(0, 3) : [];
      treeHoverFilesEl.classList.toggle('hidden', files.length === 0);
      for (const f of files) {
        const chip = document.createElement('span');
        chip.className = 'tree-card-file-chip';
        chip.textContent = String(f);
        treeHoverFilesEl.appendChild(chip);
      }
    }

    treeHoverPopoverEl.classList.remove('hidden');
    if (treeHoverPopoverEl.style) {
      const scrollLeft =
        treeGraphScrollEl && typeof treeGraphScrollEl.scrollLeft === 'number'
          ? treeGraphScrollEl.scrollLeft
          : 0;
      const scrollTop =
        treeGraphScrollEl && typeof treeGraphScrollEl.scrollTop === 'number'
          ? treeGraphScrollEl.scrollTop
          : 0;
      const wsW =
        treeWorkspaceEl && typeof treeWorkspaceEl.clientWidth === 'number' && treeWorkspaceEl.clientWidth > 0
          ? treeWorkspaceEl.clientWidth
          : 820;
      const wsH =
        treeWorkspaceEl && typeof treeWorkspaceEl.clientHeight === 'number' && treeWorkspaceEl.clientHeight > 0
          ? treeWorkspaceEl.clientHeight
          : 420;
      const scaledX = Math.round(anchorX * treeZoom);
      const scaledY = Math.round(anchorY * treeZoom);
      const scaledCardH = Math.round(148 * treeZoom);
      const rawLeft = scaledX - scrollLeft + 16;
      const rawTop = scaledY - scrollTop + scaledCardH + 14;
      const clampedLeft = Math.max(12, Math.min(Math.max(12, wsW - 304), rawLeft));
      const clampedTop = rawTop + 130 > wsH ? Math.max(10, scaledY - scrollTop - 122) : Math.max(10, rawTop);
      treeHoverPopoverEl.style.left = `${Math.round(clampedLeft)}px`;
      treeHoverPopoverEl.style.top = `${Math.round(clampedTop)}px`;
    }
  }

  function formatInlineDiffSummary(diff) {
    if (!diff || typeof diff !== 'object') return null;
    const folders = Array.isArray(diff.folders) ? diff.folders : [];
    const totalChanged = typeof diff.totalChanged === 'number' ? diff.totalChanged : 0;
    const unavailable = folders.filter((f) => f && f.unavailableReason);
    if (totalChanged === 0 && unavailable.length === 0) {
      return { text: '与当前桌面完全一致（0 文件改动）', tone: 'clean' };
    }
    const items = [];
    for (const folder of folders) {
      if (!folder || folder.unavailableReason) continue;
      for (const p of Array.isArray(folder.modified) ? folder.modified : []) {
        items.push(`~ ${p}`);
        if (items.length >= 4) break;
      }
      if (items.length < 4) {
        for (const p of Array.isArray(folder.added) ? folder.added : []) {
          items.push(`+ ${p}`);
          if (items.length >= 4) break;
        }
      }
      if (items.length < 4) {
        for (const p of Array.isArray(folder.deleted) ? folder.deleted : []) {
          items.push(`- ${p}`);
          if (items.length >= 4) break;
        }
      }
      if (items.length >= 4) break;
    }
    if (items.length > 0) {
      const more = totalChanged > items.length ? ` 等共 ${totalChanged} 处` : '';
      return {
        text: `与当前桌面差异：${items.join(' · ')}${more}`,
        tone: 'has-diff',
      };
    }
    if (unavailable.length > 0) {
      return {
        text: `部分目录暂不可对比：${unavailable.map((u) => `${u.mountName}(${u.unavailableReason})`).join('、')}`,
        tone: 'has-diff',
      };
    }
    return { text: `与当前桌面差异：共 ${totalChanged} 处文件变化`, tone: 'has-diff' };
  }

  function requestAutoDiffForNode(node, workspaceGen) {
    if (!node || typeof window.__batonpassGlass?.vmTreeCompareNodes !== 'function') return;
    const comparable =
      (node.kind === 'sealed' && Array.isArray(node.sharedFolderSnapshots) && node.sharedFolderSnapshots.length > 0) ||
      Boolean(node.fileBaseNodeId);
    if (!comparable) {
      treeDiffState = { nodeId: node.nodeId, gen: workspaceGen, loading: false, summary: null, error: null };
      return;
    }
    if (
      treeDiffState.nodeId === node.nodeId &&
      treeDiffState.gen === workspaceGen &&
      (treeDiffState.loading || treeDiffState.summary || treeDiffState.error)
    ) {
      return;
    }
    const reqId = ++treeDiffReqSeq;
    treeDiffState = { nodeId: node.nodeId, gen: workspaceGen, loading: true, summary: null, error: null };
    void window.__batonpassGlass
      .vmTreeCompareNodes(node.nodeId, 'live')
      .then((res) => {
        if (reqId !== treeDiffReqSeq) return;
        if (res && res.ok && res.diff) {
          treeDiffState = {
            nodeId: node.nodeId,
            gen: workspaceGen,
            loading: false,
            summary: res.diff,
            error: null,
          };
        } else {
          treeDiffState = {
            nodeId: node.nodeId,
            gen: workspaceGen,
            loading: false,
            summary: null,
            error: res?.error || '无法读取文件差异',
          };
        }
        if (latestVm && latestVm.processTreeOpen) {
          renderInlineProcessTree(latestVm);
        }
      })
      .catch((err) => {
        if (reqId !== treeDiffReqSeq) return;
        treeDiffState = {
          nodeId: node.nodeId,
          gen: workspaceGen,
          loading: false,
          summary: null,
          error: String(err),
        };
        if (latestVm && latestVm.processTreeOpen) {
          renderInlineProcessTree(latestVm);
        }
      });
  }

  function resolveInlineSelectedNode(pt) {
    const nodes = pt && Array.isArray(pt.nodes) ? pt.nodes : [];
    if (selectedTreeNodeId !== null) {
      const found = nodes.find((n) => n && n.nodeId === selectedTreeNodeId) || null;
      if (found) return { node: found, missingSelectedId: null };
      return { node: null, missingSelectedId: selectedTreeNodeId };
    }
    if (nodes.length === 0) return { node: null, missingSelectedId: null };
    const preferredId =
      (pt.positions && pt.positions.viewNodeId) ||
      (pt.positions && pt.positions.liveHeadNodeId) ||
      nodes[nodes.length - 1].nodeId;
    const found = nodes.find((n) => n && n.nodeId === preferredId) || nodes[nodes.length - 1];
    selectedTreeNodeId = found ? found.nodeId : null;
    return { node: found, missingSelectedId: null };
  }

  function selectInlineTreeNode(nodeId) {
    if (!nodeId) return;
    selectedTreeNodeId = nodeId;
    closeTreePopovers();
    if (latestVm && latestVm.processTreeOpen) {
      renderInlineProcessTree(latestVm);
    }
    if (typeof window.__batonpassGlass?.vmTreeSelectViewNode === 'function') {
      void window.__batonpassGlass.vmTreeSelectViewNode(nodeId).catch(() => {});
    }
  }

  function renderInlineProcessTree(vm) {
    if (!macosTreeStage) return;
    updateTreeLiveAnchorGeometry();

    const pt = vm && vm.processTree && typeof vm.processTree === 'object' ? vm.processTree : null;
    const branches = pt && Array.isArray(pt.branches) ? pt.branches.filter((b) => b && b.status !== 'archived') : [];
    const nodes = pt && Array.isArray(pt.nodes) ? pt.nodes : [];
    const pos = (pt && pt.positions) || {
      liveBranchId: 'br_main',
      liveHeadNodeId: null,
      workspaceGeneration: 1,
      controlOwner: vm?.humanTakeover ? 'Human' : (vm?.floorState || 'Agent'),
    };
    const branchById = new Map();
    branches.forEach((b) => branchById.set(b.branchId, b));
    const liveBranch = branchById.get(pos.liveBranchId) || branches[0] || { branchId: 'br_main', label: '主分支 (A)' };

    const vst = vm?.state || 'stopped';
    const isRunningOrPaused = vst === 'running' || vst === 'paused';
    const isDockedLive = Boolean(vm?.docked) && isRunningOrPaused;
    const ownerKey = vm?.humanTakeover ? 'Human' : (pos.controlOwner || vm?.floorState || 'Agent');

    // 1. Right-top compact live VM card anchor + sleek footer bar
    if (treeLiveFrameEl) {
      treeLiveFrameEl.classList.toggle('live-active', isDockedLive);
    }
    if (treeLivePlaceholderEl) {
      treeLivePlaceholderEl.textContent = isDockedLive
        ? ''
        : isRunningOrPaused
          ? '虚拟机在独立窗口运行'
          : '隔离 macOS 未运行';
    }
    if (treeLiveStatusTextEl) {
      const liveAct = vm?.liveAction;
      const phaseSuffix =
        liveAct && liveAct.phase && liveAct.phase !== 'idle'
          ? ` · ${LIVE_PHASE_LABELS[liveAct.phase] || liveAct.phase}`
          : '';
      treeLiveStatusTextEl.textContent = `⚡ 当前：${liveBranch.label} · ${TREE_OWNER_LABELS[ownerKey] || ownerKey}${phaseSuffix}`;
    }
    if (btnTreeTakeover) {
      btnTreeTakeover.disabled = treeActionBusy || !isRunningOrPaused || Boolean(vm?.humanTakeover);
    }
    if (btnTreeReturnDesktop) {
      btnTreeReturnDesktop.disabled = treeActionBusy;
    }

    // 2. Recovery banner & top subbar
    const hasRecovery = Boolean(vm?.recoveryRequired);
    if (treeRecoveryBannerEl) {
      treeRecoveryBannerEl.classList.toggle('hidden', !hasRecovery);
      if (hasRecovery && treeRecoveryTextEl) {
        treeRecoveryTextEl.textContent =
          vm?.recoveryReason || '检测到未完成或补偿失败的工作区恢复事务，已锁定切支与 Agent 写入。';
      }
      if (btnTreeAckRecovery) btnTreeAckRecovery.disabled = treeActionBusy;
    }
    if (treeSummaryPillEl) {
      treeSummaryPillEl.textContent = `${nodes.length} 节点 · ${Math.max(1, branches.length)} 分支`;
    }
    if (treeRelayPillEl) {
      const openRelays = typeof vm?.openRelayCount === 'number' && vm.openRelayCount > 0 ? Math.floor(vm.openRelayCount) : 0;
      const claimedRelays =
        typeof vm?.claimedRelayCount === 'number' && vm.claimedRelayCount > 0 ? Math.floor(vm.claimedRelayCount) : 0;
      const hasRelays = openRelays + claimedRelays > 0;
      treeRelayPillEl.classList.toggle('hidden', !hasRelays);
      if (hasRelays) {
        treeRelayPillEl.textContent =
          claimedRelays > 0 && openRelays > 0
            ? `🤝 ${openRelays} 待接 · ${claimedRelays} 进行中`
            : openRelays > 0
              ? `🤝 ${openRelays} 交棒`
              : `🤝 ${claimedRelays} 接棒中`;
      }
    }
    if (btnTreeMarkHere) btnTreeMarkHere.disabled = treeActionBusy;
    if (btnTreeSaveCp) btnTreeSaveCp.disabled = treeActionBusy || !isRunningOrPaused || hasRecovery;
    if (btnTreeToggleThumbs) {
      const thumbsOn = vm?.treeThumbnailsEnabled !== false;
      btnTreeToggleThumbs.textContent = thumbsOn
        ? '🖼 节点桌面缩略图：已开'
        : '🖼 节点桌面缩略图：已关';
      btnTreeToggleThumbs.disabled = treeActionBusy;
    }
    if (btnTreeToggleRec) {
      const recStatus = vm?.trajectoryRecordingStatus || (vm?.trajectoryRecordingEnabled ? 'on' : 'off');
      btnTreeToggleRec.textContent =
        recStatus === 'on'
          ? '⏺ 录制中（点击停录）'
          : recStatus === 'pending_stop'
            ? '⏳ 停录确认中…'
            : recStatus === 'unknown'
              ? '⚠️ 录制状态未确认'
              : '⏸ 录制已关（点击开启）';
      btnTreeToggleRec.disabled = treeActionBusy || recStatus === 'pending_stop';
    }
    if (btnTreeExportJsonl) {
      btnTreeExportJsonl.disabled = treeActionBusy || (nodes.length === 0 && !(vm?.timelineStepCount > 0));
    }

    // 3. Resolve selected node (preserving Stage 5A/5B stale-selection invariant)
    const { node: selectedNode, missingSelectedId } = resolveInlineSelectedNode(pt);

    // 4. Render Card-Based Branching SVG Tree Graph
    if (treeSvgEl && treeCardsLayerEl && treeGraphCanvasEl) {
      treeSvgEl.textContent = '';
      treeCardsLayerEl.textContent = '';

      const laneIndexByBranch = new Map();
      branches.forEach((b, idx) => laneIndexByBranch.set(b.branchId, idx));
      const laneHeight = 168;
      const laneOffsetY = 12;
      const cardW = 196;
      const cardH = 148;
      const colStepX = 228;
      const startX = 136;

      const colByNodeId = new Map();
      let globalCol = 0;
      for (const n of nodes) {
        let col = globalCol;
        if (n.parentNodeId && colByNodeId.has(n.parentNodeId)) {
          col = Math.max(col, colByNodeId.get(n.parentNodeId) + 1);
        }
        colByNodeId.set(n.nodeId, col);
        globalCol = Math.max(globalCol + 1, col + 1);
      }

      const coordById = new Map();
      let maxRightX = startX + cardW + 48;

      branches.forEach((branch, laneIdx) => {
        const y = laneOffsetY + laneIdx * laneHeight;
        const color = BRANCH_COLORS[laneIdx % BRANCH_COLORS.length];
        const laneChip = document.createElement('div');
        laneChip.className = 'tree-lane-chip';
        if (laneChip.style) {
          laneChip.style.top = `${y + 44}px`;
          laneChip.style.borderLeftWidth = '3px';
          laneChip.style.borderLeftColor = color;
        }
        const nameEl = document.createElement('span');
        nameEl.className = 'tree-lane-name';
        nameEl.textContent = branch.label;
        const stateEl = document.createElement('span');
        stateEl.className = 'tree-lane-state';
        stateEl.textContent =
          branch.branchId === pos.liveBranchId
            ? '⚡ 当前活分支'
            : TREE_BRANCH_STATUS_LABELS[branch.status] || branch.status;
        laneChip.append(nameEl, stateEl);
        treeCardsLayerEl.appendChild(laneChip);
      });

      for (const n of nodes) {
        const laneIdx = laneIndexByBranch.has(n.branchId) ? laneIndexByBranch.get(n.branchId) : 0;
        const col = colByNodeId.get(n.nodeId) || 0;
        const x = startX + col * colStepX;
        const y = laneOffsetY + laneIdx * laneHeight;
        coordById.set(n.nodeId, { x, y, laneIdx });
        if (x + cardW + 48 > maxRightX) maxRightX = x + cardW + 48;
      }

      // Draw smooth SVG cubic Bezier branch curves
      for (const n of nodes) {
        if (!n.parentNodeId) continue;
        const from = coordById.get(n.parentNodeId);
        const to = coordById.get(n.nodeId);
        if (!from || !to) continue;
        const x1 = from.x + cardW;
        const y1 = from.y + Math.round(cardH / 2);
        const x2 = to.x;
        const y2 = to.y + Math.round(cardH / 2);
        const midX = Math.round((x1 + x2) / 2);
        const edge = createSvgEl('path');
        edge.setAttribute('d', `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`);
        const isFork = from.laneIdx !== to.laneIdx;
        edge.setAttribute('class', 'tree-edge' + (isFork ? ' fork' : ''));
        edge.setAttribute('stroke', BRANCH_COLORS[to.laneIdx % BRANCH_COLORS.length]);
        treeSvgEl.appendChild(edge);
      }

      if (nodes.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'tree-empty-hint';
        empty.textContent = '尚无过程树节点 — 点击「📍 标在这里」或「⋯ 更多 → 📸 手动保存节点」即可记录首个里程碑卡片';
        treeCardsLayerEl.appendChild(empty);
      }

      // Render true 16:10 miniature desktop thumbnail cards (196×148: 108px full-bleed preview + 40px body)
      for (const n of nodes) {
        const coord = coordById.get(n.nodeId);
        if (!coord) continue;
        const branch = branchById.get(n.branchId);
        const branchLabel = branch ? branch.label : n.branchId;
        const laneColor = BRANCH_COLORS[coord.laneIdx % BRANCH_COLORS.length];
        const isSelected = Boolean(selectedNode && selectedNode.nodeId === n.nodeId);
        const isLiveHead = pos.liveHeadNodeId === n.nodeId;

        const card = document.createElement('button');
        card.type = 'button';
        card.className =
          'tree-node-card' +
          (isSelected ? ' selected' : '') +
          (isLiveHead ? ' is-live-head' : '') +
          (n.rejected ? ' is-rejected' : '');
        card.dataset.nodeId = n.nodeId;
        card.dataset.branchId = n.branchId;
        card.dataset.kind = n.kind || 'sealed';
        if (card.style) {
          card.style.left = `${coord.x}px`;
          card.style.top = `${coord.y}px`;
        }

        // Top 108px: full-bleed 16:10 desktop screenshot thumbnail OR clean centered placeholder (no text/files clutter!)
        const preview = document.createElement('div');
        preview.className = 'tree-card-preview';
        const validThumb = hasValidNodeThumbnail(n);
        if (validThumb) {
          const img = document.createElement('img');
          img.className = 'tree-card-thumb';
          img.alt = n.label || n.nodeId;
          img.src = `data:image/jpeg;base64,${n.thumbnailBase64}`;
          preview.appendChild(img);
        } else {
          const ph = document.createElement('div');
          ph.className = 'tree-card-placeholder';
          ph.textContent = n.privacyRedacted ? '🔒 敏感画面已隐藏' : '🖥 历史节点';
          preview.appendChild(ph);
        }

        const cornerTl = document.createElement('span');
        cornerTl.className = 'tree-card-corner-tl' + (isLiveHead ? ' live' : '');
        const flagStr = `${n.starred ? '⭐' : ''}${n.rejected ? '🚫' : ''}`;
        if (isLiveHead) {
          const dot = document.createElement('span');
          dot.className = 'tree-live-dot';
          const lbl = document.createElement('span');
          lbl.textContent = flagStr ? `当前 ${flagStr}` : '当前';
          cornerTl.append(dot, lbl);
        } else {
          const icon = TREE_KIND_ICONS[n.kind] || '📦';
          cornerTl.textContent = flagStr ? `${icon} ${flagStr}` : icon;
        }
        const cornerTr = document.createElement('span');
        cornerTr.className = 'tree-card-corner-tr';
        cornerTr.textContent = formatTreeShortTime(n.timestamp);
        preview.append(cornerTl, cornerTr);

        // Bottom 40px: 2px branch accent bar + 1-line title + #seq · branch
        const body = document.createElement('div');
        body.className = 'tree-card-body';
        if (body.style) {
          body.style.borderTop = `2px solid ${laneColor}`;
        }
        const titleEl = document.createElement('div');
        titleEl.className = 'tree-card-title';
        titleEl.textContent = n.label || n.nodeId;
        const foot = document.createElement('div');
        foot.className = 'tree-card-foot';
        foot.textContent = `#${n.seq} · ${branchLabel}`;
        body.append(titleEl, foot);
        card.append(preview, body);

        card.addEventListener('click', () => {
          selectInlineTreeNode(n.nodeId);
        });
        card.addEventListener('mouseenter', () => {
          showTreeHoverPopover(n, branchLabel, coord.x, coord.y);
        });
        card.addEventListener('focus', () => {
          showTreeHoverPopover(n, branchLabel, coord.x, coord.y);
        });
        card.addEventListener('mouseleave', hideTreeHoverPopover);
        card.addEventListener('blur', hideTreeHoverPopover);

        treeCardsLayerEl.appendChild(card);
      }

      const totalH = Math.max(200, laneOffsetY * 2 + Math.max(1, branches.length) * laneHeight);
      treeRawCanvasW = maxRightX;
      treeRawCanvasH = totalH;
      treeSvgEl.setAttribute('width', String(maxRightX));
      treeSvgEl.setAttribute('height', String(totalH));
      if (treeGraphCanvasEl.style) {
        treeGraphCanvasEl.style.width = `${maxRightX}px`;
        treeGraphCanvasEl.style.height = `${totalH}px`;
      }
      applyTreeZoomVisual();
    }

    // 5. Right-column Selected Node Large 16:10 Comparison Card + Minimalist Bottom Action Bar
    if (!selectedNode) {
      const isStale = Boolean(missingSelectedId);
      renderTreeSelectedPreview(null, liveBranch.label, false, isStale);
      treePrimarySpec = isStale
        ? { kind: 'disabled', nodeId: null, branchId: null }
        : { kind: 'return', nodeId: null, branchId: null };
      if (treeActionStatusEl) {
        treeActionStatusEl.textContent = isStale
          ? '⚠️ 原选中的历史卡片已过期或不可用，请重新点击上方有效卡片'
          : `虚拟机正在「${liveBranch.label}」运行 — 点击任意卡片查看差异或分叉切换`;
      }
      if (treeActionDiffEl) {
        treeActionDiffEl.className = 'tree-action-diff';
        treeActionDiffEl.textContent = isStale
          ? '为防止误切换已锁定操作按钮'
          : '可点上方「📍 标在这里」零暂停留书签，或「⋯ 更多 → 📸 手动保存节点」';
      }
      treeAiInputEl?.classList.add('hidden');
      btnTreeNodeMore?.classList.add('hidden');
      if (btnTreePrimaryAction) {
        btnTreePrimaryAction.className = 'tree-primary-btn neutral-mode';
        btnTreePrimaryAction.textContent = isStale ? '⚠️ 请重新选择卡片' : '⤢ 返回桌面继续工作';
        btnTreePrimaryAction.disabled = treeActionBusy || isStale;
      }
      return;
    }

    const selBranch = branchById.get(selectedNode.branchId);
    const selBranchLabel = selBranch ? selBranch.label : selectedNode.branchId;
    const isLiveHead = selectedNode.nodeId === pos.liveHeadNodeId;
    renderTreeSelectedPreview(selectedNode, selBranchLabel, isLiveHead, false);
    const isSameLiveBranch = selectedNode.branchId === pos.liveBranchId;
    const isTargetBranchTip = Boolean(selBranch && selBranch.headNodeId === selectedNode.nodeId);
    const isSealed =
      selectedNode.kind === 'sealed' &&
      Array.isArray(selectedNode.sharedFolderSnapshots) &&
      selectedNode.sharedFolderSnapshots.length > 0;
    const baseNode = selectedNode.fileBaseNodeId
      ? nodes.find((n) => n && n.nodeId === selectedNode.fileBaseNodeId) || null
      : null;

    // Trigger silent background diff whenever a card is selected
    const gen = typeof pos.workspaceGeneration === 'number' ? pos.workspaceGeneration : 1;
    if (!isLiveHead) {
      requestAutoDiffForNode(selectedNode, gen);
    }

    // Update node secondary menu (Star / Reject)
    if (btnTreeNodeMore) {
      btnTreeNodeMore.classList.remove('hidden');
      btnTreeNodeMore.disabled = treeActionBusy;
    }
    if (btnTreeNodeStar) {
      btnTreeNodeStar.textContent = selectedNode.starred ? '★ 取消星标' : '⭐ 星标保活';
    }
    if (btnTreeNodeReject) {
      btnTreeNodeReject.textContent = selectedNode.rejected ? '🚫 取消否决' : '🚫 标记否决';
    }

    // Diff display line
    if (treeActionDiffEl) {
      treeActionDiffEl.className = 'tree-action-diff';
      if (isLiveHead) {
        treeActionDiffEl.classList.add('clean');
        treeActionDiffEl.textContent = selectedNode.coreEventSummary || '当前桌面正处于此节点位置';
      } else if (!isSealed && !baseNode) {
        treeActionDiffEl.textContent = '该节点尚未关联已封存的文件快照，无法计算与桌面的文件差异';
      } else if (treeDiffState.nodeId === selectedNode.nodeId && treeDiffState.loading) {
        treeActionDiffEl.textContent = '正在比对与当前桌面的文件差异…';
      } else if (treeDiffState.nodeId === selectedNode.nodeId && treeDiffState.summary) {
        const formatted = formatInlineDiffSummary(treeDiffState.summary);
        if (formatted) {
          treeActionDiffEl.classList.add(formatted.tone);
          treeActionDiffEl.textContent = formatted.text;
        }
      } else if (treeDiffState.nodeId === selectedNode.nodeId && treeDiffState.error) {
        treeActionDiffEl.textContent = `差异比对提示：${treeDiffState.error}`;
      } else {
        treeActionDiffEl.textContent = selectedNode.coreEventSummary || '正在准备差异摘要…';
      }
    }

    // Determine the SINGLE clearest primary action
    if (isLiveHead) {
      treePrimarySpec = { kind: 'return', nodeId: selectedNode.nodeId, branchId: selectedNode.branchId };
      if (treeActionStatusEl) {
        treeActionStatusEl.textContent = `当前正在查看「${liveBranch.label}」最新位置：${selectedNode.label}`;
      }
      treeAiInputEl?.classList.add('hidden');
      if (btnTreePrimaryAction) {
        btnTreePrimaryAction.className = 'tree-primary-btn neutral-mode';
        btnTreePrimaryAction.textContent = '⤢ 返回桌面继续工作';
        btnTreePrimaryAction.disabled = treeActionBusy;
      }
    } else if (!isSealed) {
      const canJump = Boolean(baseNode && baseNode.nodeId !== selectedNode.nodeId);
      treePrimarySpec = canJump
        ? { kind: 'jump_base', nodeId: baseNode.nodeId, branchId: baseNode.branchId }
        : { kind: 'disabled', nodeId: null, branchId: null };
      if (treeActionStatusEl) {
        treeActionStatusEl.textContent =
          selectedNode.kind === 'marker'
            ? `「${selectedNode.label}」是零暂停轻量书签（无独立文件快照），虚拟机仍在「${liveBranch.label}」`
            : `「${selectedNode.label}」为部分节点（快照不完整），虚拟机仍在「${liveBranch.label}」`;
      }
      treeAiInputEl?.classList.add('hidden');
      if (btnTreePrimaryAction) {
        btnTreePrimaryAction.className = 'tree-primary-btn neutral-mode';
        btnTreePrimaryAction.textContent = canJump ? '↪ 跳到最近可分叉节点' : '暂无可分叉基线节点';
        btnTreePrimaryAction.disabled = treeActionBusy || !canJump;
      }
    } else if (isSameLiveBranch || !isTargetBranchTip) {
      // Any non-tip historical node (on live branch or another branch) -> Fork new branch & switch cleanly
      // so the original branch tip is preserved and the new child's parentNodeId strictly points to this node (Codex P1-1)
      treePrimarySpec = {
        kind: 'fork_and_switch',
        nodeId: selectedNode.nodeId,
        branchId: selectedNode.branchId,
      };
      if (treeActionStatusEl) {
        treeActionStatusEl.textContent = isSameLiveBranch
          ? `正在预览历史版本「${selectedNode.label}」，虚拟机仍在「${liveBranch.label}」`
          : `正在预览「${selBranchLabel}」历史节点「${selectedNode.label}」（非末端将开新分支以保留原末端）`;
      }
      treeAiInputEl?.classList.remove('hidden');
      if (btnTreePrimaryAction) {
        btnTreePrimaryAction.className = 'tree-primary-btn';
        btnTreePrimaryAction.textContent = '🌿 从这里开新分支继续做';
        btnTreePrimaryAction.disabled = treeActionBusy || hasRecovery;
      }
    } else {
      // Tip sealed node on another saved/draft branch -> Switch cleanly onto that branch!
      treePrimarySpec = {
        kind: 'switch_branch',
        nodeId: selectedNode.nodeId,
        branchId: selectedNode.branchId,
      };
      if (treeActionStatusEl) {
        treeActionStatusEl.textContent = `正在预览「${selBranchLabel} · ${selectedNode.label}」，虚拟机仍在「${liveBranch.label}」`;
      }
      treeAiInputEl?.classList.remove('hidden');
      if (btnTreePrimaryAction) {
        btnTreePrimaryAction.className = 'tree-primary-btn switch-mode';
        btnTreePrimaryAction.textContent = '▶ 切到这一支继续做';
        btnTreePrimaryAction.disabled = treeActionBusy || hasRecovery;
      }
    }
  }

  const VM_STATUS_LABELS = {
    not_installed: '○ 未部署',
    downloading: '⬇ 下载镜像中…',
    installing: '⚙ 安装中…',
    stopped: '⏹ 已关机',
    starting: '⟳ 启动中…',
    running: '● macOS 运行中',
    paused: '⏸ 已冻结',
    suspending: '💤 挂起中…',
    suspended: '💤 已挂起',
    error: '⚠ 异常',
  };

  function fmtGiB(bytes) {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '';
    return `${Math.round(bytes / (1024 ** 3))} GB`;
  }

  const LIVE_PHASE_LABELS = {
    preview: '◎ 预览 · 可打断',
    dispatched: '⚡ 已派发',
    observed: '✓ 已观测',
    interrupted: '✋ 已打断',
    unknown: '? 阶段未知',
  };

  function buildMacosGuideText(vm) {
    if (treeToastText) return treeToastText;
    if (!vm) return '隔离 macOS 虚拟桌面 — 点击按钮一键部署或管理共享文件夹';
    if (vm.processTreeOpen) {
      return '🌳 协作过程树视图 — 右上角为实时桌面卡片（点击卡片或按 Esc 随时返回桌面）；切换分支自动保留原进度';
    }
    if (vm.hasActiveHold) {
      return '⛔ 虚拟 macOS 高危操作已被聚光灯气闸拦截 — 请核对审批卡，点【批准】/【拒绝】或【✋ 我来操作】接管';
    }
    if (vm.recoveryRequired) {
      return '⛔ 检测到未完成或补偿失败的工作区恢复事务，已锁定 Agent 写入 — 点击【⛔ 需恢复核对】打开时间轴人工核对后解锁';
    }
    if (vm.pendingRewind && vm.pendingRewind.targetLabel) {
      const instr = vm.pendingRewind.instruction ? `（新思路：${vm.pendingRewind.instruction}）` : '';
      return `🕒 已倒带至「${vm.pendingRewind.targetLabel}」${instr} — 已锁住 Agent 写入，等待 AI 确认 ackRewindId 后换思路继续`;
    }
    if (vm.handoffNotice) {
      return vm.handoffNotice;
    }
    if (vm.humanTakeover && (vm.state === 'running' || vm.state === 'paused')) {
      return '已由你接管隔离 macOS（MCP 观察已隐私致盲）— 键鼠与系统快捷键直通虚拟 macOS；改完点右上角【交还】同步给 Agent 并还回焦点';
    }
    if (vm.state === 'running' && vm.spatialTool === 'steer') {
      return '🎯 空间指引画框中 — 在画面拖拽圈选目标并写一句指引（松手输入，Esc 取消）';
    }
    if (vm.state === 'running' && vm.spatialTool === 'allowFence') {
      return '🚧 允许工作区画框中 — 在画面拖拽框选绿区，Agent 指针将被物理限定在绿区内';
    }
    if (vm.state === 'running' && vm.spatialTool === 'denyFence') {
      return '⛔ 禁触区画框中 — 在画面拖拽框选红区，AF_VSOCK 发送前物理阻断任何越界操作';
    }
    if (vm.hoverBrake && vm.state === 'running') {
      return '⏸ 悬停软刹车已触发 — Agent 暂时礼让，移开鼠标即自动继续，直接点击画面立即接管';
    }
    if (vm.coEditBadge && vm.state === 'running') {
      return `${vm.coEditBadge} — 宿主机正在编辑共享文件，Agent 写入时将自动避让防覆盖`;
    }
    if (vm.floorState === 'Reconciling' && vm.state === 'running') {
      return '已交还并生成人类改动摘要 — 等待外部 MCP Agent 调用 vm.floor.ack_delta 确认后恢复写入…';
    }
    if (vm.liveAction && vm.liveAction.phase && vm.liveAction.phase !== 'idle' && vm.state === 'running') {
      const phaseTag = LIVE_PHASE_LABELS[vm.liveAction.phase] || vm.liveAction.phase;
      const lbl = vm.liveAction.label || '执行中';
      return vm.liveAction.phase === 'preview'
        ? `${phaseTag} · ${lbl} — 点击画面随时可拦截接管，或点右侧「📍 标在这里」零暂停留书签`
        : `${phaseTag} · ${lbl} — 随时可点击画面接管，或点右侧「📍 标在这里」留书签`;
    }
    if (vm.agentActionText && vm.state === 'running') {
      return `Agent · ${vm.agentActionText} — 随时直接点击画面即可接管，或按 ⌥+拖拽圈选指引`;
    }
    if (vm.state === 'running' && vm.docked) {
      return vm.guestConnected
        ? 'Agent 正在虚拟 macOS 协作（不抢宿主机焦点）— 随时直接点击画面即可接管，或按 ⌥+拖拽圈选指引'
        : '隔离 macOS 后台运行中（不抢宿主机焦点）— 随时直接点击画面即可接管，或点【⚪ 安装 Guest Agent】开启 MCP 操控';
    }
    if (vm.state === 'paused') {
      return '隔离 macOS 已冻结（0 CPU 占用）— 点【接管】手动接管，或点【交还】自动恢复 Agent 运行';
    }
    if (vm.state === 'running' && !vm.docked) {
      return '隔离 macOS 正在独立窗口中运行 — 点击【↙ 贴回主窗】随时回到主玻璃窗标签页';
    }
    if (vm.state === 'suspended') {
      return '隔离 macOS 已挂起至磁盘（释放全部内存）— 点击【⚡ 秒级恢复挂起现场】立即恢复';
    }
    if (vm.state === 'stopped') {
      return '隔离 macOS 已关机 — 点击【▶ 启动隔离 macOS】直接在此标签页内开机，或点【⚙️ 设置】打 APFS 干净母盘';
    }
    return '隔离 macOS 硬件级沙箱 — 仅你授权的单个工作文件夹可见，高危命令走可信审批卡';
  }

  function renderMacosSurface(vm, isMacosActive) {
    latestVm = vm || null;
    const hasVm = Boolean(vm && typeof vm === 'object');
    if (tabMacos) {
      tabMacos.classList.toggle('hidden', !hasVm);
      tabMacos.classList.toggle('active', isMacosActive);
      tabMacos.setAttribute('aria-selected', isMacosActive ? 'true' : 'false');
      const changed = hasVm && typeof vm.folderChangedCount === 'number' && vm.folderChangedCount > 0
        ? Math.floor(vm.folderChangedCount)
        : 0;
      tabMacos.classList.toggle('has-changes', changed > 0);
      if (tabMacosDot) tabMacosDot.dataset.vmState = hasVm ? (vm.state || 'stopped') : 'stopped';
      if (tabMacosLabel) {
        tabMacosLabel.textContent = changed > 0 ? `🖥 macOS · ${changed}` : '🖥 macOS';
      }
      tabMacos.title = changed > 0
        ? `切换到隔离 macOS 标签页（共享文件夹有 ${changed} 处改动）`
        : '切换到隔离 macOS 虚拟桌面标签页';
    }

    webToolbar?.classList.toggle('hidden', isMacosActive);
    macosToolbar?.classList.toggle('hidden', !isMacosActive);

    if (!isMacosActive || !hasVm) {
      macosStage?.classList.add('hidden');
      macosTreeStage?.classList.add('hidden');
      hideTreeHoverPopover();
      closeTreePopovers();
      macosGuideActions?.classList.add('hidden');
      macosLivePhaseChip?.classList.add('hidden');
      return;
    }

    const vst = vm.state || 'not_installed';
    const isRunningOrPaused = vst === 'running' || vst === 'paused';
    const isTreeOpen = Boolean(vm.processTreeOpen);
    const isHuman = Boolean(vm.humanTakeover) && isRunningOrPaused;
    const isReconciling = !isHuman && vm.floorState === 'Reconciling' && vst === 'running';
    const hasVmHold = Boolean(vm.hasActiveHold);
    const guestConnected = Boolean(vm.guestConnected) && isRunningOrPaused;
    const guestPerms = vm.guestPermissions || { accessibility: false, screenRecording: false };
    const guestPermsReady = Boolean(guestPerms.accessibility && guestPerms.screenRecording);
    const isDockedLive = Boolean(vm.docked) && isRunningOrPaused;
    const changed = typeof vm.folderChangedCount === 'number' && vm.folderChangedCount > 0
      ? Math.floor(vm.folderChangedCount)
      : 0;

    if (btnMacosProcessTree) {
      btnMacosProcessTree.classList.toggle('active', isTreeOpen);
      btnMacosProcessTree.setAttribute('aria-pressed', isTreeOpen ? 'true' : 'false');
      btnMacosProcessTree.textContent = isTreeOpen ? '← 返回桌面' : '🌳 过程树';
    }

    if (macosGuideActions) {
      macosGuideActions.classList.toggle('hidden', !isRunningOrPaused);
    }
    if (macosMicPill) {
      const showMic = isRunningOrPaused && vm.microphoneEnabled === true;
      macosMicPill.classList.toggle('hidden', !showMic);
      if (showMic) {
        const permDenied = vm.micPermission === 'denied' || vm.micPermission === 'restricted';
        macosMicPill.classList.toggle('perm-warn', permDenied);
        macosMicPill.textContent = permDenied ? '🎙 麦克风未授权' : '🎙 麦克风已开';
        macosMicPill.title = permDenied
          ? '虚拟麦克风已开启但宿主机未授麦克风权限 — 请在「系统设置 → 隐私与安全性 → 麦克风」勾选 BatonPass'
          : '隔离 macOS 虚拟麦克风已开启（可在 ⋯ 菜单或设置中关闭）';
      }
    }
    if (btnGuideActiveAsk) {
      const pendingAsks =
        typeof vm.pendingAskCount === 'number' && vm.pendingAskCount > 0
          ? Math.floor(vm.pendingAskCount)
          : 0;
      const showAsk = isRunningOrPaused && pendingAsks > 0;
      btnGuideActiveAsk.classList.toggle('hidden', !showAsk);
      if (showAsk) {
        const activeAsk = vm.activeAskSummary || null;
        const isNeedHuman = activeAsk && activeAsk.kind === 'need_human';
        btnGuideActiveAsk.textContent = isNeedHuman
          ? `🙋 需协助 (${pendingAsks})`
          : `💬 待回复 (${pendingAsks})`;
        const who = activeAsk && activeAsk.agentLabel ? `[${activeAsk.agentLabel}] ` : '';
        const q = activeAsk && activeAsk.question ? activeAsk.question : '等待你的选择或协助';
        btnGuideActiveAsk.title = `${who}${q} — 点击聚焦右上角提问卡片`;
      }
    }
    if (macosRelayPill) {
      const openRelays =
        typeof vm.openRelayCount === 'number' && vm.openRelayCount > 0 ? Math.floor(vm.openRelayCount) : 0;
      const claimedRelays =
        typeof vm.claimedRelayCount === 'number' && vm.claimedRelayCount > 0
          ? Math.floor(vm.claimedRelayCount)
          : 0;
      const showRelays = isRunningOrPaused && openRelays + claimedRelays > 0;
      macosRelayPill.classList.toggle('hidden', !showRelays);
      if (showRelays) {
        macosRelayPill.textContent =
          claimedRelays > 0 && openRelays > 0
            ? `🤝 ${openRelays} 待接 · ${claimedRelays} 接棒中`
            : openRelays > 0
              ? `🤝 ${openRelays} 交棒`
              : `🤝 ${claimedRelays} 接棒中`;
      }
    }
    if (btnGuideProcessTree) {
      const nodeCount =
        typeof vm.processTreeNodeCount === 'number' && vm.processTreeNodeCount > 0
          ? Math.floor(vm.processTreeNodeCount)
          : 0;
      const hasCandidate = Boolean(vm.hasCandidateDraft);
      btnGuideProcessTree.classList.toggle('has-candidate', hasCandidate && !isTreeOpen);
      btnGuideProcessTree.textContent = isTreeOpen
        ? '← 返回桌面'
        : hasCandidate
          ? '🌳 过程树 · 🌿草稿'
          : nodeCount > 0
            ? `🌳 过程树 (${nodeCount})`
            : '🌳 过程树';
    }
    if (macosLivePhaseChip) {
      const liveAct = vm.liveAction && typeof vm.liveAction === 'object' ? vm.liveAction : null;
      const showPhase =
        isRunningOrPaused &&
        Boolean(liveAct && typeof liveAct.phase === 'string' && liveAct.phase !== 'idle');
      macosLivePhaseChip.classList.toggle('hidden', !showPhase);
      if (showPhase && liveAct) {
        macosLivePhaseChip.dataset.phase = liveAct.phase;
        const liveAgentTag =
          liveAct.agent && (liveAct.agent.label || liveAct.agent.harness)
            ? `[${liveAct.agent.label || liveAct.agent.harness}] `
            : '';
        macosLivePhaseChip.textContent = LIVE_PHASE_LABELS[liveAct.phase] || liveAct.phase;
        macosLivePhaseChip.title = `${liveAgentTag}${LIVE_PHASE_LABELS[liveAct.phase] || liveAct.phase}：${liveAct.label || ''}`;
      }
    }

    // Unify glass glowing frame border with Web tab semantics: cyan (Agent) / warm amber (Human) / violet (Reconciling) / orange (Paused/Hold) (#164/#181)
    document.body.dataset.state = isHuman ? 'Human' : (isReconciling ? 'Reconciling' : (vst === 'paused' ? 'Paused' : 'Agent'));
    document.body.dataset.hold = hasVmHold ? 'true' : 'false';

    if (macosStatusPill) {
      if (hasVmHold) {
        macosStatusPill.dataset.vmState = 'hold';
        macosStatusPill.textContent = '⛨ HOLD · 待审批';
      } else if (vst === 'running') {
        macosStatusPill.dataset.vmState = isHuman ? 'human' : (isReconciling ? 'reconciling' : 'running');
        macosStatusPill.textContent = isHuman ? '○ YOU' : (isReconciling ? '⟳ SYNCING' : '● AGENT');
      } else if (vst === 'paused') {
        macosStatusPill.dataset.vmState = isHuman ? 'human' : 'paused';
        macosStatusPill.textContent = isHuman ? '○ YOU · 已冻结' : '⏸ PAUSED';
      } else {
        macosStatusPill.dataset.vmState = vst;
        macosStatusPill.textContent = VM_STATUS_LABELS[vst] || vst;
      }
    }
    if (btnMacosGuestAgent) {
      // On-demand micro-chip (#249): hide when healthy & MCP ready; show only when disconnected or missing TCC permissions
      const showGuestAlert = isRunningOrPaused && !(guestConnected && guestPermsReady);
      btnMacosGuestAgent.classList.toggle('hidden', !showGuestAlert);
      if (guestConnected && guestPermsReady) {
        btnMacosGuestAgent.dataset.guestState = 'ready';
        btnMacosGuestAgent.textContent = '🟢 MCP 就绪';
        btnMacosGuestAgent.title = 'Guest Agent 已通过 AF_VSOCK 52910 连接，辅助功能与录屏权限均已就绪';
      } else if (guestConnected) {
        const missing = [];
        if (!guestPerms.accessibility) missing.push('辅助功能');
        if (!guestPerms.screenRecording) missing.push('录屏');
        btnMacosGuestAgent.dataset.guestState = 'warn';
        btnMacosGuestAgent.textContent = `🟡 缺${missing.join('/')}`;
        btnMacosGuestAgent.title = `Guest Agent 已连接，但缺少「${missing.join('、')}」权限 — 点击查看授权步骤`;
      } else {
        btnMacosGuestAgent.dataset.guestState = 'disconnected';
        btnMacosGuestAgent.textContent = '⚪ 安装 Guest Agent';
        btnMacosGuestAgent.title = '点击查看 2 步中文指引：在虚拟 macOS 打开 My Shared Files → BatonPass Tools 双击安装';
      }
    }
    const spatialTool = vm.spatialTool || 'none';
    const fenceCount =
      typeof vm.spatialFenceCount === 'number' && vm.spatialFenceCount > 0
        ? Math.floor(vm.spatialFenceCount)
        : 0;
    const directiveCount =
      typeof vm.spatialDirectiveCount === 'number' && vm.spatialDirectiveCount > 0
        ? Math.floor(vm.spatialDirectiveCount)
        : 0;
    const pendingDirectiveCount =
      typeof vm.pendingDirectiveCount === 'number' && vm.pendingDirectiveCount > 0
        ? Math.floor(vm.pendingDirectiveCount)
        : 0;
    const totalSpatialCount = fenceCount + directiveCount;
    const showSpatialTools = vst === 'running' && !isTreeOpen;
    if (btnMacosSpatialSteer) {
      btnMacosSpatialSteer.classList.toggle('hidden', !showSpatialTools);
      const active = spatialTool === 'steer';
      btnMacosSpatialSteer.classList.toggle('active-steer', active);
      btnMacosSpatialSteer.setAttribute('aria-pressed', active ? 'true' : 'false');
      btnMacosSpatialSteer.textContent =
        pendingDirectiveCount > 0
          ? `🎯 指引 (${pendingDirectiveCount})`
          : directiveCount > 0
            ? `🎯 指引 (${directiveCount})`
            : '🎯 指引';
    }
    const membraneDropCount =
      typeof vm.membraneDropCount === 'number' && vm.membraneDropCount > 0
        ? Math.floor(vm.membraneDropCount)
        : 0;
    const coEditLockCount =
      typeof vm.coEditLockCount === 'number' && vm.coEditLockCount > 0
        ? Math.floor(vm.coEditLockCount)
        : 0;
    const coEditBadge = typeof vm.coEditBadge === 'string' && vm.coEditBadge.trim()
      ? vm.coEditBadge.trim()
      : null;
    if (macosCoEditPill) {
      const showCoEdit = showSpatialTools && (coEditLockCount > 0 || Boolean(coEditBadge));
      macosCoEditPill.classList.toggle('hidden', !showCoEdit);
      if (showCoEdit) {
        const label = coEditBadge || `✏️ 协编 (${coEditLockCount})`;
        macosCoEditPill.textContent = label;
        macosCoEditPill.title = `${label} — 宿主机正在编辑共享文件，Agent 写入该文件时将自动避让`;
      }
    }
    if (macosFencePill) {
      const showFencePill = showSpatialTools && totalSpatialCount > 0;
      macosFencePill.classList.toggle('hidden', !showFencePill);
      if (showFencePill) {
        macosFencePill.textContent = `🚧 ${totalSpatialCount}`;
        macosFencePill.title = `当前活跃电子围栏 ${fenceCount} 个、空间指引 ${directiveCount} 条（点击右侧 ⋯ 绘制或清除）`;
      }
    }
    const hasRecoveryRequired = Boolean(vm.recoveryRequired);
    const hasPendingRewind = Boolean(vm.pendingRewind && vm.pendingRewind.rewindId);
    if (btnMacosRewindPill) {
      const showPill = hasRecoveryRequired || hasPendingRewind;
      btnMacosRewindPill.classList.toggle('hidden', !showPill);
      if (hasRecoveryRequired) {
        btnMacosRewindPill.textContent = '⛔ 需恢复核对';
        btnMacosRewindPill.title = '工作区恢复事务需要人工核对，Agent 写入已锁定 — 点击打开时间轴窗口';
      } else if (hasPendingRewind) {
        btnMacosRewindPill.textContent = '🕒 倒带待确认';
        btnMacosRewindPill.title = `已倒带至「${vm.pendingRewind.targetLabel}」(#${vm.pendingRewind.targetSeq})，等待 AI 确认新思路 — 点击打开操作时间轴`;
      }
    }
    if (btnMacosMore) {
      const hasAlertBadge =
        changed > 0 ||
        membraneDropCount > 0 ||
        hasPendingRewind ||
        hasRecoveryRequired ||
        spatialTool === 'allowFence' ||
        spatialTool === 'denyFence';
      btnMacosMore.classList.toggle('has-badge', hasAlertBadge);
      btnMacosMore.textContent = changed > 0 ? `⋯ · ${changed}` : '⋯';
    }
    if (btnVmTakeover) {
      btnVmTakeover.disabled = !isRunningOrPaused || isHuman;
    }
    if (btnVmHandoff) {
      const canHandoff = isRunningOrPaused && (isHuman || vst === 'paused');
      btnVmHandoff.disabled = !canHandoff;
      btnVmHandoff.classList.toggle('handoff-ready', canHandoff);
    }
    if (macosSpecLabel) {
      const parts = [];
      if (vm.macosVersion) parts.push(`macOS ${vm.macosVersion}`);
      if (typeof vm.cpuCount === 'number' && vm.cpuCount > 0) parts.push(`${vm.cpuCount} vCPU`);
      const ramStr = fmtGiB(vm.memoryBytes);
      if (ramStr) parts.push(ramStr);
      macosSpecLabel.textContent = parts.length > 0 ? parts.join(' · ') : '隔离 macOS';
    }

    // Stage 5B-UX: Inline card-based Process Tree view (native VM shrunk to top-right compactCard)
    if (isTreeOpen) {
      macosStage?.classList.add('hidden');
      macosTreeStage?.classList.remove('hidden');
      renderInlineProcessTree(vm);
      return;
    }
    macosTreeStage?.classList.add('hidden');
    hideTreeHoverPopover();
    closeTreePopovers();

    // When running/paused AND docked, clear the stage so the docked native VZVirtualMachineView sits seamlessly on top
    if (isDockedLive) {
      macosStage?.classList.add('hidden');
      return;
    }

    macosStage?.classList.remove('hidden');
    const showProgress = (vst === 'downloading' || vst === 'installing') && Boolean(vm.progress);
    macosCardProgress?.classList.toggle('hidden', !showProgress);
    if (showProgress && vm.progress) {
      const pct = Math.max(0, Math.min(100, Math.round((vm.progress.fraction || 0) * 100)));
      if (macosProgressFill) macosProgressFill.style.width = `${pct}%`;
      if (macosProgressText) macosProgressText.textContent = `${pct}% · ${vm.progress.message || ''}`;
    }

    if (vst === 'not_installed') {
      if (macosCardIcon) macosCardIcon.textContent = '🖥';
      if (macosCardTitle) macosCardTitle.textContent = '隔离 macOS 尚未部署';
      if (macosCardDesc) macosCardDesc.textContent = '使用 Apple Virtualization.framework 一键自动部署硬件级隔离 macOS，稀疏磁盘按实际写入占用，绝不触碰宿主机隐私数据。';
      stagePrimaryAction = 'open_studio';
      if (btnStagePrimary) {
        btnStagePrimary.textContent = '一键自动部署隔离 macOS';
        btnStagePrimary.disabled = false;
        btnStagePrimary.classList.remove('hidden');
      }
      btnStageSecondary?.classList.add('hidden');
    } else if (vst === 'downloading' || vst === 'installing') {
      if (macosCardIcon) macosCardIcon.textContent = '⏳';
      if (macosCardTitle) macosCardTitle.textContent = vst === 'downloading' ? '正在下载 Apple 官方 macOS 镜像…' : '正在安装隔离 macOS 到稀疏磁盘…';
      if (macosCardDesc) macosCardDesc.textContent = '部署在后台安全进行中，你可以随时切回 Web 标签页正常浏览，完成后回到这里一键开机。';
      stagePrimaryAction = 'open_studio';
      if (btnStagePrimary) {
        btnStagePrimary.textContent = '查看部署详情';
        btnStagePrimary.disabled = false;
        btnStagePrimary.classList.remove('hidden');
      }
      btnStageSecondary?.classList.add('hidden');
    } else if (vst === 'starting' || vst === 'suspending') {
      if (macosCardIcon) macosCardIcon.textContent = vst === 'starting' ? '🚀' : '💤';
      if (macosCardTitle) macosCardTitle.textContent = vst === 'starting' ? '正在启动隔离 macOS 并贴合视口…' : '正在将虚拟机内存挂起到磁盘…';
      if (macosCardDesc) macosCardDesc.textContent = vst === 'starting' ? '稍候片刻，虚拟 macOS 桌面将直接贴合显示在此区域。' : '挂起完成后将释放全部内存，下次点击可秒级恢复现场。';
      stagePrimaryAction = 'open_studio';
      if (btnStagePrimary) {
        btnStagePrimary.textContent = vst === 'starting' ? '启动中…' : '挂起中…';
        btnStagePrimary.disabled = true;
        btnStagePrimary.classList.remove('hidden');
      }
      btnStageSecondary?.classList.remove('hidden');
    } else if (isRunningOrPaused && !vm.docked) {
      if (macosCardIcon) macosCardIcon.textContent = '↗';
      if (macosCardTitle) macosCardTitle.textContent = '虚拟 macOS 正在独立窗口中运行';
      if (macosCardDesc) macosCardDesc.textContent = '你可以把独立窗口拖到副屏使用，或随时点下方按钮一键无缝贴回主玻璃窗标签页。';
      stagePrimaryAction = 'redock_vm';
      if (btnStagePrimary) {
        btnStagePrimary.textContent = '↙ 一键贴回主窗';
        btnStagePrimary.disabled = false;
        btnStagePrimary.classList.remove('hidden');
      }
      btnStageSecondary?.classList.remove('hidden');
    } else if (vst === 'suspended' || vm.hasSavedState) {
      if (macosCardIcon) macosCardIcon.textContent = '⚡';
      if (macosCardTitle) macosCardTitle.textContent = '隔离 macOS 已挂起（0 内存占用）';
      if (macosCardDesc) macosCardDesc.textContent = '上次桌面与打开的应用已保存在磁盘，点击下方按钮立即在当前主玻璃窗内秒级恢复。';
      stagePrimaryAction = 'start_vm';
      if (btnStagePrimary) {
        btnStagePrimary.textContent = '⚡ 秒级恢复挂起现场';
        btnStagePrimary.disabled = false;
        btnStagePrimary.classList.remove('hidden');
      }
      btnStageSecondary?.classList.remove('hidden');
    } else if (vst === 'error') {
      if (macosCardIcon) macosCardIcon.textContent = '⚠';
      if (macosCardTitle) macosCardTitle.textContent = '隔离 macOS 状态异常';
      if (macosCardDesc) macosCardDesc.textContent = vm.errorMessage || '启动或运行遇到异常，可重试或打开控制台排查。';
      stagePrimaryAction = vm.installed ? 'start_vm' : 'open_studio';
      if (btnStagePrimary) {
        btnStagePrimary.textContent = vm.installed ? '▶ 重试启动隔离 macOS' : '打开控制台排查';
        btnStagePrimary.disabled = false;
        btnStagePrimary.classList.remove('hidden');
      }
      btnStageSecondary?.classList.remove('hidden');
    } else {
      if (macosCardIcon) macosCardIcon.textContent = '🖥';
      if (macosCardTitle) macosCardTitle.textContent = '隔离 macOS 已关机';
      if (macosCardDesc) macosCardDesc.textContent = '点击下方按钮直接在此主玻璃窗内启动虚拟 macOS；也可先在「⚙️ 设置与母盘」中调整 CPU/内存或打 APFS 干净母盘。';
      stagePrimaryAction = 'start_vm';
      if (btnStagePrimary) {
        btnStagePrimary.textContent = '▶ 启动隔离 macOS';
        btnStagePrimary.disabled = false;
        btnStagePrimary.classList.remove('hidden');
      }
      btnStageSecondary?.classList.remove('hidden');
    }
  }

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

  function renderTabs(tabs, activeSeatId, isMacosActive) {
    if (!tabStrip || !Array.isArray(tabs)) return;
    tabStrip.textContent = '';
    for (const tab of tabs) {
      const isSelected = !isMacosActive && tab.seatId === activeSeatId;
      const btn = document.createElement('div');
      btn.className = 'tab-item' + (isSelected ? ' active' : '');
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', isSelected ? 'true' : 'false');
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
        if (isMacosActive || tab.seatId !== activeSeatId) {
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
    const isMacosActive = snapshot.activeSurface === 'macos';
    currentState = st;
    currentSeatId = snapshot.seatId || null;
    currentSurface = isMacosActive ? 'macos' : 'web';
    const hasHold = Boolean(snapshot.hasActiveHold);
    const isHuman = !isMacosActive && st === 'Human';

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
    if (guideTextEl) {
      guideTextEl.textContent = isMacosActive
        ? buildMacosGuideText(snapshot.vm)
        : buildGuideText(snapshot, st, hasHold);
    }
    const blocked = isMacosActive ? null : snapshot.blockedHost;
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
      btnVmStudio.textContent = changed > 0 ? `⚙️ · ${changed}` : '⚙️';
      btnVmStudio.classList.toggle('has-changes', changed > 0);
      btnVmStudio.title =
        changed > 0
          ? `共享文件夹有 ${changed} 处改动 — 点击打开隔离 macOS 设置与文件夹控制台`
          : '打开隔离 macOS 设置、母盘与文件夹授权控制台';
    }
    if (btnMini) btnMini.disabled = hasHold;
    if (btnHide) btnHide.disabled = hasHold;

    renderMacosSurface(snapshot.vm || null, isMacosActive);
    renderTabs(snapshot.tabs, snapshot.activeSeatId || snapshot.seatId, isMacosActive);
    renderQuickSites(snapshot.quickSites, isHuman && Boolean(snapshot.isBlankTab));
  }

  tabMacos?.addEventListener('click', () => {
    if (currentSurface !== 'macos') {
      window.__batonpassGlass?.selectSurface('macos');
    }
  });
  btnMacosProcessTree?.addEventListener('click', () => window.__batonpassGlass?.vmAction('toggle_process_tree'));
  btnMacosSpatialSteer?.addEventListener('click', () => window.__batonpassGlass?.vmAction('spatial_tool_steer'));
  btnMacosMore?.addEventListener('click', () => {
    const rect = btnMacosMore.getBoundingClientRect();
    window.__batonpassGlass?.openVmMoreMenu({
      x: Math.round(rect.left),
      y: Math.round(rect.bottom + 4),
    });
  });
  btnMacosGuestAgent?.addEventListener('click', () => window.__batonpassGlass?.vmAction('show_guest_agent_guide'));
  btnMacosRewindPill?.addEventListener('click', () => window.__batonpassGlass?.vmAction('open_process_tree'));
  btnGuideActiveAsk?.addEventListener('click', () => window.__batonpassGlass?.vmAction('focus_active_ask'));
  btnGuideMarkHere?.addEventListener('click', () => window.__batonpassGlass?.vmAction('mark_here'));
  btnGuideProcessTree?.addEventListener('click', () => window.__batonpassGlass?.vmAction('toggle_process_tree'));
  btnTreeReturnDesktop?.addEventListener('click', () => window.__batonpassGlass?.vmAction('exit_process_tree'));
  btnTreeTakeover?.addEventListener('click', () => window.__batonpassGlass?.vmAction('takeover'));
  btnTreeMarkHere?.addEventListener('click', async () => {
    if (treeActionBusy) return;
    treeActionBusy = true;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    try {
      const res = await window.__batonpassGlass?.vmTreeMarkHere();
      if (res && res.ok) {
        setInlineTreeToast(`📍 已零暂停标记「${res.node?.label || '阶段书签'}」（虚拟机未中断）`);
      } else {
        setInlineTreeToast(res?.error || '添加书签失败');
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  });
  btnTreeMore?.addEventListener('click', (ev) => {
    if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
    const isHidden = treeMoreMenuEl?.classList.contains('hidden');
    closeTreePopovers();
    if (isHidden) {
      treeMoreMenuEl?.classList.remove('hidden');
      btnTreeMore.setAttribute('aria-expanded', 'true');
    }
  });
  btnTreeNodeMore?.addEventListener('click', (ev) => {
    if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
    const isHidden = treeNodeMoreMenuEl?.classList.contains('hidden');
    closeTreePopovers();
    if (isHidden) {
      treeNodeMoreMenuEl?.classList.remove('hidden');
      btnTreeNodeMore.setAttribute('aria-expanded', 'true');
    }
  });
  btnTreeSaveCp?.addEventListener('click', async () => {
    closeTreePopovers();
    if (treeActionBusy) return;
    treeActionBusy = true;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    try {
      const res = await window.__batonpassGlass?.vmTreeCreateCheckpoint('手动保存节点');
      if (res && res.ok) {
        setInlineTreeToast(`📸 已保存已封存节点「${res.checkpoint?.label || '手动保存节点'}」`);
      } else {
        setInlineTreeToast(res?.error || '保存节点失败');
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  });
  btnTreeToggleThumbs?.addEventListener('click', async () => {
    closeTreePopovers();
    if (treeActionBusy || !latestVm) return;
    treeActionBusy = true;
    if (latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    try {
      const next = latestVm.treeThumbnailsEnabled === false;
      const res = await window.__batonpassGlass?.vmTreeSetThumbnails(next);
      if (res && res.ok) {
        latestVm.treeThumbnailsEnabled = next;
        setInlineTreeToast(next ? '🖼 已开启节点桌面缩略图（仅宿主机可见）' : '🖼 已关闭节点桌面缩略图');
      } else {
        setInlineTreeToast(res?.error || '切换节点桌面缩略图失败');
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  });
  btnTreeToggleRec?.addEventListener('click', async () => {
    closeTreePopovers();
    if (treeActionBusy || !latestVm) return;
    treeActionBusy = true;
    if (latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    try {
      const next = latestVm.trajectoryRecordingEnabled !== true;
      const res = await window.__batonpassGlass?.vmTreeSetRecording(next);
      if (res && res.ok) {
        setInlineTreeToast(next ? '⏺ 已开启轨迹录制' : '⏸ 已请求停止轨迹录制');
      } else {
        setInlineTreeToast(res?.error || '切换录制状态失败');
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  });
  btnTreeExportJsonl?.addEventListener('click', async () => {
    closeTreePopovers();
    if (treeActionBusy) return;
    treeActionBusy = true;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    try {
      const res = await window.__batonpassGlass?.vmTreeExportJsonl();
      if (res && res.ok) {
        setInlineTreeToast(`📄 已导出脱敏轨迹 JSONL（${res.lineCount || 0} 行）`);
      } else if (res && !res.cancelled) {
        setInlineTreeToast(res?.error || '导出 JSONL 失败');
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  });
  btnTreeOpenWindow?.addEventListener('click', () => {
    closeTreePopovers();
    window.__batonpassGlass?.vmAction('open_timeline');
  });
  btnTreeAckRecovery?.addEventListener('click', async () => {
    if (treeActionBusy) return;
    treeActionBusy = true;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    try {
      const res = await window.__batonpassGlass?.vmTreeAcknowledgeRecovery();
      if (res && res.ok) {
        setInlineTreeToast('🔓 已核对工作区并解除恢复写锁');
      } else {
        setInlineTreeToast(res?.error || '解除恢复写锁失败');
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  });
  btnTreeNodeStar?.addEventListener('click', async () => {
    closeTreePopovers();
    if (treeActionBusy || !selectedTreeNodeId) return;
    treeActionBusy = true;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    try {
      const res = await window.__batonpassGlass?.vmTreeToggleStar(selectedTreeNodeId);
      if (res && res.ok) {
        setInlineTreeToast(res.node?.starred ? '⭐ 已星标保活快照' : '已取消星标');
      } else {
        setInlineTreeToast(res?.error || '切换星标失败');
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  });
  btnTreeNodeReject?.addEventListener('click', async () => {
    closeTreePopovers();
    if (treeActionBusy || !selectedTreeNodeId) return;
    treeActionBusy = true;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    try {
      const res = await window.__batonpassGlass?.vmTreeToggleReject(selectedTreeNodeId);
      if (res && res.ok) {
        setInlineTreeToast(res.node?.rejected ? '🚫 已标记该节点为否决' : '已取消否决标记');
      } else {
        setInlineTreeToast(res?.error || '切换否决失败');
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  });
  btnTreePrimaryAction?.addEventListener('click', async () => {
    if (treeActionBusy) return;
    if (treePrimarySpec.kind === 'return') {
      window.__batonpassGlass?.vmAction('exit_process_tree');
      return;
    }
    if (treePrimarySpec.kind === 'jump_base' && treePrimarySpec.nodeId) {
      selectInlineTreeNode(treePrimarySpec.nodeId);
      return;
    }
    if (treePrimarySpec.kind !== 'fork_and_switch' && treePrimarySpec.kind !== 'switch_branch') {
      return;
    }
    const instruction = (treeAiInputEl?.value || '').trim();
    treeActionBusy = true;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    try {
      const res =
        treePrimarySpec.kind === 'fork_and_switch'
          ? await window.__batonpassGlass?.vmTreeForkAndSwitch(treePrimarySpec.nodeId, {
              ...(instruction ? { instruction } : {}),
              returnToDesktop: true,
            })
          : await window.__batonpassGlass?.vmTreeSwitchBranch(treePrimarySpec.branchId, {
              ...(treePrimarySpec.nodeId ? { nodeId: treePrimarySpec.nodeId } : {}),
              ...(instruction ? { instruction } : {}),
              returnToDesktop: true,
            });
      if (res && res.ok) {
        if (treeAiInputEl) treeAiInputEl.value = '';
        if (res.activeNode?.nodeId) {
          selectedTreeNodeId = res.activeNode.nodeId;
        }
        setInlineTreeToast(
          treePrimarySpec.kind === 'fork_and_switch'
            ? `🌿 已开新分支「${res.branch?.label || '新分支'}」并切换，原分支已保留`
            : `▶ 已切到「${res.branch?.label || '目标分支'}」，原分支已保留`,
        );
      } else {
        setInlineTreeToast(res?.error || '分支切换失败');
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  });

  btnTreeZoomOut?.addEventListener('click', () => {
    setTreeZoom(treeZoom - TREE_ZOOM_STEP);
  });
  btnTreeZoomIn?.addEventListener('click', () => {
    setTreeZoom(treeZoom + TREE_ZOOM_STEP);
  });
  btnTreeZoomReset?.addEventListener('click', () => {
    setTreeZoom(1.0);
  });
  treeGraphScrollEl?.addEventListener(
    'wheel',
    (e) => {
      if (!e || currentSurface !== 'macos' || !latestVm || !latestVm.processTreeOpen) return;
      const dx = typeof e.deltaX === 'number' && Number.isFinite(e.deltaX) ? e.deltaX : 0;
      const dy = typeof e.deltaY === 'number' && Number.isFinite(e.deltaY) ? e.deltaY : 0;
      if (dy === 0) return;
      // Zoom smoothly on vertical mouse wheel OR macOS trackpad pinch (ctrlKey); keep pure horizontal swipe scrolling
      if (e.ctrlKey || Math.abs(dy) >= Math.abs(dx)) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        const sensitivity = e.ctrlKey ? 0.01 : 0.0022;
        const clampedDy = Math.max(-240, Math.min(240, dy));
        const factor = Math.exp(-clampedDy * sensitivity);
        setTreeZoom(treeZoom * factor, e.clientX, e.clientY);
      }
    },
    { passive: false },
  );
  treeGraphScrollEl?.addEventListener('mousedown', (e) => {
    if (!e || e.button !== 0) return;
    const target = e.target;
    if (target && typeof target.closest === 'function' && target.closest('.tree-node-card, button, input')) {
      return;
    }
    treePanState = {
      startX: typeof e.clientX === 'number' ? e.clientX : 0,
      startY: typeof e.clientY === 'number' ? e.clientY : 0,
      startLeft: typeof treeGraphScrollEl.scrollLeft === 'number' ? treeGraphScrollEl.scrollLeft : 0,
      startTop: typeof treeGraphScrollEl.scrollTop === 'number' ? treeGraphScrollEl.scrollTop : 0,
    };
    treeGraphScrollEl.classList?.add('panning');
    hideTreeHoverPopover();
  });
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('mousemove', (e) => {
      if (!treePanState || !treeGraphScrollEl) return;
      const cx = typeof e.clientX === 'number' ? e.clientX : treePanState.startX;
      const cy = typeof e.clientY === 'number' ? e.clientY : treePanState.startY;
      treeGraphScrollEl.scrollLeft = Math.max(0, treePanState.startLeft - (cx - treePanState.startX));
      treeGraphScrollEl.scrollTop = Math.max(0, treePanState.startTop - (cy - treePanState.startY));
    });
    window.addEventListener('mouseup', () => {
      if (!treePanState) return;
      treePanState = null;
      treeGraphScrollEl?.classList?.remove('panning');
    });
  }

  if (typeof document.addEventListener === 'function') {
    document.addEventListener('click', () => {
      closeTreePopovers();
    });
    document.addEventListener('keydown', (e) => {
      if (!e || currentSurface !== 'macos' || !latestVm || !latestVm.processTreeOpen) return;
      if (e.key === 'Escape') {
        window.__batonpassGlass?.vmAction('exit_process_tree');
      } else if ((e.metaKey || e.ctrlKey) && e.key === '0') {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        setTreeZoom(1.0);
      }
    });
  }
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('resize', updateTreeLiveAnchorGeometry);
  }
  btnVmTakeover?.addEventListener('click', () => window.__batonpassGlass?.vmAction('takeover'));
  btnVmHandoff?.addEventListener('click', () => window.__batonpassGlass?.vmAction('handoff'));
  btnStagePrimary?.addEventListener('click', () => {
    if (stagePrimaryAction) {
      window.__batonpassGlass?.vmAction(stagePrimaryAction);
    }
  });
  btnStageSecondary?.addEventListener('click', () => window.__batonpassGlass?.vmAction('open_studio'));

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
