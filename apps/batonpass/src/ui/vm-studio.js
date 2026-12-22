'use strict';

(() => {
  const api = window.__batonpassVmStudio;
  if (!api) return;

  const stateBadge = document.getElementById('vm-state-badge');
  const btnRefresh = document.getElementById('btn-refresh');
  const banner = document.getElementById('banner');
  const bannerText = document.getElementById('banner-text');
  const btnBannerClose = document.getElementById('btn-banner-close');

  const diskPill = document.getElementById('disk-pill');
  const hwHost = document.getElementById('hw-host');
  const hwOs = document.getElementById('hw-os');
  const hwPlan = document.getElementById('hw-plan');
  const hwDiskPlan = document.getElementById('hw-disk-plan');
  const hwImage = document.getElementById('hw-image');
  const hwImageSub = document.getElementById('hw-image-sub');
  const storageSelect = document.getElementById('storage-select');
  const btnFetchImage = document.getElementById('btn-fetch-image');
  const warningsList = document.getElementById('warnings-list');

  const btnPresetEco = document.getElementById('btn-preset-eco');
  const btnPresetBalanced = document.getElementById('btn-preset-balanced');
  const btnPresetPerformance = document.getElementById('btn-preset-performance');
  const vmConfigHint = document.getElementById('vm-config-hint');
  const vmDiskWarning = document.getElementById('vm-disk-warning');
  const cfgCpuSelect = document.getElementById('cfg-cpu-select');
  const cfgMemSelect = document.getElementById('cfg-mem-select');
  const cfgDiskSelect = document.getElementById('cfg-disk-select');
  const cfgDiskInput = document.getElementById('cfg-disk-input');
  const cfgAudioOutput = document.getElementById('cfg-audio-output');
  const cfgMicEnabled = document.getElementById('cfg-mic-enabled');
  const vmMicPermBadge = document.getElementById('vm-mic-perm-badge');
  const btnOpenMicSettings = document.getElementById('btn-open-mic-settings');
  const btnVmRestartAudio = document.getElementById('btn-vm-restart-audio');

  const deployBox = document.getElementById('deploy-box');
  const btnInstallAuto = document.getElementById('btn-install-auto');
  const btnInstallIpsw = document.getElementById('btn-install-ipsw');

  const progressBox = document.getElementById('progress-box');
  const progressPhase = document.getElementById('progress-phase');
  const progressStats = document.getElementById('progress-stats');
  const progressFill = document.getElementById('progress-fill');
  const progressMsg = document.getElementById('progress-msg');
  const btnCancelInstall = document.getElementById('btn-cancel-install');

  const vmControls = document.getElementById('vm-controls');
  const btnVmStart = document.getElementById('btn-vm-start');
  const btnVmPause = document.getElementById('btn-vm-pause');
  const btnVmResume = document.getElementById('btn-vm-resume');
  const btnVmMini = document.getElementById('btn-vm-mini');
  const btnVmFull = document.getElementById('btn-vm-full');
  const btnVmHide = document.getElementById('btn-vm-hide');
  const btnVmSuspend = document.getElementById('btn-vm-suspend');
  const btnVmStop = document.getElementById('btn-vm-stop');

  const vmGuestAgentBox = document.getElementById('vm-guest-agent-box');
  const guestAgentHint = document.getElementById('guest-agent-hint');
  const btnStudioGuestBadge = document.getElementById('btn-studio-guest-badge');
  const btnStudioSendClipboard = document.getElementById('btn-studio-send-clipboard');
  const guestAgentGuide = document.getElementById('guest-agent-guide');

  const expandDiskHint = document.getElementById('expand-disk-hint');
  const expandDiskCurrent = document.getElementById('expand-disk-current');
  const relocateRecoveryBanner = document.getElementById('relocate-recovery-banner');
  const relocateRecoveryDesc = document.getElementById('relocate-recovery-desc');
  const btnRelocateRecovery = document.getElementById('btn-relocate-recovery');
  const expandDiskSelect = document.getElementById('expand-disk-select');
  const expandDiskInput = document.getElementById('expand-disk-input');
  const btnExpandDisk = document.getElementById('btn-expand-disk');
  const expandConfirmDrawer = document.getElementById('expand-confirm-drawer');
  const expandConfirmTitle = document.getElementById('expand-confirm-title');
  const expandConfirmSummary = document.getElementById('expand-confirm-summary');
  const btnExpandCancel = document.getElementById('btn-expand-cancel');
  const btnExpandConfirm = document.getElementById('btn-expand-confirm');
  const expandGuideBox = document.getElementById('expand-guide-box');
  const expandGuideTitle = document.getElementById('expand-guide-title');
  const expandGuideDesc = document.getElementById('expand-guide-desc');
  const expandGuideCmd = document.getElementById('expand-guide-cmd');
  const btnExpandGuideClose = document.getElementById('btn-expand-guide-close');
  const btnCopyResizeCmd = document.getElementById('btn-copy-resize-cmd');
  const btnExpandStartVm = document.getElementById('btn-expand-start-vm');

  const vmSnapHint = document.getElementById('vm-snap-hint');
  const vmSnapLabel = document.getElementById('vm-snap-label');
  const vmSnapGolden = document.getElementById('vm-snap-golden');
  const btnVmSnapCreate = document.getElementById('btn-vm-snap-create');
  const vmSnapDrawer = document.getElementById('vm-snap-drawer');
  const vmSnapDrawerTitle = document.getElementById('vm-snap-drawer-title');
  const vmSnapDrawerSummary = document.getElementById('vm-snap-drawer-summary');
  const btnVmSnapCancel = document.getElementById('btn-vm-snap-cancel');
  const btnVmSnapConfirm = document.getElementById('btn-vm-snap-confirm');
  const vmSnapEmpty = document.getElementById('vm-snap-empty');
  const vmSnapList = document.getElementById('vm-snap-list');

  const folderRadarSummary = document.getElementById('folder-radar-summary');
  const btnHandoffAll = document.getElementById('btn-handoff-all');
  const btnAddFolder = document.getElementById('btn-add-folder');
  const folderEmpty = document.getElementById('folder-empty');
  const folderList = document.getElementById('folder-list');

  const diffDrawer = document.getElementById('diff-drawer');
  const diffTitle = document.getElementById('diff-title');
  const diffGitBadge = document.getElementById('diff-git-badge');
  const diffSummary = document.getElementById('diff-summary');
  const diffFiles = document.getElementById('diff-files');
  const btnDiffHandoff = document.getElementById('btn-diff-handoff');
  const btnDiffCancel = document.getElementById('btn-diff-cancel');
  const btnDiffConfirm = document.getElementById('btn-diff-confirm');

  const handoffDrawer = document.getElementById('handoff-drawer');
  const handoffTitle = document.getElementById('handoff-title');
  const handoffMeta = document.getElementById('handoff-meta');
  const handoffSummary = document.getElementById('handoff-summary');
  const handoffPreview = document.getElementById('handoff-preview');
  const btnHandoffCancel = document.getElementById('btn-handoff-cancel');
  const btnHandoffCopyOnly = document.getElementById('btn-handoff-copy-only');
  const btnHandoffCopyBaseline = document.getElementById('btn-handoff-copy-baseline');

  const STATE_LABELS = {
    not_installed: '未部署',
    downloading: '下载官方镜像中…',
    installing: '安装隔离 macOS 中…',
    stopped: '已关机',
    starting: '启动中…',
    running: '运行中',
    paused: '已冻结',
    suspending: '挂起保存中…',
    suspended: '已挂起（省内存）',
    error: '异常',
  };

  let lastPayload = null;
  let pendingRestore = null; // { grantId, snapshotId }
  let pendingVmSnapRestore = null; // { snapshotId, label }
  let pendingHandoff = null; // { grantId?: string }
  let pendingDiskExpandGb = null; // number
  let guestGuideManuallyOpen = false;
  let audioRestartPending = false;
  let lastProgressSample = null; // { ts, bytes }
  let smoothedBps = 0;

  function fmtBytes(n) {
    if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let v = n;
    let idx = 0;
    while (v >= 1024 && idx < units.length - 1) {
      v /= 1024;
      idx += 1;
    }
    return `${v >= 10 || idx === 0 ? v.toFixed(0) : v.toFixed(1)} ${units[idx]}`;
  }

  function fmtTime(ts) {
    if (!ts) return '';
    try {
      const d = new Date(ts);
      const hh = String(d.getHours()).padStart(2, '0');
      const mm = String(d.getMinutes()).padStart(2, '0');
      const ss = String(d.getSeconds()).padStart(2, '0');
      return `${hh}:${mm}:${ss}`;
    } catch {
      return '';
    }
  }

  function showBanner(msg, kind = 'info') {
    if (!banner || !bannerText) return;
    bannerText.textContent = msg;
    banner.classList.remove('hidden', 'error', 'success');
    if (kind === 'error') banner.classList.add('error');
    else if (kind === 'success') banner.classList.add('success');
  }

  function hideBanner() {
    banner?.classList.add('hidden');
  }

  function hideDiffDrawer() {
    pendingRestore = null;
    diffDrawer?.classList.add('hidden');
  }

  function hideVmSnapDrawer() {
    pendingVmSnapRestore = null;
    vmSnapDrawer?.classList.add('hidden');
  }

  function hideHandoffDrawer() {
    pendingHandoff = null;
    handoffDrawer?.classList.add('hidden');
  }

  function hideExpandConfirmDrawer() {
    pendingDiskExpandGb = null;
    expandConfirmDrawer?.classList.add('hidden');
  }

  function renderGuestAgentBox(vm, guestAgent) {
    const ga = guestAgent && typeof guestAgent === 'object' ? guestAgent : null;
    const isRunning = vm.state === 'running' || vm.state === 'paused';
    const connected = Boolean(ga?.connected) && isRunning;
    const perms = ga?.permissions || { accessibility: false, screenRecording: false };
    const permsReady = Boolean(perms.accessibility && perms.screenRecording);

    if (btnStudioGuestBadge) {
      if (connected && permsReady) {
        btnStudioGuestBadge.dataset.guestState = 'ready';
        btnStudioGuestBadge.textContent = '🟢 MCP 就绪';
      } else if (connected) {
        const missing = [];
        if (!perms.accessibility) missing.push('辅助功能');
        if (!perms.screenRecording) missing.push('录屏');
        btnStudioGuestBadge.dataset.guestState = 'warn';
        btnStudioGuestBadge.textContent = `🟡 缺${missing.join('/')}`;
      } else {
        btnStudioGuestBadge.dataset.guestState = 'disconnected';
        btnStudioGuestBadge.textContent = '⚪ 安装 Guest Agent';
      }
    }

    if (guestAgentHint) {
      if (connected && permsReady) {
        const ds = ga?.displaySize ? ` · ${ga.displaySize.width}×${ga.displaySize.height}@${ga.displaySize.scale}x` : '';
        guestAgentHint.textContent = `AF_VSOCK 52910 已就绪${ds} — 外部 MCP Agent 可安全观察与操控（人类接管立即隐私致盲，高危命令走审批卡）。`;
      } else if (connected) {
        guestAgentHint.textContent = 'Guest Agent 已连上 AF_VSOCK 52910，请在虚拟 macOS「系统设置 → 隐私与安全性」勾选辅助功能与录屏权限。';
      } else if (isRunning) {
        guestAgentHint.textContent = '虚拟 macOS 运行中但尚未连上 Guest Agent — 点击右侧「⚪ 安装 Guest Agent」查看 2 步中文安装指引。';
      } else {
        guestAgentHint.textContent = '通过 Apple 原生 AF_VSOCK 52910 零网络暴露通道连接隔离 macOS；启动虚拟机后自动挂载只读 BatonPass Tools 供一键安装。';
      }
    }

    if (btnStudioSendClipboard) {
      btnStudioSendClipboard.disabled = !connected;
      btnStudioSendClipboard.title = connected
        ? '仅限人类：一键把宿主机剪贴板文本安全发送到虚拟 macOS 粘贴板（0 MCP 暴露）'
        : '请先启动虚拟 macOS 并连上 Guest Agent';
    }

    if (guestAgentGuide) {
      guestAgentGuide.classList.toggle('hidden', !guestGuideManuallyOpen);
    }
  }

  function renderDiskExpandPanel(
    vm,
    selectedConfig,
    diskExpandOptions,
    lastExpandInfo,
    avail,
    needsRecoveryRelocation,
    trailingFreeBytes,
  ) {
    const curGb =
      typeof selectedConfig?.diskGb === 'number' && selectedConfig.diskGb > 0
        ? selectedConfig.diskGb
        : Math.max(24, Math.round((vm.diskProvisionedBytes || 0) / (1024 ** 3)));
    const canExpand = Boolean(avail?.canExpandDisk);
    const canRelocate = Boolean(avail?.canRelocateRecovery);
    const opts = Array.isArray(diskExpandOptions) ? diskExpandOptions : [];

    if (expandDiskCurrent) {
      expandDiskCurrent.textContent = `当前 ${curGb} GB，实占 ${fmtBytes(vm.diskUsedBytes)}`;
    }
    if (expandDiskHint) {
      if (curGb >= 512) {
        expandDiskHint.textContent = '当前稀疏磁盘已达到最大上限（512 GB）。';
      } else if (!canExpand) {
        expandDiskHint.textContent = '请先正常关机（非挂起）后再扩容虚拟磁盘。';
      } else {
        expandDiskHint.textContent =
          '扩容前自动保存 APFS 回滚快照，并自动将恢复分区无损迁至盘尾（防 -69519）；稀疏盘按实际写入占用，扩容不立即占宿主机空间。';
      }
    }

    if (relocateRecoveryBanner) {
      if (Boolean(needsRecoveryRelocation)) {
        const freeLabel =
          typeof trailingFreeBytes === 'number' && trailingFreeBytes > 0
            ? fmtBytes(trailingFreeBytes)
            : '已扩充';
        if (relocateRecoveryDesc) {
          relocateRecoveryDesc.textContent = canRelocate
            ? `盘尾存在 ${freeLabel} 未分配空间被 Apple_APFS_Recovery 阻挡，直接扩容会报 -69519。点击右侧按钮将自动留存 APFS 回滚快照，并在宿主机把恢复分区无损迁移至盘尾。`
            : `盘尾存在 ${freeLabel} 未分配空间被 Apple_APFS_Recovery 阻挡，直接扩容会报 -69519。请先正常关机（非挂起态）后再点击右侧按钮迁移恢复分区。`;
        }
        if (btnRelocateRecovery) {
          btnRelocateRecovery.disabled = !canRelocate;
        }
        relocateRecoveryBanner.classList.remove('hidden');
      } else {
        relocateRecoveryBanner.classList.add('hidden');
      }
    }

    const minTarget = Math.min(512, curGb + 1);
    if (expandDiskSelect) {
      const prevVal = Number(expandDiskSelect.value);
      const chosen =
        Number.isFinite(prevVal) && prevVal > curGb && prevVal <= 512
          ? prevVal
          : (opts[0] ?? minTarget);
      expandDiskSelect.textContent = '';
      for (const gb of opts) {
        const opt = document.createElement('option');
        opt.value = String(gb);
        opt.textContent = `${gb} GB（+${gb - curGb} GB）`;
        if (gb === chosen) opt.selected = true;
        expandDiskSelect.appendChild(opt);
      }
      if (opts.length === 0 && curGb < 512) {
        const opt = document.createElement('option');
        opt.value = String(minTarget);
        opt.textContent = `${minTarget} GB`;
        opt.selected = true;
        expandDiskSelect.appendChild(opt);
      }
      expandDiskSelect.disabled = !canExpand || curGb >= 512;
    }

    if (expandDiskInput) {
      expandDiskInput.min = String(minTarget);
      expandDiskInput.max = '512';
      const curInputVal = Number(expandDiskInput.value);
      if (
        document.activeElement !== expandDiskInput &&
        (!Number.isFinite(curInputVal) || curInputVal <= curGb || curInputVal > 512)
      ) {
        expandDiskInput.value = String(opts[0] ?? minTarget);
      }
      expandDiskInput.disabled = !canExpand || curGb >= 512;
    }
    if (btnExpandDisk) {
      btnExpandDisk.disabled = !canExpand || curGb >= 512;
    }
    if (!canExpand) {
      hideExpandConfirmDrawer();
    }

    if (expandGuideBox) {
      if (lastExpandInfo && typeof lastExpandInfo.newGb === 'number') {
        if (expandGuideTitle) {
          if (lastExpandInfo.previousGb === lastExpandInfo.newGb) {
            expandGuideTitle.textContent =
              '✅ 已将 Recovery 恢复分区无损迁移至盘尾并修复 GPT（已自动留好 APFS 回滚快照）';
          } else if (lastExpandInfo.recoveryRelocated) {
            expandGuideTitle.textContent =
              `✅ 已无损扩容：${lastExpandInfo.previousGb} GB → ${lastExpandInfo.newGb} GB，并已将恢复分区迁至盘尾（已自动留好 APFS 回滚快照）`;
          } else {
            expandGuideTitle.textContent =
              `✅ 已无损扩容：${lastExpandInfo.previousGb} GB → ${lastExpandInfo.newGb} GB（已自动留好 APFS 回滚快照）`;
          }
        }
        if (expandGuideDesc) {
          expandGuideDesc.textContent =
            '开机进入虚拟 macOS 后，打开「终端」粘贴运行以下命令即可让 macOS 立即识别全部新增空间（无损，自动识别 APFS 容器且不再报 -69519）：';
        }
        if (expandGuideCmd) {
          expandGuideCmd.textContent = lastExpandInfo.guestCommand || '';
        }
        if (btnExpandStartVm) {
          btnExpandStartVm.disabled = !avail?.canStart;
        }
        expandGuideBox.classList.remove('hidden');
      } else {
        expandGuideBox.classList.add('hidden');
      }
    }
  }

  async function openFolderHandoffDrawer(grantId) {
    if (typeof api.getFolderHandoffBrief !== 'function') {
      showBanner('当前运行实例暂未加载交接摘要模块，请重启最新编译版本后使用', 'error');
      return;
    }
    hideBanner();
    const res = await api.getFolderHandoffBrief(grantId);
    if (!res?.ok || !res.brief) {
      showBanner(res?.error || '生成交接摘要失败', 'error');
      return;
    }
    const brief = res.brief;
    pendingHandoff = grantId ? { grantId } : {};
    const foldersCount = Array.isArray(brief.folders) ? brief.folders.length : 0;
    const totalChanged = typeof brief.totalChangedCount === 'number' ? brief.totalChangedCount : 0;
    const redactedCount = Array.isArray(brief.folders)
      ? brief.folders.reduce(
          (acc, f) => acc + (Array.isArray(f.entries) ? f.entries.filter((e) => e.redacted).length : 0),
          0,
        )
      : 0;
    if (handoffTitle) {
      handoffTitle.textContent =
        grantId && foldersCount === 1 && brief.folders[0]?.mountName
          ? `🤝 交接摘要 ·「${brief.folders[0].mountName}」`
          : `🤝 Agent 交接摘要（${foldersCount} 个共享目录）`;
    }
    if (handoffMeta) {
      handoffMeta.textContent =
        redactedCount > 0
          ? `已自动脱敏 ${redactedCount} 项敏感文件 · /Volumes/My Shared Files/`
          : '已脱敏密钥 · 映射至 /Volumes/My Shared Files/';
    }
    if (handoffSummary) {
      handoffSummary.textContent =
        totalChanged > 0
          ? `共检测到 ${totalChanged} 处文件改动。复制后直接粘贴到虚拟 macOS 内的 ChatGPT / Skydive / Claude 对话框即可同步你的修改；选「复制并设为新基线」会立即打一份毫秒 APFS 快照，后续 Agent 改坏可一键回滚到此刻。`
          : '当前共享目录与最新快照一致（0 处改动），仍可复制确认摘要。';
    }
    if (handoffPreview) {
      handoffPreview.textContent = typeof brief.promptText === 'string' ? brief.promptText : '';
    }
    hideDiffDrawer();
    handoffDrawer?.classList.remove('hidden');
  }

  async function openFolderRestorePreview(grant) {
    const res = await api.previewRestore(grant.id);
    if (!res?.ok) {
      showBanner(res?.error || '预览快照差异失败', 'error');
      return;
    }
    const diff = res.diff || { added: [], modified: [], deleted: [], skippedGit: true };
    pendingRestore = { grantId: grant.id, snapshotId: res.snapshotId };
    if (diffTitle) diffTitle.textContent = `确认还原「${grant.mountName}」至快照 ${res.snapshotId}`;
    if (diffGitBadge) {
      diffGitBadge.textContent = diff.skippedGit ? '.git 目录受保护（跳过）' : '全量文件对比';
    }
    if (diffSummary) {
      diffSummary.textContent =
        `将撤销新增 ${diff.added.length} 项、恢复修改 ${diff.modified.length} 项、找回删除 ${diff.deleted.length} 项（还原前会自动备份当前状态）。`;
    }
    if (diffFiles) {
      const lines = [];
      for (const f of diff.added.slice(0, 20)) lines.push(`- [将删除新增] ${f}`);
      for (const f of diff.modified.slice(0, 20)) lines.push(`~ [将恢复修改] ${f}`);
      for (const f of diff.deleted.slice(0, 20)) lines.push(`+ [将找回删除] ${f}`);
      if (lines.length === 0) lines.push('(当前目录与快照一致，无差异文件)');
      diffFiles.textContent = lines.join('\n');
    }
    diffDrawer?.classList.remove('hidden');
  }

  function renderVmSnapshots(snapshots, canSnapshotVm, busyVm) {
    const list = Array.isArray(snapshots) ? snapshots : [];
    if (vmSnapLabel) vmSnapLabel.disabled = !canSnapshotVm;
    if (vmSnapGolden) vmSnapGolden.disabled = !canSnapshotVm;
    if (btnVmSnapCreate) btnVmSnapCreate.disabled = !canSnapshotVm;

    if (vmSnapHint) {
      vmSnapHint.textContent = canSnapshotVm
        ? 'APFS CoW 毫秒零增量克隆整机磁盘与配置，随时回滚至干净初始态。'
        : '请先关机（并清理挂起态）后再创建或还原整机母盘，避免活态磁盘不一致。';
    }

    if (!vmSnapList || !vmSnapEmpty) return;
    vmSnapList.textContent = '';
    if (list.length === 0) {
      vmSnapEmpty.classList.remove('hidden');
      return;
    }
    vmSnapEmpty.classList.add('hidden');

    for (const snap of list) {
      const li = document.createElement('li');
      li.className = 'vm-snap-row';

      const info = document.createElement('div');
      info.className = 'vm-snap-info';

      const titleRow = document.createElement('div');
      titleRow.className = 'vm-snap-title-row';

      const nameEl = document.createElement('span');
      nameEl.className = 'vm-snap-name';
      nameEl.textContent = snap.label || snap.snapshotId;
      titleRow.appendChild(nameEl);

      if (snap.isGolden) {
        const tag = document.createElement('span');
        tag.className = 'vm-snap-golden-tag';
        tag.textContent = '⭐ 黄金母盘';
        titleRow.appendChild(tag);
      }

      const metaEl = document.createElement('div');
      metaEl.className = 'vm-snap-meta';
      const methodLabel = snap.method === 'apfs_clonefile' ? 'APFS clonefile' : '复制回退';
      const verPart = snap.macosVersion ? `macOS ${snap.macosVersion} · ` : '';
      metaEl.textContent = `${verPart}${fmtTime(snap.createdAt)} · 占用 ${fmtBytes(snap.diskBytes)} · ${methodLabel}`;

      info.append(titleRow, metaEl);

      const actions = document.createElement('div');
      actions.className = 'vm-snap-actions';

      const restoreBtn = document.createElement('button');
      restoreBtn.type = 'button';
      restoreBtn.className = 'btn amber small';
      restoreBtn.textContent = '↩️ 还原母盘';
      restoreBtn.disabled = !canSnapshotVm;
      restoreBtn.title = canSnapshotVm ? '毫秒还原至此母盘（自动备份当前盘）' : '请先关机后再还原整机母盘';
      restoreBtn.addEventListener('click', () => {
        pendingVmSnapRestore = { snapshotId: snap.snapshotId, label: snap.label || snap.snapshotId };
        if (vmSnapDrawerTitle) {
          vmSnapDrawerTitle.textContent = `确认还原整机至「${pendingVmSnapRestore.label}」`;
        }
        if (vmSnapDrawerSummary) {
          vmSnapDrawerSummary.textContent =
            `将把隔离 macOS 整机磁盘与配置毫秒回滚到 ${fmtTime(snap.createdAt)}（${fmtBytes(snap.diskBytes)}）。还原前会自动克隆当前磁盘留作撤销备份，原母盘不会被删除。`;
        }
        vmSnapDrawer?.classList.remove('hidden');
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn danger small';
      delBtn.textContent = '删除';
      delBtn.disabled = busyVm;
      delBtn.addEventListener('click', async () => {
        if (!api.deleteVmSnapshot) return;
        delBtn.disabled = true;
        const res = await api.deleteVmSnapshot(snap.snapshotId);
        delBtn.disabled = false;
        if (!res?.ok) showBanner(res?.error || '删除整机母盘失败', 'error');
        else showBanner(`已删除整机快照「${snap.label || snap.snapshotId}」`, 'info');
      });

      actions.append(restoreBtn, delBtn);
      li.append(info, actions);
      vmSnapList.appendChild(li);
    }
  }

  function renderStorageOptions(profile, plan, busy) {
    if (!storageSelect) return;
    storageSelect.textContent = '';
    const options = [];
    const defaultDir = plan?.storageDir || '';
    if (profile && Array.isArray(profile.volumes)) {
      for (const vol of profile.volumes) {
        const dir = vol.isExternal
          ? `${vol.path.replace(/\/+$/, '')}/BatonPass/vms`
          : defaultDir || `${vol.path.replace(/\/+$/, '')}/BatonPass/vms`;
        const tag = vol.isExternal ? '外置盘' : '本机盘';
        const fsTag = vol.isApfs ? 'APFS' : '非APFS';
        options.push({
          value: dir,
          label: `[${tag} · ${fsTag}] ${vol.name}（可用 ${fmtBytes(vol.freeBytes)}）— ${dir}`,
        });
      }
    }
    if (defaultDir && !options.some((o) => o.value === defaultDir)) {
      options.unshift({ value: defaultDir, label: `默认目录 — ${defaultDir}` });
    }
    for (const opt of options) {
      const el = document.createElement('option');
      el.value = opt.value;
      el.textContent = opt.label;
      if (opt.value === defaultDir) el.selected = true;
      storageSelect.appendChild(el);
    }
    storageSelect.disabled = busy || options.length === 0;
  }

  function populateNumericSelect(selectEl, values, selectedVal, formatLabel) {
    if (!selectEl) return;
    selectEl.textContent = '';
    const list = Array.isArray(values) ? [...values] : [];
    if (typeof selectedVal === 'number' && Number.isFinite(selectedVal) && !list.includes(selectedVal)) {
      list.push(selectedVal);
      list.sort((a, b) => a - b);
    }
    for (const v of list) {
      const opt = document.createElement('option');
      opt.value = String(v);
      opt.textContent = formatLabel(v);
      if (v === selectedVal) opt.selected = true;
      selectEl.appendChild(opt);
    }
  }

  function renderVmConfigControls(configOptions, selectedConfig, editMode, diskWarning) {
    const presetButtons = [
      { key: 'eco', el: btnPresetEco },
      { key: 'balanced', el: btnPresetBalanced },
      { key: 'performance', el: btnPresetPerformance },
    ];
    const presets = Array.isArray(configOptions?.presets) ? configOptions.presets : [];
    const activePreset = selectedConfig?.preset || 'balanced';
    const isLocked = editMode === 'locked';
    const isDiskLocked = editMode !== 'all';

    for (const item of presetButtons) {
      if (!item.el) continue;
      const meta = presets.find((p) => p.id === item.key);
      if (meta) {
        item.el.textContent = meta.label;
        item.el.title = `${meta.description}（${meta.cpuCount} vCPU · ${meta.memoryGb} GB 内存 · ${meta.diskGb} GB 稀疏盘）`;
      }
      item.el.classList.toggle('active', activePreset === item.key);
      item.el.disabled = isLocked;
    }

    populateNumericSelect(
      cfgCpuSelect,
      configOptions?.cpuOptions,
      selectedConfig?.cpuCount,
      (v) => `${v} vCPU`,
    );
    populateNumericSelect(
      cfgMemSelect,
      configOptions?.memoryGbOptions,
      selectedConfig?.memoryGb,
      (v) => `${v} GB 内存`,
    );
    const presetDiskSet = new Set(Array.isArray(configOptions?.diskGbOptions) ? configOptions.diskGbOptions : []);
    populateNumericSelect(
      cfgDiskSelect,
      configOptions?.diskGbOptions,
      selectedConfig?.diskGb,
      (v) => {
        if (v === 24) return '24 GB（极限）';
        if (v === 32) return '32 GB（推荐最低）';
        if (!presetDiskSet.has(v)) return `${v} GB（自定义）`;
        return `${v} GB`;
      },
    );

    if (cfgDiskInput && typeof selectedConfig?.diskGb === 'number') {
      cfgDiskInput.min = String(configOptions?.minDiskGb ?? 24);
      cfgDiskInput.max = String(configOptions?.maxDiskGb ?? 512);
      if (document.activeElement !== cfgDiskInput) {
        cfgDiskInput.value = String(selectedConfig.diskGb);
      }
      cfgDiskInput.disabled = isDiskLocked;
    }

    if (cfgCpuSelect) cfgCpuSelect.disabled = isLocked;
    if (cfgMemSelect) cfgMemSelect.disabled = isLocked;
    if (cfgDiskSelect) cfgDiskSelect.disabled = isDiskLocked;

    if (vmConfigHint) {
      if (editMode === 'locked') {
        vmConfigHint.textContent = '请先关机后再修改 CPU / 内存';
      } else if (editMode === 'cpu_mem_only') {
        vmConfigHint.textContent = '关机态可改 CPU / 内存（下次启动生效），磁盘上限已锁定';
      } else {
        vmConfigHint.textContent = '支持快捷档位或自定义整数 GB（24–512）';
      }
    }

    if (vmDiskWarning) {
      if (diskWarning) {
        vmDiskWarning.textContent = `⚠️ ${diskWarning}`;
        vmDiskWarning.classList.remove('hidden');
      } else {
        vmDiskWarning.textContent = '';
        vmDiskWarning.classList.add('hidden');
      }
    }
  }

  const MIC_PERM_LABELS = {
    authorized: '宿主机麦克风：已授权',
    not_determined: '宿主机麦克风：开启时请求授权',
    denied: '宿主机麦克风：未授权（请在系统设置勾选 BatonPass）',
    restricted: '宿主机麦克风：受系统策略限制',
    unsupported: '宿主机麦克风：当前平台不支持',
  };

  function renderVmAudioControls(vm) {
    const audioOut = vm.audioOutputEnabled !== false;
    const micOn = vm.microphoneEnabled === true;
    const perm = typeof vm.micPermission === 'string' ? vm.micPermission : 'not_determined';
    const isRunningOrPaused = vm.state === 'running' || vm.state === 'paused';
    if (!isRunningOrPaused) {
      audioRestartPending = false;
    }

    if (cfgAudioOutput) {
      cfgAudioOutput.checked = audioOut;
    }
    if (cfgMicEnabled) {
      cfgMicEnabled.checked = micOn;
    }
    if (vmMicPermBadge) {
      vmMicPermBadge.dataset.perm = perm;
      vmMicPermBadge.textContent = MIC_PERM_LABELS[perm] || `宿主机麦克风：${perm}`;
    }
    if (btnOpenMicSettings) {
      const showSettings = perm === 'denied' || perm === 'restricted';
      btnOpenMicSettings.classList.toggle('hidden', !showSettings);
    }
    if (btnVmRestartAudio) {
      btnVmRestartAudio.classList.toggle('hidden', !(isRunningOrPaused && audioRestartPending));
    }
  }

  function renderFolders(folders, vmBusy, folderChanges) {
    if (!folderList || !folderEmpty) return;
    folderList.textContent = '';
    const list = Array.isArray(folders) ? folders : [];
    const changesMap = new Map();
    if (Array.isArray(folderChanges)) {
      for (const ch of folderChanges) {
        if (ch && typeof ch.grantId === 'string') {
          changesMap.set(ch.grantId, ch);
        }
      }
    }
    if (list.length === 0) {
      folderEmpty.classList.remove('hidden');
      return;
    }
    folderEmpty.classList.add('hidden');

    for (const grant of list) {
      const li = document.createElement('li');
      li.className = 'folder-row' + (grant.enabled ? '' : ' disabled');

      const left = document.createElement('div');
      left.className = 'folder-left';

      const toggle = document.createElement('input');
      toggle.type = 'checkbox';
      toggle.className = 'folder-toggle';
      toggle.checked = Boolean(grant.enabled);
      toggle.title = grant.enabled ? '点击暂时取消共享（不删除配置）' : '点击重新启用共享';
      toggle.addEventListener('change', async () => {
        const res = await api.setFolderEnabled(grant.id, toggle.checked);
        if (!res?.ok) showBanner(res?.error || '切换共享状态失败', 'error');
        else showBanner(toggle.checked ? `已热启用共享目录「${grant.mountName}」` : `已停用共享目录「${grant.mountName}」`, 'success');
      });

      const info = document.createElement('div');
      info.className = 'folder-info';

      const nameRow = document.createElement('div');
      nameRow.className = 'folder-name-row';

      const mountEl = document.createElement('span');
      mountEl.className = 'folder-mount';
      mountEl.textContent = grant.mountName;
      nameRow.appendChild(mountEl);

      if (grant.lastSnapshotId) {
        const snapMeta = document.createElement('span');
        snapMeta.className = 'folder-snap-meta';
        snapMeta.textContent = `最近快照 ${fmtTime(grant.lastSnapshotAt)}`;
        nameRow.appendChild(snapMeta);
      }

      const radar = grant.mode === 'rw' ? changesMap.get(grant.id) : null;
      if (radar && radar.changedCount > 0) {
        const pill = document.createElement('button');
        pill.type = 'button';
        pill.className = 'folder-change-pill';
        pill.textContent = `⚡ ${radar.changedCount} 处改动 (+${radar.added}/~${radar.modified}/-${radar.deleted})`;
        pill.title = '点击查看实时文件差异并一键还原到最近快照';
        pill.addEventListener('click', () => void openFolderRestorePreview(grant));
        nameRow.appendChild(pill);

        const handoffBtn = document.createElement('button');
        handoffBtn.type = 'button';
        handoffBtn.className = 'folder-handoff-btn';
        handoffBtn.textContent = '🤝 交接摘要';
        handoffBtn.title = '生成脱敏交接摘要，直接粘贴给虚拟 macOS 内的 Agent';
        handoffBtn.addEventListener('click', () => void openFolderHandoffDrawer(grant.id));
        nameRow.appendChild(handoffBtn);
      }

      const pathEl = document.createElement('div');
      pathEl.className = 'folder-path';
      pathEl.textContent = grant.hostPath;
      pathEl.title = grant.hostPath;

      info.append(nameRow, pathEl);
      left.append(toggle, info);

      const right = document.createElement('div');
      right.className = 'folder-right';

      const modeSeg = document.createElement('div');
      modeSeg.className = 'mode-seg';

      const roBtn = document.createElement('button');
      roBtn.type = 'button';
      roBtn.className = 'mode-seg-btn' + (grant.mode === 'ro' ? ' active-ro' : '');
      roBtn.textContent = '只读 RO';
      roBtn.addEventListener('click', async () => {
        if (grant.mode === 'ro') return;
        const res = await api.setFolderMode(grant.id, 'ro');
        if (!res?.ok) showBanner(res?.error || '切换只读失败', 'error');
        else showBanner(`「${grant.mountName}」已热切换为只读（RO）`, 'success');
      });

      const rwBtn = document.createElement('button');
      rwBtn.type = 'button';
      rwBtn.className = 'mode-seg-btn' + (grant.mode === 'rw' ? ' active-rw' : '');
      rwBtn.textContent = '可读写 RW';
      rwBtn.addEventListener('click', async () => {
        if (grant.mode === 'rw') return;
        const res = await api.setFolderMode(grant.id, 'rw');
        if (!res?.ok) showBanner(res?.error || '切换读写失败', 'error');
        else showBanner(`「${grant.mountName}」已热切换为可读写（RW）— 建议先打 APFS 快照`, 'info');
      });

      modeSeg.append(roBtn, rwBtn);
      right.appendChild(modeSeg);

      if (grant.mode === 'rw') {
        const snapBtn = document.createElement('button');
        snapBtn.type = 'button';
        snapBtn.className = 'btn sky small';
        snapBtn.textContent = '📸 快照';
        snapBtn.title = '立即使用原生 APFS clonefile 创建毫秒级安全快照';
        snapBtn.disabled = vmBusy;
        snapBtn.addEventListener('click', async () => {
          snapBtn.disabled = true;
          const res = await api.createSnapshot(grant.id);
          snapBtn.disabled = false;
          if (!res?.ok) {
            showBanner(res?.error || '创建快照失败', 'error');
          } else {
            const m = res.snapshot?.method === 'apfs_clonefile' ? 'APFS clonefile' : '复制回退';
            showBanner(
              `已为「${grant.mountName}」创建快照（${m}，${res.snapshot?.fileCount ?? 0} 个文件）`,
              'success',
            );
          }
        });

        const restoreBtn = document.createElement('button');
        restoreBtn.type = 'button';
        restoreBtn.className = 'btn amber small';
        restoreBtn.textContent = '↩️ 还原';
        restoreBtn.disabled = vmBusy || !grant.lastSnapshotId;
        restoreBtn.title = grant.lastSnapshotId ? '预览改动并还原至最近 APFS 快照（保护 .git）' : '请先创建快照';
        restoreBtn.addEventListener('click', () => void openFolderRestorePreview(grant));

        right.append(snapBtn, restoreBtn);
      }

      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'btn danger small';
      rmBtn.textContent = '移除';
      rmBtn.addEventListener('click', async () => {
        const res = await api.removeFolder(grant.id);
        if (!res?.ok) showBanner(res?.error || '移除共享目录失败', 'error');
        else showBanner(`已移除共享目录「${grant.mountName}」`, 'info');
      });
      right.appendChild(rmBtn);

      li.append(left, right);
      folderList.appendChild(li);
    }
  }

  function render(payload) {
    if (!payload || typeof payload !== 'object') return;
    lastPayload = payload;
    const vm = payload.vm || {};
    const profile = payload.profile || null;
    const plan = payload.plan || null;
    const restoreImage = payload.restoreImage || null;
    const avail = payload.availability || {};
    const st = vm.state || 'not_installed';

    if (stateBadge) {
      stateBadge.dataset.state = st;
      stateBadge.textContent = STATE_LABELS[st] || st;
    }

    const selectedConfig = payload.selectedConfig || null;
    const configOptions = payload.configOptions || null;
    const configEditMode = payload.configEditMode || 'all';

    if (diskPill) {
      if (st === 'not_installed' || st === 'downloading' || st === 'installing') {
        const targetDiskBytes = selectedConfig?.diskSizeBytes ?? plan?.diskSizeBytes ?? 0;
        diskPill.textContent = targetDiskBytes > 0 ? `规划稀疏盘 ${fmtBytes(targetDiskBytes)}` : '待探测';
      } else {
        diskPill.textContent = `磁盘占用 ${fmtBytes(vm.diskUsedBytes)} / ${fmtBytes(vm.diskProvisionedBytes)}`;
      }
    }

    if (hwHost && hwOs) {
      if (profile) {
        hwHost.textContent = `${profile.arch} · ${profile.cpuCores} 核 · ${fmtBytes(profile.memoryBytes)}`;
        hwOs.textContent = `macOS ${profile.osVersion} · ${profile.virtualizationSupported ? '支持 Virtualization' : '不支持虚拟化'}`;
      } else {
        hwHost.textContent = payload.vmHostBinaryReady ? '探测中…' : '未编译 batonpass-vmhost';
        hwOs.textContent = payload.vmHostBinaryReady ? '请点击右上角「刷新探测」' : '请先运行 npm run build -w @batonpass/macos-vm';
      }
    }

    if (hwPlan && hwDiskPlan) {
      if (selectedConfig) {
        const presetTag =
          selectedConfig.preset === 'eco'
            ? '极致省内存'
            : selectedConfig.preset === 'balanced'
              ? '均衡推荐'
              : selectedConfig.preset === 'performance'
                ? '高性能'
                : '自定义';
        hwPlan.textContent = `${selectedConfig.cpuCount} vCPU · ${selectedConfig.memoryGb} GB 内存`;
        hwDiskPlan.textContent = `稀疏盘 ${selectedConfig.diskGb} GB · ${presetTag}`;
      } else if (plan) {
        hwPlan.textContent = `${plan.cpuCount} vCPU · ${fmtBytes(plan.memoryBytes)} 内存`;
        hwDiskPlan.textContent = `稀疏盘 ${fmtBytes(plan.diskSizeBytes)} · ${plan.recommended ? '配置充裕' : '建议留意告警'}`;
      } else {
        hwPlan.textContent = '—';
        hwDiskPlan.textContent = '—';
      }
    }

    renderVmConfigControls(configOptions, selectedConfig, configEditMode, payload.diskWarning || null);
    renderVmAudioControls(vm);

    if (hwImage && hwImageSub) {
      if (restoreImage) {
        hwImage.textContent = `macOS ${restoreImage.operatingSystemVersion} (${restoreImage.buildVersion})`;
        hwImageSub.textContent = `最低要求 ${restoreImage.minimumSupportedCPUCount} 核 / ${fmtBytes(restoreImage.minimumSupportedMemorySize)}`;
      } else if (vm.macosVersion) {
        hwImage.textContent = `已安装 macOS ${vm.macosVersion}`;
        hwImageSub.textContent = vm.vmDir || '';
      } else {
        hwImage.textContent = '未查询（按需联网）';
        hwImageSub.textContent = '点击「查询官方镜像版本」或「一键部署」自动匹配';
      }
    }

    const busyInstall = st === 'downloading' || st === 'installing';
    renderStorageOptions(profile, plan, busyInstall || st === 'running' || st === 'paused' || st === 'starting');

    if (warningsList) {
      warningsList.textContent = '';
      const warns = Array.isArray(plan?.warnings) ? [...plan.warnings] : [];
      if (!payload.vmHostBinaryReady) {
        warns.unshift('未检测到已编译的 packages/macos-vm/bin/batonpass-vmhost，请先运行 npm run build -w @batonpass/macos-vm。');
      }
      if (vm.errorMessage) {
        warns.unshift(`错误：${vm.errorMessage}`);
      }
      if (warns.length > 0) {
        for (const w of warns) {
          const li = document.createElement('li');
          li.textContent = w;
          warningsList.appendChild(li);
        }
        warningsList.classList.remove('hidden');
      } else {
        warningsList.classList.add('hidden');
      }
    }

    // Toggle Deploy vs Progress vs Installed Controls (explicit vmInstalled boolean from main, #111 #4)
    const installed = Boolean(payload.vmInstalled) && !busyInstall;
    deployBox?.classList.toggle('hidden', installed || busyInstall);
    progressBox?.classList.toggle('hidden', !busyInstall);
    vmControls?.classList.toggle('hidden', !installed);

    if (btnInstallAuto) btnInstallAuto.disabled = !avail.canInstall;
    if (btnInstallIpsw) btnInstallIpsw.disabled = !avail.canInstall;

    if (busyInstall && vm.progress) {
      const pct = Math.max(0, Math.min(100, Math.round((vm.progress.fraction || 0) * 100)));
      if (progressPhase) {
        progressPhase.textContent = vm.progress.phase === 'downloading' ? '阶段 1/2 · 下载 Apple 官方 macOS 镜像' : '阶段 2/2 · 安装并配置隔离 macOS';
      }
      let speedLabel = '';
      if (vm.progress.phase === 'downloading' && typeof vm.progress.bytesDone === 'number') {
        const now = Date.now();
        if (lastProgressSample && now > lastProgressSample.ts && vm.progress.bytesDone >= lastProgressSample.bytes) {
          const instBps = ((vm.progress.bytesDone - lastProgressSample.bytes) * 1000) / (now - lastProgressSample.ts);
          smoothedBps = smoothedBps > 0 ? smoothedBps * 0.7 + instBps * 0.3 : instBps;
        }
        lastProgressSample = { ts: now, bytes: vm.progress.bytesDone };
        if (smoothedBps > 0) {
          speedLabel = ` · ${(smoothedBps / (1024 * 1024)).toFixed(1)} MB/s`;
        }
      } else {
        lastProgressSample = null;
        smoothedBps = 0;
      }
      if (progressStats) {
        const bytesPart =
          typeof vm.progress.bytesDone === 'number' && typeof vm.progress.bytesTotal === 'number' && vm.progress.bytesTotal > 0
            ? `${fmtBytes(vm.progress.bytesDone)} / ${fmtBytes(vm.progress.bytesTotal)} · `
            : '';
        progressStats.textContent = `${bytesPart}${pct}%${speedLabel}`;
      }
      if (progressFill) progressFill.style.width = `${pct}%`;
      if (progressMsg) progressMsg.textContent = vm.progress.message || '';
    } else {
      lastProgressSample = null;
      smoothedBps = 0;
    }

    if (btnVmStart) {
      btnVmStart.textContent = vm.hasSavedState || st === 'suspended' ? '⚡ 秒恢复隔离 macOS' : '▶ 启动隔离 macOS';
      btnVmStart.disabled = !avail.canStart;
      btnVmStart.classList.toggle('hidden', st === 'running' || st === 'paused' || st === 'starting' || st === 'suspending');
    }
    if (btnVmPause) {
      btnVmPause.disabled = !avail.canPause;
      btnVmPause.classList.toggle('hidden', st !== 'running');
    }
    if (btnVmResume) {
      btnVmResume.disabled = !avail.canResume;
      btnVmResume.classList.toggle('hidden', st !== 'paused');
    }
    if (btnVmMini) btnVmMini.disabled = !avail.canSwitchWindowMode;
    if (btnVmFull) btnVmFull.disabled = !avail.canSwitchWindowMode;
    if (btnVmHide) btnVmHide.disabled = !avail.canSwitchWindowMode;
    if (btnVmSuspend) btnVmSuspend.disabled = !avail.canSuspend;
    if (btnVmStop) btnVmStop.disabled = !avail.canStop;

    const vmSnapshots = Array.isArray(payload.vmSnapshots) ? payload.vmSnapshots : [];
    const folderChanges = Array.isArray(payload.folderChanges) ? payload.folderChanges : [];
    const totalChanged =
      typeof payload.totalChangedCount === 'number' && payload.totalChangedCount > 0
        ? Math.floor(payload.totalChangedCount)
        : 0;
    if (folderRadarSummary) {
      if (totalChanged > 0) {
        folderRadarSummary.textContent = `⚡ ${totalChanged} 处待查看改动`;
        folderRadarSummary.classList.remove('hidden');
      } else {
        folderRadarSummary.textContent = '';
        folderRadarSummary.classList.add('hidden');
      }
    }
    if (btnHandoffAll) {
      if (totalChanged > 0) {
        btnHandoffAll.textContent = `🤝 交接摘要 (${totalChanged})`;
        btnHandoffAll.classList.remove('hidden');
      } else {
        btnHandoffAll.classList.add('hidden');
      }
    }

    const busyVm = busyInstall || st === 'running' || st === 'paused' || st === 'starting' || st === 'suspending';
    renderGuestAgentBox(vm, payload.guestAgent || null);
    renderDiskExpandPanel(
      vm,
      selectedConfig,
      payload.diskExpandOptions || [],
      payload.lastDiskExpandInfo || null,
      avail,
      Boolean(payload.needsRecoveryRelocation),
      typeof payload.trailingFreeBytes === 'number' ? payload.trailingFreeBytes : 0,
    );
    renderVmSnapshots(vmSnapshots, Boolean(avail.canSnapshotVm), busyVm);
    renderFolders(vm.folders || [], busyInstall, folderChanges);
  }

  btnBannerClose?.addEventListener('click', hideBanner);
  btnRefresh?.addEventListener('click', async () => {
    btnRefresh.disabled = true;
    const res = await api.refreshPreflight(false);
    btnRefresh.disabled = false;
    if (!res?.ok) showBanner(res?.error || '硬件探测失败', 'error');
    else showBanner('已刷新宿主机硬件与存储卷信息', 'success');
  });

  btnFetchImage?.addEventListener('click', async () => {
    btnFetchImage.disabled = true;
    showBanner('正在联网向 Apple 官方查询与本机匹配的 macOS 镜像信息…', 'info');
    const res = await api.refreshPreflight(true);
    btnFetchImage.disabled = false;
    if (!res?.ok) showBanner(res?.error || '查询官方镜像失败', 'error');
    else showBanner('已获取 Apple 官方匹配 macOS 镜像信息（尚未下载）', 'success');
  });

  storageSelect?.addEventListener('change', async () => {
    const dir = storageSelect.value;
    if (!dir) return;
    const res = await api.setStorageDir(dir);
    if (!res?.ok) showBanner(res?.error || '切换存储目录失败', 'error');
  });

  async function applyPreset(preset) {
    hideBanner();
    const res = await api.setVmConfig({ preset });
    if (!res?.ok) {
      showBanner(res?.error || '切换虚拟机配置档位失败', 'error');
    } else if (lastPayload?.vmInstalled) {
      showBanner('已更新虚拟机 CPU / 内存配置，下次启动生效', 'success');
    }
  }

  async function applyCustomSelects(explicitDiskGb) {
    hideBanner();
    const cpuCount = Number(cfgCpuSelect?.value);
    const memoryGb = Number(cfgMemSelect?.value);
    const diskGb =
      typeof explicitDiskGb === 'number' && Number.isFinite(explicitDiskGb)
        ? Math.round(explicitDiskGb)
        : Number(cfgDiskSelect?.value);
    const res = await api.setVmConfig({ cpuCount, memoryGb, diskGb });
    if (!res?.ok) {
      showBanner(res?.error || '更新虚拟机配置失败', 'error');
    } else if (lastPayload?.vmInstalled) {
      showBanner('已保存新的 CPU / 内存配置，下次启动生效', 'success');
    } else if (cfgDiskInput && res.payload?.selectedConfig?.diskGb) {
      cfgDiskInput.value = String(res.payload.selectedConfig.diskGb);
    }
  }

  function commitCustomDiskInput() {
    if (!cfgDiskInput || cfgDiskInput.disabled) return;
    const raw = Number(cfgDiskInput.value);
    if (!Number.isFinite(raw)) {
      if (lastPayload?.selectedConfig?.diskGb) {
        cfgDiskInput.value = String(lastPayload.selectedConfig.diskGb);
      }
      return;
    }
    const rounded = Math.round(raw);
    if (lastPayload?.selectedConfig && rounded === lastPayload.selectedConfig.diskGb) {
      cfgDiskInput.value = String(rounded);
      return;
    }
    void applyCustomSelects(rounded);
  }

  btnPresetEco?.addEventListener('click', () => void applyPreset('eco'));
  btnPresetBalanced?.addEventListener('click', () => void applyPreset('balanced'));
  btnPresetPerformance?.addEventListener('click', () => void applyPreset('performance'));
  cfgCpuSelect?.addEventListener('change', () => void applyCustomSelects());
  cfgMemSelect?.addEventListener('change', () => void applyCustomSelects());
  cfgDiskSelect?.addEventListener('change', () => {
    const val = Number(cfgDiskSelect.value);
    if (cfgDiskInput && Number.isFinite(val)) cfgDiskInput.value = String(val);
    void applyCustomSelects(val);
  });
  cfgDiskInput?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      cfgDiskInput.blur();
    }
  });
  cfgDiskInput?.addEventListener('blur', commitCustomDiskInput);

  async function applyAudioToggle(patch) {
    if (typeof api.setAudioConfig !== 'function') {
      showBanner('当前运行实例暂未加载虚拟音频设置模块，请重启最新编译版本后使用', 'error');
      return;
    }
    hideBanner();
    const res = await api.setAudioConfig(patch);
    if (!res?.ok) {
      showBanner(res?.error || '更新虚拟音频配置失败', 'error');
      return;
    }
    if (res.requiresRestart) {
      audioRestartPending = true;
    }
    if (res.payload) {
      render(res.payload);
    }
    if (res.microphoneEnabled && res.permissionDenied) {
      showBanner(
        '⚠️ 已保存开启虚拟麦克风，但宿主机未授麦克风权限 — 请点击「打开系统麦克风权限设置」勾选 BatonPass 后重启虚拟机',
        'error',
      );
    } else if (res.requiresRestart) {
      showBanner('已保存音频/麦克风配置，重启隔离 macOS 后生效（可点击下方「🔄 立即重启生效」）', 'success');
    } else {
      showBanner(
        res.microphoneEnabled
          ? '🎙 已开启虚拟麦克风，下次启动隔离 macOS 自动生效'
          : '已保存虚拟音频与麦克风配置',
        'success',
      );
    }
  }

  cfgAudioOutput?.addEventListener('change', () => {
    void applyAudioToggle({ audioOutputEnabled: Boolean(cfgAudioOutput.checked) });
  });

  cfgMicEnabled?.addEventListener('change', () => {
    void applyAudioToggle({ microphoneEnabled: Boolean(cfgMicEnabled.checked) });
  });

  btnOpenMicSettings?.addEventListener('click', async () => {
    if (typeof api.openMicSettings !== 'function') return;
    const res = await api.openMicSettings();
    if (!res?.ok) showBanner(res?.error || '打开系统麦克风设置失败', 'error');
  });

  btnVmRestartAudio?.addEventListener('click', async () => {
    if (typeof api.vmRestart !== 'function') return;
    hideBanner();
    btnVmRestartAudio.disabled = true;
    showBanner('正在重启隔离 macOS 以应用新的虚拟音频/麦克风配置…', 'info');
    const res = await api.vmRestart();
    btnVmRestartAudio.disabled = false;
    if (!res?.ok) {
      showBanner(res?.error || '重启隔离 macOS 失败', 'error');
    } else {
      audioRestartPending = false;
      if (res.payload) render(res.payload);
      showBanner('✅ 已重启隔离 macOS，新的音频/麦克风设备配置已生效', 'success');
    }
  });

  btnInstallAuto?.addEventListener('click', async () => {
    hideBanner();
    const res = await api.startInstall();
    if (!res?.ok) showBanner(res?.error || '启动部署失败', 'error');
  });

  btnInstallIpsw?.addEventListener('click', async () => {
    hideBanner();
    const picked = await api.pickLocalIpsw();
    if (!picked?.ok || !picked.ipswPath) {
      if (picked?.error && !picked.cancelled) showBanner(picked.error, 'error');
      return;
    }
    const res = await api.startInstall(picked.ipswPath);
    if (!res?.ok) showBanner(res?.error || '启动本地 IPSW 安装失败', 'error');
  });

  btnCancelInstall?.addEventListener('click', async () => {
    const res = await api.cancelInstall();
    if (!res?.ok) showBanner(res?.error || '取消安装失败', 'error');
    else showBanner('已取消部署（已下载部分已保留，支持下次断点续传）', 'info');
  });

  btnVmStart?.addEventListener('click', async () => {
    hideBanner();
    const res = await api.vmStart();
    if (!res?.ok) showBanner(res?.error || '启动虚拟 macOS 失败', 'error');
  });
  btnVmPause?.addEventListener('click', async () => {
    const res = await api.vmPause();
    if (!res?.ok) showBanner(res?.error || '冻结失败', 'error');
  });
  btnVmResume?.addEventListener('click', async () => {
    const res = await api.vmResume();
    if (!res?.ok) showBanner(res?.error || '恢复运行失败', 'error');
  });
  btnVmMini?.addEventListener('click', async () => {
    const res = await api.vmWindowMode('mini');
    if (!res?.ok) showBanner(res?.error || '切换迷你浮窗失败', 'error');
  });
  btnVmFull?.addEventListener('click', async () => {
    const res = await api.vmWindowMode('full');
    if (!res?.ok) showBanner(res?.error || '展开完整窗口失败', 'error');
  });
  btnVmHide?.addEventListener('click', async () => {
    const res = await api.vmWindowMode('hidden');
    if (!res?.ok) showBanner(res?.error || '隐藏后台失败', 'error');
  });
  btnVmSuspend?.addEventListener('click', async () => {
    const res = await api.vmSuspend();
    if (!res?.ok) showBanner(res?.error || '挂起保存状态失败', 'error');
    else showBanner('隔离 macOS 已挂起至磁盘并释放内存，下次点击可秒恢复', 'success');
  });
  btnVmStop?.addEventListener('click', async () => {
    const res = await api.vmStop(false);
    if (!res?.ok) showBanner(res?.error || '关机失败', 'error');
  });

  btnStudioGuestBadge?.addEventListener('click', () => {
    guestGuideManuallyOpen = !guestGuideManuallyOpen;
    guestAgentGuide?.classList.toggle('hidden', !guestGuideManuallyOpen);
  });

  btnStudioSendClipboard?.addEventListener('click', async () => {
    if (typeof api.sendClipboardToGuest !== 'function') {
      showBanner('当前运行实例暂未加载剪贴板直传模块，请重启最新编译版本后使用', 'error');
      return;
    }
    hideBanner();
    btnStudioSendClipboard.disabled = true;
    const res = await api.sendClipboardToGuest();
    btnStudioSendClipboard.disabled = !Boolean(lastPayload?.guestAgent?.connected);
    if (!res?.ok) {
      showBanner(res?.error || '发送剪贴板到虚拟 macOS 失败', 'error');
    } else {
      showBanner(`✅ 已将宿主机剪贴板（${res.charCount ?? 0} 字符）发送至虚拟 macOS 粘贴板，直接 ⌘V 即可粘贴`, 'success');
    }
  });

  expandDiskSelect?.addEventListener('change', () => {
    const v = Number(expandDiskSelect.value);
    if (expandDiskInput && Number.isFinite(v)) {
      expandDiskInput.value = String(v);
    }
  });

  btnExpandDisk?.addEventListener('click', () => {
    hideBanner();
    const curGb = lastPayload?.selectedConfig?.diskGb ?? 0;
    const rawTarget = Number(expandDiskInput?.value || expandDiskSelect?.value);
    if (!Number.isFinite(rawTarget) || !Number.isInteger(rawTarget) || rawTarget <= curGb || rawTarget > 512) {
      showBanner(`请输入严格大于当前容量（${curGb} GB）且不超过 512 GB 的整数`, 'error');
      return;
    }
    pendingDiskExpandGb = rawTarget;
    if (expandConfirmTitle) {
      expandConfirmTitle.textContent = `确认无损扩容：${curGb} GB → ${rawTarget} GB`;
    }
    if (expandConfirmSummary) {
      expandConfirmSummary.textContent =
        `扩容前会自动创建一份 APFS 毫秒回滚快照（扩容前备份 ${curGb}G→${rawTarget}G），并自动将末尾 Recovery 恢复分区无损迁移至盘尾以消除 -69519。稀疏盘按实际写入占用，扩容本身不会立即占用额外宿主机空间。`;
    }
    expandConfirmDrawer?.classList.remove('hidden');
  });

  btnRelocateRecovery?.addEventListener('click', async () => {
    if (typeof api.relocateVmRecovery !== 'function') {
      showBanner('当前运行实例暂未加载恢复分区迁移模块，请重启最新编译版本后使用', 'error');
      return;
    }
    hideBanner();
    btnRelocateRecovery.disabled = true;
    showBanner('正在自动留存 APFS 回滚快照并将恢复分区无损迁移至盘尾…', 'info');
    const res = await api.relocateVmRecovery();
    btnRelocateRecovery.disabled = !lastPayload?.availability?.canRelocateRecovery;
    if (!res?.ok) {
      showBanner(res?.error || '迁移恢复分区失败', 'error');
    } else {
      const freed = res.expanded?.freedGapBytes ? fmtBytes(res.expanded.freedGapBytes) : '';
      showBanner(
        `✅ 已将 Recovery 恢复分区无损迁移至盘尾${freed ? `（已为 APFS 腾出 ${freed} 连续空间）` : ''}（已自动留存回滚快照 ${res.backupSnapshotId || ''}）`,
        'success',
      );
    }
  });

  btnExpandCancel?.addEventListener('click', hideExpandConfirmDrawer);
  btnExpandConfirm?.addEventListener('click', async () => {
    if (!pendingDiskExpandGb || typeof api.expandVmDisk !== 'function') return;
    const targetGb = pendingDiskExpandGb;
    btnExpandConfirm.disabled = true;
    const res = await api.expandVmDisk(targetGb);
    btnExpandConfirm.disabled = false;
    hideExpandConfirmDrawer();
    if (!res?.ok) {
      showBanner(res?.error || '扩容虚拟磁盘失败', 'error');
    } else {
      showBanner(
        `✅ 虚拟磁盘已无损扩容至 ${res.expanded?.newGb ?? targetGb} GB（已自动留存回滚快照 ${res.backupSnapshotId || ''}）`,
        'success',
      );
    }
  });

  btnExpandGuideClose?.addEventListener('click', async () => {
    if (typeof api.dismissDiskExpandGuide === 'function') {
      await api.dismissDiskExpandGuide();
    } else {
      expandGuideBox?.classList.add('hidden');
    }
  });

  btnCopyResizeCmd?.addEventListener('click', async () => {
    if (typeof api.copyDiskResizeCommand !== 'function') return;
    const res = await api.copyDiskResizeCommand();
    if (!res?.ok) {
      showBanner(res?.error || '复制终端命令失败', 'error');
    } else {
      showBanner('已复制 diskutil APFS 扩容命令到剪贴板 — 启动虚拟 macOS 后粘贴到终端执行即可（自动识别 APFS 容器）', 'success');
    }
  });

  btnExpandStartVm?.addEventListener('click', async () => {
    hideBanner();
    const res = await api.vmStart();
    if (!res?.ok) showBanner(res?.error || '启动虚拟 macOS 失败', 'error');
  });

  btnVmSnapCreate?.addEventListener('click', async () => {
    if (!api.createVmSnapshot) return;
    hideBanner();
    const rawLabel = (vmSnapLabel?.value || '').trim();
    const label = rawLabel || '干净母盘';
    const isGolden = Boolean(vmSnapGolden?.checked ?? true);
    btnVmSnapCreate.disabled = true;
    const res = await api.createVmSnapshot({ label, isGolden });
    btnVmSnapCreate.disabled = false;
    if (!res?.ok) {
      showBanner(res?.error || '创建整机母盘快照失败', 'error');
    } else {
      if (vmSnapLabel) vmSnapLabel.value = '';
      const m = res.snapshot?.method === 'apfs_clonefile' ? 'APFS clonefile' : '复制回退';
      showBanner(`已保存整机母盘「${res.snapshot?.label || label}」（${m}）`, 'success');
    }
  });

  btnVmSnapCancel?.addEventListener('click', hideVmSnapDrawer);
  btnVmSnapConfirm?.addEventListener('click', async () => {
    if (!pendingVmSnapRestore || !api.restoreVmSnapshot) return;
    const { snapshotId, label } = pendingVmSnapRestore;
    btnVmSnapConfirm.disabled = true;
    const res = await api.restoreVmSnapshot(snapshotId);
    btnVmSnapConfirm.disabled = false;
    hideVmSnapDrawer();
    if (!res?.ok) {
      showBanner(res?.error || '还原整机母盘失败', 'error');
    } else {
      showBanner(
        `已毫秒还原整机至「${label}」（已自动保存还原前备份 ${res.undoSnapshotId || ''}）`,
        'success',
      );
    }
  });

  btnAddFolder?.addEventListener('click', async () => {
    hideBanner();
    const res = await api.pickAndAddFolder('ro');
    if (res?.cancelled) return;
    if (!res?.ok) {
      showBanner(res?.error || '授权文件夹被安全策略拦截', 'error');
    } else {
      showBanner(
        `已授权共享目录「${res.grant?.mountName}」（默认只读 RO，可随时热切换 RW）`,
        'success',
      );
    }
  });

  btnHandoffAll?.addEventListener('click', () => void openFolderHandoffDrawer());

  btnDiffHandoff?.addEventListener('click', () => {
    const grantId = pendingRestore?.grantId;
    void openFolderHandoffDrawer(grantId);
  });

  btnHandoffCancel?.addEventListener('click', hideHandoffDrawer);

  async function executeCopyHandoff(markSynced) {
    if (!pendingHandoff || typeof api.copyFolderHandoffBrief !== 'function') return;
    const grantId = pendingHandoff.grantId;
    if (btnHandoffCopyOnly) btnHandoffCopyOnly.disabled = true;
    if (btnHandoffCopyBaseline) btnHandoffCopyBaseline.disabled = true;
    const res = await api.copyFolderHandoffBrief({
      ...(grantId ? { grantId } : {}),
      markSynced: Boolean(markSynced),
    });
    if (btnHandoffCopyOnly) btnHandoffCopyOnly.disabled = false;
    if (btnHandoffCopyBaseline) btnHandoffCopyBaseline.disabled = false;
    if (!res?.ok) {
      showBanner(res?.error || '复制交接摘要失败', 'error');
      return;
    }
    hideHandoffDrawer();
    if (markSynced) {
      showBanner(
        `已复制交接摘要到剪贴板，并为 ${res.baselinedCount ?? 1} 个目录打下「交接基线」APFS 快照（改动徽章已归零）`,
        'success',
      );
    } else {
      showBanner('已复制脱敏交接摘要到剪贴板 — 直接粘贴给虚拟 macOS 内的 Agent 即可', 'success');
    }
  }

  btnHandoffCopyOnly?.addEventListener('click', () => void executeCopyHandoff(false));
  btnHandoffCopyBaseline?.addEventListener('click', () => void executeCopyHandoff(true));

  btnDiffCancel?.addEventListener('click', hideDiffDrawer);
  btnDiffConfirm?.addEventListener('click', async () => {
    if (!pendingRestore) return;
    const { grantId, snapshotId } = pendingRestore;
    btnDiffConfirm.disabled = true;
    const res = await api.restoreSnapshot(grantId, snapshotId);
    btnDiffConfirm.disabled = false;
    hideDiffDrawer();
    if (!res?.ok) {
      showBanner(res?.error || '快照还原失败', 'error');
    } else {
      showBanner(
        `已完成快照还原（还原前已自动保存撤销备份 ${res.undoSnapshotId || ''}）`,
        'success',
      );
    }
  });

  api.onState(render);
  api.onCommand?.((cmd) => {
    if (cmd && cmd.command === 'open_handoff') {
      void openFolderHandoffDrawer();
    } else if (cmd && cmd.command === 'show_guest_agent_guide') {
      guestGuideManuallyOpen = true;
      guestAgentGuide?.classList.remove('hidden');
      vmGuestAgentBox?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  });
  void api.getState().then((res) => {
    if (res?.ok && res.payload) render(res.payload);
  });
})();
