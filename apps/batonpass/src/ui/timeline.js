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
  const cpCountEl = document.getElementById('tl-cp-count');
  const cpPosEl = document.getElementById('tl-cp-pos');
  const cpSliderEl = document.getElementById('tl-cp-slider');
  const cpTrackEl = document.getElementById('tl-cp-track');
  const thumbImgEl = document.getElementById('tl-thumb-img');
  const thumbEmptyEl = document.getElementById('tl-thumb-empty');
  const cpTriggerEl = document.getElementById('tl-cp-trigger');
  const cpLabelEl = document.getElementById('tl-cp-label');
  const cpSeqEl = document.getElementById('tl-cp-seq');
  const cpTimeEl = document.getElementById('tl-cp-time');
  const cpSnapsEl = document.getElementById('tl-cp-snaps');
  const instructionInputEl = document.getElementById('tl-rewind-instruction');
  const btnRewind = document.getElementById('btn-rewind');
  const stepCountEl = document.getElementById('tl-step-count');
  const filterGroupEl = document.getElementById('tl-filter-group');
  const stepsListEl = document.getElementById('tl-steps-list');
  const toastEl = document.getElementById('tl-toast');

  const SAFE_BASE64_RE = /^[A-Za-z0-9+/=]+$/;
  const MAX_THUMBNAIL_B64 = 65536;

  const TRIGGER_LABELS = {
    baseline: '🏁 基线',
    handoff: '🤝 人类交还',
    file_change: '📁 文件变化',
    agent_milestone: '⚡ Agent 里程碑',
    manual: '📸 手动打点',
    pre_rewind: '↺ 倒带前备份',
  };

  const SOURCE_LABELS = {
    human: '👤 人类示范',
    agent: '🤖 Agent',
    external_cua: '🕵️ 黑盒 CUA',
    system: '⚙️ 系统',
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
  let sourceFilter = 'all';
  let actionBusy = false;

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

  function renderCheckpointDetail(checkpoints, selectedIndex, missingSelectedId) {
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

    const validThumb =
      typeof cp.thumbnailBase64 === 'string' &&
      cp.thumbnailBase64.length > 0 &&
      cp.thumbnailBase64.length <= MAX_THUMBNAIL_B64 &&
      SAFE_BASE64_RE.test(cp.thumbnailBase64) &&
      !cp.privacyRedacted;

    if (thumbImgEl && thumbEmptyEl) {
      if (validThumb) {
        thumbImgEl.src = `data:image/jpeg;base64,${cp.thumbnailBase64}`;
        thumbImgEl.classList.remove('hidden');
        thumbEmptyEl.classList.add('hidden');
      } else {
        thumbImgEl.classList.add('hidden');
        thumbImgEl.removeAttribute('src');
        thumbEmptyEl.classList.remove('hidden');
        thumbEmptyEl.textContent = cp.privacyRedacted
          ? '🔒 隐私保护：敏感画面缩略图已致盲'
          : '无画面缩略图（仅包含语义轨迹与目录快照）';
      }
    }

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

  function renderSteps(selectedCp) {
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

    const cursorSeq = selectedCp && typeof selectedCp.seq === 'number' ? selectedCp.seq : null;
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

      const row = document.createElement('div');
      row.className = 'tl-step-row' + (isAfterCursor ? ' after-cursor' : '');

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
      stepsListEl.appendChild(row);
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
    if (btnExport) {
      btnExport.disabled = actionBusy || (steps.length === 0 && checkpoints.length === 0);
    }
    if (cpCountEl) {
      cpCountEl.textContent = `${checkpoints.length} 检查点`;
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

    const { cp, index, missingSelectedId } = resolveSelectedCheckpoint(checkpoints);
    renderCheckpointDetail(checkpoints, index, missingSelectedId);
    renderSteps(cp);
  }

  cpSliderEl?.addEventListener('input', () => {
    const checkpoints = getCheckpoints();
    const idx = Number.parseInt(cpSliderEl.value, 10);
    if (Number.isFinite(idx) && idx >= 0 && idx < checkpoints.length) {
      selectedCheckpointId = checkpoints[idx].checkpointId;
      renderAll();
    }
  });

  filterGroupEl?.addEventListener('click', (ev) => {
    const target = ev.target;
    if (!(target instanceof HTMLElement)) return;
    const btn = target.closest('.tl-filter-btn');
    if (!btn) return;
    const next = btn.getAttribute('data-source') || 'all';
    sourceFilter = next;
    for (const el of filterGroupEl.querySelectorAll('.tl-filter-btn')) {
      el.classList.toggle('active', el.getAttribute('data-source') === sourceFilter);
    }
    renderAll();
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
    const resolved = resolveSelectedCheckpoint(getCheckpoints());
    if (actionBusy || !resolved.cp || resolved.missingSelectedId || latestState?.recoveryRequired) {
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

  window.__batonpassTimeline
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
