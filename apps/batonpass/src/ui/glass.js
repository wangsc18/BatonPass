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
  const btnTreeExploreToggle = document.getElementById('btn-tree-explore-toggle');
  const btnTreeMenuToggleExplore = document.getElementById('btn-tree-menu-toggle-explore');
  const btnTreeSteward = document.getElementById('btn-tree-steward');
  const btnTreeMergeMode = document.getElementById('btn-tree-merge-mode');
  const btnTreeHostEdit = document.getElementById('btn-tree-host-edit');
  const btnTreeForkRoute = document.getElementById('btn-tree-fork-route');
  const btnTreeDelivery = document.getElementById('btn-tree-delivery');
  const treeExploreDrawerEl = document.getElementById('tree-explore-drawer');
  const treeExploreDrawerTitleEl = document.getElementById('tree-explore-drawer-title');
  const btnTreeExplorePolicyFlip = document.getElementById('btn-tree-explore-policy-flip');
  const btnTreeExploreClose = document.getElementById('btn-tree-explore-close');
  const treeExploreSlotListEl = document.getElementById('tree-explore-slot-list');
  // Stage 8A: Tree Steward drawer & Impact / Revision DOM bindings
  const treeStewardDrawerEl = document.getElementById('tree-steward-drawer');
  const btnTreeStewardClose = document.getElementById('btn-tree-steward-close');
  const btnTreeStewardAuthScope = document.getElementById('btn-tree-steward-auth-scope');
  const btnStewardModeAuto = document.getElementById('btn-steward-mode-auto');
  const btnStewardModeAsk = document.getElementById('btn-steward-mode-ask');
  const btnStewardModeOff = document.getElementById('btn-steward-mode-off');
  const treeStewardScopesListEl = document.getElementById('tree-steward-scopes-list');
  const stewardLlmKeyStatusEl = document.getElementById('steward-llm-key-status');
  const stewardLlmKindEl = document.getElementById('steward-llm-kind');
  const stewardLlmBaseUrlEl = document.getElementById('steward-llm-baseurl');
  const stewardLlmModelEl = document.getElementById('steward-llm-model');
  const btnStewardSaveLlm = document.getElementById('btn-steward-save-llm');
  const stewardLlmConsentEl = document.getElementById('steward-llm-consent');
  const stewardLlmApiKeyEl = document.getElementById('steward-llm-apikey');
  const btnStewardSaveKey = document.getElementById('btn-steward-save-key');
  const btnStewardDeleteKey = document.getElementById('btn-steward-delete-key');
  const treeStewardAuditListEl = document.getElementById('tree-steward-audit-list');
  const treeMergeImpactBoxEl = document.getElementById('tree-merge-impact-box');
  const treeMergeImpactBadgesEl = document.getElementById('tree-merge-impact-badges');
  const btnTreeImpactRefresh = document.getElementById('btn-tree-impact-refresh');
  const treeMergeRevisionInputEl = document.getElementById('tree-merge-revision-input');
  const btnTreeImpactRevise = document.getElementById('btn-tree-impact-revise');
  const treeMergeImpactCoverageEl = document.getElementById('tree-merge-impact-coverage');
  const treeMergeRevisionActionsEl = document.getElementById('tree-merge-revision-actions');
  const treeMergeRevisionNoteEl = document.getElementById('tree-merge-revision-note');
  const btnTreeRevisionCopyDsh = document.getElementById('btn-tree-revision-copy-dsh');
  const btnTreeRevisionRunChA = document.getElementById('btn-tree-revision-run-ch-a');
  const treeMergeImpactListEl = document.getElementById('tree-merge-impact-list');
  const treeHostEditDrawerEl = document.getElementById('tree-host-edit-drawer');
  const btnTreeHostFilesRefresh = document.getElementById('btn-tree-host-files-refresh');
  const btnTreeHostEditClose = document.getElementById('btn-tree-host-edit-close');
  const treeHostFilePillsEl = document.getElementById('tree-host-file-pills');
  const treeForkRouteDrawerEl = document.getElementById('tree-fork-route-drawer');
  const btnTreeForkRouteClose = document.getElementById('btn-tree-fork-route-close');
  const treeForkFileSelectEl = document.getElementById('tree-fork-file-select');
  const treeForkPremiseInputEl = document.getElementById('tree-fork-premise-input');
  const btnTreeForkCandidateGo = document.getElementById('btn-tree-fork-candidate-go');
  const btnTreeForkSlotGo = document.getElementById('btn-tree-fork-slot-go');
  const treeMergePreviewDrawerEl = document.getElementById('tree-merge-preview-drawer');
  const treeMergePreviewTitleEl = document.getElementById('tree-merge-preview-title');
  const treeMergePreviewBadgesEl = document.getElementById('tree-merge-preview-badges');
  const btnTreeMergePreviewClose = document.getElementById('btn-tree-merge-preview-close');
  const treeMergeStatusAlertsEl = document.getElementById('tree-merge-status-alerts');
  const treeMergeRulesBoxEl = document.getElementById('tree-merge-rules-box');
  const treeMergeDecisionConflictsEl = document.getElementById('tree-merge-decision-conflicts');
  const treeMergeFilesListEl = document.getElementById('tree-merge-files-list');
  const treeMergeLayer3BoxEl = document.getElementById('tree-merge-layer3-box');
  const treeMergeFootHintEl = document.getElementById('tree-merge-foot-hint');
  const btnTreeMergeCancelPlan = document.getElementById('btn-tree-merge-cancel-plan');
  const btnTreeMergeCommit = document.getElementById('btn-tree-merge-commit');
  const treeHandbackFloatEl = document.getElementById('tree-handback-float');
  const treeHandbackSummaryEl = document.getElementById('tree-handback-summary');
  const btnTreeHandbackOpen = document.getElementById('btn-tree-handback-open');
  const btnTreeHandbackPreview = document.getElementById('btn-tree-handback-preview');
  const btnTreeHandbackCommit = document.getElementById('btn-tree-handback-commit');
  const btnTreeHandbackDiscard = document.getElementById('btn-tree-handback-discard');
  const btnTreeHandbackDemoCopy = document.getElementById('btn-tree-handback-demo-copy');
  const treeHandbackDemoStatusEl = document.getElementById('tree-handback-demo-status');
  const treeMergeBarEl = document.getElementById('tree-merge-bar');
  const treeMergeSelectedChipsEl = document.getElementById('tree-merge-selected-chips');
  const btnTreeMergeClear = document.getElementById('btn-tree-merge-clear');
  const treeMergeInstructionEl = document.getElementById('tree-merge-instruction');
  const btnTreeMergePreview = document.getElementById('btn-tree-merge-preview');
  const btnTreeMergeAgent = document.getElementById('btn-tree-merge-agent');
  const treeSelectedNoPhotoBannerEl = document.getElementById('tree-selected-nophoto-banner');
  const btnTreeQuickEnableThumbs = document.getElementById('btn-tree-quick-enable-thumbs');
  const treeSelectedThumbBoxEl = document.getElementById('tree-selected-thumb-box');
  const treeSelectedPreviewPremiseEl = document.getElementById('tree-selected-preview-premise');
  const btnTreeMarkHere = document.getElementById('btn-tree-mark-here');
  const btnTreeMore = document.getElementById('btn-tree-more');
  const treeMoreMenuEl = document.getElementById('tree-more-menu');
  const btnTreeSaveCp = document.getElementById('btn-tree-save-cp');
  const btnTreeCleanupBaselines = document.getElementById('btn-tree-cleanup-baselines');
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
  const btnTreeNodeEdit = document.getElementById('btn-tree-node-edit');
  const btnTreeNodeStar = document.getElementById('btn-tree-node-star');
  const btnTreeNodeReject = document.getElementById('btn-tree-node-reject');
  const btnTreeNodeDelete = document.getElementById('btn-tree-node-delete');
  const btnTreeBranchPrune = document.getElementById('btn-tree-branch-prune');
  const treeNodeEditBarEl = document.getElementById('tree-node-edit-bar');
  const treeNodeEditTitleEl = document.getElementById('tree-node-edit-title');
  const treeNodeEditLabelEl = document.getElementById('tree-node-edit-label');
  const treeNodeEditNoteEl = document.getElementById('tree-node-edit-note');
  const treeNodeEditPremiseLabelEl = document.getElementById('tree-node-edit-premise-label');
  const treeNodeEditPremiseEl = document.getElementById('tree-node-edit-premise');
  const btnTreeNodeEditSave = document.getElementById('btn-tree-node-edit-save');
  const btnTreeNodeEditCancel = document.getElementById('btn-tree-node-edit-cancel');
  const treeNodeConfirmBarEl = document.getElementById('tree-node-confirm-bar');
  const treeNodeConfirmTextEl = document.getElementById('tree-node-confirm-text');
  const btnTreeNodeConfirmGo = document.getElementById('btn-tree-node-confirm-go');
  const btnTreeNodeConfirmCancel = document.getElementById('btn-tree-node-confirm-cancel');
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

  // Stage 7 unified Process Tree state
  let treeMergeSelectMode = false;
  let treeMergeSelectedIds = [];
  let treeWorkspaceFiles = [];
  let treeActiveHostCopy = null;
  let treeHostCopySummary = null;
  let treeActiveMergePlan = null;
  let treeMergeSelectedPaths = new Set();
  let treeMergeConflictChoices = new Map();
  let treeActiveDrawer = null; // 'explore' | 'steward' | 'host_edit' | 'fork_route' | null
  let treeMergePreviewOpen = false;
  let treeMergeDiffsExpanded = false;
  let treeCurrentCardH = 148;
  // Stage 7.1 inline node edit & delete/prune confirm state
  let treeNodeEditState = null; // { nodeId, branchId, origLabel, origNote, origPremise } | null
  let treeNodeConfirmState = null; // { kind: 'delete_node' | 'prune_branch', ... } | null
  // Stage 8A Steward, Decision Impact Map & Channel A UI state
  let stewardFormDirty = false;
  let treeStewardImpactMap = null;
  let treeStewardDeltaBriefText = null;
  let treeStewardDeltaBriefSummary = null;
  let treeImpactInlineEditId = null;
  let treeChannelAPanelOpen = false;
  let treeChannelAManifest = null;
  let treeChannelAExcludedPaths = new Set();
  let treeChannelAConsentChecked = false;
  let treeChannelARunning = false;

  const MERGE_ALIASES = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];
  const TREE_ROLE_META = {
    merge_commit: { icon: '🔀', label: '🔀 合并节点', cls: 'merge', cardCls: 'is-merge-node' },
    explore_slot: { icon: '🧪', label: '🧪 探索槽', cls: 'explore', cardCls: 'is-explore-node' },
    host_edit_handback: { icon: '✏️', label: '✏️ 宿主交还', cls: 'handback', cardCls: 'is-handback-node' },
    delivery_anchor: { icon: '📮', label: '📮 交付锚点', cls: 'delivery', cardCls: 'is-delivery-node' },
  };
  const MERGE_LAYER_LABELS = {
    file_assembly: 'L1 文件组装',
    structured_deterministic: 'L2 结构化合并',
    agent_semantic_slot: 'L3 语义合入槽',
  };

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

  function renderTreeSelectedPreview(selectedNode, selBranch, isLiveHead, isStale, thumbsOn) {
    if (!treeSelectedPreviewEl) return;
    const selBranchLabel = selBranch ? selBranch.label : '主分支';
    if (treeSelectedNoPhotoBannerEl) {
      treeSelectedNoPhotoBannerEl.classList.toggle('hidden', Boolean(thumbsOn));
    }
    if (treeSelectedThumbBoxEl) {
      treeSelectedThumbBoxEl.classList.toggle('hidden', !thumbsOn);
    }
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
      if (treeSelectedPreviewPremiseEl) {
        treeSelectedPreviewPremiseEl.textContent = '';
        treeSelectedPreviewPremiseEl.classList.add('hidden');
      }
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

    const roleMeta = selectedNode.nodeRole && TREE_ROLE_META[selectedNode.nodeRole];
    const kindTag = isLiveHead
      ? '● 当前位置'
      : roleMeta
        ? roleMeta.label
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
    if (thumbsOn) {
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
    }
    if (treeSelectedPreviewTitleEl) {
      const verifiedMark = selectedNode.humanVerified ? ' · ✓ 人工确认' : '';
      treeSelectedPreviewTitleEl.textContent = `#${selectedNode.seq} · ${selectedNode.label || selectedNode.nodeId}${verifiedMark}`;
    }
    if (treeSelectedPreviewPremiseEl) {
      const premiseText = selBranch && selBranch.premise ? `前提：${selBranch.premise}` : '';
      treeSelectedPreviewPremiseEl.classList.toggle('hidden', !premiseText);
      treeSelectedPreviewPremiseEl.textContent = premiseText;
    }
    if (treeSelectedPreviewSummaryEl) {
      treeSelectedPreviewSummaryEl.textContent =
        selectedNode.mergeSummary ||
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
      const scaledCardH = Math.round(treeCurrentCardH * treeZoom);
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
    treeNodeConfirmState = null;
    if (treeNodeEditState && treeNodeEditState.nodeId !== nodeId) {
      treeNodeEditState = null;
    }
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
    if (btnTreeCleanupBaselines) btnTreeCleanupBaselines.disabled = treeActionBusy || hasRecovery;
    if (btnTreeToggleThumbs) {
      const thumbsOn = vm?.treeThumbnailsEnabled === true;
      btnTreeToggleThumbs.textContent = thumbsOn
        ? '🖼 节点桌面缩略图：已开'
        : '🖼 节点桌面缩略图：已关';
      btnTreeToggleThumbs.disabled = treeActionBusy;
    }
    const thumbsOn = vm?.treeThumbnailsEnabled === true;

    // Stage 7 subbar badges & state sync
    const expPolicy = vm && vm.explorationPolicy && typeof vm.explorationPolicy === 'object'
      ? vm.explorationPolicy
      : { enabled: false, maxConcurrentSlots: 4 };
    const expSlots = Array.isArray(vm?.explorationSlots) ? vm.explorationSlots : [];
    const activeSlotCount =
      typeof vm?.activeExplorationSlotCount === 'number'
        ? vm.activeExplorationSlotCount
        : expSlots.filter((s) => s && s.status === 'active').length;
    const maxSlots = typeof expPolicy.maxConcurrentSlots === 'number' ? expPolicy.maxConcurrentSlots : 4;
    if (btnTreeExploreToggle) {
      btnTreeExploreToggle.classList.toggle('enabled', Boolean(expPolicy.enabled));
      btnTreeExploreToggle.setAttribute('aria-pressed', expPolicy.enabled ? 'true' : 'false');
      btnTreeExploreToggle.textContent = expPolicy.enabled
        ? `🤖 自主探索 (${activeSlotCount}/${maxSlots})`
        : `🤖 自主探索已关 (${activeSlotCount}/${maxSlots})`;
      btnTreeExploreToggle.disabled = treeActionBusy;
    }
    const stewardSnap = vm && vm.steward && typeof vm.steward === 'object' ? vm.steward : null;
    if (btnTreeSteward) {
      const sPol = stewardSnap && stewardSnap.policy ? stewardSnap.policy : null;
      const mode = !sPol || sPol.enabled === false ? 'off' : sPol.explorationApprovalMode || 'ask_human';
      btnTreeSteward.classList.toggle('enabled', mode === 'auto_isolated');
      btnTreeSteward.classList.toggle('ask', mode === 'ask_human');
      btnTreeSteward.setAttribute('aria-pressed', treeActiveDrawer === 'steward' ? 'true' : 'false');
      btnTreeSteward.textContent =
        mode === 'auto_isolated'
          ? '🤖 管家：自动托管'
          : mode === 'ask_human'
            ? '🤖 管家：逐次确认'
            : '🤖 管家：已关';
      btnTreeSteward.disabled = treeActionBusy;
    }
    if (btnTreeMenuToggleExplore) {
      btnTreeMenuToggleExplore.textContent = expPolicy.enabled
        ? `🤖 自主探索：已开 (${activeSlotCount}/${maxSlots}) · 点击关闭`
        : `🤖 自主探索：已关 (${activeSlotCount}/${maxSlots}) · 点击开启`;
      btnTreeMenuToggleExplore.disabled = treeActionBusy;
    }
    const hasActiveL3Slot = Boolean(
      treeActiveMergePlan &&
        treeActiveMergePlan.agentMergeSlot &&
        treeActiveMergePlan.status !== 'committed' &&
        treeActiveMergePlan.status !== 'cancelled',
    );
    if (btnTreeMergeMode) {
      btnTreeMergeMode.classList.toggle('active', treeMergeSelectMode || hasActiveL3Slot);
      btnTreeMergeMode.setAttribute(
        'aria-pressed',
        treeMergeSelectMode || hasActiveL3Slot ? 'true' : 'false',
      );
      btnTreeMergeMode.textContent =
        hasActiveL3Slot && !treeMergePreviewOpen
          ? treeActiveMergePlan.agentMergeSlot.status === 'verified_ready'
            ? '🔀 融合产出已核验（查看）'
            : '🔀 融合槽等待中（查看）'
          : treeMergeSelectMode
            ? `🔀 退出合并选择 (${treeMergeSelectedIds.length})`
            : '🔀 选节点合并';
      btnTreeMergeMode.disabled = treeActionBusy;
    }
    if (btnTreeHostEdit) btnTreeHostEdit.disabled = treeActionBusy || hasRecovery;
    if (btnTreeForkRoute) btnTreeForkRoute.disabled = treeActionBusy || hasRecovery;
    if (btnTreeDelivery) btnTreeDelivery.disabled = treeActionBusy;

    if (Array.isArray(vm?.workspaceFiles) && vm.workspaceFiles.length > 0) {
      treeWorkspaceFiles = vm.workspaceFiles;
    }
    if (vm && 'activeHostCopySession' in vm) {
      treeActiveHostCopy = vm.activeHostCopySession || null;
    }
    if (vm && vm.activeMultiMergePlan) {
      const incoming = vm.activeMultiMergePlan;
      if (
        !treeActiveMergePlan ||
        (treeActiveMergePlan.mergeId === incoming.mergeId &&
          ((incoming.updatedAt || 0) > (treeActiveMergePlan.updatedAt || 0) ||
            (incoming.planRevision || 0) > (treeActiveMergePlan.planRevision || 0)))
      ) {
        const prevSlotStatus = treeActiveMergePlan?.agentMergeSlot?.status;
        syncActiveMergePlan(incoming);
        if (
          incoming.status === 'agent_submitted_ready' &&
          incoming.agentMergeSlot?.status === 'verified_ready' &&
          prevSlotStatus !== 'verified_ready'
        ) {
          treeMergePreviewOpen = true;
          setInlineTreeToast('✅ 虚拟机内 Agent 已提交融合产出并通过宿主机核验，可审阅 Diff 并确认合入');
        }
      }
    }
    renderStage7DrawersAndBars(vm, nodes, branchById, expPolicy, expSlots, hasRecovery);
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

    // 4. Render Card-Based Branching DAG SVG Tree Graph (Compact Text vs 16:10 Desktop Thumbnail Mode)
    if (treeSvgEl && treeCardsLayerEl && treeGraphCanvasEl) {
      treeSvgEl.textContent = '';
      treeCardsLayerEl.textContent = '';

      const laneIndexByBranch = new Map();
      branches.forEach((b, idx) => laneIndexByBranch.set(b.branchId, idx));
      const cardW = thumbsOn ? 196 : 212;
      const cardH = thumbsOn ? 148 : 102;
      const laneHeight = thumbsOn ? 168 : 126;
      const laneOffsetY = 12;
      const colStepX = thumbsOn ? 228 : 244;
      const startX = 148;
      treeCurrentCardH = cardH;

      const colByNodeId = new Map();
      let globalCol = 0;
      for (const n of nodes) {
        let col = globalCol;
        if (n.parentNodeId && colByNodeId.has(n.parentNodeId)) {
          col = Math.max(col, colByNodeId.get(n.parentNodeId) + 1);
        }
        if (Array.isArray(n.mergeParentNodeIds)) {
          for (const mpId of n.mergeParentNodeIds) {
            if (mpId && colByNodeId.has(mpId)) {
              col = Math.max(col, colByNodeId.get(mpId) + 1);
            }
          }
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
          laneChip.style.top = `${y + (thumbsOn ? 34 : 14)}px`;
          laneChip.style.width = '132px';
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
            : branch.slotId
              ? '🧪 探索槽活跃'
              : TREE_BRANCH_STATUS_LABELS[branch.status] || branch.status;
        laneChip.append(nameEl, stateEl);

        if (branch.premise) {
          const premEl = document.createElement('span');
          premEl.className = 'tree-lane-premise';
          premEl.textContent = `前提：${branch.premise}`;
          premEl.title = branch.premise;
          laneChip.appendChild(premEl);
        }
        const hasHarness = Boolean(branch.assignedHarness && (branch.assignedHarness.label || branch.assignedHarness.harness));
        if (hasHarness || branch.slotId) {
          const metaRow = document.createElement('div');
          metaRow.className = 'tree-lane-meta-row';
          if (hasHarness) {
            const hb = document.createElement('span');
            hb.className = 'tree-lane-badge harness';
            hb.textContent = `🤖 ${branch.assignedHarness.label || branch.assignedHarness.harness}`;
            metaRow.appendChild(hb);
          }
          if (branch.slotId) {
            const sb = document.createElement('span');
            sb.className = 'tree-lane-badge';
            sb.textContent = '🧪 探索槽';
            sb.title = `独立 CoW 探索槽 ${branch.slotId}`;
            metaRow.appendChild(sb);
          }
          laneChip.appendChild(metaRow);
        }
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

      // Draw smooth SVG cubic Bezier branch curves + true DAG multi-parent merge convergence curves
      for (const n of nodes) {
        const to = coordById.get(n.nodeId);
        if (!to) continue;
        if (n.parentNodeId) {
          const from = coordById.get(n.parentNodeId);
          if (from) {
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
        }
        if (Array.isArray(n.mergeParentNodeIds) && n.mergeParentNodeIds.length > 0) {
          const seenParents = new Set();
          if (n.parentNodeId) seenParents.add(n.parentNodeId);
          let drewMergeCurve = false;
          for (const mpId of n.mergeParentNodeIds) {
            if (!mpId || seenParents.has(mpId)) continue;
            seenParents.add(mpId);
            const from = coordById.get(mpId);
            if (!from) continue;
            const x1 = from.x + cardW;
            const y1 = from.y + Math.round(cardH / 2);
            const x2 = to.x;
            const y2 = to.y + Math.round(cardH / 2);
            const c1x = Math.round(x1 + (x2 - x1) * 0.58);
            const c2x = Math.round(x1 + (x2 - x1) * 0.42);
            const mEdge = createSvgEl('path');
            mEdge.setAttribute('d', `M ${x1} ${y1} C ${c1x} ${y1}, ${c2x} ${y2}, ${x2} ${y2}`);
            mEdge.setAttribute('class', 'tree-edge merge');
            mEdge.setAttribute('stroke', '#a78bfa');
            mEdge.setAttribute('data-merge-from', mpId);
            mEdge.setAttribute('data-merge-to', n.nodeId);
            treeSvgEl.appendChild(mEdge);
            drewMergeCurve = true;
          }
          if (drewMergeCurve) {
            const dot = createSvgEl('circle');
            dot.setAttribute('class', 'tree-merge-dot');
            dot.setAttribute('cx', String(to.x));
            dot.setAttribute('cy', String(to.y + Math.round(cardH / 2)));
            dot.setAttribute('r', '4.5');
            treeSvgEl.appendChild(dot);
          }
        }
      }

      if (nodes.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'tree-empty-hint';
        empty.textContent = '尚无过程树节点 — 点击「📍 标在这里」或「⋯ 更多 → 📸 手动保存节点」即可记录首个里程碑卡片';
        treeCardsLayerEl.appendChild(empty);
      }

      // Render cards: 16:10 Desktop Thumbnail Cards (when thumbsOn) OR Compact Pure-Text Event Cards (when thumbsOff)
      for (const n of nodes) {
        const coord = coordById.get(n.nodeId);
        if (!coord) continue;
        const branch = branchById.get(n.branchId);
        const branchLabel = branch ? branch.label : n.branchId;
        const laneColor = BRANCH_COLORS[coord.laneIdx % BRANCH_COLORS.length];
        const isSelected = Boolean(selectedNode && selectedNode.nodeId === n.nodeId);
        const isLiveHead = pos.liveHeadNodeId === n.nodeId;
        const isMergeNode =
          n.nodeRole === 'merge_commit' ||
          (Array.isArray(n.mergeParentNodeIds) && n.mergeParentNodeIds.length > 0);
        const roleMeta = (n.nodeRole && TREE_ROLE_META[n.nodeRole]) || (isMergeNode ? TREE_ROLE_META.merge_commit : null);
        const mergePickIdx = treeMergeSelectMode ? treeMergeSelectedIds.indexOf(n.nodeId) : -1;

        const card = document.createElement('button');
        card.type = 'button';
        card.className =
          'tree-node-card' +
          (!thumbsOn ? ' compact-text-mode' : '') +
          (roleMeta ? ` ${roleMeta.cardCls}` : '') +
          (isSelected ? ' selected' : '') +
          (isLiveHead ? ' is-live-head' : '') +
          (mergePickIdx >= 0 ? ' merge-picked' : '') +
          (n.rejected ? ' is-rejected' : '');
        card.dataset.nodeId = n.nodeId;
        card.dataset.branchId = n.branchId;
        card.dataset.kind = n.kind || 'sealed';
        if (n.nodeRole) card.dataset.role = n.nodeRole;
        if (card.style) {
          card.style.left = `${coord.x}px`;
          card.style.top = `${coord.y}px`;
          if (!thumbsOn) {
            card.style.borderTop = `2.5px solid ${laneColor}`;
          }
        }

        const flagStr = `${n.starred ? '⭐' : ''}${n.rejected ? '🚫' : ''}${n.humanVerified ? '✓' : ''}`;

        if (thumbsOn) {
          // Thumbnail-ON mode: full-bleed 16:10 desktop screenshot card (196×148)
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
          if (isLiveHead) {
            const dot = document.createElement('span');
            dot.className = 'tree-live-dot';
            const lbl = document.createElement('span');
            lbl.textContent = flagStr ? `当前 ${flagStr}` : '当前';
            cornerTl.append(dot, lbl);
          } else {
            const icon = (roleMeta && roleMeta.icon) || TREE_KIND_ICONS[n.kind] || '📦';
            cornerTl.textContent = flagStr ? `${icon} ${flagStr}` : icon;
          }
          const cornerTr = document.createElement('span');
          cornerTr.className = 'tree-card-corner-tr';
          cornerTr.textContent = formatTreeShortTime(n.timestamp);
          preview.append(cornerTl, cornerTr);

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
        } else {
          // Thumbnail-OFF mode: compact pure-text event card (212×102, ZERO empty grey photo box!)
          const headRow = document.createElement('div');
          headRow.className = 'tree-compact-head';
          const rolePill = document.createElement('span');
          rolePill.className =
            'tree-compact-role-pill' +
            (isLiveHead ? ' live' : roleMeta ? ` ${roleMeta.cls}` : '');
          if (isLiveHead) {
            const dot = document.createElement('span');
            dot.className = 'tree-live-dot';
            const lbl = document.createElement('span');
            lbl.textContent = flagStr ? `当前 ${flagStr}` : '当前';
            rolePill.append(dot, lbl);
          } else {
            const badgeText = roleMeta
              ? roleMeta.label
              : TREE_KIND_BADGES[n.kind] || '📦 节点';
            rolePill.textContent = flagStr ? `${badgeText} ${flagStr}` : badgeText;
          }
          const clockEl = document.createElement('span');
          clockEl.className = 'tree-compact-clock';
          clockEl.textContent = formatTreeShortTime(n.timestamp);
          headRow.append(rolePill, clockEl);

          const titleEl = document.createElement('div');
          titleEl.className = 'tree-compact-title';
          titleEl.textContent = n.label || n.nodeId;

          const sumEl = document.createElement('div');
          sumEl.className = 'tree-compact-summary';
          sumEl.textContent =
            n.mergeSummary ||
            n.coreEventSummary ||
            (branch && branch.premise ? `前提：${branch.premise}` : '') ||
            n.note ||
            branchLabel;

          const metaRow = document.createElement('div');
          metaRow.className = 'tree-compact-meta';
          const harnessText =
            (n.agent && (n.agent.label || n.agent.harness)) ||
            (branch && branch.assignedHarness && (branch.assignedHarness.label || branch.assignedHarness.harness)) ||
            null;
          if (harnessText) {
            const hChip = document.createElement('span');
            hChip.className = 'tree-compact-harness';
            hChip.textContent = `🤖 ${harnessText}`;
            metaRow.appendChild(hChip);
          }
          const files = Array.isArray(n.keyFiles) ? n.keyFiles.filter(Boolean).slice(0, 2) : [];
          for (const f of files) {
            const fChip = document.createElement('span');
            fChip.className = 'tree-card-file-chip';
            fChip.textContent = String(f);
            metaRow.appendChild(fChip);
          }
          const seqEl = document.createElement('span');
          seqEl.className = 'tree-compact-seq';
          seqEl.textContent = `#${n.seq}`;
          metaRow.appendChild(seqEl);

          card.append(headRow, titleEl, sumEl, metaRow);
        }

        if (mergePickIdx >= 0) {
          const aliasBadge = document.createElement('span');
          aliasBadge.className = 'tree-card-merge-badge';
          aliasBadge.textContent = MERGE_ALIASES[mergePickIdx] || String(mergePickIdx + 1);
          card.appendChild(aliasBadge);
        }

        card.addEventListener('click', () => {
          if (treeMergeSelectMode) {
            toggleMergeNodeSelection(n.nodeId);
            return;
          }
          selectInlineTreeNode(n.nodeId);
        });
        card.addEventListener('dblclick', (ev) => {
          if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
          if (treeMergeSelectMode || treeActionBusy) return;
          selectInlineTreeNode(n.nodeId);
          openNodeQuickEdit(n, branch);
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

    // 5. Right-column Selected Node Comparison Card + Minimalist Bottom Action Bar
    if (!selectedNode) {
      const isStale = Boolean(missingSelectedId);
      renderTreeSelectedPreview(null, liveBranch, false, isStale, thumbsOn);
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
      treeNodeEditState = null;
      treeNodeConfirmState = null;
      renderNodeEditAndConfirmBars(nodes, branchById, hasRecovery);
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
    renderTreeSelectedPreview(selectedNode, selBranch || { label: selBranchLabel }, isLiveHead, false, thumbsOn);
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

    // Update node secondary menu (Edit / Star / Reject / Delete / Prune Branch)
    const liveBranchNodeCount = nodes.filter((n) => n && n.branchId === pos.liveBranchId).length;
    const isOnlyLiveBranchNode = isSameLiveBranch && liveBranchNodeCount <= 1;
    const isSlotProtectedNode = expSlots.some(
      (s) =>
        s &&
        s.status === 'active' &&
        (s.baseNodeId === selectedNode.nodeId || s.lastSealedNodeId === selectedNode.nodeId),
    );
    const branchHasActiveSlot = expSlots.some(
      (s) => s && s.status === 'active' && s.branchId === selectedNode.branchId,
    );
    if (btnTreeNodeMore) {
      btnTreeNodeMore.classList.remove('hidden');
      btnTreeNodeMore.disabled = treeActionBusy;
    }
    if (btnTreeNodeEdit) {
      btnTreeNodeEdit.disabled = treeActionBusy;
    }
    if (btnTreeNodeStar) {
      btnTreeNodeStar.textContent = selectedNode.starred ? '★ 取消星标' : '⭐ 星标保活';
    }
    if (btnTreeNodeReject) {
      btnTreeNodeReject.textContent = selectedNode.rejected ? '🚫 取消否决' : '🚫 标记否决';
    }
    if (btnTreeNodeDelete) {
      const canDeleteNode =
        !treeActionBusy && !hasRecovery && !isLiveHead && !isOnlyLiveBranchNode && !isSlotProtectedNode;
      btnTreeNodeDelete.disabled = !canDeleteNode;
      btnTreeNodeDelete.title = isLiveHead
        ? '当前活跃头节点不可删除（请先切换分支或创建新节点）'
        : isOnlyLiveBranchNode
          ? '活跃分支仅剩最后一个节点，不可删除'
          : isSlotProtectedNode
            ? '该节点正被活跃探索槽引用，请先释放对应探索槽'
            : hasRecovery
              ? '待恢复核对锁定期间禁止删除节点'
              : '安全删除此节点（子节点将自动重接到父节点）';
    }
    if (btnTreeBranchPrune) {
      btnTreeBranchPrune.classList.toggle('hidden', isSameLiveBranch);
      const canPruneBranch = !treeActionBusy && !hasRecovery && !isSameLiveBranch && !branchHasActiveSlot;
      btnTreeBranchPrune.disabled = !canPruneBranch;
      btnTreeBranchPrune.title = isSameLiveBranch
        ? '当前活跃分支不可剪除'
        : branchHasActiveSlot
          ? '该分支仍有活跃探索槽占用，请先在「🤖 自主探索」释放槽位'
          : hasRecovery
            ? '待恢复核对锁定期间禁止剪除分支'
            : `剪掉整条非活跃分支「${selBranchLabel}」（依赖分支自动重接到分叉点）`;
    }
    renderNodeEditAndConfirmBars(nodes, branchById, hasRecovery);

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
    if (!vm) return '隔离 macOS 虚拟桌面 — 点击按钮一键部署或管理共享文件夹';
    if (vm.handoffRecordWriteFailed) {
      return vm.handoffRecordError || '⚠️ 这次修改未写入交接记录（请人工确认交接摘要）';
    }
    if (treeToastText) return treeToastText;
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
    treeNodeEditState = null;
    treeNodeConfirmState = null;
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
      const next = latestVm.treeThumbnailsEnabled !== true;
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

  if (macosTreeStage && typeof macosTreeStage.addEventListener === 'function') {
    macosTreeStage.addEventListener(
      'mousedown',
      (e) => {
        const rawTarget = e?.target;
        const editable =
          rawTarget && typeof rawTarget.closest === 'function'
            ? rawTarget.closest('input, textarea, select')
            : null;
        if (editable && currentSurface === 'macos' && latestVm && latestVm.processTreeOpen) {
          window.__batonpassGlass?.focusProcessTreeInput?.();
        }
      },
      true,
    );
  }

  if (typeof document.addEventListener === 'function') {
    document.addEventListener('click', () => {
      closeTreePopovers();
    });
    document.addEventListener('keydown', (e) => {
      if (!e || e.isComposing || currentSurface !== 'macos' || !latestVm || !latestVm.processTreeOpen) return;
      if (e.key === 'Escape') {
        if (treeNodeConfirmState) {
          treeNodeConfirmState = null;
          if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
          return;
        }
        if (treeNodeEditState) {
          treeNodeEditState = null;
          if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
          return;
        }
        if (treeMergePreviewOpen) {
          treeMergePreviewOpen = false;
          if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
          return;
        }
        if (treeActiveDrawer) {
          treeActiveDrawer = null;
          if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
          return;
        }
        if (treeMergeSelectMode) {
          treeMergeSelectMode = false;
          treeMergeSelectedIds = [];
          if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
          return;
        }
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

  // -------------------------------------------------------------------------
  // Stage 7: Unified Process Tree Inline Collaboration & Three-Layer Merge
  // -------------------------------------------------------------------------

  function syncActiveMergePlan(plan) {
    const prevMergeId = treeActiveMergePlan && treeActiveMergePlan.mergeId ? treeActiveMergePlan.mergeId : null;
    const nextMergeId = plan && plan.mergeId ? plan.mergeId : null;
    const samePlan = Boolean(prevMergeId && nextMergeId && prevMergeId === nextMergeId);
    treeActiveMergePlan = plan || null;
    treeMergeSelectedPaths = new Set();
    if (!samePlan) {
      treeMergeConflictChoices = new Map();
      treeMergeDiffsExpanded = false;
      treeStewardImpactMap = null;
      treeStewardDeltaBriefText = null;
      treeStewardDeltaBriefSummary = null;
      treeImpactInlineEditId = null;
      treeChannelAPanelOpen = false;
      treeChannelAManifest = null;
      treeChannelAExcludedPaths = new Set();
      treeChannelAConsentChecked = false;
    }
    if (plan && Array.isArray(plan.filePlans)) {
      for (const fp of plan.filePlans) {
        if (fp && fp.selected !== false) {
          treeMergeSelectedPaths.add(fp.relativePath);
        }
      }
    }
  }

  function toggleMergeNodeSelection(nodeId) {
    if (!nodeId) return;
    const idx = treeMergeSelectedIds.indexOf(nodeId);
    if (idx >= 0) {
      treeMergeSelectedIds.splice(idx, 1);
    } else if (treeMergeSelectedIds.length < MERGE_ALIASES.length) {
      treeMergeSelectedIds.push(nodeId);
    } else {
      setInlineTreeToast(`最多同时勾选 ${MERGE_ALIASES.length} 个合并节点`);
    }
    if (latestVm && latestVm.processTreeOpen) {
      renderInlineProcessTree(latestVm);
    }
  }

  async function refreshTreeWorkspaceFiles() {
    const bridge = window.__batonpassGlass;
    const fn = bridge?.vmTreeListWorkspaceFiles;
    if (typeof fn !== 'function') return;
    try {
      const res = await fn();
      const list =
        res && res.ok
          ? Array.isArray(res.workspaceFiles)
            ? res.workspaceFiles
            : Array.isArray(res.files)
              ? res.files
              : null
          : null;
      if (list) {
        treeWorkspaceFiles = list;
      }
    } catch {}
    if (latestVm && latestVm.processTreeOpen) {
      renderInlineProcessTree(latestVm);
    }
  }

  function renderStage7DrawersAndBars(vm, nodes, branchById, expPolicy, expSlots, hasRecovery) {
    // 1. Exploration slots & policy drawer
    if (treeExploreDrawerEl) {
      treeExploreDrawerEl.classList.toggle('hidden', treeActiveDrawer !== 'explore');
      if (treeActiveDrawer === 'explore') {
        if (treeExploreDrawerTitleEl) {
          const maxS = typeof expPolicy.maxConcurrentSlots === 'number' ? expPolicy.maxConcurrentSlots : 4;
          treeExploreDrawerTitleEl.textContent = `🤖 多 Harness 并行探索槽（上限 ${maxS} 槽）`;
        }
        if (btnTreeExplorePolicyFlip) {
          btnTreeExplorePolicyFlip.textContent = expPolicy.enabled ? '关闭自主探索' : '开启自主探索';
          btnTreeExplorePolicyFlip.disabled = treeActionBusy;
        }
        if (treeExploreSlotListEl) {
          treeExploreSlotListEl.textContent = '';
          const activeSlots = expSlots.filter((s) => s && s.status === 'active');
          if (activeSlots.length === 0) {
            const empty = document.createElement('span');
            empty.className = 'tree-drawer-note';
            empty.textContent = '当前没有活跃探索槽。点「🌿 分一路试试 → 🧪 开探索槽」或允许 Agent 通过 bp explore 创建。';
            treeExploreSlotListEl.appendChild(empty);
          } else {
            for (const slot of activeSlots) {
              const chip = document.createElement('div');
              chip.className = 'tree-slot-chip';
              const hLabel =
                slot.assignedHarness && (slot.assignedHarness.label || slot.assignedHarness.harness)
                  ? `🤖 ${slot.assignedHarness.label || slot.assignedHarness.harness} · `
                  : '';
              const txt = document.createElement('span');
              txt.textContent = `${hLabel}${slot.branchLabel || slot.mountName}（${slot.premise || '探索中'} · ${slot.changedFileCount || 0} 改动）`;
              const relBtn = document.createElement('button');
              relBtn.type = 'button';
              relBtn.className = 'tree-tiny-btn danger';
              relBtn.textContent = '释放槽位';
              relBtn.disabled = treeActionBusy;
              relBtn.addEventListener('click', async () => {
                if (treeActionBusy) return;
                treeActionBusy = true;
                if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
                try {
                  const res = await window.__batonpassGlass?.vmTreeReleaseExploreSlot?.(slot.slotId, {
                    reason: '宿主机过程树手动释放探索槽',
                  });
                  setInlineTreeToast(res && res.ok ? `🧪 已释放探索槽 ${slot.branchLabel || slot.slotId}` : res?.error || '释放探索槽失败');
                } catch (err) {
                  setInlineTreeToast(String(err));
                } finally {
                  treeActionBusy = false;
                  if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
                }
              });
              chip.append(txt, relBtn);
              treeExploreSlotListEl.appendChild(chip);
            }
          }
        }
      }
    }

    // 1b. Stage 8A: Tree Steward Drawer (Policy / Task Scopes / Channel A LLM / Audit)
    renderStewardDrawer(vm, nodes, hasRecovery);

    // 2. M1 One-click Host Edit file picker drawer (zero manual path typing)
    if (treeHostEditDrawerEl) {
      treeHostEditDrawerEl.classList.toggle('hidden', treeActiveDrawer !== 'host_edit');
      if (treeActiveDrawer === 'host_edit' && treeHostFilePillsEl) {
        treeHostFilePillsEl.textContent = '';
        if (treeWorkspaceFiles.length === 0) {
          const empty = document.createElement('span');
          empty.className = 'tree-drawer-note';
          empty.textContent = '共享目录中暂未发现可编辑文件（点击右上角「↻ 刷新文件」或在 VM 设置授权可写目录）。';
          treeHostFilePillsEl.appendChild(empty);
        } else {
          for (const wf of treeWorkspaceFiles.slice(0, 16)) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'tree-tiny-btn sky';
            const displayName = wf.relativePath || wf.fileName || '工作表';
            btn.textContent = `📄 ${wf.mountName ? `${wf.mountName}/` : ''}${displayName}`;
            btn.disabled = treeActionBusy;
            btn.addEventListener('click', async () => {
              if (treeActionBusy) return;
              treeActionBusy = true;
              if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
              try {
                const res = await window.__batonpassGlass?.vmTreeHostEditStart?.({
                  grantId: wf.grantId,
                  relativePath: wf.relativePath,
                  nodeId: selectedTreeNodeId || undefined,
                  targetLabel: wf.fileName || displayName,
                  scopeSummary: '仅这次拜访',
                  openInHostApp: true,
                });
                if (res && res.ok) {
                  treeActiveHostCopy = res.session || treeActiveHostCopy;
                  treeHostCopySummary = null;
                  treeActiveDrawer = null;
                  setInlineTreeToast(`✏️ 已在宿主机打开私有副本「${wf.fileName || displayName}」（Guest 仍为整席互斥，第二站继续运行）`);
                } else {
                  setInlineTreeToast(res?.error || '创建宿主副本失败');
                }
              } catch (err) {
                setInlineTreeToast(String(err));
              } finally {
                treeActionBusy = false;
                if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
              }
            });
            treeHostFilePillsEl.appendChild(btn);
          }
        }
      }
    }

    // 3. M2 One-sentence premise fork drawer
    if (treeForkRouteDrawerEl) {
      treeForkRouteDrawerEl.classList.toggle('hidden', treeActiveDrawer !== 'fork_route');
      if (treeActiveDrawer === 'fork_route' && treeForkFileSelectEl) {
        const prevVal = treeForkFileSelectEl.value;
        treeForkFileSelectEl.textContent = '';
        if (treeWorkspaceFiles.length === 0) {
          const opt = document.createElement('option');
          opt.value = '';
          opt.textContent = '自动使用当前工作表';
          treeForkFileSelectEl.appendChild(opt);
        } else {
          for (const wf of treeWorkspaceFiles.slice(0, 20)) {
            const opt = document.createElement('option');
            opt.value = `${wf.grantId || ''}::${wf.relativePath || wf.fileName || ''}`;
            opt.textContent = `${wf.mountName ? `${wf.mountName}/` : ''}${wf.relativePath || wf.fileName}`;
            treeForkFileSelectEl.appendChild(opt);
          }
          if (prevVal) treeForkFileSelectEl.value = prevVal;
        }
        if (btnTreeForkCandidateGo) btnTreeForkCandidateGo.disabled = treeActionBusy || hasRecovery;
        if (btnTreeForkSlotGo) btnTreeForkSlotGo.disabled = treeActionBusy || hasRecovery;
      }
    }

    // 4. M1 Minimalist Floating Handback Bar
    const showHandback = Boolean(
      treeActiveHostCopy &&
        treeActiveHostCopy.status !== 'committed' &&
        treeActiveHostCopy.status !== 'discarded',
    );
    if (treeHandbackFloatEl) {
      treeHandbackFloatEl.classList.toggle('hidden', !showHandback);
      if (showHandback) {
        if (treeHandbackSummaryEl) {
          treeHandbackSummaryEl.textContent =
            treeHostCopySummary ||
            `${treeActiveHostCopy.targetLabel || '宿主副本'} 编辑中（${treeActiveHostCopy.scopeSummary || '仅这次拜访'}）— 保存后点「交还」写回共享文件`;
        }
        if (treeHandbackDemoStatusEl) {
          treeHandbackDemoStatusEl.textContent = treeActiveHostCopy.demoTrialCopyPath
            ? '已创建示范试验副本（仅作用于此副本，不自动推广范围）'
            : '尚未创建示范副本';
        }
        if (btnTreeHandbackOpen) btnTreeHandbackOpen.disabled = treeActionBusy;
        if (btnTreeHandbackPreview) btnTreeHandbackPreview.disabled = treeActionBusy;
        if (btnTreeHandbackCommit) btnTreeHandbackCommit.disabled = treeActionBusy || hasRecovery;
        if (btnTreeHandbackDiscard) btnTreeHandbackDiscard.disabled = treeActionBusy;
        if (btnTreeHandbackDemoCopy) btnTreeHandbackDemoCopy.disabled = treeActionBusy;
      }
    }

    // 5. Stage 7 Natural-Language Multi-Node Merge Bar
    if (treeMergeBarEl) {
      treeMergeBarEl.classList.toggle('hidden', !treeMergeSelectMode);
      if (treeMergeSelectMode) {
        if (treeMergeSelectedChipsEl) {
          treeMergeSelectedChipsEl.textContent = '';
          if (treeMergeSelectedIds.length === 0) {
            const hint = document.createElement('span');
            hint.className = 'tree-drawer-note';
            hint.textContent = '请依次点击上方 2 张及以上节点卡片打上 A / B / C 编号';
            treeMergeSelectedChipsEl.appendChild(hint);
          } else {
            treeMergeSelectedIds.forEach((nid, i) => {
              const foundNode = nodes.find((x) => x && x.nodeId === nid);
              const alias = MERGE_ALIASES[i] || String(i + 1);
              const chip = document.createElement('span');
              chip.className = 'tree-merge-node-chip';
              chip.textContent = `${alias}: ${foundNode ? `#${foundNode.seq} ${foundNode.label}` : nid}`;
              treeMergeSelectedChipsEl.appendChild(chip);
            });
          }
        }
        if (btnTreeMergePreview) {
          btnTreeMergePreview.disabled = treeActionBusy || hasRecovery || treeMergeSelectedIds.length < 2;
        }
        if (btnTreeMergeAgent) {
          btnTreeMergeAgent.disabled = treeActionBusy || hasRecovery || treeMergeSelectedIds.length < 2;
        }
      }
    }

    // 6. Stage 7 Inline Multi-Node Merge Preview Overlay
    renderMultiMergePreviewOverlay(hasRecovery);
    void vm;
    void branchById;
  }

  function renderMultiMergePreviewOverlay(hasRecovery) {
    if (!treeMergePreviewDrawerEl) return;
    const plan = treeActiveMergePlan;
    const visible = Boolean(treeMergePreviewOpen && plan);
    treeMergePreviewDrawerEl.classList.toggle('hidden', !visible);
    if (!visible || !plan) return;

    if (treeMergePreviewTitleEl) {
      const nodeNames = Array.isArray(plan.selectedNodes)
        ? plan.selectedNodes.map((n) => `${n.alias}(${n.nodeLabel})`).join(' + ')
        : '';
      treeMergePreviewTitleEl.textContent = `🔀 多节点三层合并方案：${nodeNames || plan.mergeId}`;
    }
    if (treeMergePreviewBadgesEl) {
      const lc = plan.layerCounts || { fileAssembly: 0, structuredDeterministic: 0, agentSemanticSlot: 0, conflicts: 0 };
      treeMergePreviewBadgesEl.textContent =
        `L1 文件:${lc.fileAssembly || 0} · L2 结构:${lc.structuredDeterministic || 0} · L3 语义:${lc.agentSemanticSlot || 0} · 冲突:${lc.conflicts || 0}`;
    }

    const activeSlot = plan.agentMergeSlot || null;
    const staleReasons = Array.isArray(plan.staleReasons)
      ? plan.staleReasons.filter((r) => typeof r === 'string' && r.trim().length > 0)
      : [];
    const hasStaleReasons = staleReasons.length > 0;
    const isNoEffectiveChanges = Boolean(activeSlot && activeSlot.noEffectiveChanges === true);
    const baseMode = plan.baseResolutionMode || 'unique_lca';
    const hasBaseResolutionWarn =
      baseMode === 'ambiguous_lca' || baseMode === 'disjoint_side_by_side';

    // Stage 7.3 P0-1 & P1-1: Top-of-preview alert banner (staleReasons / noEffectiveChanges / LCA certainty)
    if (treeMergeStatusAlertsEl) {
      treeMergeStatusAlertsEl.textContent = '';
      const hasAlerts = hasStaleReasons || isNoEffectiveChanges || hasBaseResolutionWarn;
      treeMergeStatusAlertsEl.classList.toggle('hidden', !hasAlerts);
      if (hasStaleReasons) {
        const box = document.createElement('div');
        box.className = 'tree-merge-status-alert danger';
        const title = document.createElement('strong');
        title.textContent = '⚠️ 当前核验快照已失效，请重新核验后再确认合入：';
        box.appendChild(title);
        for (const reason of staleReasons) {
          const row = document.createElement('div');
          row.textContent = `• ${reason}`;
          box.appendChild(row);
        }
        treeMergeStatusAlertsEl.appendChild(box);
      }
      if (isNoEffectiveChanges) {
        const box = document.createElement('div');
        box.className = 'tree-merge-status-alert warn';
        const title = document.createElement('strong');
        title.textContent = 'ℹ️ 当前融合输出相对目标主线无有效文件改动（无变化）';
        const detail = document.createElement('div');
        detail.textContent =
          'output/ 与当前目标主线内容一致，为避免空提交已暂停合入按钮；请先确认 Agent 是否写入了预期改动后重新核验。';
        box.append(title, detail);
        treeMergeStatusAlertsEl.appendChild(box);
      }
      if (hasBaseResolutionWarn) {
        const box = document.createElement('div');
        box.className = 'tree-merge-status-alert info';
        const title = document.createElement('strong');
        title.textContent =
          baseMode === 'ambiguous_lca'
            ? '⚠️ 共同基线存在多解（ambiguous_lca）'
            : '⚠️ 所选节点无共同祖先（disjoint_side_by_side）';
        const detail = document.createElement('div');
        detail.textContent =
          baseMode === 'ambiguous_lca'
            ? '所选节点在 DAG 中存在多个最低共同祖先，请逐项核对下方差异后再决定保留内容。'
            : '所选节点缺少可证明的共同祖先，当前仅作并排比较展示，请人工逐项确认取舍。';
        box.append(title, detail);
        treeMergeStatusAlertsEl.appendChild(box);
      }
    }

    // Parsed natural-language rules (auditable transparency)
    if (treeMergeRulesBoxEl) {
      const rules = Array.isArray(plan.parsedRules) ? plan.parsedRules : [];
      treeMergeRulesBoxEl.classList.toggle('hidden', rules.length === 0);
      treeMergeRulesBoxEl.textContent = '';
      if (rules.length > 0) {
        const title = document.createElement('strong');
        title.textContent = `指令解析（原话：「${plan.instruction || ''}」）：`;
        treeMergeRulesBoxEl.appendChild(title);
        for (const r of rules) {
          const row = document.createElement('div');
          const targetPart = r.targetAlias ? `→ 节点 ${r.targetAlias}` : '→ 全局规则';
          const intentPart = r.intent === 'exclude' ? '排除' : r.intent === 'prefer' ? '保留/取用' : '说明';
          const kwParts = [...(r.fileKeywords || []), ...(r.fieldKeywords || [])].join('、');
          row.textContent = `• [${intentPart}] ${targetPart}${kwParts ? ` (${kwParts})` : ''} — ${r.rawClause}`;
          treeMergeRulesBoxEl.appendChild(row);
        }
      }
    }

    // Active human decision conflicts (NEVER auto-revert)
    if (treeMergeDecisionConflictsEl) {
      const dcs = Array.isArray(plan.decisionConflicts) ? plan.decisionConflicts : [];
      treeMergeDecisionConflictsEl.classList.toggle('hidden', dcs.length === 0);
      treeMergeDecisionConflictsEl.textContent = '';
      if (dcs.length > 0) {
        const hdr = document.createElement('strong');
        hdr.textContent = '⚠️ 与活跃人类决定存在差异（仅指出差异，绝不静默改回）：';
        treeMergeDecisionConflictsEl.appendChild(hdr);
        for (const dc of dcs) {
          const line = document.createElement('div');
          line.textContent = `• ${dc.summary || dc.decisionId}：已确认=${dc.decisionValue} vs 候选=${dc.incomingValue} — ${dc.message || ''}`;
          treeMergeDecisionConflictsEl.appendChild(line);
        }
      }
    }

    // Stage 8A: Codex §4 Decision Impact Map & Mid-Flight Human Revision Panel
    renderMergeImpactPanel(plan, hasRecovery);

    // File & Cell Checkbox Table
    let unresolvedConflicts = 0;
    if (treeMergeFilesListEl) {
      treeMergeFilesListEl.textContent = '';
      const filePlans = Array.isArray(plan.filePlans) ? plan.filePlans : [];
      if (filePlans.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'tree-drawer-note';
        empty.textContent = '所选节点相对共同基线没有可合并的文件差异。';
        treeMergeFilesListEl.appendChild(empty);
      }
      for (const fp of filePlans) {
        const card = document.createElement('div');
        card.className = 'tree-merge-file-card';

        const head = document.createElement('div');
        head.className = 'tree-merge-file-head';
        const left = document.createElement('div');
        left.className = 'tree-merge-file-left';

        const cb = document.createElement('input');
        cb.type = 'checkbox';
        const isChecked = treeMergeSelectedPaths.has(fp.relativePath);
        cb.checked = isChecked;
        cb.addEventListener('change', async () => {
          if (cb.checked) {
            treeMergeSelectedPaths.add(fp.relativePath);
          } else {
            treeMergeSelectedPaths.delete(fp.relativePath);
          }
          renderMultiMergePreviewOverlay(hasRecovery);
          try {
            const res = await window.__batonpassGlass?.vmTreeInvoke?.({
              action: 'tree_toggle_merge_file',
              mergeId: plan.mergeId,
              relativePath: fp.relativePath,
              selected: cb.checked,
            });
            if (res && res.ok && res.plan) {
              syncActiveMergePlan(res.plan);
              renderMultiMergePreviewOverlay(hasRecovery);
            }
          } catch {}
        });

        const pathSpan = document.createElement('span');
        pathSpan.className = 'tree-merge-file-path';
        pathSpan.textContent = fp.relativePath;

        const layerPill = document.createElement('span');
        layerPill.className = 'tree-summary-pill';
        layerPill.textContent = MERGE_LAYER_LABELS[fp.layer] || fp.layer;

        left.append(cb, pathSpan, layerPill);

        const right = document.createElement('span');
        right.className = 'tree-drawer-note';
        right.textContent = fp.chosenAlias
          ? `取自节点 ${fp.chosenAlias} · ${fp.reason || ''}`
          : fp.reason || fp.action;

        head.append(left, right);
        card.appendChild(head);

        // Layer 2 .xlsx cell-level table (zero manual visitId/companyId typing!)
        const xlsxCells = Array.isArray(fp.xlsxCellPlans) ? fp.xlsxCellPlans : [];
        if (xlsxCells.length > 0 && isChecked) {
          const tbl = document.createElement('table');
          tbl.className = 'tree-merge-cells-table';
          const thead = document.createElement('thead');
          const htr = document.createElement('tr');
          for (const h of ['业务对象', '字段', '基线', '目标', '候选来源', '判定 / 冲突选择']) {
            const th = document.createElement('th');
            th.textContent = h;
            htr.appendChild(th);
          }
          thead.appendChild(htr);
          const tbody = document.createElement('tbody');
          for (const cell of xlsxCells) {
            const tr = document.createElement('tr');
            const cKey = `${fp.relativePath}::${cell.visitId}:${cell.companyId}:${cell.field}`;
            const cols = [
              `${cell.visitId} / ${cell.companyId}`,
              cell.field,
              cell.baseValue ?? '',
              cell.targetValue ?? '',
              cell.sourceValue ?? '',
            ];
            for (const val of cols) {
              const td = document.createElement('td');
              td.textContent = String(val);
              tr.appendChild(td);
            }
            const actTd = document.createElement('td');
            if (cell.outcome === 'hold_conflict') {
              const chosen = treeMergeConflictChoices.get(cKey);
              if (!chosen) unresolvedConflicts += 1;
              const sel = document.createElement('select');
              sel.className = 'tree-inline-select';
              const o0 = document.createElement('option');
              o0.value = '';
              o0.textContent = '⚠️ 冲突待选择…';
              const o1 = document.createElement('option');
              o1.value = 'keep_target';
              o1.textContent = `保留目标：${cell.targetValue}`;
              const o2 = document.createElement('option');
              o2.value = 'take_source';
              o2.textContent = `采用来源：${cell.sourceValue}`;
              sel.append(o0, o1, o2);
              sel.value = chosen ? chosen.choice : '';
              sel.addEventListener('change', async () => {
                if (sel.value) {
                  treeMergeConflictChoices.set(cKey, { choice: sel.value });
                  renderMultiMergePreviewOverlay(hasRecovery);
                  try {
                    const res = await window.__batonpassGlass?.vmTreeInvoke?.({
                      action: 'tree_resolve_merge_conflict',
                      mergeId: plan.mergeId,
                      relativePath: fp.relativePath,
                      key: `${cell.visitId}:${cell.companyId}:${cell.field}`,
                      choice: sel.value,
                    });
                    if (res && res.ok && res.plan) {
                      syncActiveMergePlan(res.plan);
                      renderMultiMergePreviewOverlay(hasRecovery);
                    }
                  } catch {}
                } else {
                  treeMergeConflictChoices.delete(cKey);
                  renderMultiMergePreviewOverlay(hasRecovery);
                }
              });
              actTd.appendChild(sel);
            } else {
              actTd.textContent = cell.chosenValue !== undefined ? `✅ ${cell.chosenValue}` : cell.outcome;
            }
            tr.appendChild(actTd);
            tbody.appendChild(tr);
          }
          tbl.append(thead, tbody);
          card.appendChild(tbl);
        }

        // Layer 2 JSON / Markdown section table
        const sections = Array.isArray(fp.structuredSectionPlans) ? fp.structuredSectionPlans : [];
        if (sections.length > 0 && isChecked) {
          const tbl = document.createElement('table');
          tbl.className = 'tree-merge-cells-table';
          const thead = document.createElement('thead');
          const htr = document.createElement('tr');
          for (const h of ['键 / 章节', '基线', '各节点值', '判定 / 冲突选择']) {
            const th = document.createElement('th');
            th.textContent = h;
            htr.appendChild(th);
          }
          thead.appendChild(htr);
          const tbody = document.createElement('tbody');
          for (const sec of sections) {
            const tr = document.createElement('tr');
            const sKey = `${fp.relativePath}::${sec.sectionKey}`;
            const tdKey = document.createElement('td');
            tdKey.textContent = sec.sectionKey;
            const tdBase = document.createElement('td');
            tdBase.textContent = String(sec.baseValue ?? '').slice(0, 48);
            const tdVals = document.createElement('td');
            const nodeEntries = sec.nodeValues && typeof sec.nodeValues === 'object' ? Object.entries(sec.nodeValues) : [];
            tdVals.textContent = nodeEntries.map(([k, v]) => `${k}=${String(v).slice(0, 32)}`).join(' | ');
            const tdAct = document.createElement('td');
            if (sec.outcome === 'hold_conflict') {
              const chosen = treeMergeConflictChoices.get(sKey);
              if (!chosen) unresolvedConflicts += 1;
              const sel = document.createElement('select');
              sel.className = 'tree-inline-select';
              const o0 = document.createElement('option');
              o0.value = '';
              o0.textContent = '⚠️ 冲突待选择…';
              sel.appendChild(o0);
              for (const [nodeRef, val] of nodeEntries) {
                const o = document.createElement('option');
                o.value = nodeRef;
                o.textContent = `取 ${nodeRef}：${String(val).slice(0, 28)}`;
                sel.appendChild(o);
              }
              sel.value = chosen ? chosen.nodeId || chosen.choice || '' : '';
              sel.addEventListener('change', async () => {
                if (sel.value) {
                  treeMergeConflictChoices.set(sKey, { choice: 'take_node', nodeId: sel.value });
                  renderMultiMergePreviewOverlay(hasRecovery);
                  try {
                    const res = await window.__batonpassGlass?.vmTreeInvoke?.({
                      action: 'tree_resolve_merge_conflict',
                      mergeId: plan.mergeId,
                      relativePath: fp.relativePath,
                      key: sec.sectionKey,
                      choice: sel.value,
                    });
                    if (res && res.ok && res.plan) {
                      syncActiveMergePlan(res.plan);
                      renderMultiMergePreviewOverlay(hasRecovery);
                    }
                  } catch {}
                } else {
                  treeMergeConflictChoices.delete(sKey);
                  renderMultiMergePreviewOverlay(hasRecovery);
                }
              });
              tdAct.appendChild(sel);
            } else {
              tdAct.textContent = sec.chosenValue !== undefined ? `✅ ${String(sec.chosenValue).slice(0, 40)}` : sec.outcome;
            }
            tr.append(tdKey, tdBase, tdVals, tdAct);
            tbody.appendChild(tr);
          }
          tbl.append(thead, tbody);
          card.appendChild(tbl);
        }

        treeMergeFilesListEl.appendChild(card);
      }
    }

    // Layer 3 Agent Semantic Slot box (ALWAYS available as explicit deep-fusion upgrade even on .md/.json!)
    let waitingLayer3 = false;
    if (treeMergeLayer3BoxEl) {
      const slot = plan.agentMergeSlot || null;
      const needsL3 = Boolean(plan.requiresAgentSlot) || plan.mergeMode === 'agent_semantic' || Boolean(slot);
      const canOfferUpgrade = !needsL3 && plan.status !== 'committed' && plan.status !== 'cancelled';
      treeMergeLayer3BoxEl.classList.toggle('hidden', !needsL3 && !canOfferUpgrade);
      treeMergeLayer3BoxEl.textContent = '';

      if (canOfferUpgrade) {
        const head = document.createElement('strong');
        head.textContent = '🤖 需要跨文件内容深度融合？（当前为 Layer 1/2 机械拼装，不理解业务矛盾）';
        const desc = document.createElement('div');
        desc.textContent =
          '若希望将各分支的文案、议程、配置与预算真正融合成自洽版本，可一键开启 Layer 3 隔离融合槽，交由虚拟机内 Agent（如 DSH）语义融合，再由宿主机核验并经你确认落主线。';
        const upgradeBtn = document.createElement('button');
        upgradeBtn.type = 'button';
        upgradeBtn.className = 'tree-tiny-btn violet';
        upgradeBtn.textContent = '🤖 升级为 Agent 深度语义融合（Layer 3）';
        upgradeBtn.disabled = treeActionBusy || hasRecovery;
        upgradeBtn.addEventListener('click', async () => {
          if (treeActionBusy || hasRecovery) return;
          treeActionBusy = true;
          renderMultiMergePreviewOverlay(hasRecovery);
          try {
            const instruction = (treeMergeInstructionEl?.value || plan.instruction || '').trim();
            const res = await window.__batonpassGlass?.vmTreePromoteMergeToAgent?.(
              plan.mergeId,
              instruction,
            );
            if (res && res.ok) {
              if (res.plan) syncActiveMergePlan(res.plan);
              else if (res.slot) plan.agentMergeSlot = res.slot;
              setInlineTreeToast(
                res.clipboardSync?.guestSynced
                  ? '🤖 已开隔离融合槽并同步指令到虚拟机剪贴板 — 返回桌面到 DSH 按 ⌘V 发送即可'
                  : '🤖 已开隔离融合槽（只读 inputs/ + 可写 output/），已写入 bp.context 等待 Agent 融合',
              );
            } else {
              setInlineTreeToast(res?.error || '升级为 Agent 深度融合失败');
            }
          } catch (err) {
            setInlineTreeToast(String(err));
          } finally {
            treeActionBusy = false;
            renderMultiMergePreviewOverlay(hasRecovery);
          }
        });
        treeMergeLayer3BoxEl.append(head, desc, upgradeBtn);
        appendChannelASectionToLayer3(treeMergeLayer3BoxEl, plan, hasRecovery);
      } else if (needsL3) {
        const head = document.createElement('strong');
        head.textContent =
          '🤖 Layer 3 · Agent 深度语义融合隔离槽（inputs/ 只读，Agent 写 output/，宿主机独立核验后由你确认落主线）';
        treeMergeLayer3BoxEl.appendChild(head);

        if (!slot) {
          waitingLayer3 = true;
          const desc = document.createElement('div');
          desc.textContent =
            '请开启隔离融合槽（只读 inputs/{base,A,B}/ + 任务单 MERGE_BRIEF.md + 独立可写 output/）交由虚拟机内 Harness 语义融合。';
          const openBtn = document.createElement('button');
          openBtn.type = 'button';
          openBtn.className = 'tree-tiny-btn violet';
          openBtn.textContent = '🤖 开隔离融合槽交由 Harness 语义合并';
          openBtn.disabled = treeActionBusy;
          openBtn.addEventListener('click', async () => {
            if (treeActionBusy) return;
            treeActionBusy = true;
            renderMultiMergePreviewOverlay(hasRecovery);
            try {
              const res = await window.__batonpassGlass?.vmTreeOpenAgentMergeSlot?.(plan.mergeId);
              if (res && res.ok) {
                if (res.plan) syncActiveMergePlan(res.plan);
                else if (res.slot) plan.agentMergeSlot = res.slot;
                setInlineTreeToast(
                  res.clipboardSync?.guestSynced
                    ? '🤖 已开融合槽并同步指令到虚拟机剪贴板 — 回 DSH 按 ⌘V 发送即可'
                    : '🤖 已创建隔离融合槽（只读 inputs/ + 可写 output/），等待 Harness 提交产出',
                );
              } else {
                setInlineTreeToast(res?.error || '打开隔离融合槽失败');
              }
            } catch (err) {
              setInlineTreeToast(String(err));
            } finally {
              treeActionBusy = false;
              renderMultiMergePreviewOverlay(hasRecovery);
            }
          });
          treeMergeLayer3BoxEl.append(desc, openBtn);
        } else {
          waitingLayer3 = slot.status !== 'verified_ready' && slot.status !== 'committed';
          const statusLabel =
            slot.status === 'verified_ready'
              ? '✅ 宿主机核验通过 · 可合入主线'
              : slot.status === 'agent_submitted'
                ? '📥 Agent 已提交 · 待宿主机核验'
                : slot.status === 'committed'
                  ? '✅ 已合入主线'
                  : '⏳ 等待虚拟机内 Agent 语义融合（已注入 bp.context）';
          const meta = document.createElement('div');
          meta.textContent = `槽位 ${slot.mountName} · ${statusLabel}`;
          treeMergeLayer3BoxEl.appendChild(meta);

          const briefPathEl = document.createElement('div');
          briefPathEl.className = 'tree-merge-l3-path';
          const briefGuestPath = slot.mergeBriefGuestPath || `${slot.guestRootPath}/inputs/MERGE_BRIEF.md`;
          briefPathEl.textContent = `任务单（只读）：${briefGuestPath}  |  可写输出：${slot.writableOutputGuestPath}`;
          treeMergeLayer3BoxEl.appendChild(briefPathEl);

          if (slot.submittedSummary) {
            const subEl = document.createElement('div');
            const who = slot.submittedBy?.label || slot.submittedBy?.harness || 'Agent';
            subEl.textContent = `📝 ${who} 融合摘要：${slot.submittedSummary}`;
            treeMergeLayer3BoxEl.appendChild(subEl);
          }
          if (slot.verificationSummary) {
            const ver = document.createElement('div');
            ver.textContent = `🛡 宿主机核验：${slot.verificationSummary}`;
            treeMergeLayer3BoxEl.appendChild(ver);
          }
          if (
            slot.status === 'verified_ready' &&
            slot.approvalToken &&
            !hasStaleReasons &&
            !isNoEffectiveChanges
          ) {
            const frozenBadge = document.createElement('div');
            frozenBadge.className = 'tree-merge-frozen-pill';
            const shortDigest =
              typeof slot.frozenCandidateDigest === 'string' && slot.frozenCandidateDigest.length >= 12
                ? ` · 摘要 ${slot.frozenCandidateDigest.slice(0, 12)}`
                : '';
            frozenBadge.textContent = `🔒 已冻结不可变候选版本（仅发布当前审阅版本${shortDigest}）`;
            treeMergeLayer3BoxEl.appendChild(frozenBadge);
          }

          const actionsRow = document.createElement('div');
          actionsRow.className = 'tree-merge-l3-actions';

          if (slot.status !== 'committed' && slot.status !== 'cancelled') {
            const copyBtn = document.createElement('button');
            copyBtn.type = 'button';
            copyBtn.className = 'tree-tiny-btn violet';
            copyBtn.textContent = '📋 复制融合指令到虚拟机剪贴板';
            copyBtn.disabled = treeActionBusy;
            copyBtn.addEventListener('click', async () => {
              if (treeActionBusy) return;
              try {
                const res = await window.__batonpassGlass?.vmTreeSendMergeBriefToGuest?.(plan.mergeId);
                if (res && res.ok) {
                  setInlineTreeToast(
                    res.guestSynced
                      ? '📋 已同步到宿主机与虚拟机剪贴板 — 返回桌面到 DSH 按 ⌘V 发送即可'
                      : '📋 已复制到宿主机剪贴板（虚拟机未连接时可手动粘贴）',
                  );
                } else {
                  setInlineTreeToast(res?.error || '复制融合指令失败');
                }
              } catch (err) {
                setInlineTreeToast(String(err));
              }
            });
            actionsRow.appendChild(copyBtn);
          }

          if (
            slot.status !== 'committed' &&
            slot.status !== 'cancelled' &&
            (waitingLayer3 || hasStaleReasons || isNoEffectiveChanges)
          ) {
            const verBtn = document.createElement('button');
            verBtn.type = 'button';
            verBtn.className = 'tree-tiny-btn sky';
            verBtn.textContent =
              hasStaleReasons || isNoEffectiveChanges ? '🔄 重新核验 Agent 融合产出' : '🔍 核验 Agent 融合产出';
            verBtn.disabled = treeActionBusy;
            verBtn.addEventListener('click', async () => {
              if (treeActionBusy) return;
              treeActionBusy = true;
              renderMultiMergePreviewOverlay(hasRecovery);
              try {
                const res = await window.__batonpassGlass?.vmTreeVerifyAgentMergeSlot?.(plan.mergeId);
                if (res && res.ok) {
                  if (res.plan) syncActiveMergePlan(res.plan);
                  else if (res.slot) plan.agentMergeSlot = res.slot;
                  const updatedSlot = (treeActiveMergePlan && treeActiveMergePlan.agentMergeSlot) || res.slot || slot;
                  if (updatedSlot && updatedSlot.noEffectiveChanges === true) {
                    setInlineTreeToast('ℹ️ 核验完成：融合输出与目标主线无有效改动，未进入可合入状态');
                  } else {
                    setInlineTreeToast('✅ 宿主机已完成融合产出核验并冻结不可变候选，可审阅下方 Diff 并确认合入主线');
                  }
                } else {
                  setInlineTreeToast(res?.error || '核验合入槽产出失败');
                }
              } catch (err) {
                setInlineTreeToast(String(err));
              } finally {
                treeActionBusy = false;
                renderMultiMergePreviewOverlay(hasRecovery);
              }
            });
            actionsRow.appendChild(verBtn);
          }

          if ((actionsRow.children && actionsRow.children.length > 0) || (actionsRow.childNodes && actionsRow.childNodes.length > 0)) {
            treeMergeLayer3BoxEl.appendChild(actionsRow);
          }

          const allVerifiedDiffs = Array.isArray(slot.verifiedFileDiffs) ? slot.verifiedFileDiffs : [];
          const totalDiffCount =
            typeof slot.totalVerifiedDiffCount === 'number' && Number.isFinite(slot.totalVerifiedDiffCount)
              ? Math.max(allVerifiedDiffs.length, Math.floor(slot.totalVerifiedDiffCount))
              : allVerifiedDiffs.length;
          if (allVerifiedDiffs.length > 0 || totalDiffCount > 0) {
            const DIFF_PREVIEW_CAP = 16;
            const diffsHeader = document.createElement('div');
            diffsHeader.className = 'tree-merge-diffs-header';
            diffsHeader.textContent =
              totalDiffCount > allVerifiedDiffs.length
                ? `📋 已核验改动清单：共 ${totalDiffCount} 项（含 ${allVerifiedDiffs.length} 项详细预览）`
                : `📋 已核验改动清单：共 ${totalDiffCount} 项`;
            treeMergeLayer3BoxEl.appendChild(diffsHeader);

            const diffsWrap = document.createElement('div');
            diffsWrap.className = 'tree-merge-verified-diffs';
            const visibleDiffs = treeMergeDiffsExpanded
              ? allVerifiedDiffs
              : allVerifiedDiffs.slice(0, DIFF_PREVIEW_CAP);
            for (const d of visibleDiffs) {
              const item = document.createElement('div');
              item.className = 'tree-merge-diff-item';
              const dHead = document.createElement('div');
              dHead.className = 'tree-merge-diff-head';
              const badge = document.createElement('span');
              const statusCls =
                d.status === 'added'
                  ? 'added'
                  : d.status === 'deleted'
                    ? 'deleted'
                    : d.status === 'unchanged'
                      ? 'unchanged'
                      : 'modified';
              badge.className = `tree-merge-diff-badge ${statusCls}`;
              badge.textContent =
                d.status === 'added'
                  ? '新增'
                  : d.status === 'deleted'
                    ? '删除'
                    : d.status === 'unchanged'
                      ? '无变化'
                      : '修改';
              const fPath = document.createElement('strong');
              fPath.textContent = d.relativePath;
              const sum = document.createElement('span');
              sum.textContent = `· ${d.summary}`;
              dHead.append(badge, fPath, sum);
              item.appendChild(dHead);
              if (Array.isArray(d.previewLines) && d.previewLines.length > 0) {
                const snip = document.createElement('div');
                snip.className = 'tree-merge-diff-snippet';
                snip.textContent = d.previewLines.join('\n');
                item.appendChild(snip);
              }
              diffsWrap.appendChild(item);
            }
            treeMergeLayer3BoxEl.appendChild(diffsWrap);

            if (allVerifiedDiffs.length > DIFF_PREVIEW_CAP || totalDiffCount > DIFF_PREVIEW_CAP) {
              const toggleBtn = document.createElement('button');
              toggleBtn.type = 'button';
              toggleBtn.id = 'btn-tree-merge-diffs-toggle';
              toggleBtn.className = 'tree-tiny-btn sky tree-merge-diffs-toggle';
              if (allVerifiedDiffs.length > DIFF_PREVIEW_CAP) {
                toggleBtn.textContent = treeMergeDiffsExpanded
                  ? `收起改动（当前已展开全部 ${totalDiffCount} 项）`
                  : `展开全部 ${totalDiffCount} 项改动（当前显示前 ${DIFF_PREVIEW_CAP} 项）`;
                toggleBtn.addEventListener('click', () => {
                  treeMergeDiffsExpanded = !treeMergeDiffsExpanded;
                  renderMultiMergePreviewOverlay(hasRecovery);
                });
              } else {
                toggleBtn.textContent = `展开全部 ${totalDiffCount} 项改动（已返回 ${allVerifiedDiffs.length} 项）`;
                toggleBtn.disabled = true;
              }
              treeMergeLayer3BoxEl.appendChild(toggleBtn);
            }
          }
          if (slot.status !== 'committed' && slot.status !== 'cancelled') {
            appendChannelASectionToLayer3(treeMergeLayer3BoxEl, plan, hasRecovery);
          }
        }
      }
    }

    if (btnTreeMergeCommit) {
      btnTreeMergeCommit.disabled =
        treeActionBusy ||
        hasRecovery ||
        unresolvedConflicts > 0 ||
        waitingLayer3 ||
        hasStaleReasons ||
        isNoEffectiveChanges;
    }
    if (treeMergeFootHintEl) {
      treeMergeFootHintEl.textContent =
        hasStaleReasons
          ? '核验快照已过期（可能存在迟到保存、撤回决定或依赖文件变更），请先重新核验后再合入'
          : isNoEffectiveChanges
            ? '当前融合输出相对主线无有效改动（noEffectiveChanges），不可执行空提交'
            : unresolvedConflicts > 0
              ? `还有 ${unresolvedConflicts} 处冲突未人工选择（选择前绝不静默覆盖）`
              : waitingLayer3
                ? '需先完成 Layer 3 隔离合入槽产出并经宿主机核验，才可确认合入主线'
                : '确认后仅发布已冻结核验版本，经持久操作日志原子落盘并在过程树长出汇聚 🔀 Merge 节点（原分支完好保留）';
    }
  }

  // Stage 7 event bindings
  btnTreeQuickEnableThumbs?.addEventListener('click', async () => {
    if (treeActionBusy || !latestVm) return;
    treeActionBusy = true;
    renderInlineProcessTree(latestVm);
    try {
      const res = await window.__batonpassGlass?.vmTreeSetThumbnails?.(true);
      if (res && res.ok) {
        latestVm.treeThumbnailsEnabled = true;
        setInlineTreeToast('🖼 已开启节点桌面缩略图（已切回 16:10 封面卡片）');
      } else {
        setInlineTreeToast(res?.error || '开启缩略图失败');
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  });

  btnTreeExploreToggle?.addEventListener('click', async () => {
    closeTreePopovers();
    treeActiveDrawer = treeActiveDrawer === 'explore' ? null : 'explore';
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    if (treeActiveDrawer === 'explore') {
      try {
        const res = await window.__batonpassGlass?.vmTreeListSlots?.();
        if (res && res.ok && latestVm) {
          if (Array.isArray(res.slots)) latestVm.explorationSlots = res.slots;
          if (res.policy) latestVm.explorationPolicy = res.policy;
          if (latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
        }
      } catch {}
    }
  });
  btnTreeExploreClose?.addEventListener('click', () => {
    treeActiveDrawer = null;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
  });
  async function flipExplorationPolicy() {
    if (treeActionBusy || !latestVm) return;
    const curEnabled = Boolean(latestVm.explorationPolicy && latestVm.explorationPolicy.enabled);
    treeActionBusy = true;
    renderInlineProcessTree(latestVm);
    try {
      const res = await window.__batonpassGlass?.vmTreeSetExplorationPolicy?.({ enabled: !curEnabled });
      if (res && res.ok) {
        latestVm.explorationPolicy = res.policy || { ...(latestVm.explorationPolicy || {}), enabled: !curEnabled };
        setInlineTreeToast(!curEnabled ? '🤖 已开启多 Harness 自主并行探索' : '已关闭 Agent 自主探索（宿主机手动分叉不受影响）');
      } else {
        setInlineTreeToast(res?.error || '更新探索策略失败');
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  }
  btnTreeExplorePolicyFlip?.addEventListener('click', () => {
    void flipExplorationPolicy();
  });
  btnTreeMenuToggleExplore?.addEventListener('click', () => {
    closeTreePopovers();
    void flipExplorationPolicy();
  });

  btnTreeHostEdit?.addEventListener('click', async () => {
    closeTreePopovers();
    treeActiveDrawer = treeActiveDrawer === 'host_edit' ? null : 'host_edit';
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    if (treeActiveDrawer === 'host_edit') {
      await refreshTreeWorkspaceFiles();
    }
  });
  btnTreeHostEditClose?.addEventListener('click', () => {
    treeActiveDrawer = null;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
  });
  btnTreeHostFilesRefresh?.addEventListener('click', () => {
    void refreshTreeWorkspaceFiles();
  });

  btnTreeForkRoute?.addEventListener('click', async () => {
    closeTreePopovers();
    treeActiveDrawer = treeActiveDrawer === 'fork_route' ? null : 'fork_route';
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    if (treeActiveDrawer === 'fork_route') {
      await refreshTreeWorkspaceFiles();
    }
  });
  btnTreeForkRouteClose?.addEventListener('click', () => {
    treeActiveDrawer = null;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
  });
  btnTreeForkCandidateGo?.addEventListener('click', async () => {
    if (treeActionBusy) return;
    const premise = (treeForkPremiseInputEl?.value || '').trim();
    if (!premise) {
      setInlineTreeToast('请先写一句话说明这条路线的前提');
      return;
    }
    const rawPick = treeForkFileSelectEl?.value || '';
    const sepIdx = rawPick.indexOf('::');
    const grantId = sepIdx >= 0 ? rawPick.slice(0, sepIdx) : undefined;
    const relativePath = sepIdx >= 0 ? rawPick.slice(sepIdx + 2) : undefined;
    treeActionBusy = true;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    try {
      const res = await window.__batonpassGlass?.vmTreeCreateFileCandidate?.({
        nodeId: selectedTreeNodeId || undefined,
        ...(grantId ? { grantId } : {}),
        ...(relativePath ? { relativePath } : {}),
        premise,
        mode: 'single_file',
      });
      if (res && res.ok) {
        if (treeForkPremiseInputEl) treeForkPremiseInputEl.value = '';
        treeActiveDrawer = null;
        setInlineTreeToast(`🌿 已分出单文件候选路线（前提：${premise}）`);
      } else {
        setInlineTreeToast(res?.error || '创建单文件候选失败');
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  });
  btnTreeForkSlotGo?.addEventListener('click', async () => {
    if (treeActionBusy) return;
    const premise = (treeForkPremiseInputEl?.value || '').trim();
    if (!premise) {
      setInlineTreeToast('请先写一句话说明探索槽的前提');
      return;
    }
    const rawPick = treeForkFileSelectEl?.value || '';
    const sepIdx = rawPick.indexOf('::');
    const grantId = sepIdx >= 0 ? rawPick.slice(0, sepIdx) : undefined;
    treeActionBusy = true;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    try {
      const res = await window.__batonpassGlass?.vmTreeCreateExploreSlot?.({
        baseNodeId: selectedTreeNodeId || undefined,
        ...(grantId ? { grantId } : {}),
        premise,
      });
      if (res && res.ok) {
        if (treeForkPremiseInputEl) treeForkPremiseInputEl.value = '';
        treeActiveDrawer = null;
        setInlineTreeToast(`🧪 已开独立 CoW 探索槽（前提：${premise}）`);
      } else {
        setInlineTreeToast(res?.error || '开启探索槽失败');
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  });

  btnTreeDelivery?.addEventListener('click', async () => {
    closeTreePopovers();
    if (typeof window.__batonpassGlass?.vmTreeOpenDeliveryDrawer === 'function') {
      try {
        await window.__batonpassGlass.vmTreeOpenDeliveryDrawer();
        return;
      } catch {}
    }
    window.__batonpassGlass?.vmAction('open_collab_desk');
  });

  // M1 Floating Handback Bar events
  btnTreeHandbackOpen?.addEventListener('click', async () => {
    if (!treeActiveHostCopy || treeActionBusy) return;
    try {
      const res = await window.__batonpassGlass?.vmTreeHostEditOpen?.(treeActiveHostCopy.sessionId);
      setInlineTreeToast(res && res.ok ? '📂 已在宿主表格软件中打开副本' : res?.error || '打开副本失败');
    } catch (err) {
      setInlineTreeToast(String(err));
    }
  });
  btnTreeHandbackPreview?.addEventListener('click', async () => {
    if (!treeActiveHostCopy || treeActionBusy) return;
    treeActionBusy = true;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    try {
      const res = await window.__batonpassGlass?.vmTreeHostEditPreview?.(treeActiveHostCopy.sessionId);
      if (res && res.ok && res.preview) {
        treeHostCopySummary = res.preview.humanSummary || treeHostCopySummary;
        setInlineTreeToast(res.preview.humanSummary || '已刷新宿主副本改动摘要');
      } else {
        setInlineTreeToast(res?.error || '预览改动失败');
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  });
  btnTreeHandbackCommit?.addEventListener('click', async () => {
    if (!treeActiveHostCopy || treeActionBusy) return;
    treeActionBusy = true;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    try {
      const res = await window.__batonpassGlass?.vmTreeHostEditCommit?.(treeActiveHostCopy.sessionId, {
        reason: treeActiveHostCopy.scopeSummary || '仅这次拜访',
      });
      if (res && res.ok) {
        if (res.result && res.result.status === 'conflict_locked') {
          treeHostCopySummary = '⚠️ 共享源文件发生并发变动，已保留双份等待人工核对（未静默覆盖）';
          setInlineTreeToast(treeHostCopySummary);
        } else {
          const summary = (res.result && res.result.humanSummary) || '已安全交还并记录确认决定';
          treeActiveHostCopy = null;
          treeHostCopySummary = null;
          setInlineTreeToast(`🤝 ${summary}`);
        }
      } else {
        setInlineTreeToast(res?.error || '交还宿主副本失败');
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  });
  btnTreeHandbackDiscard?.addEventListener('click', async () => {
    if (!treeActiveHostCopy || treeActionBusy) return;
    treeActionBusy = true;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    try {
      const res = await window.__batonpassGlass?.vmTreeHostEditDiscard?.(treeActiveHostCopy.sessionId);
      if (res && res.ok) {
        treeActiveHostCopy = null;
        treeHostCopySummary = null;
        setInlineTreeToast('已放弃宿主副本（共享原件未改动）');
      } else {
        setInlineTreeToast(res?.error || '放弃副本失败');
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  });
  btnTreeHandbackDemoCopy?.addEventListener('click', async () => {
    if (!treeActiveHostCopy || treeActionBusy) return;
    treeActionBusy = true;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    try {
      const res = await window.__batonpassGlass?.vmTreeHostEditDemoCopy?.(treeActiveHostCopy.sessionId);
      if (res && res.ok) {
        const nextSession = res.session || (res.result && res.result.session) || null;
        if (nextSession) treeActiveHostCopy = nextSession;
        setInlineTreeToast('🧪 已创建示范试验副本（仅作用于此副本，不自动推广范围）');
      } else {
        setInlineTreeToast(res?.error || '创建示范副本失败');
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  });

  // Stage 7 Multi-Node Merge Mode & Preview events
  btnTreeMergeMode?.addEventListener('click', () => {
    closeTreePopovers();
    if (
      treeActiveMergePlan &&
      treeActiveMergePlan.agentMergeSlot &&
      treeActiveMergePlan.status !== 'committed' &&
      treeActiveMergePlan.status !== 'cancelled' &&
      !treeMergePreviewOpen
    ) {
      treeMergePreviewOpen = true;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
      return;
    }
    treeMergeSelectMode = !treeMergeSelectMode;
    if (!treeMergeSelectMode) {
      treeMergeSelectedIds = [];
      treeMergePreviewOpen = false;
    } else if (selectedTreeNodeId && treeMergeSelectedIds.length === 0) {
      treeMergeSelectedIds = [selectedTreeNodeId];
    }
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
  });
  btnTreeMergeClear?.addEventListener('click', () => {
    treeMergeSelectedIds = [];
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
  });
  treeMergeInstructionEl?.addEventListener('keydown', (e) => {
    if (!e || e.isComposing) return;
    if (e.key === 'Enter' && treeMergeSelectedIds.length >= 2 && !treeActionBusy) {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      btnTreeMergePreview?.click?.();
    }
  });
  btnTreeMergePreview?.addEventListener('click', async () => {
    if (treeActionBusy || treeMergeSelectedIds.length < 2) return;
    const instruction = (treeMergeInstructionEl?.value || '').trim();
    treeActionBusy = true;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    try {
      const res = await window.__batonpassGlass?.vmTreePlanMultiMerge?.({
        selectedNodeIds: [...treeMergeSelectedIds],
        instruction,
        mergeMode: 'auto',
      });
      if (res && res.ok && res.plan) {
        syncActiveMergePlan(res.plan);
        treeMergePreviewOpen = true;
        setInlineTreeToast('⚡ 已生成快速拼装预览（若需跨文件语义融合，可点击弹窗内「升级为 Agent 深度融合」）');
      } else {
        setInlineTreeToast(res?.error || '生成多节点合并方案失败');
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  });
  btnTreeMergeAgent?.addEventListener('click', async () => {
    if (treeActionBusy || treeMergeSelectedIds.length < 2) return;
    const instruction = (treeMergeInstructionEl?.value || '').trim();
    treeActionBusy = true;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    try {
      const res = await window.__batonpassGlass?.vmTreePlanMultiMerge?.({
        selectedNodeIds: [...treeMergeSelectedIds],
        instruction,
        mergeMode: 'agent_semantic',
      });
      if (res && res.ok && res.plan) {
        syncActiveMergePlan(res.plan);
        treeMergePreviewOpen = true;
        setInlineTreeToast(
          res.clipboardSync?.guestSynced
            ? '🤖 已开隔离融合槽并同步融合指令到虚拟机剪贴板 — 返回桌面到 DSH 按 ⌘V 发送即可'
            : '🤖 已开隔离融合槽（只读 inputs/ + 可写 output/），已写入 bp.context 等待虚拟机内 Agent 融合',
        );
      } else {
        setInlineTreeToast(res?.error || '开启 Agent 深度语义融合失败');
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  });
  btnTreeMergePreviewClose?.addEventListener('click', () => {
    treeMergePreviewOpen = false;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
  });
  btnTreeMergeCancelPlan?.addEventListener('click', async () => {
    const cancelId = treeActiveMergePlan && treeActiveMergePlan.mergeId ? treeActiveMergePlan.mergeId : null;
    treeMergePreviewOpen = false;
    treeActiveMergePlan = null;
    if (cancelId && typeof window.__batonpassGlass?.vmTreeCancelMultiMerge === 'function') {
      try {
        await window.__batonpassGlass.vmTreeCancelMultiMerge(cancelId, 'cancelled_by_user');
      } catch {}
    }
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
  });
  btnTreeMergeCommit?.addEventListener('click', async () => {
    if (treeActionBusy || !treeActiveMergePlan) return;
    treeActionBusy = true;
    renderMultiMergePreviewOverlay(Boolean(latestVm?.recoveryRequired));
    try {
      const conflictResolutions = {};
      for (const [k, v] of treeMergeConflictChoices.entries()) {
        conflictResolutions[k] = v;
      }
      const approvalToken =
        (typeof treeActiveMergePlan.approvalToken === 'string' && treeActiveMergePlan.approvalToken.trim()) ||
        (typeof treeActiveMergePlan.agentMergeSlot?.approvalToken === 'string' &&
          treeActiveMergePlan.agentMergeSlot.approvalToken.trim()) ||
        undefined;
      const res = await window.__batonpassGlass?.vmTreeCommitMultiMerge?.({
        mergeId: treeActiveMergePlan.mergeId,
        selectedRelativePaths: [...treeMergeSelectedPaths],
        ...(Object.keys(conflictResolutions).length > 0 ? { conflictResolutions } : {}),
        ...(approvalToken ? { approvalToken } : {}),
        reason: treeActiveMergePlan.instruction || '过程树人工确认多节点合并',
      });
      if (res && res.ok) {
        const commitResult = res.result && typeof res.result === 'object' ? res.result : null;
        const appliedFiles = Array.isArray(commitResult?.appliedFiles)
          ? commitResult.appliedFiles
          : Array.isArray(res.appliedFiles)
            ? res.appliedFiles
            : null;
        const isNoOp =
          commitResult?.status === 'noop_already_matched' ||
          res.status === 'noop_already_matched' ||
          (Array.isArray(appliedFiles) && appliedFiles.length === 0);
        const newNodeId =
          (res.mergeNode && res.mergeNode.nodeId) ||
          (res.treeNode && res.treeNode.nodeId) ||
          (res.node && res.node.nodeId) ||
          (res.plan && res.plan.committedNodeId) ||
          null;
        if (newNodeId) selectedTreeNodeId = newNodeId;
        treeMergePreviewOpen = false;
        treeActiveMergePlan = null;
        treeMergeDiffsExpanded = false;
        treeMergeSelectMode = false;
        treeMergeSelectedIds = [];
        if (treeMergeInstructionEl) treeMergeInstructionEl.value = '';
        if (isNoOp) {
          setInlineTreeToast(
            (commitResult && commitResult.humanSummary) ||
              'ℹ️ 本次合并无实际改动（目标主线已与所选内容一致，未写入新文件）',
          );
        } else {
          setInlineTreeToast(
            Array.isArray(appliedFiles) && appliedFiles.length > 0
              ? `🔀 已合入主线（写入 ${appliedFiles.length} 项文件）并在过程树生成汇聚 Merge 节点（原分支均完好保留）`
              : '🔀 已合入主线并在过程树生成汇聚 Merge 节点（原分支均完好保留）',
          );
        }
      } else {
        if (res && res.plan) {
          syncActiveMergePlan(res.plan);
        }
        const failMsg =
          res?.code === 'rejected_approval_stale'
            ? res?.error || '⚠️ 核验确认已过期（内容或活跃决定已变化），请重新核验后再合入'
            : res?.code === 'rejected_dependency_drifted'
              ? res?.error || '⚠️ 关联依赖文件在核验后发生改动，请重新核验确认一致性'
              : res?.error || '合入主线失败';
        setInlineTreeToast(failMsg);
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  });

  // -------------------------------------------------------------------------
  // Stage 7.1: Quick Inline Node Edit, Safe Delete, Prune Branch & Baseline Cleanup
  // -------------------------------------------------------------------------

  function syncTreeResponsePayload(res) {
    if (!latestVm || !res || typeof res !== 'object') return;
    if (res.payload && res.payload.processTree) {
      latestVm.processTree = res.payload.processTree;
    } else if (res.positions && latestVm.processTree && typeof latestVm.processTree === 'object') {
      latestVm.processTree.positions = res.positions;
    }
  }

  function renderNodeEditAndConfirmBars(nodes, branchById, hasRecovery) {
    if (treeNodeEditState) {
      const targetNode = nodes.find((n) => n && n.nodeId === treeNodeEditState.nodeId) || null;
      if (!targetNode) {
        treeNodeEditState = null;
      }
    }
    if (treeNodeEditBarEl) {
      const showEdit = Boolean(treeNodeEditState);
      treeNodeEditBarEl.classList.toggle('hidden', !showEdit);
      if (showEdit && treeNodeEditState) {
        const br = branchById.get(treeNodeEditState.branchId) || null;
        if (treeNodeEditTitleEl) {
          treeNodeEditTitleEl.textContent = `✏️ 编辑节点「${treeNodeEditState.origLabel || treeNodeEditState.nodeId}」`;
        }
        if (treeNodeEditPremiseLabelEl) {
          treeNodeEditPremiseLabelEl.textContent = br ? `分支「${br.label}」前提` : '分支前提';
        }
        if (btnTreeNodeEditSave) btnTreeNodeEditSave.disabled = treeActionBusy;
        if (btnTreeNodeEditCancel) btnTreeNodeEditCancel.disabled = treeActionBusy;
      }
    }

    if (treeNodeConfirmState) {
      if (treeNodeConfirmState.kind === 'delete_node') {
        const stillExists = nodes.some((n) => n && n.nodeId === treeNodeConfirmState.nodeId);
        if (!stillExists) treeNodeConfirmState = null;
      } else if (treeNodeConfirmState.kind === 'prune_branch') {
        if (!branchById.has(treeNodeConfirmState.branchId)) treeNodeConfirmState = null;
      }
    }
    if (treeNodeConfirmBarEl) {
      const showConfirm = Boolean(treeNodeConfirmState);
      treeNodeConfirmBarEl.classList.toggle('hidden', !showConfirm);
      if (showConfirm && treeNodeConfirmState) {
        if (treeNodeConfirmTextEl) {
          treeNodeConfirmTextEl.textContent =
            treeNodeConfirmState.kind === 'prune_branch'
              ? `确认剪掉整条分支「${treeNodeConfirmState.branchLabel}」（共 ${treeNodeConfirmState.nodeCount} 个节点）？依赖分支将自动重接到分叉点`
              : `确认删除「${treeNodeConfirmState.label}」？子节点将自动重接到父节点`;
        }
        if (btnTreeNodeConfirmGo) {
          btnTreeNodeConfirmGo.textContent =
            treeNodeConfirmState.kind === 'prune_branch' ? '确认剪除' : '确认删除';
          btnTreeNodeConfirmGo.disabled = treeActionBusy || hasRecovery;
        }
        if (btnTreeNodeConfirmCancel) btnTreeNodeConfirmCancel.disabled = treeActionBusy;
      }
    }
  }

  function openNodeQuickEdit(node, branch) {
    if (!node) return;
    closeTreePopovers();
    treeNodeConfirmState = null;
    const origLabel = typeof node.label === 'string' ? node.label : '';
    const origNote = typeof node.note === 'string' ? node.note : '';
    const origPremise = branch && typeof branch.premise === 'string' ? branch.premise : '';
    treeNodeEditState = {
      nodeId: node.nodeId,
      branchId: node.branchId,
      origLabel,
      origNote,
      origPremise,
    };
    if (treeNodeEditLabelEl) treeNodeEditLabelEl.value = origLabel;
    if (treeNodeEditNoteEl) treeNodeEditNoteEl.value = origNote;
    if (treeNodeEditPremiseEl) treeNodeEditPremiseEl.value = origPremise;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    if (treeNodeEditLabelEl && typeof treeNodeEditLabelEl.focus === 'function') {
      treeNodeEditLabelEl.focus();
    }
  }

  async function submitNodeQuickEdit() {
    if (treeActionBusy || !treeNodeEditState) return;
    const edit = treeNodeEditState;
    const nextLabel = (treeNodeEditLabelEl?.value || '').trim();
    const nextNote = (treeNodeEditNoteEl?.value || '').trim();
    const nextPremise = (treeNodeEditPremiseEl?.value || '').trim();
    if (!nextLabel) {
      setInlineTreeToast('节点标题不能为空');
      return;
    }
    const nodeChanged = nextLabel !== edit.origLabel || nextNote !== edit.origNote;
    const branchChanged = nextPremise !== edit.origPremise;
    if (!nodeChanged && !branchChanged) {
      treeNodeEditState = null;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
      return;
    }
    treeActionBusy = true;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    try {
      const bridge = window.__batonpassGlass;
      if (nodeChanged) {
        const nodeRes =
          typeof bridge?.vmTreeUpdateNode === 'function'
            ? await bridge.vmTreeUpdateNode(edit.nodeId, { label: nextLabel, note: nextNote })
            : await bridge?.vmTreeInvoke?.({
                action: 'update_node_metadata',
                nodeId: edit.nodeId,
                label: nextLabel,
                note: nextNote,
              });
        if (!nodeRes || !nodeRes.ok) {
          setInlineTreeToast(nodeRes?.error || '更新节点标题与备注失败');
          return;
        }
        syncTreeResponsePayload(nodeRes);
      }
      if (branchChanged && edit.branchId) {
        const brRes =
          typeof bridge?.vmTreeUpdateBranch === 'function'
            ? await bridge.vmTreeUpdateBranch(edit.branchId, { premise: nextPremise })
            : await bridge?.vmTreeInvoke?.({
                action: 'update_branch_metadata',
                branchId: edit.branchId,
                premise: nextPremise,
              });
        if (!brRes || !brRes.ok) {
          setInlineTreeToast(brRes?.error || '更新分支前提失败');
          return;
        }
        syncTreeResponsePayload(brRes);
      }
      treeNodeEditState = null;
      setInlineTreeToast(
        nodeChanged && branchChanged
          ? `✏️ 已更新节点「${nextLabel}」及分支前提`
          : nodeChanged
            ? `✏️ 已更新节点「${nextLabel}」`
            : '✏️ 已更新分支前提',
      );
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  }

  for (const editInput of [treeNodeEditLabelEl, treeNodeEditNoteEl, treeNodeEditPremiseEl]) {
    editInput?.addEventListener('keydown', (e) => {
      if (!e) return;
      if (e.key === 'Enter' && !e.isComposing) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        void submitNodeQuickEdit();
      } else if (e.key === 'Escape') {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        treeNodeEditState = null;
        if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
      }
    });
  }

  btnTreeNodeEdit?.addEventListener('click', () => {
    closeTreePopovers();
    if (treeActionBusy || !selectedTreeNodeId || !latestVm || !latestVm.processTree) return;
    const pt = latestVm.processTree;
    const node = Array.isArray(pt.nodes)
      ? pt.nodes.find((n) => n && n.nodeId === selectedTreeNodeId) || null
      : null;
    if (!node) return;
    const branch = Array.isArray(pt.branches)
      ? pt.branches.find((b) => b && b.branchId === node.branchId) || null
      : null;
    openNodeQuickEdit(node, branch);
  });

  btnTreeNodeEditSave?.addEventListener('click', () => {
    void submitNodeQuickEdit();
  });

  btnTreeNodeEditCancel?.addEventListener('click', () => {
    treeNodeEditState = null;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
  });

  btnTreeNodeDelete?.addEventListener('click', () => {
    closeTreePopovers();
    if (treeActionBusy || btnTreeNodeDelete.disabled || !selectedTreeNodeId || !latestVm || !latestVm.processTree) {
      return;
    }
    const pt = latestVm.processTree;
    const node = Array.isArray(pt.nodes)
      ? pt.nodes.find((n) => n && n.nodeId === selectedTreeNodeId) || null
      : null;
    if (!node) return;
    treeNodeEditState = null;
    treeNodeConfirmState = {
      kind: 'delete_node',
      nodeId: node.nodeId,
      label: node.label || node.nodeId,
    };
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
  });

  btnTreeBranchPrune?.addEventListener('click', () => {
    closeTreePopovers();
    if (treeActionBusy || btnTreeBranchPrune.disabled || !selectedTreeNodeId || !latestVm || !latestVm.processTree) {
      return;
    }
    const pt = latestVm.processTree;
    const nodes = Array.isArray(pt.nodes) ? pt.nodes : [];
    const branches = Array.isArray(pt.branches) ? pt.branches : [];
    const node = nodes.find((n) => n && n.nodeId === selectedTreeNodeId) || null;
    if (!node) return;
    const branch = branches.find((b) => b && b.branchId === node.branchId) || null;
    const nodeCount = nodes.filter((n) => n && n.branchId === node.branchId).length;
    treeNodeEditState = null;
    treeNodeConfirmState = {
      kind: 'prune_branch',
      branchId: node.branchId,
      branchLabel: (branch && branch.label) || node.branchId,
      nodeCount,
    };
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
  });

  btnTreeNodeConfirmCancel?.addEventListener('click', () => {
    treeNodeConfirmState = null;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
  });

  btnTreeNodeConfirmGo?.addEventListener('click', async () => {
    if (treeActionBusy || !treeNodeConfirmState) return;
    const pending = treeNodeConfirmState;
    treeActionBusy = true;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    try {
      const bridge = window.__batonpassGlass;
      if (pending.kind === 'delete_node') {
        const res =
          typeof bridge?.vmTreeDeleteNode === 'function'
            ? await bridge.vmTreeDeleteNode(pending.nodeId)
            : await bridge?.vmTreeInvoke?.({ action: 'delete_node', nodeId: pending.nodeId });
        if (res && res.ok) {
          syncTreeResponsePayload(res);
          treeMergeSelectedIds = treeMergeSelectedIds.filter((id) => id !== pending.nodeId);
          if (selectedTreeNodeId === pending.nodeId) {
            selectedTreeNodeId =
              (res.positions && (res.positions.viewNodeId || res.positions.liveHeadNodeId)) ||
              (latestVm?.processTree?.positions &&
                (latestVm.processTree.positions.viewNodeId ||
                  latestVm.processTree.positions.liveHeadNodeId)) ||
              null;
          }
          treeNodeConfirmState = null;
          const reparented = Array.isArray(res.reparentedChildIds) ? res.reparentedChildIds.length : 0;
          setInlineTreeToast(
            reparented > 0
              ? `🗑 已安全删除「${pending.label}」（${reparented} 个子节点已自动重接）`
              : `🗑 已安全删除节点「${pending.label}」`,
          );
        } else {
          setInlineTreeToast(res?.error || '删除节点失败');
        }
      } else if (pending.kind === 'prune_branch') {
        const res =
          typeof bridge?.vmTreePruneBranch === 'function'
            ? await bridge.vmTreePruneBranch(pending.branchId)
            : await bridge?.vmTreeInvoke?.({ action: 'prune_branch', branchId: pending.branchId });
        if (res && res.ok) {
          syncTreeResponsePayload(res);
          const deletedSet = new Set(Array.isArray(res.deletedNodeIds) ? res.deletedNodeIds : []);
          treeMergeSelectedIds = treeMergeSelectedIds.filter((id) => !deletedSet.has(id));
          if (selectedTreeNodeId && deletedSet.has(selectedTreeNodeId)) {
            selectedTreeNodeId =
              (res.positions && (res.positions.viewNodeId || res.positions.liveHeadNodeId)) ||
              (latestVm?.processTree?.positions &&
                (latestVm.processTree.positions.viewNodeId ||
                  latestVm.processTree.positions.liveHeadNodeId)) ||
              null;
          }
          treeNodeConfirmState = null;
          const count = deletedSet.size || pending.nodeCount;
          setInlineTreeToast(`✂️ 已剪掉分支「${pending.branchLabel}」（清理 ${count} 个节点）`);
        } else {
          setInlineTreeToast(res?.error || '剪除分支失败');
        }
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  });

  btnTreeCleanupBaselines?.addEventListener('click', async () => {
    closeTreePopovers();
    if (treeActionBusy || btnTreeCleanupBaselines.disabled) return;
    treeActionBusy = true;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    try {
      const bridge = window.__batonpassGlass;
      const res =
        typeof bridge?.vmTreeCleanupBaselines === 'function'
          ? await bridge.vmTreeCleanupBaselines()
          : await bridge?.vmTreeInvoke?.({ action: 'cleanup_boot_baselines' });
      if (res && res.ok) {
        syncTreeResponsePayload(res);
        const deletedIds = Array.isArray(res.deletedNodeIds) ? res.deletedNodeIds : [];
        const deletedSet = new Set(deletedIds);
        if (deletedSet.size > 0) {
          treeMergeSelectedIds = treeMergeSelectedIds.filter((id) => !deletedSet.has(id));
          if (selectedTreeNodeId && deletedSet.has(selectedTreeNodeId)) {
            selectedTreeNodeId =
              (res.positions && (res.positions.viewNodeId || res.positions.liveHeadNodeId)) ||
              (latestVm?.processTree?.positions &&
                (latestVm.processTree.positions.viewNodeId ||
                  latestVm.processTree.positions.liveHeadNodeId)) ||
              null;
          }
        }
        setInlineTreeToast(
          deletedIds.length > 0
            ? `🧹 已清理 ${deletedIds.length} 个冗余旧「VM 启动基线」节点`
            : '🧹 当前没有多余的旧「VM 启动基线」可清理',
        );
      } else {
        setInlineTreeToast(res?.error || '清理冗余旧基线失败');
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  });

  // -------------------------------------------------------------------------
  // Stage 8A: Tree Steward Drawer, Codex §4 Decision Impact Map & Channel A UI
  // -------------------------------------------------------------------------

  const IMPACT_STATUS_LABELS = {
    aligned: '✅ 已对齐',
    needs_review: '⚠️ 待重看',
    contradiction: '❌ 矛盾',
    preserved_unaffected: '🛡 保留未受影响',
    unknown: '❓ 待核实',
  };
  const IMPACT_BASIS_LABELS = {
    deterministic_rule: '确定性规则',
    exact_quote: '原文证据',
    model_suggestion: '模型建议',
  };
  const OUTBOUND_EXCLUDE_LABELS = {
    sensitive_filename: '🔒 敏感文件（已自动剔除）',
    binary_file: '🧱 二进制文件（已自动剔除）',
    oversized_gt_32kib: '📏 超 32 KiB（已自动剔除）',
    total_budget_exceeded: '📦 超总量上限（已自动剔除）',
    user_unchecked: '已取消勾选（绝不外发）',
  };
  const STEWARD_RUN_LABELS = {
    fusing: '融合草稿中',
    auditing: '全量自检中',
    repairing: '自动返修中',
    ready_for_confirm: '已完成并冻结候选',
    interrupted_after_restart: '重启中断（未写主线）',
    cancelled: '已中止',
    failed: '执行失败',
  };

  function invokeStewardApi(methodName, actionName, args, fallbackPayload) {
    const bridge = window.__batonpassGlass;
    if (bridge && typeof bridge[methodName] === 'function') {
      return bridge[methodName](...args);
    }
    if (bridge && typeof bridge.vmTreeInvoke === 'function') {
      return bridge.vmTreeInvoke({ action: actionName, ...(fallbackPayload || {}) });
    }
    return Promise.resolve({ ok: false, error: '过程树管家 IPC 暂不可用' });
  }

  function syncStewardSnapshotFromResponse(res) {
    if (!latestVm || !res || typeof res !== 'object') return;
    if (res.steward && typeof res.steward === 'object') {
      latestVm.steward = res.steward;
    } else if (res.policy && typeof res.policy === 'object') {
      latestVm.steward = {
        ...(latestVm.steward || {
          activeTaskScopes: [],
          recentAudit: [],
          activeRun: null,
          activeImpactMap: null,
          activeRevisions: [],
        }),
        policy: res.policy,
      };
    }
    if (res.impactMap && typeof res.impactMap === 'object') {
      treeStewardImpactMap = res.impactMap;
    }
    if (res.plan && typeof res.plan === 'object') {
      syncActiveMergePlan(res.plan);
    }
    if (res.run && typeof res.run === 'object' && latestVm.steward) {
      latestVm.steward.activeRun = res.run;
    }
  }

  function renderStewardDrawer(vm, nodes, hasRecovery) {
    if (!treeStewardDrawerEl) return;
    const isOpen = treeActiveDrawer === 'steward';
    treeStewardDrawerEl.classList.toggle('hidden', !isOpen);
    if (!isOpen) return;

    const steward = vm && vm.steward && typeof vm.steward === 'object' ? vm.steward : null;
    const policy = (steward && steward.policy) || {
      enabled: true,
      explorationApprovalMode: 'ask_human',
    };
    const mode = policy.enabled === false ? 'off' : policy.explorationApprovalMode || 'ask_human';

    if (btnStewardModeAuto) {
      btnStewardModeAuto.classList.toggle('active', mode === 'auto_isolated');
      btnStewardModeAuto.setAttribute('aria-pressed', mode === 'auto_isolated' ? 'true' : 'false');
      btnStewardModeAuto.disabled = treeActionBusy || hasRecovery;
    }
    if (btnStewardModeAsk) {
      btnStewardModeAsk.classList.toggle('active', mode === 'ask_human');
      btnStewardModeAsk.setAttribute('aria-pressed', mode === 'ask_human' ? 'true' : 'false');
      btnStewardModeAsk.disabled = treeActionBusy || hasRecovery;
    }
    if (btnStewardModeOff) {
      btnStewardModeOff.classList.toggle('active', mode === 'off');
      btnStewardModeOff.setAttribute('aria-pressed', mode === 'off' ? 'true' : 'false');
      btnStewardModeOff.disabled = treeActionBusy;
    }
    if (btnTreeStewardAuthScope) {
      btnTreeStewardAuthScope.disabled = treeActionBusy || hasRecovery;
    }

    if (treeStewardScopesListEl) {
      treeStewardScopesListEl.textContent = '';
      const scopes = Array.isArray(steward?.activeTaskScopes) ? steward.activeTaskScopes : [];
      if (scopes.length === 0) {
        const empty = document.createElement('span');
        empty.className = 'tree-drawer-note';
        empty.textContent = '暂无活跃任务范围授权（在「逐次确认」模式下可一键授权当前任务范围）。';
        treeStewardScopesListEl.appendChild(empty);
      } else {
        for (const sc of scopes) {
          const row = document.createElement('div');
          row.className = 'tree-steward-scope-row';
          const info = document.createElement('span');
          const harnessHint =
            Array.isArray(sc.allowedHarnesses) && sc.allowedHarnesses.length > 0
              ? ` · ${sc.allowedHarnesses.join('/')}`
              : '';
          info.textContent = `任务 ${sc.taskId} · 上限 ${sc.maxSlots} 槽 / ${sc.maxBranches} 支${harnessHint}`;
          const revBtn = document.createElement('button');
          revBtn.type = 'button';
          revBtn.className = 'tree-tiny-btn danger';
          revBtn.textContent = '撤销';
          revBtn.disabled = treeActionBusy;
          revBtn.addEventListener('click', async () => {
            if (treeActionBusy) return;
            treeActionBusy = true;
            if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
            try {
              const res = await invokeStewardApi(
                'vmStewardRevokeTaskScope',
                'steward_revoke_task_scope',
                [sc.scopeId, 'revoked_by_host_user'],
                { scopeId: sc.scopeId, reason: 'revoked_by_host_user' },
              );
              if (res && res.ok) {
                syncStewardSnapshotFromResponse(res);
                if (latestVm?.steward && Array.isArray(latestVm.steward.activeTaskScopes)) {
                  latestVm.steward.activeTaskScopes = latestVm.steward.activeTaskScopes.filter(
                    (x) => x && x.scopeId !== sc.scopeId,
                  );
                }
                setInlineTreeToast(`🛡 已撤销任务范围授权 ${sc.taskId}`);
              } else {
                setInlineTreeToast(res?.error || '撤销任务范围授权失败');
              }
            } catch (err) {
              setInlineTreeToast(String(err));
            } finally {
              treeActionBusy = false;
              if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
            }
          });
          row.append(info, revBtn);
          treeStewardScopesListEl.appendChild(row);
        }
      }
    }

    const llm = policy.llmProvider || null;
    if (stewardLlmKeyStatusEl) {
      stewardLlmKeyStatusEl.textContent = llm && llm.hasApiKey ? '✅ 已加密存储' : '未配置 API Key';
    }
    if (!stewardFormDirty) {
      if (stewardLlmKindEl) stewardLlmKindEl.value = (llm && llm.kind) || 'openai_compatible';
      if (stewardLlmBaseUrlEl) stewardLlmBaseUrlEl.value = (llm && llm.baseUrl) || '';
      if (stewardLlmModelEl) stewardLlmModelEl.value = (llm && llm.model) || '';
      if (stewardLlmConsentEl) stewardLlmConsentEl.checked = Boolean(llm && llm.externalDataConsentGranted);
    }
    if (btnStewardSaveLlm) btnStewardSaveLlm.disabled = treeActionBusy;
    if (btnStewardSaveKey) btnStewardSaveKey.disabled = treeActionBusy;
    if (btnStewardDeleteKey) btnStewardDeleteKey.disabled = treeActionBusy || !(llm && llm.hasApiKey);

    if (treeStewardAuditListEl) {
      treeStewardAuditListEl.textContent = '';
      const audits = Array.isArray(steward?.recentAudit) ? steward.recentAudit.slice(-10).reverse() : [];
      if (audits.length === 0) {
        const empty = document.createElement('span');
        empty.className = 'tree-drawer-note';
        empty.textContent = '暂无管家审批或运行审计记录。';
        treeStewardAuditListEl.appendChild(empty);
      } else {
        for (const a of audits) {
          const row = document.createElement('div');
          row.className = 'tree-steward-audit-row';
          const left = document.createElement('span');
          const badge = document.createElement('span');
          badge.className = `tree-steward-audit-outcome ${a.outcome || ''}`;
          badge.textContent = a.outcome || 'info';
          const textNode = document.createElement('span');
          const reasonPart = a.reason ? ` (${a.reason})` : '';
          textNode.textContent = `${a.action || 'steward'} · ${a.summary || ''}${reasonPart}`;
          left.append(badge, textNode);
          const clock = document.createElement('span');
          clock.className = 'tree-drawer-note';
          clock.textContent = formatTreeShortTime(a.timestamp);
          row.append(left, clock);
          treeStewardAuditListEl.appendChild(row);
        }
      }
    }
    void nodes;
  }

  function resolveActiveImpactMap(plan) {
    if (treeStewardImpactMap && treeStewardImpactMap.mergeId === plan.mergeId) {
      return treeStewardImpactMap;
    }
    const snapMap = latestVm?.steward?.activeImpactMap || null;
    if (snapMap && snapMap.mergeId === plan.mergeId) {
      return snapMap;
    }
    return null;
  }

  function renderMergeImpactPanel(plan, hasRecovery) {
    if (!treeMergeImpactBoxEl) return;
    const impactMap = resolveActiveImpactMap(plan);

    if (btnTreeImpactRefresh) btnTreeImpactRefresh.disabled = treeActionBusy;
    if (btnTreeImpactRevise) btnTreeImpactRevise.disabled = treeActionBusy || hasRecovery;

    if (treeMergeImpactBadgesEl) {
      treeMergeImpactBadgesEl.textContent = '';
      if (impactMap && impactMap.summary) {
        const s = impactMap.summary;
        const specs = [
          ['aligned', `✅ 已对齐 ${s.aligned || 0}`],
          ['needs_review', `⚠️ 待重看 ${s.needsReview || 0}`],
          ['contradiction', `❌ 矛盾 ${s.contradiction || 0}`],
          ['preserved_unaffected', `🛡 保留未受影响 ${s.preservedUnaffected || 0}`],
          ['unknown', `❓ 待核实 ${s.unknown || 0}`],
        ];
        for (const [cls, txt] of specs) {
          const pill = document.createElement('span');
          pill.className = `tree-impact-pill ${cls}`;
          pill.textContent = txt;
          treeMergeImpactBadgesEl.appendChild(pill);
        }
      }
    }

    if (treeMergeImpactCoverageEl) {
      const hasCov = Boolean(impactMap && impactMap.coverageNote);
      treeMergeImpactCoverageEl.classList.toggle('hidden', !hasCov);
      if (hasCov && impactMap) {
        const modeTag = impactMap.semanticAuditApplied
          ? '【确定性规则 + 模型语义建议】'
          : '【仅确定性规则基线 · 未做语义审计】';
        treeMergeImpactCoverageEl.textContent = `${modeTag} ${impactMap.coverageNote}`;
      }
    }

    if (treeMergeRevisionActionsEl) {
      const showRevActions = Boolean(treeStewardDeltaBriefText || treeStewardDeltaBriefSummary);
      treeMergeRevisionActionsEl.classList.toggle('hidden', !showRevActions);
      if (showRevActions && treeMergeRevisionNoteEl) {
        treeMergeRevisionNoteEl.textContent =
          treeStewardDeltaBriefSummary || '已根据最新人类修订重新定位受波及文件，可一键复制增量修订单给 DSH 或触发通道 A 续跑对齐。';
      }
      if (btnTreeRevisionCopyDsh) btnTreeRevisionCopyDsh.disabled = treeActionBusy;
      if (btnTreeRevisionRunChA) btnTreeRevisionRunChA.disabled = treeActionBusy || hasRecovery;
    }

    if (treeMergeImpactListEl) {
      treeMergeImpactListEl.textContent = '';
      const items = impactMap && Array.isArray(impactMap.items) ? impactMap.items : [];
      if (!impactMap) {
        const empty = document.createElement('div');
        empty.className = 'tree-drawer-note';
        empty.textContent = '点击「🔄 扫描波及项」或在上方输入新约束，立即检查跨文件一致项、矛盾句与不受影响保留条目（零 API Key 即可运行）。';
        treeMergeImpactListEl.appendChild(empty);
      } else if (items.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'tree-drawer-note';
        empty.textContent = '当前模拟合入结果未检出波及项或跨文件矛盾。';
        treeMergeImpactListEl.appendChild(empty);
      } else {
        for (const item of items) {
          const card = document.createElement('div');
          card.className = `tree-impact-item ${item.status || ''}`;

          const head = document.createElement('div');
          head.className = 'tree-impact-item-head';
          const left = document.createElement('div');
          left.className = 'tree-impact-item-left';

          const stPill = document.createElement('span');
          stPill.className = `tree-impact-pill ${item.status || ''}`;
          stPill.textContent = IMPACT_STATUS_LABELS[item.status] || item.status || 'unknown';

          const loc = document.createElement('strong');
          const linePart = typeof item.lineNumber === 'number' ? `:${item.lineNumber}` : '';
          const hintPart = item.locationHint ? ` · ${item.locationHint}` : '';
          loc.textContent = `${item.relativePath || ''}${linePart}${hintPart}`;

          const basisPill = document.createElement('span');
          basisPill.className = `tree-impact-basis-pill ${item.evidenceBasis || ''}`;
          basisPill.textContent = IMPACT_BASIS_LABELS[item.evidenceBasis] || item.evidenceBasis || '确定性规则';

          left.append(stPill, loc, basisPill);

          const editBtn = document.createElement('button');
          editBtn.type = 'button';
          editBtn.className = 'tree-tiny-btn';
          editBtn.textContent = treeImpactInlineEditId === item.impactId ? '收起改写' : '✏️ 改这一句';
          editBtn.disabled = treeActionBusy || hasRecovery;
          editBtn.addEventListener('click', () => {
            treeImpactInlineEditId = treeImpactInlineEditId === item.impactId ? null : item.impactId;
            renderMultiMergePreviewOverlay(hasRecovery);
          });

          head.append(left, editBtn);
          card.appendChild(head);

          const expEl = document.createElement('div');
          expEl.className = 'tree-drawer-note';
          expEl.textContent = `${item.sourceSummary ? `[${item.sourceSummary}] ` : ''}${item.explanation || ''}`;
          card.appendChild(expEl);

          if (item.excerpt) {
            const ex = document.createElement('div');
            ex.className = 'tree-impact-excerpt';
            ex.textContent = item.excerpt;
            card.appendChild(ex);
          }
          if (item.humanResolutionText) {
            const resEl = document.createElement('div');
            resEl.className = 'tree-impact-resolution';
            resEl.textContent = `✅ 人类改写确认：${item.humanResolutionText}`;
            card.appendChild(resEl);
          }

          if (treeImpactInlineEditId === item.impactId) {
            const editRow = document.createElement('div');
            editRow.className = 'tree-impact-inline-edit';
            const inp = document.createElement('input');
            inp.type = 'text';
            inp.className = 'tree-inline-input';
            inp.maxLength = 240;
            inp.placeholder = '输入这一句的改写方案，例如：前后排结对讨论';
            inp.value = item.humanResolutionText || '';
            const applyBtn = document.createElement('button');
            applyBtn.type = 'button';
            applyBtn.className = 'tree-tiny-btn emerald';
            applyBtn.textContent = '✅ 应用此句';
            applyBtn.disabled = treeActionBusy || hasRecovery;
            const cancelBtn = document.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'tree-tiny-btn';
            cancelBtn.textContent = '取消';

            const doApplyInline = async () => {
              const replacement = (inp.value || '').trim();
              if (!replacement || treeActionBusy) return;
              await submitStewardRevision({
                mergeId: plan.mergeId,
                constraintText: `将 ${item.relativePath} 改为：${replacement}`,
                targetImpactId: item.impactId,
                targetRelativePath: item.relativePath,
                targetReplacementText: replacement,
              });
            };
            applyBtn.addEventListener('click', () => {
              void doApplyInline();
            });
            cancelBtn.addEventListener('click', () => {
              treeImpactInlineEditId = null;
              renderMultiMergePreviewOverlay(hasRecovery);
            });
            inp.addEventListener('keydown', (e) => {
              if (!e) return;
              if (e.key === 'Enter' && !e.isComposing) {
                if (typeof e.preventDefault === 'function') e.preventDefault();
                void doApplyInline();
              } else if (e.key === 'Escape') {
                if (typeof e.preventDefault === 'function') e.preventDefault();
                treeImpactInlineEditId = null;
                renderMultiMergePreviewOverlay(hasRecovery);
              }
            });
            editRow.append(inp, applyBtn, cancelBtn);
            card.appendChild(editRow);
          }

          treeMergeImpactListEl.appendChild(card);
        }
      }
    }
  }

  async function refreshChannelAManifest(mergeId) {
    if (!mergeId) return;
    try {
      const excluded = [...treeChannelAExcludedPaths];
      const res = await invokeStewardApi(
        'vmStewardBuildOutboundManifest',
        'steward_build_outbound_manifest',
        [mergeId, excluded],
        { mergeId, userExcludedPaths: excluded },
      );
      if (res && res.ok && res.manifest) {
        treeChannelAManifest = res.manifest;
        if (res.manifest.externalConsentGranted) {
          treeChannelAConsentChecked = true;
        }
      } else if (res && res.error) {
        setInlineTreeToast(res.error);
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    }
    renderMultiMergePreviewOverlay(Boolean(latestVm?.recoveryRequired));
  }

  function appendChannelASectionToLayer3(container, plan, hasRecovery) {
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.id = 'btn-tree-ch-a-toggle';
    toggleBtn.className = 'tree-tiny-btn sky';
    toggleBtn.textContent = treeChannelAPanelOpen
      ? '▾ 收起通道 A 外发清单与直融'
      : '📋 检查外发清单并启动通道 A 融合';
    toggleBtn.disabled = treeActionBusy || hasRecovery;
    toggleBtn.addEventListener('click', async () => {
      treeChannelAPanelOpen = !treeChannelAPanelOpen;
      renderMultiMergePreviewOverlay(hasRecovery);
      if (treeChannelAPanelOpen) {
        await refreshChannelAManifest(plan.mergeId);
      }
    });
    container.appendChild(toggleBtn);

    const activeRun =
      latestVm?.steward?.activeRun && latestVm.steward.activeRun.mergeId === plan.mergeId
        ? latestVm.steward.activeRun
        : null;
    const isRunActive =
      treeChannelARunning ||
      Boolean(activeRun && ['fusing', 'auditing', 'repairing'].includes(activeRun.status));

    if (!treeChannelAPanelOpen && !isRunActive) return;

    const panel = document.createElement('div');
    panel.className = 'tree-merge-ch-a-panel';
    panel.id = 'tree-merge-ch-a-panel';

    if (isRunActive) {
      const runBar = document.createElement('div');
      runBar.className = 'tree-ch-a-run-bar';
      const stTxt = document.createElement('span');
      const phaseLabel =
        activeRun && STEWARD_RUN_LABELS[activeRun.status]
          ? STEWARD_RUN_LABELS[activeRun.status]
          : '通道 A 语义融合执行中';
      const callsPart =
        activeRun && typeof activeRun.callCount === 'number'
          ? `（调用 ${activeRun.callCount}/${activeRun.maxCalls || 4}）`
          : '';
      stTxt.textContent = `⏳ 通道 A · ${phaseLabel}${callsPart}`;
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.id = 'btn-tree-ch-a-cancel';
      cancelBtn.className = 'tree-tiny-btn danger';
      cancelBtn.textContent = '⏹ 中止';
      cancelBtn.addEventListener('click', async () => {
        try {
          const res = await invokeStewardApi(
            'vmStewardCancelRun',
            'steward_cancel_run',
            [activeRun?.runId],
            { ...(activeRun?.runId ? { runId: activeRun.runId } : {}) },
          );
          treeChannelARunning = false;
          syncStewardSnapshotFromResponse(res);
          setInlineTreeToast('⏹ 已中止通道 A 融合请求（不发后续调用，未改动主线）');
        } catch (err) {
          setInlineTreeToast(String(err));
        }
        renderMultiMergePreviewOverlay(hasRecovery);
      });
      runBar.append(stTxt, cancelBtn);
      panel.appendChild(runBar);
    } else if (activeRun && ['ready_for_confirm', 'failed', 'cancelled', 'interrupted_after_restart'].includes(activeRun.status)) {
      const note = document.createElement('div');
      note.className = 'tree-drawer-note';
      const lbl = STEWARD_RUN_LABELS[activeRun.status] || activeRun.status;
      note.textContent = `通道 A 状态：${lbl}${activeRun.summary ? ` · ${activeRun.summary}` : ''}${activeRun.error ? ` · ${activeRun.error}` : ''}`;
      panel.appendChild(note);
    }

    const manifest =
      treeChannelAManifest && treeChannelAManifest.mergeId === plan.mergeId
        ? treeChannelAManifest
        : null;

    if (!manifest) {
      const waitNote = document.createElement('div');
      waitNote.className = 'tree-drawer-note';
      waitNote.textContent = '正在生成外发清单（若尚未配置通道 A 模型，请先点击顶栏「🤖 管家」填写端点与 Key）…';
      panel.appendChild(waitNote);
      container.appendChild(panel);
      return;
    }

    const headRow = document.createElement('div');
    headRow.className = 'tree-steward-card-head';
    const metaSpan = document.createElement('span');
    const netLabel = manifest.isLoopbackEndpoint ? '本地回环端点' : '外部 HTTPS 端点';
    metaSpan.textContent = `${netLabel}：${manifest.endpointHost} · 模型：${manifest.model} · 约 ${manifest.estimatedTokens || 0} tokens（上限 ${manifest.maxModelCalls || 4} 次调用）`;
    const refBtn = document.createElement('button');
    refBtn.type = 'button';
    refBtn.className = 'tree-tiny-btn';
    refBtn.textContent = '↻ 刷新清单';
    refBtn.disabled = isRunActive;
    refBtn.addEventListener('click', () => {
      void refreshChannelAManifest(plan.mergeId);
    });
    headRow.append(metaSpan, refBtn);
    panel.appendChild(headRow);

    const filesList = document.createElement('div');
    filesList.className = 'tree-ch-a-files-list';
    const files = Array.isArray(manifest.files) ? manifest.files : [];
    let includedCount = 0;
    for (const f of files) {
      const hardExcluded = Boolean(f.excludedReason && f.excludedReason !== 'user_unchecked');
      const isIncluded = !hardExcluded && f.included && !treeChannelAExcludedPaths.has(f.relativePath);
      if (isIncluded) includedCount += 1;

      const row = document.createElement('div');
      row.className = 'tree-ch-a-file-row';
      const left = document.createElement('label');
      left.className = 'tree-ch-a-file-left';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = isIncluded;
      cb.disabled = hardExcluded || isRunActive;
      cb.addEventListener('change', async () => {
        if (cb.checked) {
          treeChannelAExcludedPaths.delete(f.relativePath);
        } else {
          treeChannelAExcludedPaths.add(f.relativePath);
        }
        await refreshChannelAManifest(plan.mergeId);
      });
      const pathTxt = document.createElement('span');
      const kb = typeof f.byteLength === 'number' ? `${(f.byteLength / 1024).toFixed(1)} KiB` : '';
      pathTxt.textContent = `${f.relativePath}${kb ? ` (${kb})` : ''}`;
      left.append(cb, pathTxt);
      row.appendChild(left);

      if (f.excludedReason) {
        const tag = document.createElement('span');
        tag.className = 'tree-ch-a-exclude-tag';
        tag.textContent = OUTBOUND_EXCLUDE_LABELS[f.excludedReason] || f.excludedReason;
        row.appendChild(tag);
      }
      filesList.appendChild(row);
    }
    panel.appendChild(filesList);

    const needsConsent = Boolean(manifest.requiresExternalConsent && !manifest.externalConsentGranted);
    if (needsConsent) {
      const consentLbl = document.createElement('label');
      consentLbl.className = 'tree-steward-consent-row';
      const consentCb = document.createElement('input');
      consentCb.type = 'checkbox';
      consentCb.id = 'chk-tree-ch-a-consent';
      consentCb.checked = treeChannelAConsentChecked;
      consentCb.disabled = isRunActive;
      consentCb.addEventListener('change', () => {
        treeChannelAConsentChecked = Boolean(consentCb.checked);
        renderMultiMergePreviewOverlay(hasRecovery);
      });
      const consentTxt = document.createElement('span');
      consentTxt.textContent = `确认本次外发许可：仅发送上方勾选的 ${includedCount} 份文本片段至 ${manifest.endpointHost}（模型 ${manifest.model}）`;
      consentLbl.append(consentCb, consentTxt);
      panel.appendChild(consentLbl);
    }

    const runBtn = document.createElement('button');
    runBtn.type = 'button';
    runBtn.id = 'btn-tree-ch-a-run';
    runBtn.className = 'tree-tiny-btn emerald';
    runBtn.textContent = '🚀 启动通道 A 语义融合与自检';
    runBtn.disabled =
      isRunActive ||
      treeActionBusy ||
      hasRecovery ||
      includedCount === 0 ||
      (needsConsent && !treeChannelAConsentChecked);
    runBtn.addEventListener('click', async () => {
      if (isRunActive || treeActionBusy || hasRecovery) return;
      treeChannelARunning = true;
      renderMultiMergePreviewOverlay(hasRecovery);
      try {
        const excluded = [...treeChannelAExcludedPaths];
        const consentOk = Boolean(manifest.externalConsentGranted || treeChannelAConsentChecked);
        const res = await invokeStewardApi(
          'vmStewardRunChannelAFusion',
          'steward_run_channel_a',
          [{ mergeId: plan.mergeId, userExcludedPaths: excluded, externalConsentConfirmed: consentOk }],
          { mergeId: plan.mergeId, userExcludedPaths: excluded, externalConsentConfirmed: consentOk },
        );
        if (res && res.ok) {
          syncStewardSnapshotFromResponse(res);
          const updatedSlot = treeActiveMergePlan?.agentMergeSlot || res.slot || null;
          if (updatedSlot && updatedSlot.noEffectiveChanges === true) {
            setInlineTreeToast('ℹ️ 通道 A 执行完成：融合输出与目标主线无有效改动（noEffectiveChanges）');
          } else {
            setInlineTreeToast('✅ 通道 A 融合与自检已完成并冻结不可变候选 — 请审阅波及图与 Diff 后点击「确认合入主线」');
          }
        } else {
          if (res) syncStewardSnapshotFromResponse(res);
          setInlineTreeToast(res?.error || '通道 A 语义融合失败');
        }
      } catch (err) {
        setInlineTreeToast(String(err));
      } finally {
        treeChannelARunning = false;
        renderMultiMergePreviewOverlay(hasRecovery);
      }
    });
    panel.appendChild(runBtn);
    container.appendChild(panel);
  }

  async function submitStewardRevision(opts) {
    if (treeActionBusy || !opts || !opts.mergeId || !opts.constraintText) return;
    treeActionBusy = true;
    renderMultiMergePreviewOverlay(Boolean(latestVm?.recoveryRequired));
    try {
      const res = await invokeStewardApi(
        'vmStewardApplyRevision',
        'steward_apply_revision',
        [opts],
        opts,
      );
      if (res && res.ok) {
        syncStewardSnapshotFromResponse(res);
        treeImpactInlineEditId = null;
        const brief = res.deltaBrief || res.revisionDeltaBrief || null;
        treeStewardDeltaBriefText =
          (typeof res.deltaBriefMarkdown === 'string' && res.deltaBriefMarkdown) ||
          (brief && typeof brief.markdown === 'string' && brief.markdown) ||
          opts.constraintText;
        treeStewardDeltaBriefSummary =
          (brief && typeof brief.summary === 'string' && brief.summary) ||
          `已按「${opts.constraintText.slice(0, 40)}」重查波及项并作废旧核验令牌`;
        if (treeMergeRevisionInputEl && !opts.targetImpactId) {
          treeMergeRevisionInputEl.value = '';
        }
        setInlineTreeToast('⚡ 已重新计算决定波及项（旧确认令牌已自动作废，可复制增量修订单或通道 A 续跑）');
      } else {
        setInlineTreeToast(res?.error || '分析新约束波及项失败');
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      renderMultiMergePreviewOverlay(Boolean(latestVm?.recoveryRequired));
    }
  }

  btnTreeSteward?.addEventListener('click', () => {
    closeTreePopovers();
    treeActiveDrawer = treeActiveDrawer === 'steward' ? null : 'steward';
    if (treeActiveDrawer === 'steward') {
      stewardFormDirty = false;
    }
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
  });
  btnTreeStewardClose?.addEventListener('click', () => {
    treeActiveDrawer = null;
    stewardFormDirty = false;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
  });

  async function setStewardApprovalMode(mode) {
    if (treeActionBusy) return;
    treeActionBusy = true;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    try {
      const patch = { enabled: mode !== 'off', explorationApprovalMode: mode };
      const res = await invokeStewardApi(
        'vmStewardUpdatePolicy',
        'steward_update_policy',
        [patch],
        { patch },
      );
      if (res && res.ok) {
        syncStewardSnapshotFromResponse(res);
        setInlineTreeToast(
          mode === 'auto_isolated'
            ? '🤖 过程树管家已切至「自动托管」（隔离 CoW 槽在预算内自动放行）'
            : mode === 'ask_human'
              ? '🛡 过程树管家已切至「逐次确认」（需按任务范围授权）'
              : '⏸ 过程树管家已关闭',
        );
      } else {
        setInlineTreeToast(res?.error || '更新管家托管模式失败');
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  }
  btnStewardModeAuto?.addEventListener('click', () => {
    void setStewardApprovalMode('auto_isolated');
  });
  btnStewardModeAsk?.addEventListener('click', () => {
    void setStewardApprovalMode('ask_human');
  });
  btnStewardModeOff?.addEventListener('click', () => {
    void setStewardApprovalMode('off');
  });

  btnTreeStewardAuthScope?.addEventListener('click', async () => {
    if (treeActionBusy) return;
    const pt = latestVm?.processTree || null;
    const nodes = pt && Array.isArray(pt.nodes) ? pt.nodes : [];
    const baseNodeId =
      selectedTreeNodeId ||
      (pt && pt.positions && pt.positions.liveHeadNodeId) ||
      (nodes[nodes.length - 1] && nodes[nodes.length - 1].nodeId) ||
      undefined;
    const baseNode = nodes.find((n) => n && n.nodeId === baseNodeId) || null;
    const grantId =
      (treeWorkspaceFiles[0] && treeWorkspaceFiles[0].grantId) ||
      (baseNode &&
        Array.isArray(baseNode.sharedFolderSnapshots) &&
        baseNode.sharedFolderSnapshots[0] &&
        baseNode.sharedFolderSnapshots[0].grantId) ||
      undefined;
    const taskId = `task_${Date.now().toString(36)}`;
    const allowExternalLlm = Boolean(latestVm?.steward?.policy?.llmProvider?.externalDataConsentGranted);
    const payload = {
      taskId,
      ...(grantId ? { grantId } : {}),
      ...(baseNodeId ? { baseNodeId } : {}),
      maxSlots: 2,
      maxBranches: 4,
      allowExternalLlm,
    };
    treeActionBusy = true;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    try {
      const res = await invokeStewardApi(
        'vmStewardAuthorizeTaskScope',
        'steward_authorize_task_scope',
        [payload],
        payload,
      );
      if (res && res.ok) {
        syncStewardSnapshotFromResponse(res);
        setInlineTreeToast(`🛡 已授权本次任务范围（${res.scope?.taskId || taskId} · 最多 2 槽 / 4 支）`);
      } else {
        setInlineTreeToast(res?.error || '授权任务范围失败');
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  });

  for (const el of [stewardLlmKindEl, stewardLlmBaseUrlEl, stewardLlmModelEl, stewardLlmConsentEl]) {
    el?.addEventListener('input', () => {
      stewardFormDirty = true;
    });
    el?.addEventListener('change', () => {
      stewardFormDirty = true;
    });
  }

  btnStewardSaveLlm?.addEventListener('click', async () => {
    if (treeActionBusy) return;
    const kind = stewardLlmKindEl?.value === 'gemini' ? 'gemini' : 'openai_compatible';
    const baseUrl = (stewardLlmBaseUrlEl?.value || '').trim();
    const model = (stewardLlmModelEl?.value || '').trim();
    const externalDataConsentGranted = Boolean(stewardLlmConsentEl?.checked);
    if (!baseUrl || !model) {
      setInlineTreeToast('请填写模型端点 baseUrl 与模型名 model');
      return;
    }
    treeActionBusy = true;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    try {
      const patch = {
        llmProvider: { kind, baseUrl, model, externalDataConsentGranted },
      };
      const res = await invokeStewardApi(
        'vmStewardUpdatePolicy',
        'steward_update_policy',
        [patch],
        { patch },
      );
      if (res && res.ok) {
        stewardFormDirty = false;
        syncStewardSnapshotFromResponse(res);
        setInlineTreeToast(`✅ 已保存通道 A 模型配置（${kind} · ${model}）`);
      } else {
        setInlineTreeToast(res?.error || '保存通道 A 模型配置失败');
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  });

  btnStewardSaveKey?.addEventListener('click', async () => {
    if (treeActionBusy) return;
    const rawKey = (stewardLlmApiKeyEl?.value || '').trim();
    if (!rawKey) {
      setInlineTreeToast('请先输入 API Key');
      return;
    }
    treeActionBusy = true;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    try {
      const res = await invokeStewardApi(
        'vmStewardSetApiKey',
        'steward_set_api_key',
        [rawKey],
        { apiKey: rawKey },
      );
      if (stewardLlmApiKeyEl) stewardLlmApiKeyEl.value = '';
      if (res && res.ok) {
        syncStewardSnapshotFromResponse(res);
        setInlineTreeToast('🔐 API Key 已通过宿主机系统级加密存储（绝不写入明文配置）');
      } else {
        setInlineTreeToast(res?.error || '保存 API Key 失败');
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  });

  btnStewardDeleteKey?.addEventListener('click', async () => {
    if (treeActionBusy) return;
    treeActionBusy = true;
    if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    try {
      const res = await invokeStewardApi(
        'vmStewardDeleteApiKey',
        'steward_delete_api_key',
        [],
        {},
      );
      if (res && res.ok) {
        syncStewardSnapshotFromResponse(res);
        setInlineTreeToast('已清除宿主机加密存储的 API Key');
      } else {
        setInlineTreeToast(res?.error || '清除 API Key 失败');
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      if (latestVm && latestVm.processTreeOpen) renderInlineProcessTree(latestVm);
    }
  });

  btnTreeImpactRefresh?.addEventListener('click', async () => {
    if (treeActionBusy || !treeActiveMergePlan) return;
    treeActionBusy = true;
    renderMultiMergePreviewOverlay(Boolean(latestVm?.recoveryRequired));
    try {
      const res = await invokeStewardApi(
        'vmStewardAnalyzeImpact',
        'steward_analyze_impact',
        [treeActiveMergePlan.mergeId],
        { mergeId: treeActiveMergePlan.mergeId },
      );
      if (res && res.ok && res.impactMap) {
        syncStewardSnapshotFromResponse(res);
        setInlineTreeToast('🧭 已完成决定波及项扫描（确定性规则基线）');
      } else {
        setInlineTreeToast(res?.error || '扫描决定波及项失败');
      }
    } catch (err) {
      setInlineTreeToast(String(err));
    } finally {
      treeActionBusy = false;
      renderMultiMergePreviewOverlay(Boolean(latestVm?.recoveryRequired));
    }
  });

  btnTreeImpactRevise?.addEventListener('click', () => {
    if (!treeActiveMergePlan) return;
    const text = (treeMergeRevisionInputEl?.value || '').trim();
    if (!text) {
      setInlineTreeToast('请先输入新的约束或纠偏说明');
      return;
    }
    void submitStewardRevision({ mergeId: treeActiveMergePlan.mergeId, constraintText: text });
  });
  treeMergeRevisionInputEl?.addEventListener('keydown', (e) => {
    if (!e || e.isComposing) return;
    if (e.key === 'Enter' && treeActiveMergePlan && !treeActionBusy) {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      btnTreeImpactRevise?.click?.();
    }
  });

  btnTreeRevisionCopyDsh?.addEventListener('click', async () => {
    if (!treeActiveMergePlan) return;
    try {
      if (typeof window.__batonpassGlass?.vmTreeSendMergeBriefToGuest === 'function') {
        const res = await window.__batonpassGlass.vmTreeSendMergeBriefToGuest(treeActiveMergePlan.mergeId);
        if (res && res.ok) {
          setInlineTreeToast('📋 已复制增量修订单（待领取），返回 DSH 按 ⌘V 即可续写剩余波及文件');
          return;
        }
      }
      if (treeStewardDeltaBriefText && typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(treeStewardDeltaBriefText);
        setInlineTreeToast('📋 已复制增量修订单（待领取）');
        return;
      }
      setInlineTreeToast('📋 增量修订单已就绪（请打开 Layer 3 槽位后同步给 DSH）');
    } catch (err) {
      setInlineTreeToast(String(err));
    }
  });

  btnTreeRevisionRunChA?.addEventListener('click', async () => {
    if (!treeActiveMergePlan) return;
    treeChannelAPanelOpen = true;
    renderMultiMergePreviewOverlay(Boolean(latestVm?.recoveryRequired));
    await refreshChannelAManifest(treeActiveMergePlan.mergeId);
  });

  window.__batonpassGlass?.onState(render);
})();
