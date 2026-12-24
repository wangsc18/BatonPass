'use strict';

(() => {
  const vmChipEl = document.getElementById('tl-vm-chip');
  const btnToggleRec = document.getElementById('btn-toggle-recording');
  const btnCreateCp = document.getElementById('btn-create-checkpoint');
  const btnExport = document.getElementById('btn-export-jsonl');
  const recoveryBannerEl = document.getElementById('tl-recovery-banner');
  const recoveryTextEl = document.getElementById('tl-recovery-text');
  const btnAckRecovery = document.getElementById('btn-ack-recovery');
  const rewindBannerEl = document.getElementById('tl-rewind-banner');
  const rewindTextEl = document.getElementById('tl-rewind-text');
  const rewindHintEl = document.getElementById('tl-rewind-hint');

  // Stage 5B: Three-Position Status Strip elements
  const positionsStripEl = document.getElementById('tl-positions-strip');
  const posViewTitleEl = document.getElementById('pos-view-title');
  const posViewMetaEl = document.getElementById('pos-view-meta');
  const posLiveOwnerEl = document.getElementById('pos-live-owner');
  const posLivePhaseEl = document.getElementById('pos-live-phase');
  const posLiveTitleEl = document.getElementById('pos-live-title');
  const posLiveMetaEl = document.getElementById('pos-live-meta');
  const btnMarkHere = document.getElementById('btn-mark-here');
  const btnTakeoverLive = document.getElementById('btn-takeover-live');
  const posCandidateTitleEl = document.getElementById('pos-candidate-title');
  const posCandidateMetaEl = document.getElementById('pos-candidate-meta');
  const btnCompareCandidate = document.getElementById('btn-compare-candidate');

  // Process Tree SVG + legacy scrubber elements
  const cpCountEl = document.getElementById('tl-cp-count');
  const cpPosEl = document.getElementById('tl-cp-pos');
  const treeWrapEl = document.getElementById('tl-tree-wrap');
  const treeCanvasEl = document.getElementById('tl-tree-canvas');
  const treeSvgEl = document.getElementById('tl-tree-svg');
  const treeNodesLayerEl = document.getElementById('tl-tree-nodes-layer');
  const legacySliderWrapEl = document.getElementById('tl-legacy-slider-wrap');
  const cpSliderEl = document.getElementById('tl-cp-slider');
  const cpTrackEl = document.getElementById('tl-cp-track');

  // Node / Checkpoint detail + Safe Action + Diff Drawer elements
  const thumbImgEl = document.getElementById('tl-thumb-img');
  const thumbEmptyEl = document.getElementById('tl-thumb-empty');
  const cpTriggerEl = document.getElementById('tl-cp-trigger');
  const cpLabelEl = document.getElementById('tl-cp-label');
  const cpSeqEl = document.getElementById('tl-cp-seq');
  const cpTimeEl = document.getElementById('tl-cp-time');
  const cpSnapsEl = document.getElementById('tl-cp-snaps');
  const nodeHonestNoticeEl = document.getElementById('tl-node-honest-notice');
  const nodeHonestTextEl = document.getElementById('tl-node-honest-text');
  const btnJumpFileBase = document.getElementById('btn-jump-file-base');
  const nodeActionsEl = document.getElementById('tl-node-actions');
  const btnNodeStar = document.getElementById('btn-node-star');
  const btnNodeReject = document.getElementById('btn-node-reject');
  const btnNodeFork = document.getElementById('btn-node-fork');
  const btnNodeCompare = document.getElementById('btn-node-compare');
  const diffDrawerEl = document.getElementById('tl-diff-drawer');
  const diffTitleEl = document.getElementById('tl-diff-title');
  const diffStatsEl = document.getElementById('tl-diff-stats');
  const diffBodyEl = document.getElementById('tl-diff-body');
  const btnCloseDiff = document.getElementById('btn-close-diff');
  const instructionInputEl = document.getElementById('tl-rewind-instruction');
  const btnRewind = document.getElementById('btn-rewind');

  // Bottom Dual-View Switcher (Semantic Episodes vs Raw Steps)
  const viewModeGroupEl = document.getElementById('tl-view-mode-group');
  const btnViewEpisodes = document.getElementById('btn-view-episodes');
  const btnViewSteps = document.getElementById('btn-view-steps');
  const stepCountEl = document.getElementById('tl-step-count');
  const filterGroupEl = document.getElementById('tl-filter-group');
  const stepsListEl = document.getElementById('tl-steps-list');
  const toastEl = document.getElementById('tl-toast');

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const SAFE_BASE64_RE = /^[A-Za-z0-9+/=]+$/;
  const MAX_THUMBNAIL_B64 = 98304;

  const TRIGGER_LABELS = {
    baseline: '🏁 基线',
    handoff: '🤝 人类交还',
    file_change: '📁 文件变化',
    agent_milestone: '⚡ Agent 里程碑',
    manual: '📸 手动打点',
    pre_rewind: '↺ 倒带前备份',
    bookmark: '📍 书签',
    fork: '🌿 分叉起点',
    merge: '🔀 多节点合并',
    explore_slot: '🧪 并行探索槽',
    host_copy_handback: '✏️ 宿主副本交还',
    delivery: '📮 受控交付锚点',
  };

  const NODE_ROLE_ICONS = {
    merge_commit: '🔀',
    explore_slot: '🧪',
    host_edit_handback: '✏️',
    delivery_anchor: '📮',
  };

  const NODE_ROLE_LABELS = {
    merge_commit: '🔀 汇合节点',
    explore_slot: '🧪 探索槽',
    host_edit_handback: '✏️ 宿主交还',
    delivery_anchor: '📮 交付锚点',
  };

  const KIND_BADGES = {
    marker: '📍 标记',
    sealed: '📦 已封存',
    partial: '⚠️ 部分',
  };

  const SOURCE_LABELS = {
    human: '👤 人类示范',
    agent: '🤖 Agent',
    external_cua: '🕵️ 黑盒 CUA',
    system: '⚙️ 系统',
  };

  const OWNER_LABELS = {
    Agent: '● AGENT',
    TakingOver: '◐ 接管中',
    Human: '○ YOU',
    Reconciling: '⟳ 同步中',
    Paused: '⏸ 已暂停',
  };

  const LIVE_PHASE_LABELS = {
    preview: '◎ 预览 · 可打断',
    dispatched: '⚡ 已派发',
    observed: '✓ 已观测',
    interrupted: '✋ 已打断',
    unknown: '? 状态未知',
  };

  const KIND_ICONS = {
    click: '🖱',
    double_click: '🖱×2',
    right_click: '🖱R',
    drag: '↔',
    scroll: '↕',
    type_summary: '⌨',
    hotkey: '⌘',
    app_switch: '⇄',
    open_app: '🚀',
    exec: '❯_',
    file_change: '📄',
    checkpoint: '📸',
    rewind: '↺',
  };

  let latestState = null;
  let selectedCheckpointId = null;
  let selectedNodeId = null;
  let sourceFilter = 'all';
  let bottomViewMode = 'episodes';
  let userPinnedBottomView = false;
  let expandedEpisodeIds = new Set();
  let activeDiffResult = null;
  let actionBusy = false;

  function createSvgEl(tag) {
    if (typeof document.createElementNS === 'function') {
      return document.createElementNS(SVG_NS, tag);
    }
    return document.createElement(tag);
  }

  function setToast(msg, tone) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.classList.remove('ok', 'error');
    if (tone === 'ok') toastEl.classList.add('ok');
    if (tone === 'error') toastEl.classList.add('error');
  }

  function formatClock(ts) {
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return '--:--:--';
    const d = new Date(ts);
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function getCheckpoints() {
    if (!latestState || !Array.isArray(latestState.checkpoints)) return [];
    return latestState.checkpoints;
  }

  function getSteps() {
    if (!latestState || !Array.isArray(latestState.steps)) return [];
    return latestState.steps;
  }

  function getProcessTree() {
    if (
      !latestState ||
      !latestState.processTree ||
      typeof latestState.processTree !== 'object'
    ) {
      return null;
    }
    const pt = latestState.processTree;
    if (!Array.isArray(pt.branches) || !Array.isArray(pt.nodes) || !pt.positions) {
      return null;
    }
    return pt;
  }

  function isProcessTreeMode() {
    const pt = getProcessTree();
    if (!pt) return false;
    if (pt.nodes.length > 0) return true;
    // Keep legacy checkpoints fallback when processTree has 0 nodes while legacy checkpoints exist
    return getCheckpoints().length === 0;
  }

  function findBranch(pt, branchId) {
    if (!pt || !branchId) return null;
    return pt.branches.find((b) => b && b.branchId === branchId) || null;
  }

  function findNode(pt, nodeId) {
    if (!pt || !nodeId) return null;
    return pt.nodes.find((n) => n && n.nodeId === nodeId) || null;
  }

  function resolveSelectedCheckpoint(checkpoints) {
    // Stage 5A / Codex §4: if user already bound a checkpointId and it disappeared from
    // the refreshed payload, NEVER silently jump to the latest checkpoint! Keep a stale
    // placeholder and disable rewind until the user explicitly clicks a valid checkpoint.
    if (selectedCheckpointId !== null) {
      const idx = checkpoints.findIndex((c) => c && c.checkpointId === selectedCheckpointId);
      if (idx >= 0) {
        return { cp: checkpoints[idx] || null, index: idx, missingSelectedId: null };
      }
      return { cp: null, index: -1, missingSelectedId: selectedCheckpointId };
    }
    if (checkpoints.length === 0) {
      return { cp: null, index: -1, missingSelectedId: null };
    }
    const resolvedIndex = checkpoints.length - 1;
    const cp = checkpoints[resolvedIndex] || null;
    selectedCheckpointId = cp ? cp.checkpointId : null;
    return { cp, index: resolvedIndex, missingSelectedId: null };
  }

  function resolveSelectedProcessNode(pt) {
    const nodes = pt ? pt.nodes : [];
    // Stage 5A/5B stale-selection invariant: once user selected a nodeId, NEVER silently
    // switch to another node if it disappears on refresh.
    if (selectedNodeId !== null) {
      const idx = nodes.findIndex((n) => n && n.nodeId === selectedNodeId);
      if (idx >= 0) {
        return { node: nodes[idx] || null, index: idx, missingSelectedId: null };
      }
      return { node: null, index: -1, missingSelectedId: selectedNodeId };
    }
    if (nodes.length === 0) {
      return { node: null, index: -1, missingSelectedId: null };
    }
    const preferredId =
      (pt.positions && pt.positions.viewNodeId) ||
      (pt.positions && pt.positions.liveHeadNodeId) ||
      nodes[nodes.length - 1].nodeId;
    const idx = nodes.findIndex((n) => n && n.nodeId === preferredId);
    const resolvedIndex = idx >= 0 ? idx : nodes.length - 1;
    const node = nodes[resolvedIndex] || null;
    selectedNodeId = node ? node.nodeId : null;
    return { node, index: resolvedIndex, missingSelectedId: null };
  }

  function selectProcessTreeNode(nodeId) {
    if (!nodeId) return;
    selectedNodeId = nodeId;
    const pt = getProcessTree();
    const node = findNode(pt, nodeId);
    if (node && node.checkpointId) {
      selectedCheckpointId = node.checkpointId;
    }
    if (activeDiffResult && activeDiffResult.fromNodeId !== nodeId) {
      activeDiffResult = null;
    }
    renderAll();
    if (typeof window.__batonpassTimeline?.selectViewNode === 'function') {
      void window.__batonpassTimeline
        .selectViewNode(nodeId)
        .then((res) => {
          if (res && res.ok && res.payload) {
            latestState = res.payload;
            renderAll();
          }
        })
        .catch(() => {});
    }
  }

  function renderPositionsStrip(pt, selectedNode, missingSelectedId) {
    if (!positionsStripEl) return;
    if (!pt) {
      positionsStripEl.classList.add('hidden');
      return;
    }
    positionsStripEl.classList.remove('hidden');

    const pos = pt.positions || {};
    const vmState = latestState?.vmState || 'stopped';
    const isRunningOrPaused = vmState === 'running' || vmState === 'paused';
    const isHuman = Boolean(latestState?.humanTakeover) && isRunningOrPaused;
    const owner = isHuman ? 'Human' : (pos.controlOwner || 'Agent');
    const liveAction = latestState?.liveAction || null;

    // Position 1: Read-only inspection focus
    if (posViewTitleEl && posViewMetaEl) {
      if (missingSelectedId) {
        posViewTitleEl.textContent = '⚠️ 当前选中的节点已失效';
        posViewMetaEl.textContent = '为防误操作已锁定，请点击下方有效节点重新预览';
      } else if (selectedNode) {
        const viewBranch = findBranch(pt, selectedNode.branchId);
        const kindBadge = KIND_BADGES[selectedNode.kind] || selectedNode.kind;
        posViewTitleEl.textContent = `${kindBadge} ${selectedNode.label}`;
        posViewMetaEl.textContent = `${viewBranch ? viewBranch.label : selectedNode.branchId} · seq #${selectedNode.seq} · ${formatClock(selectedNode.timestamp)}`;
      } else {
        posViewTitleEl.textContent = '尚未选择节点';
        posViewMetaEl.textContent = '点击下方过程树任意节点仅切换只读预览，绝不打断现场';
      }
    }

    // Position 2: Authoritative live VM execution head
    if (posLiveOwnerEl) {
      posLiveOwnerEl.dataset.owner = owner;
      posLiveOwnerEl.textContent = OWNER_LABELS[owner] || owner;
    }
    if (posLivePhaseEl) {
      const showPhase =
        isRunningOrPaused &&
        Boolean(liveAction && typeof liveAction.phase === 'string' && liveAction.phase !== 'idle');
      posLivePhaseEl.classList.toggle('hidden', !showPhase);
      if (showPhase && liveAction) {
        posLivePhaseEl.dataset.phase = liveAction.phase;
        posLivePhaseEl.textContent = LIVE_PHASE_LABELS[liveAction.phase] || liveAction.phase;
      }
    }
    const liveBranch = findBranch(pt, pos.liveBranchId);
    const liveHead = findNode(pt, pos.liveHeadNodeId);
    if (posLiveTitleEl) {
      const gen = typeof pos.workspaceGeneration === 'number' ? pos.workspaceGeneration : 1;
      posLiveTitleEl.textContent = `${liveBranch ? liveBranch.label : '主分支 (A)'} · 代次 G${gen}`;
    }
    if (posLiveMetaEl) {
      if (liveAction && liveAction.phase && liveAction.phase !== 'idle') {
        posLiveMetaEl.textContent = `${LIVE_PHASE_LABELS[liveAction.phase] || liveAction.phase}：${liveAction.label || ''}`;
      } else if (liveHead) {
        posLiveMetaEl.textContent = `最新节点：${liveHead.label} (#${liveHead.seq})`;
      } else {
        posLiveMetaEl.textContent = isRunningOrPaused ? '虚拟机现场实时运行中' : '虚拟机当前未运行';
      }
    }
    if (btnMarkHere) {
      btnMarkHere.disabled = actionBusy;
    }
    if (btnTakeoverLive) {
      btnTakeoverLive.disabled = actionBusy || !isRunningOrPaused || isHuman;
      btnTakeoverLive.textContent = isHuman ? '○ 已接管' : '✋ 接管现场';
    }

    // Position 3: Isolated candidate draft branch (APFS CoW)
    const candBranch = findBranch(pt, pos.candidateBranchId);
    const candNode = findNode(pt, pos.candidateNodeId);
    const hasCandidate = Boolean(candBranch && candNode && pos.candidateStatus !== 'none');
    if (posCandidateTitleEl && posCandidateMetaEl) {
      if (hasCandidate && candBranch && candNode) {
        posCandidateTitleEl.textContent = `${candBranch.label}（${candBranch.workspacePathSlug}）`;
        posCandidateMetaEl.textContent = `起点：${candNode.label} · 独立 APFS CoW 副本，原件零改动`;
      } else {
        posCandidateTitleEl.textContent = '暂无候选草稿分支';
        posCandidateMetaEl.textContent = '选择任意「📦 已封存」节点即可零风险另开独立分叉';
      }
    }
    if (btnCompareCandidate) {
      btnCompareCandidate.classList.toggle('hidden', !hasCandidate);
      btnCompareCandidate.disabled = actionBusy || !hasCandidate;
    }
  }

  function renderProcessTreeGraph(pt, selectedNode) {
    if (!treeWrapEl || !treeCanvasEl || !treeSvgEl || !treeNodesLayerEl) return;
    treeWrapEl.classList.remove('hidden');
    if (legacySliderWrapEl) legacySliderWrapEl.classList.add('hidden');

    treeSvgEl.textContent = '';
    treeNodesLayerEl.textContent = '';

    const branches = pt.branches.filter((b) => b && b.status !== 'archived');
    const nodes = pt.nodes || [];
    const pos = pt.positions || {};

    const laneIndexByBranch = new Map();
    branches.forEach((b, idx) => laneIndexByBranch.set(b.branchId, idx));
    const laneHeight = 46;
    const laneOffsetY = 12;
    const colWidth = 166;
    const startX = 132;

    // Assign monotonic x-column per node (ordered by appearance; children and DAG merge nodes stay right of all parents)
    const colByNodeId = new Map();
    let globalCol = 0;
    for (const node of nodes) {
      let col = globalCol;
      if (node.parentNodeId && colByNodeId.has(node.parentNodeId)) {
        const parentCol = colByNodeId.get(node.parentNodeId);
        col = Math.max(col, parentCol + 1);
      }
      if (Array.isArray(node.mergeParentNodeIds)) {
        for (const mpId of node.mergeParentNodeIds) {
          if (mpId && colByNodeId.has(mpId)) {
            col = Math.max(col, colByNodeId.get(mpId) + 1);
          }
        }
      }
      colByNodeId.set(node.nodeId, col);
      globalCol = Math.max(globalCol + 1, col + 1);
    }

    const nodeCoordById = new Map();
    let maxRightX = startX + 200;

    // Render lane headers on the left (with premise, assignedHarness, and active exploration slot badges)
    branches.forEach((branch, laneIdx) => {
      const y = laneOffsetY + laneIdx * laneHeight;
      const lbl = document.createElement('div');
      lbl.className = 'tl-lane-label';
      if (branch.branchId === pos.liveBranchId) lbl.classList.add('live-branch');
      if (branch.branchId === pos.candidateBranchId) lbl.classList.add('candidate-branch');
      const prefix =
        branch.branchId === pos.liveBranchId
          ? '⚡ '
          : branch.slotId
            ? '🧪 '
            : branch.branchId === pos.candidateBranchId
              ? '🌿 '
              : '• ';
      const harnessTag =
        branch.assignedHarness && (branch.assignedHarness.label || branch.assignedHarness.harness)
          ? ` 🤖${branch.assignedHarness.label || branch.assignedHarness.harness}`
          : '';
      lbl.textContent = `${prefix}${branch.label}${harnessTag}`;
      const titleParts = [`${branch.label} (${branch.workspacePathSlug})`];
      if (branch.premise) titleParts.push(`前提：${branch.premise}`);
      if (branch.slotId) titleParts.push(`探索槽：${branch.slotId}`);
      if (harnessTag) titleParts.push(`Harness：${harnessTag.trim()}`);
      lbl.title = titleParts.join(' · ');
      if (lbl.style) {
        lbl.style.top = `${y + 2}px`;
      }
      treeNodesLayerEl.appendChild(lbl);
    });

    // Compute coordinates for all visible nodes
    for (const node of nodes) {
      const laneIdx = laneIndexByBranch.has(node.branchId) ? laneIndexByBranch.get(node.branchId) : 0;
      const col = colByNodeId.get(node.nodeId) || 0;
      const x = startX + col * colWidth;
      const y = laneOffsetY + laneIdx * laneHeight;
      nodeCoordById.set(node.nodeId, { x, y, laneIdx, col });
      if (x + 170 > maxRightX) maxRightX = x + 170;
    }

    // Draw SVG edges (parent -> child; fork curves dashed emerald; true DAG mergeParentNodeIds curves violet)
    for (const node of nodes) {
      const to = nodeCoordById.get(node.nodeId);
      if (!to) continue;
      if (node.parentNodeId) {
        const from = nodeCoordById.get(node.parentNodeId);
        if (from) {
          const x1 = from.x + 128;
          const y1 = from.y + 13;
          const x2 = to.x;
          const y2 = to.y + 13;
          const midX = Math.round((x1 + x2) / 2);
          const pathEl = createSvgEl('path');
          pathEl.setAttribute('d', `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`);
          const isFork = from.laneIdx !== to.laneIdx;
          const edgeCls =
            'tl-tree-edge' +
            (isFork ? ' fork' : '') +
            (!isFork && node.branchId === pos.liveBranchId ? ' live' : '');
          pathEl.setAttribute('class', edgeCls);
          treeSvgEl.appendChild(pathEl);
        }
      }
      if (Array.isArray(node.mergeParentNodeIds) && node.mergeParentNodeIds.length > 0) {
        const seenParents = new Set();
        if (node.parentNodeId) seenParents.add(node.parentNodeId);
        for (const mpId of node.mergeParentNodeIds) {
          if (!mpId || seenParents.has(mpId)) continue;
          seenParents.add(mpId);
          const from = nodeCoordById.get(mpId);
          if (!from) continue;
          const x1 = from.x + 128;
          const y1 = from.y + 13;
          const x2 = to.x;
          const y2 = to.y + 13;
          const c1x = Math.round(x1 + (x2 - x1) * 0.58);
          const c2x = Math.round(x1 + (x2 - x1) * 0.42);
          const mergePath = createSvgEl('path');
          mergePath.setAttribute('d', `M ${x1} ${y1} C ${c1x} ${y1}, ${c2x} ${y2}, ${x2} ${y2}`);
          mergePath.setAttribute('class', 'tl-tree-edge merge');
          mergePath.setAttribute('stroke', '#a78bfa');
          mergePath.setAttribute('stroke-width', '2.5');
          mergePath.setAttribute('stroke-dasharray', '6 3');
          mergePath.setAttribute('data-merge-from', mpId);
          mergePath.setAttribute('data-merge-to', node.nodeId);
          treeSvgEl.appendChild(mergePath);
        }
      }
    }

    // Render clickable node pills
    for (const node of nodes) {
      const coord = nodeCoordById.get(node.nodeId);
      if (!coord) continue;
      const btn = document.createElement('button');
      btn.type = 'button';
      const isSelected = Boolean(selectedNode && selectedNode.nodeId === node.nodeId);
      const isLiveHead = pos.liveHeadNodeId === node.nodeId;
      const isCandidate = pos.candidateNodeId === node.nodeId;
      const isMergeNode =
        node.nodeRole === 'merge_commit' ||
        (Array.isArray(node.mergeParentNodeIds) && node.mergeParentNodeIds.length > 0);
      btn.className =
        'tl-tree-node' +
        (isSelected ? ' selected' : '') +
        (isLiveHead ? ' is-live-head' : '') +
        (isCandidate ? ' is-candidate' : '') +
        (isMergeNode ? ' is-merge-node' : '') +
        (node.rejected ? ' is-rejected' : '');
      btn.dataset.nodeId = node.nodeId;
      btn.dataset.kind = node.kind || 'sealed';
      if (node.nodeRole) btn.dataset.role = node.nodeRole;
      const roleIcon =
        (node.nodeRole && NODE_ROLE_ICONS[node.nodeRole]) ||
        (isMergeNode ? '🔀' : null);
      const kindIcon =
        roleIcon || (node.kind === 'marker' ? '📍' : node.kind === 'partial' ? '⚠️' : '📦');
      const flags = `${node.starred ? '⭐' : ''}${node.rejected ? '🚫' : ''}${node.humanVerified ? '✓' : ''}`;
      btn.textContent = `${kindIcon}${flags ? flags + ' ' : ' '}${node.label}`;
      const tipExtra = node.mergeSummary ? ` · ${node.mergeSummary}` : '';
      btn.title = `${KIND_BADGES[node.kind] || node.kind} · ${node.label} (#${node.seq}) · ${formatClock(node.timestamp)}${tipExtra}`;
      if (btn.style) {
        btn.style.left = `${coord.x}px`;
        btn.style.top = `${coord.y}px`;
      }
      btn.addEventListener('click', () => {
        selectProcessTreeNode(node.nodeId);
      });
      treeNodesLayerEl.appendChild(btn);
    }

    // Pulsing `● 此刻 (NOW)` live head indicator at the tip of the active branch!
    const liveLaneIdx = laneIndexByBranch.has(pos.liveBranchId)
      ? laneIndexByBranch.get(pos.liveBranchId)
      : 0;
    const liveHeadCoord = pos.liveHeadNodeId ? nodeCoordById.get(pos.liveHeadNodeId) : null;
    const nowX = liveHeadCoord ? liveHeadCoord.x + 156 : startX;
    const nowY = laneOffsetY + liveLaneIdx * laneHeight;
    if (nowX + 135 > maxRightX) maxRightX = nowX + 135;

    if (liveHeadCoord) {
      const liveEdge = createSvgEl('path');
      const lx1 = liveHeadCoord.x + 128;
      const ly1 = liveHeadCoord.y + 13;
      const lx2 = nowX;
      const ly2 = nowY + 13;
      liveEdge.setAttribute('d', `M ${lx1} ${ly1} L ${lx2} ${ly2}`);
      liveEdge.setAttribute('class', 'tl-tree-edge live');
      treeSvgEl.appendChild(liveEdge);
    }

    const nowPill = document.createElement('div');
    nowPill.id = 'tl-tree-now-pill';
    nowPill.className = 'tl-tree-now-pill';
    if (nowPill.style) {
      nowPill.style.left = `${nowX}px`;
      nowPill.style.top = `${nowY}px`;
    }
    const nowDot = document.createElement('span');
    nowDot.className = 'tl-now-dot';
    const nowText = document.createElement('span');
    const liveAct = latestState?.liveAction;
    nowText.textContent =
      liveAct && liveAct.phase && liveAct.phase !== 'idle'
        ? `此刻 (NOW) · ${LIVE_PHASE_LABELS[liveAct.phase] || liveAct.phase}`
        : '● 此刻 (NOW)';
    nowPill.append(nowDot, nowText);
    treeNodesLayerEl.appendChild(nowPill);

    const totalHeight = Math.max(54, laneOffsetY * 2 + Math.max(1, branches.length) * laneHeight);
    treeSvgEl.setAttribute('width', String(maxRightX));
    treeSvgEl.setAttribute('height', String(totalHeight));
    if (treeCanvasEl.style) {
      treeCanvasEl.style.width = `${maxRightX}px`;
      treeCanvasEl.style.height = `${totalHeight}px`;
    }
  }

  function renderDiffDrawer() {
    if (!diffDrawerEl || !diffTitleEl || !diffStatsEl || !diffBodyEl) return;
    if (!activeDiffResult) {
      diffDrawerEl.classList.add('hidden');
      diffBodyEl.textContent = '';
      return;
    }
    const diff = activeDiffResult;
    diffDrawerEl.classList.remove('hidden');
    const targetLabel = diff.toNodeId === 'live' ? '当前现场' : diff.toNodeId;
    diffTitleEl.textContent = `⚖️ 差异对比（→ ${targetLabel}）`;
    diffStatsEl.textContent = `共 ${diff.totalChanged} 处变化（+${diff.totalAdded} / ~${diff.totalModified} / -${diff.totalDeleted}）`;

    diffBodyEl.textContent = '';
    const folders = Array.isArray(diff.folders) ? diff.folders : [];
    if (folders.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'tl-diff-file muted';
      empty.textContent = '无可对比的共享目录快照';
      diffBodyEl.appendChild(empty);
      return;
    }
    for (const folder of folders) {
      const box = document.createElement('div');
      box.className = 'tl-diff-folder';
      const head = document.createElement('div');
      head.className = 'tl-diff-folder-head';
      head.textContent = `📁 ${folder.mountName} (${folder.guestPath})`;
      box.appendChild(head);

      if (folder.unavailableReason) {
        const line = document.createElement('div');
        line.className = 'tl-diff-file muted';
        line.textContent = `⚠️ 暂不可对比：${folder.unavailableReason}`;
        box.appendChild(line);
      } else {
        const added = Array.isArray(folder.added) ? folder.added : [];
        const modified = Array.isArray(folder.modified) ? folder.modified : [];
        const deleted = Array.isArray(folder.deleted) ? folder.deleted : [];
        if (added.length === 0 && modified.length === 0 && deleted.length === 0) {
          const line = document.createElement('div');
          line.className = 'tl-diff-file muted';
          line.textContent = '与目标完全一致（0 改动，.git 已自动跳过）';
          box.appendChild(line);
        } else {
          for (const p of added.slice(0, 12)) {
            const line = document.createElement('div');
            line.className = 'tl-diff-file added';
            line.textContent = `+ ${p}`;
            box.appendChild(line);
          }
          for (const p of modified.slice(0, 12)) {
            const line = document.createElement('div');
            line.className = 'tl-diff-file modified';
            line.textContent = `~ ${p}`;
            box.appendChild(line);
          }
          for (const p of deleted.slice(0, 12)) {
            const line = document.createElement('div');
            line.className = 'tl-diff-file deleted';
            line.textContent = `- ${p}`;
            box.appendChild(line);
          }
          const hiddenCount =
            Math.max(0, added.length - 12) +
            Math.max(0, modified.length - 12) +
            Math.max(0, deleted.length - 12);
          if (hiddenCount > 0) {
            const more = document.createElement('div');
            more.className = 'tl-diff-file muted';
            more.textContent = `… 另有 ${hiddenCount} 个文件未展开`;
            box.appendChild(more);
          }
        }
      }
      diffBodyEl.appendChild(box);
    }
  }

  function renderThumbnail(obj) {
    const validThumb =
      obj &&
      typeof obj.thumbnailBase64 === 'string' &&
      obj.thumbnailBase64.length > 0 &&
      obj.thumbnailBase64.length <= MAX_THUMBNAIL_B64 &&
      SAFE_BASE64_RE.test(obj.thumbnailBase64) &&
      !obj.privacyRedacted;

    if (thumbImgEl && thumbEmptyEl) {
      if (validThumb) {
        thumbImgEl.src = `data:image/jpeg;base64,${obj.thumbnailBase64}`;
        thumbImgEl.classList.remove('hidden');
        thumbEmptyEl.classList.add('hidden');
      } else {
        thumbImgEl.classList.add('hidden');
        thumbImgEl.removeAttribute('src');
        thumbEmptyEl.classList.remove('hidden');
        thumbEmptyEl.textContent = obj?.privacyRedacted
          ? '🔒 隐私保护：敏感画面缩略图已致盲'
          : '无画面缩略图（仅包含语义轨迹与目录快照）';
      }
    }
  }

  function renderProcessNodeDetail(pt, node, index, missingSelectedId) {
    const nodes = pt.nodes || [];
    const isStaleSelection = Boolean(missingSelectedId) && !node;
    if (cpPosEl) {
      if (isStaleSelection) {
        cpPosEl.textContent =
          nodes.length > 0
            ? `已选节点已过期或不可用（共 ${nodes.length} 个可用节点，请重新选择）`
            : '已选节点已过期或不可用（当前无可用节点）';
      } else if (node) {
        const branch = findBranch(pt, node.branchId);
        cpPosEl.textContent = `正在只读预览：${branch ? branch.label : node.branchId} · 第 ${index + 1} / ${nodes.length} 个节点 · seq #${node.seq}`;
      } else {
        cpPosEl.textContent = '尚无过程树节点 — 点「📍 标在这里」或「📸 立即打点」立即记录';
      }
    }

    if (!node) {
      if (thumbImgEl) {
        thumbImgEl.classList.add('hidden');
        thumbImgEl.removeAttribute('src');
      }
      if (thumbEmptyEl) {
        thumbEmptyEl.classList.remove('hidden');
        thumbEmptyEl.textContent = isStaleSelection
          ? '⚠️ 该节点已过期或不可用，请重新选择'
          : '暂无节点画面';
      }
      if (cpTriggerEl) {
        cpTriggerEl.dataset.trigger = isStaleSelection ? 'stale' : 'baseline';
        cpTriggerEl.textContent = isStaleSelection ? '⚠️ 已失效' : '待创建';
      }
      if (cpLabelEl) {
        cpLabelEl.textContent = isStaleSelection
          ? '该节点已过期或不可用，请重新选择'
          : '尚无过程树节点';
      }
      if (cpSeqEl) cpSeqEl.textContent = '';
      if (cpTimeEl) {
        cpTimeEl.textContent = isStaleSelection
          ? '原选中节点已从当前过程树移除，为防误操作已禁用分叉与倒带，请点击上方有效节点重新选择。'
          : '点击「📍 标在这里」零暂停留书签，或点击「📸 立即打点」封存 APFS 目录快照。';
      }
      if (cpSnapsEl) {
        cpSnapsEl.textContent = '';
        if (isStaleSelection) {
          const warnChip = document.createElement('span');
          warnChip.className = 'tl-snap-chip stale';
          warnChip.textContent = '⚠️ 该节点已过期或不可用，请重新选择有效节点后再操作';
          cpSnapsEl.appendChild(warnChip);
        }
      }
      nodeHonestNoticeEl?.classList.add('hidden');
      nodeActionsEl?.classList.add('hidden');
      if (btnNodeStar) btnNodeStar.disabled = true;
      if (btnNodeReject) btnNodeReject.disabled = true;
      if (btnNodeFork) btnNodeFork.disabled = true;
      if (btnNodeCompare) btnNodeCompare.disabled = true;
      if (btnRewind) btnRewind.disabled = true;
      renderDiffDrawer();
      return;
    }

    renderThumbnail(node);
    const kind = node.kind || 'sealed';
    const snaps = Array.isArray(node.sharedFolderSnapshots) ? node.sharedFolderSnapshots : [];
    const branch = findBranch(pt, node.branchId);

    if (cpTriggerEl) {
      cpTriggerEl.dataset.trigger =
        kind === 'partial' ? 'partial' : kind === 'marker' ? 'bookmark' : node.trigger || 'manual';
      const roleTag = node.nodeRole && NODE_ROLE_LABELS[node.nodeRole] ? ` · ${NODE_ROLE_LABELS[node.nodeRole]}` : '';
      cpTriggerEl.textContent = `${KIND_BADGES[kind] || kind} · ${TRIGGER_LABELS[node.trigger] || node.trigger || '节点'}${roleTag}`;
    }
    if (cpLabelEl) {
      cpLabelEl.textContent = node.label || node.nodeId;
    }
    if (cpSeqEl) {
      const premisePart = branch && branch.premise ? ` · 前提：${branch.premise}` : '';
      cpSeqEl.textContent = `${branch ? branch.label : node.branchId} · seq #${node.seq}${premisePart}`;
    }
    if (cpTimeEl) {
      const mergePart =
        Array.isArray(node.mergeParentNodeIds) && node.mergeParentNodeIds.length > 0
          ? ` · 汇合 ${node.mergeParentNodeIds.length} 个父节点`
          : '';
      const summaryPart = node.mergeSummary
        ? ` · ${node.mergeSummary}`
        : node.coreEventSummary
          ? ` · ${node.coreEventSummary}`
          : node.note
            ? ` · ${node.note}`
            : '';
      cpTimeEl.textContent = `${formatClock(node.timestamp)} · 覆盖 ${snaps.length} 个已封存目录快照 · 改动计数 ${node.changedFileCount || 0}${mergePart}${summaryPart}`;
    }

    if (cpSnapsEl) {
      cpSnapsEl.textContent = '';
      if (snaps.length === 0) {
        const chip = document.createElement('span');
        chip.className = 'tl-snap-chip empty';
        chip.textContent =
          kind === 'marker'
            ? '轻量书签（零磁盘快照占用；已自动锚定最近已封存基线）'
            : '无关联已封存 RW 共享目录快照';
        cpSnapsEl.appendChild(chip);
      } else {
        for (const s of snaps) {
          const chip = document.createElement('span');
          chip.className = 'tl-snap-chip';
          const methodTag = s.method === 'apfs_clonefile' ? 'APFS CoW' : 'Copy';
          chip.textContent = `📁 ${s.mountName} · ${s.fileCount} 文件 (${methodTag})`;
          chip.title = `${s.guestPath} (${s.snapshotId})`;
          cpSnapsEl.appendChild(chip);
        }
      }
    }

    // Honest notice for 'marker' and 'partial' nodes + jump-to-fileBaseNodeId button
    if (nodeHonestNoticeEl && nodeHonestTextEl) {
      const showHonest = kind === 'marker' || kind === 'partial';
      nodeHonestNoticeEl.classList.toggle('hidden', !showHonest);
      if (showHonest) {
        const baseNode = node.fileBaseNodeId ? findNode(pt, node.fileBaseNodeId) : null;
        if (kind === 'marker') {
          nodeHonestTextEl.textContent = baseNode
            ? `📍 这是零暂停书签节点（未独立封存文件快照），不可直接分叉或倒带；可跳至最近已封存基线「${baseNode.label}」。`
            : '📍 这是零暂停书签节点（尚无已封存基线快照），不可直接分叉或倒带。';
        } else {
          nodeHonestTextEl.textContent = baseNode
            ? `⚠️ 这是部分节点（存在缺失或未知目录快照），不可直接分叉或倒带；可跳至最近已封存基线「${baseNode.label}」。`
            : '⚠️ 这是部分节点（目录快照不完整），不可直接分叉或倒带。';
        }
        if (btnJumpFileBase) {
          const canJump = Boolean(baseNode && baseNode.nodeId !== node.nodeId);
          btnJumpFileBase.classList.toggle('hidden', !canJump);
          btnJumpFileBase.disabled = actionBusy || !canJump;
          if (canJump && baseNode) {
            btnJumpFileBase.textContent = `↪ 跳到已封存基线「${baseNode.label}」`;
          }
        }
      }
    }

    // Safe Node Actions (Star, Reject, Fork independent CoW branch, Compare diff)
    if (nodeActionsEl) {
      nodeActionsEl.classList.remove('hidden');
      if (btnNodeStar) {
        const starred = Boolean(node.starred);
        btnNodeStar.classList.toggle('active', starred);
        btnNodeStar.setAttribute('aria-pressed', starred ? 'true' : 'false');
        btnNodeStar.textContent = starred ? '★ 已星标' : '⭐ 星标';
        btnNodeStar.disabled = actionBusy;
      }
      if (btnNodeReject) {
        const rejected = Boolean(node.rejected);
        btnNodeReject.classList.toggle('active', rejected);
        btnNodeReject.setAttribute('aria-pressed', rejected ? 'true' : 'false');
        btnNodeReject.textContent = rejected ? '🚫 已否决' : '🚫 否决';
        btnNodeReject.disabled = actionBusy;
      }
      const canFork =
        kind === 'sealed' &&
        snaps.length > 0 &&
        !Boolean(latestState?.recoveryRequired);
      if (btnNodeFork) {
        btnNodeFork.disabled = actionBusy || !canFork;
      }
      const hasComparableBase =
        (kind === 'sealed' && snaps.length > 0) || Boolean(node.fileBaseNodeId);
      if (btnNodeCompare) {
        btnNodeCompare.disabled = actionBusy || !hasComparableBase;
      }
    }

    // Unified single primary branch action (Stage 5B-UX #315 + Codex P1-1 non-tip forced fork)
    const liveBranchId = pt.positions?.liveBranchId;
    const isLiveHead = node.nodeId === pt.positions?.liveHeadNodeId;
    const isSameLiveBranch = node.branchId === liveBranchId;
    const targetBranch = Array.isArray(pt.branches)
      ? pt.branches.find((b) => b && b.branchId === node.branchId)
      : null;
    const isTargetBranchTip = Boolean(targetBranch && targetBranch.headNodeId === node.nodeId);
    const mustFork = isSameLiveBranch || !isTargetBranchTip;
    const canTransition =
      !actionBusy &&
      !Boolean(latestState?.recoveryRequired) &&
      !isLiveHead &&
      kind === 'sealed' &&
      snaps.length > 0;
    if (btnRewind) {
      if (isLiveHead) {
        btnRewind.textContent = '● 当前正在此位置';
        btnRewind.disabled = true;
      } else if (kind !== 'sealed' || snaps.length === 0) {
        btnRewind.textContent = '仅已封存节点可分叉或切支';
        btnRewind.disabled = true;
      } else if (mustFork) {
        btnRewind.textContent = '🌿 从这里开新分支继续做';
        btnRewind.disabled = !canTransition;
      } else {
        btnRewind.textContent = '▶ 切到这一支继续做';
        btnRewind.disabled = !canTransition;
      }
    }

    renderDiffDrawer();
  }

  function renderLegacyCheckpointDetail(checkpoints, selectedIndex, missingSelectedId) {
    treeWrapEl?.classList.add('hidden');
    legacySliderWrapEl?.classList.remove('hidden');
    nodeHonestNoticeEl?.classList.add('hidden');
    nodeActionsEl?.classList.add('hidden');
    diffDrawerEl?.classList.add('hidden');

    const cp = selectedIndex >= 0 ? checkpoints[selectedIndex] : null;
    const isStaleSelection = Boolean(missingSelectedId) && !cp;
    if (cpSliderEl) {
      cpSliderEl.disabled = checkpoints.length <= 1;
      cpSliderEl.min = '0';
      cpSliderEl.max = String(Math.max(0, checkpoints.length - 1));
      cpSliderEl.value = String(selectedIndex >= 0 ? selectedIndex : Math.max(0, checkpoints.length - 1));
    }
    if (cpPosEl) {
      if (isStaleSelection) {
        cpPosEl.textContent =
          checkpoints.length > 0
            ? `已选检查点已过期或不可用（共 ${checkpoints.length} 个可用检查点，请重新选择）`
            : '已选检查点已过期或不可用（当前无可用检查点）';
      } else {
        cpPosEl.textContent =
          cp && checkpoints.length > 0
            ? `第 ${selectedIndex + 1} / ${checkpoints.length} 个检查点 · seq #${cp.seq}`
            : '尚无检查点 — VM 连通、人类交还或点击「📸 立即打点」将自动记录';
      }
    }

    if (cpTrackEl) {
      cpTrackEl.textContent = '';
      for (let i = 0; i < checkpoints.length; i++) {
        const item = checkpoints[i];
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'tl-cp-node' + (i === selectedIndex ? ' selected' : '');
        const trig = TRIGGER_LABELS[item.trigger] || '📸';
        btn.textContent = `${trig} ${item.label || item.checkpointId} (#${item.seq})`;
        btn.title = `${item.label || item.checkpointId} · ${formatClock(item.timestamp)}`;
        btn.addEventListener('click', () => {
          selectedCheckpointId = item.checkpointId;
          renderAll();
        });
        cpTrackEl.appendChild(btn);
      }
    }

    if (!cp) {
      if (thumbImgEl) {
        thumbImgEl.classList.add('hidden');
        thumbImgEl.removeAttribute('src');
      }
      if (thumbEmptyEl) {
        thumbEmptyEl.classList.remove('hidden');
        thumbEmptyEl.textContent = isStaleSelection
          ? '⚠️ 该检查点已过期或不可用，请重新选择'
          : '暂无检查点画面';
      }
      if (cpTriggerEl) {
        cpTriggerEl.dataset.trigger = isStaleSelection ? 'stale' : 'baseline';
        cpTriggerEl.textContent = isStaleSelection ? '⚠️ 已失效' : '待创建';
      }
      if (cpLabelEl) {
        cpLabelEl.textContent = isStaleSelection
          ? '该检查点已过期或不可用，请重新选择'
          : '尚无检查点';
      }
      if (cpSeqEl) cpSeqEl.textContent = '';
      if (cpTimeEl) {
        cpTimeEl.textContent = isStaleSelection
          ? checkpoints.length > 0
            ? '原选中检查点已从当前时间轴移除，为防止误倒带至其他版本，已禁用倒带，请点击上方有效检查点重新选择。'
            : '原选中检查点已不可用且当前时间轴为空，请先创建新的检查点。'
          : '点击右上角「📸 立即打点」可记录当前可写共享目录与桌面快照。';
      }
      if (cpSnapsEl) {
        cpSnapsEl.textContent = '';
        if (isStaleSelection) {
          const warnChip = document.createElement('span');
          warnChip.className = 'tl-snap-chip stale';
          warnChip.textContent = '⚠️ 该检查点已过期或不可用，请重新选择有效节点后再倒带';
          cpSnapsEl.appendChild(warnChip);
        }
      }
      if (btnRewind) btnRewind.disabled = true;
      return;
    }

    renderThumbnail(cp);

    if (cpTriggerEl) {
      cpTriggerEl.dataset.trigger = cp.trigger || 'manual';
      cpTriggerEl.textContent = TRIGGER_LABELS[cp.trigger] || cp.trigger || '检查点';
    }
    if (cpLabelEl) cpLabelEl.textContent = cp.label || cp.checkpointId;
    if (cpSeqEl) cpSeqEl.textContent = `seq #${cp.seq}`;
    if (cpTimeEl) {
      const snapCount = Array.isArray(cp.sharedFolderSnapshots) ? cp.sharedFolderSnapshots.length : 0;
      cpTimeEl.textContent = `${formatClock(cp.timestamp)} · 覆盖 ${snapCount} 个可写共享目录快照 · 改动计数 ${cp.changedFileCount || 0}`;
    }

    if (cpSnapsEl) {
      cpSnapsEl.textContent = '';
      const snaps = Array.isArray(cp.sharedFolderSnapshots) ? cp.sharedFolderSnapshots : [];
      if (snaps.length === 0) {
        const chip = document.createElement('span');
        chip.className = 'tl-snap-chip empty';
        chip.textContent = '无关联 RW 共享目录快照（倒带将仅同步 Agent 记忆与新思路）';
        cpSnapsEl.appendChild(chip);
      } else {
        for (const s of snaps) {
          const chip = document.createElement('span');
          chip.className = 'tl-snap-chip';
          const methodTag = s.method === 'apfs_clonefile' ? 'APFS CoW' : 'Copy';
          chip.textContent = `📁 ${s.mountName} · ${s.fileCount} 文件 (${methodTag})`;
          chip.title = `${s.guestPath} (${s.snapshotId})`;
          cpSnapsEl.appendChild(chip);
        }
      }
    }

    if (btnRewind) {
      btnRewind.disabled = actionBusy || !cp.checkpointId || Boolean(latestState?.recoveryRequired);
    }
  }

  function createStepRowElement(step, isAfterCursor) {
    const row = document.createElement('div');
    row.className = 'tl-step-row' + (isAfterCursor ? ' after-cursor' : '');
    if (step.id) row.dataset.stepId = step.id;

    const seqEl = document.createElement('span');
    seqEl.className = 'tl-step-seq';
    seqEl.textContent = `#${step.seq}`;

    const srcEl = document.createElement('span');
    srcEl.className = 'tl-source-pill';
    srcEl.dataset.source = step.source || 'system';
    srcEl.textContent = SOURCE_LABELS[step.source] || step.source || '系统';

    const bodyEl = document.createElement('div');
    bodyEl.className = 'tl-step-body';

    const sumEl = document.createElement('div');
    sumEl.className = 'tl-step-summary';
    const icon = KIND_ICONS[step.kind] || '•';
    sumEl.textContent = `${icon} ${step.summary || step.kind}`;

    const metaEl = document.createElement('div');
    metaEl.className = 'tl-step-meta';
    const metaParts = [];
    if (step.appName) metaParts.push(step.appName);
    if (step.targetRole) metaParts.push(step.targetRole);
    if (step.targetLabel) metaParts.push(`「${step.targetLabel}」`);
    if (step.hotkey) metaParts.push(step.hotkey);
    if (step.commandPreview) metaParts.push(step.commandPreview);
    if (metaParts.length > 0) {
      const txt = document.createElement('span');
      txt.textContent = metaParts.join(' · ');
      metaEl.appendChild(txt);
    }
    if (step.privacyRedacted) {
      const pTag = document.createElement('span');
      pTag.className = 'tl-privacy-tag';
      pTag.textContent = '🔒 隐私已致盲';
      metaEl.appendChild(pTag);
    }

    bodyEl.appendChild(sumEl);
    if (metaEl.childNodes.length > 0) {
      bodyEl.appendChild(metaEl);
    }

    const timeEl = document.createElement('span');
    timeEl.className = 'tl-step-time';
    timeEl.textContent = formatClock(step.timestamp);

    row.append(seqEl, srcEl, bodyEl, timeEl);
    return row;
  }

  function renderSemanticEpisodes(pt, cursorSeq) {
    if (!stepsListEl) return;
    stepsListEl.textContent = '';
    const allEpisodes = pt && Array.isArray(pt.episodes) ? pt.episodes : [];
    const filtered =
      sourceFilter === 'all'
        ? allEpisodes
        : allEpisodes.filter((ep) => ep && ep.source === sourceFilter);

    if (stepCountEl) {
      const totalSteps =
        typeof latestState?.totalSteps === 'number' ? latestState.totalSteps : getSteps().length;
      stepCountEl.textContent = `${filtered.length} 章节 · ${totalSteps} 步`;
    }

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'tl-step-empty';
      empty.textContent =
        allEpisodes.length === 0
          ? '尚无语义章节 — 开启轨迹录制并操作后，将按来源、应用与时间间隔自动聚合章节。'
          : '当前筛选来源下暂无语义章节。';
      stepsListEl.appendChild(empty);
      return;
    }

    for (const ep of filtered) {
      const card = document.createElement('div');
      card.className = 'tl-episode-card';
      card.dataset.episodeId = ep.episodeId;

      const isExpanded = expandedEpisodeIds.has(ep.episodeId);
      const headBtn = document.createElement('button');
      headBtn.type = 'button';
      headBtn.className = 'tl-episode-head';
      headBtn.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');

      const left = document.createElement('div');
      left.className = 'tl-episode-head-left';

      const chevron = document.createElement('span');
      chevron.className = 'tl-episode-chevron';
      chevron.textContent = isExpanded ? '▼' : '▶';

      const srcEl = document.createElement('span');
      srcEl.className = 'tl-source-pill';
      srcEl.dataset.source = ep.source || 'system';
      srcEl.textContent = SOURCE_LABELS[ep.source] || ep.source || '系统';

      const titleEl = document.createElement('span');
      titleEl.className = 'tl-episode-title';
      titleEl.textContent = ep.title || `章节 #${ep.startSeq}..#${ep.endSeq}`;

      left.append(chevron, srcEl, titleEl);

      const right = document.createElement('div');
      right.className = 'tl-episode-head-right';

      const meta = document.createElement('span');
      meta.className = 'tl-episode-meta';
      meta.textContent = `${ep.stepCount} 步 · #${ep.startSeq}–#${ep.endSeq} · ${formatClock(ep.startedAt)}`;
      right.appendChild(meta);

      headBtn.append(left, right);
      headBtn.addEventListener('click', () => {
        if (expandedEpisodeIds.has(ep.episodeId)) {
          expandedEpisodeIds.delete(ep.episodeId);
        } else {
          expandedEpisodeIds.add(ep.episodeId);
        }
        renderAll();
      });

      card.appendChild(headBtn);

      if (isExpanded && Array.isArray(ep.steps) && ep.steps.length > 0) {
        const body = document.createElement('div');
        body.className = 'tl-episode-body';
        for (const step of ep.steps) {
          const isAfterCursor =
            cursorSeq !== null && typeof step.seq === 'number' && step.seq > cursorSeq;
          body.appendChild(createStepRowElement(step, isAfterCursor));
        }
        card.appendChild(body);
      }

      stepsListEl.appendChild(card);
    }
  }

  function renderRawSteps(cursorSeq) {
    if (!stepsListEl) return;
    stepsListEl.textContent = '';
    const allSteps = getSteps();
    const filtered =
      sourceFilter === 'all'
        ? allSteps
        : allSteps.filter((s) => s && s.source === sourceFilter);

    if (stepCountEl) {
      const total = typeof latestState?.totalSteps === 'number' ? latestState.totalSteps : allSteps.length;
      stepCountEl.textContent =
        sourceFilter === 'all' ? `${total} 步` : `${filtered.length} / ${total} 步`;
    }

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'tl-step-empty';
      empty.textContent =
        allSteps.length === 0
          ? '尚无已录制的操作轨迹 — 接管操作并交还、或 Agent / 黑盒 CUA 操作虚拟机后将在此实时显示。'
          : '当前筛选来源下暂无轨迹步骤。';
      stepsListEl.appendChild(empty);
      return;
    }

    let dividerInserted = false;
    for (const step of filtered) {
      const isAfterCursor = cursorSeq !== null && typeof step.seq === 'number' && step.seq > cursorSeq;
      if (isAfterCursor && !dividerInserted) {
        dividerInserted = true;
        const div = document.createElement('div');
        div.className = 'tl-step-divider';
        div.textContent = `以上位于选中检查点（#${cursorSeq}）及之前 · 以下步骤在倒带后将由 AI 换思路重走`;
        stepsListEl.appendChild(div);
      }
      stepsListEl.appendChild(createStepRowElement(step, isAfterCursor));
    }
  }

  function syncViewModeButtons(effectiveMode) {
    if (btnViewEpisodes) {
      const isEp = effectiveMode === 'episodes';
      btnViewEpisodes.classList.toggle('active', isEp);
      btnViewEpisodes.setAttribute('aria-selected', isEp ? 'true' : 'false');
    }
    if (btnViewSteps) {
      const isSt = effectiveMode === 'steps';
      btnViewSteps.classList.toggle('active', isSt);
      btnViewSteps.setAttribute('aria-selected', isSt ? 'true' : 'false');
    }
  }

  function renderAll() {
    if (!latestState) return;

    const vmState = latestState.vmState || 'stopped';
    const isRunningOrPaused = vmState === 'running' || vmState === 'paused';
    const isHuman = Boolean(latestState.humanTakeover) && isRunningOrPaused;
    if (vmChipEl) {
      vmChipEl.dataset.state = isHuman ? 'human' : vmState;
      vmChipEl.textContent = isHuman
        ? '○ 人类接管中'
        : vmState === 'running'
          ? (latestState.guestConnected ? '● macOS · Guest 已连' : '● macOS 运行中')
          : vmState === 'paused'
            ? '⏸ macOS 已冻结'
            : `⏹ ${vmState}`;
    }

    const recOn = latestState.recordingEnabled === true;
    const recStatus =
      typeof latestState.recordingStatus === 'string'
        ? latestState.recordingStatus
        : recOn
          ? 'on'
          : 'off';
    if (btnToggleRec) {
      btnToggleRec.classList.toggle('recording-on', recStatus === 'on');
      btnToggleRec.classList.toggle(
        'recording-warn',
        recStatus === 'pending_stop' || recStatus === 'unknown',
      );
      btnToggleRec.setAttribute('aria-pressed', recOn ? 'true' : 'false');
      if (recStatus === 'on') {
        btnToggleRec.textContent = '⏺ 录制中';
        btnToggleRec.title = '已由 Guest 确认录制中（敏感焦点与未知焦点物理零采集）— 点击停止';
      } else if (recStatus === 'pending_stop') {
        btnToggleRec.textContent = '⏳ 停录确认中…';
        btnToggleRec.title = '宿主机已立即停收轨迹，正在等待 Guest 清空缓冲并确认停录';
      } else if (recStatus === 'unknown') {
        btnToggleRec.textContent = recOn ? '⚠️ 录制未确认' : '⚠️ 未确认停录';
        btnToggleRec.title = recOn
          ? '宿主机已请求开启录制，但 Guest 未确认（断联或旧版 Guest）'
          : '宿主机已停收，Guest 未确认停录（断联或旧版 Guest，请升级/重连后复核）';
      } else {
        btnToggleRec.textContent = '⏸ 录制已停';
        btnToggleRec.title = '轨迹录制已关闭（默认关闭）— 点击显式开启';
      }
      btnToggleRec.disabled = actionBusy || recStatus === 'pending_stop';
    }
    if (recoveryBannerEl) {
      const needRecovery = Boolean(latestState.recoveryRequired);
      recoveryBannerEl.classList.toggle('hidden', !needRecovery);
      if (needRecovery && recoveryTextEl) {
        recoveryTextEl.textContent =
          latestState.recoveryReason ||
          '检测到未完成或补偿失败的工作区恢复事务，已锁定 Agent 写入。请人工检查目录后再解除写锁。';
      }
      if (btnAckRecovery) {
        btnAckRecovery.disabled = actionBusy;
      }
    }
    if (btnCreateCp) {
      btnCreateCp.disabled = actionBusy || !isRunningOrPaused || Boolean(latestState.recoveryRequired);
    }

    const checkpoints = getCheckpoints();
    const steps = getSteps();
    const pt = getProcessTree();
    const useTree = isProcessTreeMode();

    if (btnExport) {
      btnExport.disabled = actionBusy || (steps.length === 0 && checkpoints.length === 0);
    }

    const pr = latestState.pendingRewind;
    if (rewindBannerEl) {
      const showBanner = Boolean(pr && pr.status === 'pending');
      rewindBannerEl.classList.toggle('hidden', !showBanner);
      if (showBanner && rewindTextEl) {
        const mounts = Array.isArray(pr.restoredMountNames) && pr.restoredMountNames.length > 0
          ? `（已还原目录：${pr.restoredMountNames.join('、')}）`
          : '';
        const instr = pr.instruction ? ` · 新思路：「${pr.instruction}」` : '';
        rewindTextEl.textContent = `已倒带至「${pr.targetLabel}」(#${pr.targetSeq})${mounts}${instr}`;
      }
      if (showBanner && rewindHintEl) {
        rewindHintEl.textContent = `等待 Agent 确认 ackRewindId=${pr.rewindId}`;
      }
    }

    let cursorSeq = null;
    if (useTree && pt) {
      const { node, index, missingSelectedId } = resolveSelectedProcessNode(pt);
      if (cpCountEl) {
        const activeBranchCount = pt.branches.filter((b) => b.status !== 'archived').length;
        cpCountEl.textContent = `${pt.nodes.length} 节点 · ${activeBranchCount} 分支`;
      }
      renderPositionsStrip(pt, node, missingSelectedId);
      renderProcessTreeGraph(pt, node);
      renderProcessNodeDetail(pt, node, index, missingSelectedId);
      cursorSeq = node && typeof node.seq === 'number' ? node.seq : null;
    } else {
      if (positionsStripEl) positionsStripEl.classList.add('hidden');
      if (cpCountEl) {
        cpCountEl.textContent = `${checkpoints.length} 检查点`;
      }
      const { cp, index, missingSelectedId } = resolveSelectedCheckpoint(checkpoints);
      renderLegacyCheckpointDetail(checkpoints, index, missingSelectedId);
      cursorSeq = cp && typeof cp.seq === 'number' ? cp.seq : null;
    }

    const hasEpisodes = Boolean(pt && Array.isArray(pt.episodes) && pt.episodes.length > 0);
    const effectiveBottomMode = userPinnedBottomView
      ? bottomViewMode
      : (hasEpisodes ? 'episodes' : 'steps');
    syncViewModeButtons(effectiveBottomMode);
    if (effectiveBottomMode === 'episodes' && pt) {
      renderSemanticEpisodes(pt, cursorSeq);
    } else {
      renderRawSteps(cursorSeq);
    }
  }

  cpSliderEl?.addEventListener('input', () => {
    const checkpoints = getCheckpoints();
    const idx = Number.parseInt(cpSliderEl.value, 10);
    if (Number.isFinite(idx) && idx >= 0 && idx < checkpoints.length) {
      selectedCheckpointId = checkpoints[idx].checkpointId;
      renderAll();
    }
  });

  viewModeGroupEl?.addEventListener('click', (ev) => {
    const target = ev.target;
    if (!(target instanceof HTMLElement)) return;
    const btn = typeof target.closest === 'function' ? target.closest('.tl-mode-btn') : target;
    if (!btn) return;
    const next = btn.getAttribute('data-view');
    if (next !== 'episodes' && next !== 'steps') return;
    bottomViewMode = next;
    userPinnedBottomView = true;
    renderAll();
  });

  btnViewEpisodes?.addEventListener('click', () => {
    bottomViewMode = 'episodes';
    userPinnedBottomView = true;
    renderAll();
  });

  btnViewSteps?.addEventListener('click', () => {
    bottomViewMode = 'steps';
    userPinnedBottomView = true;
    renderAll();
  });

  filterGroupEl?.addEventListener('click', (ev) => {
    const target = ev.target;
    if (!(target instanceof HTMLElement)) return;
    const btn = typeof target.closest === 'function' ? target.closest('.tl-filter-btn') : target;
    if (!btn) return;
    const next = btn.getAttribute('data-source') || 'all';
    sourceFilter = next;
    for (const el of filterGroupEl.querySelectorAll('.tl-filter-btn')) {
      el.classList.toggle('active', el.getAttribute('data-source') === sourceFilter);
    }
    renderAll();
  });

  btnMarkHere?.addEventListener('click', async () => {
    if (actionBusy) return;
    actionBusy = true;
    renderAll();
    try {
      const res = await window.__batonpassTimeline?.markHere();
      if (res && res.ok && res.payload) {
        latestState = res.payload;
        setToast(`📍 已零暂停标记「${res.node?.label || '阶段书签'}」（现场未中断）`, 'ok');
      } else {
        setToast(res?.error || '添加书签失败', 'error');
      }
    } catch (err) {
      setToast(String(err), 'error');
    } finally {
      actionBusy = false;
      renderAll();
    }
  });

  btnTakeoverLive?.addEventListener('click', async () => {
    if (actionBusy) return;
    actionBusy = true;
    renderAll();
    try {
      const res = await window.__batonpassTimeline?.takeoverLive();
      if (res && res.ok && res.payload) {
        latestState = res.payload;
        setToast('✋ 已接管虚拟机现场（MCP 观察已隐私致盲）', 'ok');
      } else {
        setToast(res?.error || '接管现场失败', 'error');
      }
    } catch (err) {
      setToast(String(err), 'error');
    } finally {
      actionBusy = false;
      renderAll();
    }
  });

  btnJumpFileBase?.addEventListener('click', () => {
    const pt = getProcessTree();
    if (!pt) return;
    const { node } = resolveSelectedProcessNode(pt);
    if (node && node.fileBaseNodeId) {
      selectProcessTreeNode(node.fileBaseNodeId);
    }
  });

  btnNodeStar?.addEventListener('click', async () => {
    const pt = getProcessTree();
    if (actionBusy || !pt) return;
    const { node, missingSelectedId } = resolveSelectedProcessNode(pt);
    if (!node || missingSelectedId) return;
    actionBusy = true;
    renderAll();
    try {
      const res = await window.__batonpassTimeline?.toggleStar(node.nodeId);
      if (res && res.ok && res.payload) {
        latestState = res.payload;
        setToast(res.node?.starred ? '⭐ 已星标并钉住快照防滚动清理' : '已取消星标', 'ok');
      } else {
        setToast(res?.error || '切换星标失败', 'error');
      }
    } catch (err) {
      setToast(String(err), 'error');
    } finally {
      actionBusy = false;
      renderAll();
    }
  });

  btnNodeReject?.addEventListener('click', async () => {
    const pt = getProcessTree();
    if (actionBusy || !pt) return;
    const { node, missingSelectedId } = resolveSelectedProcessNode(pt);
    if (!node || missingSelectedId) return;
    actionBusy = true;
    renderAll();
    try {
      const res = await window.__batonpassTimeline?.toggleReject(node.nodeId);
      if (res && res.ok && res.payload) {
        latestState = res.payload;
        setToast(res.node?.rejected ? '🚫 已标记该节点为否决思路（不影响星标）' : '已取消否决标记', 'ok');
      } else {
        setToast(res?.error || '切换否决标记失败', 'error');
      }
    } catch (err) {
      setToast(String(err), 'error');
    } finally {
      actionBusy = false;
      renderAll();
    }
  });

  btnNodeFork?.addEventListener('click', async () => {
    const pt = getProcessTree();
    if (actionBusy || !pt || latestState?.recoveryRequired) return;
    const { node, missingSelectedId } = resolveSelectedProcessNode(pt);
    if (!node || missingSelectedId || node.kind !== 'sealed') return;
    actionBusy = true;
    renderAll();
    try {
      const res = await window.__batonpassTimeline?.forkBranch(node.nodeId);
      if (res && res.ok && res.payload) {
        latestState = res.payload;
        setToast(
          `🌿 已另开独立候选分支「${res.branch?.label || '草稿分支'}」（独立副本 · 原件未改，现场继续不受影响）`,
          'ok',
        );
      } else {
        setToast(res?.error || '创建候选分支失败', 'error');
      }
    } catch (err) {
      setToast(String(err), 'error');
    } finally {
      actionBusy = false;
      renderAll();
    }
  });

  async function runCompareWithLive(nodeId) {
    if (actionBusy || !nodeId) return;
    actionBusy = true;
    renderAll();
    try {
      const res = await window.__batonpassTimeline?.compareNodes(nodeId, 'live');
      if (res && res.ok && res.diff) {
        activeDiffResult = res.diff;
        setToast(`⚖️ 已生成差异对比（共 ${res.diff.totalChanged} 处变化，零宿主机路径暴露）`, 'ok');
      } else {
        setToast(res?.error || '生成差异对比失败', 'error');
      }
    } catch (err) {
      setToast(String(err), 'error');
    } finally {
      actionBusy = false;
      renderAll();
    }
  }

  btnNodeCompare?.addEventListener('click', async () => {
    const pt = getProcessTree();
    if (!pt) return;
    const { node, missingSelectedId } = resolveSelectedProcessNode(pt);
    if (!node || missingSelectedId) return;
    await runCompareWithLive(node.nodeId);
  });

  btnCompareCandidate?.addEventListener('click', async () => {
    const pt = getProcessTree();
    const candNodeId = pt?.positions?.candidateNodeId;
    if (!candNodeId) return;
    await runCompareWithLive(candNodeId);
  });

  btnCloseDiff?.addEventListener('click', () => {
    activeDiffResult = null;
    renderDiffDrawer();
  });

  btnToggleRec?.addEventListener('click', async () => {
    if (actionBusy || !latestState) return;
    actionBusy = true;
    renderAll();
    try {
      const next = latestState.recordingEnabled !== true;
      const res = await window.__batonpassTimeline?.setRecording(next);
      if (res && res.ok && res.payload) {
        latestState = res.payload;
        const status = res.payload.recordingStatus || (next ? 'on' : 'off');
        if (status === 'on') {
          setToast('⏺ Guest 已确认开启轨迹录制（敏感与未知焦点物理零采集）', 'ok');
        } else if (status === 'off') {
          setToast('⏸ Guest 已确认清空缓冲并停止轨迹录制', 'ok');
        } else if (status === 'pending_stop') {
          setToast('⏳ 宿主机已停收轨迹，等待 Guest 确认停录…', '');
        } else {
          setToast(
            next
              ? '⚠️ 宿主机已请求开启录制，但 Guest 未确认（断联或旧版 Guest）'
              : '⚠️ 宿主机已停收，Guest 未确认停录（断联或旧版 Guest）',
            'error',
          );
        }
      } else {
        setToast(res?.error || '切换录制状态失败', 'error');
      }
    } catch (err) {
      setToast(String(err), 'error');
    } finally {
      actionBusy = false;
      renderAll();
    }
  });

  btnAckRecovery?.addEventListener('click', async () => {
    if (actionBusy) return;
    actionBusy = true;
    renderAll();
    try {
      const res = await window.__batonpassTimeline?.acknowledgeRecovery();
      if (res && res.ok && res.payload) {
        latestState = res.payload;
        setToast('🔓 已确认人工核对工作区并解除安全写锁', 'ok');
      } else {
        setToast(res?.error || '解除恢复写锁失败', 'error');
      }
    } catch (err) {
      setToast(String(err), 'error');
    } finally {
      actionBusy = false;
      renderAll();
    }
  });

  btnCreateCp?.addEventListener('click', async () => {
    if (actionBusy) return;
    actionBusy = true;
    renderAll();
    try {
      const res = await window.__batonpassTimeline?.createCheckpoint('手动检查点');
      if (res && res.ok && res.payload) {
        latestState = res.payload;
        if (res.checkpoint && res.checkpoint.checkpointId) {
          selectedCheckpointId = res.checkpoint.checkpointId;
          const pt = getProcessTree();
          const matchedNode = pt?.nodes?.find(
            (n) => n && n.checkpointId === res.checkpoint.checkpointId,
          );
          if (matchedNode) {
            selectedNodeId = matchedNode.nodeId;
          }
        }
        setToast(`📸 已记录检查点「${res.checkpoint?.label || '手动检查点'}」`, 'ok');
      } else {
        setToast(res?.error || '记录检查点失败', 'error');
      }
    } catch (err) {
      setToast(String(err), 'error');
    } finally {
      actionBusy = false;
      renderAll();
    }
  });

  btnRewind?.addEventListener('click', async () => {
    if (actionBusy || latestState?.recoveryRequired) return;

    if (isProcessTreeMode()) {
      const pt = getProcessTree();
      const resolved = resolveSelectedProcessNode(pt);
      if (!resolved.node || resolved.missingSelectedId) {
        if (resolved.missingSelectedId) {
          setToast('⚠️ 该节点已过期或不可用，请重新选择后再操作', 'error');
          renderAll();
        }
        return;
      }
      const node = resolved.node;
      if (node.nodeId === pt?.positions?.liveHeadNodeId) {
        return;
      }
      if (node.kind !== 'sealed' || !Array.isArray(node.sharedFolderSnapshots) || node.sharedFolderSnapshots.length === 0) {
        setToast('⚠️ 仅「📦 已封存」节点支持分叉或切支，请先跳至最近的已封存基线节点', 'error');
        renderAll();
        return;
      }
      const isSameLiveBranch = node.branchId === pt?.positions?.liveBranchId;
      const targetBranch = Array.isArray(pt?.branches)
        ? pt.branches.find((b) => b && b.branchId === node.branchId)
        : null;
      const isTargetBranchTip = Boolean(targetBranch && targetBranch.headNodeId === node.nodeId);
      const mustFork = isSameLiveBranch || !isTargetBranchTip;
      const instruction = (instructionInputEl?.value || '').trim();
      actionBusy = true;
      renderAll();
      try {
        const res = mustFork
          ? await window.__batonpassTimeline?.forkAndSwitch(node.nodeId, {
              ...(instruction ? { instruction } : {}),
            })
          : await window.__batonpassTimeline?.switchBranch(node.branchId, {
              nodeId: node.nodeId,
              ...(instruction ? { instruction } : {}),
            });
        if (res && res.ok && res.payload) {
          latestState = res.payload;
          if (res.activeNode?.nodeId) {
            selectedNodeId = res.activeNode.nodeId;
          }
          if (instructionInputEl) instructionInputEl.value = '';
          const verb = mustFork ? '🌿 已开新分支并切到' : '▶ 已切到';
          setToast(
            `${verb}「${res.branch?.label || '目标分支'}」（原分支已保留，随时可切回）`,
            'ok',
          );
        } else {
          setToast(res?.error || '分支切换失败', 'error');
        }
      } catch (err) {
        setToast(String(err), 'error');
      } finally {
        actionBusy = false;
        renderAll();
      }
      return;
    }

    const resolved = resolveSelectedCheckpoint(getCheckpoints());
    if (!resolved.cp || resolved.missingSelectedId) {
      if (resolved.missingSelectedId) {
        setToast('⚠️ 该检查点已过期或不可用，请重新选择后再倒带', 'error');
        renderAll();
      }
      return;
    }
    const targetCheckpointId = resolved.cp.checkpointId;

    actionBusy = true;
    renderAll();
    try {
      const instruction = (instructionInputEl?.value || '').trim();
      const res = await window.__batonpassTimeline?.rewind(targetCheckpointId, instruction || undefined);
      if (res && res.ok && res.payload) {
        latestState = res.payload;
        if (instructionInputEl) instructionInputEl.value = '';
        const mounts = Array.isArray(res.restoredMountNames) && res.restoredMountNames.length > 0
          ? `（已 APFS 还原 ${res.restoredMountNames.join('、')}，.git/ 零改动）`
          : '';
        setToast(`↺ 已倒带至检查点${mounts} — Agent 已锁定，等待确认新思路`, 'ok');
      } else {
        setToast(res?.error || '倒带失败', 'error');
      }
    } catch (err) {
      setToast(String(err), 'error');
    } finally {
      actionBusy = false;
      renderAll();
    }
  });

  btnExport?.addEventListener('click', async () => {
    if (actionBusy) return;
    actionBusy = true;
    renderAll();
    try {
      const res = await window.__batonpassTimeline?.exportJsonl();
      if (res && res.ok) {
        setToast(`📄 已导出脱敏轨迹 JSONL（${res.lineCount || 0} 行，0600 权限）`, 'ok');
      } else if (res && res.cancelled) {
        setToast('已取消导出', '');
      } else {
        setToast(res?.error || '导出 JSONL 失败', 'error');
      }
    } catch (err) {
      setToast(String(err), 'error');
    } finally {
      actionBusy = false;
      renderAll();
    }
  });

  window.__batonpassTimeline?.onState((payload) => {
    if (payload && typeof payload === 'object') {
      latestState = payload;
      renderAll();
    }
  });

  void window.__batonpassTimeline
    ?.getState()
    .then((res) => {
      if (res && res.ok && res.payload) {
        latestState = res.payload;
        renderAll();
      }
    })
    .catch((err) => {
      setToast(String(err), 'error');
    });
})();
