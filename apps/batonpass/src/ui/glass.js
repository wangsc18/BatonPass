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
  const macosSpecLabel = document.getElementById('macos-spec-label');
  const btnMacosSpatialSteer = document.getElementById('btn-macos-spatial-steer');
  const btnMacosSpatialAllow = document.getElementById('btn-macos-spatial-allow');
  const btnMacosSpatialDeny = document.getElementById('btn-macos-spatial-deny');
  const btnMacosSpatialClear = document.getElementById('btn-macos-spatial-clear');
  const btnMacosMembraneDrop = document.getElementById('btn-macos-membrane-drop');
  const btnMacosClipboard = document.getElementById('btn-macos-clipboard');
  const btnMacosFolders = document.getElementById('btn-macos-folders');
  const btnMacosHandoff = document.getElementById('btn-macos-handoff');
  const btnMacosPause = document.getElementById('btn-macos-pause');
  const btnMacosResume = document.getElementById('btn-macos-resume');
  const btnMacosSuspend = document.getElementById('btn-macos-suspend');
  const btnMacosDetach = document.getElementById('btn-macos-detach');
  const btnMacosRedock = document.getElementById('btn-macos-redock');
  const btnMacosSettings = document.getElementById('btn-macos-settings');
  const btnVmTakeover = document.getElementById('btn-vm-takeover');
  const btnVmHandoff = document.getElementById('btn-vm-handoff');
  const macosStage = document.getElementById('macos-stage');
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
  let currentSurface = 'web';
  let stagePrimaryAction = 'start_vm';
  let pendingBlockedHost = null;
  let lastNotice = null;
  let noticeTimer = null;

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

  function buildMacosGuideText(vm) {
    if (!vm) return '隔离 macOS 虚拟桌面 — 点击按钮一键部署或管理共享文件夹';
    if (vm.hasActiveHold) {
      return '⛔ 虚拟 macOS 高危操作已被聚光灯气闸拦截 — 请核对审批卡，点【批准】/【拒绝】或【✋ 我来操作】接管';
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
      return;
    }

    const vst = vm.state || 'not_installed';
    const isRunningOrPaused = vst === 'running' || vst === 'paused';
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
    const folderCount = typeof vm.activeFolderCount === 'number' ? Math.max(0, Math.floor(vm.activeFolderCount)) : 0;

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
      btnMacosGuestAgent.classList.toggle('hidden', !isRunningOrPaused);
      if (guestConnected && guestPermsReady) {
        btnMacosGuestAgent.dataset.guestState = 'ready';
        btnMacosGuestAgent.textContent = '🟢 MCP 就绪';
        btnMacosGuestAgent.title = 'Guest Agent 已通过 AF_VSOCK 52910 连接，辅助功能与录屏权限均已就绪（点击查看详情）';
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
    const showSpatialTools = vst === 'running';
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
    if (btnMacosSpatialAllow) {
      btnMacosSpatialAllow.classList.toggle('hidden', !showSpatialTools);
      const active = spatialTool === 'allowFence';
      btnMacosSpatialAllow.classList.toggle('active-allow', active);
      btnMacosSpatialAllow.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    if (btnMacosSpatialDeny) {
      btnMacosSpatialDeny.classList.toggle('hidden', !showSpatialTools);
      const active = spatialTool === 'denyFence';
      btnMacosSpatialDeny.classList.toggle('active-deny', active);
      btnMacosSpatialDeny.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    if (btnMacosSpatialClear) {
      btnMacosSpatialClear.classList.toggle('hidden', !(showSpatialTools && totalSpatialCount > 0));
      btnMacosSpatialClear.textContent =
        totalSpatialCount > 0 ? `✕ 清围栏 (${totalSpatialCount})` : '✕ 清围栏';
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
    if (btnMacosMembraneDrop) {
      btnMacosMembraneDrop.classList.toggle('hidden', !showSpatialTools);
      btnMacosMembraneDrop.classList.toggle('has-drops', membraneDropCount > 0);
      btnMacosMembraneDrop.textContent =
        membraneDropCount > 0 ? `📥 投喂 (${membraneDropCount})` : '📥 投喂';
    }
    if (macosCoEditPill) {
      const showCoEdit = showSpatialTools && (coEditLockCount > 0 || Boolean(coEditBadge));
      macosCoEditPill.classList.toggle('hidden', !showCoEdit);
      if (showCoEdit) {
        const label = coEditBadge || `✏️ 协编避让 (${coEditLockCount})`;
        macosCoEditPill.textContent = label;
        macosCoEditPill.title = `${label} — 宿主机正在编辑共享文件，Agent 写入该文件时将自动避让`;
      }
    }
    if (btnMacosClipboard) {
      btnMacosClipboard.classList.toggle('hidden', !isRunningOrPaused);
      btnMacosClipboard.disabled = !guestConnected;
      btnMacosClipboard.title = guestConnected
        ? '仅限人类：一键把宿主机剪贴板文本发送到虚拟 macOS 粘贴板（0 MCP 暴露）'
        : '请先在虚拟 macOS 中安装并连接 Guest Agent';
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
    if (btnMacosFolders) {
      btnMacosFolders.textContent = changed > 0 ? `📁 文件夹 (${folderCount}) · ${changed} 改动` : `📁 文件夹 (${folderCount})`;
      btnMacosFolders.classList.toggle('accent-amber', changed > 0);
    }
    if (btnMacosHandoff) {
      btnMacosHandoff.classList.toggle('hidden', changed === 0);
      btnMacosHandoff.textContent = `🤝 交接摘要 (${changed})`;
    }
    btnMacosPause?.classList.toggle('hidden', vst !== 'running');
    btnMacosResume?.classList.toggle('hidden', vst !== 'paused');
    btnMacosSuspend?.classList.toggle('hidden', !isRunningOrPaused);
    btnMacosDetach?.classList.toggle('hidden', !(isRunningOrPaused && vm.docked));
    btnMacosRedock?.classList.toggle('hidden', !(isRunningOrPaused && !vm.docked));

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
  btnMacosSpatialSteer?.addEventListener('click', () => window.__batonpassGlass?.vmAction('spatial_tool_steer'));
  btnMacosSpatialAllow?.addEventListener('click', () => window.__batonpassGlass?.vmAction('spatial_tool_allow'));
  btnMacosSpatialDeny?.addEventListener('click', () => window.__batonpassGlass?.vmAction('spatial_tool_deny'));
  btnMacosSpatialClear?.addEventListener('click', () => window.__batonpassGlass?.vmAction('spatial_clear'));
  btnMacosMembraneDrop?.addEventListener('click', () => window.__batonpassGlass?.vmAction('membrane_drop_picker'));
  btnMacosGuestAgent?.addEventListener('click', () => window.__batonpassGlass?.vmAction('show_guest_agent_guide'));
  btnMacosClipboard?.addEventListener('click', () => window.__batonpassGlass?.vmAction('send_clipboard'));
  btnMacosFolders?.addEventListener('click', () => window.__batonpassGlass?.vmAction('open_studio'));
  btnMacosHandoff?.addEventListener('click', () => window.__batonpassGlass?.vmAction('open_handoff'));
  btnMacosPause?.addEventListener('click', () => window.__batonpassGlass?.vmAction('pause_vm'));
  btnMacosResume?.addEventListener('click', () => window.__batonpassGlass?.vmAction('resume_vm'));
  btnMacosSuspend?.addEventListener('click', () => window.__batonpassGlass?.vmAction('suspend_vm'));
  btnMacosDetach?.addEventListener('click', () => window.__batonpassGlass?.vmAction('detach_vm'));
  btnMacosRedock?.addEventListener('click', () => window.__batonpassGlass?.vmAction('redock_vm'));
  btnMacosSettings?.addEventListener('click', () => window.__batonpassGlass?.vmAction('open_studio'));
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
